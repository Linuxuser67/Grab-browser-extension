// Caption track detection: language derivation from URLs/labels, generic
// track-list JSON parsing, and the bounded track-list re-fetch. Loaded
// after video-state.js/hls.js in the shared worker scope; its helpers are
// called from video-menu.js at runtime.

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

/// Language for a native <track> element: srclang is the declared language,
/// then the label ("English"), then the URL filename (the same fallbacks the
/// JSON track parser uses).
function captionLanguageForTrack(url, srclang, label) {
  return normalizedCaptionLanguage(srclang) ||
    captionLanguageNameFromLabel(label) ||
    captionLanguageCodeFromLabel(label) ||
    captionLanguageFor(url);
}

/// Native <track> resources are WebVTT by spec; an explicit .srt name is the
/// only extension worth honoring, everything else defaults to VTT.
function captionContentTypeForTrack(url) {
  let path = "";
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    // noteCaption rejects unparseable URLs; keep the native default here.
  }
  return path.endsWith(".srt") ? "application/x-subrip" : "text/vtt";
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
      // Only real web URLs: a page-supplied javascript:/data:/ftp: string
      // must never become a caption candidate (or consume a slot).
      if (
        (resolved.protocol !== "http:" && resolved.protocol !== "https:") ||
        !resolved.hostname
      ) continue;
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
      if (isStoryboardCaptionPath(resolved.pathname)) continue;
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

// Keep in sync with video-page-sniffer.js (page-context fetch cap).
const MAX_TRACK_LIST_BYTES = 256 * 1024;
const MAX_TRACK_LIST_ATTEMPTS = 512;
const MAX_TRACK_LIST_ATTEMPTS_PER_TAB = 64;
const TRACK_LIST_FETCH_TIMEOUT_MS = 3000;
const trackListAttempts = new Set();
const MAX_PENDING_TRACK_LISTS = 64;
const MAX_PENDING_TRACK_LISTS_PER_TAB = 16;
const pendingTrackLists = new Map();
const pendingTrackListFetches = new Map();

function resolveTrackListFetch(requestId, text, sender) {
  const pending = pendingTrackListFetches.get(requestId);
  if (!pending) return;
  // Only the requested frame may answer: a sibling frame's reply (or a
  // hostile frame racing it) must not resolve — or burn — this fetch.
  if (
    !sender ||
    sender.tab?.id !== pending.tabId ||
    sender.frameId !== pending.frameId
  ) return;
  pendingTrackListFetches.delete(requestId);
  clearTimeout(pending.timer);
  pending.resolve(typeof text === "string" ? text : null);
}

/// Fetch a track-list body in the page context (via the bridge/sniffer
/// port) instead of from the worker: the worker fetch ran with host
/// permissions and bypassed page CORS, so a public hostname rebinding to
/// a private address could steer blind GETs at LAN services. The page
/// could fetch this URL itself; the body returns over runtime messaging.
function fetchTrackListViaPage(details) {
  let requestId = "";
  try {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    requestId = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const entry = {
      resolve,
      timer: null,
      tabId: details.tabId,
      frameId: details.frameId,
    };
    entry.timer = setTimeout(() => {
      if (pendingTrackListFetches.delete(requestId)) resolve(null);
    }, TRACK_LIST_FETCH_TIMEOUT_MS);
    pendingTrackListFetches.set(requestId, entry);
    const fail = () => {
      if (pendingTrackListFetches.delete(requestId)) {
        clearTimeout(entry.timer);
        resolve(null);
      }
    };
    try {
      const sent = chrome.tabs.sendMessage(
        details.tabId,
        {
          type: "grab-fetch-track-list",
          requestId,
          url: details.url,
          frameId: details.frameId,
        },
        { frameId: details.frameId },
      );
      if (sent && typeof sent.catch === "function") sent.catch(fail);
    } catch {
      fail();
    }
  });
}

/// Per-tab generation for track-list fetches: bumped whenever a tab's UI
/// state is cleared (navigation, tab close, detection off) so a re-fetch
/// that was in flight across the clear fails its post-fetch recheck
/// instead of resurrecting cleared finds. A global epoch covers the
/// clear-all path, whose tabs may have no generation entry yet.
const MAX_TRACK_LIST_TAB_GENERATIONS = 512;
const trackListTabGenerations = new Map();
let trackListEpoch = 0;

function trackListGeneration(tabId) {
  return trackListTabGenerations.get(tabId) || 0;
}

/// Drop queued/attempted track-list state for one tab.
function purgeTabTrackListState(tabId) {
  const prefix = `${tabId}\n`;
  for (const key of [...trackListAttempts]) {
    if (key.startsWith(prefix)) trackListAttempts.delete(key);
  }
  for (const key of [...pendingTrackLists.keys()]) {
    if (key.startsWith(prefix)) pendingTrackLists.delete(key);
  }
}

/// Invalidate a tab's queued track-lists and any in-flight re-fetch.
function bumpTrackListGeneration(tabId) {
  if (
    !trackListTabGenerations.has(tabId) &&
    trackListTabGenerations.size >= MAX_TRACK_LIST_TAB_GENERATIONS
  ) {
    // Bound the map without ever reviving an evicted tab's snapshot: an
    // epoch bump invalidates every in-flight/queued snapshot taken so far,
    // exactly like the detection-off clear, so no evicted entry can compare
    // equal to a stale snapshot again.
    trackListTabGenerations.clear();
    trackListEpoch += 1;
  }
  trackListTabGenerations.set(tabId, trackListGeneration(tabId) + 1);
  purgeTabTrackListState(tabId);
}

/// Detection turned off globally: drop every tab's queued track-lists
/// and invalidate in-flight re-fetches.
function purgeAllTrackListState() {
  trackListEpoch += 1;
  trackListAttempts.clear();
  pendingTrackLists.clear();
}

/// Track-list bodies are fetched in the page context (see
/// fetchTrackListViaPage), which enforces the same byte budget while
/// streaming; the worker re-checks the returned text length below.

/// Players often fetch a small track-list JSON (captions configured
/// out-of-band, e.g. a `sub.info` tracks payload) and only fetch the VTT
/// itself when captions are toggled on. Parse such a response once
/// (bounded size/time, attempted URLs cached, no cookies or redirects)
/// and record its caption tracks for the requesting frame.
async function noteSniffedTrackListCaptions(details, contentType) {
  // Snapshot at entry: a navigation/clear during the restore await below
  // bumps these, and queueing or fetching afterwards would resurrect the
  // previous page's config into the new page's finds.
  const tabGeneration = trackListGeneration(details.tabId);
  const globalEpoch = trackListEpoch;
  const ct = String(contentType || "").toLowerCase();
  let path = "";
  try {
    path = new URL(details.url).pathname.toLowerCase();
  } catch {
    return;
  }
  if (!ct.includes("json") && !path.endsWith(".json")) return;
  // Never request private/loopback/credentialed URLs: reuse the HLS
  // inspection guard as a prefilter (public hosts only here, since a
  // track config has no same-host private requester to vouch for it).
  // The fetch itself runs in the page context (fetchTrackListViaPage):
  // a rebinding hostname gains no worker-privileged request, because
  // the page could fetch this URL itself under its own CORS rules.
  if (!isHlsPlaylistFetchAllowed(details.url)) return;
  const declared = Number(sniffedHeader(details.responseHeaders, "content-length"));
  if (Number.isFinite(declared) && declared > MAX_TRACK_LIST_BYTES) return;
  // Only re-fetch configs in tabs with detected video: without that gate
  // every public JSON response in every tab costs a worker re-request.
  // Restore first so a post-restart config still sees the tab's evidence;
  // a config that arrives before any video does not burn its attempt
  // slot, so its later re-issue (after a manifest sniff) can still parse.
  await restoreVideoFinds(details.tabId);
  if (
    trackListGeneration(details.tabId) !== tabGeneration ||
    trackListEpoch !== globalEpoch
  ) return;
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
    // Per-tab cap first: a flooding tab evicts only its own oldest entry,
    // never another tab's queued configs. The global cap is the backstop.
    const tabPrefix = `${details.tabId}\n`;
    let sameTabPending = 0;
    let oldestSameTabKey = null;
    for (const key of pendingTrackLists.keys()) {
      if (!key.startsWith(tabPrefix)) continue;
      sameTabPending += 1;
      if (oldestSameTabKey === null) oldestSameTabKey = key;
    }
    if (sameTabPending >= MAX_PENDING_TRACK_LISTS_PER_TAB && oldestSameTabKey !== null) {
      pendingTrackLists.delete(oldestSameTabKey);
    } else if (pendingTrackLists.size >= MAX_PENDING_TRACK_LISTS) {
      pendingTrackLists.delete(pendingTrackLists.keys().next().value);
    }
    pendingTrackLists.set(pendingKey, {
      tabId: details.tabId,
      frameId: details.frameId,
      url: details.url,
      timeStamp: details.timeStamp,
      generation: tabGeneration,
      epoch: globalEpoch,
      // Preserve headers so the drain re-run keeps the Content-Length
      // pre-check instead of relying only on the streaming cap.
      responseHeaders: details.responseHeaders || [],
    });
    return;
  }
  const key = `${details.tabId}\n${details.frameId}\n${details.url}`;
  if (trackListAttempts.has(key)) return;
  // Per-tab quota first: one tab's endless configs must not consume the
  // global budget other tabs need. Fail closed at either cap: evicting
  // would forget attempted URLs and force unbounded re-fetches.
  const tabPrefix = `${details.tabId}\n`;
  let sameTabAttempts = 0;
  for (const attempted of trackListAttempts) {
    if (attempted.startsWith(tabPrefix)) sameTabAttempts += 1;
  }
  if (sameTabAttempts >= MAX_TRACK_LIST_ATTEMPTS_PER_TAB) return;
  if (trackListAttempts.size >= MAX_TRACK_LIST_ATTEMPTS) return;
  trackListAttempts.add(key);
  const generation = tabGeneration;
  const epoch = globalEpoch;
  const text = await fetchTrackListViaPage(details);
  if (typeof text !== "string") return;
  // Code units are a cheap lower bound on UTF-8 bytes: reject oversized
  // bodies before TextEncoder allocates the full encoded copy.
  if (text.length > MAX_TRACK_LIST_BYTES) return;
  if (new TextEncoder().encode(text).byteLength > MAX_TRACK_LIST_BYTES) return;
  // The tab may have navigated/closed or detection been turned off while
  // the re-fetch was in flight: recording now would resurrect cleared
  // finds (noteCaption recreates them) under the new page or opt-out.
  if (
    trackListEpoch !== epoch ||
    trackListGeneration(details.tabId) !== generation ||
    !videoUi.detectVideosOn
  ) return;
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
    // Queued before a navigation/clear: dropping it is the whole point of
    // stamping entries at queue time.
    if (
      pending.generation !== trackListGeneration(tabId) ||
      pending.epoch !== trackListEpoch
    ) continue;
    void noteSniffedTrackListCaptions(
      {
        tabId: pending.tabId,
        frameId: pending.frameId,
        url: pending.url,
        timeStamp: pending.timeStamp,
        responseHeaders: pending.responseHeaders || [],
      },
      "application/json",
    );
  }
}

