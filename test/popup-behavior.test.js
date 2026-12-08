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
  const replies = new Map();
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
        return new Promise((resolve) => { replies.set(message.type, resolve); });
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
  const document = dom.window.document;
  return {
    byType: (type) => sends.filter((message) => message.type === type),
    reply: (value, type = "grab-status") => replies.get(type)?.(value),
    check: dom.window.checkGrabStatus,
    status: () => document.getElementById("grabStatus"),
    section: () => document.getElementById("detectedVideos"),
    entries: () => [...document.querySelectorAll("#detectedVideosList .video-entry")],
  };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("a second status check while one is in flight sends nothing", async () => {
  const popup = loadPopup();
  assert.equal(popup.byType("grab-status").length, 1, "the popup checks status once at startup");
  await popup.check();
  assert.equal(popup.byType("grab-status").length, 1, "the in-flight guard holds");
  popup.reply({ state: "verified" });
  await nextTurn();
  assert.equal(popup.status().textContent, "Connected");
  assert.equal(popup.status().className, "status ok");
});

test("an unknown status state falls back to the neutral label", async () => {
  const popup = loadPopup();
  popup.reply({ state: "not-a-state" });
  await nextTurn();
  assert.equal(popup.status().textContent, "Status unavailable");
  assert.equal(popup.status().className, "status neutral");
});

test("the popup asks for detected videos at startup and shows details only in the hover title", async () => {
  const popup = loadPopup();
  assert.equal(popup.byType("grab-video-list").length, 1);
  popup.reply({
    videos: [{
      name: "Lecture",
      quality: "1080p",
      kind: "hls",
      url: "https://cdn.example.com/master.m3u8?token=secret",
    }],
  }, "grab-video-list");
  await nextTurn();

  assert.equal(popup.section().hidden, false);
  const [entry] = popup.entries();
  assert.equal(entry.textContent, "Lecture", "the row shows only the primary label");
  assert.equal(
    entry.title,
    "1080p · hls · https://cdn.example.com/master.m3u8?token=secret",
  );
});

test("the detected-video section stays hidden when nothing was detected", async () => {
  const popup = loadPopup();
  assert.equal(popup.section().hidden, true, "hidden until the worker answers");
  popup.reply({ videos: [] }, "grab-video-list");
  await nextTurn();
  assert.equal(popup.section().hidden, true);
  assert.equal(popup.entries().length, 0);
});

test("the popup caps the list at eight rows and treats names as text, not HTML", async () => {
  const popup = loadPopup();
  popup.reply({
    videos: Array.from({ length: 12 }, (_, index) => ({
      name: `<img src=x onerror="alert(${index})">`,
      quality: "720p",
      kind: "hls",
      url: `https://cdn.example.com/${index}.m3u8`,
    })),
  }, "grab-video-list");
  await nextTurn();

  assert.equal(popup.entries().length, 8);
  assert.equal(popup.entries()[0].textContent, '<img src=x onerror="alert(0)">');
  assert.equal(popup.section().querySelector("img"), null);
});

test("clicking a detected video sends its URL through the explicit-send message", async () => {
  const popup = loadPopup();
  const url = "https://cdn.example.com/v/clip.mp4";
  popup.reply({
    videos: [{ name: "Clip", quality: "720p", kind: "", url }],
  }, "grab-video-list");
  await nextTurn();

  popup.entries()[0].click();
  await nextTurn();
  const sent = popup.byType("grab-send-video");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, url);
});
