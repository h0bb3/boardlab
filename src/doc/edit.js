// SPDX-License-Identifier: GPL-3.0-only
// Manual routing: draw, move and remove tracks and vias in a .kicad_pcb. The router only reads the
// result, so its DRC decides. Shared by the browser tab and headless MCP.

import { TOOLS } from '../api/schema.js';
import { asRead, bareTrack, copperIn, copperSelection, padBox, readCopper, refuseTwins, trackKey, units, viaKey } from './copper.js';
import { displayPcbText, fmtMm, fmtOpenConnections } from './explain.js';
import { crossings, gap, insidePolygon, offTrack, padShape, pointToSegment, shapeOf, trackPath, trackShape, viaShape } from './geometry.js';
import { hiddenHits, readHidden } from './hidden.js';
import { isBox, listNets, markedCopper, proposalFrom } from './reroute.js';
import { sha256Hex } from '../router/wasi.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

const round = mm => units(mm) / 1e4;
const roundPoint = ([x, y]) => [round(x), round(y)];
const same = (a, b) => units(a[0]) === units(b[0]) && units(a[1]) === units(b[1]);
const shift = ([x, y], [dx, dy]) => roundPoint([x + dx, y + dy]);
const show = ([x, y]) => `(${round(x)}, ${round(y)})`;
const isPoint = p => Array.isArray(p) && p.length === 2 && p.every(c => Number.isFinite(c) && Math.abs(c) < 1e5);

/** Everything copper on the board: { what, net, layers (null for all), shape }. */
function objects(inspect) {
  const layers = inspect.layers.map(l => l.name);
  const nets = new Map(inspect.nets.map(n => [n.id, n.name]));
  const copper = copperIn(inspect);
  return [
    ...inspect.pads.map(p => ({
      what: `pad ${p.comp_ref}.${p.pin_name}`, net: nets.get(p.net_id) || '', layers: p.layers.map(l => layers[l]), shape: padShape(p),
      smd: p.is_smd, hole: p.drill_mm > 0 ? { pts: [[p.x_mm, p.y_mm]], r: p.drill_mm / 2 } : null,
    })),
    ...copper.tracks.map(t => ({ what: 'track', key: trackKey(t), net: t.net, layers: [t.layer], shape: trackShape(t) })),
    ...copper.vias.map(v => ({ what: 'via', key: viaKey(v), net: v.net, layers: null, shape: viaShape(v) })),
  ];
}

const shareLayer = (item, other) => item.at || !other.layers || other.layers.includes(item.layer);

// ---------------------------------------------------------------------------
// Arguments

/** A misspelt argument must not widen what a call changes. */
export function requireKnownArgs(name, args) {
  const known = Object.keys(TOOLS.find(t => t.name === name).input.properties);
  const extra = Object.keys(args).filter(key => !known.includes(key));
  if (extra.length) throw new Error(`${name} has no argument ${extra.map(k => `"${k}"`).join(', ')}. It takes ${known.join(', ')}.`);
}

function projectMinimum(proBytes) {
  let rules;
  try {
    rules = JSON.parse(dec.decode(proBytes ?? new Uint8Array())).board.design_settings.rules;
  } catch {
    // Without a readable project file only the tools' own limits apply.
  }
  const mm = key => (Number.isFinite(rules?.[key]) ? Math.max(0, rules[key]) : 0);
  return { track_width_mm: mm('min_track_width'), via_diameter_mm: mm('min_via_diameter'), via_drill_mm: mm('min_through_hole_diameter') };
}

function findNet(inspect, name) {
  if (typeof name !== 'string' || !name) throw new Error('net must be a net name.');
  const net = inspect.nets.find(n => n.name === name) ?? inspect.nets.find(n => displayPcbText(n.name) === name);
  if (net) return net;
  const wanted = name.toLowerCase().replace(/^\//, '');
  const close = inspect.nets.map(n => n.name).filter(n => n.toLowerCase().includes(wanted)).slice(0, 5);
  throw new Error(`Net "${name}" is not on this PCB.${close.length ? ` Did you mean ${close.map(n => `"${n}"`).join(', ')}?` : ' get_copper with an area_mm shows the nets there.'}`);
}

function requireLayer(inspect, layer) {
  const signal = inspect.layers.filter(l => l.is_signal).map(l => l.name);
  if (!signal.includes(layer)) throw new Error(`Layer "${layer}" does not take tracks. Use ${signal.map(l => `"${l}"`).join(', ')}.`);
}

function requireSize(value, name, min, max, projectMin) {
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${name} must be from ${min} to ${max} mm.`);
  if (value < projectMin - 1e-6) throw new Error(`${name} is ${fmtMm(value, 3)}, below the ${fmtMm(projectMin, 3)} minimum in this project's rules.`);
  return round(value);
}

function requireOnBoard(inspect, points) {
  for (const p of points) {
    if (insidePolygon(p, inspect.outline_mm)) continue;
    const b = inspect.bounds_mm;
    const hint = insidePolygon([p[0], -p[1]], inspect.outline_mm) ? ' Y points up here, so KiCad\'s Y needs the opposite sign.' : '';
    throw new Error(`${show(p)} is outside the board, which spans x ${round(b.min_x)} to ${round(b.max_x)} and y ${round(b.min_y)} to ${round(b.max_y)} mm.${hint}`);
  }
}

/** The copper a call names: exact tracks and vias, or nets, an area or the marking. */
function chooseCopper(inspect, args, selection) {
  const { tracks = [], vias = [], nets, area_mm: area } = args;
  const exact = args.tracks !== undefined || args.vias !== undefined;
  if (!Array.isArray(tracks) || tracks.some(t => !t || typeof t.net !== 'string' || typeof t.layer !== 'string' || !isPoint(t.from) || !isPoint(t.to) || (t.mid !== undefined && !isPoint(t.mid)))) {
    throw new Error('tracks must be a list of { net, layer, from: [x, y], to: [x, y] }, as get_copper gives them.');
  }
  if (!Array.isArray(vias) || vias.some(v => !v || typeof v.net !== 'string' || !isPoint(v.at))) {
    throw new Error('vias must be a list of { net, at: [x, y] }, as get_copper gives them.');
  }
  if (!exact) return markedCopper(inspect, args, selection);
  if (!tracks.length && !vias.length) throw new Error('tracks and vias are empty. Name what to change, or leave them out to use nets, area_mm or the marking.');
  if (nets !== undefined || area !== undefined) throw new Error('Name copper with tracks and vias, or with nets and area_mm, but not both.');
  const copper = copperIn(inspect);
  // A curved track can be named by its ends alone, unless two share them.
  const onlyCurve = item => {
    const found = copper.tracks.filter(t => t.mid && trackKey({ ...t, mid: null }) === trackKey(item));
    return found.length === 1 ? found[0] : null;
  };
  const known = new Map([...copper.tracks.map(t => [trackKey(t), t]), ...copper.vias.map(v => [viaKey(v), v])]);
  const pick = (list, key, describe) => [...new Set(list.map(item => {
    const net = findNet(inspect, item.net).name;
    const found = known.get(key({ ...item, net })) ?? (item.mid || item.at ? null : onlyCurve({ ...item, net }));
    if (!found) throw new Error(`There is no ${describe(item)}. Read the current copper with get_copper.`);
    return found;
  }))];
  return copperSelection({
    tracks: pick(tracks, trackKey, t => `track on ${t.net} (${t.layer}) from ${show(t.from)} to ${show(t.to)}`),
    vias: pick(vias, viaKey, v => `via on ${v.net} at ${show(v.at)}`),
  });
}

// ---------------------------------------------------------------------------
// The file. Its Y axis points down.

const xy = ([x, y]) => `${round(x).toFixed(4)} ${(round(-y) + 0).toFixed(4)}`;

function writeCopper(file, { tracks = [], vias = [] }, layers, text) {
  let serial = 0;
  const uuid = () => {
    let id;
    do id = `b0a2d1ab-0000-4000-8000-${(++serial).toString(16).padStart(12, '0')}`; while (text.includes(id));
    return id;
  };
  const netId = net => {
    const id = file.netIds.get(net);
    if (id === undefined) throw new Error(`Net "${net}" has no number in the PCB file, so new copper cannot be written to it.`);
    return id;
  };
  return [
    ...tracks.map(t => `\t(segment (start ${xy(t.from)}) (end ${xy(t.to)}) (width ${t.width_mm}) (layer "${t.layer}") (net ${netId(t.net)}) (uuid "${uuid()}"))\n`),
    ...vias.map(v => `\t(via (at ${xy(v.at)}) (size ${round(2 * v.radius_mm)}) (drill ${v.drill_mm}) (layers "${layers[0]}" "${layers.at(-1)}") (net ${netId(v.net)}) (uuid "${uuid()}"))\n`),
  ].join('');
}

/** Replace forms in place, so a moved track keeps its width, UUID and other settings. */
function rewrite(text, changes, added) {
  let out = '';
  let copied = 0;
  for (const { start, end, next } of [...changes].sort((a, b) => a.start - b.start)) {
    out += text.slice(copied, start) + next;
    copied = end;
  }
  out += text.slice(copied);
  const close = out.lastIndexOf(')');
  return `${out.slice(0, close).trimEnd()}\n${added}${out.slice(close)}`;
}

// An arc's three points move as they stand in the file, since rounding them would change its shape.
const moveArc = (form, [dx, dy]) => form.replace(/(\(\s*(?:start|mid|end)\s+)([^\s()]+)\s+([^\s()]+)/g, (_, head, x, y) =>
  `${head}${Number((Number(x) + dx).toFixed(6))} ${Number((Number(y) - dy).toFixed(6))}`);
const setPoint = (form, name, point) => form.replace(new RegExp(String.raw`(\(\s*${name}\s+)[^\s()]+\s+[^\s()]+`), (_, head) => head + xy(point));

// ---------------------------------------------------------------------------
// Moving. What was connected stays connected: loose neighbours stretch along, and a new track
// joins the old point to the new one where a pad, another via or a passing track stays behind.

function moveCopper(file, inspect, chosen, by) {
  const wanted = new Set([...chosen.tracks.map(trackKey), ...chosen.vias.map(viaKey)]);
  const moving = [...file.tracks, ...file.vias].filter(item => wanted.has(item.key));
  if (moving.some(item => item.locked)) throw new Error('Some of that copper is locked in KiCad, so nothing was moved.');
  const movingSet = new Set(moving);
  const layers = inspect.layers.map(l => l.name);
  // The saved middle of an arc is rounded, so its curve is a little less exact.
  const onTrack = (p, t) => offTrack(p, t) < (t.mid ? 1e-3 : 2e-4);
  const others = net => ({
    tracks: file.tracks.filter(t => t.net === net && !movingSet.has(t)),
    vias: file.vias.filter(v => v.net === net && !movingSet.has(v)),
    pads: inspect.pads.filter(p => p.net_id === inspect.nets.find(n => n.name === net)?.id),
  });
  const around = new Map(chosen.nets.map(net => [net, others(net)]));

  // Points where something may be connected to the moving copper.
  const joints = new Map();
  const joint = (net, layer, at, width, via = false) => {
    const key = `${net}|${layer}|${units(at[0])},${units(at[1])}`;
    const known = joints.get(key);
    joints.set(key, { net, layer, at, width: known?.width ?? width, via: via || !!known?.via });
  };
  const defaultWidth = net => inspect.nets.find(n => n.name === net)?.track_width_mm ?? 0.25;
  for (const item of moving) {
    const near = around.get(item.net);
    const moved = item.at ? null : { ...item, path: trackPath(item).map(([x, y]) => [x + by[0], y + by[1]]) };
    if (item.at) {
      for (const layer of layers) joint(item.net, layer, item.at, null, true);
      continue;
    }
    joint(item.net, item.layer, item.from, item.width_mm);
    joint(item.net, item.layer, item.to, item.width_mm);
    for (const t of near.tracks) {
      if (t.layer === item.layer) for (const p of [t.from, t.to]) if (onTrack(p, item)) joint(item.net, item.layer, p, t.width_mm);
      // Tracks that cross are connected, although neither ends there.
      if (t.layer !== item.layer || [t.from, t.to].some(p => onTrack(p, item)) || [item.from, item.to].some(p => onTrack(p, t))) continue;
      const [at] = crossings(item, t);
      if (at && !crossings(moved, t).length) joint(item.net, item.layer, roundPoint(at), Math.min(item.width_mm, t.width_mm));
    }
    for (const v of near.vias) if (onTrack(v.at, item)) joint(item.net, item.layer, v.at, item.width_mm);
    for (const p of near.pads) {
      const at = [p.x_mm, p.y_mm];
      if (p.layers.includes(layers.indexOf(item.layer)) && onTrack(at, item)) joint(item.net, item.layer, at, item.width_mm);
    }
  }

  const crosses = (a, b) => crossings(a, b).some(at => ![b.from, b.to].some(p => Math.hypot(p[0] - at[0], p[1] - at[1]) < 1e-3));
  // A track with something else along it would leave that behind if one end moved.
  const carries = (t, at) => {
    const far = same(t.from, at) ? t.to : t.from;
    const own = trackShape(t);
    const near = around.get(t.net);
    const apart = p => !same(p, at) && !same(p, far);
    return [...near.tracks, ...moving.filter(m => !m.at && m.net === t.net)]
      .some(o => o !== t && o.layer === t.layer && ([o.from, o.to].some(p => apart(p) && gap({ pts: [p], r: o.width_mm / 2 }, own) <= 0) || crosses(o, t))) ||
      [...near.vias, ...moving.filter(m => m.at && m.net === t.net)].some(v => apart(v.at) && pointToSegment(v.at, t.from, t.to) <= t.width_mm / 2) ||
      near.pads.some(p => p.layers.includes(layers.indexOf(t.layer)) && gap({ pts: [far], r: 0 }, padShape(p)) > 0 && gap(own, padShape(p)) <= 0);
  };
  const ends = new Map(); // unmoved track → its new { from, to }
  const bridges = [];
  const joined = new Set();
  for (const { net, layer, at, width, via } of joints.values()) {
    const next = shift(at, by);
    const near = around.get(net);
    const touching = near.tracks.filter(t => t.layer === layer && onTrack(at, t));
    const loose = touching.filter(t => !t.locked && !t.mid && !same(t.from, t.to) && (same(t.from, at) || same(t.to, at)) && !carries(t, at));
    const dot = { pts: [at], r: 0 };
    const nextDot = { pts: [next], r: 0 };
    const pads = near.pads.filter(p => p.layers.includes(layers.indexOf(layer)) && gap(dot, padShape(p)) <= 0);
    const leaving = pads.filter(p => gap(nextDot, padShape(p)) > 0);
    const stays = [...near.vias.filter(v => same(v.at, at)), ...leaving, ...touching.filter(t => !loose.includes(t))];
    if (stays.length) {
      // A moving via joins the layers, so one new track is enough to reach a through pad.
      if (!via || stays.some(s => !joined.has(s))) bridges.push({ net, layer, width_mm: width ?? touching[0]?.width_mm ?? defaultWidth(net), from: at, to: next });
      stays.forEach(s => joined.add(s));
      continue;
    }
    if (pads.length) continue;
    for (const t of loose) {
      const now = ends.get(t) ?? { from: t.from, to: t.to };
      ends.set(t, { from: same(t.from, at) ? next : now.from, to: same(t.to, at) ? next : now.to });
    }
  }
  return { moving, ends, bridges };
}

// ---------------------------------------------------------------------------

const nameOf = item => (item.at
  ? `The via at ${show(item.at)}`
  : `The ${item.mid ? 'curved ' : ''}track from ${show(item.from)} to ${show(item.to)} on ${item.layer}`);

function hit(item, other, free, limit) {
  if (!other) return `${nameOf(item)} crosses a cutout in the board, or is too close to its edge.`;
  const what = `${other.what}${other.net ? ` on ${displayPcbText(other.net)}` : ' without a net'}`;
  return free <= 0
    ? `${nameOf(item)} would short ${displayPcbText(item.net)} to ${what}.`
    : `${nameOf(item)} is ${fmtMm(free, 3)} from ${what} and needs more than ${fmtMm(limit, 3)}.`;
}

/** What new copper runs into, in words an agent can act on. */
function collisions(inspect, items) {
  const all = objects(inspect);
  const need = net => inspect.nets.find(n => n.name === net)?.clearance_mm ?? inspect.rules_mm.default_clearance;
  const found = [];
  for (const item of items) {
    const name = nameOf(item);
    // The router's checks allow half a unit less than the rule.
    const close = ({ free, limit }) => free < limit + 6e-5;
    const near = all
      .filter(o => o.net !== item.net && shareLayer(item, o))
      .map(o => ({ o, free: gap(shapeOf(item), o.shape), limit: Math.max(need(item.net), need(o.net)) }))
      .filter(close)
      .sort((a, b) => a.free - b.free);
    for (const { o, free, limit } of near.slice(0, 3)) found.push(hit(item, o, free, limit));
    // A via has more rules, also against its own net.
    for (const o of item.at ? all.filter(o => o.key !== viaKey(item)) : []) {
      if (o.net === item.net && (o.smd || o.what === 'via')) {
        const free = gap(viaShape(item), o.shape);
        if (o.smd && close({ free, limit: need(item.net) })) found.push(`${name} is too close to ${o.what} on the same net. Put it beside the pad and join them with a track.`);
        if (!o.smd && close({ free, limit: inspect.rules_mm.default_clearance })) found.push(`${name} is too close to another via on the same net.`);
      } else if (o.hole && close({ free: gap({ pts: [item.at], r: item.drill_mm / 2 }, o.hole), limit: inspect.rules_mm.hole_clearance })) {
        found.push(`${name} has its hole too close to the hole in ${o.what}.`);
      }
    }
    for (const k of inspect.keepouts) {
      if (item.at ? !k.via_keepout : !k.trace_keepout) continue;
      if (!item.at && inspect.layers[k.layer]?.name !== item.layer) continue;
      if (gap(shapeOf(item), { pts: k.pts, r: 0, filled: true }) <= 0) {
        found.push(`${name} enters a keepout area.`);
        break;
      }
    }
  }
  return found;
}

/** Refuse the edit if any copper in a new place breaks a rule. Errors elsewhere were there before. */
function refuse({ inspect, drc }, hidden, items, added) {
  const keyOf = item => (item.at ? viaKey(item) : trackKey(item));
  const keys = new Set(items.map(keyOf));
  const fresh = new Set(added.map(keyOf));
  const copper = new Map([
    ...inspect.traces.map(t => [t.id, copperIn({ ...inspect, traces: [t], vias: [] }).tracks.map(trackKey)]),
    ...inspect.vias.map(v => [v.id, copperIn({ ...inspect, traces: [], vias: [v] }).vias.map(viaKey)]),
  ]);
  const read = new Set([...copper.values()].flat());
  if ([...keys].some(key => !read.has(key))) throw new Error('The changed copper could not be found again in the PCB file, so it could not be checked. Nothing was changed.');
  // A track that was too narrow before may still be moved.
  const issues = drc.issues.filter(i => i.severity === 'error' &&
    i.items.some(id => copper.get(id)?.some(k => (i.code === 'track_width' ? fresh : keys).has(k))));
  const unseen = hiddenHits(inspect, hidden, items, hit);
  if (!issues.length && !unseen.length) return;
  const reasons = [...unseen, ...(issues.length ? collisions(inspect, items) : [])];
  // Edges, holes and anything the distances above do not cover.
  const explained = reasons.length ? issues.filter(i => i.code !== 'clearance') : issues;
  for (const i of explained) reasons.push(`${displayPcbText(i.title)} at ${show(i.location_mm)}: ${displayPcbText(i.message)}`);
  const all = [...new Set(reasons)];
  throw new Error(`${all.slice(0, 6).join(' ')}${all.length > 6 ? ` And ${all.length - 6} more.` : ''} Nothing was changed.`);
}

/**
 * @param {string} name add_track, add_via, move_copper or remove_copper
 * @param {object} board approved revision, or the pending proposal to change further
 * @param {object} approved approved revision, which the new proposal is compared with
 * @param {object} args the tool's arguments
 * @param {object} selection what the user marked, if anything
 * @param {Function} inspect reads a board file and runs DRC
 */
export async function editCopper(name, { board, approved, args, selection = null, inspect }) {
  if (board.format !== 'kicad_pcb') {
    throw new Error('Only KiCad boards can be routed by hand. A Specctra .dsn keeps its routing in a separate .ses file.');
  }
  requireKnownArgs(name, args);
  const least = projectMinimum(board.proBytes);
  const files = { filename: board.filename, proBytes: board.proBytes, druBytes: board.druBytes };
  const text = dec.decode(board.boardBytes);
  const file = readCopper(text);
  const base = await inspect({ ...files, boardBytes: board.boardBytes });
  const now = base.inspect;
  const layers = now.layers.map(l => l.name);
  const notes = [];
  const changes = [];
  const added = { tracks: [], vias: [] };
  const placed = { tracks: [], vias: [] }; // copper with a new place, which is checked and marked
  let nets;
  let label;
  let done;

  if (name === 'add_track') {
    const net = findNet(now, args.net);
    requireLayer(now, args.layer);
    if (!Array.isArray(args.points) || args.points.length < 2 || args.points.length > 200 || !args.points.every(isPoint)) {
      throw new Error('points must be a list of 2 to 200 [x, y] positions in millimetres.');
    }
    const points = args.points.map(roundPoint);
    const width_mm = args.width_mm === undefined ? Math.max(net.track_width_mm, least.track_width_mm) : requireSize(args.width_mm, 'width_mm', 0.05, 20, least.track_width_mm);
    requireOnBoard(now, points);
    const tracks = points.slice(1).map((to, i) => ({ net: net.name, layer: args.layer, width_mm, from: points[i], to }));
    const there = new Set(file.tracks.map(t => t.key));
    for (const t of tracks) {
      if (same(t.from, t.to)) throw new Error(`points has ${show(t.from)} twice in a row.`);
      if (there.has(trackKey(t))) throw new Error(`There already is a track on ${args.net} from ${show(t.from)} to ${show(t.to)} on ${t.layer}.`);
      there.add(trackKey(t));
    }
    if (width_mm < net.track_width_mm - 1e-4) notes.push(`${fmtMm(width_mm, 3)} is narrower than the ${fmtMm(net.track_width_mm, 3)} rule for this net.`);
    added.tracks = placed.tracks = tracks;
    nets = [net.name];
    label = done = `Added track on ${listNets(nets)}`;
  } else if (name === 'add_via') {
    const net = findNet(now, args.net);
    if (!isPoint(args.at)) throw new Error('at must be an [x, y] position in millimetres.');
    if (layers.length < 2) throw new Error('This PCB has one copper layer, so a via connects nothing.');
    const at = roundPoint(args.at);
    const diameter = args.diameter_mm === undefined ? net.via_diameter_mm : requireSize(args.diameter_mm, 'diameter_mm', 0.2, 10, least.via_diameter_mm);
    const drill_mm = args.drill_mm === undefined ? net.via_drill_mm : requireSize(args.drill_mm, 'drill_mm', 0.1, 9.9, least.via_drill_mm);
    if (drill_mm >= diameter) throw new Error(`The ${fmtMm(drill_mm, 3)} drill must be smaller than the ${fmtMm(diameter, 3)} diameter.`);
    requireOnBoard(now, [at]);
    if (file.vias.some(v => same(v.at, at))) throw new Error(`There already is a via at ${show(at)}.`);
    added.vias = placed.vias = [{ net: net.name, at, radius_mm: diameter / 2, drill_mm }];
    nets = [net.name];
    label = done = `Added via on ${listNets(nets)}`;
  } else {
    const chosen = chooseCopper(now, args, selection);
    const keys = new Set([...chosen.tracks.map(trackKey), ...chosen.vias.map(viaKey)]);
    const items = [...file.tracks, ...file.vias].filter(item => keys.has(item.key));
    if (new Set(items.map(i => i.key)).size < keys.size) throw new Error('Some of that copper is not in the PCB file. Read it again with get_copper.');
    refuseTwins(items, chosen.tracks);
    nets = chosen.nets;
    if (name === 'remove_copper') {
      const free = items.filter(i => !i.locked);
      if (!free.length) throw new Error('All of that copper is locked in KiCad, so nothing was removed.');
      if (free.length < items.length) notes.push(`${items.length - free.length} locked in KiCad stayed in place.`);
      for (const i of free) changes.push({ ...i, next: '' });
      label = `Removed copper on ${listNets(nets)}`;
      const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
      done = `Removed ${count(free.filter(i => !i.at).length, 'track')} and ${count(free.filter(i => i.at).length, 'via')} on ${listNets(nets)}`;
    } else {
      if (!isPoint(args.by) || same(args.by, [0, 0])) throw new Error('by must be a [dx, dy] distance in millimetres, not [0, 0].');
      const by = roundPoint(args.by);
      const { moving, ends, bridges } = moveCopper(file, now, chosen, by);
      const move = (item, to) => {
        const form = text.slice(item.start, item.end);
        if (item.at) {
          changes.push({ ...item, next: setPoint(form, 'at', to.at) });
          const { radius_mm, drill_mm } = chosen.vias.find(v => viaKey(v) === item.key);
          placed.vias.push({ net: item.net, at: to.at, radius_mm, drill_mm });
        } else if (ends.has(item) && same(to.from, to.to)) {
          changes.push({ ...item, next: '' });
        } else {
          changes.push({ ...item, next: to.mid ? moveArc(form, by) : setPoint(setPoint(form, 'start', to.from), 'end', to.to) });
          placed.tracks.push(asRead({ net: item.net, layer: item.layer, width_mm: item.width_mm, ...to }));
        }
      };
      for (const item of moving) {
        // The same numbers as moveArc writes, so that they round as when the router reads them.
        const written = ([x, y]) => roundPoint([Number((x + by[0]).toFixed(6)), Number((y + by[1]).toFixed(6))]);
        const curve = item.mid && { from: written(item.from), to: written(item.to), mid: written(item.mid), path: trackPath(item).map(([x, y]) => [x + by[0], y + by[1]]) };
        move(item, item.at ? { at: shift(item.at, by) } : { from: shift(item.from, by), to: shift(item.to, by), ...curve });
      }
      for (const [item, to] of ends) move(item, to);
      const staying = new Set([...file.tracks, ...file.vias].filter(i => !moving.includes(i) && !ends.has(i)).map(i => i.key));
      const final = new Set();
      for (const item of [...placed.tracks, ...placed.vias]) {
        const key = item.at ? viaKey(item) : trackKey(item);
        if (staying.has(key) || final.has(key)) throw new Error(`${nameOf(item)} would lie exactly on another ${item.at ? 'via' : 'track'} of the same net. Remove one of them instead.`);
        final.add(key);
      }
      added.tracks = bridges.map(b => ({ ...b, width_mm: Math.max(b.width_mm, least.track_width_mm) })).filter(b => !staying.has(trackKey(b)) && !final.has(trackKey(b)));
      placed.tracks.push(...added.tracks);
      requireOnBoard(now, [...placed.tracks.flatMap(t => [t.from, t.to, ...(t.mid ? [t.mid] : [])]), ...placed.vias.map(v => v.at)]);
      if (ends.size) notes.push(`${ends.size === 1 ? 'One connected track was' : `${ends.size} connected tracks were`} stretched to follow.`);
      if (added.tracks.length) notes.push(`${added.tracks.length === 1 ? 'One track was' : `${added.tracks.length} tracks were`} added to stay connected to what did not move.`);
      label = `Moved copper on ${listNets(nets)}`;
      done = `Moved copper on ${listNets(nets)} by ${show(args.by)} mm`;
    }
  }

  const boardBytes = enc.encode(rewrite(text, changes, writeCopper(file, added, layers, text)));
  const result = await inspect({ ...files, boardBytes });
  refuse(result, readHidden(text, file.forms, now), [...placed.tracks, ...placed.vias], added.tracks);

  const proposal = await proposalFrom({
    board, approved, base, label, inspect,
    result: { ...result, boardBytes, sha256: await sha256Hex(boardBytes), ms: result.ms, engine: 'manual' },
  });
  const open = result.inspect.stats.open_connections;
  const opened = open - now.stats.open_connections;
  const issueKey = i => [i.code, i.layer, i.nets.join(), i.location_mm.map(c => c.toFixed(3)).join()].join('|');
  const old = new Set(base.drc.issues.map(issueKey));
  return {
    proposal,
    selection: copperSelection(placed),
    edited: {
      nets,
      ...(placed.tracks.length ? { tracks: placed.tracks.map(bareTrack) } : {}),
      ...(placed.vias.length ? { vias: placed.vias.map(v => ({ net: v.net, at: v.at, diameter_mm: round(2 * v.radius_mm), drill_mm: v.drill_mm })) } : {}),
      ...(name === 'add_track' ? { ends: trackEnds(result.inspect, placed.tracks) } : {}),
      open_connections: Object.fromEntries(nets.filter(Boolean).map(net => [net, result.inspect.nets.find(n => n.name === net).open_connections])),
      new_warnings: result.drc.issues.filter(i => i.severity === 'warning' && !old.has(issueKey(i))).slice(0, 10)
        .map(i => ({ code: i.code, message: displayPcbText(i.message), location_mm: i.location_mm })),
    },
    explanation: [
      `${done}.`,
      ...notes,
      opened > 0 ? `${fmtOpenConnections(opened)} more than before.` : opened < 0 ? `It closed ${fmtOpenConnections(-opened)}.` : '',
      `The board has ${fmtOpenConnections(open)}.`,
    ].filter(Boolean).join(' '),
  };
}

/** The answer to an edit, the same from both command queues. */
export function editReply(approved, { proposal, edited, explanation }) {
  const { passed, error_count, warning_count, unconnected_count } = proposal.drc;
  return {
    applied: false,
    proposal_ready: true,
    base_revision: approved.revision,
    edited,
    sha256: proposal.sha256,
    diff: { ...proposal.diff, changed_nets: proposal.diff.changed_nets.slice(0, 30) },
    drc: { passed, error_count, warning_count, unconnected_count },
    explanation,
    next_step: `The changes are pending. Edit further, or commit all of them with apply_proposal({ base_revision: ${approved.revision}, sha256: "${proposal.sha256}" }).`,
  };
}

/** What each end of a new track touches on its own net. */
function trackEnds(inspect, tracks) {
  const own = new Set(tracks.map(trackKey));
  const all = objects(inspect).filter(o => o.net === tracks[0].net && !own.has(o.key));
  const { layer, width_mm } = tracks[0];
  return [tracks[0].from, tracks.at(-1).to].map(at => ({
    at,
    touches: all.filter(o => shareLayer({ layer }, o) && gap({ pts: [at], r: width_mm / 2 }, o.shape) <= 1e-4).map(o => o.what).slice(0, 5),
  }));
}

/** Pads, tracks, vias, keepouts and rules on some nets or in an area, for routing by hand. */
export function describeCopper({ inspect, proBytes }, args) {
  requireKnownArgs('get_copper', args);
  const { nets, area_mm: area, limit = 100 } = args;
  if (area !== undefined && !isBox(area)) throw new Error('area_mm must be [min_x, min_y, max_x, max_y] in millimetres.');
  if (nets !== undefined && (!Array.isArray(nets) || nets.some(n => typeof n !== 'string'))) throw new Error('nets must be a list of net names.');
  if (nets?.length === 0) throw new Error('nets is empty. Name a net, or leave nets out and pass area_mm.');
  if (!nets && !area) throw new Error('Pass nets, area_mm or both.');
  const max = Math.max(1, Math.min(500, Math.round(Number(limit)) || 100));
  const wanted = nets?.length ? nets.map(n => findNet(inspect, n).name) : null;
  const layers = inspect.layers.map(l => l.name);
  const names = new Map(inspect.nets.map(n => [n.id, n.name]));
  const overlaps = ([x0, y0, x1, y1]) => !area || (x0 <= area[2] && x1 >= area[0] && y0 <= area[3] && y1 >= area[1]);
  const pads = inspect.pads
    .map(p => ({ p, net: names.get(p.net_id) || '', box: padBox(p) }))
    .filter(({ net, box }) => (!wanted || wanted.includes(net)) && overlaps(box));
  const copper = copperIn(inspect, area ?? null, { nets: wanted });
  const shown = new Set([...(wanted ?? []), ...pads.map(p => p.net), ...copper.tracks.map(t => t.net), ...copper.vias.map(v => v.net)]);
  const boxOf = pts => {
    const [xs, ys] = [pts.map(p => p[0]), pts.map(p => p[1])];
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };
  return {
    units: 'mm, X to the right and Y up (the opposite sign of Y in KiCad)',
    board_mm: [inspect.bounds_mm.min_x, inspect.bounds_mm.min_y, inspect.bounds_mm.max_x, inspect.bounds_mm.max_y],
    layers: inspect.layers.filter(l => l.is_signal).map(l => l.name),
    edge_clearance_mm: inspect.rules_mm.edge_clearance,
    project_minimum: projectMinimum(proBytes),
    nets: inspect.nets.filter(n => shown.has(n.name)).slice(0, max).map(n => ({
      name: n.name,
      track_width_mm: n.track_width_mm,
      clearance_mm: n.clearance_mm,
      via_diameter_mm: n.via_diameter_mm,
      via_drill_mm: n.via_drill_mm,
      open_connections: n.open_connections,
      has_pour: n.has_pour,
      missing: inspect.ratsnest.filter(w => w.net_id === n.id).slice(0, max).map(w => ({ from: w.from, to: w.to })),
    })),
    pads: pads.slice(0, max).map(({ p, net, box }) => ({
      pad: `${p.comp_ref}.${p.pin_name}`, net, at: [p.x_mm, p.y_mm], box_mm: box.map(round), layers: p.layers.map(l => layers[l]),
    })),
    tracks: copper.tracks.slice(0, max).map(bareTrack),
    vias: copper.vias.slice(0, max).map(v => ({ net: v.net, at: v.at, diameter_mm: round(2 * v.radius_mm), drill_mm: v.drill_mm })),
    keepouts: inspect.keepouts.filter(k => overlaps(boxOf(k.pts))).slice(0, max).map(k => ({
      layer: layers[k.layer], blocks: [...(k.trace_keepout ? ['tracks'] : []), ...(k.via_keepout ? ['vias'] : [])], points: k.pts,
    })),
    counts: { pads: pads.length, tracks: copper.tracks.length, vias: copper.vias.length, limit: max },
  };
}
