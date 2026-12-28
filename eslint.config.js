// Flat ESLint config.
//
// The runtime files are classic scripts loaded by name from the manifest and
// pages (no bundler), so the worker files and the settings pages share one
// global scope at runtime. `no-undef` is still meaningful: the cross-file
// globals are derived from the sources that actually load together, so a
// typo or a reference to a name that no file declares is an error.
const fs = require("node:fs");
const path = require("node:path");
const globals = require("globals");

const ROOT = __dirname;

/// Top-level declarations of classic scripts that share one global scope.
/// Mirrors the runtime load lists (BACKGROUND_SCRIPTS, the page <script> tags):
/// extracting them from the files keeps the list from drifting.
function topLevelGlobals(files) {
  const names = {};
  for (const file of files) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    const pattern = /^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)|^(?:const|let|class)\s+([A-Za-z_$][\w$]*)/gm;
    for (const match of source.matchAll(pattern)) {
      names[match[1] || match[2]] = "readonly";
    }
  }
  return names;
}

// The classic scripts end with a test-only CommonJS export hook guarded by
// `typeof module !== "undefined"`, so `module` is a known readonly name in
// browser files; `importScripts` is the worker-only global background.js uses.
const TEST_EXPORT_GLOBAL = { module: "readonly" };
const WORKER_ONLY_GLOBAL = { importScripts: "readonly" };

// Keep in sync with BACKGROUND_SCRIPTS in background.js plus the worker entry.
const WORKER_GLOBALS = topLevelGlobals([
  "shared.js",
  "handoff.js",
  "intercept.js",
  "video-state.js",
  "hls.js",
  "captions.js",
  "video-menu.js",
  "video-scripts.js",
  "background.js",
]);
// popup.html and options.html load shared.js then settings.js before their page script.
const PAGE_GLOBALS = topLevelGlobals(["shared.js", "settings.js"]);

module.exports = [
  {
    ignores: [
      "node_modules/**",
      "assets/**",
      "amo-assets/**",
      "icons/**",
      "test/fixtures/**",
      "tools/**",
      "LICENSES/**",
    ],
  },
  {
    // Worker files: browser + extension APIs, plus the shared worker globals.
    files: [
      "shared.js",
      "handoff.js",
      "intercept.js",
      "video-state.js",
      "hls.js",
      "captions.js",
      "video-menu.js",
      "video-scripts.js",
      "background.js",
    ],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        ...WORKER_GLOBALS,
        ...TEST_EXPORT_GLOBAL,
        ...WORKER_ONLY_GLOBAL,
      },
    },
    rules: {
      "no-undef": "error",
      "no-var": "error",
      "no-unreachable": "error",
    },
  },
  {
    // Content scripts run in an isolated world and do not load shared.js.
    files: ["content.js", "video-sniffer-bridge.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        ...TEST_EXPORT_GLOBAL,
      },
    },
    rules: {
      "no-undef": "error",
      "no-var": "error",
      "no-unreachable": "error",
    },
  },
  {
    // The page-world sniffer has no extension APIs: page code only.
    files: ["video-page-sniffer.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...TEST_EXPORT_GLOBAL,
      },
    },
    rules: {
      "no-undef": "error",
      "no-var": "error",
      "no-unreachable": "error",
    },
  },
  {
    // Settings pages load shared.js and settings.js before their own script.
    files: ["settings.js", "popup.js", "options.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      globals: {
        ...globals.browser,
        ...globals.webextensions,
        ...PAGE_GLOBALS,
        ...TEST_EXPORT_GLOBAL,
      },
    },
    rules: {
      "no-undef": "error",
      "no-var": "error",
      "no-unreachable": "error",
    },
  },
  {
    files: ["test/**/*.js", "eslint.config.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "no-undef": "error",
      "no-var": "error",
      "no-unreachable": "error",
    },
  },
];
