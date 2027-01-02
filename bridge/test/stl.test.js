// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles } from '../native-router.js';
import { asciiStl, binaryStl, buildSolids, exportStl, measureStl } from '../../src/doc/stl.js';
import { ringArea, triangulate } from '../../src/doc/triangulate.js';
import { addSymbol, bindPart, createBlankProject, createZigbeeProject } from '../../src/eda/project.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { esp32Project } from './fixtures/esp32-c3-board.js';

const near = (a, b, tolerance = 1e-3) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≈ ${b}`);

/** Separate the triangles into connected solids and measure each. */
function solids(triangles) {
  const edges = new Map(), group = triangles.map((_, i) => i), byPoint = new Map();
  const root = i => {
    while (group[i] !== i) i = group[i] = group[group[i]];
    return i;
  };
  triangles.forEach((t, i) => t.forEach((p, k) => {
    const a = p.join(), b = t[(k + 1) % 3].join();
    assert.notEqual(a, b, 'No collapsed edges');
    edges.set(`${a}|${b}`, (edges.get(`${a}|${b}`) || 0) + 1);
    if (byPoint.has(a)) group[root(i)] = root(byPoint.get(a));
    else byPoint.set(a, i);
  }));
  for (const [key, count] of edges) {
    assert.equal(count, 1, `Shared edge at ${key}`);
    assert.equal(edges.get(key.split('|').reverse().join('|')), 1, `Open edge at ${key}`);
  }
  const volumes = new Map();
  triangles.forEach(([a, b, c], i) => {
    const v = (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6e12;
    volumes.set(root(i), (volumes.get(root(i)) || 0) + v);
  });
  for (const v of volumes.values()) assert.ok(v > 0, `Every solid faces outward (${v})`);
  return [...volumes.values()];
}

function readBinary(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const count = view.getUint32(80, true);
  assert.equal(bytes.length, 84 + 50 * count);
  assert.notEqual(Buffer.from(bytes.subarray(0, 5)).toString(), 'solid');
  return Array.from({ length: count }, (_, i) => Array.from({ length: 4 }, (_, k) =>
    [0, 4, 8].map(at => view.getFloat32(84 + 50 * i + 12 * k + at, true))));
}

function checkNormals(facets) {
  for (const [n, a, b, c] of facets) {
    const [u, v] = [b, c].map(p => p.map((x, k) => x - a[k]));
    const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const length = Math.hypot(...cross);
    if (length < 1e-4) continue; // Too thin to measure in single precision.
    near(Math.hypot(...n), 1, 1e-3);
    assert.ok(cross.reduce((sum, x, k) => sum + x * n[k], 0) > 0.98 * length);
  }
}

const bounds = facets => [0, 1, 2].map(k => {
  const values = facets.flatMap(f => f.slice(1).map(p => p[k]));
  return [values.reduce((a, b) => Math.min(a, b)), values.reduce((a, b) => Math.max(a, b))];
});

const square = (x, y, r) => [[x - r, y - r], [x - r, y + r], [x + r, y + r], [x + r, y - r]];

test('Triangles fill a concave outline with aligned holes exactly', () => {
  const outline = [[0, 0], [50, 0], [100, 0], [100, 60], [60, 60], [60, 30], [40, 30], [40, 60], [0, 60]];
  const holes = [];
  for (const x of [10, 20, 30, 70, 80, 90]) for (const y of [10, 20, 40, 50]) holes.push(square(x, y, 3));
  holes.push(square(50, 15, 5));
  assert.ok(holes.every(h => ringArea(h) < 0));
  const triangles = triangulate(outline, holes);
  assert.ok(triangles.every(t => ringArea(t) > 0));
  assert.equal(triangles.reduce((sum, t) => sum + ringArea(t), 0), [outline, ...holes].reduce((sum, r) => sum + ringArea(r), 0));
  assert.equal(triangles.length, outline.length + holes.length * 4 + 2 * holes.length - 2);
  assert.throws(() => triangulate([[0, 0], [10, 10], [10, 0], [0, 10]]), /outline/);
});

const kicad = body => Buffer.from(`(kicad_pcb (general (thickness 0.8)) ${body})`);
const plain = {
  filename: 'demo/My board.kicad_pcb',
  inspect: {
    format: 'kicad_pcb', bounds_mm: { min_x: 100, max_x: 140, min_y: -60, max_y: -40, width: 40, height: 20 },
    outline_mm: [[100, -40], [140, -40], [140, -60], [100, -60]], layers: [{ name: 'F.Cu' }, { name: 'B.Cu' }],
    pads: [], vias: [], components: [],
  },
};

test('The board uses its own thickness, cutouts, slots and unplated holes', () => {
  const line = (a, b, c, d) => `(gr_line (start ${a} ${b}) (end ${c} ${d}) (layer "Edge.Cuts"))`;
  const boardBytes = kicad(`
    ${line(100, 40, 140, 40)} ${line(140, 40, 140, 60)} ${line(140, 60, 100, 60)} ${line(100, 60, 100, 40)}
    ${line(130, 45, 136, 45)} ${line(136, 55, 136, 45)} ${line(130, 55, 136, 55)} ${line(130, 55, 130, 45)}
    (footprint "Hole" (at 110 50 90) (property "Reference" "H1")
      (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu"))
      (pad "1" thru_hole oval (at 4 5 90) (size 2 3) (drill oval 1 2) (layers "*.Cu")))`);
  const { board_mm, size_mm, skipped_openings, triangles } = buildSolids({ ...plain, boardBytes });
  assert.deepEqual([board_mm, size_mm, skipped_openings], [[40, 20, 0.8], [40, 20, 0.8], 0]);
  const [volume, ...others] = solids(triangles);
  assert.equal(others.length, 0);
  near(volume, 0.8 * (800 - 60 - Math.PI * 1.6 ** 2 - 1 - Math.PI * 0.25), 0.05);
  // The footprint's 90° puts the slot at (115, -46). Its own 90° lays it along X.
  const slot = triangles.flat().map(([x, y]) => [x / 1e4 + 120, y / 1e4 - 50]).filter(([x, y]) => Math.hypot(x - 115, y + 46) < 1.5);
  near(Math.max(...slot.map(p => p[0])) - Math.min(...slot.map(p => p[0])), 2, 0.05);
  near(Math.max(...slot.map(p => p[1])) - Math.min(...slot.map(p => p[1])), 1, 0.05);
});

test('KiCad 5 arcs round the corners and keep a cutout from becoming the board', () => {
  const line = (a, b, c, d) => `(gr_line (start ${a} ${b}) (end ${c} ${d}) (layer Edge.Cuts) (width 0.1))`;
  const arc = (x, y, u, v) => `(gr_arc (start ${x} ${y}) (end ${u} ${v}) (angle 90) (layer Edge.Cuts) (width 0.1))`;
  const boardBytes = kicad(`${line(105, 40, 135, 40)} ${arc(135, 45, 135, 40)} ${line(140, 45, 140, 55)} ${arc(135, 55, 140, 55)}
    ${line(135, 60, 105, 60)} ${arc(105, 55, 105, 60)} ${line(100, 55, 100, 45)} ${arc(105, 45, 100, 45)}
    (gr_circle (center 125 50) (end 128 50) (layer Edge.Cuts) (width 0.1))`);
  // The router takes the only drawing that closes by itself.
  const inspect = { ...plain.inspect, bounds_mm: { min_x: 122, max_x: 128, min_y: -53, max_y: -47, width: 6, height: 6 },
    outline_mm: [[122, -47], [128, -47], [128, -53], [122, -53]] };
  const { triangles, size_mm, skipped_openings } = buildSolids({ ...plain, boardBytes, inspect });
  assert.deepEqual([size_mm, skipped_openings], [[40, 20, 0.8], 0]);
  near(solids(triangles)[0], 0.8 * (800 - (4 - Math.PI) * 25 - Math.PI * 9), 0.1);
  near(Math.min(...triangles.flat().map(p => p[0])), -200_000);
});

test('Parts move with the board thickness, DNP and blind vias stay out, and tight pitches keep a gap', () => {
  for (const pitch of [1.27, 2, 2.5, 2.54]) {
    const pads = ['J1', 'J2'].flatMap((comp_ref, part) => [0, 1, 2].map(i => ({
      comp_ref, x_mm: 105 + i * pitch, y_mm: -44 - 10 * part, is_smd: false, drill_mm: 0.8, layers: [0, 1],
      shape: { kind: 'circle', cx: 0, cy: 0, r: 0.6 },
    })));
    const inspect = { ...plain.inspect, pads, components: ['J1', 'J2'].map(ref_des => ({ ref_des, x_mm: 0, y_mm: 0 })),
      vias: [{ x_mm: 120, y_mm: -50, drill_mm: 0.3 }, { x_mm: 125, y_mm: -50, drill_mm: 0.3 }] };
    const boardBytes = kicad(`(via blind (at 125 50) (size 0.6) (drill 0.3) (layers "F.Cu" "In1.Cu"))
      (footprint "A" (layer "F.Cu") (at 105 44) (property "Reference" "J1") (attr through_hole))
      (footprint "B" (layer "B.Cu") (at 105 54) (property "Reference" "J2") (attr through_hole dnp))`);
    const board = { ...plain, boardBytes, inspect };
    const model = buildSolids(board);
    assert.equal(solids(model.triangles).length, 4, 'The board and three pins, each touching its body in one point');
    assert.deepEqual([model.components, model.skipped_openings], [1, 1]);
    near(model.size_mm[2], 0.8 + 8.15);
    const { triangles, ...about } = model;
    assert.deepEqual(measureStl(board), about);
    [0, 1, 2].forEach(k => near(Math.max(...triangles.flat().map(p => p[k])) - Math.min(...triangles.flat().map(p => p[k])), about.size_mm[k] * 1e4));
  }
});

test('A board with 1,600 vias is built without a long wait', () => {
  const vias = Array.from({ length: 1600 }, (_, i) => ({ x_mm: 100.5 + i % 40, y_mm: -40.25 - Math.floor(i / 40) * 0.5, drill_mm: 0.3 }));
  const started = performance.now();
  const { triangles, skipped_openings } = buildSolids({ ...plain, inspect: { ...plain.inspect, format: 'dsn', vias } });
  assert.ok(performance.now() - started < 4000, 'It took 6 s with a full scan for each corner');
  assert.equal(skipped_openings, 0);
  assert.equal(triangles.length, 2 * (4 + 1600 * 14 - 2) + 2 * (4 + 1600 * 12));
});

test('Openings that overlap or cross the edge are counted and leave a closed board', () => {
  const via = (x_mm, y_mm, drill_mm) => ({ x_mm, y_mm, drill_mm });
  const inspect = { ...plain.inspect, format: 'dsn', vias: [
    via(110, -50, 3), via(110, -50, 1), via(111.6, -50, 0.6), via(100, -50, 1), via(300, -50, 1), via(120, -45, 0.4), via(120, -45, 0.4),
  ] };
  const { skipped_openings, triangles, board_mm } = buildSolids({ ...plain, inspect });
  assert.equal(skipped_openings, 2, 'Only the partial overlap and the drill on the edge');
  assert.deepEqual(board_mm, [40, 20, 1.6]);
  near(solids(triangles)[0], 1.6 * (800 - Math.PI * (1.5 ** 2 + 0.2 ** 2)), 0.2);
  const loose = kicad('(gr_line (start 110 50) (end 112 50) (layer "Edge.Cuts")) (gr_line (start 112 50) (end 112 52) (layer "Edge.Cuts"))');
  assert.equal(buildSolids({ ...plain, boardBytes: loose }).skipped_openings, 1);
  const pads = [{ x_mm: 104, y_mm: -44 }];
  const cutout = kicad('(gr_line (start 100 40) (end 140 40) (layer "Edge.Cuts")) (gr_circle (center 120 50) (end 123 50) (layer "Edge.Cuts"))');
  const wrong = [[117, -47], [123, -47], [123, -53], [117, -53]];
  assert.throws(() => buildSolids({ ...plain, boardBytes: cutout, inspect: { ...plain.inspect, pads, outline_mm: wrong } }), /closed board outline/);
});

test('Binary and ASCII describe the same closed Zigbee assembly in millimetres', async () => {
  for (const usbConnector of ['USB-C', 'USB-A']) {
    const project = createZigbeeProject({ usbConnector });
    const { filename, kicadPcbText } = compileProjectToKicad(project);
    const boardBytes = Buffer.from(kicadPcbText);
    const { inspect } = await inspectNative({ filename, boardBytes });
    const { symbols } = project.schematic;
    const board = { filename, boardBytes, inspect };
    const full = buildSolids(board, symbols), bare = buildSolids(board, symbols, { includeComponents: false });
    assert.ok(solids(full.triangles).length > full.components);
    assert.equal(solids(bare.triangles).length, 1);
    assert.equal(bare.components, 0);
    const { width, height } = inspect.bounds_mm;
    assert.deepEqual(bare.size_mm, [width, height, 1.6]);
    assert.deepEqual(full.board_mm, bare.size_mm);
    // The USB shell reaches past the edge and the SWD pins stand 8.15 mm above the board.
    assert.ok(full.size_mm[0] > width + (usbConnector === 'USB-A' ? 5 : 0.5));
    near(full.size_mm[2], 9.75);

    const facets = readBinary(binaryStl(full.triangles));
    assert.equal(facets.length, full.triangles.length);
    checkNormals(facets);
    bounds(facets).forEach(([low, high], k) => near(high - low, full.size_mm[k]));
    near(bounds(facets)[2][0], 0);
    const flat = readBinary(binaryStl(bare.triangles));
    bounds(flat).slice(0, 2).forEach(([low, high]) => near(low, -high)); // Centred on the board.

    const text = asciiStl(full.triangles, 'zigbee');
    assert.match(text, /^solid zigbee\nfacet normal /);
    assert.match(text, /endfacet\nendsolid zigbee\n$/);
    assert.ok(!/NaN|Infinity|e[+-]\d|-0\b(?!\.)/.test(text));
    const numbers = [...text.matchAll(/(?:normal|vertex) (.+)/g)].map(m => m[1].split(' ').map(Number));
    assert.equal(numbers.length, 4 * facets.length);
    numbers.forEach((p, i) => p.forEach((v, k) => near(v, facets[i >> 2][i % 4][k], 1e-4)));
  }
});

test('The module, push buttons and 1 × 6 header of a board made from scratch are closed solids', async () => {
  const project = esp32Project();
  const { filename, kicadPcbText } = compileProjectToKicad(project);
  const boardBytes = Buffer.from(kicadPcbText);
  const { inspect } = await inspectNative({ filename, boardBytes });
  const full = buildSolids({ filename, boardBytes, inspect }, project.schematic.symbols);
  assert.equal(full.components, 15);
  // Each lead, body, can and antenna strip is a solid of its own, which solids() checks one by one.
  assert.ok(solids(full.triangles).length > 60);
  assert.deepEqual(full.board_mm, [30, 40, 1.6]);
  // The header pins are the tallest part, as on the Zigbee board, and the module's can is 3.1 mm.
  near(full.size_mm[2], 9.75);
  checkNormals(readBinary(binaryStl(full.triangles)));
});

test('USB-A, AMS1117-3.3, CH340C, and E180-ZG120B give identical closed manifold solids with or without schematic symbols', async () => {
  let project = createBlankProject({ width_mm: 58, height_mm: 28, name: 'Alternative Catalog Parts' });
  project = addSymbol(project, { ref: 'J1', symbol_id: 'usb_a_4p' }).project;
  project = bindPart(project, { ref: 'J1', part: 'C2765195' }).project;
  project = addSymbol(project, { ref: 'U2', symbol_id: 'ldo_3v3_3p' }).project;
  project = bindPart(project, { ref: 'U2', part: 'ams1117_3v3' }).project;
  project = addSymbol(project, { ref: 'U1', symbol_id: 'usb_uart_bridge' }).project;
  project = bindPart(project, { ref: 'U1', part: 'ch340c' }).project;
  project = addSymbol(project, { ref: 'U3', symbol_id: 'zigbee_module' }).project;
  project = bindPart(project, { ref: 'U3', part: 'C518908' }).project;
  const { filename, kicadPcbText, placements } = compileProjectToKicad(project, { allowErcErrors: true });
  const boardBytes = Buffer.from(kicadPcbText);
  const { inspect } = await inspectNative({ filename, boardBytes });
  const board = { filename, boardBytes, inspect };
  const withSymbols = buildSolids(board, project.schematic.symbols);
  const importedOnly = buildSolids(board, []);
  assert.equal(withSymbols.components, 4);
  assert.equal(importedOnly.components, 4);
  assert.equal(withSymbols.triangles.length, importedOnly.triangles.length);
  assert.deepEqual(withSymbols.size_mm, importedOnly.size_mm);
  // USB-A Molex 48037-2200 shell extends 18.75 mm in -X from J1's placement origin.
  const j1 = placements.find(pl => pl.ref === 'J1');
  near(withSymbols.size_mm[0], 58 + Math.max(0, 18.75 - j1.at[0]), 0.1);
  assert.ok(solids(withSymbols.triangles).length > 50);
  checkNormals(readBinary(binaryStl(withSymbols.triangles)));
});

test('Every demo gives closed solids with parts on both sides, routed or not', async () => {
  for (const [demo, holes] of [['ecc83'], ['ecc83-dsn'], ['sonde_xilinx'], ['sonde_xilinx-dsn'], ['pic_programmer', [4.3, 4.3, 4.3, 4.3, 4.3, 4.3, 3.5]]]) {
    const files = loadDemoFiles(demo);
    const { inspect } = await inspectNative(files);
    const board = { ...files, inspect };
    const started = performance.now();
    const full = buildSolids(board);
    assert.ok(performance.now() - started < 3000, demo);
    assert.equal(full.skipped_openings, 0, demo);
    solids(full.triangles);
    const bare = buildSolids(board, [], { includeComponents: false });
    const [volume, ...others] = solids(bare.triangles);
    assert.equal(others.length, 0);
    const { width, height } = inspect.bounds_mm;
    near(bare.size_mm[0], width, 0.02);
    near(bare.size_mm[1], height, 0.02);
    // The Sonde DSN has no drill sizes at all.
    assert.ok(volume <= width * height * 1.6 + 0.1 && volume > width * height * 1.2, demo);
    if (holes) {
      // The inspection leaves out the seven unplated holes.
      const plated = buildSolids({ ...board, inspect: { ...inspect, format: 'dsn' } }, [], { includeComponents: false });
      near(solids(plated.triangles)[0] - volume, holes.reduce((sum, d) => sum + Math.PI * (d / 2) ** 2 * 1.6, 0), 2);
    }
    const { filename, data, info } = exportStl(board, []);
    assert.equal(filename, `${demo.replace('-dsn', '')}.stl`);
    assert.equal(readBinary(data).length, info.triangles);
  }
});

test('Agents get ASCII inline and a binary file on request, from an up-to-date PCB only', async () => {
  const session = createHeadlessSession();
  const call = async (name, args) => {
    const { content: [{ text }], isError } = await session.runTool(name, args);
    return isError ? { error: text } : JSON.parse(text);
  };
  await call('load_project', { preset: 'zigbee_dongle' });
  assert.match((await call('export_files', { kind: 'stl' })).error, /No board/);
  await call('compile_to_pcb', {});
  assert.match((await call('export_files', { kind: 'stl', include_components: 'no' })).error, /boolean/);
  assert.match((await call('export_files', { kind: 'stl' })).error, /64 KiB.*download: true.*include_components: false/);
  const file = await call('export_files', { kind: 'stl', download: true });
  assert.deepEqual([file.format, file.include_components, file.skipped_openings], ['binary', true, 0]);
  const saved = session.downloads.get(file.fileId);
  assert.equal(saved.contentType, 'model/stl');
  assert.equal(readBinary(saved.bytes).length, file.triangles);
  await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  assert.match((await call('export_files', { kind: 'stl', download: true })).error, /recompile/i);

  // A small bare board with few holes fits ASCII inline under 64 KiB.
  await call('load_project', { preset: 'blank', name: 'Small bare', width_mm: 30, height_mm: 20 });
  await call('add_symbol', { ref: 'R1', part: 'res_10k' });
  await call('set_no_connect', { pin: 'R1.1' });
  await call('set_no_connect', { pin: 'R1.2' });
  await call('compile_to_pcb', {});
  const bare = await call('export_files', { kind: 'stl', include_components: false });
  assert.equal(bare.format, 'ascii');
  assert.equal(bare.text.match(/endfacet/g).length, bare.triangles);
  assert.equal(bare.bytes, bare.text.length);
  assert.deepEqual(bare.size_mm, bare.board_mm);
});
