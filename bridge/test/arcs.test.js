// SPDX-License-Identifier: GPL-3.0-only
// Curved tracks: the router keeps clear of them, DRC checks them, and they can be edited.
// fixtures/arcs.kicad_pcb has pads joined by a half circle, with J3 inside it and J4 outside, and
// pads joined by a track that opens the solder mask, with J7 and J8 on either side.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { copperIn, copperSelection, readCopper, ripUp, trackRun } from '../../src/doc/copper.js';
import { offTrack, trackLength } from '../../src/doc/geometry.js';
import { createStore } from '../../src/doc/state.js';
import { traceDimensions } from '../../src/doc/trace-calc.js';
import { routeBoardWasm } from '../../src/router/wasi.js';
import { exportFabNative, inspectNative, routeNative } from '../native-router.js';

const BOARD = fs.readFileSync(new URL('./fixtures/arcs.kicad_pcb', import.meta.url), 'utf8');
const RULES = Buffer.from(JSON.stringify({
  board: { design_settings: { rules: { min_clearance: 0.2, min_track_width: 0.2, min_copper_edge_clearance: 0.5 } } },
  net_settings: { classes: [{ name: 'Default', clearance: 0.2, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3 }] },
}));
const HALF = { net: 'CURVED', layer: 'F.Cu', from: [12, -8], to: [12, -22], mid: [19, -15] };
const files = (more = '') => ({ filename: 'arcs.kicad_pcb', proBytes: RULES, boardBytes: Buffer.from(BOARD.replace(/\)\s*$/, `${more})`)) });
const arc = (start, mid, end, net, width = 0.25) => `(arc (start ${start}) (mid ${mid}) (end ${end}) (width ${width}) (layer "F.Cu") (net ${net}))`;
const segment = (start, end, net) => `(segment (start ${start}) (end ${end}) (width 0.25) (layer "F.Cu") (net ${net}))`;
const found = async more => (await inspectNative(files(more))).drc.issues
  .filter(i => i.code !== 'unconnected_items').map(i => `${i.code} ${i.nets}`).sort();

const browser = () => {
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
  return { store, call };
};

test('the router goes around curved tracks and tracks that open the mask', async () => {
  const { inspect, drc, routedBytes, sha256 } = await routeNative({ ...files(), deterministic: true });
  assert.deepEqual([drc.error_count, inspect.stats.open_connections], [0, 0]);
  const wasm = await WebAssembly.compile(fs.readFileSync(new URL('../../assets/router/freerouting-rs.wasm', import.meta.url)));
  assert.equal((await routeBoardWasm(wasm, files())).sha256, sha256);
  const { tracks, vias } = copperIn(inspect);
  // The pads they join are connected already, so only the other two nets got copper.
  assert.deepEqual([...new Set([...tracks.slice(2), ...vias].map(t => t.net))].sort(), ['ACROSS', 'BESIDE']);
  // As close as the rule allows, 0.2 mm between the edges, but no closer.
  const near = tracks.filter(t => t.net === 'ACROSS').flatMap(t => [t.from, t.to]).map(p => offTrack(p, HALF));
  assert.ok(Math.min(...near) >= 0.45, String(near));
  const text = Buffer.from(routedBytes).toString();
  assert.equal(text.match(/\(arc /g).length, 1, 'the arc is saved once');
});

test('DRC checks the clearance, width and ends of a curved track', async () => {
  assert.deepEqual(await found(), []);
  // Straight through the arc: one finding for each of the two, not one for every piece of the arc.
  assert.deepEqual(await found(segment('8 15', '28 15', 2)), ['clearance ACROSS', 'clearance CURVED']);
  // Edge to edge 0.25 mm at X 19 is 19.45. The rule is 0.2 mm.
  assert.deepEqual(await found(segment('19.46 15', '28 15', 2)), ['track_dangling ACROSS']);
  assert.deepEqual(await found(segment('19.44 15', '28 15', 2)), ['clearance ACROSS', 'clearance CURVED', 'track_dangling ACROSS']);
  // Concentric arcs, 0.21 mm apart and then 0.19 mm.
  assert.deepEqual((await found(arc('15.73 8.5394', '19.46 15', '15.73 21.4606', 4))).filter(i => !i.startsWith('track_dangling')), []);
  assert.deepEqual(new Set(await found(arc('15.72 8.5567', '19.44 15', '15.72 21.4433', 4))), new Set(['clearance BESIDE', 'clearance CURVED', 'track_dangling BESIDE']));
  assert.deepEqual(await found(arc('30 10', '33 14', '36 10', 4, 0.12)), ['clearance BESIDE', 'clearance MASKED', 'track_width BESIDE']);
  // Its ends count as loose only where nothing meets them.
  assert.deepEqual(await found(arc('20 3', '20.4 6', '20 9', 4)), ['track_dangling BESIDE', 'track_dangling BESIDE']);
  assert.deepEqual(await found(arc('30 10', '27 11', '24 10', 4)), ['track_dangling BESIDE']);
  // 0.1 mm from the edge, whose rule is 0.5 mm.
  const { drc } = await inspectNative(files(arc('24 5', '20 0.225', '16 5', 4)));
  const [edge, ...rest] = drc.issues.filter(i => i.code === 'edge_clearance');
  assert.equal(rest.length, 0);
  assert.ok(Math.abs(edge.measured_mm - 0.1) < 0.002, String(edge.measured_mm));
  assert.match(edge.message, /Curved trace/);
});

test('an arc past the copper of a via, or without length, is seen as it is', async () => {
  const J3 = '(footprint "P" (layer "B.Cu") (at 35 26) (property "Reference" "J9" (at 0 0 0) (layer "F.SilkS")) (pad "1" smd circle (at 0 0) (size 1 1) (layers "B.Cu") (net 1 "CURVED")))';
  // A via whose octagon the arc enters, while the edges are 0.02 mm apart or overlap.
  const via = away => {
    const at = [22.5, 67.5].map(a => a * Math.PI / 180)[0];
    const [x, y] = [12 + (7 + away) * Math.cos(at), 15 + (7 + away) * Math.sin(at)];
    return `${J3}(via (at ${x} ${y}) (size 2) (drill 0.5) (layers "F.Cu" "B.Cu") (net 1))(segment (start ${x} ${y}) (end 35 26) (width 0.25) (layer "B.Cu") (net 1))`;
  };
  const open = async more => (await inspectNative(files(more))).inspect.nets.find(n => n.name === 'CURVED').open_connections;
  assert.equal(await open(via(1 + 0.125 / 2 - 0.0005 + 0.0825 - 0.0005)), 1);
  assert.equal(await open(via(0.99)), 0);
  assert.equal(await open(via(1.1)), 0);
  for (const end of ['10 26', '10.00004 26']) {
    const spot = `(segment (start 10 26) (end ${end}) (width 1) (layers "F.Mask" "F.Cu") (net 1))`;
    assert.ok((await found(spot + segment('6 26', '14 26', 2))).includes('clearance CURVED'));
    const { inspect } = await inspectNative(files(spot));
    const marked = copperSelection(copperIn(inspect, [9.9, -26.1, 10.1, -25.9]));
    assert.deepEqual(ripUp(files(spot).boardBytes.toString(), marked).removed, { tracks: 1, vias: 0, locked: 0 });
  }
});

test('a curved track connects its pads and is one track to the page', async () => {
  const { inspect } = await inspectNative(files());
  assert.equal(inspect.nets.find(n => n.name === 'CURVED').open_connections, 0);
  assert.equal(inspect.nets.find(n => n.name === 'MASKED').open_connections, 0);
  assert.ok(Math.abs(inspect.nets.find(n => n.name === 'CURVED').length_mm - 7 * Math.PI) < 0.01);
  const trace = inspect.traces.find(t => t.mid);
  const [run, ...more] = trackRun(inspect, trace, 5);
  assert.deepEqual([run.from, run.mid, run.to, more], [HALF.from, HALF.mid, HALF.to, []]);
  assert.ok(Math.abs(trackLength(run) - 7 * Math.PI) < 0.01);
  assert.ok(Math.abs(traceDimensions(inspect.layers, { layer: 'F.Cu', tracks: [run] }).length_mm - 7 * Math.PI) < 0.01);
  const marked = copperSelection({ tracks: [run], vias: [] });
  assert.match(marked.label, /1 track \(22 mm\)/);
  assert.ok(Math.abs(marked.bounds_mm[2] - 19) < 1e-3);
  // An area finds it by its curve, not by the straight line between its ends.
  assert.equal(copperIn(inspect, [18, -16, 20, -14]).tracks.length, 1);
  assert.equal(copperIn(inspect, [11, -16, 13, -14]).tracks.length, 0);
  assert.equal(ripUp(BOARD, marked).text.includes('(arc '), false);
});

test('curved tracks can be moved, removed and routed again', async () => {
  const { store, call } = browser();
  const text = () => Buffer.from(store.state.proposal.boardBytes).toString();
  await call('load_board', { filename: 'arcs.kicad_pcb', content: BOARD });
  const { tracks: [seen] } = await call('get_copper', { nets: ['CURVED'] });
  assert.deepEqual(seen, { ...HALF, width_mm: 0.25 });

  // It keeps its shape, and a track joins each end to the pad it left.
  let reply = await call('move_copper', { tracks: [seen], by: [2, 0] });
  assert.match(text(), /\(arc \(start 14 8\) \(mid 21 15\) \(end 14 22\)/);
  assert.match(reply.explanation, /2 tracks were added/);
  assert.equal(reply.diff.open_after, reply.diff.open_before);
  await call('discard_proposal');

  // A straight neighbour stretches, while a curved one stays.
  const joined = BOARD.replace(/\)\s*$/, `${segment('12 22', '12 26', 1)}${arc('12 26', '15 27', '18 26', 1)})`);
  await call('load_board', { filename: 'arcs.kicad_pcb', content: joined });
  reply = await call('move_copper', { tracks: [{ net: 'CURVED', layer: 'F.Cu', from: [12, -22], to: [12, -26] }], by: [-1, 0] });
  assert.match(text(), /\(arc \(start 12 26\) \(mid 15 27\) \(end 18 26\)/);
  assert.match(reply.explanation, /2 tracks were added/);
  await call('discard_proposal');

  // Its ends are enough to name it.
  await call('load_board', { filename: 'arcs.kicad_pcb', content: BOARD });
  const { mid, ...ends } = HALF;
  reply = await call('remove_copper', { tracks: [ends] });
  assert.equal(text().includes('(arc '), false);
  assert.equal(reply.diff.open_after, reply.diff.open_before + 1);
  await call('discard_proposal');

  await call('route_board', {});
  await call('apply_proposal', { base_revision: store.current().revision });
  await call('reroute_selection', { nets: ['CURVED'] });
  assert.equal(text().includes('(arc '), false);
  assert.equal(store.state.proposal.drc.error_count, 0);

  // New copper follows the project's minimum, also beside a track that was too narrow.
  const project = rules => JSON.stringify({ board: { design_settings: { rules } } });
  await call('load_board', { filename: 'arcs.kicad_pcb', content: BOARD.replace('(width 0.25)', '(width 0.1)'), pro_content: project({ min_track_width: 0.4 }) });
  reply = await call('move_copper', { nets: ['CURVED'], by: [2, 0] });
  assert.deepEqual(store.state.proposal.drc.issues.filter(i => i.code === 'track_width').length, 1);
  await call('discard_proposal');
  reply = await call('add_track', { net: 'ACROSS', layer: 'B.Cu', points: [[8, -26], [12, -26]] });
  assert.equal(reply.edited.tracks[0].width_mm, 0.4);
  await call('discard_proposal');

  // An almost closed circle, whose rounded points would give another one.
  const circle = '(arc (start 25 15) (mid 5.000011 14.9935) (end 24.999958 15.013) (width 0.1) (layer "B.Cu") (net 1))';
  await call('load_board', { filename: 'arcs.kicad_pcb', content: BOARD.replace(/\)\s*$/, `${circle})`) });
  const top = inspect => Math.max(...inspect.traces.filter(t => t.layer === 1).flatMap(t => t.pts.map(p => p[1])));
  const before = top(store.current().inspect);
  const [loop] = copperIn(store.current().inspect, null, { layers: ['B.Cu'] }).tracks;
  await call('move_copper', { tracks: [{ net: loop.net, layer: loop.layer, from: loop.from, to: loop.to, mid: loop.mid }], by: [1, 0] });
  assert.ok(Math.abs(top(store.state.proposal.inspect) - before) < 1e-3);
});

test('moved copper is checked where the router reads it', async () => {
  const { store, call } = browser();
  const load = more => call('load_board', { filename: 'arcs.kicad_pcb', content: files(more).boardBytes.toString() });
  const back = inspect => copperIn(inspect, null, { layers: ['B.Cu'] }).tracks.filter(t => t.net === 'CURVED').map(({ net, layer, from, to, mid }) => ({ net, layer, from, to, ...(mid ? { mid } : {}) }));
  const move = by => call('move_copper', { tracks: back((store.state.proposal ?? store.current()).inspect).slice(0, 1), by });

  // Moved by 10 mm, this start is exactly between two of the router's steps.
  const half = '(arc (start 1.00015 20) (mid 3 18) (end 5 20) (width 0.1) (layer "B.Cu") (net 1))';
  await load(half + segment('12.9 17.5', '13.1 18.5', 4).replace('F.Cu', 'B.Cu'));
  await assert.rejects(move([10, 0]), /Nothing was changed/);
  await call('load_board', { filename: 'other.kicad_pcb', content: files(half).boardBytes.toString() });
  for (const by of [[10, 0], [0.00005, 1]]) {
    const { edited } = await move(by);
    const [arc] = back(store.state.proposal.inspect).filter(t => t.mid);
    assert.deepEqual([edited.tracks[0].from, edited.tracks[0].to, edited.tracks[0].mid], [arc.from, arc.to, arc.mid]);
  }
  await call('discard_proposal');

  // A round spot stays a spot of copper.
  await load('(segment (start 20 27) (end 20.00004 27) (width 1) (layers "B.Cu" "B.Mask") (net 1))');
  await move([1, 0]);
  assert.deepEqual(back(store.state.proposal.inspect).map(t => t.from), [[21, -27]]);

  // Also when it is the arc beside it that moves, and between two of the router's steps.
  const spot = '(segment (start 1 20) (end 1.00004 20) (width 1) (layers "B.Cu" "B.Mask") (net 1))';
  await load(spot + half.replace('1.00015', '1'));
  await call('move_copper', { area_mm: [2.9, -18.1, 3.1, -17.9], by: [0, 1] });
  assert.ok(Buffer.from(store.state.proposal.boardBytes).toString().includes(spot));
  await load(spot.replace('(start 1 20) (end 1.00004 20)', '(start 1.00025 20) (end 1.00025 20)'));
  assert.equal((await call('remove_copper', { area_mm: [0, -21, 2, -19] })).edited.nets[0], 'CURVED');

  // Ends a nanometre apart leave an almost whole circle, also after a move. Its Gerber says the same.
  for (const [mid, gap] of [['8 18', 1e-6], ['4 22', -1e-6]]) {
    await load(`(arc (start 4 14) (mid ${mid}) (end ${4 + gap} 14) (width 0.1) (layer "B.Cu") (net 1))`);
    await move([10, 0]);
    const [circle] = copperIn(store.state.proposal.inspect, null, { layers: ['B.Cu'] }).tracks;
    assert.ok(Math.abs(trackLength(circle) - 8 * Math.PI) < 5e-3, String(trackLength(circle)));
    const { files: out } = await exportFabNative({ filename: 'arcs.kicad_pcb', proBytes: RULES, boardBytes: store.state.proposal.boardBytes });
    const gerber = out.find(f => /B_Cu/.test(f.name)).text;
    const [, x, y, i, j] = /X(-?\d+)Y(-?\d+)I(-?\d+)J(-?\d+)D01/.exec(gerber).map(Number);
    assert.ok(Math.abs(x - 14e6) <= 1 && y === -14e6 && Math.abs(Math.hypot(i, j) - 4e6) < 2, gerber.slice(-300));
  }

  // Neither does a neighbour that crosses the arc turn or vanish to follow another track.
  const over = segment('1 18.5', '6 18.5', 1).replace('F.Cu', 'B.Cu');
  await load(half + over + segment('6 18.5', '6 24', 1).replace('F.Cu', 'B.Cu'));
  await call('move_copper', { tracks: back(store.current().inspect).filter(t => t.to[1] === -24), by: [-5, 0] });
  assert.ok(Buffer.from(store.state.proposal.boardBytes).toString().includes(over));

  // Also when the first crossing is at the neighbour's end.
  const [x, y] = [3 - 2 * Math.cos(0.5), 20 - 2 * Math.sin(0.5)].map(v => v.toFixed(4));
  const twice = segment(`${x} ${y}`, `6 ${y}`, 1).replace('F.Cu', 'B.Cu');
  await load(half.replace('1.00015', '1') + twice + segment(`6 ${y}`, '6 24', 1).replace('F.Cu', 'B.Cu'));
  await call('move_copper', { tracks: back(store.current().inspect).filter(t => t.to[1] === -24), by: [Number(x) - 6, 0] });
  assert.ok(Buffer.from(store.state.proposal.boardBytes).toString().includes(twice));

  // A track that crosses the arc stays joined to it.
  await load(half + segment('3 16', '3 19', 1).replace('F.Cu', 'B.Cu'));
  const joined = ({ traces }) => traces.filter(t => t.layer === 1).length;
  await call('move_copper', { tracks: back(store.current().inspect).filter(t => t.mid), by: [0, 4] });
  assert.equal(joined(store.state.proposal.inspect), 3);
  assert.ok(back(store.state.proposal.inspect).some(t => [...t.from, ...t.to].every((v, i) => Math.abs(v - [3, -18, 3, -14][i]) < 1e-3)));

  // Marking one of two tracks on top of each other must not remove the other.
  await load(half + half.replace('0.1', '1'));
  await assert.rejects(call('remove_copper', { area_mm: [2.9, -17.65, 3.1, -17.55] }), /cannot be told apart/);
  const [one] = back(store.current().inspect);
  await assert.rejects(call('remove_copper', { tracks: [one, one] }), /cannot be told apart/);
  assert.match((await call('remove_copper', { area_mm: [2.9, -18.1, 3.1, -17.9] })).explanation, /Removed 2 tracks/);
  // Two arcs that round to the same points cannot be told apart.
  await load(['24.999958', '25.000042'].map(x => `(arc (start 25 15) (mid 5.000011 14.9935) (end ${x} 15.013) (width 0.1) (layer "B.Cu") (net 1))`).join(''));
  await assert.rejects(call('remove_copper', { tracks: back(store.current().inspect).slice(0, 1) }), /cannot be told apart/);
});

test('an arc has the same shape on the page, in the router and in Gerber, wherever it lies', async () => {
  // Arcs that are almost straight or almost closed, where a rounding error could decide.
  const shapes = [];
  for (const mid of [[0.04, 0.0001], [0.01912, 0.02566], [0.04, 0.000101], [0.04, 0.000099], [0.05, 0.0002], [0.02, 1], [1, 1]]) {
    for (const end of [[0, 0], [1e-6, 0], [-1e-6, 0], [2e-6, 1e-6], [0.08, 0], [0.0801, 1e-6], [3e-6, 4e-6]]) shapes.push([mid, end]);
  }
  const lengths = [];
  for (const [dx, dy, back] of [[0, 0], [0.1, 7.3], [203.7, 100.0001], [0, 0, true]]) {
    const text = shapes.map(([mid, end], i) => {
      const at = ([x, y]) => `${(50 + dx + x).toFixed(6)} ${(60 + dy + y).toFixed(6)}`;
      return `(net ${i + 9} "S${i}")${arc(at(back ? end : [0, 0]), at(mid), at(back ? [0, 0] : end), i + 9, 0.1)}`;
    }).join('');
    const board = files(text);
    const { inspect } = await inspectNative(board);
    const read = new Map(readCopper(board.boardBytes.toString()).tracks.map(t => [t.net, trackLength(t)]));
    const seen = new Map(copperIn(inspect).tracks.map(t => [t.net, trackLength(t)]));
    shapes.forEach((shape, i) => assert.ok(Math.abs(read.get(`S${i}`) - seen.get(`S${i}`)) < 5e-3, `${shape}: ${read.get(`S${i}`)} ${seen.get(`S${i}`)}`));
    lengths.push(shapes.map((_, i) => read.get(`S${i}`)));
  }
  for (const other of lengths.slice(1)) other.forEach((l, i) => assert.ok(Math.abs(l - lengths[0][i]) < 1e-3, `${shapes[i]}: ${l} ${lengths[0][i]}`));
});

test('crossing tracks are connected, and a project minimum holds without net classes', async () => {
  // Two more pads on the net, joined by a track straight across the arc.
  const pad = (ref, x) => `(footprint "P" (layer "F.Cu") (at ${x} 15) (property "Reference" "${ref}" (at 0 0 0) (layer "F.SilkS")) (pad "1" smd circle (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "CURVED")))`;
  const pads = pad('J20', 16) + pad('J21', 22);
  const open = async more => (await inspectNative(files(more))).inspect.nets.find(n => n.name === 'CURVED').open_connections;
  assert.equal(await open(pads), 2);
  assert.equal(await open(pads + segment('16 15', '22 15', 1)), 0);
  assert.deepEqual(await found('(arc (start 22 26) (mid 16 26) (end 22 26) (width 0.25) (layer "B.Cu") (net 1))'), []); // no loose end
  // A thin track that ends inside the copper of a wide one is connected, and one that ends outside is not.
  const wide = arc('5 25', '10 24', '15 25', 1, 1);
  const ends = pad('J22', 5).replace('5 15', '5 25') + pad('J23', 10).replace('10 15', '10 27.5') + wide;
  assert.equal(await open(ends + segment('10 27.5', '10 24.55', 1)) - await open(ends), -1);
  assert.equal(await open(ends + segment('10 27.5', '10 24.65', 1)) - await open(ends), 0);
  const pro = { board: { design_settings: { rules: { min_track_width: 0.4 } } } };
  const routed = await routeNative({ ...files(), proBytes: Buffer.from(JSON.stringify(pro)) });
  assert.ok(copperIn(routed.inspect, null, { nets: ['ACROSS'] }).tracks.every(t => t.width_mm === 0.4));
});

test('hundreds of arcs can be marked at once', () => {
  const path = Array.from({ length: 200 }, (_, i) => [Math.cos(i / 64), Math.sin(i / 64)]);
  const tracks = Array.from({ length: 800 }, (_, i) => ({ net: 'A', layer: 'F.Cu', width_mm: 0.2, from: path[0], to: path.at(-1), mid: [0, 1 + i / 1e3], path }));
  assert.equal(copperSelection({ tracks, vias: [] }).tracks.length, 800);
});
