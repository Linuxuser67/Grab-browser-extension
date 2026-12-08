// Popup: reflects chrome.storage.sync, saves on change.
// bindSettingsForm comes from settings.js.

bindSettingsForm(document, { deferPermissionPrompt: true });

const STATUS_REFRESH_INTERVAL_MS = 5_000;
const STATUS_MESSAGE_TIMEOUT_MS = 4_000;
let statusCheckInFlight = false;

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
  let timeoutId;
  try {
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(null), STATUS_MESSAGE_TIMEOUT_MS);
    });
    const reply = await Promise.race([
      chrome.runtime.sendMessage({ type: "grab-status" }),
      timeout,
    ]);
    if (reply && STATUS_TEXT[reply.state]) state = reply.state;
  } catch {
    // A missing worker response is not evidence that Grab itself is down.
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    statusCheckInFlight = false;
  }

  const [text, className] = STATUS_TEXT[state];
  el.textContent = text;
  el.className = className;
}

document.getElementById("openOptions").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

// Detected videos: the worker resolves the active tab's candidates each time
// the popup opens, because the MV3 worker may have been suspended since the
// last look. Rows are rendered as text nodes; details live only in the hover
// title.
const DETECTED_VIDEOS_LIMIT = 8;
const DETECTED_NAME_MAX = 64;
const DETECTED_KIND_MAX = 16;
const DETECTED_QUALITY_MAX = 16;
const DETECTED_URL_MAX = 2048;

function boundedDetectionText(value, max) {
  if (typeof value !== "string") return "";
  const normalized = value.replace(/\s+/g, " ").trim();
  return Array.from(normalized).slice(0, max).join("");
}

function boundedDetectionUrl(value) {
  return typeof value === "string" ? value.slice(0, DETECTED_URL_MAX) : "";
}

/// Bound one worker-supplied row; null when it has no usable label or URL.
function normalizedDetection(video) {
  if (!video || typeof video !== "object") return null;
  const name = boundedDetectionText(video.name, DETECTED_NAME_MAX);
  const url = boundedDetectionUrl(video.url);
  if (!name || !url) return null;
  return {
    name,
    url,
    quality: boundedDetectionText(video.quality, DETECTED_QUALITY_MAX),
    kind: boundedDetectionText(video.kind, DETECTED_KIND_MAX),
  };
}

function detectionTooltip(video) {
  return [video.quality, video.kind, video.url].filter(Boolean).join(" · ");
}

function detectionButton(video) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "video-entry";
  button.textContent = video.name;
  button.title = detectionTooltip(video);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await chrome.runtime.sendMessage({ type: "grab-send-video", url: video.url });
    } catch {
      // The worker or popup went away; the row stays for a retry.
    } finally {
      button.disabled = false;
    }
  });
  return button;
}

function renderDetectedVideos(videos) {
  const section = document.getElementById("detectedVideos");
  const list = document.getElementById("detectedVideosList");
  if (!section || !list) return;
  const fragment = document.createDocumentFragment();
  const bounded = Array.isArray(videos) ? videos.slice(0, DETECTED_VIDEOS_LIMIT) : [];
  for (const raw of bounded) {
    const video = normalizedDetection(raw);
    if (!video) continue;
    const item = document.createElement("li");
    item.append(detectionButton(video));
    fragment.append(item);
  }
  list.replaceChildren(fragment);
  section.hidden = list.childElementCount === 0;
}

async function loadDetectedVideos() {
  try {
    const reply = await chrome.runtime.sendMessage({ type: "grab-video-list" });
    if (reply && Array.isArray(reply.videos)) renderDetectedVideos(reply.videos);
  } catch {
    // The worker may be unreachable; keep the section hidden.
  }
}

checkGrabStatus();
setInterval(checkGrabStatus, STATUS_REFRESH_INTERVAL_MS);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) checkGrabStatus();
});
loadDetectedVideos();
