/// Shared between the background worker and the settings pages.
/// Loaded via importScripts in background.js, and via <script> in
/// popup.html / options.html before their own scripts.
/// Load-order dependency: hls.js calls this file's host helpers directly,
/// so shared.js must load first everywhere (the Firefox `scripts` list and
/// BACKGROUND_SCRIPTS both list it first; keep those lists in that order).

/// Grab rejects longer URLs (HTTP 414); all background modules share this bound.
const MAX_GRAB_URL_BYTES = 2048;

/// Upper bound for the minimum-size setting. 1e308 MiB overflows to Infinity
/// once minSizeBytes() multiplies by 1 MiB; that would make every download
/// "below threshold" and silently disable automatic interception. The cap is
/// far above any real download size, so it only catches unrepresentable input.
const MAX_MIN_SIZE_MB = 1_000_000_000_000;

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

const PAIRING_SECRET_DATABASE = "grab-private";
const PAIRING_SECRET_DATABASE_VERSION = 1;
const PAIRING_SECRET_STORE = "secrets";
const PAIRING_SECRET_KEY = "pairingCode";
let pairingSecretDatabasePromise = null;

/// Open storage scoped to the extension origin. Content scripts run at the
/// page origin and therefore cannot read this database.
function openPairingSecretDatabase() {
  if (pairingSecretDatabasePromise) return pairingSecretDatabasePromise;

  const opening = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined" || typeof indexedDB.open !== "function") {
      reject(new Error("Extension-origin IndexedDB is unavailable"));
      return;
    }

    let request;
    try {
      request = indexedDB.open(
        PAIRING_SECRET_DATABASE,
        PAIRING_SECRET_DATABASE_VERSION,
      );
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(PAIRING_SECRET_STORE)) {
        database.createObjectStore(PAIRING_SECRET_STORE);
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      if (settled) {
        database.close();
        return;
      }
      database.onversionchange = () => {
        database.close();
        if (pairingSecretDatabasePromise === opening) {
          pairingSecretDatabasePromise = null;
        }
      };
      settled = true;
      resolve(database);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      reject(request.error || new Error("Could not open pairing-secret storage"));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error("Pairing-secret storage upgrade is blocked"));
    };
  });

  pairingSecretDatabasePromise = opening;
  opening.catch(() => {
    if (pairingSecretDatabasePromise === opening) {
      pairingSecretDatabasePromise = null;
    }
  });
  return opening;
}

function pairingSecretTransactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => {
      reject(transaction.error || new Error("Pairing-secret transaction failed"));
    };
    transaction.onabort = () => {
      reject(transaction.error || new Error("Pairing-secret transaction aborted"));
    };
  });
}

function pairingSecretRequestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      reject(request.error || new Error("Pairing-secret storage request failed"));
    };
  });
}

function normalizeStoredPairingSecret(value) {
  const code = normalizePairingCode(value);
  return SHARED_PAIRING_CODE_RE.test(code) ? code : "";
}

async function removeLegacyPairingSecret() {
  if (typeof chrome.storage.local.remove !== "function") {
    throw new Error("Cannot remove the legacy pairing-secret storage key");
  }
  await chrome.storage.local.remove(PAIRING_SECRET_KEY);
}

/// Read and migrate the machine-local pairing secret. The read/write
/// transaction rechecks the store before migrating so a concurrent new save
/// cannot be overwritten by a stale legacy value.
async function loadPairingSecret() {
  try {
    const database = await openPairingSecretDatabase();
    const readTransaction = database.transaction(PAIRING_SECRET_STORE, "readonly");
    const readDone = pairingSecretTransactionDone(readTransaction);
    const storedRequest = readTransaction.objectStore(PAIRING_SECRET_STORE)
      .get(PAIRING_SECRET_KEY);
    const [stored] = await Promise.all([
      pairingSecretRequestResult(storedRequest),
      readDone,
    ]);

    if (typeof stored === "string") {
      await removeLegacyPairingSecret();
      return normalizeStoredPairingSecret(stored);
    }

    const legacy = await chrome.storage.local.get({ pairingCode: "" });
    const legacyCode = normalizeStoredPairingSecret(legacy.pairingCode);
    const transaction = database.transaction(PAIRING_SECRET_STORE, "readwrite");
    const done = pairingSecretTransactionDone(transaction);
    const store = transaction.objectStore(PAIRING_SECRET_STORE);
    let selected = "";
    const currentRequest = store.get(PAIRING_SECRET_KEY);
    currentRequest.onsuccess = () => {
      if (typeof currentRequest.result === "string") {
        selected = normalizeStoredPairingSecret(currentRequest.result);
      } else {
        selected = legacyCode;
        store.put(selected, PAIRING_SECRET_KEY);
      }
    };
    await done;
    await removeLegacyPairingSecret();
    return selected;
  } catch {
    // An unreadable secret is unpaired; never fall back to exposed storage.
    return "";
  }
}

/// Save or clear the secret in extension-origin storage, then remove any
/// leftover legacy copy. Returns false for malformed non-empty values.
async function savePairingSecret(raw) {
  const code = normalizePairingCode(raw);
  if (code !== "" && !SHARED_PAIRING_CODE_RE.test(code)) return false;

  const database = await openPairingSecretDatabase();
  const transaction = database.transaction(PAIRING_SECRET_STORE, "readwrite");
  const done = pairingSecretTransactionDone(transaction);
  transaction.objectStore(PAIRING_SECRET_STORE).put(code, PAIRING_SECRET_KEY);
  await done;
  await removeLegacyPairingSecret();
  return true;
}



/// Firefox's built-in data-collection consent is separate from optional
/// extension permissions. Chromium does not expose getBrowserInfo(), so its
/// cookie permission path remains unchanged.
function isFirefoxBrowser() {
  return typeof browser !== "undefined" &&
    typeof browser.runtime?.getBrowserInfo === "function";
}

function supportsFirefoxDataCollectionPermissions() {
  return isFirefoxBrowser() &&
    typeof browser.permissions?.request === "function" &&
    typeof browser.permissions?.getAll === "function";
}

/// Fail closed on Firefox when authentication data consent is absent or
/// its current state cannot be read. On Chromium this category is not used.
async function hasAuthenticationInfoConsent() {
  if (!isFirefoxBrowser()) return true;
  if (typeof browser.permissions?.getAll !== "function") return false;
  try {
    const permissions = await browser.permissions.getAll();
    return Array.isArray(permissions.data_collection) &&
      permissions.data_collection.includes("authenticationInfo");
  } catch {
    return false;
  }
}

/// Must be invoked directly from the user action that enables cookie sharing.
/// Firefox accepts ordinary optional permissions, host origins, and the
/// authenticationInfo data-collection category in one atomic permission request.
function requestCookieForwardingPermissions() {
  const firefox = isFirefoxBrowser();
  const permissionsApi = firefox ? browser.permissions : chrome.permissions;
  const request = permissionsApi?.request;
  // Preserve the legacy Chromium path where Permissions API prompting is
  // unavailable; Firefox must fail closed because authenticationInfo cannot
  // otherwise be explicitly granted.
  if (typeof request !== "function") return Promise.resolve(!firefox);
  if (firefox && !supportsFirefoxDataCollectionPermissions()) {
    return Promise.resolve(false);
  }
  const details = {
    permissions: ["cookies"],
    origins: SHARED_PAGE_ORIGINS,
    ...(firefox ? { data_collection: ["authenticationInfo"] } : {}),
  };
  try {
    return Promise.resolve(request.call(permissionsApi, details)).then(Boolean, () => false);
  } catch {
    return Promise.resolve(false);
  }
}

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

/// Normalize URL.hostname for IP and local-host checks. URL parses IPv6
/// literals with brackets, unlike ordinary DNS names.
function normalizedHost(host) {
  const value = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  let end = value.length;
  while (end > 0 && value[end - 1] === ".") end -= 1;
  return value.slice(0, end);
}

/// True for address ranges that are not public destinations. The extension
/// fetch runs with host permissions, so it must not turn page-controlled media
/// URLs into blind requests to a user's LAN.
function isPrivateNetworkHost(host) {
  const value = normalizedHost(host);
  if (
    value === "localhost" ||
    value.endsWith(".localhost") ||
    value.endsWith(".local") ||
    value.endsWith(".internal") ||
    value.endsWith(".home.arpa") ||
    (!value.includes(".") && !value.includes(":"))
  ) return true;

  if (value.includes(":")) {
    // The entire IPv4-compatible ::/96 space (including ::7f00:1), the
    // well-known/local-use NAT64 prefixes, and 6to4 embed IPv4 destinations.
    // They are not safe to treat as ordinary public IPv6 hosts.
    return (
      value.startsWith("::") ||
      value.startsWith("64:ff9b:") ||
      value.startsWith("2002:") ||
      /^fe[89a-f]/.test(value) ||
      /^f[cd]/.test(value) ||
      /^ff/.test(value)
    );
  }

  const ipv4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c, d] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    // IANA reserves 192.0.0.0/24, except the globally reachable .9/.10 anycasts.
    (a === 192 && b === 0 && c === 0 && d !== 9 && d !== 10) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

/// True for loopback/link-local literal hosts (localhost names, 127/8,
/// 0/8, 169.254/16, ::1, fe80::/10). Deliberate RFC1918 LAN destinations
/// are not included: a user explicitly clicking a detected LAN stream is
/// a legitimate flow, backstopped by Grab-side guarded fetching.
function isLoopbackOrLinkLocalHost(host) {
  const value = normalizedHost(host);
  if (
    value === "localhost" ||
    value.endsWith(".localhost") ||
    value === "::1" ||
    value === "::"
  ) return true;
  if (value.includes(":")) {
    if (/^fe[89ab]/.test(value)) return true;
    // IPv4-compatible ::/96 forms, dotted (::127.0.0.1) and URL-normalized
    // hex pair (::7f00:1): same loopback/link-local ranges as the dotted
    // literals below (isPrivateNetworkHost already treats all of ::/96
    // as non-public).
    const compatibleDotted = /^::(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(value);
    if (compatibleDotted) {
      const a = Number(compatibleDotted[1]);
      const b = Number(compatibleDotted[2]);
      return a === 127 || a === 0 || (a === 169 && b === 254);
    }
    // Single-group ::/96 form: URL normalization collapses trailing zero
    // groups, so [::5] (0.0.0.5) and [::a9fe] (0.0.169.254) arrive with one
    // group. The lone group occupies the low 16 bits, so every such host
    // is 0.0.x.x — inside 0/8, which the dotted branch already blocks.
    if (/^::[0-9a-f]{1,4}$/.test(value)) return true;
    const compatibleHex = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
    if (compatibleHex) {
      const hi = Number.parseInt(compatibleHex[1], 16);
      const a = (hi >> 8) & 0xff;
      const b = hi & 0xff;
      return a === 127 || a === 0 || (a === 169 && b === 254);
    }
    // IPv4-mapped forms: ::ffff:a.b.c.d and the URL-normalized hex pair
    // ::ffff:hhhh:hhhh (e.g. [::ffff:127.0.0.1] parses to ::ffff:7f00:1).
    const mapped = /^::ffff:(.+)$/.exec(value);
    if (!mapped) return false;
    const dotted = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(mapped[1]);
    if (dotted) {
      const a = Number(dotted[1]);
      const b = Number(dotted[2]);
      return a === 127 || a === 0 || (a === 169 && b === 254);
    }
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped[1]);
    if (!hex) return false;
    const hi = Number.parseInt(hex[1], 16);
    const a = (hi >> 8) & 0xff;
    const b = hi & 0xff;
    return a === 127 || a === 0 || (a === 169 && b === 254);
  }
  const parts = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!parts) return false;
  const a = Number(parts[1]);
  const b = Number(parts[2]);
  return a === 127 || a === 0 || (a === 169 && b === 254);
}

/// True when a URL's host is a loopback or link-local literal (the same set
/// `isLoopbackOrLinkLocalHost` blocks). Deliberate RFC1918 LAN targets are
/// not loopback/link-local and stay allowed for explicit user sends.
function isLoopbackOrLinkLocalUrl(value) {
  const parsed = parseHttpUrl(value);
  return !!parsed && isLoopbackOrLinkLocalHost(parsed.hostname);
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
    minSizeMB: Math.min(
      MAX_MIN_SIZE_MB,
      Math.max(0, Math.floor(Number(raw.minSizeMB) || 0)),
    ),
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

/// True when the optional scripting permission (dynamic content-script
/// registration) is granted. The worker loads shared.js, unlike
/// settings.js where the options page keeps its own copy.
async function hasVideoScripting() {
  try {
    return await chrome.permissions.contains({ permissions: ["scripting"] });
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
  module.exports = { SHARED_DEFAULTS, SHARED_PAGE_ORIGINS, SHARED_PAIRING_CODE_RE, normalizePairingCode, loadForwardCookies, saveForwardCookies, hasVideoAccess, hasVideoScripting, hasCookiePermission, cookiePermissionAllowsRead, utf8Bytes, parseHttpUrl, normalizedHost, isPrivateNetworkHost, isLoopbackOrLinkLocalHost, isLoopbackOrLinkLocalUrl, GRAB_SCHEME, toGrabUrl, fitsGrabUrl, isSkipped, getSettings, tabScope };
}
