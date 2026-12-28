// Main-world detector for manifests hidden in bounded playback responses.
// The original fetch/XHR response is never consumed or replaced.
(function installVideoPageSniffer(page) {
  "use strict";

  const CHANNEL = "grab-video-response-sniffer-v1";
  // Intrinsics used by the page helpers below. Page scripts run after this
  // document_start install and can replace any global (hostile or just a
  // polyfill), so the originals are captured once here.
  const nativeReflectApply = Reflect.apply;
  const nativeString = String;
  const nativeNumberIsFinite = Number.isFinite;
  const nativeMathMin = Math.min;
  const nativeMathMax = Math.max;
  const nativeUint8Array = Uint8Array;
  const nativeUrl = URL;
  const nativeTextDecoder = TextDecoder;
  const nativeTextDecode = nativeTextDecoder && nativeTextDecoder.prototype &&
    nativeTextDecoder.prototype.decode;
  const nativeJsonParse = JSON.parse;
  const nativeObjectKeys = Object.keys;
  const nativeArrayIsArray = Array.isArray;
  const nativeWeakSet = WeakSet;
  const nativeSet = Set;
  const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
  const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const INSTALL_FLAG = "__grabVideoResponseSnifferV1";
  const MAX_PREFIX_BYTES = 16 * 1024;
  const MAX_RESOURCE_TIMING_ENTRIES = 128;
  const MAX_RESOURCE_TIMING_MANIFESTS_PER_SCAN = 8;
  const RESOURCE_TIMING_SCAN_INTERVAL_MS = 1000;
  // XHR exposes the entire responseText, unlike fetch's streamed prefix read.
  // Bound that materialization separately from the smaller signature prefix.
  const MAX_XHR_INSPECTION_BYTES = 2 * 1024 * 1024;
  const MAX_PENDING_CANDIDATES = 16;
  const MAX_PAGE_CONFIG_SCAN_CHARS = 256 * 1024;
  const MAX_PAGE_CONFIG_SCAN_ELEMENTS = 128;
  const MAX_PAGE_CONFIG_MANIFESTS = 4;
  const PAGE_CONFIG_SCAN_INTERVAL_MS = 1000;
  // Keep in sync with captions.js (worker re-checks the same budget).
  const MAX_TRACK_LIST_BYTES = 65536;
  // Port + hooks shared by the two MAIN-world installs in this file.
  // Closure-scoped on purpose: window properties would be readable and
  // callable by any page script (the port is a capability).
  const snifferChannel = {
    port: null,
    portTarget: null,
    onPortReady: null,
    onControl: null,
    onVideoActivity: null,
  };
  const MAX_SEEN_CANDIDATES = 128;
  const BINARY_READ_MIN_INTERVAL_MS = 250;
  const VIDEO_ACTIVITY_WINDOW_MS = 30_000;
  const JSON_INSPECTION_WINDOW_MS = 30_000;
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
  const STREAMING_MANIFEST_CONTENT_TYPES = new Set([
    "application/vnd.apple.mpegurl",
    "application/x-mpegurl",
    "application/mpegurl",
    "audio/mpegurl",
    "audio/x-mpegurl",
    "video/mpegurl",
    "video/x-mpegurl",
    "application/dash+xml",
    "video/vnd.mpeg.dash.mpd",
  ]);
  const TEXT_MANIFEST_CONTENT_TYPES = new Set([
    "text/html",
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
  ]);
  const MAX_CONCURRENT_TEXT_BODY_READS = 2;
  // Keep JSON inspection focused on player-related endpoints; reads remain bounded.
  const MAX_JSON_RESPONSE_BYTES = 256 * 1024;
  const MAX_JSON_INSPECTION_DEPTH = 8;
  const MAX_JSON_INSPECTION_NODES = 2048;
  const MAX_JSON_MANIFEST_CANDIDATES = 8;
  const MAX_JSON_INSPECTIONS_PER_WINDOW = 12;
  const JSON_TYPE_FIELDS = Object.freeze(["type", "mimeType", "contentType", "protocol", "format"]);
  const MEDIA_SEGMENT_DIRECTORY_NAMES = new Set([
    "segment", "segments", "chunk", "chunks",
    "fragment", "fragments", "part", "parts", "init", "initialization",
  ]);
  const MEDIA_SEGMENT_ID = /^(?:\d{1,20}|[a-f0-9]{16,64}|[a-z0-9_-]{1,96}[-_]\d{1,20}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
  const NAMED_MEDIA_SEGMENT = /^(?:seg(?:ment)?|chunk|frag(?:ment)?|init(?:ialization)?|part)[._-]?(?:\d{1,20}|[a-f0-9]{16,64})$/i;
  const MEDIA_SEGMENT_SUFFIXES = [
    ".ts", ".m4s", ".mp4", ".m4a", ".aac", ".mp3", ".webm", ".mkv",
    ".mpg", ".mpeg", ".ogg", ".oga", ".opus", ".wav", ".wma", ".flac",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ];
  const MANIFEST_PATH_TOKENS = new Set([
    "manifest", "playlist", "master", "chunklist", "stream", "live", "hls", "dash",
  ]);
  const JSON_PLAYBACK_PATH_TOKENS = new Set([
    "playback", "player", "video", "videos", "stream", "streams", "live",
    "manifest", "manifests", "playlist", "playlists", "master", "chunklist",
    "hls", "dash", "media", "graphql", "config",
  ]);
  function stripXmlPreamble(value) {
    let text = nativeString(value || "").replace(/^\uFEFF/, "").trimStart();
    while (text.startsWith("<?") || text.startsWith("<!--")) {
      const processingInstruction = text.startsWith("<?");
      const end = text.indexOf(processingInstruction ? "?>" : "-->");
      if (end < 0) return "";
      text = text.slice(end + (processingInstruction ? 2 : 3)).trimStart();
    }
    return text;
  }

  function detectManifestKind(value) {
    const text = nativeString(value || "").replace(/^\uFEFF/, "").trimStart();
    if (text.startsWith("#EXTM3U")) return "hls";

    const xml = stripXmlPreamble(text);
    if (/^<(?:[\w.-]+:)?MPD(?=[\s>])/i.test(xml)) return "dash";
    return null;
  }

  function normalizedContentType(value) {
    return nativeString(value || "")
      .toLowerCase()
      .split(";")[0]
      .trim();
  }

  function genericContentType(value) {
    return GENERIC_CONTENT_TYPES.has(normalizedContentType(value));
  }

  function streamingManifestContentType(value) {
    return STREAMING_MANIFEST_CONTENT_TYPES.has(normalizedContentType(value));
  }

  function jsonContentType(value) {
    const type = normalizedContentType(value);
    return type === "application/json" ||
      type === "text/json" ||
      /^(?:application|text)\/[a-z0-9!#$&^_.+-]+\+json$/.test(type);
  }

  function isPlaybackJsonEndpoint(value, target) {
    try {
      const pathname = new nativeUrl(
        value,
        target && target.location && target.location.href,
      ).pathname.toLowerCase();
      return pathname.split(/[\\/._-]+/).some((token) =>
        JSON_PLAYBACK_PATH_TOKENS.has(token)
      );
    } catch {
      return false;
    }
  }

  function responseInspectionClass(contentType, url, videoActive, target) {
    if (streamingManifestContentType(contentType)) return "manifest";
    if (TEXT_MANIFEST_CONTENT_TYPES.has(normalizedContentType(contentType))) return "text-manifest";
    if (jsonContentType(contentType)) {
      return isPlaybackJsonEndpoint(url, target) ? "json" : null;
    }
    if (!genericContentType(contentType)) return null;
    try {
      const pathname = new nativeUrl(
        url,
        target && target.location && target.location.href,
      ).pathname.toLowerCase();
      const basename = pathname.slice(pathname.lastIndexOf("/") + 1);
      const parentPath = pathname.slice(0, pathname.lastIndexOf("/"));
      const parent = parentPath.slice(parentPath.lastIndexOf("/") + 1);
      if (
        MEDIA_SEGMENT_SUFFIXES.some((suffix) => pathname.endsWith(suffix)) ||
        (MEDIA_SEGMENT_DIRECTORY_NAMES.has(parent) && MEDIA_SEGMENT_ID.test(basename)) ||
        NAMED_MEDIA_SEGMENT.test(basename)
      ) return null;

      if (/\.(?:m3u8?|mpd)$/.test(pathname)) return "manifest";
      const tokens = pathname.split("/").flatMap((segment) =>
        segment.split(".").flatMap((part) => part.split("_").flatMap((piece) => piece.split("-")))
      );
      if (tokens.some((token) => MANIFEST_PATH_TOKENS.has(token))) return "manifest";
      return videoActive ? "binary" : "manifest";
    } catch {
      return null;
    }
  }

  function declaredLengthExceedsLimit(value) {
    if (typeof value !== "string" || !/^\s*\d+\s*$/.test(value)) return false;
    return Number(value) > MAX_XHR_INSPECTION_BYTES;
  }

  function declaredLengthExceedsJsonLimit(value) {
    if (typeof value !== "string" || !/^\s*\d+\s*$/.test(value)) return false;
    return Number(value) > MAX_JSON_RESPONSE_BYTES;
  }

  // URL-only candidacy rejects named text endpoints and playlist
  // extensions, which the webRequest layer handles by URL/content type.
  // `allowTextManifest` is only for callers that verify the body signature
  // first (#EXTM3U/MPD), where the name alone must not veto the candidate:
  // if the webRequest route misses such a playlist, the verified body is
  // the remaining evidence. The shared URL fixture exercises the default.
  function normalizeHttpUrl(value, target, allowTextManifest = false, allowManifestPath = false) {
    if (typeof value !== "string" || value.length === 0 || value.length > 8192) return null;
    try {
      const url = new nativeUrl(value, target && target.location && target.location.href);
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username ||
        url.password ||
        (!allowManifestPath && /\.(?:m3u8|m3u|mpd)$/i.test(url.pathname)) ||
        (!allowTextManifest && /\/(?:master|playlist|manifest)\.txt$/i.test(url.pathname))
      ) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function installPageSniffer(target) {
    if (!target || typeof target.addEventListener !== "function" ||
        typeof target.postMessage !== "function") return false;

    // Capture from the actual target document at installation time. Tests
    // install the sniffer into a supplied page object after loading this file.
    let nativePerformance = null;
    let nativePerformanceGetEntriesByType = null;
    try {
      nativePerformance = target.performance || null;
      nativePerformanceGetEntriesByType =
        nativePerformance && typeof nativePerformance.getEntriesByType === "function"
          ? nativePerformance.getEntriesByType
          : null;
    } catch {
      // Resource Timing is optional; the response and player hooks remain active.
    }

    try {
      if (target[INSTALL_FLAG]) return false;
      Object.defineProperty(target, INSTALL_FLAG, { value: true });
    } catch {
      return false;
    }

    let active = true;
    let bridgeReady = false;
    let snifferPort = null;
    let activeManifestBodyReads = 0;
    let activeTextBodyReads = 0;
    let activeBinaryBodyReads = 0;
    let activeJsonBodyReads = 0;
    let jsonInspectionCount = 0;
    let jsonInspectionWindowStartedAt = 0;
    let lastBinaryReadAt = 0;
    let lastVideoActivityAt = 0;
    let lastPageConfigScanAt = 0;
    let lastResourceTimingScanAt = 0;
    const videoActivityListeners = [];
    let removeVideoActivityListeners = () => {};
    const activeReaders = new Set();
    const pending = [];
    const seen = new Map();

    function noteVideoActivity(event) {
      try {
        const video = event && event.target;
        const tagName = video && (video.tagName || video.nodeName);
        if (tagName && nativeString(tagName).toUpperCase() === "VIDEO") {
          lastVideoActivityAt = Date.now();
          scanPageConfigManifests();
          scanResourceTimingManifests();
        }
      } catch {
        // Page-owned event targets are optional evidence only.
      }
    }

    function installVideoActivityListeners() {
      const document = target.document;
      if (
        videoActivityListeners.length > 0 ||
        !document ||
        typeof document.addEventListener !== "function"
      ) return;
      for (const type of ["loadstart", "play", "playing", "loadedmetadata"]) {
        try {
          document.addEventListener(type, noteVideoActivity, true);
          videoActivityListeners.push(type);
        } catch {
          // Activity evidence is optional; retain the ordinary manifest path.
        }
      }
      removeVideoActivityListeners = () => {
        for (const type of videoActivityListeners) {
          try { document.removeEventListener(type, noteVideoActivity, true); } catch {}
        }
        videoActivityListeners.length = 0;
      };
    }

    function reserveBinaryRead() {
      const now = Date.now();
      if (
        activeBinaryBodyReads >= 1 ||
        now - lastBinaryReadAt < BINARY_READ_MIN_INTERVAL_MS
      ) return false;
      activeBinaryBodyReads += 1;
      lastBinaryReadAt = now;
      return true;
    }

    function releaseBinaryRead() {
      activeBinaryBodyReads = Math.max(0, activeBinaryBodyReads - 1);
    }

    function reserveJsonInspection() {
      if (activeJsonBodyReads >= 1) return false;
      const now = Date.now();
      if (
        jsonInspectionWindowStartedAt === 0 ||
        now - jsonInspectionWindowStartedAt >= JSON_INSPECTION_WINDOW_MS
      ) {
        jsonInspectionWindowStartedAt = now;
        jsonInspectionCount = 0;
      }
      if (jsonInspectionCount >= MAX_JSON_INSPECTIONS_PER_WINDOW) return false;
      jsonInspectionCount += 1;
      activeJsonBodyReads += 1;
      return true;
    }

    function releaseJsonInspection() {
      activeJsonBodyReads = Math.max(0, activeJsonBodyReads - 1);
    }

    function hasRecentVideoActivity() {
      return lastVideoActivityAt > 0 &&
        Date.now() - lastVideoActivityAt <= VIDEO_ACTIVITY_WINDOW_MS;
    }

    // Resource Timing can retain manifest requests made before this detector
    // started listening. Backfill only explicit playlist suffixes; never read
    // response bodies or promote ordinary media resources.
    function scanResourceTimingManifests() {
      if (
        !active ||
        !hasRecentVideoActivity() ||
        !nativePerformance ||
        typeof nativePerformanceGetEntriesByType !== "function"
      ) return;
      // Resource Timing belongs to the whole frame, not one player. Only
      // consume it when the frame has a single ordinary video; multiple
      // players use the per-request webRequest observations and their timing.
      const document = target.document;
      if (!document || typeof document.querySelectorAll !== "function") return;
      try {
        const videos = document.querySelectorAll("video");
        if (videos && videos.length > 1) return;
      } catch {
        return;
      }
      const now = Date.now();
      if (now - lastResourceTimingScanAt < RESOURCE_TIMING_SCAN_INTERVAL_MS) return;
      lastResourceTimingScanAt = now;

      let entries;
      try {
        entries = nativeReflectApply(
          nativePerformanceGetEntriesByType,
          nativePerformance,
          ["resource"],
        );
      } catch {
        return;
      }
      if (!entries || !Number.isSafeInteger(entries.length) || entries.length <= 0) return;

      const first = nativeMathMax(0, entries.length - MAX_RESOURCE_TIMING_ENTRIES);
      let reported = 0;
      for (let index = first; index < entries.length; index += 1) {
        if (reported >= MAX_RESOURCE_TIMING_MANIFESTS_PER_SCAN) break;
        let entry;
        let rawUrl;
        try {
          entry = entries[index];
          rawUrl = entry && entry.name;
        } catch {
          continue;
        }
        if (!entry || entry.initiatorType === "beacon") continue;
        const responseStatus = entry.responseStatus;
        if (
          nativeNumberIsFinite(responseStatus) &&
          (responseStatus >= 400 || responseStatus === 204 || responseStatus === 205)
        ) continue;
        if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 8192) continue;

        let parsed;
        try {
          parsed = new nativeUrl(rawUrl, target.location && target.location.href);
        } catch {
          continue;
        }
        const kindHint = manifestKindFromHint(entry.contentType);
        const kind = manifestKindFromUrl(parsed, kindHint);
        if (!kind) continue;
        const normalized = normalizeObservedResponseUrl(parsed.href);
        if (!normalized) continue;
        const candidateKey = kind + "\u0000" + normalized;
        if (seen.has(candidateKey)) continue;
        postCandidate(normalized, kind, true);
        reported += 1;
      }
    }

    function postCandidate(rawUrl, kind, allowManifestPath = false, source = null) {
      if (!active || (kind !== "hls" && kind !== "dash")) return;
      const url = normalizeHttpUrl(rawUrl, target, true, allowManifestPath);
      if (!url) return;
      const key = kind + "\u0000" + url;
      if (seen.has(key)) return;
      seen.set(key, true);
      if (seen.size > MAX_SEEN_CANDIDATES) {
        seen.delete(seen.keys().next().value);
      }

      const candidate = { channel: CHANNEL, type: "candidate", url, kind };
      if (source === "player-api" || source === "page-config") candidate.source = source;
      let sent = false;
      if (snifferPort) {
        try {
          snifferPort.postMessage(candidate);
          sent = true;
        } catch {}
      }
      if (!sent && pending.length < MAX_PENDING_CANDIDATES) {
        pending.push(candidate);
      }
    }

    // Permit manifest suffixes for response inspection only. inspectText()
    // still requires a matching HLS/DASH body signature before forwarding.
    function normalizeObservedResponseUrl(rawUrl) {
      return normalizeHttpUrl(rawUrl, target, true, true);
    }

    // Control arrives only over the bridge port (forwarded by the
    // closed-shadow sniffer); window messages are forgeable by page
    // scripts and are ignored.
    snifferChannel.onVideoActivity = () => {
      if (active) {
        lastVideoActivityAt = Date.now();
        scanPageConfigManifests();
        scanResourceTimingManifests();
      }
    };
    installVideoActivityListeners();

    snifferChannel.onControl = (type) => {
      if (type === "disable") {
        active = false;
        removeVideoActivityListeners();
        restorePlayerSourceHooks();
        snifferChannel.onVideoActivity = null;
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
      if (type !== "enable") return;
      if (!wrappedFetch && !wrappedOpen && !wrappedSend) return;
      active = true;
      snifferChannel.onVideoActivity = () => {
        if (active) {
          lastVideoActivityAt = Date.now();
          scanPageConfigManifests();
        }
      };
      installVideoActivityListeners();
      installPlayerSourceHooks();
      if (wrappedFetch && target.fetch === originalFetch) target.fetch = wrappedFetch;
      if (wrappedOpen && prototype.open === originalOpen) prototype.open = wrappedOpen;
      if (wrappedSend && prototype.send === originalSend) prototype.send = wrappedSend;
      if (snifferPort) {
        while (pending.length > 0) {
          try { snifferPort.postMessage(pending.shift()); } catch { break; }
        }
      }
    };
    snifferChannel.onPortReady = (port) => {
      snifferPort = port;
      bridgeReady = true;
      while (pending.length > 0) {
        try { port.postMessage(pending.shift()); } catch { break; }
      }
    };
    if (snifferChannel.port && snifferChannel.portTarget === target) {
      snifferChannel.onPortReady(snifferChannel.port);
    }

    let playerSourceRestorers = [];
    let playerSourceHooksInstalled = false;
    let wrappedPlayerMethods = new WeakMap();
    let playerSourceMethodWrapperCount = 0;
    const MAX_PLAYER_SOURCE_METHOD_WRAPPERS = 128;
    const hookedHlsInstances = new WeakSet();
    let hookedHlsInstanceCount = 0;
    const MAX_HLS_PLAYER_INSTANCES = 32;

    function wrapPlayerMethod(targetObject, methodName, makeWrapper) {
      let owner = targetObject;
      let descriptor = null;
      try {
        while (owner && !descriptor) {
          descriptor = Object.getOwnPropertyDescriptor(owner, methodName);
          if (!descriptor) owner = Object.getPrototypeOf(owner);
        }
      } catch {
        return false;
      }
      if (
        !owner ||
        !descriptor ||
        typeof descriptor.value !== "function" ||
        (descriptor.configurable === false && descriptor.writable !== true)
      ) return false;
      let names = wrappedPlayerMethods.get(owner);
      if (!names) wrappedPlayerMethods.set(owner, names = new Set());
      if (names.has(methodName)) return true;
      if (playerSourceMethodWrapperCount >= MAX_PLAYER_SOURCE_METHOD_WRAPPERS) return false;
      let wrapped;
      try {
        wrapped = makeWrapper(descriptor.value);
        if (typeof wrapped !== "function") return false;
        Object.defineProperty(owner, methodName, { ...descriptor, value: wrapped });
      } catch {
        return false;
      }
      names.add(methodName);
      playerSourceMethodWrapperCount += 1;
      playerSourceRestorers.push(() => {
        try {
          if (Object.getOwnPropertyDescriptor(owner, methodName)?.value === wrapped) {
            Object.defineProperty(owner, methodName, descriptor);
          }
        } catch {}
        names.delete(methodName);
        playerSourceMethodWrapperCount = Math.max(0, playerSourceMethodWrapperCount - 1);
        if (names.size === 0) wrappedPlayerMethods.delete(owner);
      });
      return true;
    }

    function captureAvailablePlayerLibraries() {
      if (!active) return;
      try { hookHlsConstructor(target.Hls); } catch {}
      try { hookDashjs(target.dashjs); } catch {}
      try { hookShakaPlayerLibrary(target.shaka); } catch {}
    }

    function onPlayerLibraryScriptLoad(event) {
      const script = event && event.target;
      const tagName = script && (script.tagName || script.nodeName);
      if (typeof tagName === "string" && tagName.toUpperCase() === "SCRIPT") {
        captureAvailablePlayerLibraries();
      }
    }

    function onPlayerDocumentReady() {
      captureAvailablePlayerLibraries();
    }

    function capturePlayerManifest(rawUrl, kind) {
      postCandidate(rawUrl, kind, true, "player-api");
    }

    function hookHlsInstance(instance, events) {
      if (
        !instance ||
        (typeof instance !== "object" && typeof instance !== "function") ||
        hookedHlsInstances.has(instance) ||
        hookedHlsInstanceCount >= MAX_HLS_PLAYER_INSTANCES ||
        typeof instance.on !== "function"
      ) return;
      const eventNames = [
        events?.MANIFEST_LOADING,
        events?.MANIFEST_LOADED,
        events?.LEVEL_LOADING,
        events?.LEVEL_LOADED,
      ].filter((value, index, all) =>
        typeof value === "string" && value.length > 0 && all.indexOf(value) === index
      );
      if (eventNames.length === 0) return;
      hookedHlsInstances.add(instance);
      hookedHlsInstanceCount += 1;
      const listeners = [];
      for (const eventName of eventNames) {
        const listener = (_event, data) => {
          if (!data || typeof data !== "object") return;
          const details = data.details && typeof data.details === "object"
            ? data.details
            : data;
          capturePlayerManifest(data.url || details.url, "hls");
        };
        try {
          instance.on(eventName, listener);
          listeners.push([eventName, listener]);
        } catch {}
      }
      playerSourceRestorers.push(() => {
        for (const [eventName, listener] of listeners) {
          try {
            if (typeof instance.off === "function") {
              instance.off(eventName, listener);
            } else if (typeof instance.removeListener === "function") {
              instance.removeListener(eventName, listener);
            }
          } catch {}
        }
        hookedHlsInstances.delete(instance);
        hookedHlsInstanceCount = Math.max(0, hookedHlsInstanceCount - 1);
      });
    }

    function hookHlsConstructor(Hls) {
      if (
        typeof Hls !== "function" ||
        !Hls.prototype ||
        typeof Hls.prototype.loadSource !== "function"
      ) return;
      const events = Hls.Events || {};
      wrapPlayerMethod(Hls.prototype, "loadSource", (original) => function (source, ...args) {
        try {
          hookHlsInstance(this, events);
          capturePlayerManifest(source, "hls");
        } catch {
          // Player instrumentation must never change playback behavior.
        }
        return nativeReflectApply(original, this, [source, ...args]);
      });
    }

    function hookDashPlayer(player) {
      if (!player || (typeof player !== "object" && typeof player !== "function")) return;
      wrapPlayerMethod(player, "initialize", (original) => function (view, source, ...args) {
        try { capturePlayerManifest(source, "dash"); } catch {}
        return nativeReflectApply(original, this, [view, source, ...args]);
      });
      wrapPlayerMethod(player, "attachSource", (original) => function (source, ...args) {
        try { capturePlayerManifest(source, "dash"); } catch {}
        return nativeReflectApply(original, this, [source, ...args]);
      });
    }

    function hookDashFactory(factory) {
      if (!factory || (typeof factory !== "object" && typeof factory !== "function")) return;
      wrapPlayerMethod(factory, "create", (original) => function (...args) {
        const player = nativeReflectApply(original, this, args);
        hookDashPlayer(player);
        return player;
      });
    }

    function hookDashjs(dashjs) {
      if (!dashjs || (typeof dashjs !== "object" && typeof dashjs !== "function")) return;
      wrapPlayerMethod(dashjs, "MediaPlayer", (original) => function (...args) {
        const factory = nativeReflectApply(original, this, args);
        hookDashFactory(factory);
        return factory;
      });
    }

    function shakaManifestKind(source, mimeType) {
      const mime = typeof mimeType === "string"
        ? mimeType.toLowerCase().split(";")[0].trim()
        : "";
      if ([
        "application/vnd.apple.mpegurl",
        "application/x-mpegurl",
        "application/mpegurl",
        "audio/x-mpegurl",
        "audio/mpegurl",
      ].includes(mime)) return "hls";
      if (mime === "application/dash+xml" || mime === "video/vnd.mpeg.dash.mpd") {
        return "dash";
      }
      try {
        const pathname = new nativeUrl(source, target.location && target.location.href).pathname;
        const normalizedPath = pathname.toLowerCase();
        if (normalizedPath.endsWith(".m3u8") || normalizedPath.endsWith(".m3u")) return "hls";
        if (normalizedPath.endsWith(".mpd")) return "dash";
      } catch {
        // An invalid URL is rejected by the shared candidate validator.
      }
      return null;
    }

    function hookShakaPlayerLibrary(shaka) {
      const prototype = shaka && shaka.Player && shaka.Player.prototype;
      if (!prototype || typeof prototype.load !== "function") return;
      wrapPlayerMethod(prototype, "load", (original) => function (source, ...args) {
        const kind = typeof source === "string"
          ? shakaManifestKind(source, args[1])
          : null;
        const result = nativeReflectApply(original, this, [source, ...args]);
        if (kind) {
          capturePlayerManifest(source, kind);
        } else if (
          typeof source === "string" &&
          result &&
          typeof result.then === "function" &&
          typeof this.getMimeType === "function"
        ) {
          // Shaka resolves opaque URLs using the loaded response MIME. Observe
          // the settled type without replacing or wrapping its returned promise.
          try {
            result.then(() => {
              try {
                const resolvedKind = shakaManifestKind(source, this.getMimeType());
                if (resolvedKind) capturePlayerManifest(source, resolvedKind);
              } catch {
                // Player metadata is optional; never affect its load promise.
              }
            }, () => {});
          } catch {
            // A custom thenable must not alter the player's load behavior.
          }
        }
        return result;
      });
    }

    function installPlayerSourceHooks() {
      if (!active || playerSourceHooksInstalled) return;
      const document = target.document;
      if (!document || typeof document.addEventListener !== "function") return;
      playerSourceHooksInstalled = true;
      document.addEventListener("load", onPlayerLibraryScriptLoad, true);
      document.addEventListener("DOMContentLoaded", onPlayerDocumentReady, { once: true });
      playerSourceRestorers.push(() => {
        document.removeEventListener("load", onPlayerLibraryScriptLoad, true);
        document.removeEventListener("DOMContentLoaded", onPlayerDocumentReady, { once: true });
      });
      captureAvailablePlayerLibraries();
      if (document.readyState && document.readyState !== "loading") {
        captureAvailablePlayerLibraries();
      }
    }

    function restorePlayerSourceHooks() {
      for (let index = playerSourceRestorers.length - 1; index >= 0; index -= 1) {
        try { playerSourceRestorers[index](); } catch {}
      }
      playerSourceRestorers = [];
      wrappedPlayerMethods = new WeakMap();
      playerSourceMethodWrapperCount = 0;
      playerSourceHooksInstalled = false;
    }

    installPlayerSourceHooks();

    function findManifestKindInText(value) {
      const text = nativeString(value || "").slice(0, MAX_PREFIX_BYTES);
      const direct = detectManifestKind(text);
      if (direct) {
        const next = direct === "hls" ? text[7] : "";
        // Do not accept malformed prefixes such as #EXTM3Ugarbage, but
        // tolerate any non-token delimiter used by otherwise valid bodies.
        if (direct !== "hls" || !next || !/[A-Za-z0-9]/.test(next)) return direct;
      }

      const documentPrefix = text.slice(0, 4096).trimStart().toLowerCase();
      if (documentPrefix.startsWith("<!doctype html") ||
          documentPrefix.startsWith("<html") ||
          documentPrefix.startsWith("<script")) return null;

      const hlsIndex = text.indexOf("#EXTM3U");
      if (hlsIndex > 0) {
        const next = text[hlsIndex + 7];
        if (next === undefined || next === "\n" || next === "\r" ||
            next === " " || next === "\t") return "hls";
      }

      let cursor = text.indexOf("<");
      while (cursor >= 0) {
        if (text[cursor + 1] !== "/") {
          let end = cursor + 1;
          while (end < text.length) {
            const code = text.charCodeAt(end);
            const valid = (code >= 65 && code <= 90) ||
              (code >= 97 && code <= 122) ||
              (code >= 48 && code <= 57) ||
              code === 45 || code === 46 || code === 58 || code === 95;
            if (!valid) break;
            end += 1;
          }
          const name = text.slice(cursor + 1, end).split(":").pop();
          if (name && name.toUpperCase() === "MPD" &&
              (text[end] === ">" || text[end] === " " ||
               text[end] === "\n" || text[end] === "\r" || text[end] === "\t")) {
            return "dash";
          }
        }
        cursor = text.indexOf("<", cursor + 1);
      }
      return null;
    }

    function inspectText(url, value) {
      const kind = findManifestKindInText(value);
      if (kind) postCandidate(url, kind, true);
    }

    // HTML/JavaScript responses are accepted only when the signature is the
    // document prefix. Searching their body would mistake literals/comments
    // that mention a manifest for an actual manifest response.
    function inspectManifestPrefix(url, value) {
      const kind = detectManifestKind(value);
      if (kind) postCandidate(url, kind, true);
    }

    function manifestKindFromHint(value) {
      if (typeof value !== "string") return null;
      const hint = value.toLowerCase();
      if (hint.includes("hls") || hint.includes("m3u8") || hint.includes("mpegurl")) return "hls";
      if (hint.includes("dash") || hint.includes("mpd")) return "dash";
      return null;
    }

    function manifestKindFromUrl(url, hint) {
      const pathname = url.pathname.toLowerCase();
      if (
        MEDIA_SEGMENT_SUFFIXES.some((suffix) => pathname.endsWith(suffix)) ||
        /\.(?:3gp|asf|avi|f4v|flv|m4v|mov|ogv|wmv|apng|avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp|ass|srt|ssa|sub|ttml|vtt|css|js|mjs|woff2?|ttf|otf|eot)$/i.test(pathname)
      ) return null;
      let urlKind = null;
      if (/\.m3u8?$/.test(pathname)) urlKind = "hls";
      else if (/\.mpd$/.test(pathname)) urlKind = "dash";
      if (!urlKind) {
        for (const key of ["format", "type", "ext", "manifest", "protocol"]) {
          urlKind = manifestKindFromHint(url.searchParams.get(key));
          if (urlKind) break;
        }
      }
      if (urlKind && hint && urlKind !== hint) return null;
      return urlKind || hint || null;
    }

    // Some players keep the actual playlist URL in inline page configuration rather
    // than exposing their bundled HLS/DASH library or returning a recognizable response.
    // Read only after video activity and only on pages with at most one ordinary video,
    // so a page-level URL is not attributed to an unrelated feed item.
    function scanPageConfigManifests() {
      if (!active || !hasRecentVideoActivity()) return;
      const now = Date.now();
      if (now - lastPageConfigScanAt < PAGE_CONFIG_SCAN_INTERVAL_MS) return;
      const document = target.document;
      if (!document || typeof document.querySelectorAll !== "function") return;
      lastPageConfigScanAt = now;

      let videos;
      let elements;
      try {
        videos = document.querySelectorAll("video");
        if (videos && videos.length > 1) return;
        elements = document.querySelectorAll(
          "script, video, source, [data-src], [data-hls], [data-video], [data-setup], [data-config]",
        );
      } catch {
        return;
      }
      if (!elements) return;

      let charsScanned = 0;
      let elementsScanned = 0;
      let candidatesSent = 0;
      const found = new nativeSet();

      function inspectPageValue(value) {
        if (value == null || candidatesSent >= MAX_PAGE_CONFIG_MANIFESTS) return;
        let text;
        try {
          text = nativeString(value);
        } catch {
          return;
        }
        const remaining = MAX_PAGE_CONFIG_SCAN_CHARS - charsScanned;
        if (!text || remaining <= 0) return;
        // Player configuration commonly follows player libraries in an inline script.
        // Prefer the tail when one value exceeds the scan budget.
        text = text.slice(-remaining);
        charsScanned += text.length;

        const pattern = /(?:https?:\\?\/\\?\/|\\?\/|\.{1,2}\\?\/)[^"'\s<>]{1,8192}?\.(?:m3u8?|mpd)[^"'\s<>]*/gi;
        let match;
        while (
          candidatesSent < MAX_PAGE_CONFIG_MANIFESTS &&
          (match = pattern.exec(text)) !== null
        ) {
          const decoded = match[0]
            .replace(/[,;}\]]+$/, "")
            .replace(/\\+$/, "")
            .replace(/\\\/|\\u0026|&amp;/gi, (escape) =>
              escape === "\\/" ? "/" : "&",
            );
          const normalized = normalizeHttpUrl(decoded, target, true, true);
          if (!normalized || found.has(normalized)) continue;
          let parsed;
          try {
            parsed = new nativeUrl(normalized);
          } catch {
            continue;
          }
          const kind = manifestKindFromUrl(parsed, null);
          if (!kind) continue;
          found.add(normalized);
          postCandidate(normalized, kind, true, "page-config");
          candidatesSent += 1;
        }
      }

      const attributes = ["src", "data-src", "data-hls", "data-video", "data-setup", "data-config"];
      for (let index = elements.length - 1; index >= 0; index -= 1) {
        if (
          elementsScanned >= MAX_PAGE_CONFIG_SCAN_ELEMENTS ||
          charsScanned >= MAX_PAGE_CONFIG_SCAN_CHARS ||
          candidatesSent >= MAX_PAGE_CONFIG_MANIFESTS
        ) break;
        const element = elements[index];
        elementsScanned += 1;
        let tagName = "";
        try {
          tagName = nativeString(element && (element.tagName || element.nodeName) || "").toUpperCase();
        } catch {
          continue;
        }
        if (tagName === "SCRIPT") {
          try {
            inspectPageValue(element.textContent);
          } catch {}
          continue;
        }
        if (tagName === "VIDEO") {
          try {
            inspectPageValue(element.currentSrc);
          } catch {}
        }
        for (const name of attributes) {
          if (charsScanned >= MAX_PAGE_CONFIG_SCAN_CHARS || candidatesSent >= MAX_PAGE_CONFIG_MANIFESTS) break;
          try {
            inspectPageValue(element.getAttribute && element.getAttribute(name));
          } catch {}
        }
      }
    }

    // Only accept explicit manifest URLs or URL values under HLS/DASH fields.
    // Generic API, website, image and segment URLs are not promoted.
    function inspectJsonValue(responseUrl, rootValue) {
      const visitedObjects = new nativeWeakSet();
      const reported = new nativeSet();
      let visitedNodes = 0;

      function inspectString(value, hint) {
        if (
          typeof value !== "string" ||
          value.length === 0 ||
          value.length > 8192 ||
          reported.size >= MAX_JSON_MANIFEST_CANDIDATES
        ) return;

        const trimmed = value.trim();
        const candidates = [];
        const looksLikeUrl = /^(?:https?:\/\/|\/\/|\/|\.\/|\.\.\/)/i.test(trimmed) ||
          /[/?#]/.test(trimmed) ||
          /\.(?:m3u8?|mpd)(?:[?#]|$)/i.test(trimmed);
        if (trimmed && (!/\s/.test(trimmed) || hint) && (!hint || looksLikeUrl)) {
          candidates.push(trimmed);
        }
        const embedded = value.match(/(?:https?:)?\/\/[^\s"'<>]+/gi) || [];
        candidates.push(...embedded);

        for (const raw of candidates) {
          if (reported.size >= MAX_JSON_MANIFEST_CANDIDATES) return;
          const candidate = raw.replace(/[),.;\]}]+$/, "");
          if (!candidate) continue;
          try {
            const parsed = new nativeUrl(candidate, responseUrl);
            if (
              (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
              parsed.username ||
              parsed.password
            ) continue;
            const kind = manifestKindFromUrl(parsed, hint);
            if (!kind) continue;
            const normalized = normalizeHttpUrl(parsed.href, target, true, true);
            if (!normalized) continue;
            const key = kind + "\u0000" + normalized;
            if (reported.has(key)) continue;
            reported.add(key);
            postCandidate(normalized, kind, true);
          } catch {
            // Malformed page-controlled URL strings are ignored.
          }
        }
      }

      function visit(value, depth, keyHint, contextHint) {
        if (
          visitedNodes >= MAX_JSON_INSPECTION_NODES ||
          depth > MAX_JSON_INSPECTION_DEPTH ||
          reported.size >= MAX_JSON_MANIFEST_CANDIDATES
        ) return;
        visitedNodes += 1;
        if (typeof value === "string") {
          inspectString(value, keyHint || contextHint);
          return;
        }
        if (!value || typeof value !== "object") return;
        try {
          if (visitedObjects.has(value)) return;
          visitedObjects.add(value);
        } catch {
          return;
        }

        let localHint = contextHint;
        for (const field of JSON_TYPE_FIELDS) {
          try {
            const typeHint = manifestKindFromHint(value[field]);
            if (typeHint) {
              localHint = typeHint;
              break;
            }
          } catch {
            // An accessor failure must not interrupt the rest of the response.
          }
        }

        if (nativeArrayIsArray(value)) {
          let length = 0;
          try {
            length = nativeMathMin(value.length, MAX_JSON_INSPECTION_NODES - visitedNodes);
          } catch {}
          for (let index = 0; index < length; index += 1) {
            let item;
            try { item = value[index]; } catch { continue; }
            visit(item, depth + 1, keyHint, localHint);
            if (
              visitedNodes >= MAX_JSON_INSPECTION_NODES ||
              reported.size >= MAX_JSON_MANIFEST_CANDIDATES
            ) return;
          }
          return;
        }

        let keys;
        try { keys = nativeObjectKeys(value); } catch { return; }
        for (const key of keys) {
          if (
            visitedNodes >= MAX_JSON_INSPECTION_NODES ||
            reported.size >= MAX_JSON_MANIFEST_CANDIDATES
          ) return;
          let child;
          try { child = value[key]; } catch { continue; }
          const keyHintForValue = manifestKindFromHint(key) ||
            (/(?:url|uri|src|link|file|path)$/i.test(key) ? localHint : null);
          const containerHint = manifestKindFromHint(key) ||
            (/(?:sources?|manifests?|playlists?|streams?|playback|formats?)$/i.test(key)
              ? localHint
              : null);
          visit(child, depth + 1, keyHintForValue, containerHint);
        }
      }

      try { visit(rootValue, 0, null, null); } catch {
        // Page-provided XHR objects may be unusual; sniffing is optional.
      }
    }

    function inspectJsonText(responseUrl, value) {
      if (typeof value !== "string" || value.length > MAX_JSON_RESPONSE_BYTES) return;
      try {
        inspectJsonValue(responseUrl, nativeJsonParse(value));
      } catch {
        // Non-JSON or truncated response text is not manifest evidence.
      }
    }

    function mayContainManifestPrefix(bytes) {
      let offset = 0;
      if (
        bytes.length >= 3 &&
        bytes[0] === 0xef &&
        bytes[1] === 0xbb &&
        bytes[2] === 0xbf
      ) offset = 3;
      while (
        offset < bytes.length &&
        (bytes[offset] === 0x09 || bytes[offset] === 0x0a ||
         bytes[offset] === 0x0d || bytes[offset] === 0x20)
      ) offset += 1;
      const firstByte = bytes[offset];
      if (firstByte === 0x23 || firstByte === 0x3c) return true;
      if (bytes.length >= 2 && bytes[0] === 0x2d && bytes[1] === 0x2d) return true;

      const hls = [0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55];
      const dash = [0x3c, 0x4d, 0x50, 0x44];
      for (let index = 0; index < bytes.length; index += 1) {
        if (
          (index + hls.length <= bytes.length &&
            hls.every((byte, offset) => bytes[index + offset] === byte)) ||
          (index + dash.length <= bytes.length &&
            dash.every((byte, offset) => bytes[index + offset] === byte))
        ) return true;
      }

      return false;
    }

    async function readPrefix(response, limit = MAX_PREFIX_BYTES, singleChunk = false) {
      let reader;
      let timeout;
      try {
        const clone = response.clone();
        if (!clone.body || typeof clone.body.getReader !== "function") return "";
        reader = clone.body.getReader();
        activeReaders.add(reader);
        let prefix = new nativeUint8Array(nativeMathMin(limit, MAX_PREFIX_BYTES));
        let length = 0;
        timeout = nativeSetTimeout(() => {
          if (reader) {
            const cancelled = reader.cancel();
            if (cancelled && typeof cancelled.catch === "function") cancelled.catch(() => {});
          }
        }, RESPONSE_READ_TIMEOUT_MS);

        while (length < limit) {
          const result = await reader.read();
          if (!result || result.done) break;
          if (!result.value) break;
          const requiredCapacity = length + result.value.byteLength;
          if (requiredCapacity > prefix.byteLength) {
            const capacity = nativeMathMin(
              limit,
              nativeMathMax(prefix.byteLength * 2, requiredCapacity),
            );
            const grownPrefix = new nativeUint8Array(capacity);
            grownPrefix.set(prefix.subarray(0, length));
            prefix = grownPrefix;
          }
          const count = nativeMathMin(result.value.byteLength, limit - length);
          prefix.set(result.value.subarray(0, count), length);
          length += count;
          if (count === 0 || singleChunk) break;
        }

        return nativeReflectApply(
          nativeTextDecode,
          new nativeTextDecoder("utf-8"),
          [prefix.subarray(0, length)],
        );
      } catch {
        return "";
      } finally {
        if (timeout) nativeClearTimeout(timeout);
        if (reader) {
          activeReaders.delete(reader);
          const cancelled = reader.cancel();
          if (cancelled && typeof cancelled.catch === "function") cancelled.catch(() => {});
        }
      }
    }

    async function readBoundedJson(response) {
      let reader;
      let timeout;
      let timedOut = false;
      try {
        const clone = response.clone();
        if (!clone.body || typeof clone.body.getReader !== "function") return null;
        reader = clone.body.getReader();
        activeReaders.add(reader);
        const chunks = [];
        let length = 0;
        timeout = nativeSetTimeout(() => {
          timedOut = true;
          if (reader) {
            const cancelled = reader.cancel();
            if (cancelled && typeof cancelled.catch === "function") cancelled.catch(() => {});
          }
        }, RESPONSE_READ_TIMEOUT_MS);

        while (true) {
          const result = await reader.read();
          if (!result || (result.done && timedOut)) return null;
          if (result.done) break;
          if (!result.value) continue;
          length += result.value.byteLength;
          if (length > MAX_JSON_RESPONSE_BYTES) return null;
          chunks.push(result.value);
        }

        if (timedOut) return null;
        const bytes = new nativeUint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const text = nativeReflectApply(
          nativeTextDecode,
          new nativeTextDecoder("utf-8", { fatal: true }),
          [bytes],
        );
        return nativeJsonParse(text);
      } catch {
        return null;
      } finally {
        if (timeout) nativeClearTimeout(timeout);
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
        return nativeString(method).toUpperCase();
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
          const originalPromise = nativeReflectApply(originalFetch, this, args);
          const method = requestMethod(args[0], args[1]);
          if (
            (method !== "GET" && method !== "POST") ||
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
            const url = normalizeObservedResponseUrl(response.url || requestUrl(args[0]));
            if (!url) return;
            const inspectionClass = responseInspectionClass(
              contentType, url, hasRecentVideoActivity(), target,
            );
            if (!inspectionClass) return;
            if (inspectionClass === "json") {
              const contentLength = response.headers && response.headers.get
                ? response.headers.get("content-length")
                : null;
              if (
                declaredLengthExceedsJsonLimit(contentLength) ||
                !reserveJsonInspection()
              ) return;
              readBoundedJson(response)
                .then((value) => {
                  if (value !== null) inspectJsonValue(url, value);
                })
                .catch(() => {})
                .finally(releaseJsonInspection);
              return;
            }
            if (inspectionClass === "text-manifest") {
              if (activeTextBodyReads >= MAX_CONCURRENT_TEXT_BODY_READS) return;
              activeTextBodyReads += 1;
              readPrefix(response, MAX_PREFIX_BYTES, true)
                .then((text) => inspectManifestPrefix(url, text))
                .catch(() => {})
                .finally(() => {
                  activeTextBodyReads = Math.max(0, activeTextBodyReads - 1);
                });
              return;
            }
            const isBinaryResponse = inspectionClass === "binary";
            if (isBinaryResponse) {
              if (!reserveBinaryRead()) return;
              readPrefix(response, MAX_PREFIX_BYTES)
                .then((text) => inspectText(url, text))
                .catch(() => {})
                .finally(releaseBinaryRead);
              return;
            }
            if (activeManifestBodyReads >= MAX_CONCURRENT_BODY_READS) return;
            activeManifestBodyReads += 1;
            readPrefix(response, MAX_PREFIX_BYTES)
              .then((text) => inspectText(url, text))
              .catch(() => {})
              .finally(() => {
                activeManifestBodyReads -= 1;
              });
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
      const requestLoadHandlers = new WeakMap();
      originalOpen = prototype.open;
      originalSend = prototype.send;
      try {
        wrappedOpen = function (method, url, ...args) {
          const result = nativeReflectApply(originalOpen, this, [method, url, ...args]);
          const requestedUrl = requestUrl(url);
          const requestType = requestMethod(null, { method });
          if ((requestType === "GET" || requestType === "POST") && requestedUrl) {
            requestUrls.set(this, requestedUrl);
          } else {
            requestUrls.delete(this);
          }
          return result;
        };
        wrappedSend = function (...args) {
          const requestedUrl = requestUrls.get(this);
          if (requestedUrl && typeof this.addEventListener === "function" &&
              !requestLoadHandlers.has(this)) {
            const onLoad = (event) => {
              requestLoadHandlers.delete(this);
              const currentUrl = requestUrls.get(this);
              try {
                if (
                  !active ||
                  !event ||
                  event.isTrusted !== true ||
                  this.status !== 200 ||
                  (this.responseType !== "" &&
                   this.responseType !== "text" &&
                   this.responseType !== "arraybuffer" &&
                   this.responseType !== "json")
                ) return;
                if (
                  nativeNumberIsFinite(event && event.loaded) &&
                  event.loaded > MAX_XHR_INSPECTION_BYTES
                ) return;
                const responseType = this.responseType;
                const isJsonObjectResponse = responseType === "json";
                if (isJsonObjectResponse && !nativeNumberIsFinite(event.loaded)) return;
                if (isJsonObjectResponse && event.loaded > MAX_JSON_RESPONSE_BYTES) return;

                const contentType = this.getResponseHeader("content-type") || "";
                const contentLength = this.getResponseHeader("content-length");
                if (declaredLengthExceedsLimit(contentLength)) return;
                const url = normalizeObservedResponseUrl(this.responseURL || currentUrl);
                if (!url) return;
                const videoActive = hasRecentVideoActivity();
                const playbackEndpoint = isPlaybackJsonEndpoint(url, target);
                const inspectionClass = isJsonObjectResponse
                  ? (playbackEndpoint ? "json" : null)
                  : responseInspectionClass(contentType, url, videoActive, target);
                if (!inspectionClass) return;

                if (inspectionClass === "json") {
                  if (
                    !nativeNumberIsFinite(event.loaded) ||
                    event.loaded > MAX_JSON_RESPONSE_BYTES ||
                    declaredLengthExceedsJsonLimit(contentLength) ||
                    !reserveJsonInspection()
                  ) return;
                  try {
                    if (isJsonObjectResponse) {
                      inspectJsonValue(url, this.response);
                    } else if (responseType === "arraybuffer") {
                      const response = this.response;
                      const byteLength = response && response.byteLength;
                      if (
                        !nativeNumberIsFinite(byteLength) ||
                        byteLength < 0 ||
                        byteLength > MAX_JSON_RESPONSE_BYTES
                      ) return;
                      const bytes = new nativeUint8Array(response, 0, byteLength);
                      const responseText = nativeReflectApply(
                        nativeTextDecode,
                        new nativeTextDecoder("utf-8", { fatal: true }),
                        [bytes],
                      );
                      inspectJsonText(url, responseText);
                    } else {
                      const responseText = this.responseText;
                      if (
                        typeof responseText !== "string" ||
                        responseText.length > MAX_JSON_RESPONSE_BYTES
                      ) return;
                      inspectJsonText(url, responseText);
                    }
                  } finally {
                    releaseJsonInspection();
                  }
                  return;
                }

                const isTextManifestResponse = inspectionClass === "text-manifest";
                const isBinaryResponse = inspectionClass === "binary";
                if (isBinaryResponse && !reserveBinaryRead()) return;
                try {
                  let responseText;
                  if (responseType === "arraybuffer") {
                    const response = this.response;
                    const byteLength = response && response.byteLength;
                    if (
                      !nativeNumberIsFinite(byteLength) ||
                      byteLength < 0 ||
                      byteLength > MAX_XHR_INSPECTION_BYTES
                    ) return;
                    const prefixBytes = new nativeUint8Array(
                      response,
                      0,
                      nativeMathMin(byteLength, MAX_PREFIX_BYTES),
                    );
                    if (!isTextManifestResponse && !mayContainManifestPrefix(prefixBytes)) return;
                    responseText = nativeReflectApply(
                      nativeTextDecode,
                      new nativeTextDecoder(),
                      [prefixBytes],
                    );
                  } else {
                    responseText = this.responseText;
                    if (typeof responseText !== "string") return;
                    responseText = responseText.slice(0, MAX_PREFIX_BYTES);
                  }
                  if (isTextManifestResponse) inspectManifestPrefix(url, responseText);
                  else inspectText(url, responseText);
                } finally {
                  if (isBinaryResponse) releaseBinaryRead();
                }
              } catch {
                // Response access or decoding can fail in hardened page environments.
              }
            };
            requestLoadHandlers.set(this, onLoad);
            this.addEventListener("load", onLoad, { once: true });
          }
          return nativeReflectApply(originalSend, this, args);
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

    // Bridge discovery is port-driven now (see snifferChannel.onPortReady);
    // candidates queued before the port connects flush on arrival.
    return true;
  }

  const CLOSED_SHADOW_INSTALL_FLAG = "__grabClosedShadowVideoSnifferV1";
  const CLOSED_SHADOW_READY_ATTRIBUTE = "data-grab-closed-shadow-ready";
  const CLOSED_SHADOW_MAX_ROOTS = 128;
  const CLOSED_SHADOW_MAX_VIDEOS = 50;
  const CLOSED_SHADOW_ID_MIN = 900_000_000;
  const CLOSED_SHADOW_ID_MAX = 999_999_999;
  // Mirror content.js MIN_VIDEO_PX; MAIN and isolated worlds cannot share modules.
  const MIN_VISIBLE_VIDEO_PX = 120;
  const CLOSED_SHADOW_EVENTS = ["loadstart", "play", "playing", "pause", "ended", "emptied", "loadedmetadata", "resize"];

  function installClosedShadowVideoSniffer(target) {
    if (!target || typeof target.addEventListener !== "function") return false;

    // Capture MAIN-world messaging primitives before page scripts can
    // replace them. The bridge's requestId is page-visible and is not an
    // authentication token; capture-phase interception only limits exposure
    // to page listeners that run after this hook is installed.
    const nativeReflectApply = Reflect.apply;
    const nativeReflectGet = Reflect.get;
    const nativeFetch = target.fetch;
    let nativeShadowRootModeGetter = null;
    try {
      const shadowRootPrototype = target.ShadowRoot && target.ShadowRoot.prototype;
      const modeDescriptor = shadowRootPrototype &&
        Object.getOwnPropertyDescriptor(shadowRootPrototype, "mode");
      nativeShadowRootModeGetter = modeDescriptor && modeDescriptor.get;
    } catch {
      // Closed-root discovery is optional in hardened page environments.
    }
    const messagePortPrototype = target.MessagePort && target.MessagePort.prototype;
    const nativePortAddEventListener = messagePortPrototype && messagePortPrototype.addEventListener;
    const nativePortPostMessage = messagePortPrototype && messagePortPrototype.postMessage;
    const nativePortStart = messagePortPrototype && messagePortPrototype.start;
    const nativePortClose = messagePortPrototype && messagePortPrototype.close;
    const nativeSetTimeout = target.setTimeout;
    const nativeClearTimeout = target.clearTimeout;
    // Intrinsics used after document_start are captured too: page scripts run
    // later and can replace any of these globals.
    const nativeJsonStringify = (target.JSON || JSON).stringify;
    const nativeSet = target.Set || Set;
    const nativeUrl = target.URL || URL;
    const nativeTextDecoder = target.TextDecoder || TextDecoder;
    const nativeTextEncoder = target.TextEncoder || TextEncoder;
    const nativeTextDecode = nativeTextDecoder && nativeTextDecoder.prototype &&
      nativeTextDecoder.prototype.decode;
    const nativeTextEncode = nativeTextEncoder && nativeTextEncoder.prototype &&
      nativeTextEncoder.prototype.encode;
    if (
      typeof nativePortAddEventListener !== "function" ||
      typeof nativePortPostMessage !== "function"
    ) return false;

    // Same 2048 UTF-8-byte URL budget as content.js fitsReportUrl, replicated
    // locally because MAIN- and isolated-world scripts cannot share modules.
    const MAX_REPORT_URL_BYTES = 2048;
    let reportUrlEncoder = null;
    function fitsReportUrl(value) {
      // UTF-8 is never shorter than UTF-16, so the cheap length check rejects
      // oversized strings without encoding them.
      if (typeof value !== "string" || value.length > MAX_REPORT_URL_BYTES) return false;
      if (!reportUrlEncoder) reportUrlEncoder = new nativeTextEncoder();
      return nativeReflectApply(nativeTextEncode, reportUrlEncoder, [value]).byteLength <=
        MAX_REPORT_URL_BYTES;
    }

    const closePort = (port) => {
      if (port && typeof nativePortClose === "function") {
        nativeReflectApply(nativePortClose, port, []);
      }
    };

    try {
      if (target[CLOSED_SHADOW_INSTALL_FLAG]) return false;
      Object.defineProperty(target, CLOSED_SHADOW_INSTALL_FLAG, { value: true });
    } catch {
      return false;
    }

    let active = true;
    let nextId = CLOSED_SHADOW_ID_MIN;
    let reportTimer = null;
    let documentObserver = null;
    let closedShadowPort = null;
    // A promoted port proves itself alive by carrying one message. Until
    // then it may be a handoff whose bridge already timed out and closed
    // its end, so it is the only promoted port a retry may replace.
    let closedShadowPortAlive = false;
    let lastSnapshot = "";
    const roots = new Map();
    const elementIds = new WeakMap();
    const loadStartedAt = new WeakMap();
    const lastSources = new WeakMap();
    const lastReportedSources = new Set();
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
          const url = new nativeUrl(candidate, target.location && target.location.href);
          if (
            (url.protocol === "http:" || url.protocol === "https:") &&
            url.hostname &&
            !url.username &&
            !url.password &&
            fitsReportUrl(url.href)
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
        fitsReportUrl(value)
      ) || null;
      return { src, blobUrl };
    }

    function hasVisibleSize(video) {
      if (
        (video.videoWidth || 0) >= MIN_VISIBLE_VIDEO_PX ||
        (video.videoHeight || 0) >= MIN_VISIBLE_VIDEO_PX
      ) return true;
      try {
        const rect = video.getBoundingClientRect && video.getBoundingClientRect();
        return Boolean(
          rect &&
          (rect.width >= MIN_VISIBLE_VIDEO_PX || rect.height >= MIN_VISIBLE_VIDEO_PX)
        );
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

    function rootContainsVideo(root) {
      try {
        const videos = root.querySelectorAll("video");
        return Boolean(videos && videos.length > 0);
      } catch {
        return false;
      }
    }

    function hasVideoMutation(mutations) {
      return Boolean(mutations && mutations.some((mutation) =>
        [...(mutation.addedNodes || []), ...(mutation.removedNodes || [])]
          .some(nodeContainsVideo)
      ));
    }

    function scheduleReport() {
      if (!active || reportTimer !== null) return;
      reportTimer = nativeReflectApply(nativeSetTimeout, target, [() => {
        reportTimer = null;
        reportSnapshot();
      }, 50]);
    }

    function noteLifecycle(lifecycle, source, at) {
      const incomingPriority = lifecyclePriority[lifecycle] || 0;
      const currentPriority = lifecyclePriority[pendingLifecycle] || 0;
      if (incomingPriority > currentPriority) {
        const sourceIsAmbiguous =
          pendingLifecycle !== null && pendingLifecycleSource !== source;
        pendingLifecycle = lifecycle;
        pendingLifecycleSource = sourceIsAmbiguous ? null : source;
        // A higher-priority lifecycle event supersedes the earlier event and
        // owns the cutoff used when retiring pre-event stream observations.
        pendingLifecycleAt = at;
      } else if (incomingPriority > 0 && pendingLifecycle !== null) {
        if (pendingLifecycleSource !== source) pendingLifecycleSource = null;
        pendingLifecycleAt = Number.isFinite(pendingLifecycleAt)
          ? Math.min(pendingLifecycleAt, at)
          : at;
      }
    }

    function disconnectRoot(root, record) {
      if (!record || !record.wired) return;
      for (const name of CLOSED_SHADOW_EVENTS) {
        try { root.removeEventListener(name, record.onMediaEvent, true); } catch {}
      }
      if (record.observer) record.observer.disconnect();
      record.observer = null;
      record.wired = false;
    }

    function reportSnapshot(force = false) {
      if (!active) return;
      if (reportTimer !== null) {
        nativeReflectApply(nativeClearTimeout, target, [reportTimer]);
      }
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
          if (videos.length >= CLOSED_SHADOW_MAX_VIDEOS) break;
          if (!video || video.tagName !== "VIDEO" || video.paused || video.ended) continue;
          if (!hasVisibleSize(video)) continue;

          const { src, blobUrl } = sourceFor(video);
          if (!src && !blobUrl) continue;
          if (src || blobUrl) lastSources.set(video, src || blobUrl);

          let elementId = elementIds.get(video);
          if (!Number.isSafeInteger(elementId)) {
            if (nextId > CLOSED_SHADOW_ID_MAX) continue;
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

      const currentSources = new nativeSet(
        videos.map((video) => {
          const source = video.src || video.blobUrl;
          if (typeof source === "string" && source.length > 0) return source;
          return null;
        }).filter((source) => typeof source === "string" && source.length > 0),
      );
      if (pendingLifecycle === null) {
        const removedSources = [...lastReportedSources]
          .filter((source) => !currentSources.has(source));
        if (removedSources.length > 0) {
          const soleRemovedSource = removedSources.length === 1 ? removedSources[0] : null;
          const lifecycleSource = soleRemovedSource;
          noteLifecycle("reset", lifecycleSource, Date.now());
        }
      }

      if (!closedShadowPort) return;
      const snapshot = nativeJsonStringify(videos);
      if (!force && snapshot === lastSnapshot && pendingLifecycle === null) return;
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
        nativeReflectApply(nativePortPostMessage, closedShadowPort, [message]);
        lastSnapshot = snapshot;
        lastReportedSources.clear();
        for (const source of currentSources) lastReportedSources.add(source);
        pendingLifecycle = null;
        pendingLifecycleSource = null;
        pendingLifecycleAt = null;
      } catch {
        const failedPort = closedShadowPort;
        closePort(failedPort);
        closedShadowPort = null;
        closedShadowPortAlive = false;
        // Leave the response sniffer queuing candidates for the next port
        // instead of posting them into the dead one.
        if (snifferChannel.port === failedPort) snifferChannel.port = null;
      }
    }

    function connectRoot(root, record) {
      if (record.wired) return;
      record.onMediaEvent = (event) => {
        const video = event && event.target;
        if (!active || !video || video.tagName !== "VIDEO") return;
        if (typeof snifferChannel.onVideoActivity === "function") {
          snifferChannel.onVideoActivity();
        }
        record.hasVideo = true;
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
          const source = lastSources.get(video) || current.src || current.blobUrl || null;
          if (source) noteLifecycle(lifecycle, source, now);
        }
        scheduleReport();
      };
      for (const name of CLOSED_SHADOW_EVENTS) {
        try { root.addEventListener(name, record.onMediaEvent, true); } catch {}
      }

      if (MutationObserverCtor) {
        try {
          record.observer = new MutationObserverCtor((mutations) => {
            if (hasVideoMutation(mutations)) {
              record.hasVideo = rootContainsVideo(root);
              scheduleReport();
            }
          });
          record.observer.observe(root, { childList: true, subtree: true });
        } catch {
          if (record.observer) record.observer.disconnect();
          record.observer = null;
        }
      }
      record.wired = true;
    }

    function selectRootForEviction() {
      for (const [candidate, record] of roots) {
        if (!record || !record.host || !record.host.isConnected) return candidate;
      }
      for (const [candidate, record] of roots) {
        // MutationObserver delivery is asynchronous. Drain pending records so
        // synchronous page code cannot make a cached empty root look occupied
        // (or an active player look empty) during this eviction pass.
        if (!record || !record.observer ||
            typeof record.observer.takeRecords !== "function") {
          if (!rootContainsVideo(candidate)) return candidate;
          continue;
        }
        let pendingMutations = [];
        try {
          pendingMutations = record.observer.takeRecords();
        } catch {
          // A failing observer must not prevent bounded root eviction.
          if (!rootContainsVideo(candidate)) return candidate;
          continue;
        }
        if (hasVideoMutation(pendingMutations)) {
          record.hasVideo = rootContainsVideo(candidate);
        }
        if (record.hasVideo !== true) return candidate;
      }
      return roots.keys().next().value;
    }

    function observeRoot(root) {
      if (!active || !root || !root.host ||
          typeof root.querySelectorAll !== "function") return;
      let record = roots.get(root);
      if (!record) {
        if (roots.size >= CLOSED_SHADOW_MAX_ROOTS) {
          const evictionRoot = selectRootForEviction();
          disconnectRoot(evictionRoot, roots.get(evictionRoot));
          roots.delete(evictionRoot);
        }
        record = {
          host: root.host,
          connectedOnce: Boolean(root.host.isConnected),
          hasVideo: rootContainsVideo(root),
          observer: null,
          onMediaEvent: null,
          wired: false,
        };
        roots.set(root, record);
      }
      // Track host removal and reinsertion only while a closed root exists.
      observeDocument();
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
        wrappedAttachShadow = new Proxy(originalAttachShadow, {
          apply(nativeMethod, thisArg, args) {
            const root = nativeReflectApply(nativeMethod, thisArg, args);
            try {
              const mode = typeof nativeShadowRootModeGetter === "function"
                ? nativeReflectApply(nativeShadowRootModeGetter, root, [])
                : null;
              if (active && mode === "closed") observeRoot(root);
            } catch {
              // Optional instrumentation must not change a successful native call.
            }
            return root;
          },
        });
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

    function setClosedShadowReady(ready) {
      try {
        const documentElement = target.document && target.document.documentElement;
        if (!documentElement) return;
        if (ready) documentElement.setAttribute(CLOSED_SHADOW_READY_ATTRIBUTE, "1");
        else documentElement.removeAttribute(CLOSED_SHADOW_READY_ATTRIBUTE);
      } catch {
        // The readiness attribute is only a hint for the isolated bridge.
      }
    }

    function stop() {
      setClosedShadowReady(false);
      if (reportTimer !== null) {
        nativeReflectApply(nativeClearTimeout, target, [reportTimer]);
      }
      reportTimer = null;
      lastSnapshot = "";
      lastReportedSources.clear();
      pendingLifecycle = null;
      pendingLifecycleSource = null;
      pendingLifecycleAt = null;
      if (documentObserver) documentObserver.disconnect();
      documentObserver = null;
      for (const [root, record] of roots) disconnectRoot(root, record);
      restoreHook();
    }

    function start() {
      setClosedShadowReady(true);
      installHook();
      if (roots.size > 0) observeDocument();
      for (const [root, record] of roots) connectRoot(root, record);
      reportSnapshot(true);
    }

    let pendingClosedShadowPort = null;
    let pendingClosedShadowPortTimer = null;

    // Page-context track-list fetch: the worker never fetches page URLs
    // itself (host-permission fetches bypass CORS and can be steered to
    // loopback/LAN by rebinding hostnames). The page could fetch this
    // URL itself; the capped body returns over the bridge port.
    async function fetchTrackListForBridge(port, requestId, rawUrl) {
      const reply = (text) => {
        try { port.postMessage({ type: "track-list-result", requestId, text }); } catch {}
      };
      try {
        if (!active || typeof requestId !== "string" || typeof rawUrl !== "string" || rawUrl.length > 8192) {
          reply(null);
          return;
        }
        const url = new nativeUrl(rawUrl);
        if (
          (url.protocol !== "http:" && url.protocol !== "https:") ||
          url.username ||
          url.password
        ) {
          reply(null);
          return;
        }
        if (typeof nativeFetch !== "function") {
          reply(null);
          return;
        }
        const response = await nativeReflectApply(nativeFetch, target, [
          url.href,
          { credentials: "omit", redirect: "error" },
        ]);
        if (!response || response.ok === false) {
          reply(null);
          return;
        }
        let text = null;
        if (response.body && typeof response.body.getReader === "function") {
          const reader = response.body.getReader();
          const decoder = new nativeTextDecoder();
          const chunks = [];
          let total = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_TRACK_LIST_BYTES) {
              try { await reader.cancel(); } catch {}
              reply(null);
              return;
            }
            chunks.push(nativeReflectApply(nativeTextDecode, decoder, [value, { stream: true }]));
          }
          chunks.push(nativeReflectApply(nativeTextDecode, decoder, []));
          text = chunks.join("");
        } else {
          const declared = Number(response.headers?.get?.("content-length"));
          if (Number.isFinite(declared) && declared > MAX_TRACK_LIST_BYTES) {
            reply(null);
            return;
          }
          const body = await response.text();
          text =
            typeof body === "string" &&
            nativeReflectApply(nativeTextEncode, new nativeTextEncoder(), [body]).byteLength <=
              MAX_TRACK_LIST_BYTES
              ? body
              : null;
        }
        reply(text);
      } catch {
        reply(null);
      }
    }

    function canConnectClosedShadowPort(requestId) {
      return Boolean(
        active &&
        typeof nativeSetTimeout === "function" &&
        typeof nativeClearTimeout === "function" &&
        typeof requestId === "string" &&
        /^[0-9a-f]{32}$/.test(requestId)
      );
    }

    // The isolated world creates the channel and transfers one endpoint in
    // the connect request, so the port is claimed here directly. No secret
    // travels through the page: the endpoint itself is the capability.
    function connectClosedShadowPort(requestId, port) {
      if (!canConnectClosedShadowPort(requestId) || !port) return;
      if (closedShadowPort) {
        // Only a promoted port that never carried a message may be replaced.
        // It is indistinguishable from a handoff whose bridge hit its
        // bridge-ready ack timeout, closed its endpoint and retried (MAIN's
        // endpoint then stays open but can never speak again).
        //
        // This cannot become page impersonation: a page request can only ever
        // offer its own endpoint - it never receives MAIN's endpoint or
        // anything sent over it - and a port that has carried a single
        // message is exempt, so an established channel is never evicted. The
        // worst a racing page can do is claim the channel in the short window
        // before the genuine bridge's first message, which is the same claim
        // it can already make while no port is established.
        if (closedShadowPortAlive) return;
        const silentPort = closedShadowPort;
        closedShadowPort = null;
        closedShadowPortAlive = false;
        if (snifferChannel.port === silentPort) {
          snifferChannel.port = null;
          snifferChannel.portTarget = null;
        }
        closePort(silentPort);
      }
      // A newer request supersedes a pending handoff whose counterpart never
      // acknowledged (a retry, or a page-supplied port that went quiet).
      if (pendingClosedShadowPort) {
        if (pendingClosedShadowPortTimer !== null) {
          nativeReflectApply(nativeClearTimeout, target, [pendingClosedShadowPortTimer]);
        }
        pendingClosedShadowPortTimer = null;
        closePort(pendingClosedShadowPort);
        pendingClosedShadowPort = null;
      }
      try {
        nativeReflectApply(nativePortAddEventListener, port, ["message", (event) => {
          const message = event && event.data;
          // Any message over the promoted port proves its peer is alive.
          if (closedShadowPort === port) closedShadowPortAlive = true;
          if (
            pendingClosedShadowPort === port &&
            message &&
            message.type === "port-ready" &&
            message.requestId === requestId
          ) {
            if (pendingClosedShadowPortTimer !== null) {
              nativeReflectApply(nativeClearTimeout, target, [pendingClosedShadowPortTimer]);
            }
            pendingClosedShadowPortTimer = null;
            pendingClosedShadowPort = null;
            closedShadowPort = port;
            closedShadowPortAlive = false;
            snifferChannel.port = port;
            snifferChannel.portTarget = target;
            try {
              nativeReflectApply(nativePortPostMessage, port, [{ type: "bridge-ready" }]);
            } catch {}
            if (typeof snifferChannel.onPortReady === "function") {
              try { snifferChannel.onPortReady(port); } catch {}
            }
          } else if (closedShadowPort === port && message) {
            if (message.type === "snapshot-request") {
              reportSnapshot(true);
            } else if (message.type === "enable") {
              active = true;
              start();
              if (typeof snifferChannel.onControl === "function") {
                try { snifferChannel.onControl("enable"); } catch {}
              }
            } else if (message.type === "disable") {
              active = false;
              stop();
              if (typeof snifferChannel.onControl === "function") {
                try { snifferChannel.onControl("disable"); } catch {}
              }
            } else if (message.type === "fetch-track-list") {
              fetchTrackListForBridge(port, message.requestId, message.url);
            }
          }
        }]);
        if (typeof nativePortStart === "function") {
          nativeReflectApply(nativePortStart, port, []);
        }
        pendingClosedShadowPort = port;
        pendingClosedShadowPortTimer = nativeReflectApply(nativeSetTimeout, target, [() => {
          if (pendingClosedShadowPort !== port) return;
          pendingClosedShadowPort = null;
          pendingClosedShadowPortTimer = null;
          closePort(port);
        }, 2000]);
      } catch {
        if (pendingClosedShadowPortTimer !== null) {
          nativeReflectApply(nativeClearTimeout, target, [pendingClosedShadowPortTimer]);
        }
        pendingClosedShadowPortTimer = null;
        pendingClosedShadowPort = null;
        closePort(port);
      }
    }

    function onClosedShadowConnectRequest(event) {
      if (
        event.source !== target ||
        !event.data ||
        event.data.channel !== CHANNEL ||
        event.data.type !== "closed-shadow-connect-request"
      ) return;
      const port = event.ports && event.ports[0];
      const requestId = event.data.requestId;
      // A well-formed handoff always carries a transferred endpoint. Suppress
      // it even when it cannot be accepted: a later page listener must not be
      // able to capture the bridge's endpoint. Malformed requests stay visible.
      if (
        !port ||
        typeof requestId !== "string" ||
        !/^[0-9a-f]{32}$/.test(requestId)
      ) return;
      if (typeof event.stopImmediatePropagation === "function") {
        event.stopImmediatePropagation();
      }
      if (canConnectClosedShadowPort(requestId)) {
        connectClosedShadowPort(requestId, port);
      }
    }

    target.addEventListener("message", onClosedShadowConnectRequest, true);
    // Snapshot/control requests arrive over the port only; window
    // messages are forgeable by page scripts and are ignored.

    start();
    return true;
  }


  // Keep the test-only CommonJS hook out of page contexts where a site may
  // expose a global "module" object of its own.
  if (!page && typeof module !== "undefined" && module.exports) {
    module.exports = {
      detectManifestKind,
      genericContentType,
      isPlaybackJsonEndpoint,
      normalizeHttpUrl,
      installPageSniffer,
      installClosedShadowVideoSniffer,
      MIN_VISIBLE_VIDEO_PX,
      snifferChannel,
    };
  }
  if (page) {
    installClosedShadowVideoSniffer(page);
    installPageSniffer(page);
  }
})(typeof window !== "undefined" ? window : null);
