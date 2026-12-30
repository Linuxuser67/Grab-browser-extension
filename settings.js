// Shared settings for the popup and options pages.
// Normalization and storage reads live in shared.js so the worker and pages
// consume the same canonical settings shape.

/// Save a single preference without overwriting values changed in another page.
async function saveSetting(key, value) {
  if (!Object.prototype.hasOwnProperty.call(SHARED_DEFAULTS, key)) {
    throw new TypeError(`unknown setting: ${key}`);
  }
  const normalized = normalizeSettings({ ...SHARED_DEFAULTS, [key]: value });
  await chrome.storage.sync.set({ [key]: normalized[key] });
}

/// How long a runtime message may take before the worker is presumed gone.
const SETTINGS_MESSAGE_TIMEOUT_MS = 4_000;

/// Send a runtime message with a deadline: a worker that is restarting or
/// gone must not leave the page waiting forever. Resolves null on timeout or
/// error, like a missing reply.
async function sendMessageWithTimeout(message, timeoutMs = SETTINGS_MESSAGE_TIMEOUT_MS) {
  let timeoutId;
  try {
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(null), timeoutMs);
    });
    return await Promise.race([chrome.runtime.sendMessage(message), timeout]);
  } catch {
    return null;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

/// Ask for what video detection needs: page access (so the detector can run),
/// webRequest (so streams behind blob: players can be sniffed) and scripting
/// (so the detector's content scripts can be registered). Must run from a
/// click/change handler with no await ahead of it, to keep the user gesture.
/// Resolves true without a prompt when all are already granted.
async function requestVideoAccess() {
  try {
    return !!(await chrome.permissions.request({
      permissions: ["webRequest", "scripting"],
      origins: SHARED_PAGE_ORIGINS,
    }));
  } catch {
    return false;
  }
}

/// Unregister the persisted video content scripts while the worker still holds
/// the scripting permission. Resolves false when the worker cannot confirm, so
/// the caller keeps the permission for a later cleanup.
async function syncVideoScriptInWorker() {
  const reply = await sendMessageWithTimeout({ type: "grab-sync-video-script" });
  return !!(reply && reply.ok);
}

/// Drop optional permissions nothing uses any more. Video detection owns
/// webRequest and scripting, pairing owns cookies, and page access stays while
/// either needs it. Called after turning video detection off or unpairing.
async function releaseUnusedPermissions() {
  let settings;
  let code;
  try {
    [settings, code] = await Promise.all([getSettings(), loadPairingCode()]);
  } catch {
    return; // Unknown state: keep what is granted rather than break a feature.
  }
  // Effective state, matching the settings form: a stored default-on with
  // no webRequest/page access detects nothing, so it must not keep
  // all-site access granted after unpairing. (Scripting alone neither
  // enables detection nor keeps permissions; it is released below only
  // once detection is off and the worker confirms unregistration.)
  const videoOn = settings.detectVideos !== false && (await hasVideoAccess());
  const paired = code !== "";
  // Unregister persisted content scripts before dropping scripting; keep the
  // permission if the worker cannot confirm so a later call can clean up.
  const releaseScripting = !videoOn && await syncVideoScriptInWorker();
  const permissions = [];
  if (!videoOn) permissions.push("webRequest");
  if (releaseScripting) permissions.push("scripting");
  if (!paired) permissions.push("cookies");
  const origins = !videoOn && !paired ? [...SHARED_PAGE_ORIGINS] : [];
  if (permissions.length === 0 && origins.length === 0) return;
  const toRemove = {};
  if (permissions.length > 0) toRemove.permissions = permissions;
  if (origins.length > 0) toRemove.origins = origins;
  try {
    await chrome.permissions.remove(toRemove);
  } catch {
    // Already removed, or the Permissions API is unavailable.
  }
}

/// Wire the five shared settings controls in `doc` (popup or options page):
/// load from sync storage, save on change, flash the "saved" indicator.
/// Returns the element handles for page-specific use.
///
/// Video detection is opt-in: its checkbox shows the stored setting only while
/// page access is also granted, and turning it on requests that access.
/// Both pages request directly from the toggle click: a browser prompt may
/// close the popup (Chrome), so the stored intent lands before the prompt
/// resolves and the worker recomputes its gate on permissions.onAdded.
function bindSettingsForm(doc) {
  const els = {
    intercept: doc.getElementById("interceptDownloads"),
    skip: doc.getElementById("skipTypes"),
    menu: doc.getElementById("showContextMenu"),
    detect: doc.getElementById("detectVideos"),
    minSize: doc.getElementById("minSizeMB"),
    saved: doc.getElementById("saved"),
    detectNote: doc.getElementById("detectVideosNote"),
  };
  let saveTimer = null;
  // Last value known to be in storage, so a failed save can put a control
  // back instead of showing a value that was never saved.
  const stored = { ...SHARED_DEFAULTS };
  // Controls the user has changed: a load still in flight must not overwrite
  // them with an older snapshot.
  const touched = new Set();
  // One write chain per setting: storage.set calls have no ordering guarantee,
  // so a slow earlier change must not land after a newer one.
  const writeChains = new Map();

  function setDetectNote(text) {
    if (els.detectNote) els.detectNote.textContent = text;
  }

  // Flash the status line. Errors stay visible until the next successful save.
  function flashStatus(text, isError) {
    clearTimeout(saveTimer);
    els.saved.classList.toggle("error", isError);
    els.saved.textContent = text;
    // popup.html styles #saved.show, options.html styles #saved's inline
    // opacity; set both, the unused one is harmless.
    els.saved.classList.add("show");
    els.saved.style.opacity = "1";
    if (isError) return;
    saveTimer = setTimeout(() => {
      els.saved.classList.remove("show");
      els.saved.style.opacity = "0";
    }, 1200);
  }

  // Apply a loaded value unless the user already changed that control. The
  // check runs after every await, and stored[] tracks what storage really has.
  function applyLoaded(control, setting, property, value) {
    if (touched.has(control)) return;
    els[control][property] = value;
    stored[setting] = value;
  }

  async function load() {
    const settings = await getSettings();
    applyLoaded("intercept", "interceptDownloads", "checked", settings.interceptDownloads);
    applyLoaded("skip", "skipTypes", "value", settings.skipTypes);
    // The context-menu toggle is exposed only on the full options page.
    if (els.menu) {
      applyLoaded("menu", "showContextMenu", "checked", settings.showContextMenu);
    }
    // "On" with no webRequest/page access detects nothing: show it off.
    // A missing scripting grant only disables the page detectors, so it
    // must not show webRequest detection as off.
    const access = await hasVideoAccess();
    if (!touched.has("detect")) {
      stored.detectVideos = settings.detectVideos;
      els.detect.checked = settings.detectVideos !== false && access;
      if (settings.detectVideos !== false && !access) {
        setDetectNote("Needs access to web pages. Turn on to grant it.");
      }
    }
    applyLoaded("minSize", "minSizeMB", "value", settings.minSizeMB);
  }

  function save(key, value, isCurrent = () => true) {
    const previous = writeChains.get(key) ?? Promise.resolve();
    const write = previous.then(async () => {
      // Re-check right before the write: a newer change owns the key now.
      if (!isCurrent()) return false;
      try {
        await saveSetting(key, value);
      } catch {
        if (isCurrent()) flashStatus("Could not save settings", true);
        return false;
      }
      // Populate the live region only after a save so it does not announce
      // "Saved" when the popup or Options page first opens.
      if (isCurrent()) flashStatus("Saved", false);
      return true;
    });
    writeChains.set(key, write);
    return write;
  }

  // Bumped on every toggle: a slower earlier change must never write
  // storage or move the checkbox after a newer one has taken over.
  let detectChangeRevision = 0;

  async function onDetectChange() {
    const revision = ++detectChangeRevision;
    const isCurrent = () => revision === detectChangeRevision;
    touched.add("detect");
    if (els.detect.checked) {
      setDetectNote("");
      // Start the request synchronously from the gesture, then persist the
      // intent: a prompt may close this popup before the request resolves
      // (Chrome), and the worker gate still requires the actual grant, so
      // an optimistic save is safe and lets permissions.onAdded turn
      // detection on in the worker when the grant lands.
      const grantedPromise = requestVideoAccess();
      const saved = await save("detectVideos", true, isCurrent);
      if (!isCurrent()) return;
      if (!saved) {
        els.detect.checked = false;
        setDetectNote("Could not save settings, so video detection stays off.");
        return;
      }
      if (!(await grantedPromise)) {
        if (!isCurrent()) return;
        els.detect.checked = false;
        setDetectNote("Access to web pages was not granted, so video detection stays off.");
        await save("detectVideos", false, isCurrent);
      }
      return;
    }
    if (!(await save("detectVideos", false, isCurrent))) {
      if (isCurrent()) {
        // The stored value is still on: put the checkbox back to match it.
        els.detect.checked = true;
        setDetectNote("Could not save settings, so video detection stays on.");
      }
      return;
    }
    if (!isCurrent()) return;
    setDetectNote("");
    await releaseUnusedPermissions();
  }

  const settingControls = {
    intercept: ["interceptDownloads", "checked"],
    skip: ["skipTypes", "value"],
    menu: ["showContextMenu", "checked"],
    minSize: ["minSizeMB", "value"],
  };
  for (const [control, [setting, property]] of Object.entries(settingControls)) {
    if (!els[control]) continue;
    // Mark the control touched as soon as the user edits it, so a slow
    // initial load cannot overwrite typed text before blur fires change.
    els[control].addEventListener("input", () => touched.add(control));
    els[control].addEventListener("change", async () => {
      touched.add(control);
      const value = els[control][property];
      const saved = await save(setting, value);
      if (saved) {
        // Record what normalization persisted, not the raw control value, and
        // show it back so a clamped number cannot misrepresent storage.
        const normalized = normalizeSettings({ ...SHARED_DEFAULTS, [setting]: value });
        stored[setting] = normalized[setting];
        const shown = property === "value" ? String(normalized[setting]) : normalized[setting];
        if (els[control][property] !== shown) {
          els[control][property] = shown;
        }
      } else {
        // The write did not land: show the value storage still has.
        els[control][property] = stored[setting];
      }
      return saved;
    });
  }
  els.detect.addEventListener("change", onDetectChange);
  load().catch(() => flashStatus("Could not load settings", true));
  return els;
}

// --- Pairing with Grab -------------------------------------------------------
// The pairing secret is stored in extension-origin IndexedDB, never in an
// extension storage area exposed to content-script contexts.

/// Load or migrate the per-machine pairing secret.
async function loadPairingCode() {
  return loadPairingSecret();
}

/// Store a code ("" clears it). Notify the worker without sending the code:
/// it reads the new value from extension-origin storage after this write.
async function savePairingCode(raw) {
  const code = normalizePairingCode(raw);
  if (code !== "" && !SHARED_PAIRING_CODE_RE.test(code)) return false;
  await savePairingSecret(code);
  try {
    const notification = chrome.runtime.sendMessage({
      type: "grab-pairing-secret-changed",
    });
    if (notification && typeof notification.catch === "function") {
      notification.catch(() => {});
    }
  } catch {
    // The persisted code remains available to the next worker status check.
  }
  return true;
}
