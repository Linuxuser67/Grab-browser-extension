// Tests for the shared settings controls: opt-in video detection and the
// optional permissions it and pairing own. Run with: node --test test/*.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createFakeIndexedDB } = require("./fake-indexed-db");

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
  gateContains = false,
  manualTimers = false,
} = {}) {
  const indexedDB = createFakeIndexedDB();
  const state = {
    sync: { ...sync },
    local: { ...local },
    grant,
    grantedPermissions: { ...grantedPermissions },
    requests: [],
    removals: [],
    messages: [],
    optionsOpened: 0,
    timeouts: new Map(),
  };
  let releaseContains;
  const containsGate = gateContains
    ? new Promise((resolve) => { releaseContains = resolve; })
    : null;
  let nextTimeoutId = 1;
  const timers = manualTimers
    ? {
        setTimeout: (fn) => {
          const id = nextTimeoutId++;
          state.timeouts.set(id, fn);
          return id;
        },
        clearTimeout: (id) => state.timeouts.delete(id),
      }
    : { setTimeout, clearTimeout };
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
        remove: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete state.local[key];
        },
      },
    },
    permissions: {
      contains: async (query) => {
        const permissions = (query && query.permissions) || [];
        if (containsGate && permissions.includes("webRequest")) await containsGate;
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
  const context = vm.createContext({ chrome, document: doc, indexedDB, ...timers });
  vm.runInContext(SHARED_SOURCE, context, { filename: "shared.js" });
  vm.runInContext(SETTINGS_SOURCE, context, { filename: "settings.js" });
  return { state, elements, context, doc, chrome, indexedDB, releaseContains };
}

test("legacy pairing secrets migrate into extension IndexedDB and leave local storage", async () => {
  const code = "cd".repeat(32);
  const { state, context, indexedDB } = setup({
    local: { pairingCode: code, forwardCookies: true },
  });

  assert.equal(await context.loadPairingCode(), code);
  assert.equal(indexedDB.peek("grab-private", "secrets", "pairingCode"), code);
  assert.equal(
    Object.hasOwn(state.local, "pairingCode"),
    false,
    "the legacy chrome.storage.local key is removed after migration",
  );
});

test("saving and clearing pairing secrets uses IndexedDB and sends a secret-free change notification", async () => {
  const code = "ef".repeat(32);
  const { state, context, indexedDB } = setup();

  assert.equal(await context.savePairingCode(code), true);
  assert.equal(indexedDB.peek("grab-private", "secrets", "pairingCode"), code);
  assert.equal(Object.hasOwn(state.local, "pairingCode"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(state.messages)), [{ type: "grab-pairing-secret-changed" }]);

  assert.equal(await context.savePairingCode(""), true);
  assert.equal(indexedDB.peek("grab-private", "secrets", "pairingCode"), "");
  assert.deepEqual(JSON.parse(JSON.stringify(state.messages)), [
    { type: "grab-pairing-secret-changed" },
    { type: "grab-pairing-secret-changed" },
  ]);
});

test("unavailable IndexedDB keeps optional permissions instead of assuming unpaired", async () => {
  const { state, context, indexedDB } = setup({
    local: { pairingCode: "cd".repeat(32) },
  });
  indexedDB.open = () => {
    throw new Error("IndexedDB unavailable");
  };

  await context.releaseUnusedPermissions();

  assert.deepEqual(state.removals, [], "unknown pairing state must not release any permission");
});

test("a malformed legacy pairing value is discarded during migration", async () => {
  const { state, context, indexedDB } = setup({
    local: { pairingCode: "not-a-pairing-code" },
  });

  assert.equal(await context.loadPairingCode(), "");
  assert.equal(indexedDB.peek("grab-private", "secrets", "pairingCode"), "");
  assert.equal(Object.hasOwn(state.local, "pairingCode"), false);
});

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

test("saving a clamped value reflects what storage kept", async () => {
  const { state, elements, context, doc } = setup({
    sync: {
      interceptDownloads: false,
      skipTypes: "",
      showContextMenu: true,
      detectVideos: false,
      minSizeMB: 5,
    },
  });
  context.bindSettingsForm(doc);
  await tick();
  await tick();

  const minSize = elements.get("minSizeMB");
  minSize.value = "1.5";
  await minSize.listeners.get("change")();

  assert.equal(state.sync.minSizeMB, 1, "storage keeps the clamped integer");
  assert.equal(
    String(minSize.value),
    "1",
    "the control shows the value that was actually saved",
  );
});

test("a slow settings load does not overwrite text the user is typing", async () => {
  const { chrome, elements, context, doc } = setup({ sync: { skipTypes: "zip" } });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const originalGet = chrome.storage.sync.get;
  chrome.storage.sync.get = async (defaults) => {
    await gate;
    return originalGet(defaults);
  };
  context.bindSettingsForm(doc);
  const skip = elements.get("skipTypes");
  skip.value = "pdf";
  skip.listeners.get("input")?.();
  release();
  await tick();
  await tick();
  assert.equal(skip.value, "pdf", "the typed value survives the arriving load");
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

test("getSettings clamps an unrepresentable minSizeMB to a finite bound", async () => {
  // 1e308 MiB overflows to Infinity once minSizeBytes multiplies by 1 MiB,
  // which would make every download "below threshold" and silently disable
  // automatic interception. Non-finite and overflowing values clamp to the
  // documented upper bound instead.
  for (const raw of [1e308, "1e400", Infinity, "Infinity"]) {
    const { context } = setup({ sync: { minSizeMB: raw } });
    const settings = await context.getSettings();
    assert.equal(
      settings.minSizeMB,
      1_000_000_000_000,
      `minSizeMB ${String(raw)} must clamp to the finite upper bound`,
    );
    assert.ok(Number.isFinite(settings.minSizeMB * 1024 * 1024));
  }
  // Values under the cap keep their existing semantics.
  const { context } = setup({ sync: { minSizeMB: 3_000_000_000 } });
  assert.equal((await context.getSettings()).minSizeMB, 3_000_000_000);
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

// --- Async races between the form, storage and the worker -------------------

test("a slow earlier detection write cannot land after a newer off", async () => {
  const { state, elements, context, doc, chrome } = setup({
    sync: { detectVideos: false },
    grant: true,
  });
  const originalSet = chrome.storage.sync.set;
  let releaseFirstWrite;
  let firstWriteStartedResolve;
  const firstWriteStarted = new Promise((resolve) => { firstWriteStartedResolve = resolve; });
  let gated = false;
  chrome.storage.sync.set = async (obj) => {
    if (Object.hasOwn(obj, "detectVideos") && !gated) {
      gated = true;
      firstWriteStartedResolve();
      await new Promise((resolve) => { releaseFirstWrite = resolve; });
    }
    await originalSet(obj);
  };
  context.bindSettingsForm(doc);
  await tick();
  await tick();

  const box = elements.get("detectVideos");
  box.checked = true;
  const turningOn = box.listeners.get("change")();
  await firstWriteStarted;

  box.checked = false;
  const turningOff = box.listeners.get("change")();
  await tick();

  releaseFirstWrite();
  await turningOn;
  await turningOff;

  assert.equal(state.sync.detectVideos, false, "the newer off intent wins");
  assert.equal(box.checked, false);
});

test("a superseded detection change never reaches storage", async () => {
  const { state, elements, context, doc, chrome } = setup({
    sync: { detectVideos: false },
    grant: true,
  });
  const writes = [];
  const originalSet = chrome.storage.sync.set;
  chrome.storage.sync.set = async (obj) => {
    if (Object.hasOwn(obj, "detectVideos")) writes.push(obj.detectVideos);
    await originalSet(obj);
  };
  context.bindSettingsForm(doc);
  await tick();
  await tick();

  const box = elements.get("detectVideos");
  box.checked = true;
  const turningOn = box.listeners.get("change")();
  // A newer change arrives before the queued on-write reaches storage.
  box.checked = false;
  const turningOff = box.listeners.get("change")();
  await Promise.all([turningOn, turningOff]);

  assert.deepEqual(writes, [false], "only the newest intent is written");
  assert.equal(state.sync.detectVideos, false);
});

test("a settings load in flight does not overwrite a control the user changed", async () => {
  const { elements, context, doc, releaseContains } = setup({
    sync: { minSizeMB: 10, detectVideos: false },
    gateContains: true,
  });
  context.bindSettingsForm(doc);
  await tick(); // storage read done; the form is waiting on hasVideoAccess()

  const minSize = elements.get("minSizeMB");
  minSize.value = "50";
  await minSize.listeners.get("change")();

  releaseContains();
  await tick();
  await tick();

  assert.equal(minSize.value, "50", "the user's edit wins over the stale load");
});

test("a settings load in flight does not overwrite the detection toggle", async () => {
  const { elements, context, doc, releaseContains } = setup({
    sync: { detectVideos: false },
    grant: true,
    gateContains: true,
  });
  context.bindSettingsForm(doc);
  await tick();

  const box = elements.get("detectVideos");
  box.checked = true;
  await box.listeners.get("change")();

  releaseContains();
  await tick();
  await tick();

  assert.equal(box.checked, true, "the toggle the user turned on stays on");
  assert.equal(elements.get("detectVideosNote").textContent, "");
});

test("a failed save restores the control to the stored value", async () => {
  const { elements, context, doc } = setup({
    sync: { minSizeMB: 25 },
    rejectSyncSet: true,
  });
  context.bindSettingsForm(doc);
  await tick();
  await tick();

  const minSize = elements.get("minSizeMB");
  minSize.value = "50";
  await minSize.listeners.get("change")();

  assert.equal(minSize.value, 25, "the control shows the value that is actually stored");
});

test("turning detection off clears its note", async () => {
  const { elements, context, doc } = setup({
    sync: { detectVideos: true },
    grant: true,
  });
  context.bindSettingsForm(doc);
  await tick();
  await tick();

  const note = elements.get("detectVideosNote");
  note.textContent = "Access to web pages was not granted, so video detection stays off.";
  const box = elements.get("detectVideos");
  box.checked = false;
  await box.listeners.get("change")();

  assert.equal(note.textContent, "");
});

test("releaseUnusedPermissions stops waiting when the worker never answers", async () => {
  const { state, context, chrome } = setup({
    sync: { detectVideos: false },
    manualTimers: true,
  });
  chrome.runtime.sendMessage = () => new Promise(() => {});

  const pending = context.releaseUnusedPermissions();
  await tick();
  assert.equal(state.timeouts.size, 1, "the message wait has a deadline");

  for (const fire of [...state.timeouts.values()]) fire();
  await pending;

  // A timed-out worker cannot confirm unregistration, so scripting stays.
  assert.deepEqual(state.removals, [
    { permissions: ["webRequest", "cookies"], origins: ORIGINS },
  ]);
});

test("the popup context-menu preference loads and saves through the shared settings form", async () => {
  const { state, elements, context, doc } = setup({ sync: { showContextMenu: false } });
  context.bindSettingsForm(doc);
  await tick();
  await tick();

  const menu = elements.get("showContextMenu");
  assert.equal(menu.checked, false, "the popup should show the stored preference");

  menu.checked = true;
  await menu.listeners.get("change")();

  assert.equal(state.sync.showContextMenu, true, "changing the popup toggle should persist the preference");
});
