const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test, describe } = require("node:test");
const {
  detectManifestKind,
  isPlaybackJsonEndpoint,
  normalizeHttpUrl,
  installPageSniffer,
  installClosedShadowVideoSniffer,
  snifferChannel,
} = require("../video-page-sniffer.js");
const URL_CASES = JSON.parse(fs.readFileSync(
  path.join(__dirname, "fixtures", "manifest-url-candidates.json"),
  "utf8",
));

const BRIDGE_SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "video-sniffer-bridge.js"),
  "utf8",
);
const CHANNEL = "grab-video-response-sniffer-v1";

function createPage(fetchImpl = async () => new Response("", { status: 200 })) {
  const listeners = new Map();
  const documentListeners = new Map();
  const documentCapture = new Map();
  const documentTarget = {
    addEventListener(type, listener, options) {
      const entries = documentListeners.get(type) || [];
      entries.push(listener);
      documentListeners.set(type, entries);
      documentCapture.set(listener, options === true);
    },
    removeEventListener(type, listener) {
      const remaining = (documentListeners.get(type) || []).filter((entry) => entry !== listener);
      if (remaining.length > 0) documentListeners.set(type, remaining);
      else documentListeners.delete(type);
      documentCapture.delete(listener);
    },
    listenerCount(type) {
      return (documentListeners.get(type) || []).length;
    },
    listenerCaptureFlags(type) {
      return (documentListeners.get(type) || []).map((listener) => documentCapture.get(listener));
    },
    dispatchEvent(type, event) {
      for (const listener of documentListeners.get(type) || []) listener(event);
    },
  };
  const page = {
    document: documentTarget,
    location: { href: "https://player.example/watch", origin: "https://player.example" },
    fetch: fetchImpl,
    addEventListener(type, listener) {
      const entries = listeners.get(type) || [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    removeEventListener(type, listener) {
      const remaining = (listeners.get(type) || []).filter((entry) => entry !== listener);
      if (remaining.length > 0) listeners.set(type, remaining);
      else listeners.delete(type);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    postMessage(data, _origin, transfer) {
      // Legacy "ready" handshake: deliver queued candidates through a
      // fake bridge port so candidate listeners observe the same events.
      if (data && data.type === "ready" && typeof snifferChannel.onPortReady === "function") {
        snifferChannel.onPortReady({
          postMessage: (message) => {
            const event = { source: page, data: message, origin: page.location.origin, isTrusted: true };
            for (const listener of listeners.get("message") || []) listener(event);
          },
        });
        return;
      }
      const event = { source: page, data, origin: page.location.origin, isTrusted: true, ports: transfer || [] };
      for (const listener of listeners.get("message") || []) listener(event);
    },
    dispatchEvent(type, event) {
      for (const listener of listeners.get(type) || []) listener(event);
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

async function waitForCandidates(candidates, expectedCount, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (candidates.length < expectedCount && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await flushTasks();
}

describe("opaque adaptive manifest discovery", () => {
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

  test("recognizes playback endpoint path tokens including player config APIs", () => {
    const target = { location: { href: "https://player.example/watch" } };
    assert.equal(
      isPlaybackJsonEndpoint("https://player.example/api/playback/session", target),
      true,
    );
    assert.equal(
      isPlaybackJsonEndpoint("https://player.example/api/account/settings", target),
      false,
    );
    assert.equal(
      isPlaybackJsonEndpoint("https://player.example/api/source", target),
      false,
    );
    assert.equal(
      isPlaybackJsonEndpoint("https://player.example/graphql", target),
      true,
    );
    assert.equal(
      isPlaybackJsonEndpoint("https://player.example/api/v1/config?client=web", target),
      true,
    );
  });

  test("discovers HLS manifests in inline player configuration on video activity", async () => {
    const page = createPage();
    const candidates = [];
    const video = { tagName: "VIDEO" };
    const script = {
      tagName: "SCRIPT",
      textContent: 'window.player = {"file":"https:\\/\\/cdn.example.com\\/master.m3u8?token=abc","segment":"https://cdn.example.com/segment.ts"};',
    };
    page.document.querySelectorAll = (selector) =>
      selector === "video" ? [video] : [script];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    page.document.dispatchEvent("playing", { target: video });
    await waitForCandidates(candidates, 1);

    assert.deepEqual(
      candidates.map(({ url, kind, source }) => ({ url, kind, source })),
      [{
        url: "https://cdn.example.com/master.m3u8?token=abc",
        kind: "hls",
        source: "page-config",
      }],
    );
    snifferChannel.onControl("disable");
  });

  test("discovers relative HLS playlist URLs in inline player configuration", async () => {
    const page = createPage();
    const candidates = [];
    const video = { tagName: "VIDEO" };
    const script = {
      tagName: "SCRIPT",
      textContent: 'window.player = {"file":"../media/master.m3u8?token=abc","segment":"./segments/0001.ts"};',
    };
    page.document.querySelectorAll = (selector) =>
      selector === "video" ? [video] : [script];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    page.document.dispatchEvent("playing", { target: video });
    await waitForCandidates(candidates, 1);

    assert.deepEqual(
      candidates.map(({ url, kind, source }) => ({ url, kind, source })),
      [{
        url: "https://player.example/media/master.m3u8?token=abc",
        kind: "hls",
        source: "page-config",
      }],
    );
    snifferChannel.onControl("disable");
  });

  test("root- and dot-relative manifests resolve, but a path's own slash is not a manifest root", async () => {
    const page = createPage();
    const candidates = [];
    const video = { tagName: "VIDEO" };
    const script = {
      tagName: "SCRIPT",
      textContent: 'window.player = {"plain":"media/plain.m3u8","root":"/hls/master.m3u8","dot":"./clips/master.m3u8","up":"../media/up.m3u8"};',
    };
    page.document.querySelectorAll = (selector) =>
      selector === "video" ? [video] : [script];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    page.document.dispatchEvent("playing", { target: video });
    await waitForCandidates(candidates, 3);

    assert.deepEqual(
      candidates.map(({ url }) => url),
      [
        "https://player.example/hls/master.m3u8",
        "https://player.example/clips/master.m3u8",
        "https://player.example/media/up.m3u8",
      ],
      "media/plain.m3u8 must not be read as /plain.m3u8",
    );
    snifferChannel.onControl("disable");
  });

  test("does not infer page-configured manifests on multi-video pages", async () => {
    const page = createPage();
    const candidates = [];
    const video = { tagName: "VIDEO" };
    const otherVideo = { tagName: "VIDEO" };
    const script = {
      tagName: "SCRIPT",
      textContent: 'window.player = {"file":"https://cdn.example.com/master.m3u8"};',
    };
    page.document.querySelectorAll = (selector) =>
      selector === "video" ? [video, otherVideo] : [script];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    page.document.dispatchEvent("playing", { target: video });
    await flushTasks();

    assert.deepEqual(candidates, []);
    snifferChannel.onControl("disable");
  });

  test("captures opaque manifest URLs exposed by HLS player APIs", async () => {
    const page = createPage();
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    class FakeHls {
      constructor() {
        this.listeners = new Map();
      }
      on(eventName, listener) {
        const listeners = this.listeners.get(eventName) || [];
        listeners.push(listener);
        this.listeners.set(eventName, listeners);
      }
      off(eventName, listener) {
        this.listeners.set(
          eventName,
          (this.listeners.get(eventName) || []).filter((candidate) => candidate !== listener),
        );
      }
      loadSource(url) {
        this.source = url;
        this.emit("manifestLoading", { url });
        return "load-source-result";
      }
      emit(eventName, data) {
        for (const listener of this.listeners.get(eventName) || []) {
          listener(eventName, data);
        }
      }
    }
    FakeHls.Events = {
      MANIFEST_LOADING: "manifestLoading",
      MANIFEST_LOADED: "manifestLoaded",
      LEVEL_LOADING: "levelLoading",
      LEVEL_LOADED: "levelLoaded",
    };

    const originalLoadSource = FakeHls.prototype.loadSource;
    // Assign after detector installation to cover lazily loaded player libraries.
    page.Hls = FakeHls;
    page.document.dispatchEvent("load", { target: { tagName: "SCRIPT" } });
    assert.notStrictEqual(FakeHls.prototype.loadSource, originalLoadSource);
    const player = new page.Hls();
    const manifestUrl = "/api/playback?session=opaque";
    const levelUrl = "https://cdn.example.com/api/quality?id=720";

    assert.equal(player.loadSource(manifestUrl), "load-source-result");
    player.emit(FakeHls.Events.LEVEL_LOADING, { url: levelUrl });
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind, source }) => ({ url, kind, source })),
      [
        {
          url: "https://player.example/api/playback?session=opaque",
          kind: "hls",
          source: "player-api",
        },
        { url: levelUrl, kind: "hls", source: "player-api" },
      ],
    );
    snifferChannel.onControl("disable");
    assert.strictEqual(FakeHls.prototype.loadSource, originalLoadSource);
    assert.equal(player.listeners.get(FakeHls.Events.MANIFEST_LOADING).length, 0);
    assert.equal(player.listeners.get(FakeHls.Events.LEVEL_LOADING).length, 0);
  });

  test("captures opaque manifest URLs supplied to DASH player APIs", async () => {
    const page = createPage();
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const dashPlayer = {
      initialize(_view, source) {
        return this;
      },
      attachSource(source) {
        return "attached";
      },
    };
    page.dashjs = {
      MediaPlayer() {
        return {
          create() {
            return dashPlayer;
          },
        };
      },
    };
    page.document.dispatchEvent("load", { target: { tagName: "SCRIPT" } });

    const player = page.dashjs.MediaPlayer().create();
    assert.strictEqual(player.initialize({}, "https://cdn.example.com/api/manifest?id=opaque"), player);
    assert.equal(player.attachSource("https://cdn.example.com/api/representation?quality=1080"), "attached");
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind, source }) => ({ url, kind, source })),
      [
        {
          url: "https://cdn.example.com/api/manifest?id=opaque",
          kind: "dash",
          source: "player-api",
        },
        {
          url: "https://cdn.example.com/api/representation?quality=1080",
          kind: "dash",
          source: "player-api",
        },
      ],
    );
  });

  test("hooking dash.js keeps MediaPlayer statics such as events and errors", async () => {
    const page = createPage();
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const events = { STREAM_INITIALIZED: "streamInitialized" };
    const errors = { MANIFEST_LOAD_ERROR: 1 };
    const dashPlayer = { initialize() { return this; } };
    function MediaPlayer() {
      return { create() { return dashPlayer; } };
    }
    MediaPlayer.events = events;
    MediaPlayer.errors = errors;
    page.dashjs = { MediaPlayer };
    page.document.dispatchEvent("load", { target: { tagName: "SCRIPT" } });

    assert.strictEqual(page.dashjs.MediaPlayer.events, events);
    assert.strictEqual(page.dashjs.MediaPlayer.errors, errors);
    assert.strictEqual(page.dashjs.MediaPlayer().create(), dashPlayer);
    snifferChannel.onControl("disable");
  });

  test("captures opaque manifest URLs from Shaka after MIME resolution", async () => {
    const page = createPage();
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const loadResult = Promise.resolve("loaded");
    class FakeShakaPlayer {
      load(source, startTime, mimeType) {
        this.mimeType = mimeType || "application/x-mpegurl";
        return loadResult;
      }
      getMimeType() {
        return this.mimeType;
      }
    }
    page.shaka = { Player: FakeShakaPlayer };
    page.document.dispatchEvent("load", { target: { tagName: "SCRIPT" } });

    const player = new page.shaka.Player();
    const source = "https://cdn.example.com/api/opaque-manifest?session=player";
    assert.strictEqual(player.load(source, null), loadResult);
    await loadResult;
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind, source: discoverySource }) => ({
        url,
        kind,
        source: discoverySource,
      })),
      [{ url: source, kind: "hls", source: "player-api" }],
    );
  });

  test("Shaka MIME resolution recognizes video/mpegurl and video/x-mpegurl as HLS", async () => {
    const page = createPage();
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    class FakeShakaPlayer {
      load(source, startTime, mimeType) {
        this.mimeType = mimeType;
        return Promise.resolve("loaded");
      }
      getMimeType() {
        return this.mimeType;
      }
    }
    page.shaka = { Player: FakeShakaPlayer };
    page.document.dispatchEvent("load", { target: { tagName: "SCRIPT" } });

    for (const [index, mime] of ["video/mpegurl", "video/x-mpegurl"].entries()) {
      const player = new page.shaka.Player();
      await player.load(`https://cdn.example.com/api/opaque-${index}`, null, mime);
      await flushTasks();
    }

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [
        { url: "https://cdn.example.com/api/opaque-0", kind: "hls" },
        { url: "https://cdn.example.com/api/opaque-1", kind: "hls" },
      ],
    );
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
  test("page-context track-list fetch accepts 256 KiB and rejects anything larger", async () => {
    const acceptedBody = "x".repeat(200 * 1024);
    const rejectedBody = "x".repeat(256 * 1024 + 1);
    const fetchCalls = [];
    const page = createPage(async (url, options) => {
      fetchCalls.push({ url, options });
      const body = String(url).includes("too-big") ? rejectedBody : acceptedBody;
      return new Response(body, {
        status: 200,
        headers: { "content-length": String(Buffer.byteLength(body)) },
      });
    });
    page.MessagePort = MessagePort;
    assert.equal(installClosedShadowVideoSniffer(page), true);
    installPageSniffer(page);

    const channel = new MessageChannel();
    try {
    const requestId = "ab".repeat(16);
    const messages = [];
    const waiters = [];
    channel.port2.addEventListener("message", (event) => {
      messages.push(event.data);
      const waiter = waiters.find((entry) => entry(event.data));
      if (waiter) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(event.data);
      }
    });
    channel.port2.start();

    const waitForMessage = (predicate) => {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const waiter = waiters.find((entry) => entry.predicate === predicate);
          if (waiter) waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error("timed out waiting for the closed-shadow track-list bridge"));
        }, 5000);
        const waiter = (message) => predicate(message);
        waiter.predicate = predicate;
        waiter.resolve = (message) => {
          clearTimeout(timer);
          resolve(message);
        };
        waiters.push(waiter);
      });
    };

    page.dispatchEvent("message", {
      source: page,
      data: {
        channel: CHANNEL,
        type: "closed-shadow-connect-request",
        requestId,
      },
      ports: [channel.port1],
      stopImmediatePropagation() {},
    });
    const bridgeReady = waitForMessage((message) => message?.type === "bridge-ready");
    channel.port2.postMessage({ type: "port-ready", requestId });
    await bridgeReady;

    const acceptedRequestId = "cd".repeat(16);
    const accepted = waitForMessage((message) =>
      message?.type === "track-list-result" && message.requestId === acceptedRequestId
    );
    channel.port2.postMessage({
      type: "fetch-track-list",
      requestId: acceptedRequestId,
      url: "https://cdn.example.com/subs/large-ok.json",
    });
    const acceptedResult = await accepted;
    assert.equal(acceptedResult.text, acceptedBody);
    assert.deepEqual(fetchCalls[0], {
      url: "https://cdn.example.com/subs/large-ok.json",
      options: { credentials: "omit", redirect: "error" },
    });

    const rejectedRequestId = "ef".repeat(16);
    const rejected = waitForMessage((message) =>
      message?.type === "track-list-result" && message.requestId === rejectedRequestId
    );
    channel.port2.postMessage({
      type: "fetch-track-list",
      requestId: rejectedRequestId,
      url: "https://cdn.example.com/subs/too-big.json",
    });
    const rejectedResult = await rejected;
    assert.equal(rejectedResult.text, null);
    } finally {
      channel.port1.close();
      channel.port2.close();
    }
  });


  function activateVideo(page) {
    const listeners = new Map();
    page.document = {
      addEventListener(type, listener) {
        const entries = listeners.get(type) || [];
        entries.push(listener);
        listeners.set(type, entries);
      },
      removeEventListener(type, listener) {
        listeners.set(type, (listeners.get(type) || []).filter((entry) => entry !== listener));
      },
    };
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    for (const listener of listeners.get("loadstart") || []) {
      listener({ target: { tagName: "VIDEO" } });
    }
  }

  test("does not inspect unrelated JSON responses during active video playback", async () => {
    const body = JSON.stringify({
      hls_url: "https://cdn.example.com/live/master.m3u8",
    });
    let cloneCalls = 0;
    const page = createPage(async () => {
      const response = new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      const nativeClone = response.clone.bind(response);
      response.clone = () => {
        cloneCalls += 1;
        return nativeClone();
      };
      return response;
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    activateVideo(page);
    const response = await page.fetch("https://player.example/api/account/settings");
    assert.equal(await response.text(), body, "the page receives the original response");
    await flushTasks();

    assert.equal(cloneCalls, 0, "unrelated JSON must not be cloned during playback");
    assert.deepEqual(candidates, []);
  });

  test("finds explicit HLS/DASH manifest URLs in a GraphQL POST response", async () => {
    const requestBody = JSON.stringify({
      operationName: "Playback",
      variables: { episodeId: "episode-1" },
    });
    const responseBody = JSON.stringify({
      data: {
        playback: {
          hls_manifest_url: "https://cdn.example.com/graphql/master",
          adaptive: {
            url: "https://cdn.example.com/graphql/stream?format=mpd",
          },
        },
      },
    });
    const page = createPage(async (_url, options) => {
      assert.equal(options.method, "POST");
      assert.equal(options.body, requestBody);
      return new Response(responseBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    const response = await page.fetch("https://player.example/graphql", {
      method: "POST",
      body: requestBody,
    });
    assert.equal(await response.text(), responseBody);
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [
        { url: "https://cdn.example.com/graphql/master", kind: "hls" },
        { url: "https://cdn.example.com/graphql/stream?format=mpd", kind: "dash" },
      ],
    );
    assert.ok(
      candidates.every((candidate) => !JSON.stringify(candidate).includes("episode-1")),
      "request body values are never forwarded as candidates",
    );
  });

  test("forwards the bounded HLS playlist prefix the player received", async () => {
    const playlist = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720",
      "v720.m3u8",
    ].join("\n");
    const page = createPage(async () =>
      new Response(playlist, {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      }));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    const url = "https://cdn.example.com/hls/master.m3u8?token=single-use";
    const response = await page.fetch(url);
    assert.equal(await response.text(), playlist, "the page still reads the whole response");
    await flushTasks();

    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].url, url);
    assert.equal(candidates[0].kind, "hls");
    assert.equal(candidates[0].playlist, playlist);
  });

  test("a URL-only candidate is upgraded when its playlist body arrives later", async () => {
    const masterUrl = "https://cdn.example.com/hls/master.m3u8";
    const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n";
    const page = createPage(async () =>
      new Response(playlist, {
        status: 200,
        headers: { "content-type": "application/vnd.apple.mpegurl" },
      }));
    const video = { tagName: "VIDEO" };
    const script = {
      tagName: "SCRIPT",
      textContent: `window.player = {"file":"${masterUrl}"};`,
    };
    page.document.querySelectorAll = (selector) =>
      selector === "video" ? [video] : [script];
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    page.document.dispatchEvent("playing", { target: video });
    await waitForCandidates(candidates, 1);
    assert.equal(candidates[0].url, masterUrl);
    assert.equal(candidates[0].playlist, undefined, "the config scan has no body yet");

    await page.fetch(masterUrl);
    await waitForCandidates(candidates, 2);
    assert.equal(candidates[1].url, masterUrl);
    assert.equal(candidates[1].playlist, playlist, "the body upgrades the earlier candidate");

    await page.fetch(masterUrl);
    await flushTasks();
    assert.equal(candidates.length, 2, "the upgraded candidate is not sent again");
    snifferChannel.onControl("disable");
  });

  test("omits playlist text when the body exceeds the prefix cap", async () => {
    for (const body of [
      "#EXTM3U\n" + "x".repeat(40 * 1024),
      // Over 16 KiB in bytes (18,000) while still under 16 KiB characters.
      "#EXTM3U\n" + "€".repeat(6000),
    ]) {
      const page = createPage(async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
        }));
      const candidates = [];
      page.addEventListener("message", (event) => {
        if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
      });
      installPageSniffer(page);
      page.postMessage({ channel: CHANNEL, type: "ready" });
      await page.fetch("https://cdn.example.com/hls/live.m3u8");
      await flushTasks();

      assert.equal(candidates.length, 1);
      assert.equal(candidates[0].kind, "hls");
      assert.equal(
        candidates[0].playlist,
        undefined,
        "a body cut at the byte cap is not captured as playlist text",
      );
      snifferChannel.onControl("disable");
    }
  });

  test("does not treat a dashboardUrl key as a DASH manifest hint", async () => {
    const responseBody = JSON.stringify({
      playback: {
        dashboardUrl: "https://cdn.example.com/account",
      },
    });
    const page = createPage(async () =>
      new Response(responseBody, {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await page.fetch("https://player.example/api/config", { method: "POST", body: "{}" });
    await flushTasks();

    assert.deepEqual(candidates, [], "dashboardUrl is not a DASH hint");
  });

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

  test("sniffs HLS playlists delivered through XHR with standard MIME types", async () => {
    for (const contentType of [
      "application/vnd.apple.mpegurl; charset=utf-8",
      "application/x-mpegurl",
    ]) {
      const url = "https://cdn.example.com/api/hls?token=opaque";
      class FakeXhr {
        constructor() {
          this.listeners = new Map();
          this.status = 200;
          this.responseType = "";
          this.responseText = "#EXTM3U";
          this.responseURL = url;
        }
        addEventListener(type, listener) {
          const entries = this.listeners.get(type) || [];
          entries.push(listener);
          this.listeners.set(type, entries);
        }
        getResponseHeader(name) {
          return name.toLowerCase() === "content-type" ? contentType : null;
        }
        open(method, requestUrl) { this.method = method; this.url = requestUrl; }
        send() {
          for (const listener of this.listeners.get("load") || []) {
            listener.call(this, {
              loaded: this.responseText.length,
              isTrusted: true,
            });
          }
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
      xhr.open("GET", url);
      xhr.send();
      await flushTasks();

      assert.equal(candidates.length, 1, contentType + " HLS response should be detected");
      assert.equal(candidates[0].url, url);
      assert.equal(candidates[0].kind, "hls");
    }
  });

  test("sniffs body-verified HLS and DASH manifests returned as ArrayBuffer XHR responses", async () => {
    const fixtures = [
      {
        url: "https://cdn.example.com/api/hls?token=opaque",
        body: "#EXTM3U\n#EXT-X-TARGETDURATION:6\n" + "x".repeat(20 * 1024),
        kind: "hls",
      },
      {
        url: "https://cdn.example.com/api/dash?token=opaque",
        body: '<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>',
        kind: "dash",
      },
    ];
    for (const fixture of fixtures) {
      class FakeXhr {
        constructor() {
          this.listeners = new Map();
          this.status = 200;
          this.responseType = "arraybuffer";
          this.response = new TextEncoder().encode(fixture.body).buffer;
          this.responseURL = fixture.url;
        }
        addEventListener(type, listener) {
          const entries = this.listeners.get(type) || [];
          entries.push(listener);
          this.listeners.set(type, entries);
        }
        getResponseHeader(name) {
          return name.toLowerCase() === "content-type" ? "application/octet-stream" : null;
        }
        get responseText() {
          throw new Error("responseText is unavailable for ArrayBuffer XHR");
        }
        open(method, requestUrl) { this.method = method; this.url = requestUrl; }
        send() {
          for (const listener of this.listeners.get("load") || []) {
            listener.call(this, {
              loaded: this.response.byteLength,
              isTrusted: true,
            });
          }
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
      xhr.open("GET", fixture.url);
      xhr.send();
      await flushTasks();

      assert.equal(candidates.length, 1, fixture.kind + " ArrayBuffer response should be detected");
      assert.equal(candidates[0].url, fixture.url);
      assert.equal(candidates[0].kind, fixture.kind);
    }
  });

  test("does not promote ArrayBuffer media fragments or animated images to manifests", async () => {
    const fixtures = [
      {
        url: "https://cdn.example.com/video/hls-480p-segment.ts",
        body: String.fromCharCode(0x47, 0x40, 0x00, 0x10) + "fragment",
        contentType: "application/octet-stream",
      },
      {
        url: "https://cdn.example.com/video/frame.mp4",
        body: String.fromCharCode(0x00, 0x00, 0x00, 0x18) + "ftypisom",
        contentType: "video/mp4",
      },
      {
        url: "https://cdn.example.com/images/preview.gif",
        body: "GIF89a",
        contentType: "image/gif",
      },
    ];
    for (const fixture of fixtures) {
      class FakeXhr {
        constructor() {
          this.listeners = new Map();
          this.status = 200;
          this.responseType = "arraybuffer";
          this.response = new TextEncoder().encode(fixture.body).buffer;
          this.responseURL = fixture.url;
        }
        addEventListener(type, listener) {
          const entries = this.listeners.get(type) || [];
          entries.push(listener);
          this.listeners.set(type, entries);
        }
        getResponseHeader(name) {
          return name.toLowerCase() === "content-type" ? fixture.contentType : null;
        }
        open(method, requestUrl) { this.method = method; this.url = requestUrl; }
        send() {
          for (const listener of this.listeners.get("load") || []) {
            listener.call(this, {
              loaded: this.response.byteLength,
              isTrusted: true,
            });
          }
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
      xhr.open("GET", fixture.url);
      xhr.send();
      await flushTasks();

      assert.deepEqual(candidates, [], fixture.url + " is not a playlist");
    }
  });

  test("sniffs DASH fetch responses with the standard manifest MIME type", async () => {
    const url = "https://cdn.example.com/api/dash?token=opaque";
    const response = new Response(
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"></MPD>',
      {
        status: 200,
        headers: { "content-type": "application/dash+xml; charset=utf-8" },
      },
    );
    const page = createPage(async () => response);
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await page.fetch(url);
    await flushTasks();

    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].url, url);
    assert.equal(candidates[0].kind, "dash");
  });

  test("requires a manifest body signature even when the response MIME is a manifest type", async () => {
    const url = "https://cdn.example.com/api/not-a-manifest.m3u8";
    const response = new Response("<html><body>not a playlist</body></html>", {
      status: 200,
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    });
    const page = createPage(async () => response);
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await page.fetch(url);
    await flushTasks();

    assert.deepEqual(candidates, []);
  });

  test("does not promote an MPEG-TS segment response to a manifest candidate", async () => {
    const url = "https://cdn.example.com/video/hls-480p-segment.ts";
    const response = new Response(String.fromCharCode(0x47, 0x40, 0x00, 0x10) + "fragment", {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
    const page = createPage(async () => response);
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await page.fetch(url);
    await flushTasks();

    assert.deepEqual(candidates, []);
  });

  test("skips fetch and XHR bodies for known media-segment URLs", async () => {
    const segmentUrls = [
      "https://cdn.example.com/video/segment-001.ts",
      "https://cdn.example.com/video/segment-002.m4s",
      "https://cdn.example.com/video/segment-003.mp4",
    ];
    let cloneCalls = 0;
    const page = createPage(async () => {
      const response = new Response("segment bytes", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
      const nativeClone = response.clone.bind(response);
      response.clone = () => {
        cloneCalls += 1;
        return nativeClone();
      };
      return response;
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    activateVideo(page);
    for (const url of segmentUrls) await page.fetch(url);
    await flushTasks();

    assert.equal(cloneCalls, 0, "media-segment fetch responses must not be cloned for inspection");
    assert.deepEqual(candidates, []);

    let responseTextReads = 0;
    class SegmentXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseURL = "https://cdn.example.com/video/segment-004.m4s";
        Object.defineProperty(this, "responseText", {
          get() {
            responseTextReads += 1;
            return "segment bytes";
          },
        });
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "application/octet-stream" : null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: 13 });
        }
      }
    }
    page.XMLHttpRequest = SegmentXhr;
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", "https://cdn.example.com/video/segment-004.m4s");
    xhr.send();
    await flushTasks();

    assert.equal(responseTextReads, 0, "media-segment XHR bodies must not be materialized for inspection");
  });

  test("skips extensionless media-segment paths before inspecting later manifests", async () => {
    const cloneCounts = new Map();
    const manifestUrl = "https://cdn.example.com/api/playback";
    const page = createPage(async (url) => {
      const body = url === manifestUrl
        ? "#EXTM3U\n#EXT-X-TARGETDURATION:6\n"
        : "opaque media segment bytes";
      const response = new Response(body, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
      const nativeClone = response.clone.bind(response);
      response.clone = () => {
        cloneCounts.set(url, (cloneCounts.get(url) || 0) + 1);
        return nativeClone();
      };
      return response;
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    activateVideo(page);
    await page.fetch("https://cdn.example.com/hls/segments/000001");
    await page.fetch("https://cdn.example.com/hls/chunk/000002");
    await page.fetch(manifestUrl);
    await flushTasks();

    assert.equal(cloneCounts.get("https://cdn.example.com/hls/segments/000001") || 0, 0);
    assert.equal(cloneCounts.get("https://cdn.example.com/hls/chunk/000002") || 0, 0);
    assert.equal(cloneCounts.get(manifestUrl), 1);
    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [{ url: manifestUrl, kind: "hls" }],
    );
  });

  test("keeps extensionless playlist names under segment directories eligible", async () => {
    const url = "https://cdn.example.com/hls/segments/playlist";
    let cloneCalls = 0;
    const page = createPage(async () => {
      const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
      const nativeClone = response.clone.bind(response);
      response.clone = () => {
        cloneCalls += 1;
        return nativeClone();
      };
      return response;
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    activateVideo(page);
    await page.fetch(url);
    await flushTasks();

    assert.equal(cloneCalls, 1);
    assert.deepEqual(
      candidates.map(({ url: candidateUrl, kind }) => ({ url: candidateUrl, kind })),
      [{ url, kind: "hls" }],
    );
  });

  test("prioritizes explicit manifest MIME types over segment-like URL suffixes", async () => {
    const url = "https://cdn.example.com/api/playlist/part-0001.m4s";
    const page = createPage(async () => new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
      status: 200,
      headers: { "content-type": "application/vnd.apple.mpegurl" },
    }));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    activateVideo(page);
    await page.fetch(url);
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url: candidateUrl, kind }) => ({ url: candidateUrl, kind })),
      [{ url, kind: "hls" }],
    );
  });

  test("samples ambiguous playback responses without retaining pending clones", async () => {
    const inspectedUrls = [];
    const page = createPage(async (url) => {
      const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
      const nativeClone = response.clone.bind(response);
      response.clone = () => {
        inspectedUrls.push(url);
        return nativeClone();
      };
      return response;
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    activateVideo(page);
    for (let index = 0; index < 12; index += 1) {
      await page.fetch("https://player.example/api/opaque/" + index);
    }
    await flushTasks();

    assert.deepEqual(
      inspectedUrls,
      ["https://player.example/api/opaque/0"],
      "only the immediately eligible response is cloned; later arrivals are dropped",
    );
  });

  test("prioritizes manifest-looking URLs over ambiguous binary sampling", async () => {
    const paths = ["master", "playlist", "manifest", "chunklist"];
    let cloneCalls = 0;
    const page = createPage(async () => {
      const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
      const nativeClone = response.clone.bind(response);
      response.clone = () => {
        cloneCalls += 1;
        return nativeClone();
      };
      return response;
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    activateVideo(page);
    for (const path of paths) {
      await page.fetch("https://cdn.example.com/api/" + path);
    }
    await flushTasks();

    assert.equal(cloneCalls, paths.length, "manifest endpoints use the manifest inspection budget");
    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      paths.map((path) => ({ url: "https://cdn.example.com/api/" + path, kind: "hls" })),
    );
  });

  test("samples ambiguous octet-stream responses without queuing", async () => {
    let cloneCalls = 0;
    const page = createPage(async () => {
      const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
      const nativeClone = response.clone.bind(response);
      response.clone = () => {
        cloneCalls += 1;
        return nativeClone();
      };
      return response;
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    activateVideo(page);
    for (let index = 0; index < 4; index += 1) {
      await page.fetch("https://player.example/api/opaque/" + index);
    }
    await flushTasks();

    assert.equal(cloneCalls, 1, "only one ambiguous response is cloned during the sampling window");
    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [{ url: "https://player.example/api/opaque/0", kind: "hls" }],
    );
  });


  test("finds XHR JSON playback objects before video start with generic MIME", async () => {
    class JsonXhr {
      constructor(index) {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "json";
        this.responseURL = "https://player.example/api/playback/session/" + index;
        this.response = {
          playback: {
            hls_url: "https://cdn.example.com/xhr/master-" + index,
          },
        };
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "application/octet-stream" : null;
      }
      get responseText() {
        throw new Error("responseText must not be read for responseType json");
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: 128 });
        }
      }
    }
    const page = createPage();
    page.XMLHttpRequest = JsonXhr;
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    for (let index = 0; index < 4; index += 1) {
      const xhr = new page.XMLHttpRequest(index);
      xhr.open("GET", xhr.responseURL);
      xhr.send();
    }
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      Array.from({ length: 4 }, (_, index) => ({
        url: "https://cdn.example.com/xhr/master-" + index,
        kind: "hls",
      })),
      "XHR JSON objects expose bounded manifest URL discovery without reading responseText",
    );
  });

  test("accepts body-verified HLS and DASH manifest suffixes without webRequest access", async () => {
    const fixtures = [
      {
        url: "https://cdn.example.com/video/master.m3u8",
        body: "#EXTM3U",
        kind: "hls",
        transport: "xhr",
      },
      {
        url: "https://cdn.example.com/video/manifest.mpd",
        body: '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>',
        kind: "dash",
        transport: "fetch",
      },
    ];
    const detected = [];

    for (const fixture of fixtures) {
      let page = createPage();
      if (fixture.transport === "xhr") {
        class FakeXhr {
          constructor() {
            this.listeners = new Map();
            this.status = 200;
            this.responseType = "";
            this.responseText = fixture.body;
            this.responseURL = fixture.url;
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
            for (const listener of this.listeners.get("load") || []) {
              listener.call(this, {
                loaded: this.responseText.length,
                isTrusted: true,
              });
            }
          }
        }
        page.XMLHttpRequest = FakeXhr;
      } else {
        const response = new Response(fixture.body, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
        page = createPage(async () => response);
      }

      page.addEventListener("message", (event) => {
        if (event.source === page && event.data && event.data.type === "candidate") {
          detected.push({ url: event.data.url, kind: event.data.kind });
        }
      });

      installPageSniffer(page);
      page.postMessage({ channel: CHANNEL, type: "ready" });
      if (fixture.transport === "xhr") {
        const xhr = new page.XMLHttpRequest();
        xhr.open("GET", fixture.url);
        xhr.send();
      } else {
        await page.fetch(fixture.url);
      }
      await flushTasks();
    }

    assert.deepEqual(
      detected,
      fixtures.map(({ url, kind }) => ({ url, kind })),
      "a verified manifest response must remain a candidate even when its URL has a standard manifest suffix",
    );
  });


  test("fetch prefix sniffing keeps using intrinsics captured at install", async () => {
    const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
    const page = createPage(() => Promise.resolve(response));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const originals = {
      TextDecoder: globalThis.TextDecoder,
      URL: globalThis.URL,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };
    try {
      globalThis.TextDecoder = class {
        constructor() { throw new Error("patched TextDecoder"); }
      };
      globalThis.URL = class {
        constructor() { throw new Error("patched URL"); }
      };
      globalThis.setTimeout = (fn, ms, ...rest) => {
        // Only the prefix-read deadline is under test; the harness's own
        // timers (flushTasks) keep working.
        if (ms === 1200) throw new Error("patched setTimeout");
        return originals.setTimeout(fn, ms, ...rest);
      };
      globalThis.clearTimeout = () => { throw new Error("patched clearTimeout"); };
      await page.fetch("https://cdn.example.com/api/opaque?token=abc");
      await flushTasks();
    } finally {
      Object.assign(globalThis, originals);
    }

    assert.equal(candidates.length, 1, "the prefix is read and normalized with captured intrinsics");
    assert.equal(candidates[0].kind, "hls");
  });

  test("fetch sniffing keeps using hook intrinsics captured at install", async () => {
    const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
    const page = createPage(() => Promise.resolve(response));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const originals = {
      reflectApply: Reflect.apply,
      Uint8Array: globalThis.Uint8Array,
      mathMin: Math.min,
    };
    try {
      // A page can replace any of these after document_start.
      Reflect.apply = () => { throw new Error("patched Reflect.apply"); };
      globalThis.Uint8Array = class {
        constructor() { throw new Error("patched Uint8Array"); }
      };
      Math.min = () => { throw new Error("patched Math.min"); };
      await page.fetch("https://cdn.example.com/api/opaque?token=abc");
      await flushTasks();
    } finally {
      Reflect.apply = originals.reflectApply;
      globalThis.Uint8Array = originals.Uint8Array;
      Math.min = originals.mathMin;
    }

    assert.equal(candidates.length, 1, "the fetch hook and prefix read used the captured intrinsics");
    assert.equal(candidates[0].kind, "hls");
  });

  test("XHR sniffing keeps using hook intrinsics captured at install", async () => {
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseText = "#EXTM3U\n#EXT-X-TARGETDURATION:6";
        this.responseURL = "https://cdn.example.com/api/xhr-opaque";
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
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { loaded: 0, isTrusted: true });
        }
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

    const originals = {
      reflectApply: Reflect.apply,
      String: globalThis.String,
    };
    try {
      Reflect.apply = () => { throw new Error("patched Reflect.apply"); };
      globalThis.String = () => { throw new Error("patched String"); };
      const xhr = new page.XMLHttpRequest();
      xhr.open("GET", "https://cdn.example.com/api/xhr-opaque");
      xhr.send();
      await flushTasks();
    } finally {
      Reflect.apply = originals.reflectApply;
      globalThis.String = originals.String;
    }

    assert.equal(candidates.length, 1, "the XHR open/send hooks used the captured Reflect.apply");
    assert.equal(candidates[0].kind, "hls");
  });

  test("the XHR progress-size guard keeps using Number.isFinite captured at install", async () => {
    const MAX_XHR_INSPECTION_BYTES = 2 * 1024 * 1024;
    let responseTextReads = 0;
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseURL = "https://cdn.example.com/api/cors-large";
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
        // Content-Length is hidden by CORS; only ProgressEvent.loaded is available.
        return null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { loaded: MAX_XHR_INSPECTION_BYTES + 1, isTrusted: true });
        }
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

    const originalIsFinite = Number.isFinite;
    try {
      Number.isFinite = () => false;
      const xhr = new page.XMLHttpRequest();
      xhr.open("GET", "https://cdn.example.com/api/cors-large");
      xhr.send();
      await flushTasks();
    } finally {
      Number.isFinite = originalIsFinite;
    }

    assert.equal(
      responseTextReads,
      0,
      "a page-patched Number.isFinite cannot discard the progress-size guard",
    );
    assert.deepEqual(candidates, []);
  });

  test("sniffs a named text playlist by body when the URL ends in playlist.txt", async () => {
    const url = "https://cdn.example.com/hls/playlist.txt?token=abc";
    // URL-only candidacy (the shared fixture contract) still rejects named
    // text endpoints; the body-verified path accepts them.
    assert.equal(
      normalizeHttpUrl(url, { location: { href: "https://player.example/watch" } }),
      null,
    );
    const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
    const page = createPage(async () => response);
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        candidates.push(event.data);
      }
    });

    installPageSniffer(page);
    await page.fetch(url);
    await flushTasks();
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await flushTasks();
    assert.equal(candidates.length, 1, "body-verified playlist.txt must candidate");
    assert.equal(candidates[0].url, url);
    assert.equal(candidates[0].kind, "hls");
  });

  test("window disable messages do not disable the page sniffer", async () => {
    const response = new Response("#EXTM3U\n", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
    const originalFetch = async () => response;
    const page = createPage(originalFetch);
    assert.equal(installPageSniffer(page), true);
    assert.notStrictEqual(page.fetch, originalFetch);
    page.postMessage({ channel: CHANNEL, type: "disable" });
    assert.notStrictEqual(
      page.fetch,
      originalFetch,
      "window control messages are ignored; control arrives over the bridge port",
    );
  });

  test("candidates travel over the bridge port, not window messages", async () => {
    const response = new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
    const page = createPage(async () => response);
    const windowCandidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data && event.data.type === "candidate") {
        windowCandidates.push(event.data);
      }
    });
    installPageSniffer(page);
    const portMessages = [];
    snifferChannel.onPortReady({ postMessage: (m) => portMessages.push(m) });
    await page.fetch("https://cdn.example.com/api/opaque?token=abc");
    await flushTasks();
    assert.equal(portMessages.length, 1);
    assert.equal(portMessages[0].url, "https://cdn.example.com/api/opaque?token=abc");
    assert.equal(portMessages[0].kind, "hls");
    assert.deepEqual(windowCandidates, []);
    assert.deepEqual(
      Object.keys(page).filter((k) => k.startsWith("__grabSniffer")),
      [],
      "no sniffer capability is exposed as a window property",
    );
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
    snifferChannel.onControl("disable");

    assert.strictEqual(page.fetch, originalFetch);
    assert.strictEqual(FakeXhr.prototype.open, originalOpen);
    assert.strictEqual(FakeXhr.prototype.send, originalSend);

    snifferChannel.onControl("enable");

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
        for (const listener of this.listeners.get("load") || []) listener.call(this, { isTrusted: true });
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

  test("a reused XHR keeps one load listener bound to its current request", async () => {
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseText = "#EXTM3U\n#EXT-X-TARGETDURATION:6";
        this.responseURL = "";
      }
      addEventListener(type, listener, options) {
        const entries = this.listeners.get(type) || [];
        entries.push({ listener, once: !!(options && options.once) });
        this.listeners.set(type, entries);
      }
      removeEventListener(type, listener) {
        const entries = (this.listeners.get(type) || []).filter(
          (entry) => entry.listener !== listener,
        );
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "text/plain" : null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {}
      fireLoad() {
        const entries = [...(this.listeners.get("load") || [])];
        this.listeners.set("load", (this.listeners.get("load") || []).filter(
          (entry) => !entry.once || !entries.includes(entry),
        ));
        for (const entry of entries) entry.listener.call(this, { isTrusted: true });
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
    xhr.open("GET", "https://cdn.example.com/api/first");
    xhr.send();
    xhr.open("GET", "https://cdn.example.com/api/second");
    xhr.send();

    assert.equal(
      (xhr.listeners.get("load") || []).length,
      1,
      "reusing the XHR does not accumulate load listeners",
    );
    xhr.responseURL = "https://cdn.example.com/api/second";
    xhr.fireLoad();
    await flushTasks();

    assert.equal(candidates.length, 1, "one load reports one candidate");
    assert.equal(candidates[0].url, "https://cdn.example.com/api/second");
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
        for (const listener of this.listeners.get("load") || []) listener.call(this, { isTrusted: true });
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
        for (const listener of this.listeners.get("load") || []) listener.call(this, { isTrusted: true });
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

  test("skips oversized cross-origin XHR bodies using ProgressEvent.loaded when Content-Length is hidden", async () => {
    const MAX_XHR_INSPECTION_BYTES = 2 * 1024 * 1024;
    let responseTextReads = 0;
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseURL = "https://cdn.example.com/api/cors-large";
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
        // Content-Length is not CORS-safelisted and this server does not expose it.
        return null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { loaded: MAX_XHR_INSPECTION_BYTES + 1, isTrusted: true });
        }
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
    xhr.open("GET", "https://cdn.example.com/api/cors-large");
    xhr.send();
    await flushTasks();

    assert.equal(responseTextReads, 0, "oversized CORS XHR bodies are rejected before responseText is materialized");
    assert.deepEqual(candidates, []);
  });

  test("ignores synthetic XHR load events before reading responseText", async () => {
    let responseTextReads = 0;
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseURL = "https://cdn.example.com/api/cors-large";
        Object.defineProperty(this, "responseText", {
          get() {
            responseTextReads += 1;
            return "synthetic response";
          },
        });
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      dispatchEvent(event) {
        for (const listener of this.listeners.get(event.type) || []) {
          listener.call(this, event);
        }
        return true;
      }
      getResponseHeader(name) {
        if (name.toLowerCase() === "content-type") return "application/octet-stream";
        return null;
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        this.dispatchEvent({ type: "load", loaded: 0, isTrusted: false });
      }
    }

    const page = createPage();
    page.XMLHttpRequest = FakeXhr;
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", "https://cdn.example.com/api/cors-large");
    xhr.send();
    await flushTasks();

    assert.equal(
      responseTextReads,
      0,
      "page-dispatched load events must not bypass the native progress-size check",
    );
  });

  test("sniffs XHR GET and POST manifest responses", async () => {
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        if (name.toLowerCase() === "content-type") {
          return this.method === "POST" ? "application/dash+xml" : "application/xml";
        }
        return null;
      }
      open(method, url) {
        this.method = method;
        this.url = url;
        this.responseURL = url;
        this.responseText = method === "POST"
          ? '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>'
          : "#EXTM3U\\n#EXT-X-TARGETDURATION:6";
      }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: this.responseText.length });
        }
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
    post.open("POST", "https://player.example/graphql");
    post.send();
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [
        { url: "https://cdn.example.com/api/opaque", kind: "hls" },
        { url: "https://player.example/graphql", kind: "dash" },
      ],
    );
  });
});

describe("isolated response-sniffer bridge", () => {
  test("window candidate messages are not forwarded to the worker", () => {
    const page = createPage();
    const sent = [];
    const extension = {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage(message) {
          sent.push(message);
          return Promise.resolve();
        },
      },
    };
    new Function("window", "chrome", BRIDGE_SOURCE)(page, extension);
    page.postMessage({
      channel: CHANNEL,
      type: "candidate",
      url: "https://cdn.example.com/api/opaque?token=abc",
      kind: "dash",
    });
    assert.deepEqual(sent, [], "candidates arrive over the bridge port only");
  });

  test("forwards only HTTP(S) URL and approved hint metadata", () => {
    const page = createPage();
    page.document = {
      documentElement: { getAttribute: () => "1", setAttribute() {}, removeAttribute() {} },
    };
    page.crypto = {
      getRandomValues: (arr) => {
        for (let i = 0; i < arr.length; i++) arr[i] = i + 1;
        return arr;
      },
    };
    page.MessageChannel = class {
      constructor() {
        const makePort = () => ({
          listeners: [],
          peer: null,
          addEventListener(type, listener) {
            if (type === "message") this.listeners.push(listener);
          },
          postMessage(message) {
            for (const listener of this.peer.listeners) listener({ data: message });
          },
          start() {},
          close() {},
        });
        this.port1 = makePort();
        this.port2 = makePort();
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
      }
    };
    const sent = [];
    let runtimeListener = null;
    let connectRequest = null;
    let bridgePort = null;
    const bridgeReceived = [];
    page.addEventListener("message", (event) => {
      if (event.data?.type !== "closed-shadow-connect-request" || connectRequest) return;
      connectRequest = event.data;
      bridgePort = event.ports[0];
      bridgePort.addEventListener("message", (portEvent) => bridgeReceived.push(portEvent.data));
    });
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
    try {
      assert.ok(connectRequest, "bridge broadcasts its handshake on install");
      assert.equal(connectRequest.secret, undefined, "the handshake carries no bearer secret");
      assert.ok(bridgePort, "the handshake transfers the bridge endpoint");

      // Deliver candidates over the transferred port (window messages are ignored).
      const deliver = (data) => bridgePort.postMessage(data);
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/api/opaque?token=abc",
        kind: "dash",
      });
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/api/player-source?token=opaque",
        kind: "hls",
        source: "player-api",
      });
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/master.m3u8?token=page-config",
        kind: "hls",
        source: "page-config",
      });
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/api/untrusted-source",
        kind: "hls",
        source: "arbitrary",
      });
      deliver({
        type: "candidate",
        url: "https://user:pass@cdn.example.com/opaque",
        kind: "hls",
      });
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/opaque",
        kind: "video",
      });
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/opaque",
        kind: "auto",
      });

      assert.equal(sent.length, 3);
      assert.deepEqual(sent[0], {
        type: "grab-manifest-body-detected",
        url: "https://cdn.example.com/api/opaque?token=abc",
        kind: "dash",
      });
      assert.deepEqual(sent[1], {
        type: "grab-manifest-body-detected",
        url: "https://cdn.example.com/api/player-source?token=opaque",
        kind: "hls",
        source: "player-api",
      });
      assert.deepEqual(sent[2], {
        type: "grab-manifest-body-detected",
        url: "https://cdn.example.com/master.m3u8?token=page-config",
        kind: "hls",
        source: "page-config",
      });

      assert.equal(typeof runtimeListener, "function");
      runtimeListener({ type: "grab-disable-video-sniffer" });
      runtimeListener({ type: "grab-enable-video-sniffer" });
      assert.ok(
        bridgeReceived.some((m) => m.type === "disable"),
        "disable is forwarded over the port",
      );
      assert.ok(
        bridgeReceived.some((m) => m.type === "enable"),
        "enable is forwarded over the port",
      );
      assert.equal(sent.length, 3, "enable/disable is handled locally and never forwarded to the worker");
    } finally {
      globalThis.__grabClosedShadowVideoBridge?.dispose();
    }
  });

  test("forwards a bounded HLS playlist prefix and drops malformed ones", () => {
    const page = createPage();
    page.document = {
      documentElement: { getAttribute: () => "1", setAttribute() {}, removeAttribute() {} },
    };
    page.crypto = { getRandomValues: (arr) => arr };
    page.MessageChannel = class {
      constructor() {
        const makePort = () => ({
          listeners: [],
          peer: null,
          addEventListener(type, listener) {
            if (type === "message") this.listeners.push(listener);
          },
          postMessage(message) {
            for (const listener of this.peer.listeners) listener({ data: message });
          },
          start() {},
          close() {},
        });
        this.port1 = makePort();
        this.port2 = makePort();
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
      }
    };
    const sent = [];
    let bridgePort = null;
    page.addEventListener("message", (event) => {
      if (event.data?.type === "closed-shadow-connect-request" && !bridgePort) {
        bridgePort = event.ports[0];
      }
    });
    const extension = {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage(message) {
          sent.push(message);
          return Promise.resolve();
        },
      },
    };
    new Function("window", "chrome", BRIDGE_SOURCE)(page, extension);
    try {
      const deliver = (data) => bridgePort.postMessage(data);
      const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=640x360\nv360.m3u8\n";
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/hls/master.m3u8",
        kind: "hls",
        playlist: master,
      });
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/hls/master-bad.m3u8",
        kind: "hls",
        playlist: "not a playlist",
      });
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/hls/master-huge.m3u8",
        kind: "hls",
        playlist: "#EXTM3U\n" + "x".repeat(16 * 1024),
      });
      deliver({
        type: "candidate",
        url: "https://cdn.example.com/dash/manifest.mpd",
        kind: "dash",
        playlist: "#EXTM3U\n",
      });

      assert.equal(sent.length, 4);
      assert.equal(sent[0].playlist, master, "the playlist text travels with its candidate");
      assert.equal(sent[1].playlist, undefined, "a non-#EXTM3U body is dropped");
      assert.equal(sent[2].playlist, undefined, "oversized text is dropped");
      assert.equal(sent[3].playlist, undefined, "only HLS candidates may carry playlist text");
    } finally {
      globalThis.__grabClosedShadowVideoBridge?.dispose();
    }
  });
});


describe("JSON response bodies are not inspected", () => {
  test("does not inspect unrelated Fetch JSON without video activity", async () => {
    let cloneCalls = 0;
    const body = JSON.stringify({
      playback: { hls_url: "https://cdn.example.com/live/master.m3u8" },
    });
    const page = createPage(async () => {
      const response = new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
      const nativeClone = response.clone.bind(response);
      response.clone = () => {
        cloneCalls += 1;
        return nativeClone();
      };
      return response;
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    const response = await page.fetch("https://player.example/api/account/settings");
    assert.equal(await response.text(), body, "the page receives the unmodified response");
    await flushTasks();

    assert.equal(cloneCalls, 0);
    assert.deepEqual(candidates, []);
  });

  test("does not read XHR JSON from unrelated endpoints without video activity", async () => {
    let responseReads = 0;
    class JsonXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "json";
        this.responseURL = "https://player.example/api/account/settings";
        Object.defineProperty(this, "response", {
          get() {
            responseReads += 1;
            return { hls_url: "https://cdn.example.com/live/master.m3u8" };
          },
        });
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "application/json" : null;
      }
      get responseText() {
        throw new Error("JSON XHR must not materialize responseText");
      }
      open() {}
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: 128 });
        }
      }
    }
    const page = createPage();
    page.XMLHttpRequest = JsonXhr;
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", "https://player.example/api/account/settings");
    xhr.send();
    await flushTasks();

    assert.equal(responseReads, 0);
  });
});

describe("response inspection stays limited to manifest evidence", () => {
  async function candidatesFor(body, contentType, url = "https://player.example/api/opaque") {
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": contentType },
    }));
    const found = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") found.push(event.data.url);
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await page.fetch(url);
    await flushTasks();
    return found;
  }

  const HLS = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n";
  const HLS_URL = "https://cdn.example.com/v/master.m3u8";

  test("keeps explicit manifest MIME detection", async () => {
    assert.deepEqual(
      await candidatesFor(HLS, "application/vnd.apple.mpegurl"),
      ["https://player.example/api/opaque"],
    );
    assert.deepEqual(
      await candidatesFor(
        '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>',
        "application/dash+xml",
      ),
      ["https://player.example/api/opaque"],
    );
  });

  test("inspects HTML and JavaScript prefixes but not unrelated response types", async () => {
    const contentTypes = [
      "text/html",
      "text/css",
      "text/javascript",
      "application/javascript",
      "application/x-javascript",
      "application/xhtml+xml",
      "multipart/mixed; boundary=grab-boundary",
      "video/mp2t",
      "application/wasm",
      "application/pdf",
      "image/jpeg",
      "application/x-protobuf",
      "foo/bar",
    ];
    const textManifestTypes = new Set([
      "text/html",
      "text/javascript",
      "application/javascript",
      "application/x-javascript",
    ]);

    for (let index = 0; index < contentTypes.length; index += 1) {
      const contentType = contentTypes[index];
      let cloneCalls = 0;
      const page = createPage(async () => {
        const response = new Response(HLS, {
          status: 200,
          headers: { "content-type": contentType },
        });
        const nativeClone = response.clone.bind(response);
        response.clone = () => {
          cloneCalls += 1;
          return nativeClone();
        };
        return response;
      });
      const candidates = [];
      page.addEventListener("message", (event) => {
        if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
      });

      installPageSniffer(page);
      page.postMessage({ channel: CHANNEL, type: "ready" });
      await page.fetch("https://player.example/api/unrelated/" + index);
      await flushTasks();

      const expectedInspection = textManifestTypes.has(contentType);
      assert.equal(
        cloneCalls,
        expectedInspection ? 1 : 0,
        contentType + " must use only its assigned inspection class",
      );
      assert.equal(
        candidates.length,
        expectedInspection ? 1 : 0,
        contentType + " must only report a start-of-body manifest signature",
      );
    }
  });

  test("does not inspect even small JSON manifest payloads", async () => {
    assert.deepEqual(
      await candidatesFor(JSON.stringify({
        playback: { hls_url: HLS_URL },
        thumbnail: { url: "https://cdn.example.com/poster.jpg" },
      }), "application/json"),
      [],
    );
  });

  test("does not scan large JSON playback payloads", async () => {
    const body = JSON.stringify({
      pad: "a".repeat(100 * 1024),
      hls_url: HLS_URL,
    });
    assert.ok(Buffer.byteLength(body) > 16 * 1024);
    assert.deepEqual(await candidatesFor(body, "application/json"), []);
  });

  test("does not scan arbitrary JSON string values or Base64 wrappers", async () => {
    const encoded = Buffer.from(HLS_URL, "utf8").toString("base64");
    assert.deepEqual(
      await candidatesFor(JSON.stringify({
        alternate: HLS_URL,
        opaque: encoded,
      }), "application/json"),
      [],
    );
  });

  test("does not decode Base64 playlist bodies or parse multipart bodies", async () => {
    const encoded = Buffer.from(HLS, "utf8").toString("base64");
    assert.deepEqual(await candidatesFor(encoded, "text/plain"), []);

    const multipart = [
      "--grab-boundary",
      "Content-Type: application/octet-stream",
      "",
      HLS,
      "--grab-boundary--",
      "",
    ].join("\r\n");
    assert.deepEqual(
      await candidatesFor(multipart, "multipart/mixed; boundary=grab-boundary"),
      [],
    );
  });

  test("does not materialize XHR Blob response bodies", async () => {
    let responseReads = 0;
    class BlobXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "blob";
        this.responseURL = "https://player.example/api/blob";
        Object.defineProperty(this, "response", {
          get() {
            responseReads += 1;
            return new Blob([HLS]);
          },
        });
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "application/octet-stream" : null;
      }
      open() {}
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: HLS.length });
        }
      }
    }

    const page = createPage();
    page.XMLHttpRequest = BlobXhr;
    installPageSniffer(page);
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", "https://player.example/api/blob");
    xhr.send();
    await flushTasks();

    assert.equal(responseReads, 0);
  });
});


describe("adaptive player API observation", () => {
  test("observes script load boundaries without changing player globals", () => {
    class FakeHls {
      static Events = {
        MANIFEST_LOADING: "manifestLoading",
        LEVEL_LOADING: "levelLoading",
        DESTROYING: "destroying",
      };
      on() {}
      off() {}
    }
    const page = createPage();
    page.Hls = FakeHls;

    installPageSniffer(page);

    assert.strictEqual(page.Hls, FakeHls);
    assert.equal(page.document.listenerCount("load"), 1);
    assert.deepEqual(page.document.listenerCaptureFlags("load"), [true]);
    assert.equal(page.document.listenerCount("DOMContentLoaded"), 1);
    snifferChannel.onControl("disable");
    assert.equal(page.document.listenerCount("load"), 0);
    assert.equal(page.document.listenerCount("DOMContentLoaded"), 0);
  });
});


describe("page-wide discovery instrumentation stays disabled", () => {
  test("does not wrap page APIs, observe the whole document or enumerate Resource Timing", () => {
    const page = createPage();
    page.JSON = { parse: JSON.parse };
    page.atob = globalThis.atob;
    class PageTextDecoder extends TextDecoder {}
    Object.defineProperty(PageTextDecoder.prototype, "decode", {
      configurable: true,
      writable: true,
      value: TextDecoder.prototype.decode,
    });
    page.TextDecoder = PageTextDecoder;

    let observerCount = 0;
    page.MutationObserver = class {
      constructor() { observerCount += 1; }
      observe() { observerCount += 1; }
    };
    let resourceTimingReads = 0;
    page.performance = {
      getEntriesByType() {
        resourceTimingReads += 1;
        return [];
      },
      now() { return 0; },
    };
    let navigationListeners = 0;
    page.navigation = {
      addEventListener() { navigationListeners += 1; },
      removeEventListener() { navigationListeners -= 1; },
    };
    let inlineScriptScans = 0;
    page.document.querySelectorAll = () => {
      inlineScriptScans += 1;
      return [];
    };

    const originals = {
      parse: page.JSON.parse,
      atob: page.atob,
      decode: page.TextDecoder.prototype.decode,
    };

    installPageSniffer(page);

    assert.strictEqual(page.JSON.parse, originals.parse);
    assert.strictEqual(page.atob, originals.atob);
    assert.strictEqual(page.TextDecoder.prototype.decode, originals.decode);
    assert.equal(observerCount, 0);
    assert.equal(resourceTimingReads, 0);
    assert.equal(navigationListeners, 0);
    assert.equal(inlineScriptScans, 0);

    snifferChannel.onControl("disable");
  });
});


describe("manifests served as HTML or JavaScript", () => {
  async function detect(contentType, body) {
    const page = createPage(async () => new Response(body, {
      status: 200, headers: { "content-type": contentType },
    }));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });
    installPageSniffer(page);
    await page.fetch("https://cdn.example.com/api/opaque");
    await flushTasks();
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await flushTasks();
    return candidates;
  }

  test("recognizes HLS and DASH signatures at the start of HTML and JavaScript bodies", async () => {
    const cases = [
      ["text/html", "#EXTM3U\n#EXT-X-TARGETDURATION:6", "hls"],
      ["text/javascript", '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">', "dash"],
      ["application/javascript", "#EXTM3U\n#EXT-X-VERSION:3", "hls"],
      ["application/x-javascript", '<?xml version="1.0"?>\n<MPD type="static">', "dash"],
    ];
    for (const [contentType, body, kind] of cases) {
      const candidates = await detect(contentType, body);
      assert.deepEqual(candidates.map(({ kind: actual }) => actual), [kind], contentType);
    }
  });

  test("does not search JavaScript strings, comments or ordinary HTML for signatures", async () => {
    const cases = [
      ["text/javascript", `const value = "'<MPD type=static>'";`],
      ["application/javascript", "/* #EXTM3U is mentioned here */\nconst player = true;"],
      ["application/x-javascript", "// #EXTM3U\nconst player = true;"],
      ["text/html", "<!doctype html><html><body>#EXTM3U</body></html>"],
    ];
    for (const [contentType, body] of cases) {
      assert.deepEqual(await detect(contentType, body), [], contentType);
    }
  });

  test("reads one response chunk then cancels the clone", async () => {
    let reads = 0;
    let cancels = 0;
    const url = "https://cdn.example.com/api/opaque";
    const response = {
      status: 200, type: "basic", bodyUsed: false, url,
      headers: { get: () => "text/html" },
      clone() {
        return { body: { getReader() {
          return {
            async read() {
              reads += 1;
              return { done: false, value: new TextEncoder().encode("#EXTM3U\n") };
            },
            cancel() { cancels += 1; return Promise.resolve(); },
          };
        } } };
      },
    };
    const page = createPage(async () => response);
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await page.fetch(url);
    await flushTasks();
    assert.equal(reads, 1);
    assert.equal(cancels, 1);
  });
});
