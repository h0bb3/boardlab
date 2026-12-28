// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles, routeNative } from '../native-router.js';
import { measureCopper } from '../../src/doc/copper-balance.js';
import { READS, TOOLS } from '../../src/api/schema.js';

const near = (actual, expected, share = 0.003, what = '') =>
  assert.ok(Math.abs(actual - expected) <= Math.max(0.02, Math.abs(expected) * share), `${what} ${actual} is not ${expected}`);

const NAMES = ['', 'A', 'B', 'GND'];
const net = i => `(net ${i} "${NAMES[i]}")`;
const frame = '(gr_rect (start 0 0) (end 40 30) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))';
const TWO = '(0 "F.Cu" signal) (31 "B.Cu" signal)';
const FOUR = '(0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal)';
const kicad = (body, { edges = frame, layers = TWO, version = 20240108 } = {}) =>
  `(kicad_pcb (version ${version}) (generator "test") (general (thickness 1.6)) (layers ${layers} (44 "Edge.Cuts" user))
  ${NAMES.map((_, i) => net(i)).join(' ')} ${edges} ${body})`;
const track = (i, from, to, width, layer = 'F.Cu') => `(segment (start ${from}) (end ${to}) (width ${width}) (layer "${layer}") (net ${i}))`;
const via = (i, at, size, drill, more = '') => `(via (at ${at}) (size ${size}) (drill ${drill}) (layers "F.Cu" "B.Cu") ${more} (net ${i}))`;
const part = (at, pads) => `(footprint "T:U" (layer "F.Cu") (at ${at}) (property "Reference" "U1" (at 0 0) (layer "F.SilkS")) ${pads})`;
const smd = (pin, at, i, size, layer = 'F.Cu') => `(pad "${pin}" smd rect (at ${at}) (size ${size}) (layers "${layer}") ${net(i)})`;
const xy = pts => `(pts ${pts.map(([x, y]) => `(xy ${x} ${y})`).join(' ')})`;
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const zone = (i, layer, outline, { fill = null, more = '', thin = 0.25, clearance = 0.5 } = {}) =>
  `(zone (net ${i}) (net_name "${NAMES[i]}") (layer "${layer}") (connect_pads (clearance ${clearance})) (min_thickness ${thin}) ${more}
  (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon ${xy(outline)})
  ${fill ? fill.map(p => `(filled_polygon (layer "${layer}") ${xy(p)})`).join(' ') : ''})`;

async function measure(text, filename = 'test.kicad_pcb') {
  const files = { filename, boardBytes: Buffer.from(text), proBytes: null };
  return measureCopper({ ...files, inspect: (await inspectNative(files)).inspect });
}
const demo = async id => {
  const files = loadDemoFiles(id);
  return { ...files, inspect: (await inspectNative(files)).inspect };
};

test('areas agree with geometry, and overlapping copper counts once', async () => {
  const m = await measure(kicad(
    part('10 10', smd(1, '0 0', 1, '4 2')) +
    track(1, '10 10', '30 10', 1) + // From the middle of the pad: 2 mm of it lies inside.
    track(1, '20 10', '20 25', 0.5) + via(1, '30 10', 2, 1) + track(2, '3 20', '15 28', 0.2, 'B.Cu')));
  const [front, back] = m.layers;
  near(m.board_area_mm2, 1200, 1e-3);
  near(front.by_kind_mm2.pads, 8);
  near(front.by_kind_mm2.vias, Math.PI * (1 - 0.25));
  // 18 mm to the right of the pad, less the part under the via's land, plus the crossing track.
  const under = 2 * (0.5 * Math.sqrt(0.75) / 2 + Math.asin(0.5) / 2); // Half of the land within ±0.5 mm.
  near(front.by_kind_mm2.tracks, 18 - under + 14.5 * 0.5 + (Math.PI * 0.25 ** 2) / 2);
  near(front.copper_mm2, front.by_kind_mm2.pads + front.by_kind_mm2.vias + front.by_kind_mm2.tracks, 1e-3);
  const slope = Math.hypot(12, 8);
  near(back.by_kind_mm2.tracks, slope * 0.2 + Math.PI * 0.1 ** 2);
  assert.deepEqual([front.trace_length_mm, back.trace_length_mm], [35, +slope.toFixed(2)]);
  assert.deepEqual([front.pads, back.pads, front.vias, back.vias], [1, 0, 1, 1]);
  assert.deepEqual(m.totals, { trace_length_mm: +(35 + slope).toFixed(2), pads: 1, vias: 1, zones: 0 });
  assert.deepEqual([m.status, m.warnings], ['balanced', []]);
});

test('tracks on a regular grid give the same exact area wherever the grid lies', async () => {
  const edges = '(gr_rect (start 0 0) (end 100 191) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))';
  for (const [pitch, width] of [[0.5, 0.1], [0.955, 0.36], [1.27, 0.127], [0.191, 0.08]]) {
    for (const shift of [0, 0.03, 0.12]) {
      const tracks = Array.from({ length: 140 }, (_, i) => track(1, `2 ${2 + shift + i * pitch}`, `98 ${2 + shift + i * pitch}`, width)).join('');
      const m = await measure(kicad(tracks, { edges }));
      near(m.layers[0].copper_mm2, 140 * (96 * width + Math.PI * (width / 2) ** 2), 0.002, `${pitch} mm pitch, moved ${shift} mm`);
    }
  }
});

test('curved tracks, cutouts and copper outside the board', async () => {
  const m = await measure(kicad(
    '(arc (start 10 15) (mid 15 10) (end 20 15) (width 0.5) (layer "F.Cu") (net 1))' + track(1, '35 5', '45 5', 1) + track(1, '30 24', '30 28', 1, 'B.Cu'),
    { edges: `${frame} (gr_circle (center 30 24) (end 32 24) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))` }));
  near(m.board_area_mm2, 1200 - Math.PI * 4, 1e-3);
  near(m.layers[0].trace_length_mm, Math.PI * 5 + 10);
  near(m.layers[0].copper_mm2, Math.PI * 5 * 0.5 + Math.PI * 0.25 ** 2 + 5 + Math.PI * 0.25 / 2);
  near(m.layers[1].copper_mm2, 2 + Math.PI * 0.25 / 2);
});

test('the status follows the difference between the outer layers', async () => {
  const block = (percent, layer) => {
    const area = rect(2, 2, 2 + (1200 * percent) / 100 / 25, 27);
    return zone(3, layer, area, { fill: [area] });
  };
  for (const [front, back, status, difference] of [
    [60, 60, 'balanced', 0], [10, 25, 'balanced', 15], [10, 25.2, 'moderate', 15.2], [45, 25, 'moderate', 20], [45.2, 25, 'high', 20.2], [0, 70, 'high', 70],
  ]) {
    const m = await measure(kicad((front ? block(front, 'F.Cu') : '') + block(back, 'B.Cu')));
    assert.deepEqual([m.status, m.difference_pp], [status, difference]);
    near(m.layers[1].coverage_pct, back, 0.001);
    if (status === 'high') assert.match(m.summary, front > back ? /F\.Cu has .* thieving on B\.Cu/ : /B\.Cu has .* thieving on F\.Cu/);
  }
  const four = await measure(kicad(zone(3, 'In1.Cu', rect(1, 1, 39, 29), { fill: [rect(1, 1, 39, 29)] }), { layers: FOUR }));
  assert.deepEqual(four.layers.map(l => l.coverage_pct), [0, 88.7, 0, 0]);
  assert.equal(four.status, 'balanced', 'inner layers are listed but not compared');
});

test('the map follows the proportions of the board, with the top row first', async () => {
  const m = await measure(kicad(zone(3, 'F.Cu', rect(0, 0, 20, 15), { fill: [rect(0, 0, 20, 15)] })));
  assert.deepEqual([m.map.cols, m.map.rows], [12, 9]);
  const map = m.layers[0].coverage_map;
  assert.deepEqual([map.length, map[0].length, map[0][0], map[0][11], map[8][0]], [9, 12, 1, 0, 0]);
  near(map[4][0], 0.5, 0.03);
  const corner = await measure(kicad('', { edges: `(gr_poly ${xy([[0, 0], [40, 0], [40, 10], [10, 10], [10, 30], [0, 30]])} (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))` }));
  assert.equal(corner.layers[0].coverage_map[8][11], null, 'outside the board');
  assert.equal(corner.layers[0].coverage_map[8][0], 0);
});

test('a pour without a fill is estimated: clearances, priority, keepouts, narrow necks and islands', async () => {
  const plane = zone(3, 'B.Cu', rect(0, 0, 40, 30), { thin: 0.2 });
  const pad = part('5 5', smd(1, '0 0', 3, '2 2', 'B.Cu'));
  const measured = async body => (await measure(kicad(body))).layers[1];
  const plain = await measured(plane + pad);
  assert.equal(plain.pour, 'estimated');
  const m = await measure(kicad(plane + pad)), gap = m.layers[1].copper_mm2;
  assert.match(m.warnings.join(), /no saved fill/);
  // The router's default edge clearance is the same on all four sides.
  const edge = (70 - Math.sqrt(4900 - 4 * (1200 - gap))) / 4;
  assert.ok(edge > 0.1 && edge < 0.6, `${edge}`);
  // A track of another net takes its width and 0.5 mm on each side.
  const cut = await measured(plane + pad + track(1, '10 15', '30 15', 0.3, 'B.Cu'));
  near(gap - (cut.copper_mm2 - cut.by_kind_mm2.tracks), 20 * 1.3 + Math.PI * 0.65 ** 2, 0.005);
  // Its own net does not.
  near((await measured(plane + pad + track(3, '10 15', '30 15', 0.3, 'B.Cu'))).copper_mm2, gap, 1e-3);
  // A track right across leaves a half without a pad, which KiCad removes.
  const half = await measured(plane + pad + track(1, '20 -1', '20 31', 1, 'B.Cu'));
  near(half.by_kind_mm2.zones + half.by_kind_mm2.pads, (20 - 1 - edge) * (30 - 2 * edge));
  // So does one that leaves a neck of 0.1 mm, but not one that leaves 0.4 mm.
  const neck = free => measured(plane + pad + track(1, `20 ${edge + free + 1}`, '20 31', 1, 'B.Cu'));
  near((await neck(0.1)).by_kind_mm2.zones, half.by_kind_mm2.zones, 0.01); // The way in to the neck stays.
  assert.ok((await neck(0.4)).by_kind_mm2.zones > 1.8 * half.by_kind_mm2.zones);
  // Another pour with priority, and an area without pours.
  const upper = zone(1, 'B.Cu', rect(20, 10, 30, 20), { fill: [rect(20, 10, 30, 20)], more: '(priority 1)' });
  near((await measured(plane + pad + upper)).copper_mm2, gap - (4 * 10 * 0.5 + Math.PI * 0.25), 0.005);
  const keepout = `(zone (net 0) (net_name "") (layers "F&B.Cu") (keepout (tracks allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed)) (polygon ${xy(rect(20, 10, 30, 20))}))`;
  near((await measured(plane + pad + keepout)).copper_mm2, gap - 100, 0.005);
});

test('the saved fill counts until the copper on the board has changed', async () => {
  const fill = [rect(1, 1, 39, 14), rect(1, 16, 39, 29)];
  const text = (more = '') => kicad(zone(3, 'B.Cu', rect(1, 1, 39, 29), { fill }) + part('5 5', smd(1, '0 0', 3, '2 2', 'B.Cu') + smd(2, '0 20', 3, '2 2', 'B.Cu')) + track(1, '1 15', '39 15', 0.5, 'B.Cu') + more);
  const saved = await measure(text());
  assert.equal(saved.layers[1].pour, 'saved');
  near(saved.layers[1].by_kind_mm2.zones + saved.layers[1].by_kind_mm2.pads, 2 * 38 * 13, 1e-3);
  const without = await measure(text().replace(/\(segment.*?\(net 1\)\)/s, ''));
  assert.equal(without.layers[1].pour, 'estimated', 'the track that kept the halves apart is gone');
  near(without.layers[1].by_kind_mm2.zones + without.layers[1].by_kind_mm2.pads, 38 * 28);
  const routed = await measure(text(track(2, '10 5', '30 5', 0.5, 'B.Cu')));
  assert.equal(routed.layers[1].pour, 'estimated');
  assert.match(routed.warnings.join(), /does not match the copper on the board now/);
  assert.doesNotMatch(routed.warnings.join(), /use the fill saved/);
  // KiCad 5 drew each filled polygon with a pen as wide as its narrowest copper.
  const old = await measure(kicad(zone(3, 'B.Cu', rect(9.8, 9.8, 20.2, 20.2), { fill: [rect(10, 10, 20, 20)], thin: 0.4 }), { version: 20171130 }));
  near(old.layers[1].copper_mm2, 100 + 40 * 0.2 + Math.PI * 0.04);
});

test('unused lands are left out as in the fabrication files', async () => {
  const ALL = '(remove_unused_layers yes) (keep_end_layers no)', ENDS = '(remove_unused_layers yes) (keep_end_layers yes)';
  const on = async body => (await measure(kicad(body, { layers: FOUR }))).layers.map((l, i) => (l.vias || l.pads ? i + 1 : '')).join('');
  const at = settings => via(1, '10 10', 2, 1, settings);
  const pad = settings => part('10 10', `(pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu") ${settings} ${net(1)})`);
  for (const [body, layers] of [
    [at(''), '1234'], [at(ALL), ''], [at(ENDS), '14'], [pad(ENDS), '14'], [pad('(remove_unused_layers no)'), '1234'],
    [pad(ENDS) + track(1, '10 10', '10 20', 0.2, 'In1.Cu'), '124'], [at(ALL) + track(1, '10 10', '10 20', 0.2), '1'],
    [at(ALL) + track(1, '10.8 10', '10.8 20', 0.2, 'In1.Cu'), ''], [at(ALL) + track(2, '10 10', '10 20', 0.2), ''],
    [at(`${ALL} (zone_layer_connections "F.Cu" "In1.Cu")`), '12'], [at('(start_end_only yes)') + track(1, '10 10', '10 20', 0.2, 'In1.Cu'), '14'],
  ]) assert.equal(await on(body), layers, body);
});

test('what cannot be read never passes as balanced', async () => {
  const open = await measure(kicad(track(1, '5 5', '20 5', 1), { edges: '(gr_line (start 0 0) (end 40 0) (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))' }));
  assert.deepEqual([open.status, open.difference_pp, open.board_area_mm2, open.layers[0].coverage_pct], ['unknown', null, null, null]);
  near(open.layers[0].copper_mm2, 15 + Math.PI / 4);
  assert.match(open.warnings.join(), /outline/);
  const odd = await measure(kicad(part('10 10', `(pad "1" smd trapezoid (at 0 0) (size 2 2) (rect_delta 0 0.5) (layers "F.Cu") ${net(1)})`)));
  assert.equal(odd.status, 'unknown');
  assert.match(odd.summary, /could not be read/);
  const drawn = await measure(kicad('(gr_text "GND" (at 10 10) (layer "F.Cu") (effects (font (size 1 1))))'));
  assert.match(drawn.warnings.join(), /Text, dimensions, dashed lines and hatched drawings on copper are not counted/);
  const empty = await measure(kicad(''));
  assert.deepEqual([empty.status, empty.layers.map(l => l.copper_mm2)], ['balanced', [0, 0]]);
});

// Found in review. The areas of pours come from a refill in KiCad 10.0.8.
const GROUND = rect(1, 1, 39, 29);
const GND_PAD = smd(1, '0 0', 3, '2 2', 'B.Cu');
const back = async (body, options) => (await measure(kicad(body, options))).layers.at(-1);
const poured = async (body, expected, share = 0.01) => {
  const layer = await back(body);
  // The KiCad figures are the pour with the pad inside it.
  near(layer.by_kind_mm2.zones + layer.by_kind_mm2.pads, expected, share, body.slice(0, 300));
  return layer;
};

test('dense grids and shallow arcs keep their area when rows are shared', async () => {
  const edges = size => `(gr_rect (start 0 0) (end ${size}) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))`;
  const grid = (layer, y0, x1) => Array.from({ length: 970 }, (_, i) => track(1, `2 ${y0 + i * 0.2}`, `${x1} ${y0 + i * 0.2}`, 0.1, layer)).join('');
  const uneven = await measure(kicad(grid('F.Cu', 2, 98) + grid('B.Cu', 2.03, 50), { edges: edges('100 200') }));
  assert.equal(uneven.status, 'high');
  near(uneven.difference_pp, 23.3, 0.03);
  const even = await measure(kicad(grid('F.Cu', 2, 98) + grid('B.Cu', 2.03, 98), { edges: edges('100 200') }));
  assert.equal(even.status, 'balanced');
  for (const shift of [0, 0.1]) {
    const arcs = Array.from({ length: 800 }, (_, i) => 2 + shift + 0.2 * i).map(y => `(arc (start 1 ${y}) (mid 2.5 ${y + 0.02}) (end 4 ${y}) (width 0.1) (layer "F.Cu") (net 1))`).join('');
    const m = await measure(kicad(arcs, { edges: edges('5 200') }));
    near(m.layers[0].copper_mm2, 246.31, 0.01, `arcs moved ${shift}`);
    assert.equal(m.status, 'high');
  }
  const pads = Array.from({ length: 1440 }, (_, i) => `(pad "${i}" smd circle (at ${1.05 + 0.5 * (i % 6)} ${3 + 0.6 * Math.floor(i / 6)}) (size 0.3 0.3) (layers "F.Cu"))`).join(''); // Without a net, or the router takes seconds to join them.
  const round = await measure(kicad(part('0 0', pads), { edges: edges('4.6 150') }));
  near(round.layers[0].copper_mm2, 1440 * Math.PI * 0.15 ** 2, 0.003);
  assert.equal(round.status, 'balanced');
});

test('pours follow KiCad: islands, touching zones, curves, clearances and connections', async () => {
  const pad = part('3 5', GND_PAD), ground = (options = {}) => zone(3, 'B.Cu', GROUND, options);
  // A saved fill around a wide track that is gone.
  const old = [rect(1, 1, 5, 29), rect(9, 1, 39, 29)];
  assert.equal((await poured(ground({ fill: [old[0]] }) + pad, 1063.99)).pour, 'estimated');
  await poured(zone(3, 'B.Cu', [[1, 1], [1, 1]]).replace(/\(polygon.*$/s, '(polygon (pts (xy 1 1) (arc (start 25 1) (mid 39 15) (end 25 29)) (xy 1 29))))') + pad, 979.87);
  await poured(zone(3, 'B.Cu', rect(1, 1, 7, 29)) + zone(3, 'B.Cu', rect(6, 1, 39, 29), { more: '(priority 1)' }) + pad, 1063.99);
  // Without any pad KiCad keeps the pour, whatever lies in it. With one, only what reaches it.
  const front = part('3 5', smd(1, '0 0', 3, '2 2', 'F.Cu')), split = track(1, '20 1', '20 29', 1, 'B.Cu');
  await poured(ground(), 1063.985);
  await poured(ground() + front, 1063.985);
  await poured(ground() + front + split, 1007.941);
  await poured(ground() + pad + split, 503.971);
  near((await back(ground() + pad + split + via(3, '30 15', 1, 0.5))).by_kind_mm2.zones, 503.971 - 4, 0.01, 'a loose via holds nothing');
  const joined = await back(ground() + pad + split + via(3, '30 15', 1, 0.5) + part('30 20', smd(1, '0 0', 3, '2 2', 'F.Cu')) + track(3, '30 15', '30 20', 0.3));
  near(joined.by_kind_mm2.zones, 1007.941 - 4, 0.01, 'a via to a pad on the front does');
  // Loose pieces above a certain area stay.
  const wall = track(1, '6 1.5', '6 28.5', 2, 'B.Cu');
  const modes = '(island_removal_mode 2) (island_area_min 1)';
  const kept = ground().replace('(fill yes', `(fill yes ${modes}`);
  assert.ok((await back(ground() + pad + wall)).coverage_pct < 20);
  near((await back(kept + pad + wall)).coverage_pct, 86.4, 0.01);
  // Overrides in a pad or its footprint.
  const tall = (n, more) => part('3 5', `${GND_PAD} (pad "2" smd rect (at 3 10) (size 2 ${n === 3 ? 27.5 : 27}) (layers "B.Cu") ${net(n)} ${n === 3 ? more : ''})`).replace('(pad "1"', `${n === 3 ? '' : more} (pad "1"`);
  near((await back(ground() + tall(3, '(zone_connect 0)'))).coverage_pct, 12.7, 0.02);
  near((await back(ground() + tall(1, '(clearance 0.15)'))).coverage_pct, 87.9, 0.01);
  // Copper stays in the hole of a zone with priority.
  const ring = zone(1, 'B.Cu', rect(10, 5, 35, 25), { more: '(priority 1)' }).replace(/\)\s*$/, ` (polygon ${xy(rect(12, 7, 33, 23))}))`);
  const both = await back(ground() + ring + part('3 5', GND_PAD + smd(2, '19 10', 3, '1 1', 'B.Cu') + smd(3, '8 10', 1, '1 1', 'B.Cu')));
  near(both.copper_mm2, 981.41, 0.02);
});

test('drawings, hollow pads and planes in a DSN are measured, and nothing is left out in silence', async () => {
  const filled = await measure(kicad('(gr_rect (start 1 1) (end 39 29) (stroke (width 0) (type solid)) (fill yes) (layer "F.Cu"))'));
  near(filled.layers[0].by_kind_mm2.drawings, 1064);
  assert.equal(filled.status, 'high');
  const custom = `(pad "1" smd custom (at 0 0) (size 0.5 0.5) (layers "F.Cu") ${net(1)} (options (clearance outline) (anchor circle)) (primitives (gr_circle (center 10 0) (end 0 0) (width 0.5) (fill no))))`;
  near((await measure(kicad(part('10 15', custom)))).layers[0].copper_mm2, 31.42, 0.02);
  const unread = async body => {
    const m = await measure(kicad(body));
    assert.equal(m.status, 'unknown', body);
    assert.ok(m.warnings.length, body);
  };
  await unread(zone(3, 'Lost.Cu', GROUND, { fill: [GROUND] }));
  await unread(zone(3, 'B.Cu', GROUND, { fill: [GROUND] }).replace(/\(filled_polygon.*$/s, '(filled_polygon (layer "B.Cu") (pts (xy 1 1) (xy ? 1) (xy 39 29))))'));
  await unread('(via (at 10 10) (size 2) (layers "F.Cu" "B.Cu") (net 1))'.replace('(size 2)', '(size 2) (drill x)'));
  await unread(`(gr_poly ${xy([[5, 5], [35, 25], [35, 5], [5, 25]])} (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))`);
  const large = await measure(kicad('(gr_text "GROUND SIDE" (at 20 15) (layer "F.Cu") (effects (font (size 6 6) (thickness 1))))'));
  assert.equal(large.status, 'unknown', 'a text that could matter');
  assert.match(large.summary, /text or drawings/);
  const dsn = `(pcb t (parser (string_quote ")) (resolution mm 1000) (unit mm)
    (structure (layer A (type signal)) (layer B (type signal)) (boundary (rect pcb 0 0 40 30)) (plane A (circle B 24 20 15)) (via V) (rule (width 0.25) (clearance 0.2)))
    (placement) (library (padstack V (shape (circle A 0.6)) (shape (circle B 0.6)) (attach off))) (network (net A)) (wiring (wire (path B 0.25 20 15 21 15) (net A))))`;
  const m = await measure(dsn, 'test.dsn');
  near(m.layers[1].coverage_pct, 37.7, 0.01);
});

test('second review: loose vias, zones that touch or nest, rims, dashed lines and saved fills', async () => {
  const pad = part('3 5', GND_PAD), split = track(1, '6 1.5', '6 28.5', 1, 'B.Cu'), ground = (outline = GROUND, options = {}) => zone(3, 'B.Cu', outline, options);
  const hole = (z, ring) => z.replace(/\)\s*$/, ` (polygon ${xy(ring)}))`);
  const pp = async (body, expected, share = 0.02) => {
    const m = await measure(kicad(body));
    near(m.difference_pp, expected, share, body.slice(0, 200));
    // The answer hangs on a loose piece, so it can also be left open.
    assert.ok(['high', 'unknown'].includes(m.status), m.status);
    if (m.status === 'unknown') assert.match(m.summary, /loose pieces .* Refill zones/);
  };
  // Two pours that only a via joins do not hold each other.
  await pp(zone(3, 'F.Cu', GROUND) + ground() + pad + split + via(3, '25 15', 0.8, 0.4), 77);
  // Each zone keeps its own pieces.
  await pp(ground(rect(1, 1, 8, 29)) + ground(rect(8, 1, 39, 29), { more: '(priority 1)' }) + pad + split, 84);
  await pp(hole(ground(), rect(4.3, 1.5, 38.5, 28.5)) + ground(rect(6, 3, 37, 27)) + pad, 73.7);
  // A pad that reaches 0.1 mm into the pour holds it.
  await pp(ground() + part('3 5', GND_PAD + smd(2, '22 -4.15', 3, '2 0.5', 'B.Cu')) + split, 86.4);
  // A dashed line can cut a pour in two.
  const dashed = await measure(kicad(ground() + pad + '(gr_line (start 6 1) (end 6 29) (stroke (width 0.15) (type dash)) (layer "B.Cu"))'));
  assert.ok(dashed.difference_pp < 13, `${dashed.difference_pp}`);
  assert.match(dashed.warnings.join(), /dashed lines/);
  // A saved fill that disagrees with the estimate, with no copper to prove it old, leaves the answer open.
  const differs = await measure(kicad(ground(GROUND, { fill: [rect(1, 1, 5, 29)] }) + pad));
  assert.equal(differs.status, 'unknown');
  assert.match(differs.summary, /saved fill .* Refill zones/);
  const hatched = await measure(kicad('(gr_rect (start 1 1) (end 39 29) (stroke (width 0.2) (type solid)) (fill hatch) (layer "F.Cu"))'));
  assert.equal(hatched.status, 'unknown');
  const lost = await measure(kicad(zone(3, 'B.Cu', GROUND, { fill: [GROUND] }).replace('(layer "B.Cu")', '(layers "F&B.Cu")').replace('(filled_polygon (layer "B.Cu")', '(filled_polygon (layer "Lost.Cu")')));
  assert.equal(lost.status, 'unknown');
  const cutout = ring => `(gr_poly ${xy(ring)} (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))`;
  const [a, b] = [rect(5, 5, 21, 21), rect(10, 10, 35, 25)];
  const turned = [...b.slice(1), b[0]];
  for (const body of [cutout(a) + cutout(b), cutout(rect(5, 5, 20, 20)) + cutout(rect(10, 5, 25, 20)), cutout(a) + cutout(turned), cutout(a) + cutout(a), cutout(a) + cutout(rect(8, 8, 12, 12))]) assert.equal((await measure(kicad(body))).status, 'unknown');
  assert.equal((await measure(kicad(cutout(a) + cutout(rect(25, 5, 35, 25))))).board_area_mm2, 1200 - 256 - 200);
});

test('pour pieces are connected through vias, other pours and layers', async () => {
  const pad = part('3 5', GND_PAD), split = track(1, '20 1', '20 29', 1, 'B.Cu'), ground = zone(3, 'B.Cu', GROUND);
  const stitched = via(3, '10 15', 0.8, 0.4) + via(3, '30 15', 0.8, 0.4);
  const size = async body => { const l = await back(body); return l.by_kind_mm2.zones; };
  const both = await size(zone(3, 'B.Cu', GROUND) + split), left = await size(ground + pad + split);
  assert.ok(both > 990 && left < 505, `${both} ${left}`);
  // A pour on the front with a via at each end joins the halves, and so does a track. One via does not.
  assert.ok(await size(ground + pad + split + stitched + zone(3, 'F.Cu', rect(8, 13, 32, 17))) > 990);
  assert.ok(await size(ground + pad + split + stitched + track(3, '10 15', '30 15', 0.3)) > 990);
  assert.ok(await size(ground + pad + split + via(3, '30 15', 0.8, 0.4) + zone(3, 'F.Cu', rect(8, 13, 32, 17))) < 505);
  // The front pour is cut in two as well.
  assert.ok(await size(ground + pad + split + stitched + zone(3, 'F.Cu', rect(8, 13, 32, 17)) + track(1, '20 1', '20 29', 1)) < 505);
  // Lands of different sizes belong to one via.
  const sized = via(3, '30 15', 0.8, 0.4, '(padstack (mode front_inner_back) (layer "Inner" (size 0.8)) (layer "B.Cu" (size 1)))');
  assert.ok(await size(ground + pad + split + via(3, '10 15', 0.8, 0.4) + sized + track(3, '10 15', '30 15', 0.3)) > 990);
  // Pours that share an edge, upright or level.
  const edge = (a, b, x) => zone(3, 'B.Cu', a) + zone(3, 'B.Cu', b, { more: '(priority 1)' }) + pad + x;
  assert.ok(await size(edge(rect(1, 1, 39, 24), rect(1, 24, 39, 29), track(1, '20 1', '20 24', 1, 'B.Cu'))) > 980);
  assert.ok(await size(edge(rect(1, 1, 30, 29), rect(30, 1, 39, 29), track(1, '1 15', '30 15', 1, 'B.Cu'))) > 960);
  // A small pour on the same side that goes round the end of the track.
  const short = track(1, '20 1', '20 24', 1, 'B.Cu');
  const halves = zone(3, 'B.Cu', rect(1, 1, 39, 24));
  assert.ok(await size(halves + zone(3, 'B.Cu', rect(15, 23, 25, 29), { more: '(priority 1)' }) + pad + short) > 830);
  assert.ok(await size(halves + pad + short) < 440);
});

test('third review: the verdict is that of a refill in KiCad 10.0.8, or left open', async () => {
  const at = (n, x, y, w, h, more = '', layer = 'B.Cu') => `(pad "${x}/${y}" smd rect (at ${x} ${y}) (size ${w} ${h}) (layers "${layer}") ${more} ${net(n)})`;
  const ground = (outline, more = '') => zone(3, 'B.Cu', outline, { more }), first = '(priority 1)';
  const wall = track(1, '4.5 3.5', '4.5 28.5', 1, 'B.Cu'), ends = at(1, 4.5, 3.5, 1, 1) + at(1, 4.5, 28.5, 1, 1), left = at(3, 2, 9, 1, 1);
  const low = rect(1, 3, 39, 29), base = ground(low) + wall + part('0 0', left + ends);
  const vias = more => [2, 9].map(x => via(3, `${x} 7`, 0.8, 0.4, more)).join('');
  const front = zone(3, 'F.Cu', rect(1, 1, 10, 9));
  const sizes = '(padstack (mode front_inner_back) (layer "Inner" (size 0.8)) (layer "B.Cu" (size 1)))';
  const mirrored = '(gr_text "GND" (at 6 2.2) (layer "B.Cu") (effects (font (size 1 1) (thickness 0.18)) (justify mirror)))';
  for (const [what, body, truth] of [
    ['a strip of 0.18 mm', ground([[1, 3], [7, 3], [7, 1], [39, 1], [39, 29], [1, 29]]) + ground([[1, 1], [8, 1], [8, 2.18], [3, 2.18], [3, 4], [1, 4]], first) + wall + part('0 0', left + ends + at(1, 6.4, 1.1, 6.4, 0.8)), 'balanced'],
    ['a pour in the place of another', ground(low) + zone(2, 'B.Cu', rect(1, 3, 36, 29), { more: first }) + wall + part('0 0', at(2, 2, 9, 1, 1) + ends + at(3, 37.5, 10, 1, 1)), 'high'],
    ['a pour that shares an edge', base + ground(rect(1, 1, 9, 3), first), 'high'],
    ['lands of two sizes', base + front + vias(sizes), 'high'],
    ['lands that come back', base + front + vias('(remove_unused_layers yes) (keep_end_layers no)'), 'high'],
    ['a pad with a clearance of its own', ground(low) + track(1, '7 5', '7 28.5', 1, 'B.Cu') + part('0 0', left + at(1, 7, 1.8, 1, 1, '(clearance 1.5)')), 'balanced'],
    ['a text in a neck', zone(3, 'F.Cu', GROUND) + ground(GROUND) + track(1, '6 4', '6 29', 1, 'B.Cu') + mirrored + part('3 5', `(pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu") ${net(3)})`), 'high'],
  ]) {
    const m = await measure(kicad(body));
    assert.ok([truth, 'unknown'].includes(m.status), `${what}: ${m.status} ${m.difference_pp}`);
    if (/edge|lands/.test(what)) assert.ok(m.difference_pp > 70, `${what}: ${m.difference_pp}`);
  }
  // Fourth review, with a wall that ends in pads.
  const wide = y => track(1, `6 ${y}`, '6 28.5', 1, 'B.Cu') + part('0 0', at(1, 6, y, 1, 1) + at(1, 6, 28.5, 1, 1));
  const through = (n, x, y) => part('0 0', `(pad "1" thru_hole circle (at ${x} ${y}) (size 0.8 0.8) (drill 0.4) (layers "*.Cu") ${net(n)})`);
  const bare = '(remove_unused_layers yes) (keep_end_layers no)', plane = (n, layer) => zone(n, layer, GROUND);
  for (const [what, body, layers] of [
    ['a land that is left out only grazes the pour', plane(3, 'F.Cu') + plane(3, 'In1.Cu') + ground(low) + through(3, 2, 9) + wall + part('0 0', ends) + via(3, '25 2.7', 0.8, 0.4, bare), FOUR],
    ['a text beside the only pad', plane(3, 'F.Cu') + plane(3, 'B.Cu') + wide(1.5) + through(3, 3, 3.5) + mirrored.replace('(at 6 2.2)', '(at 3 2.2)'), TWO],
    ['a hole without a land', ['F.Cu', 'B.Cu'].map(l => plane(3, l)).join('') + ['In1.Cu', 'In2.Cu'].map(l => plane(2, l)).join('') + through(3, 2, 9) + through(2, 2, 1.8) + wide(3.5) + via(2, '6 1.8', 0.8, 0.4, bare), FOUR],
  ]) {
    const m = await measure(kicad(body, { layers }));
    assert.ok(['high', 'unknown'].includes(m.status), `${what}: ${m.status} ${m.difference_pp}`);
  }
  // Pieces that KiCad is told to keep, and pours in one piece, leave no doubt.
  const kept = ground(low).replace('(fill yes', '(fill yes (island_removal_mode 2) (island_area_min 1)');
  assert.equal((await measure(kicad(kept + wall + part('0 0', left + ends)))).status, 'high');
  assert.equal((await measure(kicad(ground(rect(1, 1, 7, 29)) + ground(rect(7, 1, 39, 29), first) + part('0 0', left)))).status, 'high');
  // Fifth review, on a board of 10 × 10 mm.
  const edges = '(gr_rect (start 0 0) (end 10 10) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))', inset = rect(0.5, 0.5, 9.5, 9.5);
  const array = [1, 3, 5, 7, 9].flatMap(x => [1, 3, 5, 7, 9].map(y => `(pad "${x}${y}" thru_hole circle (at ${x} ${y}) (size 1.3 1.3) (drill 0.8) (layers "*.Cu") (clearance 0.25) ${bare} ${net(2)})`)).join('');
  const own = await measure(kicad(zone(2, 'In1.Cu', inset, { clearance: 0.25 }) + zone(3, 'B.Cu', inset, { clearance: 0.8 }) + part('0 0', array + at(3, 2, 2, 0.5, 0.5)), { edges, layers: FOUR }));
  near(own.difference_pp, 48.9, 0.05);
  assert.equal(own.status, 'high');
  // KiCad keeps 0.25 mm from any hole, unless the project says otherwise.
  const holes = [0, 1, 2, 3, 4].flatMap(i => [0, 1, 2, 3, 4].map(j => `(pad "${i}${j}" thru_hole circle (at ${1.4 + 1.8 * i} ${1.4 + 1.8 * j}) (size 1.3 1.3) (drill 0.9) (layers "*.Cu") (clearance 0.15) ${bare} ${net(2)})`)).join('');
  const files = { filename: 'test.kicad_pcb', proBytes: null, boardBytes: Buffer.from(kicad(zone(2, 'F.Cu', inset, { clearance: 0.25 }) + zone(3, 'B.Cu', inset, { clearance: 0.25 }) + part('0 0', holes + at(3, 2.3, 2.3, 0.5, 0.5)), { edges })) };
  const { inspect } = await inspectNative(files), pro = gap => Buffer.from(JSON.stringify({ board: { design_settings: { rules: { min_hole_clearance: gap } } } }));
  near(measureCopper({ ...files, inspect }).difference_pp, 25.7, 0.05);
  near(measureCopper({ ...files, inspect, proBytes: pro(0.15) }).difference_pp, 12.6, 0.05);
  // A blind via leaves the layers below it alone.
  const blind = [0, 1, 2, 3, 4, 5].flatMap(i => [0, 1, 2, 3, 4, 5].map(j => `(via blind (at ${+(1 + 1.3 * i).toFixed(1)} ${+(1 + 1.3 * j).toFixed(1)}) (size 0.8) (drill 0.5) (layers "F.Cu" "In1.Cu") (net 2))`)).join('');
  for (const [right, expected, status] of [[9.5, 7.1, 'balanced'], [7.9, 21.5, 'high']]) {
    const m = await measure(kicad([zone(2, 'F.Cu', rect(0.5, 0.5, right, 9.5), { clearance: 0.25 }), zone(2, 'In1.Cu', inset, { clearance: 0.25 }), zone(3, 'B.Cu', inset, { clearance: 0.25 })].join('')
      + blind + part('0 0', at(2, 1.65, 1.65, 0.4, 0.4, '', 'F.Cu') + at(3, 1.65, 1.65, 0.5, 0.5)), { edges, layers: FOUR }));
    assert.equal(m.status, status);
    near(m.difference_pp, expected, 0.1);
  }
  const modes = z => z.replace('(fill yes', '(fill yes (island_removal_mode 2) (island_area_min 10)'), close = more => ({ clearance: 0.25, more });
  const cutUp = await measure(kicad(modes(zone(3, 'F.Cu', inset, close(''))) + modes(zone(3, 'B.Cu', inset, close(''))) + modes(zone(3, 'B.Cu', rect(8, 0.5, 8.5, 9.5), close(first)))
    + part('0 0', `(pad "1" thru_hole circle (at 2 4) (size 1 1) (drill 0.5) (layers "*.Cu") ${net(3)})` + at(1, 6.5, 0.75, 0.5, 0.5) + at(1, 6.5, 9.25, 0.5, 0.5)) + track(1, '6.5 0.75', '6.5 9.25', 0.5, 'B.Cu'), { edges }));
  assert.ok(['high', 'unknown'].includes(cutUp.status), `${cutUp.status} ${cutUp.difference_pp}`);
  // An ordinary stitched board gets an answer.
  assert.equal((await measure(kicad(base + front + vias('')))).status, 'high');
});

test('a fill with very many corners does not exhaust the stack', async () => {
  const teeth = [...Array.from({ length: 130000 }, (_, i) => [2 + (i % 2), +(2 + i * 0.001).toFixed(3)]), [10, 132], [10, 2]];
  const m = await measure(kicad(zone(3, 'B.Cu', rect(1, 1, 39, 133)) + zone(3, 'F.Cu', rect(1, 1, 39, 133), { fill: [teeth] }),
    { edges: '(gr_rect (start 0 0) (end 40 134) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))' }));
  assert.ok(m.layers[1].coverage_pct > 90);
});

test('demo boards: ground on one side is a high imbalance, also after routing and from a DSN', async () => {
  for (const [id, layer, zoned] of [['ecc83', 'B.Cu', 0.5], ['sonde_xilinx', 'B.Cu', 0.6], ['pic_programmer', 'B.Cu', 0.6], ['ecc83-dsn', 'bottom_cu', 0.6], ['sonde_xilinx-dsn', 'bottom_copper', 0.6]]) {
    const m = measureCopper(await demo(id)), back = m.layers.at(-1);
    assert.deepEqual([m.status, back.layer, back.pour], ['high', layer, 'estimated'], id);
    assert.ok(back.by_kind_mm2.zones > zoned * m.board_area_mm2 && m.layers[0].by_kind_mm2.zones === 0, id);
    assert.ok(back.coverage_map.flat().every(v => v === null || (v >= 0 && v <= 1)));
  }
  const files = loadDemoFiles('ecc83'), routed = await routeNative({ ...files, maxPasses: 10 });
  const m = measureCopper({ inspect: routed.inspect, boardBytes: routed.routedBytes });
  near(m.totals.trace_length_mm, routed.inspect.stats.total_length_mm, 1e-3);
  assert.deepEqual([m.status, m.layers[1].pour, m.totals.vias], ['high', 'estimated', routed.inspect.stats.total_vias]);
});

test('copper_balance over MCP follows the proposal and a stale PCB, and changes nothing', async () => {
  assert.ok(READS.has('copper_balance') && TOOLS.some(t => t.name === 'copper_balance'));
  const session = createHeadlessSession();
  const call = async (name, args = {}) => {
    const reply = await session.runTool(name, args);
    if (reply.isError) throw new Error(reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  await call('load_project');
  await assert.rejects(call('copper_balance'), /No PCB/);
  await call('compile_to_pcb');
  const before = await call('copper_balance');
  assert.deepEqual([before.target, before.status, before.totals.trace_length_mm, before.pcb_stale], ['current', 'balanced', 0, false]);
  await call('route_board', { max_passes: 20 });
  const routed = await call('copper_balance');
  assert.equal(routed.target, 'proposal');
  assert.ok(routed.totals.trace_length_mm > 50);
  assert.deepEqual((await call('copper_balance', { target: 'current' })).totals, before.totals);
  await call('discard_proposal');
  await assert.rejects(call('copper_balance', { target: 'proposal' }), /no pending/);
  await assert.rejects(call('copper_balance', { layer: 'F.Cu' }), /no argument "layer"/);
  const { revision } = await call('project_status');
  await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  const stale = await call('copper_balance');
  assert.equal(stale.pcb_stale, true);
  assert.deepEqual(stale.layers, before.layers);
  assert.equal((await call('project_status')).revision, revision + 1);
});
