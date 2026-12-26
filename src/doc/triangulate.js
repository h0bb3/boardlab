// SPDX-License-Identifier: GPL-3.0-only
// Ear clipping for a polygon with holes. Whole-number coordinates below about
// 3e7 keep every orientation test exact, so aligned drills need no tolerances.

const area = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
const same = (a, b) => a[0] === b[0] && a[1] === b[1];

/** Twice the signed area, positive for a counter-clockwise ring. */
export function ringArea(ring) {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += (ring[j][0] - ring[0][0]) * (ring[i][1] - ring[0][1]) - (ring[i][0] - ring[0][0]) * (ring[j][1] - ring[0][1]);
  }
  return sum;
}

function link(ring) {
  const nodes = ring.map(p => ({ p }));
  nodes.forEach((n, i) => {
    n.next = nodes[(i + 1) % nodes.length];
    n.prev = nodes[(i + nodes.length - 1) % nodes.length];
  });
  return nodes;
}

// Whether a line from this corner towards q starts inside the polygon.
function opensTowards({ prev, p, next }, q) {
  return area(prev.p, p, next.p) > 0
    ? area(p, next.p, q) > 0 && area(prev.p, p, q) > 0
    : area(p, next.p, q) > 0 || area(prev.p, p, q) > 0;
}

// Nodes by position, so a search looks only at its surroundings.
class Grid {
  constructor([x0, y0, x1, y1], count) {
    this.cell = Math.max(1, Math.sqrt((x1 - x0 + 1) * (y1 - y0 + 1) / count) * 2);
    this.x = x0;
    this.y = y0;
    this.cols = Math.floor((x1 - x0) / this.cell) + 1;
    this.rows = Math.floor((y1 - y0) / this.cell) + 1;
    this.cells = Array.from({ length: this.cols * this.rows }, () => []);
  }

  add(node) {
    const [x, y] = node.p;
    this.cells[Math.floor((y - this.y) / this.cell) * this.cols + Math.floor((x - this.x) / this.cell)].push(node);
  }

  /** The cells that touch a box. */
  * near(minX, minY, maxX, maxY) {
    const col = x => Math.floor((x - this.x) / this.cell), row = y => Math.floor((y - this.y) / this.cell);
    const right = Math.min(this.cols - 1, col(maxX)), top = Math.min(this.rows - 1, row(maxY));
    for (let r = Math.max(0, row(minY)); r <= top; r++) {
      for (let c = Math.max(0, col(minX)); c <= right; c++) yield this.cells[r * this.cols + c];
    }
  }
}

function blocks(m, q, [lowX, lowY, highX, highY], { p: a, next: { p: b } }) {
  if ((a[0] < lowX && b[0] < lowX) || (a[0] > highX && b[0] > highX) ||
      (a[1] < lowY && b[1] < lowY) || (a[1] > highY && b[1] > highY)) return false;
  const s = area(m, q, a), t = area(m, q, b);
  if (s === 0 && !same(a, m) && !same(a, q) &&
      a[0] >= lowX && a[0] <= highX && a[1] >= lowY && a[1] <= highY) return true;
  return ((s > 0 && t < 0) || (s < 0 && t > 0)) && area(a, b, m) * area(a, b, q) < 0;
}

/**
 * The outline runs counter-clockwise and the holes clockwise, without touching.
 * Returns counter-clockwise triangles whose corners are the given points.
 */
export function triangulate(outline, holes = []) {
  const nodes = link(outline);
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of outline) {
    box[0] = Math.min(box[0], x);
    box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x);
    box[3] = Math.max(box[3], y);
  }
  const total = holes.reduce((sum, ring) => sum + ring.length + 2, outline.length);
  const reach = Math.max(box[2] - box[0], box[3] - box[1]);
  const grid = new Grid(box, total);
  // An edge is found from its first node. One longer than a cell is always tried.
  const long = [];
  const isLong = ({ p, next }) => Math.max(Math.abs(next.p[0] - p[0]), Math.abs(next.p[1] - p[1])) > grid.cell;
  function index(node) {
    grid.add(node);
    if (isLong(node)) long.push(node);
  }
  nodes.forEach(index);

  // Nothing may cross the bridge m-q or touch it between its ends.
  function isClear(m, q, ring) {
    const span = [Math.min(m[0], q[0]), Math.min(m[1], q[1]), Math.max(m[0], q[0]), Math.max(m[1], q[1])];
    if (ring.some(n => blocks(m, q, span, n)) || long.some(n => blocks(m, q, span, n))) return false;
    const c = grid.cell;
    for (const list of grid.near(span[0] - c, span[1] - c, span[2] + c, span[3] + c)) {
      if (list.some(n => blocks(m, q, span, n))) return false;
    }
    return true;
  }
  function findBridge(m, ring) {
    const far = n => Math.hypot(n.p[0] - m[0], n.p[1] - m[1]);
    for (let r = grid.cell, seen = 0; seen < 2 * reach; seen = r, r *= 2) {
      const found = [];
      for (const list of grid.near(m[0], m[1] - r, m[0] + r, m[1] + r)) {
        for (const n of list) {
          const d = far(n);
          if (n.p[0] > m[0] && d > seen && d <= r && opensTowards(n, m)) found.push([d, n]);
        }
      }
      const hit = found.sort((a, b) => a[0] - b[0]).find(([, n]) => isClear(m, n.p, ring));
      if (hit) return hit[1];
    }
    throw new Error('Could not triangulate the board outline.');
  }

  // Join the holes from the right. Those still to come cannot reach a bridge
  // that starts at this hole's rightmost point and continues to the right.
  const rightmost = holes.map(ring => ring.reduce((best, p, i) => (p[0] > ring[best][0] ? i : best), 0));
  const order = holes.map((_, i) => i).sort((a, b) => holes[b][rightmost[b]][0] - holes[a][rightmost[a]][0]);
  for (const i of order) {
    const ring = link(holes[i]);
    const from = ring[rightmost[i]];
    const to = findBridge(from.p, ring);
    const back = { p: from.p, prev: from.prev }, again = { p: to.p, prev: back, next: to.next };
    back.next = again;
    from.prev.next = back;
    to.next.prev = again;
    to.next = from;
    from.prev = to;
    for (const n of [...ring, back, again]) {
      nodes.push(n);
      index(n);
    }
    if (isLong(to)) long.push(to);
  }

  // Only a corner that is not convex can lie in another corner's ear. Corners
  // only become more convex as ears go, so none has to be added later.
  const turn = n => area(n.prev.p, n.p, n.next.p);
  const corners = new Grid(box, total);
  for (const n of nodes) {
    n.blocks = turn(n) <= 0;
    if (n.blocks) corners.add(n);
  }
  function isEar({ prev: { p: a }, p: b, next: { p: c } }) {
    if (area(a, b, c) <= 0) return false;
    const minX = Math.min(a[0], b[0], c[0]), maxX = Math.max(a[0], b[0], c[0]);
    const minY = Math.min(a[1], b[1], c[1]), maxY = Math.max(a[1], b[1], c[1]);
    for (const list of corners.near(minX, minY, maxX, maxY)) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (!list[i].blocks) {
          list[i] = list.at(-1);
          list.pop();
          continue;
        }
        const { p } = list[i];
        if (p[0] < minX || p[0] > maxX || p[1] < minY || p[1] > maxY) continue;
        if (same(p, a) || same(p, b) || same(p, c)) continue;
        if (area(a, b, p) >= 0 && area(b, c, p) >= 0 && area(c, a, p) >= 0) return false;
      }
    }
    return true;
  }
  const triangles = [];
  let node = nodes[0], left = nodes.length, tried = 0;
  while (left > 2) {
    if (isEar(node)) {
      const { prev, next } = node;
      triangles.push([prev.p, node.p, next.p]);
      prev.next = next;
      next.prev = prev;
      node.blocks = false;
      prev.blocks &&= turn(prev) <= 0;
      next.blocks &&= turn(next) <= 0;
      left--;
      tried = 0;
      node = next.next;
    } else {
      node = node.next;
      if (++tried > left) throw new Error('Could not triangulate the board outline.');
    }
  }
  return triangles;
}
