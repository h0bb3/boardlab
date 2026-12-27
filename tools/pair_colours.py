#!/usr/bin/env python3
"""Verifies that all hex/rgb colours in style.css use light-dark(light, dark) pairs."""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CSS = (ROOT / "style.css").read_text(encoding="utf-8")
# Strip comments
clean = re.sub(r"/\*.*?\*/", "", CSS, flags=re.S)
# Remove all light-dark(...) expressions (non-nested)
stripped = re.sub(r"light-dark\([^()]*\)", "", clean)
bad = []
for lineno, line in enumerate(stripped.splitlines(), 1):
    # Allow white/black inside explicit primary button text or SVG data URLs
    if "url(" in line:
        continue
    for m in re.finditer(r"#[0-9a-fA-F]{3,8}(?![\w-])|rgba?\([^)]*\)", line):
        bad.append((lineno, m.group(0), line.strip()))
if bad:
    for lineno, col, line in bad:
        print(f"style.css:{lineno}: unpaired colour {col} -> {line}", file=sys.stderr)
    sys.exit(1)
print("style.css: all colours use light-dark() pairs")
