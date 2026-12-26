// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectNative, loadDemoFiles } from '../native-router.js';
import { createZigbeeProject, setRequirement } from '../../src/eda/project.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import {
  assembleBoard,
  assembleGroups,
  assembleProgress,
  boardChecklistKey,
  compareRef,
  createAssembleStore,
  displayPackage,
  filterAssembleGroups,
  groupStatus,
  paddedGroupBounds,
  placedRefSet,
  refPlaceKey,
  toggleGroupPlaced,
  toggleRefPlaced,
} from '../../src/doc/assemble.js';
import { silkFootprints } from '../../src/view/fab.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => Object.fromEntries(map),
  };
}

test('compareRef sorts designators naturally and displayPackage cleans KiCad/DSN names', () => {
  assert.deepEqual(['R10', 'R2', 'R1', 'C12', 'C2', 'U1'].sort(compareRef), ['C2', 'C12', 'R1', 'R2', 'R10', 'U1']);
  assert.equal(displayPackage('Footprints:R_Axial_DIN0207_L6.3mm'), 'R_Axial_DIN0207_L6.3mm');
  assert.equal(displayPackage('sonde-xilinx:C_Disc::1'), 'C_Disc');
  assert.equal(displayPackage('QFN-28 / Bridge-8P'), 'QFN-28 / Bridge-8P');
});

test('Zigbee USB-C groups R1/R2 and C1/C2 together and computes progress and bounds', async () => {
  const project = createZigbeeProject();
  const { filename, kicadPcbText } = compileProjectToKicad(project);
  const boardBytes = Buffer.from(kicadPcbText);
  const { inspect } = await inspectNative({ filename, boardBytes });

  const groups = assembleGroups(inspect, project.schematic.symbols, boardBytes);
  assert.equal(groups.length, 10);

  const r5k1 = groups.find((g) => g.refs.includes('R1'));
  assert.deepEqual(r5k1.refs, ['R1', 'R2']);
  assert.equal(r5k1.value, '5.1k');
  assert.equal(r5k1.package, '0805');
  assert.equal(r5k1.mpn, '0805W8F5101T5E');
  assert.equal(r5k1.side, 'Top');
  assert.ok(Array.isArray(r5k1.bounds_mm) && r5k1.bounds_mm.length === 4);
  assert.ok(r5k1.bounds_mm[2] > r5k1.bounds_mm[0] && r5k1.bounds_mm[3] > r5k1.bounds_mm[1]);

  const c10u = groups.find((g) => g.refs.includes('C1'));
  assert.deepEqual(c10u.refs, ['C1', 'C2']);
  assert.equal(c10u.value, '10uF');

  const padded = paddedGroupBounds(r5k1.bounds_mm, inspect.bounds_mm);
  assert.ok(padded[2] - padded[0] >= 14);
  assert.ok(padded[3] - padded[1] >= 14);

  let placed = new Set();
  assert.deepEqual(assembleProgress(groups, placed), {
    placed: 0,
    total: 12,
    percent: 0,
    bySide: { Top: { placed: 0, total: 12 }, Bottom: { placed: 0, total: 0 } },
  });

  placed = toggleRefPlaced(placed, r5k1, 'R1', true);
  assert.deepEqual(groupStatus(r5k1, placed), { placed: 1, total: 2, state: 'partial' });
  assert.deepEqual([...placedRefSet(groups, placed)], ['R1']);
  placed = toggleGroupPlaced(placed, r5k1, true);
  assert.deepEqual(groupStatus(r5k1, placed), { placed: 2, total: 2, state: 'done' });
  assert.deepEqual([...placedRefSet(groups, placed)], ['R1', 'R2']);
  assert.equal(assembleProgress(groups, placed).placed, 2);
  assert.equal(assembleProgress(groups, placed).percent, 17);

  placed = toggleGroupPlaced(placed, r5k1, false);
  assert.deepEqual(groupStatus(r5k1, placed), { placed: 0, total: 2, state: 'todo' });
});

test('USB-C to USB-A swap does not mark the new USB-A J1 as placed while keeping unchanged parts', async () => {
  const usbc = createZigbeeProject({ usbConnector: 'USB-C' });
  const cCompiled = compileProjectToKicad(usbc);
  const cBytes = Buffer.from(cCompiled.kicadPcbText);
  const { inspect: cInspect } = await inspectNative({ filename: cCompiled.filename, boardBytes: cBytes });
  const cGroups = assembleGroups(cInspect, usbc.schematic.symbols, cBytes);

  const j1UsbC = cGroups.find((g) => g.refs.includes('J1'));
  const c1Group = cGroups.find((g) => g.refs.includes('C1'));
  let placed = toggleGroupPlaced(new Set(), j1UsbC, true);
  placed = toggleRefPlaced(placed, c1Group, 'C1', true);
  assert.equal(assembleProgress(cGroups, placed).placed, 2);

  // Swap to USB-A and recompile: J1 now has a different MPN/value/package, while C1 is unchanged.
  const { project: usba } = setRequirement(usbc, { key: 'usb_connector', value: 'USB-A' });
  const aCompiled = compileProjectToKicad(usba);
  const aBytes = Buffer.from(aCompiled.kicadPcbText);
  const { inspect: aInspect } = await inspectNative({ filename: aCompiled.filename, boardBytes: aBytes });
  const aGroups = assembleGroups(aInspect, usba.schematic.symbols, aBytes);

  const j1UsbA = aGroups.find((g) => g.refs.includes('J1'));
  assert.equal(groupStatus(j1UsbA, placed).state, 'todo', 'New USB-A J1 must not inherit USB-C checkmark');
  assert.equal(assembleProgress(aGroups, placed).placed, 1, 'Only unchanged C1 stays placed');
  assert.deepEqual([...placedRefSet(aGroups, placed)], ['C1']);
  // Undoing back to USB-C restores J1's checkmark.
  assert.equal(groupStatus(j1UsbC, placed).state, 'done');
});

test('paddedGroupBounds never inverts bounds for components placed outside the board outline', () => {
  const boardBounds = { min_x: 0, min_y: 0, max_x: 50, max_y: 30 };
  const outside = paddedGroupBounds([70, 10, 72, 12], boardBounds);
  assert.ok(outside[0] < 70 && outside[2] > 72, `X must cover [70, 72], got ${outside}`);
  assert.ok(outside[1] < 10 && outside[3] > 12, `Y must cover [10, 12], got ${outside}`);
  assert.ok(outside[2] > outside[0] && outside[3] > outside[1]);

  const leftOutside = paddedGroupBounds([-30, -25, -28, -23], boardBounds);
  assert.ok(leftOutside[0] < -30 && leftOutside[2] > -28);
  assert.ok(leftOutside[1] < -25 && leftOutside[3] > -23);
});

test('Bottom through-hole KiCad parts carry Bottom side into silkFootprints and flag duplicate refs', () => {
  const boardBytes = Buffer.from(`(kicad_pcb
    (footprint "R_Axial" (layer "B.Cu") (at 20 15 0)
      (property "Reference" "R3") (property "Value" "47K"))
    (footprint "R_Axial" (layer "F.Cu") (at 10 10 0)
      (property "Reference" "R1") (property "Value" "10K"))
    (footprint "R_Axial" (layer "F.Cu") (at 15 10 0)
      (property "Reference" "R1") (property "Value" "10K")))`);
  const inspect = {
    format: 'kicad_pcb',
    layers: [{ name: 'F.Cu' }, { name: 'B.Cu' }],
    pads: [
      { comp_ref: 'R3', is_smd: false, x_mm: 18, y_mm: -15, layers: [0, 1], shape: { kind: 'circle', cx: 0, cy: 0, r: 0.8 } },
      { comp_ref: 'R3', is_smd: false, x_mm: 22, y_mm: -15, layers: [0, 1], shape: { kind: 'circle', cx: 0, cy: 0, r: 0.8 } },
    ],
    components: [
      { ref_des: 'R3', side: 'front', x_mm: 20, y_mm: -15 },
      { ref_des: 'R1', side: 'front', x_mm: 10, y_mm: -10 },
    ],
  };
  const { groups, placementsMap, ambiguousRefs } = assembleBoard(inspect, [], boardBytes);
  assert.deepEqual(ambiguousRefs, ['R1']);
  const r3Group = groups.find((g) => g.refs.includes('R3'));
  assert.equal(r3Group.side, 'Bottom');
  const silk = silkFootprints(inspect, placementsMap);
  assert.equal(silk.find((s) => s.ref === 'R3').back, true, 'Bottom THT part must draw on Bottom in Fab');
});

test('ECC83 omits excluded mounting holes and groups matching resistors', async () => {
  const files = loadDemoFiles('ecc83');
  const { inspect } = await inspectNative(files);
  const groups = assembleGroups(inspect, [], files.boardBytes);

  const allRefs = groups.flatMap((g) => g.refs);
  assert.equal(allRefs.length, 11);
  for (const hole of ['P5', 'P6', 'P7', 'P8']) {
    assert.ok(!allRefs.includes(hole), `Mounting hole ${hole} must be omitted`);
  }
  const r15 = groups.find((g) => g.refs.includes('R1'));
  assert.deepEqual(r15.refs, ['R1', 'R2']);
  assert.equal(r15.value, '1.5K');
  assert.equal(r15.side, 'Top');
  assert.doesNotMatch(r15.package, /^Footprints:/);
});

test('Sonde Xilinx (KiCad & DSN) separates Top and Bottom sides and merges DSN image variants', async () => {
  for (const demo of ['sonde_xilinx', 'sonde_xilinx-dsn']) {
    const files = loadDemoFiles(demo);
    const { inspect } = await inspectNative(files);
    const groups = assembleGroups(inspect, [], files.boardBytes);

    const top = filterAssembleGroups(groups, 'Top');
    const bottom = filterAssembleGroups(groups, 'Bottom');
    assert.ok(top.length > 0, `${demo} has Top groups`);
    assert.equal(bottom.length, 1, `${demo} has Bottom J2`);
    assert.deepEqual(bottom[0].refs, ['J2']);
    assert.equal(bottom[0].side, 'Bottom');

    if (demo === 'sonde_xilinx-dsn') {
      // DSN ::1 suffixes are stripped so all axial resistors share one package group.
      const resGroup = top.find((g) => g.refs.includes('R1'));
      assert.ok(resGroup.refs.includes('R2') && resGroup.refs.includes('R5'), 'DSN ::1 variants merge');
      assert.equal(resGroup.refs[0], 'R1');
      assert.equal(resGroup.refs.at(-1), 'R14');
    } else {
      const r100 = top.find((g) => g.refs.includes('R1'));
      assert.equal(r100.value, '100');
      assert.deepEqual(r100.refs, ['R1', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14']);
    }
  }
});

test('createAssembleStore persists typed keys per board on standalone origin and stays memory-only on shared origin', () => {
  const ls = memoryStorage();
  const keyZb = boardChecklistKey({ project: { meta: { id: 'zigbee-dongle' } }, filename: 'zigbee.kicad_pcb' });
  const keyBoardA = boardChecklistKey({ filename: 'board.kicad_pcb', inspect: { bounds_mm: { width: 52, height: 24 } } });
  const keyBoardB = boardChecklistKey({ filename: 'board.kicad_pcb', inspect: { bounds_mm: { width: 80, height: 40 } } });
  assert.equal(keyZb, 'project:zigbee-dongle');
  assert.notEqual(keyBoardA, keyBoardB, 'Different-sized boards with the same filename get distinct keys');

  const gR = { id: 'Top|0805w8f5101t5e|5.1k|0805' };
  const gU = { id: 'Top||ecc83|valve_ecc-83-1' };
  const tokR1 = refPlaceKey(gR, 'R1');
  const tokR2 = refPlaceKey(gR, 'R2');
  const tokU1 = refPlaceKey(gU, 'U1');

  const store1 = createAssembleStore({ storage: ls, shared: false });
  assert.equal(store1.memoryOnly, false);
  store1.setPlaced(keyZb, [tokR2, tokR1, 'bare-legacy-ref']);
  store1.setPlaced(keyBoardA, [tokU1]);

  // Reloading creates a fresh store instance that hydrates only typed tokens from localStorage.
  const store2 = createAssembleStore({ storage: ls, shared: false });
  assert.deepEqual([...store2.getPlaced(keyZb)], [tokR1, tokR2]);
  assert.deepEqual([...store2.getPlaced(keyBoardA)], [tokU1]);

  store2.reset(keyZb);
  assert.deepEqual([...store2.getPlaced(keyZb)], []);
  assert.deepEqual([...store2.getPlaced(keyBoardA)], [tokU1]);

  // Shared origin (*.github.io) never reads from or writes to localStorage.
  const sharedStore = createAssembleStore({ storage: ls, shared: true });
  assert.equal(sharedStore.memoryOnly, true);
  assert.deepEqual([...sharedStore.getPlaced(keyBoardA)], [], 'Must ignore localStorage on shared origin');
  sharedStore.setPlaced(keyBoardA, [tokR1]);
  assert.deepEqual([...sharedStore.getPlaced(keyBoardA)], [tokR1]);
  assert.deepEqual(JSON.parse(ls.getItem('boardlab.assemble'))[keyBoardA], [tokU1], 'Must not write localStorage on shared origin');
});
