// Grab browser extension: video detection and the right-click menu.
// Loaded by background.js (Chrome importScripts) or listed before it
// in manifest.firefox.json; all files share one global scope.
//
// The per-tab detections and their session persistence live in video-state.js.

/// Video-menu state shared with handoff.js's explicit sends: the active tab,
/// the URL list a click index resolves against, and the user's detect-videos
/// setting. Declared here because this module's listeners read it first.
const videoUi = {
  activeTabId: null,
  // undefined means this worker has not restored a session snapshot yet;
  // null means the current worker explicitly has no detected-video menu.
  menuTabId: undefined,
  menuUrls: [],
  menuFrames: [],
  // Fail closed until the stored setting loads (background.js): creators
  // await videoSettingsReady before trusting this flag.
  detectVideosOn: false,
  showContextMenu: SHARED_DEFAULTS.showContextMenu,
};

// --- Video detection ------------------------------------------------------
//
// FDM-style video menu: the content script reports <video> elements the user
// started playing (play-event latch; muted autoplay is noise), and webRequest
// sniffs the HLS/DASH stream manifests (.m3u8/.mpd) that blob:-based MSE
// players actually fetch. Sniffed manifests surface only alongside a played
// video. Detections are kept per tab and offered as right-click menu children;
// a toolbar badge shows the count. Picking an entry hands the URL to the Grab
// desktop app. Segment traffic (.ts/.m4s/...) is ignored so the menu isn't
// flooded with fragments.

const VIDEO_PARENT_ID = "grabVideos";
const VIDEO_ITEM_PREFIX = "grabVideo:";

// Page-world messages are untrusted: enforce both a tab-wide and a per-frame
// token bucket before restoring or mutating any persisted video state.
const MAX_MANIFEST_CANDIDATE_RATE_LIMIT_TABS = 256;
const MANIFEST_CANDIDATE_TAB_BURST = 12;
const MANIFEST_CANDIDATE_TAB_REFILL_PER_MS = 6 / 1000;
const MANIFEST_CANDIDATE_FRAME_BURST = 6;
const MANIFEST_CANDIDATE_FRAME_REFILL_PER_MS = 3 / 1000;
const manifestCandidateRateLimits = new Map();
/// The webRequest sniff path is the primary detection route, not the rare
/// page-message path: legitimate volume (multi-frame players, variant and
/// audio playlists, live polls) far exceeds the body-candidate budget.
/// Its bucket is correspondingly generous while still bounding floods.
const MANIFEST_SNIFF_TAB_BURST = 120;
const MANIFEST_SNIFF_TAB_REFILL_PER_MS = 30 / 1000;
const MANIFEST_SNIFF_FRAME_BURST = 64;
const MANIFEST_SNIFF_FRAME_REFILL_PER_MS = 16 / 1000;
const sniffCandidateRateLimits = new Map();
const MANIFEST_BODY_CANDIDATE_LIMITS = Object.freeze({
  buckets: manifestCandidateRateLimits,
  tabBurst: MANIFEST_CANDIDATE_TAB_BURST,
  tabRefillPerMs: MANIFEST_CANDIDATE_TAB_REFILL_PER_MS,
  frameBurst: MANIFEST_CANDIDATE_FRAME_BURST,
  frameRefillPerMs: MANIFEST_CANDIDATE_FRAME_REFILL_PER_MS,
});
const MANIFEST_SNIFF_LIMITS = Object.freeze({
  buckets: sniffCandidateRateLimits,
  tabBurst: MANIFEST_SNIFF_TAB_BURST,
  tabRefillPerMs: MANIFEST_SNIFF_TAB_REFILL_PER_MS,
  frameBurst: MANIFEST_SNIFF_FRAME_BURST,
  frameRefillPerMs: MANIFEST_SNIFF_FRAME_REFILL_PER_MS,
});

function refillManifestCandidateBucket(bucket, now, capacity, refillPerMs) {
  const elapsed = Math.max(0, now - bucket.updatedAt);
  bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerMs);
  bucket.updatedAt = Math.max(bucket.updatedAt, now);
}

/// Consume one tab-wide and one frame-specific slot for a page-originated
/// manifest candidate. The LRU maps stay bounded across tabs and frames.
function allowManifestBodyCandidate(
  tabId,
  frameId,
  now = Date.now(),
  limits = MANIFEST_BODY_CANDIDATE_LIMITS,
) {
  if (
    !Number.isInteger(tabId) || tabId < 0 ||
    !Number.isInteger(frameId) || frameId < 0 ||
    !Number.isFinite(now)
  ) return false;
  const { buckets, tabBurst, tabRefillPerMs: tabRefill } = limits;
  const { frameBurst, frameRefillPerMs: frameRefill } = limits;

  let tab = buckets.get(tabId);
  if (!tab) {
    if (buckets.size >= MAX_MANIFEST_CANDIDATE_RATE_LIMIT_TABS) {
      buckets.delete(buckets.keys().next().value);
    }
    tab = {
      bucket: { tokens: tabBurst, updatedAt: now },
      frames: new Map(),
    };
    buckets.set(tabId, tab);
  } else {
    buckets.delete(tabId);
    buckets.set(tabId, tab);
  }

  let frameBucket = tab.frames.get(frameId);
  if (!frameBucket) {
    if (tab.frames.size >= MAX_VIDEO_FRAMES) {
      tab.frames.delete(tab.frames.keys().next().value);
    }
    frameBucket = { tokens: frameBurst, updatedAt: now };
    tab.frames.set(frameId, frameBucket);
  } else {
    tab.frames.delete(frameId);
    tab.frames.set(frameId, frameBucket);
  }

  refillManifestCandidateBucket(tab.bucket, now, tabBurst, tabRefill);
  refillManifestCandidateBucket(frameBucket, now, frameBurst, frameRefill);

  if (tab.bucket.tokens < 1 || frameBucket.tokens < 1) return false;
  tab.bucket.tokens -= 1;
  frameBucket.tokens -= 1;
  return true;
}

/// Callback-compatible context-menu removal: manifest declares
/// minimum_chrome_version 102, but promise-returning chrome.contextMenus
/// methods need Chrome 123+. These work on both.
function removeAllContextMenus() {
  return new Promise((resolve) => {
    try {
      chrome.contextMenus.removeAll(() => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function removeContextMenu(id) {
  return new Promise((resolve) => {
    try {
      chrome.contextMenus.remove(id, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

function createContextMenu() {
  chrome.contextMenus.create({
    id: "sendToGrab",
    title: "Download with Grab",
    contexts: ["link", "video", "audio", "image", "page"],
  });
}

/// Reconcile the main menu item after browser startup. Context-menu entries
/// normally persist, but recreating this one repairs a missing item without
/// clearing the detected-video submenu or disturbing other extension menus.
async function restoreMainContextMenu() {
  let settings;
  try {
    settings = await getSettings();
  } catch (error) {
    console.error("Grab: could not load context-menu settings at browser startup", error);
    return;
  }

  videoUi.showContextMenu = settings.showContextMenu;
  await removeContextMenu("sendToGrab");
  if (settings.showContextMenu) createContextMenu();
}


/// The HLS fetch policy needs the requesting frame's origin to distinguish a
/// local player's own manifest from a public frame's attempt to probe a host.
/// The top-level tab URL remains the fallback for frame 0, where it is the
/// requesting document's own origin.
async function tabOriginForHlsFetch(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab && typeof tab.url === "string" ? new URL(tab.url).origin : null;
  } catch {
    return null;
  }
}

/// HTTP(S) origin of a URL or origin string; null for opaque or non-web values.
function hlsOriginOf(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/// Origin of the frame that made a webRequest observation. `initiator` is the
/// requesting frame's origin; `documentUrl` identifies that frame's document.
function hlsRequesterOriginFromDetails(details) {
  return hlsOriginOf(details && details.initiator) ||
    hlsOriginOf(details && details.documentUrl) ||
    hlsOriginOf(details && details.originUrl);
}

/// Origin of the content-script frame that reported a manifest candidate.
function hlsRequesterOriginFromSender(sender) {
  return hlsOriginOf(sender && sender.origin) ||
    hlsOriginOf(sender && sender.url);
}

/// Remember which frame origin requested a sniffed URL. A manifest candidate
/// can come from any subframe, including a cross-origin one, so the top-level
/// tab origin must not authorize a private-host fetch on its behalf.
function noteSniffedUrlOrigin(finds, frameId, url, requesterOrigin) {
  if (!finds) return false;

  const allOrigins = finds.sniffedUrlOriginsByFrame instanceof Map
    ? finds.sniffedUrlOriginsByFrame
    : null;
  const origins = allOrigins && allOrigins.get(frameId);

  // A manifest response without a trustworthy document origin must revoke
  // any older origin for that URL. Frame IDs are reused across subframe
  // navigations, so retaining the previous value could authorize a later
  // private-host fetch on behalf of the wrong document.
  if (!requesterOrigin) {
    if (!(origins instanceof Map) || !origins.delete(url)) return false;
    if (origins.size === 0) allOrigins.delete(frameId);
    return true;
  }

  if (!(finds.sniffedUrlOriginsByFrame instanceof Map)) {
    finds.sniffedUrlOriginsByFrame = new Map();
  }
  let current = finds.sniffedUrlOriginsByFrame.get(frameId);
  if (!current) {
    finds.sniffedUrlOriginsByFrame.set(frameId, current = new Map());
  }
  const changed = current.get(url) !== requesterOrigin;
  // Refresh insertion order for the bounded LRU, but report a state change
  // only when the value changes so live playlist reloads do not force writes.
  current.delete(url);
  current.set(url, requesterOrigin);
  while (current.size > MAX_MANIFESTS_PER_FRAME) {
    current.delete(current.keys().next().value);
  }
  return changed;
}

function sniffedUrlOrigin(finds, frameId, url) {
  const origins = finds && finds.sniffedUrlOriginsByFrame instanceof Map
    ? finds.sniffedUrlOriginsByFrame.get(frameId)
    : null;
  return origins instanceof Map ? origins.get(url) || null : null;
}

/// Origin of the frame that requested a sniffed URL. An unknown subframe origin
/// stays null: it must never borrow the top-level page's private origin.
function hlsRequesterOriginFor(finds, frameId, url, tabOrigin = null) {
  return sniffedUrlOrigin(finds, frameId, url) ||
    (frameId === 0 ? tabOrigin : null);
}

// Keep the complete context-menu name, including a truncation ellipsis,
// within 32 grapheme clusters. File/folder names and page titles share the cap.
const NAME_MAX = 32;
const TITLE_MAX = 32;
const LABEL_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function labelCharacters(text) {
  return Array.from(LABEL_SEGMENTER.segment(text), ({ segment }) => segment);
}

/// Cut `text` to at most `max` grapheme clusters, counting the ellipsis.
/// Titles may back up to the last word boundary in the final 40%; file and
/// folder names use the full available prefix.
function clipLabel(text, max, { wordBoundary = false } = {}) {
  const chars = labelCharacters(text);
  if (chars.length <= max) return text;
  const prefixLimit = Math.max(0, max - 1);
  let head = chars.slice(0, prefixLimit);
  if (wordBoundary) {
    const space = head.lastIndexOf(" ");
    if (space >= Math.floor(prefixLimit * 0.6)) head = head.slice(0, space);
    while (head.length > 0 && head[head.length - 1] === " ") head.pop();
  }
  return head.join("") + "…";
}

const shorten = (text) => clipLabel(text, NAME_MAX);
const shortenTitle = (text) => clipLabel(text, TITLE_MAX, { wordBoundary: true });

/// Last path segment of a URL, decoded ("my%20clip.mp4" -> "my clip.mp4").
/// Empty when there is none.
function fileNameOf(url) {
  let last;
  try {
    last = new URL(url).pathname.split("/").filter(Boolean).pop() || "";
  } catch {
    return "";
  }
  try {
    return decodeURIComponent(last);
  } catch {
    return last; // malformed escape: show it raw
  }
}

// File or folder names that say nothing about the video: stream entry points
// ("master.m3u8", "index.mp4") and generic folders ("hls", "videos", "cdn").
const GENERIC_NAME_BASE = /^(?:master|index|playlist|manifest|main|stream|video|videos|media|movie|output|source|default|hls|dash|vod|file|files|content|play|chunklist|prog_index|cdn|static|assets?)(?:[._-]?\d+p?)?$/i;
// Machine-generated names: UUIDs, long hex ids and long digit strings.
const OPAQUE_NAME_BASE = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{12,}$/i,
  /^\d{5,}$/,
];

function withoutExtension(name) {
  return String(name || "").replace(/\.[a-z0-9]{2,5}$/i, "");
}

/// True when a file or folder name is generic or machine-generated and so
/// would be a poor label.
function isUninformativeName(name) {
  const base = withoutExtension(name);
  return !base || GENERIC_NAME_BASE.test(base) || OPAQUE_NAME_BASE.some((re) => re.test(base));
}

/// Nearest folder above the file whose name is descriptive, decoded
/// ("/hls/Big%20Buck/720p/index.m3u8" -> "Big Buck"); empty when none is.
function descriptiveFolderOf(url) {
  try {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    segments.pop();
    for (let i = segments.length - 1; i >= 0; i--) {
      let segment;
      try {
        segment = decodeURIComponent(segments[i]);
      } catch {
        segment = segments[i];
      }
      if (!isUninformativeName(segment) && !isHlsRenditionPlaylistPath(segment)) return segment;
    }
  } catch {
    // Not a URL: no folder name.
  }
  return "";
}

/// Name a stream from its own player/URL evidence. The shared page title is
/// deliberately ignored: several streams on one page would all share it.
function videoName(url, index, kind, playerTitle = "") {
  const file = fileNameOf(url);
  const ownTitle = String(playerTitle || "").replace(/\s+/g, " ").trim();
  const informativeFile = file && !isUninformativeName(file);

  if (ownTitle) return shortenTitle(ownTitle);
  if (informativeFile) return shorten(file);
  if (isManifestKind(kind)) {
    const folder = descriptiveFolderOf(url);
    if (folder) return shorten(folder);
  }
  return file ? shorten(file) : "Video " + (index + 1);
}

/// Bound player-reported decoded heights before using them in a label.
function boundedVideoHeight(height) {
  return Number.isFinite(height) && height > 0 && height <= MAX_VIDEO_HEIGHT
    ? Math.floor(height)
    : 0;
}

/// One row for an HLS master or DASH manifest: hand the original manifest to
/// Grab, whose yt-dlp still chooses the actual download quality. The optional
/// height is the rendition currently decoded by the browser player.
function manifestMenuRows(url, height) {
  const boundedHeight = boundedVideoHeight(height);
  return [{ quality: boundedHeight > 0 ? `${boundedHeight}p` : "", url }];
}

/// Row for a direct file: the height the player reported, when known.
function directMenuRow(url, height) {
  const boundedHeight = boundedVideoHeight(height);
  return { quality: boundedHeight > 0 ? `${boundedHeight}p` : "", url };
}

/// Text of one menu row. "%" is doubled: menu titles treat "%s" as the
/// selected text.
function menuRowTitle(name, quality) {
  // Menu titles give two characters special meaning: "%s" is replaced with the
  // selection and "&" marks the next character as an access key (and is not
  // shown). Page-controlled names contain both ("Tom & Jerry", "100%"), so
  // double each to display them literally.
  return (quality ? `${name} • ${quality}` : name)
    .replace(/&/g, "&&")
    .replace(/%/g, "%%");
}

/// Menu model for one detected URL: {url, kind, rows}. `ctx.height` is
/// the height the player reported for a direct file.
function buildVideoEntry(url, ctx = {}) {
  const kind = manifestKind(url) || (isManifestKind(ctx.kind) ? ctx.kind : null);
  const rows = kind
    ? manifestMenuRows(url, ctx.height)
    : [directMenuRow(url, ctx.height)];
  return { url, kind, rows };
}

/// Two videos can share a label (same page title word): number the repeats.
function uniqueLabels(labels) {
  const seen = new Map();
  return labels.map((label) => {
    const n = (seen.get(label) || 0) + 1;
    seen.set(label, n);
    return n > 1 ? `${label} (${n})` : label;
  });
}


/// Directory key for standard-named HLS/DASH manifests. A direct rendition
/// beside the manifest belongs to the same stream family, not a second video.
function manifestFolderKey(url, kind) {
  try {
    const p = new URL(url);
    const basename = p.pathname.split("/").filter(Boolean).pop() || "";
    const namedManifest =
      /^(?:hlsplaylist|dashplaylist|master|index|playlist|manifest|stream|dash|chunklist(?:[_-].*)?|prog_index(?:[_-].*)?)(?:[_-][a-z0-9]+)?\.(?:m3u8|m3u|mpd)$/i.test(basename);
    const extensionlessManifest =
      isManifestKind(kind) &&
      !/\.[a-z0-9]{2,8}$/i.test(basename);
    if (!namedManifest && !extensionlessManifest) return null;
    const slash = p.pathname.lastIndexOf("/");
    const parent = slash > 0 ? p.pathname.slice(0, slash) : "/";
    return `${p.origin}${parent}`;
  } catch {
    return null;
  }
}

/// Prefer confirmed HLS masters over only the child playlists they explicitly
/// reference. Public hosts are inspected by Grab through its guarded resolver;
/// syntactically private hosts retain the existing private-page-only local path.
/// Unknown playlists, unrelated streams, DASH manifests, and direct files stay.
function hlsPlaylistNameHints(urls, finds = null, frameId = null) {
  // A parent and child can share their path with a separate stream whose ID
  // lives in the query string. Group name hints by the retained query identity
  // so a master for one stream cannot hide another stream's rendition URL.
  const mastersByFolder = new Map();
  const childrenByFolder = new Map();
  for (const url of urls || []) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const basename = parsed.pathname.split("/").filter(Boolean).pop() || "";
    const parent = parsed.pathname.slice(0, Math.max(1, parsed.pathname.lastIndexOf("/")));
    const folder = parsed.origin + parent;
    const identity = videoUrlIdentityKey(url, finds, frameId);
    const queryIdentity = videoUrlQueryIdentityKey(url, finds, frameId);
    const isMaster =
      /^(?:master|index|playlist|hlsplaylist|stream)(?:[_-][a-z0-9]+)?\.(?:m3u8|m3u)$/i.test(basename);
    const isChild =
      /^(?:chunklist|prog_index)(?:[_-].*)?\.(?:m3u8|m3u)$/i.test(basename);

    if (isMaster) {
      let variants = mastersByFolder.get(folder);
      if (!variants) mastersByFolder.set(folder, variants = new Map());
      let identities = variants.get(queryIdentity);
      if (!identities) variants.set(queryIdentity, identities = new Set());
      identities.add(identity);
    } else if (isChild) {
      let variants = childrenByFolder.get(folder);
      if (!variants) childrenByFolder.set(folder, variants = new Map());
      let identities = variants.get(queryIdentity);
      if (!identities) variants.set(queryIdentity, identities = new Set());
      identities.add(identity);
    }
  }

  const hintedChildren = new Set();
  for (const [folder, masterVariants] of mastersByFolder) {
    // Multiple stream IDs in one directory make the folder hint ambiguous.
    if (masterVariants.size !== 1) continue;
    const [[queryIdentity, masterIdentities]] = [...masterVariants];
    if (masterIdentities.size !== 1) continue;
    for (const child of (childrenByFolder.get(folder)?.get(queryIdentity) || [])) {
      hintedChildren.add(child);
    }
  }
  return hintedChildren;
}

const HLS_RENDITION_HEIGHTS = new Set([
  144, 240, 360, 426, 480, 540, 576, 720, 1080, 1440, 2160, 4320,
]);
// Same-directory renditions are collapsed only beneath a master-looking name
// (or a parent whose name prefixes the child's), never beneath any earlier
// playlist: a single-rendition content file may legitimately sit next to one.
const HLS_MASTER_NAME = /^(?:master|playlist|index|manifest|main|stream|hls|abr|all)(?:[._-].*)?$/i;
const MAX_NESTED_RENDITION_DEPTH = 3;

/// One path token that identifies a quality level. Bare numbers count only
/// when they are standard video heights, so ids and years (1234, 2024) and
/// ordinary words never look like renditions.
function isHlsRenditionToken(token) {
  const value = String(token || "").toLowerCase();
  if (/^(?:variant|level)\d*$/.test(value)) return true;
  if (/^\d{3,4}p$/.test(value)) return true;
  if (/^\d{2,5}k(?:bps)?$/.test(value)) return true;
  return /^\d{3,4}$/.test(value) && HLS_RENDITION_HEIGHTS.has(Number(value));
}

/// A rendition playlist must carry a recognizable quality/variant marker in
/// the path it is judged by (callers pass only the part below the parent).
function isHlsRenditionPlaylistPath(path) {
  const parts = String(path || "").split("/").filter(Boolean);
  return parts.some((part) => {
    const name = part.replace(/\.m3u8?$/i, "");
    if (/^(?:chunklist|prog_index)(?:[._-].*)?$/i.test(name)) return true;
    return name.split(/[._-]+/).some(isHlsRenditionToken);
  });
}

/// A playlist is a child when it identifies itself as a rendition and an
/// earlier-requested, non-rendition playlist on the same origin sits in the
/// same directory (master-looking or name-prefix related) or up to
/// MAX_NESTED_RENDITION_DEPTH directories above it. Request order, not
/// loadstart, is the evidence, so players that fetch renditions before
/// attaching their media element are handled. Marker evidence is taken only
/// from the path below the parent, so a marker in a shared directory cannot
/// turn an unrelated newer master into a "child".
function nestedHlsPlaylistChildKeys(urls, firstSeenTimes, finds = null, frameId = null) {
  if (!(firstSeenTimes instanceof Map)) return new Set();
  const playlists = [];
  for (const url of urls || []) {
    if (!isHlsPlaylistUrl(url)) continue;
    try {
      const parsed = new URL(url);
      const slash = parsed.pathname.lastIndexOf("/");
      const directory = slash > 0 ? parsed.pathname.slice(0, slash + 1) : "/";
      playlists.push({
        origin: parsed.origin,
        path: parsed.pathname,
        directory,
        filename: parsed.pathname.slice(slash + 1),
        key: videoUrlIdentityKey(url, finds, frameId),
        firstSeenAt: firstSeenTimes.get(videoUrlIdentityKey(url, finds, frameId)),
      });
    } catch {
      // Invalid playlist URLs are not candidates.
    }
  }

  const stripExtension = (name) => name.replace(/\.m3u8?$/i, "");
  const childKeys = new Set();
  for (const parent of playlists) {
    if (
      !Number.isFinite(parent.firstSeenAt) ||
      isHlsRenditionPlaylistPath(parent.filename)
    ) continue;
    const parentBase = stripExtension(parent.filename);
    for (const child of playlists) {
      if (
        child.origin !== parent.origin ||
        child.path === parent.path ||
        !child.directory.startsWith(parent.directory) ||
        !Number.isFinite(child.firstSeenAt) ||
        child.firstSeenAt <= parent.firstSeenAt
      ) continue;

      const nestedDirectoryParts = child.directory
        .slice(parent.directory.length)
        .split("/")
        .filter(Boolean);
      if (nestedDirectoryParts.length > MAX_NESTED_RENDITION_DEPTH) continue;
      if (nestedDirectoryParts.length === 0) {
        const childBase = stripExtension(child.filename);
        const prefixRelated =
          childBase.length > parentBase.length &&
          childBase.toLowerCase().startsWith(parentBase.toLowerCase()) &&
          /[._-]/.test(childBase[parentBase.length]);
        if (!HLS_MASTER_NAME.test(parentBase) && !prefixRelated) continue;
      } else if (parent.directory === "/") {
        continue;
      }
      if (isHlsRenditionPlaylistPath([...nestedDirectoryParts, child.filename].join("/"))) {
        childKeys.add(child.key);
      }
    }
  }
  return childKeys;
}

async function preferMasterPlaylists(
  urls,
  tabOrigin = null,
  sniffedUrls = [],
  inspectPublic = inspectHlsPlaylistWithGrab,
  finds = null,
  frameId = null,
  pageFetchDetails = null,
) {
  const manifests = [...new Set((sniffedUrls || []).filter(isHlsPlaylistUrl))];
  if (manifests.length === 0) return urls || [];

  let batchInspector = inspectPublic;
  if (inspectPublic === inspectHlsPlaylistWithGrab) {
    const hasPublicPlaylist = manifests.some((value) => {
      try {
        return !isPrivateNetworkHost(new URL(value).hostname);
      } catch {
        return false;
      }
    });
    if (hasPublicPlaylist) {
      batchInspector = await createHlsInspectionInspectorForBatch();
      if (!batchInspector) batchInspector = async () => null;
    }
  }

  const results = new Map();
  let next = 0;
  const workers = Array.from(
    { length: Math.min(HLS_PLAYLIST_FETCH_CONCURRENCY, manifests.length) },
    async () => {
      while (next < manifests.length) {
        const index = next++;
        const url = manifests[index];
        // Only a captured master answers what this filter needs: a media
        // playlist or a truncated prefix must not suppress the network
        // inspection that can still classify the stream.
        const captured = capturedHlsInspection(finds, url, frameId);
        results.set(
          url,
          (captured && captured.is_master ? captured : null) ||
            await inspectHlsPlaylist(
              url,
              hlsRequesterOriginFor(finds, frameId, url, tabOrigin),
              batchInspector,
              pageFetchDetails,
            ),
        );
      }
    },
  );
  await Promise.all(workers);

  const masterKeys = new Set();
  const childKeys = hlsPlaylistNameHints(manifests, finds, frameId);
  for (const url of manifests) {
    const inspection = results.get(url);
    if (!inspection || inspection.is_master !== true) continue;
    masterKeys.add(videoUrlIdentityKey(url, finds, frameId));

    // The inspection API deliberately returns path-only child keys so it
    // never echoes signed query strings. Re-associate those paths with the
    // browser-observed candidates only when their retained query identity
    // matches this master; otherwise a sibling stream can be hidden.
    const masterQueryIdentity = videoUrlQueryIdentityKey(url, finds, frameId);
    for (const childPath of inspection.child_keys) {
      for (const candidate of manifests) {
        if (
          urlPathKey(candidate) === childPath &&
          videoUrlQueryIdentityKey(candidate, finds, frameId) === masterQueryIdentity
        ) childKeys.add(videoUrlIdentityKey(candidate, finds, frameId));
      }
    }
  }

  if (childKeys.size === 0) return urls || [];
  return (urls || []).filter((url) => {
    if (!isHlsPlaylistUrl(url)) return true;
    const key = videoUrlIdentityKey(url, finds, frameId);
    return masterKeys.has(key) || !childKeys.has(key);
  });
}

/// Merge DOM-reported video sources with sniffed requests. Ignore rotating auth
/// query strings and group a direct rendition with its manifest directory only
/// when that directory holds a single stream family. Distinct manifests keep
/// distinct entries, so a second video in the same directory is not dropped.
function mergeVideoFinds(domVideos, sniffedUrls, kinds, finds = null, frameId = null) {
  const candidates = [];
  for (const v of domVideos || []) {
    if (v && typeof v.src === "string" && v.src) {
      candidates.push({ url: v.src, fromDom: true, kind: null });
    }
  }
  for (const url of sniffedUrls || []) {
    if (typeof url !== "string" || !url) continue;
    const kind = (kinds && kinds.get(videoUrlIdentityKey(url, finds, frameId))) || null;
    candidates.push({ url, fromDom: false, kind });
  }

  // One folder index owns each retained query identity and its resolved
  // protocol-family lookups. HLS and DASH are alternates only when each side
  // contributes exactly one manifest; unrelated stream IDs stay separate.
  const byFolder = new Map();
  for (const item of candidates) {
    const kind = manifestKind(item.url) || item.kind;
    if (!isManifestKind(kind)) continue;
    const folder = manifestFolderKey(item.url, kind);
    if (!folder) continue;
    const queryIdentity = videoUrlQueryIdentityKey(item.url, finds, frameId);
    let folderEntry = byFolder.get(folder);
    if (!folderEntry) {
      folderEntry = { buckets: new Map(), allFamilyIds: new Set() };
      byFolder.set(folder, folderEntry);
    }
    let family = folderEntry.buckets.get(queryIdentity);
    if (!family) {
      family = {
        hls: new Set(),
        dash: new Set(),
        manifest: new Set(),
        familyFor: new Map(),
        familyIds: new Set(),
      };
      folderEntry.buckets.set(queryIdentity, family);
    }
    family[kind].add(videoUrlIdentityKey(item.url, finds, frameId));
  }

  for (const folderEntry of byFolder.values()) {
    const { allFamilyIds } = folderEntry;
    for (const family of folderEntry.buckets.values()) {
      const hls = [...family.hls];
      const dash = [...family.dash];
      const paired = hls.length === 1 && dash.length === 1;
      const addFamily = (identity, familyId) => {
        family.familyFor.set(identity, familyId);
        family.familyIds.add(familyId);
        allFamilyIds.add(familyId);
      };
      for (const identity of hls) addFamily(identity, paired ? hls[0] : identity);
      for (const identity of dash) addFamily(identity, paired ? hls[0] : identity);
      for (const identity of family.manifest) addFamily(identity, identity);
    }
  }

  const groups = new Map();
  candidates.forEach((item, order) => {
    const kind = manifestKind(item.url) || item.kind;
    let key;
    if (isManifestKind(kind)) {
      const folder = manifestFolderKey(item.url, kind);
      const queryIdentity = videoUrlQueryIdentityKey(item.url, finds, frameId);
      const identity = videoUrlIdentityKey(item.url, finds, frameId);
      key = byFolder.get(folder)?.buckets.get(queryIdentity)?.familyFor.get(identity) || identity;
    } else {
      try {
        const p = new URL(item.url);
        const slash = p.pathname.lastIndexOf("/");
        const parent = slash > 0 ? p.pathname.slice(0, slash) : "/";
        const siblingFolder = `${p.origin}${parent}`;
        const queryIdentity = videoUrlQueryIdentityKey(item.url, finds, frameId);
        const folderEntry = byFolder.get(siblingFolder);
        const matchingFamilies = folderEntry?.buckets.get(queryIdentity)?.familyIds;
        // Prefer the exact retained query identity when it identifies one family.
        // Otherwise, only the folder's single-family fallback may absorb this
        // direct rendition; ambiguous folders must keep candidates separate.
        const allFamilies = folderEntry?.allFamilyIds;
        const families = matchingFamilies && matchingFamilies.size === 1
          ? matchingFamilies
          : allFamilies;
        key = families && families.size === 1
          ? [...families][0]
          : videoUrlIdentityKey(item.url, finds, frameId);
      } catch {
        key = videoUrlIdentityKey(item.url, finds, frameId);
      }
    }

    // Prefer a master playlist (HLS, then DASH) over a rendition-only MP4,
    // which may omit the audio track. When no manifest exists, keep the
    // player-reported URL ahead of a sniffed duplicate.
    const priority =
      kind === "hls" ? 30 :
      kind === "dash" ? 20 :
      kind === "manifest" ? 25 :
      item.fromDom ? 10 : 5;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, { url: item.url, priority, order });
    } else if (priority > existing.priority) {
      existing.url = item.url;
      existing.priority = priority;
    }
  });

  return [...groups.values()]
    .sort((a, b) => a.order - b.order)
    .map((item) => item.url);
}

// A manifest must precede an element's resource start and be close enough to
// that event to be a plausible request for the same playback session.

function domVideosFor(tabId) {
  const f = videoFinds.get(tabId);
  if (!f) return [];
  const out = [];
  for (const videos of f.frames.values()) out.push(...videos);
  return out;
}


function mediaUrlsForFrame(finds, frameId) {
  return finds.mediaByFrame instanceof Map ? finds.mediaByFrame.get(frameId) || [] : [];
}



function videoManifestPriority(url, kinds, finds = null, frameId = null) {
  const kind = manifestKind(url) || (kinds && kinds.get(videoUrlIdentityKey(url, finds, frameId)));
  return kind === "hls" ? 30 : kind === "manifest" ? 25 : kind === "dash" ? 20 : 0;
}

/// A lone active player owns every manifest observed in its frame. With
/// concurrent players, use each stream's first request time to disambiguate.
async function bestManifestForVideo(tabId, finds, frameId, candidates, targetVideo = null) {
  if (!candidates || candidates.length === 0) return null;
  const kinds = kindsForFrame(finds, frameId);
  const firstSeenTimes = sniffFirstSeenTimesForFrame(finds, frameId);
  const loadStartedAt = targetVideo && targetVideo.loadStartedAt;
  let resolved = [...candidates];
  const nestedChildKeys = nestedHlsPlaylistChildKeys(
    resolved,
    firstSeenTimes,
    finds,
    frameId,
  );
  if (nestedChildKeys.size > 0) {
    resolved = resolved.filter((url) => !nestedChildKeys.has(videoUrlIdentityKey(url, finds, frameId)));
  }
  if (resolved.length > 1) {
    resolved = await preferMasterPlaylists(
      resolved,
      await tabOriginForHlsFetch(tabId),
      resolved,
      undefined,
      finds,
      frameId,
      { tabId, frameId },
    );
  }
  const merged = mergeVideoFinds([], resolved, kinds, finds, frameId);
  const timingFor = (url) => {
    const firstSeenAt = firstSeenTimes.get(videoUrlIdentityKey(url, finds, frameId));
    if (!Number.isFinite(firstSeenAt)) {
      return { phase: 2, distance: Number.POSITIVE_INFINITY };
    }
    if (!Number.isFinite(loadStartedAt)) {
      return { phase: 1, distance: firstSeenAt };
    }
    return firstSeenAt <= loadStartedAt
      ? { phase: 0, distance: loadStartedAt - firstSeenAt }
      : { phase: 1, distance: firstSeenAt - loadStartedAt };
  };
  merged.sort((a, b) => {
    const rankDifference = videoManifestPriority(b, kinds, finds, frameId) - videoManifestPriority(a, kinds, finds, frameId);
    if (rankDifference !== 0) return rankDifference;
    const aTiming = timingFor(a);
    const bTiming = timingFor(b);
    if (aTiming.phase !== bTiming.phase) return aTiming.phase - bTiming.phase;
    return aTiming.distance - bTiming.distance;
  });

  const firstTiming = merged.length > 1 ? timingFor(merged[0]) : null;
  const secondTiming = merged.length > 1 ? timingFor(merged[1]) : null;
  if (
    firstTiming &&
    secondTiming &&
    firstTiming.phase === 0 &&
    secondTiming.phase === 0 &&
    videoManifestPriority(merged[0], kinds, finds, frameId) === videoManifestPriority(merged[1], kinds, finds, frameId) &&
    Math.abs(firstTiming.distance - secondTiming.distance) <= VIDEO_MANIFEST_ATTRIBUTION_TIE_MS
  ) {
    // The candidates were already scoped to this video by attribution, so
    // a tie here is a master fetched back-to-back with its rendition whose
    // collapse inspection was unavailable (e.g. a referer-protected CDN
    // rejecting the Grab app's credential-less fetch). Prefer the
    // master-named playlist over dropping the detection entirely.
    const baseNameOf = (url) => withoutExtension(fileNameOf(url));
    // Strong master names win first: `index-v1-a1`-style variant files are
    // master-shaped only under the broad collapse regex, so a plain
    // `master`/`main` beside one must not become ambiguous.
    const strongMasterNamed = [merged[0], merged[1]].filter((url) =>
      /^(?:master|playlist|manifest|main|stream)(?:[._-].*)?$/i.test(baseNameOf(url)),
    );
    if (strongMasterNamed.length === 1) return strongMasterNamed[0];
    const masterNamed = [merged[0], merged[1]].filter((url) =>
      HLS_MASTER_NAME.test(baseNameOf(url)),
    );
    if (masterNamed.length === 1) return masterNamed[0];
    // Both or neither master-named: genuinely ambiguous (e.g. two equal-rank
    // masters for different streams), so keep the null outcome.
    return null;
  }
  return merged[0] || null;
}

/// Resolve a blob element to its single best attributed stream URL. Passing the
/// element keeps right-click behavior aligned with the global menu even when
/// several players share a frame.
async function resolvedBlobVideoUrlForFrame(tabId, frameId, targetVideo = null) {
  const finds = videoFinds.get(tabId);
  if (!finds) return null;
  if (pruneExpiredRetiredFrames(finds)) await persistVideoFinds(tabId);
  pruneExpiredAdaptiveQueryMarkers(finds, frameId);
  if (finds.retiredFrames instanceof Map && finds.retiredFrames.has(frameId)) return null;
  const videos = finds.frames.get(frameId) || [];
  const video = targetVideo || (videos.length === 1 ? videos[0] : null);
  if (!video || video.blob !== true || !videos.includes(video)) return null;
  const manifests = sniffedManifestsForFrame(finds, frameId);
  const sniffTimes = sniffTimesForFrame(finds, frameId);
  const firstSeenTimes = sniffFirstSeenTimesForFrame(finds, frameId);
  return resolveOpaqueVideoUrl(
    tabId, finds, frameId, videos, video, manifests, sniffTimes, firstSeenTimes,
  );
}

/// Resolve a Blob-backed <video> to its attributed manifest, else a unique
/// verified whole-media URL. This is the same core used by right-click.
async function resolveOpaqueVideoUrl(
  tabId, finds, frameId, videos, video, manifests, sniffTimes, firstSeenTimes,
) {
  const attributed = attributedManifestUrlsForVideo(
    videos,
    video,
    manifests,
    sniffTimes,
    firstSeenTimes,
    finds,
    frameId,
  );
  const best = await bestManifestForVideo(tabId, finds, frameId, attributed, video);
  if (best) return best;

  // Only an opaque (blob:) player may fall back to a complete progressive file.
  // A segment-valued <video src> is a slice of a segmented stream, so a
  // complete MP4 observed in the same frame (a preroll, a preview) is not that
  // player's stream and must never be attributed to it.
  if (!video || video.blob !== true) return null;
  const wholeMedia = wholeMediaUrlsForFrame(finds, frameId);
  const attributedMedia = attributedManifestUrlsForVideo(
    videos,
    video,
    wholeMedia,
    sniffTimes,
    firstSeenTimes,
    finds,
    frameId,
  );
  const uniqueMedia = dedupeVideoUrlsByPath(
    attributedMedia.map((url) => ({ url, frameId })),
    finds,
  );
  return uniqueMedia.length === 1 ? uniqueMedia[0].url : null;
}

function videoUrlCandidateObservedAt(finds, url, frameId = null) {
  let newest = Number.NEGATIVE_INFINITY;

  const observedFrameIds = Number.isInteger(frameId)
    ? [frameId]
    : [...finds.frames.keys(), ...(finds.sniffedByFrame instanceof Map ? finds.sniffedByFrame.keys() : [])];
  for (const observedFrameId of new Set(observedFrameIds)) {
    const videos = finds.frames.get(observedFrameId) || [];
    for (const video of videos || []) {
      if (
        video &&
        video.src === url &&
        Number.isFinite(video.loadStartedAt)
      ) newest = Math.max(newest, video.loadStartedAt);
    }
    const sniffed = finds.sniffedByFrame instanceof Map
      ? finds.sniffedByFrame.get(observedFrameId) || []
      : [];
    const media = finds.mediaByFrame instanceof Map
      ? finds.mediaByFrame.get(observedFrameId) || []
      : [];
    const observedUrls = [...sniffed, ...media];
    if (observedUrls.includes(url)) {
      const times = finds.sniffTimesByFrame instanceof Map
        ? finds.sniffTimesByFrame.get(observedFrameId)
        : null;
      const observedAt = times instanceof Map
        ? times.get(videoUrlIdentityKey(url, finds, observedFrameId))
        : null;
      if (Number.isFinite(observedAt)) newest = Math.max(newest, observedAt);
    }
  }

  // A network-only frame can hold a manifest without a DOM report.
  for (const [observedFrameId, observedUrls] of finds.sniffedByFrame || []) {
    if ((Number.isInteger(frameId) && observedFrameId !== frameId) || finds.frames.has(observedFrameId) || !observedUrls.includes(url)) continue;
    const times = finds.sniffTimesByFrame instanceof Map
      ? finds.sniffTimesByFrame.get(observedFrameId)
      : null;
    const observedAt = times instanceof Map
      ? times.get(videoUrlIdentityKey(url, finds, observedFrameId))
      : null;
    if (Number.isFinite(observedAt)) newest = Math.max(newest, observedAt);
  }
  return newest;
}

function videoUrlCandidatePriority(finds, url, frameId = null) {
  const kind = manifestKind(url) || detectedKindForUrl(finds, url, frameId);
  return kind === "hls" ? 30
    : kind === "manifest" ? 25
    : kind === "dash" ? 20
    : 10;
}


/// Deduplicate URL/frame candidates while retaining non-auth query parameters.
/// Identity may span frames, but ranking always uses the frame that observed
/// each candidate. Ties prefer the most recently observed resource.
function dedupeVideoUrlsByPath(candidates, finds, { crossFrame = false } = {}) {
  const selected = new Map();
  for (const candidate of candidates || []) {
    const url = candidate && candidate.url;
    const frameId = Number.isInteger(candidate && candidate.frameId)
      ? candidate.frameId
      : null;
    if (typeof url !== "string" || !fitsGrabUrl(url)) continue;
    const identityFrameId = crossFrame ? null : frameId;
    const key = videoUrlIdentityKey(url, finds, identityFrameId);
    const priority = videoUrlCandidatePriority(finds, url, frameId);
    const observedAt = videoUrlCandidateObservedAt(finds, url, frameId);
    const previous = selected.get(key);
    if (
      !previous ||
      priority > previous.priority ||
      (priority === previous.priority && observedAt > previous.observedAt)
    ) {
      selected.set(key, { url, frameId, priority, observedAt });
    }
  }
  return [...selected.values()];
}


/// Direct HTTP(S) sources remain authoritative. Blob and source-less markers
/// are player identities, never download URLs; resolve them only through
/// same-frame manifests or verified whole-file media, with timing attribution.
async function menuVideoCandidatesForFrame(finds, frameId, tabId = null) {
  pruneExpiredAdaptiveQueryMarkers(finds, frameId);
  if (finds.retiredFrames instanceof Map && finds.retiredFrames.has(frameId)) return [];
  const videos = finds.frames.get(frameId) || [];
  const manifests = sniffedManifestsForFrame(finds, frameId);
  const kinds = kindsForFrame(finds, frameId);
  if (videos.length === 0) {
    // No active <video>: collapse renditions into their earlier-requested
    // master the same way the per-video path does, so one stream is one entry.
    const nestedChildKeys = nestedHlsPlaylistChildKeys(
      manifests,
      sniffFirstSeenTimesForFrame(finds, frameId),
      finds,
      frameId,
    );
    const candidates = nestedChildKeys.size > 0
      ? manifests.filter((url) => !nestedChildKeys.has(videoUrlIdentityKey(url, finds, frameId)))
      : manifests;
    let fallback = mergeVideoFinds([], candidates, kinds, finds, frameId);
    if (fallback.length > 1) {
      fallback = await preferMasterPlaylists(
        fallback,
        await tabOriginForHlsFetch(tabId),
        manifests,
        undefined,
        finds,
        frameId,
        { tabId, frameId },
      );
    }
    return fallback;
  }

  const urls = [];
  const sniffTimes = sniffTimesForFrame(finds, frameId);
  const firstSeenTimes = sniffFirstSeenTimesForFrame(finds, frameId);
  for (const video of videos) {
    const directSource = video && typeof video.src === "string" ? video.src : "";
    const isHttpSource = directSource && fitsGrabUrl(directSource);
    const isSegmentSource = Boolean(
      isHttpSource &&
      (isSegmentLikeVideoUrl(directSource) || isByteRangeSliceUrl(directSource))
    );
    if (isHttpSource && !isSegmentSource) {
      urls.push(directSource);
      continue;
    }
    // A URL-backed player can expose only the current HLS/CMAF segment through
    // src. Resolve it through the same-frame manifest path rather than offering
    // a segment as a standalone download.
    if (!video || (video.blob !== true && !isSegmentSource)) continue;
    const resolved = await resolveOpaqueVideoUrl(
      tabId, finds, frameId, videos, video, manifests, sniffTimes, firstSeenTimes,
    );
    if (resolved) urls.push(resolved);
  }
  return urls;
}

async function resolvedVideoCandidates(tabId) {
  const finds = videoFinds.get(tabId);
  if (!finds) return [];
  if (pruneExpiredRetiredFrames(finds)) await persistVideoFinds(tabId);
  const frameIds = new Set(finds.frames.keys());
  if (finds.sniffedByFrame instanceof Map) {
    for (const frameId of finds.sniffedByFrame.keys()) frameIds.add(frameId);
  }
  if (finds.mediaByFrame instanceof Map) {
    for (const frameId of finds.mediaByFrame.keys()) frameIds.add(frameId);
  }

  const candidates = [];
  for (const frameId of frameIds) {
    const frameCandidates = await menuVideoCandidatesForFrame(finds, frameId, tabId);
    for (const url of frameCandidates) {
      candidates.push({ url, frameId });
    }
  }
  return dedupeVideoUrlsByPath(candidates, finds, { crossFrame: true })
    .slice(0, MAX_VIDEO_ITEMS);
}


/// Return a typed manifest hint only when the URL itself does not identify
/// HLS/DASH. The app verifies the downloaded body against this authenticated
/// hint, so the extension never treats MIME metadata as proof of a manifest.
function manifestHintForHandoff(finds, url, frameId = null) {
  if (manifestKind(url)) return undefined;
  const storedKind = detectedKindForUrl(finds, url, frameId);
  if (storedKind === "hls" || storedKind === "dash") return storedKind;
  if (isTextHlsManifestCandidate(url)) return "hls";
  return undefined;
}

function detectedKindForUrl(finds, url, frameId = null) {
  if (finds && finds.kindsByFrame instanceof Map) {
    const entries = Number.isInteger(frameId)
      ? [[frameId, finds.kindsByFrame.get(frameId)]]
      : [...finds.kindsByFrame];
    for (const [id, kinds] of entries) {
      const kind = kinds instanceof Map ? kinds.get(videoUrlIdentityKey(url, finds, id)) : null;
      if (kind) return kind;
    }
  }
  return null;
}

/// Resolve the unique player-reported decoded height for one menu URL.
/// Blob players use the same timing attribution as their manifest selection,
/// preventing a concurrent player in the same frame from supplying the wrong
/// resolution.
function videoHeightForUrl(finds, url) {
  if (!finds || !(finds.frames instanceof Map)) return 0;
  const heights = new Set();

  for (const [frameId, videos] of finds.frames) {
    if (!Array.isArray(videos) || videos.length === 0) continue;
    const candidates = sniffedManifestsForFrame(finds, frameId)
      .concat(wholeMediaUrlsForFrame(finds, frameId));
    const frameKey = videoUrlIdentityKey(url, finds, frameId);
    const sniffTimes = sniffTimesForFrame(finds, frameId);
    const firstSeenTimes = sniffFirstSeenTimesForFrame(finds, frameId);

    for (const video of videos) {
      const height = boundedVideoHeight(video?.height);
      if (!height) continue;
      let matches = typeof video.src === "string" &&
        video.src &&
        videoUrlIdentityKey(video.src, finds, frameId) === frameKey;
      if (!matches && video.blob === true && candidates.length > 0) {
        matches = attributedManifestUrlsForVideo(
          videos, video, candidates, sniffTimes, firstSeenTimes, finds, frameId,
        ).some((candidate) =>
          videoUrlIdentityKey(candidate, finds, frameId) === frameKey
        );
      }
      if (matches) heights.add(height);
    }
  }
  return heights.size === 1 ? heights.values().next().value : 0;
}

/// Resolve a player-specific title for a menu URL. Direct sources match by
/// origin/path; blob players use the same timing attribution as their manifest
/// selection, so labels cannot leak across simultaneous players.
function videoTitleForUrl(finds, url) {
  if (!finds || !(finds.frames instanceof Map)) return "";
  const labels = new Set();

  for (const [frameId, videos] of finds.frames) {
    if (!Array.isArray(videos) || videos.length === 0) continue;
    const sniffed = sniffedManifestsForFrame(finds, frameId);
    const wholeMedia = wholeMediaUrlsForFrame(finds, frameId);
    const candidates = sniffed.concat(wholeMedia);
    const frameKey = videoUrlIdentityKey(url, finds, frameId);
    const sniffTimes = sniffTimesForFrame(finds, frameId);
    const firstSeenTimes = sniffFirstSeenTimesForFrame(finds, frameId);

    for (const video of videos) {
      const title = typeof video?.title === "string"
        ? video.title.replace(/\s+/g, " ").trim()
        : "";
      if (!title) continue;

      let matches = typeof video.src === "string" &&
        video.src && videoUrlIdentityKey(video.src, finds, frameId) === frameKey;
      if (!matches && video.blob === true && candidates.length > 0) {
        matches = attributedManifestUrlsForVideo(
          videos,
          video,
          candidates,
          sniffTimes,
          firstSeenTimes,
          finds,
          frameId,
        ).some((candidate) => videoUrlIdentityKey(candidate, finds, frameId) === frameKey);
      }
      if (matches) labels.add(title);
    }
  }

  return labels.size === 1 ? labels.values().next().value : "";
}



/// Select the unique nearest playback/session anchor for one caption event.
/// A nearest match outside the attribution window or tied with another anchor
/// is intentionally ambiguous and must not be assigned to any stream.
function nearestCaptionAnchor(anchors, observedAt) {
  if (!Number.isFinite(observedAt)) return null;
  const ranked = (anchors || [])
    .filter((anchor) => anchor && Number.isFinite(anchor.observedAt))
    .map((anchor) => ({
      anchor,
      distance: Math.abs(anchor.observedAt - observedAt),
    }))
    .sort((a, b) => a.distance - b.distance);
  if (
    ranked.length === 0 ||
    ranked[0].distance > VIDEO_MANIFEST_ATTRIBUTION_WINDOW_MS ||
    (
      ranked.length > 1 &&
      ranked[1].distance - ranked[0].distance <= VIDEO_MANIFEST_ATTRIBUTION_TIE_MS
    )
  ) {
    return null;
  }
  return ranked[0].anchor;
}

/// Return only subtitle responses plausibly associated with this stream. A
/// frame can host more than one player, so timestamps must identify the same
/// playback session; ambiguous candidates are discarded rather than shared.
function captionCandidatesForStream(tabId, frameId, url, peerUrls = []) {
  if (!tabScope(tabId) ||
      !Number.isInteger(frameId) || frameId < 0 ||
      typeof url !== "string") return [];
  const finds = videoFinds.get(tabId);
  if (!finds) return [];
  const captions = captionCandidatesForFrame(tabId, frameId);
  if (captions.length === 0) return [];

  const videos = finds.frames instanceof Map ? finds.frames.get(frameId) || [] : [];
  let targetVideo = null;
  if (videos.length > 0) {
    const manifests = sniffedManifestsForFrame(finds, frameId);
    const media = wholeMediaUrlsForFrame(finds, frameId);
    const sniffTimes = sniffTimesForFrame(finds, frameId);
    const firstSeenTimes = sniffFirstSeenTimesForFrame(finds, frameId);
    const owners = videos.filter((video) => {
      if (!video) return false;
      if (video.src === url) return true;
      const attributed = [
        ...attributedManifestUrlsForVideo(
          videos, video, manifests, sniffTimes, firstSeenTimes, finds, frameId,
        ),
        ...attributedManifestUrlsForVideo(
          videos, video, media, sniffTimes, firstSeenTimes, finds, frameId,
        ),
      ];
      return attributed.some((candidate) =>
        videoUrlIdentityKey(candidate, finds, frameId) ===
        videoUrlIdentityKey(url, finds, frameId));
    });
    if (owners.length !== 1 || !Number.isFinite(owners[0].loadStartedAt)) return [];
    targetVideo = owners[0];
  }

  const anchors = [];
  if (targetVideo) {
    for (const video of videos) {
      if (video && Number.isFinite(video.loadStartedAt)) {
        anchors.push({ video, observedAt: video.loadStartedAt });
      }
    }
  } else {
    const streamUrls = [...new Set(
      (Array.isArray(peerUrls) && peerUrls.length > 0 ? peerUrls : [url])
        .filter((candidate) => typeof candidate === "string"),
    )];
    const firstSeen = sniffFirstSeenTimesForFrame(finds, frameId);
    const sniffed = sniffTimesForFrame(finds, frameId);
    for (const streamUrl of streamUrls) {
      const key = videoUrlIdentityKey(streamUrl, finds, frameId);
      const observedAt = firstSeen.get(key) ?? sniffed.get(key);
      if (Number.isFinite(observedAt)) anchors.push({ url: streamUrl, observedAt });
    }
  }
  const targetIdentity = targetVideo
    ? targetVideo
    : videoUrlIdentityKey(url, finds, frameId);
  const matches = [];
  for (const caption of captions) {
    if (!Number.isFinite(caption.observedAt)) continue;
    const nearest = nearestCaptionAnchor(anchors, caption.observedAt);
    if (!nearest) continue;
    const nearestIdentity = targetVideo
      ? nearest.video
      : videoUrlIdentityKey(nearest.url, finds, frameId);
    if (nearestIdentity !== targetIdentity) continue;
    matches.push(caption);
  }
  const targetAnchor = targetVideo
    ? targetVideo.loadStartedAt
    : anchors.find((anchor) =>
      videoUrlIdentityKey(anchor.url, finds, frameId) === targetIdentity
    )?.observedAt;
  return matches
    .sort((a, b) =>
      Math.abs(a.observedAt - (targetAnchor ?? 0)) -
      Math.abs(b.observedAt - (targetAnchor ?? 0)))
    .slice(0, MAX_CAPTIONS_PER_FRAME);
}

function wholeMediaUrlsForFrame(finds, frameId) {
  const urls = finds.wholeMediaByFrame instanceof Map
    ? finds.wholeMediaByFrame.get(frameId) || []
    : [];
  const media = mediaUrlsForFrame(finds, frameId);
  const sizes = finds.mediaSizesByFrame instanceof Map
    ? finds.mediaSizesByFrame.get(frameId)
    : null;
  return urls.filter((url) =>
    media.includes(url) &&
    classifyStream(url, "") === "media" &&
    !isSegmentLikeVideoUrl(url) &&
    !isByteRangeSliceUrl(url) &&
    sizes instanceof Map &&
    Number.isSafeInteger(sizes.get(videoUrlIdentityKey(url, finds, frameId))) &&
    sizes.get(videoUrlIdentityKey(url, finds, frameId)) >= MIN_WHOLE_VIDEO_MEDIA_BYTES
  );
}

function noteSniffed(tabId, frameId, url, kind, observedAt = Date.now(), wholeMediaSize = null, requesterOrigin = null) {
  if (!fitsGrabUrl(url) || (!isManifestKind(kind) && kind !== "media")) return false;
  const f = getOrCreateFinds(tabId);
  pruneExpiredRetiredFrames(f);
  const sourceFrame = Number.isInteger(frameId) && frameId >= 0 ? frameId : 0;
  pruneExpiredAdaptiveQueryMarkers(f, sourceFrame);
  if (!ensureTrackedFrameCapacity(f, sourceFrame)) {
    pruneUntrackedFrameActivity(f);
    return false;
  }
  noteFrameActivity(f, sourceFrame, observedAt);
  const promotedNames = observeAdaptiveQueryVariants(f, sourceFrame, url, observedAt);
  const identityForUrl = (candidate) => videoUrlIdentityKey(candidate, f, sourceFrame);
  let changed = promotedNames.length > 0 && collapseAdaptiveQueryPath(
    f,
    sourceFrame,
    urlPathKey(url),
    new Set(promotedNames),
  );

  const kinds = getOrCreateFrameMap(f, "kindsByFrame", sourceFrame);
  const key = videoUrlIdentityKey(url, f, sourceFrame);
  if (kinds.get(key) !== kind) {
    kinds.set(key, kind);
    changed = true;
  }
  const sequences = sniffSequenceMapForFrame(f, sourceFrame, true);
  const hadPriorObservation =
    sequences.has(key) ||
    hasFrameUrlIdentity(f.sniffedByFrame.get(sourceFrame), key, identityForUrl) ||
    hasFrameUrlIdentity(f.mediaByFrame.get(sourceFrame), key, identityForUrl);

  const listMap = isManifestKind(kind) ? f.sniffedByFrame : f.mediaByFrame;
  const urls = setFrame(listMap, sourceFrame);
  changed = upsertFrameUrl(urls, url, key, identityForUrl) || changed;
  if (isManifestKind(kind)) {
    changed = noteSniffedUrlOrigin(f, sourceFrame, url, requesterOrigin) || changed;
  }

  if (kind === "media") {
    const wholeUrls = setFrame(f.wholeMediaByFrame, sourceFrame);
    const sizes = getOrCreateFrameMap(f, "mediaSizesByFrame", sourceFrame);
    if (
      Number.isSafeInteger(wholeMediaSize) &&
      wholeMediaSize >= MIN_WHOLE_VIDEO_MEDIA_BYTES &&
      !isSegmentLikeVideoUrl(url)
    ) {
      changed = upsertFrameUrl(wholeUrls, url, key, identityForUrl) || changed;
      if (sizes.get(key) !== wholeMediaSize) {
        sizes.set(key, wholeMediaSize);
        changed = true;
      }
    } else {
      changed = removeFrameUrlsByIdentity(wholeUrls, key, identityForUrl) || changed;
      if (sizes.delete(key)) changed = true;
    }
    while (wholeUrls.length > MAX_MEDIA_SNIFFS_PER_FRAME) {
      const removed = wholeUrls.shift();
      sizes.delete(videoUrlIdentityKey(removed, f, sourceFrame));
      changed = true;
    }
    if (wholeUrls.length === 0) f.wholeMediaByFrame.delete(sourceFrame);
    if (sizes.size === 0) f.mediaSizesByFrame.delete(sourceFrame);
  }

  // Sequence numbers and first-seen times describe the first request for a
  // path; refreshes update only the exact URL variant and last-observed time.
  if (!hadPriorObservation) sequences.set(key, nextSniffSequence(f));
  const times = sniffTimeMapForFrame(f, sourceFrame, true);
  times.set(key, validLifecycleTime(observedAt));
  const firstSeen = getOrCreateFrameMap(f, "sniffFirstSeenByFrame", sourceFrame);
  // A refresh cannot recover an earlier first-seen time when that metadata is absent.
  if (!hadPriorObservation && !firstSeen.has(key)) {
    firstSeen.set(key, validLifecycleTime(observedAt));
  }

  // A frame retired by a pause/end (an ad video, or a player reset) must not
  // keep hiding a stream that starts afterwards. A manifest sniffed beyond
  // the retired sequence is fresh evidence: resume the frame so the menu can
  // show the new stream even without a DOM video report.
  if (f.retiredFrames instanceof Map && f.retiredFrames.has(sourceFrame)) {
    const retired = f.retiredFrames.get(sourceFrame);
    // Only a retired direct-media source (an ended preroll/ad MP4) yields to
    // fresh manifest evidence. A retired blob player keeps the existing
    // contract: it resumes when the player reports again, not on a sniff.
    if (
      retired &&
      typeof retired.source === "string" &&
      /^https?:\/\//i.test(retired.source) &&
      hasManifestSniffedAfter(f, sourceFrame, retired.retiredAtSeq) &&
      resumeRetiredFrame(f, sourceFrame, [])
    ) changed = true;
  }

  const limit = isManifestKind(kind)
    ? MAX_MANIFESTS_PER_FRAME
    : MAX_MEDIA_SNIFFS_PER_FRAME;
  while (urls.length > limit) {
    changed = true;
    const removed = urls.shift();
    const removedKey = videoUrlIdentityKey(removed, f, sourceFrame);
    const origins = f.sniffedUrlOriginsByFrame instanceof Map
      ? f.sniffedUrlOriginsByFrame.get(sourceFrame)
      : null;
    if (origins) {
      origins.delete(removed);
      if (origins.size === 0) f.sniffedUrlOriginsByFrame.delete(sourceFrame);
    }
    if (kind === "media") {
      const wholeUrls = f.wholeMediaByFrame.get(sourceFrame) || [];
      removeFrameUrlsByIdentity(wholeUrls, removedKey, identityForUrl);
      const sizes = f.mediaSizesByFrame.get(sourceFrame);
      if (sizes) {
        sizes.delete(removedKey);
        if (sizes.size === 0) f.mediaSizesByFrame.delete(sourceFrame);
      }
      if (wholeUrls.length === 0) f.wholeMediaByFrame.delete(sourceFrame);
    }
    const otherList = isManifestKind(kind) ? f.mediaByFrame.get(sourceFrame) : f.sniffedByFrame.get(sourceFrame);
    const stillPresent = hasFrameUrlIdentity(otherList, removedKey, identityForUrl);
    if (!stillPresent) {
      sequences.delete(removedKey);
      times.delete(removedKey);
      firstSeen.delete(removedKey);
      kinds.delete(removedKey);
    }
  }
  if (urls.length === 0) listMap.delete(sourceFrame);
  if (sequences.size === 0) f.sniffSequencesByFrame.delete(sourceFrame);
  if (times.size === 0) f.sniffTimesByFrame.delete(sourceFrame);
  if (firstSeen.size === 0) f.sniffFirstSeenByFrame.delete(sourceFrame);
  if (kinds.size === 0) f.kindsByFrame.delete(sourceFrame);
  pruneUntrackedFrameActivity(f);
  // Origins are keyed by the exact URL they authorize; drop entries whose URL
  // is no longer a retained manifest so the frame map cannot outlive it.
  if (f.sniffedUrlOriginsByFrame instanceof Map) {
    for (const [frameId, origins] of f.sniffedUrlOriginsByFrame) {
      const manifests = new Set(f.sniffedByFrame.get(frameId) || []);
      for (const sniffedUrl of origins.keys()) {
        if (!manifests.has(sniffedUrl)) origins.delete(sniffedUrl);
      }
      if (origins.size === 0) f.sniffedUrlOriginsByFrame.delete(frameId);
    }
  }
  return changed;
}

// Refreshes are serialized through a promise chain: burst manifest traffic
// could otherwise interleave remove/create and hit duplicate menu ids.
let menuChain = Promise.resolve();
// The last menu rendered for the active tab. Repeated refreshes with the same
// rows (live playlists, tab switches) must not remove and recreate them.
let lastMenuSignature = null;
let lastMenuSignatureTabId = null;

/// Rebuild the video submenu for the active tab. Menus are global, so this
/// only renders the tab the menu would open on.
function refreshVideoMenu(tabId) {
  menuChain = menuChain.then(() => doRefreshVideoMenu(tabId)).catch(() => {});
}

function safeMenuCreate(props) {
  try {
    const r = chrome.contextMenus.create(props);
    ignoreRejection(r);
  } catch {
    // Duplicate id from a raced rebuild; the next event rebuilds.
  }
}

/// Persist the latest menu URL/frame index so a worker restart can resolve clicks.
function persistMenuSnapshot(menuTabId, menuUrls, menuFrames) {
  chrome.storage.session.set({ menuTabId, menuUrls, menuFrames }).catch(() => {});
}

/// Compare the ordered menu lookup arrays without allocating intermediate copies.
function sameArray(left, right) {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

/// Clear only a valid tab's badge, and never erase a handoff warning.
function clearUnwarnedVideoMenuBadge(tabId) {
  if (!tabScope(tabId) || isTabWarned(tabId)) return;
  const result = chrome.action.setBadgeText({ tabId, text: "" });
  ignoreRejection(result);
}

/// Declared rendition heights, keyed by URL identity so rotating auth tokens
/// reuse the value. Only the guarded playlist inspector may fetch a manifest:
/// a direct extension fetch would bypass its host and DNS policy.
const MANIFEST_HEIGHT_CACHE_TTL_MS = 10_000;
const MANIFEST_HEIGHT_CACHE_MAX = 100;
/// Per-tab budget for playlist inspections parsed from page-captured bodies.
/// Keep the text bound in sync with MAX_PLAYLIST_PREFIX_CHARS (video-page-sniffer.js)
/// and MAX_PLAYLIST_TEXT_CHARS (video-sniffer-bridge.js).
const MAX_CAPTURED_HLS_INSPECTIONS = 32;
const MAX_CAPTURED_HLS_TEXT_CHARS = 16 * 1024;
/// Total bytes of child playlist keys kept per captured inspection. Short
/// relative references resolve against a long master path, so a 16 KB prefix
/// could otherwise retain ~256 × 2 KB of URLs.
const MAX_CAPTURED_HLS_CHILD_KEY_BYTES = 16 * 1024;
/// A capture expires for a different URL mapping to the same identity (for
/// example an SPA view with a rotated token), while the exact captured URL
/// keeps its text: one-time links cannot be re-fetched to replace it.
const CAPTURED_HLS_TTL_MS = 60_000;
const CAPTURED_PLAYLIST_SIGNATURE = /^\uFEFF?\s*#EXTM3U/;

/// Parse and retain the playlist text a page's player received for one URL.
/// The text is page-controlled, so it is bounded, must carry the HLS
/// signature, and is reduced to the same normalized inspection shape the
/// paired inspector returns. Kept in memory only: a worker restart falls back
/// to the network inspection exactly as before.
function noteCapturedHlsInspection(finds, frameId, url, text) {
  if (!finds) return false;
  if (
    typeof text !== "string" ||
    text.length === 0 ||
    text.length > MAX_CAPTURED_HLS_TEXT_CHARS ||
    !CAPTURED_PLAYLIST_SIGNATURE.test(text)
  ) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const childKeys = [];
  let childKeyBytes = 0;
  for (const key of hlsChildPlaylistKeys(text, parsed.href)) {
    if (childKeys.length >= MAX_HLS_INSPECT_CHILDREN) break;
    const bytes = utf8Bytes(key);
    if (childKeyBytes + bytes > MAX_CAPTURED_HLS_CHILD_KEY_BYTES) break;
    childKeys.push(key);
    childKeyBytes += bytes;
  }
  const inspection = normalizeHlsInspection({
    is_master: text.includes("#EXT-X-STREAM-INF:"),
    child_keys: childKeys,
    max_variant_height: hlsMaxVariantHeight(text),
  });
  if (!inspection) return false;
  if (!(finds.capturedHlsInspections instanceof Map)) {
    finds.capturedHlsInspections = new Map();
  }
  const store = finds.capturedHlsInspections;
  const key = frameId + "\n" + videoUrlIdentityKey(url, finds, frameId);
  store.delete(key);
  store.set(key, { inspection, savedAt: Date.now(), url: parsed.href });
  while (store.size > MAX_CAPTURED_HLS_INSPECTIONS) {
    store.delete(store.keys().next().value);
  }
  return true;
}

/// The inspection parsed from a page-captured playlist body for this candidate,
/// or null when none was captured (or the capture has expired). Returns a copy
/// so callers cannot mutate it.
function capturedHlsInspection(finds, url, frameId) {
  if (!finds || !(finds.capturedHlsInspections instanceof Map)) return null;
  const key = frameId + "\n" + videoUrlIdentityKey(url, finds, frameId);
  const entry = finds.capturedHlsInspections.get(key);
  if (!entry) return null;
  let requested = url;
  try {
    requested = new URL(url).href;
  } catch {
    // Keep the caller's string for comparison.
  }
  if (
    entry.url !== requested &&
    (!Number.isFinite(entry.savedAt) ||
      Date.now() - entry.savedAt > CAPTURED_HLS_TTL_MS)
  ) {
    finds.capturedHlsInspections.delete(key);
    return null;
  }
  return entry.inspection ? copyHlsInspection(entry.inspection) : null;
}
const manifestHeightCache = new Map();
let manifestHeightInspector = null;

async function declaredManifestHeight(
  url,
  identityKey,
  tabOrigin,
  inspect = inspectHlsPlaylist,
  pageFetchDetails = null,
) {
  const now = performance.now();
  const cached = manifestHeightCache.get(identityKey);
  if (cached && cached.expiresAt > now) return cached.height;
  if (cached) manifestHeightCache.delete(identityKey);
  let height = 0;
  try {
    const result = await inspect(url, tabOrigin, pageFetchDetails);
    const declaredHeight = result && result.max_variant_height;
    height = Number.isSafeInteger(declaredHeight) &&
      declaredHeight > 0 && declaredHeight <= MAX_HLS_VARIANT_HEIGHT
      ? declaredHeight
      : 0;
  } catch {}
  manifestHeightCache.set(identityKey, { height, expiresAt: now + MANIFEST_HEIGHT_CACHE_TTL_MS });
  while (manifestHeightCache.size > MANIFEST_HEIGHT_CACHE_MAX) {
    manifestHeightCache.delete(manifestHeightCache.keys().next().value);
  }
  return height;
}

async function doRefreshVideoMenu(tabId) {
  await restoreVideoFinds(tabId);
  // Re-read after the awaits above: a refresh queued before the user
  // disabled detection must not publish stale menu rows or a non-empty
  // badge after the setting changes.
  const bailDisabled = async (clearBadge = true) => {
    await removeContextMenu(VIDEO_PARENT_ID);
    videoUi.menuTabId = null;
    videoUi.menuUrls = [];
    videoUi.menuFrames = [];
    lastMenuSignature = null;
    lastMenuSignatureTabId = null;
    persistMenuSnapshot(null, [], []);
    if (clearBadge) clearUnwarnedVideoMenuBadge(tabId);
  };
  if (!videoUi.detectVideosOn) {
    await bailDisabled();
    return;
  }
  // Combine active DOM video sources with network-observed manifests.
  // Playlist candidates do not require a unique or even discoverable
  // <video> element; individual element clicks remain frame-scoped below.
  let candidates = tabId === videoUi.activeTabId ? await resolvedVideoCandidates(tabId) : [];
  // The setting can change while the manifest checks above are awaiting.
  if (!videoUi.detectVideosOn) candidates = [];
  // One entry per video/stream; its rows go straight into the one submenu
  // (see "Menu rows").
  const finds = videoFinds.get(tabId);
  const heights = new Map(
    domVideosFor(tabId)
      .filter((v) => v && v.src && v.height > 0)
      .map((v) => [v.src, v.height]),
  );
  const entries = [];
  // The decoded height is only the rendition currently playing. An HLS master
  // declares every available resolution; label the row with the highest one.
  // Lookups run together (the inspector owns the bounded queue and rate limit)
  // and are cached by URL identity, so rotating tokens do not refetch.
  const labelled = candidates.filter((candidate) => {
    const kind = detectedKindForUrl(finds, candidate.url, candidate.frameId);
    return kind === "hls" || kind === "manifest";
  });
  const tabOrigin = labelled.length ? await tabOriginForHlsFetch(tabId) : null;
  // Reuse one nonce-bound Grab verification across every public manifest
  // inspected during this menu refresh. Unpaired public manifests fall back
  // through the requesting frame's page-context bridge; private same-origin
  // IP literals use the worker's narrowly guarded local-fetch path.
  const batchInspector = createHlsInspectionInspectorForBatch();
  const inspectHeight = manifestHeightInspector ||
    ((url, origin, pageFetchDetails) =>
      inspectHlsPlaylist(url, origin, batchInspector, pageFetchDetails));
  const declaredHeights = await Promise.all(labelled.map((candidate) => {
    // A playlist body the page's player received beats a network inspection:
    // one-time signed links cannot be re-fetched, yet the text still has the
    // master's declared height.
    const captured = capturedHlsInspection(finds, candidate.url, candidate.frameId);
    if (captured && captured.max_variant_height > 0) {
      return Promise.resolve(captured.max_variant_height);
    }
    return declaredManifestHeight(
      candidate.url,
      videoUrlIdentityKey(candidate.url, finds, candidate.frameId),
      hlsRequesterOriginFor(finds, candidate.frameId, candidate.url, tabOrigin),
      inspectHeight,
      { tabId, frameId: candidate.frameId },
    );
  }));
  // Detection may have been turned off during the height inspections:
  // never publish the stale submenu or its click snapshot.
  if (!videoUi.detectVideosOn) {
    await bailDisabled();
    return;
  }
  const heightByUrl = new Map(labelled.map((candidate, i) => [candidate.url, declaredHeights[i]]));
  for (const candidate of candidates) {
    const kind = detectedKindForUrl(finds, candidate.url, candidate.frameId);
    const playerHeight = heights.get(candidate.url) || videoHeightForUrl(finds, candidate.url);
    entries.push({
      ...buildVideoEntry(candidate.url, {
        height: heightByUrl.get(candidate.url) || playerHeight,
        kind,
      }),
      frameId: candidate.frameId,
    });
  }
  const names = uniqueLabels(
    entries.map((e, i) =>
      videoName(e.url, i, e.kind, videoTitleForUrl(finds, e.url)),
    ),
  );
  // Menu item IDs and labels depend on the visible shape, not URL query
  // tokens. Live playlists often rotate those tokens on every request; keep
  // the menu nodes and update only the index-to-URL map in that case.
  const menuRows = entries.flatMap((entry) =>
    entry.rows.map((row) => ({ url: row.url, frameId: entry.frameId })),
  );
  const menuTabId = entries.length > 0 ? tabId : null;
  const menuUrls = menuRows.map((row) => row.url);
  const menuFrames = menuRows.map((row) => row.frameId);
  // The context-menu opt-out scopes to the submenu only: detection and
  // its count badge keep working, so bail without clearing the badge and
  // still publish the count (unless the tab is warned).
  if (!videoUi.showContextMenu) {
    await bailDisabled(false);
    if (entries.length === 0) {
      clearUnwarnedVideoMenuBadge(tabId);
    } else if (!isTabWarned(tabId)) {
      const badged = chrome.action.setBadgeText({
        tabId,
        text: String(entries.length),
      });
      ignoreRejection(badged);
    }
    return;
  }
  const signature = JSON.stringify([
    tabId,
    names,
    entries.map((entry) => entry.rows.map((row) => row.quality)),
  ]);
  if (lastMenuSignatureTabId === tabId && lastMenuSignature === signature) {
    const currentUrls = videoUi.menuUrls;
    const currentFrames = videoUi.menuFrames;
    const urlsChanged = !sameArray(currentUrls, menuUrls);
    const framesChanged = !sameArray(currentFrames, menuFrames);
    if (urlsChanged || framesChanged || videoUi.menuTabId !== menuTabId) {
      videoUi.menuTabId = menuTabId;
      videoUi.menuUrls = menuUrls;
      videoUi.menuFrames = menuFrames;
      // Persist the owner with the frame mapping so a restart cannot detach
      // the selected URL from the tab that originally displayed the menu.
      persistMenuSnapshot(menuTabId, menuUrls, menuFrames);
    }
    return;
  }
  // Replace the menu only once the replacement is ready: candidate
  // resolution can await a playlist check, and removing the old menu first
  // would leave right-click with nothing while it runs.
  await removeContextMenu(VIDEO_PARENT_ID);
  videoUi.menuTabId = menuTabId;
  videoUi.menuUrls = menuUrls;
  videoUi.menuFrames = menuFrames;
  if (entries.length === 0) {
    lastMenuSignatureTabId = tabId;
    lastMenuSignature = signature;
    persistMenuSnapshot(menuTabId, [], []);
    clearUnwarnedVideoMenuBadge(tabId);
    return;
  }
  const contexts = ["page", "video", "link"];
  safeMenuCreate({
    id: VIDEO_PARENT_ID,
    title: "Videos detected by Grab",
    contexts,
  });
  let menuUrlIndex = 0;
  entries.forEach((entry, ei) => {
    if (ei > 0) {
      safeMenuCreate({
        id: `${VIDEO_ITEM_PREFIX}sep-${ei}`,
        parentId: VIDEO_PARENT_ID,
        type: "separator",
        contexts,
      });
    }
    for (const row of entry.rows) {
      // The id is the index into videoUi.menuUrls, so a click resolves
      // against the latest list even when only the source URL changed.
      const idx = menuUrlIndex++;
      safeMenuCreate({
        id: `${VIDEO_ITEM_PREFIX}${idx}`,
        parentId: VIDEO_PARENT_ID,
        title: menuRowTitle(names[ei], row.quality),
        contexts,
      });
    }
  });
  // Persist for worker restarts: videoUi.menuUrls is in-memory and MV3
  // suspends the worker; a click after a restart must still resolve.
  persistMenuSnapshot(videoUi.menuTabId, videoUi.menuUrls, videoUi.menuFrames);
  // A warned tab keeps its "!" badge: the count must not overwrite it.
  const badged = isTabWarned(tabId)
    ? null
    : chrome.action.setBadgeText({
        tabId,
        text: String(entries.length),
      });
  ignoreRejection(badged);
  lastMenuSignatureTabId = tabId;
  lastMenuSignature = signature;
}

function clearVideoUi(tabId) {
  bumpTrackListGeneration(tabId);
  videoFinds.delete(tabId);
  forgetVideoFinds(tabId);
  // The unverified-listener warning survives navigation: it resets only
  // on verified pairing or tab removal, not on every page load.
  lastMenuSignature = null;
  lastMenuSignatureTabId = null;
  if (tabId === videoUi.activeTabId) {
    refreshVideoMenu(tabId); // rebuild sees no finds: drops the menu
    clearUnwarnedVideoMenuBadge(tabId);
  }
}

function clearAllVideoUi() {
  const tabIds = [...new Set([...videoFinds.keys(), videoUi.activeTabId])]
    .filter((id) => tabScope(id) !== null);
  purgeAllTrackListState();
  videoFinds.clear();
  lastMenuSignature = null;
  lastMenuSignatureTabId = null;
  for (const id of tabIds) forgetVideoFinds(id);
  // Clear records for inactive tabs restored by a previous worker instance.
  chrome.storage.session.get(null).then((stored) => {
    for (const key of Object.keys(stored || {})) {
      const id = videoStateTabId(key);
      if (id !== null && tabScope(id)) {
        videoFinds.delete(id);
        forgetVideoFinds(id);
      }
    }
  }).catch(() => {});
  refreshVideoMenu(videoUi.activeTabId);
  for (const id of tabIds) {
    if (isTabWarned(id)) continue;
    const badged = chrome.action.setBadgeText({ tabId: id, text: "" });
    ignoreRejection(badged);
  }
}

/// Ask a frame's content script to re-sweep for videos (wiring shadow roots).
/// Debounced per tab/frame, with one retry at ~1.5s in case the player mounts
/// just after the manifest is sniffed.
const rescanTimers = new Map();
function requestRescan(tabId, requestedFrameId = 0) {
  const frameId =
    Number.isInteger(requestedFrameId) && requestedFrameId >= 0
      ? requestedFrameId
      : 0;
  const key = `${tabId}:${frameId}`;
  if (rescanTimers.has(key)) return;
  const send = () => {
    const result = chrome.tabs.sendMessage(
      tabId,
      { type: "grab-rescan" },
      { frameId },
    );
    ignoreRejection(result);
  };
  send();
  const retry = setTimeout(send, 1500);
  // Debounce each frame independently so one player's traffic cannot suppress
  // another frame's rescan in the same tab.
  const reset = setTimeout(() => rescanTimers.delete(key), 3000);
  rescanTimers.set(key, { retry, reset });
}

/// Track the current tab and refresh its menu as one state transition.
/// Worker startup may defer the refresh until the restored content script reports.
function activateVideoTab(tabId, { refreshMenu = true } = {}) {
  videoUi.activeTabId = tabId;
  if (refreshMenu) refreshVideoMenu(tabId);
}

function onVideoEvent(tabId) {
  if (!videoUi.detectVideosOn) return;
  if (tabId === videoUi.activeTabId) {
    refreshVideoMenu(tabId);
    return;
  }
  // The cached active tab can go stale (worker restarts, window-focus
  // races): verify against live state instead of silently dropping the
  // report — otherwise the menu never appears until the next tab switch.
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const liveActive = tabs && tabs[0] && tabs[0].id;
    if (liveActive == null) return;
    // Refresh only when this report belongs to the live active tab.
    activateVideoTab(liveActive, { refreshMenu: tabId === liveActive });
  });
}

/// Page origin of a webRequest `initiator`/URL string, "" when it is not an
/// http(s) URL: a sandboxed frame reports "null" and a worker reports its own
/// origin, neither of which may be guessed into an http origin here.
function pageOriginOf(raw) {
  if (typeof raw !== "string" || raw === "" || raw === "null") return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

/// Promise wrapper for the callback form of chrome.tabs.query (the same form
/// onVideoEvent uses), accepting the promise form too. A browser without the
/// API resolves to no tabs, which stays a drop.
function queryOpenTabs(query) {
  return new Promise((resolve) => {
    try {
      const result = chrome.tabs.query(query, (tabs) => {
        resolve(Array.isArray(tabs) ? tabs : []);
      });
      if (result && typeof result.then === "function") {
        result.then(
          (tabs) => resolve(Array.isArray(tabs) ? tabs : []),
          () => resolve([]),
        );
      }
    } catch {
      resolve([]);
    }
  });
}

/// Resolve the tab that owns a response Chrome reported without one (tabId -1:
/// worker prefetch, prerender, or a fetch brokered outside a frame). Live HLS
/// players reload their playlists that way, so a manifest is matched back to an
/// open tab by the request's initiator origin.
///
/// Attribution is deliberately narrow: only a unique origin match, or the
/// active tab among several tabs on that origin, is accepted. Anything else
/// drops — the tab id decides which submenu shows the candidate and which
/// cookies a later handoff may carry, so an ambiguous match must not be guessed.
async function sniffedTabIdForInitiator(details) {
  const requestOrigin = pageOriginOf(details && details.initiator);
  if (requestOrigin === "") return null;
  const matches = (await queryOpenTabs({})).filter((tab) =>
    tab && Number.isInteger(tab.id) && pageOriginOf(tab.url) === requestOrigin);
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0].id;
  const active = matches.find((tab) => tab.active === true);
  return active ? active.id : null;
}

/// Sniff stream manifests and media responses. Registered by registerSniffer().
async function onSniffedResponse(details) {
  if (details.tabId == null) return;
  // Classify first: it is synchronous and rejects nearly every response,
  // so unrelated traffic is discarded before touching detection state
  // (including the settings-ready await below).
  const contentType = sniffedHeader(details.responseHeaders, "content-type");
  const kind = classifyStream(details.url, contentType, details);
  // A response without a tab is dropped as before, except for a manifest:
  // the live-stream reloads that detection needs arrive tab-less, and the
  // initiator names the page that asked for them.
  let tabId = details.tabId;
  if (tabId < 0) {
    if (kind !== "manifest") return;
    tabId = await sniffedTabIdForInitiator(details);
    if (tabId === null) return;
  }
  const tabGeneration = trackListGeneration(tabId);
  const globalEpoch = trackListEpoch;
  await videoSettingsReady;
  if (!videoUi.detectVideosOn) return;
  // Error responses are not streams: never store them or re-fetch track
  // lists from them (a redirect/error body is not a manifest or captions).
  // Real webRequest events always carry a numeric statusCode; synthetic
  // internal calls without one keep their previous behavior. Partial (206)
  // media responses still count: they prove the media file exists, and
  // wholeVideoMediaSize drops their size.
  if (
    Number.isFinite(details.statusCode) &&
    details.statusCode !== 200 &&
    !(kind === "media" && details.statusCode === 206)
  ) return;
  if (kind === null) {
    await noteSniffedTrackListCaptions(details, contentType);
    return;
  }
  // Same per-tab/per-frame budget as the body-verified path: this sniff
  // route reaches the same noteSniffed result and must not bypass it.
  if (
    (kind === "manifest" || kind === "media") &&
    !allowManifestBodyCandidate(
      tabId,
      Number.isInteger(details.frameId) && details.frameId >= 0 ? details.frameId : 0,
      Date.now(),
      MANIFEST_SNIFF_LIMITS,
    )
  ) return;
  await restoreVideoFinds(tabId);
  // Detection may have been turned off while the restore was in flight;
  // recording now would resurrect the finds the opt-out just cleared.
  if (!videoUi.detectVideosOn) return;
  // Navigation during the restore bumped the generation: this response
  // belongs to the previous page, not the finds now being rebuilt.
  if (trackListGeneration(tabId) !== tabGeneration || trackListEpoch !== globalEpoch) return;
  const observedAt = Number.isFinite(details.timeStamp) ? details.timeStamp : Date.now();
  // Captions are stored as bounded candidates for the later handoff; they do
  // not become menu rows or trigger a player rescan.
  if (kind === "caption") {
    const added = noteCaption(
      tabId,
      details.frameId,
      details.url,
      contentType,
      observedAt,
      captionLanguageFor(
        details.url,
        sniffedHeader(details.responseHeaders, "content-language"),
      ),
      true,
    );
    if (added) await persistVideoFinds(tabId);
    return;
  }
  const storedKind = kind === "manifest"
    ? manifestProtocolHint(details.url, contentType) || "manifest"
    : kind;
  const changed = noteSniffed(
    tabId,
    details.frameId,
    details.url,
    storedKind,
    observedAt,
    kind === "media" ? wholeVideoMediaSize(details) : null,
    hlsRequesterOriginFromDetails(details),
  );
  // A live stream re-fetches the same playlist every few seconds. The
  // observation time was refreshed above; nothing else needs to happen.
  if (!changed) return;
  await persistVideoFinds(tabId);
  onVideoEvent(tabId);
  drainPendingTrackLists(tabId);
  // A sniffed manifest may belong to a shadow-root player whose play
  // events never reach the document. Nudge the requesting frame to re-sweep
  // (wiring shadow roots); debounced, with one retry in case the player mounts
  // just after the sniff.
  requestRescan(tabId, details.frameId);
}

/// "webRequest" is an optional permission (granted with video detection), so
/// the chrome.webRequest namespace does not exist until the user opts in. With
/// the permission absent the worker is never woken for page traffic at all.
/// Called at worker startup (the listener must exist synchronously to wake the
/// worker) and again when the permission is granted at runtime.
function registerSniffer() {
  const event = chrome.webRequest && chrome.webRequest.onResponseStarted;
  if (!event) return false;
  if (typeof event.hasListener === "function" && event.hasListener(onSniffedResponse)) {
    return true;
  }
  event.addListener(
    onSniffedResponse,
    {
      urls: ["http://*/*", "https://*/*"],
      // Players fetch streams as media or XHR/fetch requests; skip images,
      // scripts, stylesheets and documents.
      types: ["media", "xmlhttprequest", "other"],
    },
    ["responseHeaders"],
  );
  return true;
}

registerSniffer();

// The video submenu owns its click path; handoff.js handles generic menu items.
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const id = info.menuItemId;
  if (typeof id === "string" && id.startsWith(VIDEO_ITEM_PREFIX)) {
    // Creators must not trust detectVideosOn until the startup gate has
    // resolved it (it now also awaits the permission checks).
    await videoSettingsReady;
    // A detected video: same explicit-send channel as the main item (the
    // user picked this tab), not the background-tab interception channel.
    // Resolve the URL, frame and owner as one snapshot. After a worker
    // restart only the persisted snapshot is available; a missing owner is
    // treated as legacy state and rejected rather than guessed from the click.
    const hasRealTab = Boolean(
      tab && Number.isInteger(tab.id) && tabScope(tab.id),
    );
    // Some browser contexts (and TAB_ID_NONE) provide no real tab. Preserve
    // the existing active-tab fallback, but still require that active tab to
    // be the owner recorded with this menu snapshot.
    const clickTabId = hasRealTab ? tab.id : videoUi.activeTabId;
    if (!Number.isInteger(clickTabId) || !tabScope(clickTabId)) return;
    // A snapshot published before opt-out must not outlive it.
    if (!videoUi.detectVideosOn) return;
    if (!videoUi.showContextMenu) return;

    let menuTabId = videoUi.menuTabId;
    let urls = videoUi.menuUrls;
    let frames = videoUi.menuFrames;
    if (menuTabId === undefined) {
      try {
        const stored = await chrome.storage.session.get([
          "menuTabId",
          "menuUrls",
          "menuFrames",
        ]);
        menuTabId = stored.menuTabId;
        urls = stored.menuUrls;
        frames = stored.menuFrames;
      } catch {
        return;
      }
    }
    if (
      menuTabId !== clickTabId ||
      !Array.isArray(urls) ||
      urls.length === 0 ||
      !Array.isArray(frames) ||
      frames.length !== urls.length
    ) return;

    const index = Number(id.slice(VIDEO_ITEM_PREFIX.length));
    if (!Number.isSafeInteger(index) || index < 0 || index >= urls.length) return;
    const url = urls[index];
    if (typeof url !== "string") return;
    // A stale or forged snapshot must not steer Grab at loopback/link-local
    // literals. Explain the rejection on the owning tab instead of silently
    // dropping the user's explicit menu selection. Deliberate LAN clicks stay
    // allowed (see shared.js).
    const parsedUrl = parseHttpUrl(url);
    if (!parsedUrl) return;
    if (isLoopbackOrLinkLocalHost(parsedUrl.hostname)) {
      await flagTab(
        clickTabId,
        "This local address cannot be sent to Grab.",
        "local-target",
      );
      return;
    }
    const frameId = frames[index];
    // Captions and page metadata need a real clicked tab; the no-tab fallback
    // remains URL-only and cannot attach another tab's request context.
    let captions = [];
    if (Number.isInteger(frameId)) {
      await restoreVideoFinds(clickTabId);
      // The snapshot may predate a navigation that cleared the finds:
      // only send a URL the tab still resolves as detected. This holds
      // for the no-tab fallback too; only tab-bound context below
      // (captions, referer, cookies) needs a real tab.
      const detected = await resolvedVideoCandidates(clickTabId);
      if (!detected.some((c) => c.url === url && c.frameId === frameId)) return;
      if (hasRealTab) {
        captions = captionCandidatesForStream(
          clickTabId,
          frameId,
          url,
          urls.filter((_, candidateIndex) => frames[candidateIndex] === frameId),
        );
      }
    }
    // Detection or the menu may have been turned off while the awaits
    // above were in flight; a click that started enabled must not send.
    if (!videoUi.detectVideosOn || !videoUi.showContextMenu) return;
    // The referer follows the frame that requested the stream: an embedded
    // player's origin, not the top page's. An unknown origin keeps the tab URL.
    const referer = hasRealTab
      ? hlsRequesterOriginFor(
          videoFinds.get(clickTabId) || null,
          Number.isInteger(frameId) ? frameId : null,
          url,
          hlsOriginOf(tab.url),
        ) || tab.url
      : undefined;
    // Try the paired HTTP handoff first; fall back to grab:// only if Grab is
    // unreachable. Unpaired requests remain URL-only inside postToGrab().
    await explicitSend(url, {
      tabId: hasRealTab ? tab.id : undefined,
      incognito: hasRealTab && tab.incognito === true,
      referer,
      captions,
      manifestHint: hasRealTab
        ? manifestHintForHandoff(videoFinds.get(clickTabId) || null, url, frameId)
        : undefined,
      cookieStoreId: hasRealTab ? tab.cookieStoreId : undefined,
    });
    return;
  }
});


// Optional dynamic detector-script registration is managed by video-scripts.js.

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await getSettings();
  // removeAll first: onInstalled also fires on extension updates, when the
  // menu may already exist (create would throw on a duplicate id).
  await removeAllContextMenus();
  if (settings.showContextMenu) createContextMenu();
  // Re-register (or drop) the optional video-detector content script; an
  // update from a build that declared it statically needs this once.
  syncVideoScript();
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "sync") return;
  if (changes.showContextMenu) {
    videoUi.showContextMenu = changes.showContextMenu.newValue !== false;
    // removeAll first: rapid toggles would otherwise stack a duplicate-id
    // create on top of an in-flight one.
    await removeAllContextMenus();
    if (changes.showContextMenu.newValue) {
      // removeAll dropped every menu, so the cached signature no longer
      // describes what exists; without this the rebuild below early-returns.
      // Only on enable: while disabled, a refresh must not resurrect the
      // video submenu.
      lastMenuSignature = null;
      lastMenuSignatureTabId = null;
      createContextMenu();
      // removeAll also dropped the video submenu; rebuild it.
      if (tabScope(videoUi.activeTabId)) {
        refreshVideoMenu(videoUi.activeTabId);
      }
    }
  }
  if (changes.detectVideos) {
    videoUi.detectVideosOn =
      changes.detectVideos.newValue !== false && (await hasVideoAccess());
    if (!videoUi.detectVideosOn) clearAllVideoUi();
    syncVideoScript();
  }
});

function classifyVideoReport(msg, finds, frameId) {
  const candidates = normalizeVideoReport(msg.videos);
  const previousVideos = finds.frames.get(frameId) || [];
  const retiredBeforeReport = finds.retiredFrames.get(frameId) || null;
  const lifecycle = normalizeVideoLifecycle(msg.lifecycle);
  const lifecycleSource = validLifecycleSource(msg.lifecycleSource);
  const previousVideoSources = previousVideos.map((video) => {
    if (!video || typeof video !== "object") return null;
    return video.blob === true
      ? validBlobUrl(video.blobUrl)
      : (typeof video.src === "string" && fitsGrabUrl(video.src) ? video.src : null);
  }).filter(Boolean);
  const lifecycleMatchesKnownSource =
    lifecycleSource === null ||
    previousVideoSources.includes(lifecycleSource) ||
    Boolean(retiredBeforeReport && retiredBeforeReport.source === lifecycleSource);
  const unrelatedLifecycle =
    msg.replaceFrame === true &&
    lifecycleSource !== null &&
    (previousVideos.length > 0 || Boolean(retiredBeforeReport && retiredBeforeReport.source)) &&
    !lifecycleMatchesKnownSource;
  const replaceFrame = msg.replaceFrame === true && !unrelatedLifecycle;
  const previousSoleBlobSource =
    previousVideos.length === 1 && previousVideos[0].blob === true
      ? validBlobUrl(previousVideos[0].blobUrl)
      : null;
  const coalescedSameBlobResume =
    replaceFrame &&
    lifecycle !== "reset" &&
    lifecycleSource !== null &&
    (
      previousSoleBlobSource === lifecycleSource ||
      (retiredBeforeReport && retiredBeforeReport.source === lifecycleSource)
    ) &&
    candidates.length === 1 &&
    candidates[0].blob === true &&
    validBlobUrl(candidates[0].blobUrl) === lifecycleSource;

  return {
    candidates,
    previousVideos,
    retiredBeforeReport,
    lifecycle,
    lifecycleSource,
    replaceFrame,
    previousSoleBlobSource,
    coalescedSameBlobResume,
  };
}

function applyVideoReportState(finds, frameId, msg, classified) {
  const {
    candidates,
    previousVideos,
    retiredBeforeReport,
    lifecycle,
    lifecycleSource,
    replaceFrame,
    previousSoleBlobSource,
    coalescedSameBlobResume,
  } = classified;
  let changed = false;
  const needsFrameSlot = candidates.length > 0 || replaceFrame;
  if (needsFrameSlot) {
    const tracked = trackedFrameIds(finds);
    if (!tracked.has(frameId) && tracked.size >= MAX_VIDEO_FRAMES) changed = true;
    if (!ensureTrackedFrameCapacity(finds, frameId)) return false;
  }

  if (candidates.length > 0) {
    const otherVideoCount = countFrameVideos(finds, frameId);
    const overflow = otherVideoCount + candidates.length - MAX_VIDEO_ITEMS;
    if (overflow > 0) {
      const freed = freeVideoSlots(finds, frameId, overflow);
      if (freed > 0) changed = true;
    }
    const currentOtherVideoCount = countFrameVideos(finds, frameId);
    const allowance = Math.max(0, MAX_VIDEO_ITEMS - currentOtherVideoCount);
    const videos = candidates.slice(0, allowance);

    if (videos.length > 0) {
      if (retiredBeforeReport && (!replaceFrame || coalescedSameBlobResume)) {
        if (resumeRetiredFrame(finds, frameId, videos)) changed = true;
      }
      finds.frames.set(frameId, videos);
      changed = true;
    }
  } else if (replaceFrame) {
    finds.frames.delete(frameId);
    changed = true;
  }

  if (replaceFrame && !coalescedSameBlobResume) {
    const retirementSource =
      lifecycleSource ||
      previousSoleBlobSource ||
      (retiredBeforeReport && retiredBeforeReport.source) ||
      null;
    const retiredChanged = recordRetiredFrame(
      finds,
      frameId,
      retirementSource,
      previousVideos,
      msg.lifecycleAt,
    );
    if (retiredChanged) changed = true;

    // A pause/end report can be coalesced with another player's active report.
    // Apply the marker to that new snapshot immediately; reset reports stay
    // retired until a later non-lifecycle active report arrives.
    const sameLifecycleBlobIsActive =
      lifecycleSource !== null &&
      candidates.some((video) =>
        video && video.blob === true &&
        validBlobUrl(video.blobUrl) === lifecycleSource
      );
    const hasMultiplePlayers =
      previousVideos.length > 1 ||
      candidates.length > 1 ||
      Boolean(
        retiredBeforeReport &&
        Number.isInteger(retiredBeforeReport.videoCount) &&
        retiredBeforeReport.videoCount > 1
      );
    const coalescedAmbiguousLifecycle =
      lifecycleSource === null && hasMultiplePlayers && candidates.length > 0;
    if (
      candidates.length > 0 &&
      !sameLifecycleBlobIsActive &&
      (lifecycle !== "reset" || coalescedAmbiguousLifecycle)
    ) {
      if (resumeRetiredFrame(finds, frameId, candidates)) changed = true;
    }
  }

  if (
    candidates.length > 0 &&
    !replaceFrame &&
    retiredBeforeReport &&
    resumeRetiredFrame(finds, frameId, candidates)
  ) {
    changed = true;
  }
  if (needsFrameSlot && trackedFrameIds(finds).has(frameId)) {
    noteFrameActivity(finds, frameId, msg.lifecycleAt);
  }
  pruneUntrackedFrameActivity(finds);
  return changed;
}

function updateVideoReportTitle(finds, frameId, msg) {
  // The video's own title for menu labels. The top frame tracks SPA title
  // changes; a subframe only fills a gap.
  if (
    typeof msg.title !== "string" ||
    !msg.title ||
    (frameId !== 0 && finds.title)
  ) return false;
  finds.title = msg.title.slice(0, MAX_VIDEO_TITLE_LENGTH);
  return true;
}

/// Native <track> captions reported by a content script. Page-supplied like a
/// track-list config: a track on the reporting frame's own HTTPS origin earns
/// sniffed trust; cross-origin names stay untrusted for the handoff origin
/// filter. Non-caption kinds and unusable URLs are dropped here too, so a
/// forged report cannot note metadata as a caption.
function noteReportedCaptionTracks(tabId, frameId, tracks, sender) {
  if (!Array.isArray(tracks) || tracks.length === 0) return false;
  const senderOrigin = hlsRequesterOriginFromSender(sender);
  const observedAt = Date.now();
  let changed = false;
  for (const track of tracks.slice(0, MAX_CAPTIONS_PER_FRAME)) {
    if (!track || typeof track.url !== "string" || !fitsGrabUrl(track.url)) continue;
    let parsed;
    try {
      parsed = new URL(track.url);
    } catch {
      continue;
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) continue;
    const kind = typeof track.kind === "string" ? track.kind.toLowerCase() : "";
    if (kind && kind !== "subtitles" && kind !== "captions") continue;
    const trusted = Boolean(
      senderOrigin &&
      senderOrigin.startsWith("https://") &&
      parsed.origin === senderOrigin,
    );
    changed = noteCaption(
      tabId,
      frameId,
      parsed.href,
      captionContentTypeForTrack(parsed.href),
      observedAt,
      captionLanguageForTrack(
        parsed.href,
        typeof track.srclang === "string" ? track.srclang : "",
        typeof track.label === "string" ? track.label.slice(0, 128) : "",
      ),
      trusted,
    ) || changed;
  }
  return changed;
}

async function onManifestBodyDetection(msg, sender) {
  await videoSettingsReady;
  if (!videoUi.detectVideosOn) return;
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null || tabId < 0) return;
  if (msg.kind !== "hls" && msg.kind !== "dash") return;
  if (msg.source !== undefined && msg.source !== "player-api" && msg.source !== "page-config") return;
  if (typeof msg.url !== "string" || !fitsGrabUrl(msg.url)) return;

  let parsed;
  try {
    parsed = new URL(msg.url);
  } catch {
    return;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) return;
  // Page-config candidates must name an explicit HLS/DASH playlist. Opaque
  // endpoints still require response verification or player-API evidence.
  if (msg.source === "page-config" && !/\.(?:m3u8?|mpd)$/i.test(parsed.pathname)) return;
  // Bridge candidates are page-influenced: they may come from a verified response
  // body, an adaptive-player source API, or an explicit page-config playlist URL.
  // Keep all paths public-only and rate-limited; the webRequest route still
  // records genuine LAN streams independently.
  if (isPrivateNetworkHost(parsed.hostname)) return;

  const reportedFrameId = sender && sender.frameId != null ? sender.frameId : 0;
  const frameId =
    Number.isInteger(reportedFrameId) && reportedFrameId >= 0 ? reportedFrameId : 0;
  if (!allowManifestBodyCandidate(tabId, frameId)) return;

  const tabGeneration = trackListGeneration(tabId);
  const globalEpoch = trackListEpoch;
  await restoreVideoFinds(tabId);
  if (!videoUi.detectVideosOn) return;
  if (trackListGeneration(tabId) !== tabGeneration || trackListEpoch !== globalEpoch) return;
  // The page's player may have received a playlist body Grab cannot fetch
  // again (a one-time signed link). Keep its parsed form so the menu can still
  // label renditions and collapse a master's children.
  const captured = msg.kind === "hls" &&
    typeof msg.playlist === "string" &&
    noteCapturedHlsInspection(
      getOrCreateFinds(tabId),
      frameId,
      parsed.href,
      msg.playlist,
    );
  if (!noteSniffed(
    tabId,
    frameId,
    parsed.href,
    msg.kind,
    Date.now(),
    null,
    hlsRequesterOriginFromSender(sender),
  )) {
    // The URL was already known (a player hook or page config named it first);
    // a fresh playlist body still has to reach the menu.
    if (captured) onVideoEvent(tabId);
    return;
  }
  await persistVideoFinds(tabId);
  onVideoEvent(tabId);
  requestRescan(tabId, frameId);
}

/// Content-script video reports. Dispatched from the single runtime listener below.
async function onVideoReport(msg, sender) {
  if (!msg) return;
  if (msg.type === "grab-manifest-body-detected") {
    return onManifestBodyDetection(msg, sender);
  }
  if (msg.type !== "grab-videos-detected") return;
  await videoSettingsReady;
  if (!videoUi.detectVideosOn) return;
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null || tabId < 0) return;
  const tabGeneration = trackListGeneration(tabId);
  const globalEpoch = trackListEpoch;
  await restoreVideoFinds(tabId);
  if (!videoUi.detectVideosOn) return;
  if (trackListGeneration(tabId) !== tabGeneration || trackListEpoch !== globalEpoch) return;
  const reportedFrameId = sender && sender.frameId != null ? sender.frameId : 0;
  const frameId =
    Number.isInteger(reportedFrameId) && reportedFrameId >= 0 ? reportedFrameId : 0;
  const finds = getOrCreateFinds(tabId);
  let changed = pruneExpiredRetiredFrames(finds);
  const classified = classifyVideoReport(msg, finds, frameId);
  if (applyVideoReportState(finds, frameId, msg, classified)) changed = true;
  if (updateVideoReportTitle(finds, frameId, msg)) changed = true;
  const captionsChanged = noteReportedCaptionTracks(tabId, frameId, msg.captions, sender);

  // Skip the menu rebuild when nothing changed: a page with many iframes
  // would otherwise rebuild the menu once per frame on every load.
  if (changed) {
    await persistVideoFinds(tabId);
    onVideoEvent(tabId);
    drainPendingTrackLists(tabId);
  } else if (captionsChanged) {
    // Captions are handoff metadata, not menu rows (same as sniffed captions).
    await persistVideoFinds(tabId);
  }
}

chrome.tabs.onActivated.addListener((info) => {
  activateVideoTab(info.tabId);
});

// Switching windows fires no tabs.onActivated: follow the focused window so
// the menu shows its active tab's videos.
if (chrome.windows && chrome.windows.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId == null || windowId < 0) return; // WINDOW_ID_NONE
    chrome.tabs.query({ active: true, windowId }, (tabs) => {
      if (!tabs || !tabs[0] || tabs[0].id == null) return;
      activateVideoTab(tabs[0].id);
    });
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  bumpTrackListGeneration(tabId);
  manifestCandidateRateLimits.delete(tabId);
  sniffCandidateRateLimits.delete(tabId);
  videoFinds.delete(tabId);
  forgetVideoFinds(tabId);
  warnedTabs.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // New document loading in the tab: the page's videos are gone; the content
  // script reports fresh ones once it runs. (webNavigation.onCommitted would
  // need another manifest permission; tabs.onUpdated needs none.)
  if (changeInfo && changeInfo.status === "loading") {
    videoSnifferNotifiedByTab.delete(tabId);
    // A reload of the same page carries no URL change and keeps findings.
    // Chrome also omits the URL for pages the extension cannot access
    // (chrome://, file:): an unknown URL is not a same-page reload, so clear.
    if (changeInfo.url !== undefined || !tab?.url) clearVideoUi(tabId);
    // The new document (re)injects persisted detector scripts, possibly
    // default-active: re-sync so it receives the final wanted state.
    // Coalesced: tab-restores fire one loading event per tab.
    queueVideoScriptSync();
  }
});

// After a worker restart the in-memory finds are gone but the content
// scripts are still injected: ask the active tab to report again.
chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  if (!tabs || !tabs[0] || tabs[0].id == null) return;
  activateVideoTab(tabs[0].id, { refreshMenu: false });
  const sent = chrome.tabs.sendMessage(tabs[0].id, { type: "grab-rescan" });
  ignoreRejection(sent);
});

