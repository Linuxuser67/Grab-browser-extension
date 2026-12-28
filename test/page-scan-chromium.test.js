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
      try { message = JSON.parse(payload); } catch { continue; }
      if (!message || !Number.isSafeInteger(message.id)) continue;
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.error) {
        entry.reject(new Error(entry.method + ": " + (message.error.message || "CDP error")));
      } else entry.resolve(message.result);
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
  let browserStderr = "";
  let browserCdp;
  let extensionSessionId;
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
  ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  browser.stderr.setEncoding("utf8");
  browser.stderr.on("data", (chunk) => {
    browserStderr = (browserStderr + chunk).slice(-8_000);
  });

  browserCdp = openCdpPipe(browser);

  const workerTargets = await waitFor(
    () => browserCdp.send("Target.getTargets"),
    (targets) => targets.targetInfos.some((target) =>
      target.type === "service_worker" &&
      target.url.startsWith("chrome-extension://") &&
      target.url.endsWith("/background.js")
    ),
    15_000,
    "Grab service worker",
  );
  const workerTarget = workerTargets.targetInfos.find((target) =>
    target.type === "service_worker" &&
    target.url.startsWith("chrome-extension://") &&
    target.url.endsWith("/background.js")
  );
  const extensionId = new URL(workerTarget.url).host;
  const extensionPageUrl = "chrome-extension://" + extensionId + "/popup.html";
  const extensionPage = await browserCdp.send("Target.createTarget", {
    url: extensionPageUrl,
  });
  const extensionTargets = await waitFor(
    () => browserCdp.send("Target.getTargets"),
    (targets) => targets.targetInfos.some((target) =>
      target.targetId === extensionPage.targetId && target.type === "page"
    ),
    10_000,
    "Grab popup page",
  );
  const extensionTarget = extensionTargets.targetInfos.find((target) =>
    target.targetId === extensionPage.targetId && target.type === "page"
  );
  extensionSessionId = (await browserCdp.send("Target.attachToTarget", {
    targetId: extensionTarget.targetId,
    flatten: true,
  })).sessionId;
  await browserCdp.send("Runtime.enable", {}, extensionSessionId);
  await waitFor(
    () => evaluate(
      browserCdp,
      'typeof chrome === "object" && typeof chrome.tabs?.create === "function" && typeof chrome.runtime?.sendMessage === "function"',
      extensionSessionId,
    ),
    Boolean,
    5_000,
    "Grab extension page APIs",
  );

  const createdTab = await evaluate(
    browserCdp,
    "(async () => { const tab = await chrome.tabs.create({ url: " +
      JSON.stringify(pageUrl) +
      ", active: true }); return { tabId: tab.id, url: tab.url }; })()",
    extensionSessionId,
  );
  assert.equal(createdTab.url, pageUrl);

  const pageTargets = await waitFor(
    () => browserCdp.send("Target.getTargets"),
    (targets) => targets.targetInfos.some((target) =>
      target.type === "page" && target.url === pageUrl
    ),
    10_000,
    "test page target created by the extension",
  );
  const pageTarget = pageTargets.targetInfos.find((target) =>
    target.type === "page" && target.url === pageUrl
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

  const workerExpression =
    "(async () => {" +
    "const scan = await chrome.runtime.sendMessage({" +
    'type: "grab-page-scan", tabId: ' + createdTab.tabId + ", tabUrl: " +
    JSON.stringify(pageUrl) +
    "});" +
    "return { tabId: " + createdTab.tabId + ", scan };" +
    "})()";
  const workerResult = await evaluate(browserCdp, workerExpression, extensionSessionId);

  assert.equal(workerResult.scan.ok, true, JSON.stringify(workerResult.scan));
  const results = workerResult.scan.results;
  assert.ok(
    results.some((item) => item.frameId === 0 && item.url.endsWith("/timing/master.m3u8")),
    "Resource Timing contributes URLs before worker-side private-host filtering",
  );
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
    () => evaluate(browserCdp, cleanupExpression, extensionSessionId),
    Boolean,
    5_000,
    "page scan cleanup after navigation",
  );
});
