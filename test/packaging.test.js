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


test("packager preserves existing output unless --force is explicit", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-force-"));
  try {
    const output = path.join(temporary, "output");
    fs.mkdirSync(output);
    const sentinel = path.join(output, "keep.txt");
    fs.writeFileSync(sentinel, "preserve me");

    let failure;
    try {
      execFileSync("python3", [
        PACKAGER, "--target", "chrome", "--output", output,
      ], { stdio: "pipe" });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, "a non-empty output directory must be rejected");
    assert.match(String(failure.stderr), /output directory is not empty/);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "preserve me");

    execFileSync("python3", [
      PACKAGER, "--target", "chrome", "--output", output, "--force",
    ]);
    assert.equal(fs.existsSync(sentinel), false);
    assert.ok(fs.existsSync(path.join(output, "manifest.json")));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("packager excludes names only at the repository root", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-roots-"));
  try {
    const source = path.join(temporary, "source");
    const output = path.join(temporary, "output");
    const write = (relative, contents = "") => {
      const absolute = path.join(source, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, contents);
    };

    write("manifest.json", "{}");
    write("manifest.firefox.json", "{}");
    write("README.md", "root readme");
    write("package.json", "{}");
    write("package-lock.json", "{}");
    write("grab-extension-dev.zip", "root archive");
    write("test/root-only.js");
    write("assets/root-only.svg");
    write("build-aux/root-only.py");
    write("vendor/test/keep.js");
    write("vendor/assets/keep.svg");
    write("vendor/build-aux/keep.py");
    write("vendor/README.md", "nested readme");
    write("vendor/package.json", "{}");
    write("vendor/grab-extension-nested.zip", "nested archive");
    write("vendor/manifest.firefox.json", "{}");

    const python = [
      "import importlib.util, sys",
      "from pathlib import Path",
      "module_path, source, output = sys.argv[1:]",
      "spec = importlib.util.spec_from_file_location('package_extension', module_path)",
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      "module.ROOT = Path(source).resolve()",
      "module.assemble('chrome', Path(output))",
    ].join("\n");
    execFileSync("python3", ["-c", python, PACKAGER, source, output]);

    for (const excluded of [
      "README.md",
      "package.json",
      "package-lock.json",
      "manifest.firefox.json",
      "grab-extension-dev.zip",
      "test/root-only.js",
      "assets/root-only.svg",
      "build-aux/root-only.py",
    ]) {
      assert.equal(fs.existsSync(path.join(output, excluded)), false, excluded);
    }
    for (const retained of [
      "manifest.json",
      "vendor/test/keep.js",
      "vendor/assets/keep.svg",
      "vendor/build-aux/keep.py",
      "vendor/README.md",
      "vendor/package.json",
      "vendor/grab-extension-nested.zip",
      "vendor/manifest.firefox.json",
    ]) {
      assert.equal(fs.existsSync(path.join(output, retained)), true, retained);
    }
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
