// SPDX-License-Identifier: GPL-3.0-only
// Marked copper: which tracks and vias "this" refers to, and how to lift them out of a .kicad_pcb.
// Shared by the browser tab and headless MCP. Coordinates are inspect millimetres (Y up).

import { topLevelForms } from './kicad.js';
import { displayPcbText, fmtMm, fmtVias } from './explain.js';
import { boxShape, gap, trackLength, trackPath, trackShape, viaShape } from './geometry.js';

// Halves round away from zero, as when the router reads the file.
export const units = mm => Math.sign(mm) * Math.round(Math.abs(mm * 1e4)) + 0;
const pointKey = ([x, y]) => `${units(x)},${units(y)}`;

export function trackKey(t) {
  return [t.net, t.layer, ...[pointKey(t.from), pointKey(t.to)].sort(), ...(t.mid ? [pointKey(t.mid)] : [])].join('|');
}

/** The router gives a track without length one unit in X, so that it is still a spot of copper. */
export function asRead(t) {
  const spot = [t.to, t.mid ?? t.to].every(p => pointKey(p) === pointKey(t.from));
  return spot ? { ...t, to: [(units(t.from[0]) + 1) / 1e4, t.to[1]] } : t;
}

/** Different tracks can share a key: another width, or curves whose rounded points are the same.
 * Marking one of them must not change the others. */
export function refuseTwins(items, marked) {
  const count = new Map();
  for (const t of marked) count.set(trackKey(t), (count.get(trackKey(t)) ?? 0) + 1);
  const twins = new Map();
  for (const t of items.filter(i => !i.at)) twins.set(t.key, [...(twins.get(t.key) ?? []), t]);
  for (const [key, list] of twins) {
    const kinds = new Set(list.map(t => JSON.stringify([t.width_mm, t.from, t.mid, t.to])));
    if (kinds.size > 1 && list.length > count.get(key)) throw new Error(`Several tracks on ${displayPcbText(list[0].net) || 'no net'} lie on top of each other, so they cannot be told apart. Mark them all, or change them in KiCad.`);
  }
}

export function viaKey(v) {
  return `${v.net}|${pointKey(v.at)}`;
}

/** Every track. A routed trace is a polyline, a reloaded one a single segment. An arc stays one track. */
function listTracks(inspect) {
  const nets = new Map(inspect.nets.map(n => [n.id, n.name]));
  const tracks = [];
  for (const tr of inspect.traces || []) {
    const track = { net: nets.get(tr.net_id) || '', layer: inspect.layers[tr.layer].name, width_mm: tr.width_mm };
    if (tr.mid) tracks.push({ ...track, from: tr.pts[0], to: tr.pts.at(-1), mid: tr.mid, path: tr.pts });
    else for (let i = 1; i < tr.pts.length; i++) tracks.push({ ...track, from: tr.pts[i - 1], to: tr.pts[i] });
  }
  return tracks;
}

function listVias(inspect) {
  const nets = new Map(inspect.nets.map(n => [n.id, n.name]));
  return (inspect.vias || []).map(v => ({ net: nets.get(v.net_id) || '', at: [v.x_mm, v.y_mm], radius_mm: v.radius_mm, drill_mm: v.drill_mm }));
}

export function padBox(pad) {
  const s = pad.shape;
  let box;
  if (s.kind === 'circle') box = [s.cx - s.r, s.cy - s.r, s.cx + s.r, s.cy + s.r];
  else if (s.pts) {
    const grow = (s.w || 0) / 2;
    const xs = s.pts.map(p => p[0]);
    const ys = s.pts.map(p => p[1]);
    box = [Math.min(...xs) - grow, Math.min(...ys) - grow, Math.max(...xs) + grow, Math.max(...ys) + grow];
  } else box = [s.lx, s.ly, s.rx, s.uy];
  return [pad.x_mm + box[0], pad.y_mm + box[1], pad.x_mm + box[2], pad.y_mm + box[3]];
}

const inside = ([x, y], [x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

/** The tapped track with its bends, up to the nearest pad, via or junction. */
export function trackRun(inspect, trace, index) {
  const all = listTracks({ ...inspect, traces: inspect.traces.filter(t => t.net_id === trace.net_id && t.layer === trace.layer) });
  const [start] = listTracks({ ...inspect, traces: [trace.mid ? trace : { ...trace, pts: trace.pts.slice(index, index + 2) }] });
  const stops = [
    ...(inspect.pads || []).filter(p => p.net_id === trace.net_id && p.layers.includes(trace.layer)).map(padBox),
    ...(inspect.vias || []).filter(v => v.net_id === trace.net_id)
      .map(v => [v.x_mm - 1e-3, v.y_mm - 1e-3, v.x_mm + 1e-3, v.y_mm + 1e-3]),
  ];
  const run = new Map([[trackKey(start), start]]);
  for (let end of [start.from, start.to]) {
    while (!stops.some(box => inside(end, box))) {
      const here = pointKey(end);
      const meeting = all.filter(t => pointKey(t.from) === here || pointKey(t.to) === here);
      const next = meeting.find(t => !run.has(trackKey(t)));
      if (meeting.length !== 2 || !next) break;
      run.set(trackKey(next), next);
      end = pointKey(next.from) === here ? next.to : next.from;
    }
  }
  return [...run.values()];
}

/** Tracks and vias that touch the box [min_x, min_y, max_x, max_y], optionally on some nets only. */
export function copperIn(inspect, box = null, { nets = null, layers = null } = {}) {
  const wanted = item => (!nets || nets.includes(item.net)) && (!layers || !item.layer || layers.includes(item.layer));
  const touches = shape => !box || gap(shape, boxShape(box)) <= 0;
  return {
    tracks: listTracks(inspect).filter(t => wanted(t) && touches(trackShape(t))),
    vias: listVias(inspect).filter(v => wanted(v) && touches(viaShape(v))),
  };
}

/** The selection for marked copper, or null when nothing is marked. */
export function copperSelection({ tracks, vias }) {
  if (!tracks.length && !vias.length) return null;
  const nets = [...new Set([...tracks, ...vias].map(c => c.net))];
  // Many arcs have more points than a call can take as arguments.
  const bounds = [...tracks.flatMap(trackPath), ...vias.map(v => v.at)].reduce(([x0, y0, x1, y1], [x, y]) =>
    [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)], [Infinity, Infinity, -Infinity, -Infinity]);
  const length = Number(tracks.reduce((sum, t) => sum + trackLength(t), 0).toFixed(2));
  const named = nets.slice(0, 2).map(n => displayPcbText(n) || 'no net').join(', ');
  const parts = [];
  if (tracks.length) parts.push(`${tracks.length} track${tracks.length === 1 ? '' : 's'} (${fmtMm(length, 1)})`);
  if (vias.length) parts.push(fmtVias(vias.length));
  return {
    kind: 'copper',
    label: `Marked ${parts.join(', ')} · ${named}${nets.length > 2 ? ` +${nets.length - 2} nets` : ''}`,
    net: nets.length === 1 ? nets[0] : '',
    nets,
    length_mm: length,
    bounds_mm: bounds,
    tracks,
    vias,
  };
}

/** Add copper to a marking. A tap on something already marked takes it away again. */
export function mergeCopper(selection, added, { toggle = false } = {}) {
  const merge = (old = [], extra, key) => {
    const marked = new Map(old.map(item => [key(item), item]));
    const remove = toggle && extra.length && extra.every(item => marked.has(key(item)));
    for (const item of extra) {
      if (remove) marked.delete(key(item));
      else marked.set(key(item), item);
    }
    return [...marked.values()];
  };
  return copperSelection({
    tracks: merge(selection?.tracks, added.tracks, trackKey),
    vias: merge(selection?.vias, added.vias, viaKey),
  });
}

/** A track as agents see it: from, to and mid are enough to name it. */
export const bareTrack = ({ path: _, ...track }) => track;

/** Agents get counts and the first items. A large area can hold hundreds of segments. */
export function selectionForAgent(selection, limit = 40) {
  if (!selection?.tracks) return selection;
  return {
    ...selection,
    track_count: selection.tracks.length,
    via_count: selection.vias.length,
    tracks: selection.tracks.slice(0, limit).map(bareTrack),
    vias: selection.vias.slice(0, limit),
  };
}

const ATOM = String.raw`("(?:[^"\\]|\\.)*"|[^\s()]+)`;
const unquote = s => (s?.startsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s);

function field(form, name, count) {
  const found = form.match(new RegExp(String.raw`\(\s*${name}\s+${Array(count).fill(ATOM).join(String.raw`\s+`)}`));
  return found && found.slice(1).map(unquote);
}

const layersOf = form => (/\(\s*layers\s+([^()]*)\)/.exec(form)?.[1].match(new RegExp(ATOM, 'g')) ?? []).map(unquote);

/**
 * Every track and via in a .kicad_pcb with its place in the text, and the file's net numbers by name.
 * Unlike the inspection, it knows what is locked in KiCad.
 */
export function readCopper(text) {
  const nets = new Map([['0', '']]);
  const point = pair => pair && [Number(pair[0]), -Number(pair[1])];
  const tracks = [];
  const vias = [];
  const forms = [...topLevelForms(text)];
  for (const [start, end] of forms) {
    const head = /^\(\s*(net|segment|via|arc)[\s(]/.exec(text.slice(start, start + 24))?.[1];
    if (!head) continue;
    const form = text.slice(start, end);
    if (head === 'via' && /^\(\s*via\s+(blind|buried|micro)\b/.test(form)) {
      throw new Error('This PCB has blind, buried or micro vias, which the router reads as through vias. Its tracks can only be changed in KiCad.');
    }
    if (head === 'net') {
      const [id, name] = field(form, 'net', 2) || [];
      nets.set(id, name);
      continue;
    }
    const net = nets.get(field(form, 'net', 1)?.[0]) ?? '';
    const place = { start, end, locked: /\(\s*locked\s+yes\s*\)|^\(\s*\w+\s+locked\s/.test(form) };
    if (head === 'via') {
      const at = point(field(form, 'at', 2));
      vias.push({ ...place, key: viaKey({ net, at }), net, at });
    } else {
      const track = {
        net,
        // One that also opens the solder mask lists both layers.
        layer: field(form, 'layer', 1)?.[0] ?? layersOf(form).find(l => !/\.Mask$/.test(l)) ?? '',
        width_mm: Number(field(form, 'width', 1)?.[0]),
        from: point(field(form, 'start', 2)),
        to: point(field(form, 'end', 2)),
        ...(head === 'arc' ? { mid: point(field(form, 'mid', 2)) } : {}),
      };
      tracks.push({ ...place, key: trackKey(asRead(track)), ...track });
    }
  }
  return { tracks, vias, forms, netIds: new Map([...nets].map(([id, name]) => [name, id])) };
}

/** Lift marked tracks and vias out of the file. Everything else keeps its exact text. */
export function ripUp(text, { tracks, vias }) {
  const wanted = new Set([...tracks.map(trackKey), ...vias.map(viaKey)]);
  const file = readCopper(text);
  refuseTwins(file.tracks.filter(t => wanted.has(t.key)), tracks);
  const removed = { tracks: 0, vias: 0, locked: 0 };
  const lifted = new Set();
  const found = new Set();
  let out = '';
  let copied = 0;
  for (const item of [...file.tracks, ...file.vias].sort((a, b) => a.start - b.start)) {
    if (!wanted.has(item.key)) continue;
    found.add(item.key);
    if (item.locked) {
      removed.locked++;
      continue;
    }
    removed[item.at ? 'vias' : 'tracks']++;
    lifted.add(item.key);
    out += text.slice(copied, item.start);
    copied = item.end;
  }
  return { text: out + text.slice(copied), removed, lifted, missing: wanted.size - found.size };
}
