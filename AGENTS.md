# BoardLab — Agent Notes and Project Rules

Read this file before changing BoardLab. Record durable project decisions and
non-obvious facts here in the same commit as the work.

## Ownership, Name, Visibility, and Language

- **Name:** **BoardLab** (English title and repository per owner decision,
  2026-12-21).
- **Owner:** Personal open-source project (`h0bb3/boardlab`).
- **Published page:** `https://boardlab.vibedit.app/`, an origin of its own,
  served by `vibedit` from a checkout of `main` that a cron line on the server
  fast-forwards every 15 minutes. `https://h0bb3.github.io/boardlab/` (GitHub
  Pages from `main`) still works as a mirror. (Zero build step; `assets/router/freerouting-rs.wasm` is committed on
  `main` with exact Corresponding Source under `router/`).
- **Visits:** GoatCounter counts page views at both addresses as `/boardlab/`
  (2026-12-28, t1442: Tobias wants visits as a basis for what to work on). One
  tag last in `<head>`, no cookies, no personal tracking, nothing from
  localhost. The script is pinned with `integrity`, and the CSP admits exactly
  that file, plus `h0bb3.goatcounter.com` for images. Add no other trackers.
- **Live MCP relay:** `https://vibedit.app/BoardLab` (`wss://vibedit.app/BoardLab/ws`
  + `POST https://vibedit.app/BoardLab/mcp/<code>`), mounted from
  `bridge/tab-relay.cjs` (same CoreCAD-style tab-relay pattern as
  `h0bb3/corecad`).
- **Never commit proprietary boards** or private customer designs. Only
  open-source demo fixtures (`ecc83`, `sonde_xilinx`, `pic_programmer` from
  KiCad demos) or synthetic test fixtures belong in git.
- **App language:** **English** for all user-facing text, repository/package
  names, MCP server/tool names, UI, AI designer conversation and demo,
  schematics/board labels, explanations, error messages, and user docs.

## License and GPLv3 Compliance

- BoardLab is licensed under **GNU GPLv3 only (`GPL-3.0-only`)**; see
  `LICENSE` and `NOTICE`.
- `router/` incorporates `freerouting-rs` (commit `066f806`, `GPL-3.0-only`,
  derived from Freerouting 1.9.0) with permission. Preserve all SPDX headers,
  copyright notices, and GPLv3 §5(a) modification dates whenever modifying
  files in `router/`.
- Whenever `router/` changes, rebuild and commit `assets/router/freerouting-rs.wasm`
  (`./tools/build-router.sh`) in the same commit so the published WebAssembly
  binary always matches its Corresponding Source in `router/` per GPLv3 §6.

## Product and Architecture Principles

- **Conversation first, editor as view and verification:** The AI designer
  conversation (external MCP client or optional in-browser BYOK/local LLM)
  drives changes through small, deterministic JSON commands. The 2D viewer is
  where the user inspects, points (`"this"`), reviews proposals, and approves
  or undoes.
- **Schematic and PCB gestures** share `src/view/canvas-pointers.js`.
  Only a single primary-button tap can select. Keep the 4 CSS pixel tap
  tolerance out of a pan that follows a pinch. Either finger must be able
  to continue from its latest position with the first pixel of movement.
  Apply each delta to the current camera so wheel zoom and Fit can interrupt
  a drag without a jump. Treat cancellation and capture loss as contact
  removal only. Browsers can send `lostpointercapture` for a pointer already
  removed by `pointerup` or `pointercancel`.
- **Keyboard shortcuts** click the toolbar buttons, so a disabled Undo also
  disables Ctrl+Z. They match `e.key` and never the key position: `+` needs no
  Shift on a Swedish keyboard but does on a US one. Ctrl and ⌘ with `+`, `-` or
  `0` stay the browser's own zoom. The keys do nothing in form fields, or while
  a modal, the drop overlay or a job is open. Outside text fields, still
  prevent the default of Ctrl+Z when it does nothing (disabled, blocked or in a
  select), or Chromium undoes a chat draft in the field that lost focus.
- **BOM navigation** identifies the symbol by reference, even on the PCB.
  Keep `kind: 'symbol'` so the Designer can resolve "this" to the component
  and its nets. `location` is the schematic symbol centre in grid units.
  Only when viewing a current PCB, take `point_mm` from the active inspection
  (including a routing preview). Its Y axis is opposite to the schematic
  project's KiCad `placement_mm`. Fall back to the schematic for a stale or
  missing placement. Locating a part must preserve undo and redo history.
- **BOM search** counts grouped `bom_lines` from the full estimate. On the
  Zigbee USB-C board, `r2` matches one row out of ten and both R1 and R2
  must remain usable. Keep the query in the Parts view across quantity
  changes and Undo. Switching to USB-A removes that row and Undo brings
  it back under the same filter. Typing and Clear must leave catalog
  results, board totals and revision history alone.
  An exact reference takes priority over substring matches. `C2` also
  matches two LCSC numbers (`C23186`, `C21190`). Show the shared C1/C2 row first and keep
  the other rows in estimate order. Short lists can clamp the Parts
  panel's scroll position as you type. Preserve up to one panel of
  results space, with the pricing disclaimer directly below the matches.
- **BOM as CSV (`src/eda/bom.js`)** always holds every row for the selected
  batch, whatever the BOM search shows. Line totals are unrounded. The
  `batch_usd` on screen is rounded to cents per row, so a column of those
  would not add up to the BOM total. Unbound symbols get a row each with the
  quantity and no price, since `bom_lines` leaves them out. Commas separate
  columns and the decimal mark is a point in every locale.
- **Honest chat modes & optional browser-direct AI (`src/ai/`):**
  - When neither an external MCP agent nor Browser AI is active, the Designer
    panel clearly identifies itself as **`Demo · local commands`** (regex
    shortcuts + guided steps) with prominent **Connect AI (MCP)** and
    **Browser AI (BYOK)** buttons. When MCP is connected, it clearly shows
    **`MCP Live · external agent`**.
  - Optional in-browser AI (`src/ai/providers.js`, `src/ai/agent.js`) talks
    directly from the user's browser to Anthropic, Google Gemini (`x-goog-api-key`
    header, never in URL), OpenRouter, local Ollama, or an HTTPS / loopback
    OpenAI-compatible endpoint, driving the same canonical `TOOLS` /
    `commands.run` loop with streaming output and an `AbortController` Stop
    button.
  - **Zero server LLM proxy & key hygiene:** BoardLab and `vibedit.app` never
    proxy LLM traffic or receive API keys. Keys are stored solely as bound
    `{provider, origin, key}` records defaulting to tab-only `sessionStorage`
    (opt-in `localStorage` only when explicitly checked, and only on an
    unshared origin, see below; config + key always
    hydrate coherently from the same storage layer; legacy unbound strings are
    discarded), are never exposed on `window.boardlab` or rendered into DOM
    HTML, never carry across provider/origin switches, and are redacted from
    error messages before truncation. Switching provider or origin detaches and
    clears LLM history so local Ollama chats never leak to cloud APIs.
    `index.html` enforces a strict `<meta http-equiv="Content-Security-Policy">`
    (`script-src 'self' 'wasm-unsafe-eval'` plus the one GoatCounter file below,
    `object-src 'none'`, `base-uri 'none'`),
    and in-browser AI calls cannot trigger automatic `export_files` browser
    downloads (rejecting any non-false `download` value in both `agent.js` and
    `commands.js`).
- **Shared origins keep no secrets (`src/origin.js`, 2026-12-23):** Browser
  storage belongs to the origin, and every Pages site of the account shares
  `h0bb3.github.io`. On `*.github.io` the AI key, its endpoint and the MCP code
  therefore live in memory only, "Remember key" is hidden, records from earlier
  versions are removed at load, and the dialogs point to `HOME_URL`. Nothing
  found in either storage is used there, since another site could have planted
  its own endpoint or code. Anything new that must not be read or set by
  another site follows the same rule. A page on the shared origin that frames
  or opens BoardLab can still reach into it: only the own address closes that.
- **CoreCAD-style MCP bridge:** The browser tab announces its JSON Schema tools
  over WebSocket (`wss://vibedit.app/BoardLab/ws` on public pages, or
  same-origin `/BoardLab/ws` on `localhost`/`127.0.0.1`) to the stateless
  Streamable HTTP MCP relay (`/BoardLab/mcp/<code>`). The relay adds
  `boardlab_status`. Locally, `bridge/server.js` also provides the standalone
  headless MCP endpoint (`/BoardLab/mcp`) running the exact same tool set on
  native Rust with server-rendered PNG previews.
- **Proposals and revision safety:** `route_board` produces a previewable
  proposal by default (`apply: false`). Applying a proposal requires the
  matching `base_revision` and creates one undoable revision step.
  After a schematic change the retained PCB is still available for inspection
  and board download. Both command queues report `pcb_stale` in
  `get_board_state` and `run_drc`. Require recompilation before routing or
  generating a fabrication package or manifest. Routing old copper cannot
  bring it in sync with the schematic. A new project also starts with
  `stale.pcb` set. Show the previous PCB and Recompile actions only when
  a board exists. All recompile buttons share the same ERC and busy checks.
  Only exports of the approved PCB
  populate the Export tab's individual downloads (`fabCache`). A request
  for a proposal's files returns them directly. Check and copper IDs are local
  to an inspection and may be reused after a revision or preview change.
- **Open connections in Export** come from the approved PCB's inspection.
  A preview with zero open connections can sit above a package with 40.
  Keep the approved revision visible with the files when the first notice
  scrolls away. Warn before and after generation without blocking it.
  Copper zones may complete connections when refilled in KiCad.
  Both queues return `open_connections` for the requested export target
  as response metadata, leaving the router manifest and file bytes unchanged.
- **Gerber ZIP (`src/doc/zip.js`)** packs the files shown in Export from
  `fabCache`, byte for byte and uncompressed. It leaves out the JSON manifest,
  which is not a file a manufacturer reads. The router names layers `.gtl`,
  `.gbl`, `.gts`, `.gbs`, `.gto`, `.gbo`, `.gtp`, `.gbp`, `.gm1` and `.g2` onwards,
  never `.gbr`, so select by `function` and not by extension. The JSON bundle button stands below the
  file list: a second button above it would push the first file out of view
  at 390 × 844. MCP has no ZIP and keeps the JSON bundle.
- **PCB comparisons** use net names across both inspections. A USB-C to
  USB-A recompile removes CC1 and CC2 and reduces GND's pin count. The drop
  from 40 to 30 open connections requires no copper. Keep revision summaries
  neutral and reserve engine details and review prompts in `inspect_diff`
  for pending proposals. Count all changed nets before applying the list limit.
- **PCB history** in both command queues shares immutable board snapshots
  only within the retained history of one project. Compare all file bytes
  (including project rules, custom rules and DSN sessions), inspections and
  DRC reports. Never cache discarded branches or skip validation. Compile and
  apply share the unchanged schematic but keep separate project wrappers and
  stale flags. Schematic edits must still clone before writing.
- **Revision history in Export** shows project steps newest first. The cursor
  marks the current step even when the downloadable PCB is from an earlier
  step. Only entries past the cursor can be redone. A new edit after Undo
  can reuse a revision number with a different label, as can loading another
  project. Read only the numbers, labels and cursor. A routing preview joins
  the list only on Apply. Keep history collapsed initially and below the
  fabrication package. At 390 × 844 the package heading can fit while
  the first filename is still below the panel. Reveal the first file on
  Generate only, leaving the disclosure and background exports alone.
  Use the resolved requirement label and value for history, Undo and
  Redo in both command queues. Align descriptions across Rev 9 and 10.
- **Project files (`src/doc/project-file.js`)** hold the schematic of the current
  revision: requirements, blocks, parts, nets and placements. The PCB, its
  routing, the history and the ERC report are left out. Opening runs ERC again
  and marks the PCB as not compiled. Both queues save with
  `export_files({ kind: "project" })` and open with `load_project({ content })`.
  `readProject` lists every field and runs on both saving and opening. A new
  project field must be added there, or it is silently lost. Symbol and part
  IDs are now stored in users' files, so renaming or removing one makes those
  files impossible to open. A file whose fields do not survive `readProject`
  unchanged is refused, so nothing is dropped silently. A file replaces the current project only after it
  has passed every check. Recognise it by `.json`, since a repeated download
  becomes `zigbee-dongle.boardlab (1).json`. An opened project has
  `demoId: null`, so choosing the Zigbee demo again starts it over.
  Startup loads the demo only if no file was opened while the router loaded.
  The Save card stands below the fabrication files. Above them it pushed
  Generate out of the panel at 390 × 844.
- **Workspace drag-and-drop (`#drop-overlay`):** Dropping files onto `.workspace`
  runs through the same `queueImport`/`importFiles` path as `#file-input` so
  validation, error toasts, and slow-start protection stay identical.
  `#drop-overlay` uses `pointer-events: none` and tracks the last entered drag
  target instead of an enter/leave counter, so moving across child nodes never
  flickers and mid-drag DOM re-renders that remove a hovered node cannot leave
  the overlay stuck. Drops are ignored while `#modal-backdrop` or
  `#busy-overlay` is visible, and window-level `dragover` / `drop` listeners
  still prevent browser file navigation when dropping outside `.workspace` or
  while blocked.
- **Canvas rendering** receives `resize` calls from the store without any
  change in size. Assigning either canvas dimension clears its bitmap even
  at the same value. Redraw on data changes and actual size or pixel ratio
  changes. Treat inspections as immutable and key drawing indexes by object
  identity. A preview and the approved board may share a design name.
- **Flip (F)** belongs to the live PCB camera. Mirror X around the current
  centre and keep all picks, markings and signed ruler offsets in board mm.
  Use the projected endpoints for the ruler label's screen normal. Draw
  each layer's zones, traces and SMD pads together from far to near and
  break overlapping hits in paint order. On Sonde Xilinx the long J1 and J2
  pads can overlap a closer centre on the far side. Check the actual pad
  shape before falling back to centre distance. The ruler still snaps to
  the nearest centre. Through holes remain visible from
  both sides. Download view PNG keeps the side. MCP previews still refit
  from the top. At 390 px Flip fits beside Fit on the second toolbar row.
  Let the PIC Programmer DRC count wrap above the side and dimensions.
- **Fab preview** belongs to the live camera alongside Flip. Keep CAD layer
  choices intact and use only the facing copper and through holes for Fab
  drawing, taps, area marking and ruler snaps. DRC stays shared. Download
  view PNG keeps Fab, while MCP previews use top-down CAD. The inspection
  has no silk artwork. Estimate the legend from pad bounds on the component
  side only. A DSN origin can be pin 1, and Sonde Xilinx J1 and J2 have
  fingers on both faces. In Fab, Locate turns to the part. Route keeps
  the side and offers Flip to net if the copper is on the other face.
  The mask colour, ENIG finish and printed legend
  are visual estimates and never enter the Gerber package.
- **3D preview** uses a separate, local WebGL2 camera. It opens on the 2D
  side, shares only the mask colour and follows the active inspection,
  including proposals. New copper keeps the orbit and zoom. A new history
  root or board size resets them. Explicit focus requests return to 2D.
  The store can notify the 3D view before `board2d`
  receives that inspection. Pass it explicitly to both Fab texture draws.
  Fab mirrors the back already, so reverse U on the bottom face. Clip the
  faces with texture alpha and model the contour and drill walls in mm.
  A stale PCB keeps the component types from the revision that produced it
  (e.g. USB-C after a swap to USB-A). Derive asymmetric origins from a
  numbered land because compilation may clamp or place the part.
  Bodies, legend and 1.6 mm FR-4 are estimates. Some DSN pads have no
  drill diameter. Keep all of this out of fabrication files and MCP previews.
  Download view PNG reads the retained opaque WebGL frame. The project E2E
  suite also accepts `--3d`, `--3d-live` and `--3d-mirror` for focused checks.
- **3D picking** inverts the last WebGL frame in CSS pixels. A box can
  span the empty space between header pins. Test the triangles in that
  vertex range before highlighting it and let the board occlude the far
  side. A connector can stick out past the edge. For current schematic
  parts use the same symbol selection as BOM navigation. Imported and
  stale boards use `kind: 'component'` so an old USB-C part cannot select
  the new USB-A symbol. Esc clears a picked part before leaving 3D.
  Double-click Fit must preserve the selection even over the ECC83 socket.
- **Pick & place (`src/doc/cpl.js`)** shares placement data with 3D, but
  exports only the approved, up-to-date KiCad board. Use the actual PCB
  footprint origins in absolute Gerber mm, Y up. Zigbee J1 and U3 have
  pin centroids several mm away from their placements at (4.4, −12)
  and (38.4, −12). When the origin is a through-hole lead, fall back
  to the inspected pin centre, e.g. ECC83 R1 at (136.271, −111.76).
  KiCad inspections give a blank footprint, zero rotation and a side
  inferred from pads.
  Read the missing fields and placement exclusions from the corresponding
  board bytes. R1 is actually at 270° and P5–P8 are excluded mounting
  holes. A DSN can name footprints but lacks the KiCad assembly flags.
- **STL (`src/doc/stl.js`)** takes the component bodies from the 3D mesh and
  builds the board itself. `drawPart` must therefore draw closed solids with
  outward faces, also on the back, and no two may share an edge. The 3D shader
  hides all these mistakes. The inspection lacks unplated holes, slots,
  cutouts and the board thickness, so read them from the KiCad bytes. PIC
  Programmer has seven unplated holes (six 4.3 mm, one 3.5 mm) that the 3D
  view does not show. The largest closed Edge.Cuts loop is the board. Corners are whole 0.1 µm steps, which keeps the triangulation
  exact and shared edges identical. Of two overlapping
  openings the larger one wins. The other is left out and counted in
  `skipped_openings`, as are blind vias and openings across the edge. Export only measures the model (`measureStl`). A
  grid keeps the triangulation near-linear, since 1,600 vias took 6 s without
  one. Use the approved, up-to-date PCB, as for CPL. DSN works but assumes 1.6
  mm and lacks some drills. MCP gets ASCII inline, where only a small bare
  board fits in 64 KiB, and binary with `download: true`. `--3d` in the E2E
  suite covers the downloads.
- **Interactive assembly checklist (`src/doc/assemble.js`)** shares
  `placements()` with CPL and 3D so mounting holes, DNP and excluded
  footprints are omitted and KiCad side/value/footprint data stay aligned.
  Group by side (`Top`/`Bottom`), value, MPN and cleaned package name
  (stripping KiCad `lib:` prefixes and DSN `::1` variant suffixes) with
  natural designator order (`R1, R2, …, R10`). Keep Assemble highlighting
  and placed state as local live-camera view state (2D CAD, Fab and 3D
  WebGL2 per-vertex state attribute) so `store.state.view`, undo/redo
  history, proposals and MCP previews stay untouched. On schematic
  projects with a PCB, **Parts** defaults to **Parts & BOM** so existing
  requirements/catalog/BOM flows remain unchanged; standalone imported
  boards show **Assemble** directly above the empty-project card. Persist
  checked items as typed `ref|side|mpn|value|package` tokens per board key
  in `localStorage` on standalone origins (so swapping USB-C to USB-A never
  keeps a checkmark on the new connector) and keep them strictly in memory
  on shared origins (`*.github.io`) per `src/origin.js`. Pass the cached
  `placements()` map into `board2d` so bottom through-hole footprints
  draw on the back face in Fab. The E2E suite also accepts `--assemble`,
  `--assemble-live` and `--assemble-mirror`.
- **Parts → Pinout (`src/doc/pinout.js`)** shows logical numbers from
  the design. The demo CP2102N symbol has eight pins. A diagram is no
  guide to package orientation or manufacturer pin numbering. Count
  distinct numbered pins, with a table and CSV row for every land.
  PIC Programmer J1 has nine pins plus two unassigned bolts numbered
  zero. P3 has 40 pins plus two unnumbered holes. On imported KiCad
  boards recover `pinfunction`, `pintype` and value from the board bytes.
  Treat KiCad `unconnected-(...)` nets as NC. A `no_connect` type on a
  real net must leave the connection visible. Index smaller parts too,
  so U3.6 shows its link to R3.1 even though R3 has no diagram.
  Classify a whole net together. On Sonde Xilinx the passive connectors
  share the supply `/PWR_3,3-5V` and `/VCC_SENSE-ERROR*` is a signal.
  Keep exact names in MCP and CSV, decoding `{slash}` in display labels.
  Both MCP queues and the UI read the active inspection, including
  proposals. When a retained PCB is stale, use the new schematic alone
  and focus there. A pin location is its wire endpoint in grid units.
  The SVG covers one component and the CSV all components with at least
  three pins. Focused Chromium checks accept `--pinout`, `--pinout-live`
  and `--pinout-mirror`.
- **Drill table & hole map (`src/doc/drills.js`)** reads KiCad pad drills
  (including `np_thru_hole` mounting holes and oval slots with rotation)
  directly from `.kicad_pcb` bytes alongside `inspect.vias`, and falls back to
  `inspect.pads`/`inspect.vias` on Specctra DSN boards (noting that DSN files
  can omit pad drill diameters). In KiCad, `(drill ... (offset ox oy))` shifts
  the copper pad while the drill hole stays at the pad's `(at x y)` — matching
  `router/src/kicad.rs`, `hidden.js`, and `stl.js`. Group by
  `(type, plated, diameter_mm, slot_length_mm)` sorted ascending by diameter
  with table-local `T1..Tn` tool IDs (which may differ from Excellon `.drl`
  tool numbers, which start over in each file and group by diameter only), and
  export RFC 4180 Drill CSV (`tool,diameter_mm,slot_mm,type,plated,count`, dot
  decimal separator in every locale) via both the Export **Drills** card and
  `export_files({ kind: "drills" })` (requiring an up-to-date PCB, enforcing
  the 64 KiB response limit across the full JSON payload by omitting
  `coordinates_mm` with `coordinates_omitted: true` when needed — including
  with `download: true` — and subject to the in-browser AI download block).
  Keep active drill highlighting as local live-camera view state in `board2d`
  (2D CAD & Fab, reusing a frozen empty overlay so idle `store.notify()` never
  redraws) and `board3d` (WebGL2 Pass 4 collars with depth-tested + X-ray
  overlay so holes under connectors/ICs and NPTH holes remain visible on both
  faces) without mutating undo/redo history, proposals, or MCP `preview_board`.
  Reset the selected drill row when switching projects and clear any active
  canvas selection when choosing a drill row. Place the **Drills** card in
  Export below `3D model (STL)` and keep `Download Drill CSV` disabled before
  a PCB exists so Tab order and 390 × 844 layout invariants stay intact. The
  E2E suite also accepts `--drills`, `--drills-live` and `--drills-mirror`.
- **DFM preflight in Checks (`src/doc/dfm.js`)** measures the inspected PCB
  once and compares it with three profiles. Every limit comes from the
  maker's own page, read on the date in `checked`. Change a figure only after
  reading that page again, and update the date. JLCPCB gives the difference
  between via and drill diameters. Halve it for the radial ring. PCBWay's
  0.15 mm ring is for vias. For component holes at 35 µm, its advanced
  table gives 10 mil for the normal process and 8 mil before special review.
  Keep that estimate, PCBWay's edge distance and slots marked `approx`.
  Neither maker states the 100 × 100 mm price step in text. A `warn` is a
  published recommendation or surcharge. Without one it is within 10% of the
  limit. JLCPCB has a stricter limit between SMD pads than elsewhere. The kind
  closest to its own limit speaks for the spacing, drill and ring rows.
  Read KiCad pads, slots, cutouts, padstacks and curves from the board bytes.
  The inspection circumscribes rounded pads, simplifies custom ones, has one
  size per slot and skips unplated holes. It
  also has no nets for a KiCad 10 file, which lacks the net table, and reads
  blind vias as through vias. It can join the bounding octagons of separate
  round pads. Before passing zero opens, match pin counts per net and check
  for a copper path on shared layers, including plated barrels.
  Missing minima (even on a board without tracks or holes) and partial
  measurements give `unknown`. Keep any measured failure. Router defaults
  can supply two layers, via dimensions or a DSN bounding box. None proves
  compliance. Resolve KiCad layer aliases inside padstacks too. Otherwise
  the front diameter can stand in for a smaller land on the back. A DSN
  inspection shows only the first pad shape. It can skip a wire, replace
  its width with a routing rule or use a default via. Cross-check the
  original DSN, keeping the active inspection for traces added in a session.
  Loose Edge.Cuts lines also invalidate board size, even across
  a gap under the STL joiner's 0.01 mm tolerance. Compare before rounding.
  Keep the stroke width when converting a KiCad 5 arc to three points
  in `stl.js`. A 0.5 mm stroke takes 0.25 mm off the gap to a custom pad.
  Curves are split to within 0.5 µm here but coarsely
  in STL and rerouting, where the vertex count matters. Pours are not measured,
  and open nets that all have one give `warn`, as KiCad may join them on refill.
  The mark is live-camera view state that shares the drill overlay with
  `mark: true` (no filled hole, no barrel in 3D). Any selection, DRC row, new
  inspection or leaving Checks ends it. `focus` in `board3d` lasts until Fit,
  so clearing a mark leaves the camera alone. It is a folded row at the
  bottom of the DRC card. As a card of its own it pushed the first DRC row
  under the sticky footer at 390 × 844. Focused Chromium checks accept
  `--dfm`, `--dfm-live` and `--dfm-mirror`.
- **Copper balance in Checks (`src/doc/copper-balance.js`)** cuts the board into
  thin rows and joins exact spans in each, so overlaps count once. Rows are also
  cut at every corner, which makes straight copper exact. With rows of one height,
  or measured at shifting heights, a regular grid of tracks came out as 4% or 60%
  instead of 38% depending on its position. Copper comes from `readBoard`
  in `dfm.js`, less drilled holes, unused lands and what lies outside the outline.
  `unusedLands` follows `unused.rs`, except that a track never takes over the net of
  a pad. Pours use KiCad's saved fill until copper of another net lies in it. Then
  the zone is estimated as if filled again. A fill that differs from the estimate by
  more than 5% of the board (`REFILL`) can be old, or the estimate can be wrong. The
  estimate is shown, but the answer is `unknown` unless both give the same one. The demo boards are
  saved with the fill of tracks they no longer have, so ECC83's B.Cu is estimated at
  82% and not the saved 58%. That is not a bug. The estimate leaves out necks under
  the zone's minimum width, but not thermal gaps. Loose pieces follow KiCad 10.0.8,
  as refilled on 2026-12-28. Each zone is judged alone: when no piece of it reaches a
  pad all stay, otherwise only the pieces that do. The way to the pad can go through
  any copper of the net, such as stitching vias and another pour, so `connect` joins
  all pieces on all layers first. A loose via or track leads nowhere. When the answer
  hangs on a piece that the estimate removes, or keeps only through a pour beside it,
  it is `unknown`: KiCad decides that on details such as the width where they meet and
  what fills the place of a removed piece. Do not chase each case instead. The areas
  in `copper-balance.test.js` come from those refills. KiCad also keeps
  `min_hole_clearance` from the project, 0.25 mm by default, between any hole and
  another net's copper. The inspection's `hole_clearance` is between holes. Rows have a cap (`MAX_WORK`).
  Above it cuts merge, and such rows are measured at random heights, never half way
  up, or grids alias again. Filled drawings on copper count. Text, dimensions, dashed
  lines and hatched drawings do not, but the largest area they could have makes the
  answer `unknown` when it could change it. Overlapping or nested cutouts make the
  outline unverified in DFM, the panel and the Fab drawing too.
  Compared on 2026-12-28 with KiCad's own fill on its original demos: 0.5 percentage
  points too much on ECC83, 0.8 on Video and 1.1 on Complex Hierarchy, which has 155
  zones, and 0.8 too little on Sonde Xilinx and 0.4 on PIC Programmer, where a box
  stands for each text in the pour. The inspection has no
  outline for a DSN plane, only `has_pour`, so read planes from the DSN. An
  unverified outline, unreadable copper or a hatched pour without a current fill
  gives `unknown`, never Balanced. The
  status is judged on the figure rounded to 0.1. The limits (15 and 20) are a rule
  of thumb and not from a manufacturer. Like DFM it is a folded row in the DRC card,
  measured only while Checks is open. To make room for it at 390 × 844 the DRC
  summary on screen is brief, as the unchecked rules are listed below the issues.
  MCP and the chat keep the long one. Focused Chromium checks accept
  `--copper-balance`, `--copper-balance-live` and `--copper-balance-mirror`.
- **Fab drawing in Export (`src/view/fab-drawing.js`)** goes to a manufacturer,
  so nothing on it may look more certain than it is. The outline comes from
  `readBoard` in `dfm.js`, as in the DFM board size, and an outline it cannot
  verify gets `(?)` and a note. Holes come from `summarizeDrills`. Every value
  has a source: board file, chosen, or default with a `*`. The file's
  `copper_finish "None"` means nobody has chosen one (ECC83, PIC Programmer).
  Ignore a stackup whose copper layers differ from the board's, and leave the
  dielectrics without a thickness on a board with four or more layers. The mask
  choice is separate from the Fab preview's, which is only a visual estimate.
  A proposal's drawing says it is not approved, on
  the sheet and in its filename. A contour that crosses itself counts as
  unverified in DFM too. Symbols shrink one by one where holes are close, since
  they are opaque, and a slot needs its direction line for the same reason.
  One SVG unit is a paper millimetre and `width`/`height` are in mm, so a print
  at 100% is to scale. A larger ISO sheet is chosen when the table does not fit
  or tight holes would make the letters too small (PIC Programmer gets A3).
  The card shows the approved PCB in an `<img>`, which keeps the IDs in the SVG
  apart from the page. The date is part of the file, so pass it in tests.
  `fab_drawing` and `export_files({ kind: "fab_drawing" })` return the same SVG
  and require an up-to-date PCB. Focused Chromium checks accept
  `--fab-drawing`, `--fab-drawing-live` and `--fab-drawing-mirror`.
- **Panelization in Export (`src/doc/panel.js`)** is a planning sketch and never
  changes the fabrication files. Limits come from the makers' own pages on the date
  in `PANEL_RULES.checked`. Change one only after reading the page again. The
  outline comes from `readBoard`, and a board without a closed one is refused.
  A routed rail has a 2 mm gap of its own, a V-scored rail none. Fit tries 0° and
  90° until the user turns the board, and takes the smaller panel on a tie. For
  the Zigbee board it gives 1 × 4 (52 × 96 mm), which is too narrow for V-score
  at JLCPCB (70 × 70 mm), so the warning is correct. Copper and overhanging parts
  count only on sides that face another board or a rail. J1 sticks out 0.63 mm
  (USB-C) or 14.35 mm (USB-A) by the estimated 3D bodies, so tabs avoid it too.
  Tabs need a straight edge on both boards, and holes follow a curved outline.
  The board size is exact and unrounded until shown, since an error repeats
  across the panel and changes what fits. Take it from `extremes`
  in `hidden.js`, never from the straight pieces of a curve. Text,
  fields and drawings on copper only give a warning, since DFM does not measure them.
  Rows, seams and boards are nested `<use>` elements, which keeps 50 × 50 boards
  under 64 KiB. The choices are local to the card and start over with a new
  project. `sheet-svg.js` and `view/enlarge.js` are shared with the Fab drawing.
  Focused Chromium checks accept `--panel`, `--panel-live` and `--panel-mirror`.
- **Holes and outline in the fabrication files (`router/src/fabsrc.rs`)** come from
  the `.kicad_pcb` bytes, since the router's own board has round drills, one
  outline polygon, through vias only and shared padstacks for via drills that
  differ by 1 µm. `drills.js` and `dfm.js` read the same bytes.
  `fab-export.test.js` compares all three, so change them together. Plated holes
  go to `-PTH.drl` (always written), unplated ones to `-NPTH.drl` and each blind
  or buried span to `-L1-L2.drl`. Slots are `G85` from end to end, with the short
  side as the tool. A pad's saved angle is its total angle on the board, also in
  a turned footprint. Arcs stay `G02`/`G03`. KiCad 5 saves an arc as centre
  (`start`), first point (`end`) and `angle`, clockwise on screen. A board without
  Edge.Cuts gets an empty outline and a manifest note, never the router's 2 × 2 m
  box. Never use the router's `PadShape` for copper around an unplated hole: its
  octagon reaches outside a rounded pad and shorted two nets that DFM passed.
  `Land` is exact, per padstack layer. KiCad 5 leaves out a via drill that equals
  the net class's, with `uvia_drill` for micro vias. A via between layers the
  board lacks stops the export. Backdrills, countersinks and unreadable shapes
  give a manifest note. Plated pads with rounded or cut corners, trapezoids and
  custom pads use it too, in copper and mask. A custom pad is drawn piece by
  piece, since overlapping Gerber objects merge by themselves. The
  router reads padstack sizes per layer
  and follows Edge.Cuts curves within 0.01 mm (`ROUTER_ERROR` in `hidden.js`). Compared on 2026-12-27 with KiCad 9.0.9's own plot, rasterised by gerbv at
  20 µm: drill files are identical on Zigbee, ECC83, Sonde Xilinx, PIC Programmer
  and both fixtures, as are the outlines apart from subpixel differences on
  curves. The known difference is pours, which are not filled. Curved tracks
  come from the file (`arcs`), since the router's are made of straight pieces.
  gerbv refuses `-O` and `-W` with many decimals and takes minutes on filled pours.
  It also draws KiCad's macro apertures wrongly for custom pads, so plot with
  `--disable-aperture-macros`.
- **Text and drawings on copper (`drawn.rs`, `text.rs` in `router/src`)** follow the
  code of KiCad 9.0.9 and come from the board file alone. `newstroke.txt` is KiCad's
  stroke font up to U+25FF. Its CJK glyphs would add 2 MB, so such texts are left
  out. TrueType text uses the outlines KiCad saved in `render_cache`, only when
  their text and angle still match. KiCad's plot ignores `line_spacing` except in
  a knockout, and a broken line loses its fill. A knockout uses the pen in the
  file to place its letters, before the limit of a quarter of the size.
  Knockouts come first in each copper layer, since `%LPC` also clears what was
  drawn before. Of two that meet, the later one is therefore left out. Everything
  left out goes through `unread` to a manifest note: dimensions, tables, barcodes,
  broken lines along curves, text that needs the date, file name or net names, and
  what exceeds `LONGEST`, `MOST` or ±5 m. Words such as `unlocked` and `knockout`
  can also be a text or a layer's own name, so check their position in the list.
  KiCad's own layer names win over a user's alias, which can even be `B.Cu`.
  Text variables come from the project beside the input, also after routing.
  `parse_kicad` reads whole characters after an escape. The router's own `parse`
  still reads bytes, since that decides the size of its keepouts around texts.
  A whole circle is two half arcs, since gerbv can draw a single one as a dot.
  DRC, `hidden.js` and manual edits do not measure these objects, and the manifest
  says so. `fab-text-kicad.json` holds the extents from KiCad's own plot. Compared
  on 2026-12-27 with KiCad 9.0.9 as above: `fab-text`, PIC Programmer and Sonde
  Xilinx (without pours) and random boards in file versions 2021, 2022 and 2024
  differ by single pixels on edges, apart from a knockout with only blanks.
- **Unused layers (`router/src/unused.rs`)** follow `FlashLayer` in KiCad 9.
  Only a `thru_hole` pad or a via can lose its land, never its mask opening.
  `keep_end_layers` keeps the outermost layers of the hole, for a blind via its
  own two, and turns removal on by itself, since KiCad's last token decides.
  KiCad 10 adds `start_end_only`. A layer counts as connected when something
  overlaps the hole there, and for connections every conditional layer has only
  its hole, also where a pour keeps the land. A pad or via that meets the hole on
  one layer counts on every layer it joins. Tracks and vias first take the net of
  the pads they join, when those agree. Pours count only by
  `zone_layer_connections` from KiCad's last fill. One nanometre decides whether a
  whole land stays, so use the file's coordinates, never the router's 0.1 µm.
  The router, DRC, DFM and 3D view see a land on every layer. That is cautious
  for clearances but not for connections: a track that ends on a removed land
  counts as connected there, so the manifest warns about it. The export reads the
  routed file when it routes in the same run. Compared on 2026-12-27 with KiCad
  9.0.9: `fab-unused` differs by single pixels on edges, and 72 random boards
  with 28,000 lands differ on five: an arc without length, and shorted nets.
- **Silkscreen and stencil Gerbers** come from the board file, independently
  of the simulated legend in Fab. Only write a face with plotted artwork.
  Use positive X2 Legend and Paste and keep the bottom in board coordinates.
  Do not subtract the mask. Drawing limits and warnings are separate from
  copper. KiCad ignores Zigbee's paste pads when plotting unless the compiler
  declares the paste layers too. U3's usual reference position overlaps D1's
  cathode. Try the opposite edge of the footprint at compile time. This
  is only an estimate and never moves imported text. The text stays
  horizontal so its width matters after a quarter turn. KiCad 9 plots
  board text and text boxes even with an obsolete hide flag in the effects.
  Only footprint fields and fp_text can be hidden. A routed Sonde Xilinx
  package now exceeds MCP's 64 KiB inline limit. Ask for the manifest
  or use download from an external client.
  Only explicit paste layers count, even for
  through holes. A paste-only pad already describes the opening. Otherwise
  inherit the absolute margin and ratio independently from pad, footprint
  and setup (`pad_to_paste_clearance` and `pad_to_paste_clearance_ratio`).
  The zero rule is the same as for mask. Apply the ratio to each local
  dimension before rotation, on each edge. Omit closed windows and custom
  or trapezoid pads that need shrinking, with a manifest note. Compared
  on 2026-12-29 against KiCad 9.0.2 with Gerbonara at 25 µm on Zigbee,
  ECC83, PIC Programmer, Sonde Xilinx and `router/tests/legend.kicad_pcb`.
  The same 13 nonempty layers, with only edge pixel differences. For
  chamfered pads with different X and Y margins follow 9.0.9, which
  resizes both axes where 9.0.2 uses the X margin alone. Sonde has
  17 paste openings per face and Zigbee 84 on the front. Focused Chromium
  checks accept `--gerbers`, `--gerbers-live` and `--gerbers-mirror`.
- **Solder mask openings (`Opening` in `router/src/fabsrc.rs`)** come from the
  board file alone. The margin is the pad's own, else the footprint's, else
  `pad_to_mask_clearance`, else 0. A margin of 0 on a pad or footprint counts in
  KiCad 9 files, but means “not set” in files up to version 20240201. A pad on
  the mask alone gets no margin. As in KiCad's plot, a rectangle gets round
  corners when it grows, while a rounded one keeps its corner ratio. Growing any
  other shape is the same fill with a round pen of twice the margin along its
  edge. Shrinking a custom or trapezoid pad needs polygon offsetting, which the
  router lacks, so its opening stays as large as the copper and the manifest says
  so. A padstack layer that names its shape starts without cut corners and slant,
  but adds its drawing to the pad's own. The manifest also names what the mask
  files leave out: untented vias, other objects on the mask layers, and joining
  across webs narrower than `solder_mask_min_width`. Compared on 2026-12-27 with KiCad 9.0.9 as above, the
  mask matches on the four boards and all three fixtures. `fab-mask` has every
  pad shape at each level, and differs by at most 6 µm, on curves.
- **PCB ruler** measures in board mm with positive Y up. Compare all visible
  pad and via centres within 12 CSS pixels together. The normal hit test
  prioritises DRC and vias, so it can choose a more distant point. Keep taps
  at full precision until formatting the result. A new inspection clears
  the points, even if its design name is unchanged. Measure takes precedence
  over Shift, and Clear and Esc leave the existing selection and net alone.
  Only the live canvas and its PNG include the ruler. At 390 × 844 the PCB
  toolbar wraps to two rows. Keep the dimensions above the canvas so they
  cannot obscure an endpoint in the top right corner. Resize both views
  after updating the caption and banners. Otherwise a PNG requested before
  the next animation frame can have the previous view's caption height.
- **Download view PNG** in Export captures the visible canvas at its current
  resolution, including zoom, highlights and any pending PCB preview. MCP
  screenshots refit the camera. Board and fabrication files still use the
  approved revision. Keep the PNG control below the fabrication package.
  At 125% scale, 1031 CSS pixels round up to 1289 bitmap pixels. Both
  renderers need to fill the last pixel completely for an opaque PNG.
  Use the input filename for a standalone board. A DSN's internal design
  name can include a directory, as in the Sonde Xilinx demo.
- **Designer chat scrolling (`#chat-log`)** reconciles `<article data-msg-id>`
  nodes in place so open `.msg-trace` disclosures and keyboard focus survive
  streaming updates and full `renderAll()` redraws. Follow new text and
  messages only while already at the bottom; any upward movement (`scrollTop`
  decreasing while away from the bottom, `wheel` with `deltaY < 0`, or a
  single-finger downward `touchmove` > 1 px) detaches auto-follow immediately
  even during fast 25 ms streaming, while the `16 px` bottom slop only
  re-attaches when scrolling downward toward the end. When scrolled up,
  anchor on the first visible surviving `data-msg-id` and its top offset
  (including across 120-message ring-buffer eviction and tab switches), disable
  browser `overflow-anchor` on `#chat-log`, and show `Jump to latest` only
  when new or updated replies arrive below the viewport. Keep it beside
  the mobile input so it cannot cover text. Opening a trace can push the
  end out of view without a scroll event. Keep the actual details node and
  observe its `open` attribute before the next delta. Only submitting the
  local form resumes follow automatically, including in Demo mode. An
  external MCP event must preserve the reader's place.
- **Open connections in Route** belong to the PCB being viewed. Read
  `store.active('active').inspect.nets` even during a preview. The board in
  `get_board_state` is the approved revision. Hiding Airwires or copper
  layers must leave counts unchanged. Flag stale PCB counts even at zero.
  Selecting a net is temporary view state. Drop that selection when the
  inspected revision or proposal changes so a routed net cannot stay
  highlighted after its row disappears.
  The guided UART fix already highlights `UART_HOST_TX` before compilation.
  Reveal the highlighted row inside the list on first opening Route and on
  highlight changes. Leave manual scrolling alone on other store updates.
- **All nets in Route** uses the same highlight and active inspection.
  Keep the search through routing, discard and Undo, and clear it on loading
  another project. Match the displayed name with NFKC and case folding.
  Count every segment of a routed polyline at full precision. Pad edges,
  trace widths and via radii affect the zoom box only. Show “0 open” for
  nets with no opens and no traces. On Sonde Xilinx, 16 single-pad nets
  would otherwise read “Routed” before routing. Fit the zoom box between
  the overlays and keep the current side. The guided UART fix and a clean
  Zigbee project can produce different lengths and via counts on 3V3.
  Compare the list with the router's figures for the board on screen.
- **Trace current in Route (`src/doc/trace-calc.js`)** follows the active
  inspection. Use the same highlighted net as All nets for pads, vias and
  `set_view`. Keep the card closed after the user folds it. A tap on a trace
  covers the selected `trackRun`, which can include bends
  and changes of width. A net uses the unrounded All nets length and the
  narrowest routed segment, even on a branch. Ignore zero-length segments.
  Model all that length in series and use the inner rating if any of it
  is on an inner layer. There is no current sharing, via or pour model.
  An unrouted net has no dimensions, even when it has a track width rule.
  IPC-2221 uses square mils and 35 µm/oz. DC resistance uses ambient plus
  the allowed rise. PASS compares full-precision amps only. Round the
  displayed minimum width up and maximum current down for re-entry.
  Keep what-if inputs out of the store and both MCP queues read-only.
  Gemini's FunctionDeclaration only accepts string enums, so list numeric
  copper choices in the description too. The focused E2E checks accept
  `--trace-current`, `--trace-current-live` and `--trace-current-mirror`.
- **Controlled impedance (`src/doc/impedance.js`)** needs the width at
  the tap. `trackRun` puts that segment first even if the run changes
  width. A whole net uses the narrowest nonzero-length outer trace on
  the active inspection. Use physical layer order, including for DSN.
  Inner layers have no microstrip result. Stackup and equal-width pair
  gap are local assumptions, independent of routing rules and pending
  edits. The width solver fixes the physical edge gap. For each trial
  the Hammerstad–Jensen equivalent strips keep their centres, reducing
  the effective gap used in the Kirschning–Jansen coupling terms. Use
  the odd mode for pair delay and twice its impedance for the pair.
  The 390 × 844 Route panel has about 322 px above the status bar. Keep
  the primary results above the stackup notes. Focused Chromium checks
  accept `--impedance`, `--impedance-live` and `--impedance-mirror`.
- **Length match in Route (`src/doc/length-match.js`, card in `src/view/`)**
  compares all routed copper per net, as in All nets, never a pin-to-pin path.
  Nets with open connections, a pour or no traces are never compared, but a
  difference that is already too large between the others stays a warning. Groups
  come from the names alone, and a net belongs to one group at most. Both sides
  of a pair must exist under the same sheet path. M pairs with P only after D.
  Each spelling (`+`/`-`, P/N, DP/DM) pairs only with itself, and a net with two
  possible partners gets none. A DSN plane shows only as `has_pour` on its net.
  Sonde Xilinx has two names per line (`/CLK-D1`, `/TMS-PROG-D2`), so an index
  after the last hyphen makes a bus of three or more, and the rest of its cable is
  JTAG (`TD0` with a zero). The delay is per trace width on FR-4 without coupling,
  and √εr inside the board. Every via counts the full thickness from the file.
  The lit group is live-camera view state like the drill row: any selection, net
  highlight, drill row, DFM mark or schematic view ends it, and so does loading a
  board, since the next one can have a group with the same name. The camera moves
  only when the user chooses a group or ticks a net in it. Routing, Apply, Undo and
  a new tolerance leave it alone, even when a net of the group is missing on the
  other PCB. The canvas draws the group's pads even with `pads` off, since an
  unrouted net has nothing else to show. Choosing a group or ticking a net does turn on
  the F.Cu or B.Cu button it needs, as locating a part does, and `preview_board`
  follows those buttons. Colours come from
  `lengthColours` in `theme.js` for 2D, Fab and 3D, with darker tones on a white
  mask. The 3D ribbons share the drill collars' buffer and pass. Fab keeps its side
  and offers Flip to nets when nothing of the group shows. Esc clears a measurement
  first, then the group. Focused Chromium checks accept `--length-match`,
  `--length-match-live` and `--length-match-mirror`.
- **Marked copper (`src/doc/copper.js`, `src/doc/reroute.js`)** is a selection
  with `tracks` and `vias`, whether it came from a tap (`trace`, `via`) or from
  Mark, Shift or an area (`copper`). `reroute_selection` lifts exactly those
  forms out of the `.kicad_pcb` text and runs the router on the rest. The loader
  fixes all copper it reads, so nothing else can move. Match by net, layer and
  end points, never by inspect ID: IDs and the way polylines split change when a
  board is read again. For the same reason, inspect the base board anew before
  comparing nets. Tracks locked in KiCad stay.
  `--only-net` drops copper the router added to other open nets, and `--avoid`
  blocks an area during the run only. A new path is "this" on the proposal, and
  Discard restores what was selected before. A `.dsn` cannot be rerouted in
  part, since its copper is in the `.ses` file.
  The loader reads blind and micro vias as through vias, and DRC sees no more than
  the loader, so `ripUp` refuses such boards. `rerouteCopper`
  refuses marked nets with open connections and no pour, because the router
  would finish them too. A result that only removes copper is not offered.
  Avoid boxes go out from pad edges, and the distance is measured on the result.
- **Curved tracks** are fixed polylines to the router, with straight pieces within
  0.5 µm of the arc (`CURVE` in `kicad.rs`). `Board::curves` remembers which items
  they are, and the inspection gives those traces `mid`. In JavaScript one arc is one
  track with `from`, `mid` and `to`, never its pieces: use `trackPath`, `trackLength`
  and `offTrack` from `geometry.js` instead of a line between the ends. On the board it also
  carries the router's `path`, since three rounded points can give an almost closed
  circle another shape. `bareTrack` leaves it out for agents, and a move shifts the
  file's own numbers. Keys of moved copper must come from the numbers as written, or
  DRC errors on it are not recognised. An edit whose copper is not found again is refused.
  `arc_circle` in Rust and `arcPoints` in JavaScript must decide with the same formula
  whether an arc is straight or closed, and only where a rounding error cannot matter.
  Otherwise a move or a reversed arc can turn 0.1 mm of copper into a circle in Gerber
  alone. Never round the points first, since footprints are turned before Gerber. The router never
  removes or rewrites an arc, and Gerber draws the arc from the file. DRC reports the
  pieces in a row that break a rule as one finding. A moved arc keeps its shape, so
  its neighbours get a joining track. `track_width` in DRC applies only when the project
  file states `min_track_width`, and a manual edit may still move a track that was too
  narrow before. Compared on 2026-12-27 with KiCad 9.0.9 on 1,200 random arcs beside
  another track, arc, via or pad: the same clearance errors, except within 1 µm of the
  limit, where KiCad is more tolerant. KiCad stops at about 500 errors of a kind, so
  split larger comparisons.
- **Connected tracks** (`items_touch` in `board.rs`): a track joins another track or a via
  when they overlap by at least 15% of the narrower half width, also where two tracks cross
  without an end there. KiCad 9.0.9 joins anything that overlaps. Between two straight tracks
  the centre lines must be within 85% of the narrower half width, so a thin track that ends
  in the edge of a wide one reads as open. Counting all overlap there too changes the
  reference routing of PIC Programmer, so it needs a benchmark first. Never use a via's
  octagon for this, since it reaches up to 8% outside the copper.
- **Manual routing (`src/doc/edit.js`)** writes tracks and vias into the
  `.kicad_pcb` text and reads the file back for DRC. Edits collect in the
  pending proposal, while `route_board` starts from the approved revision and
  replaces it. A new DRC error refuses the edit, except open connections, since
  a track drawn in steps leaves some. The DRC report does not say what a track
  hits, so `collisions` works that out for the message and never decides.
  Judge every error on copper in a new place, never by comparing reports: an
  old clearance error can hide a new short at the same location.
  The router keeps one outline (the largest Edge.Cuts loop) and only the corner
  points of custom pads. `src/doc/hidden.js` reads cutouts and drawn pad copper
  from the file, and manual edits and `reroute_selection` refuse to touch them.
  `route_board` and the DRC report still do not see them.
  `move_copper` rewrites forms in place to keep UUIDs and settings. It joins
  only what meets on the centre line. A neighbour with a branch, via or pad
  along it stays and gets a joining track instead of stretching. Copper that
  merely overlaps comes loose, which the reply shows as an open connection.
  A moved track can keep its net's length and count, so `computeBoardDiff` also
  compares positions.
  Coordinates are PCB millimetres with Y up in every tool. KiCad files and
  `placement_mm` have Y down.
  The headless server masks anything like a path in errors, and `/CLOCK` is a
  net name. Tools in `NAMES_NETS` clean only the router's own errors.
- **Apply and Discard** can wait in the queue behind a command that replaces the
  proposal. Pass the `sha256` of the proposal the user saw, as the buttons do.
- **Local WASM only on the hosted site (no server-side routing on `vibedit.app`):**
  Owner decision (2026-12-22): do **not** offer server-side routing on
  `vibedit.app` so routing workloads cannot saturate the small host server.
  All routing on the published pages runs 100% locally in the
  user's browser via `freerouting-rs` compiled to `wasm32-wasip1` (in-memory
  WASI Preview 1 Web Worker, offline-capable). The server-fallback UI toggle
  stays completely hidden unless connected to a self-hosted local bridge
  (`bridge/server.js`) that explicitly advertises `server_router: true`
  (requiring local UI checkbox consent + `Origin`/`Host`/`Content-Type` checks).
- **Static & download safety:** When `SERVE_STATIC=1`, files are served only
  after rejecting `..`/nulls/backslashes and verifying `fs.realpathSync` stays
  strictly inside `index.html`, `style.css`, `LICENSE`, `NOTICE`, `src/`, or
  `assets/`. Export downloads sanitize filenames and require matching
  `X-BoardLab-File` headers. Error strings are sanitized at HTTP/MCP
  boundaries so no host paths leak.
- **Specctra DSN vs KiCad fabrication:** Specctra `.dsn` routing outputs a
  `.ses` session file; Gerber/Excellon fabrication export is refused on `.dsn`
  inputs so unrouted copper is never exported silently.
- **DRC coverage:** Built-in DRC checks all alive traces and vias (including
  `UserFixed` items imported from existing `.kicad_pcb` files) on both
  rectangular and polygon board outlines, and explicitly lists unsupported
  rules (silkscreen, full zone refill, NPTH mounting holes).
- **DRC navigation in Checks** follows the active report's immutable
  `issues` array. The approved board wrapper changes on every read and a
  proposal can reuse issue IDs. Keep expanded rows and keyboard focus across
  redraws, starting with 60 rows when the report changes. The PCB canvas and
  `preview_board` show the first 80 rings plus the focused issue, drawn last.
  Hit-test only the rings drawn on the canvas. The PIC Programmer demo has
  125 findings before routing and exercises both limits. Both PNG renderers
  and the live caption share the ring selection in `src/view/issues.js`.
  Opening an ERC or DRC row selects the same “this” as its ring and shows
  the explanation inline. Reading all 125 must leave the 120-message chat
  buffer and revision history intact. Defer scroll resets for hidden
  Checks and Route panels until they have a scroll box. Keep the reader's
  place on the same report. Key ERC rows by immutable schematic since
  `check_schematic` always returns a fresh issues array, including during
  DRC review by another participant. Pointer expansion from the sticky footer must
  not skip unread rows. Keyboard activation continues at the first new row.
  Group the full DRC report by `issueSeverity` before paging. The filter
  belongs to Checks alone and resets to All on a different issues array.
  Keep the PCB rings, “this” and board totals independent of the list.
  Show an open explanation only beside its original issue, including when
  that row returns on a later page. In the 125-row synthetic report the
  only warning is drc-121, so the third page of Errors starts at drc-122.
- **PCB display labels** decode KiCad `{slash}` only for display. Keep the
  exact net name for commands, comparisons, highlighting and export.
  The inspection contains keepout geometry without purpose. Only the
  compiler can identify the built-in antenna zones. Carry that label into
  routing proposals and use “Keepout” on imports. Live dimensions belong
  outside the drawing so the toolbar can wrap above either banner.
  The 540 × 320 landscape layout leaves just 210 px for the PCB. Let
  the live caption wrap between the DRC count and the dimensions. PNG
  previews keep the same information on one line. At 861 px the viewer
  has 451 px. Keep “this” and coordinates together below the caption
  and notifications clear of both the caption and the Checks footer.
  On mobile and low landscape viewports (`<= 860 px` or landscape `<= 500 px`
  tall), `#sch-status-group` floats below `.top-bar` (`top: 45px; right: 6px`)
  so `Blocks`/`Schematic`/`PCB` and
  `Fit`/`−`/`+` always fit inside 390 px without clipping `+` even when
  `USB-C · ERC PASS` is shown with wide fonts, and `#sch-status-group` is
  hidden in PCB mode so it leaves no empty flex gap.
- **A board from scratch over MCP (blind agent rounds, t1519, 2026-12-30):**
  Two agents that had only the MCP address and an assignment (ESP32-C3 module,
  USB-C power, 3.3 V regulator, two buttons, LED, 1 × 6 header on 30 × 40 mm,
  routed, checked, panelized 2 × 2, with Gerber, drill and BOM) both handed in
  a routed Zigbee dongle. Nothing said that the catalog is all there is, no
  project could start empty, and a part could only be moved by editing a saved
  project file. What the fixes rest on:
  - Only catalog parts can be placed, and an agent must hear that at the first
    miss. `add_symbol`, `bind_part` and `search_parts` answer an unknown id or
    an empty search with what exists. The enums and lists in `schema.js` come
    from `SYMBOLS` and `PARTS_CATALOG`, so a new part needs no schema edit. A
    new category still needs its `<option>` in `index.html`. Look symbols and
    footprints up with `getSymbol` and `getFootprint`, which take own keys
    only: `constructor` passed a plain `SYMBOLS[id]` check.
    `blank-project.test.js` checks every catalog part for a symbol, a land for
    each pin and an offered category.
  - `load_project({ preset: "blank" })` (`createBlankProject`) has no blocks, no
    `usb_connector` requirement and no new project field. Its outline is the
    `enclosure_size` requirement, which is also how an agent changes it later.
    Symbols added without a position take the first free place in the
    schematic, and the view follows them only in a project without blocks.
  - `place_component` is the one new tool. Without it the only way to say
    where a part goes was to export the project file, edit `placement_mm` and
    load it again, which drops the history and which one of two agents never
    found. It takes PCB millimetres with Y up like every other tool, while
    `placement_mm` in the project stays KiCad's Y down. It refuses a position
    that the compiler would clamp to the edge or reject for overlap, with the
    range or distance that works. The figures in the message are rounded away
    from the limit, so sending them back is accepted: 13.7 − 10 is less than
    3.7 in binary. It also refuses a part in another part's antenna keepout,
    where nothing can be routed and the nets stay open without a reason given.
    Placement compares courtyards only, so every land must lie inside its own
    (the module's reach 0.5 mm outside its body). The keepout follows a module
    that the compiler places, too. Parts never placed are arranged again at each
    compile and are not written back, since compile shares the unchanged
    schematic with the history. `placement_hint` on a footprint says which way
    an opening or antenna faces at 0°. Angles are counterclockwise from above.
  - The compiler writes the footprint's angle on every pad, since KiCad saves a
    pad's angle on the board. Before, a turned footprint kept unturned lands:
    a USB-C connector at 90° had 1.6 mm lands at a 1.5 mm pitch. DRC said
    nothing, and still would: it does not compare the pads of a board with
    each other.
  - `export_files` kinds `bom` and `cpl` use `bomCsv` and `cplCsv`, as the
    buttons do. The BOM needs no PCB. Pick & place is for the approved,
    up-to-date PCB only. A routed 30 × 40 mm board with the module is already
    66 KiB of Gerber, over the inline limit, and on the published page
    `download: true` saves to the user's browser where the agent cannot read
    it. `files` with kind `fab` returns the named files only, and the error
    lists the names and sizes to choose from.
  - `usb_connector` swaps the connector only in a project that already has that
    requirement (the demo). In one made from scratch it is a note, and the
    USB-C/USB-A buttons in Parts are hidden: one tap there replaced a hand-wired
    connector with the USB-A plug and dropped its nets.
  - `plan_panel` adds `how_to_order` to its reply only, not to the drawing.
    Agents asked to panelize expected panel Gerbers and reported the task as
    failed. Manufacturers build the panel from the single-board files, and
    JLCPCB's own option is “Panel by JLCPCB” with Edge Rails (its panelization
    help page, read 2026-12-30).
  - The ESP32-C3-WROOM-02 land pattern follows the Espressif datasheet and was
    compared with KiCad's `RF_Module:ESP32-C3-WROOM-02` and LCSC C2934560. Its
    origin is the middle of the module, and the antenna is the 6.2 mm at −Y in
    KiCad. The keepout is KiCad's: 5 mm past the module on the three free
    sides. The push button (LCSC C318884) wires two diagonal lands only, which
    holds whichever pairs are joined inside. Stock and prices of the four parts
    added were read from lcsc.com on 2026-12-30.
  - In t1519 eight catalog parts still had stand-in footprints from the demo
    (`simplified` on the footprint): both USB connectors, both regulators, both
    bridge ICs and both Zigbee modules (replaced with real land patterns in
    t1525 below, along with correcting E18-MS1-PCB from `C2838502` to `C97344`).
    `search_parts` and `add_symbol` still emit `footprint_note`, and
    `compile_to_pcb` and the fab, manifest and BOM exports carry
    `footprint_warning`, in the reply only: any future stand-in footprint that
    is not a real land pattern must set `simplified`. Symbols keep logical
    pin numbers (the LDO's VOUT is 4, the package lead is 5), so a real land
    pattern carries the symbol's number on the right land and no number on an
    unused one.
  - `search_parts` and `add_symbol` give `courtyard_mm`, `lands_mm`,
    `placement_hint` and `keepout_mm`, at 0° with Y up. Without them the first
    placement was made blind and compiled once just to read the pads.
    Automatic placement spreads parts out and cannot pack the assignment's 19
    parts on 30 × 40 mm. With nothing placed by hand, the error no longer
    offers `auto: true`, which would end the same way.
  - The two rounds, same assignment, counted from the tab's frames:

    | | Round 1 (`afb2a1ebe0`) | Round 2 (`b87029d480`) |
    |---|---|---|
    | Claude Opus 5.6 | 66 calls, 12 refused, 46 × 30 mm Zigbee dongle | 101 calls, 16 refused, the board asked for |
    | Gemini 4 Neon | 73 calls, 6 refused, Zigbee module on 30 × 40 mm | 89 calls, 3 refused, the board asked for |

    Both round 2 boards have 19 parts on 30 × 40 mm, 0 open connections, clean
    ERC, DRC and DFM, eight fabrication files, a BOM and a panel plan. Calls
    went up because the work now exists: 19 `add_symbol` calls each. Of
    Claude's 16 refusals, three hit the demo through its own script error and
    two were sent to see the list in the error.
  - Left as it is after t1519: no
    `remove_symbol` (undo, or start blank again), no panel Gerbers, no tool for
    copper pours, only two layers, and one call per `add_symbol` and
    `set_no_connect`. The router can leave a short stub that DRC reports as
    a warning (“ends without terminating”), which an agent removes with
    `remove_copper`.
  - A round is run with one headless Chrome per tab on the published page, two
    probes of different model families that get the address in a private file
    and a small MCP command line, and counts taken from the tab's WebSocket
    frames. Never write the address anywhere else.
- **Real land patterns for all catalog parts (t1525, 2027-01-02):**
  All eight previously simplified catalog footprints (`TYPE-C-31-M-12`,
  `Molex 48037-2200`, `AP2112K-3.3`, `AMS1117-3.3`, `CP2102N`, `CH340C`,
  `E18-MS1-PCB`, `E180-ZG120B`) now use real datasheet-verified land patterns
  cross-checked against official manufacturer PDFs, KiCad 10 footprints, and
  live LCSC/JLCPCB listings (`C165948`, `C2765195`, `C51118`, `C6186`,
  `C964632`, `C84681`, `C97344`, `C518908`). No catalog footprint sets
  `simplified` anymore, while `footprintWarning` / `footprintFacts` remain
  active if a future stand-in footprint sets it.
  - Keep existing schematic symbol logical pin numbers unchanged so saved
    `.boardlab.json` files stay valid; unused/mechanical lands have `number: ''`
    and multi-pad electrical pins repeat the logical pin number. Added
    `SYMBOLS.ldo_3v3_3p` (`1=GND, 2=VOUT, 3=VIN`) for the 3-terminal SOT-223
    `ams1117_3v3` (no fake `EN` pin that would short VBUS to VOUT), leaving
    `SYMBOLS.ldo_3v3` untouched for `ap2112k_3v3` and existing project files.
    `openProjectFile` (`src/doc/project-file.js`) validates saved files with
    `sameData` first and then migrates the seven pre-t1525 simplified footprint
    IDs (`LEGACY_FOOTPRINTS`), upgrades saved `ams1117_3v3` symbols from
    `ldo_3v3` to `ldo_3v3_3p` (remapping pins `1→3`, `2→1`, `4→2` and dropping
    `EN`), and updates untouched pre-t1525 Zigbee default coordinates so saved
    projects still compile without courtyard collisions.
  - Bridge IC power hygiene: `CP2102N` ties `VREGIN` (pin 7) to `VDD` (pin 6,
    symbol pin `7`) in regulator-bypass mode per Silicon Labs Rev. 1.5 Fig. 2.3
    so its internal 3.3 V LDO never fights `U2`, while physical pin 8 (`VBUS`
    sense) stays on symbol pin `1`. `CH340C` keeps `VCC` on pin `1` and `V3` on
    pin `7`, and `src/eda/erc.js` enforces its datasheet rule: flagging an
    `output_conflict` error if `VCC` is on > 4 V while `V3` is tied to an
    externally driven 3.3 V rail, and allowing 3.3 V single-supply operation
    with both `VCC` and `V3` on `3V3`.
  - Use rectangular (`rect`) SMD pads matching manufacturer datasheets rather
    than KiCad `roundrect` polygons, which bloated `F_Mask.gts` past MCP's
    64 KiB inline limit (`F_Cu.gtl` drops from 39.5 to 2.9 KiB). The compiler
    (`src/eda/pcb-compiler.js`) supports `np_thru_hole`, oval drills
    (`(drill oval w h)`), `roundrect`, and `paste_ratio`.
  - `Power` netclass `track_width` is `0.3 mm` so adjacent 0.50 mm-pitch
    QFN-28 VDD/VREGIN pads keep `0.20 mm` clearance; `min_copper_edge_clearance`
    is `0.4 mm` so routed boards pass OSH Park (`0.381 mm`) and V-score edge
    rules across all three DFM profiles (`jlcpcb_2l`, `pcbway_2l`, `oshpark_2l`).
  - `USB_C_Receptacle_HRO_TYPE-C-31-M-12` shifts its origin `+1.38 mm` to the
    PCB copper midpoint (`0.63 mm` front overhang) and uses `0.26 mm` annular
    rings on its four plated oval shell slots (`1.7×0.6`, `1.4×0.6`) so every
    DFM profile passes. `USB_A_Molex_48037-2200_Horizontal` puts its origin at
    the rear of the `18.75 mm` plug (`-X` facing, pin 1 VBUS at `+Y` in KiCad
    Y-down).
  - Because `router/src/kicad.rs` reports `drill_mm = max(w, h)` on oval slots
    and emits 8-point keepout octagons for `np_thru_hole` pads, `board2d.js`,
    `board-mesh.js`, and `board3d.js` render oval slot drills as capsules/stadiums
    and `board2d.js` applies `keepoutLabel` only to 4-point keepout zones.
    `board-mesh.js` also resolves `BoardLab:` footprints from `placement.package`
    when `symbols` is empty (imported standalone `.kicad_pcb`) and recovers
    asymmetric/multi-pad origins from KiCad `placements()` before falling back
    to a uniquely numbered land.
- **Step 2 schematic, parts, and ERC (`src/eda/`):**
  - Requirements explicitly separate `confirmed`, `assumed` (defaults), and
    `open` (unanswered) entries. Requirement swaps (such as `USB-C` ↔ `USB-A`)
    propagate across blocks, bound parts/footprints, tagged CC1/CC2 pull-down
    resistors, PCB/DRC/fab staleness, and BOM cost deltas.
    Only the primary USB connector owns this swap. Extra ports bind like
    other symbols. Preserve user pins on CC nets when removing the tagged
    pull-downs. For block updates an omitted list keeps its associations
    and an explicit empty list clears them.
  - Component lookup (`search_parts`, `GET /BoardLab/api/parts`, `bind_part`,
    `estimate_cost`) uses a **read-only** curated LCSC/JLCPCB snapshot with
    stock, Basic/Extended feeder tiers, unit price breaks, and explicit
    distributor-vs-assembly stock & cost exclusions disclaimers. **BoardLab
    never places component or PCB orders.**
  - A catalog card in Parts takes its `Bound (R1, R2)` references from the
    estimate's `bom_lines`, so it always agrees with the BOM row. A card
    that is not bound offers one compatible symbol, so after a swap to USB-A
    C23186 reads `Bind → R3`.
  - The Parts catalog shows every match and counts against the whole catalog
    (`2 of 14 parts`). `searchParts` limits only the returned `parts`, so
    `total_matches` tells an MCP client when its `limit` cut the list. Clear
    resets text and category together and leaves the BOM search alone.
  - Build quantity is a view preference and must preserve both undo and redo.
    Compare BOM plus bare PCB using the estimator's two totals independently.
    For example, the Zigbee USB-C demo at 3× includes the full $2 PCB minimum
    and rounds to $9.52 per board but $28.55 for the batch. Unbound symbols
    are omitted from both totals, so identify them next to the comparison.
  - Deterministic ERC (`src/eda/erc.js`) checks `output_conflict` (e.g. TX↔TX),
    `input_undriven` (e.g. RX↔RX), `missing_power`, `pin_map_mismatch` (symbol
    pins vs bound footprint pads and part-to-symbol compatibility),
    `voltage_domain_mismatch` (over-voltage and supply-to-GND shorts), and
    `unconnected_pin` (cleared via `set_no_connect`), and explicitly lists
    unsupported checks.
    No-connect markers suppress warnings by exact `REF.PIN` string. Validate
    new markers against the current schematic symbol's library pins before
    changing nets or history. Otherwise a later symbol can inherit a silent
    pin. Allow clearing old markers even if the pin no longer exists.
  - Unified undo/redo history (`src/doc/state.js` & `bridge/mcp-headless.js`)
    covers requirement changes, part binds, schematic edits (including atomic
    multi-net `connect_pins` fixes), `compile_to_pcb`, and `apply_proposal`
    so every edit reverses in one step.
  - `compile_to_pcb` (`src/eda/pcb-compiler.js`) refuses compilation while ERC
    errors exist (unless `allow_erc_errors: true`), emits real KiCad 9
    `.kicad_pcb` + `.kicad_pro` including rotated RF antenna keepout zones, and
    feeds directly into `freerouting-rs` (WASM & native).
- **No build step for frontend:** Plain ES modules under `src/`, zero frontend
  bundler. Run `python3 tools/stamp.py` after changing any page file and keep
  all CSS colours as `light-dark(light, dark)` pairs checked by
  `python3 tools/pair_colours.py`.

## Router Invariants (`router/`)

- Pure `std` Rust — **zero external crate dependencies**.
- Keep `cargo clippy --all-targets -- -D warnings` and `cargo test` at 0
  warnings / 100% pass.
- Do not alter the autorouting algorithms from `066f806` without intentional
  benchmarking: `--deterministic` output must remain **byte-identical**
  between native x86_64 and `wasm32-wasip1` (verified by `tools/ci.sh` against
  reference SHA-256 hashes for `ecc83`, `sonde_xilinx`, and `pic_programmer`).
- Internal `Board` coordinates are math Y-up (KiCad Y is negated on load).
  Gerber RS-274X and Excellon `.drl` exports use standard Y-up millimetres;
  the 2D canvas negates Y for KiCad-style top-down visual orientation.
- Extensions added in BoardLab (`inspect.rs`, `drc.rs`, `fab.rs`) are
  opt-in CLI flags (`--inspect`, `--drc-json`, `--drc-only`, `--export-fab`,
  `--only-net`, `--avoid`) and never change default routing output.

## Testing and CI

Run the full local suite before pushing:
```sh
./tools/ci.sh
```
This checks:
1. Rust `cargo test` and `cargo clippy --all-targets -- -D warnings`
2. Native + `wasm32-wasip1` builds and **byte-identical SHA-256** verification
   of WASM vs native `--deterministic` routing on `ecc83`, `sonde_xilinx`,
   `pic_programmer`, and the compiled Zigbee dongle PCB
3. Gerber RS-274X + Excellon `.drl` export validation (parse-back check)
4. Frontend checks (`tools/stamp.py --check`, `tools/pair_colours.py`)
5. Step 1 & Step 2 EDA, ERC, KiCad 9 compiler, bridge, `tab-relay.cjs`, MCP
   relay, and security tests (`bridge/test/*.test.js`)
6. Real headless Chrome E2E verification on desktop (1440×900) and mobile
   (390×844): full Zigbee dongle workflow, WASM routing, server fallback,
   ERC + DRC, Gerber export, and live MCP client → relay → tab round trip with
   Blocks, Schematic, and PCB PNG previews.

Chrome reports caught listener failures logged with `console.error` through
`Runtime.consoleAPICalled`. The E2E probe uses its own tab and CDP connection
so the normal suite can reject every error without filtering expected text.

Chrome took 6.7 seconds from the tap to starting a Fab PNG download under
load. Wait for a trusted click and its asynchronous PNG
result before timing the file download. CAD, Fab and 3D can all announce
the same filename in the toast. Check for a fresh announcement and the
file in each view's own directory.

Showing the Fab drawing preview changes how Chromium hints canvas text at a high
pixel ratio (0.5% of a preview's pixels). Compare PNGs taken before and after
it with a tolerance, not byte for byte. Always set `E2E_SCREENSHOTS`, as
`ci.sh` does. Without the pauses of the screenshots the 3D DFM check can fail.
Do not run several browser suites at once, since they are sensitive to load.

The caption check at 861 px depends on the system font. It passes with
Liberation Sans (homarchy) and fails with only DejaVu Sans, which is wider
(mira-ai). Run the unmodified suite on a machine with the former.
On mira-ai Liberation Sans is installed but is not the default. Point
`FONTCONFIG_FILE` at a file that includes `/etc/fonts/fonts.conf` and prepends
it to `system-ui` and `sans-serif`, and the unmodified suite passes there too.
Since the DFM card came, the 3D centring checks (`mark is off centre`) can still
fail on mira-ai, also on an untouched `main` (2026-12-27). Run the suite on
homarchy when they do.

The suite overwrites the tracked router WASM even on frontend-only changes.
Match the Rust version in the binary's `producers` section to reproduce it
byte for byte (`rustc 1.100.1` for the current binary).
The WASM release link in `tools/build-router.sh` omits function names and
keeps `producers` and `target_features`. This saved about 22 kB with either
gzip or zstd. Raw WASM stacks keep function indices and offsets. For named
frames, build the same source with the same toolchain using plain
`cargo build --release --target wasm32-wasip1` in `router/`. Keep that
debugging copy under `target/` and publish only the scripted build.

## Publishing

**Publicering kräver inget ja från användaren. Agenter publicerar hela vägen.
Frågor går till direktören, aldrig till användaren.** (Owner confirmed public
GitHub Pages + `vibedit.app/BoardLab` relay on 2026-12-22, matching CoreCAD.)

- **Who:** The agent that makes a change takes it all the way: tests,
  independent review (for security or major feature changes), `stamp.py`,
  commit, push straight to `main` on `h0bb3/boardlab`, and live verification
  on `https://boardlab.vibedit.app/` and the mirror afterwards.
- **The page:** `https://boardlab.vibedit.app/` follows `main` within 15
  minutes (vibedit's `~/boardlab` checkout), `https://h0bb3.github.io/boardlab/`
  through GitHub Pages. After pushing, poll `src/version.js` on both
  until the published stamp matches and verify desktop + mobile (390 px).
- **The relay (`bridge/tab-relay.cjs`):** Mounted in `vibedit` at `/BoardLab`
  (`wss://vibedit.app/BoardLab/ws`, `POST https://vibedit.app/BoardLab/mcp/<code>`).
  When `bridge/tab-relay.cjs` changes, bump `VERSION`, push here first, then
  update and deploy the copy in `vibedit` following `vibedit`'s publishing
  routine.
- **Always requires owner approval first:**
  - deleting user data or rewriting git history (`force push`);
  - secrets, credentials, paid services, or component/PCB orders;
  - sending anything in the owner's name;
  - touching other people's repositories.
