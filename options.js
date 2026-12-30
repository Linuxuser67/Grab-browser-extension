// Options page: reflects chrome.storage.sync and saves on change.
// bindSettingsForm, loadPairingCode, savePairingCode, releaseUnusedPermissions
// come from settings.js; SHARED_PAGE_ORIGINS from shared.js.

bindSettingsForm(document);

const pairingEl = document.getElementById("pairingCode");
const pairingRevealEl = document.getElementById("togglePairingVisibility");
const pairingBtn = document.getElementById("savePairing");
const pairingStatusEl = document.getElementById("pairingStatus");
const forwardCookiesEl = document.getElementById("forwardCookies");
const forwardCookiesStatusEl = document.getElementById("forwardCookiesStatus");

const COOKIE_ACCESS_STATUS_MESSAGES = new Map([
  ["granted", "Cookie access is granted."],
  ["denied", "Cookie access is not granted, so handoffs are URL-only."],
  ["unknown", "Cookie permission status is unavailable."],
]);

let pairingStatusRevision = 0;
// Bumped whenever the user changes the toggle, so a slow initial read cannot
// overwrite their choice.
let forwardCookiesRevision = 0;

function showPairingStatus(text) {
  pairingStatusEl.textContent = text;
}

function invalidatePairingStatus() {
  pairingStatusRevision += 1;
  return pairingStatusRevision;
}

function isCurrentPairingOperation(revision, code) {
  return (
    revision === pairingStatusRevision &&
    normalizePairingCode(pairingEl.value) === code
  );
}

/// The background worker runs the same nonce/HMAC handshake used before a
/// paired handoff. A saved or well-formed code alone is never "Verified".
async function verifySavedPairing(code, cookieAccessStatus, revision) {
  // A worker that is restarting or gone must not leave this page waiting.
  const reply = await sendMessageWithTimeout({ type: "grab-status", force: true });

  if (!isCurrentPairingOperation(revision, code)) return;

  // Protect against the code being changed from another Options page while
  // the handshake was in flight.
  let storedCode;
  try {
    storedCode = normalizePairingCode(await loadPairingCode());
  } catch {
    if (isCurrentPairingOperation(revision, code)) {
      showPairingStatus("Saved, but verification status is unavailable.");
    }
    return;
  }

  if (!isCurrentPairingOperation(revision, code)) return;
  if (storedCode !== code) {
    showPairingStatus("Pairing code changed elsewhere; reload before verifying.");
    return;
  }

  if (reply && reply.state === "verified") {
    // Read the toggle after the handshake: the user may have changed it while
    // verification was pending, and the status must reflect the stored value.
    const forwardCookies = await loadForwardCookies();
    if (!isCurrentPairingOperation(revision, code)) return;
    const authInfoConsent = await hasAuthenticationInfoConsent();
    if (!isCurrentPairingOperation(revision, code)) return;
    const cookieStatus = !authInfoConsent
      ? "Firefox authentication-information consent is not granted, so handoffs are URL-only."
      : forwardCookies
        ? COOKIE_ACCESS_STATUS_MESSAGES.get(cookieAccessStatus) ?? "Cookie permission status is unavailable."
        : "Cookie forwarding is off, so handoffs stay URL-only.";
    showPairingStatus(`Verified — Grab recognizes this code. ${cookieStatus}`);
  } else if (reply && reply.state === "unverified") {
    showPairingStatus(
      "Saved, but not verified — Grab could not prove this pairing code.",
    );
  } else if (reply && reply.state === "down") {
    showPairingStatus(
      "Saved, but Grab is not reachable; verification is pending.",
    );
  } else {
    showPairingStatus("Saved, but verification status is unavailable.");
  }
}

async function loadPairing() {
  // Capture the revision before storage access. If the user starts editing
  // before the asynchronous read completes, don't overwrite their input.
  const revision = invalidatePairingStatus();
  let code;
  try {
    code = normalizePairingCode(await loadPairingCode());
  } catch {
    if (revision === pairingStatusRevision) {
      showPairingStatus("Could not load the saved pairing code.");
    }
    return;
  }
  if (revision !== pairingStatusRevision) return;

  pairingEl.value = code;
  if (!code) {
    showPairingStatus("Not paired: no cookies sent");
    return;
  }
  if (!SHARED_PAIRING_CODE_RE.test(code)) {
    showPairingStatus("Saved code has an invalid format; enter it again.");
    return;
  }

  showPairingStatus("Saved; verifying with Grab…");
  const cookieAccessStatus = await hasCookiePermission();
  if (!isCurrentPairingOperation(revision, code)) return;
  await verifySavedPairing(code, cookieAccessStatus, revision);
}

/// Save a code (or unpair when empty), request cookie access when sharing is
/// already on, then ask the background worker to verify the saved code.
async function savePairing() {
  const revision = invalidatePairingStatus();
  pairingEl.removeAttribute("aria-invalid");
  const code = normalizePairingCode(pairingEl.value);

  if (code === "") {
    let saved = false;
    try {
      saved = await savePairingCode("");
    } catch {
      saved = false;
    }
    if (!saved) {
      // The clear never landed: still paired, so keep its permissions and
      // say the saved code is unchanged instead of claiming an unpair.
      if (isCurrentPairingOperation(revision, "")) {
        pairingEl.setAttribute("aria-invalid", "true");
        showPairingStatus("Could not clear the saved pairing code.");
      }
      return;
    }
    // Always revoke cookie access when unpairing, even if the input is edited
    // again while the storage operation is in flight. Page access goes too
    // unless video detection still uses it.
    await releaseUnusedPermissions();
    if (isCurrentPairingOperation(revision, "")) {
      pairingEl.value = "";
      showPairingStatus("Not paired: no cookies sent");
    }
    return;
  }

  // Validate synchronously so an invalid code never opens a permission prompt.
  if (!SHARED_PAIRING_CODE_RE.test(code)) {
    if (revision === pairingStatusRevision) {
      pairingEl.setAttribute("aria-invalid", "true");
      showPairingStatus("That isn't a pairing code (64 hexadecimal characters).");
    }
    return;
  }

  // Cookie sharing is opt-in: ask for cookie access at pairing time only when
  // the forwarding toggle is already on. The toggle's own change handler asks
  // when it is turned on. Start the request before the first await: Firefox
  // requires the permission API call itself to remain in the Save click's
  // user-gesture stack, so the toggle is read synchronously from the DOM.
  let cookiePermissionRequest = Promise.resolve(false);
  if (forwardCookiesEl.checked === true) {
    try {
      cookiePermissionRequest = Promise.resolve(chrome.permissions.request({
        permissions: ["cookies"],
        origins: SHARED_PAGE_ORIGINS,
      })).catch(() => false);
    } catch {
      // The permission API is optional in browsers that do not expose it.
    }
  }

  let saved = false;
  try {
    saved = await savePairingCode(code);
  } catch {
    // The permission request has its own rejection handler; a storage failure
    // must not leave an unhandled permission promise behind.
  }
  if (!saved) {
    // The permission prompt starts before storage to preserve Firefox's user
    // gesture. If storage fails, wait for its decision and release any access
    // that was granted without a saved pairing code.
    await cookiePermissionRequest;
    await releaseUnusedPermissions();
    if (revision === pairingStatusRevision) {
      pairingEl.setAttribute("aria-invalid", "true");
      showPairingStatus("Could not save the pairing code.");
    }
    return;
  }

  if (!isCurrentPairingOperation(revision, code)) return;
  pairingEl.value = code;
  showPairingStatus("Saved; verifying with Grab…");

  // The code can still be verified if the user declines or the browser
  // rejects the optional prompt; handoffs then remain URL-only.
  try {
    await cookiePermissionRequest;
  } catch {
    // Permission state is re-read below and fails closed for cookie forwarding.
  }
  if (!isCurrentPairingOperation(revision, code)) return;

  const cookieAccessStatus = await hasCookiePermission();
  await verifySavedPairing(code, cookieAccessStatus, revision);
}

pairingEl.addEventListener("input", () => {
  invalidatePairingStatus();
  pairingEl.removeAttribute("aria-invalid");
  showPairingStatus("Unsaved changes — save to verify or unpair.");
});

// The pairing code is a long-lived secret: keep it masked unless the user
// explicitly asks to see it.
let pairingVisible = false;
pairingRevealEl.addEventListener("click", () => {
  pairingVisible = !pairingVisible;
  pairingEl.type = pairingVisible ? "text" : "password";
  pairingRevealEl.setAttribute(
    "aria-label",
    pairingVisible ? "Hide pairing code" : "Show pairing code",
  );
  pairingRevealEl.textContent = pairingVisible ? "Hide" : "Show";
});

pairingBtn.addEventListener("click", savePairing);

/// The cookie-forwarding toggle is stored beside the pairing code and is
/// independent of it: pairing, unpairing and the code itself never change it.
async function loadForwardCookiesToggle() {
  const revision = forwardCookiesRevision;
  const enabled = await loadForwardCookies();
  if (revision !== forwardCookiesRevision) return;
  if (enabled && !(await hasAuthenticationInfoConsent())) {
    if (revision !== forwardCookiesRevision) return;
    forwardCookiesEl.checked = false;
    try {
      await saveForwardCookies(false);
    } catch {
      forwardCookiesStatusEl.textContent = "Could not disable cookie forwarding until Firefox consent is granted.";
      return;
    }
    if (revision !== forwardCookiesRevision) return;
    forwardCookiesStatusEl.textContent =
      "Cookie forwarding was disabled because Firefox requires renewed authentication-information consent. Turn it on to review and grant consent.";
    return;
  }
  if (revision === forwardCookiesRevision) forwardCookiesEl.checked = enabled;
}

forwardCookiesEl.addEventListener("change", async () => {
  const revision = ++forwardCookiesRevision;
  const isCurrent = () => revision === forwardCookiesRevision;
  const enabled = forwardCookiesEl.checked;

  if (!enabled) {
    try {
      await saveForwardCookies(false);
    } catch {
      if (isCurrent()) {
        forwardCookiesEl.checked = true;
        forwardCookiesStatusEl.textContent = "Could not save this setting.";
      }
      return;
    }
    if (!isCurrent()) return;
    forwardCookiesStatusEl.textContent =
      "Cookie forwarding is off; handoffs stay URL-only.";
    return;
  }

  // Start both permission prompts before the first await so Firefox sees the
  // original checkbox gesture. Its data_collection request must be separate
  // from optional permissions/origins.
  const authenticationInfoRequest = requestAuthenticationInfoConsent();
  let cookiePermissionRequest = Promise.resolve(true);
  if (typeof chrome.permissions?.request === "function") {
    try {
      cookiePermissionRequest = Promise.resolve(chrome.permissions.request({
        permissions: ["cookies"],
        origins: SHARED_PAGE_ORIGINS,
      })).then(Boolean, () => false);
    } catch {
      cookiePermissionRequest = Promise.resolve(false);
    }
  }
  let authenticationInfoGranted = false;
  let cookiePermissionGranted = false;
  try {
    [authenticationInfoGranted, cookiePermissionGranted] = await Promise.all([
      authenticationInfoRequest,
      cookiePermissionRequest,
    ]);
  } catch {
    authenticationInfoGranted = false;
    cookiePermissionGranted = false;
  }
  if (!isCurrent()) return;
  if (!authenticationInfoGranted) {
    forwardCookiesEl.checked = false;
    forwardCookiesStatusEl.textContent =
      "Firefox authentication-information consent was not granted, so handoffs are URL-only.";
    return;
  }
  if (!cookiePermissionGranted) {
    forwardCookiesEl.checked = false;
    forwardCookiesStatusEl.textContent =
      "Cookie access was not granted, so handoffs are URL-only.";
    return;
  }

  try {
    await saveForwardCookies(true);
  } catch {
    if (isCurrent()) {
      forwardCookiesEl.checked = false;
      forwardCookiesStatusEl.textContent = "Could not save this setting.";
    }
    return;
  }
  if (!isCurrent()) return;

  // Re-read both grants after saving: either may have changed while the
  // permission prompt was open.
  const [access, authenticationInfoGrantedNow] = await Promise.all([
    hasCookiePermission(),
    hasAuthenticationInfoConsent(),
  ]);
  if (!isCurrent()) return;
  if (!authenticationInfoGrantedNow) {
    forwardCookiesEl.checked = false;
    await saveForwardCookies(false).catch(() => {});
    forwardCookiesStatusEl.textContent =
      "Firefox authentication-information consent is not granted, so handoffs are URL-only.";
    return;
  }
  forwardCookiesStatusEl.textContent =
    access === "granted"
      ? "Cookie forwarding is on."
      : access === "denied"
        ? "Cookie forwarding is on, but cookie access is not granted, so handoffs are URL-only."
        : "Cookie forwarding is on; cookie permission status is unavailable.";
});

loadPairing();
loadForwardCookiesToggle();
