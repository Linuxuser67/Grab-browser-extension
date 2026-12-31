// Focused tests for the Options page's pairing-status state machine.
// Run with: node --test test/*.test.js
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const OPTIONS_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "options.js"),
  "utf8",
);
const SHARED_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "shared.js"),
  "utf8",
);
const SETTINGS_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "settings.js"),
  "utf8",
);
const VALID_CODE = "ab".repeat(32);

function makeElement(id) {
  return {
    id,
    value: "",
    // Undefined, not false: a test that waits for `checked === false` must
    // prove the stored setting was actually applied.
    checked: undefined,
    textContent: "",
    attributes: new Map(),
    listeners: new Map(),
    addEventListener(type, callback) {
      this.listeners.set(type, callback);
    },
    removeAttribute(name) {
      this.attributes.delete(name);
    },
    setAttribute(name, value) {
      this.attributes.set(name, value);
    },
  };
}

function makeOptions({
  storedCode = VALID_CODE,
  forwardCookies = true,
  cookiePermission = true,
  containsResult,
  delayInitialLoad = false,
  delayToggleLoad = false,
  failSavePairing = false,
  delayPermissionRequest = false,
  timeoutImmediately = false,
  firefox = false,
  authenticationInfoPermission = false,
} = {}) {
  const elements = new Map();
  const pendingMessages = [];
  const timeouts = [];
  let savedCode = storedCode;
  let initialReadStartedResolve;
  let releaseInitialRead;
  let initialReadConsumed = false;
  const initialReadStarted = new Promise((resolve) => {
    initialReadStartedResolve = resolve;
  });
  const initialReadGate = delayInitialLoad
    ? new Promise((resolve) => {
        releaseInitialRead = resolve;
      })
    : null;
  let toggleReadStartedResolve;
  let releaseToggleRead;
  let toggleReadConsumed = false;
  const toggleReadStarted = new Promise((resolve) => {
    toggleReadStartedResolve = resolve;
  });
  const toggleReadGate = delayToggleLoad
    ? new Promise((resolve) => {
        releaseToggleRead = resolve;
      })
    : null;

  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
  };

  const requests = [];
  const permissionGestures = [];
  let permissionRequestStartedResolve;
  const permissionRequestStarted = new Promise((resolve) => {
    permissionRequestStartedResolve = resolve;
  });
  let releasePermissionRequest;
  const permissionRequestGate = delayPermissionRequest
    ? new Promise((resolve) => {
        releasePermissionRequest = resolve;
      })
    : null;
  let userGestureActive = false;
  let dataCollectionConsentGranted = authenticationInfoPermission;
  let releaseCalls = 0;
  // Local storage holds the pairing code and the cookie-forwarding toggle.
  const local = { pairingCode: storedCode, forwardCookies };
  const chrome = {
    runtime: {
      sendMessage(message) {
        return new Promise((resolve, reject) => {
          pendingMessages.push({ message, resolve, reject });
        });
      },
    },
    permissions: {
      request: async (query) => {
        requests.push(query);
        permissionGestures.push(userGestureActive);
        permissionRequestStartedResolve();
        if (permissionRequestGate) await permissionRequestGate;
        return cookiePermission;
      },
      contains: async () => (containsResult === undefined ? cookiePermission : containsResult),
      remove: async () => true,
    },
    storage: {
      local: {
        get: async (defaults) => {
          // Snapshot before waiting: a delayed read must deliver the value it
          // found when it started, like a slow real storage call.
          const result = { ...defaults, ...local };
          if (
            delayToggleLoad &&
            defaults &&
            Object.hasOwn(defaults, "forwardCookies") &&
            !toggleReadConsumed
          ) {
            toggleReadConsumed = true;
            toggleReadStartedResolve();
            await toggleReadGate;
          }
          return result;
        },
        set: async (obj) => Object.assign(local, obj),
      },
    },
  };

  const browser = firefox ? {
    runtime: { getBrowserInfo: async () => ({ name: "Firefox" }) },
    permissions: {
      request: async (query) => {
        requests.push(query);
        permissionGestures.push(userGestureActive);
        permissionRequestStartedResolve();
        if (permissionRequestGate) await permissionRequestGate;
        if (
          Array.isArray(query?.data_collection) &&
          query.data_collection.includes("authenticationInfo")
        ) {
          dataCollectionConsentGranted =
            authenticationInfoPermission && cookiePermission;
          return authenticationInfoPermission && cookiePermission;
        }
        return false;
      },
      getAll: async () => ({
        data_collection: dataCollectionConsentGranted
          ? ["authenticationInfo"]
          : [],
      }),
    },
  } : undefined;

  const normalizePairingCode = (raw) =>
    String(raw || "").replaceAll(" ", "").replaceAll("\n", "").replaceAll("\t", "").toLowerCase();
  const pairingCodePattern = /^[0-9a-f]{64}$/;
  const context = vm.createContext({
    document,
    chrome,
    browser,
    // Real timeout unless a test wants to fire the deadline by hand.
    setTimeout: timeoutImmediately
      ? (fn) => timeouts.push(fn)
      : setTimeout,
    clearTimeout: timeoutImmediately ? () => {} : clearTimeout,
  });

  // shared.js holds the storage helpers both the page and the worker use.
  vm.runInContext(SHARED_SOURCE, context, { filename: "shared.js" });
  // The page loads settings.js before options.js: run it for the real
  // sendMessageWithTimeout (and friends), then swap in the stubs these tests
  // use to control storage timing and count cleanup calls.
  vm.runInContext(SETTINGS_SOURCE, context, { filename: "settings.js" });
  Object.assign(context, {
    async releaseUnusedPermissions() {
      releaseCalls += 1;
    },
    bindSettingsForm() {},
    async loadPairingCode() {
      if (delayInitialLoad && !initialReadConsumed) {
        initialReadConsumed = true;
        initialReadStartedResolve();
        await initialReadGate;
      }
      return savedCode;
    },
    async savePairingCode(raw) {
      if (failSavePairing) throw new Error("storage unavailable");
      const code = normalizePairingCode(raw);
      if (code !== "" && !pairingCodePattern.test(code)) return false;
      savedCode = code;
      return true;
    },
  });
  vm.runInContext(OPTIONS_SOURCE, context, { filename: "options.js" });

  return {
    elements,
    pendingMessages,
    initialReadStarted,
    releaseInitialRead,
    toggleReadStarted,
    releaseToggleRead,
    permissionRequestStarted,
    releasePermissionRequest,
    local,
    get savedCode() {
      return savedCode;
    },
    requests,
    permissionGestures,
    setUserGestureActive(active) {
      userGestureActive = active;
    },
    get releaseCalls() {
      return releaseCalls;
    },
    fireTimeouts() {
      timeouts.splice(0).forEach((fire) => fire());
    },
  };
}

async function waitFor(predicate, message) {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message || "Timed out waiting for Options page state");
}


test("typing before the initial storage read completes is not overwritten", async () => {
  const ui = makeOptions({ delayInitialLoad: true });
  const codeInput = ui.elements.get("pairingCode");
  const status = ui.elements.get("pairingStatus");
  const editedCode = "cd".repeat(32);

  await ui.initialReadStarted;
  codeInput.value = editedCode;
  codeInput.listeners.get("input")();
  ui.releaseInitialRead();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(codeInput.value, editedCode);
  assert.equal(status.textContent, "Unsaved changes — save to verify or unpair.");
  assert.equal(ui.pendingMessages.length, 0, "an edited code must not be verified before saving");
});

test("saved code stays pending until the background worker verifies it", async () => {
  const ui = makeOptions();
  const status = ui.elements.get("pairingStatus");

  await waitFor(() => ui.pendingMessages.length === 1, "handshake message was not sent");
  assert.equal(ui.pendingMessages[0].message.type, "grab-status");
  assert.equal(status.textContent, "Saved; verifying with Grab…");
  assert.notEqual(status.textContent, "Verified");

  ui.pendingMessages[0].resolve({ state: "verified" });
  await waitFor(() => status.textContent.startsWith("Verified"));

  assert.equal(
    status.textContent,
    "Verified — Grab recognizes this code. Cookie access is granted.",
  );
});

test("a failed proof never labels the code Verified", async () => {
  const ui = makeOptions();
  const status = ui.elements.get("pairingStatus");

  await waitFor(() => ui.pendingMessages.length === 1);
  ui.pendingMessages[0].resolve({ state: "unverified" });
  await waitFor(() => status.textContent.startsWith("Saved, but not verified"));

  assert.match(status.textContent, /could not prove this pairing code/i);
  assert.equal(status.textContent.startsWith("Verified"), false);
});

test("an unreachable Grab remains Saved but not Verified", async () => {
  const ui = makeOptions();
  const status = ui.elements.get("pairingStatus");

  await waitFor(() => ui.pendingMessages.length === 1);
  ui.pendingMessages[0].resolve({ state: "down" });
  await waitFor(() => status.textContent.includes("not reachable"));

  assert.equal(status.textContent.startsWith("Verified"), false);
});

test("editing the code invalidates a pending successful handshake", async () => {
  const ui = makeOptions();
  const codeInput = ui.elements.get("pairingCode");
  const status = ui.elements.get("pairingStatus");

  await waitFor(() => ui.pendingMessages.length === 1);
  codeInput.value = "cd".repeat(32);
  codeInput.listeners.get("input")();
  assert.equal(status.textContent, "Unsaved changes — save to verify or unpair.");

  ui.pendingMessages[0].resolve({ state: "verified" });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(status.textContent, "Unsaved changes — save to verify or unpair.");
  assert.equal(status.textContent.startsWith("Verified"), false);
});

test("saving a new code shows Saved first and then the verification result", async () => {
  const ui = makeOptions({ storedCode: "", cookiePermission: false });
  const codeInput = ui.elements.get("pairingCode");
  const saveButton = ui.elements.get("savePairing");
  const status = ui.elements.get("pairingStatus");

  await waitFor(() => status.textContent === "Not paired: no cookies sent");
  codeInput.value = VALID_CODE.toUpperCase();
  codeInput.listeners.get("input")();

  const savePromise = saveButton.listeners.get("click")();
  await waitFor(() => ui.pendingMessages.length === 1, "saved code was not checked");
  assert.equal(ui.savedCode, VALID_CODE);
  assert.equal(status.textContent, "Saved; verifying with Grab…");

  ui.pendingMessages[0].resolve({ state: "verified" });
  await savePromise;

  assert.equal(
    status.textContent,
    "Verified — Grab recognizes this code. Cookie access is not granted, so handoffs are URL-only.",
  );
});

test("pairing asks for the cookies permission together with page access", async () => {
  const ui = makeOptions({ storedCode: "", cookiePermission: true });
  const codeInput = ui.elements.get("pairingCode");
  const status = ui.elements.get("pairingStatus");
  await waitFor(() => status.textContent === "Not paired: no cookies sent");
  codeInput.value = VALID_CODE;
  codeInput.listeners.get("input")();

  ui.setUserGestureActive(true);
  const savePromise = ui.elements.get("savePairing").listeners.get("click")();
  ui.setUserGestureActive(false);
  await waitFor(() => ui.pendingMessages.length === 1, "saved code was not checked");
  ui.pendingMessages[0].resolve({ state: "verified" });
  await savePromise;

  assert.deepEqual(ui.permissionGestures, [true], "Firefox permission request must run inside the click gesture");

  // cookies.getAll only works for sites the extension can access, so both are
  // requested in one prompt; neither is requested at install time.
  // The page runs in a separate vm realm; compare plain JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(ui.requests)), [
    { permissions: ["cookies"], origins: ["http://*/*", "https://*/*"] },
  ]);
});

test("the cookie-forwarding toggle shows the stored setting and saves changes", async () => {
  const ui = makeOptions({ forwardCookies: false });
  const toggle = ui.elements.get("forwardCookies");

  await waitFor(() => toggle.checked === false, "the stored setting was not applied");
  assert.equal(ui.local.forwardCookies, false);
  assert.equal(ui.savedCode, VALID_CODE, "the pairing code is untouched");

  toggle.checked = true;
  await toggle.listeners.get("change")();
  assert.equal(ui.local.forwardCookies, true);
  assert.equal(ui.savedCode, VALID_CODE, "the toggle must not touch the pairing code");
});

test("the cookie-forwarding toggle works without a pairing code", async () => {
  const ui = makeOptions({ storedCode: "", forwardCookies: true });
  const toggle = ui.elements.get("forwardCookies");

  await waitFor(() => toggle.checked === true, "the toggle did not load");
  toggle.checked = false;
  await toggle.listeners.get("change")();
  assert.equal(ui.local.forwardCookies, false);
  assert.equal(ui.savedCode, "");
});

test("a toggle change before the stored value loads is not overwritten", async () => {
  const ui = makeOptions({ forwardCookies: false, delayToggleLoad: true });
  const toggle = ui.elements.get("forwardCookies");

  await ui.toggleReadStarted;
  toggle.checked = true;
  await toggle.listeners.get("change")();
  ui.releaseToggleRead();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(toggle.checked, true, "the user's choice wins over the stale read");
  assert.equal(ui.local.forwardCookies, true);
});

test("unpairing and re-pairing leave the toggle alone", async () => {
  const ui = makeOptions({ storedCode: VALID_CODE, forwardCookies: false });
  const toggle = ui.elements.get("forwardCookies");
  const codeInput = ui.elements.get("pairingCode");
  const save = ui.elements.get("savePairing");
  await waitFor(() => toggle.checked === false, "the stored setting was not applied");
  ui.pendingMessages[0].resolve({ state: "verified" });

  codeInput.value = "";
  codeInput.listeners.get("input")();
  await save.listeners.get("click")();
  assert.equal(ui.savedCode, "");
  assert.equal(ui.local.forwardCookies, false, "unpairing keeps the toggle");

  codeInput.value = VALID_CODE;
  codeInput.listeners.get("input")();
  const pairing = save.listeners.get("click")();
  await waitFor(() => ui.pendingMessages.length === 2, "re-pairing was not verified");
  ui.pendingMessages[1].resolve({ state: "verified" });
  await pairing;

  assert.equal(ui.savedCode, VALID_CODE);
  assert.equal(ui.local.forwardCookies, false, "pairing keeps the toggle");
  assert.equal(toggle.checked, false);
});

test("a toggle change during pairing verification refreshes the cookie status", async () => {
  const ui = makeOptions({ forwardCookies: true });
  const toggle = ui.elements.get("forwardCookies");
  const status = ui.elements.get("pairingStatus");

  await waitFor(() => ui.pendingMessages.length === 1, "the saved code was not verified");
  toggle.checked = false;
  await toggle.listeners.get("change")();
  ui.pendingMessages[0].resolve({ state: "verified" });

  await waitFor(() => status.textContent.startsWith("Verified"));
  assert.match(status.textContent, /Cookie forwarding is off/);
});

test("a failed pairing save releases a permission granted by its pending prompt", async () => {
  const ui = makeOptions({
    storedCode: "",
    cookiePermission: true,
    failSavePairing: true,
    delayPermissionRequest: true,
  });
  const codeInput = ui.elements.get("pairingCode");
  const saveButton = ui.elements.get("savePairing");

  await waitFor(() => ui.elements.get("pairingStatus").textContent === "Not paired: no cookies sent");
  codeInput.value = VALID_CODE;
  codeInput.listeners.get("input")();

  const savePromise = saveButton.listeners.get("click")();
  await ui.permissionRequestStarted;
  assert.equal(ui.releaseCalls, 0, "cleanup waits until the permission prompt has settled");

  ui.releasePermissionRequest();
  await savePromise;

  assert.equal(ui.savedCode, "", "the failed storage write did not pair the extension");
  assert.equal(ui.releaseCalls, 1, "the newly granted but unused permission is released");
});

test("unpairing releases the optional permissions it no longer needs", async () => {
  const ui = makeOptions({ storedCode: VALID_CODE });
  const codeInput = ui.elements.get("pairingCode");
  const status = ui.elements.get("pairingStatus");
  await waitFor(() => ui.pendingMessages.length === 1);
  ui.pendingMessages[0].resolve({ state: "verified" });
  await waitFor(() => status.textContent.startsWith("Verified"));

  codeInput.value = "";
  codeInput.listeners.get("input")();
  await ui.elements.get("savePairing").listeners.get("click")();

  assert.equal(ui.savedCode, "");
  assert.equal(ui.releaseCalls, 1);
  assert.equal(status.textContent, "Not paired: no cookies sent");
});

test("a failed unpair save keeps the pairing and its permissions, and says so", async () => {
  const ui = makeOptions({ storedCode: VALID_CODE, failSavePairing: true });
  const codeInput = ui.elements.get("pairingCode");
  const status = ui.elements.get("pairingStatus");
  await waitFor(() => ui.pendingMessages.length === 1, "the saved code was not verified");
  ui.pendingMessages[0].resolve({ state: "verified" });
  await waitFor(() => status.textContent.startsWith("Verified"));

  codeInput.value = "";
  codeInput.listeners.get("input")();
  await ui.elements.get("savePairing").listeners.get("click")();

  assert.equal(ui.savedCode, VALID_CODE, "the failed clear did not unpair");
  assert.equal(ui.releaseCalls, 0, "permissions are not released while still paired");
  assert.match(status.textContent, /Could not clear/);
});

test("automatic interception warns that login-protected downloads may fail", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "options.html"), "utf8");
  const settingStart = html.indexOf('<div class="setting">', html.indexOf("<legend>Downloads</legend>"));
  const settingEnd = html.indexOf("</div>", settingStart);
  assert.ok(settingStart >= 0 && settingEnd > settingStart, "the interception setting is present");
  const setting = html.slice(settingStart, settingEnd);
  assert.match(
    setting,
    /Grab fetches the file separately after accepting the URL/i,
    "the warning explains that acceptance is not a completed download",
  );
  assert.match(
    setting,
    /login-protected downloads can fail when browser cookies are not forwarded or a required cookie is unavailable/i,
    "the warning explains why authenticated downloads may fail",
  );
  assert.match(
    setting,
    /Keep interception off for protected downloads and use the browser's normal download/i,
    "the warning gives a safe fallback",
  );
});

test("automatic interception explains that pairing is required", () => {
  const optionsHtml = fs.readFileSync(
    path.join(__dirname, "..", "options.html"),
    "utf8",
  );
  assert.ok(optionsHtml.includes('id="interceptDownloads"'));
  assert.ok(optionsHtml.includes("Automatic interception requires pairing with Grab; while"));
  assert.ok(optionsHtml.includes("unpaired, downloads stay in the browser."));
});

test("the pairing code markup is masked with an accessible reveal toggle", () => {
  const optionsHtml = fs.readFileSync(
    path.join(__dirname, "..", "options.html"),
    "utf8",
  );
  const input = optionsHtml.match(/<input[^>]*id="pairingCode"[^>]*>/s);
  assert.ok(input, "pairing code input is missing");
  assert.match(input[0], /type="password"/);
  assert.doesNotMatch(input[0], /type="text"/);
  assert.match(input[0], /autocomplete="off"/);
  assert.match(input[0], /spellcheck="false"/);

  const toggle = optionsHtml.match(/<button[^>]*id="togglePairingVisibility"[^>]*>/s);
  assert.ok(toggle, "reveal toggle is missing");
  assert.match(toggle[0], /aria-controls="pairingCode"/);
  assert.doesNotMatch(toggle[0], /aria-pressed/);
  assert.match(toggle[0], /aria-label="Show pairing code"/);
});

test("the reveal toggle unmasks and re-masks the pairing code", () => {
  const ui = makeOptions();
  const codeInput = ui.elements.get("pairingCode");
  const reveal = ui.elements.get("togglePairingVisibility");
  assert.ok(reveal.listeners.has("click"), "the reveal toggle is not wired");

  reveal.listeners.get("click")();
  assert.equal(codeInput.type, "text");
  assert.equal(reveal.attributes.get("aria-label"), "Hide pairing code");
  assert.equal(reveal.textContent, "Hide");

  reveal.listeners.get("click")();
  assert.equal(codeInput.type, "password");
  assert.equal(reveal.attributes.get("aria-label"), "Show pairing code");
  assert.equal(reveal.textContent, "Show");
});

test("options page text starts at the line start, not centered, with short hints", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "options.html"), "utf8");
  assert.doesNotMatch(html, /margin:\s*\d+px\s+auto/, "options column must not be centered with auto margins");
  assert.match(html, /margin:\s*32px 24px/, "desktop options start at the inline-start margin");
  assert.doesNotMatch(html, /<p class="hint">\s*When on, downloads are cancelled/, "visible hint copy stays short");
  assert.doesNotMatch(html, /<p class="hint">\s*Offered qualities/, "visible hint copy stays short");
  assert.match(html, /title="[^"]*Blob and data URLs/, "full explanation is available on hover");
  assert.match(html, /title="[^"]*network requests/, "detection explanation is available on hover");
});

// --- Cookie-forwarding permission and worker deadline ----------------------

test("enabling cookie forwarding asks for the cookies permission from the change gesture", async () => {
  const ui = makeOptions({ forwardCookies: false, cookiePermission: true });
  const toggle = ui.elements.get("forwardCookies");
  await waitFor(() => toggle.checked === false, "the stored setting was not applied");

  ui.setUserGestureActive(true);
  toggle.checked = true;
  const changing = toggle.listeners.get("change")();
  ui.setUserGestureActive(false);
  await changing;

  assert.deepEqual(ui.permissionGestures, [true], "the permission request must stay in the change gesture");
  assert.deepEqual(JSON.parse(JSON.stringify(ui.requests)), [
    { permissions: ["cookies"], origins: ["http://*/*", "https://*/*"] },
  ]);
  assert.equal(ui.local.forwardCookies, true);
  assert.match(ui.elements.get("forwardCookiesStatus").textContent, /Cookie forwarding is on/);
});

test("denied cookie access reverts the forwarding toggle and warns", async () => {
  const ui = makeOptions({ forwardCookies: false, cookiePermission: false });
  const toggle = ui.elements.get("forwardCookies");
  await waitFor(() => toggle.checked === false, "the stored setting was not applied");

  toggle.checked = true;
  await toggle.listeners.get("change")();

  assert.equal(toggle.checked, false, "the toggle reflects the missing permission");
  assert.equal(ui.local.forwardCookies, false, "the setting was not saved as on");
  assert.match(ui.elements.get("forwardCookiesStatus").textContent, /not granted|URL-only/i);
});

test("the forwarding status does not claim success without cookie access", async () => {
  const ui = makeOptions({ forwardCookies: false, containsResult: false });
  const toggle = ui.elements.get("forwardCookies");
  await waitFor(() => toggle.checked === false, "the stored setting was not applied");

  toggle.checked = true;
  await toggle.listeners.get("change")();

  const status = ui.elements.get("forwardCookiesStatus").textContent;
  assert.equal(ui.local.forwardCookies, true);
  assert.doesNotMatch(status, /^Cookie forwarding is on\.$/);
  assert.match(status, /not granted|URL-only/i);
});

test("verification gives up when the worker never answers", async () => {
  const ui = makeOptions({ timeoutImmediately: true });
  const status = ui.elements.get("pairingStatus");

  await waitFor(() => ui.pendingMessages.length === 1, "handshake message was not sent");
  ui.fireTimeouts();
  await waitFor(() => /unavailable/.test(status.textContent), "the status never settled");

  assert.match(status.textContent, /verification status is unavailable/);
});

// --- Pairing requests cookie access only when forwarding is already on -----

describe("pairing permission scope", () => {
  test("pairing with cookie forwarding off saves the code without asking for cookie access", async () => {
    const ui = makeOptions({ storedCode: "", forwardCookies: false });
    const toggle = ui.elements.get("forwardCookies");
    const codeInput = ui.elements.get("pairingCode");

    await waitFor(() => toggle.checked === false, "the stored setting was not applied");
    codeInput.value = VALID_CODE;
    codeInput.listeners.get("input")();

    const savePromise = ui.elements.get("savePairing").listeners.get("click")();
    await waitFor(() => ui.pendingMessages.length === 1, "saved code was not checked");
    assert.equal(ui.savedCode, VALID_CODE);
    ui.pendingMessages[0].resolve({ state: "verified" });
    await savePromise;

    assert.deepEqual(ui.requests, [], "cookie access must not be requested while sharing is off");
    assert.deepEqual(ui.permissionGestures, [], "no permission prompt is opened while sharing is off");
    assert.equal(ui.local.forwardCookies, false, "pairing must not turn sharing on");
  });

  test("Firefox pairing with cookie forwarding on requests all grants in one click-gesture prompt", async () => {
    const ui = makeOptions({
      storedCode: "",
      forwardCookies: true,
      firefox: true,
      cookiePermission: true,
      authenticationInfoPermission: true,
    });
    const toggle = ui.elements.get("forwardCookies");
    const codeInput = ui.elements.get("pairingCode");

    await waitFor(() => toggle.checked === true, "the stored setting was not applied");
    codeInput.value = VALID_CODE;
    codeInput.listeners.get("input")();

    ui.setUserGestureActive(true);
    const savePromise = ui.elements.get("savePairing").listeners.get("click")();
    ui.setUserGestureActive(false);
    await waitFor(() => ui.pendingMessages.length === 1, "saved code was not checked");
    ui.pendingMessages[0].resolve({ state: "verified" });
    await savePromise;

    assert.deepEqual(ui.permissionGestures, [true], "Firefox permission request must run inside the click gesture");
    assert.deepEqual(JSON.parse(JSON.stringify(ui.requests)), [
      {
        permissions: ["cookies"],
        origins: ["http://*/*", "https://*/*"],
        data_collection: ["authenticationInfo"],
      },
    ], "cookie access, site access, and authentication consent are one atomic request");
  });

  test("enabling cookie forwarding still asks for cookie access", async () => {
    const ui = makeOptions({ forwardCookies: false, cookiePermission: true });
    const toggle = ui.elements.get("forwardCookies");
    await waitFor(() => toggle.checked === false, "the stored setting was not applied");

    ui.setUserGestureActive(true);
    toggle.checked = true;
    const changing = toggle.listeners.get("change")();
    ui.setUserGestureActive(false);
    await changing;

    assert.deepEqual(ui.permissionGestures, [true], "the toggle keeps its own in-gesture request");
    assert.equal(ui.requests.length, 1);
    assert.equal(ui.local.forwardCookies, true);
  });
});


test("existing Firefox cookie sharing is disabled until authenticationInfo consent is granted again", async () => {
  const ui = makeOptions({
    firefox: true,
    forwardCookies: true,
    authenticationInfoPermission: false,
  });
  await waitFor(
    () => ui.elements.get("forwardCookiesStatus").textContent.includes("Firefox"),
    "legacy sharing state did not request renewed Firefox consent",
  );

  assert.equal(ui.elements.get("forwardCookies").checked, false);
  assert.equal(ui.local.forwardCookies, false);
});

test("enabling Firefox cookie sharing requests authenticationInfo consent and cookie access in the user gesture", async () => {
  const ui = makeOptions({
    firefox: true,
    forwardCookies: false,
    cookiePermission: true,
    authenticationInfoPermission: true,
  });
  await waitFor(() => ui.elements.get("forwardCookiesStatus"));

  const toggle = ui.elements.get("forwardCookies");
  toggle.checked = true;
  ui.setUserGestureActive(true);
  const changing = toggle.listeners.get("change")();
  ui.setUserGestureActive(false);
  await changing;

  const requests = JSON.parse(JSON.stringify(ui.requests));
  assert.deepEqual(requests, [{
    permissions: ["cookies"],
    origins: ["http://*/*", "https://*/*"],
    data_collection: ["authenticationInfo"],
  }]);
  assert.deepEqual(ui.permissionGestures, [true]);
  assert.equal(ui.local.forwardCookies, true);
});

test("declining Firefox authenticationInfo consent keeps cookie sharing disabled", async () => {
  const ui = makeOptions({
    firefox: true,
    forwardCookies: false,
    cookiePermission: true,
    authenticationInfoPermission: false,
  });
  const toggle = ui.elements.get("forwardCookies");
  toggle.checked = true;
  ui.setUserGestureActive(true);
  const changing = toggle.listeners.get("change")();
  ui.setUserGestureActive(false);
  await changing;

  assert.equal(toggle.checked, false);
  assert.equal(ui.local.forwardCookies, false);
  assert.match(
    ui.elements.get("forwardCookiesStatus").textContent,
    /authentication[- ]information|authenticationInfo/i,
  );
});
