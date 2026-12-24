// SPDX-License-Identifier: GPL-3.0-only
// Marked copper: which tracks and vias "this" refers to, and how to lift them out of a .kicad_pcb.
// Shared by the browser tab and headless MCP. Coordinates are inspect millimetres (Y up).

import { displayPcbText, fmtMm, fmtVias } from './explain.js';

// Halves round away from zero, as when the router reads the file.
export const units = mm => Math.sign(mm) * Math.round(Math.abs(mm * 1e4)) + 0;
const pointKey = ([x, y]) => `${units(x)},${units(y)}`;

export function trackKey(t) {
  return [t.net, t.layer, ...[pointKey(t.from), pointKey(t.to)].sort()].join('|');
}

export function viaKey(v) {
  return `${v.net}|${pointKey(v.at)}`;
}

/** Every straight copper segment. A routed trace is a polyline, a reloaded one a single segment. */
function listTracks(inspect) {
  const nets = new Map(inspect.nets.map(n => [n.id, n.name]));
  const tracks = [];
  for (const tr of inspect.traces || []) {
    for (let i = 1; i < tr.pts.length; i++) {
      tracks.push({
        net: nets.get(tr.net_id) || '',
        layer: inspect.layers[tr.layer].name,
        width_mm: tr.width_mm,
        from: tr.pts[i - 1],
        to: tr.pts[i],
      });
    }
  }
  return tracks;
}

function listVias(inspect) {
  const nets = new Map(inspect.nets.map(n => [n.id, n.name]));
  return (inspect.vias || []).map(v => ({ net: nets.get(v.net_id) || '', at: [v.x_mm, v.y_mm], radius_mm: v.radius_mm, drill_mm: v.drill_mm }));
}

const trackLength = t => Math.hypot(t.to[0] - t.from[0], t.to[1] - t.from[1]);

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
  const [start] = listTracks({ ...inspect, traces: [{ ...trace, pts: trace.pts.slice(index, index + 2) }] });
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

// Liang-Barsky: does any part of the segment lie in the box?
function crosses(t, [x0, y0, x1, y1]) {
  const [ax, ay] = t.from;
  const dx = t.to[0] - ax;
  const dy = t.to[1] - ay;
  let lo = 0;
  let hi = 1;
  for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
    if (p === 0) {
      if (q < 0) return false;
    } else if (p < 0) lo = Math.max(lo, q / p);
    else hi = Math.min(hi, q / p);
  }
  return lo <= hi;
}

/** Tracks and vias that touch the box [min_x, min_y, max_x, max_y], optionally on some nets only. */
export function copperIn(inspect, box = null, { nets = null, layers = null } = {}) {
  const wanted = item => (!nets || nets.includes(item.net)) && (!layers || !item.layer || layers.includes(item.layer));
  return {
    tracks: listTracks(inspect).filter(t => wanted(t) && (!box || crosses(t, box))),
    vias: listVias(inspect).filter(v => wanted(v) && (!box || inside(v.at, box))),
  };
}

/** The selection for marked copper, or null when nothing is marked. */
export function copperSelection({ tracks, vias }) {
  if (!tracks.length && !vias.length) return null;
  const nets = [...new Set([...tracks, ...vias].map(c => c.net))];
  const points = [...tracks.flatMap(t => [t.from, t.to]), ...vias.map(v => v.at)];
  const xs = points.map(p => p[0]);
  const ys = points.map(p => p[1]);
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
    bounds_mm: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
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

/** Agents get counts and the first items. A large area can hold hundreds of segments. */
export function selectionForAgent(selection, limit = 40) {
  if (!selection?.tracks) return selection;
  return {
    ...selection,
    track_count: selection.tracks.length,
    via_count: selection.vias.length,
    tracks: selection.tracks.slice(0, limit),
    vias: selection.vias.slice(0, limit),
  };
}

/** Top-level forms of a .kicad_pcb as [start, end) text ranges. */
function* topLevelForms(text) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '(') {
      if (++depth === 2) start = i;
    } else if (c === ')' && depth-- === 2) yield [start, i + 1];
  }
}

const ATOM = String.raw`("(?:[^"\\]|\\.)*"|[^\s()]+)`;
const unquote = s => (s?.startsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s);

function field(form, name, count) {
  const found = form.match(new RegExp(String.raw`\(\s*${name}\s+${Array(count).fill(ATOM).join(String.raw`\s+`)}`));
  return found && found.slice(1).map(unquote);
}

/**
 * Every track and via in a .kicad_pcb with its place in the text, and the file's net numbers by name.
 * Unlike the inspection, it knows what is locked in KiCad.
 */
export function readCopper(text) {
  const nets = new Map([['0', '']]);
  const point = pair => pair && [Number(pair[0]), -Number(pair[1])];
  const tracks = [];
  const vias = [];
  for (const [start, end] of topLevelForms(text)) {
    const head = /^\(\s*(net|segment|via|arc)[\s(]/.exec(text.slice(start, start + 24))?.[1];
    if (!head) continue;
    const form = text.slice(start, end);
    // The router reads neither, so it could cross them without a DRC error.
    if (head === 'arc') throw new Error('This PCB has curved tracks, which the router cannot see. Its tracks can only be changed in KiCad.');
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
        layer: field(form, 'layer', 1)[0],
        width_mm: Number(field(form, 'width', 1)?.[0]),
        from: point(field(form, 'start', 2)),
        to: point(field(form, 'end', 2)),
      };
      tracks.push({ ...place, key: trackKey(track), ...track });
    }
  }
  return { tracks, vias, netIds: new Map([...nets].map(([id, name]) => [name, id])) };
}

/** Lift marked tracks and vias out of the file. Everything else keeps its exact text. */
export function ripUp(text, { tracks, vias }) {
  const wanted = new Set([...tracks.map(trackKey), ...vias.map(viaKey)]);
  const file = readCopper(text);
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
