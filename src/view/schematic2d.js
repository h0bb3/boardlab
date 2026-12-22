// SPDX-License-Identifier: GPL-3.0-only
// Interactive high-DPI 2D Canvas renderer for BoardLab Block Diagram and Schematic views:
// pan/zoom, touch pinch, hit-testing ("this"), orthogonal signal wires, local power flags,
// no-connect markers, ERC callout rings, and PNG screenshot export for MCP preview_board.

import { pinSchematicPosition } from '../eda/erc.js';
import { getPart, getSymbol } from '../eda/library.js';
import { isDark } from '../theme.js';

const POWER_NET_RE = /^(VBUS|3V3|5V|GND|VDD)$/i;

function schematicPalette() {
  const dark = isDark();
  return dark
    ? {
        bg: '#162223',
        grid: '#283b3d',
        cardFill: '#1e2f30',
        cardStroke: '#4c6d70',
        cardHead: '#243b3c',
        ink: '#e1f0ef',
        muted: '#9ab4b6',
        accent: '#65cdb9',
        wire: '#65cdb9',
        wirePower: '#efb85b',
        wireErr: '#f26058',
        wireHl: '#fff08a',
        pinStub: '#e8bd6c',
        pinPower: '#efb85b',
        pinOut: '#65cdb9',
        pinIn: '#6cb0ee',
        pinBidir: '#8cd490',
        pinPassive: '#9ab4b6',
        ok: '#52cc96',
        warn: '#f5b844',
        err: '#f26058',
        badgeBg: '#193533',
        pillBg: '#1c2b2c',
        pillBorder: '#375052',
      }
    : {
        bg: '#edf4f3',
        grid: '#ccdcdb',
        cardFill: '#fbfdfc',
        cardStroke: '#7ba0a3',
        cardHead: '#e2efed',
        ink: '#1c3437',
        muted: '#536c70',
        accent: '#0d7366',
        wire: '#0d7366',
        wirePower: '#b87414',
        wireErr: '#c72c26',
        wireHl: '#c78800',
        pinStub: '#996515',
        pinPower: '#c27b14',
        pinOut: '#0d7366',
        pinIn: '#2766a8',
        pinBidir: '#267d4e',
        pinPassive: '#637b7f',
        ok: '#229263',
        warn: '#c27a0e',
        err: '#c72c26',
        badgeBg: '#daf0ec',
        pillBg: '#f6faf9',
        pillBorder: '#c5d7d7',
      };
}

function roundRectPath(g, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  g.beginPath();
  g.moveTo(x + rad, y);
  g.lineTo(x + w - rad, y);
  g.quadraticCurveTo(x + w, y, x + w, y + rad);
  g.lineTo(x + w, y + h - rad);
  g.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  g.lineTo(x + rad, y + h);
  g.quadraticCurveTo(x, y + h, x, y + h - rad);
  g.lineTo(x, y + rad);
  g.quadraticCurveTo(x, y, x + rad, y);
  g.closePath();
}

export function createSchematic2D(canvas, { onSelect = () => {}, onHover = () => {} } = {}) {
  const ctx = canvas.getContext('2d');
  let project = null;
  let mode = 'blocks'; // 'blocks' | 'schematic'
  let view = { issues: true, highlight_net: '', highlight_component: '', focus_issue: '' };
  let selection = null;

  // Camera in grid coordinates (Y-down: X ~ 0..108, Y ~ 0..42)
  const cam = { cx: 52, cy: 21, scale: 10, minScale: 3, maxScale: 45 };
  let cssW = 800;
  let cssH = 500;
  let measured = false;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  function resize() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    const nextW = Math.round(rect.width);
    const nextH = Math.round(rect.height);
    const sizeChanged = !measured || Math.abs(nextW - cssW) > 24 || Math.abs(nextH - cssH) > 24;
    measured = true;
    cssW = nextW;
    cssH = nextH;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    if (sizeChanged && project && !view.focus_issue) fit();
    else draw();
  }

  function toScreen(gx, gy, useCam = cam, w = cssW, h = cssH) {
    return [w * 0.5 + (gx - useCam.cx) * useCam.scale, h * 0.5 + (gy - useCam.cy) * useCam.scale];
  }

  function toGrid(sx, sy) {
    return [cam.cx + (sx - cssW * 0.5) / cam.scale, cam.cy + (sy - cssH * 0.5) / cam.scale];
  }

  function boundsFor(proj, renderMode) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    if (renderMode === 'blocks') {
      for (const b of proj?.blocks || []) {
        minX = Math.min(minX, b.x);
        minY = Math.min(minY, b.y);
        maxX = Math.max(maxX, b.x + b.w);
        maxY = Math.max(maxY, b.y + b.h);
      }
    } else {
      for (const s of proj?.schematic?.symbols || []) {
        const def = getSymbol(s.symbol_id);
        const w = def?.width ?? 10;
        const h = def?.height ?? 8;
        minX = Math.min(minX, s.x - 4);
        minY = Math.min(minY, s.y - 4);
        maxX = Math.max(maxX, s.x + w + 6);
        maxY = Math.max(maxY, s.y + h + 4);
      }
    }
    if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 94, maxY: 42 };
    return { minX: minX - 3, minY: minY - 4, maxX: maxX + 3, maxY: maxY + 3 };
  }

  function fit() {
    const b = boundsFor(project, mode);
    const bw = Math.max(20, b.maxX - b.minX);
    const bh = Math.max(15, b.maxY - b.minY);
    cam.cx = (b.minX + b.maxX) * 0.5;
    cam.cy = (b.minY + b.maxY) * 0.5;
    const margin = 0.84;
    cam.scale = Math.max(cam.minScale, Math.min(cam.maxScale, Math.min((cssW * margin) / bw, (cssH * margin) / bh)));
    draw();
  }

  function focusPoint(gx, gy, zoomFactor = 1.6) {
    const b = boundsFor(project, mode);
    const fitScale = Math.min((cssW * 0.84) / Math.max(20, b.maxX - b.minX), (cssH * 0.84) / Math.max(15, b.maxY - b.minY));
    cam.cx = gx;
    cam.cy = gy;
    cam.scale = Math.max(cam.minScale, Math.min(cam.maxScale, fitScale * zoomFactor));
    draw();
  }

  function zoomBy(factor, anchorX = cssW * 0.5, anchorY = cssH * 0.5) {
    const [gx, gy] = toGrid(anchorX, anchorY);
    cam.scale = Math.max(cam.minScale, Math.min(cam.maxScale, cam.scale * factor));
    const [nx, ny] = toScreen(gx, gy);
    cam.cx += (nx - anchorX) / cam.scale;
    cam.cy += (ny - anchorY) / cam.scale;
    draw();
  }

  function setData(nextProj, nextMode, nextView, nextSelection, { refit = false } = {}) {
    const modeChanged = nextMode && nextMode !== mode;
    const projChanged = nextProj?.meta?.id !== project?.meta?.id;
    project = nextProj;
    if (nextMode === 'blocks' || nextMode === 'schematic') mode = nextMode;
    if (nextView) view = { ...view, ...nextView };
    selection = nextSelection ?? null;
    if (refit || modeChanged || projChanged) {
      fit();
    } else {
      draw();
    }
  }

  function renderBlocks(g, w, h, proj, useCam, pal) {
    const pt = (gx, gy) => toScreen(gx, gy, useCam, w, h);
    const s = useCam.scale;
    const blocks = proj?.blocks || [];
    const byId = new Map(blocks.map((b) => [b.id, b]));

    // Draw requirement summary header inside canvas (below top overlay)
    const reqs = Object.values(proj?.requirements || {});
    const cCount = reqs.filter((r) => r.status === 'confirmed').length;
    const aCount = reqs.filter((r) => r.status === 'assumed').length;
    const oCount = reqs.filter((r) => r.status === 'open').length;

    // 1. Inter-block orthogonal signal/power links (lines first, pills drawn after blocks!)
    const linkLabels = [];
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (const b of blocks) {
      const [x1, y1] = pt(b.x + b.w, b.y + b.h * 0.5);
      for (const lnk of b.links || []) {
        const dst = byId.get(lnk.to);
        if (!dst) continue;
        const [x2, y2] = pt(dst.x, dst.y + dst.h * 0.5);
        const midX = (x1 + x2) * 0.5;
        const isPower = /5V|3V3|VBUS|rail/i.test(lnk.label);
        g.strokeStyle = isPower ? pal.wirePower : pal.wire;
        g.lineWidth = Math.max(1.6, s * 0.19);
        g.beginPath();
        g.moveTo(x1, y1);
        g.lineTo(midX, y1);
        g.lineTo(midX, y2);
        g.lineTo(x2, y2);
        g.stroke();

        // Arrowhead
        const ah = Math.max(5, s * 0.65);
        g.fillStyle = isPower ? pal.wirePower : pal.wire;
        g.beginPath();
        g.moveTo(x2, y2);
        g.lineTo(x2 - ah, y2 - ah * 0.55);
        g.lineTo(x2 - ah, y2 + ah * 0.55);
        g.closePath();
        g.fill();

        if (s >= 5.5 && lnk.label) {
          linkLabels.push({ lx: midX, ly: (y1 + y2) * 0.5, label: lnk.label, isPower });
        }
      }
    }

    // 2. Functional blocks
    for (const b of blocks) {
      const [x0, y0] = pt(b.x, b.y);
      const bw = b.w * s;
      const bh = b.h * s;
      const statuses = (b.requirements || []).map((k) => proj.requirements?.[k]?.status || 'open');
      const statusCol = statuses.includes('open')
        ? pal.err
        : statuses.includes('assumed')
          ? pal.warn
          : pal.ok;
      const isSel = selection?.kind === 'block' && selection.id === b.id;

      roundRectPath(g, x0, y0, bw, bh, Math.max(6, s * 0.8));
      g.fillStyle = pal.cardFill;
      g.fill();
      g.strokeStyle = isSel ? pal.wireHl : pal.cardStroke;
      g.lineWidth = isSel ? 2.5 : 1.4;
      g.stroke();

      // Left certainty accent strip
      roundRectPath(g, x0, y0, Math.max(4, s * 0.55), bh, 4);
      g.fillStyle = statusCol;
      g.fill();

      // Title & role
      const padX = Math.max(10, s * 1.1);
      g.textAlign = 'left';
      g.textBaseline = 'top';
      g.fillStyle = pal.ink;
      g.font = `700 ${Math.max(11, Math.min(15, s * 1.35))}px "DM Sans", system-ui, sans-serif`;
      g.fillText(b.name, x0 + padX, y0 + Math.max(7, s * 0.85), bw - padX - 8);

      g.fillStyle = pal.muted;
      g.font = `500 ${Math.max(9.5, Math.min(12, s * 1.02))}px "DM Sans", system-ui, sans-serif`;
      g.fillText(b.role || '', x0 + padX, y0 + Math.max(22, s * 2.65), bw - padX - 8);

      // Component + LCSC pills inside block
      if (s >= 5.5 && b.refs?.length) {
        let px = x0 + padX;
        const py = y0 + bh - Math.max(22, s * 2.4);
        const fontPx = Math.max(9, Math.min(11, s * 0.95));
        g.font = `600 ${fontPx}px ui-monospace, monospace`;
        for (const ref of b.refs) {
          const sym = proj.schematic?.symbols?.find((sy) => sy.ref === ref);
          const part = sym ? getPart(sym.part_id) : null;
          const lbl = part ? `${ref}·${part.lcsc}` : ref;
          const tw = g.measureText(lbl).width + 8;
          if (px + tw > x0 + bw - 6) break;
          roundRectPath(g, px, py, tw, fontPx + 6, 4);
          g.fillStyle = pal.badgeBg;
          g.fill();
          g.fillStyle = pal.accent;
          g.fillText(lbl, px + 4, py + 3);
          px += tw + 4;
        }
      }
    }

    // 2b. Link label pills on top so block edges never clip labels
    for (const ll of linkLabels) {
      g.font = `600 ${Math.max(9.5, Math.min(11.5, s * 1.0))}px "DM Sans", system-ui, sans-serif`;
      const tw = g.measureText(ll.label).width;
      roundRectPath(g, ll.lx - tw * 0.5 - 5, ll.ly - 8, tw + 10, 16, 5);
      g.fillStyle = pal.pillBg;
      g.fill();
      g.strokeStyle = pal.pillBorder;
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = ll.isPower ? pal.wirePower : pal.ink;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(ll.label, ll.lx, ll.ly + 0.5);
    }

    // Legend strip positioned clear of desktop bottom-bar overlay
    if (h >= 220) {
      const ly = w > 640 ? h - 54 : h - 22;
      const items = [
        { col: pal.ok, text: `${cCount} confirmed` },
        { col: pal.warn, text: `${aCount} assumed` },
        { col: pal.err, text: `${oCount} open` },
      ];
      let lx = 14;
      g.font = '600 11px "DM Sans", system-ui, sans-serif';
      g.textBaseline = 'middle';
      for (const it of items) {
        const tw = g.measureText(it.text).width;
        roundRectPath(g, lx, ly - 10, tw + 22, 20, 10);
        g.fillStyle = pal.pillBg;
        g.fill();
        g.strokeStyle = pal.pillBorder;
        g.lineWidth = 1;
        g.stroke();
        g.beginPath();
        g.arc(lx + 10, ly, 4, 0, Math.PI * 2);
        g.fillStyle = it.col;
        g.fill();
        g.fillStyle = pal.ink;
        g.textAlign = 'left';
        g.fillText(it.text, lx + 18, ly + 0.5);
        lx += tw + 28;
      }
    }
  }

  function renderSchematic(g, w, h, proj, useCam, useView, pal) {
    const pt = (gx, gy) => toScreen(gx, gy, useCam, w, h);
    const s = useCam.scale;
    const symbols = proj?.schematic?.symbols || [];
    const nets = proj?.schematic?.nets || [];
    const noConnects = new Set(proj?.schematic?.no_connects || []);
    const symByRef = new Map(symbols.map((sy) => [sy.ref, sy]));
    const erc = proj?.erc;
    const errNets = new Set((erc?.issues || []).filter((i) => i.severity === 'error' && i.net).map((i) => i.net));

    // Build pin->net lookup for local power flags
    const netByPin = new Map();
    for (const net of nets) {
      for (const p of net.pins || []) netByPin.set(p, net.name);
    }

    // 1. Signal nets (orthogonal wires); power rails rendered as clean local rail flags on pins
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (const net of nets) {
      const isPower = POWER_NET_RE.test(net.name);
      const isErr = errNets.has(net.name);
      const isHl = useView.highlight_net && useView.highlight_net === net.name;
      if (isPower && !isErr && !isHl) continue; // local power flags keep schematic crisp!

      const pts = [];
      for (const pinRef of net.pins || []) {
        const [ref, pnum] = pinRef.split('.');
        const sym = symByRef.get(ref);
        const def = sym ? getSymbol(sym.symbol_id) : null;
        const pin = def?.pins?.find((p) => String(p.number) === String(pnum));
        if (sym && pin) pts.push(pt(...pinSchematicPosition(sym, pin)));
      }
      if (pts.length < 2) continue;

      g.strokeStyle = isErr ? pal.wireErr : isHl ? pal.wireHl : isPower ? pal.wirePower : pal.wire;
      g.lineWidth = isErr || isHl ? Math.max(2.6, s * 0.28) : Math.max(1.6, s * 0.18);

      for (let i = 0; i + 1 < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[i + 1];
        const mx = (x1 + x2) * 0.5;
        g.beginPath();
        g.moveTo(x1, y1);
        g.lineTo(mx, y1);
        g.lineTo(mx, y2);
        g.lineTo(x2, y2);
        g.stroke();
      }
      // Junction dots
      g.fillStyle = g.strokeStyle;
      for (const [px, py] of pts) {
        g.beginPath();
        g.arc(px, py, Math.max(2.3, s * 0.25), 0, Math.PI * 2);
        g.fill();
      }
      // Net name label (skip if an ERC ring already sits directly over the midpoint so rings remain crisp)
      const ercScreenPts =
        useView.issues !== false && erc?.issues?.length
          ? erc.issues.filter((i) => Array.isArray(i.location)).map((i) => pt(i.location[0], i.location[1]))
          : [];
      if (s >= 6.2) {
        const [x1, y1] = pts[0];
        const [x2, y2] = pts[1];
        const lx = x1 + (x2 - x1) * 0.44;
        const ly = y1 - Math.max(8, s * 0.78);
        const collidesErc = ercScreenPts.some(([ex, ey]) => Math.hypot(lx - ex, ly - ey) < 44);
        if (!collidesErc) {
          g.font = `700 ${Math.max(8.5, Math.min(10.5, s * 0.9))}px ui-monospace, monospace`;
          const tw = g.measureText(net.name).width;
          roundRectPath(g, lx - tw * 0.5 - 4, ly - 7, tw + 8, 14, 4);
          g.fillStyle = isErr ? pal.err : pal.pillBg;
          g.fill();
          if (!isErr) {
            g.strokeStyle = pal.pillBorder;
            g.lineWidth = 1;
            g.stroke();
          }
          g.fillStyle = isErr ? '#ffffff' : isHl ? pal.wireHl : pal.ink;
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(net.name, lx, ly + 0.5);
        }
      }
    }

    // 2. Symbols, pins, local power flags & no-connect markers
    for (const sym of symbols) {
      const def = getSymbol(sym.symbol_id);
      if (!def) continue;
      const [x0, y0] = pt(sym.x, sym.y);
      const sw = def.width * s;
      const sh = def.height * s;
      const isSel =
        (selection?.kind === 'symbol' && selection.ref === sym.ref) ||
        useView.highlight_component === sym.ref;

      roundRectPath(g, x0, y0, sw, sh, Math.max(4, s * 0.45));
      g.fillStyle = pal.cardFill;
      g.fill();
      g.strokeStyle = isSel ? pal.wireHl : pal.cardStroke;
      g.lineWidth = isSel ? 2.6 : 1.5;
      g.stroke();

      // Header band for ICs/modules
      if (sh >= 36) {
        roundRectPath(g, x0, y0, sw, Math.min(20, sh * 0.25), 4);
        g.fillStyle = pal.cardHead;
        g.fill();
      }

      // Reference & value above symbol (hide verbose value at very small zoom so mobile labels never overlap)
      g.textAlign = 'left';
      g.textBaseline = 'bottom';
      g.fillStyle = pal.accent;
      g.font = `800 ${Math.max(9.5, Math.min(13, s * 1.15))}px ui-monospace, monospace`;
      const refW = g.measureText(sym.ref).width;
      g.fillText(sym.ref, x0, y0 - 3);
      if (s >= 6.2) {
        g.fillStyle = pal.muted;
        g.font = `500 ${Math.max(9, Math.min(11, s * 0.95))}px "DM Sans", system-ui, sans-serif`;
        const maxValW = Math.max(24, sw - refW - 4);
        g.fillText(sym.value || def.name, x0 + refW + 5, y0 - 3, maxValW);
      }

      // LCSC code inside bottom of larger symbols
      const part = getPart(sym.part_id);
      if (part && s >= 7 && sh >= 42) {
        g.fillStyle = pal.muted;
        g.font = `600 ${Math.max(8.5, Math.min(10, s * 0.85))}px ui-monospace, monospace`;
        g.textAlign = 'center';
        g.textBaseline = 'bottom';
        g.fillText(part.lcsc, x0 + sw * 0.5, y0 + sh - 3);
      }

      // Pins
      for (const pin of def.pins) {
        const [px, py] = pt(...pinSchematicPosition(sym, pin));
        const edgeX = pin.side === 'left' ? x0 : pin.side === 'right' ? x0 + sw : px;
        const edgeY = pin.side === 'top' ? y0 : pin.side === 'bottom' ? y0 + sh : py;
        const pinCol =
          pin.type === 'power_out' || pin.type === 'power_in'
            ? pal.pinPower
            : pin.type === 'output'
              ? pal.pinOut
              : pin.type === 'input'
                ? pal.pinIn
                : pin.type === 'bidirectional'
                  ? pal.pinBidir
                  : pal.pinPassive;

        g.strokeStyle = pal.pinStub;
        g.lineWidth = Math.max(1.4, s * 0.15);
        g.beginPath();
        g.moveTo(edgeX, edgeY);
        g.lineTo(px, py);
        g.stroke();

        g.beginPath();
        g.arc(px, py, Math.max(2.2, s * 0.24), 0, Math.PI * 2);
        g.fillStyle = pinCol;
        g.fill();

        // Pin name inside box
        if (s >= 6) {
          g.fillStyle = pal.ink;
          g.font = `600 ${Math.max(8.5, Math.min(10.5, s * 0.9))}px ui-monospace, monospace`;
          g.textBaseline = 'middle';
          if (pin.side === 'left') {
            g.textAlign = 'left';
            g.fillText(`${pin.number} ${pin.name}`, edgeX + 4, edgeY);
          } else if (pin.side === 'right') {
            g.textAlign = 'right';
            g.fillText(`${pin.name} ${pin.number}`, edgeX - 4, edgeY);
          }
        }

        // Local power flag pill for VBUS / 3V3 / GND
        const pinKey = `${sym.ref}.${pin.number}`;
        const pNet = netByPin.get(pinKey);
        if (pNet && POWER_NET_RE.test(pNet) && s >= 5.5) {
          const isGnd = pNet.toUpperCase() === 'GND';
          const flagLbl = isGnd ? 'GND' : pNet;
          const dir = pin.side === 'left' ? -1 : 1;
          g.font = `700 ${Math.max(8, Math.min(10, s * 0.85))}px ui-monospace, monospace`;
          const tw = g.measureText(flagLbl).width + 6;
          const fx = dir < 0 ? px - tw - 4 : px + 4;
          const fy = py - 6.5;
          roundRectPath(g, fx, fy, tw, 13, 3);
          g.fillStyle = isGnd ? pal.pillBg : pal.badgeBg;
          g.fill();
          g.strokeStyle = isGnd ? pal.muted : pal.wirePower;
          g.lineWidth = 1;
          g.stroke();
          g.fillStyle = isGnd ? pal.muted : pal.wirePower;
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(flagLbl, fx + tw * 0.5, py);
        }

        // No-connect X marker
        if (noConnects.has(pinKey)) {
          const xr = Math.max(4, s * 0.45);
          g.strokeStyle = pal.warn;
          g.lineWidth = 1.8;
          g.beginPath();
          g.moveTo(px - xr, py - xr);
          g.lineTo(px + xr, py + xr);
          g.moveTo(px + xr, py - xr);
          g.lineTo(px - xr, py + xr);
          g.stroke();
        }
      }
    }

    // 3. ERC issue callout rings (stagger labels vertically when multiple issues sit close)
    if (useView.issues !== false && erc?.issues?.length) {
      erc.issues.forEach((iss, idx) => {
        if (!Array.isArray(iss.location)) return;
        const [ix, iy] = pt(iss.location[0], iss.location[1]);
        const isFocused = useView.focus_issue === iss.id || (selection?.kind === 'erc_issue' && selection.id === iss.id);
        const col = iss.severity === 'error' ? pal.err : pal.warn;
        const ringR = isFocused ? 18 : 12;
        g.beginPath();
        g.arc(ix, iy, ringR, 0, Math.PI * 2);
        g.strokeStyle = col;
        g.lineWidth = isFocused ? 3.0 : 2.2;
        g.stroke();
        if (isFocused) {
          g.beginPath();
          g.arc(ix, iy, 24, 0, Math.PI * 2);
          g.strokeStyle = pal.wireHl;
          g.lineWidth = 1.4;
          g.setLineDash([4, 3]);
          g.stroke();
          g.setLineDash([]);
        }
        // Issue ID pill: place alternate pills above vs below ring so adjacent ERC rings stay legible
        const placeBelow = idx % 2 === 1;
        const pillY = placeBelow ? iy + ringR + 4 : iy - ringR - 19;
        g.font = '700 10px ui-monospace, monospace';
        const tw = g.measureText(iss.id).width + 8;
        roundRectPath(g, ix - tw * 0.5, pillY, tw, 15, 4);
        g.fillStyle = col;
        g.fill();
        g.fillStyle = '#ffffff';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(iss.id, ix, pillY + 7.5);
      });
    }
  }

  function renderToContext(g, w, h, opts = {}) {
    const pal = schematicPalette();
    const useProj = opts.project ?? project;
    const useMode = opts.mode ?? mode;
    const useView = opts.view ?? view;
    const useCam = opts.cam ?? cam;

    g.save();
    g.fillStyle = pal.bg;
    g.fillRect(0, 0, w, h);

    // Subtle technical dot grid
    const gridPx = Math.max(14, Math.min(34, useCam.scale * 2));
    g.fillStyle = pal.grid;
    const ox = ((w * 0.5 - useCam.cx * useCam.scale) % gridPx + gridPx) % gridPx;
    const oy = ((h * 0.5 - useCam.cy * useCam.scale) % gridPx + gridPx) % gridPx;
    for (let x = ox; x < w; x += gridPx) {
      for (let y = oy; y < h; y += gridPx) {
        g.fillRect(x, y, 1.3, 1.3);
      }
    }

    if (!useProj) {
      g.fillStyle = pal.muted;
      g.font = '600 14px "DM Sans", system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText('Start a project (e.g. Zigbee 3.0 USB Dongle) to view Blocks & Schematic', w * 0.5, h * 0.5);
      g.restore();
      return;
    }

    if (useMode === 'blocks') {
      renderBlocks(g, w, h, useProj, useCam, pal);
    } else {
      renderSchematic(g, w, h, useProj, useCam, useView, pal);
    }
    g.restore();
  }

  function draw() {
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderToContext(ctx, cssW, cssH);
  }

  function hitTest(sx, sy) {
    if (!project) return null;
    const [gx, gy] = toGrid(sx, sy);

    if (mode === 'blocks') {
      for (const b of project.blocks || []) {
        if (gx >= b.x && gx <= b.x + b.w && gy >= b.y && gy <= b.y + b.h) {
          return {
            kind: 'block',
            id: b.id,
            label: `Block ${b.name} (${(b.refs || []).join(', ') || 'no parts'})`,
            refs: b.refs,
            location: [gx, gy],
          };
        }
      }
      return null;
    }

    // Schematic mode: ERC issues first, then symbols
    if (view.issues !== false && project.erc?.issues?.length) {
      for (const iss of project.erc.issues) {
        if (!Array.isArray(iss.location)) continue;
        const [ix, iy] = toScreen(iss.location[0], iss.location[1]);
        if (Math.hypot(sx - ix, sy - iy) <= 22) {
          return {
            kind: 'erc_issue',
            id: iss.id,
            net: iss.net || '',
            label: `${iss.id}: ${iss.title}`,
            location: iss.location,
          };
        }
      }
    }
    for (const sym of project.schematic?.symbols || []) {
      const def = getSymbol(sym.symbol_id);
      if (!def) continue;
      if (gx >= sym.x - 1 && gx <= sym.x + def.width + 1 && gy >= sym.y - 1 && gy <= sym.y + def.height + 1) {
        const part = getPart(sym.part_id);
        return {
          kind: 'symbol',
          ref: sym.ref,
          part_id: sym.part_id,
          label: `${sym.ref} · ${sym.value}${part ? ` (${part.lcsc})` : ''}`,
          location: [gx, gy],
        };
      }
    }
    return null;
  }

  function screenshot({ width = 960, height = 640, project: targetProj = null, mode: targetMode = null, viewOverride = null } = {}) {
    const off = document.createElement('canvas');
    off.width = width;
    off.height = height;
    const g = off.getContext('2d');
    const useProj = targetProj || project;
    const useMode = targetMode || mode;
    const useView = { ...view, ...(viewOverride || {}) };
    const b = boundsFor(useProj, useMode);
    const bw = Math.max(20, b.maxX - b.minX);
    const bh = Math.max(15, b.maxY - b.minY);
    const shotCam = {
      cx: (b.minX + b.maxX) * 0.5,
      cy: (b.minY + b.maxY) * 0.5,
      scale: Math.min((width * 0.86) / bw, (height * 0.86) / bh),
    };
    if (useMode === 'schematic' && useView.focus_issue && useProj?.erc?.issues?.length) {
      const foc = useProj.erc.issues.find((i) => i.id === useView.focus_issue);
      if (foc && Array.isArray(foc.location)) {
        shotCam.cx = foc.location[0];
        shotCam.cy = foc.location[1];
        shotCam.scale *= 1.35;
      }
    }
    renderToContext(g, width, height, { project: useProj, mode: useMode, view: useView, cam: shotCam });
    return off.toDataURL('image/png');
  }

  // Pointer & wheel interaction (mirrors board2d.js)
  const pointers = new Map();
  let dragStart = null;
  let canTap = false;
  let pinchDist = 0;

  // Rebase on the remaining contacts and the current camera, including after a pinch.
  function reanchor() {
    const [a, b] = pointers.values();
    dragStart = a && !b ? { ...a, cx: cam.cx, cy: cam.cy } : null;
    pinchDist = b ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
  }

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    canTap = pointers.size === 1;
    reanchor();
  });

  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    onHover(toGrid(sx, sy));

    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (dragStart) {
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      if (Math.hypot(dx, dy) > 4) canTap = false;
      cam.cx = dragStart.cx - dx / cam.scale;
      cam.cy = dragStart.cy - dy / cam.scale;
      draw();
    } else if (pointers.size === 2 && pinchDist) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (dist > 10) {
        const mx = (a.x + b.x) * 0.5 - rect.left;
        const my = (a.y + b.y) * 0.5 - rect.top;
        zoomBy(dist / pinchDist, mx, my);
        pinchDist = dist;
      }
    }
  });

  const endPointer = (e) => {
    // Implicit capture release also fires lostpointercapture after up/cancel.
    if (!pointers.delete(e.pointerId)) return;
    reanchor();
    if (pointers.size === 0 && canTap && e.type === 'pointerup') {
      const rect = canvas.getBoundingClientRect();
      const hit = hitTest(e.clientX - rect.left, e.clientY - rect.top);
      selection = hit;
      onSelect(hit);
      draw();
    }
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('lostpointercapture', endPointer);

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      zoomBy(e.deltaY < 0 ? 1.16 : 0.86, e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false }
  );

  const ro = new ResizeObserver(() => resize());
  ro.observe(canvas);
  resize();

  return {
    setData,
    draw,
    fit,
    zoomBy,
    focusPoint,
    resize,
    screenshot,
  };
}
