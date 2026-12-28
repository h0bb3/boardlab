// SPDX-License-Identifier: GPL-3.0-only
// DFM preflight: the tightest real dimensions on a PCB, compared with what a
// manufacturer publishes for an ordinary 2-layer board. Coordinates are mm, Y up.
import { viaDrills } from './drills.js';
import { displayPcbText } from './explain.js';
import { gap, insidePolygon, padShape, pointToSegment, trackShape, boxShape } from './geometry.js';
import { drawing, DRAWN, extremes, inked, isEdge, place, shapeEdges } from './hidden.js';
import { child, children, parse, topLevelForms } from './kicad.js';
import { edgeShape, joinLoops } from './stl.js';

const MIL = 0.0254;
const EPS = 1e-9; // Floating-point noise only. KiCad dimensions can differ by 1 nm.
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
        also: {
          when: ({ d, size }) => d <= 0.25 + EPS && size < 0.45 - EPS,
          unknown: ({ d, size }) => d >= 0.2 && d <= 0.25 && !positive(size),
          why: 'JLCPCB charges more for 0.20–0.25 mm holes in vias under 0.45 mm.',
        },
      },
      pth: { limit: 0.15, warn: 0.5, why: 'JLCPCB recommends plated component holes of 0.5 mm or more.' },
      npth: { limit: 0.5 },
      slot: { limit: 0.5, also: { when: shortSlot, why: 'JLCPCB asks for plated slots at least twice as long as wide.' } },
      npth_slot: { limit: 1 },
    },
    ring: {
      via: { limit: 0.05, warn: 0.075, why: 'JLCPCB asks for a via 0.1 mm wider than its hole and prefers 0.15 mm.' },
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
      via: { limit: 0.15, warn: 0.2, why: 'PCBWay charges extra for holes under 0.2 mm.', also: PCBWAY_LARGE },
      pth: { limit: 0.15, warn: 0.2, why: 'PCBWay charges extra for holes under 0.2 mm.', also: PCBWAY_LARGE },
      npth: { limit: 0.15, warn: 0.2, why: 'PCBWay charges extra for holes under 0.2 mm.', also: PCBWAY_LARGE, approx: 'PCBWay gives one drill range and no separate figure for unplated holes.' },
      slot: { limit: 0.5, also: { when: shortSlot, why: 'PCBWay’s normal process needs slots at least twice as long as wide.' }, approx: PCBWAY_SLOTS },
      npth_slot: { limit: 0.8, also: { when: shortSlot, why: 'PCBWay’s normal process needs slots at least twice as long as wide.' }, approx: PCBWAY_SLOTS },
    },
    ring: {
      via: { limit: 0.15 },
      pth: {
        limit: 8 * MIL, warn: 10 * MIL, why: 'PCBWay lists 10 mil around component holes as its normal process.',
        approx: 'PCBWay’s standard table gives 0.15 mm for vias only. Its advanced table calls for special review below 8 mil around component holes at 1 oz.',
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

const point = node => [Number(node?.[1]), -Number(node?.[2])];
const round = (v, places = 4) => Number(v.toFixed(places)) + 0;
const positive = v => Number.isFinite(v) && v > 0;
const validPoint = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
const validShape = s => s.pts.length >= (s.filled ? 3 : 1) && s.pts.every(validPoint) && Number.isFinite(s.r) && s.r >= 0;

// An invalid width may also hide the closest pair and the copper nearest an edge.
// Retain the good measurements so a known violation still takes precedence.
const TRACKS = 'Some tracks could not be measured.';
const PADS = 'Some pad shapes or copper layers could not be read.';
const VIAS = 'Some via sizes or layers could not be read.';
const HOLES = 'Some drilled holes or slots have missing or invalid dimensions.';
const OUTLINE = 'Edge.Cuts does not give one complete board outline with closed cutouts.';
const LAYER_TABLE = 'The copper layer list is missing or incomplete.';
const CONNECTIONS = 'The connection counts are missing or inconsistent.';

export function boxOf(shapes) {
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
function kicadPad(pad, origin, turn, ref, tie, copperLayers, missing) {
  const at = child(pad, 'at');
  const hole = place({ pts: [(at ?? []).slice(1, 3).map(Number)] }, origin, turn).pts[0];
  const angle = Number(at?.[3] ?? 0);
  // Local shapes have Y down, as in the file.
  const put = shape => place(shape, [hole[0], -hole[1]], angle);
  const drill = child(pad, 'drill') ?? [];
  const oval = drill[1] === 'oval';
  const dimensions = drill.slice(oval ? 2 : 1).filter(n => !Array.isArray(n)).map(Number);
  const drilled = drill.length > 0 || pad[2] === 'thru_hole' || pad[2] === 'np_thru_hole';
  const validDrill = dimensions.length === (oval ? 2 : 1) && dimensions.every(positive) && validPoint(hole) && Number.isFinite(angle);
  if (drilled && !validDrill) missing.drill = HOLES;
  const [w, h = w] = validDrill ? dimensions : [];
  const [sx, sy] = (child(pad, 'size') ?? []).slice(1, 3).map(Number);
  const [ox, oy] = (child(drill, 'offset') ?? [0, 0, 0]).slice(1, 3).map(Number);
  const kind = pad[3];
  const ratio = Number(child(pad, 'roundrect_rratio')?.[1]);
  const r = kind === 'circle' || kind === 'oval' ? Math.min(sx, sy) / 2
    : kind === 'roundrect' ? Math.min(sx, sy) * ratio : 0;
  const custom = kind === 'custom';
  const roundAnchor = custom && child(child(pad, 'options') ?? [], 'anchor')?.[1] === 'circle';
  const base = kind === 'circle' || roundAnchor ? { pts: [[0, 0]], r: sx / 2 }
    : { ...boxShape([-sx / 2 + r, -sy / 2 + r, sx / 2 - r, sy / 2 - r]), r };
  const primitives = (child(pad, 'primitives') ?? []).slice(1);
  let unread = !positive(sx) || !positive(sy) || !['rect', 'circle', 'oval', 'roundrect', 'custom'].includes(kind) ||
    (kind === 'circle' && sx !== sy) || (kind === 'roundrect' && (ratio > 0.5 || Boolean(child(pad, 'chamfer')))) ||
    (custom && !primitives.length);
  const drawn = custom ? primitives.flatMap(n => {
    try {
      if (Array.isArray(n) && DRAWN.test(n[0])) return [inked(n, CURVE)];
    } catch { /* Incomplete primitive. */ }
    unread = true;
    return [];
  }) : [];
  const shapes = [base, ...drawn].map(s => put({ ...s, pts: s.pts.map(([x, y]) => [x + ox, y + oy]) }));
  const on = child(pad, 'layers')?.slice(1) ?? [];
  const last = copperLayers.length - 1;
  const layers = copperLayers.flatMap((name, i) => (on.includes(name) || on.includes('*.Cu') ||
    (on.includes('F&B.Cu') && (i === 0 || i === last)) ? [i] : []));
  const plated = pad[2] !== 'np_thru_hole';
  // Only a concentric, fully drilled-out NPTH land leaves no copper. Even
  // a few micrometres of annular ring are subject to JLCPCB's recommendation.
  const bare = !plated && ox === 0 && oy === 0 && sx <= w && sy <= h && (kind === 'circle' || kind === 'oval');
  const pasteOnly = pad[2] === 'smd' && on.length && on.every(l => /\.(Paste|Mask)$/.test(l));
  if (!bare && !pasteOnly && (!layers.length || !shapes.every(validShape) ||
      !['smd', 'connect', 'thru_hole', 'np_thru_hole'].includes(pad[2]))) unread = true;
  if (unread) {
    missing.copper = PADS;
    if (drilled) missing.ring = PADS;
  }
  const reach = w ? [(w - Math.min(w, h)) / 2, (h - Math.min(w, h)) / 2] : null;
  return {
    kind: 'pad', node: pad, name: `${ref}${pad[1] ? `.${pad[1]}` : ''}`, ref, pin: pad[1], tie, unread, smd: pad[2] === 'smd',
    layers, shapes, copper: !unread && !bare && layers.length > 0,
    drill: w ? {
      kind: w !== h ? (plated ? 'slot' : 'npth_slot')
        : !plated ? 'npth' : children(pad, 'property').some(p => p[1] === 'pad_prop_heatsink') ? 'via' : 'pth',
      d: Math.min(w, h), length: Math.max(w, h), size: Math.min(sx, sy),
      axis: put({ pts: [[-reach[0], -reach[1]], [reach[0], reach[1]]] }).pts, plated,
    } : null,
  };
}

// KiCad 9 can give a pad or via another size on the inner layers and the back.
// One pad per layer that differs, each with only its own layers.
function padLayers(pad, names, stack) {
  if (!stack.length) return [pad];
  const on = child(pad, 'layers')?.slice(1) ?? [];
  const mine = names.filter((n, i) => on.includes(n) || on.includes('*.Cu') || (on.includes('F&B.Cu') && (i === 0 || i === names.length - 1)));
  if (!mine.length) return [pad];
  const own = new Map(names.map((n, i) => [n, stack.find(l => l[1] === n) ?? (i > 0 && i < names.length - 1 && stack.find(l => l[1] === 'Inner'))]));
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
      // As KiCad reads it: a layer has its own offset, or none.
      if (drill) out[out.findIndex(p => p[0] === 'drill')] = [...drill.filter(p => p[0] !== 'offset'), ...(offset ? [offset] : [])];
      return out;
    }),
  ];
}

function readKicadBoard(text, names) {
  const nets = new Map([['0', '']]);
  const items = [], edges = [], forms = [], reaches = [], footprints = [];
  let viaSizes = null, viaCount = 0;
  const missing = {};
  let unread = 0;
  const addEdge = (node, origin, turn) => {
    try {
      const shape = place(edgeShape(node, CURVE), origin, turn);
      if (validShape(shape) && shape.pts.length > 1) {
        edges.push(...shapeEdges(shape));
        // The panel plan needs the true size, not that of a curve's straight pieces.
        reaches.push(...extremes(node, origin, turn));
      } else unread++;
    } catch {
      unread++; // A drawing BoardLab cannot measure.
    }
  };
  let last = 0;
  for (const [start, end] of topLevelForms(text)) {
    last = end;
    const head = /^\(\s*(\w+)/.exec(text.slice(start, start + 32))?.[1];
    const wanted = ['layers', 'net', 'segment', 'arc', 'via', 'footprint', 'module'].includes(head) ||
      (/^gr_/.test(head) && text.slice(start, end).includes('Edge.Cuts'));
    if (wanted) forms.push([head, parse(text.slice(start, end))]);
  }
  // The router supplies F.Cu and B.Cu when no layers were declared. It also
  // accepts aliases, which may be the only layer names used by the tracks.
  const table = forms.find(([head]) => head === 'layers')?.[1] ?? [];
  const copper = table.slice(1).filter(l => /\.Cu$/.test(l[1]) || /^(signal|power|mixed)$/i.test(l[2]));
  if (!copper.length || copper.length !== names.length || copper.some((l, i) => l[1] !== names[i] || !l[2])) missing.layers = LAYER_TABLE;
  const aliases = new Map(copper.filter(l => l[3]).map(l => [l[3], l[1]]));
  const canonical = l => aliases.get(l) ?? l;
  const stackLayers = (node, why) => {
    const stack = children(child(node, 'padstack') ?? [], 'layer');
    for (const layer of stack) {
      layer[1] = canonical(layer[1]);
      if (layer[1] !== 'Inner' && !names.includes(layer[1])) {
        missing.copper = why;
        if (child(node, 'drill')) missing.ring = why;
      }
    }
    return stack;
  };
  for (const [head, node] of forms) if (head === 'net') nets.set(node[1], node[2] ?? '');
  // KiCad 10 saves the name itself, earlier versions a number.
  const netOf = node => {
    const net = child(node, 'net');
    return net ? net[2] ?? nets.get(net[1]) ?? net[1] : '';
  };
  for (const [head, node] of forms) {
    if (head === 'segment' || head === 'arc') {
      const width = Number(child(node, 'width')?.[1]);
      // A track can also open the solder mask: (layers "F.Cu" "F.Mask").
      const several = child(node, 'layers')?.slice(1);
      const on = (several ?? [child(node, 'layer')?.[1]]).map(canonical).filter(l => !/\.Mask$/.test(l));
      const layer = names.indexOf(on[0]);
      let shape;
      if (head === 'arc') {
        if (['start', 'mid', 'end'].every(key => validPoint(point(child(node, key))))) {
          shape = place(drawing(['gr_arc', ...node.slice(1)], CURVE), [0, 0], 0);
        }
      } else shape = { pts: [point(child(node, 'start')), point(child(node, 'end'))], r: width / 2 };
      if (!positive(width) || layer < 0 || on.length !== 1 || !shape || !validShape(shape)) {
        missing.tracks = TRACKS;
        continue;
      }
      items.push({ kind: 'track', name: 'track', net: netOf(node), layers: [layer], shapes: [shape], width, copper: true });
    } else if (head === 'via') {
      const at = point(child(node, 'at'));
      // Inspection uses the net class defaults for omitted or unreadable sizes.
      const size = Number(child(node, 'size')?.[1]);
      const d = Number(child(node, 'drill')?.[1]) || (viaSizes ??= viaDrills(text))[viaCount];
      viaCount++;
      if (!positive(d) || !validPoint(at)) missing.drill = HOLES;
      const span = (child(node, 'layers') ?? []).slice(1).map(l => names.indexOf(canonical(l)));
      const [a, b] = [Math.min(...span), Math.max(...span)];
      if (!validPoint(at) || !positive(size) || span.length !== 2 || a < 0 || a === b) {
        missing.copper = missing.ring = VIAS;
        if (positive(d) && validPoint(at)) {
          items.push({ kind: 'via', name: 'via', net: netOf(node), layers: [], shapes: [], copper: false,
            drill: { kind: 'via', d, axis: [at, at], plated: true } });
        }
        continue;
      }
      const layers = names.map((_, i) => i).filter(i => i >= a && i <= b);
      const stack = stackLayers(node, VIAS);
      const sizes = new Map();
      for (const i of layers) {
        const own = stack.find(l => l[1] === names[i]) ?? (i > 0 && i < names.length - 1 && stack.find(l => l[1] === 'Inner'));
        const v = own ? Number(child(own, 'size')?.[1]) : size;
        if (!positive(v)) {
          missing.copper = missing.ring = VIAS;
          continue;
        }
        sizes.set(v, [...(sizes.get(v) ?? []), i]);
      }
      const least = Math.min(...sizes.keys());
      if (!sizes.size) missing.drill = VIAS;
      let again = false;
      for (const [v, on] of sizes) {
        items.push({
          kind: 'via', node, name: 'via', net: netOf(node), layers: on, shapes: [{ pts: [at], r: v / 2 }], copper: true, again,
          blind: layers.length < names.length || ['blind', 'buried', 'micro'].includes(node[1]),
          drill: positive(d) ? { kind: 'via', d, axis: [at, at], plated: true, size: least } : null,
        });
        again = true;
      }
    } else if (head === 'footprint' || head === 'module') {
      const at = child(node, 'at');
      if (!validPoint(point(at)) || !Number.isFinite(Number(at[3] ?? 0))) {
        if (children(node, 'pad').length) missing.copper = missing.drill = missing.ring = 'A footprint has no readable position.';
        if (node.some(n => Array.isArray(n) && isEdge(n))) unread++;
        continue;
      }
      const origin = at.slice(1, 3).map(Number), turn = Number(at[3] ?? 0);
      const ref = children(node, 'property').find(n => n[1] === 'Reference')?.[2]
        ?? children(node, 'fp_text').find(n => n[1] === 'reference')?.[2] ?? '';
      const pads = children(node, 'pad');
      footprints.push({ node, origin, turn });
      // A net tie joins the nets of each group on purpose, and only those.
      const ties = (child(node, 'net_tie_pad_groups') ?? []).slice(1).map(g => g.split(',').map(s => s.trim()));
      for (const n of node) if (Array.isArray(n) && isEdge(n)) addEdge(n, origin, turn);
      for (const pad of pads) {
        const tie = ties.find(g => g.includes(pad[1]));
        const on = child(pad, 'layers');
        if (on) for (let i = 1; i < on.length; i++) {
          on[i] = canonical(on[i]);
          if (/\.Cu$/.test(on[i]) && !names.includes(on[i]) && !['*.Cu', 'F&B.Cu'].includes(on[i])) {
            missing.copper = PADS;
            if (child(pad, 'drill')) missing.ring = PADS;
          }
        }
        const lands = padLayers(pad, names, stackLayers(pad, PADS)).map((p, i) => ({
          ...kicadPad(p, origin, turn, ref, tie, names, missing), net: netOf(pad), again: i > 0, footprint: node,
        }));
        // A thermal via drawn as a pad has one hole but can have different
        // land diameters. Use the smallest for JLCPCB's surcharge too.
        if (lands[0].drill?.kind === 'via') lands[0].drill.size = Math.min(...lands.map(l => l.drill?.size));
        items.push(...lands);
      }
    } else if (isEdge(node)) addEdge(node, [0, 0], 0);
  }
  const { loops, open } = joinLoops(edges);
  // The STL joiner can bridge a 0.01 mm break. DFM needs two ends at
  // each vertex at the file's nanometre precision, including cutouts.
  const ends = new Map();
  for (const edge of edges) for (const p of edge) {
    const key = p.map(v => Math.round(v * 1e6)).join();
    ends.set(key, (ends.get(key) ?? 0) + 1);
  }
  if (open || unread || [...ends.values()].some(n => n !== 2)) missing.outline = OUTLINE;
  // topLevelForms only yields complete forms. A truncated final item could
  // otherwise leave a perfectly plausible report on the rest of the board.
  if (!/^\s*\(\s*kicad_pcb\b/.test(text) || text.slice(last).trim() !== ')') {
    missing.layers = missing.outline = missing.tracks = missing.drill = 'The KiCad board file is missing or incomplete.';
  }
  return { items, edges, loops, reaches, open: open + unread, missing, canonical, netOf, footprints };
}

const dsnNumber = v => typeof v === 'string' && v !== '' && Number.isFinite(Number(v));
const dsnPath = values => values.length >= 5 && values.length % 2 === 1 && values.every(dsnNumber) && positive(Number(values[0]));

// Inspection only retains the first shape of a multilayer pad. Check the
// other layers before using it for spacing and connectivity on both faces.
function readableStack(stack, names) {
  const shapes = children(stack, 'shape').map(s => s[1]);
  if (!shapes.length || !shapes.every(Array.isArray)) return false;
  const [kind, , ...values] = shapes[0];
  if (!values.every(dsnNumber) || shapes.some(([type, layer, ...dims]) => type !== kind ||
    (!names.includes(layer) && layer !== 'signal') || dims.length !== values.length ||
    dims.some((v, i) => !dsnNumber(v) || Number(v) !== Number(values[i])))) return false;
  if (kind === 'circle' || kind === 'circ') return [1, 3].includes(values.length) && positive(Number(values[0]));
  if (kind === 'rect') return values.length === 4;
  if (kind === 'polygon') return values.length >= 7 && values.length % 2 === 1 && Number(values[0]) === 0;
  return (kind === 'path' || kind === 'polyline_path') && dsnPath(values);
}

// The DSN loader may skip a path, substitute a width or via, or invent an
// outline. Check the original forms, but keep measuring the active inspection
// since a routing proposal has new traces in a separate Specctra session.
function checkDsnSource(text, names, missing) {
  text = text.replace(/\(string_quote\s+"\s*\)/i, '');
  const forms = {};
  let last = 0;
  for (const [start, end] of topLevelForms(text)) {
    last = end;
    const head = /^\(\s*(structure|wiring|library|placement|resolution|unit)\b/i.exec(text.slice(start, start + 32))?.[1];
    if (head) forms[head.toLowerCase()] = parse(text.slice(start, end));
  }
  const { structure = [], library = [], placement = [], wiring = [], resolution, unit } = forms;
  const layers = children(structure, 'layer');
  if (layers.length !== names.length || layers.some((l, i) => l[1] !== names[i])) missing.layers = LAYER_TABLE;
  if (!/^\s*\(\s*pcb\s/i.test(text) || text.slice(last).trim() !== ')' || !library.length || !structure.length) {
    missing.layers = missing.outline = missing.tracks = 'The Specctra board file is missing or incomplete.';
    return false;
  }
  const units = /^(um|mm|cm|mil|inch|in)$/i;
  if (!units.test((unit ?? resolution)?.[1]) || (resolution && (!units.test(resolution[1]) || !positive(Number(resolution[2]))))) {
    missing.outline = missing.tracks = 'The Specctra units or resolution could not be verified.';
    return false;
  }
  const stacks = new Set(children(library, 'padstack').filter(s => readableStack(s, names)).map(s => s[1]));
  const images = new Map(children(library, 'image').map(image => [image[1], children(image, 'pin')]));
  for (const component of children(placement, 'component')) {
    const pins = images.get(component[1]);
    if (!pins || pins.some(p => !stacks.has(p[1]) || !dsnNumber(p.at(-2)) || !dsnNumber(p.at(-1)) ||
        (Array.isArray(p[2]) ? p.length !== 6 || p[2][0] !== 'rotate' || !dsnNumber(p[2][1]) : p.length !== 5))) missing.copper = PADS;
    for (const p of children(component, 'place')) {
      if (!dsnNumber(p[2]) || !dsnNumber(p[3]) || !dsnNumber(p[5])) missing.copper = PADS;
    }
  }
  for (const wire of children(wiring, 'wire')) {
    const path = child(wire, 'path') ?? child(wire, 'polyline_path');
    if (!path || !names.includes(path[1]) || !dsnPath(path.slice(2))) missing.tracks = TRACKS;
  }
  for (const via of children(wiring, 'via')) {
    if (!stacks.has(via[1]) || !dsnNumber(via[2]) || !dsnNumber(via[3])) missing.copper = VIAS;
  }
  const boundaries = children(structure, 'boundary').flatMap(n => n.slice(1));
  const [shape] = boundaries;
  if (boundaries.length !== 1 || !Array.isArray(shape) || !/^pcb$/i.test(shape[1])) return false;
  const [kind, , ...values] = shape;
  if (!values.every(dsnNumber)) return false;
  if (kind === 'rect') return values.length === 4;
  if (kind === 'polygon') return values.length >= 7 && values.length % 2 === 1;
  return (kind === 'path' || kind === 'polyline_path') && values.length >= 9 && values.length % 2 === 1 &&
    Number(values[1]) === Number(values.at(-2)) && Number(values[2]) === Number(values.at(-1));
}

function readInspection(inspect, text, names) {
  const nets = new Map((inspect.nets ?? []).map(n => [n.id, n.name]));
  const all = names.map((_, i) => i);
  const items = [];
  const missing = { drill: 'A Specctra DSN lacks reliable hole sizes. Open the KiCad .kicad_pcb.' };
  const netOf = item => {
    if (item.net_id && !nets.get(item.net_id)) missing.spacing = 'Some copper could not be matched to a net.';
    return nets.get(item.net_id) ?? '';
  };
  const incomplete = (list, total) => !Array.isArray(list) || list.length !== total;
  if (incomplete(inspect.pads, inspect.stats?.total_pins)) missing.copper = PADS;
  if (incomplete(inspect.traces, inspect.stats?.total_traces)) missing.tracks = TRACKS;
  if (incomplete(inspect.vias, inspect.stats?.total_vias)) missing.copper = VIAS;
  for (const p of inspect.pads ?? []) {
    let shape;
    try {
      if (['circle', 'oval', 'path', 'poly', 'rect'].includes(p.shape?.kind)) shape = padShape(p);
    } catch { /* Missing points. */ }
    if (!shape || !validShape(shape) || (!shape.filled && !positive(shape.r)) || !validPoint([p.x_mm, p.y_mm]) ||
        !Array.isArray(p.layers) || !p.layers.length || !p.layers.every(i => all.includes(i))) {
      missing.copper = PADS;
      continue;
    }
    items.push({ kind: 'pad', name: `${p.comp_ref}.${p.pin_name}`, ref: p.comp_ref, pin: p.pin_name,
      net: netOf(p), layers: p.layers, shapes: [shape], copper: true, smd: p.is_smd });
  }
  for (const t of inspect.traces ?? []) {
    if (!positive(t?.width_mm) || !all.includes(t.layer) || !Array.isArray(t.pts) || t.pts.length < 2 || !t.pts.every(validPoint)) {
      missing.tracks = TRACKS;
      continue;
    }
    for (let i = 1; i < t.pts.length; i++) {
      items.push({
        kind: 'track', name: 'track', net: netOf(t), layers: [t.layer], width: t.width_mm, copper: true,
        shapes: [trackShape({ from: t.pts[i - 1], to: t.pts[i], width_mm: t.width_mm })],
      });
    }
  }
  for (const v of inspect.vias ?? []) {
    if (!positive(v?.radius_mm) || !validPoint([v.x_mm, v.y_mm])) {
      missing.copper = VIAS;
      continue;
    }
    items.push({
      kind: 'via', name: 'via', net: netOf(v), copper: true,
      layers: all.filter(l => l >= (v.from_layer ?? 0) && l <= (v.to_layer ?? all.length - 1)),
      shapes: [{ pts: [[v.x_mm, v.y_mm]], r: v.radius_mm }],
    });
  }
  const pts = inspect.outline_mm;
  const loops = checkDsnSource(text, names, missing) && Array.isArray(pts) && pts.length > 2 && pts.every(validPoint) ? [pts] : [];
  if (!loops.length) missing.outline ??= 'No reliable closed PCB boundary in the DSN.';
  return { items, edges: loops.flatMap(pts => shapeEdges({ pts, filled: true })), loops, open: 0, missing };
}

const itemGap = (a, b) => {
  let least = Infinity;
  for (const s of a.shapes) for (const t of b.shapes) least = Math.min(least, gap(s, t));
  return Math.max(0, least);
};

// Copper that belongs together, or that a net tie joins on purpose.
function related(a, b) {
  if (a.net && a.net === b.net) return true;
  if (a.tie && a.tie === b.tie) return true;
  return !a.net && !b.net && a.kind === 'pad' && b.kind === 'pad' && a.ref && a.pin && a.ref === b.ref && a.pin === b.pin;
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

// The router can join the bounding octagons of two round pads across a
// real gap. Before accepting zero opens, check for a path through measured
// copper on shared layers. A plated barrel joins its own padstack entries.
function pinsJoined(items, pins) {
  const copper = items.filter(i => i.copper && pins.get(i.net) > 1);
  const parent = new Map();
  function root(i) {
    while (parent.has(i)) {
      const p = parent.get(i);
      if (parent.has(p)) parent.set(i, parent.get(p));
      i = p;
    }
    return i;
  }
  for (let i = 1; i < copper.length; i++) {
    if (copper[i].again && copper[i].drill?.plated) parent.set(copper[i], copper[i - 1]);
  }
  copper.sort((a, b) => a.box[0] - b.box[0]);
  for (let i = 0; i < copper.length; i++) {
    const a = copper[i];
    for (let j = i + 1; j < copper.length; j++) {
      const b = copper[j];
      if (b.box[0] > a.box[2] + EPS) break;
      if (a.net !== b.net || !(a.mask & b.mask) || b.box[1] > a.box[3] + EPS || b.box[3] < a.box[1] - EPS) continue;
      const left = root(a), right = root(b);
      if (left !== right && itemGap(a, b) <= EPS) parent.set(right, left);
    }
  }
  const first = new Map();
  for (const pad of copper) {
    if (pad.kind !== 'pad') continue;
    const piece = root(pad);
    if (first.has(pad.net) && first.get(pad.net) !== piece) return false;
    first.set(pad.net, piece);
  }
  return true;
}

// Why the router's count of open connections may be wrong on this board.
function openDoubt(items, inspect, open) {
  const { nets, stats } = inspect;
  if (!nets?.length || nets.length !== stats?.total_nets ||
    nets.some(n => !Number.isInteger(n.open_connections) || n.open_connections < 0) ||
    open.reduce((sum, n) => sum + n.open_connections, 0) !== stats.open_connections ||
    (inspect.ratsnest && inspect.ratsnest.length !== stats.open_connections)) return CONNECTIONS;
  const known = new Map(nets.map(n => [n.name, n.pin_count]));
  const pins = new Map();
  for (const { kind, net, again } of items) if (kind === 'pad' && net && !again) pins.set(net, (pins.get(net) ?? 0) + 1);
  if ([...pins].some(([net, n]) => known.get(net) !== n) || nets.some(n => (pins.get(n.name) ?? 0) !== n.pin_count)) {
    return 'BoardLab’s router could not match every pin to its net.';
  }
  if (items.some(i => i.blind)) return 'BoardLab’s router reads blind and buried vias as through vias.';
  return !open.length && !pinsJoined(items, pins) ? 'The measured copper does not confirm a path between every connected pair of pins.' : '';
}

// Contours that cross themselves, like a bow tie, or each other enclose no single board.
function cross(rings) {
  const edges = rings.flatMap(ring => ring.map((b, i) => [ring.at(i - 1), b])).sort((p, q) => Math.min(p[0][0], p[1][0]) - Math.min(q[0][0], q[1][0]));
  // The distance of p from the line through a and b, signed by side.
  const off = ([a, b], p) => ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / (Math.hypot(b[0] - a[0], b[1] - a[1]) || 1);
  const apart = (e, f) => { const [s, t] = f.map(p => off(e, p)); return (s > 1e-3 && t < -1e-3) || (s < -1e-3 && t > 1e-3); };
  return edges.some((e, i) => {
    const end = Math.max(e[0][0], e[1][0]);
    for (let j = i + 1; j < edges.length && Math.min(edges[j][0][0], edges[j][1][0]) <= end; j++) {
      if (apart(e, edges[j]) && apart(edges[j], e)) return true;
    }
    return false;
  });
}

/** The copper, holes and Edge.Cuts of a board, the outermost loop and its box, and what could not be read. */
export function readBoard({ inspect, boardBytes }) {
  const names = (inspect.layers ?? []).map(l => l?.name);
  const text = boardBytes ? new TextDecoder().decode(boardBytes) : '';
  const read = inspect.format === 'dsn' ? readInspection(inspect, text, names) : readKicadBoard(text, names);
  const { missing } = read;
  if (!names.length || names.some(n => !n) || new Set(names).size !== names.length) missing.layers = LAYER_TABLE;
  const area = ring => Math.abs(ring.reduce((sum, [x, y], i) => sum + x * ring.at(i - 1)[1] - y * ring.at(i - 1)[0], 0));
  const contour = read.loops.reduce((best, ring) => (!best || area(ring) > area(best) ? ring : best), null);
  const cutouts = read.loops.filter(loop => loop !== contour), boxes = cutouts.map(pts => boxOf([{ pts, r: 0 }]));
  const apart = (a, b) => a[0] > b[2] || b[0] > a[2] || a[1] > b[3] || b[1] > a[3];
  // A cutout in a cutout, or the same one twice, is no hole in the board either.
  const nested = cutouts.some((a, i) => cutouts.some((b, j) => i !== j && !apart(boxes[i], boxes[j]) && (a.flatMap((p, k) => [p, p.map((v, n) => (v + a.at(k - 1)[n]) / 2)]).some(p => insidePolygon(p, b) && segments({ pts: b, filled: true }).every(([s, t]) => pointToSegment(p, s, t) > 1e-3)) || boxes[i].every((v, k) => Math.abs(v - boxes[j][k]) < 1e-3))));
  if (contour && (cross(read.loops) || nested || cutouts.some(loop => !loop.every(p => insidePolygon(p, contour))))) missing.outline = OUTLINE;
  return { ...read, contour, outline: contour ? boxOf([{ pts: contour, r: 0 }]) : null };
}

/** Everything the profiles need, measured once. It does not depend on the manufacturer. */
export function measureDfm({ inspect, boardBytes }) {
  const read = readBoard({ inspect, boardBytes });
  const { items, missing, outline } = read;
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
  const open = (inspect.nets ?? []).filter(n => n.open_connections > 0);
  return {
    inspect,
    missing,
    unread: { edges: read.open, pads: items.filter(i => i.unread).length },
    width: items.filter(i => i.kind === 'track' && boxLength(i) > 0).map(a => ({ v: a.width, a })).sort((p, q) => p.v - q.v),
    clearance: { any: gaps, smd: gaps.filter(({ a, b }) => a.smd && b.smd) },
    drills,
    rings,
    edge: outline ? edgeDistances(items, read.edges, read.loops) : null,
    outline,
    open,
    doubt: missing.layers || missing.tracks || missing.copper || missing.spacing || openDoubt(items, inspect, open),
  };
}

const boxLength = ({ shapes: [{ pts }] }) => pts.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);

const RANK = { pass: 0, unknown: 1, warn: 2, fail: 3 };
const HOLE = { via: 'Via hole', pth: 'Plated hole', npth: 'Unplated hole', slot: 'Plated slot', npth_slot: 'Unplated slot' };

const atLeast = spec => (spec.limit ? `≥ ${round(spec.limit)} mm` : `≥ ${round(spec.warn)} mm recommended`);

/** Keep enough decimals to distinguish a near miss from the limit. */
export function fmtDfm(mm, against = null) {
  const show = places => String(round(mm, places));
  const short = show(3);
  return `${against !== null && mm < against - EPS && Number(short) >= round(against) ? show(6) : short} mm`;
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
  const { inspect, missing } = measured;
  const tracks = missing.tracks || missing.layers;
  const copper = tracks || missing.copper;
  const spacing = copper || missing.spacing;
  const surcharge = measured.drills.via?.some(({ a }) => profile.drill.via.also?.unknown?.(a.drill));
  const drill = missing.drill || (surcharge ? 'The via diameter needed to check the surcharge is missing.' : '');
  const ring = missing.drill || missing.ring || missing.layers;
  const rules = [];
  const add = (id, label, rule) => rules.push({ id, label, places: 0, nets: [], location_mm: null, layer: null, spot: null, ...rule });
  const unmeasured = (id, label, spec, detail) => add(id, label, {
    status: 'unknown', measured: 'Not measured', limit: atLeast(spec), limit_mm: round(spec.limit), detail,
  });
  // What could not be read may be the tightest place, so it never passes.
  const dimension = (id, label, spec, result, where, detail, missed = '') => {
    const { found, places, why } = result;
    const status = missed && result.status !== 'fail' ? 'unknown' : result.status;
    const notes = [missed, why, spec.note, spec.approx].filter(Boolean);
    add(id, label, {
      status, places, detail, note: notes.join(' '), approximate: Boolean(spec.approx),
      measured_mm: round(found.v, 6), limit_mm: round(spec.limit), ...(spec.warn ? { recommended_mm: round(spec.warn) } : {}),
      measured: fmtDfm(found.v, result.status === 'warn' ? spec.warn ?? spec.limit * NEAR : spec.limit), limit: atLeast(spec),
      nets: [...new Set([found.a.net, found.b?.net].filter(Boolean))], ...where,
    });
  };

  if (measured.width.length) {
    const result = judge(measured.width, profile.width);
    const { a } = result.found;
    const pts = a.shapes[0].pts;
    const spots = pts.slice(1).map((p, i) => capsule(pts[i], p, a.width));
    dimension('trace_width', 'Trace width', profile.width, result,
      placeOf([spots[spots.length >> 1]], a.layers, inspect, a.layers[0]), `Net ${displayPcbText(a.net) || 'none'} on ${inspect.layers[a.layers[0]].name}`, tracks);
  } else unmeasured('trace_width', 'Trace width', profile.width, tracks || 'No tracks on this board yet.');

  if (measured.clearance.any.length) {
    const result = judgeKinds(measured.clearance, profile.clearance);
    const { a, b, v } = result.found;
    const layers = a.layers.filter(l => b.layers.includes(l));
    const [x, y] = between(a.shapes, b.shapes);
    dimension('clearance', 'Copper spacing', result.spec, result,
      placeOf([capsule([x, y], [x, y], v)], layers, inspect, layers[0]),
      `${about(a)} to ${about(b)}${v ? '' : ': the copper touches'}`, spacing);
  } else unmeasured('clearance', 'Copper spacing', profile.clearance.any, spacing || 'No two nets share a layer.');

  for (const [id, label, lists, specs, missed] of [
    ['drill', 'Drill size', measured.drills, profile.drill, drill],
    ['annular_ring', 'Annular ring', measured.rings, profile.ring, ring],
  ]) {
    const result = judgeKinds(lists, specs);
    if (!result) {
      unmeasured(id, label, specs.via, missed || (id === 'drill' ? 'No drilled holes on this board.' : 'No applicable annular rings on this board.'));
      continue;
    }
    const { a } = result.found;
    const what = HOLE[a.drill.kind];
    dimension(id, label, result.spec, result, placeOf([capsule(...a.drill.axis, a.drill.d)], [], inspect),
      `${what} ${a.kind === 'pad' ? a.name : displayPcbText(a.net)}${id === 'drill' ? '' : `, ${fmtDfm(a.drill.d)} hole`}`, missed);
  }

  if (measured.edge?.length) {
    const result = judge(measured.edge, profile.edge);
    const { a, line, outside } = result.found;
    const [x, y] = outside ? a.shapes[0].pts[0] : between(a.shapes, [line]);
    dimension('edge_clearance', 'Copper to edge', profile.edge, result,
      placeOf([capsule([x, y], [x, y], result.found.v)], a.layers, inspect, a.layers.length === 1 ? a.layers[0] : undefined),
      `${about(a)}${outside ? ' is outside the board' : result.found.v ? '' : ' reaches the board edge'}`,
      missing.outline || copper);
  } else unmeasured('edge_clearance', 'Copper to edge', profile.edge, missing.outline || copper ||
    (measured.outline ? 'No copper to measure.' : 'No closed board outline in Edge.Cuts.'));

  sizeRule(measured, profile, add);

  const count = inspect.layers?.length;
  add('layers', 'Copper layers', {
    status: missing.layers ? 'unknown' : count <= LAYERS ? 'pass' : 'fail',
    measured: missing.layers ? 'Not measured' : String(count), limit: `≤ ${LAYERS}`,
    measured_count: missing.layers ? null : count, limit_count: LAYERS,
    detail: missing.layers || (count <= LAYERS ? 'Fits the 2-layer service.' : 'These limits are for 2-layer boards. Check the manufacturer’s multilayer specification.'),
  });

  const total = inspect.stats?.open_connections;
  const pours = measured.open.length > 0 && measured.open.every(n => n.has_pour);
  const { doubt } = measured;
  const wire = (inspect.ratsnest ?? []).filter(w => validPoint(w.from) && validPoint(w.to))
    .reduce((best, w) => (!best || w.length_mm < best.length_mm ? w : best), null);
  const net = wire && inspect.nets?.find(n => n.id === wire.net_id);
  add('unrouted_nets', 'Unrouted nets', {
    status: doubt ? 'unknown' : !total ? 'pass' : pours ? 'warn' : 'fail',
    measured: doubt ? 'Not measured' : String(measured.open.length), limit: '0',
    measured_count: doubt ? null : measured.open.length, limit_count: 0, open_connections: doubt ? null : total,
    detail: doubt ? 'Connectivity could not be verified.' : !total ? 'Every net is connected.' : `${total} open connection${total === 1 ? '' : 's'}`,
    note: doubt ? `${doubt} Check this in KiCad.` : pours ? 'Only nets with a copper pour. Refill zones in KiCad to see if they connect.' : '',
    nets: measured.open.slice(0, 20).map(n => n.name),
    ...(wire ? { ...placeOf([capsule(wire.from, wire.to, 0.2)], [], inspect), net: net?.name } : {}),
  });

  const status = rules.reduce((worst, r) => (RANK[r.status] > RANK[worst] ? r.status : worst), 'pass');
  const tally = Object.fromEntries(Object.keys(RANK).map(s => [s, rules.filter(r => r.status === s).length]));
  const { edges, pads } = measured.unread;
  const not_checked = [
    ...(edges ? [`${edges} Edge.Cuts line${edges === 1 ? '' : 's'} that never close${edges === 1 ? 's' : ''} into an outline or cutout`] : []),
    ...(pads ? [`Copper geometry of ${pads} pad${pads === 1 ? '' : 's'}`] : []),
    ...NOT_CHECKED,
  ];
  return { profile, status, counts: tally, rules, summary: explain(profile, status, tally), not_checked };
}

function sizeRule({ outline, missing }, { size }, add) {
  const limit = `${size.min.join(' × ')} to ${size.max.join(' × ')} mm`;
  if (!outline || missing.outline) {
    add('board_size', 'Board size', { status: 'unknown', measured: 'Not measured', limit, detail: missing.outline || 'No closed board outline in Edge.Cuts.' });
    return;
  }
  const sides = [outline[2] - outline[0], outline[3] - outline[1]];
  // The board may be turned to fit.
  const fits = (inner, outer) => {
    const [a, b] = [inner, outer].map(p => [...p].sort((p, q) => p - q));
    return a[0] <= b[0] + EPS && a[1] <= b[1] + EPS;
  };
  const offer = size.offer && !fits(sides, size.offer);
  const small = size.small && Math.min(...sides) < size.small - EPS;
  const status = !fits(size.min, sides) || !fits(sides, size.max) ? 'fail' : offer || small ? 'warn' : 'pass';
  add('board_size', 'Board size', {
    status, measured: `${sides.map(v => round(v, 6)).join(' × ')} mm`, limit,
    measured_mm: sides.map(v => round(v, 6)), limit_min_mm: size.min, limit_max_mm: size.max, ...(size.offer ? { price_step_mm: size.offer } : {}),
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
