// SPDX-License-Identifier: GPL-3.0-only
// Kortlabbet main browser application controller.

import { activity, createBridge, relayUrl } from './api/bridge.js';
import { createCommands, triggerDownload } from './api/commands.js';
import { DEMO_BOARDS, TOOLS } from './api/schema.js';
import { createDesigner } from './demo/designer.js';
import { explainDrcIssue, explainDrcSummary, fmtMm } from './doc/explain.js';
import { createStore } from './doc/state.js';
import { createRouterClient } from './router/client.js';
import { toggleTheme } from './theme.js';
import { createBoard2D } from './view/board2d.js';

const $ = (id) => document.getElementById(id);

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

const params = new URLSearchParams(location.search);
const isTestMode = params.has('test');
const store = createStore();
const routerClient = createRouterClient();
let activeTab = 'designer';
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
    $('coords-pill').textContent = `${x.toFixed(2)}, ${y.toFixed(2)} mm`;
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

const commands = createCommands({ store, routerClient, board2d });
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

// Expose window.kortlabbet for console scripting and automated E2E tests (CoreCAD pattern)
window.kortlabbet = {
  run: commands.run,
  tools: TOOLS,
  state: () => store.state,
  bridge: () => bridge.state(),
  connectBridge: () => bridge.connect(),
  disconnectBridge: () => bridge.disconnect(),
};

// Populate demo selector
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
  for (const name of ['designer', 'route', 'drc', 'export']) {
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

function renderAll() {
  const s = store.state;
  const cur = store.current();
  const act = store.active('active');

  // Header
  const matchingDemo = DEMO_BOARDS.find((d) => d.id === s.demoId);
  let customOpt = demoSelect.querySelector('option[value="__custom__"]');
  if (cur && (!matchingDemo || cur.filename !== matchingDemo.filename)) {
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
  $('rev-pill').textContent = cur
    ? s.proposal
      ? `Rev ${cur.revision} → Preview`
      : `Rev ${cur.revision}`
    : 'No board';
  $('undo-btn').disabled = s.cursor <= 0 || s.busy;
  $('redo-btn').disabled = s.cursor + 1 >= s.history.length || s.busy;

  // Busy overlay
  $('busy-overlay').hidden = !s.busy;
  $('busy-text').textContent = s.busyLabel || 'Working…';

  // Layer chips
  document.querySelectorAll('[data-layer]').forEach((btn) => {
    const k = btn.dataset.layer;
    btn.setAttribute('aria-pressed', String(s.view[k] !== false));
  });

  // Selection pill
  $('selection-pill').textContent = s.selection
    ? `${s.selection.label} ("this")`
    : act
      ? `${act.inspect.design_name} · tap any pad, trace, via, or DRC ring`
      : 'No board loaded';

  // Proposal banner + Route tab card
  const prop = s.proposal;
  $('proposal-banner').hidden = !prop;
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

  // KPI strip in Designer tab
  if (act) {
    const st = act.inspect.stats;
    $('board-kpi-strip').innerHTML =
      `<div class="kpi"><strong>${st.open_connections}</strong><span>Open</span></div>` +
      `<div class="kpi"><strong>${st.total_vias}</strong><span>Vias</span></div>` +
      `<div class="kpi"><strong>${Math.round(st.total_length_mm)}</strong><span>mm copper</span></div>` +
      `<div class="kpi"><strong>${act.drc.error_count}/${act.drc.warning_count}</strong><span>DRC e/w</span></div>`;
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

  // Route engine controls
  $('eng-wasm').setAttribute('aria-pressed', String(s.enginePref === 'wasm'));
  $('eng-server').setAttribute('aria-pressed', String(s.enginePref === 'server'));
  $('server-consent-box').hidden = s.enginePref !== 'server';
  $('server-consent-chk').checked = s.serverConsent;
  $('server-status-note').textContent = s.serverAvailable
    ? 'Native multi-threaded server router detected on this host.'
    : 'Server fallback endpoint not detected on this host — browser WASM remains available offline.';
  $('run-route-btn').disabled =
    s.busy || !cur || (s.enginePref === 'server' && (!s.serverConsent || !s.serverAvailable));

  // DRC tab
  const drcBadge = $('drc-tab-badge');
  if (act) {
    const total = act.drc.error_count + act.drc.warning_count;
    drcBadge.hidden = total === 0;
    drcBadge.textContent = String(total);
    drcBadge.classList.toggle('err', act.drc.error_count > 0);

    const sumBox = $('drc-summary-box');
    sumBox.className = `status-box ${act.drc.error_count > 0 ? 'err' : act.drc.warning_count > 0 ? 'warn' : ''}`;
    sumBox.textContent = explainDrcSummary(act.drc);

    const list = $('drc-issue-list');
    if (act.drc.issues.length === 0) {
      list.innerHTML = `<div class="section-card"><p class="hint" style="margin:0">Zero errors and zero warnings reported by the built-in DRC checker.</p></div>`;
    } else {
      list.innerHTML = act.drc.issues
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
        .join('');
    }

    const detailBox = $('drc-detail-box');
    const detail = s.selectedIssueDetail;
    if (detail) {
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
    drcBadge.hidden = true;
    $('drc-detail-box').hidden = true;
    $('drc-summary-box').textContent = 'Load a board to run DRC.';
    $('drc-issue-list').innerHTML = '';
    $('drc-unsupported-list').innerHTML = '';
  }

  // Export tab (exports approved current revision; refuses fab on Specctra .dsn)
  const exportNotice = $('export-notice');
  const isDsn = cur?.format === 'dsn';
  if (isDsn) {
    exportNotice.hidden = false;
    exportNotice.textContent =
      'Specctra .dsn routing produces a .ses session file. Import the .ses into KiCad (.kicad_pcb) before exporting Gerbers and drill files.';
  } else if (prop) {
    exportNotice.hidden = false;
    exportNotice.textContent = `Export uses approved Revision ${cur.revision}. Apply your pending routing proposal first to export the routed copper.`;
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

  // Status bar (also shows selection & revision cleanly on mobile 390px)
  $('status-text').textContent = s.busy
    ? s.busyLabel
    : s.selection
      ? `${s.selection.label} · Rev ${cur?.revision ?? 0}`
      : act
        ? `Rev ${cur?.revision ?? 0}${s.proposal ? '→Prev' : ''} · ${act.inspect.design_name} · ${act.inspect.stats.open_connections} open · ${act.inspect.stats.total_vias} vias`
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
  showToast(`Theme switched to ${next}`);
});

$('fit-btn').addEventListener('click', () => board2d.fit());
$('zoom-in-btn').addEventListener('click', () => board2d.zoomBy(1.25));
$('zoom-out-btn').addEventListener('click', () => board2d.zoomBy(0.8));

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
  const cur = store.current();
  if (!cur || !store.state.proposal) return;
  const res = await commands.run('apply_proposal', { base_revision: cur.revision });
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

// Startup: warm up WASM worker, check if server fallback is reachable, and load initial demo board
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

    const startDemo = params.get('demo') || 'sonde_xilinx';
    if (!isTestMode || params.has('demo')) {
      store.addMessage({
        role: 'designer',
        text: `Welcome to Kortlabbet (WASM compiled in ${Math.round(
          warm.compileMs
        )} ms). Let's walk through a real bench board — load, autoroute locally in WebAssembly, inspect DRC, and generate Gerbers + drill files.`,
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
