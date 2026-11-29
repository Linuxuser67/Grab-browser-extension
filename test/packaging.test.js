const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const PACKAGER = path.join(ROOT, "build-aux", "package-extension.py");

function filesUnder(directory, relative = "") {
  const absolute = path.join(directory, relative);
  return fs.readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    const name = path.posix.join(relative, entry.name);
    return entry.isDirectory() ? filesUnder(directory, name) : [name];
  }).sort();
}

test("Firefox lint and Chrome/Firefox release staging use the same runtime file set", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-"));
  try {
    const chrome = path.join(temporary, "chrome");
    const firefox = path.join(temporary, "firefox");
    execFileSync("python3", [PACKAGER, "--target", "chrome", "--output", chrome]);
    execFileSync("python3", [PACKAGER, "--target", "firefox", "--output", firefox]);

    const chromeFiles = filesUnder(chrome);
    const firefoxFiles = filesUnder(firefox);
    assert.deepEqual(
      firefoxFiles,
      chromeFiles,
      "only the root manifest contents differ between browser packages",
    );

    for (const forbidden of [
      "README.md",
      "package.json",
      "package-lock.json",
      "manifest.firefox.json",
    ]) {
      assert.equal(chromeFiles.includes(forbidden), false, forbidden);
    }
    assert.ok(chromeFiles.includes("manifest.json"));
    for (const runtimeFile of [
      "background.js",
      "handoff.js",
      "intercept.js",
      "video-state.js",
      "video-menu.js",
    ]) {
      assert.ok(chromeFiles.includes(runtimeFile), runtimeFile);
    }

    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(chrome, "manifest.json"), "utf8")),
      JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")),
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(firefox, "manifest.json"), "utf8")),
      JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.firefox.json"), "utf8")),
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
