// Main-world response-prefix detector for opaque streaming manifests.
// It observes bounded fetch/XHR responses with inspectable MIME types.
// The original fetch/XHR response is never consumed or replaced.
(function installVideoPageSniffer(page) {
  "use strict";

  const CHANNEL = "grab-video-response-sniffer-v1";
  // Intrinsics used by the page helpers below. Page scripts run after this
  // document_start install and can replace any global (hostile or just a
  // polyfill), so the originals are captured once here.
  const nativeReflectApply = Reflect.apply;
  const nativeReflectConstruct = Reflect.construct;
  const nativeProxy = Proxy;
  const nativeObjectDefineProperty = Object.defineProperty;
  const nativeObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const nativeString = String;
  const nativeNumberIsFinite = Number.isFinite;
  const nativeMathMin = Math.min;
  const nativeMathMax = Math.max;
  const nativeUint8Array = Uint8Array;
  const nativeUrl = URL;
  const nativeTextDecoder = TextDecoder;
  const nativeTextDecode = nativeTextDecoder && nativeTextDecoder.prototype &&
    nativeTextDecoder.prototype.decode;
  const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
  const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const INSTALL_FLAG = "__grabVideoResponseSnifferV1";
  const MAX_PREFIX_BYTES = 16 * 1024;
  // XHR exposes the entire responseText, unlike fetch's streamed prefix read.
  // Bound that materialization separately from the smaller signature prefix.
  const MAX_XHR_INSPECTION_BYTES = 2 * 1024 * 1024;
  const MAX_PENDING_CANDIDATES = 16;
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
  const RESPONSE_READ_TIMEOUT_MS = 1200;
  const MAX_CONCURRENT_BODY_READS = 4;
  const MAX_BINARY_BODY_READS = 1;
  const MAX_PENDING_BINARY_INSPECTIONS = 8;
  const BINARY_READ_MIN_INTERVAL_MS = 250;
  const VIDEO_ACTIVITY_WINDOW_MS = 30_000;
  const MAX_MULTIPART_PARTS = 8;
  const MAX_MULTIPART_BOUNDARY_LENGTH = 200;
  const MAX_JSON_BYTES = 512 * 1024;
  const DISGUISE_CONTENT_TYPES = new Set([
    "text/html",
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
    "application/ecmascript",
    "text/ecmascript",
  ]);
  const nativeAtob = typeof globalThis.atob === "function"
    ? globalThis.atob.bind(globalThis)
    : null;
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
  const MEDIA_SEGMENT_DIRECTORY_NAMES = new Set([
    "segment", "segments", "chunk", "chunks",
    "fragment", "fragments", "part", "parts", "init", "initialization",
  ]);
  const MEDIA_SEGMENT_ID = /^(?:\d{1,20}|[a-f0-9]{16,64}|[a-z0-9_-]{1,96}[-_]\d{1,20}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
  const NAMED_MEDIA_SEGMENT = /^(?:seg(?:ment)?|chunk|frag(?:ment)?|init(?:ialization)?|part)[._-]?(?:\d{1,20}|[a-f0-9]{16,64})$/i;
  // Page-derived discovery is deliberately URL-only: no recording, response-body export or
  // player-buffer capture. It recovers HLS/DASH URLs that the page has already exposed.
  const PAGE_MANIFEST_URL_REFERENCE = /(?:https?:\/\/|\/\/|\/|\.\.\/|\.\/)?[^\s"'<>\\]+?\.(?:m3u8?|mpd)(?=$|[\s"'<>\\?#&])(?:\?[^\s"'<>\\]*)?/gi;
  const PAGE_DISCOVERY_HINT = /(?:m3u8?|mpd|hls|playlist|manifest)/i;
  const MAX_PAGE_DISCOVERY_CANDIDATES = 64;
  const MAX_RESOURCE_TIMING_ENTRIES = 512;
  const MAX_INLINE_SCRIPT_CHARS = 512 * 1024;
  const MAX_INLINE_SCRIPT_TOTAL_CHARS = 2 * 1024 * 1024;
  const MAX_INLINE_SCRIPT_CANDIDATES = 64;
  const MAX_PAGE_STRING_SCAN_CHARS = 512 * 1024;
  const MAX_PAGE_DISCOVERY_HOOK_SCANS = 128;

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

  function jsonContentType(value) {
    const contentType = normalizedContentType(value);
    return contentType === "application/json" ||
      contentType === "text/json" ||
      /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(contentType);
  }

  function streamingManifestContentType(value) {
    return STREAMING_MANIFEST_CONTENT_TYPES.has(normalizedContentType(value));
  }

  function isTextualContentType(value) {
    const contentType = normalizedContentType(value);
    return contentType.startsWith("text/") ||
      contentType === "application/xml" ||
      contentType === "application/xhtml+xml" ||
      contentType === "application/javascript" ||
      contentType === "application/x-javascript" ||
      contentType === "application/ecmascript" ||
      (contentType.startsWith("application/") && contentType.endsWith("+xml")) ||
      DISGUISE_CONTENT_TYPES.has(contentType);
  }

  function isBinaryContentType(value) {
    const contentType = normalizedContentType(value);
    if (genericContentType(contentType) ||
        jsonContentType(contentType) || streamingManifestContentType(contentType)) return false;
    return contentType.startsWith("image/") ||
      contentType.startsWith("audio/") ||
      contentType.startsWith("video/") ||
      contentType.startsWith("font/") ||
      contentType === "application/pdf" ||
      contentType === "application/zip" ||
      contentType === "application/x-zip-compressed" ||
      contentType === "application/x-protobuf" ||
      contentType === "application/protobuf" ||
      contentType === "application/wasm" ||
      contentType === "application/octet-stream;binary";
  }

  function isManifestLikeUrl(value, target) {
    try {
      const path = new nativeUrl(value, target && target.location && target.location.href)
        .pathname.toLowerCase();
      if ([".m3u8", ".m3u", ".mpd"].some((suffix) => path.endsWith(suffix))) return true;
      const tokens = path.split("/").flatMap((segment) =>
        segment.split(".").flatMap((part) => part.split("_").flatMap((piece) => piece.split("-")))
      );
      return ["manifest", "playlist", "master", "chunklist", "stream", "live", "hls", "dash"]
        .some((token) => tokens.includes(token));
    } catch {
      return false;
    }
  }

  function isLikelyMediaSegmentUrl(value, target) {
    try {
      const segments = new nativeUrl(value, target && target.location && target.location.href)
        .pathname.toLowerCase()
        .split("/")
        .filter(Boolean);
      const path = "/" + segments.join("/");
      if ([
        ".ts", ".m4s", ".mp4", ".m4a", ".aac", ".mp3", ".webm", ".mkv",
        ".mpg", ".mpeg", ".ogg", ".oga", ".opus", ".wav", ".wma", ".flac",
        ".woff", ".woff2", ".ttf", ".otf", ".eot",
      ].some((suffix) => path.endsWith(suffix))) return true;

      const basename = segments[segments.length - 1] || "";
      const parent = segments[segments.length - 2] || "";
      if (
        MEDIA_SEGMENT_DIRECTORY_NAMES.has(parent) &&
        MEDIA_SEGMENT_ID.test(basename)
      ) return true;

      return NAMED_MEDIA_SEGMENT.test(basename);
    } catch {
      return true;
    }
  }

  function isLikelyStaticImageUrl(value, target) {
    try {
      const segments = new nativeUrl(value, target && target.location && target.location.href)
        .pathname.toLowerCase().split("/");
      const staticNames = ["image", "images", "poster", "posters", "thumbnail",
        "thumbnails", "avatar", "avatars", "logo", "logos", "cover", "covers",
        "sprite", "sprites"];
      return segments.some((segment) =>
        staticNames.includes(segment) ||
        staticNames.some((name) => segment.startsWith(name + "-") || segment.startsWith(name + "_"))
      );
    } catch {
      return true;
    }
  }

  function responseInspectionClass(contentType, url, videoActive, target) {
    // Explicit manifest MIME and JSON responses identify their representation
    // independently of a CDN's path naming. Keep them ahead of segment hints.
    if (streamingManifestContentType(contentType)) return "manifest";
    if (jsonContentType(contentType)) return "json";

    // Do not spend body-inspection work on media segments, including extensionless
    // segment endpoints. HLS/DASH-looking endpoint names then bypass binary sampling.
    if (isLikelyMediaSegmentUrl(url, target)) return null;
    if (isManifestLikeUrl(url, target)) return "manifest";

    if (genericContentType(contentType)) {
      if (!videoActive) return "manifest";
      return isLikelyStaticImageUrl(url, target) ? null : "binary";
    }
    if (
      isTextualContentType(contentType) ||
      normalizedContentType(contentType).startsWith("multipart/")
    ) return "manifest";
    if (isBinaryContentType(contentType)) {
      if (videoActive && !isLikelyStaticImageUrl(url, target)) return "binary";
      return null;
    }
    // Unknown labels remain detectable, with active-playback responses
    // sampled rather than inspected as an unrestricted manifest pool.
    if (!videoActive) return "manifest";
    return isLikelyStaticImageUrl(url, target) ? null : "binary";
  }

  const MAX_JSON_MANIFEST_DEPTH = 8;
  const MAX_JSON_MANIFEST_NODES = 512;
  const MAX_JSON_MANIFEST_CANDIDATES = 16;
  const MAX_MANIFEST_URL_LENGTH = 2048;
  const GENERIC_JSON_URL_KEYS = new Set([
    "file", "downloadurl", "manifest", "manifesturl", "media", "mediaurl",
    "mpd", "mpdurl", "playlist", "playlisturl", "source", "sourceurl",
    "src", "stream", "streamurl", "url", "video", "videourl",
  ]);

  function jsonManifestKeyKind(key) {
    const normalized = nativeString(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (["hls", "hlsurl", "hlsmanifest", "hlsmanifesturl", "m3u8", "m3u8url"].includes(normalized)) {
      return "hls";
    }
    if (["dash", "dashurl", "dashmanifest", "dashmanifesturl", "mpd", "mpdurl"].includes(normalized)) {
      return "dash";
    }
    return null;
  }

  function jsonManifestProtocolKind(value) {
    if (typeof value !== "string") return null;
    const normalized = value.trim().toLowerCase();
    if ([
      "hls", "m3u8", "m3u8_native", "mpegurl",
      "application/vnd.apple.mpegurl", "application/x-mpegurl", "application/mpegurl",
    ].includes(normalized)) return "hls";
    if ([
      "dash", "mpd", "http_dash_segments", "application/dash+xml",
    ].includes(normalized)) return "dash";
    return null;
  }

  function manifestKindFromUrl(url) {
    if (/\.(?:m3u8|m3u)$/i.test(url.pathname)) return "hls";
    if (/\.mpd$/i.test(url.pathname)) return "dash";
    for (const key of ["format", "type", "ext", "manifest", "protocol"]) {
      const kind = jsonManifestProtocolKind(url.searchParams.get(key));
      if (kind) return kind;
    }
    return null;
  }

  function normalizeManifestUrl(value, baseUrl, expectedKind = null) {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value.length > MAX_MANIFEST_URL_LENGTH
    ) return null;
    try {
      const url = new nativeUrl(value, baseUrl);
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        !url.hostname ||
        url.username ||
        url.password ||
        url.href.length > MAX_MANIFEST_URL_LENGTH
      ) return null;
      const detectedKind = manifestKindFromUrl(url);
      if (expectedKind && detectedKind && detectedKind !== expectedKind) return null;
      const kind = detectedKind || expectedKind;
      return kind === "hls" || kind === "dash"
        ? { url: url.href, kind }
        : null;
    } catch {
      return null;
    }
  }

  // Parse only a complete, small JSON response. Keep parsing separate from
  // the bounded walker so XHR responseType="json" can use its native object.
  function manifestUrlsFromJson(value, baseUrl) {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      return [];
    }
    return manifestUrlsFromParsedJson(parsed, baseUrl);
  }

  function hasNonManifestInheritedUrlExtension(value, baseUrl) {
    try {
      const pathname = new nativeUrl(value, baseUrl).pathname;
      return /\.(?:apng|avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp|ass|dfxp|scc|smi|srt|ssa|sub|ttml|ttxt|vtt|cjs|css|js|mjs|scss|ts)$/i.test(pathname);
    } catch {
      return true;
    }
  }

  function manifestUrlsFromParsedJson(parsed, baseUrl) {
    const candidates = [];
    const loose = new Map();
    const seen = new Set();
    let visited = 0;

    function unwrap(value) {
      if (!/^aHR0c(?:Dov|HM6)[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length > 16384) {
        return value;
      }
      try {
        return nativeAtob(value);
      } catch {
        return value;
      }
    }

    function addLoose(value) {
      if (loose.size >= MAX_JSON_MANIFEST_CANDIDATES) return;
      const url = unwrap(value);
      if (!/^https?:\/\//i.test(url) || !/\.(?:m3u8|m3u|mpd)(?:[?#]|$)/i.test(url)) return;
      const candidate = normalizeManifestUrl(url, baseUrl);
      if (candidate) loose.set(candidate.url, candidate);
    }

    function addCandidate(rawUrl, expectedKind, inheritedKind) {
      if (
        candidates.length >= MAX_JSON_MANIFEST_CANDIDATES ||
        !/[/?]|\.(?:m3u8|m3u|mpd)(?:[?#]|$)/i.test(rawUrl) ||
        jsonManifestProtocolKind(rawUrl) ||
        (inheritedKind && hasNonManifestInheritedUrlExtension(rawUrl, baseUrl))
      ) return;
      const candidate = normalizeManifestUrl(rawUrl, baseUrl, expectedKind);
      if (!candidate) return;
      const key = candidate.kind + "\\u0000" + candidate.url;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push(candidate);
    }

    function walk(node, depth, inheritedKind) {
      if (
        candidates.length >= MAX_JSON_MANIFEST_CANDIDATES ||
        visited >= MAX_JSON_MANIFEST_NODES ||
        depth > MAX_JSON_MANIFEST_DEPTH ||
        !node ||
        typeof node !== "object"
      ) return;
      visited += 1;

      if (Array.isArray(node)) {
        for (const child of node.slice(0, 64)) {
          if (typeof child === "string") addLoose(child);
          else walk(child, depth + 1, inheritedKind);
          if (candidates.length >= MAX_JSON_MANIFEST_CANDIDATES ||
              visited >= MAX_JSON_MANIFEST_NODES) break;
        }
        return;
      }

      let objectKind = inheritedKind;
      for (const key of ["type", "protocol", "format", "manifest_type", "stream_type"]) {
        objectKind = jsonManifestProtocolKind(node[key]) || objectKind;
      }
      for (const [key, child] of Object.entries(node)) {
        const keyKind = jsonManifestKeyKind(key);
        const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
        if (
          typeof child === "string" &&
          (keyKind || GENERIC_JSON_URL_KEYS.has(normalizedKey))
        ) {
          addCandidate(unwrap(child), keyKind || objectKind, !keyKind && objectKind !== null);
        } else if (typeof child === "string") {
          addLoose(child);
        } else if (child && typeof child === "object") {
          walk(child, depth + 1, keyKind || objectKind);
        }
        if (candidates.length >= MAX_JSON_MANIFEST_CANDIDATES ||
            visited >= MAX_JSON_MANIFEST_NODES) break;
      }
    }

    walk(parsed, 0, null);
    return candidates.length > 0 ? candidates : [...loose.values()];
  }

  function declaredLengthExceedsLimit(value) {
    if (typeof value !== "string" || !/^\s*\d+\s*$/.test(value)) return false;
    return Number(value) > MAX_XHR_INSPECTION_BYTES;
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
    let activeJsonBodyReads = 0;
    let activeDisguisedBodyReads = 0;
    let activeXhrBlobReads = 0;
    let activeXhrDisguisedBlobReads = 0;
    let activeBinaryBodyReads = 0;
    let lastBinaryReadAt = 0;
    let binaryInspectionTimer = null;
    const pendingBinaryInspections = [];
    let lastVideoActivityAt = 0;
    let videoActivityListeners = [];
    let removeVideoActivityListeners = () => {};
    const activeReaders = new Set();
    const pending = [];
    const seen = new Map();
    let pageDiscoveryCandidateCount = 0;
    let pageDiscoveryHookScans = 0;
    const pageDiscoveryHooks = [];
    const scannedInlineScripts = new WeakMap();
    let inlineScriptScannedCharacters = 0;
    let inlineScriptCandidateCount = 0;
    let inlineScriptObserver = null;
    let inlineScriptDocument = null;
    let inlineScriptReadyListener = null;
    let resourceTimingNavigation = null;
    let resourceTimingPageUrl = pageUrlWithoutHash();
    let resourceTimingStartTime = 0;

    function noteVideoActivity(event) {
      try {
        const video = event && event.target;
        const tagName = video && (video.tagName || video.nodeName);
        if (tagName && nativeString(tagName).toUpperCase() === "VIDEO") {
          lastVideoActivityAt = Date.now();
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
      const events = ["loadstart", "play", "playing", "loadedmetadata"];
      for (const type of events) {
        const listener = noteVideoActivity;
        try {
          document.addEventListener(type, listener, true);
          videoActivityListeners.push([type, listener]);
        } catch {
          // Activity evidence is optional; detection must remain available without it.
        }
      }
      removeVideoActivityListeners = () => {
        for (const [type, listener] of videoActivityListeners) {
          try { document.removeEventListener(type, listener, true); } catch {}
        }
        videoActivityListeners.length = 0;
      };
    }

    function drainBinaryInspectionQueue() {
      if (
        !active ||
        activeBinaryBodyReads >= MAX_BINARY_BODY_READS ||
        pendingBinaryInspections.length === 0 ||
        binaryInspectionTimer !== null
      ) return;

      const waitMs = Math.max(
        0,
        BINARY_READ_MIN_INTERVAL_MS - (Date.now() - lastBinaryReadAt),
      );
      if (waitMs > 0) {
        binaryInspectionTimer = nativeSetTimeout(() => {
          binaryInspectionTimer = null;
          drainBinaryInspectionQueue();
        }, waitMs);
        return;
      }

      const inspect = pendingBinaryInspections.shift();
      activeBinaryBodyReads += 1;
      lastBinaryReadAt = Date.now();
      Promise.resolve()
        .then(inspect)
        .catch(() => {})
        .finally(() => {
          activeBinaryBodyReads = Math.max(0, activeBinaryBodyReads - 1);
          drainBinaryInspectionQueue();
        });
    }

    function scheduleBinaryInspection(inspect) {
      if (
        !active ||
        typeof inspect !== "function" ||
        pendingBinaryInspections.length >= MAX_PENDING_BINARY_INSPECTIONS
      ) return false;
      pendingBinaryInspections.push(inspect);
      drainBinaryInspectionQueue();
      return true;
    }

    function clearBinaryInspectionQueue() {
      pendingBinaryInspections.length = 0;
      if (binaryInspectionTimer !== null) {
        nativeClearTimeout(binaryInspectionTimer);
        binaryInspectionTimer = null;
      }
    }

    function postCandidate(rawUrl, kind, allowManifestPath = false) {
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

    function postManifestCandidate(rawUrl, kind, baseUrl) {
      const normalized = normalizeManifestUrl(rawUrl, baseUrl, kind);
      if (normalized) postCandidate(normalized.url, normalized.kind, true);
    }

    function pageUrlWithoutHash() {
      try {
        return nativeString(target.location && target.location.href || "").split("#", 1)[0];
      } catch {
        return "";
      }
    }

    function postPageManifestCandidate(rawUrl, baseUrl) {
      if (pageDiscoveryCandidateCount >= MAX_PAGE_DISCOVERY_CANDIDATES) return false;
      const normalized = normalizeManifestUrl(rawUrl, baseUrl || pageUrlWithoutHash());
      if (!normalized) return false;
      const key = normalized.kind + "\u0000" + normalized.url;
      if (seen.has(key)) return false;
      postCandidate(normalized.url, normalized.kind, true);
      pageDiscoveryCandidateCount += 1;
      return true;
    }

    // Scan only strings that already contain a manifest hint. Candidates still
    // pass the same HTTP(S), credential, URL-length and protocol validation.
    function scanTextForManifestUrls(value, baseUrl) {
      if (
        !active ||
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > MAX_PAGE_STRING_SCAN_CHARS ||
        !PAGE_DISCOVERY_HINT.test(value)
      ) return 0;

      const text = value.replace(/\\\//g, "/");
      PAGE_MANIFEST_URL_REFERENCE.lastIndex = 0;
      let matches = 0;
      let match;
      while (
        matches < MAX_PAGE_DISCOVERY_CANDIDATES &&
        (match = PAGE_MANIFEST_URL_REFERENCE.exec(text)) !== null
      ) {
        const candidate = match[0].replace(/[),;}\]]+$/, "");
        if (postPageManifestCandidate(candidate, baseUrl)) matches += 1;
      }
      return matches;
    }

    function pagePerformanceNow() {
      try {
        const performance = target.performance;
        const now = performance && performance.now;
        if (typeof now === "function") {
          const value = nativeReflectApply(now, performance, []);
          return nativeNumberIsFinite(value) && value >= 0 ? value : null;
        }
      } catch {
        // Resource Timing is optional in hardened or test page contexts.
      }
      return null;
    }

    function onResourceTimingNavigate(event) {
      try {
        if (event && event.hashChange === true) return;
        resourceTimingPageUrl = pageUrlWithoutHash();
        const eventTime = event && event.timeStamp;
        const now = nativeNumberIsFinite(eventTime) && eventTime >= 0
          ? eventTime
          : pagePerformanceNow();
        if (now !== null) resourceTimingStartTime = now;
      } catch {
        // Same-document navigation tracking must never affect playback.
      }
    }

    function installResourceTimingListener() {
      if (resourceTimingNavigation) return;
      try {
        const navigation = target.navigation;
        if (!navigation || typeof navigation.addEventListener !== "function") return;
        navigation.addEventListener("navigate", onResourceTimingNavigate);
        resourceTimingNavigation = navigation;
      } catch {
        // Browsers without the Navigation API still get the initial timing scan.
      }
    }

    function removeResourceTimingListener() {
      if (!resourceTimingNavigation) return;
      try {
        resourceTimingNavigation.removeEventListener("navigate", onResourceTimingNavigate);
      } catch {
        // The listener is supplemental; cleanup is best effort.
      }
      resourceTimingNavigation = null;
    }

    function reportResourceTimingManifestUrls() {
      if (!active) return;
      const currentPageUrl = pageUrlWithoutHash();
      if (currentPageUrl && currentPageUrl !== resourceTimingPageUrl) {
        resourceTimingPageUrl = currentPageUrl;
        const now = pagePerformanceNow();
        if (now !== null) resourceTimingStartTime = now;
      }

      try {
        const performance = target.performance;
        const getEntriesByType = performance && performance.getEntriesByType;
        if (typeof getEntriesByType !== "function") return;
        const entries = nativeReflectApply(getEntriesByType, performance, ["resource"]);
        if (!entries || !nativeNumberIsFinite(entries.length)) return;
        const limit = nativeMathMin(entries.length, MAX_RESOURCE_TIMING_ENTRIES);
        let emitted = 0;
        for (let index = 0; index < limit; index += 1) {
          const entry = entries[index];
          if (!entry || typeof entry.name !== "string") continue;
          if (
            nativeNumberIsFinite(entry.startTime) &&
            entry.startTime < resourceTimingStartTime
          ) continue;
          if (postPageManifestCandidate(entry.name, currentPageUrl)) emitted += 1;
          if (emitted >= MAX_PAGE_DISCOVERY_CANDIDATES) break;
        }
      } catch {
        // Resource Timing is an optional backfill, never a playback dependency.
      }
    }

    function scanInlineScript(script) {
      if (
        !active ||
        inlineScriptCandidateCount >= MAX_INLINE_SCRIPT_CANDIDATES ||
        !script
      ) return;
      try {
        const tagName = nativeString(script.tagName || script.nodeName || "").toUpperCase();
        if (tagName !== "SCRIPT") return;
        const source = typeof script.getAttribute === "function"
          ? script.getAttribute("src")
          : script.src;
        if (source) return;
        const text = typeof script.textContent === "string" ? script.textContent : "";
        if (!text || scannedInlineScripts.get(script) === text) return;
        if (
          text.length > MAX_INLINE_SCRIPT_CHARS ||
          inlineScriptScannedCharacters + text.length > MAX_INLINE_SCRIPT_TOTAL_CHARS
        ) return;
        scannedInlineScripts.set(script, text);
        inlineScriptScannedCharacters += text.length;
        inlineScriptCandidateCount += scanTextForManifestUrls(
          text,
          pageUrlWithoutHash(),
        );
      } catch {
        // Inline script nodes are page-owned and optional.
      }
    }

    function scanInlineScriptTree(root) {
      if (!active || !root) return;
      scanInlineScript(root);
      try {
        const scripts = typeof root.querySelectorAll === "function"
          ? root.querySelectorAll("script:not([src])")
          : [];
        if (!scripts || !nativeNumberIsFinite(scripts.length)) return;
        const limit = nativeMathMin(
          scripts.length,
          MAX_INLINE_SCRIPT_CANDIDATES - inlineScriptCandidateCount,
        );
        for (let index = 0; index < limit; index += 1) {
          scanInlineScript(scripts[index]);
        }
      } catch {
        // A page may replace DOM query methods; response sniffing remains active.
      }
    }

    function startInlineScriptObserver() {
      if (!active) return;
      const document = target.document;
      if (!document) return;
      inlineScriptDocument = document;
      scanInlineScriptTree(document);

      if (inlineScriptObserver) return;
      const Observer = target.MutationObserver;
      const root = document.documentElement;
      if (typeof Observer === "function" && root) {
        try {
          const observer = new Observer((records) => {
            if (!active || !records) return;
            for (const record of records) {
              if (record.type === "characterData") {
                scanInlineScript(record.target && (
                  record.target.parentElement || record.target.parentNode
                ));
              }
              for (const node of record.addedNodes || []) {
                scanInlineScriptTree(node);
              }
            }
          });
          observer.observe(root, { childList: true, characterData: true, subtree: true });
          inlineScriptObserver = observer;
        } catch {
          inlineScriptObserver = null;
        }
      }

      if (!root && typeof document.addEventListener === "function" &&
          !inlineScriptReadyListener) {
        inlineScriptReadyListener = () => {
          inlineScriptReadyListener = null;
          startInlineScriptObserver();
        };
        try {
          document.addEventListener("DOMContentLoaded", inlineScriptReadyListener, { once: true });
        } catch {
          inlineScriptReadyListener = null;
        }
      }
    }

    function stopInlineScriptObserver() {
      if (inlineScriptObserver) {
        try { inlineScriptObserver.disconnect(); } catch {}
      }
      inlineScriptObserver = null;
      if (inlineScriptReadyListener && inlineScriptDocument) {
        try {
          inlineScriptDocument.removeEventListener("DOMContentLoaded", inlineScriptReadyListener);
        } catch {}
      }
      inlineScriptReadyListener = null;
      inlineScriptDocument = null;
    }

    function installPageFunctionHook(owner, name, afterCall) {
      if (!owner || typeof afterCall !== "function") return;
      try {
        const descriptor = nativeObjectGetOwnPropertyDescriptor(owner, name);
        if (!descriptor || typeof descriptor.value !== "function") return;
        const original = descriptor.value;
        const wrapper = new nativeProxy(original, {
          apply(fn, receiver, args) {
            const result = nativeReflectApply(fn, receiver, args);
            try {
              if (active) afterCall(result, args);
            } catch {
              // Detection hooks are observational and may not change page behavior.
            }
            return result;
          },
        });
        nativeObjectDefineProperty(owner, name, { ...descriptor, value: wrapper });
        const installed = nativeObjectGetOwnPropertyDescriptor(owner, name);
        if (installed && installed.value === wrapper) {
          pageDiscoveryHooks.push({ owner, name, descriptor, wrapper });
        }
      } catch {
        // Non-writable or hardened page APIs simply use the existing sniff paths.
      }
    }

    function scanDecodedPageString(value) {
      if (
        !active ||
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > MAX_PAGE_STRING_SCAN_CHARS ||
        !PAGE_DISCOVERY_HINT.test(value) ||
        pageDiscoveryHookScans >= MAX_PAGE_DISCOVERY_HOOK_SCANS
      ) return;
      pageDiscoveryHookScans += 1;
      scanTextForManifestUrls(value, pageUrlWithoutHash());
    }

    function installPageDiscoveryHooks() {
      if (pageDiscoveryHooks.length > 0) return;
      const pageJson = target.JSON;
      installPageFunctionHook(pageJson, "parse", (value, args) => {
        const source = args && args[0];
        if (
          typeof source !== "string" ||
          source.length > MAX_JSON_BYTES ||
          !PAGE_DISCOVERY_HINT.test(source) ||
          pageDiscoveryHookScans >= MAX_PAGE_DISCOVERY_HOOK_SCANS
        ) return;
        pageDiscoveryHookScans += 1;
        scanTextForManifestUrls(source, pageUrlWithoutHash());
        inspectJson(pageUrlWithoutHash(), value);
      });
      installPageFunctionHook(target, "atob", (value) => scanDecodedPageString(value));
      const decoder = target.TextDecoder;
      if (decoder && decoder.prototype) {
        installPageFunctionHook(decoder.prototype, "decode", (value) => scanDecodedPageString(value));
      }
      const pageString = target.String;
      if (pageString) {
        installPageFunctionHook(pageString, "fromCharCode", (value) => scanDecodedPageString(value));
      }
      const pageArray = target.Array;
      if (pageArray && pageArray.prototype) {
        installPageFunctionHook(pageArray.prototype, "join", (value) => scanDecodedPageString(value));
      }
    }

    function restorePageDiscoveryHooks() {
      for (const patch of pageDiscoveryHooks.splice(0).reverse()) {
        try {
          const current = nativeObjectGetOwnPropertyDescriptor(patch.owner, patch.name);
          if (current && current.value === patch.wrapper) {
            nativeObjectDefineProperty(patch.owner, patch.name, patch.descriptor);
          }
        } catch {
          // Never overwrite a page-owned replacement during cleanup.
        }
      }
    }


    // HLS.js exposes playlist URLs through public loading events. This hook is
    // supplemental: bounded fetch/XHR response inspection remains the fallback
    // for bundled, module-scoped, or otherwise hidden HLS.js.
    const MAX_HLS_EVENT_SUBSCRIPTIONS = 32;
    const hlsConstructorWrappers = new WeakMap();
    const hlsEventSubscriptions = new Set();
    let hlsHookGeneration = 0;
    let restoreHlsJsHook = null;
    let hlsScriptLoadListener = null;
    let hlsScriptLoadDocument = null;

    function hlsLoadingEvents(constructor) {
      try {
        const events = constructor && constructor.Events;
        const manifestLoading = events && events.MANIFEST_LOADING;
        const levelLoading = events && events.LEVEL_LOADING;
        if (
          typeof manifestLoading !== "string" || manifestLoading.length === 0 ||
          typeof levelLoading !== "string" || levelLoading.length === 0
        ) return null;
        const destroying = events.DESTROYING;
        return {
          manifestLoading,
          levelLoading,
          destroying: typeof destroying === "string" && destroying.length > 0
            ? destroying
            : null,
        };
      } catch {
        // Page-owned static properties are untrusted and optional.
        return null;
      }
    }

    function subscribeHlsInstance(instance, constructor, generation) {
      if (
        !active ||
        generation !== hlsHookGeneration ||
        !instance ||
        (typeof instance !== "object" && typeof instance !== "function") ||
        hlsEventSubscriptions.size >= MAX_HLS_EVENT_SUBSCRIPTIONS
      ) return;

      const events = hlsLoadingEvents(constructor);
      if (!events) return;

      let on;
      let off;
      try {
        on = instance.on;
        off = instance.off;
      } catch {
        return;
      }
      if (typeof on !== "function" || typeof off !== "function") return;

      const subscription = {
        listeners: [],
        disposed: false,
        dispose() {
          if (subscription.disposed) return;
          subscription.disposed = true;
          for (const [name, listener] of subscription.listeners) {
            try { nativeReflectApply(off, instance, [name, listener]); } catch {}
          }
          subscription.listeners.length = 0;
          hlsEventSubscriptions.delete(subscription);
        },
      };
      hlsEventSubscriptions.add(subscription);

      const onPlaylistLoading = (_event, data) => {
        if (!active || generation !== hlsHookGeneration) return;
        try {
          const url = data && data.url;
          if (typeof url === "string") {
            postManifestCandidate(url, "hls", target.location && target.location.href);
          }
        } catch {
          // Page-owned event payloads must never affect playback.
        }
      };

      function addListener(name, listener) {
        try {
          nativeReflectApply(on, instance, [name, listener]);
          subscription.listeners.push([name, listener]);
          return true;
        } catch {
          return false;
        }
      }

      if (
        !addListener(events.manifestLoading, onPlaylistLoading) ||
        !addListener(events.levelLoading, onPlaylistLoading)
      ) {
        subscription.dispose();
        return;
      }

      if (events.destroying) {
        addListener(events.destroying, () => subscription.dispose());
      }
    }

    function wrapHlsConstructor(constructor) {
      if (typeof constructor !== "function") return constructor;
      if (hlsConstructorWrappers.has(constructor)) {
        return hlsConstructorWrappers.get(constructor);
      }
      if (!hlsLoadingEvents(constructor)) return constructor;

      let wrapper;
      try {
        wrapper = new nativeProxy(constructor, {
          construct(original, args, newTarget) {
            const instance = nativeReflectConstruct(
              original,
              args,
              newTarget === wrapper ? original : newTarget,
            );
            // Optional instrumentation must never change HLS constructor behavior.
            try {
              subscribeHlsInstance(instance, original, hlsHookGeneration);
            } catch {}
            return instance;
          },
        });
      } catch {
        return constructor;
      }

      hlsConstructorWrappers.set(constructor, wrapper);
      return wrapper;
    }

    function installHlsJsHook() {
      if (restoreHlsJsHook) return;

      let descriptor;
      try {
        descriptor = nativeObjectGetOwnPropertyDescriptor(target, "Hls");
        // Only wrap a real, already-exposed data global. Never create a
        // placeholder Hls global on pages that do not load HLS.js.
        if (
          !descriptor ||
          !descriptor.configurable ||
          !("value" in descriptor) ||
          descriptor.writable !== true
        ) return;
      } catch {
        return;
      }

      let currentConstructor = descriptor.value;
      let exposedConstructor = currentConstructor;
      const getter = () => exposedConstructor;
      const setter = (value) => {
        currentConstructor = value;
        try {
          exposedConstructor = wrapHlsConstructor(value);
        } catch {
          exposedConstructor = value;
        }
      };

      try {
        nativeObjectDefineProperty(target, "Hls", {
          configurable: true,
          enumerable: descriptor.enumerable,
          get: getter,
          set: setter,
        });
        setter(currentConstructor);
      } catch {
        return;
      }

      const restore = () => {
        hlsHookGeneration += 1;
        try {
          for (const subscription of [...hlsEventSubscriptions]) {
            try { subscription.dispose(); } catch {}
          }
        } catch {
          // Set iteration may be affected by page code; never disrupt teardown.
        }

        try {
          const current = nativeObjectGetOwnPropertyDescriptor(target, "Hls");
          // A page may replace the property descriptor after installation.
          // Never overwrite that page-owned replacement during cleanup.
          if (current && current.get === getter && current.set === setter) {
            nativeObjectDefineProperty(target, "Hls", {
              ...descriptor,
              value: currentConstructor,
            });
          }
        } catch {
          // Hook removal is best effort and must not interfere with playback.
        }
        if (restoreHlsJsHook === restore) restoreHlsJsHook = null;
      };

      restoreHlsJsHook = restore;
    }

    function installHlsScriptLoadListener() {
      if (hlsScriptLoadListener) return;
      const listener = (event) => {
        if (!active) return;
        try {
          const targetElement = event && event.target;
          const tagName = targetElement && (targetElement.tagName || targetElement.nodeName);
          if (typeof tagName === "string" && tagName.toUpperCase() === "SCRIPT") {
            installHlsJsHook();
          }
        } catch {
          // Script load observation is optional and page-owned.
        }
      };
      try {
        const document = target.document;
        if (!document ||
            typeof document.addEventListener !== "function" ||
            typeof document.removeEventListener !== "function") return;
        document.addEventListener("load", listener, true);
        hlsScriptLoadDocument = document;
        hlsScriptLoadListener = listener;
      } catch {
        // Response inspection remains available without document load events.
      }
    }

    function removeHlsScriptLoadListener() {
      if (!hlsScriptLoadListener) return;
      try {
        if (hlsScriptLoadDocument) {
          hlsScriptLoadDocument.removeEventListener("load", hlsScriptLoadListener, true);
        }
      } catch {
        // The MAIN-world hook must still restore the Hls global if possible.
      }
      hlsScriptLoadListener = null;
      hlsScriptLoadDocument = null;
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
      if (active) lastVideoActivityAt = Date.now();
    };
    installVideoActivityListeners();
    installHlsJsHook();
    installHlsScriptLoadListener();

    snifferChannel.onControl = (type) => {
      if (type === "disable") {
        active = false;
        clearBinaryInspectionQueue();
        stopInlineScriptObserver();
        removeResourceTimingListener();
        restorePageDiscoveryHooks();
        removeHlsScriptLoadListener();
        if (restoreHlsJsHook) restoreHlsJsHook();
        removeVideoActivityListeners();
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
      installHlsJsHook();
      installHlsScriptLoadListener();
      snifferChannel.onVideoActivity = () => {
      installPageDiscoveryHooks();
      installResourceTimingListener();
      startInlineScriptObserver();
      reportResourceTimingManifestUrls();
        if (active) lastVideoActivityAt = Date.now();
      };
      installVideoActivityListeners();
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

    function hasRecentVideoActivity() {
      return lastVideoActivityAt > 0 &&
        Date.now() - lastVideoActivityAt <= VIDEO_ACTIVITY_WINDOW_MS;
    }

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

    function decodeBase64ManifestPrefix(value) {
      if (!nativeAtob) return null;
      const source = nativeString(value || "").slice(0, MAX_PREFIX_BYTES);
      let encoded = "";
      for (let index = 0; index < source.length; index += 1) {
        const code = source.charCodeAt(index);
        if (code === 9 || code === 10 || code === 13 || code === 32) continue;
        const valid = (code >= 65 && code <= 90) ||
          (code >= 97 && code <= 122) ||
          (code >= 48 && code <= 57) ||
          code === 43 || code === 47 || code === 45 || code === 95 || code === 61;
        if (!valid) return null;
        encoded += source[index];
      }
      if (encoded.length < 8) return null;
      encoded = encoded.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
      if (encoded.length % 4 === 1) encoded = encoded.slice(0, -1);
      if (encoded.length < 8) return null;
      const padded = encoded + "=".repeat((4 - encoded.length % 4) % 4);
      try {
        const binary = nativeAtob(padded);
        const bytes = new nativeUint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        return nativeReflectApply(nativeTextDecode, new nativeTextDecoder("utf-8"), [bytes]);
      } catch {
        return null;
      }
    }

    function multipartParts(value, contentType) {
      const parameters = nativeString(contentType || "").split(";");
      let boundary = null;
      for (const parameter of parameters.slice(1)) {
        const trimmed = parameter.trim();
        if (trimmed.slice(0, 9).toLowerCase() === "boundary=") {
          boundary = trimmed.slice(9).trim();
          if (boundary.startsWith('"') && boundary.endsWith('"')) {
            boundary = boundary.slice(1, -1);
          }
          break;
        }
      }
      if (!boundary || boundary.length > MAX_MULTIPART_BOUNDARY_LENGTH) return [];
      const marker = "--" + boundary;
      const text = nativeString(value || "").slice(0, MAX_PREFIX_BYTES);
      const parts = [];
      let cursor = text.indexOf(marker);
      while (cursor >= 0 && parts.length < MAX_MULTIPART_PARTS) {
        cursor += marker.length;
        if (text.startsWith("--", cursor)) break;
        if (text.startsWith("\r\n", cursor)) cursor += 2;
        else if (text.startsWith("\n", cursor)) cursor += 1;
        let separator = text.indexOf("\r\n\r\n", cursor);
        let separatorLength = 4;
        const lfSeparator = text.indexOf("\n\n", cursor);
        if (separator < 0 || (lfSeparator >= 0 && lfSeparator < separator)) {
          separator = lfSeparator;
          separatorLength = 2;
        }
        if (separator < 0) break;
        const bodyStart = separator + separatorLength;
        const nextBoundary = text.indexOf(marker, bodyStart);
        if (nextBoundary < 0) {
          parts.push(text.slice(bodyStart).replace(/[\r\n]+$/, ""));
          break;
        }
        let bodyEnd = nextBoundary;
        while (bodyEnd > bodyStart &&
            (text[bodyEnd - 1] === "\r" || text[bodyEnd - 1] === "\n")) bodyEnd -= 1;
        parts.push(text.slice(bodyStart, bodyEnd));
        cursor = nextBoundary;
      }
      return parts;
    }

    function inspectText(url, contentType, value, complete = false) {
      const isDisguisedResponse =
        DISGUISE_CONTENT_TYPES.has(normalizedContentType(contentType));
      const findBodyManifestKind = isDisguisedResponse
        ? detectManifestKind
        : findManifestKindInText;
      const kind = findBodyManifestKind(value);
      if (kind) {
        // The verified body signature makes the manifest suffix trustworthy.
        postCandidate(url, kind, true);
        return;
      }
      const decoded = decodeBase64ManifestPrefix(value);
      if (decoded) {
        const decodedKind = findBodyManifestKind(decoded);
        if (decodedKind) {
          postCandidate(url, decodedKind, true);
          return;
        }
      }
      if (normalizedContentType(contentType).startsWith("multipart/")) {
        for (const part of multipartParts(value, contentType)) {
          const partKind = findManifestKindInText(part) ||
            findManifestKindInText(decodeBase64ManifestPrefix(part) || "");
          if (partKind) {
            postCandidate(url, partKind, true);
            return;
          }
        }
      }
      if (!complete || !jsonContentType(contentType)) return;
      for (const candidate of manifestUrlsFromJson(value, url)) {
        postManifestCandidate(candidate.url, candidate.kind, url);
      }
    }

    function inspectJson(url, value) {
      for (const candidate of manifestUrlsFromParsedJson(value, url)) {
        postManifestCandidate(candidate.url, candidate.kind, url);
      }
    }

    function mayContainManifestPrefix(bytes, contentType) {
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
      if (firstByte === 0x23 || firstByte === 0x3c ||
          (jsonContentType(contentType) && (firstByte === 0x7b || firstByte === 0x5b))) return true;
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

      // A strict Base64 alphabet check keeps this cheap and avoids decoding
      // arbitrary binary XHR responses just to test them.
      let base64Characters = 0;
      for (const byte of bytes) {
        if (byte === 9 || byte === 10 || byte === 13 || byte === 32) continue;
        if (
          (byte >= 65 && byte <= 90) ||
          (byte >= 97 && byte <= 122) ||
          (byte >= 48 && byte <= 57) ||
          byte === 43 || byte === 47 || byte === 45 || byte === 95 || byte === 61
        ) {
          base64Characters += 1;
          continue;
        }
        return false;
      }
      return base64Characters >= 16;
    }

    async function readPrefix(response, limit = MAX_PREFIX_BYTES, responseIsClone = false) {
      let reader;
      let timeout;
      try {
        const clone = responseIsClone ? response : response.clone();
        if (!clone.body || typeof clone.body.getReader !== "function") {
          return { text: "", complete: false };
        }
        reader = clone.body.getReader();
        activeReaders.add(reader);
        let prefix = new nativeUint8Array(nativeMathMin(limit, MAX_PREFIX_BYTES));
        let length = 0;
        let complete = false;
        let overflowed = false;
        let timedOut = false;
        timeout = nativeSetTimeout(() => {
          timedOut = true;
          if (reader) {
            const cancelled = reader.cancel();
            if (cancelled && typeof cancelled.catch === "function") cancelled.catch(() => {});
          }
        }, RESPONSE_READ_TIMEOUT_MS);

        while (length < limit) {
          const result = await reader.read();
          if (!result || result.done) {
            complete = !timedOut;
            break;
          }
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
          if (count < result.value.byteLength) overflowed = true;
          if (count === 0) break;
        }

        // A full JSON buffer may still contain a complete document. Probe
        // once for EOF so exactly-at-limit bodies are parsed, while any
        // additional byte or a timeout keeps the prefix incomplete.
        if (limit === MAX_JSON_BYTES && length === limit && !complete && !overflowed) {
          const result = await reader.read();
          complete = Boolean(result && result.done && !timedOut);
        }
        return {
          text: nativeReflectApply(nativeTextDecode, new nativeTextDecoder("utf-8"),
            [prefix.subarray(0, length)]),
          complete,
        };
      } catch {
        return { text: "", complete: false };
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
            const isJsonResponse = inspectionClass === "json";
            const isBinaryResponse = inspectionClass === "binary";
            const isDisguisedResponse = DISGUISE_CONTENT_TYPES.has(normalizedContentType(contentType));

            if (isBinaryResponse) {
              if (pendingBinaryInspections.length >= MAX_PENDING_BINARY_INSPECTIONS) return;
              let responseClone;
              try {
                // Clone while the page's response is still available; queue only
                // the bounded clone so playback can consume the original normally.
                responseClone = response.clone();
              } catch {
                return;
              }
              scheduleBinaryInspection(() =>
                readPrefix(responseClone, MAX_PREFIX_BYTES, true)
                  .then(({ text, complete }) => inspectText(url, contentType, text, complete))
              );
              return;
            }

            const activeReads = isJsonResponse ? activeJsonBodyReads
              : isDisguisedResponse ? activeDisguisedBodyReads : activeManifestBodyReads;
            if (activeReads >= MAX_CONCURRENT_BODY_READS) return;
            if (isJsonResponse) activeJsonBodyReads += 1;
            else if (isDisguisedResponse) activeDisguisedBodyReads += 1;
            else activeManifestBodyReads += 1;
            readPrefix(response, isJsonResponse ? MAX_JSON_BYTES : MAX_PREFIX_BYTES)
              .then(({ text, complete }) => inspectText(url, contentType, text, complete))
              .catch(() => {})
              .finally(() => {
                if (isJsonResponse) activeJsonBodyReads -= 1;
                else if (isDisguisedResponse) activeDisguisedBodyReads -= 1;
                else activeManifestBodyReads -= 1;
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
                   this.responseType !== "blob" &&
                   this.responseType !== "json")
                ) return;
                // Content-Length is not exposed to cross-origin XHR unless the
                // server opts in. ProgressEvent.loaded is available regardless
                // of CORS header exposure and must be checked before responseText
                // materializes the complete response body.
                if (
                  nativeNumberIsFinite(event && event.loaded) &&
                  event.loaded > MAX_XHR_INSPECTION_BYTES
                ) return;
                const contentType = this.getResponseHeader("content-type") || "";
                if (declaredLengthExceedsLimit(this.getResponseHeader("content-length"))) return;
                const url = normalizeObservedResponseUrl(this.responseURL || currentUrl);
                if (!url) return;
                const inspectionClass = responseInspectionClass(
                  contentType, url, hasRecentVideoActivity(), target,
                );
                if (!inspectionClass) return;
                const isBinaryResponse = inspectionClass === "binary";
                if (this.responseType === "json") {
                  const responseJson = this.response;
                  if (isBinaryResponse) {
                    scheduleBinaryInspection(() => inspectJson(url, responseJson));
                  } else {
                    inspectJson(url, responseJson);
                  }
                  return;
                }
                const limit = inspectionClass === "json" ? MAX_JSON_BYTES : MAX_PREFIX_BYTES;
                if (this.responseType === "blob") {
                  const blob = this.response;
                  const blobSize = blob && blob.size;
                  const isDisguisedResponse = DISGUISE_CONTENT_TYPES.has(
                    normalizedContentType(contentType),
                  );
                  const activeBlobReads = isDisguisedResponse
                    ? activeXhrDisguisedBlobReads
                    : activeXhrBlobReads;
                  if (
                    !nativeNumberIsFinite(blobSize) ||
                    blobSize < 0 ||
                    blobSize > MAX_XHR_INSPECTION_BYTES ||
                    (!isBinaryResponse && activeBlobReads >= MAX_CONCURRENT_BODY_READS)
                  ) return;
                  let prefixBlob;
                  try {
                    prefixBlob = blob.slice(0, limit);
                    if (!prefixBlob || typeof prefixBlob.text !== "function") return;
                  } catch {
                    return;
                  }
                  const inspectBlob = () => {
                    if (isDisguisedResponse) activeXhrDisguisedBlobReads += 1;
                    else activeXhrBlobReads += 1;
                    let textPromise;
                    try {
                      textPromise = Promise.resolve(prefixBlob.text());
                    } catch (error) {
                      if (isDisguisedResponse) activeXhrDisguisedBlobReads -= 1;
                      else activeXhrBlobReads -= 1;
                      return Promise.reject(error);
                    }
                    return textPromise
                      .then((text) => {
                        if (typeof text === "string") {
                          inspectText(url, contentType, text, blobSize <= limit);
                        }
                      })
                      .finally(() => {
                        if (isDisguisedResponse) activeXhrDisguisedBlobReads -= 1;
                        else activeXhrBlobReads -= 1;
                      });
                  };
                  if (isBinaryResponse) scheduleBinaryInspection(inspectBlob);
                  else inspectBlob().catch(() => {});
                  return;
                }
                let responseText;
                let complete;
                if (this.responseType === "arraybuffer") {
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
                    nativeMathMin(byteLength, limit),
                  );
                  const prefixContentType = isBinaryResponse ? "application/json" : contentType;
                  if (!mayContainManifestPrefix(prefixBytes, prefixContentType)) return;
                  responseText = nativeReflectApply(
                    nativeTextDecode,
                    new nativeTextDecoder(),
                    [prefixBytes],
                  );
                  complete = byteLength <= limit;
                } else {
                  responseText = this.responseText;
                  if (typeof responseText !== "string") return;
                  complete = responseText.length <= limit;
                  responseText = responseText.slice(0, limit);
                }
                if (isBinaryResponse) {
                  const text = responseText;
                  const isComplete = complete;
                  scheduleBinaryInspection(() => inspectText(url, contentType, text, isComplete));
                } else {
                  inspectText(url, contentType, responseText, complete);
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
    installPageDiscoveryHooks();
    installResourceTimingListener();
    startInlineScriptObserver();
    reportResourceTimingManifestUrls();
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
    const nativeReflectConstruct = Reflect.construct;
    const nativeObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
    const nativeObjectDefineProperty = Object.defineProperty;
    const nativeFetch = target.fetch;
    function isMediaStreamVideo(video) {
      try {
        const source = video && video.srcObject;
        const getVideoTracks = source && source.getVideoTracks;
        if (typeof getVideoTracks !== "function") return false;
        const tracks = nativeReflectApply(getVideoTracks, source, []);
        if (!tracks || typeof tracks.length !== "number" || tracks.length > 64) return false;
        for (let index = 0; index < tracks.length; index += 1) {
          const track = tracks[index];
          if (track && track.kind === "video") return true;
        }
      } catch {
        // Page-owned MediaStream wrappers are optional metadata.
      }
      return false;
    }
    function isMediaSourceVideo(video) {
      try {
        return isMediaSourceObject(video && video.srcObject);
      } catch {
        return false;
      }
    }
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
    const MAX_MEDIA_SOURCE_URLS = 50;
    const mediaSourceObjectUrls = new Set();
    const mediaSourceUrlConstructor = target.URL || nativeUrl;
    const nativeCreateObjectURL =
      mediaSourceUrlConstructor && mediaSourceUrlConstructor.createObjectURL;
    let wrappedCreateObjectURL = null;

    function isMediaSourceObject(value) {
      try {
        // Use the MediaSource API shape instead of instanceof so objects
        // created in another frame/realm are recognized as well.
        return Boolean(
          value &&
          typeof value.addSourceBuffer === "function" &&
          typeof value.endOfStream === "function"
        );
      } catch {
        return false;
      }
    }

    function installMediaSourceUrlHook() {
      if (
        wrappedCreateObjectURL ||
        typeof nativeCreateObjectURL !== "function" ||
        mediaSourceUrlConstructor.createObjectURL !== nativeCreateObjectURL
      ) return;
      try {
        const wrapper = function (object, ...args) {
          const url = nativeReflectApply(nativeCreateObjectURL, this, [object, ...args]);
          if (
            active &&
            isMediaSourceObject(object) &&
            typeof url === "string" &&
            url.startsWith("blob:") &&
            fitsReportUrl(url)
          ) {
            mediaSourceObjectUrls.add(url);
            while (mediaSourceObjectUrls.size > MAX_MEDIA_SOURCE_URLS) {
              mediaSourceObjectUrls.delete(mediaSourceObjectUrls.values().next().value);
            }
            scheduleReport();
          }
          return url;
        };
        mediaSourceUrlConstructor.createObjectURL = wrapper;
        if (mediaSourceUrlConstructor.createObjectURL === wrapper) {
          wrappedCreateObjectURL = wrapper;
        }
      } catch {
        // MediaSource identity is supplemental; do not break object URL creation.
      }
    }

    function restoreMediaSourceUrlHook() {
      if (
        wrappedCreateObjectURL &&
        mediaSourceUrlConstructor.createObjectURL === wrappedCreateObjectURL
      ) {
        try {
          mediaSourceUrlConstructor.createObjectURL = nativeCreateObjectURL;
        } catch {
          // Do not overwrite a page-owned replacement.
        }
      }
      wrappedCreateObjectURL = null;
    }

    const MAX_WEBCODECS_CANVASES = 20;
    const MIN_WEBCODECS_CANVAS_SIZE = 120;
    const WEBCODECS_DRAW_WINDOW_MS = 2500;
    const WEBCODECS_CANVAS_IDLE_MS = 3000;
    const webCodecsFrames = new WeakSet();
    const webCodecsCanvasFramesDrawn = new WeakMap();
    const webCodecsCanvases = new Map();
    const canvasMethodPatches = [];
    const nativeVideoDecoderDescriptor =
      nativeObjectGetOwnPropertyDescriptor(target, "VideoDecoder");
    const nativeVideoDecoder = target.VideoDecoder;
    const nativeVideoFrame = target.VideoFrame;
    let wrappedVideoDecoder = null;
    let webCodecsDecoderSeen = false;
    let webCodecsExpiryTimer = null;
    let webCodecsCanvasMethodsInstalled = false;

    function recordWebCodecsCanvasDraw(canvas, frame) {
      try {
        // Reject normal canvas activity before reading any canvas properties.
        if (!canvas || !frame || !webCodecsFrames.has(frame)) return;
        if (
          canvas.isConnected !== true ||
          !Number.isFinite(canvas.width) ||
          !Number.isFinite(canvas.height) ||
          canvas.width < MIN_WEBCODECS_CANVAS_SIZE ||
          canvas.height < MIN_WEBCODECS_CANVAS_SIZE ||
          !Number.isFinite(frame.codedWidth) ||
          !Number.isFinite(frame.codedHeight) ||
          frame.codedWidth < MIN_WEBCODECS_CANVAS_SIZE ||
          frame.codedHeight < MIN_WEBCODECS_CANVAS_SIZE
        ) return;
        if (typeof canvas.getBoundingClientRect === "function") {
          const rect = canvas.getBoundingClientRect();
          if (
            !rect ||
            rect.width < MIN_WEBCODECS_CANVAS_SIZE ||
            rect.height < MIN_WEBCODECS_CANVAS_SIZE
          ) return;
        }

        const now = Date.now();
        let record = webCodecsCanvases.get(canvas);
        if (!record || now - record.lastDrawAt > WEBCODECS_DRAW_WINDOW_MS) {
          if (!record && webCodecsCanvases.size >= MAX_WEBCODECS_CANVASES) {
            webCodecsCanvases.delete(webCodecsCanvases.keys().next().value);
          }
          let elementId = record && record.elementId;
          if (!Number.isSafeInteger(elementId)) {
            if (nextId > CLOSED_SHADOW_ID_MAX) return;
            elementId = nextId++;
          }
          record = {
            elementId,
            drawCount: 0,
            lastDrawAt: now,
            loadStartedAt: now,
            height: Math.floor(canvas.height),
          };
        }
        let framesDrawn = webCodecsCanvasFramesDrawn.get(canvas);
        if (!framesDrawn) {
          framesDrawn = new WeakSet();
          webCodecsCanvasFramesDrawn.set(canvas, framesDrawn);
        }
        if (framesDrawn.has(frame)) return;
        framesDrawn.add(frame);
        record.drawCount = Math.min(record.drawCount + 1, 3);
        record.lastDrawAt = now;
        record.height = Math.floor(canvas.height);
        webCodecsCanvases.delete(canvas);
        webCodecsCanvases.set(canvas, record);
        if (record.drawCount >= 3) scheduleReport();
        scheduleWebCodecsCanvasExpiry();
      } catch {
        // Drawing diagnostics are optional and must not break rendering.
      }
    }

    function scheduleWebCodecsCanvasExpiry() {
      if (!active || webCodecsExpiryTimer !== null || webCodecsCanvases.size === 0) return;
      webCodecsExpiryTimer = nativeReflectApply(nativeSetTimeout, target, [() => {
        webCodecsExpiryTimer = null;
        if (!active) return;
        const now = Date.now();
        for (const [canvas, record] of webCodecsCanvases) {
          if (
            canvas.isConnected !== true ||
            now - record.lastDrawAt > WEBCODECS_CANVAS_IDLE_MS
          ) webCodecsCanvases.delete(canvas);
        }
        scheduleReport();
        if (webCodecsCanvases.size > 0) scheduleWebCodecsCanvasExpiry();
      }, WEBCODECS_CANVAS_IDLE_MS + 50]);
    }

    function installVideoDecoderHook() {
      if (
        wrappedVideoDecoder ||
        typeof nativeVideoDecoder !== "function" ||
        target.VideoDecoder !== nativeVideoDecoder
      ) return;
      try {
        let wrapper;
        wrapper = new Proxy(nativeVideoDecoder, {
          construct(constructor, args, newTarget) {
            let forwardedArgs = args;
            let wrapsOutput = false;
            try {
              const init = args[0];
              const output = init && nativeReflectGet(init, "output", init);
              if (typeof output === "function") {
                const wrappedOutput = function (frame, ...callbackArgs) {
                  try {
                    if (
                      typeof nativeVideoFrame === "function" &&
                      frame instanceof nativeVideoFrame
                    ) webCodecsFrames.add(frame);
                  } catch {
                    // Cross-realm and page-controlled frame values are ignored.
                  }
                  return nativeReflectApply(output, this, [frame, ...callbackArgs]);
                };
                const wrappedInit = {
                  output: wrappedOutput,
                  error: nativeReflectGet(init, "error", init),
                };
                forwardedArgs = args.slice();
                forwardedArgs[0] = wrappedInit;
                wrapsOutput = true;
              }
            } catch {
              // A page-owned init dictionary must not prevent native creation.
            }
            const instance = nativeReflectConstruct(
              constructor,
              forwardedArgs,
              newTarget === wrapper ? constructor : newTarget,
            );
            if (wrapsOutput) {
              webCodecsDecoderSeen = true;
              installCanvasMethodHooks();
            }
            return instance;
          },
          get(constructor, property) {
            const value = nativeReflectGet(constructor, property, constructor);
            return property === "isConfigSupported" && typeof value === "function"
              ? value.bind(constructor)
              : value;
          },
        });
        target.VideoDecoder = wrapper;
        if (target.VideoDecoder === wrapper) wrappedVideoDecoder = wrapper;
      } catch {
        // Native WebCodecs playback continues if the global cannot be wrapped.
      }
    }

    function installCanvasMethodHook(constructor, methodName, sourceIndex) {
      const prototype = constructor && constructor.prototype;
      if (!prototype) return;
      let descriptor;
      try {
        descriptor = nativeObjectGetOwnPropertyDescriptor(prototype, methodName);
      } catch {
        return;
      }
      if (!descriptor || typeof descriptor.value !== "function") return;
      const nativeMethod = descriptor.value;
      try {
        const wrapper = new Proxy(nativeMethod, {
          apply(method, thisArg, args) {
            const result = nativeReflectApply(method, thisArg, args);
            try {
              const source = args[sourceIndex < 0 ? args.length + sourceIndex : sourceIndex];
              if (source && webCodecsFrames.has(source)) {
                recordWebCodecsCanvasDraw(thisArg && thisArg.canvas, source);
              }
            } catch {
              // Page-owned rendering contexts are optional diagnostics.
            }
            return result;
          },
        });
        nativeObjectDefineProperty(prototype, methodName, { ...descriptor, value: wrapper });
        if (prototype[methodName] === wrapper) {
          canvasMethodPatches.push({ prototype, methodName, descriptor, wrapper });
        }
      } catch {
        // Some native rendering methods are non-configurable in hardened realms.
      }
    }

    function installCanvasMethodHooks() {
      if (webCodecsCanvasMethodsInstalled) return;
      webCodecsCanvasMethodsInstalled = true;
      installCanvasMethodHook(target.CanvasRenderingContext2D, "drawImage", 0);
      for (const constructor of [
        target.WebGLRenderingContext,
        target.WebGL2RenderingContext,
      ]) {
        installCanvasMethodHook(constructor, "texImage2D", -1);
        installCanvasMethodHook(constructor, "texSubImage2D", -1);
      }
    }

    function installWebCodecsCanvasHooks() {
      installVideoDecoderHook();
      if (webCodecsDecoderSeen) installCanvasMethodHooks();
    }

    function restoreWebCodecsCanvasHooks() {
      if (wrappedVideoDecoder && target.VideoDecoder === wrappedVideoDecoder) {
        try {
          if (nativeVideoDecoderDescriptor) {
            nativeObjectDefineProperty(target, "VideoDecoder", nativeVideoDecoderDescriptor);
          } else {
            delete target.VideoDecoder;
          }
        } catch {
          // Do not overwrite a page-owned replacement.
        }
      }
      wrappedVideoDecoder = null;
      for (const patch of canvasMethodPatches.splice(0)) {
        try {
          if (patch.prototype[patch.methodName] === patch.wrapper) {
            nativeObjectDefineProperty(patch.prototype, patch.methodName, patch.descriptor);
          }
        } catch {
          // Do not overwrite a page-owned replacement.
        }
      }
      webCodecsCanvasMethodsInstalled = false;
    }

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
      if (isMediaStreamVideo(video)) return { src: null, blobUrl: null, mediaStream: true };
      if (isMediaSourceVideo(video)) return { src: null, blobUrl: null, mediaSource: true };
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
      const mediaSource = Boolean(blobUrl && mediaSourceObjectUrls.has(blobUrl));
      return { src, blobUrl, mediaStream: false, mediaSource };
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

          const { src, blobUrl, mediaStream, mediaSource } = sourceFor(video);
          if (!src && !blobUrl && !mediaStream && !mediaSource) continue;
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
          if (mediaStream) entry.mediaStream = true;
          if (mediaSource) entry.mediaSource = true;
          if (blobUrl) entry.blobUrl = blobUrl;
          if (Number.isFinite(video.videoHeight) && video.videoHeight > 0) {
            entry.height = video.videoHeight;
          }
          const title = titleFor(video);
          if (title) entry.title = title;
          videos.push(entry);
        }
      }

      for (const [canvas, record] of webCodecsCanvases) {
        if (
          canvas.isConnected !== true ||
          Date.now() - record.lastDrawAt > WEBCODECS_CANVAS_IDLE_MS
        ) {
          webCodecsCanvases.delete(canvas);
          continue;
        }
        if (record.drawCount < 3) continue;
        if (videos.length >= CLOSED_SHADOW_MAX_VIDEOS) break;
        videos.push({
          src: null,
          blob: false,
          webCodecsCanvas: true,
          elementId: record.elementId,
          loadStartedAt: record.loadStartedAt,
          height: record.height,
        });
      }

      const currentSources = new nativeSet(
        videos.map((video) => {
          const source = video.src || video.blobUrl;
          if (typeof source === "string" && source.length > 0) return source;
          if (!Number.isSafeInteger(video.elementId)) return null;
          if (video.mediaStream === true) return `media-stream:${video.elementId}`;
          if (video.mediaSource === true) return `media-source:${video.elementId}`;
          if (video.webCodecsCanvas === true) return `webcodecs-canvas:${video.elementId}`;
          return null;
        }).filter((source) => typeof source === "string" && source.length > 0),
      );
      if (pendingLifecycle === null) {
        const removedSources = [...lastReportedSources]
          .filter((source) => !currentSources.has(source));
        if (removedSources.length > 0) {
          const soleRemovedSource = removedSources.length === 1 ? removedSources[0] : null;
          const lifecycleSource = soleRemovedSource &&
            !soleRemovedSource.startsWith("media-stream:") &&
            !soleRemovedSource.startsWith("media-source:") &&
            !soleRemovedSource.startsWith("webcodecs-canvas:")
            ? soleRemovedSource
            : null;
          noteLifecycle("reset", lifecycleSource, Date.now());
        }
      }

      if (!closedShadowPort) return;
      const mediaSourceUrls = [...mediaSourceObjectUrls];
      const snapshot = nativeJsonStringify([videos, mediaSourceUrls]);
      if (!force && snapshot === lastSnapshot && pendingLifecycle === null) return;
      const message = {
        channel: CHANNEL,
        type: "closed-shadow-videos",
        videos,
        mediaSourceUrls,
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
      restoreMediaSourceUrlHook();
      restoreWebCodecsCanvasHooks();
      if (webCodecsExpiryTimer !== null) {
        nativeReflectApply(nativeClearTimeout, target, [webCodecsExpiryTimer]);
      }
      webCodecsExpiryTimer = null;
      webCodecsCanvases.clear();
    }

    function start() {
      setClosedShadowReady(true);
      installHook();
      installMediaSourceUrlHook();
      installWebCodecsCanvasHooks();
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
