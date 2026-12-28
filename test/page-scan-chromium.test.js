// Real Chromium coverage for the one-shot page scan. This launches the
// production MV3 worker and exercises chrome.scripting.executeScript in the
// browser's default isolated world, including all-frame and navigation paths.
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
  throw new Error("Timed out waiting for " + label + (last ? ": " + JSON.stringify(last) : ""));
}

function openCdpPipe(browser) {
  let nextId = 0;
  let buffered = Buffer.alloc(0);
  const pending = new Map();
  browser.stdout.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32LE(0);
      if (length > 16 * 1024 * 1024) {
        for (const entry of pending.values()) entry.reject(new Error("Invalid CDP pipe frame"));
        pending.clear();
        browser.kill("SIGKILL");
        return;
      }
      if (buffered.length < length + 4) return;
      const payload = buffered.subarray(4, 4 + length).toString("utf8");
      buffered = buffered.subarray(4 + length);
      let message;
      try { message = JSON.parse(payload); } catch { continue; }
      if (!message || !Number.isSafeInteger(message.id)) continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message || "CDP error"));
      else entry.resolve(message.result);
    }
  });
  browser.on("exit", (code, signal) => {
    for (const entry of pending.values()) entry.reject(new Error("Chromium exited (" + code + ", " + signal + ")"));
    pending.clear();
  });
  return {
    send(method, params = {}, sessionId) {
      const id = ++nextId;
      const payload = Buffer.from(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      const frame = Buffer.allocUnsafe(payload.length + 4);
      frame.writeUInt32LE(payload.length, 0);
      payload.copy(frame, 4);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        browser.stdin.write(frame, (error) => {
          if (!error) return;
          pending.delete(id);
          reject(error);
        });
      });
    },
    close() {
      for (const entry of pending.values()) entry.reject(new Error("CDP pipe closed"));
      pending.clear();
    },
  };
}

async function evaluate(cdp, expression, sessionId) {
  const reply = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: 10_000,
  }, sessionId);
  if (reply.exceptionDetails) {
    throw new Error(reply.exceptionDetails.text || "Browser expression failed");
  }
  return reply.result.value;
}

test("one-shot page scan works in Chromium's isolated world and clears on navigation", {
  skip: !CHROME,
  timeout: 60_000,
}, async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-page-scan-"));
  const extensionDir = path.join(temporary, "extension");
  const profileDir = path.join(temporary, "profile");
  fs.mkdirSync(extensionDir);
  fs.mkdirSync(profileDir);

  fs.cpSync(ROOT, extensionDir, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(ROOT, source);
      return relative === "" ||
        (!relative.startsWith(".git" + path.sep) &&
         !relative.startsWith("node_modules" + path.sep) &&
         !relative.startsWith("tools" + path.sep) &&
         !relative.startsWith("test" + path.sep) &&
         relative !== ".git" &&
         relative !== "node_modules" &&
         relative !== "tools" &&
         relative !== "test");
    },
  });
  const manifestPath = path.join(extensionDir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.permissions = [...new Set([...manifest.permissions, "scripting"])];
  manifest.host_permissions = [...new Set([...manifest.host_permissions, "http://example.com/*"])];
  manifest.optional_permissions = manifest.optional_permissions.filter((name) => name !== "scripting");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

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
    if (request.url === "/" || request.url === "/next") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(request.url === "/" ? pageHtml : "<!doctype html><title>Next</title>");
      return;
    }
    // A successful resource request appears in Resource Timing. The worker
    // must reject it because this reference resolves to a private address.
    response.writeHead(200, { "content-type": "image/gif" });
    response.end(Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64"));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const pageUrl = "http://example.com:" + port + "/";
  let browser;
  let browserCdp;
  let workerSessionId;
  let pageSessionId;

  t.after(async () => {
    browserCdp?.close();
    if (browser && browser.exitCode === null) {
      browser.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => browser.once("exit", resolve)),
        delay(3_000),
      ]);
      if (browser.exitCode === null) browser.kill("SIGKILL");
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temporary, { recursive: true, force: true });
  });

  browser = spawn(CHROME, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-pipe",
    "--host-resolver-rules=MAP example.com 127.0.0.1",
    "--user-data-dir=" + profileDir,
    "--disable-extensions-except=" + extensionDir,
    "--load-extension=" + extensionDir,
    "about:blank",
  ], { stdio: ["pipe", "pipe", "ignore"] });

  browserCdp = openCdpPipe(browser);

  const created = await browserCdp.send("Target.createTarget", { url: pageUrl });
  const pageTarget = await waitFor(
    () => browserCdp.send("Target.getTargets"),
    (targets) => targets.targetInfos.find((target) =>
      target.targetId === created.targetId && target.type === "page"
    ),
    10_000,
    "test page target",
  );
  pageSessionId = (await browserCdp.send("Target.attachToTarget", {
    targetId: pageTarget.targetId,
    flatten: true,
  })).sessionId;
  await browserCdp.send("Page.enable", {}, pageSessionId);
  await browserCdp.send("Runtime.enable", {}, pageSessionId);
  await waitFor(
    () => evaluate(browserCdp, "document.readyState === 'complete' && !!document.querySelector('iframe') && !!document.querySelector('#timing')", pageSessionId),
    Boolean,
    10_000,
    "page load",
  );
  await waitFor(
    () => evaluate(browserCdp, "performance.getEntriesByType('resource').some((entry) => entry.name.endsWith('/timing/master.m3u8'))", pageSessionId),
    Boolean,
    5_000,
    "Resource Timing entry",
  );

  const workerTarget = await waitFor(
    () => browserCdp.send("Target.getTargets"),
    (targets) => targets.targetInfos.find((target) =>
      target.type === "service_worker" &&
      target.url.startsWith("chrome-extension://") &&
      target.url.endsWith("/background.js")
    ),
    15_000,
    "Grab service worker",
  );
  workerSessionId = (await browserCdp.send("Target.attachToTarget", {
    targetId: workerTarget.targetId,
    flatten: true,
  })).sessionId;

  const workerExpression =
    "(async () => {" +
    "const tabs = await chrome.tabs.query({ url: " + JSON.stringify("http://example.com/*") + " });" +
    "const tab = tabs.find((item) => item.url === " + JSON.stringify(pageUrl) + ");" +
    "if (!tab) throw new Error('The test tab is not visible to the extension');" +
    "const raw = await chrome.scripting.executeScript({" +
    "target: { tabId: tab.id, allFrames: true }, func: grabPageScan" +
    "});" +
    "const scan = await scanPageForStreams(tab.id, tab.url);" +
    "return { tabId: tab.id, raw, scan };" +
    "})()";
  const workerResult = await evaluate(browserCdp, workerExpression, workerSessionId);

  assert.equal(workerResult.scan.ok, true, JSON.stringify(workerResult.scan));
  const rawFrames = workerResult.raw || [];
  assert.ok(rawFrames.length >= 2, "the isolated-world scan executes in the top frame and iframe");
  assert.ok(
    rawFrames.some((frame) =>
      frame.result?.urls?.some((url) => url.endsWith("/timing/master.m3u8"))
    ),
    "Resource Timing contributes URLs before worker-side private-host filtering",
  );

  const results = workerResult.scan.results;
  const urls = results.map((item) => item.url);
  assert.ok(urls.includes("https://cdn.example.com/inline/main.mpd?sig=2"));
  assert.ok(urls.includes("http://example.com:" + port + "/streams/playlist.m3u8"));
  assert.ok(urls.includes("http://example.com:" + port + "/timing/master.m3u8"));
  assert.ok(urls.includes("https://cdn.example.com/frame/master.m3u8"));
  assert.ok(!urls.some((url) => url.includes("127.0.0.1")));
  assert.ok(!urls.some((url) => url.includes("@")));
  assert.ok(!urls.some((url) => url.includes("org.example") || url.includes("v1.2")));
  assert.ok(results.some((item) => item.frameId > 0), "iframe candidates retain frame provenance");
  assert.ok(results.every((item) => item.pageUrl === pageUrl || item.pageUrl.endsWith("/frame")));

  await browserCdp.send("Page.navigate", { url: "http://example.com:" + port + "/next" }, pageSessionId);
  const cleanupExpression =
    "chrome.storage.session.get(" + JSON.stringify("pageScanFinds:" + workerResult.tabId) + ")" +
    ".then((value) => !value[" + JSON.stringify("pageScanFinds:" + workerResult.tabId) + "])";
  await waitFor(
    () => evaluate(browserCdp, cleanupExpression, workerSessionId),
    Boolean,
    5_000,
    "page scan cleanup after navigation",
  );
});
