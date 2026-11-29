#!/usr/bin/env python3
"""Assemble the exact runtime tree used by Firefox lint and release archives."""

from __future__ import annotations

import argparse
import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

EXCLUDED_ROOT_DIRECTORIES = {
    ".git",
    ".github",
    "assets",
    "amo-assets",
    "build-aux",
    "node_modules",
    "test",
}
EXCLUDED_ROOT_FILES = {
    "README.md",
    "package.json",
    "package-lock.json",
}


def assemble(target: str, output: Path, force: bool = False) -> None:
    if target not in {"chrome", "firefox"}:
        raise ValueError(f"unsupported package target: {target}")

    output = output.expanduser()
    if output.is_symlink():
        raise ValueError("output path must not be a symlink")

    destination = output.resolve()
    if destination == ROOT or ROOT in destination.parents:
        raise ValueError("output directory must be outside the source repository")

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

    for current, directories, filenames in os.walk(ROOT):
        current_path = Path(current)
        relative_directory = current_path.relative_to(ROOT)
        at_root = relative_directory == Path(".")
        directories[:] = sorted(
            directory
            for directory in directories
            if not (at_root and directory in EXCLUDED_ROOT_DIRECTORIES)
        )

        for filename in sorted(filenames):
            relative_path = relative_directory / filename
            if relative_path.as_posix() in EXCLUDED_ROOT_FILES:
                continue
            if (
                relative_path.parent == Path(".") and
                filename.startswith("grab-extension-") and
                filename.endswith(".zip")
            ):
                continue
            if relative_path == Path("manifest.firefox.json"):
                continue
            if target == "firefox" and relative_path == Path("manifest.json"):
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
    parser.add_argument(
        "--force",
        action="store_true",
        help="replace an existing non-empty output directory or file",
    )
    arguments = parser.parse_args()
    assemble(arguments.target, arguments.output, force=arguments.force)


if __name__ == "__main__":
    main()
