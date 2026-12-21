// SPDX-License-Identifier: GPL-3.0-only
// Zero-dependency pure-Node 2D PCB PNG renderer for headless MCP preview_board calls.

import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createCanvas(width, height, bg) {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    buf[o] = bg[0];
    buf[o + 1] = bg[1];
    buf[o + 2] = bg[2];
    buf[o + 3] = 255;
  }

  function blend(x, y, r, g, b, a) {
    if (x < 0 || y < 0 || x >= width || y >= height || a <= 0) return;
    const o = (y * width + x) * 4;
    if (a >= 1) {
      buf[o] = r;
      buf[o + 1] = g;
      buf[o + 2] = b;
      buf[o + 3] = 255;
      return;
    }
    const inv = 1 - a;
    buf[o] = Math.round(r * a + buf[o] * inv);
    buf[o + 1] = Math.round(g * a + buf[o + 1] * inv);
    buf[o + 2] = Math.round(b * a + buf[o + 2] * inv);
    buf[o + 3] = 255;
  }

  function fillCircle(cx, cy, rad, color) {
    const r = Math.max(0.75, rad);
    const x0 = Math.max(0, Math.floor(cx - r - 1));
    const x1 = Math.min(width - 1, Math.ceil(cx + r + 1));
    const y0 = Math.max(0, Math.floor(cy - r - 1));
    const y1 = Math.min(height - 1, Math.ceil(cy + r + 1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= r - 0.5) blend(x, y, color[0], color[1], color[2], color[3]);
        else if (d <= r + 0.5) blend(x, y, color[0], color[1], color[2], color[3] * (r + 0.5 - d));
      }
    }
  }

  function strokeCircle(cx, cy, rad, thick, color) {
    const half = Math.max(0.75, thick * 0.5);
    const outer = rad + half;
    const inner = Math.max(0, rad - half);
    const x0 = Math.max(0, Math.floor(cx - outer - 1));
    const x1 = Math.min(width - 1, Math.ceil(cx + outer + 1));
    const y0 = Math.max(0, Math.floor(cy - outer - 1));
    const y1 = Math.min(height - 1, Math.ceil(cy + outer + 1));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d >= inner && d <= outer) blend(x, y, color[0], color[1], color[2], color[3]);
      }
    }
  }

  function fillRect(x0, y0, x1, y1, color) {
    const lx = Math.max(0, Math.floor(Math.min(x0, x1)));
    const rx = Math.min(width - 1, Math.ceil(Math.max(x0, x1)));
    const ty = Math.max(0, Math.floor(Math.min(y0, y1)));
    const by = Math.min(height - 1, Math.ceil(Math.max(y0, y1)));
    for (let y = ty; y <= by; y++) {
      for (let x = lx; x <= rx; x++) blend(x, y, color[0], color[1], color[2], color[3]);
    }
  }

  function drawSegment(x1, y1, x2, y2, widthPx, color, dashed = false) {
    const r = Math.max(0.7, widthPx * 0.5);
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-6) {
      fillCircle(x1, y1, r, color);
      return;
    }
    const len = Math.sqrt(lenSq);
    if (dashed) {
      const step = 7;
      for (let t = 0; t < len; t += step * 2) {
        const a = t / len;
        const b = Math.min(1, (t + step) / len);
        drawSegment(x1 + dx * a, y1 + dy * a, x1 + dx * b, y1 + dy * b, widthPx, color, false);
      }
      return;
    }
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - r - 1));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(x1, x2) + r + 1));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - r - 1));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(y1, y2) + r + 1));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        let t = ((x - x1) * dx + (y - y1) * dy) / lenSq;
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const px = x1 + t * dx;
        const py = y1 + t * dy;
        const d = Math.hypot(x - px, y - py);
        if (d <= r - 0.5) blend(x, y, color[0], color[1], color[2], color[3]);
        else if (d <= r + 0.5) blend(x, y, color[0], color[1], color[2], color[3] * (r + 0.5 - d));
      }
    }
  }

  function fillPolygon(pts, color) {
    if (!pts || pts.length < 3) return;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(height - 1, Math.ceil(maxY));
    for (let y = y0; y <= y1; y++) {
      const scanY = y + 0.5;
      const xs = [];
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i];
        const [xj, yj] = pts[j];
        if ((yi > scanY) !== (yj > scanY)) {
          xs.push(xi + ((scanY - yi) * (xj - xi)) / (yj - yi));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const ax = Math.max(0, Math.floor(xs[k]));
        const bx = Math.min(width - 1, Math.ceil(xs[k + 1]));
        for (let x = ax; x <= bx; x++) blend(x, y, color[0], color[1], color[2], color[3]);
      }
    }
  }

  return { buf, fillCircle, strokeCircle, fillRect, drawSegment, fillPolygon };
}

/**
 * Renders a BoardLab board inspect JSON + optional DRC report into a PNG Buffer.
 */
export function renderBoardPng(inspect, { drc = null, view = {}, width = 960, height = 640 } = {}) {
  const w = Math.max(320, Math.min(1600, Math.round(width)));
  const h = Math.max(240, Math.min(1200, Math.round(height)));
  const show = {
    front: view.front !== false,
    back: view.back !== false,
    pads: view.pads !== false,
    zones: view.zones !== false,
    ratsnest: view.ratsnest !== false,
    issues: view.issues !== false,
    keepouts: view.keepouts !== false,
  };

  const c = createCanvas(w, h, [22, 34, 35]);

  if (!inspect || !inspect.bounds_mm) {
    return encodePng(w, h, c.buf);
  }

  // Subtle background grid
  for (let gx = 24; gx < w; gx += 24) {
    for (let gy = 24; gy < h; gy += 24) {
      c.fillRect(gx, gy, gx, gy, [52, 76, 77, 0.7]);
    }
  }

  const b = inspect.bounds_mm;
  const bw = Math.max(1, b.width || 10);
  const bh = Math.max(1, b.height || 10);
  const padPx = Math.min(w, h) * 0.08;
  let scale = Math.min((w - 2 * padPx) / bw, (h - 2 * padPx) / bh);
  let cxMm = (b.min_x + b.max_x) * 0.5;
  let cyMm = (b.min_y + b.max_y) * 0.5;

  // Optional zoom onto a focused DRC issue
  let focusIssueObj = null;
  if (view.focus_issue && drc?.issues) {
    focusIssueObj = drc.issues.find((i) => i.id === view.focus_issue) || null;
    if (focusIssueObj && Array.isArray(focusIssueObj.location_mm)) {
      cxMm = focusIssueObj.location_mm[0];
      cyMm = focusIssueObj.location_mm[1];
      scale *= 2.4;
    }
  }

  // Board coordinates are math Y-up; screen canvas is Y-down.
  const toScreen = (xMm, yMm) => [
    w * 0.5 + (xMm - cxMm) * scale,
    h * 0.5 - (yMm - cyMm) * scale,
  ];

  // 1. Board substrate fill + outline
  const outlinePts = (inspect.outline_mm || []).map(([x, y]) => toScreen(x, y));
  if (outlinePts.length >= 3) {
    c.fillPolygon(outlinePts, [15, 76, 70, 1]);
  }

  // 2. Copper pour zones
  if (show.zones) {
    for (const z of inspect.zones || []) {
      const pts = (z.pts || []).map(([x, y]) => toScreen(x, y));
      const col = z.layer === 0 ? [210, 150, 62, 0.14] : [88, 152, 224, 0.14];
      c.fillPolygon(pts, col);
    }
  }

  // 3. Keepouts
  if (show.keepouts) {
    for (const k of inspect.keepouts || []) {
      const pts = (k.pts || []).map(([x, y]) => toScreen(x, y));
      c.fillPolygon(pts, [224, 92, 74, 0.16]);
    }
  }

  const netIdByName = new Map((inspect.nets || []).map((n) => [n.name, n.id]));
  const hlNetId = view.highlight_net ? netIdByName.get(view.highlight_net) ?? -1 : -1;
  const hlComp = view.highlight_component || '';

  const layerCount = Math.max(1, (inspect.layers || []).length);

  // 4. Bottom + inner copper traces first, then top copper
  const traceOrder = [...(inspect.traces || [])].sort((a, b2) => b2.layer - a.layer);
  for (const tr of traceOrder) {
    const isTop = tr.layer === 0;
    const isBot = tr.layer === layerCount - 1 && layerCount > 1;
    if (isTop && !show.front) continue;
    if (isBot && !show.back) continue;
    const isHl = hlNetId > 0 && tr.net_id === hlNetId;
    const dim = hlNetId > 0 && !isHl ? 0.28 : 0.92;
    const col = isHl
      ? [255, 232, 118, 1]
      : isTop
        ? [235, 179, 84, dim]
        : isBot
          ? [102, 166, 230, dim]
          : [152, 209, 134, dim];
    const wPx = Math.max(1.2, (tr.width_mm || 0.2) * scale);
    for (let i = 0; i + 1 < tr.pts.length; i++) {
      const [x1, y1] = toScreen(tr.pts[i][0], tr.pts[i][1]);
      const [x2, y2] = toScreen(tr.pts[i + 1][0], tr.pts[i + 1][1]);
      c.drawSegment(x1, y1, x2, y2, wPx, col);
    }
  }

  // 5. Pads & drills
  if (show.pads) {
    for (const p of inspect.pads || []) {
      const [px, py] = toScreen(p.x_mm, p.y_mm);
      const isHl = (hlNetId > 0 && p.net_id === hlNetId) || (hlComp && p.comp_ref === hlComp);
      const col = isHl
        ? [255, 240, 140, 1]
        : p.is_smd
          ? (p.layers?.[0] === 0 ? [228, 191, 112, 0.96] : [132, 184, 238, 0.96])
          : [228, 188, 108, 0.98];
      const sh = p.shape || { kind: 'circle', r: 0.4 };
      if (sh.kind === 'circle') {
        const [cx, cy] = toScreen(p.x_mm + (sh.cx || 0), p.y_mm + (sh.cy || 0));
        c.fillCircle(cx, cy, (sh.r || 0.4) * scale, col);
      } else if (sh.kind === 'rect') {
        const [x0, y0] = toScreen(p.x_mm + (sh.lx || -0.4), p.y_mm + (sh.uy || 0.4));
        const [x1, y1] = toScreen(p.x_mm + (sh.rx || 0.4), p.y_mm + (sh.ly || -0.4));
        c.fillRect(x0, y0, x1, y1, col);
      } else if (sh.kind === 'oval') {
        const [ax, ay] = toScreen(p.x_mm + (sh.ax || 0), p.y_mm + (sh.ay || 0));
        const [bx, by] = toScreen(p.x_mm + (sh.bx || 0), p.y_mm + (sh.by || 0));
        c.drawSegment(ax, ay, bx, by, Math.max(2, (sh.r || 0.4) * 2 * scale), col);
      } else if (sh.kind === 'poly' && Array.isArray(sh.pts)) {
        const pts = sh.pts.map(([dx, dy]) => toScreen(p.x_mm + dx, p.y_mm + dy));
        c.fillPolygon(pts, col);
      } else if (sh.kind === 'path' && Array.isArray(sh.pts) && sh.pts.length >= 2) {
        for (let i = 0; i + 1 < sh.pts.length; i++) {
          const [x1, y1] = toScreen(p.x_mm + sh.pts[i][0], p.y_mm + sh.pts[i][1]);
          const [x2, y2] = toScreen(p.x_mm + sh.pts[i + 1][0], p.y_mm + sh.pts[i + 1][1]);
          c.drawSegment(x1, y1, x2, y2, Math.max(2, (sh.w || 0.4) * scale), col);
        }
      } else {
        c.fillCircle(px, py, 0.45 * scale, col);
      }
      if (p.drill_mm > 0) {
        c.fillCircle(px, py, p.drill_mm * 0.5 * scale, [16, 30, 32, 1]);
      }
    }
  }

  // 6. Vias
  for (const v of inspect.vias || []) {
    const [vx, vy] = toScreen(v.x_mm, v.y_mm);
    const isHl = hlNetId > 0 && v.net_id === hlNetId;
    c.fillCircle(vx, vy, Math.max(2, (v.radius_mm || 0.35) * scale), isHl ? [255, 240, 140, 1] : [206, 222, 220, 0.98]);
    c.fillCircle(vx, vy, Math.max(1, (v.drill_mm || 0.3) * 0.5 * scale), [15, 26, 28, 1]);
  }

  // 7. Ratsnest airwires
  if (show.ratsnest) {
    for (const wWire of inspect.ratsnest || []) {
      const [x1, y1] = toScreen(wWire.from[0], wWire.from[1]);
      const [x2, y2] = toScreen(wWire.to[0], wWire.to[1]);
      const isHl = hlNetId > 0 && wWire.net_id === hlNetId;
      c.drawSegment(x1, y1, x2, y2, isHl ? 2.0 : 1.1, isHl ? [150, 255, 240, 1] : [132, 232, 224, 0.72], true);
    }
  }

  // 8. Board outline border
  if (outlinePts.length >= 3) {
    for (let i = 0; i < outlinePts.length; i++) {
      const a = outlinePts[i];
      const b2 = outlinePts[(i + 1) % outlinePts.length];
      c.drawSegment(a[0], a[1], b2[0], b2[1], 2.0, [142, 198, 178, 1]);
    }
  }

  // 9. DRC issue callout rings
  if (show.issues && drc?.issues?.length) {
    for (const iss of drc.issues.slice(0, 60)) {
      if (!Array.isArray(iss.location_mm)) continue;
      const [ix, iy] = toScreen(iss.location_mm[0], iss.location_mm[1]);
      const isFocused = focusIssueObj && focusIssueObj.id === iss.id;
      const col = iss.severity === 'error' ? [242, 92, 84, 0.95] : [245, 184, 68, 0.92];
      c.strokeCircle(ix, iy, isFocused ? 18 : 11, isFocused ? 3.5 : 2.2, col);
      if (isFocused) c.strokeCircle(ix, iy, 26, 1.5, [255, 236, 150, 0.85]);
    }
  }

  return encodePng(w, h, c.buf);
}

import { getPart, getSymbol } from '../src/eda/library.js';
import { pinSchematicPosition } from '../src/eda/erc.js';

const POWER_NET_RE = /^(VBUS|3V3|5V|GND|VDD)$/i;

/**
 * Renders a BoardLab block diagram into a PNG Buffer for headless MCP preview_board calls.
 */
export function renderBlocksPng(project, { width = 960, height = 640 } = {}) {
  const w = Math.max(320, Math.min(1600, Math.round(width)));
  const h = Math.max(240, Math.min(1200, Math.round(height)));
  const c = createCanvas(w, h, [22, 34, 35]);

  for (let gx = 24; gx < w; gx += 24) {
    for (let gy = 24; gy < h; gy += 24) {
      c.fillRect(gx, gy, gx, gy, [52, 76, 77, 0.7]);
    }
  }

  const blocks = project?.blocks || [];
  if (!blocks.length) return encodePng(w, h, c.buf);

  // Dynamic bounding box so blocks outside default coordinates never clip
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of blocks) {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  const bw = Math.max(20, maxX - minX + 6);
  const bh = Math.max(15, maxY - minY + 6);
  const scale = Math.min((w - 72) / bw, (h - 72) / bh);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const pt = (gx, gy) => [w * 0.5 + (gx - cx) * scale, h * 0.5 + (gy - cy) * scale];

  const byId = new Map(blocks.map((b) => [b.id, b]));

  // Draw inter-block links
  for (const b of blocks) {
    const [x1, y1] = pt(b.x + b.w, b.y + b.h * 0.5);
    for (const lnk of b.links || []) {
      const dst = byId.get(lnk.to);
      if (!dst) continue;
      const [x2, y2] = pt(dst.x, dst.y + dst.h * 0.5);
      const midX = (x1 + x2) * 0.5;
      c.drawSegment(x1, y1, midX, y1, 2.2, [101, 205, 185, 0.9]);
      c.drawSegment(midX, y1, midX, y2, 2.2, [101, 205, 185, 0.9]);
      c.drawSegment(midX, y2, x2, y2, 2.2, [101, 205, 185, 0.9]);
      c.fillCircle(x2, y2, 3.5, [101, 205, 185, 1]);
    }
  }

  // Draw functional blocks with requirement-status accent bar
  for (const b of blocks) {
    const [x0, y0] = pt(b.x, b.y);
    const [x1, y1] = pt(b.x + b.w, b.y + b.h);
    const reqStatuses = (b.requirements || []).map((k) => project.requirements?.[k]?.status || 'open');
    const accent = reqStatuses.includes('open')
      ? [242, 96, 88, 1]
      : reqStatuses.includes('assumed')
        ? [245, 184, 68, 1]
        : [82, 204, 150, 1];
    c.fillRect(x0, y0, x1, y1, [28, 46, 47, 0.96]);
    c.fillRect(x0, y0, x0 + 6, y1, accent);
    c.drawSegment(x0, y0, x1, y0, 1.8, [110, 155, 152, 0.9]);
    c.drawSegment(x1, y0, x1, y1, 1.8, [110, 155, 152, 0.9]);
    c.drawSegment(x1, y1, x0, y1, 1.8, [110, 155, 152, 0.9]);
    c.drawSegment(x0, y1, x0, y0, 1.8, [110, 155, 152, 0.9]);
    (b.refs || []).forEach((ref, idx) => {
      const sym = project.schematic?.symbols?.find((s) => s.ref === ref);
      const part = sym ? getPart(sym.part_id) : null;
      const bx = x0 + 16 + (idx % 4) * 28;
      const by = y1 - 18 - Math.floor(idx / 4) * 16;
      if (bx + 22 < x1 - 4 && by > y0 + 8) {
        c.fillRect(bx, by, bx + 22, by + 10, part ? [13, 115, 102, 0.9] : [80, 96, 98, 0.8]);
      }
    });
  }

  return encodePng(w, h, c.buf);
}

/**
 * Renders a BoardLab schematic + ERC issue rings into a PNG Buffer for headless MCP preview_board calls.
 */
export function renderSchematicPng(project, { view = {}, width = 960, height = 640 } = {}) {
  const w = Math.max(320, Math.min(1600, Math.round(width)));
  const h = Math.max(240, Math.min(1200, Math.round(height)));
  const c = createCanvas(w, h, [22, 34, 35]);

  for (let gx = 24; gx < w; gx += 24) {
    for (let gy = 24; gy < h; gy += 24) {
      c.fillRect(gx, gy, gx, gy, [52, 76, 77, 0.7]);
    }
  }

  const symbols = project?.schematic?.symbols || [];
  if (!symbols.length) return encodePng(w, h, c.buf);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const sym of symbols) {
    const def = getSymbol(sym.symbol_id);
    minX = Math.min(minX, sym.x - 4);
    minY = Math.min(minY, sym.y - 4);
    maxX = Math.max(maxX, sym.x + (def?.width ?? 10) + 6);
    maxY = Math.max(maxY, sym.y + (def?.height ?? 8) + 4);
  }
  const bw = Math.max(20, maxX - minX + 6);
  const bh = Math.max(15, maxY - minY + 6);
  let scale = Math.min((w - 72) / bw, (h - 72) / bh);
  let cx = (minX + maxX) * 0.5;
  let cy = (minY + maxY) * 0.5;

  const erc = project.erc;
  if (view.focus_issue && erc?.issues?.length) {
    const foc = erc.issues.find((i) => i.id === view.focus_issue);
    if (foc && Array.isArray(foc.location)) {
      cx = foc.location[0];
      cy = foc.location[1];
      scale *= 1.45;
    }
  }
  const pt = (gx, gy) => [w * 0.5 + (gx - cx) * scale, h * 0.5 + (gy - cy) * scale];

  const symByRef = new Map(symbols.map((s) => [s.ref, s]));
  const errorNets = new Set((erc?.issues || []).filter((i) => i.severity === 'error' && i.net).map((i) => i.net));

  // 1. Draw signal nets (power rails drawn as clean local pin stubs unless errored/highlighted)
  for (const net of project.schematic.nets || []) {
    const isErr = errorNets.has(net.name);
    const isHl = view.highlight_net && view.highlight_net === net.name;
    const isPower = POWER_NET_RE.test(net.name);
    if (isPower && !isErr && !isHl) continue;

    const pts = [];
    for (const pinRef of net.pins || []) {
      const [ref, pnum] = pinRef.split('.');
      const sym = symByRef.get(ref);
      const def = sym ? getSymbol(sym.symbol_id) : null;
      const pin = def?.pins?.find((p) => String(p.number) === String(pnum));
      if (sym && pin) pts.push(pt(...pinSchematicPosition(sym, pin)));
    }
    const col = isErr
      ? [242, 92, 84, 1]
      : isHl
        ? [255, 240, 140, 1]
        : isPower
          ? [235, 179, 84, 0.85]
          : [101, 205, 185, 0.9];
    const lineW = isErr || isHl ? 2.6 : 1.7;
    for (let i = 0; i + 1 < pts.length; i++) {
      const [x1, y1] = pts[i];
      const [x2, y2] = pts[i + 1];
      const mx = (x1 + x2) * 0.5;
      c.drawSegment(x1, y1, mx, y1, lineW, col);
      c.drawSegment(mx, y1, mx, y2, lineW, col);
      c.drawSegment(mx, y2, x2, y2, lineW, col);
    }
    for (const [px, py] of pts) {
      c.fillCircle(px, py, 2.8, col);
    }
  }

  // 2. Draw symbols & pins
  for (const sym of symbols) {
    const def = getSymbol(sym.symbol_id);
    if (!def) continue;
    const [x0, y0] = pt(sym.x, sym.y);
    const [x1, y1] = pt(sym.x + def.width, sym.y + def.height);
    c.fillRect(x0, y0, x1, y1, [28, 48, 49, 0.96]);
    c.drawSegment(x0, y0, x1, y0, 1.8, [160, 205, 198, 1]);
    c.drawSegment(x1, y0, x1, y1, 1.8, [160, 205, 198, 1]);
    c.drawSegment(x1, y1, x0, y1, 1.8, [160, 205, 198, 1]);
    c.drawSegment(x0, y1, x0, y0, 1.8, [160, 205, 198, 1]);

    for (const pin of def.pins) {
      const [px, py] = pt(...pinSchematicPosition(sym, pin));
      const edgeX = pin.side === 'left' ? x0 : pin.side === 'right' ? x1 : px;
      const edgeY = pin.side === 'top' ? y0 : pin.side === 'bottom' ? y1 : py;
      c.drawSegment(edgeX, edgeY, px, py, 1.8, [228, 188, 108, 0.95]);
      c.fillCircle(px, py, 2.6, [238, 210, 130, 1]);
    }
  }

  // 3. ERC issue callout rings
  if (view.issues !== false && erc?.issues?.length) {
    for (const iss of erc.issues) {
      if (!Array.isArray(iss.location)) continue;
      const [ix, iy] = pt(iss.location[0], iss.location[1]);
      const isFocused = view.focus_issue && view.focus_issue === iss.id;
      const col = iss.severity === 'error' ? [242, 92, 84, 0.98] : [245, 184, 68, 0.95];
      c.strokeCircle(ix, iy, isFocused ? 20 : 13, isFocused ? 3.5 : 2.4, col);
      if (isFocused) c.strokeCircle(ix, iy, 28, 1.5, [255, 236, 150, 0.9]);
    }
  }

  return encodePng(w, h, c.buf);
}
