// SPDX-License-Identifier: GPL-3.0-only
// The fabrication files against the board file: every hole, slot, cutout and arc.
// fab-holes and fab-kicad5 were compared pixel by pixel with KiCad 9.0.9's own plot in gerbv.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { exportFabNative, inspectNative, loadDemoFiles } from '../native-router.js';
import { readBoard } from '../../src/doc/dfm.js';
import { summarizeDrills } from '../../src/doc/drills.js';
import { buildSolids } from '../../src/doc/stl.js';

const fixture = name => ({
  filename: `${name}.kicad_pcb`, boardBytes: fs.readFileSync(new URL(`fixtures/${name}.kicad_pcb`, import.meta.url)), proBytes: null,
});
const synthetic = body => ({
  filename: 'x.kicad_pcb', proBytes: null,
  boardBytes: Buffer.from(`(kicad_pcb (version 20240108) (generator "test") (general (thickness 1.6))
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "") (net 1 "A") ${body})`),
});

function readExcellon(text) {
  const sizes = {}, holes = [];
  let tool = null;
  for (const line of text.split('\n')) {
    const size = /^(T\d+)C([\d.]+)$/.exec(line), hit = /^X(\S+?)Y([^G]+)(?:G85X(\S+?)Y(\S+))?$/.exec(line);
    if (size) sizes[size[1]] = +size[2];
    else if (/^T\d+$/.test(line)) tool = line;
    else if (hit) {
      const [x, y, x2 = x, y2 = y] = hit.slice(1).map(v => (v === undefined ? v : +v));
      holes.push({ x: (x + x2) / 2, y: (y + y2) / 2, d: sizes[tool], long: Math.hypot(x2 - x, y2 - y) + sizes[tool], turn: Math.atan2(y2 - y, x2 - x) });
    }
  }
  return { holes, plated: /TF\.FileFunction,Plated/.test(text), kind: /TF\.FileFunction,(.*)/.exec(text)[1] };
}

/** The lowest and highest corner the pen passes, and how many closed shapes it draws. */
function readOutline(text) {
  let [x, y, mode] = [0, 0, 'G01'];
  const xs = [], ys = [], home = new Map(), uses = new Map();
  const root = p => (home.get(p) === p ? p : root(home.get(p)));
  const touch = (...at) => {
    const p = at.map(v => v.toFixed(4)).join();
    if (!home.has(p)) home.set(p, p);
    uses.set(p, (uses.get(p) ?? 0) + 1);
    return p;
  };
  for (const line of text.split('\n')) {
    if (/^G0[123]\*$/.test(line)) mode = line.slice(0, 3);
    const to = /^X(-?\d+)Y(-?\d+)(?:I(-?\d+)J(-?\d+))?D0([12])\*$/.exec(line);
    if (!to) continue;
    const [nx, ny, i, j] = to.slice(1, 5).map(v => Number(v ?? 0) / 1e6);
    if (to[5] === '1') {
      if (mode !== 'G01') {
        const [cx, cy, r] = [x + i, y + j, Math.hypot(i, j)];
        assert.ok(Math.abs(Math.hypot(nx - cx, ny - cy) - r) < 2e-5, 'both ends lie on the arc');
        const a0 = Math.atan2(y - cy, x - cx), turn = 2 * Math.PI, ccw = mode === 'G03';
        const along = a => (((ccw ? a - a0 : a0 - a) % turn) + turn) % turn;
        const sweep = along(Math.atan2(ny - cy, nx - cx)) || turn;
        for (const q of [0, 1, 2, 3]) if (along(q * Math.PI / 2) < sweep) { xs.push(cx + r * Math.cos(q * Math.PI / 2)); ys.push(cy + r * Math.sin(q * Math.PI / 2)); }
      }
      home.set(root(touch(x, y)), root(touch(nx, ny)));
    }
    [x, y] = [nx, ny];
    xs.push(x); ys.push(y);
  }
  assert.ok([...uses.values()].every(n => n === 2), 'every line meets the next one');
  const loops = [...home].filter(([p, q]) => p === q).length;
  return { box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], loops };
}

async function exported(files) {
  const [{ manifest, files: out }, { inspect }] = await Promise.all([exportFabNative(files), inspectNative(files)]);
  const text = end => out.find(f => f.name.endsWith(end))?.text;
  return { manifest, text, drills: out.filter(f => f.name.endsWith('.drl')).map(f => ({ name: f.name, ...readExcellon(f.text) })), board: { ...files, inspect } };
}

test('Excellon, Drills and the DFM check see the same holes, and the outline Gerber the same board', async () => {
  for (const files of [...['ecc83', 'sonde_xilinx', 'pic_programmer'].map(loadDemoFiles), fixture('fab-holes'), fixture('fab-kicad5')]) {
    const { manifest, text, drills, board } = await exported(files);
    const line = (d, long, plated, x, y) => [d.toFixed(3), long.toFixed(3), plated, x.toFixed(2), y.toFixed(2)].join(' ');
    const drilled = drills.flatMap(f => f.holes.map(h => line(h.d, h.long, f.plated, h.x, h.y))).sort();
    const summary = summarizeDrills(board);
    const listed = summary.groups.flatMap(g => g.holes.map(h => line(g.diameter_mm, g.slot_length_mm ?? g.diameter_mm, g.plated, h.x_mm, h.y_mm))).sort();
    assert.deepEqual(drilled, listed, files.filename);
    assert.equal(manifest.total_holes, summary.total_holes);
    assert.equal(manifest.unplated_holes, summary.groups.filter(g => !g.plated).reduce((n, g) => n + g.count, 0));
    assert.equal(manifest.slots, summary.by_type.Slot);

    const read = readBoard(board), outline = readOutline(text('Edge_Cuts.gm1'));
    assert.equal(read.missing.outline, undefined, files.filename);
    outline.box.forEach((v, i) => assert.ok(Math.abs(v - read.outline[i]) < 0.002, `${files.filename}: ${outline.box} is not ${read.outline}`));
    assert.ok(Math.abs(manifest.width_mm - (outline.box[2] - outline.box[0])) < 1e-3);
    assert.equal(outline.loops, read.loops.length, `${files.filename}: every cutout is drawn`);
    // The router and its DRC use the same contour, in short straight pieces.
    const b = board.inspect.bounds_mm;
    [b.min_x, b.min_y, b.max_x, b.max_y].forEach((v, i) => assert.ok(Math.abs(v - read.outline[i]) < 0.05, files.filename));
  }
});

test('slots, unplated holes and blind vias get the right file, width and direction', async () => {
  const { manifest, text, drills } = await exported(fixture('fab-holes'));
  assert.deepEqual(drills.map(f => [f.name.slice(10), f.kind, f.holes.length]).sort(), [
    ['L1-L2.drl', 'Plated,1,2,Blind', 1], ['L2-L3.drl', 'Plated,2,3,Buried', 1], ['L3-L4.drl', 'Plated,3,4,Blind', 1],
    ['NPTH.drl', 'NonPlated,1,4,NPTH', 3], ['PTH.drl', 'Plated,1,4,PTH', 7],
  ]);
  // A 1 × 2.4 mm slot in a pad turned 30 degrees: its long side points 60 degrees below the X axis.
  const slot = drills.find(f => f.name.endsWith('-PTH.drl')).holes.find(h => Math.abs(h.long - 2.4) < 1e-3);
  assert.equal(slot.d, 1);
  assert.ok(Math.abs(slot.turn + Math.PI / 3) < 1e-3);
  assert.deepEqual([manifest.total_holes, manifest.unplated_holes, manifest.slots], [13, 3, 3]);
  assert.deepEqual(manifest.drill_tools.find(t => t.file.endsWith('-NPTH.drl') && t.diameter_mm === 3.2), { file: 'fab-holes-NPTH.drl', tool: 'T3', diameter_mm: 3.2, plated: false, hits: 1, slots: 0 });
  assert.equal((text('Edge_Cuts.gm1').match(/^G0[23]\*$/gm)).length, 6, 'arcs and circles stay curves');
});

test('an outline that is missing or cannot be exported is never made up', async () => {
  const none = await exported(synthetic('(via (at 10 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))'));
  assert.doesNotMatch(none.text('Edge_Cuts.gm1'), /D0[123]\*/);
  assert.deepEqual([none.manifest.width_mm, none.manifest.height_mm], [0, 0]);
  assert.ok(none.manifest.notes.some(n => /no outline on Edge\.Cuts/.test(n)));
  const text = await exported(synthetic('(gr_rect (start 0 0) (end 20 10) (layer "Edge.Cuts") (width 0.1)) (gr_text "V-CUT" (at 5 5) (layer "Edge.Cuts") (effects (font (size 1 1))))'));
  assert.ok(text.manifest.notes.some(n => /Text or another object on Edge\.Cuts/.test(n)));
});

const frame = '(gr_rect (start 0 0) (end 40 30) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts"))';
const bare = (shape, size, drill, more = '') => `(footprint "T:N" (layer "F.Cu") (at 20 15)
  (pad "" np_thru_hole ${shape} (at 0 0) (size ${size}) (drill ${drill}) (layers "*.Cu" "*.Mask") ${more}))`;

/** The filled regions of a Gerber layer as rings. */
const regions = text => [...text.matchAll(/G36\*\n([\s\S]*?)G37\*/g)].map(m => [...m[1].matchAll(/X(-?\d+)Y(-?\d+)D/g)].map(p => [p[1] / 1e6, p[2] / 1e6]));
const reach = ring => Math.max(...ring.map(([x, y]) => Math.hypot(x - 20, y + 15)));

test('copper around an unplated hole keeps its own shape on every layer', async () => {
  const round = await exported(synthetic(frame + bare('roundrect', '10 10', 3, '(roundrect_rratio 0.4)')));
  const [ring] = regions(round.text('F_Cu.gtl'));
  // Along the diagonal the rounded corner ends at 1.414 + 4 mm. The router's octagon goes further.
  assert.ok(Math.abs(reach(ring) - (Math.SQRT2 + 4)) < 0.01);
  assert.ok(Math.abs(Math.max(...regions(round.text('F_Mask.gts'))[0].map(p => p[0])) - 25.05) < 1e-6);
  const plated = await exported(synthetic(frame + bare('roundrect', '10 10', 3, '(roundrect_rratio 0.4) (net 1 "A")').replace('np_thru_hole', 'thru_hole')));
  for (const layer of ['F_Cu.gtl', 'B_Cu.gbl']) assert.ok(Math.abs(reach(regions(plated.text(layer))[0]) - (Math.SQRT2 + 4)) < 0.01);
  // The same for a surface-mount pad, which has no drill, and only on the mask layers it names.
  const smd = body => exported(synthetic(`${frame}(footprint "T:S" (layer "F.Cu") (at 20 15) (pad "1" ${body} (net 1 "A")))`));
  const flat = await smd('smd roundrect (at 0 0) (size 10 10) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.4)');
  assert.ok(Math.abs(reach(regions(flat.text('F_Cu.gtl'))[0]) - (Math.SQRT2 + 4)) < 0.01);
  const front = await smd('thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "F&B.Cu" "F.Mask")');
  assert.deepEqual(['F_Cu.gtl', 'B_Cu.gbl', 'F_Mask.gts', 'B_Mask.gbs'].map(l => /D03\*/.test(front.text(l))), [true, true, true, false]);
  const stack = await exported(synthetic(frame + bare('circle', '6 6', 2, '(padstack (mode front_inner_back) (layer "Inner" (shape circle) (size 3 3)) (layer "B.Cu" (shape circle) (size 3 3)))')));
  assert.deepEqual(['F_Cu.gtl', 'B_Cu.gbl'].map(l => reach(regions(stack.text(l))[0]).toFixed(3)), ['3.000', '1.500']);
  // A round hole as wide as the pad removes a circle but leaves the corners of a square.
  assert.equal(regions((await exported(synthetic(frame + bare('circle', '3 3', 3)))).text('F_Cu.gtl')).length, 0);
  assert.equal(regions((await exported(synthetic(frame + bare('rect', '3 3', 3)))).text('F_Cu.gtl')).length, 1);
  // KiCad gives a padstack layer its own offset, or none.
  const moved = await exported(synthetic(frame + bare('circle', '6 6', '2 (offset 1 0)', '(padstack (mode front_inner_back) (layer "B.Cu" (shape circle) (size 3 3)))')));
  assert.deepEqual(['F_Cu.gtl', 'B_Cu.gbl'].map(l => Math.max(...regions(moved.text(l))[0].map(p => p[0])).toFixed(3)), ['24.000', '21.500']);
  const odd = await exported(synthetic(frame + bare('trapezoid', '3 3', 1, '(rect_delta 0 1)')));
  assert.ok(odd.manifest.notes.some(n => /unplated pads have a shape that cannot be exported/.test(n)));
});

test('vias take their drill from the net class, their size from the padstack, and never a made-up span', async () => {
  const old = await exported({
    filename: 'x.kicad_pcb', proBytes: null,
    boardBytes: Buffer.from(`(kicad_pcb (version 20171130) (host pcbnew 5.1.12) (general (thickness 1.6))
      (layers (0 F.Cu signal) (1 In1.Cu signal) (2 In2.Cu signal) (31 B.Cu signal) (44 Edge.Cuts user)) (net 0 "") (net 1 A) (net 2 B)
      (net_class Default "" (via_dia 0.8) (via_drill 0.4) (uvia_dia 0.3) (uvia_drill 0.1) (add_net A))
      (net_class Fat "" (via_dia 1.2) (via_drill 0.7) (uvia_dia 0.4) (uvia_drill 0.15) (add_net B))
      (gr_line (start 0 0) (end 40 0) (layer Edge.Cuts) (width 0.1)) (gr_line (start 40 0) (end 40 30) (layer Edge.Cuts) (width 0.1))
      (gr_line (start 40 30) (end 0 30) (layer Edge.Cuts) (width 0.1)) (gr_line (start 0 30) (end 0 0) (layer Edge.Cuts) (width 0.1))
      (gr_arc (start 30 20) (end 33 20) (angle 360) (layer Edge.Cuts) (width 0.1))
      (via micro (at 5 5) (size 0.3) (layers F.Cu In1.Cu) (net 1)) (via (at 10 5) (size 0.8) (layers F.Cu B.Cu) (net 1)) (via (at 15 5) (size 1.2) (layers F.Cu B.Cu) (net 2)))`),
  });
  assert.deepEqual(old.drills.map(f => [f.name, f.holes.map(h => h.d)]), [['x-PTH.drl', [0.4, 0.7]], ['x-L1-L2.drl', [0.1]]]);
  assert.deepEqual(summarizeDrills(old.board).groups.map(g => g.diameter_mm), [0.1, 0.4, 0.7]);
  assert.equal(readBoard(old.board).loops.length, 2, 'a full turn is a cutout');
  assert.equal(readBoard(old.board).missing.drill, undefined);
  const mesh = buildSolids({ ...old.board, includeComponents: false });
  assert.ok(mesh, 'the STL reads the same sizes');
  assert.equal(readBoard(old.board).missing.outline, undefined);

  const four = body => ({ ...synthetic(''), boardBytes: Buffer.from(`(kicad_pcb (version 20241229) (generator "test") (general (thickness 1.6))
    (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) (net 0 "") (net 1 "A") ${frame} ${body})`) });
  const stack = await exported(four('(via blind (at 10 10) (size 0.6) (drill 0.3) (layers "F.Cu" "In1.Cu") (padstack (mode front_inner_back) (layer "Inner" (size 1.4)) (layer "B.Cu" (size 0.6))) (net 1))'));
  assert.match(stack.text('F_Cu.gtl'), /C,0\.600000\*/);
  assert.match(stack.text('In1_Cu.g2'), /C,1\.400000\*/);
  await assert.rejects(exportFabNative(four('(via blind (at 10 10) (size 0.6) (drill 0.3) (layers "F.Cu" "In3.Cu") (net 1))')), /not two copper layers/);
  await assert.rejects(exportFabNative(four('(via micro (at 10 10) (size 0.3) (drill 0.1) (net 1))')), /not two copper layers/);
});

test('vias that almost touch keep their own drills, and rounded corners count everywhere', async () => {
  const via = (x, y, d) => `(via (at ${x} ${y}) (size 0.6) (drill ${d}) (layers "F.Cu" "B.Cu") (net 1))`;
  const { board, text, manifest } = await exported(synthetic(`(gr_rect (start 0 0) (end 40 30) (radius 10) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts")) ${via(10, 10, 0.254)} ${via('12.00049', 10, 0.255)}`));
  assert.deepEqual(summarizeDrills(board).groups.map(g => g.diameter_mm), [0.254, 0.255]);
  assert.equal(text('Edge_Cuts.gm1').match(/^G0[23]\*$/gm).length, 4);
  const { contour, missing } = readBoard(board);
  assert.equal(missing.outline, undefined);
  assert.ok(Math.abs(Math.min(...contour.map(([x, y]) => Math.hypot(x, y))) - 10 * (Math.SQRT2 - 1)) < 0.01);
  assert.ok(manifest.notes.every(n => !/backdrill|default/.test(n)));
  const post = await exported(synthetic(frame + bare('circle', '3 3', 3, '(front_post_machining counterbore (size 6) (depth 1))')));
  assert.ok(post.manifest.notes.some(n => /counterbores/.test(n)));
});

test('the router and its DRC see the copper of each layer and close to the real curve', async () => {
  const inspectText = body => inspectNative(synthetic(`(net 2 "B") ${body}`));
  const track = layer => `(segment (start 5 10.8) (end 15 10.8) (width 0.2) (layer "${layer}") (net 1))`;
  const via = '(via (at 10 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (padstack (mode front_inner_back) (layer "B.Cu" (size 2))) (net 2))';
  const pad = '(footprint "T:P" (layer "F.Cu") (at 10 10) (pad "1" thru_hole circle (at 0 0) (size 0.6 0.6) (drill 0.3) (layers "*.Cu") (net 2 "B") (padstack (mode front_inner_back) (layer "B.Cu" (shape circle) (size 2 2)))))';
  for (const land of [via, pad, pad.replace('"1" thru_hole', '"" np_thru_hole').replace('(net 2 "B")', '')]) {
    const [front, back] = await Promise.all(['F.Cu', 'B.Cu'].map(l => inspectText(frame + land + track(l))));
    const hits = r => r.drc.issues.filter(i => i.severity !== 'warning' && !/unconnected/.test(i.code)).length;
    assert.equal(hits(front), 0, land);
    assert.ok(hits(back) > 0, land);
  }
  const shifted = await inspectText(`${frame}(footprint "T:P" (layer "F.Cu") (at 10 10) (pad "" np_thru_hole circle (at 0 0) (size 1 1) (drill 1) (layers "*.Cu")
    (padstack (mode front_inner_back) (layer "B.Cu" (shape circle) (size 6 6) (offset 0 1.5)))))
    (segment (start 5 14.2) (end 15 14.2) (width 0.2) (layer "B.Cu") (net 1))`);
  assert.ok(shifted.drc.issues.some(i => i.severity !== 'warning' && !/unconnected/.test(i.code)));
  const corner = await inspectText(`${frame}(footprint "T:P" (layer "F.Cu") (at 10 10) (pad "" np_thru_hole rect (at 0 0) (size 6 6) (drill 1) (layers "*.Cu")))
    (segment (start 12.8 12.8) (end 18 18) (width 0.2) (layer "B.Cu") (net 1))`);
  assert.ok(corner.drc.issues.some(i => i.severity !== 'warning' && !/unconnected/.test(i.code)));
  // Sixteen pieces used to miss this 100 mm arc by half a millimetre.
  const arc = await inspectText('(gr_arc (start 0 0) (mid 100 100) (end 200 0) (stroke (width 0.1) (type default)) (layer "Edge.Cuts")) (gr_line (start 200 0) (end 0 0) (stroke (width 0.1) (type default)) (layer "Edge.Cuts"))');
  const pts = arc.inspect.outline_mm.filter(p => Math.abs(p[1]) > 0.01);
  pts.slice(1).forEach((p, i) => assert.ok(100 - Math.hypot((p[0] + pts[i][0]) / 2 - 100, (p[1] + pts[i][1]) / 2) < 0.02));
});
