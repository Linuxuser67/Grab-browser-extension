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
  await chrome.storage.session.remove(claimKey(id));
}

async function isClaimed(id) {
  const key = claimKey(id);
  const result = await chrome.storage.session.get(key);
  return result[key] === true;
}

// --- Automatic interception ----------------------------------------------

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

async function interceptDownload(item) {
  // A clean completion may clear only warnings that predate this attempt.
  // If another interception raises a warning while this one is in flight,
  // its newer revision wins regardless of completion order.
  const warningRevision = currentGlobalWarningRevision();

  // Cancelling a browser download is only safe when a verified Grab took it.
  // Unpaired, any process listening on the port could answer 200 and make the
  // file disappear, so automatic interception requires pairing.
  if (!(await getPairingCode())) return;
  // Prefer the post-redirect URL only when Grab can accept its length.
  // Otherwise preserve the original URL so Grab can follow the redirect.
  const finalUrl = toGrabUrl(item.finalUrl) ? item.finalUrl : null;
  const url = finalUrl &&
    new TextEncoder().encode(finalUrl).length <= MAX_GRAB_URL_BYTES
      ? finalUrl
      : item.url;
  // Non-http(s) URLs (blob:, data:) and URLs with credentials can't be
  // handed over.
  if (!toGrabUrl(url)) return;
  // Hand off over Grab's local HTTP endpoint. If Grab isn't running or
  // refuses the request, the download is left to the browser.
  // Only cancel the browser download on HTTP 200 (queued). HTTP 202 means
  // Grab opened the New Download card (nothing queued yet) — the user may
  // not complete it, so the browser copy must stay.
  const ctx = {
    incognito: item.incognito === true,
    cookieStoreId: item.cookieStoreId,
    // The browser supplies the actual referrer used for this download.
    referer: item.referrer,
    requirePairing: true,
  };
  const status = await postToGrabWithRetry(url, ctx);
  if (ctx.pairingWarning) {
    await showPairingWarning(ctx, status);
  } else if (ctx.cookieWarning) {
    await showCookieWarning(ctx);
  } else if (status === 200) {
    // Automatic interception has no source tab to scope its badge to. A
    // warning from an earlier intercept is global, so clear it only after an
    // unambiguously queued handoff with no remaining pairing/cookie warning.
    await clearGlobalWarning(warningRevision);
  }
  if (status !== 200) return;

  try {
    await claimDownload(item.id);
  } catch {
    // Continue: the cancel below still stops the browser copy. Only the
    // onChanged cleanup for a tiny finished download may be missed.
  }
  // A tiny download can finish while the handoff is in flight, before the
  // claim exists, so onChanged skipped it: clean up here instead.
  let current;
  try {
    [current] = await chrome.downloads.search({ id: item.id });
  } catch {
    // Grab already accepted the download. If the browser state cannot be read,
    // continue with cancellation rather than leave a second copy running.
  }
  if (current && current.state === "complete") {
    await removeBrowserCopy(item.id);
    await unclaimDownload(item.id);
    return;
  }
  try {
    await chrome.downloads.cancel(item.id);
  } catch {
    // Already gone; the onChanged guard below still cleans up.
  }
  // A successful interception replaces the browser's copy entirely: remove
  // its partial file and erase the history entry, just like the fast-finish
  // race above. Do not rely on onChanged to release the session claim: the
  // cancel transition can race with this cleanup or be absent after a restart.
  await removeBrowserCopy(item.id);
  await unclaimDownload(item.id);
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
    return true;
  } catch {
    // Never cancel or take over a browser download if its restart-safe pending
    // marker cannot be persisted. If the alarm failed after the write, remove
    // the partial marker so it cannot park indefinitely.
    try { await chrome.storage.session.remove(pendingKey(item.id)); } catch {}
    try { await chrome.alarms.clear(alarmName(item.id)); } catch {}
    return false;
  }
}

async function dropPending(id) {
  await chrome.alarms.clear(alarmName(id)).catch(() => {});
  try {
    await chrome.storage.session.remove(pendingKey(id));
  } catch {
    // The pending entry is already inert when session storage is unavailable.
  }
}

const minSizeBytes = (settings) =>
  Math.max(0, settings.minSizeMB | 0) * 1024 * 1024;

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

    const settings = await getSettings();
    const items = await chrome.downloads.search({ id });
    const item = items[0];
    if (!item) {
      await dropPending(id);
      return;
    }
    // The download finished or failed while parked (or in the async gap
    // between deciding to park and persisting the pending state): too late
    // to hand over — leave the browser copy alone.
    if (item.state === "complete" || item.state === "interrupted") {
      await dropPending(id);
      return;
    }
    // The user may have changed their mind while we waited.
    if (
      !settings.interceptDownloads ||
      isSkipped(item.url, settings.skipTypes, item.filename) ||
      isSkipped(item.finalUrl, settings.skipTypes, item.filename) ||
      !toGrabUrl(item.url)
    ) {
      await dropPending(id);
      return;
    }
    const sizeCapBytes = minSizeBytes(settings);
    if (item.fileSize >= 0 && item.fileSize < sizeCapBytes) {
      // Size is known and below the user's threshold.
      await dropPending(id);
      return;
    }
    if (needsFilenameForSkip(item, settings)) {
      if (Date.now() < deadline) {
        // Keep the browser copy until the filename can be checked.
        if (!(await parkForSize(item, deadline))) await dropPending(id);
      } else {
        // Unknown type at the deadline: preserve the browser's download.
        await dropPending(id);
      }
      return;
    }
    if (sizeCapBytes > 0 && !(item.fileSize >= 0) && Date.now() < deadline) {
      // Size still unknown but the deadline hasn't passed: this call came
      // too early (the alarm is only the wakeup). Re-park and wait for the
      // real deadline instead of intercepting early. Don't drop: parkForSize
      // refreshes the pending entry.
      if (!(await parkForSize(item, deadline))) await dropPending(id);
      return;
    }
    // Unknown size past the deadline: streams rarely report one, and they
    // belong in Grab (see SIZE_WAIT_MS).
    // Drop the pending entry AFTER the handoff starts, so a worker death
    // in between doesn't lose the download silently.
    await interceptDownload(item);
    await dropPending(id);
  } finally {
    deciding.delete(id);
  }
}

// Size-wait deadline: decide the parked download even if the worker was
// restarted while it was parked (the pending set survived in session storage).
chrome.alarms.onAlarm.addListener((alarm) => {
  const m = /^size-wait:(\d+)$/.exec(alarm.name);
  if (m) decidePending(Number(m[1]));
});

chrome.downloads.onCreated.addListener(async (item) => {
  const settings = await getSettings();
  if (!settings.interceptDownloads) return;
  // Ignore downloads from a previous browser session (Varia pattern):
  // onCreated can re-fire on startup for old downloads. Missing startTime
  // or a missing browserStartTime (no startup seen) is treated as new.
  if (item.startTime) {
    const { browserStartTime } = await chrome.storage.session.get(
      "browserStartTime",
    );
    if (
      browserStartTime !== undefined &&
      new Date(item.startTime).getTime() < browserStartTime
    ) {
      return;
    }
  }
  // Extension installs/updates must never be intercepted.
  if (item.mime === "application/x-chrome-extension") return;
  if (isSkipped(item.url, settings.skipTypes, item.filename) || isSkipped(item.finalUrl, settings.skipTypes, item.filename)) return;
  // Non-http(s) downloads (blob:, data:) have no server URL to hand over.
  if (!toGrabUrl(item.url)) return;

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
      current.state === "complete" ||
      current.state === "interrupted"
    ) {
      await dropPending(item.id);
    } else {
      await decidePending(item.id);
    }
    return;
  }

  await interceptDownload(item);
});

chrome.downloads.onChanged.addListener(async (delta) => {
  if (await isPending(delta.id)) {
    const state = delta.state && delta.state.current;
    if (state === "complete" || state === "interrupted") {
      // Finished or failed before the required metadata arrived: too late to hand over.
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
  if (state === "complete" || state === "interrupted") {
    await unclaimDownload(delta.id);
  }
});

