// SPDX-License-Identifier: GPL-3.0-only
// BoardLab main browser application controller (Steps 1 & 2).

import { createAiAgent } from './ai/agent.js';
import { createAiConfigStore, PROVIDER_LIST, PROVIDERS } from './ai/providers.js';
import { activity, createBridge, relayUrl } from './api/bridge.js';
import { HOME_URL } from './origin.js';
import { createCommands, triggerDownload } from './api/commands.js';
import { DEMO_BOARDS, TOOLS } from './api/schema.js';
import { createDesigner } from './demo/designer.js';
import {
  displayPcbText, explainDrcIssue, explainDrcSummary, fabricationWarning,
  fmtMm, fmtOpenConnections, fmtVias, issueSeverity,
} from './doc/explain.js';
import { mergeCopper } from './doc/copper.js';
import {
  assembleBoard,
  assembleProgress,
  boardChecklistKey,
  createAssembleStore,
  filterAssembleGroups,
  groupStatus,
  paddedGroupBounds,
  placedRefSet,
  refPlaceKey,
  toggleGroupPlaced,
  toggleRefPlaced,
} from './doc/assemble.js';
import { cplCsv } from './doc/cpl.js';
import { checkDfm, DFM_DISCLAIMER, DFM_PROFILES, measureDfm } from './doc/dfm.js';
import { summarizeDrills } from './doc/drills.js';
import { measureStl } from './doc/stl.js';
import { searchNets, summarizeNets } from './doc/nets.js';
import { fileSlug, MAX_PROJECT_FILE_BYTES } from './doc/project-file.js';
import { zipFiles } from './doc/zip.js';
import { createStore } from './doc/state.js';
import { bomCsv } from './eda/bom.js';
import { explainErcIssue, explainErcSummary } from './eda/erc.js';
import { estimateProjectCost, getSymbol, PARTS_CATALOG, searchParts } from './eda/library.js';
import { createRouterClient } from './router/client.js';
import { toggleTheme } from './theme.js';
import { boardCaptionParts, drcSelection, ercSelection } from './view/issues.js';
import { createBoard2D } from './view/board2d.js';
import { createBoard3D } from './view/board3d.js';
import { fabFlipHint } from './view/fab.js';
import { createSchematic2D, symbolSelection } from './view/schematic2d.js';
import { createTraceCurrent } from './view/trace-current.js';
import { createFabDrawingCard } from './view/fab-drawing-card.js';
import { createPanelCard } from './view/panel-card.js';
import { createCopperBalance } from './view/copper-balance.js';
import { createPinout } from './view/pinout.js';
import { createImpedance } from './view/impedance.js';
import { createLengthMatch } from './view/length-match.js';

const $ = (id) => document.getElementById(id);
const quantityButtons = document.querySelectorAll('.qty-group [data-qty]');
const drcFilters = document.querySelectorAll('[data-drc-filter]');
const assembleSideButtons = document.querySelectorAll('[data-assemble-side]');
const bomSearch = $('bom-search-input');
const partSearch = $('part-search-input');
const partCategory = $('part-cat-select');
const netSearch = $('net-search-input');
const netSort = $('net-sort');
const updateTraceCurrent = createTraceCurrent($('trace-current-card'));
const updateImpedance = createImpedance($('impedance-card'));
const updateLengthMatch = createLengthMatch($('length-card'), {
  onToggle: toggleLengthGroup,
  onChange: renderAll,
  onPick: showLengthLayers,
  onClear: () => toggleLengthGroup(''),
  onCsv(text) {
    const design = store.currentProject()?.meta.id ?? store.current().filename.split(/[/\\]/).pop().replace(/\.(kicad_pcb|dsn)$/i, '');
    const filename = `${fileSlug(design)}-length-match.csv`;
    triggerDownload(filename, text, 'text/csv');
    showToast(`Downloaded ${filename}`);
  },
});
const compileButtons = [$('compile-pcb-btn'), $('banner-recompile-btn'), $('export-recompile-btn')];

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
const EMPTY_SYMBOLS = Object.freeze([]);
const EMPTY_DRILLS = Object.freeze({ groupId: '', group: null, holes: Object.freeze([]) });
const assembleStore = createAssembleStore({ keySuffix: isTestMode ? '.test' : '' });
let activeTab = 'designer';
let partsSubView = 'bom'; // 'bom' | 'assemble' | 'pinout'
let assembleSideFilter = 'All';
let assembleBoardKey = '';
let assembleProjectRoot;
let assembleSelectedGroupId = '';
let assembleGroupsCache = [];
let assemblePlacementsRef = null;
let assembleAmbiguousRefs = [];
let assembleInspectRef = null;
let assembleSymbolsRef = null;
let assembleBytesRef = null;
let assembleListSignature = '';
let drillSelectedId = '';
let lengthSelected = ''; // A length match group, lit on the PCB until something else is.
let lengthOverlay = null;
let lengthProjectRoot;
let dfmProfile = DFM_PROFILES[0].id;
let dfmSelected = ''; // A rule id, marked on the PCB while Checks is open.
let dfmInspect = null;
let dfmMeasured = null;
let dfmReport = null;
let dfmError = '';
let dfmOverlay = null;
let renderedDfm = null;
let drillProjectRoot;
let drillInspectRef = null;
let drillBytesRef = null;
let drillSummaryCache = null;
let drillApprovedInspectRef = null;
let drillApprovedBytesRef = null;
let drillApprovedCache = null;
let drillListSignature = '';
let renderedDrillSummary = '';
let bomLines = [];
let renderedBom = '';
let renderedRevisions = '';
let renderedInspection;
let netProject;
let allNets = [];
let routeHighlight = '';
let routeNet = null;
let renderedSchematic;
let drcGroups = {};
let drcFilter = 'All';
let drcShown = 0;
const pendingScrollResets = new Set();
let pendingNetReveal = false;
const CHAT_BOTTOM_SLOP = 16;
let chatFollow = true;
let chatHasUnread = false;
let chatLastScrollTop = 0;
let chatAnchor = null;
let chatTouchMinY = null;
const chatMsgSnapshots = new Map();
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

function visibleBounds(id) {
  // On desktop the controls and banners float over the canvas. On phones they sit outside it.
  const canvas = $(id).getBoundingClientRect();
  let top = canvas.top, bottom = canvas.bottom;
  const footer = id === 'board-3d-canvas' ? '.bottom-bar' : '#board-caption, #selection-pill';
  for (const el of document.querySelectorAll(`.top-bar, #stale-banner, #proposal-banner, ${footer}`)) {
    const r = el.getBoundingClientRect();
    if (r.bottom <= canvas.top || r.top >= canvas.bottom) continue;
    if (r.top < canvas.top + canvas.height / 2) top = Math.max(top, r.bottom);
    else bottom = Math.min(bottom, r.top);
  }
  return [top - canvas.top, bottom - canvas.top];
}

const board2d = createBoard2D($('board-canvas'), {
  onMeasureChange: renderPcbTools,
  visibleBounds: () => visibleBounds('board-canvas'),
  onHover([x, y]) {
    if (store.state.viewMode === 'pcb') {
      $('coords-pill').textContent = `${x.toFixed(2)}, ${y.toFixed(2)} mm`;
    }
  },
  onSelect(hit) {
    assembleSelectedGroupId = '';
    drillSelectedId = '';
    store.setSelection(hit, {
      highlight_net: hit?.net || '',
      highlight_component: '',
      focus_issue: hit?.kind === 'issue' ? hit.id : '',
    });
    const entry = store.active('active');
    if (entry) board2d.setData(entry.inspect, entry.drc, store.state.view, hit);
    if (activeTab === 'route' && hit?.kind === 'trace') revealTraceCalculator();
  },
  onMark(copper, options) {
    store.setSelection(mergeCopper(store.state.selection, copper, options), {
      highlight_net: '',
      highlight_component: '',
      focus_issue: '',
    });
    commands.syncCanvases();
  },
});

let in3d = false;
function select3D(part) {
  assembleSelectedGroupId = '';
  drillSelectedId = '';
  const project = store.currentProject();
  // A previous PCB can have a different component at the same reference.
  const sym = part && !project?.stale?.pcb && project?.schematic.symbols.find(s => s.ref === part.ref);
  let selection = null;
  if (part) {
    const { ref, value, package: pkg, mpn, lcsc, side, point_mm, rotation_deg } = part;
    const label = [...new Set([ref, value, mpn, lcsc].filter(Boolean))].map(displayPcbText).join(' · ');
    selection = {
      ...(sym ? symbolSelection(sym) : { kind: 'component', ref }),
      label, value, package: pkg, mpn, lcsc, side, point_mm, rotation_deg,
    };
  }
  store.setSelection(selection, {
    highlight_component: project?.stale?.pcb ? '' : part?.ref || '',
    highlight_net: '', focus_issue: '',
  });
  commands.syncCanvases();
}

const board3d = createBoard3D($('board-3d-canvas'), {
  paintFace: board2d.paintFace,
  onSelect: select3D,
  visibleBounds: () => visibleBounds('board-3d-canvas'),
  onSide(bottom) {
    $('flip-btn').setAttribute('aria-pressed', String(bottom));
    $('board-caption').querySelector('strong').textContent = bottom ? 'Bottom view' : 'Top view';
  },
  onUnavailable() {
    in3d = false;
    renderAll();
    showToast('3D preview needs WebGL2. You can still inspect both sides in Fab.');
  },
});

const schematic2d = createSchematic2D($('schematic-canvas'), {
  onHover([gx, gy]) {
    if (store.state.viewMode !== 'pcb') {
      $('coords-pill').textContent = `grid ${gx.toFixed(1)}, ${gy.toFixed(1)}`;
    }
  },
  onSelect(hit) {
    // A symbol tap can coexist with the net highlighted by the UART fix.
    store.setSelection(hit, hit?.kind === 'symbol'
      ? { highlight_component: hit.ref, focus_issue: '' }
      : { highlight_net: hit?.net || '', highlight_component: '', focus_issue: hit?.kind === 'erc_issue' ? hit.id : '' });
    schematic2d.setData(store.currentProject(), store.state.viewMode, store.state.view, hit);
  },
});

const commands = createCommands({
  store, routerClient, board2d, schematic2d,
  onView2D() { in3d = false; },
});
const designer = createDesigner({ store, commands });
const aiConfig = createAiConfigStore({ keySuffix: isTestMode ? '.test' : '' });
let aiRunning = false;

function buildWorkspaceSnapshot() {
  const rev = store.currentRev();
  const proj = store.currentProject();
  const cur = store.current();
  const prop = store.state.proposal;
  return {
    view_mode: store.state.viewMode,
    revision: rev?.revision ?? 0,
    selection: store.state.selection ? store.state.selection.label : null,
    project: proj
      ? {
          name: proj.meta?.name,
          requirements: Object.fromEntries(
            Object.entries(proj.requirements || {}).map(([k, r]) => [k, { value: r.value, status: r.status }])
          ),
          symbols: proj.schematic?.symbols?.length ?? 0,
          nets: proj.schematic?.nets?.length ?? 0,
          erc_errors: proj.erc?.error_count ?? 0,
          erc_warnings: proj.erc?.warning_count ?? 0,
          pcb_stale: Boolean(proj.stale?.pcb),
        }
      : null,
    pcb: cur
      ? {
          design_name: cur.inspect?.design_name,
          format: cur.format,
          open_connections: cur.inspect?.stats?.open_connections ?? 0,
          vias: cur.inspect?.stats?.total_vias ?? 0,
          drc_errors: cur.drc?.error_count ?? 0,
          drc_warnings: cur.drc?.warning_count ?? 0,
          has_pending_proposal: Boolean(prop),
        }
      : null,
  };
}

function isChatNearBottom(logEl) {
  return logEl.scrollHeight - logEl.clientHeight - logEl.scrollTop <= CHAT_BOTTOM_SLOP;
}

function captureChatAnchor(logEl, survivingIds = null) {
  if (!logEl || logEl.clientHeight <= 0) return null;
  const logRect = logEl.getBoundingClientRect();
  for (const child of logEl.children) {
    const id = child.dataset?.msgId;
    if (!id) continue;
    if (survivingIds && !survivingIds.has(id)) continue;
    const rect = child.getBoundingClientRect();
    if (rect.bottom > logRect.top + 1) {
      return { id, offset: rect.top - logRect.top };
    }
  }
  return null;
}

function restoreChatAnchor(logEl, anchor) {
  if (!logEl || !anchor || logEl.clientHeight <= 0) return false;
  const el = logEl.querySelector(`[data-msg-id="${CSS.escape(anchor.id)}"]`);
  if (!el) return false;
  const logRect = logEl.getBoundingClientRect();
  const delta = el.getBoundingClientRect().top - logRect.top - anchor.offset;
  if (Math.abs(delta) > 0.5) {
    logEl.scrollTop += delta;
  }
  return true;
}

function detachChatFollow(logEl) {
  if (!logEl || logEl.clientHeight <= 0) return;
  if (logEl.scrollHeight <= logEl.clientHeight + 2) return;
  if (!chatFollow) return;
  chatFollow = false;
  chatAnchor = captureChatAnchor(logEl);
  chatLastScrollTop = logEl.scrollTop;
}

function syncChatFollowBeforeUpdate(logEl) {
  if (!logEl || logEl.clientHeight <= 0) return;
  const curTop = logEl.scrollTop;
  const distFromBottom = logEl.scrollHeight - logEl.clientHeight - curTop;
  if (chatFollow) {
    // Any upward movement away from the bottom detaches follow even before the async scroll event fires.
    if (curTop < chatLastScrollTop - 0.5 && distFromBottom > 0.5) {
      chatFollow = false;
      chatAnchor = captureChatAnchor(logEl);
      chatLastScrollTop = curTop;
    }
  } else if (logEl.scrollHeight <= logEl.clientHeight + 2) {
    chatFollow = true;
    chatHasUnread = false;
    chatAnchor = null;
    chatLastScrollTop = 0;
  } else if (curTop > chatLastScrollTop + 0.5 && isChatNearBottom(logEl)) {
    chatFollow = true;
    chatHasUnread = false;
    chatAnchor = null;
    chatLastScrollTop = curTop;
  }
}

function updateJumpLatestBtn() {
  const logEl = $('chat-log');
  const btn = $('chat-jump-btn');
  if (!logEl || !btn) return;
  const canOverflow = logEl.clientHeight > 0 && logEl.scrollHeight > logEl.clientHeight + 2;
  btn.hidden = !(!chatFollow && chatHasUnread && canOverflow);
}

function scrollChatToLatest({ restoreFocus = false } = {}) {
  const logEl = $('chat-log');
  const btn = $('chat-jump-btn');
  if (!logEl) return;
  const wasFocused = restoreFocus && btn && document.activeElement === btn;
  chatFollow = true;
  chatHasUnread = false;
  chatAnchor = null;
  if (logEl.clientHeight > 0) {
    logEl.scrollTop = logEl.scrollHeight;
    chatLastScrollTop = logEl.scrollTop;
  }
  updateJumpLatestBtn();
  if (wasFocused) logEl.focus({ preventScroll: true });
}

function createMessageArticle(id) {
  const article = document.createElement('article');
  article.dataset.msgId = id;
  const head = document.createElement('div');
  head.className = 'msg-head';
  head.append(document.createElement('span'));
  const body = document.createElement('div');
  body.className = 'msg-body';
  article.append(head, body);
  return article;
}

function syncMessageArticle(article, m, prevSnap) {
  const src = m.source || (m.role === 'user' ? 'user' : 'demo');
  let roleLabel;
  if (m.role === 'user') {
    roleLabel = 'You';
  } else if (src === 'mcp') {
    roleLabel = m.tool ? `MCP · ${m.tool}` : 'MCP Agent';
  } else if (src === 'ai') {
    roleLabel = m.tool ? `AI · ${m.tool}` : `AI · ${m.model || 'Designer'}`;
  } else {
    roleLabel = m.tool ? `Demo · ${m.tool}` : 'Demo';
  }
  const badgeText = m.badge ? String(m.badge) : '';
  const bodyText = String(m.text ?? '');
  const traceSummary = src === 'ai' ? 'Tool call trace' : 'Command trace';
  const traceText = m.trace ? JSON.stringify(m.trace, null, 2) : '';
  const classes = [
    'msg',
    m.role,
    src === 'ai' ? 'ai' : '',
    m.streaming ? 'streaming' : '',
    m.isError ? 'err' : '',
  ]
    .filter(Boolean)
    .join(' ');

  if (
    prevSnap &&
    prevSnap.classes === classes &&
    prevSnap.roleLabel === roleLabel &&
    prevSnap.badgeText === badgeText &&
    prevSnap.bodyText === bodyText &&
    prevSnap.traceSummary === traceSummary &&
    prevSnap.traceText === traceText
  ) {
    return prevSnap;
  }

  if (article.className !== classes) article.className = classes;

  const head = article.querySelector(':scope > .msg-head');
  const roleEl = head.firstElementChild;
  if (roleEl.textContent !== roleLabel) roleEl.textContent = roleLabel;

  let badgeEl = head.querySelector(':scope > .msg-badge');
  if (badgeText) {
    if (!badgeEl) {
      badgeEl = document.createElement('span');
      badgeEl.className = 'msg-badge';
      head.append(badgeEl);
    }
    if (badgeEl.textContent !== badgeText) badgeEl.textContent = badgeText;
  } else if (badgeEl) {
    badgeEl.remove();
  }

  const bodyEl = article.querySelector(':scope > .msg-body');
  if (bodyEl.textContent !== bodyText) bodyEl.textContent = bodyText;

  let traceEl = article.querySelector(':scope > details.msg-trace');
  if (traceText) {
    if (!traceEl) {
      traceEl = document.createElement('details');
      traceEl.className = 'msg-trace';
      const summary = document.createElement('summary');
      const pre = document.createElement('pre');
      pre.className = 'mono';
      traceEl.append(summary, pre);
      article.append(traceEl);
    }
    const summary = traceEl.querySelector(':scope > summary');
    if (summary.textContent !== traceSummary) summary.textContent = traceSummary;
    const pre = traceEl.querySelector(':scope > pre');
    if (pre.textContent !== traceText) pre.textContent = traceText;
  } else if (traceEl) {
    traceEl.remove();
  }

  return { classes, roleLabel, badgeText, bodyText, traceSummary, traceText };
}

function hasChangedBelowViewport(logEl, changedIds) {
  if (!changedIds.size) return false;
  const logRect = logEl.getBoundingClientRect();
  for (const id of changedIds) {
    const el = logEl.querySelector(`[data-msg-id="${CSS.escape(id)}"]`);
    if (el && el.getBoundingClientRect().bottom > logRect.bottom - 2) {
      return true;
    }
  }
  return false;
}

function renderChatLog(messages) {
  const logEl = $('chat-log');
  if (!logEl) return;

  syncChatFollowBeforeUpdate(logEl);

  const visible = logEl.clientHeight > 0;
  const nextIds = new Set(messages.map((m) => String(m.id)));
  const anchor = !chatFollow && visible ? captureChatAnchor(logEl, nextIds) : null;
  const activeEl = document.activeElement;
  const focusedSummaryMsgId =
    activeEl && logEl.contains(activeEl) && activeEl.matches('.msg-trace > summary')
      ? activeEl.closest('[data-msg-id]')?.dataset.msgId || null
      : null;

  const existingById = new Map();
  for (const child of [...logEl.children]) {
    const id = child.dataset?.msgId;
    if (!id || !nextIds.has(id)) {
      if (id) chatMsgSnapshots.delete(id);
      child.remove();
    } else {
      existingById.set(id, child);
    }
  }

  const changedIds = new Set();
  let cursor = logEl.firstElementChild;
  for (const m of messages) {
    const id = String(m.id);
    let article = existingById.get(id);
    if (!article) {
      article = createMessageArticle(id);
      logEl.insertBefore(article, cursor);
    } else if (article !== cursor) {
      logEl.insertBefore(article, cursor);
    } else {
      cursor = cursor.nextElementSibling;
    }
    const prevSnap = chatMsgSnapshots.get(id);
    const nextSnap = syncMessageArticle(article, m, prevSnap);
    if (nextSnap !== prevSnap) {
      chatMsgSnapshots.set(id, nextSnap);
      changedIds.add(id);
    }
  }

  if (focusedSummaryMsgId && document.activeElement !== activeEl) {
    const summary = logEl.querySelector(
      `[data-msg-id="${CSS.escape(focusedSummaryMsgId)}"] > .msg-trace > summary`
    );
    summary?.focus({ preventScroll: true });
  }

  if (!messages.length) {
    chatFollow = true;
    chatHasUnread = false;
    chatAnchor = null;
    chatLastScrollTop = 0;
    logEl.scrollTop = 0;
  } else if (visible) {
    if (logEl.scrollHeight <= logEl.clientHeight + 2) {
      chatFollow = true;
      chatHasUnread = false;
      chatAnchor = null;
      chatLastScrollTop = 0;
    } else if (chatFollow) {
      logEl.scrollTop = logEl.scrollHeight;
      chatLastScrollTop = logEl.scrollTop;
      chatHasUnread = false;
      chatAnchor = null;
    } else {
      if (anchor) restoreChatAnchor(logEl, anchor);
      chatLastScrollTop = logEl.scrollTop;
      chatAnchor = captureChatAnchor(logEl);
      if (hasChangedBelowViewport(logEl, changedIds)) {
        chatHasUnread = true;
      }
    }
  } else if (!chatFollow && changedIds.size > 0) {
    chatHasUnread = true;
  }

  updateJumpLatestBtn();
}

function updateStreamingMessageDom(msgId, fullText) {
  const logEl = $('chat-log');
  if (!logEl) return;
  const id = String(msgId);
  const article = logEl.querySelector(`[data-msg-id="${CSS.escape(id)}"]`);
  const bodyEl = article?.querySelector('.msg-body');
  if (!bodyEl) return;

  syncChatFollowBeforeUpdate(logEl);
  const text = String(fullText ?? '');
  bodyEl.textContent = text;
  const snap = chatMsgSnapshots.get(id);
  if (snap) snap.bodyText = text;

  if (logEl.clientHeight > 0) {
    if (chatFollow) {
      logEl.scrollTop = logEl.scrollHeight;
      chatLastScrollTop = logEl.scrollTop;
      chatHasUnread = false;
      chatAnchor = null;
    } else if (
      article.getBoundingClientRect().bottom > logEl.getBoundingClientRect().bottom - 2 ||
      !isChatNearBottom(logEl)
    ) {
      chatHasUnread = true;
    }
  } else if (!chatFollow) {
    chatHasUnread = true;
  }
  updateJumpLatestBtn();
}

const aiAgent = createAiAgent({
  configStore: aiConfig,
  commands,
  tools: TOOLS,
  getContextSnapshot: buildWorkspaceSnapshot,
  onUserMessage(text) {
    store.addMessage({ role: 'user', source: 'user', text });
  },
  onAssistantStart({ model, provider }) {
    return store.addMessage({
      role: 'designer',
      source: 'ai',
      model,
      badge: `${provider} · streaming…`,
      streaming: true,
      text: '',
    });
  },
  onAssistantDelta(msgId, fullText) {
    store.updateMessage(msgId, { text: fullText }, { silent: true });
    updateStreamingMessageDom(msgId, fullText);
  },
  onAssistantDone(msgId, { text, model, badge, isError = false, dropIfEmpty = false }) {
    if (dropIfEmpty && !text) {
      store.removeMessage(msgId);
      return;
    }
    store.updateMessage(msgId, {
      text,
      model,
      badge,
      streaming: false,
      isError: Boolean(isError),
    });
  },
  onToolStart({ name, argumentsText }) {
    let argsObj = {};
    try {
      argsObj = JSON.parse(argumentsText || '{}');
    } catch {
      argsObj = { raw: argumentsText };
    }
    return store.addMessage({
      role: 'designer',
      source: 'ai',
      tool: name,
      badge: 'Running…',
      text: `Running ${name}…`,
      trace: { call: name, args: argsObj },
    });
  },
  onToolDone(msgId, { name, argumentsText, answer, ms }) {
    let argsObj = {};
    try {
      argsObj = JSON.parse(argumentsText || '{}');
    } catch {
      argsObj = { raw: argumentsText };
    }
    const traceResult = answer?.ok
      ? (() => {
          const r = answer.result;
          if (r && typeof r === 'object' && typeof r.png === 'string') {
            const { png: _p, ...rest } = r;
            return { ...rest, png: '[omitted]' };
          }
          return r;
        })()
      : { error: answer?.error };
    store.updateMessage(msgId, {
      badge: `${answer?.ok ? 'OK' : 'ERR'} · ${ms} ms`,
      isError: !answer?.ok,
      text: answer?.ok ? `Ran ${name}.` : `${name} failed: ${answer?.error}`,
      trace: { call: name, args: argsObj, result: traceResult },
    });
  },
  onRunningChange(flag) {
    aiRunning = flag;
    renderChatMode();
    renderAll();
  },
  onCancelActiveJob() {
    if (store.state.busy) {
      routerClient.cancel();
      store.setBusy(false);
    }
  },
});

const bridge = createBridge({
  run: commands.run,
  tools: TOOLS,
  url: relayUrl(),
  keySuffix: isTestMode ? '.test' : '',
  onChange(b) {
    renderBridgeState(b);
    renderChatMode(b);
    if (!$('modal-backdrop').hidden && $('modal-dialog').dataset.mode === 'connect') {
      renderConnectModal();
    }
  },
  onToolEvent({ name, answer, ms }) {
    store.addMessage({
      role: 'designer',
      source: 'mcp',
      tool: name,
      badge: `${answer?.ok ? 'OK' : 'ERR'} · ${ms} ms`,
      text: answer?.ok
        ? (answer.result?.edited ? answer.result.explanation : `External MCP agent ran ${name}.`)
        : `External MCP agent call ${name} refused: ${answer?.error}`,
    });
  },
});

aiConfig.subscribe(() => {
  renderChatMode();
  renderAll();
});

// Expose window.boardlab for console scripting and automated E2E tests (CoreCAD pattern).
// Security: NEVER expose API keys or getApiKey() on window.
window.boardlab = {
  run: commands.run,
  tools: TOOLS,
  state: () => store.state,
  bridge: () => bridge.state(),
  ai: () => ({ ...aiConfig.publicState(), running: aiRunning, historyLength: aiAgent.historyLength() }),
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

// Hidden panels have no scroll box. Apply each reset once, after showing the panel.
function resetPanelScroll(tab) {
  if (tab !== activeTab) {
    pendingScrollResets.add(tab);
    return;
  }
  pendingScrollResets.delete(tab);
  $(`tab-${tab}`).scrollTop = 0;
  if (tab === 'route') {
    $('open-nets').scrollTop = 0;
    $('all-nets').scrollTop = 0;
  }
}

function switchTab(tab) {
  const prevTab = activeTab;
  if (activeTab === 'designer' && tab !== 'designer') {
    const logEl = $('chat-log');
    if (logEl && logEl.clientHeight > 0) {
      syncChatFollowBeforeUpdate(logEl);
      if (!chatFollow) chatAnchor = captureChatAnchor(logEl);
    }
  }
  activeTab = tab;
  document.querySelectorAll('.panel-tabs [role="tab"]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
  });
  for (const name of ['designer', 'parts', 'checks', 'route', 'export']) {
    $(`tab-${name}`).hidden = name !== tab;
  }
  if (pendingScrollResets.has(tab)) resetPanelScroll(tab);
  if (tab === 'route' && pendingNetReveal) {
    revealHighlightedNet();
    if (store.state.selection?.kind === 'trace') revealTraceCalculator();
  }
  if (prevTab === 'parts' || tab === 'parts' || prevTab === 'export' || tab === 'export' || prevTab === 'checks' || tab === 'checks') renderAll();
  if (tab === 'export') renderStl();
  if (tab === 'designer') {
    const logEl = $('chat-log');
    if (logEl && logEl.clientHeight > 0) {
      if (chatFollow || logEl.scrollHeight <= logEl.clientHeight + 2) {
        logEl.scrollTop = logEl.scrollHeight;
        chatLastScrollTop = logEl.scrollTop;
        chatFollow = true;
        chatHasUnread = false;
        chatAnchor = null;
      } else if (chatAnchor) {
        restoreChatAnchor(logEl, chatAnchor);
        chatLastScrollTop = logEl.scrollTop;
      }
      updateJumpLatestBtn();
    }
  }
}

document.querySelectorAll('.panel-tabs [role="tab"]').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

function renderChatMode(b = bridge.state()) {
  const ai = aiConfig.publicState();
  const bar = $('chat-mode-bar');
  const titleSpan = $('chat-mode-title')?.querySelector('span');
  const extra = $('chat-mode-extra');
  const note = $('chat-mode-note');
  const mcpBtn = $('mode-mcp-btn');
  const aiBtn = $('mode-ai-btn');
  const clearBtn = $('mode-ai-clear-btn');
  const offBtn = $('mode-ai-off-btn');
  const input = $('chat-input');
  const sendBtn = $('chat-send-btn');
  const stopBtn = $('chat-stop-btn');
  if (!bar) return;

  const mcpLive = b.status === 'on';
  bar.classList.remove('demo', 'mcp', 'ai');

  if (ai.active) {
    bar.classList.add('ai');
    titleSpan.textContent = `AI · ${ai.providerShortLabel || ai.providerLabel} · ${ai.model}`;
    if (mcpLive) {
      extra.hidden = false;
      extra.textContent = '+ MCP Live';
    } else if (ai.keyStorage === 'local') {
      extra.hidden = false;
      extra.textContent = 'Key: localStorage';
    } else if (ai.keyStorage === 'session' || ai.keyStorage === 'memory') {
      extra.hidden = false;
      extra.textContent = `Key: ${ai.keyStorage}`;
    } else if (ai.isLocal) {
      extra.hidden = false;
      extra.textContent = 'Local LLM';
    } else {
      extra.hidden = true;
    }
    note.textContent = ai.isLocal
      ? `Direct browser → local ${ai.endpointHost} (no server proxy). Runs on your local machine.`
      : `Direct browser → ${ai.endpointHost} (no server proxy). Prompts go to this remote host; cloud calls are billed to your own account.`;
    mcpBtn.hidden = true;
    aiBtn.textContent = 'AI settings';
    aiBtn.className = 'mini-btn btn-secondary';
    clearBtn.hidden = false;
    clearBtn.disabled = aiRunning;
    offBtn.hidden = false;
    offBtn.disabled = aiRunning;
    input.placeholder = aiRunning
      ? `Streaming response from ${ai.model}…`
      : 'Ask the AI electronics designer (e.g. "check ERC and fix issues")…';
  } else if (mcpLive) {
    bar.classList.add('mcp');
    titleSpan.textContent = b.busy > 0 ? 'MCP Live · agent working' : 'MCP Live · external agent';
    if (b.calls > 0) {
      extra.hidden = false;
      extra.textContent = `${b.calls} call${b.calls === 1 ? '' : 's'}`;
    } else {
      extra.hidden = true;
    }
    note.textContent =
      'External MCP agent controls this tab live. Chat in your MCP client — tool calls appear below. Typing here runs local commands.';
    mcpBtn.hidden = false;
    mcpBtn.textContent = 'MCP settings';
    mcpBtn.className = 'mini-btn btn-secondary';
    aiBtn.textContent = 'Browser AI (BYOK)';
    aiBtn.className = 'mini-btn btn-ghost';
    clearBtn.hidden = true;
    offBtn.hidden = true;
    input.placeholder = 'Local command (chat with your MCP agent in Claude / Cursor / Codex)…';
  } else {
    bar.classList.add('demo');
    titleSpan.textContent = 'Demo · local commands';
    extra.hidden = true;
    note.textContent = 'No AI model connected — runs local keyword shortcuts and guided demo steps.';
    mcpBtn.hidden = false;
    mcpBtn.textContent = 'Connect AI (MCP)';
    mcpBtn.className = 'mini-btn btn-primary';
    aiBtn.textContent = 'Browser AI (BYOK)';
    aiBtn.className = 'mini-btn btn-secondary';
    clearBtn.hidden = true;
    offBtn.hidden = true;
    input.placeholder = 'Local command ("switch to USB-A", "check ERC", "fix UART", "compile", "route")…';
  }

  input.disabled = aiRunning;
  sendBtn.hidden = aiRunning;
  stopBtn.hidden = !aiRunning;
}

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

function renderBom() {
  const query = bomSearch.value.trim().toLowerCase();
  const matches = [];
  for (const line of bomLines) {
    // A reference like C2 also matches LCSC numbers. Keep the whole group first.
    if (query && line.refs.some(ref => ref.toLowerCase() === query)) {
      matches.unshift(line);
    } else if (!query || [line.mpn, line.lcsc, ...line.refs].some(value => value.toLowerCase().includes(query))) {
      matches.push(line);
    }
  }
  // Keep the panel's scroll range below the search field, even with no matches.
  // Reserve at most one panel and leave the disclaimer next to the results.
  const results = $('bom-results');
  if (!query || !bomLines.length) {
    results.style.minHeight = '';
  } else if (!results.style.minHeight && results.clientHeight) {
    results.style.minHeight = `${Math.min(results.getBoundingClientRect().height, $('tab-parts').clientHeight)}px`;
  }
  const count = `${matches.length} of ${bomLines.length} ${bomLines.length === 1 ? 'row' : 'rows'}`;
  if ($('bom-count').textContent !== count) $('bom-count').textContent = count;
  $('bom-clear-btn').disabled = !bomSearch.value;

  const list = $('bom-list');
  const html = matches.map((line) => {
    const buttons = line.refs.map((ref) => {
      const name = escapeHtml(ref);
      return `<button type="button" class="mono" data-bom-ref="${name}" aria-label="Locate ${name}" title="Locate ${name}">${name}</button>`;
    }).join('');
    return (
      `<div class="bom-row"><div class="bom-refs">${buttons}</div>` +
      `<div class="bom-cost"><div class="bom-details"><strong>${escapeHtml(line.mpn)} <span class="mono">(${escapeHtml(line.lcsc)})</span></strong>` +
      `<span>${escapeHtml(line.jlc_type)} · ${line.total_qty} pcs @ $${line.unit_usd.toFixed(3)}</span></div>` +
      `<strong class="mono">$${line.batch_usd.toFixed(2)}</strong></div></div>`
    );
  }).join('') || (query ? '<p class="hint">No matching BOM rows.</p>' : '');
  // Store notifications also redraw Parts. Keep the focused button in the tab order.
  if (html !== renderedBom) {
    list.innerHTML = html;
    renderedBom = html;
  }
  for (const btn of list.querySelectorAll('[data-bom-ref]')) {
    const sel = store.state.selection;
    btn.setAttribute('aria-current', String(sel?.kind !== 'component' && btn.dataset.bomRef === sel?.ref));
  }
}

function locatePart(ref) {
  const proj = store.currentProject();
  const sym = proj?.schematic.symbols.find((s) => s.ref === ref);
  if (!sym) return;
  const component = store.state.viewMode === 'pcb' && !proj.stale?.pcb
    ? store.active()?.inspect.components?.find((c) => c.ref_des === ref)
    : null;
  in3d = false;
  const selection = symbolSelection(sym);
  if (component) {
    selection.point_mm = [component.x_mm, component.y_mm];
    if (board2d.fab && board2d.flipped !== (component.side === 'back')) board2d.flip();
  }
  store.setSelection(selection, {
    mode: component ? 'pcb' : 'schematic',
    highlight_component: ref,
    highlight_net: '',
    focus_issue: '',
  });
  commands.syncCanvases();
  if (component) {
    board2d.focusPoint(...selection.point_mm, 3.2);
  } else {
    // At 12 px per grid unit, pin warnings leave the reference readable on a phone.
    schematic2d.focusPoint(...selection.location, 2.8, 12);
  }
}

const updateFabDrawing = createFabDrawingCard({ store, run: (...args) => commands.run(...args), toast: showToast, openModal, closeModal });
const updateCopperBalance = createCopperBalance();
const updatePanel = createPanelCard({
  store, openModal, closeModal,
  download(filename, svg) {
    triggerDownload(filename, svg, 'image/svg+xml');
    showToast(`Downloaded ${filename}`);
  },
});
const updatePinout = createPinout({
  download(filename, data, mime) {
    triggerDownload(filename, data, mime);
    showToast(`Downloaded ${filename}`);
  },
  locate({ ref }, pin, pad) {
    if (store.state.busy) return;
    const project = store.currentProject();
    const sym = project?.schematic.symbols.find(s => s.ref === ref);
    const net = pin.category === 'NC' ? '' : pin.net;
    const label = displayPcbText(`${ref} pin ${pin.number} · ${pin.net}`);
    const fields = { pin: pin.number, net, label };
    const view = { highlight_net: net, highlight_component: ref, focus_issue: '' };
    in3d = false;
    assembleSelectedGroupId = '';
    if (pad && (!sym || store.state.viewMode === 'pcb')) {
      const { layers } = store.active().inspect;
      const front = pad.layers.includes(layers[0].name);
      const back = pad.layers.includes(layers.at(-1).name);
      if (board2d.fab && !front && !back) board2d.setFab(false);
      if (board2d.fab && front !== back && board2d.flipped !== back) board2d.flip();
      if (!board2d.fab) {
        view.pads = true;
        if (front !== back) view[front ? 'front' : 'back'] = true;
      }
      const [x, y] = pad.point_mm;
      store.setSelection({ kind: 'pad', component: ref, ref, id: pad.id, point_mm: pad.point_mm, ...fields },
        { ...view, mode: 'pcb' });
      commands.syncCanvases();
      board2d.focusBounds([x - 6, y - 6, x + 6, y + 6]);
    } else if (sym) {
      store.setSelection({ ...symbolSelection(sym, pin.location), ...fields }, { ...view, mode: 'schematic' });
      commands.syncCanvases();
      schematic2d.focusPoint(...pin.location, 3.2, 15);
    }
  },
});

function isAssembleVisible(act) {
  return Boolean(act && partsSubView === 'assemble');
}

function isAssembleActive(act) {
  return activeTab === 'parts' && isAssembleVisible(act);
}

function currentAssembleOverlay(act) {
  const active = isAssembleActive(act);
  const placements = assemblePlacementsRef;
  if (!active || !assembleBoardKey) {
    return {
      active: false,
      highlightRefs: new Set(),
      highlightSide: '',
      placedRefs: new Set(),
      placedKeys: new Set(),
      placements,
      group: null,
    };
  }
  const placedKeys = assembleStore.getPlaced(assembleBoardKey);
  const placedRefs = placedRefSet(assembleGroupsCache, placedKeys);
  const group = assembleGroupsCache.find((g) => g.id === assembleSelectedGroupId) || null;
  return {
    active: true,
    highlightRefs: new Set(group?.refs || []),
    highlightSide: group?.side || '',
    placedRefs,
    placedKeys,
    placements,
    group,
  };
}

function selectAssembleGroup(groupId) {
  drillSelectedId = '';
  const group = assembleGroupsCache.find((g) => g.id === groupId);
  if (!group || assembleSelectedGroupId === groupId) {
    assembleSelectedGroupId = '';
    renderAll();
    return;
  }
  assembleSelectedGroupId = group.id;
  store.setSelection(null, {
    mode: 'pcb',
    highlight_net: '',
    highlight_component: '',
    focus_issue: '',
  });
  commands.syncCanvases();
  const wantBack = group.side === 'Bottom';
  if (in3d) {
    board3d.setSide(wantBack);
  } else {
    if (board2d.flipped !== wantBack) board2d.flip();
    const act = store.active('active');
    const bounds = paddedGroupBounds(group.bounds_mm, act?.inspect?.bounds_mm);
    if (bounds) board2d.focusBounds(bounds);
  }
  renderAll();
}

function appendBreakableText(el, text) {
  const parts = String(text || '').split('_');
  parts.forEach((part, idx) => {
    if (idx > 0) {
      el.append('_');
      el.append(document.createElement('wbr'));
    }
    if (part) el.append(part);
  });
}

function createAssembleGroupNode(group) {
  const card = document.createElement('div');
  card.className = 'assemble-group';
  card.dataset.assembleGroupId = group.id;

  const row = document.createElement('div');
  row.className = 'assemble-group-row';

  const chkWrap = document.createElement('label');
  chkWrap.className = 'assemble-group-chk-wrap';
  const chk = document.createElement('input');
  chk.type = 'checkbox';
  chk.className = 'assemble-group-chk';
  chk.dataset.assembleGroupCheck = group.id;
  chk.setAttribute('aria-label', `Mark ${group.refs.join(', ')} as placed`);
  chkWrap.append(chk);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'assemble-group-btn';
  btn.dataset.assembleSelect = group.id;
  btn.setAttribute('aria-pressed', 'false');

  const head = document.createElement('div');
  head.className = 'assemble-group-head';
  const refsEl = document.createElement('span');
  refsEl.className = 'assemble-group-refs mono';
  refsEl.textContent = group.refs.join(', ');

  const badges = document.createElement('span');
  badges.className = 'assemble-group-badges';
  const qtyEl = document.createElement('span');
  qtyEl.className = 'assemble-qty';
  const sideEl = document.createElement('span');
  sideEl.className = `assemble-side${group.side === 'Bottom' ? ' bottom' : ''}`;
  sideEl.textContent = group.side;
  badges.append(qtyEl, sideEl);
  head.append(refsEl, badges);

  const meta = document.createElement('div');
  meta.className = 'assemble-group-meta';
  appendBreakableText(meta, group.lcsc ? `${group.label} · ${group.lcsc}` : group.label);

  btn.append(head, meta);
  row.append(chkWrap, btn);
  card.append(row);

  if (group.refs.length > 1) {
    const refList = document.createElement('div');
    refList.className = 'assemble-ref-list';
    for (const ref of group.refs) {
      const item = document.createElement('label');
      item.className = 'assemble-ref-item mono';
      item.dataset.assembleRefItem = ref;
      const rChk = document.createElement('input');
      rChk.type = 'checkbox';
      rChk.dataset.assembleRefCheck = ref;
      rChk.dataset.assembleRefGroup = group.id;
      rChk.setAttribute('aria-label', `Mark ${ref} as placed`);
      const rText = document.createElement('span');
      rText.textContent = ref;
      item.append(rChk, rText);
      refList.append(item);
    }
    card.append(refList);
  }

  return card;
}

function renderAssemblePanel(proj, act, pcbStale) {
  const modeBar = $('parts-mode-bar');
  const section = $('assemble-section');
  const showModeBar = Boolean(proj || act);
  const showAssemble = isAssembleVisible(act);

  modeBar.hidden = !showModeBar;
  section.hidden = !showAssemble;

  const placedKeys = assembleBoardKey ? assembleStore.getPlaced(assembleBoardKey) : new Set();
  const progress = assembleProgress(assembleGroupsCache, placedKeys);

  if (showModeBar) {
    $('parts-mode-bom').hidden = !proj;
    $('parts-mode-assemble').hidden = !act;
    $('parts-mode-bom').setAttribute('aria-pressed', String(partsSubView === 'bom'));
    $('parts-mode-pinout').setAttribute('aria-pressed', String(partsSubView === 'pinout'));
    $('parts-mode-assemble').setAttribute('aria-pressed', String(partsSubView === 'assemble'));
    $('assemble-tab-progress').textContent = `${progress.placed}/${progress.total}`;
  }

  if (!showAssemble) return;

  $('assemble-stale-note').hidden = !pcbStale;
  const dupNote = $('assemble-dup-note');
  if (assembleAmbiguousRefs.length) {
    dupNote.hidden = false;
    dupNote.textContent = `Duplicate or ambiguous reference${assembleAmbiguousRefs.length === 1 ? '' : 's'} detected (${assembleAmbiguousRefs.join(', ')}). Verify counts against the PCB.`;
  } else {
    dupNote.hidden = true;
  }
  $('assemble-progress-text').textContent = `${progress.placed} / ${progress.total} placed (${progress.percent}%)`;
  const bar = $('assemble-progress-bar');
  bar.setAttribute('aria-valuenow', String(progress.percent));
  $('assemble-progress-fill').style.width = `${progress.percent}%`;
  $('assemble-reset-btn').disabled = progress.placed === 0;

  $('assemble-storage-note').hidden = !assembleStore.memoryOnly;

  const sideTotals = {
    All: progress.total,
    Top: progress.bySide.Top.total,
    Bottom: progress.bySide.Bottom.total,
  };
  for (const btn of assembleSideButtons) {
    const side = btn.dataset.assembleSide;
    btn.setAttribute('aria-pressed', String(side === assembleSideFilter));
    btn.querySelector('span').textContent = String(sideTotals[side] ?? 0);
  }

  const shown = filterAssembleGroups(assembleGroupsCache, assembleSideFilter);
  $('assemble-group-count').textContent = `${shown.length} ${shown.length === 1 ? 'group' : 'groups'}`;

  const list = $('assemble-group-list');
  const sig = `${assembleBoardKey}|${assembleSideFilter}|${shown.map((g) => `${g.id}:${g.refs.join(',')}`).join(';')}`;
  if (sig !== assembleListSignature) {
    assembleListSignature = sig;
    if (!shown.length) {
      const msg = assembleGroupsCache.length
        ? `No components on the ${assembleSideFilter} side.`
        : 'No placed components found on this board.';
      list.innerHTML = `<div class="section-card"><p class="hint" style="margin:0">${escapeHtml(msg)}</p></div>`;
    } else {
      list.replaceChildren(...shown.map(createAssembleGroupNode));
    }
  }

  const byId = new Map(shown.map((g) => [g.id, g]));
  for (const card of list.querySelectorAll('.assemble-group')) {
    const group = byId.get(card.dataset.assembleGroupId);
    if (!group) continue;
    const st = groupStatus(group, placedKeys);
    const active = group.id === assembleSelectedGroupId;
    card.classList.toggle('is-done', st.state === 'done');
    card.classList.toggle('is-partial', st.state === 'partial');
    card.classList.toggle('is-active', active);

    const chk = card.querySelector('.assemble-group-chk');
    if (chk) {
      chk.checked = st.state === 'done';
      chk.indeterminate = st.state === 'partial';
    }
    const btn = card.querySelector('.assemble-group-btn');
    if (btn) btn.setAttribute('aria-pressed', String(active));

    const qty = card.querySelector('.assemble-qty');
    if (qty) {
      qty.textContent = st.state === 'done'
        ? `✓ ${st.total}×`
        : st.state === 'partial'
          ? `${st.placed}/${st.total}`
          : `${st.total}×`;
    }

    for (const item of card.querySelectorAll('.assemble-ref-item')) {
      const ref = item.dataset.assembleRefItem;
      const done = placedKeys.has(refPlaceKey(group, ref));
      item.classList.toggle('is-placed', done);
      const rChk = item.querySelector('input[type="checkbox"]');
      if (rChk) rChk.checked = done;
    }
  }
}

function renderPartsTab(proj, s, cost, act, pcbStale) {
  renderAssemblePanel(proj, act, pcbStale);
  const pinout = partsSubView === 'pinout';
  $('pinout-section').hidden = !pinout;
  if (pinout && activeTab === 'parts') updatePinout(store.currentRev(), s);
  // Keep the full estimate available for input events without rerunning the catalog or pricing.
  bomLines = cost?.bom_lines ?? [];
  renderBom();
  const emptyCard = $('parts-empty-card');
  const content = $('parts-project-content');
  if (!proj) {
    emptyCard.hidden = pinout;
    content.hidden = true;
    return;
  }
  emptyCard.hidden = true;
  content.hidden = partsSubView !== 'bom';
  if (content.hidden) return;

  // USB-C / USB-A live toggle
  // The swap belongs to a project with that requirement: the demo, not a board made from scratch.
  $('swap-usbc-btn').parentElement.hidden = !proj.requirements?.usb_connector;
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
  const res = searchParts({
    query: partSearch.value,
    category: partCategory.value,
    quantity: s.costQty,
    limit: PARTS_CATALOG.length,
  });
  const count = `${res.parts.length} of ${PARTS_CATALOG.length} parts`;
  if ($('part-count').textContent !== count) $('part-count').textContent = count;
  $('part-clear-btn').disabled = !partSearch.value && !partCategory.value;
  const symbols = proj.schematic?.symbols || [];
  $('catalog-list').innerHTML = res.parts.length
    ? res.parts
        .map((p) => {
          // The BOM groups by part, so a bound card lists the same references as its row.
          const boundRefs = bomLines.find((line) => line.part_id === p.id)?.refs;
          // Otherwise offer the best compatible symbol (avoid hijacking CC pull-downs)
          const matchSym =
            symbols.find((sy) => sy.symbol_id === p.symbol_id && (p.id === 'res_5k1' || sy.role !== 'usb_cc_pulldown')) ||
            symbols.find((sy) => sy.symbol_id === p.symbol_id) ||
            // The other connector is offered where the swap exists: not on a board made from scratch.
            (p.category === 'usb_connector'
              ? symbols.find((sy) => sy.role === 'usb_connector'
                || (proj.requirements?.usb_connector && (sy.symbol_id === 'usb_c_6p' || sy.symbol_id === 'usb_a_4p')))
              : null);
          const safeRef = matchSym ? escapeHtml(matchSym.ref) : '';
          let bindBtn = '';
          if (boundRefs) {
            bindBtn = `<button type="button" class="mini-btn" disabled>Bound (${escapeHtml(boundRefs.join(', '))})</button>`;
          } else if (matchSym) {
            bindBtn = `<button type="button" class="mini-btn" data-bind-ref="${safeRef}" data-bind-part="${escapeHtml(
              p.id
            )}" ${s.busy ? 'disabled' : ''}>Bind → ${safeRef}</button>`;
          } else if (symbols.some((sy) => getSymbol(sy.symbol_id)?.category === p.category)) {
            bindBtn = `<span class="hint">Needs ${escapeHtml(p.symbol_id)}</span>`;
          }
          return (
            `<div class="part-card">` +
            `<div class="part-head"><strong>${escapeHtml(p.mpn)} <span class="mono">(${escapeHtml(p.lcsc)})</span></strong>` +
            `<span class="jlc-tag ${p.jlc_type === 'Extended' ? 'extended' : ''}">${escapeHtml(p.jlc_type)}</span></div>` +
            `<div class="part-meta"><span>${escapeHtml(p.title)}</span></div>` +
            `<div class="part-meta"><span class="mono">$${p.unit_price_at_qty_usd.toFixed(3)} ea · Stock ${p.stock.toLocaleString()}</span>` +
            `<div class="part-actions"><a href="${escapeHtml(
              p.datasheet_url
            )}" target="_blank" rel="noopener">LCSC</a>${bindBtn}</div></div>` +
            `</div>`
          );
        })
        .join('')
    : '<p class="hint">No matching catalog entries.</p>';

  for (const btn of quantityButtons) {
    const qty = Number(btn.dataset.qty);
    const selected = qty === cost.quantity;
    const estimate = selected ? cost : estimateProjectCost(proj, qty);
    const row = btn.closest('tr');
    const unit = `$${estimate.total_per_board_usd.toFixed(2)}`;
    const batch = `$${estimate.total_batch_usd.toFixed(2)}`;
    btn.setAttribute('aria-pressed', String(selected));
    btn.setAttribute('aria-description', `${unit} per board, ${batch} total`);
    row.setAttribute('aria-current', String(selected));
    row.cells[1].textContent = unit;
    row.cells[2].textContent = batch;
  }
  const warning = $('cost-unpriced');
  const missing = cost.unbound_refs.join(', ');
  const message = missing ? `No price for ${missing}. Totals omit unpriced parts.` : '';
  warning.hidden = !missing;
  if (warning.textContent !== message) warning.textContent = message;

  $('cost-summary-strip').innerHTML =
    `<div class="kpi"><strong>$${cost.bom_per_board_usd.toFixed(2)}</strong><span>BOM / board</span></div>` +
    `<div class="kpi"><strong>$${cost.pcb_bare_batch_usd.toFixed(2)}</strong><span>PCB (${cost.quantity}×)</span></div>` +
    `<div class="kpi"><strong>$${cost.total_batch_usd.toFixed(2)}</strong><span>Est. batch</span></div>` +
    `<div class="kpi"><strong>${cost.basic_part_lines}/${cost.extended_part_lines}</strong><span>Basic/Ext</span></div>`;

  const bomButton = $('dl-bom-btn');
  const boards = cost.quantity === 1 ? '1 board' : `${cost.quantity} boards`;
  bomButton.textContent = `Download BOM for ${boards} (CSV)`;
  bomButton.disabled = !cost.bom_lines.length && !cost.unbound_refs.length;

  $('cost-disclaimer').textContent = `${cost.extended_feeder_note} ${cost.cost_disclaimer}`;
}

function renderAllNetRows() {
  const matches = searchNets(allNets, netSearch.value, netSort.value);
  $('net-count').textContent = `${matches.length} of ${allNets.length} ${allNets.length === 1 ? 'net' : 'nets'}`;
  $('net-clear-btn').disabled = !netSearch.value;
  const empty = $('net-empty');
  empty.hidden = !!matches.length;
  empty.textContent = allNets.length ? 'No matching nets.' : 'No named nets on this PCB.';
  const list = $('all-nets');
  list.hidden = !matches.length;
  list.replaceChildren(...matches.map(net => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.net = net.name;
    button.setAttribute('aria-pressed', String(net.name === routeHighlight));
    // A lone pad needs no connection, even on a board that has never been routed.
    const open = net.open_connections;
    const routed = !open && net.length_mm > 0;
    const status = routed ? 'Routed' : `${open} open`;
    const layers = Object.entries(net.length_by_layer_mm)
      .map(([layer, mm]) => `${displayPcbText(layer)} ${fmtMm(mm, 1)}`).join(' · ');
    button.innerHTML =
      `<span class="mono">${escapeHtml(displayPcbText(net.name))}</span>` +
      `<strong>${fmtMm(net.length_mm, 1)}</strong>` +
      `<span class="net-counts">${fmtVias(net.via_count)} · ${net.pad_count} pad${net.pad_count === 1 ? '' : 's'}</span>` +
      `<span class="net-status${open ? ' open' : routed ? ' routed' : ''}">${status}</span>` +
      (layers ? `<span class="net-layers">${escapeHtml(layers)}</span>` : '');
    button.addEventListener('click', () => highlightNet(net.name === routeHighlight ? '' : net.name, net.bounds_mm));
    item.append(button);
    return item;
  }));
  list.scrollTop = 0;
}

// A pad tap or an ERC fix can highlight a net before Route is visible.
// Scroll only inside the lists, without moving focus or the rest of the inspector.
function revealHighlightedNet() {
  pendingNetReveal = activeTab !== 'route';
  if (pendingNetReveal) return;
  for (const list of [$('open-nets'), $('all-nets')]) {
    const row = list.querySelector('[aria-pressed="true"]');
    if (!row || !list.clientHeight) continue;
    const top = row.offsetTop;
    const room = Math.max(0, list.clientHeight - row.offsetHeight);
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top > list.scrollTop + room) list.scrollTop = top - room;
  }
}

function renderNetLists(inspect, s, stale, canCompile) {
  const list = $('open-nets');
  const total = $('open-total');
  const status = $('open-nets-status');
  const count = inspect?.stats.open_connections;
  total.hidden = !inspect;
  total.textContent = count ?? '';

  // Inspections are snapshots. Keep the buttons (and keyboard focus) across view changes.
  if (netProject !== s.history[0]) {
    netProject = s.history[0];
    netSearch.value = '';
  }
  const changed = renderedInspection !== inspect;
  if (changed) {
    renderedInspection = inspect;
    $('all-nets-card').hidden = !inspect;
    allNets = inspect ? summarizeNets(inspect) : [];
    renderAllNetRows();
    const nets = (inspect?.nets || [])
      .filter((n) => n.open_connections > 0)
      .sort((a, b) => b.open_connections - a.open_connections || a.name.localeCompare(b.name, 'en'));
    list.replaceChildren(...nets.map(({ name, open_connections: open }) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.openNet = name;
      const displayName = displayPcbText(name);
      button.setAttribute('aria-label', `${displayName}, ${fmtOpenConnections(open)}`);
      const label = document.createElement('span');
      label.className = 'mono';
      label.textContent = displayName;
      const number = document.createElement('strong');
      number.textContent = open;
      button.append(label, number);
      item.append(button);
      return item;
    }));
    list.hidden = !nets.length;
    resetPanelScroll('route');
  }
  const highlight = s.viewMode === 'pcb' ? s.view.highlight_net : '';
  if (changed || routeHighlight !== highlight) {
    routeHighlight = highlight;
    routeNet = highlight ? allNets.find(net => net.name === highlight) ?? null : null;
    for (const button of document.querySelectorAll('.net-list button')) {
      button.setAttribute('aria-pressed', String((button.dataset.openNet ?? button.dataset.net) === highlight));
    }
    if (highlight) revealHighlightedNet();
  }
  // A pad, via or set_view can highlight the same row as an All nets click.
  // A tapped trace narrows that net to the selected run.
  const trace = s.selection?.kind === 'trace' && s.selection.net === highlight ? s.selection : null;
  const prefix = stale ? 'Previous PCB · ' : s.proposal ? 'Preview · ' : '';
  updateTraceCurrent(inspect?.layers, trace || routeNet, prefix);
  updateImpedance(inspect, trace || routeNet, prefix);
  $('clear-net-btn').hidden = !inspect || !highlight;
  const outdated = !!(inspect && stale);
  status.className = outdated ? 'status-box warn' : 'hint';
  const size = list.childElementCount;
  let message;
  if (!inspect) message = 'No PCB yet. Compile a schematic or load a board.';
  else if (outdated) message = canCompile
    ? 'PCB out of date. Recompile to update these counts and enable routing.'
    : 'PCB out of date. Fix schematic errors in Checks, then recompile before routing.';
  else if (!count) message = 'All nets connected.';
  else if (in3d) message = 'Select a net to inspect it in 2D.';
  else if (board2d.fab && s.viewMode === 'pcb') message = 'Fab preview hides airwires. Select a net to highlight its visible copper.';
  else if (!s.view.ratsnest) message = 'Airwires are hidden. Turn them on to see dashed lines.';
  else message = `${size} net${size === 1 ? '' : 's'} · Select a net to highlight it on the PCB.`;
  if (s.proposal) message = 'Proposal preview · ' + message;
  if (status.textContent !== message) status.textContent = message;
}

function revealTraceCalculator() {
  const card = $('impedance-card').open ? $('impedance-card') : $('trace-current-card');
  if (card.open) card.scrollIntoView({ block: 'start' });
}

function highlightNet(name, bounds) {
  drillSelectedId = '';
  in3d = false;
  const selection = name ? { kind: 'net', net: name, label: `Net ${displayPcbText(name)}` } : null;
  store.setSelection(selection, { mode: 'pcb', highlight_net: name, highlight_component: '', focus_issue: '' });
  commands.syncCanvases();
  if (name && bounds) {
    board2d.focusBounds(bounds);
    if ($('impedance-card').open) {
      // Scroll only far enough to reveal the answer, leaving room for net rows on desktop.
      const answer = $('impedance-results').hidden ? $('impedance-error') : $('impedance-results').firstElementChild;
      answer.scrollIntoView({ block: 'nearest' });
      return;
    }
    // Keep the net row in reach while showing the rating just below All nets.
    const card = $('trace-current-card');
    if (card.open && !$('trace-status').hidden) card.querySelector('summary').scrollIntoView({ block: 'nearest' });
  } else if (name) board2d.fit();
}

function issueRow(issue, erc) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `issue-row ${issue.severity}`;
  button.dataset[erc ? 'ercId' : 'issueId'] = issue.id;
  const title = document.createElement('strong');
  title.textContent = `${issueSeverity(issue)} · ${issue.id} · ${erc ? issue.title : displayPcbText(issue.title)}`;
  const rule = document.createElement('small');
  rule.textContent = issue.rule;
  if (erc && issue.net) rule.textContent += ` · net ${issue.net}`;
  if (Array.isArray(issue.location_mm)) {
    const [x, y] = issue.location_mm;
    rule.textContent += ` (${x.toFixed(1)}, ${y.toFixed(1)}) mm`;
  }
  button.append(title, rule);
  return button;
}

function renderErcIssues(project) {
  // check_schematic recreates the report even when its sole input is unchanged.
  if (renderedSchematic === project?.schematic) return;
  renderedSchematic = project?.schematic;
  const issues = project?.erc?.issues;
  const list = $('erc-issue-list');
  list.before($('erc-detail-box'));
  list.replaceChildren(...(issues || []).map(issue => issueRow(issue, true)));
  if (issues && !issues.length) {
    list.innerHTML = '<div class="section-card"><p class="hint" style="margin:0">Zero errors and zero warnings reported by schematic ERC.</p></div>';
  }
  if (!store.active()) resetPanelScroll('checks');
}

function renderDrcDetail() {
  const box = $('drc-detail-box');
  const detail = store.state.selectedIssueDetail;
  box.hidden = !detail || detail.kind === 'erc' || !$('drc-issue-list').contains(box);
}

function appendDrcIssues() {
  const matches = drcGroups[drcFilter];
  const page = matches.slice(drcShown, drcShown + 60);
  const rows = page.map(issue => issueRow(issue, false));
  $('drc-issue-list').append(...rows);
  // Keep “this” on the PCB. Restore its explanation only beside the same finding.
  const selected = page.indexOf(store.state.selection?.issue);
  if (selected !== -1 && store.state.selectedIssueDetail) rows[selected].after($('drc-detail-box'));
  renderDrcDetail();
  drcShown += rows.length;
  const total = matches.length;
  const noun = drcFilter === 'All' ? 'issue' : drcFilter.toLowerCase();
  $('drc-issue-count').textContent = !total && drcFilter !== 'All'
    ? `No ${noun}s in this report.`
    : `Showing ${drcShown} of ${total} ${noun}${total === 1 ? '' : 's'}`;
  $('drc-show-more').hidden = drcShown >= total;
  return rows[0];
}

function filterDrcIssues(filter) {
  drcFilter = filter;
  for (const btn of drcFilters) {
    btn.setAttribute('aria-pressed', String(btn.dataset.drcFilter === filter));
  }
  drcShown = 0;
  const list = $('drc-issue-list');
  list.before($('drc-detail-box'));
  list.replaceChildren();
  if (!drcGroups.All) return;
  if (!drcGroups.All.length) {
    list.innerHTML = '<div class="section-card"><p class="hint" style="margin:0">Zero errors and zero warnings reported by the built-in DRC checker.</p></div>';
  }
  appendDrcIssues();
}

function renderDrcIssues(issues) {
  // The approved board wrapper is rebuilt on every read. The report's rows are stable.
  if (drcGroups.All === issues) return;
  drcGroups = { All: issues, Error: [], Warning: [] };
  $('drc-results').hidden = !issues;
  $('drc-filters').hidden = !issues?.length;
  if (issues) {
    for (const issue of issues) drcGroups[issueSeverity(issue)].push(issue);
    for (const btn of drcFilters) {
      btn.querySelector('span').textContent = drcGroups[btn.dataset.drcFilter].length;
    }
  }
  filterDrcIssues('All');
  resetPanelScroll('checks');
}

function renderAll() {
  const s = store.state;
  const rev = store.currentRev();
  const proj = store.currentProject();
  const cur = store.current();
  const act = store.active('active');

  // Header selector sync
  const matchingDemo = DEMO_BOARDS.find((d) => d.id === s.demoId);
  let custom = '';
  if (proj) {
    if (!matchingDemo) custom = `Opened: ${proj.meta.name}`;
  } else if (cur && cur.filename !== matchingDemo?.filename) {
    custom = `Imported: ${cur.filename}`;
  }
  let customOpt = demoSelect.querySelector('option[value="__custom__"]');
  if (custom) {
    if (!customOpt) {
      customOpt = document.createElement('option');
      customOpt.value = '__custom__';
      demoSelect.appendChild(customOpt);
    }
    customOpt.textContent = custom;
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
  if (s.busy) hideDropOverlay();

  // Canvas mode visibility (Blocks / Schematic vs PCB)
  const isPcbMode = s.viewMode === 'pcb';
  const was3d = !$('board-3d-canvas').hidden;
  if (!isPcbMode || !act) in3d = false;
  const pcbStale = !!(cur && proj?.stale?.pcb);
  const sourceProject = pcbStale ? s.history.find(r => r.board === rev.board && !r.project?.stale?.pcb)?.project : proj;
  const sourceSymbols = sourceProject?.schematic?.symbols ?? EMPTY_SYMBOLS;

  // Keep Assemble checklist data synchronized with the active PCB inspection.
  if (assembleProjectRoot !== s.history[0]) {
    assembleProjectRoot = s.history[0];
    partsSubView = !proj && act ? 'assemble' : 'bom';
    resetPanelScroll('parts');
  }
  const nextBoardKey = act ? boardChecklistKey({ project: sourceProject, filename: act.filename, inspect: act.inspect }) : '';
  if (nextBoardKey !== assembleBoardKey) {
    assembleBoardKey = nextBoardKey;
    assembleSelectedGroupId = '';
    assembleSideFilter = 'All';
    assembleListSignature = '';
  }
  if (!act && partsSubView === 'assemble') partsSubView = 'bom';
  if (act?.inspect !== assembleInspectRef || sourceSymbols !== assembleSymbolsRef || act?.boardBytes !== assembleBytesRef) {
    assembleInspectRef = act?.inspect || null;
    assembleSymbolsRef = sourceSymbols;
    assembleBytesRef = act?.boardBytes || null;
    const data = act?.inspect
      ? assembleBoard(act.inspect, sourceSymbols, act.boardBytes)
      : { groups: [], placementsMap: null, ambiguousRefs: [] };
    assembleGroupsCache = data.groups;
    assemblePlacementsRef = data.placementsMap;
    assembleAmbiguousRefs = data.ambiguousRefs;
    if (assembleSelectedGroupId && !assembleGroupsCache.some((g) => g.id === assembleSelectedGroupId)) {
      assembleSelectedGroupId = '';
    }
  }
  const asmOverlay = currentAssembleOverlay(act);

  // Keep Drills table synchronized with the active PCB inspection (and approved PCB for CSV export).
  if (drillProjectRoot !== s.history[0]) {
    drillProjectRoot = s.history[0];
    drillSelectedId = '';
  }
  if (act?.inspect !== drillInspectRef || act?.boardBytes !== drillBytesRef) {
    drillInspectRef = act?.inspect || null;
    drillBytesRef = act?.boardBytes || null;
    drillSummaryCache = act?.inspect ? summarizeDrills(act) : null;
    if (drillSelectedId && !drillSummaryCache?.groups.some((g) => g.id === drillSelectedId)) {
      drillSelectedId = '';
    }
  }
  if (cur?.inspect !== drillApprovedInspectRef || cur?.boardBytes !== drillApprovedBytesRef) {
    drillApprovedInspectRef = cur?.inspect || null;
    drillApprovedBytesRef = cur?.boardBytes || null;
    drillApprovedCache = cur
      ? cur.inspect === drillInspectRef && cur.boardBytes === drillBytesRef
        ? drillSummaryCache
        : summarizeDrills(cur)
      : null;
  }
  const activeDrillGroup =
    activeTab === 'export' && drillSelectedId && drillSummaryCache
      ? drillSummaryCache.groups.find((g) => g.id === drillSelectedId) || null
      : null;
  updateDfm(act, s);
  const drillOverlay = activeDrillGroup
    ? { groupId: activeDrillGroup.id, group: activeDrillGroup, holes: activeDrillGroup.holes }
    : dfmOverlay ?? EMPTY_DRILLS;

  // Any other selection takes over from the group. Another board can have a group of the same name.
  if (lengthProjectRoot !== s.history[0]) {
    lengthProjectRoot = s.history[0];
    lengthSelected = '';
  }
  const { highlight_net, highlight_component, focus_issue } = s.view;
  if (!isPcbMode || s.selection || highlight_net || highlight_component || focus_issue ||
      activeDrillGroup || dfmOverlay || asmOverlay.highlightRefs.size) lengthSelected = '';
  const lengthBefore = lengthOverlay;
  lengthOverlay = updateLengthMatch({
    board: act, project: s.history[0], wanted: lengthSelected,
    prefix: pcbStale ? 'Previous PCB · ' : s.proposal ? 'Preview · ' : '',
  });
  if (!lengthOverlay) lengthSelected = '';
  // The user added a net of their own to the lit group, or took one away.
  else if (lengthBefore?.groupId === lengthOverlay.groupId && lengthBefore.focus !== lengthOverlay.focus) focusLengthGroup();

  const flipped = in3d ? board3d.flipped : board2d.flipped;
  $('schematic-canvas').hidden = isPcbMode;
  $('board-canvas').hidden = !isPcbMode || in3d;
  $('board-3d-canvas').hidden = !in3d;
  $('pcb-layer-chips').hidden = !isPcbMode;
  $('mark-chips').hidden = !isPcbMode || in3d;
  $('pcb-3d-btn').hidden = !isPcbMode;
  $('pcb-3d-btn').disabled = !act;
  $('pcb-3d-btn').setAttribute('aria-pressed', String(in3d));
  $('fab-btn').hidden = !isPcbMode;
  $('fab-btn').setAttribute('aria-pressed', String(!in3d && board2d.fab));
  $('mask-control').hidden = !isPcbMode || !(in3d || board2d.fab);
  $('mask-select').value = board2d.mask;
  $('flip-btn').hidden = !isPcbMode;
  const wantFlipHint = !in3d && isPcbMode && act && (board2d.fab || (asmOverlay.active && asmOverlay.highlightRefs.size));
  const flipHint = wantFlipHint && fabFlipHint(act.inspect, s.view, board2d.flipped, asmOverlay, lengthOverlay);
  $('flip-btn').textContent = flipHint || 'Flip';
  $('flip-btn').setAttribute('aria-pressed', String(flipped));

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    const m = btn.dataset.mode;
    btn.setAttribute('aria-pressed', String(s.viewMode === m));
    if ((m === 'blocks' || m === 'schematic') && !proj) btn.disabled = true;
    else if (m === 'pcb' && !act) btn.disabled = true;
    else btn.disabled = false;
  });

  // Schematic / Blocks status chip
  const schGroup = $('sch-status-group');
  const schChip = $('sch-status-chip');
  if (!isPcbMode && proj) {
    const erc = proj.erc;
    schGroup.hidden = false;
    schChip.hidden = false;
    schChip.className = `meta-chip ${erc?.error_count > 0 ? 'err' : erc?.warning_count > 0 ? 'warn' : ''}`;
    schChip.textContent = erc?.passed
      ? `${proj.requirements.usb_connector?.value || 'PCB'} · ERC PASS`
      : `ERC: ${erc?.error_count ?? 0} err`;
  } else {
    schGroup.hidden = true;
    schChip.hidden = true;
  }

  // Layer chips (PCB mode)
  document.querySelectorAll('[data-layer]').forEach((btn) => {
    const k = btn.dataset.layer;
    btn.hidden = in3d || (board2d.fab && k !== 'issues');
    btn.setAttribute('aria-pressed', String(s.view[k] !== false));
  });

  // An uncompiled project also has stale.pcb set, but has no previous board to inspect.
  const canCompile = !!proj?.erc?.passed;
  $('stale-banner').hidden = !pcbStale || !!s.proposal;
  if (pcbStale) {
    $('stale-banner-meta').textContent = canCompile
      ? 'You can still inspect or download the previous PCB.'
      : 'Fix schematic errors in Checks to recompile.';
  }
  for (const button of compileButtons) button.disabled = s.busy || !canCompile;
  for (const id of ['banner-apply-btn', 'card-apply-btn', 'banner-discard-btn', 'card-discard-btn']) $(id).disabled = s.busy;
  $('reroute-btn').disabled = s.busy || pcbStale || !s.selection?.tracks;
  renderPcbTools();

  const caption = $('board-caption');
  caption.hidden = !isPcbMode || !act;
  const parts = caption.hidden ? [] : boardCaptionParts(act.inspect, in3d ? null : act.drc, s.view, s.selection);
  caption.replaceChildren(...parts.map(text => {
    const span = document.createElement('span');
    span.textContent = text;
    return span;
  }));
  if (!caption.hidden && (in3d || flipped || board2d.fab)) {
    const side = document.createElement('strong');
    side.textContent = flipped ? 'Bottom view' : 'Top view';
    caption.insertBefore(side, caption.lastChild);
  }

  // Selection pill
  const part = in3d && s.selection?.side ? s.selection : null;
  $('coords-pill').hidden = in3d;
  $('selection-this').hidden = in3d ? !part : !s.selection;
  $('selection-placement').hidden = !part;
  if (part) {
    const [x, y] = part.point_mm;
    $('selection-placement').textContent = [
      displayPcbText(part.package), part.side, `${x}, ${y} mm`, `${part.rotation_deg}°`,
    ].filter(Boolean).join(' · ');
  }
  const asmGroupLabel = isPcbMode && asmOverlay.active && asmOverlay.group
    ? (() => {
        const st = groupStatus(asmOverlay.group, asmOverlay.placedKeys);
        return `Assemble · ${asmOverlay.group.refs.join(', ')} · ${asmOverlay.group.label} (${st.placed}/${st.total} placed)`;
      })()
    : '';
  const drillGroupLabel = isPcbMode && drillOverlay.group
    ? (() => {
        const g = drillOverlay.group;
        const typeText = g.type === 'Slot' ? `Slot · ${g.plated ? 'PTH' : 'NPTH'}` : g.type;
        return `${g.size_label} ${typeText} · ${g.count} ${g.count === 1 ? 'hole' : 'holes'} (${g.tool})`;
      })()
    : isPcbMode && dfmOverlay ? dfmOverlay.label
    : isPcbMode && lengthOverlay ? lengthOverlay.label
    : '';
  const pcbHint = board2d.tool === 'measure' ? 'Tap two points · Clear to reset'
    : board2d.tool === 'mark' ? 'Tap tracks and vias, or drag an area'
    : 'Tap a pad, trace, via, or DRC ring';
  $('selection-label').textContent = in3d ? part?.label || asmGroupLabel || drillGroupLabel || 'Tap a part · Drag to rotate'
    : s.selection ? s.selection.label
    : asmGroupLabel ? asmGroupLabel
    : drillGroupLabel ? drillGroupLabel
    : isPcbMode && act ? pcbHint
    : proj ? `${proj.meta.name} (${s.viewMode}) · tap any block, symbol, or ERC ring`
    : 'No project loaded';

  // Proposal banner + Route tab card
  const prop = s.proposal;
  $('proposal-banner').hidden = !prop || !isPcbMode;
  $('proposal-card').hidden = !prop;
  if (prop) {
    const d = prop.diff;
    $('proposal-title').textContent = prop.engine === 'manual'
      ? 'Proposal (manual edits)'
      : `Proposal (${prop.engine.toUpperCase()} · ${Math.round(prop.ms)} ms)`;
    $('proposal-meta').textContent = `Open ${d.open_before} → ${d.open_after} · ${fmtVias(d.vias_after)} · ${d.length_after_mm} mm · DRC ${prop.drc.error_count} err / ${prop.drc.warning_count} warn`;
    $('proposal-diff-body').innerHTML =
      `<div class="kpi-strip">` +
      `<div class="kpi"><strong>${d.open_before} → ${d.open_after}</strong><span>Open</span></div>` +
      `<div class="kpi"><strong>${d.vias_after}</strong><span>Vias</span></div>` +
      `<div class="kpi"><strong>${d.length_after_mm}</strong><span>Length mm</span></div>` +
      `<div class="kpi"><strong>${d.changed_net_count}</strong><span>Changed nets</span></div>` +
      `</div>` +
      `<p class="hint" style="margin-top:8px">SHA-256: <code>${escapeHtml(prop.sha256.slice(0, 16))}…</code></p>`;
  }

  // On mobile the caption and banners take space. Size the bitmap after all of them
  // have switched, before a tool or PNG download can read the newly visible canvas.
  board2d.setAssemble(asmOverlay);
  board2d.setDrills(drillOverlay);
  board2d.setNetGroup(lengthOverlay);
  if (in3d) {
    board3d.show(act.inspect, {
      root: s.history[0], symbols: sourceSymbols, boardBytes: act.boardBytes,
      selectedRef: part?.ref, colour: board2d.mask, flipped: board2d.flipped,
      assemble: asmOverlay,
      drills: drillOverlay,
      nets: lengthOverlay,
    });
    if (!in3d) return; // WebGL failed and onUnavailable has already restored 2D.
  } else {
    board3d.close();
    if (isPcbMode) {
      board2d.resize();
      if (was3d) board2d.draw();
    } else schematic2d.resize();
  }

  // KPI strip in Designer tab (adapts smoothly to Blocks/Schematic vs PCB!)
  const cost = proj && estimateProjectCost(proj, s.costQty);
  if (isPcbMode && act) {
    const st = act.inspect.stats;
    $('board-kpi-strip').innerHTML =
      `<div class="kpi"><strong>${st.open_connections}</strong><span>Open</span></div>` +
      `<div class="kpi"><strong>${st.total_vias}</strong><span>Vias</span></div>` +
      `<div class="kpi"><strong>${Math.round(st.total_length_mm)}</strong><span>mm copper</span></div>` +
      `<div class="kpi"><strong>${act.drc.error_count}/${act.drc.warning_count}</strong><span>DRC e/w</span></div>`;
  } else if (proj) {
    const erc = proj.erc || { error_count: 0, warning_count: 0 };
    $('board-kpi-strip').innerHTML =
      `<div class="kpi"><strong>${proj.schematic.symbols.length}</strong><span>Parts</span></div>` +
      `<div class="kpi"><strong>${proj.schematic.nets.length}</strong><span>Nets</span></div>` +
      `<div class="kpi"><strong>${erc.error_count}/${erc.warning_count}</strong><span>ERC e/w</span></div>` +
      `<div class="kpi"><strong>$${cost.bom_per_board_usd.toFixed(2)}</strong><span>BOM/ea</span></div>`;
  } else {
    $('board-kpi-strip').innerHTML = '';
  }

  // Chat log
  renderChatLog(s.messages);

  // Guided button
  const next = designer.guidedNextPrompt();
  const gBtn = $('guided-next-btn');
  gBtn.textContent = `${next.label} →`;
  gBtn.disabled = s.busy || aiRunning;

  // Parts tab
  renderPartsTab(proj, s, cost, act, pcbStale);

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
  renderErcIssues(proj);
  $('erc-detail-box').hidden = s.selectedIssueDetail?.kind !== 'erc';
  if (proj && erc) {
    const ercSum = $('erc-summary-box');
    ercSum.className = `status-box ${erc.error_count > 0 ? 'err' : erc.warning_count > 0 ? 'warn' : ''}`;
    ercSum.textContent = explainErcSummary(erc);
    const hasUartConflict = erc.issues.some((i) => i.code === 'output_conflict' && /UART/i.test(i.net || ''));
    $('fix-uart-btn').hidden = !hasUartConflict;
    $('fix-uart-btn').disabled = s.busy;

    $('erc-unsupported-list').innerHTML = (erc.unsupported_rules || [])
      .map((u) => `<li>${escapeHtml(u)}</li>`)
      .join('');
  }

  renderDrcIssues(act?.drc.issues);
  if (act) {
    const sumBox = $('drc-summary-box');
    sumBox.className = `status-box ${act.drc.error_count > 0 ? 'err' : act.drc.warning_count > 0 ? 'warn' : ''}`;
    sumBox.textContent = explainDrcSummary(act.drc, true);

    renderDrcDetail();

    $('drc-unsupported-list').innerHTML = (act.drc.unsupported_rules || [])
      .map((u) => `<li>${escapeHtml(u)}</li>`)
      .join('');
  } else {
    $('drc-detail-box').hidden = true;
    $('drc-summary-box').className = 'status-box';
    $('drc-summary-box').textContent = proj
      ? 'Compile the verified schematic to PCB first to run physical DRC.'
      : 'Load a board to run DRC.';
    $('drc-unsupported-list').innerHTML = '';
  }

  renderDfm(act, pcbStale, prop, rev);
  updateCopperBalance({ board: act, visible: activeTab === 'checks', stale: pcbStale, proposal: Boolean(prop), revision: rev?.revision });

  // Route tab: use the same inspection as the canvas and the Open KPI.
  renderNetLists(act?.inspect, s, pcbStale, canCompile);
  $('compile-card').hidden = !proj;
  if (proj) {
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
    s.busy || !cur || pcbStale || (s.enginePref === 'server' && (!s.serverConsent || !s.serverAvailable));

  // Board and fabrication files always use the approved PCB, even during a preview.
  const exportNotice = $('export-notice');
  const isDsn = cur?.format === 'dsn';
  const canExportFab = !!cur && !pcbStale && !isDsn;
  const stats = cur?.inspect.stats;
  const warning = canExportFab ? fabricationWarning(stats.open_connections, stats.pour_zones > 0) : '';
  $('export-hint').hidden = pcbStale || !!warning;
  $('export-recompile-btn').hidden = !pcbStale;
  exportNotice.className = pcbStale || warning ? 'status-box warn' : 'hint';
  let notice = warning;
  if (pcbStale) {
    notice = canCompile
      ? 'PCB out of date. Recompile before generating Gerbers and drill files.'
      : 'PCB out of date. Fix schematic errors in Checks, then recompile before generating fabrication files.';
  } else if (!cur && proj) {
    notice = 'Compile and autoroute the Zigbee schematic first to export KiCad board and Gerber/Excellon files.';
  } else if (isDsn) {
    notice =
      'Specctra .dsn routing produces a .ses session file. Import the .ses into KiCad (.kicad_pcb) before exporting Gerbers and drill files.';
  } else if (prop) {
    const count = warning ? ` with ${fmtOpenConnections(stats.open_connections)}` : '';
    notice = `Board and fabrication files use approved Revision ${rev.revision}${count}. Apply the pending proposal to include its routing.`;
  }
  exportNotice.hidden = !notice;
  if (exportNotice.textContent !== notice) exportNotice.textContent = notice;
  $('dl-board-btn').textContent = pcbStale ? 'Download previous PCB (.kicad_pcb)' : 'Download board (.kicad_pcb / .ses)';
  $('dl-board-btn').disabled = !cur || s.busy;
  $('project-file-card').hidden = !proj;
  $('save-project-btn').disabled = s.busy;
  $('gen-fab-btn').disabled = !canExportFab || s.busy;
  $('dl-cpl-btn').disabled = !canExportFab || s.busy;
  $('cpl-hint').textContent = isDsn ? 'DSN files lack complete placement data. Open the KiCad PCB to export a CPL.'
    : pcbStale ? 'Recompile the PCB to update component placements.'
    : !cur ? 'Compile or open a KiCad PCB to export component placements.'
    : `Approved Revision ${rev.revision} · mm, Y up. Verify PCB positions and rotations before assembly. 3D bodies are estimates.`;

  renderStl();
  renderDrills(act, cur, pcbStale, prop, rev, s);
  updateFabDrawing(activeTab === 'export');
  updatePanel(activeTab === 'export');

  // A PNG follows the visible canvas, including a pending proposal or a previous PCB.
  let pngLabel = '';
  if (s.viewMode === 'blocks' && proj?.blocks.length) pngLabel = 'Blocks';
  if (s.viewMode === 'schematic' && proj?.schematic.symbols.length) pngLabel = 'Schematic';
  if (isPcbMode && act?.inspect) pngLabel = prop ? 'PCB preview' : pcbStale ? 'Previous PCB' : 'PCB';
  if (in3d) pngLabel += ' · 3D';
  $('view-png-label').textContent = pngLabel || 'No active view';
  $('dl-view-png-btn').disabled = !pngLabel || s.busy;

  // The cursor marks a project step, even when its PCB is out of date.
  $('revision-history').hidden = !s.history.length;
  $('history-current').textContent = rev ? `Rev ${rev.revision}` : '';
  const revisions = s.history.map(({ revision, label }, index) => {
    const current = index === s.cursor;
    const status = current ? 'Current' : index > s.cursor ? 'Can redo' : '';
    return `<li${current ? ' aria-current="step"' : ''}><strong>Rev ${revision}</strong>` +
      `<span>${escapeHtml(label)}</span>${status ? `<strong>${status}</strong>` : ''}</li>`;
  }).reverse().join('');
  if (revisions !== renderedRevisions) {
    $('revision-list').innerHTML = revisions;
    renderedRevisions = revisions;
  }

  $('fab-results').hidden = !s.fabCache;
  $('fab-warning').hidden = !s.fabCache || !warning;
  $('fab-warning').textContent = s.fabCache ? warning : '';
  if (s.fabCache) {
    const m = s.fabCache.manifest;
    const source = prop ? `Approved Revision ${rev.revision} · ${m.design_name}` : m.design_name;
    $('fab-summary').textContent = `${source}: ${fmtMm(m.width_mm, 1)} × ${fmtMm(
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
    : aiRunning
      ? `AI responding (${aiConfig.publicState().model})…`
      : s.selection
        ? `${s.selection.label} · Rev ${rev?.revision ?? 0}`
        : isPcbMode && act
          ? `Rev ${rev?.revision ?? 0}${s.proposal ? '→Prev' : ''} · ${act.inspect.design_name} · ${act.inspect.stats.open_connections} open · ${fmtVias(act.inspect.stats.total_vias)}`
          : proj
            ? `Rev ${rev?.revision ?? 0} · ${proj.meta.name}${proj.requirements.usb_connector?.value ? ` · ${proj.requirements.usb_connector.value}` : ''} · ERC ${proj.erc?.passed ? 'PASS' : `${proj.erc?.error_count} err`}`
            : 'Ready';
  $('engine-badge').textContent = s.serverAvailable ? 'WASM + Server fallback' : 'WASM · offline ready';

  renderBridgeState();
  renderChatMode();
}

// Measure the model only while its card can be read, and once per board.
let stlModel = {};
function renderStl() {
  const cur = store.current(), proj = store.currentProject();
  const stale = !!proj?.stale?.pcb;
  const includeComponents = $('stl-components').checked;
  const ready = !!cur && !stale;
  if (ready && activeTab === 'export') {
    const symbols = proj?.schematic.symbols;
    if (stlModel.inspect !== cur.inspect || stlModel.symbols !== symbols || stlModel.includeComponents !== includeComponents) {
      stlModel = { inspect: cur.inspect, symbols, includeComponents };
      try {
        Object.assign(stlModel, measureStl(cur, symbols, { includeComponents }));
      } catch (error) {
        console.warn('3D model:', error.message);
        stlModel.error = 'Could not build a 3D model of this board outline.';
      }
    }
  }
  const { size_mm, board_mm, skipped_openings: skipped, error } = ready ? stlModel : {};
  const size = mm => `${mm.map(v => Number(v.toFixed(2))).join(' × ')} mm`;
  $('stl-components').disabled = !ready;
  $('dl-stl-btn').disabled = !ready || !!error || store.state.busy;
  $('stl-size').textContent = size_mm ? size(size_mm) : '';
  $('stl-hint').textContent = stale ? 'Recompile the PCB to update the 3D model.'
    : !cur ? 'Compile or open a PCB to export a 3D model.'
    : error || (!board_mm ? '' : [
      `Approved Revision ${store.currentRev().revision}`,
      includeComponents ? `· PCB ${size(board_mm)}. Component bodies are estimates.` : '· Bare board.',
      cur.format === 'dsn' ? 'DSN files can lack drill sizes and board thickness.' : '',
      skipped ? `${skipped} ${skipped === 1 ? 'opening' : 'openings'} could not be included.` : '',
    ].filter(Boolean).join(' '));
}

// Measured on the PCB in view, and only while Checks is open.
function updateDfm(act, s) {
  if (act?.inspect !== dfmInspect) {
    dfmInspect = act?.inspect ?? null;
    dfmMeasured = dfmReport = null;
    dfmSelected = dfmError = '';
  }
  if (activeTab === 'checks' && act && !dfmMeasured && !dfmError) {
    try {
      dfmMeasured = measureDfm(act);
    } catch (err) {
      dfmError = String(err?.message || err); // An odd file must not stop the rest of the page.
    }
  }
  if (activeTab !== 'checks' || !dfmMeasured) {
    dfmOverlay = null;
    dfmSelected = ''; // Leaving Checks ends the mark, so coming back never moves the camera.
    return;
  }
  if (dfmReport?.profile.id !== dfmProfile) dfmReport = checkDfm(dfmMeasured, dfmProfile);
  // A later tap, DRC row or schematic view takes over from the mark.
  if (s.selection || s.view.focus_issue || s.viewMode !== 'pcb') dfmSelected = '';
  const rule = dfmReport.rules.find((r) => r.id === dfmSelected);
  if (!rule) dfmOverlay = null;
  else if (dfmOverlay?.rule !== rule) {
    const { spot } = rule;
    dfmOverlay = {
      rule,
      groupId: spot ? `dfm:${dfmProfile}:${rule.id}` : '',
      group: null,
      // Leave room inside the ring to see the place itself.
      holes: (spot?.shapes ?? []).map((shape) => ({
        ...shape, mark: true, diameter_mm: shape.diameter_mm + 0.6,
        slot_length_mm: shape.slot_length_mm && shape.slot_length_mm + 0.6,
      })),
      focus: spot && { x_mm: rule.location_mm[0], y_mm: rule.location_mm[1], span_mm: dfmSpan(spot) },
      label: `${rule.label} ${rule.measured}`,
    };
  }
}

const dfmSpan = (spot) => Math.max(6, spot.span_mm * 1.6);

function focusLengthGroup() {
  const bounds = paddedGroupBounds(lengthOverlay?.bounds_mm, store.active('active')?.inspect.bounds_mm);
  if (!in3d && bounds) board2d.focusBounds(bounds); // 3D follows the overlay's own focus.
}

// Turn on the layers the lit group uses. The canvas shows its pads by itself.
function showLengthLayers() {
  if (!lengthOverlay) return;
  const { front, back } = store.state.view;
  const last = store.active('active').inspect.layers.length - 1;
  const view = {
    ...(lengthOverlay.layers.has(0) && !front ? { front: true } : {}),
    ...(lengthOverlay.layers.has(last) && !back ? { back: true } : {}),
  };
  if (!Object.keys(view).length) return;
  store.setSelection(null, view);
  commands.syncCanvases();
}

// All nets of a group at once, on whichever view of the PCB is open.
function toggleLengthGroup(id) {
  if (!id || id === lengthSelected) {
    lengthSelected = '';
    renderAll();
    return;
  }
  assembleSelectedGroupId = '';
  drillSelectedId = '';
  dfmSelected = '';
  // Any selection takes over from the group, so clear it first.
  store.setSelection(null, {
    mode: 'pcb', highlight_net: '', highlight_component: '', focus_issue: '',
  });
  commands.syncCanvases();
  lengthSelected = id;
  renderAll();
  showLengthLayers();
  focusLengthGroup();
}

function clearDfm() {
  dfmSelected = '';
  renderAll();
}

function focusDfm() {
  const { rule } = dfmOverlay;
  if (!rule.spot) {
    if (in3d) board3d.fit();
    else board2d.fit();
    return;
  }
  const { side } = rule.spot;
  if (in3d) {
    if (side) board3d.setSide(side === 'back');
    renderAll();
    return;
  }
  // CAD shows both sides, Fab only one.
  if (board2d.fab && side && board2d.flipped !== (side === 'back')) {
    board2d.flip();
    renderAll();
  }
  const [x, y] = rule.location_mm;
  const half = dfmSpan(rule.spot) / 2;
  board2d.focusBounds([x - half, y - half, x + half, y + half]);
}

function toggleDfmRule(id) {
  if (dfmSelected === id) return clearDfm();
  const { spot } = dfmReport.rules.find((r) => r.id === id);
  // Any selection takes over from the mark, so clear it first. Keep a net highlight, and show the copper.
  store.setSelection(null, { mode: 'pcb', focus_issue: '', ...(spot?.side ? { [spot.side]: true } : {}) });
  commands.syncCanvases();
  dfmSelected = id;
  renderAll();
  focusDfm();
}

const DFM_STATUS = { pass: 'Pass', warn: 'Review', fail: 'Fail', unknown: 'Unknown' };

function renderDfm(act, stale, proposal, rev) {
  $('dfm-card').hidden = !act;
  if (!act || activeTab !== 'checks') return;
  const pill = $('dfm-status');
  $('dfm-rules').hidden = $('dfm-note').hidden = !dfmReport;
  if (!dfmReport) {
    pill.className = 'unknown';
    pill.textContent = 'Not measured';
    $('dfm-basis').textContent = `Could not measure this PCB. ${dfmError}`;
    return;
  }
  const { profile, status, rules, counts, not_checked } = dfmReport;
  pill.className = status;
  pill.textContent = `${profile.name}: ${counts.fail ? `${counts.fail} to fix` : counts.warn ? `${counts.warn} to review`
    : counts.unknown ? `${counts.unknown} unknown` : 'Pass'}`;
  $('dfm-clear-btn').hidden = !dfmSelected;
  $('dfm-basis').textContent = stale ? 'Previous PCB. Recompile to check the current schematic.'
    : proposal ? 'Measured on the routing proposal in view.' : `Measured on approved Revision ${rev.revision}.`;
  if (renderedDfm !== dfmReport) {
    renderedDfm = dfmReport;
    const link = document.createElement('a');
    Object.assign(link, { href: profile.source, target: '_blank', rel: 'noopener noreferrer', textContent: `${profile.name}’s published limits` });
    $('dfm-note').replaceChildren(link, ` read ${profile.checked}. ${DFM_DISCLAIMER}`);
    $('dfm-unchecked').innerHTML = not_checked.map((t) => `<li>${escapeHtml(t)}</li>`).join('');
    const focused = $('dfm-rules').contains(document.activeElement) && document.activeElement.dataset.dfm;
    $('dfm-rules').replaceChildren(...rules.map((rule) => {
      const li = document.createElement('li');
      const row = document.createElement(rule.spot || rule.bounds_mm ? 'button' : 'div');
      if (row.tagName === 'BUTTON') row.type = 'button';
      row.className = `dfm-rule ${rule.status}`;
      row.dataset.dfm = rule.id;
      const places = rule.places > 1 ? ` · ${rule.places} places` : '';
      row.innerHTML =
        `<span class="dfm-name">${escapeHtml(rule.label)}</span><span class="dfm-pill">${DFM_STATUS[rule.status]}</span>` +
        `<span class="dfm-values"><strong>${escapeHtml(rule.measured)}</strong>${rule.limit ? ` <span>limit ${escapeHtml(rule.limit)}${rule.approximate ? ' (approx.)' : ''}</span>` : ''}</span>` +
        `<span class="dfm-detail">${escapeHtml(rule.detail)}${places}</span>` +
        (rule.note ? `<span class="dfm-detail dfm-why">${escapeHtml(rule.note)}</span>` : '');
      li.append(row);
      return li;
    }));
    if (focused) $('dfm-rules').querySelector(`button[data-dfm="${focused}"]`)?.focus();
  }
  for (const row of $('dfm-rules').querySelectorAll('button')) {
    row.setAttribute('aria-pressed', String(row.dataset.dfm === dfmSelected));
  }
}

function toggleDrillGroup(groupId) {
  const group = drillSummaryCache?.groups.find((g) => g.id === groupId) || null;
  if (!group || drillSelectedId === groupId) {
    drillSelectedId = '';
    renderAll();
    return;
  }
  drillSelectedId = group.id;
  const act = store.active('active');
  const s = store.state;
  const hadSelection = Boolean(
    s.selection || s.view.highlight_net || s.view.highlight_component || s.view.focus_issue
  );
  if (hadSelection) {
    store.setSelection(null, {
      mode: 'pcb',
      highlight_net: '',
      highlight_component: '',
      focus_issue: '',
    });
    commands.syncCanvases();
  } else if (act && s.viewMode !== 'pcb') {
    store.setViewMode('pcb');
    commands.syncCanvases();
  } else {
    renderAll();
  }
  if (!in3d && act && group.bounds_mm) {
    const bounds = paddedGroupBounds(group.bounds_mm, act.inspect?.bounds_mm);
    if (bounds) board2d.focusBounds(bounds);
  }
}

function renderDrills(act, cur, pcbStale, prop, rev, s) {
  const badge = $('drills-badge');
  const clearBtn = $('drills-clear-btn');
  const dlBtn = $('dl-drills-btn');
  const summaryEl = $('drills-summary');
  const listWrap = $('drills-list-wrap');
  const listEl = $('drills-list');
  const hintEl = $('drills-hint');

  const summary = drillSummaryCache;
  const approved = drillApprovedCache;
  const hasActive = Boolean(act && summary);
  const canDownload = Boolean(cur && !pcbStale && !s.busy && approved && approved.total_holes > 0);
  dlBtn.disabled = !canDownload;
  clearBtn.hidden = !drillSelectedId || !hasActive;

  if (!hasActive) {
    badge.hidden = true;
    summaryEl.hidden = true;
    renderedDrillSummary = '';
    listWrap.hidden = true;
    if (drillListSignature) {
      drillListSignature = '';
      listEl.replaceChildren();
    }
    hintEl.textContent = 'Compile or open a PCB to inspect drill sizes and export a Drill CSV.';
    return;
  }

  badge.hidden = false;
  badge.textContent = String(summary.total_holes);

  const typeChips = ['Via', 'PTH', 'NPTH', 'Slot']
    .filter((t) => summary.by_type[t] > 0)
    .map((t) => `<span class="drill-type ${t.toLowerCase()}">${summary.by_type[t]} ${t}</span>`)
    .join('');
  const sizeWord = summary.unique_sizes === 1 ? 'size' : 'sizes';
  const holeWord = summary.total_holes === 1 ? 'hole' : 'holes';
  const summaryHtml =
    `<strong>${summary.total_holes} ${holeWord} · ${summary.unique_sizes} ${sizeWord}</strong>${typeChips}`;
  summaryEl.hidden = false;
  if (summaryHtml !== renderedDrillSummary) {
    summaryEl.innerHTML = summaryHtml;
    renderedDrillSummary = summaryHtml;
  }

  const sig = summary.groups.map((g) => `${g.id}:${g.tool}:${g.count}`).join(';');
  if (sig !== drillListSignature) {
    drillListSignature = sig;
    listEl.replaceChildren(
      ...summary.groups.map((g) => {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.drillId = g.id;
        btn.setAttribute('aria-pressed', String(g.id === drillSelectedId));
        const typeLabel = g.type === 'Slot' ? `Slot · ${g.plated ? 'PTH' : 'NPTH'}` : g.type;
        const platingWord = g.plated ? 'plated' : 'unplated';
        btn.setAttribute(
          'aria-label',
          `Highlight ${g.tool}, ${g.size_label}, ${g.type}, ${platingWord}, ${g.count} ${g.count === 1 ? 'hole' : 'holes'}`
        );
        btn.innerHTML =
          `<span class="drill-tool mono">${escapeHtml(g.tool)}</span>` +
          `<span class="drill-size mono">${escapeHtml(g.size_label)}</span>` +
          `<span class="drill-type ${g.type.toLowerCase()}">${escapeHtml(typeLabel)}</span>` +
          `<strong class="drill-qty mono">${g.count}</strong>`;
        li.append(btn);
        return li;
      })
    );
  } else {
    for (const btn of listEl.querySelectorAll('[data-drill-id]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.drillId === drillSelectedId));
    }
  }

  listWrap.hidden = summary.groups.length === 0;

  const toolNote = ' Table tool IDs (T1…) group by type and may differ from .drl.';
  if (summary.total_holes === 0 && summary.dsn_partial) {
    hintEl.textContent =
      '0 drill holes found. Specctra DSN files can omit pad drill diameters — open the KiCad .kicad_pcb for a full drill table.';
  } else if (summary.total_holes === 0) {
    hintEl.textContent = 'No drilled holes or slots found on this board.';
  } else if (pcbStale) {
    hintEl.textContent = 'Schematic changed — showing previous PCB. Recompile to update and export Drill CSV.';
  } else if (prop) {
    hintEl.textContent =
      `Proposal preview · Click a size to highlight holes in 2D, Fab, or 3D. Download Drill CSV uses approved Revision ${rev.revision}.${toolNote}`;
  } else {
    const dsnNote = summary.dsn_partial ? ' Specctra DSN files can omit pad drills.' : '';
    hintEl.textContent =
      `Approved Revision ${rev.revision} · Click a size to highlight holes in 2D, Fab, or 3D.${toolNote}${dsnNote}`;
  }
}

function openModal(title, mode, html) {
  hideDropOverlay();
  $('modal-title').textContent = title;
  $('modal-dialog').dataset.mode = mode;
  $('modal-body').innerHTML = html;
  $('modal-backdrop').hidden = false;
}

function closeModal() {
  $('modal-backdrop').hidden = true;
}

function sharedOriginNote(what) {
  return `<div class="status-box warn" id="shared-origin-note">Other sites share this page's address and its browser storage, so ${what}. To have it remembered, open BoardLab at <a href="${HOME_URL}">${HOME_URL}</a>.</div>`;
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
    `<p class="hint">Connect Claude, Codex, Cursor, or any Streamable HTTP MCP client directly to this browser tab. The address contains a 144-bit secret code; treat it like a password.</p>
     <div class="status-box ${b.status === 'error' ? 'warn' : ''}"><strong>Status:</strong> ${escapeHtml(
       b.status
     )} — ${escapeHtml(b.note || 'Not connected')}</div>
     ${b.tabOnly ? sharedOriginNote('this MCP address is not saved: a reload makes a new one') : ''}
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

function renderAiSettingsModal() {
  const ai = aiConfig.publicState();
  const providerOpts = PROVIDER_LIST.map(
    (p) => `<option value="${escapeHtml(p.id)}"${p.id === ai.provider ? ' selected' : ''}>${escapeHtml(p.label)}</option>`
  ).join('');

  openModal(
    'Browser AI settings (BYOK / local LLM)',
    'ai-settings',
    `<div class="status-box warn">
       <strong>Direct from your browser — your own account &amp; billing:</strong>
       API calls go straight from this tab to the provider you choose. BoardLab and <code>vibedit.app</code> never proxy requests or receive your key. Cloud provider calls are billed directly to your own API account.
     </div>
     <form id="ai-settings-form" class="ai-form" autocomplete="off">
       <label class="ai-field">
         <span>Provider</span>
         <select id="ai-provider-select">${providerOpts}</select>
       </label>
       <label class="ai-field" id="ai-url-field">
         <span>Endpoint Base URL</span>
         <input id="ai-url-input" type="url" autocomplete="off" spellcheck="false" />
       </label>
       <label class="ai-field">
         <span>Model</span>
         <input id="ai-model-input" type="text" autocomplete="off" spellcheck="false" />
       </label>
       <label class="ai-field">
         <span>API Key</span>
         <input id="ai-key-input" type="password" autocomplete="off" spellcheck="false" />
         <span id="ai-key-status" class="ai-key-status"></span>
       </label>
       ${ai.canRemember ? '' : sharedOriginNote('your key is not saved: a reload forgets it')}
       <label class="checkbox-row" ${ai.canRemember ? '' : 'hidden'}>
         <input type="checkbox" id="ai-remember-chk" />
         <span>Remember key on this device (<code>localStorage</code>). Leave unchecked for tab-only <code>sessionStorage</code>.</span>
       </label>
       <p id="ai-cors-note" class="hint" style="margin:0"></p>
       <div id="ai-modal-error" class="status-box err" hidden></div>
       <div class="btn-row" style="flex-wrap:wrap">
         <button type="button" id="ai-clear-key-btn" class="btn-ghost">Clear saved key</button>
         <button type="button" id="ai-disable-btn" class="btn-ghost" ${ai.active ? '' : 'hidden'}>Disable AI</button>
         <button type="submit" id="ai-save-btn" class="btn-primary">Save &amp; enable AI</button>
       </div>
     </form>`
  );

  const provSel = $('ai-provider-select');
  const urlField = $('ai-url-field');
  const urlInput = $('ai-url-input');
  const modelInput = $('ai-model-input');
  const keyInput = $('ai-key-input');
  const keyStatus = $('ai-key-status');
  const rememberChk = $('ai-remember-chk');
  const corsNote = $('ai-cors-note');
  const errBox = $('ai-modal-error');

  rememberChk.checked = ai.rememberKey;
  urlInput.value = ai.baseUrl;
  modelInput.value = ai.model;

  function syncProviderFields(isSwitch) {
    const spec = PROVIDERS[provSel.value] || PROVIDERS.anthropic;
    if (isSwitch) {
      urlInput.value = spec.defaultBaseUrl;
      modelInput.value = spec.defaultModel;
      keyInput.value = '';
    }
    urlInput.readOnly = !spec.editableBaseUrl;
    urlField.hidden = !spec.editableBaseUrl;
    corsNote.textContent = spec.corsNote;

    const cur = aiConfig.publicState();
    const hasSameProviderKey = cur.hasKey && cur.provider === spec.id;
    keyInput.placeholder = hasSameProviderKey
      ? 'Leave blank to keep saved key, or paste a new key'
      : spec.keyPlaceholder;
    if (hasSameProviderKey) {
      keyStatus.textContent = `Key ${{ local: 'stored in localStorage', session: 'stored in sessionStorage' }[cur.keyStorage] ?? 'kept in memory until you reload'} (never shown in DOM or sent to vibedit).`;
    } else if (!spec.requiresKey) {
      keyStatus.textContent = 'API key is optional for local servers.';
    } else {
      keyStatus.textContent = 'No key stored yet.';
    }
    errBox.hidden = true;
  }

  syncProviderFields(false);
  provSel.addEventListener('change', () => syncProviderFields(true));

  $('ai-clear-key-btn').addEventListener('click', () => {
    if (aiRunning) aiAgent.abort();
    aiConfig.clearKey();
    keyInput.value = '';
    rememberChk.checked = false;
    syncProviderFields(false);
    showToast('Cleared saved API key from browser storage');
  });

  $('ai-disable-btn').addEventListener('click', () => {
    if (aiRunning) aiAgent.abort();
    aiConfig.setEnabled(false);
    closeModal();
    showToast('Browser AI turned off (back to Demo · local commands)');
  });

  $('ai-settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    errBox.hidden = true;
    if (aiRunning) aiAgent.abort();
    const prev = aiConfig.publicState();
    try {
      const next = aiConfig.configure({
        provider: provSel.value,
        baseUrl: urlInput.value,
        model: modelInput.value,
        apiKey: keyInput.value,
        keepExistingKey: true,
        rememberKey: rememberChk.checked,
        enabled: true,
      });
      keyInput.value = '';
      const switchedTarget = prev.provider !== next.provider || prev.endpointOrigin !== next.endpointOrigin;
      if (switchedTarget) {
        const hadHistory = aiAgent.historyLength() > 0;
        aiAgent.reset();
        showToast(
          hadHistory
            ? `Browser AI switched to ${next.providerShortLabel} (${next.model}) — cleared prior LLM history`
            : `Browser AI enabled: ${next.providerLabel} (${next.model})`
        );
      } else {
        showToast(`Browser AI enabled: ${next.providerLabel} (${next.model})`);
      }
      closeModal();
    } catch (err) {
      errBox.textContent = String(err?.message || err);
      errBox.hidden = false;
    }
  });
}

// Event bindings
$('modal-close').addEventListener('click', closeModal);
$('modal-backdrop').addEventListener('click', (e) => {
  if (e.target === $('modal-backdrop')) closeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!dropOverlay.hidden) hideDropOverlay();
  else if (!$('modal-backdrop').hidden) closeModal();
  else if (isWorkspaceBlocked() || e.target.isContentEditable || e.target.closest('input, textarea, select')) return;
  else if (assembleSelectedGroupId && isAssembleActive(store.active('active'))) {
    assembleSelectedGroupId = '';
    renderAll();
  }
  else if (drillSelectedId && activeTab === 'export') {
    drillSelectedId = '';
    renderAll();
  }
  else if (dfmOverlay) clearDfm();
  else if (lengthOverlay && (in3d || board2d.tool !== 'measure' || !board2d.hasMeasurement)) toggleLengthGroup('');
  else if (in3d && store.state.selection?.side) select3D(null);
  else if (in3d) $('pcb-3d-btn').click();
  else if (store.state.viewMode === 'pcb' && board2d.tool === 'measure') board2d.clearMeasure();
  else if (activeTab === 'route' && !$('clear-net-btn').hidden) highlightNet('');
  else clearMarking();
});

// Shortcuts click the toolbar buttons, so a disabled button also disables its keys.
function shortcutButton(e) {
  if (e.altKey) return '';
  if (e.ctrlKey || e.metaKey) {
    const key = e.key.toLowerCase();
    if (key === 'z') return e.shiftKey ? 'redo-btn' : 'undo-btn';
    return key === 'y' && e.ctrlKey && !e.metaKey && !e.shiftKey ? 'redo-btn' : '';
  }
  if (store.state.viewMode === 'pcb' && e.key.toLowerCase() === 'f' && !e.repeat) return 'flip-btn';
  return { '+': 'zoom-in-btn', '=': 'zoom-in-btn', '-': 'zoom-out-btn', 0: 'fit-btn' }[e.key] || '';
}

document.addEventListener('keydown', (e) => {
  const id = shortcutButton(e);
  if (!id || e.target.isContentEditable || e.target.closest('input, textarea')) return;
  const inSelect = e.target.closest('select');
  // A select keeps its own keys, such as 0 to find an option.
  if (inSelect && !e.ctrlKey && !e.metaKey) return;
  // Even when nothing is clicked below: Chromium would undo typing in a field that has lost focus.
  e.preventDefault();
  if (inSelect || isWorkspaceBlocked() || !dropOverlay.hidden) return;
  $(id).click();
});
$('connect-btn').addEventListener('click', renderConnectModal);
$('agent-banner').addEventListener('click', renderConnectModal);
$('mode-mcp-btn').addEventListener('click', renderConnectModal);
$('mode-ai-btn').addEventListener('click', renderAiSettingsModal);
$('mode-ai-clear-btn').addEventListener('click', () => {
  aiAgent.reset();
  store.clearMessages();
  showToast('Cleared AI conversation history');
});
$('mode-ai-off-btn').addEventListener('click', () => {
  if (aiRunning) aiAgent.abort();
  aiConfig.setEnabled(false);
  showToast('Browser AI turned off (Demo · local commands)');
});
$('chat-stop-btn').addEventListener('click', () => {
  aiAgent.abort();
  showToast('Stopping AI response…');
});
// The renderer reuses the actual details nodes and never writes their open state.
// Watch expansion before the next streaming update, even if no scroll event fires.
new MutationObserver(records => {
  const log = $('chat-log');
  if (!log.clientHeight || !records.some(({ target }) => target.matches('.msg-trace'))) return;
  if (log.scrollHeight - log.clientHeight - log.scrollTop <= 1) scrollChatToLatest();
  else {
    detachChatFollow(log);
    chatAnchor = captureChatAnchor(log);
  }
}).observe($('chat-log'), { subtree: true, attributeFilter: ['open'] });

$('chat-log').addEventListener(
  'scroll',
  () => {
    const logEl = $('chat-log');
    if (!logEl || logEl.clientHeight <= 0) return;
    const curTop = logEl.scrollTop;
    const distFromBottom = logEl.scrollHeight - logEl.clientHeight - curTop;
    const movedUp = curTop < chatLastScrollTop - 0.5;
    const movedDown = curTop > chatLastScrollTop + 0.5;
    chatLastScrollTop = curTop;
    if (logEl.scrollHeight <= logEl.clientHeight + 2) {
      chatFollow = true;
      chatHasUnread = false;
      chatAnchor = null;
    } else if (movedUp && distFromBottom > 0.5) {
      // Moving upward detaches follow immediately, even within CHAT_BOTTOM_SLOP.
      chatFollow = false;
      chatAnchor = captureChatAnchor(logEl);
    } else if (movedDown && isChatNearBottom(logEl)) {
      // Only re-attach within CHAT_BOTTOM_SLOP when scrolling downward toward the end.
      chatFollow = true;
      chatHasUnread = false;
      chatAnchor = null;
    } else if (!chatFollow) {
      chatAnchor = captureChatAnchor(logEl);
    }
    updateJumpLatestBtn();
  },
  { passive: true }
);
$('chat-log').addEventListener(
  'wheel',
  (e) => {
    if (e.deltaY < 0) detachChatFollow($('chat-log'));
  },
  { passive: true }
);
$('chat-log').addEventListener(
  'touchstart',
  (e) => {
    chatTouchMinY = e.touches.length === 1 ? e.touches[0].clientY : null;
  },
  { passive: true }
);
$('chat-log').addEventListener(
  'touchmove',
  (e) => {
    if (e.touches.length !== 1) {
      chatTouchMinY = null;
      return;
    }
    const y = e.touches[0].clientY;
    if (chatTouchMinY === null || y < chatTouchMinY) {
      chatTouchMinY = y;
    } else if (y > chatTouchMinY + 1) {
      // Finger moving down scrolls the log upward toward earlier messages.
      detachChatFollow($('chat-log'));
    }
  },
  { passive: true }
);
$('chat-log').addEventListener(
  'touchend',
  () => {
    chatTouchMinY = null;
  },
  { passive: true }
);
$('chat-log').addEventListener(
  'touchcancel',
  () => {
    chatTouchMinY = null;
  },
  { passive: true }
);
$('chat-jump-btn').addEventListener('click', () => {
  scrollChatToLatest({ restoreFocus: true });
});
$('chat-mode-toggle').addEventListener('click', (e) => {
  const button = e.currentTarget;
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
});
new ResizeObserver(() => {
  const logEl = $('chat-log');
  if (!logEl || logEl.clientHeight <= 0) return;
  if (logEl.scrollHeight <= logEl.clientHeight + 2) {
    chatFollow = true;
    chatHasUnread = false;
    chatAnchor = null;
    chatLastScrollTop = 0;
  } else if (chatFollow) {
    logEl.scrollTop = logEl.scrollHeight;
    chatLastScrollTop = logEl.scrollTop;
  } else if (chatAnchor) {
    restoreChatAnchor(logEl, chatAnchor);
    chatLastScrollTop = logEl.scrollTop;
  }
  updateJumpLatestBtn();
}).observe($('chat-log'));

$('theme-btn').addEventListener('click', () => {
  const next = toggleTheme();
  board2d.draw();
  board3d.draw();
  schematic2d.draw();
  showToast(`Theme switched to ${next}`);
});

$('pcb-3d-btn').addEventListener('click', () => {
  in3d = !in3d;
  renderAll();
  if (dfmOverlay) focusDfm();
  else if (lengthOverlay) focusLengthGroup();
});
$('fab-btn').addEventListener('click', () => {
  const was3d = in3d;
  board2d.setFab(in3d || !board2d.fab);
  in3d = false;
  renderAll();
  if (dfmOverlay) focusDfm();
  else if (was3d) focusLengthGroup();
});
$('mask-select').addEventListener('change', (event) => {
  board2d.setFab(board2d.fab, event.target.value);
  if (in3d) renderAll();
});
$('flip-btn').addEventListener('click', () => {
  if (in3d) return board3d.flip();
  board2d.flip();
  renderAll();
});
function activeViewer() {
  if (in3d) return board3d;
  return store.state.viewMode === 'pcb' ? board2d : schematic2d;
}
$('fit-btn').addEventListener('click', () => activeViewer().fit());
$('zoom-in-btn').addEventListener('click', () => activeViewer().zoomBy(1.25));
$('zoom-out-btn').addEventListener('click', () => activeViewer().zoomBy(0.8));

document.querySelectorAll('[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    commands.run('set_view', { mode: btn.dataset.mode, fit: true });
  });
});

function renderPcbTools() {
  const measuring = board2d.tool === 'measure';
  $('measure-btn').setAttribute('aria-pressed', String(measuring));
  $('mark-btn').setAttribute('aria-pressed', String(board2d.tool === 'mark'));
  const clear = $('clear-mark-btn');
  clear.title = measuring ? 'Clear the measurement (Esc)' : 'Clear the marking (Esc)';
  clear.disabled = measuring ? !board2d.hasMeasurement : !store.state.selection?.tracks;
}

function setPcbTool(tool) {
  board2d.setTool(tool);
  renderAll();
}

function clearMarking() {
  if (!store.state.selection?.tracks) return;
  store.setSelection(null, { highlight_net: '' });
  commands.syncCanvases();
}

for (const tool of ['measure', 'mark']) {
  $(`${tool}-btn`).addEventListener('click', () => setPcbTool(board2d.tool === tool ? '' : tool));
}
$('clear-mark-btn').addEventListener('click', () => {
  if (board2d.tool === 'measure') board2d.clearMeasure();
  else clearMarking();
});
$('reroute-btn').addEventListener('click', () => {
  // The proposal is for looking around, so dragging pans again.
  setPcbTool('');
  designer.stepReroute('Reroute this.');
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
  if (aiRunning) return;
  const inp = $('chat-input');
  const val = inp.value.trim();
  if (!val) return;
  inp.value = '';
  scrollChatToLatest();
  if (aiConfig.publicState().active) {
    aiAgent.send(val);
  } else {
    designer.handleUserPrompt(val);
  }
});

// Step 2 Parts & Requirements controls
$('parts-mode-bom').addEventListener('click', () => {
  if (partsSubView === 'bom') return;
  partsSubView = 'bom';
  renderAll();
});
$('parts-mode-pinout').addEventListener('click', () => {
  partsSubView = 'pinout';
  resetPanelScroll('parts');
  renderAll();
});
$('parts-mode-assemble').addEventListener('click', () => {
  if (partsSubView === 'assemble') return;
  partsSubView = 'assemble';
  if (store.active('active') && store.state.viewMode !== 'pcb') {
    store.setViewMode('pcb');
    commands.syncCanvases();
  } else {
    renderAll();
  }
});
for (const btn of assembleSideButtons) {
  btn.addEventListener('click', () => {
    const side = btn.dataset.assembleSide;
    if (side === assembleSideFilter) return;
    assembleSideFilter = side;
    if (assembleSelectedGroupId) {
      const sel = assembleGroupsCache.find((g) => g.id === assembleSelectedGroupId);
      if (sel && side !== 'All' && sel.side !== side) assembleSelectedGroupId = '';
    }
    renderAll();
  });
}
$('assemble-reset-btn').addEventListener('click', () => {
  if (!assembleBoardKey) return;
  assembleStore.reset(assembleBoardKey);
  renderAll();
  showToast('Assembly checklist reset');
});
$('assemble-group-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-assemble-select]');
  if (btn) selectAssembleGroup(btn.dataset.assembleSelect);
});
$('assemble-group-list').addEventListener('change', (e) => {
  if (!assembleBoardKey) return;
  const target = e.target;
  if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox') return;
  const placed = assembleStore.getPlaced(assembleBoardKey);
  if (target.dataset.assembleGroupCheck) {
    const group = assembleGroupsCache.find((g) => g.id === target.dataset.assembleGroupCheck);
    if (!group) return;
    assembleStore.setPlaced(assembleBoardKey, toggleGroupPlaced(placed, group, target.checked));
    renderAll();
  } else if (target.dataset.assembleRefCheck) {
    const group = assembleGroupsCache.find((g) => g.id === target.dataset.assembleRefGroup);
    if (!group) return;
    assembleStore.setPlaced(assembleBoardKey, toggleRefPlaced(placed, group, target.dataset.assembleRefCheck, target.checked));
    renderAll();
  }
});
$('start-zigbee-btn').addEventListener('click', () => designer.stepStartZigbee());
$('swap-usbc-btn').addEventListener('click', () => designer.stepSwapUsb('USB-C'));
$('swap-usba-btn').addEventListener('click', () => designer.stepSwapUsb('USB-A'));
bomSearch.addEventListener('input', renderBom);
$('bom-clear-btn').addEventListener('click', () => {
  bomSearch.value = '';
  renderBom();
  bomSearch.focus();
});
$('dl-bom-btn').addEventListener('click', () => {
  const project = store.currentProject();
  if (!project) return;
  const cost = estimateProjectCost(project, store.state.costQty);
  const filename = `${fileSlug(project.meta.id)}-bom-${cost.quantity}x.csv`;
  triggerDownload(filename, bomCsv(cost), 'text/csv');
  const unpriced = cost.unbound_refs.length;
  showToast(`Downloaded ${filename}${unpriced ? ` · ${unpriced} without price` : ''}`);
});
$('bom-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-bom-ref]');
  if (btn) locatePart(btn.dataset.bomRef);
});

partSearch.addEventListener('input', renderAll);
partCategory.addEventListener('change', renderAll);
$('part-clear-btn').addEventListener('click', () => {
  partSearch.value = '';
  partCategory.value = '';
  renderAll();
  partSearch.focus();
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

quantityButtons.forEach((btn) => {
  btn.closest('tr').addEventListener('click', () => {
    store.setCostQty(Number(btn.dataset.qty));
  });
});

// Step 2 ERC & Compile controls
$('rerun-erc-btn').addEventListener('click', async () => {
  const res = await commands.run('check_schematic', {});
  if (res.ok) showToast(`ERC: ${res.result.error_count} errors, ${res.result.warning_count} warnings`);
});
$('fix-uart-btn').addEventListener('click', () => designer.stepFixUart());
// Reading a finding is local navigation. Use the same selection as a canvas tap,
// without adding a chat message or a revision, even when revisiting a row.
function openIssue(btn, issue, erc) {
  in3d = false;
  const hit = erc ? ercSelection(issue) : drcSelection(issue);
  const exp = erc ? explainErcIssue(issue) : explainDrcIssue(issue);
  const detail = $(erc ? 'erc-detail-box' : 'drc-detail-box');
  btn.after(detail);
  detail.innerHTML =
    `<h3>${escapeHtml(exp.id)} · ${escapeHtml(exp.title)}</h3>` +
    `<p class="hint" style="margin-bottom:6px">${escapeHtml(exp.explanation)}</p>` +
    `<p class="hint" style="margin:0"><strong>Next:</strong> ${escapeHtml(exp.recommended_action)}</p>`;
  store.state.selectedIssueDetail = exp;
  store.setSelection(hit, {
    mode: erc ? 'schematic' : 'pcb',
    highlight_net: hit.net,
    highlight_component: '',
    focus_issue: hit.id,
  });
  commands.syncCanvases();
  if (hit.location) schematic2d.focusPoint(...hit.location, 1.22);
  if (hit.point_mm) board2d.focusPoint(...hit.point_mm, 2.3);
  detail.scrollIntoView({ block: 'nearest' });
}

$('erc-issue-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-erc-id]');
  if (btn) openIssue(btn, store.currentProject().erc.issues.find(i => i.id === btn.dataset.ercId), true);
});

$('open-nets').addEventListener('click', (e) => {
  const button = e.target.closest('[data-open-net]');
  if (button) highlightNet(button.getAttribute('aria-pressed') === 'true' ? '' : button.dataset.openNet);
});
$('clear-net-btn').addEventListener('click', (e) => {
  // The button disappears. Restore keyboard focus without opening a touch keyboard.
  if (e.currentTarget.matches(':focus-visible')) {
    (document.querySelector('.net-list [aria-pressed="true"]') || netSearch).focus();
  }
  highlightNet('');
});
netSearch.addEventListener('input', renderAllNetRows);
netSort.addEventListener('change', renderAllNetRows);
$('net-clear-btn').addEventListener('click', () => {
  netSearch.value = '';
  renderAllNetRows();
  netSearch.focus();
});

for (const button of compileButtons) {
  button.addEventListener('click', async () => {
    const fromExport = button === $('export-recompile-btn') && button.matches(':focus-visible');
    const result = await designer.stepCompilePcb();
    // The Export action disappears on success. Keep keyboard navigation in the panel.
    if (fromExport && result.ok && activeTab === 'export' && document.activeElement === document.body) {
      $('dl-board-btn').focus();
    }
  });
}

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
  else showToast(`Proposal ready (${res.result.diff.open_after} open, ${fmtVias(res.result.diff.vias_after)})`);
});

const doApply = async () => {
  const rev = store.currentRev();
  if (!rev || !store.state.proposal) return;
  const { sha256 } = store.state.proposal;
  const res = await commands.run('apply_proposal', { base_revision: rev.revision, sha256 });
  if (res.ok) showToast(`Applied Revision ${res.result.revision}`);
  else showToast(res.error);
};
const doDiscard = async () => {
  const res = await commands.run('discard_proposal', { sha256: store.state.proposal?.sha256 });
  showToast(res.ok ? 'Proposal discarded' : res.error);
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

for (const btn of drcFilters) {
  btn.addEventListener('click', () => {
    if (btn.dataset.drcFilter !== drcFilter) filterDrcIssues(btn.dataset.drcFilter);
  });
}

$('drc-show-more').addEventListener('click', (e) => {
  if (!drcGroups.All || drcShown >= drcGroups[drcFilter].length) return;
  const last = $('drc-issue-list').querySelector('.issue-row:last-of-type').getBoundingClientRect();
  const atEnd = last.top < e.currentTarget.parentElement.getBoundingClientRect().top &&
    last.bottom > $('tab-checks').getBoundingClientRect().top;
  const first = appendDrcIssues();
  if (e.detail === 0 || atEnd) {
    first.focus({ preventScroll: true });
    first.scrollIntoView({ block: 'center' });
  }
});

$('drc-issue-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-issue-id]');
  if (btn) openIssue(btn, drcGroups.All.find(i => i.id === btn.dataset.issueId), false);
});

$('dl-view-png-btn').addEventListener('click', async () => {
  const mode = store.state.viewMode;
  const canvas = document.querySelector('.viewport-pane canvas:not([hidden])');
  const ctx = canvas.getContext(in3d ? 'webgl2' : '2d');
  if (!ctx || ctx.isContextLost?.()) return showToast('No drawing is available to download.');
  const design = mode === 'pcb'
    ? store.active().filename.split(/[/\\]/).pop().replace(/\.(kicad_pcb|dsn)$/i, '')
    : store.currentProject().meta.id;
  const filename = `${fileSlug(design)}-${mode}.png`;
  try {
    // All renderers paint the theme background. Capture at the current zoom and pixel density.
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!png) return showToast('Could not create a PNG of this view.');
    triggerDownload(filename, png, 'image/png');
    showToast(`Downloaded ${filename}`);
  } catch {
    showToast('Could not download the view as a PNG.');
  }
});

$('save-project-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', { kind: 'project', download: true });
  showToast(res.ok ? `Saved ${res.result.filename} · Rev ${res.result.revision}` : res.error);
});

$('dl-board-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', { kind: 'board', target: 'current', download: true });
  if (res.ok) showToast(`Downloaded ${res.result.filename}`);
  else showToast(res.error);
});

$('dl-cpl-btn').addEventListener('click', () => {
  const board = store.current();
  const project = store.currentProject();
  if (!board || project?.stale?.pcb || store.state.busy) return;
  const design = board.filename.split(/[/\\]/).pop().replace(/\.kicad_pcb$/i, '');
  const filename = `${fileSlug(design)}-cpl.csv`;
  try {
    triggerDownload(filename, cplCsv(board, project?.schematic.symbols), 'text/csv');
    showToast(`Downloaded ${filename}`);
  } catch (error) {
    showToast(error.message);
  }
});

$('stl-components').addEventListener('change', renderAll);

$('dl-stl-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', {
    kind: 'stl', target: 'current', include_components: $('stl-components').checked, download: true,
  });
  showToast(res.ok ? `Downloaded ${res.result.filename}` : res.error);
});

$('dfm-profile').replaceChildren(...DFM_PROFILES.map((p) => new Option(p.label, p.id)));
$('dfm-profile').addEventListener('change', (e) => {
  dfmProfile = e.target.value;
  dfmSelected = '';
  renderAll();
});
$('dfm-rules').addEventListener('click', (e) => {
  const row = e.target.closest('button[data-dfm]');
  if (row) toggleDfmRule(row.dataset.dfm);
});
$('dfm-clear-btn').addEventListener('click', (e) => {
  const row = e.currentTarget.matches(':focus-visible') && $('dfm-rules').querySelector('[aria-pressed="true"]');
  clearDfm();
  if (row) row.focus();
});

$('drills-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-drill-id]');
  if (btn) toggleDrillGroup(btn.dataset.drillId);
});

$('drills-clear-btn').addEventListener('click', (e) => {
  const focusRow = e.currentTarget.matches(':focus-visible')
    ? $('drills-list').querySelector('[aria-pressed="true"]')
    : null;
  drillSelectedId = '';
  renderAll();
  focusRow?.focus();
});

$('dl-drills-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', { kind: 'drills', target: 'current', download: true });
  showToast(res.ok ? `Downloaded ${res.result.filename}` : res.error);
});

function showFabToast(message, open) {
  showToast(open ? `${message} · ${fmtOpenConnections(open)}` : message);
}

$('gen-fab-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', { kind: 'manifest', target: 'current' });
  if (!res.ok) return showToast(res.error);
  $('fab-file-list').firstElementChild?.scrollIntoView({ block: 'nearest' });
  const { manifest, open_connections } = res.result;
  showFabToast(`Generated ${manifest.files.length} fabrication files`, open_connections);
});

$('dl-fab-zip-btn').addEventListener('click', () => {
  const fab = store.state.fabCache;
  if (!fab) return;
  // Only what a manufacturer reads: the JSON manifest stays in the list and the bundle.
  const files = fab.files.filter((f) => f.function !== 'Manifest');
  const filename = `${fab.manifest.design_name.replace(/\.(kicad_pcb|dsn)$/i, '')}-gerbers.zip`;
  triggerDownload(filename, zipFiles(files), 'application/zip');
  showFabToast(`Downloaded ${filename}`, store.active('current')?.inspect.stats.open_connections);
});

$('dl-fab-bundle-btn').addEventListener('click', async () => {
  const res = await commands.run('export_files', { kind: 'fab', target: 'current', download: true });
  if (res.ok) showFabToast(`Downloaded ${res.result.filename}`, res.result.open_connections);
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

async function openProject(file) {
  if (file.size > MAX_PROJECT_FILE_BYTES) return showToast('Cannot open the project: the file is larger than 2 MB.');
  const res = await commands.run('load_project', { content: await file.text() });
  if (!res.ok) return showToast(res.error);
  const { status } = res.result;
  store.addMessage({
    role: 'designer',
    tool: 'load_project',
    badge: 'Opened project',
    text: `Opened ${status.name} from ${file.name} with ${status.schematic.symbol_count} components and ${status.schematic.net_count} nets. ` +
      'The file has no PCB: compile the schematic again when ERC passes.',
  });
  showToast(`Opened ${file.name}`);
}

// File import (.boardlab.json, .kicad_pcb + optional .kicad_pro/.kicad_dru, or .dsn)
const workspaceEl = document.querySelector('.workspace');
const dropOverlay = $('drop-overlay');
let dragTarget = null;

function isFileDrag(e) {
  const dt = e.dataTransfer;
  if (!dt) return false;
  if (dt.types && Array.from(dt.types).includes('Files')) return true;
  return Boolean(dt.files && dt.files.length > 0);
}

function isWorkspaceBlocked() {
  return !$('modal-backdrop').hidden || !$('busy-overlay').hidden || store.state.busy;
}

function showDropOverlay() {
  if (isWorkspaceBlocked()) return hideDropOverlay();
  dropOverlay.hidden = false;
}

function hideDropOverlay() {
  dragTarget = null;
  dropOverlay.hidden = true;
}

$('import-btn').addEventListener('click', () => $('file-input').click());
let importing = Promise.resolve();
function queueImport(list) {
  if (!list.length) return;
  importing = importing
    .catch(() => {})
    .then(() => importFiles(list))
    .catch((err) => showToast(String(err?.message || err)));
}

$('file-input').addEventListener('change', (e) => {
  const list = [...(e.target.files || [])];
  e.target.value = '';
  queueImport(list);
});

workspaceEl.addEventListener('dragenter', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (isWorkspaceBlocked()) {
    hideDropOverlay();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
    return;
  }
  dragTarget = e.target;
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  showDropOverlay();
});

workspaceEl.addEventListener('dragover', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  if (isWorkspaceBlocked()) {
    hideDropOverlay();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
    return;
  }
  dragTarget = e.target;
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  if (dropOverlay.hidden) showDropOverlay();
});

workspaceEl.addEventListener('dragleave', (e) => {
  if (!isFileDrag(e)) return;
  if (
    e.target === dragTarget ||
    (dragTarget && !dragTarget.isConnected) ||
    (e.relatedTarget instanceof Node && !workspaceEl.contains(e.relatedTarget))
  ) {
    hideDropOverlay();
  }
});

workspaceEl.addEventListener('drop', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  hideDropOverlay();
  if (isWorkspaceBlocked()) return;
  queueImport([...(e.dataTransfer?.files || [])]);
});

// Keep browser file navigation blocked when dropping outside .workspace or while blocked.
window.addEventListener('dragover', (e) => {
  if (!isFileDrag(e) || e.defaultPrevented) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
});

window.addEventListener('drop', (e) => {
  hideDropOverlay();
  if (!isFileDrag(e) || e.defaultPrevented) return;
  e.preventDefault();
});

window.addEventListener('dragend', hideDropOverlay);
window.addEventListener('blur', hideDropOverlay);
window.addEventListener('pointerdown', () => {
  if (!dropOverlay.hidden) hideDropOverlay();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hideDropOverlay();
});

async function importFiles(list) {
  const boardFile = list.find((f) => /\.(kicad_pcb|dsn)$/i.test(f.name));
  // A repeated download can be named "zigbee-dongle.boardlab (1).json".
  const projectFile = list.find((f) => /\.json$/i.test(f.name));
  if (projectFile && list.length > 1) return showToast('Select a project file on its own.');
  if (projectFile) return openProject(projectFile);
  if (!boardFile) {
    showToast('Select a .boardlab.json, .kicad_pcb or .dsn file (you may select its .kicad_pro alongside it).');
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
}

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

    const removed = [bridge.state().codeRemoved && 'MCP address', aiConfig.publicState().keyRemoved && 'AI key'].filter(Boolean);
    if (removed.length) {
      store.addMessage({
        role: 'designer',
        source: 'demo',
        text: `Your saved ${removed.join(' and ')} had to be removed from this browser, because other sites share this page's storage. Open BoardLab at ${HOME_URL} and set up again there: it remembers.`,
      });
    }

    const startDemo = params.get('demo') || 'zigbee_dongle';
    if (!isTestMode || params.has('demo')) {
      store.addMessage({
        role: 'designer',
        source: 'demo',
        text: `Welcome to BoardLab (WASM compiled in ${Math.round(
          warm.compileMs
        )} ms). Connect an external AI agent via MCP or enable Browser AI (BYOK / local LLM) above, or try the local guided demo commands below.`,
      });
      // A file opened during a slow start must not be replaced by the demo.
      await importing;
      if (!store.currentRev()) await designer.stepLoad(startDemo);
    } else {
      $('status-text').textContent = `Ready (WASM compiled in ${Math.round(warm.compileMs)} ms)`;
    }
  } catch (err) {
    $('status-text').textContent = `Startup error: ${String(err?.message || err)}`;
    showToast(String(err?.message || err));
  }
})();
