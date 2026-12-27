#!/usr/bin/env python3
"""Regenerate the Tauri icon set from the identity kit (planche 04).

Kit rules applied here (LISEZ-MOI.txt, §02):

  * App icon: the hat, 1024 px square, no rounding.
    Standard (86% width): desktop / iOS / macOS / Windows.
    Maskable (80% width, safe circle): Android adaptive icon.
  * Below the favicon threshold, the quill replaces the hat:
    `icon.ico` (16/32/48) and the small `32x32.png` / `64x64.png`
    come from the plume masters, not from the hat.

`tauri icon` only takes one source, so this script:

  1. derives the Android foreground (hat alone, transparent) from
     the kit's maskable SVG by dropping its background rect;
  2. runs `tauri icon` with src-tauri/icons-source/icon-manifest.json
     (standard default, maskable foreground, #3F5B3A background);
  3. substitutes the small sizes with the plume.

Usage (from the repo root):

    python3 scripts/make-tauri-icons.py [--kit PATH]

--kit defaults to the kit next to this repo. The generated files
under src-tauri/icons/ are committed; re-run only when the kit
changes. Requires rsvg-convert and Pillow.
"""

import argparse
import re
import shutil
import subprocess
import sys
from pathlib import Path

DEFAULT_KIT = Path("../clea-kit-identite-04")
MANIFEST = Path("src-tauri/icons-source/icon-manifest.json")
ICONS = Path("src-tauri/icons")
BACKGROUND_RECT = '<rect width="1024" height="1024" fill="#3F5B3A"/>'


def derive_android_fg(kit: Path) -> None:
    svg = (
        kit
        / "03-Applications/Masquables/SVG/clea-app-papier-sur-jardin-masquable.svg"
    ).read_text(encoding="utf-8")
    stripped, n = re.subn(re.escape(BACKGROUND_RECT), "", svg, count=1)
    if n != 1:
        print(f"background rect not found in {svg}", file=sys.stderr)
        raise SystemExit(1)
    tmp = Path("/tmp/clea-android-fg.svg")
    tmp.write_text(stripped, encoding="utf-8")
    out = MANIFEST.parent / "android-fg.png"
    subprocess.run(
        ["rsvg-convert", "-w", "1024", "-h", "1024", str(tmp), "-o", str(out)],
        check=True,
    )
    print(f"wrote {out}")


def substitute_small_sizes(kit: Path) -> None:
    from PIL import Image

    # icon.ico: kit's jour favicon (16/32/48), identical to the
    # web favicon shipped in public/brand.
    shutil.copy2(kit / "09-Favicons/clea-plume-favicon-jour.ico", ICONS / "icon.ico")
    # 32x32: kit favicon PNG at native size.
    shutil.copy2(
        kit / "09-Favicons/PNG/clea-plume-favicon-jour-32.png", ICONS / "32x32.png"
    )
    # 64x64: normal plume master (32 px and up), downscaled.
    with Image.open(kit / "04-Plume/PNG/clea-plume.png") as src:
        src.convert("RGBA").resize((64, 64), Image.LANCZOS).save(ICONS / "64x64.png")
    print("substituted plume for icon.ico, 32x32.png, 64x64.png")


def restore_legacy_icons(kit: Path) -> None:
    """Legacy square icons: direct resizes of the maskable source.

    `tauri icon` rounds their corners; the kit forbids rounding in
    the source file. The adaptive foreground/background above is
    what modern launchers use; these are the pre-API-26 fallback.
    """
    from PIL import Image

    sizes = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
    with Image.open(
        kit
        / "03-Applications/Masquables/PNG/clea-app-papier-sur-jardin-masquable.png"
    ) as src:
        for density, size in sizes.items():
            src.convert("RGBA").resize((size, size), Image.LANCZOS).save(
                ICONS / f"android/mipmap-{density}/ic_launcher.png"
            )
    print("restored legacy ic_launcher.png (maskable, square, no rounding)")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--kit", type=Path, default=DEFAULT_KIT)
    args = ap.parse_args()
    if not args.kit.is_dir():
        print(f"kit not found: {args.kit}", file=sys.stderr)
        return 1
    derive_android_fg(args.kit)
    subprocess.run(["npx", "tauri", "icon", str(MANIFEST)], check=True)
    substitute_small_sizes(args.kit)
    restore_legacy_icons(args.kit)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
