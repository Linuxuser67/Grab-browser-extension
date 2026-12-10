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
  detectVideosOn: SHARED_DEFAULTS.detectVideos,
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

function refillManifestCandidateBucket(bucket, now, capacity, refillPerMs) {
  const elapsed = Math.max(0, now - bucket.updatedAt);
  bucket.tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerMs);
  bucket.updatedAt = Math.max(bucket.updatedAt, now);
}

/// Consume one tab-wide and one frame-specific slot for a page-originated
/// manifest candidate. The LRU maps stay bounded across tabs and frames.
function allowManifestBodyCandidate(tabId, frameId, now = Date.now()) {
  if (
    !Number.isInteger(tabId) || tabId < 0 ||
    !Number.isInteger(frameId) || frameId < 0 ||
    !Number.isFinite(now)
  ) return false;

  let tab = manifestCandidateRateLimits.get(tabId);
  if (!tab) {
    if (manifestCandidateRateLimits.size >= MAX_MANIFEST_CANDIDATE_RATE_LIMIT_TABS) {
      manifestCandidateRateLimits.delete(manifestCandidateRateLimits.keys().next().value);
    }
    tab = {
      bucket: { tokens: MANIFEST_CANDIDATE_TAB_BURST, updatedAt: now },
      frames: new Map(),
    };
    manifestCandidateRateLimits.set(tabId, tab);
  } else {
    manifestCandidateRateLimits.delete(tabId);
    manifestCandidateRateLimits.set(tabId, tab);
  }

  let frameBucket = tab.frames.get(frameId);
  if (!frameBucket) {
    if (tab.frames.size >= MAX_VIDEO_FRAMES) {
      tab.frames.delete(tab.frames.keys().next().value);
    }
    frameBucket = { tokens: MANIFEST_CANDIDATE_FRAME_BURST, updatedAt: now };
    tab.frames.set(frameId, frameBucket);
  } else {
    tab.frames.delete(frameId);
    tab.frames.set(frameId, frameBucket);
  }

  refillManifestCandidateBucket(
    tab.bucket,
    now,
    MANIFEST_CANDIDATE_TAB_BURST,
    MANIFEST_CANDIDATE_TAB_REFILL_PER_MS,
  );
  refillManifestCandidateBucket(
    frameBucket,
    now,
    MANIFEST_CANDIDATE_FRAME_BURST,
    MANIFEST_CANDIDATE_FRAME_REFILL_PER_MS,
  );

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
  if (!finds || !requesterOrigin) return;
  if (!(finds.sniffedUrlOriginsByFrame instanceof Map)) {
    finds.sniffedUrlOriginsByFrame = new Map();
  }
  let origins = finds.sniffedUrlOriginsByFrame.get(frameId);
  if (!origins) finds.sniffedUrlOriginsByFrame.set(frameId, origins = new Map());
  origins.delete(url);
  origins.set(url, requesterOrigin);
  while (origins.size > MAX_MANIFESTS_PER_FRAME) {
    origins.delete(origins.keys().next().value);
  }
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

/// Prefer a title attached to the player, then a descriptive source name.
/// The shared page title is only a fallback when the source carries no name.
function videoName(url, index, pageTitle, kind, playerTitle = "") {
  const file = fileNameOf(url);
  const title = String(pageTitle || "").replace(/\s+/g, " ").trim();
  const ownTitle = String(playerTitle || "").replace(/\s+/g, " ").trim();
  const informativeFile = file && !isUninformativeName(file);

  if (ownTitle) return shortenTitle(ownTitle);
  if (informativeFile) return shorten(file);
  if (isManifestKind(kind)) {
    const folder = descriptiveFolderOf(url);
    if (folder) return shorten(folder);
  }
  if (title) return shortenTitle(title);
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
        results.set(url, await inspectHlsPlaylist(
          url,
          hlsRequesterOriginFor(finds, frameId, url, tabOrigin),
          batchInspector,
        ));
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


function findVideoForSource(tabId, srcUrl, frameId) {
  if (typeof srcUrl !== "string" || !srcUrl) return null;
  const finds = videoFinds.get(tabId);
  if (!finds) return null;
  const frameEntries = Number.isInteger(frameId) && frameId >= 0
    ? [[frameId, finds.frames.get(frameId) || []]]
    : [...finds.frames.entries()];
  const matches = [];
  const scopedVideos = [];
  for (const [id, videos] of frameEntries) {
    for (const video of videos || []) {
      if (!video) continue;
      scopedVideos.push({ frameId: id, video });
      if (video.src === srcUrl || video.blobUrl === srcUrl) {
        matches.push({ frameId: id, video });
      }
    }
  }
  if (matches.length === 1) return matches[0];
  if (matches.length !== 0) return null;

  // Older content reports and some browser menu events omit the blob URL
  // identity. A unique video in the source frame remains an unambiguous
  // fallback; multiple players always require an exact element match.
  if ((srcUrl.startsWith("blob:") || srcUrl.startsWith("data:")) &&
      scopedVideos.length === 1 &&
      !scopedVideos[0].video.blobUrl) {
    return scopedVideos[0];
  }
  return null;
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
  ) return null;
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
  return resolveBlobVideoUrl(
    tabId, finds, frameId, videos, video, manifests, sniffTimes, firstSeenTimes,
  );
}

/// Shared core of blob resolution: the attributed manifest winner, else a
/// unique attributed whole-media URL. Used by the shipped per-frame loop
/// and by the single-element right-click seam above, so the tests that
/// exercise the seam prove the shipped path too.
async function resolveBlobVideoUrl(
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

async function resolvedVideoUrlsForFrame(tabId, frameId) {
  const finds = videoFinds.get(tabId);
  if (!finds) return [];
  if (pruneExpiredRetiredFrames(finds)) await persistVideoFinds(tabId);
  if (finds.retiredFrames instanceof Map && finds.retiredFrames.has(frameId)) return [];
  const candidates = await menuVideoCandidatesForFrame(finds, frameId, tabId);
  return dedupeVideoUrlsByPath(
    candidates.map((url) => ({ url, frameId })),
    finds,
  ).map((candidate) => candidate.url);
}

/// Build one candidate per active DOM video. Direct sources are authoritative;
/// sniffed MP4 requests are never added as sibling entries. Blob players receive
/// only manifests attributed to their element. With no DOM video, preserve the
/// existing conservative manifest-only fallback for embedded/custom players.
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
      );
    }
    return fallback;
  }

  const urls = [];
  const sniffTimes = sniffTimesForFrame(finds, frameId);
  const firstSeenTimes = sniffFirstSeenTimesForFrame(finds, frameId);
  for (const video of videos) {
    if (video && typeof video.src === "string" && fitsGrabUrl(video.src)) {
      urls.push(video.src);
      continue;
    }
    if (!video || video.blob !== true) continue;
    const resolved = await resolveBlobVideoUrl(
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

async function resolvedVideoUrls(tabId) {
  return (await resolvedVideoCandidates(tabId)).map((candidate) => candidate.url);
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



/// Accept only language tags at the end of the filename. Page titles commonly
/// contain short words ("The.Last.of.Us") that resemble language codes; taking
/// the first matching token mislabels those titles as subtitle languages.
const CAPTION_LANGUAGE_SUFFIX = /(?:^|_)((?:[a-z]{2,3}|[A-Z]{2,3})(?:[-_][A-Za-z]{2}|-[A-Za-z]{4})?)$/;
const CAPTION_LANGUAGE_NON_LANGUAGE = /^(?:captions?|subtitles?|sub|cc|sdh|forced|full|track|stream|video|default)$/i;

function normalizedCaptionLanguage(value) {
  const raw = String(value || "").split(",")[0].trim().split(";")[0].trim().replace(/_/g, "-");
  const match = /^([a-z]{2,3})(?:-([a-z]{2}|[a-z]{4}))?$/i.exec(raw);
  if (!match) return "";
  const suffix = match[2]
    ? match[2].length === 2 ? match[2].toUpperCase()
      : match[2][0].toUpperCase() + match[2].slice(1).toLowerCase()
    : "";
  return match[1].toLowerCase() + (suffix ? `-${suffix}` : "");
}

function captionLanguageFor(url, contentLanguage = "") {
  const name = fileNameOf(url).replace(/\.(?:vtt|srt)$/i, "");
  const tokens = name.split(/[. ]+/).filter(Boolean);
  while (
    tokens.length > 0 &&
    CAPTION_LANGUAGE_NON_LANGUAGE.test(tokens[tokens.length - 1])
  ) tokens.pop();
  const suffix = tokens[tokens.length - 1] || "";
  const language = CAPTION_LANGUAGE_SUFFIX.exec(suffix);
  if (language) return normalizedCaptionLanguage(language[1]);
  return normalizedCaptionLanguage(contentLanguage);
}

const CAPTION_LANGUAGE_NAMES = {
  english: "en", arabic: "ar", german: "de", spanish: "es", castilian: "es",
  french: "fr", hindi: "hi", indonesian: "id", italian: "it", japanese: "ja",
  korean: "ko", dutch: "nl", polish: "pl", portuguese: "pt", russian: "ru",
  turkish: "tr", vietnamese: "vi", chinese: "zh",
  "español": "es", castellano: "es", "français": "fr", deutsch: "de",
  "português": "pt", italiano: "it", nederlands: "nl",
};

function captionLabelTokens(label) {
  if (typeof label !== "string") return [];
  return label.split(/[^\p{L}-]+/u).filter(Boolean);
}

/// Language name token from a player track label ("English - English",
/// "CC English", "Español"): known names win over codes, and descriptive
/// tokens (CC/SDH/forced/…) never mislabel the track.
function captionLanguageNameFromLabel(label) {
  for (const token of captionLabelTokens(label)) {
    const lower = token.toLowerCase();
    if (CAPTION_LANGUAGE_NON_LANGUAGE.test(lower)) continue;
    if (Object.hasOwn(CAPTION_LANGUAGE_NAMES, lower)) {
      return CAPTION_LANGUAGE_NAMES[lower];
    }
  }
  return "";
}

function captionLanguageCodeFromLabel(label) {
  for (const token of captionLabelTokens(label)) {
    if (CAPTION_LANGUAGE_NON_LANGUAGE.test(token)) continue;
    const coded = normalizedCaptionLanguage(token);
    if (coded) return coded;
  }
  return "";
}

/// Extract caption tracks from a parsed player config value: a bare track
/// array, or an object carrying one under a well-known key. Items qualify
/// Items qualify only with a real caption format (.vtt/.srt by path or
/// declared MIME), mirroring how players describe tracks
/// (JWPlayer-style {file, label, kind}).
function captionTracksFromJson(value, baseUrl) {
  const arrays = [];
  if (Array.isArray(value)) arrays.push(value);
  else if (value && typeof value === "object") {
    for (const key of ["tracks", "subtitles", "captions", "subs"]) {
      if (Array.isArray(value[key])) arrays.push(value[key]);
    }
  }
  const tracks = [];
  for (const array of arrays) {
    for (const item of array) {
      if (!item || typeof item !== "object") continue;
      const file = item.file ?? item.url ?? item.src;
      if (typeof file !== "string" || !file) continue;
      let resolved;
      try {
        resolved = new URL(file, baseUrl);
      } catch {
        continue;
      }
      const mime = String(item.type ?? "").toLowerCase().split(";")[0].trim();
      const path = resolved.pathname.toLowerCase();
      const format = path.endsWith(".vtt") || mime === "text/vtt" || mime === "text/webvtt"
        ? "vtt"
        : path.endsWith(".srt") || mime === "application/x-subrip"
          ? "srt"
          : "";
      // A real caption format is required: kind alone never upgrades a
      // page-supplied URL to trusted sniffed provenance. Credentialed
      // URLs are dropped here so they never consume a candidate slot.
      if (!format || resolved.username || resolved.password) continue;
      const language =
        captionLanguageNameFromLabel(item.label) ||
        normalizedCaptionLanguage(item.lang) ||
        normalizedCaptionLanguage(item.language) ||
        captionLanguageCodeFromLabel(item.label) ||
        captionLanguageFor(resolved.href);
      tracks.push({
        url: resolved.href,
        contentType: format === "srt" ? "application/x-subrip" : "text/vtt",
        language,
      });
      if (tracks.length >= MAX_CAPTIONS_PER_FRAME) return tracks;
    }
  }
  return tracks;
}

const MAX_TRACK_LIST_BYTES = 65536;
const MAX_TRACK_LIST_ATTEMPTS = 512;
const TRACK_LIST_FETCH_TIMEOUT_MS = 3000;
const trackListAttempts = new Set();
const MAX_PENDING_TRACK_LISTS = 64;
const pendingTrackLists = new Map();

/// Read a track-list response with a hard byte budget enforced while
/// streaming (Content-Length can lie or be absent/chunked).
async function readTrackListText(response) {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_TRACK_LIST_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await response.text();
  return typeof text === "string" &&
    new TextEncoder().encode(text).byteLength <= MAX_TRACK_LIST_BYTES
    ? text
    : null;
}

/// Players often fetch a small track-list JSON (captions configured
/// out-of-band, e.g. a `sub.info` tracks payload) and only fetch the VTT
/// itself when captions are toggled on. Parse such a response once
/// (bounded size/time, attempted URLs cached, no cookies or redirects)
/// and record its caption tracks for the requesting frame.
async function noteSniffedTrackListCaptions(details, contentType) {
  const ct = String(contentType || "").toLowerCase();
  let path = "";
  try {
    path = new URL(details.url).pathname.toLowerCase();
  } catch {
    return;
  }
  if (!ct.includes("json") && !path.endsWith(".json")) return;
  // Never re-request private/loopback/credentialed URLs from the worker:
  // reuse the HLS inspection fetch guard (public hosts only here, since a
  // track config has no same-host private requester to vouch for it).
  if (!isHlsPlaylistFetchAllowed(details.url)) return;
  const declared = Number(sniffedHeader(details.responseHeaders, "content-length"));
  if (Number.isFinite(declared) && declared > MAX_TRACK_LIST_BYTES) return;
  // Only re-fetch configs in tabs with detected video: without that gate
  // every public JSON response in every tab costs a worker re-request.
  // Restore first so a post-restart config still sees the tab's evidence;
  // a config that arrives before any video does not burn its attempt
  // slot, so its later re-issue (after a manifest sniff) can still parse.
  await restoreVideoFinds(details.tabId);
  const finds = videoFinds.get(details.tabId);
  const hasDetectedVideo = finds && [
    finds.frames, finds.sniffedByFrame, finds.mediaByFrame,
  ].some((map) => map instanceof Map &&
    [...map.values()].some((entries) => Array.isArray(entries) && entries.length > 0));
  if (!hasDetectedVideo) {
    // Queue for a drain when video is first detected: configs often load
    // before any sniffable manifest and may never be re-issued. Bounded
    // FIFO so a busy tab cannot grow this without limit.
    const pendingKey = `${details.tabId}\n${details.frameId}\n${details.url}`;
    if (pendingTrackLists.size >= MAX_PENDING_TRACK_LISTS) {
      pendingTrackLists.delete(pendingTrackLists.keys().next().value);
    }
    pendingTrackLists.set(pendingKey, {
      tabId: details.tabId,
      frameId: details.frameId,
      url: details.url,
      timeStamp: details.timeStamp,
    });
    return;
  }
  const key = `${details.tabId}\n${details.frameId}\n${details.url}`;
  if (trackListAttempts.has(key)) return;
  if (trackListAttempts.size >= MAX_TRACK_LIST_ATTEMPTS) {
    trackListAttempts.delete(trackListAttempts.values().next().value);
  }
  trackListAttempts.add(key);
  let text;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRACK_LIST_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(details.url, {
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    });
    if (!response || response.ok === false) return;
    text = await readTrackListText(response);
  } catch {
    return;
  } finally {
    clearTimeout(timer);
  }
  if (typeof text !== "string") return;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  const observedAt = Number.isFinite(details.timeStamp) ? details.timeStamp : Date.now();
  let changed = false;
  let configOrigin = "";
  try {
    configOrigin = new URL(details.url).origin;
  } catch {
    // details.url was already parsed above; unreachable in practice.
  }
  for (const track of captionTracksFromJson(parsed, details.url)) {
    // JSON naming a track on its own HTTPS origin earns sniffed trust.
    // That trust is frame-requested, not player-issued: the frame's own
    // script chose this config, so a page can mint it for its own host -
    // the same capability direct .vtt sniffing already grants (the frame
    // could fetch the .vtt itself), bounded by Grab-side validation.
    // Cross-origin or plaintext-http names stay untrusted and face the
    // handoff origin filter like any page-supplied URL.
    let trusted = false;
    try {
      trusted = configOrigin.startsWith("https://") &&
        new URL(track.url).origin === configOrigin;
    } catch {
      trusted = false;
    }
    changed =
      noteCaption(
        details.tabId,
        details.frameId,
        track.url,
        track.contentType,
        observedAt,
        track.language,
        trusted,
      ) || changed;
  }
  if (changed) await persistVideoFinds(details.tabId);
}

/// Re-run track-list fetches that arrived before any video was detected
/// in their tab. Fire-and-forget: the fetcher swallows its own failures.
function drainPendingTrackLists(tabId) {
  for (const [key, pending] of [...pendingTrackLists]) {
    if (pending.tabId !== tabId) continue;
    pendingTrackLists.delete(key);
    void noteSniffedTrackListCaptions(
      {
        tabId: pending.tabId,
        frameId: pending.frameId,
        url: pending.url,
        timeStamp: pending.timeStamp,
        responseHeaders: [],
      },
      "application/json",
    );
  }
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
    .slice(0, 4);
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
    noteSniffedUrlOrigin(f, sourceFrame, url, requesterOrigin);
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
const manifestHeightCache = new Map();
let manifestHeightInspector = null;

async function declaredManifestHeight(url, identityKey, tabOrigin, inspect = inspectHlsPlaylist) {
  const now = performance.now();
  const cached = manifestHeightCache.get(identityKey);
  if (cached && cached.expiresAt > now) return cached.height;
  if (cached) manifestHeightCache.delete(identityKey);
  let height = 0;
  try {
    const result = await inspect(url, tabOrigin);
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
  if (!videoUi.detectVideosOn) {
    await removeContextMenu(VIDEO_PARENT_ID);
    videoUi.menuTabId = null;
    videoUi.menuUrls = [];
    videoUi.menuFrames = [];
    lastMenuSignature = null;
    lastMenuSignatureTabId = null;
    persistMenuSnapshot(null, [], []);
    clearUnwarnedVideoMenuBadge(tabId);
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
  // inspected during this menu refresh. Local/private manifests continue
  // through inspectHlsPlaylist's existing guarded local-fetch path.
  const batchInspector = createHlsInspectionInspectorForBatch();
  const inspectHeight = manifestHeightInspector ||
    ((url, origin) => inspectHlsPlaylist(url, origin, batchInspector));
  const declaredHeights = await Promise.all(labelled.map((candidate) =>
    declaredManifestHeight(
      candidate.url,
      videoUrlIdentityKey(candidate.url, finds, candidate.frameId),
      hlsRequesterOriginFor(finds, candidate.frameId, candidate.url, tabOrigin),
      inspectHeight,
    ),
  ));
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
      videoName(e.url, i, finds && finds.title, e.kind, videoTitleForUrl(finds, e.url)),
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
  const badged = chrome.action.setBadgeText({
    tabId,
    text: String(entries.length),
  });
  ignoreRejection(badged);
  lastMenuSignatureTabId = tabId;
  lastMenuSignature = signature;
}

function clearVideoUi(tabId) {
  videoFinds.delete(tabId);
  forgetVideoFinds(tabId);
  warnedTabs.delete(tabId);
  lastMenuSignature = null;
  lastMenuSignatureTabId = null;
  if (tabId === videoUi.activeTabId) {
    refreshVideoMenu(tabId); // rebuild sees no finds: drops the menu
    const badged = chrome.action.setBadgeText({ tabId, text: "" });
    ignoreRejection(badged);
  }
}

function clearAllVideoUi() {
  const tabIds = [...new Set([...videoFinds.keys(), videoUi.activeTabId])]
    .filter((id) => tabScope(id) !== null);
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

/// Sniff stream manifests and media responses. Registered by registerSniffer().
async function onSniffedResponse(details) {
  if (!videoUi.detectVideosOn) return;
  if (details.tabId == null || details.tabId < 0) return;
  // Classify first: it is synchronous and rejects nearly every response,
  // so unrelated traffic is discarded before touching detection state.
  const contentType = sniffedHeader(details.responseHeaders, "content-type");
  const kind = classifyStream(details.url, contentType, details);
  if (kind === null) {
    await noteSniffedTrackListCaptions(details, contentType);
    return;
  }
  // Do not surface redirects or HTTP error pages as a stream based on URL shape alone.
  if (isTextHlsManifestCandidate(details.url) && details.statusCode !== 200) return;
  await restoreVideoFinds(details.tabId);
  const observedAt = Number.isFinite(details.timeStamp) ? details.timeStamp : Date.now();
  // Captions are stored as bounded candidates for the later handoff; they do
  // not become menu rows or trigger a player rescan.
  if (kind === "caption") {
    const added = noteCaption(
      details.tabId,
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
    if (added) await persistVideoFinds(details.tabId);
    return;
  }
  const storedKind = kind === "manifest"
    ? manifestProtocolHint(details.url, contentType) || "manifest"
    : kind;
  const changed = noteSniffed(
    details.tabId,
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
  await persistVideoFinds(details.tabId);
  onVideoEvent(details.tabId);
  drainPendingTrackLists(details.tabId);
  // A sniffed manifest may belong to a shadow-root player whose play
  // events never reach the document. Nudge the requesting frame to re-sweep
  // (wiring shadow roots); debounced, with one retry in case the player mounts
  // just after the sniff.
  requestRescan(details.tabId, details.frameId);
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
    const frameId = frames[index];
    // Captions and page metadata need a real clicked tab; the no-tab fallback
    // remains URL-only and cannot attach another tab's request context.
    let captions = [];
    if (hasRealTab && Number.isInteger(frameId)) {
      await restoreVideoFinds(clickTabId);
      captions = captionCandidatesForStream(
        clickTabId,
        frameId,
        url,
        urls.filter((_, candidateIndex) => frames[candidateIndex] === frameId),
      );
    }
    // Try the paired HTTP handoff first; fall back to grab:// only if Grab is
    // unreachable. Unpaired requests remain URL-only inside postToGrab().
    await explicitSend(url, {
      tabId: hasRealTab ? tab.id : undefined,
      incognito: hasRealTab && tab.incognito === true,
      referer: hasRealTab ? tab.url : undefined,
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
    videoUi.detectVideosOn = changes.detectVideos.newValue !== false;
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

async function onManifestBodyDetection(msg, sender) {
  if (!videoUi.detectVideosOn) return;
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null || tabId < 0) return;
  if (msg.kind !== "hls" && msg.kind !== "dash") return;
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

  const reportedFrameId = sender && sender.frameId != null ? sender.frameId : 0;
  const frameId =
    Number.isInteger(reportedFrameId) && reportedFrameId >= 0 ? reportedFrameId : 0;
  if (!allowManifestBodyCandidate(tabId, frameId)) return;

  await restoreVideoFinds(tabId);
  if (!noteSniffed(
    tabId,
    frameId,
    parsed.href,
    msg.kind,
    Date.now(),
    null,
    hlsRequesterOriginFromSender(sender),
  )) return;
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
  if (!videoUi.detectVideosOn) return;
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null || tabId < 0) return;
  await restoreVideoFinds(tabId);
  const reportedFrameId = sender && sender.frameId != null ? sender.frameId : 0;
  const frameId =
    Number.isInteger(reportedFrameId) && reportedFrameId >= 0 ? reportedFrameId : 0;
  const finds = getOrCreateFinds(tabId);
  let changed = pruneExpiredRetiredFrames(finds);
  const classified = classifyVideoReport(msg, finds, frameId);
  if (applyVideoReportState(finds, frameId, msg, classified)) changed = true;
  if (updateVideoReportTitle(finds, frameId, msg)) changed = true;

  // Skip the menu rebuild when nothing changed: a page with many iframes
  // would otherwise rebuild the menu once per frame on every load.
  if (changed) {
    await persistVideoFinds(tabId);
    onVideoEvent(tabId);
    drainPendingTrackLists(tabId);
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
  const attemptPrefix = `${tabId}\n`;
  for (const key of [...trackListAttempts]) {
    if (key.startsWith(attemptPrefix)) trackListAttempts.delete(key);
  }
  for (const key of [...pendingTrackLists.keys()]) {
    if (key.startsWith(attemptPrefix)) pendingTrackLists.delete(key);
  }
  manifestCandidateRateLimits.delete(tabId);
  videoFinds.delete(tabId);
  forgetVideoFinds(tabId);
  warnedTabs.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // New document loading in the tab: the page's videos are gone; the content
  // script reports fresh ones once it runs. (webNavigation.onCommitted would
  // need another manifest permission; tabs.onUpdated needs none.)
  if (changeInfo && changeInfo.status === "loading") {
    videoSnifferNotifiedByTab.delete(tabId);
    clearVideoUi(tabId);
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

