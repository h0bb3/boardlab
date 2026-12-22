// SPDX-License-Identifier: GPL-3.0-only
// BoardLab MCP relay (CoreCAD architecture):
//   MCP client --Streamable HTTP--> relay <--WebSocket-- browser tab  (/BoardLab/mcp/<code>)
//   MCP client --Streamable HTTP--> headless native engine            (/BoardLab/mcp)

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { INSTRUCTIONS, TOOLS } from '../src/api/schema.js';
import { createDownloadStore, createHeadlessSession } from './mcp-headless.js';

export const VERSION = '0.2.1';
const CODE_RE = /^[A-Za-z0-9_-]{20,64}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const WS_OPEN = 1;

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
  if (Array.isArray(raw)) return raw.reduce((acc, c) => acc + rawByteLength(c), 0);
  return Infinity;
}

function rawToUtf8(raw) {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c)))).toString('utf8');
  return null;
}

function sanitizeResultContent(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) return null;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.type !== 'string') return null;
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

const textResult = (t, isError = false) => ({
  content: [{ type: 'text', text: String(t) }],
  ...(isError ? { isError: true } : {}),
});

function toMcpTools(list) {
  return list.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema || t.input || { type: 'object', properties: {} },
  }));
}

const STATUS_TOOL = {
  name: 'boardlab_status',
  description:
    'Whether a BoardLab browser tab is connected at this address (or whether this endpoint is running in standalone headless server mode), relay version, and available tool count.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export function createRelay(options = {}) {
  const opt = {
    origins: [],
    allowLocalOrigins: false,
    callTimeoutMs: 90_000,
    helloTimeoutMs: 10_000,
    pingMs: 30_000,
    maxHelloBytes: 256 * 1024,
    maxMessageBytes: 12 * 1024 * 1024,
    maxSchemaBytes: 32 * 1024,
    maxTotalSchemaBytes: 128 * 1024,
    maxBufferedBytes: 8 * 1024 * 1024,
    maxRooms: 100,
    maxPending: 8,
    maxTools: 64,
    routerBin: null,
    ...options,
  };

  /** code -> { code, ws, tools, instructions, pending: Map, seq, alive, since } */
  const rooms = new Map();
  const DEFAULT_TOOLS = Object.freeze(toMcpTools(TOOLS));
  const downloads = createDownloadStore();
  const headlessSessions = new Map();
  const MAX_HEADLESS_SESSIONS = 16;

  function getHeadlessSession(sessionKey = 'default') {
    const key = String(sessionKey || 'default').slice(0, 64);
    let entry = headlessSessions.get(key);
    if (!entry) {
      if (headlessSessions.size >= MAX_HEADLESS_SESSIONS) {
        const oldest = headlessSessions.keys().next().value;
        if (oldest) headlessSessions.delete(oldest);
      }
      entry = {
        session: createHeadlessSession({ routerBin: opt.routerBin, fileStore: downloads }),
        at: Date.now(),
      };
      headlessSessions.set(key, entry);
    } else {
      // True LRU: refresh insertion order on access
      headlessSessions.delete(key);
      entry.at = Date.now();
      headlessSessions.set(key, entry);
    }
    return entry.session;
  }

  function allowedOrigin(origin) {
    if (!origin) return opt.allowLocalOrigins;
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
  pingInterval.unref();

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

    let room = null;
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
          if (!rooms.has(code) && rooms.size >= opt.maxRooms) {
            closeWs(4429, 'relay full');
            return;
          }
          clearTimeout(helloTimer);
          const prev = rooms.get(code);
          if (prev) {
            failAllPending(prev, 'Another BoardLab tab replaced this connection.');
            safeSend(prev.ws, JSON.stringify({ type: 'replaced' }));
            try {
              prev.ws.close(4409, 'replaced');
            } catch {
              /* ignore */
            }
          }
          room = {
            code,
            ws,
            tools,
            instructions: (msg.instructions || INSTRUCTIONS).slice(0, 8000),
            pending: new Map(),
            seq: 0,
            alive: true,
            since: Date.now(),
          };
          rooms.set(code, room);
          safeSend(ws, JSON.stringify({ type: 'ready', version: VERSION, serverRouter: true }));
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
        failAllPending(room, 'The BoardLab browser tab disconnected while running this command.');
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
        resolve(textResult('Could not send command to the BoardLab browser tab.', true));
      }
    });
  }

  async function runMcpServer(req, res, { mode, code, sessionKey }) {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(JSON.stringify({ error: 'Method not allowed. Use POST for Streamable HTTP MCP.' }));
      return;
    }
    if (Array.isArray(req.body)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'JSON-RPC batch requests are not supported.' }));
      return;
    }

    let instructions = INSTRUCTIONS;
    let listToolsFn;
    let callToolFn;

    if (mode === 'headless') {
      const session = getHeadlessSession(sessionKey);
      instructions = session.instructions;
      const toolList = [STATUS_TOOL, ...toMcpTools(session.tools)];
      listToolsFn = async () => ({ tools: toolList });
      callToolFn = async (name, args) => {
        if (name === 'boardlab_status') {
          return textResult(
            JSON.stringify({
              mode: 'headless',
              connected: true,
              version: VERSION,
              tools: toolList.length,
              note: 'Running on the standalone headless native freerouting-rs MCP server.',
            })
          );
        }
        return session.runTool(name, args);
      };
    } else {
      if (!CODE_RE.test(String(code || ''))) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid or missing BoardLab tab code.' }));
        return;
      }
      const room = rooms.get(code);
      instructions = room?.instructions || INSTRUCTIONS;
      listToolsFn = async () => {
        const live = rooms.get(code);
        if (live) {
          try {
            live.ws.send(JSON.stringify({ type: 'seen', what: 'list_tools' }));
          } catch {
            /* ignore */
          }
        }
        return { tools: [STATUS_TOOL, ...(live ? live.tools : DEFAULT_TOOLS)] };
      };
      callToolFn = async (name, args) => {
        const live = rooms.get(code);
        if (name === 'boardlab_status') {
          return textResult(
            JSON.stringify({
              mode: 'tab-relay',
              connected: !!live,
              version: VERSION,
              tools: live ? live.tools.length + 1 : DEFAULT_TOOLS.length + 1,
              pending: live ? live.pending.size : 0,
              connected_since: live ? new Date(live.since).toISOString() : null,
            })
          );
        }
        if (!live) {
          return textResult(
            'No BoardLab browser tab is connected at this address. Open BoardLab and click Connect, or use the headless /BoardLab/mcp endpoint.',
            true
          );
        }
        return callTab(live, name, args);
      };
    }

    const server = new Server(
      { name: 'boardlab', version: VERSION },
      { capabilities: { tools: {} }, instructions }
    );
    server.setRequestHandler(ListToolsRequestSchema, listToolsFn);
    server.setRequestHandler(CallToolRequestSchema, async (request) =>
      callToolFn(request.params.name, request.params.arguments || {})
    );

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  function handleMcp(req, res, code) {
    const isHeadless = !code;
    const sessionKey = req.headers['x-boardlab-session'] || 'default';
    return runMcpServer(req, res, {
      mode: isHeadless ? 'headless' : 'tab',
      code,
      sessionKey,
    }).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal MCP relay error.' }));
      }
      void err;
    });
  }

  function info(_req, res) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        service: 'boardlab-bridge',
        version: VERSION,
        connected_tabs: rooms.size,
        server_router: true,
        headless_mcp: true,
      })
    );
  }

  function close() {
    clearInterval(pingInterval);
    for (const room of rooms.values()) {
      failAllPending(room, 'BoardLab relay shutting down.');
      try {
        room.ws.close(1001, 'shutdown');
      } catch {
        /* ignore */
      }
    }
    rooms.clear();
  }

  return {
    version: VERSION,
    allowedOrigin,
    acceptBrowser,
    handleMcp,
    info,
    downloads,
    close,
  };
}
