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
  const block = (percent, layer) => zone(3, layer, rect(1, 1, 39, 29), { fill: [rect(2, 2, 2 + (1200 * percent) / 100 / 25, 27)] });
  for (const [front, back, status, difference] of [
    [60, 60, 'balanced', 0], [10, 25, 'balanced', 15], [10, 25.2, 'moderate', 15.2], [45, 25, 'moderate', 20], [45.2, 25, 'high', 20.2], [0, 70, 'high', 70],
  ]) {
    const m = await measure(kicad((front ? block(front, 'F.Cu') : '') + block(back, 'B.Cu')));
    assert.deepEqual([m.status, m.difference_pp], [status, difference]);
    near(m.layers[1].coverage_pct, back, 0.001);
    if (status === 'high') assert.match(m.summary, front > back ? /F\.Cu has .* thieving on B\.Cu/ : /B\.Cu has .* thieving on F\.Cu/);
  }
  const four = await measure(kicad(zone(3, 'In1.Cu', rect(0, 0, 40, 30), { fill: [rect(0, 0, 40, 30)] }), { layers: FOUR }));
  assert.deepEqual(four.layers.map(l => l.coverage_pct), [0, 100, 0, 0]);
  assert.equal(four.status, 'balanced', 'inner layers are listed but not compared');
});

test('the map follows the proportions of the board, with the top row first', async () => {
  const m = await measure(kicad(zone(3, 'F.Cu', rect(0, 0, 40, 30), { fill: [rect(0, 0, 20, 15)] })));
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

test('the saved fill counts until copper has been added in it', async () => {
  const fill = [rect(1, 1, 39, 14), rect(1, 16, 39, 29)];
  const text = (more = '') => kicad(zone(3, 'B.Cu', rect(0, 0, 40, 30), { fill }) + part('5 5', smd(1, '0 0', 3, '2 2', 'B.Cu')) + track(1, '1 15', '39 15', 0.5, 'B.Cu') + more);
  const saved = await measure(text());
  assert.equal(saved.layers[1].pour, 'saved');
  near(saved.layers[1].by_kind_mm2.zones + saved.layers[1].by_kind_mm2.pads, 2 * 38 * 13, 1e-3);
  const routed = await measure(text(track(2, '10 5', '30 5', 0.5, 'B.Cu')));
  assert.equal(routed.layers[1].pour, 'estimated');
  assert.match(routed.warnings.join(), /added since a copper pour was last filled/);
  assert.doesNotMatch(routed.warnings.join(), /use the fill saved/);
  // KiCad 5 drew each filled polygon with a pen as wide as its narrowest copper.
  const old = await measure(kicad(zone(3, 'B.Cu', rect(0, 0, 40, 30), { fill: [rect(10, 10, 20, 20)], thin: 0.4 }), { version: 20171130 }));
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
  assert.match(drawn.warnings.join(), /Text and drawings on copper are not counted/);
  const empty = await measure(kicad(''));
  assert.deepEqual([empty.status, empty.layers.map(l => l.copper_mm2)], ['balanced', [0, 0]]);
});

test('demo boards: ground on one side is a high imbalance, also after routing and from a DSN', async () => {
  for (const [id, layer, zoned] of [['ecc83', 'B.Cu', 0.5], ['sonde_xilinx', 'B.Cu', 0.6], ['pic_programmer', 'B.Cu', 0.6], ['ecc83-dsn', 'bottom_cu', 0.6], ['sonde_xilinx-dsn', 'bottom_copper', 0.6]]) {
    const m = measureCopper(await demo(id)), back = m.layers.at(-1);
    assert.deepEqual([m.status, back.layer, back.pour], ['high', layer, id.endsWith('dsn') ? 'estimated' : 'saved'], id);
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
