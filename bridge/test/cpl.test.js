// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectNative, loadDemoFiles } from '../native-router.js';
import { createZigbeeProject } from '../../src/eda/project.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { cplCsv } from '../../src/doc/cpl.js';

const header = 'Designator,Val,Package,Mid X,Mid Y,Rotation,Layer\r\n';

test('CPL uses the compiled inspection in Gerber mm, with one row per reference', async () => {
  const project = createZigbeeProject();
  const { symbols } = project.schematic;
  const r1 = symbols.find(s => s.ref === 'R1');
  r1.placement_mm.rot = -90;
  const { filename, kicadPcbText } = compileProjectToKicad(project);
  const boardBytes = Buffer.from(kicadPcbText);
  const { inspect } = await inspectNative({ filename, boardBytes });
  r1.placement_mm = { x: 0, y: 0, rot: 180 };
  const csv = cplCsv({ inspect, boardBytes }, symbols);
  assert.ok(csv.startsWith(header));
  assert.equal(csv.split('\r\n').length, 14);
  assert.ok(csv.includes('J1,USB-C 2.0,USB-C 16P SMD,4.4,-12,0,Top\r\n'));
  assert.ok(csv.includes('U3,E18-MS1-PCB,SMD Module 23×14.1 mm,38.4,-12,0,Top\r\n'));
  assert.ok(csv.includes('R1,5.1k,0805,13.2,-11,270,Top\r\n'));
  assert.ok(csv.includes('R2,5.1k,0805,13.2,-14.5,0,Top\r\n'));
  assert.ok(csv.includes('U1,CP2102N,QFN-28-EP (5×5 mm),20,-13,0,Top\r\n'));
});

test('ECC83 keeps real rotations, uses centres instead of pin 1 and omits the four mounting holes', async () => {
  const files = loadDemoFiles('ecc83');
  const { inspect } = await inspectNative(files);
  const csv = cplCsv({ ...files, inspect });
  assert.equal(csv.split('\r\n').length, 13);
  assert.doesNotMatch(csv, /MOUNTING_HOLE|P[5-8],/);
  assert.ok(csv.includes('C1,10uF,Footprints:CP_Radial_D10.0mm_P5.00mm,141.605,-97.195,90,Top\r\n'));
  assert.ok(csv.includes('U1,ECC83,Footprints:Valve_ECC-83-1,149.225,-113.665,0,Top\r\n'));
});

test('CPL handles legacy modules, bottom parts, DNP, quotes and spreadsheet text', () => {
  const boardBytes = Buffer.from(`(kicad_pcb
    (module "SOT,23" (layer B.Cu) (at 2.5 13 -45.5)
      (fp_text reference Q3) (fp_text value "=A1,\\"quoted\\""))
    (footprint "R" (property "Reference" "R1") (attr smd dnp))
    (footprint "Hole" (property "Reference" "H") (attr exclude_from_pos_files))
    (footprint "Hole" (property "Reference" "H") (attr exclude_from_pos_files)))`);
  const inspect = { format: 'kicad_pcb', components: [
    { ref_des: 'Q3', side: 'front', x_mm: 2.5, y_mm: -13, rotation_deg: 0 },
    { ref_des: 'R1', side: 'front', x_mm: 12, y_mm: -6, rotation_deg: 0 },
    { ref_des: 'H', side: 'front', x_mm: 5, y_mm: -5, rotation_deg: 0 },
  ] };
  assert.equal(cplCsv({ inspect, boardBytes }), header + `Q3,"'=A1,""quoted""","SOT,23",2.5,-13,314.5,Bottom\r\n`);
});

test('CPL refuses DSN, ambiguous references, empty or non-finite placement data', () => {
  const c = { ref_des: 'C1', x_mm: 1, y_mm: NaN };
  const inspect = { format: 'kicad_pcb', components: [c] };
  assert.throws(() => cplCsv({ inspect: { ...inspect, format: 'dsn' } }), /KiCad/);
  assert.throws(() => cplCsv({ inspect }), /Missing placement/);
  inspect.components.push(c);
  assert.throws(() => cplCsv({ inspect }), /unique reference/);
  inspect.components = [];
  assert.throws(() => cplCsv({ inspect }), /no components/);
});
