#!/usr/bin/env python3
"""Assemble the explicit runtime file set used by Firefox lint and release archives."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import stat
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


def is_previous_package(destination: Path) -> bool:
    """Return true only for an intact directory produced by this packager."""
    if destination.is_symlink() or not destination.is_dir():
        return False

    expected_files = set(RUNTIME_FILES) | {"manifest.json"}
    expected_directories: set[str] = set()
    for relative in expected_files:
        parts = Path(relative).parts
        for length in range(1, len(parts)):
            expected_directories.add(Path(*parts[:length]).as_posix())

    found_files: set[str] = set()
    for root, directories, files in os.walk(destination, topdown=True, followlinks=False):
        root_path = Path(root)
        relative_root = root_path.relative_to(destination)
        for name in tuple(directories):
            path = root_path / name
            relative = (relative_root / name).as_posix()
            if path.is_symlink() or relative not in expected_directories:
                return False
        for name in files:
            path = root_path / name
            relative = (relative_root / name).as_posix()
            if path.is_symlink() or not path.is_file() or relative not in expected_files:
                return False
            found_files.add(relative)

    if found_files != expected_files:
        return False

    try:
        manifest = json.loads((destination / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return False
    return (
        isinstance(manifest, dict)
        and manifest.get("manifest_version") == 3
        and manifest.get("name") == "Grab"
    )


def remove_previous_package(destination: Path) -> None:
    """Remove a verified package after re-checking it through its parent directory."""
    parent_fd = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        try:
            status = os.stat(destination.name, dir_fd=parent_fd, follow_symlinks=False)
        except FileNotFoundError:
            raise ValueError("output directory changed during packaging") from None
        if not stat.S_ISDIR(status.st_mode):
            raise ValueError(
                "output directory changed during packaging; refusing to remove it"
            )
        # A swap for another real directory between this check and rmtree is
        # still possible; closing that would need validation and deletion
        # through the same descriptor.
        shutil.rmtree(destination.name, dir_fd=parent_fd)
    finally:
        os.close(parent_fd)


def assemble(target: str, output: Path, force: bool = False) -> None:
    if target not in {"chrome", "firefox"}:
        raise ValueError(f"unsupported package target: {target}")

    output = output.expanduser()
    if output.is_symlink():
        raise ValueError("output path must not be a symlink")

    destination = output.resolve()
    validate_output_destination(destination)

    if destination.exists():
        if not destination.is_dir():
            raise ValueError(
                "output path is not a previously assembled Grab package directory"
            )
        try:
            next(destination.iterdir())
        except StopIteration:
            destination.rmdir()
        else:
            if not force:
                raise ValueError(
                    "output directory is not empty; pass --force to replace it"
                )
            if not is_previous_package(destination):
                raise ValueError(
                    "output directory is not a previously assembled Grab package"
                )
            remove_previous_package(destination)

    try:
        destination.mkdir(parents=True, exist_ok=False)
    except FileExistsError:
        # The copy below still resolves paths by name, so a directory renamed
        # in after creation could redirect it; fd-relative copies would be
        # needed to close that residual window.
        raise ValueError(
            "output path changed during packaging; refusing to write into it"
        ) from None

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
        help="replace an existing directory previously assembled by this packager"
    )
    arguments = parser.parse_args()
    assemble(arguments.target, arguments.output, force=arguments.force)


if __name__ == "__main__":
    main()
