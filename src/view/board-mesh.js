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

function capsule(ax, ay, bx, by, radius, halfSegs = 8) {
  const dx = bx - ax, dy = by - ay;
  const base = Math.atan2(dy, dx);
  const pts = [];
  for (let i = 0; i <= halfSegs; i++) {
    const a = base - Math.PI / 2 + (i * Math.PI) / halfSegs;
    pts.push([bx + radius * Math.cos(a), by + radius * Math.sin(a)]);
  }
  for (let i = 0; i <= halfSegs; i++) {
    const a = base + Math.PI / 2 + (i * Math.PI) / halfSegs;
    pts.push([ax + radius * Math.cos(a), ay + radius * Math.sin(a)]);
  }
  return pts;
}

// Known footprints can be asymmetric or repeat pin numbers across multiple lands.
// Prefer exact KiCad placement origins from boardBytes when available, and fall back
// to a uniquely numbered land so multi-pad or unnumbered-pad footprints stay aligned.
function partFrame({ lands, box, back, ref, chip }, symbol, placement, hasKicadOrigin) {
  const [l, b, r, t] = box;
  let x = (l + r) / 2, y = (b + t) / 2;
  let angle = 0;
  let width = r - l, depth = t - b;
  let kind = symbol?.symbol_id;
  const footprintId = symbol?.footprint_id || placement?.package || '';
  const knownFp = footprintId ? getFootprint(footprintId) : null;
  const [a, z] = lands;
  const pair = lands.length === 2;
  const connector = /^[JP]\d/i.test(ref);
  if (!kind && knownFp) {
    if (footprintId.includes('USB_C')) kind = 'usb_c_6p';
    else if (footprintId.includes('USB_A')) kind = 'usb_a_4p';
    else if (footprintId.includes('E18-MS1') || footprintId.includes('E180-ZG120B')) kind = 'zigbee_module';
    else if (footprintId.includes('ESP32-C3')) kind = 'esp32_c3_module';
    else if (footprintId.includes('SW_SPST')) kind = 'push_button';
  }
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
  } else if (symbol || knownFp) {
    const fp = knownFp;
    if (hasKicadOrigin && placement && !placement.ambiguous && placement.point_mm?.every(Number.isFinite)) {
      [x, y] = placement.point_mm;
      angle = (placement.rotation_deg || 0) * Math.PI / 180;
      if (fp?.courtyard_mm) [width, depth] = fp.courtyard_mm;
    } else if (symbol) {
      angle = (symbol.placement_mm?.rot || 0) * Math.PI / 180;
      const counts = new Map();
      for (const pad of fp?.pads || []) {
        if (pad.number) counts.set(pad.number, (counts.get(pad.number) || 0) + 1);
      }
      const uniqueLand = lands.find(land => land.pin_name && counts.get(land.pin_name) === 1);
      const pin = uniqueLand ? fp?.pads.find(p => p.number === uniqueLand.pin_name) : null;
      if (pin) {
        x = uniqueLand.x_mm - pin.x * Math.cos(angle) - pin.y * Math.sin(angle);
        y = uniqueLand.y_mm - pin.x * Math.sin(angle) + pin.y * Math.cos(angle);
        [width, depth] = fp.courtyard_mm;
      }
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
  return { kind, footprintId, x, y, angle, back, width, depth, pins, chip, smd: a.is_smd };
}

// Bodies use local X/Y and positive height above the mounting face. Each is a
// closed solid with outward faces, which the STL export relies on.
function drawPart(part, face, shadows) {
  const { kind, footprintId, x, y, angle, back, width, depth, pins, chip, smd } = part;
  // Mirroring a part to the back reverses its winding and mirrors local V across the X axis.
  const sgn = back ? -1 : 1;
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
    // Real shell extents: HRO TYPE-C-31-M-12 is 7.3 × 8.94 × 3.26 mm with rear at x = +2.27 and mouth at x = -5.03;
    // Molex 48037-2200 is 18.75 × 12.0 × 4.5 mm protruding left from rear x = 0 to mouth x = -18.75.
    const w = typeC ? 8.94 : 12.0, h = typeC ? 3.26 : 4.5;
    const rear = typeC ? 2.27 : 0.0;
    const length = typeC ? 7.3 : 18.75;
    const mouth = rear - length;
    shadow(rear - length / 2, 0, length, w);
    // Folded metal shell, recessed dark opening and contact tongue.
    const rad = typeC ? 1.38 : 0.22;
    const profile = circle(rad).map(([a, b], i) => [
      a + (i < 6 || i >= 18 ? 1 : -1) * (w / 2 - rad),
      b + (i < 12 ? 1 : -1) * (h / 2 - rad),
    ]);
    const outer = profile.map(([a, b]) => point(mouth, a, h / 2 + b));
    const inner = profile.map(([a, b]) => point(mouth, a * 0.95, h / 2 + b * 0.87));
    const far = profile.map(([a, b]) => point(rear, a, h / 2 + b));
    const inside = profile.map(([a, b]) => point(rear - 0.2, a * 0.95, h / 2 + b * 0.87));
    for (let i = 0; i < outer.length; i++) {
      const j = (i + 1) % outer.length;
      quad(outer[j], far[j], far[i], outer[i], shell);
      quad(inner[i], inner[j], outer[j], outer[i], tin);
      quad(inside[i], inside[j], inner[j], inner[i], dark);
      quad(inside[j], inside[i], point(rear - 0.2, 0, h / 2), null, dark);
      quad(far[i], far[j], point(rear, 0, h / 2), null, plastic);
    }
    const tongue = typeC ? 1.35 : 0.35;
    const tongueLen = typeC ? length - 0.85 : 14.0;
    box(mouth + tongueLen / 2 + 0.35, 0, tongue, tongueLen, w * 0.74, 0.52, typeC ? plastic : [0x232732, 0.12]);
    // Rear signal lead tails (never touching the shell wall to avoid shared STL edges) and side shell legs.
    for (const [px, py] of leads) {
      if (px > rear + 0.1) {
        const tailW = typeC ? 0.22 : 0.65;
        box(px, py, 0, Math.min(1.1, (px - rear) * 1.4), tailW, 0.28, tin);
      } else if (Math.abs(py) > w / 2 - 0.8) {
        box(px, py, 0, typeC ? 1.1 : 1.9, 0.45, 0.55, shell);
      }
    }
    for (const v of typeC ? [-2.2, -1.3, -0.45, 0.45, 1.3, 2.2] : [-3.5, -1.0, 1.0, 3.5]) {
      box(mouth + (typeC ? 2.4 : 4.2), v * (typeC ? 1 : 0.92), tongue + 0.55, typeC ? 2.6 : 5.0, typeC ? 0.26 : 0.5, 0.04, gold);
    }
    for (const v of [-2.4, 2.4]) box(mouth + (typeC ? 2.0 : 5.0), v, h + 0.01, 1.35, 1.1, 0.025, plastic);
  } else if (kind === 'zigbee_module') {
    const isE180 = footprintId === 'BoardLab:E180-ZG120B';
    const bw = isE180 ? 18.0 : 23.0;
    const bd = isE180 ? 11.5 : 14.1;
    shadow(0, 0, bw, bd);
    box(0, 0, 0.08, bw, bd, 0.72, [0x163f4f, 0.16], 0.12);
    for (const [u, v] of leads) {
      const horiz = Math.abs(u) > bw / 2 - 1.5;
      box(u, v, 0, horiz ? 1.1 : 0.45, horiz ? 0.45 : 1.1, 0.83, gold, 0.04);
    }
    if (isE180) {
      // E180-ZG120B: RF shield can on the left + u.FL/IPEX coax receptacle on the +X/+Y corner (mirrored on back).
      box(-1.5, 0, 0.82, 11.0, 9.2, 1.35, tin, 0.2);
      box(-1.5, 0, 2.06, 11.15, 9.35, 0.22, shell, 0.1);
      box(6.5, 2.7 * sgn, 0.82, 2.6, 2.6, 0.35, [0xded8c5, 0.12], 0.06);
      prism(6.5, 2.7 * sgn, 1.19, circle(1.0, 20), 0.72, gold);
      prism(6.5, 2.7 * sgn, 1.93, circle(0.28, 12), 0.18, gold);
    } else {
      // E18-MS1-PCB: RF shield can covering the left 13 mm + 2.4 GHz meander PCB trace antenna on +X.
      box(-2.4, 0, 0.82, 12.6, 11.2, 1.45, tin, 0.22);
      box(-2.4, 0, 2.16, 12.75, 11.35, 0.26, shell, 0.12);
      for (const v of [-4.4, 4.4]) {
        for (const u of [-7.4, 2.6]) prism(u, v, 2.44, circle(0.2), 0.014, [0x818991, 0.6]);
      }
      for (let i = 0; i < 7; i++) {
        box(8.3, -4.8 + i * 1.6, 0.82, 4.0, 0.38, 0.05, gold);
        if (i < 6) box(i % 2 ? 6.49 : 10.11, -4.0 + i * 1.6, 0.82, 0.36, 1.22, 0.05, gold);
      }
    }
  } else if (footprintId === 'BoardLab:QFN-28-1EP_5x5mm_P0.5mm_EP3.35x3.35mm') {
    // 5.0 × 5.0 × 0.85 mm QFN-28 package with flush perimeter terminals and pin-1 dot.
    shadow(0, 0, 5.0, 5.0);
    for (const [u, v] of leads) {
      if (Math.hypot(u, v) < 1.0) continue; // Center exposed thermal pad sits beneath the body.
      const horiz = Math.abs(u) > Math.abs(v);
      box(u, v, 0, horiz ? 0.55 : 0.22, horiz ? 0.22 : 0.55, 0.22, tin);
    }
    box(0, 0, 0.06, 5.0, 5.0, 0.82, plastic, 0.12);
    prism(-1.7, 1.7 * sgn, 0.9, circle(0.24), 0.02, [0x686b72, 0.2]);
  } else if (footprintId === 'BoardLab:SOT-223-3_TabPin2') {
    // SOT-223-3: 3.7 × 6.7 × 1.6 mm body, 3 left leads and one wide right thermal tab.
    shadow(0, 0, 3.7, 6.7);
    for (const [u, v] of leads) {
      const tab = u > 0;
      const lw = tab ? 3.0 : 0.72;
      box(u, v, 0, 1.15, lw, 0.32, tin);
      box(u - Math.sign(u) * 0.75, v, 0.34, 1.35, lw, 0.24, tin);
    }
    box(0, 0, 0.12, 3.7, 6.7, 1.55, plastic, 0.2);
    prism(-1.1, 2.5 * sgn, 1.69, circle(0.28), 0.02, [0x686b72, 0.2]);
  } else if (footprintId === 'BoardLab:SOT-23-5') {
    // SOT-23-5: 1.6 × 2.9 × 1.05 mm body, 3 left leads and 2 right leads.
    shadow(0, 0, 1.6, 2.9);
    for (const [u, v] of leads) {
      box(u, v, 0, 0.65, 0.42, 0.25, tin);
      box(u - Math.sign(u) * 0.3, v, 0.27, 0.55, 0.42, 0.18, tin);
    }
    box(0, 0, 0.12, 1.6, 2.9, 1.0, plastic, 0.14);
    prism(-0.35, 1.0 * sgn, 1.14, circle(0.18), 0.02, [0x686b72, 0.2]);
  } else if (footprintId === 'BoardLab:SOIC-16_3.9x9.9mm_P1.27mm') {
    // Narrow SOIC-16: 3.9 × 9.9 × 1.45 mm body, 8 leads per side at 1.27 mm pitch.
    shadow(0, 0, 3.9, 9.9);
    for (const [u, v] of leads) {
      box(u, v, 0, 0.85, 0.42, 0.28, tin);
      box(u - Math.sign(u) * 0.45, v, 0.3, 0.75, 0.42, 0.22, tin);
    }
    box(0, 0, 0.18, 3.9, 9.9, 1.4, plastic, 0.18);
    prism(-1.15, 4.1 * sgn, 1.6, circle(0.32), 0.02, [0x686b72, 0.2]);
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
    prism(-w * 0.32, d * 0.34 * sgn, h + 0.28, circle(Math.min(0.36, w * 0.095)), 0.02, [0x686b72, 0.2]);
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
  function drill(pad, diameter) {
    if (!(diameter > 0)) return;
    const { x_mm: x, y_mm: y, shape: sh } = pad;
    const isSlot = sh?.kind === 'oval' && sh.r > 0 && diameter > 2 * sh.r * 0.95 &&
      Math.hypot(sh.bx - sh.ax, sh.by - sh.ay) > 1e-4;
    if (isSlot) {
      const axis = Math.hypot(sh.bx - sh.ax, sh.by - sh.ay);
      const radius = Math.max(0.1, Math.min(sh.r * 0.85, (diameter - axis) * 0.5));
      const ax = x + sh.ax, ay = y + sh.ay, bx = x + sh.bx, by = y + sh.by;
      holes.push([x, y, radius, ax, ay, bx, by]);
      wall(capsule(ax, ay, bx, by, radius), barrel);
      return;
    }
    const radius = diameter / 2;
    holes.push([x, y, radius]);
    wall(circle(radius, diameter < 1 ? 12 : 24).map(([dx, dy]) => [x + dx, y + dy]), barrel);
  }
  for (const pad of board.pads || []) drill(pad, pad.drill_mm);
  for (const via of board.vias || []) drill(via, via.drill_mm || 0.3);

  const wallEnd = count / 10;
  const byRef = new Map(symbols.map(sym => [sym.ref, sym]));
  const parts = placements(board, symbols, boardBytes);
  const hasKicadOrigin = board.format === 'kicad_pcb' && Boolean(boardBytes);
  const components = [];
  const silk = silkFootprints(board, parts);
  for (const footprint of silk) {
    if (footprint.lands.length < 2) continue; // Mounting holes, single test points.
    const placement = parts.get(footprint.ref);
    const part = partFrame(footprint, byRef.get(footprint.ref), placement, hasKicadOrigin);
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
    // DSN can give pin 1. Use the body centre, rounded to inspection precision.
    if (board.format === 'dsn') placement.point_mm = [part.x, part.y].map(v => Number(v.toFixed(4)));
    components.push({ placement, min, max, start, end: count / 10 });
  }
  return { vertices: vertices.subarray(0, count), outline, holes, shadows,
    components, wallEnd, centre: [cx, cy], silk };
}
