// SPDX-License-Identifier: GPL-3.0-only
// Client orchestrating the WASM Web Worker (local, offline, cancelable) and the optional
// native server-fallback routing endpoint (/BoardLab/api/route) with explicit consent.

function bytesToBase64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function defaultServerBase() {
  if (typeof location === 'undefined') return null;
  const host = String(location.hostname || '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
    return '/BoardLab';
  }
  return null;
}

export function createRouterClient({
  wasmPath = new URL('../../assets/router/freerouting-rs.wasm', import.meta.url).href,
  serverBase = defaultServerBase(),
} = {}) {
  let worker = null;
  let seq = 0;
  let pending = new Map();
  let activeAbort = null;

  function ensureWorker() {
    if (worker) return worker;
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (ev) => {
      const { id, ok, result, error } = ev.data || {};
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || 'WASM router error'));
    };
    worker.onerror = (ev) => {
      const err = new Error(ev.message || 'WASM router worker crashed.');
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
      worker?.terminate();
      worker = null;
    };
    return worker;
  }

  function callWorker(op, payload) {
    const w = ensureWorker();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage({ id, op, wasmPath, payload });
    });
  }

  function cancel() {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    if (worker && pending.size > 0) {
      worker.terminate();
      worker = null;
      const err = new Error('Routing job cancelled by user.');
      for (const entry of pending.values()) entry.reject(err);
      pending.clear();
    }
  }

  async function warmup() {
    return callWorker('warmup', {});
  }

  async function inspect({ filename, boardBytes, proBytes, druBytes }) {
    return callWorker('inspect', { filename, boardBytes, proBytes, druBytes });
  }

  async function routeWasm({ filename, boardBytes, proBytes, druBytes, maxPasses = 40, seed = 0, verifyDrc = true, onlyNets, avoid }) {
    const res = await callWorker('route', {
      filename,
      boardBytes,
      proBytes,
      druBytes,
      maxPasses,
      seed,
      verifyDrc,
      onlyNets,
      avoid,
    });
    return { ...res, engine: 'wasm', deterministic: true };
  }

  async function routeServer({
    filename,
    boardBytes,
    proBytes,
    druBytes,
    maxPasses = 40,
    seed = 0,
    deterministic = false,
    maxTimeSecs = 20,
    consent = false,
  }) {
    if (consent !== true) {
      throw new Error('Explicit user consent is required before sending board files to the server router.');
    }
    if (!serverBase) {
      throw new Error(
        'Server fallback router is only available when running against a local BoardLab bridge server; local browser WebAssembly routing runs offline.'
      );
    }
    const controller = new AbortController();
    activeAbort = controller;
    try {
      const resp = await fetch(`${serverBase.replace(/\/+$/, '')}/api/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          filename,
          encoding: 'base64',
          board: bytesToBase64(boardBytes),
          ...(proBytes ? { pro: bytesToBase64(proBytes) } : {}),
          ...(druBytes ? { dru: bytesToBase64(druBytes) } : {}),
          maxPasses,
          seed,
          deterministic,
          maxTimeSecs,
          consent: true,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || `Server routing failed (HTTP ${resp.status}).`);
      }
      return {
        engine: 'server',
        deterministic: !!data.deterministic,
        threads: data.threads,
        ms: data.ms,
        outputName: data.outputName,
        routedBytes: base64ToBytes(data.routedBase64),
        sha256: data.sha256,
        inspect: data.inspect,
        drc: data.drc,
        drcClearanceExit: data.drcClearanceExit,
      };
    } finally {
      if (activeAbort === controller) activeAbort = null;
    }
  }

  async function exportFab({ filename, boardBytes, proBytes, druBytes }) {
    return callWorker('fab', { filename, boardBytes, proBytes, druBytes });
  }

  async function checkServerAvailable() {
    if (!serverBase) return false;
    try {
      const resp = await fetch(serverBase.replace(/\/+$/, ''), { method: 'GET' });
      if (!resp.ok) return false;
      const info = await resp.json();
      return !!info?.server_router;
    } catch {
      return false;
    }
  }

  return {
    warmup,
    inspect,
    routeWasm,
    routeServer,
    exportFab,
    checkServerAvailable,
    cancel,
  };
}
