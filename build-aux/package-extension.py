#!/usr/bin/env python3
"""Assemble the explicit runtime file set used by Firefox lint and release archives."""

from __future__ import annotations

import argparse
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# New repository files are not extension runtime files by default. Update this
# list deliberately when a new script, page, icon or license must ship.
RUNTIME_FILES = (
    "LICENSE",
    "LICENSES/LUCIDE-SETTINGS-ICON.txt",
    "background.js",
    "content.js",
    "handoff.js",
    "hls.js",
    "intercept.js",
    "options.html",
    "options.js",
    "popup.html",
    "popup.js",
    "settings.js",
    "shared.js",
    "video-menu.js",
    "video-page-sniffer.js",
    "video-scripts.js",
    "video-sniffer-bridge.js",
    "video-state.js",
    "icons/icon128.png",
    "icons/icon16.png",
    "icons/icon32.png",
    "icons/icon48.png",
)


def validate_output_destination(destination: Path) -> None:
    """Refuse output paths that could replace the checkout or a critical parent."""
    home = Path.home().resolve()
    if (
        destination == ROOT
        or ROOT in destination.parents
        or destination in ROOT.parents
        or destination == Path("/")
        or destination == home
        or destination in home.parents
    ):
        raise ValueError("output directory must be outside the source repository")


def assemble(target: str, output: Path, force: bool = False) -> None:
    if target not in {"chrome", "firefox"}:
        raise ValueError(f"unsupported package target: {target}")

    output = output.expanduser()
    if output.is_symlink():
        raise ValueError("output path must not be a symlink")

    destination = output.resolve()
    validate_output_destination(destination)

    if destination.exists():
        if destination.is_dir():
            try:
                next(destination.iterdir())
            except StopIteration:
                pass
            else:
                if not force:
                    raise ValueError(
                        "output directory is not empty; pass --force to replace it"
                    )
                shutil.rmtree(destination)
        else:
            if not force:
                raise ValueError(
                    "output path already exists; pass --force to replace it"
                )
            destination.unlink()
    destination.mkdir(parents=True, exist_ok=True)

    for relative in RUNTIME_FILES:
        source = ROOT / relative
        resolved = source.resolve()
        if source.is_symlink() or not source.is_file() or ROOT not in resolved.parents:
            raise FileNotFoundError(f"required runtime file is missing or unsafe: {relative}")
        target_path = destination / relative
        target_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target_path)

    manifest_name = "manifest.json" if target == "chrome" else "manifest.firefox.json"
    manifest_source = ROOT / manifest_name
    resolved_manifest = manifest_source.resolve()
    if (
        manifest_source.is_symlink()
        or not manifest_source.is_file()
        or ROOT not in resolved_manifest.parents
    ):
        raise FileNotFoundError(f"required package manifest is missing or unsafe: {manifest_name}")
    shutil.copy2(manifest_source, destination / "manifest.json")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=("chrome", "firefox"), required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--force",
        action="store_true",
        help="replace an existing non-empty output directory or file"
    )
    arguments = parser.parse_args()
    assemble(arguments.target, arguments.output, force=arguments.force)


if __name__ == "__main__":
    main()
