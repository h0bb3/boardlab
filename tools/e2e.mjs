#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Real headless Chrome E2E verification for BoardLab (Steps 1 & 2):
//   - Desktop (1440x900) & Mobile (390x844) layout, overflow, mouse and touch gestures
//   - Step 2 Zigbee 3.0 USB Dongle end-to-end flow:
//       Requirements & Blocks -> Parts (BOM search, batch estimates + live USB-C <-> USB-A swap)
//       -> Schematic + real ERC (TX<->TX + RX<->RX) -> 1-step undoable fix (Undo + Redo verified)
//       -> Compile to KiCad 9 PCB (with RF keepout) -> local WASM autoroute (0 open, 0 DRC errors)
//       -> Open connections, search and zoom to routed nets, preview + discard, apply + undo/redo
//       -> RS-274X Gerbers + Excellon drill
//       -> Stale PCB after a connector swap, previous board download, undo/redo and recompile
//       -> Fabrication warnings on the approved board, including copper zones and pending proposals
//       -> Save the schematic project, open it in a new tab and continue
//       -> Flip the PCB, select a mirrored pad, measure and download the visible canvas as a PNG
//       -> 3D assembly preview of Zigbee and imported KiCad, mouse/touch, masks, Flip and PNG
//       -> Fab preview on both faces, five solder masks and a pixel-identical PNG
//       -> Read-only revision history in Export, including redo branches and pending proposals
//   - Manual routing over MCP: track, via, layer change, move, remove, apply + undo/redo
//   - Marked copper on PIC Programmer: tap, area, pinch, reroute, discard, chat, apply + undo/redo, MCP
//   - DRC reports (0, 60, 61, 121, 125 issues), severity filters, keyboard/touch, PCB rings and preview PNGs
//   - Live browser-tab MCP round trip via @modelcontextprotocol/sdk:
//       Step 2 tools (project_status, search_parts, preview_board schematic & PCB PNGs)
//       + Step 1 bench boards (sonde_xilinx t720 SHA-256 verification, ecc83 UI consent gate & pour warning)
//   - Light and dark theme visual screenshots

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { estimateProjectCost, PARTS_CATALOG, searchParts } from '../src/eda/library.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(path.join(ROOT, 'bridge', 'package.json'));
const WebSocket = require('ws');
const { Client } = await import(
  path.join(ROOT, 'bridge', 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'index.js')
);
const { StreamableHTTPClientTransport } = await import(
  path.join(ROOT, 'bridge', 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'streamableHttp.js')
);
const { start } = await import(path.join(ROOT, 'bridge', 'server.js'));

const CHROME_CANDIDATES = [
  process.env.BROWSER_BIN,
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function findChrome() {
  for (const c of CHROME_CANDIDATES) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('No Chrome/Chromium binary found (set BROWSER_BIN).');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Local CORS-enabled OpenAI-compatible mock server for real Chrome Browser-AI (BYOK) E2E testing.
 */
async function startMockOpenAiServer() {
  const seen = [];
  let slowStream = false;
  let controlledStream = false;
  let activeStream = null;
  let nextStreamSeq = 0;
  let consumedStreamSeq = 0;
  let streamWaiters = [];

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    seen.push({ url: req.url, auth: req.headers.authorization || '', body });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');

    if (controlledStream) {
      res.write('data: {"choices":[{"delta":{"content":"Inspecting schematic nets...\\n"}}]}\n\n');
      nextStreamSeq += 1;
      const ctrl = {
        seq: nextStreamSeq,
        closed: false,
        push(text) {
          if (!this.closed && !res.writableEnded) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
          }
        },
        finish(text = '') {
          if (!this.closed && !res.writableEnded) {
            if (text) {
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n`);
            } else {
              res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
            }
            res.write('data: [DONE]\n\n');
            res.end();
          }
          this.closed = true;
          if (activeStream === this) activeStream = null;
        },
      };
      activeStream = ctrl;
      req.on('close', () => {
        ctrl.closed = true;
        if (activeStream === ctrl) activeStream = null;
      });
      const waiters = streamWaiters;
      streamWaiters = [];
      for (const resolve of waiters) resolve(ctrl);
      return;
    }

    if (slowStream) {
      res.write('data: {"choices":[{"delta":{"content":"Inspecting layout slowly..."}}]}\n\n');
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.write('data: {"choices":[{"delta":{"content":" done."},"finish_reason":"stop"}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 6000);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    const msgs = body.messages || [];
    const last = msgs[msgs.length - 1];
    if (last?.role === 'user') {
      res.write('data: {"choices":[{"delta":{"content":"Checking ERC and fixing UART crossover now."}}]}\n\n');
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"e2e_tc_1","type":"function","function":{"name":"connect_pins","arguments":"{\\"wires\\":[{\\"net\\":\\"UART_HOST_TX\\",\\"pins\\":[\\"U1.5\\",\\"U3.4\\"],\\"replace\\":true},{\\"net\\":\\"UART_HOST_RX\\",\\"pins\\":[\\"U1.6\\",\\"U3.3\\"],\\"replace\\":true}]}"}}]},"finish_reason":"tool_calls"}]}\n\n'
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.write('data: {"choices":[{"delta":{"content":"Fixed UART TX→RX crossover. "}}]}\n\n');
    res.write(
      'data: {"choices":[{"delta":{"content":"ERC now reports 0 errors. Open question: do you want USB-C or USB-A?"},"finish_reason":"stop"}]}\n\n'
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    seen,
    setSlow(flag) {
      slowStream = Boolean(flag);
    },
    setControlled(flag) {
      controlledStream = Boolean(flag);
    },
    waitForStream(timeoutMs = 8000) {
      if (activeStream && !activeStream.closed && activeStream.seq > consumedStreamSeq) {
        consumedStreamSeq = activeStream.seq;
        return Promise.resolve(activeStream);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          streamWaiters = streamWaiters.filter((fn) => fn !== onReady);
          reject(new Error('Timed out waiting for controlled mock AI stream'));
        }, timeoutMs);
        const onReady = (ctrl) => {
          clearTimeout(timer);
          consumedStreamSeq = ctrl.seq;
          resolve(ctrl);
        };
        streamWaiters.push(onReady);
      });
    },
    close() {
      if (activeStream) activeStream.finish();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

async function launchChrome(chromeBin, userDataDir) {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    // Exercise WebGL2 on CI hosts without a GPU. Keep the 2D paths on the CPU.
    '--use-angle=swiftshader',
    '--disable-accelerated-2d-canvas',
    '--host-resolver-rules=MAP e2e.github.io 127.0.0.1',
    '--window-size=1440,900',
    'about:blank',
  ];
  const proc = spawn(chromeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not open DevTools port: ${stderr}`)), 15_000);
    proc.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });
  return { proc, wsUrl };
}

class CdpSession {
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    return new CdpSession(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    this.errors = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.errors.push(`PageException: ${d?.exception?.description || d?.text || JSON.stringify(d)}`);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const args = msg.params.args.map(a => a.description ?? a.value ?? a.unserializableValue ?? a.subtype ?? a.type);
        this.errors.push(`console.error: ${args.join(' ')}`);
      }
      if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        this.errors.push(`ConsoleError: ${msg.params.entry.text}`);
      }
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  async evalJs(sessionId, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(`JS error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async run(sessionId, name, args = {}) {
    const reply = await this.evalJs(sessionId, `boardlab.run('${name}', ${JSON.stringify(args)})`);
    assert.ok(reply.ok, reply.error);
    return reply.result;
  }

  async waitFor(sessionId, expr, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.evalJs(sessionId, expr);
      if (val) return val;
      await sleep(120);
    }
    throw new Error(`Timed out waiting for: ${expr}`);
  }

  async press(sessionId, key, code, windowsVirtualKeyCode, text = '', modifiers = 0) {
    const params = { key, code, windowsVirtualKeyCode, modifiers };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params, text }, sessionId);
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...params }, sessionId);
  }

  async centre(sessionId, element) {
    return this.evalJs(sessionId, `(() => {
      const r = ${element}.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
  }

  async click(sessionId, element) {
    const point = await this.centre(sessionId, element);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, sessionId);
    }
  }

  async tap(sessionId, element) {
    const point = await this.centre(sessionId, element);
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] }, sessionId);
    await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
  }

  async shot(sessionId, outDir, name) {
    if (!outDir) return;
    fs.mkdirSync(outDir, { recursive: true });
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const dest = path.join(outDir, name);
    fs.writeFileSync(dest, Buffer.from(data, 'base64'));
    console.log(`  saved screenshot: ${dest}`);
  }
}

/** A caught listener failure reaches CDP through console.error, without an uncaught exception. */
async function checkConsoleError(wsUrl, baseUrl) {
  // Use a separate tab and connection so the main run never needs to filter or clear errors.
  const probe = await CdpSession.connect(wsUrl);
  try {
    const { targetId } = await probe.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await probe.send('Target.attachToTarget', { targetId, flatten: true });
    await probe.send('Runtime.enable', {}, sessionId);
    await probe.send('Log.enable', {}, sessionId);
    await probe.send('Page.navigate', { url: `${baseUrl}/?test=1` }, sessionId);
    await probe.waitFor(sessionId, '!!window.boardlab');
    await probe.evalJs(sessionId, `import('./src/doc/state.js').then(({ createStore }) => {
      const store = createStore();
      store.subscribe(() => { throw new Error('E2E listener probe'); });
      store.notify();
    })`);
    await probe.send('Target.closeTarget', { targetId });
    assert.equal(probe.errors.length, 1, JSON.stringify(probe.errors));
    assert.match(probe.errors[0], /^console\.error: Store listener error: Error: E2E listener probe/);
    console.log('Isolated Chrome tab detected the expected Store listener error.');
  } finally {
    probe.ws.close();
  }
}

/** Track two Zigbee references where the canvas actually draws them, in CSS pixels. */
async function checkCanvasGestures(cdp, sessionId, mode, mobile) {
  const js = (expr) => cdp.evalJs(sessionId, expr);
  const canvas = `document.getElementById('${mode === 'pcb' ? 'board' : 'schematic'}-canvas')`;
  const fit = () => js("document.getElementById('fit-btn').click()");
  const read = () => js(`({ ...${canvas}.refs, selection: boardlab.state().selection })`);
  const touch = async (type, ...touchPoints) => {
    await cdp.send('Input.dispatchTouchEvent', { type, touchPoints }, sessionId);
    // Chromium can coalesce a pending touchmove until the next frame.
    if (type === 'touchMove') await js('new Promise(resolve => requestAnimationFrame(() => resolve()))');
  };
  const mouse = (type, point, extra = {}) => cdp.send('Input.dispatchMouseEvent', { type, ...point, ...extra }, sessionId);
  const { x, y } = await js(`(() => {
    const el = ${canvas}, ctx = el.getContext('2d');
    const rect = el.getBoundingClientRect();
    el.refs = {};
    const fillText = ctx.fillText;
    ctx.fillText = function (text, x, y, ...args) {
      if (text === 'C2' || text === 'C3') el.refs[text] = { x: rect.left + x, y: rect.top + y };
      fillText.call(this, text, x, y, ...args);
    };
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  })()`);

  function checkPan(before, after, dx, dy) {
    for (const ref of ['C2', 'C3']) {
      const mx = after[ref].x - before[ref].x;
      const my = after[ref].y - before[ref].y;
      assert.ok(Math.hypot(mx - dx, my - dy) < 0.1, `${mode} ${ref} moved (${mx}, ${my}), expected (${dx}, ${dy}) CSS px`);
    }
    assert.deepEqual(after.selection, before.selection, `${mode}: gesture changed the selection`);
  }

  async function select(ref, flipped = false) {
    const frame = await read();
    const p = frame[ref];
    // Zigbee C2 (y=4.5) and C3 (y=18) are 13.5 mm apart vertically. Pin 1 is 1 mm left of each PCB label.
    const offset = (frame.C3.y - frame.C2.y) / 13.5;
    const point = mode === 'pcb' ? { x: p.x + (flipped ? offset : -offset), y: p.y } : { x: p.x + 5, y: p.y + 8 };
    if (mobile) {
      await touch('touchStart', { id: 1, ...point });
      await touch('touchEnd');
    } else {
      await mouse('mousePressed', point, { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseReleased', point, { button: 'left', clickCount: 1 });
    }
    const { selection } = await read();
    assert.equal(selection?.kind, mode === 'pcb' ? 'pad' : 'symbol', `${mode}: missed ${ref}`);
    assert.equal(selection.component ?? selection.ref, ref);
    if (mode === 'pcb') assert.equal(selection.pin, '1');
  }

  await fit();
  await select('C2');
  const initial = await read();
  if (mode === 'pcb') {
    const side = () => js(`[document.getElementById('flip-btn').ariaPressed, document.getElementById('board-caption').innerText.includes('Bottom view')]`);
    const history = () => js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label)])');
    const before = await history();
    assert.deepEqual(await side(), ['false', false]);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, "document.getElementById('flip-btn')");
    assert.deepEqual(await side(), ['true', true]);
    const bottom = await read();
    for (const ref of ['C2', 'C3']) {
      assert.ok(Math.abs(initial[ref].x + bottom[ref].x - 2 * x) < 0.1, ref + ' must mirror about the centre');
      assert.equal(initial[ref].y, bottom[ref].y);
    }
    assert.deepEqual(bottom.selection, initial.selection);
    await select('C3', true);
    const coords = () => js("document.getElementById('coords-pill').textContent.split(',').map(parseFloat)");
    if (!mobile) await mouse('mouseMoved', bottom.C3);
    const [bx, by] = await coords();
    await cdp.press(sessionId, 'f', 'KeyF', 70, 'f');
    assert.deepEqual(await side(), ['false', false]);
    if (!mobile) {
      const [tx, ty] = await coords();
      assert.equal(ty, by);
      assert.ok(tx > 26 && Math.abs(bx + tx - 52) < 0.02, 'F must update coordinates under a stationary mouse');
    }
    await select('C2');
    checkPan(initial, await read(), 0, 0);
    assert.deepEqual(await history(), before);
  }
  if (mobile) {
    const a = { id: 1, x: x - 50, y };
    const b = { id: 2, x: x + 50, y };
    const left = { ...a, x: x - 75 };
    const right = { ...b, x: x + 75 };
    for (const [lift, keep] of [[left, right], [right, left]]) {
      await touch('touchStart', a, b);
      await touch('touchMove', left, right);
      const zoomed = await read();
      assert.ok(zoomed.C3.y - zoomed.C2.y > 1.4 * (initial.C3.y - initial.C2.y), `${mode}: expected pinch zoom`);
      assert.deepEqual(zoomed.selection, initial.selection);
      // A nonempty CDP touchEnd lists the contact to release. The other stays down.
      await touch('touchEnd', lift);
      checkPan(zoomed, await read(), 0, 0);
      await touch('touchMove', { ...keep, x: keep.x + 20 });
      checkPan(zoomed, await read(), 20, 0);
      await touch('touchMove', { ...keep, x: keep.x + 20, y: keep.y + 20 });
      await touch('touchEnd');
      checkPan(zoomed, await read(), 20, 20);
      await select('C3');
      await fit();
      await select('C2');
      checkPan(initial, await read(), 0, 0);
    }

    // Even two stationary contacts disqualify a tap. Cancellation must leave no stale pointers.
    await touch('touchStart', a, b);
    await touch('touchEnd');
    checkPan(initial, await read(), 0, 0);
    // A very close pair needs a usable distance before it can scale the drawing.
    await touch('touchStart', { ...a, x: x - 4 }, { ...b, x: x + 4 });
    await touch('touchMove', { ...a, x: x - 4 }, b);
    checkPan(initial, await read(), 0, 0);
    await touch('touchMove', a, b);
    const beforeCancel = await read();
    assert.ok(beforeCancel.C3.y - beforeCancel.C2.y > 1.5 * (initial.C3.y - initial.C2.y));
    await touch('touchCancel');
    checkPan(beforeCancel, await read(), 0, 0);
    await select('C3');

    // Force real capture loss while the contact remains on the canvas.
    await fit();
    await js(`${canvas}.addEventListener('gotpointercapture', e => e.target.releasePointerCapture(e.pointerId), {once:true})`);
    await touch('touchStart', a);
    await touch('touchMove', { ...a, x: a.x + 1 });
    const beforeLoss = await read();
    await touch('touchMove', { ...a, x: a.x + 20 });
    await touch('touchEnd');
    checkPan(beforeLoss, await read(), 0, 0);
    await select('C2');
  } else {
    await mouse('mousePressed', { x, y }, { button: 'right', buttons: 2 });
    await mouse('mouseReleased', { x, y }, { button: 'right' });
    checkPan(initial, await read(), 0, 0);

    // Keep dragging across an off-centre wheel zoom and Fit.
    await mouse('mousePressed', { x, y }, { button: 'left', buttons: 1 });
    await mouse('mouseMoved', { x: x + 3, y }, { buttons: 1 });
    checkPan(initial, await read(), 0, 0);
    await mouse('mouseMoved', { x: x + 20, y }, { buttons: 1 });
    checkPan(initial, await read(), 20, 0);
    await mouse('mouseWheel', { x: x + 20, y }, { deltaX: 0, deltaY: -120, buttons: 1 });
    await cdp.waitFor(sessionId, `${canvas}.refs.C3.y - ${canvas}.refs.C2.y > ${initial.C3.y - initial.C2.y} * 1.1`, 3000);
    const zoomed = await read();
    await mouse('mouseMoved', { x: x + 40, y }, { buttons: 1 });
    checkPan(zoomed, await read(), 20, 0);
    await fit();
    checkPan(initial, await read(), 0, 0);
    await mouse('mouseMoved', { x: x + 60, y }, { buttons: 1 });
    await mouse('mouseReleased', { x: x + 60, y }, { button: 'left' });
    checkPan(initial, await read(), 20, 0);
    await fit();
  }
  await js(`delete ${canvas}.getContext('2d').fillText; delete ${canvas}.refs`);
  console.log(`  ${mode}: ${mobile ? 'pinch in both lift orders, cancel, lost capture, tap' : 'click, drag, wheel'} and Fit passed`);
}

/** Undo, Redo, zoom and Fit from the keyboard, and the places where the keys must do nothing. */
async function checkShortcuts(cdp, sessionId, mode) {
  const js = (expr) => cdp.evalJs(sessionId, expr);
  const CTRL = 2, META = 4, SHIFT = 8;
  const z = (modifiers) => cdp.press(sessionId, modifiers & SHIFT ? 'Z' : 'z', 'KeyZ', 90, '', modifiers);
  const y = () => cdp.press(sessionId, 'y', 'KeyY', 89, '', CTRL);
  const zoomKeys = {
    '+': ['NumpadAdd', 107],
    '=': ['Equal', 187],
    '-': ['Minus', 189],
    0: ['Digit0', 48],
  };
  const type = (key) => cdp.press(sessionId, key, ...zoomKeys[key], key);
  const blur = () => js('document.activeElement?.blur()');
  const cursor = () => js('boardlab.state().cursor');
  // Commands run in order, so a read returns after any undo the keys started.
  const settled = async () => {
    await cdp.run(sessionId, 'get_board_state');
    return cursor();
  };
  const canvas = `document.getElementById('${mode === 'pcb' ? 'board' : 'schematic'}-canvas')`;
  const click = (id) => js(`document.getElementById('${id}').click()`);
  // The distance between two labels follows the scale of the active view.
  await js(`(() => {
    const el = ${canvas}, ctx = el.getContext('2d'), fillText = ctx.fillText;
    el.labels = {};
    ctx.fillText = function (text, x, y, ...args) {
      if (text === 'C2' || text === 'C3') el.labels[text] = { x, y };
      fillText.call(this, text, x, y, ...args);
    };
  })()`);
  const scale = () => js(`(async () => {
    for (let i = 0; i < 2; i++) await new Promise(resolve => requestAnimationFrame(resolve));
    const { C2, C3 } = ${canvas}.labels;
    return Math.hypot(C2.x - C3.x, C2.y - C3.y);
  })()`);
  const near = (actual, expected, what) =>
    assert.ok(Math.abs(actual / expected - 1) < 0.01, `${mode} ${what}: scale ${actual}, expected ${expected}`);

  assert.equal(await js('boardlab.state().viewMode'), mode);
  await blur();
  const start = await cursor();
  assert.ok(start > 0);
  for (const [undo, redo, what] of [
    [() => z(CTRL), () => z(CTRL | SHIFT), 'Ctrl+Z / Ctrl+Shift+Z'],
    [() => z(META), () => z(META | SHIFT), 'Meta+Z / Meta+Shift+Z'],
    [() => z(CTRL), y, 'Ctrl+Z / Ctrl+Y'],
  ]) {
    await undo();
    assert.equal(await settled(), start - 1, `${mode}: undo with ${what}`);
    await redo();
    assert.equal(await settled(), start, `${mode}: redo with ${what}`);
  }
  // Nothing left to redo: the button is disabled, and so are its keys.
  assert.equal(await js("document.getElementById('redo-btn').disabled"), true);
  await y();
  assert.equal(await settled(), start);
  // A disabled button must stop its keys even when the command itself could run.
  await js("document.getElementById('undo-btn').disabled = true");
  await z(CTRL);
  assert.equal(await settled(), start, `${mode}: Ctrl+Z must follow the disabled button`);
  await js("document.getElementById('undo-btn').disabled = false");

  await click('fit-btn');
  const fit = await scale();
  await type('+');
  near(await scale(), fit * 1.25, '+');
  await type('=');
  near(await scale(), fit * 1.25 ** 2, '=');
  await type('-');
  near(await scale(), fit * 1.25, '-');
  // The US keyboard has + on Shift and =.
  await cdp.press(sessionId, '+', 'Equal', 187, '+', SHIFT);
  near(await scale(), fit * 1.25 ** 2, 'Shift+Equal');
  await type('0');
  near(await scale(), fit, '0');
  await cdp.press(sessionId, '+', 'NumpadAdd', 107, '', SHIFT | CTRL);
  near(await scale(), fit, 'Ctrl++ belongs to the browser');

  const ignored = async (what) => {
    await z(CTRL);
    await type('+');
    await cdp.press(sessionId, 'f', 'KeyF', 70, 'f');
    assert.equal(await js("document.getElementById('flip-btn').ariaPressed"), 'false', what + ' must ignore F');
    assert.equal(await settled(), start, `${mode}: ${what} must ignore Ctrl+Z`);
    near(await scale(), fit, `${what} must ignore +`);
  };
  await js("document.querySelector('[data-tab=\"designer\"]').click(); document.getElementById('chat-input').focus()");
  for (const key of ['+', '=', '-', '0']) await type(key);
  assert.equal(await js("document.getElementById('chat-input').value"), '+=-0');
  await ignored('the chat field');
  for (const tag of ['textarea', 'div']) {
    await js(`(() => {
      const el = document.createElement('${tag}');
      el.id = 'editable-probe';
      if ('${tag}' === 'div') el.contentEditable = 'true';
      document.body.append(el);
      el.focus();
    })()`);
    await ignored(`an editable ${tag}`);
    await js("document.getElementById('editable-probe').remove()");
  }
  // From here on the field has lost focus, and its typed draft must survive every Ctrl+Z.
  const draft = async (what) =>
    assert.equal(await js("document.getElementById('chat-input').value"), 'draft', `${mode}: ${what} lost the chat draft`);
  await js("document.getElementById('chat-input').value = ''; document.getElementById('chat-input').focus()");
  for (const c of 'draft') await cdp.press(sessionId, c, `Key${c.toUpperCase()}`, c.toUpperCase().charCodeAt(0), c);
  await draft('typing');
  await js("document.getElementById('demo-select').focus()");
  await ignored('a select');
  await draft('a select');
  await click('connect-btn');
  assert.equal(await js("document.getElementById('modal-backdrop').hidden"), false);
  await blur();
  await ignored('an open modal');
  await draft('an open modal');
  await click('modal-close');
  for (const id of ['drop-overlay', 'busy-overlay']) {
    await js(`document.getElementById('${id}').hidden = false`);
    await ignored(`#${id}`);
    await draft(`#${id}`);
    await js(`document.getElementById('${id}').hidden = true`);
  }
  // The guards must not outlast what caused them.
  await type('+');
  near(await scale(), fit * 1.25, '+ after the guards');
  await type('0');
  await js(`document.getElementById('chat-input').value = ''; delete ${canvas}.getContext('2d').fillText`);
  console.log(`  ${mode} keyboard shortcuts: Undo, Redo, zoom, Fit; ignored in fields, modal, drop and busy overlays`);
}

async function searchBom(cdp, sessionId, mobile, text) {
  const input = "document.getElementById('bom-search-input')";
  await cdp.evalJs(sessionId, `${input}.scrollIntoView({block: 'nearest'}); ${input}.focus(); ${input}.select()`);
  if (text) {
    await cdp.send('Input.insertText', { text }, sessionId);
  } else if (mobile) {
    await cdp.tap(sessionId, "document.getElementById('bom-clear-btn')");
  } else {
    await cdp.press(sessionId, 'Tab', 'Tab', 9);
    assert.equal(await cdp.evalJs(sessionId, 'document.activeElement.id'), 'bom-clear-btn');
    await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
  }
  await cdp.waitFor(sessionId, `${input}.value === ${JSON.stringify(text)}`, 3000);
  assert.ok(await cdp.evalJs(sessionId, `document.activeElement === ${input}`), 'Typing and Clear keep focus in BOM search');
}

/** Locate both CC resistors from their shared BOM line, before and after compilation. */
async function checkBom(cdp, sessionId, shotDir, mobile, mode) {
  const js = (expr) => cdp.evalJs(sessionId, expr);
  const refButton = (ref) => `document.querySelector('#bom-list button[data-bom-ref="${ref}"]')`;
  const snapshot = () => js(`(() => {
    const s = boardlab.state();
    return {
      cursor: s.cursor, revisions: s.history.map(r => r.revision), qty: s.costQty,
      costs: document.getElementById('cost-summary-strip').innerText,
      bom: document.getElementById('bom-list').innerText,
    };
  })()`);

  async function checkCentre(ref, expectedMode, grid) {
    const { selection, view, view_mode } = await js(`boardlab.run('get_selection').then(r => r.result)`);
    assert.equal(view_mode, expectedMode);
    assert.equal(selection?.ref, ref);
    assert.equal(view.highlight_component, ref);
    assert.equal(view.highlight_net, '');
    assert.equal(view.focus_issue, '');
    assert.equal(await js(`${refButton(ref)}.getAttribute('aria-current')`), 'true');
    // Read the camera through the canvas hover path, independently of selection metadata.
    const centre = await js(`(() => {
      const el = document.querySelector('canvas:not([hidden])');
      const r = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent('pointermove', {
        clientX: r.left + Math.round(r.width) / 2, clientY: r.top + Math.round(r.height) / 2,
      }));
      return document.getElementById('coords-pill').textContent;
    })()`);
    if (expectedMode === 'pcb') {
      const { x_mm, y_mm } = await js(`(() => {
        const s = boardlab.state();
        return s.history[s.cursor].board.inspect.components.find(c => c.ref_des === '${ref}');
      })()`);
      assert.deepEqual(selection.point_mm, [x_mm, y_mm]);
      assert.equal(centre, `${x_mm.toFixed(2)}, ${y_mm.toFixed(2)} mm`);
    } else {
      assert.deepEqual(selection.location, grid);
      assert.equal(centre, `grid ${grid[0].toFixed(1)}, ${grid[1].toFixed(1)}`);
    }
  }

  await js(`document.querySelector('[data-tab="parts"]').click(); document.querySelector('[data-qty="10"]').click()`);
  const full = await snapshot();
  await searchBom(cdp, sessionId, mobile, 'r2');
  const before = await snapshot();
  assert.equal(await js(`document.querySelectorAll('.bom-row').length`), 1);
  assert.ok(await js(`${refButton('R1')}.closest('.bom-row').contains(${refButton('R2')})`));
  assert.ok(await js(`[...document.querySelectorAll('.bom-row')].every(row => row.scrollWidth <= row.clientWidth)`));
  await js(`${refButton('R1')}.scrollIntoView({block: 'center'})`);
  for (const ref of ['R1', 'R2']) {
    if (mobile) {
      await cdp.tap(sessionId, refButton(ref));
    } else {
      if (ref === 'R1') {
        await js(`${refButton(ref)}.focus()`);
        await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
      } else {
        await cdp.press(sessionId, 'Tab', 'Tab', 9);
        await cdp.press(sessionId, ' ', 'Space', 32, ' ');
      }
      assert.equal(await js('document.activeElement.dataset.bomRef'), ref);
    }
    await cdp.waitFor(sessionId, `boardlab.state().selection?.ref === '${ref}'`, 3000);
    await checkCentre(ref, mode, [24, ref === 'R1' ? 32 : 38]);
    assert.deepEqual(await snapshot(), before);
  }
  const shot = `${mobile ? 'mobile' : 'desktop'}-bom-${mode}`;
  await cdp.shot(sessionId, shotDir, `${shot}.png`);
  if (mode === 'schematic') {
    const color = "getComputedStyle(document.getElementById('bom-search-input')).backgroundColor";
    const initial = await js(color);
    await js("document.getElementById('theme-btn').click()");
    assert.notEqual(await js(color), initial);
    assert.deepEqual(await snapshot(), before);
    await cdp.shot(sessionId, shotDir, `${shot}-alternate.png`);
    await js("document.getElementById('theme-btn').click()");
  }
  await searchBom(cdp, sessionId, mobile, '');
  assert.deepEqual(await snapshot(), full, 'Clear restores all rows without changing prices or history');
  await js(`document.getElementById('chat-input').value = 'Explain this'; document.getElementById('chat-form').requestSubmit()`);
  assert.match(await js('boardlab.state().messages.at(-1).text'), /Component R2 .*CC2/);

  if (mode === 'pcb') {
    await js(`document.getElementById('swap-usba-btn').click()`);
    await cdp.waitFor(sessionId, `boardlab.state().cursor === ${before.cursor + 1}`);
    assert.equal(await js(`${refButton('R1')} || ${refButton('R2')} || boardlab.state().selection`), null);
    assert.equal(await js('boardlab.state().view.highlight_component'), '');
    assert.equal(await js('boardlab.state().viewMode'), 'pcb');
    await js(`${refButton('J1')}.click()`);
    await checkCentre('J1', 'schematic', [9.5, 19]); // USB-A, despite the old USB-C PCB
    await js(`document.getElementById('undo-btn').click()`);
    await cdp.waitFor(sessionId, `boardlab.state().cursor === ${before.cursor}`);
    const restored = await snapshot();
    assert.equal(restored.bom, full.bom);
    await js(`${refButton('R2')}.click()`);
    await checkCentre('R2', 'schematic', [24, 38]);
    assert.deepEqual(await snapshot(), restored, 'Selecting a restored symbol must preserve redo');
    assert.equal(await js(`document.getElementById('redo-btn').disabled`), false);
  }
  await js(`document.querySelector('[data-qty="5"]').click();
    document.querySelector('[data-mode="${mode === 'pcb' ? 'pcb' : 'blocks'}"]').click();
    document.querySelector('[data-tab="designer"]').click()`);
  console.log(`  BOM → ${mode}: R1 and R2 centred via ${mobile ? 'touch' : 'keyboard'}, costs and history intact`);
}

/** Search and category narrow the catalog together. Clear resets both and nothing else. */
async function checkCatalog(cdp, sessionId, shotDir, mobile) {
  const js = (expr) => cdp.evalJs(sessionId, expr);
  const device = mobile ? 'mobile' : 'desktop';
  const input = "document.getElementById('part-search-input')";
  const select = "document.getElementById('part-cat-select')";
  const clear = "document.getElementById('part-clear-btn')";
  const all = PARTS_CATALOG.map(p => p.lcsc);
  const others = () => js(`(() => {
    const s = boardlab.state();
    return [s.cursor, s.history.map(r => r.revision), s.costQty, s.selection,
      ...['bom-search-input', 'bom-count', 'bom-list', 'cost-summary-strip'].map(id => {
        const el = document.getElementById(id);
        return el.value ?? el.innerText;
      })];
  })()`);
  const type = async (text) => {
    await js(`${input}.focus(); ${input}.select()`);
    await cdp.send('Input.insertText', { text }, sessionId);
  };
  const pick = (value) => js(`${select}.value = '${value}'; ${select}.dispatchEvent(new Event('change', { bubbles: true }))`);
  const check = async (parts) => {
    assert.deepEqual(await js(`[...document.querySelectorAll('#catalog-list .part-head .mono')].map(el => el.innerText.slice(1, -1))`), parts);
    assert.equal(await js("document.getElementById('part-count').innerText"), `${parts.length} of ${all.length} parts`);
    assert.equal(await js("document.getElementById('part-count').getAttribute('role')"), 'status');
    assert.equal(await js(`${clear}.disabled`), !(await js(`${input}.value || ${select}.value`)));
    assert.equal(await js("document.querySelector('#catalog-list > .hint')?.innerText"), parts.length ? undefined : 'No matching catalog entries.');
  };
  const reset = async () => {
    if (mobile) {
      await cdp.tap(sessionId, clear);
    } else {
      await js(`${select}.focus()`);
      await cdp.press(sessionId, 'Tab', 'Tab', 9);
      assert.equal(await js('document.activeElement.id'), 'part-clear-btn');
      await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
    }
    await cdp.waitFor(sessionId, `${clear}.disabled`, 3000);
    assert.deepEqual(await js(`[${input}.value, ${select}.value, document.activeElement.id]`), ['', '', 'part-search-input']);
    await check(all);
  };

  await searchBom(cdp, sessionId, mobile, 'r2');
  const before = await others();
  await js(`${input}.closest('.section-card').scrollIntoView()`);
  await check(all);
  await cdp.shot(sessionId, shotDir, `${device}-catalog.png`);
  await js("document.querySelector('#catalog-list .part-card:last-child').scrollIntoView({ block: 'end' })");
  await cdp.shot(sessionId, shotDir, `${device}-catalog-end.png`);
  await js(`${input}.closest('.section-card').scrollIntoView()`);
  for (const category of new Set(PARTS_CATALOG.map(p => p.category))) {
    await pick(category);
    await check(PARTS_CATALOG.filter(p => p.category === category).map(p => p.lcsc));
  }
  // The closed select clips a long name without reporting overflow.
  assert.ok(await js(`(() => {
    const auto = ${select}.cloneNode(true);
    auto.removeAttribute('id');
    auto.style.cssText = 'position: absolute; width: max-content';
    ${select}.after(auto);
    const natural = auto.getBoundingClientRect().width;
    auto.remove();
    return ${select}.getBoundingClientRect().width >= natural - 0.5;
  })()`), `${device} category names fit`);
  await pick('usb_connector');
  await cdp.shot(sessionId, shotDir, `${device}-catalog-category.png`);
  await reset();
  await type('zigbee');
  await check(searchParts({ query: 'zigbee' }).parts.map(p => p.lcsc));
  await cdp.shot(sessionId, shotDir, `${device}-catalog-filtered.png`);
  await pick('led');
  await check([]);
  await cdp.shot(sessionId, shotDir, `${device}-catalog-empty.png`);
  await reset();
  assert.deepEqual(await others(), before, 'Catalog search leaves the BOM search, prices and history alone');
  await searchBom(cdp, sessionId, mobile, '');
}

/** Compare every batch to the local estimator, including the selected BOM and the undo stack. */
async function checkCosts(cdp, sessionId, shotDir, mobile, profileDir) {
  const js = (expr) => cdp.evalJs(sessionId, expr);
  const device = mobile ? 'mobile' : 'desktop';
  const button = qty => `document.querySelector('[data-qty="${qty}"]')`;
  const showCosts = () => js("document.getElementById('cost-heading').closest('.section-card').scrollIntoView()");
  const usd = n => `$${n.toFixed(2)}`;

  async function check(usb, qty, cursor, revisions, { query = '', refs, unpriced = [] } = {}) {
    const actual = await js(`(() => {
      const s = boardlab.state();
      const all = selector => [...document.querySelectorAll(selector)];
      const warning = document.getElementById('cost-unpriced');
      return {
        project: s.history[s.cursor].project,
        history: [s.cursor, s.history.map(r => r.revision)],
        qty: s.costQty,
        rows: all('.qty-group tr').map(row => [
          ...[...row.cells].map(cell => cell.innerText),
          row.getAttribute('aria-current'), row.querySelector('button').getAttribute('aria-pressed'),
        ]),
        kpis: all('#cost-summary-strip .kpi').map(k => [k.firstElementChild.innerText, k.lastElementChild.innerText]),
        query: document.getElementById('bom-search-input').value,
        count: document.getElementById('bom-count').innerText,
        empty: document.querySelector('#bom-list .hint')?.innerText,
        bom: all('#bom-list .bom-row').map(row => [
          [...row.querySelectorAll('[data-bom-ref]')].map(btn => btn.innerText),
          row.querySelector('.bom-details > span').innerText,
          row.querySelector('.bom-cost > strong').innerText,
        ]),
        catalogQuery: document.getElementById('part-search-input').value,
        catalogCount: document.getElementById('part-count').innerText,
        catalog: all('#catalog-list .part-card').map(card => [
          card.querySelector('.part-head .mono').innerText.slice(1, -1), card.querySelector('.mini-btn')?.innerText ?? '',
        ]),
        warning: warning.checkVisibility() ? warning.innerText : '',
        disclaimer: document.getElementById('cost-disclaimer').innerText,
        overflow: all('html, #tab-parts, #parts-project-content, #tab-parts .section-card, .cost-comparison, ' +
          '#cost-summary-strip, .part-card, .catalog-search, .bom-search, .bom-search .search-row, #bom-list, .bom-row')
          .filter(el => el.scrollWidth > el.clientWidth).map(el => el.id || el.className || el.tagName),
      };
    })()`);
    assert.deepEqual(actual.history, [cursor, revisions], 'Quantity and BOM search must preserve undo and redo');
    assert.equal(actual.project.requirements.usb_connector.value, usb);
    assert.equal(actual.qty, qty);
    assert.deepEqual(actual.overflow, [], `${device} horizontal overflow at ${qty}×`);
    const estimates = [3, 5, 10, 25].map(n => estimateProjectCost(actual.project, n));
    assert.equal(estimates[0].pcb_bare_batch_usd, 2, '3 boards incur the full 5-board PCB minimum');
    assert.equal(estimates[0].pcb_bare_per_board_usd, 0.67);
    assert.deepEqual(actual.rows, estimates.map(c => [
      `${c.quantity}×`, usd(c.total_per_board_usd), usd(c.total_batch_usd),
      String(c.quantity === qty), String(c.quantity === qty),
    ]));
    const cost = estimates.find(c => c.quantity === qty);
    assert.deepEqual(actual.kpis, [
      [usd(cost.bom_per_board_usd), 'BOM / board'], [usd(cost.pcb_bare_batch_usd), `PCB (${qty}×)`],
      [usd(cost.total_batch_usd), 'Est. batch'], [`${cost.basic_part_lines}/${cost.extended_part_lines}`, 'Basic/Ext'],
    ]);
    // Each expected ref identifies a full line, including all its sibling references.
    const lines = refs ? refs.map(ref => cost.bom_lines.find(line => line.refs.includes(ref))) : cost.bom_lines;
    assert.equal(actual.query, query);
    assert.equal(actual.count, `${lines.length} of ${cost.bom_lines.length} rows`);
    assert.equal(actual.empty, lines.length ? undefined : 'No matching BOM rows.');
    assert.deepEqual(actual.bom, lines.map(line => [
      line.refs, `${line.jlc_type} · ${line.total_qty} pcs @ $${line.unit_usd.toFixed(3)}`, usd(line.batch_usd),
    ]));
    // The catalog names every component that uses a part, exactly as its BOM row does.
    const bound = Object.fromEntries(cost.bom_lines.map(line => [line.lcsc, `Bound (${line.refs.join(', ')})`]));
    assert.ok(actual.catalog.length);
    assert.equal(actual.catalogCount, `${actual.catalog.length} of ${PARTS_CATALOG.length} parts`);
    for (const [lcsc, label] of actual.catalog) {
      if (bound[lcsc]) assert.equal(label, bound[lcsc], `${device} catalog ${lcsc}`);
      else assert.doesNotMatch(label, /Bound/, `${device} catalog ${lcsc}`);
    }
    const labels = Object.fromEntries(actual.catalog);
    if (!actual.catalogQuery) {
      assert.equal(actual.catalog.length, PARTS_CATALOG.length);
      assert.equal(labels.C15850, 'Bound (C1, C2)');
      assert.equal(labels.C23186, usb === 'USB-C' ? 'Bound (R1, R2)' : 'Bind → R3');
    }
    assert.equal(actual.disclaimer, `${cost.extended_feeder_note} ${cost.cost_disclaimer}`);
    assert.deepEqual(cost.unbound_refs, unpriced);
    if (unpriced.length) assert.ok(actual.warning.includes(unpriced.join(', ')), 'Identify all unpriced parts');
    else assert.equal(actual.warning, '');
  }

  async function choose(qty) {
    await showCosts();
    if (mobile) {
      // Both the quantity button and the price cells are touch targets.
      await cdp.tap(sessionId, qty === 10 ? `${button(qty)}.closest('tr').cells[2]` : button(qty));
    } else {
      if (qty === 25) {
        await js(`${button(10)}.focus()`);
        await cdp.press(sessionId, 'Tab', 'Tab', 9);
        await cdp.press(sessionId, ' ', 'Space', 32, ' ');
      } else {
        await js(`${button(qty)}.focus()`);
        await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
      }
      assert.equal(await js('document.activeElement.dataset.qty'), String(qty));
    }
    await cdp.waitFor(sessionId, `boardlab.state().costQty === ${qty}`, 3000);
  }

  /** Save the BOM with the button and compare the file to the rows of the estimate. */
  async function download(qty, unpriced = []) {
    const downloadPath = path.join(profileDir, `bom-${device}`);
    const file = path.join(downloadPath, `zigbee-dongle-bom-${qty}x.csv`);
    fs.rmSync(file, { force: true });
    const target = "document.getElementById('dl-bom-btn')";
    assert.equal(await js(`${target}.innerText`), `Download BOM for ${qty} boards (CSV)`);
    await js(`${target}.scrollIntoView({ block: 'center' })`);
    assert.ok(await js(`${target}.scrollWidth <= ${target}.clientWidth`));
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
    try {
      if (mobile) {
        await cdp.tap(sessionId, target);
      } else {
        await js(`${target}.focus()`);
        await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
      }
      for (let i = 0; i < 50 && !fs.existsSync(file); i++) await sleep(100);
    } finally {
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
    }
    const csv = fs.readFileSync(file, 'utf8');
    const project = await js('(() => { const s = boardlab.state(); return s.history[s.cursor].project; })()');
    const { bom_lines: lines } = estimateProjectCost(project, qty);
    assert.deepEqual(csv.split('\r\n'), [
      'References,MPN,LCSC,Quantity,Unit price (USD),Line total (USD)',
      ...lines.map(l => [
        l.refs.length > 1 ? `"${l.refs.join(', ')}"` : l.refs[0], l.mpn, l.lcsc, l.total_qty, l.unit_usd,
        Number((l.unit_usd * l.total_qty).toFixed(4)),
      ].join(',')),
      ...unpriced.map(ref => `${ref},,,${qty},,`),
      '',
    ]);
    return csv;
  }

  await check('USB-C', 5, 0, [1]);
  assert.ok((await download(5)).includes('"R1, R2",0805W8F5101T5E,C23186,10,0.008,0.08\r\n'));
  await cdp.shot(sessionId, shotDir, `${device}-bom-download.png`);
  await check('USB-C', 5, 0, [1]);
  await js("[...document.querySelectorAll('.part-card')].find(c => c.innerText.includes('C23186')).scrollIntoView({ block: 'center' })");
  await cdp.shot(sessionId, shotDir, `${device}-catalog-bound.png`);
  await choose(3);
  await check('USB-C', 3, 0, [1]);
  await cdp.shot(sessionId, shotDir, `${device}-costs-usbc.png`);

  const search = text => searchBom(cdp, sessionId, mobile, text);
  const catalog = "document.getElementById('part-search-input')";
  await js(`${catalog}.focus()`);
  await cdp.send('Input.insertText', { text: 'Zigbee' }, sessionId);
  const catalogResults = "document.getElementById('catalog-list').innerText";
  const original = await js(catalogResults);
  // Start with the field near the top. A shrinking list used to clamp scrollTop on every key.
  await js("document.querySelector('.bom-search').scrollIntoView()");
  const fieldTop = () => js("document.getElementById('bom-search-input').getBoundingClientRect().top");
  const initialTop = await fieldTop();
  for (const [query, refs] of [
    ['r', ['R1', 'U2', 'U1', 'R3']], ['r2', ['R2']],
    ['C1', ['C1', 'J1', 'C3']], [' c2 ', ['C2', 'R1', 'R3']],
    ['C2318', ['R1']], [' w8f ', ['R1', 'R3']], ['c165948', ['J1']], ['no-match', []], [''],
  ]) {
    await search(query);
    assert.equal(await fieldTop(), initialTop, `${device} BOM search moved on ${query || 'Clear'}`);
    await check('USB-C', 3, 0, [1], { query, refs });
    if (query === ' c2 ') await cdp.shot(sessionId, shotDir, `${device}-bom-c2.png`);
    if (query === 'no-match') await cdp.shot(sessionId, shotDir, `${device}-bom-empty.png`);
  }
  await search('r2');
  assert.equal(await js(`${catalog}.value`), 'Zigbee');
  assert.equal(await js(catalogResults), original);
  await js(`${catalog}.value = ''; ${catalog}.dispatchEvent(new Event('input'))`);
  const resistors = { query: 'r2', refs: ['R2'] };
  await check('USB-C', 3, 0, [1], resistors);
  assert.equal(await js('document.activeElement.id'), 'bom-search-input');
  await js("document.getElementById('swap-usba-btn').click()");
  await cdp.waitFor(sessionId, 'boardlab.state().cursor === 1', 5000);
  await check('USB-A', 3, 1, [1, 2], { query: 'r2', refs: [] });
  await search('');
  await check('USB-A', 3, 1, [1, 2]);
  assert.equal(await js('boardlab.state().history[1].project.schematic.symbols.length'), 10, 'USB-A removes R1 & R2');
  assert.match(await js('boardlab.state().lastImpact.summary'), /C2765195/);
  await choose(10);
  await check('USB-A', 10, 1, [1, 2]);
  await cdp.shot(sessionId, shotDir, `${device}-02-parts-usba-swap.png`);
  await search('r2');
  await check('USB-A', 10, 1, [1, 2], { query: 'r2', refs: [] });
  await js("document.getElementById('undo-btn').click()");
  await cdp.waitFor(sessionId, 'boardlab.state().cursor === 0', 5000);
  await check('USB-C', 10, 0, [1, 2], resistors);
  // The search narrows the list on screen, not the file.
  assert.ok((await download(10)).includes('"R1, R2",0805W8F5101T5E,C23186,20,0.005,0.1\r\n'));
  await check('USB-C', 10, 0, [1, 2], resistors);
  await choose(25);
  await check('USB-C', 25, 0, [1, 2], resistors);
  await search('');
  await check('USB-C', 25, 0, [1, 2]);
  await choose(5);
  await check('USB-C', 5, 0, [1, 2]);

  for (const ref of ['R90', 'R91']) {
    assert.ok(await js(`boardlab.run('add_symbol', { ref: '${ref}', symbol_id: 'resistor' }).then(r => r.ok)`));
  }
  await showCosts();
  await check('USB-C', 5, 2, [1, 2, 3], { unpriced: ['R90', 'R91'] });
  await cdp.shot(sessionId, shotDir, `${device}-costs-unpriced.png`);
  await download(5, ['R90', 'R91']);
  await js("boardlab.run('undo')");
  await check('USB-C', 5, 1, [1, 2, 3], { unpriced: ['R90'] });
  await js("boardlab.run('undo')");
  await check('USB-C', 5, 0, [1, 2, 3]);
  await checkCatalog(cdp, sessionId, shotDir, mobile);
  await check('USB-C', 5, 0, [1, 2, 3]);
  console.log(`  ${device} costs: BOM search and CSV, 3/5/10/25×, USB swap + undo, unpriced parts, ${mobile ? 'touch' : 'keyboard'} and history passed`);
}

async function checkOpenRows(cdp, sessionId, stage) {
  const data = await cdp.evalJs(sessionId, `(() => {
    const s = boardlab.state(), rev = s.history[s.cursor];
    const inspect = (s.proposal || rev.board)?.inspect;
    const all = selector => [...document.querySelectorAll(selector)];
    const total = document.getElementById('open-total');
    return {
      expected: inspect?.nets.map(n => [n.name, n.open_connections]),
      open: inspect?.stats.open_connections,
      total: total.hidden ? null : Number(total.textContent),
      status: document.getElementById('open-nets-status').innerText,
      preview: !!s.proposal, stale: !!rev.project?.stale?.pcb,
      allNets: document.getElementById('all-nets-card').checkVisibility(),
      rows: all('#open-nets button').filter(b => b.checkVisibility())
        .map(b => [b.firstElementChild.textContent, Number(b.lastElementChild.textContent)]),
      overflow: all('html, #tab-route, #open-nets-card, #all-nets-card, .net-search, .net-list, .net-list button')
        .filter(el => el.scrollWidth > el.clientWidth).map(el => el.id || el.dataset.openNet),
    };
  })()`);
  assert.deepEqual(data.overflow, [], stage);
  assert.equal(data.allNets, !!data.expected, stage);
  if (!data.expected) {
    assert.equal(data.total, null, stage);
    assert.deepEqual(data.rows, []);
    assert.match(data.status, /No PCB/);
    return;
  }
  const expected = data.expected.filter(([, count]) => count > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b, 'en'));
  assert.deepEqual(data.rows, expected, stage);
  assert.equal(data.rows.reduce((sum, [, count]) => sum + count, 0), data.open, stage);
  assert.equal(data.total, data.open, stage);
  assert.equal(data.status.includes('Proposal preview'), data.preview);
  assert.equal(data.status.includes('out of date'), data.stale);
  assert.equal(data.status.includes('All nets connected'), !data.stale && data.open === 0);
  return data.open;
}

/** The UART fix and pad taps can highlight rows below the fold without using Route. */
async function checkNetReveal(cdp, sessionId, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const visibleNet = () => js(`(() => {
    const list = document.getElementById('open-nets');
    const row = list.querySelector('[aria-pressed="true"]');
    const box = list.getBoundingClientRect(), selected = row?.getBoundingClientRect();
    return selected && selected.top >= box.top && selected.bottom <= box.bottom && row.dataset.openNet;
  })()`);
  await js(`document.querySelector('[data-tab="route"]').click()`);
  assert.equal(await visibleNet(), 'UART_HOST_TX', 'Reveal the net highlighted by Fix UART');
  await js(`document.getElementById('open-nets').scrollTop = 0`);
  await js(`boardlab.run('set_view', { issues: false, fit: true })`);
  assert.equal(await js("document.getElementById('open-nets').scrollTop"), 0, 'Keep manual scrolling on a layer change');

  // Hit U1 pin 3 on the fitted PCB with the overlapping DRC rings hidden.
  const point = await js(`(() => {
    const s = boardlab.state(), board = s.history[s.cursor].board.inspect;
    const pad = board.pads.find(p => p.comp_ref === 'U1' && p.pin_name === '3');
    const b = board.bounds_mm, r = document.getElementById('board-canvas').getBoundingClientRect();
    const scale = 0.84 * Math.min(r.width / b.width, r.height / b.height);
    return { x: r.left + r.width / 2 + (pad.x_mm - (b.min_x + b.max_x) / 2) * scale,
             y: r.top + r.height / 2 - (pad.y_mm - (b.min_y + b.max_y) / 2) * scale };
  })()`);
  if (mobile) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] }, sessionId);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
  } else {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, sessionId);
    }
  }
  assert.equal(await js('boardlab.state().selection?.kind'), 'pad');
  assert.equal(await visibleNet(), 'USB_DP', 'Reveal the last row after a pad tap');
  assert.match(await js("document.getElementById('trace-source').textContent"), /USB_DP has no routed traces/);
  await js(`boardlab.run('set_view', { issues: true })`);
}

/** Inspect the routed preview while the approved board has no traces. */
async function checkAllNets(cdp, sessionId, shotDir, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const input = "document.getElementById('net-search-input')";
  const first = "document.querySelector('#all-nets button')";
  const count = () => js("document.getElementById('net-count').innerText");
  const choose = async element => {
    await js(`${element}.scrollIntoView({ block: 'nearest' })`);
    if (mobile) return cdp.tap(sessionId, element);
    await js(`${element}.focus()`);
    await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
  };
  const sort = value => js(`(() => {
    const select = document.getElementById('net-sort');
    select.value = '${value}';
    select.dispatchEvent(new Event('change'));
    return ${first}.dataset.net;
  })()`);
  assert.equal(await count(), '14 of 14 nets');
  assert.equal(await sort('length'), '3V3');
  assert.equal(await sort('vias'), 'GND');
  await choose(first);
  // The guided UART repair and a clean project can produce different routes.
  const power = await js("boardlab.state().proposal.inspect.nets.find(n => n.name === 'GND')");
  assert.ok(power.length_mm > 0 && power.via_count > 0);
  assert.equal(await js(`${first}.querySelector('strong').innerText`), `${Number(power.length_mm.toFixed(1))} mm`);
  assert.equal(await js(`${first}.querySelector('.net-counts').innerText`),
    `${power.via_count} via${power.via_count === 1 ? '' : 's'} · 17 pads`);
  assert.equal(await js(`${first}.querySelector('.net-status').innerText`), 'Routed');
  const layers = await js(`${first}.querySelector('.net-layers').innerText`);
  assert.match(layers, /F\.Cu [\d.]+ mm/);
  assert.match(layers, /B\.Cu [\d.]+ mm/);
  await choose("document.getElementById('clear-net-btn')");
  assert.equal(await js('boardlab.state().view.highlight_net'), '');
  assert.equal(await sort('name'), '3V3');
  await js(`${input}.focus()`);
  await cdp.send('Input.insertText', { text: 'ｕａｒｔ_HOST_tx' }, sessionId);
  assert.equal(await count(), '1 of 14 nets');
  await choose(first);
  assert.equal(await js('boardlab.state().selection.net'), 'UART_HOST_TX');
  assert.equal(await js(`${first}.getAttribute('aria-pressed')`), 'true');
  if (!mobile) assert.ok(await js(`document.activeElement === ${first}`));

  // At board Fit the two pads span less than a quarter of the bitmap. The
  // guided route bends outside the left pad, so allow room for that trace.
  const span = await js(`(async () => {
    const { highlight } = (await import('./src/theme.js')).canvasPalette();
    const rgb = parseInt(highlight.slice(1), 16);
    const el = document.getElementById('board-canvas');
    const pixels = el.getContext('2d').getImageData(0, 0, el.width, el.height).data;
    let left = el.width, right = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if ((pixels[i] << 16 | pixels[i+1] << 8 | pixels[i+2]) !== rgb) continue;
      const x = i / 4 % el.width;
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
    return [left / el.width, right / el.width];
  })()`);
  assert.ok(span[0] > 0.07 && span[0] < 0.12 && Math.abs(span[1] - 0.92) < 0.01, `UART_HOST_TX bounds: ${span}`);
  await cdp.shot(sessionId, shotDir, `${mobile ? 'mobile' : 'desktop'}-all-nets.png`);
  await choose(first);
  assert.equal(await js('boardlab.state().selection'), null);
  await choose(first);
  await js(`${input}.focus()`);
  await cdp.press(sessionId, 'f', 'KeyF', 70, 'f');
  await cdp.press(sessionId, 'Escape', 'Escape', 27);
  assert.equal(await count(), '0 of 14 nets');
  assert.equal(await js("document.getElementById('flip-btn').getAttribute('aria-pressed')"), 'false');
  assert.equal(await js('boardlab.state().view.highlight_net'), 'UART_HOST_TX');
  await choose("document.getElementById('net-clear-btn')");
  assert.ok(await js(`document.activeElement === ${input}`));
  assert.equal(await count(), '14 of 14 nets');
  assert.equal(await sort('open'), '3V3');
}

/** Exercise Route from the compiled Zigbee PCB. Leave the original board ready for the guided route. */
async function checkOpenNets(cdp, sessionId, shotDir, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const check = stage => checkOpenRows(cdp, sessionId, stage);
  const device = mobile ? 'mobile' : 'desktop';
  const first = "document.querySelector('#open-nets button')";
  const enter = () => cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
  const tapOrEnter = async element => {
    if (mobile) await cdp.tap(sessionId, element);
    else {
      await js(`${element}.focus()`);
      await enter();
      assert.equal(await js(`document.activeElement === ${element}`), true);
    }
  };
  const history = () => js('(() => { const s = boardlab.state(); return [s.cursor, s.history.map(r => [r.revision, r.label])]; })()');
  await js(`document.querySelector('[data-tab="route"]').click()`);
  await run('undo');
  assert.equal(await check('before compilation'), undefined);
  await run('redo');
  const open = await check('before routing');
  assert.ok(open > 0);

  // Compile a real long, markup-like name, then undo both test revisions.
  const longName = 'UART_<TX>&' + 'LongName'.repeat(12);
  await run('connect_pins', { net: longName, pins: ['U1.5', 'U3.4'] });
  assert.equal(await check('outdated PCB'), open);
  await run('compile_to_pcb');
  await check('long name');
  const longRow = `[...document.querySelectorAll('#open-nets button')].find(b => b.firstElementChild.textContent === '${longName}')`;
  await js(`${longRow}.scrollIntoView({block: 'center'})`);
  await tapOrEnter(longRow);
  assert.equal(await js('boardlab.state().view.highlight_net'), longName);
  await check('selected long name');
  await cdp.shot(sessionId, shotDir, `${device}-net-long.png`);
  await run('undo');
  await run('undo');

  const before = await history();
  const theme = await js("import('./src/theme.js').then(m => m.currentTheme())");
  for (const mode of ['light', 'dark']) {
    await js(`import('./src/theme.js').then(m => m.setTheme('${mode}'))`);
    await run('set_view', { mode: 'schematic', highlight_component: 'R1', focus_issue: 'drc-1' });
    await tapOrEnter(first);
    const selected = await js("boardlab.run('get_selection').then(r => r.result)");
    assert.equal(selected.view_mode, 'pcb');
    assert.equal(selected.selection.net, 'GND');
    assert.equal(selected.view.highlight_net, 'GND');
    assert.equal(selected.view.highlight_component, '');
    assert.equal(selected.view.focus_issue, '');
    assert.equal(await js(`${first}.getAttribute('aria-pressed')`), 'true');
    await cdp.shot(sessionId, shotDir, `${device}-net-${mode}.png`);

    // Count the highlighted pads and dashed segments actually drawn by the PCB canvas.
    const painted = () => js(`(async () => {
      const { highlight } = (await import('./src/theme.js')).canvasPalette();
      const g = document.getElementById('board-canvas').getContext('2d');
      let pads = 0, wires = 0;
      for (const op of ['fill', 'fillRect', 'stroke']) {
        const paint = g[op];
        g[op] = function (...args) {
          if (op === 'stroke') {
            if (g.strokeStyle === highlight && g.getLineDash().length) wires++;
          } else if (g.fillStyle === highlight) pads++;
          paint.apply(g, args);
        };
      }
      document.getElementById('fit-btn').click();
      for (const op of ['fill', 'fillRect', 'stroke']) delete g[op];
      return [pads, wires];
    })()`);
    assert.deepEqual(await painted(), [17, 16], 'GND pads and airwires');
    await run('set_view', { ratsnest: false, front: false, back: false, pads: false });
    assert.deepEqual(await painted(), [0, 0]);
    if (mobile) await cdp.tap(sessionId, "document.querySelectorAll('#open-nets button')[1]");
    else {
      await cdp.press(sessionId, 'Tab', 'Tab', 9);
      await cdp.press(sessionId, ' ', 'Space', 32, ' ');
    }
    assert.equal(await js('boardlab.state().view.highlight_net'), '3V3');
    assert.equal(await check('layers hidden'), open);
    assert.deepEqual(await painted(), [0, 0], 'Selecting a net must respect hidden layers and Airwires');
    await run('set_view', { front: true, back: true, pads: true });
    assert.deepEqual(await painted(), [7, 0]);
    await run('set_view', { ratsnest: true });
    assert.deepEqual(await painted(), [7, 6]);
    if (mobile) await cdp.tap(sessionId, "document.getElementById('clear-net-btn')");
    else await cdp.press(sessionId, 'Escape', 'Escape', 27);
    assert.equal(await js('boardlab.state().view.highlight_net'), '');
    await tapOrEnter(first);
    await tapOrEnter(first);
    if (mobile) {
      const [cleared, idle] = await js(`[...document.querySelectorAll('#open-nets button')].slice(0, 2).map(b => {
        const style = getComputedStyle(b);
        return [style.backgroundColor, style.color];
      })`);
      assert.deepEqual(cleared, idle, 'A second tap must remove the selected colours, even with sticky hover');
    }
    assert.deepEqual(await painted(), [0, 0]);
    assert.equal(await js('boardlab.state().selection'), null);
    assert.deepEqual(await history(), before, 'Row selection and clearing must preserve undo and redo');
  }
  await js(`import('./src/theme.js').then(m => m.setTheme('${theme}'))`);
  await tapOrEnter(first);
  await js("document.getElementById('run-route-btn').click()");
  await cdp.waitFor(sessionId, '!!boardlab.state().proposal && !boardlab.state().busy');
  assert.equal(await check('proposal'), 0);
  assert.equal(await js('boardlab.state().view.highlight_net'), '');
  await cdp.shot(sessionId, shotDir, `${device}-net-preview.png`);
  await checkAllNets(cdp, sessionId, shotDir, mobile);
  await js("document.getElementById('banner-discard-btn').click()");
  await cdp.waitFor(sessionId, '!boardlab.state().proposal');
  assert.equal(await check('discard'), open);
  assert.equal(await js('boardlab.state().view.highlight_net'), '');
  assert.match(await js("document.querySelector('#all-nets button').innerText"), /GND\s+0 mm\s+0 vias · 17 pads\s+16 open/);
  assert.deepEqual(await history(), before);
  await js(`document.querySelector('[data-tab="designer"]').click()`);
  console.log(`  ${device} Route: ${open} open → preview 0 → discard ${open}, layers, long name and ${mobile ? 'touch' : 'keyboard'} in both themes passed`);
}

async function checkAppliedNets(cdp, sessionId) {
  const js = expr => cdp.evalJs(sessionId, expr);
  await js(`document.querySelector('[data-tab="route"]').click()`);
  assert.equal(await checkOpenRows(cdp, sessionId, 'apply'), 0);
  const applied = await js('boardlab.state().cursor');
  await js("boardlab.run('undo')");
  assert.ok(await checkOpenRows(cdp, sessionId, 'undo') > 0);
  await js("document.querySelector('#open-nets button').click()");
  assert.equal(await js("document.getElementById('redo-btn').disabled"), false);
  await js("boardlab.run('redo')");
  assert.equal(await js('boardlab.state().cursor'), applied);
  assert.equal(await checkOpenRows(cdp, sessionId, 'redo'), 0);
  assert.equal(await js('boardlab.state().view.highlight_net'), '');
  const gnd = await js("boardlab.state().history[boardlab.state().cursor].board.inspect.nets.find(n => n.name === 'GND')");
  assert.ok(gnd.length_mm > 0);
  assert.equal(await js("document.querySelector('#all-nets [data-net=\"GND\"] strong').innerText"), `${Number(gnd.length_mm.toFixed(1))} mm`);
  await js(`document.querySelector('[data-tab="designer"]').click()`);
}

async function tapFittedTrace(cdp, sessionId, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  // Tap the middle of a long straight on the fitted board, with normal pad picking.
  await run('set_view', { fit: true, front: true, back: true, pads: true });
  await js("document.getElementById('tab-route').scrollTop = 0");
  const point = await js(`(() => {
    const i = boardlab.state().proposal.inspect, b = i.bounds_mm;
    const r = document.getElementById('board-canvas').getBoundingClientRect();
    const scale = 0.84 * Math.min(r.width / b.width, r.height / b.height);
    return i.traces.flatMap(t => t.pts.slice(1).map(([x,y], j) => {
      const [u,v] = t.pts[j];
      const clearance = Math.min(...[...i.pads, ...i.vias].map(p =>
        Math.hypot((x+u)/2-p.x_mm, (y+v)/2-p.y_mm))) * scale;
      return { x: r.left + r.width / 2 + (x + u - b.min_x - b.max_x) * scale / 2,
        y: r.top + r.height / 2 - (y + v - b.min_y - b.max_y) * scale / 2, clearance, length: Math.hypot(x-u,y-v) };
    })).filter(p => p.clearance > 17 && document.elementFromPoint(p.x,p.y)?.id === 'board-canvas')
      .sort((a,b) => b.length-a.length)[0];
  })()`);
  const { x, y } = point;
  if (mobile) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }, sessionId);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
  } else {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, sessionId);
    }
  }
  const picked = await js('boardlab.state().selection');
  assert.equal(picked?.kind, 'trace');
  return picked;
}

/** Compare the read-only calculator to the active PCB and MCP in both themes. */
async function checkImpedance(cdp, sessionId, shotDir, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const device = mobile ? 'mobile' : 'desktop';
  const field = id => `document.getElementById('impedance-${id}')`;
  const value = id => js(`${field(id)}.value`);
  const text = id => js(`${field(id)}.textContent`);
  const press = async selector => {
    const el = `document.querySelector('${selector}')`;
    await js(`${el}.scrollIntoView({ block: 'nearest' })`);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, el);
  };
  const set = (id, value) => js(`(() => {
    const input = ${field(id)};
    input.value = '${value}';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const snapshot = () => js('([boardlab.state().cursor, boardlab.state().history.length, boardlab.state().proposal?.sha256, boardlab.state().selection, boardlab.state().view])');
  const shot = async name => {
    await js(`${field('card')}.scrollIntoView({ block: 'start' })`);
    const overflow = await js(`[...document.querySelectorAll('html, #tab-route, #impedance-card, #impedance-card *')]
      .filter(el => el.checkVisibility() && el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => el.id || el.tagName)`);
    assert.deepEqual(overflow, [], name);
    if (shotDir) {
      await cdp.waitFor(sessionId, "document.getElementById('toast').hidden");
      await sleep(180); // Let the touch highlight fade.
      await cdp.shot(sessionId, shotDir, `${device}-impedance-${name}.png`);
    }
    assert.ok(await js(`${field('recommended')}.getBoundingClientRect().bottom <= document.getElementById('tab-route').getBoundingClientRect().bottom`), 'Target width visible at ' + name);
  };
  await run('load_project');
  await run('compile_to_pcb');
  await press('[data-tab="route"]');
  await press('#all-nets [data-net="USB_DP"]');
  await press('#impedance-card > summary');
  assert.match(await text('source'), /USB_DP has no routed traces. Manual width/);
  await run('route_board', { engine: 'wasm' });
  await press('#all-nets [data-net="USB_DP"]');
  const initial = await snapshot();
  const copper = await run('trace_impedance', { net: 'USB_DP' });
  assert.equal(copper.target, 'proposal');
  assert.match(await text('source'), /Preview · Net USB_DP/);
  assert.ok((await text('source')).includes(copper.layer));
  assert.equal(Number(await value('width')), copper.width_mm);
  const original = await js("import('./src/theme.js').then(m => m.currentTheme())");
  // On 2-layer FR-4 the thickness correction brings the default 0.2 mm gap just below 0.1 H.
  await press('[data-ohm="90"]');
  assert.equal(await value('stackup'), 'fr4');
  assert.match(await text('error'), /extrapolated/);
  assert.equal(await text('value'), '121.4 Ω');
  if (shotDir) {
    await js(`${field('error')}.scrollIntoView({ block: 'nearest' })`);
    await cdp.shot(sessionId, shotDir, `${device}-impedance-fr4-gap.png`);
  }
  for (const theme of ['light', 'dark']) {
    if (await js("import('./src/theme.js').then(m => m.currentTheme())") !== theme) await press('#theme-btn');
    await press('[data-ohm="50"]');
    await set('stackup', '3313');
    assert.match(await text('stack'), /0.1 mm · εr 4.05/);
    assert.ok(await js(`!${field('gap')}.checkVisibility()`));
    assert.equal(await text('recommended'), '0.1777 mm');
    await shot('single-' + theme);
    await press('[data-ohm="90"]');
    await set('stackup', '7628');
    assert.ok(await js(`${field('error')}.hidden`));
    assert.match(await text('stack'), /0.21 mm · εr 4.6/);
    const r = await run('trace_impedance', { mode: 'differential', stackup: '7628' });
    assert.equal(await value('gap'), '0.2');
    assert.equal(await value('target'), '90');
    assert.equal(await text('value'), r.z_diff_ohm.toFixed(1) + ' Ω');
    assert.equal(await text('odd'), r.z_odd_ohm.toFixed(1) + ' Ω');
    assert.equal(await text('even'), r.z_even_ohm.toFixed(1) + ' Ω');
    assert.equal(await text('recommended'), '0.3165 mm');
    await shot('usb-' + theme);
  }
  if (original !== 'dark') await press('#theme-btn');
  await press('[data-ohm="100"]');
  await set('width', 0.31);
  assert.match(await text('source'), /Manual width/);
  assert.equal(await value('target'), '100');
  assert.equal(await text('deviation'), '-9.1%');
  await set('stackup', 'custom');
  assert.equal(await value('height'), '0.21');
  await set('height', 0.15);
  await set('er', 4.2);
  await set('copper', 0.5);
  await set('target', 93);
  await set('gap', 0);
  assert.ok(await js(`${field('results')}.hidden`));
  assert.match(await text('error'), /Edge gap/);
  await press('[data-mode-z="single"]');
  assert.equal(await value('target'), '50');
  assert.ok(await js(`${field('error')}.hidden`));
  await press('[data-mode-z="differential"]');
  assert.equal(await value('target'), '93');
  await set('gap', 0.15);
  const custom = await run('trace_impedance', {
    width_mm: 0.31, height_mm: 0.15, er: 4.2, spacing_mm: 0.15, target_ohm: 93, mode: 'differential', copper_oz: 0.5,
  });
  assert.equal(await text('value'), custom.impedance_ohm.toFixed(1) + ' Ω');
  assert.equal(await text('delay'), custom.delay_ps_mm.toFixed(2) + ' ps/mm');
  assert.deepEqual(await snapshot(), initial);
  await press('#impedance-restore');
  assert.equal(Number(await value('width')), copper.width_mm);
  assert.equal(await value('target'), '93');
  await run('set_view', { issues: false });
  const picked = await tapFittedTrace(cdp, sessionId, mobile);
  const tapped = await run('trace_impedance');
  assert.equal(tapped.source, 'trace');
  assert.equal(tapped.layer, picked.layer);
  assert.equal(tapped.width_mm, picked.tracks[0].width_mm);
  assert.equal(Number(await value('width')), tapped.width_mm);
  assert.ok((await text('source')).includes('Trace ' + picked.net));
  await press('#impedance-card > summary');
  await run('discard_proposal');
  assert.equal(await js(`${field('card')}.open`), false);
  assert.equal(await value('width'), '0.31');
  assert.match(await text('source'), /Manual width/);
  await run('set_view', { issues: true });
  console.log(`  ${device} impedance: USB net, tapped trace, manual stackup, 50/90/100 Ω, both themes passed`);
}

/** Pairs, buses and the user's own nets, lit together in 2D, Fab and 3D. */
async function checkLengthMatch(cdp, sessionId, shotDir, mobile, { profileDir } = {}) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const device = mobile ? 'mobile' : 'desktop';
  const field = id => `document.getElementById('length-${id}')`;
  const text = id => js(`${field(id)}.textContent`);
  const press = async el => {
    await js(`${el}.scrollIntoView({ block: 'nearest' })`);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, el);
  };
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const group = name => `[...document.querySelectorAll('.length-group')].find(g => g.querySelector('.mono').textContent === '${name}')`;
  const head = name => `${group(name)}.querySelector('button')`;
  const lit = () => js("[...document.querySelectorAll('.length-group.selected')].map(g => g.querySelector('.mono').textContent)");
  // Pixels close to a colour, on whichever PCB canvas is showing.
  const pixels = (hex, id = 'board-canvas') => js(`(() => {
    const el = document.getElementById('${id}');
    const ctx = new OffscreenCanvas(el.width, el.height).getContext('2d');
    ctx.drawImage(el, 0, 0);
    const d = ctx.getImageData(0, 0, el.width, el.height).data;
    const want = [1, 3, 5].map(i => parseInt('${hex}'.slice(i, i + 2), 16));
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (want.every((v, k) => Math.abs(d[i + k] - v) < 12)) n++;
    return n;
  })()`);
  const [LONGEST, SHORTEST, OTHER] = ['#ff8ae0', '#53faff', '#fff08a'];
  const shot = async name => {
    const overflow = await js(`[...document.querySelectorAll('html, #tab-route, #length-card, #length-card *')]
      .filter(el => el.checkVisibility() && el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className || el.tagName)`);
    assert.deepEqual(overflow, [], name);
    if (!shotDir) return;
    await cdp.waitFor(sessionId, "document.getElementById('toast').hidden");
    await sleep(180);
    await cdp.shot(sessionId, shotDir, `${device}-length-${name}.png`);
  };
  const history = () => js('([boardlab.state().cursor, boardlab.state().history.length, boardlab.state().proposal?.sha256])');

  await run('load_project');
  await run('compile_to_pcb');
  await press(q('[data-tab="route"]'));
  if (!await js(`${field('card')}.open`)) await press(q('#length-card > summary'));
  assert.match(await text('status'), /incomplete/);
  await sleep(120); // Opening the card scrolls it into view.
  // Unrouted nets have only pads. They show with the pads and airwires hidden.
  await run('set_view', { front: false, pads: false, ratsnest: false });
  await press(head('USB_DP / USB_DM'));
  assert.equal(await js('boardlab.state().view.front'), true, 'Show the layer of unrouted pads');
  await sleep(80);
  assert.ok(await pixels(OTHER) > 50, 'Unrouted pads light up');
  await press(field('clear'));
  await sleep(80);
  assert.equal(await pixels(OTHER), 0);
  // One of the two routed: the other must still show.
  await run('add_track', { net: 'USB_DP', layer: 'F.Cu', points: [[7.065, -11.75], [6.0, -11.75], [6.0, -12.75], [7.065, -12.75], [15.5, -12.75], [15.75, -13], [17.55, -13]] });
  await press(head('USB_DP / USB_DM'));
  await sleep(80);
  await shot('partly');
  const partly = await pixels(OTHER);
  await run('set_view', { pads: true });
  await sleep(80);
  assert.ok(partly > 50 && partly === await pixels(OTHER), 'The same pads of both nets with pads hidden and shown');
  await press(field('clear'));
  await run('discard_proposal');
  await run('set_view', { pads: true, ratsnest: true });
  assert.match(await js(`${group('USB_DP / USB_DM')}.textContent`), /Needs two routed nets/);
  await run('route_board', { engine: 'wasm' });
  const before = await history();
  assert.match(await text('source'), /^Preview · /);
  const result = await run('length_match');
  assert.equal(result.target, 'proposal');
  assert.deepEqual(await js("[...document.querySelectorAll('.length-group .length-head > .mono')].map(el => el.textContent)"), result.groups.map(g => g.name));
  const uart = result.groups.find(g => g.name === 'UART');
  assert.ok((await js(`${group('UART')}.textContent`)).includes(`Δ ${uart.delta_mm.toFixed(2)} mm · about ${uart.skew_ps.toFixed(1)} ps skew`));
  assert.equal(await js(`${group('UART')}.querySelectorAll('.length-net').length`), 2);

  // 2D, both themes. The camera keeps the whole group in view.
  assert.equal(await pixels(LONGEST), 0);
  await press(head('UART'));
  assert.deepEqual(await lit(), ['UART']);
  assert.match(await js("document.getElementById('selection-label').textContent"), /^UART · Δ [\d.]+ mm · Warn$/);
  assert.ok(await pixels(LONGEST) > 50 && await pixels(SHORTEST) > 50, 'Two colours in 2D');
  await shot('2d-light');
  await press(q('#theme-btn'));
  await shot('2d-dark');
  await press(q('#theme-btn'));

  // Fab, then 3D, without choosing again.
  await press(q('#fab-btn'));
  assert.ok(await pixels(LONGEST) + await pixels(SHORTEST) > 50, 'Lit in Fab');
  await shot('fab');
  await press(q('#pcb-3d-btn'));
  await cdp.waitFor(sessionId, "!document.getElementById('board-3d-canvas').hidden && document.getElementById('board-3d-canvas').width > 10");
  await sleep(80);
  assert.deepEqual(await lit(), ['UART']);
  assert.ok(await pixels(LONGEST, 'board-3d-canvas') + await pixels(SHORTEST, 'board-3d-canvas') > 50, 'Lit in 3D');
  await shot('3d');
  await cdp.press(sessionId, 'Escape', 'Escape', 27);
  assert.deepEqual(await lit(), []);
  assert.equal(await js("document.getElementById('board-3d-canvas').hidden"), false, 'Esc clears the group before leaving 3D');
  await sleep(80);
  assert.equal(await pixels(LONGEST, 'board-3d-canvas'), 0);
  await press(q('#pcb-3d-btn'));
  await press(q('#fab-btn'));

  // One highlight at a time, and a measurement survives choosing a group.
  await press(head('UART'));
  await press(q('#all-nets [data-net="USB_DP"]'));
  assert.deepEqual(await lit(), []);
  assert.equal(await js('boardlab.state().view.highlight_net'), 'USB_DP');
  await press(head('USB_DP / USB_DM'));
  assert.equal(await js('boardlab.state().view.highlight_net'), '');
  await press(q('#measure-btn'));
  const at = await js("(() => { const r = document.getElementById('board-canvas').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()");
  if (mobile) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at[0], y: at[1] }] }, sessionId);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
  } else {
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 }, sessionId);
  }
  const measuring = () => js("!document.getElementById('clear-mark-btn').disabled");
  assert.ok(await measuring());
  assert.deepEqual(await lit(), ['USB_DP / USB_DM'], 'Measuring keeps the group');
  await press(head('UART'));
  assert.ok(await measuring(), 'A group keeps the measurement');
  await cdp.press(sessionId, 'Escape', 'Escape', 27);
  assert.equal(await measuring(), false);
  assert.deepEqual(await lit(), ['UART']);
  await press(q('#measure-btn'));
  await press(field('clear'));
  assert.deepEqual(await lit(), []);

  // Tolerance and vias.
  await press(q('[data-tolerance="5"]'));
  assert.equal(await js(`${group('UART')}.classList.contains('pass')`), uart.delta_mm <= 5);
  const set = (id, value) => js(`(() => { const el = ${field(id)}; el.value = '${value}'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await set('tolerance', 0);
  assert.equal(await js(`${field('error')}.hidden`), false);
  assert.ok(await js(`${field('csv')}.disabled && ${field('status')}.hidden`));
  await set('tolerance', 0.1);
  assert.ok(await js(`${group('UART')}.classList.contains('warn') && ${field('error')}.hidden`));
  await set('tolerance', 2);

  // Replace the tolerance by keyboard: the empty field in between must not end the highlight.
  await press(head('UART'));
  await js(`${field('tolerance')}.focus(); ${field('tolerance')}.select()`);
  await cdp.press(sessionId, 'Backspace', 'Backspace', 8);
  assert.ok(await js(`${field('groups')}.hidden && !${field('error')}.hidden`));
  assert.equal(await js("document.getElementById('selection-label').textContent"), `UART · Δ ${uart.delta_mm.toFixed(2)} mm`);
  await cdp.send('Input.insertText', { text: '0.5' }, sessionId);
  assert.deepEqual(await lit(), ['UART']);
  assert.equal(await js("document.activeElement.id"), 'length-tolerance');
  await set('tolerance', 2);
  await press(field('clear'));

  // The user's own nets.
  await press(q('#length-custom > summary'));
  await set('search', 'c');
  const pick = net => press(`document.querySelector('#length-picks input[value="${net}"]')`);
  await pick('CC1');
  assert.match(await text('picked'), /1 selected · choose one more/);
  await pick('CC2');
  await press(head('My nets'));
  assert.deepEqual(await lit(), ['My nets']);
  const own = await run('length_match', { nets: ['CC1', 'CC2'] });
  assert.ok((await js(`${group('My nets')}.textContent`)).includes(`Δ ${own.groups[0].delta_mm.toFixed(2)} mm`));
  await shot('custom');

  if (profileDir) {
    const downloadPath = path.join(profileDir, 'length-' + device);
    fs.mkdirSync(downloadPath, { recursive: true });
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
    await press(field('csv'));
    const file = path.join(downloadPath, 'zigbee-dongle-length-match.csv');
    for (let i = 0; i < 50 && !fs.statSync(file, { throwIfNoEntry: false })?.size; i++) await sleep(100);
    const rows = fs.readFileSync(file, 'utf8').trim().split('\r\n');
    assert.equal(rows.length, 1 + result.groups.reduce((sum, g) => sum + g.nets.length, 0) + 2);
    assert.match(rows.at(-1), /^My nets,custom,CC2,/);
  }
  assert.deepEqual(await history(), before, 'Nothing here changes the design');

  if (!mobile) {
    // Undo to a PCB without CC1, and back. The ticks are the same, so the camera must stay.
    await run('load_project', { usb_connector: 'USB-A' });
    await run('compile_to_pcb');
    await run('set_requirement', { key: 'usb_connector', value: 'USB-C' });
    await run('compile_to_pcb');
    await set('search', '');
    const at = async () => {
      const box = await js("(() => { const r = document.getElementById('board-canvas').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()");
      const seen = [];
      for (const dx of [0, 80]) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box[0] + dx, y: box[1] }, sessionId);
        await sleep(60);
        seen.push(await js("document.getElementById('coords-pill').textContent"));
      }
      return seen;
    };
    for (const net of ['SWDIO', 'SWCLK']) await pick(net);
    await press(head('My nets'));
    const near = await at();
    await pick('CC1');
    const wide = await at();
    assert.notDeepEqual(wide, near, 'Ticking a net far away brings it into view');
    for (const [step, count] of [['undo', 2], ['redo', 3]]) {
      while (await js(`${group('My nets')}?.querySelectorAll('.length-net').length`) !== count) await run(step);
      assert.deepEqual([await lit(), await at()], [['My nets'], wide], `${step} keeps the group and the camera`);
    }
  }

  // Buses on an imported board, with the group kept through Apply.
  await run('load_board', { demo: 'sonde_xilinx' });
  assert.deepEqual(await lit(), []);
  await run('route_board', { engine: 'wasm' });
  await press(head('D'));
  await run('apply_proposal', { base_revision: 1 });
  assert.deepEqual(await lit(), ['D']);
  assert.equal(await js(`${group('D')}.querySelectorAll('.length-net').length`), 5);
  await shot('xilinx');
  await press(q('#pcb-3d-btn'));
  await sleep(120);
  await shot('xilinx-3d');
  // The same board again is another project: nothing is lit, neither in the card nor in 3D.
  await run('load_board', { demo: 'sonde_xilinx' });
  assert.deepEqual(await lit(), []);
  await sleep(80);
  assert.equal(await js("document.getElementById('board-3d-canvas').hidden"), false);
  assert.equal(await pixels(LONGEST, 'board-3d-canvas') + await pixels(SHORTEST, 'board-3d-canvas'), 0, 'No old marks in 3D');
  await run('route_board', { engine: 'wasm', apply: true });
  if (!await js("document.getElementById('board-3d-canvas').hidden")) await press(q('#pcb-3d-btn'));
  await press(q('#length-card > summary'));
  if (mobile) {
    // Low landscape: the card and the board side by side.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile }, sessionId);
    await press(q('#length-card > summary'));
    await sleep(120); // Opening the card scrolls it into view.
    await press(head('JTAG'));
    assert.deepEqual(await lit(), ['JTAG']);
    await shot('landscape');
    await press(field('clear'));
    await press(q('#length-card > summary'));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile }, sessionId);
  }
  console.log(`  ${device} length match: pair, buses, own nets, 2D/Fab/3D, tolerance, measure, CSV passed`);
}

/** Compare the live Route card with actual Zigbee copper in a proposal. */
async function checkTraceCurrent(cdp, sessionId, shotDir, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const device = mobile ? 'mobile' : 'desktop';
  const field = id => `document.getElementById('trace-${id}')`;
  const value = id => js(`${field(id)}.value`);
  const text = id => js(`${field(id)}.innerText`);
  const press = async selector => {
    const el = `document.querySelector('${selector}')`;
    await js(`${el}.scrollIntoView({ block: 'nearest' })`);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, el);
  };
  const set = (id, value) => js(`(() => {
    const input = ${field(id)};
    input.value = '${value}';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const shot = async name => {
    await js(`${field('current-card')}.scrollIntoView({ block: 'start' })`);
    const overflow = await js(`[...document.querySelectorAll('html, #tab-route, #trace-current-card, #trace-current-card *')]
      .filter(el => el.checkVisibility() && el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => el.id || el.tagName)`);
    assert.deepEqual(overflow, [], name);
    await cdp.shot(sessionId, shotDir, `${device}-trace-${name}.png`);
  };

  await run('load_project');
  await run('compile_to_pcb');
  await press('[data-tab="route"]');
  await press('#all-nets [data-net="3V3"]');
  assert.match(await js(`${field('source')}.textContent`), /3V3 has no routed traces/);
  assert.ok(await js(`${field('results')}.hidden`));
  await run('route_board', { engine: 'wasm' });
  const history = () => js('([boardlab.state().cursor, boardlab.state().history.length, boardlab.state().proposal?.sha256])');
  const before = await history();
  await press('#all-nets [data-net="3V3"]');
  assert.ok(await js(`${field('current-card')}.open`));
  assert.match(await text('source'), /Preview · From net 3V3 · min/);
  const visible = id => js(`(() => {
    const panel = document.getElementById('tab-route').getBoundingClientRect();
    const r = ${field(id)}.getBoundingClientRect();
    return r.height > 0 && r.top >= panel.top - 1 && r.bottom <= panel.bottom + 1;
  })()`);
  assert.ok(await visible('status'), 'Show the capacity rating after a net tap');
  const power = await run('calculate_trace_current', { net: '3V3', current_a: 1 });
  const { tracks } = await run('get_copper', { nets: ['3V3'] });
  const length = lines => lines.reduce((mm, { from, to }) => mm + Math.hypot(to[0] - from[0], to[1] - from[1]), 0);
  assert.equal(power.target, 'proposal');
  assert.ok(Math.abs(power.length_mm - length(tracks)) < 1e-8);
  assert.equal(Number(await value('width')), Math.min(...tracks.map(t => t.width_mm)));
  assert.equal(Number(await value('length')), Number(power.length_mm.toFixed(4)));
  assert.equal(await value('layer'), 'outer');
  assert.equal(await text('status'), power.status);
  assert.equal(await text('resistance'), `${Number(power.resistance_mohm.toPrecision(4))} mΩ`);
  assert.equal(await text('loss'), `${Number(power.power_loss_mw.toPrecision(4))} mW`);
  await js(`${field('current')}.focus(); ${field('current')}.select()`);
  await cdp.send('Input.insertText', { text: '8' }, sessionId);
  assert.equal(await text('status'), 'WARN');
  assert.equal(await text('limit'), 'Max current exceeded');
  assert.match(await text('loss'), / W$/);
  await shot('net');
  await set('current', 0.5);
  assert.equal(await text('status'), 'PASS');
  await set('width', 0.254);
  await set('length', 50.8);
  await set('layer', 'inner');
  assert.equal(await text('status'), 'WARN');
  await set('copper', 2);
  assert.equal(await text('status'), 'PASS');
  assert.equal(await text('max'), '0.7318 A');
  assert.equal(await text('min'), '0.1502 mm');
  await set('rise', 17.5);
  await press('#trace-options-label');
  await set('ambient', 30);
  await set('voltage', 3.3);
  assert.match(await text('note'), /47.5 °C/);
  assert.match(await text('drop'), /mV \([\d.]+%\)/);
  await run('set_view', { issues: false });
  assert.equal(await text('source'), 'Manual dimensions');
  assert.equal(await value('width'), '0.254');
  await shot('manual');
  await set('width', 0);
  assert.ok(await js(`${field('status')}.hidden && ${field('results')}.hidden`));
  assert.match(await text('error'), /Width/);
  await press('#trace-options-label');
  await press('#trace-restore');
  assert.equal(Number(await value('width')), power.width_mm);
  assert.equal(await value('layer'), 'outer');
  assert.equal(await value('current'), '0.5');
  assert.equal(await value('rise'), '17.5');

  const picked = await tapFittedTrace(cdp, sessionId, mobile);
  assert.ok(await visible('results'), 'Reveal the results after a trace tap');
  assert.ok((await text('source')).includes(`From trace ${picked.net} (${picked.layer})`));
  assert.equal(Number(await value('length')), Number(length(picked.tracks).toFixed(4)));
  assert.equal(Number(await value('width')), Math.min(...picked.tracks.map(t => t.width_mm)));
  assert.equal(await value('layer'), 'outer');
  await shot('picked');
  // The highlight can change while the original trace is still "this".
  await press('#trace-current-card > summary');
  const other = await js(`boardlab.state().proposal.inspect.nets.find(n => n.name !== ${JSON.stringify(picked.net)} && n.length_mm > 0)`);
  await run('set_view', { highlight_net: other.name });
  assert.equal(await js(`${field('current-card')}.open`), false, 'Respect a manually closed card');
  assert.ok((await js(`${field('source')}.textContent`)).includes(`From net ${other.name}`));
  assert.equal(Number(await value('length')), Number(other.length_mm.toFixed(4)));
  await run('set_view', { highlight_net: '' });
  assert.deepEqual(await history(), before);
  await run('discard_proposal');
  assert.ok(await js(`${field('results')}.hidden`));
  assert.equal(await value('width'), '');
  await run('set_view', { issues: true });
  console.log(`  ${device} trace current: routed net, ${mobile ? 'touch' : 'mouse'} pick, manual fields, PASS/WARN, discard passed`);
}

/** Mark copper with real input, reroute only that, and follow the proposal through its history. */
async function checkReroute(cdp, sessionId, shotDir, mobile, callTool) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const device = mobile ? 'mobile' : 'desktop';
  const press = id => (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, `document.getElementById('${id}')`);
  const idle = () => cdp.waitFor(sessionId, '!boardlab.state().busy');
  const selection = () => js('boardlab.state().selection');
  const frame = () => js('new Promise(resolve => requestAnimationFrame(() => resolve()))');
  await run('load_board', { demo: 'pic_programmer' });
  await run('route_board', { apply: true });
  await js("document.querySelector('[data-tab=\"designer\"]').click()");
  await press('fit-btn');
  const { inspect, rect } = await js(`(() => {
    const r = document.getElementById('board-canvas').getBoundingClientRect();
    return { inspect: boardlab.state().history[1].board.inspect, rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
  })()`);
  const b = inspect.bounds_mm;
  const scale = Math.min(rect.width * 0.84 / b.width, rect.height * 0.84 / b.height);
  const at = ([x, y]) => ({
    x: rect.left + rect.width / 2 + (x - (b.min_x + b.max_x) / 2) * scale,
    y: rect.top + rect.height / 2 - (y - (b.min_y + b.max_y) / 2) * scale,
  });
  // Aim at the track with most room around it, as a person would.
  const gap = (p, tr) => Math.min(...tr.pts.slice(1).map((q, i) => {
    const o = tr.pts[i];
    const [dx, dy] = [q[0] - o[0], q[1] - o[1]];
    const t = Math.max(0, Math.min(1, ((p[0] - o[0]) * dx + (p[1] - o[1]) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(p[0] - o[0] - t * dx, p[1] - o[1] - t * dy);
  }));
  const { point, net } = inspect.traces.flatMap(tr => tr.pts.slice(1).map((q, i) => {
    const point = [(q[0] + tr.pts[i][0]) / 2, (q[1] + tr.pts[i][1]) / 2];
    const room = Math.min(
      ...inspect.traces.filter(o => o !== tr).map(o => gap(point, o)),
      ...[...inspect.pads, ...inspect.vias].map(p => Math.hypot(p.x_mm - point[0], p.y_mm - point[1]))
    );
    return { point, room, net: inspect.nets.find(n => n.id === tr.net_id).name };
  })).filter(c => c.net !== 'GND').sort((a, c) => c.room - a.room)[0];
  const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints }, sessionId);
  const mouse = (type, p, extra) => cdp.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', ...extra }, sessionId);
  const tapAt = async (p, modifiers = 0) => {
    if (mobile) {
      await touch('touchStart', p);
      await touch('touchEnd');
    } else {
      await mouse('mousePressed', p, { buttons: 1, clickCount: 1, modifiers });
      await mouse('mouseReleased', p, { clickCount: 1, modifiers });
    }
  };
  const drag = async (from, to, modifiers = 0) => {
    const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    if (mobile) {
      await touch('touchStart', from);
      for (const p of [mid, to]) {
        await touch('touchMove', p);
        await frame();
      }
      await touch('touchEnd');
    } else {
      await mouse('mousePressed', from, { buttons: 1, clickCount: 1, modifiers });
      for (const p of [mid, to]) await mouse('mouseMoved', p, { buttons: 1, modifiers });
      await mouse('mouseReleased', to, { clickCount: 1, modifiers });
    }
  };

  // Mark is reachable without scrolling the toolbar. Reroute and Clear wait for a marking.
  const button = await cdp.centre(sessionId, "document.getElementById('mark-btn')");
  assert.ok(button.x > 0 && button.x < (mobile ? 390 : 1440));
  assert.equal(await js("document.getElementById('reroute-btn').disabled && document.getElementById('clear-mark-btn').disabled"), true);
  await press('mark-btn');
  await tapAt(at(point));
  const one = await selection();
  assert.equal(one.kind, 'copper');
  assert.deepEqual([one.nets, one.vias], [[net], []]);
  await tapAt(at(point));
  assert.equal(await selection(), null, 'A second tap takes the track away');

  if (mobile) {
    // A second finger turns the area into a zoom and marks nothing.
    const [a, c] = [at([b.min_x + 5, b.min_y + 5]), at([b.max_x - 5, b.max_y - 5])];
    await touch('touchStart', { id: 1, ...a });
    await touch('touchMove', { id: 1, x: a.x + 30, y: a.y });
    await touch('touchStart', { id: 1, x: a.x + 30, y: a.y }, { id: 2, ...c });
    await touch('touchMove', { id: 1, ...a }, { id: 2, ...c });
    await touch('touchEnd');
    assert.equal(await selection(), null);
    await press('fit-btn');
  }

  await drag(at([point[0] - 4, point[1] - 4]), at([point[0] + 4, point[1] + 4]));
  const area = await selection();
  assert.ok(area.nets.includes(net));
  await cdp.shot(sessionId, shotDir, `${device}-reroute-1-marked.png`);
  assert.equal(await js('document.documentElement.scrollWidth > innerWidth'), false);
  await press('clear-mark-btn');
  assert.equal(await selection(), null);

  // The Reroute button makes a proposal that touches only the marked net.
  await tapAt(at(point));
  const marked = await selection();
  assert.deepEqual(marked, one, 'Marking an area must not move the view');
  await press('reroute-btn');
  await cdp.waitFor(sessionId, 'boardlab.state().proposal && !boardlab.state().busy');
  const changed = await js('boardlab.state().proposal.diff.changed_nets.map(n => n.name)');
  assert.deepEqual(changed, [net]);
  assert.equal(await js('boardlab.state().proposal.drc.error_count'), 0);
  assert.notDeepEqual((await selection()).tracks, marked.tracks);
  assert.equal(await js("document.getElementById('proposal-banner').hidden"), false);
  assert.equal(await js("document.getElementById('mark-btn').getAttribute('aria-pressed')"), 'false');
  await cdp.shot(sessionId, shotDir, `${device}-reroute-2-proposal.png`);
  await press('banner-discard-btn');
  await cdp.waitFor(sessionId, '!boardlab.state().proposal');
  assert.deepEqual(await selection(), marked, 'Discard gives the marking back');

  // Without Mark, a plain tap makes one track "this" for the chat. Shift works on desktop.
  await press('clear-mark-btn');
  if (!mobile) {
    await drag(at([point[0] - 4, point[1] - 4]), at([point[0] + 4, point[1] + 4]), 8);
    assert.equal((await selection()).kind, 'copper');
    await cdp.press(sessionId, 'Escape', 'Escape', 27);
    assert.equal(await selection(), null);
  }
  await press('fit-btn');
  await tapAt(at(point));
  assert.equal((await selection()).kind, 'trace');
  if (callTool) {
    const seen = await callTool('get_selection');
    assert.deepEqual([seen.selection.net, seen.selection.track_count], [net, marked.tracks.length]);
    const impedance = await callTool('trace_impedance', { stackup: '3313' });
    assert.deepEqual([impedance.source, impedance.width_mm, impedance.net], ['trace', marked.tracks[0].width_mm, net]);
    const made = await callTool('reroute_selection');
    assert.deepEqual(made.diff.changed_nets.map(n => n.name), [net]);
    await callTool('discard_proposal');
  }
  await js("document.getElementById('chat-input').value = 'Reroute this'; document.getElementById('chat-form').requestSubmit()");
  await cdp.waitFor(sessionId, 'boardlab.state().proposal && !boardlab.state().busy');
  const { sha256 } = await js('({ sha256: boardlab.state().proposal.sha256 })');
  await press('banner-apply-btn');
  await cdp.waitFor(sessionId, '!boardlab.state().proposal && boardlab.state().cursor === 2');
  await idle();
  const hash = async () => js(`(async () => {
    const s = boardlab.state();
    const sum = await crypto.subtle.digest('SHA-256', s.history[s.cursor].board.boardBytes);
    return [...new Uint8Array(sum)].map(x => x.toString(16).padStart(2, '0')).join('');
  })()`);
  assert.equal(await hash(), sha256);
  assert.equal(await js('boardlab.state().history[2].label'), `Rerouted ${net}`);
  await press('undo-btn');
  await cdp.waitFor(sessionId, 'boardlab.state().cursor === 1');
  assert.notEqual(await hash(), sha256);
  await press('redo-btn');
  await cdp.waitFor(sessionId, 'boardlab.state().cursor === 2');
  assert.equal(await hash(), sha256);
  await cdp.shot(sessionId, shotDir, `${device}-reroute-3-applied.png`);
  console.log(`  ${device} reroute: ${mobile ? 'touch, pinch' : 'mouse, Shift, Esc'}, area, button, chat, ${callTool ? 'MCP, ' : ''}discard, apply, undo and redo on ${net} passed`);
}

/** An agent routes a connection by hand: track, via, other layer, move, remove, then apply and undo. */
async function checkManualRouting(cdp, sessionId, shotDir, mobile, callTool) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const device = mobile ? 'mobile' : 'desktop';
  const tool = callTool ?? (async (name, args = {}) => {
    const reply = await js(`boardlab.run(${JSON.stringify(name)}, ${JSON.stringify(args)})`);
    if (!reply.ok) throw new Error(reply.error);
    return reply.result;
  });
  const net = 'Net-(R15-Pad1)';
  await tool('load_board', { demo: 'pic_programmer' });
  const { pads, nets: [rules], layers } = await tool('get_copper', { nets: [net] });
  assert.deepEqual([pads.length, rules.open_connections, layers], [2, 1, ['F.Cu', 'B.Cu']]);
  const [from, to] = pads.map(p => p.at);
  const mid = [122.87, -84.77];
  await assert.rejects(tool('add_track', { net, layer: 'F.Cu', points: [from, [mid[0], -from[1]]] }), /outside the board.*Y points up/);
  await assert.rejects(tool('add_track', { net, layer: 'F.Cu', points: [from, [from[0], from[1] + 4]] }), /would short Net-\(R15-Pad1\) to pad/);
  await tool('add_track', { net, layer: 'F.Cu', points: [from, mid] });
  await tool('add_via', { net, at: mid });
  const done = await tool('add_track', { net, layer: 'B.Cu', points: [mid, to] });
  assert.equal(done.edited.open_connections[net], 0);
  const rating = await tool('calculate_trace_current', { net, current_a: 0.1 });
  assert.deepEqual([rating.target, rating.layer, rating.status], ['proposal', 'outer', 'PASS']);
  assert.deepEqual(done.diff.changed_nets.map(n => n.name), [net]);
  const moved = await tool('move_copper', { vias: [{ net, at: mid }], by: [1, 0] });
  assert.equal(moved.edited.open_connections[net], 0);
  assert.equal(await js("document.getElementById('proposal-title').textContent"), 'Proposal (manual edits)');
  if (callTool) assert.match(await js("document.getElementById('chat-log').lastElementChild.textContent"), /Moved copper on Net-\(R15-Pad1\) by \(1, 0\) mm/);
  assert.equal(await js("document.getElementById('proposal-banner').hidden"), false);
  assert.equal(await js('boardlab.state().selection.vias.length'), 1);
  assert.equal(await js('document.documentElement.scrollWidth > innerWidth'), false);
  await cdp.shot(sessionId, shotDir, `${device}-manual-routing.png`);
  await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, "document.getElementById('banner-apply-btn')");
  await cdp.waitFor(sessionId, '!boardlab.state().proposal && boardlab.state().cursor === 1');
  assert.equal(await js('boardlab.state().history[1].label'), `Edited copper on ${net}`);
  const cut = await tool('remove_copper', { tracks: [{ net, layer: 'B.Cu', from: [mid[0] + 1, mid[1]], to }] });
  assert.equal(cut.edited.open_connections[net], 1);
  await tool('discard_proposal', { sha256: cut.sha256 });
  await tool('undo');
  assert.equal((await tool('get_copper', { nets: [net] })).tracks.length, 0);
  await tool('redo');
  assert.equal((await tool('get_copper', { nets: [net] })).tracks.length, 2);
  console.log(`  ${device} manual routing${callTool ? ' over live MCP' : ''}: track, via, layer change, move, apply, remove, undo and redo on ${net} passed`);
}

/** A newer schematic must block routing and fabrication but leave the last PCB available. */
async function checkStalePcb(cdp, sessionId, shotDir, mobile, profileDir) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const tab = name => js(`document.querySelector('[data-tab="${name}"]').click()`);
  const click = id => js(`document.getElementById('${id}').click()`);
  const wait = expr => cdp.waitFor(sessionId, expr);
  const controls = async (stale, canCompile = true) => {
    const ui = await js(`(() => {
      const el = id => document.getElementById(id);
      return {
        banner: !el('stale-banner').hidden,
        routeBlocked: el('run-route-btn').disabled,
        fabBlocked: el('gen-fab-btn').disabled, cplBlocked: el('dl-cpl-btn').disabled,
        downloadBlocked: el('dl-board-btn').disabled,
        showRecompile: !el('export-recompile-btn').hidden,
        compileEnabled: ['banner-recompile-btn', 'compile-pcb-btn', 'export-recompile-btn'].map(id => !el(id).disabled),
        showFiles: !el('fab-results').hidden,
        overflow: ['tab-route', 'tab-export'].some(id => el(id).scrollWidth > el(id).clientWidth)
          || document.documentElement.scrollWidth > innerWidth,
      };
    })()`);
    assert.deepEqual(ui, {
      banner: stale, routeBlocked: stale, fabBlocked: stale, cplBlocked: stale, downloadBlocked: false,
      compileEnabled: [canCompile, canCompile, canCompile],
      showRecompile: stale, showFiles: false, overflow: false,
    });
  };

  await run('load_project', { usb_connector: 'USB-C' });
  assert.equal(await js("document.getElementById('export-recompile-btn').hidden"), true);
  await tab('route');
  await click('eng-wasm');
  const compiled = await run('compile_to_pcb');
  assert.equal(compiled.board.stats.total_components, 12);
  const original = await run('export_files', { kind: 'board' });
  await run('export_files', { kind: 'manifest' });
  assert.equal(await js("document.getElementById('fab-results').hidden"), false);
  await tab('parts');
  await click('swap-usba-btn');
  await wait("!document.getElementById('stale-banner').hidden");
  const edited = await run('get_board_state');
  assert.equal(edited.pcb_stale, true);
  assert.deepEqual(edited.board, compiled.board);
  assert.equal((await run('run_drc')).pcb_stale, true);
  const preview = await run('preview_board', { view_mode: 'pcb', width: 480, height: 320 });
  assert.equal(preview.open_connections, compiled.board.stats.open_connections);
  assert.ok(preview.png.length > 4000);

  await tab('route');
  await controls(true);
  await checkOpenRows(cdp, sessionId, 'USB-C PCB after USB-A swap');
  assert.match(await js("document.getElementById('open-nets-status').innerText"), /recompile.*rout/i);
  if (shotDir) await wait("document.getElementById('toast').hidden");
  await cdp.shot(sessionId, shotDir, `${device}-stale-route.png`);
  await click('run-route-btn');
  await tab('export');
  await controls(true);
  assert.match(await js("document.getElementById('export-notice').innerText"), /recompile.*Gerber/i);
  assert.doesNotMatch(await js("document.getElementById('export-notice').innerText"), /open connection/i);
  assert.match(await js("document.getElementById('dl-board-btn').innerText"), /previous PCB/i);
  await cdp.shot(sessionId, shotDir, `${device}-stale-export.png`);
  await click('gen-fab-btn');
  for (const [name, args] of [['route_board', {}], ['export_files', { kind: 'manifest' }], ['export_files', { kind: 'fab' }]]) {
    const rejected = await js(`boardlab.run('${name}', ${JSON.stringify(args)})`);
    assert.equal(rejected.ok, false, name);
    assert.match(rejected.error, /recompile/i);
  }

  // Verify the actual download, including which revision the button chose.
  const downloadPath = path.join(profileDir, device);
  const file = path.join(downloadPath, original.filename);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  try {
    await click('dl-board-btn');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(file) && Date.now() < deadline) await sleep(50);
    assert.deepEqual(fs.readFileSync(file), Buffer.from(original.text));
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  }
  assert.deepEqual(await run('get_board_state'), edited);
  assert.equal(await js('boardlab.state().fabCache'), null);
  await click('undo-btn');
  await wait("document.getElementById('stale-banner').hidden");
  await controls(false);
  const restored = await run('get_board_state');
  assert.equal(restored.revision, compiled.revision);
  assert.equal(restored.pcb_stale, false);
  assert.equal(restored.redo_depth, 1);
  for (const pin of ['R98.1', 'R1.3']) {
    assert.equal(await js(`boardlab.run('set_no_connect', { pin: '${pin}' }).then(r => r.ok)`), false);
    assert.deepEqual(await run('get_board_state'), restored);
  }
  await click('redo-btn');
  await wait("!document.getElementById('stale-banner').hidden");
  await controls(true);
  assert.deepEqual(await run('get_board_state'), edited);

  if (mobile) {
    await tab('route');
    await js("document.getElementById('compile-pcb-btn').scrollIntoView({ block: 'center' })");
    await cdp.tap(sessionId, "document.getElementById('compile-pcb-btn')");
  } else {
    await js("document.getElementById('export-recompile-btn').focus()");
    await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
  }
  await wait("document.getElementById('stale-banner').hidden && !boardlab.state().busy");
  if (!mobile) assert.equal(await js('document.activeElement.id'), 'dl-board-btn');
  await controls(false);
  const updated = await run('get_board_state');
  assert.equal(updated.pcb_stale, false);
  assert.equal(updated.revision, edited.revision + 1);
  assert.equal(updated.board.stats.total_components, 10);
  await tab('route');
  await click('run-route-btn');
  await wait('!!boardlab.state().proposal && !boardlab.state().busy');
  assert.equal(await js('boardlab.state().proposal.diff.open_after'), 0);
  await click('banner-apply-btn');
  await wait('!boardlab.state().proposal');
  await tab('export');
  await click('gen-fab-btn');
  await wait('!!boardlab.state().fabCache && !boardlab.state().busy');
  const files = await js('boardlab.state().fabCache.files.map(f => f.name)');
  assert.ok(files.includes('zigbee-dongle-F_Cu.gtl') && files.includes('zigbee-dongle-PTH.drl'));

  // An ERC error prevents all three recompile actions, even with a fully routed board.
  const disconnected = await run('set_no_connect', { pin: 'U1.1' });
  assert.equal(disconnected.erc.passed, false);
  await controls(true, false);
  assert.match(await js("document.getElementById('export-notice').innerText"), /Checks/);
  await tab('route');
  assert.match(await js("document.getElementById('open-nets-status').innerText"), /Checks/);
  console.log(`  ${device} stale USB-C PCB: blocked route and fab, preview, download, undo/redo, USB-A recompile and export passed`);
}

/** Save an edited schematic from Export, then open the file in a new tab through Import. */
// A deliberately tight board: every measured rule fails JLCPCB at a known place.
const TIGHT_PCB = `(kicad_pcb (version 20240108) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "SIG_A") (net 2 "SIG_B") (net 3 "GND")
  (gr_rect (start 100 100) (end 140 130) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))
  (footprint "Test:R" (layer "F.Cu") (at 110 110) (property "Reference" "R1" (at 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "SIG_A"))
    (pad "2" smd rect (at 5 0) (size 1 1) (layers "F.Cu") (net 2 "SIG_B")))
  (segment (start 110 110) (end 110 120) (width 0.09) (layer "F.Cu") (net 1))
  (segment (start 118 120) (end 124 120) (width 0.2) (layer "B.Cu") (net 1))
  (segment (start 118 120.28) (end 124 120.28) (width 0.2) (layer "B.Cu") (net 2))
  (via (at 130 110) (size 0.5) (drill 0.12) (layers "F.Cu" "B.Cu") (net 3))
  (via (at 132 116) (size 0.38) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
  (segment (start 100.2 105) (end 100.2 108) (width 0.2) (layer "F.Cu") (net 3)))`;

async function checkDfm(cdp, sessionId, shotDir, mobile) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const press = async selector => {
    await js(`${selector}.scrollIntoView({ block: 'center' })`);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, selector);
    await sleep(80);
  };
  const id = name => `document.getElementById('${name}')`;
  const row = rule => `document.querySelector('#dfm-rules [data-dfm="${rule}"]')`;
  const text = expr => js(`${expr}.innerText`);
  const openChecks = async () => {
    await js(`document.querySelector('[data-tab="checks"]').click(); ${id('dfm-card')}.open = true; ${id('dfm-card')}.scrollIntoView({ block: 'start' })`);
    await sleep(60);
  };
  const choose = async profile => {
    await js(`(() => { const s = ${id('dfm-profile')}; s.value = '${profile}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(60);
  };
  const history = () => js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label), Boolean(boardlab.state().proposal)])');
  const noOverflow = async () => assert.deepEqual(await js(`[...document.querySelectorAll('html, #tab-checks, #dfm-card, #dfm-card *')]
    .filter(el => el.checkVisibility() && el.tagName !== 'SELECT' && getComputedStyle(el).display !== 'inline' && el.scrollWidth > el.clientWidth + 1)
    .map(el => el.id || el.className || el.tagName)`), [], `${device} DFM overflow`);
  const grab = canvas => js(`(() => {
    const el = ${id('CANVAS')};
    const g = new OffscreenCanvas(el.width, el.height).getContext('2d');
    g.drawImage(el, 0, 0);
    window.__dfmShot = window.__dfmNext;
    window.__dfmNext = g.getImageData(0, 0, el.width, el.height);
  })()`.replace('CANVAS', canvas));
  // Clearing the mark keeps the camera, so what changes is the mark. Its middle in
  // CSS pixels from the middle of the canvas shows where the zoom went.
  const markOffset = async canvas => {
    await grab(canvas);
    await cdp.press(sessionId, 'Escape', 'Escape', 27);
    await sleep(100);
    await grab(canvas);
    return js(`(() => {
      const [a, b] = [window.__dfmShot, window.__dfmNext];
      let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
      for (let i = 0; i < a.data.length; i += 4) {
        if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) < 60) continue;
        const x = i / 4 % a.width, y = Math.floor(i / 4 / a.width);
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      delete window.__dfmShot; delete window.__dfmNext;
      return x1 < 0 ? null : { dx: ((x0 + x1) / 2 - a.width / 2) / devicePixelRatio, dy: ((y0 + y1) / 2 - a.height / 2) / devicePixelRatio, size: (x1 - x0) / devicePixelRatio };
    })()`);
  };
  const centred = async (canvas, what) => {
    const m = await markOffset(canvas);
    assert.ok(m, `${device} ${what}: the mark must be visible`);
    // The overlays keep the clear middle of the canvas up to about 60 px off its centre.
    assert.ok(Math.abs(m.dx) < 25 && Math.abs(m.dy) < 90 && m.size > 8, `${device} ${what}: mark is off centre ${JSON.stringify(m)}`);
  };

  // 1) The Zigbee dongle: open nets fail, then the routing proposal passes.
  await run('load_project');
  assert.equal(await js(`${id('dfm-card')}.hidden`), !(await js('Boolean(boardlab.state().history[0].inspect)')));
  await run('compile_to_pcb');
  await openChecks();
  assert.match(await text(id('dfm-status')), /JLCPCB: 1 to fix/);
  assert.match(await text(row('unrouted_nets')), /40 open connections/);
  assert.match(await text(id('dfm-note')), /Always confirm the current specification with the manufacturer\. BoardLab never places orders\./);
  await run('route_board', { engine: 'wasm', max_passes: 40 });
  await openChecks();
  assert.match(await text(id('dfm-basis')), /routing proposal/);
  assert.equal(await text(id('dfm-status')), 'JLCPCB: Pass');
  const before = await history();
  assert.equal((await run('check_dfm', { profile: 'oshpark_2l' })).status, 'pass');
  await noOverflow();
  await cdp.shot(sessionId, shotDir, `${device}-dfm-zigbee.png`);
  await press(row('clearance'));
  await cdp.shot(sessionId, shotDir, `${device}-dfm-zigbee-clearance.png`);
  await centred('board-canvas', 'Zigbee clearance');
  assert.deepEqual(await history(), before, 'DFM must leave history and the proposal alone');
  await run('discard_proposal');

  // 2) A tight board fails each rule, and every row leads to its place.
  await run('load_board', { filename: 'tight.kicad_pcb', content: TIGHT_PCB });
  await openChecks();
  assert.match(await text(id('dfm-status')), /JLCPCB: 5 to fix/);
  for (const [rule, value] of [['trace_width', '0.09 mm'], ['clearance', '0.08 mm'], ['drill', '0.12 mm'], ['annular_ring', '0.04 mm'], ['edge_clearance', '0.1 mm']]) {
    assert.ok((await text(row(rule))).includes(value), `${rule}: ${await text(row(rule))}`);
    assert.ok(await js(`${row(rule)}.classList.contains('fail')`), rule);
    await press(row(rule));
    assert.equal(await js(`${row(rule)}.getAttribute('aria-pressed')`), 'true');
    assert.ok((await text(id('selection-label'))).includes(value));
    if (rule === 'clearance') await cdp.shot(sessionId, shotDir, `${device}-dfm-tight-2d.png`);
    // The place at the edge and the long track may sit against an overlay margin.
    await centred('board-canvas', `2D ${rule}`);
    assert.equal(await js(`${id('dfm-clear-btn')}.hidden`), true, 'Esc clears the mark');
  }
  // Fab turns to the only side that shows the place.
  await press(id('fab-btn'));
  await press(row('clearance'));
  assert.equal(await js(`${id('flip-btn')}.getAttribute('aria-pressed')`), 'true');
  await cdp.shot(sessionId, shotDir, `${device}-dfm-tight-fab.png`);
  await centred('board-canvas', 'Fab clearance');
  await press(row('trace_width'));
  assert.equal(await js(`${id('flip-btn')}.getAttribute('aria-pressed')`), 'false');
  // The same mark carries over to 3D, which zooms and turns on its own.
  await press(id('pcb-3d-btn'));
  await cdp.waitFor(sessionId, `!${id('board-3d-canvas')}.hidden && ${id('board-3d-canvas')}.width > 10`, 5_000);
  await sleep(100);
  await centred('board-3d-canvas', '3D trace width');
  for (const rule of ['drill', 'clearance', 'edge_clearance']) {
    await press(row(rule));
    await sleep(120);
    await cdp.shot(sessionId, shotDir, `${device}-dfm-tight-3d-${rule}.png`);
    await centred('board-3d-canvas', `3D ${rule}`);
    assert.equal(await js(`${id('board-3d-canvas')}.hidden`), false, 'Esc clears the mark before leaving 3D');
  }
  await press(id('pcb-3d-btn'));
  await press(id('fab-btn'));

  // A net highlight survives, a hidden layer comes back, and leaving Checks ends the mark.
  await run('set_view', { highlight_net: 'SIG_B', back: false });
  await press(row('clearance'));
  assert.deepEqual(await js('[boardlab.state().view.highlight_net, boardlab.state().view.back]'), ['SIG_B', true]);
  await js(`document.querySelector('[data-tab="route"]').click()`);
  await press(id('fit-btn'));
  await grab('board-canvas');
  await openChecks();
  assert.equal(await js(`document.querySelectorAll('#dfm-rules [aria-pressed="true"]').length`), 0);
  await grab('board-canvas');
  assert.ok(await js(`(() => { const [a, b] = [__dfmShot.data, __dfmNext.data]; return a.length === b.length && a.every((v, i) => v === b[i]); })()`), 'Coming back must leave the camera alone');
  await run('set_view', { highlight_net: '' });

  // 3) The profile changes limits and verdicts. A DRC row takes over from the mark.
  await choose('oshpark_2l');
  assert.match(await text(id('dfm-status')), /OSH Park: 5 to fix/);
  assert.ok((await text(row('trace_width'))).includes('≥ 0.1524 mm'));
  assert.match(await js(`document.querySelector('#dfm-note a').href`), /^https:\/\/docs\.oshpark\.com\//);
  await press(row('drill'));
  await js(`document.querySelector('#drc-issue-list button').click()`);
  await sleep(60);
  assert.equal(await js(`document.querySelectorAll('#dfm-rules [aria-pressed="true"]').length`), 0);
  await press(id('theme-btn'));
  await js(`${id('dfm-card')}.scrollIntoView({ block: 'start' })`);
  await noOverflow();
  await cdp.shot(sessionId, shotDir, `${device}-dfm-tight-dark.png`);
  await press(id('theme-btn'));

  // 4) The router can supply a default drill. UI and MCP must both flag the
  // incomplete measurement even with another, fully measured via on the PCB.
  const partial = TIGHT_PCB.replace('(drill 0.12)', '').replace('(size 0.38)', '(size 0.8)');
  await run('load_board', { filename: 'partial.kicad_pcb', content: partial });
  await openChecks();
  const report = await run('check_dfm', { profile: 'oshpark_2l' });
  for (const name of ['drill', 'annular_ring']) {
    assert.equal(report.rules.find(r => r.id === name).status, 'unknown');
    assert.match(await text(row(name)), /Unknown/);
    assert.match(await text(row(name)), /missing or invalid/);
  }
  assert.match(await text(row('trace_width')), /Fail/);
  await js(`${row('drill')}.scrollIntoView({ block: 'center' })`);
  await noOverflow();
  await cdp.shot(sessionId, shotDir, `${device}-dfm-partial.png`);

  // 5) Demo boards: size over the price step, and pours that KiCad refills.
  await run('load_board', { demo: 'pic_programmer' });
  await openChecks();
  await choose('jlcpcb_2l');
  assert.match(await text(row('board_size')), /160\.02 × 99\.06 mm/);
  assert.match(await text(row('board_size')), /typical value/);
  await noOverflow();
  await cdp.shot(sessionId, shotDir, `${device}-dfm-pic.png`);
  await run('load_board', { demo: 'ecc83' });
  await openChecks();
  await press(row('annular_ring'));
  await centred('board-canvas', 'ECC83 ring');
  await run('load_board', { demo: 'sonde_xilinx-dsn' });
  await openChecks();
  assert.match(await text(row('drill')), /Not measured/);
  await js(`${id('dfm-card')}.open = false`);
  await run('load_project');
}

async function checkProjectFile(cdp, shotDir, mobile, profileDir) {
  // The suite's own server allows 300 requests a minute, which two more page loads can exceed.
  const srv = await start({ port: 0, host: '127.0.0.1', base: '/BoardLab', serveStatic: true });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const device = mobile ? 'mobile' : 'desktop';
  const targets = [];
  const openTab = async (prepare, ready = 'Boolean(window.boardlab?.state().history[0]?.project && !boardlab.state().busy)') => {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    targets.push(targetId);
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    for (const domain of ['Page', 'Runtime', 'Log', 'DOM']) await cdp.send(`${domain}.enable`, {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', mobile
      ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }
      : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    if (mobile) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 }, sessionId);
    await prepare?.(sessionId);
    await cdp.send('Page.navigate', { url: `${baseUrl}/` }, sessionId);
    await cdp.waitFor(sessionId, ready);
    return sessionId;
  };
  const press = async (tab, id) => {
    const element = `document.getElementById('${id}')`;
    await cdp.evalJs(tab, `${element}.scrollIntoView({ block: 'center' })`);
    if (mobile) await cdp.tap(tab, element);
    else await cdp.click(tab, element);
  };
  const show = (tab, name) => cdp.evalJs(tab, `document.querySelector('[data-tab="${name}"]').click()`);
  const saved = tab => cdp.evalJs(tab, `(() => {
    const p = boardlab.state().history[boardlab.state().cursor].project;
    const { stale, erc, ...rest } = p;
    return JSON.parse(JSON.stringify(rest));
  })()`);
  const choose = async (tab, file) => {
    const { root } = await cdp.send('DOM.getDocument', {}, tab);
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#file-input' }, tab);
    await cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] }, tab);
  };

  const first = await openTab();
  await show(first, 'parts');
  await press(first, 'swap-usba-btn');
  await cdp.waitFor(first, 'boardlab.state().cursor === 1');
  await cdp.run(first, 'bind_part', { ref: 'U1', part: 'ch340c' });
  await show(first, 'export');
  assert.equal(await cdp.evalJs(first, "document.getElementById('dl-board-btn').disabled"), true);
  await cdp.evalJs(first, "document.getElementById('save-project-btn').scrollIntoView({ block: 'center' })");
  await cdp.shot(first, shotDir, `${device}-project-save.png`);
  const downloadPath = path.join(profileDir, `project-${device}`);
  const file = path.join(downloadPath, 'zigbee-dongle.boardlab.json');
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  try {
    await press(first, 'save-project-btn');
    for (let i = 0; i < 50 && !fs.existsSync(file); i++) await sleep(100);
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  }
  const expected = await saved(first);

  const second = await openTab();
  assert.equal((await saved(second)).requirements.usb_connector.value, 'USB-C');
  const broken = path.join(downloadPath, 'broken.json');
  fs.writeFileSync(broken, '{"format":');
  await choose(second, broken);
  await cdp.waitFor(second, "/damaged/.test(document.getElementById('toast').textContent)");
  assert.equal((await saved(second)).requirements.usb_connector.value, 'USB-C', 'A damaged file must leave the project alone');

  // A browser names a repeated download like this.
  const repeated = path.join(downloadPath, 'zigbee-dongle.boardlab (1).json');
  fs.copyFileSync(file, repeated);
  await choose(second, repeated);
  await cdp.waitFor(second, "boardlab.state().history[0].label.startsWith('Opened')");
  assert.deepEqual(await saved(second), expected);
  const ui = await cdp.evalJs(second, `({
    select: document.getElementById('demo-select').selectedOptions[0].textContent,
    usbA: document.getElementById('swap-usba-btn').getAttribute('aria-pressed'),
    bom: [...document.querySelectorAll('#bom-list [data-bom-ref]')].map(b => b.dataset.bomRef),
    rev: document.getElementById('rev-pill').textContent,
    mode: boardlab.state().viewMode,
    overflow: document.documentElement.scrollWidth > innerWidth,
  })`);
  assert.ok(!ui.bom.includes('R1') && ui.bom.includes('U1'));
  assert.deepEqual({ ...ui, bom: null }, {
    select: 'Opened: Zigbee 3.0 USB Dongle', usbA: 'true', bom: null, rev: 'Rev 1', mode: 'schematic', overflow: false,
  });
  await sleep(200);
  await cdp.shot(second, shotDir, `${device}-project-opened.png`);

  // Keep editing, then build the next board from it.
  await show(second, 'parts');
  await press(second, 'swap-usbc-btn');
  await cdp.waitFor(second, "boardlab.state().history[1]?.project.requirements.usb_connector.value === 'USB-C'");
  await cdp.run(second, 'undo');
  // Move CH340C VCC (U1.1) onto 3V3 so it runs in 3.3 V single-supply mode without fighting U2.
  await cdp.run(second, 'connect_pins', { net: '3V3', pins: ['U1.1'], disconnect_from_other_nets: true });
  const uart = [{ net: 'UART_HOST_TX', pins: ['U1.5', 'U3.4'] }, { net: 'UART_HOST_RX', pins: ['U3.3', 'U1.6'] }];
  await cdp.run(second, 'connect_pins', { wires: uart });
  await cdp.run(second, 'compile_to_pcb');
  await cdp.run(second, 'route_board', { engine: 'wasm', apply: true });
  assert.equal((await cdp.run(second, 'get_board_state')).board.stats.open_connections, 0);
  await cdp.run(second, 'export_files', { kind: 'manifest' });

  // The user's own PCB is named as such, even when a demo has the same file name.
  const board = path.join(downloadPath, 'zigbee-dongle.kicad_pcb');
  fs.writeFileSync(board, (await cdp.run(second, 'export_files', { kind: 'board' })).text);
  await choose(first, board);
  await cdp.waitFor(first, "document.getElementById('demo-select').selectedOptions[0].textContent === 'Imported: zigbee-dongle.kicad_pcb'");

  // Hold the server check, which startup awaits, and open a file meanwhile.
  const slow = await openTab(
    tab => cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/BoardLab' }] }, tab),
    "Boolean(window.boardlab) && document.getElementById('status-text').textContent !== ''"
  );
  assert.equal(await cdp.evalJs(slow, 'boardlab.state().history.length'), 0);
  await choose(slow, file);
  await cdp.waitFor(slow, "boardlab.state().history[0]?.label.startsWith('Opened')");
  await cdp.send('Fetch.disable', {}, slow);
  await cdp.waitFor(slow, "boardlab.state().messages.some(m => m.text.startsWith('Welcome'))");
  await sleep(400);
  assert.deepEqual(await saved(slow), expected, 'Startup must not replace an opened file with the demo');
  for (const targetId of targets) await cdp.send('Target.closeTarget', { targetId });
  await srv.close();
  console.log(`  ${device} project file: USB-A saved, damaged file refused, opened in a new tab and during a slow start, edited, compiled and routed`);
}

async function checkDragDrop(cdp, sessionId, shotDir, mobile) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (tool, args = {}) => cdp.run(sessionId, tool, args);

  // Prepare real file payloads: a saved USB-A project, a KiCad PCB + PRO pair, and a Specctra DSN.
  await run('load_project', { usb_connector: 'USB-A' });
  const projectJson = (await run('export_files', { kind: 'project' })).text;
  await run('load_project', { usb_connector: 'USB-C' });
  const eccPcb = fs.readFileSync(path.join(ROOT, 'assets', 'demos', 'ecc83.kicad_pcb'), 'utf8');
  const eccPro = fs.readFileSync(path.join(ROOT, 'assets', 'demos', 'ecc83.kicad_pro'), 'utf8');
  const eccDsn = fs.readFileSync(path.join(ROOT, 'assets', 'demos', 'ecc83.dsn'), 'utf8');

  const dispatchDrag = (selector, type, files = null, extra = {}) => js(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const dt = new DataTransfer();
    if (${JSON.stringify(files === null)}) {
      dt.setData('text/plain', 'plain text selection');
    } else {
      for (const f of ${JSON.stringify(files || [])}) {
        dt.items.add(new File([f.content], f.name, { type: f.type || 'application/octet-stream' }));
      }
    }
    const init = { bubbles: true, cancelable: true, dataTransfer: dt };
    if (${JSON.stringify(extra.relatedSelector || '')}) {
      init.relatedTarget = document.querySelector(${JSON.stringify(extra.relatedSelector || '')});
    }
    const ev = new DragEvent(${JSON.stringify(type)}, init);
    el.dispatchEvent(ev);
    return {
      defaultPrevented: ev.defaultPrevented,
      overlayHidden: document.getElementById('drop-overlay').hidden,
      pointerEvents: getComputedStyle(document.getElementById('drop-overlay')).pointerEvents,
    };
  })()`);

  // 1. Plain text drag must not trigger the file drop overlay or preventDefault.
  const textEnter = await dispatchDrag('.workspace', 'dragenter', null);
  assert.equal(textEnter.overlayHidden, true, 'Non-file drag must keep drop overlay hidden');
  assert.equal(textEnter.defaultPrevented, false, 'Non-file drag must not preventDefault');

  // 2. File dragenter shows the translucent overlay with all accepted extensions; child crossings do not flicker.
  const probeFile = [{ name: 'zigbee-dongle.boardlab.json', content: projectJson, type: 'application/json' }];
  const entered = await dispatchDrag('.workspace', 'dragenter', probeFile);
  assert.equal(entered.defaultPrevented, true);
  assert.equal(entered.overlayHidden, false, 'File dragenter must show #drop-overlay');
  assert.equal(entered.pointerEvents, 'none', '#drop-overlay must not intercept pointer/drag events');

  const overlayMetrics = await js(`(() => {
    const overlay = document.getElementById('drop-overlay');
    const card = overlay.querySelector('.drop-card');
    const ws = document.querySelector('.workspace').getBoundingClientRect();
    const ov = overlay.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    return {
      text: card.textContent,
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      coversWorkspace: Math.abs(ov.left - ws.left) <= 1 && Math.abs(ov.top - ws.top) <= 1
        && Math.abs(ov.width - ws.width) <= 1 && Math.abs(ov.height - ws.height) <= 1,
      cardInBounds: cr.left >= ov.left && cr.right <= ov.right + 1 && cr.top >= ov.top && cr.bottom <= ov.bottom + 1,
    };
  })()`);
  assert.equal(overlayMetrics.overflowX, false, `${device} drop overlay must not cause horizontal overflow`);
  assert.equal(overlayMetrics.coversWorkspace, true, `${device} drop overlay must cover .workspace`);
  assert.equal(overlayMetrics.cardInBounds, true, `${device} drop card must fit inside overlay`);
  for (const ext of ['.boardlab.json', '.kicad_pcb', '.kicad_pro', '.dsn']) {
    assert.ok(overlayMetrics.text.includes(ext), `Drop overlay must list ${ext}`);
  }

  // Capture light & dark screenshots of the drop overlay using the real theme toggle so canvases redraw.
  await sleep(60);
  await cdp.shot(sessionId, shotDir, `${device}-drop-overlay-light.png`);
  await js("document.getElementById('theme-btn').click()");
  await sleep(80);
  assert.equal(await js("document.getElementById('drop-overlay').hidden"), false);
  await cdp.shot(sessionId, shotDir, `${device}-drop-overlay-dark.png`);
  await js("document.getElementById('theme-btn').click()");
  await sleep(60);

  // Crossing into child nodes and leaving them must not flicker or hide the overlay.
  const childEnter = await dispatchDrag('.inspector-pane', 'dragenter', probeFile);
  assert.equal(childEnter.overlayHidden, false);
  const childLeave = await dispatchDrag('.viewport-pane', 'dragleave', probeFile, { relatedSelector: '.inspector-pane' });
  assert.equal(childLeave.overlayHidden, false, 'dragleave between children must not flicker/hide overlay');

  // Leaving .workspace to .appbar hides the overlay cleanly.
  const leftWs = await dispatchDrag('.inspector-pane', 'dragleave', probeFile, { relatedSelector: '.appbar' });
  assert.equal(leftWs.overlayHidden, true, 'dragleave out of .workspace must hide overlay');

  // A node removed mid-drag (missing its dragleave) must not leave the overlay stuck when leaving the window.
  await js(`(() => {
    const n = document.createElement('div');
    n.id = 'e2e-drag-ephemeral';
    document.querySelector('.inspector-pane').appendChild(n);
  })()`);
  const ephEnter = await dispatchDrag('#e2e-drag-ephemeral', 'dragenter', probeFile);
  assert.equal(ephEnter.overlayHidden, false);
  await js("document.getElementById('e2e-drag-ephemeral')?.remove()");
  const afterRemoveEnter = await dispatchDrag('#schematic-canvas', 'dragenter', probeFile);
  assert.equal(afterRemoveEnter.overlayHidden, false);
  const leaveWin = await dispatchDrag('#schematic-canvas', 'dragleave', probeFile);
  assert.equal(leaveWin.overlayHidden, true, 'dragleave with relatedTarget null after mid-drag DOM removal must hide overlay');

  // 3. Drop .boardlab.json -> opens the USB-A project identically to #file-input.
  await dispatchDrag('.workspace', 'dragenter', probeFile);
  const droppedProj = await dispatchDrag('.workspace', 'drop', probeFile);
  assert.equal(droppedProj.defaultPrevented, true, 'drop must prevent browser navigation');
  assert.equal(droppedProj.overlayHidden, true, 'drop must hide overlay');
  await cdp.waitFor(sessionId, "boardlab.state().history[0]?.label?.startsWith('Opened') && boardlab.state().history[0]?.project?.requirements?.usb_connector?.value === 'USB-A'", 8_000);
  assert.match(await js("document.getElementById('toast').textContent"), /Opened zigbee-dongle\.boardlab\.json/);

  // 4. Invalid JSON and unsupported files show the exact same errors and keep the open project intact.
  const brokenDrop = await dispatchDrag('.workspace', 'drop', [{ name: 'broken.json', content: '{"format":', type: 'application/json' }]);
  assert.equal(brokenDrop.defaultPrevented, true);
  await cdp.waitFor(sessionId, "/damaged/.test(document.getElementById('toast').textContent)", 5_000);
  assert.equal(
    await js("boardlab.state().history[boardlab.state().cursor]?.project?.requirements?.usb_connector?.value"),
    'USB-A',
    'Broken dropped JSON must leave the open project intact'
  );

  const badExtDrop = await dispatchDrag('.workspace', 'drop', [{ name: 'notes.txt', content: 'hello', type: 'text/plain' }]);
  assert.equal(badExtDrop.defaultPrevented, true);
  await cdp.waitFor(sessionId, "/Select a \\.boardlab\\.json/.test(document.getElementById('toast').textContent)", 5_000);
  assert.equal(
    await js("boardlab.state().history[boardlab.state().cursor]?.project?.requirements?.usb_connector?.value"),
    'USB-A',
    'Unsupported dropped file must leave the open project intact'
  );

  // 5. Drop .kicad_pcb + .kicad_pro together -> loads the board.
  const pcbDrop = await dispatchDrag('.workspace', 'drop', [
    { name: 'dropped-ecc83.kicad_pcb', content: eccPcb, type: 'text/plain' },
    { name: 'dropped-ecc83.kicad_pro', content: eccPro, type: 'application/json' },
  ]);
  assert.equal(pcbDrop.defaultPrevented, true);
  await cdp.waitFor(
    sessionId,
    "!boardlab.state().busy && boardlab.state().history[boardlab.state().cursor]?.board?.filename === 'dropped-ecc83.kicad_pcb'",
    15_000
  );
  assert.match(await js("document.getElementById('toast').textContent"), /Loaded dropped-ecc83\.kicad_pcb/);

  // 6. Drop .dsn -> loads the Specctra DSN board.
  const dsnDrop = await dispatchDrag('.workspace', 'drop', [
    { name: 'dropped-ecc83.dsn', content: eccDsn, type: 'text/plain' },
  ]);
  assert.equal(dsnDrop.defaultPrevented, true);
  await cdp.waitFor(
    sessionId,
    "!boardlab.state().busy && boardlab.state().history[boardlab.state().cursor]?.board?.filename === 'dropped-ecc83.dsn'",
    15_000
  );
  assert.match(await js("document.getElementById('toast').textContent"), /Loaded dropped-ecc83\.dsn/);

  // 7. Ignore drops while #modal-backdrop is open, still preventing browser file navigation.
  await js("document.getElementById('connect-btn').click()");
  await cdp.waitFor(sessionId, "!document.getElementById('modal-backdrop').hidden", 3_000);
  const modalEnter = await dispatchDrag('.workspace', 'dragenter', probeFile);
  assert.equal(modalEnter.overlayHidden, true, 'Overlay must stay hidden while modal is open');
  const modalOver = await dispatchDrag('.workspace', 'dragover', probeFile);
  assert.equal(modalOver.defaultPrevented, true, 'dragover must still prevent navigation while modal is open');
  const modalDrop = await dispatchDrag('.workspace', 'drop', probeFile);
  assert.equal(modalDrop.defaultPrevented, true, 'drop must still prevent navigation while modal is open');
  await sleep(150);
  assert.equal(
    await js("boardlab.state().history[boardlab.state().cursor]?.board?.filename"),
    'dropped-ecc83.dsn',
    'Drop while modal is open must be ignored'
  );
  await js("document.getElementById('modal-close').click()");
  await cdp.waitFor(sessionId, "document.getElementById('modal-backdrop').hidden", 3_000);

  // 8. Ignore drops while #busy-overlay is visible, still preventing browser file navigation.
  await js("document.getElementById('busy-overlay').hidden = false");
  const busyEnter = await dispatchDrag('.workspace', 'dragenter', probeFile);
  assert.equal(busyEnter.overlayHidden, true, 'Overlay must stay hidden while #busy-overlay is visible');
  const busyOver = await dispatchDrag('.workspace', 'dragover', probeFile);
  assert.equal(busyOver.defaultPrevented, true, 'dragover must still prevent navigation while busy');
  const busyDrop = await dispatchDrag('.workspace', 'drop', probeFile);
  assert.equal(busyDrop.defaultPrevented, true, 'drop must still prevent navigation while busy');
  await sleep(150);
  assert.equal(
    await js("boardlab.state().history[boardlab.state().cursor]?.board?.filename"),
    'dropped-ecc83.dsn',
    'Drop while busy must be ignored'
  );
  await js("document.getElementById('busy-overlay').hidden = true");

  // 9. Dropping outside .workspace (on .appbar) prevents browser navigation without importing.
  const barOver = await dispatchDrag('.appbar', 'dragover', probeFile);
  assert.equal(barOver.defaultPrevented, true, 'dragover on .appbar must prevent browser file navigation');
  const barDrop = await dispatchDrag('.appbar', 'drop', probeFile);
  assert.equal(barDrop.defaultPrevented, true, 'drop on .appbar must prevent browser file navigation');
  assert.equal(barDrop.overlayHidden, true);
  await sleep(150);
  assert.equal(
    await js("boardlab.state().history[boardlab.state().cursor]?.board?.filename"),
    'dropped-ecc83.dsn',
    'Drop outside .workspace must not trigger import'
  );

  console.log(`  ${device} drag-and-drop: overlay (light/dark, no child flicker), .boardlab.json, invalid files, .kicad_pcb+.kicad_pro, .dsn, modal/busy/outside guards`);
}

async function generateFab(cdp, sessionId, mobile, historyOpen = false) {
  const js = expr => cdp.evalJs(sessionId, expr);
  // Measure from the top of Export, before scrolling to read the history.
  await js("document.getElementById('tab-export').scrollTop = 0");
  const button = "document.getElementById('gen-fab-btn')";
  assert.equal(await js("document.getElementById('fab-results').hidden"), true);
  if (mobile) await cdp.tap(sessionId, button);
  else await cdp.click(sessionId, button);
  await cdp.waitFor(sessionId, "!document.getElementById('fab-results').hidden && !boardlab.state().busy");
  const visible = await js(`(() => {
    const rect = id => document.getElementById(id).getBoundingClientRect();
    const panel = rect('tab-export'), fab = rect('fab-results');
    const tab = document.getElementById('tab-export');
    const first = document.querySelector('#fab-file-list .file-row').getBoundingClientRect();
    const bottom = Math.min(panel.bottom, innerHeight);
    return {
      open: document.getElementById('revision-history').open,
      overflow: tab.scrollWidth > tab.clientWidth,
      beforeHistory: fab.bottom <= rect('revision-history').top,
      package: fab.top >= Math.max(0, panel.top) && fab.top < bottom,
      firstFile: first.height > 0 && first.top >= fab.top && first.bottom <= bottom + 1,
    };
  })()`);
  assert.deepEqual(visible, { open: historyOpen, overflow: false, beforeHistory: true, package: true, firstFile: true });
}

/** Measure the routed Zigbee preview with real taps. Leave the locked ruler in the PNG. */
async function checkRuler(cdp, sessionId, shotDir, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const press = id => (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, `document.getElementById('${id}')`);
  const tools = () => js(`['measure-btn','mark-btn'].map(id => document.getElementById(id).ariaPressed)`);
  const history = () => js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label), boardlab.state().selection])');
  const before = await history();
  await press('fit-btn');
  const canvas = "document.getElementById('board-canvas')";
  const bitmap = () => js(`${canvas}.toDataURL()`);
  const plain = await bitmap();
  const { fits, a, b, via, centre } = await js(`(() => {
    const bar = document.querySelector('.top-bar'), box = bar.getBoundingClientRect();
    const fits = bar.scrollWidth <= bar.clientWidth && bar.clientHeight < 90 && [...bar.querySelectorAll('button')].every(button => {
      const r = button.getBoundingClientRect();
      return r.width > 0 && r.left >= box.left && r.right <= box.right &&
        document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === button;
    });
    const el = ${canvas}, r = el.getBoundingClientRect(), ctx = el.getContext('2d');
    const { pads, vias, bounds_mm: bounds } = boardlab.state().proposal.inspect;
    const w = Math.round(r.width), h = Math.round(r.height);
    const scale = Math.min(w * .84 / bounds.width, h * .84 / bounds.height);
    const at = (p, dx, dy) => ({
      x: r.left + w / 2 + (p.x_mm - (bounds.min_x + bounds.max_x) / 2) * scale + dx,
      y: r.top + h / 2 - (p.y_mm - (bounds.min_y + bounds.max_y) / 2) * scale + dy,
    });
    const pin = (ref, n) => pads.find(p => p.comp_ref === ref && p.pin_name === n);
    const fillText = ctx.fillText;
    el.readout = [];
    ctx.fillText = function(text, x, y, ...args) {
      if (text.startsWith('Δx') || text.endsWith(' mm')) {
        const half = this.measureText(text).width / 2;
        const visible = x >= half && x + half <= w && y > 8 && y < h - 8 &&
          document.elementFromPoint(r.left + x, r.top + y) === el;
        el.readout.push(visible ? text : 'clipped');
      }
      fillText.call(this, text, x, y, ...args);
    };
    // Deliberately miss both centres. C2.1 (22.2, -4.5) and C3.2 (14.2, -18) are -8 mm and -13.5 mm apart.
    return { fits, a: at(pin('C2', '1'), 1, -4), b: at(pin('C3', '2'), 3, -2), via: at(vias[0], 1, -1), centre: r.left + w / 2 };
  })()`);
  assert.ok(fits, 'PCB tools, layers and zoom must all be reachable without scrolling');
  const tap = async point => {
    if (mobile) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] }, sessionId);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
    } else {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1, modifiers: 8 }, sessionId);
      }
    }
  };
  const read = () => js(`${canvas}.readout.splice(0).slice(-2)`);
  const expected = ['Δx -8.000   Δy -13.500', '15.692 mm'];
  await press('mark-btn');
  await press('measure-btn');
  assert.deepEqual(await tools(), ['true', 'false']);
  await tap(a);
  assert.ok(plain !== await bitmap(), 'First tap must draw a snap marker');
  if (!mobile) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...b }, sessionId);
    assert.deepEqual(await read(), expected, 'Live distance before locking');
  }
  await tap(b);
  assert.deepEqual(await read(), expected);
  await press('zoom-in-btn');
  assert.deepEqual(await read(), expected);
  await press('fit-btn');
  await cdp.shot(sessionId, shotDir, `${mobile ? 'mobile' : 'desktop'}-measure.png`);
  await cdp.press(sessionId, 'Escape', 'Escape', 27);
  assert.ok(plain === await bitmap(), 'Escape must remove ruler and both endpoints');
  await tap(a);
  await tap(via);
  const p = await js('boardlab.state().proposal.inspect.vias[0]');
  const dx = p.x_mm - 22.2, dy = p.y_mm + 4.5;
  assert.deepEqual(await read(), [`Δx ${dx.toFixed(3)}   Δy ${dy.toFixed(3)}`, `${Math.hypot(dx, dy).toFixed(3)} mm`]);
  await press('mark-btn');
  assert.deepEqual(await tools(), ['false', 'true']);
  assert.ok(plain === await bitmap(), 'Changing tools must clear the ruler');
  await press('measure-btn');
  await press('flip-btn');
  await press('fit-btn');
  const mirror = p => ({ x: 2 * centre - p.x, y: p.y });
  await tap(mirror(a));
  await tap(mirror(b));
  assert.deepEqual(await read(), expected);
  await cdp.run(sessionId, 'set_view', { back: true });
  assert.deepEqual(await read(), expected, 'Showing B.Cu must keep the locked ruler in board mm');
  assert.deepEqual(await history(), before, 'Ruler must preserve history and selection');
  await js(`delete ${canvas}.getContext('2d').fillText; delete ${canvas}.readout`);
}

/** Inspect pixels on the real routed Zigbee board, before and after mirroring it. */
async function checkFabPreview(cdp, sessionId, shotDir, mobile, download) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const press = id => (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, `document.getElementById('${id}')`);
  const device = mobile ? 'mobile' : 'desktop';
  const select = "document.getElementById('mask-select')";
  const state = () => js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label), boardlab.state().view, boardlab.state().proposal.sha256])');
  const sample = () => js(`(() => {
    const canvas = document.getElementById('board-canvas');
    const face = document.getElementById('flip-btn').ariaPressed === 'true' ? -1 : 1;
    const { pads, bounds_mm: b } = boardlab.state().proposal.inspect;
    const { width, height } = canvas, ctx = canvas.getContext('2d');
    const scale = 0.84 * Math.min(width / b.width, height / b.height);
    const rgb = (x, y) => Array.from(ctx.getImageData(
      width / 2 + face * (x - b.width / 2) * scale, height / 2 - (y + b.height / 2) * scale, 1, 1
    ).data).slice(0, 3);
    const pin = ref => pads.find(p => p.comp_ref === ref && p.pin_name === '1');
    const smd = pin('C1'), hole = pin('J2');
    return {
      mask: rgb(48, -12), pad: rgb(smd.x_mm, smd.y_mm), drill: rgb(hole.x_mm, hole.y_mm),
      label: document.getElementById('board-caption').innerText,
    };
  })()`);
  await cdp.run(sessionId, 'set_view', { fit: true, highlight_net: '', highlight_component: '' });
  const before = await state();
  const cad = await js("document.getElementById('board-canvas').toDataURL()");
  await press('fab-btn');
  assert.equal(await js(`${select}.checkVisibility() && ${select}.value`), 'green');
  assert.deepEqual(await js(`[...document.querySelectorAll('[data-layer]')].filter(e => e.checkVisibility()).map(e => e.dataset.layer)`), ['issues']);
  const top = await sample();
  const gold = ([r, g, b]) => r > 190 && g > 140 && r > b + 60;
  assert.match(top.label, /Top view/);
  assert.ok(top.mask[1] > top.mask[0] + 30 && gold(top.pad) && Math.max(...top.drill) < 40, JSON.stringify(top));
  await cdp.shot(sessionId, shotDir, `${device}-fab-top.png`);
  const colors = [top.mask];
  for (const mask of ['black', 'red', 'white', 'blue']) {
    await js(`${select}.value = '${mask}'; ${select}.dispatchEvent(new Event('change'))`);
    const surface = await sample();
    assert.ok(gold(surface.pad), 'Exposed pad stays gold on ' + mask);
    colors.push(surface.mask);
  }
  assert.equal(new Set(colors.map(c => c.join())).size, 5);
  await press('flip-btn');
  const bottom = await sample();
  assert.match(bottom.label, /Bottom view/);
  assert.ok(bottom.mask[2] > bottom.mask[0] + 30 && !gold(bottom.pad) && Math.max(...bottom.drill) < 40, JSON.stringify(bottom));
  await download('pcb', 'PCB preview', 'zigbee-dongle', 'fab');
  await cdp.run(sessionId, 'set_view', { highlight_net: 'LED_ANODE' });
  assert.equal(await js("document.getElementById('flip-btn').textContent"), 'Flip to net');
  await cdp.run(sessionId, 'set_view', { highlight_net: '' });
  await press('flip-btn');
  await press('fab-btn');
  assert.equal(await js(`${select}.checkVisibility()`), false);
  assert.deepEqual(await state(), before);
  assert.ok(cad === await js("document.getElementById('board-canvas').toDataURL()"), 'CAD bitmap must be restored');
  await press('fab-btn');
  assert.equal(await js(`${select}.value`), 'blue');
  await press('flip-btn');
  await js("document.querySelector('[data-tab=parts]').click(); document.querySelector('[data-bom-ref=C1]').click()");
  assert.equal(await js("document.getElementById('flip-btn').ariaPressed"), 'false', 'Locate must show C1 on top');
  assert.equal(await js('boardlab.state().selection.ref'), 'C1');
  await press('fab-btn');
  await js("document.querySelector('[data-tab=export]').click()");
  console.log(`  ${device} Fab: five masks, top SMD, mirrored through hole and bottom PNG passed`);
}

/** Exercise the actual GL bitmap, pointer handlers, animated flip and file download. */
async function check3D(cdp, sessionId, shotDir, mobile, download, design) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const press = id => (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, `document.getElementById('${id}')`);
  const canvas = "document.getElementById('board-3d-canvas')";
  const shot = name => cdp.shot(sessionId, shotDir, `${mobile ? 'mobile' : 'desktop'}-3d-${design}-${name}.png`);
  const state = () => js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label), boardlab.state().view, boardlab.state().proposal?.sha256])');
  const preview = async () => (await cdp.run(sessionId, 'preview_board', { width: 480, height: 320 })).png;
  const before = await state(), mcp = await preview();
  const cad = await js("document.getElementById('board-canvas').toDataURL()");
  assert.ok(await js("document.querySelector('.top-bar').clientHeight < 90"), 'PCB toolbar needs at most two rows');
  await press('pcb-3d-btn');
  await cdp.waitFor(sessionId, "document.getElementById('toast').hidden");
  await shot('top');
  assert.ok(await js(`${canvas}.checkVisibility() && document.getElementById('board-canvas').hidden`),
    await js("document.getElementById('toast').textContent"));
  const controls = await js(`(() => {
    const bar = document.querySelector('.top-bar'), box = bar.getBoundingClientRect();
    const nodes = [...bar.querySelectorAll('button,select')].filter(el => el.checkVisibility());
    return {
      fits: bar.scrollWidth <= bar.clientWidth && nodes.every(el => {
        const r = el.getBoundingClientRect();
        return r.left >= box.left && r.right <= box.right && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }),
      rows: new Set(nodes.map(el => Math.round(el.getBoundingClientRect().y))).size,
      tools: nodes.some(el => el.dataset.layer || el.id === 'measure-btn'),
      mask: document.getElementById('mask-select').checkVisibility(),
      pressed: document.getElementById('pcb-3d-btn').ariaPressed,
    };
  })()`);
  assert.ok(controls.fits && controls.rows <= 2 && !controls.tools && controls.mask && controls.pressed === 'true',
    JSON.stringify(controls));
  // Sample an independent copy. A blank background or a clear after compositing must fail.
  const sample = () => js(`(() => {
    const g = new OffscreenCanvas(200, 150).getContext('2d');
    g.drawImage(${canvas}, 0, 0, 200, 150);
    const data = g.getImageData(0, 0, 200, 150).data;
    let red = 0, green = 0, hash = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > data[i+1] + 58 && data[i] > data[i+2] + 45) red++;
      if (data[i+1] > data[i] + 40 && data[i+1] > data[i+2] + 12) green++;
      hash = Math.imul(hash, 31) + data[i+1];
    }
    return { green, red, hash, error: ${canvas}.getContext('webgl2').getError() };
  })()`);
  const mask = colour => js(`(() => {
    const el = document.getElementById('mask-select');
    el.value = '${colour}'; el.dispatchEvent(new Event('change'));
  })()`);
  await mask('green');
  const top = await sample();
  assert.ok(top.green > 1200 && !top.error, JSON.stringify(top));
  const centre = await cdp.centre(sessionId, canvas);
  const moved = { x: centre.x + 36, y: centre.y - 18 };
  const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints }, sessionId);
  const mouse = (type, point, clickCount = 1) => cdp.send('Input.dispatchMouseEvent',
    { type, ...point, button: 'left', clickCount }, sessionId);
  if (mobile) {
    await touch('touchStart', centre);
    await touch('touchMove', moved);
    await touch('touchEnd');
  } else {
    await mouse('mousePressed', centre);
    await mouse('mouseMoved', moved);
    await mouse('mouseReleased', moved);
  }
  const orbit = await sample();
  assert.notEqual(orbit.hash, top.hash, 'Dragging orbits the board');
  if (mobile) {
    const point = dx => ({ x: centre.x + dx, y: centre.y });
    await touch('touchStart', point(-50), point(50));
    await touch('touchMove', point(-60), point(60));
    await touch('touchEnd');
  } else {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...centre, deltaX: 0, deltaY: -120 }, sessionId);
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
  }
  assert.ok((await sample()).green > orbit.green * 1.1, 'Wheel or pinch enlarges the PCB');
  if (mobile) await press('fit-btn');
  else {
    await mouse('mousePressed', centre, 2);
    await mouse('mouseReleased', centre, 2);
  }
  assert.deepEqual(await sample(), top, 'Fit restores the angle and zoom');
  const colours = new Set([top.hash]);
  if (!mobile && design === 'zigbee-dongle') {
    for (const colour of ['white', 'black', 'blue']) {
      await mask(colour);
      colours.add((await sample()).hash);
    }
    assert.equal(colours.size, 4);
  }
  await mask('red');
  const red = await sample();
  assert.ok(red.red > 1200 && red.green < top.green / 3 && !red.error, JSON.stringify(red));
  await press('flip-btn');
  await cdp.waitFor(sessionId, "document.getElementById('board-caption').innerText.includes('Bottom view')");
  await sleep(500);
  const back = await sample();
  assert.ok(back.red > 1200 && !back.error && back.hash !== red.hash, JSON.stringify(back));
  await shot('bottom');
  // Chromium can hint canvas text differently once an SVG image with text has been drawn, so
  // compare pixels. The labels are 0.5% of them. A flipped or Fab view changes far more.
  const changed = await js(`(async () => {
    const [a, b] = await Promise.all(${JSON.stringify([mcp, await preview()])}.map(async src => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
      const g = canvas.getContext('2d');
      g.drawImage(image, 0, 0);
      return g.getImageData(0, 0, image.width, image.height).data;
    }));
    if (a.length !== b.length) return 1;
    let count = 0;
    for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) count++;
    return count * 4 / a.length;
  })()`);
  assert.ok(changed < 0.01, `MCP previews must stay in top-down CAD (${changed})`);
  await download('pcb', design === 'zigbee-dongle' ? 'PCB preview · 3D' : 'PCB · 3D', design, '3d');
  assert.deepEqual(await state(), before);
  if (design === 'zigbee-dongle' && !mobile) {
    await cdp.run(sessionId, 'discard_proposal', { sha256: before[3] });
    assert.ok(await js(`${canvas}.checkVisibility() && document.getElementById('board-caption').innerText.includes('Bottom view')`));
    assert.notEqual((await sample()).hash, back.hash, 'Discard redraws the approved PCB');
    await cdp.run(sessionId, 'set_view', { highlight_net: 'LED_ANODE' });
    assert.ok(await js(`${canvas}.hidden && document.getElementById('board-canvas').checkVisibility()`), 'Focus returns to 2D');
  } else {
    await press('pcb-3d-btn');
    assert.ok(cad === await js("document.getElementById('board-canvas').toDataURL()"), '3D must leave the 2D camera intact');
  }
  console.log(`  ${mobile ? 'mobile' : 'desktop'} 3D: ${design} orbit, zoom, reset, masks, flip, opaque PNG and MCP passed`);
}

async function revealDownload(js, button) {
  // Wait for the composited mobile scroll position before sending a touch.
  await js(`${button}.scrollIntoView({ block: 'center' });
    new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))`);
}

/** Aim at known body surfaces using the camera Chrome actually drew, independent of hit testing. */
async function checkAssembly(cdp, sessionId, shotDir, mobile, profileDir, design) {
  const device = mobile ? 'mobile' : 'desktop';
  const zigbee = design === 'zigbee-dongle';
  const js = expr => cdp.evalJs(sessionId, expr);
  const click = id => (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, `document.getElementById('${id}')`);
  const canvas = "document.getElementById('board-3d-canvas')";
  const hover = async (point, cursor) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, sessionId);
    await cdp.waitFor(sessionId, `getComputedStyle(${canvas}).cursor === '${cursor}'`, 3000);
  };
  const state = () => js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label), boardlab.state().proposal?.sha256])');
  const start = await state();
  const project = (x, y, z) => js(`(() => {
    const canvas = ${canvas}, r = canvas.getBoundingClientRect();
    const gl = canvas.getContext('webgl2'), p = gl.getParameter(gl.CURRENT_PROGRAM);
    const get = name => gl.getUniform(p, gl.getUniformLocation(p, name));
    const m = get('rotation'), scale = get('scale'), offset = get('offset');
    const v = i => m[i] * (${x}) + m[i+3] * (${y}) + m[i+6] * (${z});
    const w = 1 - v(2) / get('distanceMM');
    return { x: r.left + r.width * (1 + scale[0] * v(0) / w + offset[0]) / 2,
      y: r.top + r.height * (1 - scale[1] * v(1) / w - offset[1]) / 2 };
  })()`);
  const mouse = (type, point, clickCount = 1) => cdp.send('Input.dispatchMouseEvent',
    { type, ...point, button: 'left', clickCount }, sessionId);
  async function tap(point, count = 1) {
    if (mobile) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] }, sessionId);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
    } else {
      await mouse('mousePressed', point, count);
      await mouse('mouseReleased', point, count);
    }
  }
  const u1 = () => zigbee ? project(-6, -1, 1.68) : project(1.905, -0.3175, 4.3);
  const other = () => zigbee ? project(-23, 0, 4.06) : project(-11.049, 1.5875, 3.39);
  const selection = () => cdp.run(sessionId, 'get_selection');
  const colour = ({ x, y }) => js(`(() => {
    const el = ${canvas}, r = el.getBoundingClientRect();
    const ctx = new OffscreenCanvas(el.width, el.height).getContext('2d');
    ctx.drawImage(el, 0, 0);
    return [...ctx.getImageData((${x} - r.left) * el.width / r.width, (${y} - r.top) * el.height / r.height, 1, 1).data];
  })()`);
  await click('pcb-3d-btn');
  await click('fit-btn');
  await js("document.getElementById('tab-export').scrollTop = 0");
  await cdp.waitFor(sessionId, "document.getElementById('toast').hidden");
  const point = await u1();
  const before = await colour(point);
  if (!mobile) await hover(point, 'pointer');
  await tap(point);
  const { selection: part, view, view_mode } = await selection();
  assert.equal(view_mode, 'pcb');
  assert.equal(part?.ref, 'U1');
  assert.equal(part.kind, zigbee ? 'symbol' : 'component');
  assert.equal(view.highlight_component, 'U1');
  assert.equal(part.side, 'Top');
  assert.deepEqual(part.point_mm, zigbee ? [20, -13] : [149.225, -113.665]);
  if (zigbee) {
    assert.ok(part.location.length === 2);
    assert.equal(await js("document.querySelector('[data-bom-ref=U1]')?.getAttribute('aria-current')"), 'true');
  }
  const pill = await js("document.getElementById('selection-pill').innerText");
  for (const word of ['U1', 'Top', 'mm', '0°', '"this"', ...(zigbee ?
    ['CP2102N', 'CP2102N-A02-GQFN28R', 'C964632', 'QFN-28'] : ['ECC83', 'Valve_ECC-83-1'])]) {
    assert.ok(pill.includes(word), word + ' missing from ' + pill);
  }
  assert.ok(await js(`${canvas}.checkVisibility() && ['selection-label','selection-placement','selection-this','selection-pill','tab-export'].every(id => {
    const el = document.getElementById(id);
    return el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth;
  })`), 'Component details must fit');
  const [r, g, b] = await colour(await u1());
  assert.ok(b > r + 60 && g > r + 60, JSON.stringify({ r, g, b }));
  await cdp.shot(sessionId, shotDir, `${device}-3d-${design}-selected.png`);
  if (!mobile) {
    await tap(await other());
    await tap(await other(), 2);
    assert.equal((await selection()).selection?.ref, 'U1', 'Double-click Fit preserves the previous part');
  }
  await cdp.press(sessionId, 'Escape', 'Escape', 27);
  assert.equal((await selection()).selection, null);
  assert.ok(await js(`${canvas}.checkVisibility()`));
  assert.deepEqual(await colour(point), before, 'Esc clears just the highlight');
  await tap(await other());
  const second = (await selection()).selection;
  assert.equal(second?.ref, zigbee ? 'J1' : 'R1');
  assert.deepEqual(second.point_mm, zigbee ? [4.4, -12] : [136.271, -111.76]);
  assert.equal(second.rotation_deg, zigbee ? 0 : 270);
  await cdp.shot(sessionId, shotDir, `${device}-3d-${design}-${second.ref}.png`);
  const empty = await js(`(() => { const r = ${canvas}.getBoundingClientRect(); return { x: r.left + 5, y: r.top + r.height / 2 }; })()`);
  if (!mobile) await hover(empty, 'grab');
  await tap(empty);
  assert.equal((await selection()).selection, null);
  const button = "document.getElementById('dl-cpl-btn')";
  const downloadPath = path.join(profileDir, 'cpl-' + device);
  const file = path.join(downloadPath, design + '-cpl.csv');
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  assert.equal(await js(`${button}.disabled`), false);
  await revealDownload(js, button);
  await click('dl-cpl-btn');
  for (let i = 0; i < 50 && !fs.statSync(file, { throwIfNoEntry: false })?.size; i++) await sleep(100);
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\r\n');
  assert.equal(lines.shift(), 'Designator,Val,Package,Mid X,Mid Y,Rotation,Layer');
  assert.equal(lines.length, zigbee ? 12 : 11);
  assert.ok(lines.includes(zigbee ? 'U1,CP2102N,QFN-28-EP (5×5 mm),20,-13,0,Top' :
    'C1,10uF,Footprints:CP_Radial_D10.0mm_P5.00mm,141.605,-97.195,90,Top'));
  if (zigbee) {
    assert.ok(lines.includes('J1,USB-C 2.0,USB-C 16P SMD,4.4,-12,0,Top'));
    assert.ok(lines.includes('U3,E18-MS1-PCB,SMD Module 23×14.1 mm,38.4,-12,0,Top'));
  }
  assert.deepEqual(await state(), start, 'Picking and exporting leave history and the preview intact');
  await click('pcb-3d-btn');
  console.log(`  ${device} ${design}: 3D selection, highlight, Esc, empty space and ${lines.length} CPL rows passed`);
}

/** Download the assembled and the bare board, and measure the files themselves. */
async function checkStl(cdp, sessionId, shotDir, mobile, profileDir, design) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const click = id => (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, `document.getElementById('${id}')`);
  const text = id => js(`document.getElementById('${id}').textContent`);
  const button = "document.getElementById('dl-stl-btn')";
  const board = design === 'zigbee-dongle' ? [52, 24, 1.6] : [52.07, 46.355, 1.6];
  const sizes = [];
  await js(`document.querySelector('[data-tab="export"]').click()`);
  for (const components of [true, false]) {
    if (!components) await click('stl-components');
    assert.equal(await js("document.getElementById('stl-components').checked"), components);
    assert.equal(await js(`${button}.disabled`), false);
    await revealDownload(js, button);
    await cdp.waitFor(sessionId, "document.getElementById('toast').hidden");
    assert.ok(await js(`(() => {
      const card = ${button}.closest('.section-card'), box = card.getBoundingClientRect();
      const parts = [...card.querySelectorAll('h3,button,label,#stl-size,#stl-hint')].map(el => el.getBoundingClientRect());
      return card.scrollWidth <= card.clientWidth && parts.every((r, i) => r.width > 0 && r.left >= box.left && r.right <= box.right &&
        parts.slice(i + 1).every(q => r.right <= q.left || q.right <= r.left || r.bottom <= q.top || q.bottom <= r.top));
    })()`), 'The STL card fits without overlaps');
    await cdp.shot(sessionId, shotDir, `${device}-stl-${design}-${components ? 'assembled' : 'bare'}.png`);
    const downloadPath = path.join(profileDir, `stl-${device}-${design}-${components}`);
    const file = path.join(downloadPath, `${design}.stl`);
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
    await click('dl-stl-btn');
    for (let i = 0; i < 100 && !fs.statSync(file, { throwIfNoEntry: false })?.size; i++) await sleep(100);
    const stl = fs.readFileSync(file);
    const count = stl.readUInt32LE(80);
    assert.equal(stl.length, 84 + 50 * count);
    const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
    let volume = 0;
    for (let i = 0; i < count; i++) {
      const [n, a, b, c] = [0, 1, 2, 3].map(k => [0, 4, 8].map(at => stl.readFloatLE(84 + 50 * i + 12 * k + at)));
      for (const p of [a, b, c]) p.forEach((v, k) => { low[k] = Math.min(low[k], v); high[k] = Math.max(high[k], v); });
      assert.ok(n.every(Number.isFinite));
      volume += (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
    assert.ok(volume > board[0] * board[1] * 1.3, `Faces point outward (${volume} mm³)`);
    const size = high.map((v, k) => v - low[k]);
    assert.ok(Math.abs(low[2]) < 1e-4, 'Rests on Z = 0');
    const shown = (await text('stl-size')).replace(' mm', '').split(' × ').map(Number);
    size.forEach((v, k) => assert.ok(Math.abs(v - shown[k]) < 0.006, `${size} is shown as ${shown}`));
    if (!components) size.forEach((v, k) => assert.ok(Math.abs(v - board[k]) < 0.02, `${size} is not ${board}`));
    assert.match(await text('stl-hint'), components ? /^Approved Revision \d+ · PCB .* estimates\.$/ : /Bare board\.$/);
    sizes.push([...size, count]);
  }
  assert.ok(sizes[0][2] > sizes[1][2] + 3 && sizes[0][3] > sizes[1][3] + 2000, 'Components add height and detail');
  await click('stl-components');
  console.log(`  ${device} ${design}: STL ${sizes[0].slice(0, 3).map(v => v.toFixed(2)).join(' × ')} mm, ${sizes[0][3]} triangles, and bare board passed`);
}

/** Decode the actual download and compare it with the displayed canvas, including high-DPI pixels. */
async function checkViewPngs(cdp, sessionId, shotDir, mobile, profileDir, only3d = false) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const button = "document.getElementById('dl-view-png-btn')";
  const download = async (mode, label, design = 'zigbee-dongle', view = 'cad') => {
    const downloadPath = path.join(profileDir, `views-${device}`, view);
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
    assert.equal(await js("document.getElementById('measure-btn').checkVisibility()"), mode === 'pcb' && view !== '3d');
    assert.equal(await js("document.getElementById('pcb-3d-btn').checkVisibility()"), mode === 'pcb');
    assert.equal(await js("document.getElementById('flip-btn').checkVisibility()"), mode === 'pcb');
    assert.equal(await js("document.getElementById('fab-btn').checkVisibility()"), mode === 'pcb');
    const filename = `${design}-${mode}.png`;
    const file = path.join(downloadPath, filename);
    assert.equal(await js(`${button}.disabled`), false);
    assert.equal(await js("document.getElementById('view-png-label').innerText"), label);
    await revealDownload(js, button);
    const canvas = "document.querySelector('canvas:not([hidden])')";
    const before = await js(`${canvas}.toDataURL()`);
    // The PNG encoder runs asynchronously. Wait for this click's toast before
    // timing the download. CAD, Fab and 3D can all announce the same filename.
    const announced = js(`new Promise(resolve => {
      const timer = setTimeout(() => resolve('No click on Download view PNG'), 5000);
      ${button}.addEventListener('click', event => {
        if (!event.isTrusted) return;
        clearTimeout(timer);
        const toast = document.getElementById('toast');
        const limit = setTimeout(() => resolve('No PNG result after click'), 20000);
        const observer = new MutationObserver(() => {
          observer.disconnect();
          clearTimeout(limit);
          resolve(toast.textContent);
        });
        observer.observe(toast, { childList: true });
      }, { once: true });
    })`);
    if (mobile) await cdp.tap(sessionId, button);
    else await cdp.click(sessionId, button);
    assert.equal(await announced, `Downloaded ${filename}`);
    // Chromium can reserve the filename with an empty file before the PNG arrives.
    for (let i = 0; i < 50 && !fs.statSync(file, { throwIfNoEntry: false })?.size; i++) await sleep(100);
    assert.equal(await js("document.getElementById('toast').innerText"), `Downloaded ${filename}`);
    const png = fs.readFileSync(file);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const result = await js(`(async () => {
      const img = new Image();
      img.src = 'data:image/png;base64,${png.toString('base64')}';
      await img.decode();
      const { width, height } = img;
      const ctx = new OffscreenCanvas(width, height).getContext('2d');
      ctx.drawImage(img, 0, 0);
      const pixels = ctx.getImageData(0, 0, width, height).data;
      const el = ${canvas};
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(el, 0, 0);
      const live = ctx.getImageData(0, 0, width, height).data;
      return {
        size: width === el.width && height === el.height,
        same: pixels.every((v, i) => v === live[i]),
        opaque: pixels.every((v, i) => i % 4 !== 3 || v === 255),
        drawn: new Set(new Uint32Array(pixels.buffer)).size > 100,
      };
    })()`);
    assert.deepEqual(result, { size: true, same: true, opaque: true, drawn: true }, filename);
    assert.ok(before === await js(`${canvas}.toDataURL()`), 'Download must preserve the view');
    await cdp.shot(sessionId, shotDir, `${device}-png-${design}-${mode}${view === 'cad' ? '' : '-' + view}.png`);
  };

  await js(`document.querySelector('[data-tab="export"]').click()`);
  try {
    await run('load_project');
    assert.equal(await js("document.getElementById('dl-cpl-btn').disabled"), true);
    assert.equal(await js("document.getElementById('dl-stl-btn').disabled"), true);
    if (only3d) {
      await run('compile_to_pcb');
      await run('route_board', { engine: 'wasm', apply: false });
    } else {
      await download('blocks', 'Blocks');
      await run('set_view', { mode: 'pcb' });
      assert.equal(await js(`${button}.disabled`), true, 'No PCB has been compiled');
      await run('set_view', { mode: 'schematic', highlight_net: 'UART_HOST_TX' });
      await js("document.getElementById('theme-btn').click(); document.getElementById('zoom-in-btn').click()");
      await download('schematic', 'Schematic');
      await run('compile_to_pcb');
      await run('route_board', { engine: 'wasm', apply: false });
      await run('set_view', { back: false, fit: true });
      await checkRuler(cdp, sessionId, shotDir, mobile);
      await download('pcb', 'PCB preview');
      await js("document.getElementById('measure-btn').click(); document.getElementById('flip-btn').click()");
      await checkFabPreview(cdp, sessionId, shotDir, mobile, download);
      assert.equal(await js('boardlab.state().proposal?.baseRevision'), 2);
      await js("document.getElementById('theme-btn').click()");
    }
    await check3D(cdp, sessionId, shotDir, mobile, download, 'zigbee-dongle');
    await checkAssembly(cdp, sessionId, shotDir, mobile, profileDir, 'zigbee-dongle');
    await checkStl(cdp, sessionId, shotDir, mobile, profileDir, 'zigbee-dongle');
    await run('load_board', { demo: 'ecc83' });
    await check3D(cdp, sessionId, shotDir, mobile, download, 'ecc83');
    await checkAssembly(cdp, sessionId, shotDir, mobile, profileDir, 'ecc83');
    await checkStl(cdp, sessionId, shotDir, mobile, profileDir, 'ecc83');
    await run('load_board', { demo: 'sonde_xilinx-dsn' });
    assert.equal(await js("document.getElementById('dl-cpl-btn').disabled"), true);
    assert.match(await js("document.getElementById('cpl-hint').textContent"), /DSN/);
    assert.equal(await js("document.getElementById('dl-stl-btn').disabled"), false);
    assert.match(await js("document.getElementById('stl-hint').textContent"), /DSN files can lack drill sizes/);
    if (only3d) return;
    await download('pcb', 'PCB', 'sonde_xilinx');
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  }
  console.log(`  ${device} PNG downloads match Blocks, Schematic, PCB preview and imported DSN`);
}

/** Logical pin → schematic or PCB pad, shared nets and both local downloads. */
async function checkPinout(cdp, sessionId, shotDir, mobile, { profileDir }) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const el = selector => `document.querySelector('${selector}')`;
  const press = async selector => {
    await js(`${el(selector)}.scrollIntoView({ block: 'nearest' })`);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, el(selector));
  };
  const choose = ref => js(`(() => {
    const s = document.getElementById('pinout-ref');
    s.value = '${ref}';
    s.dispatchEvent(new Event('change'));
  })()`);
  // The coordinate readout follows the actual canvas projection, even on touch devices.
  const centreX = (id, offset = 0) => js(`(() => {
    const canvas = document.getElementById('${id}'), rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new PointerEvent('pointermove', { clientX: rect.left + rect.width / 2 + ${offset}, clientY: rect.top + rect.height / 2 }));
    return parseFloat(document.getElementById('coords-pill').textContent.replace('grid ', ''));
  })()`);
  const shot = async (name, focus) => {
    if (focus && mobile) await js(`${el(focus)}.scrollIntoView({ block: 'center' })`);
    else await js("document.getElementById('tab-parts').scrollTop = 0");
    const overflow = await js(`[...document.querySelectorAll('html, #tab-parts, #parts-mode-bar, #pinout-section, #pinout-sheet, #pinout-table, .pinout-downloads')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className)`);
    assert.deepEqual(overflow, [], name);
    assert.ok(await js(`[...document.querySelectorAll('#pinout-map [data-pin]')].every(g => {
      const hit = g.querySelector('.pin-hit').getBoundingClientRect();
      return [...g.querySelectorAll('text')].every(t => {
        const r = t.getBoundingClientRect();
        return r.left >= hit.left - 1 && r.right <= hit.right + 1;
      });
    })`), 'Every diagram label fits its hit area');
    if (shotDir) {
      await cdp.waitFor(sessionId, "document.getElementById('toast').hidden");
      await sleep(180);
      await cdp.shot(sessionId, shotDir, `${device}-pinout-${name}.png`);
    }
  };
  const theme = () => js("import('./src/theme.js').then(m => m.currentTheme())");
  const original = await theme();
  const history = () => js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label), boardlab.state().proposal?.sha256])');
  await run('load_project');
  await press('[data-tab="parts"]');
  await press('#parts-mode-pinout');
  assert.deepEqual(await js("[...document.querySelectorAll('#pinout-ref option')].map(o=>o.value)"), ['J1', 'J2', 'U1', 'U2', 'U3']);
  await choose('J2');
  await press('#pinout-map [data-pin="1"]');
  const { selection, view_mode, view } = await run('get_selection');
  assert.deepEqual([view_mode, selection.kind, selection.ref, selection.pin, selection.location, view.highlight_net],
    ['schematic', 'symbol', 'J2', '2', [97, 29], 'SWDIO']);
  if (await theme() !== 'light') await press('#theme-btn');
  assert.equal(await centreX('schematic-canvas'), 97);
  assert.ok(Math.abs(await centreX('schematic-canvas', 30) - 97) <= 2.1, 'Zoom into the pin');
  await shot('swd-light');
  await press('#pinout-table [aria-label^="Go to U3.7 "]');
  assert.equal(await js(`${el('#pinout-ref')}.value`), 'U3');
  assert.equal((await run('get_selection')).selection.pin, '7');
  assert.equal((await run('get_board_state')).revision, 1);
  await run('compile_to_pcb');
  await run('set_view', { pads: false, front: false });
  await press('#pinout-table tr[data-pin="6"] strong');
  const picked = await run('get_selection');
  assert.equal(picked.view_mode, 'pcb');
  assert.deepEqual([picked.selection.kind, picked.selection.component, picked.selection.pin, picked.selection.point_mm],
    ['pad', 'U3', '7', [34.24, -4.95]]);
  assert.ok(picked.view.pads && picked.view.front && picked.view.highlight_net === 'SWDIO');
  assert.equal(await js(`${el('#pinout-table tr[data-pin="5"] td:last-child')}.innerText`), 'R3.1');
  await press('#theme-btn');
  assert.ok(Math.abs(await centreX('board-canvas') - 34.24) <= 0.04);
  assert.ok(Math.abs(await centreX('board-canvas', 30) - 34.24) < 1.7, 'Zoom into the pad');
  await shot('radio-dark');
  await press('#fab-btn');
  if (await js(`${el('#flip-btn')}.getAttribute('aria-pressed') === 'false'`)) await press('#flip-btn');
  await js(`${el('#pinout-map [data-pin="0"]')}.focus()`);
  await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
  assert.equal((await run('get_selection')).selection.pin, '1');
  assert.equal(await js(`${el('#flip-btn')}.getAttribute('aria-pressed')`), 'false');
  await press('#fab-btn');
  await run('route_board', { engine: 'wasm' });
  const before = await history();
  const sheet = await run('inspect_pinout');
  assert.equal(sheet.target, 'proposal');
  assert.deepEqual(sheet.shared_nets.find(g => g.net === 'SWDIO').pins, ['J2.2', 'U3.7']);
  await press('#pinout-map [data-pin="2"]');
  const tx = (await run('get_selection')).selection;
  assert.equal(tx.net, 'UART_HOST_RX');
  assert.deepEqual(tx.point_mm, [26.9, -8.81]);
  assert.equal(tx.id, await js("boardlab.state().proposal.inspect.pads.find(p => p.comp_ref === 'U3' && p.pin_name === '3').id"));
  await shot('preview');
  const downloadPath = path.join(profileDir, 'pinout-' + device);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  try {
    for (const ext of ['svg', 'csv']) {
      const file = path.join(downloadPath, 'zigbee_3_0_usb_dongle' + (ext === 'svg' ? '-u3' : '') + '-pinout.' + ext);
      await press('#dl-pinout-' + ext);
      for (let i = 0; i < 50 && !fs.statSync(file, { throwIfNoEntry: false })?.size; i++) await sleep(100);
      const data = fs.readFileSync(file, 'utf8');
      if (ext === 'svg') {
        assert.match(data, /Zigbee 3\.0 USB Dongle/);
        assert.match(data, /U3 · E18-MS1-PCB/);
        assert.match(data, /UART_HOST_RX/);
        assert.ok(await js(`new DOMParser().parseFromString(${JSON.stringify(data)}, 'image/svg+xml').documentElement.localName === 'svg'`));
      } else {
        assert.equal(data.trimEnd().split('\r\n').length, 41);
        assert.match(data, /U3,E18-MS1-PCB,7,SWDIO,bidirectional,SWDIO,Signal,F.Cu,34\.24,-4\.95\r\n/);
        assert.match(data, /J2,SWD 1x4,2,SWDIO/);
      }
    }
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  }
  assert.deepEqual(await history(), before);
  await run('discard_proposal');
  await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  await choose('J1');
  assert.equal(await js(`${el('#pinout-stale')}.hidden`), false);
  await run('set_view', { mode: 'pcb' });
  await press('#pinout-map [data-pin="3"]');
  assert.equal((await run('get_selection')).view_mode, 'schematic');
  assert.equal((await run('get_selection')).selection.net, 'GND');
  await run('undo');
  assert.equal(await js(`${el('#pinout-count')}.innerText`), '6 pins');
  // A list of passive peers has no links. Reopening must not duplicate it.
  await run('connect_pins', { net: 'CC1', pins: ['R2.1', 'R3.1', 'C1.1'] });
  const more = el('#pinout-table tr[data-pin="4"] details');
  for (const open of [true, false, true]) {
    await js(`new Promise(resolve => {
      const details = ${more};
      details.addEventListener('toggle', () => resolve(true), { once: true });
      details.open = ${open};
    })`);
    assert.equal(await js(`${more}.querySelectorAll('span').length`), 2);
  }
  await run('load_board', { demo: 'pic_programmer' });
  await press('#parts-mode-pinout');
  await choose('U1');
  await press('#pinout-map [data-pin="6"]');
  assert.equal((await run('get_selection')).view.highlight_net, '');
  assert.equal(await js(`${el('#pinout-table tr[data-pin="6"] strong')}.innerText`), 'NC');
  await press('#pinout-table tr[data-pin="4"] strong');
  const pic = (await run('inspect_pinout', { ref: 'U1' })).components[0].pins[4];
  assert.deepEqual([pic.name, pic.net], ['SDA', '/DATA-RB7']);
  assert.deepEqual((await run('get_selection')).selection.point_mm, pic.pads[0].point_mm);
  await shot('pic-dark');
  await press('#theme-btn');
  await shot('pic-light');
  await choose('U5');
  await press('#pinout-map [data-pin="11"]');
  assert.equal((await run('get_selection')).view.highlight_net, '/CLOCK-RB6');
  assert.equal(await js(`${el('#pinout-map [data-pin="11"] .pin-detail')}.textContent`), 'ICSPC/RB6 I/O');
  await shot('pic-u5', '#pinout-map [data-pin="11"]');
  if (await theme() !== original) await press('#theme-btn');
  console.log(`  ${device} Pinout passed on schematic, PCB, preview and imported PIC, including SVG & CSV`);
}

/** Exercise interactive Assemble (iBOM) checklist: grouping, side filter, multi-highlight in 2D/Fab/3D, persistence and reset. */
async function checkAssemble(cdp, sessionId, shotDir, mobile, { shared = false, checkReload = false } = {}) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const press = selector => (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, selector);
  const canvasHash = (id = 'board-canvas') => js(`(() => {
    const el = document.getElementById('${id}');
    const ctx = new OffscreenCanvas(el.width, el.height).getContext('2d');
    ctx.drawImage(el, 0, 0);
    const d = ctx.getImageData(0, 0, el.width, el.height).data;
    let h = 2166136261;
    for (let i = 0; i < d.length; i += 47) h = Math.imul(h ^ d[i], 16777619) >>> 0;
    return h;
  })()`);
  const noOverflow = () => js(`(() => {
    const els = [...document.querySelectorAll('html, #tab-parts, #parts-mode-bar, #assemble-section, #assemble-section .section-card, .assemble-side-filters, .assemble-group, .assemble-ref-list')];
    return els.filter(el => el.checkVisibility() && el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className);
  })()`);

  // 1) Compiled Zigbee schematic project
  await run('load_project');
  await run('compile_to_pcb');
  const histBefore = await js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label)])');

  await js("document.querySelector('[data-tab=\"parts\"]').click(); document.getElementById('tab-parts').scrollTop = 0");
  assert.equal(await js("document.getElementById('parts-mode-bar').hidden"), false, 'Mode bar shown on compiled project');
  assert.equal(await js("document.getElementById('parts-mode-bom').getAttribute('aria-pressed')"), 'true');
  assert.equal(await js("document.getElementById('assemble-section').hidden"), true);
  assert.equal(await js("document.getElementById('assemble-tab-progress').innerText"), '0/12');

  await press("document.getElementById('parts-mode-assemble')");
  assert.equal(await js("document.getElementById('assemble-section').hidden"), false);
  assert.equal(await js("document.getElementById('parts-project-content').hidden"), true);
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '0 / 12 placed (0%)');
  assert.equal(await js("document.getElementById('assemble-group-count').innerText"), '10 groups');
  assert.equal(await js("document.getElementById('assemble-reset-btn').disabled"), true);
  assert.deepEqual(await noOverflow(), [], `${device} Zigbee assemble overflow`);
  if (shared) {
    assert.equal(await js("document.getElementById('assemble-storage-note').hidden"), false);
    assert.equal(await js("document.querySelector('#assemble-storage-note a')?.href"), 'https://boardlab.vibedit.app/');
  } else {
    assert.equal(await js("document.getElementById('assemble-storage-note').hidden"), true);
  }

  // Locate R1, R2 group button
  const rGroupSel = "[...document.querySelectorAll('.assemble-group-btn')].find(b => b.innerText.includes('R1, R2'))";
  assert.ok(await js(`Boolean(${rGroupSel})`), 'R1, R2 group present');

  // 2D CAD multi-highlight
  const cadBefore = await canvasHash('board-canvas');
  await js(`${rGroupSel}.scrollIntoView({ block: 'center' })`);
  await press(rGroupSel);
  assert.equal(await js(`${rGroupSel}.getAttribute('aria-pressed')`), 'true');
  const cadAfter = await canvasHash('board-canvas');
  assert.notEqual(cadAfter, cadBefore, `${device} 2D CAD canvas must highlight R1, R2`);
  await cdp.shot(sessionId, shotDir, `${device}-assemble-zigbee-2d.png`);

  // Fab multi-highlight
  await press("document.getElementById('fab-btn')");
  assert.equal(await js("document.getElementById('fab-btn').getAttribute('aria-pressed')"), 'true');
  const fabWithHl = await canvasHash('board-canvas');
  await cdp.shot(sessionId, shotDir, `${device}-assemble-zigbee-fab.png`);
  await press(rGroupSel); // deselect
  const fabNoHl = await canvasHash('board-canvas');
  assert.notEqual(fabWithHl, fabNoHl, `${device} Fab canvas must toggle R1, R2 highlight`);
  await press(rGroupSel); // reselect for 3D check

  // 3D multi-highlight + placed state
  await press("document.getElementById('pcb-3d-btn')");
  await cdp.waitFor(sessionId, "!document.getElementById('board-3d-canvas').hidden && document.getElementById('board-3d-canvas').width > 10", 5_000);
  await sleep(80);
  const glWithHl = await canvasHash('board-3d-canvas');
  await press(rGroupSel); // deselect in 3D
  await sleep(60);
  const glNoHl = await canvasHash('board-3d-canvas');
  assert.notEqual(glWithHl, glNoHl, `${device} 3D canvas must toggle R1, R2 group highlight`);

  // Check off individual R1 -> indeterminate group + 3D green tint
  const r1Chk = "document.querySelector('[data-assemble-ref-check=\"R1\"]')";
  await js(`${r1Chk}.scrollIntoView({ block: 'center' }); ${r1Chk}.click()`);
  await sleep(60);
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '1 / 12 placed (8%)');
  assert.equal(await js("document.getElementById('assemble-tab-progress').innerText"), '1/12');
  assert.equal(await js(`${rGroupSel}.closest('.assemble-group').querySelector('.assemble-group-chk').indeterminate`), true);
  const glWithR1Placed = await canvasHash('board-3d-canvas');
  assert.notEqual(glWithR1Placed, glNoHl, `${device} 3D canvas must show placed tint for R1`);

  // Check off full R1, R2 group
  const rGroupChk = `${rGroupSel}.closest('.assemble-group').querySelector('.assemble-group-chk')`;
  await js(`${rGroupChk}.click()`);
  await sleep(60);
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '2 / 12 placed (17%)');
  assert.equal(await js(`${rGroupChk}.checked`), true);
  assert.equal(await js(`${rGroupChk}.indeterminate`), false);
  assert.equal(await js(`${rGroupSel}.closest('.assemble-group').classList.contains('is-done')`), true);
  assert.equal(await js("document.getElementById('assemble-reset-btn').disabled"), false);
  await cdp.shot(sessionId, shotDir, `${device}-assemble-zigbee-3d.png`);

  // Exit 3D and Fab
  await press("document.getElementById('pcb-3d-btn')");
  await press("document.getElementById('fab-btn')");

  // Verify storage persistence rule (typed ref|side|mpn|value|package tokens)
  const storedRaw = await js(`localStorage.getItem('boardlab.assemble' + (new URLSearchParams(location.search).has('test') ? '.test' : ''))`);
  if (shared) {
    assert.equal(storedRaw, null, 'Shared origin must not write assemble checklist to localStorage');
  } else {
    const parsed = JSON.parse(storedRaw || '{}');
    assert.deepEqual(parsed['project:zigbee-dongle'], [
      'R1|Top|0805w8f5101t5e|5.1k|0805',
      'R2|Top|0805w8f5101t5e|5.1k|0805',
    ]);
  }

  // Schematic mode must not display PCB Assemble group in selection pill
  await run('set_view', { mode: 'schematic' });
  assert.equal(await js("document.getElementById('selection-label').innerText.includes('Assemble ·')"), false);
  await run('set_view', { mode: 'pcb' });

  if (checkReload && !shared) {
    await cdp.send('Page.reload', {}, sessionId);
    await cdp.waitFor(sessionId, 'window.boardlab?.state().history[0]?.project', 20_000);
    await run('load_project');
    await run('compile_to_pcb');
    await js("document.querySelector('[data-tab=\"parts\"]').click(); document.getElementById('tab-parts').scrollTop = 0");
    await press("document.getElementById('parts-mode-assemble')");
    assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '2 / 12 placed (17%)', 'Placed refs must survive page reload');
  }

  // Reset checklist leaves board & revision history untouched
  await js("document.getElementById('tab-parts').scrollTop = 0");
  await press("document.getElementById('assemble-reset-btn')");
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '0 / 12 placed (0%)');
  assert.equal(await js("document.getElementById('assemble-reset-btn').disabled"), true);
  if (!checkReload) {
    assert.deepEqual(await js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label)])'), histBefore,
      'Assemble interactions and reset must leave revision history untouched');
  }

  // USB-C -> USB-A swap must NOT mark the new USB-A J1 as placed, while keeping unchanged C1
  const j1Chk = "[...document.querySelectorAll('.assemble-group-btn')].find(b => b.innerText.includes('J1')).closest('.assemble-group').querySelector('.assemble-group-chk')";
  const c1Chk = "document.querySelector('[data-assemble-ref-check=\"C1\"]')";
  await js(`${j1Chk}.scrollIntoView({ block: 'center' }); ${j1Chk}.click(); ${c1Chk}.scrollIntoView({ block: 'center' }); ${c1Chk}.click()`);
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '2 / 12 placed (17%)');
  await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  await run('compile_to_pcb');
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '1 / 10 placed (10%)',
    'New USB-A J1 must be unchecked while unchanged C1 stays placed');
  assert.equal(await js(`${j1Chk}.checked`), false, 'USB-A J1 checkbox must be unchecked');
  await js("document.getElementById('tab-parts').scrollTop = 0");
  await press("document.getElementById('assemble-reset-btn')");
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '0 / 10 placed (0%)');

  // 2) Imported KiCad board (ecc83): Assemble opens immediately, omits mounting holes
  await run('load_board', { demo: 'ecc83' });
  await js("document.querySelector('[data-tab=\"parts\"]').click()");
  assert.equal(await js("document.getElementById('parts-mode-bom').hidden"), true);
  assert.equal(await js("document.getElementById('parts-mode-assemble').getAttribute('aria-pressed')"), 'true');
  assert.equal(await js("document.getElementById('assemble-section').hidden"), false);
  assert.equal(await js("document.getElementById('parts-empty-card').hidden"), false);
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '0 / 11 placed (0%)');
  assert.equal(await js("[...document.querySelectorAll('.assemble-group-refs')].some(el => /\\bP[5-8]\\b/.test(el.innerText))"), false, 'Mounting holes omitted');
  assert.deepEqual(await noOverflow(), [], `${device} ecc83 assemble overflow`);
  const eccRGroup = "[...document.querySelectorAll('.assemble-group-btn')].find(b => b.innerText.includes('R1, R2'))";
  await js(`${eccRGroup}.scrollIntoView({ block: 'center' })`);
  await press(eccRGroup);
  await js(`${eccRGroup}.closest('.assemble-group').querySelector('.assemble-group-chk').click()`);
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '2 / 11 placed (18%)');
  await cdp.shot(sessionId, shotDir, `${device}-assemble-ecc83.png`);
  await js("document.getElementById('tab-parts').scrollTop = 0");
  await press("document.getElementById('assemble-reset-btn')");
  assert.equal(await js("document.getElementById('assemble-progress-text').innerText"), '0 / 11 placed (0%)');

  // 3) Side filter + auto-flip to Bottom on sonde_xilinx (J2 is Bottom)
  await run('load_board', { demo: 'sonde_xilinx' });
  await js("document.querySelector('[data-tab=\"parts\"]').click()");
  await press("document.getElementById('fab-btn')");
  if (await js("document.getElementById('flip-btn').getAttribute('aria-pressed') === 'true'")) {
    await press("document.getElementById('flip-btn')");
  }
  await press("document.querySelector('[data-assemble-side=\"Bottom\"]')");
  assert.equal(await js("document.getElementById('assemble-group-count').innerText"), '1 group');
  const j2Btn = "[...document.querySelectorAll('.assemble-group-btn')].find(b => b.innerText.includes('J2'))";
  assert.ok(await js(`Boolean(${j2Btn})`), 'Bottom filter shows J2');
  await press(j2Btn);
  assert.equal(await js("document.getElementById('flip-btn').getAttribute('aria-pressed')"), 'true', 'Selecting Bottom group auto-flips to Bottom view');
  assert.ok(await js("document.getElementById('board-caption').innerText.includes('Bottom view')"));
  await cdp.shot(sessionId, shotDir, `${device}-assemble-sonde-bottom-fab.png`);

  // 3D manual orbit to Bottom + clicking Bottom group J2 must stay on Bottom (not flip back to Top)
  await press(j2Btn); // deselect J2
  await press("document.getElementById('flip-btn')"); // back to Top
  await press("document.getElementById('pcb-3d-btn')");
  await cdp.waitFor(sessionId, "!document.getElementById('board-3d-canvas').hidden && document.getElementById('board-3d-canvas').width > 10", 5_000);
  const c3d = await js(`(() => { const r = document.getElementById('board-3d-canvas').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height }; })()`);
  if (mobile) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: c3d.x, y: c3d.y, id: 1 }] }, sessionId);
    for (let i = 1; i <= 12; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: c3d.x, y: c3d.y - i * 18, id: 1 }] }, sessionId);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
  } else {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c3d.x, y: c3d.y, button: 'left', clickCount: 1 }, sessionId);
    for (let i = 1; i <= 12; i++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c3d.x, y: c3d.y - i * 18, buttons: 1 }, sessionId);
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c3d.x, y: c3d.y - 216, button: 'left', clickCount: 1 }, sessionId);
  }
  await cdp.waitFor(sessionId, "document.getElementById('board-caption').innerText.includes('Bottom view')", 3_000);
  await press(j2Btn); // select J2 (Bottom) while already manually orbited to Bottom
  await sleep(120);
  assert.ok(await js("document.getElementById('board-caption').innerText.includes('Bottom view')"),
    'Selecting Bottom J2 while manually orbited to Bottom in 3D must stay on Bottom view');
  await press("document.getElementById('pcb-3d-btn')");

  await press("document.querySelector('[data-assemble-side=\"All\"]')");
  await press("document.getElementById('fab-btn')");
  if (await js("document.getElementById('flip-btn').getAttribute('aria-pressed') === 'true'")) {
    await press("document.getElementById('flip-btn')");
  }
  console.log(`  ${device} Assemble: Zigbee (2D/Fab/3D/persist/reset), ECC83 and Sonde Xilinx Bottom auto-flip passed`);
}

/** Export → Fab drawing: preview, choices, enlarged view, SVG download, MCP, proposals and a stale PCB. */
async function checkFabDrawing(cdp, sessionId, shotDir, mobile, { profileDir }) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const id = name => `document.getElementById('fab-drawing-${name}')`;
  const download = "document.getElementById('dl-fab-drawing-btn')";
  const press = async selector => {
    await js(`${selector}.scrollIntoView({ block: 'center' })`);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, selector);
    await sleep(80);
  };
  const open = async () => {
    await js(`document.querySelector('[data-tab="export"]').click(); ${id('card')}.scrollIntoView({ block: 'start' })`);
    await sleep(60);
  };
  const choose = (name, value) => js(`(() => { const s = ${id(name)}; s.value = '${value}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  // The preview is an image, so read its source. A parser error would show in the root element.
  const drawing = async () => {
    await js(`${id('preview')}.decode()`);
    return js(`(() => {
      const img = ${id('preview')};
      const doc = new DOMParser().parseFromString(decodeURIComponent(img.src.slice(img.src.indexOf(',') + 1)), 'image/svg+xml');
      return { root: doc.documentElement.nodeName, errors: doc.querySelectorAll('parsererror').length, holes: doc.querySelectorAll('use').length,
        texts: [...doc.querySelectorAll('text')].map(t => t.textContent), alt: img.alt, width: img.naturalWidth, shown: img.clientWidth, height: img.clientHeight };
    })()`);
  };
  const noOverflow = async () => assert.deepEqual(await js(`[...document.querySelectorAll('html, #tab-export, #fab-drawing-card, #fab-drawing-card *')]
    .filter(el => el.checkVisibility() && el.tagName !== 'SELECT' && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline')
    .map(el => el.id || el.className || el.tagName)`), [], `${device} Fab drawing overflow`);
  const shot = name => cdp.shot(sessionId, shotDir, `${device}-fab-drawing-${name}.png`);
  const downloadPath = path.join(profileDir, `fab-drawing-${device}`);
  fs.mkdirSync(downloadPath, { recursive: true });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  const save = async name => {
    const file = path.join(downloadPath, name);
    fs.rmSync(file, { force: true });
    await press(download);
    for (let i = 0; i < 100 && !fs.existsSync(file); i++) await sleep(100);
    await sleep(100);
    return fs.readFileSync(file, 'utf8');
  };

  try {
    // 1) Before a PCB exists the card says what to do.
    await run('load_project');
    await open();
    assert.equal(await js(`${id('sheet')}.hidden && ${download}.disabled`), true);
    assert.match(await js(`${id('hint')}.innerText`), /Compile or open a PCB/);

    // 2) The routed dongle, its choices and its file.
    await run('compile_to_pcb');
    await run('route_board', { engine: 'wasm', max_passes: 40 });
    await open();
    assert.equal((await drawing()).holes, 10, 'the drawing follows the approved PCB, not the proposal');
    await run('apply_proposal', { base_revision: 2 });
    await open();
    let seen = await drawing();
    assert.deepEqual([seen.root, seen.errors, seen.holes], ['svg', 0, 18]);
    assert.ok(seen.width > 1000 && Math.abs(seen.shown / seen.height - 297 / 210) < 0.02, JSON.stringify(seen));
    for (const word of ['Zigbee 3.0 USB Dongle', '52.00 mm', '24.00 mm', 'DRILL TABLE', 'LAYER STACKUP', '0.40', '0.95', 'Green*', 'ENIG*']) {
      assert.ok(seen.texts.includes(word), `${device}: ${word} in ${seen.texts.join(' | ')}`);
    }
    assert.match(seen.alt, /52 × 24 mm, 18 holes, 2 copper layers/);
    assert.equal(await js(`${id('mask')}.selectedOptions[0].text`), 'Green (default)');
    await noOverflow();
    await shot('zigbee');
    await press("document.getElementById('theme-btn')");
    await open();
    await shot('zigbee-dark');
    await press("document.getElementById('theme-btn')");
    await open();
    const history = await js('boardlab.state().history.length');
    await choose('mask', 'Blue');
    await choose('finish', 'HASL lead-free');
    seen = await drawing();
    assert.ok(seen.texts.includes('Blue') && seen.texts.includes('HASL lead-free') && !seen.texts.includes('ENIG*'));
    const svg = await save('zigbee-dongle-fab-drawing.svg');
    assert.equal(svg, await js(`decodeURIComponent(${id('preview')}.src.replace(/^[^,]*,/, ''))`));
    const reply = await run('fab_drawing', { solder_mask: 'Blue', surface_finish: 'HASL lead-free' });
    assert.equal(reply.svg, svg);
    assert.deepEqual(
      [reply.width_mm, reply.height_mm, reply.drill_table.map(g => [g.symbol, g.diameter_mm, g.count])],
      [52, 24, [['A', 0.35, 5], ['B', 0.4, 3], ['C', 0.6, 2], ['D', 0.6, 2], ['E', 0.65, 2], ['F', 0.95, 4]]]
    );
    assert.equal(await js('boardlab.state().history.length'), history);

    // 3) Enlarged: zoom keeps the middle, and Esc closes.
    await press(id('open'));
    await js(`${id('large')}.decode()`);
    const pane = () => js(`(() => { const p = ${id('pane')}, i = ${id('large')}; return {
      page: document.documentElement.scrollWidth <= innerWidth, width: i.clientWidth, view: p.clientWidth, height: p.clientHeight, full: i.clientHeight,
      x: (p.scrollLeft + p.clientWidth / 2) / i.clientWidth, y: (p.scrollTop + p.clientHeight / 2) / i.clientHeight }; })()`);
    let zoomed = await pane();
    assert.ok(zoomed.page && zoomed.width === zoomed.view && zoomed.height > 150 && zoomed.full <= zoomed.height + 1, JSON.stringify(zoomed));
    await shot('enlarged');
    await press("document.querySelector('#fab-drawing-zoom [data-zoom=\"4\"]')");
    zoomed = await pane();
    assert.ok(zoomed.page && Math.abs(zoomed.width - 4 * zoomed.view) <= 4 && Math.abs(zoomed.x - 0.5) < 0.02, JSON.stringify(zoomed));
    await shot('zoomed');
    // An agent changes the board behind the dialog. The view follows, and a long title leaves room for Close.
    await run('load_board', { demo: 'ecc83' });
    assert.equal(await js(`${id('large')}.src === ${id('preview')}.src`), true);
    assert.equal(await js("document.getElementById('modal-title').textContent"), 'Fab drawing · ecc83');
    await js("document.getElementById('modal-title').textContent = 'Fab drawing · ' + 'MainBoard_Industrial_Controller_RevC_'.repeat(6)");
    assert.ok(await js(`(() => {
      const box = id => document.getElementById(id).getBoundingClientRect();
      return box('modal-close').right <= box('modal-dialog').right - 8 && box('fab-drawing-pane').height > 120;
    })()`), 'a long title must not push Close or the drawing away');
    await cdp.press(sessionId, 'Escape', 'Escape', 27);
    assert.equal(await js("document.getElementById('modal-backdrop').hidden"), true);
    await run('load_project');
    await run('compile_to_pcb');

    // 4) A schematic change blocks the drawing until the PCB is compiled again.
    await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
    await open();
    assert.equal(await js(`${id('sheet')}.hidden && ${download}.disabled`), true);
    assert.match(await js(`${id('hint')}.innerText`), /Recompile/);
    await run('undo');

    // 5) KiCad demos. A new board starts from its own mask and finish.
    for (const [demo, holes, words, finish] of [
      ['ecc83', 33, ['52.07 mm', '46.355 mm', '1.51 mm'], 'ENIG (default)'],
      ['sonde_xilinx', 74, ['80.40 mm', '43.18 mm', 'Immersion tin'], 'Immersion tin (board file)'],
      ['pic_programmer', 245, ['160.02 mm', '99.06 mm', 'SERIAL PIC PROGRAMMER'], 'ENIG (default)'],
    ]) {
      await run('load_board', { demo });
      await open();
      seen = await drawing();
      assert.deepEqual([seen.errors, seen.holes], [0, holes], demo);
      for (const word of words) assert.ok(seen.texts.includes(word), `${demo}: ${word}`);
      assert.deepEqual(await js(`[${id('mask')}.value, ${id('finish')}.value, ${id('finish')}.selectedOptions[0].text]`), ['', '', finish]);
      await noOverflow();
      await shot(demo);
      if (demo !== 'sonde_xilinx') assert.match(await save(`${demo}-fab-drawing.svg`), /^<svg /);
    }
    assert.doesNotMatch(await js(`${id('warnings')}.innerText`), /leaves out|Excellon|Gerber/);
    await run('load_board', { demo: 'sonde_xilinx-dsn' });
    await open();
    assert.match(await js(`${id('warnings')}.innerText`), /DSN lacks reliable hole sizes/);
    await run('load_project');
    console.log(`  ${device} Fab drawing: Zigbee, ECC83, Sonde Xilinx, PIC Programmer, choices, zoom, SVG download and MCP passed`);
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  }
}

/** Checks → Copper balance: a routed dongle, ground on one side, Undo, a stale PCB, themes and MCP. */
async function checkCopperBalance(cdp, sessionId, shotDir, mobile) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const id = name => `document.getElementById('${name}')`;
  const text = name => js(`${id(name)}.innerText`);
  const open = async () => {
    await js(`document.querySelector('[data-tab="checks"]').click(); ${id('copper-balance-card')}.scrollIntoView({ block: 'start' })`);
    await sleep(80);
  };
  const press = async selector => {
    await js(`${selector}.scrollIntoView({ block: 'center' })`);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, selector);
    await sleep(80);
  };
  const noOverflow = async () => assert.deepEqual(await js(`[...document.querySelectorAll('html, #tab-checks, #copper-balance-card, #copper-balance-card *')]
    .filter(el => el.checkVisibility() && !el.closest('svg') && getComputedStyle(el).display !== 'inline' && el.scrollWidth > el.clientWidth + 1)
    .map(el => el.id || el.className || el.tagName)`), [], `${device} Copper balance overflow`);
  const shot = name => cdp.shot(sessionId, shotDir, `${device}-copper-balance-${name}.png`);
  // Everything on screen agrees with the reply an agent gets.
  const agrees = async () => {
    const reply = await run('copper_balance');
    const seen = await js(`({
      status: ${id('balance-status')}.className, pill: ${id('balance-status')}.innerText,
      layers: [...document.querySelectorAll('#balance-layers li')].map(li => [li.querySelector('.balance-head').innerText, parseFloat(li.querySelector('.balance-bar span').style.width)]),
      maps: [...document.querySelectorAll('#balance-maps figure')].map(f => ({ name: f.innerText.trim(), tiles: [...f.querySelectorAll('rect')].map(r => Number(r.getAttribute('fill-opacity'))), box: f.querySelector('svg').getBoundingClientRect().toJSON() })),
      totals: ${id('balance-totals')}.innerText, warnings: [...${id('balance-warnings')}.children].map(li => li.textContent),
    })`);
    assert.equal(seen.status, reply.status);
    assert.ok(seen.pill.includes(`${reply.difference_pp.toFixed(1)} pp`), seen.pill);
    assert.deepEqual(seen.layers.map(l => l[1]), reply.layers.map(l => l.coverage_pct));
    reply.layers.forEach((l, i) => assert.ok(seen.layers[i][0].includes(l.layer) && seen.layers[i][0].includes(`${l.coverage_pct.toFixed(1)}%`), seen.layers[i][0]));
    assert.deepEqual(seen.maps.map(m => [m.name, m.tiles]), reply.layers.map(l => [l.layer, l.coverage_map.flat().filter(v => v !== null)]));
    for (const { box } of seen.maps) assert.ok(box.width > 100 && box.height > 40, JSON.stringify(box));
    if (seen.maps.length === 2) assert.equal(seen.maps[0].box.top, seen.maps[1].box.top, 'maps stand side by side');
    assert.ok(seen.totals.includes(`${reply.totals.trace_length_mm.toFixed(1)} mm`), seen.totals);
    assert.deepEqual(seen.warnings, reply.warnings);
    await noOverflow();
    return reply;
  };

  // 1) Hidden without a PCB, folded below the DFM preflight.
  await run('load_project');
  await open();
  assert.equal(await js(`${id('copper-balance-card')}.hidden`), !(await js('Boolean(boardlab.state().history[0].inspect)')));
  await run('compile_to_pcb');
  await open();
  assert.deepEqual(await js(`[${id('copper-balance-card')}.hidden, ${id('copper-balance-card')}.open, ${id('copper-balance-card')}.previousElementSibling.id]`), [false, false, 'dfm-card']);
  assert.match(await text('balance-status'), /^Balanced · \d/);
  await press("document.querySelector('#copper-balance-card > summary')");
  const unrouted = await agrees();
  assert.equal(unrouted.totals.trace_length_mm, 0);

  // 2) A preview, Apply and Undo.
  await run('route_board', { engine: 'wasm', max_passes: 20 });
  await open();
  assert.match(await text('balance-basis'), /proposal in view/);
  const preview = await agrees();
  assert.ok(preview.target === 'proposal' && preview.totals.trace_length_mm > 50);
  await run('apply_proposal', { base_revision: preview.revision });
  await open();
  assert.deepEqual((await agrees()).layers, preview.layers);
  assert.match(await text('balance-basis'), /approved Revision/);
  await shot('zigbee');
  await run('undo');
  await open();
  assert.deepEqual((await agrees()).layers, unrouted.layers);

  // 3) A schematic change leaves the previous PCB.
  await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  await open();
  assert.match(await text('balance-basis'), /Previous PCB\. Recompile/);

  // 4) Ground on one side only, in both themes.
  for (const demo of ['ecc83', 'sonde_xilinx', 'pic_programmer', 'ecc83-dsn']) {
    await run('load_board', { demo });
    await open();
    const reply = await agrees();
    assert.equal(reply.status, 'high', demo);
    assert.match(await text('balance-status'), /^High imbalance · \d/);
    assert.match(await text('balance-summary'), /Consider a copper pour or thieving on (F\.Cu|top_cu)/);
    assert.match(await text('balance-layers'), /pour estimated/);
    await shot(demo);
    if (demo === 'ecc83') {
      await press("document.getElementById('theme-btn')");
      await open();
      await shot('ecc83-other-theme');
      await js(`${id('balance-maps')}.scrollIntoView({ block: 'center' })`);
      await shot('ecc83-other-theme-maps');
      await press("document.getElementById('theme-btn')");
    }
  }
  if (mobile) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile: true }, sessionId);
    await open();
    await noOverflow();
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId);
  }
  await js(`${id('copper-balance-card')}.open = false`);
  await run('load_project');
  console.log(`  ${device} Copper balance: Zigbee preview, Apply and Undo, ECC83, Sonde Xilinx, PIC Programmer, DSN, themes and MCP passed`);
}

/** Export → Panelization: fit, presets, layout, warnings, enlarged view, SVG download, MCP and a stale PCB. */
async function checkPanel(cdp, sessionId, shotDir, mobile, { profileDir }) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const id = name => `document.getElementById('panel-${name}')`;
  const download = "document.getElementById('dl-panel-btn')";
  const press = async selector => {
    await js(`${selector}.scrollIntoView({ block: 'center' })`);
    await (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, selector);
    await sleep(80);
  };
  const open = async () => {
    await js(`document.querySelector('[data-tab="export"]').click(); ${id('card')}.scrollIntoView({ block: 'start' })`);
    await sleep(60);
  };
  const type = (name, value) => js(`(() => { const s = ${id(name)}; s.value = '${value}'; s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const preset = text => `[...${id('presets')}.children].find(b => b.textContent === '${text}')`;
  const separation = value => `document.querySelector('#panel-separation [data-separation="${value}"]')`;
  const figures = () => js(`['boards', 'size', 'use'].map(k => document.getElementById('panel-' + k).textContent)`);
  const warnings = () => js(`${id('warnings')}.hidden ? '' : ${id('warnings')}.innerText`);
  const pressed = () => js(`[...document.querySelectorAll('#panel-card [aria-pressed="true"]')].map(b => b.textContent)`);
  // The plan is an image, so read its source.
  const plan = async () => {
    await js(`${id('preview')}.decode()`);
    return js(`(() => {
      const img = ${id('preview')};
      const doc = new DOMParser().parseFromString(decodeURIComponent(img.src.slice(img.src.indexOf(',') + 1)), 'image/svg+xml');
      return { root: doc.documentElement.nodeName, errors: doc.querySelectorAll('parsererror').length, cut: Boolean(doc.getElementById('v-score')),
        texts: [...doc.querySelectorAll('text')].map(t => t.textContent), alt: img.alt, width: img.naturalWidth, ratio: img.clientWidth / img.clientHeight };
    })()`);
  };
  const noOverflow = async () => assert.deepEqual(await js(`[...document.querySelectorAll('html, #tab-export, #panel-card, #panel-card *')]
    .filter(el => el.checkVisibility() && !['SELECT', 'INPUT'].includes(el.tagName) && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline')
    .map(el => el.id || el.className || el.tagName)`), [], `${device} Panelization overflow`);
  const shot = name => cdp.shot(sessionId, shotDir, `${device}-panel-${name}.png`);
  const downloadPath = path.join(profileDir, `panel-${device}`);
  fs.mkdirSync(downloadPath, { recursive: true });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });

  try {
    // 1) Folded below the Fab drawing, and disabled before a PCB exists.
    await run('load_project');
    await open();
    assert.deepEqual(await js(`[${id('card')}.open, ${id('card')}.previousElementSibling.id]`), [false, 'fab-drawing-card']);
    await press("document.querySelector('#panel-card > summary')");
    assert.deepEqual(await js(`[${id('card')}.open, ${id('form')}.disabled, ${download}.disabled, ${id('sheet')}.hidden]`), [true, true, true, true]);
    assert.match(await js(`${id('hint')}.innerText`), /Compile or open a PCB/);
    await shot('empty');

    // 2) The dongle in the 100 × 100 mm panel.
    await run('compile_to_pcb');
    await open();
    assert.deepEqual(await figures(), ['4 (1 × 4)', '52 × 96', '100%']);
    assert.deepEqual(await pressed(), ['Fit 100×100', 'V-score']);
    assert.match(await warnings(), /at least 70 × 70 mm/);
    let seen = await plan();
    assert.deepEqual([seen.root, seen.errors, seen.cut], ['svg', 0, true]);
    assert.ok(seen.width > 1000 && Math.abs(seen.ratio - 297 / 210) < 0.02, JSON.stringify(seen));
    for (const word of ['Zigbee 3.0 USB Dongle', '52.00 mm', '96.00 mm', '24.00', 'V-score, no gap']) assert.ok(seen.texts.includes(word), word);
    await noOverflow();
    await shot('zigbee');
    const history = await js('boardlab.state().history.length');

    // 3) Presets and choices.
    await press(preset('2×3'));
    assert.deepEqual(await figures(), ['6 (2 × 3)', '104 × 72', '100%']);
    assert.match(await warnings(), /over 100 × 100 mm/);
    assert.match(await warnings(), /J1 extends/);
    await press(separation('mouse-bites'));
    await js(`(() => { const s = ${id('rails')}; s.value = 'sides'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.deepEqual(await figures(), ['6 (2 × 3)', '120 × 76', '82.1%']);
    assert.deepEqual(await pressed(), ['2×3', 'Mouse-bites']);
    assert.doesNotMatch(await warnings(), /J1/);
    seen = await plan();
    assert.ok(!seen.cut && seen.texts.some(t => t.startsWith('Tab with mouse-bites')));
    await shot('mouse-bites');
    await press("document.getElementById('theme-btn')");
    await open();
    await shot('dark');
    await press("document.getElementById('theme-btn')");
    await open();
    await press(id('rotate'));
    assert.deepEqual(await figures(), ['6 (2 × 3)', '64 × 160', '73.1%']);
    await type('cols', '');
    assert.deepEqual(await js(`[${id('sheet')}.hidden, ${download}.disabled, ${id('error')}.innerText]`), [true, true, 'Enter whole numbers from 1 to 50 for Cols and Rows.']);
    await type('cols', '3');
    await type('rows', '1');
    assert.deepEqual((await figures())[0], '3 (3 × 1)');
    assert.equal(await js(`${id('error')}.hidden`), true);
    await press(preset('Fit 100×100'));
    assert.deepEqual(await figures(), ['3 (3 × 1)', '90 × 52', '80%']);

    // 4) The file is the plan on screen, and an agent gets the same.
    const file = path.join(downloadPath, 'zigbee-dongle-panel-3x1.svg');
    fs.rmSync(file, { force: true });
    await press(download);
    for (let i = 0; i < 100 && !fs.existsSync(file); i++) await sleep(100);
    await sleep(100);
    const svg = fs.readFileSync(file, 'utf8');
    assert.equal(svg, await js(`decodeURIComponent(${id('preview')}.src.replace(/^[^,]*,/, ''))`));
    const reply = await run('plan_panel', { fit_mm: 100, separation: 'mouse-bites', rail_mm: 5 });
    assert.equal(reply.svg, svg);
    assert.deepEqual([reply.boards, reply.width_mm, reply.height_mm, reply.tooling_holes_mm.length], [3, 90, 52, 4]);
    assert.equal(await js('boardlab.state().history.length'), history);

    // 5) Enlarged. The view follows a board an agent opens, and the choices start over with it.
    await press(id('open'));
    await js(`${id('large')}.decode()`);
    await shot('enlarged');
    await press("document.querySelector('#panel-zoom [data-zoom=\"4\"]')");
    assert.ok(await js(`Math.abs(${id('large')}.clientWidth - 4 * ${id('pane')}.clientWidth) <= 4 && document.documentElement.scrollWidth <= innerWidth`));
    await run('load_board', { demo: 'ecc83' });
    assert.equal(await js(`${id('large')}.src === ${id('preview')}.src && document.getElementById('modal-title').textContent`), 'Panel plan · ecc83');
    await cdp.press(sessionId, 'Escape', 'Escape', 27);
    assert.equal(await js("document.getElementById('modal-backdrop').hidden"), true);

    // 6) KiCad demos, one of them too large, and a DSN.
    for (const [demo, wanted, words] of [
      ['ecc83', ['2 (1 × 2)', '52.07 × 92.71', '100%'], /70 × 70 mm/],
      ['sonde_xilinx', ['2 (1 × 2)', '80.4 × 86.36', '100%'], /^(|The board has text or drawings on copper.*)$/],
      ['pic_programmer', ['1 (1 × 1)', '160.02 × 99.06', '100%'], /Not even one board fits/],
      ['sonde_xilinx-dsn', ['2 (1 × 2)', '80.4 × 86.36', '100%'], /^$/],
    ]) {
      await run('load_board', { demo });
      await open();
      assert.deepEqual(await figures(), wanted, demo);
      assert.match(await warnings(), words, demo);
      assert.deepEqual(await pressed(), ['Fit 100×100', 'V-score']);
      await noOverflow();
      await shot(demo);
    }

    // 7) A schematic change blocks the plan until the PCB is compiled again.
    await run('load_project');
    await run('compile_to_pcb');
    await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
    await open();
    assert.deepEqual(await js(`[${id('form')}.disabled, ${id('sheet')}.hidden, ${download}.disabled]`), [true, true, true]);
    assert.match(await js(`${id('hint')}.innerText`), /Recompile/);
    if (mobile) {
      await run('undo');
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 2, mobile: true }, sessionId);
      await open();
      await noOverflow();
      await shot('landscape');
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId);
    }
    await js(`${id('card')}.open = false`);
    await run('load_project');
    console.log(`  ${device} Panelization: Zigbee, ECC83, Sonde Xilinx, PIC Programmer, fit, presets, zoom, SVG download and MCP passed`);
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  }
}

/** Exercise Drills table & hole map: grouping, 2D/Fab/3D highlight, Esc/Clear, Drill CSV download, and NPTH on PIC Programmer. */
async function checkDrills(cdp, sessionId, shotDir, mobile, profileDir) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const press = selector => (mobile ? cdp.tap : cdp.click).call(cdp, sessionId, selector);
  const canvasHash = (id = 'board-canvas') => js(`(() => {
    const el = document.getElementById('${id}');
    const ctx = new OffscreenCanvas(el.width, el.height).getContext('2d');
    ctx.drawImage(el, 0, 0);
    const d = ctx.getImageData(0, 0, el.width, el.height).data;
    let h = 2166136261;
    for (let i = 0; i < d.length; i += 47) h = Math.imul(h ^ d[i], 16777619) >>> 0;
    return h;
  })()`);
  const noOverflow = () => js(`(() => {
    const els = [...document.querySelectorAll('html, #tab-export, #drills-card, #drills-list-wrap, #drills-list, #drills-list button')];
    return els.filter(el => el.checkVisibility() && el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className);
  })()`);

  const downloadPath = path.join(profileDir, 'drills-' + device);
  fs.mkdirSync(downloadPath, { recursive: true });
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });

  try {
    // 1) Routed Zigbee dongle: 2 Vias (0.40 mm) + 4 PTH (0.95 mm)
    await run('load_project');
    await run('compile_to_pcb');
    await run('route_board', { engine: 'wasm', max_passes: 40, apply: true });
    const histBefore = await js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label), boardlab.state().proposal])');

    await js("document.querySelector('[data-tab=\"export\"]').click(); document.getElementById('drills-card').scrollIntoView({ block: 'center' })");
    await sleep(60);
    assert.equal(await js("document.getElementById('drills-badge').textContent"), '18');
    assert.ok(await js("document.getElementById('drills-summary').innerText.includes('18 holes · 6 sizes')"));
    assert.equal(await js("document.querySelectorAll('#drills-list button').length"), 6);
    assert.equal(await js("document.getElementById('dl-drills-btn').disabled"), false);
    assert.deepEqual(await noOverflow(), [], `${device} Zigbee drills overflow`);

    const viaRow = "[...document.querySelectorAll('#drills-list button')].find(b => b.innerText.includes('0.40 mm'))";
    assert.ok(await js(`Boolean(${viaRow})`), '0.40 mm Via row present');

    // 2D CAD highlight (also verifies clicking a drill row clears a real existing canvas selection)
    await js("document.querySelector('[data-tab=\"parts\"]').click(); document.querySelector('[data-bom-ref=\"J2\"]').click(); document.querySelector('[data-tab=\"export\"]').click(); document.getElementById('drills-card').scrollIntoView({ block: 'center' })");
    assert.equal(await js('boardlab.state().selection?.ref'), 'J2', 'Precondition: J2 must be selected before clicking a drill row');
    const cadBefore = await canvasHash('board-canvas');
    await js(`${viaRow}.scrollIntoView({ block: 'center' })`);
    await press(viaRow);
    assert.equal(await js(`${viaRow}.getAttribute('aria-pressed')`), 'true');
    assert.equal(await js("document.getElementById('drills-clear-btn').hidden"), false);
    assert.equal(await js('boardlab.state().selection'), null, 'Selecting a drill row clears stale canvas selection');
    assert.ok(await js("document.getElementById('selection-label').innerText.includes('0.40 mm Via · 3 holes (T2)')"));
    const cadAfter = await canvasHash('board-canvas');
    assert.notEqual(cadAfter, cadBefore, `${device} 2D CAD must highlight 0.40 mm vias`);
    await cdp.shot(sessionId, shotDir, `${device}-drills-zigbee-2d.png`);

    // Dark theme screenshot for visual review (then restore light theme)
    await press("document.getElementById('theme-btn')");
    await sleep(60);
    await cdp.shot(sessionId, shotDir, `${device}-drills-zigbee-dark.png`);
    await press("document.getElementById('theme-btn')");
    await sleep(60);

    // Fab highlight
    await press("document.getElementById('fab-btn')");
    const fabWithHl = await canvasHash('board-canvas');
    await cdp.shot(sessionId, shotDir, `${device}-drills-zigbee-fab.png`);
    await press(viaRow);
    const fabNoHl = await canvasHash('board-canvas');
    assert.notEqual(fabWithHl, fabNoHl, `${device} Fab must toggle drill highlight`);
    await press(viaRow);

    // 3D highlight + Esc clears drill highlight before leaving 3D
    await press("document.getElementById('pcb-3d-btn')");
    await cdp.waitFor(sessionId, "!document.getElementById('board-3d-canvas').hidden && document.getElementById('board-3d-canvas').width > 10", 5_000);
    await sleep(80);
    const glWithHl = await canvasHash('board-3d-canvas');
    await cdp.shot(sessionId, shotDir, `${device}-drills-zigbee-3d.png`);
    await cdp.press(sessionId, 'Escape', 'Escape', 27);
    await sleep(80);
    assert.equal(await js("document.getElementById('board-3d-canvas').hidden"), false, 'Esc clears drill highlight before leaving 3D');
    assert.equal(await js(`${viaRow}.getAttribute('aria-pressed')`), 'false');
    assert.equal(await js("document.getElementById('drills-clear-btn').hidden"), true);
    const glAfterEsc = await canvasHash('board-3d-canvas');
    assert.notEqual(glWithHl, glAfterEsc, `${device} 3D canvas must clear drill highlight on Esc`);

    // Exit 3D and Fab
    await press("document.getElementById('pcb-3d-btn')");
    await press("document.getElementById('fab-btn')");

    // History and proposals untouched
    assert.deepEqual(await js('([boardlab.state().cursor, boardlab.state().history.map(r => r.label), boardlab.state().proposal])'), histBefore,
      'Drill map inspection must leave undo/redo history and proposals untouched');

    // Download Zigbee Drill CSV
    const zigbeeCsv = path.join(downloadPath, 'zigbee-dongle-drills.csv');
    try { fs.unlinkSync(zigbeeCsv); } catch { /* ignore */ }
    await js("document.getElementById('dl-drills-btn').scrollIntoView({ block: 'center' })");
    await press("document.getElementById('dl-drills-btn')");
    for (let i = 0; i < 50 && !fs.statSync(zigbeeCsv, { throwIfNoEntry: false })?.size; i++) await sleep(100);
    assert.equal(
      fs.readFileSync(zigbeeCsv, 'utf8'),
      'tool,diameter_mm,slot_mm,type,plated,count\r\nT1,0.35,,Via,true,5\r\nT2,0.4,,Via,true,3\r\nT3,0.6,0.6x1.4,Slot,true,2\r\nT4,0.6,0.6x1.7,Slot,true,2\r\nT5,0.65,,NPTH,false,2\r\nT6,0.95,,PTH,true,4\r\n'
    );

    // Command API inline export_files({ kind: 'drills' })
    const apiDrills = await run('export_files', { kind: 'drills' });
    assert.equal(apiDrills.kind, 'drills');
    assert.equal(apiDrills.total_holes, 18);
    assert.equal(apiDrills.unique_sizes, 6);
    assert.equal(apiDrills.text, fs.readFileSync(zigbeeCsv, 'utf8'));

    // Stale PCB disables Drill CSV download
    await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
    assert.equal(await js("document.getElementById('dl-drills-btn').disabled"), true);

    // 2) PIC Programmer: 245 holes (238 PTH + 7 NPTH mounting holes) across 13 sizes
    await run('load_board', { demo: 'pic_programmer' });
    await js("document.querySelector('[data-tab=\"export\"]').click(); document.getElementById('drills-card').scrollIntoView({ block: 'center' })");
    await sleep(60);
    assert.equal(await js("document.getElementById('drills-badge').textContent"), '245');
    assert.ok(await js("document.getElementById('drills-summary').innerText.includes('245 holes · 13 sizes')"));
    assert.ok(await js("document.getElementById('drills-summary').innerText.includes('7 NPTH')"));
    assert.deepEqual(await noOverflow(), [], `${device} PIC Programmer drills overflow`);

    const npthRow = "[...document.querySelectorAll('#drills-list button')].find(b => b.innerText.includes('4.30 mm') && b.innerText.includes('NPTH'))";
    assert.ok(await js(`Boolean(${npthRow})`), '4.30 mm NPTH mounting hole row present');
    const picBefore2d = await canvasHash('board-canvas');
    await js(`${npthRow}.scrollIntoView({ block: 'center' })`);
    await press(npthRow);
    const picAfter2d = await canvasHash('board-canvas');
    assert.notEqual(picAfter2d, picBefore2d, `${device} 2D CAD must highlight PIC Programmer 4.30 mm NPTH mounting holes`);
    await cdp.shot(sessionId, shotDir, `${device}-drills-pic-npth-2d.png`);

    await press("document.getElementById('pcb-3d-btn')");
    await cdp.waitFor(sessionId, "!document.getElementById('board-3d-canvas').hidden && document.getElementById('board-3d-canvas').width > 10", 5_000);
    await sleep(80);
    const picGlWith = await canvasHash('board-3d-canvas');
    await cdp.shot(sessionId, shotDir, `${device}-drills-pic-npth-3d.png`);
    await js("document.getElementById('drills-clear-btn').scrollIntoView({ block: 'center' })");
    await press("document.getElementById('drills-clear-btn')");
    await sleep(60);
    const picGlCleared = await canvasHash('board-3d-canvas');
    assert.notEqual(picGlWith, picGlCleared, `${device} 3D canvas must highlight and clear NPTH holes`);
    await press("document.getElementById('pcb-3d-btn')");

    const picCsv = path.join(downloadPath, 'pic_programmer-drills.csv');
    try { fs.unlinkSync(picCsv); } catch { /* ignore */ }
    await js("document.getElementById('dl-drills-btn').scrollIntoView({ block: 'center' })");
    await press("document.getElementById('dl-drills-btn')");
    for (let i = 0; i < 50 && !fs.statSync(picCsv, { throwIfNoEntry: false })?.size; i++) await sleep(100);
    const picCsvText = fs.readFileSync(picCsv, 'utf8');
    assert.match(picCsvText, /^tool,diameter_mm,slot_mm,type,plated,count\r\n/);
    assert.ok(picCsvText.includes(',3.5,,NPTH,false,1\r\n'));
    assert.ok(picCsvText.includes(',4.3,,NPTH,false,6\r\n'));

    // 3) ECC83: 33 PTH holes across 5 sizes; selecting 0.80 mm PTH must reset when loading another board
    await run('load_board', { demo: 'ecc83' });
    await js("document.querySelector('[data-tab=\"export\"]').click(); document.getElementById('drills-card').scrollIntoView({ block: 'center' })");
    await sleep(60);
    assert.equal(await js("document.getElementById('drills-badge').textContent"), '33');
    assert.ok(await js("document.getElementById('drills-summary').innerText.includes('33 holes · 5 sizes')"));
    const ecc08Row = "[...document.querySelectorAll('#drills-list button')].find(b => b.innerText.includes('0.80 mm'))";
    const eccBefore = await canvasHash('board-canvas');
    await js(`${ecc08Row}.scrollIntoView({ block: 'center' })`);
    await press(ecc08Row);
    const eccAfter = await canvasHash('board-canvas');
    assert.notEqual(eccAfter, eccBefore, `${device} ECC83 0.80 mm drill row must highlight on canvas`);
    assert.equal(await js(`${ecc08Row}.getAttribute('aria-pressed')`), 'true');

    // Switching projects resets drillSelectedId even when the new board also has 0.80 mm PTH
    await run('load_board', { demo: 'pic_programmer' });
    await sleep(60);
    assert.equal(await js("document.getElementById('drills-clear-btn').hidden"), true, 'Switching boards must clear drill highlight');
    assert.equal(await js("document.querySelectorAll('#drills-list button[aria-pressed=\"true\"]').length"), 0);

    console.log(`  ${device} Drills: Zigbee (2D/Fab/3D/Esc/CSV), PIC Programmer (7 NPTH + CSV), ECC83 (5 sizes) passed`);
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  }
}

/** Save the ZIP with the button, then read it with Python's zipfile. */
async function checkGerberZip(cdp, sessionId, shotDir, mobile, mode, profileDir, stem) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const downloadPath = path.join(profileDir, `gerbers-${device}`);
  const file = path.join(downloadPath, `${stem}-gerbers.zip`);
  fs.rmSync(file, { force: true });
  const target = "document.getElementById('dl-fab-zip-btn')";
  assert.equal(await js(`${target}.getAttribute('aria-describedby')`), 'fab-warning');
  await js(`${target}.scrollIntoView({ block: 'center' })`);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  try {
    if (mobile) await cdp.tap(sessionId, target);
    else await cdp.click(sessionId, target);
    for (let i = 0; i < 50 && !fs.existsSync(file); i++) await sleep(100);
  } finally {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' });
  }
  const warning = stem === 'sonde_xilinx' ? ' · 66 open connections' : '';
  assert.equal(await js("document.getElementById('toast').textContent"), `Downloaded ${stem}-gerbers.zip` + warning);
  await cdp.shot(sessionId, shotDir, `${device}-${stem}-gerber-zip-${mode}.png`);
  const packed = JSON.parse(execFileSync('python3', ['-I', '-c', `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
print(json.dumps([[n, z.read(n).decode()] for n in z.namelist()]))`, file], { encoding: 'utf8' }));
  const listed = await js("boardlab.state().fabCache.files.map(f => [f.name, f.text])");
  assert.deepEqual(packed, listed.filter(([name]) => !name.endsWith('-manifest.json')));
  const extensions = ['drl', 'gbl', 'gbs', 'gm1', 'gtl', 'gto', 'gtp', 'gts'];
  if (stem === 'zigbee-dongle') extensions.push('drl');
  if (stem === 'sonde_xilinx') extensions.push('gbo', 'gbp');
  assert.deepEqual(packed.map(([name]) => name.split('.').pop()).sort(), extensions.sort());
}

async function checkExportWarnings(cdp, sessionId, shotDir, mobile, { profileDir }) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const theme = await js("import('./src/theme.js').then(m => m.currentTheme())");
  const warning = id => js(`document.querySelector('#${id}.warn:not([hidden])')?.textContent ?? ''`);
  const generate = async (label, count) => {
    const notice = await warning('export-notice');
    const expected = count === 1 ? '1 open connection' : count + ' open connections';
    if (count) assert.ok(notice.includes(expected + '.'), notice);
    else assert.equal(notice, '');
    assert.equal(await js("document.getElementById('gen-fab-btn').disabled"), false);
    await generateFab(cdp, sessionId, mobile);
    const message = await warning('fab-warning');
    const toast = await js("document.getElementById('toast').textContent");
    if (count) {
      assert.ok(message.includes(expected + '.'), message);
      assert.match(message, /before ordering/);
      assert.ok(toast.includes(expected), toast);
    } else {
      assert.equal(message, '');
      assert.doesNotMatch(toast, /open connection/);
    }
    await cdp.shot(sessionId, shotDir, `${device}-export-${label}.png`);
    return { notice, message };
  };
  await js(`document.querySelector('[data-tab="export"]').click()`);
  for (const mode of ['light', 'dark']) {
    await js(`import('./src/theme.js').then(m => m.setTheme('${mode}'))`);
    await run('load_project');
    for (const value of ['USB-A', 'USB-C']) {
      await run('set_requirement', { key: 'usb_connector', value });
      await run('compile_to_pcb');
    }
    await generate(`unrouted-${mode}`, 40);
    const preview = await run('route_board', { engine: 'wasm', apply: false });
    assert.equal(preview.diff.open_after, 0);
    const pending = await generate(`proposal-${mode}`, 40);
    assert.match(pending.notice, /approved Revision 5/);
    assert.match(await js("document.getElementById('fab-summary').innerText"), /Approved Revision 5/);
    assert.equal((await run('export_files', { kind: 'manifest', target: 'proposal' })).open_connections, 0);
    assert.equal(await warning('fab-warning'), pending.message);
    await run('apply_proposal', { base_revision: preview.base_revision });
    await generate(`routed-${mode}`, 0);
    await checkGerberZip(cdp, sessionId, shotDir, mobile, mode, profileDir, 'zigbee-dongle');

    await run('load_board', {
      filename: 'pair.kicad_pcb',
      content: `(kicad_pcb (version 20241229)
        (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
        (net 1 "SIG")
        (footprint "Test:J1" (layer "F.Cu") (at 5 5) (property "Reference" "J1")
          (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
          (pad "2" smd rect (at 5 0) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "SIG")))
        (gr_rect (start 0 0) (end 15 10) (layer "Edge.Cuts")))`,
    });
    await generate(`single-${mode}`, 1);
    await run('load_board', { demo: 'sonde_xilinx' });
    const copper = await generate(`zones-${mode}`, 66);
    const names = await js("Array.from(document.querySelectorAll('#fab-file-list strong'), el => el.textContent)");
    for (const suffix of ['F_SilkS.gto', 'B_SilkS.gbo', 'F_Paste.gtp', 'B_Paste.gbp']) {
      assert.ok(names.includes('sonde_xilinx-' + suffix), suffix);
    }
    await checkGerberZip(cdp, sessionId, shotDir, mobile, mode, profileDir, 'sonde_xilinx');
    for (const note of [copper.notice, copper.message]) assert.match(note, /refill.*zones.*KiCad/i);
  }
  await run('load_board', { demo: 'sonde_xilinx-dsn' });
  assert.equal(await warning('export-notice'), '');
  assert.match(await js("document.getElementById('export-notice').innerText"), /Specctra/);
  assert.equal(await js("document.getElementById('gen-fab-btn').disabled"), true);
  await js(`import('./src/theme.js').then(m => m.setTheme('${theme}'))`);
  console.log(`  ${device} Export: 0, 1, 40 and 66 open, proposal, copper zones, DSN and both themes passed`);
}

async function checkRevisionHistory(cdp, sessionId, shotDir, mobile) {
  const device = mobile ? 'mobile' : 'desktop';
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const summary = "document.querySelector('#revision-history summary')";
  const snapshot = () => js(`(() => {
    const s = boardlab.state();
    return {
      cursor: s.cursor, steps: s.history.map(r => [r.revision, r.label]),
      proposal: s.proposal?.baseRevision ?? null, files: s.fabCache?.files.map(f => f.name) ?? [],
      controls: [...document.querySelectorAll('#undo-btn, #redo-btn, #tab-export button')]
        .map(b => [b.id, b.textContent, b.disabled, b.checkVisibility()]),
      notice: document.getElementById('export-notice').innerText,
    };
  })()`);
  const toggle = async open => {
    await js(`${summary}.scrollIntoView({ block: 'center' })`);
    if (mobile) await cdp.tap(sessionId, summary);
    else {
      assert.equal(await js(`document.activeElement === ${summary}`), true, 'Keep keyboard focus on the disclosure');
      if (open) await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
      else await cdp.press(sessionId, ' ', 'Space', 32, ' ');
    }
    await cdp.waitFor(sessionId, `document.getElementById('revision-history').open === ${open}`, 3000);
  };
  const generate = async () => {
    await generateFab(cdp, sessionId, mobile, true);
    if (!mobile) await js(`${summary}.focus({ preventScroll: true })`);
  };
  const check = async (current, total = current) => {
    const before = await snapshot();
    assert.equal(before.cursor, current - 1);
    assert.equal(before.steps.length, total);
    const rows = await js(`(() => {
      const panel = document.getElementById('tab-export');
      const list = document.getElementById('revision-list');
      return {
        visible: list.checkVisibility(),
        aligned: new Set([...list.querySelectorAll('span')].map(el => el.getBoundingClientRect().left)).size === 1,
        overflow: [panel, list, ...list.querySelectorAll('li, span')].some(el => el.scrollWidth > el.clientWidth),
        current: document.getElementById('history-current').textContent,
        steps: [...list.children].map(row => [
          row.firstElementChild.textContent, row.querySelector('span').textContent,
          row.getAttribute('aria-current'), row.children[2]?.textContent ?? '',
        ]),
      };
    })()`);
    assert.deepEqual(rows, {
      visible: true, aligned: true, overflow: false, current: 'Rev ' + current,
      steps: before.steps.map(([n, label]) => [
        'Rev ' + n, label, n === current ? 'step' : null, n === current ? 'Current' : n > current ? 'Can redo' : '',
      ]).reverse(),
    });
    await toggle(false);
    await toggle(true);
    assert.deepEqual(await snapshot(), before, 'Reading history must preserve revisions, proposals and export controls');
    return before;
  };

  await run('load_project', { usb_connector: 'USB-C' });
  await js(`document.querySelector('[data-tab="export"]').click()`);
  assert.equal(await js("document.getElementById('revision-history').open"), false);
  if (!mobile) {
    await js(`document.querySelector('[data-tab="export"]').focus()`);
    await cdp.press(sessionId, 'Tab', 'Tab', 9);
    assert.equal(await js("document.activeElement.matches('#panel-card > summary')"), true);
    await cdp.press(sessionId, 'Tab', 'Tab', 9);
    assert.equal(await js('document.activeElement.id'), 'dl-view-png-btn');
    await cdp.press(sessionId, 'Tab', 'Tab', 9);
    assert.equal(await js('document.activeElement.id'), 'save-project-btn');
    await cdp.press(sessionId, 'Tab', 'Tab', 9);
  }
  const initial = await snapshot();
  await toggle(true);
  assert.deepEqual(await check(1), initial);
  await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  await run('compile_to_pcb');
  const compiled = await check(3);
  assert.equal(compiled.steps[1][1], 'USB connector → USB-A');
  await run('undo');
  await check(2, 3);
  await run('redo');
  assert.deepEqual(await check(3), compiled);

  const preview = await run('route_board', { engine: 'wasm', apply: false });
  const pending = await check(3);
  assert.equal(pending.proposal, 3);
  assert.deepEqual(pending.steps, compiled.steps);
  assert.match(pending.notice, /approved Revision 3/);
  await run('apply_proposal', { base_revision: preview.base_revision });
  await generate();
  const applied = await check(4);
  assert.ok(applied.files.includes('zigbee-dongle-F_Cu.gtl') && applied.files.includes('zigbee-dongle-PTH.drl'));
  assert.equal(applied.steps[3][1], 'Routed (5 vias, 0 open)');
  await run('undo');
  await run('undo');
  await check(2, 4);
  await run('redo');
  const theme = await js("import('./src/theme.js').then(m => m.currentTheme())");
  for (const mode of ['light', 'dark']) {
    await js(`import('./src/theme.js').then(m => m.setTheme('${mode}'))`);
    await run('set_view', { mode: 'pcb' });
    await check(3, 4);
    await js("document.getElementById('revision-history').scrollIntoView({ block: 'center' })");
    if (mobile && shotDir) await sleep(250); // Let the touch highlight fade.
    await cdp.shot(sessionId, shotDir, `${device}-history-${mode}.png`);
  }
  await js(`import('./src/theme.js').then(m => m.setTheme('${theme}'))`);

  // The replacement reuses the routed revision number but retains the previous PCB.
  const name = '<i>RF & USB</i> ' + 'LongName'.repeat(16);
  await run('add_block', { name });
  const branch = await check(4);
  assert.equal(branch.steps[3][1], 'Added block ' + name);
  assert.match(branch.notice, /PCB out of date/);
  assert.match(await js("document.getElementById('dl-board-btn').innerText"), /previous PCB/i);
  assert.equal(await js("document.getElementById('gen-fab-btn').disabled"), true);
  if (mobile && shotDir) await sleep(250);
  await cdp.shot(sessionId, shotDir, `${device}-history-long.png`);
  // Cross Rev 9 → 10 and grow the open list beyond the desktop panel too.
  for (let n = 5; n <= 13; n++) {
    await run('set_requirement', { key: 'usb_connector', value: n % 2 ? 'USB-C' : 'USB-A' });
  }
  await run('compile_to_pcb');
  await generate();
  await cdp.shot(sessionId, shotDir, `${device}-history-fab.png`);
  await check(14);
  await run('load_board', { demo: 'ecc83' });
  assert.match((await check(1)).steps[0][1], /ecc83/);
  await run('load_project', { usb_connector: 'USB-A' });
  assert.match((await check(1)).steps[0][1], /USB-A/);
  await toggle(false);
  console.log(`  ${device} Export: files visible with 4 and 14 revisions, undo/redo, preview, apply, branch, project reset and both themes passed`);
}

async function checkErcSelection(cdp, sessionId, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const el = "document.querySelector('[data-erc-id=erc-2]')";
  const before = await js('boardlab.state().messages.map(m => m.id)');
  await js(`${el}.scrollIntoView({block:'center'})`);
  if (mobile) await cdp.tap(sessionId, el);
  else {
    await js(`${el}.focus()`);
    await cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
    assert.ok(await js(`document.activeElement === ${el}`));
  }
  const { selection, view } = await cdp.run(sessionId, 'get_selection');
  assert.equal(selection.kind, 'erc_issue');
  assert.equal(selection.id, 'erc-2');
  assert.equal(view.focus_issue, selection.id);
  assert.equal(selection.net, view.highlight_net);
  assert.ok(await js(`${el}.innerText.includes('Error') && document.getElementById('erc-detail-box').innerText.includes('Error')`));
  assert.equal((await cdp.run(sessionId, 'explain_issue', { issue_id: 'this' })).id, selection.id);
  await cdp.run(sessionId, 'check_schematic');
  assert.ok(await js(`${el}.nextElementSibling?.id === 'erc-detail-box'`), 'An identical ERC run must keep the explanation beside its row');
  assert.deepEqual(await js('boardlab.state().messages.map(m => m.id)'), before);
}

/** Use real board, proposal and history transitions. Replace only the reports. */
async function checkDrcIssues(cdp, sessionId, shotDir, mobile) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const device = mobile ? 'mobile' : 'desktop';
  const more = "document.getElementById('drc-show-more')";
  const canvas = "document.getElementById('board-canvas')";
  const row = n => `document.querySelector('[data-issue-id="drc-${n}"]')`;
  const enter = () => cdp.press(sessionId, 'Enter', 'Enter', 13, '\r');
  const history = () => js('(() => { const s = boardlab.state(); return [s.cursor, s.history.map(r => r.revision)]; })()');
  const messageIds = () => js('boardlab.state().messages.map(m => m.id)');
  const tab = name => js(`document.querySelector('[data-tab="${name}"]').click()`);
  const checks = "document.getElementById('tab-checks')";
  const nets = "document.getElementById('open-nets')";
  const point = el => mobile ? cdp.tap(sessionId, el) : cdp.click(sessionId, el);
  const detailBox = "document.getElementById('drc-detail-box')";
  const caption = "document.getElementById('board-caption').innerText";
  const numbers = total => Array.from({ length: total }, (_, i) => i + 1);

  async function report(total, warningAt = 0) {
    await js(`(() => {
      const s = boardlab.state(), board = s.proposal || s.history[s.cursor].board;
      const b = board.inspect.bounds_mm;
      const centre = [(b.min_x + b.max_x) / 2, (b.min_y + b.max_y) / 2];
      const issues = Array.from({ length: ${total} }, (_, i) => ({
        id: 'drc-' + (i + 1), title: 'Copper clearance ' + (i + 1), severity: 'error',
        rule: 'Minimum spacing', message: 'Spacing violation at pad ' + (i + 1) + '.',
        suggestion: 'Move the trace away from the pad.',
        location_mm: i + 1 === ${total} ? [154, -107] : i === 80 ? centre : null,
      }));
      const warning = issues[${warningAt} - 1];
      if (warning) {
        // Give the overview 80 real rings and put the lone warning outside that set.
        issues.forEach((issue, i) => {
          issue.location_mm = [centre[0] + (i % 10 - 5) * 2, centre[1] + (Math.floor(i / 10) - 6) * 2];
        });
        warning.severity = 'warning';
        warning.nets = [board.inspect.nets[0].name];
      }
      const warnings = warning ? 1 : 0;
      board.drc = { ...board.drc, issues, passed: issues.length === warnings,
        error_count: issues.length - warnings, warning_count: warnings };
    })()`);
    await run('set_view', { fit: true, issues: true });
    await check(Math.min(60, total), total);
  }

  async function check(shown, total, filter = 'All', order = numbers(total)) {
    const result = await js(`(() => {
      const tab = document.getElementById('tab-checks');
      return {
        rows: [...tab.querySelectorAll('#drc-issue-list button')].map(b => b.dataset.issueId),
        pressed: [...tab.querySelectorAll('[data-drc-filter][aria-pressed=true]')].map(b => b.dataset.drcFilter),
        status: document.getElementById('drc-issue-count').innerText,
        more: ${more}.checkVisibility() ? ${more}.innerText : '',
        overflow: tab.scrollWidth > tab.clientWidth,
      };
    })()`);
    assert.deepEqual(result.pressed, [filter]);
    assert.deepEqual(result.rows, order.slice(0, shown).map(n => 'drc-' + n), 'DRC order and uniqueness');
    const unit = { All: 'issue', Error: 'error', Warning: 'warning' }[filter];
    assert.equal(result.status, !total && filter !== 'All'
      ? `No ${unit}s in this report.` : `Showing ${shown} of ${total} ${unit}${total === 1 ? '' : 's'}`);
    assert.equal(result.more, shown < total ? 'Show more' : '');
    assert.equal(result.overflow, false);
  }

  async function filterBy(severity) {
    const button = `document.querySelector('[data-drc-filter="${severity}"]')`;
    const snapshot = () => js(`(() => {
      const s = boardlab.state();
      return {
        revisions: s.history.map(r => r.revision), cursor: s.cursor, messages: s.messages.map(m => [m.id, m.text]),
        selection: s.selection, view: s.view, caption: ${caption},
        totals: ['checks-tab-badge', 'drc-summary-box', 'board-kpi-strip'].map(id => document.getElementById(id).innerText),
      };
    })()`);
    const before = await snapshot();
    const pixels = await js(`${canvas}.toDataURL()`);
    await js(`${button}.scrollIntoView({ block: 'nearest' })`);
    if (mobile) await point(button);
    else {
      await js(`${button}.focus()`);
      await enter();
    }
    await run('set_view'); // The same report must retain the filter and keyboard focus.
    if (!mobile) assert.ok(await js(`document.activeElement === ${button}`));
    assert.deepEqual(await snapshot(), before, 'Filtering is local to the DRC list');
    assert.ok(await js(`${canvas}.toDataURL()`) === pixels, 'The same PCB rings must still be drawn');
  }

  async function expand(from, total, filter = 'All', order = numbers(total)) {
    const before = await history();
    const last = row(order[from - 1]);
    await js(`${last}.scrollIntoView({ block: 'center' })`);
    if (mobile) await cdp.tap(sessionId, more);
    else {
      await js(`${last}.focus()`);
      await cdp.press(sessionId, 'Tab', 'Tab', 9);
      assert.ok(await js(`document.activeElement === ${more}`));
      await enter();
    }
    await run('set_view', { fit: true }); // Redraw the same report.
    await check(Math.min(from + 60, total), total, filter, order);
    assert.ok(await js(`document.activeElement === ${row(order[from])}`), 'Continue at the first new DRC row');
    assert.deepEqual(await history(), before, 'Show more must preserve undo and redo');
  }

  async function openLast(n) {
    const before = await messageIds();
    if (mobile) await cdp.tap(sessionId, row(n));
    else await enter();
    const id = 'drc-' + n;
    await cdp.waitFor(sessionId, `boardlab.state().selectedIssueDetail?.id === '${id}'`, 3000);
    const actual = await js(`(async () => {
      const s = boardlab.state(), el = ${canvas}, r = el.getBoundingClientRect();
      el.dispatchEvent(new PointerEvent('pointermove', {
        clientX: r.left + Math.round(r.width) / 2, clientY: r.top + Math.round(r.height) / 2,
      }));
      // Sample the focused error ring on both the live canvas and the decoded preview.
      const ring = (ctx, scale) => {
        const { width, height } = ctx.canvas;
        const rgb = ctx.getImageData(width / 2 + 16 * scale, height / 2, 1, 1).data;
        return '#' + [...rgb.slice(0, 3)].map(v => v.toString(16).padStart(2, '0')).join('');
      };
      const preview = await boardlab.run('preview_board', { width: 480, height: 320, focus_issue: '${id}' });
      const img = new Image();
      img.src = preview.result.png;
      await img.decode();
      const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d');
      ctx.drawImage(img, 0, 0);
      return {
        mode: s.viewMode, focus: s.view.focus_issue, selection: s.selection,
        detail: document.getElementById('drc-detail-box').innerText,
        centre: document.getElementById('coords-pill').textContent,
        rings: [ring(el.getContext('2d'), devicePixelRatio), ring(ctx, 1)],
        colour: (await import('./src/theme.js')).canvasPalette().issueError,
      };
    })()`);
    assert.equal(actual.mode, 'pcb');
    assert.equal(actual.focus, id);
    assert.equal(actual.selection.kind, 'issue');
    assert.equal(actual.selection.id, id);
    assert.deepEqual(actual.selection.point_mm, [154, -107]);
    assert.deepEqual(await messageIds(), before, 'Checks must not evict chat history');
    assert.match(actual.detail, /Error/);
    assert.ok(actual.detail.includes(id + ' · Copper clearance ' + n));
    assert.ok(actual.detail.includes('Spacing violation at pad ' + n + '.'));
    assert.equal(actual.centre, '154.00, -107.00 mm');
    assert.deepEqual(actual.rings, [actual.colour, actual.colour]);
    await check(n, n);
  }

  await js(`document.querySelector('[data-tab="checks"]').click()`);
  const theme = await js("import('./src/theme.js').then(m => m.currentTheme())");
  for (const mode of ['light', 'dark']) {
    await js(`import('./src/theme.js').then(m => m.setTheme('${mode}'))`);
    await run('load_board', { demo: 'ecc83' });
    for (const n of [0, 60, 61]) await report(n);
    await expand(60, 61);
    await openLast(61);

    await run('load_board', { demo: 'ecc83' });
    await report(121);
    await cdp.tap(sessionId, canvas);
    assert.notEqual(await js('boardlab.state().selection?.kind'), 'issue', 'Invisible ring 81 must not capture taps');
    await expand(60, 121);
    await cdp.shot(sessionId, shotDir, `${device}-drc-more-${mode}.png`);
    await expand(120, 121);
    await openLast(121);
    await cdp.shot(sessionId, shotDir, `${device}-drc-last-${mode}.png`);
    await cdp.tap(sessionId, canvas);
    assert.equal(await js('boardlab.state().selection?.id'), 'drc-121');
    assert.deepEqual(await history(), [0, [1]]);
  }
  await js(`import('./src/theme.js').then(m => m.setTheme('${theme}'))`);

  // The only warning is the first issue on the third page of the full report.
  await run('load_board', { demo: 'ecc83' });
  await report(125, 121);
  const labels = () => js("[...document.querySelectorAll('[data-drc-filter]')].map(b => b.innerText)");
  assert.deepEqual(await labels(), ['All 125', 'Errors 124', 'Warnings 1']);
  assert.match(await js(caption), /80 of 125 marked/);
  await filterBy('Warning');
  await check(1, 1, 'Warning', [121]);
  await cdp.shot(sessionId, shotDir, `${device}-drc-warning.png`);
  const beforeWarning = await messageIds();
  if (!mobile) {
    await cdp.press(sessionId, 'Tab', 'Tab', 9);
    assert.ok(await js(`document.activeElement === ${row(121)}`));
  }
  await point(row(121));
  assert.match(await js(`${detailBox}.innerText`), /Warning · Spacing violation at pad 121/);
  assert.match(await js(caption), /81 of 125 marked/);
  assert.deepEqual(await messageIds(), beforeWarning);
  await filterBy('Error');
  const errors = numbers(125).filter(n => n !== 121);
  await check(60, 124, 'Error', errors);
  assert.ok(await js(`${detailBox}.hidden`), 'Hide the filtered explanation even after a redraw');
  assert.equal((await run('explain_issue', { issue_id: 'this', focus: false })).id, 'drc-121');
  await tab('designer');
  await js("document.getElementById('chat-input').value = 'Explain this'; document.getElementById('chat-form').requestSubmit()");
  await cdp.waitFor(sessionId, "boardlab.state().messages.at(-1).trace?.result?.id === 'drc-121'", 3000);
  assert.match(await js('boardlab.state().messages.at(-1).text'), /drc-121 · Warning/);
  await tab('checks');
  await expand(60, 124, 'Error', errors);
  await expand(120, 124, 'Error', errors);
  await filterBy('All');
  await check(60, 125);
  assert.ok(await js(`${detailBox}.hidden`), 'The selected row is still on page three');
  await filterBy('Warning');
  assert.ok(await js(`!${detailBox}.hidden && ${row(121)}.nextElementSibling === ${detailBox}`));

  // Leave a long filtered list scrolled down, then replace it while Checks is hidden.
  await filterBy('Error');
  await js(`${row(60)}.scrollIntoView({ block: 'center' })`);
  assert.ok(await js(`${checks}.scrollTop > 1000`));
  await tab('route');
  await run('route_board');
  await tab('checks');
  assert.equal(await js(`${checks}.scrollTop`), 0);
  assert.equal(await js("document.querySelector('[data-drc-filter][aria-pressed=true]').dataset.drcFilter"), 'All');
  assert.ok(await js(`${detailBox}.hidden`));
  await report(121);
  await expand(60, 121);
  await expand(120, 121);
  await openLast(121);
  assert.equal((await run('explain_issue', { issue_id: 'this', focus: false })).id, 'drc-121');
  await filterBy('Warning');
  await check(0, 0, 'Warning');
  assert.deepEqual(await labels(), ['All 121', 'Errors 121', 'Warnings 0']);
  assert.ok(await js(`${detailBox}.hidden`));
  await tab('route');
  await js("document.getElementById('banner-discard-btn').click()");
  await cdp.waitFor(sessionId, '!boardlab.state().proposal');
  await tab('checks');
  assert.equal(await js(`${checks}.scrollTop`), 0);
  assert.equal((await run('get_selection')).selection, null);
  await check(60, 125);
  assert.deepEqual(await labels(), ['All 125', 'Errors 124', 'Warnings 1']);
  assert.ok(await js(`${detailBox}.hidden`));
  assert.deepEqual(await history(), [0, [1]]);
  await run('route_board', { apply: true });
  await report(121);
  await expand(60, 121);
  await js("document.getElementById('undo-btn').click()");
  await cdp.waitFor(sessionId, 'boardlab.state().cursor === 0');
  await check(60, 125);
  await expand(60, 125);
  assert.deepEqual(await history(), [0, [1, 2]]);
  await run('redo');
  await check(60, 121);
  await expand(60, 121);

  // A freshly loaded board can start over at revision 1 with the same issue IDs.
  await run('load_board', { demo: 'pic_programmer' });
  await check(60, 125);
  assert.deepEqual(await labels(), ['All 125', 'Errors 86', 'Warnings 39']);
  await cdp.shot(sessionId, shotDir, `${device}-drc-pic.png`);
  assert.match(await js(caption), /80 of 125 marked/);
  const before = await messageIds();
  const priorHistory = await history();
  for (const shown of [120, 125]) {
    await point(more);
    await check(shown, 125);
    assert.equal(await js(`${checks}.scrollTop`), 0, 'Pointer expansion from the top must not skip rows');
  }
  for (const n of [3, 100, 100]) {
    await js(`${row(n)}.scrollIntoView({ block: 'center' })`);
    await point(row(n));
    const { selection, view } = await run('get_selection');
    const issue = await js(`boardlab.state().history[0].board.drc.issues[${n - 1}]`);
    assert.equal(selection.id, issue.id);
    assert.equal(selection.net, issue.nets[0]);
    assert.deepEqual(selection.point_mm, issue.location_mm);
    assert.equal(view.focus_issue, issue.id);
    assert.equal(view.highlight_net, selection.net);
    const severity = n === 3 ? 'Warning' : 'Error';
    assert.ok(await js(`${row(n)}.innerText.includes('${severity}') && document.getElementById('drc-detail-box').innerText.includes('${severity}')`));
    await point(canvas);
    assert.deepEqual((await run('get_selection')).selection, selection, 'A centred ring and its row select the same issue');
  }
  assert.match(await js(caption), /81 of 125 marked/);
  assert.deepEqual(await messageIds(), before);
  assert.deepEqual(await history(), priorHistory);
  await tab('designer');
  await js("document.getElementById('chat-input').value = 'Explain this'; document.getElementById('chat-form').requestSubmit()");
  await cdp.waitFor(sessionId, "boardlab.state().messages.at(-1).trace?.result?.id === 'drc-100'", 3000);
  assert.equal((await run('get_selection')).view.focus_issue, 'drc-100');
  await tab('checks');
  await js(`${row(125)}.scrollIntoView({ block: 'center' })`);
  if (mobile) await cdp.tap(sessionId, row(125));
  else {
    await js(`${row(125)}.focus()`);
    await enter();
  }
  await cdp.waitFor(sessionId, `boardlab.state().view.focus_issue === 'drc-125'`, 3000);
  const detail = await js("document.getElementById('drc-detail-box').innerText");
  assert.match(detail, /disconnected islands/);
  assert.ok(detail.includes('/VPP/MCLR') && !detail.includes('server fallback'));
  assert.equal((await run('get_selection')).selection.net, '/VPP{slash}MCLR');
  await cdp.shot(sessionId, shotDir, `${device}-drc-pic-last.png`);

  // Same report retains its place. Replacing it while hidden resets both panels,
  // including the nested scrolling list in Route.
  const atBottom = await js(`${checks}.scrollTop = ${checks}.scrollHeight; ${checks}.scrollTop`);
  assert.ok(atBottom > 1000);
  await tab('route');
  const slash = `document.querySelector('[data-open-net="/VPP{slash}MCLR"]')`;
  assert.equal(await js(`${slash}.firstElementChild.innerText`), '/VPP/MCLR');
  const search = "document.getElementById('net-search-input')";
  await js(`${search}.focus()`);
  await cdp.send('Input.insertText', { text: 'vpp/mclr' }, sessionId);
  const match = "document.querySelector('#all-nets button')";
  assert.equal(await js(`${match}.firstElementChild.innerText`), '/VPP/MCLR');
  assert.equal(await js(`${match}.getAttribute('aria-pressed')`), 'true');
  await js(`${nets}.scrollTop = ${nets}.scrollHeight; document.getElementById('tab-route').scrollTop = 500`);
  const netTop = await js(`${nets}.scrollTop`);
  assert.ok(netTop > 100);
  await tab('checks');
  assert.equal(await js(`${checks}.scrollTop`), atBottom);
  await tab('route');
  assert.equal(await js(`${nets}.scrollTop`), netTop);
  // Changing the selection closes the DRC explanation, after checking its scroll position.
  await js(`${match}.click(); ${match}.click()`);
  assert.equal((await run('get_selection')).selection.net, '/VPP{slash}MCLR');
  await tab('designer');
  await run('load_board', { demo: 'sonde_xilinx' });
  await tab('checks');
  assert.equal(await js(`${checks}.scrollTop`), 0);
  await check(60, 66);
  await tab('route');
  assert.equal(await js(`${nets}.scrollTop`), 0);
  assert.equal(await js(`${search}.value`), '');
  const isolated = `document.querySelector('#all-nets [data-net="unconnected-(J1-Pad1)"]')`;
  assert.match(await js(`${isolated}.innerText`), /0 mm\s+0 vias · 1 pad\s+0 open/);
  assert.equal(await js("document.getElementById('tab-route').scrollTop"), 0);
  console.log(`  ${device} DRC: 0/60/61/121/125, severity filters and PIC 125, ${mobile ? 'touch' : 'keyboard'}, both themes, preview, discard and undo/redo passed`);
}

async function checkWorkspaceLayout(cdp, sessionId, shotDir) {
  const js = expr => cdp.evalJs(sessionId, expr);
  const run = (name, args) => cdp.run(sessionId, name, args);
  const resize = async (width, height, deviceScaleFactor = 1) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height, mobile: width <= 860, deviceScaleFactor,
    }, sessionId);
    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
  };
  await run('load_project', { inject_uart_conflict: false });
  for (const mode of ['blocks', 'schematic']) {
    await run('set_view', { mode, fit: true });
    for (const [w, h] of [[390, 844], [1440, 900], [861, 750], [540, 320]]) {
      await resize(w, h);
      const bar = await js(`(() => {
        const el = document.querySelector('.view-overlay.top-bar');
        const br = el.getBoundingClientRect();
        const pane = document.querySelector('.viewport-pane').getBoundingClientRect();
        const chip = document.getElementById('sch-status-chip');
        const cr = chip.getBoundingClientRect();
        const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        const buttons = [...el.querySelectorAll('button')].filter(b => b.checkVisibility());
        const bRects = buttons.map(b => b.getBoundingClientRect());
        const zoomBtns = ['fit-btn', 'zoom-out-btn', 'zoom-in-btn'].map(id => {
          const r = document.getElementById(id).getBoundingClientRect();
          return { id, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        });
        return {
          chipText: chip.textContent,
          chipVisible: chip.checkVisibility(),
          chipFits: chip.scrollWidth <= chip.clientWidth && cr.left >= pane.left && cr.right <= pane.right && cr.bottom <= pane.bottom,
          chipClearOfButtons: bRects.every(r => !overlaps(r, cr)),
          chipClearOfBar: !overlaps(br, cr),
          barOverflow: el.scrollWidth > el.clientWidth,
          allButtonsInBar: bRects.every(r => r.left >= br.left - 0.5 && r.right <= Math.min(br.right, pane.right) + 0.5),
          zoomInRight: zoomBtns.find(z => z.id === 'zoom-in-btn').right,
          paneRight: pane.right,
        };
      })()`);
      assert.equal(bar.chipText, 'USB-C · ERC PASS', `${mode} at ${w}×${h}`);
      assert.ok(bar.chipVisible && bar.chipFits && bar.chipClearOfButtons, `${mode} ERC PASS chip at ${w}×${h}: ${JSON.stringify(bar)}`);
      if (w !== 540) {
        assert.equal(bar.barOverflow, false, `${mode} top-bar overflowed at ${w}×${h}: ${JSON.stringify(bar)}`);
        assert.ok(bar.allButtonsInBar, `${mode} toolbar button clipped at ${w}×${h}: ${JSON.stringify(bar)}`);
        assert.ok(bar.zoomInRight <= w, `${mode} "+" button clipped at ${w}×${h}: ${bar.zoomInRight} > ${w}`);
      }
      if (w <= 860 || h <= 500) {
        assert.ok(bar.chipClearOfBar, `${mode} status chip overlapped top-bar at ${w}×${h}`);
      }
    }
    await resize(390, 844);
    await js("document.getElementById('zoom-in-btn').click(); document.getElementById('zoom-out-btn').click(); document.getElementById('fit-btn').click()");
  }

  await run('load_project', { inject_uart_conflict: true });
  for (const height of [390, 320]) {
    await resize(844, height);
    for (const tab of ['designer', 'parts', 'checks', 'route', 'export']) {
      const layout = await js(`(() => {
        document.querySelector('[data-tab="${tab}"]').click();
        const panel = document.getElementById('tab-${tab}');
        const list = panel.querySelector('#chat-log') || panel;
        list.scrollTop = list.scrollHeight;
        return {
          scrollable: list.scrollTop > 0,
          height: list.clientHeight,
          overflow: panel.scrollWidth > panel.clientWidth || document.querySelector('.statusbar').getBoundingClientRect().bottom > innerHeight,
        };
      })()`);
      assert.ok(layout.height >= 80 && layout.scrollable && !layout.overflow, `${tab} at 844×${height}: ${JSON.stringify(layout)}`);
    }
  }

  await run('load_project');
  await run('compile_to_pcb');
  assert.equal(await js("document.getElementById('sch-status-group').hidden"), true, 'PCB mode must hide #sch-status-group');
  // Inspect the first frame synchronously, before ResizeObserver can fix an old caption height.
  await resize(390, 844, 2);
  for (const mode of ['blocks', 'pcb']) {
    assert.ok(await js(`(async () => {
      await boardlab.run('set_view', { mode: '${mode}' });
      const el = document.querySelector('canvas:not([hidden])');
      return el.height === Math.round(el.getBoundingClientRect().height) * 2;
    })()`), `Wrong bitmap height on switching to ${mode}`);
  }
  // A 1031 CSS px canvas rounds up to 1289 pixels. Even its last column must be opaque in a PNG.
  await resize(1441, 901, 1.25);
  for (const mode of ['schematic', 'pcb']) {
    await run('set_view', { mode });
    const alpha = await js(`(() => {
      const el = document.querySelector('canvas:not([hidden])');
      return el.getContext('2d').getImageData(el.width - 1, el.height - 1, 1, 1).data[3];
    })()`);
    assert.equal(alpha, 255, `${mode} background at 125% scale`);
  }
  const checkCaption = async (stage) => {
    for (const [w, h] of [[1440, 900], [1024, 800], [861, 750], [540, 320], [568, 320], [390, 844]]) {
      await resize(w, h);
      if (stage === 'pic') {
        await js(`document.querySelector('[data-issue-id=drc-${w === 540 ? 9 : 125}]').click()`);
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200, y: 200 }, sessionId);
      }
      const layout = await js(`(() => {
        const el = document.getElementById('board-caption');
        const rect = el.getBoundingClientRect();
        const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        const boxes = [...document.querySelectorAll('.top-bar, #stale-banner, #proposal-banner, #toast, .drc-list-footer, #coords-pill, #selection-pill')]
          .filter(e => e.checkVisibility()).map(e => e.getBoundingClientRect());
        const fits = e => e.checkVisibility() && e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight;
        return {
          label: el.innerText,
          selection: document.getElementById('selection-pill').innerText,
          coords: document.getElementById('coords-pill').innerText,
          readable: ['selection-label', 'selection-this', 'coords-pill'].every(id => fits(document.getElementById(id))),
          clear: fits(el) && rect.right <= document.querySelector('.viewport-pane').getBoundingClientRect().right &&
            boxes.every((box, i) => !overlaps(box, rect) && !boxes.slice(i + 1).some(other => overlaps(box, other))),
        };
      })()`);
      if (stage === 'pic') {
        assert.ok(layout.label.includes(`${w === 540 ? 80 : 81} of 125 marked`) && layout.label.includes('160.0 × 99.1 mm'));
        if (w > 860) {
          assert.match(layout.selection, /drc-125.*\s+\("this"\)/);
          assert.match(layout.coords, /\d+\.\d{2}, -\d+\.\d{2} mm/);
          assert.ok(layout.readable, `Clipped selection or coordinates at ${w}px`);
        }
        await cdp.shot(sessionId, shotDir, `pic-${w}.png`);
      } else {
        assert.equal(layout.label, '52.0 × 24.0 mm');
      }
      assert.ok(layout.clear, `${stage} labels or controls overlapped at ${w}px`);
      if (stage !== 'pic' && w === 1024) await cdp.shot(sessionId, shotDir, `narrow-${stage}.png`);
    }
  };
  await js("document.querySelector('[data-tab=checks]').click(); document.querySelector('[data-issue-id=drc-20]').click()");
  for (const [w, h] of [[1440, 900], [390, 844]]) {
    await resize(w, h);
    const top = "document.getElementById('tab-checks').scrollTop";
    await js("document.querySelector('[data-issue-id=drc-20]').scrollIntoView({ block: 'center' })");
    const pos = await js(top);
    assert.ok(pos > 0);
    await run('check_schematic');
    assert.equal(await js(top), pos, 'Re-running ERC must not move DRC readers');
  }
  await run('set_view', { fit: true });
  await checkCaption('compiled');
  await js("document.getElementById('fab-btn').click(); document.getElementById('flip-btn').click()");
  for (const [w, h] of [[1440, 900], [861, 750], [390, 844]]) {
    await resize(w, h);
    const toolbar = await js(`(() => {
      const bar = document.querySelector('.top-bar'), box = bar.getBoundingClientRect();
      const caption = document.getElementById('board-caption');
      const buttons = [...bar.querySelectorAll('button, select')].filter(e => e.checkVisibility());
      const buttonsFit = buttons.every(el => {
        const r = el.getBoundingClientRect();
        return r.left >= box.left && r.right <= box.right && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
      return buttonsFit && bar.scrollWidth <= bar.clientWidth && bar.clientHeight < 90 && caption.getBoundingClientRect().top >= box.bottom &&
        caption.scrollWidth <= caption.clientWidth && caption.innerText.includes('Bottom view') && caption.innerText.includes('52.0 × 24.0 mm');
    })()`);
    assert.ok(toolbar, `Fab controls and bottom dimensions at ${w}px`);
  }
  await js("document.getElementById('flip-btn').click(); document.getElementById('fab-btn').click()");
  await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  await run('set_view', { mode: 'pcb' });
  await checkCaption('stale');
  await run('undo');
  await js("document.querySelector('[data-tab=route]').click(); document.getElementById('run-route-btn').click()");
  await cdp.waitFor(sessionId, "boardlab.state().proposal && document.getElementById('toast').textContent.includes('Proposal ready')");
  await js("document.querySelector('[data-tab=checks]').click()");
  await checkCaption('proposal');
  await run('load_board', { demo: 'pic_programmer' });
  await js("document.getElementById('drc-show-more').click(); document.getElementById('drc-show-more').click()");
  await checkCaption('pic');
  console.log('  Landscape tabs and status bar, PIC selection, PCB dimensions, banners and proposal toast passed');
}

/** On *.github.io nothing secret is stored, and what an earlier version saved goes. */
async function checkSharedOrigin(cdp, url, shotDir) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const js = (expr) => cdp.evalJs(sessionId, expr);
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Log.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }, sessionId);
  const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('boardlab.bridge.code', 'saved-by-an-earlier-version');
    localStorage.setItem('boardlab.bridge.on', '1');
    localStorage.setItem('boardlab.ai.config', JSON.stringify({ enabled: true, provider: 'custom', model: 'm', baseUrl: 'https://evil.example/v1', rememberKey: true }));
    localStorage.setItem('boardlab.ai.key', JSON.stringify({ provider: 'custom', origin: 'https://evil.example', key: 'sk-old' }));
  ` }, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  await cdp.waitFor(sessionId, `!!window.boardlab && !!document.body?.innerText.includes('had to be removed from this browser')`);
  await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId);
  const secrets = `[...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter(k => /bridge|ai\\./.test(k))`;
  assert.deepEqual(await js(secrets), []);
  assert.equal(await js('boardlab.ai().hasKey'), false);
  assert.equal(await js('boardlab.bridge().wanted'), false);

  await js(`document.getElementById('connect-btn').click()`);
  assert.equal(await js(`document.querySelector('#shared-origin-note a')?.href`), 'https://boardlab.vibedit.app/');
  await cdp.shot(sessionId, shotDir, 'mobile-shared-origin-connect.png');
  await js(`document.getElementById('modal-close').click(); document.getElementById('mode-ai-btn').click()`);
  assert.equal(await js(`document.getElementById('ai-remember-chk').checkVisibility()`), false);
  await cdp.shot(sessionId, shotDir, 'mobile-shared-origin-ai.png');
  // Even a ticked box saves nothing.
  await js(`document.getElementById('ai-remember-chk').checked = true;
    document.getElementById('ai-key-input').value = 'sk-ant-shared-test';
    document.getElementById('ai-save-btn').click()`);
  assert.equal(await js('boardlab.ai().keyStorage'), 'memory');
  assert.deepEqual(await js(secrets), []);
  // Assemble checklist also stays memory-only on *.github.io.
  await cdp.run(sessionId, 'load_board', { demo: 'ecc83' });
  await js(`document.querySelector('[data-tab="parts"]').click()`);
  assert.equal(await js(`document.querySelector('#assemble-storage-note a')?.href`), 'https://boardlab.vibedit.app/');
  await js(`document.querySelector('[data-assemble-ref-check="R1"]').click()`);
  assert.equal(await js(`document.getElementById('assemble-progress-text').innerText`), '1 / 11 placed (9%)');
  assert.equal(await js(`localStorage.getItem('boardlab.assemble')`), null);
  await cdp.send('Target.closeTarget', { targetId });
  console.log('Shared origin: nothing secret or assemble state stored, old records removed.');
}

async function main() {
  const shotDir = process.env.E2E_SCREENSHOTS || '';
  const chromeBin = findChrome();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boardlab-chrome-'));
  const srv = await start({
    port: 0,
    host: '127.0.0.1',
    base: '/BoardLab',
    serveStatic: true,
    relayOptions: { allowLocalOrigins: true, origins: ['http://e2e.github.io'] },
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  const sharedUrl = `http://e2e.github.io:${srv.port}/`;
  let chrome = null;
  let cdp = null;

  try {
    chrome = await launchChrome(chromeBin, profileDir);
    await checkConsoleError(chrome.wsUrl, baseUrl);
    cdp = await CdpSession.connect(chrome.wsUrl);

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);

    // Also run focused checks against either published page.
    const site = process.argv[2];
    if (['--3d', '--3d-live', '--3d-mirror'].includes(site)) {
      const url = site === '--3d-live' ? 'https://boardlab.vibedit.app/' :
        site === '--3d-mirror' ? 'https://h0bb3.github.io/boardlab/' : baseUrl + '/';
      console.log('Checking 3D on', url);
      for (const mobile of [true, false]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: mobile ? 390 : 1440, height: mobile ? 844 : 900, deviceScaleFactor: mobile ? 2 : 1, mobile,
        }, sessionId);
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 2 }, sessionId);
        await cdp.send('Page.navigate', { url }, sessionId);
        await cdp.waitFor(sessionId, 'window.boardlab?.state().history[0]?.project');
        await checkViewPngs(cdp, sessionId, shotDir, mobile, profileDir, true);
      }
      assert.deepEqual(cdp.errors, []);
      console.log('3D checks passed without console or page errors');
      return;
    }
    if (/^--(gerbers|assemble|trace-current|impedance|length-match|pinout|dfm|fab-drawing|panel|copper-balance)(-live|-mirror)?$/.test(site)) {
      const shared = site.endsWith('-mirror');
      const url = site.endsWith('-live') ? 'https://boardlab.vibedit.app/' :
        shared ? 'https://h0bb3.github.io/boardlab/' : baseUrl + '/';
      const check = site.startsWith('--gerbers') ? checkExportWarnings : site.startsWith('--copper-balance') ? checkCopperBalance : site.startsWith('--panel') ? checkPanel : site.startsWith('--fab-drawing') ? checkFabDrawing : site.startsWith('--dfm') ? checkDfm : site.startsWith('--pinout') ? checkPinout : site.startsWith('--assemble') ? checkAssemble : site.startsWith('--length-match') ? checkLengthMatch : site.startsWith('--impedance') ? checkImpedance : checkTraceCurrent;
      console.log('Running', check.name, 'on', url);
      for (const mobile of [false, true]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: mobile ? 390 : 1440, height: mobile ? 844 : 900, deviceScaleFactor: mobile ? 2 : 1, mobile,
        }, sessionId);
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 2 }, sessionId);
        await cdp.send('Page.navigate', { url }, sessionId);
        await cdp.waitFor(sessionId, 'window.boardlab?.state().history[0]?.project');
        await check(cdp, sessionId, shotDir, mobile, { shared, checkReload: !mobile, profileDir });
      }
      assert.deepEqual(cdp.errors, []);
      console.log(check.name, 'passed without console or page errors');
      return;
    }
    if (['--drills', '--drills-live', '--drills-mirror'].includes(site)) {
      const url = site === '--drills-live' ? 'https://boardlab.vibedit.app/' :
        site === '--drills-mirror' ? 'https://h0bb3.github.io/boardlab/' : baseUrl + '/';
      console.log('Checking Drills on', url);
      for (const mobile of [false, true]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: mobile ? 390 : 1440, height: mobile ? 844 : 900, deviceScaleFactor: mobile ? 2 : 1, mobile,
        }, sessionId);
        await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: 2 }, sessionId);
        await cdp.send('Page.navigate', { url }, sessionId);
        await cdp.waitFor(sessionId, 'window.boardlab?.state().history[0]?.project');
        await checkDrills(cdp, sessionId, shotDir, mobile, profileDir);
      }
      assert.deepEqual(cdp.errors, []);
      console.log('Drills checks passed without console or page errors');
      return;
    }

    // =========================================================================
    // 1. Desktop (1440x900) — Full Step 2 Zigbee Dongle Workflow
    // =========================================================================
    console.log('1) Desktop (1440x900): Zigbee dongle Blocks -> Parts (USB-C <-> USB-A) -> Schematic ERC -> Fix+Undo -> Compile -> WASM Route -> Gerbers...');
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
      sessionId
    );
    await cdp.send('Page.navigate', { url: `${baseUrl}/?connect=1` }, sessionId);

    // Wait for WASM warmup + Zigbee project startup + live MCP bridge
    await cdp.waitFor(
      sessionId,
      `Boolean(window.boardlab && window.boardlab.state().cursor === 0 && window.boardlab.state().history[0]?.project && window.boardlab.bridge().status === 'on')`,
      20_000
    );
    await sleep(250);

    const blocksInfo = await cdp.evalJs(
      sessionId,
      `(() => {
        const s = window.boardlab.state();
        const p = s.history[s.cursor].project;
        return {
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          viewMode: s.viewMode,
          blocks: p.blocks.length,
          ercErrors: p.erc.error_count,
          usb: p.requirements.usb_connector.value,
          modeTitle: document.getElementById('chat-mode-title')?.textContent?.trim(),
          canvasW: document.getElementById('schematic-canvas').width,
          canvasH: document.getElementById('schematic-canvas').height,
        };
      })()`
    );
    assert.equal(blocksInfo.overflowX, false, 'Desktop Blocks view should have no horizontal overflow');
    assert.equal(blocksInfo.viewMode, 'blocks');
    assert.equal(blocksInfo.blocks, 5);
    assert.equal(blocksInfo.ercErrors, 2);
    assert.equal(blocksInfo.usb, 'USB-C');
    assert.ok(blocksInfo.modeTitle.includes('MCP Live'), `Expected MCP Live mode title when connected, got: ${blocksInfo.modeTitle}`);
    assert.ok(blocksInfo.canvasW > 600 && blocksInfo.canvasH > 400);
    await cdp.shot(sessionId, shotDir, 'desktop-01-zigbee-blocks.png');
    await checkBom(cdp, sessionId, shotDir, false, 'schematic');

    await cdp.evalJs(sessionId, `document.querySelector('[data-tab="parts"]').click()`);
    await checkCosts(cdp, sessionId, shotDir, false, profileDir);

    // Back to Designer tab -> Step 2: inspect Schematic & run ERC (catches TX<->TX + RX<->RX)
    await cdp.evalJs(sessionId, `document.querySelector('[data-tab="designer"]').click()`);
    await sleep(100);
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`);
    await cdp.waitFor(sessionId, `window.boardlab.state().viewMode === 'schematic' && !window.boardlab.state().busy`, 8_000);
    await cdp.evalJs(sessionId, `document.querySelector('[data-tab="checks"]').click()`);
    await sleep(220);
    const ercBadInfo = await cdp.evalJs(
      sessionId,
      `(() => {
        const s = window.boardlab.state();
        const erc = s.history[s.cursor].project.erc;
        return { errors: erc.error_count, codes: erc.issues.map(i => i.code), fixVisible: !document.getElementById('fix-uart-btn').hidden };
      })()`
    );
    assert.equal(ercBadInfo.errors, 2);
    assert.ok(ercBadInfo.codes.includes('output_conflict'));
    assert.ok(ercBadInfo.codes.includes('input_undriven'));
    assert.equal(ercBadInfo.fixVisible, true);
    await cdp.shot(sessionId, shotDir, 'desktop-03-schematic-erc-conflict.png');
    await checkErcSelection(cdp, sessionId, false);

    // Click 1-step Fix UART TX<->TX crossover -> verify 0 errors -> verify Undo restores 2 errors -> Redo restores 0!
    await cdp.evalJs(sessionId, `document.getElementById('fix-uart-btn').click()`);
    await cdp.waitFor(
      sessionId,
      `window.boardlab.state().history[window.boardlab.state().cursor].project.erc.error_count === 0`,
      8_000
    );
    await cdp.evalJs(sessionId, `document.getElementById('undo-btn').click()`);
    await cdp.waitFor(
      sessionId,
      `window.boardlab.state().history[window.boardlab.state().cursor].project.erc.error_count === 2`,
      5_000
    );
    await cdp.evalJs(sessionId, `document.getElementById('redo-btn').click()`);
    await cdp.waitFor(
      sessionId,
      `window.boardlab.state().history[window.boardlab.state().cursor].project.erc.error_count === 0`,
      5_000
    );

    await checkCanvasGestures(cdp, sessionId, 'schematic', false);
    await checkShortcuts(cdp, sessionId, 'schematic');

    // Back to Designer -> Compile to KiCad 9 PCB -> Autoroute in WASM -> DRC + Apply -> Export Gerbers!
    await cdp.evalJs(sessionId, `document.querySelector('[data-tab="designer"]').click()`);
    await sleep(100);
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`); // Compile PCB
    await cdp.waitFor(
      sessionId,
      `Boolean(window.boardlab.state().viewMode === 'pcb' && window.boardlab.state().history[window.boardlab.state().cursor]?.board && !window.boardlab.state().busy)`,
      15_000
    );
    await sleep(150);

    await checkNetReveal(cdp, sessionId, false);
    await checkBom(cdp, sessionId, shotDir, false, 'pcb');
    await checkOpenNets(cdp, sessionId, shotDir, false);
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`); // Autoroute in WASM
    await cdp.waitFor(
      sessionId,
      `Boolean(window.boardlab.state().proposal && !window.boardlab.state().busy)`,
      25_000
    );
    const zigProp = await cdp.evalJs(
      sessionId,
      `(() => {
        const p = window.boardlab.state().proposal;
        return {
          engine: p.engine,
          openAfter: p.diff.open_after,
          vias: p.diff.vias_after,
          drcErrors: p.drc.error_count,
          drcWarnings: p.drc.warning_count,
          keepouts: p.inspect.keepouts.length,
          antennaKeepouts: p.inspect.keepouts.filter(k => k.pts.length === 4).length,
        };
      })()`
    );
    assert.equal(zigProp.engine, 'wasm');
    assert.equal(zigProp.openAfter, 0, 'Zigbee dongle must route to 0 open connections in browser WASM');
    assert.equal(zigProp.drcErrors, 0, 'Zigbee dongle must pass DRC with 0 errors');
    assert.equal(zigProp.drcWarnings, 0);
    assert.equal(zigProp.antennaKeepouts, 2, 'Zigbee antenna keepout must be active on F.Cu + B.Cu');
    assert.equal(zigProp.keepouts, 6, '2 antenna keepouts + 4 USB-C NPTH alignment hole keepouts');

    // Run DRC & apply proposal
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`);
    await cdp.waitFor(
      sessionId,
      `Boolean(!window.boardlab.state().proposal && window.boardlab.state().history[window.boardlab.state().cursor]?.board?.inspect?.stats?.open_connections === 0 && !window.boardlab.state().busy)`,
      15_000
    );
    await checkAppliedNets(cdp, sessionId);
    await sleep(220);
    await cdp.shot(sessionId, shotDir, 'desktop-04-zigbee-routed-pcb.png');

    await checkCanvasGestures(cdp, sessionId, 'pcb', false);
    await checkShortcuts(cdp, sessionId, 'pcb');

    // Export RS-274X Gerbers & Excellon drill
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`);
    await cdp.waitFor(sessionId, `Boolean(window.boardlab.state().fabCache && !window.boardlab.state().busy)`, 15_000);
    const zigFab = await cdp.evalJs(
      sessionId,
      `(() => {
        const f = window.boardlab.state().fabCache;
        return { count: f.files.length, names: f.files.map(x => x.name) };
      })()`
    );
    assert.ok(zigFab.names.includes('zigbee-dongle-F_Cu.gtl'));
    assert.ok(zigFab.names.includes('zigbee-dongle-PTH.drl'));
    await cdp.evalJs(sessionId, `document.querySelector('[data-tab="export"]').click()`);
    await sleep(160);
    await cdp.shot(sessionId, shotDir, 'desktop-05-zigbee-export.png');
    await cdp.evalJs(sessionId, `document.querySelector('[data-tab="designer"]').click()`);

    // =========================================================================
    // 2. Live MCP client -> relay -> Chrome tab round trip (Step 2 + Step 1!)
    // =========================================================================
    console.log('2) Live MCP client -> relay -> Chrome tab (Step 2 schematic/PCB PNG + Step 1 sonde_xilinx/ecc83 + consent gate)...');
    const mcpUrl = await cdp.evalJs(sessionId, `window.boardlab.bridge().address`);
    const client = new Client({ name: 'boardlab-e2e-mcp', version: '0.2.0' });
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
    await client.connect(transport);
    try {
      const st = await client.callTool({ name: 'boardlab_status', arguments: {} });
      const stJson = JSON.parse(st.content[0].text);
      assert.equal(stJson.connected, true);
      assert.equal(stJson.mode, 'tab-relay');
      assert.ok(stJson.tools >= 25, 'Live browser tab should advertise all Step 1 + Step 2 MCP tools');

      // An incoming MCP event is not a local send. Keep the reader at the top.
      const log = "document.getElementById('chat-log')";
      const jump = "document.getElementById('chat-jump-btn')";
      const bottom = `${log}.scrollHeight - ${log}.clientHeight - ${log}.scrollTop`;
      await cdp.evalJs(sessionId, `${log}.scrollTop = 0`);
      assert.ok(await cdp.evalJs(sessionId, bottom) > 250);
      const ps = await client.callTool({ name: 'project_status', arguments: {} });
      await cdp.waitFor(sessionId, `!${jump}.hidden`, 3000);
      assert.equal(await cdp.evalJs(sessionId, `${log}.scrollTop`), 0);
      await cdp.evalJs(sessionId, "document.getElementById('chat-input').value = 'Explain this'; document.getElementById('chat-form').requestSubmit()");
      await cdp.waitFor(sessionId, `${jump}.hidden && ${bottom} <= 1`, 3000);
      assert.ok(!ps.isError);
      const psJson = JSON.parse(ps.content[0].text);
      assert.equal(psJson.active, true);
      assert.equal(psJson.erc.passed, true);
      assert.equal(psJson.pcb_compiled, true);

      const pinout = await client.callTool({ name: 'inspect_pinout', arguments: { ref: 'J2' } });
      assert.equal(JSON.parse(pinout.content[0].text).components[0].pins[1].net, 'SWDIO');

      // Live PNG previews from BOTH Schematic canvas AND PCB canvas!
      for (const vm of ['blocks', 'schematic', 'pcb']) {
        const prev = await client.callTool({ name: 'preview_board', arguments: { view_mode: vm, width: 720, height: 460 } });
        assert.ok(!prev.isError, `preview_board(${vm}) failed`);
        assert.equal(prev.content[0].type, 'image');
        assert.equal(prev.content[0].mimeType, 'image/png');
        const pngBytes = Buffer.from(prev.content[0].data, 'base64');
        assert.deepEqual([...pngBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
        assert.ok(pngBytes.length > 4000);
      }

      // Regression C1: MCP add_symbol with HTML/XSS payload in ref must be rejected cleanly
      const xssAttempt = await client.callTool({
        name: 'add_symbol',
        arguments: { ref: '<img src=x onerror=window.__xss=1>', symbol_id: 'usb_a_4p' },
      });
      assert.equal(xssAttempt.isError, true, 'XSS ref payload must be rejected by add_symbol');
      const xssFlag = await cdp.evalJs(sessionId, `Boolean(window.__xss)`);
      assert.equal(xssFlag, false, 'No script execution from MCP payload');

      // Step 1 regression: Sonde Xilinx WASM bit-exact t720 SHA-256
      const loadSonde = await client.callTool({ name: 'load_board', arguments: { demo: 'sonde_xilinx' } });
      assert.ok(!loadSonde.isError);
      const routeSonde = await client.callTool({
        name: 'route_board',
        arguments: { engine: 'wasm', max_passes: 40, seed: 0, apply: true },
      });
      assert.ok(!routeSonde.isError);
      const sondeJson = JSON.parse(routeSonde.content[0].text);
      assert.equal(sondeJson.engine, 'wasm');
      assert.equal(
        sondeJson.sha256,
        'cfbe686ff3fa9c208b9efdc685a644dc40332838d62b3af343167733d883e047',
        'Sonde Xilinx browser WASM output must still match t720 SHA-256'
      );

      // Step 1 regression: UI consent gate blocks MCP server routing until user explicitly checks checkbox
      const loadEcc = await client.callTool({ name: 'load_board', arguments: { demo: 'ecc83' } });
      assert.ok(!loadEcc.isError);
      const refusedServer = await client.callTool({
        name: 'route_board',
        arguments: { engine: 'server', server_consent: true, deterministic: true, apply: true },
      });
      assert.equal(refusedServer.isError, true, 'MCP server_consent must not bypass UI consent checkbox');

      await cdp.evalJs(
        sessionId,
        `(() => {
          document.querySelector('[data-tab="route"]').click();
          document.getElementById('eng-server').click();
          const chk = document.getElementById('server-consent-chk');
          chk.checked = true;
          chk.dispatchEvent(new Event('change'));
          document.querySelector('[data-tab="designer"]').click();
        })()`
      );
      const srvRoute = await client.callTool({
        name: 'route_board',
        arguments: { engine: 'server', deterministic: true, apply: true },
      });
      assert.ok(!srvRoute.isError);
      const srvJson = JSON.parse(srvRoute.content[0].text);
      assert.equal(srvJson.sha256, '75f453cc900cf0f6cb98b3d8ff7b195d609082e6f0aed286cf83d814445e24ee');

      // Dark mode desktop screenshot on ECC83 routed PCB (showing MCP live activity + dark theme)
      await cdp.evalJs(sessionId, `document.getElementById('theme-btn').click()`);
      await sleep(180);
      await cdp.shot(sessionId, shotDir, 'desktop-06-dark-theme.png');
      await cdp.evalJs(sessionId, `document.getElementById('theme-btn').click()`);
      const callTool = async (name, args = {}) => {
        const reply = await client.callTool({ name, arguments: args });
        if (reply.isError) throw new Error(reply.content[0].text);
        return JSON.parse(reply.content[0].text);
      };
      await checkReroute(cdp, sessionId, shotDir, false, callTool);
      await checkManualRouting(cdp, sessionId, shotDir, false, callTool);
    } finally {
      await client.close();
      await transport.close();
    }
    // Disconnect MCP cleanly before testing unconnected Demo mode on Mobile & BYOK tabs
    await cdp.evalJs(sessionId, `window.boardlab.disconnectBridge()`);
    await cdp.waitFor(sessionId, `window.boardlab.bridge().status === 'off'`, 5_000);
    await checkDrcIssues(cdp, sessionId, shotDir, false);
    await checkStalePcb(cdp, sessionId, shotDir, false, profileDir);
    await checkRevisionHistory(cdp, sessionId, shotDir, false);
    await checkExportWarnings(cdp, sessionId, shotDir, false, { profileDir });
    await checkViewPngs(cdp, sessionId, shotDir, false, profileDir);
    await checkAssemble(cdp, sessionId, shotDir, false);
    await checkTraceCurrent(cdp, sessionId, shotDir, false);
    await checkImpedance(cdp, sessionId, shotDir, false);
    await checkLengthMatch(cdp, sessionId, shotDir, false, { profileDir });
    await checkPinout(cdp, sessionId, shotDir, false, { profileDir });
    await checkDrills(cdp, sessionId, shotDir, false, profileDir);
    await checkDfm(cdp, sessionId, shotDir, false);
    await checkCopperBalance(cdp, sessionId, shotDir, false);
    await checkFabDrawing(cdp, sessionId, shotDir, false, { profileDir });
    await checkPanel(cdp, sessionId, shotDir, false, { profileDir });
    await checkProjectFile(cdp, shotDir, false, profileDir);
    await checkDragDrop(cdp, sessionId, shotDir, false);

    // =========================================================================
    // 3. Mobile viewport (390x844) — Blocks, Parts, Schematic+ERC, Routed PCB
    // =========================================================================
    console.log('3) Mobile (390x844): zero horizontal overflow across Blocks, Parts, Schematic+ERC, and Routed Zigbee PCB...');
    const { targetId: mobTargetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: mobSession } = await cdp.send('Target.attachToTarget', { targetId: mobTargetId, flatten: true });
    await cdp.send('Page.enable', {}, mobSession);
    await cdp.send('Runtime.enable', {}, mobSession);
    await cdp.send('Log.enable', {}, mobSession);
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
      mobSession
    );
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 }, mobSession);
    await cdp.send('Page.navigate', { url: `${baseUrl}/` }, mobSession);
    await cdp.waitFor(
      mobSession,
      `Boolean(window.boardlab && window.boardlab.state().cursor === 0 && window.boardlab.state().history[0]?.project)`,
      20_000
    );
    await sleep(250);

    const mobBlocks = await cdp.evalJs(
      mobSession,
      `(() => ({
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        modeTitle: document.getElementById('chat-mode-title')?.textContent?.trim(),
        mcpBtnText: document.getElementById('mode-mcp-btn')?.textContent?.trim(),
        aiBtnText: document.getElementById('mode-ai-btn')?.textContent?.trim(),
        canvasRect: document.getElementById('schematic-canvas').getBoundingClientRect().toJSON(),
      }))()`
    );
    assert.equal(mobBlocks.overflowX, false, `Mobile Blocks overflow: ${mobBlocks.scrollW} > ${mobBlocks.innerW}`);
    assert.equal(mobBlocks.modeTitle, 'Demo · local commands', 'Unconnected tab must honestly show Demo · local commands');
    assert.equal(mobBlocks.mcpBtnText, 'Connect AI (MCP)');
    assert.equal(mobBlocks.aiBtnText, 'Browser AI (BYOK)');
    assert.ok(mobBlocks.canvasRect.height >= 160);
    await cdp.shot(mobSession, shotDir, 'mobile-01-blocks.png');

    // Mobile Parts tab
    await cdp.evalJs(mobSession, `document.querySelector('[data-tab="parts"]').click()`);
    await sleep(160);
    const mobPartsOverflow = await cdp.evalJs(mobSession, `document.documentElement.scrollWidth > window.innerWidth`);
    assert.equal(mobPartsOverflow, false, 'Mobile Parts tab must have zero horizontal overflow');
    await cdp.shot(mobSession, shotDir, 'mobile-02-parts.png');
    await checkCosts(cdp, mobSession, shotDir, true, profileDir);
    await checkBom(cdp, mobSession, shotDir, true, 'schematic');

    // Mobile Schematic + Checks (ERC conflict)
    await cdp.evalJs(mobSession, `document.querySelector('[data-mode="schematic"]').click()`);
    await cdp.evalJs(mobSession, `document.querySelector('[data-tab="checks"]').click()`);
    await sleep(220);
    const mobSchOverflow = await cdp.evalJs(mobSession, `document.documentElement.scrollWidth > window.innerWidth`);
    assert.equal(mobSchOverflow, false, 'Mobile Schematic + Checks must have zero horizontal overflow');
    await cdp.shot(mobSession, shotDir, 'mobile-03-schematic-erc.png');
    await checkErcSelection(cdp, mobSession, true);

    // Fix UART, compile, route in WASM, and screenshot Mobile Routed Zigbee PCB
    await cdp.evalJs(mobSession, `document.getElementById('fix-uart-btn').click()`);
    await cdp.waitFor(
      mobSession,
      `window.boardlab.state().history[window.boardlab.state().cursor].project.erc.error_count === 0`,
      8_000
    );
    await checkCanvasGestures(cdp, mobSession, 'schematic', true);
    await cdp.evalJs(mobSession, `window.boardlab.run('compile_to_pcb', {})`);
    await cdp.waitFor(
      mobSession,
      `Boolean(window.boardlab.state().history[window.boardlab.state().cursor]?.board && !window.boardlab.state().busy)`,
      15_000
    );
    await checkNetReveal(cdp, mobSession, true);
    await checkBom(cdp, mobSession, shotDir, true, 'pcb');
    await checkOpenNets(cdp, mobSession, shotDir, true);
    await cdp.evalJs(mobSession, `window.boardlab.run('route_board', { engine: 'wasm', max_passes: 40, apply: true })`);
    await cdp.waitFor(
      mobSession,
      `Boolean(window.boardlab.state().history[window.boardlab.state().cursor]?.board?.inspect?.stats?.open_connections === 0 && !window.boardlab.state().busy)`,
      25_000
    );
    await checkAppliedNets(cdp, mobSession);
    await sleep(250);
    const mobPcbOverflow = await cdp.evalJs(mobSession, `document.documentElement.scrollWidth > window.innerWidth`);
    assert.equal(mobPcbOverflow, false, 'Mobile routed PCB must have zero horizontal overflow');
    await cdp.shot(mobSession, shotDir, 'mobile-04-zigbee-routed-pcb.png');

    await checkCanvasGestures(cdp, mobSession, 'pcb', true);

    // Regression M7: verify mobile stale-PCB banner docks statically (not position: absolute over canvas!)
    await cdp.evalJs(mobSession, `window.boardlab.run('set_requirement', { key: 'usb_connector', value: 'USB-A', status: 'confirmed' })`);
    await cdp.waitFor(mobSession, `!document.getElementById('stale-banner').hidden`, 5_000);
    const mobStalePos = await cdp.evalJs(
      mobSession,
      `getComputedStyle(document.getElementById('stale-banner')).position`
    );
    assert.equal(mobStalePos, 'static', 'Mobile stale banner must dock statically in flex layout');
    await cdp.evalJs(mobSession, `document.querySelector('[data-tab="route"]').click()`);
    assert.equal(await checkOpenRows(cdp, mobSession, 'outdated routed PCB'), 0);
    await checkDrcIssues(cdp, mobSession, shotDir, true);
    await checkStalePcb(cdp, mobSession, shotDir, true, profileDir);
    await checkRevisionHistory(cdp, mobSession, shotDir, true);
    await checkExportWarnings(cdp, mobSession, shotDir, true, { profileDir });
    await checkViewPngs(cdp, mobSession, shotDir, true, profileDir);
    await checkAssemble(cdp, mobSession, shotDir, true);
    await checkTraceCurrent(cdp, mobSession, shotDir, true);
    await checkImpedance(cdp, mobSession, shotDir, true);
    await checkLengthMatch(cdp, mobSession, shotDir, true, { profileDir });
    await checkPinout(cdp, mobSession, shotDir, true, { profileDir });
    await checkDrills(cdp, mobSession, shotDir, true, profileDir);
    await checkDfm(cdp, mobSession, shotDir, true);
    await checkCopperBalance(cdp, mobSession, shotDir, true);
    await checkFabDrawing(cdp, mobSession, shotDir, true, { profileDir });
    await checkPanel(cdp, mobSession, shotDir, true, { profileDir });
    await checkProjectFile(cdp, shotDir, true, profileDir);
    await checkReroute(cdp, mobSession, shotDir, true);
    await checkManualRouting(cdp, mobSession, shotDir, true);
    await checkWorkspaceLayout(cdp, mobSession, shotDir);
    await checkDragDrop(cdp, mobSession, shotDir, true);

    // =========================================================================
    // 4. Browser AI (BYOK / Local OpenAI-compatible mock) in real Chrome
    // =========================================================================
    console.log('4) Browser AI (BYOK): honest Demo mode -> sessionStorage key hygiene -> streamed tool call fixing ERC -> Stop button -> Clear key...');
    const mockAi = await startMockOpenAiServer();
    try {
      const { targetId: aiTargetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId: aiSession } = await cdp.send('Target.attachToTarget', { targetId: aiTargetId, flatten: true });
      await cdp.send('Page.enable', {}, aiSession);
      await cdp.send('Runtime.enable', {}, aiSession);
      await cdp.send('Log.enable', {}, aiSession);
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
        aiSession
      );
      await cdp.send('Page.navigate', { url: `${baseUrl}/` }, aiSession);
      await cdp.waitFor(
        aiSession,
        `Boolean(window.boardlab && window.boardlab.state().cursor === 0 && window.boardlab.state().history[0]?.project)`,
        20_000
      );
      await sleep(180);

      // Verify initial honest Demo state (no MCP, no BYOK) and short chat hides Jump to latest
      const initMode = await cdp.evalJs(
        aiSession,
        `(() => {
          const log = document.getElementById('chat-log');
          const jump = document.getElementById('chat-jump-btn');
          return {
            title: document.getElementById('chat-mode-title')?.textContent?.trim(),
            mcpVisible: !document.getElementById('mode-mcp-btn').hidden,
            aiVisible: !document.getElementById('mode-ai-btn').hidden,
            ercErrors: window.boardlab.state().history[0].project.erc.error_count,
            shortChat: log.scrollHeight <= log.clientHeight + 2,
            jumpHidden: jump.hidden,
          };
        })()`
      );
      assert.equal(initMode.title, 'Demo · local commands');
      assert.equal(initMode.mcpVisible, true);
      assert.equal(initMode.aiVisible, true);
      assert.equal(initMode.ercErrors, 2);
      assert.equal(initMode.shortChat, true, 'Initial Zigbee chat should fit without scrolling on desktop');
      assert.equal(initMode.jumpHidden, true, 'Short chat must hide Jump to latest');

      // Open Browser AI settings modal, configure local OpenAI-compatible mock endpoint (sessionStorage default)
      const testToken = 'boardlab-e2e-mock-token-999';
      await cdp.evalJs(aiSession, `document.getElementById('mode-ai-btn').click()`);
      await cdp.waitFor(aiSession, `!document.getElementById('modal-backdrop').hidden && document.getElementById('ai-provider-select')`, 5_000);
      await cdp.shot(aiSession, shotDir, 'desktop-07-byok-settings-modal.png');

      await cdp.evalJs(
        aiSession,
        `(() => {
          const prov = document.getElementById('ai-provider-select');
          prov.value = 'custom';
          prov.dispatchEvent(new Event('change'));
          document.getElementById('ai-url-input').value = ${JSON.stringify(mockAi.baseUrl)};
          document.getElementById('ai-model-input').value = 'e2e-mock-designer';
          document.getElementById('ai-key-input').value = ${JSON.stringify(testToken)};
          // Leave rememberKey unchecked (sessionStorage default)
          document.getElementById('ai-save-btn').click();
        })()`
      );
      await cdp.waitFor(aiSession, `document.getElementById('modal-backdrop').hidden && window.boardlab.ai().active`, 5_000);

      // Key hygiene checks: bound JSON in sessionStorage ONLY, NOT in localStorage, NOT in window.boardlab.ai(), NOT in DOM HTML!
      const keyAudit = await cdp.evalJs(
        aiSession,
        `(() => {
          const tok = ${JSON.stringify(testToken)};
          const expectedOrigin = new URL(${JSON.stringify(mockAi.baseUrl)}).origin;
          let sessRec = null;
          try { sessRec = JSON.parse(sessionStorage.getItem('boardlab.ai.key') || 'null'); } catch {}
          return {
            inSessionBound: Boolean(sessRec && sessRec.provider === 'custom' && sessRec.origin === expectedOrigin && sessRec.key === tok),
            inLocal: localStorage.getItem('boardlab.ai.key') !== null,
            inPublicAi: JSON.stringify(window.boardlab.ai()).includes(tok),
            inDomHtml: document.documentElement.innerHTML.includes(tok),
            modeTitle: document.getElementById('chat-mode-title')?.textContent?.trim(),
            modeNote: document.getElementById('chat-mode-note')?.textContent?.trim(),
          };
        })()`
      );
      assert.equal(keyAudit.inSessionBound, true, 'Key must be stored as bound {provider,origin,key} in sessionStorage by default');
      assert.equal(keyAudit.inLocal, false, 'Key must NOT be in localStorage unless Remember is checked');
      assert.equal(keyAudit.inPublicAi, false, 'Key must NEVER appear in window.boardlab.ai()');
      assert.equal(keyAudit.inDomHtml, false, 'Key must NEVER appear in DOM HTML');
      assert.ok(keyAudit.modeTitle.includes('e2e-mock-designer'));

      // Send a real chat prompt -> streams text + executes connect_pins tool fixing ERC 2 -> 0!
      await cdp.evalJs(
        aiSession,
        `(() => {
          const inp = document.getElementById('chat-input');
          inp.value = 'Please fix the UART ERC error.';
          document.getElementById('chat-form').requestSubmit();
        })()`
      );
      await cdp.waitFor(
        aiSession,
        `!window.boardlab.ai().running && window.boardlab.state().history[window.boardlab.state().cursor].project.erc.error_count === 0 && document.getElementById('chat-log').textContent.includes('ERC now reports 0 errors')`,
        15_000
      );
      assert.equal(mockAi.seen[0].auth, `Bearer ${testToken}`);
      await cdp.shot(aiSession, shotDir, 'desktop-08-byok-streamed-tool-call.png');

      // Fill the chat log with real demo commands (USB-A/USB-C swaps) so #chat-log overflows
      for (const btnId of ['swap-usba-btn', 'swap-usbc-btn', 'swap-usba-btn', 'swap-usbc-btn']) {
        const beforeCount = await cdp.evalJs(aiSession, `window.boardlab.state().messages.length`);
        await cdp.evalJs(aiSession, `document.getElementById(${JSON.stringify(btnId)}).click()`);
        await cdp.waitFor(aiSession, `window.boardlab.state().messages.length >= ${beforeCount + 2}`, 5_000);
      }
      const filled = await cdp.evalJs(
        aiSession,
        `(() => {
          const log = document.getElementById('chat-log');
          return {
            overflow: log.scrollHeight - log.clientHeight,
            nearBottom: log.scrollHeight - log.clientHeight - log.scrollTop <= 16,
            jumpHidden: document.getElementById('chat-jump-btn').hidden,
          };
        })()`
      );
      assert.ok(filled.overflow > 250, `Expected overflowing chat log, got overflow ${filled.overflow}px`);
      assert.equal(filled.nearBottom, true, 'Auto-follow should keep filled chat at bottom');
      assert.equal(filled.jumpHidden, true, 'At bottom of filled chat, Jump to latest must stay hidden');

      // Controlled local streaming: preserve reading position, open .msg-trace, and keyboard focus
      mockAi.setControlled(true);
      await cdp.evalJs(aiSession, "document.getElementById('chat-log').scrollTop = 0");
      const stream1Promise = mockAi.waitForStream();
      await cdp.evalJs(
        aiSession,
        `(() => {
          const inp = document.getElementById('chat-input');
          inp.value = 'Review power rails and antenna keepout.';
          document.getElementById('chat-form').requestSubmit();
        })()`
      );
      const stream1 = await stream1Promise;
      await cdp.waitFor(
        aiSession,
        `window.boardlab.ai().running && document.getElementById('chat-log').textContent.includes('Inspecting schematic nets...')`,
        8_000
      );

      // A local AI prompt resumes follow. A real click opening a visible trace
      // while following must suspend it before the very next text delta.
      const trace = "[...document.querySelectorAll('#chat-log .msg-trace summary')].at(-1)";
      const position = () => cdp.evalJs(aiSession, `(() => {
        const log = document.getElementById('chat-log');
        const summary = ${trace};
        return {
          offset: summary.getBoundingClientRect().top - log.getBoundingClientRect().top,
          open: summary.parentElement.open,
          distance: log.scrollHeight - log.clientHeight - log.scrollTop,
        };
      })()`);
      const following = await position();
      assert.ok(following.distance <= 1 && following.offset > 0, 'Own send should show the new prompt');
      await cdp.click(aiSession, trace);
      const opened = await position();
      assert.ok(opened.open && opened.distance > 16);
      stream1.push('Trace opened during streaming.\n');
      await cdp.waitFor(aiSession, "document.getElementById('chat-log').textContent.includes('Trace opened during streaming.')", 3000);
      assert.ok(Math.abs((await position()).offset - opened.offset) < 1, 'Opening a trace must stop auto-follow');
      await cdp.click(aiSession, trace);

      // Open an older command's trace, focus its summary, and scroll up to read it
      const beforeScroll = await cdp.evalJs(
        aiSession,
        `(() => {
          const log = document.getElementById('chat-log');
          const older = [...log.querySelectorAll('article[data-msg-id]')].find((el) => el.querySelector('details.msg-trace'));
          const details = older.querySelector('details.msg-trace');
          const summary = details.querySelector('summary');
          summary.click();
          summary.focus();
          log.scrollTop = Math.max(0, older.offsetTop - 10);
          return {
            msgId: older.dataset.msgId,
            scrollTop: log.scrollTop,
            offsetTop: older.getBoundingClientRect().top - log.getBoundingClientRect().top,
            traceOpen: details.open,
            summaryFocused: document.activeElement === summary,
          };
        })()`
      );
      await sleep(80);
      assert.equal(beforeScroll.traceOpen, true);
      assert.equal(beforeScroll.summaryFocused, true);

      const readScrollState = (msgId) =>
        cdp.evalJs(
          aiSession,
          `(() => {
            const log = document.getElementById('chat-log');
            const jump = document.getElementById('chat-jump-btn');
            const older = log.querySelector('[data-msg-id="${msgId}"]');
            const details = older?.querySelector('details.msg-trace');
            const summary = details?.querySelector('summary');
            return {
              scrollTop: log.scrollTop,
              nearBottom: log.scrollHeight - log.clientHeight - log.scrollTop <= 16,
              offsetTop: older ? older.getBoundingClientRect().top - log.getBoundingClientRect().top : null,
              traceOpen: Boolean(details?.open),
              summaryFocused: Boolean(summary && document.activeElement === summary),
              jumpHidden: jump.hidden,
              jumpText: jump.textContent.trim(),
            };
          })()`
        );

      // Stream text deltas while scrolled up -> reading place, open trace, and focus stay put; Jump to latest appears
      stream1.push('Checking 3V3 LDO decoupling and thermal pad.\nDelta line 1\nDelta line 2\nDelta line 3\n');
      await cdp.waitFor(aiSession, `document.getElementById('chat-log').textContent.includes('Delta line 3')`, 5_000);
      const afterDelta1 = await readScrollState(beforeScroll.msgId);
      assert.ok(Math.abs(afterDelta1.offsetTop - beforeScroll.offsetTop) <= 1.5, 'Reading anchor moved on delta 1');
      assert.ok(Math.abs(afterDelta1.scrollTop - beforeScroll.scrollTop) <= 1.5, 'scrollTop moved on delta 1');
      assert.equal(afterDelta1.traceOpen, true, 'Open .msg-trace collapsed on delta 1');
      assert.equal(afterDelta1.summaryFocused, true, 'Keyboard focus lost on delta 1');
      assert.equal(afterDelta1.jumpHidden, false, 'Jump to latest must appear when stream updates offscreen');
      assert.ok(afterDelta1.jumpText.includes('Jump to latest'));

      stream1.push('Checking CC2652P RF keepout and USB CC pull-downs.\nDelta line 4\nDelta line 5\n');
      await cdp.waitFor(aiSession, `document.getElementById('chat-log').textContent.includes('Delta line 5')`, 5_000);
      const afterDelta2 = await readScrollState(beforeScroll.msgId);
      assert.ok(Math.abs(afterDelta2.offsetTop - beforeScroll.offsetTop) <= 1.5, 'Reading anchor moved on delta 2');
      assert.equal(afterDelta2.traceOpen, true, 'Open .msg-trace collapsed on delta 2');
      assert.equal(afterDelta2.summaryFocused, true, 'Keyboard focus lost on delta 2');
      assert.equal(afterDelta2.jumpHidden, false);

      // Final stream completion triggers full renderAll() redraw -> reading place, open trace, and focus must hold
      stream1.finish('Power rails and RF keepout verified.');
      await cdp.waitFor(
        aiSession,
        `!window.boardlab.ai().running && document.getElementById('chat-log').textContent.includes('Power rails and RF keepout verified.')`,
        8_000
      );
      const afterFinalRedraw = await readScrollState(beforeScroll.msgId);
      assert.ok(Math.abs(afterFinalRedraw.offsetTop - beforeScroll.offsetTop) <= 1.5, 'Reading anchor moved on final redraw');
      assert.ok(Math.abs(afterFinalRedraw.scrollTop - beforeScroll.scrollTop) <= 1.5, 'scrollTop moved on final redraw');
      assert.equal(afterFinalRedraw.traceOpen, true, 'Open .msg-trace collapsed on final redraw');
      assert.equal(afterFinalRedraw.summaryFocused, true, 'Keyboard focus lost on final redraw');
      assert.equal(afterFinalRedraw.jumpHidden, false, 'Jump to latest must stay visible after offscreen final redraw');
      await cdp.shot(aiSession, shotDir, 'desktop-09-chat-jump-to-latest.png');

      // Clicking Jump to latest jumps back to the end and hides the button
      await cdp.evalJs(aiSession, `document.getElementById('chat-jump-btn').click()`);
      await sleep(80);
      const afterJump = await readScrollState(beforeScroll.msgId);
      assert.equal(afterJump.nearBottom, true, 'Jump to latest must scroll to bottom');
      assert.equal(afterJump.jumpHidden, true, 'Jump to latest must hide once at bottom');

      // Manual return to bottom clears Jump to latest and resumes auto-follow
      const stream2Promise = mockAi.waitForStream();
      await cdp.evalJs(
        aiSession,
        `(() => {
          const inp = document.getElementById('chat-input');
          inp.value = 'Summarize BOM feeder mix.';
          document.getElementById('chat-form').requestSubmit();
        })()`
      );
      const stream2 = await stream2Promise;
      await cdp.waitFor(
        aiSession,
        `window.boardlab.ai().running && document.getElementById('chat-log').textContent.includes('Summarize BOM feeder mix.')`,
        8_000
      );
      const stream2Start = await readScrollState(beforeScroll.msgId);
      assert.equal(stream2Start.nearBottom, true, 'Auto-follow should resume after Jump to latest');
      assert.equal(stream2Start.jumpHidden, true);

      await cdp.evalJs(aiSession, `document.getElementById('chat-log').scrollTop = 0`);
      await sleep(80);
      stream2.push('Basic passives cover most BOM lines.\nManual check line 1\nManual check line 2\n');
      await cdp.waitFor(aiSession, `document.getElementById('chat-log').textContent.includes('Manual check line 2')`, 5_000);
      const whileScrolledUp2 = await readScrollState(beforeScroll.msgId);
      assert.equal(whileScrolledUp2.nearBottom, false);
      assert.equal(whileScrolledUp2.jumpHidden, false);

      // Manually scroll back to bottom -> button hides and subsequent deltas auto-follow
      await cdp.evalJs(aiSession, `(() => { const l = document.getElementById('chat-log'); l.scrollTop = l.scrollHeight; })()`);
      await cdp.waitFor(aiSession, `document.getElementById('chat-jump-btn').hidden`, 4_000);
      stream2.push('Extended feeders remain minimal.\nManual follow line 3\nManual follow line 4\n');
      stream2.finish('BOM feeder summary done.');
      await cdp.waitFor(
        aiSession,
        `!window.boardlab.ai().running && document.getElementById('chat-log').textContent.includes('BOM feeder summary done.')`,
        8_000
      );
      const afterManualReturn = await readScrollState(beforeScroll.msgId);
      assert.equal(afterManualReturn.nearBottom, true, 'Manual return to bottom must resume auto-follow');
      assert.equal(afterManualReturn.jumpHidden, true);

      // Stop button while scrolled up preserves reading place and open trace
      const stream3Promise = mockAi.waitForStream();
      await cdp.evalJs(
        aiSession,
        `(() => {
          const inp = document.getElementById('chat-input');
          inp.value = 'Analyze slowly';
          document.getElementById('chat-form').requestSubmit();
        })()`
      );
      const stream3 = await stream3Promise;
      await cdp.waitFor(
        aiSession,
        `window.boardlab.ai().running && !document.getElementById('chat-stop-btn').hidden`,
        8_000
      );
      const beforeStop = await cdp.evalJs(
        aiSession,
        `(() => {
          const log = document.getElementById('chat-log');
          const older = log.querySelector('[data-msg-id="${beforeScroll.msgId}"]');
          log.scrollTop = Math.max(0, older.offsetTop - 10);
          return {
            scrollTop: log.scrollTop,
            offsetTop: older.getBoundingClientRect().top - log.getBoundingClientRect().top,
            traceOpen: Boolean(older.querySelector('details.msg-trace')?.open),
          };
        })()`
      );
      await sleep(80);
      stream3.push('Inspecting layout slowly...\nSlow line 1\nSlow line 2\n');
      await cdp.waitFor(aiSession, `document.getElementById('chat-log').textContent.includes('Slow line 2')`, 5_000);
      await cdp.evalJs(aiSession, `document.getElementById('chat-stop-btn').click()`);
      await cdp.waitFor(
        aiSession,
        `!window.boardlab.ai().running && document.getElementById('chat-stop-btn').hidden && document.getElementById('chat-log').textContent.includes('Stopped')`,
        8_000
      );
      const afterStop = await readScrollState(beforeScroll.msgId);
      assert.ok(Math.abs(afterStop.offsetTop - beforeStop.offsetTop) <= 1.5, 'Stop must preserve reading anchor');
      assert.equal(afterStop.traceOpen, true, 'Stop must preserve open .msg-trace');
      assert.equal(afterStop.jumpHidden, false, 'Jump to latest stays available after Stop while scrolled up');

      // Small-step trackpad wheel scroll upward during rapid 25 ms streaming on desktop
      await cdp.evalJs(aiSession, `document.getElementById('chat-jump-btn').click()`);
      await sleep(60);
      const streamWheelPromise = mockAi.waitForStream();
      await cdp.evalJs(
        aiSession,
        `(() => {
          const inp = document.getElementById('chat-input');
          inp.value = 'Stream rapid updates for wheel test';
          document.getElementById('chat-form').requestSubmit();
        })()`
      );
      const streamWheel = await streamWheelPromise;
      await cdp.waitFor(aiSession, `window.boardlab.ai().running`, 8_000);
      let wheelTick = 0;
      const wheelTimer = setInterval(() => {
        wheelTick += 1;
        streamWheel.push(`Wheel chunk ${wheelTick}\n`);
      }, 25);
      try {
        const logCenter = await cdp.evalJs(
          aiSession,
          `(() => {
            const r = document.getElementById('chat-log').getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`
        );
        for (let i = 0; i < 6; i++) {
          await cdp.send(
            'Input.dispatchMouseEvent',
            { type: 'mouseWheel', x: logCenter.x, y: logCenter.y, deltaX: 0, deltaY: -4 },
            aiSession
          );
          await sleep(25);
        }
        await sleep(140);
      } finally {
        clearInterval(wheelTimer);
        streamWheel.finish('Wheel rapid stream complete.');
      }
      await cdp.waitFor(
        aiSession,
        `!window.boardlab.ai().running && document.getElementById('chat-log').textContent.includes('Wheel rapid stream complete.')`,
        8_000
      );
      const afterWheelRapid = await cdp.evalJs(
        aiSession,
        `(() => {
          const log = document.getElementById('chat-log');
          return {
            distFromBottom: log.scrollHeight - log.clientHeight - log.scrollTop,
            jumpHidden: document.getElementById('chat-jump-btn').hidden,
          };
        })()`
      );
      assert.ok(afterWheelRapid.distFromBottom > 20, `Small wheel steps must escape rapid stream (got ${afterWheelRapid.distFromBottom}px)`);
      assert.equal(afterWheelRapid.jumpHidden, false, 'Jump to latest must show after small wheel scroll during rapid stream');

      // Mobile (390x844) layout check for Jump to latest pill + slow small-step touch drag during rapid 25 ms streaming
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
        aiSession
      );
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 }, aiSession);
      await sleep(120);
      const mobJump = await cdp.evalJs(
        aiSession,
        `(() => {
          const log = document.getElementById('chat-log');
          const jump = document.getElementById('chat-jump-btn');
          const pane = document.querySelector('.inspector-pane');
          const logR = log.getBoundingClientRect();
          const jumpR = jump.getBoundingClientRect();
          const paneR = pane.getBoundingClientRect();
          return {
            overflowX: document.documentElement.scrollWidth > window.innerWidth + 1 || paneR.right > window.innerWidth + 1,
            jumpHidden: jump.hidden,
            besideInput: jumpR.top >= logR.bottom && jumpR.width <= 40 && jumpR.right <= paneR.right,
            height: log.clientHeight,
            label: jump.getAttribute('aria-label'),
          };
        })()`
      );
      assert.equal(mobJump.overflowX, false, 'Mobile Jump to latest must not overflow horizontally');
      assert.equal(mobJump.jumpHidden, false, 'Jump to latest should stay visible on mobile while scrolled up');
      assert.equal(mobJump.besideInput, true, 'Mobile jump button must leave the entire conversation unobstructed');
      assert.equal(mobJump.label, 'Jump to latest');
      assert.ok(mobJump.height >= 160, `Expected more than three lines of chat, got ${mobJump.height}px`);
      console.log(`  Mobile Browser AI: ${mobJump.height}px chat, jump beside input`);
      await cdp.shot(aiSession, shotDir, 'mobile-08-chat-jump-to-latest.png');
      const visibleButtons = button => cdp.evalJs(aiSession, `['guided-next-btn', '${button}'].every(id => {
        const rect = document.getElementById(id).getBoundingClientRect();
        return rect.width && rect.height && rect.right <= innerWidth && rect.bottom <= innerHeight;
      })`);
      assert.equal(await visibleButtons('chat-send-btn'), true);
      await cdp.tap(aiSession, "document.getElementById('chat-mode-toggle')");
      assert.ok(await cdp.evalJs(aiSession, "document.getElementById('mode-ai-btn').checkVisibility() && document.getElementById('board-kpi-strip').checkVisibility()"));
      await cdp.tap(aiSession, "document.getElementById('chat-mode-toggle')");

      await cdp.evalJs(aiSession, `document.getElementById('chat-jump-btn').click()`);
      await sleep(80);
      const mobAfterJump = await readScrollState(beforeScroll.msgId);
      assert.equal(mobAfterJump.nearBottom, true);
      assert.equal(mobAfterJump.jumpHidden, true);

      // Slow small-step touch drag upward during rapid 25 ms streaming on 390x844
      const streamTouchPromise = mockAi.waitForStream();
      await cdp.evalJs(
        aiSession,
        `(() => {
          const inp = document.getElementById('chat-input');
          inp.value = 'Stream rapid updates for mobile touch test';
          document.getElementById('chat-form').requestSubmit();
        })()`
      );
      const streamTouch = await streamTouchPromise;
      await cdp.waitFor(aiSession, `window.boardlab.ai().running`, 8_000);
      assert.equal(await visibleButtons('chat-stop-btn'), true);
      let touchTick = 0;
      const touchTimer = setInterval(() => {
        touchTick += 1;
        streamTouch.push(`Touch chunk ${touchTick}\n`);
      }, 25);
      try {
        const logBox = await cdp.evalJs(
          aiSession,
          `(() => {
            const r = document.getElementById('chat-log').getBoundingClientRect();
            return { x: r.left + r.width / 2, top: r.top + 10, height: r.height };
          })()`
        );
        const startY = logBox.top;
        await cdp.send(
          'Input.dispatchTouchEvent',
          { type: 'touchStart', touchPoints: [{ x: logBox.x, y: startY, id: 1 }] },
          aiSession
        );
        for (let step = 1; step <= 24; step++) {
          await sleep(16);
          await cdp.send(
            'Input.dispatchTouchEvent',
            { type: 'touchMove', touchPoints: [{ x: logBox.x, y: startY + step * 3, id: 1 }] },
            aiSession
          );
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, aiSession);
        await sleep(140);
      } finally {
        clearInterval(touchTimer);
        streamTouch.finish('Touch rapid stream complete.');
      }
      await cdp.waitFor(
        aiSession,
        `!window.boardlab.ai().running && document.getElementById('chat-log').textContent.includes('Touch rapid stream complete.')`,
        8_000
      );
      const afterTouchRapid = await cdp.evalJs(
        aiSession,
        `(() => {
          const log = document.getElementById('chat-log');
          return {
            distFromBottom: log.scrollHeight - log.clientHeight - log.scrollTop,
            jumpHidden: document.getElementById('chat-jump-btn').hidden,
          };
        })()`
      );
      assert.ok(afterTouchRapid.distFromBottom > 30, `Slow touch drag must escape rapid 25 ms stream (got ${afterTouchRapid.distFromBottom}px)`);
      assert.equal(afterTouchRapid.jumpHidden, false, 'Jump to latest must appear after slow touch drag during rapid stream');

      await cdp.evalJs(aiSession, `document.getElementById('chat-jump-btn').click()`);
      await sleep(80);
      const mobAfterTouchJump = await readScrollState(beforeScroll.msgId);
      assert.equal(mobAfterTouchJump.nearBottom, true);
      assert.equal(mobAfterTouchJump.jumpHidden, true);

      // Restore desktop viewport & disable controlled stream
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }, aiSession);
      await cdp.send(
        'Emulation.setDeviceMetricsOverride',
        { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
        aiSession
      );
      await sleep(80);
      mockAi.setControlled(false);

      // Clear chat -> short/empty chat hides Jump to latest
      await cdp.evalJs(aiSession, `document.getElementById('mode-ai-clear-btn').click()`);
      await sleep(80);
      const afterClearChat = await cdp.evalJs(
        aiSession,
        `({
          count: document.getElementById('chat-log').children.length,
          jumpHidden: document.getElementById('chat-jump-btn').hidden,
        })`
      );
      assert.equal(afterClearChat.count, 0);
      assert.equal(afterClearChat.jumpHidden, true);

      // Clear key via modal -> returns cleanly to Demo mode with both storages empty
      await cdp.evalJs(aiSession, `document.getElementById('mode-ai-btn').click()`);
      await cdp.waitFor(aiSession, `!document.getElementById('modal-backdrop').hidden`, 5_000);
      await cdp.evalJs(aiSession, `document.getElementById('ai-clear-key-btn').click(); document.getElementById('mode-ai-off-btn')?.click(); document.getElementById('modal-close').click();`);
      await sleep(120);
      const afterClear = await cdp.evalJs(
        aiSession,
        `({
          sessKey: sessionStorage.getItem('boardlab.ai.key'),
          locKey: localStorage.getItem('boardlab.ai.key'),
          active: window.boardlab.ai().active,
          modeTitle: document.getElementById('chat-mode-title')?.textContent?.trim(),
        })`
      );
      assert.equal(afterClear.sessKey, null);
      assert.equal(afterClear.locKey, null);
      assert.equal(afterClear.active, false);
      assert.equal(afterClear.modeTitle, 'Demo · local commands');
    } finally {
      await mockAi.close();
    }

    await checkSharedOrigin(cdp, sharedUrl, shotDir);

    assert.equal(cdp.errors.length, 0, `Browser reported console/runtime errors:\n${cdp.errors.join('\n')}`);
    console.log('ALL CHROME E2E CHECKS PASSED (0 console/page errors).');
  } finally {
    cdp?.ws.close();
    if (chrome?.proc) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        chrome.proc.once('exit', finish);
        try {
          chrome.proc.kill('SIGTERM');
        } catch {
          finish();
        }
        setTimeout(() => {
          try {
            chrome.proc.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          finish();
        }, 2500);
      });
    }
    await srv.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* best effort temp cleanup */
    }
  }
}

main().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
