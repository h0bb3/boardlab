// SPDX-License-Identifier: GPL-3.0-only
// BoardLab main browser application controller (Steps 1 & 2).

import { activity, createBridge, relayUrl } from './api/bridge.js';
import { createCommands, triggerDownload } from './api/commands.js';
import { DEMO_BOARDS, TOOLS } from './api/schema.js';
import { createDesigner } from './demo/designer.js';
import { explainDrcSummary, fmtMm } from './doc/explain.js';
import { createStore } from './doc/state.js';
import { explainErcSummary } from './eda/erc.js';
import { estimateProjectCost, searchParts } from './eda/library.js';
import { createRouterClient } from './router/client.js';
import { toggleTheme } from './theme.js';
import { createBoard2D } from './view/board2d.js';
import { createSchematic2D } from './view/schematic2d.js';

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const params = new URLSearchParams(location.search);
const isTestMode = params.has('test');
const store = createStore();
const routerClient = createRouterClient();
let activeTab = 'designer';
let partQuery = '';
let partCategory = '';
let toastTimer = null;
let activityTimer = null;

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2800);
}

const board2d = createBoard2D($('board-canvas'), {
  onHover([x, y]) {
    if (store.state.viewMode === 'pcb') {
      $('coords-pill').textContent = `${x.toFixed(2)}, ${y.toFixed(2)} mm`;
    }
  },
  onSelect(hit) {
    store.setSelection(hit);
    const entry = store.active('active');
    if (hit?.net) {
      store.setView({
        highlight_net: hit.net,
        focus_issue: hit.kind === 'issue' ? hit.id : '',
      });
    } else if (!hit) {
      store.setView({ highlight_net: '', highlight_component: '', focus_issue: '' });
    }
    if (entry) board2d.setData(entry.inspect, entry.drc, store.state.view, hit);
  },
});

const schematic2d = createSchematic2D($('schematic-canvas'), {
  onHover([gx, gy]) {
    if (store.state.viewMode !== 'pcb') {
      $('coords-pill').textContent = `grid ${gx.toFixed(1)}, ${gy.toFixed(1)}`;
    }
  },
  onSelect(hit) {
    store.setSelection(hit);
    if (hit?.kind === 'erc_issue') {
      store.setView({ focus_issue: hit.id, highlight_net: hit.net || '' });
    } else if (hit?.kind === 'symbol') {
      store.setView({ highlight_component: hit.ref, focus_issue: '' });
    } else if (!hit) {
      store.setView({ highlight_net: '', highlight_component: '', focus_issue: '' });
    }
    schematic2d.setData(store.currentProject(), store.state.viewMode, store.state.view, hit);
  },
});

const commands = createCommands({ store, routerClient, board2d, schematic2d });
const designer = createDesigner({ store, commands });

const bridge = createBridge({
  run: commands.run,
  tools: TOOLS,
  url: relayUrl(),
  keySuffix: isTestMode ? '.test' : '',
  onChange(b) {
    renderBridgeState(b);
    if (!$('modal-backdrop').hidden && $('modal-dialog').dataset.mode === 'connect') {
      renderConnectModal();
    }
  },
  onToolEvent({ name, answer, ms }) {
    store.addMessage({
      role: 'designer',
      tool: `MCP · ${name}`,
      badge: `${answer?.ok ? 'OK' : 'ERR'} · ${ms} ms`,
      text: answer?.ok
        ? `External MCP client ran ${name}.`
        : `External MCP client call ${name} refused: ${answer?.error}`,
    });
  },
});

// Expose window.boardlab for console scripting and automated E2E tests (CoreCAD pattern)
window.boardlab = {
  run: commands.run,
  tools: TOOLS,
  state: () => store.state,
  bridge: () => bridge.state(),
  connectBridge: () => bridge.connect(),
  disconnectBridge: () => bridge.disconnect(),
};

// Populate project/demo selector
const demoSelect = $('demo-select');
for (const d of DEMO_BOARDS) {
  const opt = document.createElement('option');
  opt.value = d.id;
  opt.textContent = d.label;
  demoSelect.appendChild(opt);
}
demoSelect.value = store.state.demoId;

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.panel-tabs [role="tab"]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
  });
  for (const name of ['designer', 'parts', 'checks', 'route', 'export']) {
    $(`tab-${name}`).hidden = name !== tab;
  }
}

document.querySelectorAll('.panel-tabs [role="tab"]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

function renderBridgeState(b = bridge.state()) {
  const btn = $('connect-btn');
  btn.classList.toggle('on', b.status === 'on');
  btn.classList.toggle('off', b.status !== 'on');
  btn.querySelector('span').textContent = b.status === 'on' ? (b.busy > 0 ? 'Agent working' : 'MCP Live') : 'Connect';

  const act = activity(b);
  const banner = $('agent-banner');
  clearTimeout(activityTimer);
  if (act) {
    $('agent-banner-text').textContent = act.text;
    banner.hidden = false;
    if (act.until) {
      activityTimer = setTimeout(() => renderBridgeState(), Math.max(250, act.until - Date.now() + 50));
    }
  } else {
    banner.hidden = true;
  }
}

function renderPartsTab(proj, s) {
  const emptyCard = $('parts-empty-card');
  const content = $('parts-project-content');
  if (!proj) {
    emptyCard.hidden = false;
    content.hidden = true;
    return;
  }
  emptyCard.hidden = true;
  content.hidden = false;

  // USB-C / USB-A live toggle
  const usbVal = proj.requirements?.usb_connector?.value || 'USB-C';
  $('swap-usbc-btn').setAttribute('aria-pressed', String(usbVal === 'USB-C'));
  $('swap-usba-btn').setAttribute('aria-pressed', String(usbVal === 'USB-A'));
  $('swap-usbc-btn').disabled = s.busy;
  $('swap-usba-btn').disabled = s.busy;

  // Requirements list (confirmed / assumed / open)
  const reqs = Object.values(proj.requirements || {});
  $('req-list').innerHTML = reqs
    .map(
      (r) =>
        `<div class="req-row"><div class="req-row-main"><strong>${escapeHtml(r.label)}: ${escapeHtml(
          r.value || 'Unanswered'
        )}</strong><span>${escapeHtml(r.note)}</span></div>` +
        `<span class="req-badge ${escapeHtml(r.status)}">${escapeHtml(r.status)}</span></div>`
    )
    .join('');

  // Latest impact banner
  const impBox = $('impact-box');
  if (s.lastImpact?.summary) {
    impBox.hidden = false;
    impBox.textContent = s.lastImpact.summary;
  } else {
    impBox.hidden = true;
  }

  // Catalog search results (read-only LCSC/JLCPCB)
  const res = searchParts({ query: partQuery, category: partCategory, quantity: s.costQty, limit: 12 });
  const symbols = proj.schematic?.symbols || [];
  $('catalog-list').innerHTML = res.parts.length
    ? res.parts
        .map((p) => {
          // Find best compatible symbol ref in current schematic (prefer already-bound part_id, avoid hijacking CC pull-downs)
          const matchSym =
            symbols.find((sy) => sy.part_id === p.id) ||
            symbols.find((sy) => sy.symbol_id === p.symbol_id && (p.id === 'res_5k1' || sy.role !== 'usb_cc_pulldown')) ||
            symbols.find((sy) => sy.symbol_id === p.symbol_id) ||
            (p.category === 'usb_connector'
              ? symbols.find((sy) => sy.role === 'usb_connector' || sy.symbol_id === 'usb_c_6p' || sy.symbol_id === 'usb_a_4p')
              : null);
          const isBound = matchSym && matchSym.part_id === p.id;
          const safeRef = matchSym ? escapeHtml(matchSym.ref) : '';
          const bindBtn = matchSym
            ? `<button type="button" class="mini-btn" data-bind-ref="${safeRef}" data-bind-part="${escapeHtml(
                p.id
              )}" ${isBound || s.busy ? 'disabled' : ''}>${isBound ? `Bound (${safeRef})` : `Bind → ${safeRef}`}</button>`
            : '';
          return (
            `<div class="part-card">` +
            `<div class="part-head"><strong>${escapeHtml(p.mpn)} <span class="mono">(${escapeHtml(p.lcsc)})</span></strong>` +
            `<span class="jlc-tag ${p.jlc_type === 'Extended' ? 'extended' : ''}">${escapeHtml(p.jlc_type)}</span></div>` +
            `<div class="part-meta"><span>${escapeHtml(p.title)}</span></div>` +
            `<div class="part-meta"><span class="mono">$${p.unit_price_at_qty_usd.toFixed(3)} ea · Stock ${p.stock.toLocaleString()}</span>` +
            `<div style="display:flex;gap:5px;align-items:center"><a href="${escapeHtml(
              p.datasheet_url
            )}" target="_blank" rel="noopener">LCSC</a>${bindBtn}</div></div>` +
            `</div>`
          );
        })
        .join('')
    : '<p class="hint">No matching catalog entries.</p>';

  // Quantity buttons & BOM cost breakdown
  document.querySelectorAll('[data-qty]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset.qty) === s.costQty));
  });
  const cost = estimateProjectCost(proj, s.costQty);
  $('cost-summary-strip').innerHTML =
    `<div class="kpi"><strong>$${cost.bom_per_board_usd.toFixed(2)}</strong><span>BOM / board</span></div>` +
    `<div class="kpi"><strong>$${cost.pcb_bare_batch_usd.toFixed(2)}</strong><span>PCB (${cost.quantity}×)</span></div>` +
    `<div class="kpi"><strong>$${cost.total_batch_usd.toFixed(2)}</strong><span>Est. batch</span></div>` +
    `<div class="kpi"><strong>${cost.basic_part_lines}/${cost.extended_part_lines}</strong><span>Basic/Ext</span></div>`;

  $('bom-list').innerHTML = cost.bom_lines
    .map(
      (line) =>
        `<div class="bom-row"><div class="bom-row-left"><strong>${escapeHtml(
          line.refs.join(', ')
        )} · ${escapeHtml(line.mpn)} <span class="mono">(${escapeHtml(line.lcsc)})</span></strong>` +
        `<span>${escapeHtml(line.jlc_type)} · ${line.total_qty} pcs @ $${line.unit_usd.toFixed(3)}</span></div>` +
        `<strong class="mono">$${line.batch_usd.toFixed(2)}</strong></div>`
    )
    .join('');

  $('cost-disclaimer').textContent = `${cost.extended_feeder_note} ${cost.cost_disclaimer}`;
}

function renderAll() {
  const s = store.state;
  const rev = store.currentRev();
  const proj = store.currentProject();
  const cur = store.current();
  const act = store.active('active');

  // Header selector sync
  const matchingDemo = DEMO_BOARDS.find((d) => d.id === s.demoId);
  let customOpt = demoSelect.querySelector('option[value="__custom__"]');
  if (cur && !proj && (!matchingDemo || cur.filename !== matchingDemo.filename)) {
    if (!customOpt) {
      customOpt = document.createElement('option');
      customOpt.value = '__custom__';
      demoSelect.appendChild(customOpt);
    }
    customOpt.textContent = `Imported: ${cur.filename}`;
    demoSelect.value = '__custom__';
  } else {
    if (customOpt) customOpt.remove();
    demoSelect.value = s.demoId;
  }

  $('rev-pill').textContent = rev
    ? s.proposal
      ? `Rev ${rev.revision} → Preview`
      : `Rev ${rev.revision}`
    : 'No project';
  $('undo-btn').disabled = s.cursor <= 0 || s.busy;
  $('redo-btn').disabled = s.cursor + 1 >= s.history.length || s.busy;

  // Busy overlay
  $('busy-overlay').hidden = !s.busy;
  $('busy-text').textContent = s.busyLabel || 'Working…';

  // Canvas mode visibility (Blocks / Schematic vs PCB)
  const isPcbMode = s.viewMode === 'pcb';
  $('schematic-canvas').hidden = isPcbMode;
  $('board-canvas').hidden = !isPcbMode;
  $('pcb-layer-chips').hidden = !isPcbMode;

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    const m = btn.dataset.mode;
    btn.setAttribute('aria-pressed', String(s.viewMode === m));
    if ((m === 'blocks' || m === 'schematic') && !proj) btn.disabled = true;
    else if (m === 'pcb' && !act) btn.disabled = true;
    else btn.disabled = false;
  });

  // Schematic / Blocks status chip
  const schChip = $('sch-status-chip');
  if (!isPcbMode && proj) {
    const erc = proj.erc;
    schChip.hidden = false;
    schChip.className = `meta-chip ${erc?.error_count > 0 ? 'err' : erc?.warning_count > 0 ? 'warn' : ''}`;
    schChip.textContent = erc?.passed
      ? `${proj.requirements.usb_connector?.value || 'PCB'} · ERC PASS`
      : `ERC: ${erc?.error_count ?? 0} err`;
  } else {
    schChip.hidden = true;
  }

  // Layer chips (PCB mode)
  document.querySelectorAll('[data-layer]').forEach((btn) => {
    const k = btn.dataset.layer;
    btn.setAttribute('aria-pressed', String(s.view[k] !== false));
  });

  // Measure active canvas immediately after unhiding so first reveal always fits cleanly
  if (isPcbMode) board2d.resize();
  else schematic2d.resize();

  // Stale PCB banner
  const showStale = !!(proj && proj.stale?.pcb && cur && !s.proposal);
  $('stale-banner').hidden = !showStale;

  // Selection pill
  $('selection-pill').textContent = s.selection
    ? `${s.selection.label} ("this")`
    : isPcbMode && act
      ? `${act.inspect.design_name} · tap any pad, trace, via, or DRC ring`
      : proj
        ? `${proj.meta.name} (${s.viewMode}) · tap any block, symbol, or ERC ring`
        : 'No project loaded';

  // Proposal banner + Route tab card
  const prop = s.proposal;
  $('proposal-banner').hidden = !prop || !isPcbMode;
  $('proposal-card').hidden = !prop;
  if (prop) {
    const d = prop.diff;
    $('proposal-title').textContent = `Proposal (${prop.engine.toUpperCase()} · ${Math.round(prop.ms)} ms)`;
    $('proposal-meta').textContent = `Open ${d.open_before} → ${d.open_after} · ${d.vias_after} vias · ${d.length_after_mm} mm · DRC ${prop.drc.error_count} err / ${prop.drc.warning_count} warn`;
    $('proposal-diff-body').innerHTML =
      `<div class="kpi-strip">` +
      `<div class="kpi"><strong>${d.open_before} → ${d.open_after}</strong><span>Open</span></div>` +
      `<div class="kpi"><strong>${d.vias_after}</strong><span>Vias</span></div>` +
      `<div class="kpi"><strong>${d.length_after_mm}</strong><span>Length mm</span></div>` +
      `<div class="kpi"><strong>${d.changed_net_count}</strong><span>Changed nets</span></div>` +
      `</div>` +
      `<p class="hint" style="margin-top:8px">SHA-256: <code>${escapeHtml(prop.sha256.slice(0, 16))}…</code></p>`;
  }

  // KPI strip in Designer tab (adapts smoothly to Blocks/Schematic vs PCB!)
  if (isPcbMode && act) {
    const st = act.inspect.stats;
    $('board-kpi-strip').innerHTML =
      `<div class="kpi"><strong>${st.open_connections}</strong><span>Open</span></div>` +
      `<div class="kpi"><strong>${st.total_vias}</strong><span>Vias</span></div>` +
      `<div class="kpi"><strong>${Math.round(st.total_length_mm)}</strong><span>mm copper</span></div>` +
      `<div class="kpi"><strong>${act.drc.error_count}/${act.drc.warning_count}</strong><span>DRC e/w</span></div>`;
  } else if (proj) {
    const cost5 = estimateProjectCost(proj, s.costQty);
    const erc = proj.erc || { error_count: 0, warning_count: 0 };
    $('board-kpi-strip').innerHTML =
      `<div class="kpi"><strong>${proj.schematic.symbols.length}</strong><span>Parts</span></div>` +
      `<div class="kpi"><strong>${proj.schematic.nets.length}</strong><span>Nets</span></div>` +
      `<div class="kpi"><strong>${erc.error_count}/${erc.warning_count}</strong><span>ERC e/w</span></div>` +
      `<div class="kpi"><strong>$${cost5.bom_per_board_usd.toFixed(2)}</strong><span>BOM/ea</span></div>`;
  } else {
    $('board-kpi-strip').innerHTML = '';
  }

  // Chat log
  const logEl = $('chat-log');
  logEl.innerHTML = s.messages
    .map((m) => {
      const roleLabel = m.role === 'user' ? 'You' : m.tool ? `Designer · ${escapeHtml(m.tool)}` : 'AI Designer';
      const badge = m.badge ? `<span class="msg-badge">${escapeHtml(m.badge)}</span>` : '';
      const trace = m.trace
        ? `<details class="msg-trace"><summary>MCP tool trace</summary><pre class="mono">${escapeHtml(
            JSON.stringify(m.trace, null, 2)
          )}</pre></details>`
        : '';
      return `<article class="msg ${m.role}"><div class="msg-head"><span>${roleLabel}</span>${badge}</div><div>${escapeHtml(
        m.text
      )}</div>${trace}</article>`;
    })
    .join('');
  logEl.scrollTop = logEl.scrollHeight;

  // Guided button
  const next = designer.guidedNextPrompt();
  const gBtn = $('guided-next-btn');
  gBtn.textContent = `${next.label} →`;
  gBtn.disabled = s.busy;

  // Parts tab
  renderPartsTab(proj, s);

  // Checks tab (ERC + DRC unified)
  const erc = proj?.erc || null;
  const ercErrs = erc?.error_count ?? 0;
  const ercWarns = erc?.warning_count ?? 0;
  const drcErrs = act?.drc?.error_count ?? 0;
  const drcWarns = act?.drc?.warning_count ?? 0;
  const totalIssues = ercErrs + ercWarns + drcErrs + drcWarns;
  const checksBadge = $('checks-tab-badge');
  checksBadge.hidden = totalIssues === 0;
  checksBadge.textContent = String(totalIssues);
  checksBadge.classList.toggle('err', ercErrs + drcErrs > 0);

  $('erc-section').hidden = !proj;
  if (proj && erc) {
    const ercSum = $('erc-summary-box');
    ercSum.className = `status-box ${erc.error_count > 0 ? 'err' : erc.warning_count > 0 ? 'warn' : ''}`;
    ercSum.textContent = explainErcSummary(erc);
    const hasUartConflict = erc.issues.some((i) => i.code === 'output_conflict' && /UART/i.test(i.net || ''));
    $('fix-uart-btn').hidden = !hasUartConflict;
    $('fix-uart-btn').disabled = s.busy;

    $('erc-issue-list').innerHTML = erc.issues.length
      ? erc.issues
          .map(
            (iss) =>
              `<button type="button" class="issue-row ${iss.severity}" data-erc-id="${escapeHtml(
                iss.id
              )}"><strong>${escapeHtml(iss.id)} · ${escapeHtml(iss.title)}</strong><small>${escapeHtml(
                iss.rule
              )}${iss.net ? ` · net ${escapeHtml(iss.net)}` : ''}</small></button>`
          )
          .join('')
      : `<div class="section-card"><p class="hint" style="margin:0">Zero errors and zero warnings reported by schematic ERC.</p></div>`;

    const ercDetailBox = $('erc-detail-box');
    if (s.selectedIssueDetail?.kind === 'erc') {
      const d = s.selectedIssueDetail;
      ercDetailBox.hidden = false;
      ercDetailBox.innerHTML =
        `<h3>${escapeHtml(d.id)} · ${escapeHtml(d.title)}</h3>` +
        `<p class="hint" style="margin-bottom:6px">${escapeHtml(d.explanation)}</p>` +
        `<p class="hint" style="margin:0"><strong>Next:</strong> ${escapeHtml(d.recommended_action)}</p>`;
    } else {
      ercDetailBox.hidden = true;
    }

    $('erc-unsupported-list').innerHTML = (erc.unsupported_rules || [])
      .map((u) => `<li>${escapeHtml(u)}</li>`)
      .join('');
  }

  if (act) {
    const sumBox = $('drc-summary-box');
    sumBox.className = `status-box ${act.drc.error_count > 0 ? 'err' : act.drc.warning_count > 0 ? 'warn' : ''}`;
    sumBox.textContent = explainDrcSummary(act.drc);

    const list = $('drc-issue-list');
    list.innerHTML = act.drc.issues.length
      ? act.drc.issues
          .slice(0, 60)
          .map((iss) => {
            const loc = Array.isArray(iss.location_mm)
              ? `(${iss.location_mm[0].toFixed(1)}, ${iss.location_mm[1].toFixed(1)}) mm`
              : '';
            return `<button type="button" class="issue-row ${iss.severity}" data-issue-id="${escapeHtml(
              iss.id
            )}"><strong>${escapeHtml(iss.id)} · ${escapeHtml(iss.title)}</strong><small>${escapeHtml(
              iss.rule
            )} ${escapeHtml(loc)}</small></button>`;
          })
          .join('')
      : `<div class="section-card"><p class="hint" style="margin:0">Zero errors and zero warnings reported by the built-in DRC checker.</p></div>`;

    const detailBox = $('drc-detail-box');
    if (s.selectedIssueDetail && s.selectedIssueDetail.kind !== 'erc') {
      const detail = s.selectedIssueDetail;
      detailBox.hidden = false;
      detailBox.innerHTML =
        `<h3>${escapeHtml(detail.id)} · ${escapeHtml(detail.title)}</h3>` +
        `<p class="hint" style="margin-bottom:6px">${escapeHtml(detail.explanation)}</p>` +
        `<p class="hint" style="margin:0"><strong>Next:</strong> ${escapeHtml(detail.recommended_action)}</p>`;
    } else {
      detailBox.hidden = true;
    }

    $('drc-unsupported-list').innerHTML = (act.drc.unsupported_rules || [])
      .map((u) => `<li>${escapeHtml(u)}</li>`)
      .join('');
  } else {
    $('drc-detail-box').hidden = true;
    $('drc-summary-box').className = 'status-box';
    $('drc-summary-box').textContent = proj
      ? 'Compile the verified schematic to PCB first to run physical DRC.'
      : 'Load a board to run DRC.';
    $('drc-issue-list').innerHTML = '';
    $('drc-unsupported-list').innerHTML = '';
  }

  // Route tab compile card + engine controls
  $('compile-card').hidden = !proj;
  if (proj) {
    const canCompile = proj.erc?.passed;
    $('compile-pcb-btn').disabled = s.busy || !canCompile;
    $('compile-pcb-btn').textContent = cur ? 'Recompile schematic → KiCad 9 PCB' : 'Compile schematic → KiCad 9 PCB';
    $('compile-hint').textContent = canCompile
      ? `ERC passed (0 errors). Compiles ${proj.schematic.symbols.length} bound footprints, ${proj.schematic.nets.length} nets, and RF antenna keepouts into a 2-layer KiCad 9 PCB.`
      : `Fix ${proj.erc?.error_count || 0} schematic ERC error(s) in Checks before compiling to PCB.`;
  }
  if (!s.serverAvailable && s.enginePref === 'server') {
    s.enginePref = 'wasm';
  }
  $('engine-segmented').hidden = !s.serverAvailable;
  $('eng-wasm').setAttribute('aria-pressed', String(s.enginePref === 'wasm'));
  $('eng-server').setAttribute('aria-pressed', String(s.enginePref === 'server'));
  $('server-consent-box').hidden = !s.serverAvailable || s.enginePref !== 'server';
  $('server-consent-chk').checked = s.serverConsent;
  $('server-status-note').textContent = s.serverAvailable
    ? 'Local native multi-threaded router detected on this host.'
    : '';
  $('run-route-btn').disabled =
    s.busy || !cur || (s.enginePref === 'server' && (!s.serverConsent || !s.serverAvailable));

  // Export tab
  const exportNotice = $('export-notice');
  const isDsn = cur?.format === 'dsn';
  if (!cur && proj) {
    exportNotice.hidden = false;
    exportNotice.textContent = 'Compile and autoroute the Zigbee schematic first to export KiCad board and Gerber/Excellon files.';
  } else if (isDsn) {
    exportNotice.hidden = false;
    exportNotice.textContent =
      'Specctra .dsn routing produces a .ses session file. Import the .ses into KiCad (.kicad_pcb) before exporting Gerbers and drill files.';
  } else if (prop) {
    exportNotice.hidden = false;
    exportNotice.textContent = `Export uses approved Revision ${rev.revision}. Apply your pending routing proposal first to export the routed copper.`;
  } else {
    exportNotice.hidden = true;
  }
  $('dl-board-btn').disabled = !cur || s.busy;
  $('gen-fab-btn').disabled = !cur || isDsn || s.busy;
  $('fab-results').hidden = !s.fabCache;
  if (s.fabCache) {
    const m = s.fabCache.manifest;
    $('fab-summary').textContent = `${m.design_name}: ${fmtMm(m.width_mm, 1)} × ${fmtMm(
      m.height_mm,
      1
    )} · ${m.layer_count} layers · ${m.total_holes} drill holes (${Math.round(s.fabCache.ms)} ms in WASM)`;
    $('fab-file-list').innerHTML = s.fabCache.files
      .map(
        (f, idx) =>
          `<div class="file-row"><div class="file-row-meta"><strong>${escapeHtml(
            f.name
          )}</strong><span>${escapeHtml(f.function)} · ${(f.bytes / 1024).toFixed(1)} KiB</span></div>` +
          `<div class="file-row-actions"><button type="button" data-fab-view="${idx}">Inspect</button>` +
          `<button type="button" data-fab-dl="${idx}">Download</button></div></div>`
      )
      .join('');
    $('fab-notes').innerHTML = (m.notes || []).map((n) => `<li>${escapeHtml(n)}</li>`).join('');
  }

  // Status bar
  $('status-text').textContent = s.busy
    ? s.busyLabel
    : s.selection
      ? `${s.selection.label} · Rev ${rev?.revision ?? 0}`
      : isPcbMode && act
        ? `Rev ${rev?.revision ?? 0}${s.proposal ? '→Prev' : ''} · ${act.inspect.design_name} · ${act.inspect.stats.open_connections} open · ${act.inspect.stats.total_vias} vias`
        : proj
          ? `Rev ${rev?.revision ?? 0} · ${proj.meta.name} · ${proj.requirements.usb_connector?.value || ''} · ERC ${proj.erc?.passed ? 'PASS' : `${proj.erc?.error_count} err`}`
          : 'Ready';
  $('engine-badge').textContent = s.serverAvailable ? 'WASM + Server fallback' : 'WASM · offline ready';

  renderBridgeState();
}

function openModal(title, mode, html) {
  $('modal-title').textContent = title;
  $('modal-dialog').dataset.mode = mode;
  $('modal-body').innerHTML = html;
  $('modal-backdrop').hidden = false;
}

function closeModal() {
  $('modal-backdrop').hidden = true;
}

function renderConnectModal() {
  const b = bridge.state();
  const recentHtml = b.recent.length
    ? b.recent
        .slice()
        .reverse()
        .map(
          (r) =>
            `<li><code>${escapeHtml(r.name)}</code> — ${r.ok ? 'OK' : 'Error'} (${r.ms} ms)</li>`
        )
        .join('')
    : '<li>No MCP calls received yet in this session.</li>';

  openModal(
    'Connect your AI agent (MCP)',
    'connect',
    `<p class="hint">Connect Claude, Codex, Cursor, or any Streamable HTTP MCP client directly to this browser tab — identical to CoreCAD. The address contains a 144-bit secret code; treat it like a password.</p>
     <div class="status-box ${b.status === 'error' ? 'warn' : ''}"><strong>Status:</strong> ${escapeHtml(
       b.status
     )} — ${escapeHtml(b.note || 'Not connected')}</div>
     <div class="code-box mono">${escapeHtml(b.address)}</div>
     <div class="btn-row">
       <button type="button" id="m-copy" class="btn-secondary">Copy MCP address</button>
       <button type="button" id="m-rotate" class="btn-ghost">New address</button>
       <button type="button" id="m-toggle" class="btn-primary">${b.wanted ? 'Disconnect' : 'Connect'}</button>
     </div>
     <p class="hint"><strong>Data boundary:</strong> Commands run inside this browser tab (WASM router stays local). Tool arguments, summaries, and PNG previews pass through the relay to your connected MCP client.</p>
     <div><strong>Recent MCP commands (${b.calls} total)</strong><ul class="bullet-list">${recentHtml}</ul></div>`
  );

  $('m-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(b.address);
      showToast('MCP address copied to clipboard');
    } catch {
      showToast('Copy failed — select the address manually');
    }
  };
  $('m-rotate').onclick = () => {
    bridge.rotateCode();
    showToast('Generated new 144-bit MCP address');
  };
  $('m-toggle').onclick = () => {
    if (bridge.state().wanted) bridge.disconnect();
    else bridge.connect();
  };
}

// Event bindings
$('modal-close').addEventListener('click', closeModal);
$('modal-backdrop').addEventListener('click', (e) => {
  if (e.target === $('modal-backdrop')) closeModal();
});
$('connect-btn').addEventListener('click', renderConnectModal);
$('agent-banner').addEventListener('click', renderConnectModal);

$('theme-btn').addEventListener('click', () => {
  const next = toggleTheme();
  board2d.draw();
  schematic2d.draw();
  showToast(`Theme switched to ${next}`);
});

$('fit-btn').addEventListener('click', () => {
  if (store.state.viewMode === 'pcb') board2d.fit();
  else schematic2d.fit();
});
$('zoom-in-btn').addEventListener('click', () => {
  if (store.state.viewMode === 'pcb') board2d.zoomBy(1.25);
  else schematic2d.zoomBy(1.25);
});
$('zoom-out-btn').addEventListener('click', () => {
  if (store.state.viewMode === 'pcb') board2d.zoomBy(0.8);
  else schematic2d.zoomBy(0.8);
});

document.querySelectorAll('[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    commands.run('set_view', { mode: btn.dataset.mode, fit: true });
  });
});

document.querySelectorAll('[data-layer]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const k = btn.dataset.layer;
    commands.run('set_view', { [k]: !(store.state.view[k] !== false) });
  });
});

demoSelect.addEventListener('change', () => {
  if (demoSelect.value !== '__custom__') designer.stepLoad(demoSelect.value);
});

$('undo-btn').addEventListener('click', () => commands.run('undo'));
$('redo-btn').addEventListener('click', () => commands.run('redo'));
$('cancel-job-btn').addEventListener('click', () => {
  routerClient.cancel();
  store.setBusy(false);
  showToast('Job cancelled');
});

$('guided-next-btn').addEventListener('click', () => {
  designer.guidedNextPrompt().action();
});

$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const inp = $('chat-input');
  const val = inp.value.trim();
  if (!val) return;
  inp.value = '';
  designer.handleUserPrompt(val);
});

// Step 2 Parts & Requirements controls
$('start-zigbee-btn').addEventListener('click', () => designer.stepStartZigbee());
$('swap-usbc-btn').addEventListener('click', () => designer.stepSwapUsb('USB-C'));
$('swap-usba-btn').addEventListener('click', () => designer.stepSwapUsb('USB-A'));

$('part-search-input').addEventListener('input', (e) => {
  partQuery = e.target.value;
  renderAll();
});
$('part-cat-select').addEventListener('change', (e) => {
  partCategory = e.target.value;
  renderAll();
});
$('catalog-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-bind-ref]');
  if (!btn) return;
  const ref = btn.dataset.bindRef;
  const part = btn.dataset.bindPart;
  const res = await commands.run('bind_part', { ref, part });
  if (res.ok) {
    store.addMessage({
      role: 'designer',
      tool: 'bind_part',
      badge: `Rev ${res.result.revision}`,
      text: res.result.impact.summary,
      trace: { call: 'bind_part', args: { ref, part }, impact: res.result.impact },
    });
    showToast(`Bound ${ref} → ${part}`);
  } else {
    showToast(res.error);
  }
});

document.querySelectorAll('[data-qty]').forEach((btn) => {
  btn.addEventListener('click', () => {
    store.setCostQty(Number(btn.dataset.qty));
  });
});

// Step 2 ERC & Compile controls
$('rerun-erc-btn').addEventListener('click', async () => {
  const res = await commands.run('check_schematic', {});
  if (res.ok) showToast(`ERC: ${res.result.error_count} errors, ${res.result.warning_count} warnings`);
});
$('fix-uart-btn').addEventListener('click', () => designer.stepFixUart());
$('erc-issue-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-erc-id]');
  if (!btn) return;
  const res = await commands.run('explain_issue', { issue_id: btn.dataset.ercId, focus: true });
  if (res.ok) {
    const exp = res.result;
    store.state.selectedIssueDetail = exp;
    store.notify();
    showToast(`Focused ${exp.id}`);
  }
});

$('compile-pcb-btn').addEventListener('click', () => designer.stepCompilePcb());
$('banner-recompile-btn').addEventListener('click', () => designer.stepCompilePcb());

// Step 1 Route, DRC & Export controls
$('eng-wasm').addEventListener('click', () => {
  store.state.enginePref = 'wasm';
  store.notify();
});
$('eng-server').addEventListener('click', () => {
  store.state.enginePref = 'server';
  store.notify();
});
$('server-consent-chk').addEventListener('change', (e) => {
  store.state.serverConsent = e.target.checked;
  store.notify();
});

$('run-route-btn').addEventListener('click', async () => {
  const maxPasses = Number($('opt-passes').value) || 40;
  const seed = Number($('opt-seed').value) || 0;
  const res = await commands.run('route_board', {
    engine: store.state.enginePref,
    max_passes: maxPasses,
    seed,
    apply: false,
    server_consent: store.state.serverConsent,
  });
  if (!res.ok) showToast(res.error);
  else showToast(`Proposal ready (${res.result.diff.open_after} open, ${res.result.diff.vias_after} vias)`);
});

const doApply = async () => {
  const rev = store.currentRev();
  if (!rev || !store.state.proposal) return;
  const res = await commands.run('apply_proposal', { base_revision: rev.revision });
  if (res.ok) showToast(`Applied Revision ${res.result.revision}`);
  else showToast(res.error);
};
const doDiscard = async () => {
  await commands.run('discard_proposal', {});
  showToast('Proposal discarded');
};

$('banner-apply-btn').addEventListener('click', doApply);
$('card-apply-btn').addEventListener('click', doApply);
$('banner-discard-btn').addEventListener('click', doDiscard);
$('card-discard-btn').addEventListener('click', doDiscard);

$('rerun-drc-btn').addEventListener('click', async () => {
  const res = await commands.run('run_drc', { target: 'active' });
  if (res.ok) showToast(`DRC: ${res.result.error_count} errors, ${res.result.warning_count} warnings`);
  else showToast(res.error);
});

$('drc-issue-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-issue-id]');
  if (!btn) return;
  const res = await commands.run('explain_issue', { issue_id: btn.dataset.issueId, focus: true });
  if (res.ok) {
    const exp = res.result;
    store.state.selectedIssueDetail = exp;
    store.addMessage({
      role: 'designer',
      tool: `explain_issue · ${exp.id}`,
      badge: exp.severity.toUpperCase(),
      text: `${exp.title}: ${exp.explanation} Next: ${exp.recommended_action}`,
      trace: exp,
    });
    showToast(`Focused ${exp.id}`);
  }
});

$('dl-board-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', { kind: 'board', target: 'current', download: true });
  if (res.ok) showToast(`Downloaded ${res.result.filename}`);
  else showToast(res.error);
});

$('gen-fab-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', { kind: 'manifest', target: 'current' });
  if (res.ok) showToast(`Generated ${res.result.manifest.files.length} fabrication files`);
  else showToast(res.error);
});

$('dl-fab-bundle-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', { kind: 'fab', target: 'current', download: true });
  if (res.ok) showToast(`Downloaded ${res.result.filename}`);
  else showToast(res.error);
});

$('fab-file-list').addEventListener('click', (e) => {
  const viewBtn = e.target.closest('[data-fab-view]');
  const dlBtn = e.target.closest('[data-fab-dl]');
  const fab = store.state.fabCache;
  if (!fab) return;
  if (viewBtn) {
    const f = fab.files[Number(viewBtn.dataset.fabView)];
    if (!f) return;
    openModal(
      `${f.name} (${f.function})`,
      'fab-preview',
      `<p class="hint">${f.bytes} bytes — showing first 12,000 characters.</p><pre class="preview-pre mono">${escapeHtml(
        f.text.slice(0, 12_000)
      )}</pre>`
    );
  } else if (dlBtn) {
    const f = fab.files[Number(dlBtn.dataset.fabDl)];
    if (!f) return;
    triggerDownload(f.name, new TextEncoder().encode(f.text), 'text/plain; charset=utf-8');
    showToast(`Downloaded ${f.name}`);
  }
});

// File import (.kicad_pcb + optional .kicad_pro/.kicad_dru, or .dsn)
$('import-btn').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', async (e) => {
  const list = [...(e.target.files || [])];
  e.target.value = '';
  if (!list.length) return;
  const boardFile = list.find((f) => /\.(kicad_pcb|dsn)$/i.test(f.name));
  if (!boardFile) {
    showToast('Select a .kicad_pcb or .dsn file (you may select its .kicad_pro alongside it).');
    return;
  }
  const proFile = list.find((f) => /\.kicad_pro$/i.test(f.name));
  const druFile = list.find((f) => /\.kicad_dru$/i.test(f.name));
  const content = await boardFile.text();
  const pro_content = proFile ? await proFile.text() : undefined;
  const dru_content = druFile ? await druFile.text() : undefined;
  const res = await commands.run('load_board', {
    filename: boardFile.name,
    content,
    pro_content,
    dru_content,
    encoding: 'utf8',
  });
  if (res.ok) {
    store.addMessage({
      role: 'designer',
      tool: 'load_board',
      badge: `Imported · ${res.result.ms} ms`,
      text: res.result.summary,
    });
    showToast(`Loaded ${boardFile.name}`);
  } else {
    showToast(res.error);
  }
});

store.subscribe(renderAll);
renderAll();

// Startup: warm up WASM worker, check if server fallback is reachable, and start default workflow
(async () => {
  try {
    const [warm, serverOk] = await Promise.all([
      routerClient.warmup(),
      routerClient.checkServerAvailable(),
    ]);
    store.state.serverAvailable = serverOk;
    store.notify();

    if (params.get('connect') === '1') {
      bridge.connect();
    }

    const startDemo = params.get('demo') || 'zigbee_dongle';
    if (!isTestMode || params.has('demo')) {
      store.addMessage({
        role: 'designer',
        text: `Welcome to BoardLab (WASM compiled in ${Math.round(
          warm.compileMs
        )} ms). Design from requirements → block diagram → read-only LCSC/JLCPCB parts → schematic + ERC → real 2-layer KiCad PCB → local WebAssembly autorouting → Gerbers.`,
      });
      await designer.stepLoad(startDemo);
    } else {
      $('status-text').textContent = `Ready (WASM compiled in ${Math.round(warm.compileMs)} ms)`;
    }
  } catch (err) {
    $('status-text').textContent = `Startup error: ${String(err?.message || err)}`;
    showToast(String(err?.message || err));
  }
})();
