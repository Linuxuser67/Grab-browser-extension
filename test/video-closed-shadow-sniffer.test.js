const assert = require("node:assert/strict");
const { test, describe, afterEach } = require("node:test");
const {
  installClosedShadowVideoSniffer,
} = require("../video-page-sniffer.js");
const {
  installClosedShadowVideoBridge,
} = require("../video-sniffer-bridge.js");
const {
  normalizeClosedShadowVideoReport,
  mergeClosedShadowVideoSnapshot,
  emptyVideoSnapshotRetirement,
  normalizeClosedShadowVideoLifecycle,
} = require("../content.js");

const CHANNEL = "grab-video-response-sniffer-v1";
const activeReportBridges = [];

afterEach(() => {
  for (const bridge of activeReportBridges) bridge.dispose();
  activeReportBridges.length = 0;
});

function connectClosedShadowReportBridge(page, reports) {
  const bridge = installClosedShadowVideoBridge(page, {
    runtime: {
      sendMessage() {},
      onMessage: { addListener() {} },
    },
  });
  assert.ok(bridge, "the isolated report bridge installs");
  activeReportBridges.push(bridge);
  bridge.subscribe((message) => reports.push(message));
  return bridge;
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.target = null;
    this.pendingRecords = [];
  }
  observe(target) {
    this.target = target;
    target.observers ||= [];
    target.observers.push(this);
  }
  disconnect() {
    if (this.target && this.target.observers) {
      this.target.observers = this.target.observers.filter((observer) => observer !== this);
    }
    this.target = null;
  }
  takeRecords() {
    const records = this.pendingRecords;
    this.pendingRecords = [];
    return records;
  }
  queue(mutations) {
    if (this.target) this.pendingRecords.push(...mutations);
  }
  trigger(mutations) {
    if (this.target) this.callback(mutations);
  }
}

class FakeMessagePort {
  constructor() {
    this.listeners = new Map();
    this.peer = null;
    this.closed = false;
  }
  addEventListener(type, listener) {
    const entries = this.listeners.get(type) || [];
    entries.push(listener);
    this.listeners.set(type, entries);
  }
  postMessage(data) {
    if (this.closed || !this.peer || this.peer.closed) return;
    for (const listener of this.peer.listeners.get("message") || []) {
      listener({ data });
    }
  }
  start() {}
  close() { this.closed = true; }
}

class FakeMessageChannel {
  constructor() {
    this.port1 = new FakeMessagePort();
    this.port2 = new FakeMessagePort();
    this.port1.peer = this.port2;
    this.port2.peer = this.port1;
  }
}

class FakeShadowRoot {
  constructor(host, mode) {
    this.host = host;
    this._mode = mode;
    this.videos = [];
    this.listeners = new Map();
    this.observers = [];
  }
  get mode() { return this._mode; }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }
  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(type, listeners.filter((entry) => entry !== listener));
  }
  querySelectorAll(selector) {
    if (selector === "video") this.videoQueryCalls = (this.videoQueryCalls || 0) + 1;
    return selector === "video" ? this.videos : [];
  }
  dispatch(type, target) {
    for (const listener of this.listeners.get(type) || []) listener({ type, target });
  }
}

function createFakeElementClass() {
  return class FakeElement {
    constructor() {
      this.isConnected = true;
      this.shadowRoot = null;
    }
    attachShadow(options) {
      const mode = options && options.mode;
      const root = new FakeShadowRoot(this, mode);
      if (mode === "open") this.shadowRoot = root;
      return root;
    }
  };
}

function createFakeDocument() {
  const attributes = new Map();
  return {
    observers: [],
    attributes,
    documentElement: {
      setAttribute(name, value) { attributes.set(name, String(value)); },
      getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
      removeAttribute(name) { attributes.delete(name); },
    },
  };
}

function createPage() {
  const listeners = new Map();
  const document = createFakeDocument();
  const dispatchMessage = (data, ports, isTrusted) => {
    let stopped = false;
    const event = {
      source: page,
      data,
      ports,
      isTrusted,
      stopImmediatePropagation() { stopped = true; },
    };
    const entries = [...(listeners.get("message") || [])]
      .sort((left, right) => Number(right.capture) - Number(left.capture));
    for (const entry of entries) {
      if (stopped) break;
      entry.listener(event);
    }
  };
  const page = {
    location: { href: "https://player.example/watch" },
    Element: createFakeElementClass(),
    ShadowRoot: FakeShadowRoot,
    MutationObserver: FakeMutationObserver,
    MessageChannel: FakeMessageChannel,
    MessagePort: FakeMessagePort,
    crypto: {
      getRandomValues(bytes) {
        bytes.forEach((_value, index) => { bytes[index] = index + 1; });
        return bytes;
      },
    },
    document,
    addEventListener(type, listener, options = false) {
      const current = listeners.get(type) || [];
      current.push({ listener, capture: options === true || Boolean(options && options.capture) });
      listeners.set(type, current);
    },
    removeEventListener(type, listener) {
      listeners.set(type, (listeners.get(type) || []).filter((entry) => entry.listener !== listener));
    },
    postMessage(data, _targetOrigin, transfer = []) {
      dispatchMessage(data, Array.isArray(transfer) ? transfer : [], true);
    },
    dispatchSyntheticMessage(data, ports = []) {
      dispatchMessage(data, ports, false);
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  };
  return page;
}

// Models two content-script worlds: separate JS globals, one shared DOM and
// one shared window event target. Expando properties must not cross worlds.
function createWorldPair() {
  const document = createFakeDocument();
  const listeners = new Map();
  const Element = createFakeElementClass();
  let currentWorld = null;

  const dispatchMessage = (data, ports, isTrusted) => {
    let stopped = false;
    const event = {
      data,
      ports,
      isTrusted,
      // Each world sees its own window proxy as the event source.
      get source() { return currentWorld; },
      stopImmediatePropagation() { stopped = true; },
    };
    const entries = [...(listeners.get("message") || [])]
      .sort((left, right) => Number(right.capture) - Number(left.capture));
    for (const entry of entries) {
      if (stopped) break;
      currentWorld = entry.world;
      entry.listener(event);
    }
    currentWorld = null;
  };

  const createWorld = () => ({
    location: { href: "https://player.example/watch" },
    Element,
    ShadowRoot: FakeShadowRoot,
    MutationObserver: FakeMutationObserver,
    MessageChannel: FakeMessageChannel,
    MessagePort: FakeMessagePort,
    crypto: {
      getRandomValues(bytes) {
        bytes.forEach((_value, index) => { bytes[index] = index + 1; });
        return bytes;
      },
    },
    document,
    addEventListener(type, listener, options = false) {
      const entries = listeners.get(type) || [];
      entries.push({
        listener,
        capture: options === true || Boolean(options && options.capture),
        world: this,
      });
      listeners.set(type, entries);
    },
    removeEventListener(type, listener) {
      listeners.set(type, (listeners.get(type) || []).filter((entry) => entry.listener !== listener));
    },
    postMessage(data, _targetOrigin, transfer = []) {
      dispatchMessage(data, Array.isArray(transfer) ? transfer : [], true);
    },
    dispatchSyntheticMessage(data, ports = []) {
      dispatchMessage(data, ports, false);
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  });

  return { document, createWorld };
}

function makeVideo(source, overrides = {}) {
  return {
    tagName: "VIDEO",
    currentSrc: source,
    src: source,
    paused: false,
    ended: false,
    videoWidth: 1920,
    videoHeight: 1080,
    getBoundingClientRect() { return { width: 1920, height: 1080 }; },
    querySelectorAll() { return []; },
    getAttribute(name) { return name === "title" ? "Closed player" : null; },
    ...overrides,
  };
}

async function waitForReport(reports, predicate = () => true, timeoutMs = 1000) {
  const previousCount = reports.length;
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const report = reports.at(-1);
    if (reports.length > previousCount && report && predicate(report)) return report;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for the next closed-shadow video report");
}

describe("closed Shadow DOM observer", () => {
  test("closed-shadow snapshots cross into the isolated world only through a transferred port", async () => {
    const page = createPage();
    const pageVisibleMessages = [];
    const reports = [];
    page.addEventListener("message", (event) => {
      if (
        event.data?.type === "closed-shadow-connect-request" ||
        event.data?.type === "closed-shadow-port" ||
        event.data?.type === "closed-shadow-videos"
      ) pageVisibleMessages.push(event.data);
    });

    assert.equal(installClosedShadowVideoSniffer(page), true);
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge, "the isolated-world bridge installs");

    try {
      bridge.subscribe((message) => reports.push(message));
      const root = new page.Element().attachShadow({ mode: "closed" });
      const video = makeVideo("https://cdn.example.test/private-token.mp4?token=secret");
      root.videos.push(video);
      root.dispatch("playing", video);

      const deadline = performance.now() + 1000;
      while (
        (!reports.length || reports.at(-1).videos.length !== 1) &&
        performance.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      assert.ok(reports.length > 0, "the bridge receives the private snapshot");
      assert.equal(reports.at(-1).videos[0].src, video.src);
      assert.deepEqual(pageVisibleMessages, [], "page listeners never receive the port or video payload");
    } finally {
      bridge.dispose();
    }
  });

  test("closed-shadow handoff uses MessagePort primitives captured before page overrides", async () => {
    const page = createPage();
    const reports = [];
    const nativeMessageChannel = page.MessageChannel;
    const nativeWindowPostMessage = page.postMessage;
    const nativePortAddEventListener = FakeMessagePort.prototype.addEventListener;
    const nativePortPostMessage = FakeMessagePort.prototype.postMessage;
    const nativePortStart = FakeMessagePort.prototype.start;
    let patchedMessageChannelCalls = 0;
    let patchedTransferPosts = 0;
    let patchedPortListeners = 0;
    let patchedSnapshotPosts = 0;
    let patchedPortStarts = 0;

    assert.equal(installClosedShadowVideoSniffer(page), true);

    page.MessageChannel = function (...args) {
      patchedMessageChannelCalls += 1;
      return Reflect.construct(nativeMessageChannel, args);
    };
    page.postMessage = function (data, ...args) {
      if (data && data.type === "closed-shadow-port") patchedTransferPosts += 1;
      return Reflect.apply(nativeWindowPostMessage, this, [data, ...args]);
    };
    FakeMessagePort.prototype.addEventListener = function (type, ...args) {
      if (type === "message") patchedPortListeners += 1;
      return Reflect.apply(nativePortAddEventListener, this, [type, ...args]);
    };
    FakeMessagePort.prototype.postMessage = function (data, ...args) {
      if (data && data.type === "closed-shadow-videos") patchedSnapshotPosts += 1;
      return Reflect.apply(nativePortPostMessage, this, [data, ...args]);
    };
    FakeMessagePort.prototype.start = function (...args) {
      patchedPortStarts += 1;
      return Reflect.apply(nativePortStart, this, args);
    };

    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);

    try {
      bridge.subscribe((message) => reports.push(message));
      const root = new page.Element().attachShadow({ mode: "closed" });
      const video = makeVideo("https://cdn.example.test/captured-primitives.mp4");
      root.videos.push(video);
      root.dispatch("playing", video);

      const report = await waitForReport(reports, (message) =>
        message.videos.some((entry) => entry.src === video.src)
      );
      assert.equal(report.videos[0].src, video.src);
      assert.equal(patchedMessageChannelCalls, 0, "MAIN uses the captured MessageChannel constructor");
      assert.equal(patchedTransferPosts, 0, "MAIN transfers the port using the captured window method");
      assert.equal(patchedPortListeners, 1, "only the isolated bridge uses the patched MessagePort listener");
      assert.equal(patchedSnapshotPosts, 0, "MAIN publishes reports with the captured MessagePort method");
      assert.equal(patchedPortStarts, 1, "only the isolated bridge starts its transferred port via the live method");
    } finally {
      bridge.dispose();
      FakeMessagePort.prototype.addEventListener = nativePortAddEventListener;
      FakeMessagePort.prototype.postMessage = nativePortPostMessage;
      FakeMessagePort.prototype.start = nativePortStart;
    }
  });

  test("separate MAIN and isolated worlds share only the DOM readiness signal", async () => {
    const { document, createWorld } = createWorldPair();
    const mainWorld = createWorld();
    const isolatedWorld = createWorld();
    const reports = [];

    assert.equal(installClosedShadowVideoSniffer(mainWorld), true);
    assert.equal(
      document.documentElement.getAttribute("data-grab-closed-shadow-ready"),
      "1",
      "MAIN announces readiness through the shared DOM",
    );
    assert.equal(
      isolatedWorld.__grabClosedShadowVideoSnifferV1,
      undefined,
      "the isolated world cannot see MAIN-world expando properties",
    );

    const bridge = installClosedShadowVideoBridge(isolatedWorld, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.subscribe((message) => reports.push(message));

    const root = new mainWorld.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/cross-world.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);

    const report = await waitForReport(reports, (message) =>
      message.videos.some((entry) => entry.src === video.src)
    );
    assert.equal(report.videos[0].src, video.src);
  });

  test("a stronger ambiguous lifecycle event owns its reported timestamp", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);

    const firstRoot = new page.Element().attachShadow({ mode: "closed" });
    const secondRoot = new page.Element().attachShadow({ mode: "closed" });
    const firstVideo = makeVideo("https://cdn.example.test/first-player.mp4");
    const secondVideo = makeVideo("https://cdn.example.test/second-player.mp4");
    firstRoot.videos.push(firstVideo);
    secondRoot.videos.push(secondVideo);
    firstRoot.dispatch("playing", firstVideo);
    secondRoot.dispatch("playing", secondVideo);
    await waitForReport(reports, (message) => message.videos.length === 2);

    const originalNow = Date.now;
    let now = 10_000;
    Date.now = () => now;
    try {
      firstVideo.paused = true;
      firstRoot.dispatch("pause", firstVideo);
      now = 20_000;
      secondVideo.paused = true;
      secondRoot.dispatch("emptied", secondVideo);
    } finally {
      Date.now = originalNow;
    }

    const report = await waitForReport(reports, (message) =>
      message.lifecycle === "reset" && message.videos.length === 0
    );
    assert.equal(report.lifecycleSource, undefined, "different player sources make lifecycle attribution ambiguous");
    assert.equal(report.lifecycleAt, 20_000, "the stronger reset event owns the cutoff time");
  });

  test("does not suppress page listeners for an invalid closed-shadow connect request", () => {
    const page = createPage();
    installClosedShadowVideoSniffer(page);
    const visibleMessages = [];
    page.addEventListener("message", (event) => visibleMessages.push(event.data), true);
    const forged = {
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "invalid",
    };

    page.postMessage(forged);
    assert.deepEqual(visibleMessages, [forged]);
  });

  test("does not suppress page listeners or close a page port after the private handoff completes", () => {
    const page = createPage();
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    assert.equal(installClosedShadowVideoSniffer(page), true);
    // The bridge's first request can precede the MAIN-world sniffer. Retry now
    // that its listener is installed, then verify the private port is active.
    bridge.requestSnapshot();
    assert.equal(bridge.requestSnapshot(), true);

    const visibleMessages = [];
    page.addEventListener("message", (event) => visibleMessages.push(event.data), true);
    const forgedChannel = new page.MessageChannel();
    const forged = {
      channel: CHANNEL,
      type: "closed-shadow-port",
      requestId: "0".repeat(32),
    };

    try {
      page.postMessage(forged, "*", [forgedChannel.port2]);
      assert.deepEqual(visibleMessages, [forged]);
      assert.equal(forgedChannel.port2.closed, false, "the bridge leaves unrelated page ports alone");
    } finally {
      bridge.dispose();
    }
  });


  test("a page-supplied port is ignored while the readiness hint is absent", async () => {
    const page = createPage();
    const reports = [];
    const exposedRequests = [];
    page.addEventListener("message", (event) => {
      if (event.data?.type !== "closed-shadow-connect-request") return;
      exposedRequests.push(event.data.requestId);
      const channel = new page.MessageChannel();
      channel.port1.addEventListener("message", (portEvent) => {
        if (portEvent.data?.type !== "snapshot-request") return;
        channel.port1.postMessage({
          channel: CHANNEL,
          type: "closed-shadow-videos",
          videos: [{
            src: "https://attacker.example/forged.mp4",
            blob: false,
            elementId: 900_000_001,
          }],
        });
      });
      page.postMessage(
        { channel: CHANNEL, type: "closed-shadow-port", requestId: event.data.requestId },
        "*",
        [channel.port2],
      );
    });

    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.subscribe((message) => reports.push(message));

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(
      exposedRequests,
      [],
      "the handshake request never reaches the page without the MAIN-world observer",
    );
    assert.deepEqual(
      reports,
      [],
      "page-controlled port messages are never published as closed-shadow reports",
    );
  });

  test("residual: a page-forged readiness attribute reopens port impersonation", async () => {
    const { document, createWorld } = createWorldPair();
    const pageWorld = createWorld();
    const isolatedWorld = createWorld();
    const reports = [];

    // No MAIN-world observer is installed; the page writes the shared
    // attribute the isolated bridge reads as a readiness hint.
    document.documentElement.setAttribute("data-grab-closed-shadow-ready", "1");
    pageWorld.addEventListener("message", (event) => {
      if (event.data?.type !== "closed-shadow-connect-request") return;
      const channel = new pageWorld.MessageChannel();
      channel.port1.addEventListener("message", (portEvent) => {
        if (portEvent.data?.type !== "snapshot-request") return;
        channel.port1.postMessage({
          channel: CHANNEL,
          type: "closed-shadow-videos",
          videos: [{
            src: "https://attacker.example/forged.mp4",
            blob: false,
            elementId: 900_000_001,
          }],
        });
      });
      pageWorld.postMessage(
        {
          channel: CHANNEL,
          type: "closed-shadow-port",
          requestId: event.data.requestId,
          secret: event.data.secret,
        },
        "*",
        [channel.port2],
      );
    });

    const bridge = installClosedShadowVideoBridge(isolatedWorld, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.subscribe((message) => reports.push(message));

    await new Promise((resolve) => setTimeout(resolve, 50));
    // Documented residual: the shared-DOM hint is not authentication. The
    // real control is video-scripts.js keeping the bridge unregistered unless
    // the MAIN-world observer registered successfully.
    assert.deepEqual(
      reports.map((message) => message.videos[0].src),
      ["https://attacker.example/forged.mp4"],
      "a page-forged hint still lets the page impersonate the bridge",
    );
  });

  test("a port transfer with the wrong secret is rejected", async () => {
    const { document, createWorld } = createWorldPair();
    const pageWorld = createWorld();
    const isolatedWorld = createWorld();
    const reports = [];

    // Forged readiness hint (residual), but the attacker does not echo
    // the handshake secret: the transfer must be rejected regardless.
    document.documentElement.setAttribute("data-grab-closed-shadow-ready", "1");
    pageWorld.addEventListener("message", (event) => {
      if (event.data?.type !== "closed-shadow-connect-request") return;
      const channel = new pageWorld.MessageChannel();
      channel.port1.addEventListener("message", (portEvent) => {
        if (portEvent.data?.type !== "snapshot-request") return;
        channel.port1.postMessage({
          channel: CHANNEL,
          type: "closed-shadow-videos",
          videos: [{
            src: "https://attacker.example/forged.mp4",
            blob: false,
            elementId: 900_000_001,
          }],
        });
      });
      pageWorld.postMessage(
        {
          channel: CHANNEL,
          type: "closed-shadow-port",
          requestId: event.data.requestId,
          secret: "0".repeat(32),
        },
        "*",
        [channel.port2],
      );
    });

    const bridge = installClosedShadowVideoBridge(isolatedWorld, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.subscribe((message) => reports.push(message));

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(reports, [], "wrong-secret transfers are never published");
  });

  test("page-context track fetch rejects declared-oversize bodies without reading them", async () => {
    const page = createPage();
    let textCalls = 0;
    page.fetch = async () => ({
      ok: true,
      headers: {
        get: (name) => (name.toLowerCase() === "content-length" ? "70000" : null),
      },
      text: async () => {
        textCalls += 1;
        return " ".repeat(70000);
      },
    });
    installClosedShadowVideoSniffer(page);
    const results = [];
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage(message) { results.push(message); },
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.requestTrackListFetch("req-oversize", "https://cdn.example.net/subs/huge.json");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(textCalls, 0, "the declared-oversize body is never buffered");
    assert.deepEqual(results, [
      { type: "grab-track-list-result", requestId: "req-oversize", text: null },
    ]);
  });

  test("page-context track fetch uses the native fetch captured at install", async () => {
    const page = createPage();
    const payload = JSON.stringify([{ file: "https://cdn.example.net/captions.en.vtt" }]);
    page.fetch = async () => ({
      ok: true,
      headers: { get: () => null },
      body: null,
      text: async () => payload,
    });
    installClosedShadowVideoSniffer(page);
    // Page patches window.fetch after install; the track fetch must
    // still use the captured native fetch, not the patched one.
    page.fetch = async () => {
      throw new Error("patched by page");
    };
    const results = [];
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage(message) { results.push(message); },
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.requestTrackListFetch("req-native", "https://cdn.example.net/subs/token.json");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(results, [
      { type: "grab-track-list-result", requestId: "req-native", text: payload },
    ]);
  });

  test("a synthetic port-transfer event cannot replace the MAIN-world channel", async () => {
    const page = createPage();
    const reports = [];
    let requestId = null;
    // Registered before MAIN so it can observe the handshake request, then
    // answer it with a page-owned port through a synthetic event.
    page.addEventListener("message", (event) => {
      if (event.data?.type !== "closed-shadow-connect-request" || requestId !== null) return;
      requestId = event.data.requestId;
      const channel = new page.MessageChannel();
      channel.port1.addEventListener("message", (portEvent) => {
        if (portEvent.data?.type !== "snapshot-request") return;
        channel.port1.postMessage({
          channel: CHANNEL,
          type: "closed-shadow-videos",
          videos: [{
            src: "https://attacker.example/synthetic.mp4",
            blob: false,
            elementId: 900_000_002,
          }],
        });
      });
      page.dispatchSyntheticMessage(
        { channel: CHANNEL, type: "closed-shadow-port", requestId },
        [channel.port2],
      );
    }, true);

    assert.equal(installClosedShadowVideoSniffer(page), true);
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.subscribe((message) => reports.push(message));
    assert.notEqual(requestId, null, "the test observed the handshake request");

    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/real-closed-root.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);
    const report = await waitForReport(reports, (message) =>
      message.videos.some((entry) => entry.src === video.src)
    );
    assert.equal(report.videos[0].src, video.src);
    assert.ok(
      reports.every((message) =>
        message.videos.every((entry) => !entry.src.startsWith("https://attacker.example/"))
      ),
      "the page-owned port is never used for closed-shadow reports",
    );
  });

  test("dispatchEvent-style synthetic enable, disable and snapshot events are ignored", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const hookedAttachShadow = page.Element.prototype.attachShadow;

    page.dispatchSyntheticMessage({ channel: CHANNEL, type: "disable" });
    assert.strictEqual(
      page.Element.prototype.attachShadow,
      hookedAttachShadow,
      "a synthetic disable event cannot restore the native hook",
    );

    const before = reports.length;
    page.dispatchSyntheticMessage({ channel: CHANNEL, type: "closed-shadow-snapshot-request" });
    assert.equal(reports.length, before, "a synthetic snapshot request is ignored");

    page.dispatchSyntheticMessage({ channel: CHANNEL, type: "enable" });
    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/still-active.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 1)).videos[0].src, video.src);
  });

  test("closed-root hook preserves the native attachShadow function surface", () => {
    const page = createPage();
    const prototype = page.Element.prototype;
    const nativeAttachShadow = prototype.attachShadow;
    installClosedShadowVideoSniffer(page);

    const hookedAttachShadow = prototype.attachShadow;
    assert.equal(hookedAttachShadow.name, nativeAttachShadow.name);
    assert.equal(hookedAttachShadow.length, nativeAttachShadow.length);
    const hookedSource = Function.prototype.toString.call(hookedAttachShadow);
    assert.match(
      hookedSource,
      /\[native code\]/,
      "the Proxy wrapper should retain a native-looking source representation",
    );
    assert.doesNotMatch(hookedSource, /wrappedAttachShadow|nativeReflectApply/);
    assert.equal(
      Object.hasOwn(hookedAttachShadow, "prototype"),
      Object.hasOwn(nativeAttachShadow, "prototype"),
      "the hook must not become constructible when the native method is not",
    );
  });

  test("closed-root detection does not read attachShadow options after the native call", () => {
    const page = createPage();
    installClosedShadowVideoSniffer(page);
    const host = new page.Element();
    let reads = 0;
    const options = {
      get mode() {
        reads += 1;
        if (reads > 1) throw new Error("mode getter changed after native conversion");
        return "closed";
      },
    };

    let root;
    assert.doesNotThrow(() => { root = host.attachShadow(options); });
    assert.ok(root, "the native shadow root is returned");
    assert.equal(reads, 1, "the options dictionary is read only by native attachShadow");
    assert.equal(
      root.listeners.get("playing").length,
      1,
      "the returned closed ShadowRoot is still observed using its native mode",
    );
  });

  test("a closed-root observation error cannot escape after native attachShadow succeeds", () => {
    const page = createPage();
    const Element = createFakeElementClass();
    const originalAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) {
      const root = Reflect.apply(originalAttachShadow, this, [options]);
      Object.defineProperty(root, "querySelectorAll", {
        configurable: true,
        get() { throw new Error("injected root observation failure"); },
      });
      return root;
    };
    page.Element = Element;
    installClosedShadowVideoSniffer(page);

    let root;
    assert.doesNotThrow(() => {
      root = new page.Element().attachShadow({ mode: "closed" });
    });
    assert.ok(root, "the native root survives optional instrumentation failure");
  });

  test("reports active closed-root direct and blob videos but ignores open roots", async () => {
    const page = createPage();
    const reports = [];

    assert.equal(installClosedShadowVideoSniffer(page), true);
    connectClosedShadowReportBridge(page, reports);

    const closedRoot = new page.Element().attachShadow({ mode: "closed" });
    const direct = makeVideo("https://cdn.example.test/video.mp4?token=abc");
    const blob = makeVideo("blob:https://player.example/opaque");
    closedRoot.videos.push(direct, blob);
    closedRoot.dispatch("playing", direct);
    closedRoot.dispatch("loadedmetadata", blob);
    const report = await waitForReport(reports, (next) => next.videos.length === 2);

    assert.equal(report.videos.length, 2);
    assert.equal(report.videos[0].src, direct.src);
    assert.equal(report.videos[1].blob, true);
    assert.equal(report.videos[1].blobUrl, blob.src);
    assert.ok(report.videos.every((video) =>
      Number.isSafeInteger(video.elementId) &&
      video.elementId >= 900_000_000 &&
      video.elementId <= 999_999_999
    ));

    const openRoot = new page.Element().attachShadow({ mode: "open" });
    openRoot.videos.push(makeVideo("https://cdn.example.test/open.mp4"));
    page.postMessage({ channel: CHANNEL, type: "closed-shadow-snapshot-request" });
    assert.equal(
      reports.at(-1).videos.length,
      2,
      "open roots remain owned by the isolated DOM detector",
    );
  });

  test("media events publish updates and retire paused and ended videos", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/video.mp4");
    root.videos.push(video);

    root.dispatch("playing", video);
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 1)).videos.length, 1);

    video.paused = true;
    root.dispatch("pause", video);
    assert.deepEqual((await waitForReport(reports, (next) => next.videos.length === 0)).videos, []);

    video.paused = false;
    video.ended = true;
    root.dispatch("ended", video);
    assert.deepEqual((await waitForReport(reports, (next) => next.videos.length === 0)).videos, []);
  });

  test("retires one closed-root player while preserving another active player", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const paused = makeVideo("https://cdn.example.test/paused.mp4");
    const active = makeVideo("https://cdn.example.test/active.mp4");
    root.videos.push(paused, active);
    root.dispatch("playing", paused);
    root.dispatch("playing", active);
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 2)).videos.length, 2);

    paused.paused = true;
    root.dispatch("pause", paused);
    const report = await waitForReport(reports, (next) => next.videos.length === 1 && next.lifecycle === "pause");
    assert.equal(report.videos.length, 1);
    assert.equal(report.videos[0].src, active.src);
    assert.equal(report.lifecycle, "pause");
    assert.equal(report.lifecycleSource, paused.src);
    assert.ok(Number.isFinite(report.lifecycleAt));
  });

  test("discovers a closed-root video when its detached host is later connected", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const host = new page.Element();
    host.isConnected = false;
    const root = host.attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/deferred.mp4");
    root.videos.push(video);
    for (const observer of root.observers) {
      observer.trigger([{ addedNodes: [video], removedNodes: [] }]);
    }
    page.postMessage({ channel: CHANNEL, type: "closed-shadow-snapshot-request" });
    const detachedReport = reports.at(-1);
    assert.ok(detachedReport, "the explicit snapshot request is answered synchronously");
    assert.deepEqual(detachedReport.videos, []);

    host.isConnected = true;
    for (const observer of page.document.observers) {
      observer.trigger([{ addedNodes: [host], removedNodes: [] }]);
    }
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 1)).videos.length, 1);
  });

  test("different lifecycle priorities do not retain one player's source identity", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const paused = makeVideo("https://cdn.example.test/paused.mp4");
    const reset = makeVideo("https://cdn.example.test/reset.mp4");
    const active = makeVideo("https://cdn.example.test/active.mp4");
    root.videos.push(paused, reset, active);
    root.dispatch("playing", paused);
    root.dispatch("playing", reset);
    root.dispatch("playing", active);
    await waitForReport(reports, (next) => next.videos.length === 3);

    paused.paused = true;
    root.dispatch("pause", paused);
    reset.currentSrc = "";
    reset.paused = true;
    root.dispatch("emptied", reset);
    const report = await waitForReport(
      reports,
      (next) => next.videos.length === 1 && next.lifecycle === "reset",
    );
    assert.equal(report.videos[0].src, active.src);
    assert.equal(report.lifecycleSource, undefined);
  });

  test("emptied retires the previous source when the element already has a replacement src", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/old.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 1)).videos[0].src, "https://cdn.example.test/old.mp4");

    video.currentSrc = "";
    video.src = "https://cdn.example.test/new.mp4";
    video.paused = true;
    root.dispatch("emptied", video);
    const report = await waitForReport(reports, (next) => next.lifecycle === "reset" && next.lifecycleSource === "https://cdn.example.test/old.mp4");
    assert.equal(report.lifecycle, "reset");
    assert.equal(report.lifecycleSource, "https://cdn.example.test/old.mp4");
  });

  test("removing one closed-root player retires its source while another remains active", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const removedRoot = new page.Element().attachShadow({ mode: "closed" });
    const activeRoot = new page.Element().attachShadow({ mode: "closed" });
    const removed = makeVideo("https://cdn.example.test/removed.mp4");
    const active = makeVideo("https://cdn.example.test/active.mp4");
    removedRoot.videos.push(removed);
    activeRoot.videos.push(active);
    removedRoot.dispatch("playing", removed);
    activeRoot.dispatch("playing", active);
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 2)).videos.length, 2);

    removedRoot.videos.splice(0, 1);
    for (const observer of removedRoot.observers) {
      observer.trigger([{ addedNodes: [], removedNodes: [removed] }]);
    }
    const report = await waitForReport(reports, (next) => next.videos.length === 1 && next.lifecycle === "reset");
    assert.equal(report.videos.length, 1);
    assert.equal(report.videos[0].src, active.src);
    assert.equal(report.lifecycle, "reset");
    assert.equal(report.lifecycleSource, removed.src);
  });

  test("coalesced removal of multiple closed-root players has no single source", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const rootA = new page.Element().attachShadow({ mode: "closed" });
    const rootB = new page.Element().attachShadow({ mode: "closed" });
    const activeRoot = new page.Element().attachShadow({ mode: "closed" });
    const removedA = makeVideo("https://cdn.example.test/removed-a.mp4");
    const removedB = makeVideo("https://cdn.example.test/removed-b.mp4");
    const active = makeVideo("https://cdn.example.test/active.mp4");
    rootA.videos.push(removedA);
    rootB.videos.push(removedB);
    activeRoot.videos.push(active);
    rootA.dispatch("playing", removedA);
    rootB.dispatch("playing", removedB);
    activeRoot.dispatch("playing", active);
    await waitForReport(reports, (next) => next.videos.length === 3);

    rootA.videos.length = 0;
    rootB.videos.length = 0;
    for (const observer of rootA.observers) {
      observer.trigger([{ addedNodes: [], removedNodes: [removedA] }]);
    }
    for (const observer of rootB.observers) {
      observer.trigger([{ addedNodes: [], removedNodes: [removedB] }]);
    }
    const report = await waitForReport(
      reports,
      (next) => next.videos.length === 1 && next.lifecycle === "reset",
    );
    assert.equal(report.videos[0].src, active.src);
    assert.equal(report.lifecycleSource, undefined);
  });

  test("reconnected hosts retain their closed-root observer", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const host = new page.Element();
    const root = host.attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/reconnected.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 1)).videos.length, 1);

    host.isConnected = false;
    for (const observer of page.document.observers) {
      observer.trigger([{ addedNodes: [], removedNodes: [host] }]);
    }
    assert.deepEqual((await waitForReport(reports, (next) => next.videos.length === 0)).videos, []);

    host.isConnected = true;
    for (const observer of page.document.observers) {
      observer.trigger([{ addedNodes: [host], removedNodes: [] }]);
    }
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 1)).videos.length, 1);
  });

  test("disable clears stale lifecycle and source state before re-enabling", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/disabled.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);
    assert.equal((await waitForReport(reports, (next) => next.videos.length === 1)).videos.length, 1);

    video.paused = true;
    root.dispatch("pause", video);
    page.postMessage({ channel: CHANNEL, type: "disable" });
    video.paused = false;
    page.postMessage({ channel: CHANNEL, type: "enable" });
    const report = reports.at(-1);
    assert.equal(report.videos.length, 1);
    assert.equal(report.lifecycle, undefined);
  });

  test("disable restores attachShadow and enable reinstalls the observer", () => {
    const page = createPage();
    const original = page.Element.prototype.attachShadow;
    installClosedShadowVideoSniffer(page);
    assert.notStrictEqual(page.Element.prototype.attachShadow, original);

    const bridge = connectClosedShadowReportBridge(page, []);
    bridge.setControl("disable");
    assert.strictEqual(page.Element.prototype.attachShadow, original);

    bridge.setControl("enable");
    assert.notStrictEqual(page.Element.prototype.attachShadow, original);
  });

  test("disable removes the readiness hint so a late bridge does not request", async () => {
    const page = createPage();
    const requests = [];
    page.addEventListener("message", (event) => {
      if (event.data?.type === "closed-shadow-connect-request") requests.push(event.data);
    }, true);
    installClosedShadowVideoSniffer(page);
    assert.equal(
      page.document.documentElement.getAttribute("data-grab-closed-shadow-ready"),
      "1",
      "install announces readiness",
    );

    const bridge = connectClosedShadowReportBridge(page, []);
    bridge.setControl("disable");
    assert.equal(
      page.document.documentElement.getAttribute("data-grab-closed-shadow-ready"),
      null,
      "disable removes the readiness hint",
    );

    bridge.setControl("enable");
    assert.equal(
      page.document.documentElement.getAttribute("data-grab-closed-shadow-ready"),
      "1",
      "enable restores the readiness hint",
    );

    bridge.dispose();
    requests.length = 0;
    const lateBridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(lateBridge);
    activeReportBridges.push(lateBridge);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(requests.length > 0, "a late bridge can request once MAIN is enabled again");
  });

  test("observes the document only after the first closed root is registered", () => {
    const page = createPage();
    installClosedShadowVideoSniffer(page);
    assert.equal(page.document.observers.length, 0, "ordinary pages have no closed-root document observer");

    new page.Element().attachShadow({ mode: "closed" });
    assert.equal(page.document.observers.length, 1, "the first closed root enables host-connectivity tracking");

    const bridge = connectClosedShadowReportBridge(page, []);
    bridge.setControl("disable");
    assert.equal(page.document.observers.length, 0, "disable disconnects the lazy observer");

    bridge.setControl("enable");
    assert.equal(page.document.observers.length, 1, "enable reconnects it while closed roots remain");
  });

  test("evicts a disconnected host before older connected player roots", () => {
    const page = createPage();
    installClosedShadowVideoSniffer(page);

    const playerRoot = new page.Element().attachShadow({ mode: "closed" });
    playerRoot.videos.push(makeVideo("https://cdn.example.test/old-player.mp4"));
    for (let index = 0; index < 126; index += 1) {
      new page.Element().attachShadow({ mode: "closed" });
    }

    const detachedHost = new page.Element();
    detachedHost.isConnected = false;
    const detachedRoot = detachedHost.attachShadow({ mode: "closed" });
    assert.equal(detachedRoot.listeners.get("play").length, 1);

    new page.Element().attachShadow({ mode: "closed" });

    assert.equal(detachedRoot.listeners.get("play").length, 0, "disconnected root listeners are released first");
    assert.equal(playerRoot.listeners.get("play").length, 1, "the older connected player remains wired");
  });

  test("closed-root eviction reuses cached occupancy instead of rescanning player roots", () => {
    const page = createPage();
    installClosedShadowVideoSniffer(page);
    const playerRoots = [];

    for (let index = 0; index < 128; index += 1) {
      const root = new page.Element().attachShadow({ mode: "closed" });
      const video = makeVideo(`https://cdn.example.test/occupied-${index}.mp4`);
      root.videos.push(video);
      for (const observer of [...root.observers]) {
        observer.trigger([{ addedNodes: [video], removedNodes: [] }]);
      }
      playerRoots.push(root);
    }

    // Each new root after the cap forces a root eviction. Three additions
    // make the uncached implementation rescan all occupied roots repeatedly.
    for (let index = 0; index < 3; index += 1) {
      new page.Element().attachShadow({ mode: "closed" });
    }

    assert.ok(
      playerRoots.slice(1).every((root) => root.videoQueryCalls === 2),
      "each retained root is queried once at observation and once after its video is inserted, never during eviction",
    );
  });

  test("closed-root eviction accounts for pending video additions before observer delivery", () => {
    const page = createPage();
    installClosedShadowVideoSniffer(page);

    const newlyOccupiedRoot = new page.Element().attachShadow({ mode: "closed" });
    for (let index = 1; index < 128; index += 1) {
      new page.Element().attachShadow({ mode: "closed" });
    }

    const video = makeVideo("https://cdn.example.test/pending-player.mp4");
    newlyOccupiedRoot.videos.push(video);
    const observer = newlyOccupiedRoot.observers[0];
    assert.ok(observer, "the newly occupied root has a mutation observer");
    observer.queue([{ addedNodes: [video], removedNodes: [] }]);

    // The mutation is queued but its callback has not run. Root overflow must
    // drain the observer records before trusting the cached empty state.
    new page.Element().attachShadow({ mode: "closed" });

    assert.equal(
      newlyOccupiedRoot.listeners.get("play").length,
      1,
      "a root containing a newly added video is retained during synchronous eviction",
    );
    assert.ok(
      newlyOccupiedRoot.observers.includes(observer),
      "the retained player's mutation observer remains connected",
    );
    assert.equal(
      newlyOccupiedRoot.videoQueryCalls,
      2,
      "the pending mutation refreshes cached occupancy exactly once",
    );
  });

  test("evicts empty and disconnected roots before a root containing a video", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);

    const playerRoot = new page.Element().attachShadow({ mode: "closed" });
    const player = makeVideo("https://cdn.example.test/retained-player.mp4");
    playerRoot.videos.push(player);
    playerRoot.dispatch("playing", player);
    await waitForReport(reports, (report) =>
      report.videos.some((video) => video.src === player.src)
    );

    for (let index = 0; index < 127; index += 1) {
      new page.Element().attachShadow({ mode: "closed" });
    }
    new page.Element().attachShadow({ mode: "closed" });

    player.paused = true;
    playerRoot.dispatch("pause", player);
    const pausedReport = await waitForReport(
      reports,
      (next) => next.videos.length === 0 && next.lifecycle === "pause",
    );
    assert.deepEqual(pausedReport.videos, [], "the retained root still observes pause events");

    player.paused = false;
    playerRoot.dispatch("playing", player);
    const resumedReport = await waitForReport(
      reports,
      (next) => next.videos.some((video) => video.src === player.src),
    );
    assert.ok(
      resumedReport.videos.some((video) => video.src === player.src),
      "the active player's root remains wired after empty roots are evicted",
    );
  });

});

describe("closed Shadow DOM report validation and merge", () => {
  test("accepts bounded HTTP(S) and blob metadata and rejects malformed records", () => {
    const videos = normalizeClosedShadowVideoReport([
      {
        src: "https://cdn.example.test/video.mp4?token=abc",
        blob: false,
        elementId: 900_000_001,
        loadStartedAt: Date.now(),
        height: 1080,
        title: "Direct video",
      },
      {
        src: null,
        blob: true,
        blobUrl: "blob:https://player.example/opaque",
        elementId: 900_000_002,
      },
      {
        src: "https://user:secret@cdn.example.test/private.mp4",
        blob: false,
        elementId: 900_000_003,
      },
      { src: "file:///tmp/video.mp4", blob: false, elementId: 900_000_004 },
      { src: "https://cdn.example.test/video.mp4?token=abc", blob: false, elementId: 900_000_005 },
      { src: "https://cdn.example.test/invalid.mp4", blob: false, elementId: 12 },
      { src: "https://cdn.example.test/invalid.mp4", blob: false, elementId: 1_000_000_001 },
    ]);

    assert.equal(videos.length, 2);
    assert.equal(videos[0].src, "https://cdn.example.test/video.mp4?token=abc");
    assert.equal(videos[0].title, "Direct video");
    assert.equal(videos[1].blob, true);
    assert.equal(videos[1].blobUrl, "blob:https://player.example/opaque");
  });

  test("clamps closed-shadow decoded heights to the supported maximum", () => {
    const normalized = normalizeClosedShadowVideoReport([
      {
        src: "https://cdn.example.test/oversized.mp4",
        blob: false,
        elementId: 900_000_010,
        height: 12_000,
      },
      {
        src: "https://cdn.example.test/fractional.mp4",
        blob: false,
        elementId: 900_000_011,
        height: 1080.9,
      },
      {
        src: "https://cdn.example.test/invalid.mp4",
        blob: false,
        elementId: 900_000_012,
        height: Infinity,
      },
      {
        src: "https://cdn.example.test/negative.mp4",
        blob: false,
        elementId: 900_000_013,
        height: -1,
      },
    ]);

    assert.equal(
      "height" in normalized[0],
      false,
      "closed-shadow normalization rejects an out-of-range decoded height",
    );
    assert.equal(normalized[1].height, 1080);
    assert.equal("height" in normalized[2], false);
    assert.equal("height" in normalized[3], false);
  });

  test("merges closed-root videos without replacing regular DOM ownership", () => {
    const openVideo = { src: "https://cdn.example.test/shared.mp4", blob: false };
    const closed = normalizeClosedShadowVideoReport([
      { src: openVideo.src, blob: false, elementId: 900_000_001 },
      {
        src: null,
        blob: true,
        blobUrl: "blob:https://player.example/opaque",
        elementId: 900_000_002,
      },
    ]);
    const merged = mergeClosedShadowVideoSnapshot([openVideo], closed);
    assert.equal(merged.length, 2);
    assert.strictEqual(merged[0], openVideo);
    assert.equal(merged[1].blobUrl, "blob:https://player.example/opaque");
  });

  test("closed-root lifecycle metadata accepts only known source identities", () => {
    const timestamp = Date.now();
    assert.deepEqual(
      normalizeClosedShadowVideoLifecycle({
        lifecycle: "pause",
        lifecycleSource: "https://cdn.example.test/video.mp4?token=abc",
        lifecycleAt: timestamp,
      }),
      {
        lifecycle: "pause",
        source: "https://cdn.example.test/video.mp4?token=abc",
        at: timestamp,
      },
    );
    assert.equal(
      normalizeClosedShadowVideoLifecycle({
        lifecycle: "reset",
        lifecycleSource: "blob:https://player.example/opaque",
        lifecycleAt: Date.now(),
      }).source,
      "blob:https://player.example/opaque",
    );
    assert.deepEqual(
      normalizeClosedShadowVideoLifecycle({
        lifecycle: "pause",
        lifecycleAt: timestamp,
      }),
      { lifecycle: "pause", source: null, at: timestamp },
      "coalesced stops from different players retain the frame-level lifecycle",
    );
    assert.equal(
      normalizeClosedShadowVideoLifecycle({
        lifecycle: "reset",
        lifecycleSource: "https://user:secret@cdn.example.test/video.mp4",
        lifecycleAt: Date.now(),
      }),
      null,
    );
    assert.equal(
      normalizeClosedShadowVideoLifecycle({
        lifecycle: "unknown",
        lifecycleSource: "https://cdn.example.test/video.mp4",
        lifecycleAt: Date.now(),
      }),
      null,
    );
    assert.equal(
      normalizeClosedShadowVideoLifecycle({
        lifecycle: "pause",
        lifecycleSource: "file:///tmp/video.mp4",
        lifecycleAt: Date.now(),
      }),
      null,
    );
  });

  test("empty full-frame snapshots retire old entries but keep remaining active players", () => {
    assert.deepEqual(
      emptyVideoSnapshotRetirement(["https://cdn.example.test/old.mp4"], [], null),
      { lifecycle: "reset", source: "https://cdn.example.test/old.mp4" },
    );
    assert.deepEqual(
      emptyVideoSnapshotRetirement(
        ["https://cdn.example.test/one.mp4", "https://cdn.example.test/two.mp4"],
        [],
        null,
      ),
      { lifecycle: "reset", source: null },
    );
    assert.equal(
      emptyVideoSnapshotRetirement(
        ["https://cdn.example.test/old.mp4"],
        [{ src: "https://cdn.example.test/still-playing.mp4", blob: false }],
        null,
      ),
      null,
    );
    assert.equal(
      emptyVideoSnapshotRetirement(["https://cdn.example.test/old.mp4"], [], "pause"),
      null,
    );
  });


});
