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

export const trackShape = t => ({ pts: [t.from, t.to], r: t.width_mm / 2 });
export const viaShape = v => ({ pts: [v.at], r: v.radius_mm });
export const shapeOf = item => (item.at ? viaShape(item) : trackShape(item));

export const boxShape = ([x0, y0, x1, y1]) => ({ pts: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], r: 0, filled: true });
