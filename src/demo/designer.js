// SPDX-License-Identifier: GPL-3.0-only
// Interactive AI Designer walkthrough & command interpreter for BoardLab (Steps 1 & 2).
// Runs REAL commands through commands.run() — zero faked numbers or canned results.

import { DEMO_BOARDS } from '../api/schema.js';
import { displayPcbText, explainDrcSummary, fabricationWarning } from '../doc/explain.js';

export function createDesigner({ store, commands }) {
  function demoTitle(id) {
    return DEMO_BOARDS.find((d) => d.id === id)?.label || id;
  }

  function guidedNextPrompt() {
    const proj = store.currentProject();
    const cur = store.current();
    const prop = store.state.proposal;

    // --- Step 2 Zigbee Dongle guided flow ---
    if (proj) {
      const erc = proj.erc;
      const hasUartConflict =
        erc &&
        erc.issues.some((i) => i.code === 'output_conflict' && /UART/i.test(i.net || ''));

      if (store.state.viewMode === 'blocks' && !cur && hasUartConflict && store.state.demoStep < 2) {
        return {
          label: '2. Inspect schematic & run ERC',
          action: () => stepCheckErc(),
        };
      }
      if (hasUartConflict) {
        return {
          label: '3. Fix UART TX↔TX conflict (1-step undoable)',
          action: () => stepFixUart(),
        };
      }
      if (erc && !erc.passed) {
        return {
          label: `Review ${erc.error_count} schematic ERC error(s)`,
          action: () => stepCheckErc(),
        };
      }
      if (!cur || proj.stale?.pcb) {
        return {
          label: cur ? 'Recompile updated schematic to PCB' : '4. Compile schematic → KiCad 9 PCB',
          action: () => stepCompilePcb(),
        };
      }
      if (prop) {
        if (store.state.demoStep < 7) {
          return {
            label: '6. Run DRC & apply routed PCB',
            action: () => stepDrcAndApply(),
          };
        }
        return {
          label: `Apply proposal as Rev ${cur.revision + 1}`,
          action: () => stepApply(),
        };
      }
      if (cur.inspect.stats.open_connections > 0) {
        return {
          label: proj.requirements?.usb_connector ? '5. Autoroute Zigbee PCB locally in WASM' : '5. Autoroute PCB locally in WASM',
          action: () => stepRoute(store.state.enginePref),
        };
      }
      if (!store.state.fabCache) {
        return {
          label: '7. Export RS-274X Gerbers & drill file',
          action: () => stepFab(),
        };
      }
      // Only the demo has a connector to swap. A board made from scratch is done here.
      if (!proj.requirements?.usb_connector) {
        return { label: '7. Export RS-274X Gerbers & drill file', action: () => stepFab() };
      }
      const altUsb = proj.requirements?.usb_connector?.value === 'USB-C' ? 'USB-A' : 'USB-C';
      return {
        label: `Try live swap: ${proj.requirements?.usb_connector?.value} → ${altUsb}`,
        action: () => stepSwapUsb(altUsb),
      };
    }

    // --- Step 1 standalone KiCad / Specctra DSN flow ---
    if (!cur) {
      return {
        label: '1. Start "I want a Zigbee dongle"',
        action: () => stepStartZigbee(),
      };
    }
    if (prop) {
      if (store.state.demoStep < 3) {
        return {
          label: '3. Run DRC & explain results',
          action: () => stepDrc('proposal'),
        };
      }
      return {
        label: `4. Apply proposal as Rev ${cur.revision + 1}`,
        action: () => stepApply(),
      };
    }
    if (cur.revision === 1 && cur.inspect.stats.open_connections > 0) {
      return {
        label: '2. Autoroute locally in WASM',
        action: () => stepRoute(store.state.enginePref),
      };
    }
    if (!store.state.fabCache) {
      return {
        label: '5. Export Gerbers & Excellon drill',
        action: () => stepFab(),
      };
    }
    return {
      label: 'Try Zigbee 3.0 Dongle (Step 2 workflow)',
      action: () => stepStartZigbee(),
    };
  }

  async function stepStartZigbee({ usbConnector = 'USB-C', injectUartConflict = true } = {}) {
    store.state.demoId = 'zigbee_dongle';
    store.state.demoStep = 1;
    store.addMessage({
      role: 'user',
      text: 'I want a Zigbee dongle.',
    });
    const res = await commands.run('load_project', {
      preset: 'zigbee_dongle',
      usb_connector: usbConnector,
      inject_uart_conflict: injectUartConflict,
    });
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Could not create project: ${res.error}`, tool: 'load_project' });
      return res;
    }
    const st = res.result.status;
    store.addMessage({
      role: 'designer',
      tool: 'load_project · project_status',
      badge: `Rev ${res.result.revision} · ${st.blocks.length} blocks`,
      text:
        `Drafted ${st.name} (${st.board_mm.width} × ${st.board_mm.height} mm, 2-layer): ` +
        `${st.requirements.confirmed.length} confirmed requirements, ${st.requirements.assumed.length} assumed defaults, and ` +
        `${st.requirements.open.length} open question (${st.requirements.open[0]?.label || 'none'}). ` +
        `Bound ${st.schematic.symbol_count} curated LCSC/JLCPCB parts (~$${st.cost_5x_usd.bom_per_board_usd.toFixed(2)}/board BOM at qty 5; read-only). ` +
        `Try toggling USB-C ↔ USB-A in Parts or inspect the Schematic + ERC next.`,
      trace: {
        call: 'load_project',
        requirements: {
          confirmed: st.requirements.confirmed.map((r) => `${r.key}=${r.value}`),
          assumed: st.requirements.assumed.map((r) => `${r.key}=${r.value}`),
          open: st.requirements.open.map((r) => r.key),
        },
        cost_5x_usd: st.cost_5x_usd,
      },
    });
    return res;
  }

  async function stepSwapUsb(targetUsb) {
    store.addMessage({
      role: 'user',
      text: `Switch the USB connector requirement to ${targetUsb} and show me the exact impact.`,
    });
    const res = await commands.run('set_requirement', {
      key: 'usb_connector',
      value: targetUsb,
      status: 'confirmed',
    });
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Requirement update failed: ${res.error}`, tool: 'set_requirement' });
      return res;
    }
    const imp = res.result.impact;
    store.addMessage({
      role: 'designer',
      tool: 'set_requirement',
      badge: `Rev ${res.result.revision} · ${targetUsb}`,
      text: imp.summary,
      trace: { call: 'set_requirement', args: { key: 'usb_connector', value: targetUsb }, impact: imp },
    });
    return res;
  }

  async function stepCheckErc() {
    store.state.demoStep = 2;
    store.addMessage({
      role: 'user',
      text: 'Open the schematic and run Electrical Rules Check (ERC).',
    });
    await commands.run('set_view', { mode: 'schematic', fit: true });
    const res = await commands.run('check_schematic', {});
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `ERC failed: ${res.error}`, tool: 'check_schematic' });
      return res;
    }
    const erc = res.result;
    let extra = '';
    if (erc.issues.length > 0) {
      const exp = await commands.run('explain_issue', { issue_id: erc.issues[0].id, focus: true });
      if (exp.ok && exp.result?.explanation) {
        extra = ` Highlighted ${exp.result.id}: ${exp.result.explanation} Fix: ${exp.result.recommended_action}`;
      }
    }
    store.addMessage({
      role: 'designer',
      tool: 'check_schematic · explain_issue',
      badge: erc.passed ? 'ERC PASS' : `ERC ${erc.error_count} err · ${erc.warning_count} warn`,
      text: `${erc.summary}${extra}`,
      trace: {
        call: 'check_schematic',
        passed: erc.passed,
        issues: erc.issues.map((i) => ({ id: i.id, code: i.code, title: i.title })),
        unsupported_rules: erc.unsupported_rules,
      },
    });
    return res;
  }

  async function stepFixUart() {
    store.state.demoStep = 3;
    store.addMessage({
      role: 'user',
      text: 'Fix the UART TX↔TX / RX↔RX wiring mistake in one undoable step and re-verify ERC.',
    });
    const res = await commands.run('connect_pins', {
      wires: [
        { net: 'UART_HOST_TX', pins: ['U1.5', 'U3.4'], replace: true },
        { net: 'UART_HOST_RX', pins: ['U3.3', 'U1.6'], replace: true },
      ],
    });
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Fix failed: ${res.error}`, tool: 'connect_pins' });
      return res;
    }
    await commands.run('set_view', { mode: 'schematic', focus_issue: '', highlight_net: 'UART_HOST_TX', fit: true });
    const erc = res.result.erc;
    store.addMessage({
      role: 'designer',
      tool: 'connect_pins',
      badge: `Rev ${res.result.revision} · ERC ${erc.passed ? 'PASS' : `${erc.error_count} err`}`,
      text:
        `Crossed CP2102N TXD (U1.5) → Zigbee RXD (U3.4) and Zigbee TXD (U3.3) → CP2102N RXD (U1.6) in Revision ${res.result.revision} (undoable in 1 step). ` +
        `${res.result.erc_summary} Ready to compile to a 2-layer KiCad 9 PCB.`,
      trace: {
        call: 'connect_pins',
        revision: res.result.revision,
        erc: { passed: erc.passed, errors: erc.error_count, warnings: erc.warning_count },
      },
    });
    return res;
  }

  async function stepCompilePcb() {
    store.state.demoStep = 4;
    store.addMessage({
      role: 'user',
      text: 'Compile the verified schematic and RF antenna keepout into a real 2-layer KiCad PCB.',
    });
    const res = await commands.run('compile_to_pcb', {});
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Compilation blocked: ${res.error}`, tool: 'compile_to_pcb' });
      return res;
    }
    const r = res.result;
    store.addMessage({
      role: 'designer',
      tool: 'compile_to_pcb',
      badge: `Rev ${r.revision} · ${r.compile_summary.footprints} parts`,
      text:
        `Compiled ${r.filename} + ${r.pro_filename} (${r.compile_summary.board_mm.width} × ${r.compile_summary.board_mm.height} mm, ` +
        `${r.compile_summary.footprints} footprints, ${r.compile_summary.nets} nets, ${r.compile_summary.keepout_zones} RF antenna keepout zone) in ${r.ms} ms. ` +
        `${r.board.stats.open_connections} open connections are ready to autoroute locally in WebAssembly.`,
      trace: { call: 'compile_to_pcb', summary: r.compile_summary, stats: r.board.stats },
    });
    return res;
  }

  async function stepDrcAndApply() {
    await stepDrc('proposal');
    store.state.demoStep = 7;
    return stepApply();
  }

  async function stepLoad(demoId) {
    if (demoId === 'zigbee_dongle') return stepStartZigbee();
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
    store.state.demoStep = 5;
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

  async function stepReroute(text, args = {}) {
    store.addMessage({ role: 'user', text });
    const res = await commands.run('reroute_selection', args);
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: res.error, tool: 'reroute_selection' });
      return res;
    }
    const r = res.result;
    store.addMessage({
      role: 'designer',
      tool: 'reroute_selection',
      badge: `Proposal · DRC ${r.drc.error_count} err`,
      text: `${r.explanation} The new copper is marked on the PCB. Apply the proposal, discard it, or ask for another change.`,
      trace: { call: 'reroute_selection', args, rerouted: r.rerouted },
    });
    return res;
  }

  // "move this away from the antenna" → what to avoid and, if given, how far
  function rerouteArgs(q) {
    const args = /\bshort(er|en|est)?\b/i.test(q) ? { goal: 'shorter' } : {};
    const avoid = q.match(/\b(?:away from|avoid(?:ing)?|clear of|around)\s+(?:the\s+)?(.+)/i)?.[1];
    if (avoid) {
      const refs = new Set((store.active()?.inspect.pads || []).map((p) => p.comp_ref));
      const named = avoid.split(/[^A-Za-z0-9_]+/).map((w) => w.toUpperCase()).filter((w) => refs.has(w));
      args.avoid = named.length ? [...new Set(named)] : /\b(antenna|keep-?outs?)\b/i.test(avoid) ? ['keepouts'] : [avoid.replace(/[.!?]+$/, '')];
      const mm = q.match(/(\d+(?:\.\d+)?)\s*mm\b/i);
      if (mm) args.margin_mm = Number(mm[1]);
    }
    return args;
  }

  async function stepDrc(target = 'active') {
    store.state.demoStep = 6;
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
    const rev = store.currentRev();
    if (!rev || !store.state.proposal) return;
    store.state.demoStep = 7;
    store.addMessage({
      role: 'user',
      text: `Looks good — apply the proposal on top of revision ${rev.revision}.`,
    });
    const res = await commands.run('apply_proposal', { base_revision: rev.revision, sha256: store.state.proposal.sha256 });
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
      trace: { call: 'apply_proposal', args: { base_revision: rev.revision }, revision: r.revision },
    });
    return res;
  }

  async function stepFab() {
    store.state.demoStep = 8;
    store.addMessage({
      role: 'user',
      text: 'Generate Gerber copper, mask, outline, and Excellon drill files for this board.',
    });
    const res = await commands.run('export_files', { kind: 'manifest', target: 'current' });
    if (!res.ok) {
      store.addMessage({ role: 'designer', text: `Fabrication export failed: ${res.error}`, tool: 'export_files' });
      return res;
    }
    const { manifest: m, open_connections } = res.result;
    const names = m.files.map((f) => f.name).join(', ');
    const warning = fabricationWarning(open_connections, m.has_unfilled_zones) ||
      (m.has_unfilled_zones ? 'Refill copper zones in KiCad before sending to production.' : '');
    store.addMessage({
      role: 'designer',
      tool: 'export_files',
      badge: `${m.files.length} files · ${m.total_holes} holes`,
      text: `${warning ? warning + ' ' : ''}Generated ${m.files.length} fabrication files (${names}) for ${m.width_mm} × ${m.height_mm} mm (${m.layer_count} layers, ${m.total_holes} drilled holes). Open the Export tab to inspect or download each layer.`,
      trace: { call: 'export_files', args: { kind: 'manifest' }, open_connections, manifest: m },
    });
    return res;
  }

  /**
   * Handles plain-English user prompts by invoking real BoardLab MCP commands.
   */
  async function handleUserPrompt(raw) {
    const q = String(raw || '').trim();
    if (!q) return;
    const low = q.toLowerCase();

    const marked = store.state.viewMode === 'pcb' && store.state.selection?.tracks;
    if (
      /\bre-?rout(e|ed|ing)\b/.test(low) ||
      (marked && /\b(shorter|shorten|away from|avoid|rebuild|redo (this|these|it)|route (this|these|it))\b/.test(low))
    ) {
      return stepReroute(q, rerouteArgs(q));
    }
    if (/\bzigbee\b/.test(low) && /\b(want|build|new|start|create|make|dongle)\b/.test(low)) {
      return stepStartZigbee({ usbConnector: /\busb-?a\b/.test(low) ? 'USB-A' : 'USB-C' });
    }
    if (/\busb-?a\b/.test(low) && /\b(swap|switch|use|change|instead)\b/.test(low)) {
      return stepSwapUsb('USB-A');
    }
    if (/\busb-?c\b/.test(low) && /\b(swap|switch|use|change|instead)\b/.test(low)) {
      return stepSwapUsb('USB-C');
    }
    if (/\b(fix|swap|cross)\b/.test(low) && /\b(uart|tx|rx|erc|conflict)\b/.test(low)) {
      return stepFixUart();
    }
    if (/\b(erc|schematic check|check schematic)\b/.test(low)) {
      return stepCheckErc();
    }
    if (/\b(compile|to pcb|generate pcb|build pcb)\b/.test(low)) {
      return stepCompilePcb();
    }
    if (/\b(cost|bom|price|budget)\b/.test(low)) {
      store.addMessage({ role: 'user', text: q });
      const res = await commands.run('estimate_cost', { quantity: store.state.costQty || 5 });
      if (!res.ok) {
        store.addMessage({ role: 'designer', text: res.error, tool: 'estimate_cost' });
        return;
      }
      const c = res.result;
      store.addMessage({
        role: 'designer',
        tool: 'estimate_cost',
        badge: `${c.quantity}× · $${c.total_batch_usd.toFixed(2)}`,
        text:
          `Read-only estimate for ${c.quantity} boards (${c.board_mm.width} × ${c.board_mm.height} mm, ${c.board_mm.layers}L): ` +
          `BOM $${c.bom_per_board_usd.toFixed(2)}/board ($${c.bom_batch_usd.toFixed(2)} total) + bare PCB $${c.pcb_bare_batch_usd.toFixed(2)} ` +
          `= $${c.total_batch_usd.toFixed(2)} ($${c.total_per_board_usd.toFixed(2)}/board). ${c.extended_feeder_note} ${c.cost_disclaimer}`,
        trace: { call: 'estimate_cost', result: c },
      });
      return;
    }
    if (/\b(search|find|parts|lcsc|jlc)\b/.test(low)) {
      const term = q.replace(/^(search|find|show|list)\s+(parts|lcsc|jlc)?\s*/i, '').trim();
      store.addMessage({ role: 'user', text: q });
      const res = await commands.run('search_parts', { query: term, quantity: store.state.costQty || 5 });
      if (res.ok) {
        const list = res.result.parts.slice(0, 5).map((p) => `${p.lcsc} ${p.mpn} ($${p.unit_price_at_qty_usd}, ${p.jlc_type}, stock ${p.stock.toLocaleString()})`);
        store.addMessage({
          role: 'designer',
          tool: 'search_parts',
          badge: `${res.result.total_matches} parts · read-only`,
          text: list.length
            ? `Matches (${res.result.provider}): ${list.join(' · ')}. ${res.result.stock_disclaimer}`
            : `No catalog matches for "${term}".`,
          trace: { call: 'search_parts', query: term, matches: res.result.total_matches },
        });
      }
      return;
    }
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
      if (!netMatch && sel?.kind === 'block') {
        const blk = store.currentProject()?.blocks?.find((b) => b.id === sel.id);
        store.addMessage({
          role: 'designer',
          tool: 'get_selection · project_status',
          text: blk
            ? `Block "${blk.name}": ${blk.role}. Satisfies requirements [${(blk.requirements || []).join(', ')}] and contains components [${(blk.refs || []).join(', ')}].`
            : sel.label,
        });
        return;
      }
      if (!netMatch && sel?.kind === 'component') {
        store.addMessage({
          role: 'designer', tool: 'get_selection',
          text: [sel.label, sel.package, sel.side, `${sel.point_mm.join(', ')} mm`, `${sel.rotation_deg}°`].filter(Boolean).join(' · '),
        });
        return;
      }
      if (!netMatch && sel?.kind === 'symbol') {
        const proj = store.currentProject();
        const sym = proj?.schematic?.symbols?.find((s) => s.ref === sel.ref);
        const relNets = (proj?.schematic?.nets || [])
          .filter((n) => n.pins.some((p) => p.startsWith(`${sel.ref}.`)))
          .map((n) => n.name);
        store.addMessage({
          role: 'designer',
          tool: 'get_selection · project_status',
          text: sym
            ? `Component ${sym.ref} (${sym.value}, footprint ${sym.footprint_id}) belongs to block ${sym.block_id || 'unassigned'} and connects to nets [${relNets.join(', ')}].`
            : sel.label,
        });
        return;
      }
      // Accept the displayed KiCad spelling, but always call the tool with the real name.
      let net = netMatch?.[1];
      if (net && store.state.viewMode === 'pcb') {
        const nets = store.active()?.inspect.nets || [];
        if (!nets.some(n => n.name === net)) net = nets.find(n => displayPcbText(n.name) === net)?.name ?? net;
      }
      const args = netMatch
        ? { net, focus: true }
        : sel?.kind === 'issue' || sel?.kind === 'erc_issue'
          ? { issue_id: sel.id, focus: true }
          : sel?.net
            ? { net: sel.net, focus: true }
            : { focus: true };
      const res = await commands.run('explain_issue', args);
      store.addMessage({
        role: 'designer',
        tool: 'explain_issue',
        text: res.ok ? `${res.result.id ? res.result.id + ' · ' : ''}${res.result.explanation}` : res.error,
        trace: res.ok ? { call: 'explain_issue', args, result: res.result } : undefined,
      });
      return;
    }
    if (/\b(drc|check|verify|error|warning)\b/.test(low)) {
      if (!store.current() && store.currentProject()) return stepCheckErc();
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
    if (/\b(blocks|schematic|pcb)\b/.test(low) && /\b(show|view|open|switch)\b/.test(low)) {
      const m = low.includes('blocks') ? 'blocks' : low.includes('schematic') ? 'schematic' : 'pcb';
      store.addMessage({ role: 'user', text: q });
      await commands.run('set_view', { mode: m, fit: true });
      store.addMessage({ role: 'designer', tool: 'set_view', text: `Switched canvas to ${m} view.` });
      return;
    }

    store.addMessage({ role: 'user', text: q });
    const st = await commands.run('get_board_state', {});
    store.addMessage({
      role: 'designer',
      tool: 'get_board_state',
      text: st.ok
        ? `${st.result.summary} Try "switch to USB-A", "check ERC", "fix UART", "compile PCB", "route", "estimate cost", or "export Gerbers".`
        : st.error,
    });
  }

  return {
    guidedNextPrompt,
    stepStartZigbee,
    stepSwapUsb,
    stepCheckErc,
    stepFixUart,
    stepCompilePcb,
    stepDrcAndApply,
    stepLoad,
    stepRoute,
    stepReroute,
    stepDrc,
    stepApply,
    stepFab,
    handleUserPrompt,
  };
}
