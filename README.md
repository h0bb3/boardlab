# BoardLab

Browser-based AI-assisted electronics & PCB workspace — from requirements and
block diagrams to read-only LCSC/JLCPCB part selection, schematic capture, ERC,
KiCad 9 PCB compilation, local WebAssembly `freerouting-rs` autorouting, DRC,
and RS-274X Gerber + Excellon drill export.

## What Is Included (Steps 1 & 2)

- **Requirements & editable block diagram (`src/eda/project.js`, `src/view/schematic2d.js`):**
  Separates `confirmed`, `assumed` (defaults), and `open` requirements, links
  them to functional blocks and components, and propagates changes live (for
  example swapping **USB-C ↔ USB-A** updates the USB block, swaps `J1`,
  adds/removes 5.1 kΩ CC1/CC2 pull-downs, marks PCB/DRC/fab stale, and shows
  the exact BOM cost delta).
- **Open component library & read-only LCSC/JLCPCB catalog (`src/eda/library.js`):**
  Open symbols with electrical pin types and voltage ratings, KiCad-compatible
  footprints (including RF antenna keepouts), and a curated read-only
  LCSC/JLCPCB snapshot with stock, Basic/Extended feeder tiers, unit price
  breaks, and BOM + bare 2-layer PCB cost estimates. **Read-only: BoardLab
  never places orders.**
- **Schematic editor & deterministic ERC (`src/eda/erc.js`):**
  Interactive 2D schematic canvas with orthogonal wires, local power flags,
  no-connect markers, and ERC detecting output conflicts (TX↔TX), undriven
  inputs (RX↔RX), missing power, voltage-domain mismatches, symbol-to-footprint
  pin-map mismatches, and unconnected pins, alongside explicit unsupported
  rules. Every fix is undoable in one step.
- **Schematic → real KiCad 9 PCB compiler (`src/eda/pcb-compiler.js`):**
  Compiles the verified schematic + footprints + RF antenna keepout zones into
  real `.kicad_pcb` + `.kicad_pro` files ready for autorouting.
- **Local WebAssembly autorouter (`router/`):** `freerouting-rs` (`066f806`,
  pure `std` Rust, `GPL-3.0-only`) compiled to `wasm32-wasip1` and executed in
  a Web Worker with an in-memory WASI Preview 1 harness. Produces byte-identical
  results to native `--deterministic` runs, with explicit UI-consented
  multi-threaded native server fallback for heavy boards.
- **CoreCAD-style MCP server & relay (`bridge/`):**
  - Browser-tab relay: `WS /BoardLab/ws` + Streamable HTTP MCP
    `POST /BoardLab/mcp/<code>`
  - Standalone headless MCP endpoint: `POST /BoardLab/mcp` (native Rust
    engine + server-rendered PNG previews for Blocks, Schematic, and PCB views)
  - Read-only part catalog endpoint: `GET /BoardLab/api/parts`
  - 27 canonical MCP tools: `project_status`, `load_project`,
    `set_requirement`, `add_block`, `search_parts`, `bind_part`, `add_symbol`,
    `connect_pins`, `set_no_connect`, `check_schematic`, `compile_to_pcb`,
    `estimate_cost`, `get_board_state`, `get_selection`, `load_board`,
    `route_board`, `inspect_diff`, `apply_proposal`, `discard_proposal`,
    `run_drc`, `explain_issue`, `set_view`, `preview_board`, `export_files`,
    `undo`, `redo`, plus `boardlab_status`.
- **Mobile-first web app (`index.html`, `src/`):**
  Guided end-to-end **Zigbee 3.0 USB Dongle** AI Designer walkthrough starting
  from *"I want a Zigbee dongle."*, plus bundled open-source KiCad & Specctra
  DSN bench boards (`sonde_xilinx`, `ecc83`, `pic_programmer`).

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
- Headless server MCP: `http://127.0.0.1:8790/BoardLab/mcp`
- Live browser tab MCP: click **Connect** in the web app to copy its
  `http://127.0.0.1:8790/BoardLab/mcp/<code>` URL.

## Tests and CI

```sh
./tools/ci.sh
```

## License

Licensed under the **GNU General Public License v3.0 only (`GPL-3.0-only`)**.
See [LICENSE](LICENSE) and [NOTICE](NOTICE).
