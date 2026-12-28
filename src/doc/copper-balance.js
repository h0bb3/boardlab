// SPDX-License-Identifier: GPL-3.0-only
// Copper area per layer, and how evenly it is shared between the two sides. Coordinates are mm, Y up.
//
// The board is cut into thin horizontal rows, with a cut wherever a shape has a corner. In between, straight
// copper widens or narrows evenly, so its span half way up a row gives the exact area. Overlapping copper
// is joined before it is measured, so nothing counts twice.
import { readBoard, boxOf } from './dfm.js';
import { gap } from './geometry.js';
import { DRAWN, drawing, inked, place } from './hidden.js';
import { child, children, parse, topLevelForms } from './kicad.js';

export const BALANCE_LIMITS = { balanced: 15, moderate: 20 };
export const COPPER_KINDS = ['pads', 'vias', 'tracks', 'drawings', 'zones'];
const ROW = 0.05; // Height of a row without corners, in mm. It decides how well curves are followed.
const EVEN_ROWS = 600;
const MAX_WORK = 1e6; // Spans to measure on one board, or a large one would hold up the page for seconds.
const CURVE = 0.0005; // How far a straight piece may be from its curve.
const TOUCH = 0.001; // Edges this close, in mm, are the same edge.
const REFILL = 5; // Points of the board area that KiCad's fill and the estimate can differ when both are right.
const SHORT = 0.5; // Edges shorter than this, as in a rounded pour, need no cut of their own.
const MAP_CELLS = 12; // Along the longer side of the board.
const KICAD_HOLE = 0.25;
const KICAD_EDGE = 0.5; // KiCad's own default distance from copper to the board edge.
const round = (v, places) => Number(v.toFixed(places)) + 0;

/** Sort spans and join those that meet. */
function join(spans) {
  if (spans.length < 2) return spans;
  spans.sort((a, b) => a[0] - b[0]);
  const out = [[spans[0][0], spans[0][1]]];
  for (const [a, b] of spans) {
    const last = out.at(-1);
    if (a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

// Both lists are joined already.
function overlap(p, q) {
  const out = [];
  for (let i = 0, j = 0; i < p.length && j < q.length;) {
    const a = Math.max(p[i][0], q[j][0]), b = Math.min(p[i][1], q[j][1]);
    if (a < b) out.push([a, b]);
    if (p[i][1] < q[j][1]) i++;
    else j++;
  }
  return out;
}

function without(p, q) {
  if (!q.length) return p;
  const out = [];
  let j = 0;
  for (const [from, to] of p) {
    let a = from;
    while (j < q.length && q[j][1] <= a) j++;
    for (let k = j; k < q.length && q[k][0] < to; k++) {
      if (q[k][0] > a) out.push([a, q[k][0]]);
      a = Math.max(a, q[k][1]);
    }
    if (a < to) out.push([a, to]);
  }
  return out;
}

const length = spans => spans.reduce((sum, [a, b]) => sum + b - a, 0);

/** Rows from y0 to y1, cut at the given heights as well. spans has the lowest and highest point of every
 * shape, and how many times it is measured. */
function makeRows(y0, y1, corners, spans) {
  const count = Math.max(1, Math.min(EVEN_ROWS, Math.ceil((y1 - y0) / ROW)));
  const wanted = Float64Array.from([...Array.from({ length: count + 1 }, (_, i) => y0 + ((y1 - y0) * i) / count), ...corners.filter(y => y > y0 && y < y1)]).sort();
  const below = (cuts, y) => {
    let [lo, hi] = [0, cuts.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cuts[mid] < y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // Cuts closer together than this become one. A row across a cut that was left out is measured at a
  // random height, or a regular grid of tracks could be missed or hit in every row.
  for (let least = 0.0005; ; least *= 2) {
    const cuts = [y0], at = [];
    let left = false;
    const end = y => {
      const from = cuts.at(-1), n = at.length;
      at.push(from + (y - from) * (left ? (((Math.imul(n + 1, 2654435761) ^ (n << 7)) >>> 0) % 9973 + 0.5) / 9973 : 0.5));
      cuts.push(y);
      left = false;
    };
    for (const y of wanted) {
      if (y >= y1) break;
      if (y - cuts.at(-1) > least) end(y);
      else if (y > y0 && least > 0.0005) left = true;
    }
    end(y1);
    if (least < (y1 - y0) / count && spans.reduce((sum, [lo, hi, times]) => sum + (below(cuts, hi) - below(cuts, lo)) * times, cuts.length) > MAX_WORK) continue;
    return rowSet(cuts, at);
  }
}

/** The heights of a shape's corners. */
function cornersOf({ pts, r, filled }, grow = 0) {
  const out = [], reach = r + grow, n = pts.length;
  if (n === 1) return [pts[0][1] - reach, pts[0][1], pts[0][1] + reach];
  // A curve has many small pieces. Where it turns back is enough, and a few places in between.
  const some = Math.max(1, Math.floor(n / 24));
  for (let k = filled ? 0 : 1; k < n; k++) {
    const [[ax, ay], [bx, by]] = [pts.at(k - 1), pts[k]], long = Math.hypot(bx - ax, by - ay);
    const next = pts[(k + 1) % n][1];
    if (n > 8 && long < SHORT && k % some && (by - ay) * (next - by) > 0) continue;
    const up = long ? (Math.abs(bx - ax) / long) * reach : reach;
    out.push(ay, by, ay - up, ay + up, by - up, by + up);
    if (reach) out.push(Math.min(ay, by) - reach, Math.max(ay, by) + reach);
  }
  return out;
}

function rowSet(cuts, at) {
  const count = at.length;
  const h = Array.from({ length: count }, (_, i) => cuts[i + 1] - cuts[i]);
  // The first row measured at y or above it.
  const from = y => {
    let [lo, hi] = [0, count];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at[mid] < y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const empty = () => Array.from({ length: count }, () => []);
  // Every row measured between two heights.
  const each = (lo, hi, visit) => {
    for (let i = from(lo); i < count && at[i] <= hi; i++) visit(i, at[i]);
  };
  // A disc has its mean width in each row, which gives the exact area however high the rows are.
  function disc(rows, [x, y], r) {
    const sum = v => { const t = Math.max(-1, Math.min(1, v / r)); return (r * r * (t * Math.sqrt(1 - t * t) + Math.asin(t))) / 2; };
    for (let i = Math.max(0, from(y - r) - 1); i < count && cuts[i] < y + r; i++) {
      const half = (sum(cuts[i + 1] - y) - sum(cuts[i] - y)) / h[i];
      if (half > 1e-9) rows[i].push([x - half, x + half]);
    }
  }
  // A line with round ends.
  function capsule(rows, [ax, ay], [bx, by], r) {
    if (!(r > 0)) return;
    if (ax === bx && ay === by) return disc(rows, [ax, ay], r);
    const [dx, dy] = [bx - ax, by - ay], long = Math.hypot(dx, dy);
    const [nx, ny] = long ? [(-dy / long) * r, (dx / long) * r] : [0, 0];
    const corners = [[ax + nx, ay + ny], [bx + nx, by + ny], [bx - nx, by - ny], [ax - nx, ay - ny]];
    each(Math.min(ay, by) - r, Math.max(ay, by) + r, (i, y) => {
      let lo = Infinity, hi = -Infinity;
      const reach = x => { lo = Math.min(lo, x); hi = Math.max(hi, x); };
      for (const [x, cy] of [[ax, ay], [bx, by]]) {
        const half = r * r - (y - cy) ** 2;
        if (half >= 0) { reach(x - Math.sqrt(half)); reach(x + Math.sqrt(half)); }
      }
      if (long) corners.forEach(([x1, y1], k) => {
        const [x0, y0] = corners.at(k - 1);
        if ((y0 > y) !== (y1 > y)) reach(x0 + ((y - y0) / (y1 - y0)) * (x1 - x0));
      });
      if (lo < hi) rows[i].push([lo, hi]);
    });
  }
  // Rings together: a ring inside another is a hole.
  function rings(rows, list) {
    const hits = new Map();
    for (const pts of list) {
      pts.forEach(([x1, y1], k) => {
        const [x0, y0] = pts.at(k - 1);
        each(Math.min(y0, y1), Math.max(y0, y1), (i, y) => {
          if ((y0 > y) === (y1 > y)) return;
          if (!hits.has(i)) hits.set(i, []);
          hits.get(i).push(x0 + ((y - y0) / (y1 - y0)) * (x1 - x0));
        });
      });
    }
    for (const [i, xs] of hits) {
      xs.sort((a, b) => a - b);
      for (let k = 1; k < xs.length; k += 2) if (xs[k] > xs[k - 1]) rows[i].push([xs[k - 1], xs[k]]);
    }
  }
  function add(rows, { pts, r, filled }, grow = 0) {
    if (filled) rings(rows, [pts]);
    if (pts.length === 1) capsule(rows, pts[0], pts[0], r + grow);
    for (let k = filled ? 0 : 1; k < pts.length; k++) capsule(rows, pts.at(k - 1), pts[k], r + grow);
  }
  // Only the rows a zone reaches.
  const part = (lo, hi) => {
    const first = Math.min(from(lo), count - 1), last = Math.max(first + 1, from(hi));
    return { ...rowSet(cuts.slice(first, last + 1), at.slice(first, last)), first };
  };
  return { count, h, at, empty, add, rings, part };
}

/** Pads and vias can leave out their copper on layers where nothing connects. The rules are those in
 * router/src/unused.rs, except that a track never takes over the net of a pad it touches. */
function unusedLands(items, layerCount) {
  const holes = [];
  for (const item of items) {
    if (item.again && holes.length) {
      const hole = holes.at(-1);
      hole.lands.push(item);
      hole.span = [Math.min(hole.span[0], ...item.layers), Math.max(hole.span[1], ...item.layers)];
      continue;
    }
    if (item.layers.length) holes.push({ item, lands: [item], span: [Math.min(...item.layers), Math.max(...item.layers)], conditional: new Set() });
  }
  let any = false;
  for (const hole of holes) {
    const { node, drill, kind } = hole.item;
    if (!node || !drill || (kind === 'pad' && node[2] !== 'thru_hole')) continue;
    let [remove, keepEnds] = [false, false];
    // KiCad lets the last setting decide: keeping the ends implies removing the rest.
    for (const [name, value] of node.filter(Array.isArray)) {
      const yes = value !== 'no' && value !== 'false';
      if (name === 'remove_unused_layers') [remove, keepEnds, hole.endsOnly] = [yes, false, false];
      if (name === 'keep_end_layers') [remove, keepEnds, hole.endsOnly] = [true, yes, false];
      if (name === 'start_end_only' && yes) [remove, keepEnds, hole.endsOnly] = [true, true, true];
    }
    if (!remove) continue;
    any = true;
    const ends = kind === 'pad' ? [0, layerCount - 1] : hole.span;
    hole.conditional = new Set(hole.lands.flatMap(l => l.layers).filter(l => !(keepEnds && ends.includes(l))));
  }
  const gone = new Map();
  if (!any) return gone;
  const wall = ({ drill }) => [{ pts: drill.axis, r: drill.d / 2 }];
  // Where the land itself depends on a connection, only the hole can make one.
  const copperOn = (hole, layer) => (hole.conditional.has(layer) ? wall(hole.item)
    : hole.lands.filter(l => l.copper && l.layers.includes(layer)).flatMap(l => l.shapes));
  for (const hole of holes) hole.box = boxOf([...hole.lands.flatMap(l => l.shapes), ...(hole.conditional.size ? wall(hole.item) : [])]);
  for (const hole of holes) {
    if (!hole.conditional.size) continue;
    const left = new Set(hole.conditional);
    if (!hole.endsOnly) {
      for (const l of hole.item.poured ?? []) left.delete(l);
      for (const other of holes) {
        const { box: a } = hole, { box: b } = other;
        if (other === hole || other.item.net !== hole.item.net || b[0] > a[2] || b[2] < a[0] || b[1] > a[3] || b[3] < a[1]) continue;
        const shared = Array.from({ length: layerCount }, (_, l) => l).filter(l => l >= Math.max(hole.span[0], other.span[0]) && l <= Math.min(hole.span[1], other.span[1]));
        if (!shared.some(l => left.has(l))) continue;
        const meet = shared.some(l => copperOn(hole, l).some(s => copperOn(other, l).some(t => gap(s, t) < -1e-7)));
        if (meet) for (const l of shared) left.delete(l);
      }
    }
    for (const land of hole.lands) gone.set(land, left);
  }
  return gone;
}

/** The corners of a polygon in the file, null when they cannot be read. */
function points(node) {
  try {
    const { pts } = drawing(['gr_poly', child(node, 'pts')], CURVE);
    return pts.length > 2 && pts.flat().every(Number.isFinite) ? pts.map(([x, y]) => [x, -y]) : null;
  } catch {
    return null;
  }
}
const amount = (node, name, otherwise) => {
  const v = Number(child(node ?? [], name)?.[1] ?? NaN);
  return Number.isFinite(v) ? v : otherwise;
};

const DSN_MM = { um: 0.001, mm: 1, cm: 10, mil: 0.0254, inch: 25.4, in: 25.4 };

/** The copper planes of a Specctra board, as the outlines they are filled within. */
function dsnPlanes(text) {
  text = text.replace(/\(string_quote\s+"\s*\)/i, '');
  const forms = {};
  for (const [start, end] of topLevelForms(text)) {
    const head = /^\(\s*(structure|resolution|unit)\b/i.exec(text.slice(start, start + 32))?.[1];
    if (head) forms[head.toLowerCase()] = parse(text.slice(start, end));
  }
  const mm = DSN_MM[String((forms.unit ?? forms.resolution)?.[1]).toLowerCase()];
  const ring = ([kind, , ...rest]) => {
    const v = rest.filter(n => !Array.isArray(n)).map(n => Number(n) * mm);
    if (!v.every(Number.isFinite)) return null;
    if (kind === 'rect' && v.length === 4) return [[v[0], v[1]], [v[2], v[1]], [v[2], v[3]], [v[0], v[3]]];
    if (kind === 'polygon' && v.length > 6 && v.length % 2 && !v[0]) return Array.from({ length: v.length >> 1 }, (_, i) => [v[2 * i + 1], v[2 * i + 2]]);
    if ((kind === 'circle' || kind === 'circ') && (v.length === 1 || v.length === 3) && v[0] > 0) {
      const [d, x = 0, y = 0] = v;
      return Array.from({ length: 256 }, (_, i) => [x + (d / 2) * Math.cos((i * Math.PI) / 128), y + (d / 2) * Math.sin((i * Math.PI) / 128)]);
    }
    return null;
  };
  const holes = node => children(node, 'window').flatMap(w => w.slice(1));
  // null stands for a plane that could not be read.
  return children(forms.structure ?? [], 'plane').flatMap(plane => {
    const bodies = plane.slice(2).filter(n => Array.isArray(n) && n[0] !== 'window');
    if (!bodies.length) return [null];
    return bodies.map(body => {
      const outline = [body, ...holes(plane), ...holes(body)].map(n => (Array.isArray(n) ? ring(n) : null));
      return outline.every(Boolean) ? { net: plane[1], layer: body[1], outline } : null;
    });
  });
}

const POUR = 'A copper pour could not be read.';

/** Copper zones with KiCad's saved fill, and areas where pours are not allowed. */
function readZones({ inspect }, text, names, read) {
  const zones = [], keepouts = [];
  if (inspect.format === 'dsn') {
    const nets = new Map((inspect.nets ?? []).map(n => [n.name, n]));
    const lost = () => { read.missing.pour = POUR; };
    for (const plane of dsnPlanes(text)) {
      if (!plane || !names.includes(plane.layer)) {
        lost();
        continue;
      }
      const { net, layer, outline } = plane;
      zones.push({ net, layer: names.indexOf(layer), outline, fill: null, clearance: nets.get(net)?.clearance_mm ?? inspect.rules_mm?.default_clearance ?? 0.5, priority: 0, thin: 0, islands: 0, least: 0, connect: 'yes' });
    }
    // The inspection only says which nets have a pour.
    if ((inspect.nets ?? []).some(n => n.has_pour && !zones.some(z => z.net === n.name))) lost();
    for (const k of inspect.keepouts ?? []) if (k.pour_keepout) keepouts.push({ layer: k.layer, outline: [k.pts] });
    return { zones, keepouts };
  }
  const old = Number(/\(version\s+(\d+)/.exec(text.slice(0, 400))?.[1]) < 20210101;
  const layersOf = node => {
    const on = [child(node, 'layer'), child(node, 'layers')].flatMap(n => n?.slice(1) ?? []).map(read.canonical);
    return names.flatMap((name, i) => (on.includes(name) || on.includes('*.Cu') || (on.includes('F&B.Cu') && (i === 0 || i === names.length - 1)) ? [i] : []));
  };
  const take = node => {
    const layers = layersOf(node);
    const named = [node, ...children(node, 'filled_polygon')].flatMap(n => [child(n, 'layer'), child(n, 'layers')]).flatMap(n => n?.slice(1) ?? []).map(read.canonical);
    const all = children(node, 'polygon').map(points), outline = all.filter(Boolean);
    const keepout = child(node, 'keepout');
    if (named.some(l => /\.Cu$/.test(l) && !['*.Cu', 'F&B.Cu', ...names].includes(l)) || (layers.length && (!all.length || all.includes(null)))) read.missing.pour = POUR;
    if (!outline.length) return;
    if (keepout) {
      if (child(keepout, 'copperpour')?.[1] === 'not_allowed') for (const layer of layers) keepouts.push({ layer, outline });
      return;
    }
    const fill = child(node, 'fill'), pads = child(node, 'connect_pads');
    const pour = children(node, 'filled_polygon').map(p => ({ on: layersOf(p), pts: points(p) }));
    if (layers.length && pour.some(p => !p.pts)) read.missing.pour = POUR;
    // KiCad 5 drew the outline of each filled polygon with a pen as wide as the narrowest copper.
    const thick = child(node, 'filled_areas_thickness');
    const pen = (thick ? thick[1] !== 'no' : old) ? amount(node, 'min_thickness', 0.25) / 2 : 0;
    for (const layer of layers) {
      const mine = pour.filter(p => p.pts && (!p.on.length || p.on.includes(layer))).map(p => ({ pts: p.pts, r: pen, filled: true }));
      zones.push({
        net: child(node, 'net_name')?.[1] ?? read.netOf(node), layer, outline, fill: mine.length ? mine : null,
        clearance: amount(pads, 'clearance', 0.5), priority: amount(node, 'priority', 0), thin: amount(node, 'min_thickness', 0.25),
        connect: typeof pads?.[1] === 'string' ? pads[1] : 'thermal',
        // Pieces without a connection are removed (0), kept (1), or kept from an area in mm² (2).
        islands: amount(fill, 'island_removal_mode', 0), least: amount(fill, 'island_area_min', 0),
        hatched: child(fill ?? [], 'mode')?.[1] === 'hatch',
      });
    }
  };
  for (const [start, end] of topLevelForms(text)) if (/^\(\s*zone\b/.test(text.slice(start, start + 32))) take(parse(text.slice(start, end)));
  // A zone in a footprint is saved in board coordinates as well.
  for (const { node } of read.footprints) children(node, 'zone').forEach(take);
  return { zones, keepouts };
}

/** Drawings on copper as items, and the most copper there can be on each layer in what is not measured.
 * Pours also go round the drawings in around, whose own copper is not known. */
function readDrawings(text, names, read) {
  const items = [], around = [], unmeasured = names.map(() => 0);
  let texts = false;
  const hides = n => n?.slice(n[0] === 'effects' ? 1 : 3).includes('hide') || (child(n ?? [], 'hide') ?? [0, 'no'])[1] !== 'no';
  const take = (node, origin, turn) => {
    const on = [child(node, 'layer'), child(node, 'layers')].flatMap(n => n?.slice(1) ?? []).map(read.canonical);
    const layers = names.flatMap((name, i) => (on.includes(name) ? [i] : []));
    if (!layers.length) return;
    const skip = area => {
      texts = true;
      for (const l of layers) unmeasured[l] += area;
    };
    if (DRAWN.test(node[0])) {
      try {
        const shape = place(inked(node, CURVE), origin, turn);
        if (!shape.pts.flat().every(Number.isFinite) || !(shape.r >= 0)) return skip(Infinity);
        const fill = child(node, 'fill')?.[1];
        if (/hatch/.test(fill ?? '')) {
          around.push({ kind: 'drawing', net: '', layers, shapes: [{ ...shape, filled: true }] });
          const [x0, y0, x1, y1] = boxOf([shape]);
          return skip((x1 - x0) * (y1 - y0));
        }
        // Of a dashed line, only the length is known here.
        if (!['solid', 'default', undefined].includes(child(child(node, 'stroke') ?? [], 'type')?.[1])) {
          around.push({ kind: 'drawing', net: '', layers, shapes: [shape] });
          return skip(shape.pts.slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - shape.pts[i][0], p[1] - shape.pts[i][1]), 0) * 2 * shape.r + Math.PI * shape.r ** 2);
        }
        items.push({ kind: 'drawing', net: read.netOf(node), layers, shapes: [shape], copper: true });
      } catch {
        skip(Infinity);
      }
      return;
    }
    if (/^(gr_text|fp_text|property)$/.test(node[0])) {
      const words = String(node[node[0] === 'gr_text' ? 1 : 2] ?? ''), effects = child(node, 'effects');
      if (!words || hides(node) || hides(effects)) return;
      const [high, wide] = (child(child(effects ?? [], 'font') ?? [], 'size') ?? [0, 1.5, 1.5]).slice(1).map(Number);
      const lines = words.split(/\n|\\n/), most = Math.max(...lines.map(l => (l.includes('${') ? Math.max(60, l.length) : l.length)));
      // A box that holds the text. Its place is known only when the text is centred, so others get a larger one.
      const [long, tall] = [(most + 1) * wide * 1.2, (lines.length + 0.5) * high * 1.7], justify = child(effects ?? [], 'justify') ?? [];
      const [x, y, angle] = [1, 2, 3].map(i => Number(child(node, 'at')?.[i] ?? 0));
      const [u, v] = [justify.some(j => /left|right/.test(j)) ? long : long / 2, justify.some(j => /top|bottom/.test(j)) ? tall : tall / 2];
      if (![u, v, x, y, angle].every(Number.isFinite)) return skip(Infinity);
      const own = ((angle - turn) * Math.PI) / 180, [cos, sin] = [Math.cos(own), Math.sin(own)];
      const pts = [[-u, -v], [u, -v], [u, v], [-u, v]].map(([a, b]) => [x + a * cos + b * sin, y - a * sin + b * cos]);
      around.push({ kind: 'drawing', net: '', layers, shapes: [place({ pts, r: 0, filled: true }, origin, turn)] });
      return skip(long * tall);
    }
    if (/^(gr|fp)_|^(dimension|table|barcode|image)$/.test(node[0])) skip(Infinity);
  };
  const none = [0, 0];
  for (const [start, end] of topLevelForms(text)) {
    if (!/^\(\s*(gr_|dimension|table|barcode|image)/.test(text.slice(start, start + 32))) continue;
    const form = text.slice(start, end), tokens = [...form.matchAll(/\(\s*layers?\s+([^()]*)\)/g)].flatMap(m => m[1].match(/"[^"]*"|\S+/g) ?? []);
    if (tokens.some(t => names.includes(read.canonical(t.replace(/"/g, ''))))) take(parse(form), none, 0);
  }
  for (const { node, origin, turn } of read.footprints) for (const n of node) if (Array.isArray(n)) take(n, origin, turn);
  return { items, around, unmeasured, texts };
}

/** Whether the hole of an item goes through a layer. A blind via reaches only some. */
const bores = (item, layer) => Boolean(item.drill) && (item.kind === 'pad' || item.layers.includes(layer));

const meets = (a, b) => a[0] < b[1] && b[0] < a[1];

/** Groups that can be joined. */
function groups() {
  const parent = [];
  const root = i => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const add = () => parent.push(parent.length) - 1;
  const unite = (a, b) => {
    const [x, y] = [root(a), root(b)];
    if (x !== y) parent[x] = y;
  };
  return { add, root, unite };
}

/** The pieces of a pour that hang together by its minimum width, as [from, to, piece] in each row, and
 * their areas. core is the pour made narrower by half that width all round, so a neck that is too thin
 * is already cut there. reach is the same half width. */
function piecesOf(pour, core, reach, rows) {
  const { at, h } = rows, { add, root, unite } = groups(), areas = new Map();
  let above = [];
  const pieces = core.map((spans, row) => {
    const now = spans.map(span => {
      const id = add();
      for (const [other, before] of above) if (meets(span, other)) unite(id, before);
      return [span, id];
    });
    above = now;
    return now;
  });
  // Every part of the pour goes to the piece it hangs on.
  const shared = pour.map((spans, row) => spans.flatMap(span => {
    const here = pieces[row].filter(([s]) => meets(s, span));
    // Half way between two pieces the neck between them ends.
    if (here.length) {
      return here.map(([s, id], k) => [k ? (here[k - 1][0][1] + s[0]) / 2 : span[0], k < here.length - 1 ? (s[1] + here[k + 1][0][0]) / 2 : span[1], root(id)]);
    }
    // The upper or lower rim of a piece.
    for (let d = 1; ; d++) {
      const rows = [row - d, row + d].filter(r => Math.abs(at[r] - at[row]) <= reach);
      if (!rows.length) return [];
      const near = rows.flatMap(r => pieces[r]).find(([s]) => meets(s, span));
      if (near) return [[span[0], span[1], root(near[1])]];
    }
  }));
  shared.forEach((spans, row) => { for (const [a, b, id] of spans) areas.set(id, (areas.get(id) ?? 0) + (b - a) * h[row]); });
  return { shared, areas };
}

/** KiCad's smallest distance from a hole to copper. The inspection's hole_clearance is between holes. */
function holeToCopper(proBytes) {
  try {
    const v = JSON.parse(typeof proBytes === 'string' ? proBytes : new TextDecoder().decode(proBytes)).board.design_settings.rules.min_hole_clearance;
    return v >= 0 ? v : KICAD_HOLE;
  } catch {
    return KICAD_HOLE;
  }
}

/** Everything the card and the tool show, measured once per PCB. */
export function measureCopper({ inspect, boardBytes, proBytes }) {
  const read = readBoard({ inspect, boardBytes });
  const { items, missing, loops } = read;
  const names = (inspect.layers ?? []).map(l => l.name);
  const text = boardBytes ? new TextDecoder().decode(boardBytes) : '', dsn = inspect.format === 'dsn';
  const { zones, keepouts } = readZones({ inspect }, text, names, read);
  const drawn = dsn ? { items: [], around: [], unmeasured: names.map(() => 0), texts: false } : readDrawings(text, names, read);
  for (const item of items) {
    const on = item.node && child(item.node, 'zone_layer_connections')?.slice(1).map(read.canonical);
    if (on?.length) item.poured = on.map(l => names.indexOf(l));
  }
  const gone = unusedLands(items, names.length);
  const copper = [...items.filter(i => i.copper), ...drawn.items];
  const onLayer = names.map((_, l) => copper.filter(i => i.layers.includes(l) && !gone.get(i)?.has(l)));

  // Without a reliable outline there is no board area to compare with.
  const area = !missing.outline && loops.length > 0;
  const box = area ? read.outline : boxOf([...copper.flatMap(i => i.shapes), ...zones.flatMap(z => z.outline.map(pts => ({ pts, r: 0 })))]);
  const totals = {
    trace_length_mm: 0, pads: items.filter(i => i.kind === 'pad' && i.copper && !i.again).length,
    vias: items.filter(i => i.kind === 'via' && !i.again).length, zones: new Set(zones.map(z => z.outline)).size,
  };
  const warnings = [];
  if (!area) warnings.push(`${missing.outline ?? 'No closed board outline in Edge.Cuts.'} Coverage in % needs the board area.`);
  for (const why of new Set([missing.layers, missing.tracks, missing.copper, missing.pour].filter(Boolean))) warnings.push(`${why} Their copper is missing here.`);
  if (missing.drill) warnings.push(dsn ? 'A Specctra DSN lacks reliable hole sizes, so drilled holes count as copper inside pads.' : `${missing.drill} Those holes count as copper inside pads.`);
  if (drawn.texts) warnings.push('Text, dimensions, dashed lines and hatched drawings on copper are not counted.');
  if (!Number.isFinite(box[0]) || !(box[3] > box[1]) || !(box[2] > box[0])) {
    return finish({ names, layers: names.map((_, l) => blank(l)), grid: null, board: null, area, missing, warnings, totals });
  }

  const [w, height] = [box[2] - box[0], box[3] - box[1]];
  const cell = Math.max(w, height) / MAP_CELLS;
  const grid = { cols: Math.max(1, Math.round(w / cell)), rows: Math.max(1, Math.round(height / cell)) };
  const corners = Array.from({ length: grid.rows }, (_, i) => box[3] - (height * i) / grid.rows);
  const spans = [];
  const cut = (shape, times = 1, grow = 0) => {
    for (const y of cornersOf(shape, grow)) corners.push(y);
    let [lo, hi] = [Infinity, -Infinity];
    for (const [, y] of shape.pts) [lo, hi] = [Math.min(lo, y), Math.max(hi, y)];
    spans.push([lo - shape.r - grow, hi + shape.r + grow, times]);
  };
  for (const pts of loops) cut({ pts, r: 0, filled: true });
  for (const { shapes, layers } of copper) for (const shape of shapes) cut(shape, layers.length);
  for (const { drill, layers } of items) if (drill) cut({ pts: drill.axis, r: drill.d / 2 }, layers.length);
  for (const zone of zones) for (const shape of [...(zone.fill ?? []), ...zone.outline.map(pts => ({ pts, r: 0, filled: true }))]) cut(shape, 3);
  // A pour ends at its clearance around other nets.
  const poured = names.map((_, l) => Math.max(0, ...zones.filter(z => z.layer === l).map(z => z.clearance)));
  for (const { shapes, layers } of [...copper, ...drawn.around]) {
    const grow = Math.max(...layers.map(l => poured[l]));
    if (grow) for (const shape of shapes) cut(shape, 3, grow);
  }
  const rows = makeRows(box[1], box[3], corners, spans);
  const inside = rows.empty();
  if (area) rows.rings(inside, loops);
  else for (const row of inside) row.push([box[0], box[2]]);
  const tally = () => Array.from({ length: grid.rows }, () => new Float64Array(grid.cols));
  const spread = (map, i, spans) => {
    const line = map[Math.min(grid.rows - 1, Math.floor(((box[3] - rows.at[i]) / height) * grid.rows))];
    for (const [a, b] of spans) {
      const [from, to] = [a, b].map(x => ((x - box[0]) / w) * grid.cols);
      for (let c = Math.max(0, Math.floor(from)); c < Math.min(grid.cols, to); c++) line[c] += Math.max(0, Math.min(to, c + 1) - Math.max(from, c)) * rows.h[i];
    }
  };
  const boardMap = tally();
  let board = 0;
  inside.forEach((spans, i) => {
    board += length(spans) * rows.h[i];
    spread(boardMap, i, spans);
  });
  const edgeGap = inspect.rules_mm?.edge_clearance ?? KICAD_EDGE, holeGap = holeToCopper(proBytes);

  for (const item of [...copper, ...drawn.around]) item.box = boxOf(item.shapes);
  for (const zone of zones) zone.box = boxOf(zone.outline.map(pts => ({ pts, r: 0 })));

  const version = Number(/\(version\s+(\d+)/.exec(text.slice(0, 400))?.[1]);
  const stated = (item, name) => [item.node, item.footprint].map(n => amount(n, name, NaN)).find(v => !Number.isNaN(v));
  /** The distance a pour keeps to an item. Null for copper it joins. */
  function distance(item, zone) {
    if (item.tie) return null;
    if (item.net && item.net === zone.net && !(item.kind === 'pad' && (stated(item, 'zone_connect') ?? (zone.connect === 'no' ? 0 : 1)) === 0)) return null;
    // A pad's own clearance goes before that of the zone. Before KiCad 9, 0 stood for none.
    const own = item.kind === 'pad' ? stated(item, 'clearance') : undefined;
    return own > 0 || (own === 0 && version > 20240201) ? own : zone.clearance;
  }

  /** What is left of a zone's outline, made narrower by less all round. */
  function carve(zone, less, rows, near) {
    const out = rows.empty(), cuts = rows.empty();
    // An area with holes, and a margin on both sides of its edges.
    const area = (outline, margin) => {
      const own = rows.empty();
      rows.rings(own, outline);
      own.forEach((spans, i) => { for (const span of spans) cuts[i].push(span); });
      if (margin) for (const pts of outline) rows.add(cuts, { pts: [...pts, pts[0]], r: margin });
    };
    rows.rings(out, zone.outline);
    if (less) for (const pts of zone.outline) rows.add(cuts, { pts: [...pts, pts[0]], r: less });
    for (const item of near) {
      const free = distance(item, zone);
      if (free !== null) for (const shape of item.shapes) rows.add(cuts, shape, free + less);
    }
    for (const pts of read.edges) rows.add(cuts, { pts, r: 0 }, edgeGap + less);
    for (const k of keepouts) if (k.layer === zone.layer) area(k.outline, less);
    // A hole keeps its distance also where its land is left out.
    for (const item of items) {
      const { drill } = item;
      if (!bores(item, zone.layer) || (drill.plated && distance(item, zone) === null)) continue;
      const free = !drill.plated ? zone.clearance : gone.get(item)?.has(zone.layer) ? distance(item, zone) : 0;
      rows.add(cuts, { pts: drill.axis, r: drill.d / 2 }, Math.max(free, holeGap) + less);
    }
    for (const other of zones) {
      if (other.layer === zone.layer && other.net !== zone.net && other.priority > zone.priority) area(other.outline, Math.max(zone.clearance, other.clearance) + less);
    }
    return out.map((spans, i) => overlap(without(join(spans), join(cuts[i])), inside[rows.first + i]));
  }

  const over = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  // Every piece of every pour, joined with the pads, vias and tracks of its net and with other pours, on all
  // layers. As in KiCad, a piece counts as connected when that leads to a pad. A loose via leads nowhere.
  const net = groups(), sure = groups(), padded = [new Set(), new Set()];
  const unite = (a, b, certain = true) => {
    net.unite(a, b);
    if (certain) sure.unite(a, b);
  };
  const add = () => (sure.add(), net.add());
  function connect() {
    const node = new Map(), mine = new Map();
    for (const zone of zones) if (zone.net && !mine.has(zone.net)) mine.set(zone.net, []);
    let last = null;
    for (const item of copper) {
      if (!mine.has(item.net)) continue;
      node.set(item, add());
      // The lands of one hole can differ between layers and are then items of their own.
      if (item.again && last?.net === item.net) unite(node.get(item), node.get(last));
      last = item;
      for (const other of mine.get(item.net)) {
        if (!over(item.box, other.box) || !other.layers.some(l => item.layers.includes(l)) || net.root(node.get(item)) === net.root(node.get(other))) continue;
        if (item.shapes.some(a => other.shapes.some(b => gap(a, b) <= 0))) unite(node.get(item), node.get(other));
      }
      mine.get(item.net).push(item);
    }
    zones.forEach((zone, k) => {
      const { layer, outline, thin } = zone;
      const box = boxOf((zone.fill ?? []).concat(outline.map(pts => ({ pts, r: 0 }))));
      const part = rows.part(box[1], box[3]);
      const near = [...onLayer[layer], ...drawn.around.filter(i => i.layers.includes(layer))].filter(i => {
        const free = distance(i, zone) ?? 0;
        return over(i.box, [box[0] - free, box[1] - free, box[2] + free, box[3] + free]);
      });
      const tallest = part.h.reduce((a, b) => Math.max(a, b), 0);
      const { shared, areas } = piecesOf(carve(zone, 0, part, near), carve(zone, thin / 2, part, near), thin / 2 + 2 * tallest, part);
      zone.work = { box, part, near, shared, areas, id: new Map([...areas.keys()].map(piece => [piece, add()])) };
      if (!zone.net) return;
      const { id } = zone.work;
      // A land that is left out because nothing connects there comes back when a pour reaches its hole.
      for (const item of node.keys()) {
        if (item.net !== zone.net || !item.layers.includes(layer) || !over(item.box, box) || distance(item, zone) !== null) continue;
        const own = rows.part(item.box[1], item.box[3]), spans = own.empty();
        for (const shape of gone.get(item)?.has(layer) && item.drill ? [{ pts: item.drill.axis, r: item.drill.d / 2 }] : item.shapes) own.add(spans, shape);
        spans.forEach((list, i) => {
          for (const span of list) for (const s of shared[own.first + i - part.first] ?? []) if (meets(s, span)) unite(id.get(s[2]), node.get(item));
        });
      }
      // Pours of one net that overlap or share an edge are one, unless they meet in too narrow a place.
      for (const other of zones.slice(0, k)) {
        if (other.net !== zone.net || other.layer !== layer || !over(other.work.box, box)) continue;
        shared.forEach((list, i) => {
          for (const step of [-1, 0, 1]) {
            for (const s of list) for (const t of other.work.shared[part.first + i + step - other.work.part.first] ?? []) {
              if (meets(step ? s : [s[0] - TOUCH, s[1] + TOUCH], t)) unite(id.get(s[2]), other.work.id.get(t[2]), false);
            }
          }
        });
      }
    });
    for (const [item, i] of node) if (item.kind === 'pad') [net, sure].forEach((g, k) => padded[k].add(g.root(i)));
  }

  // How much less and more copper each layer can have than is measured, in mm².
  const slack = names.map((_, l) => ({ less: 0, more: drawn.unmeasured[l] }));

  /** Adds what a zone fills to the rows of its layer. */
  function pour(zone, target) {
    const { layer, work: { part, near, shared, areas, id } } = zone;
    const give = list => list.forEach((spans, i) => { for (const span of spans) target[part.first + i].push(span); });
    const size = list => list.reduce((sum, spans, i) => sum + length(spans) * part.h[i], 0);
    // KiCad judges each zone alone. When no piece of it is connected, all of them stay.
    const connected = new Set([...areas.keys()].filter(piece => padded[0].has(net.root(id.get(piece)))));
    const all = !zone.net || zone.islands === 1 || !connected.size;
    const estimate = shared.map(spans => spans.filter(([, , piece]) => all || connected.has(piece) || (zone.islands === 2 && areas.get(piece) >= zone.least)).map(([a, b]) => [a, b]));
    if (zone.fill) {
      const saved = part.empty(), newer = part.empty();
      for (const shape of zone.fill) part.add(saved, shape);
      for (const item of near) if (item.copper && item.net !== zone.net && !item.tie) for (const shape of item.shapes) part.add(newer, shape);
      const fill = saved.map((spans, i) => overlap(join(spans), inside[part.first + i]));
      // Copper of another net in the fill is newer than the fill.
      zone.outdated = size(fill.map((spans, i) => (newer[i].length ? overlap(spans, join(newer[i])) : []))) > 0.01;
      const change = size(fill) - size(estimate);
      if (!zone.outdated && (zone.hatched || !(board > 0) || (Math.abs(change) / board) * 100 <= REFILL)) return give(fill);
      // Without it, copper can have been removed, or the estimate can be wrong. Then both must give the same answer.
      if (!zone.outdated) {
        zone.differs = true;
        slack[layer][change < 0 ? 'less' : 'more'] += Math.abs(change);
      }
    }
    zone.estimated = true;
    // Which loose pieces KiCad keeps hangs on details, and another pour can fill the place of one it removes.
    // So the answer must be the same with and without them.
    // When none seems connected, the smallest can still be the one that is.
    const smallest = [...areas.values()].reduce((a, b) => Math.min(a, b), Infinity);
    // KiCad cuts a zone along others of its net that go first, so its pieces can be smaller than here.
    const { box } = zone.work, cut = zones.some(z => {
      const b = z.work.box;
      return z.layer === layer && z.net === zone.net && z.priority > zone.priority && Math.min(b[2], box[2]) - Math.max(b[0], box[0]) > TOUCH && Math.min(b[3], box[3]) - Math.max(b[1], box[1]) > TOUCH;
    });
    let whole = cut;
    if (areas.size > 1 || cut) for (const [piece, mm2] of areas) {
      const kept = all || connected.has(piece) || (zone.islands === 2 && mm2 >= zone.least);
      if (!kept) slack[layer].more += mm2;
      else if (zone.net && zone.islands !== 1 && !(zone.islands === 2 && mm2 >= zone.least * 1.1 && !cut) && !padded[1].has(sure.root(id.get(piece)))) {
        if (!connected.size && !whole && mm2 === smallest) whole = true;
        else slack[layer].less += mm2;
      }
    }
    zone.loose = areas.size > 1 || cut;
    return give(estimate);
  }

  connect();
  const layers = names.map((_, l) => {
    const map = tally(), holes = rows.empty();
    const by = Object.fromEntries(COPPER_KINDS.map(k => [k, rows.empty()]));
    for (const item of items) if (bores(item, l)) rows.add(holes, { pts: item.drill.axis, r: item.drill.d / 2 });
    for (const item of onLayer[l]) for (const shape of item.shapes) rows.add(by[`${item.kind}s`], shape);
    for (const zone of zones) if (zone.layer === l) pour(zone, by.zones);
    if (drawn.unmeasured[l] === Infinity && zones.some(z => z.layer === l && z.estimated)) slack[l].less = Infinity;
    const out = blank(l);
    for (let i = 0; i < rows.count; i++) {
      const free = without(inside[i], join(holes[i]));
      let so = [], before = 0;
      for (const kind of COPPER_KINDS) {
        if (!by[kind][i].length) continue;
        so = join([...so, ...overlap(join(by[kind][i]), free)]);
        const now = length(so);
        out.by_kind[kind] += (now - before) * rows.h[i];
        before = now;
      }
      out.copper += before * rows.h[i];
      spread(map, i, so);
    }
    out.map = map.map((line, r) => [...line].map((v, c) => (boardMap[r][c] > 0 ? Math.min(1, v / boardMap[r][c]) : null)));
    return out;
  });

  function blank(l) {
    const mine = zones.filter(z => z.layer === l), saved = mine.filter(z => !z.estimated).length;
    const tracks = onLayer[l].filter(i => i.kind === 'track');
    return {
      name: names[l], copper: 0, by_kind: Object.fromEntries(COPPER_KINDS.map(k => [k, 0])), map: null,
      trace_length: tracks.reduce((sum, t) => sum + t.shapes[0].pts.reduce((s, p, i, all) => (i ? s + Math.hypot(p[0] - all[i - 1][0], p[1] - all[i - 1][1]) : 0), 0), 0),
      pads: onLayer[l].filter(i => i.kind === 'pad').length, vias: onLayer[l].filter(i => i.kind === 'via').length, zones: mine.length,
      pour: !mine.length ? 'none' : saved === mine.length ? 'saved' : saved ? 'mixed' : 'estimated',
    };
  }
  if (zones.some(z => !z.estimated)) warnings.push('Copper pours use the fill saved in the board file. Refill zones in KiCad if the board has changed since.');
  if (zones.some(z => z.outdated || z.differs)) warnings.push('The saved fill of a copper pour does not match the copper on the board now, so its area after a refill is estimated. Refill zones in KiCad for the exact shape.');
  if (zones.some(z => !z.fill)) warnings.push('A copper pour has no saved fill, so its area is estimated from the zone outline. Refill zones in KiCad for the exact shape.');
  if (zones.some(z => z.estimated && z.hatched)) warnings.push('A hatched pour is estimated as solid, so its real area is smaller.');
  return finish({ names, layers, grid: { ...grid, cell_mm: [w / grid.cols, height / grid.rows] }, board: area ? board : null, area, missing, warnings, totals, slack, differs: zones.some(z => z.differs), loose: zones.some(z => z.loose), hatched: zones.some(z => z.estimated && z.hatched), box, loops: area ? loops : [] });
}

const DSN_HOLES = /Specctra DSN/;

function finish({ names, layers, grid, board, area, missing, warnings, totals, slack, differs, loose, hatched = false, box, loops }) {
  totals.trace_length_mm = round(layers.reduce((sum, l) => sum + l.trace_length, 0), 2);
  const pct = v => (board > 0 ? round((v / board) * 100, 1) : null);
  const list = layers.map(l => ({
    layer: l.name, copper_mm2: round(l.copper, 2), coverage_pct: pct(l.copper),
    by_kind_mm2: Object.fromEntries(COPPER_KINDS.map(k => [k, round(l.by_kind[k], 2)])),
    by_kind_pct: Object.fromEntries(COPPER_KINDS.map(k => [k, pct(l.by_kind[k])])),
    trace_length_mm: round(l.trace_length, 2), pads: l.pads, vias: l.vias, zones: l.zones, pour: l.pour,
    coverage_map: l.map?.map(line => line.map(v => (v === null ? null : round(v, 2)))) ?? null,
  }));
  const [front, back] = [layers[0], layers.at(-1)];
  // Judge the figure that is shown, so the two never disagree.
  const difference = board > 0 && layers.length > 1 ? round((Math.abs(front.copper - back.copper) / board) * 100, 1) : null;
  const unread = Boolean(missing.layers || missing.tracks || missing.copper || missing.pour || missing.drill && !DSN_HOLES.test(missing.drill));
  const judge = v => (v <= BALANCE_LIMITS.balanced ? 'balanced' : v <= BALANCE_LIMITS.moderate ? 'moderate' : 'high');
  // When what is not known could change the answer, there is none.
  let doubt = false;
  if (difference !== null) {
    const least = front.copper - slack[0].less - back.copper - slack.at(-1).more, most = front.copper + slack[0].more - back.copper + slack.at(-1).less;
    const ends = [least <= 0 && most >= 0 ? 0 : Math.min(Math.abs(least), Math.abs(most)), Math.max(Math.abs(least), Math.abs(most))];
    doubt = ends.some(v => judge(round((v / board) * 100, 1)) !== judge(difference));
  }
  const status = difference === null || unread || hatched || doubt ? 'unknown' : judge(difference);
  const [more, less] = difference !== null && front.copper >= back.copper ? [list[0], list.at(-1)] : [list.at(-1), list[0]];
  const summary = layers.length < 2 ? 'A board with one copper layer has no opposite side to balance.'
    : difference === null ? 'The balance cannot be judged without the board area.'
    : unread ? `Some copper or holes could not be read. What could be measured differs by ${difference} percentage points.`
    : hatched ? `Counted as solid copper, the hatched pours give a difference of ${difference} percentage points. Refill zones in KiCad to measure them.`
    : doubt && differs ? `The estimated difference is ${difference} percentage points, but the saved fill of a copper pour gives another result. Refill zones in KiCad to be sure.`
    : doubt && loose ? `The estimated difference is ${difference} percentage points, but it depends on which loose pieces of a copper pour KiCad keeps. Refill zones in KiCad, save the board and open it again.`
    : doubt ? `What could be measured differs by ${difference} percentage points, but text or drawings on copper could change the result.`
    : status === 'balanced' ? `${names[0]} and ${names.at(-1)} differ by ${difference} percentage points, which is within the balanced range.`
    : `${more.layer} has ${difference} percentage points more copper than ${less.layer}. ${status === 'high'
      ? `Uneven copper can make the board bow or twist during soldering. Consider a copper pour or thieving on ${less.layer}.`
      : `Consider adding copper to ${less.layer} if the board is large or thin.`}`;
  return {
    status, label: BALANCE_LABELS[status], difference_pp: difference, partial: unread, summary,
    board_area_mm2: board === null ? null : round(board, 2), layers: list, totals,
    map: grid && { cols: grid.cols, rows: grid.rows, cell_mm: grid.cell_mm.map(v => round(v, 3)) },
    warnings, outline: area ? { box, loops } : null,
  };
}

export const BALANCE_LABELS = { balanced: 'Balanced', moderate: 'Moderate imbalance', high: 'High imbalance', unknown: 'Unknown' };
export const BALANCE_NOTE = 'Copper area is what remains inside the outline after drilling. Limits are a rule of thumb: ask your manufacturer about large or thin boards.';

/** The MCP reply, shared by the browser tab and headless sessions. */
export function copperBalanceForBoard(args, current, proposal, stale) {
  const target = args.target ?? 'active';
  if (!['active', 'current', 'proposal'].includes(target)) throw new Error('copper_balance target must be "active", "current" or "proposal".');
  if (target === 'proposal' && !proposal) throw new Error('There is no pending routing proposal.');
  if (!current) throw new Error('No PCB is loaded or compiled yet. Call compile_to_pcb or load_board first.');
  const entry = target === 'current' ? current : proposal ?? current;
  const { outline, ...report } = measureCopper(entry);
  return {
    target: entry === proposal ? 'proposal' : 'current', revision: current.revision, pcb_stale: Boolean(stale),
    ...report, limits_pp: BALANCE_LIMITS, note: BALANCE_NOTE,
  };
}
