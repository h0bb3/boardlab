// SPDX-License-Identifier: GPL-3.0-only
// Canonical BoardLab MCP tool definitions, JSON Schemas, and agent instructions.
// Shared identically by the browser tab (src/api/commands.js) and the headless MCP server (bridge/mcp-headless.js).

import { DFM_PROFILES } from '../doc/dfm.js';
import { MAX_GRID, PANEL_RULES, RAILS, SEPARATIONS } from '../doc/panel.js';
import { PARTS_CATALOG, SYMBOLS } from '../eda/library.js';
import { SOLDER_MASKS, SURFACE_FINISHES } from '../view/fab-drawing.js';

export const DEMO_BOARDS = Object.freeze([
  {
    id: 'zigbee_dongle',
    label: 'Zigbee 3.0 USB Dongle (Step 2: Full AI Workflow)',
    filename: 'zigbee-dongle.kicad_pcb',
    proFilename: 'zigbee-dongle.kicad_pro',
    format: 'project',
    description:
      'End-to-end Step 2 design flow: requirements → block diagram → LCSC/JLCPCB parts → schematic + ERC → compiled 2-layer KiCad PCB → WASM autoroute → DRC → Gerbers.',
  },
  {
    id: 'sonde_xilinx',
    label: 'Sonde Xilinx (KiCad 2L · 42 nets)',
    filename: 'sonde_xilinx.kicad_pcb',
    proFilename: 'sonde_xilinx.kicad_pro',
    format: 'kicad_pcb',
    description:
      '2-layer KiCad demo probe with 42 nets and 66 connections; routes cleanly in ~0.8 s in WASM with 2 vias and 0 DRC errors.',
  },
  {
    id: 'ecc83',
    label: 'ECC83 Tube Preamp (KiCad 2L · 13 nets)',
    filename: 'ecc83.kicad_pcb',
    proFilename: 'ecc83.kicad_pro',
    format: 'kicad_pcb',
    description:
      'Compact 2-layer board with a bottom copper pour carrying GND; routes in ~0.1 s in WASM with 0 vias.',
  },
  {
    id: 'pic_programmer',
    label: 'PIC Programmer (KiCad 2L · 111 nets)',
    filename: 'pic_programmer.kicad_pcb',
    proFilename: 'pic_programmer.kicad_pro',
    format: 'kicad_pcb',
    description:
      'Larger 2-layer through-hole programmer with 111 nets and 125 connections; routes in ~2 s in WASM with 5 vias and demonstrates DRC warnings + full Gerber/drill export.',
  },
  {
    id: 'sonde_xilinx-dsn',
    label: 'Sonde Xilinx (Specctra DSN · routing exchange)',
    filename: 'sonde_xilinx.dsn',
    proFilename: null,
    format: 'dsn',
    description:
      'Specctra DSN input that routes to a .ses session file, illustrating the DSN/SES exchange flow and its rule boundaries.',
  },
  {
    id: 'ecc83-dsn',
    label: 'ECC83 (Specctra DSN · routing exchange)',
    filename: 'ecc83.dsn',
    proFilename: null,
    format: 'dsn',
    description: 'Compact Specctra DSN board routing to a .ses session file in ~0.1 s.',
  },
]);

export const INSTRUCTIONS =
  'BoardLab is a browser-based electronics & PCB design workspace driven by an AI designer over MCP: requirements, block diagrams, read-only LCSC/JLCPCB component selection, schematic capture, ERC, KiCad PCB compilation, WebAssembly freerouting-rs autorouting, DRC, and RS-274X Gerber/Excellon export. ' +
  'Units are millimetres on PCB views and schematic grid units on block/schematic views. ' +
  'Start with project_status and get_board_state to see open requirements (confirmed vs assumed vs open), functional blocks, schematic symbols/nets, ERC issues, loaded PCB revision, and pending routing proposals. ' +
  'For a design of your own, start with load_project({ preset: "blank", name, width_mm, height_mm }), add catalog parts with add_symbol, wire them with connect_pins, set their positions with place_component, and continue with compile_to_pcb. Only parts in the catalog (search_parts with no query lists it) can be placed: say so plainly when a design needs something else, instead of substituting quietly. Some catalog parts have a simplified stand-in footprint (footprint_note in search_parts, footprint_warning in compile_to_pcb and export_files): the checks cannot see that, so pass it on to the user. ' +
  'Use load_project to start a guided project (e.g. "zigbee_dongle"), set_requirement to confirm or change requirements (such as swapping USB-C <-> USB-A, which propagates impacts across blocks, parts, schematic, PCB staleness, and BOM cost), and add_block to edit the block diagram. ' +
  'Use search_parts (read-only LCSC/JLCPCB catalog — never places orders) and bind_part to bind real part numbers, footprints, stock snapshots, and price breaks, and estimate_cost to compute BOM + bare PCB estimates. ' +
  'Edit the schematic with add_symbol, connect_pins, and set_no_connect, then run check_schematic (ERC) to verify zero output conflicts (TX<->TX), undriven inputs (RX<->RX), missing power, voltage mismatches, or symbol-to-footprint pin-map errors. ' +
  'Once ERC passes, call compile_to_pcb to generate a real KiCad 9 .kicad_pcb + .kicad_pro (including RF antenna keepout zones), then route_board, inspect_diff, run_drc, apply_proposal, check_dfm (manufacturer limits), copper_balance (copper area per layer), fab_drawing (dimensioned drawing for the manufacturer), plan_panel (how many copies fit a panel; manufacturers panelize from the single-board files, so there are no panel Gerbers), and export_files (Gerber and drill files, BOM, pick & place). ' +
  'Every PCB position is in millimetres with Y up: the board spans x 0..width and y -height..0, and angles are counterclockwise seen from the top. ' +
  'To save the schematic and continue in another session, use export_files with kind "project" and later pass its text to load_project as content. ' +
  'The user can mark tracks, vias, or an area on the PCB. For "reroute this", "make this shorter", or "move this away from the antenna" use reroute_selection, which replaces only the marked copper and leaves the rest of the board as it is. Never answer such a request with route_board. ' +
  'To route by hand, read positions and rules with get_copper, then use add_track, add_via, move_copper and remove_copper. Edits collect in one pending proposal. Apply it before route_board, which starts from the current revision and replaces the proposal. ' +
  'Every built-in ERC and DRC report explicitly lists unsupported checks — always surface those limits honestly before manufacturing. ' +
  'When the user says "this" or "here", call get_selection first; use preview_board (with view_mode "blocks", "schematic", "pcb", or "active") to inspect any view visually as a PNG. ' +
  'All requirement, part, schematic, compilation, and routing edits are undoable revisions (undo, redo). Never initiate real component or PCB purchases or transmit private boards off-device without explicit user consent.';

export const READS = new Set([
  'project_status',
  'search_parts',
  'check_schematic',
  'estimate_cost',
  'get_board_state',
  'get_selection',
  'inspect_pinout',
  'get_copper',
  'calculate_trace_current',
  'trace_impedance',
  'length_match',
  'inspect_diff',
  'run_drc',
  'check_dfm',
  'copper_balance',
  'fab_drawing',
  'plan_panel',
  'explain_issue',
  'set_view',
  'preview_board',
  'export_files',
]);

export const EXPORT_KINDS = Object.freeze(['project', 'board', 'fab', 'manifest', 'drills', 'bom', 'cpl', 'fab_drawing', 'stl']);
export const EXPORT_KINDS_ERROR =
  'export_files kind must be "project", "board", "fab" (Gerber and drill files), "manifest", "drills", "bom", "cpl" (pick & place), "fab_drawing", or "stl".';
export const BLANK_NEXT =
  'The board is empty. Find parts with search_parts, add each with add_symbol({ part }), wire them with connect_pins, ' +
  'run check_schematic, set positions with place_component, then compile_to_pcb and route_board.';
/** The files of a fab package that export_files({ kind: "fab", files }) asked for: all without a list. */
export function fabFiles(fab, names) {
  if (names === undefined) return fab.files;
  if (!Array.isArray(names) || !names.length || names.some((name) => typeof name !== 'string')) {
    throw new Error('export_files files must be a list of file names from the manifest.');
  }
  return names.map((name) => {
    const file = fab.files.find((f) => f.name === name);
    if (!file) throw new Error(`The fab package has no file "${String(name).slice(0, 80)}". It has: ${fab.files.map((f) => f.name).join(', ')}.`);
    return file;
  });
}
/** What to do about a fab package over the inline limit: the end of both queues' message. */
export const FAB_TOO_LARGE = (bytes, asked, all) =>
  `${asked.length === all.length ? 'the fab package' : 'this part of it'} is ${bytes} bytes across ${asked.length} files). ` +
  `Ask for a few files at a time with files: [...], which returns the same text. The files are ${all.map((f) => `${f.name} (${f.bytes} bytes)`).join(', ')}. ` +
  'download: true instead saves the whole package where the user can open it.';
const SYMBOL_IDS = Object.keys(SYMBOLS);
const PART_CATEGORIES = [...new Set(PARTS_CATALOG.map((p) => p.category))];

const str = (description, more = {}) => ({ type: 'string', description, ...more });
const num = (description, more = {}) => ({ type: 'number', description, ...more });
const int = (description, more = {}) => ({ type: 'integer', description, ...more });
const bool = (description) => ({ type: 'boolean', description });

const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  input: { type: 'object', properties, required, additionalProperties: false },
});

const list = (items, description, more = {}) => ({ type: 'array', items, description, ...more });
const point = (description) => ({ type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description });
const box = (description) => ({
  type: 'array',
  items: { type: 'number' },
  minItems: 4,
  maxItems: 4,
  description: `${description} [min_x, min_y, max_x, max_y] in PCB millimetres (Y up).`,
});

// Shared by the manual routing tools.
const EDITING =
  'The change joins the pending proposal, or starts one, and is committed with apply_proposal. A short circuit, too little clearance or copper outside the board is refused with the reason, and nothing changes.';
const CHOOSING =
  'Name them with tracks and vias as get_copper lists them, or with nets and/or area_mm. Without any of these it takes what the user marked (see get_selection).';
const choice = {
  tracks: list(
    {
      type: 'object',
      properties: { net: str('Net name'), layer: str('Copper layer'), from: point('One end'), to: point('Other end'), mid: point('Middle of a curved track, as get_copper gives it.') },
      required: ['net', 'layer', 'from', 'to'],
    },
    'Exact tracks, as listed by get_copper.'
  ),
  vias: list(
    { type: 'object', properties: { net: str('Net name'), at: point('Centre') }, required: ['net', 'at'] },
    'Exact vias, as listed by get_copper.'
  ),
  nets: list(str('Net name'), 'All copper on these nets. Add area_mm to take only a part.'),
  area_mm: box('All tracks and vias touching this area:'),
};

export const TOOLS = [
  // --- Step 2: Requirements, Block Diagram, LCSC/JLCPCB Catalog, Schematic & ERC ---
  tool(
    'project_status',
    'Summary of the active BoardLab electronics project: confirmed vs assumed vs open requirements, block diagram, schematic symbol/net counts, bound LCSC/JLCPCB parts, ERC summary, stale PCB/DRC/fab flags, and 5-board cost estimate.'
  ),
  tool(
    'load_project',
    'Starts a project: "blank" is an empty board of the size you give, for a design of your own, and "zigbee_dongle" is the guided Zigbee 3.0 USB Dongle demo. Or opens a saved project file given as content. Replaces the current project and its revision history. A saved project has no PCB: call compile_to_pcb after opening it.',
    {
      content: str('Text of a .boardlab.json file from export_files({ kind: "project" }). Leave out the other arguments.'),
      preset: str('"blank" for an empty project with only a board outline, or "zigbee_dongle" (default) for the demo.', { enum: ['blank', 'zigbee_dongle'] }),
      name: str('Only for "blank": the project name, also used for file names.'),
      width_mm: num('Only for "blank": board width, 30 to 200 (default 50).', { minimum: 30, maximum: 200 }),
      height_mm: num('Only for "blank": board height, 18 to 150 (default 40).', { minimum: 18, maximum: 150 }),
      usb_connector: str('Only for "zigbee_dongle": "USB-C" (default) or "USB-A".', {
        enum: ['USB-C', 'USB-A'],
      }),
      inject_uart_conflict: bool(
        'Only for "zigbee_dongle": if true, intentionally wires TX<->TX and RX<->RX so check_schematic (ERC) demonstrates real conflict detection.'
      ),
    }
  ),
  tool(
    'set_requirement',
    'Sets or updates a design requirement (confirmed, assumed, or open) and returns all downstream impacts: affected blocks, swapped/added/removed parts, invalidated PCB/DRC/fab artifacts, ERC status, and BOM cost delta. Two keys change the design itself: "enclosure_size" sets the board outline, and "usb_connector" swaps the connector of a project that has that requirement (the demo). Other keys are notes for the user. Undoable in 1 step.',
    {
      key: str('Requirement key such as "usb_connector", "power_source", "enclosure_size", "debug_header", or "cert_target".'),
      label: str('Optional human-readable label for a new requirement.'),
      value: str('Requirement value, e.g. "USB-A" or "USB-C" for usb_connector. For enclosure_size give "W × H mm", e.g. "30 × 40 mm" (width 30 to 200, height 18 to 150): the reply\'s board_mm is the outline that results.'),
      status: str('Requirement certainty state: "confirmed", "assumed", or "open".', {
        enum: ['confirmed', 'assumed', 'open'],
      }),
      note: str('Optional explanation or rationale.'),
    },
    ['key']
  ),
  tool(
    'add_block',
    'Adds or updates a functional block in the editable block diagram, linking it to requirement keys, component refs, and outgoing power/signal links. Undoable in 1 step.',
    {
      id: str('Optional stable block id (e.g. "blk_usb"); generated from name if omitted.'),
      name: str('Display title of the functional block.'),
      role: str('Short description of what this block does.'),
      requirements: {
        type: 'array',
        items: { type: 'string' },
        description: 'Requirement keys satisfied by this block.',
      },
      refs: {
        type: 'array',
        items: { type: 'string' },
        description: 'Component references owned by this block (e.g. ["J1", "R1", "R2"]).',
      },
      links: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            to: { type: 'string' },
            label: { type: 'string' },
          },
          required: ['to', 'label'],
          additionalProperties: false,
        },
        description: 'Outgoing connections to other block ids.',
      },
      x: num('Optional grid X position.'),
      y: num('Optional grid Y position.'),
      w: num('Optional block width in grid units (min 8).', { minimum: 8 }),
      h: num('Optional block height in grid units (min 6).', { minimum: 6 }),
    },
    ['name']
  ),
  tool(
    'search_parts',
    'Read-only search of the curated LCSC / JLCPCB component catalog (MPN, LCSC code, Basic/Extended feeder type, distributor stock snapshot, unit price breaks, datasheet link) with each part\'s pins and what placing it needs: courtyard_mm, lands_mm (each land from the part\'s origin at 0°, in PCB millimetres with Y up), placement_hint and keepout_mm. A footprint_note marks a simplified stand-in footprint: such a part cannot be ordered and assembled as drawn, so tell the user. The catalog is small and fixed, and only its parts can be placed with add_symbol: call it with no arguments to see all of it (catalog_size parts). Never places orders.',
    {
      query: str('Free-text search; every word must match (e.g. "USB-C", "ESP32", "button", "C165948", "3.3V LDO", "Basic"). Leave out to list the whole catalog.'),
      category: str('Optional category filter.', {
        enum: [...PART_CATEGORIES],
      }),
      jlc_type: str('Optional JLCPCB SMT tier filter: "Basic" or "Extended".', {
        enum: ['Basic', 'Extended'],
      }),
      in_stock_only: bool('Filter to in-stock parts only (default true).'),
      quantity: int('Order quantity for unit price-break evaluation (default 5).', { minimum: 1, maximum: 10000 }),
      limit: int('Maximum matches to return (default 20; total_matches says when more matched).', { minimum: 1, maximum: 50 }),
    }
  ),
  tool(
    'bind_part',
    'Binds a catalog part (by id, LCSC code, or MPN) or explicit footprint to a schematic component reference (e.g. "U3" -> "C2909978"). Updates BOM cost, runs ERC, and marks PCB/DRC/fab stale. Undoable in 1 step.',
    {
      ref: str('Schematic component reference such as "J1", "U1", "U2", or "U3".'),
      part: str('Catalog part id, LCSC code (e.g. "C2909978"), or MPN.'),
      footprint_id: str('Optional footprint id from BoardLab\'s own library, to override the part\'s footprint. An unknown id is refused with the list of footprints. Normally left out.'),
    },
    ['ref']
  ),
  tool(
    'add_symbol',
    'Adds a component to the schematic. Give "part" (a catalog part from search_parts), which sets its symbol, footprint and value, or "symbol_id" for a symbol to bind later with bind_part. The reply lists its pins as REF.PIN with names and types, ready for connect_pins. Its position on the PCB is set with place_component. Undoable in 1 step (there is no remove: use undo).',
    {
      ref: str('Optional reference designator such as "R4" (auto-assigned if omitted).'),
      symbol_id: str(`Symbol id, one of: ${SYMBOL_IDS.join(', ')}. Not needed with "part".`),
      part: str('Catalog part id, LCSC code or MPN, e.g. "C2934560". Preferred: a symbol without a part has no footprint and cannot be compiled.'),
      value: str('Optional display value (e.g. "10k").'),
      block_id: str('Optional block id to attach this component to.'),
      x: num('Optional schematic grid X position.'),
      y: num('Optional schematic grid Y position.'),
    }
  ),
  tool(
    'connect_pins',
    'Wires schematic pins ("REF.PIN" format) onto one or more named nets, runs ERC, and marks PCB/DRC/fab stale. Pass either (net + pins) or an atomic "wires" array so multi-net fixes undo in 1 step.',
    {
      net: str('Net name such as "UART_HOST_TX" (when connecting a single net).'),
      pins: {
        type: 'array',
        items: { type: 'string' },
        description: 'Pin references in REF.PIN format, e.g. ["U1.5", "U3.4"].',
      },
      replace: bool('If true, replaces existing pins on the target net instead of appending.'),
      wires: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            net: { type: 'string' },
            pins: { type: 'array', items: { type: 'string' } },
            replace: { type: 'boolean' },
          },
          required: ['net', 'pins'],
          additionalProperties: false,
        },
        description: 'Atomic list of net updates committed as one undoable revision.',
      },
    }
  ),
  tool(
    'set_no_connect',
    'Marks or unmarks a schematic pin ("REF.PIN") as intentionally no-connect, clearing ERC unconnected_pin warnings. Undoable in 1 step.',
    {
      pin: str('Existing schematic symbol and pin number in REF.PIN format, e.g. "U1.8".'),
      no_connect: bool('True to disconnect the pin and mark it unused (default), false to clear a marker even if the pin is gone.'),
    },
    ['pin']
  ),
  tool(
    'place_component',
    'Sets where components go on the PCB, before compile_to_pcb. Positions are the component origin, the middle of its courtyard, in PCB millimetres with Y up: the board spans x 0..width and y -height..0, so the top left corner is [0, 0] and every y is negative. Courtyards need 0.1 mm between them. A position where the courtyard would leave the board (0.8 mm margin), overlap another placed part or stand in an antenna keepout is refused with the range or distance that works. Parts never placed are arranged by BoardLab at each compile, around the placed ones. The reply lists every component with its position, courtyard size as turned, and orientation hints (connector openings, antennas). The PCB must be compiled again afterwards, which discards routing: place first, route last. Undoable in 1 step.',
    {
      ref: str('Component reference, e.g. "U1". Leave out with auto: true to hand every part back to automatic placement.'),
      at: point('[x, y] of the component origin in PCB millimetres, Y up, e.g. [15, -11.1].'),
      rotation_deg: num('Angle in degrees, counterclockwise seen from the top. Default: the angle it has, else 0.'),
      auto: bool('True to let BoardLab place this part (or, without ref, all parts) at the next compile.'),
      placements: list(
        {
          type: 'object',
          properties: {
            ref: str('Component reference.'),
            at: point('[x, y] in PCB millimetres, Y up.'),
            rotation_deg: num('Degrees counterclockwise.'),
            auto: bool('True for automatic placement.'),
          },
          required: ['ref'],
          additionalProperties: false,
        },
        'Several parts in one step, checked together, so two parts can swap places. Use instead of ref and at.'
      ),
    }
  ),
  tool(
    'check_schematic',
    'Runs deterministic Electrical Rules Check (ERC) on the active schematic: detects output conflicts (TX<->TX), undriven inputs (RX<->RX), missing power, voltage-domain mismatches, symbol-vs-footprint pin-map mismatches, and unconnected pins, plus explicit unsupported_rules.'
  ),
  tool(
    'compile_to_pcb',
    'Compiles the verified schematic and bound footprints (including RF antenna keepouts) into a real KiCad 9 .kicad_pcb + .kicad_pro, inspects it in freerouting-rs, runs initial DRC, and opens the PCB view. An antenna keepout follows its module wherever it is placed. The reply\'s placements say where each part ended up (PCB millimetres, Y up) and which were placed automatically: move parts with place_component and compile again. Compiling starts from unrouted copper, so earlier routing is gone. Blocks compilation if ERC has errors unless allow_erc_errors: true. Undoable in 1 step.',
    {
      allow_erc_errors: bool('Allow compiling even when ERC reports errors (default false).'),
    }
  ),
  tool(
    'estimate_cost',
    'Read-only BOM (LCSC/JLCPCB price breaks, Basic vs Extended feeder counts) and bare 2-layer PCB area cost estimate for a given build quantity. Explicitly excludes shipping, taxes, and assembly labor.',
    {
      quantity: int('Number of boards to estimate (1..1000, default 5).', { minimum: 1, maximum: 1000 }),
    }
  ),

  // --- Step 1: PCB Inspection, Autorouting, DRC, Visual Preview & Fabrication Export ---
  tool(
    'get_board_state',
    'Summary of the open PCB project: name, input format (.kicad_pcb or .dsn), revision number, undo/redo depth, dimensions (mm), layers, design rules, net/pad/trace/via/open counts, pending routing proposal status, latest DRC counts, active view mode, selection, and available demos.'
  ),
  tool(
    'inspect_pinout',
    'Read components with at least three numbered pins, their functions, electrical types, exact nets (NC if disconnected), categories and shared nets. Locations are schematic grid points. Pads use the active PCB or preview in mm (Y up), omitted before compilation or when stale. Logical design pins can differ from manufacturer package numbers.',
    { ref: str('Optional exact component reference, e.g. J2. Shared nets include all peers, even those on parts with fewer than three pins.') }
  ),
  tool(
    'get_selection',
    'What the user selected in the 2D or 3D viewer (block, schematic symbol/net/ERC issue, or PCB component/pad/net/trace/via/marked copper/DRC issue) with coordinates and active view mode. A trace, via, or marking (kind "copper") lists the exact tracks and vias that reroute_selection replaces, at most 40 of each, with track_count and via_count. Call this when the user refers to "this", "here", or "that".'
  ),
  tool(
    'load_board',
    'Loads a KiCad .kicad_pcb (with optional .kicad_pro and .kicad_dru), a Specctra .dsn file, or a bundled demo board. Parses geometry and runs an initial DRC check. Resets history to revision 1.',
    {
      demo: str('Bundled open-source demo board id to load.', {
        enum: DEMO_BOARDS.filter((d) => d.format !== 'project').map((d) => d.id),
      }),
      filename: str('Filename ending in .kicad_pcb or .dsn when providing board content directly.'),
      content: str('UTF-8 text of the .kicad_pcb or .dsn file (or base64 if encoding is "base64").'),
      pro_content: str('Optional UTF-8 text (or base64) of the matching .kicad_pro design rules file.'),
      dru_content: str('Optional UTF-8 text (or base64) of the matching .kicad_dru custom rules file.'),
      encoding: str('Content encoding: "utf8" (default) or "base64".', { enum: ['utf8', 'base64'] }),
    }
  ),
  tool(
    'route_board',
    'Autoroutes the open PCB with freerouting-rs. If get_board_state reports pcb_stale, recompile with compile_to_pcb first. Creates a reviewable routing proposal by default (apply: false) so the user can inspect the diff, DRC, and 2D preview before applying.',
    {
      engine: str('Routing engine: "wasm" (local in-browser WebAssembly, offline), "server" (multi-threaded native server fallback), or "auto" (WASM in browser, native in headless server).', {
        enum: ['auto', 'wasm', 'server'],
      }),
      max_passes: int('Maximum autorouter passes (1..100, default 40).', { minimum: 1, maximum: 100 }),
      seed: int('Net-ordering RNG seed (default 0).', { minimum: 0, maximum: 1000000 }),
      deterministic: bool('Force single-threaded bit-reproducible routing (always true in WASM; optional on server).'),
      max_time_secs: num('Optional time budget in seconds for server multi-threaded routing (1..60, default 20).', {
        minimum: 1,
        maximum: 60,
      }),
      apply: bool('If true, apply the routed result immediately as a new revision instead of keeping it as a pending proposal (default false).'),
      server_consent: bool('Explicit consent hint for server routing; in live browser-tab mode the user must check the consent box in the Route tab UI (MCP arguments cannot override local UI consent).'),
    }
  ),
  tool(
    'reroute_selection',
    'Rips up only the marked tracks and vias and routes them again around everything else, which stays exactly in place. By default it takes what the user marked on the PCB (see get_selection). Pass nets and/or area_mm to choose copper yourself. Marking on a pending proposal changes that proposal further. Creates a proposal like route_board, with DRC. Fails without changing anything if the router finds nothing better.',
    {
      goal: str('"reroute" (default) for another path, or "shorter" to accept only a shorter one.', { enum: ['reroute', 'shorter'] }),
      avoid: {
        type: 'array',
        items: { type: 'string' },
        description: 'What the new copper must stay away from: component references such as "U3", or "keepouts" for the keepout areas, e.g. an RF antenna.',
      },
      avoid_area_mm: {
        type: 'array',
        items: { type: 'number' },
        minItems: 4,
        maxItems: 4,
        description: 'An area to stay away from: [min_x, min_y, max_x, max_y] in PCB millimetres (Y up).',
      },
      margin_mm: num('Distance to keep from avoid and avoid_area_mm (default 1). Reduced if there is no room, and the result says so.', { minimum: 0 }),
      nets: {
        type: 'array',
        items: { type: 'string' },
        description: 'Reroute the copper of these nets instead of the marking.',
      },
      area_mm: {
        type: 'array',
        items: { type: 'number' },
        minItems: 4,
        maxItems: 4,
        description: 'Reroute tracks and vias touching this area instead of the marking: [min_x, min_y, max_x, max_y] in PCB millimetres (Y up). Combine with nets to narrow it.',
      },
    }
  ),
  tool(
    'get_copper',
    'Reads what you need to route by hand: pads, tracks, vias, keepouts and missing connections, with the track width, clearance and via size each net should have. Pass nets to follow them, or area_mm to see everything that is in the way there: one of the two is required. A curved track also has mid, the middle of its arc. Positions are PCB millimetres with X to the right and Y up, so Y has the opposite sign of KiCad. Shows the pending proposal if there is one, otherwise the current board.',
    {
      nets: list(str('Net name'), 'Net names, e.g. ["GND"].'),
      area_mm: box('Only what touches this area:'),
      limit: int('Maximum number of each kind (default 100). counts gives the totals.', { minimum: 1, maximum: 500 }),
    }
  ),
  tool(
    'calculate_trace_current',
    'Estimate IPC-2221 maximum current, minimum width, DC resistance, voltage drop and power loss at ambient plus the allowed rise. PASS/WARN compares the target with the estimated current limit only. Give a net on the active PCB (including a preview) or both width_mm and length_mm. A net uses all routed traces in series at minimum width, inner rating if any are inner. Excludes vias and pours.',
    {
      current_a: num('Target DC current in amperes.', { exclusiveMinimum: 0 }),
      net: str('Exact PCB net name. Omit width_mm, length_mm and layer when using a net.'),
      width_mm: num('Manual conductor width in mm.', { exclusiveMinimum: 0 }),
      length_mm: num('Manual conductor length in mm.', { exclusiveMinimum: 0 }),
      layer: str('Manual copper layer (default outer).', { enum: ['outer', 'inner'] }),
      copper_oz: num('Choose 0.5, 1 or 2 oz/ft² of copper (default 1, about 35 µm).', { enum: [0.5, 1, 2] }),
      delta_t_c: num('Allowed temperature rise in °C (default 10).', { exclusiveMinimum: 0 }),
      ambient_c: num('Ambient temperature in °C (default 25).'),
      voltage_v: num('Optional supply voltage in V for percentage drop.', { exclusiveMinimum: 0 }),
    },
    ['current_a']
  ),
  tool(
    'trace_impedance',
    'Estimate outer microstrip impedance, delay, signed deviation and width for a target. Supply width_mm, an exact net (minimum routed outer width on the active PCB), or omit both for the tapped segment or highlighted net. Differential mode gives twice the odd-mode impedance of equal traces. Stackup and gap are assumptions. No PCB edits.',
    {
      net: str('Exact PCB net name. Omit width_mm.'),
      width_mm: num('Manual width of one trace in mm.', { exclusiveMinimum: 0 }),
      mode: str('Single-ended (default) or differential pair.', { enum: ['single', 'differential'] }),
      target_ohm: num('Target impedance in ohms (default 50 single, 90 differential).', { exclusiveMinimum: 0 }),
      spacing_mm: num('Differential only. Edge-to-edge gap in mm, fixed during width solve (default 0.2).', { exclusiveMinimum: 0 }),
      stackup: str('Nominal FR-4 (default 1.6 mm, εr 4.5), 7628 (0.21 mm, 4.6), 3313 (0.10 mm, 4.05) or custom.', { enum: ['fr4', '7628', '3313', 'custom'] }),
      height_mm: num('Custom dielectric height to reference plane in mm. Supply with er instead of a preset.', { exclusiveMinimum: 0 }),
      er: num('Custom relative permittivity. Supply with height_mm.', { minimum: 1, maximum: 18 }),
      copper_oz: num('Copper weight in oz/ft². Choose 0.5, 1 (default) or 2.', { enum: [0.5, 1, 2] }),
    }
  ),
  tool(
    'length_match',
    'Compares routed copper length and estimated skew between nets that should arrive together, on the active PCB (including a preview). Without nets it finds differential pairs (_P/_N, +/-, DP/DM) and buses (D0..D7, SPI_*, UART_*) by name. delta_mm and delta_ps are against the longest net of the group. PASS means every net is within the tolerance. Lengths include branches. Delay is an FR-4 estimate. Nets with open connections or a pour give status unknown. No PCB edits.',
    {
      nets: list(str('Exact PCB net name'), 'Compare exactly these nets instead of the groups found by name. At least two.', { minItems: 2, maxItems: 200 }),
      tolerance_mm: num('Largest allowed length difference to the longest net in mm (default 2).', { exclusiveMinimum: 0 }),
      include_vias: bool('Add the board thickness for each via (default true).'),
    }
  ),
  tool(
    'add_track',
    `Draws a track through your points on one copper layer. It starts and ends exactly where you say, so begin and end on a pad, via or track of the same net (see get_copper). To change layer, end at a point, call add_via there, and continue from it on the other layer. ${EDITING}`,
    {
      net: str('Net name, exactly as get_copper gives it.'),
      layer: str('Copper layer, e.g. "F.Cu" (front) or "B.Cu" (back).'),
      points: list(point('Position'), 'Two or more [x, y] positions in PCB millimetres (Y up). Straight lines join them.', { minItems: 2, maxItems: 200 }),
      width_mm: num('Track width. Default: the rule for this net.', { minimum: 0.05, maximum: 20 }),
    },
    ['net', 'layer', 'points']
  ),
  tool(
    'add_via',
    `Adds a plated through via, which joins all copper layers at one point. ${EDITING}`,
    {
      net: str('Net name, exactly as get_copper gives it.'),
      at: point('Centre in PCB millimetres (Y up).'),
      diameter_mm: num('Outer diameter. Default: the rule for this net.', { minimum: 0.2, maximum: 10 }),
      drill_mm: num('Hole diameter. Default: the rule for this net.', { minimum: 0.1, maximum: 9.9 }),
    },
    ['net', 'at']
  ),
  tool(
    'move_copper',
    `Moves tracks and vias. Tracks connected to them stretch to follow, and a short track is added where a pad, via or curved track stays behind. ${CHOOSING} ${EDITING}`,
    {
      by: point('Distance to move in millimetres: [dx, dy], where positive dy is up.'),
      ...choice,
    },
    ['by']
  ),
  tool(
    'remove_copper',
    `Removes tracks and vias. The connections they carried become open. ${CHOOSING} ${EDITING}`,
    choice
  ),
  tool(
    'inspect_diff',
    'Compares a pending routing proposal with its base PCB, or the current and previous PCB revisions. Reports added, removed and modified nets, open connections, pins, vias, trace counts and lengths. A recompile can change open connections without routing.',
    {
      limit: int('Maximum number of changed nets to list (default 40, max 200).', { minimum: 1, maximum: 200 }),
    }
  ),
  tool(
    'apply_proposal',
    'Commits the pending routing proposal as a single undoable board revision. Requires base_revision to match the current revision so stale proposals are rejected.',
    {
      base_revision: int('Current board revision number that the proposal was built from (from get_board_state or route_board).', {
        minimum: 1,
      }),
      sha256: str('The sha256 of the proposal you reviewed. If given, a proposal that has been replaced since then is refused.'),
    },
    ['base_revision']
  ),
  tool(
    'discard_proposal',
    'Discards the pending routing proposal without changing the board.',
    { sha256: str('The sha256 of the proposal to discard. If given, a newer proposal is kept.') }
  ),
  tool(
    'run_drc',
    'Runs built-in Design Rule Check (clearances, board-edge margins, drill/keepout rules, unconnected nets, dangling track ends, annular rings) on the current board or pending proposal. Returns structured issues and explicitly lists unsupported checks.',
    {
      target: str('Which state to check: "active" (pending proposal if present, else current board), "current", or "proposal".', {
        enum: ['active', 'current', 'proposal'],
      }),
    }
  ),
  tool(
    'check_dfm',
    'DFM preflight before ordering: measures the narrowest track, copper spacing, drill, annular ring and copper-to-edge distance on the PCB, plus board size, layers and unrouted nets, and compares each with the published standard 2-layer limits of a manufacturer. Every rule returns pass, warn, fail or unknown with measured and limit values, the number of places, nets, and location_mm (PCB mm, Y up). Figures marked approximate are ambiguous at the source, as note says. Limits are typical: tell the user to confirm them with the manufacturer. Nothing is ordered or changed. If pcb_stale is true, recompile first.',
    {
      profile: str('Manufacturer profile (default "jlcpcb_2l").', { enum: DFM_PROFILES.map((p) => p.id) }),
      target: str('Which state to check: "active" (default, the pending proposal if present, else the current board), "current", or "proposal".', {
        enum: ['active', 'current', 'proposal'],
      }),
    }
  ),
  tool(
    'copper_balance',
    'Copper area of every copper layer on the PCB, in mm² and as a percentage of the board area, split into pads, vias, tracks, drawings and zones with overlaps counted once, plus trace length, pad, via and zone counts, and a coarse coverage_map (top row first, seen from above, 0 to 1, null outside the board). difference_pp compares the two outer layers in percentage points: status is "balanced" up to 15, "moderate" up to 20 and "high" above that, when the board may bow or twist during soldering and a copper pour or thieving on the sparser layer is worth considering. "unknown" means that the outline or some copper could not be read, or that text on copper or a loose piece of a pour without a current fill could change the result: the summary says which. partial is true when copper is missing from the figures. A pour marked "estimated" has no up-to-date fill in the file. Always pass on warnings. Nothing is changed. If pcb_stale is true, recompile first.',
    {
      target: str('Which state to measure: "active" (default, the pending proposal if present, else the current board), "current", or "proposal".', {
        enum: ['active', 'current', 'proposal'],
      }),
    }
  ),
  tool(
    'fab_drawing',
    'Dimensioned fabrication drawing of the PCB for a manufacturer: outer size and datum in mm, drill table with letter symbols (same holes as the Drills table), layer stackup, solder mask, surface finish, notes and warnings, plus the drawing as a standalone SVG. thickness_mm, solder_mask, surface_finish and stackup say whether they come from the board file, were chosen in this call, or are BoardLab defaults (marked * on the drawing): confirm defaults with the user. Always pass on warnings, such as an outline that is not closed. The SVG is left out above 64 KiB. Nothing is changed. If the PCB is stale, recompile first.',
    {
      target: str('Which board state to draw: "current" (default, approved revision) or "proposal".', { enum: ['current', 'proposal'] }),
      solder_mask: str('Solder mask colour. Leave out to use the board file, or Green if it has none.', { enum: [...SOLDER_MASKS] }),
      surface_finish: str('Surface finish. Leave out to use the board file, or ENIG if it has none.', { enum: [...SURFACE_FINISHES] }),
      include_svg: bool('Include the SVG text (default true). Use false for the figures only.'),
    }
  ),
  tool(
    'plan_panel',
    'Plans a production panel with several copies of the approved PCB: panel size in mm, number of boards, utilisation, V-score lines or mouse-bite tabs, optional rails with tooling holes and fiducials, warnings, and a dimensioned SVG. Give cols and rows, or fit_mm for the most boards in a square of that size. With none of them it fits 100 × 100 mm, the usual price step at JLCPCB and PCBWay. This is all there is to panelizing here, and all a manufacturer needs: BoardLab writes no panel Gerbers, since manufacturers build the panel from the single-board files, and how_to_order in the reply says what to ask for. The board, its Gerber files and the revision history are unchanged, and nothing is ordered. Always pass on warnings, such as an outline that V-score cannot follow or a connector that runs into the next board. The SVG is left out above 64 KiB. If the PCB is stale, recompile first.',
    {
      cols: int('Boards side by side. Not together with fit_mm.', { minimum: 1, maximum: MAX_GRID }),
      rows: int('Boards on top of each other. Not together with fit_mm.', { minimum: 1, maximum: MAX_GRID }),
      fit_mm: num('Side of the square panel to fill with as many boards as possible, rails included, e.g. 100.', { minimum: 10, maximum: 1200 }),
      rotate: bool('Turn every board 90° counterclockwise. Default false. Left out with fit_mm, the rotation with the most boards is used.'),
      separation: str('"v-score" (default, no gap, straight cuts across the whole panel) or "mouse-bites" (2 mm gap, tabs with holes).', { enum: [...SEPARATIONS] }),
      rail_mm: num(`Rail width: 0 for no rails (default), or ${PANEL_RULES.rail_min} to ${PANEL_RULES.rail_max}. 5 is usual for assembly and needed for tooling holes and fiducials.`, { minimum: 0, maximum: PANEL_RULES.rail_max }),
      rails: str('Where the rails go when rail_mm is above 0: "sides" (default, left and right) or "frame" (all round).', { enum: [...RAILS] }),
      include_svg: bool('Include the SVG text (default true). Use false for the figures only.'),
    }
  ),
  tool(
    'explain_issue',
    'Explains an ERC issue (e.g. "erc-1"), a DRC issue (e.g. "drc-1"), a net, or overall ERC/DRC status in plain English with rule name, location, and recommended next action. Optionally focuses the active 2D viewer on the issue.',
    {
      issue_id: str('Issue id such as "erc-1" or "drc-1", or "this" for the selected issue. Omit to explain the highest-priority ERC/DRC issue.'),
      net: str('Optional net name to inspect and explain.'),
      focus: bool('If true (default), pans/highlights the 2D viewer onto the explained issue or net.'),
    }
  ),
  tool(
    'set_view',
    'Controls the 2D workspace viewport: switch between "blocks", "schematic", and "pcb" modes, toggle copper layers/overlays, highlight a net, component, or issue, or fit/zoom the view.',
    {
      mode: str('Workspace canvas view mode: "blocks", "schematic", or "pcb".', {
        enum: ['blocks', 'schematic', 'pcb'],
      }),
      front: bool('Show top copper (F.Cu).'),
      back: bool('Show bottom copper (B.Cu).'),
      pads: bool('Show component pads and drill holes.'),
      zones: bool('Show copper pour zone outlines.'),
      ratsnest: bool('Show unconnected airwires.'),
      issues: bool('Show ERC/DRC issue callout rings.'),
      keepouts: bool('Show keepout / obstacle regions.'),
      highlight_net: str('Net name to highlight ("" clears highlight).'),
      highlight_component: str('Component reference such as "U1" to highlight ("" clears).'),
      focus_issue: str('ERC or DRC issue id such as "erc-1" or "drc-1" to zoom and focus on.'),
      fit: bool('Reset camera to fit the entire diagram or board.'),
    }
  ),
  tool(
    'preview_board',
    'Renders a 2D PNG image of the Block Diagram, Schematic (with ERC rings), or PCB (current or pending proposal), returned as an MCP image block alongside metadata.',
    {
      view_mode: str('Which view to render: "active" (current UI mode), "blocks", "schematic", or "pcb".', {
        enum: ['active', 'blocks', 'schematic', 'pcb'],
      }),
      target: str('For PCB previews: "active" (pending proposal if present, else current), "current", or "proposal".', {
        enum: ['active', 'current', 'proposal'],
      }),
      focus_issue: str('Optional ERC or DRC issue id to ring and focus in the preview.'),
      highlight_net: str('Optional net name to highlight in the preview.'),
      width: int('Image width in pixels (320..1600, default 960).', { minimum: 320, maximum: 1600 }),
      height: int('Image height in pixels (240..1200, default 640).', { minimum: 240, maximum: 1200 }),
    }
  ),
  tool(
    'export_files',
    'Exports the editable schematic project (.boardlab.json, reopened with load_project), a board snapshot (.kicad_pcb or .ses), a fabrication package (RS-274X Gerbers for copper, solder mask, silkscreen and solder paste on each side with artwork, and board outline with cutouts + Excellon .drl files for plated holes, unplated holes and each blind or buried via span + manifest), a drill table summary and CSV ("drills", grouping vias, PTH pads, NPTH mounting holes, and slots), a dimensioned fabrication drawing ("fab_drawing", SVG), or a 3D model of the assembled board for enclosures and CAD (.stl). Reports open_connections for an exported board or fabrication target. Warn the user if nonzero. Copper zones may need refilling in KiCad. If pcb_stale is true, recompile before requesting fab, manifest, drills, fab_drawing, or stl. The file is in the reply as text (svg for a drawing), and a fab package as files, each with name and text. A footprint_warning names parts with simplified stand-in footprints: tell the user not to order from such files. Inline text stops at 64 KiB. Pass download: true for larger exports.',
    {
      kind: str('What to export: "project" (requirements, blocks, parts and schematic of the current revision, without the PCB), "board" (routed .kicad_pcb or .ses), "fab" (the fabrication package for one board: every RS-274X Gerber layer and the Excellon drill files as text in files, with the manifest; over 64 KiB, ask for a few files at a time with files), "manifest" (fab file list and notes, including any omitted artwork), "bom" (bill of materials as CSV for quantity boards: references, MPN, LCSC code, quantity, unit price and line total; parts without a catalog match get a row without a price and are named in unbound_refs), "cpl" (pick & place CSV of the approved PCB: designator, value, package, position in mm, rotation and side), "drills" (drill table summary with hole coordinates in mm plus RFC 4180 Drill CSV with tool, diameter_mm, slot_mm, type, plated, count; table tool IDs T1..Tn group by size, type, and plating and may differ from Excellon .drl tool numbers; per-hole coordinates are omitted when needed to stay within 64 KiB), "fab_drawing" (the SVG of the fab_drawing tool), or "stl" (closed solids in millimetres, resting on Z = 0 and centred on the board in X and Y; component bodies are estimates). An STL is binary with download: true and ASCII text inline, and reports size_mm, board_mm, triangles and skipped_openings (cutouts, holes or blind vias that could not be included). Parts marked DNP are left out.', {
        enum: [...EXPORT_KINDS],
      }),
      quantity: int('Only for "bom": number of boards (1..1000, default 5).', { minimum: 1, maximum: 1000 }),
      files: list(str('File name'), 'Only for "fab": the files to return, by their names in the manifest, when the whole package is over the 64 KiB inline limit. Default: all of them.'),
      target: str('Which board state to export: "current" (default, approved revision) or "proposal".', {
        enum: ['current', 'proposal'],
      }),
      solder_mask: str('Only for "fab_drawing": solder mask colour. Leave out to use the board file.', { enum: [...SOLDER_MASKS] }),
      surface_finish: str('Only for "fab_drawing": surface finish. Leave out to use the board file.', { enum: [...SURFACE_FINISHES] }),
      include_components: bool('Only for kind "stl": true (default) for the board with its components, false for the bare board.'),
      download: bool('If true, triggers a local browser download or stores a private downloadable fileId with SHA-256 on the relay (required over 64 KiB).'),
    },
    ['kind']
  ),
  tool('undo', 'Steps back one revision in the unified undo history (covers requirements, parts, schematic edits, PCB compilation, and routing).'),
  tool('redo', 'Steps forward one revision in the unified redo history.'),
];
