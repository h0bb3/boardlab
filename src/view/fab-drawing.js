// SPDX-License-Identifier: GPL-3.0-only
// A dimensioned fabrication drawing as a standalone SVG, true to scale in paper millimetres.
// Holes come from the Drills table and the outline from the same reading as the DFM check.
import { readBoard } from '../doc/dfm.js';
import { summarizeDrills } from '../doc/drills.js';
import { insidePolygon, pointToSegment } from '../doc/geometry.js';
import { child, children, parse, topLevelForms } from '../doc/kicad.js';
import { xml } from '../doc/pinout-svg.js';
import { fileSlug } from '../doc/project-file.js';

export const SOLDER_MASKS = Object.freeze(['Green', 'Black', 'Blue', 'Red', 'White', 'Yellow', 'Purple']);
export const SURFACE_FINISHES = Object.freeze(['ENIG', 'HASL lead-free', 'HASL (SnPb)', 'OSP', 'Immersion silver', 'Immersion tin']);
const MASK_COLOURS = { green: '#2f7d4f', black: '#2b3133', blue: '#2b5ca8', red: '#b23a32', white: '#f1f1ea', yellow: '#d9b52e', purple: '#6b4596' };

const SHEETS = [['A4', 297, 210], ['A3', 420, 297], ['A2', 594, 420], ['A1', 841, 594], ['A0', 1189, 841]];
const SCALES = [20, 10, 5, 4, 3, 2.5, 2, 1.5, 1, 1 / 1.5, 1 / 2, 1 / 2.5, 1 / 3, 1 / 4, 1 / 5, 1 / 10, 1 / 20];
// Without I, O and Q, which are easily read as digits.
const LETTERS = 'ABCDEFGHJKLMNPRSTUVWXYZ';
const INK = '#16282b', SOFT = '#4c6165', LINE = '#8a9b9e';
const FRAME = 7, COLUMN = 90, ROW = 4.6, CORE = 7, TITLE = 50;

const n = v => String(Number(v.toFixed(3)) + 0);
// Two decimals unless the third matters. Flattened curves are up to 1 µm too wide.
const mm = v => (Math.abs(v * 100 - Math.round(v * 100)) < 0.15 ? v.toFixed(2) : v.toFixed(3));
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const scaleLabel = s => (s >= 1 ? `${n(s)}:1` : `1:${n(1 / s)}`);

export function holeSymbol(index) {
  const letter = LETTERS[index % LETTERS.length];
  return index < LETTERS.length ? letter : holeSymbol(Math.floor(index / LETTERS.length) - 1) + letter;
}

// What a KiCad board states about its laminate. A missing value stays missing.
function readSpecification(board) {
  const spec = { title: '', rev: '', thickness: 0, stackup: [], finish: '', masks: [] };
  if (board.inspect.format !== 'kicad_pcb' || !board.boardBytes) return spec;
  const text = new TextDecoder().decode(board.boardBytes);
  for (const [start, end] of topLevelForms(text)) {
    const head = /^\(\s*(\w+)/.exec(text.slice(start, start + 32))?.[1];
    if (!['general', 'title_block', 'setup'].includes(head)) continue;
    const node = parse(text.slice(start, end));
    if (head === 'general') spec.thickness = Number(child(node, 'thickness')?.[1]) || 0;
    if (head === 'title_block') {
      spec.title = child(node, 'title')?.[1] ?? '';
      spec.rev = child(node, 'rev')?.[1] ?? '';
    }
    const stackup = head === 'setup' && child(node, 'stackup');
    if (!stackup) continue;
    const finish = child(stackup, 'copper_finish')?.[1] ?? '';
    // KiCad writes None until somebody has chosen a finish.
    if (!/^(none|user defined)?$/i.test(finish)) spec.finish = finish;
    for (const layer of children(stackup, 'layer')) {
      const name = layer[1], type = child(layer, 'type')?.[1] ?? '';
      const kind = /\.Mask$/.test(name) ? 'mask' : type === 'copper' ? 'copper' : /^(core|prepreg|dielectric)/i.test(type || name) ? 'dielectric' : '';
      if (!kind) continue;
      const colour = child(layer, 'color')?.[1] ?? '';
      if (kind === 'mask') spec.masks.push(/^not specified$/i.test(colour) ? '' : colour);
      const sizes = children(layer, 'thickness').map(t => Number(t[1])); // One for each sublayer.
      spec.stackup.push({
        kind, name, type,
        material: [...new Set(children(layer, 'material').map(m => m[1]))].join(' + '),
        epsilon_r: children(layer, 'epsilon_r').length === 1 ? Number(child(layer, 'epsilon_r')[1]) || null : null,
        thickness_mm: sizes.length && sizes.every(v => v > 0) ? Number(sizes.reduce((a, b) => a + b).toFixed(4)) : null,
      });
    }
  }
  return spec;
}

const DEFAULT = 'default', FILE = 'board file', CHOSEN = 'chosen';

function specify(board, options) {
  const file = readSpecification(board);
  const names = board.inspect.layers.map(l => l.name);
  const pick = (chosen, stated, fallback) => (chosen ? { value: chosen, source: CHOSEN }
    : stated ? { value: stated, source: FILE } : { value: fallback, source: DEFAULT });
  const masks = file.masks.filter(Boolean);
  const sameMasks = masks.length === file.masks.length && new Set(masks).size === 1;
  const solder_mask = pick(options.solder_mask, sameMasks ? masks[0] : masks.length ? file.masks.map(m => m || 'not specified').join(' top / ') + ' bottom' : '', 'Green');
  const surface_finish = pick(options.surface_finish, file.finish, 'ENIG');
  const thickness_mm = pick(0, file.thickness > 0 && file.thickness, 1.6);
  // An old stackup may describe another number of layers than the board has now.
  const own = file.stackup.filter(l => l.kind === 'copper').map(l => l.name).join() === names.join();
  let layers = own ? file.stackup : [];
  if (!own) {
    const two = names.length === 2;
    const mask = name => ({ kind: 'mask', name, type: 'Solder mask', material: '', epsilon_r: null, thickness_mm: null });
    layers = names.flatMap((name, i) => [
      ...(i ? [{
        kind: 'dielectric', name: `Dielectric ${i}`, type: two ? 'core' : '', material: 'FR-4', epsilon_r: null,
        // More layers leave the split between core and prepreg to the manufacturer.
        thickness_mm: two && thickness_mm.value > 0.07 ? Number((thickness_mm.value - 0.07).toFixed(4)) : null,
      }] : []),
      { kind: 'copper', name, type: 'copper', material: '', epsilon_r: null, thickness_mm: 0.035 },
    ]);
    layers = [mask('Top mask'), ...layers, mask('Bottom mask')];
  }
  const colours = options.solder_mask || !file.masks.length ? [solder_mask.value] : file.masks;
  let side = 0;
  layers = layers.map(l => (l.kind === 'mask' ? { ...l, colour: colours[side++ % colours.length] || solder_mask.value } : l));
  const add = list => list.reduce((total, l) => total + (l.thickness_mm ?? 0), 0);
  const sum = add(layers), bare = add(layers.filter(l => l.kind !== 'mask'));
  return {
    title: file.title, rev: file.rev, copper_layers: names.length, solder_mask, surface_finish, thickness_mm,
    stackup: { source: own ? FILE : DEFAULT, layers },
    // The board thickness may be stated with or without the solder mask.
    mismatch: own && layers.every(l => l.thickness_mm || l.kind === 'mask') && Math.min(...[sum, bare].map(v => Math.abs(v - thickness_mm.value))) > 0.02 ? sum : 0,
    rejected: !own && file.stackup.length > 0,
  };
}

function copperWeight(thickness) {
  if (!thickness) return '';
  const oz = thickness / 0.035, half = Math.round(oz * 2) / 2;
  return `${n(thickness * 1000)} µm${half && Math.abs(oz - half) < 0.06 ? ` (${half} oz)` : ''}`;
}

// The router keeps one drill size for vias that are nearly alike. The drawing shows what the file says.
function withDesignedVias(board, items) {
  const key = (x, y) => `${x.toFixed(3)},${y.toFixed(3)}`;
  const drills = new Map(items.filter(i => i.kind === 'via' && i.drill).map(i => [key(...i.drill.axis[0]), i.drill.d]));
  const vias = (board.inspect.vias ?? []).map(v => ({ ...v, drill_mm: drills.get(key(v.x_mm, v.y_mm)) ?? v.drill_mm }));
  return { ...board, inspect: { ...board.inspect, vias } };
}

const ringArea = ring => Math.abs(ring.reduce((sum, [x, y], i) => sum + x * ring.at(i - 1)[1] - y * ring.at(i - 1)[0], 0)) / 2;

// The size of BoardLab's outline Gerber when it does not follow the outline on the drawing, as with KiCad 5 arcs.
function otherGerber({ inspect }, contour, box) {
  const b = inspect.bounds_mm, own = inspect.outline_mm?.length >= 3 ? inspect.outline_mm : null;
  const [xs, ys] = own ? [0, 1].map(k => own.map(p => p[k])) : [[b.min_x, b.max_x], [b.min_y, b.max_y]];
  const other = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  const [w, h] = [other[2] - other[0], other[3] - other[1]];
  const area = ringArea(contour);
  const same = other.every((v, i) => Math.abs(v - box[i]) < 0.1) && Math.abs((own ? ringArea(own) : w * h) - area) < 0.01 * area;
  return same ? '' : `${mm(w)} × ${mm(h)} mm`;
}

/** Everything on the drawing, before it is laid out on a sheet. */
export function fabDrawingData(board, options = {}) {
  const { inspect } = board;
  const read = readBoard(board);
  const spec = specify(board, options);
  const summary = summarizeDrills(withDesignedVias(board, read.items));
  const b = inspect.bounds_mm;
  const box = read.outline ?? [b.min_x, b.min_y, b.max_x, b.max_y];
  const verified = Boolean(read.outline) && !read.missing.outline;
  const contour = read.contour ?? (read.edges.length ? null : inspect.outline_mm);
  const cutouts = read.contour ? read.loops.filter(l => l !== read.contour) : [];
  const holes = summary.groups.map((g, i) => ({ ...g, symbol: holeSymbol(i) }));
  const file = String(board.filename || inspect.design_name || 'board').split(/[/\\]/).pop();
  const name = file.replace(/\.(kicad_pcb|dsn)$/i, '');

  const all = holes.flatMap(g => g.holes);
  const onEdge = (p, ring) => ring.some((q, i) => pointToSegment(p, ring.at(i - 1), q) < 0.01);
  const onBoard = p => (contour
    ? [contour, ...cutouts].some(ring => onEdge(p, ring)) || (insidePolygon(p, contour) && !cutouts.some(ring => insidePolygon(p, ring)))
    : p[0] >= box[0] && p[0] <= box[2] && p[1] >= box[1] && p[1] <= box[3]);
  const beyond = all.filter(h => !onBoard([h.x_mm, h.y_mm])).length;
  const blind = read.items.filter(i => i.blind && !i.again).length;
  const count = test => holes.reduce((sum, g) => sum + (test(g) ? g.count : 0), 0);
  const slots = count(g => g.type === 'Slot' && g.plated), openSlots = count(g => g.type === 'Slot' && !g.plated);
  const tiny = count(g => g.plated && Math.round((g.slot_length_mm ?? g.diameter_mm) * 1000) < 100); // As in router/src/fab.rs.
  const npth = summary.by_type.NPTH;
  const defaults = [spec.thickness_mm, spec.solder_mask, spec.surface_finish, spec.stackup].some(s => s.source === DEFAULT);
  const dsn = inspect.format === 'dsn';
  const gerber = !dsn && contour && verified ? otherGerber(board, contour, box) : '';
  const layers = dsn ? '' : read.missing.layers ?? '';
  const warnings = [
    options.proposal && 'Unapproved routing proposal. Do not manufacture from this drawing.',
    !verified && `Board outline not verified. ${read.missing.outline ?? 'No closed board outline was found.'} Confirm the dimensions.`,
    dsn ? 'A Specctra DSN lacks reliable hole sizes, so the drill table can be incomplete. Use the original KiCad board.'
      : read.missing.drill && `The drill table can be incomplete or use default sizes. ${read.missing.drill}`,
    beyond > 0 && `${plural(beyond, 'hole')} in the table ${beyond === 1 ? 'lies' : 'lie'} outside the board or in a cutout.`,
    blind > 0 && `The table includes ${plural(blind, 'blind, buried or micro via')}. Their layer spans are not on this drawing, and BoardLab’s Excellon file drills them all the way through.`,
    npth > 0 && `BoardLab’s Excellon file leaves out the ${plural(npth, 'unplated round hole')} in this table.`,
    slots > 0 && `BoardLab’s Excellon file does not mill the ${plural(slots, 'plated slot')} in this table. It drills a round hole as wide as the slot is long, so correct the file before manufacturing.`,
    openSlots > 0 && `BoardLab’s Excellon file leaves out the ${plural(openSlots, 'unplated slot')} in this table.`,
    tiny > 0 && `BoardLab’s Excellon file leaves out the ${plural(tiny, 'hole')} under 0.1 mm in this table.`,
    gerber && `BoardLab’s outline Gerber does not match this outline. It measures ${gerber}, so do not use it for this board.`,
    !gerber && cutouts.length > 0 && `BoardLab’s outline Gerber leaves out the ${plural(cutouts.length, 'cutout')} on this drawing.`,
    layers && `${layers} Confirm the number of copper layers.`,
    spec.rejected && 'The stackup in the board file has other copper layers than the board, so it is not used. Confirm the solder mask and surface finish.',
    spec.mismatch > 0 && `The stackup adds up to ${mm(spec.mismatch)} mm, but the board thickness is ${mm(spec.thickness_mm.value)} mm. Confirm which one applies.`,
  ].filter(Boolean);
  const notes = [
    `All dimensions are in millimetres${dsn ? '' : ', to the centre of the board outline (Edge.Cuts)'}.`,
    `Datum 0,0 is the lower left corner of the outline: X ${mm(box[0])}, Y ${mm(box[1])} in the board’s Y-up coordinates${dsn ? '' : ' and Gerber files'}.`,
    'Hole sizes are as designed. Circles are plated holes, squares are unplated. A line through a symbol shows the direction of a slot. Letters belong to this drawing, not to a drill file.',
    ...(defaults ? ['Values marked * are BoardLab defaults, not stated in the board file. Confirm them before ordering.'] : []),
  ];
  return {
    name, file, title: spec.title || options.title || name, file_revision: spec.rev, revision: options.revision ?? null, proposal: Boolean(options.proposal), unsure_layers: Boolean(layers), date: options.date ?? '',
    box, verified, contour, cutouts, edges: read.contour && verified ? [] : read.edges,
    holes, summary, spec, notes, warnings,
  };
}

const WIDE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7ff\uf900-\ufaff\uff00-\uff60]|\p{Extended_Pictographic}/u;
// Close to Arial, with some room for the wider fonts of other systems.
function textWidth(text, size) {
  let width = 0;
  for (const c of text) width += WIDE.test(c) ? 1 : /[MW@%mw—…]/.test(c) ? 0.9 : /[A-Z]/.test(c) ? 0.7 : /[ .,:;'’|!()ijlft/·-]/.test(c) ? 0.33 : 0.57;
  return width * size * 1.06;
}

const clean = value => String(value ?? '').replaceAll('{slash}', '/').replace(/\s+/g, ' ').trim();

function wrap(value, size, width) {
  const lines = [''];
  for (const word of clean(value).split(' ')) {
    const longer = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
    if (!lines.at(-1) || textWidth(longer, size) <= width) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  return lines;
}

function text(x, y, value, { size = 2.6, width = 0, anchor = '', bold = false, fill = '', more = '' } = {}) {
  let shown = clean(value);
  if (width) {
    // Smaller letters first, then an ellipsis.
    size = Math.max(Math.min(size, 2.4), Math.min(size, size * width / textWidth(shown, size) || size));
    if (textWidth(shown, size) > width) {
      const chars = [...shown];
      while (chars.length > 1 && textWidth(`${chars.join('')}…`, size) > width) chars.pop();
      shown = `${chars.join('')}…`;
    }
  }
  return `<text x="${n(x)}" y="${n(y)}" font-size="${n(size)}"${anchor ? ` text-anchor="${anchor}"` : ''}${bold ? ' font-weight="bold"' : ''}${fill ? ` fill="${fill}"` : ''}${more}>${xml(shown)}</text>`;
}

const line = (x1, y1, x2, y2, stroke = INK, width = 0.18) => `<path d="M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}" stroke="${stroke}" stroke-width="${width}"/>`;
const rect = (x, y, w, h, attrs) => `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" ${attrs}/>`;

function arrow(x, y, dx, dy) { // The tip, and where it points.
  const [bx, by] = [x - dx * 2.6, y - dy * 2.6];
  return `<path d="M${n(x)} ${n(y)}L${n(bx + dy * 0.45)} ${n(by - dx * 0.45)}L${n(bx - dy * 0.45)} ${n(by + dx * 0.45)}Z" fill="${INK}"/>`;
}

// From a to b along one axis, at a fixed place on the other.
function dimension(a, b, at, label, vertical) {
  const p = (along, across) => (vertical ? [across, along] : [along, across]);
  const tight = b - a < 12; // Too short for the arrows, so they point in from outside.
  const parts = [line(...p(a - (tight ? 6 : 0), at), ...p(b + (tight ? 6 : 0), at))];
  for (const [end, way] of [[a, tight ? 1 : -1], [b, tight ? -1 : 1]]) parts.push(arrow(...p(end, at), ...p(way, 0)));
  const middle = (a + b) / 2;
  parts.push(vertical
    ? text(0, 0, label, { size: 3.4, anchor: 'middle', bold: true, more: ` transform="translate(${n(at - 1.3)} ${n(middle)}) rotate(-90)"` })
    : text(middle, at - 1.3, label, { size: 3.4, anchor: 'middle', bold: true }));
  return parts.join('');
}

// The distance from each hole to its nearest neighbour.
function spacing(holes) {
  const sorted = [...holes].sort((a, b) => a.x_mm - b.x_mm);
  return new Map(sorted.map((hole, i) => {
    let near = Infinity;
    for (const step of [-1, 1]) {
      for (let j = i + step; sorted[j] && Math.abs(sorted[j].x_mm - hole.x_mm) < near; j += step) {
        const d = Math.hypot(sorted[j].x_mm - hole.x_mm, sorted[j].y_mm - hole.y_mm);
        if (d >= 0.01) near = Math.min(near, d);
      }
    }
    return [hole, near];
  }));
}

function mark(symbol, plated, r) {
  const size = r * (symbol.length > 1 ? 1.05 : 1.45);
  const shape = plated ? `<circle r="${n(r)}" ` : `<rect x="${n(-r)}" y="${n(-r)}" width="${n(2 * r)}" height="${n(2 * r)}" `;
  return `${shape}fill="#ffffff" stroke="${INK}" stroke-width="0.16"/>${text(0, size * 0.36, symbol, { size, anchor: 'middle', bold: true })}`;
}

function layoutSheet(data) {
  const [w, h] = [data.box[2] - data.box[0], data.box[3] - data.box[1]];
  const rows = data.holes.length || 1;
  const stackHeight = data.spec.stackup.layers.reduce((sum, l) => sum + (l.kind === 'dielectric' ? CORE : ROW), 0);
  const column = 8 + ROW * (rows + 2) + 5 + 8 + stackHeight + 4;
  const spaces = spacing(data.holes.flatMap(g => g.holes));
  // The sheet suits most holes. A few tight pairs get smaller symbols of their own instead.
  const near = [...spaces.values()].sort((a, b) => a - b)[Math.floor(spaces.size / 10)] ?? Infinity;
  let best;
  for (const [name, width, height] of SHEETS) {
    const left = width - 2 * FRAME - COLUMN;
    const notes = [...data.warnings.map(t => [t, true]), ...data.notes.map(t => [t, false])]
      .map(([t, warn], i) => ({ warn, number: i + 1, lines: wrap(t, 2.6, left - 14) }));
    const noteHeight = Math.max(TITLE, 9 + notes.reduce((sum, { lines }) => sum + lines.length * 3.7 + 0.7, 0));
    const room = [left - 34, height - 2 * FRAME - noteHeight - 36];
    const scale = SCALES.find(s => w * s <= room[0] && h * s <= room[1]) ?? Math.min(room[0] / w, room[1] / h);
    const symbol = Math.max(0.5, Math.min(1.5, near * scale * 0.48));
    const fits = column + TITLE <= height - 2 * FRAME && room[1] > 20;
    const sheet = { name, width, height, left, notes, noteHeight, scale, symbol, spaces };
    if (!fits && name !== 'A0') continue;
    best ??= sheet;
    if (symbol > best.symbol * 1.05) best = sheet;
    // A larger sheet is worth it only while the letters are too small to read.
    if (best.symbol >= 0.9 || name === 'A2') break;
  }
  // Even A0 has a limit. A longer table then makes the sheet taller.
  if (column + TITLE > best.height - 2 * FRAME) Object.assign(best, { name: 'Custom', height: column + TITLE + 2 * FRAME });
  return best;
}

function boardView(data, sheet) {
  const { box, contour, cutouts, edges, holes } = data;
  const { scale, symbol } = sheet;
  const [w, h] = [(box[2] - box[0]) * scale, (box[3] - box[1]) * scale];
  const areaHeight = sheet.height - 2 * FRAME - sheet.noteHeight;
  const x0 = FRAME + 24 + (sheet.left - 34 - w) / 2, y0 = FRAME + 14 + (areaHeight - 36 - h) / 2;
  const at = ([x, y]) => [x0 + (x - box[0]) * scale, y0 + (box[3] - y) * scale];
  const path = (pts, close) => `M${pts.map(p => at(p).map(v => n(v)).join(' ')).join('L')}${close ? 'Z' : ''}`;
  const parts = [`<g id="board" clip-path="url(#view)">`];
  if (contour) parts.push(`<path id="outline" d="${[contour, ...cutouts].map(ring => path(ring, true)).join('')}" fill="#e8efed" fill-rule="evenodd" stroke="${INK}" stroke-width="0.4" stroke-linejoin="round"/>`);
  if (edges.length) parts.push(`<path d="${edges.map(e => path(e)).join('')}" stroke="${INK}" stroke-width="0.3"/>`);
  const defs = [], uses = [];
  holes.forEach((g, i) => {
    const kinds = new Map();
    const r = g.diameter_mm / 2 * scale, reach = ((g.slot_length_mm ?? g.diameter_mm) - g.diameter_mm) / 2 * scale;
    for (const hole of g.holes) {
      if (!Number.isFinite(hole.x_mm) || !Number.isFinite(hole.y_mm)) continue;
      const size = Number(Math.min(symbol, sheet.spaces.get(hole) * scale * 0.48).toFixed(2));
      const kind = `${size} ${reach ? hole.angle_deg : 0}`;
      if (!kinds.has(kind)) {
        const id = `h${i}${kinds.size ? `-${kinds.size}` : ''}`;
        kinds.set(kind, id);
        const turn = reach ? ` transform="rotate(${n(-hole.angle_deg)})"` : '';
        const real = rect(-reach - r, -r, 2 * (reach + r), 2 * r, `rx="${n(r)}" fill="#ffffff" stroke="${INK}" stroke-width="0.2"${turn}`);
        // The symbol can cover a whole slot, so a line shows which way it runs.
        const axis = Math.max(reach + r, size) + 1;
        const way = reach ? `<path d="M${n(-axis)} 0H${n(axis)}" stroke="${INK}" stroke-width="0.2"${turn}/>` : '';
        defs.push(`<g id="${id}">${real}${way}${mark(g.symbol, g.plated, size)}</g>`);
      }
      const [x, y] = at([hole.x_mm, hole.y_mm]);
      uses.push(`<use xlink:href="#${kinds.get(kind)}" x="${n(x)}" y="${n(y)}"/>`);
    }
  });
  parts.push(`<g id="holes">${uses.join('')}</g></g>`);

  const [left, right, top, bottom] = [x0, x0 + w, y0, y0 + h];
  const unsure = data.verified ? '' : ' (?)';
  parts.push(
    '<g id="dimensions">',
    ...[left, right].map(x => line(x, bottom + 1.5, x, bottom + 11.5, SOFT, 0.13)),
    ...[top, bottom].map(y => line(left - 1.5, y, left - 11.5, y, SOFT, 0.13)),
    dimension(left, right, bottom + 10, `${mm(box[2] - box[0])} mm${unsure}`, false),
    dimension(top, bottom, left - 10, `${mm(box[3] - box[1])} mm${unsure}`, true),
    `<g id="datum" transform="translate(${n(left)} ${n(bottom)})"><circle r="1.7" fill="#ffffff" stroke="${INK}" stroke-width="0.2"/>`,
    `<path d="M0 0V-1.7A1.7 1.7 0 0 1 1.7 0ZM0 0V1.7A1.7 1.7 0 0 1 -1.7 0Z" fill="${INK}"/><path d="M-3 0H3M0 -3V3" stroke="${INK}" stroke-width="0.13"/></g>`,
    text(left - 2.4, bottom + 4.6, '0,0', { size: 2.6, anchor: 'end', bold: true }),
    '</g>',
    text(FRAME + sheet.left / 2, FRAME + 7, 'BOARD OUTLINE AND DRILL PATTERN · TOP VIEW', { size: 3.2, anchor: 'middle', bold: true }),
    text(FRAME + sheet.left / 2, FRAME + areaHeight - 3.5, `Scale ${scaleLabel(scale)} at 100% on ${sheet.name} · Symbols mark hole centres and are not to scale`, { size: 2.6, anchor: 'middle', fill: SOFT }),
  );
  defs.push(`<clipPath id="view">${rect(FRAME, FRAME, sheet.left, areaHeight, '')}</clipPath>`);
  return { defs, parts };
}

const heading = (x, y, value) => text(x, y, value, { size: 3.2, bold: true });

function drillTable(data, x, y) {
  const { holes, summary } = data;
  const right = x + COLUMN - 8;
  const parts = [`<g id="drill-table">`, heading(x, y + 4.6, 'DRILL TABLE')];
  let top = y + 6.6;
  const cells = (values, options) => {
    const base = top + ROW - 1.4;
    parts.push(
      ...(values[0] ? [text(x + 4.5, base, values[0], { ...options, anchor: 'middle' })] : []),
      text(x + 12, base, values[1], options), text(x + 46, base, values[2], options),
      text(right - 1.5, base, values[3], { ...options, anchor: 'end' }),
    );
  };
  parts.push(rect(x, top, right - x, ROW, 'fill="#e3eae9"'));
  cells(['Sym.', 'Size (mm)', 'Type', 'Qty'], { size: 2.5, bold: true });
  top += ROW;
  for (const g of holes) {
    parts.push(`<g transform="translate(${n(x + 4.5)} ${n(top + ROW / 2)})">${mark(g.symbol, g.plated, 1.75)}</g>`);
    const type = g.type === 'Slot' ? `Slot, ${g.plated ? 'plated' : 'unplated'}` : g.type === 'Via' ? 'Via, plated' : g.type === 'PTH' ? 'PTH, plated' : 'NPTH, unplated';
    cells(['', g.size_label.replace(' mm', ''), type, String(g.count)], { size: 2.6 });
    top += ROW;
    parts.push(line(x, top, right, top, LINE, 0.1));
  }
  if (!holes.length) {
    cells(['', 'No holes found', '', '0'], { size: 2.6 });
    top += ROW;
  }
  cells(['', 'Total', '', String(summary.total_holes)], { size: 2.6, bold: true });
  parts.push(text(x + 26, top + ROW - 1.4, `${summary.plated_count} plated, ${summary.unplated_count} unplated`, { size: 2.6, bold: true }));
  top += ROW;
  parts.push(rect(x, y + 6.6, right - x, top - y - 6.6, `fill="none" stroke="${INK}" stroke-width="0.2"`), '</g>');
  return { parts, bottom: top };
}

function stackupTable({ spec }, x, y) {
  const right = x + COLUMN - 8, bar = x + 11, barWidth = 20;
  const star = spec.stackup.source === DEFAULT ? '*' : '';
  const parts = [`<g id="stackup">`, heading(x, y + 4.6, 'LAYER STACKUP'),
    text(right, y + 4.6, 'not to scale', { size: 2.4, anchor: 'end', fill: SOFT })];
  let top = y + 7;
  for (const l of spec.stackup.layers) {
    const height = l.kind === 'dielectric' ? CORE : ROW;
    const hex = /^#[\da-f]{6}/i.exec(l.colour ?? '')?.[0];
    const fill = l.kind === 'copper' ? '#d08a4a' : l.kind === 'mask' ? hex ?? MASK_COLOURS[l.colour?.toLowerCase()] ?? '#7f8f92' : 'url(#laminate)';
    const base = top + height / 2 + 0.9;
    const what = l.kind === 'copper' ? 'Copper'
      : l.kind === 'mask' ? `${hex ? hex.toLowerCase() : l.colour}${spec.solder_mask.source === DEFAULT ? '*' : ''}`
        : [`${l.material || 'Dielectric'}${l.type ? ` ${l.type}` : ''}${star}`, l.epsilon_r ? `εr ${n(l.epsilon_r)}` : ''].filter(Boolean).join(', ');
    const size = l.kind === 'copper' ? copperWeight(l.thickness_mm) || '—' : l.thickness_mm ? `${n(l.thickness_mm)} mm` : '—';
    parts.push(
      rect(bar, top, barWidth, height, `fill="${fill}" stroke="${INK}" stroke-width="0.15"`),
      l.kind === 'dielectric' ? '' : text(bar + barWidth + 2, base, l.name, { width: 17, size: 2.5, bold: l.kind === 'copper' }),
      text(bar + barWidth + (l.kind === 'dielectric' ? 2 : 20), base, what, { width: l.kind === 'dielectric' ? 36 : 17, size: 2.5 }),
      text(right, base, `${size}${l.thickness_mm ? star : ''}`, { size: 2.5, anchor: 'end' }),
    );
    top += height;
  }
  const value = spec.thickness_mm;
  parts.push(line(x + 5, y + 7, bar - 0.8, y + 7, SOFT, 0.13), line(x + 5, top, bar - 0.8, top, SOFT, 0.13),
    dimension(y + 7, top, x + 7, `${mm(value.value)}${value.source === DEFAULT ? '*' : ''}`, true), '</g>');
  return { parts, bottom: top };
}

function titleBlock(data, sheet) {
  const { spec, box } = data;
  const x = FRAME + sheet.left, top = sheet.height - FRAME - TITLE;
  const parts = [`<g id="title-block">`, rect(x, top, COLUMN, TITLE, `fill="#ffffff" stroke="${INK}" stroke-width="0.35"`),
    text(x + 2, top + 3.6, 'PCB FABRICATION DRAWING', { size: 2.2, fill: SOFT }),
    text(x + 2, top + 9.6, data.title, { size: 5, width: COLUMN - 4, bold: true })];
  const star = s => (s.source === DEFAULT ? '*' : '');
  const lab = data.revision === null ? '' : data.proposal ? `Proposal, not approved (Rev ${data.revision})` : `BoardLab Rev ${data.revision}`;
  const rows = [
    [[52, 'File', data.file], [38, 'Revision', [data.file_revision, lab].filter(Boolean).join(' · ') || '—']],
    [[40, 'Board size (mm)', `${mm(box[2] - box[0])} × ${mm(box[3] - box[1])}${data.verified ? '' : ' (?)'}`], [22, 'Copper layers', `${spec.copper_layers}${data.unsure_layers ? ' (?)' : ''}`], [28, 'Thickness (mm)', `${mm(spec.thickness_mm.value)}${star(spec.thickness_mm)}`]],
    [[45, 'Solder mask', `${spec.solder_mask.value}${star(spec.solder_mask)}`], [45, 'Surface finish', `${spec.surface_finish.value}${star(spec.surface_finish)}`]],
    [[22, 'Scale', scaleLabel(sheet.scale)], [22, 'Sheet', sheet.name], [46, 'Date', data.date || '—']],
  ];
  rows.forEach((row, i) => {
    const y = top + 12 + i * 8;
    parts.push(line(x, y, x + COLUMN, y));
    let left = x;
    row.forEach(([width, label, value], k) => {
      if (k) parts.push(line(left, y, left, y + 8));
      parts.push(text(left + 2, y + 2.9, label, { size: 2, fill: SOFT }), text(left + 2, y + 6.6, value, { size: 3, width: width - 3.5, bold: true }));
      left += width;
    });
  });
  parts.push(line(x, top + 44, x + COLUMN, top + 44), text(x + 2, top + 48, 'Generated by BoardLab · boardlab.vibedit.app', { size: 2.4, fill: SOFT }), '</g>');
  return parts;
}

/** The drawing as a standalone SVG on the smallest ISO sheet where it can be read. */
export function fabDrawingSvg(data, sheet = layoutSheet(data)) {
  const view = boardView(data, sheet);
  const split = FRAME + sheet.left;
  const drills = drillTable(data, split + 4, FRAME + 1);
  const stack = stackupTable(data, split + 4, drills.bottom + 3);
  const notesTop = sheet.height - FRAME - sheet.noteHeight;
  let y = notesTop + 9.4;
  const notes = sheet.notes.flatMap(({ warn, number, lines }) => {
    const out = [text(FRAME + 7, y, `${number}.`, { anchor: 'end', bold: warn }), ...lines.map((l, i) => text(FRAME + 9, y + i * 3.7, l, { width: sheet.left - 12, bold: warn }))];
    y += lines.length * 3.7 + 0.7;
    return out;
  });
  const label = `${data.title}: PCB fabrication drawing`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${sheet.width}mm" height="${n(sheet.height)}mm" viewBox="0 0 ${sheet.width} ${n(sheet.height)}" font-family="Arial, 'Liberation Sans', Helvetica, sans-serif" fill="none" role="img" aria-label="${xml(label)}">`,
    `<title>${xml(label)}</title>`,
    '<defs><pattern id="laminate" width="1.6" height="1.6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="1.6" height="1.6" fill="#efe6c4"/><path d="M0 0V1.6" stroke="#b8a566" stroke-width="0.3"/></pattern>',
    ...view.defs, '</defs>',
    '<rect width="100%" height="100%" fill="#ffffff"/>',
    `<g fill="${INK}">`, ...view.parts, ...drills.parts, ...stack.parts,
    `<g id="notes">`, heading(FRAME + 3, notesTop + 5, 'FABRICATION NOTES'), ...notes, '</g>',
    '</g>',
    rect(FRAME, FRAME, sheet.width - 2 * FRAME, sheet.height - 2 * FRAME, `stroke="${INK}" stroke-width="0.5"`),
    line(split, FRAME, split, sheet.height - FRAME, INK, 0.35), line(FRAME, notesTop, split, notesTop, INK, 0.35),
    `<g fill="${INK}">`, ...titleBlock(data, sheet), '</g></svg>',
  ].join('');
}

function checkOption(name, value, allowed) {
  if (value !== undefined && !allowed.includes(value)) throw new Error(`${name} must be one of ${allowed.join(', ')}. Leave it out to use the board file.`);
}

export function localDate(now = new Date()) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(v => String(v).padStart(2, '0')).join('-');
}

/** The file and a summary without the drawing itself. */
export function exportFabDrawing(board, { solder_mask, surface_finish, revision, title, proposal = false, date = localDate() } = {}) {
  if (!board?.inspect) throw new Error('No PCB is loaded or compiled yet. Call compile_to_pcb or load_board first.');
  checkOption('solder_mask', solder_mask, SOLDER_MASKS);
  checkOption('surface_finish', surface_finish, SURFACE_FINISHES);
  const data = fabDrawingData(board, { solder_mask, surface_finish, revision, title, proposal, date });
  const sheet = layoutSheet(data);
  const { box, spec, summary } = data;
  return {
    filename: `${fileSlug(data.name)}${proposal ? '-proposal' : ''}-fab-drawing.svg`,
    text: fabDrawingSvg(data, sheet),
    info: {
      title: data.title, date,
      width_mm: Number(mm(box[2] - box[0])), height_mm: Number(mm(box[3] - box[1])),
      outline_verified: data.verified, datum_mm: [box[0], box[1]].map(v => Number(v.toFixed(3))), cutouts: data.cutouts.length,
      sheet: sheet.name, scale: scaleLabel(sheet.scale),
      total_holes: summary.total_holes, plated_count: summary.plated_count, unplated_count: summary.unplated_count,
      drill_table: data.holes.map(g => ({
        symbol: g.symbol, tool: g.tool, diameter_mm: g.diameter_mm, slot_mm: g.slot_mm, type: g.type, plated: g.plated, count: g.count,
      })),
      copper_layers: spec.copper_layers, thickness_mm: spec.thickness_mm, solder_mask: spec.solder_mask, surface_finish: spec.surface_finish,
      stackup: spec.stackup, warnings: data.warnings, notes: data.notes,
    },
  };
}

/** The reply of the read-only fab_drawing tool in both command queues. */
export function fabDrawingForBoard(args, current, proposal, { revision, title }, limitBytes = 65_536) {
  const { target = 'current', include_svg = true } = args;
  if (!['current', 'proposal'].includes(target)) throw new Error('fab_drawing target must be "current" or "proposal".');
  if (typeof include_svg !== 'boolean') throw new Error('fab_drawing include_svg must be a boolean.');
  if (target === 'proposal' && !proposal) throw new Error('There is no pending routing proposal.');
  const entry = target === 'proposal' ? proposal : current;
  const { filename, text: svg, info } = exportFabDrawing(entry, { solder_mask: args.solder_mask, surface_finish: args.surface_finish, revision, title, proposal: target === 'proposal' });
  const reply = { target, revision, open_connections: entry.inspect.stats.open_connections, filename, ...info };
  if (!include_svg) return reply;
  const whole = { ...reply, svg };
  if (new TextEncoder().encode(JSON.stringify(whole)).length <= limitBytes) return whole;
  return { ...reply, svg_omitted: 'The drawing is over the 64 KiB inline limit. Use export_files with kind "fab_drawing" and download: true, or Download Fab drawing SVG in Export.' };
}
