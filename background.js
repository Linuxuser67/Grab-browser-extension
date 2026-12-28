// Grab browser extension (MV3) — background entry point.
//
// The worker's code is split by job:
//   - handoff.js: pairing, cookies, HTTP/grab:// handoff, explicit sends.
//   - intercept.js: automatic download interception.
//   - video-state.js: per-tab video detections and their session persistence.
//   - captions.js: caption track detection and track-list parsing.
//   - video-menu.js: video detection and the right-click menu.
// This file wires worker startup and runtime message dispatch.
//
// Three jobs:
//   1. Automatic interception: browser downloads are cancelled and POSTed to
//      the Grab desktop app's local HTTP endpoint.
//   2. Explicit sends: context menu and keyboard shortcut send the current
//      tab or a link/media URL to Grab through the grab: URI scheme
//      (registered by the app's .desktop entry as x-scheme-handler/grab).
//      The toolbar button opens the options page instead.
//   3. Video detection: <video> elements reported by the content script plus
//      stream manifests sniffed via webRequest are offered in the right-click
//      menu as "Download video with Grab", FDM-style.
//
// All listeners are registered synchronously at the top level: the worker is
// ephemeral and Chrome only wakes it for events it registered for on startup.

// Keep the Chromium and Firefox background load order in one source of truth.
// gen-firefox-manifest.py reads this array when it writes manifest.firefox.json.
const BACKGROUND_SCRIPTS = Object.freeze([
  "shared.js",
  "handoff.js",
  "intercept.js",
  "video-state.js",
  "hls.js",
  "captions.js",
  "video-menu.js",
  "video-scripts.js",
]);

// Firefox lists these scripts in manifest.firefox.json. Chrome's MV3 service
// worker imports the same files here; importScripts exists only in workers.
if (
  typeof SHARED_DEFAULTS === "undefined" &&
  typeof importScripts === "function"
) {
  importScripts(...BACKGROUND_SCRIPTS);
}

// Content scripts only use runtime messaging. Disable their direct storage
// access so they cannot read preferences or the machine-local pairing secret.
// Chrome supports local/sync restrictions from 140; Firefox does not expose it.
//
// Accepted risk (Chrome <140 and Firefox): without setAccessLevel, a content
// script running on a granted page (video detection) can read storage.local,
// including the pairing secret that authorizes cookie-bearing handoffs.
// Chrome below 140 is in scope because manifest.json keeps
// minimum_chrome_version at 102: raising it to 140 would drop every older
// Chrome install for a restriction that only matters when page access has
// been granted. The accepted exposure is therefore: any script already
// running in a granted page's isolated world (the extension's own detectors,
// not page JavaScript itself) can read the secret on those browsers. Moving
// the secret to extension-origin storage written by the worker/options page
// would close this; until then those browsers rely on the content script's
// isolated world, and pairing remains a per-machine convenience secret
// rather than a credential safe to share with page code.
function restrictContentScriptStorage(area) {
  if (!area || typeof area.setAccessLevel !== "function") return;
  try {
    const result = area.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    ignoreRejection(result);
  } catch {
    // Older browsers may not implement access-level restrictions.
  }
}

restrictContentScriptStorage(chrome.storage.local);
restrictContentScriptStorage(chrome.storage.sync);


// Browser startup time (Varia pattern): chrome.downloads.onCreated can re-fire
// on startup for downloads from a previous session. Anything with a startTime
// older than this is ignored so a cancelled download doesn't re-prompt on
// every browser launch. Kept in session storage, not a variable: the worker
// restarts whenever it idles, and a per-worker timestamp would postdate the
// startTime of the very download that woke it. Install/update writes it too:
// a worker that never saw onStartup must not treat an old download as new.
function markBrowserStartTime() {
  try {
    const saved = chrome.storage.session.set({ browserStartTime: Date.now() });
    ignoreRejection(saved);
  } catch {
    // Session storage may be full; interception still fails safe without this marker.
  }
}

chrome.runtime.onStartup.addListener(() => {
  markBrowserStartTime();
  syncVideoScript();
});

chrome.runtime.onInstalled.addListener(markBrowserStartTime);

/// Fail-closed startup gate: detection stays off until the stored setting
/// loads, and a loaded false clears anything recorded in the load window.
/// Creators await this promise before trusting videoUi.detectVideosOn.
const videoSettingsReady = getSettings()
  .then(async (s) => {
    // Detection needs the stored setting AND webRequest/page access: a
    // revoked webRequest grant must not be resurrected from sync storage
    // alone after a worker restart. Scripting only gates content-script
    // registration (syncVideoScriptNow), never webRequest sniffing.
    videoUi.detectVideosOn =
      s.detectVideos !== false && (await hasVideoAccess());
    videoUi.showContextMenu = s.showContextMenu !== false;
    if (!videoUi.detectVideosOn) clearAllVideoUi();
  })
  .catch((error) => {
    videoUi.detectVideosOn = false;
    console.error("Grab: could not load settings at startup", error);
  });


const MAX_PAGE_SCAN_RESULTS = 32;
const PAGE_SCAN_STORAGE_PREFIX = "pageScanFinds:";

/// Execute in the default isolated world. This function is self-contained so
/// chrome.scripting can serialize it for each frame without adding page hooks.
function grabPageScan() {
  const expression = /["'\x60]([^"'\x60\s<>]+?\.(?:m3u8|mpd)(?:\?[^"'\x60\s<>]*)?)["'\x60]/gi;
  const found = new Set();
  let budget = 2 * 1024 * 1024;

  const add = (value) => {
    if (found.size >= 32 || typeof value !== "string" || !value) return;
    // A bare filename can be a namespace/version token rather than a path.
    if (!value.includes("/") && !/^[\w-]+\.(?:m3u8|mpd)(?:\?|$)/i.test(value)) return;
    try {
      const url = new URL(value.replace(/\\\//g, "/"), location.href);
      if (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        url.href.length <= 2048 &&
        /\.(?:m3u8|mpd)$/i.test(url.pathname)
      ) found.add(url.href);
    } catch {
      // Invalid page-provided values are ignored.
    }
  };

  try {
    for (const entry of performance.getEntriesByType("resource")) {
      add(entry && entry.name);
      if (found.size >= 32) break;
    }
  } catch {
    // Resource Timing may be unavailable in restricted documents.
  }

  try {
    for (const script of document.querySelectorAll("script:not([src])")) {
      if (found.size >= 32) break;
      const text = script && script.textContent;
      if (typeof text !== "string" || text.length > budget) continue;
      budget -= text.length;
      for (const match of text.matchAll(expression)) {
        add(match[1]);
        if (found.size >= 32) break;
      }
    }
  } catch {
    // A document may restrict script enumeration; retain Resource Timing hits.
  }

  return { pageUrl: location.href, urls: [...found].slice(0, 32) };
}

/// Revalidate page-referenced URLs in the worker. References never enter the
/// verified stream state and must not become manifest-body detections.
function normalizePageScanUrl(value, baseUrl) {
  if (typeof value !== "string" || !value || value.length > 2048) return null;
  try {
    const url = new URL(value.replace(/\\\//g, "/"), baseUrl);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.href.length > 2048 ||
      !/\.(?:m3u8|mpd)$/i.test(url.pathname) ||
      isPrivateNetworkHost(url.hostname)
    ) return null;
    return url.href;
  } catch {
    return null;
  }
}

function pageScanStorageKey(tabId) {
  return PAGE_SCAN_STORAGE_PREFIX + tabId;
}

async function currentPageScanTab(tabId) {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !parseHttpUrl(tab.url)) return null;
    return tab;
  } catch {
    return null;
  }
}

async function pageScanListForTab(tabId, expectedTabUrl) {
  const tab = await currentPageScanTab(tabId);
  if (!tab || (typeof expectedTabUrl === "string" && tab.url !== expectedTabUrl)) {
    return { ok: false, reason: "tab-changed", results: [] };
  }
  const key = pageScanStorageKey(tabId);
  try {
    const saved = await chrome.storage.session.get(key);
    const record = saved && saved[key];
    if (!record || record.tabUrl !== tab.url || !Array.isArray(record.results)) {
      await chrome.storage.session.remove(key);
      return { ok: true, results: [] };
    }
    return { ok: true, results: record.results.slice(0, MAX_PAGE_SCAN_RESULTS) };
  } catch {
    return { ok: false, reason: "storage-unavailable", results: [] };
  }
}

async function scanPageForStreams(tabId, expectedTabUrl) {
  const tab = await currentPageScanTab(tabId);
  if (!tab || (typeof expectedTabUrl === "string" && tab.url !== expectedTabUrl)) {
    return { ok: false, reason: "tab-changed", results: [] };
  }
  const pageUrl = parseHttpUrl(tab.url);
  const permission = {
    permissions: ["scripting"],
    origins: [pageUrl.origin + "/*"],
  };
  try {
    if (
      !chrome.scripting ||
      typeof chrome.scripting.executeScript !== "function" ||
      !chrome.permissions ||
      !(await chrome.permissions.contains(permission))
    ) return { ok: false, reason: "permission-required", results: [] };
  } catch {
    return { ok: false, reason: "permission-required", results: [] };
  }

  const generation = trackListGeneration(tabId);
  const storageKey = pageScanStorageKey(tabId);
  try {
    await chrome.storage.session.remove(storageKey);
    let frames;
    try {
      frames = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: grabPageScan,
      });
    } catch {
      // activeTab grants the top-level origin, not every cross-origin iframe.
      // Keep the one-shot scan useful without broadening host permissions.
      frames = await chrome.scripting.executeScript({
        target: { tabId },
        func: grabPageScan,
      });
    }
    const latestTab = await currentPageScanTab(tabId);
    if (
      !latestTab ||
      latestTab.url !== tab.url ||
      trackListGeneration(tabId) !== generation
    ) return { ok: false, reason: "tab-changed", results: [] };

    const menuSnapshot = await chrome.storage.session.get(["menuTabId", "menuUrls"]);
    const excluded = new Set();
    if (menuSnapshot && menuSnapshot.menuTabId === tabId && Array.isArray(menuSnapshot.menuUrls)) {
      for (const url of menuSnapshot.menuUrls) excluded.add(url);
    }
    if (typeof videoUi !== "undefined" && videoUi.menuTabId === tabId) {
      for (const url of videoUi.menuUrls || []) excluded.add(url);
    }

    const results = [];
    const seen = new Set(excluded);
    for (const frame of Array.isArray(frames) ? frames : []) {
      if (results.length >= MAX_PAGE_SCAN_RESULTS) break;
      const data = frame && frame.result;
      if (!data || !Array.isArray(data.urls)) continue;
      const framePage = parseHttpUrl(data.pageUrl);
      if (!framePage || framePage.href.length > 2048) continue;
      const frameId = Number.isSafeInteger(frame.frameId) && frame.frameId >= 0
        ? frame.frameId
        : 0;
      for (const candidate of data.urls.slice(0, MAX_PAGE_SCAN_RESULTS)) {
        const url = normalizePageScanUrl(candidate, framePage.href);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        results.push({ url, pageUrl: framePage.href, frameId });
        if (results.length >= MAX_PAGE_SCAN_RESULTS) break;
      }
    }

    const finalTab = await currentPageScanTab(tabId);
    if (
      !finalTab ||
      finalTab.url !== tab.url ||
      trackListGeneration(tabId) !== generation
    ) return { ok: false, reason: "tab-changed", results: [] };
    await chrome.storage.session.set({
      [storageKey]: { tabUrl: tab.url, results },
    });
    return { ok: true, results };
  } catch {
    await chrome.storage.session.remove(storageKey).catch(() => {});
    return { ok: false, reason: "scan-failed", results: [] };
  }
}

async function sendPageScanCandidate(tabId, expectedTabUrl, index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_PAGE_SCAN_RESULTS) {
    return { ok: false, reason: "invalid-index" };
  }
  const tab = await currentPageScanTab(tabId);
  if (!tab || (typeof expectedTabUrl === "string" && tab.url !== expectedTabUrl)) {
    return { ok: false, reason: "tab-changed" };
  }
  const listed = await pageScanListForTab(tabId, tab.url);
  if (!listed.ok || !listed.results[index]) return { ok: false, reason: "not-found" };
  const item = listed.results[index];
  const url = normalizePageScanUrl(item.url, item.pageUrl);
  const referer = parseHttpUrl(item.pageUrl);
  if (!url || !referer) return { ok: false, reason: "invalid-reference" };
  try {
    await explicitSend(url, {
      tabId,
      incognito: tab.incognito === true,
      cookieStoreId: tab.cookieStoreId,
      referer: referer.href,
    });
    return { ok: true };
  } catch {
    return { ok: false, reason: "send-failed" };
  }
}

function dispatchPageScanMessage(action, sendResponse) {
  action.then(
    (result) => sendResponse(result),
    () => sendResponse({ ok: false, reason: "request-failed", results: [] }),
  );
  return true;
}

// Options and the popup run at the extension origin; content scripts share the
// extension ID but their sender URL belongs to the web page.
function isExtensionPageSender(sender) {
  const extensionRoot = chrome.runtime.getURL("");
  return typeof sender.url === "string" &&
    typeof extensionRoot === "string" &&
    sender.url.startsWith(extensionRoot);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Options may be open in a tab. Authorize extension pages by URL; content
  // scripts have sender.tab too, but their sender URL belongs to the web page.
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (msg && msg.type === "grab-status") {
    if (!isExtensionPageSender(sender)) return false;
    grabStatus({ force: msg.force === true }).then(sendResponse);
    return true; // Keep the channel open for the async answer.
  }
  if (msg && msg.type === "grab-sync-video-script") {
    if (!isExtensionPageSender(sender)) return false;
    // The caller drops the scripting permission only after this resolves, so
    // persisted dynamic content scripts are unregistered first.
    syncVideoScript().then(
      (settled) => sendResponse({ ok: settled === true }),
      () => sendResponse({ ok: false }),
    );
    return true; // Keep the channel open for the async answer.
  }
  if (
    msg &&
    (msg.type === "grab-page-scan" ||
      msg.type === "grab-page-scan-list" ||
      msg.type === "grab-page-scan-send")
  ) {
    if (!isExtensionPageSender(sender)) return false;
    if (msg.type === "grab-page-scan") {
      return dispatchPageScanMessage(
        scanPageForStreams(msg.tabId, msg.tabUrl),
        sendResponse,
      );
    }
    if (msg.type === "grab-page-scan-list") {
      return dispatchPageScanMessage(
        pageScanListForTab(msg.tabId, msg.tabUrl),
        sendResponse,
      );
    }
    return dispatchPageScanMessage(
      sendPageScanCandidate(msg.tabId, msg.tabUrl, msg.index),
      sendResponse,
    );
  }
  if (msg && msg.type === "grab-track-list-result") {
    resolveTrackListFetch(
      msg.requestId,
      typeof msg.text === "string" ? msg.text : null,
      sender,
    );
    return false;
  }
  return onVideoReport(msg, sender);
});

if (typeof module !== "undefined" && module.exports) {
  const testHooks = {
    toGrabUrl,
    parseHttpUrl,
    tabScope,
    grabPageScan,
    normalizePageScanUrl,
    scanPageForStreams,
    pageScanListForTab,
    sendPageScanCandidate,
    isSkipped,
    normalizeVideoLifecycle,
    minSizeBytes,
    interceptDownload,
    decidePendingAction,
    decidePending,
    parkForSize,
    dropPending,
    isPending,
    classifyStream,
    manifestProtocolHint,
    manifestHintForHandoff,
    observeAdaptiveQueryVariants,
    captionLanguageFor,
    noteCaption,
    captionCandidatesForFrame,
    captionCandidatesForStream,
    nearestCaptionAnchor,
    normalizeCaptionCandidates,
    normalizeManifestHint,
    allowManifestBodyCandidate,
    MAX_MANIFEST_CANDIDATE_RATE_LIMIT_TABS,
    MANIFEST_CANDIDATE_TAB_BURST,
    MANIFEST_CANDIDATE_FRAME_BURST,
    MAX_CAPTIONS_PER_FRAME,
    MAX_CAPTIONS_PER_TAB,
    videoName,
    menuRowTitle,
    withWorkerKeepAlive,
    KEEPALIVE_INTERVAL_MS,
    registerSniffer,
    syncVideoScript,
    matchOriginAsFallbackSupported,
    hasVideoAccess,
    hasCookiePermission,
    cookiePermissionAllowsRead,
    VIDEO_SCRIPT_ID,
    warnedTabsReady,
    mergeVideoFinds,
    resolvedBlobVideoUrlForFrame,
    resolvedVideoCandidates,
    menuVideoCandidatesForFrame,
    attributedManifestUrlsForVideo,
    preservedSniffsForOtherPlayers,
    wholeVideoMediaSize,
    wholeMediaUrlsForFrame,
    isSegmentLikeVideoUrl,
    isByteRangeSliceUrl,
    isHlsRenditionPlaylistPath,
    nestedHlsPlaylistChildKeys,
    MIN_WHOLE_VIDEO_MEDIA_BYTES,
    VIDEO_MANIFEST_ATTRIBUTION_WINDOW_MS,
    preferMasterPlaylists,
    hlsChildPlaylistKeys,
    snapshotVideoFinds,
    FRAME_MAP_KEYS,
    cookieRetentionPriority,
    limitHandoffCookies,
    fitHandoffBody,
    MAX_GRAB_URL_BYTES,
    MAX_HANDOFF_BODY_BYTES,
    MAX_VIDEO_ITEMS,
    MAX_VIDEO_FRAMES,
    MAX_VIDEO_TITLE_LENGTH,
    MAX_VIDEO_STATE_SNAPSHOT_BYTES,
    MAX_PERSISTED_VIDEO_STATE_BYTES,
    manifestMenuRows,
    directMenuRow,
    videoUrlIdentityKey,
    removeFrameSniffsAtOrBefore,
    hasManifestSniffedAfter,
    pruneTrackedFrames,
    evictOldestFrame,
    manifestKind,
    buildVideoEntry,
    uniqueLabels,
    removeAllContextMenus,
    removeContextMenu,
    pendingKey,
    _setSleep,
    postToGrab,
    normalizeReferer,
    // Test hooks: classify and clear a global warning as its cause resolves.
    flagTab,
    clearGlobalWarning,
    isTabWarned,
    clearUnwarnedVideoMenuBadge,
    createHlsInspectionInspectorForBatch,
    inspectHlsPlaylistWithGrab,
    isHlsPlaylistFetchAllowed,
    isLoopbackOrLinkLocalHost,
    hlsMaxVariantHeight,
    fetchHlsPlaylistText,
    _hlsPlaylistTextCacheStats: () => ({
      entries: hlsPlaylistTextCache.size,
      bytes: cachedPlaylistBytes,
    }),
    _setManifestHeightInspector: (fn) => { manifestHeightInspector = fn; },
    // Test hooks: verify the public-inspection token bucket and bounded queue.
    _takeHlsInspectionToken: takeHlsInspectionToken,
    _withHlsInspectionSlot: withHlsInspectionSlot,
    HLS_INSPECTION_QUEUE_LIMIT,
    // Test hook: the raw playlist inspection result (is_master, child_keys).
    inspectHlsPlaylist,
    normalizeVideoReport,
    hlsChildKeysAreValid,
    HLS_INSPECTION_HANDSHAKE_MAX_AGE_MS,
    HLS_PLAYLIST_TEXT_CACHE_TTL_MS,
    HLS_PUBLIC_INSPECTION_CACHE_TTL_MS,
    HLS_PUBLIC_INSPECTION_CACHE_MAX_ENTRIES,
    resolveStoreId,
    requestRescan,
    postToGrabWithRetry,
    explicitSend,
    wakeGrabAndWait,
    _setWakeTimeout,
    probeGrab,
    verifyGrab,
    grabStatus,
    SIZE_WAIT_MS,
    GRAB_SCHEME,
    // Test hook: inspect per-tab detections.
    _videoFinds: videoFinds,
    // Test hooks: bounded per-tab track-list generation state.
    _trackListTabGenerationCount: () => trackListTabGenerations.size,
    _trackListSnapshot: (tabId) => ({
      generation: trackListGeneration(tabId),
      epoch: trackListEpoch,
    }),
    _frameActivityForFinds: (finds) => frameActivityByFinds.get(finds) || null,
    _setVideoMenuContext: (tabId) => {
      videoUi.activeTabId = tabId;
      videoUi.detectVideosOn = true;
    },
    _warnedTabs: warnedTabs,
    // Test hook: run and await one video-menu refresh.
    _doRefreshVideoMenu: doRefreshVideoMenu,
    _restoreVideoFinds: restoreVideoFinds,
    _persistVideoFinds: async (tabId) => {
      persistVideoFinds(tabId);
      await flushVideoFindsPersistence(tabId);
    },
    _flushVideoFindsPersistence: flushVideoFindsPersistence,
    VIDEO_STATE_PERSIST_DEBOUNCE_MS,
  };
  module.exports = { _test: testHooks };
}
