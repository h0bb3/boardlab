// SPDX-License-Identifier: GPL-3.0-only
// Kortlabbet MCP relay (CoreCAD architecture):
//   MCP client --Streamable HTTP--> relay <--WebSocket-- browser tab  (/Kortlabbet/mcp/<code>)
//   MCP client --Streamable HTTP--> headless native engine            (/Kortlabbet/mcp)

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { INSTRUCTIONS, TOOLS } from '../src/api/schema.js';
import { createDownloadStore, createHeadlessSession } from './mcp-headless.js';

export const VERSION = '0.1.0';
const CODE_RE = /^[A-Za-z0-9_-]{20,64}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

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
  name: 'kortlabbet_status',
  description:
    'Whether a Kortlabbet browser tab is connected at this address (or whether this endpoint is running in standalone headless server mode), relay version, and available tool count.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export function createRelay(options = {}) {
  const opt = {
    origins: [],
    allowLocalOrigins: false,
    callTimeoutMs: 90_000,
    helloTimeoutMs: 10_000,
    pingMs: 30_000,
    maxMessageBytes: 12 * 1024 * 1024,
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

  function validateTools(raw) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > opt.maxTools) return null;
    const out = [];
    const seen = new Set();
    for (const t of raw) {
      if (!t || typeof t !== 'object') return null;
      if (!TOOL_NAME_RE.test(String(t.name || '')) || t.name === 'kortlabbet_status' || seen.has(t.name)) {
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
  pingInterval.unref();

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
          failAllPending(prev, 'Another Kortlabbet tab replaced this connection.');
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
          instructions: String(msg.instructions || INSTRUCTIONS).slice(0, 8000),
          pending: new Map(),
          seq: 0,
          alive: true,
          since: Date.now(),
        };
        rooms.set(code, room);
        ws.send(JSON.stringify({ type: 'ready', version: VERSION, serverRouter: true }));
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
        failAllPending(room, 'The Kortlabbet browser tab disconnected while running this command.');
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
        resolve(textResult('Could not send command to the Kortlabbet browser tab.', true));
      }
    });
  }

  async function runMcpServer(req, res, { mode, code, sessionKey }) {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(JSON.stringify({ error: 'Method not allowed. Use POST for Streamable HTTP MCP.' }));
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
        if (name === 'kortlabbet_status') {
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
        res.end(JSON.stringify({ error: 'Invalid or missing Kortlabbet tab code.' }));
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
        if (name === 'kortlabbet_status') {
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
            'No Kortlabbet browser tab is connected at this address. Open Kortlabbet and click Connect, or use the headless /Kortlabbet/mcp endpoint.',
            true
          );
        }
        return callTab(live, name, args);
      };
    }

    const server = new Server(
      { name: 'kortlabbet', version: VERSION },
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
    const sessionKey = req.headers['x-kortlabbet-session'] || 'default';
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
        service: 'kortlabbet-bridge',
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
      failAllPending(room, 'Kortlabbet relay shutting down.');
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
