const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test, describe } = require("node:test");
const { detectManifestKind, normalizeHttpUrl, installPageSniffer } = require("../video-page-sniffer.js");
const URL_CASES = JSON.parse(fs.readFileSync(
  path.join(__dirname, "fixtures", "manifest-url-candidates.json"),
  "utf8",
));

const BRIDGE_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "video-sniffer-bridge.js"),
  "utf8",
);
const CHANNEL = "grab-video-response-sniffer-v1";
const {
  normalizeClosedShadowVideoReport,
  mergeClosedShadowVideoSnapshot,
  emptyVideoSnapshotRetirement,
} = require("../content.js");

function makeClosedShadowVideo(src, overrides = {}) {
  return {
    tagName: "VIDEO",
    currentSrc: src,
    src,
    paused: false,
    ended: false,
    videoWidth: 1920,
    videoHeight: 1080,
    getBoundingClientRect() { return { width: 1920, height: 1080 }; },
    querySelectorAll() { return []; },
    getAttribute(name) {
      return name === "title" ? "Closed player video" : null;
    },
    ...overrides,
  };
}

function createClosedShadowPage() {
  const page = createPage();

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.target = null;
    }
    observe(target) {
      this.target = target;
      if (!target.mutationObservers) target.mutationObservers = [];
      target.mutationObservers.push(this);
    }
    disconnect() {
      if (this.target && this.target.mutationObservers) {
        this.target.mutationObservers = this.target.mutationObservers.filter((observer) => observer !== this);
      }
      this.target = null;
    }
    trigger(mutations) {
      if (this.target) this.callback(mutations);
    }
  }

  class FakeShadowRoot {
    constructor(host) {
      this.host = host;
      this.videos = [];
      this.listeners = new Map();
      this.mutationObservers = [];
    }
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
      return selector === "video" ? this.videos : [];
    }
    dispatch(type, target) {
      for (const listener of this.listeners.get(type) || []) {
        listener({ type, target });
      }
    }
  }

  class FakeElement {
    constructor() {
      this.isConnected = true;
      this.shadowRoot = null;
    }
    attachShadow(options) {
      const root = new FakeShadowRoot(this);
      if (options && options.mode === "open") this.shadowRoot = root;
      return root;
    }
  }

  page.Element = FakeElement;
  page.MutationObserver = FakeMutationObserver;
  page.document = { defaultView: page, mutationObservers: [] };
  return { page, FakeElement };
}

function createPage(fetchImpl = async () => new Response("", { status: 200 })) {
  const listeners = new Map();
  const page = {
    location: { href: "https://player.example/watch", origin: "https://player.example" },
    fetch: fetchImpl,
    addEventListener(type, listener) {
      const entries = listeners.get(type) || [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    postMessage(data) {
      const event = { source: page, data, origin: page.location.origin };
      for (const listener of listeners.get("message") || []) listener(event);
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  return page;
}

async function flushTasks() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("opaque manifest body signatures", () => {
  test("matches the shared extension/Grab URL candidate fixture", () => {
    for (const entry of URL_CASES.cases) {
      const candidate = normalizeHttpUrl(entry.url, {
        location: { href: "https://player.example/watch" },
      });
      assert.equal(
        candidate !== null,
        entry.extension_page_candidate,
        `${entry.name}: ${entry.url}`,
      );
    }
  });

  test("identifies HLS independently of the URL suffix and MIME", () => {
    assert.equal(detectManifestKind("\uFEFF  \n#EXTM3U\n#EXT-X-TARGETDURATION:6"), "hls");
  });

  test("identifies DASH XML after declarations and leading comments", () => {
    assert.equal(
      detectManifestKind('<?xml version="1.0"?>\n<!-- generated -->\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">'),
      "dash",
    );
  });

  test("does not recognize Smooth Streaming, SMIL or Adobe F4M", () => {
    assert.equal(detectManifestKind("<SmoothStreamingMedia MajorVersion=\"2\">"), null);
    assert.equal(detectManifestKind('<?xml version="1.0"?><smil><body>'), null);
    assert.equal(
      detectManifestKind('<manifest xmlns="http://ns.adobe.com/f4m/1.0"><media href="video"/>'),
      null,
    );
  });

  test("does not classify HTML, JSON or ordinary XML", () => {
    assert.equal(detectManifestKind("<html><body>#EXTM3U</body></html>"), null);
    assert.equal(detectManifestKind('{"playlist":"#EXTM3U"}'), null);
    assert.equal(detectManifestKind("<root><MPD/></root>"), null);
  });

  test("does not surface deprecated XML streaming formats from fetch responses", async () => {
    const legacyBodies = [
      '<SmoothStreamingMedia MajorVersion="2">',
      '<?xml version="1.0"?><smil><body>',
      '<manifest xmlns="http://ns.adobe.com/f4m/1.0"><media href="video"/>',
    ];

    for (const body of legacyBodies) {
      const page = createPage(async () => new Response(body, {
        status: 200,
        headers: { "content-type": "application/xml" },
      }));
      const candidates = [];
      page.addEventListener("message", (event) => {
        if (event.source === page && event.data && event.data.type === "candidate") {
          candidates.push(event.data);
        }
      });

      installPageSniffer(page);
      await page.fetch("https://cdn.example.com/api/opaque");
      await flushTasks();
      page.postMessage({ channel: CHANNEL, type: "ready" });
      await flushTasks();

      assert.deepEqual(candidates, []);
    }
  });
});

describe("page response observation", () => {
  test("sniffs fetch prefixes without consuming or replacing the original response", async () => {
    const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
    const originalPromise = Promise.resolve(response);
    const page = createPage(() => originalPromise);
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    const returned = page.fetch("https://cdn.example.com/api/opaque?token=abc");
    assert.strictEqual(returned, originalPromise);
    assert.strictEqual(await returned, response);
    await flushTasks();
    assert.equal(candidates.length, 0, "candidates wait until the isolated bridge is ready");

    page.postMessage({ channel: CHANNEL, type: "ready" });
    await flushTasks();
    assert.equal(response.bodyUsed, false);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].url, "https://cdn.example.com/api/opaque?token=abc");
    assert.equal(candidates[0].kind, "hls");
  });

  test("disable restores original fetch and XHR methods", () => {
    const response = new Response("#EXTM3U\\n", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
    const originalFetch = async () => response;
    const page = createPage(originalFetch);
    class FakeXhr {
      open() {}
      send() {}
    }
    page.XMLHttpRequest = FakeXhr;
    const originalOpen = FakeXhr.prototype.open;
    const originalSend = FakeXhr.prototype.send;

    assert.equal(installPageSniffer(page), true);
    assert.notStrictEqual(page.fetch, originalFetch);
    assert.notStrictEqual(FakeXhr.prototype.open, originalOpen);
    assert.notStrictEqual(FakeXhr.prototype.send, originalSend);
    page.postMessage({ channel: CHANNEL, type: "disable" });

    assert.strictEqual(page.fetch, originalFetch);
    assert.strictEqual(FakeXhr.prototype.open, originalOpen);
    assert.strictEqual(FakeXhr.prototype.send, originalSend);

    page.postMessage({ channel: CHANNEL, type: "enable" });

    assert.notStrictEqual(page.fetch, originalFetch);
    assert.notStrictEqual(FakeXhr.prototype.open, originalOpen);
    assert.notStrictEqual(FakeXhr.prototype.send, originalSend);
  });

  test("sniffs fetch requests passed a URL object when response.url is unavailable", async () => {
    const response = new Response("#EXTM3U\\n#EXT-X-TARGETDURATION:6\\n", {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
    Object.defineProperty(response, "url", { value: "" });
    const page = createPage(() => Promise.resolve(response));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    const requestUrl = new URL("https://cdn.example.com/api/fetch-object");
    await page.fetch(requestUrl);
    await flushTasks();
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await flushTasks();

    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].url, requestUrl.href);
    assert.equal(candidates[0].kind, "hls");
  });

  test("sniffs XHR GET manifests opened with a URL object", async () => {
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseText = "#EXTM3U\\n#EXT-X-TARGETDURATION:6";
        this.responseURL = "";
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "text/plain" : null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) listener.call(this);
      }
    }
    const page = createPage();
    page.XMLHttpRequest = FakeXhr;
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    const requestUrl = new URL("https://cdn.example.com/api/xhr-object");
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", requestUrl);
    xhr.send();
    await flushTasks();

    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].url, requestUrl.href);
    assert.equal(candidates[0].kind, "hls");
  });

  test("sniffs XHR manifest prefixes when the body is larger than the prefix limit", async () => {
    let responseTextReads = 0;
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseURL = "https://cdn.example.com/api/large";
        Object.defineProperty(this, "responseText", {
          get() {
            responseTextReads += 1;
            return "#EXTM3U\n#EXT-X-TARGETDURATION:6";
          },
        });
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        if (name.toLowerCase() === "content-type") return "application/octet-stream";
        if (name.toLowerCase() === "content-length") return String(16 * 1024 + 1);
        return null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) listener.call(this);
      }
    }

    const page = createPage();
    page.XMLHttpRequest = FakeXhr;
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", "https://cdn.example.com/api/large");
    xhr.send();
    await flushTasks();

    assert.equal(responseTextReads, 1, "bounded XHR inspection reads the body prefix");
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].kind, "hls");
  });

  test("skips XHR bodies above the inspection limit before reading responseText", async () => {
    const MAX_XHR_INSPECTION_BYTES = 2 * 1024 * 1024;
    let responseTextReads = 0;
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseURL = "https://cdn.example.com/api/too-large";
        Object.defineProperty(this, "responseText", {
          get() {
            responseTextReads += 1;
            return "#EXTM3U\n#EXT-X-TARGETDURATION:6";
          },
        });
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        if (name.toLowerCase() === "content-type") return "application/octet-stream";
        if (name.toLowerCase() === "content-length") return String(MAX_XHR_INSPECTION_BYTES + 1);
        return null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) listener.call(this);
      }
    }

    const page = createPage();
    page.XMLHttpRequest = FakeXhr;
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", "https://cdn.example.com/api/too-large");
    xhr.send();
    await flushTasks();

    assert.equal(responseTextReads, 0, "very large declared XHR bodies are not materialized");
    assert.deepEqual(candidates, []);
  });

  test("sniffs XHR GET manifests but ignores POST", async () => {
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseText = "#EXTM3U\n#EXT-X-TARGETDURATION:6";
        this.responseURL = "https://cdn.example.com/api/opaque";
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "application/xml" : null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) listener.call(this);
      }
    }
    const page = createPage();
    page.XMLHttpRequest = FakeXhr;
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const get = new page.XMLHttpRequest();
    get.open("GET", "https://cdn.example.com/api/opaque");
    get.send();
    const post = new page.XMLHttpRequest();
    post.open("POST", "https://cdn.example.com/api/submit");
    post.send();
    await flushTasks();

    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].kind, "hls");
    assert.equal(candidates[0].url, "https://cdn.example.com/api/opaque");
  });
});


describe("closed Shadow DOM video observation", () => {
  test("closed-root media events publish snapshots without a manual rescan", async () => {
    const { page, FakeElement } = createClosedShadowPage();
    const reports = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "closed-shadow-videos") {
        reports.push(event.data);
      }
    });
    installPageSniffer(page);
    const root = new FakeElement().attachShadow({ mode: "closed" });
    root.videos.push(makeClosedShadowVideo("https://cdn.example.com/late-video.mp4"));
    root.dispatch("playing", root.videos[0]);

    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.ok(
      reports.some((report) => report.videos.length === 1),
      "the root's capture listener reports a new active video",
    );
  });


  test("finds a closed-root video inserted before its host connects", async () => {
    const { page, FakeElement } = createClosedShadowPage();
    const reports = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "closed-shadow-videos") {
        reports.push(event.data);
      }
    });
    installPageSniffer(page);
    const host = new FakeElement();
    host.isConnected = false;
    const root = host.attachShadow({ mode: "closed" });
    const video = makeClosedShadowVideo("https://cdn.example.com/deferred.mp4");
    root.videos.push(video);

    for (const observer of root.mutationObservers) {
      observer.trigger([{ addedNodes: [video], removedNodes: [] }]);
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(reports.every((report) => report.videos.length === 0));

    host.isConnected = true;
    for (const observer of page.document.mutationObservers) {
      observer.trigger([{ addedNodes: [host], removedNodes: [] }]);
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.ok(
      reports.some((report) => report.videos.length === 1),
      "document mutations refresh roots whose hosts become connected",
    );
  });

  test("captures active videos from closed roots without replacing open-root handling", () => {
    const { page, FakeElement } = createClosedShadowPage();
    const originalAttachShadow = FakeElement.prototype.attachShadow;
    const reports = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "closed-shadow-videos") {
        reports.push(event.data);
      }
    });

    assert.equal(installPageSniffer(page), true);
    assert.notStrictEqual(FakeElement.prototype.attachShadow, originalAttachShadow);

    const closedHost = new FakeElement();
    const closedRoot = closedHost.attachShadow({ mode: "closed" });
    const directVideo = makeClosedShadowVideo("https://cdn.example.com/closed.mp4?token=abc");
    const mseVideo = makeClosedShadowVideo("blob:https://player.example/opaque-media");
    closedRoot.videos.push(directVideo, mseVideo);
    closedRoot.dispatch("playing", directVideo);
    closedRoot.dispatch("loadedmetadata", mseVideo);

    page.postMessage({ channel: CHANNEL, type: "closed-shadow-snapshot-request" });
    const report = reports.at(-1);
    assert.ok(report, "content script can request a fresh closed-root snapshot");
    assert.equal(report.videos.length, 2);
    assert.deepEqual(
      report.videos.map((video) => video.src),
      ["https://cdn.example.com/closed.mp4?token=abc", null],
    );
    assert.equal(report.videos[1].blob, true);
    assert.equal(report.videos[1].blobUrl, "blob:https://player.example/opaque-media");
    assert.ok(report.videos.every((video) =>
      Number.isSafeInteger(video.elementId) &&
      video.elementId >= 900_000_000 &&
      video.elementId <= 999_999_999
    ));

    const openHost = new FakeElement();
    const openRoot = openHost.attachShadow({ mode: "open" });
    openRoot.videos.push(makeClosedShadowVideo("https://cdn.example.com/open.mp4"));
    page.postMessage({ channel: CHANNEL, type: "closed-shadow-snapshot-request" });
    assert.equal(
      reports.at(-1).videos.length,
      2,
      "open roots are left to content.js and are not reported a second time",
    );
  });

  test("closed-root snapshots retire paused, ended and emptied videos", () => {
    const { page, FakeElement } = createClosedShadowPage();
    const reports = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "closed-shadow-videos") {
        reports.push(event.data);
      }
    });
    installPageSniffer(page);
    const root = new FakeElement().attachShadow({ mode: "closed" });
    const video = makeClosedShadowVideo("https://cdn.example.com/closed.mp4");
    root.videos.push(video);
    root.dispatch("playing", video);
    page.postMessage({ channel: CHANNEL, type: "closed-shadow-snapshot-request" });
    assert.equal(reports.at(-1).videos.length, 1);

    video.paused = true;
    root.dispatch("pause", video);
    page.postMessage({ channel: CHANNEL, type: "closed-shadow-snapshot-request" });
    assert.deepEqual(reports.at(-1).videos, []);

    video.paused = false;
    video.ended = true;
    root.dispatch("ended", video);
    page.postMessage({ channel: CHANNEL, type: "closed-shadow-snapshot-request" });
    assert.deepEqual(reports.at(-1).videos, []);
  });

  test("disable restores attachShadow and enable reinstalls the closed-root hook", () => {
    const { page, FakeElement } = createClosedShadowPage();
    const originalAttachShadow = FakeElement.prototype.attachShadow;
    installPageSniffer(page);
    const wrappedAttachShadow = FakeElement.prototype.attachShadow;
    assert.notStrictEqual(wrappedAttachShadow, originalAttachShadow);

    page.postMessage({ channel: CHANNEL, type: "disable" });
    assert.strictEqual(FakeElement.prototype.attachShadow, originalAttachShadow);

    page.postMessage({ channel: CHANNEL, type: "enable" });
    assert.notStrictEqual(FakeElement.prototype.attachShadow, originalAttachShadow);
  });
});

describe("closed Shadow DOM report validation", () => {
  test("accepts only bounded HTTP(S) and blob video candidates", () => {
    const candidates = normalizeClosedShadowVideoReport([
      {
        src: "https://cdn.example.com/video.mp4?token=abc",
        blob: false,
        elementId: 900_000_001,
        loadStartedAt: 1_700_000_000_000,
        height: 1080,
        title: "Direct video",
      },
      {
        src: null,
        blob: true,
        blobUrl: "blob:https://player.example/opaque",
        elementId: 900_000_002,
        loadStartedAt: 1_700_000_000_100,
      },
      {
        src: "https://user:secret@cdn.example.com/private.mp4",
        blob: false,
        elementId: 900_000_003,
      },
      { src: "file:///tmp/video.mp4", blob: false, elementId: 900_000_004 },
      { src: "https://cdn.example.com/video.mp4?token=abc", blob: false, elementId: 900_000_005 },
      { src: "https://cdn.example.com/invalid.mp4", blob: false, elementId: 12 },
      { src: "https://cdn.example.com/invalid.mp4", blob: false, elementId: 1_000_000_001 },
    ]);

    assert.equal(candidates.length, 2);
    assert.equal(candidates[0].src, "https://cdn.example.com/video.mp4?token=abc");
    assert.equal(candidates[0].title, "Direct video");
    assert.equal(candidates[1].blob, true);
    assert.equal(candidates[1].blobUrl, "blob:https://player.example/opaque");
  });

  test("an empty replacement snapshot retires the previous frame video", () => {
    assert.deepEqual(
      emptyVideoSnapshotRetirement(
        ["https://cdn.example.com/closed.mp4"],
        [],
        null,
      ),
      { lifecycle: "reset", source: "https://cdn.example.com/closed.mp4" },
    );
    assert.deepEqual(
      emptyVideoSnapshotRetirement(
        ["https://cdn.example.com/one.mp4", "https://cdn.example.com/two.mp4"],
        [],
        null,
      ),
      { lifecycle: "reset", source: null },
    );
    assert.equal(
      emptyVideoSnapshotRetirement(
        ["https://cdn.example.com/closed.mp4"],
        [{ src: "https://cdn.example.com/open.mp4", blob: false }],
        null,
      ),
      null,
      "remaining open-root playback keeps the frame intact",
    );
    assert.equal(
      emptyVideoSnapshotRetirement(["https://cdn.example.com/closed.mp4"], [], "pause"),
      null,
      "a real media lifecycle event retains precedence",
    );
  });

  test("merges closed-root videos into the normal frame snapshot without duplicates", () => {
    const openVideo = { src: "https://cdn.example.com/shared.mp4", blob: false };
    const closedVideos = normalizeClosedShadowVideoReport([
      { src: openVideo.src, blob: false, elementId: 900_000_001 },
      {
        src: null,
        blob: true,
        blobUrl: "blob:https://player.example/opaque",
        elementId: 900_000_002,
      },
    ]);

    const merged = mergeClosedShadowVideoSnapshot([openVideo], closedVideos);
    assert.equal(merged.length, 2);
    assert.strictEqual(merged[0], openVideo, "the ordinary DOM entry retains ownership of duplicates");
    assert.equal(merged[1].blobUrl, "blob:https://player.example/opaque");
  });
});

describe("isolated response-sniffer bridge", () => {
  test("forwards only HTTP(S) URL and approved hint metadata", () => {
    const page = createPage();
    const sent = [];
    let runtimeListener = null;
    const extension = {
      runtime: {
        onMessage: { addListener(listener) { runtimeListener = listener; } },
        sendMessage(message) {
          sent.push(message);
          return Promise.resolve();
        },
      },
    };
    new Function("window", "chrome", BRIDGE_SOURCE)(page, extension);
    page.postMessage({ channel: CHANNEL, type: "ping" });
    page.postMessage({
      channel: CHANNEL,
      type: "candidate",
      url: "https://cdn.example.com/api/opaque?token=abc",
      kind: "dash",
    });
    page.postMessage({
      channel: CHANNEL,
      type: "candidate",
      url: "https://user:pass@cdn.example.com/opaque",
      kind: "hls",
    });
    page.postMessage({
      channel: CHANNEL,
      type: "candidate",
      url: "https://cdn.example.com/opaque",
      kind: "video",
    });
    page.postMessage({
      channel: CHANNEL,
      type: "candidate",
      url: "https://cdn.example.com/opaque",
      kind: "auto",
    });

    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], {
      type: "grab-manifest-body-detected",
      url: "https://cdn.example.com/api/opaque?token=abc",
      kind: "dash",
    });

    assert.equal(typeof runtimeListener, "function");
    runtimeListener({ type: "grab-disable-video-sniffer" });
    runtimeListener({ type: "grab-enable-video-sniffer" });
    assert.equal(sent.length, 1, "enable/disable is handled locally and never forwarded to the worker");
  });
});
