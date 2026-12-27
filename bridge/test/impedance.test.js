// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { READS, TOOLS } from '../../src/api/schema.js';
import { calculateImpedance, impedanceSource, solveTraceWidth, STACKUPS } from '../../src/doc/impedance.js';
import { createStore } from '../../src/doc/state.js';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative } from '../native-router.js';

const near = (x, y, tolerance = 1e-8) => assert.ok(Math.abs(x - y) < tolerance, `${x} ≠ ${y}`);

// Independent references from a 2D electrostatic finite-volume solve on a half cross-section.
// Ground at y=0, 35 µm rectangular strips. Symmetry wall at x=0 (ground for odd mode).
// Z = 1/(c sqrt(C_air C_dielectric)). Grid near copper 1 µm (3313) or 2.5 µm (7628).
test('50 Ω single microstrip, effective permittivity and flight time', () => {
  for (const [stackup, width_mm, z, effective, solved] of [
    ['3313', 0.18, 49.6783, 2.90806, 0.17766726],
    ['7628', 0.355, 50.2086, 3.30509, 0.35849940],
  ]) {
    const r = calculateImpedance({ stackup, width_mm });
    near(r.z0_ohm, z, 0.2);
    near(r.effective_er, effective, 0.02);
    near(r.delay_ps_mm, Math.sqrt(effective) / 0.299792458, 0.03);
    assert.equal(r.impedance_ohm, r.z0_ohm);
    assert.equal(r.z_diff_ohm, undefined);
    near(r.recommended_width_mm, solved);
    near(r.deviation_percent, (r.z0_ohm - 50) * 2);
    near(r.width_deviation_percent, 100 * (width_mm / solved - 1), 0.00001);
  }
});

test('Edge coupling gives distinct odd and even modes, and USB pairs near 90 Ω', () => {
  for (const [stackup, width_mm, spacing_mm, odd, even, usbWidth, usbZ] of [
    ['3313', 0.16, 0.15, 46.2174, 58.6233, 0.17, 89.7636],
    ['7628', 0.30, 0.20, 45.4694, 63.0027, 0.31, 89.5648],
  ]) {
    const input = { stackup, width_mm, spacing_mm, mode: 'differential' };
    const r = calculateImpedance(input);
    near(r.z_odd_ohm, odd, 1.2);
    near(r.z_even_ohm, even, 1);
    assert.equal(r.z_diff_ohm, 2 * r.z_odd_ohm);
    assert.equal(r.impedance_ohm, r.z_diff_ohm);
    assert.equal(r.target_ohm, 90);
    near(calculateImpedance({ ...input, width_mm: usbWidth }).z_diff_ohm, usbZ, 2.2);
    const wide = calculateImpedance({ ...input, spacing_mm: 8 * r.height_mm });
    assert.ok(wide.z_odd_ohm > r.z_odd_ohm && wide.z_even_ohm < r.z_even_ohm);
    assert.ok(wide.delay_ps_mm > r.delay_ps_mm);
    near(wide.z_diff_ohm, 2 * r.z0_ohm, 1);
  }
});

test('Inverse holds the physical gap fixed for each preset, thickness, mode and custom target', () => {
  for (const stackup of Object.keys(STACKUPS)) {
    for (const [mode, targets] of [['single', [50, 67.5]], ['differential', [90, 100]]]) {
      for (const target of targets) {
        let last = Infinity;
        for (const copper_oz of [0.5, 1, 2]) {
          const inputs = { stackup, mode, copper_oz };
          const width_mm = solveTraceWidth(target, inputs);
          assert.ok(width_mm > 0 && width_mm < last);
          last = width_mm;
          const custom = calculateImpedance({ ...STACKUPS[stackup], mode, copper_oz, width_mm, target_ohm: target });
          near(custom.impedance_ohm, target);
          near(custom.width_deviation_percent, 0);
          near(custom.thickness_um, 35 * copper_oz);
        }
      }
    }
  }
});

test('Out of range targets are never clipped to a fake solution. Invalid dimensions are rejected.', () => {
  assert.equal(solveTraceWidth(500), null);
  const r = calculateImpedance({ target_ohm: 0.1, width_mm: 0.1, mode: 'differential' });
  assert.equal(r.recommended_width_mm, null);
  assert.equal(r.width_deviation_percent, null);
  assert.ok(r.extrapolated && Number.isFinite(r.z_diff_ohm));
  // S/H is 0.2, but the equivalent gap after thickening falls below 0.1 H.
  const tight = { mode: 'differential', stackup: '7628', width_mm: 0.3, spacing_mm: 0.042 };
  assert.equal(calculateImpedance(tight).extrapolated, true);
  assert.equal(calculateImpedance({ ...tight, spacing_mm: 0.2 }).extrapolated, false);
  for (const bad of [
    { mode: 'pair' }, { width_mm: 0 }, { width_mm: '0.1' }, { width_mm: 1e300 }, { width_mm: NaN },
    { target_ohm: null }, { target_ohm: 1e-320 }, { target_ohm: -1 }, { copper_oz: 0.75 },
    { stackup: '__proto__' }, { stackup: '3313', er: 4 }, { er: 0.9, height_mm: 0.2 },
    { er: 4, height_mm: Infinity }, { er: 4, height_mm: 0 }, { stackup: 'custom' }, { spacing_mm: 1 },
    ...[0, 0.001, -1, null, 1e300].map(spacing_mm => ({ mode: 'differential', spacing_mm })),
  ]) assert.throws(() => calculateImpedance({ width_mm: 0.25, ...bad }));
  assert.throws(() => solveTraceWidth(Infinity));
});

test('Tapped segment wins over its narrower neighbour. Nets use routed outer traces in stack order.', () => {
  const layers = ['Top', 'Plane1', 'Plane2', 'Bottom'].map(name => ({ name }));
  const traces = [0.3, 0.1, 0.15, 0.2].map((width_mm, layer) => ({ layer, width_mm, net_id: 1, pts: [[0, 0], [1, 1]] }));
  const net = { name: '/TX', id: 1, track_width_mm: 0.05 };
  const board = { layers, nets: [net], traces: [...traces, { ...traces[0], width_mm: 0.01, pts: [[0, 0], [0, 0]] }] };
  const tap = { kind: 'trace', layer: 'Top', net: '/TX', tracks: [{ width_mm: 0.3 }, { width_mm: 0.2 }] };
  assert.equal(impedanceSource(board, tap).width_mm, 0.3);
  assert.equal(impedanceSource(board, net).layer, 'Bottom');
  assert.equal(impedanceSource(board, net).width_mm, 0.2);
  assert.ok(impedanceSource({ ...board, traces: traces.slice(1, 3) }, net).inner);
  assert.equal(impedanceSource({ ...board, traces: [] }, net).width_mm, undefined);
});

test('Browser and headless MCP read active copper and manual inputs without changing proposals or history', async () => {
  const tool = 'trace_impedance';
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
  const usb = { mode: 'differential', height_mm: 0.1, er: 4.05, spacing_mm: 0.15 };
  const net = '/USB_DP';
  assert.equal((await call(tool, { ...usb, width_mm: 0.17 })).target, 'manual');
  await call(tool, { net }, /compile a PCB/);
  await call(tool, { net, width_mm: 0.2 }, /either/);
  await call(tool, { width_mm: 0.2, spcing_mm: 0.1 }, /spcing_mm/);
  const content = `(kicad_pcb (version 20241229) (generator "test")
    (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
    (net 0 "") (net 1 "/USB_DP")
    (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))
    ${[5, 25].map(x => `(footprint "R" (layer "F.Cu") (at ${x} 10)
      (property "Reference" "R${x}" (at 0 0) (layer "F.SilkS"))
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "/USB_DP")))`).join('\n')})`;
  await call('load_board', { filename: 'usb.kicad_pcb', content });
  await call(tool, {}, /Select a PCB trace/);
  await call(tool, { net: '/usb_dp' }, /No net named "\/usb_dp"/);
  await call(tool, { net }, /no routed traces/);
  await call('add_track', { net, layer: 'F.Cu', points: [[5, -10], [25, -10]], width_mm: 0.25 });
  const proposal = store.state.proposal;
  const r = await call(tool, { net, ...usb });
  assert.deepEqual([r.target, r.layer, r.width_mm, r.source, r.pcb_stale], ['proposal', 'F.Cu', 0.25, 'net', false]);
  await call('set_view', { mode: 'pcb', highlight_net: net });
  assert.deepEqual(await call(tool, usb), r);
  assert.equal((await call(tool, { width_mm: 0.24 })).source, 'manual');
  assert.equal(store.state.proposal, proposal);
  await call('apply_proposal', { base_revision: 1 });
  assert.equal((await call(tool, { net })).target, 'current');
  await call('undo');
  await call(tool, { net }, /no routed traces/);
  await call('redo');
  assert.equal((await call(tool, { net })).revision, 2);
});
