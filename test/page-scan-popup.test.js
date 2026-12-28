
// Popup integration coverage for the user-triggered, one-shot page stream scan.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { JSDOM } = require("jsdom");
const ROOT = path.join(__dirname, "..");
const SOURCE = ["shared.js", "settings.js", "popup.js"]
  .map((file) => fs.readFileSync(path.join(ROOT, file), "utf8")).join("\n");

function loadPopup() {
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, "popup.html"), "utf8"), {
    runScripts: "outside-only",
  });
  const calls = [];
  dom.window.chrome = {
    storage: {
      sync: { get: async (defaults) => ({ ...defaults }), set: async () => {}, onChanged: { addListener: () => {} } },
      local: { get: async (defaults) => ({ ...defaults }), set: async () => {}, onChanged: { addListener: () => {} } },
    },
    runtime: {
      sendMessage: async (message) => {
        calls.push(["message", message]);
        if (message.type === "grab-status") return { state: "verified" };
        if (message.type === "grab-page-scan-list") return { ok: true, results: [] };
        if (message.type === "grab-page-scan") return { ok: true, results: [{
          url: "https://cdn.example.com/referenced/master.m3u8",
          pageUrl: "https://player.example/watch", frameId: 0,
        }] };
        if (message.type === "grab-page-scan-send") return { ok: true };
        return null;
      },
      openOptionsPage: () => {},
      onMessage: { addListener: () => {} },
      getPlatformInfo: () => {},
    },
    tabs: { query: async () => [{ id: 17, url: "https://player.example/watch", incognito: false }] },
    permissions: {
      contains: async () => true,
      request: async (details) => { calls.push(["permission", details]); return true; },
    },
  };
  dom.window.setInterval = () => 0;
  dom.window.setTimeout = () => 0;
  dom.window.eval(SOURCE);
  return { dom, calls };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test("page scan runs only after its button is pressed and results remain unverified", async () => {
  const { dom, calls } = loadPopup();
  await flush();
  assert.equal(calls.some(([kind, message]) =>
    kind === "message" && message.type === "grab-page-scan"), false);
  const button = dom.window.document.getElementById("searchThisPage");
  assert.ok(button);
  button.click();
  await flush();
  const permission = calls.find(([kind]) => kind === "permission");
  assert.deepEqual(Array.from(permission[1].permissions), ["scripting"]);
  assert.deepEqual(Array.from(permission[1].origins), ["https://player.example/*"]);
  assert.ok(calls.some(([kind, message]) => kind === "message" && message.type === "grab-page-scan"));
  const results = dom.window.document.getElementById("pageScanResults");
  assert.match(results.textContent, /Found on page \(not verified\)/);
  const resultButton = dom.window.document.querySelector("#pageScanList button");
  assert.ok(resultButton);
  resultButton.click();
  await flush();
  assert.ok(calls.some(([kind, message]) => kind === "message" && message.type === "grab-page-scan-send"));
});
