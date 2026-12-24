// SPDX-License-Identifier: GPL-3.0-only
// Obstacles the router's loader simplifies away: the drawn copper of custom pads, and every
// Edge.Cuts line beyond the one outline it keeps, such as a cutout. Read from the .kicad_pcb text.

import { boxShape, gap, insidePolygon, pointToSegment, shapeOf } from './geometry.js';

function parse(text) {
  const stack = [[]];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[()]|[^\s()"]+/g)) {
    if (token === '(') stack.push([]);
    else if (token === ')') {
      if (stack.length < 2) break;
      const done = stack.pop();
      stack.at(-1).push(done);
    } else stack.at(-1).push(token.startsWith('"') ? token.slice(1, -1).replace(/\\(.)/g, '$1') : token);
  }
  return stack[0][0];
}

const child = (node, name) => node.find(n => Array.isArray(n) && n[0] === name);
const children = (node, name) => node.filter(n => Array.isArray(n) && n[0] === name);
const point = node => [Number(node[1]), Number(node[2])];

// Points on the circle through three points, or a straight line when they do not bend.
function arcPoints([ax, ay], [bx, by], [cx, cy]) {
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-9) return [[ax, ay], [bx, by], [cx, cy]];
  const [a2, b2, c2] = [ax * ax + ay * ay, bx * bx + by * by, cx * cx + cy * cy];
  const x = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const y = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - x, ay - y);
  const turn = 2 * Math.PI;
  const start = Math.atan2(ay - y, ax - x);
  const along = (px, py) => (((Math.atan2(py - y, px - x) - start) % turn) + turn) % turn;
  const sweep = along(bx, by) <= along(cx, cy) ? along(cx, cy) : along(cx, cy) - turn;
  const slack = r * (1 - Math.cos(sweep / 32));
  const steps = Math.max(8, Math.ceil(Math.abs(sweep) * 16));
  const pts = Array.from({ length: steps + 1 }, (_, i) => [x + r * Math.cos(start + (sweep * i) / steps), y + r * Math.sin(start + (sweep * i) / steps)]);
  return Object.assign(pts, { slack });
}

function polyPoints(node) {
  return child(node, 'pts').slice(1).flatMap(p => (p[0] === 'arc'
    ? arcPoints(point(child(p, 'start')), point(child(p, 'mid')), point(child(p, 'end')))
    : [point(p)]));
}

/** A drawing as a shape in its own frame, KiCad's Y down. Closed drawings count as filled.
 * slack is how far the router's coarser version of a curve can be from this one. */
function drawing(node) {
  const kind = node[0].replace(/^[fg][pr]_/, '');
  const width = Number((child(node, 'width') ?? child(child(node, 'stroke') ?? [], 'width'))?.[1] ?? 0);
  const at = name => point(child(node, name));
  const r = width / 2;
  if (kind === 'line') return { pts: [at('start'), at('end')], r };
  if (kind === 'rect') {
    const [[x0, y0], [x1, y1]] = [at('start'), at('end')];
    return { ...boxShape([x0, y0, x1, y1]), r };
  }
  if (kind === 'poly') return { pts: polyPoints(node), r, filled: true };
  if (kind === 'circle') {
    const [[x, y], [ex, ey]] = [at('center'), at('end')];
    const radius = Math.hypot(ex - x, ey - y);
    // Drawn just outside the circle, so no straight piece cuts a corner.
    const out = radius / Math.cos(Math.PI / 64);
    return { pts: Array.from({ length: 64 }, (_, i) => [x + out * Math.cos((i * Math.PI) / 32), y + out * Math.sin((i * Math.PI) / 32)]), r, filled: true, slack: out - radius * Math.cos(Math.PI / 32) };
  }
  if (kind === 'arc' && child(node, 'mid')) {
    const pts = arcPoints(at('start'), at('mid'), at('end'));
    return { pts, r, slack: pts.slack };
  }
  if (kind === 'curve') {
    const [a, b, c, d] = polyPoints(node);
    const mix = (t, k) => (1 - t) ** 3 * a[k] + 3 * (1 - t) ** 2 * t * b[k] + 3 * (1 - t) * t * t * c[k] + t ** 3 * d[k];
    return { pts: Array.from({ length: 33 }, (_, i) => [mix(i / 32, 0), mix(i / 32, 1)]), r };
  }
  throw new Error(`This PCB has a drawing BoardLab cannot measure (${node[0]}). Its tracks can only be changed in KiCad.`);
}

/** Rotate by KiCad's counter-clockwise degrees, move, and turn Y up. */
function place(shape, [x, y], degrees) {
  const a = (degrees * Math.PI) / 180;
  const [cos, sin] = [Math.cos(a), Math.sin(a)];
  return { ...shape, pts: shape.pts.map(([px, py]) => [x + px * cos + py * sin, -(y - px * sin + py * cos)]) };
}

const outlineEdges = pts => pts.map((p, i) => [p, pts[(i + 1) % pts.length]]);
const shapeEdges = s => (s.filled ? outlineEdges(s.pts) : s.pts.slice(1).map((p, i) => [s.pts[i], p]));
const isEdge = node => child(node, 'layer')?.[1] === 'Edge.Cuts';
const DRAWN = /^(gr|fp)_(line|rect|poly|circle|arc|curve)$/;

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
