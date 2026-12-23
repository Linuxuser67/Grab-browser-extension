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
