/// Shared between the background worker and the settings pages.
/// Loaded via importScripts in background.js, and via <script> in
/// popup.html / options.html before their own scripts.

/// Grab rejects longer URLs (HTTP 414); all background modules share this bound.
const MAX_GRAB_URL_BYTES = 2048;

const SHARED_DEFAULTS = {
  interceptDownloads: false,
  // Comma-separated file extensions the browser keeps handling itself.
  skipTypes: "",
  showContextMenu: true,
  // Detect videos playing in tabs (content script + webRequest sniffing)
  // and offer them in the right-click menu.
  detectVideos: true,
  // Minimum download size (MiB) that gets intercepted. 0 intercepts everything.
  minSizeMB: 0,
};

/// Page access is an optional permission: it is requested when the user turns
/// on video detection or pairs for cookie forwarding, never at install time.
/// Together with the optional "webRequest" (video detection) and "cookies"
/// (pairing) permissions it is the only broad access the extension asks for.
const SHARED_PAGE_ORIGINS = ["http://*/*", "https://*/*"];

/// Count the UTF-8 bytes that are sent or persisted for a string.
let utf8Encoder = null;
function utf8Bytes(value) {
  if (!utf8Encoder) utf8Encoder = new TextEncoder();
  return utf8Encoder.encode(value).byteLength;
}

/// Attach a rejection sink to optional browser API promises without
/// assuming every supported browser version returns a Promise.
function ignoreRejection(result) {
  if (result && typeof result.catch === "function") result.catch(() => {});
}

/// Parse an absolute HTTP(S) URL without credentials. Callers retain their
/// own trimming, byte limits, and URL serialization rules.
function parseHttpUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password
    ) return null;
    return url;
  } catch {
    return null;
  }
}

/// True for loopback/link-local literal hosts (localhost names, 127/8,
/// 0/8, 169.254/16, ::1, fe80::/10). Deliberate RFC1918 LAN destinations
/// are not included: a user explicitly clicking a detected LAN stream is
/// a legitimate flow, backstopped by Grab-side guarded fetching.
function isLoopbackOrLinkLocalHost(host) {
  const value = String(host || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (value === "localhost" || value.endsWith(".localhost") || value === "::1") {
    return true;
  }
  if (value.includes(":")) return /^fe[89ab]/.test(value);
  const parts = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!parts) return false;
  const a = Number(parts[1]);
  const b = Number(parts[2]);
  return a === 127 || a === 0 || (a === 169 && b === 254);
}

function toGrabUrl(url) {
  if (typeof url !== "string") return null;
  const delimiter = url.indexOf("://");
  if (delimiter < 0) return null;
  const scheme = url.slice(0, delimiter).toLowerCase();
  if (scheme !== "http" && scheme !== "https") return null;
  // Grab refuses credentials in links: the grab:// URL passes through
  // argv (xdg-open), which other local users can read. Use the parsed URL for
  // serialization too: WHATWG parsing normalizes tabs and other input.
  const parsed = parseHttpUrl(url);
  if (!parsed || parsed.protocol !== `${scheme}:`) return null;
  const destination = parsed.href.slice(parsed.protocol.length + 2);
  return `${GRAB_SCHEME}${scheme}/${destination}`;
}

const fitsGrabUrl = (u) =>
  typeof u === "string" && utf8Bytes(u) <= MAX_GRAB_URL_BYTES;

/// Parse the comma-separated skip-types setting into normalized
/// extensions (trimmed, lowercased, leading dot stripped, empties
/// dropped). Shared by isSkipped and normalizeSettings so the saved
/// setting and the interception check can never drift apart.
const parseSkipTypes = (list) =>
  String(list || "")
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/^\./, ""))
    .filter(Boolean);

function isSkipped(url, skipTypes, filename = "") {
  if (!skipTypes) return false;
  const extensionOf = (value) => {
    const base = String(value).split(/[\\/]/).pop();
    const dot = base.lastIndexOf(".");
    return dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  };
  const extensions = [];
  try {
    extensions.push(extensionOf(new URL(url).pathname));
  } catch {
    // An unparseable URL can still be identified by its filename.
  }
  if (typeof filename === "string" && filename) {
    extensions.push(extensionOf(filename));
  }
  return parseSkipTypes(skipTypes).some((s) => extensions.includes(s));
}

/// Normalize settings at the storage boundary so both UI pages and the
/// service worker consume the same safe shape.
function normalizeSettings(raw = {}) {
  return {
    interceptDownloads: !!raw.interceptDownloads,
    skipTypes: parseSkipTypes(raw.skipTypes).join(", "),
    showContextMenu: raw.showContextMenu !== false,
    detectVideos: raw.detectVideos !== false,
    minSizeMB: Math.max(0, Math.floor(Number(raw.minSizeMB) || 0)),
  };
}

async function getSettings() {
  return normalizeSettings(await chrome.storage.sync.get(SHARED_DEFAULTS));
}

const GRAB_SCHEME = "grab://";

/// Scope an action API call to a real tab; null means use the global default.
function tabScope(tabId) {
  return Number.isInteger(tabId) && tabId >= 0 ? { tabId } : null;
}

/// 64 hex chars (a SHA-256, shown by Grab when pairing).
const SHARED_PAIRING_CODE_RE = /^[0-9a-f]{64}$/;

/// Normalize a pasted pairing code; validation is kept separate.
function normalizePairingCode(raw) {
  return String(raw || "").replace(/\s+/g, "").toLowerCase();
}

/// Whether the extension may forward site cookies to Grab. The toggle lives
/// in local storage beside the pairing code and is independent of it, so
/// pairing and unpairing never changes it. Forwarding is off unless the user
/// explicitly enabled it: cookies are high-value and opt-in.
async function loadForwardCookies() {
  try {
    const stored = await chrome.storage.local.get({ forwardCookies: false });
    return stored.forwardCookies === true;
  } catch {
    return false; // Unknown state: do not forward cookies.
  }
}

/// Store the cookie-forwarding toggle.
async function saveForwardCookies(enabled) {
  await chrome.storage.local.set({ forwardCookies: !!enabled });
}

/// True when video detection has both the optional webRequest permission and
/// access to HTTP(S) pages.
async function hasVideoAccess() {
  try {
    return await chrome.permissions.contains({
      permissions: ["webRequest"],
      origins: SHARED_PAGE_ORIGINS,
    });
  } catch {
    return false;
  }
}

/// Cookie access is a tri-state result. Older browsers without the
/// Permissions API report unknown; handoff may still let cookies.getAll decide,
/// while Options displays the permission state as unavailable.
async function hasCookiePermission() {
  if (typeof chrome.permissions?.contains !== "function") return "unknown";
  try {
    const granted = await chrome.permissions.contains({
      permissions: ["cookies"],
      origins: SHARED_PAGE_ORIGINS,
    });
    return granted ? "granted" : "denied";
  } catch {
    return "unknown";
  }
}

/// Preserve the legacy-browser compatibility path: if the Permissions API
/// does not exist, let cookies.getAll decide. An API error remains fail-closed.
function cookiePermissionAllowsRead(status) {
  return status === "granted" ||
    (status === "unknown" && typeof chrome.permissions?.contains !== "function");
}

// Export for the test hook (Node) without breaking browser globals.
if (typeof module !== "undefined" && module.exports) {
  module.exports = { SHARED_DEFAULTS, SHARED_PAGE_ORIGINS, SHARED_PAIRING_CODE_RE, normalizePairingCode, loadForwardCookies, saveForwardCookies, hasVideoAccess, hasCookiePermission, cookiePermissionAllowsRead, utf8Bytes, parseHttpUrl, isLoopbackOrLinkLocalHost, GRAB_SCHEME, toGrabUrl, fitsGrabUrl, isSkipped, getSettings, tabScope };
}
