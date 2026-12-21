// SPDX-License-Identifier: GPL-3.0-only
// Interactive AI Designer walkthrough & command interpreter for Kortlabbet Step 1.
// Runs REAL commands through commands.run() — zero faked numbers or canned results.

import { DEMO_BOARDS } from '../api/schema.js';
import { explainDrcSummary } from '../doc/explain.js';

export function createDesigner({ store, commands }) {
  function demoTitle(id) {
    return DEMO_BOARDS.find((d) => d.id === id)?.label || id;
  }

  function guidedNextPrompt() {
    const cur = store.current();
    const prop = store.state.proposal;
    if (!cur) {
      return {
        label: `1. Load ${demoTitle(store.state.demoId).split(' (')[0]}`,
        prompt: `Load the ${store.state.demoId} demo board and summarize it.`,
        action: () => stepLoad(store.state.demoId),
      };
    }
    if (prop) {
      if (store.state.demoStep < 3) {
        return {
          label: '3. Run DRC & explain results',
          prompt: 'Run DRC on the proposal and explain any warnings or unchecked rules.',
          action: () => stepDrc('proposal'),
        };
      }
      return {
        label: `4. Apply proposal as Rev ${cur.revision + 1}`,
        prompt: `Apply the routing proposal onto revision ${cur.revision}.`,
        action: () => stepApply(),
      };
    }
    if (cur.revision === 1 && cur.inspect.stats.open_connections > 0) {
      return {
        label: '2. Autoroute locally in WASM',
        prompt: 'Autoroute this board locally in WebAssembly and show the diff.',
        action: () => stepRoute(store.state.enginePref),
      };
    }
    if (!store.state.fabCache) {
      return {
        label: '5. Export Gerbers & Excellon drill',
        prompt: 'Generate RS-274X Gerbers and the Excellon drill file for this revision.',
        action: () => stepFab(),
      };
    }
    return {
      label: 'Try another bench board',
      prompt: 'Switch to ECC83 to see how copper pours affect DRC warnings.',
      action: () => stepLoad(store.state.demoId === 'ecc83' ? 'pic_programmer' : 'ecc83'),
    };
  }

  async function stepLoad(demoId) {
    store.state.demoId = demoId;
    store.state.demoStep = 1;
    store.addMessage({
      role: 'user',
      text: `Load ${demoTitle(demoId)} and inspect what needs to be routed.`,
    });
    const res = await commands.run('load_board', { demo: demoId });
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Could not load board: ${res.error}`, tool: 'load_board' });
      return res;
    }
    const r = res.result;
    store.addMessage({
      role: 'designer',
      tool: 'load_board',
      badge: `Rev ${r.revision} · ${r.ms} ms`,
      text: `${r.summary} Ready to autoroute locally in WebAssembly (${r.board.stats.open_connections} open connections).`,
      trace: { call: 'load_board', args: { demo: demoId }, stats: r.board.stats },
    });
    return res;
  }

  async function stepRoute(engine = 'wasm') {
    store.state.demoStep = 2;
    const label = engine === 'server' ? 'native multi-threaded server router' : 'local WebAssembly router';
    store.addMessage({
      role: 'user',
      text: `Autoroute this board using the ${label} and show me a reviewable proposal.`,
    });
    const res = await commands.run('route_board', {
      engine,
      max_passes: 40,
      apply: false,
      server_consent: engine === 'server' ? store.state.serverConsent : false,
    });
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Routing stopped: ${res.error}`, tool: 'route_board' });
      return res;
    }
    const r = res.result;
    store.addMessage({
      role: 'designer',
      tool: 'route_board',
      badge: `${r.engine.toUpperCase()} · ${r.ms} ms`,
      text: `${r.explanation} Run DRC next to verify clearances, open nets, and any remaining warnings.`,
      trace: {
        call: 'route_board',
        args: { engine, max_passes: 40, apply: false },
        diff: {
          open: `${r.diff.open_before} -> ${r.diff.open_after}`,
          vias: r.diff.vias_after,
          length_mm: r.diff.length_after_mm,
          changed_nets: r.diff.changed_net_count,
          sha256: r.sha256.slice(0, 12),
        },
      },
    });
    return res;
  }

  async function stepDrc(target = 'active') {
    store.state.demoStep = 3;
    store.addMessage({
      role: 'user',
      text: 'Run DRC and explain any errors, warnings, and rules not covered.',
    });
    const drcRes = await commands.run('run_drc', { target });
    if (!drcRes.ok) {
      store.addMessage({ role: 'designer', text: `DRC failed: ${drcRes.error}`, tool: 'run_drc' });
      return drcRes;
    }
    const expRes = await commands.run('explain_issue', { focus: true });
    const drc = drcRes.result;
    const exp = expRes.ok ? expRes.result : null;
    const detail = exp?.title
      ? ` Top item: ${exp.title} — ${exp.explanation} Recommended action: ${exp.recommended_action}`
      : '';
    store.addMessage({
      role: 'designer',
      tool: 'run_drc · explain_issue',
      badge: drc.passed ? `PASS · ${drc.warning_count} warn` : `${drc.error_count} err · ${drc.warning_count} warn`,
      text: `${explainDrcSummary(drc)}${detail}`,
      trace: {
        call: 'run_drc',
        result: {
          passed: drc.passed,
          errors: drc.error_count,
          warnings: drc.warning_count,
          unconnected: drc.unconnected_count,
          unsupported_rules: drc.unsupported_rules,
        },
      },
    });
    return drcRes;
  }

  async function stepApply() {
    const cur = store.current();
    if (!cur || !store.state.proposal) return;
    store.state.demoStep = 4;
    store.addMessage({
      role: 'user',
      text: `Looks good — apply the proposal on top of revision ${cur.revision}.`,
    });
    const res = await commands.run('apply_proposal', { base_revision: cur.revision });
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Could not apply proposal: ${res.error}`, tool: 'apply_proposal' });
      return res;
    }
    const r = res.result;
    store.addMessage({
      role: 'designer',
      tool: 'apply_proposal',
      badge: `Rev ${r.revision}`,
      text: `Applied as Revision ${r.revision} (undoable in one step). ${r.drc_summary} You can now export the routed board or generate RS-274X Gerbers + Excellon drill files.`,
      trace: { call: 'apply_proposal', args: { base_revision: cur.revision }, revision: r.revision },
    });
    return res;
  }

  async function stepFab() {
    store.state.demoStep = 5;
    store.addMessage({
      role: 'user',
      text: 'Generate Gerber copper, mask, outline, and Excellon drill files for this board.',
    });
    const res = await commands.run('export_files', { kind: 'manifest', target: 'current' });
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Fabrication export failed: ${res.error}`, tool: 'export_files' });
      return res;
    }
    const m = res.result.manifest;
    const names = m.files.map((f) => f.name).join(', ');
    const zoneNote = m.has_unfilled_zones
      ? ' Because this board has copper pours, refill zones in KiCad before sending to production.'
      : '';
    store.addMessage({
      role: 'designer',
      tool: 'export_files',
      badge: `${m.files.length} files · ${m.total_holes} holes`,
      text: `Generated ${m.files.length} fabrication files (${names}) for ${m.width_mm} × ${m.height_mm} mm (${m.layer_count} layers, ${m.total_holes} drilled holes).${zoneNote} Open the Export tab to inspect or download each layer.`,
      trace: { call: 'export_files', args: { kind: 'manifest' }, manifest: m },
    });
    return res;
  }

  /**
   * Handles a plain-English user prompt in the Designer chat bar by mapping it to real MCP commands.
   */
  async function handleUserPrompt(raw) {
    const q = String(raw || '').trim();
    if (!q) return;
    const low = q.toLowerCase();

    if (/\b(ecc83|sonde|pic|dsn)\b/.test(low) && /\b(load|open|switch|demo)\b/.test(low)) {
      let id = 'sonde_xilinx';
      if (low.includes('ecc83') && low.includes('dsn')) id = 'ecc83-dsn';
      else if (low.includes('ecc83')) id = 'ecc83';
      else if (low.includes('pic')) id = 'pic_programmer';
      else if (low.includes('dsn')) id = 'sonde_xilinx-dsn';
      return stepLoad(id);
    }
    if (/\b(route|autoroute)\b/.test(low)) {
      return stepRoute(low.includes('server') ? 'server' : store.state.enginePref);
    }
    if (/\b(apply|approve|commit|accept)\b/.test(low)) {
      if (store.state.proposal) return stepApply();
      store.addMessage({ role: 'user', text: q });
      store.addMessage({ role: 'designer', text: 'There is no pending proposal right now. Run routing first.' });
      return;
    }
    if (/\b(discard|reject|cancel proposal)\b/.test(low)) {
      store.addMessage({ role: 'user', text: q });
      const res = await commands.run('discard_proposal', {});
      store.addMessage({
        role: 'designer',
        tool: 'discard_proposal',
        text: res.ok && res.result.discarded ? 'Discarded the pending routing proposal.' : 'No pending proposal to discard.',
      });
      return;
    }
    if (/\b(this|selected|explain|highlight)\b/.test(low) || /\bnet\s+[A-Za-z0-9_/+.-]+/i.test(q)) {
      store.addMessage({ role: 'user', text: q });
      const sel = store.state.selection;
      const netMatch = q.match(/\bnet\s+([A-Za-z0-9_/+.-]+)/i) || q.match(/\bhighlight\s+([A-Za-z0-9_/+.-]+)/i);
      const args = netMatch
        ? { net: netMatch[1], focus: true }
        : sel?.kind === 'issue'
          ? { issue_id: sel.id, focus: true }
          : sel?.net
            ? { net: sel.net, focus: true }
            : { focus: true };
      const res = await commands.run('explain_issue', args);
      store.addMessage({
        role: 'designer',
        tool: 'explain_issue',
        text: res.ok ? res.result.explanation : res.error,
        trace: res.ok ? { call: 'explain_issue', args, result: res.result } : undefined,
      });
      return;
    }
    if (/\b(drc|check|verify|error|warning)\b/.test(low)) {
      return stepDrc('active');
    }
    if (/\b(gerber|drill|excellon|fab|export)\b/.test(low)) {
      return stepFab();
    }
    if (/\b(undo)\b/.test(low)) {
      store.addMessage({ role: 'user', text: q });
      const res = await commands.run('undo', {});
      store.addMessage({
        role: 'designer',
        tool: 'undo',
        text: res.ok ? `Stepped back to Revision ${res.result.revision} (${res.result.label}).` : res.error,
      });
      return;
    }
    if (/\b(redo)\b/.test(low)) {
      store.addMessage({ role: 'user', text: q });
      const res = await commands.run('redo', {});
      store.addMessage({
        role: 'designer',
        tool: 'redo',
        text: res.ok ? `Restored Revision ${res.result.revision} (${res.result.label}).` : res.error,
      });
      return;
    }
    if (/\b(fit|reset view)\b/.test(low)) {
      store.addMessage({ role: 'user', text: q });
      await commands.run('set_view', { fit: true, highlight_net: '', highlight_component: '', focus_issue: '' });
      store.addMessage({ role: 'designer', tool: 'set_view', text: 'Reset the 2D camera to fit the entire board.' });
      return;
    }

    // Default: explain current board status and suggest next actions
    store.addMessage({ role: 'user', text: q });
    const st = await commands.run('get_board_state', {});
    store.addMessage({
      role: 'designer',
      tool: 'get_board_state',
      text: st.ok
        ? `${st.result.summary} Try "route", "check DRC", "explain this", "export Gerbers", "load ecc83", or connect your own AI agent via Connect → MCP.`
        : st.error,
    });
  }

  return {
    guidedNextPrompt,
    stepLoad,
    stepRoute,
    stepDrc,
    stepApply,
    stepFab,
    handleUserPrompt,
  };
}
