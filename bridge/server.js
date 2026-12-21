// SPDX-License-Identifier: GPL-3.0-only
// Stand-alone HTTP + WebSocket host for BoardLab:
//   GET   {BASE}                service info JSON
//   WS    {BASE}/ws             browser tab connection for MCP relay
//   POST  {BASE}/mcp/<code>     Streamable HTTP MCP endpoint for a live browser tab
//   POST  {BASE}/mcp            Streamable HTTP headless MCP endpoint (native freerouting-rs)
//   POST  {BASE}/api/route      explicit server-fallback native routing (requires consent: true)
//   GET   {BASE}/api/parts      read-only LCSC/JLCPCB component catalog search (never places orders)
//   GET   {BASE}/files/<id>     private exported file download (requires matching X-BoardLab-File)
//   GET   /* (with SERVE_STATIC=1) static BoardLab web app for local dev/preview/E2E

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { MAX_INPUT_BYTES, REPO_ROOT, routeNative, sanitizeError } from './native-router.js';
import { safeDownloadFilename } from './mcp-headless.js';
import { createRelay } from './relay.js';
import { searchParts } from '../src/eda/library.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.kicad_pcb': 'text/plain; charset=utf-8',
  '.kicad_pro': 'application/json; charset=utf-8',
  '.dsn': 'text/plain; charset=utf-8',
};

export function clientAddress(trustProxy = [], header = 'cf-connecting-ip') {
  const trusted = new net.BlockList();
  for (const t of trustProxy) {
    const [a, bits, more] = String(t).trim().split('/');
    const type = net.isIPv4(a) ? 'ipv4' : net.isIPv6(a) ? 'ipv6' : null;
    const max = type === 'ipv4' ? 32 : 128;
    if (!type || more !== undefined || (bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= max))) {
      throw new Error(`TRUST_PROXY: ${t} is not a valid address or CIDR range`);
    }
    if (bits === undefined) trusted.addAddress(a, type);
    else trusted.addSubnet(a, Number(bits), type);
  }
  const plain = (ip) => String(ip ?? '').trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');
  const name = String(header).toLowerCase();
  return (req) => {
    const peer = plain(req.socket?.remoteAddress);
    const v = net.isIP(peer);
    if (trustProxy.length && v && trusted.check(peer, v === 6 ? 'ipv6' : 'ipv4')) {
      const sent = req.headers[name];
      const client = plain(Array.isArray(sent) ? '' : sent);
      if (net.isIP(client)) return client;
    }
    return peer;
  };
}

function readJsonBody(req, res, maxBytes = 16 * 1024 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end('{"error":"body too large"}');
        }
        req.destroy();
        resolve(null);
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => {
      if (res.writableEnded) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end('{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"},"id":null}');
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function serveStaticFile(req, res, urlPath, rootDir) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"error":"malformed URL encoding"}');
    return;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end('{"error":"invalid path"}');
    return;
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const parts = rel.split('/');
  if (parts.some((p) => p === '..' || p === '.')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
    return;
  }
  const realRoot = fs.realpathSync(rootDir);
  const allowedTop = new Set(['index.html', 'style.css', 'LICENSE', 'NOTICE']);
  const allowedDirs = [
    path.join(realRoot, 'src') + path.sep,
    path.join(realRoot, 'assets') + path.sep,
  ];
  const candidate = path.resolve(realRoot, rel);
  if (!fs.existsSync(candidate)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
    return;
  }
  let realFile;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
    return;
  }
  const isAllowedTop = allowedTop.has(rel) && realFile === path.join(realRoot, rel);
  const isAllowedDir = allowedDirs.some((d) => realFile.startsWith(d));
  if ((!isAllowedTop && !isAllowedDir) || !fs.statSync(realFile).isFile()) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
    return;
  }
  const ext = path.extname(realFile).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const data = fs.readFileSync(realFile);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

export function start({
  port = 8790,
  host = '127.0.0.1',
  base = '/BoardLab',
  serveStatic = false,
  staticRoot = REPO_ROOT,
  relayOptions = {},
  trustProxy = [],
  clientIpHeader = 'cf-connecting-ip',
} = {}) {
  const addressOf = clientAddress(trustProxy, clientIpHeader);
  const relay = createRelay(relayOptions);
  const prefix = base.replace(/\/+$/, '').toLowerCase();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: relayOptions.maxMessageBytes ?? 12 * 1024 * 1024,
  });

  const MAX_RATE_KEYS = 4096;
  const seen = new Map();
  const routeSeen = new Map();
  const hitBucket = (map, key, limit) => {
    const now = Date.now();
    const e = map.get(key);
    if (!e || now - e.t > 60_000) {
      if (map.size >= MAX_RATE_KEYS) {
        const oldest = map.keys().next().value;
        if (oldest) map.delete(oldest);
      }
      map.set(key, { t: now, n: 1 });
      return false;
    }
    return ++e.n > limit;
  };
  const tooMany = (req) => hitBucket(seen, addressOf(req), 300);
  const tooManyRoute = (req) => hitBucket(routeSeen, addressOf(req), 20);
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, e] of seen) if (now - e.t > 60_000) seen.delete(k);
    for (const [k, e] of routeSeen) if (now - e.t > 60_000) routeSeen.delete(k);
  }, 60_000);
  sweep.unref();

  const isLoopbackHost = (h) => h === '127.0.0.1' || h === 'localhost' || h === '::1';
  const boundHost = String(host || '127.0.0.1').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const isAllowedHostHeader = (req) => {
    const h = String(req.headers.host || '').trim().toLowerCase();
    if (!h) return true;
    const hostOnly = h.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    // When bound to loopback, block DNS rebinding from external hostnames.
    if (isLoopbackHost(boundHost)) {
      if (isLoopbackHost(hostOnly)) return true;
      for (const o of relayOptions.origins || []) {
        try {
          if (new URL(o).hostname.toLowerCase() === hostOnly) return true;
        } catch {
          /* ignore */
        }
      }
      return false;
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"error":"malformed request URL"}');
      return;
    }
    const cleanPath = url.pathname.replace(/\/+$/, '') || '/';
    const lowerPath = cleanPath.toLowerCase();

    if (tooMany(req)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end('{"error":"rate limit exceeded"}');
      return;
    }

    // Service status info
    if (lowerPath === prefix && req.method === 'GET') {
      return relay.info(req, res);
    }

    // Read-only LCSC / JLCPCB component catalog search (never places orders)
    if (lowerPath === `${prefix}/api/parts` && req.method === 'GET') {
      if (!isAllowedHostHeader(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"disallowed Host header"}');
        return;
      }
      if (req.headers.origin && !relay.allowedOrigin(req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"origin not allowed"}');
        return;
      }
      const result = searchParts({
        query: url.searchParams.get('q') || url.searchParams.get('query') || '',
        category: url.searchParams.get('category') || '',
        jlc_type: url.searchParams.get('jlc_type') || '',
        in_stock_only: url.searchParams.get('in_stock_only') !== 'false',
        quantity: Number(url.searchParams.get('qty') || url.searchParams.get('quantity') || 5) || 5,
        limit: Number(url.searchParams.get('limit') || 20) || 20,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(result));
      return;
    }

    // Private file download from export_files(download: true)
    if (lowerPath.startsWith(`${prefix}/files/`) && (req.method === 'GET' || req.method === 'DELETE')) {
      const idFromPath = cleanPath.slice(prefix.length + '/files/'.length);
      const idFromHeader = String(req.headers['x-boardlab-file'] || '');
      if (!idFromPath || idFromPath !== idFromHeader) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"matching X-BoardLab-File header required"}');
        return;
      }
      if (req.method === 'DELETE') {
        const ok = relay.downloads.remove(idFromPath);
        res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ deleted: ok }));
        return;
      }
      const item = relay.downloads.get(idFromPath);
      if (!item) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"error":"file not found"}');
        return;
      }
      const safeName = safeDownloadFilename(item.filename);
      res.writeHead(200, {
        'Content-Type': item.contentType,
        'Content-Length': item.bytes.length,
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(item.bytes);
      return;
    }

    // Server-fallback native routing endpoint (strict Origin + Content-Type + explicit consent + rate limit)
    if (lowerPath === `${prefix}/api/route` && req.method === 'POST') {
      if (!isAllowedHostHeader(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"disallowed Host header"}');
        return;
      }
      const origin = req.headers.origin || '';
      if (!relay.allowedOrigin(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"origin not allowed"}');
        return;
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        res.writeHead(415, { 'Content-Type': 'application/json' });
        res.end('{"error":"Content-Type must be application/json"}');
        return;
      }
      if (tooManyRoute(req)) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end('{"error":"server routing rate limit exceeded"}');
        return;
      }
      const body = await readJsonBody(req, res, MAX_INPUT_BYTES + 4 * 1024 * 1024);
      if (!body) return;
      if (body.consent !== true) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Explicit user consent (consent: true) is required before routing on the server.' }));
        return;
      }
      try {
        const encoding = body.encoding === 'base64' ? 'base64' : 'utf8';
        const boardBytes = Buffer.from(String(body.board || ''), encoding);
        const proBytes = body.pro ? Buffer.from(String(body.pro), encoding) : null;
        const druBytes = body.dru ? Buffer.from(String(body.dru), encoding) : null;
        const result = await routeNative({
          filename: body.filename,
          boardBytes,
          proBytes,
          druBytes,
          maxPasses: body.maxPasses ?? 40,
          seed: body.seed ?? 0,
          deterministic: body.deterministic === true,
          maxTimeSecs: body.maxTimeSecs ?? 20,
          threads: body.threads ?? 4,
          routerBin: relayOptions.routerBin,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            engine: 'server',
            deterministic: result.deterministic,
            threads: result.threads,
            ms: result.ms,
            outputName: result.outputName,
            routedBase64: result.routedBytes.toString('base64'),
            sha256: result.sha256,
            inspect: result.inspect,
            drc: result.drc,
            drcClearanceExit: result.drcClearanceExit,
          })
        );
      } catch (err) {
        const code = err?.statusCode || 400;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: sanitizeError(err?.message || 'Server routing failed.') }));
      }
      return;
    }

    // MCP endpoints: /BoardLab/mcp (headless) or /BoardLab/mcp/<code> (browser tab relay)
    if (lowerPath === `${prefix}/mcp` || lowerPath.startsWith(`${prefix}/mcp/`)) {
      if (!isAllowedHostHeader(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"disallowed Host header"}');
        return;
      }
      // Enforce Origin whenever a browser sends one (MCP Streamable HTTP DNS-rebinding / CSRF protection)
      if (req.headers.origin && !relay.allowedOrigin(req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end('{"error":"origin not allowed"}');
        return;
      }
      const code = cleanPath.slice(prefix.length + '/mcp'.length).replace(/^\//, '');
      if (req.method === 'POST') {
        const body = await readJsonBody(req, res, 16 * 1024 * 1024);
        if (!body) return;
        req.body = body;
      }
      return relay.handleMcp(req, res, code || null);
    }

    // Optional static file serving for local development & E2E
    if (serveStatic && (req.method === 'GET' || req.method === 'HEAD')) {
      return serveStaticFile(req, res, url.pathname, staticRoot);
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"not found"}');
  });

  server.on('upgrade', (req, socket, head) => {
    let cleanPath;
    try {
      cleanPath = new URL(req.url || '/', 'http://127.0.0.1').pathname.replace(/\/+$/, '').toLowerCase();
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    if (cleanPath !== `${prefix}/ws` || tooMany(req)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => relay.acceptBrowser(ws, req));
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      resolve({
        port: server.address().port,
        host,
        base,
        relay,
        close: () =>
          new Promise((done) => {
            relay.close();
            clearInterval(sweep);
            wss.close();
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const origins = (process.env.ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const trustProxy = (process.env.TRUST_PROXY || '').split(',').map((s) => s.trim()).filter(Boolean);
  const port = Number(process.env.PORT || 8790);
  const host = process.env.HOST || '127.0.0.1';
  const base = process.env.BASE || '/BoardLab';
  const serveStatic = process.env.SERVE_STATIC === '1';
  start({
    port,
    host,
    base,
    serveStatic,
    trustProxy,
    ...(process.env.CLIENT_IP_HEADER ? { clientIpHeader: process.env.CLIENT_IP_HEADER } : {}),
    relayOptions: {
      ...(origins.length ? { origins } : {}),
      allowLocalOrigins: process.env.ALLOW_LOCAL === '1',
    },
  }).then((s) => {
    console.log(
      `BoardLab bridge listening on http://${s.host}:${s.port}${s.base}` +
        `${serveStatic ? ` (web app at http://${s.host}:${s.port}/)` : ''}`
    );
  });
}
