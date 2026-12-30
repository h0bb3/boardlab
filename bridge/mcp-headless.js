// SPDX-License-Identifier: GPL-3.0-only
// Headless BoardLab MCP session: executes the canonical Step 1 + Step 2 BoardLab tool set
// (requirements, blocks, LCSC/JLCPCB catalog, schematic + ERC, KiCad PCB compilation,
// native freerouting-rs autorouting, DRC, PNG previews, and Gerber/Excellon fab export).

import crypto from 'node:crypto';
import path from 'node:path';
import { BLANK_NEXT, DEMO_BOARDS, EXPORT_KINDS, EXPORT_KINDS_ERROR, FAB_TOO_LARGE, INSTRUCTIONS, TOOLS, fabFiles } from '../src/api/schema.js';
import {
  computeBoardDiff,
  displayPcbText,
  explainBoardSummary,
  explainDrcIssue,
  explainDrcSummary,
  explainRoutingDiff,
  fmtVias,
  inspectDiff,
} from '../src/doc/explain.js';
import { describeCopper, editCopper, editReply, requireKnownArgs } from '../src/doc/edit.js';
import { traceCurrentForBoard } from '../src/doc/trace-calc.js';
import { inspectPinout } from '../src/doc/pinout.js';
import { traceImpedanceForBoard } from '../src/doc/impedance.js';
import { lengthMatchForBoard } from '../src/doc/length-match.js';
import { markedCopper, requireSeenProposal, rerouteCopper } from '../src/doc/reroute.js';
import { openedLabel, openProjectFile, projectFile } from '../src/doc/project-file.js';
import { dfmForBoard } from '../src/doc/dfm.js';
import { copperBalanceForBoard } from '../src/doc/copper-balance.js';
import { buildDrillsResponse, exportDrills } from '../src/doc/drills.js';
import { panelForBoard } from '../src/doc/panel.js';
import { exportStl } from '../src/doc/stl.js';
import { exportFabDrawing, fabDrawingForBoard } from '../src/view/fab-drawing.js';
import { appendRevision, requirementLabel, routingLabel } from '../src/doc/revisions.js';
import { explainErcIssue, explainErcSummary, runErc } from '../src/eda/erc.js';
import { bomCsv } from '../src/eda/bom.js';
import { cplCsv } from '../src/doc/cpl.js';
import { fileSlug } from '../src/doc/project-file.js';
import { estimateProjectCost, footprintFacts, footprintWarning, getFootprint, searchParts } from '../src/eda/library.js';
import { compileProjectToKicad } from '../src/eda/pcb-compiler.js';
import {
  addBlock,
  addSymbol,
  bindPart,
  connectPins,
  createBlankProject,
  createZigbeeProject,
  placeComponents,
  requireCurrentPcb,
  setNoConnect,
  setRequirement,
  summarizeProjectStatus,
  symbolPins,
} from '../src/eda/project.js';
import {
  exportFabNative,
  inspectNative,
  loadDemoFiles,
  routeNative,
  sanitizeError,
} from './native-router.js';
import { renderBlocksPng, renderBoardPng, renderSchematicPng } from './preview-png.js';

const INLINE_LIMIT_BYTES = 65_536;
const MAX_DOWNLOAD_FILES = 64;
const NAMES_NETS = new Set(['get_copper', 'calculate_trace_current', 'trace_impedance', 'length_match', 'add_track', 'add_via', 'move_copper', 'remove_copper', 'reroute_selection']);
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;

export function safeDownloadFilename(name) {
  const clean = path.basename(String(name || '')).replace(/[^A-Za-z0-9._-]/g, '_');
  return clean && !clean.startsWith('.') ? clean.slice(0, 120) : 'export.bin';
}

function decodeInput(text, encoding = 'utf8') {
  if (encoding === 'base64') return Buffer.from(String(text), 'base64');
  return Buffer.from(String(text), 'utf8');
}

export function createHeadlessSession({ routerBin = null, fileStore = null } = {}) {
  const downloads = fileStore || createDownloadStore();
  let queue = Promise.resolve();

  /** @type {Array<{ revision: number, label: string, project: object | null, board: object | null }>} */
  let history = [];
  let cursor = -1;
  let proposal = null;
  let viewMode = 'pcb';
  let view = {
    front: true,
    back: true,
    pads: true,
    zones: true,
    ratsnest: true,
    issues: true,
    keepouts: true,
    highlight_net: '',
    highlight_component: '',
    focus_issue: '',
  };

  // Host paths can only come from the router process, so its errors are cleaned here.
  const clean = run => async opts => {
    try {
      return await run({ ...opts, routerBin });
    } catch (err) {
      throw new Error(sanitizeError(err?.message || err));
    }
  };
  const partial = { inspect: clean(inspectNative), route: clean(opts => routeNative({ ...opts, deterministic: true })) };

  const currentRev = () => (cursor >= 0 ? history[cursor] : null);
  const currentProject = () => currentRev()?.project || null;
  const current = () => {
    const rev = currentRev();
    if (!rev || !rev.board) return null;
    return { revision: rev.revision, label: rev.label, ...rev.board };
  };
  const activeState = (target = 'active') => {
    if (target === 'proposal') {
      if (!proposal) throw new Error('There is no pending routing proposal.');
      return proposal;
    }
    if (target === 'active' && proposal) return proposal;
    const cur = current();
    if (!cur) throw new Error('No board is loaded. Call compile_to_pcb or load_board first.');
    return cur;
  };

  // Stand-in footprints of the open project, for replies that hand over files to order from.
  const orderWarning = (project) => {
    const warning = footprintWarning(project?.schematic?.symbols);
    return warning ? { footprint_warning: warning } : {};
  };

  function requireProject() {
    const proj = currentProject();
    if (!proj) throw new Error('No schematic project is open. Call load_project({ preset: "blank" }) for a new design, or load_project({ preset: "zigbee_dongle" }) for the demo.');
    return proj;
  }

  function commitRev({ nextMode = null, ...changes }) {
    history = appendRevision(history, cursor, changes);
    cursor = history.length - 1;
    proposal = null;
    view.focus_issue = '';
    if (nextMode) viewMode = nextMode;
    return currentRev();
  }

  function summaryOf(entry) {
    return {
      design_name: entry.inspect.design_name,
      filename: entry.filename,
      format: entry.format,
      bounds_mm: entry.inspect.bounds_mm,
      layers: entry.inspect.layers,
      rules_mm: entry.inspect.rules_mm,
      stats: entry.inspect.stats,
      drc: {
        passed: entry.drc.passed,
        error_count: entry.drc.error_count,
        warning_count: entry.drc.warning_count,
        unconnected_count: entry.drc.unconnected_count,
      },
    };
  }

  function statePayload() {
    const rev = currentRev();
    const cur = current();
    const proj = currentProject();
    if (!cur) {
      return {
        loaded: false,
        view_mode: viewMode,
        revision: rev?.revision ?? 0,
        label: rev?.label ?? '',
        undo_depth: Math.max(0, cursor),
        redo_depth: Math.max(0, history.length - 1 - cursor),
        project_active: !!proj,
        project_name: proj?.meta?.name ?? null,
        pending_proposal: null,
        selection: null,
        view,
        summary: proj
          ? `Project "${proj.meta.name}" is open in ${viewMode} view (not compiled to PCB yet).`
          : explainBoardSummary(null),
        available_demos: DEMO_BOARDS.map((d) => ({ id: d.id, label: d.label, format: d.format })),
      };
    }
    return {
      loaded: true,
      view_mode: viewMode,
      revision: rev.revision,
      label: rev.label,
      undo_depth: cursor,
      redo_depth: history.length - 1 - cursor,
      project_active: !!proj,
      project_name: proj?.meta?.name ?? null,
      board: summaryOf(cur),
      pcb_stale: !!proj?.stale?.pcb,
      pending_proposal: proposal
        ? {
            base_revision: proposal.baseRevision,
            engine: proposal.engine,
            ms: Math.round(proposal.ms),
            sha256: proposal.sha256,
            diff: proposal.diff,
            drc: {
              passed: proposal.drc.passed,
              error_count: proposal.drc.error_count,
              warning_count: proposal.drc.warning_count,
              unconnected_count: proposal.drc.unconnected_count,
            },
          }
        : null,
      selection: null,
      view,
      summary: explainBoardSummary(cur.inspect),
      available_demos: DEMO_BOARDS.map((d) => ({ id: d.id, label: d.label, format: d.format })),
    };
  }

  async function executeTool(name, args = {}) {
    try {
      const a = args && typeof args === 'object' ? args : {};

      // --- Step 2 tools ---
      if (name === 'project_status') {
        const proj = currentProject();
        return okJson({
          revision: currentRev()?.revision ?? 0,
          view_mode: viewMode,
          pcb_compiled: !!current(),
          ...summarizeProjectStatus(proj),
        });
      }
      if (name === 'load_project') {
        const saved = a.content === undefined ? null : openProjectFile(a.content);
        const preset = a.preset || 'zigbee_dongle';
        const blank = !saved && preset === 'blank';
        if (!saved && !blank && preset !== 'zigbee_dongle') {
          return errText(`Unknown project preset "${preset}". Supported: "blank" (an empty board for a new design) and "zigbee_dongle" (the demo).`);
        }
        const proj = saved ?? (blank ? createBlankProject(a) : createZigbeeProject({
          usbConnector: a.usb_connector || 'USB-C',
          injectUartConflict: a.inject_uart_conflict === true,
        }));
        history = [
          {
            revision: 1,
            label: saved ? openedLabel(proj) : blank ? `Started ${proj.meta.name}`
              : `Started ${proj.meta.name} (${proj.requirements.usb_connector.value})`,
            project: proj,
            board: null,
          },
        ];
        cursor = 0;
        proposal = null;
        viewMode = saved || blank ? 'schematic' : 'blocks';
        view.highlight_net = '';
        view.highlight_component = '';
        view.focus_issue = '';
        return okJson({
          loaded: true,
          revision: 1,
          view_mode: viewMode,
          status: summarizeProjectStatus(proj),
          ...(blank ? { next: BLANK_NEXT } : {}),
        });
      }
      if (name === 'set_requirement') {
        const proj = requireProject();
        const { project: next, impact } = setRequirement(proj, a);
        const rev = commitRev({
          label: requirementLabel(impact.requirement),
          project: next,
        });
        return okJson({ revision: rev.revision, impact, status: summarizeProjectStatus(next) });
      }
      if (name === 'add_block') {
        const proj = requireProject();
        const { project: next, block, updated } = addBlock(proj, a);
        const rev = commitRev({
          label: `${updated ? 'Updated' : 'Added'} block ${block.name}`,
          project: next,
        });
        return okJson({ revision: rev.revision, updated, block, block_count: next.blocks.length });
      }
      if (name === 'search_parts') {
        return okJson(searchParts(a));
      }
      if (name === 'bind_part') {
        const proj = requireProject();
        const { project: next, impact } = bindPart(proj, a);
        const rev = commitRev({
          label: `Bound ${a.ref} → ${a.part || a.footprint_id}`,
          project: next,
        });
        return okJson({ revision: rev.revision, impact, erc: next.erc, status: summarizeProjectStatus(next) });
      }
      if (name === 'add_symbol') {
        const proj = requireProject();
        const { project: next, symbol } = addSymbol(proj, a);
        const rev = commitRev({ label: `Added symbol ${symbol.ref} (${symbol.value})`, project: next });
        return okJson({
          revision: rev.revision,
          symbol,
          pins: symbolPins(symbol.ref, symbol.symbol_id),
          ...footprintFacts(getFootprint(symbol.footprint_id)),
          erc: {
            passed: next.erc.passed,
            error_count: next.erc.error_count,
            warning_count: next.erc.warning_count,
          },
        });
      }
      if (name === 'place_component') {
        requireKnownArgs(name, a);
        const placed = placeComponents(requireProject(), a);
        const rev = commitRev({
          label: placed.all ? 'Automatic placement' : `Placed ${placed.refs.join(', ')}`,
          project: placed.project,
        });
        return okJson({
          revision: rev.revision,
          board: placed.board,
          placements: placed.placements,
          pcb_stale: true,
          next: 'Call compile_to_pcb to build the PCB with these positions. Routing is discarded by a new compile, so place before you route.',
        });
      }
      if (name === 'connect_pins') {
        const proj = requireProject();
        let working = proj;
        const updatedNets = [];
        if (Array.isArray(a.wires) && a.wires.length > 0) {
          for (const w of a.wires) {
            const out = connectPins(working, w);
            working = out.project;
            updatedNets.push(out.net);
          }
        } else {
          const out = connectPins(working, a);
          working = out.project;
          updatedNets.push(out.net);
        }
        const label =
          updatedNets.length === 1
            ? `Wired net ${updatedNets[0].name}`
            : `Wired ${updatedNets.length} nets (${updatedNets.map((n) => n.name).join(', ')})`;
        const rev = commitRev({ label, project: working });
        return okJson({
          revision: rev.revision,
          nets: updatedNets,
          erc: working.erc,
          erc_summary: explainErcSummary(working.erc),
        });
      }
      if (name === 'set_no_connect') {
        const proj = requireProject();
        const { project: next, pin, no_connect } = setNoConnect(proj, a);
        const rev = commitRev({ label: `${no_connect ? 'Marked' : 'Cleared'} no-connect on ${pin}`, project: next });
        return okJson({ revision: rev.revision, pin, no_connect, erc: next.erc, erc_summary: explainErcSummary(next.erc) });
      }
      if (name === 'check_schematic') {
        const proj = requireProject();
        const erc = runErc(proj);
        proj.erc = erc;
        proj.stale.erc = false;
        return okJson({ revision: currentRev().revision, ...erc, summary: explainErcSummary(erc) });
      }
      if (name === 'estimate_cost') {
        const proj = requireProject();
        return okJson(estimateProjectCost(proj, a.quantity ?? 5));
      }
      if (name === 'compile_to_pcb') {
        const proj = requireProject();
        const compiled = compileProjectToKicad(proj, { allowErcErrors: a.allow_erc_errors === true });
        const boardBytes = Buffer.from(compiled.kicadPcbText, 'utf8');
        const proBytes = Buffer.from(compiled.kicadProText, 'utf8');
        const { inspect, drc, ms } = await inspectNative({
          filename: compiled.filename,
          boardBytes,
          proBytes,
          druBytes: null,
          routerBin,
        });
        const nextProj = {
          ...proj,
          stale: { erc: false, pcb: false, drc: false, fab: true },
        };
        const rev = commitRev({
          label: `Compiled PCB (${compiled.summary.footprints} footprints, ${compiled.summary.nets} nets)`,
          project: nextProj,
          board: {
            filename: compiled.filename,
            format: inspect.format,
            boardBytes,
            proBytes,
            druBytes: null,
            routedOutputName: null,
            routedOutputBytes: null,
            inspect,
            drc,
          },
          nextMode: 'pcb',
        });
        return okJson({
          compiled: true,
          revision: rev.revision,
          filename: compiled.filename,
          pro_filename: compiled.proFilename,
          ms: Math.round(ms),
          compile_summary: compiled.summary,
          placements: compiled.placements,
          ...(compiled.footprintWarning && { footprint_warning: compiled.footprintWarning }),
          board: summaryOf(current()),
          summary: explainBoardSummary(inspect),
          drc_summary: explainDrcSummary(drc),
        });
      }

      // --- Step 1 tools ---
      if (name === 'get_board_state') {
        return okJson(statePayload());
      }
      if (name === 'inspect_pinout') {
        requireKnownArgs(name, a);
        return okJson(inspectPinout(currentRev(), proposal, a));
      }
      if (name === 'get_selection') {
        return okJson({
          mode: 'headless',
          view_mode: viewMode,
          selection: null,
          note: 'No live browser tab is attached; headless sessions have no interactive pointer selection.',
          view,
        });
      }
      if (name === 'load_board') {
        let loaded;
        if (a.demo) {
          loaded = loadDemoFiles(a.demo);
        } else if (a.filename && a.content) {
          loaded = {
            filename: a.filename,
            boardBytes: decodeInput(a.content, a.encoding),
            proBytes: a.pro_content ? decodeInput(a.pro_content, a.encoding) : null,
            druBytes: a.dru_content ? decodeInput(a.dru_content, a.encoding) : null,
          };
        } else {
          return errText('Provide either "demo" or both "filename" and "content".');
        }
        const { inspect, drc, ms } = await inspectNative({ ...loaded, routerBin });
        const rev = {
          revision: 1,
          label: `Loaded ${loaded.filename}`,
          project: null,
          board: {
            filename: loaded.filename,
            format: inspect.format,
            boardBytes: loaded.boardBytes,
            proBytes: loaded.proBytes,
            druBytes: loaded.druBytes,
            routedOutputName: null,
            routedOutputBytes: null,
            inspect,
            drc,
          },
        };
        history = [rev];
        cursor = 0;
        proposal = null;
        viewMode = 'pcb';
        view.highlight_net = '';
        view.highlight_component = '';
        view.focus_issue = '';
        return okJson({
          loaded: true,
          revision: 1,
          ms: Math.round(ms),
          board: summaryOf(current()),
          summary: explainBoardSummary(inspect),
          drc_summary: explainDrcSummary(drc),
        });
      }
      if (name === 'route_board') {
        const cur = current();
        if (!cur) return errText('No board is loaded. Call compile_to_pcb or load_board first.');
        requireCurrentPcb(currentProject());
        const requestedWasm = a.engine === 'wasm';
        const res = await routeNative({
          filename: cur.filename,
          boardBytes: cur.boardBytes,
          proBytes: cur.proBytes,
          druBytes: cur.druBytes,
          maxPasses: a.max_passes ?? 40,
          seed: a.seed ?? 0,
          deterministic: requestedWasm ? true : (a.deterministic ?? true),
          maxTimeSecs: a.max_time_secs ?? 20,
          routerBin,
        });
        const engineNote = requestedWasm
          ? 'Headless MCP runs native freerouting-rs in deterministic mode (byte-identical to browser WASM).'
          : undefined;
        const diff = computeBoardDiff(cur.inspect, res.inspect);
        const nextBoardBytes = cur.format === 'kicad_pcb' ? res.routedBytes : cur.boardBytes;
        const candidate = {
          baseRevision: cur.revision,
          filename: cur.filename,
          format: cur.format,
          boardBytes: nextBoardBytes,
          proBytes: cur.proBytes,
          druBytes: cur.druBytes,
          routedOutputName: res.outputName,
          routedOutputBytes: res.routedBytes,
          inspect: res.inspect,
          drc: res.drc,
          sha256: res.sha256,
          ms: res.ms,
          engine: 'server',
          diff,
        };
        viewMode = 'pcb';
        if (a.apply === true) {
          const prevProj = currentProject();
          const nextProj = prevProj
            ? { ...prevProj, stale: { ...(prevProj.stale || {}), pcb: false, drc: false, fab: false } }
            : null;
          const nextRev = commitRev({
            label: routingLabel(res.inspect.stats),
            project: nextProj,
            board: {
              filename: cur.filename,
              format: cur.format,
              boardBytes: candidate.boardBytes,
              proBytes: candidate.proBytes,
              druBytes: candidate.druBytes,
              routedOutputName: candidate.routedOutputName,
              routedOutputBytes: candidate.routedOutputBytes,
              inspect: candidate.inspect,
              drc: candidate.drc,
            },
            nextMode: 'pcb',
          });
          return okJson({
            applied: true,
            revision: nextRev.revision,
            engine: 'server',
            ...(engineNote ? { engine_note: engineNote } : {}),
            ms: Math.round(res.ms),
            sha256: res.sha256,
            output_file: res.outputName,
            diff: { ...diff, changed_nets: diff.changed_nets.slice(0, 30) },
            drc: {
              passed: res.drc.passed,
              error_count: res.drc.error_count,
              warning_count: res.drc.warning_count,
              unconnected_count: res.drc.unconnected_count,
            },
            explanation: explainRoutingDiff(diff, { engine: 'server', ms: res.ms, applied: true }),
          });
        }
        proposal = candidate;
        view.focus_issue = '';
        return okJson({
          applied: false,
          proposal_ready: true,
          base_revision: cur.revision,
          engine: 'server',
          ...(engineNote ? { engine_note: engineNote } : {}),
          ms: Math.round(res.ms),
          sha256: res.sha256,
          output_file: res.outputName,
          diff: { ...diff, changed_nets: diff.changed_nets.slice(0, 30) },
          drc: {
            passed: res.drc.passed,
            error_count: res.drc.error_count,
            warning_count: res.drc.warning_count,
            unconnected_count: res.drc.unconnected_count,
          },
          explanation: explainRoutingDiff(diff, { engine: 'server', ms: res.ms }),
          next_step: `Inspect with inspect_diff, run_drc, or preview_board, then commit with apply_proposal({ base_revision: ${cur.revision} }).`,
        });
      }
      if (name === 'calculate_trace_current') {
        requireKnownArgs(name, a);
        return okJson(traceCurrentForBoard(a, current(), proposal, currentProject()?.stale?.pcb));
      }
      if (name === 'trace_impedance') {
        requireKnownArgs(name, a);
        return okJson(traceImpedanceForBoard(a, current(), proposal, currentProject()?.stale?.pcb, { viewMode, view }));
      }
      if (name === 'length_match') {
        requireKnownArgs(name, a);
        return okJson(lengthMatchForBoard(a, current(), proposal, currentProject()?.stale?.pcb));
      }
      if (name === 'get_copper') {
        const entry = activeState();
        return okJson({
          target: entry === proposal ? 'proposal' : 'current',
          revision: currentRev().revision,
          ...describeCopper(entry, a),
        });
      }
      if (['add_track', 'add_via', 'move_copper', 'remove_copper'].includes(name)) {
        const cur = current();
        if (!cur) return errText('No board is loaded. Call compile_to_pcb or load_board first.');
        requireCurrentPcb(currentProject());
        const out = await editCopper(name, { board: proposal ?? cur, approved: cur, args: a, inspect: partial.inspect });
        proposal = out.proposal;
        viewMode = 'pcb';
        view.focus_issue = '';
        return okJson(editReply(cur, out));
      }
      if (name === 'reroute_selection') {
        const cur = current();
        if (!cur) return errText('No board is loaded. Call compile_to_pcb or load_board first.');
        requireCurrentPcb(currentProject());
        requireKnownArgs(name, a);
        const board = proposal ?? cur;
        const out = await rerouteCopper({
          board,
          approved: cur,
          marked: markedCopper(board.inspect, a),
          args: a,
          router: partial,
        });
        proposal = out.proposal;
        viewMode = 'pcb';
        view.focus_issue = '';
        return okJson({
          applied: false,
          proposal_ready: true,
          base_revision: cur.revision,
          rerouted: out.rerouted,
          ms: Math.round(proposal.ms),
          sha256: proposal.sha256,
          diff: { ...proposal.diff, changed_nets: proposal.diff.changed_nets.slice(0, 30) },
          drc: {
            passed: proposal.drc.passed,
            error_count: proposal.drc.error_count,
            warning_count: proposal.drc.warning_count,
            unconnected_count: proposal.drc.unconnected_count,
          },
          explanation: out.explanation,
          next_step: `Inspect with inspect_diff, run_drc, or preview_board, then commit with apply_proposal({ base_revision: ${cur.revision}, sha256: "${proposal.sha256}" }).`,
        });
      }
      if (name === 'inspect_diff') {
        return okJson(inspectDiff(history[cursor - 1], currentRev(), proposal, a.limit));
      }

      if (name === 'apply_proposal') {
        const cur = current();
        if (!cur) return errText('No board is loaded.');
        if (!proposal) return errText('No pending routing proposal to apply.');
        requireSeenProposal(proposal, a.sha256);
        if (a.base_revision !== cur.revision || proposal.baseRevision !== cur.revision) {
          return errText(
            `Revision mismatch: expected base_revision ${cur.revision} (got ${a.base_revision}). Re-inspect before applying.`
          );
        }
        const prevProj = currentProject();
        const nextProj = prevProj
          ? { ...prevProj, stale: { ...(prevProj.stale || {}), pcb: false, drc: false, fab: false } }
          : null;
        const p = proposal;
        const nextRev = commitRev({
          label: p.label || routingLabel(p.inspect.stats),
          project: nextProj,
          board: {
            filename: p.filename,
            format: p.format,
            boardBytes: p.boardBytes,
            proBytes: p.proBytes,
            druBytes: p.druBytes,
            routedOutputName: p.routedOutputName,
            routedOutputBytes: p.routedOutputBytes,
            inspect: p.inspect,
            drc: p.drc,
          },
          nextMode: 'pcb',
        });
        return okJson({
          applied: true,
          revision: nextRev.revision,
          board: summaryOf(current()),
          drc_summary: explainDrcSummary(p.drc),
        });
      }
      if (name === 'discard_proposal') {
        if (!proposal) return okJson({ discarded: false, message: 'No pending proposal.' });
        requireSeenProposal(proposal, a.sha256);
        proposal = null;
        view.focus_issue = '';
        return okJson({ discarded: true, revision: currentRev()?.revision ?? 0 });
      }
      if (name === 'run_drc') {
        const entry = activeState(a.target || 'active');
        return okJson({
          target: entry === proposal ? 'proposal' : 'current',
          revision: currentRev()?.revision ?? 0,
          pcb_stale: !!currentProject()?.stale?.pcb,
          ...entry.drc,
          summary: explainDrcSummary(entry.drc),
        });
      }
      if (name === 'check_dfm') {
        requireKnownArgs(name, a);
        return okJson(dfmForBoard(a, current(), proposal, currentProject()?.stale?.pcb));
      }
      if (name === 'copper_balance') {
        requireKnownArgs(name, a);
        return okJson(copperBalanceForBoard(a, current(), proposal, currentProject()?.stale?.pcb));
      }
      if (name === 'fab_drawing') {
        requireKnownArgs(name, a);
        const project = currentProject();
        requireCurrentPcb(project);
        return okJson(fabDrawingForBoard(a, current(), proposal, {
          revision: currentRev()?.revision, title: project?.meta.name,
        }, INLINE_LIMIT_BYTES));
      }
      if (name === 'plan_panel') {
        requireKnownArgs(name, a);
        const project = currentProject();
        requireCurrentPcb(project);
        return okJson(panelForBoard(a, current(), project?.schematic.symbols, {
          revision: currentRev()?.revision, title: project?.meta.name,
        }, INLINE_LIMIT_BYTES));
      }
      if (name === 'explain_issue') {
        const proj = currentProject();
        const curBoard = current() || proposal;
        const wantErc =
          (typeof a.issue_id === 'string' && a.issue_id.startsWith('erc-')) ||
          (Boolean(a.net) && (!curBoard || viewMode !== 'pcb') && Boolean(proj)) ||
          (!a.issue_id && !a.net && viewMode !== 'pcb' && proj?.erc?.issues?.length > 0) ||
          (!curBoard && proj);

        if (wantErc && proj) {
          const erc = proj.erc || runErc(proj);
          if (a.net) {
            const netObj = (proj.schematic?.nets || []).find((n) => n.name === a.net);
            if (!netObj) return errText(`Schematic net "${a.net}" was not found in ${proj.meta.name}.`);
            const relIssues = (erc.issues || []).filter((i) => i.net === a.net);
            if (a.focus !== false) {
              viewMode = 'schematic';
              view.highlight_net = a.net;
              view.focus_issue = relIssues[0]?.id || '';
            }
            return okJson({
              kind: 'schematic_net',
              net: netObj,
              issues: relIssues.map(explainErcIssue),
              explanation:
                `Schematic net ${netObj.name} connects ${netObj.pins.length} pin(s): ${netObj.pins.join(', ')}. ` +
                `${relIssues.length} ERC item(s) reference this net.`,
            });
          }
          const issues = erc.issues || [];
          let issue = null;
          if (a.issue_id && a.issue_id !== 'this') {
            issue = issues.find((i) => i.id === a.issue_id) || null;
            if (!issue) return errText(`ERC issue "${a.issue_id}" not found.`);
          } else {
            issue = issues.find((i) => i.severity === 'error') || issues[0] || null;
          }
          if (!issue) {
            return okJson({
              issue: null,
              explanation: explainErcSummary(erc),
              unsupported_rules: erc.unsupported_rules,
            });
          }
          if (a.focus !== false) {
            viewMode = 'schematic';
            view.focus_issue = issue.id;
            view.highlight_net = issue.net || '';
          }
          return okJson(explainErcIssue(issue));
        }

        const entry = activeState('active');
        if (a.net) {
          const netObj = (entry.inspect.nets || []).find((n) => n.name === a.net);
          if (!netObj) return errText(`Net "${a.net}" was not found on ${entry.inspect.design_name}.`);
          const relIssues = (entry.drc.issues || []).filter((i) => (i.nets || []).includes(a.net));
          if (a.focus !== false) {
            viewMode = 'pcb';
            view.highlight_net = a.net;
            view.focus_issue = relIssues[0]?.id || '';
          }
          return okJson({
            net: netObj,
            issues: relIssues.map(explainDrcIssue),
            explanation:
              `Net ${displayPcbText(netObj.name)} has ${netObj.pin_count} pins, ${netObj.trace_count} trace segments (${netObj.length_mm} mm), ` +
              `${fmtVias(netObj.via_count)}, and ${netObj.open_connections} open connection(s)` +
              `${netObj.has_pour ? ' (with a copper pour zone)' : ''}. ` +
              `${relIssues.length} DRC item(s) reference this net.`,
          });
        }
        const issues = entry.drc.issues || [];
        let issue = null;
        if (a.issue_id && a.issue_id !== 'this') {
          issue = issues.find((i) => i.id === a.issue_id) || null;
          if (!issue) return errText(`DRC issue "${a.issue_id}" not found.`);
        } else {
          issue = issues.find((i) => i.severity === 'error') || issues[0] || null;
        }
        if (!issue) {
          return okJson({
            issue: null,
            explanation: explainDrcSummary(entry.drc),
            unsupported_rules: entry.drc.unsupported_rules,
          });
        }
        if (a.focus !== false) {
          viewMode = 'pcb';
          view.focus_issue = issue.id;
          view.highlight_net = issue.nets?.[0] || '';
        }
        return okJson(explainDrcIssue(issue));
      }
      if (name === 'set_view') {
        if (a.mode && ['blocks', 'schematic', 'pcb'].includes(a.mode)) viewMode = a.mode;
        for (const k of ['front', 'back', 'pads', 'zones', 'ratsnest', 'issues', 'keepouts']) {
          if (typeof a[k] === 'boolean') view[k] = a[k];
        }
        if (typeof a.highlight_net === 'string') view.highlight_net = a.highlight_net;
        if (typeof a.highlight_component === 'string') view.highlight_component = a.highlight_component;
        if (typeof a.focus_issue === 'string') view.focus_issue = a.focus_issue;
        if (a.fit === true) view.focus_issue = '';
        return okJson({ view_mode: viewMode, view });
      }
      if (name === 'preview_board') {
        const width = Math.max(320, Math.min(1600, Math.round(Number(a.width ?? 960) || 960)));
        const height = Math.max(240, Math.min(1200, Math.round(Number(a.height ?? 640) || 640)));
        const reqMode = a.view_mode === 'active' || !a.view_mode ? viewMode : a.view_mode;
        const renderView = {
          ...view,
          ...(a.focus_issue ? { focus_issue: a.focus_issue } : {}),
          ...(a.highlight_net ? { highlight_net: a.highlight_net } : {}),
        };
        if (reqMode === 'blocks') {
          const proj = requireProject();
          const png = renderBlocksPng(proj, { width, height });
          return {
            content: [
              { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
              {
                type: 'text',
                text: JSON.stringify({
                  view_mode: 'blocks',
                  revision: currentRev()?.revision ?? 0,
                  project_name: proj.meta.name,
                  blocks: proj.blocks.length,
                  symbols: proj.schematic.symbols.length,
                  nets: proj.schematic.nets.length,
                  erc_errors: proj.erc?.error_count ?? 0,
                  erc_warnings: proj.erc?.warning_count ?? 0,
                  width,
                  height,
                }),
              },
            ],
          };
        }
        if (reqMode === 'schematic') {
          const proj = requireProject();
          const png = renderSchematicPng(proj, { view: renderView, width, height });
          return {
            content: [
              { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
              {
                type: 'text',
                text: JSON.stringify({
                  view_mode: 'schematic',
                  revision: currentRev()?.revision ?? 0,
                  project_name: proj.meta.name,
                  blocks: proj.blocks.length,
                  symbols: proj.schematic.symbols.length,
                  nets: proj.schematic.nets.length,
                  erc_errors: proj.erc?.error_count ?? 0,
                  erc_warnings: proj.erc?.warning_count ?? 0,
                  width,
                  height,
                }),
              },
            ],
          };
        }
        const entry = activeState(a.target || 'active');
        const png = renderBoardPng(entry.inspect, { drc: entry.drc, view: renderView, width, height });
        const meta = {
          view_mode: 'pcb',
          target: entry === proposal ? 'proposal' : 'current',
          revision: currentRev()?.revision ?? 0,
          design_name: entry.inspect.design_name,
          width,
          height,
          open_connections: entry.inspect.stats.open_connections,
          vias: entry.inspect.stats.total_vias,
          drc_errors: entry.drc.error_count,
          drc_warnings: entry.drc.warning_count,
          view: renderView,
        };
        return {
          content: [
            { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(meta) },
          ],
        };
      }
      if (name === 'export_files') {
        if (!EXPORT_KINDS.includes(a.kind)) return errText(EXPORT_KINDS_ERROR);
        const target = a.target ?? 'current';
        if (target !== 'current' && target !== 'proposal') {
          return errText('export_files target must be "current" or "proposal".');
        }
        if (a.download !== undefined && typeof a.download !== 'boolean') {
          return errText('export_files download must be a boolean.');
        }
        if (a.include_components !== undefined && typeof a.include_components !== 'boolean') {
          return errText('export_files include_components must be a boolean.');
        }
        if (a.kind === 'project') {
          const { filename, text } = projectFile(requireProject());
          const bytes = Buffer.from(text, 'utf8');
          const saved = {
            kind: 'project',
            revision: currentRev().revision,
            filename,
            bytes: bytes.length,
            sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
          };
          if (a.download) {
            const { fileId } = downloads.put(filename, bytes, 'application/json');
            return okJson({ ...saved, downloaded: true, fileId, header: 'X-BoardLab-File' });
          }
          if (bytes.length > INLINE_LIMIT_BYTES) {
            return errText(`The inline export limit is 64 KiB (${filename} is ${bytes.length} bytes). Call export_files with download: true.`);
          }
          return okJson({ ...saved, text });
        }
        if (a.kind === 'bom') {
          const project = requireProject();
          const estimate = estimateProjectCost(project, a.quantity ?? 5);
          const filename = `${fileSlug(project.meta.id)}-bom-${estimate.quantity}x.csv`;
          const text = bomCsv(estimate);
          const bytes = Buffer.from(text, 'utf8');
          const saved = {
            kind: 'bom', revision: currentRev().revision, filename, bytes: bytes.length,
            sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
            quantity: estimate.quantity, lines: estimate.bom_lines.length, unbound_refs: estimate.unbound_refs,
            ...orderWarning(project),
          };
          if (!a.download) return okJson({ ...saved, text });
          const { fileId } = downloads.put(filename, bytes, 'text/csv; charset=utf-8');
          return okJson({ ...saved, downloaded: true, fileId, header: 'X-BoardLab-File' });
        }
        const entry = activeState(target);
        const kind = a.kind;
        const { open_connections } = entry.inspect.stats;
        if (kind === 'cpl') {
          // Assembly data follows the approved board, as the Export tab's button does.
          if (target !== 'current') return errText('Pick & place is exported for the approved PCB only. Apply the proposal first.');
          requireCurrentPcb(currentProject());
          const design = entry.filename.split(/[/\\]/).pop().replace(/\.(kicad_pcb|dsn)$/i, '');
          const filename = `${fileSlug(design)}-cpl.csv`;
          const text = cplCsv(entry, currentProject()?.schematic.symbols);
          const bytes = Buffer.from(text, 'utf8');
          const saved = { kind: 'cpl', target, filename, bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
          if (a.download) {
            const { fileId } = downloads.put(filename, bytes, 'text/csv; charset=utf-8');
            return okJson({ ...saved, downloaded: true, fileId, header: 'X-BoardLab-File' });
          }
          if (bytes.length > INLINE_LIMIT_BYTES) {
            return errText(`The inline export limit is 64 KiB (${filename} is ${bytes.length} bytes). Call export_files with download: true.`);
          }
          return okJson({ ...saved, text });
        }
        if (kind === 'board') {
          const outName = safeDownloadFilename(entry.routedOutputName || entry.filename);
          const bytes = entry.routedOutputBytes || entry.boardBytes;
          const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
          if (a.download) {
            const stored = downloads.put(outName, bytes, 'text/plain; charset=utf-8');
            return okJson({
              kind: 'board',
              open_connections,
              filename: stored.filename,
              bytes: bytes.length,
              sha256,
              downloaded: true,
              fileId: stored.fileId,
              header: 'X-BoardLab-File',
            });
          }
          if (bytes.length > INLINE_LIMIT_BYTES) {
            return errText(
              `The inline export limit is 64 KiB (${outName} is ${bytes.length} bytes). Call export_files with download: true.`
            );
          }
          return okJson({
            kind: 'board',
            open_connections,
            filename: outName,
            bytes: bytes.length,
            sha256,
            text: bytes.toString('utf8'),
          });
        }
        requireCurrentPcb(currentProject());
        if (kind === 'drills') {
          const exported = exportDrills(entry);
          const bytes = Buffer.from(exported.text, 'utf8');
          const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
          const meta = {
            kind,
            target,
            open_connections,
            filename: exported.filename,
            bytes: bytes.length,
            sha256,
          };
          if (a.download) {
            const { fileId } = downloads.put(exported.filename, bytes, 'text/csv; charset=utf-8');
            return okJson(
              buildDrillsResponse(
                exported,
                { ...meta, downloaded: true, fileId, header: 'X-BoardLab-File' },
                { inlineText: false, limitBytes: INLINE_LIMIT_BYTES }
              )
            );
          }
          try {
            return okJson(
              buildDrillsResponse(exported, meta, { inlineText: true, limitBytes: INLINE_LIMIT_BYTES })
            );
          } catch (err) {
            return errText(err.message);
          }
        }
        if (kind === 'fab_drawing') {
          const { filename, text, info } = exportFabDrawing(entry, {
            solder_mask: a.solder_mask, surface_finish: a.surface_finish,
            revision: currentRev().revision, title: currentProject()?.meta.name, proposal: target === 'proposal',
          });
          const bytes = Buffer.from(text, 'utf8');
          const { sheet, scale, width_mm, height_mm, total_holes, warnings } = info;
          const saved = {
            kind, target, open_connections, filename, bytes: bytes.length,
            sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
            sheet, scale, width_mm, height_mm, total_holes, warnings,
          };
          if (a.download) {
            const { fileId } = downloads.put(filename, bytes, 'image/svg+xml');
            return okJson({ ...saved, downloaded: true, fileId, header: 'X-BoardLab-File' });
          }
          if (bytes.length > INLINE_LIMIT_BYTES) {
            return errText(`The inline export limit is 64 KiB (${filename} is ${bytes.length} bytes). Call export_files with download: true.`);
          }
          return okJson({ ...saved, text });
        }
        if (kind === 'stl') {
          const { filename, data, info } = exportStl(entry, currentProject()?.schematic.symbols, {
            includeComponents: a.include_components !== false, ascii: !a.download,
          });
          const bytes = Buffer.from(data);
          if (!a.download && bytes.length > INLINE_LIMIT_BYTES) {
            return errText(
              `The inline export limit is 64 KiB (${filename} is ${bytes.length} bytes as text). Call export_files with download: true for a binary STL, or include_components: false for a smaller one.`
            );
          }
          const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
          const saved = { kind, target, filename, bytes: bytes.length, sha256, ...info };
          if (!a.download) return okJson({ ...saved, text: data });
          const { fileId } = downloads.put(filename, bytes, 'model/stl');
          return okJson({ ...saved, downloaded: true, fileId, header: 'X-BoardLab-File' });
        }
        if (entry.format === 'dsn') {
          return errText(
            'Gerber/Excellon fabrication export is not available for Specctra .dsn routing files because routed traces live in the exported .ses session. Export kind: "board" (.ses), import it into the original KiCad .kicad_pcb, and export fabrication files from the .kicad_pcb.'
          );
        }
        const fab = await exportFabNative({
          filename: entry.filename,
          boardBytes: entry.boardBytes,
          proBytes: entry.proBytes,
          druBytes: entry.druBytes,
          routerBin,
        });
        if (kind === 'manifest') {
          return okJson({ kind: 'manifest', open_connections, ...orderWarning(currentProject()), manifest: fab.manifest, ms: Math.round(fab.ms) });
        }
        const files = fabFiles(fab, a.files);
        const bundleJson = Buffer.from(
          JSON.stringify({ manifest: fab.manifest, files }),
          'utf8'
        );
        const sha256 = crypto.createHash('sha256').update(bundleJson).digest('hex');
        const bundleName = safeDownloadFilename(
          `${entry.filename.replace(/\.(kicad_pcb|dsn)$/i, '')}-fab.json`
        );
        if (a.download) {
          const stored = downloads.put(bundleName, bundleJson, 'application/json');
          return okJson({
            kind: 'fab',
            open_connections,
            filename: stored.filename,
            downloaded: true,
            fileId: stored.fileId,
            header: 'X-BoardLab-File',
            bytes: bundleJson.length,
            sha256,
            manifest: fab.manifest,
          });
        }
        if (bundleJson.length > INLINE_LIMIT_BYTES) {
          return errText(`The inline export limit is 64 KiB (${FAB_TOO_LARGE(bundleJson.length, files, fab.files)}`);
        }
        return okJson({
          kind: 'fab',
          open_connections,
          ...orderWarning(currentProject()),
          filename: bundleName,
          bytes: bundleJson.length,
          sha256,
          manifest: fab.manifest,
          files,
        });
      }
      if (name === 'undo') {
        if (cursor <= 0) return errText('Nothing to undo.');
        cursor -= 1;
        proposal = null;
        view.focus_issue = '';
        const rev = currentRev();
        if (viewMode === 'pcb' && !rev?.board && rev?.project) viewMode = 'schematic';
        return okJson({
          undone: true,
          revision: rev.revision,
          label: rev.label,
          erc: rev.project?.erc
            ? { passed: rev.project.erc.passed, error_count: rev.project.erc.error_count, warning_count: rev.project.erc.warning_count }
            : null,
        });
      }
      if (name === 'redo') {
        if (cursor + 1 >= history.length) return errText('Nothing to redo.');
        cursor += 1;
        proposal = null;
        view.focus_issue = '';
        const rev = currentRev();
        return okJson({
          redone: true,
          revision: rev.revision,
          label: rev.label,
          erc: rev.project?.erc
            ? { passed: rev.project.erc.passed, error_count: rev.project.erc.error_count, warning_count: rev.project.erc.warning_count }
            : null,
        });
      }
      return errText(`Unknown tool "${name}".`);
    } catch (err) {
      // Net names such as /CLOCK look like paths, and the caller needs them to correct a call.
      if (NAMES_NETS.has(name)) return errText(err?.message || 'Command failed.');
      return errText(sanitizeError(err?.message || err || 'Command failed.'));
    }
  }

  // Serialize all tool executions per headless session (matches src/api/commands.js queue)
  function runTool(name, args = {}) {
    const task = queue.then(() => executeTool(name, args));
    queue = task.then(
      () => {},
      () => {}
    );
    return task;
  }

  return {
    tools: TOOLS,
    instructions: INSTRUCTIONS,
    runTool,
    downloads,
  };
}

export function createDownloadStore() {
  const map = new Map();
  let totalBytes = 0;

  function put(filename, bytes, contentType = 'application/octet-stream') {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (buf.length > MAX_DOWNLOAD_BYTES) {
      throw new Error('Export exceeds maximum download size.');
    }
    while (map.size >= MAX_DOWNLOAD_FILES || totalBytes + buf.length > MAX_DOWNLOAD_BYTES) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      totalBytes -= map.get(oldest).bytes.length;
      map.delete(oldest);
    }
    const fileId = crypto.randomBytes(24).toString('hex');
    const safeName = safeDownloadFilename(filename);
    map.set(fileId, { filename: safeName, bytes: buf, contentType, createdAt: Date.now() });
    totalBytes += buf.length;
    return { fileId, filename: safeName, bytes: buf.length };
  }

  function get(fileId) {
    return map.get(String(fileId || '')) || null;
  }

  function remove(fileId) {
    const item = map.get(String(fileId || ''));
    if (!item) return false;
    totalBytes -= item.bytes.length;
    map.delete(String(fileId));
    return true;
  }

  return { put, get, remove };
}

function okJson(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

function errText(msg) {
  return { isError: true, content: [{ type: 'text', text: String(msg) }] };
}
