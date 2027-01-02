// SPDX-License-Identifier: GPL-3.0-only
// The fabrication files against the board file: every hole, slot, cutout and arc.
// fab-holes, fab-kicad5, fab-mask, fab-unused and fab-text were compared pixel by pixel with KiCad 9.0.9's own plot in gerbv.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { exportFabNative, inspectNative, loadDemoFiles } from '../native-router.js';
import { readBoard } from '../../src/doc/dfm.js';
import { summarizeDrills } from '../../src/doc/drills.js';
import { buildSolids } from '../../src/doc/stl.js';
import { exportFabWasm } from '../../src/router/wasi.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { createZigbeeProject } from '../../src/eda/project.js';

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
  for (const files of [...['ecc83', 'sonde_xilinx', 'pic_programmer'].map(loadDemoFiles), fixture('fab-holes'), fixture('fab-kicad5'), fixture('fab-mask'), fixture('fab-unused')]) {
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
  assert.ok(Math.abs(Math.max(...regions(round.text('F_Mask.gts'))[0].map(p => p[0])) - 25) < 1e-6);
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
  const odd = await exported(synthetic(frame + bare('hexagon', '3 3', 1)));
  assert.ok(odd.manifest.notes.some(n => /pads have a shape that cannot be exported/.test(n)));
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

/** How far the mask opens from X 20, Y -15 to the right, with a rounded line's own width. */
const opens = async (body, layer = 'F_Mask.gts') => {
  const { text, manifest } = await exported(body);
  const sizes = Object.fromEntries([...text(layer).matchAll(/%ADD(\d+)[CRO],([\d.]+)/g)].map(m => [m[1], +m[2]]));
  let [pen, far, fill] = [0, 0, false];
  for (const line of text(layer).split('\n')) {
    if (/^G3[67]\*/.test(line)) fill = line.startsWith('G36');
    pen = sizes[/^D(\d+)\*$/.exec(line)?.[1]] ?? pen;
    const at = /^X(-?\d+)Y-?\d+D0[123]\*$/.exec(line);
    if (at) far = Math.max(far, at[1] / 1e6 - 20 + (fill ? 0 : pen / 2));
  }
  return { far: +far.toFixed(3), notes: manifest.notes.slice(4), text };
};
const masked = ({ version = 20241229, board = '(pad_to_mask_clearance 0.08)', foot = '', pad = '', shape = 'circle', more = '', layers = '"F.Cu" "F.Mask"', extra = '' }) => {
  const files = synthetic(`(setup ${board}) ${frame} ${extra} (footprint "T:M" (layer "F.Cu") (at 20 15) ${foot} (pad "1" smd ${shape} (at 0 0) (size 2 2) (layers ${layers}) (net 1 "A") ${pad} ${more}))`);
  return { ...files, boardBytes: Buffer.from(String(files.boardBytes).replace('20240108', version)) };
};

test('the solder mask margin comes from the pad, then the footprint, then the board', async () => {
  const [foot, pad] = ['(solder_mask_margin 0.2)', '(solder_mask_margin 0.03)'];
  const zero = '(solder_mask_margin 0)';
  for (const [options, far] of [
    [{}, 1.08], [{ foot }, 1.2], [{ foot, pad }, 1.03], [{ pad }, 1.03], [{ board: '' }, 1],
    // Zero is a margin of its own in KiCad 9, and no margin in older files.
    [{ foot, pad: zero }, 1], [{ foot: zero }, 1], [{ version: 20240108, foot, pad: zero }, 1.2], [{ version: 20171130, foot: zero, pad: zero }, 1.08],
    [{ pad: '(solder_mask_margin -0.15)' }, 0.85], [{ pad: '(solder_mask_margin -3)' }, 0],
    // A pad on the mask alone is the opening itself.
    [{ layers: '"F.Mask"', pad }, 1],
    [{ shape: 'rect' }, 1.08], [{ shape: 'roundrect', more: '(roundrect_rratio 0.25)' }, 1.08],
    [{ shape: 'roundrect', more: '(roundrect_rratio 0.2) (chamfer_ratio 0.3) (chamfer top_left)' }, 1.08],
    [{ shape: 'trapezoid', more: '(rect_delta 0 0.6)' }, 1.38],
    [{ shape: 'custom', more: '(options (clearance outline) (anchor circle)) (primitives (gr_line (start 0 0) (end 3 0) (width 0.4)))' }, 3.28],
  ]) {
    const { far: got, notes } = await opens(masked(options));
    assert.equal(got, far, JSON.stringify(options));
    assert.deepEqual(notes, [], JSON.stringify(options));
  }
});

test('cut corners and custom pads have their own copper', async () => {
  const cut = regions((await exported(masked({ shape: 'roundrect', more: '(roundrect_rratio 0) (chamfer_ratio 0.25) (chamfer top_left)' }))).text('F_Cu.gtl'));
  assert.deepEqual([...new Set(cut[0].map(([x, y]) => [x - 20, y + 15].map(v => +v.toFixed(3)).join()))].sort(), ['-0.5,1', '-1,-1', '-1,0.5', '1,-1', '1,1']);
  const copper = await opens(masked({ shape: 'custom', more: '(options (anchor rect)) (primitives (gr_poly (pts (xy 0 0) (xy 3 0) (xy 3 1)) (width 0.2) (fill yes)))' }), 'F_Cu.gtl');
  assert.equal(copper.far, 3.1);

  // KiCad 9.0.9 gives the back of these padstacks no cut corner, no slant, and both lines.
  const back = async (front, own) => {
    const { text } = await exported(masked({ layers: '"*.Cu" "*.Mask"', shape: front[0], more: `${front[1]} (padstack (mode front_inner_back) (layer "B.Cu" ${own}))` }));
    return text('B_Cu.gbl');
  };
  const corner = ([ring]) => Math.max(...ring.map(([x, y]) => (20 - x) + (y + 15)));
  const round = await back(['roundrect', '(roundrect_rratio 0.1) (chamfer_ratio 0.45) (chamfer top_left)'], '(shape roundrect) (size 2 2) (roundrect_rratio 0.1)');
  assert.ok(Math.abs(corner(regions(round)) - (2 - 0.2 * (2 - Math.SQRT2))) < 0.002);
  const flat = await back(['trapezoid', '(rect_delta 0 1)'], '(shape trapezoid) (size 2 2)');
  assert.deepEqual([...new Set(regions(flat)[0].map(p => p[0]))].sort(), [19, 21]);
  const both = await back(['custom', '(options (anchor rect)) (primitives (gr_line (start 0 0) (end 3 0) (width 0.2)))'], '(shape custom) (size 2 2) (options (anchor rect)) (primitives (gr_line (start 0 0) (end 0 3) (width 0.2)))');
  assert.match(both, /X23000000Y-15000000D01/);
  assert.match(both, /X20000000Y-18000000D01/);
  // Without a ratio of its own a rounded corner is a quarter, and any cut rectangle has it.
  for (const shape of ['rect', 'roundrect']) {
    const text = (await exported(masked({ shape, more: '(chamfer_ratio 0.3) (chamfer top_left)' }))).text('F_Mask.gts');
    assert.ok(Math.abs(corner(regions(text)) - 1.4) < 0.001, shape);
  }
});

test('mask openings the files leave out are named in the manifest', async () => {
  const via = (more = '') => `(via (at 10 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") ${more} (net 1))`;
  const other = /only open over pads/;
  for (const [options, note] of [
    [{ extra: via() }, null], [{ extra: via('(tenting front)') }, other], [{ extra: via('(tenting (front no) (back yes))') }, other],
    [{ board: '(tenting none)', extra: via() }, other], [{ board: '(tenting none)', extra: via('(tenting front back)') }, null],
    [{ board: '(pcbplotparams (viasonmask true))', extra: via() }, other], [{ board: '(pcbplotparams (viasonmask no))', extra: via() }, null],
    [{ extra: '(gr_text "BARE" (at 5 5) (layer "B.Mask"))' }, other],
    [{ extra: '(segment (start 5 5) (end 9 5) (width 0.3) (layers "F.Cu" "F.Mask") (net 1))' }, other],
    [{ extra: '(table (column_count 1) (layer "F.Mask") (cells))' }, other],
    [{ extra: '(image (at 5 5) (layer "F.Mask"))' }, null],
    [{ more: ') (fp_text user "hide" (at 0 0) (layer "F.Mask")' }, other],
    [{ more: ') (fp_text user "A" (at 0 0) (layer "F.Mask") hide' }, null],
    [{ foot: '(private_layers "F.Mask")', more: ') (fp_line (start 0 0) (end 1 0) (width 0.1) (layer "F.Mask")' }, null],
    [{ board: '(solder_mask_min_width 0.25)' }, /at least 0\.25 mm wide/],
    [{ shape: 'trapezoid', more: '(rect_delta 0 0.6)', pad: '(solder_mask_margin -0.1)' }, /negative solder mask margin/],
  ]) {
    const notes = (await opens(masked(options))).notes;
    assert.equal(notes.length, note ? 1 : 0, JSON.stringify([options, notes]));
    if (note) assert.match(notes[0], note);
  }
});

const LAYERS = ['F_Cu.gtl', 'In1_Cu.g2', 'In2_Cu.g3', 'B_Cu.gbl'];
/** The layers, 1 to 4, with a round land `size` mm wide at X 10, Y 10. */
const landed = async (body, size) => {
  const { text, manifest } = await exported({
    filename: 'x.kicad_pcb', proBytes: null,
    boardBytes: Buffer.from(`(kicad_pcb (version 20241229) (generator "test") (general (thickness 1.6))
      (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) (net 0 "") (net 1 "A") (net 2 "B") ${frame} ${body})`),
  });
  const on = LAYERS.map((l, i) => {
    const code = new RegExp(`%ADD(\\d+)C,${size.toFixed(6)}\\*%`).exec(text(l))?.[1];
    return code && new RegExp(`^D${code}\\*\\nX10000000Y-10000000D03`, 'm').test(text(l)) ? i + 1 : '';
  }).join('');
  const says = words => manifest.notes.some(n => words.test(n));
  return { on, text, noted: says(/remove unused layers/), loose: says(/reach only the land/) };
};
const [ALL, ENDS] = ['(remove_unused_layers yes) (keep_end_layers no)', '(remove_unused_layers yes) (keep_end_layers yes)'];

test('pads and vias that remove unused layers have copper only where KiCad gives them some', async () => {
  const track = (layer, x = 10, net = 1) => `(segment (start ${x} 10) (end ${x} 20) (width 0.2) (layer "${layer}") (net ${net}))`;
  const pad = (settings, more = '') => `(footprint "T:P" (layer "F.Cu") (at 10 10) (pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu" "*.Mask") ${settings} (net 1 "A")) ${more})`;
  const via = (settings, kind = '', layers = '"F.Cu" "B.Cu"') => `(via ${kind} (at 10 10) (size 2) (drill 1) (layers ${layers}) ${settings} (net 1))`;
  const beside = (x, size, net = 1) => `(pad "2" thru_hole circle (at ${x} 0) (size ${size} ${size}) (drill 0.5) (layers "*.Cu") (net ${net} "X"))`;
  for (const [body, on] of [
    [pad(''), '1234'], [pad('(remove_unused_layers no)'), '1234'], [pad(ALL), ''], [pad(ENDS), '14'], [via(ALL), ''], [via(ENDS), '14'],
    // KiCad 7 writes the settings without yes.
    [via('(remove_unused_layers) (keep_end_layers)'), '14'], [via('(remove_unused_layers)'), ''],
    [pad(ENDS) + track('In1.Cu'), '124'], [pad(ALL) + track('In2.Cu'), '3'], [via(ALL) + track('F.Cu') + track('In2.Cu'), '13'],
    [via(ENDS, 'blind', '"In1.Cu" "B.Cu"'), '24'], [via(ENDS, 'blind', '"In1.Cu" "B.Cu"') + track('In2.Cu'), '234'],
    // A track has to reach the hole. Only touching its edge, or crossing the land, is not enough.
    [pad(ALL) + track('In1.Cu', 10.59), '2'], [pad(ALL) + track('In1.Cu', 10.6), ''], [pad(ALL) + track('In1.Cu', 10.8), ''],
    // KiCad gives a track the net of the pad it touches, unless the pad has none.
    [pad(ALL) + track('In1.Cu', 10, 2), '2'], [pad(ALL).replace('(net 1 "A")', '') + track('In1.Cu', 10, 2), ''],
    // A free via keeps its own net, while the track beside it goes over to that of the pad.
    [via(`${ALL} (free yes)`) + track('F.Cu'), '1'],
    [via(`${ALL} (free yes)`) + track('F.Cu') + '(footprint "T:Q" (layer "F.Cu") (at 10 20) (pad "1" thru_hole circle (at 0 0) (size 3 3) (drill 1) (layers "*.Cu") (net 2 "B")))', ''],
    // Two vias at one centre, the second without a drill of its own.
    ['(via micro (at 10 10) (size 0.8) (drill 0.1) (layers "F.Cu" "In1.Cu") (net 1))(via blind (at 10 10) (size 2) (layers "In2.Cu" "B.Cu") ' + ALL + ' (net 1))' + track('B.Cu', 10.2), '4'],
    // One nanometre of overlap is enough, also for a curve.
    [pad(ALL) + track('In1.Cu', 10.599999), '2'],
    [pad(ALL) + '(arc (start 6.4002 7) (mid 9.4002 10) (end 6.4002 13) (width 0.2) (layer "F.Cu") (net 1))', '1'],
    [pad(ALL) + '(segment (start 10 10) (end 10 20) (width 0.2) (layers "F.Cu" "F.Mask") (net 1))', '1'],
    // KiCad 10 can leave the layers between the ends without copper whatever connects there.
    [via('(start_end_only yes)') + track('In1.Cu'), '14'],
    [pad('').replace('"1" thru_hole', '"remove_unused_layers" thru_hole'), '1234'],
    [pad(ALL) + '(arc (start 9.4 5) (mid 10.4 10) (end 9.4 15) (width 0.2) (layer "In2.Cu") (net 1))', '3'],
    // Pours count by the layers KiCad saved when it filled them.
    [pad(`${ENDS} (zone_layer_connections "In2.Cu")`), '134'], [via(`${ALL} (zone_layer_connections "F.Cu" "In1.Cu")`), '12'],
    // That land joins the pour, not the hole beside it.
    [pad(`${ALL} (zone_layer_connections "F.Cu")`, beside(1.4, 2).replace('(net', `${ALL} (net`)) + track('B.Cu'), '14'],
    // Another hole counts on each layer it joins, if its copper reaches this hole.
    [pad(ALL, beside(1, 1.2)), '1234'], [pad(ALL, beside(1.2, 1.2)), ''], [pad(ALL, beside(1, 1.2, 2)), ''],
    [pad(ALL, '(pad "2" smd rect (at 0 0) (size 3 3) (layers "B.Cu") (net 1 "A"))'), '4'],
  ]) {
    const got = await landed(body, 2);
    assert.equal(got.on, on, body);
    assert.equal(got.noted, !['1234', '234'].includes(on), body);
  }
  // The solder mask still opens over a pad without copper.
  const bareHole = await landed(pad(ALL).replace('"*.Cu" "*.Mask"', '"*.Cu" "F.Mask"'), 2);
  assert.match(bareHole.text('F_Mask.gts'), /X10000000Y-10000000D03/);
});

test('a track that ends on a removed land gets a warning', async () => {
  const pad = `(footprint "T:P" (layer "F.Cu") (at 10 10) (pad "1" thru_hole circle (at 0 0) (size 2 2) (drill 1) (layers "*.Cu") ${ALL} (net 1 "A")))`;
  const track = (x, net = 1) => `(segment (start ${x} 10) (end 20 10) (width 0.2) (layer "F.Cu") (net ${net}))`;
  assert.equal((await landed(pad + track(10.8), 2)).loose, true);
  assert.equal((await landed(pad + track(10), 2)).loose, false);
  assert.equal((await landed(pad + track(12), 2)).loose, false);
});

test('curved tracks and tracks that open the mask are drawn once, as in the file', async () => {
  const masked = await landed('(segment (start 5 5) (end 15 5) (width 0.3) (layers "F.Cu" "F.Mask") (net 1))', 2);
  assert.match(masked.text('F_Cu.gtl'), /X5000000Y-5000000D02\*\nX15000000Y-5000000D01\*/);
  const plain = await landed('(segment (start 5 5) (end 15 5) (width 0.3) (layer "F.Cu") (net 1))', 2);
  assert.equal(plain.text('F_Cu.gtl').match(/D01\*/g).length, 1, 'other tracks are drawn once');
  const { text } = await landed('(arc (start 5 5) (mid 10 10) (end 15 5) (width 0.3) (layer "In1.Cu") (net 1))', 2);
  assert.match(text('In1_Cu.g2'), /C,0\.300000\*%[\s\S]*X5000000Y-5000000D02\*\nG03\*\nX15000000Y-5000000I5000000J0D01\*\nG01\*/);
  assert.doesNotMatch(text('F_Cu.gtl'), /D01\*/);
  assert.equal(masked.text('F_Cu.gtl').match(/D01\*/g).length, 1);
  assert.equal(text('In1_Cu.g2').match(/D01\*/g).length, 1);
});

/** What the pen covers in each 14 × 9 mm square of fab-text, as [left, bottom, right, top] without the pen's width. */
function drawnBoxes(text) {
  const boxes = {};
  let [x, y, mode] = [0, 0, 'G01'];
  for (const line of text.split('\n')) {
    if (/^G0[123]\*$/.test(line)) mode = line.slice(0, 3);
    const to = /^X(-?\d+)Y(-?\d+)(?:I(-?\d+)J(-?\d+))?D0([123])\*$/.exec(line);
    if (!to) continue;
    const [nx, ny, i, j] = to.slice(1, 5).map(v => Number(v ?? 0) / 1e6);
    const seen = [[nx, ny]];
    if (to[5] === '1' && mode !== 'G01') {
      const [cx, cy, r] = [x + i, y + j, Math.hypot(i, j)], turn = 2 * Math.PI, a0 = Math.atan2(y - cy, x - cx);
      const along = a => (((mode === 'G03' ? a - a0 : a0 - a) % turn) + turn) % turn;
      const sweep = along(Math.atan2(ny - cy, nx - cx)) || turn;
      for (const q of [0, 1, 2, 3].map(n => n * Math.PI / 2)) if (along(q) < sweep) seen.push([cx + r * Math.cos(q), cy + r * Math.sin(q)]);
    }
    const box = boxes[Math.round((-ny - 6) / 9) * 8 + Math.round((nx - 8) / 14)] ??= [Infinity, Infinity, -Infinity, -Infinity];
    for (const [px, py] of seen) [box[0], box[1], box[2], box[3]] = [Math.min(box[0], px), Math.min(box[1], py), Math.max(box[2], px), Math.max(box[3], py)];
    [x, y] = [nx, ny];
  }
  return boxes;
}

const NOT_MEASURED = /does not measure the distance from them/, MISSING = /cannot be exported and are missing from the Gerber/;
const notesOf = manifest => manifest.notes.join('\n');

test('text and drawings on copper layers stand where KiCad puts them', async () => {
  // fab-text-kicad.json has the extent of each object in KiCad 9.0.9's own plot. Two solid discs are left
  // out of it, since KiCad draws them with a thick pen instead of as an area.
  const kicad = JSON.parse(fs.readFileSync(new URL('fixtures/fab-text-kicad.json', import.meta.url), 'utf8'));
  const { manifest, text } = await exported(fixture('fab-text'));
  for (const [layer, end] of [['F_Cu', 'gtl'], ['In1_Cu', 'g2'], ['In2_Cu', 'g3'], ['B_Cu', 'gbl']]) {
    const ours = drawnBoxes(text(`${layer}.${end}`));
    const extra = Object.keys(ours).filter(k => !kicad[layer][k]);
    assert.deepEqual(extra, layer === 'F_Cu' ? ['37', '40'] : [], `${layer} has nothing KiCad leaves out`);
    for (const [cell, box] of Object.entries(kicad[layer])) {
      assert.ok(ours[cell], `${layer} cell ${cell} is drawn`);
      box.forEach((v, i) => assert.ok(Math.abs(v - ours[cell][i]) < 0.003, `${layer} cell ${cell}: ${ours[cell]} instead of ${box}`));
    }
  }
  assert.match(notesOf(manifest), NOT_MEASURED);
  assert.doesNotMatch(notesOf(manifest), MISSING);
});

test('letters are cut out of a knockout before other copper is drawn', async () => {
  const { text } = await exported(synthetic(`
    (gr_line (start 0 0) (end 20 0) (stroke (width 0.3) (type solid)) (layer "F.Cu"))
    (gr_text "AB" (at 10 10) (layer "F.Cu" knockout) (effects (font (size 1 1) (thickness 0.15))))`));
  const copper = text('F_Cu.gtl'), [clear, dark] = [copper.indexOf('%LPC*%'), copper.indexOf('%LPD*%', copper.indexOf('%LPC*%'))];
  assert.ok(clear > copper.indexOf('G36*') && dark > clear);
  assert.ok(copper.indexOf('X20000000Y0D01*') > dark, 'the line comes after the letters are cut out');
  assert.doesNotMatch(text('B_Cu.gbl'), /D01\*|%LPC/);
});

test('text variables and hidden texts follow the board, footprint and project', async () => {
  const drawn = async (body, proBytes = null) => (await exported({ ...synthetic(body), proBytes })).text('F_Cu.gtl').replace(/^%.*\n/gm, '');
  const text = (words, rest = '') => `(gr_text "${words}" (at 10 10) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15))) ${rest})`;
  const pro = Buffer.from(JSON.stringify({ text_variables: { LOT: 'Z7' } }));
  assert.equal(await drawn(text('${LOT}'), pro), await drawn(text('Z7')));
  assert.equal(await drawn(`(property "LOT" "Q1") ${text('${LOT}')}`), await drawn(text('Q1')));
  assert.equal(await drawn(text('${LAYER}')), await drawn(text('F.Cu')));
  assert.notEqual(await drawn(text('Z7')), await drawn(text('Z8')));
  const part = rest => `(footprint "L:P" (layer "F.Cu") (at 10 10) (property "Reference" "R5" (at 0 0) (layer "F.Cu") ${rest} (effects (font (size 1 1) (thickness 0.15)))))`;
  assert.equal(await drawn(part('')), await drawn(text('R5')));
  assert.doesNotMatch(await drawn(part('(hide yes)')), /D01\*/);
  const value = `(footprint "L:P" (layer "F.Cu") (at 10 10) (property "Value" "\${LAYER}" (at 0 3) (layer "B.Cu") (hide yes))
    (fp_text user "\${VALUE}" (at 0 0) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15)))))`;
  assert.equal(await drawn(value), await drawn(text('B.Cu')), 'the field has a layer of its own');
  // Half the border is rounded down to whole nanometres, which leaves no room for one line.
  const box = pen => drawn(`(gr_text_box "A A" (start 0 0) (end 3.42619 3) (margins 0.5 0.5 0.5 0.5) (layer "F.Cu")
    (effects (font (size 1 1) (thickness 0.15))) (border yes) (stroke (width ${pen}) (type solid)))`);
  const letters = async pen => Math.min(...[...(await box(pen)).matchAll(/Y-(\d+)D0/g)].map(m => +m[1]).filter(y => y > 0));
  // KiCad 7 leaves the stroke out of a box without a border, and its margin is then 0.749999 mm.
  const lines = async rest => {
    const boxes = Object.values(drawnBoxes(await drawn(`(gr_text_box "A A" ${rest})`)));
    return Math.max(...boxes.map(b => b[3])) - Math.min(...boxes.map(b => b[1])) > 2 ? 2 : 1;
  };
  assert.equal(await lines('(start 0 0) (end 4 3) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15)) (justify left top))'), 2);
  // Rounding decides here too: the margin is 0.850011 mm. The border would hide the lines, so there is none.
  const tall = width => `(start 0 0) (end ${width} 4) (layer "F.Cu") (effects (font (size 1.000014 1.05) (thickness 0.15)) (justify left top)) (border no) (stroke (width 0.2) (type solid))`;
  assert.deepEqual([await lines(tall(4.25002)), await lines(tall(4.25003))], [2, 1]);
  assert.ok(await letters(0.200001) < await letters(0.2002) - 5e5, 'two lines reach higher than one');
});

test('text and drawings the files leave out are named in the manifest', async () => {
  const notes = async body => notesOf((await exported(synthetic(body))).manifest);
  const text = words => `(gr_text "${words}" (at 10 10) (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15))))`;
  const cases = [
    text('漢'), text('${CURRENT_DATE}'),
    '(gr_text "A" (at 10 10) (layer "F.Cu") (effects (font (face "Arial") (size 1 1) (thickness 0.15))))',
    '(gr_text "A" (at 10 10) (layer "F.Cu") (effects (font (face "Arial") (size 1 1) (thickness 0.15))) (render_cache "A" 0))',
    '(gr_curve (pts (xy 0 0) (xy 4 0) (xy 8 0) (xy 12 0)) (stroke (width 0.2) (type dash)) (layer "F.Cu"))',
    '(gr_line (start 0 0) (end 9000 0) (stroke (width 0.1) (type solid)) (layer "F.Cu"))',
    '(gr_line (start 0 0) (end 750.05 0) (stroke (width 0.01) (type dash)) (layer "F.Cu"))',
    '(gr_line (start 0 0) (end 9 0) (stroke (width 0.1) (type solid)) (layers "*.Cu"))',
    `(property "X" "${'A'.repeat(9000)}") ${text('${X}${X}')}`,
    '(gr_text " " (at 10 10) (layer "F.Cu" knockout) (effects (font (size 1 1) (thickness 0.15))))',
    '(dimension (type aligned) (layer "F.Cu") (pts (xy 0 0) (xy 10 0)) (height 2))',
  ];
  for (const body of cases) assert.match(await notes(body), MISSING, body);
  const none = await notes('(gr_text "漢" (at 10 10) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))');
  assert.doesNotMatch(none, MISSING);
  assert.doesNotMatch(none, NOT_MEASURED);
});

test('words that look like settings are only text or names', async () => {
  const font = '(effects (font (size 1 1) (thickness 0.15)))';
  const alias = await exported({ ...synthetic(''), boardBytes: Buffer.from(`(kicad_pcb (version 20240108) (general (thickness 1.6))
    (layers (0 "F.Cu" signal "knockout") (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "")
    (gr_text "A" (at 5 5) (layer "F.SilkS" knockout) ${font}))`) });
  assert.doesNotMatch(alias.text('F_Cu.gtl'), /D01\*/, 'a flag is not a layer');
  const angled = words => exported(synthetic(`(footprint "L:P" (layer "F.Cu") (at 10 10) (fp_text user "${words}" (at 0 0 180) (layer "F.Cu") ${font}))`));
  const box = async words => drawnBoxes((await angled(words)).text('F_Cu.gtl'));
  // Both read from below, so the ascender of l and k is up and nothing hangs below the base line.
  const [flag, other] = [Object.values(await box('unlocked'))[0], Object.values(await box('unlockeb'))[0]];
  assert.ok(Math.abs(flag[1] - other[1]) < 1e-6 && Math.abs(flag[3] - other[3]) < 1e-6, `${flag} ${other}`);
  // KiCad's own rounding turns a text at 90 degrees in a footprint at 181.15 or -38.3, but not in one at 0.
  const upright = async turn => (await exported(synthetic(`(footprint "L:P" (layer "F.Cu") (at 10 10 ${turn}) (fp_text user "L" (at 0 0 90) (layer "F.Cu") ${font}))`))).text('F_Cu.gtl');
  assert.notEqual(await upright(181.15), await upright(0));
  assert.equal(await upright(45), await upright(0));
  assert.equal(await upright(-38.3), await upright(181.15));
  const both = await exported(synthetic('(gr_line (start 1 1) (end 9 1) (stroke (width 0.2) (type solid)) (layers "F.Cu" "B.Cu"))'));
  assert.doesNotMatch(both.text('F_Cu.gtl'), /D01\*/);
  assert.match(both.text('B_Cu.gbl'), /D01\*/, 'KiCad keeps one copper layer');
  const swapped = await exported({ ...synthetic(''), boardBytes: Buffer.from(`(kicad_pcb (version 20240108) (general (thickness 1.6))
    (layers (0 "F.Cu" signal "B.Cu") (31 "B.Cu" signal "Edge.Cuts") (44 "Edge.Cuts" user)) (net 0 "")
    (gr_text "A" (at 5 5) (layer "B.Cu") ${font}) (gr_line (start 0 0) (end 9 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts")))`) });
  assert.doesNotMatch(swapped.text('F_Cu.gtl'), /D01\*/, 'an alias never takes the name of another layer');
  assert.equal(Object.keys(drawnBoxes(swapped.text('B_Cu.gbl'))).length, 1);
  assert.doesNotMatch(swapped.text('B_Cu.gbl'), /X9000000Y0/);
  const secret = await exported(synthetic(`(footprint "L:P" (layer "F.Cu") (at 10 10) (private_layers "B.Cu")
    (fp_line (start 1 1) (end 9 1) (stroke (width 0.2) (type solid)) (layers "F.Cu" "B.Cu")))`));
  assert.doesNotMatch(secret.text('F_Cu.gtl') + secret.text('B_Cu.gbl'), /D01\*/);
  const hide = await exported(synthetic(`(footprint "L:P" (layer "F.Cu") (at 10 10) (fp_text user locked "hide" (at 0 0) (layer "F.Cu") ${font}))`));
  assert.match(hide.text('F_Cu.gtl'), /D01\*/);
});

test('two knockouts that meet are never cut out of each other', async () => {
  const cut = (x, w) => `(gr_text "I" (at ${x} 10) (layer "F.Cu" knockout) (effects (font (size 1 ${w}) (thickness 0.15))))`;
  const near = await exported(synthetic(cut(10, 1) + cut(10.1865, 0.001)));
  assert.equal(near.text('F_Cu.gtl').match(/%LPC\*%/g).length, 1);
  assert.match(notesOf(near.manifest), MISSING);
  const many = `(gr_text "${'S'.repeat(1000)}" (at 10 10) (layer "F.Cu" knockout) (effects (font (size 0.1 0.1) (thickness 0.01))))`;
  const crowd = await exported(synthetic(many.repeat(50) + '(gr_text "A" (at 10 10) (layer "B.Cu") (effects (font (size 1 1) (thickness 0.15))))'));
  assert.match(crowd.text('B_Cu.gbl'), /D01\*/, 'what is left out takes nothing from the rest');
  const apart = await exported(synthetic(cut(10, 1) + cut(15, 1)));
  assert.equal(apart.text('F_Cu.gtl').match(/%LPC\*%/g).length, 2);
  assert.doesNotMatch(notesOf(apart.manifest), MISSING);
});

test('native and WASM plot the same Gerbers, including only populated legend and stencil faces', async () => {
  const wasm = await WebAssembly.compile(fs.readFileSync(new URL('../../assets/router/freerouting-rs.wasm', import.meta.url)));
  const zProj = createZigbeeProject({ injectUartConflict: false });
  const z = compileProjectToKicad(zProj);
  assert.match(z.kicadPcbText, /\(\d+ "F\.Paste" user\)/, 'KiCad needs an enabled paste layer to plot the stencil');
  // When an LED sits directly above U3's centre, U3's reference flips below the module.
  const zFlip = structuredClone(zProj);
  zFlip.schematic.symbols.find(s => s.ref === 'D1').placement_mm = { x: 38.4, y: 2.0, rot: 0 };
  assert.match(compileProjectToKicad(zFlip).kicadPcbText, /property "Reference" "U3" \(at 0 9\.5 0\)/, 'the reference clears the LED pads above the module');
  const zigbee = { filename: z.filename, boardBytes: Buffer.from(z.kicadPcbText), proBytes: Buffer.from(z.kicadProText) };
  const fixture = { filename: 'legend.kicad_pcb', boardBytes: fs.readFileSync(new URL('../../router/tests/legend.kicad_pcb', import.meta.url)) };
  // Drawing operations (lines, arcs and flashes) counted independently in KiCad 9.0.2 plots.
  const sides = [['F_SilkS.gto', 'Legend,Top'], ['B_SilkS.gbo', 'Legend,Bot'], ['F_Paste.gtp', 'Paste,Top'], ['B_Paste.gbp', 'Paste,Bot']];
  for (const [input, counts] of [
    [zigbee, [231, 0, 84, 0]],
    [loadDemoFiles('ecc83'), [564, 0, 0, 0]],
    [loadDemoFiles('pic_programmer'), [2201, 24, 0, 0]],
    [loadDemoFiles('sonde_xilinx'), [700, 20, 17, 17]],
    [fixture, [204, 15, 3, 5]], // A filled rectangle on the back has four sides.
  ]) {
    const { manifest, files } = await exportFabNative(input);
    const browser = await exportFabWasm(wasm, input);
    assert.deepEqual(browser.files, files, input.filename);
    for (const [i, [suffix, fn]] of sides.entries()) {
      const name = input.filename.replace('.kicad_pcb', '-' + suffix);
      const file = files.find(f => f.name === name);
      const entry = manifest.files.find(f => f.function === fn);
      if (!counts[i]) {
        assert.equal(file, undefined, name);
        assert.equal(entry, undefined, fn);
        continue;
      }
      assert.ok(file, name);
      if (fn.startsWith('Legend')) assert.match(notesOf(manifest), /Silkscreen is not clipped/);
      assert.deepEqual(entry, { name, function: fn, bytes: Buffer.byteLength(file.text) });
      assert.ok(file.text.includes(`%TF.FileFunction,${fn}*%\n%TF.FilePolarity,Positive*%`), name);
      assert.equal(file.text.match(/D0[13]\*/g)?.length, counts[i], name);
      assert.match(file.text, /M02\*\s*$/);
    }
  }
});

test('legend respects private layers, aliases, variables, visible values and hidden text', async () => {
  const silk = async body => (await exported(synthetic(frame + body))).text('F_SilkS.gto');
  const foot = body => `(footprint "T:P" (layer "F.Cu") (at 5 5) ${body})`;
  const value = '(property "Value" "10k" (at 0 0) (layer "F.Silkscreen"))';
  const ref = '(fp_text reference "R1" (at 0 0) (layer "F.SilkS") hide)';
  const shown = await silk(foot(value));
  assert.match(shown, /D01\*/);
  assert.equal(await silk(foot(ref + value)), shown);
  assert.equal(await silk(foot('(private_layers "F.SilkS")' + value)), undefined);
  assert.equal(await silk(foot(ref + '(fp_text user "${REFERENCE}" (at 0 0) (layer "F.SilkS"))')), await silk(foot(ref.replace(' hide', ''))));
  assert.equal(await silk(foot('(fp_text user "NO" (at 1 1) (layer "F.SilkS") (effects (hide yes)))')), undefined);
  const hidden = await exported(synthetic(frame + '(gr_text "漢" (at 10 10) (layer "B.Silkscreen"))'));
  assert.equal(hidden.text('.gbo'), undefined);
  assert.match(notesOf(hidden.manifest), /silkscreen artwork/);
  const graphics = `(gr_circle (center 10 10) (end 11 10) (width 0.1) (layer "B.Silkscreen"))
    (gr_poly (pts (xy 1 1) (xy 1 3) (xy 4 2)) (width 0) (fill yes) (layer "F.Paste"))
    (gr_text_box "AB" (start 5 5) (end 15 15) (layer "F.SilkS") (effects (font (size 1 1))))`;
  const { text } = await exported(synthetic(frame + graphics));
  assert.match(text('.gbo'), /G0[23]\*/);
  assert.match(text('.gtp'), /G36\*/);
  assert.match(text('.gto'), /D01\*/);
  assert.doesNotMatch(text('.gtl'), /D01\*/);
});

test('paste clearance and ratio inherit independently, and collapsed windows never flash', async () => {
  const board = '(pad_to_paste_clearance -0.02) (pad_to_paste_clearance_ratio -0.05)';
  const foot = '(solder_paste_margin -0.1)', pad = '(solder_paste_margin_ratio 0)';
  const paste = options => exported(masked({ layers: '"F.Cu" "F.Paste"', board, ...options }));
  for (const [options, diameter] of [
    [{}, 1.76], [{ foot }, 1.6], [{ foot, pad }, 1.8], [{ version: 20240201, foot, pad }, 1.6],
    [{ foot: '(solder_paste_ratio -0.1)', pad: '(solder_paste_margin 0)' }, 1.6],
    [{ layers: '"F.Paste"', foot }, 2],
  ]) {
    assert.ok((await paste(options)).text('.gtp').includes('C,' + diameter.toFixed(6) + '*%'), JSON.stringify(options));
  }
  const gone = await paste({ pad: '(solder_paste_margin -1)' });
  assert.equal(gone.text('.gtp'), undefined);
  assert.match(notesOf(gone.manifest), /paste margin closes/);
  const custom = await paste({ shape: 'custom', more: '(options (anchor rect))' });
  assert.equal(custom.text('.gtp'), undefined);
  assert.match(notesOf(custom.manifest), /paste openings are missing/);
  const dsn = await exportFabNative(loadDemoFiles('ecc83-dsn'));
  assert.match(notesOf(dsn.manifest), /Silkscreen and solder paste layers require a \.kicad_pcb/);
});

test('KiCad plots board text and boxes even with a legacy hide flag in effects', async () => {
  const effects = '(effects (font (size 1 1)) (hide yes))';
  const plot = body => exported(synthetic(frame + body));
  const body = `
    (gr_text "AB" (at 5 5) (layer "F.Cu") ${effects})
    (gr_text "AB" (at 5 5) (layer "F.SilkS") ${effects})
    (gr_text_box "AB" (start 5 5) (end 15 15) (layer "B.SilkS") ${effects})
    (footprint "T:P" (layer "F.Cu") (at 8 8)
      (fp_text_box "AB" (start 0 0) (end 10 10) (layer "F.Paste") ${effects})
      (fp_text_box "AB" (start 0 0) (end 10 10) (layer "F.Mask") ${effects}))`;
  const legacy = await plot(body), usual = await plot(body.replaceAll('(hide yes)', ''));
  for (const end of ['.gtl', '.gto', '.gbo', '.gtp']) {
    assert.match(legacy.text(end), /D01\*/);
    assert.equal(legacy.text(end), usual.text(end));
  }
  assert.match(notesOf(legacy.manifest), /only open over pads/);
});

test('round and cut stencil corners follow each resized axis before rotation', async () => {
  for (const cut of ['', '(chamfer_ratio 0.25) (chamfer top_left)']) {
    const { text } = await exported(synthetic(frame + `
      (footprint "T:P" (layer "B.Cu") (at 20 15 90)
        (pad "1" smd roundrect (at 0 0 90) (size 4 2) (layers "B.Cu" "B.Paste")
          (solder_paste_margin -0.1) (solder_paste_margin_ratio -0.05)
          (roundrect_rratio 0.2) ${cut}))`));
    const [ring] = regions(text('.gbp'));
    const xs = ring.map(p => p[0]), ys = ring.map(p => p[1]);
    assert.deepEqual([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], [19.2, 20.8, -16.7, -13.3]);
    assert.equal(ring.some(([x, y]) => x === 19.2 && y === -16.3), Boolean(cut));
  }
});

test('a horizontal legend beside a turned footprint clears its neighbour', () => {
  const project = createZigbeeProject({ injectUartConflict: false });
  const part = ref => project.schematic.symbols.find(s => s.ref === ref);
  part('R1').placement_mm = { x: 6.5, y: 21, rot: 90 };
  part('R2').placement_mm = { x: 3.5, y: 21, rot: 0 };
  const board = compileProjectToKicad(project).kicadPcbText;
  assert.match(board, /property "Reference" "R1" \(at 0 2\.7 0\)/);
});
