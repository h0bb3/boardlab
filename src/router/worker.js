// SPDX-License-Identifier: GPL-3.0-only
// Dedicated Web Worker running freerouting-rs.wasm (wasm32-wasip1) off the main UI thread.

import { exportFabWasm, inspectBoardWasm, routeBoardWasm } from './wasi.js';

let cached = null;

async function loadModule(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to fetch WASM router (${resp.status}).`);
  const t0 = performance.now();
  const canStream = WebAssembly.compileStreaming && resp.headers.get('Content-Type')?.toLowerCase() === 'application/wasm';
  const mod = canStream
    ? await WebAssembly.compileStreaming(resp)
    : await WebAssembly.compile(await resp.arrayBuffer());
  return { mod, compileMs: performance.now() - t0 };
}

function ensureModule(url) {
  // An inspection can start while the initial warmup is still downloading.
  if (cached?.url !== url) {
    const pending = loadModule(url).catch((err) => {
      if (cached?.pending === pending) cached = null;
      throw err;
    });
    cached = { url, pending };
  }
  return cached.pending;
}

self.onmessage = async (event) => {
  const { id, op, wasmPath, payload } = event.data || {};
  try {
    const { mod, compileMs } = await ensureModule(wasmPath || '../../assets/router/freerouting-rs.wasm');
    if (op === 'warmup') {
      self.postMessage({ id, ok: true, result: { ready: true, compileMs } });
      return;
    }
    if (op === 'inspect') {
      const res = await inspectBoardWasm(mod, payload);
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    if (op === 'route') {
      const res = await routeBoardWasm(mod, payload);
      const transfer = res.routedBytes?.buffer ? [res.routedBytes.buffer] : [];
      self.postMessage({ id, ok: true, result: res }, transfer);
      return;
    }
    if (op === 'fab') {
      const res = await exportFabWasm(mod, payload);
      self.postMessage({ id, ok: true, result: res });
      return;
    }
    throw new Error(`Unknown worker op "${op}".`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
