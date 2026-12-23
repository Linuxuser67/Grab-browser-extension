const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "..");
const PACKAGER = path.join(ROOT, "build-aux", "package-extension.py");

const EXPECTED_RUNTIME_FILES = [
  "LICENSE",
  "LICENSES/LUCIDE-SETTINGS-ICON.txt",
  "LICENSES/media-bridge.txt",
  "background.js",
  "captions.js",
  "content.js",
  "handoff.js",
  "hls.js",
  "icons/icon128.png",
  "icons/icon16.png",
  "icons/icon32.png",
  "icons/icon48.png",
  "intercept.js",
  "options.html",
  "options.js",
  "popup.html",
  "popup.js",
  "settings.css",
  "settings.js",
  "shared.js",
  "video-menu.js",
  "video-page-sniffer.js",
  "video-scripts.js",
  "video-sniffer-bridge.js",
  "video-state.js"
];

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

    const backgroundSource = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
    const backgroundScriptsMatch = /const BACKGROUND_SCRIPTS = Object\.freeze\((\[[\s\S]*?\])\);/.exec(backgroundSource);
    assert.ok(backgroundScriptsMatch, "the background runtime script list must be discoverable");
    const backgroundScripts = JSON.parse(backgroundScriptsMatch[1].replace(/,\s*]/g, "]"));

    const videoScriptsSource = fs.readFileSync(path.join(ROOT, "video-scripts.js"), "utf8");
    const registeredScripts = [...videoScriptsSource.matchAll(/js:\s*Object\.freeze\((\[[^\]]*\])\)/g)]
      .flatMap((match) => JSON.parse(match[1].replace(/,\s*]/g, "]")));
    const htmlScripts = ["options.html", "popup.html"].flatMap((htmlFile) => {
      const html = fs.readFileSync(path.join(ROOT, htmlFile), "utf8");
      return [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/g)].map((match) => match[1]);
    });
    const firefoxManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.firefox.json"), "utf8"));
    const requiredScripts = new Set([
      ...backgroundScripts,
      ...registeredScripts,
      ...htmlScripts,
      ...firefoxManifest.background.scripts,
    ]);
    for (const script of requiredScripts) {
      assert.ok(chromeFiles.includes(script), `runtime script ${script} must be present in both release packages`);
    }
    assert.deepEqual(
      firefoxFiles,
      chromeFiles,
      "only the root manifest contents differ between browser packages",
    );

    assert.deepEqual(chromeFiles, [...EXPECTED_RUNTIME_FILES, "manifest.json"].sort());
    assert.deepEqual(firefoxFiles, [...EXPECTED_RUNTIME_FILES, "manifest.json"].sort());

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



test("packager rejects filesystem root and home directory output paths", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-roots-"));
  try {
    const source = path.join(temporary, "repository");
    fs.mkdirSync(source);
    const python = [
      "import importlib.util, sys",
      "from pathlib import Path",
      "module_path, source = sys.argv[1:]",
      "spec = importlib.util.spec_from_file_location('package_extension', module_path)",
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      "module.ROOT = Path(source).resolve()",
      "for output in (Path('/'), Path.home().resolve()):",
      "    try:",
      "        module.validate_output_destination(output)",
      "    except ValueError:",
      "        continue",
      "    raise SystemExit(f'unsafe output accepted: {output}')",
    ].join("\n");
    execFileSync("python3", ["-c", python, PACKAGER, source]);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("packager refuses output destinations that contain the user's home", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-home-ancestor-"));
  try {
    const source = path.join(temporary, "repository");
    const homeParent = path.join(temporary, "home-root");
    const home = path.join(homeParent, "user");
    const sentinel = path.join(home, "keep.txt");
    fs.mkdirSync(source);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(sentinel, "must survive");

    const python = [
      "import importlib.util, sys",
      "from pathlib import Path",
      "module_path, source, home, output = sys.argv[1:]",
      "spec = importlib.util.spec_from_file_location('package_extension', module_path)",
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      "module.ROOT = Path(source).resolve()",
      "Path.home = classmethod(lambda _cls: Path(home).resolve())",
      "try:",
      "    module.assemble('chrome', Path(output))",
      "except ValueError as error:",
      "    if 'output directory must be outside the source repository' not in str(error):",
      "        raise",
      "else:",
      "    raise SystemExit('unsafe ancestor of home was accepted')",
      "finally:",
      "    del Path.home",
    ].join("\n");

    execFileSync("python3", ["-c", python, PACKAGER, source, home, homeParent]);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "must survive");
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("packager refuses output destinations that contain the source repository", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-ancestor-"));
  try {
    const source = path.join(temporary, "repository");
    const sentinel = path.join(temporary, "sibling.txt");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "LICENSE"), "fixture license");
    fs.writeFileSync(sentinel, "must survive");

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

    let failure;
    try {
      execFileSync("python3", ["-c", python, PACKAGER, source, temporary], { stdio: "pipe" });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, "an ancestor of the repository must be rejected");
    assert.match(String(failure.stderr), /output directory must be outside the source repository/);
    assert.ok(fs.existsSync(source), "the repository directory must remain intact");
    assert.equal(fs.readFileSync(sentinel, "utf8"), "must survive");
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("packager writes stay in the created directory if it is swapped for a symlink mid-copy", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-race-"));
  try {
    const source = path.join(temporary, "repository");
    const victim = path.join(temporary, "victim");
    fs.mkdirSync(victim);
    fs.mkdirSync(source);
    for (const relative of [...EXPECTED_RUNTIME_FILES, "manifest.json"]) {
      const target = path.join(source, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "fixture");
    }
    const output = path.join(temporary, "staging");
    const realOutput = `${output}-real`;
    const python = [
      "import importlib.util, os, shutil, sys",
      "from pathlib import Path",
      "module_path, source, output, victim = sys.argv[1:]",
      "spec = importlib.util.spec_from_file_location('package_extension', module_path)",
      "module = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(module)",
      "module.ROOT = Path(source).resolve()",
      "real_copyfileobj = shutil.copyfileobj",
      "state = {'swapped': False}",
      "def racy_copyfileobj(src, dst, *args, **kwargs):",
      "    if not state['swapped']:",
      "        state['swapped'] = True",
      "        os.rename(output, output + '-real')",
      "        os.symlink(victim, output)",
      "    return real_copyfileobj(src, dst, *args, **kwargs)",
      "shutil.copyfileobj = racy_copyfileobj",
      "module.assemble('chrome', Path(output))",
      "if not state['swapped']:",
      "    raise SystemExit('the symlink swap was never exercised')",
    ].join("\n");

    execFileSync("python3", ["-c", python, PACKAGER, source, output, victim]);
    assert.deepEqual(fs.readdirSync(victim), [], "no packaged file lands in the swapped-in victim");
    assert.ok(fs.existsSync(path.join(realOutput, "manifest.json")), "packaging completed in the real destination");
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("packager refuses non-empty output directories and preserves their contents", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-nonempty-"));
  try {
    const output = path.join(temporary, "Documents");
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
    assert.ok(failure, "a non-empty output directory must be refused");
    assert.match(String(failure.stderr), /output directory is not empty/);
    assert.equal(fs.readFileSync(sentinel, "utf8"), "preserve me");

    const regularFile = path.join(temporary, "important.txt");
    fs.writeFileSync(regularFile, "do not unlink");
    failure = undefined;
    try {
      execFileSync("python3", [
        PACKAGER, "--target", "chrome", "--output", regularFile,
      ], { stdio: "pipe" });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, "a regular file output path must be refused");
    assert.match(String(failure.stderr), /output path is not a directory/);
    assert.equal(fs.readFileSync(regularFile, "utf8"), "do not unlink");
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("packager refuses to replace an existing package directory", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-replace-"));
  try {
    const output = path.join(temporary, "output");
    execFileSync("python3", [
      PACKAGER, "--target", "chrome", "--output", output,
    ]);
    let failure;
    try {
      execFileSync("python3", [
        PACKAGER, "--target", "firefox", "--output", output,
      ], { stdio: "pipe" });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, "an existing package directory must not be replaced");
    assert.match(String(failure.stderr), /output directory is not empty/);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(output, "manifest.json"), "utf8")),
      JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")),
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("packager CLI rejects the removed --force flag", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-force-flag-"));
  try {
    const output = path.join(temporary, "output");
    let failure;
    try {
      execFileSync("python3", [
        PACKAGER, "--target", "chrome", "--output", output, "--force",
      ], { stdio: "pipe" });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure, "--force must no longer be accepted");
    assert.match(String(failure.stderr), /unrecognized arguments: --force/);
    assert.ok(!fs.existsSync(output), "nothing must be written for a rejected invocation");
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});

test("Firefox manifest declares the data collection permissions matching data sent to Grab", () => {
  const firefoxManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.firefox.json"), "utf8"));
  assert.deepEqual(
    firefoxManifest.browser_specific_settings.gecko.data_collection_permissions,
    {
      required: ["browsingActivity"],
      optional: ["authenticationInfo"],
    },
  );
});

test("packager ignores files outside the explicit runtime allow-list", () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "grab-packaging-allowlist-"));
  try {
    const source = path.join(temporary, "source");
    const output = path.join(temporary, "output");
    const write = (relative, contents = "") => {
      const absolute = path.join(source, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, contents);
    };

    for (const relative of EXPECTED_RUNTIME_FILES) write(relative, relative);
    write("manifest.json", "{}");
    write("manifest.firefox.json", "{}");
    write(".gitignore", "unrelated root file");
    write("new-feature.js", "not part of the allow-list");
    write("nested/README.md", "unrelated nested file");
    write("assets/extra.svg", "unrelated asset");
    write("test/extra.test.js", "unrelated test");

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

    assert.deepEqual(filesUnder(output), [...EXPECTED_RUNTIME_FILES, "manifest.json"].sort());
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
