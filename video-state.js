// Grab browser extension: per-tab video state and its persistence.
// Loaded by background.js (Chrome importScripts) or listed before it
// in manifest.firefox.json; all files share one global scope.

// Per-tab detections. DOM reports and network observations are retained per
// frame: a manifest fetched by an iframe must not be paired with another frame.
const MAX_VIDEO_FRAMES = 32;
const MAX_VIDEO_TITLE_LENGTH = 512;
const MAX_MANIFESTS_PER_FRAME = 20;
const MAX_MEDIA_SNIFFS_PER_FRAME = 8;
const MAX_SNIFFS_PER_FRAME = MAX_MANIFESTS_PER_FRAME + MAX_MEDIA_SNIFFS_PER_FRAME;
const MAX_VIDEO_KIND_ENTRIES = 200;
// Caption sniffing is detection/storage only: bounded so a page cannot fill
// session storage with subtitle tracks from many frames. The per-frame
// budget must fit a full multi-language player tracklist (~30 tracks):
// a smaller cap drops most languages before Grab's preference ordering
// ever sees them (English sits 7th in a typical JW list).
const MAX_CAPTIONS_PER_FRAME = 32;
const MAX_CAPTIONS_PER_TAB = 64;
const MAX_CAPTION_CONTENT_TYPE_LENGTH = 64;
const MAX_CAPTION_LANGUAGE_LENGTH = 16;
const ADAPTIVE_QUERY_VARIANT_WINDOW_MS = 30_000;
const ADAPTIVE_QUERY_VARIANT_LIMIT = 3;
const ADAPTIVE_QUERY_PARAMETER_LIMIT = 16;
const ADAPTIVE_QUERY_SEMANTIC_PARAMETERS = new Set([
  "res", "quality", "bitrate", "lang", "audio", "track", "variant",
]);
const MIN_WHOLE_VIDEO_MEDIA_BYTES = 1024 * 1024;
const RETIRED_FRAME_TTL_MS = 5 * 60 * 1000;
const videoFinds = new Map();
const frameActivityByFinds = new WeakMap();
const VIDEO_LIFECYCLE_VALUES = Object.freeze(["pause", "ended", "reset"]);

function normalizeVideoLifecycle(value) {
  return VIDEO_LIFECYCLE_VALUES.includes(value) ? value : null;
}

// Shared stream classification, URL identity and adaptive-query bookkeeping.
/// Bound menu creation and per-tab DOM snapshots while retaining many videos.
const MAX_VIDEO_ITEMS = 50;
const MAX_VIDEO_ELEMENT_ID = 1_000_000_000;
const MAX_VIDEO_HEIGHT = 8640;

/// Normalize page-reported intrinsic height before it enters worker state.
function normalizedVideoHeight(height) {
  if (!Number.isFinite(height) || height <= 0 || height > MAX_VIDEO_HEIGHT) return 0;
  return Math.floor(height);
}

function isHlsPlaylistUrl(value, parsedUrl = null) {
  try {
    const url = parsedUrl instanceof URL ? parsedUrl : new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") &&
      /\.(?:m3u8|m3u)$/i.test(url.pathname);
  } catch {
    return false;
  }
}

const VIDEO_MANIFEST_ATTRIBUTION_TIE_MS = 250;

const VIDEO_MANIFEST_POST_LOAD_WINDOW_MS = 5_000;

const VIDEO_MANIFEST_ATTRIBUTION_WINDOW_MS = 30_000;

const AUTH_QUERY_PARAMETER_NAME =
  /^(?:access[-_]?token|api[-_]?token|auth|auth[-_]?key|auth[-_]?token|authorization|bearer|_hls_msn|_hls_part|exp|expires|expiry|hdnea|hdnts|hmac|jwt|policy|session[-_]?token|sig|signature|token|x-amz-(?:credential|date|expires|security-token|signature)|x-goog-(?:algorithm|credential|date|expires|signature))$/i;

function isAudioOnlyPlaylistUrl(url, contentType = "") {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const segments = pathname.split("/").filter(Boolean);
    const filename = segments.pop() || "";
    const basename = filename.replace(/\.(?:m3u8|m3u|mpd)$/i, "");
    const contentTypeIsAudioPlaylist =
      contentType === "audio/x-mpegurl" || contentType === "audio/mpegurl";
    return (
      segments.some((part) => /^(?:audioonly|audio[-_]only|audio[-_]track)$/.test(part)) ||
      (segments.includes("audio") && contentTypeIsAudioPlaylist) ||
      /^(?:audio|audioonly|audio[-_]only|audio[-_]playlist|audioplaylist)(?:[._-].*)?$/.test(basename)
    );
  } catch {
    return false;
  }
}

/// A deliberately narrow candidate gate for HLS playlists exposed as plain text.
/// The app must still fetch the response and verify its #EXTM3U signature.
function isTextHlsManifestCandidate(url) {
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password
    ) return false;
    const basename = parsed.pathname.split("/").filter(Boolean).pop() || "";
    return /^(?:master|playlist|manifest)\.txt$/i.test(basename);
  } catch {
    return false;
  }
}

/// Smallest body a playlist can have: `#EXTM3U` plus at least one tag. Real
/// masters and media playlists are hundreds of bytes; endpoints that only
/// advertise a manifest MIME type over a tiny JSON status body declare far
/// less. The body is never fetched on the sniff path, so the declared
/// Content-Length is the only signal available here.
const MIN_MANIFEST_BODY_BYTES = 32;

/// True when the response already declares a body too small to be a playlist.
/// An absent or unparsable length stays a manifest: the sniff path is
/// conservative and the app verifies `#EXTM3U` before downloading.
function manifestBodyTooSmall(responseDetails) {
  if (!responseDetails) return false;
  const raw = sniffedHeader(responseDetails.responseHeaders, "content-length");
  if (!/^\d+$/.test(raw)) return false;
  return Number(raw) < MIN_MANIFEST_BODY_BYTES;
}

const MANIFEST_MIME_TYPES = new Set([
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "application/mpegurl",
  "audio/x-mpegurl",
  "audio/mpegurl",
  "video/mpegurl",
  "video/x-mpegurl",
  "application/dash+xml",
  "video/vnd.mpeg.dash.mpd",
]);

const GENERIC_RESPONSE_MIME_TYPES = new Set([
  "",
  "text/plain",
  "text/xml",
  "application/xml",
  "application/octet-stream",
  "application/x-octet-stream",
  "binary/octet-stream",
]);

const NON_MANIFEST_RESOURCE_PATH = /\.(?:aac|apng|ass|avi|avif|bmp|cjs|css|dfxp|f4v|flac|flv|gif|heic|heif|ico|jpe?g|js|json5?|jsonl|m2ts|m4a|m4s|m4v|mkv|mjs|mov|mp2t|mp3|mp4|mpg|mpeg|ogg|ogv|png|scc|scss|smi|srt|ssa|sub|svg|ts|ttml|tif|tiff|ttxt|vtt|wav|webm|webp|wmv|asf|3gp)$/i;

const PROGRESSIVE_VIDEO_MIME_TYPES = new Set([
  "video/x-flv",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "video/x-matroska",
  "video/mpeg",
  "video/x-msvideo",
  "video/x-ms-wmv",
  "video/3gpp",
]);

/// Extensionless progressive resources are accepted only when the response
/// proves it is a complete, sufficiently large video object. Fragment-like
/// endpoint names stay excluded even when a CDN labels them video/mp4.
function isExtensionlessMediaSegmentUrl(url) {
  try {
    const basename = new URL(url).pathname.split("/").filter(Boolean).pop() || "";
    return /^(?:seg(?:ment)?|chunk(?!list)|frag(?:ment)?|init(?:ialization)?|part)(?:[._-]?\d+)?$/i.test(basename);
  } catch {
    return true;
  }
}

/// Whether a URL path names a storyboard/thumbnail caption track. Matches
/// whole filename tokens (thumbs.vtt, sprite-en.vtt), so dialogue files
/// merely containing those letters (thumbelina.en.vtt) stay captions.
function isStoryboardCaptionPath(path) {
  // Filename segment only: a dialogue track under a thumbnail-named
  // directory (/assets/thumbs/en.vtt) is still a caption.
  const base = String(path || "").toLowerCase().split("/").pop() || "";
  return /(?:^|[^a-z])(?:thumbs?|storyboard|sprite)(?:[^a-z]|$)/.test(base);
}

/// Only extension-shaped query values are strong enough to classify an
/// otherwise opaque URL. Generic labels such as type=hls/dash often describe
/// an API operation or payload rather than the response resource itself.
function hasExplicitManifestFormatHint(url) {
  try {
    const parsed = new URL(url);
    for (const [rawKey, rawValue] of parsed.searchParams) {
      const key = rawKey.toLowerCase();
      if (!["format", "ext", "manifest"].includes(key)) continue;
      const value = rawValue.trim().toLowerCase();
      if (value === "m3u8" || value === "m3u" || value === "mpd") return true;
    }
  } catch {
    // Invalid URLs are rejected by the caller.
  }
  return false;
}

/// Classify a sniffed response URL: "manifest" for HLS/DASH playlists,
/// "media" for direct video files, "caption" for .vtt/.srt subtitle responses,
/// null for everything else (segments, audio, images, pages). Manifests win on
/// content type alone because some are served extensionless; extensionless
/// media is NOT guessed because DASH segments look exactly like that.
function classifyStream(url, contentType, responseDetails = null) {
  const u = String(url || "").toLowerCase();
  if (!/^https?:\/\//i.test(u)) return null;
  const ct = String(contentType || "").toLowerCase().split(";")[0].trim();
  // Match the extension on the path only: "?file=a.mp4" is not a media file.
  let path;
  try {
    path = new URL(u).pathname;
  } catch {
    return null;
  }
  // Some HLS servers use audio/x-mpegurl for audio-only playlists. Reject
  // explicit audio responses and audio-named playlists before extension
  // detection, including playlists served with application/* MIME types.
  if (
    isAudioOnlyPlaylistUrl(url, ct) ||
    (/^audio\//.test(ct) && ct !== "audio/x-mpegurl" && ct !== "audio/mpegurl")
  ) return null;
  const bodyTooSmall = manifestBodyTooSmall(responseDetails);
  if (/\.(m3u8|m3u|mpd)$/.test(path)) return bodyTooSmall ? null : "manifest";
  // text/plain is not generally evidence of media. Only the named HLS
  // endpoints are surfaced, and the body is deliberately not fetched here.
  if (ct === "text/plain" && isTextHlsManifestCandidate(url)) {
    return bodyTooSmall ? null : "manifest";
  }
  if (MANIFEST_MIME_TYPES.has(ct)) return bodyTooSmall ? null : "manifest";
  if (/\.(mp4|m4v|webm|ogv|mov|mkv|flv|f4v|avi|wmv|asf|mpg|mpeg|3gp)$/.test(path)) return "media";
  // MIME alone is insufficient: DASH/fMP4 fragments often use video/mp4.
  // Require a proven full-object response before treating an opaque URL as
  // a progressive video candidate.
  if (
    PROGRESSIVE_VIDEO_MIME_TYPES.has(ct) &&
    responseDetails &&
    wholeVideoMediaSize(responseDetails) !== null
  ) return "media";
  // Captions are fetched as separate .vtt/.srt responses. text/plain alone is
  // never enough: ordinary text files must stay unclassified. Storyboard /
  // thumbnail tracks (sprite image cues, e.g. thumbs.vtt) are preview
  // metadata, not dialogue captions: never hand them to Grab as captions.
  if (isStoryboardCaptionPath(path)) return null;
  if (/\.(vtt|srt)$/.test(path)) return "caption";
  if (ct === "text/vtt" || ct === "text/webvtt" || ct === "application/x-subrip") {
    return "caption";
  }
  // Query hints are only trusted for generic response types and opaque
  // resource paths. They must not reclassify known segments, files or tracks.
  if (
    GENERIC_RESPONSE_MIME_TYPES.has(ct) &&
    !isExtensionlessMediaSegmentUrl(url) &&
    !NON_MANIFEST_RESOURCE_PATH.test(path) &&
    hasExplicitManifestFormatHint(url)
  ) return "manifest";
  return null;
}

function manifestKind(url) {
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  if (/\.(m3u8|m3u)$/i.test(path)) return "hls";
  if (/\.mpd$/i.test(path)) return "dash";
  return null;
}

function isManifestKind(kind) {
  return kind === "hls" || kind === "dash" || kind === "manifest";
}

/// Protocol evidence retained from a successful manifest response. URL
/// suffixes take precedence; MIME-only evidence is kept as a typed kind so
/// the paired app handoff can request the matching native parser.
function manifestProtocolHint(url, contentType) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const fromUrl = manifestKind(parsed.toString());
  if (fromUrl) return fromUrl;

  // Match the same explicit URL hints accepted by the app before relying on
  // response MIME. This avoids a MIME header contradicting a durable format
  // query (for example, ?format=m3u8 paired with a generic CDN response type).
  for (const [rawKey, rawValue] of parsed.searchParams) {
    const key = rawKey.toLowerCase();
    if (!["format", "type", "ext", "manifest"].includes(key)) continue;
    const value = rawValue.toLowerCase();
    if (
      value === "m3u8" ||
      value === "hls" ||
      value === "application/vnd.apple.mpegurl" ||
      value === "application/x-mpegurl"
    ) return "hls";
    if (value === "mpd" || value === "dash" || value === "application/dash+xml") {
      return "dash";
    }
  }

  const contentTypeValue = String(contentType || "")
    .toLowerCase()
    .split(";")[0]
    .trim();
  if (
    contentTypeValue === "application/dash+xml" ||
    contentTypeValue === "video/vnd.mpeg.dash.mpd"
  ) return "dash";
  if (
    contentTypeValue === "application/vnd.apple.mpegurl" ||
    contentTypeValue === "application/x-mpegurl" ||
    contentTypeValue === "application/mpegurl" ||
    contentTypeValue === "audio/x-mpegurl" ||
    contentTypeValue === "audio/mpegurl" ||
    contentTypeValue === "video/mpegurl" ||
    contentTypeValue === "video/x-mpegurl"
  ) return "hls";
  if (contentTypeValue === "text/plain" && isTextHlsManifestCandidate(url)) return "hls";
  return null;
}

function sniffedUrlsForFrame(finds, frameId) {
  return finds.sniffedByFrame instanceof Map ? finds.sniffedByFrame.get(frameId) || [] : [];
}

function kindsForFrame(finds, frameId) {
  return finds.kindsByFrame instanceof Map
    ? finds.kindsByFrame.get(frameId) || new Map()
    : new Map();
}

function sniffTimesForFrame(finds, frameId) {
  return finds.sniffTimesByFrame instanceof Map
    ? finds.sniffTimesByFrame.get(frameId) || new Map()
    : new Map();
}

function sniffFirstSeenTimesForFrame(finds, frameId) {
  return finds.sniffFirstSeenByFrame instanceof Map
    ? finds.sniffFirstSeenByFrame.get(frameId) || new Map()
    : sniffTimesForFrame(finds, frameId);
}

function sniffedManifestsForFrame(finds, frameId) {
  const kinds = kindsForFrame(finds, frameId);
  return sniffedUrlsForFrame(finds, frameId).filter((url) => {
    const kind = manifestKind(url) || kinds.get(videoUrlIdentityKey(url, finds, frameId));
    return isManifestKind(kind) && !isSegmentLikeVideoUrl(url);
  });
}

function attributedManifestUrlsForVideo(
  videos,
  targetVideo,
  manifests,
  sniffTimes,
  firstSeenTimes = sniffTimes,
  finds = null,
  frameId = null,
) {
  if (!Array.isArray(videos) || !videos.includes(targetVideo)) return [];
  if (videos.length === 1) return Array.isArray(manifests) ? manifests : [];

  const elementIds = new Set();
  for (const video of videos) {
    if (
      !video ||
      !Number.isSafeInteger(video.elementId) ||
      video.elementId <= 0 ||
      !Number.isFinite(video.loadStartedAt) ||
      video.loadStartedAt < 0 ||
      elementIds.has(video.elementId)
    ) return [];
    elementIds.add(video.elementId);
  }

  const attributed = [];
  for (const url of manifests || []) {
    const observedAt = firstSeenTimes instanceof Map
      ? firstSeenTimes.get(videoUrlIdentityKey(url, finds, frameId))
      : null;
    if (!Number.isFinite(observedAt) || observedAt < 0) continue;
    const possibleOwners = videos
      .map((video) => {
        const gap = video.loadStartedAt - observedAt;
        return { video, gap, distance: Math.abs(gap) };
      })
      .filter(({ gap }) =>
        Number.isFinite(gap) &&
        gap >= -VIDEO_MANIFEST_POST_LOAD_WINDOW_MS &&
        gap <= VIDEO_MANIFEST_ATTRIBUTION_WINDOW_MS
      )
      .sort((a, b) => a.distance - b.distance);
    if (possibleOwners.length === 0) continue;
    if (
      possibleOwners.length > 1 &&
      possibleOwners[1].distance - possibleOwners[0].distance <= VIDEO_MANIFEST_ATTRIBUTION_TIE_MS
    ) continue;
    if (possibleOwners[0].video === targetVideo) attributed.push(url);
  }
  return attributed;
}

function queryParameterSignatures(url, parsedUrl = null) {
  const signatures = new Map();
  try {
    const parsed = parsedUrl || new URL(url);
    for (const parameter of parsed.search.slice(1).split("&")) {
      if (!parameter) continue;
      const separator = parameter.indexOf("=");
      const rawName = separator < 0 ? parameter : parameter.slice(0, separator);
      let name;
      try { name = decodeURIComponent(rawName.replace(/\+/g, " ")); }
      catch { continue; }
      if (
        !name ||
        name.length > 128 ||
        AUTH_QUERY_PARAMETER_NAME.test(name) ||
        ADAPTIVE_QUERY_SEMANTIC_PARAMETERS.has(name.toLowerCase())
      ) continue;
      const rawValue = separator < 0 ? "" : parameter.slice(separator + 1);
      let values = signatures.get(name);
      if (!values) signatures.set(name, values = []);
      values.push(rawValue);
    }
  } catch {
    // Invalid URLs cannot establish a rotating-parameter pattern.
  }
  for (const [name, values] of signatures) signatures.set(name, values.join("\u001f"));
  return signatures;
}

/// Promote a name only after four distinct values for one HLS path/frame in 30s.
/// The bounded manifest list and last-seen map provide the rolling history.
function observeAdaptiveQueryVariants(finds, frameId, url, observedAt) {
  let parsed;
  try { parsed = new URL(url); } catch { return []; }
  if (!isHlsPlaylistUrl(url, parsed)) return [];

  const pathKey = parsed.origin + parsed.pathname;
  const signatures = queryParameterSignatures(url, parsed);
  if (signatures.size === 0) return [];
  const now = Date.now();
  const eventTime = Number.isFinite(observedAt) && observedAt >= 0
    ? Math.min(observedAt, now + 60_000)
    : now;

  if (!(finds.rotatingQueryParamsByFrame instanceof Map)) finds.rotatingQueryParamsByFrame = new Map();
  let paths = finds.rotatingQueryParamsByFrame.get(frameId);
  if (!paths) finds.rotatingQueryParamsByFrame.set(frameId, paths = new Map());
  let rotating = paths.get(pathKey);
  if (!rotating) paths.set(pathKey, rotating = new Map());

  const existingUrls = finds.sniffedByFrame instanceof Map
    ? finds.sniffedByFrame.get(frameId) || []
    : [];
  const times = finds.sniffTimesByFrame instanceof Map
    ? finds.sniffTimesByFrame.get(frameId)
    : null;
  const candidates = [];

  if (times instanceof Map) {
    for (const candidate of existingUrls) {
      let candidateUrl;
      try { candidateUrl = new URL(candidate); } catch { continue; }
      if (candidateUrl.origin + candidateUrl.pathname !== pathKey) continue;

      const candidateSignatures = queryParameterSignatures(candidate, candidateUrl);
      const identity = videoUrlIdentityKeyFromParsed(candidateUrl);
      const frameIdentity = videoUrlIdentityKeyFromParsed(candidateUrl, finds, frameId);
      const seenAt = times.get(identity) ?? times.get(frameIdentity);
      candidates.push({ signatures: candidateSignatures, seenAt });
    }
  }

  const promotedNames = [];
  for (const [name, signature] of signatures) {
    const activeUntil = rotating.get(name) || 0;
    if (activeUntil > now) {
      rotating.set(name, Math.max(activeUntil, now + ADAPTIVE_QUERY_VARIANT_WINDOW_MS));
      continue;
    }
    if (activeUntil) rotating.delete(name);
    const variants = new Set([signature]);
    for (const candidate of candidates) {
      const candidateSignature = candidate.signatures.get(name);
      if (candidateSignature === undefined) continue;
      const seenAt = candidate.seenAt;
      if (
        !Number.isFinite(seenAt) ||
        seenAt < eventTime - ADAPTIVE_QUERY_VARIANT_WINDOW_MS ||
        seenAt > eventTime + 60_000
      ) continue;
      variants.add(candidateSignature);
    }
    if (variants.size > ADAPTIVE_QUERY_VARIANT_LIMIT) {
      rotating.set(name, now + ADAPTIVE_QUERY_VARIANT_WINDOW_MS);
      promotedNames.push(name);
    }
  }

  for (const [name, expiresAt] of rotating) {
    if (!Number.isFinite(expiresAt) || expiresAt <= now) rotating.delete(name);
  }
  while (rotating.size > ADAPTIVE_QUERY_PARAMETER_LIMIT) {
    const earliest = [...rotating].sort((a, b) => a[1] - b[1])[0];
    if (!earliest) break;
    rotating.delete(earliest[0]);
  }
  while (paths.size > MAX_MANIFESTS_PER_FRAME) {
    const earliest = [...paths].sort((a, b) =>
      Math.max(0, ...a[1].values()) - Math.max(0, ...b[1].values()))[0];
    if (!earliest) break;
    paths.delete(earliest[0]);
  }
  if (rotating.size === 0) paths.delete(pathKey);
  if (paths.size === 0) finds.rotatingQueryParamsByFrame.delete(frameId);
  return promotedNames;
}

/// Re-key state for one path when one or more new parameters become volatile.
/// Previously rotating names stay excluded; newly promoted names are restored
/// in the old key so metadata moves cleanly to the new, more compact identity.
function rekeyAdaptiveQueryPath(finds, frameId, pathKey, oldIdentityForUrl) {
  const listMaps = [finds.sniffedByFrame, finds.mediaByFrame, finds.wholeMediaByFrame];
  const urls = [];
  for (const listMap of listMaps) {
    for (const url of (listMap instanceof Map ? listMap.get(frameId) || [] : [])) {
      if (urlPathKey(url) === pathKey) urls.push(url);
    }
  }
  if (urls.length === 0) return false;
  const keyChanges = new Map(urls.map((url) => [
    oldIdentityForUrl(url),
    videoUrlIdentityKey(url, finds, frameId),
  ]));
  if (![...keyChanges].some(([oldKey, newKey]) => oldKey !== newKey)) return false;

  const oldTimes = finds.sniffTimesByFrame instanceof Map
    ? finds.sniffTimesByFrame.get(frameId) || new Map()
    : new Map();
  const rekeyMap = (map, combine) => {
    if (!(map instanceof Map)) return;
    const values = map.get(frameId);
    if (!(values instanceof Map)) return;
    const next = new Map();
    for (const [oldKey, value] of values) {
      const key = keyChanges.get(oldKey) || oldKey;
      next.set(key, next.has(key) ? combine(next.get(key), value) : value);
    }
    map.set(frameId, next);
  };
  rekeyMap(finds.kindsByFrame, (_old, value) => value);
  rekeyMap(finds.sniffSequencesByFrame, Math.min);
  rekeyMap(finds.sniffTimesByFrame, Math.max);
  rekeyMap(finds.sniffFirstSeenByFrame, Math.min);
  rekeyMap(finds.mediaSizesByFrame, Math.max);

  // Page-captured HLS inspections use the same frame/identity key shape, so a
  // newly promoted or expired rotating parameter must move them with the rest.
  if (finds.capturedHlsInspections instanceof Map) {
    const prefix = frameId + "\n";
    const next = new Map();
    for (const [storedKey, entry] of finds.capturedHlsInspections) {
      if (!storedKey.startsWith(prefix)) {
        next.set(storedKey, entry);
        continue;
      }
      const oldKey = storedKey.slice(prefix.length);
      next.set(prefix + (keyChanges.get(oldKey) || oldKey), entry);
    }
    finds.capturedHlsInspections = next;
  }

  for (const listMap of listMaps) {
    if (!(listMap instanceof Map)) continue;
    const frameUrls = listMap.get(frameId);
    if (!Array.isArray(frameUrls)) continue;
    const selected = new Map();
    for (const url of frameUrls) {
      const oldKey = oldIdentityForUrl(url);
      const key = keyChanges.get(oldKey) || oldKey;
      const observedAt = oldTimes.get(oldKey) || 0;
      const previous = selected.get(key);
      if (!previous || observedAt >= previous.observedAt) selected.set(key, {url, observedAt});
    }
    const nextUrls = [...selected.values()].map((entry) => entry.url);
    if (nextUrls.length) listMap.set(frameId, nextUrls);
    else listMap.delete(frameId);
  }
  return true;
}

/// Expired adaptive names must be removed from identity *and* metadata keys.
/// Otherwise the URL helper would restore the query while the maps still use the
/// collapsed key, breaking timing and attribution after an idle period.
function pruneExpiredAdaptiveQueryMarkers(finds, frameId, now = Date.now()) {
  const paths = finds && finds.rotatingQueryParamsByFrame instanceof Map
    ? finds.rotatingQueryParamsByFrame.get(frameId)
    : null;
  if (!(paths instanceof Map)) return false;

  let changed = false;
  for (const [pathKey, parameters] of paths) {
    if (!(parameters instanceof Map)) {
      paths.delete(pathKey);
      changed = true;
      continue;
    }
    const previouslyRotatingNames = new Set(parameters.keys());
    const expiredNames = [...parameters]
      .filter(([, expiresAt]) => !Number.isFinite(expiresAt) || expiresAt <= now)
      .map(([name]) => name);
    if (expiredNames.length === 0) continue;

    for (const name of expiredNames) parameters.delete(name);
    rekeyAdaptiveQueryPath(
      finds,
      frameId,
      pathKey,
      (url) => videoUrlIdentityKey(url, null, null, previouslyRotatingNames),
    );
    changed = true;
    if (parameters.size === 0) paths.delete(pathKey);
  }
  if (paths.size === 0) finds.rotatingQueryParamsByFrame.delete(frameId);
  return changed;
}

function collapseAdaptiveQueryPath(finds, frameId, pathKey, newlyRotatingNames) {
  const paths = finds.rotatingQueryParamsByFrame.get(frameId);
  const rotating = paths instanceof Map ? paths.get(pathKey) : null;
  const previousNames = new Set(
    rotating instanceof Map
      ? [...rotating.keys()].filter((name) => !newlyRotatingNames.has(name))
      : [],
  );
  return rekeyAdaptiveQueryPath(
    finds,
    frameId,
    pathKey,
    (url) => videoUrlIdentityKey(url, null, null, previousNames),
  );
}

/// Retained non-auth query parameters identify a stream variant. Used when
/// matching path-only child keys returned by the paired HLS inspection API.
function videoUrlIdentityKeyFromParsed(
  parsed,
  finds = null,
  frameId = null,
  additionallyIgnoredNames = null,
) {
  const pathKey = parsed.origin + parsed.pathname;
  const paths = finds && finds.rotatingQueryParamsByFrame instanceof Map
    ? finds.rotatingQueryParamsByFrame.get(frameId)
    : null;
  const markers = paths instanceof Map ? paths.get(pathKey) : null;
  const rotatingNames = new Set();
  if (markers instanceof Map) {
    const now = Date.now();
    for (const [name, expiresAt] of markers) {
      if (Number.isFinite(expiresAt) && expiresAt > now) rotatingNames.add(name);
    }
  }
  const normalizePlaylistQuery = isHlsPlaylistUrl(null, parsed);
  const retainedParameters = parsed.search
    .slice(1)
    .split("&")
    .filter((parameter) => {
      if (!parameter) return !normalizePlaylistQuery;
      const separator = parameter.indexOf("=");
      const rawName = separator < 0 ? parameter : parameter.slice(0, separator);
      let name;
      try {
        name = decodeURIComponent(rawName.replace(/\+/g, " "));
      } catch {
        return true;
      }
      return !(additionallyIgnoredNames instanceof Set && additionallyIgnoredNames.has(name)) &&
        !AUTH_QUERY_PARAMETER_NAME.test(name) &&
        !rotatingNames.has(name);
    });
  if (normalizePlaylistQuery) retainedParameters.sort();
  const query = retainedParameters.join("&");
  return pathKey + (query ? `?${query}` : "");
}

/// Build a stable request identity while ignoring recognized auth parameters
/// and parameters observed rotating for this frame/path.
function videoUrlIdentityKey(url, finds = null, frameId = null, additionallyIgnoredNames = null) {
  try {
    return videoUrlIdentityKeyFromParsed(
      new URL(url),
      finds,
      frameId,
      additionallyIgnoredNames,
    );
  } catch {
    return url;
  }
}

function videoUrlQueryIdentityKey(url, finds = null, frameId = null) {
  try {
    const parsed = new URL(url);
    const pathPrefix = parsed.origin + parsed.pathname;
    return videoUrlIdentityKey(url, finds, frameId).slice(pathPrefix.length);
  } catch {
    return "";
  }
}

/// Origin + pathname of a URL, ignoring query strings and fragments.
/// Used to dedupe and match playlists whose auth tokens rotate.
/// (Path-key technique ported from jvillegasd/media-bridge, MIT,
/// Copyright (c) 2026 Johnny Villegas; see LICENSES/media-bridge.txt.)
function urlPathKey(u) {
  try {
    const p = new URL(u);
    return p.origin + p.pathname;
  } catch {
    return String(u);
  }
}

/// True for a URL that asks the server for part of a file: "bytestart" /
/// "byteend" / "byte_range" parameters (Facebook-style CDNs) or a numeric
/// "range=0-999" (googlevideo). Such a URL is a slice, not the video. Applied
/// to whole-media candidates only, never to manifests.
function isByteRangeSliceUrl(url) {
  try {
    const { searchParams } = new URL(url);
    for (const [key, value] of searchParams) {
      const name = key.toLowerCase();
      if (name === "bytestart" || name === "byteend" || /^byte_?range$/.test(name)) return true;
      if (name === "range" && /^\d+-\d*$/.test(value)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function isSegmentLikeVideoUrl(url) {
  try {
    const path = new URL(url).pathname.toLowerCase();
    const basename = path.split("/").filter(Boolean).pop() || "";
    // CMAF media fragments are not complete progressive video files.
    if (/\.(?:m4s|m4f|cmfv|cmfa|cmft)$/i.test(path)) return true;
    if (/(?:^|\/)(?:segments?|chunks?|fragments?|previews?|pre[-_]rolls?|prerolls?|mid[-_]rolls?|midrolls?|post[-_]rolls?|postrolls?|thumbnails?|storyboards?|sprites?|subtitles?|captions?|audio[-_]only|audioonly|prefetch(?:es)?)(?:\/|$)/.test(path)) {
      return true;
    }
    if (/^(?:ad|advert|advertisement|promo|thumbnail|thumb|storyboard|sprite|preroll|midroll|postroll|prefetch)(?:[._-]|$)/.test(basename)) {
      return true;
    }
    return /^(?:seg(?:ment)?[._-]?\d+|(?:chunk|frag(?:ment)?)[._-]+\d+)(?:[._-]|$)/.test(basename);
  } catch {
    return true;
  }
}

function sniffedHeader(headers, name) {
  for (const h of headers || []) {
    if (h.name && h.name.toLowerCase() === name) return h.value || "";
  }
  return "";
}

/// Return Content-Length only for a whole-object response suitable for a
/// conservative blob-player fallback. Partial responses are never candidates.
function wholeVideoMediaSize(details) {
  if (!details || details.statusCode !== 200) return null;
  const contentType = sniffedHeader(details.responseHeaders, "content-type")
    .toLowerCase()
    .split(";")[0]
    .trim();
  const mediaByUrl = classifyStream(details.url, contentType) === "media";
  const mediaByMime = PROGRESSIVE_VIDEO_MIME_TYPES.has(contentType);
  if (
    (!mediaByUrl && !mediaByMime) ||
    sniffedHeader(details.responseHeaders, "content-range") ||
    isSegmentLikeVideoUrl(details.url) ||
    isByteRangeSliceUrl(details.url) ||
    (!mediaByUrl && isExtensionlessMediaSegmentUrl(details.url))
  ) return null;
  const rawLength = sniffedHeader(details.responseHeaders, "content-length");
  if (!/^\d+$/.test(rawLength)) return null;
  const length = Number(rawLength);
  return Number.isSafeInteger(length) && length >= MIN_WHOLE_VIDEO_MEDIA_BYTES
    ? length
    : null;
}



function boundedVideoTitle(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_VIDEO_TITLE_LENGTH);
}

/// Get a value stored for one frame, creating it exactly once when absent.
function getOrCreateFrameValue(map, frameId, createValue) {
  let value = map.get(frameId);
  if (!value) {
    value = createValue();
    map.set(frameId, value);
  }
  return value;
}

/// Get or create the array bucket used by compact snapshot frame maps.
function setFrame(map, frameId) {
  return getOrCreateFrameValue(map, frameId, () => []);
}

/// Get or create a nested Map for a named frame map on a video-find record.
function getOrCreateFrameMap(finds, key, frameId) {
  if (!(finds[key] instanceof Map)) finds[key] = new Map();
  return getOrCreateFrameValue(finds[key], frameId, () => new Map());
}

/// Upsert a URL by its caller-supplied identity. A refresh replaces the value
/// in place, preserving its list position and the one-entry-per-identity rule.
function upsertFrameUrl(urls, url, identityKey, identityForUrl) {
  const index = urls.findIndex((candidate) => identityForUrl(candidate) === identityKey);
  if (index < 0) {
    urls.push(url);
    return true;
  }
  if (urls[index] === url) return false;
  urls[index] = url;
  return true;
}

/// Remove every URL matching an identity, iterating backwards so duplicates
/// can be removed without skipping entries.
function removeFrameUrlsByIdentity(urls, identityKey, identityForUrl) {
  let removed = false;
  for (let index = urls.length - 1; index >= 0; index -= 1) {
    if (identityForUrl(urls[index]) === identityKey) {
      urls.splice(index, 1);
      removed = true;
    }
  }
  return removed;
}

/// Whether any URL in a frame list has the supplied identity.
function hasFrameUrlIdentity(urls, identityKey, identityForUrl) {
  return Array.isArray(urls) && urls.some((url) => identityForUrl(url) === identityKey);
}

/// Every per-frame map in a video-find record. Keep creation, frame listing,
/// and frame removal in sync through this one ordered registry.
const FRAME_MAP_KEYS = Object.freeze([
  "frames",
  "sniffedByFrame",
  "sniffedUrlOriginsByFrame",
  "mediaByFrame",
  "wholeMediaByFrame",
  "mediaSizesByFrame",
  "captionsByFrame",
  "kindsByFrame",
  "sniffSequencesByFrame",
  "sniffTimesByFrame",
  "sniffFirstSeenByFrame",
  "rotatingQueryParamsByFrame",
  "retiredFrames",
]);

function createVideoFinds() {
  return {
    ...Object.fromEntries(FRAME_MAP_KEYS.map((key) => [key, new Map()])),
    sniffSequence: 0,
    title: "",
  };
}

/// Return the existing per-tab video-find record or create its empty form.
function getOrCreateFinds(tabId) {
  let finds = videoFinds.get(tabId);
  if (!finds) {
    finds = createVideoFinds();
    videoFinds.set(tabId, finds);
  }
  return finds;
}


/// Frame IDs tracked for a tab, across the DOM, network, kind, and pause maps.
/// One budget covers all sources: a frame never occupies two slots.
function trackedFrameIds(f) {
  const ids = new Set();
  for (const key of FRAME_MAP_KEYS) {
    const map = f[key];
    if (!(map instanceof Map)) continue;
    for (const id of map.keys()) ids.add(id);
  }
  return ids;
}

/// Clamp timestamps from persisted or live observations to the accepted future window.
function boundedFrameActivityAt(value, now = Date.now()) {
  return Number.isFinite(value) && value >= 0
    ? Math.min(value, now + 60_000)
    : 0;
}

function noteFrameActivity(f, frameId, observedAt = Date.now()) {
  let activity = frameActivityByFinds.get(f);
  if (!activity) {
    activity = new Map();
    frameActivityByFinds.set(f, activity);
  }
  const now = Date.now();
  const eventTime = Number.isFinite(observedAt) && observedAt >= 0
    ? boundedFrameActivityAt(observedAt, now)
    : now;
  activity.set(frameId, Math.max(activity.get(frameId) || 0, eventTime));
}

function frameLastActivityAt(f, frameId, now = Date.now()) {
  const activity = frameActivityByFinds.get(f);
  let latest = activity instanceof Map
    ? boundedFrameActivityAt(activity.get(frameId), now)
    : 0;
  const sniffTimes = f.sniffTimesByFrame instanceof Map
    ? f.sniffTimesByFrame.get(frameId)
    : null;
  if (sniffTimes instanceof Map) {
    for (const observedAt of sniffTimes.values()) {
      latest = Math.max(latest, boundedFrameActivityAt(observedAt, now));
    }
  }
  const captions = f.captionsByFrame instanceof Map ? f.captionsByFrame.get(frameId) : null;
  if (Array.isArray(captions)) {
    for (const caption of captions) {
      if (caption) latest = Math.max(latest, boundedFrameActivityAt(caption.observedAt, now));
    }
  }
  const retired = f.retiredFrames instanceof Map ? f.retiredFrames.get(frameId) : null;
  if (retired) latest = Math.max(latest, boundedFrameActivityAt(retired.retiredAt, now));
  const videos = f.frames instanceof Map ? f.frames.get(frameId) : null;
  if (Array.isArray(videos)) {
    for (const video of videos) {
      if (video) latest = Math.max(latest, boundedFrameActivityAt(video.loadStartedAt, now));
    }
  }
  return latest;
}

function compareFramesOldestFirst(f, leftId, rightId, now) {
  return frameLastActivityAt(f, leftId, now) - frameLastActivityAt(f, rightId, now) || leftId - rightId;
}


function dropFrame(f, frameId) {
  for (const key of FRAME_MAP_KEYS) {
    const map = f[key];
    if (map instanceof Map) map.delete(frameId);
  }
  const activity = frameActivityByFinds.get(f);
  if (activity instanceof Map) activity.delete(frameId);
}

/// Remove ephemeral activity records after caption bounds discard their last frame state.
function pruneUntrackedFrameActivity(f) {
  const activity = frameActivityByFinds.get(f);
  if (!(activity instanceof Map)) return;
  const tracked = trackedFrameIds(f);
  for (const frameId of activity.keys()) {
    if (!tracked.has(frameId)) activity.delete(frameId);
  }
}

function ensureTrackedFrameCapacity(f, frameId) {
  const tracked = trackedFrameIds(f);
  if (tracked.has(frameId) || tracked.size < MAX_VIDEO_FRAMES) return true;
  return evictOldestFrame(f, frameId);
}


/// Evict the least-recently-updated frame; protect the top frame and incoming frame.
function evictOldestFrame(f, keepId) {
  const now = Date.now();
  let victim = null;
  for (const id of trackedFrameIds(f)) {
    if (id === 0 || id === keepId) continue;
    if (victim === null || compareFramesOldestFirst(f, id, victim, now) < 0) victim = id;
  }
  if (victim === null) return false;
  dropFrame(f, victim);
  return true;
}

/// Free video-item slots by evicting the least-recently-updated eligible frames.
function freeVideoSlots(f, keepId, needed) {
  let freed = 0;
  while (freed < needed) {
    const now = Date.now();
    let victim = null;
    for (const [id, videos] of f.frames) {
      if (id === 0 || id === keepId) continue;
      if (!videos || videos.length === 0) continue;
      if (victim === null || compareFramesOldestFirst(f, id, victim, now) < 0) victim = id;
    }
    if (victim === null) return freed;
    freed += f.frames.get(victim).length;
    dropFrame(f, victim);
  }
  return freed;
}

/// Videos retained for the tab, excluding one frame.
function countFrameVideos(f, excludeId) {
  let total = 0;
  for (const [id, videos] of f.frames) {
    if (id === excludeId) continue;
    total += Array.isArray(videos) ? videos.length : 0;
  }
  return total;
}

/// Keep the top frame plus the most recently active frames within the shared budget.
function pruneTrackedFrames(f) {
  const ids = trackedFrameIds(f);
  if (ids.size <= MAX_VIDEO_FRAMES) return;
  const keep = new Set([0]);
  const now = Date.now();
  const newestFirst = [...ids]
    .filter((id) => id !== 0)
    .sort((left, right) => compareFramesOldestFirst(f, right, left, now));
  for (const id of newestFirst.slice(0, MAX_VIDEO_FRAMES - 1)) keep.add(id);
  for (const id of ids) {
    if (!keep.has(id)) dropFrame(f, id);
  }
}

/// The v2 key drops old tab-wide sniffed URLs: after an upgrade there is no
/// reliable way to determine which frame created them.
const videoStateKey = (tabId) => "videoFinds:v2:" + tabId;
function videoStateTabId(key) {
  const match = /^videoFinds:(?:v2:)?([0-9]+)$/.exec(key);
  return match ? Number(match[1]) : null;
}
const restoredVideoFinds = new Set();
const restoringVideoFinds = new Map();
const videoStateWrites = new Map();
const VIDEO_STATE_PERSIST_DEBOUNCE_MS = 300;
const VIDEO_STATE_PERSIST_MAX_WAIT_MS = 2_000;
const pendingVideoStatePersists = new Map();

// storage.session is shared by every tab and by download-interception state.
// Use the browser's own quota and usage APIs: Chrome 102-111 has a 1 MiB
// quota, while current Chrome and Firefox provide 10 MiB.
const SESSION_STORAGE_QUOTA_BYTES =
  Number.isSafeInteger(chrome.storage.session.QUOTA_BYTES) && chrome.storage.session.QUOTA_BYTES > 0
    ? chrome.storage.session.QUOTA_BYTES
    : 1024 * 1024;
const MAX_PERSISTED_VIDEO_STATE_BYTES = Math.floor(SESSION_STORAGE_QUOTA_BYTES * 0.6);
const MAX_SESSION_STORAGE_BYTES = Math.floor(SESSION_STORAGE_QUOTA_BYTES * 0.8);
let videoStateStorageWrites = Promise.resolve();
let videoStateStorageIndex = null;
let videoStateStorageIndexPromise = null;

function videoStateStorageEntryByteLength(key, value) {
  let valueBytes = 0;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized === "string") valueBytes = utf8Bytes(serialized);
  } catch {
    // Malformed stored state is treated as large so it is evicted early.
    valueBytes = MAX_VIDEO_STATE_SNAPSHOT_BYTES;
  }
  // Include the storage key and conservative per-entry bookkeeping overhead.
  return valueBytes + utf8Bytes(key) + 64;
}

async function loadVideoStateStorageIndex() {
  if (videoStateStorageIndex) return videoStateStorageIndex;
  if (!videoStateStorageIndexPromise) {
    videoStateStorageIndexPromise = chrome.storage.session.get(null).then((stored) => {
      const index = new Map();
      for (const [key, value] of Object.entries(stored || {})) {
        if (videoStateTabId(key) === null) continue;
        index.set(key, {
          byteLength: videoStateStorageEntryByteLength(key, value),
          savedAt: Number.isFinite(value && value.savedAt) ? value.savedAt : 0,
        });
      }
      videoStateStorageIndex = index;
      return index;
    }).catch((error) => {
      videoStateStorageIndexPromise = null;
      throw error;
    });
  }
  return videoStateStorageIndexPromise;
}

function enqueueVideoStateStorageWrite(write) {
  const next = videoStateStorageWrites.catch(() => {}).then(write);
  videoStateStorageWrites = next.catch(() => {});
  return next;
}

function enqueueVideoStateWrite(tabId, write) {
  const previous = videoStateWrites.get(tabId) || Promise.resolve();
  const next = previous.catch(() => {})
    .then(() => enqueueVideoStateStorageWrite(write));
  videoStateWrites.set(tabId, next);
  next.finally(() => {
    if (videoStateWrites.get(tabId) === next) videoStateWrites.delete(tabId);
  }).catch(() => {});
  return next;
}

async function storeVideoStateSnapshot(tabId, snapshot) {
  try {
    const storage = chrome.storage.session;
    const index = await loadVideoStateStorageIndex();
    const key = videoStateKey(tabId);
    const legacyKey = "videoFinds:" + tabId;
    const newEntry = {
      byteLength: videoStateStorageEntryByteLength(key, snapshot),
      savedAt: Number.isFinite(snapshot.savedAt) ? snapshot.savedAt : Date.now(),
    };
    if (typeof storage.getBytesInUse !== "function") {
      throw new Error("storage.session.getBytesInUse is unavailable");
    }
    const getBytesInUse = storage.getBytesInUse.bind(storage);
    const [currentUsage, previousCurrentBytes] = await Promise.all([
      getBytesInUse(null),
      getBytesInUse(key),
    ]);
    // A margin covers differences between a JSON estimate for a not-yet-written
    // value and the browser's dynamic-allocation accounting.
    let projectedSessionBytes = currentUsage - previousCurrentBytes +
      Math.ceil(newEntry.byteLength * 1.1);

    let projectedVideoBytes = newEntry.byteLength;
    for (const [storedKey, entry] of index) {
      if (storedKey !== key) projectedVideoBytes += entry.byteLength;
    }

    const removeKeys = [];
    // Track the session projection with the index's conservative estimates
    // while selecting the eviction set, then reconcile it once against the
    // browser's accounting. Measuring each key separately would add one IPC
    // round-trip per evicted tab behind the global storage write chain.
    let estimatedSessionBytes = projectedSessionBytes;
    const legacyEntry = index.get(legacyKey);
    if (legacyEntry) {
      removeKeys.push(legacyKey);
      projectedVideoBytes -= legacyEntry.byteLength;
      estimatedSessionBytes -= legacyEntry.byteLength;
    }

    const oldestFirst = [...index.entries()]
      .filter(([storedKey]) => storedKey !== key && storedKey !== legacyKey)
      .sort((left, right) =>
        left[1].savedAt - right[1].savedAt ||
        right[1].byteLength - left[1].byteLength
      );
    for (const [storedKey, entry] of oldestFirst) {
      if (
        projectedVideoBytes <= MAX_PERSISTED_VIDEO_STATE_BYTES &&
        estimatedSessionBytes <= MAX_SESSION_STORAGE_BYTES
      ) break;
      removeKeys.push(storedKey);
      projectedVideoBytes -= entry.byteLength;
      estimatedSessionBytes -= entry.byteLength;
    }
    if (removeKeys.length > 0) {
      projectedSessionBytes -= await getBytesInUse(removeKeys);
    }

    if (
      projectedVideoBytes > MAX_PERSISTED_VIDEO_STATE_BYTES ||
      projectedSessionBytes > MAX_SESSION_STORAGE_BYTES
    ) {
      // Non-video session keys may themselves consume the reserved headroom.
      // In that case, discard this tab's old snapshot and keep the new state
      // in memory rather than risk a quota failure that affects interception.
      if (index.has(key)) removeKeys.push(key);
      if (index.has(legacyKey) && !removeKeys.includes(legacyKey)) removeKeys.push(legacyKey);
      if (removeKeys.length > 0) {
        await storage.remove(removeKeys);
        for (const removedKey of removeKeys) index.delete(removedKey);
      }
      return false;
    }

    if (removeKeys.length > 0) {
      await storage.remove(removeKeys);
      for (const removedKey of removeKeys) index.delete(removedKey);
    }
    await storage.set({ [key]: snapshot });
    index.set(key, newEntry);
    return true;
  } catch (error) {
    // A failed storage operation may have removed only part of the eviction
    // set. Rebuild the index from session storage before the next write.
    videoStateStorageIndex = null;
    videoStateStorageIndexPromise = null;
    throw error;
  }
}

function validBlobUrl(value) {
  return typeof value === "string" && value.startsWith("blob:") && fitsGrabUrl(value)
    ? value : null;
}

function validLifecycleSource(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  return fitsGrabUrl(value) || validBlobUrl(value) ? value : null;
}

/// Read or create a nested Map for one frame. Missing maps stay missing
/// unless the caller explicitly requests creation.
function frameMapFor(finds, key, frameId, create = false) {
  if (!(finds[key] instanceof Map)) {
    if (!create) return null;
    finds[key] = new Map();
  }
  const byFrame = finds[key];
  let values = byFrame.get(frameId);
  if (!values && create) {
    values = new Map();
    byFrame.set(frameId, values);
  }
  return values || null;
}

function sniffSequenceMapForFrame(finds, frameId, create = false) {
  return frameMapFor(finds, "sniffSequencesByFrame", frameId, create);
}

function sniffTimeMapForFrame(finds, frameId, create = false) {
  return frameMapFor(finds, "sniffTimesByFrame", frameId, create);
}

function validLifecycleTime(value, fallback = Date.now()) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function retiredSequenceAt(finds, frameId, lifecycleAt) {
  const now = Date.now();
  const cutoffTime = Number.isFinite(lifecycleAt) && lifecycleAt >= 0
    ? Math.min(lifecycleAt, now + 60_000)
    : now;
  const sequences = sniffSequenceMapForFrame(finds, frameId);
  const times = sniffTimeMapForFrame(finds, frameId);
  if (!sequences || !times) return 0;
  let retiredAtSeq = 0;
  for (const [key, sequence] of sequences) {
    const observedAt = times.get(key);
    if (
      Number.isSafeInteger(sequence) &&
      sequence >= 0 &&
      Number.isFinite(observedAt) &&
      observedAt <= cutoffTime
    ) {
      retiredAtSeq = Math.max(retiredAtSeq, sequence);
    }
  }
  return retiredAtSeq;
}

function nextSniffSequence(finds) {
  const current = Number.isSafeInteger(finds.sniffSequence) && finds.sniffSequence >= 0
    ? finds.sniffSequence
    : 0;
  finds.sniffSequence = current >= Number.MAX_SAFE_INTEGER - 1 ? 1 : current + 1;
  return finds.sniffSequence;
}

function removeFrameSniffsAtOrBefore(finds, frameId, sequence, preserveKeys = new Set()) {
  pruneExpiredAdaptiveQueryMarkers(finds, frameId);
  const cutoff = Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : 0;
  const sequences = sniffSequenceMapForFrame(finds, frameId);
  const times = sniffTimeMapForFrame(finds, frameId);
  const firstSeen = finds.sniffFirstSeenByFrame instanceof Map
    ? finds.sniffFirstSeenByFrame.get(frameId)
    : null;
  const lists = [
    finds.sniffedByFrame,
    finds.mediaByFrame,
  ];
  let changed = false;
  const removedKeys = new Set();
  const removedMediaKeys = new Set();
  const keptKeys = new Set();

  for (const listMap of lists) {
    const urls = listMap instanceof Map ? listMap.get(frameId) : null;
    if (!Array.isArray(urls)) continue;
    const kept = [];
    for (const url of urls) {
      const key = videoUrlIdentityKey(url, finds, frameId);
      const observedSequence = sequences && sequences.get(key);
      if (
        (Number.isSafeInteger(observedSequence) && observedSequence > cutoff) ||
        preserveKeys.has(key)
      ) {
        kept.push(url);
        keptKeys.add(key);
      } else {
        removedKeys.add(key);
        if (listMap === finds.mediaByFrame) removedMediaKeys.add(key);
        changed = true;
      }
    }
    if (kept.length) listMap.set(frameId, kept);
    else listMap.delete(frameId);
  }

  for (const key of keptKeys) {
    removedKeys.delete(key);
    removedMediaKeys.delete(key);
  }
  if (sequences) {
    for (const key of removedKeys) {
      sequences.delete(key);
      if (times) times.delete(key);
      if (firstSeen) firstSeen.delete(key);
    }
    if (sequences.size === 0) finds.sniffSequencesByFrame.delete(frameId);
  }
  if (times && times.size === 0) finds.sniffTimesByFrame.delete(frameId);
  if (firstSeen && firstSeen.size === 0) finds.sniffFirstSeenByFrame.delete(frameId);
  const kinds = finds.kindsByFrame instanceof Map
    ? finds.kindsByFrame.get(frameId)
    : null;
  if (kinds instanceof Map) {
    for (const key of removedKeys) {
      const stillPresent =
        (finds.sniffedByFrame instanceof Map ? finds.sniffedByFrame.get(frameId) || [] : [])
          .some((url) => videoUrlIdentityKey(url, finds, frameId) === key) ||
        (finds.mediaByFrame instanceof Map ? finds.mediaByFrame.get(frameId) || [] : [])
          .some((url) => videoUrlIdentityKey(url, finds, frameId) === key);
      if (!stillPresent) kinds.delete(key);
    }
    if (kinds.size === 0) finds.kindsByFrame.delete(frameId);
  }

  // A complete-media fallback is meaningful only while its source remains in
  // the frame's media observations. Remove dependent URLs and size metadata as
  // part of the same retirement operation.
  const wholeMediaByFrame = finds.wholeMediaByFrame instanceof Map
    ? finds.wholeMediaByFrame
    : null;
  const wholeMediaUrls = wholeMediaByFrame && wholeMediaByFrame.get(frameId);
  let retainedWholeMediaUrls = Array.isArray(wholeMediaUrls) ? wholeMediaUrls : [];
  if (retainedWholeMediaUrls.length > 0 && removedMediaKeys.size > 0) {
    retainedWholeMediaUrls = retainedWholeMediaUrls.filter((url) =>
      !removedMediaKeys.has(videoUrlIdentityKey(url, finds, frameId)));
    if (retainedWholeMediaUrls.length !== wholeMediaUrls.length) changed = true;
    if (retainedWholeMediaUrls.length > 0) {
      wholeMediaByFrame.set(frameId, retainedWholeMediaUrls);
    } else {
      wholeMediaByFrame.delete(frameId);
    }
  }

  const mediaSizesByFrame = finds.mediaSizesByFrame instanceof Map
    ? finds.mediaSizesByFrame
    : null;
  const mediaSizes = mediaSizesByFrame && mediaSizesByFrame.get(frameId);
  if (mediaSizes instanceof Map) {
    const availableSizeKeys = new Set();
    for (const url of retainedWholeMediaUrls) {
      availableSizeKeys.add(videoUrlIdentityKey(url, finds, frameId));
      availableSizeKeys.add(urlPathKey(url));
    }
    for (const key of mediaSizes.keys()) {
      if (!availableSizeKeys.has(key)) {
        mediaSizes.delete(key);
        changed = true;
      }
    }
    if (mediaSizes.size === 0) mediaSizesByFrame.delete(frameId);
  }
  return changed;
}

function hasManifestSniffedAfter(finds, frameId, sequence) {
  pruneExpiredAdaptiveQueryMarkers(finds, frameId);
  const urls = finds.sniffedByFrame instanceof Map
    ? finds.sniffedByFrame.get(frameId) || []
    : [];
  const sequences = sniffSequenceMapForFrame(finds, frameId);
  if (!sequences) return false;
  return urls.some((url) =>
    (sequences.get(videoUrlIdentityKey(url, finds, frameId)) || 0) > sequence);
}

function pruneExpiredRetiredFrames(finds, now = Date.now()) {
  if (!(finds.retiredFrames instanceof Map)) return false;
  let changed = false;
  for (const retired of finds.retiredFrames.values()) {
    if (
      !retired ||
      !Number.isFinite(retired.retiredAt) ||
      retired.retiredAt > now + 60_000 ||
      now - retired.retiredAt < RETIRED_FRAME_TTL_MS ||
      retired.expired === true
    ) continue;
    // Expiry hides retired content but retains its source identity and network
    // evidence. A late report must be able to prove that the same blob resumed.
    retired.expired = true;
    changed = true;
  }
  return changed;
}

function recordRetiredFrame(
  finds,
  frameId,
  source,
  previousVideos,
  lifecycleAt = Date.now(),
) {
  if (!(finds.retiredFrames instanceof Map)) finds.retiredFrames = new Map();
  const validSource = validLifecycleSource(source);
  const normalizedPreviousVideos = normalizeVideoReport(previousVideos);
  const existing = finds.retiredFrames.get(frameId);
  if (existing) {
    existing.source = existing.source || validSource;
    existing.videoCount = Math.max(
      Number.isInteger(existing.videoCount) ? existing.videoCount : 0,
      normalizedPreviousVideos.length,
    );
    if (!Array.isArray(existing.previousVideos) || existing.previousVideos.length === 0) {
      existing.previousVideos = normalizedPreviousVideos;
    }
    boundRetiredPreviousVideos(finds.retiredFrames);
    return false;
  }
  const eventTime = validLifecycleTime(lifecycleAt);
  finds.retiredFrames.set(frameId, {
    source: validSource,
    retiredAtSeq: retiredSequenceAt(finds, frameId, eventTime),
    retiredAt: Date.now(),
    videoCount: normalizedPreviousVideos.length,
    previousVideos: normalizedPreviousVideos,
    expired: false,
  });
  boundRetiredPreviousVideos(finds.retiredFrames);
  return true;
}

/// Keep retired player snapshots within the shared tab-wide video-item budget.
/// Newer frame retirements keep their context when the budget is exhausted.
function boundRetiredPreviousVideos(retiredFrames) {
  if (!(retiredFrames instanceof Map)) return;
  const newestFirst = [...retiredFrames.values()]
    .map((retired, index) => ({ retired, index }))
    .sort((left, right) =>
      (right.retired.retiredAt || 0) - (left.retired.retiredAt || 0) ||
      right.index - left.index
    );
  let remaining = MAX_VIDEO_ITEMS;
  for (const { retired } of newestFirst) {
    const previousVideos = normalizeVideoReport(retired.previousVideos);
    retired.previousVideos = previousVideos.slice(0, remaining);
    remaining -= retired.previousVideos.length;
  }
}

function videoResourceIdentity(video) {
  if (!video || typeof video !== "object") return null;
  if (video.blob === true) return validBlobUrl(video.blobUrl);
  if (typeof video.src === "string" && fitsGrabUrl(video.src)) return videoUrlIdentityKey(video.src);
  return null;
}

function preservedSniffsForOtherPlayers(finds, frameId, retired, currentVideos) {
  pruneExpiredAdaptiveQueryMarkers(finds, frameId);
  const previousVideos = Array.isArray(retired.previousVideos) ? retired.previousVideos : [];
  if (previousVideos.length < 2 || !Array.isArray(currentVideos)) return new Set();

  // Preserve a previous element only when its stable element id and resource
  // identity both survive in the new report.
  const retained = previousVideos.filter((previous) => {
    if (!Number.isSafeInteger(previous.elementId)) return false;
    const identity = videoResourceIdentity(previous);
    return identity !== null && currentVideos.some((current) =>
      current &&
      current.elementId === previous.elementId &&
      videoResourceIdentity(current) === identity
    );
  });
  if (retained.length === 0) return new Set();

  const manifests = sniffedManifestsForFrame(finds, frameId);
  const sniffTimes = sniffTimesForFrame(finds, frameId);
  const firstSeenTimes = sniffFirstSeenTimesForFrame(finds, frameId);
  const preserve = new Set();
  for (const url of manifests) {
    const owners = previousVideos.filter((video) =>
      attributedManifestUrlsForVideo(
        previousVideos,
        video,
        [url],
        sniffTimes,
        firstSeenTimes,
        finds,
        frameId,
      ).length === 1
    );
    if (owners.length === 1 && retained.includes(owners[0])) {
      preserve.add(videoUrlIdentityKey(url, finds, frameId));
    }
  }
  return preserve;
}

function resumeRetiredFrame(finds, frameId, videos) {
  const retired = finds.retiredFrames instanceof Map
    ? finds.retiredFrames.get(frameId)
    : null;
  if (!retired) return false;

  const sameBlobResumed =
    videos.length === 1 &&
    videos[0] &&
    videos[0].blob === true &&
    validBlobUrl(videos[0].blobUrl) !== null &&
    validBlobUrl(videos[0].blobUrl) === retired.source;
  const previousVideos = Array.isArray(retired.previousVideos)
    ? retired.previousVideos
    : [];
  const multiplePlayers =
    videos.length > 1 ||
    previousVideos.length > 1 ||
    (Number.isInteger(retired.videoCount) && retired.videoCount > 1);
  const hasNewManifest = hasManifestSniffedAfter(
    finds,
    frameId,
    retired.retiredAtSeq,
  );

  const expired = retired.expired === true || (
    Number.isFinite(retired.retiredAt) &&
    retired.retiredAt <= Date.now() + 60_000 &&
    Date.now() - retired.retiredAt >= RETIRED_FRAME_TTL_MS
  );
  // Same-blob resume retains its observations even after the normal grace
  // period. For a different source, preserve only manifests still uniquely
  // attributed to unchanged elements from the previous multi-player report.
  if (!sameBlobResumed && (expired || hasNewManifest || multiplePlayers)) {
    const preserveKeys = multiplePlayers
      ? preservedSniffsForOtherPlayers(finds, frameId, retired, videos)
      : new Set();
    removeFrameSniffsAtOrBefore(
      finds,
      frameId,
      retired.retiredAtSeq,
      preserveKeys,
    );
  }
  finds.retiredFrames.delete(frameId);
  return true;
}


/// DOM video sources may only be absolute HTTP(S) URLs. The browser content
/// script already applies this restriction; enforce it again at ingestion.
function validVideoSourceUrl(value) {
  return typeof value === "string" && fitsGrabUrl(value) && parseHttpUrl(value) !== null;
}

/// A requester origin saved with a sniffed playlist is untrusted: accept only
/// a canonical HTTP(S) origin within the URL byte bound.
function validSniffedOrigin(value) {
  if (typeof value !== "string" || !value || value.length > MAX_GRAB_URL_BYTES) {
    return false;
  }
  const parsed = parseHttpUrl(value);
  return parsed !== null && parsed.origin === value;
}

/// A blob URL is retained only as a short-lived element identity for matching
/// context-menu clicks. It is never included in a handoff to Grab.
/// Clean one page-reported or restored video entry, or null to drop it.
/// `seen` dedupes by resolved source/blob identity across the whole list.
function normalizeVideoItem(video, seen) {
  if (!video || typeof video !== "object") return null;
  const src = validVideoSourceUrl(video.src) ? video.src : null;
  const blobUrl = validBlobUrl(video.blobUrl);
  const elementId = Number.isSafeInteger(video.elementId) &&
      video.elementId > 0 && video.elementId <= MAX_VIDEO_ELEMENT_ID
    ? video.elementId
    : null;
  const blob = !src && video.blob === true;
  if (!src && !blob) return null;
  const identity = src || blobUrl || (
    blob && elementId !== null ? `blob:${elementId}` : null
  );
  if (identity && seen.has(identity)) return null;
  if (identity) seen.add(identity);
  const item = { src, blob };
  const title = boundedVideoTitle(video.title);
  if (title) item.title = title;
  if (blobUrl) item.blobUrl = blobUrl;
  const height = normalizedVideoHeight(video.height);
  if (height > 0) item.height = height;
  if (elementId !== null) item.elementId = elementId;
  if (
    Number.isFinite(video.loadStartedAt) &&
    video.loadStartedAt >= 0 &&
    video.loadStartedAt <= Date.now() + 60_000
  ) {
    item.loadStartedAt = video.loadStartedAt;
  }
  return item;
}

function normalizeVideoReport(rawVideos) {
  const input = Array.isArray(rawVideos) ? rawVideos.slice(0, MAX_VIDEO_ITEMS) : [];
  const out = [];
  const seen = new Set();
  for (const video of input) {
    if (out.length >= MAX_VIDEO_ITEMS) break;
    const item = normalizeVideoItem(video, seen);
    if (item) out.push(item);
  }
  return out;
}

// --- Caption candidates ----------------------------------------------------
//
// Captions are separate .vtt/.srt responses sniffed for the later handoff.
// Only metadata is kept here; response bodies are never fetched or stored.

function normalizeCaptionEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.url !== "string" || !fitsGrabUrl(entry.url)) return null;
  try {
    const parsed = new URL(entry.url);
    if (parsed.username || parsed.password) return null;
  } catch {
    return null;
  }
  if (!Number.isFinite(entry.observedAt) || entry.observedAt < 0) return null;
  return {
    url: entry.url,
    contentType: typeof entry.contentType === "string"
      ? entry.contentType.slice(0, MAX_CAPTION_CONTENT_TYPE_LENGTH) : "",
    observedAt: entry.observedAt,
    language: typeof entry.language === "string"
      ? entry.language.slice(0, MAX_CAPTION_LANGUAGE_LENGTH) : "",
    // Only ever set by the network sniffer for responses observed in the
    // recording frame itself; the handoff origin filter trusts exactly
    // this provenance (see captionSharesSourceOrigin in handoff.js).
    frameSniffed: entry.frameSniffed === true,
  };
}

/// Keep the newest unique caption URLs and return them in chronological order.
function newestCaptionEntries(entries, limit = MAX_CAPTIONS_PER_FRAME) {
  const byUrl = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const valid = normalizeCaptionEntry(entry);
    if (!valid) continue;
    const previous = byUrl.get(valid.url);
    if (!previous) {
      byUrl.set(valid.url, valid);
    } else {
      // Same merge rule as noteCaption: the newer observation wins, but a
      // language label or sniffed provenance from either note survives.
      const preferred = valid.observedAt >= previous.observedAt ? valid : previous;
      const other = preferred === valid ? previous : valid;
      byUrl.set(valid.url, {
        ...preferred,
        language: preferred.language || other.language,
        frameSniffed: preferred.frameSniffed || other.frameSniffed,
      });
    }
  }
  return [...byUrl.values()]
    .sort((left, right) => left.observedAt - right.observedAt)
    .slice(-limit);
}

/// Enforce both caption budgets in place, evicting the oldest observation
/// first. Shared by live sniffing and the defensive snapshot restore.
function boundCaptionsByFrame(captionsByFrame) {
  for (const [frameId, entries] of [...captionsByFrame]) {
    const valid = newestCaptionEntries(entries, MAX_CAPTIONS_PER_FRAME);
    if (valid.length) captionsByFrame.set(frameId, valid);
    else captionsByFrame.delete(frameId);
  }
  let total = 0;
  for (const entries of captionsByFrame.values()) total += entries.length;
  while (total > MAX_CAPTIONS_PER_TAB) {
    let oldestFrame = null;
    let oldestIndex = -1;
    let oldestAt = Infinity;
    for (const [frameId, entries] of captionsByFrame) {
      for (let index = 0; index < entries.length; index += 1) {
        if (entries[index].observedAt < oldestAt) {
          oldestAt = entries[index].observedAt;
          oldestFrame = frameId;
          oldestIndex = index;
        }
      }
    }
    if (oldestFrame === null) break;
    captionsByFrame.get(oldestFrame).splice(oldestIndex, 1);
    total -= 1;
  }
  for (const [frameId, entries] of [...captionsByFrame]) {
    if (entries.length === 0) captionsByFrame.delete(frameId);
  }
}

/// Record one sniffed caption response for a tab/frame. Returns true when the
/// bounded candidate list changed (so the caller can persist it).
/// Record one caption candidate. `trusted` marks provenance the handoff
/// origin filter exempts: an actual .vtt/.srt network response observed
/// in this frame, or a track named by a same-origin track-list config.
/// Page-supplied JSON naming a cross-origin URL is recorded untrusted and
/// stays subject to captionSharesSourceOrigin at handoff.
function noteCaption(tabId, frameId, url, contentType, observedAt, language, trusted = false) {
  if (!tabScope(tabId)) return false;
  const entry = normalizeCaptionEntry({
    url, contentType, observedAt, language, frameSniffed: trusted === true,
  });
  if (!entry) return false;
  const f = getOrCreateFinds(tabId);
  if (!(f.captionsByFrame instanceof Map)) f.captionsByFrame = new Map();
  const sourceFrame = Number.isInteger(frameId) && frameId >= 0 ? frameId : 0;
  if (!ensureTrackedFrameCapacity(f, sourceFrame)) return false;
  noteFrameActivity(f, sourceFrame, entry.observedAt);
  let entries = f.captionsByFrame.get(sourceFrame);
  if (!Array.isArray(entries)) f.captionsByFrame.set(sourceFrame, entries = []);
  const index = entries.findIndex((candidate) => candidate.url === entry.url);
  let changed = true;
  if (index >= 0) {
    const prior = entries[index];
    // Merge instead of replacing: a sniffed request for an opaque CDN URL
    // derives no language and must not erase the label a tracklist note
    // already recorded for the same file (and vice versa). Sniffed
    // provenance from either note is retained.
    const merged = {
      ...entry,
      language: entry.language || prior.language,
      frameSniffed: entry.frameSniffed || prior.frameSniffed,
    };
    changed = prior.contentType !== merged.contentType ||
      prior.observedAt !== merged.observedAt ||
      prior.language !== merged.language ||
      prior.frameSniffed !== merged.frameSniffed;
    entries[index] = merged;
  } else {
    entries.push(entry);
  }
  boundCaptionsByFrame(f.captionsByFrame);
  pruneUntrackedFrameActivity(f);
  return changed;
}

/// Defensive read of current caption candidates for a tab/frame, so later
/// handoff work sees only well-formed metadata (like the video find helpers).
function captionCandidatesForFrame(tabId, frameId = 0) {
  const f = videoFinds.get(tabId);
  if (!f || !(f.captionsByFrame instanceof Map)) return [];
  const sourceFrame = Number.isInteger(frameId) && frameId >= 0 ? frameId : 0;
  const entries = f.captionsByFrame.get(sourceFrame);
  if (!Array.isArray(entries)) return [];
  return newestCaptionEntries(entries, MAX_CAPTIONS_PER_FRAME);
}

/// Snapshot a per-frame map with shared frame and entry budgets. The mapper
/// keeps each map's specific validation and output shape; the helper handles
/// the common iteration, total budget, and frame-count cap.
function snapshotFrameMap(map, mapEntry, budget = Infinity) {
  const frames = [];
  const orderedEntries = [...(map || [])];
  const topFrameIndex = orderedEntries.findIndex(([frameId]) => frameId === 0);
  if (topFrameIndex > 0) {
    orderedEntries.unshift(orderedEntries.splice(topFrameIndex, 1)[0]);
  }

  let remaining = budget;
  for (const [frameId, entries] of orderedEntries) {
    if (remaining <= 0 || frames.length >= MAX_VIDEO_FRAMES) break;
    const out = mapEntry(frameId, entries || [], remaining);
    if (!Array.isArray(out) || out.length === 0) continue;
    frames.push([frameId, out]);
    remaining -= out.length;
  }
  return { frames, remaining };
}

function snapshotVideoEntries(_frameId, videos, remaining) {
  const out = [];
  const seen = new Set();
  for (const video of videos) {
    if (remaining <= out.length) break;
    const saved = normalizeVideoItem(video, seen);
    if (saved) out.push(saved);
  }
  return out;
}

function snapshotSniffedUrls(finds, frameId, urls, remaining) {
  const out = [];
  const seen = new Set();
  for (const url of urls) {
    if (out.length >= remaining) break;
    if (typeof url !== "string" || !fitsGrabUrl(url)) continue;
    const key = videoUrlIdentityKey(url, finds, frameId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

function snapshotKindEntries(_frameId, kinds, remaining) {
  const out = [];
  for (const [key, kind] of kinds) {
    if (
      out.length >= remaining ||
      typeof key !== "string" ||
      (!isManifestKind(kind) && kind !== "media")
    ) continue;
    out.push([key, kind]);
  }
  return out;
}

function snapshotMediaUrls(_frameId, urls) {
  const out = [];
  for (const url of urls) {
    if (out.length >= MAX_MEDIA_SNIFFS_PER_FRAME) break;
    if (typeof url === "string" && fitsGrabUrl(url)) out.push(url);
  }
  return out;
}

function snapshotWholeMediaUrls(finds, frameId, urls) {
  const available = finds.mediaByFrame instanceof Map
    ? finds.mediaByFrame.get(frameId) || []
    : [];
  const out = [];
  for (const url of urls) {
    if (out.length >= MAX_MEDIA_SNIFFS_PER_FRAME) break;
    if (
      typeof url === "string" &&
      fitsGrabUrl(url) &&
      available.includes(url) &&
      classifyStream(url, "") === "media" &&
      !isSegmentLikeVideoUrl(url)
    ) out.push(url);
  }
  return out;
}

function snapshotMediaSizes(finds, frameId, sizes) {
  const wholeUrls = finds.wholeMediaByFrame instanceof Map
    ? finds.wholeMediaByFrame.get(frameId) || []
    : [];
  const out = [];
  for (const [key, size] of sizes) {
    if (
      out.length >= MAX_MEDIA_SNIFFS_PER_FRAME ||
      typeof key !== "string" ||
      key.length > MAX_GRAB_URL_BYTES ||
      !Number.isSafeInteger(size) ||
      size < MIN_WHOLE_VIDEO_MEDIA_BYTES ||
      !wholeUrls.some((url) => videoUrlIdentityKey(url, finds, frameId) === key)
    ) continue;
    out.push([key, size]);
  }
  return out;
}

function snapshotSniffSequences(_frameId, sequences) {
  const out = [];
  for (const [key, sequence] of sequences) {
    if (
      out.length >= MAX_SNIFFS_PER_FRAME ||
      typeof key !== "string" ||
      key.length > MAX_GRAB_URL_BYTES ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0
    ) continue;
    out.push([key, sequence]);
  }
  return out;
}

function snapshotSniffTimes(_frameId, times) {
  const out = [];
  for (const [key, observedAt] of times) {
    if (
      out.length >= MAX_SNIFFS_PER_FRAME ||
      typeof key !== "string" ||
      key.length > MAX_GRAB_URL_BYTES ||
      !Number.isFinite(observedAt) ||
      observedAt < 0
    ) continue;
    out.push([key, observedAt]);
  }
  return out;
}

function snapshotRetiredFrames(finds) {
  boundRetiredPreviousVideos(finds.retiredFrames);
  const out = [];
  for (const [frameId, retired] of finds.retiredFrames || []) {
    if (out.length >= MAX_VIDEO_FRAMES) break;
    if (
      !Number.isInteger(frameId) ||
      frameId < 0 ||
      !retired ||
      !Number.isSafeInteger(retired.retiredAtSeq) ||
      retired.retiredAtSeq < 0 ||
      !Number.isFinite(retired.retiredAt)
    ) continue;
    out.push([frameId, {
      source: validLifecycleSource(retired.source),
      retiredAtSeq: retired.retiredAtSeq,
      retiredAt: retired.retiredAt,
      videoCount: Number.isInteger(retired.videoCount) && retired.videoCount >= 0
        ? Math.min(retired.videoCount, MAX_VIDEO_ITEMS)
        : 0,
      previousVideos: normalizeVideoReport(retired.previousVideos),
      expired: retired.expired === true,
    }]);
  }
  return out;
}

function snapshotCaptionEntries(_frameId, entries) {
  return newestCaptionEntries(entries, MAX_CAPTIONS_PER_FRAME);
}

function snapshotExpandedVideoFinds(finds) {
  const videoSnapshot = snapshotFrameMap(finds.frames, snapshotVideoEntries, MAX_VIDEO_ITEMS);
  const sniffedSnapshot = snapshotFrameMap(
    finds.sniffedByFrame,
    (frameId, urls, remaining) => snapshotSniffedUrls(finds, frameId, urls, remaining),
    MAX_VIDEO_ITEMS,
  );
  const kindsSnapshot = snapshotFrameMap(finds.kindsByFrame, snapshotKindEntries, MAX_VIDEO_KIND_ENTRIES);
  const mediaSnapshot = snapshotFrameMap(finds.mediaByFrame, snapshotMediaUrls);
  const wholeMediaSnapshot = snapshotFrameMap(
    finds.wholeMediaByFrame,
    (frameId, urls) => snapshotWholeMediaUrls(finds, frameId, urls),
  );
  const mediaSizesSnapshot = snapshotFrameMap(
    finds.mediaSizesByFrame,
    (frameId, sizes) => snapshotMediaSizes(finds, frameId, sizes),
  );
  const sniffSequencesSnapshot = snapshotFrameMap(finds.sniffSequencesByFrame, snapshotSniffSequences);
  const sniffTimesSnapshot = snapshotFrameMap(finds.sniffTimesByFrame, snapshotSniffTimes);
  const sniffFirstSeenSnapshot = snapshotFrameMap(finds.sniffFirstSeenByFrame, snapshotSniffTimes);
  const retiredFrames = snapshotRetiredFrames(finds);
  const captionsSnapshot = snapshotFrameMap(
    finds.captionsByFrame instanceof Map ? finds.captionsByFrame : [],
    snapshotCaptionEntries,
  );

  return {
    frames: videoSnapshot.frames,
    sniffedFrames: sniffedSnapshot.frames,
    mediaFrames: mediaSnapshot.frames,
    wholeMediaFrames: wholeMediaSnapshot.frames,
    mediaSizesFrames: mediaSizesSnapshot.frames,
    captionsFrames: captionsSnapshot.frames,
    kindsFrames: kindsSnapshot.frames,
    sniffSequences: sniffSequencesSnapshot.frames,
    sniffTimes: sniffTimesSnapshot.frames,
    sniffFirstSeen: sniffFirstSeenSnapshot.frames,
    sniffSequence: Number.isSafeInteger(finds.sniffSequence) && finds.sniffSequence >= 0
      ? finds.sniffSequence
      : 0,
    retiredFrames,
    title: typeof finds.title === "string" ? finds.title.slice(0, MAX_VIDEO_TITLE_LENGTH) : "",
  };
}

/// Maximum serialized snapshot size for one tab.
const MAX_VIDEO_STATE_SNAPSHOT_BYTES = 256 * 1024;

/// Compact all sniff-related maps into a single URL-keyed observation tuple:
/// [url, flags, kind, sequence, observedAt, firstSeenAt, wholeMediaSize].
/// flags: 1 = manifest sniff, 2 = media sniff, 4 = whole-file media candidate.
function compactVideoObservations(snapshot, finds) {
  const byFrame = new Map();
  const ensure = (frameId, url) => {
    if (!Number.isInteger(frameId) || frameId < 0 ||
        typeof url !== "string" || !fitsGrabUrl(url)) return null;
    let records = byFrame.get(frameId);
    if (!records) byFrame.set(frameId, records = new Map());
    const key = videoUrlIdentityKey(url, finds, frameId);
    let record = records.get(key);
    if (!record) {
      record = [url, 0, null, null, null, null, null];
      records.set(key, record);
    } else {
      // Keep the most recently observed auth-token variant without changing
      // the stable resource identity or duplicating the URL in metadata maps.
      record[0] = url;
    }
    return record;
  };
  const mark = (pairs, flag) => {
    for (const [frameId, urls] of pairs) {
      for (const url of urls) {
        const record = ensure(frameId, url);
        if (record) record[1] |= flag;
      }
    }
  };
  mark(snapshot.sniffedFrames, 1);
  mark(snapshot.mediaFrames, 2);
  mark(snapshot.wholeMediaFrames, 4);

  const find = (frameId, key) => {
    const records = byFrame.get(frameId);
    return records ? records.get(key) || null : null;
  };
  const attach = (pairs, index, valid) => {
    for (const [frameId, entries] of pairs) {
      for (const [key, value] of entries) {
        const record = find(frameId, key);
        if (record && valid(value, record)) record[index] = value;
      }
    }
  };
  attach(snapshot.kindsFrames, 2, (value) =>
    isManifestKind(value) || value === "media");
  attach(snapshot.sniffSequences, 3, (value) =>
    Number.isSafeInteger(value) && value >= 0);
  attach(snapshot.sniffTimes, 4, (value) =>
    Number.isFinite(value) && value >= 0);
  attach(snapshot.sniffFirstSeen, 5, (value) =>
    Number.isFinite(value) && value >= 0);
  attach(snapshot.mediaSizesFrames, 6, (value, record) =>
    (record[1] & 4) !== 0 &&
    Number.isSafeInteger(value) &&
    value >= MIN_WHOLE_VIDEO_MEDIA_BYTES);

  // A requester origin rides on its URL's observation record: the snapshot size
  // eviction then drops the origin together with the URL it authorizes.
  if (finds.sniffedUrlOriginsByFrame instanceof Map) {
    for (const [frameId, origins] of finds.sniffedUrlOriginsByFrame) {
      if (!(origins instanceof Map)) continue;
      for (const [url, origin] of origins) {
        if (!validSniffedOrigin(origin)) continue;
        const record = find(frameId, videoUrlIdentityKey(url, finds, frameId));
        // Exact URL only: a rekeyed sibling with the same identity must not
        // inherit this origin.
        if (record && record[0] === url) record[7] = origin;
      }
    }
  }

  const observations = [];
  for (const [frameId, records] of byFrame) {
    const out = [...records.values()].filter((record) => record[1] !== 0);
    if (out.length) observations.push([frameId, out]);
  }
  return observations;
}

function videoStateSnapshotByteLength(snapshot) {
  return utf8Bytes(JSON.stringify(snapshot));
}

/// Evict the oldest candidates in stable child-frame-first, oldest-observation
/// order. The caller owns the collection-specific removal operation.
function evictOldest(candidates, remove, fraction) {
  if (candidates.length === 0) return 0;
  candidates.sort((a, b) =>
    Number(a.frameId === 0) - Number(b.frameId === 0) ||
    a.observedAt - b.observedAt);
  const count = Math.max(1, Math.ceil(candidates.length * Math.min(0.5, fraction)));
  remove(candidates.slice(0, count));
  return count;
}

/// Remove old, page-controlled records until the complete serialized object
/// fits the per-tab budget. Preserve the top frame and retirement markers as
/// long as possible; old child-frame observations go first.
function fitVideoStateSnapshot(snapshot) {
  let size = videoStateSnapshotByteLength(snapshot);
  if (size > MAX_VIDEO_STATE_SNAPSHOT_BYTES && snapshot.rotatingQueryParams.length > 0) {
    snapshot.rotatingQueryParams = [];
    size = videoStateSnapshotByteLength(snapshot);
  }
  // Keep percentage rounding unchanged: at least one percent is evicted each
  // pass, capped at half of the remaining candidates.
  const overageFraction = () => Math.max(
    1,
    Math.ceil(Math.max(1, size - MAX_VIDEO_STATE_SNAPSHOT_BYTES) /
      Math.max(1, size) * 100),
  ) / 100;

  while (size > MAX_VIDEO_STATE_SNAPSHOT_BYTES) {
    const candidates = [];
    for (const [frameId, records] of snapshot.observations) {
      for (const record of records) {
        candidates.push({
          frameId,
          record,
          observedAt: Number.isFinite(record[5]) ? record[5]
            : Number.isFinite(record[4]) ? record[4]
            : Number.isSafeInteger(record[3]) ? record[3] : 0,
        });
      }
    }
    if (candidates.length === 0) break;
    evictOldest(candidates, (oldest) => {
      const removed = new Set(oldest.map((entry) => entry.record));
      snapshot.observations = snapshot.observations
        .map(([frameId, records]) => [frameId, records.filter((record) => !removed.has(record))])
        .filter(([, records]) => records.length > 0);
    }, overageFraction());
    size = videoStateSnapshotByteLength(snapshot);
  }

  while (size > MAX_VIDEO_STATE_SNAPSHOT_BYTES) {
    const candidates = [];
    for (const [frameId, retired] of snapshot.retiredFrames) {
      for (let index = 0; index < retired.previousVideos.length; index += 1) {
        const video = retired.previousVideos[index];
        candidates.push({
          frameId,
          retired,
          index,
          observedAt: Number.isFinite(video.loadStartedAt) ? video.loadStartedAt : 0,
        });
      }
    }
    if (candidates.length === 0) break;
    evictOldest(candidates, (oldest) => {
      const removed = new Map();
      for (const item of oldest) {
        let indexes = removed.get(item.retired);
        if (!indexes) removed.set(item.retired, indexes = new Set());
        indexes.add(item.index);
      }
      for (const [retired, indexes] of removed) {
        retired.previousVideos = retired.previousVideos.filter((_, index) => !indexes.has(index));
      }
    }, overageFraction());
    size = videoStateSnapshotByteLength(snapshot);
  }

  while (size > MAX_VIDEO_STATE_SNAPSHOT_BYTES) {
    const candidates = [];
    for (const [frameId, videos] of snapshot.frames) {
      for (let index = 0; index < videos.length; index += 1) {
        const video = videos[index];
        candidates.push({
          frameId,
          index,
          observedAt: Number.isFinite(video.loadStartedAt) ? video.loadStartedAt : 0,
        });
      }
    }
    if (candidates.length === 0) break;
    evictOldest(candidates, (oldest) => {
      const removed = new Map();
      for (const item of oldest) {
        let indexes = removed.get(item.frameId);
        if (!indexes) removed.set(item.frameId, indexes = new Set());
        indexes.add(item.index);
      }
      snapshot.frames = snapshot.frames
        .map(([frameId, videos]) => [
          frameId,
          videos.filter((_, index) => !(removed.get(frameId) || new Set()).has(index)),
        ])
        .filter(([, videos]) => videos.length > 0);
    }, overageFraction());
    size = videoStateSnapshotByteLength(snapshot);
  }

  if (size > MAX_VIDEO_STATE_SNAPSHOT_BYTES) {
    snapshot.retiredFrames = snapshot.retiredFrames.map(([frameId, retired]) => [
      frameId,
      { ...retired, previousVideos: [] },
    ]);
    size = videoStateSnapshotByteLength(snapshot);
  }
  if (size > MAX_VIDEO_STATE_SNAPSHOT_BYTES) {
    snapshot.retiredFrames = [];
    snapshot.frames = [];
    snapshot.observations = [];
    snapshot.title = "";
  }
  return snapshot;
}

function snapshotRotatingQueryParams(finds) {
  const entries = [];
  const now = Date.now();
  for (const [frameId, paths] of finds.rotatingQueryParamsByFrame || []) {
    if (entries.length >= MAX_VIDEO_FRAMES) break;
    const pathEntries = [];
    for (const [pathKey, parameters] of paths || []) {
      if (pathEntries.length >= MAX_MANIFESTS_PER_FRAME) break;
      if (
        typeof pathKey !== "string" ||
        pathKey.length > MAX_GRAB_URL_BYTES ||
        !(parameters instanceof Map)
      ) continue;
      const active = [];
      for (const [name, expiresAt] of parameters) {
        if (
          typeof name === "string" &&
          name.length > 0 &&
          name.length <= 128 &&
          Number.isFinite(expiresAt) &&
          expiresAt > now
        ) active.push([name, expiresAt]);
      }
      if (active.length) {
        pathEntries.push([pathKey, active.slice(0, ADAPTIVE_QUERY_PARAMETER_LIMIT)]);
      }
    }
    if (pathEntries.length) entries.push([frameId, pathEntries]);
  }
  return entries;
}

function restoreRotatingQueryParams(entries) {
  const restored = new Map();
  const now = Date.now();
  for (const pair of Array.isArray(entries) ? entries : []) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !Number.isInteger(pair[0]) ||
      pair[0] < 0 ||
      restored.has(pair[0]) ||
      restored.size >= MAX_VIDEO_FRAMES ||
      !Array.isArray(pair[1])
    ) continue;
    const paths = new Map();
    for (const pathEntry of pair[1].slice(0, MAX_MANIFESTS_PER_FRAME)) {
      if (
        !Array.isArray(pathEntry) ||
        pathEntry.length !== 2 ||
        typeof pathEntry[0] !== "string" ||
        !Array.isArray(pathEntry[1])
      ) continue;
      let parsed;
      try {
        parsed = new URL(pathEntry[0]);
      } catch {
        continue;
      }
      const pathKey = parsed.origin + parsed.pathname;
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        parsed.search ||
        parsed.hash ||
        parsed.username ||
        parsed.password ||
        pathKey !== pathEntry[0]
      ) continue;
      const parameters = new Map();
      for (const entry of pathEntry[1].slice(0, ADAPTIVE_QUERY_PARAMETER_LIMIT)) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [name, expiresAt] = entry;
        if (
          typeof name !== "string" ||
          name.length === 0 ||
          name.length > 128 ||
          !Number.isFinite(expiresAt) ||
          expiresAt <= now ||
          expiresAt > now + ADAPTIVE_QUERY_VARIANT_WINDOW_MS * 2
        ) continue;
        parameters.set(name, expiresAt);
      }
      if (parameters.size) paths.set(pathKey, parameters);
    }
    if (paths.size) restored.set(pair[0], paths);
  }
  return restored;
}

function snapshotVideoFinds(finds) {
  for (const frameId of trackedFrameIds(finds)) {
    pruneExpiredAdaptiveQueryMarkers(finds, frameId);
  }
  const expanded = snapshotExpandedVideoFinds(finds);
  const snapshot = {
    version: 3,
    frames: expanded.frames,
    observations: compactVideoObservations(expanded, finds),
    captions: expanded.captionsFrames,
    sniffSequence: expanded.sniffSequence,
    retiredFrames: expanded.retiredFrames,
    rotatingQueryParams: snapshotRotatingQueryParams(finds),
    title: expanded.title,
    savedAt: Date.now(),
  };
  return fitVideoStateSnapshot(snapshot);
}

/// Expand v3 observations into the internal frame-map shape used by restore.
/// The existing restore pipeline then applies its per-frame, per-item, URL,
/// and metadata validation before publishing state.
function expandCompactVideoSnapshot(saved) {
  const expanded = {
    ...saved,
    rotatingQueryParamsByFrame: restoreRotatingQueryParams(saved.rotatingQueryParams),
    sniffedFrames: [],
    mediaFrames: [],
    wholeMediaFrames: [],
    mediaSizesFrames: [],
    kindsFrames: [],
    sniffSequences: [],
    sniffTimes: [],
    sniffFirstSeen: [],
  };
  const sniffed = new Map();
  const media = new Map();
  const whole = new Map();
  const sizes = new Map();
  const kinds = new Map();
  const sequences = new Map();
  const times = new Map();
  const firstSeen = new Map();
  const origins = new Map();
  const seenFrames = new Set();
  let remainingSniffed = MAX_VIDEO_ITEMS;
  let remainingMedia = MAX_VIDEO_FRAMES * MAX_MEDIA_SNIFFS_PER_FRAME;
  let remainingWhole = MAX_VIDEO_FRAMES * MAX_MEDIA_SNIFFS_PER_FRAME;
  let remainingKinds = MAX_VIDEO_KIND_ENTRIES;
  // Keep the protected top frame ahead of child frames when applying the
  // shared manifest budget. Preserve the saved order within each group.
  const observationPairs = Array.isArray(saved.observations) ? saved.observations : [];
  const orderedObservationPairs = [
    ...observationPairs.filter((pair) => Array.isArray(pair) && pair[0] === 0),
    ...observationPairs.filter((pair) => !Array.isArray(pair) || pair[0] !== 0),
  ];
  for (const pair of orderedObservationPairs) {
    if (
      !Array.isArray(pair) || pair.length !== 2 ||
      !Number.isInteger(pair[0]) || pair[0] < 0 ||
      !Array.isArray(pair[1]) || seenFrames.has(pair[0]) ||
      seenFrames.size >= MAX_VIDEO_FRAMES
    ) continue;
    const frameId = pair[0];
    seenFrames.add(frameId);
    let frameSniffed = 0;
    let frameMedia = 0;
    let frameWhole = 0;
    const seenUrls = new Set();

    for (const entry of pair[1].slice(0, MAX_SNIFFS_PER_FRAME)) {
      if (
        !Array.isArray(entry) || (entry.length !== 7 && entry.length !== 8) ||
        typeof entry[0] !== "string" || !fitsGrabUrl(entry[0]) ||
        !Number.isInteger(entry[1]) || entry[1] <= 0 || entry[1] > 7
      ) continue;
      const [url, flags, kind, sequence, observedAt, firstSeenAt, size] = entry;
      const key = videoUrlIdentityKey(url, expanded, frameId);
      if (seenUrls.has(key)) continue;
      seenUrls.add(key);

      if (flags & 1) {
        if (remainingSniffed > 0 && frameSniffed < MAX_MANIFESTS_PER_FRAME) {
          setFrame(sniffed, frameId).push(url);
          remainingSniffed -= 1;
          frameSniffed += 1;
          // The origin is validated again on restore, together with its URL.
          if (validSniffedOrigin(entry[7])) {
            setFrame(origins, frameId).push([url, entry[7]]);
          }
        }
      }
      if (flags & 2) {
        if (remainingMedia > 0 && frameMedia < MAX_MEDIA_SNIFFS_PER_FRAME) {
          setFrame(media, frameId).push(url);
          remainingMedia -= 1;
          frameMedia += 1;
        }
      }
      if (flags & 4) {
        if (
          (flags & 2) !== 0 && remainingWhole > 0 &&
          frameWhole < MAX_MEDIA_SNIFFS_PER_FRAME &&
          classifyStream(url, "") === "media" &&
          !isSegmentLikeVideoUrl(url) &&
          Number.isSafeInteger(size) && size >= MIN_WHOLE_VIDEO_MEDIA_BYTES
        ) {
          setFrame(whole, frameId).push(url);
          setFrame(sizes, frameId).push([key, size]);
          remainingWhole -= 1;
          frameWhole += 1;
        }
      }
      if (isManifestKind(kind) || kind === "media") {
        if (remainingKinds > 0) {
          setFrame(kinds, frameId).push([key, kind]);
          remainingKinds -= 1;
        }
      }
      if (Number.isSafeInteger(sequence) && sequence >= 0) {
        setFrame(sequences, frameId).push([key, sequence]);
        expanded.sniffSequence = Math.max(expanded.sniffSequence || 0, sequence);
      }
      if (Number.isFinite(observedAt) && observedAt >= 0) {
        setFrame(times, frameId).push([key, observedAt]);
      }
      if (Number.isFinite(firstSeenAt) && firstSeenAt >= 0) {
        setFrame(firstSeen, frameId).push([key, firstSeenAt]);
      }
    }
  }

  const toPairs = (map) => [...map].map(([frameId, entries]) => [frameId, entries]);
  expanded.sniffedFrames = toPairs(sniffed);
  expanded.mediaFrames = toPairs(media);
  expanded.wholeMediaFrames = toPairs(whole);
  expanded.mediaSizesFrames = toPairs(sizes);
  expanded.kindsFrames = toPairs(kinds);
  expanded.sniffSequences = toPairs(sequences);
  expanded.sniffTimes = toPairs(times);
  expanded.sniffFirstSeen = toPairs(firstSeen);
  expanded.sniffedUrlOrigins = toPairs(origins);
  return expanded;
}

/// Restores one snapshot list of [frameId, payload] pairs into a Map,
/// skipping malformed or duplicate frames and stopping at the frame budget.
/// `parse` returns the value to store, or null to drop the frame.
function restoreFrameMap(saved, key, parse) {
  const out = new Map();
  for (const pair of Array.isArray(saved[key]) ? saved[key] : []) {
    if (out.size >= MAX_VIDEO_FRAMES) break;
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !Number.isInteger(pair[0]) ||
      pair[0] < 0 ||
      !Array.isArray(pair[1]) ||
      out.has(pair[0])
    ) continue;
    const value = parse(pair[0], pair[1]);
    if (value !== null) out.set(pair[0], value);
  }
  return out;
}

/// Restores a stored URL list, keeping valid unique paths up to `limit`.
function restoreUrls(candidates, limit, accept = () => true, finds = null, frameId = null) {
  const urls = [];
  const seen = new Set();
  for (const url of candidates) {
    if (urls.length >= limit) break;
    if (typeof url !== "string" || !fitsGrabUrl(url) || !accept(url)) continue;
    const identity = videoUrlIdentityKey(url, finds, frameId);
    if (seen.has(identity)) continue;
    seen.add(identity);
    urls.push(url);
  }
  return urls;
}

/// Restores [urlPathKey, value] entries into a Map, keeping up to `limit`
/// entries whose value passes `valid`.
function restoreKeyedValues(candidates, limit, valid) {
  const out = new Map();
  for (const entry of candidates) {
    if (out.size >= limit) break;
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      entry[0].length > MAX_GRAB_URL_BYTES ||
      !valid(entry[1], entry[0])
    ) continue;
    out.set(entry[0], entry[1]);
  }
  return out;
}

/// Re-key one frame's URL lists and metadata from a supplied previous identity
/// to the identity currently selected by videoUrlIdentityKey.
function rekeyRestoredVideoMetadata(map, urlsForFrame, finds) {
  if (!(map instanceof Map)) return;
  for (const [frameId, values] of map) {
    if (!(values instanceof Map)) continue;
    const urls = urlsForFrame(frameId);
    const migrated = new Map();
    for (const [key, value] of values) {
      const url = urls.find((candidate) => videoUrlIdentityKey(candidate, finds, frameId) === key);
      migrated.set(url ? videoUrlIdentityKey(url, finds, frameId) : key, value);
    }
    map.set(frameId, migrated);
  }
}

/// Select at most MAX_VIDEO_FRAMES from a saved snapshot, retaining frame 0
/// even when it appears after child frames in older snapshots.
function selectSavedFrames(saved) {
  const savedFrames = [];
  const seenFrameIds = new Set();
  for (const pair of Array.isArray(saved.frames) ? saved.frames : []) {
    if (!Array.isArray(pair) || pair.length !== 2 ||
        !Number.isInteger(pair[0]) || pair[0] < 0 ||
        !Array.isArray(pair[1]) || seenFrameIds.has(pair[0])) continue;
    if (pair[0] === 0) {
      if (savedFrames.length >= MAX_VIDEO_FRAMES) {
        const oldestNonTop = savedFrames.findIndex(([id]) => id !== 0);
        if (oldestNonTop >= 0) {
          const [removed] = savedFrames.splice(oldestNonTop, 1);
          seenFrameIds.delete(removed[0]);
        }
      }
      if (savedFrames.length < MAX_VIDEO_FRAMES) {
        savedFrames.unshift(pair);
        seenFrameIds.add(0);
      }
    } else if (savedFrames.length < MAX_VIDEO_FRAMES) {
      savedFrames.push(pair);
      seenFrameIds.add(pair[0]);
    }
    if (savedFrames.length >= MAX_VIDEO_FRAMES && seenFrameIds.has(0)) break;
  }
  return savedFrames;
}

function restoreSavedVideoFrames(savedFrames) {
  const frames = new Map();
  let remaining = MAX_VIDEO_ITEMS;
  for (const [frameId, savedVideos] of savedFrames) {
    if (remaining <= 0) break;
    if (!frames.has(frameId) && frames.size >= MAX_VIDEO_FRAMES) continue;
    const videos = [];
    const seen = new Set();
    for (const video of savedVideos.slice(0, MAX_VIDEO_ITEMS)) {
      if (remaining <= 0) continue;
      const item = normalizeVideoItem(video, seen);
      if (!item) continue;
      videos.push(item);
      remaining -= 1;
    }
    if (videos.length) frames.set(frameId, videos);
  }
  return frames;
}

function restoreSniffMaps(saved) {
  let remainingSniffed = MAX_VIDEO_ITEMS;
  const sniffedByFrame = restoreFrameMap(saved, "sniffedFrames", (frameId, entries) => {
    const urls = restoreUrls(entries.slice(0, MAX_VIDEO_ITEMS), remainingSniffed, undefined, saved, frameId);
    remainingSniffed -= urls.length;
    return urls.length ? urls : null;
  });

  // Origins are persisted beside their playlist URL. Restore only canonical
  // HTTP(S) origins for URLs that survived the sniffed-URL restore; anything
  // else is dropped, leaving the requester unknown and the fetch refused.
  const sniffedUrlOriginsByFrame = restoreFrameMap(saved, "sniffedUrlOrigins", (frameId, entries) => {
    const available = new Set(sniffedByFrame.get(frameId) || []);
    const origins = new Map();
    for (const entry of entries.slice(0, MAX_MANIFESTS_PER_FRAME)) {
      if (origins.size >= MAX_MANIFESTS_PER_FRAME) break;
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        !available.has(entry[0]) ||
        !validSniffedOrigin(entry[1])
      ) continue;
      origins.set(entry[0], entry[1]);
    }
    return origins.size ? origins : null;
  });

  let remainingKinds = MAX_VIDEO_KIND_ENTRIES;
  const kindsByFrame = restoreFrameMap(saved, "kindsFrames", (frameId, entries) => {
    const kinds = restoreKeyedValues(
      entries.slice(0, MAX_VIDEO_KIND_ENTRIES),
      remainingKinds,
      (value) => isManifestKind(value) || value === "media",
    );
    remainingKinds -= kinds.size;
    return kinds.size ? kinds : null;
  });

  let remainingMedia = MAX_VIDEO_FRAMES * MAX_MEDIA_SNIFFS_PER_FRAME;
  const mediaByFrame = restoreFrameMap(saved, "mediaFrames", (frameId, entries) => {
    const urls = restoreUrls(entries.slice(0, MAX_MEDIA_SNIFFS_PER_FRAME), remainingMedia, undefined, saved, frameId);
    remainingMedia -= urls.length;
    return urls.length ? urls : null;
  });

  let remainingWholeMedia = MAX_VIDEO_FRAMES * MAX_MEDIA_SNIFFS_PER_FRAME;
  const wholeMediaByFrame = restoreFrameMap(saved, "wholeMediaFrames", (frameId, entries) => {
    const available = new Set(mediaByFrame.get(frameId) || []);
    const urls = restoreUrls(
      entries.slice(0, MAX_MEDIA_SNIFFS_PER_FRAME),
      remainingWholeMedia,
      (url) =>
        available.has(url) &&
        classifyStream(url, "") === "media" &&
        !isSegmentLikeVideoUrl(url),
      saved,
      frameId,
    );
    remainingWholeMedia -= urls.length;
    return urls.length ? urls : null;
  });

  const mediaSizesByFrame = restoreFrameMap(saved, "mediaSizesFrames", (frameId, entries) => {
    const wholeKeys = new Set((wholeMediaByFrame.get(frameId) || []).flatMap((url) => [
      urlPathKey(url), videoUrlIdentityKey(url, saved, frameId),
    ]));
    const sizes = restoreKeyedValues(
      entries.slice(0, MAX_MEDIA_SNIFFS_PER_FRAME),
      MAX_MEDIA_SNIFFS_PER_FRAME,
      (value, key) =>
        Number.isSafeInteger(value) &&
        value >= MIN_WHOLE_VIDEO_MEDIA_BYTES &&
        wholeKeys.has(key),
    );
    return sizes.size ? sizes : null;
  });

  const captionsByFrame = restoreFrameMap(saved, "captions", (_frameId, entries) => {
    const captions = newestCaptionEntries(entries, MAX_CAPTIONS_PER_FRAME);
    return captions.length ? captions : null;
  });
  boundCaptionsByFrame(captionsByFrame);

  return {
    sniffedByFrame,
    sniffedUrlOriginsByFrame,
    kindsByFrame,
    mediaByFrame,
    wholeMediaByFrame,
    mediaSizesByFrame,
    captionsByFrame,
  };
}

/// Restore sequence numbers and lifecycle timestamps from compact observations.
function restoreSniffMetadata(saved, sniffedByFrame, mediaByFrame) {
  let sniffSequence =
    Number.isSafeInteger(saved.sniffSequence) && saved.sniffSequence >= 0
      ? saved.sniffSequence
      : 0;
  const sniffSequencesByFrame = restoreFrameMap(saved, "sniffSequences", (frameId, entries) => {
    const sequences = restoreKeyedValues(
      entries.slice(0, MAX_MANIFESTS_PER_FRAME + MAX_MEDIA_SNIFFS_PER_FRAME),
      MAX_MANIFESTS_PER_FRAME + MAX_MEDIA_SNIFFS_PER_FRAME,
      (value) => Number.isSafeInteger(value) && value >= 0,
    );
    for (const value of sequences.values()) {
      sniffSequence = Math.max(sniffSequence, value);
    }
    return sequences.size ? sequences : null;
  });

  const sniffTimesByFrame = restoreFrameMap(saved, "sniffTimes", (frameId, entries) => {
    const times = restoreKeyedValues(
      entries.slice(0, MAX_MANIFESTS_PER_FRAME + MAX_MEDIA_SNIFFS_PER_FRAME),
      MAX_MANIFESTS_PER_FRAME + MAX_MEDIA_SNIFFS_PER_FRAME,
      (value) => Number.isFinite(value) && value >= 0,
    );
    return times.size ? times : null;
  });
  const sniffFirstSeenByFrame = restoreFrameMap(saved, "sniffFirstSeen", (frameId, entries) => {
    const available = new Set([
      ...(sniffedByFrame.get(frameId) || []),
      ...(mediaByFrame.get(frameId) || []),
    ].map((url) => videoUrlIdentityKey(url, saved, frameId)));
    const times = restoreKeyedValues(
      entries.slice(0, MAX_MANIFESTS_PER_FRAME + MAX_MEDIA_SNIFFS_PER_FRAME),
      MAX_MANIFESTS_PER_FRAME + MAX_MEDIA_SNIFFS_PER_FRAME,
      (value, key) => available.has(key) && Number.isFinite(value) && value >= 0,
    );
    return times.size ? times : null;
  });

  return { sniffSequence, sniffSequencesByFrame, sniffTimesByFrame, sniffFirstSeenByFrame };
}

function restoreRetiredFrames(saved, sniffSequence) {
  const retiredFrames = new Map();
  for (const pair of Array.isArray(saved.retiredFrames) ? saved.retiredFrames : []) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !Number.isInteger(pair[0]) ||
      pair[0] < 0 ||
      !pair[1] ||
      !Number.isSafeInteger(pair[1].retiredAtSeq) ||
      pair[1].retiredAtSeq < 0 ||
      !Number.isFinite(pair[1].retiredAt) ||
      retiredFrames.size >= MAX_VIDEO_FRAMES
    ) continue;
    retiredFrames.set(pair[0], {
      source: validLifecycleSource(pair[1].source),
      retiredAtSeq: Math.min(pair[1].retiredAtSeq, sniffSequence),
      retiredAt: pair[1].retiredAt,
      videoCount: Number.isInteger(pair[1].videoCount) && pair[1].videoCount >= 0
        ? Math.min(pair[1].videoCount, MAX_VIDEO_ITEMS)
        : 0,
      previousVideos: normalizeVideoReport(pair[1].previousVideos),
      expired: pair[1].expired === true,
    });
  }
  boundRetiredPreviousVideos(retiredFrames);
  return retiredFrames;
}

function publishRestoredVideoFinds(tabId, saved, restored) {
  const urlsForFrame = (frameId) => [
    ...(restored.sniffedByFrame.get(frameId) || []),
    ...(restored.mediaByFrame.get(frameId) || []),
    ...(restored.wholeMediaByFrame.get(frameId) || []),
  ];
  rekeyRestoredVideoMetadata(restored.kindsByFrame, urlsForFrame, saved);
  rekeyRestoredVideoMetadata(restored.mediaSizesByFrame, urlsForFrame, saved);
  rekeyRestoredVideoMetadata(restored.sniffSequencesByFrame, urlsForFrame, saved);
  rekeyRestoredVideoMetadata(restored.sniffTimesByFrame, urlsForFrame, saved);
  rekeyRestoredVideoMetadata(restored.sniffFirstSeenByFrame, urlsForFrame, saved);

  const finds = {
    ...Object.fromEntries(FRAME_MAP_KEYS.map((key) => [
      key,
      key === "rotatingQueryParamsByFrame"
        ? saved.rotatingQueryParamsByFrame instanceof Map
          ? saved.rotatingQueryParamsByFrame
          : new Map()
        : restored[key],
    ])),
    sniffSequence: restored.sniffSequence,
    title: typeof saved.title === "string" ? saved.title.slice(0, MAX_VIDEO_TITLE_LENGTH) : "",
  };
  videoFinds.set(tabId, finds);
  // One budget covers every tracked frame, whatever map it lives in.
  pruneTrackedFrames(finds);
}

async function restoreVideoFinds(tabId) {
  if (!tabScope(tabId) || restoredVideoFinds.has(tabId)) return;
  const current = restoringVideoFinds.get(tabId);
  if (current) {
    await current;
    return;
  }
  const restoring = (async () => {
    try {
      const queued = videoStateWrites.get(tabId);
      if (queued) await queued.catch(() => {});
      const key = videoStateKey(tabId);
      const result = await chrome.storage.session.get(key);
      if (restoredVideoFinds.has(tabId)) return;
      const rawSaved = result && result[key];
      if (!rawSaved || typeof rawSaved !== "object" || rawSaved.version !== 3) return;
      const saved = expandCompactVideoSnapshot(rawSaved);
      const frames = restoreSavedVideoFrames(selectSavedFrames(saved));
      const sniffMaps = restoreSniffMaps(saved);
      const sniffMetadata = restoreSniffMetadata(
        saved,
        sniffMaps.sniffedByFrame,
        sniffMaps.mediaByFrame,
      );
      const retiredFrames = restoreRetiredFrames(saved, sniffMetadata.sniffSequence);
      publishRestoredVideoFinds(tabId, saved, {
        frames,
        ...sniffMaps,
        ...sniffMetadata,
        retiredFrames,
      });
    } catch {
      // Session storage may be unavailable; fresh reports can still recover.
    } finally {
      restoredVideoFinds.add(tabId);
      restoringVideoFinds.delete(tabId);
    }
  })();
  restoringVideoFinds.set(tabId, restoring);
  await restoring;
}

async function flushPendingVideoFinds(tabId, pending) {
  if (pendingVideoStatePersists.get(tabId) !== pending) return;
  pendingVideoStatePersists.delete(tabId);
  clearTimeout(pending.debounceTimer);
  clearTimeout(pending.maxWaitTimer);

  const finds = videoFinds.get(tabId);
  if (!finds) return;
  const snapshot = snapshotVideoFinds(finds);
  try {
    await enqueueVideoStateWrite(tabId, () => storeVideoStateSnapshot(tabId, snapshot));
  } catch {
    // Fresh reports can still rebuild the menu if session storage fails.
  }
}

function persistVideoFinds(tabId) {
  const finds = videoFinds.get(tabId);
  if (!finds || !tabScope(tabId)) return;
  restoredVideoFinds.add(tabId);

  let pending = pendingVideoStatePersists.get(tabId);
  if (!pending) {
    pending = { debounceTimer: null, maxWaitTimer: null };
    pendingVideoStatePersists.set(tabId, pending);
    // Continuous sniff traffic must not defer durable state indefinitely.
    pending.maxWaitTimer = setTimeout(
      () => { void flushPendingVideoFinds(tabId, pending); },
      VIDEO_STATE_PERSIST_MAX_WAIT_MS,
    );
  }

  clearTimeout(pending.debounceTimer);
  pending.debounceTimer = setTimeout(
    () => { void flushPendingVideoFinds(tabId, pending); },
    VIDEO_STATE_PERSIST_DEBOUNCE_MS,
  );
}

/// Test seam: force the trailing snapshot to storage and wait for its queued write.
async function flushVideoFindsPersistence(tabId) {
  const pending = pendingVideoStatePersists.get(tabId);
  if (pending) await flushPendingVideoFinds(tabId, pending);
  const writing = videoStateWrites.get(tabId);
  if (writing) await writing.catch(() => {});
}

function forgetVideoFinds(tabId) {
  if (!tabScope(tabId)) return;
  // Callers bump the track-list generation/epoch themselves (clearVideoUi,
  // tab removal, clear-all purge) before forgetting, which is what the
  // creator epoch rechecks key on.
  const pending = pendingVideoStatePersists.get(tabId);
  if (pending) {
    pendingVideoStatePersists.delete(tabId);
    clearTimeout(pending.debounceTimer);
    clearTimeout(pending.maxWaitTimer);
  }
  restoredVideoFinds.add(tabId);
  return enqueueVideoStateWrite(tabId, async () => {
    const keys = [videoStateKey(tabId), "videoFinds:" + tabId];
    try {
      await chrome.storage.session.remove(keys);
      if (videoStateStorageIndex) {
        for (const key of keys) videoStateStorageIndex.delete(key);
      }
    } catch (error) {
      videoStateStorageIndex = null;
      videoStateStorageIndexPromise = null;
      throw error;
    }
  }).catch(() => {});
}
