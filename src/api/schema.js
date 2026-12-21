// SPDX-License-Identifier: GPL-3.0-only
// Canonical Kortlabbet MCP tool definitions, JSON Schemas, and agent instructions.
// Shared identically by the browser tab (src/api/commands.js) and the headless MCP server (bridge/mcp-headless.js).

export const DEMO_BOARDS = Object.freeze([
  {
    id: 'sonde_xilinx',
    label: 'Sonde Xilinx (KiCad 2L · 42 nets)',
    filename: 'sonde_xilinx.kicad_pcb',
    proFilename: 'sonde_xilinx.kicad_pro',
    format: 'kicad_pcb',
    description: '2-layer KiCad demo probe with 42 nets and 66 connections; routes cleanly in ~0.8 s in WASM with 2 vias and 0 DRC errors.',
  },
  {
    id: 'ecc83',
    label: 'ECC83 Tube Preamp (KiCad 2L · 13 nets)',
    filename: 'ecc83.kicad_pcb',
    proFilename: 'ecc83.kicad_pro',
    format: 'kicad_pcb',
    description: 'Compact 2-layer board with a bottom copper pour carrying GND; routes in ~0.1 s in WASM with 0 vias.',
  },
  {
    id: 'pic_programmer',
    label: 'PIC Programmer (KiCad 2L · 111 nets)',
    filename: 'pic_programmer.kicad_pcb',
    proFilename: 'pic_programmer.kicad_pro',
    format: 'kicad_pcb',
    description: 'Larger 2-layer through-hole programmer with 111 nets and 125 connections; routes in ~2 s in WASM with 5 vias and demonstrates DRC warnings + full Gerber/drill export.',
  },
  {
    id: 'sonde_xilinx-dsn',
    label: 'Sonde Xilinx (Specctra DSN · routing exchange)',
    filename: 'sonde_xilinx.dsn',
    proFilename: null,
    format: 'dsn',
    description: 'Specctra DSN input that routes to a .ses session file, illustrating the DSN/SES exchange flow and its rule boundaries.',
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
  'Kortlabbet is a browser-based PCB design, autorouting, DRC, and fabrication workspace driven by an AI designer over MCP. ' +
  'Units are millimetres. Start with get_board_state to see the loaded board, revision, open connections, pending routing proposal, and DRC summary. ' +
  'Load an existing KiCad .kicad_pcb (with optional .kicad_pro/.kicad_dru), a Specctra .dsn, or a bundled demo board ("sonde_xilinx", "ecc83", "pic_programmer", "sonde_xilinx-dsn", "ecc83-dsn") using load_board. ' +
  'Call route_board to run the freerouting-rs engine (local browser WebAssembly by default, or multi-threaded native server fallback when explicitly consented or in headless mode). ' +
  'By default route_board creates a reviewable proposal without overwriting the board; inspect it with inspect_diff, run_drc, explain_issue, and preview_board, then commit it with apply_proposal (passing base_revision) or discard it with discard_proposal. ' +
  'When the user says "this" or "here", call get_selection first to see what component, pad, net, trace, via, or DRC issue they clicked in the 2D viewer. ' +
  'Use preview_board to inspect the 2D layout visually (returned as a PNG image) and set_view to toggle copper layers or focus on an issue or net. ' +
  'Every built-in DRC report explicitly lists unsupported checks (such as silkscreen clearance and full KiCad polygon pour refilling) — always surface those limits honestly before manufacturing. ' +
  'Use export_files to produce routed .kicad_pcb, .ses, or RS-274X Gerber + Excellon drill files; exports over 64 KiB require download: true. ' +
  'All changes are undoable revisions (undo, redo). Never initiate real PCB purchases or transmit private boards off-device without explicit user consent.';

export const READS = new Set([
  'get_board_state',
  'get_selection',
  'inspect_diff',
  'run_drc',
  'explain_issue',
  'set_view',
  'preview_board',
  'export_files',
]);

const str = (description, more = {}) => ({ type: 'string', description, ...more });
const num = (description, more = {}) => ({ type: 'number', description, ...more });
const int = (description, more = {}) => ({ type: 'integer', description, ...more });
const bool = (description) => ({ type: 'boolean', description });

const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  input: { type: 'object', properties, required, additionalProperties: false },
});

export const TOOLS = [
  tool(
    'get_board_state',
    'Summary of the open PCB project: name, input format (.kicad_pcb or .dsn), revision number, undo/redo depth, dimensions (mm), layers, design rules, net/pad/trace/via/open counts, pending routing proposal status, latest DRC counts, current selection, and available demo boards. Start here.'
  ),
  tool(
    'get_selection',
    'What the user selected in the 2D board viewer (component, pad, net, trace, via, or DRC issue) with coordinates in mm and active view layers. Call this when the user refers to "this", "here", or "that".'
  ),
  tool(
    'load_board',
    'Loads a KiCad .kicad_pcb (with optional .kicad_pro and .kicad_dru), a Specctra .dsn file, or a bundled demo board. Parses geometry and runs an initial DRC check. Resets history to revision 1.',
    {
      demo: str('Bundled open-source demo board id to load.', {
        enum: DEMO_BOARDS.map((d) => d.id),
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
    'Autoroutes the open board with freerouting-rs. Creates a reviewable routing proposal by default (apply: false) so the user can inspect the diff, DRC, and 2D preview before applying.',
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
      server_consent: bool('Explicit confirmation that the user approves sending board files to the server router when engine is "server".'),
    }
  ),
  tool(
    'inspect_diff',
    'Compares the pending routing proposal (or the latest revision against its previous revision) net by net: open connections, vias, trace count, and copper length deltas.',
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
    },
    ['base_revision']
  ),
  tool(
    'discard_proposal',
    'Discards the pending routing proposal without changing the board.'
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
    'explain_issue',
    'Explains a DRC issue, net, or overall board/routing result in plain English with rule name, measured vs limit values, coordinates, and recommended next action. Optionally focuses the 2D viewer on the issue.',
    {
      issue_id: str('DRC issue id such as "drc-1", or "this" for the selected issue. Omit to explain the highest-priority issue or overall DRC summary.'),
      net: str('Optional net name to inspect and explain (pin count, open status, vias, length, and any related DRC issues).'),
      focus: bool('If true (default), pans/highlights the 2D preview onto the explained issue or net.'),
    }
  ),
  tool(
    'set_view',
    'Controls the 2D board viewport: toggle visibility of layers/overlays, highlight a net, component, or DRC issue, or fit/zoom the board.',
    {
      front: bool('Show top copper (F.Cu).'),
      back: bool('Show bottom copper (B.Cu).'),
      pads: bool('Show component pads and drill holes.'),
      zones: bool('Show copper pour zone outlines.'),
      ratsnest: bool('Show unconnected airwires.'),
      issues: bool('Show DRC issue callout rings.'),
      keepouts: bool('Show keepout / obstacle regions.'),
      highlight_net: str('Net name to highlight ("" clears highlight).'),
      highlight_component: str('Component reference such as "U1" to highlight ("" clears).'),
      focus_issue: str('DRC issue id such as "drc-1" to zoom and focus on.'),
      fit: bool('Reset camera to fit the entire board.'),
    }
  ),
  tool(
    'preview_board',
    'Renders a 2D PNG image of the current board (or pending routing proposal) with active layers, highlights, and DRC callouts, returned as an MCP image block alongside metadata.',
    {
      target: str('Which geometry to render: "active" (pending proposal if present, else current), "current", or "proposal".', {
        enum: ['active', 'current', 'proposal'],
      }),
      focus_issue: str('Optional DRC issue id to ring and focus in the preview.'),
      highlight_net: str('Optional net name to highlight in the preview.'),
      width: int('Image width in pixels (320..1600, default 960).', { minimum: 320, maximum: 1600 }),
      height: int('Image height in pixels (240..1200, default 640).', { minimum: 240, maximum: 1200 }),
    }
  ),
  tool(
    'export_files',
    'Exports the routed board (.kicad_pcb or .ses) or a fabrication package (RS-274X Gerbers for copper, solder mask, board outline + Excellon .drl drill file + manifest). Inline text stops at 64 KiB; pass download: true for larger exports.',
    {
      kind: str('What to export: "board" (routed .kicad_pcb or .ses), "fab" (RS-274X Gerbers + Excellon drill + manifest), or "manifest" (fab summary only).', {
        enum: ['board', 'fab', 'manifest'],
      }),
      target: str('Which board state to export: "current" (default, approved revision) or "proposal".', {
        enum: ['current', 'proposal'],
      }),
      download: bool('If true, triggers a local browser download or stores a private downloadable fileId with SHA-256 on the relay (required over 64 KiB).'),
    },
    ['kind']
  ),
  tool('undo', 'Steps back one board revision in the undo history.'),
  tool('redo', 'Steps forward one board revision in the redo history.'),
];
