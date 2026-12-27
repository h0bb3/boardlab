// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles, routeNative } from '../native-router.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { createZigbeeProject } from '../../src/eda/project.js';
import { summarizeDrills } from '../../src/doc/drills.js';
import { exportFabDrawing, fabDrawingForBoard, holeSymbol } from '../../src/view/fab-drawing.js';

const DATE = '2026-12-27';
const demo = async id => {
  const files = loadDemoFiles(id);
  return { ...files, ...(await inspectNative(files)) };
};
const load = async (text, filename = 'test.kicad_pcb') => {
  const boardBytes = Buffer.from(text);
  return { filename, boardBytes, ...(await inspectNative({ filename, boardBytes, proBytes: null })) };
};
const draw = (board, options) => exportFabDrawing(board, { revision: 3, date: DATE, ...options });
const texts = svg => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map(m => m[1]);
const numbers = s => s.match(/-?\d+(\.\d+)?/g).map(Number);
// Paper millimetres of every drawn hole, by symbol.
function marks(svg) {
  const symbols = new Map([...svg.matchAll(/<g id="(h[\d-]+)">.*?<text[^>]*>([A-Z]+)<\/text><\/g>/g)].map(m => [m[1], m[2]]));
  return [...svg.matchAll(/<use xlink:href="#(h[\d-]+)" x="([^"]+)" y="([^"]+)"\/>/g)].map(m => ({ symbol: symbols.get(m[1]), x: +m[2], y: +m[3] }));
}
const outline = svg => {
  const xy = numbers(/id="outline" d="([^"]+)"/.exec(svg)[1]);
  const [xs, ys] = [xy.filter((_, i) => i % 2 === 0), xy.filter((_, i) => i % 2)];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const near = (a, b, within = 0.002) => assert.ok(Math.abs(a - b) <= within, `${a} is not ${b}`);

test('every demo is drawn to scale with each hole of the Drills table at its place', async () => {
  const compiled = compileProjectToKicad(createZigbeeProject());
  const routed = await routeNative({
    filename: compiled.filename, boardBytes: Buffer.from(compiled.kicadPcbText), proBytes: Buffer.from(compiled.kicadProText),
    deterministic: true, maxPasses: 40,
  });
  const zigbee = { filename: compiled.filename, boardBytes: routed.routedBytes, inspect: routed.inspect };
  for (const [board, size, counts, finish] of [
    [zigbee, [52, 24], [2, 4], ['ENIG', 'default']],
    [await demo('ecc83'), [52.07, 46.355], [10, 2, 9, 8, 4], ['ENIG', 'default']],
    [await demo('sonde_xilinx'), [80.4, 43.18], [64, 4, 6], ['Immersion tin', 'board file']],
    [await demo('pic_programmer'), [160.02, 99.06], [9, 156, 6, 49, 3, 4, 3, 2, 2, 2, 2, 1, 6], ['ENIG', 'default']],
  ]) {
    const { text, info, filename } = draw(board);
    assert.equal(filename, `${board.filename.replace('.kicad_pcb', '')}-fab-drawing.svg`);
    assert.deepEqual([info.width_mm, info.height_mm], size);
    assert.equal(info.outline_verified, true);
    assert.deepEqual(info.drill_table.map(g => g.count), counts);
    assert.deepEqual([info.surface_finish.value, info.surface_finish.source], finish);
    const [a, b] = info.scale.split(':').map(Number), scale = a / b;
    const [x0, y0, x1, y1] = outline(text);
    near(x1 - x0, size[0] * scale);
    near(y1 - y0, size[1] * scale);
    const drawn = marks(text);
    const groups = summarizeDrills(board).groups;
    assert.equal(drawn.length, info.total_holes);
    groups.forEach((g, i) => {
      const mine = drawn.filter(m => m.symbol === holeSymbol(i));
      g.holes.forEach((h, k) => {
        near(mine[k].x, x0 + (h.x_mm - info.datum_mm[0]) * scale);
        near(mine[k].y, y1 - (h.y_mm - info.datum_mm[1]) * scale);
      });
    });
    const words = texts(text);
    for (const mm of size) assert.ok(words.includes(`${mm.toFixed(2)} mm`) || words.includes(`${mm.toFixed(3)} mm`));
    for (const word of ['DRILL TABLE', 'LAYER STACKUP', 'FABRICATION NOTES', '0,0', 'F.Cu', 'B.Cu', DATE, info.scale, 'Total', String(info.total_holes)]) {
      assert.ok(words.includes(word), `${board.filename}: ${word}`);
    }
    assert.match(text, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.doesNotMatch(text, /NaN|undefined|Infinity|null|<script/);
  }
});

test('the drawing says what the drill and outline files leave out', async () => {
  const pic = draw(await demo('pic_programmer'));
  assert.deepEqual(pic.info.warnings, ['BoardLab’s Excellon file leaves out the 7 unplated round holes in this table.']);
  assert.equal(pic.info.title, 'SERIAL PIC PROGRAMMER');
  const board = await load(`(kicad_pcb (version 20240108) (generator "test") (general (thickness 1.6))
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "") (net 1 "A")
    (gr_rect (start 100 100) (end 140 130) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))
    (gr_circle (center 110 110) (end 113 110) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))
    (footprint "T:J" (layer "F.Cu") (at 125 115) (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
      (pad "1" thru_hole oval (at 0 0 30) (size 2 3) (drill oval 1 2) (layers "*.Cu") (net 1 "A"))
      (pad "" np_thru_hole circle (at 30 0) (size 1 1) (drill 1) (layers "*.Cu")))
    (via blind (at 130 120) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1)))`);
  const { info, text } = draw(board);
  assert.equal(info.cutouts, 1);
  assert.equal(info.outline_verified, true);
  assert.equal(info.warnings.length, 5);
  for (const words of [/1 hole in the table lies outside the board or in a cutout/, /1 blind, buried or micro via\./, /1 unplated round hole /, /mill the 1 plated slot /, /the 1 cutout /]) {
    assert.ok(info.warnings.some(w => words.test(w)), String(words));
  }
  assert.match(text, /transform="rotate\(-120\)"/, 'the long axis of the slot, clockwise on paper');
});

const kicad = (body, { layers = '(layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))', thickness = 1.6 } = {}) =>
  load(`(kicad_pcb (version 20240108) (generator "test") (general (thickness ${thickness})) ${layers} (net 0 "") (net 1 "A") ${body})`);
const edge = (kind, points) => `(${kind} ${points} (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))`;
const via = (x, y, drill, more = '') => `(via ${more} (at ${x} ${y}) (size 0.6) (drill ${drill}) (layers "F.Cu" "B.Cu") (net 1))`;
const rule = (info, words) => assert.ok(info.warnings.some(w => words.test(w)), `${words} in ${info.warnings.join(' | ')}`);

test('outlines the router reads differently, crossing outlines and holes in cutouts are pointed out', async () => {
  // KiCad 5: centre, start and angle. The router takes the cutout for the board.
  const arc = '(gr_arc (start 20 20) (end 10 20) (angle 180) (layer "Edge.Cuts") (width 0.05)) (gr_line (start 10 20) (end 30 20) (layer "Edge.Cuts") (width 0.05))';
  const old = draw(await kicad(`${arc} ${edge('gr_rect', '(start 18 16) (end 22 18)')}`)).info;
  assert.deepEqual([old.width_mm, old.height_mm, old.outline_verified], [20, 10, true]);
  rule(old, /outline Gerber does not match this outline\. It measures 4\.00 × 2\.00 mm/);
  rule(draw(await kicad(arc)).info, /outline Gerber does not match/);
  const bow = draw(await kicad(edge('gr_poly', '(pts (xy 0 0) (xy 40 20) (xy 40 0) (xy 0 20))'))).info;
  assert.equal(bow.outline_verified, false);
  const inside = draw(await kicad(`${edge('gr_rect', '(start 0 0) (end 80 60)')} ${edge('gr_rect', '(start 25 10) (end 55 40)')} ${via(35, 25, 0.3)} ${via(10, 10, 0.3)}`)).info;
  rule(inside, /1 hole in the table lies outside the board or in a cutout/);
  const round = draw(await kicad(edge('gr_circle', '(center 50 50) (end 70 50)')));
  assert.deepEqual([round.info.width_mm, round.info.height_mm, round.info.outline_verified, round.info.warnings], [40, 40, true, []]);
  assert.ok(!texts(round.text).some(t => t.includes('40.001')));
});

test('small, similar, tight and slotted holes stay readable and as designed', async () => {
  const board = edge('gr_rect', '(start 0 0) (end 120 80)');
  const tiny = draw(await kicad(`${board} ${via(20, 20, 0.08)} ${via(30, 20, 0.254)} ${via(40, 20, 0.255)}`)).info;
  assert.deepEqual(tiny.drill_table.map(g => [g.diameter_mm, g.count]), [[0.08, 1], [0.254, 1], [0.255, 1]]);
  rule(tiny, /leaves out the 1 hole under 0\.1 mm/);
  const pads = [30, 90].map((turn, i) => `(footprint "T:J" (layer "F.Cu") (at ${40 + 30 * i} 40) (pad "1" thru_hole oval (at 0 0 ${turn}) (size 2 3) (drill oval 1 2) (layers "*.Cu") (net 1 "A")))`);
  const slots = draw(await kicad(`${board} ${pads.join(' ')}`));
  rule(slots.info, /It drills a round hole as wide as the slot is long/);
  assert.equal(new Set([...slots.text.matchAll(/<path d="M-\S+ 0H\S+" stroke="\S+" stroke-width="0\.2" transform="rotate\((\S+)\)"/g)].map(m => m[1])).size, 2);
  const grid = Array.from({ length: 200 }, (_, i) => via(5 + 2.54 * (i % 20), 5 + 2.54 * Math.floor(i / 20), 0.3)).join(' ');
  const { text } = draw(await kicad(`${board} ${grid} ${via(100, 40, 0.25)} ${via(100.7, 40, 0.35)}`));
  const radii = new Map([...text.matchAll(/<g id="(h[\d-]+)">.*?<circle r="([^"]+)"/g)].map(m => [m[1], +m[2]]));
  const drawn = [...text.matchAll(/<use xlink:href="#(h[\d-]+)" x="([^"]+)" y="([^"]+)"/g)].map(m => ({ r: radii.get(m[1]), x: +m[2], y: +m[3] }));
  drawn.forEach((p, i) => drawn.slice(i + 1).forEach(q => assert.ok(Math.hypot(p.x - q.x, p.y - q.y) >= p.r + q.r, 'no symbol covers another')));
});

test('an unread layer table, a foreign stackup and another thickness are not stated as facts', async () => {
  const board = edge('gr_rect', '(start 0 0) (end 40 20)');
  const none = draw(await kicad(board, { layers: '' }));
  rule(none.info, /Confirm the number of copper layers/);
  assert.ok(texts(none.text).includes('2 (?)'));
  const mask = (side, colour) => `(layer "${side}.Mask" (type "Solder Mask") (color "${colour}") (thickness 0.01))`;
  const cu = side => `(layer "${side}.Cu" (type "copper") (thickness 0.035))`;
  const stack = (core, back = 'Green') => `(setup (stackup ${mask('F', 'Blue')} ${cu('F')} (layer "dielectric 1" (type "core") (thickness ${core})) ${cu('B')} ${mask('B', back)} (copper_finish "OSP")))`;
  const four = '(layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))';
  const foreign = draw(await kicad(`${stack(1.51)} ${board}`, { layers: four })).info;
  assert.deepEqual([foreign.stackup.source, foreign.stackup.layers[0].colour, foreign.stackup.layers.at(-1).colour], ['default', 'Blue', 'Green']);
  rule(foreign, /other copper layers than the board, so it is not used/);
  rule(draw(await kicad(`${stack(1.39)} ${board}`)).info, /stackup adds up to 1\.48 mm/);
  for (const core of [1.51, 1.53]) assert.deepEqual(draw(await kicad(`${stack(core)} ${board}`)).info.warnings, []);
});

test('an unclosed outline and a DSN are never presented as verified', async () => {
  const open = draw(await load(`(kicad_pcb (version 20240108) (generator "test") (general (thickness 1.6))
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "")
    (gr_line (start 100 100) (end 140 100) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts"))
    (gr_line (start 140 100) (end 140 130) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts"))
    (gr_line (start 140 130) (end 100 130) (stroke (width 0.05) (type solid)) (layer "Edge.Cuts")))`));
  assert.equal(open.info.outline_verified, false);
  assert.match(open.info.warnings[0], /^Board outline not verified\./);
  assert.ok(texts(open.text).some(t => t.endsWith('mm (?)')));
  const dsn = draw(await demo('sonde_xilinx-dsn'));
  assert.match(dsn.info.warnings.join(), /DSN lacks reliable hole sizes/);
  assert.deepEqual([dsn.info.thickness_mm.source, dsn.info.stackup.source], ['default', 'default']);
});

test('the stackup and finish come from the file, and defaults carry a star', async () => {
  const stack = body => `(kicad_pcb (version 20240108) (generator "test") (general (thickness 1.6))
    (title_block (title "A & B <4>") (rev "C"))
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (setup ${body}) (net 0 "")
    (gr_rect (start 0 0) (end 40 30) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts")))`;
  const cu = (name, t) => `(layer "${name}" (type "copper") (thickness ${t}))`;
  const di = (i, type, t) => `(layer "dielectric ${i}" (type "${type}") (thickness ${t}) (material "FR4") (epsilon_r 4.4))`;
  const four = `(stackup (layer "F.Mask" (type "Top Solder Mask") (color "Black") (thickness 0.01)) ${cu('F.Cu', 0.07)}
    (layer "dielectric 1" (type "prepreg") (thickness 0.1) (material "7628") addsublayer (thickness 0.1) (material "2116"))
    ${cu('In1.Cu', 0.0175)} ${di(2, 'core', 1.025)} ${cu('In2.Cu', 0.0175)} ${di(3, 'prepreg', 0.2)} ${cu('B.Cu', 0.07)}
    (layer "B.Mask" (type "Bottom Solder Mask") (color "Black") (thickness 0.01)) (copper_finish "ENEPIG"))`;
  const { info, text } = draw(await load(stack(four)));
  assert.equal(info.copper_layers, 4);
  assert.deepEqual(info.stackup.layers.map(l => l.kind[0]).join(''), 'mcdcdcdcm');
  assert.deepEqual([info.stackup.layers[2].material, info.stackup.layers[2].thickness_mm], ['7628 + 2116', 0.2]);
  assert.deepEqual([info.solder_mask, info.surface_finish], [{ value: 'Black', source: 'board file' }, { value: 'ENEPIG', source: 'board file' }]);
  assert.deepEqual(info.warnings, []);
  const words = texts(text);
  for (const word of ['70 µm (2 oz)', '17.5 µm (0.5 oz)', 'In2.Cu', 'A &amp; B &lt;4&gt;', 'C · BoardLab Rev 3']) assert.ok(words.includes(word), word);
  assert.ok(!info.notes.some(t => t.includes('*')));

  // Without a stackup BoardLab does not invent one for four layers.
  const none = draw(await load(stack('')));
  assert.equal(none.info.stackup.source, 'default');
  assert.deepEqual(none.info.stackup.layers.filter(l => l.kind === 'dielectric').map(l => l.thickness_mm), [null, null, null]);
  assert.ok(texts(none.text).includes('Green*') && none.info.notes.some(t => t.startsWith('Values marked *')));
  // One written for another number of layers is not used either.
  assert.equal(draw(await load(stack(`(stackup ${cu('F.Cu', 0.035)} ${di(1, 'core', 1.5)} ${cu('B.Cu', 0.035)})`))).info.stackup.source, 'default');
  const thin = draw(await load(stack(four.replace('1.025', '0.3'))));
  assert.match(thin.info.warnings.join(), /stackup adds up to 0\.895 mm, but the board thickness is 1\.60 mm/);
  const chosen = draw(await load(stack(four)), { solder_mask: 'White', surface_finish: 'OSP' });
  assert.deepEqual([chosen.info.solder_mask.source, chosen.info.stackup.layers[0].colour, chosen.info.surface_finish.value], ['chosen', 'White', 'OSP']);
});

test('many hole sizes get distinct symbols and a sheet with room for the table', async () => {
  const symbols = Array.from({ length: 700 }, (_, i) => holeSymbol(i));
  assert.equal(new Set(symbols).size, 700);
  assert.deepEqual([symbols[0], symbols[22], symbols[23], symbols[24]], ['A', 'Z', 'AA', 'AB']);
  const board = await demo('ecc83');
  const vias = Array.from({ length: 2000 }, (_, i) => ({ x_mm: 122 + (i % 50), y_mm: -136 + Math.floor(i / 50), drill_mm: 0.2 + (i % 60) / 100 }));
  const { info, text } = draw({ ...board, inspect: { ...board.inspect, vias } });
  assert.equal(info.drill_table.length, 65);
  const height = Number(/viewBox="0 0 \S+ (\S+)"/.exec(text)[1]);
  const stack = Math.max(...[...text.matchAll(/<rect x="\S+" y="(\S+)" width="20" height="(\S+)"/g)].map(m => +m[1] + +m[2]));
  assert.ok(stack < height - 57, 'the stackup stays above the title block');
  const reply = fabDrawingForBoard({}, { ...board, inspect: { ...board.inspect, vias } }, null, { revision: 1 });
  assert.ok(!reply.svg && /64 KiB/.test(reply.svg_omitted));
});

test('fab_drawing over MCP needs a current PCB, changes nothing and matches the exported file', async () => {
  const session = createHeadlessSession();
  const call = async (name, args) => {
    const res = await session.runTool(name, args);
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  await assert.rejects(call('fab_drawing', {}), /No PCB/);
  await call('load_project');
  await assert.rejects(call('fab_drawing', {}));
  await call('compile_to_pcb');
  const before = await call('get_board_state');
  const open = await call('fab_drawing', {});
  assert.deepEqual([open.target, open.width_mm, open.height_mm, open.total_holes, open.open_connections], ['current', 52, 24, 4, 30]);
  assert.equal(open.title, 'Zigbee 3.0 USB Dongle');
  assert.deepEqual(await call('get_board_state'), before);
  await assert.rejects(call('fab_drawing', { target: 'proposal' }), /no pending/);
  await call('route_board', {});
  const pending = await call('fab_drawing', { target: 'proposal' });
  assert.equal(pending.total_holes, 6);
  assert.equal(pending.filename, 'zigbee-dongle-proposal-fab-drawing.svg');
  assert.match(pending.warnings[0], /^Unapproved routing proposal/);
  assert.ok(pending.svg.includes('Proposal, not approved') && pending.svg.includes('Unapproved routing proposal'));
  assert.equal((await call('fab_drawing', {})).total_holes, 4);
  const options = { solder_mask: 'Blue', surface_finish: 'OSP' };
  const drawing = await call('fab_drawing', options);
  const file = await call('export_files', { kind: 'fab_drawing', ...options });
  assert.equal(file.text, drawing.svg);
  assert.equal(file.filename, 'zigbee-dongle-fab-drawing.svg');
  assert.equal((await call('export_files', { kind: 'fab_drawing', download: true })).downloaded, true);
  assert.ok(!('svg' in await call('fab_drawing', { include_svg: false })));
  await assert.rejects(call('fab_drawing', { solder_mask: 'Tartan' }), /solder_mask must be one of/);
  await assert.rejects(call('fab_drawing', { colour: 'Blue' }), /no argument "colour"/);
  await call('discard_proposal');
  await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  await assert.rejects(call('fab_drawing', {}), /ecompile/);
});
