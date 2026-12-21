#!/usr/bin/env bash
set -euo pipefail
export PATH="$HOME/.cargo/bin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> 1/5 Rust clippy & unit tests"
(cd router && cargo clippy --all-targets -- -D warnings && cargo test)

echo "==> 2/5 Build native & wasm32-wasip1 router"
./tools/build-router.sh

echo "==> 3/5 Frontend build stamp & light-dark() colour check"
python3 tools/stamp.py --check
python3 tools/pair_colours.py

echo "==> 4/5 Bridge, MCP relay, native router, WASM identity & Gerber tests"
npm --prefix bridge test

echo "==> 5/5 Real headless Chrome E2E (Desktop 1440x900 + Mobile 390x844 + Live MCP)"
E2E_SCREENSHOTS="${E2E_SCREENSHOTS:-$ROOT/.scratch/e2e}" node tools/e2e.mjs

echo "==> CI PASSED"
