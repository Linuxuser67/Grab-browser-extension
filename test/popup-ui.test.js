// Regression tests for the compact popup header status.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "popup.html"), "utf8");
const js = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");

test("Grab runtime status sits between the title and Options gear in the header", () => {
  const headerStart = html.indexOf('<header class="header">');
  const headerEnd = html.indexOf("</header>", headerStart);
  assert.ok(headerStart >= 0 && headerEnd > headerStart, "popup header should exist");
  const header = html.slice(headerStart, headerEnd);

  const titleIndex = header.indexOf("<h2>");
  const statusIndex = header.indexOf('id="grabStatus"');
  const optionsIndex = header.indexOf('id="openOptions"');

  assert.ok(titleIndex >= 0, "Grab title should be in the header");
  assert.ok(statusIndex > titleIndex, "status should follow the Grab title");
  assert.ok(optionsIndex > statusIndex, "Options gear should follow the status");
  assert.ok(header.includes('role="status"'), "status role should be accessible");
  assert.ok(header.includes('aria-live="polite"'), "status should announce changes politely");
});

test("popup status uses a compact dot and distinct semantic states", () => {
  assert.ok(html.includes(".status::before"));
  assert.ok(html.includes("border-radius: 50%"));
  assert.ok(html.includes(".status.ok"));
  assert.ok(html.includes("color: var(--status-ok)"));
  assert.ok(html.includes(".status.warning"));
  assert.ok(html.includes("color: var(--status-warning)"));
  assert.ok(html.includes(".status.down"));
  assert.ok(html.includes("color: var(--status-down)"));
  assert.ok(html.includes(".status.neutral"));
  assert.ok(html.includes("color: var(--status-neutral)"));
  assert.ok(js.includes('unverified: ["Running · Unverified", "status warning"]'));
  assert.ok(js.includes('"running-unpaired": ["Running · Not paired", "status warning"]'));
  assert.ok(js.includes('down: ["Not running", "status down"]'));
  assert.ok(js.includes('unknown: ["Status unavailable", "status neutral"]'));
  assert.ok(js.includes("setInterval(checkGrabStatus, STATUS_REFRESH_INTERVAL_MS)"));
  assert.ok(js.includes('document.addEventListener("visibilitychange"'));
});

test("popup explains that automatic interception requires pairing", () => {
  const noteStart = html.indexOf('id="interceptPairingNote"');
  assert.ok(noteStart >= 0, "pairing note should be present below interception toggle");
  const note = html.slice(noteStart, html.indexOf("</p>", noteStart));
  assert.match(note, /Requires pairing with Grab/i);
  assert.match(note, /While unpaired, downloads stay in the browser/i);
});

test("detected videos are listed in the popup with hover-only details", () => {
  assert.match(html, /<section id="detectedVideos" hidden>/);
  assert.ok(html.includes('id="detectedVideosList"'), "the list container should exist");
  assert.ok(js.includes('type: "grab-video-list"'), "the popup asks the worker for candidates");
  assert.ok(js.includes('type: "grab-send-video"'), "a row hands its URL to the explicit-send path");
  assert.ok(!js.includes("innerHTML"), "dynamic labels are set as text, never parsed as HTML");
});
