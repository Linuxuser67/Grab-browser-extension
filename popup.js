// Popup: reflects chrome.storage.sync, saves on change.
// bindSettingsForm comes from settings.js.

bindSettingsForm(document);

const STATUS_REFRESH_INTERVAL_MS = 5_000;
let statusCheckInFlight = false;
let lastStatusText = "";

// The worker probes the local endpoint and verifies the pairing proof when
// a code is saved.
const STATUS_TEXT = {
  verified: ["Connected", "status ok"],
  "running-unpaired": ["Running · Not paired", "status warning"],
  unverified: ["Running · Unverified", "status warning"],
  down: ["Not running", "status down"],
  unknown: ["Status unavailable", "status neutral"],
};

async function checkGrabStatus() {
  const el = document.getElementById("grabStatus");
  if (!el || statusCheckInFlight) return;
  statusCheckInFlight = true;

  let state = "unknown";
  try {
    const reply = await sendMessageWithTimeout({ type: "grab-status" });
    if (reply && STATUS_TEXT[reply.state]) state = reply.state;
  } finally {
    statusCheckInFlight = false;
  }

  const [text, className] = STATUS_TEXT[state];
  // Rewriting identical text would make the live region announce it again.
  if (text === lastStatusText) return;
  lastStatusText = text;
  el.textContent = text;
  el.className = className;
}

document.getElementById("openOptions").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

checkGrabStatus();
setInterval(checkGrabStatus, STATUS_REFRESH_INTERVAL_MS);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) checkGrabStatus();
});


// User-triggered page scan. Opening the popup reads only the active tab URL
// and any previous scan results; no page content is inspected until clicked.
const PAGE_SCAN_MESSAGE_TIMEOUT_MS = 20_000;
const pageScanButton = document.getElementById("searchThisPage");
const pageScanStatus = document.getElementById("pageScanStatus");
const pageScanResults = document.getElementById("pageScanResults");
const pageScanList = document.getElementById("pageScanList");
let pageScanTab = null;
let pageScanBusy = false;

function setPageScanStatus(message) {
  if (pageScanStatus) pageScanStatus.textContent = message;
}

function renderPageScanResults(results) {
  pageScanList.replaceChildren();
  const safeResults = Array.isArray(results) ? results.slice(0, 32) : [];
  if (safeResults.length === 0) {
    pageScanResults.hidden = true;
    return;
  }
  pageScanResults.hidden = false;
  for (let index = 0; index < safeResults.length; index += 1) {
    const item = safeResults[index];
    if (!item || typeof item.url !== "string") continue;
    const row = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = item.url;
    button.addEventListener("click", () => sendPageScanResult(index));
    row.append(button);
    pageScanList.append(row);
  }
}

function setPageScanBusy(busy) {
  pageScanBusy = busy;
  if (pageScanButton) pageScanButton.disabled = busy || !pageScanTab;
}

async function refreshPageScanResults() {
  if (!pageScanTab) return;
  const reply = await sendMessageWithTimeout({
    type: "grab-page-scan-list",
    tabId: pageScanTab.id,
    tabUrl: pageScanTab.url,
  });
  if (reply && reply.ok) renderPageScanResults(reply.results);
}

async function initializePageScan() {
  if (!pageScanButton) return;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = Array.isArray(tabs) ? tabs[0] : null;
    if (!tab || !Number.isSafeInteger(tab.id) || typeof tab.url !== "string") {
      setPageScanStatus("Open an HTTP(S) page to search it.");
      return;
    }
    const url = new URL(tab.url);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      setPageScanStatus("Open an HTTP(S) page to search it.");
      return;
    }
    pageScanTab = { id: tab.id, url: tab.url, origin: url.origin };
    pageScanButton.disabled = false;
    await refreshPageScanResults();
  } catch {
    setPageScanStatus("The active page could not be read.");
  }
}

async function searchThisPage() {
  if (!pageScanTab || pageScanBusy) return;
  setPageScanBusy(true);
  setPageScanStatus("Requesting access to this site…");

  // Call permissions.request synchronously from the click handler using the
  // cached origin; a user gesture is required by Chromium and Firefox.
  let permissionPromise;
  try {
    permissionPromise = chrome.permissions.request({
      permissions: ["scripting"],
      origins: [pageScanTab.origin + "/*"],
    });
  } catch {
    setPageScanBusy(false);
    setPageScanStatus("Could not request access to this site.");
    return;
  }

  let granted = false;
  try {
    granted = await permissionPromise;
  } catch {
    granted = false;
  }
  if (!granted) {
    setPageScanBusy(false);
    setPageScanStatus("Site access was not granted.");
    return;
  }

  setPageScanStatus("Searching this page…");
  const reply = await sendMessageWithTimeout({
    type: "grab-page-scan",
    tabId: pageScanTab.id,
    tabUrl: pageScanTab.url,
  }, PAGE_SCAN_MESSAGE_TIMEOUT_MS);
  if (!reply || !reply.ok) {
    setPageScanBusy(false);
    setPageScanStatus(
      reply && reply.reason === "tab-changed"
        ? "The page changed. Open the popup again to scan the current page."
        : "The page could not be scanned.",
    );
    return;
  }
  renderPageScanResults(reply.results);
  setPageScanStatus(
    reply.results.length > 0
      ? "Select a URL to send it to Grab."
      : "No additional stream URLs found on this page.",
  );
  setPageScanBusy(false);
}

async function sendPageScanResult(index) {
  if (!pageScanTab || pageScanBusy) return;
  setPageScanBusy(true);
  setPageScanStatus("Sending URL to Grab…");
  const reply = await sendMessageWithTimeout({
    type: "grab-page-scan-send",
    tabId: pageScanTab.id,
    tabUrl: pageScanTab.url,
    index,
  }, PAGE_SCAN_MESSAGE_TIMEOUT_MS);
  setPageScanStatus(reply && reply.ok ? "Sent to Grab." : "Could not send this URL to Grab.");
  setPageScanBusy(false);
}

if (pageScanButton) {
  pageScanButton.addEventListener("click", searchThisPage);
  initializePageScan();
}
