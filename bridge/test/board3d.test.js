// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectNative, loadDemoFiles } from '../native-router.js';
import { createZigbeeProject } from '../../src/eda/project.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { buildBoardMesh } from '../../src/view/board-mesh.js';
import { boardRotation, pickComponent } from '../../src/view/board3d.js';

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
    const boardBytes = Buffer.from(kicadPcbText);
    const { inspect } = await inspectNative({ filename, boardBytes });
    const mesh = buildBoardMesh(inspect, project.schematic.symbols, boardBytes);
    assert.ok(mesh.vertices.every(Number.isFinite));
    assert.equal(mesh.holes.length, usbConnector === 'USB-C' ? 8 : 6);
    assert.equal(mesh.shadows.filter(s => s.y === -21.3).length, 4);
    assert.ok(mesh.shadows.some(s => s.x === 38.4 && s.y === -12 && s.width >= 23));
    assert.ok(Math.abs(extent(mesh.vertices, 0)[0] - (usbConnector === 'USB-C' ? -26.63 : -40.35)) < 0.01);
  }
  // Pin 5 (CC1, unique land at local [2.665, -1.25]) of a 90° USB-C lies 1.25 mm left and 2.665 mm above its origin.
  const part = createZigbeeProject().schematic.symbols.find(s => s.ref === 'J1');
  part.placement_mm = { x: 0, y: 0, rot: 90 };
  const pads = [
    { x_mm: 107.55, y_mm: -42.335, comp_ref: 'J1', pin_name: '1', is_smd: true, layers: [0], shape: { kind: 'rect', lx: -0.3, ly: -0.725, rx: 0.3, uy: 0.725 } },
    { x_mm: 108.75, y_mm: -42.335, comp_ref: 'J1', pin_name: '5', is_smd: true, layers: [0], shape: { kind: 'rect', lx: -0.15, ly: -0.725, rx: 0.15, uy: 0.725 } },
    { x_mm: 111.75, y_mm: -42.335, comp_ref: 'J1', pin_name: '6', is_smd: true, layers: [0], shape: { kind: 'rect', lx: -0.15, ly: -0.725, rx: 0.15, uy: 0.725 } },
  ];
  const { shadows: [shell] } = buildBoardMesh({ ...board, pads, components: [{ ref_des: 'J1' }] }, [part]);
  assert.ok(Math.abs(shell.x - 110) < 1e-6);
  assert.ok(Math.abs(shell.y - -46.38) < 1e-6);
  assert.equal(shell.angle, Math.PI / 2);
});

test('Imported KiCad and DSN boards use pad bounds even when origins and drill data differ', async () => {
  for (const demo of ['ecc83', 'ecc83-dsn', 'sonde_xilinx', 'sonde_xilinx-dsn', 'pic_programmer']) {
    const { inspect } = await inspectNative(loadDemoFiles(demo));
    const mesh = buildBoardMesh(inspect);
    assert.ok(mesh.vertices.every(Number.isFinite), demo);
    assert.ok(mesh.shadows.length >= 10, demo);
    if (demo.endsWith('-dsn')) {
      for (const { placement } of mesh.components) {
        assert.ok(placement.point_mm.every(v => Number(v.toFixed(4)) === v));
      }
    }
    assert.equal(mesh.shadows.some(s => s.back), !demo.startsWith('ecc83'), demo);
    if (demo.startsWith('ecc83')) {
      // P5 to P8 are mounting holes. They must stay clear of component bodies.
      assert.ok(mesh.shadows.every(s => s.x > 126 && s.x < 168), demo);
    }
  }
});

test('A bottom through-hole part and its legend use the KiCad side even when both pads span every layer', () => {
  const pads = [106, 108].map(x_mm => ({
    comp_ref: 'R1', is_smd: false, x_mm, y_mm: -45, layers: [0, 1],
    shape: { kind: 'circle', cx: 0, cy: 0, r: 0.6 },
  }));
  const components = [{ ref_des: 'R1', side: 'front', x_mm: 107, y_mm: -45 }];
  const bytes = Buffer.from('(kicad_pcb (footprint "Axial" (layer "B.Cu") (at 107 45 180) (property "Reference" "R1")))');
  const mesh = buildBoardMesh({ ...board, format: 'kicad_pcb', pads, components }, [], bytes);
  assert.equal(mesh.silk[0].back, true);
  assert.equal(mesh.components[0].placement.side, 'Bottom');
  assert.ok(mesh.components[0].max[2] <= -0.8);
});

test('3D flip mirrors board X, keeps Y and reverses the surface normal after orbit', () => {
  const top = boardRotation(0.7, -0.4, 0), bottom = boardRotation(0.7, -0.4, Math.PI);
  for (let i = 0; i < 9; i++) {
    const sign = i >= 3 && i < 6 ? 1 : -1;
    assert.ok(Math.abs(bottom[i] - sign * top[i]) < 1e-10);
  }
  assert.ok(top[8] > 0 && bottom[8] < 0);
});

test('Boxes cover only their own solids and picking respects the board, side and perspective', () => {
  const pads = [106, 108].map(x_mm => ({
    comp_ref: 'C9', is_smd: true, x_mm, y_mm: -45, layers: [1],
    shape: { kind: 'rect', lx: -0.5, ly: -0.4, rx: 0.5, uy: 0.4 },
  }));
  const mesh = buildBoardMesh({ ...board, pads, components: [
    { ref_des: 'C9', side: 'back', x_mm: 107, y_mm: -45, rotation_deg: -180 },
  ] });
  const [cap] = mesh.components;
  assert.equal(cap.placement.ref, 'C9');
  assert.equal(cap.placement.side, 'Bottom');
  assert.equal(cap.placement.rotation_deg, 180);
  assert.deepEqual(cap.placement.point_mm, [107, -45]);
  assert.ok(cap.max[2] <= -0.8 && cap.min[2] < -1.4);
  assert.equal(cap.start, mesh.wallEnd);
  assert.equal(cap.end * 10, mesh.vertices.length);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual([cap.min[i], cap.max[i]].map(v => +v.toFixed(4)),
      extent(mesh.vertices.subarray(cap.start * 10), i));
  }
  const camera = {
    rotation: boardRotation(0, 0, 0), size: [0.1, 0.2], shift: [0.1, -0.2],
    distance: 45, width: 400, height: 200,
  };
  assert.equal(pickComponent(mesh, camera, 160, 120), null, 'Top face hides C9');
  camera.rotation = boardRotation(0, 0, Math.PI);
  assert.equal(pickComponent(mesh, camera, 280, 120), cap);
  assert.equal(pickComponent(mesh, camera, 160, 120), null);
  camera.rotation = boardRotation(0.7, -0.39, Math.PI);
  camera.size = [0.21, 0.42];
  const m = camera.rotation;
  const w = 1 - (-3 * m[2] - 1.5 * m[8]) / 45;
  assert.equal(pickComponent(mesh, camera, 220 + 42 * (-3 * m[0] - 1.5 * m[6]) / w,
    120 - 42 * (-3 * m[1] - 1.5 * m[7]) / w), cap);
});

test('A ray through a gap in the nearest box reaches the part behind it', () => {
  const vertices = new Float32Array(60);
  for (const [i, z] of [2, 4].entries()) {
    vertices.set([-2, -2, z], i * 30);
    vertices.set([2, -2, z], i * 30 + 10);
    vertices.set([i ? -2 : 2, 2, z], i * 30 + 20);
  }
  const [rear, front] = [2, 4].map((z, i) => ({
    start: 3 * i, end: 3 * i + 3, min: [-2, -2, z], max: [2, 2, z],
  }));
  const mesh = { vertices, components: [rear, front] };
  const camera = { rotation: boardRotation(0, 0, 0), distance: 50, size: [0.1, 0.1], shift: [0, 0], width: 200, height: 200 };
  assert.equal(pickComponent(mesh, camera, 100, 110), front);
  assert.equal(pickComponent(mesh, camera, 110, 100), rear);
  assert.equal(pickComponent(mesh, camera, 100, 90), null);
  assert.equal(pickComponent(mesh, camera, 100, 100), front, 'Parallel to both X and Y slabs');
});

test('Back-mounted BoardLab packages mirror asymmetric pin-1 dots and E180 IPEX receptacle across local V', () => {
  const mkMesh = (fpId, back) => {
    const pads = [
      { comp_ref: 'U1', pin_name: '1', is_smd: true, x_mm: 109, y_mm: back ? -46 : -44, layers: [back ? 1 : 0], shape: { kind: 'rect', lx: -0.5, ly: -0.3, rx: 0.5, uy: 0.3 } },
      { comp_ref: 'U1', pin_name: '2', is_smd: true, x_mm: 111, y_mm: back ? -44 : -46, layers: [back ? 1 : 0], shape: { kind: 'rect', lx: -0.5, ly: -0.3, rx: 0.5, uy: 0.3 } },
    ];
    const layer = back ? 'B.Cu' : 'F.Cu';
    const bytes = Buffer.from(`(kicad_pcb (footprint "${fpId}" (layer "${layer}") (at 110 45 0) (property "Reference" "U1")))`);
    return buildBoardMesh({ ...board, format: 'kicad_pcb', pads, components: [{ ref_des: 'U1', side: back ? 'back' : 'front', x_mm: 110, y_mm: -45 }] }, [], bytes);
  };
  // Check the peak-Z feature (pin-1 dot or IPEX center pin) flips its Y coordinate sign across board center (y = -45 => local 0).
  for (const fpId of [
    'BoardLab:QFN-28-1EP_5x5mm_P0.5mm_EP3.35x3.35mm',
    'BoardLab:SOT-223-3_TabPin2',
    'BoardLab:SOT-23-5',
    'BoardLab:SOIC-16_3.9x9.9mm_P1.27mm',
    'BoardLab:E180-ZG120B',
  ]) {
    const top = mkMesh(fpId, false);
    const bot = mkMesh(fpId, true);
    const peakY = (m, sign) => {
      let bestZ = -Infinity, sumY = 0, n = 0;
      const v = m.vertices;
      for (let i = m.wallEnd * 10; i < v.length; i += 10) {
        const z = v[i + 2] * sign;
        if (z > bestZ + 1e-4) { bestZ = z; sumY = v[i + 1]; n = 1; }
        else if (Math.abs(z - bestZ) <= 1e-4) { sumY += v[i + 1]; n++; }
      }
      return sumY / n;
    };
    const topY = peakY(top, 1);
    const botY = peakY(bot, -1);
    assert.ok(topY > 0.5 && Math.abs(botY + topY) < 1e-3, `${fpId}: topY=${topY}, botY=${botY}`);
  }
});
