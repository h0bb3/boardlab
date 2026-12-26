// SPDX-License-Identifier: GPL-3.0-only
// Interactive high-DPI 2D PCB Canvas renderer with pan/zoom, touch pinch, hit-testing ("this"),
// layer toggles, ratsnest, DRC callout rings, and PNG screenshot export for MCP preview_board.

import { displayPcbText } from '../doc/explain.js';
import { boardCaptionParts, drcSelection, issueRings } from './issues.js';
import { canvasPalette } from '../theme.js';
import { bindCanvasPointers } from './canvas-pointers.js';
import { drawRuler } from './ruler.js';
import { copperIn, copperSelection, trackRun } from '../doc/copper.js';

function padVisible(pad, view, layerCount) {
  if (view.pads === false) return false;
  if (!pad.is_smd || pad.layers?.length !== 1) return true;
  const layer = pad.layers[0];
  if (layer === 0) return view.front !== false;
  return layer !== layerCount - 1 || view.back !== false;
}

// Reject only when every point is beyond the same edge. An entire trace
// can cross the viewport without a single vertex inside it.
function outside(pts, left, right, bottom, top) {
  let west = true, east = true, south = true, north = true;
  for (let i = 0; i < pts.length; i++) {
    const x = pts[i][0], y = pts[i][1];
    west &&= x < left;
    east &&= x > right;
    south &&= y < bottom;
    north &&= y > top;
    if (!west && !east && !south && !north) return false;
  }
  return true;
}

function tracesByLayer(inspect) {
  return [...(inspect?.traces || [])].sort((a, b) => b.layer - a.layer);
}

export function createBoard2D(canvas, {
  onSelect = () => {}, onHover = () => {}, onMark = () => {}, onMeasureChange = () => {},
  rulerBounds,
} = {}) {
  const ctx = canvas.getContext('2d');
  let inspect = null;
  let drc = null;
  let markers = issueRings(null);
  let view = {
    front: true,
    back: true,
    pads: true,
    zones: true,
    ratsnest: true,
    issues: true,
    keepouts: true,
    highlight_net: '',
    highlight_component: '',
    focus_issue: '',
  };
  let selection = null;
  let tool = '';
  let markBox = null;
  // Only taps fix points in board mm. The floating end follows the cursor in CSS pixels.
  let start = null, end = null, cursor = null;
  let rulerBase = null;

  // Camera state in board Y-up mm coordinates
  const cam = { cx: 0, cy: 0, scale: 8, minScale: 0.5, maxScale: 160 };
  let cssW = 800;
  let cssH = 500;
  let measured = false;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  const netNameById = new Map();
  const netIdByName = new Map();
  let orderedTraces = [];

  function resize() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    const nextW = Math.round(rect.width);
    const nextH = Math.round(rect.height);
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    if (measured && nextW === cssW && nextH === cssH && nextDpr === dpr) return;
    const sizeChanged = !measured || Math.abs(nextW - cssW) > 24 || Math.abs(nextH - cssH) > 24;
    measured = true;
    cssW = nextW;
    cssH = nextH;
    dpr = nextDpr;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    if (sizeChanged && inspect && !view.focus_issue) fit();
    else draw();
  }

  function toScreen(xMm, yMm) {
    return [cssW * 0.5 + (xMm - cam.cx) * cam.scale, cssH * 0.5 - (yMm - cam.cy) * cam.scale];
  }

  function toBoard(sx, sy) {
    return [cam.cx + (sx - cssW * 0.5) / cam.scale, cam.cy - (sy - cssH * 0.5) / cam.scale];
  }

  function fit() {
    if (!inspect?.bounds_mm) return;
    const b = inspect.bounds_mm;
    const bw = Math.max(1, b.width || 20);
    const bh = Math.max(1, b.height || 20);
    cam.cx = (b.min_x + b.max_x) * 0.5;
    cam.cy = (b.min_y + b.max_y) * 0.5;
    const margin = 0.84;
    cam.scale = Math.max(cam.minScale, Math.min(cam.maxScale, Math.min((cssW * margin) / bw, (cssH * margin) / bh)));
    draw();
  }

  function focusPoint(xMm, yMm, zoomFactor = 2.4) {
    if (!inspect?.bounds_mm) return;
    const b = inspect.bounds_mm;
    const fitScale = Math.min((cssW * 0.84) / Math.max(1, b.width), (cssH * 0.84) / Math.max(1, b.height));
    cam.cx = xMm;
    cam.cy = yMm;
    cam.scale = Math.max(cam.minScale, Math.min(cam.maxScale, fitScale * zoomFactor));
    draw();
  }

  function zoomBy(factor, anchorX = cssW * 0.5, anchorY = cssH * 0.5) {
    const [bx, by] = toBoard(anchorX, anchorY);
    cam.scale = Math.max(cam.minScale, Math.min(cam.maxScale, cam.scale * factor));
    const [nx, ny] = toScreen(bx, by);
    cam.cx += (nx - anchorX) / cam.scale;
    cam.cy -= (ny - anchorY) / cam.scale;
    draw();
  }

  function setData(nextInspect, nextDrc, nextView, nextSelection, { refit = false } = {}) {
    const prevName = inspect?.design_name;
    // View changes share one immutable inspection. Keep only its indexes.
    if (nextInspect !== inspect) {
      resetMeasure();
      orderedTraces = tracesByLayer(nextInspect);
      netNameById.clear();
      netIdByName.clear();
      for (const net of nextInspect?.nets || []) {
        netNameById.set(net.id, net.name);
        netIdByName.set(net.name, net.id);
      }
    }
    inspect = nextInspect;
    drc = nextDrc;
    if (nextView) view = { ...view, ...nextView };
    selection = nextSelection ?? null;
    markers = issueRings(drc, view, selection);
    if (refit || (inspect && inspect.design_name !== prevName)) {
      fit();
    } else {
      draw();
    }
  }

  function renderToContext(g, w, h, opts = {}) {
    const pal = canvasPalette();
    const useView = opts.view || view;
    const useInspect = opts.inspect || inspect;
    const { rings, focus } = opts.markers || markers;
    const useCam = opts.cam || cam;

    const proj = (xMm, yMm) => [
      w * 0.5 + (xMm - useCam.cx) * useCam.scale,
      h * 0.5 - (yMm - useCam.cy) * useCam.scale,
    ];

    g.save();
    g.fillStyle = pal.bg;
    // Cover the last pixel even when a fractional device scale rounds the bitmap up.
    g.fillRect(0, 0, w + 1 / dpr, h + 1 / dpr);

    // Subtle technical dot grid
    const gridPx = Math.max(14, Math.min(36, useCam.scale * 2.54));
    g.fillStyle = pal.grid;
    const ox = ((w * 0.5 - useCam.cx * useCam.scale) % gridPx + gridPx) % gridPx;
    const oy = ((h * 0.5 + useCam.cy * useCam.scale) % gridPx + gridPx) % gridPx;
    for (let x = ox; x < w; x += gridPx) {
      for (let y = oy; y < h; y += gridPx) {
        g.fillRect(x, y, 1.3, 1.3);
      }
    }

    if (!useInspect) {
      g.fillStyle = pal.dim;
      g.font = '600 14px "DM Sans", system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText('Load a KiCad .kicad_pcb, Specctra .dsn, or demo board', w * 0.5, h * 0.5);
      g.restore();
      return;
    }

    // 1. Board outline substrate
    const outline = useInspect.outline_mm || [];
    if (outline.length >= 3) {
      g.beginPath();
      outline.forEach(([x, y], i) => {
        const [sx, sy] = proj(x, y);
        if (i === 0) g.moveTo(sx, sy);
        else g.lineTo(sx, sy);
      });
      g.closePath();
      g.fillStyle = pal.boardFill;
      g.fill();
    }

    // 2. Copper pour zones
    const layerCount = Math.max(1, (useInspect.layers || []).length);
    if (useView.zones !== false && useInspect.zones?.length) {
      for (const z of useInspect.zones) {
        if (!z.pts?.length) continue;
        const isTop = z.layer === 0;
        const isBot = z.layer === layerCount - 1 && layerCount > 1;
        if (isTop && useView.front === false) continue;
        if (isBot && useView.back === false) continue;
        g.beginPath();
        z.pts.forEach(([x, y], i) => {
          const [sx, sy] = proj(x, y);
          if (i === 0) g.moveTo(sx, sy);
          else g.lineTo(sx, sy);
        });
        g.closePath();
        g.fillStyle = z.layer === 0 ? pal.zoneTop : pal.zoneBot;
        g.fill();
        g.strokeStyle = z.layer === 0 ? 'rgba(235,180,87,0.45)' : 'rgba(107,174,233,0.45)';
        g.lineWidth = 1;
        g.setLineDash([5, 4]);
        g.stroke();
        g.setLineDash([]);
      }
    }

    // 3. Keepout zones
    if (useView.keepouts !== false && useInspect.keepouts?.length) {
      const labeledKeepouts = new Set();
      for (const k of useInspect.keepouts) {
        if (!k.pts?.length) continue;
        let minSx = Infinity;
        let maxSx = -Infinity;
        let minSy = Infinity;
        let maxSy = -Infinity;
        g.beginPath();
        k.pts.forEach(([x, y], i) => {
          const [sx, sy] = proj(x, y);
          if (sx < minSx) minSx = sx;
          if (sx > maxSx) maxSx = sx;
          if (sy < minSy) minSy = sy;
          if (sy > maxSy) maxSy = sy;
          if (i === 0) g.moveTo(sx, sy);
          else g.lineTo(sx, sy);
        });
        g.closePath();
        g.fillStyle = pal.keepout;
        g.fill();
        g.strokeStyle = pal.keepoutStroke;
        g.lineWidth = 1;
        g.stroke();
        const kw = maxSx - minSx;
        const kh = maxSy - minSy;
        const boxKey = `${Math.round(minSx / 10)},${Math.round(minSy / 10)}`;
        if (kw >= 54 && kh >= 30 && !labeledKeepouts.has(boxKey)) {
          labeledKeepouts.add(boxKey);
          g.fillStyle = 'rgba(255, 184, 174, 0.92)';
          g.font = '700 10.5px "DM Sans", system-ui, sans-serif';
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(useInspect.keepoutLabel || 'Keepout', (minSx + maxSx) * 0.5, (minSy + maxSy) * 0.5);
        }
      }
    }

    // preview_board can request a different revision from the on-screen PCB.
    const active = useInspect === inspect;
    const hlNetId = !useView.highlight_net ? -1 : active
      ? netIdByName.get(useView.highlight_net)
      : useInspect.nets?.find(n => n.name === useView.highlight_net)?.id;
    const hlComp = useView.highlight_component || '';
    const netSelected = hlNetId > 0 && selection?.kind === 'net' && selection.net === useView.highlight_net;

    // 4. Copper traces (back/inner first, top on top)
    const traces = active ? orderedTraces : tracesByLayer(useInspect);
    const halfW = w / (2 * useCam.scale);
    const halfH = h / (2 * useCam.scale);
    g.lineCap = 'round';
    g.lineJoin = 'round';
    for (const tr of traces) {
      const isTop = tr.layer === 0;
      const isBot = tr.layer === layerCount - 1 && layerCount > 1;
      if (isTop && useView.front === false) continue;
      if (isBot && useView.back === false) continue;
      if (!tr.pts || tr.pts.length < 2) continue;
      const width = Math.max(1.3, (tr.width_mm || 0.2) * useCam.scale);
      const margin = (width / 2 + 1) / useCam.scale;
      if (outside(tr.pts, useCam.cx - halfW - margin, useCam.cx + halfW + margin,
          useCam.cy - halfH - margin, useCam.cy + halfH + margin)) continue;

      const isHl = hlNetId > 0 && tr.net_id === hlNetId;
      g.globalAlpha = hlNetId > 0 && !isHl ? 0.25 : 0.94;
      g.strokeStyle = isHl
        ? pal.highlight
        : isTop
          ? pal.topCopper
          : isBot
            ? pal.botCopper
            : pal.innerCopper;
      g.lineWidth = width;
      g.beginPath();
      for (let i = 0; i < tr.pts.length; i++) {
        const sx = w * 0.5 + (tr.pts[i][0] - useCam.cx) * useCam.scale;
        const sy = h * 0.5 - (tr.pts[i][1] - useCam.cy) * useCam.scale;
        if (i === 0) g.moveTo(sx, sy);
        else g.lineTo(sx, sy);
      }
      g.stroke();
    }
    g.globalAlpha = 1;

    // 5. Pads & drills
    if (useView.pads !== false && useInspect.pads?.length) {
      for (const p of useInspect.pads) {
        if (!padVisible(p, useView, layerCount)) continue;
        const [px, py] = proj(p.x_mm, p.y_mm);
        const isHl =
          (hlNetId > 0 && p.net_id === hlNetId) ||
          (hlComp && p.comp_ref === hlComp) ||
          (selection?.kind === 'pad' && selection.id === p.id);
        g.globalAlpha = hlNetId > 0 && !isHl ? 0.42 : 1;
        g.fillStyle = isHl
          ? pal.highlight
          : p.is_smd
            ? p.layers?.[0] === 0
              ? pal.padTop
              : pal.padBot
            : pal.padTht;
        const sh = p.shape || { kind: 'circle', r: 0.4 };
        if (sh.kind === 'circle') {
          const [cx, cy] = proj(p.x_mm + (sh.cx || 0), p.y_mm + (sh.cy || 0));
          g.beginPath();
          g.arc(cx, cy, Math.max(1.4, (sh.r || 0.4) * useCam.scale), 0, Math.PI * 2);
          g.fill();
        } else if (sh.kind === 'rect') {
          const [x0, y0] = proj(p.x_mm + sh.lx, p.y_mm + sh.uy);
          const [x1, y1] = proj(p.x_mm + sh.rx, p.y_mm + sh.ly);
          g.fillRect(x0, y0, Math.max(2, x1 - x0), Math.max(2, y1 - y0));
        } else if (sh.kind === 'oval') {
          const [x0, y0] = proj(p.x_mm + sh.lx, p.y_mm + sh.uy);
          const [x1, y1] = proj(p.x_mm + sh.rx, p.y_mm + sh.ly);
          const rw = Math.max(2, x1 - x0);
          const rh = Math.max(2, y1 - y0);
          const rad = Math.min(rw, rh) * 0.5;
          g.beginPath();
          g.roundRect(x0, y0, rw, rh, rad);
          g.fill();
        } else if (sh.kind === 'poly' && sh.pts?.length >= 3) {
          g.beginPath();
          sh.pts.forEach(([dx, dy], i) => {
            const [sx, sy] = proj(p.x_mm + dx, p.y_mm + dy);
            if (i === 0) g.moveTo(sx, sy);
            else g.lineTo(sx, sy);
          });
          g.closePath();
          g.fill();
        } else if (sh.kind === 'path' && sh.pts?.length >= 2) {
          g.strokeStyle = g.fillStyle;
          g.lineWidth = Math.max(2, (sh.w || 0.4) * useCam.scale);
          g.beginPath();
          sh.pts.forEach(([dx, dy], i) => {
            const [sx, sy] = proj(p.x_mm + dx, p.y_mm + dy);
            if (i === 0) g.moveTo(sx, sy);
            else g.lineTo(sx, sy);
          });
          g.stroke();
        } else {
          g.beginPath();
          g.arc(px, py, Math.max(1.4, 0.4 * useCam.scale), 0, Math.PI * 2);
          g.fill();
        }
        if (p.drill_mm > 0) {
          g.fillStyle = pal.drill;
          g.beginPath();
          g.arc(px, py, Math.max(0.9, p.drill_mm * 0.5 * useCam.scale), 0, Math.PI * 2);
          g.fill();
        }
      }
      g.globalAlpha = 1;
    }

    // 6. Vias
    for (const v of useInspect.vias || []) {
      const [vx, vy] = proj(v.x_mm, v.y_mm);
      const isHl =
        (hlNetId > 0 && v.net_id === hlNetId) ||
        (selection?.kind === 'via' && selection.id === v.id);
      g.fillStyle = isHl ? pal.highlight : pal.viaRing;
      g.beginPath();
      g.arc(vx, vy, Math.max(2.2, (v.radius_mm || 0.35) * useCam.scale), 0, Math.PI * 2);
      g.fill();
      g.fillStyle = pal.drill;
      g.beginPath();
      g.arc(vx, vy, Math.max(1.1, (v.drill_mm || 0.3) * 0.5 * useCam.scale), 0, Math.PI * 2);
      g.fill();
    }

    // Marked copper is exactly what "reroute this" lifts, so it stands out from its net.
    if (active && selection?.tracks) {
      const shown = selection.tracks.filter(t => layerShown(layerIndex(t.layer), useView));
      for (const [color, grow, minimum] of [[pal.drill, 5, 8], [pal.mark, 1, 4]]) {
        g.strokeStyle = color;
        for (const t of shown) {
          g.lineWidth = Math.max(minimum, t.width_mm * useCam.scale + grow);
          g.beginPath();
          g.moveTo(...proj(...t.from));
          g.lineTo(...proj(...t.to));
          g.stroke();
        }
      }
      for (const v of selection.vias) {
        const [vx, vy] = proj(...v.at);
        g.beginPath();
        g.arc(vx, vy, Math.max(7, 0.5 * useCam.scale), 0, Math.PI * 2);
        g.strokeStyle = pal.mark;
        g.lineWidth = 4;
        g.stroke();
      }
    }

    // 7. Ratsnest airwires
    if (useView.ratsnest !== false && useInspect.ratsnest?.length) {
      g.save();
      g.setLineDash([4, 4]);
      for (const wire of useInspect.ratsnest) {
        const [x1, y1] = proj(wire.from[0], wire.from[1]);
        const [x2, y2] = proj(wire.to[0], wire.to[1]);
        const isHl = hlNetId > 0 && wire.net_id === hlNetId;
        g.globalAlpha = netSelected && !isHl ? 0.3 : 1;
        g.strokeStyle = isHl ? pal.highlight : pal.ratsnest;
        g.lineWidth = isHl ? 2 : 1.1;
        g.beginPath();
        g.moveTo(x1, y1);
        g.lineTo(x2, y2);
        g.stroke();
      }
      g.restore();
    }

    // 8. Board outline edge + dimensions
    if (outline.length >= 3) {
      g.beginPath();
      outline.forEach(([x, y], i) => {
        const [sx, sy] = proj(x, y);
        if (i === 0) g.moveTo(sx, sy);
        else g.lineTo(sx, sy);
      });
      g.closePath();
      g.strokeStyle = pal.boardEdge;
      g.lineWidth = 2;
      g.stroke();
    }

    // 9. Component reference labels (when zoomed enough to remain legible)
    if (useCam.scale >= 3.2 && useInspect.components?.length) {
      g.fillStyle = pal.label;
      g.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (const comp of useInspect.components) {
        if (!comp.ref_des) continue;
        const [cx, cy] = proj(comp.x_mm, comp.y_mm);
        if (cx < -30 || cx > w + 30 || cy < -20 || cy > h + 20) continue;
        // Keep the target legible over airwires and when its pads are hidden.
        if (hlComp === comp.ref_des) {
          const width = g.measureText(comp.ref_des).width + 6;
          g.beginPath();
          g.roundRect(cx - width / 2, cy - 8, width, 16, 3);
          g.fillStyle = pal.highlight;
          g.fill();
          g.strokeStyle = pal.boardFill;
          g.lineWidth = 1.5;
          g.stroke();
          g.fillStyle = pal.boardFill;
          g.fillText(comp.ref_des, cx, cy);
          g.fillStyle = pal.label;
        } else {
          g.fillText(comp.ref_des, cx, cy);
        }
      }
    }

    // 10. DRC issue callout rings
    if (useView.issues !== false && rings.length) {
      g.save();
      for (const iss of rings) {
        const [ix, iy] = proj(iss.location_mm[0], iss.location_mm[1]);
        const isFocused = iss === focus;
        g.globalAlpha = netSelected && !isFocused && !iss.nets?.includes(selection.net) ? 0.25 : 1;
        const col = iss.severity === 'error' ? pal.issueError : pal.issueWarn;
        g.beginPath();
        g.arc(ix, iy, isFocused ? 16 : 9, 0, Math.PI * 2);
        g.fillStyle = iss.severity === 'error' ? 'rgba(242, 96, 88, 0.22)' : 'rgba(245, 184, 68, 0.22)';
        g.fill();
        g.strokeStyle = col;
        g.lineWidth = isFocused ? 3 : 1.8;
        g.stroke();
        if (isFocused) {
          g.beginPath();
          g.arc(ix, iy, 23, 0, Math.PI * 2);
          g.strokeStyle = pal.highlight;
          g.lineWidth = 1.4;
          g.stroke();
        }
      }
      g.restore();
    }

    // The live caption is in the viewer toolbar. PNGs have no DOM overlays.
    if (opts.caption) {
      g.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.textAlign = 'right';
      g.textBaseline = 'top';
      g.fillStyle = pal.dim;
      g.fillText(opts.caption, w - 12, 8);
    }

    g.restore();
  }

  function draw() {
    rulerBase = null;
    if (!ctx || canvas.hidden) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderToContext(ctx, cssW, cssH);
    if (tool === 'measure' && inspect) paintMeasure();
    if (markBox) {
      const [[x0, y0], [x1, y1]] = markBox;
      ctx.strokeStyle = canvasPalette().mark;
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
      ctx.setLineDash([]);
    }
  }

  // During hover only the ruler changes. Any camera, layer or board redraw invalidates the copy.
  function paintMeasure() {
    const tip = end || (cursor && measurePoint(...cursor));
    if (rulerBase) {
      ctx.resetTransform();
      ctx.drawImage(rulerBase, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    if (!start && !tip?.snapped) return;
    if (cursor && !rulerBase) {
      rulerBase = new OffscreenCanvas(canvas.width, canvas.height);
      rulerBase.getContext('2d').drawImage(canvas, 0, 0);
    }
    drawRuler(ctx, canvasPalette(), cssW, rulerBounds?.() || [0, cssH], toScreen, start, tip, !!end);
  }

  function resetMeasure() {
    if (!start && !cursor) return;
    start = end = cursor = null;
    onMeasureChange();
  }

  // Unlike selection, the ruler compares all visible centres together, ignoring DRC rings.
  function measurePoint(sx, sy) {
    const [x, y] = toBoard(sx, sy);
    const layers = inspect.layers?.length || 1;
    let best = null, radius = 12 / cam.scale;
    function consider(p) {
      const d = Math.hypot(p.x_mm - x, p.y_mm - y);
      if (d <= radius) {
        best = p;
        radius = d;
      }
    }
    for (const p of inspect.pads || []) if (padVisible(p, view, layers)) consider(p);
    for (const v of inspect.vias || []) consider(v);
    return best ? { x: best.x_mm, y: best.y_mm, snapped: true } : { x, y };
  }

  function layerIndex(name) {
    return inspect.layers.findIndex(l => l.name === name);
  }

  function layerShown(index, useView = view) {
    const last = Math.max(1, (inspect.layers || []).length) - 1;
    if (index === 0) return useView.front !== false;
    return index !== last || useView.back !== false;
  }

  function hitTest(sx, sy, { copperOnly = false } = {}) {
    if (!inspect) return null;
    const [bx, by] = toBoard(sx, sy);
    const tolMm = Math.max(0.7, 14 / cam.scale);

    // Priority 1: DRC issues
    if (!copperOnly && view.issues !== false && markers.rings.length) {
      let best = null;
      for (const iss of markers.rings) {
        const d = Math.hypot(iss.location_mm[0] - bx, iss.location_mm[1] - by);
        if (d <= tolMm * 1.4 && (!best || d < best.d || (d === best.d && iss === markers.focus))) best = { d, iss };
      }
      if (best) return drcSelection(best.iss);
    }

    // Priority 2: Vias
    for (const v of inspect.vias || []) {
      const d = Math.hypot(v.x_mm - bx, v.y_mm - by);
      if (d <= Math.max(tolMm, (v.radius_mm || 0.35) * 1.4)) {
        const net = netNameById.get(v.net_id) || '';
        return {
          kind: 'via',
          id: v.id,
          label: `Via #${v.id} (${displayPcbText(net) || 'no net'})`,
          net,
          point_mm: [v.x_mm, v.y_mm],
          tracks: [],
          vias: [{ net, at: [v.x_mm, v.y_mm] }],
        };
      }
    }

    // Priority 3: Pads
    const layerCount = Math.max(1, (inspect.layers || []).length);
    let bestPad = null;
    for (const p of copperOnly ? [] : inspect.pads || []) {
      if (!padVisible(p, view, layerCount)) continue;
      const d = Math.hypot(p.x_mm - bx, p.y_mm - by);
      if (d <= tolMm * 1.1 && (!bestPad || d < bestPad.d)) bestPad = { d, p };
    }
    if (bestPad) {
      const p = bestPad.p;
      const net = netNameById.get(p.net_id) || '';
      return {
        kind: 'pad',
        id: p.id,
        component: p.comp_ref,
        pin: p.pin_name,
        net,
        label: `${p.comp_ref || 'Pad'} pin ${p.pin_name || p.id}${net ? ` · ${displayPcbText(net)}` : ''}`,
        point_mm: [p.x_mm, p.y_mm],
      };
    }

    // Priority 4: The nearest trace on a visible layer
    let bestTrace = null;
    for (const tr of inspect.traces || []) {
      if (!tr.pts || tr.pts.length < 2 || !layerShown(tr.layer)) continue;
      for (let i = 0; i + 1 < tr.pts.length; i++) {
        const [x1, y1] = tr.pts[i];
        const [x2, y2] = tr.pts[i + 1];
        const dx = x2 - x1;
        const dy = y2 - y1;
        const l2 = dx * dx + dy * dy;
        const t = l2 > 1e-8 ? Math.max(0, Math.min(1, ((bx - x1) * dx + (by - y1) * dy) / l2)) : 0;
        const d = Math.hypot(bx - (x1 + t * dx), by - (y1 + t * dy));
        if (d <= Math.max(tolMm * 0.7, (tr.width_mm || 0.25) * 1.5) && (!bestTrace || d < bestTrace.d)) {
          bestTrace = { d, tr, i };
        }
      }
    }
    if (bestTrace) {
      const { tr, i } = bestTrace;
      const net = netNameById.get(tr.net_id) || '';
      const lname = inspect.layers?.[tr.layer]?.name || `L${tr.layer}`;
      return {
        kind: 'trace',
        id: tr.id,
        net,
        layer: lname,
        label: `Trace #${tr.id} (${lname}${net ? ` · ${displayPcbText(net)}` : ''})`,
        point_mm: [Number(bx.toFixed(2)), Number(by.toFixed(2))],
        tracks: trackRun(inspect, tr, i),
        vias: [],
      };
    }

    return null;
  }

  bindCanvasPointers(canvas, {
    zoomBy,
    hover(sx, sy, e) {
      if (!inspect) return;
      const [bx, by] = toBoard(sx, sy);
      onHover([Number(bx.toFixed(2)), Number(by.toFixed(2))]);
      if (tool === 'measure' && !end) {
        if (e.buttons) return leaveMeasure();
        cursor = [sx, sy];
        paintMeasure();
      }
    },
    panBy(dx, dy) {
      cam.cx -= dx / cam.scale;
      cam.cy += dy / cam.scale;
      draw();
    },
    tap(sx, sy, e) {
      if (tool === 'measure') {
        if (!inspect) return;
        const point = measurePoint(sx, sy);
        if (start && !end) end = point;
        else {
          start = point;
          end = null;
        }
        cursor = null;
        onMeasureChange();
        draw();
        return;
      }
      if (tool !== 'mark' && !e.shiftKey) return onSelect(hitTest(sx, sy));
      const hit = hitTest(sx, sy, { copperOnly: true });
      if (hit) onMark(hit, { toggle: true });
    },
    wantsBox: e => !!inspect && tool !== 'measure' && (tool === 'mark' || e.shiftKey),
    box(from, to, done) {
      markBox = done || !to ? null : [from, to];
      if (done && to && tool !== 'measure') {
        const [a, b] = [toBoard(...from), toBoard(...to)];
        const area = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
        const layers = inspect.layers.filter((_, i) => layerShown(i)).map(l => l.name);
        const found = copperIn(inspect, area, { layers });
        if (copperSelection(found)) onMark(found);
      }
      draw();
    },
  });

  function leaveMeasure() {
    if (!cursor) return;
    cursor = null;
    paintMeasure();
    rulerBase = null;
  }
  canvas.addEventListener('pointerleave', leaveMeasure);

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      zoomBy(factor, e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false }
  );

  const ro = new ResizeObserver(() => resize());
  ro.observe(canvas);
  resize();

  /**
   * Captures a PNG data URL (used by MCP preview_board, matching CoreCAD's screenshot).
   */
  function screenshot({ width = 960, height = 640, targetInspect = null, targetDrc = null, viewOverride = null } = {}) {
    const off = document.createElement('canvas');
    off.width = width;
    off.height = height;
    const octx = off.getContext('2d');
    const useInspect = targetInspect || inspect;
    const useDrc = targetDrc ?? drc;
    const useView = viewOverride ? { ...view, ...viewOverride } : view;
    const preview = issueRings(useDrc, useView);
    let useCam = { ...cam };
    if (useInspect?.bounds_mm) {
      const b = useInspect.bounds_mm;
      useCam.cx = (b.min_x + b.max_x) * 0.5;
      useCam.cy = (b.min_y + b.max_y) * 0.5;
      useCam.scale = Math.min((width * 0.84) / Math.max(1, b.width), (height * 0.84) / Math.max(1, b.height));
      if (preview.focus?.location_mm) {
        [useCam.cx, useCam.cy] = preview.focus.location_mm;
        useCam.scale *= 2.3;
      }
    }
    renderToContext(octx, width, height, {
      inspect: useInspect,
      markers: preview,
      caption: boardCaptionParts(useInspect, useDrc, useView).join(' · '),
      view: useView,
      cam: useCam,
    });
    return off.toDataURL('image/png');
  }

  return {
    setData,
    get tool() { return tool; },
    get hasMeasurement() { return !!start; },
    setTool(next) {
      tool = next;
      markBox = null;
      resetMeasure();
      draw();
    },
    clearMeasure() {
      resetMeasure();
      draw();
    },
    draw,
    fit,
    focusPoint,
    zoomBy,
    resize,
    screenshot,
  };
}
