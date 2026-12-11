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

  function installClosedShadowVideoBridge(target) {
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
      if (!message || message.type !== "closed-shadow-videos") return;
      publish(message);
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
      // requestId is a page-visible correlation value, not authentication.
      // Close unrelated transfers and stop later page listeners from seeing
      // the transferred endpoint when this capture listener wins the race.
      if (event.data.requestId !== requestId) {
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
        target.postMessage({
          channel: CHANNEL,
          type: "closed-shadow-connect-request",
          requestId,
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

    function sendToWorker(message) {
      try {
        const result = runtimeExtension.runtime.sendMessage(message);
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch {
        // The worker can be restarting or the extension can be updating.
      }
    }

    if (runtimeExtension.runtime.onMessage) {
      runtimeExtension.runtime.onMessage.addListener((message) => {
        if (message && message.type === "grab-disable-video-sniffer") {
          target.postMessage({ channel: CHANNEL, type: "disable" }, "*");
        } else if (message && message.type === "grab-enable-video-sniffer") {
          target.postMessage({ channel: CHANNEL, type: "enable" }, "*");
        }
      });
    }

    target.addEventListener("message", (event) => {
      if (event.source !== target || !event.data || event.data.channel !== CHANNEL) return;
      if (event.data.type === "ping") {
        target.postMessage({ channel: CHANNEL, type: "ready" }, "*");
        return;
      }
      // Limitation: same-window page scripts can post these messages too,
      // so candidates are not authenticated as coming from the sniffer.
      // The worker mitigates by refusing non-public literal hosts and
      // rate-limiting this path; a capability channel (MessagePort) would
      // be needed to authenticate the sender itself.
      if (event.data.type !== "candidate") return;

      const { url: rawUrl, kind } = event.data;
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
      sendToWorker({
        type: "grab-manifest-body-detected",
        url: url.href,
        kind,
      });
    });
    return true;
  }

  if (!page && typeof module !== "undefined" && module.exports) {
    module.exports = { installClosedShadowVideoBridge };
  }
  if (page && extension) {
    installClosedShadowVideoBridge(page);
    installManifestCandidateBridge(page, extension);
  }
})(typeof window !== "undefined" ? window : null,
   typeof chrome !== "undefined" ? chrome : null);
