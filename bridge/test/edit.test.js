// SPDX-License-Identifier: GPL-3.0-only
// Manual routing: draw, move and remove tracks and vias, in the browser's commands and headless MCP.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { TOOLS } from '../../src/api/schema.js';
import { copperIn, copperSelection } from '../../src/doc/copper.js';
import { createStore } from '../../src/doc/state.js';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, routeNative } from '../native-router.js';

const text = bytes => new TextDecoder().decode(bytes);

const pad = (ref, x, y, net, { size = 1, layers = '"F.Cu"' } = {}) => `(footprint "${ref}" (layer "F.Cu") (at ${x} ${y})
  (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS"))
  (pad "1" smd rect (at 0 0) (size ${size} ${size}) (layers ${layers})${net ? ` (net ${net} "${net === 2 ? '/N2' : `N${net}`}")` : ''}))`;
const hole = (ref, x, y, net) => `(footprint "${ref}" (layer "F.Cu") (at ${x} ${y})
  (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS"))
  (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu") (net ${net} "N${net}")))`;
const segment = (x0, y0, x1, y1, net, extra = '', layer = 'F.Cu') =>
  `(segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width 0.25)${extra} (layer "${layer}") (net ${net}) (uuid "s-${x0}-${y0}-${x1}-${y1}"))`;
const small = (...forms) => `(kicad_pcb (version 20241229) (generator "test") (general (thickness 1.6)) (paper "A4")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) (setup (pad_to_mask_clearance 0))
  (net 0 "") (net 1 "N1") (net 2 "/N2")
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))
  ${forms.join('\n  ')})`;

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
  const fails = async (name, args, pattern) => {
    const before = store.state.proposal;
    const reply = await commands.run(name, args);
    assert.equal(reply.ok, false, `${name} ${JSON.stringify(args)} should fail`);
    assert.match(reply.error, pattern);
    assert.equal(store.state.proposal, before);
  };
  const open = (...forms) => call('load_board', { filename: 'small.kicad_pcb', content: small(...forms) });
  return { store, commands, call, fails, open };
}

const copper = store => copperIn(store.active('active').inspect);
const lines = store => copper(store).tracks.map(t => `${t.layer} ${[t.from, t.to].map(String).sort().join(' ')}`).sort();

test('Draws a track, changes layer through a via, and removes copper in one proposal', async () => {
  const { store, call, open } = browser();
  await open(pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), pad('W1', 15, 10, 2, { size: 6 }));
  const before = store.current();
  const seen = await call('get_copper', { nets: ['N1'] });
  assert.deepEqual(seen.layers, ['F.Cu', 'B.Cu']);
  assert.deepEqual(seen.board_mm, [0, -20, 30, 0]);
  assert.deepEqual(seen.pads.map(p => [p.pad, p.at, p.layers]), [['J1.1', [5, -10], ['F.Cu']], ['J2.1', [25, -10], ['F.Cu']]]);
  assert.equal(seen.nets[0].missing.length, 1);
  const { track_width_mm: width, via_diameter_mm, via_drill_mm } = seen.nets[0];
  assert.ok(width > 0 && via_drill_mm > 0 && via_diameter_mm > via_drill_mm);
  const area = await call('get_copper', { area_mm: [11, -12, 19, -8], limit: 1 });
  assert.deepEqual([area.pads[0].pad, area.pads[0].net, area.counts.pads], ['W1.1', '/N2', 1]);

  const first = await call('add_track', { net: 'N1', layer: 'F.Cu', points: [[5, -10], [9, -10]] });
  assert.equal(first.edited.tracks[0].width_mm, width);
  assert.deepEqual(first.edited.ends.map(e => e.touches), [['pad J1.1'], []]);
  assert.equal(first.edited.new_warnings[0].code, 'track_dangling');
  await call('add_via', { net: 'N1', at: [9, -10] });
  await call('add_track', { net: 'N1', layer: 'B.Cu', points: [[9, -10], [21, -10]], width_mm: 0.4 });
  await call('add_via', { net: 'N1', at: [21, -10], diameter_mm: 0.9, drill_mm: 0.45 });
  const last = await call('add_track', { net: 'N1', layer: 'F.Cu', points: [[21, -10], [25, -10]] });
  assert.deepEqual(last.edited.ends.map(e => e.touches), [['via'], ['pad J2.1']]);
  assert.deepEqual([last.drc.error_count, last.diff.open_before, last.diff.open_after, last.diff.vias_after], [0, 1, 0, 2]);
  assert.deepEqual(last.edited.new_warnings, []);
  assert.equal((await call('get_copper', { nets: ['N1'] })).target, 'proposal');
  assert.match((await call('inspect_diff')).explanation, /edited by hand/);

  // The board waits for Apply, and everything pending becomes one revision.
  assert.equal(store.current().boardBytes, before.boardBytes);
  const file = text(store.state.proposal.boardBytes);
  assert.ok(file.startsWith(text(before.boardBytes).trimEnd().slice(0, -1).trimEnd()));
  assert.match(file, /\(via \(at 21\.0000 10\.0000\) \(size 0\.9\) \(drill 0\.45\) \(layers "F\.Cu" "B\.Cu"\) \(net 1\)/);
  const uuids = file.match(/(?<=\(uuid ")[^"]+/g);
  assert.equal(new Set(uuids).size, uuids.length);
  await call('apply_proposal', { base_revision: 1, sha256: last.sha256 });
  assert.equal(store.currentRev().label, 'Edited copper on N1');

  const cut = await call('remove_copper', { tracks: [{ net: 'N1', layer: 'B.Cu', from: [21, -10], to: [9, -10] }] });
  assert.match(cut.explanation, /Removed 1 track and 0 vias on N1\. 1 open connection more than before/);
  assert.equal(store.state.selection, null);
  await call('discard_proposal');
  assert.equal(copper(store).tracks.length, 3);
  await call('undo');
  assert.equal(store.current().boardBytes, before.boardBytes);
  await call('redo');
  assert.equal(copper(store).vias.length, 2);
});

test('Refuses wrong calls and shorts, and says what is in the way', async () => {
  const { store, fails, open, call } = browser();
  await open(pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), pad('W1', 15, 10, 2), hole('H1', 5, 4, 1), segment(20, 2, 20, 6, 2));
  const track = more => ({ net: 'N1', layer: 'F.Cu', points: [[5, -10], [25, -10]], ...more });
  await fails('add_track', track(), /would short N1 to pad W1\.1 on \/N2\. Nothing was changed/);
  await fails('add_track', track({ points: [[5, -10], [5, -9.3], [25, -9.3]] }), /is 0\.0\d+ mm from pad W1\.1 on \/N2 and needs more than 0\.2 mm/);
  await fails('add_track', track({ points: [[5, -4], [25, -4]] }), /would short N1 to track on \/N2/);
  await fails('add_track', track({ net: 'n1' }), /Did you mean "N1"/);
  await fails('add_track', track({ net: undefined }), /net must be/);
  await fails('add_track', track({ layer: 'In1.Cu' }), /does not take tracks\. Use "F\.Cu", "B\.Cu"/);
  await fails('add_track', track({ points: [[5, 10], [25, 10]] }), /outside the board, which spans x 0 to 30 and y -20 to 0 mm\. Y points up/);
  await fails('add_track', track({ points: [[5, -10], [25, -40]] }), /\(25, -40\) is outside the board/);
  await fails('add_track', track({ points: [[5, -10], [5, -19.95]] }), /edge/);
  await fails('add_track', track({ points: [[5, -10]] }), /2 to 200/);
  await fails('add_track', track({ points: [[5, -10], [5, -10]] }), /twice in a row/);
  await fails('add_track', track({ points: [[5, -10], ['7', -10]] }), /points must be/);
  await fails('add_track', track({ width_mm: 0 }), /width_mm must be/);
  await fails('add_via', { net: 'N1', at: [15, -10] }, /would short N1 to pad W1\.1/);
  await fails('add_via', { net: 'N1', at: [5, -10] }, /too close to pad J1\.1 on the same net/);
  await fails('add_via', { net: 'N1', at: [5.4, -4] }, /hole too close to the hole in pad H1\.1/);
  await fails('add_via', { net: 'N1', at: [9, -9], diameter_mm: 0.4, drill_mm: 0.4 }, /drill must be smaller/);
  await fails('add_via', { net: 'N1', at: [9] }, /at must be/);
  await fails('remove_copper', {}, /marked/);
  await fails('remove_copper', { nets: ['N1'] }, /No tracks or vias there/);
  await fails('remove_copper', { tracks: [{ net: '/N2', layer: 'F.Cu', from: [20, -2], to: [20, -7] }] }, /There is no track on \/N2 \(F\.Cu\) from \(20, -2\) to \(20, -7\)/);
  await fails('remove_copper', { tracks: 'all' }, /tracks must be a list/);
  await fails('move_copper', { nets: ['/N2'], by: [0, 0] }, /by must be/);
  await fails('move_copper', { nets: ['/N2'], by: [0, 9] }, /outside the board/);
  await fails('get_copper', {}, /Pass nets, area_mm or both/);
  await call('add_via', { net: 'N1', at: [9, -9] });
  await fails('add_via', { net: 'N1', at: [9, -9] }, /already is a via/);
  await fails('add_via', { net: 'N1', at: [9.5, -9] }, /another via on the same net/);
  await call('discard_proposal');

  // The router cannot see arcs, so a track across one would pass DRC.
  await open(pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), '(arc (start 10 5) (mid 15 10) (end 10 15) (width 0.25) (layer "F.Cu") (net 2))');
  await fails('add_track', track(), /curved tracks/);
  assert.equal(store.state.proposal, null);
});

test('Moves copper with what it is connected to', async () => {
  const { store, call, fails, open } = browser();
  const run = [segment(5, 10, 10, 10, 1), segment(10, 10, 20, 10, 1), segment(20, 10, 25, 10, 1)];
  await open(pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), ...run);
  const middle = { tracks: [{ net: 'N1', layer: 'F.Cu', from: [10, -10], to: [20, -10] }] };

  // Neighbours stretch and everything keeps its UUID.
  let r = await call('move_copper', { ...middle, by: [0, 3] });
  assert.deepEqual(lines(store), ['F.Cu 10,-7 20,-7', 'F.Cu 10,-7 5,-10', 'F.Cu 20,-7 25,-10']);
  assert.match(r.explanation, /2 connected tracks were stretched/);
  assert.deepEqual([r.diff.open_after, r.drc.error_count], [0, 0]);
  assert.match(text(store.state.proposal.boardBytes), /\(uuid "s-10-10-20-10"\)/);
  await call('discard_proposal');

  // A pad stays, so a new track joins it. The end can move within the pad without one.
  r = await call('move_copper', { nets: ['N1'], by: [0, 3] });
  assert.match(r.explanation, /2 tracks were added/);
  assert.ok(lines(store).includes('F.Cu 5,-10 5,-7'));
  assert.equal(r.diff.open_after, 0);
  await call('discard_proposal');
  r = await call('move_copper', { nets: ['N1'], by: [0, 0.2] });
  assert.equal(copper(store).tracks.length, 3);
  // Same length and count as before, but still a change.
  assert.deepEqual(r.diff.changed_nets.map(n => n.name), ['N1']);
  await call('discard_proposal');

  // Tracks that meet the middle of a moved track follow it too.
  await open(pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), pad('J3', 15, 17, 1), segment(5, 10, 25, 10, 1), segment(15, 10, 15, 17, 1));
  r = await call('move_copper', { tracks: [{ net: 'N1', layer: 'F.Cu', from: [5, -10], to: [25, -10] }], by: [0, 2] });
  assert.ok(lines(store).includes('F.Cu 15,-17 15,-8'));
  assert.equal(r.diff.open_after, 0);
  await call('discard_proposal');

  // A via carries the tracks on both layers. A marking works as in the viewer.
  await open(pad('J1', 5, 10, 1), hole('H2', 25, 10, 1), segment(5, 10, 15, 10, 1), segment(15, 10, 25, 10, 1, '', 'B.Cu'),
    '(via (at 15 10) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (free yes) (net 1) (uuid "v1"))');
  const marking = copperSelection({ tracks: [], vias: copper(store).vias });
  store.setSelection(marking);
  r = await call('move_copper', { by: [1, 4] });
  assert.deepEqual(lines(store), ['B.Cu 16,-6 25,-10', 'F.Cu 16,-6 5,-10']);
  assert.match(text(store.state.proposal.boardBytes), /\(via \(at 16\.0000 6\.0000\) \(size 0\.8\).*\(free yes\).*\(uuid "v1"\)/);
  assert.equal(r.diff.open_after, 0);
  assert.equal(store.state.selection.vias.length, 1);
  await call('discard_proposal');
  assert.deepEqual(store.state.selection, marking);

  // An unmarked via stays, and one track is enough to join it.
  await call('move_copper', { tracks: [{ net: 'N1', layer: 'F.Cu', from: [5, -10], to: [15, -10] }], by: [0, 3] });
  assert.deepEqual(lines(store), ['B.Cu 15,-10 25,-10', 'F.Cu 15,-10 15,-7', 'F.Cu 15,-7 5,-7', 'F.Cu 5,-10 5,-7']);
  await call('discard_proposal');

  // Locked copper neither moves nor stretches.
  await open(pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), segment(5, 10, 10, 10, 1, ' (locked yes)'), ...run.slice(1));
  await fails('move_copper', { nets: ['N1'], by: [0, 3] }, /locked in KiCad/);
  await call('move_copper', { ...middle, by: [0, 3] });
  assert.ok(lines(store).includes('F.Cu 10,-10 5,-10') && lines(store).includes('F.Cu 10,-10 10,-7'));
  r = await call('remove_copper', { nets: ['N1'] });
  assert.match(r.explanation, /1 locked in KiCad stayed/);
  assert.deepEqual(lines(store), ['F.Cu 10,-10 5,-10']);
});

test('Headless: the same edits give the same file, and errors keep net names', async () => {
  const session = createHeadlessSession();
  const run = async (name, args) => {
    const reply = await session.runTool(name, args);
    return reply.isError ? { error: reply.content[0].text } : JSON.parse(reply.content[0].text);
  };
  const { call, store } = browser();
  const content = small(pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), pad('W1', 15, 10, 2));
  await run('load_board', { filename: 'small.kicad_pcb', content });
  await call('load_board', { filename: 'small.kicad_pcb', content });
  const points = [[5, -10], [5, -7], [25, -7], [25, -10]];
  const args = { net: 'N1', layer: 'F.Cu', points };
  assert.match((await run('add_track', { ...args, points: [points[0], points[3]] })).error, /pad W1\.1 on \/N2/);
  const a = await run('add_track', args);
  assert.equal(a.sha256, (await call('add_track', args)).sha256);
  assert.equal(a.diff.open_after, 0);
  const moved = { by: [0, 1], tracks: [{ net: 'N1', layer: 'F.Cu', from: points[1], to: points[2] }] };
  assert.equal((await run('move_copper', moved)).sha256, (await call('move_copper', moved)).sha256);
  assert.equal((await run('get_copper', { nets: ['/N2'] })).pads.length, 1);
  assert.match((await run('apply_proposal', { base_revision: 1, sha256: a.sha256 })).error, /proposal has changed/);
  await run('apply_proposal', { base_revision: 1 });
  assert.equal((await run('undo')).revision, 1);

  await run('load_board', { demo: 'sonde_xilinx-dsn' });
  assert.match((await run('add_via', { net: 'VCC', at: [0, 0] })).error, /Only KiCad boards/);
  assert.equal(store.state.proposal.engine, 'manual');
  for (const name of ['get_copper', 'add_track', 'add_via', 'move_copper', 'remove_copper']) assert.ok(TOOLS.some(t => t.name === name));
});

test('Sees obstacles the router leaves out, and errors that share a place with old ones', async () => {
  const { store, call, fails, open } = browser();
  const across = { net: 'N1', layer: 'F.Cu', points: [[5, -10], [25, -10]] };
  const ends = [pad('J1', 5, 10, 1), pad('J2', 25, 10, 1)];

  // The drawn line of a custom pad, also when the footprint is turned.
  const custom = (turn, to) => `(footprint "W" (layer "F.Cu") (at 15 7 ${turn}) (property "Reference" "W1" (at 0 0) (layer "F.SilkS"))
    (pad "1" smd custom (at 0 0 ${turn}) (size 1 1) (layers "F.Cu") (net 2 "/N2") (options (clearance outline) (anchor rect))
      (primitives (gr_line (start 0 0) (end ${to}) (width 1.6)))))`;
  for (const [turn, to] of [[0, '0 2.5'], [90, '-2.5 0'], [180, '0 -2.5']]) {
    await open(...ends, custom(turn, to));
    await fails('add_track', across, /would short N1 to pad W1\.1 on \/N2/);
    await call('add_track', { ...across, layer: 'B.Cu' });
    await call('discard_proposal');
  }

  // A cutout, drawn as a rectangle, a circle or loose lines in a footprint.
  const lines = [[-3, -3, 3, -3], [3, -3, 3, 3], [3, 3, -3, 3], [-3, 3, -3, -3]]
    .map(([a, b, c, d]) => `(fp_line (start ${a} ${b}) (end ${c} ${d}) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts"))`).join('');
  for (const cutout of [
    '(gr_rect (start 12 7) (end 18 13) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))',
    '(gr_circle (center 15 10) (end 18 10) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))',
    `(footprint "S" (layer "F.Cu") (at 15 10) (property "Reference" "S1" (at 0 0) (layer "F.SilkS")) ${lines})`,
  ]) {
    await open(...ends, cutout);
    await fails('add_track', across, /crosses a cutout/);
    await fails('add_via', { net: 'N1', at: [15, -10] }, /crosses a cutout/);
    await call('add_track', { ...across, points: [[5, -10], [5, -5], [25, -5], [25, -10]] });
    await call('discard_proposal');
  }

  // A round board is no cutout, and neither is an arc in its outline.
  const round = body => small(...ends).replace(/\(gr_rect[^\n]*/, body);
  const edge = '(stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts"))';
  for (const body of [
    `(gr_circle (center 15 10) (end 95 10) ${edge}`,
    `(gr_arc (start 15 -70) (mid 95 10) (end 15 90) ${edge} (gr_line (start 15 90) (end -5 90) ${edge} (gr_line (start -5 90) (end -5 -70) ${edge} (gr_line (start -5 -70) (end 15 -70) ${edge}`,
  ]) {
    await call('load_board', { filename: 'round.kicad_pcb', content: round(body) });
    await call('add_track', across);
    await call('discard_proposal');
  }

  // An old clearance error does not hide a new short in the same place, nor stop a sound edit beside it.
  await open(...ends, pad('W1', 6, 9.3, 2), pad('W2', 15, 5, 2), segment(5, 10, 25, 10, 1));
  assert.ok(store.current().drc.error_count > 0);
  await fails('add_track', { net: 'N1', layer: 'F.Cu', points: [[15, -4], [15, -16]] }, /would short N1 to pad W2\.1/);
  await call('add_track', { net: 'N1', layer: 'F.Cu', points: [[25, -10], [25, -15]] });
  await call('discard_proposal');
});

test('Moving keeps through pads, junctions and single copies', async () => {
  const { store, call, fails, open } = browser();
  const ends = [pad('J1', 5, 10, 1), pad('J2', 25, 10, 1)];

  // Both layers meet at a through pad that stays.
  await open(pad('J1', 5, 10, 1), hole('H1', 15, 10, 1), hole('H2', 25, 10, 1), segment(5, 10, 15, 10, 1), segment(15, 10, 25, 10, 1, '', 'B.Cu'));
  let r = await call('move_copper', { nets: ['N1'], by: [0, 3] });
  assert.deepEqual([r.diff.open_before, r.diff.open_after], [0, 0]);
  await call('discard_proposal');

  // The neighbour has a branch in its middle, so it stays and a new track joins them.
  await open(...ends, pad('J3', 10, 16, 1), segment(5, 10, 15, 10, 1), segment(15, 10, 25, 10, 1), segment(10, 10, 10, 16, 1));
  r = await call('move_copper', { tracks: [{ net: 'N1', layer: 'F.Cu', from: [15, -10], to: [25, -10] }], by: [0, 4] });
  assert.deepEqual([r.diff.open_before, r.diff.open_after], [0, 0]);
  assert.ok(lines(store).includes('F.Cu 15,-10 5,-10'));
  await call('discard_proposal');

  // Nothing may end up exactly on top of its own net.
  const via = (x, y) => `(via (at ${x} ${y}) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1) (uuid "v-${x}-${y}"))`;
  await open(...ends, via(5, 5), via(10, 5), segment(5, 14, 10, 14, 1), segment(5, 16, 10, 16, 1));
  await fails('move_copper', { vias: [{ net: 'N1', at: [5, -5] }], by: [5, 0] }, /exactly on another via/);
  await fails('move_copper', { tracks: [{ net: 'N1', layer: 'F.Cu', from: [5, -14], to: [10, -14] }], by: [0, -2] }, /exactly on another track/);
});

test('Unknown arguments, empty lists and project minimums are refused, and areas count copper width', async () => {
  const { call, fails, open } = browser();
  await open(pad('J1', 5, 10, 1), pad('J2', 25, 10, 1), segment(5, 10, 25, 10, 1).replace('0.25', '2'), segment(5, 15, 25, 15, 1, '', 'B.Cu'));
  await fails('remove_copper', { nets: ['N1'], layer: 'XX.Cu' }, /no argument "layer"/);
  await fails('remove_copper', { nets: [], area_mm: [0, -20, 30, 0] }, /nets is empty/);
  await fails('remove_copper', { tracks: [] }, /are empty/);
  await fails('get_copper', { nets: [], area_mm: [0, -20, 30, 0] }, /nets is empty/);
  await fails('reroute_selection', { nets: [] }, /nets is empty/);
  assert.equal((await call('get_copper', { area_mm: [14, -9.6, 16, -9.2] })).tracks.length, 1);
  assert.equal((await call('get_copper', { area_mm: [14, -8.9, 16, -8.5] })).tracks.length, 0);

  const project = JSON.stringify({ board: { design_settings: { rules: { min_track_width: 0.4, min_via_diameter: 1, min_through_hole_diameter: 0.45 } } } });
  await call('load_board', { filename: 'small.kicad_pcb', content: small(pad('J1', 5, 5, 1), pad('J2', 25, 5, 1)), pro_content: project });
  assert.deepEqual((await call('get_copper', { nets: ['N1'] })).project_minimum, { track_width_mm: 0.4, via_diameter_mm: 1, via_drill_mm: 0.45 });
  await fails('add_track', { net: 'N1', layer: 'B.Cu', points: [[5, -5], [9, -5]], width_mm: 0.15 }, /below the 0\.4 mm minimum/);
  await fails('add_via', { net: 'N1', at: [9, -5], diameter_mm: 0.6, drill_mm: 0.5 }, /below the 1 mm minimum/);
  await fails('add_via', { net: 'N1', at: [9, -5], diameter_mm: 1, drill_mm: 0.3 }, /below the 0\.45 mm minimum/);
});
