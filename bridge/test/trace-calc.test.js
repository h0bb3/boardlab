// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { READS, TOOLS } from '../../src/api/schema.js';
import { calculateTraceCurrent, netDimensions, traceDimensions } from '../../src/doc/trace-calc.js';
import { summarizeNets } from '../../src/doc/nets.js';
import { createStore } from '../../src/doc/state.js';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative } from '../native-router.js';

const manual = { current_a: 1, width_mm: 0.254, length_mm: 50.8 };
const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-8, `${x} ≠ ${y}`);

test('IPC-2221 chart fit at 10 mil, 10 °C rise and the inverse for 1 A', () => {
  for (const [copper_oz, layer, amps, width] of [
    [0.5, 'outer', 0.535721872, 0.600773042],
    [1, 'outer', 0.885495024, 0.300386521],
    [1, 'inner', 0.442747512, 0.781437463],
    [2, 'outer', 1.463635288, 0.150193260],
    [2, 'inner', 0.731817644, 0.390718731],
  ]) {
    const input = { ...manual, copper_oz, layer };
    const result = calculateTraceCurrent(input);
    near(result.max_current_a, amps);
    near(result.min_width_mm, width);
    assert.equal(result.status, amps >= 1 ? 'PASS' : 'WARN');
    const limit = result.max_current_a;
    assert.equal(calculateTraceCurrent({ ...input, current_a: limit }).status, 'PASS');
    assert.equal(calculateTraceCurrent({ ...input, current_a: limit + 1e-8 }).status, 'WARN');
  }
});

test('Hot DC resistance uses ambient plus allowed rise, with optional percentage drop', () => {
  // 58 mm of 1 mm wide copper at 20 °C has 1/0.035 mΩ of resistance.
  const input = { current_a: 2, width_mm: 1, length_mm: 58 };
  const cold = calculateTraceCurrent({ ...input, ambient_c: 10 });
  near(cold.resistance_mohm, 1 / 0.035);
  assert.equal(cold.voltage_drop_percent, undefined);
  const warm = calculateTraceCurrent({ ...input, voltage_v: 5 });
  assert.equal(warm.temperature_c, 35);
  assert.equal(warm.extrapolated, false);
  assert.equal(calculateTraceCurrent({ ...input, delta_t_c: 110 }).extrapolated, true);
  near(warm.max_current_a, cold.max_current_a);
  near(warm.resistance_mohm, 30.255714286);
  near(warm.voltage_drop_mv, 60.511428571);
  near(warm.voltage_drop_percent, 1.210228571);
  near(warm.power_loss_mw, 121.022857143);
  const custom = calculateTraceCurrent({ ...input, delta_t_c: 17.5, copper_oz: 2 });
  near(custom.resistance_mohm, (1 + 22.5 * 0.00393) / 0.07);
  near(custom.max_current_a, warm.max_current_a * 1.75 ** 0.44 * 2 ** 0.725);
});

test('Invalid values never produce a plausible rating or non-finite output', () => {
  for (const bad of [
    { width_mm: 0 }, { length_mm: undefined }, { current_a: '1' }, { delta_t_c: -5 },
    { ambient_c: NaN }, { ambient_c: -273 }, { layer: 'inside' }, { copper_oz: 0.75 },
    { voltage_v: null }, { voltage_v: 0 }, { current_a: 1e308 }, { width_mm: Infinity },
  ]) assert.throws(() => calculateTraceCurrent({ ...manual, ...bad }));
});

test('Tapped run and routed net use different lengths, with inner rating on mixed layers', () => {
  const layers = ['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'].map(name => ({ name }));
  const net = { id: 8, name: '3V3', length_mm: 50, track_width_mm: 1 };
  const traces = [
    { net_id: 8, layer: 3, width_mm: 0.25, pts: [[0, 0], [1, 1], [4, 1]] },
    { net_id: 8, layer: 3, width_mm: 0.2, pts: [[4, 1], [7, 5]] },
    { net_id: 8, layer: 1, width_mm: 0.5, pts: [[7, 5], [20, 5]] },
    { net_id: 8, layer: 0, width_mm: 0.1, pts: [[1, 0], [1, 0]] },
  ];
  const tracks = traces.slice(0, 2).flatMap(t => t.pts.slice(1).map((to, i) =>
    ({ from: t.pts[i], to, width_mm: t.width_mm })));
  const run = traceDimensions(layers, { tracks, layer: 'B.Cu' });
  assert.deepEqual(run, { width_mm: 0.2, length_mm: 8 + Math.SQRT2, layer: 'outer' });
  assert.equal(traceDimensions(layers, { tracks, layer: 'In2.Cu' }).layer, 'inner');
  const [power, empty] = summarizeNets({ layers, nets: [net, { id: 9, name: 'GND' }], traces });
  assert.deepEqual(netDimensions(layers, power),
    { width_mm: 0.2, length_mm: 21 + Math.SQRT2, layer: 'inner', mixed_layers: true });
  assert.equal(netDimensions(layers, empty), null);
});

test('Browser and headless MCP agree without a board, on a proposal and after undo', async () => {
  const name = 'calculate_trace_current';
  assert.ok(READS.has(name));
  assert.deepEqual(TOOLS.find(t => t.name === name).input.required, ['current_a']);
  const session = createHeadlessSession();
  const store = createStore();
  const commands = createCommands({ store, routerClient: { inspect: inspectNative }, board2d: { setData() {} } });
  const call = async (tool, args, error) => {
    const browser = await commands.run(tool, args);
    const headless = await session.runTool(tool, args);
    assert.equal(browser.ok, !error, browser.error);
    assert.equal(!headless.isError, !error, headless.content[0].text);
    if (error) {
      assert.match(browser.error, error);
      assert.match(headless.content[0].text, error);
    } else if (tool === name) assert.deepEqual(browser.result, JSON.parse(headless.content[0].text));
    return browser.result;
  };
  const net = { net: '/PWR', current_a: 1 };
  assert.equal((await call(name, manual)).status, 'WARN');
  await call(name, net, /compile a PCB/);
  await call(name, { ...manual, net: '/PWR' }, /either/);
  await call(name, { ...manual, coppr_oz: 1 }, /coppr_oz/);
  const content = `(kicad_pcb (version 20241229) (generator "test")
    (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
    (net 0 "") (net 1 "/PWR")
    (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))
    ${[5, 25].map(x => `(footprint "R" (layer "F.Cu") (at ${x} 10)
      (property "Reference" "R${x}" (at 0 0) (layer "F.SilkS"))
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "/PWR")))`).join('\n')})`;
  await call('load_board', { filename: 'power.kicad_pcb', content });
  await call(name, { ...net, net: '/pwr' }, /No net named "\/pwr"/);
  await call(name, net, /no routed traces/);
  await call('add_track', { net: net.net, layer: 'F.Cu', points: [[5, -10], [25, -10]], width_mm: 0.5 });
  const proposal = store.state.proposal;
  const before = structuredClone(store.state);
  const r = await call(name, net);
  assert.deepEqual([r.target, r.revision, r.width_mm, r.length_mm, r.status], ['proposal', 1, 0.5, 20, 'PASS']);
  assert.equal(store.state.proposal, proposal);
  assert.deepEqual(store.state, before);
  await call('apply_proposal', { base_revision: 1 });
  assert.equal((await call(name, net)).target, 'current');
  await call('undo');
  await call(name, net, /no routed traces/);
  await call('redo');
  assert.equal((await call(name, net)).revision, 2);
});
