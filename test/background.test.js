// Tests for the Grab browser extension's background service worker.
// Run with: node --test test/   (Node's built-in runner, no dependencies)
const { test, describe, beforeEach } = require("node:test");
const nodeCrypto = require("node:crypto");
const { createFakeIndexedDB } = require("./fake-indexed-db");

function createStatelessHello(secret, clientNonce, timestamp = Date.now()) {
  if (typeof clientNonce !== "string" || !/^[0-9a-f]{32}$/i.test(clientNonce)) {
    throw new Error("GET /hello must send a fresh 128-bit client nonce header");
  }
  const payload = String(timestamp) + "." + clientNonce;
  const challengeMac = nodeCrypto
    .createHmac("sha256", Buffer.from(secret, "hex"))
    .update("grab-hello-challenge" + String.fromCharCode(0) + payload)
    .digest("hex");
  const challenge = payload + "." + challengeMac;
  const proof = nodeCrypto
    .createHmac("sha256", Buffer.from(secret, "hex"))
    .update("grab-server" + String.fromCharCode(0) + challenge)
    .digest("hex");
  return { challenge, proof };
}

function helloReply(fetchCalls, secret, proofOverride, clientNonce) {
  const call = fetchCalls && fetchCalls[fetchCalls.length - 1];
  const nonce = clientNonce || call?.opts?.headers?.["X-Grab-Client-Nonce"];
  const hello = createStatelessHello(secret, nonce);
  if (proofOverride !== undefined) hello.proof = proofOverride;
  if (call) call.challenge = hello.challenge;
  return {
    status: 200,
    ok: true,
    json: async () => hello,
  };
}

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const BG_PATH = path.join(__dirname, "..", "background.js");
const SHARED_PATH = path.join(__dirname, "..", "shared.js");
const HANDOFF_PATH = path.join(__dirname, "..", "handoff.js");
const INTERCEPT_PATH = path.join(__dirname, "..", "intercept.js");
const VIDEO_STATE_PATH = path.join(__dirname, "..", "video-state.js");
const HLS_PATH = path.join(__dirname, "..", "hls.js");
const CAPTIONS_PATH = path.join(__dirname, "..", "captions.js");
const VIDEO_PATH = path.join(__dirname, "..", "video-menu.js");
const VIDEO_SCRIPTS_PATH = path.join(__dirname, "..", "video-scripts.js");
const FIREFOX_MANIFEST_PATH = path.join(__dirname, "..", "manifest.firefox.json");

// Scripts share one global scope in the browser. Concatenating them into one
// function reproduces that, including the final `module.exports` hook, without
// leaking top-level consts across reloads.
const BG_SOURCE = [
  SHARED_PATH,
  HANDOFF_PATH,
  INTERCEPT_PATH,
  VIDEO_STATE_PATH,
  HLS_PATH,
  CAPTIONS_PATH,
  VIDEO_PATH,
  VIDEO_SCRIPTS_PATH,
  BG_PATH,
]
  .map((file) => fs.readFileSync(file, "utf8"))
  .join("\n");

test("Chromium and Firefox background scripts use the same load order", () => {
  const background = fs.readFileSync(BG_PATH, "utf8");
  const scriptsMatch = /const BACKGROUND_SCRIPTS = Object\.freeze\((\[[\s\S]*?\])\);/.exec(background);
  assert.ok(scriptsMatch, "Chrome must declare BACKGROUND_SCRIPTS");
  const chromeScripts = JSON.parse(scriptsMatch[1].replace(/,\s*]/g, "]"));
  const firefoxManifest = JSON.parse(fs.readFileSync(FIREFOX_MANIFEST_PATH, "utf8"));
  assert.deepEqual(
    firefoxManifest.background.scripts,
    [...chromeScripts, "background.js"],
    "Firefox's scripts must match Chrome's imports, followed by background.js",
  );
});

// Shipped-equivalent URL resolvers via the candidates API the menu uses.
async function videoUrls(bg, tabId) {
  return (await bg.resolvedVideoCandidates(tabId)).map((candidate) => candidate.url);
}

async function videoUrlsForFrame(bg, tabId, frameId) {
  return (await bg.resolvedVideoCandidates(tabId))
    .filter((candidate) => candidate.frameId === frameId)
    .map((candidate) => candidate.url);
}

describe("HLS inspection limiting", () => {
  test("uses a 24-request burst and refills at four requests per second", () => {
    const bg = loadBackground(makeChrome());
    const start = Date.now() + 60_000;

    for (let i = 0; i < 24; i += 1) {
      assert.equal(bg._takeHlsInspectionToken(start), true, `burst token ${i + 1}`);
    }
    assert.equal(bg._takeHlsInspectionToken(start), false, "the burst is bounded");
    assert.equal(bg._takeHlsInspectionToken(start + 250), true, "one token refills in 250 ms");
    assert.equal(bg._takeHlsInspectionToken(start + 250), false, "a token is consumed once");
    assert.equal(bg._takeHlsInspectionToken(start + 10_250), true, "elapsed time refills the bucket");
  });

  test("bounds queued inspection work without exceeding four active operations", async () => {
    const bg = loadBackground(makeChrome());
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const active = Array.from({ length: 4 }, () =>
      bg._withHlsInspectionSlot(() => gate)
    );
    await new Promise((resolve) => setImmediate(resolve));

    const queued = Array.from({ length: bg.HLS_INSPECTION_QUEUE_LIMIT }, () =>
      bg._withHlsInspectionSlot(async () => true)
    );
    await new Promise((resolve) => setImmediate(resolve));
    const overflow = await bg._withHlsInspectionSlot(async () => true);
    assert.equal(overflow, null, "work beyond the queue cap is dropped");

    release(true);
    await Promise.all([...active, ...queued]);
  });
});

describe("storage access hardening", () => {
  test("restricts local and sync storage to trusted contexts when supported", () => {
    const chrome = makeChrome();
    const calls = [];
    for (const name of ["local", "sync"]) {
      chrome.storage[name].setAccessLevel = (options) => {
        calls.push([name, options]);
        return Promise.resolve();
      };
    }

    loadBackground(chrome);

    assert.deepEqual(calls, [
      ["local", { accessLevel: "TRUSTED_CONTEXTS" }],
      ["sync", { accessLevel: "TRUSTED_CONTEXTS" }],
    ]);
  });

  test("works when the browser does not expose setAccessLevel", () => {
    const chrome = makeChrome();
    assert.equal(chrome.storage.local.setAccessLevel, undefined);
    assert.equal(chrome.storage.sync.setAccessLevel, undefined);
    assert.doesNotThrow(() => loadBackground(chrome));
  });

  test("handles access-level API failures without interrupting worker startup", async () => {
    const chrome = makeChrome();
    chrome.storage.local.setAccessLevel = () => {
      throw new Error("access-level API unavailable");
    };
    chrome.storage.sync.setAccessLevel = () =>
      Promise.reject(new Error("access-level API unavailable"));

    assert.doesNotThrow(() => loadBackground(chrome));
    await new Promise((resolve) => setImmediate(resolve));
  });
});


/// Minimal chrome mock: captures listeners, records calls, backs
/// chrome.storage.session with a Map. Pass a shared `shared` object to
/// simulate a worker restart (new worker, same session storage).
function makeChrome(shared) {
  shared = shared || {};
  const listeners = {};
  const session = shared.session || (shared.session = new Map());
  // Real sessions carry a start marker (runtime.onStartup/onInstalled);
  // seed it so interception tests model current-session downloads.
  if (!session.has("browserStartTime")) session.set("browserStartTime", Date.now());
  const downloads = shared.downloads || (shared.downloads = new Map());
  const syncSettings = shared.syncSettings || (shared.syncSettings = {});
  const localSettings = shared.localSettings || (shared.localSettings = {});
  const indexedDB = shared.indexedDB || (shared.indexedDB = createFakeIndexedDB());
  if (typeof localSettings.pairingCode === "string" &&
      indexedDB.peek("grab-private", "secrets", "pairingCode") === undefined) {
    indexedDB.seed("grab-private", "secrets", "pairingCode", localSettings.pairingCode);
    delete localSettings.pairingCode;
  }
  const alarms = new Map();
  const calls = [];

  const capture = (name) => ({
    addListener: (fn) => {
      if (name === "downloads.onCreated") {
        // Real DownloadItems always carry startTime; fixtures that omit it
        // model a current-session download. Gate tests opt out explicitly
        // with _omitStartTime to model the missing-field case.
        listeners[name] = (item) => {
          if (
            item &&
            typeof item === "object" &&
            item.startTime === undefined &&
            !item._omitStartTime
          ) {
            item.startTime = new Date().toISOString();
          }
          // DownloadItem.state is always present in the real Downloads API.
          if (item && item.state === undefined) item.state = "in_progress";
          return fn(item);
        };
        return;
      }
      if (
        name !== "storage.onChanged" &&
        name !== "permissions.onAdded" &&
        name !== "menus.onClicked"
      ) {
        listeners[name] = fn;
        return;
      }

      const existing = listeners[name];
      const handlers = existing && existing._handlers
        ? existing._handlers
        : (existing ? [existing] : []);
      handlers.push(fn);
      const dispatch = (...args) => {
        if (name === "menus.onClicked") {
          return Promise.all(handlers.map((handler) => handler(...args)));
        }
        let result;
        for (const handler of handlers) {
          const value = handler(...args);
          if (value !== undefined) result = value;
        }
        return result;
      };
      dispatch._handlers = handlers;
      listeners[name] = dispatch;
    },
  });

  const chrome = {
    _local: localSettings,
    _listeners: listeners,
    _calls: calls,
    _alarms: alarms,
    _session: session,
    _downloads: downloads,
    cookies: {
      getAll: async () => [],
    },
    downloads: {
      onCreated: capture("downloads.onCreated"),
      onChanged: capture("downloads.onChanged"),
      pause: async (id) => {
        calls.push(["pause", id]);
        const item = downloads.get(id);
        if (item && (item.state !== "in_progress" || item.paused === true)) {
          throw new Error("download cannot be paused");
        }
        if (item) item.paused = true;
      },
      resume: async (id) => {
        calls.push(["resume", id]);
        const item = downloads.get(id);
        if (item && (item.state !== "in_progress" || item.paused !== true)) {
          throw new Error("download is not paused");
        }
        if (item) item.paused = false;
      },
      cancel: async (id) => calls.push(["cancel", id]),
      removeFile: async (id) => calls.push(["removeFile", id]),
      erase: async (q) => calls.push(["erase", q]),
      search: async (q) => {
        const item = downloads.get(q.id);
        return item ? [item] : [];
      },
    },
    tabs: {
      update: (a, b) => calls.push(["tabs.update", b !== undefined ? b : a, b !== undefined ? a : undefined]),
      create: async (props) => {
        calls.push(["tabs.create", props]);
        return { id: 987 };
      },
      remove: async (id) => calls.push(["tabs.remove", id]),
      query: (q, cb) => {
        const result = [];
        if (cb) cb(result);
        return Promise.resolve(result);
      },
      get: async (id) => ({ id, url: "https://example.com/" }),
      sendMessage: async (id, msg) => calls.push(["tabs.sendMessage", id, msg]),
      onActivated: capture("tabs.onActivated"),
      onRemoved: capture("tabs.onRemoved"),
      onUpdated: capture("tabs.onUpdated"),
    },
    alarms: {
      create: async (name, info) => {
        alarms.set(name, info);
        calls.push(["alarms.create", name]);
      },
      clear: async (name) => {
        calls.push(["alarms.clear", name]);
        return alarms.delete(name);
      },
      onAlarm: capture("alarms.onAlarm"),
    },
    storage: {
      onChanged: capture("storage.onChanged"),
      sync: {
        get: async (defaults) => ({ ...defaults, ...syncSettings }),
      },
      local: {
        get: async (defaults) => ({ ...defaults, ...localSettings }),
        set: async (obj) => Object.assign(localSettings, obj),
        remove: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete localSettings[key];
        },
      },
      session: {
        QUOTA_BYTES: Number.isSafeInteger(shared.sessionQuota) ? shared.sessionQuota : 10 * 1024 * 1024,
        getBytesInUse: async (keys) => {
          const selected = keys === null ? [...session.keys()] : Array.isArray(keys) ? keys : [keys];
          return selected.reduce((total, key) => {
            if (!session.has(key)) return total;
            return total +
              new TextEncoder().encode(key).byteLength +
              new TextEncoder().encode(JSON.stringify(session.get(key))).byteLength +
              64;
          }, 0);
        },
        get: async (key) => {
          if (key === null) return Object.fromEntries(session.entries());
          if (Array.isArray(key)) {
            return Object.fromEntries(
              key.filter((item) => session.has(item)).map((item) => [item, session.get(item)]),
            );
          }
          const v = session.get(key);
          return v === undefined ? {} : { [key]: v };
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) session.set(k, v);
        },
        remove: async (key) => {
          for (const item of Array.isArray(key) ? key : [key]) session.delete(item);
        },
      },
    },
    contextMenus: {
      create: (props) => calls.push(["menus.create", props.id]),
      remove: (id, cb) => { calls.push(["menus.remove", id]); if (typeof cb === "function") cb(); return Promise.resolve(); },
      removeAll: (cb) => { calls.push(["menus.removeAll"]); if (typeof cb === "function") cb(); return Promise.resolve(); },
      onClicked: capture("menus.onClicked"),
    },
    runtime: {
      onInstalled: capture("runtime.onInstalled"),
      id: "grab-extension-test",
      getURL: (path = "") => "chrome-extension://grab-extension-test/" + String(path),
      onMessage: capture("runtime.onMessage"),
      onStartup: capture("runtime.onStartup"),
      openOptionsPage: async () => calls.push(["runtime.openOptionsPage"]),
    },
    permissions: {
      // A detection-enabled install has both optional permissions granted;
      // opt-out tests replace this mock wholesale.
      contains: async () => true,
      onAdded: capture("permissions.onAdded"),
      onRemoved: capture("permissions.onRemoved"),
    },
    action: {
      onClicked: capture("action.onClicked"),
      setBadgeText: async (args) => calls.push(["action.setBadgeText", args]),
      setBadgeBackgroundColor: async (args) =>
        calls.push(["action.setBadgeBackgroundColor", args]),
      setTitle: async (args) => calls.push(["action.setTitle", args]),
    },
    commands: { onCommand: capture("commands.onCommand") },
    webRequest: {
      onResponseStarted: capture("webRequest.onResponseStarted"),
    },
  };
  chrome._indexedDB = indexedDB;
  return chrome;
}

/// Load a fresh copy of the worker scripts against the given chrome mock.
function loadBackground(chrome) {
  globalThis.chrome = chrome;
  // Default: a Grab that accepts every handoff and records the URL it got.
  // Tests must not depend on a real Grab listening on 127.0.0.1:9412; the HTTP
  // handoff suite installs its own fetch for failure cases.
  // A paired Grab answers the /hello challenge with the proof for the stored code.
  globalThis.fetch = async (url, opts) => {
    if (!opts || opts.method === "GET") {
      const code = chrome._indexedDB.peek("grab-private", "secrets", "pairingCode") ??
        (chrome._local && chrome._local.pairingCode);
      return helloReply(null, code || "00".repeat(32), undefined, opts?.headers?.["X-Grab-Client-Nonce"]);
    }
    const body = JSON.parse(opts.body);
    chrome._calls.push(["handoff", body.url, body]);
    return { status: 200, ok: true };
  };
  const worker = { exports: {} };
  // Bind the mock to this worker. Pending async callbacks from earlier tests
  // must not start writing into whichever mock happens to be global later.
  new Function("module", "chrome", "browser", "indexedDB", BG_SOURCE)(
    worker,
    chrome,
    chrome._browser,
    chrome._indexedDB,
  );
  if (!worker.exports._test || typeof worker.exports._test !== "object") {
    throw new Error("background test hooks were not exported");
  }
  worker.exports = worker.exports._test;
  // Test helper: the production handOff wrapper had no callers.
  worker.exports.handOff = async (url, ctx, retryDelays) => {
    const status = await worker.exports.postToGrabWithRetry(url, ctx, retryDelays);
    return status >= 200 && status < 300;
  };
  return worker.exports;
}

async function notifyPairingSecretChanged(chrome, senderUrl = chrome.runtime.getURL("options.html")) {
  return new Promise((resolve) => {
    const accepted = chrome._listeners["runtime.onMessage"](
      { type: "grab-pairing-secret-changed" },
      { id: chrome.runtime.id, url: senderUrl },
      resolve,
    );
    if (accepted !== true) resolve(null);
  });
}

const MiB = 1024 * 1024;
/// Interception only cancels browser downloads for a paired Grab, so the
/// interception tests start paired. Unpaired behaviour has its own tests.
// Most handoff tests exercise cookie forwarding, which is now opt-in.
const pairedLocal = () => ({
  pairingCode: "cd".repeat(32),
  forwardCookies: true,
});

describe("toGrabUrl", () => {
  test("parseHttpUrl accepts safe HTTP(S) URLs and rejects unsafe sources", () => {
    const bg = loadBackground(makeChrome());
    assert.equal(bg.parseHttpUrl("https://example.com/watch")?.origin, "https://example.com");
    assert.equal(bg.parseHttpUrl("http://example.com/file")?.protocol, "http:");
    for (const invalid of [
      "",
      "relative/path",
      "//example.com/video.mp4",
      "ftp://example.com/video.mp4",
      "file:///tmp/video.mp4",
      "javascript:alert(1)",
      "https://user:pass@example.com/video.mp4",
      "https://",
      null,
      undefined,
      7,
    ]) {
      assert.equal(bg.parseHttpUrl(invalid), null, String(invalid));
    }
  });

  let bg;
  beforeEach(() => {
    bg = loadBackground(makeChrome());
  });

  test("preserves the https scheme", () => {
    assert.equal(
      bg.toGrabUrl("https://example.com/file.zip"),
      "grab://https/example.com/file.zip"
    );
  });

  test("preserves the http scheme instead of upgrading it", () => {
    assert.equal(
      bg.toGrabUrl("http://example.com/file.zip"),
      "grab://http/example.com/file.zip"
    );
  });

  test("lowercases an uppercase scheme marker", () => {
    assert.equal(
      bg.toGrabUrl("HTTPS://example.com/A.zip"),
      "grab://https/example.com/A.zip"
    );
  });

  test("serializes the parsed URL rather than preserving raw tab characters", () => {
    const tab = String.fromCharCode(9);
    assert.equal(
      bg.toGrabUrl("https://example.com/" + tab + "file.zip"),
      "grab://https/example.com/file.zip",
    );
    assert.equal(
      bg.toGrabUrl("https://exa" + tab + "mple.com/file.zip"),
      "grab://https/example.com/file.zip",
    );
  });

  test("keeps query and fragment", () => {
    assert.equal(
      bg.toGrabUrl("https://example.com/f.zip?x=1#frag"),
      "grab://https/example.com/f.zip?x=1#frag"
    );
  });

  test("rejects non-http(s) URLs", () => {
    for (const url of [
      "blob:https://example.com/uuid",
      "data:text/plain,hi",
      "ftp://example.com/f.zip",
      "magnet:?xt=urn:btih:abc",
    ]) {
      assert.equal(bg.toGrabUrl(url), null, url);
    }
  });

  test("rejects non-strings and bare schemes", () => {
    assert.equal(bg.toGrabUrl(null), null);
    assert.equal(bg.toGrabUrl(undefined), null);
    assert.equal(bg.toGrabUrl("https://"), null);
  });
});

describe("isSkipped", () => {
  let bg;
  beforeEach(() => {
    bg = loadBackground(makeChrome());
  });

  test("matches extensions case-insensitively", () => {
    assert.equal(bg.isSkipped("https://example.com/a.ZIP", "zip"), true);
    assert.equal(bg.isSkipped("https://example.com/a.zip", "ZIP"), true);
  });

  test("tolerates dots and whitespace in the list", () => {
    assert.equal(bg.isSkipped("https://example.com/a.rar", " .zip, rar "), true);
  });

  test("does not match other extensions", () => {
    assert.equal(bg.isSkipped("https://example.com/a.iso", "zip, rar"), false);
  });

  test("empty list skips nothing; bad URLs are not skipped", () => {
    assert.equal(bg.isSkipped("https://example.com/a.zip", ""), false);
    assert.equal(bg.isSkipped("not a url", "zip"), false);
  });

  test("matches the server-provided filename when the URL has no extension", () => {
    assert.equal(bg.isSkipped("https://example.com/download?id=5", "pdf"), false);
    assert.equal(
      bg.isSkipped("https://example.com/download?id=5", "pdf", "report.pdf"),
      true,
    );
    assert.equal(
      bg.isSkipped("https://example.com/download?id=5", "pdf", "/home/u/report.PDF"),
      true,
    );
    assert.equal(
      bg.isSkipped("https://example.com/download?id=5", "zip", "report.pdf"),
      false,
    );
    assert.equal(bg.isSkipped("not a url", "zip", "report.zip"), true);
  });
});

describe("minSizeBytes", () => {
  let bg;
  beforeEach(() => {
    bg = loadBackground(makeChrome());
  });

  test("converts MiB to bytes, floors negatives and missing values at 0", () => {
    assert.equal(bg.minSizeBytes({ minSizeMB: 0 }), 0);
    assert.equal(bg.minSizeBytes({ minSizeMB: 5 }), 5 * MiB);
    assert.equal(bg.minSizeBytes({ minSizeMB: -3 }), 0);
    assert.equal(bg.minSizeBytes({}), 0);
  });

  test("keeps values above the signed 32-bit range", () => {
    assert.equal(
      bg.minSizeBytes({ minSizeMB: 3_000_000_000 }),
      3_000_000_000 * MiB,
    );
  });
});

describe("pending-download decision policy", () => {
  test("decidePendingAction separates eligibility and wait policy from side effects", () => {
    const bg = loadBackground(makeChrome());
    const settings = {
      interceptDownloads: true,
      minSizeMB: 1,
      skipTypes: "pdf",
    };
    const deadline = 10_000;
    const item = {
      state: "in_progress",
      url: "https://example.com/video.mp4",
      finalUrl: "https://example.com/video.mp4",
      filename: "/downloads/video.mp4",
      fileSize: 2 * 1024 * 1024,
    };

    assert.deepEqual(bg.decidePendingAction(null, settings, deadline, 0),
      { action: "drop", reason: "missing" });
    assert.deepEqual(bg.decidePendingAction({ ...item, state: "complete" }, settings, deadline, 0),
      { action: "drop", reason: "finished" });
    assert.deepEqual(bg.decidePendingAction(item, { ...settings, interceptDownloads: false }, deadline, 0),
      { action: "drop", reason: "not-eligible" });
    assert.deepEqual(bg.decidePendingAction({ ...item, url: "https://example.com/archive.pdf" }, settings, deadline, 0),
      { action: "drop", reason: "not-eligible" });
    assert.deepEqual(bg.decidePendingAction({ ...item, fileSize: 10 }, settings, deadline, 0),
      { action: "drop", reason: "below-size-threshold" });
    assert.deepEqual(bg.decidePendingAction({ ...item, filename: "" }, settings, deadline, 0),
      { action: "wait", reason: "filename" });
    assert.deepEqual(bg.decidePendingAction({ ...item, filename: "" }, settings, deadline, deadline),
      { action: "drop", reason: "filename-deadline" });
    assert.deepEqual(bg.decidePendingAction({ ...item, fileSize: -1 }, settings, deadline, 0),
      { action: "wait", reason: "size" });
    assert.deepEqual(bg.decidePendingAction({ ...item, fileSize: -1 }, settings, deadline, deadline),
      { action: "intercept" });
    assert.deepEqual(bg.decidePendingAction(item, settings, deadline, 0),
      { action: "intercept" });
    assert.deepEqual(
      bg.decidePendingAction({ ...item, url: "http://127.0.0.1:9412/evil.mp4", finalUrl: "http://127.0.0.1:9412/evil.mp4" }, settings, deadline, 0),
      { action: "drop", reason: "not-eligible" },
      "a loopback download is never intercepted",
    );
    assert.deepEqual(
      bg.decidePendingAction({ ...item, url: "http://192.168.1.20/movie.mp4", finalUrl: "http://192.168.1.20/movie.mp4" }, settings, deadline, 0),
      { action: "intercept" },
      "a deliberate RFC1918 LAN download stays interceptable",
    );
  });
});

describe("size-wait interception", () => {
  let chrome;
  let bg;
  let listeners;

  const bigItem = (id) => ({
    id,
    url: "https://example.com/big.iso",
    fileSize: -1,
    state: "in_progress",
    startTime: new Date().toISOString(),
  });

  beforeEach(() => {
    const shared = {
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "" },
    };
    chrome = makeChrome(shared);
    bg = loadBackground(chrome);
    listeners = chrome._listeners;
  });

  const intercepted = () =>
    chrome._calls.some(
      ([name, url]) =>
        name === "handoff" && url === "https://example.com/big.iso"
    );
  const cancelled = (id) =>
    chrome._calls.some(([name, arg]) => name === "cancel" && arg === id);


  test("pauses an in-progress browser download before the Grab request and resumes on rejection", async () => {
    const id = 101;
    const item = {
      ...bigItem(id),
      filename: "/downloads/big.iso",
      fileSize: 200 * MiB,
      state: "in_progress",
    };
    chrome._downloads.set(id, { ...item, paused: false });
    const originalFetch = globalThis.fetch;
    const order = [];
    let releasePost;
    let postStarted;
    const postStartedPromise = new Promise((resolve) => { postStarted = resolve; });
    const postGate = new Promise((resolve) => { releasePost = resolve; });
    const realFetch = originalFetch;
    globalThis.fetch = async (url, options = {}) => {
      if (options.method === "POST") {
        order.push("post");
        postStarted();
        assert.equal(chrome._downloads.get(id).paused, true);
        await postGate;
        return { status: 400, ok: false };
      }
      return realFetch(url, options);
    };
    const originalPause = chrome.downloads.pause;
    const originalResume = chrome.downloads.resume;
    chrome.downloads.pause = async (downloadId) => {
      order.push("pause");
      await originalPause(downloadId);
    };
    chrome.downloads.resume = async (downloadId) => {
      order.push("resume");
      await originalResume(downloadId);
    };

    try {
      const intercepting = bg.interceptDownload(item);
      await postStartedPromise;
      assert.equal(chrome._downloads.get(id).paused, true);
      assert.deepEqual(order, ["pause", "post"], "the browser is paused before the POST can wait");
      releasePost();
      await intercepting;
      assert.deepEqual(order, ["pause", "post", "resume"]);
      assert.equal(chrome._downloads.get(id).paused, false);
      assert.equal(cancelled(id), false, "a rejected handoff keeps the browser copy");
    } finally {
      releasePost();
      globalThis.fetch = originalFetch;
    }
  });

  test("Firefox keeps rejected automatic downloads running without calling pause or resume", async () => {
    const scenarios = [
      {
        name: "Grab rejects the handoff",
        post: async () => ({ status: 500, ok: false, headers: { get: () => null } }),
      },
      {
        name: "Grab opens a New Download card",
        post: async () => ({ status: 202, ok: true, headers: { get: () => null } }),
      },
      {
        name: "Grab is not running",
        unavailable: true,
      },
    ];

    for (const [index, scenario] of scenarios.entries()) {
      const id = 150 + index;
      const localChrome = makeChrome({
        localSettings: pairedLocal(),
        syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "" },
      });
      localChrome.runtime.getBrowserInfo = async () => ({ name: "Firefox" });
      const item = {
        ...bigItem(id),
        filename: "/downloads/firefox-fallback.iso",
        fileSize: 200 * MiB,
        state: "in_progress",
      };
      const browserItem = { ...item, paused: false };
      localChrome._downloads.set(id, browserItem);

      // Firefox's downloads.pause() reports success but transitions the item
      // to interrupted; it cannot be resumed like a Chromium paused item.
      localChrome.downloads.pause = async (downloadId) => {
        localChrome._calls.push(["pause", downloadId]);
        const current = localChrome._downloads.get(downloadId);
        current.state = "interrupted";
        current.paused = true;
      };
      localChrome.downloads.resume = async (downloadId) => {
        localChrome._calls.push(["resume", downloadId]);
        throw new Error("interrupted Firefox download cannot be resumed");
      };

      const previousFetch = globalThis.fetch;
      const bg = loadBackground(localChrome);
      const defaultFetch = globalThis.fetch;
      globalThis.fetch = async (url, options = {}) => {
        if (scenario.unavailable) throw new Error("connection refused");
        if (options.method === "POST") return scenario.post();
        return defaultFetch(url, options);
      };

      try {
        await bg.interceptDownload(item);

        assert.equal(
          browserItem.state,
          "in_progress",
          scenario.name + ": the browser download must not become interrupted",
        );
        assert.equal(browserItem.paused, false);
        assert.equal(
          localChrome._calls.some(([name]) => name === "pause"),
          false,
          scenario.name + ": Firefox pause must not be called",
        );
        assert.equal(
          localChrome._calls.some(([name]) => name === "resume"),
          false,
          scenario.name + ": Firefox resume must not be needed",
        );
        assert.equal(
          localChrome._calls.some(([name, downloadId]) => name === "cancel" && downloadId === id),
          false,
          scenario.name + ": rejected handoffs must keep the browser copy",
        );
        assert.equal(localChrome._local[`pausedBrowserDownload:${id}`], undefined);
      } finally {
        globalThis.fetch = previousFetch;
      }
    }
  });

  test("keeps the browser download paused until successful Grab acceptance is cleaned up", async () => {
    const id = 102;
    const item = {
      ...bigItem(id),
      filename: "/downloads/big.iso",
      fileSize: 200 * MiB,
      state: "in_progress",
    };
    chrome._downloads.set(id, { ...item, paused: false });
    const originalFetch = globalThis.fetch;
    const order = [];
    const realFetch = originalFetch;
    globalThis.fetch = async (url, options = {}) => {
      if (options.method === "POST") {
        order.push("post");
        assert.equal(chrome._downloads.get(id).paused, true);
      }
      return realFetch(url, options);
    };
    const originalPause = chrome.downloads.pause;
    chrome.downloads.pause = async (downloadId) => {
      order.push("pause");
      await originalPause(downloadId);
    };

    try {
      await bg.interceptDownload(item);
      assert.deepEqual(order, ["pause", "post"]);
      assert.equal(cancelled(id), true, "Grab acceptance cancels the paused browser copy");
      assert.equal(chrome._downloads.get(id).paused, true, "the browser copy is never resumed on success");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("does not park downloads while automatic interception is unpaired", async () => {
    const unpairedChrome = makeChrome({
      localSettings: {},
      syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "pdf" },
    });
    loadBackground(unpairedChrome);
    const download = {
      id: 92,
      url: "https://example.com/download?id=92",
      fileSize: -1,
      state: "in_progress",
    };
    unpairedChrome._downloads.set(download.id, { ...download });

    await unpairedChrome._listeners["downloads.onCreated"](download);

    assert.equal(unpairedChrome._session.has("pendingSize:92"), false);
    assert.equal(unpairedChrome._alarms.has("size-wait:92"), false);
    assert.equal(
      unpairedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "unpaired users keep the browser download without pending state",
    );
  });

  test("drops a pending handoff with an unresolved attempt marker after worker restart", async () => {
    const id = 93;
    const shared = {
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 1, skipTypes: "" },
      session: new Map([
        [`pendingSize:${id}`, Date.now() - 1],
        [`pendingHandoffAttempt:${id}`, true],
      ]),
      downloads: new Map(),
    };
    const restartedChrome = makeChrome(shared);
    restartedChrome._downloads.set(id, {
      ...bigItem(id),
      filename: "/downloads/big.iso",
      fileSize: 200 * MiB,
      state: "in_progress",
    });
    const restarted = loadBackground(restartedChrome);

    await restarted.decidePending(id);

    assert.equal(
      restartedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "an outcome-unknown handoff must not be replayed",
    );
    assert.equal(restartedChrome._session.has(`pendingSize:${id}`), false);
    assert.equal(restartedChrome._session.has(`pendingHandoffAttempt:${id}`), false);
    assert.equal(restartedChrome._downloads.get(id).state, "in_progress");
  });

  test("drops a pending handoff when a claim already exists", async () => {
    const id = 94;
    const shared = {
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 1, skipTypes: "" },
      session: new Map([
        [`pendingSize:${id}`, Date.now() - 1],
        [`claimedDownload:${id}`, true],
      ]),
      downloads: new Map(),
    };
    const restartedChrome = makeChrome(shared);
    restartedChrome._downloads.set(id, {
      ...bigItem(id),
      filename: "/downloads/big.iso",
      fileSize: 200 * MiB,
      state: "in_progress",
    });
    const restarted = loadBackground(restartedChrome);

    await restarted.decidePending(id);

    assert.equal(
      restartedChrome._calls.some(([name]) => name === "handoff"),
      false,
      "a persisted claim must not cause another POST",
    );
    assert.ok(
      restartedChrome._calls.some(([name, downloadId]) => name === "cancel" && downloadId === id),
      "recovery cancels the browser copy already accepted by Grab",
    );
    assert.ok(restartedChrome._calls.some(([name, downloadId]) => name === "removeFile" && downloadId === id));
    assert.ok(
      restartedChrome._calls.some(([name, query]) => name === "erase" && query.id === id),
    );
    assert.equal(restartedChrome._session.has(`claimedDownload:${id}`), false);
    assert.equal(restartedChrome._session.has(`pendingSize:${id}`), false);
  });

  test("a download with no session-start marker is left to the browser", async () => {
    chrome._session.delete("browserStartTime");
    const item = {
      ...bigItem(41),
      fileSize: 200 * MiB,
      filename: "/downloads/big.iso",
      startTime: new Date(Date.now() - 10_000).toISOString(),
    };
    chrome._downloads.set(41, { ...item, state: "in_progress" });

    await listeners["downloads.onCreated"](item);

    assert.equal(intercepted(), false, "unknown-age downloads are not handed off");
    assert.equal(cancelled(41), false);
    assert.equal(
      typeof chrome._session.get("browserStartTime"),
      "number",
      "the marker is seeded so later downloads are not wedged",
    );

    const next = {
      ...bigItem(44),
      fileSize: 200 * MiB,
      filename: "/downloads/big.iso",
      startTime: new Date().toISOString(),
    };
    chrome._downloads.set(44, { ...next, state: "in_progress" });
    await listeners["downloads.onCreated"](next);
    assert.equal(cancelled(44), true, "the next download intercepts normally");
  });

  test("interception revalidates settings immediately before posting", async () => {
    const originalGet = chrome.storage.sync.get;
    let syncReads = 0;
    chrome.storage.sync.get = async (defaults) => {
      if (defaults && Object.hasOwn(defaults, "interceptDownloads")) {
        syncReads += 1;
        if (syncReads > 1) return { ...defaults, interceptDownloads: false };
      }
      return originalGet(defaults);
    };
    const item = { ...bigItem(42), fileSize: 200 * MiB, filename: "/downloads/big.iso" };
    chrome._downloads.set(42, { ...item, state: "in_progress" });

    await listeners["downloads.onCreated"](item);

    assert.equal(intercepted(), false, "the mid-flight opt-out wins");
    assert.equal(cancelled(42), false);
  });

  test("an overlong loopback final URL is never handed off", async () => {
    // The post-redirect URL is too long to hand over, so the original
    // public URL would be sent instead. The redirect target is loopback:
    // Grab must not be pointed at a local endpoint through it. Driven
    // through interceptDownload directly: both event callers guard
    // finalUrl already, so this pins the function's own contract.
    const item = {
      ...bigItem(45),
      fileSize: 200 * MiB,
      filename: "/downloads/big.iso",
      finalUrl: `http://127.0.0.1:9412/${"a".repeat(2100)}`,
    };
    chrome._downloads.set(45, { ...item, state: "in_progress" });

    await bg.interceptDownload(item);

    assert.equal(
      intercepted(),
      false,
      "a loopback redirect target must not be handed off under its public URL",
    );
    assert.equal(cancelled(45), false, "the browser keeps the download");
  });

  test("interceptDownload refuses a private download item on its own", async () => {
    // Both event callers already filter private downloads, so this pins the
    // function's own guard: a private item passed directly must never be
    // POSTed, cancelled, or removed from the browser.
    const originalFetch = globalThis.fetch;
    const fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      return { status: 200, ok: true, json: async () => ({}) };
    };
    try {
      const item = {
        ...bigItem(96),
        fileSize: 200 * MiB,
        filename: "/downloads/big.iso",
        incognito: true,
        cookieStoreId: "firefox-private",
        referer: "https://example.com/private-page",
      };
      chrome._downloads.set(96, { ...item, state: "in_progress" });

      await bg.interceptDownload(item);

      assert.equal(
        fetchCalls.length,
        0,
        "a private download item must not reach Grab at all",
      );
      assert.equal(cancelled(96), false, "the browser keeps the private download");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("downloads.onChanged settles when session storage is unavailable", async () => {
    // A rejection here would surface as an unhandled rejection in the worker;
    // the listener must fail safe: the parked marker stays in session storage
    // for the next alarm or event instead of being dropped.
    chrome._session.set("pendingSize:46", Date.now() - 1);
    const originalGet = chrome.storage.session.get;
    chrome.storage.session.get = async () => {
      throw new Error("session storage unavailable");
    };
    try {
      await listeners["downloads.onChanged"]({
        id: 46,
        state: { current: "complete" },
      });
    } finally {
      chrome.storage.session.get = originalGet;
    }
    assert.ok(
      chrome._session.has("pendingSize:46"),
      "the parked download survives an unreadable state check",
    );
  });

  test("size-wait alarms settle when session storage is unavailable", async () => {
    // The alarm path is the third async listener on the same storage reads as
    // onChanged/onAdded. A rejection must be handled, not escape the worker.
    const originalGet = chrome.storage.session.get;
    chrome.storage.session.get = async () => {
      throw new Error("session storage unavailable");
    };
    try {
      const settled = listeners["alarms.onAlarm"]({ name: "size-wait:47" });
      assert.ok(
        settled && typeof settled.then === "function",
        "the alarm handler returns its settled promise",
      );
      await settled;
    } finally {
      chrome.storage.session.get = originalGet;
    }
  });

  test("downloads.onCreated settles when settings storage is unavailable", async () => {
    const originalGet = chrome.storage.sync.get;
    chrome.storage.sync.get = async () => {
      throw new Error("sync storage unavailable");
    };
    try {
      await listeners["downloads.onCreated"]({
        id: 48,
        url: "https://example.com/big.iso",
        fileSize: -1,
      });
      assert.equal(
        cancelled(48),
        false,
        "an unreadable settings read leaves the download to the browser",
      );
    } finally {
      chrome.storage.sync.get = originalGet;
    }
  });

  test("an outcome-unknown attempt marker blocks a direct replay", async () => {
    chrome._session.set("pendingHandoffAttempt:43", true);
    const item = { ...bigItem(43), fileSize: 200 * MiB, filename: "/downloads/big.iso" };
    chrome._downloads.set(43, { ...item, state: "in_progress" });

    await listeners["downloads.onCreated"](item);

    assert.equal(intercepted(), false, "an unclaimed first handoff is not replayed");
    assert.equal(cancelled(43), false, "the browser copy stays");
  });

  test("finished onChanged releases a claim without deleting a completed copy", async () => {
    chrome._session.set("pendingSize:44", Date.now() - 1);
    chrome._session.set("pendingHandoffAttempt:44", true);
    chrome._session.set("claimedDownload:44", true);
    const item = {
      ...bigItem(44),
      fileSize: 200 * MiB,
      filename: "/downloads/big.iso",
      state: "complete",
    };
    chrome._downloads.set(44, item);

    await listeners["downloads.onChanged"]({ id: 44, state: { current: "complete" } });

    assert.equal(
      chrome._calls.some(([name, id]) => name === "removeFile" && id === 44),
      false,
      "a browser file that already completed is kept for a failed Grab fetch",
    );
    assert.equal(chrome._session.has("claimedDownload:44"), false);
    assert.equal(chrome._session.has("pendingSize:44"), false);
    assert.equal(chrome._session.has("pendingHandoffAttempt:44"), false);
  });

  test("leaves a skipped download alone when only its filename shows the type", async () => {
    const shared = {
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "zip" },
    };
    const skippedChrome = makeChrome(shared);
    loadBackground(skippedChrome);
    const download = {
      id: 8,
      url: "https://example.com/download?id=8",
      filename: "/home/user/Downloads/report.zip",
      fileSize: 200 * MiB,
    };
    skippedChrome._downloads.set(8, { ...download, state: "in_progress" });
    await skippedChrome._listeners["downloads.onCreated"](download);
    assert.equal(
      skippedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "the browser keeps the skipped file",
    );
  });

  test("the size-wait decision honours a filename that arrives after parking", async () => {
    const shared = {
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "zip" },
    };
    const skippedChrome = makeChrome(shared);
    loadBackground(skippedChrome);
    const download = {
      id: 8,
      url: "https://example.com/download?id=8",
      fileSize: -1,
    };
    skippedChrome._downloads.set(8, { ...download, state: "in_progress" });
    await skippedChrome._listeners["downloads.onCreated"](download);
    assert.equal(skippedChrome._session.has("pendingSize:8"), true);

    // The server names the file while the size is still unknown.
    skippedChrome._downloads.set(8, {
      ...download,
      fileSize: 200 * MiB,
      filename: "/home/user/Downloads/report.zip",
      state: "in_progress",
    });
    await skippedChrome._listeners["downloads.onChanged"]({
      id: 8,
      fileSize: { current: 200 * MiB },
    });
    assert.equal(
      skippedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "the browser keeps the skipped file",
    );
    assert.equal(skippedChrome._session.has("pendingSize:8"), false);
  });

  test("waits for a late filename when the URL has a non-skipped extension", async () => {
    const skippedChrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "pdf" },
    });
    loadBackground(skippedChrome);
    const download = {
      id: 85,
      url: "https://example.com/download.php?id=85",
      fileSize: 200 * MiB,
      state: "in_progress",
    };
    skippedChrome._downloads.set(download.id, { ...download });
    await skippedChrome._listeners["downloads.onCreated"](download);

    assert.equal(
      skippedChrome._session.has("pendingSize:85"),
      true,
      "a non-skipped URL extension does not establish the server filename type",
    );
    assert.equal(
      skippedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "the browser copy remains active until the server filename is known",
    );

    const filename = "/home/user/Downloads/report.pdf";
    skippedChrome._downloads.set(download.id, { ...download, filename });
    await skippedChrome._listeners["downloads.onChanged"]({
      id: download.id,
      filename: { current: filename },
    });
    assert.equal(
      skippedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "the late PDF filename matches the skip list",
    );
    assert.equal(skippedChrome._session.has("pendingSize:85"), false);
    assert.equal(skippedChrome._alarms.has("size-wait:85"), false);
  });

  test("hands off an unknown-size download as soon as its filename resolves when the minimum is zero", async () => {
    const allowedChrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "pdf" },
    });
    loadBackground(allowedChrome);
    const download = {
      id: 86,
      url: "https://example.com/download?id=86",
      fileSize: -1,
      state: "in_progress",
    };
    allowedChrome._downloads.set(download.id, { ...download });
    await allowedChrome._listeners["downloads.onCreated"](download);
    assert.equal(allowedChrome._session.has("pendingSize:86"), true);

    // The server filename is known, but a chunked response never reports size.
    const filename = "/home/user/Downloads/archive.zip";
    allowedChrome._downloads.set(download.id, { ...download, filename });
    await allowedChrome._listeners["downloads.onChanged"]({
      id: download.id,
      filename: { current: filename },
    });

    assert.ok(
      allowedChrome._calls.some(
        ([name, url]) => name === "handoff" && url === download.url,
      ),
      "the allowed filename is enough when no minimum size is configured",
    );
    assert.ok(
      allowedChrome._calls.some(([name, id]) => name === "cancel" && id === download.id),
      "the browser copy is cancelled after Grab accepts the handoff",
    );
    assert.equal(allowedChrome._session.has("pendingSize:86"), false);
    assert.equal(allowedChrome._alarms.has("size-wait:86"), false);
  });

  test("waits for a late filename before applying the skip list", async () => {
    const skippedChrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "pdf" },
    });
    loadBackground(skippedChrome);
    const download = {
      id: 82,
      url: "https://example.com/download?id=82",
      fileSize: 200 * MiB,
      state: "in_progress",
    };
    skippedChrome._downloads.set(download.id, { ...download });
    await skippedChrome._listeners["downloads.onCreated"](download);
    assert.equal(skippedChrome._session.has("pendingSize:82"), true);
    assert.equal(
      skippedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "the browser download stays active until its type is known",
    );

    const filename = "/home/user/Downloads/report.pdf";
    skippedChrome._downloads.set(download.id, { ...download, filename });
    await skippedChrome._listeners["downloads.onChanged"]({
      id: download.id,
      filename: { current: filename },
    });
    assert.equal(
      skippedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "the late filename matches the skip list",
    );
    assert.equal(skippedChrome._session.has("pendingSize:82"), false);
    assert.equal(skippedChrome._alarms.has("size-wait:82"), false);
  });

  test("resumes interception when the late filename is not excluded", async () => {
    const allowedChrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "pdf" },
    });
    loadBackground(allowedChrome);
    const download = {
      id: 83,
      url: "https://example.com/download?id=83",
      fileSize: 200 * MiB,
      state: "in_progress",
    };
    allowedChrome._downloads.set(download.id, { ...download });
    await allowedChrome._listeners["downloads.onCreated"](download);
    const filename = "/home/user/Downloads/archive.zip";
    allowedChrome._downloads.set(download.id, { ...download, filename });
    await allowedChrome._listeners["downloads.onChanged"]({
      id: download.id,
      filename: { current: filename },
    });
    assert.ok(
      allowedChrome._calls.some(([name]) => name === "handoff"),
      "the non-excluded download is handed to Grab",
    );
    assert.ok(
      allowedChrome._calls.some(([name, id]) => name === "cancel" && id === download.id),
      "the browser copy is cancelled after acceptance",
    );
    assert.equal(allowedChrome._session.has("pendingSize:83"), false);
  });

  test("keeps the browser copy when no filename arrives before the deadline", async () => {
    const skippedChrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "pdf" },
    });
    loadBackground(skippedChrome);
    const download = {
      id: 84,
      url: "https://example.com/download?id=84",
      fileSize: 200 * MiB,
      state: "in_progress",
    };
    skippedChrome._downloads.set(download.id, { ...download });
    await skippedChrome._listeners["downloads.onCreated"](download);
    skippedChrome._session.set("pendingSize:84", Date.now() - 1);
    skippedChrome._listeners["alarms.onAlarm"]({ name: "size-wait:84" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
      skippedChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "an unknown type is not taken over",
    );
    assert.equal(skippedChrome._session.has("pendingSize:84"), false);
  });

  test("leaves the browser download untouched when pending session storage is full", async () => {
    const originalSet = chrome.storage.session.set;
    chrome.storage.session.set = async (values) => {
      if (Object.keys(values).some((key) => key.startsWith("pendingSize:"))) {
        throw new Error("session storage quota exceeded");
      }
      return originalSet(values);
    };
    chrome._downloads.set(91, { ...bigItem(91), state: "in_progress" });

    await listeners["downloads.onCreated"](bigItem(91));

    assert.equal(cancelled(91), false);
    assert.equal(intercepted(), false);
    assert.equal(chrome._session.has("pendingSize:91"), false);
    assert.equal(chrome._alarms.has("size-wait:91"), false);
  });

  test("parks an unknown-size download in session storage with an alarm", async () => {
    chrome._downloads.set(7, { ...bigItem(7), state: "in_progress" });
    await listeners["downloads.onCreated"](bigItem(7));
    assert.equal(chrome._session.get("pendingSize:7") !== undefined, true);
    assert.equal(chrome._alarms.has("size-wait:7"), true);
    assert.equal(intercepted(), false);
  });

  test("uses an in-worker timeout for short size waits and clears it when settled", async () => {
    const pendingTimers = [];
    const clearedTimers = [];
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (callback, delay) => {
      const timer = { callback, delay, id: 731 };
      pendingTimers.push(timer);
      return timer.id;
    };
    globalThis.clearTimeout = (id) => {
      clearedTimers.push(id);
    };

    try {
      const item = { ...bigItem(73), state: "in_progress" };
      chrome._downloads.set(item.id, { ...item });
      await listeners["downloads.onCreated"](item);

      assert.equal(pendingTimers.length, 1, "the worker schedules a local deadline");
      assert.ok(
        pendingTimers[0].delay > 0 && pendingTimers[0].delay <= 10_000,
        "the timer preserves the 10-second metadata wait instead of Chrome's alarm minimum",
      );
      assert.equal(chrome._alarms.has("size-wait:73"), true, "the restart-safe alarm remains installed");

      chrome._downloads.set(item.id, { ...item, state: "complete" });
      await listeners["downloads.onChanged"]({
        id: item.id,
        state: { current: "complete" },
      });
      assert.deepEqual(clearedTimers, [731], "settling the pending download clears its worker timer");
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test("intercepts when the size arrives above the cap", async () => {
    chrome._downloads.set(7, { ...bigItem(7), fileSize: 200 * MiB });
    await listeners["downloads.onCreated"](bigItem(7));
    await listeners["downloads.onChanged"]({
      id: 7,
      fileSize: { current: 200 * MiB },
    });
    assert.equal(cancelled(7), true);
    assert.equal(intercepted(), true);
    // Decided downloads leave no pending state behind.
    assert.equal(chrome._session.has("pendingSize:7"), false);
    assert.equal(chrome._alarms.has("size-wait:7"), false);
  });

  test("cancels the browser copy when the state lookup fails after handoff", async () => {
    const item = { ...bigItem(72), fileSize: 200 * MiB };
    chrome._downloads.set(item.id, { ...item, state: "in_progress" });
    const search = chrome.downloads.search;
    chrome.downloads.search = async (query) => {
      if (query.id === item.id) throw new Error("temporary downloads.search failure");
      return search(query);
    };

    await listeners["downloads.onCreated"](item);

    assert.equal(intercepted(), true, "Grab accepted the download");
    assert.equal(cancelled(item.id), true, "the browser copy is cancelled");
    assert.ok(
      chrome._calls.some(([name, id]) => name === "removeFile" && id === item.id),
      "the partial browser file is removed",
    );
    assert.ok(
      chrome._calls.some(([name, query]) => name === "erase" && query.id === item.id),
      "the browser history entry is erased",
    );
    assert.equal(
      chrome._session.has(`claimedDownload:${item.id}`),
      false,
      "the session claim is released",
    );
  });

  test("automatic interception forwards the browser-provided referrer", async () => {
    const referer = "https://example.com/watch/episode?id=42";
    const download = { ...bigItem(71), fileSize: 200 * MiB, referrer: referer };
    chrome._downloads.set(download.id, { ...download, state: "in_progress" });
    await listeners["downloads.onCreated"](download);

    const handoff = chrome._calls.find(([name]) => name === "handoff");
    assert.ok(handoff, "the browser download was handed to Grab");
    assert.equal(handoff[2].referer, "https://example.com/");
    assert.equal(cancelled(download.id), true);
  });

  test("leaves a small download in the browser", async () => {
    chrome._downloads.set(7, { ...bigItem(7), fileSize: 1 * MiB });
    await listeners["downloads.onCreated"](bigItem(7));
    await listeners["downloads.onChanged"]({
      id: 7,
      fileSize: { current: 1 * MiB },
    });
    assert.equal(cancelled(7), false);
    assert.equal(intercepted(), false);
  });

  test("drops the wait when the download finishes first", async () => {
    chrome._downloads.set(7, { ...bigItem(7), state: "in_progress" });
    await listeners["downloads.onCreated"](bigItem(7));
    await listeners["downloads.onChanged"]({
      id: 7,
      state: { current: "complete" },
    });
    assert.equal(cancelled(7), false);
    assert.equal(intercepted(), false);
    assert.equal(chrome._session.has("pendingSize:7"), false);
  });

  test("the alarm intercepts after the timeout with no size", async () => {
    chrome._downloads.set(7, bigItem(7));
    await listeners["downloads.onCreated"](bigItem(7));
    // Simulate the alarm firing after the deadline (packaged Chrome fires
    // no earlier than ~30s out; the stored deadline is the real timer).
    chrome._session.set("pendingSize:7", Date.now() - 1000);
    listeners["alarms.onAlarm"]({ name: "size-wait:7" });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(cancelled(7), true);
    assert.equal(intercepted(), true);
  });

  test("a restarted worker reconstructs the wait from session storage", async () => {
    // Worker A parks the download, then "dies".
    chrome._downloads.set(7, { ...bigItem(7), state: "in_progress" });
    await listeners["downloads.onCreated"](bigItem(7));
    assert.equal(chrome._session.has("pendingSize:7"), true);

    // Worker B starts with the same session storage but fresh memory.
    const shared = {
      session: chrome._session,
      downloads: chrome._downloads,
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "" },
    };
    shared.downloads.set(7, { ...bigItem(7), fileSize: 200 * MiB });
    const chromeB = makeChrome(shared);
    loadBackground(chromeB);

    await chromeB._listeners["downloads.onChanged"]({
      id: 7,
      fileSize: { current: 200 * MiB },
    });
    const interceptedB = chromeB._calls.some(
      ([name, url]) =>
        name === "handoff" && url === "https://example.com/big.iso"
    );
    assert.equal(interceptedB, true);
  });
});

describe("master interception toggle", () => {
  const item = (id) => ({
    id,
    url: "https://example.com/file.zip",
    fileSize: 200 * MiB,
    state: "in_progress",
    startTime: new Date().toISOString(),
  });

  const intercepted = (chrome, id) =>
    chrome._calls.some(
      ([name, arg]) =>
        (name === "cancel" && arg === id) ||
        (name === "handoff" && arg === "https://example.com/file.zip")
    );

  test("tabScope rejects invalid tab IDs and preserves zero", () => {
    const bg = loadBackground(makeChrome());
    assert.deepEqual(bg.tabScope(0), { tabId: 0 });
    assert.deepEqual(bg.tabScope(7), { tabId: 7 });
    for (const invalid of [-1, 1.5, NaN, Infinity, "7", null, undefined, {}]) {
      assert.equal(bg.tabScope(invalid), null, String(invalid));
    }
  });

  test("onCreated leaves the download in the browser when off", async () => {
    const chrome = makeChrome({
      syncSettings: { interceptDownloads: false },
    });
    const bg = loadBackground(chrome);
    void bg;
    await chrome._listeners["downloads.onCreated"](item(9));
    assert.equal(intercepted(chrome, 9), false);
    assert.equal(chrome._session.has("pendingSize:9"), false);
  });

  test("onCreated ignores downloads from before browser startup", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    const bg = loadBackground(chrome);
    void bg;
    // Simulate a browser restart: startup time moves to now.
    chrome._listeners["runtime.onStartup"]();
    const oldItem = {
      ...item(9),
      url: "https://example.com/old.iso",
      startTime: new Date(Date.now() - 3600000).toISOString(),
    };
    await chrome._listeners["downloads.onCreated"](oldItem);
    assert.equal(intercepted(chrome, 9), false);
  });

  test("onCreated intercepts downloads from after browser startup", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    const bg = loadBackground(chrome);
    void bg;
    chrome._session.set("browserStartTime", Date.now());
    const newItem = {
      ...item(9),
      url: "https://example.com/new.iso",
      fileSize: 100,
      startTime: new Date().toISOString(),
    };
    await chrome._listeners["downloads.onCreated"](newItem);
    assert.equal(intercepted(chrome, 9), true);
  });

  test("onCreated leaves a download with no startTime to the browser", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    const bg = loadBackground(chrome);
    void bg;
    chrome._session.set("browserStartTime", Date.now());
    const noStart = {
      ...item(9),
      url: "https://example.com/file.zip",
      fileSize: 100,
      _omitStartTime: true,
    };
    delete noStart.startTime;
    await chrome._listeners["downloads.onCreated"](noStart);
    assert.equal(intercepted(chrome, 9), false);
  });

  test("onCreated leaves a download with an unparseable startTime to the browser", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    const bg = loadBackground(chrome);
    void bg;
    chrome._session.set("browserStartTime", Date.now());
    const badStart = {
      ...item(9),
      url: "https://example.com/file.zip",
      fileSize: 100,
      startTime: "not-a-date",
    };
    await chrome._listeners["downloads.onCreated"](badStart);
    assert.equal(intercepted(chrome, 9), false);
  });

  test("automatic interception skips cookie permission and reads when forwarding is off", async () => {
    const chrome = makeChrome({
      localSettings: { ...pairedLocal(), forwardCookies: false },
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    let permissionChecks = 0;
    chrome.permissions = {
      contains: async (query) => {
        if ((query?.permissions || []).includes("cookies")) permissionChecks += 1;
        return true;
      },
    };
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{ name: "sid", value: "v", domain: "example.com" }];
    };
    const bg = loadBackground(chrome);
    void bg;
    await chrome._listeners["downloads.onCreated"](item(9));
    assert.equal(intercepted(chrome, 9), true, "the download is still handed over");
    assert.equal(permissionChecks, 0, "disabled forwarding must skip the Cookies permission API");
    assert.equal(reads, 0, "an intercept must never touch the cookie store while off");
  });

  test("the size-wait decision respects a toggle flipped off mid-wait", async () => {
    const shared = {
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "" },
    };
    const chrome = makeChrome(shared);
    const bg = loadBackground(chrome);

    chrome._downloads.set(9, { ...item(9), fileSize: -1, state: "in_progress" });
    await chrome._listeners["downloads.onCreated"]({ ...item(9), fileSize: -1 });
    assert.equal(chrome._session.has("pendingSize:9"), true);

    // The user turns interception off while the size wait is pending.
    shared.syncSettings.interceptDownloads = false;
    shared.downloads = chrome._downloads;
    shared.downloads.set(9, item(9));
    await bg.decidePending(9);

    assert.equal(intercepted(chrome, 9), false);
    // Decided downloads leave no pending state behind.
    assert.equal(chrome._session.has("pendingSize:9"), false);
  });
});

describe("keyboard shortcut handoff", () => {
  test("awaits the Promise-based tab query before sending", async () => {
    const chrome = makeChrome({ localSettings: pairedLocal() });
    loadBackground(chrome);
    chrome.tabs.query = async () => [
      { id: 22, url: "https://example.com/shortcut.zip", incognito: false },
    ];

    await chrome._listeners["commands.onCommand"]("send-tab-to-grab");
    assert.ok(
      chrome._calls.some(
        ([name, url]) => name === "handoff" && url === "https://example.com/shortcut.zip",
      ),
    );
    assert.equal(
      chrome._calls.some(([name]) => name === "tabs.update"),
      false,
      "a successful HTTP handoff does not navigate the tab",
    );
  });

  test("handles a rejected tab query without an unhandled rejection", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    chrome.tabs.query = async () => {
      throw new Error("tabs query failed");
    };

    await assert.doesNotReject(
      chrome._listeners["commands.onCommand"]("send-tab-to-grab"),
    );
  });
});

describe("context menu toggle", () => {
  test("rapid toggles stay idempotent (removeAll before create)", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const onChanged = chrome._listeners["storage.onChanged"];
    await onChanged({ showContextMenu: { newValue: false } }, "sync");
    await onChanged({ showContextMenu: { newValue: true } }, "sync");
    await onChanged({ showContextMenu: { newValue: true } }, "sync");
    const creates = chrome._calls.filter(([n]) => n === "menus.create");
    const removeAlls = chrome._calls.filter(([n]) => n === "menus.removeAll");
    assert.equal(creates.length, 2);
    assert.equal(removeAlls.length, 3);
    // Every create is preceded by a removeAll.
    let ri = 0;
    for (const [i, [name]] of chrome._calls.entries()) {
      if (name === "menus.removeAll") ri = i;
      if (name === "menus.create") assert.ok(ri < i);
    }
  });
});

describe("handoff context contract", () => {
  test("all handoff entry points reject malformed contexts instead of dropping warnings", async () => {
    const bg = loadBackground(makeChrome());
    const url = "https://example.com/context.zip";
    const invalidContexts = [
      () => bg.postToGrab(url, null),
      () => bg.postToGrab(url, "invalid"),
      () => bg.postToGrabWithRetry(url, null, []),
      () => bg.postToGrabWithRetry(url, [], []),
      () => bg.wakeGrabAndWait(url, undefined, false, null),
      () => bg.wakeGrabAndWait(url, undefined, false, []),
    ];

    for (const invoke of invalidContexts) {
      await assert.rejects(invoke, {
        name: "TypeError",
        message: "Handoff context must be a non-array object.",
      });
    }
  });
});

describe("handoff tab separation (review fix 1)", () => {
  test("automatic interception hands off over HTTP, never navigating any tab", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    loadBackground(chrome);
    await chrome._listeners["downloads.onCreated"]({
      id: 31,
      url: "https://example.com/big.iso",
      fileSize: -1,
      startTime: new Date().toISOString(),
    });
    const viaHttp = chrome._calls.some(
      ([name, url]) => name === "handoff" && url === "https://example.com/big.iso"
    );
    const anyTab = chrome._calls.some(
      ([name]) => name === "tabs.update" || name === "tabs.create"
    );
    assert.equal(viaHttp, true);
    assert.equal(anyTab, false);
  });

  test("a sniffed caption request does not clobber the tracklist language for the same URL", async () => {
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    const tabId = 53;
    const url = "https://qqqcdn.example/inters/abc/MjYxNTc5LTEtNUVuZ2xpc2g.vtt";
    await bg._restoreVideoFinds(tabId);
    // Tracklist note first (labeled from the player config), then the
    // player's own VTT request is sniffed: its opaque URL derives no
    // language, and must not erase the labeled entry for the same URL.
    bg.noteCaption(tabId, 0, url, "text/vtt", 1000, "en");
    bg.noteCaption(tabId, 0, url, "text/vtt", 2000, "", true);

    const candidates = bg.captionCandidatesForFrame(tabId, 0);
    assert.equal(candidates.length, 1);
    assert.equal(
      candidates[0].language,
      "en",
      "tracklist language survives the sniffed re-note",
    );
    assert.equal(
      candidates[0].frameSniffed,
      true,
      "sniffed provenance survives the merge too",
    );
  });

  test("caption restore merge keeps the labeled entry for a duplicate URL", async () => {
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    const tabId = 54;
    const url = "https://qqqcdn.example/inters/abc/MjYxNTc5LTEtNUVuZ2xpc2g.vtt";
    await bg._restoreVideoFinds(tabId);
    bg.noteCaption(tabId, 0, url, "text/vtt", 500, "en");
    const finds = bg._videoFinds.get(tabId);
    // A restored snapshot carrying both notes for one URL (tracklist note
    // with language, sniffed note without) must keep the label.
    finds.captionsByFrame.set(0, [
      { url, contentType: "text/vtt", observedAt: 1000, language: "en", frameSniffed: false },
      { url, contentType: "text/vtt", observedAt: 2000, language: "", frameSniffed: true },
    ]);

    const candidates = bg.captionCandidatesForFrame(tabId, 0);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].language, "en", "restore merge keeps the tracklist language");
    assert.equal(candidates[0].frameSniffed, true, "restore merge keeps sniffed provenance");
  });

  test("a multi-language tracklist fits the per-frame caption budget", async () => {
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    const tabId = 55;
    const mediaUrl = "https://cdn.example.com/movie.mp4";
    const startedAt = Date.now();
    await bg._restoreVideoFinds(tabId);
    // A JW-style 30-track list: the user's language (English, 7th) must
    // survive storage and the send slice so Grab-side preference ordering
    // has it available to select.
    for (let i = 0; i < 30; i += 1) {
      bg.noteCaption(
        tabId, 0,
        `https://subs.example.com/track-${i}.vtt`,
        "text/vtt",
        startedAt + 100 + i,
        i === 6 ? "en" : `l${i}`,
      );
    }
    bg._videoFinds.get(tabId).frames.set(0, [{
      src: mediaUrl,
      blob: false,
      elementId: 1,
      loadStartedAt: startedAt,
    }]);

    const candidates = bg.captionCandidatesForStream(tabId, 0, mediaUrl);
    assert.equal(candidates.length, 30, "all tracks fit the per-frame budget");
    assert.ok(
      candidates.some((candidate) => candidate.language === "en"),
      "the English candidate reaches the handoff set",
    );
  });

  test("generic video context menu sends the page URL for a direct HTML5 source", async () => {
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    const tabId = 52;
    const pageUrl = "https://site.example.com/article";
    const framePageUrl = "https://player.example.com/watch";
    const mediaUrl = "https://cdn.example.com/movie.mp4";
    const captionUrl = "https://subs.example.com/movie.en.vtt";
    const startedAt = Date.now();

    await bg._restoreVideoFinds(tabId);
    bg.noteCaption(tabId, 0, captionUrl, "text/vtt", startedAt + 100, "en");
    bg._videoFinds.get(tabId).frames.set(0, [{
      src: mediaUrl,
      blob: false,
      elementId: 1,
      loadStartedAt: startedAt,
    }]);
    assert.deepEqual(
      bg.captionCandidatesForStream(tabId, 0, mediaUrl).map((candidate) => candidate.url),
      [captionUrl],
      "the caption candidate must match the direct HTML5 player before handoff",
    );

    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        mediaType: "video",
        srcUrl: mediaUrl,
        pageUrl,
        frameUrl: framePageUrl,
        frameId: 0,
      },
      { id: tabId, url: pageUrl },
    );

    const handoff = chrome._calls.find(([name]) => name === "handoff");
    assert.ok(handoff, "the video's page URL is handed to Grab");
    assert.equal(
      handoff[1],
      framePageUrl,
      "the page in the frame that opened the context menu must be sent instead of the outer tab URL",
    );
    assert.equal(
      handoff[2].captions,
      undefined,
      "captions remain with the detected-video submenu",
    );
  });

  test("generic video context menu sends the page URL for an opaque blob player", async () => {
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    const tabId = 53;
    const pageUrl = "https://player.example.com/watch";
    const blobUrl = "blob:https://player.example.com/opaque-player";
    const manifestUrl = "https://cdn.example.com/stream/master.m3u8";
    const captionUrl = "https://subs.example.com/stream.fr.vtt";
    const startedAt = Date.now();

    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: manifestUrl,
      timeStamp: startedAt - 50,
      responseHeaders: [{
        name: "content-type",
        value: "application/vnd.apple.mpegurl",
      }],
    });
    bg.noteCaption(tabId, 0, captionUrl, "text/vtt", startedAt + 100, "fr");
    const video = {
      src: null,
      blob: true,
      blobUrl,
      elementId: 2,
      loadStartedAt: startedAt,
    };
    bg._videoFinds.get(tabId).frames.set(0, [video]);

    assert.equal(
      await bg.resolvedBlobVideoUrlForFrame(tabId, 0, video),
      manifestUrl,
      "the opaque blob player must resolve to its sniffed HTTP manifest",
    );
    assert.deepEqual(
      bg.captionCandidatesForStream(tabId, 0, manifestUrl).map((candidate) => candidate.url),
      [captionUrl],
      "the caption candidate must match the resolved blob player before handoff",
    );

    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        mediaType: "video",
        srcUrl: blobUrl,
        pageUrl,
        frameUrl: pageUrl,
        frameId: 0,
      },
      { id: tabId, url: pageUrl },
    );

    const handoff = chrome._calls.find(([name]) => name === "handoff");
    assert.ok(handoff, "the video's page URL is handed to Grab");
    assert.equal(handoff[1], pageUrl);
    assert.equal(
      handoff[2].captions,
      undefined,
      "captions remain with the detected-video submenu",
    );
  });

  test("explicit context-menu send uses HTTP handoff when Grab is up", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    await chrome._listeners["menus.onClicked"](
      { menuItemId: "sendToGrab", linkUrl: "https://example.com/f.zip" },
      null
    );
    const handoffUsed = chrome._calls.some(
      ([name, url]) => name === "handoff" && url === "https://example.com/f.zip"
    );
    const navigated = chrome._calls.some(([name]) => name === "tabs.update");
    assert.equal(handoffUsed, true);
    assert.equal(navigated, false);
  });

  test("explicit context-menu send falls back to tab navigation when Grab is down", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    bg._setWakeTimeout(0);
    globalThis.fetch = async () => {
      throw new Error("connection refused");
    };
    await chrome._listeners["menus.onClicked"](
      { menuItemId: "sendToGrab", linkUrl: "https://example.com/f.zip" },
      null
    );
    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.deepEqual(
      updates.map(([, args]) => args.url),
      ["grab://https/example.com/f.zip"],
      "one navigation carries the link; no bare wake first",
    );
    const viaBackgroundTab = chrome._calls.some(
      ([name]) => name === "tabs.create"
    );
    assert.equal(viaBackgroundTab, false);
  });

  test("explicit send shows a toolbar hint after exhausted 429 retries", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    bg._setSleep(async () => {});
    globalThis.fetch = async (url) =>
      String(url).includes("/hello")
        ? { status: 503, ok: false }
        : { status: 429, ok: false };
    await chrome._listeners["menus.onClicked"](
      { menuItemId: "sendToGrab", linkUrl: "https://example.com/f.zip" },
      { id: 5 }
    );
    assert.equal(
      chrome._calls.some(([name, args]) => name === "action.setBadgeText" && args.text === "!"),
      false,
      "warnings stay in the toolbar title, not as a persistent badge"
    );
    assert.ok(
      chrome._calls.some(([name, args]) => name === "action.setTitle" && args.tabId === 5 && /queue is full/.test(args.title)),
      "the title should explain exhausted queue-full retries"
    );
  });

  test("explicit send does not fall back to grab:// when Grab answers 409", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    // Grab opened the card (or the user declined): it handled the URL.
    // Falling back to grab:// would duplicate the handoff.
    globalThis.fetch = async (url) =>
      String(url).includes("/hello")
        ? { status: 503, ok: false }
        : { status: 409, ok: false };
    await chrome._listeners["menus.onClicked"](
      { menuItemId: "sendToGrab", linkUrl: "https://example.com/f.zip" },
      null
    );
    const navigated = chrome._calls.some(([name]) => name === "tabs.update");
    assert.equal(navigated, false);
  });

  test("an indeterminate explicit send warns and never falls back to grab://", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    const requests = [];
    try {
      globalThis.fetch = async (url, opts = {}) => {
        requests.push({ url, opts });
        if (opts.method === "GET") return { status: 503, ok: false };
        throw new Error("connection reset after Grab accepted the POST");
      };

      await chrome._listeners["menus.onClicked"](
        { menuItemId: "sendToGrab", linkUrl: "https://example.com/f.zip" },
        null
      );

      assert.equal(requests.filter(({ opts }) => opts.method === "GET").length, 1);
      assert.equal(requests.filter(({ opts }) => opts.method === "POST").length, 1);
      assert.equal(
        chrome._calls.some(([name]) => name === "tabs.update" || name === "tabs.create"),
        false,
        "an indeterminate POST must not trigger grab:// fallback",
      );
      assert.equal(
        chrome._calls.some(
          ([name, args]) =>
            name === "action.setBadgeText" && args.text === "!",
        ),
        false,
        "an indeterminate outcome leaves no persistent badge",
      );
      assert.ok(
        chrome._calls.some(
          ([name, args]) =>
            name === "action.setTitle" && /may have received this URL.*Check Grab before retrying/.test(args.title),
        ),
        "the toolbar warning must tell the user to check Grab before retrying",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("main menu on video element uses the video's page URL, not the stream", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    // Simulate video detection for tab 1.
    const sender = { id: chrome.runtime.id, tab: { id: 1, url: "https://example.com/" }, frameId: 0 };
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://example.com/streamer/", title: "Stream" }],
      },
      sender,
      () => {}
    );
    // Right-click on the video element (blob: srcUrl), main menu item.
    let postedUrl = null;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes("/hello")) return { status: 503, ok: false };
      postedUrl = JSON.parse(opts.body).url;
      return { status: 200, ok: true };
    };
    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        mediaType: "video",
        srcUrl: "blob:https://example.com/abc",
        pageUrl: "https://example.com/",
      },
      { id: 1 }
    );
    assert.equal(postedUrl, "https://example.com/");
  });

  test("video right-click sends the page URL with several detected streams", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const sender = { id: chrome.runtime.id, tab: { id: 2, url: "https://example.com/feed" }, frameId: 0 };
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [
          { src: "blob:https://example.com/v1", blob: true, title: "First" },
          { src: "https://cdn.example.com/v2.mp4", title: "Second" },
        ],
      },
      sender,
      () => {}
    );
    // Right-click the second video (direct URL src).
    let postedUrl = null;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes("/hello")) return { status: 503, ok: false };
      postedUrl = JSON.parse(opts.body).url;
      return { status: 200, ok: true };
    };
    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        mediaType: "video",
        srcUrl: "https://cdn.example.com/v2.mp4",
        pageUrl: "https://example.com/feed",
      },
      { id: 2 }
    );
    assert.equal(postedUrl, "https://example.com/feed");
  });

  test("empty re-report keeps known videos for the detected submenu", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    await chrome._listeners["tabs.onActivated"]({ tabId: 7 });
    const sender = { id: chrome.runtime.id, tab: { id: 7, url: "https://example.com/" }, frameId: 0 };
    // Initial report with a played video.
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/clip.mp4" }],
      },
      sender,
      () => {}
    );
    await new Promise((r) => setTimeout(r, 50));
    // Live site swaps the <video> element; the new one hasn't played yet.
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [] },
      sender,
      () => {}
    );
    await new Promise((r) => setTimeout(r, 50));
    // The main menu fallback should still find the preserved video.
    let postedUrl = null;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes("/hello")) return { status: 503, ok: false };
      postedUrl = JSON.parse(opts.body).url;
      return { status: 200, ok: true };
    };
    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        mediaType: "video",
        srcUrl: "blob:https://example.com/abc",
        pageUrl: "https://example.com/",
      },
      { id: 7 }
    );
    assert.equal(postedUrl, "https://example.com/");
  });

  test("authoritative empty report removes a stopped video from the context menu", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    await chrome._listeners["tabs.onActivated"]({ tabId: 8 });
    const sender = { id: chrome.runtime.id, tab: { id: 8, url: "https://example.com/" }, frameId: 0 };
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/playing.mp4" }],
      },
      sender,
      () => {}
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      chrome._calls.some(([name, id]) => name === "menus.create" && id === "grabVideos"),
      true,
      "playing video should create the detected-video menu"
    );

    const callsBeforeStop = chrome._calls.length;
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [], replaceFrame: true },
      sender,
      () => {}
    );
    await new Promise((r) => setTimeout(r, 50));

    assert.deepEqual(chrome._calls.slice(callsBeforeStop).filter(([name]) => name === "menus.create").map(([, id]) => id).filter((id) => String(id).startsWith("grabVideo:")), []);
    assert.ok(
      chrome._calls.slice(callsBeforeStop).some(([name, id]) => name === "menus.remove" && id === "grabVideos"),
      "detected-video menu should be removed after playback stops"
    );
    assert.ok(
      chrome._calls.slice(callsBeforeStop).some(([name, args]) => name === "action.setBadgeText" && args.tabId === 8 && args.text === ""),
      "video badge should clear after playback stops"
    );
  });

  test("a blob: media URL falls back to the page URL for extraction", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        srcUrl: "blob:https://example.com/uuid",
        pageUrl: "https://example.com/room/user",
      },
      null
    );
    const sent = chrome._calls.some(
      ([name, url]) =>
        name === "handoff" && url === "https://example.com/room/user"
    );
    assert.equal(sent, true);
  });

  test("a usable media URL is still preferred over the page URL", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        srcUrl: "https://cdn.example.com/v.mp4",
        pageUrl: "https://example.com/watch/1",
      },
      null
    );
    const sent = chrome._calls.some(
      ([name, url]) => name === "handoff" && url === "https://cdn.example.com/v.mp4"
    );
    assert.equal(sent, true);
  });

  test("a magnet link passes through unwrapped", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        linkUrl: "magnet:?xt=urn:btih:abc",
        pageUrl: "https://example.com/x",
      },
      null
    );
    const raw = chrome._calls.some(
      ([name, arg]) =>
        name === "tabs.update" && arg.url === "magnet:?xt=urn:btih:abc"
    );
    assert.equal(raw, true);
  });
});

describe("size-wait deadline design (review fixes 2 and 3)", () => {
  const settings = () => ({
    localSettings: pairedLocal(),
    syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "" },
  });
  const item = (id) => ({
    id,
    url: "https://example.com/big.iso",
    fileSize: -1,
    state: "in_progress",
    startTime: new Date().toISOString(),
  });
  const handedOff = (chrome) =>
    chrome._calls.some(([name]) => name === "handoff");

  test("parkForSize stores the deadline the alarm wakes for", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const before = Date.now();
    await bg.parkForSize({ id: 21, url: "https://example.com/x" });
    const deadline = chrome._session.get("pendingSize:21");
    assert.ok(deadline >= before + bg.SIZE_WAIT_MS);
    assert.ok(deadline <= Date.now() + bg.SIZE_WAIT_MS);
    assert.equal(chrome._alarms.get("size-wait:21").when, deadline);
  });

  test("a download finishing during parkForSize is left alone", async () => {
    const chrome = makeChrome(settings());
    loadBackground(chrome);
    chrome._downloads.set(11, item(11));
    // Race: the download completes while the pending state is being written.
    const origSet = chrome.storage.session.set;
    chrome.storage.session.set = async (obj) => {
      const dl = chrome._downloads.get(11);
      if (dl) dl.state = "complete";
      return origSet(obj);
    };
    await chrome._listeners["downloads.onCreated"](item(11));
    // onCreated re-queried after persisting and dropped the parked entry.
    assert.equal(chrome._session.has("pendingSize:11"), false);
    assert.equal(chrome._alarms.has("size-wait:11"), false);
    assert.equal(handedOff(chrome), false);
    assert.equal(
      chrome._calls.some(([name]) => name === "cancel"),
      false
    );
  });

  test("the alarm does not intercept an already-completed download", async () => {
    const chrome = makeChrome(settings());
    const bg = loadBackground(chrome);
    chrome._downloads.set(12, item(12));
    await chrome._listeners["downloads.onCreated"](item(12));
    assert.equal(chrome._session.has("pendingSize:12"), true);
    chrome._downloads.get(12).state = "complete";
    await bg.decidePending(12);
    // No handoff through any channel, and the browser download is untouched.
    assert.equal(handedOff(chrome), false);
    assert.equal(
      chrome._calls.some(
        ([name, arg]) =>
          name === "tabs.update" &&
          typeof arg.url === "string" &&
          arg.url.startsWith("grab:")
      ),
      false
    );
    assert.equal(
      chrome._calls.some(([name]) => name === "cancel" || name === "removeFile"),
      false
    );
    assert.equal(chrome._session.has("pendingSize:12"), false);
  });

  test("an early decidePending re-parks instead of intercepting", async () => {
    const chrome = makeChrome(settings());
    const bg = loadBackground(chrome);
    chrome._downloads.set(13, item(13));
    await chrome._listeners["downloads.onCreated"](item(13));
    // A stray call before the deadline with the size still unknown must not
    // intercept: the stored deadline decides.
    await bg.decidePending(13);
    assert.equal(handedOff(chrome), false);
    assert.equal(chrome._session.has("pendingSize:13"), true);
    assert.equal(chrome._alarms.has("size-wait:13"), true);
  });

  test("concurrent decidePending calls hand off only once (review finding)", async () => {
    const chrome = makeChrome(settings());
    const bg = loadBackground(chrome);
    chrome._downloads.set(14, item(14));
    // Deadline already past, so decidePending intercepts instead of re-parking.
    chrome._session.set("pendingSize:14", Date.now() - 1000);
    // An alarm and a size-change event arriving together.
    await Promise.all([bg.decidePending(14), bg.decidePending(14)]);
    const handoffs = chrome._calls.filter(
      ([name]) => name === "handoff"
    );
    assert.equal(handoffs.length, 1);
  });
});

describe("toolbar opens the popup", () => {
  test("no onClicked handler: the manifest popup hosts settings now", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    // With default_popup set, action.onClicked never fires; the popup UI
    // (popup.html) owns the settings. There must be no grab: navigation
    // from a toolbar click path.
    assert.equal(
      chrome._listeners["action.onClicked"],
      undefined
    );
  });
});

describe("HTTP handoff to Grab", () => {
  const ENDPOINT = "http://127.0.0.1:9412/add?confirm=1";
  let chrome, bg, fetchCalls;

  /// Install a fetch that answers each call with the next status in `statuses`
  /// (the last one repeats); the string "down" rejects like a closed port.
  function mockFetch(...statuses) {
    fetchCalls = [];
    let addCalls = 0;
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        if (statuses[0] === "down") throw new Error("connection refused");
        return helloReply(fetchCalls, "00".repeat(32));
      }
      const s = statuses[Math.min(addCalls++, statuses.length - 1)];
      if (s === "down") throw new Error("connection refused");
      return { status: s, ok: s >= 200 && s < 300 };
    };
  }
  const tabsCreated = () => chrome._calls.filter(([name]) => name === "tabs.create");
  const SECRET = "ab".repeat(32);
  const hmac = (context, message) =>
    nodeCrypto
      .createHmac("sha256", Buffer.from(SECRET, "hex"))
      .update(context + message)
      .digest("hex");
  const posts = () => fetchCalls.filter((c) => c.opts.method === "POST");
  const hellos = () => fetchCalls.filter((c) => c.url.includes("/hello"));

  /// A Grab that answers GET /hello like the real one (a proof computed from
  /// the shared secret) unless told otherwise, and POST /add with `addStatus`.
  function mockPairedGrab({
    proof,
    helloStatus = 200,
    helloDown = false,
    addStatus = 200,
    acceptedCookies,
    pairingState,
    clientNonceOverride,
  } = {}) {
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (url.includes("/hello")) {
        if (helloDown) throw new Error("connection refused");
        const hello = createStatelessHello(
          SECRET,
          clientNonceOverride || opts.headers?.["X-Grab-Client-Nonce"],
        );
        fetchCalls[fetchCalls.length - 1].challenge = hello.challenge;
        return {
          status: helloStatus,
          ok: helloStatus >= 200 && helloStatus < 300,
          json: async () => ({ ...hello, ...(proof === undefined ? {} : { proof }) }),
        };
      }
      return {
        status: addStatus,
        ok: addStatus >= 200 && addStatus < 300,
        headers: {
          get(name) {
            if (name.toLowerCase() === "x-grab-cookies-accepted" && acceptedCookies !== undefined) {
              return String(acceptedCookies);
            }
            if (name.toLowerCase() === "x-grab-pairing" && pairingState !== undefined) {
              return pairingState;
            }
            return null;
          },
        },
      };
    };
  }
  // Cookie forwarding is opt-in now; handoff tests exercise it explicitly.
  const pair = async () => {
    assert.equal(await bg.savePairingSecret(SECRET), true);
    await chrome.storage.local.set({ forwardCookies: true });
    assert.equal(
      await bg.getPairingCode(),
      SECRET,
      "the worker reads back the secret written through its IndexedDB transaction",
    );
  };

  /// Simulate a cold start: the first HTTP contact fails, the scheme handler
  /// launches Grab, and subsequent readiness checks and handoffs succeed.
  function mockColdStart() {
    fetchCalls = [];
    let grabUp = false;
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (url.includes("/hello")) {
        if (!grabUp) throw new Error("connection refused");
        const secret = chrome._indexedDB.peek("grab-private", "secrets", "pairingCode") ??
          chrome._local.pairingCode;
        return helloReply(
          fetchCalls,
          secret || "00".repeat(32),
          secret ? undefined : "cd".repeat(32),
          opts.headers?.["X-Grab-Client-Nonce"],
        );
      }
      if (!grabUp) throw new Error("connection refused");
      return {
        status: 200,
        ok: true,
        headers: { get: () => null },
      };
    };

    const originalUpdate = chrome.tabs.update;
    chrome.tabs.update = (a, b) => {
      const target = b !== undefined ? b : a;
      const url = typeof target === "string" ? target : target && target.url;
      if (url === "grab://https/") grabUp = true;
      return originalUpdate(a, b);
    };
  }

  beforeEach(() => {
    // Most handoff tests intentionally start unpaired; cases that need the
    // authenticated path call pair() explicitly.
    chrome = makeChrome({
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    bg = loadBackground(chrome);
  });

  test("explicit sends explain when a loopback or link-local URL is rejected", async () => {
    const titles = [];
    chrome.action.setTitle = async (args) => {
      titles.push(args.title);
    };

    await bg.explicitSend("http://127.0.0.1:9412/private", { tabId: 78 });
    await bg.explicitSend("http://[::1]/private", { tabId: 79 });
    await bg.explicitSend("http://169.254.10.20/private", { tabId: 80 });

    assert.deepEqual(titles, [
      "This local address cannot be sent to Grab.",
      "This local address cannot be sent to Grab.",
      "This local address cannot be sent to Grab.",
    ]);
    assert.deepEqual(
      chrome._calls.filter(([name]) => name === "handoff"),
      [],
      "rejected local targets must never be handed to Grab",
    );
  });

  test("loopback requests do not follow redirects and bind /add to the verified hello", async () => {
    await pair();
    mockPairedGrab();
    await bg.explicitSend("https://example.com/f.zip", { tabId: 1 });
    const hello = fetchCalls.find((call) => call.url.includes("/hello"));
    const post = fetchCalls.find((call) => call.url.includes("/add"));
    assert.ok(hello && post);
    assert.equal(hello.opts.redirect, "manual");
    assert.equal(hello.opts.cache, "no-store");
    const clientNonce = hello.opts.headers["X-Grab-Client-Nonce"];
    assert.match(clientNonce, /^[0-9a-f]{32}$/);
    assert.equal(hello.challenge.split(".")[1], clientNonce);
    assert.equal(post.opts.redirect, "error");
    const body = JSON.parse(post.opts.body);
    assert.equal(body.hello_challenge, hello.challenge);
  });

  test("a redirected paired Hello is unverified, not an unavailable Grab", async () => {
    await pair();
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        return { type: "opaqueredirect", status: 0, ok: false };
      }
      throw new Error("an /add request must not follow a redirected Hello");
    };
    const titles = [];
    chrome.action.setTitle = (arg) => { titles.push(arg.title); };

    await bg.explicitSend("https://example.com/redirected-hello.zip", { tabId: 74 });

    assert.equal(hellos().length, 1);
    assert.equal(hellos()[0].opts.redirect, "manual");
    assert.equal(posts().length, 0, "no URL is sent after a redirected challenge");
    assert.ok(
      titles.some((title) => title && /hello endpoint redirected/.test(title)),
      "the listener is reported as unrecognised, not stopped",
    );
    assert.equal(
      chrome._calls.some(([name, ...args]) =>
        name === "tabs.update" && JSON.stringify(args).includes("grab://")
      ),
      false,
      "a redirect must not trigger the cold-start grab:// fallback",
    );
  });

  test("a redirected unpaired Hello is also rejected without cold-start fallback", async () => {
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      return { type: "opaqueredirect", status: 0, ok: false };
    };
    const titles = [];
    chrome.action.setTitle = (arg) => { titles.push(arg.title); };

    await bg.explicitSend("https://example.com/unpaired-redirect.zip", { tabId: 75 });

    assert.equal(hellos().length, 1);
    assert.equal(posts().length, 0);
    assert.ok(
      titles.some((title) => title && /hello endpoint redirected/.test(title)),
    );
    assert.equal(
      chrome._calls.some(([name, ...args]) =>
        name === "tabs.update" && JSON.stringify(args).includes("grab://")
      ),
      false,
    );
  });

  test("global warning kinds distinguish a redirect from a URL sent to an unverified listener", async () => {
    mockFetch(200);
    await bg.explicitSend("https://example.com/unverified.zip");
    assert.equal(chrome._session.get("globalWarningKind"), "unverified");

    await pair();
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        return { type: "opaqueredirect", status: 0, ok: false };
      }
      throw new Error("an /add request must not follow a redirected Hello");
    };
    await bg.explicitSend("https://example.com/redirected-hello.zip");

    assert.equal(posts().length, 0, "a redirected Hello must not send the URL");
    assert.equal(chrome._session.get("globalWarningKind"), "hello-redirect");
  });

  test("an unpaired retry clears stale Hello redirect state after a successful probe", async () => {
    const ctx = {};
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        return { type: "opaqueredirect", status: 0, ok: false };
      }
      throw new Error("an /add request must not follow a redirected Hello");
    };

    await bg.postToGrab("https://example.com/retry.zip", ctx);
    assert.equal(ctx.helloRedirected, true);

    mockFetch(200);
    assert.equal(await bg.postToGrab("https://example.com/retry.zip", ctx), 200);
    assert.equal(ctx.helloRedirected, false);
  });

  test("a paired retry clears stale Hello rate-limit state after verification succeeds", async () => {
    mockPairedGrab({ helloStatus: 429 });
    await pair();
    const ctx = {};

    await bg.postToGrab("https://example.com/retry.zip", ctx);
    assert.equal(ctx.helloRateLimited, true);
    assert.equal(ctx.helloRedirected, false);

    mockPairedGrab();
    assert.equal(await bg.postToGrab("https://example.com/retry.zip", ctx), 200);
    assert.equal(ctx.helloRedirected, false);
    assert.equal(ctx.helloRateLimited, false);
  });

  test("a rate-limited Hello exchange does not falsely mark a valid pairing stale", async () => {
    mockPairedGrab({ helloStatus: 429 });
    await pair();
    const titles = [];
    chrome.action.setTitle = (args) => { titles.push(args.title); };
    await bg.explicitSend("https://example.com/rate-limited.zip", { tabId: 73 });
    assert.equal(hellos().length, 1, "the rate-limited Hello is not treated as an Add retry");
    assert.equal(posts().length, 0, "no Add request is sent without a verified challenge");
    assert.equal(tabsCreated().length, 0, "no unverified fallback is opened");
    assert.ok(
      titles.some((title) => title && /temporarily rate-limiting pairing checks/.test(title)),
      "a transient Hello limit is reported without asking the user to re-pair",
    );
  });
  test("pairing rotation during body build aborts a URL-only signed handoff", async () => {
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    mockPairedGrab();
    const rotated = "2b".repeat(32);
    let pairingReads = 0;
    chrome._indexedDB.onGet((database, store, key, value) => {
      if (database === "grab-private" && store === "secrets" && key === "pairingCode") {
        pairingReads += 1;
        if (pairingReads === 2) {
          chrome._indexedDB.seed("grab-private", "secrets", "pairingCode", rotated);
        }
      }
      return value;
    });

    await bg.explicitSend("https://example.com/rotated.zip", { tabId: 1 });

    assert.equal(posts().length, 0, "the final pairing check rejects the rotated secret");
  });

  test("a verified handoff clears the unverified-listener warning flag", async () => {
    const verifiedChrome = makeChrome({
      localSettings: { pairingCode: SECRET, forwardCookies: false },
    });
    await verifiedChrome.storage.session.set({ unverifiedListenerWarned: true });
    bg = loadBackground(verifiedChrome);
    mockPairedGrab();
    await bg.explicitSend("https://example.com/verified.zip", { tabId: 1 });
    assert.equal(
      verifiedChrome._session.get("unverifiedListenerWarned"),
      undefined,
      "verified pairing resets the once-per-unpaired-epoch warning",
    );
  });

  test("unpaired success warns once per session, including after worker restart", async () => {
    const shared = {};
    chrome = makeChrome(shared);
    bg = loadBackground(chrome);
    mockFetch(200);
    const firstTitles = [];
    chrome.action.setTitle = (arg) => { firstTitles.push(arg.title); };

    await bg.explicitSend("https://example.com/first.zip", { tabId: 1 });
    await bg.explicitSend("https://example.com/second.zip", { tabId: 2 });

    assert.equal(
      firstTitles.filter((title) => title && title.includes("unverified local listener")).length,
      1,
      "the same unpaired listener must not warn again on another tab",
    );
    assert.equal(shared.session.get("unverifiedListenerWarned"), true);

    // A new service worker must restore the session-scoped warning state.
    chrome = makeChrome(shared);
    bg = loadBackground(chrome);
    const restartedTitles = [];
    chrome.action.setTitle = (arg) => { restartedTitles.push(arg.title); };
    await bg.explicitSend("https://example.com/after-restart.zip", { tabId: 3 });

    assert.equal(
      restartedTitles.filter((title) => title && title.includes("unverified local listener")).length,
      0,
      "a worker restart must not cause the same warning to be shown again",
    );
  });

  test("an unpaired warning does not replace an existing tab warning", async () => {
    mockFetch(200);
    const titles = [];
    chrome.action.setTitle = (arg) => { titles.push(arg.title); };

    await bg.flagTab(1, "Cookie access warning", "cookies");
    await bg.explicitSend("https://example.com/first.zip", { tabId: 1 });

    assert.deepEqual(titles, ["Cookie access warning"]);
    assert.equal(
      chrome._session.has("unverifiedListenerWarned"),
      false,
      "a more specific warning must not consume the once-per-session notice",
    );

    await bg.explicitSend("https://example.com/second.zip", { tabId: 2 });
    assert.equal(
      titles.filter((title) => title && title.includes("unverified local listener")).length,
      1,
      "the generic warning is shown when there is no specific warning to preserve",
    );
  });

  test("POSTs the URL as JSON and opens no tab on success", async () => {
    mockFetch(200);
    assert.equal(await bg.handOff("https://example.com/f.zip?x=1"), true);
    assert.equal(fetchCalls.length, 2, "one liveness probe and one POST");
    assert.equal(new URL(fetchCalls[0].url).pathname, "/hello");
    assert.equal(fetchCalls[1].url, ENDPOINT);
    assert.equal(fetchCalls[1].opts.method, "POST");
    assert.equal(fetchCalls[1].opts.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(fetchCalls[1].opts.body), {
      url: "https://example.com/f.zip?x=1",
      cookies: [],
      user_agent: navigator.userAgent,
    });
    assert.equal(tabsCreated().length, 0);
  });

  test("posts the URL untouched, including slashes in the query", async () => {
    mockFetch(200);
    await bg.handOff("https://example.com/f.zip?u=udp://t/announce");
    assert.deepEqual(JSON.parse(posts()[0].opts.body), {
      url: "https://example.com/f.zip?u=udp://t/announce",
      cookies: [],
      user_agent: navigator.userAgent,
    });
  });

  test("caps the cookie jar at 100 while prioritizing authentication cookies", async () => {
    mockPairedGrab();
    await pair();
    chrome.cookies.getAll = async () => [
      ...Array.from({ length: 101 }, (_, i) => ({
        name: `c${i}`,
        value: "v",
        domain: "example.com",
        hostOnly: false,
        path: "/",
        secure: true,
      })),
      {
        name: "cf_clearance",
        value: "clearance-token",
        domain: "example.com",
        hostOnly: false,
        path: "/",
        secure: true,
      },
    ];
    assert.equal(await bg.handOff("https://example.com/f.zip", {
      referer: "https://example.com/watch",
    }), true);
    assert.equal(posts().length, 1);
    const sent = JSON.parse(posts()[0].opts.body);
    assert.equal(sent.cookies.length, 100);
    assert.equal(sent.cookies[0].name, "c0");
    assert.ok(sent.cookies.some((cookie) => cookie.name === "cf_clearance"));
  });

  test("trims oversized cookie payloads while retaining critical auth cookies", async () => {
    mockPairedGrab();
    await pair();
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [
        ...Array.from({ length: 100 }, (_, i) => ({
          name: `c${i}`,
          value: "x".repeat(500),
          domain: "example.com",
          hostOnly: false,
          path: "/",
          secure: true,
        })),
        ...[
          ["cf_clearance", "clearance-token"],
          ["__Host-session", "host-session"],
          ["__Secure-session", "secure-session"],
        ].map(([name, value]) => ({
          name,
          value,
          domain: "example.com",
          hostOnly: name.startsWith("__Host-"),
          path: "/",
          secure: true,
        })),
      ];
    };
    assert.equal(await bg.handOff("https://example.com/f.zip", {
      referer: "https://example.com/watch",
    }), true);
    assert.equal(reads, 1, "the cookie path ran");
    assert.equal(posts().length, 1);
    const post = posts()[0];
    const sent = JSON.parse(post.opts.body);
    assert.ok(sent.cookies.length > 0, "oversize trimming must not discard every cookie");
    assert.ok(sent.cookies.length <= 100);
    for (const name of ["cf_clearance", "__Host-session", "__Secure-session"]) {
      assert.ok(sent.cookies.some((cookie) => cookie.name === name), `${name} survives trimming`);
    }
    assert.ok(sent.cookies.length < 100, "some low-priority cookies are removed to fit");
    assert.equal(sent.url, "https://example.com/f.zip");
    assert.equal(sent.user_agent, navigator.userAgent);
    assert.equal(
      post.opts.headers["X-Grab-Token"],
      hmac("grab-client\u0000", post.opts.body),
      "token signs the final cookie-trimmed body"
    );
    assert.ok(Buffer.byteLength(post.opts.body) <= 32 * 1024);
  });


  test("handoff rejects URLs over Grab's byte limit before network access", async () => {
    mockPairedGrab();
    const url = `https://example.com/${"a".repeat(2048)}`;
    assert.equal(await bg.handOff(url, undefined, [0, 0]), false);
    assert.equal(fetchCalls.length, 0, "oversized URL must not trigger hello or add requests");
  });

  test("handoff accepts a URL exactly at Grab's byte limit", async () => {
    mockPairedGrab();
    await pair();
    // https://example.com/ is 20 ASCII bytes; fill the URL to exactly 2048.
    const url = `https://example.com/${"a".repeat(2028)}`;
    assert.equal(new TextEncoder().encode(url).length, 2048);
    assert.equal(await bg.handOff(url, undefined, [0, 0]), true);
    const post = fetchCalls.find((c) => c.opts.method === "POST");
    assert.ok(post, "exactly-at-limit URL should be posted");
  });

  test("fitHandoffBody refuses an oversized body after exhausting cookie drops", () => {
    assert.equal(bg.fitHandoffBody("x".repeat(33 * 1024), [], navigator.userAgent), null);
    const accepted = bg.fitHandoffBody("x".repeat(31 * 1024), [], navigator.userAgent);
    assert.ok(accepted !== null, "body below the server cap should be preserved");
    assert.ok(Buffer.byteLength(accepted.body) <= 32 * 1024);
    assert.equal(accepted.count, 0);
  });

  test("protocol manifest hints are restricted to secure URLs without durable HLS/DASH suffixes", () => {
    const bg = loadBackground(makeChrome());
    assert.equal(
      bg.normalizeManifestHint("https://cdn.example.com/hls/playlist.txt?token=1", "hls"),
      "hls",
    );
    assert.equal(
      bg.normalizeManifestHint("https://cdn.example.com/api/live?id=1", "hls"),
      "hls",
    );
    assert.equal(
      bg.normalizeManifestHint("https://cdn.example.com/api/manifest?id=2", "dash"),
      "dash",
    );
    assert.equal(
      bg.normalizeManifestHint("https://cdn.example.com/legacy/opaque?id=3", "auto"),
      "auto",
    );
    assert.equal(
      bg.normalizeManifestHint("https://cdn.example.com/media.mp4?id=3", "dash"),
      "dash",
      "response MIME may identify a manifest even when the path looks like a media file",
    );
    for (const [url, hint] of [
      ["https://cdn.example.com/hls/master.m3u8", "hls"],
      ["https://cdn.example.com/dash/manifest.mpd", "dash"],
      ["http://cdn.example.com/api/live?id=1", "hls"],
      ["https://user:pass@cdn.example.com/api/live?id=1", "dash"],
      ["https://cdn.example.com/api/live?id=1", "video"],
      ["not a URL", "hls"],
    ]) {
      assert.equal(bg.normalizeManifestHint(url, hint), "");
    }
  });

  test("explicit video send signs the typed text-HLS hint into the original URL handoff", async () => {
    mockPairedGrab();
    await pair();
    const url = "https://cdn.example.com/hls/playlist.txt?token=1";

    await bg.explicitSend(url, {
      tabId: 71,
      incognito: false,
      referer: "https://player.example.com/watch",
      manifestHint: "hls",
    });

    assert.equal(posts().length, 1);
    const post = posts()[0];
    const body = JSON.parse(post.opts.body);
    assert.equal(body.url, url, "the original playlist URL is preserved");
    assert.equal(body.manifest_hint, "hls");
    assert.equal(
      post.opts.headers["X-Grab-Token"],
      hmac("grab-client\u0000", post.opts.body),
      "the manifest hint is covered by the normal body MAC",
    );
  });

  test("explicit video send signs opaque DASH protocol hints without changing the source URL", async () => {
    mockPairedGrab();
    await pair();
    const url = "https://cdn.example.com/api/playback?id=opaque-dash";

    await bg.explicitSend(url, {
      tabId: 72,
      incognito: false,
      referer: "https://player.example.com/watch",
      manifestHint: "dash",
    });

    assert.equal(posts().length, 1);
    const post = posts()[0];
    const body = JSON.parse(post.opts.body);
    assert.equal(body.url, url);
    assert.equal(body.manifest_hint, "dash");
    assert.equal(
      post.opts.headers["X-Grab-Token"],
      hmac("grab-client\u0000", post.opts.body),
      "the DASH protocol hint is included in the authenticated body MAC",
    );
  });

  test("caption metadata survives cookie trimming in the bounded handoff body", () => {
    const captions = [{
      url: "https://cdn.example.com/subtitles.en.vtt?sig=1",
      headers: [],
      language: "en",
      format: "vtt",
    }];
    const cookies = Array.from({ length: 100 }, (_, index) => ({
      name: `cookie-${index}`,
      value: "v".repeat(500),
      domain: "example.com",
    }));
    const fitted = bg.fitHandoffBody(
      "https://cdn.example.com/video.m3u8",
      cookies,
      navigator.userAgent,
      { timestamp_ms: 1, nonce: "a".repeat(32), manifest_hint: "hls" },
      captions,
    );
    assert.ok(fitted, "cookie trimming should make room without dropping captions");
    assert.ok(Buffer.byteLength(fitted.body) <= 32 * 1024);
    assert.deepEqual(JSON.parse(fitted.body).captions, captions);
    assert.equal(JSON.parse(fitted.body).manifest_hint, "hls");
    assert.ok(fitted.count < cookies.length, "lower-priority cookies are trimmed first");
  });

  test("fitHandoffBody trims oversized caption lists before dropping cookies", () => {
    const bg = loadBackground(makeChrome());
    const captions = Array.from({ length: 32 }, (_, i) => ({
      url: `https://subs.example.com/${"a".repeat(1500)}-${i}.vtt`,
      headers: [],
      language: "en",
      format: "vtt",
    }));
    const cookies = [{ name: "sid", value: "v", domain: "example.com" }];
    const fitted = bg.fitHandoffBody("https://example.com/f.zip", cookies, "ua", {}, captions);
    assert.ok(fitted, "caption trimming makes the body fit instead of failing the handoff");
    assert.ok(Buffer.byteLength(fitted.body) <= 32 * 1024);
    const parsed = JSON.parse(fitted.body);
    assert.equal(parsed.cookies.length, 1, "the auth cookie survives caption trimming");
    assert.ok(parsed.captions.length < 32, "oversized captions are trimmed from the tail");
    assert.ok(parsed.captions.length >= 4, "a legacy-sized caption set is retained");
  });

  test("fitHandoffBody sheds remaining captions when the minimized jar still overflows", () => {
    const bg = loadBackground(makeChrome());
    // Four floor captions with ~9 KB URLs: even at the legacy floor and
    // with every cookie dropped the body exceeds 32 KiB, so the final
    // shed loop must drop captions rather than fail the handoff.
    const captions = Array.from({ length: 4 }, (_, i) => ({
      url: `https://subs.example.com/${"a".repeat(9000)}-${i}.vtt`,
      headers: [],
      language: "en",
      format: "vtt",
    }));
    const cookies = [{ name: "sid", value: "v", domain: "example.com" }];
    const fitted = bg.fitHandoffBody("https://example.com/f.zip", cookies, "ua", {}, captions);
    assert.ok(fitted, "shedding captions makes the body fit instead of failing");
    assert.ok(Buffer.byteLength(fitted.body) <= 32 * 1024);
    const parsed = JSON.parse(fitted.body);
    assert.equal(parsed.cookies.length, 0, "cookies shed before the final captions");
    assert.ok(
      (parsed.captions?.length ?? 0) < 4,
      "remaining captions are shed to fit the budget",
    );
  });

  test("a stalled response body cannot hold verification open", async () => {
    const realSetTimeout = globalThis.setTimeout;
    // Fire the 3 s deadline at once: the test proves the deadline covers the
    // body read, not that the real timeout is three seconds.
    globalThis.setTimeout = (fn) => realSetTimeout(fn, 5);
    globalThis.fetch = async (url, opts = {}) => ({
      status: 200,
      ok: true,
      json: () =>
        new Promise((_, reject) => {
          opts.signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    });
    try {
      const started = Date.now();
      assert.equal(await bg.verifyGrab(SECRET), false);
      assert.deepEqual(await bg.grabStatus(), { state: "unverified" });
      assert.ok(Date.now() - started < 2000, "the body read must share the deadline");
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  test("unpaired explicit handoff rejects an unrecognised hello response", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    globalThis.fetch = async (url, opts = {}) => {
      if (opts.method === "POST") {
        chrome._calls.push(["unexpected-post", JSON.parse(opts.body).url]);
        return { status: 200, ok: true };
      }
      return { status: 404, ok: false };
    };
    const ctx = {};
    const status = await bg.postToGrab("https://example.com/video.mp4", ctx);
    assert.notEqual(status, 200);
    assert.equal(ctx.helloUnrecognized, true);
    assert.equal(
      chrome._calls.some(([name]) => name === "unexpected-post"),
      false,
      "an unrecognised listener must never receive the URL",
    );
  });

  test("an unpaired rate-limited hello is reported as rate limiting, not an unknown listener", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const titles = [];
    chrome.action.setTitle = (args) => { titles.push(args.title); };
    let posts = 0;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes("/hello")) return { status: 429, ok: false };
      if (opts.method === "POST") {
        posts += 1;
        return { status: 200, ok: true };
      }
      throw new Error("unexpected request");
    };

    await bg.explicitSend("https://example.com/rate-limited-unpaired.zip", { tabId: 74 });

    assert.equal(posts, 0, "no URL is posted without a verified challenge");
    assert.ok(
      titles.some((title) => /temporarily rate-limiting pairing checks/.test(title || "")),
      "the user sees the rate-limit warning",
    );
    assert.equal(
      titles.some((title) => /local listener did not return|Grab not recognised/.test(title || "")),
      false,
      "429 is not misclassified as an unrelated listener",
    );
  });

  test("unpaired readiness accepts only Grab's expected hello response shapes", async () => {
    globalThis.fetch = async () => ({ status: 503, ok: false });
    assert.equal(await bg.probeGrab(""), true, "503 is Grab's explicit unpaired state");
    assert.equal(await bg.probeGrab(SECRET), false, "paired calls still require a valid proof");

    globalThis.fetch = async () => ({ status: 404, ok: false });
    assert.equal(await bg.probeGrab(""), false, "an arbitrary 404 does not identify Grab");

    globalThis.fetch = async () => ({ status: 500, ok: false });
    assert.equal(await bg.probeGrab(""), false, "an arbitrary server error does not identify Grab");

    globalThis.fetch = async () => {
      throw new Error("connection refused");
    };
    await assert.rejects(bg.probeGrab(""), /connection refused/);
  });

  test("paired identity verification rejects empty and non-string secrets", async () => {
    let requests = 0;
    globalThis.fetch = async () => {
      requests += 1;
      return { status: 200, ok: true, json: async () => ({ proof: "0".repeat(64) }) };
    };

    for (const secret of ["", null, undefined, 0, {}, []]) {
      assert.equal(await bg.verifyGrab(secret), false, "invalid identity secrets fail closed");
    }
    assert.equal(requests, 0, "invalid secrets must not reach the listener");
  });

  test("cookie read failures are visible while preserving the URL handoff", async () => {
    await pair();
    mockPairedGrab();
    chrome.cookies.getAll = async () => { throw new Error("cookies permission denied"); };
    const ctx = { tabId: 7 };
    assert.equal(await bg.handOff("https://example.com/f.zip", ctx, [0, 0]), true);
    assert.match(ctx.cookieWarning, /optional Cookies permission|first-party isolation/);
    const post = fetchCalls.find((c) => c.opts.method === "POST");
    assert.deepEqual(JSON.parse(post.opts.body).cookies, []);
  });

  test("a paired handoff skips cookie permission and reads when forwarding is off", async () => {
    mockPairedGrab();
    await bg.savePairingSecret(SECRET);
    await chrome.storage.local.set({ forwardCookies: false });
    let permissionChecks = 0;
    chrome.permissions = {
      contains: async () => {
        permissionChecks += 1;
        throw new Error("Cookies permission must not be queried while forwarding is off");
      },
    };
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{ name: "sid", value: "v", domain: "example.com" }];
    };
    const ctx = { tabId: 7 };
    assert.equal(await bg.handOff("https://example.com/f.zip", ctx, [0, 0]), true);
    assert.equal(permissionChecks, 0, "disabled forwarding must skip the Cookies permission API");
    assert.equal(reads, 0, "no cookie may be read while forwarding is off");
    const post = posts()[0];
    const sent = JSON.parse(post.opts.body);
    assert.deepEqual(sent.cookies, [], "the handoff must stay URL-only");
    assert.equal(
      post.opts.headers["X-Grab-Token"],
      hmac("grab-client\u0000", post.opts.body),
      "the paired handoff stays signed even without cookies",
    );
    assert.equal(
      ctx.cookieWarning,
      undefined,
      "turning forwarding off is a choice, not a handoff failure",
    );
  });

  test("a toggle flipped off before the cookie read prevents the read and send", async () => {
    mockPairedGrab();
    await bg.savePairingSecret(SECRET);
    await chrome.storage.local.set({ forwardCookies: true });
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{ name: "sid", value: "v", domain: "example.com" }];
    };
    // The user flips the toggle off while the permission check is pending.
    chrome.permissions = {
      contains: async () => {
        await chrome.storage.local.set({ forwardCookies: false });
        return true;
      },
    };

    const ctx = { tabId: 7 };
    assert.equal(await bg.handOff("https://example.com/f.zip", ctx, [0, 0]), true);
    assert.equal(reads, 0, "a flip during the permission check must stop the read");
    assert.deepEqual(JSON.parse(posts()[0].opts.body).cookies, []);
  });

  test("a prepared cookie snapshot is dropped without checking permission when forwarding is off", async () => {
    mockPairedGrab();
    await bg.savePairingSecret(SECRET);
    await chrome.storage.local.set({ forwardCookies: false });
    let permissionChecks = 0;
    chrome.permissions = {
      contains: async () => {
        permissionChecks += 1;
        return true;
      },
    };

    const ctx = {
      preparedCookies: [{ name: "sid", value: "v", domain: "example.com" }],
      preparedCookieSecret: SECRET,
    };
    assert.equal(await bg.postToGrab("https://example.com/f.zip", ctx), 200);
    assert.equal(permissionChecks, 0, "stale snapshots must not trigger a Cookies permission query");
    assert.deepEqual(JSON.parse(posts()[0].opts.body).cookies, []);
    assert.equal(ctx.preparedCookies, undefined, "the stale snapshot is dropped");
  });

  test("caption candidates with literal-private destinations are not forwarded", async () => {
    mockPairedGrab();
    await pair();
    chrome.permissions = { contains: async () => true };
    const ctx = {
      preparedCookies: [{ name: "sid", value: "v", domain: "example.com" }],
      captions: [
        { url: "https://127.0.0.1:9412/evil.vtt", headers: [], language: "en", format: "vtt", frameSniffed: true },
        { url: "https://192.168.1.5/lan.vtt", headers: [], language: "en", format: "vtt", frameSniffed: true },
        { url: "https://cdn.example.com/en.vtt", headers: [], language: "en", format: "vtt", frameSniffed: true },
      ],
    };
    assert.equal(await bg.postToGrab("https://example.com/f.zip", ctx), 200);
    assert.deepEqual(
      JSON.parse(posts()[0].opts.body).captions.map((c) => c.url),
      ["https://cdn.example.com/en.vtt"],
      "literal-private caption destinations are dropped extension-side",
    );
  });

  test("a forwarding toggle turned off after body construction strips and re-signs cookies", async () => {
    mockPairedGrab();
    await pair();
    chrome.permissions = { contains: async () => true };
    const originalGet = chrome.storage.local.get;
    let toggleReads = 0;
    chrome.storage.local.get = async (defaults) => {
      if (defaults && Object.hasOwn(defaults, "forwardCookies")) {
        toggleReads += 1;
        return { ...defaults, forwardCookies: toggleReads === 1 };
      }
      return originalGet(defaults);
    };

    const captions = [{
      url: "https://cdn.example.com/en.vtt",
      headers: [],
      language: "en",
      format: "vtt",
    }];
    const ctx = {
      preparedCookies: [{ name: "sid", value: "v", domain: "example.com" }],
      captions,
      referer: "https://example.com/watch",
    };
    assert.equal(await bg.postToGrab("https://example.com/f.zip", ctx), 200);
    assert.equal(toggleReads, 2, "the final privacy check observed the toggle changing off");
    const post = posts()[0];
    assert.deepEqual(JSON.parse(post.opts.body).cookies, []);
    assert.deepEqual(
      JSON.parse(post.opts.body).captions,
      captions,
      "turning off cookie forwarding must not discard caption metadata",
    );
    assert.equal(
      post.opts.headers["X-Grab-Token"],
      hmac("grab-client\u0000", post.opts.body),
      "the URL-only replacement body is re-signed",
    );
  });

  test("unpairing during cookie resolution aborts the handoff without posting", async () => {
    mockPairedGrab();
    await pair();
    chrome.permissions = { contains: async () => true };
    let cookieReads = 0;
    chrome.cookies.getAll = async () => {
      cookieReads += 1;
      await bg.savePairingSecret("");
      assert.equal(await bg.getPairingCode(), "", "the empty pairing secret is committed before the final recheck");
      return [{ name: "sid", value: "v", domain: "example.com" }];
    };

    const ctx = { referer: "https://example.com/watch" };
    assert.equal(
      await bg.postToGrab("https://example.com/f.zip", ctx),
      -1,
      "STATUS_UNVERIFIED after the pairing secret is cleared during cookie resolution",
    );
    assert.equal(cookieReads, 1, "the test reaches the cookie-read boundary before unpairing");
    assert.equal(posts().length, 0, "nothing is posted after unpairing");
  });

  test("pairing rotation during body build aborts before posting", async () => {
    mockPairedGrab();
    await pair();
    chrome.permissions = { contains: async () => true };
    let pairingReads = 0;
    const rotated = "ef".repeat(32);
    chrome._indexedDB.onGet((database, store, key, value) => {
      if (database === "grab-private" && store === "secrets" && key === "pairingCode") {
        pairingReads += 1;
        if (pairingReads === 3) {
          chrome._indexedDB.seed("grab-private", "secrets", "pairingCode", rotated);
          return rotated;
        }
      }
      return value;
    });

    const ctx = {
      preparedCookies: [{ name: "sid", value: "v", domain: "example.com" }],
      preparedCookieSecret: SECRET,
    };
    assert.equal(await bg.postToGrab("https://example.com/f.zip", ctx), -1);
    assert.equal(posts().length, 0, "the signed body under the old secret is never sent");
  });

  test("cookies permission revoked during body build strips the jar and re-signs", async () => {
    mockPairedGrab();
    await pair();
    let permissionChecks = 0;
    chrome.permissions = {
      contains: async () => {
        permissionChecks += 1;
        return permissionChecks === 1;
      },
    };

    const ctx = {
      preparedCookies: [{ name: "sid", value: "v", domain: "example.com" }],
      preparedCookieSecret: SECRET,
    };
    assert.equal(await bg.postToGrab("https://example.com/f.zip", ctx), 200);
    assert.deepEqual(
      JSON.parse(posts()[0].opts.body).cookies,
      [],
      "cookies copied before revocation must not be sent",
    );
  });

  test("a prepared snapshot stamped with a stale pairing secret is discarded", async () => {
    mockPairedGrab();
    await pair();
    chrome.permissions = { contains: async () => true };

    const ctx = {
      preparedCookies: [
        { name: "sid", value: "prepared-only", domain: "example.com" },
      ],
      preparedCookieSecret: "ef".repeat(32),
    };
    assert.equal(await bg.postToGrab("https://example.com/f.zip", ctx), 200);
    assert.deepEqual(
      JSON.parse(posts()[0].opts.body).cookies,
      [],
      "the snapshot prepared under the old secret is not reused",
    );
  });

  test("an unstamped prepared snapshot is discarded", async () => {
    mockPairedGrab();
    await pair();
    chrome.permissions = { contains: async () => true };

    const ctx = {
      preparedCookies: [
        { name: "sid", value: "prepared-only", domain: "example.com" },
      ],
    };
    assert.equal(await bg.postToGrab("https://example.com/f.zip", ctx), 200);
    assert.deepEqual(
      JSON.parse(posts()[0].opts.body).cookies,
      [],
      "only snapshots stamped with the verified secret are reused",
    );
  });

  test("a toggle storage read failure fails closed", async () => {
    mockPairedGrab();
    await pair();
    const realGet = chrome.storage.local.get;
    chrome.storage.local.get = async (defaults) => {
      if (defaults && Object.hasOwn(defaults, "forwardCookies")) {
        throw new Error("storage unavailable");
      }
      return realGet(defaults);
    };
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{ name: "sid", value: "v", domain: "example.com" }];
    };

    const ctx = {};
    assert.equal(await bg.handOff("https://example.com/f.zip", ctx, [0, 0]), true);
    assert.equal(reads, 0, "an unknown toggle state must not read cookies");
    const post = posts()[0];
    assert.deepEqual(JSON.parse(post.opts.body).cookies, []);
    assert.equal(
      post.opts.headers["X-Grab-Token"],
      hmac("grab-client\u0000", post.opts.body),
    );
  });

  test("the cold-start wake skips cookie permission and store lookup when forwarding is off", async () => {
    mockPairedGrab();
    await bg.savePairingSecret(SECRET);
    await chrome.storage.local.set({ forwardCookies: false });
    let permissionChecks = 0;
    chrome.permissions = {
      contains: async () => {
        permissionChecks += 1;
        return true;
      },
    };
    let storeLookups = 0;
    chrome.tabs.get = async (id) => {
      storeLookups += 1;
      return { id, url: "https://example.com/" };
    };
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{ name: "sid", value: "v", domain: "example.com" }];
    };
    let fakeNow = 1_000;
    const realNow = Date.now;
    Date.now = () => fakeNow;
    bg._setWakeTimeout(1000);
    bg._setSleep(async (ms) => { fakeNow += ms; });
    const ctx = { tabId: 7 };
    try {
      assert.equal(
        await bg.wakeGrabAndWait("https://example.com/f.zip", 7, false, ctx),
        true,
      );
    } finally {
      Date.now = realNow;
      bg._setSleep((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }
    assert.equal(permissionChecks, 0, "disabled forwarding must skip the Cookies permission API");
    assert.equal(storeLookups, 0, "disabled forwarding must skip cookie-store resolution");
    assert.equal(reads, 0, "the browser cookie store is not read while forwarding is off");
    assert.equal(hellos().length, 1, "the extension still waits for Grab to become ready");
    assert.equal(
      chrome._calls.filter(([name, args]) => name === "tabs.update" && args.url === "grab://https/").length,
      1,
      "the source tab wakes Grab even when no cookies will be sent",
    );
  });


  test("a store-resolution failure in the wake preflight sends no cookies on the authenticated retry", async () => {
    mockPairedGrab();
    await bg.savePairingSecret(SECRET);
    await chrome.storage.local.set({ forwardCookies: true });
    chrome.permissions = { contains: async () => true };
    chrome.tabs.get = async (id) => ({ id, cookieStoreId: "firefox-default" });
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{ name: "sid", value: "v", domain: "example.com" }];
    };
    // Simulate a transient store-resolution failure: the first access
    // inside resolveStoreId throws (landing in the wake preflight catch),
    // later accesses behave normally so a fresh read would succeed.
    let incognitoReads = 0;
    const ctx = { tabId: 7 };
    Object.defineProperty(ctx, "incognito", {
      configurable: true,
      get() {
        incognitoReads += 1;
        if (incognitoReads === 1) throw new Error("transient store failure");
        return undefined;
      },
    });
    let fakeNow = 1_000;
    const realNow = Date.now;
    Date.now = () => fakeNow;
    bg._setWakeTimeout(1000);
    bg._setSleep(async (ms) => { fakeNow += ms; });
    try {
      assert.equal(
        await bg.wakeGrabAndWait("https://example.com/f.zip", 7, false, ctx),
        true,
        "the wake still completes after the transient failure",
      );
      assert.deepEqual(ctx.preparedCookies, [], "preflight failure leaves an empty snapshot");
      assert.equal(
        ctx.preparedCookieSecret,
        SECRET,
        "the failure snapshot is stamped with the pairing secret",
      );
      assert.equal(
        await bg.postToGrab("https://example.com/f.zip", ctx),
        200,
        "the authenticated retry still completes",
      );
    } finally {
      Date.now = realNow;
      bg._setSleep((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }
    assert.equal(reads, 0, "the retry must not fall through to a fresh cookie read");
    assert.deepEqual(
      JSON.parse(posts()[0].opts.body).cookies,
      [],
      "no cookies are sent after the preflight failure",
    );
  });


  test("partitioned cookies are not widened into the Netscape cookie jar", async () => {
    await pair();
    mockPairedGrab();
    chrome.cookies.getAll = async (options) => {
      assert.ok(options.partitionKey, "query should detect partitioned cookies where supported");
      return [
        {
          name: "session", value: "abc", domain: "example.com",
          hostOnly: true, path: "/", secure: true,
        },
        {
          name: "chips", value: "partitioned", domain: "example.com",
          hostOnly: true, path: "/", secure: true,
          partitionKey: { topLevelSite: "https://example.com" },
        },
      ];
    };
    const ctx = { tabId: 7 };
    assert.equal(await bg.handOff("https://example.com/file.zip", ctx, [0, 0]), true);
    const post = fetchCalls.find((c) => c.opts.method === "POST");
    assert.deepEqual(
      JSON.parse(post.opts.body).cookies.map((cookie) => cookie.name),
      ["session"],
      "partitioned cookies must not become unpartitioned cookies in Grab"
    );
    assert.match(ctx.cookieWarning, /partitioned cookie.*not forwarded/i);
  });


  test("unsupported partitionKey filter falls back to unpartitioned cookies", async () => {
    await pair();
    mockPairedGrab();
    const filters = [];
    chrome.cookies.getAll = async (options) => {
      filters.push(options);
      if (options.partitionKey) throw new Error("partitionKey filter is not supported");
      return [{
        name: "session", value: "abc", domain: "example.com",
        hostOnly: true, path: "/", secure: true,
      }];
    };
    const ctx = { tabId: 7 };
    assert.equal(await bg.handOff("https://example.com/file.zip", ctx, [0, 0]), true);
    assert.equal(filters.length, 2, "unsupported filter should be retried without partitionKey");
    const post = fetchCalls.find((c) => c.opts.method === "POST");
    assert.deepEqual(
      JSON.parse(post.opts.body).cookies.map((cookie) => cookie.name),
      ["session"]
    );
    assert.equal(ctx.cookieWarning, undefined);
  });

  test("explicit send surfaces a stale pairing on accepted and declined confirmation outcomes", async () => {
    await pair();

    mockPairedGrab({ pairingState: "stale", addStatus: 200 });
    await bg.explicitSend("https://example.com/accepted.zip", {
      tabId: 71,
      incognito: false,
    });
    assert.ok(bg._warnedTabs.has(71), "accepted handoff retains a pairing warning");
    assert.ok(
      chrome._calls.some(([name, args]) =>
        name === "action.setTitle" &&
        args.tabId === 71 &&
        /stale|re-pair/i.test(args.title)
      ),
      "the originating tab explains that pairing must be refreshed",
    );
    assert.equal(posts().length, 1, "the accepted handoff is not retried");
    assert.equal(tabsCreated().length, 0, "the accepted HTTP handoff does not fall back to grab://");

    mockPairedGrab({ pairingState: "stale", addStatus: 409 });
    await bg.explicitSend("https://example.com/declined.zip", {
      tabId: 72,
      incognito: false,
    });
    assert.ok(bg._warnedTabs.has(72), "declined handoff still exposes stale pairing");
    assert.ok(
      chrome._calls.some(([name, args]) =>
        name === "action.setTitle" &&
        args.tabId === 72 &&
        /declined.*not queued.*re-pair/i.test(args.title)
      ),
      "the warning preserves the declined outcome and explains how to repair pairing",
    );
    assert.equal(posts().length, 1, "the declined handoff is not retried");
    assert.equal(tabsCreated().length, 0, "a response never triggers the grab:// fallback");
  });

  test("automatic interception warns about stale pairing without changing its acceptance rule", async () => {
    await pair();
    mockPairedGrab({ pairingState: "stale", addStatus: 200 });
    await chrome._listeners["downloads.onCreated"]({
      id: 791,
      url: "https://example.com/stale-pairing.iso",
      fileSize: -1,
    });

    assert.ok(
      chrome._calls.some(([name, args]) =>
        name === "action.setTitle" && /stale|re-pair/i.test(args.title)
      ),
      "automatic interception warns even when DownloadItem has no tab ID",
    );
    assert.ok(
      chrome._calls.some(([name, id]) => name === "cancel" && id === 791),
      "the browser copy is cancelled only after Grab returns HTTP 200",
    );
    assert.equal(posts().length, 1, "the accepted automatic handoff is not retried");
  });

  test("Grab-reported cookie drops are visible to the caller", async () => {
    await pair();
    mockPairedGrab({ acceptedCookies: 0 });
    chrome.cookies.getAll = async () => [{
      name: "session", value: "abc", domain: "example.com",
      hostOnly: true, path: "/", secure: true,
    }];
    const ctx = { tabId: 7 };
    assert.equal(await bg.handOff("https://example.com/f.zip", ctx, [0, 0]), true);
    assert.match(ctx.cookieWarning, /discarded 1 of 1 supplied cookies/);
  });

  test("Grab not running is a failure and opens no tab", async () => {
    mockFetch("down");
    assert.equal(await bg.handOff("https://example.com/f.zip"), false);
    assert.equal(fetchCalls.length, 1, "no retry when unreachable");
    assert.equal(tabsCreated().length, 0);
  });

  for (const status of [400, 403, 414, 500]) {
    test(`HTTP ${status} is a failure: no retry, no tab`, async () => {
      mockFetch(status);
      assert.equal(await bg.handOff("https://example.com/f.zip"), false);
      assert.equal(fetchCalls.length, 2, "one liveness probe and one rejected POST");
      assert.equal(tabsCreated().length, 0);
    });
  }

  test("429 is retried and succeeds without opening a tab", async () => {
    mockFetch(429, 200);
    assert.equal(await bg.handOff("https://example.com/f.zip", undefined, [0, 0]), true);
    assert.equal(fetchCalls.length, 3, "one liveness probe and two POST attempts");
    assert.equal(tabsCreated().length, 0);
  });

  test("normalizeCaptionCandidates keeps a full multi-language tracklist", () => {
    const bg = loadBackground(makeChrome());
    const raw = Array.from({ length: 30 }, (_, i) => ({
      url: `https://subs.example.com/track-${i}.vtt`,
      contentType: "text/vtt",
      language: i === 6 ? "en" : `l${i}`,
    }));
    const captions = bg.normalizeCaptionCandidates(raw);
    assert.equal(captions.length, 30, "the whole tracklist reaches the signed body");
    assert.ok(
      captions.some((caption) => caption.language === "en"),
      "the English track (7th) survives normalization",
    );
  });

  test("a 400 from an older Grab retries once with the legacy caption cap", async () => {
    await pair();
    fetchCalls = [];
    let addCalls = 0;
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        const hello = createStatelessHello(
          SECRET,
          opts.headers?.["X-Grab-Client-Nonce"],
        );
        return { status: 200, ok: true, json: async () => hello };
      }
      addCalls += 1;
      const status = addCalls === 1 ? 400 : 200;
      return { status, ok: status < 300, headers: { get: () => null } };
    };
    const captions = Array.from({ length: 8 }, (_, i) => ({
      url: `https://subs.example.com/track-${i}.vtt`,
      headers: [],
      language: i === 6 ? "en" : "de",
      format: "vtt",
      frameSniffed: true,
    }));
    const status = await bg.postToGrabWithRetry("https://example.com/f.zip", { captions });
    assert.equal(status, 200, "the trimmed retry lands the media handoff");
    const attempts = posts();
    assert.equal(attempts.length, 2, "one rejected attempt plus the trimmed retry");
    assert.equal(JSON.parse(attempts[0].opts.body).captions.length, 8);
    assert.equal(
      JSON.parse(attempts[1].opts.body).captions.length,
      4,
      "the retry uses the legacy 4-caption cap older Grabs accept",
    );
  });

  test("the 400 retry trims the normalized list, not the raw candidates", async () => {
    await pair();
    fetchCalls = [];
    let addCalls = 0;
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        const hello = createStatelessHello(
          SECRET,
          opts.headers?.["X-Grab-Client-Nonce"],
        );
        return { status: 200, ok: true, json: async () => hello };
      }
      addCalls += 1;
      const status = addCalls === 1 ? 400 : 200;
      return { status, ok: status < 300, headers: { get: () => null } };
    };
    // First four raw candidates are unusable (not .vtt/.srt); eight valid
    // tracks sit behind them. Slicing the raw list for the retry would
    // send zero captions; slicing after normalization keeps four valid.
    const captions = [
      ...Array.from({ length: 4 }, (_, i) => ({
        url: `https://subs.example.com/junk-${i}.txt`,
        headers: [],
        language: "de",
        format: "txt",
        frameSniffed: true,
      })),
      ...Array.from({ length: 8 }, (_, i) => ({
        url: `https://subs.example.com/track-${i}.vtt`,
        headers: [],
        language: i === 0 ? "en" : "de",
        format: "vtt",
        frameSniffed: true,
      })),
    ];
    const status = await bg.postToGrabWithRetry("https://example.com/f.zip", { captions });
    assert.equal(status, 200, "the trimmed retry lands the media handoff");
    const attempts = posts();
    assert.equal(attempts.length, 2, "one rejected attempt plus the trimmed retry");
    assert.equal(
      JSON.parse(attempts[0].opts.body).captions.length,
      8,
      "the first attempt sends only the valid normalized captions",
    );
    const retryCaptions = JSON.parse(attempts[1].opts.body).captions;
    assert.equal(
      retryCaptions.length,
      4,
      "the retry still sends the valid captions (normalized cap, not raw slice)",
    );
    assert.ok(retryCaptions.some((caption) => caption.language === "en"));
  });

  test("the retry guard uses the post-fit caption count actually sent", async () => {
    await pair();
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        const hello = createStatelessHello(
          SECRET,
          opts.headers?.["X-Grab-Client-Nonce"],
        );
        return { status: 200, ok: true, json: async () => hello };
      }
      return { status: 400, ok: false, headers: { get: () => null } };
    };
    chrome.permissions = { contains: async () => true };
    // Eight valid captions with ~1.9 KB URLs plus a ~26 KB cookie: body
    // fitting trims the caption tail to the legacy floor (4) and then
    // sheds the cookie to fit. The retry guard must see that fitted
    // count (4), not the built count (8), so no legacy retry fires for
    // this unrelated 400.
    const captions = Array.from({ length: 8 }, (_, i) => ({
      url: `https://subs.example.com/${"a".repeat(1900)}-${i}.vtt`,
      headers: [],
      language: "en",
      format: "vtt",
      frameSniffed: true,
    }));
    const ctx = {
      captions,
      preparedCookies: [
        { name: "sid", value: "x".repeat(26000), domain: "example.com" },
      ],
      preparedCookieSecret: SECRET,
    };
    const status = await bg.postToGrabWithRetry("https://example.com/f.zip", ctx);
    assert.equal(status, 400, "the unrelated 400 surfaces without a retry");
    assert.equal(posts().length, 1, "no retry when body fitting already trimmed to the floor");
    assert.equal(
      JSON.parse(posts()[0].opts.body).captions.length,
      4,
      "the sent body was indeed trimmed to the legacy floor",
    );
  });

  test("per-send retry state does not leak into a reused context", async () => {
    await pair();
    fetchCalls = [];
    let addCalls = 0;
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        const hello = createStatelessHello(
          SECRET,
          opts.headers?.["X-Grab-Client-Nonce"],
        );
        return { status: 200, ok: true, json: async () => hello };
      }
      addCalls += 1;
      const status = addCalls === 1 ? 400 : 200;
      return { status, ok: status < 300, headers: { get: () => null } };
    };
    const captions = Array.from({ length: 8 }, (_, i) => ({
      url: `https://subs.example.com/track-${i}.vtt`,
      headers: [],
      language: "en",
      format: "vtt",
      frameSniffed: true,
    }));
    const ctx = { captions };
    assert.equal(
      await bg.postToGrabWithRetry("https://example.com/f.zip", ctx),
      200,
      "the first send recovers via the legacy retry",
    );
    assert.equal(
      await bg.postToGrabWithRetry("https://example.com/f.zip", ctx),
      200,
      "the second send on the same ctx also lands",
    );
    const attempts = posts();
    assert.equal(attempts.length, 3, "retry + clean second send, no extra attempts");
    assert.equal(
      JSON.parse(attempts[2].opts.body).captions.length,
      8,
      "the second send is not stuck at the legacy caption cap",
    );
  });

  test("a 400 with at most 4 normalized captions does not retry", async () => {
    await pair();
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        const hello = createStatelessHello(
          SECRET,
          opts.headers?.["X-Grab-Client-Nonce"],
        );
        return { status: 200, ok: true, json: async () => hello };
      }
      return { status: 400, ok: false, headers: { get: () => null } };
    };
    // Eight raw candidates, but only three survive normalization: the
    // retry guard must look at what was actually sent.
    const captions = [
      ...Array.from({ length: 5 }, (_, i) => ({
        url: `https://subs.example.com/junk-${i}.txt`,
        headers: [],
        language: "de",
        format: "txt",
        frameSniffed: true,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        url: `https://subs.example.com/track-${i}.vtt`,
        headers: [],
        language: "en",
        format: "vtt",
        frameSniffed: true,
      })),
    ];
    const status = await bg.postToGrabWithRetry("https://example.com/f.zip", { captions });
    assert.equal(status, 400, "the unrelated 400 surfaces without a retry");
    assert.equal(posts().length, 1, "no second POST when nothing exceeded the legacy cap");
  });

  test("a queue that stays full gives up after the retries", async () => {
    mockFetch(429);
    assert.equal(await bg.handOff("https://example.com/f.zip", undefined, [0, 0]), false);
    assert.equal(fetchCalls.length, 4, "one liveness probe + 1 attempt + 2 retries");
    assert.equal(tabsCreated().length, 0);
  });

  test("VTT content type takes precedence over an SRT filename extension", () => {
    const bg = loadBackground(makeChrome());
    for (const contentType of ["text/vtt", "text/webvtt"]) {
      const captions = bg.normalizeCaptionCandidates([{
        url: "https://subs.example.com/a.srt",
        contentType,
        language: "en",
      }]);
      assert.equal(captions.length, 1);
      assert.equal(captions[0].format, "vtt", contentType);
    }
  });

  test("paired video sends forward only valid HTTPS caption candidates and sign them", async () => {
    mockPairedGrab();
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    const candidate = {
      url: "https://subs.example.com/episode.en.vtt?sig=private",
      contentType: "text/vtt",
      language: "en",
    };
    await bg.explicitSend("https://cdn.example.com/episode/master.m3u8", {
      tabId: 7,
      incognito: false,
      referer: "https://example.com/watch/episode",
      captions: [
        candidate,
        { url: "http://subs.example.com/insecure.vtt", contentType: "text/vtt", language: "en" },
        { url: "https://subs.example.com/notes.txt", contentType: "text/plain", language: "en" },
        { url: "https://user:pass@subs.example.com/private.vtt", contentType: "text/vtt", language: "en" },
      ],
    });
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const body = JSON.parse(post.opts.body);
    assert.deepEqual(body.captions, [{
      url: candidate.url,
      headers: [],
      language: "en",
      format: "vtt",
    }]);
    assert.equal(body.referer, "https://example.com/");
    assert.equal(
      post.opts.headers["X-Grab-Token"],
      hmac("grab-client\u0000", post.opts.body),
      "the pairing token covers the caption metadata",
    );
  });

  test("explicit send drops untrusted captions when no source referer is known", async () => {
    mockPairedGrab();
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    await bg.explicitSend("https://cdn.example.com/episode/master.m3u8", {
      tabId: 7,
      incognito: false,
      captions: [
        { url: "https://subs.example.com/untrusted.vtt", contentType: "text/vtt", language: "en" },
        { url: "https://subs.example.com/sniffed.vtt", contentType: "text/vtt", language: "en", frameSniffed: true },
      ],
    });
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const urls = JSON.parse(post.opts.body).captions.map((caption) => caption.url);
    assert.deepEqual(
      urls,
      ["https://subs.example.com/sniffed.vtt"],
      "without a source origin only frame-sniffed provenance forwards a caption",
    );
  });

  test("explicit send refuses loopback and link-local targets but allows LAN", async () => {
    mockPairedGrab();
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    for (const url of [
      "http://127.0.0.1:9412/evil.zip",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost/file.zip",
      "http://[::1]/file.zip",
    ]) {
      await bg.explicitSend(url, { tabId: 7, incognito: false });
    }
    assert.equal(
      posts().filter((call) => call.opts.method === "POST").length,
      0,
      "loopback/link-local targets are never handed to Grab, not even as grab:// fallback bait",
    );
    assert.equal(
      chrome._calls.some(([name]) => name === "tabs.update" || name === "tabs.create"),
      false,
      "no grab:// navigation for a refused loopback target",
    );

    await bg.explicitSend("http://192.168.1.20/file.zip", { tabId: 7, incognito: false });
    assert.equal(
      posts().filter((call) => call.opts.method === "POST").length,
      1,
      "an explicit RFC1918 LAN send stays allowed",
    );
  });

  test("explicit send keeps a content-type-only caption with a query-string URL", async () => {
    mockPairedGrab();
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    const candidate = {
      url: "https://subs.example.com/caption?id=1",
      contentType: "text/vtt",
      language: "en",
    };
    await bg.explicitSend("https://cdn.example.com/episode/master.m3u8", {
      tabId: 7,
      incognito: false,
      referer: "https://example.com/watch",
      captions: [candidate],
    });
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    assert.deepEqual(JSON.parse(post.opts.body).captions, [{
      url: candidate.url,
      headers: [],
      language: "en",
      format: "vtt",
    }]);
  });

  test("explicit send drops captions from an unrelated origin", async () => {
    mockPairedGrab();
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    await bg.explicitSend("https://cdn.example.com/episode/master.m3u8", {
      tabId: 7,
      incognito: false,
      referer: "https://example.com/watch",
      captions: [
        { url: "https://subs.example.com/caption.vtt", contentType: "text/vtt", language: "en" },
        { url: "https://evil.example.net/caption.vtt", contentType: "text/vtt", language: "en" },
      ],
    });
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const urls = JSON.parse(post.opts.body).captions.map((caption) => caption.url);
    assert.deepEqual(
      urls,
      ["https://subs.example.com/caption.vtt"],
      "only the source-origin caption is forwarded"
    );
  });

  test("explicit send forwards same-frame sniffed captions from an unrelated CDN", async () => {
    mockPairedGrab();
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    await bg.explicitSend("https://cdn.example.com/episode/master.m3u8", {
      tabId: 7,
      incognito: false,
      referer: "https://example.com/watch",
      captions: [
        {
          url: "https://unrelated.example.net/captions.en.vtt",
          contentType: "text/vtt",
          language: "en",
          frameSniffed: true,
        },
        { url: "https://evil.example.net/caption.vtt", contentType: "text/vtt", language: "en" },
      ],
    });
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const urls = JSON.parse(post.opts.body).captions.map((caption) => caption.url);
    assert.deepEqual(
      urls,
      ["https://unrelated.example.net/captions.en.vtt"],
      "same-frame sniffed captions forward regardless of caption CDN; unprovenanced ones do not"
    );
  });

  test("explicit send drops untrusted cross-origin captions end to end", async () => {
    mockPairedGrab();
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    await bg.explicitSend("https://cdn.example.com/episode/master.m3u8", {
      tabId: 7,
      incognito: false,
      referer: "https://example.com/watch",
      captions: [
        {
          url: "https://evil.example.net/caption.vtt",
          contentType: "text/vtt",
          language: "en",
          frameSniffed: false,
        },
        {
          url: "https://subs.example.com/caption.vtt",
          contentType: "text/vtt",
          language: "en",
          frameSniffed: false,
        },
      ],
    });
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const urls = JSON.parse(post.opts.body).captions.map((caption) => caption.url);
    assert.deepEqual(
      urls,
      ["https://subs.example.com/caption.vtt"],
      "untrusted cross-origin captions are dropped; same-origin/subdomain ones still pass the filter"
    );
  });

  test("video-menu click restores frame-matched captions after a worker restart", async () => {
    const shared = {
      localSettings: { pairingCode: SECRET, forwardCookies: false },
    };
    chrome = makeChrome(shared);
    bg = loadBackground(chrome);
    const tabId = 408;
    const observedAt = Date.now();
    const videoFrameUrl = "https://cdn.example.com/frame-three/episode.mp4";
    const otherFrameUrl = "https://cdn.example.com/frame-zero/other.mp4";
    const videoFrameCaption = "https://subs.example.com/frame-three/captions.fr.vtt";
    const otherFrameCaption = "https://subs.example.com/frame-zero/captions.en.vtt";

    await chrome._listeners["tabs.onActivated"]({ tabId });
    await new Promise((resolve) => setImmediate(resolve));
    for (const [frameId, url] of [[3, videoFrameCaption], [0, otherFrameCaption]]) {
      await chrome._listeners["webRequest.onResponseStarted"]({
        tabId,
        frameId,
        url,
        timeStamp: observedAt,
        responseHeaders: [{ name: "content-type", value: "text/vtt" }],
      });
    }

    const findings = bg._videoFinds.get(tabId);
    findings.frames.set(3, [{
      src: videoFrameUrl,
      blob: false,
      elementId: 3,
      loadStartedAt: observedAt,
    }]);
    findings.frames.set(0, [{
      src: otherFrameUrl,
      blob: false,
      elementId: 1,
      loadStartedAt: observedAt,
    }]);
    await bg._persistVideoFinds(tabId);
    await bg._doRefreshVideoMenu(tabId);

    assert.deepEqual(shared.session.get("menuUrls"), [videoFrameUrl, otherFrameUrl]);
    assert.deepEqual(shared.session.get("menuFrames"), [3, 0]);

    await chrome._listeners["menus.onClicked"](
      { menuItemId: "grabVideo:0" },
      {
        id: tabId + 1,
        url: "https://other.example.test/private",
        incognito: true,
        cookieStoreId: "firefox-container-other",
      },
    );
    assert.equal(
      chrome._calls.some(([name]) => name === "handoff"),
      false,
      "a tab other than the one that owns the in-memory menu snapshot cannot pick its URLs",
    );

    // MV3 may suspend the worker while the menu remains available. The click
    // must recover the frame mapping and its caption candidates from session.
    const restartedChrome = makeChrome(shared);
    const restartedBg = loadBackground(restartedChrome);
    await restartedBg.warnedTabsReady;
    await restartedChrome._listeners["menus.onClicked"](
      { menuItemId: "grabVideo:0" },
      {
        id: tabId + 1,
        url: "https://other.example.test/private",
        incognito: true,
        cookieStoreId: "firefox-container-other",
      },
    );
    assert.equal(
      restartedChrome._calls.some(([name]) => name === "handoff"),
      false,
      "a tab other than the one persisted with the menu snapshot cannot recover its URLs",
    );
    await restartedChrome._listeners["menus.onClicked"](
      { menuItemId: "grabVideo:0" },
      { id: tabId, url: "https://example.com/watch", incognito: false },
    );

    const posted = restartedChrome._calls.find(([name]) => name === "handoff");
    assert.ok(posted, "the selected stream is handed off");
    assert.deepEqual(posted[2].captions, [{
      url: videoFrameCaption,
      headers: [],
      language: "fr",
      format: "vtt",
    }]);
    assert.equal(
      posted[2].captions.some((caption) => caption.url === otherFrameCaption),
      false,
      "another frame's subtitle is not attached to the selected stream",
    );
    assert.equal(
      restartedChrome._calls.some(([name, url]) => name === "handoff" && url === otherFrameUrl),
      false,
      "the selected menu row remains tied to its original URL",
    );
  });

  test("unpaired video sends forward captions and manifest hint without a token", async () => {
    mockFetch(200);
    await bg.explicitSend("https://cdn.example.com/episode/stream?x=1", {
      tabId: 7,
      incognito: false,
      referer: "https://example.com/watch/episode",
      manifestHint: "hls",
      captions: [{
        url: "https://subs.example.com/episode.en.vtt",
        contentType: "text/vtt",
        language: "en",
      }],
    });
    const post = posts()[0];
    assert.ok(post);
    const body = JSON.parse(post.opts.body);
    assert.equal(body.manifest_hint, "hls");
    assert.deepEqual(body.captions, [{
      url: "https://subs.example.com/episode.en.vtt",
      headers: [],
      language: "en",
      format: "vtt",
    }]);
    assert.equal(body.referer, "https://example.com/");
    assert.equal(post.opts.headers["X-Grab-Token"], undefined);
  });

  test("normalizeReferer retains only an HTTP(S) origin and rejects unsafe values", () => {
    assert.equal(
      bg.normalizeReferer("https://example.com/watch?id=1#player"),
      "https://example.com/",
    );
    assert.equal(bg.normalizeReferer("http://example.com"), "http://example.com/");
    assert.equal(bg.normalizeReferer("http://example.com/watch?a=1"), "http://example.com/");
    assert.equal(bg.normalizeReferer("file:///etc/passwd"), undefined);
    assert.equal(bg.normalizeReferer("javascript:alert(1)"), undefined);
    assert.equal(bg.normalizeReferer("https://user:pass@example.com/"), undefined);
    assert.equal(bg.normalizeReferer("x".repeat(2049)), undefined);
  });

  test("handOff forwards ctx to postToGrab (tabId reaches cookie lookup)", async () => {
    mockPairedGrab({ addStatus: 200 });
    await pair();
    const tabGets = [];
    const origGet = chrome.tabs.get;
    chrome.tabs.get = async (id) => {
      tabGets.push(id);
      return { id, cookieStoreId: "firefox-default" };
    };
    try {
      assert.equal(
        await bg.handOff("https://example.com/f.zip", { tabId: 42 }, [0, 0]),
        true
      );
      assert.deepEqual(tabGets, [42, 42, 42].slice(0, tabGets.length));
      assert.ok(tabGets.length > 0, "chrome.tabs.get was called with the ctx tabId");
      assert.ok(tabGets.every((id) => id === 42), "all lookups used tabId 42");
    } finally {
      chrome.tabs.get = origGet;
    }
  });

  test("resolveStoreId: Firefox tab.cookieStoreId is used directly", async () => {
    chrome.tabs.get = async (id) => ({
      id,
      url: "https://example.com/watch",
      cookieStoreId: "firefox-container-1",
    });
    const getAllCalls = [];
    const origGetAll = chrome.cookies.getAll;
    chrome.cookies.getAll = async (opts) => {
      getAllCalls.push(opts);
      return [];
    };
    try {
      const storeId = await bg.resolveStoreId({ tabId: 7 });
      assert.equal(storeId, "firefox-container-1");
      // readCookies path: getAll called with the Firefox store ID.
      await pair();
      mockPairedGrab({ addStatus: 200 });
      await bg.handOff("https://example.com/f.zip", { tabId: 7 }, [0, 0]);
      assert.ok(
        getAllCalls.some((o) => o.storeId === "firefox-container-1"),
        "getAll used the Firefox cookieStoreId"
      );
    } finally {
      chrome.cookies.getAll = origGetAll;
    }
  });

  test("resolveStoreId: Chrome matches tabIds via getAllCookieStores", async () => {
    chrome.tabs.get = async (id) => ({
      id,
      url: "https://example.com/watch",
    }); // No cookieStoreId on Chrome.
    chrome.cookies.getAllCookieStores = async () => [
      { id: "0", tabIds: [1, 2] },
      { id: "1", tabIds: [7, 8] },
    ];
    const getAllCalls = [];
    const origGetAll = chrome.cookies.getAll;
    chrome.cookies.getAll = async (opts) => {
      getAllCalls.push(opts);
      return [];
    };
    try {
      const storeId = await bg.resolveStoreId({ tabId: 7 });
      assert.equal(storeId, "1");
      await pair();
      mockPairedGrab({ addStatus: 200 });
      await bg.handOff("https://example.com/f.zip", { tabId: 7 }, [0, 0]);
      assert.ok(
        getAllCalls.some((o) => o.storeId === "1"),
        "getAll used the Chrome store matched by tabIds"
      );
    } finally {
      chrome.cookies.getAll = origGetAll;
      delete chrome.cookies.getAllCookieStores;
    }
  });

  test("resolveStoreId: incognito with no resolvable store fails closed", async () => {
    chrome.tabs.get = async () => {
      throw new Error("no such tab");
    };
    chrome.cookies.getAllCookieStores = async () => [];
    await pair();
    mockPairedGrab({ addStatus: 200 });
    const ok = await bg.handOff(
      "https://example.com/f.zip",
      { tabId: 99, incognito: true },
      [0, 0]
    );
    assert.equal(ok, true);
    const post = fetchCalls.find((c) => c.opts.method === "POST");
    const body = JSON.parse(post.opts.body);
    assert.deepEqual(body.cookies, [], "incognito with no store sends no cookies");
    delete chrome.cookies.getAllCookieStores;
  });

  test("tabs.get detects a private tab when the handoff context omits incognito", async () => {
    await pair();
    mockPairedGrab();
    chrome.permissions = { contains: async () => true };
    chrome.tabs.get = async (id) => ({ id, incognito: true });
    let cookieReads = 0;
    chrome.cookies.getAll = async () => {
      cookieReads += 1;
      return [{ name: "sid", value: "v", domain: "example.com" }];
    };

    await bg.explicitSend("https://example.com/f.zip", {
      tabId: 7,
    });

    assert.equal(cookieReads, 0, "no cookie API read occurs for a private tab");
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    assert.deepEqual(JSON.parse(post.opts.body).cookies, []);
    assert.ok(bg._warnedTabs.has(7), "the privacy warning is persisted for this tab");
    assert.ok(
      chrome._calls.some(
        ([name, args]) => name === "action.setTitle" && /Incognito cookie forwarding is disabled/.test(args.title),
      ),
      "the toolbar explains why cookies were omitted",
    );
  });

  test("resolveStoreId: a private cookie store is rejected without incognito metadata", async () => {
    let reads = 0;
    const origGetAll = chrome.cookies.getAll;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{ name: "sid", value: "private", domain: "example.com" }];
    };
    try {
      assert.equal(
        await bg.resolveStoreId({ cookieStoreId: "firefox-private" }),
        null,
        "an explicit private store must not bypass the incognito check"
      );
      await pair();
      mockPairedGrab();
      await bg.handOff(
        "https://example.com/f.zip",
        {
          cookieStoreId: "firefox-private",
          referer: "https://example.com/private-page",
        },
        [0, 0]
      );
      assert.equal(reads, 0, "the private cookie store is never queried");
      const post = posts().find((call) => call.opts.method === "POST");
      assert.ok(post);
      const body = JSON.parse(post.opts.body);
      assert.deepEqual(body.cookies, []);
      assert.equal(body.referer, undefined, "private contexts forward no referer");
    } finally {
      chrome.cookies.getAll = origGetAll;
    }
  });

  test("resolveStoreId: non-incognito with no tab uses the default store", async () => {
    const getAllCalls = [];
    const origGetAll = chrome.cookies.getAll;
    chrome.cookies.getAll = async (opts) => {
      getAllCalls.push(opts);
      return [];
    };
    try {
      const storeId = await bg.resolveStoreId(undefined);
      assert.equal(storeId, undefined);
      await pair();
      mockPairedGrab({ addStatus: 200 });
      await bg.handOff("https://example.com/f.zip", {
        referer: "https://example.com/watch",
      }, [0, 0]);
      assert.ok(
        getAllCalls.some((o) => o.storeId === undefined),
        "getAll used the default store"
      );
    } finally {
      chrome.cookies.getAll = origGetAll;
    }
  });

  test("overlong finalUrl falls back to a valid original URL", async () => {
    await pair();
    mockPairedGrab();
    chrome.cookies.getAll = async () => [];
    const originalUrl = "https://origin.example.com/download";
    const finalUrl = `https://cdn.example.com/${"a".repeat(2048)}`;
    const item = {
      id: 96,
      url: originalUrl,
      finalUrl,
      cookieStoreId: "firefox-default",
      fileSize: 10 * 1024 * 1024,
      incognito: false,
      startTime: new Date().toISOString(),
    };
    chrome._downloads.set(96, { ...item, state: "in_progress" });
    await chrome._listeners["downloads.onCreated"](item);
    const post = fetchCalls.find((c) => c.opts.method === "POST");
    assert.ok(post, "download was posted");
    assert.equal(JSON.parse(post.opts.body).url, originalUrl);
  });

  test("automatic interception uses finalUrl and a Firefox store ID without a tabId", async () => {
    await pair();
    mockPairedGrab();
    const getAllCalls = [];
    chrome.cookies.getAll = async (options) => {
      getAllCalls.push(options);
      return [{
        name: "container-session", value: "abc", domain: ".example.com",
        hostOnly: false, path: "/", secure: true,
      }];
    };
    const item = {
      id: 97,
      url: "https://origin.example.com/download",
      finalUrl: "https://cdn.example.com/file.iso",
      cookieStoreId: "firefox-container-3",
      referrer: "https://origin.example.com/watch",
      fileSize: 200 * 1024 * 1024,
      incognito: false,
      startTime: new Date().toISOString(),
    };
    chrome._downloads.set(97, { ...item, state: "in_progress" });
    await chrome._listeners["downloads.onCreated"](item);
    const post = fetchCalls.find((c) => c.opts.method === "POST");
    assert.ok(post, "download was posted");
    const body = JSON.parse(post.opts.body);
    assert.equal(body.url, item.finalUrl);
    assert.deepEqual(body.cookies.map((cookie) => cookie.name), ["container-session"]);
    assert.ok(
      getAllCalls.some((options) => options.storeId === "firefox-container-3"),
      "cookie lookup must use DownloadItem.cookieStoreId without a tab lookup"
    );
  });

  test("an incognito download is left entirely to the browser", async () => {
    await pair();
    mockPairedGrab({ addStatus: 200 });
    const origGetAll = chrome.cookies.getAll;
    const getAllCalls = [];
    chrome.cookies.getAll = async (options) => {
      getAllCalls.push(options);
      return [{ name: "session", value: "abc", domain: "example.com" }];
    };
    try {
      // A private download must not be handed over at all: Grab would persist
      // its URL and referer, and its cookie store must never be read.
      const item = {
        id: 99,
        url: "https://example.com/big.iso",
        fileSize: 200 * 1024 * 1024,
        incognito: true,
        cookieStoreId: "1",
        referer: "https://example.com/private-page",
      };
      chrome._downloads.set(99, { ...item, state: "in_progress" });
      await chrome._listeners["downloads.onCreated"](item);
      assert.equal(posts().length, 0, "private downloads are never POSTed");
      assert.equal(getAllCalls.length, 0, "private cookie stores must not be read at all");
      assert.equal(chrome._calls.some(([name]) => name === "cancel"), false);
      assert.equal(chrome._calls.some(([name]) => name === "removeFile"), false);

      // Firefox marks the private context by store id, not the incognito flag.
      const firefoxPrivate = {
        ...item,
        id: 100,
        url: "https://example.com/private.iso",
        incognito: false,
        cookieStoreId: "firefox-private",
        referer: "https://example.com/private-page",
      };
      chrome._downloads.set(100, { ...firefoxPrivate, state: "in_progress" });
      await chrome._listeners["downloads.onCreated"](firefoxPrivate);
      assert.equal(posts().length, 0, "a Firefox private download is never POSTed");
      assert.equal(getAllCalls.length, 0, "its cookie store must not be read");
    } finally {
      chrome.cookies.getAll = origGetAll;
    }
  });

  test("a private download leaves no pending, alarm, or startup-marker side effects", async () => {
    const privateChrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 100, skipTypes: "" },
    });
    loadBackground(privateChrome);
    privateChrome._session.delete("browserStartTime");
    const item = {
      id: 101,
      url: "https://example.com/private.iso",
      fileSize: -1,
      incognito: true,
      cookieStoreId: "firefox-private",
      startTime: new Date().toISOString(),
    };
    privateChrome._downloads.set(101, { ...item, state: "in_progress" });

    await privateChrome._listeners["downloads.onCreated"](item);

    assert.equal(privateChrome._session.has("pendingSize:101"), false, "a private download is never parked");
    assert.equal(privateChrome._alarms.has("size-wait:101"), false, "a private download never gets a size-wait alarm");
    assert.equal(privateChrome._session.has("browserStartTime"), false, "a private download never seeds the startup marker");
    assert.equal(
      privateChrome._calls.some(([name]) => name === "handoff" || name === "cancel"),
      false,
      "a private download is left entirely to the browser",
    );
  });

  test("handOff honors the retry delays (not the default 300/900)", async () => {
    mockFetch(429, 429, 200);
    const delays = [];
    const origSleep = bg._setSleep;
    bg._setSleep(async (ms) => {
      delays.push(ms);
    });
    try {
      assert.equal(
        await bg.handOff("https://example.com/f.zip", undefined, [0, 0]),
        true
      );
      assert.deepEqual(delays, [0, 0], "used the passed delays, not HANDOFF_RETRY_DELAYS_MS");
    } finally {
      bg._setSleep((ms) => new Promise((r) => setTimeout(r, ms)));
    }
    void origSleep;
  });

  test("automatic interception cancels the browser download after a 200", async () => {
    mockPairedGrab({ addStatus: 200 });
    await pair();
    await chrome._listeners["downloads.onCreated"]({
      id: 77,
      url: "https://example.com/big.iso",
      fileSize: -1,
    });
    assert.equal(posts().length, 1);
    assert.equal(tabsCreated().length, 0);
    const cancelIndex = chrome._calls.findIndex(([name, id]) => name === "cancel" && id === 77);
    const removeIndex = chrome._calls.findIndex(([name, id]) => name === "removeFile" && id === 77);
    const eraseIndex = chrome._calls.findIndex(([name, args]) => name === "erase" && args.id === 77);
    assert.ok(cancelIndex >= 0, "browser download is cancelled after Grab accepts it");
    assert.ok(removeIndex > cancelIndex, "the partial browser file is removed after cancellation");
    assert.ok(eraseIndex > removeIndex, "the browser history entry is erased after file cleanup");
    assert.equal(
      chrome._session.has("claimedDownload:77"),
      false,
      "successful interception releases its claim without waiting for onChanged",
    );
  });

  for (const status of [202, 408, 409]) {
    test(`automatic interception keeps cookie warnings for HTTP ${status}`, async () => {
      await pair();
      mockPairedGrab({ addStatus: status });
      chrome.permissions = { contains: async () => false };
      chrome.cookies.getAll = async () => {
        throw new Error("cookies must not be read when the optional permission is absent");
      };
      const id = 900 + status;
      await chrome._listeners["downloads.onCreated"]({
        id,
        url: `https://example.com/non-queued-${status}.iso`,
        fileSize: -1,
      });

      assert.ok(
        chrome._calls.some(([name, args]) =>
          name === "action.setTitle" &&
          /optional Cookies permission/i.test(args.title)
        ),
        "the missing-cookie-permission warning remains visible for a non-queued handoff",
      );
      assert.equal(posts().length, 1, "the confirmation response is not retried");
      assert.equal(
        chrome._calls.some(([name, itemId]) => name === "cancel" && itemId === id),
        false,
        "the browser copy remains when Grab did not return HTTP 200",
      );
      assert.equal(
        chrome._calls.some(([name, itemId]) => name === "removeFile" && itemId === id),
        false,
        "the partial browser copy is not removed before Grab queues it",
      );
    });
  }

  test("automatic interception leaves the download in the browser when Grab is down", async () => {
    await pair();
    mockPairedGrab({ helloDown: true });
    await chrome._listeners["downloads.onCreated"]({
      id: 78,
      url: "https://example.com/big.iso",
      fileSize: -1,
    });
    assert.equal(tabsCreated().length, 0);
    assert.equal(chrome._calls.some(([name]) => name === "cancel"), false);
    assert.equal(chrome._calls.some(([name]) => name === "removeFile"), false);
  });

  test("sends full cookie attributes so Grab preserves browser scope", async () => {
    chrome.cookies.getAll = async () => [
      {
        name: "sess",
        value: "s3cr3t",
        domain: "videos.example.com",
        hostOnly: true,
        path: "/watch",
        secure: true,
        expirationDate: 1893456000,
      },
      {
        name: "prefs",
        value: "dark",
        domain: ".example.com",
        hostOnly: false,
        path: "/",
        secure: false,
        // No expirationDate: session cookie.
      },
    ];
    await pair();
    mockPairedGrab();
    assert.equal(await bg.handOff("https://videos.example.com/watch/1", {
      sourceUrl: "https://videos.example.com/watch/1",
    }), true);
    const sent = JSON.parse(posts()[0].opts.body);
    const { timestamp_ms, nonce, hello_challenge, ...payload } = sent;
    assert.ok(Number.isSafeInteger(timestamp_ms) && timestamp_ms > 0);
    assert.match(nonce, /^[0-9a-f]{32}$/);
    assert.equal(
      hello_challenge,
      fetchCalls.find((call) => call.url.includes("/hello")).challenge,
    );
    assert.deepEqual(payload, {
      url: "https://videos.example.com/watch/1",
      cookies: [
        {
          name: "sess",
          value: "s3cr3t",
          domain: "videos.example.com",
          host_only: true,
          path: "/watch",
          secure: true,
          expiration_date: 1893456000,
        },
        {
          name: "prefs",
          value: "dark",
          domain: ".example.com",
          host_only: false,
          path: "/",
          secure: false,
          // No expiration_date: session cookie; JSON.stringify omits it.
        },
      ],
      user_agent: navigator.userAgent,
    });
  });

  test("cookie read failure falls back to a URL-only handoff", async () => {
    chrome.cookies.getAll = async () => {
      throw new Error("permission denied");
    };
    await pair();
    mockPairedGrab();
    assert.equal(await bg.handOff("https://example.com/f.zip"), true);
    const sent = JSON.parse(posts()[0].opts.body);
    const { timestamp_ms, nonce, hello_challenge, ...payload } = sent;
    assert.ok(Number.isSafeInteger(timestamp_ms) && timestamp_ms > 0);
    assert.match(nonce, /^[0-9a-f]{32}$/);
    assert.equal(
      hello_challenge,
      fetchCalls.find((call) => call.url.includes("/hello")).challenge,
    );
    assert.deepEqual(payload, {
      url: "https://example.com/f.zip",
      cookies: [],
      user_agent: navigator.userAgent,
    });
  });

  // --- pairing -----------------------------------------------------------

  test("unpaired: URL-only handoff probes reachability without reading cookies or sending a token", async () => {
    let cookieReads = 0;
    chrome.cookies.getAll = async () => {
      cookieReads += 1;
      return [{ name: "s", value: "v", domain: "example.com", path: "/" }];
    };
    mockFetch(200);
    assert.equal(await bg.handOff("https://example.com/f.zip"), true);
    assert.equal(cookieReads, 0, "cookies must not be read without pairing");
    assert.equal(fetchCalls.length, 2, "one unauthenticated liveness probe and one URL-only POST");
    assert.equal(new URL(fetchCalls[0].url).pathname, "/hello");
    assert.equal(fetchCalls[1].opts.headers["X-Grab-Token"], undefined);
    assert.deepEqual(JSON.parse(fetchCalls[1].opts.body).cookies, []);
  });

  test("paired: Grab proves itself first, then the signed body carries the cookies", async () => {
    chrome.cookies.getAll = async () => [
      { name: "s", value: "v", domain: "example.com", hostOnly: true, path: "/", secure: true },
    ];
    await pair();
    mockPairedGrab();
    assert.equal(await bg.handOff("https://example.com/f.zip", {
      referer: "https://example.com/f.zip",
    }), true);
    assert.equal(fetchCalls.length, 2);
    assert.match(fetchCalls[0].url, /^http:\/\/127\.0\.0\.1:9412\/hello$/);
    const post = posts()[0];
    assert.equal(post.url, ENDPOINT);
    const token = post.opts.headers["X-Grab-Token"];
    assert.equal(token, hmac("grab-client\u0000", post.opts.body), "token signs the exact body");
    const signedBody = JSON.parse(post.opts.body);
    assert.ok(Number.isSafeInteger(signedBody.timestamp_ms) && signedBody.timestamp_ms > 0);
    assert.match(signedBody.nonce, /^[0-9a-f]{32}$/);
    assert.equal(signedBody.cookies.length, 1);
  });

  test("every handshake and authenticated handoff uses a fresh nonce", async () => {
    await pair();
    mockPairedGrab();
    await bg.handOff("https://example.com/a.zip");
    await bg.handOff("https://example.com/b.zip");
    const helloChallenges = hellos().map((call) => call.challenge);
    assert.equal(new Set(helloChallenges).size, 2);
    assert.ok(helloChallenges.every((challenge) => typeof challenge === "string"));
    const bodyNonces = posts().map((c) => JSON.parse(c.opts.body).nonce);
    assert.equal(bodyNonces.length, 2);
    assert.ok(bodyNonces.every((nonce) => /^[0-9a-f]{32}$/.test(nonce)));
    assert.equal(new Set(bodyNonces).size, 2, "POST nonces must be unique");
  });


  test("a POST transport error is indeterminate even before ten seconds", async () => {
    await pair();
    mockPairedGrab();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        return helloReply(fetchCalls, SECRET);
      }
      throw new Error("connection reset after Grab accepted the POST");
    };

    try {
      const status = await bg.postToGrab("https://example.com/ambiguous.zip", {});
      assert.equal(status, -2, "uncertain delivery must not be classified as not sent");
      assert.equal(posts().length, 1, "the uncertain POST is never retried");
      assert.equal(hellos().length, 1, "Grab was authenticated before the POST");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a 429 retry signs a new body nonce", async () => {
    await pair();
    fetchCalls = [];
    let addCount = 0;
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (url.includes("/hello")) {
        return helloReply(fetchCalls, SECRET);
      }
      addCount += 1;
      const status = addCount === 1 ? 429 : 200;
      return { status, ok: status >= 200 && status < 300 };
    };
    assert.equal(await bg.handOff("https://example.com/retry.zip"), true);
    const sent = posts().map((post) => JSON.parse(post.opts.body));
    assert.equal(sent.length, 2);
    assert.notEqual(sent[0].nonce, sent[1].nonce, "retry must use a fresh Add nonce");
    assert.notEqual(sent[0].timestamp_ms, undefined);
    assert.notEqual(sent[1].timestamp_ms, undefined);
    const helloCalls = hellos();
    assert.equal(helloCalls.length, 2, "each Add attempt verifies a fresh Hello challenge");
    const helloChallenges = helloCalls.map((call) => call.challenge);
    assert.ok(helloChallenges.every((challenge) => typeof challenge === "string"));
    assert.notEqual(helloChallenges[0], helloChallenges[1], "each retry uses a distinct Hello challenge");
    assert.equal(sent[0].hello_challenge, helloChallenges[0]);
    assert.equal(sent[1].hello_challenge, helloChallenges[1]);
    for (const post of posts()) {
      assert.equal(
        post.opts.headers["X-Grab-Token"],
        hmac("grab-client\u0000", post.opts.body),
        "each retry signs its own exact body"
      );
    }
  });

  test("an impostor that cannot prove the code gets nothing: no cookies, no POST", async () => {
    let cookieReads = 0;
    chrome.cookies.getAll = async () => {
      cookieReads += 1;
      return [{ name: "s", value: "v", domain: "example.com", path: "/" }];
    };
    await pair();
    mockPairedGrab({ proof: "00".repeat(32) });
    assert.equal(await bg.handOff("https://example.com/f.zip"), false);
    assert.equal(cookieReads, 0, "cookies must never be read for an unverified listener");
    assert.equal(posts().length, 0, "nothing may be sent to an unverified listener");
  });

  test("a replayed Hello proof bound to another request nonce cannot authorize cookies", async () => {
    let cookieReads = 0;
    chrome.cookies.getAll = async () => {
      cookieReads += 1;
      return [{ name: "s", value: "v", domain: "example.com", path: "/" }];
    };
    await pair();
    mockPairedGrab({ clientNonceOverride: "ab".repeat(16) });
    assert.equal(await bg.handOff("https://example.com/f.zip"), false);
    assert.equal(cookieReads, 0, "cookies are gated on the matching request nonce");
    assert.equal(posts().length, 0, "a replayed challenge must not authorize an Add request");
  });

  test("a stale Hello challenge is rejected even when its proof is valid", async () => {
    await pair();
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        const hello = createStatelessHello(
          SECRET,
          opts.headers["X-Grab-Client-Nonce"],
          Date.now() - 10 * 60 * 1000,
        );
        return { status: 200, ok: true, json: async () => hello };
      }
      throw new Error("a stale challenge must not authorize a POST");
    };
    assert.equal(await bg.handOff("https://example.com/f.zip"), false);
    assert.equal(posts().length, 0, "the old challenge is rejected before any POST");
  });

  test("a Hello challenge from the future is rejected too", async () => {
    await pair();
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (String(url).includes("/hello")) {
        const hello = createStatelessHello(
          SECRET,
          opts.headers["X-Grab-Client-Nonce"],
          Date.now() + 10 * 60 * 1000,
        );
        return { status: 200, ok: true, json: async () => hello };
      }
      throw new Error("a future challenge must not authorize a POST");
    };
    assert.equal(await bg.handOff("https://example.com/f.zip"), false);
    assert.equal(posts().length, 0, "the future challenge is rejected before any POST");
  });

  test("a /hello without a usable answer is a failure with no POST", async () => {
    await pair();
    for (const opts of [{ helloStatus: 503 }, { helloStatus: 403 }, { helloDown: true }]) {
      mockPairedGrab(opts);
      assert.equal(await bg.handOff("https://example.com/f.zip"), false, JSON.stringify(opts));
      assert.equal(posts().length, 0);
    }
  });

  test("an oversized /hello body is rejected without trusting its proof", async () => {
    await pair();
    let cancelled = false;
    globalThis.fetch = async (url, opts = {}) => {
      const hello = createStatelessHello(SECRET, opts.headers["X-Grab-Client-Nonce"]);
      let sent = false;
      return {
        status: 200,
        ok: true,
        // A json() shortcut would accept the proof; the bounded reader must not.
        json: async () => hello,
        body: {
          getReader: () => ({
            read: async () => {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: new Uint8Array(32 * 1024) };
            },
            cancel: async () => { cancelled = true; },
          }),
        },
      };
    };
    assert.deepEqual(await bg.grabStatus(), { state: "unverified" });
    assert.equal(cancelled, true, "an oversized body is cancelled instead of buffered");
  });

  test("a declared oversized /hello body is cancelled before reading", async () => {
    await pair();
    let cancelled = 0;
    let reads = 0;
    globalThis.fetch = async () => ({
      status: 200,
      ok: true,
      headers: { get: (name) => name === "content-length" ? "65536" : null },
      body: {
        cancel: async () => { cancelled += 1; },
        getReader: () => ({
          read: async () => {
            reads += 1;
            return { done: true, value: undefined };
          },
          cancel: async () => { cancelled += 1; },
        }),
      },
      json: async () => ({ proof: "would-be-valid" }),
    });
    assert.deepEqual(await bg.grabStatus(), { state: "unverified" });
    assert.equal(cancelled, 1, "the rejected body is actively cancelled");
    assert.equal(reads, 0, "an oversized declared body is not read");
  });
  test("a malformed stored code counts as unpaired", async () => {
    await chrome.storage.local.set({ pairingCode: "not-a-code" });
    mockFetch(200);
    assert.equal(await bg.handOff("https://example.com/f.zip"), true);
    assert.equal(fetchCalls.length, 2, "liveness probe plus URL-only POST");
    assert.equal(new URL(fetchCalls[0].url).pathname, "/hello");
    assert.equal(fetchCalls[1].opts.headers["X-Grab-Token"], undefined);
  });

  test("detected manifest handoff forwards the clicked tab cookie store and page Referer", async () => {
    await pair();
    await chrome.storage.local.set({ forwardCookies: true });
    chrome.permissions = { contains: async () => true };

    const tabId = 712;
    const cookieStoreId = "firefox-container-video";
    const pageUrl = "https://watch.example.test/player/episode";
    const manifestUrl = "https://cdn.example.test/stream/master.m3u8";
    const cookieReads = [];
    chrome.cookies.getAll = async (options) => {
      cookieReads.push(options);
      return [{
        name: "session",
        value: "manifest-session",
        domain: ".example.test",
        hostOnly: false,
        path: "/",
        secure: true,
      }];
    };
    chrome.tabs.get = async () => {
      throw new Error("the clicked tab cookieStoreId must be used without a second tab lookup");
    };
    mockPairedGrab();

    await chrome._listeners["tabs.onActivated"]({ tabId });
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: manifestUrl,
      responseHeaders: [],
    });
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{
          src: null,
          blob: true,
          blobUrl: "blob:https://watch.example.test/player",
        }],
      },
      { tab: { id: tabId, url: pageUrl }, frameId: 0 },
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    await chrome._listeners["menus.onClicked"](
      { menuItemId: "grabVideo:0" },
      { id: tabId, url: pageUrl, incognito: false, cookieStoreId },
    );

    const post = posts().find(
      (call) => call.url.includes("/add") && call.opts.method === "POST",
    );
    assert.ok(post, "the detected manifest is handed off through /add");
    const body = JSON.parse(post.opts.body);
    assert.equal(body.url, manifestUrl);
    assert.equal(body.referer, "https://watch.example.test/");
    assert.deepEqual(body.cookies.map((cookie) => cookie.name), ["session"]);
    assert.equal(cookieReads.length, 1, "browser cookies are read once per pick");
    assert.equal(cookieReads[0].storeId, cookieStoreId);
    assert.equal(cookieReads[0].url, manifestUrl);
  });

  test("generic video menu forwards the clicked tab cookie store", async () => {
    await pair();
    await chrome.storage.local.set({ forwardCookies: true });
    chrome.permissions = { contains: async () => true };
    const tabId = 713;
    const cookieStoreId = "firefox-container-generic-video";
    const pageUrl = "https://watch.example.test/player/generic";
    const cookieReads = [];
    chrome.cookies.getAll = async (options) => {
      cookieReads.push(options);
      return [{
        name: "session",
        value: "generic-video-session",
        domain: "watch.example.test",
        hostOnly: true,
        path: "/",
        secure: true,
      }];
    };
    chrome.tabs.get = async () => {
      throw new Error("the captured cookie store must be used after the tab closes");
    };
    mockPairedGrab();

    await chrome._listeners["menus.onClicked"](
      { menuItemId: "sendToGrab", mediaType: "video", frameUrl: pageUrl, pageUrl },
      { id: tabId, url: pageUrl, incognito: false, cookieStoreId },
    );

    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post, "the generic video menu sends the page URL");
    const body = JSON.parse(post.opts.body);
    assert.equal(body.url, pageUrl);
    assert.deepEqual(body.cookies.map((cookie) => cookie.name), ["session"]);
    assert.equal(cookieReads.length, 1);
    assert.equal(cookieReads[0].storeId, cookieStoreId);
  });

  test("link context menu forwards the clicked tab cookie store", async () => {
    await pair();
    await chrome.storage.local.set({ forwardCookies: true });
    chrome.permissions = { contains: async () => true };
    const tabId = 714;
    const cookieStoreId = "firefox-container-link";
    const pageUrl = "https://watch.example.test/player/link";
    const targetUrl = "https://watch.example.test/files/episode.zip";
    const cookieReads = [];
    chrome.cookies.getAll = async (options) => {
      cookieReads.push(options);
      return [{
        name: "session",
        value: "link-session",
        domain: "watch.example.test",
        hostOnly: true,
        path: "/",
        secure: true,
      }];
    };
    chrome.tabs.get = async () => {
      throw new Error("the captured cookie store must be used after the tab closes");
    };
    mockPairedGrab();

    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        linkUrl: targetUrl,
        frameUrl: pageUrl,
        pageUrl,
      },
      { id: tabId, url: pageUrl, incognito: false, cookieStoreId },
    );

    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post, "the link context menu sends the selected link");
    const body = JSON.parse(post.opts.body);
    assert.equal(body.url, targetUrl);
    assert.deepEqual(body.cookies.map((cookie) => cookie.name), ["session"]);
    assert.equal(cookieReads.length, 1);
    assert.equal(cookieReads[0].storeId, cookieStoreId);
  });

  test("keyboard shortcut forwards the active tab cookie store", async () => {
    await pair();
    await chrome.storage.local.set({ forwardCookies: true });
    chrome.permissions = { contains: async () => true };
    const tabId = 715;
    const cookieStoreId = "firefox-container-shortcut";
    const targetUrl = "https://watch.example.test/files/shortcut.zip";
    const cookieReads = [];
    chrome.tabs.query = async () => [{
      id: tabId,
      url: targetUrl,
      incognito: false,
      cookieStoreId,
    }];
    chrome.cookies.getAll = async (options) => {
      cookieReads.push(options);
      return [{
        name: "session",
        value: "shortcut-session",
        domain: "watch.example.test",
        hostOnly: true,
        path: "/",
        secure: true,
      }];
    };
    chrome.tabs.get = async () => {
      throw new Error("the captured cookie store must be used after the tab closes");
    };
    mockPairedGrab();

    await chrome._listeners["commands.onCommand"]("send-tab-to-grab");

    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post, "the keyboard shortcut sends the active tab URL");
    const body = JSON.parse(post.opts.body);
    assert.equal(body.url, targetUrl);
    assert.deepEqual(body.cookies.map((cookie) => cookie.name), ["session"]);
    assert.equal(cookieReads.length, 1);
    assert.equal(cookieReads[0].storeId, cookieStoreId);
  });

  // --- cold start --------------------------------------------------------

  test("context-menu cold start waits for a slow Grab and forwards cookies", async () => {
    await pair();
    chrome.permissions = { contains: async () => true };
    let grabUp = false;
    let fakeNow = 1_000;
    const realNow = Date.now;
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (url.includes("/hello")) {
        if (!grabUp) throw new Error("connection refused");
        return helloReply(fetchCalls, SECRET);
      }
      return { status: 200, ok: true };
    };
    const referer = "https://example.com/watch/episode?id=42";
    const targetUrl = "https://cdn.example.com/f.zip";
    let cookieReadCount = 0;
    chrome.cookies.getAll = async () => {
      cookieReadCount += 1;
      if (cookieReadCount > 1) {
        throw new Error("the source tab's cookie store is no longer readable after wake");
      }
      return [{
        name: "session", value: "abc", domain: "example.com",
        hostOnly: true, path: "/", secure: true,
      }];
    };
    const origUpdate = chrome.tabs.update;
    chrome.tabs.update = (a, b) => {
      const target = b !== undefined ? b : a;
      const url = typeof target === "string" ? target : target && target.url;
      if (url === "grab://https/") {
        assert.equal(a, 7, "wake uses the tab that received the context-menu click");
      }
      return origUpdate(a, b);
    };

    // Advance the browser clock without sleeping. A 15-second startup delay
    // exceeds the old wake deadline but must fit within the extended one.
    Date.now = () => fakeNow;
    bg._setSleep(async (ms) => {
      fakeNow += ms;
      if (fakeNow - 1_000 >= 15_000) grabUp = true;
    });
    try {
      await chrome._listeners["menus.onClicked"](
        {
          menuItemId: "sendToGrab",
          linkUrl: targetUrl,
          frameUrl: referer,
          pageUrl: referer,
        },
        { id: 7, url: referer, incognito: false },
      );
    } finally {
      Date.now = realNow;
      bg._setSleep((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.equal(updates.length, 1, "the user's tab performs only the wake navigation");
    assert.equal(updates[0][1].url, "grab://https/");
    assert.equal(updates[0][2], 7);
    assert.equal(chrome._calls.some(([name]) => name === "tabs.create"), false);
    assert.equal(cookieReadCount, 1, "the preflight cookie snapshot is reused after Grab starts");
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post, "context-menu action retries over HTTP after Grab is ready");
    const sent = JSON.parse(post.opts.body);
    assert.equal(sent.url, targetUrl);
    assert.equal(
      sent.referer,
      "https://example.com/",
      "only the source origin survives the cold-start wake",
    );
    assert.deepEqual(
      sent.cookies.map((cookie) => cookie.name),
      ["session"],
      "the cookie-bearing POST survives a 15-second cold start",
    );
    assert.equal(
      chrome._calls.some(
        ([name, args]) =>
          name === "action.setTitle" && args.title === "Starting Grab…",
      ),
      true,
      "the context-menu action reports its wake state",
    );
  });

  test("cold-start wake launches Grab before awaiting the cookie snapshot", async () => {
    await pair();
    await chrome.storage.local.set({ forwardCookies: true });
    chrome.permissions = { contains: async () => true };
    let launched = false;
    let storeResolved = false;
    chrome.tabs.get = async (id) => {
      assert.equal(launched, false, "the source tab store is resolved before navigation");
      storeResolved = true;
      return {
        id,
        url: "https://example.com/watch",
        cookieStoreId: "firefox-default",
      };
    };
    mockColdStart();
    const coldStartUpdate = chrome.tabs.update;
    chrome.tabs.update = (a, b) => {
      const target = b !== undefined ? b : a;
      const update = typeof target === "string" ? target : target && target.url;
      if (update === "grab://https/") launched = true;
      return coldStartUpdate(a, b);
    };

    let resolveCookies;
    const delayedCookies = new Promise((resolve) => {
      resolveCookies = resolve;
    });
    chrome.cookies.getAll = async (options) => {
      assert.equal(launched, true, "cookie reading starts after Grab is launched");
      assert.equal(storeResolved, true, "the original tab store was captured first");
      assert.equal(options.storeId, "firefox-default");
      return delayedCookies;
    };

    let fakeNow = 1_000;
    const realNow = Date.now;
    Date.now = () => fakeNow;
    bg._setWakeTimeout(1000);
    bg._setSleep(async (ms) => { fakeNow += ms; });
    const ctx = { tabId: 7 };
    const pendingWake = bg.wakeGrabAndWait("https://example.com/file.zip", 7, false, ctx);
    try {
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(launched, true, "Grab launch is not blocked by the cookie API");
      resolveCookies([{
        name: "session", value: "abc", domain: "example.com",
        hostOnly: true, path: "/", secure: true,
      }]);
      assert.equal(await pendingWake, true);
      assert.deepEqual(ctx.preparedCookies.map((cookie) => cookie.name), ["session"]);
    } finally {
      resolveCookies([]);
      Date.now = realNow;
      bg._setSleep((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }
  });

  test("cold start that never comes up falls back to the grab:// URL", async () => {
    await pair();
    chrome.cookies.getAll = async () => [{
      name: "session", value: "abc", domain: "example.com",
      hostOnly: true, path: "/", secure: true,
    }];
    bg._setWakeTimeout(0);
    mockFetch("down");

    await bg.explicitSend("https://example.com/f.zip", {
      tabId: 7,
      incognito: false,
    });

    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.equal(updates.length, 2, "wake attempt, then the URL fallback");
    assert.equal(updates[0][1].url, "grab://https/");
    assert.equal(updates[1][1].url, "grab://https/example.com/f.zip");
    assert.equal(
      chrome._calls.some(([name]) => name === "tabs.create"),
      false,
      "timeout never creates a background tab"
    );
    assert.equal(posts().length, 0, "no POST ever reached Grab");
  });

  test("the wake probes immediately instead of sleeping first", async () => {
    const sleeps = [];
    bg._setSleep(async (ms) => {
      sleeps.push(ms);
    });
    mockFetch(200);

    assert.equal(
      await bg.wakeGrabAndWait("https://example.com/f.zip", 7, false, {}),
      true,
    );
    assert.deepEqual(sleeps, [], "the first probe needs no sleep");
  });

  test("the wake backs off: 100 ms probes for the first second, then the steady interval", async () => {
    const sleeps = [];
    let fakeNow = 0;
    const realNow = Date.now;
    Date.now = () => fakeNow;
    bg._setWakeTimeout(1500);
    bg._setSleep(async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    });
    globalThis.fetch = async () => {
      throw new Error("connection refused");
    };
    try {
      assert.equal(
        await bg.wakeGrabAndWait("https://example.com/f.zip", 7, false, {}),
        false,
      );
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(sleeps, [
      100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 250, 250,
    ]);
  });

  test("the authenticated retry reuses the wake's hello challenge", async () => {
    await pair();
    chrome.permissions = { contains: async () => true };
    chrome.cookies.getAll = async () => [];
    bg._setWakeTimeout(1000);
    mockColdStart();

    await bg.explicitSend("https://cdn.example.com/f.zip", {
      tabId: 7,
      incognito: false,
      referer: "https://example.com/watch",
    });

    const hellos = fetchCalls.filter((call) => call.url.includes("/hello"));
    assert.equal(hellos.length, 2, "one failed attempt, one from the wake poll");
    const post = fetchCalls.find((call) => String(call.url).includes("/add"));
    assert.ok(post);
    const body = JSON.parse(post.opts.body);
    assert.equal(body.hello_challenge, hellos[1].challenge);
  });

  test("a pairing rotation during the wake forces a fresh hello before the retry", async () => {
    await pair();
    chrome.permissions = { contains: async () => true };
    chrome.cookies.getAll = async () => [];
    bg._setWakeTimeout(1000);
    mockColdStart();
    // Rotate the code right after the wake poll proves the old one: the retry
    // must not reuse a challenge MACed under the retired secret.
    const baseFetch = globalThis.fetch;
    let rotated = false;
    globalThis.fetch = async (url, opts = {}) => {
      const reply = await baseFetch(url, opts);
      const call = fetchCalls[fetchCalls.length - 1];
      if (!rotated && String(url).includes("/hello") && call && call.challenge) {
        rotated = true;
        chrome._indexedDB.seed("grab-private", "secrets", "pairingCode", "ef".repeat(32));
      }
      return reply;
    };

    await bg.explicitSend("https://cdn.example.com/f.zip", {
      tabId: 7,
      incognito: false,
      referer: "https://example.com/watch",
    });

    const hellos = fetchCalls.filter((call) => call.url.includes("/hello"));
    assert.equal(hellos.length, 3, "the retry verifies again under the new code");
  });

  test("a 429 retry after the wake requests a fresh hello instead of reusing the challenge", async () => {
    await pair();
    chrome.permissions = { contains: async () => true };
    chrome.cookies.getAll = async () => [];
    bg._setWakeTimeout(1000);
    bg._setSleep(async () => {});
    mockColdStart();
    const baseFetch = globalThis.fetch;
    let addCalls = 0;
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes("/add") && addCalls++ === 0) {
        fetchCalls.push({ url, opts });
        return { status: 429, ok: false, headers: { get: () => null } };
      }
      return baseFetch(url, opts);
    };

    await bg.explicitSend("https://cdn.example.com/f.zip", {
      tabId: 7,
      incognito: false,
    });

    const hellos = fetchCalls.filter((call) => call.url.includes("/hello"));
    assert.equal(hellos.length, 3, "a consumed wake challenge is never reused");
  });

  test("unpaired cold start launches Grab with the link in one navigation", async () => {
    const referer = "https://example.com/watch/episode";
    const targetUrl = "https://cdn.example.com/f.zip";
    bg._setWakeTimeout(1000);
    mockColdStart();

    await bg.explicitSend(targetUrl, {
      tabId: 7,
      incognito: false,
      referer,
    });

    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.deepEqual(
      updates.map(([, args]) => args.url),
      ["grab://https/cdn.example.com/f.zip"],
      "the launch carries the link, with no bare wake first",
    );
    assert.equal(posts().length, 0, "the link is not delivered twice");
  });

  test("cold start with cookie forwarding off preserves Referer without reading cookies", async () => {
    await pair();
    await chrome.storage.local.set({ forwardCookies: false });
    const referer = "https://example.com/watch/episode";
    const targetUrl = "https://cdn.example.com/f.zip";
    let permissionChecks = 0;
    chrome.permissions = {
      contains: async () => {
        permissionChecks += 1;
        return true;
      },
    };
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{
        name: "session", value: "must-not-be-read", domain: "example.com",
        hostOnly: true, path: "/", secure: true,
      }];
    };
    bg._setWakeTimeout(1000);
    mockColdStart();

    await bg.explicitSend(targetUrl, {
      tabId: 7,
      incognito: false,
      referer,
    });

    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.deepEqual(updates.map(([, args]) => args.url), ["grab://https/"]);
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const sent = JSON.parse(post.opts.body);
    assert.equal(sent.referer, "https://example.com/");
    assert.deepEqual(sent.cookies, []);
    assert.equal(permissionChecks, 0, "disabled forwarding must skip the Cookies permission API");
    assert.equal(reads, 0, "the cookie store is not read while forwarding is disabled");
  });

  test("Firefox cold-start preflight checks authentication consent before reading cookies", async () => {
    await pair();
    chrome._browser = {
      runtime: { getBrowserInfo: async () => ({ name: "Firefox" }) },
      permissions: { getAll: async () => ({ data_collection: [] }) },
    };
    bg = loadBackground(chrome);
    chrome.permissions = { contains: async () => true };

    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{
        name: "session",
        value: "must-not-be-read",
        domain: "example.com",
        hostOnly: true,
        path: "/",
        secure: true,
      }];
    };
    bg._setWakeTimeout(1000);
    mockColdStart();

    await bg.explicitSend("https://cdn.example.com/f.zip", {
      tabId: 7,
      incognito: false,
    });

    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post, "the URL-only cold-start handoff still completes");
    assert.deepEqual(JSON.parse(post.opts.body).cookies, []);
    assert.equal(reads, 0, "Firefox consent is checked before chrome.cookies.getAll");
    assert.ok(
      chrome._calls.some(([name, args]) =>
        name === "action.setTitle" &&
        /authentication-information consent/i.test(args.title),
      ),
      "the user is told why the cookie snapshot was omitted",
    );
  });

  test("cold start without Cookies permission still forwards Referer, never cookies", async () => {
    await pair();
    chrome.permissions = { contains: async () => false };
    const referer = "https://example.com/watch/episode";
    const targetUrl = "https://cdn.example.com/f.zip";
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      throw new Error("cookie access must not occur without permission");
    };
    bg._setWakeTimeout(1000);
    mockColdStart();

    await bg.explicitSend(targetUrl, {
      tabId: 7,
      incognito: false,
      referer,
    });

    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.deepEqual(updates.map(([, args]) => args.url), ["grab://https/"]);
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post, "the HTTP retry occurs after the local server is ready");
    const sent = JSON.parse(post.opts.body);
    assert.equal(sent.referer, "https://example.com/");
    assert.deepEqual(sent.cookies, []);
    assert.equal(reads, 0, "the cookie store is not touched");
    assert.ok(
      chrome._calls.some(
        ([name, args]) => name === "action.setTitle" && /Cookies permission/.test(args.title),
      ),
      "the missing permission remains visible",
    );
  });

  test("cookie permission reports granted, denied, or unknown explicitly", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);

    chrome.permissions = {};
    assert.equal(await bg.hasCookiePermission(), "unknown");
    assert.equal(bg.cookiePermissionAllowsRead("unknown"), true,
      "missing Permissions API retains the legacy cookies.getAll fallback");

    chrome.permissions = { contains: async () => true };
    assert.equal(await bg.hasCookiePermission(), "granted");
    assert.equal(bg.cookiePermissionAllowsRead("granted"), true);

    chrome.permissions = { contains: async () => false };
    assert.equal(await bg.hasCookiePermission(), "denied");
    assert.equal(bg.cookiePermissionAllowsRead("denied"), false);

    chrome.permissions = { contains: async () => { throw new Error("permission API failed"); } };
    assert.equal(await bg.hasCookiePermission(), "unknown");
    assert.equal(bg.cookiePermissionAllowsRead("unknown"), false,
      "an available but failing Permissions API remains fail-closed");
  });

  test("cookie forwarding requires page access as well as the cookies permission", async () => {
    mockPairedGrab();
    await pair();
    const queries = [];
    chrome.permissions = {
      contains: async (query) => {
        queries.push(query);
        return false;
      },
    };
    const ctx = {};
    await bg.postToGrab("https://example.com/f.zip", ctx);
    // Both are optional now: cookies.getAll only works for sites the extension
    // can access, so the check covers the pair, not the cookies permission alone.
    assert.deepEqual(queries[0], {
      permissions: ["cookies"],
      origins: ["http://*/*", "https://*/*"],
    });
    assert.match(ctx.cookieWarning, /Cookie access is not granted/);
  });

  test("cookie preflight failure does not block cold-start Referer delivery", async () => {
    await pair();
    chrome.permissions = { contains: async () => true };
    const referer = "https://example.com/watch/episode";
    const targetUrl = "https://cdn.example.com/f.zip";
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      throw new Error("simulated Chromium cookie access failure");
    };
    bg._setWakeTimeout(1000);
    mockColdStart();

    await bg.explicitSend(targetUrl, {
      tabId: 7,
      incognito: false,
      referer,
    });

    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.deepEqual(updates.map(([, args]) => args.url), ["grab://https/"]);
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const sent = JSON.parse(post.opts.body);
    assert.equal(sent.referer, "https://example.com/");
    assert.deepEqual(sent.cookies, []);
    assert.equal(
      reads,
      2,
      "readCookies makes one partitionKey query and one compatibility fallback, with no post-navigation read",
    );
    assert.ok(
      chrome._calls.some(
        ([name, args]) =>
          name === "action.setTitle" &&
          /could not read this site's cookies/.test(args.title),
      ),
      "the toolbar explains why cookies were omitted",
    );
  });

  test("incognito cold start withholds the Referer and never reads cookies", async () => {
    await pair();
    const referer = "https://example.com/watch/episode";
    const targetUrl = "https://cdn.example.com/f.zip";
    let reads = 0;
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [{
        name: "session", value: "abc", domain: "example.com",
        hostOnly: true, path: "/", secure: true,
      }];
    };
    bg._setWakeTimeout(1000);
    mockColdStart();

    await bg.explicitSend(targetUrl, {
      tabId: 7,
      incognito: true,
      referer,
    });

    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.deepEqual(updates.map(([, args]) => args.url), ["grab://https/"]);
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const sent = JSON.parse(post.opts.body);
    assert.equal(sent.referer, undefined, "private contexts never forward the source page");
    assert.deepEqual(sent.cookies, []);
    assert.equal(reads, 0);
  });

  test("a site without cookies still wakes Grab for the Referer-bearing retry", async () => {
    await pair();
    const referer = "https://example.com/watch/episode";
    const targetUrl = "https://cdn.example.com/f.zip";
    let reads = 0;
    chrome.permissions = { contains: async () => true };
    chrome.cookies.getAll = async () => {
      reads += 1;
      return [];
    };
    bg._setWakeTimeout(1000);
    mockColdStart();

    await bg.explicitSend(targetUrl, {
      tabId: 7,
      incognito: false,
      referer,
    });

    const updates = chrome._calls.filter(([name]) => name === "tabs.update");
    assert.deepEqual(updates.map(([, args]) => args.url), ["grab://https/"]);
    const post = posts().find((call) => call.opts.method === "POST");
    assert.ok(post);
    const sent = JSON.parse(post.opts.body);
    assert.equal(sent.referer, "https://example.com/");
    assert.deepEqual(sent.cookies, []);
    assert.equal(reads, 1, "an empty snapshot is reused instead of querying after navigation");
  });

  test("an HTTP rejection warning survives the next video-menu refresh", async () => {
    await pair();
    mockPairedGrab({ addStatus: 429 });
    bg._setSleep(async () => {});

    try {
      await bg.explicitSend("https://example.com/f.zip", {
        tabId: 7,
        incognito: false,
      });
      assert.ok(bg._warnedTabs.has(7), "the HTTP error is recorded as a persistent tab warning");
      await bg._doRefreshVideoMenu(7);

      const badgeTexts = chrome._calls
        .filter(([name]) => name === "action.setBadgeText")
        .map(([, args]) => args.text);
      assert.equal(badgeTexts.includes("!"), false, "no persistent error badge is written");
      assert.ok(
        chrome._calls.some(
          ([name, args]) => name === "action.setTitle" && /HTTP 429/.test(args.title),
        ),
        "the queue-full reason remains available in the toolbar title",
      );
    } finally {
      bg._setSleep((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }
  });

  test("a warned tab keeps its badge through the wake", async () => {
    await pair();
    chrome.cookies.getAll = async () => [{
      name: "session", value: "abc", domain: "example.com",
      hostOnly: true, path: "/", secure: true,
    }];
    bg._warnedTabs.add(7);
    bg._setWakeTimeout(0);
    mockFetch("down");

    await bg.explicitSend("https://example.com/f.zip", {
      tabId: 7,
      incognito: false,
    });

    assert.equal(
      chrome._calls.some(([name]) => name === "action.setBadgeText"),
      false,
      "the wake must neither replace nor clear the warning badge"
    );
  });

  test("concurrent cold sends share one wake launch", async () => {
    await pair();
    let grabUp = false;
    fetchCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      fetchCalls.push({ url, opts });
      if (url.includes("/hello")) {
        if (!grabUp) throw new Error("connection refused");
        return helloReply(fetchCalls, SECRET);
      }
      return { status: 200, ok: true };
    };
    chrome.cookies.getAll = async () => [{
      name: "session", value: "abc", domain: "example.com",
      hostOnly: true, path: "/", secure: true,
    }];
    // Simulate Grab becoming available when the user's tab launches the
    // external protocol through the OS handler.
    const origUpdate = chrome.tabs.update;
    chrome.tabs.update = (a, b) => {
      const target = b !== undefined ? b : a;
      const url = typeof target === "string" ? target : target && target.url;
      if (url === "grab://https/") grabUp = true;
      return origUpdate(a, b);
    };

    await Promise.all([
      bg.explicitSend("https://example.com/a.zip", {
        tabId: 7,
        incognito: false,
      }),
      bg.explicitSend("https://example.com/b.zip", {
        tabId: 7,
        incognito: false,
      }),
    ]);

    const wakeUpdates = chrome._calls.filter(
      ([name, args]) => name === "tabs.update" && args.url === "grab://https/"
    );
    assert.equal(wakeUpdates.length, 1, "one foreground wake for the whole burst");
    assert.equal(wakeUpdates[0][2], 7, "the wake uses the originating tab");
    assert.equal(
      chrome._calls.some(([name]) => name === "tabs.create"),
      false,
      "concurrent cold sends never create background tabs"
    );
    const posted = posts().map((c) => JSON.parse(c.opts.body).url).sort();
    assert.deepEqual(posted, [
      "https://example.com/a.zip",
      "https://example.com/b.zip",
    ]);
    for (const call of posts()) {
      assert.equal(JSON.parse(call.opts.body).cookies.length, 1);
    }
  });

  // --- confirm=1 outcomes ------------------------------------------------

  for (const status of [408, 409]) {
    test(`HTTP ${status} (declined / no answer) keeps the browser download`, async () => {
      mockPairedGrab({ addStatus: status });
      await pair();
      await chrome._listeners["downloads.onCreated"]({
        id: 90,
        url: "https://example.com/big.iso",
        fileSize: -1,
      });
      assert.equal(posts().length, 1, "no retry");
      assert.equal(chrome._calls.some(([name]) => name === "cancel"), false);
      assert.equal(chrome._calls.some(([name]) => name === "removeFile"), false);
    });
  }

  test("requests the confirm=1 answer and allows time for the dialog", async () => {
    mockFetch(200);
    await bg.handOff("https://example.com/f.zip");
    const add = posts()[0];
    assert.ok(add, "a handoff POST is sent after the liveness probe");
    assert.ok(add.url.endsWith("/add?confirm=1"));
    assert.ok(add.opts.signal, "the wait is bounded by an abort signal");
  });
});

describe("interception across worker restarts and fast downloads", () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  test("a freshly woken worker still intercepts a download that began before it started", async () => {
    const shared = {
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    };
    const first = makeChrome(shared);
    loadBackground(first);
    first._listeners["runtime.onStartup"]();
    await wait(5);
    const startTime = new Date().toISOString(); // the download begins
    await wait(5);
    // The idle worker is gone; the download event wakes a new one that
    // starts after the download did, sharing the same session storage.
    const second = makeChrome(shared);
    loadBackground(second);
    await second._listeners["downloads.onCreated"]({
      id: 4,
      url: "https://example.com/a.iso",
      fileSize: 10,
      startTime,
    });
    assert.ok(second._calls.some(([n, arg]) => n === "cancel" && arg === 4));
  });

  test("install and update mark the browser start time", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    chrome._listeners["runtime.onInstalled"]();
    assert.equal(
      typeof chrome._session.get("browserStartTime"),
      "number",
      "a fresh install/update must not leave the marker unknown"
    );
  });

  test("browser startup restores the main Download with Grab context menu", async () => {
    const chrome = makeChrome({ syncSettings: { showContextMenu: true } });
    loadBackground(chrome);

    await chrome._listeners["runtime.onStartup"]();

    const removeIndex = chrome._calls.findIndex(
      ([name, id]) => name === "menus.remove" && id === "sendToGrab",
    );
    const createIndex = chrome._calls.findIndex(
      ([name, id]) => name === "menus.create" && id === "sendToGrab",
    );
    assert.ok(removeIndex >= 0, "startup should clear a stale main menu item before restoring it");
    assert.ok(createIndex > removeIndex, "startup should recreate the main Download with Grab item");
  });

  test("a download that wakes a fresh worker without a marker is left to the browser", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    loadBackground(chrome);
    // No runtime.onStartup in this session: the marker is unknown.
    chrome._session.delete("browserStartTime");
    const fresh = {
      id: 7,
      url: "https://example.com/fresh.iso",
      finalUrl: "https://example.com/fresh.iso",
      filename: "/home/user/Downloads/fresh.iso",
      fileSize: 10,
      state: "in_progress",
      startTime: new Date(Date.now() - 5_000).toISOString(),
    };
    await chrome._listeners["downloads.onCreated"](fresh);
    assert.equal(
      typeof chrome._session.get("browserStartTime"),
      "number",
      "the marker is seeded for later downloads"
    );
    assert.equal(
      chrome._calls.some(
        ([name, url]) => name === "handoff" && url === "https://example.com/fresh.iso"
      ),
      false,
      "the waking download stays with the browser"
    );
  });

  test("a re-fired download from before this worker is skipped without a start marker", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    loadBackground(chrome);
    // No runtime.onStartup in this session: the marker is unknown.
    const stale = {
      id: 6,
      url: "https://example.com/old.iso",
      fileSize: 10,
      state: "complete",
      startTime: new Date(Date.now() - 3600000).toISOString(),
    };
    chrome._downloads.set(6, stale);
    await chrome._listeners["downloads.onCreated"](stale);
    assert.equal(
      chrome._calls.some(([name]) => name === "handoff"),
      false,
      "an old download is not handed off again"
    );
    assert.equal(
      chrome._calls.some(([name, arg]) => name === "removeFile" && arg === 6),
      false,
      "its already-completed browser file is not removed"
    );
  });

  test("a download that completed during the handoff keeps its browser copy and claim release", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    loadBackground(chrome);
    const done = {
      id: 5,
      url: "https://example.com/tiny.bin",
      fileSize: 10,
      state: "complete",
    };
    chrome._downloads.set(5, done);
    await chrome._listeners["downloads.onCreated"](done);
    assert.equal(
      chrome._calls.some(([n, a]) => n === "removeFile" && a === 5),
      false,
      "the completed browser file is the fallback when Grab's fetch fails",
    );
    assert.equal(chrome._calls.some(([n, a]) => n === "erase" && a.id === 5), false);
    assert.equal(chrome._session.has("claimedDownload:5"), false);
  });
});

describe("P2/P3 regression tests", () => {
  test("removeAllContextMenus works with callback-style API", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    // Mock returns undefined (old Chrome), invokes callback.
    let callbackInvoked = false;
    chrome.contextMenus.removeAll = (cb) => {
      callbackInvoked = true;
      if (typeof cb === "function") cb();
      return undefined;
    };
    await bg.removeAllContextMenus();
    assert.equal(callbackInvoked, true);
  });

  test("removeContextMenu works with callback-style API", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    let callbackInvoked = false;
    chrome.contextMenus.remove = (id, cb) => {
      callbackInvoked = true;
      if (typeof cb === "function") cb();
      return undefined;
    };
    await bg.removeContextMenu("test-id");
    assert.equal(callbackInvoked, true);
  });

  test("parkForSize preserves existing deadline on re-park", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    const bg = loadBackground(chrome);
    const item = { id: 7, url: "https://example.com/file.bin" };
    const originalDeadline = Date.now() + 5000;
    await bg.parkForSize(item, originalDeadline);
    const stored1 = await chrome.storage.session.get(bg.pendingKey(7));
    assert.equal(stored1[bg.pendingKey(7)], originalDeadline);
    // Re-park with same deadline (simulates early decidePending call).
    await bg.parkForSize(item, originalDeadline);
    const stored2 = await chrome.storage.session.get(bg.pendingKey(7));
    assert.equal(stored2[bg.pendingKey(7)], originalDeadline);
  });
});


describe("video detection bounds and cookie-priority names", () => {
  test("keeps more than eight videos but caps persisted detections at the backstop", () => {
    const bg = loadBackground(makeChrome());
    const videos = Array.from({ length: bg.MAX_VIDEO_ITEMS + 10 }, (_, i) => ({
      src: `https://cdn.example.com/files/video-${i}.mp4`,
      blob: false,
    }));
    const urls = bg.snapshotVideoFinds({
      frames: new Map([[0, videos]]),
      sniffedByFrame: new Map(),
      kindsByFrame: new Map(),
      title: "Multiple videos",
    }).frames.flatMap(([, entries]) => entries.map((video) => video.src));
    assert.equal(bg.MAX_VIDEO_ITEMS, 50);
    assert.equal(urls.length, bg.MAX_VIDEO_ITEMS);
    assert.ok(urls.includes("https://cdn.example.com/files/video-9.mp4"));
    assert.ok(!urls.includes("https://cdn.example.com/files/video-50.mp4"));
  });

  test("caps persisted DOM detections across all frames", () => {
    const bg = loadBackground(makeChrome());
    const frames = new Map([
      [0, Array.from({ length: 35 }, (_, i) => ({
        src: `https://cdn.example.com/frame0/${i}.mp4`,
        blob: false,
      }))],
      [1, Array.from({ length: 35 }, (_, i) => ({
        src: `https://cdn.example.com/frame1/${i}.mp4`,
        blob: false,
      }))],
    ]);
    const snapshot = bg.snapshotVideoFinds({
      frames,
      sniffedByFrame: new Map(),
      kindsByFrame: new Map(),
      title: "Many videos",
    });
    assert.equal(
      snapshot.frames.reduce((sum, [, videos]) => sum + videos.length, 0),
      bg.MAX_VIDEO_ITEMS,
    );
  });

  test("session ID matching does not promote unrelated cookie-name substrings", () => {
    const bg = loadBackground(makeChrome());
    assert.equal(bg.cookieRetentionPriority({ name: "sid" }), 3);
    assert.equal(bg.cookieRetentionPriority({ name: "session_id" }), 3);
    assert.equal(bg.cookieRetentionPriority({ name: "PHPSESSID" }), 3);
    assert.equal(bg.cookieRetentionPriority({ name: "inside" }), 4);
    assert.equal(bg.cookieRetentionPriority({ name: "residual" }), 4);
  });
});


function urlPathKeyForTest(value) {
  const url = new URL(value);
  return url.origin + url.pathname;
}

describe("explicit context-menu page URL", () => {
  test("uses the active tab's full URL when pageUrl contains only the domain root", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const expected = "https://example.com/watch/episode-42?from=home#player";

    await chrome._listeners["menus.onClicked"](
      { menuItemId: "sendToGrab", pageUrl: "https://example.com/", mediaType: "page" },
      { id: 77, url: expected, incognito: false },
    );

    assert.ok(
      chrome._calls.some(([name, url]) => name === "handoff" && url === expected),
      "Grab should receive the complete active-tab URL, including path, query, and fragment",
    );
  });



  test("a single blob player resolves to one best menu candidate", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const first = "https://cdn.example.com/a/master.m3u8";
    const second = "https://cdn.example.com/b/master.m3u8";
    bg._videoFinds.set(148, {
      frames: new Map([[0, [{
        src: null, blob: true, blobUrl: "blob:https://example.com/player"
      }]]]),
      sniffedByFrame: new Map([[0, [first, second]]]),
      kindsByFrame: new Map([[0, new Map([
        [urlPathKeyForTest(first), "manifest"],
        [urlPathKeyForTest(second), "manifest"],
      ])]]),
      title: "Episode",
    });
    assert.deepEqual(await videoUrlsForFrame(bg, 148, 0), [first]);
    assert.equal(await bg.resolvedBlobVideoUrlForFrame(148, 0), first);
  });

  test("blob right-click sends the video's page URL, not a stream from its frame", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const targetUrl = "https://cdn.example.com/frame-7/master.m3u8";
    const unrelatedUrl = "https://cdn.example.com/top/master.m3u8";
    bg._videoFinds.set(88, {
      frames: new Map([
        [0, [{ src: null, blob: true, blobUrl: "blob:https://example.com/top" }]],
        [7, [{ src: null, blob: true, blobUrl: "blob:https://embed.example.com/player" }]],
      ]),
      sniffedByFrame: new Map([[0, [unrelatedUrl]], [7, [targetUrl]]]),
      kindsByFrame: new Map([
        [0, new Map([[urlPathKeyForTest(unrelatedUrl), "manifest"]])],
        [7, new Map([[urlPathKeyForTest(targetUrl), "manifest"]])],
      ]),
      title: "Episode",
    });
    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        mediaType: "video",
        srcUrl: "blob:https://embed.example.com/player",
        frameId: 7,
        pageUrl: "https://example.com/",
      },
      { id: 88, url: "https://example.com/watch", incognito: false },
    );
    assert.ok(
      chrome._calls.some(([name, url]) => name === "handoff" && url === "https://example.com/"),
      "the frame's page URL is handed off, not the tab URL or a detected stream",
    );
    assert.ok(!chrome._calls.some(([name, url]) => name === "handoff" && (url === targetUrl || url === unrelatedUrl)));
  });

  test("blob right-click does not hand off a direct stream from the player's frame", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const manifest = "https://cdn.example.com/master.m3u8";
    const direct = "https://cdn.example.com/other.mp4";
    bg._videoFinds.set(89, {
      frames: new Map([[0, [
        { src: null, blob: true, blobUrl: "blob:https://example.com/blob-player" },
        { src: direct, blob: false },
      ]]]),
      sniffedByFrame: new Map([[0, [manifest]]]),
      kindsByFrame: new Map([[0, new Map([[urlPathKeyForTest(manifest), "manifest"]])]]),
      title: "Two players",
    });
    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        mediaType: "video",
        srcUrl: "blob:https://example.com/blob-player",
        frameId: 0,
        pageUrl: "https://example.com/",
      },
      { id: 89, url: "https://example.com/watch", incognito: false },
    );
    assert.ok(chrome._calls.some(([name, url]) => name === "handoff" && url === "https://example.com/"));
    assert.ok(!chrome._calls.some(([name, url]) => name === "handoff" && (url === manifest || url === direct || url === "https://example.com/watch")));
  });

  test("the video's page URL takes priority over a detected stream", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const videoUrl = "https://cdn.example.com/watch/720p.m3u8";

    bg._videoFinds.set(77, {
      frames: new Map([[0, [{
        src: null, blob: true,
        blobUrl: "blob:https://example.com/uuid",
      }]]]),
      sniffedByFrame: new Map([[0, [videoUrl]]]),
      kindsByFrame: new Map([[0, new Map([[videoUrl, "manifest"]])]]),
      title: "Episode",
    });

    await chrome._listeners["menus.onClicked"](
      {
        menuItemId: "sendToGrab",
        mediaType: "video",
        srcUrl: "blob:https://example.com/uuid",
        frameId: 0,
        pageUrl: "https://example.com/",
      },
      {
        id: 77,
        url: "https://example.com/watch/episode-42?from=home#player",
        incognito: false,
      },
    );

    assert.ok(
      chrome._calls.some(([name, url]) => name === "handoff" && url === "https://example.com/"),
      "the frame's page URL is handed off instead of the detected stream",
    );
    assert.ok(
      !chrome._calls.some(([name, url]) => name === "handoff" && url === videoUrl),
      "the detected stream stays in the detected-video submenu",
    );
  });
});


describe("review hardening (1.5.8)", () => {
  test("unpaired: automatic interception never cancels or hands off a browser download", async () => {
    const chrome = makeChrome({
      localSettings: {},
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    loadBackground(chrome);
    await chrome._listeners["downloads.onCreated"]({
      id: 5,
      url: "https://example.com/a.iso",
      fileSize: 100,
    });
    assert.equal(chrome._calls.some(([name]) => name === "cancel"), false);
    assert.equal(chrome._calls.some(([name]) => name === "handoff"), false);
  });

  test("URLs Grab would refuse (over 2048 bytes) are dropped from the persisted snapshot", () => {
    const bg = loadBackground(makeChrome());
    const huge = "https://a.example.com/x.m3u8?" + "A".repeat(3000);
    const ok = "https://a.example.com/ok.m3u8";
    const snap = bg.snapshotVideoFinds({
      frames: new Map([[0, [{ src: huge, blob: false }, { src: ok, blob: false }]]]),
      sniffedByFrame: new Map([[0, [huge, ok]]]),
      kindsByFrame: new Map([[0, new Map()]]),
      title: "",
    });
    assert.deepEqual(
      snap.observations,
      [[0, [[ok, 1, null, null, null, null, null]]]],
    );
    assert.deepEqual(snap.frames, [[0, [{ src: ok, blob: false }]]]);
  });

  test("an oversized sniffed stream is not tracked at collection time", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const huge = "https://a.example.com/x.m3u8?" + "A".repeat(3000);
    chrome._listeners["webRequest.onResponseStarted"]({
      tabId: 5,
      url: huge,
      responseHeaders: [],
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(bg._videoFinds.get(5), undefined);
  });

  test("skip list also matches the post-redirect file name", async () => {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "pdf" },
    });
    loadBackground(chrome);
    await chrome._listeners["downloads.onCreated"]({
      id: 6,
      url: "https://example.com/download.php?id=1",
      finalUrl: "https://example.com/file.pdf",
      fileSize: 100,
    });
    assert.equal(chrome._calls.some(([name]) => name === "cancel" || name === "handoff"), false);
  });

  test("a declined Cookies permission sends the URL and exposes the missing permission", async () => {
    const chrome = makeChrome({ localSettings: pairedLocal() });
    chrome.permissions = { contains: async () => false };
    chrome.cookies.getAll = async () => {
      throw new Error("cookies must not be read without the permission");
    };
    const bg = loadBackground(chrome);
    let body = null;
    const inner = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (opts && opts.method === "POST") body = JSON.parse(opts.body);
      return inner(url, opts);
    };
    const ctx = {};
    assert.equal(await bg.postToGrab("https://example.com/f.zip", ctx), 200);
    assert.deepEqual(body.cookies, []);
    assert.match(ctx.cookieWarning, /optional Cookies permission/);
  });

  test("status checks coalesce, cache briefly, and support forced verification", async () => {
    const originalFetch = globalThis.fetch;
    const originalNow = Date.now;
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    const secret = chrome._indexedDB.peek("grab-private", "secrets", "pairingCode") ??
      chrome._local.pairingCode;
    const requested = [];
    let releaseHello;
    let helloReleased = false;
    const helloGate = new Promise((resolve) => {
      releaseHello = resolve;
    });
    let now = originalNow();
    Date.now = () => now;
    globalThis.fetch = async (url, options = {}) => {
      requested.push(url);
      await helloGate;
      return helloReply(null, secret, undefined, options.headers?.["X-Grab-Client-Nonce"]);
    };

    try {
      const first = bg.grabStatus();
      const second = bg.grabStatus();
      for (let attempt = 0; attempt < 20 && requested.length === 0; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(requested.length, 1, "concurrent status checks share one handshake");
      releaseHello();
      helloReleased = true;

      assert.deepEqual(await Promise.all([first, second]), [
        { state: "verified" },
        { state: "verified" },
      ]);
      await bg.grabStatus();
      assert.equal(requested.length, 1, "polls within the cache window reuse status");

      await bg.grabStatus({ force: true });
      assert.equal(requested.length, 2, "explicit verification bypasses the cache");

      now += 15_001;
      await bg.grabStatus();
      assert.equal(requested.length, 3, "expired status is probed again");
    } finally {
      if (!helloReleased) releaseHello();
      Date.now = originalNow;
      globalThis.fetch = originalFetch;
    }
  });

  test("a forced status check starts a fresh probe instead of joining a pending one", async () => {
    const originalFetch = globalThis.fetch;
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    const secret = chrome._indexedDB.peek("grab-private", "secrets", "pairingCode") ??
      chrome._local.pairingCode;
    const requested = [];
    let releaseHello;
    const helloGate = new Promise((resolve) => {
      releaseHello = resolve;
    });
    globalThis.fetch = async (url, options = {}) => {
      requested.push(url);
      await helloGate;
      return helloReply(null, secret, undefined, options.headers?.["X-Grab-Client-Nonce"]);
    };

    try {
      const pending = bg.grabStatus();
      for (let attempt = 0; attempt < 20 && requested.length === 0; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(requested.length, 1);

      const forced = bg.grabStatus({ force: true });
      for (let attempt = 0; attempt < 20 && requested.length < 2; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(requested.length, 2, "a forced check must not reuse a pending probe");

      releaseHello();
      assert.deepEqual(await Promise.all([pending, forced]), [
        { state: "verified" },
        { state: "verified" },
      ]);
    } finally {
      releaseHello();
      globalThis.fetch = originalFetch;
    }
  });

  test("non-verified Grab status expires sooner than verified status", async () => {
    const originalFetch = globalThis.fetch;
    const originalNow = Date.now;
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    const secret = chrome._indexedDB.peek("grab-private", "secrets", "pairingCode") ??
      chrome._local.pairingCode;
    const requested = [];
    let now = originalNow();
    let online = false;
    Date.now = () => now;
    globalThis.fetch = async (url, options = {}) => {
      requested.push(url);
      if (!online) return { status: 503, ok: false };
      return helloReply(null, secret, undefined, options.headers?.["X-Grab-Client-Nonce"]);
    };

    try {
      assert.deepEqual(await bg.grabStatus(), { state: "unverified" });
      assert.equal(requested.length, 1);

      now += 2_001;
      online = true;
      assert.deepEqual(await bg.grabStatus(), { state: "verified" });
      assert.equal(requested.length, 2, "an unverified result is rechecked after the short cache TTL");

      await bg.grabStatus();
      assert.equal(requested.length, 2, "a verified result keeps the longer cache TTL");

      now += 15_001;
      await bg.grabStatus();
      assert.equal(requested.length, 3, "the verified result expires after the normal cache TTL");
    } finally {
      Date.now = originalNow;
      globalThis.fetch = originalFetch;
    }
  });

  test("popup status separates app reachability from pairing verification", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const serverSecret = "cd".repeat(32);
    const requested = [];
    const runningFetch = async (url, options = {}) => {
      requested.push(url);
      return helloReply(null, serverSecret, undefined, options.headers?.["X-Grab-Client-Nonce"]);
    };
    globalThis.fetch = runningFetch;
    const optionsSender = {
      id: chrome.runtime.id,
      tab: { id: 7 },
      url: chrome.runtime.getURL("options.html"),
    };
    const ask = (sender = optionsSender) =>
      new Promise((resolve) => {
        const kept = chrome._listeners["runtime.onMessage"](
          { type: "grab-status", force: true },
          sender,
          resolve,
        );
        assert.equal(kept, true, "channel stays open for the async answer");
      });

    const listener = chrome._listeners["runtime.onMessage"];
    assert.equal(
      listener({ type: "grab-status" }, { id: "another-extension" }, () => {}),
      false,
      "messages from a different extension are ignored",
    );
    assert.equal(
      listener(
        { type: "grab-status" },
        { id: chrome.runtime.id, tab: { id: 7 }, url: "https://example.com/" },
        () => {},
      ),
      false,
      "content-script senders cannot read popup runtime status",
    );
    assert.equal(
      listener({ type: "grab-status" }, { tab: { id: 7 } }, () => {}),
      false,
      "senders without the extension ID are ignored",
    );

    assert.deepEqual(await ask(), { state: "running-unpaired" });
    assert.match(requested[0], /^http:\/\/127\.0\.0\.1:9412\/hello$/);
    globalThis.fetch = async () => ({ status: 503, ok: false });
    assert.deepEqual(await ask(), { state: "running-unpaired" });
    globalThis.fetch = runningFetch;
    await bg.savePairingSecret(serverSecret);
    assert.deepEqual(await ask(), { state: "verified" });
    await bg.savePairingSecret("ef".repeat(32));
    assert.deepEqual(await ask(), { state: "unverified" });
    globalThis.fetch = async () => {
      throw new Error("connection refused");
    };
    assert.deepEqual(await ask(), { state: "down" });
  });
});


describe("global interception warnings", () => {
  test("saving a valid pairing code clears a global pairing warning", async () => {
    const chrome = makeChrome({ localSettings: { pairingCode: "" } });
    const bg = loadBackground(chrome);
    await bg.flagTab(undefined, "Grab's saved pairing is stale.", "pairing");
    chrome._calls.length = 0;
    const code = "cd".repeat(32);
    chrome._indexedDB.seed("grab-private", "secrets", "pairingCode", code);

    const reply = await notifyPairingSecretChanged(chrome);
    assert.deepEqual(reply, { ok: true });
    for (let attempt = 0; attempt < 10 && !chrome._calls.some(
      ([name, args]) => name === "action.setBadgeText" && args.text === "",
    ); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assert.ok(
      chrome._calls.some(([name, args]) => name === "action.setBadgeText" && args.text === ""),
      "valid re-pairing clears the global badge",
    );
    assert.ok(
      chrome._calls.some(([name, args]) => name === "action.setTitle" && args.title === ""),
      "valid re-pairing clears the global tooltip",
    );
  });


  test("a failed re-pair proof does not clear the global pairing warning", async () => {
    const chrome = makeChrome({ localSettings: { pairingCode: "" } });
    const bg = loadBackground(chrome);
    await bg.flagTab(undefined, "Grab's saved pairing is stale.", "pairing");
    chrome._calls.length = 0;
    const code = "cd".repeat(32);
    chrome._indexedDB.seed("grab-private", "secrets", "pairingCode", code);
    globalThis.fetch = async () => ({
      status: 200,
      ok: true,
      json: async () => ({ proof: "0".repeat(64) }),
    });

    const reply = await notifyPairingSecretChanged(chrome);
    assert.deepEqual(reply, { ok: false });

    assert.equal(
      chrome._calls.some(([name, args]) => name === "action.setBadgeText" && args.text === ""),
      false,
      "a syntactically valid but unverified pairing code does not resolve the warning",
    );
  });

  test("pairing warning cause survives worker restart until verified re-pairing", async () => {
    const shared = {};
    const first = makeChrome(shared);
    const firstBg = loadBackground(first);
    await firstBg.flagTab(undefined, "Grab's saved pairing is stale.", "pairing");
    assert.equal(shared.session.get("globalWarningKind"), "pairing");

    const restarted = makeChrome(shared);
    const restartedBg = loadBackground(restarted);
    const code = "cd".repeat(32);
    restarted._indexedDB.seed("grab-private", "secrets", "pairingCode", code);
    const reply = await notifyPairingSecretChanged(restarted);
    assert.deepEqual(reply, { ok: true });
    for (let attempt = 0; attempt < 10 && shared.session.has("globalWarningKind"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assert.ok(
      restarted._calls.some(([name, args]) => name === "action.setBadgeText" && args.text === ""),
      "re-pairing after worker restart clears the global warning",
    );
    assert.equal(shared.session.has("globalWarningKind"), false);
  });

  test("unpairing and page-origin messages do not clear a global pairing warning", async () => {
    const chrome = makeChrome({ localSettings: { pairingCode: "cd".repeat(32) } });
    const bg = loadBackground(chrome);
    await bg.flagTab(undefined, "Grab's saved pairing is stale.", "pairing");
    chrome._calls.length = 0;

    // Emptying the extension-origin secret is an unpair, not a successful re-pair.
    chrome._indexedDB.seed("grab-private", "secrets", "pairingCode", "");
    const unpaired = await notifyPairingSecretChanged(chrome);
    assert.deepEqual(unpaired, { ok: false });

    // A content script cannot ask the worker to run pairing verification.
    chrome._indexedDB.seed("grab-private", "secrets", "pairingCode", "ef".repeat(32));
    const fromPage = await notifyPairingSecretChanged(chrome, "https://example.com/");
    assert.equal(fromPage, null);

    assert.equal(
      chrome._calls.some(([name, args]) => name === "action.setBadgeText" && args.text === ""),
      false,
    );
  });

  test("granting Cookies clears only a global cookie warning", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    await bg.flagTab(undefined, "Cookie access is not granted.", "cookie-permission");
    chrome._calls.length = 0;

    chrome._listeners["permissions.onAdded"]({ permissions: ["cookies"] });
    for (let attempt = 0; attempt < 10 && !chrome._calls.some(
      ([name, args]) => name === "action.setBadgeText" && args.text === "",
    ); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.ok(
      chrome._calls.some(([name, args]) => name === "action.setBadgeText" && args.text === ""),
      "granting Cookies clears the cookie warning",
    );

    await bg.flagTab(undefined, "Grab's saved pairing is stale.", "pairing");
    chrome._calls.length = 0;
    chrome._listeners["permissions.onAdded"]({ permissions: ["cookies"] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      chrome._calls.some(([name, args]) => name === "action.setBadgeText" && args.text === ""),
      false,
      "granting Cookies must not clear a pairing warning",
    );
  });

  test("granting Cookies does not clear an unrelated cookie limitation", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    await bg.flagTab(undefined, "Incognito cookie forwarding is disabled.", "cookies");
    chrome._calls.length = 0;

    chrome._listeners["permissions.onAdded"]({ permissions: ["cookies"] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(
      chrome._calls.some(([name, args]) => name === "action.setBadgeText" && args.text === ""),
      false,
      "granting Cookies does not resolve an incognito-only limitation",
    );
  });
  test("verified status polling leaves unresolved global warnings visible", async () => {
    const secret = pairedLocal().pairingCode;
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setTitle({ title: "Cookie access is not granted" });

    globalThis.fetch = async (url, options = {}) => {
      return helloReply(null, secret, undefined, options.headers?.["X-Grab-Client-Nonce"]);
    };

    assert.deepEqual(await bg.grabStatus(), { state: "verified" });
    assert.equal(
      chrome._calls.some(
        ([name, args]) => name === "action.setBadgeText" && args.text === "",
      ),
      false,
      "a status poll must not clear an unresolved cookie warning",
    );
    assert.equal(
      chrome._calls.some(
        ([name, args]) => name === "action.setTitle" && args.title === "",
      ),
      false,
      "a status poll must not clear the warning tooltip",
    );
  });

  test("a warning-free successful automatic interception clears the global fallback", async () => {
    const secret = pairedLocal().pairingCode;
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    loadBackground(chrome);
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setTitle({ title: "Previous automatic interception warning" });

    globalThis.fetch = async (url, options = {}) => {
      if (options.method !== "POST") {
        return helloReply(null, secret, undefined, options.headers?.["X-Grab-Client-Nonce"]);
      }
      return {
        status: 200,
        ok: true,
        headers: { get: () => null },
      };
    };

    await chrome._listeners["downloads.onCreated"]({
      id: 901,
      url: "https://example.com/automatic.iso",
      finalUrl: "https://example.com/automatic.iso",
      referrer: "https://example.com/watch",
      fileSize: 1024,
      state: "in_progress",
      incognito: false,
    });

    assert.ok(
      chrome._calls.some(
        ([name, args]) => name === "action.setBadgeText" &&
          args.tabId === undefined && args.text === "",
      ),
      "successful automatic interception clears the global badge",
    );
    assert.ok(
      chrome._calls.some(
        ([name, args]) => name === "action.setTitle" &&
          args.tabId === undefined && args.title === "",
      ),
      "successful automatic interception clears the global tooltip",
    );
  });

  test("a slower clean interception cannot clear a newer concurrent warning", async () => {
    const secret = pairedLocal().pairingCode;
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    loadBackground(chrome);

    const cleanUrl = "https://example.com/slow-clean.iso";
    const warningUrl = "https://example.com/warning.iso";
    let startCleanPost;
    const cleanPostStarted = new Promise((resolve) => { startCleanPost = resolve; });
    let finishCleanPost;
    const cleanPostGate = new Promise((resolve) => { finishCleanPost = resolve; });

    globalThis.fetch = async (url, options = {}) => {
      if (options.method !== "POST") {
        return helloReply(null, secret, undefined, options.headers?.["X-Grab-Client-Nonce"]);
      }

      const body = JSON.parse(options.body);
      if (body.url === cleanUrl) {
        startCleanPost();
        await cleanPostGate;
        return { status: 200, ok: true, headers: { get: () => null } };
      }
      assert.equal(body.url, warningUrl);
      return {
        status: 200,
        ok: true,
        headers: {
          get: (name) => name.toLowerCase() === "x-grab-pairing" ? "stale" : null,
        },
      };
    };

    const cleanAttempt = chrome._listeners["downloads.onCreated"]({
      id: 902,
      url: cleanUrl,
      finalUrl: cleanUrl,
      referrer: "https://example.com/watch",
      fileSize: 1024,
      state: "in_progress",
      incognito: false,
    });
    await cleanPostStarted;

    await chrome._listeners["downloads.onCreated"]({
      id: 903,
      url: warningUrl,
      finalUrl: warningUrl,
      referrer: "https://example.com/watch",
      fileSize: 1024,
      state: "in_progress",
      incognito: false,
    });
    finishCleanPost();
    await cleanAttempt;

    const badgeWrites = chrome._calls.filter(
      ([name, args]) => name === "action.setBadgeText" && args.tabId === undefined,
    );
    assert.equal(
      badgeWrites.some(([, args]) => args.text === ""),
      false,
      "the older clean attempt must not clear the newer warning",
    );
    assert.equal(
      badgeWrites.some(([, args]) => args.text === "!"),
      false,
      "warnings are title-only, never a persistent badge",
    );
    const titleWrites = chrome._calls.filter(
      ([name, args]) => name === "action.setTitle" && args.tabId === undefined,
    );
    assert.match(titleWrites.at(-1)?.[1].title || "", /stale/i);
  });

  test("an unverified or disconnected Grab does not clear a global warning", async () => {
    const chrome = makeChrome({ localSettings: pairedLocal() });
    const bg = loadBackground(chrome);
    await chrome.action.setBadgeText({ text: "!" });
    globalThis.fetch = async () => {
      throw new Error("connection refused");
    };

    assert.deepEqual(await bg.grabStatus(), { state: "down" });
    const clears = chrome._calls.filter(
      ([name, args]) => name === "action.setBadgeText" && args.text === "",
    );
    assert.equal(clears.length, 0);
  });
});

describe("automatic interception pairing race", () => {
  test("unpairing between the guard and POST cannot trigger an unsigned interception", async () => {
    const chrome = makeChrome({
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    const bg = loadBackground(chrome);
    await bg.savePairingSecret(pairedLocal().pairingCode);
    let reads = 0;
    chrome._indexedDB.onGet((database, store, key, value) => {
      if (database === "grab-private" && store === "secrets" && key === "pairingCode") {
        reads += 1;
        return reads === 1 ? value : "";
      }
      return value;
    });
    await chrome._listeners["downloads.onCreated"]({
      id: 8,
      url: "https://example.com/a.iso",
      fileSize: 100,
    });
    assert.ok(reads >= 2, "the pairing code was re-read at the POST boundary");
    assert.equal(chrome._calls.some(([name]) => name === "handoff"), false);
    assert.equal(chrome._calls.some(([name]) => name === "cancel"), false);
  });
});

describe("completed browser downloads survive a queued handoff", () => {
  const interceptingChrome = () => makeChrome({
    localSettings: pairedLocal(),
    syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
  });

  test("does not hand off a download that was already complete when interception begins", async () => {
    const chrome = interceptingChrome();
    loadBackground(chrome);
    const done = {
      id: 61,
      url: "https://example.com/one-time.bin",
      fileSize: 10,
      state: "complete",
    };
    chrome._downloads.set(61, done);

    await chrome._listeners["downloads.onCreated"](done);

    assert.equal(
      chrome._calls.some(([name]) => name === "handoff"),
      false,
      "a completed download is never duplicated in Grab",
    );
    assert.equal(
      chrome._calls.some(([name, id]) => name === "cancel" && id === 61),
      false,
      "the completed browser download is left alone",
    );
    assert.equal(
      chrome._calls.some(([name, id]) => name === "removeFile" && id === 61),
      false,
      "the completed file is retained",
    );
    assert.equal(
      chrome._calls.some(([name, query]) => name === "erase" && query.id === 61),
      false,
      "the browser history entry is retained",
    );
    assert.equal(
      chrome._session.has("claimedDownload:61"),
      false,
      "no handoff claim is created",
    );
  });

  test("keeps the browser file on the pending onChanged path when it completed", async () => {
    const chrome = interceptingChrome();
    loadBackground(chrome);
    chrome._session.set("pendingSize:62", Date.now() - 1);
    chrome._session.set("pendingHandoffAttempt:62", true);
    chrome._session.set("claimedDownload:62", true);
    chrome._downloads.set(62, {
      id: 62,
      url: "https://example.com/one-time.bin",
      fileSize: 10,
      state: "complete",
    });

    await chrome._listeners["downloads.onChanged"]({
      id: 62,
      state: { current: "complete" },
    });

    assert.equal(
      chrome._calls.some(([name, id]) => name === "removeFile" && id === 62),
      false,
      "the completed browser file is not deleted",
    );
    assert.equal(
      chrome._session.has("claimedDownload:62"),
      false,
      "the claim is released",
    );
    assert.equal(
      chrome._session.has("pendingSize:62"),
      false,
      "the pending entry is dropped",
    );
  });

  test("still cancels and removes an in-progress browser copy after a queued handoff", async () => {
    const chrome = interceptingChrome();
    loadBackground(chrome);
    const item = { id: 63, url: "https://example.com/big.iso", fileSize: 10 };
    chrome._downloads.set(63, { ...item, state: "in_progress" });

    await chrome._listeners["downloads.onCreated"](item);

    assert.ok(
      chrome._calls.some(([name, id]) => name === "cancel" && id === 63),
      "the in-progress download is cancelled",
    );
    assert.ok(
      chrome._calls.some(([name, id]) => name === "removeFile" && id === 63),
      "its partial file is removed",
    );
    assert.ok(
      chrome._calls.some(([name, query]) => name === "erase" && query.id === 63),
      "its history entry is erased",
    );
    assert.equal(
      chrome._session.has("claimedDownload:63"),
      false,
      "the claim is released",
    );
  });
});

describe("Firefox cookie data consent", () => {
  test("does not read site cookies without authenticationInfo consent", async () => {
    const chrome = makeChrome();
    Object.assign(chrome._local, pairedLocal());
    let cookieReads = 0;
    chrome.cookies.getAll = async () => {
      cookieReads += 1;
      return [{
        name: "sid",
        value: "cookie-secret",
        domain: "example.com",
        hostOnly: true,
        path: "/",
        secure: true,
      }];
    };
    chrome._browser = {
      runtime: { getBrowserInfo: async () => ({ name: "Firefox" }) },
      permissions: { getAll: async () => ({ data_collection: [] }) },
    };
    const bg = loadBackground(chrome);
    const ctx = {};

    await bg.postToGrab("https://example.com/video.m3u8", ctx);

    const handoff = chrome._calls.find(([name]) => name === "handoff")?.[2];
    assert.equal(cookieReads, 0);
    assert.deepEqual(handoff.cookies, []);
    assert.match(ctx.cookieWarning, /authentication[- ]information|authenticationInfo/i);
  });

  test("does not forward cookies scoped only to a page-selected unrelated destination", async () => {
    const chrome = makeChrome();
    Object.assign(chrome._local, pairedLocal());
    chrome.permissions = { contains: async () => true };
    chrome.cookies.getAll = async () => [{
      name: "destination-session",
      value: "must-not-leave-destination",
      domain: ".attacker.test",
      hostOnly: false,
      path: "/",
      secure: true,
    }];
    const bg = loadBackground(chrome);
    const ctx = { referer: "https://watch.example.test/player" };

    await bg.handOff("https://cdn.attacker.test/stream/master.m3u8", ctx, [0, 0]);

    const handoff = chrome._calls.find(([name]) => name === "handoff")?.[2];
    assert.deepEqual(handoff.cookies, []);
    assert.match(ctx.cookieWarning, /source page|cookie domain|destination/i);
  });

  test("forwards domain cookies shared by the source page and a CDN subdomain", async () => {
    const chrome = makeChrome();
    Object.assign(chrome._local, pairedLocal());
    chrome.permissions = { contains: async () => true };
    chrome.cookies.getAll = async () => [{
      name: "shared-session",
      value: "same-site-cookie",
      domain: ".example.test",
      hostOnly: false,
      path: "/",
      secure: true,
    }];
    const bg = loadBackground(chrome);
    const ctx = { referer: "https://watch.example.test/player" };

    await bg.handOff("https://cdn.example.test/stream/master.m3u8", ctx, [0, 0]);

    const handoff = chrome._calls.find(([name]) => name === "handoff")?.[2];
    assert.deepEqual(handoff.cookies.map((cookie) => cookie.name), ["shared-session"]);
  });

  test("does not read cookies when a source page cannot be established", async () => {
    const chrome = makeChrome();
    Object.assign(chrome._local, pairedLocal());
    chrome.permissions = { contains: async () => true };
    let cookieReads = 0;
    chrome.cookies.getAll = async () => {
      cookieReads += 1;
      return [{
        name: "destination-session",
        value: "must-not-be-read",
        domain: "cdn.example.test",
        hostOnly: true,
        path: "/",
        secure: true,
      }];
    };
    const bg = loadBackground(chrome);
    const ctx = {};

    await bg.handOff("https://cdn.example.test/stream/master.m3u8", ctx, [0, 0]);

    const handoff = chrome._calls.find(([name]) => name === "handoff")?.[2];
    assert.equal(cookieReads, 0);
    assert.deepEqual(handoff.cookies, []);
    assert.match(ctx.cookieWarning, /source page|cookie domain|destination/i);
  });

  test("reads and forwards site cookies after authenticationInfo consent", async () => {
    const chrome = makeChrome();
    Object.assign(chrome._local, pairedLocal());
    let cookieReads = 0;
    chrome.cookies.getAll = async () => {
      cookieReads += 1;
      return [{
        name: "sid",
        value: "cookie-secret",
        domain: "example.com",
        hostOnly: true,
        path: "/",
        secure: true,
      }];
    };
    chrome._browser = {
      runtime: { getBrowserInfo: async () => ({ name: "Firefox" }) },
      permissions: {
        getAll: async () => ({ data_collection: ["authenticationInfo"] }),
      },
    };
    const bg = loadBackground(chrome);

    await bg.postToGrab("https://example.com/video.m3u8", {
      referer: "https://example.com/watch",
    });

    const handoff = chrome._calls.find(([name]) => name === "handoff")?.[2];
    assert.equal(cookieReads, 1);
    assert.equal(handoff.cookies.length, 1);
    assert.equal(handoff.cookies[0].name, "sid");
  });
});

describe("automatic interception cookie scope", () => {
  const downloadUrl = "https://dl.example.test/file.bin";
  const destinationCookie = {
    name: "download-session",
    value: "browser-selected-cookie",
    domain: "dl.example.test",
    hostOnly: true,
    path: "/",
    secure: true,
  };

  async function intercept(referrer) {
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    let cookieQuery;
    chrome.cookies.getAll = async (query) => {
      cookieQuery = query;
      return [destinationCookie];
    };
    loadBackground(chrome);
    const item = {
      id: 901,
      url: downloadUrl,
      finalUrl: downloadUrl,
      ...(referrer ? { referrer } : {}),
      fileSize: 1024,
      state: "in_progress",
      startTime: new Date().toISOString(),
    };
    chrome._downloads.set(item.id, { ...item, paused: false });

    await chrome._listeners["downloads.onCreated"](item);

    const post = chrome._calls.find(([name]) => name === "handoff");
    return {
      cookieQuery,
      sentCookies: post ? post[2].cookies : [],
      browserCopyCancelled: chrome._calls.some(
        ([name, id]) => name === "cancel" && id === item.id,
      ),
    };
  }

  test("forwards destination cookies when the browser download referrer is another host", async () => {
    const result = await intercept("https://www.example.test/watch");

    assert.equal(result.cookieQuery.url, downloadUrl);
    assert.deepEqual(
      result.sentCookies.map((cookie) => cookie.name),
      ["download-session"],
      "the browser already scoped this cookie read to the download URL",
    );
    assert.equal(result.browserCopyCancelled, true);
  });

  test("forwards destination cookies when the browser download has no referrer", async () => {
    const result = await intercept(undefined);

    assert.equal(result.cookieQuery.url, downloadUrl);
    assert.deepEqual(
      result.sentCookies.map((cookie) => cookie.name),
      ["download-session"],
      "an automatic download does not need a source-page URL to forward its destination cookies",
    );
    assert.equal(result.browserCopyCancelled, true);
  });

  test("omits Strict cookies when the automatic download has no referrer", async () => {
    const strictCookie = { ...destinationCookie, sameSite: "strict" };
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    chrome.cookies.getAll = async () => [strictCookie];
    loadBackground(chrome);
    const item = {
      id: 902,
      url: downloadUrl,
      finalUrl: downloadUrl,
      fileSize: 1024,
      state: "in_progress",
      startTime: new Date().toISOString(),
    };
    chrome._downloads.set(item.id, { ...item, paused: false });

    await chrome._listeners["downloads.onCreated"](item);

    const post = chrome._calls.find(([name]) => name === "handoff");
    assert.deepEqual(post[2].cookies, []);
  });

  test("omits Strict cookies when the automatic download referrer is cross-site", async () => {
    const strictCookie = { ...destinationCookie, sameSite: "strict" };
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    chrome.cookies.getAll = async () => [strictCookie];
    loadBackground(chrome);
    const item = {
      id: 903,
      url: downloadUrl,
      finalUrl: downloadUrl,
      referrer: "https://unrelated.example.org/watch",
      fileSize: 1024,
      state: "in_progress",
      startTime: new Date().toISOString(),
    };
    chrome._downloads.set(item.id, { ...item, paused: false });

    await chrome._listeners["downloads.onCreated"](item);

    const post = chrome._calls.find(([name]) => name === "handoff");
    assert.deepEqual(post[2].cookies, []);
  });

  test("keeps Strict cookies when the automatic download referrer is same-origin", async () => {
    const strictCookie = { ...destinationCookie, sameSite: "strict" };
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    chrome.cookies.getAll = async () => [strictCookie];
    loadBackground(chrome);
    const item = {
      id: 904,
      url: downloadUrl,
      finalUrl: downloadUrl,
      referrer: "https://dl.example.test/watch",
      fileSize: 1024,
      state: "in_progress",
      startTime: new Date().toISOString(),
    };
    chrome._downloads.set(item.id, { ...item, paused: false });

    await chrome._listeners["downloads.onCreated"](item);

    const post = chrome._calls.find(([name]) => name === "handoff");
    assert.deepEqual(post[2].cookies.map((cookie) => cookie.name), ["download-session"]);
  });
});

describe("paused automatic-download recovery", () => {
  const storageKey = (id) => `pausedBrowserDownload:${id}`;
  const download = (id) => ({
    id,
    url: `https://example.com/paused-${id}.iso`,
    finalUrl: `https://example.com/paused-${id}.iso`,
    fileSize: 200 * MiB,
    filename: `paused-${id}.iso`,
    state: "in_progress",
    startTime: new Date().toISOString(),
  });

  test("one paused download that cannot resume does not block later automatic interceptions", async () => {
    const stuckId = 916;
    const nextId = 917;
    const chrome = makeChrome({
      localSettings: {
        ...pairedLocal(),
        forwardCookies: false,
        [storageKey(stuckId)]: true,
      },
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
      downloads: new Map([[stuckId, { ...download(stuckId), paused: true }]]),
    });
    const originalResume = chrome.downloads.resume;
    chrome.downloads.resume = async (id) => {
      if (id === stuckId) throw new Error("browser refused to resume this download");
      return originalResume(id);
    };
    loadBackground(chrome);

    const originalFetch = globalThis.fetch;
    let handoffPosts = 0;
    globalThis.fetch = async (url, options = {}) => {
      if (options.method === "POST") {
        handoffPosts += 1;
        return { status: 202, ok: true, headers: { get: () => null } };
      }
      return originalFetch(url, options);
    };

    try {
      const item = download(nextId);
      chrome._downloads.set(nextId, { ...item, paused: false });
      await chrome._listeners["downloads.onCreated"](item);

      assert.equal(
        handoffPosts,
        1,
        "a single failed recovery does not disable interception of an unrelated download",
      );
      assert.equal(
        chrome._local[storageKey(stuckId)],
        true,
        "the unresolved pause marker remains for a later recovery attempt",
      );
      assert.ok(
        chrome._calls.some(([name, args]) =>
          name === "action.setTitle" &&
          typeof args.title === "string" &&
          /could not be resumed/i.test(args.title)
        ),
        "the worker surfaces a warning about the download it could not resume",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a successful handoff does not clear an active download-recovery warning", async () => {
    const id = 918;
    const chrome = makeChrome({
      localSettings: { ...pairedLocal(), forwardCookies: false },
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    const bg = loadBackground(chrome);
    await bg.pausedBrowserDownloadsReady;
    await bg.flagTab(
      undefined,
      "A browser download could not be resumed. Check the browser downloads list.",
      "download-recovery",
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options = {}) => {
      if (options.method === "POST") {
        return { status: 200, ok: true, headers: { get: () => null } };
      }
      return originalFetch(url, options);
    };

    try {
      const item = download(id);
      chrome._downloads.set(id, { ...item, paused: false });
      await chrome._listeners["downloads.onCreated"](item);

      assert.equal(
        chrome._session.get("globalWarningKind"),
        "download-recovery",
        "a different queued download cannot hide an unresolved recovery warning",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a recovered worker clears a stale download-recovery warning", async () => {
    const chrome = makeChrome({
      session: new Map([["globalWarningKind", "download-recovery"]]),
      localSettings: pairedLocal(),
    });
    const bg = loadBackground(chrome);

    await bg.pausedBrowserDownloadsReady;

    assert.equal(
      chrome._session.has("globalWarningKind"),
      false,
      "the recovery warning is cleared once no paused-download markers remain",
    );
  });

  test("persists a paused download while Grab is deciding and clears it after resume", async () => {
    const id = 911;
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    const bg = loadBackground(chrome);
    const item = download(id);
    const browserItem = { ...item, paused: false };
    chrome._downloads.set(id, browserItem);

    const originalFetch = globalThis.fetch;
    let postStarted;
    const postStartedPromise = new Promise((resolve) => { postStarted = resolve; });
    let finishPost;
    const postReply = new Promise((resolve) => { finishPost = resolve; });
    globalThis.fetch = async (url, options = {}) => {
      if (options.method === "POST") {
        postStarted();
        await postReply;
        return { status: 202, ok: true, headers: { get: () => null } };
      }
      return originalFetch(url, options);
    };

    try {
      const handoff = bg.interceptDownload(item);
      await postStartedPromise;

      assert.equal(chrome._local[storageKey(id)], true, "the pause marker is durable before the handoff wait");
      assert.equal(browserItem.paused, true, "the browser download is paused during the wait");

      finishPost();
      await handoff;

      assert.equal(browserItem.paused, false, "a non-queued handoff resumes the browser copy");
      assert.equal(chrome._local[storageKey(id)], undefined, "the marker is cleared after resume");
    } finally {
      finishPost();
      globalThis.fetch = originalFetch;
    }
  });


  test("finishes a previously accepted handoff instead of resuming its browser copy", async () => {
    const id = 915;
    const acceptedItem = { ...download(id), paused: true };
    const shared = {
      localSettings: {
        ...pairedLocal(),
        [storageKey(id)]: true,
      },
      session: new Map([[ `claimedDownload:${id}`, true ]]),
      downloads: new Map([[id, acceptedItem]]),
    };
    const chrome = makeChrome(shared);
    const bg = loadBackground(chrome);

    await bg.pausedBrowserDownloadsReady;

    assert.equal(
      chrome._calls.some(([name, downloadId]) => name === "resume" && downloadId === id),
      false,
      "an accepted handoff is not resumed as a second browser download",
    );
    assert.ok(chrome._calls.some(([name, downloadId]) => name === "cancel" && downloadId === id));
    assert.ok(chrome._calls.some(([name, downloadId]) => name === "removeFile" && downloadId === id));
    assert.equal(chrome._session.has(`claimedDownload:${id}`), false);
    assert.equal(chrome._local[storageKey(id)], undefined);
  });

  test("a new worker resumes a browser download left paused by the previous worker", async () => {
    const id = 912;
    const pausedItem = { ...download(id), paused: true };
    const shared = {
      localSettings: {
        ...pairedLocal(),
        [storageKey(id)]: true,
      },
      downloads: new Map([[id, pausedItem]]),
    };
    const chrome = makeChrome(shared);
    const bg = loadBackground(chrome);

    await bg.pausedBrowserDownloadsReady;

    assert.equal(pausedItem.paused, false, "the persisted download is resumed on worker startup");
    assert.equal(chrome._local[storageKey(id)], undefined, "the persisted marker is removed");
    assert.ok(
      chrome._calls.some(([name, downloadId]) => name === "resume" && downloadId === id),
      "the browser resume API is called for the persisted id",
    );
  });


  test("does not pause a new download when persisted pause markers cannot be read", async () => {
    const id = 914;
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    chrome.storage.local.get = async () => {
      throw new Error("local storage unavailable");
    };
    const bg = loadBackground(chrome);
    const item = download(id);
    const browserItem = { ...item, paused: false };
    chrome._downloads.set(id, browserItem);

    await bg.interceptDownload(item);

    assert.equal(browserItem.paused, false, "unknown recovery state leaves the browser transfer running");
    assert.equal(
      chrome._calls.some(([name, downloadId]) => name === "pause" && downloadId === id),
      false,
    );
    assert.equal(
      chrome._calls.some(([name]) => name === "handoff"),
      false,
      "the worker does not begin another takeover while recovery state is unknown",
    );
  });

  test("does not pause or hand off a download when its pause marker cannot be persisted", async () => {
    const id = 913;
    const chrome = makeChrome({
      localSettings: pairedLocal(),
      syncSettings: { interceptDownloads: true, minSizeMB: 0, skipTypes: "" },
    });
    chrome.storage.local.set = async () => {
      throw new Error("local storage unavailable");
    };
    const bg = loadBackground(chrome);
    const item = download(id);
    const browserItem = { ...item, paused: false };
    chrome._downloads.set(id, browserItem);

    await bg.interceptDownload(item);

    assert.equal(browserItem.paused, false, "the browser transfer is left running");
    assert.equal(
      chrome._calls.some(([name, downloadId]) => name === "pause" && downloadId === id),
      false,
      "a download is never paused without a persistent recovery marker",
    );
    assert.equal(
      chrome._calls.some(([name]) => name === "handoff"),
      false,
      "the URL is not sent to Grab when its recovery marker could not be saved",
    );
  });
});
