// Main-world observer for video elements inside closed Shadow DOM roots.
// Reports only bounded playback metadata; it never reads media segment bytes.
(function installClosedShadowVideoSniffer(page) {
  "use strict";

  const CHANNEL = "grab-video-response-sniffer-v1";
  const INSTALL_FLAG = "__grabClosedShadowVideoSnifferV1";
  const MAX_ROOTS = 128;
  const MAX_VIDEOS = 50;
  const ID_MIN = 900_000_000;
  const ID_MAX = 999_999_999;
  const EVENTS = [
    "loadstart",
    "play",
    "playing",
    "pause",
    "ended",
    "emptied",
    "loadedmetadata",
    "resize",
  ];

  function install(target) {
    if (!target || typeof target.addEventListener !== "function" ||
        typeof target.postMessage !== "function") return false;
    try {
      if (target[INSTALL_FLAG]) return false;
      Object.defineProperty(target, INSTALL_FLAG, { value: true });
    } catch {
      return false;
    }

    let active = true;
    let nextId = ID_MIN;
    let reportTimer = null;
    let documentObserver = null;
    let lastSnapshot = "";
    const roots = new Map();
    const elementIds = new WeakMap();
    const loadStartedAt = new WeakMap();
    const lastSources = new WeakMap();
    const lifecyclePriority = { pause: 1, ended: 2, reset: 3 };
    let pendingLifecycle = null;
    let pendingLifecycleSource = null;
    let pendingLifecycleAt = null;
    const MutationObserverCtor = target.MutationObserver ||
      (target.document && target.document.defaultView &&
        target.document.defaultView.MutationObserver);
    const prototype = target.Element && target.Element.prototype;
    const attachDescriptor = prototype &&
      Object.getOwnPropertyDescriptor(prototype, "attachShadow");
    const originalAttachShadow = attachDescriptor && attachDescriptor.value;
    let wrappedAttachShadow = null;

    function sourceFor(video) {
      const candidates = [];
      if (typeof video.currentSrc === "string" && video.currentSrc) candidates.push(video.currentSrc);
      if (typeof video.src === "string" && video.src) candidates.push(video.src);
      try {
        for (const child of (video.querySelectorAll ? video.querySelectorAll("source") : [])) {
          if (child && typeof child.src === "string" && child.src) candidates.push(child.src);
        }
      } catch {
        // Page-controlled source lists are optional metadata.
      }

      let src = null;
      for (const candidate of candidates) {
        try {
          const url = new URL(candidate, target.location && target.location.href);
          if (
            (url.protocol === "http:" || url.protocol === "https:") &&
            url.hostname &&
            !url.username &&
            !url.password
          ) {
            src = url.href;
            break;
          }
        } catch {
          // Ignore non-HTTP source values.
        }
      }

      const blobUrl = candidates.find((value) =>
        typeof value === "string" &&
        value.startsWith("blob:") &&
        value.length <= 8192
      ) || null;
      return { src, blobUrl };
    }

    function hasVisibleSize(video) {
      if ((video.videoWidth || 0) >= 120 || (video.videoHeight || 0) >= 120) return true;
      try {
        const rect = video.getBoundingClientRect && video.getBoundingClientRect();
        return Boolean(rect && (rect.width >= 120 || rect.height >= 120));
      } catch {
        return false;
      }
    }

    function titleFor(video) {
      if (!video || typeof video.getAttribute !== "function") return "";
      for (const name of ["data-video-title", "data-title", "title", "aria-label"]) {
        try {
          const raw = video.getAttribute(name);
          if (typeof raw !== "string") continue;
          const title = raw.replace(/\s+/g, " ").trim();
          if (
            title &&
            !/^(?:(?:video|media|player)(?:\s+(?:\d+|player|controls))?)$/i.test(title)
          ) return title.slice(0, 512);
        } catch {
          // Labels are optional and page-controlled.
        }
      }
      return "";
    }

    function nodeContainsVideo(node) {
      if (!node) return false;
      if (node.tagName === "VIDEO") return true;
      try {
        return typeof node.querySelector === "function" &&
          Boolean(node.querySelector("video"));
      } catch {
        return false;
      }
    }

    function scheduleReport() {
      if (!active || reportTimer !== null) return;
      reportTimer = setTimeout(() => {
        reportTimer = null;
        reportSnapshot();
      }, 50);
    }

    function noteLifecycle(lifecycle, source, at) {
      const incomingPriority = lifecyclePriority[lifecycle] || 0;
      const currentPriority = lifecyclePriority[pendingLifecycle] || 0;
      if (incomingPriority > currentPriority) {
        pendingLifecycle = lifecycle;
        pendingLifecycleSource = source;
        pendingLifecycleAt = at;
      } else if (incomingPriority === currentPriority && incomingPriority > 0) {
        if (pendingLifecycleSource !== source) pendingLifecycleSource = null;
        pendingLifecycleAt = Number.isFinite(pendingLifecycleAt)
          ? Math.min(pendingLifecycleAt, at)
          : at;
      }
    }

    function disconnectRoot(root, record) {
      if (!record || !record.wired) return;
      for (const name of EVENTS) {
        try { root.removeEventListener(name, record.onMediaEvent, true); } catch {}
      }
      if (record.observer) record.observer.disconnect();
      record.observer = null;
      record.wired = false;
    }

    function reportSnapshot(force = false) {
      if (!active) return;
      if (reportTimer !== null) clearTimeout(reportTimer);
      reportTimer = null;

      const videos = [];
      for (const [root, record] of [...roots]) {
        if (!record.host || !record.host.isConnected) {
          if (record.connectedOnce) {
            disconnectRoot(root, record);
            record.connectedOnce = false;
          }
          continue;
        }
        record.connectedOnce = true;
        connectRoot(root, record);

        let elements;
        try { elements = root.querySelectorAll("video"); } catch { continue; }
        for (const video of elements) {
          if (videos.length >= MAX_VIDEOS) break;
          if (!video || video.tagName !== "VIDEO" || video.paused || video.ended) continue;
          if (!hasVisibleSize(video)) continue;

          const { src, blobUrl } = sourceFor(video);
          if (!src && !blobUrl) continue;
          lastSources.set(video, src || blobUrl);

          let elementId = elementIds.get(video);
          if (!Number.isSafeInteger(elementId)) {
            if (nextId > ID_MAX) continue;
            elementId = nextId++;
            elementIds.set(video, elementId);
          }
          if (!Number.isFinite(loadStartedAt.get(video))) {
            loadStartedAt.set(video, Date.now());
          }
          const entry = {
            src,
            blob: !src && blobUrl !== null,
            elementId,
            loadStartedAt: loadStartedAt.get(video),
          };
          if (blobUrl) entry.blobUrl = blobUrl;
          if (Number.isFinite(video.videoHeight) && video.videoHeight > 0) {
            entry.height = video.videoHeight;
          }
          const title = titleFor(video);
          if (title) entry.title = title;
          videos.push(entry);
        }
      }

      const snapshot = JSON.stringify(videos);
      if (!force && snapshot === lastSnapshot && pendingLifecycle === null) return;
      lastSnapshot = snapshot;
      const message = {
        channel: CHANNEL,
        type: "closed-shadow-videos",
        videos,
      };
      if (pendingLifecycle) {
        message.lifecycle = pendingLifecycle;
        if (typeof pendingLifecycleSource === "string") {
          message.lifecycleSource = pendingLifecycleSource;
        }
        if (Number.isFinite(pendingLifecycleAt)) message.lifecycleAt = pendingLifecycleAt;
      }
      try {
        target.postMessage(message, "*");
        pendingLifecycle = null;
        pendingLifecycleSource = null;
        pendingLifecycleAt = null;
      } catch {
        // A failed page message cannot affect the normal DOM/network detectors.
      }
    }

    function connectRoot(root, record) {
      if (record.wired) return;
      record.onMediaEvent = (event) => {
        const video = event && event.target;
        if (!active || !video || video.tagName !== "VIDEO") return;
        const now = Date.now();
        if (event.type === "loadstart" || !Number.isFinite(loadStartedAt.get(video))) {
          loadStartedAt.set(video, now);
        }
        const lifecycle = event.type === "pause"
          ? "pause"
          : event.type === "ended"
            ? "ended"
            : event.type === "emptied"
              ? "reset"
              : null;
        if (lifecycle) {
          const current = sourceFor(video);
          const source = current.src || current.blobUrl || lastSources.get(video) || null;
          if (source) noteLifecycle(lifecycle, source, now);
        }
        scheduleReport();
      };
      for (const name of EVENTS) {
        try { root.addEventListener(name, record.onMediaEvent, true); } catch {}
      }

      if (MutationObserverCtor) {
        try {
          record.observer = new MutationObserverCtor((mutations) => {
            if (mutations.some((mutation) =>
              [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])]
                .some(nodeContainsVideo)
            )) scheduleReport();
          });
          record.observer.observe(root, { childList: true, subtree: true });
        } catch {
          if (record.observer) record.observer.disconnect();
          record.observer = null;
        }
      }
      record.wired = true;
    }

    function observeRoot(root) {
      if (!active || !root || !root.host ||
          typeof root.querySelectorAll !== "function") return;
      let record = roots.get(root);
      if (!record) {
        if (roots.size >= MAX_ROOTS) {
          const oldest = roots.keys().next().value;
          disconnectRoot(oldest, roots.get(oldest));
          roots.delete(oldest);
        }
        record = {
          host: root.host,
          connectedOnce: Boolean(root.host.isConnected),
          observer: null,
          onMediaEvent: null,
          wired: false,
        };
        roots.set(root, record);
      }
      connectRoot(root, record);
      scheduleReport();
    }

    function observeDocument() {
      const doc = target.document;
      if (!active || !MutationObserverCtor || !doc || documentObserver) return;
      try {
        documentObserver = new MutationObserverCtor((mutations) => {
          for (const mutation of mutations) {
            for (const node of [
              ...(mutation.addedNodes || []),
              ...(mutation.removedNodes || []),
            ]) {
              for (const record of roots.values()) {
                try {
                  if (node === record.host ||
                      (node.contains && node.contains(record.host))) {
                    scheduleReport();
                    return;
                  }
                } catch {
                  // Ignore detached or page-proxied nodes.
                }
              }
            }
          }
        });
        documentObserver.observe(doc, { childList: true, subtree: true });
      } catch {
        if (documentObserver) documentObserver.disconnect();
        documentObserver = null;
      }
    }

    function installHook() {
      if (
        !prototype ||
        typeof originalAttachShadow !== "function" ||
        !attachDescriptor ||
        prototype.attachShadow !== originalAttachShadow
      ) return;
      try {
        wrappedAttachShadow = function (...args) {
          const root = Reflect.apply(originalAttachShadow, this, args);
          if (active && args[0] && args[0].mode === "closed") observeRoot(root);
          return root;
        };
        Object.defineProperty(prototype, "attachShadow", {
          ...attachDescriptor,
          value: wrappedAttachShadow,
        });
      } catch {
        wrappedAttachShadow = null;
      }
    }

    function restoreHook() {
      if (!prototype || !wrappedAttachShadow ||
          prototype.attachShadow !== wrappedAttachShadow) return;
      try { Object.defineProperty(prototype, "attachShadow", attachDescriptor); } catch {
        // Do not overwrite a page-owned replacement.
      }
    }

    function stop() {
      if (reportTimer !== null) clearTimeout(reportTimer);
      reportTimer = null;
      if (documentObserver) documentObserver.disconnect();
      documentObserver = null;
      for (const [root, record] of roots) disconnectRoot(root, record);
      restoreHook();
    }

    function start() {
      installHook();
      observeDocument();
      for (const [root, record] of roots) connectRoot(root, record);
      reportSnapshot(true);
    }

    target.addEventListener("message", (event) => {
      if (event.source !== target || !event.data ||
          event.data.channel !== CHANNEL) return;
      if (event.data.type === "closed-shadow-snapshot-request") {
        reportSnapshot(true);
      } else if (event.data.type === "disable") {
        active = false;
        stop();
      } else if (event.data.type === "enable") {
        active = true;
        start();
      }
    });

    start();
    return true;
  }

  if (page) install(page);
  if (!page && typeof module !== "undefined" && module.exports) {
    module.exports = { installClosedShadowVideoSniffer: install };
  }
})(typeof window !== "undefined" ? window : null);
