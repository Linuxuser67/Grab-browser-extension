// Isolated-world bridge for page-world manifest response observations.
// Page messages are untrusted metadata; Grab verifies the response body again.
(function installVideoSnifferBridge(page, extension) {
  "use strict";

  const CHANNEL = "grab-video-response-sniffer-v1";
  const ALLOWED_KINDS = new Set(["hls", "dash", "auto"]);
  if (
    !page ||
    typeof page.addEventListener !== "function" ||
    typeof page.postMessage !== "function" ||
    !extension ||
    !extension.runtime ||
    typeof extension.runtime.sendMessage !== "function"
  ) return;

  function sendToWorker(message) {
    try {
      const result = extension.runtime.sendMessage(message);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // The worker can be restarting or the extension can be updating.
    }
  }

  extension.runtime.onMessage.addListener((message) => {
    if (message && message.type === "grab-disable-video-sniffer") {
      page.postMessage({ channel: CHANNEL, type: "disable" }, "*");
    } else if (message && message.type === "grab-enable-video-sniffer") {
      page.postMessage({ channel: CHANNEL, type: "enable" }, "*");
    }
  });

  page.addEventListener("message", (event) => {
    if (event.source !== page || !event.data || event.data.channel !== CHANNEL) return;
    if (event.data.type === "ping") {
      page.postMessage({ channel: CHANNEL, type: "ready" }, "*");
      return;
    }
    if (event.data.type !== "candidate") return;

    const { url: rawUrl, kind } = event.data;
    if (typeof rawUrl !== "string" || rawUrl.length > 8192 || !ALLOWED_KINDS.has(kind)) return;
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      return;
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password
    ) return;
    sendToWorker({
      type: "grab-manifest-body-detected",
      url: url.href,
      kind,
    });
  });
})(typeof window !== "undefined" ? window : null,
   typeof chrome !== "undefined" ? chrome : null);
