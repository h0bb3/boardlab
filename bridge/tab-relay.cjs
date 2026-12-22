// SPDX-License-Identifier: GPL-3.0-only
// Lightweight CommonJS browser-tab MCP relay for mounting BoardLab in an Express/HTTP host
// (such as vibedit.app/BoardLab, matching CoreCAD's bridge/relay.js mount interface).
//
//   MCP client --Streamable HTTP POST /BoardLab/mcp/<code>--> this relay <--WS /BoardLab/ws-- browser tab
//
// Security properties:
//   - Zero filesystem access, zero child processes, zero stored credentials or user data.
//   - Browser tabs connect out with a 144-bit random code; only allowed Origins may connect.
//   - Tool names, descriptions, room count, pending count, message bytes, and timeouts are strictly bounded.

'use strict';

if (typeof globalThis.crypto === 'undefined' || typeof globalThis.crypto.randomUUID !== 'function') {
  globalThis.crypto = require('node:crypto').webcrypto;
}

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const VERSION = '0.2.0';
const CODE_RE = /^[A-Za-z0-9_-]{20,64}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

const textResult = (t, isError = false) => ({
  content: [{ type: 'text', text: String(t) }],
  ...(isError ? { isError: true } : {}),
});

const STATUS_TOOL = {
  name: 'boardlab_status',
  description:
    'Whether a BoardLab browser tab is connected at this address, relay version, and available tool count.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

function createRelay(options = {}) {
  const opt = {
    origins: ['https://h0bb3.github.io'],
    allowLocalOrigins: false,
    homepage: 'https://h0bb3.github.io/boardlab/',
    callTimeoutMs: 90_000,
    helloTimeoutMs: 10_000,
    pingMs: 30_000,
    maxMessageBytes: 12 * 1024 * 1024,
    maxRooms: 100,
    maxPending: 8,
    maxTools: 64,
    ...options,
  };

  const HOW = `Open ${opt.homepage}, click Connect, and paste the MCP address into your AI client.`;
  const rooms = new Map();

  function allowedOrigin(origin) {
    if (!origin) return opt.allowLocalOrigins;
    if (opt.origins.includes(origin)) return true;
    if (opt.allowLocalOrigins && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
      return true;
    }
    return false;
  }

  function validateTools(raw) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > opt.maxTools) return null;
    const out = [];
    const seen = new Set();
    for (const t of raw) {
      if (!t || typeof t !== 'object') return null;
      if (!TOOL_NAME_RE.test(String(t.name || '')) || t.name === 'boardlab_status' || seen.has(t.name)) {
        return null;
      }
      seen.add(t.name);
      out.push({
        name: t.name,
        description: String(t.description || '').slice(0, 2000),
        inputSchema: t.inputSchema || t.input || { type: 'object', properties: {} },
      });
    }
    return out;
  }

  function failAllPending(room, reason) {
    for (const p of room.pending.values()) {
      clearTimeout(p.timer);
      p.resolve(textResult(reason, true));
    }
    room.pending.clear();
  }

  const pingInterval = setInterval(() => {
    for (const room of rooms.values()) {
      if (!room.alive) {
        try {
          room.ws.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      room.alive = false;
      try {
        room.ws.ping();
      } catch {
        /* ignore */
      }
    }
  }, opt.pingMs);
  pingInterval.unref?.();

  function acceptBrowser(ws, req) {
    const origin = req?.headers?.origin || '';
    if (!allowedOrigin(origin)) {
      ws.close(4403, 'origin not allowed');
      return;
    }

    let room = null;
    const helloTimer = setTimeout(() => {
      if (!room) ws.close(4408, 'hello timeout');
    }, opt.helloTimeoutMs);
    helloTimer.unref?.();

    ws.on('pong', () => {
      if (room) room.alive = true;
    });

    ws.on('message', (raw) => {
      const size = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw));
      if (size > opt.maxMessageBytes) {
        ws.close(4413, 'message too large');
        return;
      }
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        ws.close(4400, 'invalid json');
        return;
      }
      if (!room) {
        if (msg?.type !== 'hello') {
          ws.close(4400, 'expected hello');
          return;
        }
        const code = String(msg.code || '');
        if (!CODE_RE.test(code)) {
          ws.close(4401, 'invalid code');
          return;
        }
        const tools = validateTools(msg.tools);
        if (!tools) {
          ws.close(4400, 'invalid tools');
          return;
        }
        if (!rooms.has(code) && rooms.size >= opt.maxRooms) {
          ws.close(4429, 'relay full');
          return;
        }
        clearTimeout(helloTimer);
        const prev = rooms.get(code);
        if (prev) {
          failAllPending(prev, 'Another BoardLab tab replaced this connection.');
          try {
            prev.ws.send(JSON.stringify({ type: 'replaced' }));
            prev.ws.close(4409, 'replaced');
          } catch {
            /* ignore */
          }
        }
        room = {
          code,
          ws,
          tools,
          instructions: String(
            msg.instructions ||
              `BoardLab runs in the user's browser tab; this relay passes MCP commands to that tab. ${HOW}`
          ).slice(0, 8000),
          pending: new Map(),
          seq: 0,
          alive: true,
          since: Date.now(),
        };
        rooms.set(code, room);
        ws.send(JSON.stringify({ type: 'ready', version: VERSION, serverRouter: false }));
        return;
      }

      if (msg?.type === 'result' && typeof msg.id === 'number') {
        const p = room.pending.get(msg.id);
        if (!p) return;
        room.pending.delete(msg.id);
        clearTimeout(p.timer);
        const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: '' }];
        p.resolve({ content, ...(msg.isError ? { isError: true } : {}) });
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (room && rooms.get(room.code) === room) {
        rooms.delete(room.code);
        failAllPending(room, `The BoardLab browser tab disconnected while running this command. ${HOW}`);
      }
    });
  }

  function callTab(room, name, args) {
    if (room.pending.size >= opt.maxPending) {
      return Promise.resolve(textResult('Too many commands in flight for this tab. Wait for one to finish.', true));
    }
    const id = ++room.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        room.pending.delete(id);
        resolve(textResult(`Command "${name}" timed out after ${Math.round(opt.callTimeoutMs / 1000)} s.`, true));
      }, opt.callTimeoutMs);
      timer.unref?.();
      room.pending.set(id, { resolve, timer });
      try {
        room.ws.send(JSON.stringify({ type: 'call', id, name, arguments: args || {} }));
      } catch {
        clearTimeout(timer);
        room.pending.delete(id);
        resolve(textResult(`Could not send command to the BoardLab browser tab. ${HOW}`, true));
      }
    });
  }

  function handleMcp(req, res, code) {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(JSON.stringify({ error: 'Method not allowed. Use POST for Streamable HTTP MCP.' }));
      return;
    }
    if (!CODE_RE.test(String(code || ''))) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Invalid or missing BoardLab tab code. ${HOW}` }));
      return;
    }

    const room = rooms.get(code);
    const instructions =
      room?.instructions ||
      `BoardLab runs in the user's browser tab; this relay passes MCP commands to that tab. ${HOW}`;

    const server = new Server(
      { name: 'boardlab', version: VERSION },
      { capabilities: { tools: {} }, instructions }
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const live = rooms.get(code);
      if (live) {
        try {
          live.ws.send(JSON.stringify({ type: 'seen', what: 'list_tools' }));
        } catch {
          /* ignore */
        }
      }
      return { tools: [STATUS_TOOL, ...(live ? live.tools : [])] };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const args = request.params.arguments || {};
      const live = rooms.get(code);
      if (name === 'boardlab_status') {
        return textResult(
          JSON.stringify({
            mode: 'tab-relay',
            connected: !!live,
            version: VERSION,
            homepage: opt.homepage,
            tools: live ? live.tools.length + 1 : 1,
            pending: live ? live.pending.size : 0,
            connected_since: live ? new Date(live.since).toISOString() : null,
          })
        );
      }
      if (!live) {
        return textResult(`No BoardLab browser tab is connected at this address. ${HOW}`, true);
      }
      if (!live.tools.some((t) => t.name === name)) {
        return textResult(`BoardLab tab does not advertise tool "${name}".`, true);
      }
      return callTab(live, name, args);
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    Promise.resolve()
      .then(() => server.connect(transport))
      .then(() => transport.handleRequest(req, res, req.body))
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'MCP transport error' }));
        }
      });
  }

  function info(_req, res) {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(
      JSON.stringify({
        name: 'boardlab-bridge',
        version: VERSION,
        homepage: opt.homepage,
        connected_tabs: rooms.size,
        server_router: false,
        about: `Connects an MCP client to a BoardLab browser tab. ${HOW}`,
      })
    );
  }

  function close() {
    clearInterval(pingInterval);
    for (const room of rooms.values()) {
      failAllPending(room, 'BoardLab relay is shutting down.');
      try {
        room.ws.close(1001, 'server shutting down');
      } catch {
        /* ignore */
      }
    }
    rooms.clear();
  }

  return {
    acceptBrowser,
    handleMcp,
    info,
    close,
    allowedOrigin,
    VERSION,
  };
}

module.exports = { createRelay, VERSION };
