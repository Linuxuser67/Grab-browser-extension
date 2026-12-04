// Behavioral tests for the popup status state machine (no source-string checks).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const SOURCE = ["shared.js", "settings.js", "popup.js"]
  .map((file) => fs.readFileSync(path.join(ROOT, file), "utf8"))
  .join("\n");

function loadPopup() {
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, "popup.html"), "utf8"), {
    runScripts: "outside-only",
  });
  const sends = [];
  let reply;
  dom.window.chrome = {
    storage: {
      sync: {
        get: async (defaults) => ({ ...defaults }),
        set: async () => {},
        onChanged: { addListener: () => {} },
      },
      local: {
        get: async (defaults) => ({ ...defaults }),
        set: async () => {},
        onChanged: { addListener: () => {} },
      },
    },
    runtime: {
      sendMessage: (message) => {
        sends.push(message);
        return new Promise((resolve) => { reply = resolve; });
      },
      openOptionsPage: () => {},
      onMessage: { addListener: () => {} },
      getPlatformInfo: () => {},
    },
    permissions: { contains: async () => false },
  };
  // Keep the test deterministic: no periodic refresh or timers beyond the
  // status timeout, which is cleared when the reply arrives.
  dom.window.setInterval = () => 0;
  dom.window.eval(SOURCE);
  const status = () => dom.window.document.getElementById("grabStatus");
  return { sends, reply: (value) => reply(value), check: dom.window.checkGrabStatus, status };
}

test("a second status check while one is in flight sends nothing", async () => {
  const popup = loadPopup();
  assert.equal(popup.sends.length, 1, "the popup checks status once at startup");
  await popup.check();
  assert.equal(popup.sends.length, 1, "the in-flight guard holds");
  popup.reply({ state: "verified" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(popup.status().textContent, "Connected");
  assert.equal(popup.status().className, "status ok");
});

test("an unknown status state falls back to the neutral label", async () => {
  const popup = loadPopup();
  popup.reply({ state: "not-a-state" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(popup.status().textContent, "Status unavailable");
  assert.equal(popup.status().className, "status neutral");
});
