// SPDX-License-Identifier: GPL-3.0-only
// Kortlabbet project state store: revisions, undo/redo history, pending proposals, selection,
// view flags, and conversation log.

export function createStore() {
  const listeners = new Set();

  const state = {
    /** @type {Array<{ revision: number, label: string, filename: string, format: string, boardBytes: Uint8Array, proBytes: Uint8Array | null, druBytes: Uint8Array | null, routedOutputName: string | null, routedOutputBytes: Uint8Array | null, inspect: object, drc: object }>} */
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
    /** @type {Array<{ id: number, role: 'user' | 'designer' | 'system', text: string, tool?: string, trace?: object, badge?: string }>} */
    messages: [],
    demoStep: 0,
    demoId: 'sonde_xilinx',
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

  function current() {
    return state.cursor >= 0 ? state.history[state.cursor] : null;
  }

  function active(target = 'active') {
    if (target === 'proposal') return state.proposal;
    if (target === 'active' && state.proposal) return state.proposal;
    return current();
  }

  function loadInitial(entry) {
    state.history = [{ ...entry, revision: 1 }];
    state.cursor = 0;
    state.proposal = null;
    state.selection = null;
    state.selectedIssueDetail = null;
    state.fabCache = null;
    state.view.highlight_net = '';
    state.view.highlight_component = '';
    state.view.focus_issue = '';
    state.demoStep = 1;
    notify();
  }

  function setProposal(prop) {
    state.proposal = prop;
    state.fabCache = null;
    notify();
  }

  function applyProposal(baseRevision) {
    const cur = current();
    if (!cur || !state.proposal) {
      throw new Error('No pending routing proposal to apply.');
    }
    if (baseRevision !== cur.revision || state.proposal.baseRevision !== cur.revision) {
      throw new Error(
        `Revision mismatch: expected base_revision ${cur.revision} (got ${baseRevision}).`
      );
    }
    const p = state.proposal;
    const nextRev = {
      revision: cur.revision + 1,
      label: `Routed (${p.inspect.stats.total_vias} vias, ${p.inspect.stats.open_connections} open)`,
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
    state.history = state.history.slice(0, state.cursor + 1);
    state.history.push(nextRev);
    state.cursor = state.history.length - 1;
    state.proposal = null;
    state.fabCache = null;
    notify();
    return nextRev;
  }

  function discardProposal() {
    const had = !!state.proposal;
    state.proposal = null;
    state.fabCache = null;
    state.selectedIssueDetail = null;
    if (had) notify();
    return had;
  }

  function undo() {
    if (state.cursor <= 0) throw new Error('Nothing to undo.');
    state.cursor -= 1;
    state.proposal = null;
    state.fabCache = null;
    notify();
    return current();
  }

  function redo() {
    if (state.cursor + 1 >= state.history.length) throw new Error('Nothing to redo.');
    state.cursor += 1;
    state.proposal = null;
    state.fabCache = null;
    notify();
    return current();
  }

  function setView(patch) {
    Object.assign(state.view, patch);
    notify();
  }

  function setSelection(sel) {
    state.selection = sel;
    notify();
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

  function addMessage(msg) {
    state.messages.push({ id: msgSeq++, ...msg });
    if (state.messages.length > 80) state.messages.shift();
    notify();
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
    current,
    active,
    loadInitial,
    setProposal,
    applyProposal,
    discardProposal,
    undo,
    redo,
    setView,
    setSelection,
    setBusy,
    setFabCache,
    addMessage,
    clearMessages,
    subscribe,
    notify,
  };
}
