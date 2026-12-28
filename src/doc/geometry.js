// SPDX-License-Identifier: GPL-3.0-only
// Distances between copper shapes. A shape is a filled polygon or a line, grown by a radius.

export function pointToSegment([x, y], [ax, ay], [bx, by]) {
  const [dx, dy] = [bx - ax, by - ay];
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

function segmentGap(a, b, c, d) {
  const side = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) return 0;
  return Math.min(pointToSegment(a, c, d), pointToSegment(b, c, d), pointToSegment(c, a, b), pointToSegment(d, a, b));
}

export function insidePolygon([x, y], pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [[xi, yi], [xj, yj]] = [pts[i], pts[j]];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function edges({ pts, filled }) {
  const list = pts.slice(1).map((p, i) => [pts[i], p]);
  if (filled) list.push([pts.at(-1), pts[0]]);
  return list.length ? list : [[pts[0], pts[0]]];
}

/** Free distance between two shapes. Zero or less means that they touch. */
export function gap(a, b) {
  if ((a.filled && insidePolygon(b.pts[0], a.pts)) || (b.filled && insidePolygon(a.pts[0], b.pts))) return -a.r - b.r;
  let least = Infinity;
  for (const [p, q] of edges(a)) for (const [s, t] of edges(b)) least = Math.min(least, segmentGap(p, q, s, t));
  return least - a.r - b.r;
}

export function padShape(pad) {
  const s = pad.shape;
  const at = pts => pts.map(([x, y]) => [pad.x_mm + x, pad.y_mm + y]);
  if (s.kind === 'circle') return { pts: at([[s.cx, s.cy]]), r: s.r };
  if (s.kind === 'oval') return { pts: at([[s.ax, s.ay], [s.bx, s.by]]), r: s.r };
  if (s.kind === 'path') return { pts: at(s.pts), r: s.w / 2 };
  if (s.kind === 'poly') return { pts: at(s.pts), r: 0, filled: true };
  return { pts: at([[s.lx, s.ly], [s.rx, s.ly], [s.rx, s.uy], [s.lx, s.uy]]), r: 0, filled: true };
}

// How many straight pieces keep a curve within error mm.
export function chords(r, sweep, error) {
  return error && r > error ? Math.min(4096, Math.ceil(sweep / (2 * Math.acos(1 - error / r)))) : 0;
}

// Points on the circle through three points, or a straight line when they do not bend. slack is how
// far the straight pieces between them are from the circle. error asks for more pieces.
export function arcPoints([ox, oy], [mx, my], [ex, ey], error) {
  // Measured from the first point, with the same limits as arc_circle in fabsrc.rs.
  const [bx, by, cx, cy] = [mx - ox, my - oy, ex - ox, ey - oy];
  const [b2, c2] = [bx * bx + by * by, cx * cx + cy * cy];
  const whole = c2 < 2.5e-13;
  const cross = bx * cy - by * cx;
  // An arc that ends where it starts is a whole circle, with the middle straight across.
  const x = whole ? bx / 2 : (cy * b2 - by * c2) / (2 * cross);
  const y = whole ? by / 2 : (bx * c2 - cx * b2) / (2 * cross);
  const r = Math.hypot(x, y);
  const minor = bx * (cx - bx) + by * (cy - by) > 0;
  if (whole ? r <= 1e-6 : !cross || (minor ? c2 < 8e-4 * r : r > 5000)) return [[ox, oy], [mx, my], [ex, ey]];
  const turn = 2 * Math.PI;
  const start = Math.atan2(-y, -x);
  const along = (px, py) => (((Math.atan2(py - y, px - x) - start) % turn) + turn) % turn;
  const sweep = whole ? turn : along(cx, cy) - (cross > 0 ? 0 : turn);
  const steps = Math.max(8, Math.ceil(Math.abs(sweep) * 16), chords(r, Math.abs(sweep), error));
  const slack = r * (1 - Math.cos(sweep / steps / 2));
  const pts = Array.from({ length: steps + 1 }, (_, i) => [ox + x + r * Math.cos(start + (sweep * i) / steps), oy + y + r * Math.sin(start + (sweep * i) / steps)]);
  return Object.assign(pts, { slack, circle: { at: [ox + x, oy + y], r, start, sweep } });
}

/** The points where an arc reaches farthest: its ends, and where it crosses its circle's axes. */
export function arcExtremes(a, mid, b) {
  const { circle } = arcPoints(a, mid, b);
  if (!circle) return [a, mid, b];
  const { at: [x, y], r, start, sweep } = circle, turn = 2 * Math.PI;
  const past = angle => { const d = (((angle - start) * Math.sign(sweep)) % turn + turn) % turn; return d < Math.abs(sweep); };
  return [a, b, ...[[1, 0], [0, 1], [-1, 0], [0, -1]].filter(([u, v]) => past(Math.atan2(v, u))).map(([u, v]) => [x + u * r, y + v * r])];
}

/** A track's centre line. A curved track has a point in the middle of its arc, mid, and on the board
 * also the router's path. Three rounded points say too little about an almost closed circle. */
export const trackPath = t => t.path ?? (t.mid ? arcPoints(t.from, t.mid, t.to, 5e-4) : [t.from, t.to]);
export const trackLength = t => trackPath(t).reduce((sum, p, i, all) => (i ? sum + Math.hypot(p[0] - all[i - 1][0], p[1] - all[i - 1][1]) : 0), 0);
/** How far a point is from the centre line. */
export const offTrack = (p, t) => {
  const path = trackPath(t);
  return Math.min(...path.slice(1).map((to, i) => pointToSegment(p, path[i], to)));
};
/** Every point where the centre lines of two tracks cross. */
export function crossings(a, b) {
  const [p, q] = [trackPath(a), trackPath(b)];
  const found = [];
  for (let i = 1; i < p.length; i++) {
    const [[ax, ay], [bx, by]] = [p[i - 1], p[i]];
    for (let j = 1; j < q.length; j++) {
      const [[cx, cy], [dx, dy]] = [q[j - 1], q[j]];
      const area = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
      if (!area) continue;
      const t = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / area;
      const u = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / area;
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) found.push([ax + t * (bx - ax), ay + t * (by - ay)]);
    }
  }
  return found;
}

export const trackShape = t => ({ pts: trackPath(t), r: t.width_mm / 2 });
export const viaShape = v => ({ pts: [v.at], r: v.radius_mm });
export const shapeOf = item => (item.at ? viaShape(item) : trackShape(item));

export const boxShape = ([x0, y0, x1, y1]) => ({ pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], r: 0, filled: true });
