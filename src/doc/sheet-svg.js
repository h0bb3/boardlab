// SPDX-License-Identifier: GPL-3.0-only
// What the drawings on paper share: numbers, text that fits, lines and dimensions, in paper millimetres.
import { xml } from './pinout-svg.js';

export const INK = '#16282b', SOFT = '#4c6165', LINE = '#8a9b9e';

export const n = v => String(Number(v.toFixed(3)) + 0);
// Two decimals unless the third matters. Flattened curves are up to 1 µm too wide.
export const mm = v => (Math.abs(v * 100 - Math.round(v * 100)) < 0.15 ? v.toFixed(2) : v.toFixed(3));
export const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
export const scaleLabel = s => (s >= 1 ? `${n(s)}:1` : `1:${n(1 / s)}`);

const WIDE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7ff\uf900-\ufaff\uff00-\uff60]|\p{Extended_Pictographic}/u;
// Close to Arial, with some room for the wider fonts of other systems.
export function textWidth(text, size) {
  let width = 0;
  for (const c of text) width += WIDE.test(c) ? 1 : /[MW@%mw—…]/.test(c) ? 0.9 : /[A-Z]/.test(c) ? 0.7 : /[ .,:;'’|!()ijlft/·-]/.test(c) ? 0.33 : 0.57;
  return width * size * 1.06;
}

const clean = value => String(value ?? '').replaceAll('{slash}', '/').replace(/\s+/g, ' ').trim();

export function wrap(value, size, width) {
  const lines = [''];
  for (const word of clean(value).split(' ')) {
    const longer = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
    if (!lines.at(-1) || textWidth(longer, size) <= width) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  return lines;
}

export function text(x, y, value, { size = 2.6, width = 0, anchor = '', bold = false, fill = '', more = '' } = {}) {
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

export const line = (x1, y1, x2, y2, stroke = INK, width = 0.18) => `<path d="M${n(x1)} ${n(y1)}L${n(x2)} ${n(y2)}" stroke="${stroke}" stroke-width="${width}"/>`;
export const rect = (x, y, w, h, attrs) => `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" ${attrs}/>`;

export function arrow(x, y, dx, dy) { // The tip, and where it points.
  const [bx, by] = [x - dx * 2.6, y - dy * 2.6];
  return `<path d="M${n(x)} ${n(y)}L${n(bx + dy * 0.45)} ${n(by - dx * 0.45)}L${n(bx - dy * 0.45)} ${n(by + dx * 0.45)}Z" fill="${INK}"/>`;
}

// From a to b along one axis, at a fixed place on the other.
export function dimension(a, b, at, label, vertical) {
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
