// Grab browser extension: optional dynamic video-detector registration.
// Loaded after video-menu.js, which owns registerSniffer(), videoUi and menu state.
// Keep this separate from menu construction so registration policy can be audited
// independently from player discovery and menu rendering.

const VIDEO_SCRIPT_ID = "grab-video-detector";

/// Chrome added this registration option in 119 and Firefox in 128.
/// Keep older supported Chrome versions working by omitting the unknown field.
function matchOriginAsFallbackSupported(userAgent = globalThis.navigator?.userAgent || "") {
  if (typeof userAgent !== "string") return false;
  const firefox = /Firefox\/(\d+)/.exec(userAgent);
  if (firefox) return Number(firefox[1]) >= 128;
  const chromium = /(?:Chrome|Chromium|Edg|EdgA|EdgiOS|OPR)\/(\d+)/.exec(userAgent);
  return Boolean(chromium && Number(chromium[1]) >= 119);
}

const VIDEO_SCRIPT_MATCH_ORIGIN_FALLBACK = matchOriginAsFallbackSupported()
  ? { matchOriginAsFallback: true }
  : {};
const VIDEO_SNIFFER_BRIDGE_SCRIPT_ID = "grab-video-sniffer-bridge";
const VIDEO_PAGE_SNIFFER_SCRIPT_ID = "grab-video-page-sniffer";
const VIDEO_SCRIPT_DEFINITION = Object.freeze({
  id: VIDEO_SCRIPT_ID,
  matches: SHARED_PAGE_ORIGINS,
  js: Object.freeze(["content.js"]),
  allFrames: true,
  runAt: "document_idle",
  persistAcrossSessions: true,
  ...VIDEO_SCRIPT_MATCH_ORIGIN_FALLBACK,
});
const VIDEO_SNIFFER_BRIDGE_SCRIPT_DEFINITION = Object.freeze({
  id: VIDEO_SNIFFER_BRIDGE_SCRIPT_ID,
  matches: SHARED_PAGE_ORIGINS,
  js: Object.freeze(["video-sniffer-bridge.js"]),
  allFrames: true,
  runAt: "document_start",
  persistAcrossSessions: true,
  ...VIDEO_SCRIPT_MATCH_ORIGIN_FALLBACK,
});
const VIDEO_PAGE_SNIFFER_SCRIPT_DEFINITION = Object.freeze({
  id: VIDEO_PAGE_SNIFFER_SCRIPT_ID,
  matches: SHARED_PAGE_ORIGINS,
  js: Object.freeze(["video-page-sniffer.js"]),
  allFrames: true,
  runAt: "document_start",
  persistAcrossSessions: true,
  world: "MAIN",
  ...VIDEO_SCRIPT_MATCH_ORIGIN_FALLBACK,
});
// The bridge handshake is only safe while the MAIN-world observer is
// installed to suppress it from page listeners, so it registers last.
const VIDEO_SCRIPT_DEFINITIONS = Object.freeze([
  VIDEO_PAGE_SNIFFER_SCRIPT_DEFINITION,
  VIDEO_SNIFFER_BRIDGE_SCRIPT_DEFINITION,
  VIDEO_SCRIPT_DEFINITION,
]);
const VIDEO_SCRIPT_IDS = Object.freeze(VIDEO_SCRIPT_DEFINITIONS.map((script) => script.id));
let videoScriptSync = Promise.resolve();

// Prevent repeated syncs from restarting page hooks. Failed sends are forgotten
// and retried on the next sync; old/closed tab IDs are pruned from the map.
const MAX_VIDEO_SNIFFER_NOTIFICATION_TABS = 512;
const videoSnifferNotifiedByTab = new Map();

function videoScriptDefinitionMatches(script, definition = VIDEO_SCRIPT_DEFINITION) {
  return Boolean(
    script &&
    definition &&
    script.id === definition.id &&
    Array.isArray(script.matches) &&
    script.matches.length === definition.matches.length &&
    definition.matches.every((match) => script.matches.includes(match)) &&
    Array.isArray(script.js) &&
    script.js.length === definition.js.length &&
    definition.js.every((file, index) => script.js[index] === file) &&
    script.allFrames === definition.allFrames &&
    (script.runAt ?? "document_idle") === definition.runAt &&
    (script.persistAcrossSessions ?? true) === definition.persistAcrossSessions &&
    (script.world ?? "ISOLATED") === (definition.world ?? "ISOLATED") &&
    (!script.excludeMatches || script.excludeMatches.length === 0) &&
    (script.matchOriginAsFallback === true) === (definition.matchOriginAsFallback === true) &&
    (!script.css || script.css.length === 0)
  );
}

function warnVideoScriptSync(action, scriptId, error) {
  try {
    console.warn(`Grab could not ${action} optional video script ${scriptId}`, error);
  } catch {
    // Logging must not interfere with the remaining detector registrations.
  }
}

function notifyVideoSniffersInOpenTabs(enabled) {
  if (!chrome.tabs || typeof chrome.tabs.query !== "function" ||
      typeof chrome.tabs.sendMessage !== "function") return;
  const type = enabled ? "grab-enable-video-sniffer" : "grab-disable-video-sniffer";
  try {
    const result = chrome.tabs.query({}, (tabs) => {
      const openTabIds = new Set();
      for (const tab of tabs || []) {
        if (tab && Number.isInteger(tab.id) && tab.id >= 0) openTabIds.add(tab.id);
      }
      for (const tabId of videoSnifferNotifiedByTab.keys()) {
        if (!openTabIds.has(tabId)) videoSnifferNotifiedByTab.delete(tabId);
      }

      for (const tabId of openTabIds) {
        if (videoSnifferNotifiedByTab.get(tabId) === enabled) continue;
        if (!videoSnifferNotifiedByTab.has(tabId) &&
            videoSnifferNotifiedByTab.size >= MAX_VIDEO_SNIFFER_NOTIFICATION_TABS) {
          videoSnifferNotifiedByTab.delete(videoSnifferNotifiedByTab.keys().next().value);
        }
        try {
          const sent = chrome.tabs.sendMessage(tabId, { type });
          videoSnifferNotifiedByTab.set(tabId, enabled);
          if (sent && typeof sent.catch === "function") {
            sent.catch(() => {
              if (videoSnifferNotifiedByTab.get(tabId) === enabled) {
                videoSnifferNotifiedByTab.delete(tabId);
              }
            });
          }
        } catch {
          videoSnifferNotifiedByTab.delete(tabId);
        }
      }
    });
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // Notification is best-effort while tabs or permissions are changing.
  }
}

function cloneVideoScriptDefinition(definition) {
  return { ...definition, matches: [...definition.matches], js: [...definition.js] };
}

/// Sync registrations toward the wanted state. Resolves true only when
/// every needed register/unregister succeeded, so callers that are about
/// to drop the scripting permission know cleanup actually settled.
async function syncVideoScriptNow() {
  const settings = await getSettings();
  const wanted =
    settings.detectVideos !== false &&
    (await hasVideoAccess()) &&
    (await hasVideoScripting());
  const scripting = chrome.scripting;
  if (!scripting ||
      typeof scripting.getRegisteredContentScripts !== "function" ||
      typeof scripting.registerContentScripts !== "function" ||
      typeof scripting.unregisterContentScripts !== "function") {
    // Nothing could be attempted, but already-injected copies in open
    // tabs must still learn the wanted state.
    notifyVideoSniffersInOpenTabs(wanted);
    return false;
  }

  let found;
  try {
    found = await scripting.getRegisteredContentScripts({ ids: [...VIDEO_SCRIPT_IDS] });
  } catch (error) {
    warnVideoScriptSync("inspect", "all", error);
    // Registration state is unknown, but injected copies in open tabs
    // must still be told the wanted state (e.g. after revocation).
    notifyVideoSniffersInOpenTabs(wanted);
    return false;
  }
  if (!Array.isArray(found)) {
    notifyVideoSniffersInOpenTabs(wanted);
    return false;
  }
  let failed = false;

  const registeredById = new Map(found.map((script) => [script.id, script]));
  let mainObserverReady = false;
  let bridgeUnregisterFailed = false;
  // Registration keeps the bridge after its MAIN-world suppressor; teardown
  // reverses that so the suppressor is always the last script to go.
  const definitions = wanted
    ? VIDEO_SCRIPT_DEFINITIONS
    : [...VIDEO_SCRIPT_DEFINITIONS].reverse();
  for (const definition of definitions) {
    const current = registeredById.get(definition.id);
    if (wanted) {
      if (definition.id === VIDEO_SNIFFER_BRIDGE_SCRIPT_ID && !mainObserverReady) {
        // Never expose the handshake without its MAIN-world suppressor.
        if (!current) continue;
        try {
          await scripting.unregisterContentScripts({ ids: [definition.id] });
        } catch (error) {
          failed = true;
          warnVideoScriptSync("unregister", definition.id, error);
        }
        continue;
      }
      if (current && videoScriptDefinitionMatches(current, definition)) {
        if (definition.id === VIDEO_PAGE_SNIFFER_SCRIPT_ID) mainObserverReady = true;
        continue;
      }
      if (current) {
        try {
          await scripting.unregisterContentScripts({ ids: [definition.id] });
        } catch (error) {
          failed = true;
          warnVideoScriptSync("unregister", definition.id, error);
          continue;
        }
      }
      try {
        await scripting.registerContentScripts([cloneVideoScriptDefinition(definition)]);
        if (definition.id === VIDEO_PAGE_SNIFFER_SCRIPT_ID) mainObserverReady = true;
      } catch (error) {
        failed = true;
        // A MAIN-world failure must not disable the ordinary DOM detector,
        // but the bridge stays out until the observer registers.
        warnVideoScriptSync("register", definition.id, error);
      }
    } else if (current) {
      if (definition.id === VIDEO_PAGE_SNIFFER_SCRIPT_ID && bridgeUnregisterFailed) {
        // The bridge may still be injected: keep its suppressor installed and
        // let the next sync retry the bridge first.
        continue;
      }
      try {
        await scripting.unregisterContentScripts({ ids: [definition.id] });
      } catch (error) {
        failed = true;
        if (definition.id === VIDEO_SNIFFER_BRIDGE_SCRIPT_ID) bridgeUnregisterFailed = true;
        warnVideoScriptSync("unregister", definition.id, error);
      }
    }
  }
  // Notify only after registrations settle: a tab that navigates during
  // the loop then still receives the final wanted state in its new
  // document (unregistering does not unload an injected copy).
  notifyVideoSniffersInOpenTabs(wanted);
  return !failed;
}

/// Coalesce navigation-triggered syncs: restoring many tabs fires a
/// loading event per tab, and each full sync scans every open tab to
/// notify. One trailing sync per burst reads the same final wanted
/// state and notifies every tab open at fire time.
let navSyncTimer = null;
function queueVideoScriptSync() {
  if (navSyncTimer !== null) return;
  navSyncTimer = setTimeout(() => {
    navSyncTimer = null;
    syncVideoScript();
  }, 50);
}

function syncVideoScript() {
  videoScriptSync = videoScriptSync
    .then(syncVideoScriptNow, syncVideoScriptNow)
    .catch((error) => {
      warnVideoScriptSync("sync", "all", error);
      return false;
    });
  return videoScriptSync;
}

if (chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener(async () => {
    // A grant may land while the popup that asked for it is gone (the
    // prompt closed it): recompute the gate from stored settings so
    // detection turns on without another toggle.
    try {
      registerSniffer();
      videoUi.detectVideosOn =
        (await getSettings()).detectVideos !== false && (await hasVideoAccess());
      if (!videoUi.detectVideosOn) clearAllVideoUi();
    } catch (error) {
      // A failed registration or unreadable settings fail closed: turn
      // detection off instead of leaving a stale gate on and surfacing an
      // unhandled rejection.
      videoUi.detectVideosOn = false;
      clearAllVideoUi();
      console.error("Grab: could not apply a permission grant", error);
    }
    syncVideoScript();
  });
}
if (chrome.permissions && chrome.permissions.onRemoved) {
  chrome.permissions.onRemoved.addListener((removed) => {
    const permissions = (removed && removed.permissions) || [];
    const origins = (removed && removed.origins) || [];
    if (
      permissions.includes("webRequest") ||
      origins.some((origin) => SHARED_PAGE_ORIGINS.includes(origin))
    ) {
      // WebRequest detection can no longer run: fail closed until settings
      // re-enable it, instead of trusting the stale in-memory flag.
      // Scripting removal alone only unregisters the page detectors
      // (syncVideoScript below); webRequest sniffing does not need it.
      videoUi.detectVideosOn = false;
    }
    syncVideoScript();
  });
}
