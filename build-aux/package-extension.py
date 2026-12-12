#!/usr/bin/env python3
"""Assemble the explicit runtime file set used by Firefox lint and release archives.

POSIX-only: destination pinning uses dir_fd/O_NOFOLLOW, so packaging
targets Linux/macOS (the CI and release environments).
"""

from __future__ import annotations

import argparse
import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# New repository files are not extension runtime files by default. Update this
# list deliberately when a new script, page, icon or license must ship.
RUNTIME_FILES = (
    "LICENSE",
    "LICENSES/LUCIDE-SETTINGS-ICON.txt",
    "LICENSES/media-bridge.txt",
    "background.js",
    "captions.js",
    "content.js",
    "handoff.js",
    "hls.js",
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


def _copy_into(dest_fd: int, relative: str, source: Path) -> None:
    """Copy one file beneath dest_fd without following path components.

    Every directory level is opened relative to its parent fd with
    O_NOFOLLOW and the file itself is created O_EXCL|O_NOFOLLOW, so a
    destination swapped for a symlink after creation cannot redirect
    writes outside the directory that was created.
    """
    parts = Path(relative).parts
    dir_fd = dest_fd
    opened: list[int] = []
    try:
        for part in parts[:-1]:
            try:
                os.mkdir(part, dir_fd=dir_fd)
            except FileExistsError:
                pass
            next_fd = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd
            )
            opened.append(next_fd)
            dir_fd = next_fd
        stat = source.stat()
        out_fd = os.open(
            parts[-1],
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o644,
            dir_fd=dir_fd,
        )
        with os.fdopen(out_fd, "wb") as outfile:
            with open(source, "rb") as infile:
                shutil.copyfileobj(infile, outfile)
            os.utime(
                outfile.fileno(), ns=(stat.st_atime_ns, stat.st_mtime_ns)
            )
    finally:
        for fd in opened:
            os.close(fd)


def assemble(target: str, output: Path) -> None:
    if target not in {"chrome", "firefox"}:
        raise ValueError(f"unsupported package target: {target}")

    output = output.expanduser()
    if output.is_symlink():
        raise ValueError("output path must not be a symlink")

    destination = output.resolve()
    validate_output_destination(destination)

    if destination.exists():
        if not destination.is_dir():
            raise ValueError("output path is not a directory")
        try:
            next(destination.iterdir())
        except StopIteration:
            destination.rmdir()
        else:
            raise ValueError("output directory is not empty; refusing to replace it")

    try:
        destination.mkdir(parents=True, exist_ok=False)
    except FileExistsError:
        raise ValueError(
            "output path changed during packaging; refusing to write into it"
        ) from None

    # Pin the created directory by fd: if it is renamed and replaced with
    # a symlink from here on, O_NOFOLLOW refuses the swap, and writes
    # relative to the fd cannot follow a later rename of a component.
    # The dev/ino comparison refuses a same-shaped real-directory
    # replacement between the lstat and the open below. Residual: a swap
    # between mkdir and lstat is not pinned (mkdir returns no identity to
    # compare against unless done relative to a parent fd), and parent
    # components above the destination are resolved by pathname at
    # mkdir/open time; callers pass freshly created private directories
    # (mkdtemp), and a parent swap before creation cannot be pinned here.
    try:
        created = destination.lstat()
        dest_fd = os.open(
            destination, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        )
        opened = os.fstat(dest_fd)
    except OSError:
        raise ValueError(
            "output path changed during packaging; refusing to write into it"
        ) from None
    if (created.st_dev, created.st_ino) != (opened.st_dev, opened.st_ino):
        os.close(dest_fd)
        raise ValueError(
            "output path changed during packaging; refusing to write into it"
        )
    try:
        for relative in RUNTIME_FILES:
            source = ROOT / relative
            resolved = source.resolve()
            if source.is_symlink() or not source.is_file() or ROOT not in resolved.parents:
                raise FileNotFoundError(f"required runtime file is missing or unsafe: {relative}")
            _copy_into(dest_fd, relative, source)

        manifest_name = "manifest.json" if target == "chrome" else "manifest.firefox.json"
        manifest_source = ROOT / manifest_name
        resolved_manifest = manifest_source.resolve()
        if (
            manifest_source.is_symlink()
            or not manifest_source.is_file()
            or ROOT not in resolved_manifest.parents
        ):
            raise FileNotFoundError(f"required package manifest is missing or unsafe: {manifest_name}")
        _copy_into(dest_fd, "manifest.json", manifest_source)
    finally:
        os.close(dest_fd)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=("chrome", "firefox"), required=True)
    parser.add_argument("--output", type=Path, required=True)
    arguments = parser.parse_args()
    assemble(arguments.target, arguments.output)


if __name__ == "__main__":
    main()
