// SPDX-License-Identifier: GPL-3.0-only
// The assembled board as an STL in millimetres, for enclosures and CAD.
import { buildBoardMesh, HALF_THICKNESS } from '../view/board-mesh.js';
import { gap, insidePolygon, pointToSegment } from './geometry.js';
import { DRAWN, drawing, isEdge, place, shapeEdges } from './hidden.js';
import { child, children, parse, topLevelForms } from './kicad.js';
import { fileSlug } from './project-file.js';
import { ringArea, triangulate } from './triangulate.js';

const UNITS = 10_000; // Whole 0.1 µm steps, so shared corners are identical in the file.
const units = mm => Math.round(mm * UNITS);

// A drill or a slot with rounded ends, about its own centre.
function drillRing(w, h) {
  const r = Math.min(w, h) / 2, reach = (Math.max(w, h) - Math.min(w, h)) / 2;
  const n = r < 0.5 ? 12 : r < 1.5 ? 24 : 48;
  return Array.from({ length: n }, (_, i) => {
    const a = (i + 0.5) * 2 * Math.PI / n;
    const x = r * Math.cos(a), y = r * Math.sin(a);
    return w > h ? [x + Math.sign(x) * reach, y] : [x, y + Math.sign(y) * reach];
  });
}

// KiCad 5 saved an arc as its centre, its start and a clockwise angle.
function withMiddle(node) {
  const angle = Number(child(node, 'angle')?.[1]);
  if (!/_arc$/.test(node[0]) || child(node, 'mid') || !angle) return node;
  const [[cx, cy], [x, y]] = ['start', 'end'].map(name => child(node, name).slice(1).map(Number));
  const at = degrees => {
    const a = degrees * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    return [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
  };
  // DFM uses these arcs in custom pads too. Keep the copper stroke width.
  return [node[0], ['start', x, y], ['mid', ...at(angle / 2)], ['end', ...at(angle)],
    ...node.slice(1).filter(n => Array.isArray(n) && !['start', 'end', 'angle'].includes(n[0]))];
}

export function edgeShape(node, error = 0) {
  if (error || !/_circle$/.test(node[0])) return drawing(withMiddle(node), error);
  const [[x, y], [u, v]] = ['center', 'end'].map(name => child(node, name).slice(1).map(Number));
  const r = Math.hypot(u - x, v - y);
  return { filled: true, pts: Array.from({ length: 96 }, (_, i) => [x + r * Math.cos(i * Math.PI / 48), y + r * Math.sin(i * Math.PI / 48)]) };
}

// The inspection has no unplated holes, slots, cutouts or thickness, and can
// take a cutout for the board when the outline has arcs from KiCad 5.
function readKicad(boardBytes) {
  const text = new TextDecoder().decode(boardBytes);
  const drills = [], edges = [], blind = [];
  let thickness = 2 * HALF_THICKNESS, open = 0;
  const addEdge = (node, origin, turn) => {
    try {
      edges.push(...shapeEdges(place(edgeShape(node), origin, turn)));
    } catch {
      open++; // A drawing BoardLab cannot measure.
    }
  };
  for (const [start, end] of topLevelForms(text)) {
    const head = /^\(\s*(\w+)/.exec(text.slice(start, start + 32))?.[1];
    const read = () => parse(text.slice(start, end));
    if (head === 'general') {
      const mm = Number(child(read(), 'thickness')?.[1]);
      if (mm > 0) thickness = mm;
    } else if (head === 'via') {
      if (!/^\(\s*via\s+(blind|buried|micro)\b/.test(text.slice(start, start + 32))) continue;
      const [, x, y] = child(read(), 'at');
      blind.push([Number(x), -Number(y)]);
    } else if (DRAWN.test(head)) {
      if (!text.slice(start, end).includes('Edge.Cuts')) continue;
      const node = read();
      if (isEdge(node)) addEdge(node, [0, 0], 0);
    } else if (head === 'footprint' || head === 'module') {
      const fp = read(), at = child(fp, 'at');
      const origin = at.slice(1, 3).map(Number), turn = Number(at[3] ?? 0);
      for (const n of fp) if (Array.isArray(n) && DRAWN.test(n[0]) && isEdge(n)) addEdge(n, origin, turn);
      for (const pad of children(fp, 'pad')) {
        const [w, h = w] = (child(pad, 'drill') || []).slice(1).map(Number).filter(v => v > 0);
        if (!w) continue;
        const padAt = child(pad, 'at');
        // KiCad saves a pad's angle including that of its footprint.
        const [[x, y]] = place({ pts: [padAt.slice(1, 3).map(Number)] }, origin, turn).pts;
        drills.push(place({ pts: drillRing(w, h) }, [x, -y], Number(padAt[3] ?? 0)).pts);
      }
    }
  }
  const joined = joinLoops(edges);
  return { thickness, drills, blind, loops: joined.loops, open: open + joined.open };
}

// Follow Edge.Cuts lines from end to end. A line that leads nowhere cuts nothing.
export function joinLoops(edges) {
  const rest = edges.filter(([a, b]) => a[0] !== b[0] || a[1] !== b[1]);
  const meets = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.01;
  const loops = [];
  let open = 0;
  while (rest.length) {
    const ring = [...rest.pop()];
    for (let turned = false; !meets(ring[0], ring.at(-1));) {
      const i = rest.findIndex(([a, b]) => meets(a, ring.at(-1)) || meets(b, ring.at(-1)));
      if (i < 0) {
        if (turned) break;
        turned = true; // Try the other end, so a loose line counts once.
        ring.reverse();
        continue;
      }
      const [[a, b]] = rest.splice(i, 1);
      ring.push(meets(a, ring.at(-1)) ? b : a);
    }
    if (ring.length > 3 && meets(ring[0], ring.at(-1))) loops.push(ring.slice(0, -1));
    else open++;
  }
  return { loops, open };
}

function toRing(points, [cx, cy], clockwise) {
  const ring = points.map(([x, y]) => [units(x - cx), units(y - cy)])
    .filter(([x, y], i, all) => x !== all.at(i - 1)[0] || y !== all.at(i - 1)[1]);
  return ringArea(ring) < 0 === clockwise ? ring : ring.reverse();
}

// Keep the openings that lie inside the board and clear of each other. The
// larger one wins, and one that vanishes inside it takes nothing away.
function openings(outline, rings) {
  const shape = pts => ({ pts, r: 0, filled: true, box: [0, 1].flatMap(k => [Math.min(...pts.map(p => p[k])), Math.max(...pts.map(p => p[k]))]) });
  const within = (ring, pts) => ring.every(p => insidePolygon(p, pts) ||
    pts.some((q, i) => pointToSegment(p, pts.at(i - 1), q) < 10));
  const edge = { pts: [...outline, outline[0]], r: 0 };
  const kept = [];
  let skipped = 0;
  for (const ring of rings.filter(r => r.length > 2).sort((a, b) => ringArea(a) - ringArea(b))) {
    const hole = shape(ring), { box } = hole;
    if (gap(hole, edge) < 10) {
      skipped++;
      continue;
    }
    if (!insidePolygon(ring[0], outline)) continue;
    const other = kept.find(k => box[0] <= k.box[1] + 10 && box[1] >= k.box[0] - 10 &&
      box[2] <= k.box[3] + 10 && box[3] >= k.box[2] - 10 && gap(hole, k) < 10);
    if (!other) kept.push(hole);
    else if (!within(ring, other.pts)) skipped++;
  }
  return { holes: kept.map(h => h.pts), skipped };
}

const extent = (ring, k) => ring.reduce(([low, high], p) => [Math.min(low, p[k]), Math.max(high, p[k])], [Infinity, -Infinity]);

// Everything but the triangles of the board, which take the longest.
function layout({ inspect, boardBytes }, symbols, includeComponents) {
  const mesh = buildBoardMesh(inspect, symbols, boardBytes);
  const file = inspect.format === 'kicad_pcb' && boardBytes ? readKicad(boardBytes) : null;
  const loops = (file?.loops || []).sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)));
  // Without a closed outline in the file, trust the inspection if it is larger.
  const ownOutline = loops.length && !(file.open && Math.abs(ringArea(mesh.outline)) > Math.abs(ringArea(loops[0])));
  const contour = ownOutline ? loops.shift() : mesh.outline;
  if (file?.open && inspect.pads?.some(p => !insidePolygon([p.x_mm, p.y_mm], contour))) {
    throw new Error('Could not find a closed board outline in Edge.Cuts.');
  }
  const centre = [0, 1].map(k => extent(contour, k).reduce((a, b) => a + b) / 2);
  const vias = (inspect.vias || []).filter(v => !file?.blind.some(([x, y]) => Math.hypot(x - v.x_mm, y - v.y_mm) < 0.001));
  const round = [...(file ? [] : inspect.pads || []).map(p => [p.x_mm, p.y_mm, p.drill_mm]),
    ...vias.map(v => [v.x_mm, v.y_mm, v.drill_mm || 0.3])].filter(([, , d]) => d > 0)
    .map(([x, y, d]) => drillRing(d, d).map(([u, v]) => [x + u, y + v]));
  const outline = toRing(contour, centre, false);
  const { holes, skipped } = openings(outline,
    [...loops, ...(file?.drills || []), ...round].map(ring => toRing(ring, centre, true)));

  // The preview draws every board 1.6 mm thick. Move the parts to the real faces.
  const half = units((file?.thickness ?? 2 * HALF_THICKNESS) / 2), lift = half - units(HALF_THICKNESS);
  const parts = !includeComponents ? [] : mesh.components.filter(c => !c.placement.dnp).map(c => ({
    ...c, shift: [units(mesh.centre[0] - centre[0]), units(mesh.centre[1] - centre[1]), c.max[2] > HALF_THICKNESS ? lift : -lift],
  }));
  const sides = [extent(outline, 0), extent(outline, 1), [-half, half]];
  const range = sides.map((side, k) => parts.reduce(([low, high], { min, max, shift }) =>
    [Math.min(low, units(min[k]) + shift[k]), Math.max(high, units(max[k]) + shift[k])], side));
  const length = ([low, high]) => (high - low) / UNITS;
  return {
    outline, holes, half, parts, vertices: mesh.vertices, floor: range[2][0],
    about: {
      size_mm: range.map(length), board_mm: sides.map(length), components: parts.length,
      // Openings that overlap another or the board edge, blind vias, and Edge.Cuts lines that never close.
      skipped_openings: skipped + (file ? file.open + file.blind.length : 0),
    },
  };
}

/** The dimensions of the model, without building it. */
export const measureStl = (board, symbols = [], { includeComponents = true } = {}) => layout(board, symbols, includeComponents).about;

/** Closed, outward-facing solids in whole units, resting on Z = 0 and centred on the board in X and Y. */
export function buildSolids(board, symbols = [], { includeComponents = true } = {}) {
  const { outline, holes, half, parts, vertices, floor, about } = layout(board, symbols, includeComponents);
  const triangles = [], top = half - floor, bottom = -half - floor;
  for (const [a, b, c] of triangulate(outline, holes)) {
    triangles.push([[...a, top], [...b, top], [...c, top]], [[...c, bottom], [...b, bottom], [...a, bottom]]);
  }
  for (const ring of [outline, ...holes]) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [a, b] = [ring[j], ring[i]];
      triangles.push([[...a, bottom], [...b, bottom], [...b, top]], [[...a, bottom], [...b, top], [...a, top]]);
    }
  }
  for (const { start, end, shift } of parts) {
    for (let i = start; i < end; i += 3) {
      const t = [i, i + 1, i + 2].map(v => [0, 1, 2].map(k => units(vertices[v * 10 + k]) + shift[k] - (k === 2 ? floor : 0)));
      // Rounding can close a sliver. Its neighbours then share the edge that is left.
      if (![[0, 1], [1, 2], [2, 0]].some(([p, q]) => t[p].every((v, k) => v === t[q][k]))) triangles.push(t);
    }
  }
  return { triangles, ...about };
}

function normal([a, b, c]) {
  const [ux, uy, uz, vx, vy, vz] = [b, c].flatMap(p => p.map((v, k) => v - a[k]));
  const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  const length = Math.hypot(...n) || 1;
  return n.map(v => v / length);
}

export function binaryStl(triangles) {
  const bytes = new Uint8Array(84 + 50 * triangles.length);
  const view = new DataView(bytes.buffer);
  // A binary file must not begin with "solid", which marks the text format.
  new TextEncoder().encodeInto('BoardLab STL, millimetres', bytes);
  view.setUint32(80, triangles.length, true);
  triangles.forEach((t, i) => {
    [normal(t), ...t.map(p => p.map(v => v / UNITS))].flat()
      .forEach((v, k) => view.setFloat32(84 + 50 * i + 4 * k, v, true));
  });
  return bytes;
}

export function asciiStl(triangles, name) {
  const num = v => String(Number(v.toFixed(4)) || 0);
  const mm = v => String(v / UNITS);
  const facets = triangles.map(t => `facet normal ${normal(t).map(num).join(' ')}\nouter loop\n` +
    `${t.map(p => `vertex ${p.map(mm).join(' ')}`).join('\n')}\nendloop\nendfacet\n`);
  return `solid ${name}\n${facets.join('')}endsolid ${name}\n`;
}

/** Binary for a download, text for an MCP reply. */
export function exportStl(board, symbols, { includeComponents = true, ascii = false } = {}) {
  const { triangles, ...about } = buildSolids(board, symbols, { includeComponents });
  const name = fileSlug(board.filename.split(/[/\\]/).pop().replace(/\.(kicad_pcb|dsn)$/i, ''));
  const data = ascii ? asciiStl(triangles, name) : binaryStl(triangles);
  return {
    filename: `${name}.stl`, data,
    info: { format: ascii ? 'ascii' : 'binary', units: 'mm', include_components: includeComponents, triangles: triangles.length, ...about },
  };
}
