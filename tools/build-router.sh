#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/router"

echo "==> Building native freerouting-rs (release)"
cargo build --release

echo "==> Building wasm32-wasip1 freerouting-rs (release)"
# Omit debug names from the download, keeping compiler and CPU feature metadata.
# A plain cargo build --release --target wasm32-wasip1 retains names for debugging.
cargo rustc --release --target wasm32-wasip1 -- \
  -C link-arg=--strip-all \
  -C link-arg=--keep-section=producers \
  -C link-arg=--keep-section=target_features

mkdir -p "$ROOT/assets/router"
cp "$ROOT/router/target/wasm32-wasip1/release/freerouting-rs.wasm" "$ROOT/assets/router/freerouting-rs.wasm"
ls -lh "$ROOT/router/target/release/freerouting-rs" "$ROOT/assets/router/freerouting-rs.wasm"
