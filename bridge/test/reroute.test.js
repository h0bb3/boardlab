// SPDX-License-Identifier: GPL-3.0-only
// Marked copper: only the marking may move, in the browser's commands and in headless MCP.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { createDesigner } from '../../src/demo/designer.js';
import { copperIn, copperSelection, mergeCopper, ripUp, selectionForAgent, trackRun } from '../../src/doc/copper.js';
import { createStore } from '../../src/doc/state.js';
import { routeBoardWasm } from '../../src/router/wasi.js';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles, REPO_ROOT, routeNative } from '../native-router.js';

const text = bytes => new TextDecoder().decode(bytes);

const pcb = `(kicad_pcb (net 0 "") (net 1 "A \\"1\\"") (net 2 "B")
  (footprint "X" (fp_text user "(segment" (at 0 0)) (pad "1" smd rect (at 0 0) (net 1 "A \\"1\\"")))
  (segment (start 0 -1) (end 5 -1) (width 0.2) (layer "F.Cu") (net 1) (uuid "s1"))
  (segment (start 5 -1) (end 5 -4) (width 0.2) (layer "F.Cu") (net 1) (uuid "s2"))
  (segment (start 0 -1) (end 5 -1) (width 0.2) (layer "F.Cu") (net 2) (uuid "s3"))
  (segment (start 5 -4) (end 9 -4) (width 0.2) (locked yes) (layer F.Cu) (net 1) (tstamp s4))
  (via (at 9 -4) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "v1"))
)`;
const track = (from, to, net = 'A "1"') => ({ net, layer: 'F.Cu', width_mm: 0.2, from, to });

test('Lifting copper removes only the marked tracks and vias, by net and place', () => {
  const marked = copperSelection({
    tracks: [track([5, 1], [0, 1]), track([5, 4], [9, 4])],
    vias: [{ net: 'A "1"', at: [9, 4] }],
  });
  const { text: left, removed, missing } = ripUp(pcb, marked);
  assert.equal(missing, 0);
  assert.deepEqual(removed, { tracks: 1, vias: 1, locked: 1 });
  const expected = pcb.split('\n').filter(l => !/"s1"|"v1"/.test(l)).join('\n').replaceAll(/\s+/g, ' ');
  assert.equal(left.replaceAll(/\s+/g, ' '), expected);
  const gone = ripUp(pcb, copperSelection({ tracks: [track([0, 1], [5, 2])], vias: [] }));
  assert.deepEqual([gone.text, gone.missing], [pcb, 1]);

  // The router rounds half a unit away from zero, also below the axis.
  const half = pcb.replaceAll('5 -1', '5 1.00005');
  assert.equal(ripUp(half, copperSelection({ tracks: [track([5, -1.0001], [0, 1])], vias: [] })).removed.tracks, 1);
  for (const form of ['(arc (start 0 0) (mid 1 1) (end 2 0) (width 0.2) (layer "F.Cu") (net 2))',
    '(via blind (at 1 1) (size 0.6) (drill 0.3) (layers "F.Cu" "In1.Cu") (net 2))']) {
    assert.throws(() => ripUp(pcb.replace(/\)$/, `${form})`), marked), /only be changed in KiCad/);
  }
});

test('A tapped track runs to the nearest pad, via or junction, and marks add up or toggle', () => {
  const inspect = {
    layers: [{ name: 'F.Cu' }, { name: 'B.Cu' }],
    nets: [{ id: 1, name: 'A' }],
    pads: [{ net_id: 1, layers: [0], x_mm: 0, y_mm: 0, shape: { kind: 'rect', lx: -1, ly: -1, rx: 1, uy: 1 } }],
    vias: [{ net_id: 1, x_mm: 20, y_mm: 5, radius_mm: 0.4 }],
    traces: [
      { net_id: 1, layer: 0, width_mm: 0.2, pts: [[0.5, 0], [5, 0], [10, 5]] },
      { net_id: 1, layer: 0, width_mm: 0.2, pts: [[10, 5], [20, 5]] },
      { net_id: 1, layer: 0, width_mm: 0.2, pts: [[20, 5], [30, 5]] },
      { net_id: 1, layer: 0, width_mm: 0.2, pts: [[30, 5], [40, 5]] },
      { net_id: 1, layer: 0, width_mm: 0.2, pts: [[30, 5], [30, 9]] },
      { net_id: 1, layer: 0, width_mm: 0.2, pts: [[0.5, 0], [0, 9]] },
    ],
  };
  const ends = run => run.flatMap(t => [t.from, t.to]).map(String).sort();
  assert.deepEqual(ends(trackRun(inspect, inspect.traces[1], 0)),
    [[0.5, 0], [5, 0], [5, 0], [10, 5], [10, 5], [20, 5]].map(String).sort());
  assert.deepEqual(ends(trackRun(inspect, inspect.traces[2], 0)), ['20,5', '30,5']);

  // A segment can cross the area without an end in it. Hidden layers stay out.
  const area = copperIn(inspect, [24, 4, 26, 6]);
  assert.deepEqual(area.tracks.map(t => t.from), [[20, 5]]);
  assert.equal(copperSelection(copperIn(inspect, [24, 4, 26, 6], { layers: ['B.Cu'] })), null);
  const one = mergeCopper(null, area, { toggle: true });
  const two = mergeCopper(one, copperIn(inspect, [19, 4, 21, 6]));
  assert.deepEqual([two.tracks.length, two.vias.length, two.length_mm], [2, 1, 20]);
  assert.equal(two.label, 'Marked 2 tracks (20 mm), 1 via · A');
  assert.equal(mergeCopper(two, area, { toggle: true }).tracks.length, 1);
  assert.equal(mergeCopper(one, area, { toggle: true }), null);

  const many = copperSelection({ tracks: Array.from({ length: 99 }, (_, i) => track([i, 0], [i, 1])), vias: [] });
  const sent = selectionForAgent(many);
  assert.deepEqual([sent.tracks.length, sent.track_count, sent.via_count], [40, 99, 0]);
});

function browser() {
  const store = createStore();
  const commands = createCommands({
    store,
    routerClient: { inspect: inspectNative, routeWasm: opts => routeNative({ ...opts, deterministic: true }) },
    board2d: { setData() {}, fit() {}, focusPoint() {} },
  });
  const call = async (name, args) => {
    const reply = await commands.run(name, args);
    assert.ok(reply.ok, reply.error);
    return reply.result;
  };
  const open = async demo => {
    const { filename, boardBytes, proBytes } = loadDemoFiles(demo);
    return call('load_board', { filename, content: text(boardBytes), pro_content: proBytes && text(proBytes) });
  };
  return { store, commands, call, open };
}

test('Browser: marked copper becomes a proposal, everything else stays, with discard, apply, undo and redo', async () => {
  const { store, commands, call, open } = browser();
  await open('pic_programmer');
  assert.match((await commands.run('reroute_selection')).error, /No tracks or vias are marked/);
  await call('route_board', { apply: true });
  const before = store.current();
  const net = 'Net-(D6-A)';
  const marked = copperSelection(copperIn(before.inspect, null, { nets: [net] }));
  store.setSelection(marked);
  assert.equal((await call('get_selection')).selection.kind, 'copper');
  assert.equal((await call('get_board_state')).selection.track_count, marked.tracks.length);

  const r = await call('reroute_selection');
  assert.equal(r.applied, false);
  assert.deepEqual(r.rerouted.nets, [net]);
  assert.deepEqual(r.diff.changed_nets.map(n => n.name), [net]);
  assert.equal(r.drc.error_count, 0);
  assert.equal(r.diff.open_after, 0);
  assert.equal(store.current().boardBytes, before.boardBytes);
  const kept = ripUp(text(before.boardBytes), marked);
  assert.equal(kept.removed.tracks, marked.tracks.length);
  assert.ok(text(store.state.proposal.boardBytes).startsWith(kept.text.trimEnd().slice(0, -1).trimEnd()));

  const uuids = text(store.state.proposal.boardBytes).match(/(?<=\(uuid ")[^"]+/g);
  assert.equal(new Set(uuids).size, uuids.length, 'Rerouted copper must not reuse a UUID');

  // The new path is "this" on the proposal. Discarding gives the old marking back.
  assert.equal(store.state.selection.kind, 'copper');
  assert.notDeepEqual(store.state.selection.tracks, marked.tracks);
  await call('discard_proposal');
  assert.deepEqual(store.state.selection, marked);

  await call('reroute_selection');
  const first = store.state.proposal;
  const again = await commands.run('reroute_selection');
  if (again.ok) assert.notEqual(store.state.proposal.sha256, first.sha256);
  else assert.equal(store.state.proposal, first);
  assert.deepEqual(store.state.proposal.marking, marked);

  // A ground track the router would leave to the pour is not deleted, and the answer says why.
  await call('discard_proposal');
  const [stub] = copperIn(before.inspect, null, { nets: ['GND'] }).tracks
    .filter(t => Math.abs(Math.hypot(t.to[0] - t.from[0], t.to[1] - t.from[1]) - 2.54) < 0.01);
  store.setSelection(copperSelection({ tracks: [stub], vias: [] }));
  assert.match((await commands.run('reroute_selection')).error, /copper pour and adds no new track/);
  store.setSelection(marked);
  await call('reroute_selection');

  // Apply and Discard wait behind a reroute, and must not act on what it made.
  await call('discard_proposal');
  store.setSelection({ kind: 'net', net: 'GND', label: 'GND' });
  await call('reroute_selection', { nets: [net] });
  await call('discard_proposal');
  assert.equal(store.state.selection.net, 'GND', 'Discard gives back what was selected, not what the call named');
  store.setSelection(marked);
  await call('reroute_selection');
  const { sha256 } = store.state.proposal;
  const [other, late, lateDiscard] = await Promise.all([
    commands.run('reroute_selection', { nets: ['Net-(D4-A)'] }),
    commands.run('apply_proposal', { base_revision: 2, sha256 }),
    commands.run('discard_proposal', { sha256 }),
  ]);
  assert.ok(other.ok, other.error);
  assert.match(late.error, /proposal has changed/);
  assert.match(lateDiscard.error, /proposal has changed/);
  assert.equal(store.current().boardBytes, before.boardBytes);
  await call('discard_proposal');
  await call('reroute_selection');

  const applied = await call('apply_proposal', { base_revision: 2, sha256: store.state.proposal.sha256 });
  assert.equal(applied.revision, 3);
  assert.equal(store.currentRev().label, `Rerouted ${net}`);
  assert.equal(store.state.selection, null);
  const after = store.current().boardBytes;
  assert.equal((await call('undo')).revision, 2);
  assert.equal(store.current().boardBytes, before.boardBytes);
  assert.equal((await call('redo')).revision, 3);
  assert.equal(store.current().boardBytes, after);
});

test('Browser: "shorter" never lengthens, "avoid" keeps its distance, failures change nothing', async () => {
  const { store, commands, call } = browser();
  await call('load_project', { preset: 'zigbee_dongle' });
  await call('compile_to_pcb');
  await call('route_board', { apply: true });
  const { inspect } = store.current();
  let shorter = 0;
  for (const net of ['GND', '3V3', 'VBUS', 'UART_HOST_TX']) {
    const reply = await commands.run('reroute_selection', { nets: [net], goal: 'shorter' });
    if (reply.ok) {
      shorter++;
      assert.ok(reply.result.rerouted.length_after_mm < reply.result.rerouted.length_before_mm);
      await call('discard_proposal');
    } else {
      assert.match(reply.error, /nothing shorter.*board is unchanged/i);
      assert.equal(store.state.proposal, null);
    }
  }
  assert.ok(shorter > 0);

  // Pick a track in open space and send the net around it.
  const [t] = copperIn(inspect, null, { nets: ['3V3'] }).tracks
    .sort((a, b) => Math.hypot(b.to[0] - b.from[0], b.to[1] - b.from[1]) - Math.hypot(a.to[0] - a.from[0], a.to[1] - a.from[1]));
  const x = (t.from[0] + t.to[0]) / 2;
  const y = (t.from[1] + t.to[1]) / 2;
  const box = [x - 0.1, y - 0.1, x + 0.1, y + 0.1];
  const moved = await call('reroute_selection', { nets: ['3V3'], avoid_area_mm: box, margin_mm: 0.5 });
  const m = moved.rerouted.margin_mm;
  assert.deepEqual(copperIn(store.state.proposal.inspect, [box[0] - m, box[1] - m, box[2] + m, box[3] + m], { nets: ['3V3'] }).tracks, []);
  assert.equal(store.state.proposal.inspect.stats.keepouts, inspect.stats.keepouts);
  assert.equal(moved.drc.error_count, 0);
  await call('discard_proposal');

  for (const [args, error] of [
    [{ nets: ['NOPE'] }, /not on this PCB/],
    [{ nets: ['3V3'], avoid: ['U99'] }, /not a component/],
    [{ area_mm: [5, 5, 1, 1] }, /area_mm must be/],
    [{ area_mm: [-9, -9, -8, -8] }, /No tracks or vias there/],
    [{ nets: ['3V3'], margin_mm: -1 }, /margin_mm/],
    [{ nets: ['3V3'], goal: 'shortest' }, /goal must be/],
    [{ nets: '3V3' }, /nets must be a list/],
    [{ nets: ['3V3'], avoid: 'U1' }, /avoid must be a list/],
  ]) {
    assert.match((await commands.run('reroute_selection', args)).error, error);
  }
  assert.equal(store.state.proposal, null);

  // An outdated PCB cannot be rerouted, as with route_board.
  await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  assert.match((await commands.run('reroute_selection', { nets: ['3V3'] })).error, /compile/i);
});

test('Designer chat turns plain requests about the marking into reroute_selection', async () => {
  const { store, commands, call } = browser();
  await call('load_project', { preset: 'zigbee_dongle' });
  await call('compile_to_pcb');
  await call('route_board', { apply: true });
  const calls = [];
  const designer = createDesigner({
    store,
    commands: { run: async (name, args) => (calls.push([name, args]), { ok: false, error: 'stop' }) },
  });
  store.setSelection(copperSelection(copperIn(store.current().inspect, null, { nets: ['3V3'] })));
  for (const [prompt, args] of [
    ['reroute this', {}],
    ['make this shorter', { goal: 'shorter' }],
    ['Move this away from the antenna.', { avoid: ['keepouts'] }],
    ['move this 2.5 mm away from U3', { avoid: ['U3'], margin_mm: 2.5 }],
    ['route this again', {}],
  ]) {
    calls.length = 0;
    await designer.handleUserPrompt(prompt);
    assert.deepEqual(calls, [['reroute_selection', args]], prompt);
  }
  store.setSelection(null);
  calls.length = 0;
  await designer.handleUserPrompt('route');
  assert.equal(calls[0][0], 'route_board');
});

test('Headless: reroutes chosen nets or an area, and refuses Specctra boards', async () => {
  const session = createHeadlessSession();
  const run = (name, args) => session.runTool(name, args);
  const call = async (name, args) => {
    const reply = await run(name, args);
    assert.notEqual(reply.isError, true, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  await call('load_board', { demo: 'sonde_xilinx' });
  await call('route_board', { apply: true });
  const routed = (await call('get_board_state')).board;
  const r = await call('reroute_selection', { nets: ['/TMS-PROG'] });
  assert.deepEqual(r.diff.changed_nets.map(n => n.name), ['/TMS-PROG']);
  await call('apply_proposal', { base_revision: 2 });
  assert.match((await call('get_board_state')).label, /^Rerouted /);
  const b = routed.bounds_mm;
  const half = await call('reroute_selection', { area_mm: [b.min_x, b.min_y, (b.min_x + b.max_x) / 2, b.max_y] });
  assert.ok(half.rerouted.nets.length > 5);
  assert.equal(half.drc.error_count, 0);
  await call('undo');
  assert.equal((await call('get_board_state')).pending_proposal, null);

  await call('load_board', { demo: 'sonde_xilinx-dsn' });
  await call('route_board', { apply: true });
  assert.match((await run('reroute_selection', { nets: ['VCC'] })).content[0].text, /Only KiCad boards/);
});

test('--only-net and --avoid give the same bytes in WASM, and touch no other net', async () => {
  const board = loadDemoFiles('sonde_xilinx');
  const options = { onlyNets: ['VCC', '/TMS-PROG'], avoid: [[90, -90, 92, -88]], deterministic: true };
  const native = await routeNative({ ...board, ...options });
  const mod = await WebAssembly.compile(fs.readFileSync(path.join(REPO_ROOT, 'assets', 'router', 'freerouting-rs.wasm')));
  const wasm = await routeBoardWasm(mod, { ...board, ...options });
  assert.equal(wasm.sha256, native.sha256);
  const routed = native.inspect.nets.filter(n => n.trace_count).map(n => n.name).sort();
  assert.deepEqual(routed, ['/TMS-PROG', 'VCC']);
  assert.equal(native.inspect.stats.keepouts, (await inspectNative(board)).inspect.stats.keepouts);
  await assert.rejects(routeNative({ ...board, avoid: [['x', 0, 1, 1]] }), /--avoid needs/);
});

const pad = (ref, x, y, net, size = 1) => `(footprint "${ref}" (layer "F.Cu") (at ${x} ${y})
  (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS"))
  (pad "1" smd rect (at 0 0) (size ${size} ${size}) (layers "F.Cu")${net ? ` (net ${net} "N${net}")` : ''}))`;
const segment = (x0, y0, x1, y1, net, extra = '') => `(segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width 0.25)${extra} (layer "F.Cu") (net ${net}))`;
const small = (...forms) => `(kicad_pcb (version 20241229) (generator "test") (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "N1") (net 2 "N2")
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))
  ${forms.join('\n  ')})`;

test('Browser: refuses what would add or only remove copper, and measures distance from pad edges', async () => {
  const { store, commands, call } = browser();
  const open = content => call('load_board', { filename: 'small.kicad_pcb', content });
  const line = [pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), segment(5, 10, 10, 10, 1), segment(10, 10, 20, 10, 1), segment(20, 10, 25, 10, 1)];
  const middle = { area_mm: [14, -10.1, 16, -9.9] };

  // J3 was never connected. Rerouting the line must not route it too.
  await open(small(...line, pad('J3', 25, 17, 1)));
  assert.match((await commands.run('reroute_selection', middle)).error, /not fully connected yet/);

  // A loose track and a second path are not needed, so nothing would replace them.
  await open(small(...line, segment(5, 15, 17, 15, 1)));
  for (const goal of ['reroute', 'shorter']) {
    assert.match((await commands.run('reroute_selection', { goal, area_mm: [9, -15.1, 11, -14.9] })).error, /stays connected without/);
  }

  // Locked copper stays and is not presented as new.
  await open(small(...line.slice(0, 2), segment(5, 10, 10, 10, 1, ' (locked yes)'), ...line.slice(3)));
  const kept = await call('reroute_selection', { nets: ['N1'] });
  assert.equal(kept.rerouted.locked_kept, 1);
  assert.ok(store.state.selection.tracks.every(t => String([t.from, t.to]) !== '5,-10,10,-10' && String([t.to, t.from]) !== '5,-10,10,-10'));

  // From the edge of the 2 mm pad to the edge of the track.
  await open(small(...line, pad('U3', 15, 8.3, 0, 2)));
  const r = await call('reroute_selection', { ...middle, avoid: ['U3'], margin_mm: 1 });
  const m = r.rerouted.margin_mm;
  assert.equal(m, 1);
  for (const t of store.state.selection.tracks) {
    for (let k = 0; k <= 1; k += 0.01) {
      const [x, y] = [0, 1].map(i => t.from[i] + k * (t.to[i] - t.from[i]));
      const gap = Math.hypot(Math.max(0, Math.abs(x - 15) - 1), Math.max(0, Math.abs(y + 8.3) - 1)) - t.width_mm / 2;
      assert.ok(gap > m - 0.002, `${gap} mm at ${x},${y}`);
    }
  }
});
