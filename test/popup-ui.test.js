// Regression tests for the compact popup header status.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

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

test("popup keeps the pairing requirement in a hover hint, not a subtitle", () => {
  assert.ok(
    !html.includes('id="interceptPairingNote"'),
    "the pairing subtitle should be removed from the popup",
  );
  const toggleStart = html.indexOf('id="interceptDownloads"');
  assert.ok(toggleStart >= 0, "interception toggle should exist");
  const label = html.slice(
    html.lastIndexOf("<label", toggleStart),
    html.indexOf("</label>", toggleStart),
  );
  assert.match(label, /title="[^"]*Pair with Grab[^"]*"/i);
  assert.match(label, /title="[^"]*stay in the browser[^"]*"/i);
});

test("popup and options documents declare their language, and the popup has a title", () => {
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>Grab<\/title>/);
  const optionsHtml = fs.readFileSync(path.join(__dirname, "..", "options.html"), "utf8");
  assert.match(optionsHtml, /<html lang="en">/);
});

test("right-click menu setting is available from both extension settings pages", () => {
  const optionsHtml = fs.readFileSync(path.join(__dirname, "..", "options.html"), "utf8");
  const popupDocument = new JSDOM(html).window.document;
  const optionsDocument = new JSDOM(optionsHtml).window.document;
  const popupToggle = popupDocument.querySelector('input[type="checkbox"]#showContextMenu');
  const optionsToggle = optionsDocument.querySelector('input[type="checkbox"]#showContextMenu');

  assert.ok(popupToggle, "popup settings should expose the right-click menu preference");
  assert.ok(optionsToggle, "the full Options page should retain the right-click menu preference");
  assert.match(
    popupToggle.closest("label").textContent,
    /Show “Download with Grab” in the right-click menu/,
  );
});
