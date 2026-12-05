// Main-world response-prefix detector for opaque streaming manifests.
// It observes only successful GET responses with generic text/binary MIME types.
// The original fetch/XHR response is never consumed or replaced.
(function installVideoPageSniffer(page) {
  "use strict";

  const CHANNEL = "grab-video-response-sniffer-v1";
  const INSTALL_FLAG = "__grabVideoResponseSnifferV1";
  const MAX_PREFIX_BYTES = 16 * 1024;
  // XHR exposes the entire responseText, unlike fetch's streamed prefix read.
  // Bound that materialization separately from the smaller signature prefix.
  const MAX_XHR_INSPECTION_BYTES = 2 * 1024 * 1024;
  const MAX_PENDING_CANDIDATES = 16;
  const MAX_SEEN_CANDIDATES = 128;
  const RESPONSE_READ_TIMEOUT_MS = 1200;
  const MAX_CONCURRENT_BODY_READS = 4;
  const GENERIC_CONTENT_TYPES = new Set([
    "",
    "text/plain",
    "text/xml",
    "application/xml",
    "application/octet-stream",
    "application/x-octet-stream",
    "binary/octet-stream",
  ]);

  function stripXmlPreamble(value) {
    let text = String(value || "").replace(/^\uFEFF/, "").trimStart();
    while (text.startsWith("<?") || text.startsWith("<!--")) {
      const processingInstruction = text.startsWith("<?");
      const end = text.indexOf(processingInstruction ? "?>" : "-->");
      if (end < 0) return "";
      text = text.slice(end + (processingInstruction ? 2 : 3)).trimStart();
    }
    return text;
  }

  function detectManifestKind(value) {
    const text = String(value || "").replace(/^\uFEFF/, "").trimStart();
    if (text.startsWith("#EXTM3U")) return "hls";

    const xml = stripXmlPreamble(text);
    if (/^<(?:[\w.-]+:)?MPD(?=[\s>])/i.test(xml)) return "dash";
    return null;
  }

  function genericContentType(value) {
    const contentType = String(value || "")
      .toLowerCase()
      .split(";")[0]
      .trim();
    return GENERIC_CONTENT_TYPES.has(contentType);
  }

  function declaredLengthExceedsLimit(value) {
    if (typeof value !== "string" || !/^\s*\d+\s*$/.test(value)) return false;
    return Number(value) > MAX_XHR_INSPECTION_BYTES;
  }

  function normalizeHttpUrl(value, target) {
    if (typeof value !== "string" || value.length === 0 || value.length > 8192) return null;
    try {
      const url = new URL(value, target && target.location && target.location.href);
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username ||
        url.password ||
        /\.(?:m3u8|m3u|mpd)$/i.test(url.pathname) ||
        /\/(?:master|playlist|manifest)\.txt$/i.test(url.pathname)
      ) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function installPageSniffer(target) {
    if (!target || typeof target.addEventListener !== "function" ||
        typeof target.postMessage !== "function") return false;
    try {
      if (target[INSTALL_FLAG]) return false;
      Object.defineProperty(target, INSTALL_FLAG, { value: true });
    } catch {
      return false;
    }

    let active = true;
    let bridgeReady = false;
    let activeBodyReads = 0;
    const activeReaders = new Set();
    const pending = [];
    const seen = new Map();

    function postCandidate(rawUrl, kind) {
      if (!active || (kind !== "hls" && kind !== "dash")) return;
      const url = normalizeHttpUrl(rawUrl, target);
      if (!url) return;
      const key = kind + "\u0000" + url;
      if (seen.has(key)) return;
      seen.set(key, true);
      if (seen.size > MAX_SEEN_CANDIDATES) {
        seen.delete(seen.keys().next().value);
      }

      const candidate = { channel: CHANNEL, type: "candidate", url, kind };
      if (bridgeReady) {
        target.postMessage(candidate, "*");
      } else if (pending.length < MAX_PENDING_CANDIDATES) {
        pending.push(candidate);
      }
    }

    target.addEventListener("message", (event) => {
      if (event.source !== target || !event.data || event.data.channel !== CHANNEL) return;
      if (event.data.type === "enable") {
        if (!wrappedFetch && !wrappedOpen && !wrappedSend) return;
        active = true;
        if (wrappedFetch && target.fetch === originalFetch) target.fetch = wrappedFetch;
        if (wrappedOpen && prototype.open === originalOpen) prototype.open = wrappedOpen;
        if (wrappedSend && prototype.send === originalSend) prototype.send = wrappedSend;
        bridgeReady = false;
        attempts = 0;
        if (handshakeTimer === null) handshakeTimer = setInterval(ping, 50);
        ping();
        return;
      }
      if (event.data.type === "disable") {
        active = false;
        if (handshakeTimer !== null) clearInterval(handshakeTimer);
        handshakeTimer = null;
        for (const reader of activeReaders) {
          const cancelled = reader.cancel();
          if (cancelled && typeof cancelled.catch === "function") cancelled.catch(() => {});
        }
        activeReaders.clear();
        if (wrappedFetch && target.fetch === wrappedFetch) target.fetch = originalFetch;
        if (wrappedOpen && prototype.open === wrappedOpen) prototype.open = originalOpen;
        if (wrappedSend && prototype.send === wrappedSend) prototype.send = originalSend;
        return;
      }
      if (event.data.type !== "ready") return;
      bridgeReady = true;
      while (pending.length > 0) target.postMessage(pending.shift(), "*");
    });

    function inspectText(url, contentType, value) {
      if (!genericContentType(contentType)) return;
      const kind = detectManifestKind(value);
      if (kind) postCandidate(url, kind);
    }

    async function readPrefix(response) {
      let reader;
      let timeout;
      try {
        const clone = response.clone();
        if (!clone.body || typeof clone.body.getReader !== "function") return "";
        reader = clone.body.getReader();
        activeReaders.add(reader);
        const prefix = new Uint8Array(MAX_PREFIX_BYTES);
        let length = 0;
        timeout = setTimeout(() => {
          if (reader) {
            const cancelled = reader.cancel();
            if (cancelled && typeof cancelled.catch === "function") cancelled.catch(() => {});
          }
        }, RESPONSE_READ_TIMEOUT_MS);

        while (length < MAX_PREFIX_BYTES) {
          const result = await reader.read();
          if (!result || result.done || !result.value) break;
          const count = Math.min(result.value.byteLength, MAX_PREFIX_BYTES - length);
          prefix.set(result.value.subarray(0, count), length);
          length += count;
          if (count === 0) break;
        }
        return new TextDecoder("utf-8").decode(prefix.subarray(0, length));
      } catch {
        return "";
      } finally {
        if (timeout) clearTimeout(timeout);
        if (reader) {
          activeReaders.delete(reader);
          const cancelled = reader.cancel();
          if (cancelled && typeof cancelled.catch === "function") cancelled.catch(() => {});
        }
      }
    }

    function requestUrl(input) {
      if (typeof input === "string") return input;
      try {
        if (input && typeof input.url === "string") return input.url;
        if (input && typeof input.href === "string") return input.href;
      } catch {
        // Failed access on page-owned objects only suppresses optional sniffing.
      }
      return null;
    }

    function requestMethod(input, init) {
      const method = init && init.method
        ? init.method
        : (input && typeof input === "object" && input.method) || "GET";
      try {
        return String(method).toUpperCase();
      } catch {
        // Optional observation must not change the page's fetch behaviour.
        return null;
      }
    }

    const originalFetch = target.fetch;
    let wrappedFetch = null;
    if (typeof originalFetch === "function") {
      try {
        wrappedFetch = function (...args) {
          const originalPromise = Reflect.apply(originalFetch, this, args);
          if (
            requestMethod(args[0], args[1]) !== "GET" ||
            !originalPromise ||
            typeof originalPromise.then !== "function"
          ) return originalPromise;

          originalPromise.then((response) => {
            if (
              !active ||
              !response ||
              response.status !== 200 ||
              response.type === "opaque" ||
              response.type === "opaqueredirect" ||
              response.bodyUsed ||
              typeof response.clone !== "function"
            ) return;
            const contentType = response.headers && response.headers.get
              ? response.headers.get("content-type")
              : "";
            if (!genericContentType(contentType)) return;
            const url = normalizeHttpUrl(response.url || requestUrl(args[0]), target);
            if (!url || activeBodyReads >= MAX_CONCURRENT_BODY_READS) return;
            activeBodyReads += 1;
            readPrefix(response)
              .then((prefix) => inspectText(url, contentType, prefix))
              .catch(() => {})
              .finally(() => { activeBodyReads -= 1; });
          }).catch(() => {});
          return originalPromise;
        };
        target.fetch = wrappedFetch;
      } catch {
        wrappedFetch = null;
        // Read-only detection is optional; preserve the page fetch implementation.
      }
    }

    const Xhr = target.XMLHttpRequest;
    const prototype = Xhr && Xhr.prototype;
    let originalOpen = null;
    let originalSend = null;
    let wrappedOpen = null;
    let wrappedSend = null;
    if (prototype && typeof prototype.open === "function" &&
        typeof prototype.send === "function") {
      const requestUrls = new WeakMap();
      originalOpen = prototype.open;
      originalSend = prototype.send;
      try {
        wrappedOpen = function (method, url, ...args) {
          const result = Reflect.apply(originalOpen, this, [method, url, ...args]);
          const requestedUrl = requestUrl(url);
          if (requestMethod(null, { method }) === "GET" && requestedUrl) {
            requestUrls.set(this, requestedUrl);
          } else {
            requestUrls.delete(this);
          }
          return result;
        };
        wrappedSend = function (...args) {
          const requestedUrl = requestUrls.get(this);
          if (requestedUrl && typeof this.addEventListener === "function") {
            this.addEventListener("load", () => {
              try {
                if (
                  !active ||
                  this.status !== 200 ||
                  (this.responseType !== "" && this.responseType !== "text")
                ) return;
                const contentType = this.getResponseHeader("content-type") || "";
                if (!genericContentType(contentType)) return;
                if (declaredLengthExceedsLimit(this.getResponseHeader("content-length"))) return;
                const url = normalizeHttpUrl(this.responseURL || requestedUrl, target);
                if (!url) return;
                const responseText = this.responseText;
                if (typeof responseText !== "string") return;
                inspectText(url, contentType, responseText.slice(0, MAX_PREFIX_BYTES));
              } catch {
                // Accessing responseText is forbidden for non-text response types.
              }
            }, { once: true });
          }
          return Reflect.apply(originalSend, this, args);
        };
        prototype.open = wrappedOpen;
        prototype.send = wrappedSend;
      } catch {
        if (wrappedOpen && prototype.open === wrappedOpen) prototype.open = originalOpen;
        if (wrappedSend && prototype.send === wrappedSend) prototype.send = originalSend;
        wrappedOpen = null;
        wrappedSend = null;
        // XHR may be non-writable in hardened page environments.
      }
    }

    // The bridge can be installed before or after this MAIN-world script.
    let attempts = 0;
    let handshakeTimer = null;
    const ping = () => {
      if (!active || bridgeReady || attempts >= 40) {
        if (handshakeTimer !== null) clearInterval(handshakeTimer);
        handshakeTimer = null;
        return;
      }
      attempts += 1;
      target.postMessage({ channel: CHANNEL, type: "ping" }, "*");
    };
    handshakeTimer = setInterval(ping, 50);
    ping();
    return true;
  }

  // Keep the test-only CommonJS hook out of page contexts where a site may
  // expose a global "module" object of its own.
  if (!page && typeof module !== "undefined" && module.exports) {
    module.exports = { detectManifestKind, genericContentType, normalizeHttpUrl, installPageSniffer };
  }
  if (page) installPageSniffer(page);
})(typeof window !== "undefined" ? window : null);
