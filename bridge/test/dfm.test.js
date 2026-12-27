// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles, routeNative } from '../native-router.js';
import { checkDfm, DFM_PROFILES, fmtDfm, measureDfm } from '../../src/doc/dfm.js';

const near = (actual, expected, within = 1e-3) =>
  assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);
const rule = (report, id) => report.rules.find(r => r.id === id);

const line = ([x0, y0], [x1, y1]) => `(gr_line (start ${x0} ${y0}) (end ${x1} ${y1}) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts"))`;
const box = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0]], [[x1, y0], [x1, y1]], [[x1, y1], [x0, y1]], [[x0, y1], [x0, y0]]].map(l => line(...l)).join('\n');
const track = (net, from, to, width, layer = 'F.Cu') =>
  `(segment (start ${from.join(' ')}) (end ${to.join(' ')}) (width ${width}) (layer "${layer}") (net ${net}))`;
const via = (net, at, size, drill) => `(via (at ${at.join(' ')}) (size ${size}) (drill ${drill}) (layers "F.Cu" "B.Cu") (net ${net}))`;
const part = (ref, at, pads) => `(footprint "Test:${ref}" (layer "F.Cu") (at ${at.join(' ')}) (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS")) ${pads})`;
const NAMES = ['', 'A', 'B', '/C{slash}D', 'GND'];
const net = i => `(net ${i} "${NAMES[i]}")`;
const kicad = (body, edges = box(100, 100, 140, 130), layers = '(0 "F.Cu" signal) (31 "B.Cu" signal)') =>
  `(kicad_pcb (version 20240108) (generator "test") (general (thickness 1.6)) (layers ${layers} (44 "Edge.Cuts" user))
  ${NAMES.map((_, i) => net(i)).join(' ')}
  ${edges}
  ${body})`;
const smd = (pin, at, i, size = '1 1', shape = 'rect') => `(pad "${pin}" smd ${shape} (at ${at}) (size ${size}) (layers "F.Cu") ${net(i)})`;
const thru = (pin, at, i, size, drill, shape = 'circle', more = '') => `(pad "${pin}" thru_hole ${shape} (at ${at}) (size ${size}) (drill ${drill}) (layers "*.Cu") ${net(i)} ${more})`;

async function measure(text, filename = 'test.kicad_pcb') {
  const boardBytes = Buffer.from(text);
  const { inspect } = await inspectNative({ filename, boardBytes, proBytes: null });
  return measureDfm({ filename, boardBytes, inspect });
}

// Passes every maker unless a test adds something.
const CALM = part('U1', [110, 110], smd(1, '0 0', 1) + smd(2, '5 0', 2));

test('profiles cite the page and date behind every figure', () => {
  assert.deepEqual(DFM_PROFILES.map(p => p.id), ['jlcpcb_2l', 'pcbway_2l', 'oshpark_2l']);
  for (const p of DFM_PROFILES) {
    assert.match(p.source, /^https:\/\/(jlcpcb\.com|www\.pcbway\.com|docs\.oshpark\.com)\//);
    assert.match(p.checked, /^\d{4}-\d\d-\d\d$/);
    for (const spec of [p.width, p.edge, ...Object.values(p.clearance), ...Object.values(p.drill), ...Object.values(p.ring)]) {
      assert.ok(spec.limit > 0 || spec.warn);
      if (spec.warn) assert.ok(spec.warn > spec.limit && spec.why, 'a recommendation says where it comes from');
    }
  }
  // OSH Park publishes mils.
  const osh = DFM_PROFILES[2];
  near(osh.width.limit, 0.1524, 1e-9);
  near(osh.drill.via.limit, 0.254, 1e-9);
  near(osh.edge.limit, 0.381, 1e-9);
});

test('a tight board fails with the exact value, place and nets of each rule', async () => {
  const m = await measure(kicad([
    CALM,
    track(1, [110, 110], [110, 120], 0.09), // Width 0.09
    track(2, [115, 120], [120, 120], 0.2), track(3, [115, 120.28], [120, 120.28], 0.2), // Gap 0.08
    via(4, [130, 110], 0.5, 0.12), // Drill 0.12, ring 0.19
    via(4, [130, 115], 0.38, 0.3), // Ring 0.04
    track(4, [100.2, 105], [100.2, 108], 0.2), // Edge 0.1
  ].join('\n')));
  const jlc = checkDfm(m, 'jlcpcb_2l');
  assert.equal(jlc.status, 'fail');
  const [width, gap, drill, ring, edge] = ['trace_width', 'clearance', 'drill', 'annular_ring', 'edge_clearance'].map(id => rule(jlc, id));
  for (const [r, value, at] of [[width, 0.09, [110, -115]], [drill, 0.12, [130, -110]], [ring, 0.04, [130, -115]]]) {
    assert.equal(r.status, 'fail', r.id);
    near(r.measured_mm, value);
    near(r.location_mm[0], at[0]);
    near(r.location_mm[1], at[1]);
  }
  assert.equal(gap.status, 'fail');
  near(gap.measured_mm, 0.08);
  near(gap.location_mm[1], -120.14);
  assert.deepEqual(gap.nets.toSorted(), ['/C{slash}D', 'B']);
  assert.match(gap.detail, /C\/D/);
  near(edge.measured_mm, 0.1);
  near(edge.location_mm[0], 100.05);
  assert.equal(edge.spot.side, 'front');
  assert.equal(drill.spot.side, null, 'a hole shows from both sides');
  // One via passes 0.12 mm at no maker. The same board has more places at a stricter one.
  assert.equal(rule(checkDfm(m, 'oshpark_2l'), 'drill').places, 1);
  assert.equal(rule(checkDfm(m, 'pcbway_2l'), 'annular_ring').places, 1);
});

test('profiles, recommendations and surcharges give different verdicts on one board', async () => {
  const m = await measure(kicad([
    CALM, track(1, [110, 110], [110, 120], 0.13), via(4, [130, 110], 0.4, 0.2), via(4, [130, 115], 0.6, 0.3),
  ].join('\n')));
  const [jlc, pcbway, osh] = DFM_PROFILES.map(p => checkDfm(m, p.id));
  assert.deepEqual([jlc, pcbway, osh].map(r => rule(r, 'trace_width').status), ['pass', 'pass', 'fail']);
  assert.deepEqual([jlc, pcbway, osh].map(r => rule(r, 'drill').status), ['warn', 'pass', 'fail']);
  assert.match(rule(jlc, 'drill').note, /0\.45 mm/);
  assert.equal(rule(pcbway, 'annular_ring').status, 'fail');
  assert.equal(rule(jlc, 'annular_ring').status, 'pass');
  // Exactly on the limit passes the limit, and warns when nothing better is published.
  const exact = await measure(kicad(CALM + track(1, [110, 110], [110, 120], 0.1524)));
  assert.equal(rule(checkDfm(exact, 'oshpark_2l'), 'trace_width').status, 'warn');
  const just = await measure(kicad(CALM + track(1, [110, 110], [110, 120], 0.1521)));
  const missed = rule(checkDfm(just, 'oshpark_2l'), 'trace_width');
  assert.equal(missed.status, 'fail');
  assert.deepEqual([missed.measured, missed.limit], ['0.152 mm', '≥ 0.1524 mm']);
  assert.equal(fmtDfm(0.0998, 0.1), '0.0998 mm', 'a near miss must not read like the limit');
  assert.equal(fmtDfm(0.2), '0.2 mm');
});

test('rounded, rotated and custom pads are measured as drawn', async () => {
  // Two round-cornered pads corner to corner: 0.25 mm radius, corners 0.1 mm apart in X and Y.
  const corners = await measure(kicad(part('U1', [110, 110],
    `(pad "1" smd roundrect (at 0 0) (size 1 1) (layers "F.Cu") (roundrect_rratio 0.25) ${net(1)})` +
    `(pad "2" smd roundrect (at 1.1 1.1) (size 1 1) (layers "F.Cu") (roundrect_rratio 0.25) ${net(2)})`)));
  near(corners.clearance.any[0].v, 0.6 * Math.SQRT2 - 0.5);
  // A 2 × 1 pad turned 90 degrees leaves 0.5 mm less room above it.
  const turned = await measure(kicad(part('U1', [110, 110, 90], smd(1, '0 0 90', 1, '2 1') + smd(2, '3 0 90', 2, '2 1'))));
  near(turned.clearance.any[0].v, 1);
  // The finger drawn in a custom pad.
  const custom = await measure(kicad(part('U1', [110, 110],
    `(pad "1" smd custom (at 0 0) (size 1 1) (layers "F.Cu") ${net(1)} (options (clearance outline) (anchor rect))
      (primitives (gr_poly (pts (xy 0 -0.1) (xy 2 -0.1) (xy 2 0.1) (xy 0 0.1)) (width 0) (fill yes))))` + smd(2, '3 0', 2))));
  near(custom.clearance.any[0].v, 0.5);
});

test('slots, offset holes, thermal vias and unplated holes follow their own limits', async () => {
  const m = await measure(kicad(part('J1', [110, 110], [
    thru(1, '0 0 90', 1, '1.6 1', 'oval 1.1 0.45', 'oval'),
    thru(2, '5 0', 2, '1.6 1.6', '0.8 (offset 0.3 0)'),
    thru(3, '10 0', 4, '0.5 0.5', '0.3', 'circle', '(property pad_prop_heatsink)'),
    '(pad "" np_thru_hole circle (at 15 0) (size 0.4 0.4) (drill 0.4) (layers "*.Cu"))',
  ].join(''))));
  assert.deepEqual(Object.keys(m.drills).sort(), ['npth', 'pth', 'slot', 'via']);
  near(m.drills.slot[0].v, 0.45);
  near(m.rings.via[0].v, 0.1);
  near(m.rings.pth.find(r => r.a.pin === '2').v, 0.1);
  near(m.rings.pth.find(r => r.a.pin === '1').v, 0.25);
  const jlc = checkDfm(m, 'jlcpcb_2l');
  // Both the slot (0.45 of 0.5) and the unplated hole (0.4 of 0.5) fail. The worse one speaks.
  assert.match(rule(jlc, 'drill').detail, /^Unplated hole J1/);
  assert.equal(rule(jlc, 'annular_ring').status, 'fail');
  assert.match(rule(jlc, 'annular_ring').detail, /J1\.2/);
  // A slot is marked along its length: 90 degrees in the file is up on the board.
  const slot = rule(checkDfm({ ...m, drills: { slot: m.drills.slot } }, 'jlcpcb_2l'), 'drill').spot.shapes[0];
  near(slot.slot_length_mm, 1.1);
  near(Math.abs(slot.angle_deg), 90);
});

test('copper counts to cutouts, across the edge and outside the board', async () => {
  const cut = box(120, 110, 125, 115);
  const m = await measure(kicad(CALM + track(1, [110, 110], [119.6, 112], 0.2), box(100, 100, 140, 130) + cut));
  near(m.edge[0].v, 0.3, 0.005);
  const across = checkDfm(await measure(kicad(CALM + track(1, [110, 110], [98, 110], 0.2))), 'jlcpcb_2l');
  assert.equal(rule(across, 'edge_clearance').measured_mm, 0);
  near(rule(across, 'edge_clearance').location_mm[0], 100, 0.11);
  const inside = checkDfm(await measure(kicad(CALM + via(4, [122.5, 112.5], 0.6, 0.3), box(100, 100, 140, 130) + cut)), 'jlcpcb_2l');
  assert.equal(rule(inside, 'edge_clearance').status, 'fail');
  assert.match(rule(inside, 'edge_clearance').detail, /outside the board/);
  // Without an outline nothing is claimed.
  const none = checkDfm(await measure(kicad(CALM, '')), 'jlcpcb_2l');
  assert.equal(rule(none, 'edge_clearance').status, 'unknown');
  assert.equal(rule(none, 'board_size').status, 'unknown');
});

test('curved tracks, which the router skips, are measured', async () => {
  const arc = '(arc (start 112 120) (mid 115 117) (end 118 120) (width 0.08) (layer "F.Cu") (net 1))';
  const m = await measure(kicad(CALM + arc + track(2, [115, 116.8], [115, 112], 0.2)));
  near(m.width[0].v, 0.08);
  near(m.clearance.any[0].v, 0.06, 0.005);
});

test('nothing unread or doubtful passes', async () => {
  const jlc = async text => checkDfm(await measure(text), 'jlcpcb_2l');
  // KiCad 10 saves net names on the pads and has no table for the router to read.
  const k10 = kicad(part('J1', [110, 110], smd(1, '0 0', 1) + smd(2, '5 0', 1)))
    .replace(NAMES.map((_, i) => net(i)).join(' '), '').replace(/\(net \d+ "([^"]*)"\)/g, '(net "$1")').replace('20240108', '20260206');
  assert.equal(rule(await jlc(k10), 'unrouted_nets').status, 'unknown');
  // A track that opens the solder mask has "layers".
  const masked = await jlc(kicad(CALM + track(1, [110, 110], [115, 110], 0.06).replace('(layer "F.Cu")', '(layers "F.Cu" "F.Mask")')));
  near(rule(masked, 'trace_width').measured_mm, 0.06);
  assert.equal(rule(masked, 'clearance').measured_mm, 0);
  // Pads joined by an arc only, which the router skips.
  const arc = '(arc (start 110 110) (mid 112.5 107.5) (end 115 110) (width 0.2) (layer "F.Cu") (net 1))';
  const joined = await jlc(kicad(part('J1', [110, 110], smd(1, '0 0', 1) + smd(2, '5 0', 1)) + arc));
  assert.equal(rule(joined, 'unrouted_nets').status, 'unknown');
  const four = '(0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal)';
  const blind = via(4, [130, 110], 0.6, 0.3).replace('(via ', '(via blind ').replace('"B.Cu"', '"In1.Cu"');
  assert.equal(rule(await jlc(kicad(CALM + blind, undefined, four)), 'unrouted_nets').status, 'unknown');
  // An Edge.Cuts line that ends in the middle of the board, 0.05 mm from a pad.
  const loose = await jlc(kicad(CALM, box(100, 100, 140, 130) + line([109.45, 108], [109.45, 112])));
  assert.equal(rule(loose, 'edge_clearance').status, 'fail');
  near(rule(loose, 'edge_clearance').measured_mm, 0.05);
  const far = await jlc(kicad(CALM, box(100, 100, 140, 130) + line([130, 108], [130, 112])));
  assert.equal(rule(far, 'edge_clearance').status, 'unknown');
  assert.equal(far.status, 'unknown');
});

test('pads and vias with another size on the back', async () => {
  const stack = (v, size) => v.replace(/\(net (\d+)\)\)$/, `(padstack (mode front_inner_back) (layer "Inner" (size ${size})) (layer "B.Cu" (size ${size}))) (net $1))`);
  const ring = await measure(kicad(CALM + stack(via(4, [130, 110], 0.8, 0.3), 0.36)));
  near(ring.rings.via[0].v, 0.03);
  assert.equal(ring.drills.via.length, 1, 'one hole counts once');
  const close = await measure(kicad(CALM + stack(via(4, [130, 110], 0.6, 0.3), 1.2) + track(2, [130.75, 110], [135, 110], 0.2, 'B.Cu')));
  near(close.clearance.any[0].v, 0.05);
  const pad = await measure(kicad(part('J1', [110, 110], thru(1, '0 0', 1, '2 2', 1).replace(/\)$/, '(padstack (mode front_inner_back) (layer "Inner" (shape circle) (size 1.1 1.1)) (layer "B.Cu" (shape rect) (size 1.4 1.4))))'))));
  near(pad.rings.pth[0].v, 0.2);
  assert.equal(pad.drills.pth.length, 1);
});

test('curves are followed to a micrometre, KiCad 5 arcs in pads included', async () => {
  const big = '(arc (start 10 110) (mid 110 10) (end 210 110) (width 0.2) (layer "F.Cu") (net 1))';
  const m = await measure(kicad(CALM + big + track(2, [110, 9.71], [110, 7], 0.2), box(0, 0, 220, 130)));
  near(m.clearance.any[0].v, 0.09, 0.001);
  const cut = '(gr_circle (center 160 160) (end 210 160) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))';
  // Halfway between the corners of a coarse circle.
  const at = r => [160 + r * Math.cos(Math.PI / 96), 160 + r * Math.sin(Math.PI / 96)];
  const round = await measure(kicad(track(1, at(50.295), at(52), 0.2), box(100, 100, 220, 220) + cut));
  near(round.edge[0].v, 0.195, 0.001);
  const finger = `(pad "1" smd custom (at 0 0) (size 1 1) (layers "F.Cu") ${net(1)} (options (clearance outline) (anchor rect))
    (primitives (gr_arc (start 2 0) (end 0 0) (angle 180) (width 0.5))))`;
  assert.equal((await measure(kicad(part('U1', [110, 110], finger + smd(2, '4 0', 2))))).clearance.any[0].v, 0);
});

test('a slot is followed along its whole length', async () => {
  const circles = [-4, -2, 0, 2, 4].map(x => `(gr_circle (center ${x} 0) (end ${x + 0.7} 0) (width 0) (fill yes))`).join('');
  const m = await measure(kicad(part('J1', [120, 110],
    `(pad "1" thru_hole custom (at 0 0) (size 0.5 0.5) (drill oval 8.6 0.6) (layers "*.Cu") ${net(1)} (options (clearance outline) (anchor circle))
      (primitives (gr_line (start -4 0) (end 4 0) (width 0.7)) ${circles}))`)));
  near(m.rings.pth[0].v, 0.05, 0.002);
});

test('SMD pads, short slots, small component holes and large holes have published rules of their own', async () => {
  const jlc = async pads => checkDfm(await measure(kicad(part('J1', [110, 110], pads))), 'jlcpcb_2l');
  const pair = rule(await jlc(smd(1, '0 0', 1) + smd(2, '1.12 0', 2)), 'clearance');
  assert.equal(pair.status, 'fail');
  assert.equal(pair.limit_mm, 0.15);
  assert.equal(rule(await jlc(thru(1, '0 0', 1, '1 1', 0.3)), 'drill').status, 'warn');
  assert.match(rule(await jlc(thru(1, '0 0', 1, '2 2', 'oval 1 0.8')), 'drill').note, /twice as long/);
  const npth = rule(await jlc('(pad "" np_thru_hole circle (at 0 0) (size 1.4 1.4) (drill 1) (layers "*.Cu"))'), 'annular_ring');
  assert.equal(npth.status, 'warn');
  assert.equal(npth.limit, '≥ 0.45 mm recommended');
  const large = await measure(kicad(part('J1', [110, 110], '(pad "" np_thru_hole circle (at 0 0) (size 7 7) (drill 7) (layers "*.Cu"))')));
  assert.equal(rule(checkDfm(large, 'pcbway_2l'), 'drill').status, 'warn');
  assert.equal(rule(checkDfm(large, 'oshpark_2l'), 'drill').status, 'pass');
});

test('two large grids far apart stay quick', async () => {
  const grid = (i, x) => part(`J${i}`, [x, 110], Array.from({ length: 900 }, (_, k) => smd(k + 1, `${(k % 30) * 1.27} ${Math.floor(k / 30) * 1.27}`, i)).join(''));
  const m = await measure(kicad(grid(1, 110) + grid(2, 210), box(100, 100, 260, 160)));
  assert.equal(m.clearance.any.length, 1);
  near(m.clearance.any[0].v, 100 - 29 * 1.27 - 1);
});

test('touching nets, same-net copper and net ties', async () => {
  const short = checkDfm(await measure(kicad(CALM + track(3, [110, 108], [110, 112], 0.2))), 'jlcpcb_2l');
  assert.equal(rule(short, 'clearance').measured_mm, 0);
  assert.match(rule(short, 'clearance').detail, /copper touches/);
  const own = await measure(kicad(CALM + track(1, [110, 110.65], [112, 110.65], 0.2)));
  near(own.clearance.any[0].v, 2.4, 0.01); // The track belongs to pad 1, so pad 2 is the nearest.
  const tie = more => part('NT1', [130, 110], '(net_tie_pad_groups "1, 2" "3, 4")' + smd(1, '0 0', 1) + smd(2, '0.9 0', 2) + more);
  assert.ok((await measure(kicad(CALM + tie('')))).clearance.any[0].v > 1);
  // Only within a group: pads 2 and 3 are not tied.
  near((await measure(kicad(CALM + tie(smd(3, '1.95 0', 3) + smd(4, '2.9 0', 4))))).clearance.any[0].v, 0.05);
});

test('size and layers', async () => {
  const size = async (w, h, id = 'jlcpcb_2l') => rule(checkDfm(await measure(kicad(CALM, box(100, 100, 100 + w, 100 + h))), id), 'board_size');
  assert.equal((await size(100, 100)).status, 'pass');
  assert.equal((await size(100.5, 40)).status, 'warn');
  assert.equal((await size(40, 660)).status, 'warn', 'turned to fit');
  assert.equal((await size(680, 610)).status, 'fail');
  assert.equal((await size(40, 19, 'pcbway_2l')).status, 'warn');
  assert.equal((await size(160, 100, 'oshpark_2l')).status, 'pass', 'OSH Park charges by area');
  const four = '(0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal)';
  const report = checkDfm(await measure(kicad(CALM, undefined, four)), 'jlcpcb_2l');
  assert.equal(rule(report, 'layers').status, 'fail');
  assert.equal(rule(report, 'layers').measured, '4');
});

test('demo boards agree with their inspections', async () => {
  for (const demo of ['ecc83', 'pic_programmer', 'sonde_xilinx']) {
    const files = loadDemoFiles(demo);
    const { inspect, routedBytes } = await routeNative({ ...files, deterministic: true });
    const m = measureDfm({ ...files, boardBytes: routedBytes, inspect });
    // The router keeps its own clearance rule, so nothing it drew can be closer.
    assert.ok(m.clearance.any[0].v >= Math.min(...inspect.nets.map(n => n.clearance_mm)) - 1e-3, demo);
    assert.equal(m.width[0].v, Math.min(...inspect.traces.map(t => t.width_mm)), demo);
    near(m.outline[2] - m.outline[0], inspect.bounds_mm.width, 0.02);
  }
});

test('a Specctra DSN reports holes as not measured instead of passing', async () => {
  const files = loadDemoFiles('sonde_xilinx-dsn');
  const { inspect } = await inspectNative(files);
  assert.equal(inspect.format, 'dsn');
  const report = checkDfm(measureDfm({ ...files, inspect }), 'jlcpcb_2l');
  assert.equal(rule(report, 'drill').status, 'unknown');
  assert.equal(rule(report, 'annular_ring').status, 'unknown');
  assert.equal(rule(report, 'clearance').status, 'pass');
});

test('check_dfm over MCP follows the proposal, the profile and a stale PCB, and changes nothing', async () => {
  const session = createHeadlessSession();
  const call = async (name, args) => {
    const res = await session.runTool(name, args);
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  await assert.rejects(call('check_dfm', {}), /No PCB/);
  await call('load_project');
  await call('compile_to_pcb');
  const before = await call('get_board_state');
  const open = await call('check_dfm', {});
  assert.equal(open.status, 'fail');
  assert.equal(open.profile.id, 'jlcpcb_2l');
  assert.equal(open.profile.source, DFM_PROFILES[0].source);
  assert.match(open.disclaimer, /never places orders/);
  assert.equal(rule(open, 'unrouted_nets').open_connections, 30);
  assert.ok(!('spot' in open.rules[0]));
  assert.deepEqual(await call('get_board_state'), before);
  await call('route_board', {});
  const routed = await call('check_dfm', { profile: 'oshpark_2l' });
  assert.equal(routed.target, 'proposal');
  assert.equal(routed.status, 'pass');
  near(rule(routed, 'clearance').measured_mm, 0.2);
  assert.equal((await call('check_dfm', { target: 'current' })).status, 'fail');
  await call('apply_proposal', { base_revision: before.revision });
  await assert.rejects(call('check_dfm', { target: 'proposal' }), /no pending/);
  await assert.rejects(call('check_dfm', { profile: 'acme' }), /Unknown DFM profile/);
  await assert.rejects(call('check_dfm', { maker: 'acme' }), /no argument "maker"/);
  await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  assert.equal((await call('check_dfm', {})).pcb_stale, true);
});
