// SPDX-License-Identifier: GPL-3.0-only
// Copper area per layer, and how evenly it is shared between the two sides. Coordinates are mm, Y up.
//
// The board is cut into thin horizontal rows, with a cut wherever a shape has a corner. In between, straight
// copper widens or narrows evenly, so its span half way up a row gives the exact area. Overlapping copper
// is joined before it is measured, so nothing counts twice.
import { readBoard, boxOf } from './dfm.js';
import { gap } from './geometry.js';
import { child, children, parse, topLevelForms } from './kicad.js';
import { drawsCopper } from './panel.js';

export const BALANCE_LIMITS = { balanced: 15, moderate: 20 };
export const COPPER_KINDS = ['pads', 'vias', 'tracks', 'zones'];
const ROW = 0.05; // Height of a row without corners, in mm. It decides how well curves are followed.
const EVEN_ROWS = 1000;
const MAX_ROWS = 5000;
const SHORT = 0.5; // Edges shorter than this, as in a rounded pour, need no cut of their own.
const MAP_CELLS = 12; // Along the longer side of the board.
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

/** Rows from y0 to y1, cut at the given heights as well. */
function makeRows(y0, y1, corners) {
  const count = Math.max(1, Math.min(EVEN_ROWS, Math.ceil((y1 - y0) / ROW)));
  const wanted = Float64Array.from([...Array.from({ length: count + 1 }, (_, i) => y0 + ((y1 - y0) * i) / count), ...corners.filter(y => y > y0 && y < y1)]).sort();
  // Cuts closer together than this become one.
  for (let least = 0.0005; ; least *= 2) {
    const cuts = [y0];
    for (const y of wanted) if (y - cuts.at(-1) > least) cuts.push(y);
    if (cuts.length > MAX_ROWS) continue;
    cuts[Math.max(1, cuts.length - (y1 - cuts.at(-1) > least ? 0 : 1))] = y1;
    return rowSet(cuts);
  }
}

/** The heights of a shape's corners. */
function cornersOf({ pts, r, filled }, grow = 0) {
  const out = [], reach = r + grow;
  if (pts.length === 1) return [pts[0][1] - reach, pts[0][1], pts[0][1] + reach];
  for (let k = filled ? 0 : 1; k < pts.length; k++) {
    const [[ax, ay], [bx, by]] = [pts.at(k - 1), pts[k]], long = Math.hypot(bx - ax, by - ay);
    if (long < SHORT && pts.length > 8) continue;
    const up = long ? (Math.abs(bx - ax) / long) * reach : reach;
    out.push(ay, by, ay - up, ay + up, by - up, by + up);
    if (reach) out.push(Math.min(ay, by) - reach, Math.max(ay, by) + reach);
  }
  return out;
}

function rowSet(cuts) {
  const count = cuts.length - 1;
  const at = Array.from({ length: count }, (_, i) => (cuts[i] + cuts[i + 1]) / 2);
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
  // A line with round ends.
  function capsule(rows, [ax, ay], [bx, by], r) {
    if (!(r > 0)) return;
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
    return { ...rowSet(cuts.slice(first, last + 1)), first };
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

const points = node => (child(node, 'pts') ?? []).slice(1).filter(p => p[0] === 'xy').map(p => [Number(p[1]), -Number(p[2])]);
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
  const ring = node => {
    const v = node.slice(node[0] === 'rect' ? 2 : 3).filter(n => !Array.isArray(n)).map(n => Number(n) * mm);
    if (node[0] === 'rect') return [[v[0], v[1]], [v[2], v[1]], [v[2], v[3]], [v[0], v[3]]];
    return Array.from({ length: v.length >> 1 }, (_, i) => [v[2 * i], v[2 * i + 1]]);
  };
  const shape = n => Array.isArray(n) && (n[0] === 'polygon' || n[0] === 'rect');
  return children(forms.structure ?? [], 'plane').flatMap(plane => {
    const body = plane.find(shape);
    if (!body || !mm) return [];
    const holes = [...children(plane, 'window'), ...children(body, 'window')].flatMap(w => w.filter(shape));
    const outline = [body, ...holes].map(ring);
    return outline.every(r => r.length > 2 && r.flat().every(Number.isFinite)) ? [{ net: plane[1], layer: body[1], outline }] : [];
  });
}

/** Copper zones with KiCad's saved fill, and areas where pours are not allowed. */
function readZones({ inspect }, text, names, read) {
  const zones = [], keepouts = [];
  if (inspect.format === 'dsn') {
    const nets = new Map((inspect.nets ?? []).map(n => [n.name, n]));
    for (const { net, layer, outline } of dsnPlanes(text)) {
      if (!names.includes(layer)) continue;
      zones.push({ net, layer: names.indexOf(layer), outline, fill: null, clearance: nets.get(net)?.clearance_mm ?? inspect.rules_mm?.default_clearance ?? 0.5, priority: 0, thin: 0 });
    }
    // The inspection only says which nets have a pour.
    if ((inspect.nets ?? []).some(n => n.has_pour && !zones.some(z => z.net === n.name))) read.missing.pour = 'A copper pour could not be read.';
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
    const outline = children(node, 'polygon').map(points).filter(p => p.length > 2);
    const keepout = child(node, 'keepout');
    if (keepout) {
      if (child(keepout, 'copperpour')?.[1] === 'not_allowed') for (const layer of layers) keepouts.push({ layer, outline });
      return;
    }
    const fill = child(node, 'fill'), pads = child(node, 'connect_pads');
    const pour = children(node, 'filled_polygon').map(p => ({ on: layersOf(p), pts: points(p) })).filter(p => p.pts.length > 2);
    // KiCad 5 drew the outline of each filled polygon with a pen as wide as the narrowest copper.
    const thick = child(node, 'filled_areas_thickness');
    const pen = (thick ? thick[1] !== 'no' : old) ? amount(node, 'min_thickness', 0.25) / 2 : 0;
    for (const layer of layers) {
      const mine = pour.filter(p => !p.on.length || p.on.includes(layer)).map(p => ({ pts: p.pts, r: pen, filled: true }));
      zones.push({
        net: child(node, 'net_name')?.[1] ?? read.netOf(node), layer, outline, fill: mine.length ? mine : null,
        clearance: amount(pads, 'clearance', 0.5), priority: amount(node, 'priority', 0), thin: amount(node, 'min_thickness', 0.25),
        islands: amount(fill, 'island_removal_mode', 0) === 1, hatched: child(fill ?? [], 'mode')?.[1] === 'hatch',
      });
    }
  };
  for (const [start, end] of topLevelForms(text)) {
    const head = /^\(\s*(\w+)/.exec(text.slice(start, start + 32))?.[1];
    if (head === 'zone') take(parse(text.slice(start, end)));
    // A zone in a footprint is saved in board coordinates as well.
    else if (/^(footprint|module)$/.test(head) && /\(\s*zone\b/.test(text.slice(start, end))) children(parse(text.slice(start, end)), 'zone').forEach(take);
  }
  return { zones, keepouts };
}

const meets = (a, b) => a[0] < b[1] && b[0] < a[1];

/** What KiCad keeps of a pour: pieces that hang together by its minimum width and reach copper of
 * their own net. core is the pour made narrower by half that width all round, so a neck that is too
 * thin is already cut there. reach is the same half width, and at the height of each row. */
function keepJoined(pour, core, own, reach, at) {
  const parent = [], anchored = [];
  const root = i => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  let above = [];
  const pieces = core.map((spans, row) => {
    const now = spans.map(span => {
      const id = parent.push(parent.length) - 1;
      anchored.push(!own || own[row].some(o => meets(span, o)));
      for (const [other, before] of above) {
        if (!meets(span, other)) continue;
        const [a, b] = [root(id), root(before)];
        if (a !== b) { parent[a] = b; anchored[b] ||= anchored[a]; }
      }
      return [span, id];
    });
    above = now;
    return now;
  });
  const kept = id => anchored[root(id)];
  return pour.map((spans, row) => spans.flatMap(span => {
    const here = pieces[row].filter(([s]) => meets(s, span));
    // Half way between two pieces the neck between them ends.
    if (here.length) {
      return here.flatMap(([s, id], k) => (kept(id) ? [[k ? (here[k - 1][0][1] + s[0]) / 2 : span[0], k < here.length - 1 ? (s[1] + here[k + 1][0][0]) / 2 : span[1]]] : []));
    }
    // The upper or lower rim of a piece.
    for (let d = 1; ; d++) {
      const rows = [row - d, row + d].filter(r => Math.abs(at[r] - at[row]) <= reach);
      if (!rows.length) return [];
      const near = rows.flatMap(r => pieces[r]).filter(([s]) => meets(s, span));
      if (near.length) return near.some(([, id]) => kept(id)) ? [span] : [];
    }
  }));
}

/** Everything the card and the tool show, measured once per PCB. */
export function measureCopper({ inspect, boardBytes }) {
  const read = readBoard({ inspect, boardBytes });
  const { items, missing, loops } = read;
  const names = (inspect.layers ?? []).map(l => l.name);
  const text = boardBytes ? new TextDecoder().decode(boardBytes) : '', dsn = inspect.format === 'dsn';
  const { zones, keepouts } = readZones({ inspect }, text, names, read);
  for (const item of items) {
    const on = item.node && child(item.node, 'zone_layer_connections')?.slice(1).map(read.canonical);
    if (on?.length) item.poured = on.map(l => names.indexOf(l));
  }
  const gone = unusedLands(items, names.length);
  const copper = items.filter(i => i.copper);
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
  if (!dsn && drawsCopper(text)) warnings.push('Text and drawings on copper are not counted.');
  if (!Number.isFinite(box[0]) || !(box[3] > box[1]) || !(box[2] > box[0])) {
    return finish({ names, layers: names.map((_, l) => blank(l)), grid: null, board: null, area, missing, warnings, totals });
  }

  const [w, height] = [box[2] - box[0], box[3] - box[1]];
  const cell = Math.max(w, height) / MAP_CELLS;
  const grid = { cols: Math.max(1, Math.round(w / cell)), rows: Math.max(1, Math.round(height / cell)) };
  const corners = Array.from({ length: grid.rows }, (_, i) => box[3] - (height * i) / grid.rows);
  const cut = (shape, grow) => { for (const y of cornersOf(shape, grow)) corners.push(y); };
  for (const pts of loops) cut({ pts, r: 0, filled: true });
  for (const { shapes } of copper) for (const shape of shapes) cut(shape);
  for (const { drill } of items) if (drill) cut({ pts: drill.axis, r: drill.d / 2 });
  for (const zone of zones) {
    for (const shape of zone.fill ?? zone.outline.map(pts => ({ pts, r: 0, filled: true }))) cut(shape);
    if (!zone.fill) for (const item of onLayer[zone.layer]) if (item.net !== zone.net) for (const shape of item.shapes) cut(shape, zone.clearance);
  }
  const whole = makeRows(box[1], box[3], corners), rows = whole;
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
  const edgeGap = inspect.rules_mm?.edge_clearance ?? KICAD_EDGE;

  for (const item of copper) item.box = boxOf(item.shapes);

  /** Adds what a zone fills to the rows of its layer. */
  function pour(zone, target) {
    const { layer } = zone;
    const box = boxOf((zone.fill ?? []).concat(zone.outline.map(pts => ({ pts, r: 0 }))));
    const rows = whole.part(box[1], box[3]);
    const give = list => list.forEach((spans, i) => target[rows.first + i].push(...spans));
    const near = onLayer[layer].filter(({ box: b }) => b[0] < box[2] + zone.clearance && b[2] > box[0] - zone.clearance &&
      b[1] < box[3] + zone.clearance && b[3] > box[1] - zone.clearance);
    const others = near.filter(item => !(item.net && item.net === zone.net) && !item.tie);
    if (zone.fill) {
      const out = rows.empty(), newer = rows.empty();
      for (const shape of zone.fill) rows.add(out, shape);
      // A fill never covers another net, unless that copper is newer. KiCad then fills the
      // zone anew, and so does the estimate below.
      for (const item of others) for (const shape of item.shapes) rows.add(newer, shape);
      const hit = out.reduce((sum, spans, i) => (newer[i].length ? sum + length(overlap(join(spans), join(newer[i]))) * rows.h[i] : sum), 0);
      if (hit < 0.01) return give(out);
      zone.outdated = true;
    }
    zone.estimated = true;
    // What is left of the outline, made narrower by less all round.
    const carve = less => {
      const out = rows.empty(), cuts = rows.empty();
      const area = pts => rows.add(cuts, { pts, r: less, filled: true });
      rows.rings(out, zone.outline);
      if (less) for (const pts of zone.outline) rows.add(cuts, { pts: [...pts, pts[0]], r: less });
      for (const item of others) {
        // A pad's own clearance goes before that of the zone.
        const own = item.kind === 'pad' && item.node ? amount(item.node, 'clearance', 0) : 0;
        for (const shape of item.shapes) rows.add(cuts, shape, (own || zone.clearance) + less);
      }
      for (const pts of read.edges) rows.add(cuts, { pts, r: 0 }, edgeGap + less);
      for (const k of keepouts) if (k.layer === layer) k.outline.forEach(area);
      for (const { drill } of items) if (drill && !drill.plated) rows.add(cuts, { pts: drill.axis, r: drill.d / 2 }, zone.clearance + less);
      for (const other of zones) {
        if (other.layer !== layer || other.net === zone.net || other.priority <= zone.priority) continue;
        for (const pts of other.outline) rows.add(cuts, { pts, r: less, filled: true }, zone.clearance);
      }
      return out.map((spans, i) => overlap(without(join(spans), join(cuts[i])), inside[rows.first + i]));
    };
    let own = null;
    if (zone.net && !zone.islands) {
      own = rows.empty();
      for (const item of near) if (item.net === zone.net) for (const shape of item.shapes) rows.add(own, shape);
    }
    return give(keepJoined(carve(0), carve(zone.thin / 2), own, zone.thin / 2 + 2 * ROW, rows.at));
  }

  const layers = names.map((_, l) => {
    const map = tally(), holes = rows.empty();
    const by = Object.fromEntries(COPPER_KINDS.map(k => [k, rows.empty()]));
    for (const item of items) if (item.drill && (item.kind === 'pad' || item.layers.includes(l))) rows.add(holes, { pts: item.drill.axis, r: item.drill.d / 2 });
    for (const item of onLayer[l]) for (const shape of item.shapes) rows.add(by[`${item.kind}s`], shape);
    for (const zone of zones) if (zone.layer === l) pour(zone, by.zones);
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
  if (zones.some(z => z.outdated)) warnings.push('Tracks, vias or pads have been added since a copper pour was last filled, so its new area is estimated. Refill zones in KiCad for the exact shape.');
  if (zones.some(z => !z.fill)) warnings.push('A copper pour has no saved fill, so its area is estimated from the zone outline. Refill zones in KiCad for the exact shape.');
  if (zones.some(z => z.estimated && z.hatched)) warnings.push('A hatched pour is estimated as solid, so its real area is smaller.');
  return finish({ names, layers, grid: { ...grid, cell_mm: [w / grid.cols, height / grid.rows] }, board: area ? board : null, area, missing, warnings, totals, box, loops: area ? loops : [] });
}

function finish({ names, layers, grid, board, area, missing, warnings, totals, box, loops }) {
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
  const unread = missing.layers || missing.tracks || missing.copper || missing.pour;
  const status = difference === null || unread ? 'unknown' : difference <= BALANCE_LIMITS.balanced ? 'balanced' : difference <= BALANCE_LIMITS.moderate ? 'moderate' : 'high';
  const [more, less] = difference !== null && front.copper >= back.copper ? [list[0], list.at(-1)] : [list.at(-1), list[0]];
  const summary = layers.length < 2 ? 'A board with one copper layer has no opposite side to balance.'
    : difference === null ? 'The balance cannot be judged without the board area.'
    : unread ? `Some copper could not be read. What could be measured differs by ${difference} percentage points.`
    : status === 'balanced' ? `${names[0]} and ${names.at(-1)} differ by ${difference} percentage points, which is within the balanced range.`
    : `${more.layer} has ${difference} percentage points more copper than ${less.layer}. ${status === 'high'
      ? `Uneven copper can make the board bow or twist during soldering. Consider a copper pour or thieving on ${less.layer}.`
      : `Consider adding copper to ${less.layer} if the board is large or thin.`}`;
  return {
    status, label: BALANCE_LABELS[status], difference_pp: difference, summary,
    board_area_mm2: board === null ? null : round(board, 2), layers: list, totals,
    map: grid && { cols: grid.cols, rows: grid.rows, cell_mm: grid.cell_mm.map(v => round(v, 3)) },
    warnings, outline: area ? { box, loops } : null,
  };
}

export const BALANCE_LABELS = { balanced: 'Balanced', moderate: 'Moderate imbalance', high: 'High imbalance', unknown: 'Not measured' };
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
