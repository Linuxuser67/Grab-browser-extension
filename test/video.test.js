// Tests for video detection (content.js + background.js helpers).
// Run with: node --test test/   (Node's built-in runner, no dependencies)
const { test, describe, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const nodeCrypto = require("node:crypto");
const { createFakeIndexedDB } = require("./fake-indexed-db");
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
const CONTENT_PATH = path.join(__dirname, "..", "content.js");

function createStatelessVideoHello(secret, clientNonce) {
  if (typeof clientNonce !== "string" || !/^[0-9a-f]{32}$/i.test(clientNonce)) {
    throw new Error("HLS inspection must send a fresh Hello client nonce");
  }
  const payload = String(Date.now()) + "." + clientNonce;
  const key = Buffer.from(secret, "hex");
  const challengeMac = nodeCrypto
    .createHmac("sha256", key)
    .update("grab-hello-challenge" + String.fromCharCode(0) + payload)
    .digest("hex");
  const challenge = payload + "." + challengeMac;
  const proof = nodeCrypto
    .createHmac("sha256", key)
    .update("grab-server" + String.fromCharCode(0) + challenge)
    .digest("hex");
  return { challenge, proof };
}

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

// Default fetch mock: manifests read as plain media playlists (not masters),
// so the pre-existing menu tests see unchanged behavior. Tests for master
// detection override this per-test.
globalThis.fetch = async () => ({
  ok: true,
  text: async () => "#EXTM3U\n#EXT-X-TARGETDURATION=6\n",
});

/// Chrome mock extended for video detection: webRequest,
/// tabs.onActivated/onRemoved/onUpdated/sendMessage, runtime.onMessage, action badges.
// (Deliberately no webNavigation: the manifest doesn't request it, so the
// mock must not provide it either — see the permission-mirror test below.)
function makeChrome({ session: chrome._session }) {
  shared = shared || {};
  const listeners = {};
  const session = shared.session || (shared.session = new Map());
  const downloads = shared.downloads || (shared.downloads = new Map());
  const syncSettings = shared.syncSettings || (shared.syncSettings = {});
  const localSettings = shared.localSettings || {};
  const indexedDB = shared.indexedDB || (shared.indexedDB = createFakeIndexedDB());
  if (typeof localSettings.pairingCode === "string" &&
      indexedDB.peek("grab-private", "secrets", "pairingCode") === undefined) {
    // Feature tests with a pre-paired fixture start at the post-migration
    // state; legacy migration is exercised separately in settings tests.
    indexedDB.seed("grab-private", "secrets", "pairingCode", localSettings.pairingCode);
    delete localSettings.pairingCode;
  }
  const alarms = new Map();
  const calls = [];

  const capture = (name) => ({
    addListener: (fn) => {
      if (name !== "menus.onClicked") {
        listeners[name] = fn;
        return;
      }
      const existing = listeners[name];
      const handlers = existing && existing._handlers
        ? existing._handlers
        : (existing ? [existing] : []);
      handlers.push(fn);
      const dispatch = (...args) =>
        Promise.all(handlers.map((handler) => handler(...args)));
      dispatch._handlers = handlers;
      listeners[name] = dispatch;
    },
  });

  const chrome = {
    _local: localSettings,
    _indexedDB: indexedDB,
    _listeners: listeners,
    _calls: calls,
    _alarms: alarms,
    _session: session,
    _downloads: downloads,
    downloads: {
      onCreated: capture("downloads.onCreated"),
      onChanged: capture("downloads.onChanged"),
      cancel: async (id) => calls.push(["cancel", id]),
      removeFile: async (id) => calls.push(["removeFile", id]),
      erase: async (q) => calls.push(["erase", q]),
      search: async (q) => {
        const item = downloads.get(q.id);
        return item ? [item] : [];
      },
    },
    permissions: {
      // A detection-enabled install has both optional permissions granted;
      // opt-out tests replace this mock wholesale.
      contains: async () => true,
      onAdded: capture("permissions.onAdded"),
      onRemoved: capture("permissions.onRemoved"),
    },
    tabs: {
      update: (a, b) => calls.push(["tabs.update", b !== undefined ? b : a, b !== undefined ? a : undefined]),
      create: async (props) => {
        calls.push(["tabs.create", props]);
        return { id: 987 };
      },
      remove: async (id) => calls.push(["tabs.remove", id]),
      query: (q, cb) => cb([]),
      get: async (id) => ({ id, url: "https://example.com/" }),
      sendMessage: async (id, msg) => {
        calls.push(["tabs.sendMessage", id, msg]);
        if (msg && msg.type === "grab-fetch-track-list") {
          // Simulated page-context fetch: the page fetch mock stands in
          // for the MAIN-world sniffer, the body returns over runtime
          // messaging like the real bridge forwarding.
          let text = null;
          try {
            const resp = await globalThis.fetch(msg.url, { credentials: "omit", redirect: "error" });
            if (resp && resp.ok !== false) text = await resp.text();
          } catch {}
          queueMicrotask(() => {
            const listener = listeners["runtime.onMessage"];
            if (listener) {
              listener(
                { type: "grab-track-list-result", requestId: msg.requestId, text },
                { id: chrome.runtime.id, tab: { id }, frameId: msg.frameId },
              );
            }
          });
        }
      },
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
      local: {
        get: async (defaults) => ({ ...defaults, ...localSettings }),
        set: async (values) => Object.assign(localSettings, values),
        remove: async (keys) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete localSettings[key];
        },
      },
      sync: {
        get: async (defaults) => ({ ...defaults, ...syncSettings }),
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
      onMessage: capture("runtime.onMessage"),
      onStartup: capture("runtime.onStartup"),
      openOptionsPage: async () => calls.push(["runtime.openOptionsPage"]),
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
  return chrome;
}

function loadBackground(chrome) {
  globalThis.chrome = chrome;
  // Mock Grab's HTTP handoff: accept every handoff, record the URL.
  // If the test already set a fetch mock (for playlist content), wrap it
  // so POSTs are handled as handoffs and other requests go to the test's mock.
  const testFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (opts && opts.method === "POST" && opts.body) {
      chrome._calls.push(["handoff", JSON.parse(opts.body).url]);
      return { status: 200, ok: true };
    }
    const pairingCode = chrome._indexedDB.peek("grab-private", "secrets", "pairingCode") ??
      chrome._local?.pairingCode;
    if (String(url).includes("/hello") && !pairingCode) {
      // Match Grab's real unpaired /hello response; all other requests stay
      // under the per-test fetch mock.
      return { status: 503, ok: false };
    }
    if (testFetch) return testFetch(url, opts);
    return { status: 404, ok: false, text: async () => "" };
  };
  const worker = { exports: {} };
  // Bind the mock to this worker. Pending async callbacks from earlier tests
  // must not start writing into whichever mock happens to be global later.
  new Function("module", "chrome", "indexedDB", BG_SOURCE)(
    worker,
    chrome,
    chrome._indexedDB,
  );
  if (!worker.exports._test || typeof worker.exports._test !== "object") {
    throw new Error("background test hooks were not exported");
  }
  worker.exports = worker.exports._test;
  return worker.exports;
}

/// Wrap a GET-only fetch mock to also handle handoff POSTs.
/// Use when a test overrides fetch for playlist content but also clicks menu items.
function withHandoff(chrome, getMock) {
  return async (url, opts) => {
    if (opts && opts.method === "POST" && opts.body) {
      chrome._calls.push(["handoff", JSON.parse(opts.body).url]);
      return { status: 200, ok: true };
    }
    return getMock(url, opts);
  };
}

function loadContent() {
  delete require.cache[require.resolve(CONTENT_PATH)];
  delete globalThis.chrome;
  delete globalThis.document;
  return require(CONTENT_PATH);
}


// Shipped-equivalent URL resolvers via the candidates API the menu uses.
async function videoUrls(bg, tabId) {
  return (await bg.resolvedVideoCandidates(tabId)).map((candidate) => candidate.url);
}

async function videoUrlsForFrame(bg, tabId, frameId) {
  return (await bg.resolvedVideoCandidates(tabId))
    .filter((candidate) => candidate.frameId === frameId)
    .map((candidate) => candidate.url);
}

describe("coalesced video-state persistence", () => {
  test("sniffed manifests beyond the per-frame burst are dropped", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 17;
    const originalNow = Date.now;
    Date.now = () => 1700000000000;
    try {
      for (let i = 0; i < 80; i++) {
        await L["webRequest.onResponseStarted"]({
          tabId,
          frameId: 0,
          url: `https://cdn.example.com/flood/${i}.m3u8`,
          statusCode: 200,
          timeStamp: 1000 + i,
          responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
        });
      }
    } finally {
      Date.now = originalNow;
    }
    await new Promise((r) => setTimeout(r, 10));
    const finds = bg._videoFinds.get(tabId);
    assert.equal(
      finds.sniffSequence,
      64,
      "only the sniff frame burst is recorded; the rest hit the rate limit",
    );
    assert.equal(finds.sniffedByFrame.get(0).length, 20, "the bounded ring keeps the latest burst");
  });

  test("300 distinct manifest observations produce one trailing storage write", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 731;
    const originalSet = chrome.storage.session.set;
    let videoSnapshotWrites = 0;
    chrome.storage.session.set = async (values) => {
      if (Object.keys(values).some((key) => key === `videoFinds:v2:${tabId}`)) {
        videoSnapshotWrites += 1;
      }
      return originalSet(values);
    };

    // Pace the fake clock so every observation passes the sniff rate
    // budget (30/s tab, 16/s frame) while still flooding persistence.
    const originalNow = Date.now;
    let fakeNow = originalNow();
    Date.now = () => (fakeNow += 100);
    try {
      const listener = chrome._listeners["webRequest.onResponseStarted"];
      const reports = Array.from({ length: 300 }, (_, index) => listener({
        tabId,
        frameId: 0,
        url: `https://cdn.example.com/live/manifest-${index}.m3u8`,
        timeStamp: fakeNow + index,
        responseHeaders: [{
          name: "content-type",
          value: "application/vnd.apple.mpegurl",
        }],
      }));
      await Promise.all(reports);
    } finally {
      Date.now = originalNow;
    }
    await bg._flushVideoFindsPersistence(tabId);

    assert.equal(videoSnapshotWrites, 1, "only the final per-tab snapshot is written");
    const saved = chrome._session.get(`videoFinds:v2:${tabId}`);
    assert.ok(saved);
    assert.ok(
      bg._videoFinds.get(tabId).sniffedByFrame.get(0).some((url) =>
        url.endsWith("/manifest-299.m3u8")),
      "the latest observation remains in the bounded in-memory state",
    );
  });

  test("tab removal cancels a pending snapshot before removing stored state", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 732;
    const listener = chrome._listeners["webRequest.onResponseStarted"];
    await listener({
      tabId,
      frameId: 0,
      url: "https://cdn.example.com/live/pending.m3u8",
      responseHeaders: [{
        name: "content-type",
        value: "application/vnd.apple.mpegurl",
      }],
    });

    chrome._listeners["tabs.onRemoved"](tabId);
    await new Promise((resolve) => setTimeout(resolve, bg.VIDEO_STATE_PERSIST_DEBOUNCE_MS + 50));
    assert.equal(chrome._session.has(`videoFinds:v2:${tabId}`), false);
  });
});

describe("manifest handoff hints", () => {
  test("page-originated manifest candidates are rate limited per tab and frame", () => {
    const bg = loadBackground(makeChrome());
    const tabId = 940;
    const start = 10_000;

    for (let index = 0; index < bg.MANIFEST_CANDIDATE_FRAME_BURST; index += 1) {
      assert.equal(bg.allowManifestBodyCandidate(tabId, 4, start), true);
    }
    assert.equal(bg.allowManifestBodyCandidate(tabId, 4, start), false);

    // A second frame has its own bucket but shares the tab-wide burst.
    for (let index = 0; index < bg.MANIFEST_CANDIDATE_FRAME_BURST; index += 1) {
      assert.equal(bg.allowManifestBodyCandidate(tabId, 5, start), true);
    }
    assert.equal(bg.allowManifestBodyCandidate(tabId, 5, start), false);
    assert.equal(bg.allowManifestBodyCandidate(tabId, 6, start), false);

    // At one second, the frame bucket refills three tokens and the tab bucket
    // refills six. The frame-local limit therefore remains the tighter bound.
    for (let index = 0; index < 3; index += 1) {
      assert.equal(bg.allowManifestBodyCandidate(tabId, 4, start + 1000), true);
    }
    assert.equal(bg.allowManifestBodyCandidate(tabId, 4, start + 1000), false);
  });

  test("manifest message bursts are rejected before adding unbounded candidates", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 941;
    const originalNow = Date.now;
    Date.now = () => 20_000;
    try {
      for (let index = 0; index < 20; index += 1) {
        await chrome._listeners["runtime.onMessage"](
          {
            type: "grab-manifest-body-detected",
            url: `https://cdn.example.com/api/stream-${index}.m3u8`,
            kind: "hls",
          },
          { tab: { id: tabId }, frameId: 3 },
        );
      }
    } finally {
      Date.now = originalNow;
    }

    const finds = bg._videoFinds.get(tabId);
    assert.ok(finds);
    assert.equal(
      finds.sniffedByFrame.get(3).length,
      bg.MANIFEST_CANDIDATE_FRAME_BURST,
      "only the initial frame burst is accepted",
    );
    await bg._flushVideoFindsPersistence(tabId);
  });

  test("HLS and DASH body signatures are retained as typed native hints", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 928;
    const hlsUrl = "https://cdn.example.com/api/stream?id=hls";
    const dashUrl = "https://cdn.example.com/api/stream?id=dash";

    await chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url: hlsUrl, kind: "hls" },
      { tab: { id: tabId }, frameId: 4 },
    );
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url: dashUrl, kind: "dash" },
      { tab: { id: tabId }, frameId: 4 },
    );

    const finds = bg._videoFinds.get(tabId);
    assert.equal(bg.manifestHintForHandoff(finds, hlsUrl, 4), "hls");
    assert.equal(bg.manifestHintForHandoff(finds, dashUrl, 4), "dash");
  });

  test("captured playlist text becomes a bounded HLS inspection", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 931;
    const masterUrl = "https://cdn.example.com/hls/alpha.m3u8";
    const master = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
      "gamma.m3u8",
    ].join("\n");
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url: masterUrl, kind: "hls", playlist: master },
      { tab: { id: tabId }, frameId: 2 },
    );
    assert.deepEqual(bg._capturedHlsInspection(tabId, masterUrl, 2), {
      is_master: true,
      child_keys: ["https://cdn.example.com/hls/gamma.m3u8"],
      max_variant_height: 1080,
    });

    const badUrl = "https://cdn.example.com/hls/bad.m3u8";
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url: badUrl, kind: "hls", playlist: "<html>nope</html>" },
      { tab: { id: tabId }, frameId: 2 },
    );
    assert.equal(bg._capturedHlsInspection(tabId, badUrl, 2), null, "non-#EXTM3U bodies are ignored");

    const dashUrl = "https://cdn.example.com/dash/manifest.mpd";
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url: dashUrl, kind: "dash", playlist: master },
      { tab: { id: tabId }, frameId: 2 },
    );
    assert.equal(bg._capturedHlsInspection(tabId, dashUrl, 2), null, "only HLS candidates carry HLS text");
  });

  test("a complete playlist at the capture cap keeps its trailing variant", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 932;
    const url = "https://cdn.example.com/hls/full.m3u8";
    const variant = "https://cdn.example.com/hls/variant.m3u8";
    const base = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
      variant,
    ].join("\n");
    const fillerLength = 16 * 1024 - base.length - 2;
    const text = base.replace(
      "#EXTM3U\n",
      "#EXTM3U\n#" + "x".repeat(fillerLength) + "\n",
    );
    assert.equal(text.length, 16 * 1024);
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url, kind: "hls", playlist: text },
      { tab: { id: tabId }, frameId: 2 },
    );
    const captured = bg._capturedHlsInspection(tabId, url, 2);
    assert.deepEqual(captured.child_keys, [variant]);
    assert.equal(captured.max_variant_height, 1080);
  });

  test("captured child keys stay inside their byte budget", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 933;
    const url = `https://cdn.example.com/${"p".repeat(1500)}/master.m3u8`;
    const lines = ["#EXTM3U"];
    for (let i = 0; i < 60; i += 1) {
      lines.push("#EXT-X-STREAM-INF:BANDWIDTH=100000");
      lines.push(`v${i}.m3u8`);
    }
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url, kind: "hls", playlist: lines.join("\n") },
      { tab: { id: tabId }, frameId: 2 },
    );
    const captured = bg._capturedHlsInspection(tabId, url, 2);
    assert.ok(captured.child_keys.length > 0);
    assert.ok(
      new TextEncoder().encode(captured.child_keys.join("")).byteLength <= 16 * 1024,
      "the retained child keys stay within the capture byte budget",
    );
  });

  test("a captured inspection outlives its TTL for the same URL but expires for a rotated one", async () => {
    const originalNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 934;
      const base = "https://cdn.example.com/hls/ttl.m3u8";
      const first = base + "?to" + "ken=a";
      const rotated = base + "?to" + "ken=b";
      await chrome._listeners["runtime.onMessage"](
        { type: "grab-manifest-body-detected", url: first, kind: "hls", playlist: "#EXTM3U\n#EXT-X-TARGETDURATION:6\n" },
        { tab: { id: tabId }, frameId: 2 },
      );
      assert.ok(bg._capturedHlsInspection(tabId, first, 2));
      now += 5 * 60 * 1000;
      assert.ok(
        bg._capturedHlsInspection(tabId, first, 2),
        "the same signed playlist URL keeps its captured inspection past the TTL",
      );
      assert.equal(
        bg._capturedHlsInspection(tabId, rotated, 2),
        null,
        "a rotated URL mapping to the same identity expires after the TTL",
      );
    } finally {
      Date.now = originalNow;
    }
  });

  test("a captured HLS inspection follows adaptive query promotion", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 935;
    const base = "https://cdn.example.com/hls/alpha.m3u8";
    const master = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
      "gamma.m3u8",
    ].join("\n");
    for (const variant of ["a", "b", "c", "d"]) {
      await chrome._listeners["runtime.onMessage"](
        {
          type: "grab-manifest-body-detected",
          url: `${base}?t=${variant}`,
          kind: "hls",
          ...(variant === "a" ? { playlist: master } : {}),
        },
        { tab: { id: tabId }, frameId: 0 },
      );
    }
    const finds = bg._videoFinds.get(tabId);
    assert.ok(
      [...(finds.rotatingQueryParamsByFrame.get(0).get(base)?.keys() || [])].includes("t"),
      "the query parameter was promoted to rotating",
    );
    assert.deepEqual(bg._capturedHlsInspection(tabId, base, 0), {
      is_master: true,
      child_keys: ["https://cdn.example.com/hls/gamma.m3u8"],
      max_variant_height: 1080,
    });
  });

  test("capture validation drops oversized text and evicts past the per-tab cap", async () => {
    const originalNow = Date.now;
    let now = 5_000_000;
    Date.now = () => now;
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 936;
      const base = "https://cdn.example.com/hls";
      const send = (url, playlist) => chrome._listeners["runtime.onMessage"](
        { type: "grab-manifest-body-detected", url, kind: "hls", playlist },
        { tab: { id: tabId }, frameId: 2 },
      );
      await send(`${base}/huge.m3u8`, "#EXTM3U\n" + "x".repeat(16 * 1024));
      assert.equal(
        bg._capturedHlsInspection(tabId, `${base}/huge.m3u8`, 2),
        null,
        "text past the 16 KB budget is rejected",
      );
      for (let i = 0; i < 33; i += 1) {
        now += 10_000;
        await send(`${base}/m${i}.m3u8`, "#EXTM3U\n#EXT-X-TARGETDURATION:6\n");
      }
      assert.equal(
        bg._capturedHlsInspection(tabId, `${base}/m0.m3u8`, 2),
        null,
        "the oldest capture is evicted past the 32-entry cap",
      );
      assert.ok(bg._capturedHlsInspection(tabId, `${base}/m32.m3u8`, 2));
    } finally {
      Date.now = originalNow;
    }
  });

  test("accepts only explicitly marked adaptive player source hints", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 927;
    const send = (url, source, kind = "hls") => chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url, kind, source },
      {
        tab: { id: tabId },
        frameId: 2,
        origin: "https://player.example",
        url: "https://player.example/watch",
      },
    );

    await send("https://cdn.example.com/api/untrusted", "arbitrary");
    assert.equal(bg._videoFinds.has(tabId), false, "unknown discovery sources are rejected");

    await send("https://cdn.example.com/api/configured-source", "page-config", "hls");
    assert.equal(bg._videoFinds.has(tabId), false, "page-config provenance requires an explicit manifest suffix");

    const hlsUrl = "https://cdn.example.com/api/player-source?session=opaque";
    await send(hlsUrl, "player-api", "hls");
    const pageConfigUrl = "https://cdn.example.com/master.m3u8?session=page-config";
    await send(pageConfigUrl, "page-config", "hls");
    const finds = bg._videoFinds.get(tabId);
    assert.ok(finds);
    assert.equal(bg.manifestHintForHandoff(finds, hlsUrl, 2), "hls");
    assert.equal(bg.manifestHintForHandoff(finds, pageConfigUrl, 2), undefined, "explicit HLS suffixes do not need a separate handoff hint");
  });

  test("rejects generic manifest hints for unsupported streaming formats", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 929;
    const url = "https://cdn.example.com/api/manifest?id=legacy";

    await chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url, kind: "auto" },
      { tab: { id: tabId }, frameId: 0 },
    );

    assert.equal(bg._videoFinds.has(tabId), false);
  });

  test("untrusted URLs, URL credentials and unsupported kinds are rejected", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 930;
    const send = (url, kind) => chrome._listeners["runtime.onMessage"](
      { type: "grab-manifest-body-detected", url, kind },
      { tab: { id: tabId }, frameId: 0 },
    );

    await send("file:///tmp/master.m3u8", "hls");
    await send("https://user:pass@cdn.example.com/opaque", "dash");
    await send("https://cdn.example.com/opaque", "progressive");
    assert.equal(bg._videoFinds.has(tabId), false);
  });
});

describe("classifyStream", () => {
  let bg;
  beforeEach(() => {
    bg = loadBackground(makeChrome());
  });

  test("opaque manifest protocol is identified from the response MIME", () => {
    assert.equal(
      bg.manifestProtocolHint("https://cdn.example.com/api/stream?id=1", "application/vnd.apple.mpegurl"),
      "hls",
    );
    assert.equal(
      bg.manifestProtocolHint("https://cdn.example.com/api/manifest?id=2", "application/dash+xml"),
      "dash",
    );
    assert.equal(
      bg.manifestProtocolHint("https://cdn.example.com/hls/master.m3u8", "application/dash+xml"),
      "hls",
      "a durable URL suffix takes precedence over a contradictory response MIME",
    );
    assert.equal(
      bg.manifestProtocolHint("https://cdn.example.com/api/stream?format=m3u8", "application/dash+xml"),
      "hls",
      "an explicit format query takes precedence over response MIME",
    );
    assert.equal(
      bg.manifestProtocolHint("https://cdn.example.com/api/stream?type=mpd", "application/vnd.apple.mpegurl"),
      "dash",
      "an explicit DASH query takes precedence over response MIME",
    );
    assert.equal(
      bg.manifestProtocolHint("https://cdn.example.com/hls/manifest.txt", "text/plain"),
      "hls",
    );
    assert.equal(
      bg.manifestProtocolHint("https://cdn.example.com/notes.txt", "text/plain"),
      null,
      "ordinary text remains unclassified",
    );
    assert.equal(
      bg.manifestProtocolHint("https://cdn.example.com/api/stream?id=3", "application/octet-stream"),
      null,
    );
  });

  test("typed HLS and DASH kinds survive network observation, persistence and handoff selection", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const current = loadBackground(chrome);
    const tabId = 431;
    const hls = "https://cdn.example.com/hls/api?id=1";
    const dash = "https://cdn.example.com/dash/api?id=2";
    const observe = chrome._listeners["webRequest.onResponseStarted"];

    await observe({
      tabId, frameId: 0, url: hls, statusCode: 200, timeStamp: 1000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await observe({
      tabId, frameId: 0, url: dash, statusCode: 200, timeStamp: 1100,
      responseHeaders: [{ name: "content-type", value: "application/dash+xml" }],
    });

    const findings = current._videoFinds.get(tabId);
    const hlsKey = current.videoUrlIdentityKey(hls, findings, 0);
    const dashKey = current.videoUrlIdentityKey(dash, findings, 0);
    assert.equal(findings.kindsByFrame.get(0).get(hlsKey), "hls");
    assert.equal(findings.kindsByFrame.get(0).get(dashKey), "dash");
    assert.equal(current.manifestHintForHandoff(findings, hls, 0), "hls");
    assert.equal(current.manifestHintForHandoff(findings, dash, 0), "dash");
    const untypedLegacy = "https://cdn.example.com/legacy/opaque?id=3";
    const untypedLegacyFindings = {
      kindsByFrame: new Map([[0, new Map([[current.videoUrlIdentityKey(untypedLegacy), "manifest"]])]]),
    };
    assert.equal(current.manifestHintForHandoff(untypedLegacyFindings, untypedLegacy, 0), undefined);
    assert.deepEqual(
      await current.menuVideoCandidatesForFrame(findings, 0),
      [hls, dash],
      "opaque HLS and DASH resources remain separate menu candidates",
    );

    await current._persistVideoFinds(tabId);
    const restartedChrome = makeChrome({ session: chrome._session });
    restartedChrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const restarted = loadBackground(restartedChrome);
    await restarted._restoreVideoFinds(tabId);
    const restored = restarted._videoFinds.get(tabId);
    assert.ok(restored);
    assert.equal(
      restored.kindsByFrame.get(0).get(restarted.videoUrlIdentityKey(hls, restored, 0)),
      "hls",
    );
    assert.equal(
      restored.kindsByFrame.get(0).get(restarted.videoUrlIdentityKey(dash, restored, 0)),
      "dash",
    );
    assert.equal(restarted.manifestHintForHandoff(restored, dash, 0), "dash");
  });

  test("storyboard thumbnail tracks are not captions", () => {
    // Players load preview/storyboard WebVTT (sprite image cues) alongside
    // real dialogue captions; classifying it as a caption hands Grab a
    // track whose cues are raw image URLs.
    assert.equal(bg.classifyStream("https://cdn.example.com/thumbs.vtt", ""), null);
    assert.equal(bg.classifyStream("https://cdn.example.com/storyboard.vtt", ""), null);
    assert.equal(bg.classifyStream("https://cdn.example.com/sprite-en.vtt", ""), null);
    assert.equal(
      bg.classifyStream("https://cdn.example.com/thumbs", "text/vtt"),
      null,
    );
    assert.equal(bg.classifyStream("https://cdn.example.com/en.vtt", ""), "caption");
    assert.equal(bg.classifyStream("https://cdn.example.com/thumbelina.en.vtt", ""), "caption");
    // Only the filename segment counts: a dialogue track under a
    // thumbnail-named directory is still a caption.
    assert.equal(
      bg.classifyStream("https://cdn.example.com/assets/thumbs/en.vtt", ""),
      "caption",
    );
  });

  test("an extension in the query string is not a media file", () => {
    assert.equal(bg.classifyStream("https://example.com/page?file=a.mp4", ""), null);
    assert.equal(bg.classifyStream("https://example.com/watch?u=x.m3u8#t", ""), null);
    assert.equal(bg.classifyStream("https://cdn.example.com/v/clip.mp4?token=1", ""), "media");
    assert.equal(bg.classifyStream("https://cdn.example.com/s/a.m3u8?sig=2#x", ""), "manifest");
  });

  test("a click without a real tab falls back to the active tab", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    bg._setWakeTimeout(0);
    const originalFetch = globalThis.fetch;
    try {
      // Grab down: handoff fails, falls back to tab navigation.
      globalThis.fetch = async () => {
        throw new Error("connection refused");
      };
      const L = chrome._listeners;
      await L["tabs.onActivated"]({ tabId: 5 });
      L["webRequest.onResponseStarted"]({ tabId: 5, url: "https://a.example.com/a.mp4", responseHeaders: [] });
      // Direct-media sniffing remains associated with an observed video; the
      // independent network-only path is reserved for HLS/DASH manifests.
      L["runtime.onMessage"](
        { type: "grab-videos-detected", videos: [{ src: "https://a.example.com/v.mp4", blob: false }] },
        { tab: { id: 5 } }
      );
      await new Promise((r) => setTimeout(r, 30));
      await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: -1 });
      const call = chrome._calls.find(([n]) => n === "tabs.update");
      assert.ok(call, "navigated");
      assert.equal(call[2], undefined, "no tab id passed for TAB_ID_NONE");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a no-tab click does not send a stale snapshot the tab no longer detects", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => {
        throw new Error("connection refused");
      };
      const L = chrome._listeners;
      // Fresh worker: active tab set, menu snapshot only in session
      // storage, and no finds recorded for the tab (stale snapshot).
      bg._setVideoMenuContext(5);
      chrome._session.set("menuTabId", 5);
      chrome._session.set("menuUrls", ["https://a.example.com/v.mp4"]);
      chrome._session.set("menuFrames", [0]);
      await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: -1 });
      assert.equal(
        chrome._calls.some(([n]) => n === "tabs.update"),
        false,
        "stale snapshot URL is not sent or navigated to",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("turning detection off while a menu click is in flight cancels the send", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => {
        throw new Error("connection refused");
      };
      const L = chrome._listeners;
      bg._setVideoMenuContext(5);
      chrome._session.set("menuTabId", 5);
      chrome._session.set("menuUrls", ["https://a.example.com/v.mp4"]);
      chrome._session.set("menuFrames", [0]);
      const clicked = L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: -1 });
      await L["storage.onChanged"]({ detectVideos: { newValue: false } }, "sync");
      await clicked;
      assert.equal(
        chrome._calls.some(([n]) => n === "tabs.update"),
        false,
        "an opt-out during the click's awaits stops the send",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("the top frame's title follows the page; a subframe only fills a gap", async () => {
    const chrome = makeChrome();
    const bg2 = loadBackground(chrome);
    const L = chrome._listeners;
    await L["tabs.onActivated"]({ tabId: 5 });
    const report = (frameId, title) =>
      L["runtime.onMessage"](
        { type: "grab-videos-detected", videos: [{ src: "https://a.example.com/v.mp4", blob: false }], title },
        { tab: { id: 5 }, frameId }
      );
    await report(3, "From iframe");
    assert.equal(bg2._videoFinds.get(5).title, "From iframe", "gap filled by a subframe");
    await report(0, "First page title");
    assert.equal(bg2._videoFinds.get(5).title, "First page title", "top frame wins");
    await report(3, "Another iframe");
    assert.equal(bg2._videoFinds.get(5).title, "First page title", "subframe does not override");
    await report(0, "Next video after SPA navigation");
    assert.equal(bg2._videoFinds.get(5).title, "Next video after SPA navigation");
  });

  test("links carrying credentials are not handed off", () => {
    assert.equal(bg.toGrabUrl("https://u:p@example.com/f.zip"), null);
    assert.equal(bg.toGrabUrl("https://u@example.com/f.zip"), null);
    // An @ later in the path or query is not userinfo.
    assert.equal(bg.toGrabUrl("https://example.com/a@b?x=y@z"), "grab://https/example.com/a@b?x=y@z");
  });

  test("manifest extensions classify without a content type", () => {
    assert.equal(bg.classifyStream("https://cdn.example.com/s/manifest.m3u8", ""), "manifest");
    assert.equal(bg.classifyStream("https://cdn.example.com/s/manifest.m3u", ""), "manifest");
    assert.equal(bg.classifyStream("https://cdn.example.com/s/manifest.mpd", ""), "manifest");
  });

  test("manifest content types classify without an extension", () => {
    for (const contentType of [
      "application/vnd.apple.mpegurl",
      "application/x-mpegurl",
      "application/mpegurl",
    ]) {
      assert.equal(
        bg.classifyStream("https://cdn.example.com/s/playlist", contentType),
        "manifest",
        contentType,
      );
    }
    assert.equal(
      bg.classifyStream("https://cdn.example.com/s/playlist", "application/dash+xml"),
      "manifest"
    );
  });

  test("manifest MIME aliases and explicit format hints on generic responses classify as manifests", () => {
    for (const contentType of [
      "video/mpegurl",
      "video/x-mpegurl",
      "video/vnd.mpeg.dash.mpd",
    ]) {
      assert.equal(
        bg.classifyStream("https://cdn.example.com/s/opaque", contentType),
        "manifest",
        contentType,
      );
    }
    assert.equal(
      bg.classifyStream("https://cdn.example.com/get?format=m3u8", "application/octet-stream"),
      "manifest",
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/get?FORMAT=M3U8", "application/octet-stream"),
      "manifest",
      "format query keys and values are matched case-insensitively",
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/get?format=mpd", "text/plain"),
      "manifest",
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/get?type=hls", "text/html"),
      null,
      "a format hint must not override a non-generic MIME type",
    );
  });

  test("query format hints do not override known non-manifest resource paths", () => {
    assert.equal(
      bg.classifyStream("https://cdn.example.com/video/clip.mp4?format=m3u8", "application/octet-stream"),
      "media",
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/video/segment.ts?format=m3u8", "application/octet-stream"),
      null,
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/video/poster.jpg?format=m3u8", "application/octet-stream"),
      null,
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/video/captions.vtt?format=m3u8", "application/octet-stream"),
      "caption",
    );
    for (const path of ["poster.svg", "player.js", "segment.m2ts", "captions.ttml"]) {
      assert.notEqual(
        bg.classifyStream("https://cdn.example.com/video/" + path + "?format=m3u8", "application/octet-stream"),
        "manifest",
        path,
      );
    }
  });

  test("rejects weak type hints and JSON configuration URLs as manifests", () => {
    for (const value of ["dash", "hls", "mpd", "m3u8"]) {
      assert.equal(
        bg.classifyStream("https://cdn.example.com/collect?type=" + value, "text/plain"),
        null,
        "type=" + value + " is not enough evidence of a manifest",
      );
    }
    assert.equal(
      bg.classifyStream("https://cdn.example.com/api/config.json?format=hls", "application/octet-stream"),
      null,
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/api/config.json?format=m3u8", "application/octet-stream"),
      null,
    );
  });

  test("does not reject a chunklist playlist name as a media segment", () => {
    assert.equal(
      bg.classifyStream("https://cdn.example.com/hls/chunklist?format=m3u8", "application/octet-stream"),
      "manifest",
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/hls/chunk?format=m3u8", "application/octet-stream"),
      null,
    );
  });

  test("audio-typed HLS responses and non-video thumbnails are ignored", () => {
    // Caption .vtt responses are now classified separately (see caption tests).
    assert.equal(
      bg.classifyStream("https://cdn.example.com/audio/playlist.m3u8", "audio/x-mpegurl"),
      null,
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/audio/playlist", "audio/mpegurl"),
      null,
    );
    for (const mime of ["audio/x-mpegurl", "audio/mpegurl"]) {
      assert.equal(
        bg.classifyStream("https://cdn.example.com/hls/playlist.m3u8", mime),
        "manifest",
        mime,
      );
      assert.equal(
        bg.classifyStream("https://cdn.example.com/hls/playlist", mime),
        "manifest",
        mime,
      );
    }
    assert.equal(
      bg.classifyStream("https://cdn.example.com/audio-only/master.m3u8", "application/vnd.apple.mpegurl"),
      null,
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/hls/audio-track-1.m3u8", "application/vnd.apple.mpegurl"),
      null,
    );
    for (const url of [
      "https://cdn.example.com/thumbnails/storyboard.jpg",
      "https://cdn.example.com/thumbnails/poster.webp",
    ]) assert.equal(bg.classifyStream(url, ""), null, url);
  });

  test("direct video extensions classify as media", () => {
    for (const ext of ["mp4", "m4v", "webm", "ogv", "mov", "mkv"]) {
      assert.equal(bg.classifyStream(`https://cdn.example.com/v/clip.${ext}`, ""), "media", ext);
    }
  });

  test("MP4 URLs with an audio content type are not classified as video", () => {
    assert.equal(
      bg.classifyStream("https://cdn.example.com/video-42/audio.mp4", "audio/mp4"),
      null
    );
  });

  test("extension matching is case-insensitive and ignores query strings", () => {
    assert.equal(bg.classifyStream("https://cdn.example.com/v/CLIP.MP4?token=abc", ""), "media");
  });

  test("segments, audio, images and junk classify as null", () => {
    assert.equal(bg.classifyStream("https://cdn.example.com/s/seg1.ts", "video/mp2t"), null);
    assert.equal(bg.classifyStream("https://cdn.example.com/s/seg1.m4s", "video/mp4"), null);
    assert.equal(bg.classifyStream("https://cdn.example.com/a/song.mp3", "audio/mpeg"), null);
    assert.equal(bg.classifyStream("https://cdn.example.com/i/pic.png", "image/png"), null);
    assert.equal(bg.classifyStream("https://cdn.example.com/page", "text/html"), null);
  });

  test("a generic audio directory does not hide an HLS manifest", () => {
    assert.equal(
      bg.classifyStream(
        "https://cdn.example.com/audio/master.m3u8",
        "application/vnd.apple.mpegurl",
      ),
      "manifest",
    );
  });

  test("extensionless video content types need a complete large-object response", () => {
    const url = "https://cdn.example.com/play?id=42";
    const headers = [
      { name: "content-type", value: "video/mp4" },
      { name: "content-length", value: String(2 * 1024 * 1024) },
    ];
    const complete = { url, statusCode: 200, responseHeaders: headers };
    assert.equal(bg.classifyStream(url, "video/mp4"), null, "MIME alone is not enough");
    assert.equal(bg.classifyStream(url, "video/mp4", complete), "media");
    assert.equal(bg.wholeVideoMediaSize(complete), 2 * 1024 * 1024);

    assert.equal(
      bg.classifyStream(url, "video/mp4", { ...complete, statusCode: 206 }),
      null,
      "partial responses are not whole files",
    );
    assert.equal(
      bg.classifyStream(url, "video/mp4", {
        ...complete,
        responseHeaders: [...headers, { name: "content-range", value: "bytes 0-999/2097152" }],
      }),
      null,
      "Content-Range responses are not whole files",
    );
    assert.equal(
      bg.classifyStream(url, "video/mp4", {
        ...complete,
        responseHeaders: [headers[0], { name: "content-length", value: "65536" }],
      }),
      null,
      "small media responses remain below the existing 1 MiB threshold",
    );
    assert.equal(
      bg.classifyStream("https://cdn.example.com/s/segment", "video/mp4", {
        ...complete,
        url: "https://cdn.example.com/s/segment",
      }),
      null,
      "generic segment endpoint names are excluded",
    );

    for (const basename of ["init123", "part-17"]) {
      const segmentUrl = `https://cdn.example.com/s/${basename}`;
      assert.equal(
        bg.classifyStream(segmentUrl, "video/mp4", { ...complete, url: segmentUrl }),
        null,
        `${basename} is a segment resource, not a complete video`,
      );
    }
  });

  test("garbage URLs classify as null", () => {
    assert.equal(bg.classifyStream("not a url", ""), null);
    assert.equal(bg.classifyStream("", ""), null);
  });
});

describe("mergeVideoFinds", () => {
  let bg;
  beforeEach(() => {
    bg = loadBackground(makeChrome());
  });

  test("direct sources come first, then sniffed manifests, deduped", () => {
    const merged = bg.mergeVideoFinds(
      [{ src: "https://a.example/1.mp4", blob: false }],
      ["https://a.example/1.mp4", "https://a.example/s.m3u8"]
    );
    assert.deepEqual(merged, ["https://a.example/1.mp4", "https://a.example/s.m3u8"]);
  });

  test("blob-only videos fall back to the sniffed manifests", () => {
    const merged = bg.mergeVideoFinds(
      [{ src: null, blob: true }],
      ["https://a.example/s.m3u8"]
    );
    assert.deepEqual(merged, ["https://a.example/s.m3u8"]);
  });

  test("opaque HLS and DASH manifests with different stream IDs remain separate", () => {
    const hls = "https://cdn.example.com/playback/master?id=one";
    const dash = "https://cdn.example.com/playback/manifest?id=two";
    const kinds = new Map([
      [bg.videoUrlIdentityKey(hls), "hls"],
      [bg.videoUrlIdentityKey(dash), "dash"],
    ]);
    assert.deepEqual(bg.mergeVideoFinds([], [hls, dash], kinds), [hls, dash]);
  });

  test("a direct rendition with an extra query parameter joins one unique manifest family", () => {
    const direct = "https://cdn.example.com/clip-abc/DASH_720.mp4?source=fallback";
    const dash = "https://cdn.example.com/clip-abc/DASHPlaylist.mpd";
    const hls = "https://cdn.example.com/clip-abc/HLSPlaylist.m3u8";
    assert.deepEqual(
      bg.mergeVideoFinds(
        [{ src: direct, blob: false }],
        [
          "https://cdn.example.com/clip-abc/DASH_360.mp4",
          dash,
          hls,
        ],
      ),
      [hls],
      "a harmless URL query must not prevent the direct rendition from joining the only stream family",
    );
  });

  test("a direct rendition with a different stream ID does not join a multi-family folder", () => {
    const direct = "https://cdn.example.com/playback/720p.mp4?id=three";
    const hls = "https://cdn.example.com/playback/master?id=one";
    const dash = "https://cdn.example.com/playback/manifest?id=two";
    const kinds = new Map([
      [bg.videoUrlIdentityKey(hls), "hls"],
      [bg.videoUrlIdentityKey(dash), "dash"],
    ]);
    assert.deepEqual(
      bg.mergeVideoFinds([{ src: direct, blob: false }], [hls, dash], kinds),
      [direct, hls, dash],
      "unknown IDs must remain separate when the directory contains multiple stream families",
    );
  });

  test("opaque HLS and DASH manifests with the same stream ID remain one family", () => {
    const hls = "https://cdn.example.com/playback/master?id=one";
    const dash = "https://cdn.example.com/playback/manifest?id=one";
    const kinds = new Map([
      [bg.videoUrlIdentityKey(hls), "hls"],
      [bg.videoUrlIdentityKey(dash), "dash"],
    ]);
    assert.deepEqual(bg.mergeVideoFinds([], [dash, hls], kinds), [hls]);
  });

  test("HLS, DASH, and direct renditions produce one entry for a stream", () => {
    const merged = bg.mergeVideoFinds(
      [{ src: "https://cdn.example.com/clip-abc/DASH_720.mp4?source=fallback", blob: false }],
      [
        "https://cdn.example.com/clip-abc/DASH_360.mp4",
        "https://cdn.example.com/clip-abc/DASHPlaylist.mpd",
        "https://cdn.example.com/clip-abc/HLSPlaylist.m3u8",
      ]
    );
    assert.deepEqual(merged, ["https://cdn.example.com/clip-abc/HLSPlaylist.m3u8"]);
  });

  test("separate stream directories remain separate entries", () => {
    const merged = bg.mergeVideoFinds([], [
      "https://cdn.example.com/clip-a/DASHPlaylist.mpd",
      "https://cdn.example.com/clip-b/HLSPlaylist.m3u8",
      "https://cdn.example.com/clip-a/DASH_1080.mp4",
      "https://cdn.example.com/clip-b/DASH_720.mp4",
    ]);
    assert.deepEqual(merged, [
      "https://cdn.example.com/clip-a/DASHPlaylist.mpd",
      "https://cdn.example.com/clip-b/HLSPlaylist.m3u8",
    ]);
  });

  test("sibling HLS, DASH, and direct renditions collapse by stream folder", () => {
    const merged = bg.mergeVideoFinds(
      [{ src: "https://cdn.example.com/video-42/720p.mp4", blob: false }],
      [
        "https://cdn.example.com/video-42/manifest.mpd",
        "https://cdn.example.com/video-42/master.m3u8",
        "https://cdn.example.com/video-42/480p.mp4",
        "https://cdn.example.com/video-43/master.m3u8",
      ]
    );
    assert.deepEqual(merged, [
      "https://cdn.example.com/video-42/master.m3u8",
      "https://cdn.example.com/video-43/master.m3u8",
    ]);
  });

  test("distinct same-protocol manifests in one directory stay separate entries", () => {
    const merged = bg.mergeVideoFinds([], [
      "https://cdn.example.com/v/a/master.m3u8",
      "https://cdn.example.com/v/a/index.m3u8",
    ]);
    assert.deepEqual(merged, [
      "https://cdn.example.com/v/a/master.m3u8",
      "https://cdn.example.com/v/a/index.m3u8",
    ]);
  });

  test("non-auth query parameters distinguish manifests", () => {
    const merged = bg.mergeVideoFinds([], [
      "https://site.example/hls/playlist.m3u8?id=alpha",
      "https://site.example/hls/playlist.m3u8?id=beta",
    ]);
    assert.deepEqual(merged, [
      "https://site.example/hls/playlist.m3u8?id=alpha",
      "https://site.example/hls/playlist.m3u8?id=beta",
    ]);
  });

  test("preserves e and ts stream identifiers before adaptive rotation is observed", () => {
    const merged = bg.mergeVideoFinds([], [
      "https://site.example/hls/playlist.m3u8?e=episode-one",
      "https://site.example/hls/playlist.m3u8?e=episode-two",
      "https://site.example/hls/playlist.m3u8?ts=100",
      "https://site.example/hls/playlist.m3u8?ts=200",
    ]);
    assert.equal(merged.length, 4);
  });

  test("rotating auth query parameters still collapse manifests", () => {
    const merged = bg.mergeVideoFinds([], [
      "https://site.example/hls/playlist.m3u8?id=alpha&token=old",
      "https://site.example/hls/playlist.m3u8?id=alpha&token=new",
    ]);
    assert.equal(merged.length, 1);
  });

  test("a directory with two families does not absorb a direct rendition", () => {
    const merged = bg.mergeVideoFinds(
      [{ src: "https://cdn.example.com/v/a/720p.mp4", blob: false }],
      [
        "https://cdn.example.com/v/a/master.m3u8",
        "https://cdn.example.com/v/a/index.m3u8",
      ]
    );
    assert.deepEqual(merged, [
      "https://cdn.example.com/v/a/720p.mp4",
      "https://cdn.example.com/v/a/master.m3u8",
      "https://cdn.example.com/v/a/index.m3u8",
    ]);
  });

  test("extensionless manifests group sibling renditions and keep manifest menu treatment", () => {
    const kinds = new Map([
      ["https://cdn.example.com/live/playlist", "manifest"],
    ]);
    const merged = bg.mergeVideoFinds(
      [],
      [
        "https://cdn.example.com/live/720p.mp4",
        "https://cdn.example.com/live/playlist",
      ],
      kinds
    );
    assert.deepEqual(merged, ["https://cdn.example.com/live/playlist"]);
    assert.equal(bg.buildVideoEntry(merged[0], { kind: "manifest" }).rows.length, 1);
  });

  test("empty finds merge to empty", () => {
    assert.deepEqual(bg.mergeVideoFinds([], []), []);
    assert.deepEqual(bg.mergeVideoFinds(null, null), []);
  });
});

describe("per-video menu candidates", () => {
  let bg;
  let chrome;

  beforeEach(() => {
    chrome = makeChrome();
    bg = loadBackground(chrome);
  });

  const pathKey = (url) => bg.videoUrlIdentityKey(url);

  const makeFinds = (videos, manifests = [], times = new Map(), media = []) => ({
    frames: new Map([[0, videos]]),
    sniffedByFrame: new Map([[0, manifests]]),
    mediaByFrame: new Map([[0, media]]),
    kindsByFrame: new Map([[0, new Map()]]),
    sniffTimesByFrame: new Map([[0, times]]),
    sniffFirstSeenByFrame: new Map([[0, new Map(times)]]),
    retiredFrames: new Map(),
  });

  test("source-less synthetic player flags do not resolve manifests", async () => {
    const manifest = "https://cdn.example.com/player/master.m3u8";
    const findings = makeFinds([
      { src: null, blob: false, mediaStream: true, elementId: 901, loadStartedAt: 2000 },
      { src: null, blob: false, mediaSource: true, elementId: 902, loadStartedAt: 2000 },
      { src: null, blob: false, webCodecsCanvas: true, elementId: 903, loadStartedAt: 2000 },
    ], [manifest], new Map([[pathKey(manifest), 1900]]));

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), []);
  });

  test("a direct video uses its DOM source and ignores sniffed MP4s and unrelated manifests", async () => {
    const direct = "https://cdn.example.com/watch/main.mp4";
    const findings = makeFinds(
      [{ src: direct, blob: false, elementId: 1, loadStartedAt: 1000 }],
      ["https://ads.example.com/pre-roll/master.m3u8"],
      new Map([[pathKey("https://ads.example.com/pre-roll/master.m3u8"), 900]]),
      [
        "https://cdn.example.com/watch/segment-001.mp4",
        "https://ads.example.com/pre-roll/ad.mp4",
      ],
    );

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [direct]);
  });

  test("direct sources with distinct resource IDs remain separate", async () => {
    const first = "https://cdn.example.com/get_video.php?id=1";
    const second = "https://cdn.example.com/get_video.php?id=2";
    const findings = makeFinds([
      { src: first, blob: false, elementId: 1, loadStartedAt: 1000 },
      { src: second, blob: false, elementId: 2, loadStartedAt: 2000 },
    ]);
    bg._videoFinds.set(190, findings);

    assert.deepEqual(await videoUrls(bg, 190), [first, second]);
  });

  test("direct menu heights reject values outside the supported range", () => {
    const bg = loadBackground(makeChrome());
    const url = "https://cdn.example.com/video.mp4";
    assert.equal(bg.directMenuRow(url, 720.9).quality, "720p");
    assert.equal(bg.directMenuRow(url, 8640).quality, "8640p");
    assert.equal(bg.directMenuRow(url, 8640.1).quality, "");
    assert.equal(bg.directMenuRow(url, 1e21).quality, "");
    assert.equal(bg.directMenuRow(url, 0.5).quality, "");
    assert.equal(bg.directMenuRow(url, Infinity).quality, "");
  });

  test("direct-source dedupe preserves the exact order of non-auth query parameters", async () => {
    const first = "https://cdn.example.com/get_video.php?id=1&format=mp4";
    const second = "https://cdn.example.com/get_video.php?format=mp4&id=1";
    const findings = makeFinds([
      { src: first, blob: false, elementId: 1, loadStartedAt: 1000 },
      { src: second, blob: false, elementId: 2, loadStartedAt: 2000 },
    ]);
    bg._videoFinds.set(193, findings);

    assert.deepEqual(await videoUrls(bg, 193), [first, second]);
  });

  test("direct-source dedupe still ignores rotating auth-token values", async () => {
    const oldUrl = "https://cdn.example.com/get_video.php?token=old";
    const newUrl = "https://cdn.example.com/get_video.php?token=new";
    const findings = makeFinds([
      { src: oldUrl, blob: false, elementId: 1, loadStartedAt: 1000 },
      { src: newUrl, blob: false, elementId: 2, loadStartedAt: 2000 },
    ]);
    bg._videoFinds.set(191, findings);

    assert.deepEqual(await videoUrls(bg, 191), [newUrl]);
  });

  test("a manifest under /audio/ is recorded and remains a menu candidate", async () => {
    const tabId = 192;
    const manifest = "https://cdn.example.com/audio/master.m3u8";
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: manifest,
      timeStamp: Date.now(),
      responseHeaders: [
        { name: "content-type", value: "application/vnd.apple.mpegurl" },
      ],
    });

    const findings = bg._videoFinds.get(tabId);
    assert.ok(findings);
    assert.deepEqual(findings.sniffedByFrame.get(0), [manifest]);
    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [manifest]);
  });

  test("a blob video chooses its HLS master and ignores sniffed media files", async () => {
    const master = "http://192.168.1.20/hls/master.m3u8";
    const child = "http://192.168.1.20/hls/variant.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.10/watch" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => ({
      ok: true,
      text: async () => String(url) === master
        ? "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nvariant.m3u8\n"
        : "#EXTM3U\n#EXT-X-TARGETDURATION=6\n",
    });
    try {
      const findings = makeFinds(
        [{
          src: null, blob: true, blobUrl: "blob:https://example.com/player",
          elementId: 1, loadStartedAt: 1000,
        }],
        [master, child],
        new Map([[pathKey(master), 900], [pathKey(child), 950]]),
        ["http://192.168.1.20/hls/chunk-001.mp4"],
      );

      assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0, 5), [master]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("HLS outranks DASH for the same element even when the manifests use different folders", async () => {
    const hls = "http://192.168.1.20/hls/master.m3u8";
    const dash = "http://192.168.1.20/dash/manifest.mpd";
    chrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.10/watch" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => "#EXTM3U\\n#EXT-X-TARGETDURATION=6\\n",
    });
    try {
      const findings = makeFinds(
        [{
          src: null, blob: true, blobUrl: "blob:https://example.com/player",
          elementId: 1, loadStartedAt: 1000,
        }],
        [dash, hls],
        new Map([[pathKey(hls), 900], [pathKey(dash), 920]]),
      );

      assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0, 5), [hls]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a blob video ignores obvious advertisement and preview manifests", async () => {
    const main = "https://cdn.example.com/hls/master.m3u8";
    const ad = "https://ads.example.com/pre-roll/master.m3u8";
    const preview = "https://cdn.example.com/previews/teaser.m3u8";
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://example.com/main",
        elementId: 1, loadStartedAt: 2000,
      }],
      [ad, preview, main],
      new Map([
        [pathKey(ad), 1900],
        [pathKey(preview), 1920],
        [pathKey(main), 1950],
      ]),
    );
    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [main]);
  });

  test("equal-rank manifests observed at the same time stay ambiguous", async () => {
    const first = "https://cdn.example.com/first/master.m3u8";
    const second = "https://cdn.example.com/second/master.m3u8";
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://example.com/player",
        elementId: 1, loadStartedAt: 2000,
      }],
      [first, second],
      new Map([[pathKey(first), 1900], [pathKey(second), 1900]]),
    );
    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), []);
  });

  test("equal-rank manifests without usable observation timing preserve first-seen order", async () => {
    const first = "https://cdn.example.com/first/master.m3u8";
    const second = "https://cdn.example.com/second/master.m3u8";
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://example.com/player",
        elementId: 1, loadStartedAt: 2000,
      }],
      [first, second],
      new Map(),
    );
    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [first]);
  });

  test("a blob video prefers the manifest observed closest before its load start", async () => {
    const older = "https://cdn.example.com/prefetched/master.m3u8";
    const current = "https://cdn.example.com/current/master.m3u8";
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://example.com/player",
        elementId: 1, loadStartedAt: 2000,
      }],
      [older, current],
      new Map([[pathKey(older), 1000], [pathKey(current), 1980]]),
    );
    assert.deepEqual(
      await bg.menuVideoCandidatesForFrame(findings, 0),
      [current],
    );
  });

  test("a pre-load master beats its nested child when both requests precede loadstart", async () => {
    const master = "http://192.168.1.20/abc/playlist.m3u8";
    const child = "http://192.168.1.20/abc/720p/stream.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://page.example/player",
        elementId: 1, loadStartedAt: 10_000,
      }],
      [master, child],
      new Map([[pathKey(master), 9_450], [pathKey(child), 9_800]]),
    );
    findings.sniffFirstSeenByFrame.set(0, new Map([
      [pathKey(master), 9_200],
      [pathKey(child), 9_700],
    ]));

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [master]);
  });

  test("a later nested master is not discarded beneath an unrelated earlier playlist", async () => {
    const earlier = "http://192.168.1.20/vod/a.m3u8";
    const current = "http://192.168.1.20/vod/b/master.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://page.example/player",
        elementId: 1, loadStartedAt: 20_000,
      }],
      [earlier, current],
      new Map([[pathKey(earlier), 1_000], [pathKey(current), 19_800]]),
    );
    findings.sniffFirstSeenByFrame.set(0, new Map([
      [pathKey(earlier), 1_000],
      [pathKey(current), 19_800],
    ]));

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [current]);
  });

  test("an unnamed earlier playlist does not hide a nested content master", async () => {
    const anonymousAd = "http://192.168.1.20/vod/8f31a.m3u8";
    const contentMaster = "http://192.168.1.20/vod/title-42/master.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://page.example/player",
        elementId: 1, loadStartedAt: 20_000,
      }],
      [anonymousAd, contentMaster],
      new Map([[pathKey(anonymousAd), 900], [pathKey(contentMaster), 19_900]]),
    );
    findings.sniffFirstSeenByFrame.set(0, new Map([
      [pathKey(anonymousAd), 900],
      [pathKey(contentMaster), 19_900],
    ]));

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [contentMaster]);
  });

  // Picks the single menu link for one blob player whose playlists were first
  // requested at the given times (ms) relative to loadstart at 20_000.
  async function pickedPlaylist(requests) {
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const urls = requests.map(([path]) => `http://192.168.1.20${path}`);
    const firstSeen = new Map(requests.map(([path, at]) => [pathKey(`http://192.168.1.20${path}`), at]));
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://page.example/player",
        elementId: 1, loadStartedAt: 20_000,
      }],
      urls,
      new Map(firstSeen),
    );
    findings.sniffFirstSeenByFrame.set(0, firstSeen);
    return bg.menuVideoCandidatesForFrame(findings, 0);
  }

  test("a rendition up to three directories below a master collapses into it", async () => {
    assert.deepEqual(
      await pickedPlaylist([["/vod/playlist.m3u8", 19_200], ["/vod/hls/720p/stream.m3u8", 19_700]]),
      ["http://192.168.1.20/vod/playlist.m3u8"],
    );
    assert.deepEqual(
      await pickedPlaylist([["/v/abc/master.m3u8", 19_200], ["/v/abc/hls/720p/index.m3u8", 19_700]]),
      ["http://192.168.1.20/v/abc/master.m3u8"],
    );
  });

  test("renditions deeper than the depth limit are not collapsed by ancestry", async () => {
    assert.deepEqual(
      await pickedPlaylist([["/vod/playlist.m3u8", 19_200], ["/vod/a/b/c/d/720p/stream.m3u8", 19_700]]),
      ["http://192.168.1.20/vod/a/b/c/d/720p/stream.m3u8"],
    );
  });

  test("a same-directory rendition collapses into a master-named playlist before loadstart", async () => {
    assert.deepEqual(
      await pickedPlaylist([["/v/master.m3u8", 19_200], ["/v/720p.m3u8", 19_700]]),
      ["http://192.168.1.20/v/master.m3u8"],
    );
  });

  test("a same-directory rendition collapses into a name-prefix parent", async () => {
    assert.deepEqual(
      await pickedPlaylist([["/vod/movie.m3u8", 19_200], ["/vod/movie_1080p.m3u8", 19_700]]),
      ["http://192.168.1.20/vod/movie.m3u8"],
    );
  });

  test("a single-rendition content file is not hidden by an unrelated same-directory playlist", async () => {
    assert.deepEqual(
      await pickedPlaylist([["/vod/promo.m3u8", 1_000], ["/vod/movie_1080p.m3u8", 19_800]]),
      ["http://192.168.1.20/vod/movie_1080p.m3u8"],
    );
  });

  test("a rendition-named playlist never acts as the parent of another rendition", () => {
    const low = "http://192.168.1.20/v/720p.m3u8";
    const high = "http://192.168.1.20/v/1080p.m3u8";
    const keys = bg.nestedHlsPlaylistChildKeys(
      [low, high],
      new Map([[pathKey(low), 1_000], [pathKey(high), 2_000]]),
    );
    assert.equal(keys.size, 0);
  });

  test("ids, years and video-prefixed directories do not look like renditions", async () => {
    for (const dir of ["1234", "2024", "video-abc", "video_12345", "title-42"]) {
      assert.deepEqual(
        await pickedPlaylist([["/vod/a.m3u8", 1_000], [`/vod/${dir}/master.m3u8`, 19_800]]),
        [`http://192.168.1.20/vod/${dir}/master.m3u8`],
        dir,
      );
    }
  });

  test("rendition markers are standard heights, p-suffixed heights, bitrates and level names", () => {
    for (const path of [
      "720p/stream.m3u8", "1080/index.m3u8", "video_720p/index.m3u8", "variant2/x.m3u8",
      "level3/x.m3u8", "800k/index.m3u8", "1500kbps/index.m3u8", "chunklist_w1.m3u8",
      "prog_index.m3u8", "stream_480p.m3u8",
    ]) assert.equal(bg.isHlsRenditionPlaylistPath(path), true, path);
    for (const path of [
      "1234/master.m3u8", "2024/master.m3u8", "video-abc/master.m3u8", "title-42/master.m3u8",
      "master.m3u8", "playlist.m3u8", "abc/index.m3u8",
    ]) assert.equal(bg.isHlsRenditionPlaylistPath(path), false, path);
  });

  // No active <video>: the manifest-only fallback collapses renditions too.
  async function fallbackPlaylists(requests) {
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const urls = requests.map(([path]) => `http://192.168.1.20${path}`);
    const firstSeen = new Map(requests.map(([path, at]) => [pathKey(`http://192.168.1.20${path}`), at]));
    const findings = makeFinds([], urls, new Map(firstSeen));
    findings.sniffFirstSeenByFrame.set(0, firstSeen);
    return bg.menuVideoCandidatesForFrame(findings, 0);
  }

  test("the no-video fallback collapses renditions into their earlier master", async () => {
    assert.deepEqual(
      await fallbackPlaylists([
        ["/v/master.m3u8", 1_000],
        ["/v/720p/index.m3u8", 1_300],
        ["/v/1080p/index.m3u8", 1_600],
      ]),
      ["http://192.168.1.20/v/master.m3u8"],
    );
  });

  test("the no-video fallback keeps unrelated manifests and renditions requested before their parent", async () => {
    assert.deepEqual(
      await fallbackPlaylists([
        ["/a/main/master.m3u8", 1_000],
        ["/b/other/master.m3u8", 1_300],
      ]),
      ["http://192.168.1.20/a/main/master.m3u8", "http://192.168.1.20/b/other/master.m3u8"],
    );
    // A rendition seen before the playlist above it is not that playlist's child.
    const early = await fallbackPlaylists([
      ["/v/720p/index.m3u8", 1_000],
      ["/v/master.m3u8", 1_300],
    ]);
    assert.ok(early.includes("http://192.168.1.20/v/master.m3u8"));
  });

  test("byte-range slice URLs are never whole-file candidates", () => {
    for (const url of [
      "https://video.fbcdn.net/o1/v/abc.mp4?bytestart=0&byteend=2999999&sig=1",
      "https://rr1---sn-abc.googlevideo.com/videoplayback?itag=137&range=0-4999999",
      "https://cdn.example.com/v/clip.mp4?byte_range=0-1048575",
    ]) assert.equal(bg.isByteRangeSliceUrl(url), true, url);
    for (const url of [
      "https://cdn.example.com/v/clip.mp4?token=abc&expires=1",
      "https://cdn.example.com/v/clip.mp4?rangefinder=1",
      "https://cdn.example.com/v/clip.mp4?range=high",
      "https://cdn.example.com/v/clip.mp4?rn=4",
      "https://cdn.example.com/v/clip.mp4",
    ]) assert.equal(bg.isByteRangeSliceUrl(url), false, url);
    // Manifests are never judged by this rule.
    assert.equal(bg.isSegmentLikeVideoUrl("https://cdn.example.com/v/master.m3u8?range=0-5&rn=1"), false);
  });

  test("a sniffed 200 response for a byte-range slice is not recorded as whole media", () => {
    const details = (url) => ({
      url, statusCode: 200,
      responseHeaders: [
        { name: "content-type", value: "video/mp4" },
        { name: "content-length", value: String(3 * 1024 * 1024) },
      ],
    });
    assert.equal(bg.wholeVideoMediaSize(details("https://video.fbcdn.net/o1/v/abc.mp4?bytestart=0&byteend=2999999")), null);
    assert.equal(bg.wholeVideoMediaSize(details("https://cdn.example.com/v/clip.mp4")), 3 * 1024 * 1024);
  });

  test("a rendition marker in the parent directory does not classify a nested master as a child", async () => {
    const earlier = "http://192.168.1.20/vod/1080/a.m3u8";
    const current = "http://192.168.1.20/vod/1080/b/master.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://page.example/player",
        elementId: 1, loadStartedAt: 20_000,
      }],
      [earlier, current],
      new Map([[pathKey(earlier), 1_000], [pathKey(current), 19_800]]),
    );
    findings.sniffFirstSeenByFrame.set(0, new Map([
      [pathKey(earlier), 1_000],
      [pathKey(current), 19_800],
    ]));

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [current]);
  });

  test("separate nested episode directories remain attributed to their own players", async () => {
    const episodeA = "http://192.168.1.20/abc/episode-a/playlist.m3u8";
    const episodeB = "http://192.168.1.20/abc/episode-b/720p/stream.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const findings = makeFinds(
      [
        {
          src: null, blob: true, blobUrl: "blob:https://page.example/player-a",
          elementId: 1, loadStartedAt: 10_000,
        },
        {
          src: null, blob: true, blobUrl: "blob:https://page.example/player-b",
          elementId: 2, loadStartedAt: 20_000,
        },
      ],
      [episodeA, episodeB],
      new Map([[pathKey(episodeA), 9_500], [pathKey(episodeB), 19_800]]),
    );
    findings.sniffFirstSeenByFrame.set(0, new Map([
      [pathKey(episodeA), 9_200],
      [pathKey(episodeB), 19_700],
    ]));

    assert.deepEqual(
      await bg.menuVideoCandidatesForFrame(findings, 0),
      [episodeA, episodeB],
    );
  });

  test("a pre-load master beats its nested post-load child when inspection is unavailable", async () => {
    const master = "http://192.168.1.20/abc/playlist.m3u8";
    const child = "http://192.168.1.20/abc/720p/stream.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://page.example/player",
        elementId: 1, loadStartedAt: 10_000,
      }],
      [master, child],
      new Map([[pathKey(master), 20_000], [pathKey(child), 30_000]]),
    );
    findings.sniffFirstSeenByFrame.set(0, new Map([
      [pathKey(master), 9_000],
      [pathKey(child), 10_100],
    ]));

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [master]);
  });

  test("a pre-load manifest outranks a sibling post-load manifest", async () => {
    const earlier = "http://192.168.1.20/first/master.m3u8";
    const later = "http://192.168.1.20/second/master.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://page.example/player",
        elementId: 1, loadStartedAt: 10_000,
      }],
      [earlier, later],
      new Map([[pathKey(earlier), 20_000], [pathKey(later), 30_000]]),
    );
    findings.sniffFirstSeenByFrame.set(0, new Map([
      [pathKey(earlier), 9_000],
      [pathKey(later), 10_100],
    ]));

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [earlier]);
  });

  test("among post-load manifests, the earliest first-seen request wins over a later refresh", async () => {
    const earliest = "http://192.168.1.20/first/master.m3u8";
    const refreshed = "http://192.168.1.20/second/master.m3u8";
    chrome.tabs.get = async (id) => ({ id, url: "https://page.example/watch" });
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://page.example/player",
        elementId: 1, loadStartedAt: 10_000,
      }],
      [earliest, refreshed],
      new Map([[pathKey(earliest), 15_000], [pathKey(refreshed), 30_000]]),
    );
    findings.sniffFirstSeenByFrame.set(0, new Map([
      [pathKey(earliest), 10_100],
      [pathKey(refreshed), 10_300],
    ]));

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [earliest]);
  });

  test("a manifest requested a few seconds after loadstart can belong to one of multiple players", async () => {
    const direct = "https://cdn.example.com/earlier/direct.mp4";
    const manifest = "https://cdn.example.com/later/master.m3u8?id=live-stream";
    const findings = makeFinds(
      [
        { src: direct, blob: false, elementId: 12, loadStartedAt: 1_000 },
        {
          src: null, blob: true, blobUrl: "blob:https://example.com/later",
          elementId: 13, loadStartedAt: 6_000,
        },
      ],
      [manifest],
      new Map([[pathKey(manifest), 8_000]]),
    );

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [direct, manifest]);
  });

  test("multiple active elements receive only manifests nearest to their own load start", async () => {
    const direct = "https://cdn.example.com/main/direct.mp4";
    const adManifest = "https://ads.example.com/ad/master.m3u8";
    const mainManifest = "https://cdn.example.com/main/master.m3u8";
    const findings = makeFinds(
      [
        { src: direct, blob: false, elementId: 1, loadStartedAt: 1000 },
        {
          src: null, blob: true, blobUrl: "blob:https://example.com/main",
          elementId: 2, loadStartedAt: 3000,
        },
      ],
      [adManifest, mainManifest],
      new Map([[pathKey(adManifest), 950], [pathKey(mainManifest), 2950]]),
    );

    assert.deepEqual(
      await bg.menuVideoCandidatesForFrame(findings, 0),
      [direct, mainManifest],
    );
  });

  test("ambiguous multi-video timing produces no blob candidate", async () => {
    const first = "https://cdn.example.com/first/master.m3u8";
    const findings = makeFinds(
      [
        {
          src: null, blob: true, blobUrl: "blob:https://example.com/first",
          elementId: 1, loadStartedAt: 1000,
        },
        {
          src: null, blob: true, blobUrl: "blob:https://example.com/second",
          elementId: 2, loadStartedAt: 1000,
        },
      ],
      [first],
      new Map([[pathKey(first), 900]]),
    );

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), []);
  });

  test("every CMAF fragment extension is treated as a segment, not a file", async () => {
    for (const ext of ["cmfv", "cmfa", "cmft"]) {
      const src = `https://cdn.example.com/video/part-0001.${ext}`;
      const findings = makeFinds(
        [{ src, blob: false, elementId: 1, loadStartedAt: 2_000 }],
        [],
        new Map(),
      );
      assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [], src);
    }
  });

  test("a byte-range slice source resolves to its same-frame playlist", async () => {
    const slice = "https://cdn.example.com/video/clip.mp4?bytestart=0&byteend=1048575";
    const playlist = "https://cdn.example.com/video/master.m3u8";
    const findings = makeFinds(
      [{ src: slice, blob: false, elementId: 4, loadStartedAt: 2_000 }],
      [playlist],
      new Map([[pathKey(playlist), 1_900]]),
    );
    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [playlist]);
  });

  test("direct video element sources reject HLS and CMAF fragments but retain complete files", async () => {
    for (const src of [
      "https://cdn.example.com/video/segment-0001.ts",
      "https://cdn.example.com/video/chunk-0001.m4s",
      "https://cdn.example.com/video/part-0001.m4f",
    ]) {
      const findings = makeFinds(
        [{ src, blob: false, elementId: 1, loadStartedAt: 2_000 }],
        [],
        new Map(),
      );
      assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [], src);
    }

    for (const src of [
      "https://cdn.example.com/video/feature.mp4",
      "https://cdn.example.com/video/feature.ts",
    ]) {
      const findings = makeFinds(
        [{ src, blob: false, elementId: 2, loadStartedAt: 2_000 }],
        [],
        new Map(),
      );
      assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [src], src);
    }
  });

  test("a segment-valued video source resolves to its same-frame playlist", async () => {
    const segment = "https://cdn.example.com/video/segment-0001.ts";
    const playlist = "https://cdn.example.com/video/master.m3u8";
    const findings = makeFinds(
      [{ src: segment, blob: false, elementId: 3, loadStartedAt: 2_000 }],
      [playlist],
      new Map([[pathKey(playlist), 1_900]]),
    );

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [playlist]);
  });

  test("a segment source never falls back to an unrelated progressive media file", async () => {
    const segment = "https://cdn.example.com/video/segment-0002.ts";
    const preview = "https://cdn.example.com/video/complete.mp4";
    const findings = makeFinds(
      [{ src: segment, blob: false, elementId: 6, loadStartedAt: 2_000 }],
      [],
      new Map([[pathKey(preview), 1_000]]),
      [preview],
    );
    findings.wholeMediaByFrame = new Map([[0, [preview]]]);
    findings.mediaSizesByFrame = new Map([[0, new Map([[pathKey(preview), 8 * 1024 * 1024]])]]);
    assert.deepEqual(
      await bg.menuVideoCandidatesForFrame(findings, 0),
      [],
      "a complete MP4 in the frame is not this segment player's stream",
    );
  });

  test("a manifest requested shortly after loadstart resolves for a single player", async () => {
    const manifest = "https://cdn.example.com/main/master.m3u8";
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://example.com/main",
        elementId: 1, loadStartedAt: 2000,
      }],
      [manifest],
      new Map([[pathKey(manifest), 2100]]),
    );

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [manifest]);
  });

  test("a manifest more than 30 seconds before loadstart resolves for a single player", async () => {
    const manifest = "https://cdn.example.com/prefetched/master.m3u8";
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://example.com/old-prefetch",
        elementId: 1, loadStartedAt: 50_000,
      }],
      [manifest],
      new Map([[pathKey(manifest), 1_000]]),
    );

    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [manifest]);
  });

  test("network-only fallback remains manifest-only and collapses sibling HLS/DASH", async () => {
    const hls = "https://cdn.example.com/one/master.m3u8";
    const dash = "https://cdn.example.com/one/manifest.mpd";
    const second = "https://cdn.example.com/two/master.m3u8";
    const completeMedia = "https://cdn.example.com/one/full.mp4";
    const findings = makeFinds(
      [],
      [hls, dash, second],
      new Map([[pathKey(completeMedia), 1000]]),
      [completeMedia, "https://cdn.example.com/one/preview.mp4"],
    );
    findings.wholeMediaByFrame = new Map([[0, [completeMedia]]]);
    findings.mediaSizesByFrame = new Map([[0, new Map([[pathKey(completeMedia), 8 * 1024 * 1024]])]]);

    const candidates = await bg.menuVideoCandidatesForFrame(findings, 0);
    assert.deepEqual(candidates, [hls, second]);
  });

  test("a blob video falls back only to one complete large MP4 response", async () => {
    const media = "https://cdn.example.com/video/full-file.mp4?token=ok";
    const findings = makeFinds(
      [{
        src: null, blob: true, blobUrl: "blob:https://example.com/full",
        elementId: 1, loadStartedAt: 2000,
      }],
      [],
      new Map([[pathKey(media), 1900]]),
      [media],
    );
    findings.wholeMediaByFrame = new Map([[0, [media]]]);
    findings.mediaSizesByFrame = new Map([[0, new Map([[pathKey(media), 8 * 1024 * 1024]])]]);
    assert.deepEqual(await bg.menuVideoCandidatesForFrame(findings, 0), [media]);
  });

  test("blob right-click resolves the same complete-file fallback as the menu", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 176;
    const url = "https://cdn.example.com/video/full.mp4";
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url,
      statusCode: 200,
      timeStamp: 1900,
      responseHeaders: [
        { name: "content-type", value: "video/mp4" },
        { name: "content-length", value: "8388608" },
      ],
    });
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{
          src: null,
          blob: true,
          blobUrl: "blob:https://example.com/clicked",
          elementId: 9,
          loadStartedAt: 2000,
        }],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );

    const findings = bg._videoFinds.get(tabId);
    const video = findings.frames.get(0)[0];
    assert.deepEqual(await videoUrls(bg, tabId), [url]);
    assert.equal(await bg.resolvedBlobVideoUrlForFrame(tabId, 0, video), url);
  });

  test("a blob video does not use ordinary or multiple complete media sniffs", async () => {
    const ordinary = "https://cdn.example.com/video/unknown.mp4";
    const first = "https://cdn.example.com/video/first.mp4";
    const second = "https://cdn.example.com/video/second.mp4";
    const video = [{
      src: null, blob: true, blobUrl: "blob:https://example.com/player",
      elementId: 1, loadStartedAt: 2000,
    }];
    const ordinaryFinds = makeFinds(
      video,
      [],
      new Map([[pathKey(ordinary), 1900]]),
      [ordinary],
    );
    assert.deepEqual(await bg.menuVideoCandidatesForFrame(ordinaryFinds, 0), []);

    const multipleFinds = makeFinds(
      video,
      [],
      new Map([[pathKey(first), 1900], [pathKey(second), 1950]]),
      [first, second],
    );
    multipleFinds.wholeMediaByFrame = new Map([[0, [first, second]]]);
    multipleFinds.mediaSizesByFrame = new Map([[
      0,
      new Map([
        [pathKey(first), 8 * 1024 * 1024],
        [pathKey(second), 12 * 1024 * 1024],
      ]),
    ]]);
    assert.deepEqual(await bg.menuVideoCandidatesForFrame(multipleFinds, 0), []);
  });

  test("whole-file fallback rejects small, partial and segment-like responses", () => {
    const base = "https://cdn.example.com/video/";
    const details = (url, statusCode, responseHeaders) => ({ url, statusCode, responseHeaders });
    const full = [{ name: "content-length", value: "8388608" }];
    assert.equal(bg.wholeVideoMediaSize(details(base + "clip.mp4", 200, full)), 8388608);
    assert.equal(bg.wholeVideoMediaSize(details(base + "preview.mp4", 200, [
      { name: "content-length", value: "120000" },
    ])), null);
    assert.equal(bg.wholeVideoMediaSize(details(base + "segment12.mp4", 200, [
      { name: "content-length", value: "120000" },
    ])), null);
    assert.equal(bg.wholeVideoMediaSize(details(base + "clip.mp4", 206, full)), null);
    assert.equal(bg.wholeVideoMediaSize(details(base + "clip.mp4", 200, [
      ...full, { name: "content-range", value: "bytes 0-999/8388608" },
    ])), null);
    for (const url of [
      base + "segment-12.mp4",
      base + "segment12.mp4",
      base + "chunk_001.mp4",
      base + "ad-video.mp4",
      base + "promo-clip.mp4",
      "https://cdn.example.com/segments/0001.mp4",
      "https://cdn.example.com/previews/preview.mp4",
    ]) assert.equal(bg.wholeVideoMediaSize(details(url, 200, full)), null, url);

    for (const url of [
      base + "lecture-part-2.mp4",
      base + "chunk1.mp4",
    ]) assert.equal(bg.wholeVideoMediaSize(details(url, 200, full)), 8388608, url);

    for (const url of [
      base + "preview.mp4",
      base + "preview-720p.mp4",
      base + "trailer.mp4",
      "https://cdn.example.com/ad/episode.mp4",
    ]) {
      assert.equal(
        bg.wholeVideoMediaSize(details(url, 200, full)),
        8388608,
        `${url} is a possible full media resource`,
      );
    }
  });

  test("video-state aggregate budget follows the browser's session quota", () => {
    const legacy = loadBackground(makeChrome({ sessionQuota: 1024 * 1024 }));
    assert.equal(legacy.MAX_PERSISTED_VIDEO_STATE_BYTES, Math.floor(1024 * 1024 * 0.6));

    const current = loadBackground(makeChrome({ sessionQuota: 10 * 1024 * 1024 }));
    assert.equal(current.MAX_PERSISTED_VIDEO_STATE_BYTES, Math.floor(10 * 1024 * 1024 * 0.6));
  });

  test("aggregate video snapshots stay within budget and evict the oldest tabs first", async () => {
    const shared = {
      session: new Map([
        ["claimedDownload:77", true],
        ["warnedTabs", [77]],
      ]),
    };
    const chrome = makeChrome({ session: chrome._session });
    const bg = loadBackground(chrome);
    const now = Date.now();
    const padding = "p".repeat(1700);

    // Model compact v3 snapshots containing long page-controlled URLs.
    // Many ordinary tabs must not consume the whole session area.
    for (let tabId = 0; tabId < 220; tabId += 1) {
      const observations = Array.from({ length: 20 }, (_, index) => [
        `https://cdn.example.com/${tabId}/master-${index}.m3u8?pad=${padding}`,
        1,
        "manifest",
        index + 1,
        now - index,
        now - index,
        null,
      ]);
      shared.session.set("videoFinds:v2:" + tabId, {
        version: 3,
        savedAt: now - (220 - tabId) * 1000,
        frames: [],
        observations: [[0, observations]],
        sniffSequence: 20,
        retiredFrames: [],
        rotatingQueryParams: [],
        title: "",
      });
    }

    const storedVideoBytes = () => [...shared.session.entries()]
      .filter(([key]) => /^videoFinds:(?:v2:)?\d+$/.test(key))
      .reduce((total, [key, value]) =>
        total +
        new TextEncoder().encode(key).byteLength +
        new TextEncoder().encode(JSON.stringify(value)).byteLength +
        64,
      0);
    assert.ok(
      storedVideoBytes() > bg.MAX_PERSISTED_VIDEO_STATE_BYTES,
      "the pre-existing snapshots exceed the aggregate budget",
    );

    const emptyFinds = () => ({
      frames: new Map(),
      sniffedByFrame: new Map(),
      mediaByFrame: new Map(),
      wholeMediaByFrame: new Map(),
      mediaSizesByFrame: new Map(),
      kindsByFrame: new Map(),
      sniffSequencesByFrame: new Map(),
      sniffTimesByFrame: new Map(),
      sniffFirstSeenByFrame: new Map(),
      rotatingQueryParamsByFrame: new Map(),
      retiredFrames: new Map(),
      sniffSequence: 0,
      title: "",
    });
    const newTabs = [1000, 1001, 1002];
    for (const tabId of newTabs) bg._videoFinds.set(tabId, emptyFinds());

    // Independent tab events can persist concurrently. Their writes must
    // share the same eviction budget rather than each checking a stale total.
    await Promise.all(newTabs.map((tabId) => bg._persistVideoFinds(tabId)));

    assert.ok(
      storedVideoBytes() <= bg.MAX_PERSISTED_VIDEO_STATE_BYTES,
      "all persisted video snapshots share one aggregate storage budget",
    );
    assert.equal(shared.session.has("videoFinds:v2:0"), false, "oldest state is evicted first");
    assert.equal(shared.session.has("videoFinds:v2:219"), true, "the newest old tab is retained");
    for (const tabId of newTabs) {
      assert.equal(shared.session.has("videoFinds:v2:" + tabId), true);
    }
    assert.equal(shared.session.get("claimedDownload:77"), true, "interception state is not evicted");
    assert.deepEqual(shared.session.get("warnedTabs"), [77], "other session state is not evicted");
  });

  test("video persistence yields when non-video session data uses the reserved headroom", async () => {
    const otherState = "d".repeat(8 * 1024 * 1024);
    const shared = {
      session: new Map([["activeDownloadState", otherState]]),
    };
    const chrome = makeChrome({ session: chrome._session });
    const bg = loadBackground(chrome);
    bg._videoFinds.set(100, {
      frames: new Map(),
      sniffedByFrame: new Map(),
      mediaByFrame: new Map(),
      wholeMediaByFrame: new Map(),
      mediaSizesByFrame: new Map(),
      kindsByFrame: new Map(),
      sniffSequencesByFrame: new Map(),
      sniffTimesByFrame: new Map(),
      sniffFirstSeenByFrame: new Map(),
      rotatingQueryParamsByFrame: new Map(),
      retiredFrames: new Map(),
      sniffSequence: 0,
      title: "",
    });

    await bg._persistVideoFinds(100);

    assert.equal(shared.session.has("videoFinds:v2:100"), false);
    assert.equal(shared.session.get("activeDownloadState"), otherState);
  });

  test("evicting several tabs accounts for removed keys in one storage call", async () => {
    const shared = { sessionQuota: 64 * 1024 };
    const chrome = makeChrome({ session: chrome._session });
    const bg = loadBackground(chrome);
    const now = Date.now();
    const padding = "p".repeat(8 * 1024);
    for (let tabId = 0; tabId < 6; tabId += 1) {
      shared.session.set("videoFinds:v2:" + tabId, {
        version: 3,
        savedAt: now - (6 - tabId) * 1000,
        frames: [],
        observations: [[0, [[
          `https://cdn.example.com/${tabId}/master.m3u8?pad=${padding}`,
          1, "manifest", 1, now, now, null,
        ]]]],
        sniffSequence: 1,
        retiredFrames: [],
        rotatingQueryParams: [],
        title: "",
      });
    }

    const calls = [];
    const mockGetBytesInUse = chrome.storage.session.getBytesInUse;
    chrome.storage.session.getBytesInUse = async (keys) => {
      calls.push(keys);
      return mockGetBytesInUse(keys);
    };

    const tabId = 900;
    bg._videoFinds.set(tabId, {
      frames: new Map(),
      sniffedByFrame: new Map(),
      mediaByFrame: new Map(),
      wholeMediaByFrame: new Map(),
      mediaSizesByFrame: new Map(),
      kindsByFrame: new Map(),
      sniffSequencesByFrame: new Map(),
      sniffTimesByFrame: new Map(),
      sniffFirstSeenByFrame: new Map(),
      rotatingQueryParamsByFrame: new Map(),
      retiredFrames: new Map(),
      sniffSequence: 0,
      title: "",
    });
    await bg._persistVideoFinds(tabId);

    const evictionCall = calls.find((keys) => Array.isArray(keys));
    assert.ok(evictionCall, "the eviction set is measured");
    assert.ok(evictionCall.length > 1, "several tabs were evicted at once");
    assert.equal(
      calls.filter((keys) => Array.isArray(keys)).length,
      1,
      "one accounting call covers the whole eviction set",
    );
    assert.equal(
      calls.filter((keys) => typeof keys === "string").length,
      1,
      "only the new tab's previous snapshot is measured per key",
    );
  });

  test("serialized video snapshots stay within 256 KiB with adversarial URL volume", () => {
    const bg = loadBackground(makeChrome());
    const frames = new Map();
    const sniffedByFrame = new Map();
    const mediaByFrame = new Map();
    const wholeMediaByFrame = new Map();
    const kindsByFrame = new Map();
    const mediaSizesByFrame = new Map();
    const sniffSequencesByFrame = new Map();
    const sniffTimesByFrame = new Map();
    const sniffFirstSeenByFrame = new Map();
    const padding = "x".repeat(1700);

    for (let frameId = 0; frameId < bg.MAX_VIDEO_FRAMES; frameId += 1) {
      const manifests = [];
      const media = [];
      const kinds = new Map();
      const sizes = new Map();
      const sequences = new Map();
      const times = new Map();
      const firstSeen = new Map();
      for (let index = 0; index < 20; index += 1) {
        const url = "https://cdn.example.com/" + frameId + "/master-" + index + ".m3u8?id=" + index + "&pad=" + padding;
        manifests.push(url);
        const key = bg.videoUrlIdentityKey(url);
        kinds.set(key, "manifest");
        sequences.set(key, frameId * 28 + index + 1);
        times.set(key, Date.now() - index * 1000);
        firstSeen.set(key, Date.now() - index * 1000);
      }
      for (let index = 0; index < 8; index += 1) {
        const url = "https://cdn.example.com/" + frameId + "/file-" + index + ".mp4?id=" + index + "&pad=" + padding;
        media.push(url);
        const key = bg.videoUrlIdentityKey(url);
        kinds.set(key, "media");
        sizes.set(key, 8 * 1024 * 1024);
        sequences.set(key, frameId * 28 + index + 21);
        times.set(key, Date.now() - index * 1000);
        firstSeen.set(key, Date.now() - index * 1000);
      }
      frames.set(frameId, []);
      sniffedByFrame.set(frameId, manifests);
      mediaByFrame.set(frameId, media);
      wholeMediaByFrame.set(frameId, media);
      kindsByFrame.set(frameId, kinds);
      mediaSizesByFrame.set(frameId, sizes);
      sniffSequencesByFrame.set(frameId, sequences);
      sniffTimesByFrame.set(frameId, times);
      sniffFirstSeenByFrame.set(frameId, firstSeen);
    }

    const snapshot = bg.snapshotVideoFinds({
      frames, sniffedByFrame, mediaByFrame, wholeMediaByFrame,
      kindsByFrame, mediaSizesByFrame, sniffSequencesByFrame,
      sniffTimesByFrame, sniffFirstSeenByFrame,
      retiredFrames: new Map(), sniffSequence: 896, title: "stress",
    });
    const byteLength = new TextEncoder().encode(JSON.stringify(snapshot)).byteLength;
    assert.equal(snapshot.version, 3);
    assert.ok(byteLength <= bg.MAX_VIDEO_STATE_SNAPSHOT_BYTES,
      "snapshot is bounded: " + byteLength + " bytes");
    for (const [, records] of snapshot.observations) {
      const keys = records.map(([url]) => bg.videoUrlIdentityKey(url));
      assert.equal(new Set(keys).size, keys.length, "each URL identity occurs once per frame");
      for (const record of records) assert.equal(record.length, 7);
    }
  });

  test("a whole-file fallback survives session restore", async () => {
    const shared = {};
    const first = makeChrome({ session: chrome._session });
    const bg = loadBackground(first);
    const tabId = 175;
    const url = "https://cdn.example.com/video/full.mp4";
    await first._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url,
      timeStamp: 1000,
      statusCode: 200,
      responseHeaders: [
        { name: "content-type", value: "video/mp4" },
        { name: "content-length", value: "8388608" },
      ],
    });
    await first._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{
          src: null, blob: true, blobUrl: "blob:https://example.com/full",
          elementId: 4, loadStartedAt: 1100,
        }],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );
    await bg._persistVideoFinds(tabId);
    const saved = shared.session.get("videoFinds:v2:" + tabId);
    const observation = saved.observations[0][1].find(([candidate]) => candidate === url);
    assert.ok(observation, "whole-media URL is serialized once");
    assert.equal(observation[1] & 6, 6, "flags preserve media and whole-file state");
    assert.equal(observation[6], 8388608, "size metadata is co-located with its URL");

    const restarted = makeChrome({ session: chrome._session });
    const restoredBg = loadBackground(restarted);
    await restoredBg._restoreVideoFinds(tabId);
    assert.deepEqual(await videoUrls(restoredBg, tabId), [url]);
  });
});

describe("cross-frame video URL deduplication", () => {
  test("the same stream observed in two frames has one row and keeps the newest frame", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 176;
    const url = "https://cdn.example.com/live/master.m3u8?profile=main";
    await chrome._listeners["tabs.onActivated"]({ tabId });

    for (const observation of [
      { frameId: 0, timeStamp: 1_000 },
      { frameId: 8, timeStamp: 2_000 },
    ]) {
      await chrome._listeners["webRequest.onResponseStarted"]({
        tabId,
        url,
        ...observation,
        responseHeaders: [
          { name: "content-type", value: "application/vnd.apple.mpegurl" },
        ],
      });
    }

    const candidates = await bg.resolvedVideoCandidates(tabId);
    assert.equal(candidates.length, 1, "a shared stream is represented by one row");
    assert.equal(candidates[0].url, url);
    assert.equal(candidates[0].frameId, 8, "the newest observation keeps its source frame");
  });

  test("a query marker scoped to one frame cannot change cross-frame identity", async () => {
    const originalNow = Date.now;
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 177;
    const path = "https://cdn.example.com/live/master.m3u8";
    const latestUrl = path + "?view=four";
    Date.now = () => 10_000;

    try {
      await chrome._listeners["tabs.onActivated"]({ tabId });
      // Four values for an otherwise identical HLS path promote "view" to a
      // rotating parameter only in frame 0.
      for (const [index, value] of ["one", "two", "three", "four"].entries()) {
        await chrome._listeners["webRequest.onResponseStarted"]({
          tabId,
          frameId: 0,
          url: path + "?view=" + value,
          timeStamp: 1_000 + index * 100,
          responseHeaders: [
            { name: "content-type", value: "application/vnd.apple.mpegurl" },
          ],
        });
      }
      await chrome._listeners["webRequest.onResponseStarted"]({
        tabId,
        frameId: 8,
        url: latestUrl,
        timeStamp: 2_000,
        responseHeaders: [
          { name: "content-type", value: "application/vnd.apple.mpegurl" },
        ],
      });

      const finds = bg._videoFinds.get(tabId);
      const frameZeroMarkers = finds.rotatingQueryParamsByFrame.get(0);
      assert.ok(
        frameZeroMarkers?.get(path)?.has("view"),
        "the marker is present only in the frame that observed rotating values",
      );
      assert.equal(
        finds.rotatingQueryParamsByFrame.has(8),
        false,
        "the second frame has no matching marker",
      );

      const candidates = await bg.resolvedVideoCandidates(tabId);
      assert.equal(
        candidates.length,
        1,
        "frame-local rotation metadata must not split the cross-frame identity",
      );
      assert.equal(candidates[0].url, latestUrl);
      assert.equal(candidates[0].frameId, 8);
    } finally {
      Date.now = originalNow;
    }
  });

  test("rotating query tokens for the same direct video keep the latest frame URL", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 173;
    await chrome._listeners["tabs.onActivated"]({ tabId });
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{
          src: "https://cdn.example.com/watch/main.mp4?token=old",
          blob: false,
          elementId: 1,
          loadStartedAt: 1000,
        }],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{
          src: "https://cdn.example.com/watch/main.mp4?token=new",
          blob: false,
          elementId: 1,
          loadStartedAt: 2000,
        }],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 7 },
    );

    assert.deepEqual(
      await videoUrls(bg, tabId),
      ["https://cdn.example.com/watch/main.mp4?token=new"],
    );
    const resolvedCandidates = await bg.resolvedVideoCandidates(tabId);
    assert.equal(resolvedCandidates.length, 1);
    assert.equal(resolvedCandidates[0].url, "https://cdn.example.com/watch/main.mp4?token=new");
    assert.equal(resolvedCandidates[0].frameId, 7, "the cross-frame winner retains its source frame");
    const badges = chrome._calls.filter(([name]) => name === "action.setBadgeText");
    assert.equal(badges.at(-1)[1].text, "1");
  });

  test("preserves non-auth query identities for the same manifest across frames", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 175;
    await chrome._listeners["tabs.onActivated"]({ tabId });
    const observations = [
      {
        frameId: 0,
        url: "https://cdn.example.com/live/master.m3u8?md5=old&e=old&ts=100&_=old&cb=old",
        timeStamp: 1000,
      },
      {
        frameId: 8,
        url: "https://cdn.example.com/live/master.m3u8?md5=new&e=new&ts=200&_=new&cb=new",
        timeStamp: 2000,
      },
    ];
    for (const observation of observations) {
      await chrome._listeners["webRequest.onResponseStarted"]({
        tabId,
        ...observation,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
      await chrome._listeners["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{
            src: null,
            blob: true,
            blobUrl: "blob:https://example.com/player-" + observation.frameId,
          }],
        },
        { tab: { id: tabId, url: "https://example.com/" }, frameId: observation.frameId },
      );
    }

    assert.deepEqual(
      await videoUrls(bg, tabId),
      observations.map((observation) => observation.url),
    );
  });

  test("rotating manifest tokens across frames keep the latest observed URL", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 174;
    await chrome._listeners["tabs.onActivated"]({ tabId });
    const observations = [
      { frameId: 0, url: "https://cdn.example.com/live/master.m3u8?token=old", timeStamp: 1000 },
      { frameId: 8, url: "https://cdn.example.com/live/master.m3u8?token=new", timeStamp: 2000 },
    ];
    for (const observation of observations) {
      await chrome._listeners["webRequest.onResponseStarted"]({
        tabId,
        ...observation,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
      await chrome._listeners["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{
            src: null,
            blob: true,
            blobUrl: "blob:https://example.com/player-" + observation.frameId,
          }],
        },
        { tab: { id: tabId, url: "https://example.com/" }, frameId: observation.frameId },
      );
    }

    assert.deepEqual(
      await videoUrls(bg, tabId),
      ["https://cdn.example.com/live/master.m3u8?token=new"],
    );
    assert.equal(
      await bg.resolvedBlobVideoUrlForFrame(tabId, 0),
      "https://cdn.example.com/live/master.m3u8?token=old",
      "frame-scoped right-click resolution retains its own observed token",
    );
  });
});

describe("caption anchor ranking", () => {
  test("returns the uniquely closest anchor inside the attribution window", () => {
    const bg = loadBackground(makeChrome());
    const nearest = { url: "https://cdn.example.com/first.m3u8", observedAt: 1000 };
    const anchors = [
      nearest,
      { url: "https://cdn.example.com/second.m3u8", observedAt: 5000 },
    ];
    assert.equal(bg.nearestCaptionAnchor(anchors, 1100), nearest);
  });

  test("rejects anchors outside the window and equally close anchors", () => {
    const bg = loadBackground(makeChrome());
    const anchors = [
      { url: "https://cdn.example.com/first.m3u8", observedAt: 1000 },
      { url: "https://cdn.example.com/second.m3u8", observedAt: 5000 },
    ];
    assert.equal(bg.nearestCaptionAnchor(anchors, 100000), null);
    assert.equal(
      bg.nearestCaptionAnchor(anchors, 3000),
      null,
      "equally close anchors are ambiguous",
    );
    assert.equal(bg.nearestCaptionAnchor(anchors, Number.NaN), null);
  });
});

describe("collectVideos (content script)", () => {
  let content;
  beforeEach(() => {
    content = loadContent();
  });

  const fakeVideo = (opts) => ({
    currentSrc: opts.currentSrc !== undefined ? opts.currentSrc : opts.src || "",
    src: opts.src || "",
    videoWidth: opts.w || 0,
    videoHeight: opts.h || 0,
    paused: opts.paused === undefined ? true : opts.paused,
    ended: opts.ended === undefined ? false : opts.ended,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: opts.w || 0, height: opts.h || 0 }),
  });
  const fakeDoc = (videos) => ({
    querySelectorAll: (sel) => (sel === "video" ? videos : []),
  });

  test("collects direct http(s) sources", () => {
    const videos = content.collectVideos(
      fakeDoc([fakeVideo({ src: "https://cdn.example.com/v.mp4", w: 640, h: 360 })]),
      () => true
    );
    assert.deepEqual(videos, [{ src: "https://cdn.example.com/v.mp4", blob: false, height: 360 }]);
  });

  test("prefers currentSrc and scans <source> children", () => {
    const withSource = {
      ...fakeVideo({ w: 640, h: 360 }),
      currentSrc: "",
      src: "",
      querySelectorAll: (sel) =>
        sel === "source" ? [{ src: "https://cdn.example.com/s.webm" }] : [],
    };
    const videos = content.collectVideos(fakeDoc([withSource]), () => true);
    assert.deepEqual(videos, [{ src: "https://cdn.example.com/s.webm", blob: false, height: 360 }]);
  });

  test("blob: sources are flagged, not collected", () => {
    const videos = content.collectVideos(
      fakeDoc([fakeVideo({ src: "blob:https://example.com/uuid", w: 640, h: 360 })]),
      () => true
    );
    assert.deepEqual(videos, [{
      src: null, blob: true,
      blobUrl: "blob:https://example.com/uuid",
      height: 360,
    }]);
  });

  test("includes bounded element identity and load-start metadata when provided", () => {
    const videos = content.collectVideos(
      fakeDoc([fakeVideo({ src: "blob:https://example.com/uuid", w: 640, h: 360 })]),
      () => true,
      null,
      null,
      () => ({ elementId: 7, loadStartedAt: 1234 }),
    );
    assert.deepEqual(videos, [{
      src: null,
      blob: true,
      blobUrl: "blob:https://example.com/uuid",
      height: 360,
      elementId: 7,
      loadStartedAt: 1234,
    }]);
  });

  test("tiny players are ignored (ads, trackers)", () => {
    const videos = content.collectVideos(
      fakeDoc([fakeVideo({ src: "https://cdn.example.com/ad.mp4", w: 60, h: 40 })]),
      () => true
    );
    assert.deepEqual(videos, []);
  });

  test("no videos gives an empty list", () => {
    assert.deepEqual(content.collectVideos(fakeDoc([]), () => true), []);
    assert.deepEqual(content.collectVideos(null, () => true), []);
  });

  test("a shallow scan reads the document and only the supplied shadow roots", () => {
    const light = fakeVideo({ src: "https://cdn.example.com/light.mp4", w: 640, h: 360 });
    const wired = fakeVideo({ src: "https://cdn.example.com/wired.mp4", w: 640, h: 360 });
    const doc = {
      querySelectorAll: (sel) => (sel === "video" ? [light] : []),
    };
    const root = {
      querySelectorAll: (sel) => (sel === "video" ? [wired] : []),
    };
    const videos = content.collectVideos(doc, () => true, null, null, null, [root]);
    assert.deepEqual(videos.map((v) => v.src), [
      "https://cdn.example.com/light.mp4",
      "https://cdn.example.com/wired.mp4",
    ]);
  });

  test("includes active user-started and autoplay videos but excludes idle videos", () => {
    const userStarted = fakeVideo({
      src: "https://cdn.example.com/user.mp4", w: 640, h: 360, paused: false,
    });
    const autoplay = {
      ...fakeVideo({
        src: "https://cdn.example.com/autoplay.mp4", w: 640, h: 360, paused: false,
      }),
      muted: true,
    };
    const idle = fakeVideo({
      src: "https://cdn.example.com/idle.mp4", w: 640, h: 360, paused: true,
    });
    const videos = content.collectVideos(
      fakeDoc([userStarted, autoplay, idle]),
      content.isActiveVideo
    );
    assert.deepEqual(videos, [
      { src: "https://cdn.example.com/user.mp4", blob: false, height: 360 },
      { src: "https://cdn.example.com/autoplay.mp4", blob: false, height: 360 },
    ]);
  });

  test("a video with no decoded height yet reports none", () => {
    const videos = content.collectVideos(
      fakeDoc([{ ...fakeVideo({ src: "https://cdn.example.com/n.mp4", w: 640, h: 360 }), videoHeight: 0 }]),
      () => true
    );
    assert.deepEqual(videos, [{ src: "https://cdn.example.com/n.mp4", blob: false }]);
  });

  test("drops a source the worker's URL budget would reject", () => {
    const base = "https://cdn.example.com/";
    const over = base + "a".repeat(2048);
    const videos = content.collectVideos(
      fakeDoc([fakeVideo({ src: over, w: 640, h: 360 })]),
      () => true
    );
    assert.deepEqual(videos, [{ src: null, blob: false, height: 360 }]);
  });

  test("omits a blob identity the worker's URL budget would reject", () => {
    const over = "blob:https://example.com/" + "a".repeat(2048);
    const videos = content.collectVideos(
      fakeDoc([fakeVideo({ src: over, w: 640, h: 360 })]),
      () => true
    );
    assert.deepEqual(videos, [{ src: null, blob: true, height: 360 }]);
  });
});

describe("usableVideoSrc (content script)", () => {
  let content;
  beforeEach(() => {
    content = loadContent();
  });

  const BASE = "https://cdn.example.com/";
  const fitting = BASE + "a".repeat(2048 - BASE.length);

  test("accepts an http(s) source exactly at the worker's 2048-byte limit", () => {
    assert.equal(content.usableVideoSrc({ currentSrc: fitting }), fitting);
  });

  test("skips an oversized candidate and takes the next one that fits", () => {
    const video = { currentSrc: fitting + "a", src: fitting };
    assert.equal(content.usableVideoSrc(video), fitting);
  });

  test("returns null when every candidate is oversized", () => {
    assert.equal(content.usableVideoSrc({ currentSrc: fitting + "a" }), null);
    assert.equal(content.usableVideoSrc({ src: fitting + "a" }), null);
  });

  test("counts UTF-8 bytes, not characters", () => {
    // 1044 characters, but over 2048 UTF-8 bytes.
    const multibyte = BASE + "é".repeat(1044);
    assert.ok(multibyte.length < 2048);
    assert.equal(content.usableVideoSrc({ currentSrc: multibyte }), null);
  });
});

describe("closed-shadow report normalization bounds (content script)", () => {
  let content;
  beforeEach(() => {
    content = loadContent();
  });

  const BASE = "https://cdn.example.com/";
  const fitting = BASE + "a".repeat(2048 - BASE.length);
  const oversized = fitting + "a";
  const BLOB_BASE = "blob:https://example.com/";

  test("keeps a closed-root src exactly at the worker's 2048-byte URL budget", () => {
    const [entry] = content.normalizeClosedShadowVideoReport([
      { src: fitting, blob: false, elementId: 900_000_001 },
    ]);
    assert.equal(entry.src, fitting);
  });

  test("drops a closed-root src beyond the worker's 2048-byte URL budget", () => {
    assert.deepEqual(
      content.normalizeClosedShadowVideoReport([
        { src: oversized, blob: false, elementId: 900_000_001 },
      ]),
      [],
    );
  });

  test("drops a closed-root blob identity beyond the worker's 2048-byte URL budget", () => {
    assert.deepEqual(
      content.normalizeClosedShadowVideoReport([{
        src: null,
        blob: true,
        blobUrl: BLOB_BASE + "a".repeat(2048 - BLOB_BASE.length + 1),
        elementId: 900_000_001,
      }]),
      [],
    );
  });

  test("counts UTF-8 bytes for closed-root identities, not characters", () => {
    const multibyte = BASE + "é".repeat(1044);
    assert.ok(multibyte.length < 2048);
    assert.deepEqual(
      content.normalizeClosedShadowVideoReport([
        { src: multibyte, blob: false, elementId: 900_000_001 },
      ]),
      [],
    );
  });

  test("drops a closed-root lifecycle source beyond the worker's 2048-byte URL budget", () => {
    assert.equal(
      content.normalizeClosedShadowVideoLifecycle({
        lifecycle: "pause",
        lifecycleSource: oversized,
        lifecycleAt: Date.now(),
      }),
      null,
    );
  });
});

describe("bounded deep shadow walk (content script)", () => {
  let content;
  beforeEach(() => {
    content = loadContent();
  });

  const emptyRoot = () => ({ querySelectorAll: () => [] });

  test("a deeply nested shadow tree does not overflow the call stack", () => {
    const rootAt = (depth) => ({
      querySelectorAll: (selector) => {
        if (selector !== "*" || depth <= 0) return [];
        return [{ shadowRoot: rootAt(depth - 1) }];
      },
    });
    let rootsSeen = 0;
    assert.doesNotThrow(() => {
      content.collectVideos(rootAt(20_000), () => true, () => { rootsSeen += 1; });
    });
    assert.ok(rootsSeen <= 128, `walked ${rootsSeen} shadow roots`);
  });

  test("a wide fan-out of shadow hosts is bounded", () => {
    const hosts = Array.from({ length: 10_000 }, () => ({ shadowRoot: emptyRoot() }));
    const root = {
      querySelectorAll: (selector) => (selector === "*" ? hosts : []),
    };
    let rootsSeen = 0;
    content.collectVideos(root, () => true, () => { rootsSeen += 1; });
    assert.ok(rootsSeen > 0);
    assert.ok(rootsSeen <= 128, `walked ${rootsSeen} shadow roots`);
  });

  test("a root with thousands of videos stops at the worker's per-frame item budget", () => {
    const videos = Array.from({ length: 1000 }, (_, index) => ({
      currentSrc: `https://cdn.example.com/video-${index}.mp4`,
      src: `https://cdn.example.com/video-${index}.mp4`,
      videoWidth: 640,
      videoHeight: 360,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ width: 640, height: 360 }),
    }));
    const root = {
      querySelectorAll: (selector) => (selector === "video" ? videos : []),
    };
    let inspected = 0;
    const reported = content.collectVideos(root, () => true, null, () => { inspected += 1; });
    assert.equal(inspected, 50, "the walk stops at the worker's per-frame limit");
    assert.equal(reported.length, 50);
  });
});

describe("isActiveVideo (content script)", () => {
  let content;
  beforeEach(() => {
    content = loadContent();
  });

  const pv = (opts) => ({
    muted: false,
    paused: true,
    ended: false,
    currentTime: 0,
    readyState: 4,
    ...opts,
  });

  test("user-started videos stay listed while actively playing", () => {
    assert.equal(content.isActiveVideo(pv({ paused: false, currentTime: 42 })), true);
  });

  test("unmuted autoplay is detected without user activation", () => {
    assert.equal(
      content.isActiveVideo(pv({ muted: false, paused: false, currentTime: 5 })),
      true
    );
  });

  test("muted autoplay is detected without user activation", () => {
    assert.equal(
      content.isActiveVideo(pv({ muted: true, paused: false, currentTime: 5 })),
      true
    );
  });

  test("paused and ended videos are excluded immediately", () => {
    assert.equal(content.isActiveVideo(pv({ paused: true, currentTime: 42 })), false);
    assert.equal(content.isActiveVideo(pv({ paused: false, ended: true })), false);
  });

  test("missing videos do not count", () => {
    assert.equal(content.isActiveVideo(null), false);
  });
});

describe("detection wiring", () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));

  test("a network-observed HLS manifest appears without a DOM video and can be handed off", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;
    const manifest = "https://cdn.example.com/s/stream.m3u8";

    await L["tabs.onActivated"]({ tabId: 5 });
    await L["webRequest.onResponseStarted"]({
      tabId: 5,
      frameId: 4,
      url: manifest,
      responseHeaders: [],
    });
    await L["webRequest.onResponseStarted"]({
      tabId: 5,
      frameId: 4,
      url: "https://cdn.example.com/s/preview.mp4",
      responseHeaders: [],
    });
    await tick();
    await tick();

    const created = chrome._calls.filter(([n]) => n === "menus.create").map(([, id]) => id);
    assert.ok(created.includes("grabVideos"), "parent menu created from network observation");
    assert.ok(created.includes("grabVideo:0"), "manifest is available without a <video> report");
    assert.deepEqual(
      [...new Set(created.filter((id) => String(id).startsWith("grabVideo:")))],
      ["grabVideo:0"],
      "a network-only frame exposes manifests, not unrelated direct-media requests",
    );
    const badges = chrome._calls.filter(([n]) => n === "action.setBadgeText");
    assert.deepEqual(badges.at(-1)[1], { tabId: 5, text: "1" });

    await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, null);
    assert.ok(
      chrome._calls.some(([n, url]) => n === "handoff" && url === manifest),
      "the selected playlist is handed off through HTTP"
    );
  });

  test("a repeated identical sniff does not rewrite state or rebuild the menu", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 51;
    const manifest = "https://cdn.example.com/s/live.m3u8";
    let writes = 0;
    const set = chrome.storage.session.set;
    chrome.storage.session.set = async (obj) => {
      writes += 1;
      return set(obj);
    };
    await L["tabs.onActivated"]({ tabId });
    const sniff = () => L["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: manifest,
      responseHeaders: [],
    });

    await sniff();
    await tick();
    await tick();
    const createdAfterFirst = chrome._calls.filter(([n]) => n === "menus.create").length;
    const removedAfterFirst = chrome._calls.filter(([n]) => n === "menus.remove").length;
    const writesAfterFirst = writes;
    assert.ok(createdAfterFirst > 0, "the first sniff builds the menu");
    assert.ok(writesAfterFirst > 0, "the first sniff persists state");

    await sniff();
    await tick();
    await tick();
    assert.equal(
      chrome._calls.filter(([n]) => n === "menus.create").length,
      createdAfterFirst,
      "a repeat sniff does not create menu items",
    );
    assert.equal(
      chrome._calls.filter(([n]) => n === "menus.remove").length,
      removedAfterFirst,
      "a repeat sniff does not remove the menu",
    );
    assert.equal(writes, writesAfterFirst, "a repeat sniff does not persist state again");

    // Re-rendering the same active tab is also a no-op.
    await L["tabs.onActivated"]({ tabId });
    await tick();
    await tick();
    assert.equal(
      chrome._calls.filter(([n]) => n === "menus.create").length,
      createdAfterFirst,
      "an unchanged tab activation does not rebuild the menu",
    );
  });

  test("rotating playlist query tokens update click targets without rebuilding menu rows", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 176;
    const menuUrlWrites = [];
    const originalSet = chrome.storage.session.set;
    chrome.storage.session.set = async (obj) => {
      if (Object.hasOwn(obj, "menuUrls")) menuUrlWrites.push(obj.menuUrls);
      return originalSet(obj);
    };

    await L["tabs.onActivated"]({ tabId });
    const playlistUrl = (sequence) =>
      `https://cdn.example.com/live/master.m3u8?_HLS_msn=${sequence}&_HLS_part=0`;
    let latestUrl = "";
    let initialCreateCount = 0;
    let initialRemoveCount = 0;
    for (let sequence = 0; sequence < 30; sequence += 1) {
      latestUrl = playlistUrl(sequence);
      await L["webRequest.onResponseStarted"]({
        tabId,
        frameId: 0,
        url: latestUrl,
        timeStamp: 1000 + sequence,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
      // Drain the first refresh fully before recording the baseline: it may
      // remove a previously empty submenu as part of initial population.
      for (let turn = 0; turn < (sequence === 0 ? 8 : 2); turn += 1) await tick();
      if (sequence === 0) {
        initialCreateCount = chrome._calls.filter(([name]) => name === "menus.create").length;
        initialRemoveCount = chrome._calls.filter(([name]) => name === "menus.remove").length;
      }
    }

    const creates = chrome._calls.filter(([name]) => name === "menus.create");
    const removes = chrome._calls.filter(([name]) => name === "menus.remove");
    assert.equal(creates.filter(([, id]) => id === "grabVideos").length, 1);
    assert.equal(creates.filter(([, id]) => id === "grabVideo:0").length, 1);
    assert.equal(creates.length, initialCreateCount, "query-token rotations do not recreate menu items");
    assert.equal(removes.length, initialRemoveCount, "query-token rotations do not remove the populated menu");
    assert.deepEqual(shared.session.get("menuUrls"), [latestUrl]);
    assert.deepEqual(menuUrlWrites.at(-1), [latestUrl]);

    await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: tabId });
    assert.ok(
      chrome._calls.some(([name, url]) => name === "handoff" && url === latestUrl),
      "the unchanged menu row hands off the newest playlist URL",
    );
  });

  test("a direct video remains the only entry when an unrelated manifest is sniffed", async () => {
    const chrome = makeChrome();
    // Private host: playlist inspection is local (no Grab pairing round trip).
    chrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.5/" });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    globalThis.fetch = async (url, opts) => {
      if (opts && opts.method === "GET") {
        await gate;
        return { ok: false, text: async () => "" };
      }
      return { ok: false, text: async () => "" };
    };
    loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 5;
    await L["tabs.onActivated"]({ tabId });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "http://192.168.1.5/v/clip.mp4", blob: false }] },
      { tab: { id: tabId, url: "http://192.168.1.5/" } },
    );
    await tick();
    assert.ok(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideo:0"),
      "initial menu exists",
    );

    chrome._calls.length = 0;
    await L["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: "http://192.168.1.5/live/master.m3u8",
      responseHeaders: [],
    });
    release();
    await tick();
    await tick();

    assert.equal(
      chrome._calls.some(([n]) => n === "menus.remove"),
      false,
      "an unchanged candidate list keeps the existing menu",
    );
    await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: tabId });
    assert.ok(
      chrome._calls.some(([n, url]) => n === "handoff" && url === "http://192.168.1.5/v/clip.mp4"),
      "the direct DOM source remains the sole menu candidate",
    );
  });

  test("menu refresh parked in height checks publishes nothing after detection is turned off", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 9;
    let releaseHeights;
    let inspectorCalled = false;
    bg._setManifestHeightInspector(() => {
      inspectorCalled = true;
      return new Promise((resolve) => { releaseHeights = () => resolve(720); });
    });
    await L["tabs.onActivated"]({ tabId });
    await L["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: "http://192.168.1.5/live/master.m3u8",
      statusCode: 200,
      timeStamp: 1000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    for (let i = 0; i < 50 && !inspectorCalled; i++) await tick();
    assert.equal(inspectorCalled, true, "the refresh is parked in the height checks");

    await L["storage.onChanged"]({ detectVideos: { newValue: false } }, "sync");
    chrome._calls.length = 0;
    releaseHeights();
    await tick();
    await tick();
    assert.equal(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideos"),
      false,
      "no submenu is published after the opt-out",
    );
    assert.equal(
      chrome._calls.some(([n, id]) => n === "menus.create" && String(id).startsWith("grabVideo:")),
      false,
      "no clickable rows are published after the opt-out",
    );
  });

  test("menu click after detection is turned off sends nothing to Grab", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 5;
    await L["tabs.onActivated"]({ tabId });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }] },
      { tab: { id: tabId, url: "https://example.com/watch" } },
    );
    await tick();
    assert.ok(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideo:0"),
      "initial menu exists",
    );

    const resolvers = [];
    chrome.storage.session.get = () =>
      new Promise((resolve) => { resolvers.push(() => resolve({})); });
    await L["storage.onChanged"]({ detectVideos: { newValue: false } }, "sync");
    chrome._calls.length = 0;
    const clicked = L["menus.onClicked"](
      { menuItemId: "grabVideo:0" },
      { id: tabId, url: "https://example.com/watch" },
    );
    for (const release of resolvers) release();
    await clicked;
    await tick();
    assert.equal(
      chrome._calls.some(([n]) => n === "handoff"),
      false,
      "the stale snapshot is not sent after opt-out",
    );
  });

  test("menu click after navigation cleared the finds sends nothing to Grab", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 5;
    await L["tabs.onActivated"]({ tabId });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }] },
      { tab: { id: tabId, url: "https://example.com/watch" } },
    );
    await tick();
    assert.ok(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideo:0"),
      "initial menu exists",
    );

    await L["tabs.onUpdated"](tabId, { status: "loading", url: "https://example.com/next" });
    chrome._calls.length = 0;
    await L["menus.onClicked"](
      { menuItemId: "grabVideo:0" },
      { id: tabId, url: "https://example.com/other-page" },
    );
    await tick();
    assert.equal(
      chrome._calls.some(([n]) => n === "handoff"),
      false,
      "a snapshot whose finds were cleared is not sent",
    );
  });

  test("context-menu opt-out still publishes the detection count badge", async () => {
    const chrome = makeChrome({ syncSettings: { showContextMenu: false } });
    loadBackground(chrome);
    const L = chrome._listeners;
    await tick();
    await tick();
    await L["tabs.onActivated"]({ tabId: 5 });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }] },
      { tab: { id: 5, url: "https://example.com/watch" } },
    );
    await tick();
    await tick();
    assert.equal(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideos"),
      false,
      "no submenu is created while the menu is off",
    );
    const badges = chrome._calls.filter(([n]) => n === "action.setBadgeText");
    assert.equal(
      badges.at(-1)?.[1].text,
      "1",
      "the detection count badge still updates with the menu off",
    );
  });

  test("stored-off context menu setting prevents submenu creation on refresh", async () => {
    const chrome = makeChrome({ syncSettings: { showContextMenu: false } });
    loadBackground(chrome);
    const L = chrome._listeners;
    await tick();
    await tick();
    await L["tabs.onActivated"]({ tabId: 5 });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }] },
      { tab: { id: 5, url: "https://example.com/watch" } },
    );
    await tick();
    await tick();
    assert.equal(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideos"),
      false,
      "the disabled submenu is not recreated by a refresh",
    );
  });

  test("menu click after the context menu is disabled sends nothing to Grab", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 5;
    await L["tabs.onActivated"]({ tabId });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }] },
      { tab: { id: tabId, url: "https://example.com/watch" } },
    );
    await tick();
    assert.ok(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideo:0"),
      "initial menu exists",
    );

    await L["storage.onChanged"]({ showContextMenu: { newValue: false } }, "sync");
    chrome._calls.length = 0;
    await L["menus.onClicked"](
      { menuItemId: "grabVideo:0" },
      { id: tabId, url: "https://example.com/watch" },
    );
    await tick();
    assert.equal(
      chrome._calls.some(([n]) => n === "handoff"),
      false,
      "a click on a removed menu sends nothing",
    );
  });

  test("navigation during a sniff's restore does not record it into the new page", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 5;
    await L["tabs.onActivated"]({ tabId });
    await L["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: "https://cdn.example.com/hls/first.m3u8",
      statusCode: 200,
      timeStamp: 1000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await tick();
    // Hold session reads open so navigation lands while the second
    // sniff is still restoring finds.
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    let gated = true;
    const originalGet = chrome.storage.session.get;
    chrome.storage.session.get = async (...args) => {
      if (gated) await gate;
      return originalGet(...args);
    };
    try {
      const sniffing = L["webRequest.onResponseStarted"]({
        tabId,
        frameId: 0,
        url: "https://cdn.example.com/hls/second.m3u8",
        statusCode: 200,
        timeStamp: 2000,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
      await tick();
      await L["tabs.onUpdated"](tabId, { status: "loading", url: "https://example.com/next" });
      gated = false;
      releaseGate();
      await sniffing;
    } finally {
      chrome.storage.session.get = originalGet;
    }
    const sniffed = bg._videoFinds.get(tabId)?.sniffedByFrame.get(0) || [];
    assert.equal(
      sniffed.some((url) => String(url).includes("second.m3u8")),
      false,
      "a sniff from before navigation is not recorded into the new page",
    );
  });

  test("navigation during a caption sniff's restore does not record it into the new page", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 6;
    await L["tabs.onActivated"]({ tabId });
    await L["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: "https://cdn.example.com/hls/first.m3u8",
      statusCode: 200,
      timeStamp: 1000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await tick();
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    let gated = true;
    const originalGet = chrome.storage.session.get;
    chrome.storage.session.get = async (...args) => {
      if (gated) await gate;
      return originalGet(...args);
    };
    try {
      const sniffing = L["webRequest.onResponseStarted"]({
        tabId,
        frameId: 0,
        url: "https://cdn.example.com/captions.second.vtt",
        statusCode: 200,
        timeStamp: 2000,
        responseHeaders: [{ name: "content-type", value: "text/vtt" }],
      });
      await tick();
      await L["tabs.onUpdated"](tabId, { status: "loading", url: "https://example.com/next" });
      gated = false;
      releaseGate();
      await sniffing;
    } finally {
      chrome.storage.session.get = originalGet;
    }
    assert.equal(
      bg.captionCandidatesForFrame(tabId, 0).some((c) => c.url.includes("captions.second.vtt")),
      false,
      "a caption from before navigation is not recorded into the new page",
    );
  });

  test("track-list tab generations stay bounded across many tab cycles without reviving an old snapshot", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    assert.equal(
      typeof bg._trackListTabGenerationCount,
      "function",
      "the generation map size is observable",
    );
    assert.equal(typeof bg._trackListSnapshot, "function", "a generation snapshot is observable");

    const tabId = 4242;
    const before = bg._trackListSnapshot(tabId);
    await L["tabs.onRemoved"](tabId);
    for (let id = 10000; id < 10600; id += 1) {
      await L["tabs.onRemoved"](id);
    }
    const after = bg._trackListSnapshot(tabId);
    assert.ok(
      bg._trackListTabGenerationCount() <= 512,
      "closed-tab generation entries do not grow without limit",
    );
    assert.notDeepEqual(
      after,
      before,
      "a pre-eviction in-flight snapshot can never match again",
    );
  });

  test("navigation keeps the unverified-listener warning for the tab", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    await L["tabs.onActivated"]({ tabId: 5 });
    bg._warnedTabs.add(5);
    await L["tabs.onUpdated"](5, { status: "loading" });
    assert.equal(bg._warnedTabs.has(5), true, "navigation alone does not reset the warned flag");
    await L["tabs.onRemoved"](5);
    assert.equal(bg._warnedTabs.has(5), false, "tab removal still resets it");
  });

  test("menu refresh does not overwrite a warned tab badge with the count", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 5;
    await L["tabs.onActivated"]({ tabId });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }] },
      { tab: { id: tabId, url: "https://example.com/watch" } },
    );
    await tick();
    bg._warnedTabs.add(tabId);

    chrome._calls.length = 0;
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [
          { src: "https://cdn.example.com/v/clip.mp4", blob: false },
          { src: "https://cdn.example.com/v/clip2.mp4", blob: false },
        ],
      },
      { tab: { id: tabId, url: "https://example.com/watch" } },
    );
    await tick();
    await tick();
    assert.equal(
      chrome._calls.some(
        ([n, arg]) => n === "action.setBadgeText" && arg.tabId === tabId && arg.text !== "",
      ),
      false,
      "the warning badge survives the refresh",
    );
  });

  test("a warned-tab delete issued during session restore is not resurrected", async () => {
    const chrome = makeChrome();
    const resolvers = [];
    chrome.storage.session.get = () =>
      new Promise((resolve) => { resolvers.push(() => resolve({ warnedTabs: [5] })); });
    const bg = loadBackground(chrome);
    const L = chrome._listeners;

    await L["tabs.onRemoved"](5);
    for (const release of resolvers) release();
    await tick();
    await tick();
    assert.equal(bg._warnedTabs.has(5), false, "the pre-restore delete wins over the stored union");
  });

  test("a click from another window cannot use the stale detected-video menu snapshot", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;
    await L["tabs.onActivated"]({ tabId: 5 });
    L["webRequest.onResponseStarted"]({ tabId: 5, url: "https://a.example.com/a.mp4", responseHeaders: [] });
    // Played-only menu: the sniffed URL needs a started video to surface.
    L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://a.example.com/v.mp4", blob: false }] },
      { tab: { id: 5 } }
    );
    await tick();
    // Second window: its active tab becomes the menu's tab.
    await L["tabs.onActivated"]({ tabId: 6 });
    L["webRequest.onResponseStarted"]({ tabId: 6, url: "https://b.example.com/b.mp4", responseHeaders: [] });
    L["webRequest.onResponseStarted"]({ tabId: 6, url: "https://b.example.com/c.mp4", responseHeaders: [] });
    L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://b.example.com/v.mp4", blob: false }] },
      { tab: { id: 6 } }
    );
    await tick();
    // A click reported by tab 5 must not combine tab 6's saved URL with tab 5's
    // request context. The menu owner can still choose the same row normally.
    await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: 5 });
    assert.equal(
      chrome._calls.some(([n]) => n === "handoff"),
      false,
      "a stale menu row is rejected when the clicked tab is not its owner",
    );
    await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: 6 });
    assert.ok(
      chrome._calls.some(([n, url]) => n === "handoff" && url === "https://b.example.com/v.mp4"),
      "the owning tab can still hand off its direct-video entry",
    );
  });

  test("content-script reports reach the menu", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;

    await L["tabs.onActivated"]({ tabId: 7 });
    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }],
      },
      { tab: { id: 7 } }
    );
    await tick();

    const created = chrome._calls.filter(([n]) => n === "menus.create").map(([, id]) => id);
    assert.ok(created.includes("grabVideo:0"));
    await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, null);
    assert.ok(
      chrome._calls.some(
        ([n, url]) => n === "handoff" && url === "https://cdn.example.com/v/clip.mp4"
      )
    );
  });

  test("reports from two frames merge instead of overwriting", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;

    await L["tabs.onActivated"]({ tabId: 11 });
    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/a.mp4", blob: false }],
      },
      { tab: { id: 11 }, frameId: 0 }
    );
    // A subframe reports later; the main frame's video must survive.
    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/b.mp4", blob: false }],
      },
      { tab: { id: 11 }, frameId: 7 }
    );
    await tick();

    const created = chrome._calls.filter(([n]) => n === "menus.create").map(([, id]) => id);
    assert.ok(created.includes("grabVideo:0"));
    assert.ok(created.includes("grabVideo:1"));

    await L["menus.onClicked"]({ menuItemId: "grabVideo:1" }, null);
    assert.ok(
      chrome._calls.some(
        ([n, url]) => n === "handoff" && url === "https://cdn.example.com/v/b.mp4"
      )
    );
  });

  test("all simultaneously playing videos appear beyond the old eight-item cap", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 12;

    await L["tabs.onActivated"]({ tabId });
    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: Array.from({ length: 10 }, (_, i) => ({
          src: "https://cdn.example.com/v/video-" + i + ".mp4",
          blob: false,
        })),
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 }
    );
    await tick();
    await bg._flushVideoFindsPersistence(tabId);

    const itemIds = [
      ...new Set(
        chrome._calls
          .filter(([name, id]) => name === "menus.create" && /^grabVideo:\d+$/.test(String(id)))
          .map(([, id]) => id)
      ),
    ];
    assert.deepEqual(
      itemIds,
      Array.from({ length: 10 }, (_, i) => "grabVideo:" + i),
      "every distinct actively playing video gets a menu entry"
    );

    const saved = chrome._session.get("videoFinds:v2:" + tabId);
    assert.equal(saved.frames[0][1].length, 10, "all active videos survive worker persistence");
  });

  test("compact restore does not synthesize missing observation metadata", async () => {
    const chrome = makeChrome();
    const tabId = 1220;
    const manifest = "https://cdn.example.com/current/master.m3u8";
    chrome._session.set(`videoFinds:v2:${tabId}`, {
      version: 3,
      frames: [],
      observations: [[0, [[manifest, 1, "hls", null, null, null, 0]]]],
      captions: [],
      sniffSequence: 0,
      retiredFrames: [],
      rotatingQueryParams: [],
      title: "compact metadata validation",
      savedAt: Date.now(),
    });

    const bg = loadBackground(chrome);
    await bg._restoreVideoFinds(tabId);
    const finds = bg._videoFinds.get(tabId);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest]);
    assert.equal(finds.sniffSequencesByFrame.has(0), false);
    assert.equal(finds.sniffTimesByFrame.has(0), false);
  });

  test("restore ignores obsolete v2 snapshot payloads", async () => {
    const chrome = makeChrome();
    const tabId = 1221;
    chrome._session.set(`videoFinds:v2:${tabId}`, {
      version: 2,
      frames: [[0, [{ src: "https://cdn.example.com/old.mp4", blob: false }]]],
      sniffedFrames: [[0, ["https://cdn.example.com/old/master.m3u8"]]],
      pausedFrames: [[0, "blob:https://example.com/old-player"]],
      title: "obsolete",
    });

    const bg = loadBackground(chrome);
    await bg._restoreVideoFinds(tabId);
    assert.equal(bg._videoFinds.has(tabId), false);
  });

  test("restoring oversized compact video state caps frames and entries", async () => {
    const chrome = makeChrome();
    const tabId = 122;
    chrome._session.set("videoFinds:v2:" + tabId, {
      version: 3,
      frames: Array.from({ length: 128 }, (_, frameId) => [
        frameId,
        Array.from({ length: 8 }, (_, index) => ({
          src: `https://legacy.example.com/${frameId}-${index}.mp4`,
          blob: false,
        })),
      ]),
      observations: [],
      captions: [],
      sniffSequence: 0,
      retiredFrames: [],
      rotatingQueryParams: [],
      title: "persisted".repeat(500),
    });
    const bg = loadBackground(chrome);
    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://fresh.example.com/top.mp4", blob: false }],
        title: "fresh title",
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 }
    );

    const findings = bg._videoFinds.get(tabId);
    const total = [...findings.frames.values()].reduce((sum, videos) => sum + videos.length, 0);
    assert.ok(findings.frames.size <= bg.MAX_VIDEO_FRAMES, "restored frames stay bounded");
    assert.ok(total <= bg.MAX_VIDEO_ITEMS, "restored entries stay bounded");
    assert.ok(findings.frames.has(0), "the top frame is retained");
    assert.ok(findings.frames.get(0).some((video) => video.src === "https://fresh.example.com/top.mp4"));
    assert.ok(findings.title.length <= bg.MAX_VIDEO_TITLE_LENGTH, "restored title stays bounded");
  });

  test("video report intake caps retained frames, entries, and titles", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 121;
    await L["tabs.onActivated"]({ tabId });

    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: Array.from({ length: bg.MAX_VIDEO_ITEMS * 4 }, (_, i) => ({
          src: `https://cdn.example.com/v/${i}.mp4`,
          blob: false,
        })),
        title: "x".repeat(bg.MAX_VIDEO_TITLE_LENGTH * 4),
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 }
    );

    for (let frameId = 1; frameId < bg.MAX_VIDEO_FRAMES + 10; frameId++) {
      await L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{ src: `https://cdn.example.com/frame-${frameId}.mp4`, blob: false }],
        },
        { tab: { id: tabId, url: "https://example.com/" }, frameId }
      );
    }

    const findings = bg._videoFinds.get(tabId);
    const total = [...findings.frames.values()].reduce((sum, videos) => sum + videos.length, 0);
    assert.ok(findings.frames.size <= bg.MAX_VIDEO_FRAMES, "frame IDs stay bounded");
    assert.ok(total <= bg.MAX_VIDEO_ITEMS, "DOM video entries stay bounded per tab");
    assert.ok(findings.title.length <= bg.MAX_VIDEO_TITLE_LENGTH, "page titles stay bounded");

    await bg._flushVideoFindsPersistence(tabId);
    const saved = chrome._session.get("videoFinds:v2:" + tabId);
    assert.ok(saved.frames.length <= bg.MAX_VIDEO_FRAMES, "persisted frame IDs stay bounded");
    assert.ok(
      saved.frames.reduce((sum, pair) => sum + pair[1].length, 0) <= bg.MAX_VIDEO_ITEMS,
      "persisted DOM entries stay bounded"
    );
  });

  test("video heights stay within the supported range at ingest, snapshot and restore", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const bg = loadBackground(chrome);
    const tabId = 1642;
    const source = "https://cdn.example.com/oversized-video.mp4";
    const sender = { tab: { id: tabId, url: "https://example.com/watch" }, frameId: 0 };

    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: source, blob: false, height: 12_000 }],
      },
      sender,
    );
    assert.equal(
      "height" in bg._videoFinds.get(tabId).frames.get(0)[0],
      false,
      "ingestion discards page-reported heights above 8640",
    );

    const finds = bg._videoFinds.get(tabId);
    finds.frames.set(0, [{ src: source, blob: false, height: 15_000 }]);
    const snapshot = bg.snapshotVideoFinds(finds);
    assert.equal(
      "height" in snapshot.frames[0][1][0],
      false,
      "snapshot serialization discards out-of-range stored values",
    );

    const restoreTabId = tabId + 1;
    chrome._session.set("videoFinds:v2:" + restoreTabId, {
      version: 3,
      frames: [[0, [{ src: source, blob: false, height: 20_000 }]]],
      observations: [],
      captions: [],
      sniffSequence: 0,
      retiredFrames: [],
      rotatingQueryParams: [],
      title: "height restore",
      savedAt: Date.now(),
    });
    await bg._restoreVideoFinds(restoreTabId);
    assert.equal(
      "height" in bg._videoFinds.get(restoreTabId).frames.get(0)[0],
      false,
      "restore validation discards out-of-range persisted values",
    );
  });

  test("video report ingestion accepts only absolute HTTP(S) sources", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 1640;
    const urls = [
      "https://cdn.example.com/https.mp4",
      "http://cdn.example.com/http.mp4",
      "ftp://cdn.example.com/ftp.mp4",
      "file:///tmp/local.mp4",
      "blob:https://example.com/src.mp4",
      "javascript:alert(1)",
      "//cdn.example.com/protocol-relative.mp4",
      "https://user:pass@cdn.example.com/credentials.mp4",
    ];

    await chrome._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [
          ...urls.map((src) => ({ src, blob: false })),
          {
            src: null,
            blob: true,
            blobUrl: "blob:https://example.com/player-identity",
          },
        ],
      },
      { tab: { id: tabId, url: "https://example.com/watch" }, frameId: 0 },
    );

    const videos = bg._videoFinds.get(tabId).frames.get(0);
    assert.deepEqual(
      videos.map((video) => video.src),
      [
        "https://cdn.example.com/https.mp4",
        "http://cdn.example.com/http.mp4",
        null,
      ],
      "non-HTTP(S), malformed, relative, and credentialed URLs are discarded",
    );
    assert.equal(
      videos[2].blobUrl,
      "blob:https://example.com/player-identity",
      "blob identity remains supported independently of handoff URLs",
    );
  });

  test("snapshot and restore reject non-HTTP video sources", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 1641;
    const invalidSources = [
      "ftp://cdn.example.com/ftp.mp4",
      "file:///tmp/local.mp4",
      "javascript:alert(1)",
      "//cdn.example.com/protocol-relative.mp4",
      "https://user:pass@cdn.example.com/credentials.mp4",
    ];
    const entries = [
      { src: "https://cdn.example.com/https.mp4", blob: false },
      { src: "http://cdn.example.com/http.mp4", blob: false },
      ...invalidSources.map((src) => ({ src, blob: false })),
      {
        src: null,
        blob: true,
        blobUrl: "blob:https://example.com/player-identity",
      },
    ];
    const finds = Object.fromEntries(bg.FRAME_MAP_KEYS.map((key) => [key, new Map()]));
    finds.frames.set(0, entries);
    finds.sniffSequence = 0;
    finds.title = "source validation";

    const snapshot = bg.snapshotVideoFinds(finds);
    assert.deepEqual(
      snapshot.frames[0][1].map((video) => video.src),
      [
        "https://cdn.example.com/https.mp4",
        "http://cdn.example.com/http.mp4",
        null,
      ],
      "snapshot serialization retains only valid HTTP(S) sources and supported blob identities",
    );
    assert.equal(snapshot.frames[0][1][2].blobUrl, "blob:https://example.com/player-identity");

    chrome._session.set("videoFinds:v2:" + tabId, {
      version: 3,
      frames: [[0, entries]],
      observations: [],
      captions: [],
      sniffSequence: 0,
      retiredFrames: [],
      rotatingQueryParams: [],
      title: "restore validation",
      savedAt: Date.now(),
    });
    await bg._restoreVideoFinds(tabId);
    const restoredFinds = bg._videoFinds.get(tabId);
    for (const key of bg.FRAME_MAP_KEYS) {
      assert.ok(restoredFinds[key] instanceof Map, `restored ${key} is a Map`);
    }
    const restored = restoredFinds.frames.get(0);
    assert.deepEqual(
      restored.map((video) => video.src),
      [
        "https://cdn.example.com/https.mp4",
        "http://cdn.example.com/http.mp4",
        null,
      ],
      "restoration applies the same URL validation as report ingestion",
    );
    assert.equal(restored[2].blobUrl, "blob:https://example.com/player-identity");
  });

  test("frames without videos do not consume the frame budget", async () => {
    // A page with ad and analytics iframes: every frame reports, but most
    // have no video. Those empty reports must not use up the frame budget,
    // or videos in later frames stop being detected.
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 161;
    await L["tabs.onActivated"]({ tabId });

    for (let frameId = 0; frameId < bg.MAX_VIDEO_FRAMES + 8; frameId++) {
      await L["runtime.onMessage"](
        { type: "grab-videos-detected", videos: [] },
        { tab: { id: tabId, url: "https://example.com/" }, frameId },
      );
    }
    assert.equal(
      bg._videoFinds.get(tabId).frames.size,
      0,
      "frames without videos are not tracked at all"
    );
    const lateFrame = bg.MAX_VIDEO_FRAMES + 9;
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/late.mp4", blob: false }],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: lateFrame },
    );

    const findings = bg._videoFinds.get(tabId);
    const late = findings.frames.get(lateFrame) || [];
    assert.deepEqual(
      late.map((video) => video.src),
      ["https://cdn.example.com/late.mp4"],
      "a video in a late frame is still detected"
    );
  });

  test("a new frame evicts the oldest frame when the frame budget is full", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 162;
    await L["tabs.onActivated"]({ tabId });

    // The top frame's video must survive every eviction.
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/top.mp4", blob: false }],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );
    for (let frameId = 1; frameId < bg.MAX_VIDEO_FRAMES; frameId++) {
      await L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{ src: `https://cdn.example.com/v/${frameId}.mp4`, blob: false }],
        },
        { tab: { id: tabId, url: "https://example.com/" }, frameId },
      );
    }
    const newest = bg.MAX_VIDEO_FRAMES;
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: `https://cdn.example.com/v/${newest}.mp4`, blob: false }],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: newest },
    );

    const findings = bg._videoFinds.get(tabId);
    assert.ok(findings.frames.size <= bg.MAX_VIDEO_FRAMES, "frame IDs stay bounded");
    const newestVideos = findings.frames.get(newest) || [];
    assert.deepEqual(
      newestVideos.map((video) => video.src),
      [`https://cdn.example.com/v/${newest}.mp4`],
      "the newest frame is detected even when the budget was full"
    );
    assert.equal(findings.frames.get(1), undefined, "the oldest frame was evicted");
    assert.deepEqual(
      (findings.frames.get(0) || []).map((video) => video.src),
      ["https://cdn.example.com/top.mp4"],
      "the top frame is never evicted"
    );
  });

  test("an empty report from a new frame leaves existing detections untouched", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 163;
    await L["tabs.onActivated"]({ tabId });

    const manifest = "https://cdn.example.com/one/master.m3u8";
    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 1, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://example.com/one",
      }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 1 },
    );
    // Fill the frame budget.
    for (let frameId = 2; frameId <= bg.MAX_VIDEO_FRAMES; frameId++) {
      await L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{ src: `https://cdn.example.com/v/${frameId}.mp4`, blob: false }],
        },
        { tab: { id: tabId, url: "https://example.com/" }, frameId },
      );
    }
    // An empty report from a frame nobody knows must evict nothing.
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 999 },
    );

    const findings = bg._videoFinds.get(tabId);
    assert.equal(
      (findings.frames.get(1) || []).length,
      1,
      "the detected video survives an empty report"
    );
    assert.deepEqual(
      findings.sniffedByFrame.get(1),
      [manifest],
      "the sniffed manifest survives an empty report"
    );
  });

  test("a new frame takes the room of an older frame when the item cap is full", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 164;
    await L["tabs.onActivated"]({ tabId });

    // The top frame holds nearly every item slot.
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: Array.from({ length: bg.MAX_VIDEO_ITEMS - 1 }, (_, i) => ({
          src: `https://cdn.example.com/top/${i}.mp4`, blob: false,
        })),
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );
    // One older frame holds the last slot.
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/old.mp4", blob: false }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 2 },
    );
    // A new frame must still be detected: the older frame yields its slot.
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/new.mp4", blob: false }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 3 },
    );

    const findings = bg._videoFinds.get(tabId);
    assert.deepEqual(
      (findings.frames.get(3) || []).map((video) => video.src),
      ["https://cdn.example.com/new.mp4"],
      "the new video is detected even though the item cap was full"
    );
    assert.equal(findings.frames.get(2), undefined, "the older frame yielded its slot");
  });

  test("a manifest sniffed before its report survives when the frame budget is full", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 165;
    await L["tabs.onActivated"]({ tabId });

    for (let frameId = 1; frameId <= bg.MAX_VIDEO_FRAMES; frameId++) {
      await L["webRequest.onResponseStarted"]({
        tabId, frameId, url: `https://cdn.example.com/${frameId}/master.m3u8`,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
      await L["runtime.onMessage"](
        { type: "grab-videos-detected", videos: [{
          src: null, blob: true, blobUrl: `blob:https://example.com/${frameId}`,
        }] },
        { tab: { id: tabId, url: "https://example.com/" }, frameId },
      );
    }
    // A new player fetches its manifest before its video element reports.
    const manifest = "https://cdn.example.com/new/master.m3u8";
    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 999, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://example.com/new",
      }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 999 },
    );

    assert.deepEqual(
      await bg.resolvedBlobVideoUrlForFrame(tabId, 999),
      manifest,
      "the blob video still resolves to its manifest"
    );
  });

  test("body-detected candidates for private literals are not stored", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    await L["runtime.onMessage"](
      {
        type: "grab-manifest-body-detected",
        kind: "hls",
        url: "http://127.0.0.1:9412/admin.m3u8",
      },
      { tab: { id: 21 }, frameId: 0 },
    );
    await tick();
    assert.equal(bg._videoFinds.has(21), false, "a forged loopback candidate is dropped");

    await L["runtime.onMessage"](
      {
        type: "grab-manifest-body-detected",
        kind: "hls",
        url: "https://cdn.example.com/s/stream.m3u8",
      },
      { tab: { id: 22 }, frameId: 0 },
    );
    await tick();
    assert.equal(bg._videoFinds.has(22), true, "a public candidate is still stored");
  });

  test("menu clicks on loopback and link-local rows warn and send nothing to Grab", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    await L["tabs.onActivated"]({ tabId: 7 });
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [
          { src: "http://127.0.0.1:8080/clip.mp4", blob: false },
          { src: "http://169.254.10.20/live.m3u8", blob: false },
        ],
      },
      { tab: { id: 7 } },
    );
    await tick();
    assert.ok(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideo:0"),
      "the loopback entry is listed",
    );
    assert.ok(
      chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideo:1"),
      "the link-local entry is listed",
    );

    chrome._calls.length = 0;
    await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: 7 });
    await L["menus.onClicked"]({ menuItemId: "grabVideo:1" }, { id: 7 });
    assert.equal(
      chrome._calls.some(([name]) => name === "handoff"),
      false,
      "loopback and link-local destinations are not forwarded",
    );
    const title = chrome._calls.find(([name, args]) =>
      name === "action.setTitle" &&
      args.tabId === 7 &&
      /local address cannot be sent to Grab/i.test(args.title),
    );
    assert.ok(title, "the originating tab explains why the menu selection was rejected");
    void bg;
  });

  test("a blob: video is paired with the tab's sniffed manifest", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;

    await L["tabs.onActivated"]({ tabId: 9 });
    L["webRequest.onResponseStarted"]({
      tabId: 9,
      url: "https://cdn.example.com/s/stream.m3u8",
      responseHeaders: [],
    });
    L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://example.com/uuid"
      }] },
      { tab: { id: 9 } }
    );
    await tick();

    await L["menus.onClicked"]({ menuItemId: "grabVideo:0" }, null);
    assert.ok(
      chrome._calls.some(
        ([n, url]) => n === "handoff" && url === "https://cdn.example.com/s/stream.m3u8"
      )
    );
  });

  test("blob-video menu survives a worker restart", async () => {
    const shared = {};
    const first = makeChrome({ session: chrome._session });
    const bg = loadBackground(first);
    await first._listeners["tabs.onActivated"]({ tabId: 9 });
    await first._listeners["webRequest.onResponseStarted"]({
      tabId: 9,
      url: "https://cdn.example.com/s/stream.m3u8",
      responseHeaders: [],
    });
    await first._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://example.com/uuid",
        title: "Player-specific title",
      }], title: "Live stream" },
      { tab: { id: 9 }, frameId: 0 }
    );
    await tick();
    await bg._flushVideoFindsPersistence(9);
    const saved = shared.session.get("videoFinds:v2:9");
    assert.ok(saved, "per-tab findings are persisted in session storage");
    assert.equal(saved.version, 3);
    assert.ok(saved.observations[0][1].some(([url, flags, kind]) =>
      url === "https://cdn.example.com/s/stream.m3u8" && (flags & 1) === 1 && kind === "hls"));
    assert.equal(saved.frames[0][1][0].blobUrl, "blob:https://example.com/uuid");

    const restarted = makeChrome({ session: chrome._session });
    restarted.tabs.query = (q, cb) => cb([{ id: 9 }]);
    const restartedBg = loadBackground(restarted);
    await restartedBg._restoreVideoFinds(9);
    assert.equal(
      restartedBg._videoFinds.get(9).frames.get(0)[0].title,
      "Player-specific title",
      "per-video title is restored before the next page report",
    );
    await restarted._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://example.com/uuid"
      }], title: "Live stream" },
      { tab: { id: 9 }, frameId: 0 }
    );
    await tick();
    assert.ok(
      restarted._calls.some(([name, id]) => name === "menus.create" && id === "grabVideo:0"),
      "the menu retains the stream URL after restart"
    );
    await restarted._listeners["menus.onClicked"]({ menuItemId: "grabVideo:0" }, { id: 9 });
    assert.ok(
      restarted._calls.some(([name, url]) => name === "handoff" && url === "https://cdn.example.com/s/stream.m3u8"),
      "the restored menu entry hands the manifest to Grab"
    );
  });



  test("anonymous blob reports remain separate and cannot be treated as one player", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 149;
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [
          { src: null, blob: true },
          { src: null, blob: true },
        ],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );

    const videos = bg._videoFinds.get(tabId).frames.get(0);
    assert.equal(videos.length, 2);
    assert.equal(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), null);
  });

  test("network manifests stay associated with their originating frame", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 141;
    const manifest = "https://cdn.example.com/frame-7/master.m3u8";
    await L["tabs.onActivated"]({ tabId });
    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 7, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://example.com/top"
      }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );
    assert.deepEqual(await videoUrlsForFrame(bg, tabId, 0), []);
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://embed.example.com/player"
      }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 7 },
    );
    assert.deepEqual(await videoUrlsForFrame(bg, tabId, 7), [manifest]);
    assert.deepEqual(await videoUrls(bg, tabId), [manifest]);
  });


  test("pause hides a blob manifest without discarding it, and resume restores it", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 145;
    const manifest = "https://cdn.example.com/session/master.m3u8";
    const video = {
      src: null, blob: true, blobUrl: "blob:https://example.com/first"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] },
      sender,
    );
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);

    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [], replaceFrame: true, lifecycle: "pause", lifecycleSource: "blob:https://example.com/first" },
      sender,
    );
    const finds = bg._videoFinds.get(tabId);
    assert.equal(finds.frames.has(0), false, "paused DOM snapshot is retired");
    assert.ok(finds.retiredFrames.has(0), "frame is marked retired");
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest], "manifest is retained");
    assert.deepEqual(await videoUrls(bg, tabId), [], "paused stream is hidden from the menu");

    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] },
      sender,
    );
    assert.equal(finds.retiredFrames.has(0), false, "resume clears the paused marker");
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);
    assert.deepEqual(await videoUrls(bg, tabId), [manifest]);
  });

  test("a new manifest sniff after a pause resumes a retired frame", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 146;
    const first = "https://cdn.example.com/old/master.m3u8";
    const second = "https://cdn.example.com/real/master.m3u8";
    const ad = { src: "https://ads.example.com/preroll.mp4", blob: false };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: first,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [ad] }, sender);
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [], replaceFrame: true, lifecycle: "pause", lifecycleSource: ad.src },
      sender,
    );
    const finds = bg._videoFinds.get(tabId);
    assert.ok(finds.retiredFrames.has(0));
    assert.deepEqual(await videoUrls(bg, tabId), [], "the paused ad frame is hidden");

    // The ad ended and the page starts its real stream. A manifest sniffed
    // after the pause is new evidence and must show without a DOM report.
    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: second,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    assert.equal(finds.retiredFrames.has(0), false, "the new manifest resumes the frame");
    assert.deepEqual(await videoUrls(bg, tabId), [second]);
  });

  test("a re-sniff of the same manifest path keeps the first request time and latest URL", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 188;
    const first = "https://cdn.example.com/player/master.m3u8?token=first";
    const refreshed = "https://cdn.example.com/player/master.m3u8?token=rotated";
    const firstSeenAt = Date.now() - 90_000;
    const video = {
      src: null,
      blob: true,
      blobUrl: "blob:https://example.com/refreshed",
      elementId: 31,
      loadStartedAt: Date.now(),
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: first, timeStamp: firstSeenAt,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] }, sender,
    );
    const finds = bg._videoFinds.get(tabId);
    const key = bg.videoUrlIdentityKey(first);
    const initialSequence = finds.sniffSequencesByFrame.get(0).get(key);
    assert.equal(finds.sniffFirstSeenByFrame.get(0).get(key), firstSeenAt);
    assert.equal(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), first);

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: refreshed, timeStamp: Date.now(),
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    assert.deepEqual(finds.sniffedByFrame.get(0), [refreshed]);
    assert.equal(finds.sniffTimesByFrame.get(0).get(key) > firstSeenAt, true);
    assert.equal(finds.sniffFirstSeenByFrame.get(0).get(key), firstSeenAt);
    assert.equal(finds.sniffSequencesByFrame.get(0).get(key), initialSequence);
    assert.equal(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), refreshed);

    await bg._persistVideoFinds(tabId);
    const restoredBg = loadBackground(makeChrome({ session: chrome._session }));
    await restoredBg._restoreVideoFinds(tabId);
    assert.equal(
      restoredBg._videoFinds.get(tabId).sniffFirstSeenByFrame.get(0).get(key),
      firstSeenAt,
    );
  });

  test("pause and resume of the same blob before the debounced report keeps the manifest", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 168;
    const manifest = "https://cdn.example.com/session/master.m3u8";
    const video = { src: null, blob: true, blobUrl: "blob:https://example.com/debounce" };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [video] }, sender);
    // pause then play within the 400 ms content-script debounce is represented
    // by one active report carrying the coalesced pause lifecycle.
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [video],
        replaceFrame: true,
        lifecycle: "pause",
        lifecycleSource: video.blobUrl,
        lifecycleAt: Date.now(),
      },
      sender,
    );
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);
    assert.equal(bg._videoFinds.get(tabId).retiredFrames.has(0), false);
  });

  test("pause and resume of the same blob after the debounced report keeps the manifest", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 169;
    const manifest = "https://cdn.example.com/session/master.m3u8";
    const video = { src: null, blob: true, blobUrl: "blob:https://example.com/delayed" };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [video] }, sender);
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "pause",
        lifecycleSource: video.blobUrl,
        lifecycleAt: Date.now(),
      },
      sender,
    );
    await new Promise((resolve) => setTimeout(resolve, 425));
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [video] }, sender);
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);
  });

  test("a repeated pause report preserves the already-paused blob manifest", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 157;
    const manifest = "https://cdn.example.com/session/master.m3u8";
    const video = {
      src: null, blob: true, blobUrl: "blob:https://example.com/repeated-pause"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };
    const pause = {
      type: "grab-videos-detected",
      videos: [],
      replaceFrame: true,
      lifecycle: "pause",
      lifecycleSource: video.blobUrl,
    };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [video] }, sender);
    await L["runtime.onMessage"](pause, sender);
    await L["runtime.onMessage"](pause, sender);

    const finds = bg._videoFinds.get(tabId);
    assert.equal(finds.retiredFrames.get(0).source, video.blobUrl);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest]);
    assert.deepEqual(await videoUrls(bg, tabId), []);
  });

  test("a coalesced pause report preserves the same still-active blob player", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 153;
    const manifest = "https://cdn.example.com/session/master.m3u8";
    const video = {
      src: null, blob: true, blobUrl: "blob:https://example.com/same-player"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] }, sender,
    );

    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video], replaceFrame: true, lifecycle: "pause", lifecycleSource: "blob:https://example.com/same-player" },
      sender,
    );
    const finds = bg._videoFinds.get(tabId);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest]);
    assert.equal(finds.retiredFrames.has(0), false, "the same active player is not left hidden");
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);
  });

  test("a pause in a multi-player frame does not retain ambiguous manifests", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 154;
    const pausedManifest = "https://cdn.example.com/paused/master.m3u8";
    const activeManifest = "https://cdn.example.com/active/master.m3u8";
    const pausedVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/paused"
    };
    const activeVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/active"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    for (const url of [pausedManifest, activeManifest]) {
      await L["webRequest.onResponseStarted"]({
        tabId, frameId: 0, url,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
    }
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [pausedVideo, activeVideo] }, sender,
    );
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [activeVideo],
        replaceFrame: true,
        lifecycle: "pause",
        lifecycleSource: pausedVideo.blobUrl,
      },
      sender,
    );

    const finds = bg._videoFinds.get(tabId);
    assert.deepEqual(finds.frames.get(0), [activeVideo]);
    assert.equal(finds.sniffedByFrame.has(0), false, "ambiguous frame manifests are discarded");
    assert.equal(finds.retiredFrames.has(0), false);
  });

  test("ambiguous multi-player lifecycle reports keep remaining active players visible", async () => {
    for (const lifecycle of ["pause", "ended", "reset"]) {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const L = chrome._listeners;
      const tabId = 755;
      const pausedVideo = {
        src: null,
        blob: true,
        blobUrl: "blob:https://example.com/paused-" + lifecycle,
        elementId: 900_000_001,
      };
      const activeVideo = {
        src: null,
        blob: true,
        blobUrl: "blob:https://example.com/active-" + lifecycle,
        elementId: 900_000_002,
      };
      const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

      await L["runtime.onMessage"](
        { type: "grab-videos-detected", videos: [pausedVideo, activeVideo] },
        sender,
      );
      await L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [activeVideo],
          replaceFrame: true,
          lifecycle,
        },
        sender,
      );

      const finds = bg._videoFinds.get(tabId);
      assert.deepEqual(finds.frames.get(0), [activeVideo], lifecycle);
      assert.equal(
        finds.retiredFrames.has(0),
        false,
        lifecycle + " from an unknown player must not hide its active peer",
      );
    }
  });

  test("an unrelated video reset does not clear the sole active blob player's manifest", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 155;
    const manifest = "https://cdn.example.com/session/master.m3u8";
    const blobVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/main-player"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [blobVideo] }, sender);
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [blobVideo],
        replaceFrame: true,
        lifecycle: "reset",
        lifecycleSource: "https://cdn.example.com/preview-ad.mp4",
      },
      sender,
    );

    const finds = bg._videoFinds.get(tabId);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest]);
    assert.deepEqual(finds.frames.get(0), [blobVideo]);
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);
  });

  test("a source reset still clears retained frame manifests", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 150;
    const manifest = "https://cdn.example.com/session/master.m3u8";
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://example.com/first"
      }] },
      sender,
    );
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [], replaceFrame: true, lifecycle: "pause", lifecycleSource: "blob:https://example.com/first" },
      sender,
    );
    assert.deepEqual(bg._videoFinds.get(tabId).sniffedByFrame.get(0), [manifest]);

    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [], replaceFrame: true, lifecycle: "reset", lifecycleSource: "blob:https://example.com/first" },
      sender,
    );
    const finds = bg._videoFinds.get(tabId);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest]);
    assert.ok(finds.retiredFrames.has(0), "reset retains observations but retires the frame");
    assert.deepEqual(await videoUrls(bg, tabId), []);
  });

  test("paused frame markers remain within the shared frame budget", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 152;
    const sender = { tab: { id: tabId, url: "https://example.com/" } };

    for (let frameId = 0; frameId <= bg.MAX_VIDEO_FRAMES + 2; frameId += 1) {
      const source = `blob:https://example.com/player-${frameId}`;
      const frameSender = { ...sender, frameId };
      await L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{ src: null, blob: true, blobUrl: source }],
        },
        frameSender,
      );
      await L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [],
          replaceFrame: true,
          lifecycle: "pause",
          lifecycleSource: source,
        },
        frameSender,
      );
    }

    const finds = bg._videoFinds.get(tabId);
    assert.equal(finds.retiredFrames.size, bg.MAX_VIDEO_FRAMES);
    assert.ok(finds.retiredFrames.has(0), "the top frame remains tracked");
    assert.ok(finds.retiredFrames.has(bg.MAX_VIDEO_FRAMES + 2), "the newest frame is retained");
    assert.ok(!finds.retiredFrames.has(1), "the oldest non-top frame is evicted");
  });

  test("a different blob URL without a new manifest retains the previous stream candidate", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 156;
    const manifest = "https://cdn.example.com/old/master.m3u8";
    const oldVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/old-player"
    };
    const newVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/new-player"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [oldVideo] }, sender,
    );
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "pause",
        lifecycleSource: oldVideo.blobUrl,
      },
      sender,
    );
    assert.deepEqual(bg._videoFinds.get(tabId).sniffedByFrame.get(0), [manifest]);

    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [newVideo] }, sender,
    );
    const finds = bg._videoFinds.get(tabId);
    assert.equal(finds.retiredFrames.has(0), false);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest]);
    assert.deepEqual(await videoUrls(bg, tabId), [manifest]);
  });

  test("paused blob manifest state survives a worker restart and resumes cleanly", async () => {
    const shared = {};
    const tabId = 151;
    const manifest = "https://cdn.example.com/session/master.m3u8";
    const video = {
      src: null, blob: true, blobUrl: "blob:https://example.com/first"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };
    const first = makeChrome({ session: chrome._session });
    const bg = loadBackground(first);

    await first._listeners["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await first._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] }, sender,
    );
    await first._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [], replaceFrame: true, lifecycle: "pause", lifecycleSource: "blob:https://example.com/first" },
      sender,
    );
    await tick();
    await bg._flushVideoFindsPersistence(tabId);
    const saved = shared.session.get("videoFinds:v2:" + tabId);
    assert.deepEqual(saved.retiredFrames.map(([frameId, retired]) => [
      frameId, retired.source, retired.retiredAtSeq,
    ]), [[0, video.blobUrl, saved.sniffSequence]]);
    assert.ok(saved.observations[0][1].some(([url, flags]) =>
      url === manifest && (flags & 1) === 1));

    const restarted = makeChrome({ session: chrome._session });
    const restartedBg = loadBackground(restarted);
    await restartedBg._restoreVideoFinds(tabId);
    assert.equal(restartedBg._videoFinds.get(tabId).retiredFrames.get(0).source, video.blobUrl);
    assert.deepEqual(await videoUrls(restartedBg, tabId), []);

    await restarted._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] }, sender,
    );
    assert.deepEqual(await videoUrls(restartedBg, tabId), [manifest]);
  });

  test("reset with no new manifest keeps the previous manifest for a reattached blob", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 160;
    const manifest = "https://cdn.example.com/old/master.m3u8";
    const oldVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/old"
    };
    const newVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/reattached"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };
    const resetAt = Date.now();

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest, timeStamp: resetAt - 100,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [oldVideo] }, sender);
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "reset",
        lifecycleSource: oldVideo.blobUrl,
        lifecycleAt: resetAt,
      },
      sender,
    );

    assert.deepEqual(await videoUrls(bg, tabId), []);
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [newVideo] }, sender,
    );
    assert.equal(bg._videoFinds.get(tabId).retiredFrames.has(0), false);
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);
  });

  test("reset drops pre-reset manifest but keeps a manifest sniffed before the new blob reports", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 161;
    const oldManifest = "https://cdn.example.com/old/master.m3u8";
    const newManifest = "https://cdn.example.com/new/master.m3u8";
    const oldVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/old"
    };
    const newVideo = {
      src: null, blob: true, blobUrl: "blob:https://example.com/new"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: oldManifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [oldVideo] }, sender);
    const resetAt = Date.now();
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "reset",
        lifecycleSource: oldVideo.blobUrl,
        lifecycleAt: resetAt,
      },
      sender,
    );

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: newManifest, timeStamp: resetAt + 25,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [newVideo] }, sender,
    );
    assert.deepEqual(bg._videoFinds.get(tabId).sniffedByFrame.get(0), [newManifest]);
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), newManifest);
  });

  test("pause A, sniff B, then play B keeps B and drops A", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 162;
    const manifestA = "https://cdn.example.com/a/master.m3u8";
    const manifestB = "https://cdn.example.com/b/master.m3u8";
    const videoA = { src: null, blob: true, blobUrl: "blob:https://example.com/player-a" };
    const videoB = { src: null, blob: true, blobUrl: "blob:https://example.com/player-b" };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifestA, timeStamp: Date.now() - 100,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [videoA] }, sender);

    const pauseAt = Date.now();
    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifestB, timeStamp: pauseAt + 25,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "pause",
        lifecycleSource: videoA.blobUrl,
        lifecycleAt: pauseAt,
      },
      sender,
    );
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [videoB] }, sender);

    assert.deepEqual(bg._videoFinds.get(tabId).sniffedByFrame.get(0), [manifestB]);
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifestB);
  });

  test("media sniff upserts by identity and drops whole-file status for partial responses", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 166;
    const frameId = 0;
    const baseUrl = "https://cdn.example.com/video/full.mp4";
    const observations = ["one", "two", "three", "four"].map((token, index) => ({
      url: baseUrl + "?token=" + token,
      timeStamp: 1_000 + index,
      statusCode: 200,
      responseHeaders: [
        { name: "content-type", value: "video/mp4" },
        { name: "content-length", value: "8388608" },
      ],
    }));

    for (const observation of observations) {
      await chrome._listeners["webRequest.onResponseStarted"]({
        tabId,
        frameId,
        ...observation,
      });
    }

    const finds = bg._videoFinds.get(tabId);
    const latestUrl = observations.at(-1).url;
    const identity = bg.videoUrlIdentityKey(latestUrl, finds, frameId);
    assert.deepEqual(finds.mediaByFrame.get(frameId), [latestUrl]);
    assert.deepEqual(finds.wholeMediaByFrame.get(frameId), [latestUrl]);
    assert.equal(finds.mediaSizesByFrame.get(frameId).get(identity), 8 * 1024 * 1024);
    assert.equal(finds.sniffSequencesByFrame.get(frameId).size, 1);

    const partialUrl = baseUrl + "?token=partial";
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId,
      url: partialUrl,
      timeStamp: 2_000,
      statusCode: 206,
      responseHeaders: [
        { name: "content-type", value: "video/mp4" },
        { name: "content-length", value: "1024" },
        { name: "content-range", value: "bytes 0-1023/8388608" },
      ],
    });

    assert.deepEqual(
      finds.mediaByFrame.get(frameId),
      [partialUrl],
      "the newest URL replaces the prior entry with the same identity",
    );
    assert.equal(finds.wholeMediaByFrame.has(frameId), false);
    assert.equal(finds.mediaSizesByFrame.has(frameId), false);
    assert.equal(
      finds.sniffSequencesByFrame.get(frameId).size,
      1,
      "a URL refresh does not allocate a new observation sequence",
    );
  });

  test("60 mp4 media sniffs cannot evict the manifest and remain in a bounded ring", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 163;
    const manifest = "https://cdn.example.com/live/master.m3u8";
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    for (let i = 0; i < 60; i += 1) {
      await L["webRequest.onResponseStarted"]({
        tabId,
        frameId: 0,
        url: `https://cdn.example.com/live/segment-${i}.mp4`,
        responseHeaders: [{ name: "content-type", value: "video/mp4" }],
      });
    }

    const finds = bg._videoFinds.get(tabId);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest]);
    assert.equal(finds.mediaByFrame.get(0).length, 8);
    assert.equal(finds.sniffSequence, 61);
  });

  test("retired frame markers expire and remove only pre-retirement observations", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 164;
    const oldManifest = "https://cdn.example.com/old/master.m3u8";
    const newManifest = "https://cdn.example.com/new/master.m3u8";
    const video = {
      src: null, blob: true, blobUrl: "blob:https://example.com/old"
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: oldManifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [video] }, sender);
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "reset",
        lifecycleSource: video.blobUrl,
        lifecycleAt: Date.now(),
      },
      sender,
    );
    const finds = bg._videoFinds.get(tabId);
    const retired = finds.retiredFrames.get(0);
    finds.retiredFrames.set(0, { ...retired, retiredAt: Date.now() - 6 * 60 * 1000 });
    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: newManifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    assert.equal(finds.retiredFrames.has(0), true,
      "expired retirement metadata is kept until a new video report arrives");
    assert.equal(finds.retiredFrames.get(0).expired, true);
    assert.deepEqual(finds.sniffedByFrame.get(0), [oldManifest, newManifest]);

    const replacement = {
      src: null, blob: true, blobUrl: "blob:https://example.com/replacement",
    };
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [replacement] },
      sender,
    );
    assert.equal(finds.retiredFrames.has(0), false);
    assert.deepEqual(finds.sniffedByFrame.get(0), [newManifest]);
  });

  test("a same-blob resume after more than five minutes keeps its manifest", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 170;
    const manifest = "https://cdn.example.com/live/master.m3u8";
    const video = { src: null, blob: true, blobUrl: "blob:https://example.com/expired" };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] }, sender,
    );
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "pause",
        lifecycleSource: video.blobUrl,
        lifecycleAt: Date.now(),
      },
      sender,
    );

    const finds = bg._videoFinds.get(tabId);
    finds.retiredFrames.get(0).retiredAt = Date.now() - 6 * 60 * 1000;
    assert.deepEqual(await videoUrls(bg, tabId), [],
      "the paused video remains hidden after expiry");
    assert.equal(finds.retiredFrames.get(0).expired, true);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifest],
      "the manifest is retained while identity is unknown");

    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] }, sender,
    );
    assert.equal(finds.retiredFrames.has(0), false);
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);
    assert.deepEqual(await videoUrls(bg, tabId), [manifest]);
  });

  test("a lone blob player resolves its master when the rendition is fetched within the tie window", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 191;
    const master =
      "https://cdn1.cdn-video.xyz/hls2/02/00085/abc_,l,n,h,x,.urlset/master.m3u8?t=tok&s=1";
    const variant =
      "https://cdn1.cdn-video.xyz/hls2/02/00085/abc_n/index-v1-a1.m3u8?t=tok&s=1";
    const t0 = Date.now();
    for (const [url, timeStamp] of [
      [master, t0],
      [variant, t0 + 100],
    ]) {
      await L["webRequest.onResponseStarted"]({
        tabId, frameId: 0, url, timeStamp,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
    }
    const video = {
      src: null, blob: true, blobUrl: "blob:https://embed.example/player",
      elementId: 7, loadStartedAt: t0 + 300,
    };
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] },
      { tab: { id: tabId, url: "https://example.com/watch" }, frameId: 0 },
    );
    assert.equal(
      await bg.resolvedBlobVideoUrlForFrame(tabId, 0),
      master,
      "master fetched back-to-back with its rendition must resolve to the master, not null",
    );
  });

  test("a lone blob player resolves an index/main-named master within the tie window", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    for (const [tabId, master, variant] of [
      [
        192,
        "https://cdn.example.com/hls2/index.m3u8?t=tok",
        "https://cdn.example.com/hls2/720p.m3u8?t=tok",
      ],
      [
        193,
        "https://cdn.example.com/hls2/m%61in.m3u8?t=tok",
        "https://cdn.example.com/hls2/480p.m3u8?t=tok",
      ],
    ]) {
      const t0 = Date.now();
      for (const [url, timeStamp] of [[master, t0], [variant, t0 + 100]]) {
        await L["webRequest.onResponseStarted"]({
          tabId, frameId: 0, url, timeStamp,
          responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
        });
      }
      const video = {
        src: null, blob: true, blobUrl: `blob:https://embed.example/player-${tabId}`,
        elementId: 7, loadStartedAt: t0 + 300,
      };
      await L["runtime.onMessage"](
        { type: "grab-videos-detected", videos: [video] },
        { tab: { id: tabId, url: "https://example.com/watch" }, frameId: 0 },
      );
      assert.equal(
        await bg.resolvedBlobVideoUrlForFrame(tabId, 0),
        master,
        "an index/main-named master fetched back-to-back with its rendition must win the tie",
      );
    }
  });

  test("pausing one player preserves the uniquely attributed manifest of another active player", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 189;
    const now = Date.now();
    const manifestA = "https://cdn.example.com/player-a/master.m3u8";
    const manifestB = "https://cdn.example.com/player-b/master.m3u8";
    const pathKey = (url) => {
      const parsed = new URL(url);
      return parsed.origin + parsed.pathname;
    };
    const videoA = {
      src: null, blob: true, blobUrl: "blob:https://example.com/player-a",
      elementId: 41, loadStartedAt: now - 3_000,
    };
    const videoB = {
      src: null, blob: true, blobUrl: "blob:https://example.com/player-b",
      elementId: 42, loadStartedAt: now - 1_000,
    };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    for (const [url, timeStamp] of [
      [manifestA, now - 2_900],
      [manifestB, now - 900],
    ]) {
      await L["webRequest.onResponseStarted"]({
        tabId, frameId: 0, url, timeStamp,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
    }
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [videoA, videoB] }, sender,
    );
    const beforePause = bg._videoFinds.get(tabId);
    const previousVideos = beforePause.frames.get(0);
    const firstSeen = beforePause.sniffFirstSeenByFrame.get(0);
    assert.equal(firstSeen.get(pathKey(manifestA)), now - 2_900);
    assert.equal(firstSeen.get(pathKey(manifestB)), now - 900);
    assert.deepEqual(
      bg.attributedManifestUrlsForVideo(
        previousVideos, previousVideos[0], [manifestA],
        beforePause.sniffTimesByFrame.get(0), firstSeen,
      ),
      [manifestA],
    );
    assert.deepEqual(
      bg.attributedManifestUrlsForVideo(
        previousVideos, previousVideos[1], [manifestB],
        beforePause.sniffTimesByFrame.get(0), firstSeen,
      ),
      [manifestB],
    );
    assert.deepEqual(
      [...bg.preservedSniffsForOtherPlayers(
        beforePause, 0,
        { source: videoA.blobUrl, previousVideos },
        [previousVideos[1]],
      )],
      [pathKey(manifestB)],
    );
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [videoB],
        replaceFrame: true,
        lifecycle: "pause",
        lifecycleSource: videoA.blobUrl,
        lifecycleAt: now,
      },
      sender,
    );

    const finds = bg._videoFinds.get(tabId);
    assert.deepEqual(finds.frames.get(0), [videoB]);
    assert.equal(finds.retiredFrames.has(0), false);
    assert.deepEqual(finds.sniffedByFrame.get(0), [manifestB]);
    assert.deepEqual(await bg.resolvedBlobVideoUrlForFrame(tabId, 0, finds.frames.get(0)[0]), manifestB);
  });

  test("pause with multiple active videos deliberately drops ambiguous retained manifests", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 165;
    const manifest = "https://cdn.example.com/ambiguous/master.m3u8";
    const videoA = { src: null, blob: true, blobUrl: "blob:https://example.com/a" };
    const videoB = { src: null, blob: true, blobUrl: "blob:https://example.com/b" };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [videoA, videoB] }, sender,
    );
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "pause",
        lifecycleSource: videoA.blobUrl,
      },
      sender,
    );
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [videoB] }, sender,
    );

    assert.equal(bg._videoFinds.get(tabId).sniffedByFrame.has(0), false);
    assert.deepEqual(await videoUrls(bg, tabId), []);
  });

  test("compact snapshot restore reserves the shared manifest budget for frame zero", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 1761;
    const observations = [];
    let sequence = 0;

    for (const frameId of [1, 2, 3]) {
      const records = Array.from({ length: 20 }, (_, index) => {
        const url = `https://cdn.example.com/frame-${frameId}/manifest-${index}.m3u8`;
        sequence += 1;
        const observedAt = 1_700_000_000_000 + sequence;
        return [url, 1, "hls", sequence, observedAt, observedAt, 0];
      });
      observations.push([frameId, records]);
    }

    const topFrameManifest = "https://cdn.example.com/top/master.m3u8";
    sequence += 1;
    const topFrameAt = 1_700_000_000_000 + sequence;
    observations.push([0, [[topFrameManifest, 1, "hls", sequence, topFrameAt, topFrameAt, 0]]]);

    chrome._session.set(`videoFinds:v2:${tabId}`, {
      version: 3,
      frames: [],
      observations,
      captions: [],
      sniffSequence: sequence,
      retiredFrames: [],
      rotatingQueryParams: [],
      title: "Top frame",
      savedAt: Date.now(),
    });

    await bg._restoreVideoFinds(tabId);

    const finds = bg._videoFinds.get(tabId);
    assert.deepEqual(
      finds.sniffedByFrame.get(0),
      [topFrameManifest],
      "frame zero must retain its manifest even when child frames fill the shared restore budget",
    );
  });

  test("snapshot creation reserves the shared manifest budget for frame zero", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 1763;
    const frames = [
      [5, 20],
      [6, 20],
      [7, 20],
      [0, 5],
    ];
    let sequence = 0;

    for (const [frameId, count] of frames) {
      for (let index = 0; index < count; index += 1) {
        sequence += 1;
        await chrome._listeners["webRequest.onResponseStarted"]({
          tabId,
          frameId,
          url: `https://cdn.example.com/frame-${frameId}/manifest-${index}.m3u8`,
          timeStamp: 1_700_000_000_000 + sequence,
          responseHeaders: [
            { name: "content-type", value: "application/vnd.apple.mpegurl" },
          ],
        });
      }
    }

    const finds = bg._videoFinds.get(tabId);
    const snapshot = bg.snapshotVideoFinds(finds);
    const frameZero = snapshot.observations.find(([frameId]) => frameId === 0);

    assert.ok(frameZero, "the top-frame manifests must survive snapshot creation");
    assert.equal(frameZero[1].length, 5, "all top-frame manifests fit ahead of child frames");
    assert.equal(
      snapshot.observations.reduce((total, [, records]) => total + records.length, 0),
      bg.MAX_VIDEO_ITEMS,
      "the shared manifest budget remains capped",
    );
    assert.deepEqual(
      snapshot.observations.map(([frameId]) => frameId),
      [0, 5, 6, 7],
      "frame zero is serialized first while child-frame insertion order stays stable",
    );
  });

  test("retired previous videos share one aggregate budget across frames", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const bg = loadBackground(chrome);
    const listener = chrome._listeners["runtime.onMessage"];
    const tabId = 1762;
    const sender = (frameId) => ({
      tab: { id: tabId, url: "https://example.com/" },
      frameId,
    });

    for (let frameId = 1; frameId <= 4; frameId += 1) {
      const videos = Array.from({ length: 20 }, (_, index) => ({
        src: `https://cdn.example.com/retired/frame-${frameId}/video-${index}.mp4`,
        blob: false,
      }));
      await listener({ type: "grab-videos-detected", videos }, sender(frameId));
      await listener(
        { type: "grab-videos-detected", videos: [], replaceFrame: true, lifecycle: "reset" },
        sender(frameId),
      );
    }

    const retainedCount = (finds) =>
      [...finds.retiredFrames.values()].reduce(
        (total, retired) => total + retired.previousVideos.length,
        0,
      );
    const liveFinds = bg._videoFinds.get(tabId);
    assert.equal(
      retainedCount(liveFinds),
      bg.MAX_VIDEO_ITEMS,
      "retired previousVideos must share the tab-wide budget without wasting available slots",
    );
    assert.equal(
      liveFinds.retiredFrames.get(4).previousVideos.length,
      20,
      "the newest retired frame keeps its full context when older frames exceed the budget",
    );

    await bg._persistVideoFinds(tabId);
    const restartedChrome = makeChrome({ session: chrome._session });
    restartedChrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const restarted = loadBackground(restartedChrome);
    await restarted._restoreVideoFinds(tabId);
    const restoredFinds = restarted._videoFinds.get(tabId);
    assert.equal(
      retainedCount(restoredFinds),
      bg.MAX_VIDEO_ITEMS,
      "the aggregate bound must hold after restoring persisted retired frames",
    );
    assert.equal(
      restoredFinds.retiredFrames.get(4).previousVideos.length,
      20,
      "the newest retired frame keeps its full context after restoring",
    );
  });


  test("retirement marker and sequence/time maps survive compact restore", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 166;
    const manifest = "https://cdn.example.com/old/master.m3u8";
    const video = { src: null, blob: true, blobUrl: "blob:https://example.com/old" };
    const sender = { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 };
    const sniffAt = Date.now() - 100;
    const pauseAt = Date.now();

    await L["webRequest.onResponseStarted"]({
      tabId, frameId: 0, url: manifest, timeStamp: sniffAt,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await L["runtime.onMessage"]({ type: "grab-videos-detected", videos: [video] }, sender);
    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [],
        replaceFrame: true,
        lifecycle: "reset",
        lifecycleSource: video.blobUrl,
        lifecycleAt: pauseAt,
      },
      sender,
    );
    await bg._persistVideoFinds(tabId);

    const saved = shared.session.get("videoFinds:v2:" + tabId);
    assert.equal(saved.sniffSequence, 1);
    assert.deepEqual(saved.retiredFrames.map(([frameId, retired]) => [
      frameId, retired.source, retired.retiredAtSeq,
    ]), [[0, video.blobUrl, 1]]);
    const savedObservation = saved.observations[0][1].find(([url]) =>
      url === "https://cdn.example.com/old/master.m3u8");
    assert.deepEqual(savedObservation.slice(3, 6), [1, sniffAt, sniffAt]);
    assert.deepEqual(saved.retiredFrames[0][1].previousVideos, [video]);

    const restoredChrome = makeChrome({ session: chrome._session });
    const restoredBg = loadBackground(restoredChrome);
    await restoredBg._restoreVideoFinds(tabId);
    const restored = restoredBg._videoFinds.get(tabId);
    assert.equal(restored.sniffSequence, 1);
    assert.equal(restored.retiredFrames.get(0).retiredAtSeq, 1);
    assert.equal(restored.sniffTimesByFrame.get(0).get("https://cdn.example.com/old/master.m3u8"), sniffAt);
    assert.deepEqual(await videoUrls(restoredBg, tabId), []);
    await restoredChrome._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [video] }, sender,
    );
    assert.equal(restored.retiredFrames.has(0), false);
    assert.deepEqual(await restoredBg.resolvedBlobVideoUrlForFrame(tabId, 0), manifest);

  });

  test("per-element identity and load-start timing survive a session round trip", async () => {
    const shared = {};
    const first = makeChrome({ session: chrome._session });
    const firstBg = loadBackground(first);
    const tabId = 172;
    const sniffedAt = Date.now() - 500;
    const video = {
      src: null,
      blob: true,
      blobUrl: "blob:https://example.com/player",
      elementId: 12,
      loadStartedAt: sniffedAt + 100,
    };
    await first._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId: 0,
      url: "https://cdn.example.com/player/master.m3u8",
      timeStamp: sniffedAt,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await first._listeners["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [video],
      },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );
    await firstBg._persistVideoFinds(tabId);

    const saved = shared.session.get("videoFinds:v2:" + tabId);
    assert.equal(saved.frames[0][1][0].elementId, 12);
    assert.equal(saved.frames[0][1][0].loadStartedAt, video.loadStartedAt);

    const restoredChrome = makeChrome({ session: chrome._session });
    const restoredBg = loadBackground(restoredChrome);
    await restoredBg._restoreVideoFinds(tabId);
    const restoredVideo = restoredBg._videoFinds.get(tabId).frames.get(0)[0];
    assert.equal(restoredVideo.elementId, 12);
    assert.equal(restoredVideo.loadStartedAt, video.loadStartedAt);
    assert.equal(
      await restoredBg.resolvedBlobVideoUrlForFrame(tabId, 0),
      "https://cdn.example.com/player/master.m3u8",
    );
  });

  test("multiple players expose separate network candidates without guessing an element match", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 142;
    const manifests = [
      "https://cdn.example.com/a/master.m3u8",
      "https://cdn.example.com/b/master.m3u8",
    ];
    await L["tabs.onActivated"]({ tabId });
    for (const url of manifests) {
      await L["webRequest.onResponseStarted"]({ tabId, frameId: 0, url, responseHeaders: [] });
    }
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [
        { src: null, blob: true, blobUrl: "blob:https://example.com/one" },
        { src: null, blob: true, blobUrl: "blob:https://example.com/two" },
      ] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );
    assert.deepEqual(
      await videoUrlsForFrame(bg, tabId, 0),
      [],
      "element-specific resolution remains conservative with multiple players",
    );
    assert.deepEqual(
      await videoUrls(bg, tabId),
      [],
      "frame-level manifests are not guessed across multiple active elements without timing metadata",
    );
  });

  test("one blob player collapses unrelated manifests to one best candidate", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 143;
    await L["tabs.onActivated"]({ tabId });
    for (const url of ["https://cdn.example.com/a/master.m3u8", "https://cdn.example.com/b/master.m3u8"]) {
      await L["webRequest.onResponseStarted"]({ tabId, frameId: 0, url, responseHeaders: [] });
    }
    await L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{
        src: null, blob: true, blobUrl: "blob:https://example.com/player"
      }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 0 },
    );
    assert.equal(
      await bg.resolvedBlobVideoUrlForFrame(tabId, 0),
      "https://cdn.example.com/a/master.m3u8",
    );
  });

  test("blob identity and frame-scoped manifests survive worker restart", async () => {
    const shared = {};
    const first = makeChrome({ session: chrome._session });
    const firstBg = loadBackground(first);
    const tabId = 144;
    const blobUrl = "blob:https://embed.example.com/frame";
    const manifest = "https://cdn.example.com/embed/master.m3u8";
    await first._listeners["webRequest.onResponseStarted"]({ tabId, frameId: 9, url: manifest, responseHeaders: [] });
    await first._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: null, blob: true, blobUrl }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 9 },
    );
    await firstBg._flushVideoFindsPersistence(tabId);
    const saved = shared.session.get("videoFinds:v2:" + tabId);
    assert.ok(saved);
    assert.equal(saved.version, 3);
    assert.equal(saved.frames.find(([id]) => id === 9)[1][0].blobUrl, blobUrl);

    const restarted = makeChrome({ session: chrome._session });
    const bg = loadBackground(restarted);
    await restarted._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: null, blob: true, blobUrl }] },
      { tab: { id: tabId, url: "https://example.com/" }, frameId: 9 },
    );
    assert.equal(await bg.resolvedBlobVideoUrlForFrame(tabId, 9), manifest);
  });


  test("disabling detection clears obsolete snapshot keys from inactive tabs", async () => {
    const shared = {
      session: new Map([
        ["videoFinds:99", { frames: [], sniffed: [] }],
        ["videoFinds:v2:100", {
          version: 2, frames: [], sniffedFrames: [], kindsFrames: [], title: ""
        }],
      ]),
    };
    const chrome = makeChrome({ session: chrome._session });
    loadBackground(chrome);
    await chrome._listeners["storage.onChanged"](
      { detectVideos: { newValue: false } },
      "sync",
    );
    await tick();
    assert.equal(shared.session.has("videoFinds:99"), false);
    assert.equal(shared.session.has("videoFinds:v2:100"), false);
  });

  test("video reports before settings load are dropped when detection is stored off", async () => {
    const chrome = makeChrome({ syncSettings: { detectVideos: false } });
    const bg = loadBackground(chrome);
    const tabId = 418;
    await chrome._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/movie.mp4", blob: false }] },
      { tab: { id: tabId } },
    );
    assert.equal(bg._videoFinds.has(tabId), false);
  });

  test("detection off stays silent", async () => {
    const chrome = makeChrome({ syncSettings: { detectVideos: false } });
    loadBackground(chrome);
    const L = chrome._listeners;
    await L["storage.onChanged"]({ detectVideos: { newValue: false } }, "sync");

    await L["tabs.onActivated"]({ tabId: 5 });
    L["webRequest.onResponseStarted"]({
      tabId: 5,
      url: "https://cdn.example.com/s/stream.m3u8",
      responseHeaders: [],
    });
    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }],
      },
      { tab: { id: 5 } }
    );
    await tick();

    assert.equal(
      chrome._calls.some(([n, id]) => n === "menus.create" && String(id).startsWith("grabVideo")),
      false
    );
    assert.equal(
      chrome._calls.some(([n, arg]) => n === "action.setBadgeText" && arg.text !== ""),
      false
    );
  });

  test("video report parked in restore records nothing after detection is turned off", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const resolvers = [];
    chrome.storage.session.get = () =>
      new Promise((resolve) => { resolvers.push(() => resolve({})); });

    const reported = L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }],
      },
      { tab: { id: 5 } },
    );
    await tick();
    await L["storage.onChanged"]({ detectVideos: { newValue: false } }, "sync");
    for (const release of resolvers) release();
    await reported;
    await tick();
    assert.equal(bg._videoFinds.has(5), false, "the opt-out clear is not undone");
  });

  test("sniffed response parked in restore records nothing after detection is turned off", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const resolvers = [];
    chrome.storage.session.get = () =>
      new Promise((resolve) => { resolvers.push(() => resolve({})); });

    const sniffed = L["webRequest.onResponseStarted"]({
      tabId: 6,
      frameId: 0,
      url: "https://cdn.example.com/s/stream.m3u8",
      statusCode: 200,
      timeStamp: 7000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await tick();
    await L["storage.onChanged"]({ detectVideos: { newValue: false } }, "sync");
    for (const release of resolvers) release();
    await sniffed;
    await tick();
    assert.equal(bg._videoFinds.has(6), false, "the opt-out clear is not undone");
  });

  test("manifest-body candidate parked in restore records nothing after detection is turned off", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const resolvers = [];
    chrome.storage.session.get = () =>
      new Promise((resolve) => { resolvers.push(() => resolve({})); });

    const reported = L["runtime.onMessage"](
      {
        type: "grab-manifest-body-detected",
        kind: "hls",
        url: "https://cdn.example.com/s/stream.m3u8",
      },
      { tab: { id: 7 }, frameId: 0 },
    );
    await tick();
    await L["storage.onChanged"]({ detectVideos: { newValue: false } }, "sync");
    for (const release of resolvers) release();
    await reported;
    await tick();
    assert.equal(bg._videoFinds.has(7), false, "the opt-out clear is not undone");
  });

  test("a same-URL reload keeps the tab's detected streams", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    await L["tabs.onActivated"]({ tabId: 6 });
    await L["webRequest.onResponseStarted"]({
      tabId: 6,
      url: "https://cdn.example.com/s/stream.m3u8",
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await tick();
    assert.ok(bg._videoFinds.has(6), "the manifest was recorded before the reload");

    // A site-initiated reload of the same page fires status "loading" without
    // a URL change. The reloaded document may reuse cached playlists without
    // new webRequest events, so the detected stream must survive.
    await L["tabs.onUpdated"](6, { status: "loading" }, { id: 6, url: "https://example.com/watch" });
    await tick();
    assert.ok(bg._videoFinds.has(6), "a same-URL reload keeps the finds");
    assert.ok(
      bg._videoFinds.get(6).sniffedByFrame.get(0)
        .includes("https://cdn.example.com/s/stream.m3u8"),
      "the sniffed manifest survives the reload",
    );
  });

  test("navigation to an inaccessible URL clears the tab's finds", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    await L["tabs.onActivated"]({ tabId: 7 });
    await L["webRequest.onResponseStarted"]({
      tabId: 7,
      url: "https://cdn.example.com/s/stream.m3u8",
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    await tick();
    assert.ok(bg._videoFinds.has(7));

    // Chrome omits changeInfo.url and tab.url for URLs the extension cannot
    // access (chrome://, file:); the previous page's findings must not stay.
    await L["tabs.onUpdated"](7, { status: "loading" }, { id: 7 });
    await tick();
    assert.equal(bg._videoFinds.has(7), false, "stale findings are cleared");
  });

  test("navigation clears the tab's finds", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;

    await L["tabs.onActivated"]({ tabId: 5 });
    L["webRequest.onResponseStarted"]({
      tabId: 5,
      url: "https://cdn.example.com/s/stream.m3u8",
      responseHeaders: [],
    });
    // Played-only menu: the sniffed manifest needs a started video to surface.
    L["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }] },
      { tab: { id: 5 } }
    );
    await tick();
    assert.ok(chrome._calls.some(([n, id]) => n === "menus.create" && id === "grabVideo:0"));

    chrome._calls.length = 0;
    await L["tabs.onUpdated"](5, { status: "loading", url: "https://example.com/next" });
    await tick();
    assert.equal(
      chrome._calls.some(([n, id]) => n === "menus.create" && String(id).startsWith("grabVideo")),
      false,
      "no video menu after navigation"
    );
  });
});

describe("manifest permission mirror", () => {
  const fs = require("node:fs");
  const readManifest = () =>
    JSON.parse(fs.readFileSync(path.join(__dirname, "..", "manifest.json"), "utf8"));

  test("worker starts using only permitted chrome namespaces", () => {
    // Regression: 1.0.5 called chrome.webNavigation.onCommitted at the top
    // level without declaring the permission. In a real browser that namespace
    // is undefined, so the whole service worker died on startup — no context
    // menu at all. The Node mock had always provided webNavigation, so the
    // suite stayed green. This test wraps the mock in a Proxy that throws on
    // any top-level chrome namespace the manifest doesn't grant (plus the
    // namespaces Chrome exposes without a permission), so the same class of
    // bug fails here instead of in the user's browser.
    //
    // Optional permissions (cookies, scripting, webRequest) are not granted at startup:
    // the Proxy answers undefined for them, exactly like a fresh install, so
    // this also proves the worker starts and registers its listeners without
    // them and only touches them behind an existence check.
    const manifest = readManifest();
    const optional = new Set(manifest.optional_permissions);
    const allowed = new Set([
      ...manifest.permissions,
      // Exposed without a permission: runtime/action always; tabs as a
      // namespace (url/title stay hidden without the "tabs" permission, which
      // the worker doesn't need); commands via manifest key bindings.
      "runtime",
      "tabs",
      "action",
      "commands",
      // permissions: the Permissions API needs no manifest entry.
      "permissions",
      // windows: no manifest permission needed (only used for focus events,
      // behind an existence check).
      "windows",
    ]);
    const chrome = makeChrome();
    const guarded = new Proxy(chrome, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !prop.startsWith("_")) {
          if (optional.has(prop)) return undefined;
          if (!allowed.has(prop)) {
            throw new Error(`chrome.${prop} used but not in manifest permissions`);
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    assert.doesNotThrow(() => loadBackground(guarded));
  });

  test("manifest asks for no page access at install time", () => {
    const manifest = readManifest();
    // Broad access is optional and requested when the user opts in.
    assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
    assert.deepEqual(manifest.optional_host_permissions, ["http://*/*", "https://*/*"]);
    assert.ok(manifest.optional_permissions.includes("webRequest"));
    assert.ok(manifest.optional_permissions.includes("cookies"));
    assert.equal(manifest.permissions.includes("webRequest"), false);
    assert.equal(manifest.permissions.includes("cookies"), false);
    // A static content script on every site would be an install-time grant.
    assert.equal(manifest.content_scripts, undefined);
    // The detector is registered dynamically, which needs this permission;
    // it is optional because only opt-in video detection uses it.
    assert.ok(manifest.optional_permissions.includes("scripting"));
    assert.equal(manifest.permissions.includes("scripting"), false);
    // activeTab keeps Alt+G and the context menu working without page access.
    assert.ok(manifest.permissions.includes("activeTab"));
  });
});

describe("video detection on formerly excluded sites", () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const hosts = [
    "www.youtube.com",
    "youtu.be",
    "player.vimeo.com",
    "www.dailymotion.com",
    "dai.ly",
    "www.tiktok.com",
    "www.instagram.com",
    "www.facebook.com",
    "fb.com",
    "fb.watch",
    "twitter.com",
    "x.com",
    "www.twitch.tv",
  ];

  test("accepts DOM video reports from every formerly excluded site", async () => {
    for (const [index, host] of hosts.entries()) {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = index + 1;
      const src = `https://cdn.example.com/${index}/clip.mp4`;
      const L = chrome._listeners;

      await L["tabs.onActivated"]({ tabId });
      await L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{ src, blob: false, height: 360 }],
        },
        { tab: { id: tabId, url: `https://${host}/watch` }, frameId: 0 },
      );
      await tick();

      const findings = bg._videoFinds.get(tabId);
      assert.ok(findings, `video report retained for ${host}`);
      assert.deepEqual(findings.frames.get(0).map((video) => video.src), [src], host);
    }
  });

  test("collects HLS manifests from every formerly excluded site", async () => {
    for (const [index, host] of hosts.entries()) {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = index + 1;
      const manifest = `https://cdn.example.com/${index}/master.m3u8`;
      const L = chrome._listeners;

      await L["tabs.onActivated"]({ tabId });
      L["webRequest.onResponseStarted"]({
        tabId,
        frameId: 0,
        url: manifest,
        responseHeaders: [
          { name: "content-type", value: "application/vnd.apple.mpegurl" },
        ],
      });
      await tick();
      await tick();

      const findings = bg._videoFinds.get(tabId);
      assert.ok(findings, `network manifest retained for ${host}`);
      assert.deepEqual(findings.sniffedByFrame.get(0), [manifest], host);
    }
  });

  test("a formerly excluded YouTube tab still gets the video menu", async () => {
    const chrome = makeChrome();
    chrome.tabs.get = async (id) => ({ id, url: "https://www.youtube.com/watch?v=x" });
    loadBackground(chrome);
    const L = chrome._listeners;

    await L["tabs.onActivated"]({ tabId: 9 });
    L["webRequest.onResponseStarted"]({
      tabId: 9,
      url: "https://cdn.example.com/s/stream.m3u8",
      responseHeaders: [],
    });
    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }],
      },
      { tab: { id: 9, url: "https://www.youtube.com/watch?v=x" } },
    );
    await tick();
    await tick();
    assert.ok(
      chrome._calls.some(([name, id]) => name === "menus.create" && id === "grabVideo:0"),
      "YouTube tab exposes the detected video menu",
    );
  });

  test("a report with a stale active-tab cache still builds the menu", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;
    chrome.tabs.query = (query, callback) => callback([{ id: 5 }]);

    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }],
      },
      { tab: { id: 5 } },
    );
    await tick();
    await tick();
    assert.ok(
      chrome._calls.some(([name, id]) => name === "menus.create" && id === "grabVideo:0"),
      "menu built after live verification, without a tab switch",
    );
  });

  test("a report from a background tab stays silent with a stale cache", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;
    chrome.tabs.query = (query, callback) => callback([{ id: 9 }]);

    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }],
      },
      { tab: { id: 5 } },
    );
    await tick();
    await tick();
    assert.equal(
      chrome._calls.some(([name, id]) => name === "menus.create" && String(id).startsWith("grabVideo")),
      false,
      "no menu for a tab that is not live-active",
    );
  });
});

describe("pageVideoTitle", () => {
  let content;
  beforeEach(() => {
    content = loadContent();
  });

  test("reads og:title", () => {
    const doc = {
      querySelector: (sel) =>
        sel === 'meta[property="og:title"]' ? { content: "  My Video  " } : null,
    };
    assert.equal(content.pageVideoTitle(doc), "My Video");
  });

  test("empty when no title anywhere", () => {
    const doc = { querySelector: () => null };
    assert.equal(content.pageVideoTitle(doc), "");
  });

  test("falls back to twitter:title, then the page title minus its site suffix", () => {
    const twitter = {
      querySelector: (sel) =>
        sel === 'meta[name="twitter:title"]' ? { content: "From Twitter" } : null,
      title: "ignored",
    };
    assert.equal(content.pageVideoTitle(twitter), "From Twitter");
    const at = (title) => content.pageVideoTitle({ querySelector: () => null, title });
    assert.equal(at("How to bake bread - YouTube"), "How to bake bread");
    assert.equal(at("How to bake bread | Some Site"), "How to bake bread");
    assert.equal(at("Part A - Part B - Site"), "Part A - Part B");
    // Too short to be a title plus suffix: kept whole.
    assert.equal(at("Home | Site"), "Home | Site");
    assert.equal(at("  Plain   title  "), "Plain title");
  });

  test("empty on missing document", () => {
    assert.equal(content.pageVideoTitle(null), "");
  });

  test("caps page-controlled titles at the worker's 512-character limit", () => {
    const long = "x".repeat(5000);
    const meta = {
      querySelector: (sel) =>
        sel === 'meta[property="og:title"]' ? { content: long } : null,
    };
    assert.equal(content.pageVideoTitle(meta).length, 512);
    const page = { querySelector: () => null, title: long };
    assert.equal(content.pageVideoTitle(page).length, 512);
    const pageWithSuffix = { querySelector: () => null, title: `${long} - Site` };
    assert.equal(content.pageVideoTitle(pageWithSuffix).length, 512);
  });
});

describe("videoElementTitle", () => {
  let content;
  beforeEach(() => {
    content = loadContent();
  });

  test("collectVideos carries a player-specific title into the report", () => {
    const video = {
      currentSrc: "https://cdn.example.com/player-a/master.m3u8",
      videoWidth: 640,
      videoHeight: 360,
      paused: false,
      ended: false,
      querySelectorAll: () => [],
      getAttribute: (name) => name === "aria-label" ? "Episode One" : null,
    };
    const doc = {
      querySelectorAll: (selector) => selector === "video" ? [video] : [],
    };

    assert.deepEqual(
      content.collectVideos(doc, () => true).map((entry) => entry.title),
      ["Episode One"],
    );
  });

  test("uses a labelled-by title and ignores generic player labels", () => {
    const labelled = {
      currentSrc: "https://cdn.example.com/player-b/master.m3u8",
      videoWidth: 640,
      paused: false,
      ended: false,
      querySelectorAll: () => [],
      getAttribute: (name) => name === "aria-labelledby" ? "episode-title" : null,
      ownerDocument: {
        getElementById: (id) => id === "episode-title" ? { textContent: "  Episode   Two " } : null,
      },
    };
    const labelledDoc = {
      querySelectorAll: (selector) => selector === "video" ? [labelled] : [],
    };
    assert.deepEqual(
      content.collectVideos(labelledDoc, () => true).map((entry) => entry.title),
      ["Episode Two"],
    );

    const generic = {
      currentSrc: "https://cdn.example.com/player-c/master.m3u8",
      videoWidth: 640,
      paused: false,
      ended: false,
      querySelectorAll: () => [],
      getAttribute: (name) => name === "aria-label" ? "Video player" : null,
    };
    const genericDoc = {
      querySelectorAll: (selector) => selector === "video" ? [generic] : [],
    };
    assert.equal(content.collectVideos(genericDoc, () => true)[0].title, undefined);
  });
});

describe("videoName", () => {
  let bg;
  beforeEach(() => {
    bg = loadBackground(makeChrome());
  });

  test("a direct file is named by its file name, whatever the page title", () => {
    assert.equal(bg.videoName("https://cdn.example.com/v/clip.mp4?t=1", 0, null), "clip.mp4");
    assert.equal(bg.videoName("https://cdn.example.com/v/clip.mp4", 0, null), "clip.mp4");
  });

  test("a stream with no descriptive URL name keeps its own file name, never the page title", () => {
    assert.equal(
      bg.videoName("https://cdn.example.com/hls/master.m3u8", 0, "hls"),
      "master.m3u8"
    );
  });

  test("player-specific titles take priority for manifests and direct media", () => {
    assert.equal(
      bg.videoName("https://cdn.example.com/hls/master.m3u8", 0, "hls", "Episode One"),
      "Episode One",
    );
    assert.equal(
      bg.videoName("https://cdn.example.com/video.mp4", 0, null, "Episode Two"),
      "Episode Two",
    );
  });

  test("a descriptive manifest path is preferred over the shared page title", () => {
    assert.equal(
      bg.videoName("https://cdn.example.com/series/episode-two/master.m3u8", 0, "hls"),
      "episode-two",
    );
  });

  test("long titles stay within 32 grapheme clusters including the ellipsis", () => {
    const long = "The Complete History of Mechanical Watches From the First Pocket Clocks to Modern Tourbillons";
    const name = bg.videoName("https://cdn.example.com/hls/master.m3u8", 0, "hls", long);
    const count = (value) =>
      Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)).length;
    assert.ok(name.endsWith("…"));
    assert.ok(count(name) <= 32, name);
    assert.ok(long.startsWith(name.slice(0, -1)), name);
    assert.ok(/[a-z]…$/i.test(name) && long.charAt(name.length - 1) === " ", name);
    const exactly32 = "x".repeat(32);
    assert.equal(bg.videoName("https://c.example.com/hls/master.m3u8", 0, "hls", exactly32), exactly32);
    const overLimit = "x".repeat(33);
    assert.equal(bg.videoName("https://c.example.com/hls/master.m3u8", 0, "hls", overLimit), `${"x".repeat(31)}…`);
  });

  test("file names stay within 32 grapheme clusters and never split a character", () => {
    const longFile = `${"a".repeat(60)}.mp4`;
    assert.equal(bg.videoName(`https://c.example.com/${longFile}`, 0, null), `${"a".repeat(31)}…`);
    const exactly32File = `${"x".repeat(28)}.mp4`;
    assert.equal(bg.videoName(`https://c.example.com/${exactly32File}`, 0, null), exactly32File);
    const overLimitFile = `${"x".repeat(29)}.mp4`;
    assert.equal(bg.videoName(`https://c.example.com/${overLimitFile}`, 0, null), `${"x".repeat(29)}.m…`);
    const spacedFile = `${"a ".repeat(30)}file.mp4`;
    assert.equal(bg.videoName(`https://c.example.com/${encodeURIComponent(spacedFile)}`, 0, null), `${"a ".repeat(15)}a…`);
    const emoji = "👨‍👩‍👧‍👦".repeat(60);
    const cut = bg.videoName("https://c.example.com/hls/master.m3u8", 0, "hls", emoji);
    assert.equal(cut, `${"👨‍👩‍👧‍👦".repeat(31)}…`);
    assert.equal(
      Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(cut)).length,
      32,
    );
  });

  test("a generic stream file name falls back to the nearest descriptive folder", () => {
    assert.equal(bg.videoName("https://cdn.example.com/hls/my-show-ep1/master.m3u8", 0, "hls"), "my-show-ep1");
    assert.equal(bg.videoName("https://cdn.example.com/videos/Big%20Buck/720p/index.m3u8", 0, "hls"), "Big Buck");
    assert.equal(bg.videoName("https://cdn.example.com/hls/master.m3u8", 0, "hls"), "master.m3u8");
  });

  test("a descriptive stream file name is preferred over the shared page title", () => {
    assert.equal(bg.videoName("https://cdn.example.com/hls/my-talk.m3u8", 0, "hls"), "my-talk.m3u8");
    assert.equal(bg.videoName("https://cdn.example.com/hls/my-talk.m3u8", 0, "hls"), "my-talk.m3u8");
  });

  test("a generic or machine-generated direct file name keeps its own file name", () => {
    for (const file of ["video.mp4", "index.mp4", "3f2a9c1e7b4d5a60.mp4", "123456789.mp4", "9b1d6f0e-3c1a-4e57-8b2f-0c6d9a1e4f7b.mp4"]) {
      const expected = file.length <= 32 ? file : `${file.slice(0, 31)}…`;
      assert.equal(bg.videoName(`https://cdn.example.com/v/${file}`, 0, null), expected, file);
    }
    assert.equal(bg.videoName("https://cdn.example.com/v/lecture-2024.mp4", 0, null), "lecture-2024.mp4");
  });

  test("human-readable stream names stay, including word counters", () => {
    assert.equal(bg.videoName("https://cdn.example.com/hls/my-show-ep1/master.m3u8", 0, "hls"), "my-show-ep1");
    assert.equal(bg.videoName("https://cdn.example.com/hls/my-talk.m3u8", 0, "hls"), "my-talk.m3u8");
    assert.equal(bg.videoName("https://cdn.example.com/v/lecture-2024.mp4", 0, null), "lecture-2024.mp4");
    assert.equal(bg.videoName("https://cdn.example.com/v/Episode-10.mp4", 0, null), "Episode-10.mp4");
    assert.equal(bg.videoName("https://cdn.example.com/v/ep1.m3u8", 0, "hls"), "ep1.m3u8");
    assert.equal(bg.videoName("https://cdn.example.com/v/clip2.mp4", 0, null), "clip2.mp4");
    assert.equal(bg.videoName("https://cdn.example.com/videos/Big%20Buck/720p/index.m3u8", 0, "hls"), "Big Buck");
    assert.equal(bg.videoName("https://cdn.example.com/Cat/index.m3u8", 0, "hls"), "Cat");
  });

  test("Video N is the last resort", () => {
    assert.equal(bg.videoName("https://cdn.example.com/", 2, null), "Video 3");
    assert.equal(bg.videoName("not a url", 0, null), "Video 1");
  });

  test("menuRowTitle joins name and quality and escapes %", () => {
    assert.equal(bg.menuRowTitle("clip.mp4", "1080p"), "clip.mp4 • 1080p");
    assert.equal(bg.menuRowTitle("clip.mp4", ""), "clip.mp4");
    assert.equal(bg.menuRowTitle("100%s", ""), "100%%s");
  });


});

describe("context menu: one flat submenu, one click to Grab", () => {
  const MUXED = [
    "#EXTM3U",
    "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360",
    "v360.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720",
    "v720.m3u8",
    "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
    "v1080.m3u8",
  ].join("\n");
  const SPLIT = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="en",URI="audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="a1"',
    "v720.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="a1"',
    "v1080.m3u8",
  ].join("\n");

  /// One played direct file (with a page title set) plus one sniffed manifest.
  /// Returns the chrome mock and every menu item created (last rebuild wins).
  async function build({ manifestUrl, videos, title }) {
    const chrome = makeChrome();
    const created = new Map();
    const orig = chrome.contextMenus.create;
    chrome.contextMenus.create = (props) => {
      created.set(props.id, props);
      return orig(props);
    };
    loadBackground(chrome);
    const L = chrome._listeners;
    await L["tabs.onActivated"]({ tabId: 3 });
    L["runtime.onMessage"](
      { type: "grab-videos-detected", videos, title },
      { tab: { id: 3 } }
    );
    if (manifestUrl) {
      await L["webRequest.onResponseStarted"]({ tabId: 3, url: manifestUrl, responseHeaders: [] });
    }
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
    return { chrome, items: [...created.values()] };
  }
  const rowsOf = (items) =>
    items.filter((i) => i.parentId === "grabVideos" && i.type !== "separator");
  const click = async (chrome, id) =>
    await chrome._listeners["menus.onClicked"]({ menuItemId: id }, { id: 3 });
  const sent = (chrome) =>
    chrome._calls.filter(([n]) => n === "handoff").map(([, url]) => url);

  test("does not create menu rows for source-less synthetic player diagnostics", async () => {
    const { chrome, items } = await build({
      manifestUrl: null,
      videos: [
        { src: null, blob: false, webCodecsCanvas: true, elementId: 42, title: "Canvas player" },
        { src: null, blob: true, blobUrl: "blob:https://player.example/mse", mediaSource: true },
        { src: null, blob: false, mediaStream: true, title: "Live player" },
      ],
      title: "Unsupported players",
    });
    assert.deepEqual(rowsOf(items), []);
    assert.deepEqual(sent(chrome), []);
  });

  test("every row sits directly under the single submenu", async () => {
    const { items } = await build({
      manifestUrl: "https://cdn.example.com/hls/master.m3u8",
      videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false, height: 1080 }],
      title: "Example …",
    });
    // Nothing is nested deeper than the root submenu.
    const ids = new Set(items.map((i) => i.id));
    assert.ok(items.every((i) => i.parentId === undefined || i.parentId === "grabVideos"));
    assert.ok(ids.has("grabVideos"));
    assert.deepEqual(rowsOf(items).map((i) => i.title), [
      "clip.mp4 • 1080p",
    ]);
    assert.ok(items.every((i) => i.enabled !== false));
  });

  test("toggling the context-menu setting off and on rebuilds the submenu", async () => {
    const { chrome, items } = await build({
      manifestUrl: "https://cdn.example.com/hls/master.m3u8",
      videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false, height: 1080 }],
      title: "Example …",
    });
    assert.ok(rowsOf(items).length > 0, "the first render creates the submenu");
    const created = (id) =>
      chrome._calls.filter(([name, createdId]) => name === "menus.create" && createdId === id).length;
    const parentCreates = created("grabVideos");
    const rowCreates = created("grabVideo:0");

    const onChanged = chrome._listeners["storage.onChanged"];
    await onChanged({ showContextMenu: { newValue: false } }, "sync");
    await onChanged({ showContextMenu: { newValue: true } }, "sync");
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));

    // removeAll dropped the tree; the same entries must be rendered again.
    assert.equal(created("grabVideos"), parentCreates + 1);
    assert.equal(created("grabVideo:0"), rowCreates + 1);
  });

  test("a direct media row uses its player title instead of the URL basename", async () => {
    const { items } = await build({
      manifestUrl: null,
      videos: [{
        src: "https://cdn.example.com/media/opaque-file.mp4",
        blob: false,
        title: "Lecture Two",
      }],
      title: "Shared page title",
    });
    assert.deepEqual(rowsOf(items).map((item) => item.title), [
      "Lecture Two",
    ]);
  });



  test("a click on a row sends that row's URL to Grab", async () => {
    const { chrome, items } = await build({
      manifestUrl: "https://cdn.example.com/hls/master.m3u8",
      videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false, height: 1080 }],
      title: "Example …",
    });
    const rows = rowsOf(items);
    assert.equal(rows.length, 1);
    await click(chrome, rows[0].id);
    assert.deepEqual(sent(chrome), [
      "https://cdn.example.com/v/clip.mp4",
    ]);
  });

  test("a plain mp4 with no page title still shows x.mp4", async () => {
    const { items, chrome } = await build({
      manifestUrl: null,
      videos: [{ src: "https://cdn.example.com/v/x.mp4", blob: false }],
      title: "",
    });
    const rows = rowsOf(items);
    assert.deepEqual(rows.map((i) => i.title), ["x.mp4"]);
    await click(chrome, rows[0].id);
    assert.deepEqual(sent(chrome), ["https://cdn.example.com/v/x.mp4"]);
  });

  test("a page title never renames a direct file", async () => {
    const { items } = await build({
      manifestUrl: null,
      videos: [{ src: "https://cdn.example.com/v/x.mp4", blob: false }],
      title: "Watch Now Free HD",
    });
    assert.deepEqual(rowsOf(items).map((i) => i.title), ["x.mp4"]);
  });

  test("separate-audio streams are one row that hands over the master", async () => {
    const { chrome, items } = await build({
      manifestUrl: "https://cdn.example.com/hls/master.m3u8",
      videos: [{ src: null, blob: true }],
      title: "My Show",
    });
    const rows = rowsOf(items);
    assert.deepEqual(rows.map((i) => i.title), ["master.m3u8"]);
    await click(chrome, rows[0].id);
    assert.deepEqual(sent(chrome), ["https://cdn.example.com/hls/master.m3u8"]);
  });

  test("an HLS row labels the declared resolution without a direct playlist fetch", async () => {
    const originalFetch = globalThis.fetch;
    const directGets = [];
    globalThis.fetch = async (url, opts) => {
      if (opts && opts.method === "POST") return { status: 200, ok: true };
      directGets.push(String(url));
      return { ok: true, text: async () => "#EXTM3U\n" };
    };
    try {
      const manifestUrl =
        "https://video.twimg.com/amplify_video/2128541293550993408/pl/YStPQhGeIwm5df3d.m3u8?tag=29&v=cfc";
      const chrome = makeChrome();
      const created = new Map();
      const orig = chrome.contextMenus.create;
      chrome.contextMenus.create = (props) => {
        created.set(props.id, props);
        return orig(props);
      };
      const bg = loadBackground(chrome);
      bg._setManifestHeightInspector(async (url) => {
        assert.equal(url, manifestUrl);
        return { is_master: true, child_keys: [], max_variant_height: 1080 };
      });
      try {
        const L = chrome._listeners;
        await L["tabs.onActivated"]({ tabId: 3 });
        await L["webRequest.onResponseStarted"]({
          tabId: 3,
          url: manifestUrl,
          responseHeaders: [],
        });
        L["runtime.onMessage"](
          {
            type: "grab-videos-detected",
            videos: [{ src: null, blob: true, blobUrl: "blob:https://x.com/player", height: 720, title: "Clip" }],
            title: "Shared page title",
          },
          { tab: { id: 3 } },
        );
        for (let i = 0; i < 100 && !created.has("grabVideo:0"); i++) {
          await new Promise((r) => setTimeout(r, 5));
        }

        const rows = [...created.values()].filter(
          (item) => item.parentId === "grabVideos" && item.type !== "separator",
        );
        assert.deepEqual(rows.map((item) => item.title), ["Clip • 1080p"]);
        assert.deepEqual(directGets, [], "no direct fetch of the playlist from the extension");
        await click(chrome, rows[0].id);
        assert.deepEqual(sent(chrome), [manifestUrl]);
      } finally {
        bg._setManifestHeightInspector(null);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a paired inspector's declared resolution reaches the menu label", async () => {
    const secret = "1a".repeat(32);
    const manifestUrl = "https://video.twimg.com/clip/master.m3u8?tag=29&v=cfc";
    const chrome = makeChrome({ localSettings: { pairingCode: secret } });
    loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    const directGets = [];
    globalThis.fetch = async (value, opts = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(secret, opts.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        return {
          ok: true,
          text: async () => JSON.stringify({
            is_master: true,
            child_keys: ["https://video.twimg.com/clip/720.m3u8"],
            max_variant_height: 1080,
          }),
        };
      }
      if (opts.method === "POST") return { status: 200, ok: true, headers: { get: () => null } };
      directGets.push(String(value));
      return { ok: true, text: async () => "#EXTM3U\n" };
    };
    try {
      const created = new Map();
      const orig = chrome.contextMenus.create;
      chrome.contextMenus.create = (props) => {
        created.set(props.id, props);
        return orig(props);
      };
      const L = chrome._listeners;
      await L["tabs.onActivated"]({ tabId: 3 });
      await L["webRequest.onResponseStarted"]({
        tabId: 3, url: manifestUrl, responseHeaders: [],
      });
      L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{ src: null, blob: true, blobUrl: "blob:https://x.com/player", height: 720, title: "Clip" }],
          title: "Shared",
        },
        { tab: { id: 3, url: "https://x.com/watch" } },
      );
      for (let i = 0; i < 100 && !created.has("grabVideo:0"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }

      const rows = [...created.values()].filter(
        (item) => item.parentId === "grabVideos" && item.type !== "separator",
      );
      assert.deepEqual(rows.map((item) => item.title), ["Clip • 1080p"]);
      assert.deepEqual(directGets, [], "the label never fetches the playlist directly");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("page-captured playlist text labels and collapses renditions when inspection fails", async () => {
    const chrome = makeChrome();
    const created = new Map();
    const orig = chrome.contextMenus.create;
    chrome.contextMenus.create = (props) => {
      created.set(props.id, props);
      return orig(props);
    };
    const bg = loadBackground(chrome);
    const master = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360",
      "https://cdn.example.com/hls/beta.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
      "https://cdn.example.com/hls/gamma.m3u8",
    ].join("\n");
    // A one-time signed CDN link: Grab cannot re-fetch the playlist, so both
    // the paired app inspection and the label lookup return nothing.
    bg._setManifestHeightInspector(async () => null);
    try {
      const L = chrome._listeners;
      await L["tabs.onActivated"]({ tabId: 3 });
      for (const url of [
        "https://cdn.example.com/hls/alpha.m3u8",
        "https://cdn.example.com/hls/beta.m3u8",
        "https://cdn.example.com/hls/gamma.m3u8",
      ]) {
        await L["webRequest.onResponseStarted"]({
          tabId: 3,
          frameId: 0,
          url,
          responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
        });
      }
      await L["runtime.onMessage"](
        {
          type: "grab-manifest-body-detected",
          url: "https://cdn.example.com/hls/alpha.m3u8",
          kind: "hls",
          playlist: master,
        },
        { tab: { id: 3 }, frameId: 0 },
      );
      L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{ src: null, blob: true, blobUrl: "blob:https://x.com/player", height: 720 }],
          title: "My Show",
        },
        { tab: { id: 3 } },
      );
      for (let i = 0; i < 100 && !created.has("grabVideo:0"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => setTimeout(r, 30));

      const rows = [...created.values()].filter(
        (item) => item.parentId === "grabVideos" && item.type !== "separator",
      );
      assert.deepEqual(
        rows.map((item) => item.title),
        ["alpha.m3u8 • 1080p"],
        "the captured master declares the height and collapses its children",
      );
      await click(chrome, rows[0].id);
      assert.deepEqual(sent(chrome), ["https://cdn.example.com/hls/alpha.m3u8"]);
    } finally {
      bg._setManifestHeightInspector(null);
    }
  });

  test("a media-playlist capture falls back to the inspector for the menu label", async () => {
    const chrome = makeChrome();
    const created = new Map();
    const orig = chrome.contextMenus.create;
    chrome.contextMenus.create = (props) => {
      created.set(props.id, props);
      return orig(props);
    };
    const bg = loadBackground(chrome);
    const url = "https://cdn.example.com/hls/media-only.m3u8";
    // The network inspection knows the stream's quality even when the
    // captured body is a media playlist (no STREAM-INF, height 0).
    bg._setManifestHeightInspector(async () => ({
      is_master: false,
      child_keys: [],
      max_variant_height: 1080,
    }));
    try {
      const L = chrome._listeners;
      await L["tabs.onActivated"]({ tabId: 3 });
      await L["webRequest.onResponseStarted"]({
        tabId: 3,
        frameId: 0,
        url,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
      await L["runtime.onMessage"](
        {
          type: "grab-manifest-body-detected",
          url,
          kind: "hls",
          playlist: "#EXTM3U\n#EXT-X-TARGETDURATION:6\n",
        },
        { tab: { id: 3 }, frameId: 0 },
      );
      L["runtime.onMessage"](
        {
          type: "grab-videos-detected",
          videos: [{ src: null, blob: true, blobUrl: "blob:https://x.com/player", height: 720 }],
          title: "My Show",
        },
        { tab: { id: 3 } },
      );
      for (let i = 0; i < 100 && !created.has("grabVideo:0"); i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      await new Promise((r) => setTimeout(r, 30));

      const rows = [...created.values()].filter(
        (item) => item.parentId === "grabVideos" && item.type !== "separator",
      );
      assert.deepEqual(rows.map((item) => item.title), ["media-only.m3u8 • 1080p"]);
    } finally {
      bg._setManifestHeightInspector(null);
    }
  });

  test("a captured playlist refreshes the menu for an already-known URL", async () => {
    const chrome = makeChrome();
    const created = new Map();
    const orig = chrome.contextMenus.create;
    chrome.contextMenus.create = (props) => {
      created.set(props.id, props);
      return orig(props);
    };
    const bg = loadBackground(chrome);
    bg._setManifestHeightInspector(async () => null);
    const url = "https://cdn.example.com/hls/known.m3u8";
    const master = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080",
      "gamma.m3u8",
    ].join("\n");
    try {
      const L = chrome._listeners;
      await L["tabs.onActivated"]({ tabId: 3 });
      await L["webRequest.onResponseStarted"]({
        tabId: 3,
        frameId: 0,
        url,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
      const waitForTitle = async (predicate) => {
        for (let i = 0; i < 100; i += 1) {
          const row = created.get("grabVideo:0");
          if (row && predicate(row.title)) return row.title;
          await new Promise((r) => setTimeout(r, 5));
        }
        return created.get("grabVideo:0")?.title;
      };
      await waitForTitle((title) => title === "known.m3u8");

      await L["runtime.onMessage"](
        { type: "grab-manifest-body-detected", url, kind: "hls", playlist: master },
        { tab: { id: 3 }, frameId: 0 },
      );
      assert.equal(
        await waitForTitle((title) => title === "known.m3u8 • 1080p"),
        "known.m3u8 • 1080p",
        "the captured body alone refreshes the menu row",
      );
    } finally {
      bg._setManifestHeightInspector(null);
    }
  });

  test("a menu refresh shares one Grab hello proof across separate HLS players", async () => {
    const secret = "2b".repeat(32);
    const urls = [
      "https://cdn-a.example.com/frame-a/master.m3u8?token=a",
      "https://cdn-b.example.com/frame-b/master.m3u8?token=b",
    ];
    const chrome = makeChrome({ localSettings: { pairingCode: secret } });
    const created = new Map();
    const originalCreate = chrome.contextMenus.create;
    chrome.contextMenus.create = (props) => {
      created.set(props.id, props);
      return originalCreate(props);
    };
    const bg = loadBackground(chrome);

    const originalFetch = globalThis.fetch;
    const helloCalls = [];
    const inspectionCalls = [];
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        helloCalls.push(url.toString());
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(secret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        inspectionCalls.push(JSON.parse(options.body).url);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            is_master: true,
            child_keys: [],
            max_variant_height: 720,
          }),
        };
      }
      throw new Error("Unexpected network request: " + url);
    };

    try {
      const tabId = 3;
      await bg._restoreVideoFinds(tabId);
      // Seed two network-only frame candidates using the same normalized
      // per-frame state shape written by the response sniffer.
      const finds = Object.fromEntries(
        bg.FRAME_MAP_KEYS.map((key) => [key, new Map()]),
      );
      finds.sniffSequence = 2;
      finds.title = "";
      urls.forEach((url, index) => {
        const frameId = index + 1;
        const identity = bg.videoUrlIdentityKey(url, finds, frameId);
        finds.sniffedByFrame.set(frameId, [url]);
        finds.kindsByFrame.set(frameId, new Map([[identity, "hls"]]));
        finds.sniffTimesByFrame.set(frameId, new Map([[identity, 1000 + index]]));
        finds.sniffFirstSeenByFrame.set(frameId, new Map([[identity, 1000 + index]]));
      });
      bg._videoFinds.set(tabId, finds);
      bg._setVideoMenuContext(tabId);
      assert.deepEqual(
        (await bg.resolvedVideoCandidates(tabId)).map(({ url, frameId }) => ({ url, frameId })),
        urls.map((url) => ({ url, frameId: urls.indexOf(url) + 1 })),
        "both independent frame candidates reach the menu builder",
      );

      await bg._doRefreshVideoMenu(tabId);

      const rows = [...created.values()].filter(
        (item) => item.parentId === "grabVideos" && item.type !== "separator",
      );
      assert.equal(inspectionCalls.length, 2, "both independent manifests are inspected");
      assert.equal(
        helloCalls.length,
        1,
        "one refresh shares a single nonce-bound hello verification across the label lookups",
      );
      assert.deepEqual(rows.map((row) => row.title), [
        "frame-a • 720p",
        "frame-b • 720p",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("an HLS manifest row shows the active player's decoded resolution and hands over the master", async () => {
    const manifestUrl = "https://cdn.example.com/hls/master.m3u8?token=live";
    const { chrome, items } = await build({
      manifestUrl,
      videos: [{
        src: null,
        blob: true,
        blobUrl: "blob:https://page.example/player",
        height: 1080,
        title: "HLS Lecture",
      }],
      title: "Shared page title",
    });
    const rows = rowsOf(items);
    assert.deepEqual(rows.map((item) => item.title), ["HLS Lecture • 1080p"]);
    await click(chrome, rows[0].id);
    assert.deepEqual(sent(chrome), [manifestUrl]);
  });

  test("a DASH manifest row shows the active player's decoded resolution and hands over the MPD", async () => {
    const manifestUrl = "https://cdn.example.com/dash/stream.mpd?token=live";
    const { chrome, items } = await build({
      manifestUrl,
      videos: [{
        src: null,
        blob: true,
        blobUrl: "blob:https://page.example/player",
        height: 720,
        title: "DASH Lecture",
      }],
      title: "Shared page title",
    });
    const rows = rowsOf(items);
    assert.deepEqual(rows.map((item) => item.title), ["DASH Lecture • 720p"]);
    await click(chrome, rows[0].id);
    assert.deepEqual(sent(chrome), [manifestUrl]);
  });

  test("a manifest without a decoded player height keeps its original unlabeled row", async () => {
    const manifestUrl = "https://cdn.example.com/hls/master.m3u8";
    const { items } = await build({
      manifestUrl,
      videos: [{ src: null, blob: true, blobUrl: "blob:https://page.example/player" }],
      title: "Manifest only",
    });
    assert.deepEqual(rowsOf(items).map((item) => item.title), ["master.m3u8"]);
  });

  test("the main Download with Grab item still works with videos detected", async () => {
    const { chrome } = await build({
      manifestUrl: null,
      videos: [{ src: "https://cdn.example.com/v/x.mp4", blob: false }],
      title: "",
    });
    await chrome._listeners["menus.onClicked"](
      { menuItemId: "sendToGrab", linkUrl: "https://example.com/file.zip" },
      { id: 3 }
    );
    assert.deepEqual(sent(chrome), ["https://example.com/file.zip"]);
  });

  test("videos are separated, repeats are numbered", async () => {
    const { items } = await build({
      manifestUrl: null,
      videos: [
        { src: "https://a.example.com/x.mp4", blob: false },
        { src: "https://b.example.com/x.mp4", blob: false },
      ],
      title: "",
    });
    assert.deepEqual(rowsOf(items).map((i) => i.title), [
      "x.mp4",
      "x.mp4 (2)",
    ]);
    assert.equal(items.filter((i) => i.type === "separator").length, 1);
  });

  test("two HLS players use their own titles instead of the shared page title", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const created = new Map();
    const originalCreate = chrome.contextMenus.create;
    chrome.contextMenus.create = (props) => {
      created.set(props.id, props);
      return originalCreate(props);
    };
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 57;
    const now = Date.now();
    const first = "https://cdn.example.com/player-a/master.m3u8";
    const second = "https://cdn.example.com/player-b/master.m3u8";
    await L["tabs.onActivated"]({ tabId });

    for (const [url, timeStamp] of [
      [first, now - 4_000],
      [second, now - 1_000],
    ]) {
      await L["webRequest.onResponseStarted"]({
        tabId,
        frameId: 0,
        url,
        timeStamp,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      });
    }

    await L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [
          {
            src: null, blob: true, blobUrl: "blob:https://example.com/player-a",
            title: "Episode One", elementId: 1, loadStartedAt: now - 3_900,
          },
          {
            src: null, blob: true, blobUrl: "blob:https://example.com/player-b",
            title: "Episode Two", elementId: 2, loadStartedAt: now - 900,
          },
        ],
        title: "Shared page title",
      },
      { tab: { id: tabId, url: "https://example.com/watch" }, frameId: 0 },
    );

    for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
    await bg._flushVideoFindsPersistence(tabId);
    const rows = [...created.values()].filter((item) => item.parentId === "grabVideos" && item.type !== "separator");
    assert.deepEqual(rows.map((item) => item.title), ["Episode One", "Episode Two"]);
    const saved = shared.session.get("videoFinds:v2:" + tabId);
    assert.deepEqual(
      saved.frames[0][1].map((video) => video.title),
      ["Episode One", "Episode Two"],
      "player titles survive the session snapshot",
    );

    await L["menus.onClicked"]({ menuItemId: rows[1].id }, { id: tabId });
    assert.ok(
      chrome._calls.some(([name, url]) => name === "handoff" && url === second),
      "the second label still targets the second player's manifest",
    );
  });

  test("requestRescan targets and debounces each tab/frame independently", async () => {
    const chrome = makeChrome({});
    const bg = loadBackground(chrome);
    const sent = [];
    chrome.tabs.sendMessage = async (tabId, msg, options) => {
      sent.push({ tabId, msg, options });
    };

    bg.requestRescan(42, 7);
    assert.deepEqual(sent, [{
      tabId: 42,
      msg: { type: "grab-rescan" },
      options: { frameId: 7 },
    }]);
    bg.requestRescan(42, 7);
    assert.equal(sent.length, 1, "same frame is debounced");
    bg.requestRescan(42, 8);
    assert.equal(sent.length, 2, "another frame in the same tab is independent");
    bg.requestRescan(43, 7);
    assert.equal(sent.length, 3, "another tab is independent");
  });
});



describe("HLS master playlist filtering", () => {
  test("hlsMaxVariantHeight reads the highest declared rendition height", () => {
    const bg = loadBackground(makeChrome());
    const master = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=74904,BANDWIDTH=133526,RESOLUTION=480x270",
      "270.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=457517,RESOLUTION=640x360",
      "360.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=1078913,RESOLUTION=1280x720",
      "720.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=7335633,RESOLUTION=1920x1080",
      "1080.m3u8",
    ].join("\n");
    assert.equal(bg.hlsMaxVariantHeight(master), 1080);
    // Emitters may list the highest variant first; the maximum still wins.
    assert.equal(
      bg.hlsMaxVariantHeight(
        "#EXT-X-STREAM-INF:RESOLUTION=1920x1080\n1080.m3u8\n" +
        "#EXT-X-STREAM-INF:RESOLUTION=480x270\n270.m3u8",
      ),
      1080,
    );
    assert.equal(bg.hlsMaxVariantHeight("#EXT-X-STREAM-INF:RESOLUTION=1920X1080"), 1080);
    assert.equal(bg.hlsMaxVariantHeight("#EXT-X-STREAM-INF:RESOLUTION = 1280 x 720"), 720);
    assert.equal(bg.hlsMaxVariantHeight("#EXT-X-STREAM-INF:RESOLUTION=854x480"), 480);
    assert.equal(
      bg.hlsMaxVariantHeight("#EXT-X-STREAM-INF:X-RESOLUTION=1920x1080"),
      0,
      "an extension attribute must not be parsed as RESOLUTION",
    );
    assert.equal(
      bg.hlsMaxVariantHeight('#EXT-X-STREAM-INF:CODECS="avc1,RESOLUTION=1920x1080"'),
      0,
      "attribute-like text inside a quoted value must not be parsed",
    );
    assert.equal(
      bg.hlsMaxVariantHeight(
        '#EXT-X-STREAM-INF:X-RESOLUTION=1920x1080,CODECS="avc1",RESOLUTION=640x360'
      ),
      360,
      "a real attribute is still parsed after unrelated attributes",
    );
    assert.equal(
      bg.hlsMaxVariantHeight('#EXT-X-STREAM-INF:CODECS="x\\",RESOLUTION=1280x720'),
      720,
      "a backslash is literal quoted-string content and does not escape the closing quote",
    );
    assert.equal(bg.hlsMaxVariantHeight("#EXTM3U\n#EXT-X-TARGETDURATION=6\n"), 0);
    assert.equal(bg.hlsMaxVariantHeight(null), 0);
  });

  test("rejects IPv6 transition addresses that embed private IPv4 targets", () => {
    const bg = loadBackground(makeChrome());
    for (const url of [
      "http://[64:ff9b::c0a8:101]/hls/master.m3u8",
      "http://[2002:c0a8:101::1]/hls/master.m3u8",
      "http://[::7f00:1]/hls/master.m3u8",
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.1.1/hls/master.m3u8",
      "http://localhost./hls/master.m3u8",
      "http://127.0.0.1./hls/master.m3u8",
    ]) {
      assert.equal(
        bg.isHlsPlaylistFetchAllowed(url),
        false,
        url,
      );
    }
  });


  const MASTER = [
    "#EXTM3U",
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",URI="https://audio.example.com/v/42/audio/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,AUDIO="audio"',
    "renditions/720/chunklist.m3u8",
  ].join("\n");
  const MEDIA = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nsegment.ts\n";

  async function filterWithPlaylists(urls, playlists) {
    const bg = loadBackground(makeChrome());
    const inspect = async (url) => {
      const body = playlists.get(String(url));
      if (body === undefined) return null;
      const isMaster = body.slice(0, 4096).includes("#EXT-X-STREAM-INF:");
      return {
        is_master: isMaster,
        child_keys: isMaster ? [...bg.hlsChildPlaylistKeys(body, url)] : [],
      };
    };
    return bg.preferMasterPlaylists(urls, null, urls, inspect);
  }

  test("caches failed private playlist responses for the text-cache TTL", async () => {
    const originalMonotonicNow = performance.now;
    const originalFetch = globalThis.fetch;
    let monotonicNow = 5_000;
    let shouldFail = true;
    let fetchCount = 0;
    performance.now = () => monotonicNow;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return shouldFail
        ? { ok: false, status: 503 }
        : { ok: true, text: async () => MASTER };
    };

    try {
      const bg = loadBackground(makeChrome());
      const url = "http://192.168.1.20/hls/failing-response.m3u8";
      const origin = "http://192.168.1.20/watch";
      const inspect = () => bg.inspectHlsPlaylist(url, origin);

      assert.equal(await inspect(), null);
      assert.equal(await inspect(), null);
      assert.equal(fetchCount, 1, "the cached negative result avoids another request");

      shouldFail = false;
      monotonicNow += bg.HLS_PLAYLIST_TEXT_CACHE_TTL_MS + 1;
      assert.equal((await inspect()).is_master, true, "the failed entry expires and is retried");
      assert.equal(fetchCount, 2);
    } finally {
      performance.now = originalMonotonicNow;
      globalThis.fetch = originalFetch;
    }
  });

  test("caches private playlist fetch exceptions for the text-cache TTL", async () => {
    const originalMonotonicNow = performance.now;
    const originalFetch = globalThis.fetch;
    let monotonicNow = 8_000;
    let shouldFail = true;
    let fetchCount = 0;
    performance.now = () => monotonicNow;
    globalThis.fetch = async () => {
      fetchCount += 1;
      if (shouldFail) throw new Error("connection reset");
      return { ok: true, text: async () => MASTER };
    };

    try {
      const bg = loadBackground(makeChrome());
      const url = "http://192.168.1.20/hls/failing-network.m3u8";
      const origin = "http://192.168.1.20/watch";
      const inspect = () => bg.inspectHlsPlaylist(url, origin);

      assert.equal(await inspect(), null);
      assert.equal(await inspect(), null);
      assert.equal(fetchCount, 1, "the exception is negative-cached");

      shouldFail = false;
      monotonicNow += bg.HLS_PLAYLIST_TEXT_CACHE_TTL_MS + 1;
      assert.equal((await inspect()).is_master, true);
      assert.equal(fetchCount, 2);
    } finally {
      performance.now = originalMonotonicNow;
      globalThis.fetch = originalFetch;
    }
  });

  test("playlist text cache stays under its byte budget", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return {
        ok: true,
        text: async () => "x".repeat(256 * 1024),
      };
    };
    try {
      const bg = loadBackground(makeChrome());
      const origin = "http://192.168.1.20/watch";
      const firstUrl = "http://192.168.1.20/hls/0.m3u8";
      await bg.fetchHlsPlaylistText(firstUrl, origin);
      const firstStats = bg._hlsPlaylistTextCacheStats();
      assert.equal(firstStats.entries, 1);
      assert.equal(firstStats.bytes, 256 * 1024);
      await bg.fetchHlsPlaylistText(firstUrl, origin);
      const hitStats = bg._hlsPlaylistTextCacheStats();
      assert.equal(fetchCount, 1, "the second lookup is served from cache");
      assert.deepEqual(hitStats, firstStats, "a cache hit does not add the bytes twice");
      for (let i = 1; i < 12; i += 1) {
        await bg.fetchHlsPlaylistText(`http://192.168.1.20/hls/${i}.m3u8`, origin);
      }
      const stats = bg._hlsPlaylistTextCacheStats();
      assert.ok(stats.entries <= 8, "at most the byte budget of entries survives");
      assert.ok(stats.bytes <= 2 * 1024 * 1024, "cache never exceeds two megabytes");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("private live playlist text expires using a monotonic TTL", async () => {
    const originalMonotonicNow = performance.now;
    const originalFetch = globalThis.fetch;
    let monotonicNow = 1_000;
    let body = MEDIA;
    let fetchCount = 0;
    performance.now = () => monotonicNow;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return { ok: true, text: async () => body };
    };

    try {
      const bg = loadBackground(makeChrome());
      const url = "http://192.168.1.20/hls/master.m3u8";
      const origin = "http://192.168.1.20/watch";
      const inspect = () => bg.inspectHlsPlaylist(url, origin);

      assert.equal((await inspect()).is_master, false);
      assert.equal(fetchCount, 1);

      body = MASTER;
      monotonicNow += bg.HLS_PLAYLIST_TEXT_CACHE_TTL_MS - 1;
      assert.equal((await inspect()).is_master, false, "a fresh cached playlist is reused");
      assert.equal(fetchCount, 1);

      monotonicNow += 2;
      assert.equal((await inspect()).is_master, true, "expired live playlist text is refreshed");
      assert.equal(fetchCount, 2);
    } finally {
      performance.now = originalMonotonicNow;
      globalThis.fetch = originalFetch;
    }
  });

  test("a master playlist with long media headers past 4 KiB is still a master", async () => {
    const originalFetch = globalThis.fetch;
    const mediaLines = Array.from({ length: 80 }, (_, i) =>
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-${i}",NAME="Track ${i}",URI="https://audio.example.com/v/42/audio/${i}.m3u8"`
    );
    const longMaster = [
      "#EXTM3U",
      ...mediaLines,
      '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,AUDIO="audio-0"',
      "renditions/720/chunklist.m3u8",
    ].join("\n");
    assert.ok(
      longMaster.indexOf("#EXT-X-STREAM-INF:") > 4096,
      "the fixture keeps the variant declaration beyond the old 4 KiB window",
    );
    globalThis.fetch = async () => ({ ok: true, text: async () => longMaster });

    try {
      const bg = loadBackground(makeChrome());
      const url = "http://192.168.1.20/hls/long-master.m3u8";
      const result = await bg.inspectHlsPlaylist(url, "http://192.168.1.20/watch");
      assert.equal(result.is_master, true);
      assert.ok(
        result.child_keys.includes("http://192.168.1.20/hls/renditions/720/chunklist.m3u8"),
        "the variant behind the long header block is still a child",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("named private hosts are not fetched locally even for a same-host frame", async () => {
    const bg = loadBackground(makeChrome());
    for (const host of ["nas.local", "myserver", "localhost"]) {
      assert.equal(
        bg.isHlsPlaylistFetchAllowed(`http://${host}/master.m3u8`, `http://${host}/watch`),
        false,
        `${host} is a name, not an IP literal: refuse the local fetch`,
      );
    }
    assert.equal(
      bg.isHlsPlaylistFetchAllowed("http://192.168.1.20/master.m3u8", "http://192.168.1.20/watch"),
      true,
      "an IP-literal private host stays fetchable for its own frame",
    );
  });

  test("private playlist fetches share the inspection concurrency budget", async () => {
    const originalFetch = globalThis.fetch;
    let active = 0;
    let maximumActive = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    globalThis.fetch = async () => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await gate;
      active -= 1;
      return { ok: true, text: async () => "#EXTM3U\n#EXT-X-TARGETDURATION:4\n" };
    };
    try {
      const bg = loadBackground(makeChrome());
      const origin = "http://192.168.1.20/watch";
      const pending = Array.from({ length: 6 }, (_, i) =>
        bg.inspectHlsPlaylist(`http://192.168.1.20/hls/${i}.m3u8`, origin));
      await new Promise((r) => setTimeout(r, 30));
      release();
      await Promise.all(pending);
      assert.ok(
        maximumActive <= 4,
        `private fetches stay within the inspection concurrency budget (saw ${maximumActive})`,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("concurrent fetches of one playlist share a single network request", async () => {
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    globalThis.fetch = async () => {
      fetches += 1;
      await gate;
      return { ok: true, text: async () => "#EXTM3U\n#EXT-X-TARGETDURATION:4\n" };
    };
    try {
      const bg = loadBackground(makeChrome());
      const url = "http://192.168.1.20/hls/shared.m3u8";
      const origin = "http://192.168.1.20/watch";
      const pending = [
        bg.fetchHlsPlaylistText(url, origin),
        bg.fetchHlsPlaylistText(url, origin),
        bg.fetchHlsPlaylistText(url, origin),
      ];
      await new Promise((r) => setTimeout(r, 20));
      release();
      const results = await Promise.all(pending);
      assert.equal(fetches, 1, "duplicate concurrent fetches are deduped");
      assert.ok(results.every((text) => text && text.includes("#EXTM3U")));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("playlist fetches send no referrer and keep the response policies", async () => {
    const originalFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (url, opts = {}) => {
      requests.push({ url, opts });
      return {
        ok: true,
        headers: { get: () => null },
        text: async () => "#EXTM3U\n#EXT-X-TARGETDURATION:4\n",
      };
    };
    try {
      const bg = loadBackground(makeChrome());
      await bg.fetchHlsPlaylistText(
        "http://192.168.1.20/live/master.m3u8",
        "http://192.168.1.20/watch",
      );
      assert.equal(requests.length, 1);
      assert.equal(
        requests[0].opts.referrerPolicy,
        "no-referrer",
        "the extension origin must not be sent as Referer to playlist hosts",
      );
      assert.equal(requests[0].opts.credentials, "omit");
      assert.equal(requests[0].opts.redirect, "error");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("HLS playlist fallback rejects declared-oversize bodies without reading them", async () => {
    const originalFetch = globalThis.fetch;
    let textCalls = 0;
    globalThis.fetch = async () => ({
      ok: true,
      headers: {
        get: (name) => (name.toLowerCase() === "content-length" ? "300000" : null),
      },
      text: async () => {
        textCalls += 1;
        return "#EXTM3U\n".padEnd(300000, "x");
      },
    });
    try {
      const bg = loadBackground(makeChrome());
      const result = await bg.fetchHlsPlaylistText(
        "http://192.168.1.20/hls/huge.m3u8",
        "http://192.168.1.20/watch",
      );
      assert.equal(result, null);
      assert.equal(textCalls, 0, "the declared-oversize body is never buffered");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("HLS playlist fallback truncates by bytes, not characters, on multibyte text", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      headers: { get: () => null },
      text: async () => "#EXTM3U\n" + "\u20ac".repeat(300_000),
    });
    try {
      const bg = loadBackground(makeChrome());
      const result = await bg.fetchHlsPlaylistText(
        "http://192.168.1.20/hls/multibyte.m3u8",
        "http://192.168.1.20/watch",
      );
      assert.ok(result.startsWith("#EXTM3U\n"));
      assert.ok(
        new TextEncoder().encode(result).byteLength <= 256 * 1024,
        "the fallback result stays within the byte budget",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("drops only explicit variant and audio playlist references", async () => {
    const master = "https://cdn.example.com/v/42/master.m3u8";
    const variant = "https://cdn.example.com/v/42/renditions/720/chunklist.m3u8";
    const audio = "https://audio.example.com/v/42/audio/en.m3u8";
    const unrelated = "https://cdn.example.com/v/42/episode-b/chunklist.m3u8";
    const playlists = new Map([
      [master, MASTER],
      [variant, MEDIA],
      [audio, MEDIA],
      [unrelated, MEDIA],
    ]);
    assert.deepEqual(
      await filterWithPlaylists([master, variant, audio, unrelated], playlists),
      [master, unrelated],
    );
  });

  test("uses chunklist and prog_index filenames as child hints beside one master", async () => {
    const bg = loadBackground(makeChrome());
    const master = "https://cdn.example.com/hls/master.m3u8";
    const chunklist = "https://cdn.example.com/hls/chunklist_b123.m3u8";
    const progIndex = "https://cdn.example.com/hls/prog_index_123.m3u8";
    const result = await bg.preferMasterPlaylists(
      [master, chunklist, progIndex],
      "https://page.example/watch",
      [master, chunklist, progIndex],
      async () => null,
    );
    assert.deepEqual(result, [master]);
  });

  test("rotating master tokens do not disable chunklist filename hints", async () => {
    const bg = loadBackground(makeChrome());
    const masterOld = "https://cdn.example.com/hls/master.m3u8?token=old";
    const masterNew = "https://cdn.example.com/hls/master.m3u8?token=new";
    const child = "https://cdn.example.com/hls/chunklist_b123.m3u8";
    const result = await bg.preferMasterPlaylists(
      [masterOld, masterNew, child],
      "https://page.example/watch",
      [masterOld, masterNew, child],
      async () => null,
    );
    assert.deepEqual(result, [masterOld, masterNew]);
  });

  test("does not classify an ordinary non-standard media playlist as a master", async () => {
    const ordinary = "https://cdn.example.com/v/42/720p.m3u8";
    const chunk = "https://cdn.example.com/v/42/chunklist.m3u8";
    assert.deepEqual(
      await filterWithPlaylists([ordinary, chunk], new Map([
        [ordinary, MEDIA],
        [chunk, MEDIA],
      ])),
      [ordinary, chunk],
    );
  });

  test("does not suppress a media playlist merely because it shares a directory", async () => {
    const master = "https://cdn.example.com/v/42/master.m3u8";
    const unrelated = "https://cdn.example.com/v/42/other.m3u8";
    assert.deepEqual(
      await filterWithPlaylists([master, unrelated], new Map([
        [master, MASTER],
        [unrelated, MEDIA],
      ])),
      [master, unrelated],
    );
  });

  test("uses conservative filename hints when playlist fetching fails", async () => {
    const master = "https://cdn.example.com/v/42/master.m3u8";
    const chunk = "https://cdn.example.com/v/42/chunklist.m3u8";
    assert.deepEqual(
      await filterWithPlaylists([master, chunk], new Map()),
      [master],
    );
  });

  test("uses filename hints when the paired Grab inspector cannot classify a master", async () => {
    const master = "https://cdn.example.com/v/42/master.m3u8";
    const child = "https://cdn.example.com/v/42/chunklist.m3u8";
    const bg = loadBackground(makeChrome());
    assert.deepEqual(
      await bg.preferMasterPlaylists(
        [master, child],
        null,
        [master, child],
        async () => null,
      ),
      [master],
    );
  });

  test("does not let DASH manifests suppress HLS playlists", async () => {
    const dash = "https://cdn.example.com/v/42/manifest.mpd";
    const hls = "https://cdn.example.com/v/42/chunklist.m3u8";
    assert.deepEqual(
      await filterWithPlaylists([dash, hls], new Map([[hls, MEDIA]])),
      [dash, hls],
    );
  });

  test("preserves direct files and duplicate-independent streams", async () => {
    const master = "https://cdn.example.com/v/42/master.m3u8";
    const child = "https://cdn.example.com/v/42/renditions/720/chunklist.m3u8";
    const direct = "https://cdn.example.com/v/42/video.mp4";
    const other = "https://cdn.example.com/v/43/chunklist.m3u8";
    assert.deepEqual(
      await filterWithPlaylists([direct, master, child, other], new Map([
        [master, MASTER],
        [child, MEDIA],
        [other, MEDIA],
      ])),
      [direct, master, other],
    );
  });

  test("multiple master files still make same-directory hints ambiguous", async () => {
    const bg = loadBackground(makeChrome());
    const master = "https://cdn.example.com/live/master.m3u8?id=alpha";
    const alternateMaster = "https://cdn.example.com/live/index.m3u8?id=alpha";
    const child = "https://cdn.example.com/live/chunklist.m3u8?id=alpha";
    const candidates = [master, alternateMaster, child];

    assert.deepEqual(
      await bg.preferMasterPlaylists(
        candidates,
        "https://page.example/watch",
        candidates,
        async () => null,
      ),
      candidates,
    );
  });

  test("coalesces an unlisted rotating query parameter before the manifest FIFO fills", async () => {
    const tabId = 211;
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const base = "https://cdn.example.com/live/master.m3u8";
    const start = Date.now();

    for (let value = 1; value <= 5; value += 1) {
      const url = `${base}?playSessionId=${value}`;
      await chrome._listeners["webRequest.onResponseStarted"]({
        tabId,
        frameId: 0,
        url,
        timeStamp: start + value * 1000,
        responseHeaders: [
          { name: "content-type", value: "application/vnd.apple.mpegurl" },
        ],
      });
      const observed = bg._videoFinds.get(tabId).sniffedByFrame.get(0) || [];
      assert.equal(observed.length, value < 4 ? value : 1);
      if (value >= 4) assert.equal(observed[0], url);
    }
    assert.deepEqual(
      await videoUrlsForFrame(bg, tabId, 0),
      [`${base}?playSessionId=5`],
    );
  });

  test("adaptive rotation ignores only the volatile parameter and keeps episode IDs separate", async () => {
    const tabId = 212;
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const base = "https://cdn.example.com/live/master.m3u8";
    const start = Date.now();

    for (const episode of ["alpha", "beta"]) {
      for (let value = 1; value <= 4; value += 1) {
        const url = `${base}?episode=${episode}&rnd=${value}`;
        await chrome._listeners["webRequest.onResponseStarted"]({
          tabId,
          frameId: 0,
          url,
          timeStamp: start + (episode === "beta" ? 5_000 : 0) + value * 500,
          responseHeaders: [
            { name: "content-type", value: "application/vnd.apple.mpegurl" },
          ],
        });
      }
    }

    const findings = bg._videoFinds.get(tabId);
    const observed = findings.sniffedByFrame.get(0) || [];
    assert.equal(observed.length, 2);
    assert.deepEqual(
      observed.map((url) => new URL(url).searchParams.get("episode")).sort(),
      ["alpha", "beta"],
    );
    assert.deepEqual(await videoUrlsForFrame(bg, tabId, 0), observed);

    await bg._flushVideoFindsPersistence(tabId);
    const stored = await chrome.storage.session.get("videoFinds:v2:" + tabId);
    assert.equal(stored["videoFinds:v2:" + tabId].rotatingQueryParams.length, 1);

    const restartedChrome = makeChrome({ session: chrome._session });
    const restarted = loadBackground(restartedChrome);
    await restarted._restoreVideoFinds(tabId);
    assert.deepEqual(await videoUrlsForFrame(restarted, tabId, 0), observed);
    const restoredFinds = restarted._videoFinds.get(tabId);
    for (const url of observed) {
      const key = restarted.videoUrlIdentityKey(url, restoredFinds, 0);
      assert.equal(restoredFinds.kindsByFrame.get(0).get(key), "hls");
      assert.ok(restoredFinds.sniffTimesByFrame.get(0).has(key));
      assert.ok(restoredFinds.sniffFirstSeenByFrame.get(0).has(key));
    }
  });

  test("v3 rotating-query restore keeps the first valid duplicate frame", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 167;
    const path = "https://cdn.example.com/live/master.m3u8";
    const firstExpiry = Date.now() + 10_000;
    const laterExpiry = Date.now() + 20_000;
    chrome._session.set("videoFinds:v2:" + tabId, {
      version: 3,
      savedAt: Date.now(),
      frames: [],
      observations: [],
      sniffSequence: 0,
      retiredFrames: [],
      rotatingQueryParams: [
        [0, [[path, [["token", firstExpiry]]]]],
        [0, [[path, [["token", laterExpiry]]]]],
      ],
      title: "",
    });

    await bg._restoreVideoFinds(tabId);
    const restored = bg._videoFinds.get(tabId).rotatingQueryParamsByFrame;
    assert.equal(
      restored.get(0).get(path).get("token"),
      firstExpiry,
      "duplicate frame entries follow restoreFrameMap's first-valid-entry-wins rule",
    );
    assert.equal(restored.size, 1);
  });

  test("expires adaptive identities and restores full query keys after an idle window", async () => {
    const originalNow = Date.now;
    let now = 1_800_000_000_000;
    Date.now = () => now;
    try {
      const tabId = 213;
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const base = "https://cdn.example.com/live/master.m3u8";
      const observe = async (value) => {
        now += 1_000;
        await chrome._listeners["webRequest.onResponseStarted"]({
          tabId,
          frameId: 0,
          url: `${base}?playSessionId=${value}`,
          timeStamp: now,
          responseHeaders: [
            { name: "content-type", value: "application/vnd.apple.mpegurl" },
          ],
        });
      };

      for (let value = 1; value <= 4; value += 1) await observe(value);
      let findings = bg._videoFinds.get(tabId);
      assert.equal(findings.sniffedByFrame.get(0).length, 1);
      assert.ok(findings.rotatingQueryParamsByFrame.get(0).has(base));

      now += 31_000;
      await observe(5);
      findings = bg._videoFinds.get(tabId);
      assert.equal(findings.rotatingQueryParamsByFrame.has(0), false);
      assert.deepEqual(
        findings.sniffedByFrame.get(0),
        [
          `${base}?playSessionId=4`,
          `${base}?playSessionId=5`,
        ],
      );
      assert.deepEqual(
        await videoUrlsForFrame(bg, tabId, 0),
        findings.sniffedByFrame.get(0),
      );
    } finally {
      Date.now = originalNow;
    }
  });

  test("query values outside the adaptive window remain separate", async () => {
    const originalNow = Date.now;
    let now = 1_800_000_000_000;
    Date.now = () => now;
    try {
      const tabId = 214;
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const base = "https://cdn.example.com/live/master.m3u8";

      for (let value = 1; value <= 4; value += 1) {
        now += 20_000;
        await chrome._listeners["webRequest.onResponseStarted"]({
          tabId,
          frameId: 0,
          url: `${base}?t=${value}`,
          timeStamp: now,
          responseHeaders: [
            { name: "content-type", value: "application/vnd.apple.mpegurl" },
          ],
        });
      }
      assert.equal(bg._videoFinds.get(tabId).sniffedByFrame.get(0).length, 4);
    } finally {
      Date.now = originalNow;
    }
  });

  test("public HLS inspection bounds child keys by UTF-8 bytes", async () => {
    const bg = loadBackground(makeChrome());
    const url = "https://cdn.example.com/live/master.m3u8";
    const oversizedChild = "https://cdn.example.com/" + "é".repeat(1025) + ".m3u8";
    assert.ok(oversizedChild.length < 2048, "the child key is within the old character limit");
    assert.ok(
      new TextEncoder().encode(oversizedChild).byteLength > 2048,
      "the child key exceeds the URL byte limit",
    );

    const result = await bg.inspectHlsPlaylist(url, null, async () => ({
      is_master: true,
      child_keys: [oversizedChild],
    }));
    assert.equal(result, null, "a child key over the byte limit invalidates the inspection");
  });

  test("HLS child filtering preserves separate query-identified streams", async () => {
    const bg = loadBackground(makeChrome());
    const master = "https://cdn.example.com/live/master.m3u8?id=alpha";
    const matchingChild = "https://cdn.example.com/live/chunklist.m3u8?id=alpha";
    const separateChild = "https://cdn.example.com/live/chunklist.m3u8?id=beta";
    const candidates = [master, matchingChild, separateChild];
    const inspector = async (url) => url === master
      ? {
          is_master: true,
          child_keys: ["https://cdn.example.com/live/chunklist.m3u8"],
        }
      : { is_master: false, child_keys: [] };

    assert.deepEqual(
      await bg.preferMasterPlaylists(
        candidates,
        "https://page.example/watch",
        candidates,
        inspector,
      ),
      [master, separateChild],
    );
  });

  test("only browser-sniffed public playlists use the paired Grab inspector", async () => {
    const pageReportedMaster = "https://page-selected.example/private/master.m3u8";
    const browserSniffedMaster = "https://cdn.example.com/observed/master.m3u8";
    const browserSniffedChild = "https://cdn.example.com/observed/rendition.m3u8";
    const inspections = [];
    const candidates = [pageReportedMaster, browserSniffedMaster, browserSniffedChild];
    const inspector = async (url) => {
      inspections.push(url);
      return url === browserSniffedMaster
        ? {
            is_master: true,
            child_keys: ["https://cdn.example.com/observed/rendition.m3u8"],
          }
        : { is_master: false, child_keys: [] };
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("public playlist inspection must not fetch from the extension");
    };
    try {
      const bg = loadBackground(makeChrome());
      const result = await bg.preferMasterPlaylists(
        candidates,
        "https://public.example/watch",
        [browserSniffedMaster, browserSniffedChild],
        inspector,
      );
      assert.deepEqual(inspections, [browserSniffedMaster, browserSniffedChild]);
      assert.deepEqual(result, [pageReportedMaster, browserSniffedMaster]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("unpaired public playlist inspection fetches in the requesting page context", async () => {
    const originalFetch = globalThis.fetch;
    const workerFetches = [];
    globalThis.fetch = async (url, options = {}) => {
      if (options.referrerPolicy === "no-referrer") workerFetches.push(String(url));
      return {
        ok: true,
        headers: { get: () => null },
        text: async () => "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nv720.m3u8\n",
      };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const url = "https://cdn.example.com/live/master.m3u8";
      const result = await bg.inspectHlsPlaylist(
        url,
        "https://page.example/watch",
        async () => null,
        { tabId: 55, frameId: 7 },
      );
      assert.equal(result && result.is_master, true);
      assert.equal(result.max_variant_height, 720);
      assert.deepEqual(result.child_keys, ["https://cdn.example.com/live/v720.m3u8"]);
      assert.deepEqual(workerFetches, [], "the extension worker never fetches the public hostname");
      assert.ok(
        chrome._calls.some(([name, tabId, message]) =>
          name === "tabs.sendMessage" &&
          tabId === 55 &&
          message?.type === "grab-fetch-track-list" &&
          message.url === url &&
          message.frameId === 7
        ),
        "the fetch is delegated to the requesting frame",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("extension-worker playlist fetching rejects public hostnames", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return { ok: true, text: async () => MASTER };
    };
    try {
      const bg = loadBackground(makeChrome());
      assert.equal(await bg.fetchHlsPlaylistText("https://cdn.example.com/master.m3u8"), null);
      assert.equal(fetchCount, 0, "a public hostname is never fetched with extension-worker privileges");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("verifies Grab once for a batch of public HLS playlists", async () => {
    const secret = "1a".repeat(32);
    const candidates = [
      "https://cdn.example.com/one/master.m3u8",
      "https://cdn.example.com/two/master.m3u8",
      "https://cdn.example.com/three/master.m3u8",
    ];
    const chrome = makeChrome({ localSettings: { pairingCode: secret } });
    const bg = loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    let helloRequests = 0;
    let inspectRequests = 0;
    const hmac = async (context, message) => {
      const keyBytes = new Uint8Array(
        secret.match(/.{2}/g).map((byte) => Number.parseInt(byte, 16)),
      );
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(context + message),
      );
      return Array.from(new Uint8Array(signature), (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");
    };
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        helloRequests += 1;
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(secret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        inspectRequests += 1;
        assert.equal(
          options.headers["X-Grab-Token"],
          await hmac("grab-inspect-hls\0", options.body),
        );
        return {
          ok: true,
          text: async () => JSON.stringify({ is_master: false, child_keys: [] }),
        };
      }
      throw new Error("unexpected request: " + String(value));
    };
    try {
      assert.deepEqual(
        await bg.preferMasterPlaylists(candidates, "https://page.example/watch", candidates),
        candidates,
      );
      assert.equal(helloRequests, 1);
      assert.equal(inspectRequests, candidates.length);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("caches successful public inspections by full URL and shares in-flight reads", async () => {
    const bg = loadBackground(makeChrome());
    const masterA = "https://cdn.example.com/v/42/master.m3u8?token=alpha";
    const masterB = "https://cdn.example.com/v/42/master.m3u8?token=beta";
    const child = "https://cdn.example.com/v/42/chunklist.m3u8";
    const inspected = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let started;
    const bothStarted = new Promise((resolve) => { started = resolve; });
    const inspector = async (url) => {
      inspected.push(url);
      if (inspected.length === 2) started();
      await gate;
      return url === masterA || url === masterB
        ? { is_master: true, child_keys: [child] }
        : { is_master: false, child_keys: [] };
    };

    const candidatesA = [masterA, child];
    const first = bg.preferMasterPlaylists(candidatesA, null, candidatesA, inspector);
    const concurrent = bg.preferMasterPlaylists(candidatesA, null, candidatesA, inspector);
    await bothStarted;
    release();
    const [firstResult, concurrentResult] = await Promise.all([first, concurrent]);
    assert.deepEqual(firstResult, [masterA]);
    assert.deepEqual(concurrentResult, [masterA]);
    assert.equal(inspected.length, 2, "concurrent menu rebuilds share the same two inspections");

    assert.deepEqual(
      await bg.preferMasterPlaylists(candidatesA, null, candidatesA, inspector),
      [masterA],
    );
    assert.equal(inspected.length, 2, "a cached success avoids another public inspection");

    const candidatesB = [masterB, child];
    assert.deepEqual(
      await bg.preferMasterPlaylists(candidatesB, null, candidatesB, inspector),
      [masterB],
    );
    assert.deepEqual(
      inspected.sort(),
      [masterA, masterB, child].sort(),
      "a different signed query string gets a distinct cache entry",
    );
  });

  test("public inspection cache does not serve entries across an unpair", async () => {
    const localSettings = { pairingCode: "1a".repeat(32) };
    const bg = loadBackground(makeChrome({ localSettings }));
    const url = "https://cdn.example.com/v/42/master.m3u8?token=alpha";
    let calls = 0;
    const inspector = async () => {
      calls += 1;
      return { is_master: true, child_keys: [] };
    };
    const prefer = () => bg.preferMasterPlaylists([url], null, [url], inspector);
    assert.deepEqual(await prefer(), [url]);
    assert.equal(calls, 1);
    await bg.savePairingSecret("");
    assert.deepEqual(await prefer(), [url]);
    assert.equal(calls, 2, "unpaired: the paired-era cache entry is not served");
  });

  test("an in-flight public inspection is not shared across a pairing rotation", async () => {
    const localSettings = { pairingCode: "1a".repeat(32) };
    const bg = loadBackground(makeChrome({ localSettings }));
    const url = "https://cdn.example.com/v/42/master.m3u8?token=rotate";
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let startedResolve;
    const started = new Promise((resolve) => { startedResolve = resolve; });
    const inspector = async () => {
      calls += 1;
      startedResolve();
      await gate;
      return { is_master: true, child_keys: [] };
    };
    const prefer = () => bg.preferMasterPlaylists([url], null, [url], inspector);

    const first = prefer();
    await started;
    await bg.savePairingSecret("2b".repeat(32));
    const second = prefer();
    release();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.deepEqual(firstResult, [url]);
    assert.deepEqual(secondResult, [url]);
    assert.equal(calls, 2, "the rotated pairing does not join the previous pairing's pending read");
  });

  test("negative-caches public inspection failures with a monotonic TTL", async () => {
    const originalMonotonicNow = performance.now;
    const originalWallClockNow = Date.now;
    let monotonicNow = 1_000;
    let wallClockNow = 1_000;
    performance.now = () => monotonicNow;
    Date.now = () => wallClockNow;
    try {
      const bg = loadBackground(makeChrome());
      const url = "https://cdn.example.com/v/42/master.m3u8?token=temporary";
      let attempts = 0;
      const inspector = async () => {
        attempts += 1;
        throw new Error("Grab inspection unavailable");
      };
      const inspect = () => bg.preferMasterPlaylists([url], null, [url], inspector);

      assert.deepEqual(await inspect(), [url]);
      assert.deepEqual(await inspect(), [url]);
      assert.equal(attempts, 1, "failed reads are cached rather than retried per rebuild");

      // A wall-clock rollback must not extend the cache entry.
      wallClockNow -= 60_000;
      monotonicNow += bg.HLS_PUBLIC_INSPECTION_CACHE_TTL_MS - 1;
      assert.deepEqual(await inspect(), [url]);
      assert.equal(attempts, 1, "wall-clock changes do not expire a still-fresh entry");

      // The monotonic deadline still expires it at the configured TTL.
      wallClockNow += 120_000;
      monotonicNow += 2;
      assert.deepEqual(await inspect(), [url]);
      assert.equal(attempts, 2, "the monotonic TTL expires the negative entry");
    } finally {
      performance.now = originalMonotonicNow;
      Date.now = originalWallClockNow;
    }
  });

  test("shares the four-request HLS inspection limit across concurrent menu builds", async () => {
    const secret = "1a".repeat(32);
    const firstBatch = Array.from({ length: 4 }, (_, index) =>
      `https://cdn.example.com/first/${index}/master.m3u8`
    );
    const secondBatch = Array.from({ length: 4 }, (_, index) =>
      `https://cdn.example.com/second/${index}/master.m3u8`
    );
    const bg = loadBackground(makeChrome({ localSettings: { pairingCode: secret } }));
    const originalFetch = globalThis.fetch;
    let helloRequests = 0;
    let inspectRequests = 0;
    let activeInspections = 0;
    let maximumActiveInspections = 0;
    const hmac = async (context, message) => {
      const keyBytes = new Uint8Array(
        secret.match(/.{2}/g).map((byte) => Number.parseInt(byte, 16)),
      );
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(context + message),
      );
      return Array.from(new Uint8Array(signature), (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");
    };
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        helloRequests += 1;
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(secret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        inspectRequests += 1;
        activeInspections += 1;
        maximumActiveInspections = Math.max(maximumActiveInspections, activeInspections);
        assert.equal(
          options.headers["X-Grab-Token"],
          await hmac("grab-inspect-hls\0", options.body),
        );
        // Keep requests overlapped so independent per-batch limits would
        // exceed Grab's process-wide four-request semaphore.
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeInspections -= 1;
        return {
          ok: true,
          text: async () => JSON.stringify({ is_master: false, child_keys: [] }),
        };
      }
      throw new Error("unexpected request: " + String(value));
    };

    try {
      const [first, second] = await Promise.all([
        bg.preferMasterPlaylists(firstBatch, "https://page.example/watch", firstBatch),
        bg.preferMasterPlaylists(secondBatch, "https://page.example/watch", secondBatch),
      ]);
      assert.deepEqual(first, firstBatch);
      assert.deepEqual(second, secondBatch);
      // #19 re-verifies the listener on cached-proof reuse, so hello
      // counts vary with concurrency; the slot limit below is the contract.
      assert.ok(helloRequests >= 2 && helloRequests <= 8, `observed ${helloRequests} hello requests`);
      assert.equal(inspectRequests, 8);
      assert.equal(activeInspections, 0);
      assert.ok(
        maximumActiveInspections <= 4,
        `observed ${maximumActiveInspections} simultaneous HLS inspections`,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("refreshes the Grab proof after inspections wait beyond the batch freshness window", async () => {
    const secret = "1a".repeat(32);
    const candidates = Array.from({ length: 6 }, (_, index) =>
      `https://cdn.example.com/queued/${index}/master.m3u8`
    );
    const bg = loadBackground(makeChrome({ localSettings: { pairingCode: secret } }));
    const originalFetch = globalThis.fetch;
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    let helloRequests = 0;
    let inspectRequests = 0;
    let activeInspections = 0;
    let maximumActiveInspections = 0;
    let releaseFirstWave;
    const firstWaveGate = new Promise((resolve) => { releaseFirstWave = resolve; });
    let signalFirstWave;
    const firstWaveStarted = new Promise((resolve) => { signalFirstWave = resolve; });
    const hmac = async (context, message) => {
      const keyBytes = new Uint8Array(
        secret.match(/.{2}/g).map((byte) => Number.parseInt(byte, 16)),
      );
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(context + message),
      );
      return Array.from(new Uint8Array(signature), (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");
    };
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        helloRequests += 1;
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(secret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        inspectRequests += 1;
        activeInspections += 1;
        maximumActiveInspections = Math.max(maximumActiveInspections, activeInspections);
        assert.equal(
          options.headers["X-Grab-Token"],
          await hmac("grab-inspect-hls\0", options.body),
        );
        if (inspectRequests === 4) signalFirstWave();
        if (inspectRequests <= 4) await firstWaveGate;
        activeInspections -= 1;
        return {
          ok: true,
          text: async () => JSON.stringify({ is_master: false, child_keys: [] }),
        };
      }
      throw new Error("unexpected request: " + String(value));
    };

    try {
      const pending = bg.preferMasterPlaylists(
        candidates,
        "https://page.example/watch",
        candidates,
      );
      await firstWaveStarted;
      assert.equal(helloRequests, 1, "the first four concurrent requests share one fresh proof");
      now += bg.HLS_INSPECTION_HANDSHAKE_MAX_AGE_MS + 1;
      releaseFirstWave();
      assert.deepEqual(await pending, candidates);
      assert.equal(inspectRequests, candidates.length);
      assert.equal(
        helloRequests,
        2,
        "the queued second wave obtains a fresh proof after the first proof ages out",
      );
      assert.ok(
        maximumActiveInspections <= 4,
        `observed ${maximumActiveInspections} simultaneous HLS inspections`,
      );
    } finally {
      releaseFirstWave();
      Date.now = originalNow;
      globalThis.fetch = originalFetch;
    }
  });

  test("unknown Grab inspection preserves every candidate", async () => {
    const candidates = [
      "https://cdn.example.com/observed/master.m3u8",
      "https://cdn.example.com/observed/rendition.m3u8",
    ];
    const bg = loadBackground(makeChrome());
    const result = await bg.preferMasterPlaylists(
      candidates,
      "https://public.example/watch",
      candidates,
      async () => null,
    );
    assert.deepEqual(result, candidates);
  });

  test("batch HLS inspector re-verifies after pairing rotation inside the cache window", async () => {
    const secretA = "1a".repeat(32);
    const secretB = "2b".repeat(32);
    let currentSecret = secretA;
    const localSettings = { pairingCode: secretA };
    const chrome = makeChrome({ localSettings });
    const bg = loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    let helloRequests = 0;
    let badTokens = 0;
    const hmacFor = async (secret, context, message) => {
      const keyBytes = new Uint8Array(
        secret.match(/.{2}/g).map((byte) => Number.parseInt(byte, 16)),
      );
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(context + message),
      );
      return Array.from(new Uint8Array(signature), (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");
    };
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        helloRequests += 1;
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(currentSecret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        const expected = await hmacFor(currentSecret, "grab-inspect-hls\0", options.body);
        if (options.headers["X-Grab-Token"] !== expected) {
          badTokens += 1;
          return { ok: false, status: 403, text: async () => "" };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ is_master: false, child_keys: [] }),
        };
      }
      throw new Error("unexpected request: " + String(value));
    };
    try {
      const inspector = bg.createHlsInspectionInspectorForBatch();
      const first = await inspector("https://cdn.example.com/one/master.m3u8");
      assert.equal(first?.is_master, false);
      assert.deepEqual(first?.child_keys, []);
      assert.equal(helloRequests, 1);

      // The user rotates the pairing code inside the 2s cache window.
      currentSecret = secretB;
      await bg.savePairingSecret(secretB);

      const second = await inspector("https://cdn.example.com/two/master.m3u8");
      assert.equal(second?.is_master, false, "the next inspection uses the rotated secret");
      assert.deepEqual(second?.child_keys, []);
      assert.equal(badTokens, 0, "no inspection is signed with the revoked secret");
      assert.equal(helloRequests, 2, "the inspector re-verifies after rotation");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("batch inspector does not sign with a secret rotated during verification", async () => {
    const secretA = "1a".repeat(32);
    const secretB = "2b".repeat(32);
    let currentSecret = secretA;
    const localSettings = { pairingCode: secretA };
    const chrome = makeChrome({ localSettings });
    const bg = loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    let releaseHello;
    const helloGate = new Promise((resolve) => { releaseHello = resolve; });
    let inspectPosts = 0;
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        const proofSecret = currentSecret;
        await helloGate;
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(proofSecret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        inspectPosts += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ is_master: false, child_keys: [] }),
        };
      }
      throw new Error("unexpected request: " + String(value));
    };
    try {
      const inspector = bg.createHlsInspectionInspectorForBatch();
      const pending = inspector("https://cdn.example.com/race/master.m3u8");
      await new Promise((r) => setTimeout(r, 30));
      currentSecret = secretB;
      await bg.savePairingSecret(secretB);
      releaseHello();
      const result = await pending;
      assert.equal(result, null, "rotated during verification: no inspection is signed");
      assert.equal(inspectPosts, 0, "no /inspect-hls POST under the revoked secret");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("batch inspector re-verifies the listener instead of trusting the cached proof", async () => {
    const secret = "1a".repeat(32);
    const otherSecret = "2b".repeat(32);
    let serverSecret = secret;
    const chrome = makeChrome({ localSettings: { pairingCode: secret } });
    const bg = loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    let inspectPosts = 0;
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(serverSecret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        inspectPosts += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ is_master: false, child_keys: [] }),
        };
      }
      throw new Error("unexpected request: " + String(value));
    };
    try {
      const inspector = bg.createHlsInspectionInspectorForBatch();
      const first = await inspector("https://cdn.example.com/one/master.m3u8");
      assert.equal(first?.is_master, false);
      assert.equal(inspectPosts, 1);
      serverSecret = otherSecret;
      const second = await inspector("https://cdn.example.com/two/master.m3u8");
      assert.equal(second, null, "stale cached proof is not trusted");
      assert.equal(inspectPosts, 1, "no second inspection is signed");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("paired HLS inspector streams its response under the byte budget", async () => {
    const secret = "1a".repeat(32);
    const chrome = makeChrome({ localSettings: { pairingCode: secret } });
    const bg = loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    let textCalls = 0;
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(secret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        let sent = false;
        return {
          ok: true,
          status: 200,
          body: {
            getReader: () => ({
              read: async () => {
                if (sent) return { done: true, value: undefined };
                sent = true;
                return { done: false, value: new Uint8Array(20000).fill(0x78) };
              },
              cancel: async () => {},
            }),
          },
          text: async () => {
            textCalls += 1;
            return "x".repeat(20000);
          },
        };
      }
      throw new Error("unexpected request: " + String(value));
    };
    try {
      const result = await bg.inspectHlsPlaylistWithGrab(
        "https://cdn.example.com/master.m3u8",
      );
      assert.equal(result, null, "an oversize inspector response is rejected");
      assert.equal(textCalls, 0, "the response is streamed under the budget, not buffered whole");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("uses the paired HMAC endpoint and omits browser credentials", async () => {
    const secret = "1a".repeat(32);
    const chrome = makeChrome({ localSettings: { pairingCode: secret } });
    const bg = loadBackground(chrome);
    const originalFetch = globalThis.fetch;
    const requests = [];
    const hmac = async (context, message) => {
      const keyBytes = new Uint8Array(
        secret.match(/.{2}/g).map((byte) => Number.parseInt(byte, 16)),
      );
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(context + message),
      );
      return Array.from(new Uint8Array(signature), (byte) =>
        byte.toString(16).padStart(2, "0")
      ).join("");
    };
    globalThis.fetch = async (value, options = {}) => {
      const url = new URL(String(value));
      if (url.pathname === "/hello") {
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(secret, options.headers?.["X-Grab-Client-Nonce"]),
        };
      }
      if (url.pathname === "/inspect-hls") {
        requests.push({ url: String(value), options });
        const body = JSON.parse(options.body);
        assert.equal(options.headers["X-Grab-Token"], await hmac("grab-inspect-hls\0", options.body));
        assert.equal(body.url, "https://cdn.example.com/master.m3u8?sig=secret");
        assert.equal(typeof body.timestamp_ms, "number");
        assert.match(body.nonce, /^[0-9a-f]{32}$/);
        return {
          ok: true,
          text: async () => JSON.stringify({
            is_master: true,
            child_keys: ["https://cdn.example.com/rendition.m3u8"],
            max_variant_height: 1080,
          }),
        };
      }
      throw new Error("unexpected request: " + String(value));
    };
    try {
      const result = await bg.inspectHlsPlaylistWithGrab(
        "https://cdn.example.com/master.m3u8?sig=secret",
      );
      assert.deepEqual(result, {
        is_master: true,
        child_keys: ["https://cdn.example.com/rendition.m3u8"],
        max_variant_height: 1080,
      });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "http://127.0.0.1:9412/inspect-hls");
      assert.equal(requests[0].options.credentials, "omit");
      assert.equal(requests[0].options.referrerPolicy, "no-referrer");
      assert.equal(requests[0].options.redirect, "error");
      assert.equal(
        Object.keys(requests[0].options.headers).some((key) => key.toLowerCase() === "cookie"),
        false,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("loopback helper covers mapped and unspecified IPv6 forms", () => {
    const bg = loadBackground(makeChrome());
    for (const host of [
      "[::ffff:127.0.0.1]",
      "::ffff:7f00:1",
      "::ffff:a9fe:1",
      "::7f00:1",
      "[::7f00:1]",
      "::a9fe:101",
      "::127.0.0.1",
      "::5",
      "[::5]",
      "::a9fe",
      "::808",
      "::",
      "::1",
      "fe80::1",
      "127.0.0.1",
      "localhost",
    ]) {
      assert.equal(bg.isLoopbackOrLinkLocalHost(host), true, host);
    }
    for (const host of ["192.168.1.5", "8.8.8.8", "::ffff:808:808", "::808:808", "2001:4860:4860::8888"]) {
      assert.equal(bg.isLoopbackOrLinkLocalHost(host), false, host);
    }
  });

  test("multiple trailing dots do not bypass private/loopback classification", () => {
    const bg = loadBackground(makeChrome());
    assert.equal(bg.isLoopbackOrLinkLocalHost("localhost.."), true);
    assert.equal(bg.isLoopbackOrLinkLocalHost("localhost..."), true);
    assert.equal(bg.isLoopbackOrLinkLocalHost("127.0.0.1.."), true);
    assert.equal(bg.isLoopbackOrLinkLocalHost("example.com.."), false);
    assert.equal(bg.isHlsPlaylistFetchAllowed("http://192.168.1.5../master.m3u8"), false);
    assert.equal(bg.isHlsPlaylistFetchAllowed("http://example.com../master.m3u8"), true);
    assert.equal(bg.isLoopbackOrLinkLocalHost("localhost" + ".".repeat(5000)), true);
  });

  test("IPv6 FE private/link-local host range boundaries stay exact", () => {
    const bg = loadBackground(makeChrome());
    for (const suffix of ["80", "bf", "c0", "ff"]) {
      assert.equal(
        bg.isHlsPlaylistFetchAllowed(`http://[fe${suffix}::1]/master.m3u8`),
        false,
        `fe${suffix} belongs to the blocked FE range`,
      );
    }
    for (const suffix of ["00", "7f"]) {
      assert.equal(
        bg.isHlsPlaylistFetchAllowed(`http://[fe${suffix}::1]/master.m3u8`),
        true,
        `fe${suffix} is outside the blocked FE range`,
      );
    }
  });

  test("rejects loopback and credential-bearing playlist fetches", async () => {
    const bg = loadBackground(makeChrome());
    assert.equal(await bg.inspectHlsPlaylist("http://127.0.0.1/master.m3u8"), null);
    assert.equal(await bg.inspectHlsPlaylist("http://localhost/master.m3u8"), null);
    assert.equal(bg.isHlsPlaylistFetchAllowed("http://192.168.1.1/master.m3u8", "http://localhost:3000"), false);
    assert.equal(bg.isHlsPlaylistFetchAllowed("http://localhost/master.m3u8", "http://localhost:3000"), false, "named loopback is refused locally; only IP literals may be fetched");
    assert.equal(bg.isHlsPlaylistFetchAllowed("http://127.0.0.1/master.m3u8", "http://127.0.0.1"), true);
    assert.equal(await bg.inspectHlsPlaylist("https://user:pass@example.com/master.m3u8"), null);
  });

  test("rejects private, carrier-grade NAT, and IPv6 ULA playlist targets from public tabs", async () => {
    const bg = loadBackground(makeChrome());
    const targets = [
      "http://10.0.0.1/master.m3u8",
      "http://172.16.0.1/master.m3u8",
      "http://192.168.1.1/master.m3u8",
      "http://100.64.0.1/master.m3u8",
      "http://192.0.0.8/master.m3u8",
      "http://198.18.0.1/master.m3u8",
      "http://198.19.255.255/master.m3u8",
      "http://224.0.0.1/master.m3u8",
      "http://240.0.0.1/master.m3u8",
      "http://[fd00::1]/master.m3u8",
      "http://[fc00::1]/master.m3u8",
      "http://[ff02::1]/master.m3u8",
      "http://[fec0::1]/master.m3u8",
      "http://[fed0::1]/master.m3u8",
      "http://[fee0::1]/master.m3u8",
      "http://[fef0::1]/master.m3u8",
    ];
    for (const target of targets) {
      assert.equal(await bg.inspectHlsPlaylist(target), null, target);
    }
  });

  test("allows globally reachable 192.0.0.9/.10 and hosts outside the IETF /24", async () => {
    const bg = loadBackground(makeChrome());
    const targets = [
      "http://192.0.0.9/master.m3u8",
      "http://192.0.0.10/master.m3u8",
      "http://192.0.66.1/master.m3u8",
    ];
    const inspected = [];
    const inspector = async (value) => {
      inspected.push(value);
      return { is_master: true, child_keys: [] };
    };
    for (const target of targets) {
      const result = await bg.inspectHlsPlaylist(target, null, inspector);
      assert.equal(result && result.is_master, true, target);
    }
    assert.deepEqual(inspected, targets);
  });

  test("private playlist fetches require the requester's full origin, not just its host", async () => {
    const bg = loadBackground(makeChrome());
    assert.equal(
      bg.isHlsPlaylistFetchAllowed("http://192.168.1.20:9999/hls/master.m3u8", "http://192.168.1.20:9999/watch"),
      true,
      "the identical private origin may fetch locally",
    );
    assert.equal(
      bg.isHlsPlaylistFetchAllowed("http://192.168.1.20:8080/hls/master.m3u8", "http://192.168.1.20:9999/watch"),
      false,
      "a different port on the same private host is a different origin",
    );
    assert.equal(
      bg.isHlsPlaylistFetchAllowed("https://192.168.1.20/hls/master.m3u8", "http://192.168.1.20/watch"),
      false,
      "a different scheme on the same private host is a different origin",
    );
    assert.equal(
      bg.isHlsPlaylistFetchAllowed("http://192.168.1.20/hls/master.m3u8", "http://192.168.1.20:80/watch"),
      true,
      "an explicit default port is the same origin",
    );
  });

  test("allows private playlists when the tab's own origin is private", async () => {
    const bg = loadBackground(makeChrome());
    const originalFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (value) => {
      requests.push(String(value));
      return {
        ok: true,
        text: async () => "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nrendition.m3u8",
      };
    };
    try {
      const sameHost = "http://192.168.1.20/master.m3u8";
      const anotherLanHost = "http://192.168.1.21/master.m3u8";
      const privateTab = "http://192.168.1.20/watch";
      const isMaster = async (value, origin) => {
        const result = await bg.inspectHlsPlaylist(value, origin);
        return result === null ? null : result.is_master;
      };
      assert.equal(await isMaster(sameHost, privateTab), true);
      assert.equal(
        await isMaster(anotherLanHost, privateTab),
        null,
        "a private page cannot probe a different private-network host",
      );
      assert.equal(
        await isMaster(anotherLanHost, "https://public.example/watch"),
        null,
      );
      assert.deepEqual(requests, [sameHost]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a private top page does not authorize a LAN fetch for a cross-origin frame", async () => {
    const chrome = makeChrome();
    chrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const bg = loadBackground(chrome);
    const tabId = 942;
    const crossOriginUrl = "http://192.168.1.20:9999/frame/master.m3u8";
    const sameOriginUrl = "http://192.168.1.20:9999/player/master.m3u8";
    const originalFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (value) => {
      requests.push(String(value));
      return {
        ok: true,
        text: async () => "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nrendition.m3u8",
      };
    };
    try {
      const observe = (url, documentUrl) =>
        chrome._listeners["webRequest.onResponseStarted"]({
          tabId,
          frameId: 5,
          url,
          documentUrl,
          timeStamp: Date.now(),
          responseHeaders: [
            { name: "content-type", value: "application/vnd.apple.mpegurl" },
          ],
        });
      await observe(crossOriginUrl, "https://public.example/embed");
      await observe(sameOriginUrl, "http://192.168.1.20:9999/player");
      const finds = bg._videoFinds.get(tabId);
      const tabOrigin = "http://192.168.1.20/watch";

      await bg.preferMasterPlaylists(
        [crossOriginUrl], tabOrigin, [crossOriginUrl], undefined, finds, 5,
      );
      assert.deepEqual(
        requests,
        [],
        "a public cross-origin frame cannot borrow the private top-level origin",
      );

      await bg.preferMasterPlaylists(
        [sameOriginUrl], tabOrigin, [sameOriginUrl], undefined, finds, 5,
      );
      assert.deepEqual(
        requests,
        [sameOriginUrl],
        "a private same-host frame still inspects locally",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a manifest message is authorized by its sending frame origin, not the top page", async () => {
    const chrome = makeChrome();
    chrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const bg = loadBackground(chrome);
    const tabId = 943;
    const url = "http://192.168.1.20:9999/message/master.m3u8";
    const originalFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (value) => {
      requests.push(String(value));
      return { ok: true, text: async () => "#EXTM3U\n#EXT-X-TARGETDURATION:6\n" };
    };
    try {
      await chrome._listeners["runtime.onMessage"](
        { type: "grab-manifest-body-detected", url, kind: "hls" },
        {
          tab: { id: tabId },
          frameId: 6,
          origin: "https://public.example",
          url: "https://public.example/embed",
        },
      );
      const finds = bg._videoFinds.get(tabId);
      await bg.preferMasterPlaylists(
        [url],
        "http://192.168.1.20/watch",
        [url],
        undefined,
        finds,
        6,
      );
      assert.deepEqual(requests, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a restored subframe keeps its requester origin for local playlist inspection", async () => {
    const chrome = makeChrome();
    chrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const bg = loadBackground(chrome);
    const tabId = 944;
    const url = "http://192.168.1.20:9999/restored/master.m3u8";
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId: 3,
      url,
      documentUrl: "http://192.168.1.20:9999/player",
      timeStamp: Date.now(),
      responseHeaders: [
        { name: "content-type", value: "application/vnd.apple.mpegurl" },
      ],
    });
    await bg._flushVideoFindsPersistence(tabId);

    const restartedChrome = makeChrome({ session: chrome._session });
    restartedChrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const restarted = loadBackground(restartedChrome);
    await restarted._restoreVideoFinds(tabId);
    const finds = restarted._videoFinds.get(tabId);
    assert.ok(finds, "the snapshot is restored");

    const originalFetch = globalThis.fetch;
    const requests = [];
    globalThis.fetch = async (value) => {
      requests.push(String(value));
      return { ok: true, text: async () => "#EXTM3U\n#EXT-X-TARGETDURATION:6\n" };
    };
    try {
      await restarted.preferMasterPlaylists(
        [url], "http://192.168.1.20/watch", [url], undefined, finds, 3,
      );
      assert.deepEqual(requests, [url], "the frame's own private origin authorizes the fetch");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("repeated manifest requests persist the latest requester origin", async () => {
    const chrome = makeChrome();
    chrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const bg = loadBackground(chrome);
    const tabId = 946;
    const frameId = 3;
    const url = "http://192.168.1.20:9999/shared/master.m3u8";
    const firstOrigin = "http://192.168.1.20:9999";
    const secondOrigin = "http://192.168.1.21:9999";
    const responseHeaders = [
      { name: "content-type", value: "application/vnd.apple.mpegurl" },
    ];

    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId,
      url,
      initiator: firstOrigin,
      documentUrl: firstOrigin + "/player",
      timeStamp: Date.now(),
      responseHeaders,
    });
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId,
      url,
      initiator: secondOrigin,
      documentUrl: secondOrigin + "/player",
      timeStamp: Date.now() + 1,
      responseHeaders,
    });

    const restartedChrome = makeChrome({ session: chrome._session });
    restartedChrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const restarted = loadBackground(restartedChrome);
    await restarted._restoreVideoFinds(tabId);
    assert.equal(
      restarted._videoFinds.get(tabId).sniffedUrlOriginsByFrame.get(frameId).get(url),
      secondOrigin,
      "the persisted origin must follow the latest requesting document",
    );
  });

  test("a manifest request without requester origin clears stale frame trust", async () => {
    const chrome = makeChrome();
    chrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const bg = loadBackground(chrome);
    const tabId = 947;
    const frameId = 4;
    const url = "http://192.168.1.20:9999/shared/master.m3u8";
    const origin = "http://192.168.1.20:9999";
    const responseHeaders = [
      { name: "content-type", value: "application/vnd.apple.mpegurl" },
    ];

    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId,
      url,
      initiator: origin,
      documentUrl: origin + "/player",
      timeStamp: Date.now(),
      responseHeaders,
    });
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId,
      frameId,
      url,
      timeStamp: Date.now() + 1,
      responseHeaders,
    });

    const restartedChrome = makeChrome({ session: chrome._session });
    restartedChrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const restarted = loadBackground(restartedChrome);
    await restarted._restoreVideoFinds(tabId);
    const origins = restarted._videoFinds.get(tabId).sniffedUrlOriginsByFrame;
    assert.equal(
      origins.get(frameId)?.has(url) || false,
      false,
      "an unknown requester must not inherit the previous frame's private-host authorization",
    );
  });

  test("restore drops malformed requester origins", async () => {
    const chrome = makeChrome();
    const tabId = 945;
    const validUrl = "http://192.168.1.20:9999/valid/master.m3u8";
    const oversizedOrigin = "http://192.168.1.20/" + "a".repeat(3000);
    chrome._session.set(`videoFinds:v2:${tabId}`, {
      version: 3,
      frames: [],
      observations: [[3, [
        [validUrl, 1, "hls", null, null, null, 0, "http://192.168.1.20"],
        ["http://192.168.1.20:9999/bad/master.m3u8", 1, "hls", null, null, null, 0, "not-an-origin"],
        ["http://192.168.1.20:9999/js/master.m3u8", 1, "hls", null, null, null, 0, "javascript:alert(1)"],
        ["http://192.168.1.20:9999/path/master.m3u8", 1, "hls", null, null, null, 0, "http://192.168.1.20/player"],
        ["http://192.168.1.20:9999/huge/master.m3u8", 1, "hls", null, null, null, 0, oversizedOrigin],
      ]]],
      captions: [],
      sniffSequence: 0,
      retiredFrames: [],
      rotatingQueryParams: [],
      title: "",
      savedAt: Date.now(),
    });

    const bg = loadBackground(chrome);
    await bg._restoreVideoFinds(tabId);
    const origins = bg._videoFinds.get(tabId).sniffedUrlOriginsByFrame;
    assert.deepEqual([...origins.get(3)], [[validUrl, "http://192.168.1.20"]]);
  });
});

describe("opt-in video access", () => {
  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  /// Permissions + scripting mocks. `state.granted` is the page-access answer;
  /// webRequest and scripting are tracked separately like real optional grants.
  function withPermissionApis(chrome, granted) {
    const state = {
      granted,
      webRequest: granted,
      scripting: granted,
      registered: [],
      registerCalls: 0,
      unregisterCalls: 0,
      failRegisterIds: new Set(),
    };
    chrome.permissions = {
      contains: async (query) => {
        const permissions = (query && query.permissions) || [];
        if (permissions.includes("webRequest")) return state.webRequest && state.granted;
        if (permissions.includes("scripting")) return state.scripting && state.granted;
        return state.granted;
      },
      onAdded: { addListener: (fn) => { state.onAdded = fn; } },
      onRemoved: { addListener: (fn) => { state.onRemoved = fn; } },
    };
    chrome.scripting = {
      getRegisteredContentScripts: async ({ ids }) =>
        state.registered.filter((s) => ids.includes(s.id)),
      registerContentScripts: async (scripts) => {
        state.registerCalls += 1;
        await tick(5); // A real call is async: lets concurrent syncs interleave.
        for (const script of scripts) {
          if (state.failRegisterIds.has(script.id)) {
            state.failRegisterIds.delete(script.id);
            throw new Error("Injected registration failure: " + script.id);
          }
          if (state.registered.some((r) => r.id === script.id)) {
            throw new Error("Duplicate script ID: " + script.id);
          }
          state.registered.push(script);
        }
      },
      unregisterContentScripts: async ({ ids }) => {
        state.unregisterCalls += 1;
        state.registered = state.registered.filter((s) => !ids.includes(s.id));
      },
    };
    return state;
  }

  test("the detector is registered only with page access and detection on", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const state = withPermissionApis(chrome, false);
    const bg = loadBackground(chrome);

    await bg.syncVideoScript();
    assert.equal(state.registered.length, 0, "no page access: nothing registered");

    state.granted = true;
    state.webRequest = true;
    state.scripting = true;
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);
    const [pageSniffer, bridge, script] = state.registered;
    assert.equal(pageSniffer.id, "grab-video-page-sniffer");
    assert.deepEqual(pageSniffer.js, ["video-page-sniffer.js"]);
    assert.equal(pageSniffer.runAt, "document_start");
    assert.equal(pageSniffer.world, "MAIN");
    assert.equal(pageSniffer.allFrames, true);
    assert.equal(bridge.id, "grab-video-sniffer-bridge");
    assert.deepEqual(bridge.js, ["video-sniffer-bridge.js"]);
    assert.equal(bridge.runAt, "document_start");
    assert.equal(bridge.allFrames, true);
    assert.equal(bridge.world ?? "ISOLATED", "ISOLATED");
    assert.equal(script.id, bg.VIDEO_SCRIPT_ID);
    assert.deepEqual(script.matches, ["http://*/*", "https://*/*"]);
    assert.deepEqual(script.js, ["content.js"]);
    assert.equal(script.allFrames, true);

    shared.syncSettings.detectVideos = false;
    chrome.tabs.query = (_query, callback) => callback([{ id: 41 }, { id: 42 }]);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 0, "detection off: unregistered");
    assert.deepEqual(
      chrome._calls.filter((call) => call[0] === "tabs.sendMessage").map((call) => call[1]),
      [41, 42],
      "existing frames are told to restore their page hooks immediately",
    );

    shared.syncSettings.detectVideos = true;
    await bg.syncVideoScript();
    assert.deepEqual(
      chrome._calls.filter((call) => call[0] === "tabs.sendMessage").slice(-2).map((call) => call[2]),
      [
        { type: "grab-enable-video-sniffer" },
        { type: "grab-enable-video-sniffer" },
      ],
      "existing page bridges are told to reactivate before permission revocation is tested",
    );
    chrome._calls.length = 0;

    state.granted = false;
    state.webRequest = false;
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 0, "page access revoked: stays unregistered");
  });

  test("registers origin-fallback matching on supported Chromium and Firefox versions", async () => {
    const chrome = makeChrome({});
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);

    assert.equal(bg.matchOriginAsFallbackSupported("Mozilla/5.0 Chrome/118.0.0.0 Safari/537.36"), false);
    assert.equal(bg.matchOriginAsFallbackSupported("Mozilla/5.0 Chrome/119.0.0.0 Safari/537.36"), true);
    assert.equal(bg.matchOriginAsFallbackSupported("Mozilla/5.0 Firefox/127.0"), false);
    assert.equal(bg.matchOriginAsFallbackSupported("Mozilla/5.0 Firefox/128.0"), true);

    await bg.syncVideoScript();
    const supported = bg.matchOriginAsFallbackSupported(globalThis.navigator?.userAgent || "");
    assert.equal(state.registered.length, 3);
    for (const script of state.registered) {
      assert.equal(
        script.matchOriginAsFallback === true,
        supported,
        `${script.id} must match browser support for opaque-origin frame injection`,
      );
    }
  });

  test("sync does not register when scripting is revoked but webRequest remains", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    state.scripting = false;
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 0, "revoked scripting permission: nothing registered");
  });

  test("startup still sniffs via webRequest when scripting was revoked", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    state.scripting = false;
    const bg = loadBackground(chrome);
    await tick(50);
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId: 771,
      frameId: 0,
      url: "https://cdn.example.com/hls/master.m3u8",
      statusCode: 200,
      timeStamp: 1000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    const finds = bg._videoFinds.get(771);
    assert.equal(
      finds ? (finds.sniffedByFrame.get(0)?.length || 0) : 0,
      1,
      "revoked scripting permission: webRequest sniffing still detects at startup",
    );
  });

  test("a settings change still enables webRequest sniffing without scripting", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    state.scripting = false;
    const bg = loadBackground(chrome);
    await tick(50);
    await chrome._listeners["storage.onChanged"](
      { detectVideos: { newValue: true } },
      "sync",
    );
    await tick(30);
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId: 772,
      frameId: 0,
      url: "https://cdn.example.com/hls/master.m3u8",
      statusCode: 200,
      timeStamp: 1000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    const finds = bg._videoFinds.get(772);
    assert.equal(
      finds ? (finds.sniffedByFrame.get(0)?.length || 0) : 0,
      1,
      "settings change without scripting permission: webRequest sniffing still detects",
    );
  });

  test("a permission grant after startup turns detection on for the stored setting", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, false);
    const bg = loadBackground(chrome);
    await tick(50);

    state.granted = true;
    state.webRequest = true;
    state.scripting = true;
    await state.onAdded({ permissions: ["webRequest", "scripting"], origins: [] });
    await tick(30);
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId: 774,
      frameId: 0,
      url: "https://cdn.example.com/hls/master.m3u8",
      statusCode: 200,
      timeStamp: 1000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    const finds = bg._videoFinds.get(774);
    assert.equal(
      finds ? (finds.sniffedByFrame.get(0)?.length || 0) : 0,
      1,
      "onAdded recomputes the gate so a grant landing without the popup alive still enables sniffing",
    );
  });

  test("cookie-only page access does not enable video detection", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, false);
    const bg = loadBackground(chrome);

    // Pairing for cookie forwarding grants host access, but not webRequest.
    state.granted = true;
    state.webRequest = false;
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 0, "site access alone is not video consent");

    state.webRequest = true;
    state.scripting = true;
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3, "video permission plus site access enables all detector scripts");

    state.webRequest = false;
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 0, "revoking webRequest unregisters the detector");
  });

  test("failed unregistration is reported to the caller as not settled", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);

    const originalUnregister = chrome.scripting.unregisterContentScripts;
    chrome.scripting.unregisterContentScripts = async ({ ids }) => {
      if (ids.includes("grab-video-page-sniffer")) {
        throw new Error("unregister denied");
      }
      return originalUnregister({ ids });
    };
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      shared.syncSettings.detectVideos = false;
      const settled = await bg.syncVideoScript();
      assert.equal(settled, false, "the caller keeps scripting permission for a retry");
      assert.ok(
        state.registered.some((script) => script.id === "grab-video-page-sniffer"),
        "the failed script remains registered",
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  test("tabs are still notified when the registration inspect fails", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);

    chrome.tabs.query = (_query, callback) => callback([{ id: 41 }]);
    chrome.scripting.getRegisteredContentScripts = async () => {
      throw new Error("scripting permission revoked");
    };
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      shared.syncSettings.detectVideos = false;
      const settled = await bg.syncVideoScript();
      assert.equal(settled, false);
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(
      chrome._calls.some(
        ([name, , msg]) => name === "tabs.sendMessage" && msg?.type === "grab-disable-video-sniffer",
      ),
      "open tabs are told to disable even when inspect fails",
    );
  });

  test("tabs are notified after registration settles, and navigation re-syncs", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);

    const events = [];
    const originalUnregister = chrome.scripting.unregisterContentScripts;
    chrome.scripting.unregisterContentScripts = async (arg) => {
      events.push("unregister");
      return originalUnregister(arg);
    };
    const originalSend = chrome.tabs.sendMessage;
    chrome.tabs.sendMessage = async (tabId, msg) => {
      events.push("notify:" + msg.type);
      return originalSend(tabId, msg);
    };
    chrome.tabs.query = (_query, callback) => callback([{ id: 41 }]);

    shared.syncSettings.detectVideos = false;
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 0);
    const firstNotify = events.indexOf("notify:grab-disable-video-sniffer");
    assert.ok(
      firstNotify > events.lastIndexOf("unregister"),
      "the disable notification follows unregistration",
    );

    await chrome._listeners["tabs.onUpdated"](41, { status: "loading" });
    await tick();
    await tick();
    assert.equal(
      events.filter((event) => event === "notify:grab-disable-video-sniffer").length,
      2,
      "a tab loading during the sync window is re-notified",
    );
  });

  test("rapid navigations coalesce into one registration sync", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);

    let inspectCalls = 0;
    const originalInspect = chrome.scripting.getRegisteredContentScripts;
    chrome.scripting.getRegisteredContentScripts = async (arg) => {
      inspectCalls += 1;
      return originalInspect(arg);
    };
    for (const tabId of [41, 42, 43]) {
      await chrome._listeners["tabs.onUpdated"](tabId, { status: "loading" });
    }
    await tick(150);
    assert.equal(inspectCalls, 1, "three rapid navigations run one coalesced sync");
  });

  test("permission revocation turns detection off in the worker", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);

    state.webRequest = false;
    state.onRemoved({ permissions: ["webRequest"], origins: [] });
    await bg.syncVideoScript();

    await chrome._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/v/clip.mp4", blob: false }] },
      { tab: { id: 9 } },
    );
    await tick();
    assert.equal(bg._videoFinds.has(9), false, "reports stay dropped after revocation");
  });

  test("revoking scripting alone keeps webRequest detection on", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    await tick(50);

    state.scripting = false;
    state.onRemoved({ permissions: ["scripting"], origins: [] });
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId: 773,
      frameId: 0,
      url: "https://cdn.example.com/hls/master.m3u8",
      statusCode: 200,
      timeStamp: 1000,
      responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
    });
    const finds = bg._videoFinds.get(773);
    assert.equal(
      finds ? (finds.sniffedByFrame.get(0)?.length || 0) : 0,
      1,
      "scripting revocation unregisters page scripts but must not stop webRequest sniffing",
    );
  });

  test("a registered content-script definition is reconciled when its files drift", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    state.registered.push({
      id: bg.VIDEO_SCRIPT_ID,
      matches: ["http://*/*", "https://*/*"],
      js: ["shared.js", "content.js"],
      allFrames: true,
      runAt: "document_idle",
      persistAcrossSessions: true,
    });

    await bg.syncVideoScript();

    assert.equal(state.unregisterCalls, 1);
    assert.equal(state.registerCalls, 3, "two missing scripts and the stale detector register independently");
    assert.equal(state.registered.length, 3);
    assert.deepEqual(
      state.registered.map((script) => script.id),
      ["grab-video-page-sniffer", "grab-video-sniffer-bridge", bg.VIDEO_SCRIPT_ID],
    );
    assert.deepEqual(state.registered[2].js, ["content.js"]);
    assert.equal(state.registered[0].world, "MAIN");
  });

  test("one failed script registration does not block the remaining detectors", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    state.failRegisterIds.add("grab-video-page-sniffer");
    const bg = loadBackground(chrome);
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      await bg.syncVideoScript();
      assert.deepEqual(
        state.registered.map((script) => script.id),
        [bg.VIDEO_SCRIPT_ID],
        "the bridge stays unregistered while its MAIN-world suppressor is missing",
      );
      assert.equal(state.registerCalls, 2);

      await bg.syncVideoScript();
      assert.deepEqual(
        state.registered.map((script) => script.id),
        [bg.VIDEO_SCRIPT_ID, "grab-video-page-sniffer", "grab-video-sniffer-bridge"],
      );
      assert.equal(state.registerCalls, 4, "the failed script and its dependent bridge are retried");
    } finally {
      console.warn = originalWarn;
    }
  });

  test("an already-registered bridge is unregistered when the MAIN-world observer fails", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);

    state.registered = state.registered.filter((script) => script.id !== "grab-video-page-sniffer");
    state.failRegisterIds.add("grab-video-page-sniffer");
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      await bg.syncVideoScript();
    } finally {
      console.warn = originalWarn;
    }

    assert.deepEqual(
      state.registered.map((script) => script.id),
      [bg.VIDEO_SCRIPT_ID],
      "the bridge is removed when its MAIN-world suppressor cannot be registered",
    );
  });

  test("script notifications are sent only on per-tab state transitions", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    chrome.tabs.query = (_query, callback) => callback([{ id: 41 }, { id: 42 }]);
    const bg = loadBackground(chrome);
    // loadBackground's startup rescan sends one unrelated message; establish
    // the baseline after startup before measuring enable/disable transitions.
    chrome._calls.length = 0;
    const count = () => chrome._calls.filter((call) => call[0] === "tabs.sendMessage").length;

    await bg.syncVideoScript();
    assert.equal(count(), 2);
    await bg.syncVideoScript();
    assert.equal(count(), 2, "repeated enable does not restart page handshakes");

    state.granted = false;
    state.webRequest = false;
    await bg.syncVideoScript();
    assert.equal(count(), 4);
    await bg.syncVideoScript();
    assert.equal(count(), 4, "repeated disable is not resent");
  });

  test("concurrent triggers register the script once", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);

    await Promise.all([bg.syncVideoScript(), bg.syncVideoScript(), bg.syncVideoScript()]);
    assert.equal(state.registerCalls, 3, "each definition registers once");
    assert.equal(state.registered.length, 3);
  });

  test("a rejected settings read leaves the sync chain usable", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    const bg = loadBackground(chrome);
    const originalWarn = console.warn;
    console.warn = () => {};
    let failNext = true;
    const readSettings = chrome.storage.sync.get;
    chrome.storage.sync.get = async (defaults) => {
      if (failNext) {
        failNext = false;
        throw new Error("Injected settings failure");
      }
      return readSettings(defaults);
    };
    try {
      await bg.syncVideoScript();
      await bg.syncVideoScript();
      assert.equal(state.registered.length, 3, "the sync after the failure still registers the detector");
    } finally {
      console.warn = originalWarn;
    }
  });

  test("without the scripting namespace sync does nothing and does not throw", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    await assert.doesNotReject(() => bg.syncVideoScript());
  });

  test("the sync message resolves after the worker unregisters persisted scripts", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const state = withPermissionApis(chrome, true);
    chrome.runtime.id = "test-extension";
    chrome.runtime.getURL = (path) => `chrome-extension://test-extension/${path}`;
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);

    shared.syncSettings.detectVideos = false;
    const reply = await new Promise((resolve) => {
      const kept = chrome._listeners["runtime.onMessage"](
        { type: "grab-sync-video-script" },
        { id: chrome.runtime.id, url: chrome.runtime.getURL("options.html") },
        resolve,
      );
      assert.equal(kept, true, "the channel stays open for the async answer");
    });

    assert.deepEqual(reply, { ok: true });
    assert.equal(state.registered.length, 0, "scripts are unregistered before the reply");
  });

  test("the worker starts without webRequest and registers the sniffer once it is granted", () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, false);
    delete chrome.webRequest; // A fresh install: optional permission not granted.
    const bg = loadBackground(chrome);
    assert.equal(bg.registerSniffer(), false, "no namespace, nothing to register");

    const event = {
      count: 0,
      addListener(fn, filter, extra) {
        this.count += 1;
        this.fn = fn;
        this.filter = filter;
        this.extra = extra;
      },
      hasListener(fn) {
        return this.fn === fn;
      },
    };
    chrome.webRequest = { onResponseStarted: event }; // The user granted it.
    state.onAdded({ permissions: ["webRequest"] });
    assert.equal(event.count, 1);
    assert.deepEqual(event.filter.types, ["media", "xmlhttprequest", "other"]);
    assert.deepEqual(event.extra, ["responseHeaders"]);

    state.onAdded({ origins: ["https://*/*"] }); // Another grant must not stack a duplicate.
    assert.equal(event.count, 1);
  });

  test("a permission grant whose sniffer registration throws still resolves", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    let addListenerCalls = 0;
    chrome.webRequest = {
      onResponseStarted: {
        hasListener: () => false,
        addListener: () => {
          addListenerCalls += 1;
          // The first call happens at load; the grant re-registers.
          if (addListenerCalls > 1) throw new Error("listener registration failed");
        },
      },
    };
    loadBackground(chrome);
    // registerSniffer() sits in the same listener: its synchronous throw must
    // not turn a granted permission into a rejected listener promise.
    await state.onAdded({ permissions: ["webRequest"], origins: ["https://*/*"] });
  });

  test("a permission grant with unreadable settings resolves instead of rejecting", async () => {
    const chrome = makeChrome();
    const state = withPermissionApis(chrome, true);
    const originalGet = chrome.storage.sync.get;
    chrome.storage.sync.get = async () => {
      throw new Error("sync storage unavailable");
    };
    try {
      loadBackground(chrome);
      // The async onAdded listener must swallow the storage failure: an
      // unhandled rejection here dies in the worker instead of failing closed.
      await state.onAdded({
        permissions: ["webRequest", "scripting"],
        origins: ["https://*/*"],
      });
      assert.equal(
        state.registered.length,
        0,
        "unreadable settings must not register the page detectors",
      );
    } finally {
      chrome.storage.sync.get = originalGet;
    }
  });
});

describe("menu row titles", () => {
  test("ampersands and percent signs are escaped so page titles display literally", () => {
    const bg = loadBackground(makeChrome());
    // "&" would otherwise be swallowed as an access-key marker, "%s" replaced.
    assert.equal(bg.menuRowTitle("Tom & Jerry", ""), "Tom && Jerry");
    assert.equal(bg.menuRowTitle("100% pure", "720p"), "100%% pure • 720p");
    assert.equal(bg.menuRowTitle("Q&A: 50%s off", "1080p"), "Q&&A: 50%%s off • 1080p");
  });
});

describe("worker keep-alive during long handoff waits", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  test("pings an extension API while the task runs and stops afterwards", async () => {
    const chrome = makeChrome();
    let pings = 0;
    chrome.runtime.getPlatformInfo = async () => {
      pings += 1;
      return {};
    };
    const bg = loadBackground(chrome);

    const result = await bg.withWorkerKeepAlive(async () => {
      await sleep(80);
      return "done";
    }, 10);
    assert.equal(result, "done");
    assert.ok(pings >= 3, `expected repeated pings, got ${pings}`);

    const after = pings;
    await sleep(50);
    assert.equal(pings, after, "the timer is cleared when the task ends");
  });

  test("stops pinging when the task rejects", async () => {
    const chrome = makeChrome();
    let pings = 0;
    chrome.runtime.getPlatformInfo = async () => {
      pings += 1;
      return {};
    };
    const bg = loadBackground(chrome);

    await assert.rejects(
      bg.withWorkerKeepAlive(async () => {
        await sleep(30);
        throw new Error("boom");
      }, 10),
      /boom/,
    );
    const after = pings;
    await sleep(50);
    assert.equal(pings, after);
  });

  test("runs the task unchanged where getPlatformInfo does not exist", async () => {
    const bg = loadBackground(makeChrome());
    assert.equal(await bg.withWorkerKeepAlive(async () => 42, 10), 42);
  });

  test("the keep-alive interval stays under Chrome's 30 s idle limit", () => {
    const bg = loadBackground(makeChrome());
    assert.ok(bg.KEEPALIVE_INTERVAL_MS < 30_000);
  });
});

describe("video-menu warning badge tab validation", () => {
  test("isTabWarned returns a strict boolean for valid and invalid tab ids", async () => {
    const bg = loadBackground(makeChrome());
    await bg.warnedTabsReady;

    for (const tabId of [null, undefined, -1, 1.5, "7"]) {
      assert.equal(bg.isTabWarned(tabId), false, String(tabId));
      assert.equal(typeof bg.isTabWarned(tabId), "boolean", String(tabId));
    }
    assert.equal(bg.isTabWarned(7), false);

    bg._warnedTabs.add(7);
    assert.equal(bg.isTabWarned(7), true);
  });

  test("badge clearing skips invalid tabs and preserves warned tabs", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    await bg.warnedTabsReady;

    for (const tabId of [null, undefined, -1, 1.5, "7"]) {
      bg.clearUnwarnedVideoMenuBadge(tabId);
    }
    assert.deepEqual(
      chrome._calls.filter(([name]) => name === "action.setBadgeText"),
      [],
      "invalid tab ids must never reach the action API",
    );

    bg.clearUnwarnedVideoMenuBadge(7);
    bg._warnedTabs.add(8);
    bg.clearUnwarnedVideoMenuBadge(8);
    assert.deepEqual(
      chrome._calls.filter(([name]) => name === "action.setBadgeText"),
      [["action.setBadgeText", { tabId: 7, text: "" }]],
      "only an unwarned valid tab has its badge cleared",
    );
  });
});

describe("warned tabs survive a worker restart", () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));

  test("additions and removals are written through and restored", async () => {
    const shared = {};
    const bg1 = loadBackground(makeChrome({ session: chrome._session }));
    await bg1.warnedTabsReady;
    bg1._warnedTabs.add(7);
    bg1._warnedTabs.add(9);
    await tick();
    assert.deepEqual(shared.session.get("warnedTabs"), [7, 9]);

    // A new worker instance over the same session storage.
    const bg2 = loadBackground(makeChrome({ session: chrome._session }));
    await bg2.warnedTabsReady;
    assert.equal(bg2._warnedTabs.has(7), true);
    assert.equal(bg2._warnedTabs.has(9), true);

    bg2._warnedTabs.delete(7);
    await tick();
    assert.deepEqual(shared.session.get("warnedTabs"), [9]);
  });

  test("ignores corrupt stored data", async () => {
    const shared = {};
    makeChrome({ session: chrome._session });
    shared.session.set("warnedTabs", ["x", 3, null, { a: 1 }]);
    const bg = loadBackground(makeChrome({ session: chrome._session }));
    await bg.warnedTabsReady;
    assert.deepEqual([...bg._warnedTabs], [3]);
  });
});

test("manifest sniffing prunes untracked frame activity", async () => {
  const chrome = makeChrome();
  const bg = loadBackground(chrome);
  const tabId = 1764;
  const listener = chrome._listeners["webRequest.onResponseStarted"];
  const response = (url, timeStamp) => listener({
    tabId,
    frameId: 0,
    url,
    timeStamp,
    statusCode: 200,
    responseHeaders: [{
      name: "content-type",
      value: "application/vnd.apple.mpegurl",
    }],
  });

  await response("https://cdn.example.com/activity/first.m3u8", 1_700_000_000_000);
  const finds = bg._videoFinds.get(tabId);
  const activity = bg._frameActivityForFinds(finds);
  assert.ok(activity instanceof Map);
  activity.set(23, 1_700_000_000_100);
  assert.equal(activity.has(23), true, "fixture contains an untracked activity entry");

  await response("https://cdn.example.com/activity/second.m3u8", 1_700_000_000_200);

  assert.equal(activity.has(23), false, "manifest sniffing prunes activity for frames with no tracked state");
  assert.equal(activity.has(0), true, "the observed frame remains tracked");
});

describe("caption sniffing", () => {
  const sniff = (
    chrome, tabId, url, headers = [], frameId = 0, timeStamp = 1000, statusCode = 200,
  ) => chrome._listeners["webRequest.onResponseStarted"]({
    tabId, frameId, url, timeStamp, statusCode, responseHeaders: headers,
  });
  const header = (name, value) => ({ name, value });

  test("classifies caption responses without changing manifest or media behavior", () => {
    const bg = loadBackground(makeChrome());
    for (const [url, contentType, expected] of [
      ["https://cdn.example.com/captions.en.vtt", "text/vtt", "caption"],
      ["https://cdn.example.com/captions.srt", "application/x-subrip", "caption"],
      ["https://cdn.example.com/subtitles/session", "text/webvtt", "caption"],
      ["https://cdn.example.com/captions.en.vtt?token=1", "text/plain", "caption"],
      ["https://cdn.example.com/captions.en.vtt", "", "caption"],
      ["https://cdn.example.com/notes.txt", "text/plain", null],
      ["https://cdn.example.com/hls/playlist.txt", "text/plain", "manifest"],
      ["https://cdn.example.com/hls/Master.txt?token=1", "text/plain; charset=utf-8", "manifest"],
      ["http://cdn.example.com/hls/playlist.txt", "text/plain", null],
      ["https://user:pass@cdn.example.com/hls/playlist.txt", "text/plain", null],
      ["https://cdn.example.com/hls/stream.txt", "text/plain", null],
      ["https://cdn.example.com/notes", "text/plain", null],
      ["https://cdn.example.com/page?file=captions.vtt", "", null],
      ["https://cdn.example.com/live/master.m3u8", "text/plain", "manifest"],
      ["https://cdn.example.com/v/clip.mp4", "video/mp4", "media"],
    ]) assert.equal(bg.classifyStream(url, contentType), expected, `${url} (${contentType})`);
  });

  test("a .vtt response is recorded as a bounded per-frame candidate with no body fetch or menu row", async () => {
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 401;
      const url = "https://cdn.example.com/captions.en.vtt?token=1";
      await sniff(chrome, tabId, url, [
        header("content-type", "text/vtt"),
        header("content-language", "fr"),
      ], 0, 1234);

      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), [{
        url, contentType: "text/vtt", observedAt: 1234, language: "en", frameSniffed: true,
      }]);
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 3), [], "other frames stay empty");
      const finds = bg._videoFinds.get(tabId);
      assert.equal(finds.sniffedByFrame.has(0), false, "captions do not become manifests");
      assert.equal(finds.kindsByFrame.has(0), false, "captions add no menu rows");
      assert.equal(fetches, 0, "the response body is never fetched");
      assert.equal(
        chrome._calls.some(([name, id]) => name === "menus.create" && String(id).startsWith("grabVideo:")),
        false,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a non-200 caption response is not recorded", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 402;
    await sniff(
      chrome,
      tabId,
      "https://cdn.example.com/captions.en.vtt",
      [header("content-type", "text/vtt")],
      0,
      1234,
      404,
    );
    assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);
  });

  test("a non-200 media response is not stored as a detected stream", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 403;
    await sniff(
      chrome,
      tabId,
      "https://cdn.example.com/v/clip.mp4",
      [header("content-type", "video/mp4")],
      0,
      1234,
      404,
    );
    const finds = bg._videoFinds.get(tabId);
    assert.equal(
      finds ? finds.sniffedByFrame.has(0) : false,
      false,
      "an error response must not become a detected stream",
    );
  });

  test("a non-200 track-list JSON response neither fetches nor queues captions", async () => {
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      return { ok: true, text: async () => "[]" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 404;
      await sniff(
        chrome,
        tabId,
        "https://cdn.example.net/subs/token.json",
        [header("content-type", "application/json")],
        0,
        1234,
        500,
      );
      assert.equal(fetches, 0, "an error response must not trigger a track-list re-fetch");
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a track-list JSON response records its caption tracks for the frame", async () => {
    const originalFetch = globalThis.fetch;
    const tracksUrl = "https://cdn.example.net/subs/token.json";
    const fetchCalls = [];
    globalThis.fetch = async (url, opts) => {
      fetchCalls.push([String(url), opts]);
      if (String(url).includes("subs/token.json")) {
        return {
          ok: true,
          text: async () => JSON.stringify([
            {
              file: "https://user:pass@cdn.example.net/captions.it.vtt",
              label: "Italian",
              kind: "captions",
            },
            {
              file: "https://cdn.example.net/captions.en.vtt",
              label: "English - English",
              kind: "captions",
              default: true,
            },
            {
              file: "https://subs.example.net/captions.es.vtt",
              label: "Spanish",
              kind: "captions",
            },
            {
              file: "captions.fr.vtt",
              label: "French",
              kind: "captions",
            },
            {
              file: "//evil.example.org/captions.de.vtt",
              label: "German",
              kind: "captions",
            },
            {
              file: "https://subs.example.net/captions.fr",
              label: "French",
              kind: "captions",
            },
            {
              file: "https://example.net/poster.jpg",
              label: "Poster",
              kind: "metadata",
            },
          ]),
        };
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 403;
      // A sniffed manifest first, mirroring a real player session.
      await sniff(chrome, tabId, "https://cdn.example.com/master.m3u8", [
        header("content-type", "application/vnd.apple.mpegurl"),
      ], 2, 1000);
      await sniff(chrome, tabId, tracksUrl, [
        header("content-type", "application/json"),
      ], 2, 2000);

      const candidates = bg.captionCandidatesForFrame(tabId, 2);
      assert.deepEqual(candidates.map((c) => c.url), [
        "https://cdn.example.net/captions.en.vtt",
        "https://subs.example.net/captions.es.vtt",
        "https://cdn.example.net/subs/captions.fr.vtt",
        "https://evil.example.org/captions.de.vtt",
      ]);
      assert.deepEqual(candidates.map((c) => c.language), ["en", "es", "fr", "de"]);
      // Only the same-origin-as-config track earns sniffed trust; the
      // cross-origin JSON-named track stays subject to the origin filter.
      // Same-origin-as-config (absolute or resolved-relative) is trusted;
      // cross-origin and protocol-relative names are recorded untrusted.
      assert.deepEqual(candidates.map((c) => c.frameSniffed), [true, false, true, false]);
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), [], "other frames stay empty");

      const trackFetches = fetchCalls.filter(([url]) => url.includes("subs/token.json"));
      assert.equal(trackFetches.length, 1, "the track list is fetched once");
      assert.equal(trackFetches[0][1].credentials, "omit", "no cookies are sent cross-origin");
      assert.equal(trackFetches[0][1].redirect, "error", "redirects are not followed");

      // A repeat sniff of the same config URL does not refetch.
      await sniff(chrome, tabId, tracksUrl, [
        header("content-type", "application/json"),
      ], 2, 3000);
      assert.equal(
        fetchCalls.filter(([url]) => url.includes("subs/token.json")).length,
        1,
        "attempted track-list URLs are cached",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("pending track-lists are capped per tab so one tab cannot evict another's queue", async () => {
    const originalFetch = globalThis.fetch;
    const fetches = [];
    globalThis.fetch = async (url) => {
      fetches.push(String(url));
      return { ok: true, text: async () => "[]" };
    };
    try {
      const chrome = makeChrome();
      loadBackground(chrome);
      const tabA = 421;
      const tabB = 422;
      for (let i = 0; i < 70; i++) {
        await sniff(chrome, tabA, `https://cdn.example.net/subs/a${i}.json`, [
          header("content-type", "application/json"),
        ], 0, 3000 + i);
      }
      await sniff(chrome, tabB, "https://cdn.example.net/subs/b0.json", [
        header("content-type", "application/json"),
      ], 0, 4000);
      // Detecting video in B drains B's queued config even though A flooded.
      await sniff(chrome, tabB, "https://cdn.example.com/b/master.m3u8", [
        header("content-type", "application/vnd.apple.mpegurl"),
      ], 0, 5000);
      await new Promise((r) => setTimeout(r, 30));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        fetches.filter((u) => u.includes("/subs/b0.json")).length,
        1,
        "tab B's queued config survives tab A's flood",
      );
      await sniff(chrome, tabA, "https://cdn.example.com/a/master.m3u8", [
        header("content-type", "application/vnd.apple.mpegurl"),
      ], 0, 6000);
      await new Promise((r) => setTimeout(r, 30));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        fetches.filter((u) => u.includes("/subs/a")).length,
        16,
        "tab A keeps only its per-tab pending cap",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("track-list attempts are quota'd per tab so one tab cannot exhaust the global budget", async () => {
    const originalFetch = globalThis.fetch;
    const fetches = [];
    globalThis.fetch = async (url) => {
      fetches.push(String(url));
      return { ok: true, text: async () => "[]" };
    };
    try {
      const chrome = makeChrome();
      loadBackground(chrome);
      const tabA = 424;
      const tabB = 425;
      const json = [header("content-type", "application/json")];
      await sniff(chrome, tabA, "https://cdn.example.com/a/clip.mp4", [
        header("content-type", "video/mp4"),
      ], 0, 1000);
      await sniff(chrome, tabB, "https://cdn.example.com/b/clip.mp4", [
        header("content-type", "video/mp4"),
      ], 0, 1000);
      for (let i = 0; i < 70; i++) {
        await sniff(chrome, tabA, `https://cdn.example.net/subs/a${i}.json`, json, 0, 3000 + i);
      }
      assert.equal(
        fetches.filter((u) => u.includes("/subs/a")).length,
        64,
        "tab A is capped at its per-tab attempt quota",
      );
      await sniff(chrome, tabB, "https://cdn.example.net/subs/b0.json", json, 0, 9000);
      assert.equal(
        fetches.filter((u) => u.includes("/subs/b0.json")).length,
        1,
        "tab B still gets its attempt after tab A's flood",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a track-list queued across navigation is not fetched afterwards", async () => {
    const originalFetch = globalThis.fetch;
    const fetches = [];
    globalThis.fetch = async (url) => {
      fetches.push(String(url));
      return { ok: true, text: async () => "[]" };
    };
    try {
      const chrome = makeChrome();
      loadBackground(chrome);
      const L = chrome._listeners;
      const tabId = 426;
      await L["tabs.onActivated"]({ tabId });
      let releaseGate;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      let gated = true;
      const originalGet = chrome.storage.session.get;
      chrome.storage.session.get = async (...args) => {
        if (gated) await gate;
        return originalGet(...args);
      };
      try {
        const sniffing = L["webRequest.onResponseStarted"]({
          tabId,
          frameId: 0,
          url: "https://cdn.example.net/subs/gated.json",
          statusCode: 200,
          timeStamp: 1000,
          responseHeaders: [{ name: "content-type", value: "application/json" }],
        });
        await new Promise((r) => setTimeout(r, 30));
        await L["tabs.onUpdated"](tabId, { status: "loading", url: "https://example.com/next" });
        gated = false;
        releaseGate();
        await sniffing;
      } finally {
        chrome.storage.session.get = originalGet;
      }
      // Video detected on the new page drains whatever stayed queued.
      await sniff(chrome, tabId, "https://cdn.example.com/new/master.m3u8", [
        header("content-type", "application/vnd.apple.mpegurl"),
      ], 0, 9000);
      await new Promise((r) => setTimeout(r, 30));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        fetches.filter((u) => u.includes("gated.json")).length,
        0,
        "the pre-navigation config is never fetched",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("track-list fetch targets only the requesting frame and ignores wrong-frame replies", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 432;
    const deliveries = [];
    chrome.tabs.sendMessage = async (id, msg, options) => {
      chrome._calls.push(["tabs.sendMessage", id, msg, options]);
      if (msg?.type === "grab-fetch-track-list") deliveries.push({ msg, options });
    };
    await sniff(chrome, tabId, "https://cdn.example.com/clip.mp4", [
      header("content-type", "video/mp4"),
    ], 0, 1000);
    const sniffing = sniff(chrome, tabId, "https://cdn.example.net/subs/token.json", [
      header("content-type", "application/json"),
    ], 3, 2000);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(deliveries.length, 1, "one page fetch was requested");
    assert.equal(deliveries[0].options?.frameId, 3, "the request targets frame 3 only");

    const reply = (frameId, file) => chrome._listeners["runtime.onMessage"](
      {
        type: "grab-track-list-result",
        requestId: deliveries[0].msg.requestId,
        text: JSON.stringify([{ file, label: "English", kind: "captions" }]),
      },
      { id: chrome.runtime.id, tab: { id: tabId }, frameId },
    );
    reply(99, "https://evil.example.net/wrong.vtt");
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 3),
      [],
      "a reply from the wrong frame does not resolve the fetch",
    );

    reply(3, "https://cdn.example.net/captions.en.vtt");
    await sniffing;
    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 3).map((c) => c.url),
      ["https://cdn.example.net/captions.en.vtt"],
    );
  });

  test("track-list fetch runs in the page context, not the worker", async () => {
    const originalFetch = globalThis.fetch;
    const fetches = [];
    globalThis.fetch = async (url) => {
      fetches.push(String(url));
      if (String(url).includes("subs/token.json")) {
        return {
          ok: true,
          text: async () => JSON.stringify([{
            file: "https://cdn.example.net/captions.en.vtt",
            label: "English",
            kind: "captions",
          }]),
        };
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 430;
      await sniff(chrome, tabId, "https://cdn.example.com/clip.mp4", [
        header("content-type", "video/mp4"),
      ], 0, 1000);
      await sniff(chrome, tabId, "https://cdn.example.net/subs/token.json", [
        header("content-type", "application/json"),
      ], 0, 2000);
      await new Promise((r) => setTimeout(r, 50));
      assert.ok(
        chrome._calls.some(
          ([n, , m]) => n === "tabs.sendMessage" && m?.type === "grab-fetch-track-list",
        ),
        "the worker asks the page context to fetch",
      );
      assert.ok(
        bg.captionCandidatesForFrame(tabId, 0).some((c) => c.url.includes("captions.en.vtt")),
        "captions recorded from the page-fetched body",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("track-list fetch failure in page context records nothing", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      text: async () => JSON.stringify([{
        file: "https://cdn.example.net/captions.en.vtt",
        label: "English",
        kind: "captions",
      }]),
    });
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 431;
      chrome.tabs.sendMessage = async (id, msg) => {
        chrome._calls.push(["tabs.sendMessage", id, msg]);
        if (msg?.type === "grab-fetch-track-list") {
          queueMicrotask(() => {
            chrome._listeners["runtime.onMessage"](
              { type: "grab-track-list-result", requestId: msg.requestId, text: null },
              { id: chrome.runtime.id, tab: { id: tabId }, frameId: msg.frameId },
            );
          });
        }
      };
      await sniff(chrome, tabId, "https://cdn.example.com/clip.mp4", [
        header("content-type", "video/mp4"),
      ], 0, 1000);
      await sniff(chrome, tabId, "https://cdn.example.net/subs/token.json", [
        header("content-type", "application/json"),
      ], 0, 2000);
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("track-list attempt cache fails closed at capacity instead of evicting", async () => {
    const originalFetch = globalThis.fetch;
    let trackFetches = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes("/subs/t")) trackFetches += 1;
      return { ok: true, text: async () => "[]" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      // Spread attempts across tabs so the global cap (not any per-tab
      // quota) is what binds: 20 tabs x 26 attempts = 520 > 512.
      for (let tab = 0; tab < 20; tab++) {
        const tabId = 416 + tab;
        await sniff(chrome, tabId, "https://cdn.example.com/clip.mp4", [
          header("content-type", "video/mp4"),
          header("content-length", "2048"),
        ], 0, 2000);
        for (let i = 0; i < 26; i++) {
          await sniff(
            chrome, tabId, `https://cdn.example.net/subs/t${tab * 26 + i}.json`,
            [header("content-type", "application/json")], 0, 3000 + tab * 26 + i,
          );
        }
      }
      assert.equal(trackFetches, 512, "attempts stop at capacity");
      await sniff(chrome, 416, "https://cdn.example.net/subs/t0.json", [
        header("content-type", "application/json"),
      ], 0, 9000);
      assert.equal(trackFetches, 512, "the first attempted URL is not evicted into a re-fetch");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("track-list captions survive a restart that lands before the JSON sniff", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("subs/token.json")) {
        return {
          ok: true,
          text: async () => JSON.stringify([{
            file: "https://cdn.example.net/captions.en.vtt",
            label: "English",
            kind: "captions",
          }]),
        };
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const shared = {};
      const tabId = 404;
      const firstChrome = makeChrome({ session: chrome._session });
      const first = loadBackground(firstChrome);
      await sniff(firstChrome, tabId, "https://cdn.example.com/master.m3u8", [
        header("content-type", "application/vnd.apple.mpegurl"),
      ], 2, 1000);
      await first._flushVideoFindsPersistence(tabId);

      // Worker restarted: in-memory finds are gone, session snapshot remains.
      // The track-list sniff must restore before recording, or persisting the
      // captions-only state would clobber the manifest evidence.
      const secondChrome = makeChrome({ session: chrome._session });
      const second = loadBackground(secondChrome);
      await sniff(secondChrome, tabId, "https://cdn.example.net/subs/token.json", [
        header("content-type", "application/json"),
      ], 2, 2000);
      await second._flushVideoFindsPersistence(tabId);

      const third = loadBackground(makeChrome({ session: chrome._session }));
      await third._restoreVideoFinds(tabId);
      const candidates = third.captionCandidatesForFrame(tabId, 2);
      assert.deepEqual(candidates.map((c) => c.url), [
        "https://cdn.example.net/captions.en.vtt",
      ]);
      assert.ok(candidates.every((c) => c.frameSniffed === true));
      assert.ok(
        (third._videoFinds.get(tabId).sniffedByFrame.get(2) || []).includes(
          "https://cdn.example.com/master.m3u8",
        ),
        "the earlier manifest evidence survives the track-list append",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("track-list page results accept the restored 256 KiB budget and reject larger bodies", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 406;
    const payload = JSON.stringify([{
      file: "https://subs.example.net/captions.es.vtt",
      label: "Español",
      kind: "captions",
    }]);
    const largeAcceptedPayload = payload +
      " ".repeat(256 * 1024 - Buffer.byteLength(payload));
    chrome.tabs.sendMessage = async (id, msg) => {
      chrome._calls.push(["tabs.sendMessage", id, msg]);
      if (msg?.type !== "grab-fetch-track-list") return;
      const text = String(msg.url).includes("too-big")
        ? "a".repeat(256 * 1024 + 1)
        : String(msg.url).includes("large-ok")
          ? largeAcceptedPayload
          : payload;
      queueMicrotask(() => {
        chrome._listeners["runtime.onMessage"](
          { type: "grab-track-list-result", requestId: msg.requestId, text },
          { id: chrome.runtime.id, tab: { id: tabId }, frameId: msg.frameId },
        );
      });
    };
    await sniff(chrome, tabId, "https://cdn.example.com/master.m3u8", [
      header("content-type", "application/vnd.apple.mpegurl"),
    ], 0, 500);

    await sniff(chrome, tabId, "https://cdn.example.net/subs/large-ok.json", [
      header("content-type", "application/json"),
      header("content-length", String(Buffer.byteLength(largeAcceptedPayload))),
    ], 0, 1000);
    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 0).map((c) => c.url),
      ["https://subs.example.net/captions.es.vtt"],
      "a valid page result over 64 KiB but under 256 KiB remains inspectable",
    );

    await sniff(chrome, tabId, "https://cdn.example.net/subs/too-big.json", [
      header("content-type", "application/json"),
    ], 0, 2000);
    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 0).map((c) => c.url),
      ["https://subs.example.net/captions.es.vtt"],
      "a page result larger than 256 KiB records nothing",
    );
  });

  test("a track-list JSON on a private host is never re-fetched", async () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls = [];
    globalThis.fetch = async (url, opts) => {
      fetchCalls.push([String(url), opts]);
      return { ok: true, text: async () => "[]" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 409;
      await sniff(chrome, tabId, "https://cdn.example.com/master.m3u8", [
        header("content-type", "application/vnd.apple.mpegurl"),
      ], 0, 1000);
      await sniff(chrome, tabId, "https://127.0.0.1:8765/config.json", [
        header("content-type", "application/json"),
      ], 0, 2000);
      await sniff(chrome, tabId, "http://192.168.1.5/config.json", [
        header("content-type", "application/json"),
      ], 0, 3000);
      assert.equal(
        fetchCalls.filter(([url]) => url.includes("config.json")).length,
        0,
        "private/loopback config URLs are never re-requested from the worker",
      );
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("an http track-list config never mints sniffed trust", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("subs/token.json")) {
        return {
          ok: true,
          text: async () => JSON.stringify([{
            file: "http://cdn.example.net/captions.en.vtt",
            label: "English",
            kind: "captions",
          }]),
        };
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 410;
      await sniff(chrome, tabId, "https://cdn.example.com/master.m3u8", [
        header("content-type", "application/vnd.apple.mpegurl"),
      ], 0, 500);
      await sniff(chrome, tabId, "http://cdn.example.net/subs/token.json", [
        header("content-type", "application/json"),
      ], 0, 1000);
      const candidates = bg.captionCandidatesForFrame(tabId, 0);
      assert.equal(candidates.length, 1, "the http track is still recorded");
      assert.equal(candidates[0].frameSniffed, false, "http configs cannot mint trust");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("track-list JSON is only re-fetched once video is detected in the tab", async () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls = [];
    globalThis.fetch = async (url, opts) => {
      fetchCalls.push(String(url));
      if (String(url).includes("subs/token.json")) {
        return {
          ok: true,
          text: async () => JSON.stringify([{
            file: "https://cdn.example.net/captions.en.vtt",
            label: "English",
            kind: "captions",
          }]),
        };
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 411;
      const tracksUrl = "https://cdn.example.net/subs/token.json";
      const trackFetches = () => fetchCalls.filter((u) => u.includes("subs/token.json")).length;

      // Config arrives before any detected video: not re-fetched yet, and
      // the attempt is not burned - it is queued for the drain below.
      await sniff(chrome, tabId, tracksUrl, [header("content-type", "application/json")], 0, 1000);
      assert.equal(trackFetches(), 0, "no re-fetch without detected video in the tab");
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);

      // A DOM video report (frames-only detection) drains the queued config.
      await chrome._listeners["tabs.onActivated"]({ tabId });
      await new Promise((r) => setTimeout(r, 10));
      await chrome._listeners["runtime.onMessage"](
        { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/movie.mp4", blob: false }] },
        { tab: { id: tabId } },
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(trackFetches(), 1, "queued config drains once video is detected");
      assert.deepEqual(
        bg.captionCandidatesForFrame(tabId, 0).map((c) => c.url),
        ["https://cdn.example.net/captions.en.vtt"],
      );

      // Media-only detection (no DOM frames, no manifest) also opens the gate.
      const mediaTabId = 412;
      await sniff(chrome, mediaTabId, tracksUrl, [header("content-type", "application/json")], 0, 1000);
      assert.equal(trackFetches(), 1, "still gated before any detection on the new tab");
      await sniff(chrome, mediaTabId, "https://cdn.example.com/clip.mp4", [
        header("content-type", "video/mp4"),
        header("content-length", "2048"),
      ], 0, 2000);
      await new Promise((r) => setTimeout(r, 50));
      await sniff(chrome, mediaTabId, tracksUrl, [header("content-type", "application/json")], 0, 3000);
      assert.equal(trackFetches(), 2, "media sniff opens the gate for a later config sniff");
      assert.deepEqual(
        bg.captionCandidatesForFrame(mediaTabId, 0).map((c) => c.url),
        ["https://cdn.example.net/captions.en.vtt"],
      );

      await sniff(chrome, tabId, "https://cdn.example.com/master.m3u8", [
        header("content-type", "application/vnd.apple.mpegurl"),
      ], 0, 2000);
      await sniff(chrome, tabId, tracksUrl, [header("content-type", "application/json")], 0, 3000);
      assert.equal(trackFetches(), 2, "same URL parses once video exists");
      assert.deepEqual(
        bg.captionCandidatesForFrame(tabId, 0).map((c) => c.url),
        ["https://cdn.example.net/captions.en.vtt"],
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("pending track lists are purged when the tab navigates", async () => {
    const originalFetch = globalThis.fetch;
    let trackFetches = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes("subs/token.json")) {
        trackFetches += 1;
        return {
          ok: true,
          text: async () => JSON.stringify([{
            file: "https://cdn.example.net/captions.en.vtt",
            label: "English",
            kind: "captions",
          }]),
        };
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 413;
      const tracksUrl = "https://cdn.example.net/subs/token.json";
      await sniff(chrome, tabId, tracksUrl, [header("content-type", "application/json")], 0, 1000);
      assert.equal(trackFetches, 0, "queued while no video is detected");

      await chrome._listeners["tabs.onUpdated"](tabId, { status: "loading", url: "https://example.com/next" });

      await chrome._listeners["tabs.onActivated"]({ tabId });
      await new Promise((r) => setTimeout(r, 10));
      await chrome._listeners["runtime.onMessage"](
        { type: "grab-videos-detected", videos: [{ src: "https://cdn.example.com/movie.mp4", blob: false }] },
        { tab: { id: tabId } },
      );
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(trackFetches, 0, "the previous document's queued config is not drained");
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("in-flight track-list fetch records nothing after detection is turned off", async () => {
    const originalFetch = globalThis.fetch;
    let resolveFetch;
    let fetchStarted = false;
    globalThis.fetch = async (url) => {
      if (String(url).includes("subs/token.json")) {
        fetchStarted = true;
        return new Promise((resolve) => { resolveFetch = resolve; });
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 414;
      const tracksUrl = "https://cdn.example.net/subs/token.json";
      await sniff(chrome, tabId, "https://cdn.example.com/clip.mp4", [
        header("content-type", "video/mp4"),
        header("content-length", "2048"),
      ], 0, 2000);

      const pending = sniff(chrome, tabId, tracksUrl, [header("content-type", "application/json")], 0, 3000);
      for (let i = 0; i < 50 && !fetchStarted; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(fetchStarted, true, "the re-fetch is in flight");

      await chrome._listeners["storage.onChanged"]({ detectVideos: { newValue: false } }, "sync");
      resolveFetch({
        ok: true,
        text: async () => JSON.stringify([{
          file: "https://cdn.example.net/captions.en.vtt",
          label: "English",
          kind: "captions",
        }]),
      });
      await pending;
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);
      assert.equal(bg._videoFinds.has(tabId), false, "cleared finds are not recreated");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("in-flight track-list fetch records nothing after the tab navigates", async () => {
    const originalFetch = globalThis.fetch;
    let resolveFetch;
    let fetchStarted = false;
    globalThis.fetch = async (url) => {
      if (String(url).includes("subs/token.json")) {
        fetchStarted = true;
        return new Promise((resolve) => { resolveFetch = resolve; });
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 415;
      const tracksUrl = "https://cdn.example.net/subs/token.json";
      await sniff(chrome, tabId, "https://cdn.example.com/clip.mp4", [
        header("content-type", "video/mp4"),
        header("content-length", "2048"),
      ], 0, 2000);

      const pending = sniff(chrome, tabId, tracksUrl, [header("content-type", "application/json")], 0, 3000);
      for (let i = 0; i < 50 && !fetchStarted; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.equal(fetchStarted, true, "the re-fetch is in flight");

      await chrome._listeners["tabs.onUpdated"](tabId, { status: "loading", url: "https://example.com/next" });
      resolveFetch({
        ok: true,
        text: async () => JSON.stringify([{
          file: "https://cdn.example.net/captions.en.vtt",
          label: "English",
          kind: "captions",
        }]),
      });
      await pending;
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);
      assert.equal(bg._videoFinds.has(tabId), false, "cleared finds are not recreated");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("generic text/plain responses are ignored", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    await sniff(chrome, 402, "https://cdn.example.com/notes.txt", [
      header("content-type", "text/plain"),
    ]);
    assert.equal(bg._videoFinds.has(402), false);
    assert.deepEqual(bg.captionCandidatesForFrame(402, 0), []);
  });

  test("non-success text/plain playlist responses are ignored", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    await sniff(
      chrome,
      408,
      "https://cdn.example.com/hls/playlist.txt",
      [header("content-type", "text/plain")],
      0,
      4321,
      404,
    );
    assert.equal(bg._videoFinds.has(408), false);
  });

  test("named text/plain HLS endpoint is queued as a manifest without fetching its body", async () => {
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      return { ok: true, text: async () => "#EXTM3U\n" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 407;
      const url = "https://cdn.example.com/hls/playlist.txt?token=1";
      await sniff(chrome, tabId, url, [header("content-type", "text/plain")], 0, 4321);
      const finds = bg._videoFinds.get(tabId);
      assert.ok(finds, "candidate is retained as a detected stream");
      assert.ok(finds.sniffedByFrame.get(0).includes(url));
      assert.equal(
        finds.kindsByFrame.get(0).get(bg.videoUrlIdentityKey(url, finds, 0)),
        "hls",
      );
      assert.equal(fetches, 0, "the extension only classifies response metadata");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("per-frame and per-tab caps evict the oldest candidates", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 403;
    const perFrame = bg.MAX_CAPTIONS_PER_FRAME;
    const perTab = bg.MAX_CAPTIONS_PER_TAB;
    const caption = (frame, index) =>
      `https://cdn.example.com/f${frame}/cap-${index}.vtt`;

    for (let index = 0; index < perFrame + 2; index += 1) {
      await sniff(chrome, tabId, caption(0, index), [], 0, 1000 + index);
    }
    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 0).map((candidate) => candidate.url),
      Array.from({ length: perFrame }, (_, i) => caption(0, i + 2)),
    );

    for (let index = 0; index < perTab - perFrame; index += 1) {
      await sniff(chrome, tabId, caption(1, index), [], 1, 2000 + index);
    }
    assert.equal(bg.captionCandidatesForFrame(tabId, 0).length, perFrame);
    assert.equal(bg.captionCandidatesForFrame(tabId, 1).length, perTab - perFrame);

    await sniff(chrome, tabId, caption(2, 0), [], 2, 3000);
    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 0).map((candidate) => candidate.url),
      Array.from({ length: perFrame - 1 }, (_, i) => caption(0, i + 3)),
      "the oldest tab-wide observation is evicted first",
    );
    assert.equal(bg.captionCandidatesForFrame(tabId, 1).length, perTab - perFrame);
    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 2).map((candidate) => candidate.url),
      [caption(2, 0)],
    );
  });

  test("per-frame caption retention keeps the newest observations by timestamp", async () => {
    const shared = {};
    const bg = loadBackground(makeChrome({ session: chrome._session }));
    const tabId = 1763;
    const perFrame = bg.MAX_CAPTIONS_PER_FRAME;
    // Newest timestamps noted first, so insertion order ≠ chronological:
    // retention must keep the perFrame greatest observedAt values and
    // return them chronologically (the two oldest timestamps drop out).
    const captions = Array.from({ length: perFrame + 2 }, (_, index) => ({
      url: `https://subs.example.com/out-of-order-${index}.vtt`,
      observedAt: (perFrame + 1 - index) * 1_000,
    }));

    for (const caption of captions) {
      assert.equal(
        bg.noteCaption(tabId, 0, caption.url, "text/vtt", caption.observedAt, "en"),
        true,
      );
    }

    const expected = captions.slice(0, perFrame).reverse().map((caption) => caption.url);
    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 0).map((caption) => caption.url),
      expected,
      "the per-frame cap must retain the greatest observedAt values, in chronological order",
    );

    await bg._persistVideoFinds(tabId);
    const restartedChrome = makeChrome({ session: chrome._session });
    restartedChrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const restarted = loadBackground(restartedChrome);
    await restarted._restoreVideoFinds(tabId);
    assert.deepEqual(
      restarted.captionCandidatesForFrame(tabId, 0).map((caption) => caption.url),
      expected,
      "snapshot and restore must apply the same timestamp-based retention policy",
    );
  });

  test("language comes from the filename, falling back to Content-Language", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 404;
    await sniff(chrome, tabId, "https://cdn.example.com/captions.en.vtt", [
      header("content-language", "fr"),
    ], 0, 1000);
    await sniff(chrome, tabId, "https://cdn.example.com/captions.vtt", [
      header("content-language", "pt-BR, fr"),
    ], 0, 1001);
    await sniff(chrome, tabId, "https://cdn.example.com/movie.fr-FR.srt", [
      header("content-type", "application/x-subrip"),
    ], 0, 1002);
    await sniff(chrome, tabId, "https://cdn.example.com/subtitles.vtt", [], 0, 1003);

    assert.deepEqual(
      bg.captionCandidatesForFrame(tabId, 0).map((candidate) => candidate.language),
      ["en", "pt-BR", "fr-FR", ""],
    );
    assert.equal(
      bg.captionLanguageFor("https://cdn.example.com/The.Last.of.Us.en.srt"),
      "en",
    );
    assert.equal(
      bg.captionLanguageFor("https://cdn.example.com/The.Last.of.Us.srt"),
      "",
      "title words must not be mistaken for language tags",
    );
    assert.equal(
      bg.captionLanguageFor("https://cdn.example.com/movie.fr-FR.forced.vtt"),
      "fr-FR",
    );
    assert.equal(
      bg.captionLanguageFor("https://cdn.example.com/movie.EN.vtt"),
      "en",
      "all-uppercase language codes are normalized",
    );
    assert.equal(
      bg.captionLanguageFor("https://cdn.example.com/movie.en_us.vtt"),
      "en-US",
      "underscore-separated region tags are normalized",
    );
    assert.equal(
      bg.captionLanguageFor("https://cdn.example.com/captions_en_US.vtt"),
      "en-US",
      "underscore-separated filename tokens retain the language and region",
    );
  });

  test("caption candidates stay with their frame and nearest playback session", () => {
    const bg = loadBackground(makeChrome());
    const tabId = 406;
    const firstUrl = "https://cdn.example.com/first.mp4";
    const secondUrl = "https://cdn.example.com/second.mp4";
    bg.noteCaption(tabId, 0, "https://subs.example.com/en.vtt", "text/vtt", 1100, "en");
    bg.noteCaption(tabId, 0, "https://subs.example.com/ambiguous.vtt", "text/vtt", 3000, "en");
    bg.noteCaption(tabId, 1, "https://subs.example.com/other-frame.vtt", "text/vtt", 1100, "en");
    bg._videoFinds.get(tabId).frames.set(0, [
      { src: firstUrl, loadStartedAt: 1000, elementId: 1 },
      { src: secondUrl, loadStartedAt: 5000, elementId: 2 },
    ]);
    assert.deepEqual(
      bg.captionCandidatesForStream(tabId, 0, firstUrl).map((candidate) => candidate.url),
      ["https://subs.example.com/en.vtt"],
      "the closest player owns the caption; an equally close event is ambiguous",
    );
    assert.deepEqual(
      bg.captionCandidatesForStream(tabId, 0, secondUrl),
      [],
      "a caption is not copied to another player in the same frame",
    );
    assert.deepEqual(
      bg.captionCandidatesForStream(tabId, 1, "https://cdn.example.com/frame.mp4"),
      [],
      "caption observations are never shared across frames",
    );
  });

  test("caption candidates survive a worker restart with defensive validation", async () => {
    const shared = {};
    const chrome = makeChrome({ session: chrome._session });
    const bg = loadBackground(chrome);
    const tabId = 405;
    const url = "https://cdn.example.com/captions.de.vtt";
    await sniff(chrome, tabId, url, [header("content-type", "text/vtt")], 7, 1500);
    await bg._flushVideoFindsPersistence(tabId);

    // Corrupt one stored entry; the restored read must drop it, not throw.
    const key = "videoFinds:v2:" + tabId;
    const stored = shared.session.get(key);
    stored.captions[0][1].push({ url: 42, observedAt: "yesterday" });
    shared.session.set(key, stored);

    const restartedChrome = makeChrome({ session: chrome._session });
    restartedChrome.tabs.get = async (id) => ({ id, url: "http://192.168.1.20/watch" });
    const restarted = loadBackground(restartedChrome);
    await restarted._restoreVideoFinds(tabId);
    assert.deepEqual(restarted.captionCandidatesForFrame(tabId, 7), [{
      url, contentType: "text/vtt", observedAt: 1500, language: "de", frameSniffed: true,
    }]);
  });
});

describe("native track captions", () => {
  const pageUrl = "https://media.example.com/watch";

  function reportTracks(chrome, tabId, tracks, options = {}) {
    const frameId = options.frameId ?? 0;
    const senderUrl = options.senderUrl ?? pageUrl;
    return chrome._listeners["runtime.onMessage"](
      { type: "grab-videos-detected", videos: [], captions: tracks },
      {
        tab: { id: tabId, url: senderUrl },
        url: senderUrl,
        origin: new URL(senderUrl).origin,
        frameId,
      },
    );
  }

  test("a same-origin native track becomes a trusted caption candidate with its language", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 500;
    const originalNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      await reportTracks(chrome, tabId, [{
        url: "https://media.example.com/subs/en.vtt",
        srclang: "en",
        label: "English",
        kind: "subtitles",
      }]);
    } finally {
      Date.now = originalNow;
    }
    assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), [{
      url: "https://media.example.com/subs/en.vtt",
      contentType: "text/vtt",
      observedAt: 1_700_000_000_000,
      language: "en",
      frameSniffed: true,
    }]);
  });

  test("cross-origin tracks stay untrusted and keep the existing origin policy", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 501;
    await reportTracks(chrome, tabId, [
      { url: "https://cdn.example.net/subs/spanish.srt", label: "Spanish", kind: "captions" },
      { url: "https://cdn.example.net/subs/captions.de.vtt" },
    ]);
    const candidates = bg.captionCandidatesForFrame(tabId, 0);
    assert.deepEqual(candidates.map((candidate) => candidate.url), [
      "https://cdn.example.net/subs/spanish.srt",
      "https://cdn.example.net/subs/captions.de.vtt",
    ]);
    assert.deepEqual(candidates.map((candidate) => candidate.frameSniffed), [false, false],
      "only same-origin tracks earn sniffed trust; the handoff origin filter still decides");
    assert.deepEqual(candidates.map((candidate) => candidate.language), ["es", "de"],
      "the label then the URL filename supply the language");
    assert.equal(candidates[0].contentType, "application/x-subrip",
      "an explicit .srt name is honored");
    assert.equal(candidates[1].contentType, "text/vtt", "everything else defaults to VTT");

    // A plaintext-http page is never trusted even for a same-host track.
    const httpTab = 502;
    await reportTracks(chrome, httpTab, [{
      url: "http://media.example.com/subs/en.vtt", srclang: "en",
    }], { senderUrl: "http://media.example.com/watch" });
    assert.equal(bg.captionCandidatesForFrame(httpTab, 0)[0].frameSniffed, false);
  });

  test("duplicate track URLs collapse to one candidate", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 503;
    await reportTracks(chrome, tabId, [
      { url: "https://media.example.com/subs/en.vtt", srclang: "en" },
      { url: "https://media.example.com/subs/en.vtt", srclang: "fr" },
    ]);
    const candidates = bg.captionCandidatesForFrame(tabId, 0);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].language, "fr", "the newest observation wins like sniffed captions");
  });

  test("metadata kinds, non-http URLs and credentialed URLs are not noted", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const tabId = 504;
    await reportTracks(chrome, tabId, [
      { url: "https://media.example.com/chapters.vtt", kind: "metadata" },
      { url: "https://media.example.com/descriptions.vtt", kind: "descriptions" },
      { url: "javascript:alert(1)" },
      { url: "https://user:pass@media.example.com/secret.vtt" },
      { srclang: "en" },
    ]);
    assert.deepEqual(bg.captionCandidatesForFrame(tabId, 0), []);
  });

  test("track captions are dropped when video detection is off", async () => {
    const chrome = makeChrome({ syncSettings: { detectVideos: false } });
    const bg = loadBackground(chrome);
    await reportTracks(chrome, 505, [{
      url: "https://media.example.com/subs/en.vtt", srclang: "en",
    }]);
    assert.equal(bg._videoFinds.has(505), false);
  });
});


test("adaptive query observation parses each prior playlist once", () => {
  const bg = loadBackground(makeChrome());
  const base = "https://cdn.example.com/live/master.m3u8";
  const parameterNames = Array.from({ length: 150 }, (_, index) => "p" + index);
  const makeUrl = (value) =>
    base + "?" + parameterNames.map((name) => name + "=" + value).join("&");
  const now = Date.now();
  const previousUrls = Array.from({ length: 20 }, (_, index) => makeUrl(index));
  const times = new Map(previousUrls.map((url) => [bg.videoUrlIdentityKey(url), now]));
  const finds = {
    sniffedByFrame: new Map([[7, previousUrls]]),
    sniffTimesByFrame: new Map([[7, times]]),
    rotatingQueryParamsByFrame: new Map(),
  };

  const NativeURL = globalThis.URL;
  let constructions = 0;
  globalThis.URL = class extends NativeURL {
    constructor(...args) {
      super(...args);
      constructions += 1;
    }
  };
  try {
    bg.observeAdaptiveQueryVariants(finds, 7, makeUrl("latest"), now);
  } finally {
    globalThis.URL = NativeURL;
  }

  assert.ok(
    constructions <= 25,
    `20 prior playlists should require a bounded number of URL parses, got ${constructions}`,
  );
});

test("adaptive query detection does not merge semantic rendition selectors", () => {
  const bg = loadBackground(makeChrome());
  const selectors = ["res", "quality", "bitrate", "lang", "audio", "track", "variant"];
  const base = "https://cdn.example.com/live/master.m3u8";
  const now = Date.now();

  for (const name of selectors) {
    const urls = [];
    const times = new Map();
    const finds = {
      sniffedByFrame: new Map([[0, urls]]),
      sniffTimesByFrame: new Map([[0, times]]),
      rotatingQueryParamsByFrame: new Map(),
    };

    for (let value = 1; value <= 4; value += 1) {
      const url = `${base}?${name}=${value}`;
      bg.observeAdaptiveQueryVariants(finds, 0, url, now + value);
      urls.push(url);
      times.set(bg.videoUrlIdentityKey(url), now + value);
    }

    assert.equal(
      finds.rotatingQueryParamsByFrame.has(0),
      false,
      `${name} distinguishes renditions and must not be promoted as a rotating token`,
    );
    assert.equal(new Set(urls.map((url) => bg.videoUrlIdentityKey(url))).size, 4);
  }
});

test("manifest identity ignores query ordering and empty components", () => {
  const bg = loadBackground(makeChrome());
  assert.equal(
    bg.videoUrlIdentityKey("https://cdn.example.com/live/master.m3u8?b=2&a=1"),
    bg.videoUrlIdentityKey("https://cdn.example.com/live/master.m3u8?a=1&b=2"),
  );
  assert.equal(
    bg.videoUrlIdentityKey("https://cdn.example.com/live/master.m3u8?a=1&"),
    bg.videoUrlIdentityKey("https://cdn.example.com/live/master.m3u8?a=1"),
  );
});

test("retiring a frame removes its whole-media candidates and sizes", () => {
  const bg = loadBackground(makeChrome());
  const media = "https://cdn.example.com/video/full.mp4?token=old";
  const key = bg.videoUrlIdentityKey(media);
  const observedAt = Date.now();
  const finds = {
    sniffedByFrame: new Map(),
    mediaByFrame: new Map([[4, [media]]]),
    wholeMediaByFrame: new Map([[4, [media]]]),
    mediaSizesByFrame: new Map([[4, new Map([[key, 8 * 1024 * 1024]])]]),
    sniffSequencesByFrame: new Map([[4, new Map([[key, 1]])]]),
    sniffTimesByFrame: new Map([[4, new Map([[key, observedAt]])]]),
    sniffFirstSeenByFrame: new Map([[4, new Map([[key, observedAt]])]]),
    kindsByFrame: new Map([[4, new Map([[key, "media"]])]]),
    rotatingQueryParamsByFrame: new Map(),
  };

  bg.removeFrameSniffsAtOrBefore(finds, 4, 1);

  assert.equal(finds.mediaByFrame.has(4), false);
  assert.equal(finds.wholeMediaByFrame.has(4), false);
  assert.equal(finds.mediaSizesByFrame.has(4), false);
});

test("manifest-after checks rekey observations when adaptive markers expire", () => {
  const bg = loadBackground(makeChrome());
  const path = "https://cdn.example.com/live/master.m3u8";
  const manifest = path + "?playSessionId=new";
  const now = Date.now();
  const collapsedKey = path;
  const finds = {
    sniffedByFrame: new Map([[2, [manifest]]]),
    mediaByFrame: new Map(),
    wholeMediaByFrame: new Map(),
    kindsByFrame: new Map([[2, new Map([[collapsedKey, "hls"]])]]),
    sniffSequencesByFrame: new Map([[2, new Map([[collapsedKey, 2]])]]),
    sniffTimesByFrame: new Map([[2, new Map([[collapsedKey, now - 5_000]])]]),
    sniffFirstSeenByFrame: new Map([[2, new Map([[collapsedKey, now - 5_000]])]]),
    mediaSizesByFrame: new Map(),
    rotatingQueryParamsByFrame: new Map([[
      2,
      new Map([[path, new Map([["playSessionId", now - 1]])]]),
    ]]),
  };

  assert.equal(bg.hasManifestSniffedAfter(finds, 2, 1), true);
  const currentKey = bg.videoUrlIdentityKey(manifest, finds, 2);
  assert.equal(finds.sniffSequencesByFrame.get(2).get(currentKey), 2);
  assert.equal(finds.rotatingQueryParamsByFrame.has(2), false);
});

test("video lifecycle values are allowlisted", () => {
  const bg = loadBackground(makeChrome());
  assert.equal(bg.normalizeVideoLifecycle("pause"), "pause");
  assert.equal(bg.normalizeVideoLifecycle("ended"), "ended");
  assert.equal(bg.normalizeVideoLifecycle("reset"), "reset");
  for (const invalid of ["", "playing", "seeked", "unknown", null, undefined, 7]) {
    assert.equal(bg.normalizeVideoLifecycle(invalid), null);
  }
});


test("frame eviction preserves active players and chooses the least recent inactive frame", () => {
  const bg = loadBackground(makeChrome());
  const now = Date.now();
  const activeVideo = { src: "https://cdn.example.com/player.mp4", blob: false, loadStartedAt: now - 50 };
  const finds = {
    frames: new Map([[1, [activeVideo]]]),
    sniffTimesByFrame: new Map([
      [2, new Map([["recent", now - 100]])],
      [3, new Map([["stale", now - 5_000]])],
    ]),
  };

  assert.equal(bg.evictOldestFrame(finds, 9), true);
  assert.deepEqual(finds.frames.get(1), [activeVideo]);
  assert.equal(finds.sniffTimesByFrame.has(3), false);
  assert.equal(finds.sniffTimesByFrame.has(2), true);
});


test("frame eviction follows recency even when the oldest frame still has a player", () => {
  const bg = loadBackground(makeChrome());
  const now = Date.now();
  const activeVideo = {
    src: "https://cdn.example.com/player.mp4",
    blob: false,
    loadStartedAt: now - 5_000,
  };
  const finds = {
    frames: new Map([[1, [activeVideo]]]),
    sniffTimesByFrame: new Map([[2, new Map([["recent", now - 100]])]]),
  };

  assert.equal(bg.evictOldestFrame(finds, 9), true);
  assert.equal(finds.frames.has(1), false, "the older active frame is evicted by LRU");
  assert.equal(finds.sniffTimesByFrame.has(2), true, "the newer inactive frame is retained");
});

test("tracked-frame pruning retains recently updated players before stale high-id frames", () => {
  const bg = loadBackground(makeChrome());
  const now = Date.now();
  const activeVideo = { src: "https://cdn.example.com/player.mp4", blob: false, loadStartedAt: now - 50 };
  const frames = new Map([[0, []], [1, [activeVideo]]]);
  const timesByFrame = new Map();

  for (let frameId = 2; frameId <= bg.MAX_VIDEO_FRAMES; frameId += 1) {
    frames.set(frameId, []);
    timesByFrame.set(frameId, new Map([["observed", now - frameId * 1_000]]));
  }
  frames.set(200, []);
  timesByFrame.set(200, new Map([["observed", now - 100_000]]));
  const finds = { frames, sniffTimesByFrame: timesByFrame };

  bg.pruneTrackedFrames(finds);

  assert.equal(finds.frames.size, bg.MAX_VIDEO_FRAMES);
  assert.deepEqual(finds.frames.get(1), [activeVideo]);
  assert.equal(finds.frames.has(200), false);
});


test("video reports admit a new frame by evicting the least recently updated active frame", async () => {
  const chrome = makeChrome();
  const bg = loadBackground(chrome);
  const listener = chrome._listeners["runtime.onMessage"];
  const tabId = 733;
  const sender = (frameId) => ({
    tab: { id: tabId, url: "https://example.com/" },
    frameId,
  });

  for (let frameId = 0; frameId < bg.MAX_VIDEO_FRAMES; frameId += 1) {
    await listener(
      {
        type: "grab-videos-detected",
        videos: [{
          src: `https://cdn.example.com/frame-${frameId}.mp4`,
          blob: false,
        }],
      },
      sender(frameId),
    );
  }

  const newcomerFrame = bg.MAX_VIDEO_FRAMES;
  await listener(
    {
      type: "grab-videos-detected",
      videos: [{
        src: `https://cdn.example.com/frame-${newcomerFrame}.mp4`,
        blob: false,
      }],
    },
    sender(newcomerFrame),
  );

  const findings = bg._videoFinds.get(tabId);
  assert.equal(findings.frames.size, bg.MAX_VIDEO_FRAMES);
  assert.deepEqual(
    findings.frames.get(newcomerFrame).map((video) => video.src),
    [`https://cdn.example.com/frame-${newcomerFrame}.mp4`],
  );
  assert.equal(findings.frames.has(1), false, "the least-recently-updated frame is evicted");
  assert.equal(findings.frames.has(0), true, "the top frame remains protected");
  for (let frameId = 2; frameId < bg.MAX_VIDEO_FRAMES; frameId += 1) {
    assert.equal(findings.frames.has(frameId), true, `more recent frame ${frameId} remains tracked`);
  }
});


test("lifecycle-only reports use the least-recently-updated frame slot", async () => {
  const chrome = makeChrome();
  const bg = loadBackground(chrome);
  const listener = chrome._listeners["runtime.onMessage"];
  const tabId = 734;
  const sender = (frameId) => ({
    tab: { id: tabId, url: "https://example.com/" },
    frameId,
  });

  for (let frameId = 0; frameId < bg.MAX_VIDEO_FRAMES; frameId += 1) {
    await listener(
      {
        type: "grab-videos-detected",
        videos: [{
          src: `https://cdn.example.com/frame-${frameId}.mp4`,
          blob: false,
        }],
      },
      sender(frameId),
    );
  }

  const newcomerFrame = bg.MAX_VIDEO_FRAMES;
  await listener(
    {
      type: "grab-videos-detected",
      videos: [],
      replaceFrame: true,
      lifecycle: "pause",
      lifecycleSource: `blob:https://example.com/player-${newcomerFrame}`,
    },
    sender(newcomerFrame),
  );

  const findings = bg._videoFinds.get(tabId);
  assert.equal(findings.retiredFrames.has(newcomerFrame), true);
  assert.equal(findings.retiredFrames.size, 1);
  assert.equal(findings.frames.has(1), false, "the least-recently-updated frame is evicted");
  assert.equal(findings.frames.size, bg.MAX_VIDEO_FRAMES - 1);
  const trackedFrames = new Set();
  for (const key of bg.FRAME_MAP_KEYS) {
    for (const frameId of findings[key].keys()) trackedFrames.add(frameId);
  }
  assert.equal(trackedFrames.size, bg.MAX_VIDEO_FRAMES);
  assert.equal(trackedFrames.has(newcomerFrame), true);
});

test("caption-only reports use the shared least-recently-updated frame budget", async () => {
  const chrome = makeChrome();
  const bg = loadBackground(chrome);
  const listener = chrome._listeners["runtime.onMessage"];
  const tabId = 735;
  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  const sender = (frameId) => ({
    tab: { id: tabId, url: "https://example.com/" },
    frameId,
  });
  try {
    for (let frameId = 0; frameId < bg.MAX_VIDEO_FRAMES; frameId += 1) {
      now += 1_000;
      await listener(
        {
          type: "grab-videos-detected",
          videos: [{
            src: `https://cdn.example.com/frame-${frameId}.mp4`,
            blob: false,
          }],
        },
        sender(frameId),
      );
    }

    now += 1_000;
    const newcomerFrame = bg.MAX_VIDEO_FRAMES;
    assert.equal(
      bg.noteCaption(
        tabId,
        newcomerFrame,
        "https://subs.example.com/new-frame.vtt",
        "text/vtt",
        now,
        "en",
      ),
      true,
    );

    const findings = bg._videoFinds.get(tabId);
    const trackedFrames = new Set();
    for (const key of bg.FRAME_MAP_KEYS) {
      for (const frameId of findings[key].keys()) trackedFrames.add(frameId);
    }
    assert.equal(trackedFrames.size, bg.MAX_VIDEO_FRAMES);
    assert.equal(findings.captionsByFrame.has(newcomerFrame), true);
    assert.equal(findings.frames.has(1), false, "the least-recently-updated non-top frame is evicted");
    assert.equal(findings.frames.has(0), true, "the top frame remains protected");
  } finally {
    Date.now = originalNow;
  }
});

test("frame eviction clamps future persisted observation timestamps", () => {
  const bg = loadBackground(makeChrome());
  const originalNow = Date.now;
  const now = 1_700_000_000_000;
  let clock = now;
  Date.now = () => clock++;
  try {
    const findings = {
      captionsByFrame: new Map([
        [2, [{ observedAt: now + 90_000 }]],
      ]),
      sniffTimesByFrame: new Map([
        [1, new Map([["future", now + 365 * 24 * 60 * 60 * 1000]])],
      ]),
    };

    assert.equal(bg.evictOldestFrame(findings, 9), true);
    assert.equal(findings.sniffTimesByFrame.has(1), false);
    assert.equal(findings.captionsByFrame.has(2), true);
  } finally {
    Date.now = originalNow;
  }
});

test("video reports refresh frame recency independently of player load time", async () => {
  const chrome = makeChrome();
  const bg = loadBackground(chrome);
  const listener = chrome._listeners["runtime.onMessage"];
  const tabId = 736;
  const originalNow = Date.now;
  let now = 1_700_000_000_000;
  const oldPlayerLoadTime = 1_600_000_000_000;
  Date.now = () => now;
  const sender = (frameId) => ({
    tab: { id: tabId, url: "https://example.com/" },
    frameId,
  });

  try {
    for (let frameId = 0; frameId < bg.MAX_VIDEO_FRAMES; frameId += 1) {
      now += 1_000;
      await listener(
        {
          type: "grab-videos-detected",
          videos: [{
            src: `https://cdn.example.com/frame-${frameId}.mp4`,
            blob: false,
            loadStartedAt: oldPlayerLoadTime,
          }],
        },
        sender(frameId),
      );
    }

    // This report refreshes frame 1 even though its player still has the same,
    // much older load timestamp as every other retained player.
    now += 1_000;
    await listener(
      {
        type: "grab-videos-detected",
        videos: [{
          src: "https://cdn.example.com/frame-1.mp4",
          blob: false,
          loadStartedAt: oldPlayerLoadTime,
        }],
      },
      sender(1),
    );

    now += 1_000;
    const newcomerFrame = bg.MAX_VIDEO_FRAMES;
    await listener(
      {
        type: "grab-videos-detected",
        videos: [{
          src: `https://cdn.example.com/frame-${newcomerFrame}.mp4`,
          blob: false,
          loadStartedAt: oldPlayerLoadTime,
        }],
      },
      sender(newcomerFrame),
    );

    const findings = bg._videoFinds.get(tabId);
    assert.equal(findings.frames.has(1), true, "the refreshed frame is retained");
    assert.equal(findings.frames.has(2), false, "the least-recently-updated frame is evicted");
    assert.equal(findings.frames.has(0), true, "the top frame remains protected");
  } finally {
    Date.now = originalNow;
  }
});

describe("video item normalization bounds", () => {
  test("dedupes by source and bounds elementId/loadStartedAt", () => {
    const bg = loadBackground(makeChrome());
    const now = Date.now();
    const deduped = bg.normalizeVideoReport([
      { src: "https://cdn.example.com/a.mp4", blob: false },
      { src: "https://cdn.example.com/a.mp4", blob: false },
    ]);
    assert.equal(deduped.length, 1, "duplicate sources collapse to one item");

    const capped = bg.normalizeVideoReport([
      {
        src: "https://cdn.example.com/b.mp4",
        blob: false,
        elementId: 1_000_000_001,
        loadStartedAt: now + 120_000,
      },
      {
        src: "https://cdn.example.com/c.mp4",
        blob: false,
        elementId: 1_000_000_000,
        loadStartedAt: now + 30_000,
      },
    ]);
    assert.equal(capped[0].elementId, undefined, "elementId above the cap is dropped");
    assert.equal(capped[0].loadStartedAt, undefined, "loadStartedAt beyond +60s is dropped");
    assert.equal(capped[1].elementId, 1_000_000_000, "elementId at the cap is kept");
    assert.equal(capped[1].loadStartedAt, now + 30_000, "loadStartedAt within +60s is kept");
  });

  test("rejects source-less synthetic media diagnostic flags", () => {
    const bg = loadBackground(makeChrome());
    const videos = bg.normalizeVideoReport([
      { src: null, blob: false, webCodecsCanvas: true, elementId: 42 },
      { src: null, blob: false, mediaSource: true, elementId: 43 },
      { src: null, blob: false, mediaStream: true, elementId: 44 },
    ]);
    assert.deepEqual(videos, []);
  });

  test("strict child-key validation requires canonical path-only keys", () => {
    const bg = loadBackground(makeChrome());
    assert.equal(bg.hlsChildKeysAreValid(["https://cdn.example.com/a.m3u8"], true), true);
    assert.equal(
      bg.hlsChildKeysAreValid(["https://cdn.example.com/a.m3u8?t=1"], true),
      false,
      "strict mode rejects query-bearing keys",
    );
    assert.equal(
      bg.hlsChildKeysAreValid(["https://cdn.example.com/a.m3u8?t=1"], false),
      true,
      "loose mode only bounds shape",
    );
    assert.equal(
      bg.hlsChildKeysAreValid(
        Array.from({ length: 300 }, () => "https://cdn.example.com/a.m3u8"),
        false,
      ),
      false,
      "the children cap applies in both modes",
    );
  });
});

describe("warned badge survives navigation", () => {
  const tick = () => new Promise((r) => setTimeout(r, 30));

  test("navigation does not erase a warned tab's warning badge", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 21;
    await L["tabs.onActivated"]({ tabId });
    await tick();
    bg._warnedTabs.add(tabId);
    chrome._calls.length = 0;

    await L["tabs.onUpdated"](tabId, { status: "loading" });
    await tick();

    assert.deepEqual(
      chrome._calls.filter(([name, arg]) => name === "action.setBadgeText" && arg.tabId === tabId),
      [],
      "a warned tab keeps its \"!\" badge across navigation",
    );
    assert.equal(bg._warnedTabs.has(tabId), true, "the warning itself is still pending");
  });

  test("navigation still clears an unwarned tab's badge", async () => {
    const chrome = makeChrome();
    loadBackground(chrome);
    const L = chrome._listeners;
    const tabId = 22;
    await L["tabs.onActivated"]({ tabId });
    await tick();
    chrome._calls.length = 0;

    await L["tabs.onUpdated"](tabId, { status: "loading", url: "https://example.com/next" });
    await tick();

    assert.ok(
      chrome._calls.some(
        ([name, arg]) => name === "action.setBadgeText" && arg.tabId === tabId && arg.text === "",
      ),
      "an unwarned tab's stale badge is still cleared on navigation",
    );
  });
});
describe("video content-script teardown ordering", () => {
  /// Scripting mock that records every unregister and the registered set
  /// after it, and can fail selected unregistrations.
  function withScriptingOrder(chrome) {
    const state = {
      registered: [],
      unregisterOrder: [],
      snapshotsAfterUnregister: [],
      failUnregisterIds: new Set(),
    };
    chrome.scripting = {
      getRegisteredContentScripts: async ({ ids }) =>
        state.registered.filter((script) => ids.includes(script.id)),
      registerContentScripts: async (scripts) => {
        for (const script of scripts) state.registered.push(script);
      },
      unregisterContentScripts: async ({ ids }) => {
        for (const id of ids) {
          if (state.failUnregisterIds.has(id)) {
            throw new Error("Injected unregister failure: " + id);
          }
        }
        state.unregisterOrder.push(...ids);
        state.registered = state.registered.filter((script) => !ids.includes(script.id));
        state.snapshotsAfterUnregister.push(state.registered.map((script) => script.id));
      },
    };
    return state;
  }

  test("disabling unregisters the sniffer bridge before its MAIN-world suppressor", async () => {
    const chrome = makeChrome();
    const state = withScriptingOrder(chrome);
    const bg = loadBackground(chrome);

    await bg.syncVideoScript();
    assert.deepEqual(
      state.registered.map((script) => script.id),
      ["grab-video-page-sniffer", "grab-video-sniffer-bridge", bg.VIDEO_SCRIPT_ID],
      "registration keeps the MAIN-world suppressor first and the bridge last",
    );

    chrome.permissions.contains = async () => false;
    const settled = await bg.syncVideoScript();
    assert.equal(settled, true);
    assert.deepEqual(
      state.unregisterOrder,
      [bg.VIDEO_SCRIPT_ID, "grab-video-sniffer-bridge", "grab-video-page-sniffer"],
      "teardown is the reverse of registration",
    );
    assert.equal(state.registered.length, 0);
    for (const snapshot of state.snapshotsAfterUnregister) {
      assert.ok(
        !snapshot.includes("grab-video-sniffer-bridge") ||
          snapshot.includes("grab-video-page-sniffer"),
        "the bridge never outlives its MAIN-world suppressor",
      );
    }
  });

  test("a failed bridge unregistration keeps the MAIN-world suppressor registered", async () => {
    const chrome = makeChrome();
    const state = withScriptingOrder(chrome);
    chrome.tabs.query = (_query, callback) => callback([{ id: 7 }]);
    const bg = loadBackground(chrome);
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 3);

    state.failUnregisterIds.add("grab-video-sniffer-bridge");
    chrome.permissions.contains = async () => false;
    const originalWarn = console.warn;
    console.warn = () => {};
    let settled;
    try {
      settled = await bg.syncVideoScript();
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(settled, false, "the caller keeps scripting permission for a retry");
    assert.deepEqual(
      state.registered.map((script) => script.id),
      ["grab-video-page-sniffer", "grab-video-sniffer-bridge"],
      "the bridge could not be removed, so its suppressor stays installed",
    );
    assert.ok(
      chrome._calls.some(
        ([name, , msg]) => name === "tabs.sendMessage" && msg?.type === "grab-disable-video-sniffer",
      ),
      "open tabs are still told to disable",
    );

    state.failUnregisterIds.clear();
    await bg.syncVideoScript();
    assert.equal(state.registered.length, 0, "the retry removes the bridge and then the suppressor");
    assert.deepEqual(state.unregisterOrder.slice(-2), [
      "grab-video-sniffer-bridge",
      "grab-video-page-sniffer",
    ]);
  });
});
describe("track-list reply bounds", () => {
  const { installClosedShadowVideoBridge } = require("../video-sniffer-bridge.js");
  const replyHeader = (name, value) => ({ name, value });
  const sniffResponse = (
    chrome, tabId, url, headers = [], frameId = 0, timeStamp = 1000,
  ) => chrome._listeners["webRequest.onResponseStarted"]({
    tabId, frameId, url, timeStamp, statusCode: 200, responseHeaders: headers,
  });

  test("track-list JSON only accepts http(s) caption URLs with a host", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("subs/token.json")) {
        return {
          ok: true,
          text: async () => JSON.stringify([
            { file: "javascript:alert(1).vtt", label: "Script" },
            { file: "data:text/vtt;base64,AAAA", type: "text/vtt", label: "Data" },
            { file: "ftp://cdn.example.net/captions.ftp.vtt", label: "FTP" },
            { file: "https://cdn.example.net/captions.en.vtt", label: "English" },
            { file: "http://cdn.example.net/captions.de.vtt", label: "German" },
            { file: "captions.fr.vtt", label: "French" },
          ]),
        };
      }
      return { ok: true, text: async () => "" };
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 441;
      await sniffResponse(chrome, tabId, "https://cdn.example.com/master.m3u8", [
        replyHeader("content-type", "application/vnd.apple.mpegurl"),
      ], 0, 1000);
      await sniffResponse(chrome, tabId, "https://cdn.example.net/subs/token.json", [
        replyHeader("content-type", "application/json"),
      ], 0, 2000);
      assert.deepEqual(
        bg.captionCandidatesForFrame(tabId, 0).map((candidate) => candidate.url),
        [
          "https://cdn.example.net/captions.en.vtt",
          "http://cdn.example.net/captions.de.vtt",
          "https://cdn.example.net/subs/captions.fr.vtt",
        ],
        "only http(s) URLs with a host become caption candidates",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // Minimal two-world page for the isolated bridge: window messaging with a
  // transfer list, and a paired MessageChannel whose ports deliver synchronously.
  function makeBridgePage() {
    const posted = [];
    const attributes = new Map([["data-grab-closed-shadow-ready", "1"]]);
    class FakePort {
      constructor() {
        this.listeners = new Map();
        this.peer = null;
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      start() {}
      postMessage(data) {
        for (const listener of this.peer?.listeners.get("message") || []) {
          listener({ data });
        }
      }
      close() {}
    }
    class FakeChannel {
      constructor() {
        this.port1 = new FakePort();
        this.port2 = new FakePort();
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
      }
    }
    const page = {
      crypto: {
        getRandomValues(bytes) {
          bytes.fill(0xab);
          return bytes;
        },
      },
      MessageChannel: FakeChannel,
      document: {
        documentElement: { getAttribute: (name) => attributes.get(name) ?? null },
      },
      postMessage(data, _targetOrigin, transfer = []) {
        posted.push({ data, transfer });
      },
      setTimeout,
      clearTimeout,
    };
    return { page, posted };
  }

  function installBridge(runtime) {
    const { page, posted } = makeBridgePage();
    const bridge = installClosedShadowVideoBridge(page, runtime);
    assert.ok(bridge, "the isolated bridge installs");
    assert.equal(posted.length, 1, "the bridge opens one channel");
    return { bridge, mainPort: posted[0].transfer[0] };
  }

  function bridgeRuntime(forwarded) {
    return {
      runtime: {
        sendMessage(message) { forwarded.push(message); },
        onMessage: { addListener() {} },
      },
    };
  }

  test("the bridge does not forward an oversized track-list reply", () => {
    const forwarded = [];
    const { bridge, mainPort } = installBridge(bridgeRuntime(forwarded));
    try {
      mainPort.postMessage({
        type: "track-list-result",
        requestId: "a".repeat(32),
        text: "a".repeat(256 * 1024 + 1),
      });
      assert.deepEqual(forwarded, [], "one code unit over the 256 KiB budget is dropped");
      mainPort.postMessage({
        type: "track-list-result",
        requestId: "b".repeat(32),
        text: "a".repeat(256 * 1024),
      });
    } finally {
      bridge.dispose();
    }
    assert.equal(forwarded.length, 1, "the reply exactly at the 256 KiB budget crosses");
    assert.equal(forwarded[0].requestId, "b".repeat(32));
    assert.equal(forwarded[0].text.length, 256 * 1024);
  });

  test("the bridge does not forward a track-list reply with a malformed request id", () => {
    const forwarded = [];
    const { bridge, mainPort } = installBridge(bridgeRuntime(forwarded));
    try {
      for (const requestId of [
        undefined, null, 42, "", "a".repeat(31), "a".repeat(33), "g".repeat(32),
      ]) {
        mainPort.postMessage({ type: "track-list-result", requestId, text: "[]" });
      }
      mainPort.postMessage({
        type: "track-list-result", requestId: "c".repeat(32), text: "[]",
      });
    } finally {
      bridge.dispose();
    }
    assert.deepEqual(
      forwarded,
      [{ type: "grab-track-list-result", requestId: "c".repeat(32), text: "[]" }],
      "only a 32-hex request id crosses",
    );
  });

  test("the worker rejects an oversized track-list reply before encoding it", async () => {
    const OriginalTextEncoder = globalThis.TextEncoder;
    const encoded = [];
    globalThis.TextEncoder = class extends OriginalTextEncoder {
      encode(input) {
        encoded.push(String(input));
        return super.encode(input);
      }
    };
    try {
      const chrome = makeChrome();
      const bg = loadBackground(chrome);
      const tabId = 442;
      const oversized = "a".repeat(256 * 1024 + 1);
      const validText = JSON.stringify([{
        file: "https://cdn.example.net/captions.es.vtt",
        label: "Español",
      }]);
      chrome.tabs.sendMessage = async (id, msg) => {
        chrome._calls.push(["tabs.sendMessage", id, msg]);
        if (msg?.type !== "grab-fetch-track-list") return;
        const text = String(msg.url).includes("too-big") ? oversized : validText;
        queueMicrotask(() => {
          chrome._listeners["runtime.onMessage"](
            { type: "grab-track-list-result", requestId: msg.requestId, text },
            { id: chrome.runtime.id, tab: { id: tabId }, frameId: msg.frameId },
          );
        });
      };
      await sniffResponse(chrome, tabId, "https://cdn.example.com/master.m3u8", [
        replyHeader("content-type", "application/vnd.apple.mpegurl"),
      ], 0, 500);
      await sniffResponse(chrome, tabId, "https://cdn.example.net/subs/token.json", [
        replyHeader("content-type", "application/json"),
      ], 0, 1000);
      await sniffResponse(chrome, tabId, "https://cdn.example.net/subs/too-big.json", [
        replyHeader("content-type", "application/json"),
      ], 0, 2000);
      assert.deepEqual(
        bg.captionCandidatesForFrame(tabId, 0).map((candidate) => candidate.url),
        ["https://cdn.example.net/captions.es.vtt"],
        "the valid reply is recorded and the oversized one is not",
      );
      assert.equal(
        encoded.includes(oversized),
        false,
        "the oversized body is rejected by length before TextEncoder runs",
      );
    } finally {
      globalThis.TextEncoder = OriginalTextEncoder;
    }
  });
});

describe("detected-video handoff referer", () => {
  const PAGE = "https://site.example/watch";
  const PLAYER = "https://player.example";
  const TAB_ID = 3;
  const FRAME_ID = 5;
  const MANIFEST = "https://cdn.example.com/player/master.m3u8";
  const SECRET = "3c".repeat(32);

  /// Record every handoff body. Paired Grab answers /hello, so the signed
  /// request path (and caption forwarding) runs as in production.
  function installFetch(handoffs) {
    globalThis.fetch = async (value, opts = {}) => {
      const url = new URL(String(value));
      if ((opts.method || "GET") === "GET" && url.pathname === "/hello") {
        return {
          ok: true,
          status: 200,
          json: async () => createStatelessVideoHello(
            SECRET,
            opts.headers?.["X-Grab-Client-Nonce"],
          ),
        };
      }
      if (url.pathname === "/inspect-hls") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ is_master: false, child_keys: [], max_variant_height: null }),
        };
      }
      if (opts.method === "POST" && opts.body) {
        handoffs.push(JSON.parse(opts.body));
        return { ok: true, status: 200, headers: { get: () => null } };
      }
      return { ok: true, status: 200, text: async () => "#EXTM3U\n" };
    };
  }

  /// One playing video in `frameId`, with the manifest sniffed from
  /// `requester`'s frame (null: the browser reported no requester origin).
  async function detect(chrome, { frameId, requester, startedAt }) {
    const created = new Map();
    const original = chrome.contextMenus.create;
    chrome.contextMenus.create = (props) => {
      created.set(props.id, props);
      return original(props);
    };
    const L = chrome._listeners;
    await L["tabs.onActivated"]({ tabId: TAB_ID });
    L["runtime.onMessage"](
      {
        type: "grab-videos-detected",
        videos: [{ src: MANIFEST, blob: false, elementId: 1, loadStartedAt: startedAt }],
      },
      { tab: { id: TAB_ID, url: PAGE }, frameId },
    );
    await L["webRequest.onResponseStarted"]({
      tabId: TAB_ID,
      frameId,
      url: MANIFEST,
      timeStamp: startedAt - 50,
      ...(requester ? { initiator: requester } : {}),
      responseHeaders: [
        { name: "content-type", value: "application/vnd.apple.mpegurl" },
      ],
    });
    for (let i = 0; i < 100 && !created.has("grabVideo:0"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const rows = [...created.values()].filter(
      (item) => item.parentId === "grabVideos" && item.type !== "separator",
    );
    assert.equal(rows.length, 1, "the detected stream is one menu row");
    return { L, rows };
  }

  function build() {
    const chrome = makeChrome({ localSettings: { pairingCode: SECRET } });
    const handoffs = [];
    const bg = loadBackground(chrome);
    installFetch(handoffs);
    return { chrome, bg, handoffs };
  }

  async function click({ L, rows, handoffs }) {
    await L["menus.onClicked"]({ menuItemId: rows[0].id }, { id: TAB_ID, url: PAGE });
    assert.equal(handoffs.length, 1, "one HTTP handoff was posted");
    return handoffs[0];
  }

  test("an embedded player's stream is handed off with the player origin as referer", async () => {
    const context = build();
    const { L, rows } = await detect(context.chrome, {
      frameId: FRAME_ID,
      requester: PLAYER,
      startedAt: Date.now(),
    });
    const handoff = await click({ ...context, L, rows });
    assert.equal(handoff.url, MANIFEST);
    assert.equal(
      handoff.referer,
      "https://player.example/",
      "the frame that requested the stream is the referer, not the top page",
    );
  });

  test("a top-frame stream keeps the tab URL as referer when the requester is unknown", async () => {
    const context = build();
    const { L, rows } = await detect(context.chrome, {
      frameId: 0,
      requester: null,
      startedAt: Date.now(),
    });
    const handoff = await click({ ...context, L, rows });
    assert.equal(handoff.referer, "https://site.example/");
  });

  test("an iframe stream anchors caption trust to the player origin", async () => {
    const context = build();
    const startedAt = Date.now();
    const { L, rows } = await detect(context.chrome, {
      frameId: FRAME_ID,
      requester: PLAYER,
      startedAt,
    });
    const playerCaption = "https://player.example/subs/en.vtt";
    const topCaption = "https://site.example/subs/en.vtt";
    // Track-list config captions: untrusted provenance, so the handoff's
    // source-origin filter is what decides.
    context.bg.noteCaption(TAB_ID, FRAME_ID, playerCaption, "text/vtt", startedAt + 100, "en");
    context.bg.noteCaption(TAB_ID, FRAME_ID, topCaption, "text/vtt", startedAt + 200, "fr");
    const handoff = await click({ ...context, L, rows });
    assert.deepEqual(
      (handoff.captions || []).map((caption) => caption.url),
      [playerCaption],
      "captions follow the player origin; top-page captions no longer ride an iframe stream",
    );
    assert.equal(handoff.referer, "https://player.example/");
  });
});


describe("additional direct video formats", () => {
  let bg;
  beforeEach(() => {
    bg = loadBackground(makeChrome());
  });

  test("classifies FLV, F4V, AVI, WMV, ASF, MPG, MPEG and 3GP files as media", () => {
    for (const extension of ["flv", "f4v", "avi", "wmv", "asf", "mpg", "mpeg", "3gp"]) {
      assert.equal(bg.classifyStream(`https://cdn.example.com/video.${extension}`, ""), "media", extension);
    }
  });

  test("requires a complete object before classifying opaque video/x-flv", () => {
    const url = "https://cdn.example.com/api/video?id=1";
    const headers = [
      { name: "content-type", value: "video/x-flv" },
      { name: "content-length", value: String(2 * 1024 * 1024) },
    ];
    assert.equal(bg.classifyStream(url, "video/x-flv"), null);
    assert.equal(bg.classifyStream(url, "video/x-flv", {
      url, statusCode: 200, responseHeaders: headers,
    }), "media");
    assert.equal(bg.classifyStream(url, "video/x-flv", {
      url, statusCode: 206,
      responseHeaders: [...headers, { name: "content-range", value: "bytes 0-1048575/2097152" }],
    }), null);
    const segmentUrl = "https://cdn.example.com/segments/000001";
    assert.equal(bg.classifyStream(segmentUrl, "video/x-flv", {
      url: segmentUrl, statusCode: 200, responseHeaders: headers,
    }), null);
    const rangeUrl = "https://cdn.example.com/api/video?range=0-1048575";
    assert.equal(bg.classifyStream(rangeUrl, "video/x-flv", {
      url: rangeUrl, statusCode: 200, responseHeaders: headers,
    }), null);
  });
});


describe("tab-less manifest attribution", () => {
  const MANIFEST_URL = "https://cdn.example.net/live/room/llhls.m3u8?token=abc";
  const playlistHeaders = [
    { name: "content-type", value: "application/vnd.apple.mpegurl" },
    { name: "content-length", value: "3998" },
  ];
  const sniff = (L, overrides) => L["webRequest.onResponseStarted"]({
    tabId: -1,
    frameId: -1,
    url: MANIFEST_URL,
    initiator: "https://live.example.com",
    statusCode: 200,
    timeStamp: 2000,
    responseHeaders: playlistHeaders,
    ...overrides,
  });
  const sniffedNames = (bg, tabId) => {
    const finds = bg._videoFinds.get(tabId);
    if (!finds || !finds.sniffedByFrame) return [];
    return [...finds.sniffedByFrame.values()]
      .flat()
      .map((url) => url.split("/").pop().split("?")[0]);
  };

  test("a manifest without a tab id lands on the tab its initiator belongs to", async () => {
    const chrome = makeChrome();
    chrome.tabs.query = (query, cb) => cb([
      { id: 5, url: "https://live.example.com/room/", active: true },
      { id: 6, url: "https://example.com/", active: false },
    ]);
    const bg = loadBackground(chrome);
    await sniff(chrome._listeners, {});

    assert.deepEqual(sniffedNames(bg, 5), ["llhls.m3u8"]);
    assert.equal(bg._videoFinds.get(6), undefined, "an unrelated tab stays untouched");
  });

  test("a tab-less manifest with no matching open tab is dropped", async () => {
    const chrome = makeChrome();
    chrome.tabs.query = (query, cb) => cb([
      { id: 6, url: "https://example.com/", active: true },
    ]);
    const bg = loadBackground(chrome);
    await sniff(chrome._listeners, {});

    assert.equal(bg._videoFinds.get(6), undefined);
    assert.deepEqual(sniffedNames(bg, 6), []);
  });

  test("two tabs on the initiator origin resolve to the active one", async () => {
    const chrome = makeChrome();
    chrome.tabs.query = (query, cb) => cb([
      { id: 5, url: "https://live.example.com/room/", active: false },
      { id: 7, url: "https://live.example.com/other/", active: true },
    ]);
    const bg = loadBackground(chrome);
    await sniff(chrome._listeners, {});

    assert.deepEqual(sniffedNames(bg, 7), ["llhls.m3u8"]);
    assert.equal(bg._videoFinds.get(5), undefined);
  });

  test("an ambiguous match with no active tab is dropped rather than guessed", async () => {
    const chrome = makeChrome();
    chrome.tabs.query = (query, cb) => cb([
      { id: 5, url: "https://live.example.com/one/", active: false },
      { id: 7, url: "https://live.example.com/two/", active: false },
    ]);
    const bg = loadBackground(chrome);
    await sniff(chrome._listeners, {});

    assert.equal(bg._videoFinds.get(5), undefined);
    assert.equal(bg._videoFinds.get(7), undefined);
  });

  test("a tab-less response with no initiator keeps the old discard", async () => {
    const chrome = makeChrome();
    chrome.tabs.query = (query, cb) => cb([
      { id: 5, url: "https://live.example.com/room/", active: true },
    ]);
    const bg = loadBackground(chrome);
    await sniff(chrome._listeners, { initiator: undefined });

    assert.equal(bg._videoFinds.get(5), undefined);
  });

  test("only manifests are attributed: a tab-less media response is still dropped", async () => {
    const chrome = makeChrome();
    chrome.tabs.query = (query, cb) => cb([
      { id: 5, url: "https://live.example.com/room/", active: true },
    ]);
    const bg = loadBackground(chrome);
    await sniff(chrome._listeners, {
      url: "https://cdn.example.net/live/room/video.mp4",
      responseHeaders: [
        { name: "content-type", value: "video/mp4" },
        { name: "content-length", value: "9000000" },
      ],
    });

    assert.equal(bg._videoFinds.get(5), undefined);
  });

  test("a tab id Chrome did provide is used as before, without a tab lookup", async () => {
    const chrome = makeChrome();
    let queries = 0;
    chrome.tabs.query = (query, cb) => {
      if (query && Object.keys(query).length === 0) queries += 1;
      cb([]);
    };
    const bg = loadBackground(chrome);
    await sniff(chrome._listeners, { tabId: 42, frameId: 0 });

    assert.deepEqual(sniffedNames(bg, 42), ["llhls.m3u8"]);
    assert.equal(queries, 0, "the fast path never enumerates every tab");
  });
});


describe("playlist body size floor", () => {
  const tinyHeaders = [
    { name: "content-type", value: "application/vnd.apple.mpegurl" },
    { name: "content-length", value: "14" },
  ];

  test("a manifest whose declared body cannot hold #EXTM3U is ignored", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const url = "https://hls.example.net/status.m3u8";
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId: 9,
      frameId: 0,
      url,
      statusCode: 200,
      timeStamp: 3000,
      responseHeaders: tinyHeaders,
    });

    assert.equal(bg._videoFinds.get(9), undefined);
    assert.equal(
      bg.classifyStream(url, "application/vnd.apple.mpegurl", {
        url, statusCode: 200, responseHeaders: tinyHeaders,
      }),
      null,
    );
  });

  test("the same MIME type with a real playlist body is still a manifest", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const url = "https://hls.example.net/live/master.m3u8";
    assert.equal(
      bg.classifyStream(url, "application/vnd.apple.mpegurl", {
        url,
        statusCode: 200,
        responseHeaders: [
          { name: "content-type", value: "application/vnd.apple.mpegurl" },
          { name: "content-length", value: "1505" },
        ],
      }),
      "manifest",
    );
    await chrome._listeners["webRequest.onResponseStarted"]({
      tabId: 10,
      frameId: 0,
      url,
      statusCode: 200,
      timeStamp: 3100,
      responseHeaders: [
        { name: "content-type", value: "application/vnd.apple.mpegurl" },
        { name: "content-length", value: "1505" },
      ],
    });
    assert.ok(bg._videoFinds.get(10), "the real playlist is still recorded");
  });

  test("a manifest response with no content-length stays a manifest", async () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    assert.equal(
      bg.classifyStream("https://cdn.example.com/live/index.m3u8", "application/vnd.apple.mpegurl", {
        url: "https://cdn.example.com/live/index.m3u8",
        statusCode: 200,
        responseHeaders: [{ name: "content-type", value: "application/vnd.apple.mpegurl" }],
      }),
      "manifest",
    );
  });

  test("an extensionless or DASH manifest obeys the same floor", () => {
    const chrome = makeChrome();
    const bg = loadBackground(chrome);
    const mpd = "https://cdn.example.com/live/manifest.mpd";
    assert.equal(
      bg.classifyStream(mpd, "application/dash+xml", {
        url: mpd, statusCode: 200,
        responseHeaders: [
          { name: "content-type", value: "application/dash+xml" },
          { name: "content-length", value: "0" },
        ],
      }),
      null,
    );
  });
});
