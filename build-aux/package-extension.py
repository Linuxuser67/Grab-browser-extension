#!/usr/bin/env python3
"""Assemble the exact runtime tree used by Firefox lint and release archives."""

from __future__ import annotations

import argparse
import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

EXCLUDED_DIRECTORIES = {
    ".git",
    ".github",
    "assets",
    "amo-assets",
    "build-aux",
    "node_modules",
    "test",
}
EXCLUDED_FILES = {
    "README.md",
    "package.json",
    "package-lock.json",
}


def assemble(target: str, output: Path) -> None:
    destination = output.resolve()
    if destination == ROOT or ROOT in destination.parents:
        raise ValueError("output directory must be outside the source repository")

    if destination.exists():
        if destination.is_dir():
            shutil.rmtree(destination)
        else:
            destination.unlink()
    destination.mkdir(parents=True)

    for current, directories, filenames in os.walk(ROOT):
        current_path = Path(current)
        relative_directory = current_path.relative_to(ROOT)
        directories[:] = sorted(
            directory
            for directory in directories
            if directory not in EXCLUDED_DIRECTORIES
        )

        for filename in sorted(filenames):
            relative_path = relative_directory / filename
            relative_name = relative_path.as_posix()
            if filename in EXCLUDED_FILES:
                continue
            if filename.startswith("grab-extension-") and filename.endswith(".zip"):
                continue
            if relative_name == "manifest.firefox.json":
                continue
            if target == "firefox" and relative_name == "manifest.json":
                continue

            source = current_path / filename
            if source.is_symlink() or not source.is_file():
                continue
            target_path = destination / relative_path
            target_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target_path)

    if target == "firefox":
        shutil.copy2(ROOT / "manifest.firefox.json", destination / "manifest.json")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=("chrome", "firefox"), required=True)
    parser.add_argument("--output", type=Path, required=True)
    arguments = parser.parse_args()
    assemble(arguments.target, arguments.output)


if __name__ == "__main__":
    main()
