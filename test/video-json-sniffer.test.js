const assert = require("node:assert/strict");
const { test, describe } = require("node:test");
const { installPageSniffer, snifferChannel } = require("../video-page-sniffer.js");

const CHANNEL = "grab-video-response-sniffer-v1";

function createPage(fetchImpl = async () => new Response("", { status: 200 })) {
  const listeners = new Map();
  const documentListeners = new Map();
  const page = {
    location: { href: "https://player.example/watch", origin: "https://player.example" },
    fetch: fetchImpl,
    document: {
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
      dispatchEvent(type, event) {
        for (const listener of documentListeners.get(type) || []) listener(event);
      },
    },
    addEventListener(type, listener) {
      const entries = listeners.get(type) || [];
      entries.push(listener);
      listeners.set(type, entries);
    },
    removeEventListener(type, listener) {
      listeners.set(type, (listeners.get(type) || []).filter((entry) => entry !== listener));
    },
    postMessage(data) {
      if (data && data.channel === CHANNEL && data.type === "ready" &&
          typeof snifferChannel.onPortReady === "function") {
        snifferChannel.onPortReady({
          postMessage(message) {
            const event = { source: page, data: message, origin: page.location.origin, isTrusted: true };
            for (const listener of listeners.get("message") || []) listener(event);
          },
        });
      }
    },
    setTimeout,
    clearTimeout,
  };
  return page;
}

function installSniffer(page) {
  installPageSniffer(page);
  page.postMessage({ channel: CHANNEL, type: "ready" });
}

function activateVideo(page) {
  installSniffer(page);
  page.document.dispatchEvent("loadstart", { target: { tagName: "VIDEO" } });
}

function listenForCandidates(page) {
  const candidates = [];
  page.addEventListener("message", (event) => {
    if (event.source === page && event.data?.type === "candidate") candidates.push(event.data);
  });
  return candidates;
}

async function flushTasks() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("bounded JSON playback manifest discovery", () => {
  test("finds nested HLS and DASH URLs before a video element is created", async () => {
    const endpoint = "https://player.example/api/playback/session";
    const body = JSON.stringify({
      playback: {
        sources: {
          hls: "/live/master?token=hls-token",
          dash: "https://cdn.example.com/live/stream?token=dash-token",
        },
      },
      poster: "https://cdn.example.com/poster.jpg",
    });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/vnd.player.playback+json; charset=utf-8" },
    }));
    const candidates = listenForCandidates(page);

    installSniffer(page);
    const response = await page.fetch(endpoint);
    assert.equal(await response.text(), body, "the page retains its original response body");
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [
        { url: "https://player.example/live/master?token=hls-token", kind: "hls" },
        { url: "https://cdn.example.com/live/stream?token=dash-token", kind: "dash" },
      ],
    );
  });

  test("finds HLS and DASH URLs in JSON from a player configuration endpoint", async () => {
    const body = JSON.stringify({
      sources: {
        hls_url: "https://cdn.example.com/live/master.m3u8?token=opaque-fetch",
        dash_manifest_url: "https://cdn.example.com/live/stream.mpd?token=opaque-fetch",
      },
      poster: "https://cdn.example.com/poster.jpg",
      website: "https://example.com/watch",
    });
    const endpoint = "https://player.example/api/v1/config?client=web";
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = listenForCandidates(page);

    installSniffer(page);
    await page.fetch(endpoint);
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [
        { url: "https://cdn.example.com/live/master.m3u8?token=opaque-fetch", kind: "hls" },
        { url: "https://cdn.example.com/live/stream.mpd?token=opaque-fetch", kind: "dash" },
      ],
      "bounded JSON parsing must not depend on endpoint path names",
    );
  });

  test("finds JSON-object XHR manifests from a player configuration endpoint", async () => {
    const endpoint = "https://player.example/api/v1/config?client=web";
    const response = {
      playback: {
        hls_url: "https://cdn.example.com/live/xhr-master.m3u8?token=opaque-xhr",
      },
      poster: "https://cdn.example.com/poster.jpg",
    };
    const loaded = Buffer.byteLength(JSON.stringify(response));
    class JsonXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "json";
        this.responseURL = endpoint;
        this.response = response;
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "application/json" : null;
      }
      open(method, url) {
        this.method = method;
        this.url = url;
      }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded });
        }
      }
    }
    const page = createPage();
    page.XMLHttpRequest = JsonXhr;
    const candidates = listenForCandidates(page);

    installSniffer(page);
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", endpoint);
    xhr.send();
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [{ url: response.playback.hls_url, kind: "hls" }],
      "native JSON XHR responses must retain bounded manifest discovery on opaque paths",
    );
  });

  test("finds manifest URLs embedded in JSON text without promoting ordinary URLs", async () => {
    const body = JSON.stringify({
      description: "Use https://cdn.example.com/live/master.m3u8?token=abc for HLS",
      poster: "https://cdn.example.com/poster.jpg",
      website: "https://example.com/watch",
    });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = listenForCandidates(page);

    installSniffer(page);
    await page.fetch("https://player.example/api/playback");
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [{ url: "https://cdn.example.com/live/master.m3u8?token=abc", kind: "hls" }],
    );
  });

  test("skips oversized JSON responses before parsing or candidate traversal", async () => {
    const body = JSON.stringify({
      padding: "x".repeat(300 * 1024),
      hls_url: "https://cdn.example.com/live/master.m3u8",
    });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = listenForCandidates(page);

    activateVideo(page);
    await page.fetch("https://player.example/api/playback");
    await flushTasks();

    assert.deepEqual(candidates, []);
  });

  test("does not parse a valid JSON prefix when the response body times out", async () => {
    const body = JSON.stringify({
      hls_url: "https://cdn.example.com/live/master.m3u8",
    });
    let delivered = false;
    let finishPendingRead = null;
    let cancelled = false;
    const response = {
      status: 200,
      type: "basic",
      bodyUsed: false,
      url: "https://player.example/api/playback/session",
      headers: new Headers({ "content-type": "application/json" }),
      clone() {
        return {
          body: {
            getReader() {
              return {
                read() {
                  if (!delivered) {
                    delivered = true;
                    return Promise.resolve({
                      done: false,
                      value: new TextEncoder().encode(body),
                    });
                  }
                  return new Promise((resolve) => {
                    finishPendingRead = resolve;
                  });
                },
                cancel() {
                  cancelled = true;
                  finishPendingRead?.({ done: true });
                  return Promise.resolve();
                },
              };
            },
          },
        };
      },
    };
    const page = createPage(async () => response);
    const candidates = listenForCandidates(page);

    installSniffer(page);
    await page.fetch(response.url);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    await flushTasks();

    assert.equal(cancelled, true, "the stalled reader is cancelled");
    assert.deepEqual(candidates, [], "a timeout must not make a JSON prefix look complete");
  });

  test("does not promote protocol labels or version strings into relative manifest URLs", async () => {
    const body = JSON.stringify({
      hls: "1.5.13",
      dash: "auto",
      nested: {
        hls: "true",
        dash: "unknown",
      },
    });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = listenForCandidates(page);

    installSniffer(page);
    await page.fetch("https://player.example/api/playback");
    await flushTasks();

    assert.deepEqual(candidates, []);
  });

  test("does not promote media segments, captions, images or fonts with manifest hints", async () => {
    const body = JSON.stringify({
      playback: {
        hls_url: "https://cdn.example.com/video/segment.mp4",
        hls_archive_url: "https://cdn.example.com/video/archive.avi",
        dash_archive_url: "https://cdn.example.com/video/archive.flv?type=mpd",
        dash_manifest_url: "https://cdn.example.com/video/poster.jpg?format=mpd",
        hls: { url: "https://cdn.example.com/captions/track.vtt" },
        dash: { url: "https://cdn.example.com/fonts/subtitle.woff2?type=mpd" },
      },
    });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = listenForCandidates(page);

    installSniffer(page);
    await page.fetch("https://player.example/api/playback/session");
    await flushTasks();

    assert.deepEqual(candidates, []);
  });

  test("inherits explicit HLS protocol metadata into playback source arrays", async () => {
    const body = JSON.stringify({
      playback: {
        protocol: "hls",
        sources: [
          "/live/primary",
          "https://cdn.example.com/live/fallback?token=array-token",
        ],
      },
    });
    const page = createPage(async () => new Response(body, {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const candidates = listenForCandidates(page);

    installSniffer(page);
    await page.fetch("https://player.example/api/playback/session");
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [
        { url: "https://player.example/live/primary", kind: "hls" },
        { url: "https://cdn.example.com/live/fallback?token=array-token", kind: "hls" },
      ],
    );
  });

  test("bounds XHR JSON traversal on a playback endpoint before video start", async () => {
    const response = {};
    for (let index = 0; index < 2200; index += 1) response["field" + index] = "ordinary value";
    response.hls_url = "https://cdn.example.com/live/master.m3u8";
    class JsonXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "json";
        this.responseURL = "https://player.example/api/playback";
        this.response = response;
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "application/json" : null;
      }
      open(method, url) {
        this.method = method;
        this.url = url;
      }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: 64 * 1024 });
        }
      }
    }
    const page = createPage();
    page.XMLHttpRequest = JsonXhr;
    const candidates = listenForCandidates(page);

    installSniffer(page);
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", xhr.responseURL);
    xhr.send();
    await flushTasks();

    assert.deepEqual(candidates, [], "the traversal stops at its node budget");
  });


  test("finds manifest URLs in default text XHR JSON before video start", async () => {
    const body = JSON.stringify({
      playback: {
        dash: {
          url: "/live/stream.mpd?token=xhr-token",
        },
      },
    });
    class TextXhr {
      constructor() {
        this.listeners = new Map();
        this.status = 200;
        this.responseType = "";
        this.responseURL = "https://player.example/api/playback";
        this.responseText = body;
      }
      addEventListener(type, listener) {
        const entries = this.listeners.get(type) || [];
        entries.push(listener);
        this.listeners.set(type, entries);
      }
      getResponseHeader(name) {
        return name.toLowerCase() === "content-type" ? "application/json" : null;
      }
      open(method, url) {
        this.method = method;
        this.url = url;
      }
      send() {
        for (const listener of this.listeners.get("load") || []) {
          listener.call(this, { isTrusted: true, loaded: Buffer.byteLength(body) });
        }
      }
    }
    const page = createPage();
    page.XMLHttpRequest = TextXhr;
    const candidates = listenForCandidates(page);

    installSniffer(page);
    const xhr = new page.XMLHttpRequest();
    xhr.open("GET", xhr.responseURL);
    xhr.send();
    await flushTasks();

    assert.deepEqual(
      candidates.map(({ url, kind }) => ({ url, kind })),
      [{ url: "https://player.example/live/stream.mpd?token=xhr-token", kind: "dash" }],
    );
  });
});
