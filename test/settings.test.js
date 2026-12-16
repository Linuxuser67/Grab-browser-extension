// Tests for the shared settings controls: opt-in video detection and the
// optional permissions it and pairing own. Run with: node --test test/*.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SETTINGS_SOURCE = fs.readFileSync(path.join(__dirname, "..", "settings.js"), "utf8");
const SHARED_SOURCE = fs.readFileSync(path.join(__dirname, "..", "shared.js"), "utf8");
const ORIGINS = ["http://*/*", "https://*/*"];
const tick = () => new Promise((resolve) => setImmediate(resolve));

function makeElement() {
  return {
    checked: false,
    value: "",
    textContent: "",
    style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    listeners: new Map(),
    addEventListener(type, fn) {
      this.listeners.set(type, fn);
    },
  };
}

/// Load settings.js against a fake chrome. `grant` is what permissions.contains
/// and request report; `sync`/`local` are the stored values.
function setup({
  sync = {},
  local = {},
  grant = false,
  grantedPermissions = {},
  requestResult,
  rejectSyncGet = false,
  rejectSyncSet = false,
} = {}) {
  const state = {
    sync: { ...sync },
    local: { ...local },
    grant,
    grantedPermissions: { ...grantedPermissions },
    requests: [],
    removals: [],
    messages: [],
    optionsOpened: 0,
  };
  const chrome = {
    storage: {
      sync: {
        get: async (defaults) => {
          if (rejectSyncGet) throw new Error("sync storage unavailable");
          return { ...defaults, ...state.sync };
        },
        set: async (obj) => {
          if (rejectSyncSet) throw new Error("sync storage quota exceeded");
          Object.assign(state.sync, obj);
        },
      },
      local: {
        get: async (defaults) => ({ ...defaults, ...state.local }),
        set: async (obj) => Object.assign(state.local, obj),
      },
    },
    permissions: {
      contains: async (query) => {
        const permissions = (query && query.permissions) || [];
        return permissions.every((permission) =>
          Object.prototype.hasOwnProperty.call(state.grantedPermissions, permission)
            ? state.grantedPermissions[permission]
            : state.grant,
        );
      },
      request: async (query) => {
        state.requests.push(JSON.parse(JSON.stringify(query)));
        const ok = requestResult === undefined ? true : requestResult;
        if (ok) state.grant = true;
        return ok;
      },
      remove: async (query) => {
        state.removals.push(JSON.parse(JSON.stringify(query)));
        return true;
      },
    },
    runtime: {
      openOptionsPage: () => {
        state.optionsOpened += 1;
      },
      sendMessage: async (message) => {
        state.messages.push(message);
        return { ok: true };
      },
    },
  };
  const elements = new Map();
  const doc = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
  };
  const context = vm.createContext({ chrome, document: doc, setTimeout, clearTimeout });
  vm.runInContext(SHARED_SOURCE, context, { filename: "shared.js" });
  vm.runInContext(SETTINGS_SOURCE, context, { filename: "settings.js" });
  return { state, elements, context, doc, chrome };
}

test("a settings page writes only the preference that changed", async () => {
  const { state, elements, context, doc } = setup({
    sync: {
      interceptDownloads: false,
      skipTypes: "zip",
      showContextMenu: true,
      detectVideos: false,
      minSizeMB: 25,
    },
  });
  context.bindSettingsForm(doc);
  await tick();
  await tick();

  // Another page changes unrelated preferences while this form remains open.
  state.sync.interceptDownloads = true;
  state.sync.showContextMenu = false;
  const skip = elements.get("skipTypes");
  skip.value = "pdf";
  await skip.listeners.get("change")();

  assert.equal(state.sync.skipTypes, "pdf");
  assert.equal(state.sync.interceptDownloads, true);
  assert.equal(state.sync.showContextMenu, false);
});

test("getSettings normalizes corrupted stored skip lists before the worker uses them", async () => {
  const { context } = setup({ sync: { skipTypes: ["zip", "pdf"] } });
  const settings = await context.getSettings();

  assert.equal(settings.skipTypes, "zip, pdf");
  assert.equal(
    context.isSkipped("not-a-url", settings.skipTypes, "report.pdf"),
    true,
  );
});

test("shared.js declares the optional page origins once", () => {
  const { context } = setup();
  // Top-level const is not a property of the context object; evaluate it.
  const origins = vm.runInContext("SHARED_PAGE_ORIGINS", context);
  assert.deepEqual(JSON.parse(JSON.stringify(origins)), ORIGINS);
});

test("cookie forwarding is off by default and round-trips through local storage", async () => {
  const { state, context } = setup({ local: {} });
  assert.equal(
    await context.loadForwardCookies(),
    false,
    "cookies are forwarded only after an explicit opt-in",
  );
  await context.saveForwardCookies(true);
  assert.equal(state.local.forwardCookies, true);
  assert.equal(await context.loadForwardCookies(), true);
  await context.saveForwardCookies(false);
  assert.equal(await context.loadForwardCookies(), false);
});

test("releaseUnusedPermissions: nothing in use drops everything optional", async () => {
  const { state, context } = setup({ sync: { detectVideos: false } });
  await context.releaseUnusedPermissions();
  assert.deepEqual(state.removals, [
    { permissions: ["webRequest", "scripting", "cookies"], origins: ORIGINS },
  ]);
});

test("releaseUnusedPermissions: pairing keeps page access and cookies", async () => {
  const { state, context } = setup({
    sync: { detectVideos: false },
    local: { pairingCode: "ab".repeat(32) },
  });
  await context.releaseUnusedPermissions();
  assert.deepEqual(state.removals, [{ permissions: ["webRequest", "scripting"] }]);
});

test("releaseUnusedPermissions: a malformed stored code counts as unpaired", async () => {
  const { state, context } = setup({
    sync: { detectVideos: false },
    local: { pairingCode: "not-a-code" },
  });
  await context.releaseUnusedPermissions();
  assert.deepEqual(state.removals, [
    { permissions: ["webRequest", "scripting", "cookies"], origins: ORIGINS },
  ]);
});

test("loadPairingCode returns only well-formed stored codes", async () => {
  const valid = setup({ local: { pairingCode: "AB".repeat(32) } });
  assert.equal(await valid.context.loadPairingCode(), "ab".repeat(32));
  const invalid = setup({ local: { pairingCode: "not-a-code" } });
  assert.equal(await invalid.context.loadPairingCode(), "");
});

test("releaseUnusedPermissions waits for the worker before dropping scripting", async () => {
  const { state, context, chrome } = setup({ sync: { detectVideos: false } });
  let release;
  chrome.runtime.sendMessage = () =>
    new Promise((resolve) => { release = resolve; });

  const pending = context.releaseUnusedPermissions();
  await tick();
  assert.deepEqual(state.removals, [], "nothing is removed while the worker unregisters");

  release({ ok: true });
  await pending;
  assert.deepEqual(state.removals, [
    { permissions: ["webRequest", "scripting", "cookies"], origins: ORIGINS },
  ]);
});

test("releaseUnusedPermissions keeps scripting when the worker cannot confirm", async () => {
  const { state, context, chrome } = setup({ sync: { detectVideos: false } });
  chrome.runtime.sendMessage = async () => ({ ok: false });
  await context.releaseUnusedPermissions();
  assert.deepEqual(state.removals, [
    { permissions: ["webRequest", "cookies"], origins: ORIGINS },
  ]);
});

test("releaseUnusedPermissions: video detection keeps page access and webRequest", async () => {
  const { state, context } = setup({ sync: { detectVideos: true }, grant: true });
  await context.releaseUnusedPermissions();
  assert.deepEqual(state.removals, [{ permissions: ["cookies"] }]);
});

test("releaseUnusedPermissions: webRequest detection without scripting keeps access", async () => {
  const { state, context } = setup({
    sync: { detectVideos: true },
    grant: true,
    grantedPermissions: { scripting: false },
  });
  await context.releaseUnusedPermissions();
  assert.deepEqual(state.removals, [{ permissions: ["cookies"] }]);
});

test("releaseUnusedPermissions: default-on without page access counts as off", async () => {
  const { state, context } = setup({ sync: {}, grant: false });
  await context.releaseUnusedPermissions();
  assert.deepEqual(state.removals, [
    { permissions: ["webRequest", "scripting", "cookies"], origins: ORIGINS },
  ]);
});

test("releaseUnusedPermissions: both features in use removes nothing", async () => {
  const { state, context } = setup({
    sync: { detectVideos: true },
    local: { pairingCode: "ab".repeat(32) },
    grant: true,
  });
  await context.releaseUnusedPermissions();
  assert.deepEqual(state.removals, []);
});

test("a failed sync save is reported and does not reject the change listener", async () => {
  const { elements, context, doc } = setup({ rejectSyncSet: true });
  context.bindSettingsForm(doc);
  await tick();

  const intercept = elements.get("interceptDownloads");
  intercept.checked = true;
  const result = await intercept.listeners.get("change")();

  assert.equal(result, false);
  assert.equal(elements.get("saved").textContent, "Could not save settings");
});

test("a failed settings load is shown instead of an unhandled rejection", async () => {
  const { elements, context, doc } = setup({ rejectSyncGet: true });
  context.bindSettingsForm(doc);
  await tick();
  await tick();

  assert.equal(elements.get("saved").textContent, "Could not load settings");
});

test("detection stored as on but without page access shows as off, with a note", async () => {
  const { elements, context, doc } = setup({ sync: { detectVideos: true }, grant: false });
  context.bindSettingsForm(doc);
  await tick();
  await tick();
  assert.equal(elements.get("detectVideos").checked, false);
  assert.match(elements.get("detectVideosNote").textContent, /Needs access/);
});

test("detection stored as on with access granted shows as on", async () => {
  const { elements, context, doc } = setup({ sync: { detectVideos: true }, grant: true });
  context.bindSettingsForm(doc);
  await tick();
  await tick();
  assert.equal(elements.get("detectVideos").checked, true);
});

test("detection stored as on with only webRequest shows as on", async () => {
  const { elements, context, doc } = setup({
    sync: { detectVideos: true },
    grant: true,
    grantedPermissions: { scripting: false },
  });
  context.bindSettingsForm(doc);
  await tick();
  await tick();
  assert.equal(elements.get("detectVideos").checked, true);
  assert.doesNotMatch(elements.get("detectVideosNote").textContent, /Needs access/);
});

test("the popup saves normally when webRequest is granted but scripting is missing", async () => {
  const { state, elements, context, doc } = setup({
    sync: { detectVideos: false },
    grant: true,
    grantedPermissions: { scripting: false },
  });
  context.bindSettingsForm(doc);
  await tick();
  const box = elements.get("detectVideos");
  box.checked = true;
  await box.listeners.get("change")();
  assert.deepEqual(state.requests, [
    { permissions: ["webRequest", "scripting"], origins: ORIGINS },
  ]);
  assert.equal(state.optionsOpened, 0);
  assert.equal(box.checked, true);
  assert.equal(state.sync.detectVideos, true);
});

test("turning detection on asks for page access, webRequest and scripting, then saves", async () => {
  const { state, elements, context, doc } = setup({ sync: { detectVideos: false } });
  context.bindSettingsForm(doc);
  await tick();
  const box = elements.get("detectVideos");
  box.checked = true;
  await box.listeners.get("change")();
  assert.deepEqual(state.requests, [
    { permissions: ["webRequest", "scripting"], origins: ORIGINS },
  ]);
  assert.equal(state.sync.detectVideos, true);
  assert.equal(box.checked, true);
});

test("declining the permission leaves detection off and says why", async () => {
  const { state, elements, context, doc } = setup({
    sync: { detectVideos: false },
    requestResult: false,
  });
  context.bindSettingsForm(doc);
  await tick();
  const box = elements.get("detectVideos");
  box.checked = true;
  await box.listeners.get("change")();
  assert.equal(box.checked, false);
  assert.equal(state.sync.detectVideos, false);
  assert.match(elements.get("detectVideosNote").textContent, /not granted/);
});

test("turning detection off saves it and releases what only it used", async () => {
  const { state, elements, context, doc } = setup({
    sync: { detectVideos: true },
    grant: true,
  });
  context.bindSettingsForm(doc);
  await tick();
  const box = elements.get("detectVideos");
  box.checked = false;
  await box.listeners.get("change")();
  assert.equal(state.sync.detectVideos, false);
  assert.deepEqual(state.removals, [
    { permissions: ["webRequest", "scripting", "cookies"], origins: ORIGINS },
  ]);
});

test("a failed intent save reconciles the toggle back to the stored off state", async () => {
  const { state, elements, context, doc } = setup({
    sync: { detectVideos: false },
    grant: true,
    rejectSyncSet: true,
  });
  context.bindSettingsForm(doc);
  await tick();
  await tick();
  const box = elements.get("detectVideos");
  box.checked = true;
  await box.listeners.get("change")();
  await tick();
  assert.equal(state.sync.detectVideos, false, "the failed write stored nothing");
  assert.equal(box.checked, false, "the toggle reconciles to the stored state");
  assert.match(elements.get("detectVideosNote").textContent, /Could not save/);
});

test("the popup prompts in place and stays off when permission is declined", async () => {
  const { state, elements, context, doc } = setup({
    sync: { detectVideos: false },
    requestResult: false,
  });
  context.bindSettingsForm(doc);
  await tick();
  const box = elements.get("detectVideos");
  box.checked = true;
  await box.listeners.get("change")();
  assert.deepEqual(state.requests, [
    { permissions: ["webRequest", "scripting"], origins: ORIGINS },
  ]);
  assert.equal(state.optionsOpened, 0, "toggling detection in the popup must not open the Options page");
  assert.equal(box.checked, false);
  assert.equal(state.sync.detectVideos, false);
  assert.match(elements.get("detectVideosNote").textContent, /not granted/);
});

test("the popup saves normally when access is already granted", async () => {
  const { state, elements, context, doc } = setup({
    sync: { detectVideos: false },
    grant: true,
  });
  context.bindSettingsForm(doc);
  await tick();
  const box = elements.get("detectVideos");
  box.checked = true;
  await box.listeners.get("change")();
  assert.deepEqual(state.requests, [
    { permissions: ["webRequest", "scripting"], origins: ORIGINS },
  ]);
  assert.equal(state.optionsOpened, 0);
  assert.equal(state.sync.detectVideos, true);
});


test("video and cookie permission checks share the canonical queries", async () => {
  const { context, chrome } = setup({ grant: true });
  const queries = [];
  chrome.permissions.contains = async (query) => {
    queries.push(query);
    return true;
  };

  assert.equal(await context.hasVideoAccess(), true);
  assert.equal(await context.hasCookiePermission(), "granted");
  assert.deepEqual(JSON.parse(JSON.stringify(queries)), [
    { permissions: ["webRequest"], origins: ORIGINS },
    { permissions: ["cookies"], origins: ORIGINS },
  ]);
});

test("cookie permission API errors remain unknown and fail closed", async () => {
  const { context, chrome } = setup();
  chrome.permissions.contains = async () => {
    throw new Error("permission state unavailable");
  };

  const status = await context.hasCookiePermission();
  assert.equal(status, "unknown");
  assert.equal(context.cookiePermissionAllowsRead(status), false);
});

test("missing Permissions API preserves cookie-read fallback but disables video access", async () => {
  const { context, chrome } = setup();
  chrome.permissions.contains = undefined;

  const status = await context.hasCookiePermission();
  assert.equal(status, "unknown");
  assert.equal(context.cookiePermissionAllowsRead(status), true);
  assert.equal(await context.hasVideoAccess(), false);
});
