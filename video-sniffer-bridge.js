// Isolated-world bridges for page-world media observations.
// Closed-shadow video metadata travels only over a transferred MessagePort.
// The isolated world creates the channel and transfers one endpoint inside the
// connect request; MAIN intercepts that transfer in the capture phase before
// page listeners can observe it.
(function installVideoSnifferBridge(page, extension) {
  "use strict";

  const CHANNEL = "grab-video-response-sniffer-v1";
  const CLOSED_SHADOW_BRIDGE_KEY = "__grabClosedShadowVideoBridge";
  // Worlds share the DOM, not JS expandos, so readiness travels as an
  // attribute. The page can write it too: this is a hint, not authentication.
  const CLOSED_SHADOW_READY_ATTRIBUTE = "data-grab-closed-shadow-ready";
  const ALLOWED_KINDS = new Set(["hls", "dash"]);
  // Keep in sync with captions.js MAX_TRACK_LIST_BYTES (and the page-context
  // fetch cap in video-page-sniffer.js): the MAIN world is page-controlled,
  // so nothing larger than the worker's budget may cross this boundary.
  const MAX_TRACK_LIST_BYTES = 256 * 1024;
  // Keep in sync with MAX_PLAYLIST_PREFIX_CHARS (video-page-sniffer.js) and
  // MAX_CAPTURED_HLS_TEXT_CHARS (video-menu.js): MAIN is page-controlled, so
  // the playlist text crossing this boundary stays inside the worker's budget.
  const MAX_PLAYLIST_TEXT_CHARS = 16 * 1024;
  const PLAYLIST_SIGNATURE = /^\uFEFF?\s*#EXTM3U/;
  // Same shape the worker mints in captions.js fetchTrackListViaPage.
  const TRACK_LIST_REQUEST_ID = /^[0-9a-f]{32}$/;
  const RETRY_DELAY_MIN_MS = 50;
  const RETRY_DELAY_MAX_MS = 2000;
  // MAIN acknowledges a promoted port with {type:"bridge-ready"}. Without it
  // the port may be dead (no MAIN listener), so release it and retry.
  const PORT_ACK_TIMEOUT_MS = 1000;

  function installClosedShadowVideoBridge(target, runtimeExtension) {
    if (
      !target ||
      typeof target.postMessage !== "function" ||
      !target.crypto ||
      typeof target.crypto.getRandomValues !== "function"
    ) return null;
    const existing = globalThis[CLOSED_SHADOW_BRIDGE_KEY];
    if (existing) return existing;

    // Capture the constructor once: a retry must use the same primitive as
    // the first attempt even if the page later replaces the global.
    const NativeMessageChannel = target.MessageChannel;

    let port = null;
    let portAckTimer = null;
    let latestMessage = null;
    let retryTimer = null;
    let retryDelay = RETRY_DELAY_MIN_MS;
    let disposed = false;
    const subscribers = new Set();
    let desiredControl = null;
    let pendingFetches = [];
    let runtimeMessageListener = null;

    function randomRequestId() {
      const bytes = new Uint8Array(16);
      target.crypto.getRandomValues(bytes);
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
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
      if (message.type === "bridge-ready") {
        clearPortAckTimer();
        return;
      }
      if (message.type === "track-list-result") {
        const requestId = message.requestId;
        const text = typeof message.text === "string" ? message.text : null;
        // MAIN is untrusted: forward only a well-formed request id and a
        // body within the worker's byte budget.
        if (
          typeof requestId !== "string" ||
          !TRACK_LIST_REQUEST_ID.test(requestId)
        ) return;
        if (text !== null && text.length > MAX_TRACK_LIST_BYTES) return;
        try {
          const result = runtimeExtension?.runtime?.sendMessage({
            type: "grab-track-list-result",
            requestId,
            text,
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
      const { url: rawUrl, kind, source } = message;
      if (
        typeof rawUrl !== "string" ||
        rawUrl.length > 8192 ||
        !ALLOWED_KINDS.has(kind) ||
        (source !== undefined && source !== "player-api" && source !== "page-config")
      ) return;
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
      let playlist = null;
      if (
        kind === "hls" &&
        typeof message.playlist === "string" &&
        message.playlist.length <= MAX_PLAYLIST_TEXT_CHARS &&
        PLAYLIST_SIGNATURE.test(message.playlist)
      ) playlist = message.playlist;
      try {
        const result = runtimeExtension?.runtime?.sendMessage({
          type: "grab-manifest-body-detected",
          url: url.href,
          kind,
          ...(source === "player-api" || source === "page-config" ? { source } : {}),
          ...(playlist ? { playlist } : {}),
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

    function clearRetryTimer() {
      if (retryTimer !== null && typeof target.clearTimeout === "function") {
        target.clearTimeout(retryTimer);
      }
      retryTimer = null;
    }

    function clearPortAckTimer() {
      if (portAckTimer !== null && typeof target.clearTimeout === "function") {
        target.clearTimeout(portAckTimer);
      }
      portAckTimer = null;
    }

    // Back off instead of giving up: the MAIN-world observer may register
    // after this bridge, and a document never runs out of retries.
    function scheduleRetry() {
      if (disposed || port || retryTimer !== null ||
          typeof target.setTimeout !== "function") return;
      retryTimer = target.setTimeout(() => {
        retryTimer = null;
        requestPort();
        scheduleRetry();
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, RETRY_DELAY_MAX_MS);
    }

    function releasePort() {
      clearPortAckTimer();
      if (port && typeof port.close === "function") {
        try { port.close(); } catch {}
      }
      port = null;
      retryDelay = RETRY_DELAY_MIN_MS;
      scheduleRetry();
    }

    function requestPort() {
      if (disposed || port) return;
      // The readiness attribute is only a hint the page can forge; the real
      // control is video-scripts.js registering this bridge only after the
      // MAIN-world observer registered. Still, do not hand out a request
      // while that observer is plainly absent.
      if (!mainObserverReady()) return;
      if (typeof NativeMessageChannel !== "function") return;
      let requestId;
      let channel;
      try {
        // Rotate the id per attempt: a retry after a closed port must be a
        // request MAIN has not seen and can therefore accept again.
        requestId = randomRequestId();
        channel = new NativeMessageChannel();
      } catch {
        return;
      }
      const nextPort = channel.port1;
      try {
        nextPort.addEventListener("message", onPortMessage);
        if (typeof nextPort.start === "function") nextPort.start();
        target.postMessage({
          channel: CHANNEL,
          type: "closed-shadow-connect-request",
          requestId,
        }, "*", [channel.port2]);
      } catch {
        if (typeof nextPort.close === "function") nextPort.close();
        if (channel.port2 && typeof channel.port2.close === "function") {
          channel.port2.close();
        }
        return;
      }
      port = nextPort;
      retryDelay = RETRY_DELAY_MIN_MS;
      clearRetryTimer();
      if (typeof target.setTimeout === "function") {
        portAckTimer = target.setTimeout(() => {
          portAckTimer = null;
          if (port !== nextPort) return;
          releasePort();
        }, PORT_ACK_TIMEOUT_MS);
      }
      try { port.postMessage({ type: "port-ready", requestId }); } catch {}
      if (desiredControl) {
        try { port.postMessage({ type: desiredControl }); } catch {}
      }
      for (const pending of pendingFetches) {
        try { port.postMessage(pending); } catch {}
      }
      pendingFetches = [];
      // The observer may already hold media from before this channel
      // existed (or from before it was re-established).
      try { port.postMessage({ type: "snapshot-request" }); } catch {}
    }

    function requestSnapshot() {
      if (disposed) return false;
      if (!port) {
        requestPort();
        if (!port) return false;
      }
      try {
        port.postMessage({ type: "snapshot-request" });
        return true;
      } catch {
        releasePort();
        return false;
      }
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
        clearRetryTimer();
        clearPortAckTimer();
        if (
          runtimeMessageListener &&
          runtimeExtension?.runtime?.onMessage?.removeListener
        ) {
          runtimeExtension.runtime.onMessage.removeListener(runtimeMessageListener);
        }
        runtimeMessageListener = null;
        if (port && typeof port.close === "function") port.close();
        port = null;
        pendingFetches = [];
        latestMessage = null;
        desiredControl = null;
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

    if (
      runtimeExtension &&
      runtimeExtension.runtime &&
      runtimeExtension.runtime.onMessage &&
      typeof runtimeExtension.runtime.onMessage.addListener === "function"
    ) {
      runtimeMessageListener = (message) => {
        if (message && message.type === "grab-disable-video-sniffer") {
          api.setControl("disable");
        } else if (message && message.type === "grab-enable-video-sniffer") {
          api.setControl("enable");
        } else if (message && message.type === "grab-fetch-track-list") {
          api.requestTrackListFetch(message.requestId, message.url);
        }
      };
      runtimeExtension.runtime.onMessage.addListener(runtimeMessageListener);
    }

    requestPort();
    scheduleRetry();
    return api;
  }

  if (!page && typeof module !== "undefined" && module.exports) {
    module.exports = { installClosedShadowVideoBridge };
  }
  if (page && extension) {
    installClosedShadowVideoBridge(page, extension);
  }
})(typeof window !== "undefined" ? window : null,
   typeof chrome !== "undefined" ? chrome : null);
