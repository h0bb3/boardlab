// SPDX-License-Identifier: GPL-3.0-only
// Checks → Copper balance: copper per layer, the difference between the two sides, and where it is missing.
import { BALANCE_LABELS, BALANCE_NOTE, COPPER_KINDS, measureCopper } from '../doc/copper-balance.js';

const $ = id => document.getElementById(id);
const SVG = 'http://www.w3.org/2000/svg';
const POUR = { estimated: ' (pour estimated)', mixed: ' (pour partly estimated)' };
const NAMES = { pads: 'Pads', vias: 'Vias', tracks: 'Tracks', drawings: 'Drawings', zones: 'Zones' };
const el = (tag, className, ...content) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...content);
  return node;
};
const svg = (tag, attributes) => {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
};
const percent = v => (v === null ? 'Not measured' : `${v.toFixed(1)}%`);
const area = v => `${v.toFixed(v < 100 ? 1 : 0)} mm²`;
const count = (n, one) => `${n} ${n === 1 ? one : `${one}s`}`;

function layerRow(layer, side, partial) {
  const bar = el('div', 'balance-bar', el('span'));
  bar.setAttribute('aria-hidden', 'true');
  bar.firstChild.style.width = `${Math.min(100, layer.coverage_pct ?? 0)}%`;
  const parts = COPPER_KINDS.filter(k => layer.by_kind_mm2[k] > 0).map(k => `${NAMES[k]} ${layer.coverage_pct === null ? area(layer.by_kind_mm2[k]) : percent(layer.by_kind_pct[k])}`);
  return el('li', side,
    el('div', 'balance-head', el('span', '', layer.layer), el('span', '', `${percent(layer.coverage_pct)} · ${area(layer.copper_mm2)}${partial ? ' measured' : ''}`)),
    bar,
    el('div', 'balance-parts', `${parts.join(' · ') || (partial ? 'No copper could be measured' : 'No copper')}${POUR[layer.pour] ?? ''}`),
    el('div', 'balance-parts', `${layer.trace_length_mm.toFixed(1)} mm of tracks · ${count(layer.pads, 'pad')} · ${count(layer.vias, 'via')}`));
}

function layerMap(layer, side, { map, outline }) {
  const [x0, y0, x1, y1] = outline.box, [w, h] = [x1 - x0, y1 - y0];
  const drawing = svg('svg', { viewBox: `0 0 ${w} ${h}`, role: 'img' });
  const bare = layer.coverage_map.flat().filter(v => v !== null && v < 0.05).length;
  const all = layer.coverage_map.flat().filter(v => v !== null).length;
  const corner = (down, right) => {
    const cells = layer.coverage_map.flatMap((line, r) => line.filter((v, c) => v !== null && (r + 0.5 > map.rows / 2) === down && (c + 0.5 > map.cols / 2) === right));
    return cells.length ? [`${down ? 'bottom' : 'top'} ${right ? 'right' : 'left'} ${Math.round((cells.reduce((a, b) => a + b, 0) / cells.length) * 100)}%`] : [];
  };
  const corners = [false, true].flatMap(down => [false, true].flatMap(right => corner(down, right)));
  drawing.setAttribute('aria-label', `${layer.layer} copper: ${corners.join(', ')}. ${bare} of ${all} areas have almost none.`);
  layer.coverage_map.forEach((line, r) => line.forEach((v, c) => {
    if (v === null) return;
    const tile = svg('rect', { x: (c * w) / map.cols, y: (r * h) / map.rows, width: w / map.cols, height: h / map.rows, 'fill-opacity': v });
    const title = svg('title', {});
    title.textContent = `${layer.layer} ${Math.round(v * 100)}%`;
    tile.append(title);
    drawing.append(tile);
  }));
  drawing.append(svg('path', { d: outline.loops.map(ring => `M${ring.map(([x, y]) => `${(x - x0).toFixed(3)} ${(y1 - y).toFixed(3)}`).join('L')}Z`).join('') }));
  return el('figure', side, drawing, el('figcaption', '', layer.layer));
}

export function createCopperBalance() {
  const card = $('copper-balance-card'), pill = $('balance-status');
  let inspect = null, bytes = null, report = null, problem = '', drawn = null;

  // Measured on the PCB in view, once, and only while Checks is open.
  return function update({ board, visible, stale, proposal, revision }) {
    card.hidden = !board;
    if (board?.inspect !== inspect || board?.boardBytes !== bytes) {
      [inspect, bytes] = [board?.inspect ?? null, board?.boardBytes ?? null];
      report = null;
      problem = '';
    }
    if (!board || !visible) return;
    if (!report && !problem) {
      try {
        report = measureCopper(board);
      } catch (err) {
        problem = String(err?.message || err); // An odd file must not stop the rest of the page.
      }
    }
    const status = report?.status ?? 'unknown';
    const label = status === 'unknown' ? BALANCE_LABELS.unknown : `${BALANCE_LABELS[status]} · ${report.difference_pp.toFixed(1)} pp`;
    pill.className = status;
    if (pill.textContent !== label) pill.textContent = label;
    $('balance-report').hidden = !report;
    $('balance-basis').textContent = problem ? `Could not measure this PCB. ${problem}`
      : stale ? 'Previous PCB. Recompile to measure the current schematic.'
      : proposal ? 'Measured on the proposal in view.' : `Measured on approved Revision ${revision}.`;
    if (!report || drawn === report) return;
    drawn = report;
    const last = report.layers.length - 1;
    const side = i => (i === 0 ? 'balance-front' : i === last ? 'balance-back' : 'balance-inner');
    $('balance-summary').className = `status-box ${{ moderate: 'warn', high: 'err', unknown: 'warn' }[status] ?? ''}`;
    $('balance-summary').textContent = report.summary;
    $('balance-layers').replaceChildren(...report.layers.map((l, i) => layerRow(l, side(i), report.partial)));
    const mapped = Boolean(report.outline && report.map);
    $('balance-maps').hidden = $('balance-legend').hidden = !mapped;
    $('balance-maps').replaceChildren(...(mapped ? report.layers.map((l, i) => layerMap(l, side(i), report)) : []));
    const { totals } = report;
    $('balance-totals').replaceChildren(...[
      ['Difference', report.difference_pp === null ? 'Not measured' : `${report.difference_pp.toFixed(1)} pp`],
      ['Board area', report.board_area_mm2 === null ? 'Not measured' : area(report.board_area_mm2)],
      ['Trace length', `${totals.trace_length_mm.toFixed(1)} mm`],
      ['Pads and vias', `${count(totals.pads, 'pad')}, ${count(totals.vias, 'via')}`],
    ].map(([name, value]) => el('div', '', el('dt', '', name), el('dd', '', value))));
    $('balance-warnings').replaceChildren(...report.warnings.map(w => el('li', '', w)));
    $('balance-warnings').hidden = !report.warnings.length;
    $('balance-note').textContent = BALANCE_NOTE;
  };
}
