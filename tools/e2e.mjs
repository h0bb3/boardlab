#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Real headless Chrome E2E verification for Kortlabbet:
//   - Desktop (1440x900) & Mobile (390x844) layout & overflow checks
//   - Real in-browser WASM autorouting (byte-identical SHA-256 verification)
//   - AI Designer guided conversation walkthrough (load -> route -> DRC -> apply -> Gerber/Excellon)
//   - Live browser-tab MCP round trip via @modelcontextprotocol/sdk (including preview_board PNG & server fallback)
//   - Light and dark theme visual screenshots

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(path.join(ROOT, 'bridge', 'package.json'));
const WebSocket = require('ws');
const { Client } = await import(path.join(ROOT, 'bridge', 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'index.js'));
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

async function launchChrome(chromeBin, userDataDir) {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-gpu',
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

  async waitFor(sessionId, expr, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.evalJs(sessionId, expr);
      if (val) return val;
      await sleep(120);
    }
    throw new Error(`Timed out waiting for: ${expr}`);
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

async function main() {
  const shotDir = process.env.E2E_SCREENSHOTS || '';
  const chromeBin = findChrome();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kortlabbet-chrome-'));
  const srv = await start({
    port: 0,
    host: '127.0.0.1',
    base: '/Kortlabbet',
    serveStatic: true,
    relayOptions: { allowLocalOrigins: true },
  });
  const baseUrl = `http://127.0.0.1:${srv.port}`;
  let chrome = null;
  let cdpWs = null;

  try {
    chrome = await launchChrome(chromeBin, profileDir);
    cdpWs = new WebSocket(chrome.wsUrl);
    await new Promise((r) => cdpWs.once('open', r));
    const cdp = new CdpSession(cdpWs);

    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);

    // 1. Desktop (1440x900)
    console.log('1) Desktop (1440x900): load, WASM route, DRC, apply, Gerber export...');
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
      sessionId
    );
    await cdp.send('Page.navigate', { url: `${baseUrl}/?connect=1` }, sessionId);

    // Wait for WASM warmup + sonde_xilinx initial load + MCP bridge connection
    await cdp.waitFor(
      sessionId,
      `Boolean(window.kortlabbet && window.kortlabbet.state().cursor === 0 && window.kortlabbet.bridge().status === 'on')`,
      20_000
    );
    await sleep(250);

    const desktopCheck = await cdp.evalJs(
      sessionId,
      `(() => {
        const s = window.kortlabbet.state();
        const cur = s.history[s.cursor];
        return {
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
          design: cur.inspect.design_name,
          open: cur.inspect.stats.open_connections,
          canvasW: document.getElementById('board-canvas').width,
          canvasH: document.getElementById('board-canvas').height,
        };
      })()`
    );
    assert.equal(desktopCheck.overflowX, false, 'Desktop should have no horizontal overflow');
    assert.equal(desktopCheck.open, 66);
    assert.ok(desktopCheck.canvasW > 600 && desktopCheck.canvasH > 400);
    await cdp.shot(sessionId, shotDir, 'desktop-01-loaded.png');

    // Step 2: Click guided button to route sonde_xilinx in browser WASM
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`);
    await cdp.waitFor(
      sessionId,
      `Boolean(window.kortlabbet.state().proposal && !window.kortlabbet.state().busy)`,
      25_000
    );
    await sleep(200);
    const propInfo = await cdp.evalJs(
      sessionId,
      `(() => {
        const p = window.kortlabbet.state().proposal;
        return { engine: p.engine, openAfter: p.diff.open_after, vias: p.diff.vias_after, sha256: p.sha256, drcErrors: p.drc.error_count };
      })()`
    );
    assert.equal(propInfo.engine, 'wasm');
    assert.equal(propInfo.openAfter, 0);
    assert.equal(propInfo.vias, 2);
    assert.equal(propInfo.drcErrors, 0);
    assert.equal(
      propInfo.sha256,
      'cfbe686ff3fa9c208b9efdc685a644dc40332838d62b3af343167733d883e047',
      'Browser WASM output must match t720 byte-for-byte SHA-256'
    );
    await cdp.shot(sessionId, shotDir, 'desktop-02-routed-proposal.png');

    // Step 3: Run DRC & explain
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`);
    await cdp.waitFor(sessionId, `window.kortlabbet.state().demoStep >= 3 && !window.kortlabbet.state().busy`, 10_000);

    // Step 4: Apply proposal
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`);
    await cdp.waitFor(
      sessionId,
      `window.kortlabbet.state().cursor === 1 && !window.kortlabbet.state().proposal`,
      10_000
    );

    // Step 5: Export Gerbers & Excellon drill in WASM
    await cdp.evalJs(sessionId, `document.getElementById('guided-next-btn').click()`);
    await cdp.waitFor(sessionId, `Boolean(window.kortlabbet.state().fabCache && !window.kortlabbet.state().busy)`, 15_000);
    const fabSummary = await cdp.evalJs(
      sessionId,
      `(() => {
        const f = window.kortlabbet.state().fabCache;
        return { count: f.files.length, names: f.files.map(x => x.name), holes: f.manifest.total_holes };
      })()`
    );
    assert.ok(fabSummary.names.includes('sonde_xilinx-F_Cu.gtl'));
    assert.ok(fabSummary.names.includes('sonde_xilinx.drl'));
    assert.ok(fabSummary.holes > 50);

    // Show Export tab briefly for screenshot, then back to Designer
    await cdp.evalJs(sessionId, `document.querySelector('[data-tab="export"]').click()`);
    await sleep(150);
    await cdp.shot(sessionId, shotDir, 'desktop-03-export.png');
    await cdp.evalJs(sessionId, `document.querySelector('[data-tab="designer"]').click()`);
    await sleep(100);

    // 2. Real external MCP Client -> relay -> live Chrome browser tab!
    console.log('2) Live MCP client -> relay -> Chrome tab round trip (preview_board PNG + server fallback)...');
    const mcpUrl = await cdp.evalJs(sessionId, `window.kortlabbet.bridge().address`);
    const client = new Client({ name: 'kortlabbet-e2e-mcp', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
    await client.connect(transport);
    try {
      const st = await client.callTool({ name: 'kortlabbet_status', arguments: {} });
      const stJson = JSON.parse(st.content[0].text);
      assert.equal(stJson.connected, true);
      assert.equal(stJson.mode, 'tab-relay');

      const bs = await client.callTool({ name: 'get_board_state', arguments: {} });
      const bsJson = JSON.parse(bs.content[0].text);
      assert.equal(bsJson.revision, 2);
      assert.equal(bsJson.board.stats.open_connections, 0);

      // Live PNG preview directly from the browser's 2D canvas!
      const prev = await client.callTool({ name: 'preview_board', arguments: { width: 800, height: 500 } });
      assert.ok(!prev.isError);
      assert.equal(prev.content[0].type, 'image');
      assert.equal(prev.content[0].mimeType, 'image/png');
      const pngBytes = Buffer.from(prev.content[0].data, 'base64');
      assert.deepEqual([...pngBytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
      assert.ok(pngBytes.length > 5000);

      // Load ECC83 via MCP and verify UI consent gate blocks MCP server routing until user opts in!
      const loadEcc = await client.callTool({ name: 'load_board', arguments: { demo: 'ecc83' } });
      assert.ok(!loadEcc.isError);

      const refusedServer = await client.callTool({
        name: 'route_board',
        arguments: { engine: 'server', server_consent: true, deterministic: true, apply: true },
      });
      assert.equal(refusedServer.isError, true, 'MCP server_consent must not bypass UI consent checkbox');

      // User explicitly checks the UI server-routing consent checkbox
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
      assert.equal(srvJson.engine, 'server');
      assert.equal(srvJson.sha256, '75f453cc900cf0f6cb98b3d8ff7b195d609082e6f0aed286cf83d814445e24ee');

      // Explain ECC83 copper pour warning via MCP (focuses the ring on canvas!)
      const exp = await client.callTool({ name: 'explain_issue', arguments: { focus: true } });
      assert.ok(!exp.isError);
      const expJson = JSON.parse(exp.content[0].text);
      assert.equal(expJson.code, 'pour_unfilled_connection');
      await sleep(200);
      await cdp.shot(sessionId, shotDir, 'desktop-04-ecc83-mcp-drc.png');

      // Dark theme desktop screenshot
      await cdp.evalJs(sessionId, `document.getElementById('theme-btn').click()`);
      await sleep(180);
      await cdp.shot(sessionId, shotDir, 'desktop-05-dark.png');
      // Switch back to light theme for mobile test
      await cdp.evalJs(sessionId, `document.getElementById('theme-btn').click()`);
    } finally {
      await client.close();
      await transport.close();
    }

    // 3. Mobile viewport (390x844) in a fresh tab
    console.log('3) Mobile (390x844): layout bounds, zero horizontal overflow, WASM routing, DRC tab...');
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
    await cdp.send('Page.navigate', { url: `${baseUrl}/?demo=sonde_xilinx&mobile=1` }, mobSession);
    try {
      await cdp.waitFor(
        mobSession,
        `Boolean(location.search.includes('mobile=1') && window.kortlabbet && window.kortlabbet.state().cursor === 0 && !window.kortlabbet.state().busy)`,
        20_000
      );
    } catch (e) {
      const diag = await cdp.evalJs(
        mobSession,
        `({ href: location.href, status: document.getElementById('status-text')?.textContent, hasKl: Boolean(window.kortlabbet), cursor: window.kortlabbet?.state().cursor, busy: window.kortlabbet?.state().busy })`
      ).catch(() => null);
      throw new Error(`${e.message} | diag=${JSON.stringify(diag)} | errors=${JSON.stringify(cdp.errors)}`);
    }
    await sleep(200);

    const mobLayout = await cdp.evalJs(
      mobSession,
      `(() => ({
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        canvasRect: document.getElementById('board-canvas').getBoundingClientRect().toJSON(),
        tabsRect: document.querySelector('.panel-tabs').getBoundingClientRect().toJSON(),
      }))()`
    );
    assert.ok(
      mobLayout.scrollW <= mobLayout.innerW,
      `Mobile horizontal overflow detected: scrollWidth=${mobLayout.scrollW} > innerWidth=${mobLayout.innerW}`
    );
    assert.ok(mobLayout.canvasRect.height >= 200, 'Mobile canvas must have >= 200px height');

    // Route on mobile in WASM
    await cdp.evalJs(mobSession, `document.getElementById('guided-next-btn').click()`);
    await cdp.waitFor(
      mobSession,
      `Boolean(window.kortlabbet.state().proposal && !window.kortlabbet.state().busy)`,
      25_000
    );
    await sleep(200);
    await cdp.shot(mobSession, shotDir, 'mobile-01-routed.png');

    await cdp.evalJs(mobSession, `document.querySelector('[data-tab="drc"]').click()`);
    await sleep(150);
    await cdp.shot(mobSession, shotDir, 'mobile-02-drc.png');

    assert.equal(cdp.errors.length, 0, `Unexpected browser errors:\n${cdp.errors.join('\n')}`);
    console.log('ALL E2E CHECKS PASSED (Desktop 1440x900 + Mobile 390x844 + Live MCP + WASM + Server Fallback + Gerbers)!');
  } finally {
    try {
      cdpWs?.close();
    } catch {
      /* ignore */
    }
    if (chrome?.proc) {
      try {
        const exited = new Promise((resolve) => chrome.proc.once('exit', resolve));
        chrome.proc.kill('SIGTERM');
        await Promise.race([exited, sleep(3000)]);
        if (chrome.proc.exitCode === null) chrome.proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    await srv.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* ignore cleanup race */
    }
  }
}

main().catch((err) => {
  console.error('E2E FAILED:', err);
  process.exit(1);
});
