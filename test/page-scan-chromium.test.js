// Exercise the production page scanner in real Chromium isolated worlds.
// Worker validation and the chrome.scripting target contract are covered by
// background.test.js; this verifies DOM/Resource Timing behavior per frame.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { test } = require("node:test");

const ROOT = path.join(__dirname, "..");
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate)) ||
  spawnSync("which", ["google-chrome"], { encoding: "utf8" }).stdout.trim() ||
  spawnSync("which", ["chromium"], { encoding: "utf8" }).stdout.trim();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(read, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch {
      // Browser startup and target discovery are transient.
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for " + label +
    (last === undefined ? "" : ": " + JSON.stringify(last)));
}

function openCdpPipe(browser) {
  let buffered = "";
  let nextId = 0;
  const pending = new Map();
  const commandInput = browser.stdio[3];
  const commandOutput = browser.stdio[4];
  commandOutput.setEncoding("utf8");
  commandOutput.on("data", (chunk) => {
    buffered += chunk;
    let delimiter;
    while ((delimiter = buffered.indexOf("\0")) >= 0) {
      const payload = buffered.slice(0, delimiter);
      buffered = buffered.slice(delimiter + 1);
      let message;
      try {
        message = JSON.parse(payload);
      } catch {
        continue;
      }
      if (!message || !Number.isSafeInteger(message.id)) continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.error) {
        entry.reject(new Error(entry.method + ": " +
          (message.error.message || "CDP error")));
      } else {
        entry.resolve(message.result);
      }
    }
  });
  browser.on("exit", (code, signal) => {
    for (const entry of pending.values()) {
      entry.reject(new Error("Chromium exited (" + code + ", " + signal + ")"));
    }
    pending.clear();
  });
  return {
    send(method, params = {}, sessionId) {
      const id = ++nextId;
      const payload = JSON.stringify({
        id,
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      }) + "\0";
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        commandInput.write(payload, (error) => {
          if (!error) return;
          pending.delete(id);
          reject(error);
        });
      });
    },
    close() {
      for (const entry of pending.values()) {
        entry.reject(new Error("CDP pipe closed"));
      }
      pending.clear();
    },
  };
}

async function evaluate(cdp, expression, sessionId, contextId) {
  const reply = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: 10_000,
    ...(contextId ? { contextId } : {}),
  }, sessionId);
  if (reply.exceptionDetails) {
    throw new Error(reply.exceptionDetails.text || "Browser expression failed");
  }
  return reply.result.value;
}

function readPageScanFunction() {
  const source = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  const start = source.indexOf("function grabPageScan() {");
  const end = source.indexOf("\n}\n\n/// Revalidate page-referenced URLs", start);
  if (start < 0 || end < 0) {
    throw new Error("Could not locate the production grabPageScan function");
  }
  return source.slice(start, end + 2);
}

function collectFrames(frameTree, result = []) {
  result.push(frameTree.frame);
  for (const child of frameTree.childFrames || []) {
    collectFrames(child, result);
  }
  return result;
}

test("page scanner reads Resource Timing and inline scripts in Chromium isolated worlds", {
  skip: !CHROME,
  timeout: 60_000,
}, async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-page-scan-"));
  const profileDir = path.join(temporary, "profile");
  fs.mkdirSync(profileDir);
  const scanFunction = readPageScanFunction();

  const frameHtml = [
    "<!doctype html>",
    "<script>",
    'const frameManifest = "https://cdn.example.com/frame/master.m3u8";',
    'const framePrivate = "http://127.0.0.1/private/frame.mpd";',
    "</script>",
  ].join("\n");
  const pageHtml = [
    "<!doctype html>",
    "<script>",
    'const escapedAbsolute = "https:\\/\\/cdn.example.com\\/inline\\/main.mpd?sig=2";',
    "const relativeManifest = '/streams/playlist.m3u8';",
    'const namespace = "org.example.thing.m3u8";',
    'const version = "v1.2";',
    'const withCredentials = "https://user:pass@cdn.example.com/secret.m3u8";',
    'const privateAddress = "http://127.0.0.1/private/main.m3u8";',
    "</script>",
    '<img id="timing" src="/timing/master.m3u8">',
    '<iframe src="/frame"></iframe>',
  ].join("\n");
  const server = http.createServer((request, response) => {
    if (request.url === "/frame") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(frameHtml);
      return;
    }
    if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(pageHtml);
      return;
    }
    response.writeHead(200, { "content-type": "image/gif" });
    response.end(Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64"));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const pageUrl = "http://127.0.0.1:" + port + "/";
  let browser;
  let cdp;

  t.after(async () => {
    cdp?.close();
    if (browser && browser.exitCode === null) {
      const waitForExit = () => browser.exitCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => browser.once("exit", resolve));
      const gracefulExit = waitForExit();
      browser.kill("SIGTERM");
      const stopped = await Promise.race([
        gracefulExit.then(() => true),
        delay(3_000).then(() => false),
      ]);
      if (!stopped && browser.exitCode === null) {
        const forcedExit = waitForExit();
        browser.kill("SIGKILL");
        await Promise.race([
          forcedExit,
          delay(3_000),
        ]);
      }
      if (browser.exitCode === null) {
        throw new Error("Chromium did not exit; refusing to remove its active profile");
      }
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temporary, {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 100,
    });
  });

  browser = spawn(CHROME, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-pipe",
    "--user-data-dir=" + profileDir,
    pageUrl,
  ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  cdp = openCdpPipe(browser);

  const targets = await waitFor(
    () => cdp.send("Target.getTargets"),
    (result) => result.targetInfos.some((target) =>
      target.type === "page" && target.url === pageUrl
    ),
    10_000,
    "Chromium test page",
  );
  const pageTarget = targets.targetInfos.find((target) =>
    target.type === "page" && target.url === pageUrl
  );
  const pageSessionId = (await cdp.send("Target.attachToTarget", {
    targetId: pageTarget.targetId,
    flatten: true,
  })).sessionId;
  await cdp.send("Page.enable", {}, pageSessionId);
  await cdp.send("Runtime.enable", {}, pageSessionId);

  await waitFor(
    () => evaluate(
      cdp,
      "document.readyState === 'complete' && !!document.querySelector('iframe') && " +
        "document.querySelector('iframe').contentDocument.readyState === 'complete'",
      pageSessionId,
    ),
    Boolean,
    10_000,
    "top-level and iframe documents",
  );
  await waitFor(
    () => evaluate(
      cdp,
      "performance.getEntriesByType('resource').some((entry) => " +
        "entry.name.endsWith('/timing/master.m3u8'))",
      pageSessionId,
    ),
    Boolean,
    5_000,
    "Resource Timing entry",
  );

  const frameTree = await cdp.send("Page.getFrameTree", {}, pageSessionId);
  const frames = collectFrames(frameTree.frameTree);
  assert.equal(frames.length, 2, "test page contains a top frame and an iframe");

  const frameResults = [];
  for (const frame of frames) {
    const isolated = await cdp.send("Page.createIsolatedWorld", {
      frameId: frame.id,
      worldName: "GrabPageScanTest",
      grantUniveralAccess: false,
    }, pageSessionId);
    const result = await evaluate(
      cdp,
      "(" + scanFunction + ")()",
      pageSessionId,
      isolated.executionContextId,
    );
    frameResults.push({ frame, result });
  }

  const top = frameResults.find(({ frame }) => frame.url === pageUrl);
  const child = frameResults.find(({ frame }) => frame.url.endsWith("/frame"));
  assert.ok(top, "scanner ran in the top-frame isolated world");
  assert.ok(child, "scanner ran in the iframe isolated world");

  const topUrls = top.result.urls;
  assert.ok(topUrls.includes("https://cdn.example.com/inline/main.mpd?sig=2"));
  assert.ok(topUrls.includes("http://127.0.0.1:" + port + "/streams/playlist.m3u8"));
  assert.ok(topUrls.includes("http://127.0.0.1:" + port + "/timing/master.m3u8"));
  assert.ok(topUrls.includes("http://127.0.0.1/private/main.m3u8"));
  assert.ok(!topUrls.some((url) => url.includes("@")));
  assert.ok(!topUrls.some((url) => url.includes("org.example") || url.includes("v1.2")));

  assert.ok(child.result.urls.includes("https://cdn.example.com/frame/master.m3u8"));
  assert.ok(child.result.urls.includes("http://127.0.0.1/private/frame.mpd"));
  assert.equal(child.result.pageUrl, "http://127.0.0.1:" + port + "/frame");
});
