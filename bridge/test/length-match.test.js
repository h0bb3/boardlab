// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { READS, TOOLS } from '../../src/api/schema.js';
import { calculateImpedance } from '../../src/doc/impedance.js';
import { customGroup, detectGroups, lengthMatchCsv, lengthMatchForBoard, matchGroup, measureLengths } from '../../src/doc/length-match.js';
import { summarizeNets } from '../../src/doc/nets.js';
import { createStore } from '../../src/doc/state.js';
import { buildNetMesh } from '../../src/view/board3d.js';
import { fabFlipHint } from '../../src/view/fab.js';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles, routeNative } from '../native-router.js';

const near = (x, y, tolerance = 1e-8) => assert.ok(Math.abs(x - y) < tolerance, `${x} ≠ ${y}`);
const found = list => detectGroups(list).map(g => [g.type, g.name, ...g.nets]);

test('Differential pairs are found by every common spelling, only with both sides present', () => {
  for (const [p, n] of [
    ['USB_DP', 'USB_DM'], ['USB_DP', 'USB_DN'], ['USB_D+', 'USB_D-'], ['D+', 'D-'], ['/usb/TX+', '/usb/TX-'],
    ['RX_P', 'RX_N'], ['LVDS0_P', 'LVDS0_N'], ['CLKP', 'CLKN'], ['DP1', 'DM1'], ['TX_P0', 'TX_N0'], ['usb_dp', 'usb_dm'],
    ['USB_DPLUS', 'USB_DMINUS'], ['Net-(J1-D+-PadA6)', 'Net-(J1-D--PadA7)'], ['Net-(J1-D+)', 'Net-(J1-D-)'],
  ]) {
    const [group, ...rest] = detectGroups([n, 'GND', p]);
    assert.deepEqual([group?.type, group?.nets, rest.length], ['pair', [p, n], 0], p);
  }
  for (const nets of [
    ['USB_DP'], ['/a/D+', '/b/D-'], ['DP1', 'DM2'], ['V+', 'V-'], ['+3V3', '-3V3'], ['VBUS_P', 'GND'],
    ['unconnected-(U1-D+-Pad1)', 'unconnected-(U1-D--Pad2)'], ['TX_P', 'TX_M'], ['ADP', 'ADM'],
    ['Clk_P', 'CLK_P', 'CLK_N'], // Which of the two belongs with _N?
    ['USB_DP', 'USB_DM', 'USB_DN'], ['USB_DN', 'USB_DP', 'USB_DM'], ['USB_D+', 'USB_DN'],
  ]) assert.deepEqual(found(nets), [], nets.join());
});

test('Two spellings side by side stay two pairs', () => {
  assert.deepEqual(found(['USB_DP', 'USB_D-', 'USB_DM', 'USB_D+']),
    [['pair', 'USB_D+ / USB_D-', 'USB_D+', 'USB_D-'], ['pair', 'USB_DP / USB_DM', 'USB_DP', 'USB_DM']]);
});

test('Buses need consecutive names or an interface, and leave supplies, LEDs and pairs alone', () => {
  assert.deepEqual(found(['D10', 'D2', 'D0', 'A1', 'A0', 'GND', '3V3']), [['bus', 'D', 'D0', 'D2', 'D10']]);
  assert.deepEqual(found(['/cpu/D[1]', '/cpu/D[0]', '/cpu/D[2]', '/mem/D3']), [['bus', '/cpu/D', '/cpu/D[0]', '/cpu/D[1]', '/cpu/D[2]']]);
  assert.deepEqual(found(['SPI1_CLK', 'SPI1_MOSI', 'SPI2_CLK', 'I2C_SDA', 'I2C_SCL']),
    [['bus', 'I2C', 'I2C_SCL', 'I2C_SDA'], ['bus', 'SPI1', 'SPI1_CLK', 'SPI1_MOSI']]);
  assert.deepEqual(found(['SPI_MOSI', 'SPI_SCK', 'MOSI', 'MISO', 'SCK']).map(g => g[1]).sort(), ['SPI (MISO …)', 'SPI (SPI_MOSI …)']);
  assert.deepEqual(found(['LED1', 'LED2', 'LED3', 'CC1', 'CC2', 'Net-(R1-Pad1)', 'Net-(R2-Pad1)', 'Net-(R3-Pad1)']), []);
  assert.deepEqual(found(['LVDS_D0_P', 'LVDS_D0_N', 'LVDS_D1_P', 'LVDS_D1_N', 'LVDS_D2_P', 'LVDS_D2_N']).map(g => g[0]), ['pair', 'pair', 'pair']);
});

const layers = ['F.Cu', 'In1.Cu', 'B.Cu'].map(name => ({ name }));
const track = (net_id, length, layer = 0, width_mm = 0.2) => ({ net_id, layer, width_mm, pts: [[0, net_id], [length / 2, net_id], [length, net_id]] });
const board = (nets, traces, more = {}) => ({
  inspect: { format: 'dsn', layers, nets: nets.map((n, i) => ({ id: i + 1, open_connections: 0, ...(n.name ? n : { name: n }) })), traces, pads: [], vias: [], zones: [], ...more },
});

test('Differences are against the longest net, with exact tolerance, vias and one delay per width and layer', () => {
  const m = measureLengths(board(['D_P', 'D_N'], [track(1, 10), track(1, 10, 0, 0.5), track(2, 18)],
    { vias: [{ net_id: 2, x_mm: 0, y_mm: 0, radius_mm: 0.3 }] }));
  assert.deepEqual([m.board_thickness_mm, m.thickness_source], [1.6, 'assumed']);
  const [group] = m.groups;
  let r = matchGroup(m, group, { tolerance_mm: 2, include_vias: false });
  assert.deepEqual([r.status, r.delta_mm, r.longest, r.shortest, r.min_mm, r.max_mm], ['pass', 2, 'D_P', 'D_N', 18, 20]);
  assert.deepEqual(r.nets.map(n => [n.role, n.status, n.delta_mm]), [['longest', 'pass', 0], ['shortest', 'pass', -2]]);
  const rate = width_mm => calculateImpedance({ width_mm }).delay_ps_mm;
  near(r.nets[0].delay_ps, 10 * rate(0.2) + 10 * rate(0.5));
  near(r.nets[1].delta_ps, 18 * rate(0.2) - r.nets[0].delay_ps);
  assert.equal(matchGroup(m, group, { tolerance_mm: 1.999, include_vias: false }).status, 'warn');
  r = matchGroup(m, group, { tolerance_mm: 0.5 });
  assert.equal(r.status, 'pass');
  near(r.delta_mm, 0.4);
  near(r.nets[1].delay_ps, 18 * rate(0.2) + 1.6 * Math.sqrt(4.5) / 0.299792458);
  // Inside the dielectric a signal is slower.
  const inner = measureLengths(board(['A_P', 'A_N'], [track(1, 10), track(2, 10, 1)]));
  const slow = matchGroup(inner, inner.groups[0]);
  assert.equal(slow.delta_mm, 0);
  assert.deepEqual(slow.nets.map(n => n.role), ['longest', 'other']);
  near(slow.skew_ps, 10 * (Math.sqrt(4.5) / 0.299792458 - rate(0.2)));
  for (const tolerance_mm of [0, -1, NaN, '2']) assert.throws(() => matchGroup(m, group, { tolerance_mm }), /Tolerance/);
});

test('A net that is unrouted, open or poured is never compared, but a measured failure stays', () => {
  const nets = ['D0', 'D1', { name: 'D2', open_connections: 1 }, 'D3', 'D4'];
  const traces = [track(1, 10), track(2, 11), track(3, 50), track(4, 30)];
  const m = measureLengths(board(nets, traces, { zones: [{ net_id: 4, layer: 0, pts: [] }] }));
  let r = matchGroup(m, m.groups[0]);
  assert.deepEqual(r.nets.map(n => n.problem), ['', '', 'open', 'pour', 'unrouted']);
  assert.deepEqual([r.status, r.delta_mm, r.longest], ['unknown', 1, 'D1']);
  assert.deepEqual(r.nets.slice(2).map(n => [n.delta_mm, n.delta_ps, n.status]), Array(3).fill([null, null, 'unknown']));
  assert.equal(matchGroup(m, m.groups[0], { tolerance_mm: 0.5 }).status, 'warn');
  const plane = measureLengths(board([{ name: 'D_P', has_pour: true }, 'D_N'], [track(1, 10), track(2, 10)]));
  assert.deepEqual([matchGroup(plane, plane.groups[0]).status, plane.nets.get('D_P').problem], ['unknown', 'pour'], 'A DSN plane has no zone');
  r = matchGroup(m, customGroup(['D0', 'D4']));
  assert.deepEqual([r.status, r.delta_mm, r.skew_ps, r.longest], ['unknown', null, null, null]);
});

test('Curved tracks count along the arc, as in All nets', async () => {
  const boardBytes = fs.readFileSync(new URL('fixtures/arcs.kicad_pcb', import.meta.url));
  const { inspect } = await inspectNative({ filename: 'arcs.kicad_pcb', boardBytes });
  const m = measureLengths({ inspect, boardBytes });
  const curved = new Set(inspect.traces.filter(t => t.mid).map(t => t.net_id));
  assert.ok(curved.size);
  for (const row of summarizeNets(inspect)) assert.equal(m.nets.get(row.name).length_mm, row.length_mm);
  const arc = inspect.traces.find(t => t.mid);
  const chord = Math.hypot(arc.pts.at(-1)[0] - arc.pts[0][0], arc.pts.at(-1)[1] - arc.pts[0][1]);
  const name = inspect.nets.find(n => n.id === arc.net_id).name;
  const only = measureLengths({ inspect: { ...inspect, traces: [arc] }, boardBytes });
  assert.ok(only.nets.get(name).length_mm > chord);
});

test('CSV keeps exact names, full lengths and the reason a net is not compared', () => {
  const m = measureLengths(board(['/A{slash}B_P', '/A{slash}B_N', '=X'], [track(1, 10.12345), track(2, 10)]));
  const options = { tolerance_mm: 2, include_vias: true };
  const text = lengthMatchCsv([m.groups[0], customGroup(['=X', '/A{slash}B_P'])].map(g => matchGroup(m, g, options)), options);
  const rows = text.split('\r\n');
  assert.equal(rows[0], 'group,type,net,length_mm,track_mm,via_length_mm,delta_mm,est_delay_ps,est_delta_ps,vias,pads,open_connections,tolerance_mm,vias_included,status');
  assert.match(rows[1], /^A\/B_P \/ A\/B_N,pair,\/A\{slash\}B_P,10\.1235,10\.1235,0,0,[\d.]+,0,0,0,0,2,true,pass$/);
  assert.match(rows[2], /,-0\.1235,[\d.]+,-[\d.]+,0,0,0,2,true,pass$/);
  assert.match(rows[3], /^My nets,custom,'=X,0,0,0,,0,,0,0,0,2,true,unrouted$/);
  assert.equal(rows.length, 6);
});

test('3D ribbons cover each net on its own layer, and Fab offers the other side only when nothing shows', () => {
  const { inspect } = board(['D_P', 'D_N'], [track(1, 10), track(2, 8, 2), track(3, 9)], {
    pads: [{ net_id: 1, x_mm: 0, y_mm: 1, is_smd: true, layers: [0], shape: { kind: 'rect', lx: -1, ly: -1, rx: 1, uy: 1 } }],
    vias: [{ net_id: 2, x_mm: 8, y_mm: 2, radius_mm: 0.3, drill_mm: 0.3 }],
  });
  const mesh = buildNetMesh(inspect, new Map([[1, 'longest'], [2, 'shortest']]), [5, 0]);
  const z = role => mesh[role].filter((_, i) => i % 3 === 2);
  assert.ok(z('longest').every(v => Math.abs(v - 0.86) < 1e-9));
  assert.ok(Math.min(...z('shortest')) < -0.85);
  assert.equal(mesh.other.length, 0);
  for (const list of Object.values(mesh)) assert.ok(list.length % 9 === 0 && list.every(Number.isFinite));
  const xs = mesh.longest.filter((_, i) => i % 3 === 0);
  near(Math.min(...xs), -6.08, 0.01); // The pad's outline reaches half its width outside.
  near(Math.max(...xs), 5.1, 0.01);
  const hint = (names, flipped) => fabFlipHint(inspect, { highlight_net: '' }, flipped, null, { names });
  assert.equal(hint(['D_P'], true), 'Flip to nets');
  assert.equal(hint(['D_P'], false), '');
  assert.equal(hint(['D_P', 'D_N'], true), '');
});

test('Routed demos: USB pair on Zigbee, D and JTAG buses on Sonde Xilinx', async () => {
  const files = loadDemoFiles('sonde_xilinx');
  const routed = await routeNative({ ...files, deterministic: true });
  const r = lengthMatchForBoard({}, { inspect: routed.inspect, boardBytes: routed.routedBytes, revision: 1 });
  assert.deepEqual([r.thickness_source, r.board_thickness_mm], ['board file', 1.6]);
  assert.deepEqual(r.groups.map(g => [g.name, g.nets.map(n => n.net)]), [
    ['D', ['/TDI-DIN-D0', '/CLK-D1', '/TMS-PROG-D2', '/CTRL-D3', '/TD0-PROG-D4']],
    ['JTAG', ['/TCK-CCLK', '/TD0-DONE', '/TDI-DIN', '/TMS-PROG']],
  ]);
});

test('Browser and headless MCP agree on the active PCB without changing proposals or history', async () => {
  const tool = 'length_match';
  assert.ok(READS.has(tool));
  assert.deepEqual(TOOLS.find(t => t.name === tool).input.required, []);
  const session = createHeadlessSession();
  const store = createStore();
  const commands = createCommands({ store, routerClient: { inspect: inspectNative }, board2d: { setData() {} } });
  const call = async (name, args = {}, error) => {
    const before = name === tool ? structuredClone(store.state) : null;
    const browser = await commands.run(name, args);
    const headless = await session.runTool(name, args);
    if (before) assert.deepEqual(store.state, before);
    assert.equal(browser.ok, !error, browser.error);
    assert.equal(!headless.isError, !error, headless.content[0].text);
    if (error) {
      assert.match(browser.error, error);
      assert.match(headless.content[0].text, error);
    } else if (name === tool) assert.deepEqual(browser.result, JSON.parse(headless.content[0].text));
    return browser.result;
  };
  await call(tool, {}, /compile a PCB/);
  const pad = (x, y, net, name) => `(footprint "R" (layer "F.Cu") (at ${x} ${y}) (property "Reference" "R${x}${y}" (at 0 0) (layer "F.SilkS"))
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net ${net} "${name}")))`;
  const content = `(kicad_pcb (version 20241229) (generator "test") (general (thickness 0.8))
    (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
    (net 0 "") (net 1 "/USB_D+") (net 2 "/USB_D-") (net 3 "/CLK")
    (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))
    ${pad(5, 5, 1, '/USB_D+')} ${pad(25, 5, 1, '/USB_D+')} ${pad(5, 10, 2, '/USB_D-')} ${pad(24, 10, 2, '/USB_D-')} ${pad(5, 15, 3, '/CLK')})`;
  await call('load_board', { filename: 'usb.kicad_pcb', content });
  let r = await call(tool);
  assert.deepEqual([r.groups.length, r.groups[0].status, r.groups[0].delta_mm, r.tolerance_mm, r.board_thickness_mm], [1, 'unknown', null, 2, 0.8]);
  await call('add_track', { net: '/USB_D+', layer: 'F.Cu', points: [[5, -5], [25, -5]], width_mm: 0.25 });
  await call('add_track', { net: '/USB_D-', layer: 'F.Cu', points: [[5, -10], [24, -10]], width_mm: 0.25 });
  r = await call(tool, { tolerance_mm: 0.5 });
  const [pair] = r.groups;
  assert.deepEqual([r.target, pair.type, pair.status, pair.delta_mm, pair.longest], ['proposal', 'pair', 'warn', 1, '/USB_D+']);
  assert.ok(pair.skew_ps > 5 && pair.skew_ps < 7);
  r = await call(tool, { nets: ['/USB_D-', '/CLK'], include_vias: false });
  assert.deepEqual([r.groups.length, r.groups[0].type, r.groups[0].status, r.groups[0].nets[1].problem], [1, 'custom', 'unknown', 'unrouted']);
  await call(tool, { nets: ['/CLK', '/CLK'] }, /two different/);
  await call(tool, { nets: ['/CLK', '/clk'] }, /No net named "\/clk"/);
  await call(tool, { tolerance_mm: 0 }, /Tolerance/);
  await call(tool, { nets: ['/CLK', '/USB_D+'], tolerance_mm: -1 }, /Tolerance/);
  await call(tool, { include_vias: 'no' }, /include_vias/);
  await call(tool, { tolerence: 1 }, /tolerence/);
});
