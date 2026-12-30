const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { makeFakeIndexedDB } = require("./helpers/fake-indexeddb");

const SHARED_SOURCE = fs.readFileSync(path.join(__dirname, "..", "shared.js"), "utf8");
const SECRET_SOURCE = fs.readFileSync(path.join(__dirname, "..", "pairing-secret.js"), "utf8");
const OLD_SECRET = "ab".repeat(32);
const NEW_SECRET = "cd".repeat(32);

function setup({ legacy = OLD_SECRET, indexedDBAvailable = true, localGet } = {}) {
  const local = { pairingCode: legacy, forwardCookies: true };
  let localReads = 0;
  const chrome = {
    storage: {
      local: {
        get: async (defaults) => {
          localReads += 1;
          return localGet ? localGet(defaults, local) : { ...defaults, ...local };
        },
        set: async (values) => Object.assign(local, values),
      },
    },
  };
  const fake = makeFakeIndexedDB();
  const context = vm.createContext({
    chrome,
    indexedDB: indexedDBAvailable ? fake.indexedDB : undefined,
    URL,
    TextEncoder,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(SHARED_SOURCE, context, { filename: "shared.js" });
  vm.runInContext(SECRET_SOURCE, context, { filename: "pairing-secret.js" });
  return { context, local, records: fake.records, get localReads() { return localReads; } };
}

test("migrates a legacy pairing code to extension-origin IndexedDB and blanks local storage", async () => {
  const store = setup();

  assert.equal(await store.context.readPairingSecret(), OLD_SECRET);
  assert.equal(store.records.get("pairing-code"), OLD_SECRET);
  assert.equal(store.records.get("legacy-migration-complete"), true);
  assert.equal(store.records.get("legacy-storage-cleared"), true);
  assert.equal(store.local.pairingCode, "");
  assert.equal(store.local.forwardCookies, true, "other local settings are preserved");

  assert.equal(await store.context.readPairingSecret(), OLD_SECRET);
  assert.equal(store.localReads, 1, "the legacy store is not consulted again after migration");
});

test("ignores a later pairingCode value in chrome.storage.local after migration", async () => {
  const store = setup();
  assert.equal(await store.context.readPairingSecret(), OLD_SECRET);

  store.local.pairingCode = NEW_SECRET;
  assert.equal(await store.context.readPairingSecret(), OLD_SECRET);
  assert.equal(store.records.get("pairing-code"), OLD_SECRET);
});

test("saving a new code writes it to IndexedDB and clears the legacy storage field", async () => {
  const store = setup({ legacy: "" });

  assert.equal(await store.context.writePairingSecret(NEW_SECRET), true);
  assert.equal(await store.context.readPairingSecret(), NEW_SECRET);
  assert.equal(store.records.get("pairing-code"), NEW_SECRET);
  assert.equal(store.records.get("legacy-migration-complete"), true);
  assert.equal(store.records.get("legacy-storage-cleared"), true);
  assert.equal(store.local.pairingCode, "");
});

test("unpairing cannot be undone by a legacy read that completes later", async () => {
  let readStarted;
  let releaseRead;
  const started = new Promise((resolve) => { readStarted = resolve; });
  const gate = new Promise((resolve) => { releaseRead = resolve; });
  const store = setup({
    localGet: async (defaults, local) => {
      readStarted();
      await gate;
      return { ...defaults, ...local };
    },
  });

  const pendingMigration = store.context.readPairingSecret();
  await started;
  assert.equal(await store.context.writePairingSecret(""), true);
  releaseRead();

  assert.equal(await pendingMigration, "");
  assert.equal(await store.context.readPairingSecret(), "");
  assert.equal(store.records.has("pairing-code"), false);
  assert.equal(store.records.get("legacy-migration-complete"), true);
  assert.equal(store.local.pairingCode, "");
});

test("malformed legacy codes are removed and never migrated", async () => {
  const store = setup({ legacy: "not-a-pairing-code" });

  assert.equal(await store.context.readPairingSecret(), "");
  assert.equal(store.records.has("pairing-code"), false);
  assert.equal(store.records.get("legacy-migration-complete"), true);
  assert.equal(store.local.pairingCode, "");
});

test("fails closed when extension-origin IndexedDB is unavailable", async () => {
  const store = setup({ indexedDBAvailable: false });

  await assert.rejects(store.context.readPairingSecret(), /IndexedDB/);
  assert.equal(store.local.pairingCode, OLD_SECRET, "the legacy value is not destroyed when migration cannot run");
});
