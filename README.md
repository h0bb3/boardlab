# BoardLab

**Live web app:** <https://boardlab.vibedit.app/>  
**MCP tab relay:** `https://vibedit.app/BoardLab` (click **Connect** in BoardLab to copy your tab's private MCP URL)

Browser-based AI-assisted electronics & PCB workspace — from requirements and
block diagrams to read-only LCSC/JLCPCB part selection, schematic capture, ERC,
KiCad 9 PCB compilation, local WebAssembly `freerouting-rs` autorouting, DRC,
and RS-274X Gerber + Excellon drill export.

## What Is Included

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
- **A board from scratch over MCP:** `load_project({ preset: "blank" })` starts
  an empty board of the size you give. An agent adds catalog parts (an
  ESP32-C3 module, push buttons, pin headers, a regulator and passives beside
  the Zigbee demo's parts), wires them, sets where each part goes with
  `place_component` (PCB millimetres, Y up), compiles, routes and exports
  Gerber and drill files, a BOM and pick & place data. Only catalog parts can
  be placed. Several of the demo's parts (the USB connectors, regulators,
  bridge ICs and Zigbee modules) have simplified stand-in footprints: the
  replies say so (`footprint_note`, `footprint_warning`), and such a board is
  not for ordering.
- **Schematic editor & deterministic ERC (`src/eda/erc.js`):**
  Interactive 2D schematic canvas with orthogonal wires, local power flags,
  no-connect markers, and ERC detecting output conflicts (TX↔TX), undriven
  inputs (RX↔RX), missing power, voltage-domain mismatches (over-voltage &
  supply-to-GND shorts), symbol-to-footprint pin-map mismatches, and
  unconnected pins, alongside explicit unsupported rules. Every fix is undoable
  in one step.
- **Save and reopen a project:** **Save project** in Export writes the
  requirements, blocks, parts and schematic of the current revision to a
  `.boardlab.json` file. Open it with **Import** in any tab to keep editing.
  The PCB and its routing are not in the file, so compile again after opening.
  Agents use `export_files` with `kind: "project"` and `load_project` with
  `content`.
- **BOM as CSV:** Pick a batch size in **Parts** and press **Download BOM** for
  references, manufacturer and LCSC part numbers, quantities, unit prices and
  line totals.
- **Pinout** — Open **Parts → Pinout** and choose a component with at
  least three numbered pins. Select a pin in the diagram or table to zoom
  to its schematic endpoint or PCB pad. **Also on net** takes you to
  another pin on the same net. Try **J2.2 → U3.7** on the Zigbee dongle.
  Pins on smaller parts appear as plain text in that column.
  The diagram follows the design's logical numbering. Check the physical
  pinout in the datasheet, especially for simplified demo symbols.
  **Download Pinout SVG** saves the selected component on white.
  **Download Pinout CSV** includes all listed components and one row per
  pad, with layers and Y-up coordinates in mm when a current board exists.
  The read-only MCP tool `inspect_pinout` returns the full sheet or a
  single reference such as `{ "ref": "J2" }` with its shared nets.
- **Interactive assembly checklist (Assemble / iBOM):** Open **Parts → Assemble**
  on any compiled project or imported `.kicad_pcb`/`.dsn` board to group
  placed components by value/MPN, package and side (**Top** / **Bottom**),
  filter by board side, click any group to highlight all matching footprints
  simultaneously in 2D CAD, Fab and 3D (auto-flipping to the target face when
  needed), and check off groups or individual references as you solder.
  Progress persists per board in your browser on `boardlab.vibedit.app` (kept
  in memory on `*.github.io`), and **Reset checklist** clears checkmarks
  without touching the board or revision history.
- **Find a PCB net** — Open **Route → All nets** to search by name or sort
  by copper length, open connections, via count or name. Select a row to
  zoom to the net and see its trace length by layer. The list follows the
  board on screen, including a routing preview. Select the row again to
  clear the highlight. **Fit** brings the whole board back into view.
- **Check trace current** — Tap a trace in 2D PCB or select a routed net in
  **Route → All nets**. **Trace current (IPC-2221)** uses the highlighted
  run or the entire net. You can also enter dimensions without a PCB.
  Set a target in amps, copper weight, layer and allowed temperature rise.
  Open **Ambient** to set the ambient temperature and optional supply voltage
  for percentage drop. **Use selection** restores the PCB dimensions.
  **PASS** compares the target with the [IPC-2221 current estimate](https://www.digikey.com/en/resources/conversion-calculators/conversion-calculator-pcb-trace-width)
  only. DC resistance, drop and power use copper at ambient plus the allowed
  rise. Each ounce per square foot represents 35 µm of copper.
  The estimate puts every routed branch in series at the narrowest width
  and uses the inner rating if any segment is internal. It excludes vias,
  pours, missing connections and current sharing. Check the actual current
  path and thermal conditions before fabrication.
  Agents can use `calculate_trace_current` with `current_a` and either
  `net` or both `width_mm` and `length_mm`.
- **Estimate controlled impedance** — Open **Route → Controlled impedance**.
  Tap a trace on the PCB for the width at that point, choose a net for its
  narrowest routed outer trace, or enter a width by hand. **Use selection**
  restores the PCB width. These calculations leave the design and selection
  unchanged, including during a routing preview.
  Choose **50 Ω** for a single trace, **90 Ω USB** or **100 Ω** for a pair,
  or edit the target. For a pair enter the edge-to-edge gap between equal
  traces. The solver holds this gap fixed and reports the width of each
  trace. The two percentages compare impedance with the target and actual
  width with the calculated width. A positive value means above target.

  The stackup and gap are assumptions. Choose nominal 2-layer FR-4,
  4-layer JLCPCB 7628 or 3313, or use **Custom** for the dielectric height
  to the reference plane and relative permittivity. Confirm both with the
  fabricator. The estimate uses [Hammerstad–Jensen](https://qucs.github.io/tech/node75.html)
  with 35 µm/oz copper and [Kirschning–Jansen](https://qucs.github.io/tech/node77.html)
  for edge coupling. Differential impedance is twice the odd-mode impedance.
  For pairs, delay and effective permittivity also refer to the odd mode.
  The model assumes a continuous plane under outer traces and omits solder
  mask, nearby copper and frequency dispersion. It cannot verify the
  return path or spacing along a routed pair. With thick copper and a
  tight gap the equivalent-width approximation can overestimate pair
  impedance by several percent. Check critical designs with the fabricator’s
  field solver. A warning appears when the actual or thickness-corrected
  dimensions fall outside the coupled-line fit, even on a nominal stackup.

  MCP `trace_impedance` accepts a `net`, a manual `width_mm`, or neither to
  follow a tapped trace or highlighted net. For example,
  `{"net":"USB_DP","mode":"differential","stackup":"7628","spacing_mm":0.2,"target_ohm":90}`
  uses the active PCB. With a 0.25 mm trace and 1 oz copper this gives
  about 100.2 Ω and a target width of 0.3165 mm. Supply `height_mm` and
  `er` together for a custom stackup. An unreachable target returns
  `recommended_width_mm: null`.
- **Match trace lengths** — Open **Route → Length match** to compare nets
  that should arrive together. Differential pairs (`_P`/`_N`, `+`/`−`,
  `DP`/`DM`) and buses (`D0`…`D7`, `SPI_*`, `UART_*`, JTAG) are found by
  name. Open **Compare your own nets** to tick any two or more. Each net
  shows its length, the difference to the longest net in millimetres and
  picoseconds, and its vias. Choose a tolerance of ±0.5, ±2 or ±5 mm, or
  type your own. Select a group to light all its nets in 2D, Fab or 3D and
  zoom to them, with separate colours for the longest and the shortest.
  **Download CSV** saves the figures on screen.

  A length is all routed copper of a net, also its branches, and not the
  path between two pins. With **Add … per via** each via counts the full
  board thickness. The delay uses the microstrip model of the impedance
  card for each trace width on 1.6 mm FR-4, without coupling, packages or
  connectors. Nets with open connections or a copper pour are marked
  incomplete instead of being compared. MCP `length_match` returns the same
  groups, or compares the `nets` you give, with an optional `tolerance_mm`.
- **Inspect the underside** — In **PCB**, choose **Flip** or press **F**.
  **Bottom view** mirrors the board horizontally and puts **B.Cu** above
  **F.Cu**. Labels stay readable. Flip again to return to the top. Both
  views keep your zoom, layer visibility, selection and measurement.
- **Preview a finished board** — In **PCB**, choose **Fab** and pick a solder
  mask colour. **Flip** shows the other face. Only the facing copper, plated
  holes and vias are visible. Turn off **DRC** to hide the issue rings.
  The gold finish and silkscreen are simulated from the pads and component
  references. They do not change the Gerber files or specify a finish for
  the manufacturer. Choose **Fab** again to restore your CAD layers.
- **Rotate the assembled board** — Choose **PCB → 3D** in a browser with
  WebGL2. Drag to turn and tilt the board. Scroll or pinch to zoom. **Flip**
  (F) turns it over. Double-click or press **Fit** for the starting angle.
  **Mask** shares its colour with **Fab**. Tap a component to highlight it
  and see its reference, package, side, position and rotation. On a current
  schematic project, the same part is selected in the BOM and schematic.
  Ask the Designer about “this” to see its connections. Tap empty space or
  press **Esc** to clear the selection. Press **3D** again or **Esc** with
  no part selected to return to 2D. The preview assumes 1.6 mm FR-4 and estimates
  the component bodies from the schematic and pad layout. Imported boards
  may have limited drill or placement information. Use the original CAD
  models for mechanical checks.
- **Measure on the PCB** — Choose **Measure** and tap two points. A diamond
  marks a snap to the centre of a visible pad or via. The ruler shows the
  distance in mm and signed offsets in board coordinates. Positive Δx points
  right from the top and left from the bottom. Positive Δy points up. Pan or zoom
  with the result locked. Tap again to start over, or use **Clear** or
  **Esc** to remove the ruler. Measurements stay out of project history.
- **Save a view as PNG** — Choose **Blocks**, **Schematic** or **PCB**, then
  open **Export** and select **Download view PNG**. The image keeps the current
  side, zoom and theme. It includes the viewing angle and assembly in 3D,
  or highlights, visible layers and the ruler in 2D. You can save a PCB
  preview before applying it. Use **Fit** first to include the whole design.
- **DFM preflight:** Open **Checks → DFM preflight** to compare the narrowest
  track, copper spacing, drill, annular ring and copper-to-edge distance, plus
  board size, layers and unrouted nets, with the published standard 2-layer
  limits of [JLCPCB](https://jlcpcb.com/capabilities/pcb-capabilities),
  [PCBWay](https://www.pcbway.com/capabilities.html) or
  [OSH Park](https://docs.oshpark.com/services/two-layer/). Select a row to zoom
  to the tightest place in 2D, Fab or 3D. Agents use `check_dfm`. **Unknown**
  means the measurement is missing or incomplete. For example, a board without
  tracks has no minimum trace width. A confirmed violation still shows **Fail**
  even if other items were unreadable. The limits are typical and some are
  approximate. Always confirm the manufacturer's current
  specification. Copper pours are not measured, and BoardLab never places orders.
- **Copper balance:** Open **Checks → Copper balance** to see how much copper each
  layer has, in mm² and % of the board, split into pads, vias, tracks, drawings and zones.
  A map per layer shows where copper is missing. The difference between the two
  sides is **Balanced** up to 15 percentage points, **Moderate imbalance** up to 20
  and **High imbalance** above that, when the board may bow during soldering. Pours
  use the fill saved in the KiCad file. Without one, or when the copper has changed
  since, the area is estimated and marked so. Text on copper is not counted, and
  the result is **Unknown** when that, something unreadable or a loose piece of a
  pour could change it. Refill the zones in KiCad then. Agents use `copper_balance`.
- **Gerber ZIP:** After **Generate Gerbers & Excellon drill** in Export,
  **Download Gerber ZIP** packs the Gerber and drill files in one archive to
  upload to a PCB manufacturer. The outline Gerber includes cutouts and true
  arcs. Plated holes (`-PTH.drl`) and unplated holes (`-NPTH.drl`) have separate
  Excellon files, with slots as `G85`. Blind and buried vias get one file for
  each layer span.
  Each side with visible silkscreen gets a legend file (`-F_SilkS.gto` or
  `-B_SilkS.gbo`). Each side with solder paste gets a stencil (`-F_Paste.gtp` or
  `-B_Paste.gbp`). These come from the KiCad board, including visible text and
  graphics. Check the legend against the mask before ordering. BoardLab does
  not clip it at mask openings. Stencils include only pads and artwork on
  paste layers. A pad can override its footprint or board clearance and
  percentage separately. Check the manifest for missing artwork or closed
  openings. MCP clients get the same files with `export_files` (`kind: "fab"`)
  and the list and notes with `kind: "manifest"`. A package over the 64 KiB
  reply limit is fetched a few files at a time with `files: [...]`.
  Pads and vias that remove unused layers have copper only where something
  connects, as in KiCad.
  Text and drawings on copper layers are included, with KiCad's own stroke font
  or the saved outlines of a TrueType font. BoardLab's DRC does not measure the
  distance from them to other copper, so run the DRC in KiCad too. The manifest
  notes what the files leave out, such as dimensions and tables.
  The solder mask opens over each pad by the KiCad margin of
  the pad, its footprint or the board. The manifest notes any opening the files
  leave out, such as untented vias.
- **Pick & place** — Choose **Export → Download CPL CSV** for a
  [JLCPCB placement list](https://jlcpcb.com/help/article/pick-place-file-for-pcb-assembly)
  from the approved KiCad board. It includes surface-mount and through-hole
  parts and skips footprints marked DNP or excluded from placement.
  Positions use the KiCad footprint origins in Gerber millimetres. When
  the origin is a through-hole lead, BoardLab estimates the centre from
  the inspected pin positions.
  Positive Y points up, so parts below the origin have negative Y.
  Rotations are counterclockwise in degrees, as defined by the footprints.
  Check pickup centres and orientations against the assembly preview,
  especially for asymmetric parts. Recompile after schematic edits.
  For a DSN, open the original KiCad board to export placements.
- **Fab drawing** — **Export → Fab drawing** shows a dimensioned drawing of the
  approved board for the manufacturer or your documentation: outline with outer
  size and datum in mm, every hole marked by letter, drill table, layer stackup,
  notes and title block. Select it to enlarge. **Download Fab drawing SVG** saves
  a vector file that prints to scale at 100% on the sheet size it states.
  Thickness, stackup, solder mask and finish come from the KiCad file when it has
  them. Values marked * are BoardLab defaults, so confirm them before ordering.
  The drawing warns when the outline or a hole size cannot be verified. Agents use
  `fab_drawing`.
- **Panelization** — **Export → Panelization** plans how several copies of the
  approved board share a panel. **Fit 100×100** finds the most boards for the usual
  price step, turned or not. Or choose 2×2, 2×3 or your own columns and rows,
  V-score or mouse-bites, and 5 mm rails with tooling holes and fiducials. The card
  shows panel size, number of boards and utilisation, and warns when the outline
  does not suit V-score, copper is too close to a cut, a connector reaches into the
  next board, or the panel is outside published limits. Select the plan to enlarge
  it, or use **Download Panel SVG**. It is a planning sketch: Gerber and drill files
  still contain one board. Agents use `plan_panel`.
- **3D model for an enclosure** — Choose **Export → Download 3D STL** for the
  approved board in millimetres, ready for a slicer or CAD. The model rests on
  Z = 0 and is centred on the board in X and Y. Clear **Include components**
  for the bare board. Holes, slots, cutouts and thickness come from the KiCad
  file. Parts marked DNP and blind vias are left out. Component bodies are
  estimates, so check critical clearances against the manufacturers' models. A
  DSN can lack drill sizes and is assumed to be 1.6 mm thick. Agents use
  `export_files` with `kind: "stl"`.
- **Schematic → real KiCad 9 PCB compiler (`src/eda/pcb-compiler.js`):**
  Compiles the verified schematic + footprints + RF antenna keepout zones into
  real `.kicad_pcb` + `.kicad_pro` files ready for autorouting.
- **Local WebAssembly autorouter (`router/`, `assets/router/freerouting-rs.wasm`):**
  `freerouting-rs` (`066f806`, pure `std` Rust, `GPL-3.0-only`) compiled to
  `wasm32-wasip1` and executed in a Web Worker with an in-memory WASI Preview 1
  harness. Produces byte-identical results to native `--deterministic` runs,
  with optional local multi-threaded native server fallback when self-hosted.
- **Reroute only what you mark:** Tap a track or via on the PCB, or use **Mark**
  (or hold Shift) to pick several or drag an area. Then press **Reroute**, or
  tell the Designer or your MCP agent "reroute this", "make this shorter", or
  "move this away from the antenna". Everything else stays in place, and the
  result is a proposal with DRC to review, apply, and undo.
- **Manual routing by an agent:** `get_copper` gives pads, tracks, vias,
  keepouts and each net's width, clearance and via size. `add_track`,
  `add_via`, `move_copper` and `remove_copper` collect in one proposal with
  DRC. A short, a clearance error or copper outside the board is refused with
  the reason.
- **Honest chat modes & optional in-browser AI (`src/ai/`):**
  - Without an AI connected, the Designer panel clearly shows **Demo · local
    commands** (local keyword shortcuts and guided demo steps) with one-click
    **Connect AI (MCP)** and **Browser AI (BYOK)** buttons.
  - Optionally enable **Browser AI** directly in your browser using your own
    API key (Anthropic, Google Gemini, OpenRouter) or a local Ollama /
    OpenAI-compatible endpoint — streaming replies, Stop/cancel button, and a
    real tool-calling loop over all BoardLab commands. Keys stay strictly
    in your browser (`sessionStorage` by default; `localStorage` only on
    explicit opt-in, and never on the GitHub Pages mirror
    <https://h0bb3.github.io/boardlab/>, whose storage other sites share) and are never sent to `vibedit.app` or any server proxy.
    Cloud provider usage is billed directly to your own account.
- **MCP server & browser-tab relay (`bridge/`):**
  - Public browser-tab relay (`bridge/tab-relay.cjs`, mounted on `vibedit.app`):
    `WS /BoardLab/ws` + Streamable HTTP `POST /BoardLab/mcp/<code>`
  - Standalone local server (`bridge/server.js`): adds headless native MCP
    (`POST /BoardLab/mcp`), read-only `GET /BoardLab/api/parts`, and
    UI-consented multi-threaded routing (`POST /BoardLab/api/route`).
  - 41 canonical MCP tools: `project_status`, `load_project`,
    `set_requirement`, `add_block`, `search_parts`, `bind_part`, `add_symbol`,
    `connect_pins`, `set_no_connect`, `place_component`, `check_schematic`, `compile_to_pcb`,
    `estimate_cost`, `get_board_state`, `inspect_pinout`, `get_selection`, `load_board`,
    `route_board`, `reroute_selection`, `get_copper`, `calculate_trace_current`, `trace_impedance`, `length_match`, `add_track`, `add_via`,
    `move_copper`, `remove_copper`, `inspect_diff`, `apply_proposal`, `discard_proposal`,
    `run_drc`, `check_dfm`, `copper_balance`, `fab_drawing`, `plan_panel`, `explain_issue`, `set_view`, `preview_board`, `export_files`,
    `undo`, `redo`, plus `boardlab_status`.

## Run Locally

```sh
# 1. Optional: rebuild native + WASM router (requires rustup target add wasm32-wasip1)
./tools/build-router.sh

# 2. Install bridge dependencies
npm --prefix bridge install

# 3. Start local web app + MCP relay + server-fallback router
PORT=8790 ALLOW_LOCAL=1 SERVE_STATIC=1 node bridge/server.js
```

Open `http://127.0.0.1:8790/` in a browser, or connect an MCP client to:
- Headless server MCP: `http://127.0.0.1:8790/BoardLab/mcp`
- Live browser tab MCP: click **Connect** in the web app to copy its MCP URL.

## Tests and CI

```sh
./tools/ci.sh
```

## License & Corresponding Source

Licensed under the **GNU General Public License v3.0 only (`GPL-3.0-only`)**
with no warranty. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Complete
Corresponding Source for `assets/router/freerouting-rs.wasm` lives directly in
[`router/`](router/).
