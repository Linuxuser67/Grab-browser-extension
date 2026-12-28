const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test, describe } = require("node:test");
const { detectManifestKind, normalizeHttpUrl, installPageSniffer, snifferChannel } = require("../video-page-sniffer.js");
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

  test("keeps ambiguous response scheduling bounded and preserves FIFO order", async () => {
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
    await waitForCandidates(candidates, 9, 3000);

    assert.deepEqual(
      inspectedUrls,
      Array.from({ length: 9 }, (_, index) => "https://player.example/api/opaque/" + index),
      "one in-flight response plus eight pending responses are processed FIFO",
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

  test("inspects queued ambiguous octet-stream responses in arrival order", async () => {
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
    await waitForCandidates(candidates, 4);

    assert.equal(cloneCalls, 4, "every queued response is inspected within the bounded queue");
    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [0, 1, 2, 3].map((index) => ({
        url: "https://player.example/api/opaque/" + index,
        kind: "hls",
      })),
    );
  });


  test("rate-limits ambiguous XHR JSON response inspection", async () => {
    class JsonXhr {
      constructor(index) {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "json";
        this.responseURL = "https://player.example/api/opaque/" + index;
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

    activateVideo(page);
    for (let index = 0; index < 4; index += 1) {
      const xhr = new page.XMLHttpRequest(index);
      xhr.open("GET", xhr.responseURL);
      xhr.send();
    }
    await waitForCandidates(candidates, 4);

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [0, 1, 2, 3].map((index) => ({
        url: "https://cdn.example.com/xhr/master-" + index,
        kind: "hls",
      })),
      "every queued JSON response with an ambiguous binary MIME must be inspected",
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
          return this.method === "POST" ? "application/json" : "application/xml";
        }
        return null;
      }
      open(method, url) {
        this.method = method;
        this.url = url;
        this.responseURL = url;
        this.responseText = method === "POST"
          ? JSON.stringify({ dash_manifest_url: "https://cdn.example.com/post/stream?format=mpd" })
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
        { url: "https://cdn.example.com/post/stream?format=mpd", kind: "dash" },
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

      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0], {
        type: "grab-manifest-body-detected",
        url: "https://cdn.example.com/api/opaque?token=abc",
        kind: "dash",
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
      assert.equal(sent.length, 1, "enable/disable is handled locally and never forwarded to the worker");
    } finally {
      globalThis.__grabClosedShadowVideoBridge?.dispose();
    }
  });
});


describe("JSON API manifest URL discovery", () => {
  test("extracts explicit HLS and DASH URLs but ignores unrelated media URLs", async () => {
    const body = JSON.stringify({
      playback: {
        hls_url: "/playback/live/master",
        dash_manifest_url: "https://cdn.example.com/playback/stream?format=mpd&sig=opaque",
      },
      poster: { url: "https://cdn.example.com/poster.jpg" },
      unrelated: { url: "https://cdn.example.com/clip.mp4" },
    });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    const response = await page.fetch("https://player.example/api/playback");
    assert.equal(await response.text(), body, "the original response remains readable");
    await flushTasks();
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [
        { url: "https://player.example/playback/live/master", kind: "hls" },
        { url: "https://cdn.example.com/playback/stream?format=mpd&sig=opaque", kind: "dash" },
      ],
    );
  });

  test("discovers manifest URLs in POST Fetch responses without inspecting the request body", async () => {
    const body = JSON.stringify({
      playback: {
        hls_manifest_url: "https://cdn.example.com/post/master",
        dash_manifest_url: "https://cdn.example.com/post/stream?format=mpd",
      },
    });
    const page = createPage(async (_url, options) => {
      assert.equal(options.method, "POST");
      assert.equal(options.body, JSON.stringify({ operationName: "Playback", token: "request-only-secret" }));
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    const response = await page.fetch("https://player.example/graphql", {
      method: "POST",
      body: JSON.stringify({ operationName: "Playback", token: "request-only-secret" }),
    });
    assert.equal(await response.text(), body, "the original response remains readable");
    await flushTasks();
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [
        { url: "https://cdn.example.com/post/master", kind: "hls" },
        { url: "https://cdn.example.com/post/stream?format=mpd", kind: "dash" },
      ],
    );
    assert.ok(
      candidates.every((candidate) => !JSON.stringify(candidate).includes("request-only-secret")),
      "request-body values are never inspected or forwarded",
    );
  });


  test("JSON response reads do not starve HLS manifest inspection", async () => {
    let startedReads = 0;
    const stalledJsonResponses = Array.from({ length: 4 }, () => {
      let signalRead;
      let releaseRead;
      const readStarted = new Promise((resolve) => { signalRead = resolve; });
      const response = {
        status: 200,
        type: "basic",
        bodyUsed: false,
        url: "https://player.example/api/slow-json",
        headers: { get: (name) => name.toLowerCase() === "content-type" ? "application/json" : null },
        clone() {
          return {
            body: {
              getReader() {
                return {
                  read() {
                    startedReads += 1;
                    signalRead();
                    return new Promise((resolve) => {
                      releaseRead = () => resolve({ done: true });
                    });
                  },
                  cancel() { return Promise.resolve(); },
                };
              },
            },
          };
        },
      };
      return {
        response,
        readStarted,
        release() { if (releaseRead) releaseRead(); },
      };
    });

    const page = createPage(async (url) => {
      const match = /slow-json\/(\d+)$/.exec(url);
      if (match) return stalledJsonResponses[Number(match[1])].response;
      return new Response("#EXTM3U\n#EXT-X-TARGETDURATION:6\n", {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    });
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    try {
      await Promise.all(stalledJsonResponses.map((_entry, index) =>
        page.fetch("https://player.example/api/slow-json/" + index)
      ));
      await Promise.all(stalledJsonResponses.map((entry) => entry.readStarted));
      assert.equal(startedReads, 4, "all four JSON inspections are waiting on their response bodies");

      await page.fetch("https://cdn.example.com/video/master.m3u8");
      await flushTasks();

      assert.deepEqual(
        candidates.map(({ url, kind }) => ({ url, kind })),
        [{ url: "https://cdn.example.com/video/master.m3u8", kind: "hls" }],
        "JSON body reads must not consume the separate manifest inspection budget",
      );
    } finally {
      for (const entry of stalledJsonResponses) entry.release();
      await flushTasks();
    }
  });

  test("does not inherit a playback protocol onto image, subtitle, script, or style URLs", async () => {
    const body = JSON.stringify({
      protocol: "hls",
      video: { url: "https://cdn.example.com/live" },
      thumbnail: { url: "https://cdn.example.com/preview.jpg" },
      captions: { url: "https://cdn.example.com/subtitles.vtt" },
      player: { url: "https://cdn.example.com/player.js" },
      styles: { url: "https://cdn.example.com/player.css" },
    });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await page.fetch("https://player.example/api/playback");
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [{ url: "https://cdn.example.com/live", kind: "hls" }],
    );
  });

  test("discovers JSON playback manifests from XHR with responseType json", async () => {
    const payload = {
      playback: {
        hls_url: "https://cdn.example.com/xhr/master",
        thumbnail: { url: "https://cdn.example.com/xhr/poster.jpg" },
      },
    };
    class FakeXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "json";
        this.response = payload;
        this.responseURL = "https://player.example/api/playback";
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "text/plain" : null;
      }
      get responseText() {
        throw new Error("responseText must not be read for responseType json");
      }
      open(method, url) { this.method = method; this.url = url; }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: 256 });
        }
      }
    }
    const page = createPage();
    page.XMLHttpRequest = FakeXhr;
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", "https://player.example/api/playback");
    xhr.send();
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [{ url: "https://cdn.example.com/xhr/master", kind: "hls" }],
    );
  });

  test("does not parse an incomplete JSON response prefix as a manifest list", async () => {
    const body = JSON.stringify({
      hls_url: "https://cdn.example.com/live/master",
    }) + " ".repeat(600 * 1024);
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
    });

    installPageSniffer(page);
    await page.fetch("https://player.example/api/playback");
    await flushTasks();
    page.postMessage({ channel: CHANNEL, type: "ready" });
    await flushTasks();

    assert.deepEqual(candidates, []);
  });

describe("manifests hidden by response MIME and JSON shape", () => {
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

  for (const contentType of [
    "text/html",
    "text/javascript",
    "application/javascript",
    "application/x-javascript",
    "video/x-mpegurl",
  ]) {
    test("finds a body-verified HLS manifest served as " + contentType, async () => {
      assert.deepEqual(
        await candidatesFor(HLS, contentType),
        ["https://player.example/api/opaque"],
      );
    });
  }

  test("does not find manifest signatures embedded in disguised JavaScript or HTML", async () => {
    const disguisedResponses = [
      {
        body: "const template = '<MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\">';",
        contentType: "text/javascript",
      },
      {
        body: "// player header: #EXTM3U header",
        contentType: "application/javascript",
      },
      {
        body: "<!-- player response -->\n<pre>#EXTM3U</pre>",
        contentType: "text/html",
      },
    ];

    for (const response of disguisedResponses) {
      assert.deepEqual(
        await candidatesFor(response.body, response.contentType),
        [],
        response.contentType + " must not match a manifest signature embedded in markup or code",
      );
    }
  });

  test("finds manifest URLs under unknown JSON keys and in string arrays", async () => {
    assert.deepEqual(
      await candidatesFor(JSON.stringify({ hd: HLS_URL }), "application/json"),
      [HLS_URL],
    );
    assert.deepEqual(
      await candidatesFor(JSON.stringify({ sources: [HLS_URL] }), "application/json"),
      [HLS_URL],
    );
  });

  test("does not promote protocol names and version strings into relative manifest URLs", async () => {
    assert.deepEqual(
      await candidatesFor(JSON.stringify({
        hls: "1.5.13",
        dash: "auto",
        nested: { hls: "true" },
      }), "application/json"),
      [],
    );
  });

  test("decodes a base64-wrapped manifest URL in JSON", async () => {
    const encoded = Buffer.from(HLS_URL, "utf8").toString("base64");
    assert.deepEqual(
      await candidatesFor(JSON.stringify({ opaque: encoded }), "application/json"),
      [HLS_URL],
    );
  });

  test("does not let loose JSON URLs override a recognised manifest field", async () => {
    const dashUrl = "https://cdn.example.com/v/alternate.mpd";
    assert.deepEqual(
      await candidatesFor(JSON.stringify({
        hls_url: HLS_URL,
        opaque: dashUrl,
      }), "application/json"),
      [HLS_URL],
    );
  });

  test("does not use loose fallback for a recognised field with a conflicting manifest suffix", async () => {
    const mismatched = "https://cdn.example.com/v/not-dash.m3u8";
    assert.deepEqual(
      await candidatesFor(JSON.stringify({ dash_url: mismatched }), "application/json"),
      [],
    );
  });

  test("reads a JSON playback config larger than the signature prefix", async () => {
    const body = JSON.stringify({
      pad: "a".repeat(100 * 1024),
      hls_url: HLS_URL,
    });
    assert.ok(Buffer.byteLength(body) > 16 * 1024);
    assert.ok(Buffer.byteLength(body) < 512 * 1024);
    assert.deepEqual(
      await candidatesFor(body, "application/json"),
      [HLS_URL],
    );
  });

  test("accepts a complete JSON response exactly at the 512 KiB limit", async () => {
    const prefix = `{"hls_url":${JSON.stringify(HLS_URL)},"pad":"`;
    const suffix = '"}';
    const paddingLength = 512 * 1024 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    const body = prefix + "x".repeat(paddingLength) + suffix;
    assert.equal(Buffer.byteLength(body), 512 * 1024);
    assert.deepEqual(
      await candidatesFor(body, "application/json"),
      [HLS_URL],
    );
  });

  for (const contentType of [
    "text/css",
    "text/csv",
    "text/vtt",
    "application/xhtml+xml",
    "application/ecmascript",
    "foo/bar",
  ]) {
    test("finds a body-verified HLS manifest served as " + contentType, async () => {
      assert.deepEqual(
        await candidatesFor(HLS, contentType),
        ["https://player.example/api/opaque"],
      );
    });
  }

  test("finds an HLS signature after a bounded binary prefix", async () => {
    const body = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from(HLS),
    ]);
    assert.deepEqual(
      await candidatesFor(body, "application/octet-stream"),
      ["https://player.example/api/opaque"],
    );
  });

  test("finds a whole Base64-encoded HLS manifest body", async () => {
    const body = Buffer.from(HLS, "utf8").toString("base64");
    assert.deepEqual(
      await candidatesFor(body, "text/plain"),
      ["https://player.example/api/opaque"],
    );
  });

  test("finds an HLS manifest inside a multipart response", async () => {
    const body = [
      "--grab-boundary",
      "Content-Type: image/png",
      "",
      "ordinary part",
      "--grab-boundary",
      "Content-Type: application/octet-stream",
      "",
      HLS,
      "--grab-boundary--",
      "",
    ].join("\r\n");
    assert.deepEqual(
      await candidatesFor(body, "multipart/mixed; boundary=grab-boundary"),
      ["https://player.example/api/opaque"],
    );
  });

  test("conditionally inspects an opaque image-labelled response during video playback", async () => {
    const documentListeners = new Map();
    const page = createPage(async () => new Response(HLS, {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    }));
    page.document = {
      addEventListener(type, listener) {
        const entries = documentListeners.get(type) || [];
        entries.push(listener);
        documentListeners.set(type, entries);
      },
      removeEventListener(type, listener) {
        documentListeners.set(
          type,
          (documentListeners.get(type) || []).filter((entry) => entry !== listener),
        );
      },
    };
    const found = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") found.push(event.data.url);
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    for (const listener of documentListeners.get("loadstart") || []) {
      listener({ target: { tagName: "VIDEO" } });
    }
    await page.fetch("https://player.example/api/opaque-image.jpg");
    await flushTasks();
    assert.deepEqual(found, ["https://player.example/api/opaque-image.jpg"]);

    const svgPage = createPage(async () => new Response(HLS, {
      status: 200,
      headers: { "content-type": "image/svg+xml" },
    }));
    svgPage.document = page.document;
    const svgFound = [];
    svgPage.addEventListener("message", (event) => {
      if (event.source === svgPage && event.data?.type === "candidate") svgFound.push(event.data.url);
    });
    installPageSniffer(svgPage);
    svgPage.postMessage({ channel: CHANNEL, type: "ready" });
    for (const listener of documentListeners.get("loadstart") || []) {
      listener({ target: { tagName: "VIDEO" } });
    }
    await svgPage.fetch("https://player.example/api/opaque-svg");
    await flushTasks();
    assert.deepEqual(svgFound, ["https://player.example/api/opaque-svg"]);
  });

  test("does not inspect image MIME responses as manifests without video activity", async () => {
    const dash = '<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>';
    for (const contentType of ["image/jpeg", "image/png", "image/svg+xml"]) {
      assert.deepEqual(await candidatesFor(HLS, contentType), []);
      assert.deepEqual(await candidatesFor(dash, contentType), []);
    }
  });

  test("inspects XHR responseType blob manifest bodies", async () => {
    class BlobXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "blob";
        this.response = new Blob([HLS]);
        this.responseURL = "https://player.example/api/blob";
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
          listener.call(this, {
            isTrusted: true,
            loaded: this.response.size,
          });
        }
      }
    }
    const page = createPage();
    page.XMLHttpRequest = BlobXhr;
    const found = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") found.push(event.data.url);
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", "https://player.example/api/blob");
    xhr.send();
    await flushTasks();
    assert.deepEqual(found, ["https://player.example/api/blob"]);
  });

  test("bounds concurrent asynchronous blob XHR inspections", async () => {
    let activeReads = 0;
    let peakReads = 0;
    const releases = [];
    class BlobXhr {
      constructor(index) {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "blob";
        this.responseURL = "https://player.example/api/blob/" + index;
        this.response = {
          size: HLS.length,
          slice() {
            return {
              text() {
                activeReads += 1;
                peakReads = Math.max(peakReads, activeReads);
                return new Promise((resolve) => {
                  releases.push(() => {
                    activeReads -= 1;
                    resolve(HLS);
                  });
                });
              },
            };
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
      open() {}
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: this.response.size });
        }
      }
    }
    const page = createPage();
    page.XMLHttpRequest = BlobXhr;
    const found = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") found.push(event.data.url);
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    for (let index = 0; index < 5; index += 1) {
      const xhr = new page.XMLHttpRequest(index);
      xhr.open("GET", xhr.responseURL);
      xhr.send();
    }
    assert.equal(peakReads, 4, "the fifth response must be skipped while four reads are active");
    for (const release of releases) release();
    await flushTasks();
    assert.equal(activeReads, 0);
    assert.equal(found.length, 4);
  });

  test("manifest Blob XHR reads are not starved by disguised HTML reads", async () => {
    let activeHtmlReads = 0;
    const releaseHtmlReads = [];
    class BlobXhr {
      constructor(url, contentType, body) {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "blob";
        this.responseURL = url;
        this.contentType = contentType;
        this.response = {
          size: body.length,
          slice() {
            return {
              text() {
                if (contentType === "text/html") {
                  activeHtmlReads += 1;
                  return new Promise((resolve) => {
                    releaseHtmlReads.push(() => {
                      activeHtmlReads -= 1;
                      resolve(body);
                    });
                  });
                }
                return Promise.resolve(body);
              },
            };
          },
        };
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? this.contentType : null;
      }
      open() {}
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: this.response.size });
        }
      }
    }

    const page = createPage();
    page.XMLHttpRequest = class extends BlobXhr {
      constructor(url, contentType, body) {
        super(url, contentType, body);
      }
    };
    const found = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") found.push(event.data.url);
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    for (let index = 0; index < 4; index += 1) {
      const xhr = new page.XMLHttpRequest(
        "https://player.example/api/html/" + index,
        "text/html",
        "ordinary HTML response",
      );
      xhr.open("GET", xhr.responseURL);
      xhr.send();
    }
    assert.equal(activeHtmlReads, 4, "four HTML response reads occupy their own pool");

    const manifest = new page.XMLHttpRequest(
      "https://player.example/api/manifest",
      "application/octet-stream",
      HLS,
    );
    manifest.open("GET", manifest.responseURL);
    manifest.send();
    await flushTasks();

    for (const release of releaseHtmlReads) release();
    await flushTasks();
    assert.deepEqual(found, ["https://player.example/api/manifest"]);
    assert.equal(activeHtmlReads, 0);
  });

  test("does not inspect image MIME XHR Blob responses as manifests", async () => {
    let imageBlobReads = 0;
    class ImageBlobXhr {
      constructor(url, contentType) {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "blob";
        this.responseURL = url;
        this.contentType = contentType;
        this.response = {
          size: HLS.length,
          slice() {
            return {
              text() {
                imageBlobReads += 1;
                return Promise.resolve(HLS);
              },
            };
          },
        };
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? this.contentType : null;
      }
      open() {}
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: this.response.size });
        }
      }
    }

    const page = createPage();
    page.XMLHttpRequest = ImageBlobXhr;
    const found = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") found.push(event.data.url);
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });

    for (const contentType of ["image/jpeg", "image/png", "image/svg+xml"]) {
      const xhr = new page.XMLHttpRequest(
        "https://player.example/api/image/" + contentType.slice(6),
        contentType,
      );
      xhr.open("GET", xhr.responseURL);
      xhr.send();
    }
    await flushTasks();

    assert.equal(imageBlobReads, 0, "image response Blobs are never read by the video sniffer");
    assert.deepEqual(found, []);
  });

  test("small JSON fetches do not allocate the full JSON inspection limit", async () => {
    const body = JSON.stringify({ hls_url: HLS_URL });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const found = [];
    const allocatedBufferSizes = [];
    const originalSet = Uint8Array.prototype.set;
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") found.push(event.data.url);
    });
    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    try {
      Uint8Array.prototype.set = function (source, offset) {
        allocatedBufferSizes.push(this.byteLength);
        return Reflect.apply(originalSet, this, [source, offset]);
      };
      await page.fetch("https://player.example/api/small-json");
      await flushTasks();
    } finally {
      Uint8Array.prototype.set = originalSet;
    }

    assert.deepEqual(found, [HLS_URL]);
    assert.ok(allocatedBufferSizes.length > 0, "the response prefix buffer receives the body bytes");
    assert.ok(
      allocatedBufferSizes.every((size) => size < 512 * 1024),
      "a small response must not allocate the full 512 KiB JSON limit",
    );
  });

});

});

describe("HLS.js playlist loading events", () => {
  test("detects manifest and level URLs after a document script load and restores the hook", async () => {
    class FakeHls {
      static Events = Object.freeze({
        MANIFEST_LOADING: "hlsManifestLoading",
        LEVEL_LOADING: "hlsLevelLoading",
        DESTROYING: "hlsDestroying",
      });

      constructor() {
        this.listeners = new Map();
      }

      on(name, listener) {
        const listeners = this.listeners.get(name) || [];
        listeners.push(listener);
        this.listeners.set(name, listeners);
      }

      off(name, listener) {
        const listeners = (this.listeners.get(name) || []).filter(
          (candidate) => candidate !== listener,
        );
        if (listeners.length > 0) this.listeners.set(name, listeners);
        else this.listeners.delete(name);
      }

      emit(name, data) {
        for (const listener of [...(this.listeners.get(name) || [])]) {
          listener(name, data);
        }
      }

      listenerCount() {
        return [...this.listeners.values()].reduce(
          (total, listeners) => total + listeners.length,
          0,
        );
      }
    }

    const page = createPage();
    const candidates = [];
    page.addEventListener("message", (event) => {
      if (event.source === page && event.data?.type === "candidate") {
        candidates.push({ url: event.data.url, kind: event.data.kind });
      }
    });

    installPageSniffer(page);
    page.postMessage({ channel: CHANNEL, type: "ready" });
    assert.equal(
      Object.prototype.hasOwnProperty.call(page, "Hls"),
      false,
      "installing the sniffer must not create an Hls global on unrelated pages",
    );
    assert.equal(page.listenerCount("load"), 0, "window does not receive resource load events");
    assert.equal(page.document.listenerCount("load"), 1);
    assert.deepEqual(page.document.listenerCaptureFlags("load"), [true],
      "the document listener must capture non-bubbling script load events");

    // A UMD HLS.js script exposes window.Hls before its document load event.
    page.Hls = FakeHls;
    page.document.dispatchEvent("load", { target: { tagName: "IMG" } });
    const unhooked = new page.Hls();
    unhooked.emit(FakeHls.Events.MANIFEST_LOADING, {
      url: "https://cdn.example.com/player/not-a-script-load",
    });
    await flushTasks();
    assert.deepEqual(candidates, [], "non-script load events do not install the HLS hook");

    page.document.dispatchEvent("load", { target: { tagName: "SCRIPT" } });
    const hls = new page.Hls();
    assert.ok(hls instanceof FakeHls);
    assert.strictEqual(page.Hls.Events, FakeHls.Events);
    hls.emit(FakeHls.Events.MANIFEST_LOADING, {
      url: "https://cdn.example.com/player/master?session=one",
    });
    hls.emit(FakeHls.Events.LEVEL_LOADING, {
      url: "/player/level?quality=high",
    });
    hls.emit(FakeHls.Events.LEVEL_LOADING, {
      url: "javascript:alert(1)",
    });
    hls.emit(FakeHls.Events.MANIFEST_LOADING, {
      url: "https://user:secret@cdn.example.com/player/private",
    });
    await flushTasks();

    assert.deepEqual(candidates, [
      { url: "https://cdn.example.com/player/master?session=one", kind: "hls" },
      { url: "https://player.example/player/level?quality=high", kind: "hls" },
    ]);

    snifferChannel.onControl("disable");
    assert.equal(page.document.listenerCount("load"), 0, "disabling removes the script-load listener");
    assert.equal(hls.listenerCount(), 0, "disabling removes all HLS.js listeners");
    assert.strictEqual(page.Hls, FakeHls,
      "disabling restores the original global constructor");
    assert.strictEqual(
      Object.getOwnPropertyDescriptor(page, "Hls").value,
      FakeHls,
    );

    const disabledInstance = new page.Hls();
    disabledInstance.emit(FakeHls.Events.MANIFEST_LOADING, {
      url: "https://cdn.example.com/player/disabled",
    });
    await flushTasks();
    assert.equal(candidates.length, 2, "disabled instances do not emit candidates");

    snifferChannel.onControl("enable");
    assert.equal(page.document.listenerCount("load"), 1, "re-enabling restores the script-load listener");
    const reenabledInstance = new page.Hls();
    reenabledInstance.emit(FakeHls.Events.MANIFEST_LOADING, {
      url: "https://cdn.example.com/player/reenabled",
    });
    await flushTasks();
    assert.deepEqual(candidates, [
      { url: "https://cdn.example.com/player/master?session=one", kind: "hls" },
      { url: "https://player.example/player/level?quality=high", kind: "hls" },
      { url: "https://cdn.example.com/player/reenabled", kind: "hls" },
    ]);
    snifferChannel.onControl("disable");
  });
});


describe("additional HLS discovery sources", () => {
  function collectCandidates(page) {
    const candidates = [];
    snifferChannel.onPortReady({
      postMessage(message) {
        if (message && message.type === "candidate") {
          candidates.push({ url: message.url, kind: message.kind });
        }
      },
    });
    return candidates;
  }

  test("recovers HLS and DASH URLs already present in Resource Timing", () => {
    const page = createPage();
    page.performance = {
      getEntriesByType(type) {
        assert.equal(type, "resource");
        return [
          { name: "https://cdn.example.com/live/master.m3u8?token=abc", startTime: 25 },
          { name: "https://cdn.example.com/dash/manifest.mpd?ticket=one", startTime: 30 },
          { name: "https://cdn.example.com/live/segment-001.ts", startTime: 35 },
          { name: "https://cdn.example.com/poster.jpg", startTime: 40 },
        ];
      },
      now() { return 100; },
    };

    installPageSniffer(page);
    const candidates = collectCandidates(page);

    assert.deepEqual(candidates, [
      { url: "https://cdn.example.com/live/master.m3u8?token=abc", kind: "hls" },
      { url: "https://cdn.example.com/dash/manifest.mpd?ticket=one", kind: "dash" },
    ]);
    snifferChannel.onControl("disable");
  });

  test("recovers manifest URLs embedded in inline scripts", () => {
    const page = createPage();
    const script = {
      tagName: "SCRIPT",
      src: "",
      textContent: [
        'const playback = { hls: "https:\\\\/\\\\/cdn.example.com\\\\/video\\\\/master.m3u8?token=abc" };',
        'const backup = "/fallback/playlist.m3u8?token=def";',
        'const normal = "/images/poster.jpg";',
      ].join("\n"),
    };
    page.document.querySelectorAll = (selector) =>
      selector === "script:not([src])" ? [script] : [];

    installPageSniffer(page);
    const candidates = collectCandidates(page);

    assert.deepEqual(candidates, [
      { url: "https://cdn.example.com/video/master.m3u8?token=abc", kind: "hls" },
      { url: "https://player.example/fallback/playlist.m3u8?token=def", kind: "hls" },
    ]);
    snifferChannel.onControl("disable");
  });

  test("observes HLS URLs exposed by JSON.parse, atob and TextDecoder", () => {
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

    const originals = {
      parse: page.JSON.parse,
      atob: page.atob,
      decode: page.TextDecoder.prototype.decode,
    };

    installPageSniffer(page);
    const candidates = collectCandidates(page);

    assert.notStrictEqual(
      page.TextDecoder.prototype.decode,
      originals.decode,
      "the page TextDecoder method is wrapped while detection is active",
    );
    page.JSON.parse('{"hlsUrl":"/api/session/playlist?token=json"}');
    page.atob(Buffer.from("https://cdn.example.com/decoded/master.m3u8?token=base64").toString("base64"));
    new page.TextDecoder().decode(
      new TextEncoder().encode("https://cdn.example.com/text/playlist.m3u8?token=decoder"),
    );

    assert.deepEqual(candidates, [
      { url: "https://player.example/api/session/playlist?token=json", kind: "hls" },
      { url: "https://cdn.example.com/decoded/master.m3u8?token=base64", kind: "hls" },
      { url: "https://cdn.example.com/text/playlist.m3u8?token=decoder", kind: "hls" },
    ]);

    snifferChannel.onControl("disable");
    assert.strictEqual(page.JSON.parse, originals.parse);
    assert.strictEqual(page.atob, originals.atob);
    assert.strictEqual(page.TextDecoder.prototype.decode, originals.decode);
  });
});
