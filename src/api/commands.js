// SPDX-License-Identifier: GPL-3.0-only
// Kortlabbet command executor (CoreCAD pattern): one command queue shared by the UI,
// the in-app AI Designer conversation, and external MCP clients via bridge.js.

import {
  computeBoardDiff,
  explainBoardSummary,
  explainDrcIssue,
  explainDrcSummary,
  explainRoutingDiff,
} from '../doc/explain.js';
import { DEMO_BOARDS, INSTRUCTIONS, READS, TOOLS } from './schema.js';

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

export function createCommands({ store, routerClient, board2d, demosBase = './assets/demos' }) {
  let queue = Promise.resolve();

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
    const cur = store.current();
    const s = store.state;
    if (!cur) {
      return {
        loaded: false,
        revision: 0,
        undo_depth: 0,
        redo_depth: 0,
        pending_proposal: null,
        summary: explainBoardSummary(null),
        available_demos: DEMO_BOARDS.map((d) => ({ id: d.id, label: d.label, format: d.format })),
      };
    }
    return {
      loaded: true,
      revision: cur.revision,
      label: cur.label,
      undo_depth: s.cursor,
      redo_depth: s.history.length - 1 - s.cursor,
      board: summaryOf(cur),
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
      selection: s.selection,
      view: s.view,
      summary: explainBoardSummary(cur.inspect),
      available_demos: DEMO_BOARDS.map((d) => ({ id: d.id, label: d.label, format: d.format })),
    };
  }

  async function fetchDemo(demoId) {
    const meta = DEMO_BOARDS.find((d) => d.id === demoId);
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

    if (name === 'get_board_state') {
      return statePayload();
    }

    if (name === 'get_selection') {
      return {
        mode: 'browser-tab',
        selection: store.state.selection,
        view: store.state.view,
      };
    }

    if (name === 'load_board') {
      let loaded;
      if (a.demo) {
        loaded = await fetchDemo(a.demo);
        store.state.demoId = a.demo;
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
        board2d.setData(cur.inspect, cur.drc, store.state.view, null, { refit: true });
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
      if (!cur) throw new Error('No board is loaded. Call load_board first.');
      const wantEngine = a.engine === 'server' ? 'server' : 'wasm';
      const maxPasses = Math.max(1, Math.min(100, Math.round(Number(a.max_passes ?? 40) || 40)));
      const seed = Math.max(0, Math.round(Number(a.seed ?? 0) || 0));

      if (wantEngine === 'server' && store.state.serverConsent !== true) {
        throw new Error(
          'Server fallback routing requires explicit user consent in the Kortlabbet UI (Route tab → consent checkbox). External MCP arguments cannot override local privacy consent.'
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
          inspect: res.inspect,
          drc: res.drc,
          sha256: res.sha256,
          ms: res.ms,
          engine: res.engine,
          diff,
        };
        store.setProposal(candidate);
        if (a.apply === true) {
          const appliedRev = store.applyProposal(cur.revision);
          board2d.setData(appliedRev.inspect, appliedRev.drc, store.state.view, store.state.selection);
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
            explanation: explainRoutingDiff(diff, { engine: res.engine, ms: res.ms }),
          };
        }
        board2d.setData(candidate.inspect, candidate.drc, store.state.view, store.state.selection);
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

    if (name === 'inspect_diff') {
      const cur = store.current();
      if (!cur) throw new Error('No board is loaded.');
      const limit = Math.max(1, Math.min(200, Math.round(a.limit ?? 40)));
      if (store.state.proposal) {
        const p = store.state.proposal;
        return {
          comparing: `revision ${cur.revision} -> pending proposal`,
          base_revision: cur.revision,
          diff: { ...p.diff, changed_nets: p.diff.changed_nets.slice(0, limit) },
          explanation: explainRoutingDiff(p.diff, { engine: p.engine, ms: p.ms }),
        };
      }
      if (store.state.cursor > 0) {
        const prev = store.state.history[store.state.cursor - 1];
        const diff = computeBoardDiff(prev.inspect, cur.inspect);
        return {
          comparing: `revision ${prev.revision} -> revision ${cur.revision}`,
          base_revision: prev.revision,
          diff: { ...diff, changed_nets: diff.changed_nets.slice(0, limit) },
          explanation: explainRoutingDiff(diff, { engine: 'wasm' }),
        };
      }
      return { comparing: 'none', message: 'No pending proposal or prior revision to compare.' };
    }

    if (name === 'apply_proposal') {
      const nextRev = store.applyProposal(a.base_revision);
      board2d.setData(nextRev.inspect, nextRev.drc, store.state.view, store.state.selection);
      return {
        applied: true,
        revision: nextRev.revision,
        board: summaryOf(nextRev),
        drc_summary: explainDrcSummary(nextRev.drc),
      };
    }

    if (name === 'discard_proposal') {
      const discarded = store.discardProposal();
      const cur = store.current();
      if (cur) board2d.setData(cur.inspect, cur.drc, store.state.view, store.state.selection);
      return { discarded, revision: cur?.revision ?? 0 };
    }

    if (name === 'run_drc') {
      const entry = store.active(a.target || 'active');
      if (!entry) throw new Error('No board or proposal available for DRC.');
      return {
        target: entry === store.state.proposal ? 'proposal' : 'current',
        revision: store.current()?.revision ?? 0,
        ...entry.drc,
        summary: explainDrcSummary(entry.drc),
      };
    }

    if (name === 'explain_issue') {
      const entry = store.active('active');
      if (!entry) throw new Error('No board is loaded.');
      if (a.net) {
        const netObj = (entry.inspect.nets || []).find((n) => n.name === a.net);
        if (!netObj) throw new Error(`Net "${a.net}" was not found on ${entry.inspect.design_name}.`);
        const relIssues = (entry.drc.issues || []).filter((i) => (i.nets || []).includes(a.net));
        if (a.focus !== false) {
          store.setView({ highlight_net: a.net, focus_issue: relIssues[0]?.id || '' });
          board2d.setData(entry.inspect, entry.drc, store.state.view, store.state.selection);
          if (relIssues[0]?.location_mm) {
            board2d.focusPoint(relIssues[0].location_mm[0], relIssues[0].location_mm[1], 2.2);
          }
        }
        return {
          net: netObj,
          issues: relIssues.map(explainDrcIssue),
          explanation:
            `Net ${netObj.name} has ${netObj.pin_count} pins, ${netObj.trace_count} trace segments (${netObj.length_mm} mm), ` +
            `${netObj.via_count} vias, and ${netObj.open_connections} open connection(s)` +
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
        store.setView({ focus_issue: issue.id, highlight_net: issue.nets?.[0] || '' });
        board2d.setData(entry.inspect, entry.drc, store.state.view, store.state.selection);
        if (Array.isArray(issue.location_mm)) {
          board2d.focusPoint(issue.location_mm[0], issue.location_mm[1], 2.3);
        }
      }
      return explainDrcIssue(issue);
    }

    if (name === 'set_view') {
      const patch = {};
      for (const k of ['front', 'back', 'pads', 'zones', 'ratsnest', 'issues', 'keepouts']) {
        if (typeof a[k] === 'boolean') patch[k] = a[k];
      }
      if (typeof a.highlight_net === 'string') patch.highlight_net = a.highlight_net;
      if (typeof a.highlight_component === 'string') patch.highlight_component = a.highlight_component;
      if (typeof a.focus_issue === 'string') patch.focus_issue = a.focus_issue;
      store.setView(patch);
      const entry = store.active('active');
      if (entry) {
        board2d.setData(entry.inspect, entry.drc, store.state.view, store.state.selection);
        if (a.fit) {
          board2d.fit();
        } else if (a.focus_issue) {
          const iss = entry.drc.issues?.find((i) => i.id === a.focus_issue);
          if (iss?.location_mm) board2d.focusPoint(iss.location_mm[0], iss.location_mm[1], 2.3);
        }
      }
      return { view: store.state.view };
    }

    if (name === 'preview_board') {
      const entry = store.active(a.target || 'active');
      if (!entry) throw new Error('No board is loaded.');
      const width = Math.max(320, Math.min(1600, Math.round(a.width ?? 960)));
      const height = Math.max(240, Math.min(1200, Math.round(a.height ?? 640)));
      const viewOverride = {
        ...store.state.view,
        ...(a.focus_issue ? { focus_issue: a.focus_issue } : {}),
        ...(a.highlight_net ? { highlight_net: a.highlight_net } : {}),
      };
      const png = board2d.screenshot({
        width,
        height,
        targetInspect: entry.inspect,
        targetDrc: entry.drc,
        viewOverride,
      });
      return {
        png,
        target: entry === store.state.proposal ? 'proposal' : 'current',
        revision: store.current()?.revision ?? 0,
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
      const target = a.target ?? 'current';
      if (target !== 'current' && target !== 'proposal') {
        throw new Error('export_files target must be "current" or "proposal".');
      }
      const entry = store.active(target);
      if (!entry) throw new Error(target === 'proposal' ? 'No pending routing proposal.' : 'No board is loaded.');
      if (a.kind === 'board') {
        const outName = entry.routedOutputName || entry.filename;
        const bytes = entry.routedOutputBytes || entry.boardBytes;
        const sha256 = await sha256Hex(bytes);
        if (a.download) {
          triggerDownload(outName, bytes, 'text/plain; charset=utf-8');
          return { kind: 'board', filename: outName, bytes: bytes.length, sha256, downloaded: true };
        }
        if (bytes.length > INLINE_LIMIT_BYTES) {
          throw new Error(
            `The inline export limit is 64 KiB (${outName} is ${bytes.length} bytes). Pass download: true.`
          );
        }
        return { kind: 'board', filename: outName, bytes: bytes.length, sha256, text: dec.decode(bytes) };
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
        store.setFabCache(fab);
        if (a.kind === 'manifest') {
          return { kind: 'manifest', manifest: fab.manifest, ms: Math.round(fab.ms) };
        }
        const bundleText = JSON.stringify({ manifest: fab.manifest, files: fab.files }, null, 2);
        const bytes = enc.encode(bundleText);
        const sha256 = await sha256Hex(bytes);
        const outName = `${entry.inspect.design_name.replace(/\.(kicad_pcb|dsn)$/i, '')}-fab.json`;
        if (a.download) {
          triggerDownload(outName, bytes, 'application/json');
          return { kind: 'fab', filename: outName, bytes: bytes.length, sha256, downloaded: true, manifest: fab.manifest };
        }
        if (bytes.length > INLINE_LIMIT_BYTES) {
          throw new Error(
            `The inline export limit is 64 KiB (fab package is ${bytes.length} bytes across ${fab.files.length} files). Pass download: true or kind: "manifest".`
          );
        }
        return { kind: 'fab', filename: outName, bytes: bytes.length, sha256, manifest: fab.manifest, files: fab.files };
      } finally {
        store.setBusy(false);
      }
    }

    if (name === 'undo') {
      const rev = store.undo();
      board2d.setData(rev.inspect, rev.drc, store.state.view, store.state.selection);
      return { undone: true, revision: rev.revision, label: rev.label };
    }

    if (name === 'redo') {
      const rev = store.redo();
      board2d.setData(rev.inspect, rev.drc, store.state.view, store.state.selection);
      return { redone: true, revision: rev.revision, label: rev.label };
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
    tools: TOOLS,
    reads: READS,
    instructions: INSTRUCTIONS,
  };
}
