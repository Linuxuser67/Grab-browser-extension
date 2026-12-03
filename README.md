# Grab Browser Extension

Send browser downloads, links, images, and videos to the [Grab download manager](https://github.com/Linuxuser67/Grab).

<p align="center">
  <a href="https://addons.mozilla.org/en-US/firefox/addon/grab-extension/"><img src="assets/badges/get-the-addon-firefox.svg" alt="Get the add-on for Firefox" height="60"></a>
  <a href="https://github.com/Linuxuser67/Grab-browser-extension/releases/latest"><img src="assets/badges/github-releases.svg" alt="Download the latest extension release" height="56"></a>
  <a href="https://flatpark.org/apps/io.github.linuxuser67.Grab/"><img src="assets/badges/get-it-on-flatpark.svg" alt="Get Grab on FlatPark" height="56"></a>
</p>

Available for Firefox and Chromium-based browsers. The Grab desktop app is required.

Video detection is opt-in. When enabled, it can inspect pages and matching network responses on every HTTP(S) site where you grant optional site access. For generic-MIME fetch and text-XHR GET responses, it inspects at most the first 16 KiB in page context; response bodies are not forwarded to the extension worker or Grab. There is currently no per-site exclusion list.

Use **Alt+G** to send the current tab, or right-click a link or media item and choose **Download with Grab**.

Without pairing, sends go to whichever process is listening on `127.0.0.1:9412`; pair with Grab for verified delivery.
