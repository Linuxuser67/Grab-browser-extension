const assert = require("node:assert/strict");
const { test, describe, afterEach } = require("node:test");
const {
  installClosedShadowVideoSniffer,
  MIN_VISIBLE_VIDEO_PX,
  snifferChannel,
} = require("../video-page-sniffer.js");
const {
  installClosedShadowVideoBridge,
} = require("../video-sniffer-bridge.js");
const {
  normalizeClosedShadowVideoReport,
  mergeClosedShadowVideoSnapshot,
  normalizeMediaSourceUrls,
  markMediaSourceVideos,
  emptyVideoSnapshotRetirement,
  normalizeClosedShadowVideoLifecycle,
  MIN_VIDEO_PX,
} = require("../content.js");

const CHANNEL = "grab-video-response-sniffer-v1";
const activeReportBridges = [];

afterEach(() => {
  for (const bridge of activeReportBridges) bridge.dispose();
  activeReportBridges.length = 0;
  assert.equal(globalThis.__grabClosedShadowVideoBridge, undefined, "every bridge is disposed");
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

function bridgeRequestSnapshot() {
  return activeReportBridges.at(-1).requestSnapshot();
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
  test("closed-shadow and isolated-world visible-video thresholds stay in sync", () => {
    assert.equal(MIN_VISIBLE_VIDEO_PX, MIN_VIDEO_PX);
  });

  test("closed-shadow detection excludes sub-threshold players and includes the threshold", async () => {
    const page = createPage();
    const reports = [];
    assert.equal(installClosedShadowVideoSniffer(page), true);
    connectClosedShadowReportBridge(page, reports);

    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/threshold.mp4", {
      videoWidth: MIN_VIDEO_PX - 1,
      videoHeight: MIN_VIDEO_PX - 1,
      getBoundingClientRect() {
        return { width: MIN_VIDEO_PX - 1, height: MIN_VIDEO_PX - 1 };
      },
    });
    root.videos.push(video);
    root.dispatch("playing", video);
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(bridgeRequestSnapshot(), true);
    assert.deepEqual(reports.at(-1).videos, [], "a player below the shared threshold is ignored");

    video.videoWidth = MIN_VIDEO_PX;
    root.dispatch("resize", video);
    const report = await waitForReport(reports, (message) =>
      message.videos.some((entry) => entry.src === video.src)
    );
    assert.equal(report.videos.length, 1);
    assert.equal(report.videos[0].src, video.src);
  });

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

  test("the handshake never publishes a bearer secret to the page", () => {
    const page = createPage();
    const requests = [];
    // Registered before MAIN, in the capture phase: this is the earliest a
    // page listener could ever run, so it sees the raw handshake request.
    page.addEventListener("message", (event) => {
      if (event.data?.type === "closed-shadow-connect-request") requests.push(event);
    }, true);

    assert.equal(installClosedShadowVideoSniffer(page), true);
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);

    try {
      assert.equal(requests.length, 1, "the bridge asks once while MAIN is ready");
      const [request] = requests;
      assert.equal(request.data.secret, undefined, "no bearer secret travels in the request");
      assert.deepEqual(
        Object.keys(request.data).sort(),
        ["channel", "requestId", "type"],
        "the request carries only its channel, type and request id",
      );
      assert.match(request.data.requestId, /^[0-9a-f]{32}$/);
      assert.equal(request.ports.length, 1, "the channel endpoint is transferred, not published");
    } finally {
      bridge.dispose();
    }
  });

  test("the established private channel keeps using primitives captured at install", async () => {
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
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.subscribe((message) => reports.push(message));

    // Override the page-visible primitives after the private channel exists:
    // the handshake and the port wiring must keep using what they captured.
    page.MessageChannel = function (...args) {
      patchedMessageChannelCalls += 1;
      return Reflect.construct(nativeMessageChannel, args);
    };
    page.postMessage = function (data, ...args) {
      if (data && data.type === "closed-shadow-connect-request") patchedTransferPosts += 1;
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

    try {
      const root = new page.Element().attachShadow({ mode: "closed" });
      const video = makeVideo("https://cdn.example.test/captured-primitives.mp4");
      root.videos.push(video);
      root.dispatch("playing", video);

      const report = await waitForReport(reports, (message) =>
        message.videos.some((entry) => entry.src === video.src)
      );
      assert.equal(report.videos[0].src, video.src);
      assert.equal(patchedMessageChannelCalls, 0, "the private channel was created before the page override");
      assert.equal(patchedTransferPosts, 0, "the handshake was sent before the page override");
      assert.equal(patchedPortListeners, 0, "both worlds wired their port endpoints before the page override");
      assert.equal(patchedSnapshotPosts, 0, "MAIN publishes reports with the captured MessagePort method");
      assert.equal(patchedPortStarts, 0, "both ends started before the page override");
    } finally {
      FakeMessagePort.prototype.addEventListener = nativePortAddEventListener;
      FakeMessagePort.prototype.postMessage = nativePortPostMessage;
      FakeMessagePort.prototype.start = nativePortStart;
      page.MessageChannel = nativeMessageChannel;
      page.postMessage = nativeWindowPostMessage;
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

  test("a second connect request while the private channel is established is suppressed but not accepted", () => {
    const page = createPage();
    assert.equal(installClosedShadowVideoSniffer(page), true);
    snifferChannel.port = null;
    snifferChannel.portTarget = null;
    const first = new page.MessageChannel();
    page.postMessage({
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "1".repeat(32),
    }, "*", [first.port2]);
    first.port1.postMessage({ type: "port-ready", requestId: "1".repeat(32) });
    // A promoted port is established once it carried a message; a silent
    // one is treated as a dead handoff and may be replaced (see the
    // recovery test below).
    first.port1.postMessage({ type: "snapshot-request" });
    assert.strictEqual(snifferChannel.port, first.port2, "the first handoff is established");

    const visibleMessages = [];
    page.addEventListener("message", (event) => {
      if (event.data?.type === "closed-shadow-connect-request") visibleMessages.push(event.data);
    }, true);
    const second = new page.MessageChannel();
    const secondRequest = {
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "2".repeat(32),
    };
    page.postMessage(secondRequest, "*", [second.port2]);

    assert.deepEqual(visibleMessages, [], "the refused handoff is suppressed from page listeners");
    assert.strictEqual(snifferChannel.port, first.port2, "the established channel is not replaced");
    assert.equal(second.port2.closed, false, "the refused port is left for its sender to release");
    snifferChannel.port = null;
    snifferChannel.portTarget = null;
  });

  test("does not suppress page listeners for an invalid closed-shadow connect request", () => {
    const page = createPage();
    installClosedShadowVideoSniffer(page);
    const visibleMessages = [];
    page.addEventListener("message", (event) => visibleMessages.push(event.data), true);
    const channel = new page.MessageChannel();
    const forged = {
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "invalid",
    };

    page.postMessage(forged, "*", [channel.port2]);
    assert.deepEqual(visibleMessages, [forged]);
    assert.equal(channel.port2.closed, false, "an invalid request keeps its page port");
  });

  test("suppresses but does not close a page port after the private handoff completes", () => {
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
      type: "closed-shadow-connect-request",
      requestId: "0".repeat(32),
    };

    try {
      page.postMessage(forged, "*", [forgedChannel.port2]);
      assert.deepEqual(
        visibleMessages,
        [],
        "a well-formed handoff is suppressed even when the established bridge refuses it",
      );
      assert.equal(forgedChannel.port2.closed, false, "an established bridge leaves later page ports alone");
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
      // With MAIN absent nobody suppresses the request, so the page can take
      // the transferred endpoint and speak to the bridge as if it were MAIN.
      const port = event.ports && event.ports[0];
      if (!port) return;
      port.postMessage({
        channel: CHANNEL,
        type: "closed-shadow-videos",
        videos: [{
          src: "https://attacker.example/forged.mp4",
          blob: false,
          elementId: 900_000_001,
        }],
      });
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

  test("a page-supplied port is never adopted by the isolated bridge", async () => {
    const { document, createWorld } = createWorldPair();
    const pageWorld = createWorld();
    const isolatedWorld = createWorld();
    const reports = [];

    // Forged readiness hint (residual): the page sees the request and tries
    // to answer it with a port of its own, then feeds that port forged data.
    document.documentElement.setAttribute("data-grab-closed-shadow-ready", "1");
    pageWorld.addEventListener("message", (event) => {
      if (event.data?.type !== "closed-shadow-connect-request") return;
      const channel = new pageWorld.MessageChannel();
      pageWorld.postMessage(
        { channel: CHANNEL, type: "closed-shadow-port", requestId: event.data.requestId },
        "*",
        [channel.port2],
      );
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
    assert.deepEqual(
      reports,
      [],
      "the bridge only ever talks over the endpoint it created itself",
    );
  });

  test("a newer connect request supersedes a stale pending handoff", () => {
    const page = createPage();
    assert.equal(installClosedShadowVideoSniffer(page), true);
    snifferChannel.port = null;
    snifferChannel.portTarget = null;
    const stale = new page.MessageChannel();
    const fresh = new page.MessageChannel();

    page.postMessage({
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "1".repeat(32),
    }, "*", [stale.port2]);
    assert.equal(stale.port2.closed, false);

    page.postMessage({
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "2".repeat(32),
    }, "*", [fresh.port2]);
    assert.equal(stale.port2.closed, true, "the superseded pending port is closed");

    // An acknowledgement on the superseded endpoint cannot commit it.
    stale.port1.postMessage({ type: "port-ready", requestId: "1".repeat(32) });
    assert.equal(snifferChannel.port, null);

    fresh.port1.postMessage({ type: "port-ready", requestId: "2".repeat(32) });
    assert.strictEqual(snifferChannel.port, fresh.port2, "the newest request owns the channel");
  });

  test("a promoted port that never carried a message is replaced by the next handoff", () => {
    const page = createPage();
    assert.equal(installClosedShadowVideoSniffer(page), true);
    snifferChannel.port = null;
    snifferChannel.portTarget = null;

    const stale = new page.MessageChannel();
    page.postMessage({
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "1".repeat(32),
    }, "*", [stale.port2]);
    stale.port1.postMessage({ type: "port-ready", requestId: "1".repeat(32) });
    assert.strictEqual(snifferChannel.port, stale.port2, "the first handoff is promoted");

    // The bridge never received bridge-ready: it hit its ack timeout, closed
    // its endpoint and retried. MAIN's endpoint stays open but can never
    // speak again, and no message ever arrived over it.
    stale.port1.close();

    const fresh = new page.MessageChannel();
    page.postMessage({
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "2".repeat(32),
    }, "*", [fresh.port2]);
    fresh.port1.postMessage({ type: "port-ready", requestId: "2".repeat(32) });

    assert.strictEqual(snifferChannel.port, fresh.port2, "the silent dead port is replaced");
    assert.equal(stale.port2.closed, true, "MAIN released its end of the dead port");

    snifferChannel.port = null;
    snifferChannel.portTarget = null;
  });

  test("a page request never supersedes a promoted port that carried a message", () => {
    const page = createPage();
    assert.equal(installClosedShadowVideoSniffer(page), true);
    snifferChannel.port = null;
    snifferChannel.portTarget = null;

    const established = new page.MessageChannel();
    page.postMessage({
      channel: CHANNEL,
      type: "closed-shadow-connect-request",
      requestId: "3".repeat(32),
    }, "*", [established.port2]);
    established.port1.postMessage({ type: "port-ready", requestId: "3".repeat(32) });
    // The bridge's snapshot request right after the handshake proves the
    // channel is alive in both directions.
    established.port1.postMessage({ type: "snapshot-request" });
    assert.strictEqual(snifferChannel.port, established.port2);

    const forged = new page.MessageChannel();
    page.dispatchSyntheticMessage(
      { channel: CHANNEL, type: "closed-shadow-connect-request", requestId: "4".repeat(32) },
      [forged.port2],
    );
    forged.port1.postMessage({ type: "port-ready", requestId: "4".repeat(32) });

    assert.strictEqual(
      snifferChannel.port,
      established.port2,
      "an established port is never superseded by a page request",
    );
    assert.equal(forged.port2.closed, false, "the refused page port is left for its sender");

    snifferChannel.port = null;
    snifferChannel.portTarget = null;
  });

  test("a failed private port reconnects with a fresh request id", async () => {
    // Models a port whose endpoint became unusable in both directions:
    // posting on either a closed port or a closed peer throws.
    class ThrowingMessagePort extends FakeMessagePort {
      postMessage(data) {
        if (this.closed || (this.peer && this.peer.closed)) {
          throw new Error("closed MessagePort");
        }
        return super.postMessage(data);
      }
    }
    class ThrowingMessageChannel {
      constructor() {
        this.port1 = new ThrowingMessagePort();
        this.port2 = new ThrowingMessagePort();
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
      }
    }
    const page = createPage();
    page.MessagePort = ThrowingMessagePort;
    page.MessageChannel = ThrowingMessageChannel;
    const reports = [];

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

    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/reconnect.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);
    await waitForReport(reports, (message) =>
      message.videos.some((entry) => entry.src === video.src)
    );

    // MAIN loses its end of the channel; the next changed report fails and
    // releases it.
    assert.ok(snifferChannel.port, "the private channel was established");
    snifferChannel.port.close();
    video.currentSrc = "https://cdn.example.test/reconnect-b.mp4";
    video.src = video.currentSrc;
    root.dispatch("playing", video);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(snifferChannel.port, null, "MAIN released the failed port");

    // The isolated side notices on its next post and retries with a rotated id.
    bridge.requestSnapshot();
    const report = await waitForReport(reports, (message) =>
      message.videos.some((entry) => entry.src === video.src)
    );
    assert.equal(report.videos[0].src, video.src);
  });

  test("retries keep probing with backoff after the old fixed budget expires", async () => {
    const page = createPage();
    const reports = [];
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    bridge.subscribe((message) => reports.push(message));

    // MAIN is absent: the old 40 * 50 ms budget was consumed by attempts
    // that never posted a request, so it stopped retrying for good.
    await new Promise((resolve) => setTimeout(resolve, 2200));

    assert.equal(installClosedShadowVideoSniffer(page), true);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/late-observer.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);

    const report = await waitForReport(
      reports,
      (message) => message.videos.some((entry) => entry.src === video.src),
      3000,
    );
    assert.equal(report.videos[0].src, video.src);
  });

  test("an unacknowledged connect request releases its port and schedules a retry", async () => {
    const { document, createWorld } = createWorldPair();
    const isolatedWorld = createWorld();
    // Page-forged readiness hint: no MAIN-world observer is installed, so the
    // request is never acknowledged.
    document.documentElement.setAttribute("data-grab-closed-shadow-ready", "1");
    let random = 0;
    isolatedWorld.crypto = {
      getRandomValues(bytes) {
        random += 1;
        bytes.fill(random);
        return bytes;
      },
    };
    const requests = [];
    isolatedWorld.addEventListener("message", (event) => {
      if (event.data?.type === "closed-shadow-connect-request") requests.push(event.data.requestId);
    });
    const bridge = installClosedShadowVideoBridge(isolatedWorld, {
      runtime: {
        sendMessage() {},
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    assert.equal(requests.length, 1, "the bridge asks once on install");

    await new Promise((resolve) => setTimeout(resolve, 1200));

    assert.ok(requests.length >= 2, "the unacknowledged port is released and a retry is scheduled");
    assert.notEqual(requests[1], requests[0], "the retry rotates the request id");
  });

  test("dispose removes the runtime message listener it installed", () => {
    const page = createPage();
    let added = null;
    let removed = null;
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage() {},
        onMessage: {
          addListener(listener) { added = listener; },
          removeListener(listener) { removed = listener; },
        },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);
    assert.equal(typeof added, "function");

    bridge.dispose();
    assert.strictEqual(removed, added, "dispose unregisters the listener");
    assert.equal(globalThis.__grabClosedShadowVideoBridge, undefined);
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
    bridge.requestTrackListFetch("a1".repeat(16), "https://cdn.example.net/subs/huge.json");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(textCalls, 0, "the declared-oversize body is never buffered");
    assert.deepEqual(results, [
      { type: "grab-track-list-result", requestId: "a1".repeat(16), text: null },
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
    bridge.requestTrackListFetch("b2".repeat(16), "https://cdn.example.net/subs/token.json");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(results, [
      { type: "grab-track-list-result", requestId: "b2".repeat(16), text: payload },
    ]);
  });

  test("a later page request cannot replace the established MAIN-world channel", async () => {
    const page = createPage();
    const reports = [];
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

    // Once the private channel is committed, a further (even synthetic)
    // connect request with a page-owned port is ignored and left alone.
    const forgedChannel = new page.MessageChannel();
    page.dispatchSyntheticMessage(
      { channel: CHANNEL, type: "closed-shadow-connect-request", requestId: "f".repeat(32) },
      [forgedChannel.port2],
    );

    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("https://cdn.example.test/real-closed-root.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);
    const report = await waitForReport(reports, (message) =>
      message.videos.some((entry) => entry.src === video.src)
    );
    assert.equal(report.videos[0].src, video.src);
    assert.equal(forgedChannel.port2.closed, false, "the page-owned port is left alone");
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

  test("bounds and validates MediaSource object URL identities before marking blob players", () => {
    const validUrls = Array.from(
      { length: 51 },
      (_, index) => `blob:https://player.example/media-source-${index}`,
    );
    const urls = normalizeMediaSourceUrls(validUrls);
    const invalidUrls = normalizeMediaSourceUrls([
      "https://player.example/not-a-blob.m3u8",
      "not-a-url",
    ]);

    assert.equal(urls.size, 50);
    assert.equal(urls.has(validUrls[0]), true);
    assert.equal(urls.has(validUrls[49]), true);
    assert.equal(urls.has(validUrls[50]), false);
    assert.equal(invalidUrls.size, 0);

    const blobPlayers = [
      { src: null, blob: true, blobUrl: validUrls[0] },
      { src: null, blob: true, blobUrl: "blob:https://player.example/ordinary" },
      { src: "https://cdn.example/video.mp4", blob: false },
    ];
    const marked = markMediaSourceVideos(blobPlayers, urls);
    assert.equal(marked[0].mediaSource, true);
    assert.equal(marked[1].mediaSource, undefined);
    assert.equal(marked[2].mediaSource, undefined);
    assert.equal(marked[1], blobPlayers[1], "unmatched players are left unchanged");
  });

  test("retires a source-less MediaSource identity without treating it as a URL", () => {
    assert.deepEqual(
      emptyVideoSnapshotRetirement(["media-source:42"], [], null),
      { lifecycle: "reset", source: null },
    );
    assert.deepEqual(
      emptyVideoSnapshotRetirement(["webcodecs-canvas:42"], [], null),
      { lifecycle: "reset", source: null },
    );
  });

  test("reports only repeated WebCodecs VideoFrame draws to a large canvas", async () => {
    const page = createPage();
    const reports = [];
    const outputs = [];
    class FakeVideoDecoder {
      constructor(init) {
        this.output = init.output;
      }
    }
    class FakeVideoFrame {
      constructor({ codedWidth, codedHeight }) {
        this.codedWidth = codedWidth;
        this.codedHeight = codedHeight;
      }
      close() {}
    }
    class FakeCanvasRenderingContext2D {
      constructor(canvas) {
        this.canvas = canvas;
      }
      drawImage() {}
    }
    page.VideoDecoder = FakeVideoDecoder;
    page.VideoFrame = FakeVideoFrame;
    page.CanvasRenderingContext2D = FakeCanvasRenderingContext2D;

    assert.equal(installClosedShadowVideoSniffer(page), true);
    connectClosedShadowReportBridge(page, reports);

    const smallVisibleCanvas = {
      width: 640,
      height: 360,
      isConnected: true,
      getBoundingClientRect() { return { width: 80, height: 45 }; },
    };
    const smallVisibleContext = new page.CanvasRenderingContext2D(smallVisibleCanvas);
    const decoder = new page.VideoDecoder({
      output(frame) { outputs.push(frame); },
    });
    for (let index = 0; index < 3; index += 1) {
      const frame = new page.VideoFrame({ codedWidth: 640, codedHeight: 360 });
      decoder.output(frame);
      smallVisibleContext.drawImage(frame, 0, 0);
    }
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(
      reports.some((report) => report.videos.some((video) => video.webCodecsCanvas === true)),
      false,
      "a large backing store displayed below the minimum size is ignored",
    );

    const canvas = {
      width: 640,
      height: 360,
      isConnected: true,
      getBoundingClientRect() { return { width: 640, height: 360 }; },
    };
    const context = new page.CanvasRenderingContext2D(canvas);
    context.drawImage({ width: 640, height: 360 }, 0, 0);
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(
      reports.some((report) => report.videos.some((video) => video.webCodecsCanvas === true)),
      false,
      "ordinary canvas drawing is not sufficient evidence of WebCodecs playback",
    );

    for (let index = 0; index < 3; index += 1) {
      const nonVideoFrame = { codedWidth: 640, codedHeight: 360, timestamp: index };
      decoder.output(nonVideoFrame);
      context.drawImage(nonVideoFrame, 0, 0);
    }
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(
      reports.some((report) => report.videos.some((video) => video.webCodecsCanvas === true)),
      false,
      "frame-shaped objects that are not native VideoFrames are ignored",
    );

    const repeatedFrame = new page.VideoFrame({ codedWidth: 640, codedHeight: 360 });
    decoder.output(repeatedFrame);
    for (let index = 0; index < 3; index += 1) context.drawImage(repeatedFrame, 0, 0);
    await new Promise((resolve) => setTimeout(resolve, 75));
    assert.equal(
      reports.some((report) => report.videos.some((video) => video.webCodecsCanvas === true)),
      false,
      "drawing the same decoded frame repeatedly is not new playback activity",
    );

    await bridgeRequestSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      reports.at(-1).videos.some((video) => video.webCodecsCanvas === true),
      false,
      "an unrelated snapshot cannot publish a canvas before three distinct frames",
    );

    for (let index = 0; index < 3; index += 1) {
      const frame = new page.VideoFrame({ codedWidth: 640, codedHeight: 360 });
      decoder.output(frame);
      context.drawImage(frame, 0, 0);
    }

    const report = await waitForReport(reports, (next) =>
      next.videos.some((video) => video.webCodecsCanvas === true)
    );
    const player = report.videos.find((video) => video.webCodecsCanvas === true);
    assert.equal(outputs.length, 10, "the wrapped output callback forwards every decoder frame");
    assert.equal(player.src, null);
    assert.equal(player.blob, false);
    assert.ok(Number.isSafeInteger(player.elementId));
    assert.ok(Number.isSafeInteger(player.loadStartedAt));
    assert.equal(player.height, 360);
  });


  test("preserves frozen VideoDecoder init dictionaries while wrapping output", () => {
    const page = createPage();
    const outputFrames = [];
    class FakeVideoDecoder {
      constructor(init) {
        this.output = init.output;
        this.error = init.error;
      }
    }
    class FakeVideoFrame {
      constructor({ codedWidth, codedHeight }) {
        this.codedWidth = codedWidth;
        this.codedHeight = codedHeight;
      }
      close() {}
    }
    page.VideoDecoder = FakeVideoDecoder;
    page.VideoFrame = FakeVideoFrame;

    assert.equal(installClosedShadowVideoSniffer(page), true);
    connectClosedShadowReportBridge(page, []);

    const init = Object.freeze({
      output(frame) { outputFrames.push(frame); },
      error() {},
    });
    const decoder = new page.VideoDecoder(init);
    const frame = new page.VideoFrame({ codedWidth: 640, codedHeight: 360 });

    assert.doesNotThrow(() => decoder.output(frame));
    assert.deepEqual(outputFrames, [frame]);
    assert.equal(typeof decoder.error, "function");
  });

  test("reads private-field VideoDecoder error getters with the original init receiver", () => {
    const page = createPage();
    const outputFrames = [];
    const errorCallback = () => {};
    class FakeVideoDecoder {
      constructor(init) {
        this.output = init.output;
        this.error = init.error;
      }
    }
    class PrivateInit {
      #error;
      constructor() {
        this.output = (frame) => outputFrames.push(frame);
        this.#error = errorCallback;
      }
      get error() { return this.#error; }
    }
    page.VideoDecoder = FakeVideoDecoder;
    page.VideoFrame = class FakeVideoFrame {
      constructor({ codedWidth, codedHeight }) {
        this.codedWidth = codedWidth;
        this.codedHeight = codedHeight;
      }
      close() {}
    };

    assert.equal(installClosedShadowVideoSniffer(page), true);
    connectClosedShadowReportBridge(page, []);

    const init = new PrivateInit();
    const decoder = new page.VideoDecoder(init);
    const frame = new page.VideoFrame({ codedWidth: 640, codedHeight: 360 });

    assert.doesNotThrow(() => decoder.output(frame));
    assert.deepEqual(outputFrames, [frame]);
    assert.equal(decoder.error, errorCallback);
  });

  test("keeps a second WebCodecs canvas across snapshots until it reaches three distinct frames", async () => {
    const page = createPage();
    const reports = [];
    class FakeVideoDecoder {
      constructor(init) {
        this.output = init.output;
        this.error = init.error;
      }
    }
    class FakeVideoFrame {
      constructor({ codedWidth, codedHeight }) {
        this.codedWidth = codedWidth;
        this.codedHeight = codedHeight;
      }
      close() {}
    }
    class FakeCanvasRenderingContext2D {
      constructor(canvas) {
        this.canvas = canvas;
      }
      drawImage() {}
    }
    page.VideoDecoder = FakeVideoDecoder;
    page.VideoFrame = FakeVideoFrame;
    page.CanvasRenderingContext2D = FakeCanvasRenderingContext2D;

    assert.equal(installClosedShadowVideoSniffer(page), true);
    connectClosedShadowReportBridge(page, reports);

    const primaryCanvas = {
      width: 640,
      height: 360,
      isConnected: true,
      getBoundingClientRect() { return { width: 640, height: 360 }; },
    };
    const secondaryCanvas = {
      width: 640,
      height: 360,
      isConnected: true,
      getBoundingClientRect() { return { width: 640, height: 360 }; },
    };
    const primaryContext = new page.CanvasRenderingContext2D(primaryCanvas);
    const secondaryContext = new page.CanvasRenderingContext2D(secondaryCanvas);
    const decoder = new page.VideoDecoder({ output() {}, error() {} });
    const drawFrame = (context) => {
      const frame = new page.VideoFrame({ codedWidth: 640, codedHeight: 360 });
      decoder.output(frame);
      context.drawImage(frame, 0, 0);
    };

    drawFrame(secondaryContext);
    drawFrame(primaryContext);
    drawFrame(primaryContext);
    drawFrame(primaryContext);
    await waitForReport(reports, (report) =>
      report.videos.some((video) => video.webCodecsCanvas === true)
    );

    drawFrame(secondaryContext);
    drawFrame(primaryContext);
    // Force a snapshot while the secondary canvas is still below the report threshold.
    const intermediateSnapshot = waitForReport(reports);
    await bridgeRequestSnapshot();
    await intermediateSnapshot;

    drawFrame(secondaryContext);
    drawFrame(primaryContext);
    const report = await waitForReport(reports, (next) =>
      next.videos.filter((video) => video.webCodecsCanvas === true).length === 2
    );

    assert.equal(
      report.videos.filter((video) => video.webCodecsCanvas === true).length,
      2,
      "snapshots from the active canvas must not reset the second canvas draw count",
    );
  });

  test("identifies MediaSource object URLs but leaves ordinary Blob URLs unclassified", async () => {
    const page = createPage();
    const reports = [];
    class FakeMediaSource {
      addSourceBuffer() {}
      endOfStream() {}
    }
    class FakeURL extends URL {
      static createObjectURL(value) {
        return value instanceof FakeMediaSource
          ? "blob:https://player.example/media-source"
          : "blob:https://player.example/ordinary-blob";
      }
      static revokeObjectURL() {}
    }
    page.URL = FakeURL;
    page.MediaSource = FakeMediaSource;

    assert.equal(installClosedShadowVideoSniffer(page), true);
    const mediaSourceUrl = page.URL.createObjectURL(new page.MediaSource());
    const ordinaryBlobUrl = page.URL.createObjectURL({});
    connectClosedShadowReportBridge(page, reports);

    const root = new page.Element().attachShadow({ mode: "closed" });
    const mediaSourceVideo = makeVideo(mediaSourceUrl);
    const ordinaryBlobVideo = makeVideo(ordinaryBlobUrl);
    root.videos.push(mediaSourceVideo, ordinaryBlobVideo);
    root.dispatch("playing", mediaSourceVideo);
    root.dispatch("playing", ordinaryBlobVideo);
    const report = await waitForReport(reports, (next) => next.videos.length === 2);

    const mediaSourceEntry = report.videos.find((video) => video.blobUrl === mediaSourceUrl);
    const ordinaryBlobEntry = report.videos.find((video) => video.blobUrl === ordinaryBlobUrl);
    assert.equal(mediaSourceEntry.mediaSource, true);
    assert.equal(ordinaryBlobEntry.mediaSource, undefined);
  });

  test("reports and retires closed-root MediaSource srcObject players", async () => {
    const page = createPage();
    const reports = [];
    class FakeMediaSource {
      addSourceBuffer() {}
      endOfStream() {}
    }
    page.MediaSource = FakeMediaSource;
    assert.equal(installClosedShadowVideoSniffer(page), true);
    connectClosedShadowReportBridge(page, reports);

    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("", {
      currentSrc: "",
      src: "",
      srcObject: new FakeMediaSource(),
    });
    root.videos.push(video);
    root.dispatch("playing", video);
    const report = await waitForReport(reports, (next) => next.videos.length === 1);

    assert.equal(report.videos[0].mediaSource, true);
    assert.equal(report.videos[0].src, null);
    assert.equal(report.videos[0].blob, false);

    video.paused = true;
    root.dispatch("pause", video);
    const retired = await waitForReport(reports, (next) =>
      next.videos.length === 0 && next.lifecycle === "reset"
    );
    assert.deepEqual(retired.videos, []);
    assert.equal(retired.lifecycleSource, undefined, "synthetic MSE identities never cross as URLs");
  });

  test("reports closed-root MediaStream videos without inventing a media URL", async () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const video = makeVideo("", {
      currentSrc: "",
      src: "",
      srcObject: { getVideoTracks: () => [{ kind: "video" }] },
    });
    root.videos.push(video);

    root.dispatch("playing", video);
    const report = await waitForReport(reports, (next) => next.videos.length === 1);

    assert.equal(report.videos[0].mediaStream, true);
    assert.equal(report.videos[0].src, null);
    assert.equal(report.videos[0].blob, false);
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

  test("drops a closed-root source above the 2048-byte report budget", () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const base = "https://cdn.example.test/";
    const oversized = makeVideo(base + "a".repeat(2049 - base.length));
    assert.equal(new TextEncoder().encode(oversized.src).byteLength, 2049);
    root.videos.push(oversized);

    root.dispatch("playing", oversized);
    bridgeRequestSnapshot();

    assert.deepEqual(reports.at(-1).videos, [], "an oversized src is not reported");
  });

  test("drops an oversized closed-root blob source using the same UTF-8 byte budget", () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const prefix = "blob:https://player.example/";
    const oversizedAscii = makeVideo(prefix + "a".repeat(2048 - prefix.length + 1));
    const multibyte = makeVideo(prefix + "é".repeat(1100));
    // UTF-16 length alone would accept the multibyte value; UTF-8 bytes do not.
    assert.ok(multibyte.src.length <= 2048);
    assert.ok(new TextEncoder().encode(multibyte.src).byteLength > 2048);
    root.videos.push(oversizedAscii, multibyte);

    root.dispatch("playing", oversizedAscii);
    root.dispatch("playing", multibyte);
    bridgeRequestSnapshot();

    assert.deepEqual(reports.at(-1).videos, [], "oversized blob identities are not reported");
  });

  test("keeps a closed-root source exactly at the 2048-byte report budget", () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    const base = "https://cdn.example.test/";
    const exactSrc = base + "a".repeat(2048 - base.length);
    const blobPrefix = "blob:https://player.example/";
    const exactBlob = blobPrefix + "a".repeat(2048 - blobPrefix.length);
    assert.equal(new TextEncoder().encode(exactSrc).byteLength, 2048);
    assert.equal(new TextEncoder().encode(exactBlob).byteLength, 2048);
    const direct = makeVideo(exactSrc);
    const blob = makeVideo(exactBlob);
    root.videos.push(direct, blob);

    root.dispatch("playing", direct);
    root.dispatch("playing", blob);
    bridgeRequestSnapshot();

    const report = reports.at(-1);
    assert.equal(report.videos.length, 2);
    assert.ok(report.videos.some((entry) => entry.src === exactSrc));
    assert.ok(report.videos.some((entry) => entry.blobUrl === exactBlob));
  });

  test("closed-root reporting keeps using intrinsics captured at install", () => {
    const page = createPage();
    const reports = [];
    installClosedShadowVideoSniffer(page);
    connectClosedShadowReportBridge(page, reports);
    const root = new page.Element().attachShadow({ mode: "closed" });
    // Drain the report scheduled by registering the root so the next media
    // event schedules a fresh timer inside the patched window.
    bridgeRequestSnapshot();
    const video = makeVideo("https://cdn.example.test/captured-intrinsics.mp4");
    root.videos.push(video);

    const originals = {
      JSON: globalThis.JSON,
      Set: globalThis.Set,
      URL: globalThis.URL,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };
    try {
      globalThis.JSON = { ...originals.JSON, stringify() { throw new Error("patched JSON.stringify"); } };
      globalThis.Set = class { constructor() { throw new Error("patched Set"); } };
      globalThis.URL = class { constructor() { throw new Error("patched URL"); } };
      globalThis.setTimeout = () => { throw new Error("patched setTimeout"); };
      globalThis.clearTimeout = () => { throw new Error("patched clearTimeout"); };
      root.dispatch("playing", video);
      bridgeRequestSnapshot();
    } finally {
      globalThis.JSON = originals.JSON;
      globalThis.Set = originals.Set;
      globalThis.URL = originals.URL;
      globalThis.setTimeout = originals.setTimeout;
      globalThis.clearTimeout = originals.clearTimeout;
    }

    const report = reports.at(-1);
    assert.ok(report);
    assert.ok(
      report.videos.some((entry) => entry.src === video.src),
      "the snapshot was serialized and delivered without the page-patched intrinsics",
    );
  });

  test("track-list bridge decoding keeps using intrinsics captured at install", async () => {
    const streamPayload = "#EXTM3U\n";
    const streamBytes = new TextEncoder().encode(streamPayload);
    const page = createPage();
    page.fetch = async (url) => {
      if (String(url).endsWith("/stream.json")) {
        let offset = 0;
        return {
          ok: true,
          headers: { get: () => null },
          body: {
            getReader() {
              return {
                async read() {
                  if (offset >= streamBytes.length) return { done: true };
                  const value = streamBytes.subarray(offset);
                  offset = streamBytes.length;
                  return { done: false, value };
                },
                async cancel() {},
              };
            },
          },
        };
      }
      return {
        ok: true,
        headers: { get: () => null },
        body: null,
        text: async () => "hello",
      };
    };
    const results = [];
    installClosedShadowVideoSniffer(page);
    const bridge = installClosedShadowVideoBridge(page, {
      runtime: {
        sendMessage(message) { results.push(message); },
        onMessage: { addListener() {} },
      },
    });
    assert.ok(bridge);
    activeReportBridges.push(bridge);

    const originals = {
      TextDecoder: globalThis.TextDecoder,
      TextEncoder: globalThis.TextEncoder,
    };
    try {
      globalThis.TextDecoder = class { constructor() { throw new Error("patched TextDecoder"); } };
      globalThis.TextEncoder = class { constructor() { throw new Error("patched TextEncoder"); } };
      bridge.requestTrackListFetch("c3".repeat(16), "https://cdn.example.net/subs/text.json");
      bridge.requestTrackListFetch("d4".repeat(16), "https://cdn.example.net/subs/stream.json");
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      globalThis.TextDecoder = originals.TextDecoder;
      globalThis.TextEncoder = originals.TextEncoder;
    }

    const textById = new Map(results.map((result) => [result.requestId, result.text]));
    assert.equal(textById.get("c3".repeat(16)), "hello");
    assert.equal(textById.get("d4".repeat(16)), streamPayload);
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

  test("normalizes source-less WebCodecs canvas diagnostics with bounded element ids", () => {
    const normalized = normalizeClosedShadowVideoReport([
      { src: null, blob: false, webCodecsCanvas: true, elementId: 900_000_042, height: 360 },
      { src: null, blob: false, webCodecsCanvas: true, elementId: 899_999_999 },
      { src: null, blob: false, webCodecsCanvas: true },
    ]);

    assert.equal(normalized.length, 1);
    assert.equal(normalized[0].webCodecsCanvas, true);
    assert.equal(normalized[0].src, null);
    assert.equal(normalized[0].height, 360);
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
