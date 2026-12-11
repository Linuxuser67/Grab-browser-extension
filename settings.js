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

/// Dynamic content-script registration also needs the optional scripting
/// permission. Installs that enabled video detection before it became optional
/// have webRequest but not scripting, so check both.
async function hasVideoScripting() {
  try {
    return await chrome.permissions.contains({ permissions: ["scripting"] });
  } catch {
    return false;
  }
}

/// Unregister the persisted video content scripts while the worker still holds
/// the scripting permission. Resolves false when the worker cannot confirm, so
/// the caller keeps the permission for a later cleanup.
async function syncVideoScriptInWorker() {
  try {
    const reply = await chrome.runtime.sendMessage({ type: "grab-sync-video-script" });
    return !!(reply && reply.ok);
  } catch {
    return false;
  }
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
  // no page access (or no scripting) detects nothing, so it must not keep
  // all-site access granted after unpairing.
  const videoOn =
    settings.detectVideos !== false &&
    (await hasVideoAccess()) &&
    (await hasVideoScripting());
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
/// `options.deferPermissionPrompt` (popup): a permission prompt closes a
/// browser-action popup, so the popup hands the request to the Options page
/// instead of asking itself.
function bindSettingsForm(doc, options = {}) {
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

  async function load() {
    const settings = await getSettings();
    els.intercept.checked = settings.interceptDownloads;
    els.skip.value = settings.skipTypes;
    els.menu.checked = settings.showContextMenu;
    // "On" with no page access (or no scripting) detects nothing: show it off.
    const access =
      (await hasVideoAccess()) && (await hasVideoScripting());
    els.detect.checked = settings.detectVideos !== false && access;
    if (settings.detectVideos !== false && !access) {
      setDetectNote("Needs access to web pages. Turn on to grant it.");
    }
    els.minSize.value = settings.minSizeMB;
  }

  async function save(key, value) {
    try {
      await saveSetting(key, value);
    } catch {
      flashStatus("Could not save settings", true);
      return false;
    }
    // Populate the live region only after a save so it does not announce
    // "Saved" when the popup or Options page first opens.
    flashStatus("Saved", false);
    return true;
  }

  async function onDetectChange() {
    if (els.detect.checked) {
      setDetectNote("");
      if (options.deferPermissionPrompt) {
        // Popup: never prompt here (the prompt would close the popup).
        if (!(await hasVideoAccess()) || !(await hasVideoScripting())) {
          els.detect.checked = false;
          setDetectNote("Opening Options to grant access to web pages.");
          chrome.runtime.openOptionsPage();
          return;
        }
      } else if (!(await requestVideoAccess())) {
        // Nothing awaited before the request: the change event's gesture holds.
        els.detect.checked = false;
        setDetectNote("Access to web pages was not granted, so video detection stays off.");
      }
      await save("detectVideos", els.detect.checked);
      return;
    }
    if (!(await save("detectVideos", false))) return;
    await releaseUnusedPermissions();
  }

  const settingControls = {
    intercept: ["interceptDownloads", "checked"],
    skip: ["skipTypes", "value"],
    menu: ["showContextMenu", "checked"],
    minSize: ["minSizeMB", "value"],
  };
  for (const [control, [setting, property]] of Object.entries(settingControls)) {
    els[control].addEventListener("change", () => save(setting, els[control][property]));
  }
  els.detect.addEventListener("change", onDetectChange);
  load().catch(() => flashStatus("Could not load settings", true));
  return els;
}

// --- Pairing with Grab -------------------------------------------------------
// The pairing code is a secret for this machine's Grab, so it is kept in local
// storage (never sync) and is not part of normalizeSettings().

/// A malformed stored code counts as unpaired, matching getPairingCode() in
/// handoff.js, so releaseUnusedPermissions() can drop cookie access.
async function loadPairingCode() {
  const { pairingCode } = await chrome.storage.local.get({ pairingCode: "" });
  const code = normalizePairingCode(pairingCode);
  return SHARED_PAIRING_CODE_RE.test(code) ? code : "";
}

/// Store a code ("" clears it). Returns false for a malformed code.
async function savePairingCode(raw) {
  const code = normalizePairingCode(raw);
  if (code !== "" && !SHARED_PAIRING_CODE_RE.test(code)) return false;
  await chrome.storage.local.set({ pairingCode: code });
  return true;
}
