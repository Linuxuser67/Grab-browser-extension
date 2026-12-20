// Isolated-world bridges for page-world media observations.
// Closed-shadow video metadata travels only over a transferred MessagePort.
// Page messages used for the handoff contain no media data; the transfer event
// is intercepted in the capture phase before page listeners can observe it.
(function installVideoSnifferBridge(page, extension) {
  "use strict";

  const CHANNEL = "grab-video-response-sniffer-v1";
  const CLOSED_SHADOW_BRIDGE_KEY = "__grabClosedShadowVideoBridge";
  // Worlds share the DOM, not JS expandos, so readiness travels as an
  // attribute. The page can write it too: this is a hint, not authentication.
  const CLOSED_SHADOW_READY_ATTRIBUTE = "data-grab-closed-shadow-ready";
  const ALLOWED_KINDS = new Set(["hls", "dash"]);

  function installClosedShadowVideoBridge(target, runtimeExtension) {
    if (
      !target ||
      typeof target.addEventListener !== "function" ||
      typeof target.postMessage !== "function"
    ) return null;
    const existing = globalThis[CLOSED_SHADOW_BRIDGE_KEY];
    if (existing) return existing;

    let port = null;
    let latestMessage = null;
    let retryTimer = null;
    let attempts = 0;
    let disposed = false;
    const subscribers = new Set();
    let requestId = null;
    let currentSecret = null;
    let desiredControl = null;
    let pendingFetches = [];
    try {
      const bytes = new Uint8Array(16);
      target.crypto.getRandomValues(bytes);
      requestId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      // Without secure randomness, do not expose a weaker handoff token.
      return null;
    }

    function publish(message) {
      latestMessage = message;
      for (const listener of subscribers) {
        try { listener(message); } catch {
          // A consumer callback cannot break the isolated bridge.
        }
      }
    }

    function onPortMessage(event) {
      const message = event && event.data;
      if (!message) return;
      if (message.type === "track-list-result") {
        try {
          const result = runtimeExtension?.runtime?.sendMessage({
            type: "grab-track-list-result",
            requestId: message.requestId,
            text: typeof message.text === "string" ? message.text : null,
          });
          if (result && typeof result.catch === "function") result.catch(() => {});
        } catch {}
        return;
      }
      if (message.type === "candidate") {
        forwardCandidate(message);
        return;
      }
      if (message.type !== "closed-shadow-videos") return;
      publish(message);
    }

    // Candidates arrive only over this port (created by the genuine
    // MAIN-world sniffer handshake), never as window messages.
    function forwardCandidate(message) {
      const { url: rawUrl, kind } = message;
      if (typeof rawUrl !== "string" || rawUrl.length > 8192 || !ALLOWED_KINDS.has(kind)) return;
      let url;
      try {
        url = new URL(rawUrl);
      } catch {
        return;
      }
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username ||
        url.password
      ) return;
      try {
        const result = runtimeExtension?.runtime?.sendMessage({
          type: "grab-manifest-body-detected",
          url: url.href,
          kind,
        });
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch {
        // The worker can be restarting or the extension can be updating.
      }
    }

    function requestTrackListFetch(requestId, url) {
      const message = { type: "fetch-track-list", requestId, url };
      if (port) {
        try { port.postMessage(message); } catch {}
      } else {
        pendingFetches.push(message);
      }
    }

    function onPortTransfer(event) {
      if (
        event.isTrusted !== true ||
        event.source !== target ||
        !event.data ||
        event.data.channel !== CHANNEL ||
        event.data.type !== "closed-shadow-port" ||
        port ||
        disposed ||
        requestId === null
      ) return;

      const transferredPort = event.ports && event.ports[0];
      if (!transferredPort) return;
      // requestId + the rotating secret echo only tie the transfer to the
      // first handshake: both values are page-visible, so they authenticate
      // nothing against a hostile page. The real defense is ordering: the
      // genuine MAIN-world sniffer is registered at document_start, and this
      // bridge accepts only the first valid port.
      // Close unrelated transfers and stop later page listeners from seeing
      // the transferred endpoint when this capture listener wins the race.
      if (event.data.requestId !== requestId || event.data.secret !== currentSecret) {
        if (typeof event.stopImmediatePropagation === "function") {
          event.stopImmediatePropagation();
        }
        if (typeof transferredPort.close === "function") transferredPort.close();
        return;
      }

      // Keep the transferred endpoint in the isolated bridge and suppress
      // later page listeners when this capture listener runs first. The
      // page-visible requestId does not authenticate the sender.
      if (typeof event.stopImmediatePropagation === "function") {
        event.stopImmediatePropagation();
      }
      port = transferredPort;
      port.addEventListener("message", onPortMessage);
      if (typeof port.start === "function") port.start();
      if (retryTimer !== null) target.clearInterval(retryTimer);
      retryTimer = null;
      port.postMessage({ type: "port-ready", requestId });
      if (desiredControl) {
        try { port.postMessage({ type: desiredControl }); } catch {}
      }
      for (const pending of pendingFetches) {
        try { port.postMessage(pending); } catch {}
      }
      pendingFetches = [];
      requestId = null;
      requestSnapshot();
    }

    function mainObserverReady() {
      try {
        const documentElement = target.document && target.document.documentElement;
        return Boolean(
          documentElement &&
          documentElement.getAttribute(CLOSED_SHADOW_READY_ATTRIBUTE) === "1"
        );
      } catch {
        return false;
      }
    }

    function requestPort() {
      if (disposed || port) return;
      // The readiness attribute is only a hint the page can forge; the real
      // control is video-scripts.js registering this bridge only after the
      // MAIN-world observer registered. Still, do not hand out requestId
      // while that observer is plainly absent.
      if (!mainObserverReady()) return;
      try {
        const bytes = new Uint8Array(16);
        target.crypto.getRandomValues(bytes);
        currentSecret = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      } catch {
        return;
      }
      try {
        target.postMessage({
          channel: CHANNEL,
          type: "closed-shadow-connect-request",
          requestId,
          secret: currentSecret,
        }, "*");
      } catch {
        // Retry while the MAIN-world sniffer is starting.
      }
    }

    function requestSnapshot() {
      if (disposed) return false;
      if (!port) {
        requestPort();
        return false;
      }
      try {
        port.postMessage({ type: "snapshot-request" });
        return true;
      } catch {
        if (port && typeof port.close === "function") port.close();
        port = null;
        return false;
      }
    }

    target.addEventListener("message", onPortTransfer, true);
    requestPort();
    if (!port && typeof target.setInterval === "function") {
      retryTimer = target.setInterval(() => {
        if (disposed || port || attempts >= 40) {
          target.clearInterval(retryTimer);
          retryTimer = null;
          return;
        }
        attempts += 1;
        requestPort();
      }, 50);
    }

    const api = {
      subscribe(listener) {
        if (typeof listener !== "function" || disposed) return () => {};
        subscribers.add(listener);
        if (latestMessage) {
          try { listener(latestMessage); } catch {
            // A late subscriber cannot break the isolated bridge.
          }
        }
        return () => subscribers.delete(listener);
      },
      requestSnapshot,
      setControl(type) {
        if (type !== "enable" && type !== "disable") return;
        desiredControl = type;
        if (port) {
          try { port.postMessage({ type }); } catch {}
        }
      },
      requestTrackListFetch,
      dispose() {
        if (disposed) return;
        disposed = true;
        if (retryTimer !== null) target.clearInterval(retryTimer);
        retryTimer = null;
        target.removeEventListener("message", onPortTransfer, true);
        if (port && typeof port.close === "function") port.close();
        port = null;
        subscribers.clear();
        if (globalThis[CLOSED_SHADOW_BRIDGE_KEY] === api) {
          delete globalThis[CLOSED_SHADOW_BRIDGE_KEY];
        }
      },
    };

    Object.defineProperty(globalThis, CLOSED_SHADOW_BRIDGE_KEY, {
      configurable: true,
      value: api,
    });
    return api;
  }

  function installManifestCandidateBridge(target, runtimeExtension) {
    if (
      !target ||
      typeof target.addEventListener !== "function" ||
      typeof target.postMessage !== "function" ||
      !runtimeExtension ||
      !runtimeExtension.runtime ||
      typeof runtimeExtension.runtime.sendMessage !== "function"
    ) return false;

    // Candidates and enable/disable travel only over the transferred
    // port (see installClosedShadowVideoBridge): window messages are
    // forgeable by any same-window page script and are ignored here.
    if (runtimeExtension.runtime.onMessage) {
      runtimeExtension.runtime.onMessage.addListener((message) => {
        const api = globalThis[CLOSED_SHADOW_BRIDGE_KEY];
        if (message && message.type === "grab-disable-video-sniffer") {
          api?.setControl?.("disable");
        } else if (message && message.type === "grab-enable-video-sniffer") {
          api?.setControl?.("enable");
        } else if (message && message.type === "grab-fetch-track-list") {
          api?.requestTrackListFetch?.(message.requestId, message.url);
        }
      });
    }
    return true;
  }

  if (!page && typeof module !== "undefined" && module.exports) {
    module.exports = { installClosedShadowVideoBridge };
  }
  if (page && extension) {
    installClosedShadowVideoBridge(page, extension);
    installManifestCandidateBridge(page, extension);
  }
})(typeof window !== "undefined" ? window : null,
   typeof chrome !== "undefined" ? chrome : null);
