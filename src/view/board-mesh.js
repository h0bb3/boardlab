// SPDX-License-Identifier: GPL-3.0-only
// Visual estimates in inspection mm, centred on the laminate. No CAD writes.
import { getFootprint } from '../eda/library.js';
import { placements } from '../doc/cpl.js';
import { silkFootprints } from './fab.js';

export const HALF_THICKNESS = 0.8;
const gold = [0xe8b652, 0.8], tin = [0xbfc4c8, 0.9], shell = [0xc6cbcf, 1];
const plastic = [0x232732, 0.12], ceramic = [0xba8755, 0.08], dark = [0x10141b, 0.04];
const laminate = [0xc8a465, -1], barrel = [0x996232, 0.3];
const circle = (radius, count = 24) => Array.from({ length: count }, (_, i) => {
  const a = i * 2 * Math.PI / count;
  return [radius * Math.cos(a), radius * Math.sin(a)];
});

// Known footprints can be asymmetric. Recover their true origin from a
// numbered land, including automatic placement and compiler edge clamping.
// Imported components can have only a reference and the positions of pads.
function partFrame({ lands, box, back, ref, chip }, symbol) {
  const [l, b, r, t] = box;
  let x = (l + r) / 2, y = (b + t) / 2;
  let angle = 0;
  let width = r - l, depth = t - b;
  let kind = symbol?.symbol_id;
  const [a, z] = lands;
  const pair = lands.length === 2;
  const connector = /^[JP]\d/i.test(ref);
  if (!kind) {
    if (connector && lands.every(p => !p.is_smd)) {
      kind = pair && Math.hypot(a.x_mm - z.x_mm, a.y_mm - z.y_mm) > 4 ? 'terminal' : 'swd_header';
    } else if (connector && !pair) kind = 'edge';
    else if (pair) kind = /^C/i.test(ref) ? 'capacitor' : /^D/i.test(ref) ? 'diode' : 'resistor';
    else if (lands.length === 9 && Math.abs(width - depth) < 1 && !a.is_smd) kind = 'socket';
    else kind = 'ic';
  }
  if (pair && kind !== 'swd_header') {
    angle = Math.atan2(z.y_mm - a.y_mm, z.x_mm - a.x_mm);
    width = Math.hypot(z.x_mm - a.x_mm, z.y_mm - a.y_mm);
    depth = Math.min(width, depth, r - l);
  } else if (symbol) {
    angle = (symbol.placement_mm?.rot || 0) * Math.PI / 180;
    const fp = getFootprint(symbol.footprint_id);
    const pin = fp?.pads.find(p => p.number === a.pin_name);
    if (pin) {
      x = a.x_mm - pin.x * Math.cos(angle) - pin.y * Math.sin(angle);
      y = a.y_mm - pin.x * Math.sin(angle) + pin.y * Math.cos(angle);
      [width, depth] = fp.courtyard_mm;
    }
  } else if (depth < width && kind === 'ic') {
    angle = Math.PI / 2;
    [width, depth] = [depth, width];
  }
  const c = Math.cos(angle), s = Math.sin(angle);
  const pins = lands.map(p => {
    const dx = p.x_mm - x, dy = p.y_mm - y;
    return [dx * c + dy * s, -dx * s + dy * c];
  });
  return { kind, x, y, angle, back, width, depth, pins, chip, smd: a.is_smd };
}

// Bodies use local X/Y and positive height above the mounting face. Each is a
// closed solid with outward faces, which the STL export relies on.
function drawPart(part, face, shadows) {
  const { kind, x, y, angle, back, width, depth, pins, chip, smd } = part;
  // Mirroring a part to the back reverses its winding.
  const quad = !back ? face : (a, b, c, d, finish) => (d ? face(a, d, c, b, finish) : face(a, c, b, null, finish));
  const c = Math.cos(angle), s = Math.sin(angle);
  const point = (u, v, h) => [x + u * c - v * s, y + u * s + v * c, (back ? -1 : 1) * (HALF_THICKNESS + h)];
  // One lead per position, with bodies that leave a gap at a tight pitch.
  const leads = pins.filter(([u, v], i) => pins.findIndex(p => Math.hypot(p[0] - u, p[1] - v) < 0.05) === i);
  const pitch = leads.reduce((least, [u, v], i) => leads.slice(i + 1)
    .reduce((d, p) => Math.min(d, Math.hypot(p[0] - u, p[1] - v)), least), Infinity);
  function shadow(u, v, w, d) {
    const [sx, sy] = point(u, v, 0);
    shadows.push({ x: sx, y: sy, angle, width: w, depth: d, back });
  }

  // Extrude a polygon between two rings. Axial parts run along local X.
  function prism(u, v, h, ring, length, finish, axial = false, bevel = 0) {
    const at = ([a, b], t, inset = 0) => axial ? point(u + t, v + a, h + b)
      : point(u + a - Math.sign(a) * inset, v + b - Math.sign(b) * inset, h + t);
    const base = ring.map(p => at(p, 0));
    const rim = ring.map(p => at(p, length - bevel));
    const lid = bevel ? ring.map(p => at(p, length, bevel)) : rim;
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length;
      quad(base[i], base[j], rim[j], rim[i], finish);
      if (bevel) quad(rim[i], rim[j], lid[j], lid[i], finish);
      quad(lid[i], lid[j], at([0, 0], length), null, finish);
      quad(base[j], base[i], at([0, 0], 0), null, finish);
    }
  }

  function box(u, v, h, w, d, height, finish, bevel = 0) {
    const a = w / 2, b = d / 2;
    const k = Math.min(bevel, a * 0.35, b * 0.35, height * 0.48);
    const ring = k ? [[-a + k, -b], [a - k, -b], [a, -b + k], [a, b - k],
      [a - k, b], [-a + k, b], [-a, b - k], [-a, -b + k]]
      : [[-a, -b], [a, -b], [a, b], [-a, b]];
    prism(u, v, h, ring, height, finish, false, k * 0.65);
  }

  if (kind === 'usb_c_6p' || kind === 'usb_a_4p') {
    const typeC = kind === 'usb_c_6p';
    const w = typeC ? 8.9 : 12, h = typeC ? 3.2 : 4.5;
    const length = typeC ? 6.7 : 12.5;
    const mouth = 1.15 - length;
    shadow(1.15 - length / 2, 0, length, w);
    // Folded metal shell, recessed dark opening and contact tongue.
    const rad = typeC ? 1.38 : 0.22;
    const profile = circle(rad).map(([a, b], i) => [
      a + (i < 6 || i >= 18 ? 1 : -1) * (w / 2 - rad),
      b + (i < 12 ? 1 : -1) * (h / 2 - rad),
    ]);
    const outer = profile.map(([a, b]) => point(mouth, a, h / 2 + b));
    const inner = profile.map(([a, b]) => point(mouth, a * 0.95, h / 2 + b * 0.87));
    const far = profile.map(([a, b]) => point(1.15, a, h / 2 + b));
    const inside = profile.map(([a, b]) => point(0.95, a * 0.95, h / 2 + b * 0.87));
    for (let i = 0; i < outer.length; i++) {
      const j = (i + 1) % outer.length;
      quad(outer[j], far[j], far[i], outer[i], shell);
      quad(inner[i], inner[j], outer[j], outer[i], tin);
      quad(inside[i], inside[j], inner[j], inner[i], dark);
      quad(inside[j], inside[i], point(0.95, 0, h / 2), null, dark);
      quad(far[i], far[j], point(1.15, 0, h / 2), null, plastic);
    }
    const tongue = typeC ? 1.35 : 0.3;
    box(1.1 - length / 2 + 0.35, 0, tongue, length - 0.75, w * 0.76, 0.52, typeC ? plastic : [0x2965a8, 0.1]);
    for (const [px, py] of pins) {
      box(px - 0.45, py, 0, 1.6, 0.48, 0.28, tin);
      box(mouth + 2.3, py * 0.72, tongue + 0.52, 2.8, 0.32, 0.04, gold);
    }
    for (const v of [-2.4, 2.4]) box(mouth + 2, v, h, 1.35, 1.1, 0.025, plastic);
  } else if (kind === 'zigbee_module') {
    shadow(1, 0, 11, 10.1);
    box(1, 0, 0.08, 11, 10.1, 0.72, [0x163f4f, 0.16], 0.14);
    for (const [u, v] of pins) box(u, v, 0, 0.78, 0.92, 0.83, gold, 0.06);
    // Shield lid, crimped skirt and a folded antenna above the keepout.
    box(-0.88, 0, 0.8, 6.28, 8.85, 1.75, tin, 0.24);
    box(-0.88, 0, 2.42, 6.42, 8.98, 0.34, shell, 0.15);
    for (const v of [-3.6, 3.6]) {
      for (const u of [-3.25, 1.49]) prism(u, v, 2.76, circle(0.18), 0.012, [0x818991, 0.6]);
    }
    for (let i = 0; i < 7; i++) {
      box(4.45, -3.6 + i * 1.2, 0.8, 2.95, 0.3, 0.05, gold);
      if (i < 6) box(i % 2 ? 3.125 : 5.775, -3 + i * 1.2, 0.8, 0.28, 1, 0.05, gold);
    }
  } else if (kind === 'esp32_c3_module') {
    // 18 x 20 mm carrier, shield can and a meandering antenna on the free end (+Y).
    shadow(0, 0, 18, 20);
    box(0, 0, 0.08, 18, 20, 0.72, [0x20262c, 0.14], 0.14);
    for (const [u, v] of pins) if (Math.abs(u) > 5) box(u, v, 0, 1, 0.7, 0.83, gold, 0.06);
    box(0, -3.3, 0.8, 15.8, 12.6, 2.3, tin, 0.24);
    for (let i = 0; i < 6; i++) {
      box(-6 + i * 2.4, 6.9, 0.8, 0.4, 4.4, 0.05, gold);
      if (i < 5) box(-4.8 + i * 2.4, i % 2 ? 4.95 : 8.85, 0.8, 2.1, 0.4, 0.05, gold);
    }
  } else if (kind === 'push_button') {
    shadow(0, 0, 5.1, 5.1);
    for (const [u, v] of leads) box(u, v, 0, 1, 0.6, 0.4, tin);
    box(0, 0, 0, 5.1, 5.1, 1.2, plastic, 0.2);
    box(0, 0, 1.2, 4.6, 4.6, 0.3, tin, 0.1);
    prism(0, 0, 1.5, circle(1.5), 0.6, dark);
  } else if (kind === 'swd_header' || kind === 'pin_header_1x06' || kind === 'terminal') {
    for (const [u, v] of leads) {
      if (kind === 'terminal') {
        const w = Math.min(4.95, pitch * 0.99);
        shadow(u, v, w, 5);
        box(u, v, 0, w, 5, 6, [0x267d91, 0.15], 0.25);
        prism(u, v, 6, circle(1.7), 0.08, dark);
        prism(u, v, 6.08, circle(1.35), 0.15, tin);
        box(u, v, 6.23, 2.5, 0.32, 0.03, plastic);
      } else {
        shadow(u, v, 2.38, 2.38);
        const w = Math.min(2.5, pitch * 0.99);
        box(u, v, 0, w, w, 2.35, plastic, 0.35);
        box(u, v, 2.35, 0.64, 0.64, 5.8, gold, 0.1);
      }
    }
  } else if (kind === 'edge') {
    // Leave the outer ends of edge fingers exposed on both faces.
    const w = width > depth ? width : width * 0.45;
    const d = width > depth ? depth * 0.45 : depth;
    shadow(0, 0, w, d);
    box(0, 0, 0, w, d, 2, plastic, 0.2);
  } else if (kind === 'socket') {
    const r = width * 0.56;
    shadow(0, 0, r * 1.7, r * 1.7);
    prism(0, 0, 0, circle(r, 48), 3.5, [0xe5dcc4, 0.12]);
    for (const [u, v] of pins) {
      prism(u, v, 3.5, circle(1.04), 0.14, gold);
      prism(u, v, 3.64, circle(0.7), 0.02, dark);
    }
  } else if (chip) {
    const w = width * 1.08, d = Math.min(depth, width * 0.59);
    const led = kind === 'led' || kind === 'diode';
    const h = d * (kind === 'capacitor' ? 0.82 : 0.5);
    shadow(0, 0, w, d);
    box(0, 0, 0.05, w * 0.74, d, h, led ? [0xe5e6bd, 0.25] : kind === 'capacitor' ? ceramic : plastic, 0.08);
    for (const sign of [-1, 1]) box(sign * w * 0.407, 0, 0, w * 0.21, d * 1.03, h + 0.08, tin, 0.07);
    if (led) box(0, 0, h + 0.05, w * 0.54, d * 0.95, 0.5, [0xa1ed58, 0.4], 0.17);
  } else if (pins.length === 2) {
    const r = Math.min(width * 0.22, kind === 'capacitor' ? 1.55 : 1.12);
    const length = Math.min(width * 0.74, 12);
    shadow(0, 0, length, r * 1.8);
    for (const [u, v] of pins) prism(u, v, 0, circle(0.26, 10), r + 0.4, tin);
    const rod = (u, len, radius, finish) => prism(u, 0, r + 0.35, circle(radius, 16), len, finish, true);
    rod(-width / 2, width, 0.26, tin);
    rod(-length / 2, length, r, kind === 'diode' ? plastic : kind === 'resistor' ? [0x80b6c4, 0.1] : ceramic);
    for (const offset of kind === 'resistor' ? [-0.32, -0.18, 0.26] : [-0.34]) {
      rod(offset * length, length * 0.065, r + 0.03, offset > 0 ? gold : kind === 'diode' ? tin : plastic);
    }
  } else {
    const w = width * 0.54, d = depth * 0.83, h = smd ? 1.45 : 3.1;
    shadow(0, 0, w, d);
    const lead = Math.min(0.45, pitch * 0.9);
    for (const [u, v] of leads) {
      const reach = Math.max(0, Math.abs(u) - w / 2);
      // Different heights: solids that share an edge make an STL ambiguous.
      box(u, v, 0, 0.46, lead, 0.82, tin);
      box(u - Math.sign(u) * reach / 2, v, 0.55, reach + 0.46, lead, 0.26, tin);
    }
    box(0, 0, 0.28, w, d, h, plastic, 0.24);
    prism(-w * 0.32, d * 0.34, h + 0.28, circle(Math.min(0.36, w * 0.095)), 0.02, [0x686b72, 0.2]);
  }
}

export function buildBoardMesh(board, symbols = [], boardBytes) {
  const b = board.bounds_mm;
  const cx = (b.min_x + b.max_x) / 2, cy = (b.min_y + b.max_y) / 2;
  const outline = board.outline_mm?.length >= 3 ? board.outline_mm :
    [[b.min_x, b.min_y], [b.max_x, b.min_y], [b.max_x, b.max_y], [b.min_x, b.max_y]];
  const holes = [], shadows = [];
  let vertices = new Float32Array(32768), count = 0;

  // One interleaved buffer for walls, barrels and all the component solids.
  function quad(a, b, c, d, [rgb, shine]) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (!len) return;
    if (count + 60 > vertices.length) {
      const larger = new Float32Array(vertices.length * 2);
      larger.set(vertices);
      vertices = larger;
    }
    for (const [x, y, z] of d ? [a, b, c, a, c, d] : [a, b, c]) {
      vertices.set([x - cx, y - cy, z, nx / len, ny / len, nz / len,
        (rgb >> 16) / 255, (rgb >> 8 & 255) / 255, (rgb & 255) / 255, shine], count);
      count += 10;
    }
  }

  function wall(points, finish) {
    let [x, y] = points.at(-1);
    const h = HALF_THICKNESS;
    for (const [u, v] of points) {
      quad([x, y, -h], [u, v, -h], [u, v, h], [x, y, h], finish);
      x = u;
      y = v;
    }
  }
  wall(outline, laminate);
  function drill({ x_mm: x, y_mm: y }, diameter) {
    if (!(diameter > 0)) return;
    const radius = diameter / 2;
    holes.push([x, y, radius]);
    wall(circle(radius, diameter < 1 ? 12 : 24).map(([dx, dy]) => [x + dx, y + dy]), barrel);
  }
  for (const pad of board.pads || []) drill(pad, pad.drill_mm);
  for (const via of board.vias || []) drill(via, via.drill_mm || 0.3);

  const wallEnd = count / 10;
  const byRef = new Map(symbols.map(sym => [sym.ref, sym]));
  const parts = placements(board, symbols, boardBytes);
  const components = [];
  const silk = silkFootprints(board, parts);
  for (const footprint of silk) {
    if (footprint.lands.length < 2) continue; // Mounting holes, single test points.
    const part = partFrame(footprint, byRef.get(footprint.ref));
    const start = count / 10;
    drawPart(part, quad, shadows);
    if (count === start * 10) continue;

    // Include protruding shells and pins. Bounds and vertex indices are
    // local to the mesh, while point_mm stays in absolute inspection mm.
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = start * 10; i < count; i += 10) {
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis], vertices[i + axis]);
        max[axis] = Math.max(max[axis], vertices[i + axis]);
      }
    }
    const placement = parts.get(footprint.ref);
    // DSN can give pin 1. Use the body centre, rounded to inspection precision.
    if (board.format === 'dsn') placement.point_mm = [part.x, part.y].map(v => Number(v.toFixed(4)));
    components.push({ placement, min, max, start, end: count / 10 });
  }
  return { vertices: vertices.subarray(0, count), outline, holes, shadows,
    components, wallEnd, centre: [cx, cy], silk };
}
