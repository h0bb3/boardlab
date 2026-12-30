// SPDX-License-Identifier: GPL-3.0-only
// Panelization: how many copies of a board share a panel, how they come apart, and a plan as SVG.
// A planning sketch only. The fabrication files keep their single board. Coordinates are mm, Y up.
import { buildBoardMesh } from '../view/board-mesh.js';
import { boxOf, DFM_PROFILES, readBoard } from './dfm.js';
import { child, parse, topLevelForms } from './kicad.js';
import { xml } from './pinout-svg.js';
import { fileSlug } from './project-file.js';
import { dimension, INK, LINE, line, mm, n, plural, rect, scaleLabel, SOFT, text, wrap } from './sheet-svg.js';

/**
 * From the makers' own pages, read on `checked`:
 * jlcpcb.com/capabilities/pcb-capabilities and jlcpcb.com/help/article/pcb-panelization,
 * pcbway.com/pcb_prototype/PCB_V_Scoring.html and PCB_Panel_Creation.html.
 */
export const PANEL_RULES = Object.freeze({
  checked: '2026-12-28',
  gap: 2, // JLCPCB: 1.6 or 2 mm between routed boards. PCBWay: at least 1.6 mm.
  price_step: 100,
  v_score: { min: 70, max: 475, copper: 0.4, lines: 25, side: 15, thickness: 0.6 },
  tab: 5, // JLCPCB asks for 5 mm when the tab has mouse-bites.
  bite: { d: 0.6, pitch: 0.9, count: 5 },
  rail: 5, rail_min: 3, rail_max: 20,
  tooling: 2, fiducial: 1, fiducial_edge: 3.85,
});
export const SEPARATIONS = Object.freeze(['v-score', 'mouse-bites']);
export const RAILS = Object.freeze(['none', 'sides', 'frame']);
export const MAX_GRID = 50;

const R = PANEL_RULES;
const EPS = 1e-6;
const ROUNDING = 1e-5; // Points in the file are whole nanometres, so a panel can seem this much too large.
const over = (size, limit) => size > limit + ROUNDING + 1e-9; // The last term is for floating point.
const ON_EDGE = 0.01; // How far a contour may leave its bounding box and still count as straight.
const TAB_ROOM = 2; // Material behind an edge that a tab needs.
const SIDES = ['left', 'right', 'bottom', 'top'];
// The side of the unturned board that faces each way after a quarter turn counterclockwise.
const TURNED = { left: 'top', right: 'bottom', bottom: 'left', top: 'right' };
const jlcpcb = DFM_PROFILES.find(p => p.id === 'jlcpcb_2l').size, pcbway = DFM_PROFILES.find(p => p.id === 'pcbway_2l').size;

const tidy = (v, places = 6) => Number(v.toFixed(places)) + 0;
const plain = v => String(tidy(v));
// At least two decimals, and more only when they are real.
const exact = v => { const [whole, part = ''] = plain(v).split('.'); return `${whole}.${part.padEnd(2, '0')}`; };
const size = (w, h) => `${plain(w)} × ${plain(h)} mm`;
const range = count => Array.from({ length: count }, (_, i) => i);
const ringArea = ring => Math.abs(ring.reduce((sum, [x, y], i) => sum + x * ring.at(i - 1)[1] - y * ring.at(i - 1)[0], 0)) / 2;
const sides = value => Object.fromEntries(SIDES.map((side, i) => [side, value(side, i)]));

// Parts that reach past the outline, by side. Their bodies are the estimates of the 3D view.
function overhangs({ inspect, boardBytes }, symbols, box) {
  const found = sides(() => []);
  let mesh;
  try {
    mesh = buildBoardMesh(inspect, symbols, boardBytes);
  } catch {
    return found; // No 3D view of this outline either.
  }
  for (const { placement, min, max } of mesh.components) {
    if (placement.dnp) continue;
    const [cx, cy] = mesh.centre;
    [box[0] - min[0] - cx, max[0] + cx - box[2], box[1] - min[1] - cy, max[1] + cy - box[3]].forEach((v, i) => {
      if (!(v > 0.05)) return;
      const along = i < 2 ? 1 : 0;
      // The span says where it crosses the edge, so that no tab is placed under it.
      found[SIDES[i]].push({ ref: placement.ref || 'A part', mm: v, z: [min[2], max[2]], span: [min[along], max[along]].map(t => t + mesh.centre[along] - box[along]) });
    });
  }
  return found;
}

// The size as drawn. Never round it here: an error repeats across the panel and changes what fits,
// and the straight pieces of a curve can be that far off. So take the outermost exact points.
function exactBox({ outline, reaches = [] }) {
  const box = outline.map((limit, i) => {
    const near = reaches.map(p => p[i % 2]).filter(v => Math.abs(v - limit) < 0.0015);
    return near.length ? near.reduce((a, b) => (i < 2 ? Math.min(a, b) : Math.max(a, b))) : limit;
  });
  return { box, width: tidy(box[2] - box[0], 9), height: tidy(box[3] - box[1], 9) };
}

// Text and drawings on copper are not part of the DFM measurements.
function drawsCopper(text) {
  const forms = [...topLevelForms(text)];
  const table = forms.find(([start]) => /^\(\s*layers\b/.test(text.slice(start, start + 32)));
  // A drawing can name its layer by the user's alias.
  const aliases = new Set((table ? parse(text.slice(...table)) : []).filter(l => Array.isArray(l) && /\.Cu$/.test(l[1]) && l[3]).map(l => l[3]));
  const drawn = node => {
    const layer = child(node, 'layer')?.[1] ?? '';
    if (node[0] === 'property' && !node[2]) return false;
    const hides = n => n?.slice(n[0] === 'effects' ? 1 : 3).includes('hide') || (child(n ?? [], 'hide') ?? [0, 'no'])[1] !== 'no';
    if (hides(node) || hides(child(node, 'effects'))) return false;
    return /^((gr|fp)_|property$)/.test(node[0]) && (/\.Cu$/.test(layer) || aliases.has(layer));
  };
  for (const [start, end] of forms) {
    const head = /^\(\s*(\w+)/.exec(text.slice(start, start + 32))?.[1] ?? '';
    if (!/^(gr_|footprint|module)/.test(head)) continue;
    const node = parse(text.slice(start, end));
    if (head.startsWith('gr_') ? drawn(node) : node.some(n => Array.isArray(n) && drawn(n))) return true;
  }
  return false;
}

/** What a panel needs to know about a board. It does not depend on the layout, so it is read once. */
export function readPanelBoard(board, symbols = []) {
  if (!board?.inspect) throw new Error('No PCB is loaded or compiled yet. Call compile_to_pcb or load_board first.');
  const read = readBoard(board);
  if (!read.contour) throw new Error('The board has no closed outline in Edge.Cuts, so a panel cannot be planned.');
  const { box, width, height } = exactBox(read);
  const copper = sides(() => null);
  for (const item of read.items) {
    if (!item.copper) continue;
    const b = boxOf(item.shapes);
    [b[0] - box[0], box[2] - b[2], b[1] - box[1], box[3] - b[3]].forEach((v, i) => {
      if (v < (copper[SIDES[i]]?.mm ?? Infinity)) copper[SIDES[i]] = { name: item.name, mm: v };
    });
  }
  const file = String(board.filename || board.inspect.design_name || 'board').split(/[/\\]/).pop();
  if (!(width > 0 && height > 0 && ringArea(read.contour) > 0)) throw new Error('The board outline in Edge.Cuts encloses no area, so a panel cannot be planned.');
  const kicad = board.inspect.format === 'kicad_pcb' && board.boardBytes ? new TextDecoder().decode(board.boardBytes) : '';
  const local = ring => ring.map(([x, y]) => [x - box[0], y - box[1]]);
  return {
    name: file.replace(/\.(kicad_pcb|dsn)$/i, ''),
    width, height,
    verified: !read.missing.outline,
    contour: local(read.contour), cutouts: read.loops.filter(l => l !== read.contour).map(local)
      .filter(ring => ring.every(([x, y]) => x >= -ON_EDGE && y >= -ON_EDGE && x <= width + ON_EDGE && y <= height + ON_EDGE)),
    area: ringArea(read.contour),
    thickness: Number(/\(general\s[^]*?\(thickness\s+([\d.]+)\)/.exec(kicad)?.[1]) || null,
    copper, copper_drawn: drawsCopper(kicad), copper_unread: Boolean(read.missing.copper || read.missing.tracks),
    overhang: overhangs(board, symbols, box),
  };
}

function turn(board, rotate) {
  if (!rotate) return board;
  const spin = ring => ring.map(([x, y]) => [board.height - y, x]);
  const facing = from => sides(side => from[TURNED[side]]);
  const overhang = facing(board.overhang);
  // Up along the unturned board is now to the left.
  for (const side of ['bottom', 'top']) overhang[side] = overhang[side].map(part => ({ ...part, span: [board.height - part.span[1], board.height - part.span[0]] }));
  return {
    ...board, width: board.height, height: board.width,
    contour: spin(board.contour), cutouts: board.cutouts.map(spin),
    copper: facing(board.copper), overhang,
  };
}

const without = (spans, taken) => taken.reduce((left, [s, e]) => left.flatMap(([a, b]) => (s >= b || e <= a ? [[a, b]]
  : [[a, s], [e, b]].filter(([p, q]) => q > p))), spans);

// Where the contour follows a side of its box, and how far inside it runs elsewhere.
function edgeOf({ contour, cutouts, width, height, overhang }, side) {
  const along = side === 'left' || side === 'right' ? 1 : 0;
  const at = { left: 0, right: width, bottom: 0, top: height }[side];
  const points = contour.map(p => [p[along], Math.abs(p[1 - along] - at)]);
  const edges = points.map((b, i) => [points.at(i - 1), b]);
  const spans = edges.filter(([a, b]) => a[1] <= ON_EDGE && b[1] <= ON_EDGE)
    .map(([a, b]) => [Math.min(a[0], b[0]), Math.max(a[0], b[0])]).sort((a, b) => a[0] - b[0]);
  const straight = [];
  for (const [a, b] of spans) {
    if (straight.length && a <= straight.at(-1)[1] + ON_EDGE) straight.at(-1)[1] = Math.max(straight.at(-1)[1], b);
    else straight.push([a, b]);
  }
  // Curves have thousands of edges, so look only at those near t.
  const length = along ? height : width;
  const slot = t => Math.max(0, Math.min(255, Math.floor(t / length * 256)));
  const slots = Array.from({ length: 256 }, () => []);
  for (const e of edges) for (let i = slot(Math.min(e[0][0], e[1][0])); i <= slot(Math.max(e[0][0], e[1][0])); i++) slots[i].push(e);
  const depth = t => slots[slot(t)].reduce((least, [a, b]) => {
    if (Math.min(a[0], b[0]) > t || Math.max(a[0], b[0]) < t) return least;
    const d = a[0] === b[0] ? Math.min(a[1], b[1]) : a[1] + (t - a[0]) / (b[0] - a[0]) * (b[1] - a[1]);
    return Math.min(least, d);
  }, Infinity);
  // A cutout can open the edge, or leave too little material behind it for a tab.
  const near = cutouts.map(ring => ({
    span: [Math.min(...ring.map(p => p[along])), Math.max(...ring.map(p => p[along]))],
    // From the contour, which may slope away from the side.
    depth: Math.min(...ring.map(p => { const d = depth(p[along]); return Math.abs(p[1 - along] - at) - (Number.isFinite(d) ? d : 0); })),
  }));
  const spansWithin = limit => near.filter(c => c.depth <= limit).map(c => c.span);
  const solid = without(straight, spansWithin(ON_EDGE));
  // Clear of parts that reach over the edge too. Open spans need not be straight.
  const taken = [...overhang[side].map(part => part.span), ...spansWithin(TAB_ROOM)];
  return { straight: solid, free: without(solid, taken), open: without([[0, length]], taken), depth, corners: points.map(p => p[0]) };
}

// Tabs along one side, where both edges are straight if possible. Without a second edge it is a rail.
function placeTabs(length, a, b) {
  const width = Math.min(R.tab, length);
  const none = { straight: [[0, length]], free: [[0, length]], open: [[0, length]], depth: () => 0, corners: [] };
  const [p, q] = [a ?? none, b ?? none];
  const shared = key => p[key].flatMap(([s, e]) => q[key].map(([u, v]) => [Math.max(s, u) + width / 2, Math.min(e, v) - width / 2]))
    .filter(([s, e]) => e >= s - ON_EDGE);
  const free = shared('free'), usable = free.length ? free : shared('straight');
  // A short side needs one tab in the middle, or one on each side of a connector there.
  const count = length < 30 && usable.some(([s, e]) => s <= length / 2 + ON_EDGE && e >= length / 2 - ON_EDGE) ? 1 : Math.max(2, Math.round(length / 40));
  const wanted = range(count).map(i => (i + 0.5) * length / count);
  // The depth is linear between corners, so both sides of each corner give the deepest point.
  const reach = at => [p, q].map(edge => {
    const [s, e] = [Math.max(0, at - width / 2), Math.min(length, at + width / 2)];
    return Math.max(...[s, e, ...edge.corners.flatMap(t => [t - EPS, t, t + EPS]).filter(t => t > s && t < e)].map(t => {
      const d = edge.depth(t);
      return Number.isFinite(d) ? d : 0;
    }));
  });
  let places = [];
  for (const t of usable.length ? wanted : []) {
    const near = usable.map(([s, e]) => Math.min(Math.max(t, s), Math.max(s, e))).sort((x, y) => Math.abs(x - t) - Math.abs(y - t))[0];
    if (places.every(other => Math.abs(other - near) >= 2 * width)) places.push(near);
  }
  const curved = !places.length;
  let covered = !free.length && usable.length > 0;
  if (curved) {
    const open = shared('open');
    const cost = at => { const [x, y] = reach(at); return x + y + Math.abs(at - length / 2) * 1e-6; };
    const all = range(101).map(i => width / 2 + i / 100 * (length - width));
    const clear = [...all, ...open.flat()].filter(at => open.some(([s, e]) => at >= s - EPS && at <= e + EPS));
    covered = !clear.length;
    places = [(covered ? all : clear).reduce((best, at) => (cost(at) < cost(best) ? at : best))];
  }
  // A narrow tab gets fewer holes, so that some material is left on both sides of them.
  const bites = Math.min(R.bite.count, Math.max(0, Math.floor((width - 0.2) / R.bite.pitch)));
  const inside = (edge, t) => { const d = edge.depth(t); return Number.isFinite(d) ? d : 0; };
  return {
    curved, covered,
    tabs: places.map(at => {
      const [from, to] = reach(at);
      const holes = range(bites).map(i => at + (i - (bites - 1) / 2) * R.bite.pitch);
      // A row of holes along each board edge. A rail keeps its tabs.
      return { at, width, from, to, holes: [a && holes.map(t => [t, -inside(p, t)]), b && holes.map(t => [t, R.gap + inside(q, t)])].filter(Boolean).flat() };
    }),
  };
}

const count = (name, value) => {
  if (!Number.isInteger(value) || value < 1 || value > MAX_GRID) throw new Error(`${name} must be a whole number from 1 to ${MAX_GRID}.`);
  return value;
};

function readOptions({ separation = 'v-score', rail_mm = 0, rails, rotate } = {}) {
  if (!SEPARATIONS.includes(separation)) throw new Error(`separation must be one of ${SEPARATIONS.join(', ')}.`);
  if (rails !== undefined && !RAILS.includes(rails)) throw new Error(`rails must be one of ${RAILS.join(', ')}.`);
  if (rotate !== undefined && typeof rotate !== 'boolean') throw new Error('rotate must be a boolean.');
  if (typeof rail_mm !== 'number' || (rail_mm !== 0 && !(rail_mm >= R.rail_min && rail_mm <= R.rail_max))) {
    throw new Error(`rail_mm must be 0 for no rails, or from ${R.rail_min} to ${R.rail_max}.`);
  }
  const on = rail_mm > 0 && rails !== 'none';
  return { separation, rotate, rails: on ? rails ?? 'sides' : 'none', rail: on ? rail_mm : 0, gap: separation === 'v-score' ? 0 : R.gap };
}

function layoutOf(board, { rails, rail, gap }, rotate) {
  const [w, h] = rotate ? [board.height, board.width] : [board.width, board.height];
  const x0 = rails === 'none' ? 0 : rail + gap, y0 = rails === 'frame' ? rail + gap : 0;
  const total = (cols, rows) => [2 * x0 + cols * w + (cols - 1) * gap, 2 * y0 + rows * h + (rows - 1) * gap];
  return { w, h, x0, y0, total };
}

/** The most boards within maxW × maxH mm, trying both 0° and 90° unless rotate says which. */
export function bestFitPanel(board, { maxW = 100, maxH = 100, ...options } = {}) {
  const o = readOptions(options);
  let best = null;
  for (const rotate of o.rotate === undefined ? [false, true] : [o.rotate]) {
    const { w, h, x0, y0, total } = layoutOf(board, o, rotate);
    const most = (limit, start, length) => Math.min(MAX_GRID, Math.floor((limit - 2 * start + o.gap + ROUNDING) / (length + o.gap) + 1e-10));
    const cols = most(maxW, x0, w), rows = most(maxH, y0, h);
    if (cols < 1 || rows < 1) continue;
    const [W, H] = total(cols, rows);
    const found = { cols, rows, rotate, fits: true, area: W * H };
    if (!best || cols * rows > best.cols * best.rows || (cols * rows === best.cols * best.rows && found.area < best.area - EPS)) best = found;
  }
  if (!best) return { cols: 1, rows: 1, rotate: o.rotate ?? false, fits: false };
  const { area, ...grid } = best;
  return grid;
}

/** The finished panel: positions, sizes, utilisation and what to look out for. */
export function planPanel(board, options = {}) {
  const o = readOptions(options);
  const { fit_mm } = options;
  if (fit_mm !== undefined) {
    if (options.cols !== undefined || options.rows !== undefined) throw new Error('Give either fit_mm or cols and rows, not both.');
    if (typeof fit_mm !== 'number' || !(fit_mm >= 10 && fit_mm <= 1200)) throw new Error('fit_mm must be from 10 to 1200.');
  }
  const grid = fit_mm === undefined ? { cols: count('cols', options.cols ?? 1), rows: count('rows', options.rows ?? 1), rotate: o.rotate ?? false }
    : bestFitPanel(board, { ...options, maxW: fit_mm, maxH: fit_mm });
  const { cols, rows, rotate } = grid;
  const { w, h, x0, y0, total } = layoutOf(board, o, rotate);
  const [width, height] = total(cols, rows).map(v => tidy(v));
  const b = turn(board, rotate);
  const { gap, rail, rails, separation } = o;
  const vScore = separation === 'v-score';
  const cells = { x: range(cols).map(i => tidy(x0 + i * (w + gap))), y: range(rows).map(i => tidy(y0 + i * (h + gap))) };
  // The sides of a board that face another board or a rail.
  const joined = { left: cols > 1 || x0 > 0, bottom: rows > 1 || y0 > 0 };
  joined.right = joined.left;
  joined.top = joined.bottom;

  const cuts = { x: [], y: [] }, seams = [];
  let curved = false, covered = false;
  for (const [axis, start, step, amount, length, before, after] of [['x', x0, w, cols, h, 'right', 'left'], ['y', y0, h, rows, w, 'top', 'bottom']]) {
    const first = start > 0 ? 0 : 1, last = start > 0 ? amount : amount - 1;
    if (last < first) continue;
    if (vScore) {
      cuts[axis] = range(last - first + 1).map(i => tidy(start + (first + i) * step));
      continue;
    }
    const edges = { before: edgeOf(b, before), after: edgeOf(b, after) };
    const kinds = new Map();
    for (let i = first; i <= last; i++) {
      const kind = i === 0 ? 'in' : i === amount ? 'out' : 'mid';
      if (!kinds.has(kind)) kinds.set(kind, placeTabs(length, kind === 'in' ? null : edges.before, kind === 'out' ? null : edges.after));
      const placed = kinds.get(kind);
      curved ||= placed.curved;
      covered ||= placed.covered;
      seams.push({ axis, kind, at: tidy(start + i * (step + gap) - gap), tabs: placed.tabs });
    }
  }
  const tabs = seams.reduce((sum, s) => sum + s.tabs.length * (s.axis === 'x' ? rows : cols), 0);

  // Three fiducials, so that a turned panel cannot be mistaken for an unturned one. Both they and
  // the holes keep clear of V-score lines, which lie the same way from either end.
  const offCuts = (y, r) => cuts.y.every(c => Math.abs(c - y) >= r + 0.5);
  const place = (from, r, ok = () => true) => range(200).map(i => from + i / 2).find(y => y <= height / 2 - 2 && offCuts(y, r) && ok(y));
  const holeAt = place(rail / 2, R.tooling / 2);
  const markAt = holeAt === undefined ? undefined
    : place(10, R.fiducial / 2, y => Math.hypot(y - holeAt, R.fiducial_edge - rail / 2) >= 2.5);
  const marked = rail >= R.rail && height >= 30 && markAt !== undefined;
  const [near, far] = [rail / 2, width - rail / 2], edge = R.fiducial_edge;
  const spots = list => (marked ? list.map(p => p.map(v => tidy(v))) : []);
  const tooling = spots([[near, holeAt], [far, holeAt], [near, height - holeAt], [far, height - holeAt]]);
  const fiducials = spots([[edge, markAt], [edge, height - markAt], [width - edge, markAt]]);

  const boards = cols * rows, panelArea = width * height;
  const square = SIDES.every(side => {
    const { straight } = edgeOf(b, side);
    return straight.length === 1 && straight[0][0] <= ON_EDGE && straight[0][1] >= (side === 'left' || side === 'right' ? h : w) - ON_EDGE;
  });
  const v = R.v_score, scored = cuts.x.length + cuts.y.length > 0;
  const [low, high] = [Math.min(width, height), Math.max(width, height)];
  const tight = scored && SIDES.filter(side => joined[side] && b.copper[side]).map(side => b.copper[side]).filter(c => c.mm < v.copper - EPS).sort((p, q) => p.mm - q.mm)[0];
  const past = SIDES.filter(side => joined[side]).flatMap(side => b.overhang[side].map(part => ({ side, ...part })))
    .filter(c => c.mm > gap + EPS).sort((p, q) => q.mm - p.mm)[0];
  // Two parts on opposite sides that meet in the gap, though each alone would fit.
  const across = (p, q) => p.span[0] < q.span[1] && q.span[0] < p.span[1] && p.z[0] < q.z[1] && q.z[0] < p.z[1];
  const meetingAt = room => [['right', 'left', cols], ['top', 'bottom', rows]].flatMap(([from, to, amount]) => (amount < 2 ? []
    : b.overhang[from].flatMap(p => b.overhang[to].filter(q => p.mm + q.mm > room + EPS && across(p, q)).map(q => [p, q]))))[0];
  const meeting = past ? null : meetingAt(gap);
  const narrowest = Math.min(R.tab, ...seams.flatMap(seam => seam.tabs.map(t => t.width)));
  const outside = w * h - board.area;
  const steep = over(width, R.price_step) || over(height, R.price_step);
  const tooLarge = over(high, Math.max(...jlcpcb.max)) || over(low, Math.min(...jlcpcb.max));
  const warnings = [
    !board.verified && 'Board outline not verified. Edge.Cuts does not give one complete outline with closed cutouts. Confirm the board size.',
    grid.fits === false && `Not even one board fits: with these settings the panel is ${size(width, height)}, over ${size(fit_mm, fit_mm)}.`,
    scored && !square && `The board outline is not a rectangle, and V-score only cuts straight lines across the whole panel. ${outside > 0.05 ? `${n(tidy(outside, 1))} mm² outside the outline would stay on each board. ` : ''}Use Mouse-bites instead.`,
    curved && 'The board has no straight edge where some tabs belong, so they are placed where the outline comes closest. Check that they hold the board.',
    covered && 'Some tabs sit under a part that extends past the board edge, or next to a cutout. Move them before ordering.',
    narrowest < R.tab - EPS && `A board side is only ${n(narrowest)} mm. JLCPCB asks for ${R.tab} mm wide tabs with mouse-bites, so these may not hold the board.`,
    steep && grid.fits !== false && `The panel is over ${size(R.price_step, R.price_step)}, the usual price step at JLCPCB and PCBWay, so it usually costs more.`,
    scored && over(v.min, low) && `The panel is too ${low < high * 0.75 ? 'narrow' : 'small'} for V-score at JLCPCB, which needs at least ${size(v.min, v.min)}. Add boards or rails, or use Mouse-bites.`,
    scored && over(high, v.max) && `JLCPCB makes V-score panels up to ${size(v.max, v.max)}. Use fewer boards or Mouse-bites.`,
    !scored && over(pcbway.small, low) && `A panel side under ${pcbway.small} mm is beyond PCBWay’s normal process. Add boards or rails.`,
    !(scored && over(high, v.max)) && tooLarge && `The panel is over ${size(...jlcpcb.max)}, the largest JLCPCB makes in a standard 2-layer process.`,
    Math.max(cuts.x.length, cuts.y.length) > v.lines && `JLCPCB allows at most ${v.lines} V-score lines in each direction. This panel has ${Math.max(cuts.x.length, cuts.y.length)}.`,
    scored && over(v.side, Math.min(w, h)) && `JLCPCB charges extra for V-score with a board side under ${v.side} mm.`,
    scored && board.thickness !== null && board.thickness < v.thickness - EPS && `The board is ${n(board.thickness)} mm thick. PCBWay recommends V-score only from ${v.thickness} mm.`,
    tight && (tight.mm > 0 ? `${tight.name === 'track' || tight.name === 'via' ? `A ${tight.name}` : tight.name || 'A pad'} is ${n(tight.mm)} mm from a V-score line. JLCPCB and PCBWay need ${v.copper} mm to copper.`
      : `${tight.name === 'track' || tight.name === 'via' ? `A ${tight.name}` : tight.name || 'A pad'} reaches a V-score line. JLCPCB and PCBWay need ${v.copper} mm to copper.`),
    scored && board.copper_unread && 'Some copper could not be measured, so its distance to the V-score lines is not fully checked.',
    scored && board.copper_drawn && 'The board has text or drawings on copper, which are not measured against the V-score lines.',
    meeting && `${meeting[0].ref} and ${meeting[1].ref} on neighbouring boards meet across the ${gap} mm gap. Use a single ${b.overhang.right.includes(meeting[0]) ? 'column' : 'row'}. Part sizes are estimates.`,
    past && `${past.ref} extends about ${n(tidy(past.mm, 1))} mm past the board edge and runs into the next board or rail${gap ? ` across the ${gap} mm gap` : ''}. Use a single ${past.side === 'left' || past.side === 'right' ? 'column' : 'row'} without rails on that side${!gap && past.mm <= R.gap && !meetingAt(R.gap) ? ', or Mouse-bites' : ''}. Part sizes are estimates.`,
    rail > 0 && rail < R.rail && `JLCPCB needs ${R.rail} mm rails for assembly. Under that, no tooling holes or fiducials are placed.`,
    rail >= R.rail && !marked && 'The rails have no room for tooling holes and fiducials clear of the V-score lines and each other. Use more or taller rows.',
  ].filter(Boolean);
  const notes = [
    'Planning sketch only. BoardLab’s Gerber and drill files still contain one board. Order the panel with the manufacturer’s panel option, or build it in a panel tool.',
    `Every board is placed the same way up${rotate ? ', turned 90° counterclockwise' : ''}. Utilisation is the area inside the board outlines, cutouts included, over the panel area.`,
    ...(scored ? ['V-score lines run across the whole panel. Copper pours are not measured against them.'] : []),
    ...(tabs ? [`Tabs are ${narrowest < R.tab ? 'at most ' : ''}${R.tab} mm wide${seams.some(q => q.tabs.some(t => t.holes.length)) ? ` with ${R.bite.d} mm holes` : ''}. Their places are suggestions. Keep them away from connectors and fine tracks.`] : []),
    ...(marked ? [`Tooling holes are ${R.tooling} mm. Fiducials are ${R.fiducial} mm, ${R.fiducial_edge} mm from the panel side. Confirm their places with the assembler.`] : []),
    `Manufacturer limits read on ${R.checked}. Confirm them before ordering.`,
  ];
  return {
    board: b, cols, rows, boards, rotate, fit_mm: fit_mm ?? null, fits: grid.fits ?? null,
    separation, gap, rails, rail, width, height, cells, cuts, seams, tabs, tooling, fiducials,
    rectangular: square, scored,
    board_area: tidy(board.area, 2), boards_area: tidy(board.area * boards, 2), panel_area: tidy(panelArea, 2),
    utilisation: tidy(board.area * boards / panelArea * 100, 1), warnings, notes,
  };
}

const SHEET = [297, 210], FRAME = 7, COLUMN = 84;
const SCALES = [10, 5, 4, 3, 2.5, 2, 1.5, 1, 1 / 1.5, 1 / 2, 1 / 2.5, 1 / 3, 1 / 4, 1 / 5, 1 / 10, 1 / 20, 1 / 50, 1 / 100, 1 / 200];
const BOARD = '#cfe5dd', WASTE = '#efe6c4', CUT = '#c4261d';

export const RAIL_LABELS = { none: 'None', sides: 'Left and right', frame: 'All sides' };
const separationLabel = plan => (plan.separation === 'v-score' ? 'V-score, no gap' : `Mouse-bites, ${plan.gap} mm gap`);

/** The plan to scale on an A4 sheet, as a standalone SVG. */
export function panelSvg(plan, { title = plan.board.name, revision = null } = {}) {
  const { board, width, height, cells, cuts, seams, rail, rails } = plan;
  const split = SHEET[0] - FRAME - COLUMN, left = split - FRAME;
  const lines = [...plan.warnings.map(t => [t, true]), ...plan.notes.map(t => [t, false])].map(([t, warn]) => ({ warn, lines: wrap(t, 2.6, left - 16) }));
  const notesHeight = 9 + lines.reduce((sum, l) => sum + l.lines.length * 3.6 + 0.6, 0);
  const notesTop = SHEET[1] - FRAME - notesHeight;
  const room = [left - 46, notesTop - FRAME - 40];
  const s = SCALES.find(k => width * k <= room[0] && height * k <= room[1]) ?? Math.min(room[0] / width, room[1] / height);
  const X0 = FRAME + 22 + (left - 40 - width * s) / 2, Y0 = FRAME + 20 + (room[1] + height * s) / 2;
  const px = x => X0 + x * s, py = y => Y0 - y * s;
  const path = ring => `M${ring.map(([x, y]) => `${n(x * s)} ${n(-y * s)}`).join('L')}Z`;
  const box = (x, y, w, h, attrs) => rect(px(x), py(y + h), w * s, h * s, attrs);

  // One board, then a row of them, so that a large panel stays a small file.
  const [w, h] = [board.width, board.height];
  const up = plan.rotate ? [-1, 0] : [0, 1], tip = Math.min(w, h) * 0.16 * s;
  const [cx, cy] = [w / 2 * s, -h / 2 * s];
  const [ux, uy] = [up[0] * tip, -up[1] * tip];
  const defs = [
    `<g id="b"><path d="${[board.contour, ...board.cutouts].map(path).join('')}" fill="${BOARD}" fill-rule="evenodd" stroke="${INK}" stroke-width="0.25" stroke-linejoin="round"/>`,
    `<path d="M${n(cx + ux)} ${n(cy + uy)}L${n(cx - ux - uy * 0.8)} ${n(cy - uy + ux * 0.8)}L${n(cx - ux + uy * 0.8)} ${n(cy - uy - ux * 0.8)}Z" fill="${SOFT}"/></g>`,
    `<g id="row">${cells.x.map(x => `<use xlink:href="#b" x="${n(px(x))}"/>`).join('')}</g>`,
  ];
  const under = [], over = [];
  const railStyle = `fill="${WASTE}" stroke="${INK}" stroke-width="0.25"`;
  if (plan.scored || (plan.separation === 'v-score' && rail)) under.push(box(0, 0, width, height, railStyle));
  else if (rails === 'sides') under.push(box(0, 0, rail, height, railStyle), box(width - rail, 0, rail, height, railStyle));
  else if (rails === 'frame') {
    const ring = (a, b, c, d) => `M${n(px(a))} ${n(py(b))}H${n(px(c))}V${n(py(d))}H${n(px(a))}Z`;
    under.push(`<path d="${ring(0, 0, width, height)}${ring(rail, rail, width - rail, height - rail)}" fill-rule="evenodd" ${railStyle}/>`);
  }
  const kinds = new Set();
  for (const { axis, kind, at, tabs } of seams) {
    const id = `${axis}-${kind}`;
    if (!kinds.has(id)) {
      kinds.add(id);
      // Along the seam, and across it.
      const put = (along, across) => (axis === 'x' ? [across * s, -along * s] : [along * s, -across * s]);
      const strips = tabs.map(t => {
        const [a, b] = [put(t.at - t.width / 2, -t.from), put(t.at + t.width / 2, plan.gap + t.to)];
        return rect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), '');
      });
      const holes = tabs.flatMap(t => t.holes.map(hole => { const [x, y] = put(...hole); return `<circle cx="${n(x)}" cy="${n(y)}" r="${n(R.bite.d / 2 * s)}"/>`; }));
      const along = axis === 'x' ? cells.y : cells.x;
      const every = (inner) => along.map(v => `<use xlink:href="#${inner}" ${axis === 'x' ? `y="${n(py(v))}"` : `x="${n(px(v))}"`}/>`).join('');
      defs.push(`<g id="t-${id}">${strips.join('')}</g><g id="h-${id}">${holes.join('')}</g>`,
        `<g id="ts-${id}" fill="${WASTE}" stroke="${SOFT}" stroke-width="0.1">${every(`t-${id}`)}</g>`,
        `<g id="hs-${id}" fill="${CUT}">${every(`h-${id}`)}</g>`);
    }
    const place = axis === 'x' ? `x="${n(px(at))}"` : `y="${n(py(at))}"`;
    under.push(`<use xlink:href="#ts-${id}" ${place}/>`);
    over.push(`<use xlink:href="#hs-${id}" ${place}/>`);
  }
  const dash = `stroke="${CUT}" stroke-width="0.35" stroke-dasharray="2.4 0.8 0.5 0.8"`;
  if (plan.scored) over.push(`<path id="v-score" d="${cuts.x.map(x => `M${n(px(x))} ${n(py(height) - 3)}V${n(py(0) + 3)}`).join('')}${cuts.y.map(y => `M${n(px(0) - 3)} ${n(py(y))}H${n(px(width) + 3)}`).join('')}" ${dash}/>`);
  const tool = ([x, y]) => `<circle cx="${n(x)}" cy="${n(y)}" r="${n(Math.max(0.35, R.tooling / 2 * s))}" fill="#ffffff" stroke="${INK}" stroke-width="0.25"/>`;
  const fid = ([x, y]) => `<circle cx="${n(x)}" cy="${n(y)}" r="${n(Math.max(0.3, R.fiducial / 2 * s))}" fill="#a8641f"/>`;
  over.push(...plan.tooling.map(([x, y]) => tool([px(x), py(y)])), ...plan.fiducials.map(([x, y]) => fid([px(x), py(y)])));

  const [l, r, t, b] = [px(0), px(width), py(height), py(0)];
  const [bx, by] = [px(cells.x[0]), py(cells.y.at(-1) + h)];
  const unsure = board.verified ? '' : ' (?)';
  const extension = (...p) => line(...p, SOFT, 0.13);
  const dims = [
    extension(l, b + 4, l, b + 11.5), extension(r, b + 4, r, b + 11.5), dimension(l, r, b + 10, `${exact(width)} mm${unsure}`, false),
    extension(l - 4, t, l - 11.5, t), extension(l - 4, b, l - 11.5, b), dimension(t, b, l - 10, `${exact(height)} mm${unsure}`, true),
    // One board, unless it is the panel.
    ...(width - w > EPS ? [extension(bx, t - 4, bx, t - 9.5), extension(bx + w * s, t - 4, bx + w * s, t - 9.5), dimension(bx, bx + w * s, t - 8, exact(w), false)] : []),
    ...(height - h > EPS ? [extension(r + 4, by, r + 11.5, by), extension(r + 4, by + h * s, r + 11.5, by + h * s), dimension(by, by + h * s, r + 10, exact(h), true)] : []),
  ];

  const x = split + 4, right = SHEET[0] - FRAME - 4;
  const facts = [
    ['Boards', `${plan.boards} (${plan.cols} × ${plan.rows})`],
    ['Panel size (mm)', `${exact(width)} × ${exact(height)}${unsure}`],
    ['Board size (mm)', `${exact(plan.rotate ? h : w)} × ${exact(plan.rotate ? w : h)}${unsure}`],
    ['Board rotation', plan.rotate ? '90°' : '0°'],
    ['Separation', separationLabel(plan)],
    ['Rails', rails === 'none' ? 'None' : `${n(rail)} mm, ${RAIL_LABELS[rails].toLowerCase()}`],
    ['Boards area (cm²)', n(tidy(plan.boards_area / 100, 2))],
    ['Panel area (cm²)', n(tidy(plan.panel_area / 100, 2))],
    ['Utilisation', `${n(plan.utilisation)}%`],
    ...(revision === null ? [] : [['BoardLab revision', String(revision)]]),
  ];
  let y = FRAME + 26;
  const table = facts.flatMap(([label, value]) => {
    y += 6;
    return [text(x, y - 1.8, label, { fill: SOFT }), text(right, y - 1.8, value, { anchor: 'end', bold: true, size: 2.9, width: 46 }), line(x, y, right, y, LINE, 0.1)];
  });
  const samples = [
    [`<rect x="-4" y="-1.6" width="8" height="3.2" fill="${BOARD}" stroke="${INK}" stroke-width="0.25"/><path d="M0 -1.1L0.9 1H-0.9Z" fill="${SOFT}"/>`, 'Board. The arrow points to its top edge'],
    ...(rail || (plan.scored && !plan.rectangular) ? [[`<rect x="-4" y="-1.6" width="8" height="3.2" ${railStyle}/>`, rail ? 'Rail or other material to remove' : 'Material outside the outline']] : []),
    ...(plan.scored ? [[`<path d="M-4 0H4" ${dash}/>`, `V-score (${plural(cuts.x.length + cuts.y.length, 'line')})`]] : []),
    ...(plan.tabs ? [[`<rect x="-4" y="-1.6" width="8" height="3.2" fill="${WASTE}" stroke="${SOFT}" stroke-width="0.1"/><g fill="${CUT}">${range(5).map(i => `<circle cx="${n(-2.8 + i * 1.4)}" cy="-1.6" r="0.45"/>`).join('')}</g>`, `${seams.every(q => q.tabs.every(t => t.holes.length)) ? 'Tab with mouse-bites' : 'Tab, narrow ones without holes'} (${plan.tabs})`]] : []),
    ...(plan.tooling.length ? [[`<circle r="1.2" fill="#ffffff" stroke="${INK}" stroke-width="0.25"/>`, `Tooling hole, ${R.tooling} mm (${plan.tooling.length})`], ['<circle r="0.8" fill="#a8641f"/>', `Fiducial, ${R.fiducial} mm (${plan.fiducials.length})`]] : []),
  ];
  y += 8;
  const legend = samples.flatMap(([mark, label]) => {
    y += 6;
    return [`<g transform="translate(${n(x + 5)} ${n(y - 1)})">${mark}</g>`, text(x + 12, y, label, { width: right - x - 12 })];
  });
  const heading = (at, top, value) => text(at, top, value, { size: 3.2, bold: true });
  let noteY = notesTop + 9;
  const notes = lines.flatMap((l, i) => {
    const out = [text(FRAME + 7, noteY, `${i + 1}.`, { anchor: 'end', bold: l.warn }), ...l.lines.map((value, k) => text(FRAME + 9, noteY + k * 3.6, value, { bold: l.warn, width: left - 11 }))];
    noteY += l.lines.length * 3.6 + 0.6;
    return out;
  });
  const label = `${title}: panel plan, ${plural(plan.boards, 'board')}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${SHEET[0]}mm" height="${SHEET[1]}mm" viewBox="0 0 ${SHEET.join(' ')}" font-family="Arial, 'Liberation Sans', Helvetica, sans-serif" fill="none" role="img" aria-label="${xml(label)}">`,
    `<title>${xml(label)}</title><defs>`, ...defs, '</defs><rect width="100%" height="100%" fill="#ffffff"/>',
    '<g id="panel">', ...under, `<g id="boards">${cells.y.map(v => `<use xlink:href="#row" y="${n(py(v))}"/>`).join('')}</g>`, ...over, '</g>',
    `<g id="dimensions" fill="${INK}">`, ...dims, '</g>',
    `<g fill="${INK}">`,
    text(FRAME + left / 2, FRAME + 6, 'PANEL PLAN · TOP VIEW', { size: 3.2, anchor: 'middle', bold: true }),
    text(FRAME + left / 2, notesTop - 3, `Scale ${scaleLabel(tidy(s, 4))} at 100% on A4`, { size: 2.6, anchor: 'middle', fill: SOFT }),
    text(x, FRAME + 5, 'PLANNING SKETCH, NOT FOR FABRICATION', { size: 2.4, fill: SOFT }),
    text(x, FRAME + 13, title, { size: 5, width: right - x, bold: true }),
    heading(x, FRAME + 22, 'PANEL'), ...table, ...legend,
    text(x, SHEET[1] - FRAME - 3, 'Generated by BoardLab · boardlab.vibedit.app', { size: 2.4, fill: SOFT }),
    heading(FRAME + 3, notesTop + 4.6, 'NOTES'), ...notes, '</g>',
    rect(FRAME, FRAME, SHEET[0] - 2 * FRAME, SHEET[1] - 2 * FRAME, `stroke="${INK}" stroke-width="0.5"`),
    line(split, FRAME, split, SHEET[1] - FRAME, INK, 0.35), line(FRAME, notesTop, split, notesTop, INK, 0.35), '</svg>',
  ].join('');
}

/** The file, and the figures without the drawing. */
export function exportPanel(board, options = {}, { title, revision } = {}) {
  const plan = planPanel(board, options);
  return {
    filename: `${fileSlug(board.name)}-panel-${plan.cols}x${plan.rows}.svg`,
    text: panelSvg(plan, { title: title || board.name, revision }),
    plan,
    info: {
      boards: plan.boards, cols: plan.cols, rows: plan.rows, rotate: plan.rotate,
      ...(plan.fit_mm === null ? {} : { fit_mm: plan.fit_mm, fits: plan.fits }),
      width_mm: plan.width, height_mm: plan.height,
      board_mm: [board.width, board.height].map(v => tidy(v)), outline_verified: board.verified, rectangular: plan.rectangular,
      separation: plan.separation, gap_mm: plan.gap, rails: plan.rails, rail_mm: plan.rail,
      boards_area_mm2: plan.boards_area, panel_area_mm2: plan.panel_area, utilisation_percent: plan.utilisation,
      ...(plan.separation === 'v-score' ? { v_score_mm: plan.cuts } : { tabs: plan.tabs }),
      tooling_holes_mm: plan.tooling, fiducials_mm: plan.fiducials,
      warnings: plan.warnings, notes: plan.notes,
    },
  };
}

/** The reply of the read-only plan_panel tool in both command queues. */
export function panelForBoard(args, current, symbols, { revision, title }, limitBytes = 65_536) {
  const { include_svg = true, ...options } = args;
  if (typeof include_svg !== 'boolean') throw new Error('plan_panel include_svg must be a boolean.');
  if (['cols', 'rows', 'fit_mm'].every(key => options[key] === undefined)) options.fit_mm = R.price_step;
  const { filename, text: svg, info } = exportPanel(readPanelBoard(current, symbols), options, { revision, title });
  const asked = `${info.cols} × ${info.rows} boards, ${info.separation === 'v-score' ? 'V-score' : `mouse-bite tabs across a ${n(info.gap_mm)} mm gap`}, ` +
    `${info.rail_mm ? `${n(info.rail_mm)} mm rails ${info.rails === 'frame' ? 'all round' : 'on the left and right'}` : 'no rails'}, panel ${n(info.width_mm)} × ${n(info.height_mm)} mm`;
  // An agent asked to panelize expects panel Gerbers. Say what a manufacturer takes instead.
  const how_to_order = `BoardLab writes no panel Gerbers, and a manufacturer does not need them: send the single-board files from export_files({ kind: "fab" }) ` +
    `and ask for a panel of ${asked}, with the manufacturer’s own panel option (at JLCPCB “Panel by JLCPCB”${info.rail_mm ? ', with Edge Rails for the rails' : ''}). ` +
    'Hand this plan over with the order. Nothing is ordered from here.';
  const reply = { target: 'current', revision, filename, how_to_order, ...info };
  if (!include_svg) return reply;
  const whole = { ...reply, svg };
  if (new TextEncoder().encode(JSON.stringify(whole)).length <= limitBytes) return whole;
  return { ...reply, svg_omitted: 'The drawing is over the 64 KiB inline limit. Use Download Panel SVG under Export → Panelization.' };
}
