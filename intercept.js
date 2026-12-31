// Grab browser extension: automatic download interception.
// Loaded by background.js (Chrome importScripts) or listed before it
// in manifest.firefox.json; all files share one global scope.

/// How long to wait for a server to report the size before treating an
/// unknown size as big enough to intercept (streams rarely send one, and they
/// belong in Grab).
const SIZE_WAIT_MS = 10_000;

const claimKey = (id) => `claimedDownload:${id}`;

async function claimDownload(id) {
  await chrome.storage.session.set({ [claimKey(id)]: true });
}

async function unclaimDownload(id) {
  try {
    await chrome.storage.session.remove(claimKey(id));
  } catch {
    // The claim expires with the browser session; cleanup is best effort.
  }
}

async function isClaimed(id) {
  const key = claimKey(id);
  const result = await chrome.storage.session.get(key);
  return result[key] === true;
}

// A paused download must survive worker termination and browser restarts.
// Keep one local-storage key per download so concurrent handoffs cannot
// overwrite one another's ids with a read/modify/write race.
const PAUSED_BROWSER_DOWNLOAD_PREFIX = "pausedBrowserDownload:";
const pausedBrowserDownloads = new Set();
const pausedBrowserDownloadKey = (id) => `${PAUSED_BROWSER_DOWNLOAD_PREFIX}${id}`;

async function clearPausedBrowserDownload(id) {
  if (!pausedBrowserDownloads.has(id)) return true;
  try {
    await chrome.storage.local.remove(pausedBrowserDownloadKey(id));
    pausedBrowserDownloads.delete(id);
    return true;
  } catch {
    return false;
  }
}

/// Resume downloads whose previous worker died after pausing them.
/// Individual items that cannot be resumed stay marked and raise a warning;
/// they must not block unrelated automatic interceptions.
async function recoverPausedBrowserDownloads() {
  let stored;
  try {
    stored = await chrome.storage.local.get(null);
  } catch {
    return false;
  }
  if (!stored || typeof stored !== "object") return false;

  let recoveryWarning = false;
  for (const [key, value] of Object.entries(stored)) {
    if (!key.startsWith(PAUSED_BROWSER_DOWNLOAD_PREFIX)) continue;
    const id = Number(key.slice(PAUSED_BROWSER_DOWNLOAD_PREFIX.length));
    if (!Number.isSafeInteger(id) || id < 0 || value !== true) {
      try {
        await chrome.storage.local.remove(key);
      } catch {
        return false;
      }
      continue;
    }

    pausedBrowserDownloads.add(id);
    let claimed;
    try {
      claimed = await isClaimed(id);
    } catch {
      return false;
    }
    if (claimed) {
      // Grab already accepted this handoff; finish the browser-side half
      // instead of restarting the duplicate browser download.
      try {
        await finishClaimedDownload(id);
      } catch {
        return false;
      }
      continue;
    }

    let current;
    try {
      [current] = await chrome.downloads.search({ id });
    } catch {
      return false;
    }
    if (!current || current.state !== "in_progress" || current.paused !== true) {
      if (!(await clearPausedBrowserDownload(id))) return false;
      continue;
    }
    if (!(await resumeBrowserDownload(id))) {
      // Keep the marker so a later worker activation can retry the item.
      recoveryWarning = true;
    }
  }

  if (recoveryWarning) {
    try {
      await flagTab(
        undefined,
        "A browser download could not be resumed. Check the browser downloads list; other downloads will continue to be sent to Grab.",
        "download-recovery",
      );
    } catch {
      // Warning persistence is best effort and must not gate new interceptions.
    }
  } else {
    try {
      await clearGlobalWarning(currentGlobalWarningRevision(), "download-recovery");
    } catch {
      // Recovery succeeded even if warning cleanup is temporarily unavailable.
    }
  }
  return true;
}

const pausedBrowserDownloadsReady = recoverPausedBrowserDownloads();

// --- Automatic interception ----------------------------------------------

/// True for terminal download states which must not be handed off.
function isDownloadFinished(state) {
  return state === "complete" || state === "interrupted";
}

/// Remove the browser's own copy of a download Grab has taken over.
async function removeBrowserCopy(id) {
  try {
    await chrome.downloads.removeFile(id);
  } catch {
    // Already gone.
  }
  try {
    await chrome.downloads.erase({ id });
  } catch {
    // Already gone.
  }
}

/// Pause an active browser download before asking Grab to take it over.
/// Completed downloads and user-paused items stay entirely with the browser.
async function pauseBrowserDownload(item) {
  if (!item || item.state === "complete") return null;
  // A user-paused or otherwise inactive item stays entirely with the browser.
  if (item.state !== "in_progress" || item.paused === true) return null;
  // Firefox exposes runtime.getBrowserInfo(), but its downloads.pause()
  // transitions a live transfer to interrupted instead of a resumable pause.
  // Keep the browser copy running until Grab's response establishes ownership.
  if (typeof chrome.runtime.getBrowserInfo === "function") return "running";
  // Persist before pausing: if the worker stops during the handoff wait,
  // the next activation must know which browser download to resume.
  try {
    await chrome.storage.local.set({ [pausedBrowserDownloadKey(item.id)]: true });
    pausedBrowserDownloads.add(item.id);
  } catch {
    // Never pause or take over a download without a durable recovery marker.
    return null;
  }
  try {
    await chrome.downloads.pause(item.id);
    return "paused";
  } catch {
    // It may have completed or been paused by the user between the snapshot and pause().
    await clearPausedBrowserDownload(item.id);
    return null;
  }
}

/// Resume the browser copy whenever Grab did not unambiguously accept it.
async function resumeBrowserDownload(id) {
  try {
    await chrome.downloads.resume(id);
  } catch {
    // Keep the marker if the item is still paused so a later activation can retry.
    let current;
    try {
      [current] = await chrome.downloads.search({ id });
    } catch {
      return false;
    }
    if (current && current.state === "in_progress" && current.paused === true) return false;
  }
  return clearPausedBrowserDownload(id);
}

/// Finish the browser-side cleanup for a handoff that Grab already accepted.
async function finishClaimedDownload(id) {
  let current;
  try {
    [current] = await chrome.downloads.search({ id });
  } catch {
    // Grab has the accepted copy; continue cleanup even if state lookup fails.
  }
  // HTTP 200 means Grab queued the URL, not that it fetched the file: its
  // fetch can still fail (one-time or form-generated URL). A browser copy
  // that already completed is the fallback, so it is kept (a duplicate at
  // worst); an in-progress one is cancelled and removed as before.
  if (current && current.state === "complete") {
    await unclaimDownload(id);
    await clearPausedBrowserDownload(id);
    return;
  }
  try {
    await chrome.downloads.cancel(id);
  } catch {
    // Already gone; the onChanged guard below still cleans up.
  }
  await removeBrowserCopy(id);
  await unclaimDownload(id);
  await clearPausedBrowserDownload(id);
}

async function interceptDownload(item) {
  // Private downloads are left entirely to the browser: Grab would persist the
  // URL and referer, and a private cookie store must never be read.
  if (item.incognito === true || isPrivateCookieStoreId(item.cookieStoreId)) {
    return;
  }
  if (!(await pausedBrowserDownloadsReady)) return;
  // A clean completion may clear only warnings that predate this attempt.
  // If another interception raises a warning while this one is in flight,
  // its newer revision wins regardless of completion order.
  const warningRevision = currentGlobalWarningRevision();

  // Cancelling a browser download is only safe when a verified Grab took it.
  // Unpaired, any process listening on the port could answer 200 and make the
  // file disappear, so automatic interception requires pairing.
  if (!(await getPairingCode())) return;
  // Revalidate against fresh settings immediately before posting: the
  // caller decided under settings that may have just changed (opt-out,
  // skip list, minimum size).
  const freshSettings = await getSettings();
  if (!freshSettings.interceptDownloads) return;
  if (
    isSkipped(item.url, freshSettings.skipTypes, item.filename) ||
    isSkipped(item.finalUrl, freshSettings.skipTypes, item.filename)
  ) return;
  const freshCap = minSizeBytes(freshSettings);
  if (freshCap > 0 && item.fileSize >= 0 && item.fileSize < freshCap) return;
  // Prefer the post-redirect URL only when Grab can accept its length.
  // Otherwise preserve the original URL so Grab can follow the redirect.
  const finalUrl = toGrabUrl(item.finalUrl) ? item.finalUrl : null;
  const url = finalUrl &&
    fitsGrabUrl(finalUrl)
      ? finalUrl
      : item.url;
  // Non-http(s) URLs (blob:, data:) and URLs with credentials can't be
  // handed over, and neither can loopback/link-local literals: automatic
  // interception must never hand Grab a local-endpoint target.
  if (
    !toGrabUrl(url) ||
    isLoopbackOrLinkLocalUrl(url) ||
    isLoopbackOrLinkLocalUrl(item.finalUrl)
  ) return;
  // Hand off over Grab's local HTTP endpoint. If Grab isn't running or
  // refuses the request, the download is left to the browser.
  // Only cancel the browser download on HTTP 200 (queued). HTTP 202 means
  // Grab opened the New Download card (nothing queued yet) — the user may
  // not complete it, so the browser copy must stay.
  const ctx = {
    incognito: item.incognito === true,
    cookieStoreId: item.cookieStoreId,
    // The browser has already selected cookies for the destination URL;
    // the referrer is forwarded separately as a normalized origin.
    referer: item.referrer,
    interceptedDownload: true,
    requirePairing: true,
  };
  // Stop the browser transfer before the hello check and POST. Otherwise a
  // fast browser download can complete while Grab's confirmation is pending,
  // leaving both the browser file and Grab's queued download.
  const browserPauseState = await pauseBrowserDownload(item);
  if (!browserPauseState) return;

  let browserCopyHandled = false;
  try {
    const status = await postToGrabWithRetry(url, ctx);
    if (status === 200) {
      try {
        await claimDownload(item.id);
      } catch {
        // Continue: the cancel below still stops the browser copy. Only the
        // onChanged cleanup for a tiny finished download may be missed.
      }
      // Finish the browser-side half even when onChanged raced the handoff.
      await finishClaimedDownload(item.id);
      browserCopyHandled = true;
    }

    if (ctx.pairingWarning) {
      await showPairingWarning(ctx, status);
    } else if (ctx.cookieWarning) {
      await showCookieWarning(ctx);
    } else if (status === 200 && globalWarningKind !== "download-recovery") {
      // Automatic interception has no source tab to scope its badge to. A
      // warning from an earlier intercept is global, so clear it only after an
      // unambiguously queued handoff with no remaining pairing/cookie warning.
      await clearGlobalWarning(warningRevision);
    }
  } finally {
    // HTTP 200 is the only accepted/claimed outcome. A rejected, unreachable,
    // rate-limited, or indeterminate handoff leaves the browser copy available.
    if (browserPauseState === "paused" && !browserCopyHandled) {
      await resumeBrowserDownload(item.id);
    }
  }
}

// Downloads parked while waiting for metadata needed by the interception
// policy: size when a positive minimum is configured, or the server filename
// when a skip list is configured. MV3 service workers are ephemeral: an
// in-memory Map + setTimeout can die mid-wait and lose the interception, so
// the pending set lives in session storage (survives worker restarts, clears
// with the browser) and the deadline is a chrome.alarms one-shot (alarms
// wake the worker). After a restart, the next onChanged or alarm re-reads
// the pending set and decides.
const pendingKey = (id) => `pendingSize:${id}`;
const pendingHandoffAttemptKey = (id) => `pendingHandoffAttempt:${id}`;
const alarmName = (id) => `size-wait:${id}`;

/// Wait for the browser's target filename whenever a skip list is configured.
/// A URL extension does not establish the server-provided filename, which may
/// arrive later through downloads.onChanged.
function needsFilenameForSkip(item, settings) {
  // A non-skipped URL extension does not establish the server-provided name:
  // /download.php may still resolve to report.pdf. Only a known filename can
  // conclusively satisfy the user's skip list.
  return (
    !!settings.skipTypes &&
    !(typeof item.filename === "string" && item.filename.length > 0)
  );
}

// Best-effort guard against deciding the same download twice when an alarm
// and a size event interleave within one worker lifetime. Cross-restart
// dedup comes from dropPending's session-storage removal.
const deciding = new Set();
const sizeWaitTimers = new Map();

/// Keep the short wait accurate in a live worker. The persisted alarm remains
/// the restart-safe fallback because MV3 workers can be suspended at any time.
function scheduleSizeWaitTimer(id, deadline) {
  const current = sizeWaitTimers.get(id);
  if (current && current.deadline === deadline) return;
  if (current) {
    try { clearTimeout(current.timer); } catch {}
    sizeWaitTimers.delete(id);
  }
  try {
    let timer;
    timer = setTimeout(() => {
      const scheduled = sizeWaitTimers.get(id);
      if (!scheduled || scheduled.timer !== timer) return;
      sizeWaitTimers.delete(id);
      void decidePending(id).catch((error) => {
        console.error("Grab: could not process a size-wait timer", error);
      });
    }, Math.max(0, deadline - Date.now()));
    sizeWaitTimers.set(id, { timer, deadline });
  } catch {
    // The Chrome alarm remains responsible if the in-worker timer is unavailable.
  }
}

function clearSizeWaitTimer(id) {
  const scheduled = sizeWaitTimers.get(id);
  if (!scheduled) return;
  sizeWaitTimers.delete(id);
  try { clearTimeout(scheduled.timer); } catch {}
}

async function isPending(id) {
  const key = pendingKey(id);
  const result = await chrome.storage.session.get(key);
  return result[key] !== undefined;
}

async function parkForSize(item, deadline = Date.now() + SIZE_WAIT_MS) {
  // The alarm is only the worker-wakeup: the stored deadline is the real
  // timer. Packaged Chrome fires alarms no earlier than ~30s out, so the
  // effective wait in packaged builds is >= 30s even though the deadline is
  // sooner; the deadline still decides, so unpacked builds keep the short
  // wait for development.
  try {
    await chrome.storage.session.set({ [pendingKey(item.id)]: deadline });
    await chrome.alarms.create(alarmName(item.id), { when: deadline });
    scheduleSizeWaitTimer(item.id, deadline);
    return true;
  } catch {
    // Never cancel or take over a browser download if its restart-safe pending
    // marker cannot be persisted. If the alarm failed after the write, remove
    // the partial marker so it cannot park indefinitely.
    clearSizeWaitTimer(item.id);
    try { await chrome.storage.session.remove(pendingKey(item.id)); } catch {}
    try { await chrome.alarms.clear(alarmName(item.id)); } catch {}
    return false;
  }
}

async function dropPending(id) {
  clearSizeWaitTimer(id);
  await chrome.alarms.clear(alarmName(id)).catch(() => {});
  try {
    await chrome.storage.session.remove([
      pendingKey(id),
      pendingHandoffAttemptKey(id),
    ]);
  } catch {
    // The pending entry is already inert when session storage is unavailable.
  }
}

const minSizeBytes = (settings) =>
  Math.max(0, Number(settings.minSizeMB) || 0) * 1024 * 1024;

function decidePendingAction(item, settings, deadline, now = Date.now()) {
  if (!item) return { action: "drop", reason: "missing" };
  if (isDownloadFinished(item.state)) return { action: "drop", reason: "finished" };
  if (
    !settings.interceptDownloads ||
    isSkipped(item.url, settings.skipTypes, item.filename) ||
    isSkipped(item.finalUrl, settings.skipTypes, item.filename) ||
    !toGrabUrl(item.url) ||
    isLoopbackOrLinkLocalUrl(item.url) ||
    isLoopbackOrLinkLocalUrl(item.finalUrl)
  ) return { action: "drop", reason: "not-eligible" };

  const sizeCapBytes = minSizeBytes(settings);
  if (item.fileSize >= 0 && item.fileSize < sizeCapBytes) {
    return { action: "drop", reason: "below-size-threshold" };
  }
  if (needsFilenameForSkip(item, settings)) {
    return now < deadline
      ? { action: "wait", reason: "filename" }
      : { action: "drop", reason: "filename-deadline" };
  }
  if (sizeCapBytes > 0 && !(item.fileSize >= 0) && now < deadline) {
    return { action: "wait", reason: "size" };
  }
  return { action: "intercept" };
}

async function decidePending(id) {
  // Acquire the guard before the first await: two interleaved calls (an alarm
  // and a size event arriving together) would otherwise both pass the check
  // above before either reaches the add below, and both would intercept.
  if (deciding.has(id)) return;
  deciding.add(id);
  try {
    const stored = await chrome.storage.session.get(pendingKey(id));
    const deadline = stored[pendingKey(id)];
    if (deadline === undefined) return;

    // A claim proves Grab accepted the handoff; finish cleanup without POSTing
    // again. An attempt marker without a claim is outcome-unknown: leave the
    // browser copy alone rather than risk a duplicate handoff.
    const persisted = await chrome.storage.session.get([
      claimKey(id),
      pendingHandoffAttemptKey(id),
    ]);
    if (persisted[claimKey(id)] === true) {
      await finishClaimedDownload(id);
      await dropPending(id);
      return;
    }
    if (persisted[pendingHandoffAttemptKey(id)] === true) {
      await dropPending(id);
      return;
    }

    const settings = await getSettings();
    const items = await chrome.downloads.search({ id });
    const item = items[0];
    const decision = decidePendingAction(item, settings, deadline, Date.now());

    if (decision.action === "drop") {
      await dropPending(id);
      return;
    }
    if (decision.action === "wait") {
      // The filename or size is still needed and the deadline has not passed.
      // Re-park until the required metadata arrives or the real deadline fires.
      if (!(await parkForSize(item, deadline))) await dropPending(id);
      return;
    }

    // Persist before the POST. On restart, a marker without a claim is
    // outcome-unknown, so leave the browser copy instead of replaying it.
    try {
      await chrome.storage.session.set({
        [pendingHandoffAttemptKey(id)]: true,
      });
    } catch {
      await dropPending(id);
      return;
    }
    try {
      await interceptDownload(item);
    } finally {
      await dropPending(id);
    }
  } finally {
    deciding.delete(id);
  }
}

// Size-wait deadline: decide the parked download even if the worker was
// restarted while it was parked (the pending set survived in session storage).
chrome.alarms.onAlarm.addListener(async (alarm) => {
  const m = /^size-wait:(\d+)$/.exec(alarm.name);
  if (!m) return;
  try {
    await decidePending(Number(m[1]));
  } catch (error) {
    // Storage can be unavailable mid-update. The parked state stays in
    // session storage for the next event; a rejection must not escape here.
    console.error("Grab: could not process a size-wait alarm", error);
  }
});

// Cutoff offset applied to the session-start marker: downloads begun
// before (marker - grace) belong to a previous session and must not have
// their browser file removed when onCreated re-fires for them.
const STARTUP_GRACE_MS = 30_000;

chrome.downloads.onCreated.addListener(async (item) => {
  try {
    await handleDownloadCreated(item);
  } catch (error) {
    // Unreadable settings/session storage leaves the download with the browser
    // (the same fail-safe as an unknown handoff) instead of rejecting the
    // listener inside the worker.
    console.error("Grab: could not process a new download", error);
  }
});

async function handleDownloadCreated(item) {
  // Private downloads are left entirely to the browser before any storage,
  // alarm, or claim side effect below can touch them.
  if (item.incognito === true || isPrivateCookieStoreId(item.cookieStoreId)) return;
  // A claim proves Grab already accepted this download: finish its
  // cleanup before any settings/marker gate can strand it (mirrors
  // decidePending's precedence).
  if (await isClaimed(item.id)) {
    await finishClaimedDownload(item.id);
    return;
  }
  const settings = await getSettings();
  if (!settings.interceptDownloads || !(await getPairingCode())) return;
  // Ignore downloads from a previous browser session (Varia pattern):
  // onCreated can re-fire on startup for old downloads. A missing marker is
  // unknown, not "new": an old download re-fired on wake must not have its
  // completed browser file removed. A download that woke this worker also
  // predates it, so the rare missing-marker case fails safe (browser keeps it).
  // The same applies to a missing/unparseable startTime: unknown age must
  // never fall through to interception.
  const startedAt = item.startTime ? new Date(item.startTime).getTime() : NaN;
  let { browserStartTime } = await chrome.storage.session.get(
    "browserStartTime",
  );
  // Missing marker: unknown age. Skip only this download, but seed the
  // marker so later downloads are not wedged for the whole session.
  // Session storage is cleared on disable/reload, where neither
  // onStartup nor onInstalled may fire again.
  if (!Number.isFinite(browserStartTime)) {
    try {
      await chrome.storage.session.set({ browserStartTime: Date.now() });
    } catch {
      // Storage unavailable: still skip this download (fail-safe).
    }
    return;
  }
  if (!Number.isFinite(startedAt) || startedAt < browserStartTime - STARTUP_GRACE_MS) return;
  // Extension installs/updates must never be intercepted.
  if (item.mime === "application/x-chrome-extension") return;
  if (isSkipped(item.url, settings.skipTypes, item.filename) || isSkipped(item.finalUrl, settings.skipTypes, item.filename)) return;
  // Non-http(s) downloads (blob:, data:) have no server URL to hand over.
  if (!toGrabUrl(item.url)) return;
  if (isLoopbackOrLinkLocalUrl(item.url) || isLoopbackOrLinkLocalUrl(item.finalUrl)) return;

  const cap = minSizeBytes(settings);
  if (cap > 0 && item.fileSize >= 0 && item.fileSize < cap) return;
  if (needsFilenameForSkip(item, settings) || (cap > 0 && !(item.fileSize >= 0))) {
    // Wait for metadata that may arrive after onCreated (size and/or filename).
    if (!(await parkForSize(item))) return;
    // Re-read after parking to close the race where the download finishes or
    // its metadata changes before the pending state is stored.
    const fresh = await chrome.downloads.search({ id: item.id });
    const current = fresh[0];
    if (
      !current ||
      isDownloadFinished(current.state)
    ) {
      await dropPending(item.id);
    } else {
      await decidePending(item.id);
    }
    return;
  }

  // Direct path dedup, mirroring decidePending: a claim finishes cleanup
  // without re-posting; an attempt marker without a claim is
  // outcome-unknown, so the browser copy stays.
  if (deciding.has(item.id)) return;
  deciding.add(item.id);
  try {
    if (await isClaimed(item.id)) {
      await finishClaimedDownload(item.id);
      return;
    }
    const attempt = await chrome.storage.session.get(pendingHandoffAttemptKey(item.id));
    if (attempt[pendingHandoffAttemptKey(item.id)] === true) return;
    try {
      await chrome.storage.session.set({ [pendingHandoffAttemptKey(item.id)]: true });
    } catch {
      return;
    }
    try {
      await interceptDownload(item);
    } finally {
      // Even on a throw the attempt is resolved enough to clear here;
      // only a worker death mid-POST leaves the marker wedged (fail-safe:
      // that download's browser copy stays and is never replayed).
      try {
        await chrome.storage.session.remove(pendingHandoffAttemptKey(item.id));
      } catch {}
    }
  } finally {
    deciding.delete(item.id);
  }
}

chrome.downloads.onChanged.addListener(async (delta) => {
  try {
    await handleDownloadChanged(delta);
  } catch (error) {
    // Session storage can be unavailable mid-update. The browser copy is
    // already on disk, so failing safe here (leaving it alone) is the same
    // outcome as an unknown handoff; it must not surface as an unhandled
    // rejection in the worker.
    console.error("Grab: could not process a download state change", error);
  }
});

async function handleDownloadChanged(delta) {
  const changedState = delta.state && delta.state.current;
  if (
    pausedBrowserDownloads.has(delta.id) &&
    ((delta.paused && delta.paused.current === false) || isDownloadFinished(changedState))
  ) {
    await clearPausedBrowserDownload(delta.id);
  }
  if (await isPending(delta.id)) {
    const state = delta.state && delta.state.current;
    if (isDownloadFinished(state)) {
      // Grab already accepted this one: finish its cleanup instead of
      // orphaning the claim by dropping only the pending state.
      if (await isClaimed(delta.id)) {
        await finishClaimedDownload(delta.id);
      }
      await dropPending(delta.id);
      return;
    }
    const filenameReady =
      delta.filename &&
      typeof delta.filename.current === "string" &&
      delta.filename.current.length > 0;
    if ((delta.fileSize && delta.fileSize.current >= 0) || filenameReady) {
      await decidePending(delta.id);
      return;
    }
  }
  if (!(await isClaimed(delta.id))) return;
  const state = delta.state && delta.state.current;
  if (state === "complete") {
    // Lost the race: the browser finished before our cancel landed. Remove
    // the duplicate so only Grab's copy remains.
    await removeBrowserCopy(delta.id);
  }
  if (isDownloadFinished(state)) {
    await unclaimDownload(delta.id);
  }
}

