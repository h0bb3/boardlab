// SPDX-License-Identifier: GPL-3.0-only
// A visual approximation from the router inspection. No mask or legend artwork
// is added to the design or read back from a generated fabrication package.

import { padBox } from '../doc/copper.js';
import { displayPcbText } from '../doc/explain.js';

// Route keeps the chosen side. Offer Flip only if it would actually reveal
// the highlight. Vias and plated holes are already visible from both sides.
export function fabFlipHint(inspect, view, flipped, assemble = null, group = null) {
  if (assemble?.active && assemble.highlightRefs?.size) {
    if (assemble.highlightSide) {
      return (assemble.highlightSide === 'Bottom') !== flipped ? 'Flip to part' : '';
    }
    let anyVisible = false;
    let anyOpposite = false;
    for (const ref of assemble.highlightRefs) {
      const part = inspect.components.find(c => c.ref_des === ref);
      if (!part) continue;
      if ((part.side === 'back') === flipped) anyVisible = true;
      else anyOpposite = true;
    }
    if (!anyVisible && anyOpposite) return 'Flip to part';
  }
  if (view.highlight_component) {
    const part = inspect.components.find(c => c.ref_des === view.highlight_component);
    if (part && (part.side === 'back') !== flipped) return 'Flip to part';
  }
  if (group) {
    // Compare them together: offer the other side only when nothing can be seen from this one.
    const hints = group.names.map(name => netFlipHint(inspect, name, flipped));
    return hints.every(Boolean) ? 'Flip to nets' : '';
  }
  if (!view.highlight_net || view.focus_issue) return '';
  return netFlipHint(inspect, view.highlight_net, flipped);
}

function netFlipHint(inspect, name, flipped) {
  const net = inspect.nets.find(n => n.name === name);
  if (!net || net.via_count) return '';
  const visible = layer =>
    inspect.pads.some(p => p.net_id === net.id && (!p.is_smd || p.layers.includes(layer))) ||
    inspect.traces.some(t => t.net_id === net.id && t.layer === layer) ||
    inspect.zones.some(z => z.net_id === net.id && z.layer === layer);
  const last = inspect.layers.length - 1;
  return !visible(flipped ? last : 0) && visible(flipped ? 0 : last) ? 'Flip to net' : '';
}

// The caller supplies the outline as the current path. Light falls from the
// upper left of the screen on both sides, even after a pan or a flip.
export function drawLaminate(g, mask, bounds, project, scale) {
  const [x0, top] = project(bounds.min_x, bounds.max_y);
  const [x1, bottom] = project(bounds.max_x, bounds.min_y);
  const finish = g.createLinearGradient(Math.min(x0, x1), top, Math.max(x0, x1), bottom);
  finish.addColorStop(0, mask.light);
  finish.addColorStop(1, mask.dark);
  const edge = Math.max(1, Math.min(4, scale * 0.16));
  const bevel = g.createLinearGradient(x0, top, x0, bottom);
  bevel.addColorStop(0, '#fffde078');
  bevel.addColorStop(0.55, '#fffde038');
  bevel.addColorStop(1, '#00000050');
  g.save();
  g.shadowColor = '#07181470';
  g.shadowOffsetY = 4;
  g.shadowBlur = 10;
  g.strokeStyle = '#957d4a';
  g.lineWidth = edge;
  g.stroke();
  g.restore();
  g.fillStyle = finish;
  g.fill();
  g.clip();
  g.strokeStyle = bevel;
  g.lineWidth = 1.4 * edge;
  g.stroke();
}

// A repeatable, faint matte grain on the mask, underneath the ink and metal.
// Reuse a single tile across camera movements and both application themes.
let grain;
export function drawMaskTexture(g, w, h) {
  if (typeof OffscreenCanvas === 'undefined') return;
  if (!grain) {
    const tile = new OffscreenCanvas(128, 128);
    const ctx = tile.getContext('2d');
    const image = ctx.createImageData(tile.width, tile.height);
    let seed = 1;
    for (let i = 0; i < image.data.length; i += 4) {
      seed = (seed * 16807) % 2147483647;
      const tone = seed & 1 ? 255 : 0;
      image.data[i] = image.data[i + 1] = image.data[i + 2] = tone;
      image.data[i + 3] = (seed >> 8) & 7;
    }
    ctx.putImageData(image, 0, 0);
    grain = g.createPattern(tile, 'repeat');
  }
  g.fillStyle = grain;
  g.fillRect(0, 0, w, h);
}

export function padFinish(g, pad, project) {
  if (!pad.shape) return '#f2c873';
  const [x0, y0, x1, y1] = padBox(pad);
  const [a, top] = project(x0, y1);
  const [b, bottom] = project(x1, y0);
  const gold = g.createLinearGradient(Math.min(a, b), top, Math.max(a, b), bottom);
  gold.addColorStop(0, '#bd8532');
  gold.addColorStop(0.18, '#ffe49a');
  gold.addColorStop(0.42, '#fff0ad');
  gold.addColorStop(0.76, '#daa342');
  gold.addColorStop(1, '#ffdc7f');
  return gold;
}

// KiCad inspections may only have a pin centroid, and a DSN origin can be
// pin 1. Derive the body and its free space from the actual land positions.
export function silkFootprints(inspect, placements) {
  const byRef = new Map();
  for (const p of inspect.pads || []) {
    if (!p.comp_ref || !p.shape) continue;
    if (!byRef.has(p.comp_ref)) byRef.set(p.comp_ref, []);
    byRef.get(p.comp_ref).push(p);
  }
  return (inspect.components || []).map(c => {
    const part = placements?.get(c.ref_des);
    const back = part ? part.side === 'Bottom' : c.side === 'back';
    const layer = back ? inspect.layers.length - 1 : 0;
    const lands = (byRef.get(c.ref_des) || []).filter(p => !p.is_smd || p.layers.includes(layer));
    const pads = lands.map(padBox);
    const box = pads.length ? pads[0].slice() : [c.x_mm, c.y_mm, c.x_mm, c.y_mm];
    for (const [left, bottom, right, top] of pads) {
      box[0] = Math.min(box[0], left);
      box[1] = Math.min(box[1], bottom);
      box[2] = Math.max(box[2], right);
      box[3] = Math.max(box[3], top);
    }
    const pin1 = lands.length > 2 && lands.find(p => p.pin_name === '1');
    return { ref: c.ref_des, back, pads, lands, box, pin1, chip: lands.length === 2 && lands.every(p => p.is_smd) };
  });
}

export function drawSilkscreen(g, parts, cam, project, bounds, ink, highlight, selected, assemble = null) {
  const scale = cam.scale;
  const font = Math.max(9, 1.05 * scale);
  const line = Math.max(0.85, 0.12 * scale);
  const asmActive = Boolean(!cam.assembled && assemble?.active);
  const white = cam.mask === 'white';
  const placedInk = white ? '#1c7d4d' : '#6be3a8';
  const placedFill = white ? 'rgba(28, 125, 77, 0.16)' : 'rgba(107, 227, 168, 0.22)';
  const hlFill = white ? 'rgba(37, 68, 203, 0.14)' : 'rgba(83, 250, 255, 0.20)';
  g.lineWidth = line;
  g.font = `bold ${font}px "Liberation Sans", Arial, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (const { ref, back, box, pads, pin1, chip } of parts) {
    if (!ref || back !== cam.flipped) continue;
    const isHl = selected === ref || Boolean(asmActive && assemble.highlightRefs?.has(ref));
    const isPlaced = Boolean(asmActive && assemble.placedRefs?.has(ref));
    const [left, bottom, right, top] = box;
    const [a, y] = project(left, top);
    const [b, y2] = project(right, bottom);
    const margin = 0.35 * scale;
    const x = Math.min(a, b), width = Math.abs(b - a), height = y2 - y;
    const strokeCol = isHl ? highlight : isPlaced ? placedInk : ink;
    g.strokeStyle = g.fillStyle = strokeCol;
    g.lineWidth = isHl ? Math.max(1.8, line * 1.8) : line;
    if (pads.length) {
      if (isHl || isPlaced) {
        g.save();
        g.fillStyle = isPlaced ? placedFill : hlFill;
        g.beginPath();
        g.roundRect(x - margin, y - margin, width + 2 * margin, height + 2 * margin, margin * 0.7);
        g.fill();
        if (isHl) {
          g.strokeStyle = highlight;
          g.lineWidth = Math.max(2, line * 1.9);
          g.stroke();
        }
        g.restore();
      }
      g.beginPath();
      if (chip) {
        // Two short bars beside the body, clear of the solder joints.
        if (width >= height) {
          for (const sy of [y - margin, y2 + margin]) {
            g.moveTo(x + width * 0.23, sy);
            g.lineTo(x + width * 0.77, sy);
          }
        } else {
          for (const sx of [x - margin, x + width + margin]) {
            g.moveTo(sx, y + height * 0.23);
            g.lineTo(sx, y + height * 0.77);
          }
        }
      } else {
        g.roundRect(x - margin, y - margin, width + 2 * margin, height + 2 * margin, margin * 0.7);
      }
      g.stroke();
      if (pin1) {
        const [px, py] = project(pin1.x_mm, pin1.y_mm);
        const side = px < x + width / 2 ? x - 2.4 * margin : x + width + 2.4 * margin;
        g.beginPath();
        g.arc(side, py, Math.max(1.2, margin * 0.56), 0, Math.PI * 2);
        g.fill();
      }
    }
    if (scale < 3.2 && !isHl) continue;
    const text = displayPcbText(ref);
    const cx = (left + right) / 2, cy = (bottom + top) / 2;
    const textWidth = g.measureText(text).width;
    const dx = (textWidth + 2 * line) / (2 * scale);
    const dy = font / (2 * scale);
    // Prefer the empty centre of a DIP or axial part. Move a small
    // component's reference outside the silk line and clear of the edge.
    const gap = cam.assembled ? 0.8 : 0.55;
    const above = [cx, top + gap + dy], below = [cx, bottom - gap - dy];
    // In the default 3D view the body hides the centre and the far edge.
    const positions = cam.assembled ? [below, [right + gap + dx, cy], [left - gap - dx, cy], above]
      : [[cx, cy], above, below, [right + gap + dx, cy], [left - gap - dx, cy]];
    const position = positions.find(([x, y]) =>
      x - dx >= bounds.min_x && x + dx <= bounds.max_x && y - dy >= bounds.min_y && y + dy <= bounds.max_y &&
      !pads.some(([l, b, r, t]) => x + dx > l && x - dx < r && y + dy > b && y - dy < t));
    if (position) {
      const centre = !cam.assembled && pads.length && position === positions[0];
      g.fillText(text, ...project(...position), centre ? width + 2 * margin - 2 * line : textWidth);
    }
  }
}
