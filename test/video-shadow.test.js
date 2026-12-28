// Shadow-root video detection tests (jsdom).
// CI installs a pinned jsdom version before running this suite.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const CONTENT_PATH = path.join(__dirname, "..", "content.js");

const { JSDOM } = require("jsdom");

describe("shadow-root video detection (jsdom)", () => {
  /// Wait for a condition instead of assuming a debounce finishes in 500 ms.
  async function waitFor(predicate, timeoutMs = 2000) {
    const deadline = performance.now() + timeoutMs;
    while (!predicate()) {
      if (performance.now() >= deadline) {
        throw new Error("Timed out waiting for shadow-root video detection");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  function loadContent(dom, closedShadowBridge = null, openOrClosedShadowRoot = null) {
    const messages = [];
    let messageListener = null;
    const chrome = {
      runtime: {
        sendMessage: (msg) => messages.push(msg),
        onMessage: { addListener: (fn) => { messageListener = fn; } },
      },
    };
    if (typeof openOrClosedShadowRoot === "function") {
      chrome.dom = { openOrClosedShadowRoot };
    }
    // content.js runs its init at load time against globals.
    const g = dom.window;
    // Simulate site autoplay: no transient user activation is present.
    Object.defineProperty(g.navigator, "userActivation", {
      configurable: true,
      value: { isActive: false },
    });
    // Fresh module per test: the init block wires listeners on load.
    delete require.cache[require.resolve(CONTENT_PATH)];
    // Keep globals set for the test duration (reports are async).
    // Node 22 also exposes a read-only global navigator, so save its property
    // descriptor and replace it explicitly instead of assigning to the getter.
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prev = {
      chrome: globalThis.chrome,
      document: globalThis.document,
      location: globalThis.location,
      closedShadowBridge: globalThis.__grabClosedShadowVideoBridge,
    };
    globalThis.chrome = chrome;
    globalThis.document = g.document;
    globalThis.location = g.location;
    globalThis.__grabClosedShadowVideoBridge = closedShadowBridge;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      enumerable: prevNavigator ? prevNavigator.enumerable : true,
      writable: true,
      value: g.navigator,
    });
    require(CONTENT_PATH);
    const cleanup = () => {
      // Install a dummy: pending debounce timers from this instance may
      // still fire after the test ends; they must not throw.
      globalThis.chrome = {
        runtime: { sendMessage: () => {}, onMessage: { addListener: () => {} } },
      };
      globalThis.document = prev.document;
      globalThis.location = prev.location;
      if (prev.closedShadowBridge === undefined) {
        delete globalThis.__grabClosedShadowVideoBridge;
      } else {
        globalThis.__grabClosedShadowVideoBridge = prev.closedShadowBridge;
      }
      if (prevNavigator) {
        Object.defineProperty(globalThis, "navigator", prevNavigator);
      } else {
        delete globalThis.navigator;
      }
    };
    return { messages, document: g.document, window: g, messageListener, cleanup };
  }

  function makeVideo(doc, { muted = false, src = "https://example.com/v.mp4" } = {}) {
    const v = doc.createElement("video");
    v.src = src;
    v.muted = muted;
    // jsdom doesn't implement media playback; fake the "started" state.
    Object.defineProperty(v, "paused", { value: false, configurable: true });
    Object.defineProperty(v, "ended", { value: false, configurable: true });
    Object.defineProperty(v, "readyState", { value: 4, configurable: true });
    Object.defineProperty(v, "videoWidth", { value: 640, configurable: true });
    Object.defineProperty(v, "videoHeight", { value: 360, configurable: true });
    return v;
  }

  test("autoplay play event in a shadow root triggers a report without user activation", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, window, messageListener, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      // Player lives inside an open shadow root, like Reddit's.
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = host.attachShadow({ mode: "open" });
      const video = makeVideo(document, { muted: false });
      root.appendChild(video);
      // Worker rescan (after sniffing a manifest) wires the shadow root.
      messageListener({ type: "grab-rescan" });
      // Play inside the shadow root: the event never leaves it, but the
      // root-level capture listener must see it and latch the video.
      video.dispatchEvent(new window.Event("play", { bubbles: false }));
      await waitFor(() => messages.some((m) => m.type === "grab-videos-detected"));
      const reports = messages.filter((m) => m.type === "grab-videos-detected");
      assert.ok(reports.length > 0, "a report was sent");
      const last = reports[reports.length - 1];
      assert.equal(last.videos.length, 1, "shadow-root video was detected");
      assert.equal(last.videos[0].src, "https://example.com/v.mp4");
      // Let the debounce timer settle before restoring globals.
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("a video in a late-mounted open shadow root is detected without rescan or interaction", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      const host = document.createElement("custom-video-player");
      const root = host.attachShadow({ mode: "open" });
      const video = makeVideo(document, { src: "https://cdn.example.com/late.mp4" });
      root.appendChild(video);
      // The player is mounted after content.js completed its initial deep scan.
      // No click, pointer event, playlist rescan, or media event is sent.
      document.body.appendChild(host);

      await waitFor(() => messages.some((message) => message.type === "grab-videos-detected"));
      const reports = messages.filter((message) => message.type === "grab-videos-detected");
      assert.ok(reports.length > 0, "mounting the host wires its open root and schedules a report");
      assert.ok(
        reports.at(-1).videos.some((entry) => entry.src === "https://cdn.example.com/late.mp4"),
        "the already-playing direct source is included",
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      cleanup();
    }
  });

  test("a new shadow-root host inside an observed root is discovered incrementally", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      const outerHost = document.createElement("custom-player-shell");
      const outerRoot = outerHost.attachShadow({ mode: "open" });
      document.body.appendChild(outerHost);
      // Let the document observer discover and begin observing the outer root.
      await new Promise((resolve) => setTimeout(resolve, 0));

      const innerHost = document.createElement("custom-video-player");
      const innerRoot = innerHost.attachShadow({ mode: "open" });
      innerRoot.appendChild(makeVideo(document, { src: "https://cdn.example.com/nested.mp4" }));
      outerRoot.appendChild(innerHost);

      await waitFor(() => messages.some((message) =>
        message.type === "grab-videos-detected" &&
        message.videos.some((entry) => entry.src === "https://cdn.example.com/nested.mp4")
      ));
      const reports = messages.filter((message) => message.type === "grab-videos-detected");
      assert.ok(
        reports.some((report) => report.videos.some((entry) => entry.src === "https://cdn.example.com/nested.mp4")),
        "the mutation observer on the outer root discovers nested open roots",
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      cleanup();
    }
  });

  test("initial scan detects a video already playing before content-script injection", () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const video = makeVideo(dom.window.document);
    dom.window.document.body.appendChild(video);
    const { messages, cleanup } = loadContent(dom);
    try {
      const report = messages.find((m) => m.type === "grab-videos-detected");
      assert.ok(report, "the initial scan reports immediately");
      assert.equal(report.videos.length, 1, "pre-existing autoplay is detected");
      assert.equal(report.videos[0].src, "https://example.com/v.mp4");
    } finally {
      cleanup();
    }
  });

  test("ordinary pointer/click events do not trigger a page-wide DOM sweep", () => {
    const dom = new JSDOM("<!DOCTYPE html><body><div id='outside'></div></body>", { url: "https://example.com/" });
    const { document, window, cleanup } = loadContent(dom);
    try {
      let wildcardQueries = 0;
      const original = document.querySelectorAll.bind(document);
      document.querySelectorAll = (selector) => {
        if (selector === "*") wildcardQueries++;
        return original(selector);
      };
      document.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true, composed: true }));
      document.dispatchEvent(new window.MouseEvent("click", { bubbles: true, composed: true }));
      assert.equal(wildcardQueries, 0, "interaction handlers should inspect the event path only");
    } finally {
      cleanup();
    }
  });

  test("batches shadow discovery and skips leaf-only additions", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { document, window, cleanup } = loadContent(dom);
    try {
      // Let the script's startup report finish before measuring mutation work.
      await new Promise((resolve) => setTimeout(resolve, 450));
      let wildcardQueries = 0;
      const original = window.Element.prototype.querySelectorAll;
      window.Element.prototype.querySelectorAll = function (selector) {
        if (selector === "*") wildcardQueries++;
        return original.call(this, selector);
      };

      for (let i = 0; i < 20; i++) {
        document.body.appendChild(document.createElement("div"));
      }
      await new Promise((resolve) => setTimeout(resolve, 450));
      assert.equal(wildcardQueries, 0, "leaf additions cannot contain nested shadow hosts");

      const subtree = document.createElement("div");
      subtree.appendChild(document.createElement("span"));
      document.body.appendChild(subtree);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(wildcardQueries, 0, "the mutation callback only queues the subtree");

      await new Promise((resolve) => setTimeout(resolve, 350));
      assert.equal(wildcardQueries, 1, "the subtree is scanned once when the batch flushes");

      wildcardQueries = 0;
      const wrapper = document.createElement("div");
      document.body.appendChild(wrapper);
      const nested = document.createElement("section");
      nested.appendChild(document.createElement("span"));
      wrapper.appendChild(nested);
      await new Promise((resolve) => setTimeout(resolve, 450));
      assert.equal(wildcardQueries, 1, "a queued ancestor covers its nested addition");
      window.Element.prototype.querySelectorAll = original;
    } finally {
      cleanup();
    }
  });

  test("a video resize event refreshes its reported decoded height", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, window, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      const video = makeVideo(document, { muted: false });
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));
      await new Promise((resolve) => setTimeout(resolve, 500));

      let reports = messages.filter((message) => message.type === "grab-videos-detected");
      assert.equal(reports.at(-1).videos[0].height, 360);

      Object.defineProperty(video, "videoHeight", { value: 720, configurable: true });
      video.dispatchEvent(new window.Event("resize", { bubbles: false }));
      await new Promise((resolve) => setTimeout(resolve, 500));

      reports = messages.filter((message) => message.type === "grab-videos-detected");
      assert.equal(reports.at(-1).videos[0].height, 720);
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      cleanup();
    }
  });

  test("closed-shadow snapshots supplied by the isolated bridge merge into content reports", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    let receiveSnapshot = null;
    let requestedSnapshot = false;
    const bridge = {
      subscribe(listener) { receiveSnapshot = listener; return () => {}; },
      requestSnapshot() { requestedSnapshot = true; return true; },
    };
    const { messages, cleanup } = loadContent(dom, bridge);
    try {
      assert.equal(requestedSnapshot, true, "content startup requests the private bridge snapshot");
      messages.length = 0;
      receiveSnapshot({
        type: "closed-shadow-videos",
        videos: [{
          src: "https://cdn.example.com/closed-root.mp4",
          blob: false,
          elementId: 900_000_001,
          height: 720,
        }],
      });

      await waitFor(() => messages.some((message) =>
        message.type === "grab-videos-detected" &&
        message.videos.some((video) => video.src === "https://cdn.example.com/closed-root.mp4")
      ));
      const report = messages.filter((message) => message.type === "grab-videos-detected").at(-1);
      assert.equal(report.videos[0].src, "https://cdn.example.com/closed-root.mp4");
      assert.equal(report.videos[0].height, 720);
    } finally {
      cleanup();
    }
  });

  test("does not inspect srcObject MediaStream or MediaSource APIs during DOM collection", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, window, cleanup } = loadContent(dom);
    let trackReads = 0;
    let sourceBufferReads = 0;
    try {
      const video = makeVideo(document, {
        muted: false,
        src: "https://example.com/current.mp4",
      });
      Object.defineProperty(video, "srcObject", {
        configurable: true,
        value: {
          getVideoTracks() {
            trackReads += 1;
            return [{ kind: "video" }];
          },
          get addSourceBuffer() {
            sourceBufferReads += 1;
            return () => {};
          },
          endOfStream() {},
        },
      });
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));
      await waitFor(() => messages.some((message) =>
        message.type === "grab-videos-detected" &&
        message.videos.some((item) => item.src === "https://example.com/current.mp4")
      ));

      const item = messages.filter((message) => message.type === "grab-videos-detected")
        .flatMap((message) => message.videos)
        .find((entry) => entry.src === "https://example.com/current.mp4");
      assert.equal(item.mediaStream, undefined);
      assert.equal(item.mediaSource, undefined);
      assert.equal(trackReads, 0);
      assert.equal(sourceBufferReads, 0);
    } finally {
      cleanup();
    }
  });

  test("light-DOM video still reports (control)", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, window, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      const video = makeVideo(document, { muted: false });
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));
      await waitFor(() => messages.some((m) => m.type === "grab-videos-detected"));
      const reports = messages.filter((m) => m.type === "grab-videos-detected");
      assert.ok(reports.length > 0, "a report was sent");
      assert.equal(reports[reports.length - 1].videos.length, 1);
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("media events do not walk every element on the page", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, window, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      let wildcardQueries = 0;
      const original = document.querySelectorAll.bind(document);
      document.querySelectorAll = (selector) => {
        if (selector === "*") wildcardQueries++;
        return original(selector);
      };
      const video = makeVideo(document, { muted: false });
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));
      await waitFor(() => messages.some((m) => m.type === "grab-videos-detected"));
      const reports = messages.filter((m) => m.type === "grab-videos-detected");
      assert.equal(wildcardQueries, 0, "a play event uses the shallow scan");
      assert.equal(reports[reports.length - 1].videos.length, 1, "the playing video is still reported");
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("pausing immediately reports no active video with a pause lifecycle", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, window, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      const video = makeVideo(document, { muted: false });
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));
      await new Promise((r) => setTimeout(r, 500));
      let reports = messages.filter((m) => m.type === "grab-videos-detected");
      assert.equal(reports[reports.length - 1].videos.length, 1, "playing video is reported");

      Object.defineProperty(video, "paused", { value: true, configurable: true });
      video.dispatchEvent(new window.Event("pause", { bubbles: false }));
      await new Promise((r) => setTimeout(r, 500));
      reports = messages.filter((m) => m.type === "grab-videos-detected");
      const last = reports[reports.length - 1];
      assert.deepEqual(last.videos, [], "paused video is no longer offered");
      assert.equal(last.replaceFrame, true, "empty pause report replaces the frame snapshot");
      assert.equal(last.lifecycle, "pause", "pause is distinct from a source reset");
      assert.equal(last.lifecycleSource, "https://example.com/v.mp4");
      assert.ok(Number.isFinite(last.lifecycleAt), "pause includes its event timestamp");
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("an emptied video emits a source-reset lifecycle", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const { messages, document, window, cleanup } = loadContent(dom);
    try {
      const video = makeVideo(document, { muted: false });
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));
      await new Promise((r) => setTimeout(r, 500));
      messages.length = 0;

      // A reset supersedes a pending pause and must carry its own later time:
      // the worker uses lifecycleAt as the cutoff for retiring sniff observations.
      const originalNow = Date.now;
      let clock = 10_000;
      Date.now = () => clock;
      try {
        video.dispatchEvent(new window.Event("pause", { bubbles: false }));
        clock = 20_000;
        video.dispatchEvent(new window.Event("emptied", { bubbles: false }));
      } finally {
        Date.now = originalNow;
      }
      const immediateReports = messages.filter((m) => m.type === "grab-videos-detected");
      assert.ok(immediateReports.length > 0, "source reset is reported synchronously");
      assert.equal(immediateReports.at(-1).lifecycle, "reset");
      assert.equal(immediateReports.at(-1).lifecycleSource, "https://example.com/v.mp4");
      assert.ok(Number.isFinite(immediateReports.at(-1).lifecycleAt), "reset includes its event timestamp");
      assert.equal(immediateReports.at(-1).lifecycleAt, 20_000, "higher-priority reset keeps the reset event time");

      await new Promise((r) => setTimeout(r, 500));
      const reports = messages.filter((m) => m.type === "grab-videos-detected");
      assert.ok(reports.length > 0, "the reset report remains observable after the debounce window");
      const last = reports.find((message) => message.lifecycle === "reset");
      assert.ok(last, "the reset lifecycle is not downgraded by the pending pause");
      assert.equal(last.replaceFrame, true);
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("native track captions ride with the frame report", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/watch" });
    const { messages, document, window, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      const video = makeVideo(document, { muted: false });
      const track = document.createElement("track");
      track.setAttribute("src", "/subs/en.vtt");
      track.setAttribute("srclang", "en");
      track.setAttribute("label", "English");
      track.setAttribute("kind", "subtitles");
      video.appendChild(track);
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));

      await waitFor(() => messages.some((m) => m.type === "grab-videos-detected" && m.captions));
      const report = messages.filter((m) => m.type === "grab-videos-detected").at(-1);
      assert.deepEqual(report.captions, [{
        url: "https://example.com/subs/en.vtt",
        srclang: "en",
        label: "English",
        kind: "subtitles",
      }], "the relative src is absolute and its language metadata travels along");
      assert.equal(report.videos.length, 1, "the playing video report carries the captions");
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("caption tracks are deduplicated by URL, bounded, and limited to caption kinds", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/watch" });
    const { messages, document, window, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      const video = makeVideo(document, { muted: false });
      const add = (attributes) => {
        const track = document.createElement("track");
        for (const [name, value] of Object.entries(attributes)) track.setAttribute(name, value);
        video.appendChild(track);
      };
      add({ src: "https://example.com/subs/en.vtt", srclang: "en" });
      add({ src: "https://example.com/subs/en.vtt", srclang: "fr" });
      add({ src: "https://cdn.example.net/subs/es.vtt", srclang: "es", kind: "captions" });
      add({ src: "https://example.com/chapters.vtt", kind: "metadata" });
      add({ src: "https://example.com/descriptions.vtt", kind: "descriptions" });
      add({ srclang: "de" });
      for (let index = 0; index < 40; index += 1) {
        add({ src: `https://example.com/subs/extra-${index}.vtt` });
      }
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));

      await waitFor(() => messages.some((m) => m.type === "grab-videos-detected" && m.captions));
      const report = messages.filter((m) => m.type === "grab-videos-detected").at(-1);
      assert.deepEqual(
        report.captions.map((caption) => caption.url),
        [
          "https://example.com/subs/en.vtt",
          "https://cdn.example.net/subs/es.vtt",
          ...Array.from({ length: 30 }, (_, index) => `https://example.com/subs/extra-${index}.vtt`),
        ],
        "duplicates collapse, non-caption kinds and empty srcs are skipped, and the list stops at 32",
      );
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("a track added after the first report triggers a new report", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/watch" });
    const { messages, document, window, cleanup } = loadContent(dom);
    try {
      const video = makeVideo(document, { muted: false });
      document.body.appendChild(video);
      video.dispatchEvent(new window.Event("play", { bubbles: false }));
      await waitFor(() => messages.some((m) => m.type === "grab-videos-detected"));
      messages.length = 0;

      const track = document.createElement("track");
      track.setAttribute("src", "https://example.com/subs/late.en.vtt");
      track.setAttribute("srclang", "en");
      video.appendChild(track);

      await waitFor(() => messages.some((m) => m.type === "grab-videos-detected" && m.captions));
      const report = messages.filter((m) => m.type === "grab-videos-detected").at(-1);
      assert.equal(report.captions[0].url, "https://example.com/subs/late.en.vtt");
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("captions are reported even when their video is not active", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/watch" });
    const { messages, document, messageListener, cleanup } = loadContent(dom);
    try {
      messages.length = 0;
      const video = makeVideo(document, { muted: true });
      Object.defineProperty(video, "paused", { value: true, configurable: true });
      const track = document.createElement("track");
      track.setAttribute("src", "https://example.com/subs/off.vtt");
      track.setAttribute("srclang", "en");
      video.appendChild(track);
      document.body.appendChild(video);

      messageListener({ type: "grab-rescan" });
      await waitFor(() => messages.some((m) => m.type === "grab-videos-detected" && m.captions));
      const report = messages.filter((m) => m.type === "grab-videos-detected").at(-1);
      assert.deepEqual(report.videos, [], "the paused video is not offered");
      assert.equal(report.captions.length, 1, "its caption track is still a handoff candidate");
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      cleanup();
    }
  });

  test("Chrome direct shadow-root enumeration discovers an already-attached closed player and tracks pause", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const document = dom.window.document;
    const host = document.createElement("x-closed-video-player");
    const root = host.attachShadow({ mode: "closed" });
    const video = makeVideo(document, { src: "https://cdn.example.com/preexisting-closed.mp4" });
    root.appendChild(video);
    document.body.appendChild(host);

    const roots = new WeakMap([[host, root]]);
    const queriedHosts = [];
    const { messages, cleanup } = loadContent(dom, null, (element) => {
      queriedHosts.push(element);
      return roots.get(element) || null;
    });
    try {
      await waitFor(() => messages.some((message) =>
        message.type === "grab-videos-detected" &&
        message.videos.some((entry) => entry.src === "https://cdn.example.com/preexisting-closed.mp4")
      ));
      assert.ok(queriedHosts.includes(host), "the extension API is queried for the custom-element host");

      Object.defineProperty(video, "paused", { value: true, configurable: true });
      video.dispatchEvent(new dom.window.Event("pause", { bubbles: false }));
      await waitFor(() => {
        const reports = messages.filter((message) => message.type === "grab-videos-detected");
        const last = reports.at(-1);
        return last && last.videos.length === 0 && last.lifecycle === "pause";
      });
      const last = messages.filter((message) => message.type === "grab-videos-detected").at(-1);
      assert.equal(last.replaceFrame, true, "pause retires the closed-root player from the menu");
      assert.equal(last.lifecycleSource, "https://cdn.example.com/preexisting-closed.mp4");
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      cleanup();
    }
  });

  test("Chrome direct shadow-root enumeration discovers a closed player mounted after startup", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const roots = new WeakMap();
    const { messages, document, cleanup } = loadContent(dom, null, (element) =>
      roots.get(element) || null
    );
    try {
      messages.length = 0;
      const host = document.createElement("x-late-closed-player");
      const root = host.attachShadow({ mode: "closed" });
      root.appendChild(makeVideo(document, {
        src: "https://cdn.example.com/late-closed.mp4",
      }));
      roots.set(host, root);
      document.body.appendChild(host);

      await waitFor(() => messages.some((message) =>
        message.type === "grab-videos-detected" &&
        message.videos.some((entry) => entry.src === "https://cdn.example.com/late-closed.mp4")
      ));
      assert.ok(
        messages.filter((message) => message.type === "grab-videos-detected").at(-1).videos
          .some((entry) => entry.src === "https://cdn.example.com/late-closed.mp4"),
        "the late closed-root player reaches the same active-video report",
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      cleanup();
    }
  });

  test("Firefox openOrClosedShadowRoot property discovers a pre-existing closed player", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body></body>", { url: "https://example.com/" });
    const document = dom.window.document;
    const host = document.createElement("x-firefox-closed-player");
    const root = host.attachShadow({ mode: "closed" });
    root.appendChild(makeVideo(document, {
      src: "https://cdn.example.com/firefox-closed.mp4",
    }));
    Object.defineProperty(host, "openOrClosedShadowRoot", {
      configurable: true,
      value: root,
    });
    document.body.appendChild(host);

    const { messages, cleanup } = loadContent(dom);
    try {
      await waitFor(() => messages.some((message) =>
        message.type === "grab-videos-detected" &&
        message.videos.some((entry) => entry.src === "https://cdn.example.com/firefox-closed.mp4")
      ));
    } finally {
      cleanup();
    }
  });

});
