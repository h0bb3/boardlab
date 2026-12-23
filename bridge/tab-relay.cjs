// SPDX-License-Identifier: GPL-3.0-only
// Lightweight CommonJS browser-tab MCP relay for mounting BoardLab in an Express/HTTP host
// (such as vibedit.app/BoardLab, matching CoreCAD's bridge/relay.js mount interface).
//
//   MCP client --Streamable HTTP POST /BoardLab/mcp/<code>--> this relay <--WS /BoardLab/ws-- browser tab
//
// Security properties:
//   - Zero filesystem access, zero child processes, zero stored credentials or user data.
//   - Browser tabs connect out with a 144-bit random code; only allowed Origins may connect.
//   - Strict typeof checks (no String() coercion on untrusted objects), try/catch + ws error handler,
//     binary frame rejection, bounded hello/schema sizes, JSON-RPC batch rejection, ws.bufferedAmount
//     backpressure cap, per-IP room cap, per-socket byte rate limit, and aborted-HTTP pending cleanup.

'use strict';

if (typeof globalThis.crypto === 'undefined' || typeof globalThis.crypto.randomUUID !== 'function') {
  globalThis.crypto = require('node:crypto').webcrypto;
}

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const VERSION = '0.2.2';
const CODE_RE = /^[A-Za-z0-9_-]{20,64}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const WS_OPEN = 1;

const textResult = (t, isError = false) => ({
  content: [{ type: 'text', text: typeof t === 'string' ? t : 'Internal relay error.' }],
  ...(isError ? { isError: true } : {}),
});

const STATUS_TOOL = {
  name: 'boardlab_status',
  description:
    'Whether a BoardLab browser tab is connected at this address, relay version, and available tool count.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function rawByteLength(raw) {
  if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8');
  if (Buffer.isBuffer(raw)) return raw.length;
  if (ArrayBuffer.isView(raw)) return raw.byteLength;
  if (raw instanceof ArrayBuffer) return raw.byteLength;
  if (Array.isArray(raw)) {
    let total = 0;
    for (let i = 0; i < raw.length; i++) total += rawByteLength(raw[i]);
    return total;
  }
  return Infinity;
}

function rawToUtf8(raw) {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))).toString('utf8');
  }
  return null;
}

function sanitizeResultContent(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) return null;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.type !== 'string') {
      return null;
    }
    if (item.type === 'text') {
      if (typeof item.text !== 'string') return null;
      out.push({ type: 'text', text: item.text });
    } else if (item.type === 'image') {
      if (typeof item.data !== 'string' || typeof item.mimeType !== 'string') return null;
      out.push({ type: 'image', data: item.data, mimeType: item.mimeType });
    } else {
      return null;
    }
  }
  return out;
}

function createRelay(options = {}) {
  const opt = {
    origins: ['https://boardlab.vibedit.app', 'https://h0bb3.github.io'],
    allowLocalOrigins: false,
    homepage: 'https://boardlab.vibedit.app/',
    callTimeoutMs: 90_000,
    helloTimeoutMs: 10_000,
    pingMs: 30_000,
    maxHelloBytes: 256 * 1024,
    maxMessageBytes: 12 * 1024 * 1024,
    maxSchemaBytes: 32 * 1024,
    maxTotalSchemaBytes: 128 * 1024,
    maxBufferedBytes: 8 * 1024 * 1024,
    maxBytesPerMinute: 64 * 1024 * 1024,
    maxRooms: 100,
    maxRoomsPerIp: 10,
    maxPending: 8,
    maxTools: 64,
    clientIp: null,
    ...options,
  };

  const HOW = `Open ${opt.homepage}, click Connect, and paste the MCP address into your AI client.`;
  const rooms = new Map();
  const roomsByIp = new Map();

  function ipKeyOf(req) {
    if (typeof opt.clientIp !== 'function') return null;
    try {
      const v = opt.clientIp(req);
      return typeof v === 'string' && v.length > 0 ? v.slice(0, 128) : null;
    } catch {
      return null;
    }
  }

  function incIpRoom(ip) {
    if (!ip) return;
    roomsByIp.set(ip, (roomsByIp.get(ip) || 0) + 1);
  }

  function decIpRoom(ip) {
    if (!ip) return;
    const n = (roomsByIp.get(ip) || 0) - 1;
    if (n <= 0) roomsByIp.delete(ip);
    else roomsByIp.set(ip, n);
  }

  function allowedOrigin(origin) {
    if (typeof origin !== 'string' || !origin) return opt.allowLocalOrigins;
    if (opt.origins.includes(origin)) return true;
    if (opt.allowLocalOrigins && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
      return true;
    }
    return false;
  }

  function safeSend(targetWs, payload) {
    if (!targetWs || targetWs.readyState !== WS_OPEN) return false;
    if ((targetWs.bufferedAmount || 0) > opt.maxBufferedBytes) {
      try {
        targetWs.terminate();
      } catch {
        /* ignore */
      }
      return false;
    }
    try {
      targetWs.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  function validateTools(raw) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > opt.maxTools) return null;
    const out = [];
    const seen = new Set();
    let totalSchemaBytes = 0;

    for (const t of raw) {
      if (!isPlainObject(t)) return null;
      if (typeof t.name !== 'string' || !TOOL_NAME_RE.test(t.name) || t.name === 'boardlab_status' || seen.has(t.name)) {
        return null;
      }
      if (t.description !== undefined && typeof t.description !== 'string') return null;
      const rawSchema = t.inputSchema !== undefined ? t.inputSchema : t.input;
      let cleanSchema = { type: 'object', properties: {} };
      if (rawSchema !== undefined) {
        if (!isPlainObject(rawSchema)) return null;
        let serialized;
        try {
          serialized = JSON.stringify(rawSchema);
        } catch {
          return null;
        }
        if (typeof serialized !== 'string') return null;
        const schemaBytes = Buffer.byteLength(serialized, 'utf8');
        if (schemaBytes > opt.maxSchemaBytes) return null;
        totalSchemaBytes += schemaBytes;
        if (totalSchemaBytes > opt.maxTotalSchemaBytes) return null;
        cleanSchema = JSON.parse(serialized);
      }
      seen.add(t.name);
      out.push({
        name: t.name,
        description: (t.description || '').slice(0, 2000),
        inputSchema: cleanSchema,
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
    let closing = false;
    const closeWs = (code, reason) => {
      if (closing) return;
      closing = true;
      try {
        ws.close(code, reason);
      } catch {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
      }
    };

    ws.on('error', () => {
      closing = true;
    });

    const origin = typeof req?.headers?.origin === 'string' ? req.headers.origin : '';
    if (!allowedOrigin(origin)) {
      closeWs(4403, 'origin not allowed');
      return;
    }

    const ip = ipKeyOf(req);
    let room = null;
    let windowStart = Date.now();
    let windowBytes = 0;

    const helloTimer = setTimeout(() => {
      if (!room) closeWs(4408, 'hello timeout');
    }, opt.helloTimeoutMs);
    helloTimer.unref?.();

    ws.on('pong', () => {
      if (room) room.alive = true;
    });

    ws.on('message', (raw, isBinary) => {
      if (closing || ws.readyState !== WS_OPEN) return;
      try {
        if (isBinary) {
          closeWs(4403, 'binary frames not allowed');
          return;
        }
        const size = rawByteLength(raw);
        const limit = room ? opt.maxMessageBytes : opt.maxHelloBytes;
        if (!Number.isFinite(size) || size > limit) {
          closeWs(4413, 'message too large');
          return;
        }

        // Per-socket byte rate limit (rolling 60s window)
        const now = Date.now();
        if (now - windowStart > 60_000) {
          windowStart = now;
          windowBytes = 0;
        }
        windowBytes += size;
        if (windowBytes > opt.maxBytesPerMinute) {
          closeWs(4429, 'rate limit exceeded');
          return;
        }

        const text = rawToUtf8(raw);
        if (typeof text !== 'string') {
          closeWs(4400, 'invalid message');
          return;
        }

        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          closeWs(4400, 'invalid json');
          return;
        }
        if (!isPlainObject(msg) || typeof msg.type !== 'string') {
          closeWs(4400, 'invalid message');
          return;
        }

        if (!room) {
          if (msg.type !== 'hello') {
            closeWs(4400, 'expected hello');
            return;
          }
          if (typeof msg.code !== 'string' || !CODE_RE.test(msg.code)) {
            closeWs(4401, 'invalid code');
            return;
          }
          if (msg.instructions !== undefined && typeof msg.instructions !== 'string') {
            closeWs(4400, 'invalid instructions');
            return;
          }
          const tools = validateTools(msg.tools);
          if (!tools) {
            closeWs(4400, 'invalid tools');
            return;
          }
          const code = msg.code;
          const prev = rooms.get(code);
          if (!prev && rooms.size >= opt.maxRooms) {
            closeWs(4429, 'relay full');
            return;
          }
          if (ip && (!prev || prev.ip !== ip) && (roomsByIp.get(ip) || 0) >= opt.maxRoomsPerIp) {
            closeWs(4429, 'too many tabs from this address');
            return;
          }
          clearTimeout(helloTimer);
          if (prev) {
            failAllPending(prev, 'Another BoardLab tab replaced this connection.');
            decIpRoom(prev.ip);
            safeSend(prev.ws, JSON.stringify({ type: 'replaced' }));
            try {
              prev.ws.close(4409, 'replaced');
            } catch {
              /* ignore */
            }
          }
          room = {
            code,
            ip,
            ws,
            tools,
            instructions: (
              msg.instructions ||
              `BoardLab runs in the user's browser tab; this relay passes MCP commands to that tab. ${HOW}`
            ).slice(0, 8000),
            pending: new Map(),
            seq: 0,
            alive: true,
            since: Date.now(),
          };
          rooms.set(code, room);
          incIpRoom(ip);
          if (!safeSend(ws, JSON.stringify({ type: 'ready', version: VERSION, serverRouter: false }))) {
            if (rooms.get(code) === room) {
              rooms.delete(code);
              decIpRoom(ip);
            }
            room = null;
          }
          return;
        }

        if (msg.type === 'result' && typeof msg.id === 'number' && Number.isInteger(msg.id)) {
          const p = room.pending.get(msg.id);
          if (!p) return;
          room.pending.delete(msg.id);
          clearTimeout(p.timer);
          const content = sanitizeResultContent(msg.content);
          if (!content) {
            p.resolve(textResult('BoardLab tab returned a malformed tool result.', true));
            return;
          }
          p.resolve({ content, ...(msg.isError === true ? { isError: true } : {}) });
        }
      } catch {
        closeWs(4400, 'invalid message');
      }
    });

    ws.on('close', () => {
      closing = true;
      clearTimeout(helloTimer);
      if (room && rooms.get(room.code) === room) {
        rooms.delete(room.code);
        decIpRoom(room.ip);
        failAllPending(room, `The BoardLab browser tab disconnected while running this command. ${HOW}`);
      }
    });
  }

  function callTab(room, name, args, registerAbort) {
    if (room.pending.size >= opt.maxPending) {
      return Promise.resolve(textResult('Too many commands in flight for this tab. Wait for one to finish.', true));
    }
    const id = ++room.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (room.pending.delete(id)) {
          resolve(textResult(`Command "${name}" timed out after ${Math.round(opt.callTimeoutMs / 1000)} s.`, true));
        }
      }, opt.callTimeoutMs);
      timer.unref?.();

      const cancel = () => {
        if (room.pending.delete(id)) {
          clearTimeout(timer);
          resolve(textResult('HTTP client disconnected before the browser tab finished.', true));
        }
      };
      if (typeof registerAbort === 'function') registerAbort(cancel);

      room.pending.set(id, { resolve, timer });
      const ok = safeSend(room.ws, JSON.stringify({ type: 'call', id, name, arguments: args || {} }));
      if (!ok && room.pending.delete(id)) {
        clearTimeout(timer);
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
    if (typeof code !== 'string' || !CODE_RE.test(code)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Invalid or missing BoardLab tab code. ${HOW}` }));
      return;
    }
    if (Array.isArray(req.body)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'JSON-RPC batch requests are not supported.' }));
      return;
    }

    const room = rooms.get(code);
    const instructions =
      room?.instructions ||
      `BoardLab runs in the user's browser tab; this relay passes MCP commands to that tab. ${HOW}`;

    const abortFns = [];
    const registerAbort = (fn) => abortFns.push(fn);

    const server = new Server(
      { name: 'boardlab', version: VERSION },
      { capabilities: { tools: {} }, instructions }
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const live = rooms.get(code);
      if (live) safeSend(live.ws, JSON.stringify({ type: 'seen', what: 'list_tools' }));
      return { tools: [STATUS_TOOL, ...(live ? live.tools : [])] };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params?.name;
      const args = request.params?.arguments || {};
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
      if (typeof name !== 'string' || !live.tools.some((t) => t.name === name)) {
        return textResult(`BoardLab tab does not advertise tool "${typeof name === 'string' ? name : ''}".`, true);
      }
      return callTab(live, name, args, registerAbort);
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      for (const fn of abortFns) fn();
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
      'Cache-Control': 'no-store',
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
    roomsByIp.clear();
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
