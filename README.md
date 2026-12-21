# Kortlabbet

Browser-based PCB design, autorouting, DRC, and fabrication export — driven by
an AI designer over MCP or the built-in conversation panel.

## What Step 1 Includes

- **Local WebAssembly autorouter (`router/`):** `freerouting-rs` (`066f806`,
  pure `std` Rust, `GPL-3.0-only`) compiled to `wasm32-wasip1` and executed in
  a Web Worker with an in-memory WASI Preview 1 harness. Produces byte-identical
  results to native `--deterministic` runs, with optional multi-threaded native
  server fallback for heavy boards.
- **CoreCAD-style MCP server & relay (`bridge/`):**
  - Browser-tab relay: `WS /Kortlabbet/ws` + Streamable HTTP MCP
    `POST /Kortlabbet/mcp/<code>`
  - Standalone headless MCP endpoint: `POST /Kortlabbet/mcp` (native Rust
    engine + server-rendered PNG previews)
  - Tools: `kortlabbet_status`, `get_board_state`, `get_selection`,
    `load_board`, `route_board`, `inspect_diff`, `apply_proposal`,
    `discard_proposal`, `run_drc`, `explain_issue`, `set_view`,
    `preview_board`, `export_files`, `undo`, `redo`.
- **Mobile-first 2D PCB web app (`index.html`, `src/`):** Interactive pan/zoom
  2D board viewer, layer toggles, click-to-select (`"this"`), DRC issue
  inspector with plain-English explanations, RS-274X Gerber + Excellon `.drl`
  fabrication export, and a live AI Designer demo on open-source KiCad bench
  boards (`sonde_xilinx`, `ecc83`, `pic_programmer`, and Specctra `.dsn`).

## Quick Start

```sh
# 1. Build native + WASM router (requires rustup target add wasm32-wasip1)
./tools/build-router.sh

# 2. Install bridge dependencies
npm --prefix bridge install

# 3. Start local web app + MCP relay + server-fallback router
PORT=8790 ALLOW_LOCAL=1 SERVE_STATIC=1 node bridge/server.js
```

Open `http://127.0.0.1:8790/` in a browser, or connect an MCP client to:
- Headless server MCP: `http://127.0.0.1:8790/Kortlabbet/mcp`
- Live browser tab MCP: click **Connect** in the web app to copy its
  `http://127.0.0.1:8790/Kortlabbet/mcp/<code>` URL.

## Tests and CI

```sh
./tools/ci.sh
```

## License

Licensed under the **GNU General Public License v3.0 only (`GPL-3.0-only`)**.
See [LICENSE](LICENSE) and [NOTICE](NOTICE).
