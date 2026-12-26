// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectNative, loadDemoFiles } from '../native-router.js';
import { createZigbeeProject } from '../../src/eda/project.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { buildBoardMesh } from '../../src/view/board-mesh.js';
import { boardRotation } from '../../src/view/board3d.js';

const board = {
  bounds_mm: { min_x: 100, max_x: 120, min_y: -50, max_y: -40, width: 20, height: 10 },
  layers: [{ name: 'F.Cu' }, { name: 'B.Cu' }],
};
function extent(vertices, axis) {
  let min = Infinity, max = -Infinity;
  for (let i = axis; i < vertices.length; i += 10) {
    min = Math.min(min, vertices[i]);
    max = Math.max(max, vertices[i]);
  }
  return [min, max].map(v => +v.toFixed(4));
}

test('A concave outline keeps every wall at full thickness and opens pad and via drills', () => {
  const outline = [[100, -40], [115, -40], [115, -42], [120, -42], [120, -50], [100, -50]];
  const mesh = buildBoardMesh({ ...board, outline_mm: outline,
    pads: [{ x_mm: 112, y_mm: -44, drill_mm: 1.1 }, { x_mm: 111, y_mm: -45, drill_mm: 0 }],
    vias: [{ x_mm: 104, y_mm: -48, drill_mm: 0.3 }],
  });
  assert.deepEqual(mesh.holes, [[112, -44, 0.55], [104, -48, 0.15]]);
  assert.deepEqual(mesh.outline, outline);
  assert.deepEqual(extent(mesh.vertices, 2), [-0.8, 0.8]);
  const corners = new Set();
  for (let i = 0; i < mesh.vertices.length; i += 10) {
    if (mesh.vertices[i + 9] < 0) corners.add([mesh.vertices[i] + 110, mesh.vertices[i + 1] - 45].join());
  }
  assert.deepEqual(corners, new Set(outline.map(p => p.join())));
});

test('A back-side chip uses only its two facing pads and extends below the laminate', () => {
  const pads = [[0, 115, -42], [1, 107, -44], [1, 107, -46]].map(([layer, x_mm, y_mm]) => ({
    comp_ref: 'C9', is_smd: true, x_mm, y_mm, layers: [layer],
    shape: { kind: 'rect', lx: -0.5, ly: -0.4, rx: 0.5, uy: 0.4 },
  }));
  const mesh = buildBoardMesh({ ...board, pads, components: [{ ref_des: 'C9', side: 'back', x_mm: 0, y_mm: 0 }] });
  assert.equal(mesh.shadows.length, 1);
  const [cap] = mesh.shadows;
  assert.deepEqual([cap.x, cap.y, cap.back], [107, -45, true]);
  assert.equal(Math.abs(cap.angle), Math.PI / 2);
  const [low, high] = extent(mesh.vertices, 2);
  assert.ok(low < -1.5);
  assert.equal(high, 0.8);
});

test('Zigbee assembly distinguishes USB shells, RF shield, SWD pins and rotated placement', async () => {
  for (const usbConnector of ['USB-C', 'USB-A']) {
    const project = createZigbeeProject({ usbConnector });
    const { filename, kicadPcbText } = compileProjectToKicad(project);
    const { inspect } = await inspectNative({ filename, boardBytes: Buffer.from(kicadPcbText) });
    const mesh = buildBoardMesh(inspect, project.schematic.symbols);
    assert.ok(mesh.vertices.every(Number.isFinite));
    assert.equal(mesh.holes.length, usbConnector === 'USB-C' ? 4 : 8);
    assert.equal(mesh.shadows.filter(s => s.y === -20.6).length, 4);
    assert.ok(mesh.shadows.some(s => s.x === 40.2 && s.y === -12 && s.width > 10));
    assert.equal(extent(mesh.vertices, 0)[0], usbConnector === 'USB-C' ? -26.75 : -32.55);
  }
  // Pin 1 of a 90° USB-C is 3.75 mm left and 1.8 mm above its origin.
  const part = createZigbeeProject().schematic.symbols.find(s => s.ref === 'J1');
  part.placement_mm = { x: 0, y: 0, rot: 90 };
  const pads = [106.25, 107.75, 109.25, 110.75, 112.25, 113.75].map((x_mm, i) => ({
    x_mm, y_mm: -43.2, comp_ref: 'J1', pin_name: String(i + 1), is_smd: true, layers: [0],
    shape: { kind: 'rect', lx: -0.4, ly: -0.8, rx: 0.4, uy: 0.8 },
  }));
  const { shadows: [shell] } = buildBoardMesh({ ...board, pads, components: [{ ref_des: 'J1' }] }, [part]);
  assert.deepEqual([shell.x, shell.y, shell.angle], [110, -47.2, Math.PI / 2]);
});

test('Imported KiCad and DSN boards use pad bounds even when origins and drill data differ', async () => {
  for (const demo of ['ecc83', 'ecc83-dsn', 'sonde_xilinx', 'sonde_xilinx-dsn', 'pic_programmer']) {
    const { inspect } = await inspectNative(loadDemoFiles(demo));
    const mesh = buildBoardMesh(inspect);
    assert.ok(mesh.vertices.every(Number.isFinite), demo);
    assert.ok(mesh.shadows.length >= 10, demo);
    assert.equal(mesh.shadows.some(s => s.back), !demo.startsWith('ecc83'), demo);
    if (demo.startsWith('ecc83')) {
      // P5 to P8 are mounting holes. They must stay clear of component bodies.
      assert.ok(mesh.shadows.every(s => s.x > 126 && s.x < 168), demo);
    }
  }
});

test('3D flip mirrors board X, keeps Y and reverses the surface normal after orbit', () => {
  const top = boardRotation(0.7, -0.4, 0), bottom = boardRotation(0.7, -0.4, Math.PI);
  for (let i = 0; i < 9; i++) {
    const sign = i >= 3 && i < 6 ? 1 : -1;
    assert.ok(Math.abs(bottom[i] - sign * top[i]) < 1e-10);
  }
  assert.ok(top[8] > 0 && bottom[8] < 0);
});
