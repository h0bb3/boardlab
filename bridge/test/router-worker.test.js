// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';

test('Router worker shares cold starts, retries failures and tolerates generic MIME types', async (t) => {
  const replies = new Map();
  globalThis.self = { postMessage: reply => replies.set(reply.id, reply) };
  await import('../../src/router/worker.js');
  const warm = (id, wasmPath) => self.onmessage({ data: { id, wasmPath, op: 'warmup' } });
  // Smallest valid WASM module. No router operations are invoked during warmup.
  const bytes = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    attempts++;
    if (attempts === 1) return new Response(null, { status: 503 });
    const type = url === 'other' ? 'application/octet-stream' : 'application/wasm';
    return new Response(bytes, { headers: { 'Content-Type': type } });
  });
  const stream = t.mock.method(WebAssembly, 'compileStreaming');
  await Promise.all([warm(1, 'main'), warm(2, 'main')]);
  assert.equal(attempts, 1);
  assert.match(replies.get(1).error, /503/);
  assert.match(replies.get(2).error, /503/);
  await Promise.all([warm(3, 'main'), warm(4, 'main')]);
  await warm(5, 'main');
  assert.equal(attempts, 2);
  assert.equal(stream.mock.callCount(), 1);
  await warm(6, 'other');
  assert.equal(attempts, 3);
  assert.equal(stream.mock.callCount(), 1);
  for (const id of [3, 4, 5, 6]) assert.equal(replies.get(id).result.ready, true);
});
