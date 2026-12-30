// SPDX-License-Identifier: GPL-3.0-only
// BoardLab command executor (CoreCAD pattern): one command queue shared by the UI,
// the in-app AI Designer conversation, and external MCP clients via bridge.js.

import {
  computeBoardDiff,
  displayPcbText,
  explainBoardSummary,
  explainDrcIssue,
  explainDrcSummary,
  explainRoutingDiff,
  fmtVias,
  inspectDiff,
} from '../doc/explain.js';
import { selectionForAgent } from '../doc/copper.js';
import { traceCurrentForBoard } from '../doc/trace-calc.js';
import { inspectPinout } from '../doc/pinout.js';
import { traceImpedanceForBoard } from '../doc/impedance.js';
import { lengthMatchForBoard } from '../doc/length-match.js';
import { describeCopper, editCopper, editReply, requireKnownArgs } from '../doc/edit.js';
import { markedCopper, requireSeenProposal, rerouteCopper } from '../doc/reroute.js';
import { openedLabel, openProjectFile, projectFile } from '../doc/project-file.js';
import { dfmForBoard } from '../doc/dfm.js';
import { copperBalanceForBoard } from '../doc/copper-balance.js';
import { buildDrillsResponse, exportDrills } from '../doc/drills.js';
import { panelForBoard } from '../doc/panel.js';
import { exportStl } from '../doc/stl.js';
import { exportFabDrawing, fabDrawingForBoard } from '../view/fab-drawing.js';
import { requirementLabel } from '../doc/revisions.js';
import { explainErcIssue, explainErcSummary, runErc } from '../eda/erc.js';
import { bomCsv } from '../eda/bom.js';
import { cplCsv } from '../doc/cpl.js';
import { fileSlug } from '../doc/project-file.js';
import { estimateProjectCost, footprintFacts, footprintWarning, getFootprint, searchParts } from '../eda/library.js';
import { compileProjectToKicad } from '../eda/pcb-compiler.js';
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
} from '../eda/project.js';
import { BLANK_NEXT, DEMO_BOARDS, EXPORT_KINDS, EXPORT_KINDS_ERROR, FAB_TOO_LARGE, INSTRUCTIONS, READS, TOOLS, fabFiles } from './schema.js';

const INLINE_LIMIT_BYTES = 65_536;
const enc = new TextEncoder();
const dec = new TextDecoder();

function decodeInput(text, encoding = 'utf8') {
  if (encoding === 'base64') {
    const bin = atob(String(text));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return enc.encode(String(text));
}

async function sha256Hex(bytes) {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function triggerDownload(filename, bytes, mime = 'application/octet-stream') {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createCommands({ store, routerClient, board2d, schematic2d = null, onView2D, demosBase = './assets/demos' }) {
  let queue = Promise.resolve();

  function syncCanvases({ refit = false } = {}) {
    const proj = store.currentProject();
    const act = store.active('active');
    if (schematic2d) {
      schematic2d.setData(proj, store.state.viewMode, store.state.view, store.state.selection, { refit });
    }
    if (act) {
      board2d.setData(act.inspect, act.drc, store.state.view, store.state.selection, { refit });
    } else {
      board2d.setData(null, null, store.state.view, null, { refit: false });
    }
  }

  // An explicit view or focus request needs the interactive 2D layers.
  // Read-only previews and routine refreshes leave the 3D camera alone.
  function showView(patch) {
    if (Object.keys(patch).length) onView2D?.();
    store.setView(patch);
    syncCanvases();
  }

  // Stand-in footprints of the open project, for replies that hand over files to order from.
  const orderWarning = (project) => {
    const warning = footprintWarning(project?.schematic?.symbols);
    return warning ? { footprint_warning: warning } : {};
  };

  function requireProject() {
    const proj = store.currentProject();
    if (!proj) {
      throw new Error('No schematic project is open. Call load_project({ preset: "blank" }) for a new design, or load_project({ preset: "zigbee_dongle" }) for the demo.');
    }
    return proj;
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
    const rev = store.currentRev();
    const cur = store.current();
    const proj = store.currentProject();
    const s = store.state;
    if (!cur) {
      return {
        loaded: false,
        view_mode: s.viewMode,
        revision: rev?.revision ?? 0,
        label: rev?.label ?? '',
        undo_depth: Math.max(0, s.cursor),
        redo_depth: Math.max(0, s.history.length - 1 - s.cursor),
        project_active: !!proj,
        project_name: proj?.meta?.name ?? null,
        pending_proposal: null,
        selection: selectionForAgent(s.selection),
        view: s.view,
        summary: proj
          ? `Project "${proj.meta.name}" is open in ${s.viewMode} view (not compiled to PCB yet).`
          : explainBoardSummary(null),
        available_demos: DEMO_BOARDS.map((d) => ({ id: d.id, label: d.label, format: d.format })),
      };
    }
    return {
      loaded: true,
      view_mode: s.viewMode,
      revision: rev.revision,
      label: rev.label,
      undo_depth: s.cursor,
      redo_depth: s.history.length - 1 - s.cursor,
      project_active: !!proj,
      project_name: proj?.meta?.name ?? null,
      board: summaryOf(cur),
      pcb_stale: !!proj?.stale?.pcb,
      pending_proposal: s.proposal
        ? {
            base_revision: s.proposal.baseRevision,
            engine: s.proposal.engine,
            ms: Math.round(s.proposal.ms),
            sha256: s.proposal.sha256,
            diff: s.proposal.diff,
            drc: {
              passed: s.proposal.drc.passed,
              error_count: s.proposal.drc.error_count,
              warning_count: s.proposal.drc.warning_count,
              unconnected_count: s.proposal.drc.unconnected_count,
            },
          }
        : null,
      selection: selectionForAgent(s.selection),
      view: s.view,
      summary: explainBoardSummary(cur.inspect),
      available_demos: DEMO_BOARDS.map((d) => ({ id: d.id, label: d.label, format: d.format })),
    };
  }

  async function fetchDemo(demoId) {
    const meta = DEMO_BOARDS.find((d) => d.id === demoId && d.format !== 'project');
    if (!meta) throw new Error(`Unknown demo board "${demoId}".`);
    const resp = await fetch(`${demosBase}/${meta.filename}`);
    if (!resp.ok) throw new Error(`Failed to fetch demo ${meta.filename} (${resp.status}).`);
    const boardBytes = new Uint8Array(await resp.arrayBuffer());
    let proBytes = null;
    if (meta.proFilename) {
      const pResp = await fetch(`${demosBase}/${meta.proFilename}`);
      if (pResp.ok) proBytes = new Uint8Array(await pResp.arrayBuffer());
    }
    return { filename: meta.filename, boardBytes, proBytes, druBytes: null };
  }

  async function execute(name, rawArgs = {}) {
    const a = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};

    // =========================================================================
    // Step 2: Requirements, Block Diagram, LCSC/JLCPCB Catalog, Schematic & ERC
    // =========================================================================
    if (name === 'project_status') {
      const proj = store.currentProject();
      const rev = store.currentRev();
      return {
        revision: rev?.revision ?? 0,
        view_mode: store.state.viewMode,
        pcb_compiled: !!store.current(),
        ...summarizeProjectStatus(proj),
      };
    }

    if (name === 'load_project' && a.content !== undefined) {
      const proj = openProjectFile(a.content);
      store.state.demoId = null;
      store.loadProject(proj, openedLabel(proj), 'schematic');
      syncCanvases({ refit: true });
      return {
        loaded: true,
        revision: store.currentRev().revision,
        view_mode: store.state.viewMode,
        status: summarizeProjectStatus(proj),
      };
    }

    if (name === 'load_project' && a.preset === 'blank') {
      const proj = createBlankProject(a);
      store.state.demoId = null;
      store.loadProject(proj, `Started ${proj.meta.name}`, 'schematic');
      syncCanvases({ refit: true });
      return {
        loaded: true,
        revision: store.currentRev().revision,
        view_mode: store.state.viewMode,
        status: summarizeProjectStatus(proj),
        next: BLANK_NEXT,
      };
    }

    if (name === 'load_project') {
      const preset = a.preset || 'zigbee_dongle';
      if (preset !== 'zigbee_dongle') {
        throw new Error(`Unknown project preset "${preset}". Supported: "blank" (an empty board for a new design) and "zigbee_dongle" (the demo).`);
      }
      const proj = createZigbeeProject({
        usbConnector: a.usb_connector || 'USB-C',
        injectUartConflict: a.inject_uart_conflict === true,
      });
      store.state.demoId = 'zigbee_dongle';
      store.loadProject(
        proj,
        `Started ${proj.meta.name} (${proj.requirements.usb_connector.value})`,
        'blocks'
      );
      syncCanvases({ refit: true });
      return {
        loaded: true,
        revision: store.currentRev().revision,
        view_mode: store.state.viewMode,
        status: summarizeProjectStatus(proj),
      };
    }

    if (name === 'set_requirement') {
      const proj = requireProject();
      const { project: next, impact } = setRequirement(proj, a);
      const rev = store.commitRevision({
        label: requirementLabel(impact.requirement),
        project: next,
        impact,
      });
      syncCanvases();
      return {
        revision: rev.revision,
        impact,
        status: summarizeProjectStatus(next),
      };
    }

    if (name === 'add_block') {
      const proj = requireProject();
      const { project: next, block, updated } = addBlock(proj, a);
      const rev = store.commitRevision({
        label: `${updated ? 'Updated' : 'Added'} block ${block.name}`,
        project: next,
      });
      syncCanvases();
      return {
        revision: rev.revision,
        updated,
        block,
        block_count: next.blocks.length,
      };
    }

    if (name === 'search_parts') {
      return searchParts(a);
    }

    if (name === 'bind_part') {
      const proj = requireProject();
      const { project: next, impact } = bindPart(proj, a);
      const rev = store.commitRevision({
        label: `Bound ${a.ref} → ${a.part || a.footprint_id}`,
        project: next,
        impact,
      });
      syncCanvases();
      return {
        revision: rev.revision,
        impact,
        erc: next.erc,
        status: summarizeProjectStatus(next),
      };
    }

    if (name === 'add_symbol') {
      const proj = requireProject();
      const { project: next, symbol } = addSymbol(proj, a);
      const rev = store.commitRevision({
        label: `Added symbol ${symbol.ref} (${symbol.value})`,
        project: next,
      });
      // A design made from an empty project grows past the first view. Follow it,
      // unless the caller chose the place or the project has a block diagram to keep in view.
      syncCanvases({ refit: !next.blocks.length && a.x === undefined && a.y === undefined });
      return {
        revision: rev.revision,
        symbol,
        pins: symbolPins(symbol.ref, symbol.symbol_id),
          ...footprintFacts(getFootprint(symbol.footprint_id)),
        erc: {
          passed: next.erc.passed,
          error_count: next.erc.error_count,
          warning_count: next.erc.warning_count,
        },
      };
    }

    if (name === 'place_component') {
      requireKnownArgs(name, a);
      const placed = placeComponents(requireProject(), a);
      const rev = store.commitRevision({
        label: placed.all ? 'Automatic placement' : `Placed ${placed.refs.join(', ')}`,
        project: placed.project,
      });
      syncCanvases();
      return {
        revision: rev.revision,
        board: placed.board,
        placements: placed.placements,
        pcb_stale: true,
        next: 'Call compile_to_pcb to build the PCB with these positions. Routing is discarded by a new compile, so place before you route.',
      };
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
      const rev = store.commitRevision({ label, project: working });
      syncCanvases();
      return {
        revision: rev.revision,
        nets: updatedNets,
        erc: working.erc,
        erc_summary: explainErcSummary(working.erc),
      };
    }

    if (name === 'set_no_connect') {
      const proj = requireProject();
      const { project: next, pin, no_connect } = setNoConnect(proj, a);
      const rev = store.commitRevision({
        label: `${no_connect ? 'Marked' : 'Cleared'} no-connect on ${pin}`,
        project: next,
      });
      syncCanvases();
      return {
        revision: rev.revision,
        pin,
        no_connect,
        erc: next.erc,
        erc_summary: explainErcSummary(next.erc),
      };
    }

    if (name === 'check_schematic') {
      const proj = requireProject();
      const erc = runErc(proj);
      proj.erc = erc;
      proj.stale.erc = false;
      store.notify();
      syncCanvases();
      return {
        revision: store.currentRev().revision,
        ...erc,
        summary: explainErcSummary(erc),
      };
    }

    if (name === 'estimate_cost') {
      const proj = requireProject();
      return estimateProjectCost(proj, a.quantity ?? store.state.costQty ?? 5);
    }

    if (name === 'compile_to_pcb') {
      const proj = requireProject();
      const compiled = compileProjectToKicad(proj, { allowErcErrors: a.allow_erc_errors === true });
      const boardBytes = enc.encode(compiled.kicadPcbText);
      const proBytes = enc.encode(compiled.kicadProText);
      store.setBusy(true, `Compiling ${compiled.filename} to KiCad 9 PCB…`);
      try {
        const res = await routerClient.inspect({
          filename: compiled.filename,
          boardBytes,
          proBytes,
          druBytes: null,
        });
        const nextProj = {
          ...proj,
          stale: { erc: false, pcb: false, drc: false, fab: true },
        };
        const rev = store.commitRevision({
          label: `Compiled PCB (${compiled.summary.footprints} footprints, ${compiled.summary.nets} nets)`,
          project: nextProj,
          board: {
            filename: compiled.filename,
            format: res.inspect.format,
            boardBytes,
            proBytes,
            druBytes: null,
            routedOutputName: null,
            routedOutputBytes: null,
            inspect: { ...res.inspect, keepoutLabel: compiled.keepoutLabel },
            drc: res.drc,
          },
          viewMode: 'pcb',
        });
        syncCanvases({ refit: true });
        return {
          compiled: true,
          revision: rev.revision,
          filename: compiled.filename,
          pro_filename: compiled.proFilename,
          ms: Math.round(res.ms),
          compile_summary: compiled.summary,
          placements: compiled.placements,
          ...(compiled.footprintWarning && { footprint_warning: compiled.footprintWarning }),
          board: summaryOf(store.current()),
          summary: explainBoardSummary(res.inspect),
          drc_summary: explainDrcSummary(res.drc),
        };
      } finally {
        store.setBusy(false);
      }
    }

    // =========================================================================
    // Step 1: PCB Inspection, Autorouting, DRC, Visual Preview & Export
    // =========================================================================
    if (name === 'get_board_state') {
      return statePayload();
    }

    if (name === 'inspect_pinout') {
      requireKnownArgs(name, a);
      return inspectPinout(store.currentRev(), store.state.proposal, a);
    }
    if (name === 'get_selection') {
      return {
        mode: 'browser-tab',
        view_mode: store.state.viewMode,
        selection: selectionForAgent(store.state.selection),
        view: store.state.view,
      };
    }

    if (name === 'load_board') {
      let loaded;
      if (a.demo) {
        loaded = await fetchDemo(a.demo);
      } else if (a.filename && a.content) {
        loaded = {
          filename: String(a.filename),
          boardBytes: decodeInput(a.content, a.encoding),
          proBytes: a.pro_content ? decodeInput(a.pro_content, a.encoding) : null,
          druBytes: a.dru_content ? decodeInput(a.dru_content, a.encoding) : null,
        };
      } else {
        throw new Error('Provide either "demo" or both "filename" and "content".');
      }
      store.setBusy(true, `Inspecting ${loaded.filename}…`);
      try {
        const res = await routerClient.inspect(loaded);
        // A user's own file can have the same name as a demo.
        store.state.demoId = a.demo || null;
        store.loadInitial({
          label: `Loaded ${loaded.filename}`,
          filename: loaded.filename,
          format: res.inspect.format,
          boardBytes: loaded.boardBytes,
          proBytes: loaded.proBytes,
          druBytes: loaded.druBytes,
          routedOutputName: null,
          routedOutputBytes: null,
          inspect: res.inspect,
          drc: res.drc,
        });
        const cur = store.current();
        syncCanvases({ refit: true });
        return {
          loaded: true,
          revision: cur.revision,
          ms: Math.round(res.ms),
          board: summaryOf(cur),
          summary: explainBoardSummary(cur.inspect),
          drc_summary: explainDrcSummary(cur.drc),
        };
      } finally {
        store.setBusy(false);
      }
    }

    if (name === 'route_board') {
      const cur = store.current();
      if (!cur) throw new Error('No PCB is loaded or compiled yet. Call compile_to_pcb or load_board first.');
      requireCurrentPcb(store.currentProject());
      const wantEngine = a.engine === 'server' ? 'server' : 'wasm';
      const maxPasses = Math.max(1, Math.min(100, Math.round(Number(a.max_passes ?? 40) || 40)));
      const seed = Math.max(0, Math.round(Number(a.seed ?? 0) || 0));

      if (wantEngine === 'server' && store.state.serverConsent !== true) {
        throw new Error(
          'Server fallback routing requires explicit user consent in the BoardLab UI (Route tab → consent checkbox). External MCP arguments cannot override local privacy consent.'
        );
      }

      store.setBusy(
        true,
        wantEngine === 'server' ? 'Routing on server (native)…' : 'Routing locally in WebAssembly…'
      );
      try {
        const res =
          wantEngine === 'server'
            ? await routerClient.routeServer({
                filename: cur.filename,
                boardBytes: cur.boardBytes,
                proBytes: cur.proBytes,
                druBytes: cur.druBytes,
                maxPasses,
                seed,
                deterministic: a.deterministic === true,
                maxTimeSecs: a.max_time_secs ?? 20,
                consent: store.state.serverConsent === true,
              })
            : await routerClient.routeWasm({
                filename: cur.filename,
                boardBytes: cur.boardBytes,
                proBytes: cur.proBytes,
                druBytes: cur.druBytes,
                maxPasses,
                seed,
                verifyDrc: true,
              });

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
          inspect: cur.inspect.keepoutLabel ? { ...res.inspect, keepoutLabel: cur.inspect.keepoutLabel } : res.inspect,
          drc: res.drc,
          sha256: res.sha256,
          ms: res.ms,
          engine: res.engine,
          diff,
        };
        store.setViewMode('pcb');
        store.setProposal(candidate);
        if (a.apply === true) {
          const appliedRev = store.applyProposal(cur.revision);
          syncCanvases();
          return {
            applied: true,
            revision: appliedRev.revision,
            engine: res.engine,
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
            explanation: explainRoutingDiff(diff, { engine: res.engine, ms: res.ms, applied: true }),
          };
        }
        syncCanvases();
        return {
          applied: false,
          proposal_ready: true,
          base_revision: cur.revision,
          engine: res.engine,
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
          explanation: explainRoutingDiff(diff, { engine: res.engine, ms: res.ms }),
          next_step: `Review the proposal in the 2D viewer, then commit with apply_proposal({ base_revision: ${cur.revision} }).`,
        };
      } finally {
        store.setBusy(false);
      }
    }

    if (name === 'calculate_trace_current') {
      requireKnownArgs(name, a);
      return traceCurrentForBoard(a, store.current(), store.state.proposal, store.currentProject()?.stale?.pcb);
    }

    if (name === 'trace_impedance') {
      requireKnownArgs(name, a);
      return traceImpedanceForBoard(a, store.current(), store.state.proposal, store.currentProject()?.stale?.pcb, store.state);
    }

    if (name === 'length_match') {
      requireKnownArgs(name, a);
      return lengthMatchForBoard(a, store.current(), store.state.proposal, store.currentProject()?.stale?.pcb);
    }

    if (name === 'get_copper') {
      const entry = store.active('active');
      if (!entry) throw new Error('No PCB is loaded or compiled yet. Call compile_to_pcb or load_board first.');
      return {
        target: entry === store.state.proposal ? 'proposal' : 'current',
        revision: store.currentRev().revision,
        ...describeCopper(entry, a),
      };
    }

    if (['add_track', 'add_via', 'move_copper', 'remove_copper'].includes(name)) {
      const cur = store.current();
      if (!cur) throw new Error('No PCB is loaded or compiled yet. Call compile_to_pcb or load_board first.');
      requireCurrentPcb(store.currentProject());
      const { proposal, selection } = store.state;
      store.setBusy(true, 'Editing copper…');
      try {
        const out = await editCopper(name, {
          board: proposal ?? cur, approved: cur, args: a, selection, inspect: routerClient.inspect,
        });
        store.setViewMode('pcb');
        store.setProposal({ ...out.proposal, marking: proposal ? proposal.marking : selection }, out.selection);
        syncCanvases();
        return editReply(cur, out);
      } finally {
        store.setBusy(false);
      }
    }

    if (name === 'reroute_selection') {
      const cur = store.current();
      if (!cur) throw new Error('No PCB is loaded or compiled yet. Call compile_to_pcb or load_board first.');
      requireCurrentPcb(store.currentProject());
      // The user marks what they see, which is the proposal while one is pending.
      requireKnownArgs(name, a);
      const { proposal, selection } = store.state;
      const board = proposal ?? cur;
      const marked = markedCopper(board.inspect, a, selection);
      store.setBusy(true, 'Rerouting marked copper…');
      try {
        const out = await rerouteCopper({
          board,
          approved: cur,
          marked,
          args: a,
          router: { inspect: routerClient.inspect, route: routerClient.routeWasm },
        });
        store.setViewMode('pcb');
        store.setProposal({ ...out.proposal, marking: proposal ? proposal.marking : selection }, out.selection);
        syncCanvases();
        return {
          applied: false,
          proposal_ready: true,
          base_revision: cur.revision,
          rerouted: out.rerouted,
          ms: Math.round(out.proposal.ms),
          sha256: out.proposal.sha256,
          diff: { ...out.proposal.diff, changed_nets: out.proposal.diff.changed_nets.slice(0, 30) },
          drc: {
            passed: out.proposal.drc.passed,
            error_count: out.proposal.drc.error_count,
            warning_count: out.proposal.drc.warning_count,
            unconnected_count: out.proposal.drc.unconnected_count,
          },
          explanation: out.explanation,
          next_step: `The new copper is marked in the 2D viewer. Commit with apply_proposal({ base_revision: ${cur.revision}, sha256: "${out.proposal.sha256}" }), or call reroute_selection again to change it further.`,
        };
      } finally {
        store.setBusy(false);
      }
    }

    if (name === 'inspect_diff') {
      const { history, cursor, proposal } = store.state;
      return inspectDiff(history[cursor - 1], store.currentRev(), proposal, a.limit);
    }

    if (name === 'apply_proposal') {
      requireSeenProposal(store.state.proposal, a.sha256);
      const nextRev = store.applyProposal(a.base_revision);
      syncCanvases();
      return {
        applied: true,
        revision: nextRev.revision,
        board: summaryOf(nextRev),
        drc_summary: explainDrcSummary(nextRev.drc),
      };
    }

    if (name === 'discard_proposal') {
      requireSeenProposal(store.state.proposal, a.sha256);
      const discarded = store.discardProposal();
      syncCanvases();
      return { discarded, revision: store.currentRev()?.revision ?? 0 };
    }

    if (name === 'run_drc') {
      const entry = store.active(a.target || 'active');
      if (!entry) throw new Error('No board or proposal available for DRC.');
      return {
        target: entry === store.state.proposal ? 'proposal' : 'current',
        revision: store.currentRev()?.revision ?? 0,
        pcb_stale: !!store.currentProject()?.stale?.pcb,
        ...entry.drc,
        summary: explainDrcSummary(entry.drc),
      };
    }

    if (name === 'check_dfm') {
      requireKnownArgs(name, a);
      return dfmForBoard(a, store.current(), store.state.proposal, store.currentProject()?.stale?.pcb);
    }

    if (name === 'copper_balance') {
      requireKnownArgs(name, a);
      return copperBalanceForBoard(a, store.current(), store.state.proposal, store.currentProject()?.stale?.pcb);
    }

    if (name === 'fab_drawing') {
      requireKnownArgs(name, a);
      const project = store.currentProject();
      requireCurrentPcb(project);
      return fabDrawingForBoard(a, store.current(), store.state.proposal, {
        revision: store.currentRev()?.revision, title: project?.meta.name,
      }, INLINE_LIMIT_BYTES);
    }

    if (name === 'plan_panel') {
      requireKnownArgs(name, a);
      const project = store.currentProject();
      requireCurrentPcb(project);
      return panelForBoard(a, store.current(), project?.schematic.symbols, {
        revision: store.currentRev()?.revision, title: project?.meta.name,
      }, INLINE_LIMIT_BYTES);
    }

    if (name === 'explain_issue') {
      const proj = store.currentProject();
      const entry = store.active('active');
      const wantErc =
        (typeof a.issue_id === 'string' && a.issue_id.startsWith('erc-')) ||
        (a.issue_id === 'this' && store.state.selection?.kind === 'erc_issue') ||
        (Boolean(a.net) && (!entry || store.state.viewMode !== 'pcb') && Boolean(proj)) ||
        (!a.issue_id && !a.net && store.state.viewMode !== 'pcb' && proj?.erc?.issues?.length > 0) ||
        (!entry && proj);

      if (wantErc && proj) {
        const erc = proj.erc || runErc(proj);
        if (a.net) {
          const netObj = (proj.schematic?.nets || []).find((n) => n.name === a.net);
          if (!netObj) throw new Error(`Schematic net "${a.net}" was not found in ${proj.meta.name}.`);
          const relIssues = (erc.issues || []).filter((i) => i.net === a.net);
          if (a.focus !== false) {
            showView({ mode: 'schematic', highlight_net: a.net, focus_issue: relIssues[0]?.id || '' });
            if (schematic2d && Array.isArray(relIssues[0]?.location)) {
              schematic2d.focusPoint(relIssues[0].location[0], relIssues[0].location[1], 1.22);
            }
          }
          return {
            kind: 'schematic_net',
            net: netObj,
            issues: relIssues.map(explainErcIssue),
            explanation:
              `Schematic net ${netObj.name} connects ${netObj.pins.length} pin(s): ${netObj.pins.join(', ')}. ` +
              `${relIssues.length} ERC item(s) reference this net.`,
          };
        }
        const issues = erc.issues || [];
        let issue = null;
        if (a.issue_id === 'this' && store.state.selection?.kind === 'erc_issue') {
          issue = issues.find((i) => i.id === store.state.selection.id) || null;
        } else if (a.issue_id && a.issue_id !== 'this') {
          issue = issues.find((i) => i.id === a.issue_id) || null;
          if (!issue) throw new Error(`ERC issue "${a.issue_id}" not found.`);
        } else {
          issue = issues.find((i) => i.severity === 'error') || issues[0] || null;
        }
        if (!issue) {
          return {
            issue: null,
            explanation: explainErcSummary(erc),
            unsupported_rules: erc.unsupported_rules,
          };
        }
        if (a.focus !== false) {
          showView({ mode: 'schematic', focus_issue: issue.id, highlight_net: issue.net || '' });
          if (schematic2d && Array.isArray(issue.location)) {
            schematic2d.focusPoint(issue.location[0], issue.location[1], 1.22);
          }
        }
        return explainErcIssue(issue);
      }

      if (!entry) throw new Error('No board or schematic project is loaded.');
      if (a.net) {
        const netObj = (entry.inspect.nets || []).find((n) => n.name === a.net);
        if (!netObj) throw new Error(`Net "${a.net}" was not found on ${entry.inspect.design_name}.`);
        const relIssues = (entry.drc.issues || []).filter((i) => (i.nets || []).includes(a.net));
        if (a.focus !== false) {
          showView({ mode: 'pcb', highlight_net: a.net, focus_issue: relIssues[0]?.id || '' });
          if (relIssues[0]?.location_mm) {
            board2d.focusPoint(relIssues[0].location_mm[0], relIssues[0].location_mm[1], 2.2);
          }
        }
        return {
          net: netObj,
          issues: relIssues.map(explainDrcIssue),
          explanation:
            `Net ${displayPcbText(netObj.name)} has ${netObj.pin_count} pins, ${netObj.trace_count} trace segments (${netObj.length_mm} mm), ` +
            `${fmtVias(netObj.via_count)}, and ${netObj.open_connections} open connection(s)` +
            `${netObj.has_pour ? ' (with a copper pour zone)' : ''}.`,
        };
      }
      const issues = entry.drc.issues || [];
      let issue = null;
      if (a.issue_id === 'this' && store.state.selection?.kind === 'issue') {
        issue = issues.find((i) => i.id === store.state.selection.id) || null;
      } else if (a.issue_id && a.issue_id !== 'this') {
        issue = issues.find((i) => i.id === a.issue_id) || null;
        if (!issue) throw new Error(`DRC issue "${a.issue_id}" not found.`);
      } else {
        issue = issues.find((i) => i.severity === 'error') || issues[0] || null;
      }
      if (!issue) {
        return {
          issue: null,
          explanation: explainDrcSummary(entry.drc),
          unsupported_rules: entry.drc.unsupported_rules,
        };
      }
      if (a.focus !== false) {
        showView({ mode: 'pcb', focus_issue: issue.id, highlight_net: issue.nets?.[0] || '' });
        if (Array.isArray(issue.location_mm)) {
          board2d.focusPoint(issue.location_mm[0], issue.location_mm[1], 2.3);
        }
      }
      return explainDrcIssue(issue);
    }

    if (name === 'set_view') {
      const patch = {};
      if (a.mode && ['blocks', 'schematic', 'pcb'].includes(a.mode)) patch.mode = a.mode;
      for (const k of ['front', 'back', 'pads', 'zones', 'ratsnest', 'issues', 'keepouts']) {
        if (typeof a[k] === 'boolean') patch[k] = a[k];
      }
      if (typeof a.highlight_net === 'string') patch.highlight_net = a.highlight_net;
      if (typeof a.highlight_component === 'string') patch.highlight_component = a.highlight_component;
      if (typeof a.focus_issue === 'string') patch.focus_issue = a.focus_issue;
      if (a.fit === true) patch.focus_issue = '';
      showView(patch);
      const entry = store.active('active');
      if (store.state.viewMode === 'pcb' && entry) {
        if (a.fit) board2d.fit();
        else if (a.focus_issue) {
          const iss = entry.drc.issues?.find((i) => i.id === a.focus_issue);
          if (iss?.location_mm) board2d.focusPoint(iss.location_mm[0], iss.location_mm[1], 2.3);
        }
      } else if (schematic2d) {
        if (a.fit) schematic2d.fit();
        else if (a.focus_issue) {
          const iss = store.currentProject()?.erc?.issues?.find((i) => i.id === a.focus_issue);
          if (iss?.location) schematic2d.focusPoint(iss.location[0], iss.location[1], 1.22);
        }
      }
      return { view_mode: store.state.viewMode, view: store.state.view };
    }

    if (name === 'preview_board') {
      const width = Math.max(320, Math.min(1600, Math.round(a.width ?? 960)));
      const height = Math.max(240, Math.min(1200, Math.round(a.height ?? 640)));
      const reqMode = a.view_mode === 'active' || !a.view_mode ? store.state.viewMode : a.view_mode;
      const viewOverride = {
        ...store.state.view,
        ...(a.focus_issue ? { focus_issue: a.focus_issue } : {}),
        ...(a.highlight_net ? { highlight_net: a.highlight_net } : {}),
      };

      if ((reqMode === 'blocks' || reqMode === 'schematic') && schematic2d) {
        const proj = requireProject();
        const png = schematic2d.screenshot({ width, height, project: proj, mode: reqMode, viewOverride });
        return {
          png,
          view_mode: reqMode,
          revision: store.currentRev()?.revision ?? 0,
          project_name: proj.meta.name,
          blocks: proj.blocks.length,
          symbols: proj.schematic.symbols.length,
          nets: proj.schematic.nets.length,
          width,
          height,
          erc_errors: proj.erc?.error_count ?? 0,
          erc_warnings: proj.erc?.warning_count ?? 0,
        };
      }

      const entry = store.active(a.target || 'active');
      if (!entry) throw new Error('No PCB is loaded or compiled yet.');
      const png = board2d.screenshot({
        width,
        height,
        targetInspect: entry.inspect,
        targetDrc: entry.drc,
        viewOverride,
      });
      return {
        png,
        view_mode: 'pcb',
        target: entry === store.state.proposal ? 'proposal' : 'current',
        revision: store.currentRev()?.revision ?? 0,
        design_name: entry.inspect.design_name,
        width,
        height,
        open_connections: entry.inspect.stats.open_connections,
        vias: entry.inspect.stats.total_vias,
        drc_errors: entry.drc.error_count,
        drc_warnings: entry.drc.warning_count,
      };
    }

    if (name === 'export_files') {
      if (!EXPORT_KINDS.includes(a.kind)) throw new Error(EXPORT_KINDS_ERROR);
      const target = a.target ?? 'current';
      if (target !== 'current' && target !== 'proposal') {
        throw new Error('export_files target must be "current" or "proposal".');
      }
      if (a.download !== undefined && typeof a.download !== 'boolean') {
        throw new Error('export_files download must be a boolean.');
      }
      if (a.include_components !== undefined && typeof a.include_components !== 'boolean') {
        throw new Error('export_files include_components must be a boolean.');
      }
      if (a.kind === 'project') {
        const { filename, text } = projectFile(requireProject());
        const bytes = enc.encode(text);
        const saved = {
          kind: 'project',
          revision: store.currentRev().revision,
          filename,
          bytes: bytes.length,
          sha256: await sha256Hex(bytes),
        };
        if (a.download === true) {
          triggerDownload(filename, bytes, 'application/json');
          return { ...saved, downloaded: true };
        }
        if (bytes.length > INLINE_LIMIT_BYTES) {
          throw new Error(`The inline export limit is 64 KiB (${filename} is ${bytes.length} bytes). Pass download: true.`);
        }
        return { ...saved, text };
      }
      if (a.kind === 'bom') {
        const project = requireProject();
        const estimate = estimateProjectCost(project, a.quantity ?? store.state.costQty ?? 5);
        const filename = `${fileSlug(project.meta.id)}-bom-${estimate.quantity}x.csv`;
        const text = bomCsv(estimate);
        const bytes = enc.encode(text);
        const saved = {
          kind: 'bom', revision: store.currentRev().revision, filename, bytes: bytes.length, sha256: await sha256Hex(bytes),
          quantity: estimate.quantity, lines: estimate.bom_lines.length, unbound_refs: estimate.unbound_refs,
            ...orderWarning(project),
        };
        if (a.download !== true) return { ...saved, text };
        triggerDownload(filename, bytes, 'text/csv; charset=utf-8');
        return { ...saved, downloaded: true };
      }
      const entry = store.active(target);
      if (!entry) throw new Error(target === 'proposal' ? 'No pending routing proposal.' : 'No board is loaded.');
      const { open_connections } = entry.inspect.stats;
      if (a.kind === 'cpl') {
        // Assembly data follows the approved board, as the Export tab's button does.
        if (target !== 'current') throw new Error('Pick & place is exported for the approved PCB only. Apply the proposal first.');
        requireCurrentPcb(store.currentProject());
        const design = entry.filename.split(/[/\\]/).pop().replace(/\.(kicad_pcb|dsn)$/i, '');
        const filename = `${fileSlug(design)}-cpl.csv`;
        const text = cplCsv(entry, store.currentProject()?.schematic.symbols);
        const bytes = enc.encode(text);
        const saved = { kind: 'cpl', target, filename, bytes: bytes.length, sha256: await sha256Hex(bytes) };
        if (a.download === true) {
          triggerDownload(filename, bytes, 'text/csv; charset=utf-8');
          return { ...saved, downloaded: true };
        }
        if (bytes.length > INLINE_LIMIT_BYTES) {
          throw new Error(`The inline export limit is 64 KiB (${filename} is ${bytes.length} bytes). Pass download: true.`);
        }
        return { ...saved, text };
      }
      if (a.kind === 'board') {
        const outName = entry.routedOutputName || entry.filename;
        const bytes = entry.routedOutputBytes || entry.boardBytes;
        const sha256 = await sha256Hex(bytes);
        if (a.download === true) {
          triggerDownload(outName, bytes, 'text/plain; charset=utf-8');
          return { kind: 'board', open_connections, filename: outName, bytes: bytes.length, sha256, downloaded: true };
        }
        if (bytes.length > INLINE_LIMIT_BYTES) {
          throw new Error(
            `The inline export limit is 64 KiB (${outName} is ${bytes.length} bytes). Pass download: true.`
          );
        }
        return { kind: 'board', open_connections, filename: outName, bytes: bytes.length, sha256, text: dec.decode(bytes) };
      }

      requireCurrentPcb(store.currentProject());
      if (a.kind === 'drills') {
        const exported = exportDrills(entry);
        const bytes = enc.encode(exported.text);
        const meta = {
          kind: 'drills',
          target,
          open_connections,
          filename: exported.filename,
          bytes: bytes.length,
          sha256: await sha256Hex(bytes),
        };
        if (a.download === true) {
          triggerDownload(exported.filename, bytes, 'text/csv; charset=utf-8');
          return buildDrillsResponse(exported, { ...meta, downloaded: true }, { inlineText: false, limitBytes: INLINE_LIMIT_BYTES });
        }
        return buildDrillsResponse(exported, meta, { inlineText: true, limitBytes: INLINE_LIMIT_BYTES });
      }
      if (a.kind === 'fab_drawing') {
        const { filename, text, info } = exportFabDrawing(entry, {
          solder_mask: a.solder_mask, surface_finish: a.surface_finish,
          revision: store.currentRev().revision, title: store.currentProject()?.meta.name, proposal: target === 'proposal',
        });
        const bytes = enc.encode(text);
        const { sheet, scale, width_mm, height_mm, total_holes, warnings } = info;
        const saved = {
          kind: 'fab_drawing', target, open_connections, filename, bytes: bytes.length, sha256: await sha256Hex(bytes),
          sheet, scale, width_mm, height_mm, total_holes, warnings,
        };
        if (a.download === true) {
          triggerDownload(filename, bytes, 'image/svg+xml');
          return { ...saved, downloaded: true };
        }
        if (bytes.length > INLINE_LIMIT_BYTES) {
          throw new Error(`The inline export limit is 64 KiB (${filename} is ${bytes.length} bytes). Pass download: true.`);
        }
        return { ...saved, text };
      }
      if (a.kind === 'stl') {
        const { filename, data, info } = exportStl(entry, store.currentProject()?.schematic.symbols, {
          includeComponents: a.include_components !== false, ascii: a.download !== true,
        });
        const bytes = a.download === true ? data : enc.encode(data);
        if (a.download !== true && bytes.length > INLINE_LIMIT_BYTES) {
          throw new Error(
            `The inline export limit is 64 KiB (${filename} is ${bytes.length} bytes as text). Pass download: true for a binary STL, or include_components: false for a smaller one.`
          );
        }
        const saved = { kind: 'stl', target, filename, bytes: bytes.length, sha256: await sha256Hex(bytes), ...info };
        if (a.download !== true) return { ...saved, text: data };
        triggerDownload(filename, bytes, 'model/stl');
        return { ...saved, downloaded: true };
      }
      if (entry.format === 'dsn') {
        throw new Error(
          'Gerber/Excellon fabrication export is not available for Specctra .dsn boards because routed traces live in the .ses session file. Download the .ses file, import it into the original KiCad .kicad_pcb, and export fabrication files from the .kicad_pcb.'
        );
      }

      store.setBusy(true, 'Generating RS-274X Gerbers & Excellon drill…');
      try {
        const fab = await routerClient.exportFab({
          filename: entry.filename,
          boardBytes: entry.boardBytes,
          proBytes: entry.proBytes,
          druBytes: entry.druBytes,
        });
        // The Export tab offers individual downloads for the approved PCB.
        if (target === 'current') store.setFabCache(fab);
        if (a.kind === 'manifest') {
          return { kind: 'manifest', open_connections, ...orderWarning(store.currentProject()), manifest: fab.manifest, ms: Math.round(fab.ms) };
        }
        const files = fabFiles(fab, a.files);
        const bundleText = JSON.stringify({ manifest: fab.manifest, files });
        const bytes = enc.encode(bundleText);
        const sha256 = await sha256Hex(bytes);
        const outName = `${entry.inspect.design_name.replace(/\.(kicad_pcb|dsn)$/i, '')}-fab.json`;
        if (a.download === true) {
          triggerDownload(outName, bytes, 'application/json');
          return { kind: 'fab', open_connections, filename: outName, bytes: bytes.length, sha256, downloaded: true, manifest: fab.manifest };
        }
        if (bytes.length > INLINE_LIMIT_BYTES) {
          throw new Error(
            `The inline export limit is 64 KiB (${FAB_TOO_LARGE(bytes.length, files, fab.files)}`
          );
        }
        return { kind: 'fab', open_connections, ...orderWarning(store.currentProject()), filename: outName, bytes: bytes.length, sha256, manifest: fab.manifest, files };
      } finally {
        store.setBusy(false);
      }
    }

    if (name === 'undo') {
      const rev = store.undo();
      syncCanvases();
      return {
        undone: true,
        revision: rev.revision,
        label: rev.label,
        erc: rev.project?.erc
          ? { passed: rev.project.erc.passed, error_count: rev.project.erc.error_count, warning_count: rev.project.erc.warning_count }
          : null,
      };
    }

    if (name === 'redo') {
      const rev = store.redo();
      syncCanvases();
      return {
        redone: true,
        revision: rev.revision,
        label: rev.label,
        erc: rev.project?.erc
          ? { passed: rev.project.erc.passed, error_count: rev.project.erc.error_count, warning_count: rev.project.erc.warning_count }
          : null,
      };
    }

    throw new Error(`Unknown command "${name}".`);
  }

  function run(name, args = {}) {
    const task = queue.then(async () => {
      try {
        const result = await execute(name, args);
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: String(err?.message || err || 'Command failed.') };
      }
    });
    queue = task.then(
      () => {},
      () => {}
    );
    return task;
  }

  return {
    run,
    syncCanvases,
    tools: TOOLS,
    reads: READS,
    instructions: INSTRUCTIONS,
  };
}
