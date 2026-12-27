// SPDX-License-Identifier: GPL-3.0-only
// DFM preflight: the tightest real dimensions on a PCB, compared with what a
// manufacturer publishes for an ordinary 2-layer board. Coordinates are mm, Y up.
import { displayPcbText } from './explain.js';
import { gap, insidePolygon, padShape, pointToSegment, trackShape, boxShape } from './geometry.js';
import { drawing, DRAWN, isEdge, place, shapeEdges } from './hidden.js';
import { child, children, parse, topLevelForms } from './kicad.js';
import { edgeShape, joinLoops } from './stl.js';

const MIL = 0.0254;
const EPS = 1e-4; // The router and KiCad files both round to about 0.1 µm.
const CURVE = 0.0005; // How far a straight piece may be from its curve.
const NEAR = 1.1; // Without a published recommendation, warn within 10% of the limit.

const shortSlot = ({ d, length }) => length < 2 * d - EPS;
const PCBWAY_LARGE = { when: ({ d }) => d > 6 + EPS, why: 'PCBWay charges extra for holes over 6 mm.' };
const PCBWAY_SLOTS = 'From the normal process in PCBWay’s advanced table. The standard table gives no figure.';

/**
 * Read from the makers' own pages on `checked`. A limit is what they accept in the
 * standard process. `warn` is a published recommendation or surcharge for small
 * values, `also` one that depends on something else.
 * `approx` marks a figure their page is ambiguous about, and why.
 */
export const DFM_PROFILES = [
  {
    id: 'jlcpcb_2l', name: 'JLCPCB', label: 'JLCPCB Standard (2-layer)', checked: '2026-12-27',
    source: 'https://jlcpcb.com/capabilities/pcb-capabilities',
    width: { limit: 0.1 },
    clearance: { any: { limit: 0.1 }, smd: { limit: 0.15, note: 'JLCPCB asks for 0.15 mm between SMD pads.' } },
    drill: {
      via: {
        limit: 0.15, warn: 0.2, why: 'JLCPCB prefers via holes of 0.2 mm or more. Smaller ones cost more.',
        also: { when: ({ d, size }) => d <= 0.25 + EPS && size < 0.45 - EPS, why: 'JLCPCB charges more for 0.20–0.25 mm holes in vias under 0.45 mm.' },
      },
      pth: { limit: 0.15, warn: 0.5, why: 'JLCPCB recommends plated component holes of 0.5 mm or more.' },
      npth: { limit: 0.5 },
      slot: { limit: 0.5, also: { when: shortSlot, why: 'JLCPCB asks for plated slots at least twice as long as wide.' } },
      npth_slot: { limit: 1 },
    },
    ring: {
      via: { limit: 0.05, warn: 0.075, why: 'JLCPCB prefers a via 0.15 mm wider than its hole.', approx: 'Derived from the published smallest via: 0.25 mm around a 0.15 mm hole.' },
      pth: { limit: 0.18, warn: 0.25, why: 'JLCPCB recommends 0.25 mm or more. 0.18 mm is the absolute minimum.' },
      npth: { limit: 0, warn: 0.45, why: 'JLCPCB recommends 0.45 mm of copper or more around an unplated hole.' },
    },
    edge: { limit: 0.2, note: 'For routed edges. V-cut edges need 0.4 mm.' },
    size: {
      min: [3, 3], max: [670, 600], offer: [100, 100],
      approx: 'The 100 × 100 mm price step is a typical value. JLCPCB does not state one on its capability page.',
    },
  },
  {
    id: 'pcbway_2l', name: 'PCBWay', label: 'PCBWay Standard (2-layer)', checked: '2026-12-27',
    source: 'https://www.pcbway.com/capabilities.html',
    width: { limit: 0.1, warn: 5 * MIL, why: 'PCBWay lists 5 mil tracks as its normal process at 1 oz.' },
    clearance: { any: { limit: 0.1, warn: 6 * MIL, why: 'PCBWay lists 6 mil spacing as its normal process at 1 oz.' } },
    drill: {
      via: { limit: 0.15, warn: 0.2, why: 'PCBWay charges extra for holes under 0.2 mm.' },
      pth: { limit: 0.15, warn: 0.2, why: 'PCBWay charges extra for holes under 0.2 mm.', also: PCBWAY_LARGE },
      npth: { limit: 0.15, warn: 0.2, why: 'PCBWay charges extra for holes under 0.2 mm.', also: PCBWAY_LARGE, approx: 'PCBWay gives one drill range and no separate figure for unplated holes.' },
      slot: { limit: 0.5, also: { when: shortSlot, why: 'PCBWay’s normal process needs slots at least twice as long as wide.' }, approx: PCBWAY_SLOTS },
      npth_slot: { limit: 0.8, also: { when: shortSlot, why: 'PCBWay’s normal process needs slots at least twice as long as wide.' }, approx: PCBWAY_SLOTS },
    },
    ring: {
      via: { limit: 0.15 },
      pth: {
        limit: 0.15, warn: 10 * MIL, why: 'PCBWay lists 10 mil around component holes as its normal process.',
        approx: 'PCBWay’s standard table gives 0.15 mm for vias only. Its advanced table asks for 10 mil around component holes.',
      },
    },
    edge: { limit: 0.25, note: 'For routed edges.', approx: 'From the normal process in PCBWay’s advanced table. The standard table gives no figure.' },
    size: {
      min: [3, 3], max: [600, 1200], small: 20, offer: [100, 100],
      approx: 'PCBWay’s tables differ on the smallest and largest board. The 100 × 100 mm price step is a typical value, taken from its advertised quote.',
    },
  },
  {
    id: 'oshpark_2l', name: 'OSH Park', label: 'OSH Park (2-layer)', checked: '2026-12-27',
    source: 'https://docs.oshpark.com/services/two-layer/',
    width: { limit: 6 * MIL },
    clearance: { any: { limit: 6 * MIL } },
    drill: {
      via: { limit: 10 * MIL },
      pth: { limit: 10 * MIL },
      npth: { limit: 10 * MIL },
      slot: { limit: 20 * MIL },
      npth_slot: { limit: 20 * MIL },
    },
    ring: { via: { limit: 5 * MIL }, pth: { limit: 5 * MIL } },
    edge: { limit: 15 * MIL },
    size: { min: [6.35, 6.35], max: [406.4, 558.8], note: 'OSH Park charges by area.' },
  },
];
const LAYERS = 2;

export const DFM_DISCLAIMER =
  'Typical published limits for a standard 2-layer, 1 oz FR-4 board. Always confirm the current specification with the manufacturer. BoardLab never places orders.';
const NOT_CHECKED = [
  'Copper pours: their clearance and narrowest necks (refill zones in KiCad first)',
  'Hole-to-hole and hole-to-copper distances',
  'Solder mask slivers and silkscreen',
  'Text and graphics drawn in copper',
];

const point = node => [Number(node[1]), -Number(node[2])];
const round = (v, places = 4) => Number(v.toFixed(places)) + 0;

function boxOf(shapes) {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { pts, r } of shapes) {
    for (const [x, y] of pts) {
      box[0] = Math.min(box[0], x - r);
      box[1] = Math.min(box[1], y - r);
      box[2] = Math.max(box[2], x + r);
      box[3] = Math.max(box[3], y + r);
    }
  }
  return box;
}

// Pads as KiCad draws them. The inspection holds a coarser outline of rounded
// and custom pads, one drill size for a slot, and no unplated holes.
function kicadPad(pad, origin, turn, ref, tieNets, copperLayers) {
  const at = child(pad, 'at');
  const hole = place({ pts: [at.slice(1, 3).map(Number)] }, origin, turn).pts[0];
  const angle = Number(at[3] ?? 0);
  // Local shapes have Y down, as in the file.
  const put = shape => place(shape, [hole[0], -hole[1]], angle);
  const drill = child(pad, 'drill') ?? [];
  const [w, h = w] = drill.slice(1).map(Number).filter(v => v > 0);
  const [sx, sy] = child(pad, 'size').slice(1, 3).map(Number);
  const [ox, oy] = (child(drill, 'offset') ?? [0, 0, 0]).slice(1, 3).map(Number);
  const kind = pad[3];
  const r = kind === 'circle' || kind === 'oval' ? Math.min(sx, sy) / 2
    : kind === 'roundrect' ? Math.min(sx, sy) * Math.min(0.5, Number(child(pad, 'roundrect_rratio')?.[1] ?? 0.25)) : 0;
  const custom = kind === 'custom';
  const roundAnchor = custom && child(child(pad, 'options') ?? [], 'anchor')?.[1] === 'circle';
  const base = kind === 'circle' ? { pts: [[0, 0]], r: sx / 2 }
    : roundAnchor ? { pts: [[0, 0]], r: sx / 2 }
    : { ...boxShape([-sx / 2 + r, -sy / 2 + r, sx / 2 - r, sy / 2 - r]), r };
  let unread = kind === 'trapezoid' ? 1 : 0;
  const drawn = custom ? (child(pad, 'primitives') ?? []).slice(1).filter(n => Array.isArray(n) && /^gr_/.test(n[0])).flatMap(n => {
    try {
      return [edgeShape(n, CURVE)];
    } catch {
      unread++;
      return [];
    }
  }) : [];
  const shapes = [base, ...drawn].map(s => put({ ...s, pts: s.pts.map(([x, y]) => [x + ox, y + oy]) }));
  const on = child(pad, 'layers')?.slice(1) ?? [];
  const last = copperLayers.length - 1;
  const layers = copperLayers.flatMap((name, i) => (on.includes(name) || on.includes('*.Cu') ||
    (on.includes('F&B.Cu') && (i === 0 || i === last)) ? [i] : []));
  const plated = pad[2] !== 'np_thru_hole';
  const reach = w ? [(w - Math.min(w, h)) / 2, (h - Math.min(w, h)) / 2] : null;
  return {
    kind: 'pad', name: `${ref}${pad[1] ? `.${pad[1]}` : ''}`, ref, pin: pad[1], tieNets, unread, smd: pad[2] === 'smd',
    net: child(pad, 'net')?.at(-1) ?? '', layers, shapes,
    // An unplated hole as large as its pad leaves no copper.
    copper: layers.length > 0 && (plated || Math.min(sx, sy) > Math.min(w, h) + 0.01),
    drill: w ? {
      kind: w !== h ? (plated ? 'slot' : 'npth_slot')
        : !plated ? 'npth' : children(pad, 'property').some(p => p[1] === 'pad_prop_heatsink') ? 'via' : 'pth',
      d: Math.min(w, h), length: Math.max(w, h), axis: put({ pts: [[-reach[0], -reach[1]], [reach[0], reach[1]]] }).pts, plated,
    } : null,
  };
}

// KiCad 9 can give a pad or via another size on the inner layers and the back.
// One pad per layer that differs, each with only its own layers.
function padLayers(pad, names) {
  const stack = children(child(pad, 'padstack') ?? [], 'layer');
  if (!stack.length) return [pad];
  const on = child(pad, 'layers')?.slice(1) ?? [];
  const mine = names.filter((n, i) => on.includes(n) || on.includes('*.Cu') || (on.includes('F&B.Cu') && (i === 0 || i === names.length - 1)));
  const own = new Map(names.slice(1).map((n, i) => [n, stack.find(l => l[1] === n) ?? (i < names.length - 2 && stack.find(l => l[1] === 'Inner'))]));
  const kept = pad.filter(n => !Array.isArray(n) || !['layers', 'padstack'].includes(n[0]));
  const shared = mine.filter(n => !own.get(n));
  return [
    ...(shared.length ? [[...kept, ['layers', ...shared]]] : []),
    ...mine.filter(n => own.get(n)).map(n => {
      const its = own.get(n);
      const has = its.filter(Array.isArray).map(p => p[0]);
      const out = [...kept.filter(p => !Array.isArray(p) || !has.includes(p[0])), ...its.slice(2).filter(p => p[0] !== 'shape' && p[0] !== 'offset'), ['layers', n]];
      out[3] = child(its, 'shape')?.[1] ?? pad[3];
      const offset = child(its, 'offset');
      const drill = child(pad, 'drill');
      if (offset && drill) out[out.findIndex(p => p[0] === 'drill')] = [...drill.filter(p => p[0] !== 'offset'), offset];
      return out;
    }),
  ];
}

function readKicadBoard(boardBytes, inspect) {
  const text = new TextDecoder().decode(boardBytes);
  const names = inspect.layers.map(l => l.name);
  const nets = new Map([['0', '']]);
  const items = [], edges = [], forms = [];
  let unread = 0;
  const addEdge = (node, origin, turn) => {
    try {
      edges.push(...shapeEdges(place(edgeShape(node, CURVE), origin, turn)));
    } catch {
      unread++; // A drawing BoardLab cannot measure.
    }
  };
  for (const [start, end] of topLevelForms(text)) {
    const head = /^\(\s*(\w+)/.exec(text.slice(start, start + 32))?.[1];
    const wanted = ['net', 'segment', 'arc', 'via', 'footprint', 'module'].includes(head) ||
      (DRAWN.test(head) && text.slice(start, end).includes('Edge.Cuts'));
    if (wanted) forms.push([head, parse(text.slice(start, end))]);
  }
  for (const [head, node] of forms) if (head === 'net') nets.set(node[1], node[2] ?? '');
  // KiCad 10 saves the name itself, earlier versions a number.
  const netOf = node => {
    const net = child(node, 'net');
    return net ? net[2] ?? nets.get(net[1]) ?? net[1] : '';
  };
  const viaAt = new Map((inspect.vias ?? []).map(v => [`${v.x_mm.toFixed(3)},${v.y_mm.toFixed(3)}`, v]));
  for (const [head, node] of forms) {
    if (head === 'segment' || head === 'arc') {
      const width = Number(child(node, 'width')?.[1]);
      // A track can also open the solder mask: (layers "F.Cu" "F.Mask").
      const several = child(node, 'layers')?.slice(1);
      const layer = names.indexOf((several ?? [child(node, 'layer')?.[1]]).find(l => names.includes(l)));
      if (!(width > 0) || layer < 0) continue;
      let shape;
      if (head === 'arc') {
        const { pts } = place(drawing(['gr_arc', ...node.slice(1)], CURVE), [0, 0], 0);
        shape = { pts, r: width / 2 };
      } else shape = { pts: [point(child(node, 'start')), point(child(node, 'end'))], r: width / 2 };
      items.push({ kind: 'track', name: 'track', net: netOf(node), layers: [layer], shapes: [shape], width, copper: true, unseen: head === 'arc' || Boolean(several) });
    } else if (head === 'via') {
      const at = point(child(node, 'at'));
      const known = viaAt.get(at.map(v => v.toFixed(3)).join());
      const size = Number(child(node, 'size')?.[1]) || known?.radius_mm * 2;
      const d = Number(child(node, 'drill')?.[1]) || known?.drill_mm;
      if (!(size > 0)) continue;
      const span = (child(node, 'layers') ?? []).slice(1).map(l => names.indexOf(l)).filter(i => i >= 0);
      const [a, b] = span.length ? [Math.min(...span), Math.max(...span)] : [0, names.length - 1];
      const layers = names.map((_, i) => i).filter(i => i >= a && i <= b);
      const stack = children(child(node, 'padstack') ?? [], 'layer');
      const sizes = new Map();
      for (const i of layers) {
        const own = i && (stack.find(l => l[1] === names[i]) ?? (i < names.length - 1 && stack.find(l => l[1] === 'Inner')));
        const v = Number(child(own || [], 'size')?.[1]) || size;
        sizes.set(v, [...(sizes.get(v) ?? []), i]);
      }
      const least = Math.min(...sizes.keys());
      let again = false;
      for (const [v, on] of sizes) {
        items.push({
          kind: 'via', name: 'via', net: netOf(node), layers: on, shapes: [{ pts: [at], r: v / 2 }], copper: true, again,
          blind: layers.length < names.length, drill: d > 0 ? { kind: 'via', d, axis: [at, at], plated: true, size: least } : null,
        });
        again = true;
      }
    } else if (head === 'footprint' || head === 'module') {
      const at = child(node, 'at');
      if (!at) continue;
      const origin = at.slice(1, 3).map(Number), turn = Number(at[3] ?? 0);
      const ref = children(node, 'property').find(n => n[1] === 'Reference')?.[2]
        ?? children(node, 'fp_text').find(n => n[1] === 'reference')?.[2] ?? '';
      const pads = children(node, 'pad');
      // A net tie joins the nets of each group on purpose, and only those.
      const ties = (child(node, 'net_tie_pad_groups') ?? []).slice(1).map(g => g.split(',').map(s => s.trim()));
      const tieNets = pin => {
        const group = ties.find(g => g.includes(pin));
        return group && new Set(pads.filter(p => group.includes(p[1])).map(p => child(p, 'net')?.at(-1) ?? ''));
      };
      for (const n of node) if (Array.isArray(n) && DRAWN.test(n[0]) && isEdge(n)) addEdge(n, origin, turn);
      for (const pad of pads) {
        padLayers(pad, names).forEach((p, i) => items.push({ ...kicadPad(p, origin, turn, ref, tieNets(pad[1]), names), again: i > 0 }));
      }
    } else if (head !== 'net') addEdge(node, [0, 0], 0);
  }
  const { loops, open } = joinLoops(edges);
  return { items, edges, loops, open: open + unread, drills: true };
}

function readInspection(inspect) {
  const nets = new Map((inspect.nets ?? []).map(n => [n.id, n.name]));
  const all = inspect.layers.map((_, i) => i);
  const items = (inspect.pads ?? []).map(p => ({
    kind: 'pad', name: `${p.comp_ref}.${p.pin_name}`, ref: p.comp_ref, pin: p.pin_name,
    net: nets.get(p.net_id) ?? '', layers: p.layers, shapes: [padShape(p)], copper: true, smd: p.is_smd,
  }));
  for (const t of inspect.traces ?? []) {
    for (let i = 1; i < t.pts.length; i++) {
      items.push({
        kind: 'track', name: 'track', net: nets.get(t.net_id) ?? '', layers: [t.layer], width: t.width_mm, copper: true,
        shapes: [trackShape({ from: t.pts[i - 1], to: t.pts[i], width_mm: t.width_mm })],
      });
    }
  }
  for (const v of inspect.vias ?? []) {
    items.push({
      kind: 'via', name: 'via', net: nets.get(v.net_id) ?? '', layers: all, copper: true,
      shapes: [{ pts: [[v.x_mm, v.y_mm]], r: v.radius_mm }],
    });
  }
  // A DSN names its padstacks but not reliably their holes.
  const loops = inspect.outline_mm?.length > 2 ? [inspect.outline_mm] : [];
  return { items, edges: loops.flatMap(pts => shapeEdges({ pts, filled: true })), loops, open: 0, drills: false };
}

const itemGap = (a, b) => {
  let least = Infinity;
  for (const s of a.shapes) for (const t of b.shapes) least = Math.min(least, gap(s, t));
  return Math.max(0, least);
};

// Copper that belongs together, or that a net tie joins on purpose.
function related(a, b) {
  if (a.net && a.net === b.net) return true;
  if (a.tieNets?.has(b.net) || b.tieNets?.has(a.net)) return true;
  return !a.net && !b.net && a.kind === 'pad' && b.kind === 'pad' && a.ref === b.ref && a.pin === b.pin;
}

// Every gap up to 0.5 mm, or else the closest pair on the board.
function clearances(items) {
  const sorted = items.filter(i => i.copper).sort((a, b) => a.box[0] - b.box[0]);
  const found = [];
  let best = null;
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j];
      const reach = Math.max(0.5, best?.v ?? Infinity);
      if (b.box[0] > a.box[2] + reach) break;
      if (b.box[1] > a.box[3] + reach || b.box[3] < a.box[1] - reach) continue;
      if (!(a.mask & b.mask) || related(a, b)) continue;
      const v = itemGap(a, b);
      // Unnamed copper that touches is one conductor.
      if (v <= 0 && !a.net && !b.net) continue;
      if (v <= 0.5) found.push({ v, a, b });
      if (v < (best?.v ?? Infinity)) best = { v, a, b };
    }
  }
  if (found.length) return found.sort((p, q) => p.v - q.v);
  return best ? [best] : [];
}

const segments = ({ pts, filled }) => {
  const list = pts.slice(1).map((p, i) => [pts[i], p]);
  if (filled) list.push([pts.at(-1), pts[0]]);
  return list.length ? list : [[pts[0], pts[0]]];
};

function onto([x, y], [[ax, ay], [bx, by]]) {
  const [dx, dy] = [bx - ax, by - ay];
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return [ax + t * dx, ay + t * dy];
}

// The middle of the narrowest place between two sets of shapes.
function between(from, to) {
  let best = { d: Infinity };
  for (const s of from) {
    for (const t of to) {
      const inner = t.filled && insidePolygon(s.pts[0], t.pts) ? s.pts[0] : s.filled && insidePolygon(t.pts[0], s.pts) ? t.pts[0] : null;
      if (inner && best.d > -s.r - t.r) best = { d: -s.r - t.r, at: inner };
      for (const e of segments(s)) {
        for (const f of segments(t)) {
          const pairs = [...e.map(p => [p, onto(p, f)]), ...f.map(p => [onto(p, e), p])];
          const cross = crossing(e, f);
          if (cross) pairs.push([cross, cross]);
          for (const [p, q] of pairs) {
            const length = Math.hypot(q[0] - p[0], q[1] - p[1]);
            const d = length - s.r - t.r;
            if (d >= best.d) continue;
            // From edge to edge along the line between the centres.
            const k = length ? (s.r + d / 2) / length : 0;
            best = { d, at: [p[0] + k * (q[0] - p[0]), p[1] + k * (q[1] - p[1])] };
          }
        }
      }
    }
  }
  return best.at;
}

function crossing([[ax, ay], [bx, by]], [[cx, cy], [dx, dy]]) {
  const det = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
  if (!det) return null;
  const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / det;
  const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / det;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [ax + t * (bx - ax), ay + t * (by - ay)] : null;
}

// How far a point is inside a pad. Negative outside.
function depth(p, shapes) {
  return Math.max(...shapes.map(s => {
    const d = Math.min(...segments(s).map(([a, b]) => pointToSegment(p, a, b)));
    return s.r + (s.filled && insidePolygon(p, s.pts) ? d : -d);
  }));
}

// The depth changes at most as fast as the point moves, which bounds what lies between two samples.
function annularRing({ drill, shapes }) {
  const [a, b] = drill.axis;
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const at = s => depth([a[0] + (s / (length || 1)) * (b[0] - a[0]), a[1] + (s / (length || 1)) * (b[1] - a[1])], shapes);
  let least = Math.min(at(0), at(length));
  const spans = length ? [[0, at(0), length, at(length)]] : [];
  while (spans.length) {
    const [s, ds, e, de] = spans.pop();
    if ((ds + de - (e - s)) / 2 >= least - 0.001) continue;
    const m = (s + e) / 2, dm = at(m);
    least = Math.min(least, dm);
    spans.push([s, ds, m, dm], [m, dm, e, de]);
  }
  return least - drill.d / 2;
}

function edgeDistances(items, edges, loops) {
  const lines = edges.map(pts => ({ pts, r: 0, box: boxOf([{ pts, r: 0 }]) }));
  const found = [];
  for (const item of items) {
    if (!item.copper) continue;
    let v = Infinity, line = null;
    const [x0, y0, x1, y1] = item.box;
    for (const l of lines) {
      if (Math.hypot(Math.max(0, l.box[0] - x1, x0 - l.box[2]), Math.max(0, l.box[1] - y1, y0 - l.box[3])) >= v) continue;
      const d = Math.min(...item.shapes.map(s => gap(s, l)));
      if (d < v) [v, line] = [d, l];
    }
    // Off the board, or in a cutout: an even number of outlines around it.
    const outside = v > 0 && loops.filter(ring => insidePolygon(item.shapes[0].pts[0], ring)).length % 2 === 0;
    found.push({ v: outside ? 0 : Math.max(0, v), a: item, line, outside });
  }
  return found.sort((p, q) => p.v - q.v);
}

// Why the router's count of open connections may be wrong on this board.
function openDoubt(items, inspect, open) {
  const known = new Set((inspect.nets ?? []).map(n => n.name));
  const pins = new Map();
  for (const { kind, net, again } of items) if (kind === 'pad' && net && !again) pins.set(net, (pins.get(net) ?? 0) + 1);
  if ([...pins].some(([net, n]) => n > 1 && !known.has(net))) return 'BoardLab’s router did not read every net in this file.';
  if (items.some(i => i.blind)) return 'BoardLab’s router reads blind and buried vias as through vias.';
  const curved = new Set(items.filter(i => i.unseen).map(i => i.net));
  return open.some(n => curved.has(n.name)) ? 'BoardLab’s router does not follow every curved or unmasked track.' : '';
}

/** Everything the profiles need, measured once. It does not depend on the manufacturer. */
export function measureDfm({ inspect, boardBytes }) {
  const read = inspect.format === 'kicad_pcb' && boardBytes ? readKicadBoard(boardBytes, inspect) : readInspection(inspect);
  const items = read.items;
  for (const item of items) {
    item.box = boxOf(item.shapes);
    item.mask = item.layers.reduce((m, l) => m | (1 << l), 0);
  }
  const drills = {}, rings = {};
  for (const item of items) {
    if (!item.drill) continue;
    const { kind, plated } = item.drill;
    if (!item.again) (drills[kind] ??= []).push({ v: item.drill.d, a: item });
    if (item.copper) {
      (rings[!plated ? 'npth' : kind === 'via' ? 'via' : 'pth'] ??= []).push({ v: Math.max(0, annularRing(item)), a: item });
    }
  }
  for (const list of [...Object.values(drills), ...Object.values(rings)]) list.sort((p, q) => p.v - q.v);
  const gaps = clearances(items);
  const area = ring => Math.abs(ring.reduce((sum, [x, y], i) => sum + x * ring.at(i - 1)[1] - y * ring.at(i - 1)[0], 0));
  const outline = read.loops.reduce((best, ring) => (!best || area(ring) > area(best) ? ring : best), null);
  const open = (inspect.nets ?? []).filter(n => n.open_connections > 0);
  return {
    inspect,
    hasDrills: read.drills,
    unread: { edges: read.open, pads: items.filter(i => i.unread).length },
    width: items.filter(i => i.kind === 'track' && boxLength(i) > 0).map(a => ({ v: a.width, a })).sort((p, q) => p.v - q.v),
    clearance: { any: gaps, smd: gaps.filter(({ a, b }) => a.smd && b.smd) },
    drills,
    rings,
    edge: outline ? edgeDistances(items, read.edges, read.loops) : null,
    outline: outline ? boxOf([{ pts: outline, r: 0 }]) : null,
    open,
    doubt: read.drills ? openDoubt(items, inspect, open) : '',
  };
}

const boxLength = ({ shapes: [{ pts }] }) => pts.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);

const RANK = { pass: 0, unknown: 1, warn: 2, fail: 3 };
const HOLE = { via: 'Via hole', pth: 'Plated hole', npth: 'Unplated hole', slot: 'Plated slot', npth_slot: 'Unplated slot' };

const atLeast = spec => (spec.limit ? `≥ ${round(spec.limit)} mm` : `≥ ${round(spec.warn)} mm recommended`);

/** At most three decimals, or four when a value just misses its limit. */
export function fmtDfm(mm, against = null) {
  const show = places => String(round(mm, places));
  const short = show(3);
  return `${against !== null && mm < against - EPS && Number(short) >= round(against) ? show(4) : short} mm`;
}

const about = item => {
  const net = item.net ? displayPcbText(item.net) : 'no net';
  return item.kind === 'pad' ? `${item.name} (${net})` : `${item.name} ${net}`;
};

/** Judge sorted measurements by one limit. */
function judge(list, spec) {
  const [worst] = list;
  const below = (v, limit) => v < limit - EPS;
  const warnAt = spec.warn ?? spec.limit * NEAR;
  if (below(worst.v, spec.limit)) return { status: 'fail', found: worst, places: list.filter(m => below(m.v, spec.limit)).length };
  if (below(worst.v, warnAt)) {
    return {
      status: 'warn', found: worst, places: list.filter(m => below(m.v, warnAt)).length,
      why: spec.why ?? 'Within 10% of the limit.',
    };
  }
  const also = spec.also ? list.filter(({ a }) => spec.also.when(a.drill)) : [];
  if (also.length) return { status: 'warn', found: also[0], places: also.length, why: spec.also.why };
  return { status: 'pass', found: worst, places: 0 };
}

// The hole type closest to its own limit speaks for the whole rule.
function judgeKinds(lists, specs) {
  const share = ({ found, spec }) => found.v / (spec.limit || spec.warn);
  return Object.entries(lists).filter(([kind, list]) => list.length && specs[kind]).map(([kind, list]) => ({
    kind, spec: specs[kind], ...judge(list, specs[kind]),
  })).reduce((a, b) => {
    if (!a) return b;
    const order = RANK[b.status] - RANK[a.status] || share(a) - share(b);
    return order > 0 ? b : a;
  }, null);
}

const capsule = (a, b, d) => {
  const reach = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return {
    x_mm: round((a[0] + b[0]) / 2), y_mm: round((a[1] + b[1]) / 2), diameter_mm: round(d),
    slot_length_mm: reach > EPS ? round(reach + d) : null, angle_deg: round((Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI),
  };
};

function placeOf(shapes, layers, inspect, layer) {
  const [first] = shapes;
  const boxes = shapes.map(s => (s.slot_length_mm ?? s.diameter_mm) / 2);
  return {
    location_mm: [round(first.x_mm), round(first.y_mm)],
    layer: layer === undefined ? null : inspect.layers[layer].name,
    spot: {
      shapes, span_mm: Math.max(...boxes) * 2,
      // Turn to the only side that shows it.
      side: layers.includes(0) === layers.includes(inspect.layers.length - 1) ? null : layers.includes(0) ? 'front' : 'back',
    },
  };
}

/** Compare the measurements with one manufacturer. */
export function checkDfm(measured, profileId = DFM_PROFILES[0].id) {
  const profile = DFM_PROFILES.find(p => p.id === profileId);
  if (!profile) throw new Error(`Unknown DFM profile. Choose ${DFM_PROFILES.map(p => p.id).join(', ')}.`);
  const { inspect } = measured;
  const rules = [];
  const add = (id, label, rule) => rules.push({ id, label, places: 0, nets: [], location_mm: null, layer: null, spot: null, ...rule });
  const unmeasured = (id, label, spec, detail, status = 'unknown') => add(id, label, {
    status, measured: status === 'pass' ? 'None' : 'Not measured', limit: atLeast(spec), limit_mm: round(spec.limit), detail,
  });
  // What could not be read may be the tightest place, so it never passes.
  const dimension = (id, label, spec, result, where, detail, missed = '') => {
    const { found, places, why } = result;
    const status = result.status === 'pass' && missed ? 'unknown' : result.status;
    const notes = [missed, why, spec.note, spec.approx].filter(Boolean);
    add(id, label, {
      status, places, detail, note: notes.join(' '), approximate: Boolean(spec.approx),
      measured_mm: round(found.v), limit_mm: round(spec.limit), ...(spec.warn ? { recommended_mm: round(spec.warn) } : {}),
      measured: fmtDfm(found.v, spec.limit), limit: atLeast(spec),
      nets: [...new Set([found.a.net, found.b?.net].filter(Boolean))], ...where,
    });
  };

  if (measured.width.length) {
    const result = judge(measured.width, profile.width);
    const { a } = result.found;
    const pts = a.shapes[0].pts;
    const spots = pts.slice(1).map((p, i) => capsule(pts[i], p, a.width));
    dimension('trace_width', 'Trace width', profile.width, result,
      placeOf([spots[spots.length >> 1]], a.layers, inspect, a.layers[0]), `Net ${displayPcbText(a.net) || 'none'} on ${inspect.layers[a.layers[0]].name}`);
  } else unmeasured('trace_width', 'Trace width', profile.width, 'No tracks on this board yet.', 'pass');

  const padDoubt = measured.unread.pads ? 'Some copper drawn in a pad could not be read.' : '';
  if (measured.clearance.any.length) {
    const result = judgeKinds(measured.clearance, profile.clearance);
    const { a, b, v } = result.found;
    const layers = a.layers.filter(l => b.layers.includes(l));
    const [x, y] = between(a.shapes, b.shapes);
    dimension('clearance', 'Copper spacing', result.spec, result,
      placeOf([capsule([x, y], [x, y], v)], layers, inspect, layers[0]),
      `${about(a)} to ${about(b)}${v ? '' : ': the copper touches'}`, padDoubt);
  } else unmeasured('clearance', 'Copper spacing', profile.clearance.any, padDoubt || 'No two nets share a layer.', padDoubt ? 'unknown' : 'pass');

  for (const [id, label, lists, specs] of [
    ['drill', 'Drill size', measured.drills, profile.drill], ['annular_ring', 'Annular ring', measured.rings, profile.ring],
  ]) {
    const result = judgeKinds(lists, specs);
    if (!result) {
      if (measured.hasDrills) unmeasured(id, label, specs.via, id === 'drill' ? 'No drilled holes on this board.' : 'No plated holes on this board.', 'pass');
      else unmeasured(id, label, specs.via, 'A Specctra DSN lacks reliable hole sizes. Open the KiCad .kicad_pcb.');
      continue;
    }
    const { a } = result.found;
    const what = HOLE[a.drill.kind];
    dimension(id, label, result.spec, result, placeOf([capsule(...a.drill.axis, a.drill.d)], [], inspect),
      `${what} ${a.kind === 'pad' ? a.name : displayPcbText(a.net)}${id === 'drill' ? '' : `, ${fmtDfm(a.drill.d)} hole`}`);
  }

  if (measured.edge?.length) {
    const result = judge(measured.edge, profile.edge);
    const { a, line, outside } = result.found;
    const [x, y] = outside ? a.shapes[0].pts[0] : between(a.shapes, [line]);
    dimension('edge_clearance', 'Copper to edge', profile.edge, result,
      placeOf([capsule([x, y], [x, y], result.found.v)], a.layers, inspect, a.layers.length === 1 ? a.layers[0] : undefined),
      `${about(a)}${outside ? ' is outside the board' : result.found.v ? '' : ' reaches the board edge'}`,
      measured.unread.edges ? 'Some lines in Edge.Cuts do not form a closed outline.' : padDoubt);
  } else unmeasured('edge_clearance', 'Copper to edge', profile.edge, 'No closed board outline in Edge.Cuts.');

  sizeRule(measured, profile, add);

  const count = inspect.layers.length;
  add('layers', 'Copper layers', {
    status: count <= LAYERS ? 'pass' : 'fail', measured: String(count), limit: `≤ ${LAYERS}`, measured_count: count, limit_count: LAYERS,
    detail: count <= LAYERS ? 'Fits the 2-layer service.' : 'These limits are for 2-layer boards. Check the manufacturer’s multilayer specification.',
  });

  const total = inspect.stats?.open_connections ?? measured.open.reduce((sum, n) => sum + n.open_connections, 0);
  const pours = measured.open.length > 0 && measured.open.every(n => n.has_pour);
  const { doubt } = measured;
  const wire = (inspect.ratsnest ?? []).reduce((best, w) => (!best || w.length_mm < best.length_mm ? w : best), null);
  const net = wire && inspect.nets.find(n => n.id === wire.net_id);
  add('unrouted_nets', 'Unrouted nets', {
    status: doubt ? 'unknown' : !total ? 'pass' : pours ? 'warn' : 'fail', measured: String(measured.open.length), limit: '0',
    measured_count: measured.open.length, limit_count: 0, open_connections: total,
    detail: !total ? doubt ? 'No open connections found.' : 'Every net is connected.' : `${total} open connection${total === 1 ? '' : 's'}`,
    note: doubt ? `${doubt} Check this in KiCad.` : pours ? 'Only nets with a copper pour. Refill zones in KiCad to see if they connect.' : '',
    nets: measured.open.slice(0, 20).map(n => n.name),
    ...(wire ? { ...placeOf([capsule(wire.from, wire.to, 0.2)], [], inspect), net: net?.name } : {}),
  });

  const status = rules.reduce((worst, r) => (RANK[r.status] > RANK[worst] ? r.status : worst), 'pass');
  const tally = Object.fromEntries(Object.keys(RANK).map(s => [s, rules.filter(r => r.status === s).length]));
  const { edges, pads } = measured.unread;
  const not_checked = [
    ...(edges ? [`${edges} Edge.Cuts line${edges === 1 ? '' : 's'} that never close${edges === 1 ? 's' : ''} into an outline or cutout`] : []),
    ...(pads ? [`Part of the drawn copper of ${pads} custom pad${pads === 1 ? '' : 's'}`] : []),
    ...NOT_CHECKED,
  ];
  return { profile, status, counts: tally, rules, summary: explain(profile, status, tally), not_checked };
}

function sizeRule({ outline }, { size }, add) {
  const limit = `${size.min.join(' × ')} to ${size.max.join(' × ')} mm`;
  if (!outline) {
    add('board_size', 'Board size', { status: 'unknown', measured: 'Not measured', limit, detail: 'No closed board outline in Edge.Cuts.' });
    return;
  }
  const sides = [outline[2] - outline[0], outline[3] - outline[1]].map(v => round(v, 3));
  // The board may be turned to fit.
  const fits = (inner, outer) => {
    const [a, b] = [inner, outer].map(p => [...p].sort((p, q) => p - q));
    return a[0] <= b[0] + EPS && a[1] <= b[1] + EPS;
  };
  const offer = size.offer && !fits(sides, size.offer);
  const small = size.small && Math.min(...sides) < size.small - EPS;
  const status = !fits(size.min, sides) || !fits(sides, size.max) ? 'fail' : offer || small ? 'warn' : 'pass';
  add('board_size', 'Board size', {
    status, measured: `${sides.map(v => round(v, 2)).join(' × ')} mm`, limit,
    measured_mm: sides, limit_min_mm: size.min, limit_max_mm: size.max, ...(size.offer ? { price_step_mm: size.offer } : {}),
    detail: status === 'fail' ? 'Outside what the manufacturer makes.'
      : offer ? `Larger than ${size.offer.join(' × ')} mm, so it usually costs more.`
      : small ? `A side under ${size.small} mm is beyond the normal process and may need a panel.`
      : size.offer ? `Within the usual ${size.offer.join(' × ')} mm price step.` : 'Within the size limits.',
    note: size.note ?? size.approx, approximate: Boolean(size.approx),
    bounds_mm: outline.map(v => round(v)),
  });
}

function explain({ name }, status, counts) {
  const words = [counts.fail && `${counts.fail} to fix`, counts.warn && `${counts.warn} to review`, counts.unknown && `${counts.unknown} not fully measured`].filter(Boolean);
  return status === 'pass' ? `Within ${name}’s published standard limits.` : `${name}: ${words.join(', ')}.`;
}

/** The MCP reply, shared by the browser tab and headless sessions. */
export function dfmForBoard(args, current, proposal, stale) {
  const target = args.target ?? 'active';
  if (!['active', 'current', 'proposal'].includes(target)) throw new Error('check_dfm target must be "active", "current" or "proposal".');
  if (target === 'proposal' && !proposal) throw new Error('There is no pending routing proposal.');
  if (!current) throw new Error('No PCB is loaded or compiled yet. Call compile_to_pcb or load_board first.');
  const entry = target === 'current' ? current : proposal ?? current;
  const { profile, status, counts, rules, summary, not_checked } = checkDfm(measureDfm(entry), args.profile);
  return {
    target: entry === proposal ? 'proposal' : 'current', revision: current.revision, pcb_stale: Boolean(stale),
    profile: { id: profile.id, label: profile.label, source: profile.source, checked: profile.checked },
    status, summary, counts,
    rules: rules.map(({ spot, bounds_mm, ...rule }) => rule),
    not_checked, disclaimer: DFM_DISCLAIMER,
    available_profiles: DFM_PROFILES.map(p => p.id),
  };
}
