// SPDX-License-Identifier: GPL-3.0-only
// BoardLab unified project & PCB revision store: requirements, blocks, schematic + ERC,
// compiled/loaded PCB revisions, pending routing proposals, unified 1-step undo/redo,
// selection, view mode, and designer conversation log.

import { cloneProject } from '../eda/project.js';

export function createStore() {
  const listeners = new Set();

  const state = {
    /**
     * Unified revision history. Each entry has:
     *   revision: number
     *   label: string
     *   project: object | null   (Step 2 requirements/blocks/schematic/ERC snapshot)
     *   board: object | null     ({ filename, format, boardBytes, proBytes, druBytes, routedOutputName, routedOutputBytes, inspect, drc })
     */
    history: [],
    cursor: -1,
    /** @type {object | null} */
    proposal: null,
    /** @type {object | null} */
    selection: null,
    /** @type {object | null} */
    selectedIssueDetail: null,
    /** @type {object | null} */
    fabCache: null,
    /** @type {object | null} */
    lastImpact: null,
    /** @type {'blocks' | 'schematic' | 'pcb'} */
    viewMode: 'blocks',
    view: {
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
    },
    busy: false,
    busyLabel: '',
    serverAvailable: false,
    serverConsent: false,
    enginePref: 'wasm', // 'wasm' | 'server'
    costQty: 5,
    /** @type {Array<{ id: number, role: 'user' | 'designer' | 'system', source?: 'user' | 'demo' | 'mcp' | 'ai', model?: string, streaming?: boolean, isError?: boolean, text: string, tool?: string, trace?: object, badge?: string }>} */
    messages: [],
    demoStep: 0,
    demoId: 'zigbee_dongle',
  };

  let msgSeq = 1;

  const notify = () => {
    for (const fn of listeners) {
      try {
        fn(state);
      } catch (err) {
        console.error('Store listener error:', err);
      }
    }
  };

  function currentRev() {
    return state.cursor >= 0 ? state.history[state.cursor] : null;
  }

  function currentProject() {
    return currentRev()?.project || null;
  }

  /**
   * Returns current approved PCB entry (with revision & label merged) or null if no PCB is loaded/compiled yet.
   */
  function current() {
    const rev = currentRev();
    if (!rev || !rev.board) return null;
    return { revision: rev.revision, label: rev.label, ...rev.board };
  }

  function active(target = 'active') {
    if (target === 'proposal') return state.proposal;
    if (target === 'active' && state.proposal) return state.proposal;
    return current();
  }

  /**
   * Loads a standalone PCB board (Step 1 flow), resetting history to revision 1.
   */
  function loadInitial(entry) {
    const { label, ...boardFields } = entry;
    state.history = [
      {
        revision: 1,
        label: label || `Loaded ${boardFields.filename}`,
        project: null,
        board: boardFields,
      },
    ];
    state.cursor = 0;
    state.proposal = null;
    state.selection = null;
    state.selectedIssueDetail = null;
    state.fabCache = null;
    state.lastImpact = null;
    state.viewMode = 'pcb';
    state.view.highlight_net = '';
    state.view.highlight_component = '';
    state.view.focus_issue = '';
    state.demoStep = 1;
    notify();
  }

  /**
   * Loads a fresh Step 2 requirements + block diagram + schematic project, resetting history to revision 1.
   */
  function loadProject(project, label = 'Created project', viewMode = 'blocks') {
    state.history = [
      {
        revision: 1,
        label,
        project,
        board: null,
      },
    ];
    state.cursor = 0;
    state.proposal = null;
    state.selection = null;
    state.selectedIssueDetail = null;
    state.fabCache = null;
    state.lastImpact = null;
    state.viewMode = viewMode;
    state.view.highlight_net = '';
    state.view.highlight_component = '';
    state.view.focus_issue = '';
    state.demoStep = 1;
    notify();
  }

  /**
   * Commits a new unified revision (updating project and/or board while preserving the other).
   */
  function commitRevision({ label, project, board, keepBoard = true, keepProject = true, impact = null, viewMode = null }) {
    const prev = currentRev();
    const nextNum = prev ? prev.revision + 1 : 1;
    const nextEntry = {
      revision: nextNum,
      label: label || `Revision ${nextNum}`,
      project: project !== undefined ? project : keepProject ? prev?.project ?? null : null,
      board: board !== undefined ? board : keepBoard ? prev?.board ?? null : null,
    };
    state.history = state.history.slice(0, state.cursor + 1);
    state.history.push(nextEntry);
    state.cursor = state.history.length - 1;
    state.proposal = null;
    state.fabCache = null;
    clearInspectionSelection();
    // A requirement swap can remove a symbol or bind a new part to its reference.
    const sel = state.selection;
    if (sel?.kind === 'symbol') {
      const sym = nextEntry.project?.schematic.symbols.find((s) => s.ref === sel.ref);
      if (!sym || sym.part_id !== sel.part_id || (sel.point_mm && nextEntry.project.stale?.pcb)) clearSelection();
    }
    if (impact !== null) state.lastImpact = impact;
    if (viewMode) state.viewMode = viewMode;
    notify();
    return nextEntry;
  }

  function setProposal(prop) {
    clearInspectionSelection();
    state.proposal = prop;
    state.fabCache = null;
    notify();
  }

  function applyProposal(baseRevision) {
    const rev = currentRev();
    const cur = current();
    if (!rev || !cur || !state.proposal) {
      throw new Error('No pending routing proposal to apply.');
    }
    if (baseRevision !== rev.revision || state.proposal.baseRevision !== rev.revision) {
      throw new Error(
        `Revision mismatch: expected base_revision ${rev.revision} (got ${baseRevision}).`
      );
    }
    const p = state.proposal;
    const nextProject = rev.project
      ? {
          ...cloneProject(rev.project),
          stale: { ...(rev.project.stale || {}), pcb: false, drc: false, fab: false },
        }
      : null;
    const nextBoard = {
      filename: p.filename,
      format: p.format,
      boardBytes: p.boardBytes,
      proBytes: p.proBytes,
      druBytes: p.druBytes,
      routedOutputName: p.routedOutputName,
      routedOutputBytes: p.routedOutputBytes,
      inspect: p.inspect,
      drc: p.drc,
    };
    const nextRev = commitRevision({
      label: `Routed (${p.inspect.stats.total_vias} vias, ${p.inspect.stats.open_connections} open)`,
      project: nextProject,
      board: nextBoard,
      viewMode: 'pcb',
    });
    return { revision: nextRev.revision, label: nextRev.label, ...nextRev.board };
  }

  function discardProposal() {
    if (!state.proposal) return false;
    clearInspectionSelection();
    state.proposal = null;
    state.fabCache = null;
    notify();
    return true;
  }

  function clearInspectionSelection() {
    // Trace, pad, via and check IDs can be reused for different objects.
    state.selectedIssueDetail = null;
    state.view.focus_issue = '';
    if (['net', 'trace', 'via', 'pad', 'issue', 'erc_issue'].includes(state.selection?.kind)) clearSelection();
  }

  function clearSelection() {
    if (state.selection?.net === state.view.highlight_net) state.view.highlight_net = '';
    if (state.selection?.ref === state.view.highlight_component) state.view.highlight_component = '';
    state.selection = null;
  }

  function undo() {
    if (state.cursor <= 0) throw new Error('Nothing to undo.');
    state.cursor -= 1;
    state.proposal = null;
    state.fabCache = null;
    state.selectedIssueDetail = null;
    state.lastImpact = null;
    clearSelection();
    state.view.focus_issue = '';
    const rev = currentRev();
    if (state.viewMode === 'pcb' && !rev?.board && rev?.project) {
      state.viewMode = 'schematic';
    }
    notify();
    return rev;
  }

  function redo() {
    if (state.cursor + 1 >= state.history.length) throw new Error('Nothing to redo.');
    state.cursor += 1;
    state.proposal = null;
    state.fabCache = null;
    state.selectedIssueDetail = null;
    state.lastImpact = null;
    clearSelection();
    state.view.focus_issue = '';
    notify();
    return currentRev();
  }

  function setViewMode(mode) {
    if (!['blocks', 'schematic', 'pcb'].includes(mode)) return;
    state.viewMode = mode;
    notify();
  }

  function setView(patch) {
    if (state.selection?.kind === 'net' && 'highlight_net' in patch && patch.highlight_net !== state.selection.net) {
      clearSelection();
    }
    if (patch.mode && ['blocks', 'schematic', 'pcb'].includes(patch.mode)) {
      state.viewMode = patch.mode;
    }
    const { mode: _ignored, ...rest } = patch;
    Object.assign(state.view, rest);
    notify();
  }

  function setSelection(sel, viewPatch = {}) {
    clearSelection();
    state.selection = sel;
    setView(viewPatch);
  }

  function setBusy(busy, label = '') {
    state.busy = !!busy;
    state.busyLabel = label;
    notify();
  }

  function setFabCache(fab) {
    state.fabCache = fab;
    notify();
  }

  function setCostQty(qty) {
    state.costQty = Math.max(1, Math.min(1000, Math.round(Number(qty) || 5)));
    notify();
  }

  function addMessage(msg) {
    const entry = { id: msgSeq++, ...msg };
    state.messages.push(entry);
    if (state.messages.length > 120) state.messages.shift();
    notify();
    return entry.id;
  }

  function updateMessage(id, patch, { silent = false } = {}) {
    const entry = state.messages.find((m) => m.id === id);
    if (!entry) return false;
    Object.assign(entry, patch);
    if (!silent) notify();
    return true;
  }

  function removeMessage(id) {
    const idx = state.messages.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    state.messages.splice(idx, 1);
    notify();
    return true;
  }

  function clearMessages() {
    state.messages = [];
    notify();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    state,
    currentRev,
    currentProject,
    current,
    active,
    loadInitial,
    loadProject,
    commitRevision,
    setProposal,
    applyProposal,
    discardProposal,
    undo,
    redo,
    setViewMode,
    setView,
    setSelection,
    setBusy,
    setFabCache,
    setCostQty,
    addMessage,
    updateMessage,
    removeMessage,
    clearMessages,
    subscribe,
    notify,
  };
}
