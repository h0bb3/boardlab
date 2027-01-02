// SPDX-License-Identifier: GPL-3.0-only
// Interactive high-DPI 2D PCB Canvas renderer with pan/zoom, touch pinch, hit-testing ("this"),
// layer toggles, ratsnest, DRC callout rings, and PNG screenshot export for MCP preview_board.

import { displayPcbText } from '../doc/explain.js';
import { boardCaptionParts, drcSelection, issueRings } from './issues.js';
import { canvasPalette, lengthColours, solderMasks } from '../theme.js';
import { bindCanvasPointers } from './canvas-pointers.js';
import { drawLaminate, drawMaskTexture, drawSilkscreen, padFinish, silkFootprints } from './fab.js';
import { drawRuler } from './ruler.js';
import { copperIn, copperSelection, trackRun } from '../doc/copper.js';
import { gap, padShape, trackPath } from '../doc/geometry.js';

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

// Keep each layer's zones, traces and surface pads together. Through holes
// are visible from either side, even with both outer layers switched off.
function copperByLayer(inspect) {
  const group = () => ({ zones: [], traces: [], pads: [] });
  const layers = Array.from({ length: inspect?.layers?.length || 1 }, group);
  const shared = group();
  for (const z of inspect?.zones || []) layers[z.layer].zones.push(z);
  for (const tr of inspect?.traces || []) layers[tr.layer].traces.push(tr);
  for (const p of inspect?.pads || []) {
    const target = p.is_smd && p.layers?.length === 1 ? layers[p.layers[0]] : shared;
    target.pads.push(p);
  }
  return { layers, shared };
}

function traceWidthPx(trace, scale) {
  return Math.max(1.3, (trace.width_mm || 0.2) * scale);
}

export function createBoard2D(canvas, {
  onSelect = () => {}, onHover = () => {}, onMark = () => {}, onMeasureChange = () => {},
  visibleBounds,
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
  let assemble = { active: false, highlightRefs: new Set(), placedRefs: new Set(), placements: null };
  // Drill holes and slots, or the one place a DFM rule points at (mark), which is not a hole.
  const EMPTY_HOLES = Object.freeze([]);
  let drills = { groupId: '', holes: EMPTY_HOLES };
  let netGroup = null; // The nets of a length match group, each with its role.
  let tool = '';
  let markBox = null;
  let pointer = null;
  // Only taps fix points in board mm. The floating end follows the cursor in CSS pixels.
  let start = null, end = null, cursor = null;
  let rulerBase = null;

  // Camera state in board Y-up mm coordinates
  const cam = { cx: 0, cy: 0, scale: 8, minScale: 0.5, maxScale: 160, flipped: false, fab: false, mask: 'green' };
  let cssW = 800;
  let cssH = 500;
  let measured = false;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  const netNameById = new Map();
  const netIdByName = new Map();
  let copper = copperByLayer(null);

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

  // Reflect positions about the camera centre. Text and lengths stay in screen space.
  function scaleX(camera) {
    return camera.flipped ? -camera.scale : camera.scale;
  }

  function toScreen(xMm, yMm, camera = cam, w = cssW, h = cssH) {
    return [w * 0.5 + (xMm - camera.cx) * scaleX(camera), h * 0.5 - (yMm - camera.cy) * camera.scale];
  }

  function toBoard(sx, sy) {
    return [cam.cx + (sx - cssW * 0.5) / scaleX(cam), cam.cy - (sy - cssH * 0.5) / cam.scale];
  }

  function fit() {
    if (!inspect?.bounds_mm) return;
    const b = inspect.bounds_mm;
    frame([b.min_x, b.min_y, b.max_x, b.max_y], [0, cssH]);
  }

  // Centre a net between the toolbar / proposal banner and the bottom caption.
  // The drawing projects board Y up, so moving down on screen increases cam.cy.
  function frame([x0, y0, x1, y1], [top, bottom]) {
    const scale = 0.84 * Math.min(cssW / Math.max(1, x1 - x0), (bottom - top) / Math.max(1, y1 - y0));
    cam.scale = Math.max(cam.minScale, Math.min(cam.maxScale, scale));
    cam.cx = (x0 + x1) / 2;
    cam.cy = (y0 + y1) / 2 + (top + bottom - cssH) / (2 * cam.scale);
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
    cam.cx += (nx - anchorX) / scaleX(cam);
    cam.cy -= (ny - anchorY) / cam.scale;
    draw();
  }

  function setData(nextInspect, nextDrc, nextView, nextSelection, { refit = false } = {}) {
    const prevName = inspect?.design_name;
    // View changes share one immutable inspection. Keep only its indexes.
    if (nextInspect !== inspect) {
      resetMeasure();
      copper = copperByLayer(nextInspect);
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
    const mask = useCam.fab && solderMasks[useCam.mask];
    const white = useCam.mask === 'white';
    const highlight = mask ? (white ? '#2544cb' : '#53faff') : pal.highlight;

    const proj = (x, y) => toScreen(x, y, useCam, w, h);

    g.save();
    if (!useCam.assembled) {
      g.fillStyle = pal.bg;
      // Cover the last pixel even when a fractional device scale rounds the bitmap up.
      g.fillRect(0, 0, w + 1 / dpr, h + 1 / dpr);

      // Subtle technical dot grid
      const gridPx = Math.max(14, Math.min(36, useCam.scale * 2.54));
      g.fillStyle = pal.grid;
      const [gx, gy] = proj(0, 0);
      const ox = (gx % gridPx + gridPx) % gridPx;
      const oy = (gy % gridPx + gridPx) % gridPx;
      for (let x = ox; x < w; x += gridPx) {
        for (let y = oy; y < h; y += gridPx) {
          g.fillRect(x, y, 1.3, 1.3);
        }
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
    const outline = opts.outline || useInspect.outline_mm || [];
    if (mask) g.save();
    if (outline.length >= 3) {
      g.beginPath();
      outline.forEach(([x, y], i) => {
        const [sx, sy] = proj(x, y);
        if (i === 0) g.moveTo(sx, sy);
        else g.lineTo(sx, sy);
      });
      g.closePath();
      if (mask) drawLaminate(g, mask, useInspect.bounds_mm, proj, useCam.scale);
      else {
        g.fillStyle = pal.boardFill;
        g.fill();
      }
    }

    function drawZones(zones) {
      for (const z of zones) {
        if (!z.pts?.length) continue;
        g.beginPath();
        z.pts.forEach(([x, y], i) => {
          const [sx, sy] = proj(x, y);
          if (i === 0) g.moveTo(sx, sy);
          else g.lineTo(sx, sy);
        });
        g.closePath();
        if (mask) {
          g.fillStyle = netColour(z.net_id) ?? mask.copper;
          g.globalAlpha = 0.42;
          g.fill();
          g.globalAlpha = 1;
          continue;
        }
        g.fillStyle = z.layer === 0 ? pal.zoneTop : pal.zoneBot;
        g.fill();
        g.strokeStyle = z.layer === 0 ? 'rgba(235,180,87,0.45)' : 'rgba(107,174,233,0.45)';
        g.lineWidth = 1;
        g.setLineDash([5, 4]);
        g.stroke();
        g.setLineDash([]);
      }
    }

    function drawKeepouts() {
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
          // Only rectangular compiler keepout zones carry keepoutLabel; 8-point NPTH hole obstacles stay generic.
          g.fillText((k.pts.length === 4 && useInspect.keepoutLabel) || 'Keepout', (minSx + maxSx) * 0.5, (minSy + maxSy) * 0.5);
        }
      }
    }

    // preview_board can request a different revision from the on-screen PCB.
    const active = useInspect === inspect;
    const picked = useCam.assembled ? null : selection;
    const hlNetId = !useView.highlight_net ? -1 : active
      ? netIdByName.get(useView.highlight_net)
      : useInspect.nets?.find(n => n.name === useView.highlight_net)?.id;
    const hlComp = useView.highlight_component || '';
    const useAssemble = opts.assemble !== undefined ? opts.assemble : (useCam.assembled ? null : assemble);
    const useDrills = opts.drills !== undefined ? opts.drills : (useCam.assembled ? null : drills);
    const asmHl = useAssemble?.active && useAssemble.highlightRefs?.size ? useAssemble.highlightRefs : null;
    const asmPlaced = useAssemble?.active && useAssemble.placedRefs?.size ? useAssemble.placedRefs : null;
    const group = active && !useCam.assembled && opts.nets === undefined ? netGroup : null;
    const groupColours = lengthColours[mask && white ? 'dark' : 'light'];
    const lit = hlNetId > 0 || !!group;
    // The highlight colour of a net, if it has one.
    const netColour = id => (group?.roles.has(id) ? groupColours[group.roles.get(id)] : hlNetId > 0 && id === hlNetId ? highlight : null);
    const netSelected = hlNetId > 0 && selection?.kind === 'net' && selection.net === useView.highlight_net;

    const stack = active ? copper : copperByLayer(useInspect);
    const halfW = w / (2 * useCam.scale);
    const halfH = h / (2 * useCam.scale);

    function drawTraces(traces) {
      for (const tr of traces) {
        const isTop = tr.layer === 0;
        const isBot = tr.layer === stack.layers.length - 1;
        if (!tr.pts || tr.pts.length < 2) continue;
        const width = traceWidthPx(tr, useCam.scale);
        const margin = (width / 2 + 1) / useCam.scale;
        if (outside(tr.pts, useCam.cx - halfW - margin, useCam.cx + halfW + margin,
            useCam.cy - halfH - margin, useCam.cy + halfH + margin)) continue;

        const netCol = netColour(tr.net_id);
        g.globalAlpha = lit && !netCol ? 0.25 : asmHl ? 0.42 : 0.94;
        const color = isTop ? pal.topCopper : isBot ? pal.botCopper : pal.innerCopper;
        g.strokeStyle = netCol ?? (mask ? mask.copper : color);
        g.lineWidth = width;
        g.beginPath();
        for (let i = 0; i < tr.pts.length; i++) {
          const [sx, sy] = proj(tr.pts[i][0], tr.pts[i][1]);
          if (i === 0) g.moveTo(sx, sy);
          else g.lineTo(sx, sy);
        }
        g.stroke();
      }
      g.globalAlpha = 1;
    }

    function drill(x, y, diameter, minimum) {
      g.beginPath();
      const radius = Math.max(minimum, diameter * 0.5 * useCam.scale);
      g.arc(x, y, radius, 0, Math.PI * 2);
      if (mask) {
        g.globalAlpha = 1; // Dimming a net must leave the drill open.
        const barrel = g.createLinearGradient(x, y - radius, x, y + radius);
        barrel.addColorStop(0, '#2b2118');
        barrel.addColorStop(1, '#bb904c');
        g.strokeStyle = barrel;
        g.lineWidth = Math.max(1, 0.11 * useCam.scale);
        g.stroke();
      }
      g.fillStyle = mask ? '#0c1416' : pal.drill;
      g.fill();
    }

    function slotDrill(ax, ay, bx, by, diameter, minimum) {
      const width = Math.max(minimum * 2, diameter * useCam.scale);
      g.beginPath();
      g.moveTo(ax, ay);
      g.lineTo(bx, by);
      g.lineCap = 'round';
      if (mask) {
        g.globalAlpha = 1;
        g.strokeStyle = '#735632';
        g.lineWidth = width + Math.max(1, 0.14 * useCam.scale) * 2;
        g.stroke();
      }
      g.strokeStyle = mask ? '#0c1416' : pal.drill;
      g.lineWidth = width;
      g.stroke();
    }

    let selectedPad;
    function drawPads(pads) {
      for (const p of pads) {
        const [px, py] = proj(p.x_mm, p.y_mm);
        const isPicked = active && picked?.kind === 'pad' && picked.id === p.id;
        if (isPicked) selectedPad = p;
        const isCompHl = (hlComp && p.comp_ref === hlComp && hlComp !== picked?.component) || asmHl?.has(p.comp_ref);
        const isCompPlaced = Boolean(asmPlaced?.has(p.comp_ref));
        const padCol = isCompHl || isPicked ? highlight : netColour(p.net_id);
        g.globalAlpha = padCol ? 1 : lit ? 0.42 : asmHl ? 0.48 : isCompPlaced ? 0.64 : 1;
        const color = p.is_smd ? (p.layers?.[0] === 0 ? pal.padTop : pal.padBot) : pal.padTht;
        const placedCol = mask ? (white ? '#258756' : '#4cc88a') : pal.placedPad;
        g.fillStyle = padCol ?? (isCompPlaced ? placedCol : mask ? padFinish(g, p, proj) : color);
        const sh = p.shape || { kind: 'circle', r: 0.4 };
        const path = sh.kind === 'path' && sh.pts?.length >= 2;
        g.beginPath();
        if (sh.kind === 'circle') {
          const [cx, cy] = proj(p.x_mm + (sh.cx || 0), p.y_mm + (sh.cy || 0));
          g.arc(cx, cy, Math.max(1.4, (sh.r || 0.4) * useCam.scale), 0, Math.PI * 2);
        } else if (sh.kind === 'rect' || sh.kind === 'oval') {
          const [x0, y0] = proj(p.x_mm + sh.lx, p.y_mm + sh.uy);
          const [x1, y1] = proj(p.x_mm + sh.rx, p.y_mm + sh.ly);
          const left = Math.min(x0, x1);
          const rw = Math.max(2, Math.abs(x1 - x0));
          const rh = Math.max(2, y1 - y0);
          if (sh.kind === 'rect') g.rect(left, y0, rw, rh);
          else g.roundRect(left, y0, rw, rh, Math.min(rw, rh) * 0.5);
        } else if (path || (sh.kind === 'poly' && sh.pts?.length >= 3)) {
          sh.pts.forEach(([dx, dy], i) => {
            const [sx, sy] = proj(p.x_mm + dx, p.y_mm + dy);
            if (i === 0) g.moveTo(sx, sy);
            else g.lineTo(sx, sy);
          });
          if (!path) g.closePath();
        } else {
          g.arc(px, py, Math.max(1.4, 0.4 * useCam.scale), 0, Math.PI * 2);
        }
        if (path) {
          g.strokeStyle = g.fillStyle;
          g.lineWidth = Math.max(2, (sh.w || 0.4) * useCam.scale);
          g.stroke();
        } else {
          if (mask) {
            g.strokeStyle = '#281c0e99';
            g.lineWidth = Math.max(1, 0.12 * useCam.scale);
            g.stroke();
          }
          g.fill();
        }
        if (p.drill_mm > 0) {
          const isSlot = sh.kind === 'oval' && sh.r > 0 && p.drill_mm > 2 * sh.r * 0.95 &&
            Math.hypot(sh.bx - sh.ax, sh.by - sh.ay) > 1e-4;
          if (isSlot) {
            const axis = Math.hypot(sh.bx - sh.ax, sh.by - sh.ay);
            const slotW = Math.max(0.2, Math.min(2 * sh.r * 0.85, p.drill_mm - axis));
            const [ax, ay] = proj(p.x_mm + sh.ax, p.y_mm + sh.ay);
            const [bx, by] = proj(p.x_mm + sh.bx, p.y_mm + sh.by);
            slotDrill(ax, ay, bx, by, slotW, 0.9);
          } else {
            drill(px, py, p.drill_mm, 0.9);
          }
        }
      }
      g.globalAlpha = 1;
    }

    // 2–5. Draw the far side first, including its pads, then the side facing us.
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const layers = visibleLayers(stack, useCam, useView);
    for (const layer of layers) {
      if (mask || useView.zones !== false) drawZones(layer.zones);
      drawTraces(layer.traces);
      if (!mask) drawPads(shownPads(layer, useView, group));
    }
    function getSilk() {
      if (opts.silk) return opts.silk;
      const pl = useCam.assembled ? null : (useAssemble?.placements || null);
      if (!stack.silk || stack.silkPlacements !== pl) {
        stack.silk = silkFootprints(useInspect, pl);
        stack.silkPlacements = pl;
      }
      return stack.silk;
    }

    if (mask) {
      if (outline.length >= 3) drawMaskTexture(g, w, h);
      const silk = getSilk();
      drawSilkscreen(g, silk, useCam, proj, useInspect.bounds_mm,
        white ? '#222733' : '#fffef3', highlight, hlComp, useAssemble);
      for (const layer of layers) drawPads(layer.pads);
    }

    if (!mask && useView.keepouts !== false && useInspect.keepouts?.length) drawKeepouts();

    // 6. Vias
    for (const v of useInspect.vias || []) {
      const [vx, vy] = proj(v.x_mm, v.y_mm);
      const viaCol = picked?.kind === 'via' && picked.id === v.id ? highlight : netColour(v.net_id);
      g.fillStyle = viaCol ?? (mask ? mask.ring : pal.viaRing);
      g.beginPath();
      g.arc(vx, vy, Math.max(2.2, (v.radius_mm || 0.35) * useCam.scale), 0, Math.PI * 2);
      g.fill();
      drill(vx, vy, v.drill_mm || 0.3, 1.1);
    }
    if (mask) g.restore(); // End the outline clip before painting inspection overlays.

    if (useCam.assembled) {
      // The textured plane covers the bounds. Cut it to the actual contour,
      // including concavities, then open the plated holes over their barrels.
      g.globalCompositeOperation = 'destination-in';
      g.beginPath();
      for (const pt of outline) g.lineTo(...proj(...pt));
      g.fill();
      g.globalCompositeOperation = 'destination-out';
      g.beginPath();
      for (const hole of opts.holes) {
        if (hole.length >= 7) continue;
        const [x, y, radius] = hole;
        const [px, py] = proj(x, y);
        const r = radius * useCam.scale;
        g.moveTo(px + r, py);
        g.arc(px, py, r, 0, Math.PI * 2);
      }
      g.fill();
      g.lineCap = 'round';
      for (const hole of opts.holes) {
        if (hole.length < 7) continue;
        const [, , radius, ax, ay, bx, by] = hole;
        const [x0, y0] = proj(ax, ay);
        const [x1, y1] = proj(bx, by);
        g.beginPath();
        g.moveTo(x0, y0);
        g.lineTo(x1, y1);
        g.lineWidth = Math.max(1, radius * 2 * useCam.scale);
        g.stroke();
      }
      g.restore();
      return;
    }

    // Marked copper is exactly what "reroute this" lifts, so it stands out from its net.
    if (active && selection?.tracks) {
      g.lineCap = 'round';
      const shown = selection.tracks.filter(t => layerShown(layerIndex(t.layer), useView, useCam));
      for (const [color, grow, minimum] of [[pal.drill, 5, 8], [pal.mark, 1, 4]]) {
        g.strokeStyle = color;
        for (const t of shown) {
          g.lineWidth = Math.max(minimum, t.width_mm * useCam.scale + grow);
          g.beginPath();
          trackPath(t).forEach((p, i) => (i ? g.lineTo(...proj(...p)) : g.moveTo(...proj(...p))));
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
    if (!mask && useView.ratsnest !== false && useInspect.ratsnest?.length) {
      g.save();
      g.setLineDash([4, 4]);
      for (const wire of useInspect.ratsnest) {
        const [x1, y1] = proj(wire.from[0], wire.from[1]);
        const [x2, y2] = proj(wire.to[0], wire.to[1]);
        const wireCol = netColour(wire.net_id);
        g.globalAlpha = (netSelected || group) && !wireCol ? 0.3 : 1;
        g.strokeStyle = wireCol ?? pal.ratsnest;
        g.lineWidth = wireCol ? 2 : 1.1;
        g.beginPath();
        g.moveTo(x1, y1);
        g.lineTo(x2, y2);
        g.stroke();
      }
      g.restore();
    }

    // 8. Board outline edge
    if (!mask && outline.length >= 3) {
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

    // 8b. Assemble footprint overlays in 2D CAD (multi-highlight & placed state)
    if (!mask && (asmHl || asmPlaced)) {
      const silk = getSilk();
      const pad = Math.max(3, 0.45 * useCam.scale);
      g.save();
      for (const { ref, box } of silk) {
        if (!ref) continue;
        const isHl = Boolean(asmHl?.has(ref));
        const isPlaced = Boolean(asmPlaced?.has(ref));
        if (!isHl && !isPlaced) continue;
        const [left, bottom, right, top] = box;
        const [a, y] = proj(left, top);
        const [b, y2] = proj(right, bottom);
        const x = Math.min(a, b) - pad;
        const width = Math.max(8, Math.abs(b - a) + pad * 2);
        const height = Math.max(8, y2 - y + pad * 2);
        const ry = y - pad;
        g.beginPath();
        g.roundRect(x, ry, width, height, Math.min(6, pad * 0.9));
        g.fillStyle = isPlaced ? pal.placedFill : 'rgba(255, 240, 138, 0.20)';
        g.fill();
        g.strokeStyle = isHl ? pal.highlight : pal.placedStroke;
        g.lineWidth = isHl ? 2.4 : 1.5;
        g.stroke();
      }
      g.restore();
    }

    // 8c. Highlighted drill holes & slots (2D CAD and Fab; works on NPTH and slots too)
    if (useDrills?.holes?.length) {
      const accent = mask && white ? '#2544cb' : '#53faff';
      const halo = mask && white ? 'rgba(255, 255, 255, 0.92)' : 'rgba(10, 21, 24, 0.92)';
      const fill = mask && white ? 'rgba(37, 68, 203, 0.16)' : 'rgba(83, 250, 255, 0.20)';
      g.save();
      g.lineCap = 'round';
      g.lineJoin = 'round';
      for (const hole of useDrills.holes) {
        const [hx, hy] = proj(hole.x_mm, hole.y_mm);
        const rPx = Math.max(2, (hole.diameter_mm || 0.3) * 0.5 * useCam.scale);
        const ringPad = Math.max(4, Math.min(7, 0.35 * useCam.scale));
        const tick = Math.max(4, Math.min(8, rPx * 0.45));
        if (hole.slot_length_mm && hole.slot_length_mm > hole.diameter_mm) {
          const rad = ((hole.angle_deg || 0) * Math.PI) / 180;
          const [ax, ay] = proj(hole.x_mm + Math.cos(rad), hole.y_mm + Math.sin(rad));
          const screenAngle = Math.atan2(ay - hy, ax - hx);
          const halfLen = hole.slot_length_mm * 0.5 * useCam.scale;
          const halfW = rPx;
          const outerHalfLen = Math.max(halfLen + ringPad, 7);
          const outerHalfW = Math.max(halfW + ringPad, 7);
          if (
            hx + outerHalfLen + tick < -4 || hx - outerHalfLen - tick > w + 4 ||
            hy + outerHalfLen + tick < -4 || hy - outerHalfLen - tick > h + 4
          ) continue;
          g.save();
          g.translate(hx, hy);
          g.rotate(screenAngle);
          g.beginPath();
          g.roundRect(-halfLen, -halfW, halfLen * 2, halfW * 2, halfW);
          g.fillStyle = mask ? '#0c1416' : pal.drill;
          if (!hole.mark) g.fill();
          g.beginPath();
          g.roundRect(-outerHalfLen, -outerHalfW, outerHalfLen * 2, outerHalfW * 2, outerHalfW);
          g.fillStyle = fill;
          g.fill();
          g.strokeStyle = halo;
          g.lineWidth = 4.5;
          g.stroke();
          g.strokeStyle = accent;
          g.lineWidth = 2.2;
          g.stroke();
          g.beginPath();
          g.moveTo(-outerHalfLen - tick, 0); g.lineTo(-outerHalfLen - 1, 0);
          g.moveTo(outerHalfLen + 1, 0); g.lineTo(outerHalfLen + tick, 0);
          g.moveTo(0, -outerHalfW - tick); g.lineTo(0, -outerHalfW - 1);
          g.moveTo(0, outerHalfW + 1); g.lineTo(0, outerHalfW + tick);
          g.strokeStyle = halo;
          g.lineWidth = 3.5;
          g.stroke();
          g.strokeStyle = accent;
          g.lineWidth = 1.6;
          g.stroke();
          g.restore();
        } else {
          const outerR = Math.max(7, rPx + ringPad);
          if (
            hx + outerR + tick < -4 || hx - outerR - tick > w + 4 ||
            hy + outerR + tick < -4 || hy - outerR - tick > h + 4
          ) continue;
          if (hole.type === 'NPTH') {
            g.beginPath();
            g.arc(hx, hy, rPx, 0, Math.PI * 2);
            g.fillStyle = mask ? '#0c1416' : pal.drill;
            g.fill();
            g.strokeStyle = accent;
            g.lineWidth = 1.2;
            g.stroke();
          }
          g.beginPath();
          g.arc(hx, hy, outerR, 0, Math.PI * 2);
          g.fillStyle = fill;
          g.fill();
          g.strokeStyle = halo;
          g.lineWidth = 4.5;
          g.stroke();
          g.strokeStyle = accent;
          g.lineWidth = 2.2;
          g.stroke();
          g.beginPath();
          g.moveTo(hx - outerR - tick, hy); g.lineTo(hx - outerR - 1, hy);
          g.moveTo(hx + outerR + 1, hy); g.lineTo(hx + outerR + tick, hy);
          g.moveTo(hx, hy - outerR - tick); g.lineTo(hx, hy - outerR - 1);
          g.moveTo(hx, hy + outerR + 1); g.lineTo(hx, hy + outerR + tick);
          g.strokeStyle = halo;
          g.lineWidth = 3.5;
          g.stroke();
          g.strokeStyle = accent;
          g.lineWidth = 1.6;
          g.stroke();
        }
      }
      g.restore();
    }

    // 9. Component reference labels (when zoomed enough to remain legible, or highlighted in Assemble)
    if (!mask && (useCam.scale >= 3.2 || asmHl) && useInspect.components?.length) {
      g.fillStyle = pal.label;
      g.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (const comp of useInspect.components) {
        if (!comp.ref_des) continue;
        const isHl = hlComp === comp.ref_des || Boolean(asmHl?.has(comp.ref_des));
        const isPlaced = Boolean(asmPlaced?.has(comp.ref_des));
        if (useCam.scale < 3.2 && !isHl) continue;
        const [cx, cy] = proj(comp.x_mm, comp.y_mm);
        if (cx < -30 || cx > w + 30 || cy < -20 || cy > h + 20) continue;
        const labelText = isPlaced && useAssemble?.active ? `✓ ${comp.ref_des}` : comp.ref_des;
        // Keep the target legible over airwires and when its pads are hidden.
        if (isHl) {
          const width = g.measureText(labelText).width + 8;
          g.beginPath();
          g.roundRect(cx - width / 2, cy - 8, width, 16, 3);
          g.fillStyle = pal.highlight;
          g.fill();
          g.strokeStyle = isPlaced ? pal.placedStroke : pal.boardFill;
          g.lineWidth = 1.6;
          g.stroke();
          g.fillStyle = pal.boardFill;
          g.fillText(labelText, cx, cy);
          g.fillStyle = pal.label;
        } else if (isPlaced) {
          const width = g.measureText(labelText).width + 6;
          g.beginPath();
          g.roundRect(cx - width / 2, cy - 7.5, width, 15, 3);
          g.fillStyle = pal.boardFill;
          g.fill();
          g.fillStyle = pal.placedFill;
          g.fill();
          g.strokeStyle = pal.placedStroke;
          g.lineWidth = 1;
          g.stroke();
          g.fillStyle = pal.placedLabel;
          g.fillText(labelText, cx, cy);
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
        if (mask) {
          g.strokeStyle = pal.drill;
          g.lineWidth = isFocused ? 5 : 3.5;
          g.stroke();
        }
        g.strokeStyle = col;
        g.lineWidth = isFocused ? 3 : 1.8;
        g.stroke();
        if (isFocused) {
          g.beginPath();
          g.arc(ix, iy, 23, 0, Math.PI * 2);
          g.strokeStyle = highlight;
          g.lineWidth = 1.4;
          g.stroke();
        }
      }
      g.restore();
    }

    // Identify the exact land even when several pads share its net.
    if (selectedPad && useCam === cam) {
      const [x, y] = proj(selectedPad.x_mm, selectedPad.y_mm);
      g.beginPath();
      g.arc(x, y, Math.max(12, useCam.scale * 0.75), 0, Math.PI * 2);
      g.strokeStyle = pal.drill;
      g.lineWidth = 5;
      g.stroke();
      g.strokeStyle = highlight;
      g.lineWidth = 2.5;
      g.stroke();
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

  // Reuse the Fab pass on a separate camera. The store can notify the 3D
  // viewer before the live 2D canvas has received this inspection.
  function paintFace(g, board, mask, flipped, { outline, holes, shadows, silk }) {
    const b = board.bounds_mm;
    const { width, height } = g.canvas;
    const scale = width / b.width;
    const cam = { cx: (b.min_x + b.max_x) / 2, cy: (b.min_y + b.max_y) / 2,
      fab: true, assembled: true, mask, flipped, scale };
    g.save();
    g.scale(1, height / (b.height * scale));
    renderToContext(g, width, b.height * scale, { inspect: board, cam, view: {}, outline, holes, silk });
    // Bake soft contact shadows once. Source-atop preserves the cutouts.
    g.globalCompositeOperation = 'source-atop';
    g.fillStyle = '#09121988';
    g.shadowColor = '#040b11cf';
    g.shadowBlur = 0.48 * scale;
    g.shadowOffsetY = 0.24 * scale;
    g.shadowOffsetX = 0.14 * scale;
    g.beginPath();
    for (const part of shadows) {
      if (part.back !== flipped) continue;
      g.save();
      g.translate(...toScreen(part.x, part.y, cam, width, b.height * scale));
      g.rotate(flipped ? part.angle : -part.angle);
      const w = part.width * scale, h = part.depth * scale;
      g.roundRect(-w / 2, -h / 2, w, h, Math.min(w, h) * 0.18);
      g.restore();
    }
    g.fill();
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
    drawRuler(ctx, canvasPalette(), cssW, visibleBounds?.() || [0, cssH], toScreen, start, tip, !!end);
  }

  function resetMeasure() {
    if (!start && !cursor) return;
    start = end = cursor = null;
    onMeasureChange();
  }

  // Unlike selection, the ruler compares all visible centres together, ignoring DRC rings.
  function measurePoint(sx, sy) {
    const [x, y] = toBoard(sx, sy);
    let best = null, radius = 12 / cam.scale;
    function consider(p) {
      const d = Math.hypot(p.x_mm - x, p.y_mm - y);
      if (d <= radius) {
        best = p;
        radius = d;
      }
    }
    for (const layer of visibleLayers()) for (const p of cam.fab ? layer.pads : shownPads(layer)) consider(p);
    for (const v of inspect.vias || []) consider(v);
    return best ? { x: best.x_mm, y: best.y_mm, snapped: true } : { x, y };
  }

  function layerIndex(name) {
    return inspect.layers.findIndex(l => l.name === name);
  }

  function layerShown(index, useView = view, camera = cam, last = copper.layers.length - 1) {
    if (camera.fab) return index === (camera.flipped ? last : 0);
    if (index === 0) return useView.front !== false;
    return index !== last || useView.back !== false;
  }

  function visibleLayers(stack = copper, camera = cam, useView = view) {
    const shown = stack.layers.filter((_, i) => layerShown(i, useView, camera, stack.layers.length - 1));
    if (!camera.flipped) shown.reverse();
    // A multi-layer SMD land can reach one face and an inner layer only.
    const shared = stack.shared;
    if (camera.fab) {
      const face = camera.flipped ? stack.layers.length - 1 : 0;
      shown.push({ ...shared, pads: shared.pads.filter(p => !p.is_smd || p.layers?.includes(face)) });
    } else shown.push(shared);
    return shown;
  }

  // The pads of a lit length match group show even when pads are hidden, or an unrouted net would be invisible.
  function shownPads(layer, useView = view, group = netGroup) {
    if (useView.pads !== false) return layer.pads;
    return group ? layer.pads.filter(p => group.roles.has(p.net_id)) : [];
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

    // At an overlap the last painted shape wins. Use centre distance only
    // for the tap tolerance outside the pads, especially on long edge fingers.
    const point = { pts: [[bx, by]], r: 0 };
    let bestPad = null, bestTrace = null;
    for (const [order, layer] of visibleLayers().entries()) {
      if (!copperOnly) {
        for (const p of cam.fab ? layer.pads : shownPads(layer)) {
          const d = Math.hypot(p.x_mm - bx, p.y_mm - by);
          const direct = p.shape && gap(padShape(p), point) <= 0;
          if (direct || (!bestPad?.direct && d <= tolMm * 1.1 && (!bestPad || d <= bestPad.d))) {
            bestPad = { d, p, order, direct };
          }
        }
      }
      for (const tr of layer.traces) {
        if (!tr.pts || tr.pts.length < 2) continue;
        for (let i = 0; i + 1 < tr.pts.length; i++) {
          const [x1, y1] = tr.pts[i];
          const [x2, y2] = tr.pts[i + 1];
          const dx = x2 - x1;
          const dy = y2 - y1;
          const l2 = dx * dx + dy * dy;
          const t = l2 > 1e-8 ? Math.max(0, Math.min(1, ((bx - x1) * dx + (by - y1) * dy) / l2)) : 0;
          const d = Math.hypot(bx - (x1 + t * dx), by - (y1 + t * dy));
          if (d > Math.max(tolMm * 0.7, (tr.width_mm || 0.25) * 1.5)) continue;
          const onStroke = d * cam.scale <= traceWidthPx(tr, cam.scale) / 2;
          if (!bestTrace || d < bestTrace.d || (order > bestTrace.order && onStroke)) {
            bestTrace = { d, tr, i, order, onStroke };
          }
        }
      }
    }
    // A trace drawn across a pad on the far side is directly under the pointer.
    if (bestPad && !(bestTrace?.onStroke && bestTrace.order > bestPad.order)) {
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

  function showCoordinates() {
    if (!pointer) return;
    const [bx, by] = toBoard(...pointer);
    onHover([Number(bx.toFixed(2)), Number(by.toFixed(2))]);
  }

  bindCanvasPointers(canvas, {
    zoomBy,
    hover(sx, sy, e) {
      if (!inspect) return;
      pointer = [sx, sy];
      showCoordinates();
      if (tool === 'measure' && !end) {
        if (e.buttons) return leaveMeasure();
        cursor = pointer;
        paintMeasure();
      }
    },
    panBy(dx, dy) {
      cam.cx -= dx / scaleX(cam);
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
  canvas.addEventListener('pointerleave', () => {
    pointer = null;
    leaveMeasure();
  });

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
    // MCP previews have a separate, top-down camera. Download view PNG uses the live bitmap.
    const useCam = { ...cam, flipped: false, fab: false };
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
      assemble: null,
      drills: null,
      nets: null,
    });
    return off.toDataURL('image/png');
  }

  function sameSet(a, b) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }

  function setAssemble(next) {
    const active = Boolean(next?.active);
    const highlightRefs = new Set(next?.highlightRefs || []);
    const placedRefs = new Set(next?.placedRefs || []);
    const placements = next?.placements || null;
    if (
      assemble.active === active &&
      assemble.placements === placements &&
      sameSet(assemble.highlightRefs, highlightRefs) &&
      sameSet(assemble.placedRefs, placedRefs)
    ) {
      return;
    }
    assemble = { active, highlightRefs, placedRefs, placements };
    draw();
  }

  function setDrills(next) {
    const groupId = String(next?.groupId || '');
    const holes = Array.isArray(next?.holes) && next.holes.length ? next.holes : EMPTY_HOLES;
    if (drills.groupId === groupId && drills.holes === holes) return;
    drills = { groupId, holes };
    draw();
  }

  function setNetGroup(next) {
    if (netGroup === next) return;
    netGroup = next;
    draw();
  }

  return {
    setData,
    setAssemble,
    setDrills,
    setNetGroup,
    paintFace,
    get fab() { return cam.fab; },
    get mask() { return cam.mask; },
    setFab(enabled, mask = cam.mask) {
      cam.fab = enabled;
      cam.mask = Object.hasOwn(solderMasks, mask) ? mask : 'green';
      draw();
    },
    get flipped() { return cam.flipped; },
    flip() {
      cam.flipped = !cam.flipped;
      showCoordinates(); // F can flip the board under a stationary mouse.
      draw();
    },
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
    focusBounds(bounds) {
      frame(bounds, visibleBounds?.() || [0, cssH]);
    },
    focusPoint,
    zoomBy,
    resize,
    screenshot,
  };
}
