// Grab browser extension (MV3) — background entry point.
//
// The worker's code is split by job:
//   - handoff.js: pairing, cookies, HTTP/grab:// handoff, explicit sends.
//   - intercept.js: automatic download interception.
//   - video-state.js: per-tab video detections and their session persistence.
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
// Accepted risk (Firefox): without setAccessLevel, a content script running on
// a granted page (video detection) can read storage.local, including the
// pairing secret that authorizes cookie-bearing handoffs. Moving the secret to
// extension-origin storage written by the worker/options page would close
// this; until then Firefox relies on the content script's isolated world.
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
// startTime of the very download that woke it.
chrome.runtime.onStartup.addListener(() => {
  try {
    const saved = chrome.storage.session.set({ browserStartTime: Date.now() });
    ignoreRejection(saved);
  } catch {
    // Session storage may be full; interception still fails safe without this marker.
  }
  syncVideoScript();
});

getSettings()
  .then((s) => {
    videoUi.detectVideosOn = s.detectVideos !== false;
  })
  .catch((error) => {
    console.error("Grab: could not load settings at startup", error);
  });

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
      () => sendResponse({ ok: true }),
      () => sendResponse({ ok: false }),
    );
    return true; // Keep the channel open for the async answer.
  }
  if (msg && msg.type === "grab-video-list") {
    if (!isExtensionPageSender(sender)) return false;
    // The popup asks on every open; the worker may have just woken up, so the
    // list is resolved from restored per-tab state each time.
    detectedVideosForActiveTab().then(
      (videos) => sendResponse({ videos }),
      () => sendResponse({ videos: [] }),
    );
    return true; // Keep the channel open for the async answer.
  }
  if (msg && msg.type === "grab-send-video") {
    if (!isExtensionPageSender(sender)) return false;
    sendDetectedVideo(msg.url).then(
      (result) => sendResponse(result),
      () => sendResponse({ ok: false }),
    );
    return true; // Keep the channel open for the async answer.
  }
  return onVideoReport(msg, sender);
});

if (typeof module !== "undefined" && module.exports) {
  const testHooks = {
    toGrabUrl,
    parseHttpUrl,
    tabScope,
    isSkipped,
    normalizeVideoLifecycle,
    minSizeBytes,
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
    detectedVideoEntries,
    detectedVideosForActiveTab,
    sendDetectedVideo,
    withWorkerKeepAlive,
    KEEPALIVE_INTERVAL_MS,
    registerSniffer,
    syncVideoScript,
    hasVideoAccess,
    hasCookiePermission,
    cookiePermissionAllowsRead,
    VIDEO_SCRIPT_ID,
    warnedTabsReady,
    mergeVideoFinds,
    findVideoForSource,
    resolvedBlobVideoUrlForFrame,
    resolvedVideoCandidates,
    resolvedVideoUrlsForFrame,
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
    resolvedVideoUrls,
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
    inspectHlsPlaylistWithGrab,
    isHlsPlaylistFetchAllowed,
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
