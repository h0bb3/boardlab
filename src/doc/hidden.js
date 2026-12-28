// SPDX-License-Identifier: GPL-3.0-only
// Obstacles the router's loader simplifies away: the drawn copper of custom pads, and every
// Edge.Cuts line beyond the one outline it keeps, such as a cutout. Read from the .kicad_pcb text.

import { child, children, parse } from './kicad.js';
import { arcExtremes, arcPoints, boxShape, chords, gap, insidePolygon, pointToSegment, shapeOf } from './geometry.js';

const point = node => [Number(node[1]), Number(node[2])];

// How far the router's straight pieces are from a curve on Edge.Cuts, in mm (router/src/kicad.rs).
const ROUTER_ERROR = 0.01;

function polyPoints(node, error) {
  return child(node, 'pts').slice(1).flatMap(p => (p[0] === 'arc'
    ? arcPoints(point(child(p, 'start')), point(child(p, 'mid')), point(child(p, 'end')), error)
    : [point(p)]));
}

/** KiCad 5 saved an arc as its centre, its start and a clockwise angle. */
export function withMiddle(node) {
  const angle = Number(child(node, 'angle')?.[1]);
  if (!/_arc$/.test(node[0]) || child(node, 'mid') || !angle) return node;
  const [[cx, cy], [x, y]] = ['start', 'end'].map(name => point(child(node, name)));
  const rest = node.slice(1).filter(n => Array.isArray(n) && !['start', 'end', 'angle'].includes(n[0]));
  if (Math.abs(angle) >= 360) return [node[0].replace('arc', 'circle'), ['center', cx, cy], ['end', x, y], ...rest];
  const at = degrees => {
    const a = degrees * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    return [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
  };
  // DFM uses these arcs in custom pads too. Keep the copper stroke width.
  return [node[0], ['start', x, y], ['mid', ...at(angle / 2)], ['end', ...at(angle)], ...rest];
}

// KiCad 10 can round the corners of a rectangle.
function rectShape([ax, ay], [bx, by], radius, error) {
  const box = boxShape([ax, ay, bx, by]);
  const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
  const r = Math.min(radius, (x1 - x0) / 2, (y1 - y0) / 2);
  if (!(r > 1e-6)) return box;
  const k = r * (1 - Math.SQRT1_2);
  const arcs = [
    [[x1 - r, y0], [x1 - k, y0 + k], [x1, y0 + r]], [[x1, y1 - r], [x1 - k, y1 - k], [x1 - r, y1]],
    [[x0 + r, y1], [x0 + k, y1 - k], [x0, y1 - r]], [[x0, y0 + r], [x0 + k, y0 + k], [x0 + r, y0]],
  ].map(([a, b, c]) => arcPoints(a, b, c, error));
  const pts = arcs.flat().filter((p, i, all) => Math.hypot(p[0] - all.at(i - 1)[0], p[1] - all.at(i - 1)[1]) > 1e-6);
  return { ...box, pts, slack: ROUTER_ERROR + arcs[0].slack };
}

/** A drawing as a shape in its own frame, KiCad's Y down. Closed drawings count as filled.
 * slack is how far the router's coarser version of a curve can be from this one. error asks for
 * more pieces, so none is further than that many mm from the curve. */
export function drawing(node, error = 0) {
  node = withMiddle(node);
  const kind = node[0].replace(/^[fg][pr]_/, '');
  const width = Number((child(node, 'width') ?? child(child(node, 'stroke') ?? [], 'width'))?.[1] ?? 0);
  const at = name => point(child(node, name));
  const r = width / 2;
  if (kind === 'line') return { pts: [at('start'), at('end')], r };
  if (kind === 'rect') {
    return { ...rectShape(at('start'), at('end'), Number(child(node, 'radius')?.[1] ?? 0), error), r };
  }
  if (kind === 'poly') return { pts: polyPoints(node, error), r, filled: true };
  if (kind === 'circle') {
    const [[x, y], [ex, ey]] = [at('center'), at('end')];
    const radius = Math.hypot(ex - x, ey - y);
    // Drawn just outside the circle, so no straight piece cuts a corner.
    const n = Math.max(64, chords(radius, 2 * Math.PI, error));
    const out = radius / Math.cos(Math.PI / n);
    const turn = (2 * Math.PI) / n;
    return { pts: Array.from({ length: n }, (_, i) => [x + out * Math.cos(i * turn), y + out * Math.sin(i * turn)]), r, filled: true, slack: out - radius + ROUTER_ERROR };
  }
  if (kind === 'arc' && child(node, 'mid')) {
    const pts = arcPoints(at('start'), at('mid'), at('end'), error);
    return { pts, r, slack: ROUTER_ERROR + (pts.slack ?? 0) };
  }
  if (kind === 'curve') {
    const [a, b, c, d] = polyPoints(node);
    const mix = (t, k) => (1 - t) ** 3 * a[k] + 3 * (1 - t) ** 2 * t * b[k] + 3 * (1 - t) * t * t * c[k] + t ** 3 * d[k];
    const n = error ? 512 : 32;
    return { pts: Array.from({ length: n + 1 }, (_, i) => [mix(i / n, 0), mix(i / n, 1)]), r };
  }
  throw new Error(`This PCB has a drawing BoardLab cannot measure (${node[0]}). Its tracks can only be changed in KiCad.`);
}

/** A drawing on copper as KiCad plots it: a closed one can be only its line. As filling() in fabsrc.rs. */
export function inked(node, error) {
  const shape = drawing(node, error), fill = child(node, 'fill')?.[1];
  const closed = /_(poly|rect|circle)$/.test(node[0]);
  const solid = closed && (fill === undefined ? node[0].endsWith('_poly') || !(shape.r > 0) : !['no', 'none'].includes(fill));
  if (solid) return { ...shape, filled: true };
  return { ...shape, pts: closed ? [...shape.pts, shape.pts[0]] : shape.pts, r: shape.r || 0.05, filled: false };
}

/** Rotate by KiCad's counter-clockwise degrees, move, and turn Y up. */
export function place(shape, [x, y], degrees) {
  const a = (degrees * Math.PI) / 180;
  const [cos, sin] = [Math.cos(a), Math.sin(a)];
  return { ...shape, pts: shape.pts.map(([px, py]) => [x + px * cos + py * sin, -(y - px * sin + py * cos)]) };
}

/** The points of a drawing on Edge.Cuts that can lie farthest out, as exact as the file and with Y up.
 * drawing() cuts curves into straight pieces, which can be 1 µm off. */
export function extremes(node, origin, degrees) {
  node = withMiddle(node);
  const kind = node[0].replace(/^[fg][pr]_/, '');
  const to = pts => place({ pts }, origin, degrees).pts;
  const at = (...names) => to(names.map(name => point(child(node, name))));
  if (kind === 'circle') {
    const [[x, y], [u, v]] = at('center', 'end'), r = Math.hypot(u - x, v - y);
    return [[x - r, y], [x + r, y], [x, y - r], [x, y + r]];
  }
  if (kind === 'arc' && child(node, 'mid')) return arcExtremes(...at('start', 'mid', 'end'));
  if (kind === 'poly') {
    return child(node, 'pts').slice(1).flatMap(p => (p[0] === 'arc'
      ? arcExtremes(...to(['start', 'mid', 'end'].map(name => point(child(p, name))))) : to([point(p)])));
  }
  if (kind === 'curve') {
    const p = to(polyPoints(node));
    const on = t => [0, 1].map(k => (1 - t) ** 3 * p[0][k] + 3 * (1 - t) ** 2 * t * p[1][k] + 3 * (1 - t) * t * t * p[2][k] + t ** 3 * p[3][k]);
    // Where the curve turns back along an axis its derivative is zero.
    const turns = [0, 1].flatMap(k => {
      const [d0, d1, d2] = [p[1][k] - p[0][k], p[2][k] - p[1][k], p[3][k] - p[2][k]];
      const [a, b] = [d0 - 2 * d1 + d2, 2 * (d1 - d0)], root = Math.sqrt(b * b - 4 * a * d0);
      return Math.abs(a) < 1e-12 ? [-d0 / b] : [(-b + root) / (2 * a), (-b - root) / (2 * a)];
    });
    return [p[0], p[3], ...turns.filter(t => t > 0 && t < 1).map(on)];
  }
  if (kind === 'rect') {
    const [[ax, ay], [bx, by]] = ['start', 'end'].map(name => point(child(node, name)));
    const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
    // Rounded as in rectShape: a circle in each corner, however the rectangle is turned.
    const r = Math.max(0, Math.min(Number(child(node, 'radius')?.[1] ?? 0), (x1 - x0) / 2, (y1 - y0) / 2));
    return to([[x0 + r, y0 + r], [x1 - r, y0 + r], [x1 - r, y1 - r], [x0 + r, y1 - r]])
      .flatMap(([x, y]) => [[x - r, y], [x + r, y], [x, y - r], [x, y + r]]);
  }
  return at('start', 'end');
}

const outlineEdges = pts => pts.map((p, i) => [p, pts[(i + 1) % pts.length]]);
export const shapeEdges = s => (s.filled ? outlineEdges(s.pts) : s.pts.slice(1).map((p, i) => [s.pts[i], p]));
export const isEdge = node => child(node, 'layer')?.[1] === 'Edge.Cuts';
export const DRAWN = /^(gr|fp)_(line|rect|poly|circle|arc|curve)$/;

/**
 * @param {string} text the .kicad_pcb
 * @param {Iterable<[number, number]>} forms its top-level forms
 * @param {object} inspect the router's reading of the same file
 */
export function readHidden(text, forms, inspect) {
  const pads = [];
  const lines = [];
  const addEdge = shape => lines.push(...shapeEdges(shape).map(line => ({ line, slack: 0.1 + (shape.slack ?? 0) })));
  const layers = inspect.layers.map(l => l.name);
  for (const [start, end] of forms) {
    const form = text.slice(start, end);
    const head = /^\(\s*(\w+)/.exec(form)?.[1];
    if (DRAWN.test(head)) {
      if (!form.includes('Edge.Cuts')) continue;
      const node = parse(form);
      if (isEdge(node)) addEdge(place(drawing(node), [0, 0], 0));
    } else if ((head === 'footprint' || head === 'module') && /Edge\.Cuts|\scustom[\s)]/.test(form)) {
      const node = parse(form);
      const at = child(node, 'at');
      const origin = point(at);
      const turn = Number(at[3] ?? 0);
      for (const n of node) if (Array.isArray(n) && DRAWN.test(n[0]) && isEdge(n)) addEdge(place(drawing(n), origin, turn));
      const ref = (node.find(n => Array.isArray(n) && n[0] === 'property' && n[1] === 'Reference') ?? node.find(n => Array.isArray(n) && n[0] === 'fp_text' && n[1] === 'reference'))?.[2];
      for (const pad of children(node, 'pad').filter(p => p[3] === 'custom')) {
        const padAt = child(pad, 'at');
        const [px, py] = place({ pts: [point(padAt)] }, origin, turn).pts[0];
        const [w, h] = point(child(pad, 'size'));
        const shift = child(child(pad, 'drill') ?? [], 'offset');
        const [ox, oy] = shift ? point(shift) : [0, 0];
        const round = child(child(pad, 'options') ?? [], 'anchor')?.[1] === 'circle';
        const parts = [
          round ? { pts: [[0, 0]], r: w / 2 } : boxShape([-w / 2, -h / 2, w / 2, h / 2]),
          ...(child(pad, 'primitives') ?? []).slice(1).filter(Array.isArray).filter(n => /^gr_/.test(n[0])).map(drawing),
        ].map(s => place({ ...s, pts: s.pts.map(([x, y]) => [x + ox, y + oy]) }, [px, -py], Number(padAt[3] ?? 0)));
        const on = child(pad, 'layers').slice(1);
        pads.push({
          what: `pad ${ref}.${pad[1]}`,
          net: child(pad, 'net')?.at(-1) ?? '',
          layers: layers.filter(l => on.includes(l) || on.includes('*.Cu') || (on.includes('F&B.Cu') && (l === layers[0] || l === layers.at(-1)))),
          shapes: parts,
          drill: Number(child(pad, 'drill')?.find(v => Number(v) > 0) ?? 0),
          at: [px, py],
        });
      }
    }
  }
  const outline = outlineEdges(inspect.outline_mm);
  const extra = lines.filter(({ line: [a, b], slack }) => {
    const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    return ![a, middle, b].every(p => outline.some(([c, d]) => pointToSegment(p, c, d) < slack));
  }).map(({ line }) => line);
  return { pads, edges: extra, outline };
}

/** What new copper hits among the hidden obstacles, in words. These the DRC report cannot show. */
export function hiddenHits(inspect, hidden, items, describe) {
  const need = net => inspect.nets.find(n => n.name === net)?.clearance_mm ?? inspect.rules_mm.default_clearance;
  const found = [];
  for (const item of items) {
    const shape = shapeOf(item);
    for (const pad of hidden.pads) {
      if (pad.net === item.net || (!item.at && !pad.layers.includes(item.layer))) continue;
      const free = Math.min(...pad.shapes.map(s => gap(shape, s)));
      const limit = Math.max(need(item.net), need(pad.net));
      if (free < limit - 1e-4) found.push(describe(item, pad, free, limit));
    }
    if (!hidden.edges.length) continue;
    if (hidden.edges.some(([a, b]) => gap(shape, { pts: [a, b], r: 0 }) < Math.max(inspect.rules_mm.edge_clearance - 1e-4, 1e-6))) {
      found.push(describe(item, null));
    } else {
      // Clear of every line, so one point tells which side of the cutouts it is on.
      const p = item.at ?? item.from;
      const cutouts = hidden.edges.filter(([[, y0], [, y1]]) => (y0 > p[1]) !== (y1 > p[1]))
        .filter(([[x0, y0], [x1, y1]]) => p[0] < ((x1 - x0) * (p[1] - y0)) / (y1 - y0) + x0).length;
      if (cutouts % 2 && insidePolygon(p, inspect.outline_mm)) found.push(describe(item, null));
    }
  }
  return found;
}
