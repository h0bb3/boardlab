// SPDX-License-Identifier: GPL-3.0-only
// Dedicated Web Worker running freerouting-rs.wasm (wasm32-wasip1) off the main UI thread.

import { exportFabWasm, inspectBoardWasm, routeBoardWasm } from './wasi.js';

let compiledModule = null;
let wasmUrl = null;
let compileMs = 0;

async function ensureModule(url) {
  if (compiledModule && wasmUrl === url) return compiledModule;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to fetch WASM router (${resp.status}).`);
  const bytes = await resp.arrayBuffer();
  const t0 = performance.now();
  compiledModule = await WebAssembly.compile(bytes);
  compileMs = performance.now() - t0;
  wasmUrl = url;
  return compiledModule;
}

self.onmessage = async (event) => {
  const { id, op, wasmPath, payload } = event.data || {};
  try {
    const mod = await ensureModule(wasmPath || '../../assets/router/freerouting-rs.wasm');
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
