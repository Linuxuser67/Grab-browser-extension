// Grab video detector (content script, isolated world, all frames).
//
// Reports sufficiently large <video> elements that are actively playing,
// regardless of whether playback was started by the user or by the site.
// Pause/end reports retire the entry from the background worker's right-click
// menu ("Download video with Grab"). Videos whose source is a blob: URL (MSE
// players) have no file behind them; those are flagged and the worker pairs
// them with the stream manifests it sniffed via webRequest, the same approach
// FDM/IDM-style downloaders use.

/// Content scripts run in an isolated world and do not load shared.js.
function ignoreRejection(result) {
  if (result && typeof result.catch === "function") result.catch(() => {});
}

const MIN_VIDEO_PX = 120; // ignore tiny players (ads, trackers)
// Mirror the worker's ingestion limits (video-state.js) so page-controlled
// strings are bounded before they cross the content -> worker message boundary.
const MAX_VIDEO_TITLE_LENGTH = 512;
const MAX_GRAB_URL_BYTES = 2048;
// Mirror MAX_CAPTIONS_PER_FRAME (video-state.js): native <track> elements
// reported per frame, deduplicated by URL.
const MAX_CAPTION_TRACKS = 32;
const MAX_CAPTION_TRACK_LANGUAGE_LENGTH = 35;
const MAX_CAPTION_TRACK_LABEL_LENGTH = 128;
let reportUrlEncoder = null;
function fitsReportUrl(value) {
  // UTF-8 is never shorter than UTF-16, so the cheap length check rejects
  // oversized strings without encoding them.
  if (typeof value !== "string" || value.length > MAX_GRAB_URL_BYTES) return false;
  if (!reportUrlEncoder) reportUrlEncoder = new TextEncoder();
  return reportUrlEncoder.encode(value).byteLength <= MAX_GRAB_URL_BYTES;
}
/// First http(s) candidate among currentSrc, src and <source> children.
function usableVideoSrc(video) {
  const candidates = [];
  if (video.currentSrc) candidates.push(video.currentSrc);
  if (video.src) candidates.push(video.src);
  const sources = video.querySelectorAll ? video.querySelectorAll("source") : [];
  for (const s of sources) {
    if (s.src) candidates.push(s.src);
  }
  for (const c of candidates) {
    if (typeof c === "string" && /^(https?):\/\//i.test(c) && fitsReportUrl(c)) return c;
  }
  return null;
}

function isBlobVideo(video) {
  const s = video.currentSrc || video.src || "";
  return typeof s === "string" && s.startsWith("blob:");
}

/// Distinguish browser-owned MediaStream playback from URL-backed media.
/// Only the presence of a video track is reported; track contents and IDs stay private.
function isVideoMediaStream(video) {
  let source;
  try {
    source = video && video.srcObject;
  } catch {
    return false;
  }
  if (!source || typeof source.getVideoTracks !== "function") return false;
  try {
    const tracks = source.getVideoTracks();
    if (!Array.isArray(tracks) || tracks.length > 64) return false;
    for (let index = 0; index < tracks.length; index += 1) {
      const track = tracks[index];
      if (track && track.kind === "video") return true;
    }
    return false;
  } catch {
    return false;
  }
}

/// Validate a bounded set of MediaSource object URLs reported by the MAIN world.
/// These URLs are identity keys only and are never used as download targets.
function normalizeMediaSourceUrls(rawUrls) {
  const urls = new Set();
  if (!Array.isArray(rawUrls)) return urls;
  for (const value of rawUrls.slice(0, MAX_CLOSED_SHADOW_VIDEO_ITEMS)) {
    if (typeof value !== "string" || !fitsReportUrl(value)) continue;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "blob:" && parsed.href === value) urls.add(value);
    } catch {
      // Ignore malformed page-originated identities.
    }
  }
  return urls;
}

function markMediaSourceVideos(videos, mediaSourceUrls) {
  if (!Array.isArray(videos)) return [];
  if (!(mediaSourceUrls instanceof Set) || mediaSourceUrls.size === 0) return videos;
  return videos.map((video) => {
    if (
      !video ||
      video.blob !== true ||
      typeof video.blobUrl !== "string" ||
      !mediaSourceUrls.has(video.blobUrl) ||
      video.mediaSource === true
    ) return video;
    return { ...video, mediaSource: true };
  });
}

function isVideoMediaSource(video) {
  try {
    const source = video && video.srcObject;
    return Boolean(
      source &&
      typeof source.addSourceBuffer === "function" &&
      typeof source.endOfStream === "function"
    );
  } catch {
    return false;
  }
}


/// Native <track> caption elements in this frame's document, bounded,
/// deduplicated by resolved URL and filtered to caption/subtitle kinds
/// (metadata, chapters and descriptions are never captions). srclang/label
/// travel along so the worker derives the language under its caption policy.
function collectCaptionTracks(doc) {
  const tracks = [];
  if (!doc || typeof doc.querySelectorAll !== "function") return tracks;
  let elements;
  try {
    elements = doc.querySelectorAll("track");
  } catch {
    return tracks;
  }
  const seen = new Set();
  for (const element of elements) {
    if (tracks.length >= MAX_CAPTION_TRACKS) break;
    if (!element || typeof element.getAttribute !== "function") continue;
    const read = (name) => {
      try {
        const value = element.getAttribute(name);
        return typeof value === "string" ? value : "";
      } catch {
        return "";
      }
    };
    const kind = read("kind").trim().toLowerCase();
    if (kind && kind !== "subtitles" && kind !== "captions") continue;
    const rawSrc = read("src").trim();
    if (!rawSrc) continue;
    let url;
    try {
      url = new URL(
        rawSrc,
        doc.baseURI || (doc.location && doc.location.href) || undefined,
      );
    } catch {
      continue;
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password ||
      !fitsReportUrl(url.href) ||
      seen.has(url.href)
    ) continue;
    seen.add(url.href);
    tracks.push({
      url: url.href,
      srclang: read("srclang").trim().slice(0, MAX_CAPTION_TRACK_LANGUAGE_LENGTH),
      label: read("label").trim().slice(0, MAX_CAPTION_TRACK_LABEL_LENGTH),
      kind,
    });
  }
  return tracks;
}

const MAX_CLOSED_SHADOW_VIDEO_ITEMS = 50;
const MAX_CLOSED_SHADOW_VIDEO_HEIGHT = 8640;

function normalizedClosedShadowVideoHeight(height) {
  if (
    !Number.isFinite(height) ||
    height <= 0 ||
    height > MAX_CLOSED_SHADOW_VIDEO_HEIGHT
  ) return 0;
  return Math.floor(height);
}
const CLOSED_SHADOW_VIDEO_ID_MIN = 900_000_000;
const CLOSED_SHADOW_VIDEO_ID_MAX = 999_999_999;
const CLOSED_SHADOW_VIDEO_CHANNEL = "grab-video-response-sniffer-v1";

function normalizeClosedShadowVideoReport(rawVideos) {
  if (!Array.isArray(rawVideos)) return [];
  const out = [];
  const seen = new Set();

  for (const raw of rawVideos.slice(0, MAX_CLOSED_SHADOW_VIDEO_ITEMS)) {
    if (!raw || typeof raw !== "object") continue;
    let src = null;
    if (typeof raw.src === "string" && raw.src.length > 0 && fitsReportUrl(raw.src)) {
      try {
        const parsed = new URL(raw.src);
        if (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          parsed.hostname &&
          !parsed.username &&
          !parsed.password &&
          fitsReportUrl(parsed.href)
        ) src = parsed.href;
      } catch {
        // Page-originated source URLs are untrusted.
      }
    }

    let blobUrl = null;
    if (raw.blob === true && typeof raw.blobUrl === "string" &&
        raw.blobUrl.length > 5 && fitsReportUrl(raw.blobUrl)) {
      try {
        const parsed = new URL(raw.blobUrl);
        if (parsed.protocol === "blob:" && fitsReportUrl(parsed.href)) blobUrl = parsed.href;
      } catch {
        // Invalid blob identities are discarded.
      }
    }
    const mediaStream = raw.mediaStream === true && !src && !blobUrl;
    const mediaSource = raw.mediaSource === true && !src && (!raw.blob || blobUrl !== null);
    const webCodecsCanvas = raw.webCodecsCanvas === true && !src && !blobUrl && raw.blob !== true;
    if (!src && !blobUrl && !mediaStream && !mediaSource && !webCodecsCanvas) continue;
    if (
      !Number.isSafeInteger(raw.elementId) ||
      raw.elementId < CLOSED_SHADOW_VIDEO_ID_MIN ||
      raw.elementId > CLOSED_SHADOW_VIDEO_ID_MAX
    ) continue;

    let identity = src || blobUrl;
    if (!identity) {
      if (mediaStream) identity = `media-stream:${raw.elementId}`;
      else if (mediaSource) identity = `media-source:${raw.elementId}`;
      else if (webCodecsCanvas) identity = `webcodecs-canvas:${raw.elementId}`;
    }
    if (identity && seen.has(identity)) continue;
    if (identity) seen.add(identity);

    const item = { src, blob: !src && blobUrl !== null };
    if (mediaStream) item.mediaStream = true;
    if (mediaSource) item.mediaSource = true;
    if (webCodecsCanvas) item.webCodecsCanvas = true;
    if (blobUrl) item.blobUrl = blobUrl;
    const height = normalizedClosedShadowVideoHeight(raw.height);
    if (height > 0) item.height = height;
    if (typeof raw.title === "string" && raw.title.trim()) {
      item.title = raw.title.replace(/\s+/g, " ").trim().slice(0, 512);
    }
    item.elementId = raw.elementId;
    if (
      Number.isFinite(raw.loadStartedAt) &&
      raw.loadStartedAt >= 0 &&
      raw.loadStartedAt <= Date.now() + 60_000
    ) item.loadStartedAt = raw.loadStartedAt;
    out.push(item);
  }

  return out;
}

/// Merge the separately observed closed roots into the complete content-script
/// snapshot. The existing DOM/open-root observation owns duplicate source URLs.
function mergeClosedShadowVideoSnapshot(openVideos, closedVideos) {
  const merged = [];
  const seen = new Set();
  for (const video of [
    ...(Array.isArray(openVideos) ? openVideos : []),
    ...(Array.isArray(closedVideos) ? closedVideos : []),
  ]) {
    if (!video || typeof video !== "object") continue;
    let identity = typeof video.src === "string" && video.src
      ? video.src
      : (video.blob === true && typeof video.blobUrl === "string" ? video.blobUrl : null);
    if (!identity && Number.isSafeInteger(video.elementId)) {
      if (video.mediaStream === true) identity = `media-stream:${video.elementId}`;
      else if (video.mediaSource === true) identity = `media-source:${video.elementId}`;
      else if (video.webCodecsCanvas === true) identity = `webcodecs-canvas:${video.elementId}`;
    }
    if (identity && seen.has(identity)) continue;
    if (
      !identity &&
      video.mediaStream !== true &&
      video.mediaSource !== true &&
      video.webCodecsCanvas !== true
    ) continue;
    if (identity) seen.add(identity);
    merged.push(video);
    if (merged.length >= MAX_CLOSED_SHADOW_VIDEO_ITEMS) break;
  }
  return merged;
}

function emptyVideoSnapshotRetirement(previousSources, currentVideos, lifecycle) {
  if (
    lifecycle !== null ||
    !Array.isArray(previousSources) ||
    previousSources.length === 0 ||
    !Array.isArray(currentVideos) ||
    currentVideos.length > 0
  ) return null;
  const soleSource = previousSources.length === 1 ? previousSources[0] : null;
  const lifecycleSource = soleSource &&
    !soleSource.startsWith("media-stream:") &&
    !soleSource.startsWith("media-source:") &&
    !soleSource.startsWith("webcodecs-canvas:")
    ? soleSource
    : null;
  return {
    lifecycle: "reset",
    source: lifecycleSource,
  };
}

function normalizeClosedShadowVideoLifecycle(message) {
  if (!message || !["pause", "ended", "reset"].includes(message.lifecycle)) return null;
  const at = Number.isFinite(message.lifecycleAt) &&
    message.lifecycleAt >= 0 &&
    message.lifecycleAt <= Date.now() + 60_000
    ? message.lifecycleAt
    : null;
  if (at === null) return null;

  if (message.lifecycleSource == null) {
    return { lifecycle: message.lifecycle, source: null, at };
  }
  if (typeof message.lifecycleSource !== "string" ||
      message.lifecycleSource.length === 0 ||
      !fitsReportUrl(message.lifecycleSource)) return null;

  try {
    const source = new URL(message.lifecycleSource);
    const validHttp = (source.protocol === "http:" || source.protocol === "https:") &&
      source.hostname && !source.username && !source.password;
    if (!validHttp && source.protocol !== "blob:") return null;
    if (!fitsReportUrl(source.href)) return null;
    return { lifecycle: message.lifecycle, source: source.href, at };
  } catch {
    return null;
  }
}

function isBigEnough(video) {
  if ((video.videoWidth || 0) >= MIN_VIDEO_PX) return true;
  if ((video.videoHeight || 0) >= MIN_VIDEO_PX) return true;
  if (video.getBoundingClientRect) {
    const r = video.getBoundingClientRect();
    if (r.width >= MIN_VIDEO_PX || r.height >= MIN_VIDEO_PX) return true;
  }
  return false;
}

/// Merge frame-level lifecycle signals by priority. A stronger event owns
/// its timestamp; equal-priority events retain the earliest time, and source
/// attribution is dropped when equal-priority events come from different videos.
function mergeFrameLifecycle(pending, incoming, priority) {
  const pendingPriority = priority[pending.lifecycle] || 0;
  const incomingPriority = priority[incoming.lifecycle] || 0;
  if (incomingPriority > pendingPriority) {
    return {
      lifecycle: incoming.lifecycle,
      source: incoming.source,
      at: incoming.at,
    };
  }
  if (incomingPriority === pendingPriority && incomingPriority > 0) {
    const bothTimes = [incoming.at, pending.at].filter(Number.isFinite);
    return {
      lifecycle: incoming.lifecycle,
      source: incoming.source === pending.source ? incoming.source : null,
      at: bothTimes.length ? Math.min(...bothTimes) : null,
    };
  }
  return {
    lifecycle: pending.lifecycle,
    source: pending.source,
    at: pending.at,
  };
}

/// Only actively playing videos stay in the menu. Sites may start primary
/// playback automatically, and transient user activation is not a reliable
/// signal for distinguishing a real video from autoplay.
function isActiveVideo(v) {
  return !!v && !v.paused && !v.ended;
}

// A page controls how deep and wide it nests shadow roots, so the walk stops
// at fixed budgets: one report scan cannot exhaust the stack or memory, and
// the worker keeps at most MAX_VIDEO_ITEMS per frame anyway.
const MAX_SHADOW_WALK_DEPTH = 64;
const MAX_SHADOW_WALK_ROOTS = 128;
const MAX_SHADOW_WALK_VIDEOS = 50; // mirror MAX_VIDEO_ITEMS (video-state.js)

/// All <video> elements under `root`, piercing open shadow roots (custom
/// players). Closed roots are unreachable by design, and their media events
/// never reach the document listener. `onShadowRoot`, when given, sees each
/// open root during the same walk, so the caller needs no second traversal.
function allVideos(root, onShadowRoot) {
  const out = [];
  if (!root || !root.querySelectorAll) return out;
  const stack = [{ root, depth: 0 }];
  let rootsWalked = 0;
  while (stack.length > 0 && out.length < MAX_SHADOW_WALK_VIDEOS) {
    const { root: current, depth } = stack.pop();
    rootsWalked += 1;
    let videos = [];
    try {
      videos = current.querySelectorAll("video");
    } catch {
      // A page-controlled root may throw; the remaining roots stay valid.
    }
    for (const video of videos) {
      out.push(video);
      if (out.length >= MAX_SHADOW_WALK_VIDEOS) break;
    }
    if (depth >= MAX_SHADOW_WALK_DEPTH || rootsWalked >= MAX_SHADOW_WALK_ROOTS) continue;
    let elements = [];
    try {
      elements = current.querySelectorAll("*");
    } catch {
      continue;
    }
    for (const el of elements) {
      if (!el.shadowRoot) continue;
      if (rootsWalked + stack.length >= MAX_SHADOW_WALK_ROOTS) break;
      if (onShadowRoot) onShadowRoot(el.shadowRoot);
      stack.push({ root: el.shadowRoot, depth: depth + 1 });
    }
  }
  return out;
}

/// Select one active, visible <video> that exposes a capturable video stream.
function selectCapturableVideo(doc, preferredSource = null) {
  const videos = allVideos(doc);
  let selected = null;
  let selectedArea = -1;

  for (const video of videos) {
    try {
      if (!video || video.tagName !== "VIDEO" || !isActiveVideo(video) || !isBigEnough(video)) {
        continue;
      }

      let hasVideoTrack = false;
      const source = video.srcObject;
      if (source && typeof source.getVideoTracks === "function") {
        const tracks = source.getVideoTracks();
        if (tracks && typeof tracks.length === "number" && tracks.length <= 64) {
          for (let index = 0; index < tracks.length; index += 1) {
            if (tracks[index] && tracks[index].kind === "video" &&
                tracks[index].readyState !== "ended") {
              hasVideoTrack = true;
              break;
            }
          }
        }
      }
      if (
        !hasVideoTrack &&
        typeof video.captureStream !== "function" &&
        typeof video.mozCaptureStream !== "function"
      ) continue;

      if (
        typeof preferredSource === "string" &&
        preferredSource.length > 0 &&
        (video.currentSrc === preferredSource || video.src === preferredSource)
      ) return video;

      let width = Number(video.videoWidth) || 0;
      let height = Number(video.videoHeight) || 0;
      try {
        const rect = video.getBoundingClientRect?.();
        if (rect && rect.width > 0 && rect.height > 0) {
          width = rect.width;
          height = rect.height;
        }
      } catch {
        // Intrinsic video dimensions remain a valid fallback.
      }
      const area = width * height;
      if (area > selectedArea) {
        selected = video;
        selectedArea = area;
      }
    } catch {
      // One page-controlled media element must not prevent selecting another.
    }
  }
  return selected;
}

function videoElementTitle(video) {
  if (!video || typeof video.getAttribute !== "function") return "";
  const clean = (value) => {
    const title = String(value || "").replace(/\s+/g, " ").trim();
    if (!title || /^(?:(?:video|media|player)(?:\s+(?:\d+|player|controls))?)$/i.test(title)) return "";
    return title.slice(0, 512);
  };
  const fromAttributes = (element, names) => {
    if (!element || typeof element.getAttribute !== "function") return "";
    for (const name of names) {
      const title = clean(element.getAttribute(name));
      if (title) return title;
    }
    return "";
  };

  const direct = fromAttributes(video, ["data-video-title", "data-title", "title", "aria-label"]);
  if (direct) return direct;

  const labelledBy = video.getAttribute("aria-labelledby");
  const doc = video.ownerDocument;
  if (labelledBy && doc && typeof doc.getElementById === "function") {
    const title = clean(labelledBy.split(/\s+/)
      .map((id) => doc.getElementById(id))
      .filter(Boolean)
      .map((element) => element.textContent || "")
      .join(" "));
    if (title) return title;
  }

  // Some players put the media title on a small wrapper instead of <video>.
  let parent = video.parentElement;
  for (let depth = 0; parent && depth < 3; depth += 1, parent = parent.parentElement) {
    const title = fromAttributes(parent, ["data-video-title", "data-title"]);
    if (title) return title;
  }

  const figure = typeof video.closest === "function" ? video.closest("figure") : null;
  const caption = figure && figure.querySelector ? figure.querySelector("figcaption") : null;
  return clean(caption && caption.textContent);
}

/// Pure over a document-like: [{src, blob, height?}] for each qualifying <video>.
/// `isActive` decides which videos count as active; the live wiring passes
/// `isActiveVideo`. Tests pass explicit predicates. Pierces shadow roots via allVideos.
/// `knownRoots` switches to a shallow scan: the document plus those roots only
/// (already wired during an earlier deep walk). Null means a deep walk.
function collectVideos(doc, isActive, onShadowRoot, onVideo, getVideoMetadata, knownRoots = null) {
  const out = [];
  const videos = knownRoots === null
    ? allVideos(doc, onShadowRoot)
    : (doc && doc.querySelectorAll ? [...doc.querySelectorAll("video")] : []);
  if (knownRoots !== null) {
    for (const root of knownRoots) {
      if (!root || !root.querySelectorAll) continue;
      videos.push(...root.querySelectorAll("video"));
    }
  }
  for (const v of videos) {
    if (onVideo) onVideo(v);
    if (!isBigEnough(v)) continue;
    if (isActive && !isActive(v)) continue;
    const mediaStream = isVideoMediaStream(v);
    const mediaSource = !mediaStream && isVideoMediaSource(v);
    const src = mediaStream || mediaSource ? null : usableVideoSrc(v);
    const blob = !mediaStream && !mediaSource && !src && isBlobVideo(v);
    const entry = { src, blob };
    if (mediaStream) entry.mediaStream = true;
    if (mediaSource) entry.mediaSource = true;
    const title = videoElementTitle(v);
    if (title) entry.title = title;
    // Preserve the clicked element identity for the background context-menu
    // handler. This opaque URL is never used as the URL handed to Grab.
    if (blob) {
      const blobUrl = v.currentSrc || v.src;
      if (fitsReportUrl(blobUrl)) entry.blobUrl = blobUrl;
    }
    // Decoded height (known after metadata loads): labels direct files.
    if (v.videoHeight > 0) entry.height = v.videoHeight;
    const metadata = getVideoMetadata ? getVideoMetadata(v) : null;
    if (metadata && Number.isSafeInteger(metadata.elementId) && metadata.elementId > 0) {
      entry.elementId = metadata.elementId;
    }
    if (metadata && Number.isFinite(metadata.loadStartedAt) && metadata.loadStartedAt >= 0) {
      entry.loadStartedAt = metadata.loadStartedAt;
    }
    out.push(entry);
  }
  return out;
}

/// A page <title> without its trailing " - Site" / " | Site" suffix.
function cleanDocTitle(title) {
  const t = String(title || "").replace(/\s+/g, " ").trim();
  const m = /^(.{8,}?)\s+[-–—|·]\s+[^-–—|·]{1,30}$/.exec(t);
  return m ? m[1] : t;
}

/// The video's own title from the page: og:title is the video title as the
/// site describes it (no " - Site Name" suffix), then twitter:title, then
/// the page <title> minus its site suffix; empty when none exists.
function pageVideoTitle(doc) {
  if (!doc || !doc.querySelector) return "";
  const meta = (selector) => {
    const el = doc.querySelector(selector);
    return ((el && el.content) || "").trim();
  };
  const title = (
    meta('meta[property="og:title"]') ||
    meta('meta[name="twitter:title"]') ||
    cleanDocTitle(doc.title)
  );
  return title.slice(0, MAX_VIDEO_TITLE_LENGTH);
}

// --- Live wiring (browser only; the pure helpers above are unit-tested) ---
//
// Currently-playing detection: the menu offers actively playing videos,
// whether playback was started by the site or the user. Pause/end retire entries.

if (
  typeof chrome !== "undefined" &&
  chrome.runtime &&
  typeof document !== "undefined"
) {
  let pendingFrameLifecycle = null;
  let pendingFrameLifecycleSource = null;
  let pendingFrameLifecycleAt = null;
  let lastSent = "";
  let lastReportedVideoSources = [];
  const lastVideoSource = new WeakMap();
  const videoIds = new WeakMap();
  const videoLoadStartedAt = new WeakMap();
  let nextVideoId = 0;
  const frameLifecyclePriority = { pause: 1, ended: 2, reset: 3 };
  let closedShadowVideos = [];
  let closedShadowMediaSourceUrls = new Set();
  const closedShadowWindow = document.defaultView;

  function currentVideoSource(video) {
    // A stale src attribute is not the active resource after MediaSource is
    // assigned through srcObject. Keep the lifecycle identity source-less.
    if (isVideoMediaSource(video)) return null;
    const direct = usableVideoSrc(video);
    if (direct) return direct;
    const candidate = video && (video.currentSrc || video.src);
    return typeof candidate === "string" && candidate.startsWith("blob:")
      ? candidate
      : null;
  }

  function rememberVideoSource(video) {
    const current = currentVideoSource(video);
    if (current) lastVideoSource.set(video, current);
    return current || lastVideoSource.get(video) || null;
  }

  function rememberVideoLoadStart(video, replace = false) {
    if (!video) return;
    if (replace || !Number.isFinite(videoLoadStartedAt.get(video))) {
      videoLoadStartedAt.set(video, Date.now());
    }
  }

  function videoReportMetadata(video) {
    let elementId = videoIds.get(video);
    if (!Number.isSafeInteger(elementId)) {
      elementId = ++nextVideoId;
      videoIds.set(video, elementId);
    }
    rememberVideoLoadStart(video);
    return {
      elementId,
      loadStartedAt: videoLoadStartedAt.get(video),
    };
  }

  function report({
    lifecycleOverride = null,
    lifecycleSourceOverride = null,
    lifecycleAtOverride = null,
    deep = false,
  } = {}) {
    // Deep scans happen on startup and when the worker asks after a new
    // playlist path; ordinary media events read the document and already
    // wired shadow roots instead of walking every element on the page.
    const videos = markMediaSourceVideos(
      collectVideos(
        document,
        isActiveVideo,
        wireShadowRoot,
        rememberVideoSource,
        videoReportMetadata,
        deep ? null : knownShadowRoots(),
      ),
      closedShadowMediaSourceUrls,
    );
    const videosWithClosedRoots = mergeClosedShadowVideoSnapshot(
      videos,
      markMediaSourceVideos(closedShadowVideos, closedShadowMediaSourceUrls),
    );
    const captions = collectCaptionTracks(document);
    const title = pageVideoTitle(document);
    const mergedLifecycle = mergeFrameLifecycle(
      {
        lifecycle: pendingFrameLifecycle,
        source: pendingFrameLifecycleSource,
        at: pendingFrameLifecycleAt,
      },
      {
        lifecycle: lifecycleOverride,
        source: lifecycleSourceOverride,
        at: lifecycleAtOverride,
      },
      frameLifecyclePriority,
    );
    const { lifecycle, source: lifecycleSource, at: lifecycleAt } = mergedLifecycle;
    pendingFrameLifecycle = null;
    pendingFrameLifecycleSource = null;
    pendingFrameLifecycleAt = null;
    const automaticRetirement = emptyVideoSnapshotRetirement(
      lastReportedVideoSources,
      videosWithClosedRoots,
      lifecycle,
    );
    const reportLifecycle = lifecycle || (automaticRetirement && automaticRetirement.lifecycle);
    const reportLifecycleSource = lifecycleSource ||
      (automaticRetirement && automaticRetirement.source);
    const reportLifecycleAt = lifecycleAt ||
      (automaticRetirement ? Date.now() : null);
    const replaceFrame = reportLifecycle !== null && reportLifecycle !== undefined;
    // The title is part of the snapshot: an SPA can change it with no new
    // video, and the menu labels must follow.
    const snapshot = JSON.stringify([videosWithClosedRoots, title, captions]);
    if (snapshot === lastSent && !replaceFrame) return;
    lastSent = snapshot;
    const message = {
      type: "grab-videos-detected",
      videos: videosWithClosedRoots,
      title,
      replaceFrame,
    };
    // Caption metadata rides with the frame report it was read from; the
    // worker pairs it with streams by frame and timestamp as before.
    if (captions.length > 0) message.captions = captions;
    if (reportLifecycle) message.lifecycle = reportLifecycle;
    if (typeof reportLifecycleSource === "string") {
      message.lifecycleSource = reportLifecycleSource;
    }
    if (Number.isFinite(reportLifecycleAt)) message.lifecycleAt = reportLifecycleAt;
    lastReportedVideoSources = videosWithClosedRoots
      .map((video) => {
        const source = video.src || video.blobUrl;
        if (typeof source === "string" && source.length > 0) return source;
        if (!Number.isSafeInteger(video.elementId)) return null;
        if (video.mediaStream === true) return `media-stream:${video.elementId}`;
        if (video.mediaSource === true) return `media-source:${video.elementId}`;
        if (video.webCodecsCanvas === true) return `webcodecs-canvas:${video.elementId}`;
        return null;
      })
      .filter((source) => typeof source === "string" && source.length > 0);
    const sent = chrome.runtime.sendMessage(message);
    // Rejects when no receiver is listening (worker restarting, or a stale
    // script after an extension update). Nothing to recover.
    ignoreRejection(sent);
  }

  let timer = null;
  function scheduleReport(lifecycle = null, lifecycleSource = null, lifecycleAt = null) {
    const mergedLifecycle = mergeFrameLifecycle(
      {
        lifecycle: pendingFrameLifecycle,
        source: pendingFrameLifecycleSource,
        at: pendingFrameLifecycleAt,
      },
      { lifecycle, source: lifecycleSource, at: lifecycleAt },
      frameLifecyclePriority,
    );
    pendingFrameLifecycle = mergedLifecycle.lifecycle;
    pendingFrameLifecycleSource = mergedLifecycle.source;
    pendingFrameLifecycleAt = mergedLifecycle.at;
    if (timer) clearTimeout(timer);
    timer = setTimeout(report, 400);
  }

  function onClosedShadowVideoSnapshot(message) {
    if (!message || message.type !== "closed-shadow-videos") return;
    closedShadowMediaSourceUrls = normalizeMediaSourceUrls(message.mediaSourceUrls);
    closedShadowVideos = normalizeClosedShadowVideoReport(message.videos);
    const lifecycle = normalizeClosedShadowVideoLifecycle(message);
    scheduleReport(
      lifecycle ? lifecycle.lifecycle : null,
      lifecycle ? lifecycle.source : null,
      lifecycle ? lifecycle.at : null,
    );
  }

  // video-sniffer-bridge.js runs at document_start in the isolated world.
  // Subscribe here so private closed-root payloads never cross window messages.
  const closedShadowBridge = globalThis.__grabClosedShadowVideoBridge || null;
  if (closedShadowBridge && typeof closedShadowBridge.subscribe === "function") {
    closedShadowBridge.subscribe(onClosedShadowVideoSnapshot);
  }

  function requestClosedShadowVideoSnapshot() {
    if (closedShadowBridge && typeof closedShadowBridge.requestSnapshot === "function") {
      closedShadowBridge.requestSnapshot();
      return;
    }
    // This fallback asks for a snapshot only; the payload still uses the port.
    if (!closedShadowWindow || typeof closedShadowWindow.postMessage !== "function") return;
    try {
      closedShadowWindow.postMessage({
        channel: CLOSED_SHADOW_VIDEO_CHANNEL,
        type: "closed-shadow-snapshot-request",
      }, "*");
    } catch {
      // Closed-shadow observation is supplementary; the regular DOM detector remains active.
    }
  }

  requestClosedShadowVideoSnapshot();

  function onPlay(e) {
    const t = e && e.target;
    if (!t || t.tagName !== "VIDEO") return;
    // Site-initiated playback is valid media too. The report scan checks the
    // live paused/ended state and the existing size threshold filters tiny
    // inline previews and trackers.
    rememberVideoSource(t);
    rememberVideoLoadStart(t);
    scheduleReport();
  }

  function onLoadStart(e) {
    const t = e && e.target;
    if (!t || t.tagName !== "VIDEO") return;
    rememberVideoSource(t);
    // loadstart begins a new resource timeline for this element.
    rememberVideoLoadStart(t, true);
    scheduleReport();
  }

  function onStopped(e) {
    const t = e && e.target;
    if (t && t.tagName === "VIDEO") {
      scheduleReport(
        e.type === "ended" ? "ended" : "pause",
        rememberVideoSource(t),
        Date.now(),
      );
    }
  }

  function onEmptied(e) {
    const t = e && e.target;
    if (!t || t.tagName !== "VIDEO") return;
    // Use the pre-reset source identity: currentSrc may already be empty.
    const source = lastVideoSource.get(t) || currentVideoSource(t);
    lastVideoSource.delete(t);
    videoLoadStartedAt.delete(t);
    // Reset immediately so the old manifest is retired before replacement
    // source requests normally arrive. Pause/end remain debounced.
    if (timer) clearTimeout(timer);
    timer = null;
    report({
      lifecycleOverride: "reset",
      lifecycleSourceOverride: source,
      lifecycleAtOverride: Date.now(),
    });
  }

  function onLoadedMetadata(e) {
    const t = e && e.target;
    if (t && t.tagName === "VIDEO") {
      rememberVideoSource(t);
      rememberVideoLoadStart(t);
    }
    scheduleReport();
  }

  // Adaptive players can switch rendition after metadata has loaded. Refresh
  // the reported decoded height when the browser signals intrinsic-size change.
  function onVideoResize(e) {
    const t = e && e.target;
    if (t && t.tagName === "VIDEO") scheduleReport();
  }

  // Media events don't bubble and aren't composed, so they never leave a
  // shadow root. Attach the same capture listeners to each open shadow root
  // found during a sweep; events fired inside a root are visible there.
  const shadowRootsWired = new WeakSet();
  // Strong list of the roots wired so far: a shallow scan must still see
  // videos inside open shadow roots. Disconnected roots are dropped because
  // a video removed from the page must not stay in the menu.
  const wiredShadowRoots = [];
  const shadowRootObservers = new Map();
  const MutationObserverCtor = document.defaultView && document.defaultView.MutationObserver;

  function knownShadowRoots() {
    for (let i = wiredShadowRoots.length - 1; i >= 0; i--) {
      const root = wiredShadowRoots[i];
      if (!root || !root.host || !root.host.isConnected) {
        const observer = shadowRootObservers.get(root);
        if (observer) observer.disconnect();
        shadowRootObservers.delete(root);
        wiredShadowRoots.splice(i, 1);
      }
    }
    return wiredShadowRoots;
  }

  /// Inspect only a newly inserted subtree for open shadow roots. This catches
  /// players mounted after startup without returning to page-wide scans on
  /// ordinary media events. Each discovered root gets its own child observer.
  function wireShadowRootsInSubtree(node) {
    if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return false;
    let discovered = false;
    const inspectHost = (host) => {
      if (!host || !host.shadowRoot) return;
      const root = host.shadowRoot;
      if (!shadowRootsWired.has(root)) discovered = true;
      wireShadowRoot(root);
      if (wireShadowRootsInSubtree(root)) discovered = true;
    };
    if (node.nodeType === 1) inspectHost(node);
    // A leaf cannot contain another shadow host. Inspect the node itself first
    // so an ordinary element with its own open root is still discovered.
    if (node.childElementCount === 0) return discovered;
    if (typeof node.querySelectorAll === "function") {
      for (const host of node.querySelectorAll("*")) {
        if (host.shadowRoot) inspectHost(host);
      }
    }
    return discovered;
  }

  // Batch inserted subtrees instead of walking each one in the observer's
  // mutation callback. This bounds discovery work during DOM-heavy feeds and
  // avoids rescanning a descendant when its ancestor is in the same batch.
  const pendingShadowNodes = new Set();
  let shadowDiscoveryTimer = null;

  function flushPendingShadowNodes() {
    shadowDiscoveryTimer = null;
    const pending = new Set(pendingShadowNodes);
    pendingShadowNodes.clear();
    const roots = [];
    for (const node of pending) {
      let ancestor =
        node.parentNode || (node.nodeType === 11 && node.host ? node.host : null);
      let covered = false;
      while (ancestor) {
        if (pending.has(ancestor)) {
          covered = true;
          break;
        }
        ancestor =
          ancestor.parentNode ||
          (ancestor.nodeType === 11 && ancestor.host ? ancestor.host : null);
      }
      if (!covered) roots.push(node);
    }
    let discovered = false;
    for (const node of roots) {
      const connected =
        node.nodeType === 11 && node.host ? node.host.isConnected : node.isConnected;
      if (!connected) continue;
      if (wireShadowRootsInSubtree(node)) discovered = true;
    }
    if (discovered) {
      // The scan itself was delayed and batched, so don't add a second
      // 400 ms report delay. Preserve any pending lifecycle details.
      if (timer) clearTimeout(timer);
      timer = null;
      report();
    }
  }

  function queueShadowSubtree(node) {
    if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) return;
    // A track appended to an existing player is caption metadata even though
    // it has no shadow root: rescan so it reaches the next report.
    if (node.nodeType === 1 && node.tagName === "TRACK") {
      scheduleReport();
      return;
    }
    if (node.childElementCount === 0 && !(node.nodeType === 1 && node.shadowRoot)) {
      return;
    }
    pendingShadowNodes.add(node);
    // Throttle, rather than reset, so a continuously mutating page cannot
    // postpone discovery indefinitely.
    if (shadowDiscoveryTimer === null) {
      shadowDiscoveryTimer = setTimeout(flushPendingShadowNodes, 400);
    }
  }

  function observeShadowTree(root) {
    if (!MutationObserverCtor || !root || shadowRootObservers.has(root)) return;
    const observer = new MutationObserverCtor((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          queueShadowSubtree(node);
        }
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    shadowRootObservers.set(root, observer);
  }

  /// Shared capture listeners for video media events. Keep this order aligned
  /// across the document and every open shadow root we discover.
  const VIDEO_MEDIA_EVENT_LISTENERS = Object.freeze([
    ["loadstart", onLoadStart],
    ["play", onPlay],
    ["playing", onPlay],
    ["pause", onStopped],
    ["ended", onStopped],
    ["emptied", onEmptied],
    ["loadedmetadata", onLoadedMetadata],
    ["resize", onVideoResize],
  ]);

  function wireVideoMediaListeners(root) {
    for (const [eventName, handler] of VIDEO_MEDIA_EVENT_LISTENERS) {
      root.addEventListener(eventName, handler, true);
    }
  }

  function wireShadowRoot(sr) {
    if (!sr) return;
    if (!shadowRootsWired.has(sr)) {
      shadowRootsWired.add(sr);
      wireVideoMediaListeners(sr);
    }
    // A previously detached root may be reattached; restore it to shallow
    // scans and reconnect its observer after knownShadowRoots pruned it.
    if (!wiredShadowRoots.includes(sr)) wiredShadowRoots.push(sr);
    observeShadowTree(sr);
  }

  // play/playing don't bubble; capture all media events at the document.
  wireVideoMediaListeners(document);

  // Pointer/click events expose the open shadow roots on the event path. Wire
  // only those roots; don't walk every node on the page for each interaction.
  function wireShadowRootsOnPath(event) {
    if (!event || typeof event.composedPath !== "function") return;
    for (const node of event.composedPath()) {
      if (!node) continue;
      if (node.nodeType === 11 && node.host) wireShadowRoot(node);
      if (node.shadowRoot) wireShadowRoot(node.shadowRoot);
    }
  }
  document.addEventListener("click", wireShadowRootsOnPath, true);
  document.addEventListener("pointerdown", wireShadowRootsOnPath, true);
  // Observe future additions at the document boundary. Shadow-root observers
  // are added by wireShadowRoot, so nested custom players are covered too.
  if (document.documentElement) observeShadowTree(document.documentElement);

  const MAX_CAPTURE_BYTES = 128 * 1024 * 1024;
  const CAPTURE_CHUNK_BYTES = 48 * 1024;
  const CAPTURE_MAX_DURATION_MS = 10 * 60 * 1000;
  const CAPTURE_MIME_TYPES = Object.freeze([
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
    "video/mp4",
  ]);
  let videoCaptureSession = null;

  function captureMimeType(MediaRecorderConstructor) {
    if (!MediaRecorderConstructor) return null;
    if (typeof MediaRecorderConstructor.isTypeSupported !== "function") return "";
    return CAPTURE_MIME_TYPES.find((mimeType) => {
      try {
        return MediaRecorderConstructor.isTypeSupported(mimeType);
      } catch {
        return false;
      }
    }) || null;
  }

  function closeVideoCaptureSession(session) {
    if (!session || session.closed) return;
    session.closed = true;
    if (session.durationTimer !== null) clearTimeout(session.durationTimer);
    session.durationTimer = null;
    if (videoCaptureSession === session) videoCaptureSession = null;
    if (session.ownsStream && session.stream &&
        typeof session.stream.getTracks === "function") {
      try {
        for (const track of session.stream.getTracks()) track.stop();
      } catch {
        // The owned capture stream is released best-effort.
      }
    }
    try {
      session.port.disconnect();
    } catch {
      // The worker may already have dropped the recording port.
    }
  }

  function abortVideoCaptureSession(session, reason) {
    if (!session || session.closed || session.failed) return;
    session.failed = true;
    try {
      session.port.postMessage({ type: "error", reason });
    } catch {
      // onDisconnect still releases the content-side resources.
    }
    try {
      if (session.recorder.state !== "inactive") session.recorder.stop();
      else closeVideoCaptureSession(session);
    } catch {
      closeVideoCaptureSession(session);
    }
  }

  function captureStreamForVideo(video) {
    try {
      const existing = video.srcObject;
      if (isVideoMediaStream(video)) return { stream: existing, ownsStream: false };
      const capture = typeof video.captureStream === "function"
        ? video.captureStream
        : video.mozCaptureStream;
      if (typeof capture !== "function") return null;
      const stream = capture.call(video);
      if (!stream || typeof stream.getVideoTracks !== "function") return null;
      const tracks = stream.getVideoTracks();
      if (!tracks || typeof tracks.length !== "number" || tracks.length > 64 ||
          !Array.from({ length: tracks.length }, (_, index) => tracks[index])
            .some((track) => track && track.kind === "video" && track.readyState !== "ended")) {
        if (typeof stream.getTracks === "function") {
          for (const track of stream.getTracks()) track.stop();
        }
        return null;
      }
      return { stream, ownsStream: true };
    } catch {
      return null;
    }
  }

  function encodeCaptureChunk(bytes) {
    let binary = "";
    for (let index = 0; index < bytes.length; index += 1) {
      binary += String.fromCharCode(bytes[index]);
    }
    return btoa(binary);
  }

  function startVideoCapture(preferredSource) {
    if (videoCaptureSession) return;
    const video = selectCapturableVideo(document, preferredSource);
    if (!video) return;
    const MediaRecorderConstructor = document.defaultView?.MediaRecorder ||
      globalThis.MediaRecorder;
    if (typeof MediaRecorderConstructor !== "function") return;
    const captured = captureStreamForVideo(video);
    if (!captured) return;

    let recorder;
    let mimeType;
    try {
      const supportedMime = captureMimeType(MediaRecorderConstructor);
      if (supportedMime === null) {
        if (captured.ownsStream) {
          for (const track of captured.stream.getTracks()) track.stop();
        }
        return;
      }
      recorder = supportedMime
        ? new MediaRecorderConstructor(captured.stream, { mimeType: supportedMime })
        : new MediaRecorderConstructor(captured.stream);
      mimeType = String(recorder.mimeType || supportedMime || "").trim();
      const mediaType = mimeType.split(";")[0].trim().toLowerCase();
      if (mediaType !== "video/webm" && mediaType !== "video/mp4") {
        if (captured.ownsStream) {
          for (const track of captured.stream.getTracks()) track.stop();
        }
        return;
      }
    } catch {
      if (captured.ownsStream) {
        for (const track of captured.stream.getTracks()) track.stop();
      }
      return;
    }

    let port;
    try {
      port = chrome.runtime.connect({ name: "grab-video-capture" });
    } catch {
      if (captured.ownsStream) {
        for (const track of captured.stream.getTracks()) track.stop();
      }
      return;
    }
    const session = {
      port,
      recorder,
      stream: captured.stream,
      ownsStream: captured.ownsStream,
      mimeType,
      totalBytes: 0,
      chunkIndex: 0,
      sendChain: Promise.resolve(),
      durationTimer: null,
      started: false,
      failed: false,
      closed: false,
    };
    videoCaptureSession = session;

    port.onMessage.addListener((message) => {
      if (!message || session.closed) return;
      if (message.type === "ready" && !session.started) {
        session.started = true;
        try {
          recorder.start(1000);
          session.durationTimer = setTimeout(() => {
            try {
              if (recorder.state !== "inactive") recorder.stop();
            } catch {
              abortVideoCaptureSession(session, "recorder_stop_failed");
            }
          }, CAPTURE_MAX_DURATION_MS);
        } catch {
          abortVideoCaptureSession(session, "recorder_start_failed");
        }
      } else if (message.type === "stop") {
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          abortVideoCaptureSession(session, "recorder_stop_failed");
        }
      } else if (message.type === "upload-result" || message.type === "error") {
        closeVideoCaptureSession(session);
      }
    });
    port.onDisconnect.addListener(() => {
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // The port is already gone; release our local capture resources below.
      }
      closeVideoCaptureSession(session);
    });

    recorder.ondataavailable = (event) => {
      const part = event && event.data;
      if (!part || part.size <= 0 || session.failed || session.closed) return;
      if (part.size > MAX_CAPTURE_BYTES - session.totalBytes) {
        abortVideoCaptureSession(session, "recording_too_large");
        return;
      }
      session.totalBytes += part.size;
      session.sendChain = session.sendChain.then(async () => {
        const bytes = new Uint8Array(await part.arrayBuffer());
        for (let offset = 0; offset < bytes.length; offset += CAPTURE_CHUNK_BYTES) {
          if (session.failed || session.closed) return;
          const chunk = bytes.subarray(offset, Math.min(offset + CAPTURE_CHUNK_BYTES, bytes.length));
          session.port.postMessage({
            type: "chunk",
            index: session.chunkIndex,
            data: encodeCaptureChunk(chunk),
          });
          session.chunkIndex += 1;
        }
      });
      session.sendChain.catch(() => abortVideoCaptureSession(session, "recording_transfer_failed"));
    };
    recorder.onerror = () => abortVideoCaptureSession(session, "recorder_failed");
    recorder.onstop = () => {
      if (session.durationTimer !== null) clearTimeout(session.durationTimer);
      session.durationTimer = null;
      session.sendChain.then(() => {
        if (session.failed || session.closed) {
          closeVideoCaptureSession(session);
          return;
        }
        session.port.postMessage({
          type: "complete",
          mimeType: session.mimeType,
          totalBytes: session.totalBytes,
          chunkCount: session.chunkIndex,
        });
      }).catch(() => closeVideoCaptureSession(session));
    };
    try {
      port.postMessage({ type: "start", mimeType });
    } catch {
      closeVideoCaptureSession(session);
    }
  }

  chrome.runtime.onMessage.addListener((msg) => {
    // The worker is ephemeral; its in-memory finds die with it, so it asks
    // tabs to report again after a restart or a tab switch.
    if (msg && msg.type === "grab-start-video-capture") {
      startVideoCapture(
        typeof msg.preferredSource === "string" ? msg.preferredSource : null,
      );
      return;
    }
    if (msg && msg.type === "grab-rescan") {
      lastSent = "";
      requestClosedShadowVideoSnapshot();
      // The worker only rescans after a new playlist path or a worker restart:
      // look for shadow roots that mounted since the last deep walk.
      report({ deep: true });
    }
  });

  report({ deep: true });
}

// Test hook for node:test.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    collectVideos,
    selectCapturableVideo,
    usableVideoSrc,
    MIN_VIDEO_PX,
    pageVideoTitle,
    isActiveVideo,
    normalizeClosedShadowVideoReport,
    mergeClosedShadowVideoSnapshot,
    normalizeMediaSourceUrls,
    markMediaSourceVideos,
    isVideoMediaSource,
    emptyVideoSnapshotRetirement,
    normalizeClosedShadowVideoLifecycle,
  };
}
