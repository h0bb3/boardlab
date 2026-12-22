// SPDX-License-Identifier: GPL-3.0-only
// Integration tests for BoardLab MCP relay, headless MCP endpoint, server-fallback route API,
// and real @modelcontextprotocol/sdk Client <-> StreamableHTTPClientTransport round trips.

import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import WebSocket from 'ws';
import { loadDemoFiles } from '../native-router.js';
import { start } from '../server.js';

async function connectMcp(url, headers = {}) {
  const client = new Client({ name: 'boardlab-test', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await transport.close();
    },
  };
}

test('headless MCP server end-to-end: load -> route proposal -> diff -> DRC -> preview PNG -> apply -> export -> undo', async () => {
  const srv = await start({
    port: 0,
    host: '127.0.0.1',
    base: '/BoardLab',
    relayOptions: { allowLocalOrigins: true },
  });
  const baseUrl = `http://127.0.0.1:${srv.port}/BoardLab`;
  const mcp = await connectMcp(`${baseUrl}/mcp`, { 'X-BoardLab-Session': 'test-e2e-1' });
  try {
    const listed = await mcp.client.listTools();
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.includes('boardlab_status'));
    assert.ok(names.includes('load_board'));
    assert.ok(names.includes('route_board'));
    assert.ok(names.includes('run_drc'));
    assert.ok(names.includes('explain_issue'));
    assert.ok(names.includes('preview_board'));
    assert.ok(names.includes('export_files'));

    // Status
    const st = await mcp.client.callTool({ name: 'boardlab_status', arguments: {} });
    const stJson = JSON.parse(st.content[0].text);
    assert.equal(stJson.mode, 'headless');
    assert.equal(stJson.connected, true);

    // Load sonde_xilinx
    const loaded = await mcp.client.callTool({ name: 'load_board', arguments: { demo: 'sonde_xilinx' } });
    assert.ok(!loaded.isError);
    const loadJson = JSON.parse(loaded.content[0].text);
    assert.equal(loadJson.revision, 1);
    assert.equal(loadJson.board.stats.open_connections, 66);

    // Route as proposal (default apply: false)
    const routed = await mcp.client.callTool({
      name: 'route_board',
      arguments: { max_passes: 40, deterministic: true },
    });
    assert.ok(!routed.isError);
    const routeJson = JSON.parse(routed.content[0].text);
    assert.equal(routeJson.applied, false);
    assert.equal(routeJson.proposal_ready, true);
    assert.equal(routeJson.diff.open_before, 66);
    assert.equal(routeJson.diff.open_after, 0);
    assert.equal(routeJson.diff.vias_after, 2);

    // Inspect diff
    const diffRes = await mcp.client.callTool({ name: 'inspect_diff', arguments: { limit: 10 } });
    const diffJson = JSON.parse(diffRes.content[0].text);
    assert.equal(diffJson.diff.open_after, 0);
    assert.ok(diffJson.diff.changed_net_count > 10);

    // Preview PNG of proposal
    const prev = await mcp.client.callTool({ name: 'preview_board', arguments: { target: 'proposal', width: 640, height: 420 } });
    assert.ok(!prev.isError);
    assert.equal(prev.content[0].type, 'image');
    assert.equal(prev.content[0].mimeType, 'image/png');
    const pngBuf = Buffer.from(prev.content[0].data, 'base64');
    assert.deepEqual([...pngBuf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    // Stale base_revision must be rejected
    const badApply = await mcp.client.callTool({ name: 'apply_proposal', arguments: { base_revision: 99 } });
    assert.equal(badApply.isError, true);

    // Correct base_revision applies cleanly
    const applied = await mcp.client.callTool({ name: 'apply_proposal', arguments: { base_revision: 1 } });
    assert.ok(!applied.isError);
    assert.equal(JSON.parse(applied.content[0].text).revision, 2);

    // DRC on applied revision
    const drcRes = await mcp.client.callTool({ name: 'run_drc', arguments: { target: 'current' } });
    const drcJson = JSON.parse(drcRes.content[0].text);
    assert.equal(drcJson.passed, true);
    assert.equal(drcJson.error_count, 0);

    // Explain issue / overall summary
    const expRes = await mcp.client.callTool({ name: 'explain_issue', arguments: {} });
    assert.ok(JSON.parse(expRes.content[0].text).explanation.includes('DRC passed'));

    // Export board: inline refused over 64 KiB, download: true returns private fileId
    const tooBig = await mcp.client.callTool({ name: 'export_files', arguments: { kind: 'board' } });
    assert.equal(tooBig.isError, true);
    assert.match(tooBig.content[0].text, /64 KiB/);

    const dl = await mcp.client.callTool({ name: 'export_files', arguments: { kind: 'fab', download: true } });
    assert.ok(!dl.isError);
    const dlJson = JSON.parse(dl.content[0].text);
    assert.equal(dlJson.downloaded, true);
    assert.ok(dlJson.fileId);

    // Missing header rejected (403), matching header serves real fab bundle
    const denied = await fetch(`${baseUrl}/files/${dlJson.fileId}`);
    assert.equal(denied.status, 403);
    const fetched = await fetch(`${baseUrl}/files/${dlJson.fileId}`, {
      headers: { 'X-BoardLab-File': dlJson.fileId },
    });
    assert.equal(fetched.status, 200);
    const fabPayload = await fetched.json();
    assert.ok(fabPayload.files.some((f) => f.name.endsWith('.gtl')));
    assert.ok(fabPayload.files.some((f) => f.name.endsWith('.drl')));

    // Undo brings back revision 1
    const undone = await mcp.client.callTool({ name: 'undo', arguments: {} });
    assert.equal(JSON.parse(undone.content[0].text).revision, 1);

    // Specctra DSN refuses fab export cleanly
    const loadDsn = await mcp.client.callTool({ name: 'load_board', arguments: { demo: 'ecc83-dsn' } });
    assert.ok(!loadDsn.isError);
    const dsnFab = await mcp.client.callTool({ name: 'export_files', arguments: { kind: 'manifest' } });
    assert.equal(dsnFab.isError, true);
    assert.match(dsnFab.content[0].text, /\.ses/i);
  } finally {
    await mcp.close();
    await srv.close();
  }
});

test('browser-tab WebSocket relay forwards MCP tools and enforces origin/code checks', async () => {
  const srv = await start({
    port: 0,
    host: '127.0.0.1',
    base: '/BoardLab',
    relayOptions: { origins: ['https://allowed.example'], allowLocalOrigins: false },
  });
  const wsUrl = `ws://127.0.0.1:${srv.port}/BoardLab/ws`;
  const mcpBase = `http://127.0.0.1:${srv.port}/BoardLab/mcp`;

  // 1. Disallowed origin gets 4403
  const badWs = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } });
  const badCode = await new Promise((resolve) => badWs.once('close', resolve));
  assert.equal(badCode, 4403);

  // 2. Stand-in tab connects with allowed origin + 144-bit code
  const code = 'AbCdEf0123456789_-XyZ987';
  const tab = new WebSocket(wsUrl, { headers: { Origin: 'https://allowed.example' } });
  await new Promise((resolve) => tab.once('open', resolve));
  tab.send(
    JSON.stringify({
      type: 'hello',
      code,
      tools: [
        {
          name: 'get_board_state',
          description: 'Mock tab board state',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    })
  );
  const ready = JSON.parse(await new Promise((resolve) => tab.once('message', (m) => resolve(String(m)))));
  assert.equal(ready.type, 'ready');
  assert.equal(ready.serverRouter, true);

  tab.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'call') {
      tab.send(
        JSON.stringify({
          type: 'result',
          id: msg.id,
          content: [{ type: 'text', text: JSON.stringify({ fromTab: true, name: msg.name }) }],
        })
      );
    }
  });

  let mcp = null;
  try {
    mcp = await connectMcp(`${mcpBase}/${code}`);
    const st = await mcp.client.callTool({ name: 'boardlab_status', arguments: {} });
    assert.equal(JSON.parse(st.content[0].text).connected, true);

    const res = await mcp.client.callTool({ name: 'get_board_state', arguments: {} });
    assert.equal(JSON.parse(res.content[0].text).fromTab, true);
  } finally {
    tab.close();
    if (mcp) await mcp.close();
    await srv.close();
  }
});

test('server-fallback /api/route enforces Origin, Content-Type, consent, and static traversal wall', async () => {
  const srv = await start({
    port: 0,
    host: '127.0.0.1',
    base: '/BoardLab',
    serveStatic: true,
    relayOptions: { allowLocalOrigins: true },
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const url = `${base}/BoardLab/api/route`;
  try {
    const demo = loadDemoFiles('ecc83');

    // Static traversal attempts must be blocked (404) and malformed percent-encoding must not crash (400)
    const trav1 = await fetch(`${base}/src/%2e%2e/.git/config`);
    assert.equal(trav1.status, 404);
    const trav2 = await fetch(`${base}/assets/%2e%2e/bridge/server.js`);
    assert.equal(trav2.status, 404);
    const badUri = await fetch(`${base}/%c0%af`);
    assert.equal(badUri.status, 400);

    // Non-JSON Content-Type CSRF probe gets 415
    const csrfCt = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: base },
      body: JSON.stringify({ consent: true, filename: demo.filename, board: '' }),
    });
    assert.equal(csrfCt.status, 415);

    // Disallowed Origin gets 403 on both /api/route and /mcp
    const badOrigRoute = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ consent: true, filename: demo.filename, board: '' }),
    });
    assert.equal(badOrigRoute.status, 403);
    const badOrigMcp = await fetch(`${base}/BoardLab/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(badOrigMcp.status, 403);

    // Refused without explicit consent
    const r1 = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        filename: demo.filename,
        encoding: 'base64',
        board: demo.boardBytes.toString('base64'),
        consent: false,
      }),
    });
    assert.equal(r1.status, 400);

    // Accepted with valid origin, JSON content-type, and consent: true
    const r2 = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        filename: demo.filename,
        encoding: 'base64',
        board: demo.boardBytes.toString('base64'),
        pro: demo.proBytes.toString('base64'),
        deterministic: true,
        maxPasses: 40,
        consent: true,
      }),
    });
    assert.equal(r2.status, 200);
    const data = await r2.json();
    assert.equal(data.ok, true);
    assert.equal(data.sha256, '75f453cc900cf0f6cb98b3d8ff7b195d609082e6f0aed286cf83d814445e24ee');
    assert.equal(data.drc.error_count, 0);
  } finally {
    await srv.close();
  }
});

test('CommonJS tab-relay.cjs mounts cleanly for vibedit.app and relays MCP tool calls', async () => {
  const http = await import('node:http');
  const { createRequire } = await import('node:module');
  const { WebSocketServer } = await import('ws');
  const reqCjs = createRequire(import.meta.url);
  const { createRelay } = reqCjs('../tab-relay.cjs');

  const relay = createRelay({ origins: ['https://h0bb3.github.io'], allowLocalOrigins: false });
  assert.equal(relay.allowedOrigin('https://h0bb3.github.io'), true);
  assert.equal(relay.allowedOrigin('https://evil.example'), false);

  const wss = new WebSocketServer({ noServer: true });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/BoardLab' && req.method === 'GET') return relay.info(req, res);
    if (u.pathname.startsWith('/BoardLab/mcp/')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          req.body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
        } catch {
          res.writeHead(400);
          res.end('bad json');
          return;
        }
        relay.handleMcp(req, res, u.pathname.slice('/BoardLab/mcp/'.length));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  srv.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => relay.acceptBrowser(ws, req));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  let ws = null;
  let mcp = null;
  try {
    const infoRes = await fetch(`http://127.0.0.1:${port}/BoardLab`);
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.name, 'boardlab-bridge');
    assert.equal(info.server_router, false);

    // Reject disallowed origin on WS
    const badWs = new WebSocket(`ws://127.0.0.1:${port}/BoardLab/ws`, {
      headers: { Origin: 'https://evil.example' },
    });
    const badClose = await new Promise((r) => badWs.once('close', (code) => r(code)));
    assert.equal(badClose, 4403);

    // Connect allowed GitHub Pages origin
    const code = 'BoardLabTabRelayTestCode_1234567890';
    ws = new WebSocket(`ws://127.0.0.1:${port}/BoardLab/ws`, {
      headers: { Origin: 'https://h0bb3.github.io' },
    });
    await new Promise((r) => ws.once('open', r));
    const ready = new Promise((r) =>
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'ready') r(msg);
        if (msg.type === 'call') {
          ws.send(JSON.stringify({ type: 'result', id: msg.id, content: [{ type: 'text', text: JSON.stringify({ pong: msg.name }) }] }));
        }
      })
    );
    ws.send(JSON.stringify({ type: 'hello', code, tools: [{ name: 'project_status', description: 'Status' }] }));
    const readyMsg = await ready;
    assert.equal(readyMsg.serverRouter, false);

    mcp = await connectMcp(`http://127.0.0.1:${port}/BoardLab/mcp/${code}`);
    const st = await mcp.client.callTool({ name: 'boardlab_status', arguments: {} });
    const stJson = JSON.parse(st.content[0].text);
    assert.equal(stJson.connected, true);
    assert.equal(stJson.mode, 'tab-relay');

    const ping = await mcp.client.callTool({ name: 'project_status', arguments: {} });
    assert.equal(JSON.parse(ping.content[0].text).pong, 'project_status');
  } finally {
    if (mcp) {
      await mcp.close().catch(() => {});
    }
    ws?.close();
    relay.close();
    wss.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});
