// Grab browser extension: pairing, cookies, and URL handoff.
// Loaded by background.js (Chrome importScripts) or listed before it
// in manifest.firefox.json; all files share one global scope.

/// Grab's local HTTP server. The extension POSTs URLs here instead of using
/// native messaging — no host manifest, no extension IDs, works from Flatpak.
const GRAB_BASE_URL = "http://127.0.0.1:9412";
const GRAB_HTTP_URL = `${GRAB_BASE_URL}/add`;

/// Delays before retrying when Grab answers 429 (its handoff queue is full).
const HANDOFF_RETRY_DELAYS_MS = [300, 900];

/// Grab holds a `?confirm=1` request until the user answers its dialog (it
/// gives up after 120 s); wait a little longer than that.
const CONFIRM_TIMEOUT_MS = 130_000;
/// A pairing handshake is a loopback round trip.
const HELLO_TIMEOUT_MS = 3_000;
/// A Hello challenge older (or newer) than this is stale. The echoed client
/// nonce already binds it to this request; the age bound is a second replay defense.
const MAX_HELLO_CHALLENGE_AGE_MS = 5 * 60_000;
/// The /hello answer is a tiny JSON object; anything larger is not Grab.
const MAX_HELLO_BODY_BYTES = 16 * 1024;
/// Launches Grab without handing it a download. The follow-up HTTP handoff
/// carries the source-page referrer and, when enabled, the prepared cookie
/// snapshot; the grab:// fallback can carry only the target URL.
const GRAB_WAKE_URL = "grab://https/";
/// How long to wait for a cold-started Grab to answer its local server.
/// GTK startup and queue restoration can outlast a short browser-side timeout;
/// falling back early would launch Grab without the cookies this wake was for.
const WAKE_TIMEOUT_MS = 30_000;
const WAKE_POLL_MS = 250;
/// Grab usually answers within the first second of its server being up, so
/// probe fast right after the launch and back off to WAKE_POLL_MS after that.
const WAKE_FAST_POLL_MS = 100;
const WAKE_FAST_WINDOW_MS = 1_000;

// Test hook: shorten the cold-start wait.
let wakeTimeoutMs = WAKE_TIMEOUT_MS;
function _setWakeTimeout(ms) {
  wakeTimeoutMs = ms;
}

/// Tabs showing the "unverified Grab" warning badge. Warned tabs keep their
/// "!" until Grab verifies successfully. The badge outlives the worker, so the
/// set is written through to session storage and rebuilt on startup; without
/// that, a restarted worker forgets which tabs are warned and the next
/// handoff overwrites the warning. Session storage clears with the browser,
/// matching tab-id lifetime.
///
/// Other in-memory coordination (wakeInFlight, deciding, rescanTimers) is
/// intentionally not persisted: it only guards work inside one worker
/// lifetime, and a restart abandons that work anyway.
const WARNED_TABS_KEY = "warnedTabs";
const UNVERIFIED_LISTENER_WARNED_KEY = "unverifiedListenerWarned";
let unverifiedListenerWarned = false;
const unverifiedListenerWarnedReady = (async () => {
  try {
    const stored = await chrome.storage.session.get(UNVERIFIED_LISTENER_WARNED_KEY);
    unverifiedListenerWarned = stored?.[UNVERIFIED_LISTENER_WARNED_KEY] === true;
  } catch {
    // The in-memory guard still prevents repeated warnings during this worker.
  }
})();
class PersistedTabSet extends Set {
  // Ids deleted while the session-storage restore is still in flight:
  // restore must not resurrect them from the stored union. A re-add
  // before restore completes cancels the tombstone.
  _deletedDuringRestore = new Set();
  _restoreDone = false;
  add(tabId) {
    this._deletedDuringRestore.delete(tabId);
    const had = this.has(tabId);
    super.add(tabId);
    if (!had) this._save();
    return this;
  }
  delete(tabId) {
    if (!this._restoreDone) this._deletedDuringRestore.add(tabId);
    const removed = super.delete(tabId);
    if (removed) this._save();
    return removed;
  }
  _save() {
    try {
      const saved = chrome.storage.session.set({ [WARNED_TABS_KEY]: [...this] });
      ignoreRejection(saved);
    } catch {
      // Storage unavailable: the in-memory set still works for this lifetime.
    }
  }
  async restore() {
    try {
      const stored = await chrome.storage.session.get(WARNED_TABS_KEY);
      const ids = stored && stored[WARNED_TABS_KEY];
      if (Array.isArray(ids)) {
        // Union, not replace: a warning added while this read was in flight
        // must survive it, but an id deleted in that window stays deleted.
        // Calls super.add: hydration needs no write-back.
        for (const id of ids) {
          if (tabScope(id) && !this._deletedDuringRestore.has(id)) super.add(id);
        }
      }
    } catch {
      // Nothing to restore.
    } finally {
      this._restoreDone = true;
      this._deletedDuringRestore.clear();
    }
  }
}
const warnedTabs = new PersistedTabSet();
const warnedTabsReady = warnedTabs.restore();

function sendToGrab(url, tabId) {
  const grabUrl = toGrabUrl(url);
  if (!grabUrl) return;
  // Name the tab the user acted on; without an id the browser picks the
  // "current window", which is the wrong one when several are open.
  updateTab(tabId, grabUrl);
}

function updateTab(tabId, url) {
  const r =
    tabId != null && tabId >= 0
      ? chrome.tabs.update(tabId, { url })
      : chrome.tabs.update({ url });
  ignoreRejection(r);
}

const MAX_HANDOFF_COOKIES = 100;
const MAX_HANDOFF_BODY_BYTES = 32 * 1024;
/// Mirrors Grab's MAX_CAPTIONS: a full multi-language tracklist (~30
/// tracks) must fit so preference ordering can select the user's language.
const MAX_HANDOFF_CAPTIONS = 32;
/// Caption cap older Grab builds accept; used for the body-fit floor and
/// the trimmed retry after a 400 from a pre-truncation Grab.
const LEGACY_CAPTION_CAP = 4;

/// Keep repeated cookie-omission explanations consistent across warm and cold sends.
const COOKIE_WARNINGS = Object.freeze({
  permission:
    "Cookie access is not granted. Grant the extension's optional Cookies permission in Options to forward site authentication.",
  authenticationInfo:
    "Firefox authentication-information consent is not granted. The URL was sent without site cookies; turn cookie sharing off and on in Options to grant consent.",
  incognito: "Incognito cookie forwarding is disabled; Grab received the URL without cookies.",
  readFailure:
    "Grab could not read this site's cookies. Check the extension's optional Cookies permission or browser first-party isolation settings; the URL was sent without cookies.",
  startup:
    "Grab did not finish starting in time to receive the browser cookies. It was opened without them; retry after Grab is ready.",
  sourceUnknown:
    "Site cookies were not forwarded because the source page host could not be verified.",
  destinationScope:
    "Some cookies were withheld because their domains do not also apply to the source page.",
});

let sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Test hook: swap the sleep implementation to observe retry delays.
function _setSleep(fn) {
  sleep = fn;
}

// --- Pairing ---------------------------------------------------------------
//
// Any local process can listen on 127.0.0.1:9412 before Grab does. Once the
// user has pasted Grab's pairing code into the options page, the extension
//   1. makes Grab prove it knows the code (GET /hello) before anything else,
//   2. only then sends the page's cookies, and
//   3. signs the request body, so Grab can tell this extension from any other.
// Without a code it still hands URLs off, but never sends cookies.

const SERVER_CONTEXT = "grab-server\u0000";
const CLIENT_CONTEXT = "grab-client\u0000";
// Shared pattern lives in shared.js.
const STATUS_UNVERIFIED = -1;
/// The POST was sent but the answer never arrived (timeout or connection
/// drop): Grab may have accepted it. Never fall back to grab:// here —
/// that would duplicate the download.
const STATUS_MAYBE_SENT = -2;

/// The pairing secret is only stored in extension-origin IndexedDB. Content
/// scripts execute at page origins and cannot read this database.
async function getPairingCode() {
  try {
    return await loadPairingSecret();
  } catch {
    // An unreadable pairing store is unpaired for handoff purposes.
    return "";
  }
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/// HMAC-SHA256(secret, context || message) as lowercase hex.
async function hmacHex(secretHex, context, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    hexToBytes(secretHex),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const data = new TextEncoder().encode(context + message);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, data)));
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/// Run an async operation with an AbortSignal and one deadline. The timer
/// covers every awaited step inside the callback, including optional body reads.
async function withDeadline(ms, task) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await task(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/// fetch() with a deadline that ends when response headers arrive.
async function fetchWithTimeout(url, opts, ms) {
  return withDeadline(ms, (signal) =>
    fetch(url, { ...opts, signal, redirect: "error" }),
  );
}

/// Interval for keeping the MV3 worker awake during a long handoff wait.
const KEEPALIVE_INTERVAL_MS = 20_000;

/// Run `task` while pinging an extension API on a timer. Chrome stops an idle
/// MV3 worker after 30 s, and extension API calls reset that idle timer; the
/// confirm wait below can last two minutes while the user reads Grab's dialog.
/// Best effort only: Chrome's documentation also lists "a fetch() response
/// takes more than 30 seconds to arrive" as a termination condition, and
/// whether pings defer that one is unverified. If the worker stops while an
/// automatic download is paused, intercept.js has already persisted its id in
/// storage.local; the next worker activation resumes it unless Grab accepted
/// the handoff. A protocol that returns before the user answers would remove
/// this wait; the current protocol waits for the user's decision.
async function withWorkerKeepAlive(task, intervalMs = KEEPALIVE_INTERVAL_MS) {
  const ping = () => {
    try {
      const result = chrome.runtime.getPlatformInfo?.();
      ignoreRejection(result);
    } catch {
      // Not available here; the wait just runs without pings.
    }
  };
  const timer = setInterval(ping, intervalMs);
  try {
    return await task();
  } finally {
    clearInterval(timer);
  }
}

/// Read and parse a JSON body without trusting its size: the /hello listener
/// is unverified until the HMAC proof matches, so a local impostor must not be
/// able to stream an unbounded body into the worker. Returns null when the
/// body exceeds `maxBytes`, cannot be read, or is not JSON.
async function readBoundedJson(resp, maxBytes) {
  const declared = Number(resp.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    // Reject before acquiring a reader, but still close the unread response
    // body so an oversized local listener cannot retain its stream/connection.
    try {
      await resp.body?.cancel?.();
    } catch {
      // The body may already be closed or unavailable in a lightweight mock.
    }
    return null;
  }
  let text = "";
  try {
    if (resp.body && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let bytesRead = 0;
      while (bytesRead <= maxBytes) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        bytesRead += chunk.byteLength;
        if (bytesRead > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
    } else if (typeof resp.text === "function") {
      text = await resp.text();
      if (new TextEncoder().encode(text).byteLength > maxBytes) return null;
    } else {
      // Lightweight response mocks may only expose json(); a real response
      // always has a body stream, so this fallback cannot be reached remotely.
      return await resp.json();
    }
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/// GET a JSON body under one deadline. The controller covers the body read:
/// a listener that sends headers and then stalls must not hold a handoff open.
/// A malformed body yields null, which callers treat as unverified.
async function fetchJsonWithTimeout(url, ms, redirect = "error", headers = undefined) {
  return withDeadline(ms, async (signal) => {
    const request = {
      method: "GET",
      signal,
      redirect,
      cache: "no-store",
      ...(headers ? { headers } : {}),
    };
    const resp = await fetch(url, request);
    // Manual fetch redirects are opaque: no Location, headers, or body are
    // exposed, but the response type distinguishes them from network errors.
    if (
      resp.type === "opaqueredirect" ||
      (resp.status >= 300 && resp.status < 400)
    ) {
      return { ok: false, status: resp.status, body: null, redirected: true };
    }
    if (!resp.ok) {
      return { ok: false, status: resp.status, body: null, redirected: false };
    }
    return {
      ok: true,
      status: resp.status,
      body: await readBoundedJson(resp, MAX_HELLO_BODY_BYTES),
      redirected: false,
    };
  });
}

/// Fetch Grab's server-issued challenge, bound to a fresh client nonce.
/// The echoed nonce prevents a local impostor from replaying an earlier signed response.
async function fetchGrabHello() {
  const clientNonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const response = await fetchJsonWithTimeout(
    `${GRAB_BASE_URL}/hello`,
    HELLO_TIMEOUT_MS,
    "manual",
    { "X-Grab-Client-Nonce": clientNonce },
  );
  const proof = response.body && response.body.proof;
  const challenge = response.body && response.body.challenge;
  const challengeFields = typeof challenge === "string"
    ? /^(0|[1-9][0-9]{0,19})\.([0-9a-f]{32})\.([0-9a-f]{64})$/i.exec(challenge)
    : null;
  const timestamp = challengeFields ? Number(challengeFields[1]) : NaN;
  return {
    challenge,
    response,
    proof,
    redirected: response.redirected === true,
    hasValidProof: response.ok &&
      typeof proof === "string" &&
      /^[0-9a-f]{64}$/i.test(proof) &&
      challengeFields !== null &&
      challenge.length <= 118 &&
      Number.isSafeInteger(timestamp) &&
      Math.abs(Date.now() - timestamp) <= MAX_HELLO_CHALLENGE_AGE_MS &&
      challengeFields[2].toLowerCase() === clientNonce,
  };
}

/// Compare Grab's challenge-bound Hello proof with the stored pairing secret.
async function proofMatches(hello, secret) {
  if (!hello.hasValidProof) return false;
  const expected = await hmacHex(secret, SERVER_CONTEXT, hello.challenge);
  return constantTimeEqual(hello.proof, expected);
}

/// An unpaired Grab answers with 503. A paired Grab answers with a fresh,
/// nonce-bound challenge, even when this extension has no pairing code.
/// These response shapes improve listener identification but are not
/// cryptographic authentication; only proofMatches verifies the pairing code.
function isExpectedUnpairedHello(hello) {
  return hello?.response?.status === 503 || hello?.hasValidProof === true;
}

/// Probe the local HTTP endpoint under one body-inclusive deadline.
async function probeGrab(secret = "") {
  const hello = await fetchGrabHello();
  if (hello.redirected) return false;
  if (!secret) return isExpectedUnpairedHello(hello);
  return proofMatches(hello, secret);
}

/// Verify the listener and return its server-issued challenge for the signed /add body.
async function verifyGrabExchange(secret) {
  if (typeof secret !== "string" || secret.length === 0) {
    return { verified: false, challenge: "", rateLimited: false, redirected: false };
  }
  const hello = await fetchGrabHello();
  const verified = await proofMatches(hello, secret);
  return {
    verified,
    challenge: verified ? hello.challenge : "",
    rateLimited: hello.response.status === 429,
    redirected: hello.redirected === true,
  };
}

/// Return whether the current local listener proves possession of the pairing code.
async function verifyGrab(secret) {
  // Preserve transport errors: callers distinguish an unavailable listener
  // (which can be woken) from a reachable listener that fails authentication.
  return (await verifyGrabExchange(secret)).verified;
}

/// True only for a valid tab whose warning badge is still owned by handoff.
function isTabWarned(tabId) {
  return tabScope(tabId) !== null && warnedTabs.has(tabId);
}

/// Reachability is cached across the same URL-only handoff/retry. In unpaired
/// mode, require Grab's documented response shape instead of accepting any
/// arbitrary local HTTP listener as Grab.
async function assertGrabListening(ctx) {
  if (ctx.grabReachable === true) return;
  const hello = await fetchGrabHello();
  if (hello.redirected) {
    ctx.helloRedirected = true;
    throw new Error("Grab's local hello endpoint redirected.");
  }
  if (hello.response?.status === 429) {
    ctx.helloRateLimited = true;
    throw new Error("Grab's local hello endpoint is rate-limited.");
  }
  if (!isExpectedUnpairedHello(hello)) {
    ctx.helloUnrecognized = true;
    throw new Error("Grab's local hello endpoint returned an unexpected response.");
  }
  ctx.grabReachable = true;
}

/// Prefer cookies most likely to carry authentication when the 100-cookie
/// server cap forces a choice. The original order breaks ties deterministically.
function cookieRetentionPriority(cookie) {
  const name = typeof cookie?.name === "string" ? cookie.name : "";
  if (name.toLowerCase() === "cf_clearance") return 0;
  if (name.startsWith("__Host-")) return 1;
  if (name.startsWith("__Secure-")) return 2;
  if (
    /(session|sessid|auth|token|csrf|xsrf|login|jwt|clearance)/i.test(name) ||
    /(?:^|[^a-z0-9])sid(?:$|[^a-z0-9])/i.test(name)
  ) return 3;
  return 4;
}

/// Accept only absolute HTTP(S) source pages and retain just their origin.
/// Page paths and query strings can contain private identifiers or credentials.
function normalizeReferer(value) {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const raw = value.trim();
  if (utf8Bytes(raw) > MAX_GRAB_URL_BYTES) return undefined;
  const url = parseHttpUrl(raw);
  if (!url) return undefined;
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function limitHandoffCookies(cookies) {
  return cookies
    .map((cookie, index) => ({ cookie, index }))
    .sort((a, b) =>
      cookieRetentionPriority(a.cookie) - cookieRetentionPriority(b.cookie) ||
      a.index - b.index
    )
    .slice(0, MAX_HANDOFF_COOKIES)
    .sort((a, b) => a.index - b.index)
    .map(({ cookie }) => cookie);
}

const CAPTION_FORMAT_BY_CONTENT_TYPE = new Map([
  ["text/vtt", "vtt"],
  ["text/webvtt", "vtt"],
  ["application/x-subrip", "srt"],
]);

/// Caption tracks are forwarded only when they share the source page's
/// origin: a page must not steer Grab's caption fetch at an unrelated host,
/// and a send with no known source page forwards none. The exception, applied
/// at the filter call site, is `frameSniffed` provenance: a caption the
/// sniffer itself observed as a network response in the stream's frame, or
/// one named by a same-origin HTTPS track-list config. That trust is
/// frame-requested, not player-issued: the frame's script chose the
/// config, so a page can mint it for its own host - exactly the capability
/// direct .vtt sniffing already grants (the frame could fetch the .vtt
/// itself), accepted as parity. Grab still treats the
/// fetch as untrusted input (https/public-host/size validation,
/// public-DNS lease, no extension-supplied headers; cookie jar scoped).
function captionSharesSourceOrigin(captionUrl, streamUrl, referer) {
  // Fail closed without a source page origin: the stream host is not a
  // reliable anchor (captions often live on another CDN), and a caller that
  // cannot name its page has not earned trust for an arbitrary caption host.
  // Frame-sniffed provenance is filtered separately at the call site.
  if (!referer) return false;
  let caption;
  let anchor;
  try {
    caption = new URL(captionUrl);
    anchor = new URL(referer);
  } catch {
    return false;
  }
  // Same origin, or a subdomain of the source host (caption CDNs are often
  // served as a subdomain); anything unrelated is dropped.
  return (
    caption.origin === anchor.origin ||
    caption.hostname === anchor.hostname ||
    caption.hostname.endsWith(`.${anchor.hostname}`)
  );
}

function normalizeCaptionCandidates(raw, cap = MAX_HANDOFF_CAPTIONS) {
  if (!Array.isArray(raw)) return [];
  const captions = [];
  const seen = new Set();
  // The cap applies after filtering: slicing the raw list first would let
  // invalid candidates crowd out valid ones behind them.
  for (const candidate of raw) {
    if (captions.length >= cap) break;
    if (!candidate || typeof candidate !== "object" || typeof candidate.url !== "string") continue;
    if (!fitsGrabUrl(candidate.url)) continue;
    const parsed = parseHttpUrl(candidate.url);
    if (!parsed || parsed.protocol !== "https:" || seen.has(candidate.url)) continue;
    // Never forward literal-private destinations: Grab re-validates with a
    // guarded resolver, but page-supplied captions must not steer even the
    // paired fetch chain at LAN/loopback literals. Rebinding hostnames
    // remain a documented residual guarded on the Grab side.
    if (isPrivateNetworkHost(parsed.hostname)) continue;
    const path = parsed.pathname.toLowerCase();
    const contentType = typeof candidate.contentType === "string"
      ? candidate.contentType.toLowerCase().split(";")[0].trim()
      : "";
    const typedFormat = CAPTION_FORMAT_BY_CONTENT_TYPE.get(contentType);
    let format = "";
    if (path.endsWith(".vtt") || typedFormat === "vtt") format = "vtt";
    else if (path.endsWith(".srt") || typedFormat === "srt") format = "srt";
    if (!format) continue;
    const language = typeof candidate.language === "string" &&
      candidate.language.length <= 35 &&
      /^[a-zA-Z0-9-]*$/.test(candidate.language)
      ? candidate.language
      : "";
    seen.add(candidate.url);
    // Browser-supplied response headers are deliberately not forwarded. Grab
    // applies its own source Referer and authenticated cookie jar.
    captions.push({
      url: candidate.url,
      headers: [],
      language,
      format,
    });
  }
  return captions;
}

/// Keep the optional manifest hint narrow and tied to its original URL. It
/// travels with both paired and unpaired handoffs; only the signature is
/// pairing-bound.
function normalizeManifestHint(url, rawHint) {
  if (rawHint !== "auto" && rawHint !== "hls" && rawHint !== "dash") return "";
  const parsed = parseHttpUrl(url);
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password
  ) return "";
  // Standard manifest suffixes already carry their protocol; the app only
  // needs the authenticated hint for opaque, extensionless, or misleading
  // media-looking URLs whose response MIME identifies the playlist.
  if (/\.(?:m3u8|m3u|mpd)$/i.test(parsed.pathname)) return "";
  return rawHint;
}

function serializeHandoffBody(url, cookies, userAgent, requestMetadata, captions = []) {
  return JSON.stringify({
    url,
    cookies,
    user_agent: userAgent,
    ...(requestMetadata || {}),
    ...(captions.length > 0 ? { captions } : {}),
  });
}

/// Fit a handoff body into the server's byte budget. Captions trim from
/// the tail first (down to a legacy floor of 4, then fully as a last
/// resort); cookies drop by retention priority between those phases.
/// Returns { body, count } (count = cookies actually serialized) or null
/// when even the URL alone is too large.
function fitHandoffBody(url, cookies, userAgent, requestMetadata, captions = []) {
  const byteLength = utf8Bytes;
  const fit = (body, count) =>
    byteLength(body) <= MAX_HANDOFF_BODY_BYTES ? { body, count } : null;
  let retainedCaptions = captions;
  let body = serializeHandoffBody(url, cookies, userAgent, requestMetadata, retainedCaptions);
  if (byteLength(body) <= MAX_HANDOFF_BODY_BYTES) {
    return fit(body, cookies.length);
  }

  // Captions have their own budget first: trim from the tail (lowest
  // sniff-proximity candidates) down to the legacy floor before dropping
  // any cookies, so a page-supplied tracklist can never crowd out the
  // auth jar — or fail the whole handoff when it cannot fit at all.
  while (retainedCaptions.length > LEGACY_CAPTION_CAP) {
    retainedCaptions = retainedCaptions.slice(0, -1);
    body = serializeHandoffBody(url, cookies, userAgent, requestMetadata, retainedCaptions);
    if (byteLength(body) <= MAX_HANDOFF_BODY_BYTES) {
      return fit(body, cookies.length);
    }
  }

  const dropOrder = cookies
    .map((cookie, index) => ({
      index,
      priority: cookieRetentionPriority(cookie),
      size: byteLength(JSON.stringify(cookie)),
    }))
    .sort((a, b) =>
      b.priority - a.priority || b.size - a.size || b.index - a.index
    );
  const retained = new Set(cookies.map((_, index) => index));
  for (const candidate of dropOrder) {
    retained.delete(candidate.index);
    body = serializeHandoffBody(
      url,
      cookies.filter((_, index) => retained.has(index)),
      userAgent,
      requestMetadata,
      retainedCaptions
    );
    if (byteLength(body) <= MAX_HANDOFF_BODY_BYTES) break;
  }
  // Still oversized with the jar minimized: shed the remaining captions
  // (tail first) rather than failing the handoff over optional metadata.
  while (byteLength(body) > MAX_HANDOFF_BODY_BYTES && retainedCaptions.length > 0) {
    retainedCaptions = retainedCaptions.slice(0, -1);
    body = serializeHandoffBody(
      url,
      cookies.filter((_, index) => retained.has(index)),
      userAgent,
      requestMetadata,
      retainedCaptions
    );
  }
  return fit(body, retained.size);
}

/// Resolve the source page without treating the selected media URL as a
/// source. Prefer the referrer captured at the user action; for tab-based
/// callers that did not provide one, use the live tab URL.
async function sourcePageUrl(ctx) {
  const source = parseHttpUrl(ctx.sourceUrl);
  if (source) return source;
  const referer = parseHttpUrl(ctx.referer);
  if (referer) return referer;
  if (!tabScope(ctx.tabId)) return null;
  try {
    const tab = await chrome.tabs.get(ctx.tabId);
    return parseHttpUrl(tab && tab.url);
  } catch {
    return null;
  }
}

/// A cookie may be forwarded only when its domain also scopes the source page.
/// Browser cookies.getAll(url) already limits it to the destination; this
/// second check prevents a page-controlled manifest host from selecting an
/// unrelated site's cookies.
function cookieDomainMatchesSource(cookie, sourceHost) {
  if (!cookie || typeof cookie.domain !== "string") return false;
  const rawDomain = cookie.domain.trim().toLowerCase();
  const domain = normalizedHost(rawDomain.replace(/^\./, ""));
  const host = normalizedHost(sourceHost);
  if (!domain || !host) return false;
  if (host === domain) return true;
  const isDomainCookie = typeof cookie.hostOnly === "boolean"
    ? cookie.hostOnly === false
    : rawDomain.startsWith(".");
  return isDomainCookie && host.endsWith(`.${domain}`);
}

/// Read cookies in the shape Grab expects. Partitioned cookies are detected but
/// deliberately excluded: Grab's Netscape cookie jar cannot preserve their
/// partition key, so exporting them as ordinary cookies would widen their scope.
/// Errors propagate so the URL-only fallback can be accompanied by a warning.
async function readCookies(url, storeId, ctx) {
  // Last check before the cookie API: resolving the store may have taken a
  // while, and the user may have flipped forwarding off since.
  if (!(await loadForwardCookies())) return [];
  // The cold-start preflight calls readCookies before the authenticated POST
  // performs its own final consent check. Keep the boundary here as well so
  // no Firefox cookie API read happens before authenticationInfo consent.
  if (!(await hasAuthenticationInfoConsent())) {
    ctx.cookieWarning = COOKIE_WARNINGS.authenticationInfo;
    return [];
  }
  // Automatic browser downloads have already passed the destination URL
  // through the browser's cookie policy. Their cookie API query is scoped to
  // that URL, so a page referrer (which may be absent or another host) must
  // not remove cookies the browser selected for the download.
  const interceptedDownload = ctx.interceptedDownload === true;
  const sourceUrl = interceptedDownload ? parseHttpUrl(ctx.referer) : await sourcePageUrl(ctx);
  if (!interceptedDownload && !sourceUrl) {
    ctx.cookieWarning = COOKIE_WARNINGS.sourceUnknown;
    return [];
  }
  // cookies.getAll({ url }) is destination-scoped, but it does not reproduce
  // the initiating request's SameSite context. Without a trustworthy same-
  // origin referrer, Strict cookies must not cross the browser/app boundary.
  // Exact-origin matching is intentionally conservative: without a public
  // suffix list, treating sibling subdomains as same-site would be unsafe.
  const destinationUrl = interceptedDownload ? parseHttpUrl(url) : null;
  const allowStrictCookies = !!(
    interceptedDownload &&
    sourceUrl &&
    destinationUrl &&
    sourceUrl.origin === destinationUrl.origin
  );
  const filter = storeId ? { url, storeId } : { url };
  let all;
  try {
    // With partitionKey={} modern browsers return partitioned and unpartitioned
    // cookies. Older browser versions may reject this filter; fall back to the
    // supported unpartitioned-only query.
    all = await chrome.cookies.getAll({ ...filter, partitionKey: {} });
  } catch {
    all = await chrome.cookies.getAll(filter);
  }

  const partitioned = all.filter((cookie) => cookie.partitionKey != null);
  const nonPartitioned = all.filter((cookie) => cookie.partitionKey == null);
  const inSourceScope = nonPartitioned.filter((cookie) => {
    if (interceptedDownload) {
      return allowStrictCookies || String(cookie.sameSite).toLowerCase() !== "strict";
    }
    return cookieDomainMatchesSource(cookie, sourceUrl.hostname);
  });
  if (partitioned.length > 0) {
    const partitionWarning =
      `${partitioned.length} partitioned cookie(s) were not forwarded because Grab's cookie-file format cannot preserve their partition isolation.`;
    ctx.cookieWarning = ctx.cookieWarning
      ? `${ctx.cookieWarning} ${partitionWarning}`
      : partitionWarning;
  }
  if (inSourceScope.length < nonPartitioned.length) {
    ctx.cookieWarning = ctx.cookieWarning
      ? `${ctx.cookieWarning} ${COOKIE_WARNINGS.destinationScope}`
      : COOKIE_WARNINGS.destinationScope;
  }
  const cookies = inSourceScope.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    host_only: c.hostOnly,
    path: c.path,
    secure: c.secure,
    expiration_date: c.expirationDate,
  }));
  return limitHandoffCookies(cookies);
}

/// Cookie stores that are private by identity, even when the caller's context
/// has no incognito flag. Firefox names its private-browsing store
/// "firefox-private"; containers (firefox-container-N) keep their isolation.
function isPrivateCookieStoreId(storeId) {
  return typeof storeId === "string" && /^firefox-private(?:-|$)/i.test(storeId);
}

/// True when the handoff comes from a private browsing context. Store IDs are
/// checked too: a caller can pass an explicit private store without the flag.
function isPrivateHandoffContext(ctx) {
  return !!ctx && (
    ctx.incognito === true ||
    ctx.privateContext === true ||
    isPrivateCookieStoreId(ctx.cookieStoreId)
  );
}

/// Resolve the cookie store for a handoff context. Returns a store ID string,
/// undefined for the default store, or null when cookies must not be sent.
/// Incognito cookie forwarding is intentionally disabled. Firefox download items
/// carry cookieStoreId, preserving non-private container isolation without a
/// tab ID; Chrome tabs can still be resolved through their store list.
async function resolveStoreId(ctx) {
  if (ctx && ctx.incognito === true) return null;

  const explicitStoreId = ctx && ctx.cookieStoreId;
  if (typeof explicitStoreId === "string" && explicitStoreId) {
    // Check the store itself before trusting it: an explicit private store can
    // arrive without incognito metadata.
    if (isPrivateCookieStoreId(explicitStoreId)) return null;
    return explicitStoreId;
  }

  const tabId = ctx && ctx.tabId;
  if (tabScope(tabId)) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      tab = undefined;
    }
    // Capture the source URL alongside the cookie store, before a cold-start
    // wake navigates the tab away. Never infer it from the selected media URL.
    if (ctx && !parseHttpUrl(ctx.sourceUrl) && !parseHttpUrl(ctx.referer)) {
      const sourceUrl = parseHttpUrl(tab && tab.url);
      if (sourceUrl) ctx.sourceUrl = sourceUrl.href;
    }
    // A tab lookup can reveal a private context even when the caller lacked
    // incognito metadata; never read that store's cookies.
    if (tab && tab.incognito === true) {
      if (ctx) ctx.privateContext = true;
      return null;
    }
    if (tab && tab.cookieStoreId) {
      if (isPrivateCookieStoreId(tab.cookieStoreId)) {
        // The store id alone proves a private context; never forward its referer.
        if (ctx) ctx.privateContext = true;
        return null;
      }
      return tab.cookieStoreId; // Firefox containers.
    }

    // Chrome: match the tab against the stores' tabIds.
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      if (Array.isArray(stores)) {
        const match = stores.find(
          (s) => Array.isArray(s.tabIds) && s.tabIds.includes(tabId)
        );
        if (match) return match.id;
      }
    } catch {}
  }
  return undefined; // Default store.
}

/// Preserve the caller's context object because warning fields are written
/// back to it. Reject malformed contexts instead of silently replacing them
/// with a local object whose warnings the caller cannot observe.
function requireHandoffContext(ctx = {}) {
  if (ctx === null || typeof ctx !== "object" || Array.isArray(ctx)) {
    throw new TypeError("Handoff context must be a non-array object.");
  }
  return ctx;
}

/// Resolve browser cookies only after the paired Grab listener is verified.
/// Warning and prepared-snapshot state stays on the existing handoff context.
async function resolveHandoffCookies(url, ctx, secret) {
  if (!secret) return [];

  if (!(await loadForwardCookies())) {
    // The user turned cookie forwarding off: skip permission/store checks and
    // discard any stale prepared snapshot.
    ctx.preparedCookies = undefined;
    return [];
  }
  if (!(await hasAuthenticationInfoConsent())) {
    // Firefox's data-collection opt-in is distinct from the Cookies permission.
    // Existing installs that have not granted it must remain URL-only.
    ctx.preparedCookies = undefined;
    ctx.cookieWarning = COOKIE_WARNINGS.authenticationInfo;
    return [];
  }
  if (!cookiePermissionAllowsRead(await hasCookiePermission())) {
    // Pairing alone is not enough: cookie forwarding also needs permission.
    ctx.cookieWarning = COOKIE_WARNINGS.permission;
    return [];
  }
  if (
    Array.isArray(ctx.preparedCookies) &&
    ctx.preparedCookieSecret === secret
  ) {
    // Reuse the preflight snapshot instead of reading after grab:// navigation.
    // A snapshot stamped with another secret was prepared before an
    // unpair/rotation and must not be sent under this one.
    return ctx.preparedCookies;
  }
  ctx.preparedCookies = undefined;

  try {
    const storeId = await resolveStoreId(ctx);
    if (storeId === null) {
      ctx.cookieWarning = COOKIE_WARNINGS.incognito;
      return [];
    }
    return await readCookies(url, storeId, ctx);
  } catch {
    ctx.cookieWarning = COOKIE_WARNINGS.readFailure;
    return [];
  }
}

/// Build a byte-bounded request body and sign the exact serialized body.
/// Returns null when even the URL-only request exceeds Grab's body limit.
async function buildSignedRequest(url, cookies, userAgent, requestMetadata, captions, secret) {
  const fitted = fitHandoffBody(url, cookies, userAgent, requestMetadata, captions);
  if (fitted === null) return null;

  const headers = { "Content-Type": "application/json" };
  if (secret) {
    headers["X-Grab-Token"] = await hmacHex(secret, CLIENT_CONTEXT, fitted.body);
  }
  return {
    body: fitted.body,
    headers,
    sentCookieCount: fitted.count,
  };
}

/// POST one URL to Grab and wait for its answer to the confirm dialog.
/// Resolves to the HTTP status, 0 when Grab can't be reached (not running),
/// STATUS_UNVERIFIED when the listener could not prove it is Grab, or
/// STATUS_MAYBE_SENT when the POST may have reached Grab but the answer
/// was lost (timeout). The caller must not fall back to grab:// on
/// STATUS_MAYBE_SENT — that would risk a duplicate download.
async function postToGrab(url, ctx = {}) {
  ctx = requireHandoffContext(ctx);
  ctx.helloRedirected = false;
  ctx.helloUnrecognized = false;
  ctx.helloRateLimited = false;
  // Preserve warnings produced by the cold-start cookie preflight when its
  // prepared snapshot is reused for the authenticated retry.
  if (!Array.isArray(ctx.preparedCookies)) {
    delete ctx.cookieWarning;
  }
  // Match Grab's Rust String::len() check (UTF-8 bytes), avoiding a network
  // round trip for URLs that Grab will reject with HTTP 414.
  if (typeof url !== "string" || utf8Bytes(url) > MAX_GRAB_URL_BYTES) {
    return 414;
  }
  let secret;
  try {
    secret = await getPairingCode();
  } catch {
    return 0; // Storage unreachable; treat as Grab not running.
  }
  // Explicit sends may remain URL-only, but automatic interception must never
  // accept an unsigned POST if the user unpairs between the outer guard and here.
  if (ctx.requirePairing === true && !secret) return STATUS_UNVERIFIED;
  let cookies = [];
  let verifiedChallenge = "";
  if (!secret) {
    try {
      // Require the documented /hello response shape even when unpaired.
      // This identifies the expected endpoint but does not authenticate it.
      await assertGrabListening(ctx);
    } catch {
      return ctx.helloRedirected || ctx.helloUnrecognized || ctx.helloRateLimited
        ? STATUS_UNVERIFIED
        : 0;
    }
  } else {
    let verification;
    // The wake poll already proved this listener holds the pairing code, and
    // its timestamped challenge is still fresh: reuse it instead of a second
    // /hello round trip. It is consumed here, and a rotated code invalidates
    // the reuse (fail-safe: the normal verification runs again).
    const wake = ctx.wakeChallenge;
    delete ctx.wakeChallenge;
    const wakeChallenge =
      wake && wake.secret === secret && typeof wake.challenge === "string"
        ? wake.challenge
        : "";
    if (wakeChallenge) {
      verification = {
        verified: true,
        challenge: wakeChallenge,
        rateLimited: false,
        redirected: false,
      };
    } else {
      try {
        verification = await verifyGrabExchange(secret);
      } catch {
        return 0; // Grab not reachable.
      }
    }
    if (!verification.verified) {
      ctx.helloRateLimited = verification.rateLimited === true;
      ctx.helloRedirected = verification.redirected === true;
      return STATUS_UNVERIFIED;
    }
    verifiedChallenge = verification.challenge;

    // Cookies are sent only after the paired listener proves its identity.
    // Incognito tabs remain URL-only and Firefox container scoping is retained.
    cookies = await resolveHandoffCookies(url, ctx, secret);
    // An unpair/rotation landing during verification or cookie resolution
    // revokes the secret this attempt captured: do not post under it.
    if ((await getPairingCode()) !== secret) return STATUS_UNVERIFIED;
  }
  let body, headers, sentCookieCount = 0;
  try {
    // userAgent travels with the cookies: cf_clearance is UA-bound, so Grab
    // applies it to its HTTP client and yt-dlp alongside the jar.
    const userAgent =
      typeof navigator !== "undefined" && navigator.userAgent
        ? navigator.userAgent
        : undefined;
    // The referer is normalized to the source origin (no path, query or
    // fragment), so even the unverified unpaired listener learns only the
    // site the URL came from. Private contexts never forward it.
    const referer = isPrivateHandoffContext(ctx)
      ? undefined
      : normalizeReferer(ctx.referer);
    // Captions and the manifest hint are page metadata, not credentials:
    // unpaired sends carry them too (cookies still require pairing).
    const manifestHint = normalizeManifestHint(url, ctx.manifestHint);
    // Retrying postToGrab verifies a fresh Hello challenge and creates a new Add nonce for each POST.
    const requestMetadata = {
      ...(referer ? { referer } : {}),
      ...(manifestHint ? { manifest_hint: manifestHint } : {}),
      ...(secret
        ? {
            timestamp_ms: Date.now(),
            nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
            ...(verifiedChallenge ? { hello_challenge: verifiedChallenge } : {}),
          }
        : {}),
    };
    const captions = normalizeCaptionCandidates(
      (Array.isArray(ctx.captions) ? ctx.captions : []).filter(
        (candidate) =>
          candidate?.frameSniffed === true ||
          captionSharesSourceOrigin(candidate?.url, url, ctx.referer),
      ),
      ctx.legacyCaptionCap ? LEGACY_CAPTION_CAP : MAX_HANDOFF_CAPTIONS,
    );
    // ctx.sentCaptionCount is recorded after body fitting below; the
    // retry guard must use the count actually serialized, not this
    // normalized pre-fit count.
    // Preserve high-value cookies within the payload budget; don't drop the jar
    // as the first fallback. The builder signs the exact body it returns.
    let request = await buildSignedRequest(
      url, cookies, userAgent, requestMetadata, captions, secret,
    );
    if (request === null) return 413;
    ({ body, headers, sentCookieCount } = request);

    // A toggle flipped off, cookies permission revoked, or pairing
    // rotated while the body was built must not send a jar the user just
    // withdrew: pairing change aborts (the signature is under the old
    // secret); the others rebuild and re-sign the URL-only body.
    if (secret && (await getPairingCode()) !== secret) {
      return STATUS_UNVERIFIED;
    }
    if (
      sentCookieCount > 0 &&
      (!(await loadForwardCookies()) ||
        !cookiePermissionAllowsRead(await hasCookiePermission()) ||
        !(await hasAuthenticationInfoConsent()))
    ) {
      request = await buildSignedRequest(
        url, [], userAgent, requestMetadata, captions, secret,
      );
      if (request === null) return 413;
      ({ body, headers, sentCookieCount } = request);
    }
  } catch {
    return 0; // Crypto failed; POST never sent, safe to fall back.
  }
  // Recorded for the retry guard in postToGrabWithRetry: the count
  // actually serialized after body fitting (which may have trimmed
  // captions), not the normalized count built above.
  try {
    ctx.sentCaptionCount = JSON.parse(body).captions?.length ?? 0;
  } catch {
    ctx.sentCaptionCount = 0;
  }
  try {
    // confirm=1: Grab answers only once the user has approved or declined, so
    // the browser's own download is cancelled only when Grab really took over.
    const resp = await withWorkerKeepAlive(() =>
      fetchWithTimeout(
        `${GRAB_HTTP_URL}?confirm=1`,
        { method: "POST", headers, body },
        CONFIRM_TIMEOUT_MS,
      ),
    );
    const pairingHeader = resp.headers?.get?.("x-grab-pairing");
    if (typeof pairingHeader === "string" && pairingHeader.toLowerCase() === "stale") {
      ctx.pairingWarning =
        "Grab's saved pairing is stale. This handoff required confirmation without browser cookies or captions. Re-pair in Options to restore authenticated handoffs.";
    }
    if (resp.status >= 200 && resp.status < 300) {
      // Any local listener answered; without pairing that proves reachability,
      // not identity. Surface it once instead of treating it as verified.
      if (!secret) ctx.unverifiedListener = true;
      const acceptedHeader = resp.headers?.get?.("x-grab-cookies-accepted");
      if (acceptedHeader !== null && acceptedHeader !== undefined) {
        const accepted = Number(acceptedHeader);
        if (Number.isSafeInteger(accepted) && accepted >= 0 && accepted < sentCookieCount && !ctx.cookieWarning) {
          ctx.cookieWarning = `Grab accepted the URL but discarded ${sentCookieCount - accepted} of ${sentCookieCount} supplied cookies.`;
        }
      }
    }
    return resp.status;
  } catch {
    // Once fetch() has been invoked, a rejection cannot prove that the POST
    // was not delivered. A local connection reset can happen after Grab has
    // accepted the body, regardless of elapsed time. Never trigger grab://
    // fallback from an indeterminate POST outcome.
    return STATUS_MAYBE_SENT;
  }
}

/// POST to Grab, retrying briefly on 429 (queue full). Resolves to the final
/// HTTP status, or 0 when Grab isn't reachable.
async function postToGrabWithRetry(url, ctx = {}, retryDelays = HANDOFF_RETRY_DELAYS_MS) {
  ctx = requireHandoffContext(ctx);
  // Per-send state: never inherit a previous send's legacy cap or count
  // if a caller reuses a context object (explicitSend builds a fresh one
  // per send, but do not rely on every caller doing so).
  delete ctx.legacyCaptionCap;
  ctx.sentCaptionCount = 0;
  let status = await postToGrab(url, ctx);
  // Older Grab builds reject more than 4 captions with 400 for the whole
  // handoff. Captions are optional: retry once at the legacy cap — applied
  // inside the normalizer, after filtering, so invalid raw candidates
  // cannot crowd out valid ones — so the media handoff itself never fails
  // because of caption count.
  if (status === 400 && ctx.sentCaptionCount > LEGACY_CAPTION_CAP) {
    ctx.legacyCaptionCap = true;
    status = await postToGrab(url, ctx);
  }
  for (const delay of retryDelays) {
    if (status !== 429) break;
    await sleep(delay);
    status = await postToGrab(url, ctx);
  }
  return status;
}

/// Set while a cold start is in progress: concurrent sends share one launch
/// instead of each navigating the tab to the wake URL.
let wakeInFlight = null;

/// Read the cookie jar for a store resolved before the wake navigation. The
/// caller starts this read after launching Grab so the two operations overlap,
/// while the source tab's original cookie store remains fixed. The snapshot
/// stays in this short-lived context and is sent only after Grab proves pairing.
async function prepareHandoffCookies(url, ctx, resolvedStoreId = resolveStoreId(ctx), secret = "") {
  // Stamp every exit (including failure snapshots): reuse requires the
  // stamp to match the verified secret, and an unstamped failure snapshot
  // would otherwise fall through to a redundant fresh read.
  ctx.preparedCookieSecret = secret;
  try {
    const storeId = await resolvedStoreId;
    if (storeId === null) {
      ctx.preparedCookies = [];
      ctx.cookieWarning = COOKIE_WARNINGS.incognito;
      return false;
    }

    const cookies = await readCookies(url, storeId, ctx);
    ctx.preparedCookies = cookies;
    return cookies.length > 0;
  } catch {
    ctx.preparedCookies = [];
    ctx.cookieWarning = COOKIE_WARNINGS.readFailure;
    return false;
  }
}

/// Add the startup warning only when a prepared cookie snapshot could not
/// accompany a cold start and no more specific warning already explains why.
function setStartupCookieWarningIfNeeded(ready, ctx) {
  if (
    !ready &&
    Array.isArray(ctx.preparedCookies) &&
    ctx.preparedCookies.length > 0 &&
    !ctx.cookieWarning
  ) {
    ctx.cookieWarning = COOKIE_WARNINGS.startup;
  }
}

/// Update the transient wake badge/title as one ordered pair. API failures
/// are intentionally best-effort; the handoff result is determined separately.
async function updateWakeBadge(tabArg, text, title) {
  try {
    await chrome.action.setBadgeText({ ...tabArg, text });
    await chrome.action.setTitle({ ...tabArg, title });
  } catch {}
}

/// Launch Grab without a URL, then wait for its local server to answer.
/// Called for paired sends only: the retry that follows is authenticated and
/// carries the source-page referer and any permitted cookies (a private
/// context still never forwards the referer). The launch itself sends nothing.
async function wakeGrabAndWait(url, tabId, incognito, ctx = {}) {
  ctx = requireHandoffContext(ctx);
  const secret = await getPairingCode();

  // Resolve the source tab's cookie store before navigation changes the tab,
  // but defer the cookie read until after Grab has been launched.
  let resolvedCookieStoreId;
  let shouldPrepareCookies = false;
  if (secret && incognito !== true && await loadForwardCookies()) {
    // Do not query the optional Cookies permission or resolve a cookie store
    // when forwarding is disabled. These checks are only needed for a cookie
    // snapshot; the URL-only wake still proceeds.
    if (!cookiePermissionAllowsRead(await hasCookiePermission())) {
      ctx.cookieWarning = COOKIE_WARNINGS.permission;
    } else {
      try {
        // The original tab's store must be captured before grab:// navigation.
        resolvedCookieStoreId = await resolveStoreId(ctx);
        shouldPrepareCookies = true;
      } catch {
        ctx.preparedCookies = [];
        // Stamp the failure snapshot like prepareHandoffCookies does:
        // unstamped, the authenticated retry's mandatory stamp check would
        // miss and fall through to a fresh cookie read, sending cookies
        // while the warning above says none were sent.
        ctx.preparedCookieSecret = secret;
        ctx.cookieWarning =
          "Grab could not resolve this site's cookie store. The URL was sent without cookies.";
      }
    }
  }
  const prepareCookies = () =>
    shouldPrepareCookies
      ? prepareHandoffCookies(url, ctx, Promise.resolve(resolvedCookieStoreId), secret)
      : Promise.resolve(false);

  // Concurrent sends share one launch, but each captures its own cookie jar
  // from the store resolved before that tab was navigated.
  if (wakeInFlight) {
    const [ready] = await Promise.all([wakeInFlight, prepareCookies()]);
    setStartupCookieWarningIfNeeded(ready, ctx);
    return ready;
  }
  const tabArg = tabScope(tabId) || {};
  // A warned tab keeps its "!" until a handoff verifies: overwriting it here
  // would clear the visible warning without clearing warnedTabs.
  const keepWarning =
    isTabWarned(tabId);
  const run = (async () => {
    try {
      // Launch through the tab the user acted on before waiting for the cookie
      // snapshot. The browser delegates grab:// to the OS handler; no
      // background tab is created.
      updateTab(tabId, GRAB_WAKE_URL);
      if (!keepWarning) {
        await updateWakeBadge(tabArg, "…", "Starting Grab…");
      }
      const deadline = Date.now() + wakeTimeoutMs;
      const started = Date.now();
      return await withWorkerKeepAlive(async () => {
        while (Date.now() < deadline) {
          // Probe first: Grab may already be up by the time the launch returns.
          try {
            const verification = secret
              ? await verifyGrabExchange(secret)
              : { verified: await probeGrab(), challenge: "" };
            if (verification.verified) {
              if (verification.challenge) {
                // The retry POST reuses this challenge instead of a second
                // /hello; it is consumed (deleted) on that retry.
                ctx.wakeChallenge = { challenge: verification.challenge, secret };
              }
              return true;
            }
          } catch {
            // Not up yet.
          }
          await sleep(
            Date.now() - started < WAKE_FAST_WINDOW_MS
              ? WAKE_FAST_POLL_MS
              : WAKE_POLL_MS,
          );
        }
        return false;
      });
    } finally {
      if (!keepWarning) {
        await updateWakeBadge(tabArg, "", "");
      }
    }
  })();
  wakeInFlight = run;
  try {
    const [ready] = await Promise.all([run, prepareCookies()]);
    setStartupCookieWarningIfNeeded(ready, ctx);
    return ready;
  } finally {
    if (wakeInFlight === run) wakeInFlight = null;
  }
}

/// A newer global warning invalidates a clear that began before it arrived.
/// The category is also stored in session storage because the action badge
/// survives an MV3 worker restart, while ordinary globals do not.
const GLOBAL_WARNING_KIND_KEY = "globalWarningKind";
let globalWarningRevision = 0;
let globalWarningKind = null;
let globalWarningStateTouched = false;
let globalWarningKindWrite = Promise.resolve();

const globalWarningKindReady = (async () => {
  try {
    const stored = await chrome.storage.session.get(GLOBAL_WARNING_KIND_KEY);
    if (!globalWarningStateTouched) {
      const kind = stored && stored[GLOBAL_WARNING_KIND_KEY];
      globalWarningKind = typeof kind === "string" ? kind : null;
    }
  } catch {
    // The badge can still be cleared by a successful handoff in this worker.
  }
})();

function persistGlobalWarningKind(kind) {
  const write = globalWarningKindWrite.catch(() => {}).then(async () => {
    if (kind === null) {
      await chrome.storage.session.remove(GLOBAL_WARNING_KIND_KEY);
    } else {
      await chrome.storage.session.set({ [GLOBAL_WARNING_KIND_KEY]: kind });
    }
  });
  globalWarningKindWrite = write.catch(() => {});
  return globalWarningKindWrite;
}

function currentGlobalWarningRevision() {
  return globalWarningRevision;
}

/// Whether a clear request has been superseded by a newer warning revision
/// or no longer matches the warning kind it was asked to resolve.
function isStaleGlobalWarningClear(expectedRevision, expectedKind) {
  return expectedRevision !== globalWarningRevision ||
    (expectedKind && globalWarningKind !== expectedKind);
}

/// Clear only the global action fallback. Tab-scoped warning overrides remain
/// in place until their own handoff succeeds or their tab closes. A clear
/// started by an older handoff must not erase a warning raised while it waited.
/// When supplied, expectedKind limits cause-specific recovery listeners.
async function clearGlobalWarning(
  expectedRevision = globalWarningRevision,
  expectedKind = null,
) {
  await globalWarningKindReady;
  if (isStaleGlobalWarningClear(expectedRevision, expectedKind)) return;
  try {
    await chrome.action.setBadgeText({ text: "" });
    if (isStaleGlobalWarningClear(expectedRevision, expectedKind)) return;
    await chrome.action.setTitle({ title: "" });
    if (expectedRevision === globalWarningRevision) {
      globalWarningStateTouched = true;
      globalWarningKind = null;
      await persistGlobalWarningKind(null);
    }
  } catch {}
}

/// Put a persistent warning on the originating tab. Video-menu refreshes must not erase it.
async function flagTab(tabId, title, kind = "handoff") {
  if (!title) return;
  const scope = tabScope(tabId);
  if (scope) warnedTabs.add(tabId);
  else {
    globalWarningRevision += 1;
    globalWarningStateTouched = true;
    globalWarningKind = kind;
    await globalWarningKindReady;
    await persistGlobalWarningKind(kind);
  }
  try {
    // The reason lives in the tooltip only: a persistent "!" badge reads as
    // an app-state error and stays after Grab is closed.
    await chrome.action.setTitle({ ...(scope || {}), title });
  } catch {}
}

/// Show the unpaired-listener warning once for the extension session. The
/// listener's identity is intentionally not inferred from an unauthenticated
/// response; the session bit prevents repeated sends from repeatedly replacing
/// the same warning.
async function hasActiveHandoffWarning(tabId) {
  if (isTabWarned(tabId)) return true;
  await globalWarningKindReady;
  return globalWarningKind !== null;
}

async function flagUnverifiedListenerOnce(tabId) {
  await unverifiedListenerWarnedReady;
  // A specific warning already visible on this tab (or globally) must win.
  if (unverifiedListenerWarned || await hasActiveHandoffWarning(tabId)) return;
  // Claim before awaiting storage so concurrent handoffs cannot race.
  unverifiedListenerWarned = true;
  try {
    await chrome.storage.session.set({ [UNVERIFIED_LISTENER_WARNED_KEY]: true });
  } catch {
    // Keep the in-memory guard if session persistence is unavailable.
  }
  await flagTab(
    tabId,
    "Sent to an unverified local listener. Pair with Grab for verified delivery.",
    "unverified",
  );
}


/// Verified pairing ends the unpaired epoch: allow the next unpaired
/// listener to warn again instead of suppressing it forever.
async function resetUnverifiedListenerWarned() {
  if (!unverifiedListenerWarned) return;
  unverifiedListenerWarned = false;
  try {
    await chrome.storage.session.remove(UNVERIFIED_LISTENER_WARNED_KEY);
  } catch {
    // In-memory reset still applies for this worker's lifetime.
  }
}

/// Clear stale pairing warnings only after the newly stored secret proves
/// possession of the Grab listener. The message carries no secret; the worker
/// reads it directly from extension-origin IndexedDB.
async function handlePairingSecretChanged() {
  const code = await getPairingCode();
  if (!SHARED_PAIRING_CODE_RE.test(code)) return false;
  try {
    if (!(await verifyGrab(code))) return false;
    if (await getPairingCode() !== code) return false;
    await resetUnverifiedListenerWarned();
    await clearGlobalWarning(globalWarningRevision, "pairing");
    return true;
  } catch {
    // A failed or unavailable listener does not resolve the warning.
    return false;
  }
}

if (chrome.permissions && chrome.permissions.onAdded &&
    typeof chrome.permissions.onAdded.addListener === "function") {
  chrome.permissions.onAdded.addListener((added) => {
    if (!added || !Array.isArray(added.permissions) ||
        !added.permissions.includes("cookies")) return;
    void clearGlobalWarning(globalWarningRevision, "cookie-permission");
  });
}

/// Explicit user action (context menu, video menu, Alt+G): try the HTTP
/// handoff first, but only fall back to the grab:// navigation when Grab
/// isn't reachable at all (connection failure). If Grab responded — even
/// with 409 (card opened or declined) or 408 — it handled the URL; falling
/// back would duplicate the handoff.
async function explicitSend(url, {
  tabId,
  incognito,
  referer: sourceReferer,
  captions: captionCandidates = [],
  manifestHint,
  cookieStoreId,
} = {}) {
  if (!toGrabUrl(url)) return;
  if (isLoopbackOrLinkLocalUrl(url)) {
    await flagTab(tabId, "This local address cannot be sent to Grab.");
    return;
  }
  // The warned-tab set is rebuilt from session storage after a worker restart.
  await warnedTabsReady;
  const referer = normalizeReferer(sourceReferer);
  // Caption candidates are normalized once at serialization (postToGrab):
  // normalizing here would discard contentType and make the second pass
  // re-derive the format from the URL path alone.
  const captions = Array.isArray(captionCandidates) ? captionCandidates : [];
  const sourceUrl = parseHttpUrl(sourceReferer);
  const ctx = {
    tabId,
    incognito,
    ...(typeof cookieStoreId === "string" && cookieStoreId
      ? { cookieStoreId }
      : {}),
    ...(sourceUrl ? { sourceUrl: sourceUrl.href } : {}),
    ...(referer && sourceReferer !== url ? { referer } : {}),
    ...(captions.length > 0 ? { captions } : {}),
    ...(typeof manifestHint === "string" ? { manifestHint } : {}),
  };
  let status = await postToGrabWithRetry(url, ctx);
  if (status === 0) {
    // Unpaired cold start: nothing in this handoff needs the pairing code,
    // and the grab:// navigation can carry only the URL - not cookies,
    // captions, the manifest hint, the referer or a token - so one
    // navigation is the whole handoff: no wake poll, no second navigation,
    // and the link is not delivered twice. A referer is therefore dropped
    // here; it travels on the ordinary unpaired HTTP handoff when Grab runs.
    if (!(await getPairingCode())) {
      sendToGrab(url, tabId);
      return;
    }
    if (await wakeGrabAndWait(url, tabId, incognito, ctx)) {
      // Grab was closed and has just started: retry over HTTP so the
      // source-page Referer and any permitted cookies travel with the
      // handoff. The grab:// fallback can carry only the target URL.
      status = await postToGrabWithRetry(url, ctx);
    }
  }
  const tabArg =
    tabScope(tabId) ? { tabId } : {};
  if (ctx.pairingWarning) {
    await showPairingWarning(ctx, status);
  } else if (status === 0) {
    // Grab never came up: the OS launches it with the grab:// URL. That
    // fallback cannot carry the source-page Referer or browser cookies, so
    // surface any reason cookie forwarding was unavailable.
    sendToGrab(url, tabId);
    const alreadyWarned =
      isTabWarned(tabId);
    if (ctx.cookieWarning && !alreadyWarned) await showCookieWarning(ctx);
  } else if (status === STATUS_UNVERIFIED) {
    // Something else answers on Grab's port. Don't hand the URL to a
    // stranger; flag it on the toolbar instead.
    if (ctx.helloRedirected) {
      await flagTab(
        tabId,
        "Grab's local /hello endpoint redirected. The listener was not recognised; no URL was sent.",
        "hello-redirect",
      );
    } else if (ctx.helloUnrecognized) {
      await flagTab(
        tabId,
        "The local listener did not return an expected Grab /hello response. No URL was sent.",
        "unverified",
      );
    } else if (ctx.helloRateLimited) {
      await flagTab(
        tabId,
        "Grab is temporarily rate-limiting pairing checks. Try again shortly.",
        "pairing-rate-limit",
      );
    } else {
      await flagTab(tabId, "Grab not recognised. Pair again in Options.", "pairing");
    }
  } else if (status >= 200 && status < 300) {
    if (ctx.cookieWarning) {
      // Cookie-loss details take precedence over the generic unpaired notice.
      // Never replace a warning that is already visible on this tab.
      const alreadyWarned = isTabWarned(tabId);
      if (!alreadyWarned) await showCookieWarning(ctx);
    } else if (ctx.unverifiedListener) {
      await flagUnverifiedListenerOnce(tabId);
    } else {
      // Success: clear any earlier warning.
      try {
        await resetUnverifiedListenerWarned();
        await chrome.action.setBadgeText({ ...tabArg, text: "" });
        await chrome.action.setTitle({ ...tabArg, title: "" });
        if (tabScope(tabId)) warnedTabs.delete(tabId);
      } catch {}
    }
  } else if (status === STATUS_MAYBE_SENT) {
    // The POST may have reached Grab even though its response was lost.
    // Tell the user to inspect Grab before retrying; never navigate to grab://.
    await flagTab(
      tabId,
      "Grab may have received this URL, but the reply was lost. Check Grab before retrying to avoid a duplicate.",
    );
  } else {
    // Concrete HTTP rejections (especially exhausted 429 retries, 408, or
    // 409) need visible feedback. Never fall back to grab:// after a response.
    const title = HANDOFF_HTTP_STATUS_MESSAGES[status] ||
      `Grab could not accept this URL (HTTP ${status}).`;
    await flagTab(tabId, title);
  }
  // STATUS_MAYBE_SENT may have been accepted; never fall back because that
  // risks a duplicate download.
}

const PAIRING_OUTCOME_MESSAGES = Object.freeze({
  409: "Grab's confirmation was declined; the URL was not queued.",
  408: "Grab's confirmation timed out; the URL was not queued.",
  202: "Grab opened a confirmation card but did not queue the URL yet.",
});
const HANDOFF_HTTP_STATUS_MESSAGES = Object.freeze({
  408: "Grab did not respond in time (HTTP 408). Check Grab before retrying.",
  409: "Grab did not queue this URL (HTTP 409). Check the Grab dialog.",
  414: `URL exceeds Grab's ${MAX_GRAB_URL_BYTES}-byte handoff limit; the original download was not handed off.`,
  429: "Grab's queue is full after retries (HTTP 429). Try again after a download finishes.",
});

/// Show why a paired handoff was accepted only after confirmation.
async function showPairingWarning(ctx, status) {
  const outcome = PAIRING_OUTCOME_MESSAGES[status] ||
    "Grab accepted this URL through confirmation-only mode.";
  const detail = (ctx.pairingWarning || "Grab's saved pairing is stale.") +
    " " + outcome + " Re-pair in Options.";
  await flagTab(ctx.tabId, detail, "pairing");
}

/// Show why a handoff was accepted without a fully usable cookie jar.
async function showCookieWarning(ctx) {
  const kind = ctx.cookieWarning === COOKIE_WARNINGS.permission
    ? "cookie-permission"
    : "cookies";
  await flagTab(ctx.tabId, ctx.cookieWarning, kind);
}

// --- Explicit sends -------------------------------------------------------

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const id = info.menuItemId;
  if (id !== "sendToGrab") return;
  // Prefer the top-level tab URL: some context-menu invocations report only
  // a frame/origin URL in info.pageUrl, which is not enough for site extractors.
  // Keep info.pageUrl as a fallback when the browser omits tab.url.
  const pageUrl = tab && typeof tab.url === "string" ? tab.url : info.pageUrl;
  const candidates = [info.linkUrl, info.srcUrl, pageUrl];
  // Magnet links already open in Grab through the OS handler; pass them
  // through unwrapped.
  const magnet = candidates.find(
    (u) => typeof u === "string" && u.toLowerCase().startsWith("magnet:"),
  );
  if (magnet) {
    updateTab(tab && tab.id, magnet);
    return;
  }
  // The generic video menu is page-oriented, like the old yt-dlp flow.
  // Prefer the page in the frame that triggered the menu; stream URLs and
  // their frame-bound captions remain exclusive to the detected-video submenu.
  if (info.mediaType === "video") {
    const videoPageUrl = [info.frameUrl, info.pageUrl, pageUrl].find((url) => toGrabUrl(url));
    if (videoPageUrl) {
      await explicitSend(videoPageUrl, {
        tabId: tab && tab.id,
        incognito: tab && tab.incognito === true,
        referer: videoPageUrl,
        cookieStoreId: tab && tab.cookieStoreId,
      });
    }
    return;
  }
  // Non-video context menus may hand us a direct link or media URL.
  const target = candidates.find((url) => toGrabUrl(url));
  // Prefer the media/link target, but a blob:/data: media URL can't leave
  // the browser — fall back to the page URL so yt-dlp can extract it there.
  // Try the paired HTTP handoff first (sends cookies); fall back to grab://
  // only when Grab isn't reachable at all.
  if (target) {
    const sourceReferer = info.frameUrl || pageUrl;
    await explicitSend(target, {
      tabId: tab && tab.id,
      incognito: tab && tab.incognito === true,
      referer: sourceReferer,
      cookieStoreId: tab && tab.cookieStoreId,
    });
  }
});

// The toolbar button now opens popup.html (default_popup in the manifest),
// which hosts the settings UI directly.

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "send-tab-to-grab") return;
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab && tab.url;
    // Paired HTTP handoff first (sends cookies); grab:// fallback only when
    // Grab isn't reachable at all.
    if (url) {
      await explicitSend(url, {
        tabId: tab.id,
        incognito: tab.incognito === true,
        referer: url,
        cookieStoreId: tab.cookieStoreId,
      });
    }
  } catch {
    if (tab) {
      await flagTab(
        tab.id,
        "Grab could not complete the keyboard handoff. Check Grab before retrying.",
      );
    }
  }
});


const GRAB_STATUS_VERIFIED_CACHE_TTL_MS = 15_000;
const GRAB_STATUS_UNVERIFIED_CACHE_TTL_MS = 2_000;
let cachedGrabStatus = null;
let pendingGrabStatus = null;

async function readGrabStatus(secret) {
  let hello;
  try {
    hello = await fetchGrabHello();
  } catch {
    return { state: "down" };
  }

  // Grab's explicit 503 is its documented response when it has no pairing
  // secret. Report the reachable app as unpaired rather than as an unknown
  // listener; other non-success responses remain unverified.
  if (!secret && hello.response.status === 503) {
    return { state: "running-unpaired" };
  }

  // A response means the local endpoint is reachable, even if it cannot be
  // authenticated. Do not mistake an HTTP/protocol error for a stopped app.
  if (!hello.response.ok || !hello.hasValidProof) {
    return { state: "unverified" };
  }

  // The extension can report reachability without a saved code, but cannot
  // claim an authenticated connection until the proof matches that code.
  if (!secret) return { state: "running-unpaired" };

  try {
    const verified = await proofMatches(hello, secret);
    // Status polling is observational. A verified pairing does not resolve
    // cookie-permission or other handoff warnings, so it must not clear them.
    return { state: verified ? "verified" : "unverified" };
  } catch {
    // Crypto/response failures are not proof that the app is stopped.
    return { state: "unverified" };
  }
}

/// Popup polls every five seconds; a short cache bounds repeated /hello calls.
/// Options can force a fresh probe after the user saves or verifies a code.
async function grabStatus({ force = false } = {}) {
  const secret = await getPairingCode();
  const now = Date.now();
  const cacheTtl =
    cachedGrabStatus && cachedGrabStatus.result.state === "verified"
      ? GRAB_STATUS_VERIFIED_CACHE_TTL_MS
      : GRAB_STATUS_UNVERIFIED_CACHE_TTL_MS;
  if (
    !force &&
    cachedGrabStatus &&
    cachedGrabStatus.secret === secret &&
    now - cachedGrabStatus.checkedAt < cacheTtl
  ) {
    return cachedGrabStatus.result;
  }

  if (!force && pendingGrabStatus && pendingGrabStatus.secret === secret) {
    return pendingGrabStatus.promise;
  }

  const request = { secret, promise: null };
  request.promise = (async () => {
    const result = await readGrabStatus(secret);
    if (pendingGrabStatus === request) {
      cachedGrabStatus = { secret, result, checkedAt: Date.now() };
    }
    return result;
  })();
  pendingGrabStatus = request;

  try {
    return await request.promise;
  } finally {
    if (pendingGrabStatus === request) pendingGrabStatus = null;
  }
}
