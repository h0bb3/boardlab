#!/usr/bin/env python3
"""Stamps the frontend build into src/version.js (CoreCAD pattern).

    python3 tools/stamp.py           write src/version.js
    python3 tools/stamp.py --check   exit 1 when src/version.js is stale
"""
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "src" / "version.js"


def files():
    found = [ROOT / "index.html", ROOT / "style.css"]
    for p in sorted((ROOT / "assets").rglob("*")):
        if p.is_file() and p.suffix not in (".wasm",) and p.name != ".gitkeep":
            found.append(p)
    for p in sorted((ROOT / "src").rglob("*.js")):
        if p != TARGET:
            found.append(p)
    return [p.relative_to(ROOT).as_posix() for p in found]


def stamp():
    names = files()
    h = hashlib.sha256()
    for name in names:
        h.update(name.encode() + b"\0" + (ROOT / name).read_bytes().replace(b"\r\n", b"\n") + b"\0")
    return (
        "// Written by tools/stamp.py: do not edit.\n"
        f"export const BUILD = '{h.hexdigest()[:10]}';\n"
        f"export const FILES = {json.dumps(names + ['src/version.js'], indent=2)};\n"
    )


def current():
    return TARGET.exists() and TARGET.read_text(encoding="utf-8").replace("\r\n", "\n") == stamp()


if __name__ == "__main__":
    if "--check" in sys.argv:
        if not current():
            print("src/version.js is not current: run python3 tools/stamp.py", file=sys.stderr)
            sys.exit(1)
        print("src/version.js is current")
    else:
        content = stamp()
        TARGET.write_text(content, encoding="utf-8", newline="")
        print("stamped", content.split("'")[1])
