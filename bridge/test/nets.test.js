// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { searchNets, summarizeNets } from '../../src/doc/nets.js';

test('Net lengths follow every bend on every layer, framing outer edges in PCB mm', () => {
  const inspect = {
    layers: [{ name: 'F.Cu' }, { name: 'B.Cu' }],
    nets: [
      { id: 8, name: 'CLK', open_connections: 2, length_mm: 100, pin_count: 7, via_count: 8 },
      { id: 4, name: 'GND' },
      { id: 1, name: '' },
      { id: 2, name: 'unused' },
    ],
    traces: [
      { net_id: 8, layer: 0, width_mm: 0.5, pts: [[0, 0], [3, 4], [6, 0]] },
      { net_id: 8, layer: 0, width_mm: 1, pts: [[6, 0], [8, 0]] },
      { net_id: 8, layer: 1, width_mm: 1, pts: [[8, 0], [8, -3]] },
      { net_id: 1, layer: 0, width_mm: 1, pts: [[0, 0], [40, 0]] },
    ],
    pads: [
      { net_id: 8, x_mm: 0, y_mm: 0, shape: { kind: 'rect', lx: -2, ly: -1, rx: 2, uy: 1 } },
      { net_id: 8, x_mm: 8, y_mm: -3, shape: { kind: 'circle', cx: 0, cy: -1, r: 0.5 } },
      { net_id: 4, x_mm: 15, y_mm: 5, shape: { kind: 'path', pts: [[0, 1], [1, 0]], w: 1 } },
      { net_id: 0, x_mm: 500, y_mm: 500 },
    ],
    vias: [{ net_id: 8, x_mm: 8, y_mm: 0, radius_mm: 1 }, { net_id: 0, x_mm: 30, y_mm: 30 }],
    ratsnest: [{ net_id: 8, from: [0, 0], to: [50, 0], length_mm: 50 }],
  };
  const before = structuredClone(inspect);
  const nets = summarizeNets(inspect);
  assert.deepEqual(inspect, before);
  assert.deepEqual(nets.map(n => n.name), ['CLK', 'GND', 'unused']);
  const [clk, gnd, unused] = nets;
  assert.deepEqual([clk.length_mm, clk.via_count, clk.pad_count, clk.open_connections], [15, 1, 2, 2]);
  assert.deepEqual({ ...clk.length_by_layer_mm }, { 'F.Cu': 12, 'B.Cu': 3 });
  assert.deepEqual(clk.bounds_mm, [-2, -4.5, 9, 4.25]);
  assert.deepEqual([gnd.length_mm, gnd.pad_count, gnd.bounds_mm], [0, 1, [14.5, 4.5, 16.5, 6.5]]);
  assert.equal(unused.bounds_mm, null);
});

test('Net search uses the displayed name and NFKC, keeping distinct KiCad identifiers', () => {
  const nets = ['/VPP{slash}MCLR', '/VPP/MCLR', 'ＶＢＵＳ', 'GND'].map(name => ({ name }));
  assert.deepEqual(searchNets(nets, '  ｐ／mclR  ', 'name'), nets.slice(0, 2));
  assert.deepEqual(searchNets(nets, 'vbus', 'name'), [nets[2]]);
  assert.deepEqual(searchNets(nets, 'VPP{slash}MCLR', 'name'), nets.slice(0, 2));
  assert.deepEqual(searchNets(nets, 'NC', 'name'), []);
});

test('Net sorts use unrounded totals and alphabetical ties without changing the source order', () => {
  const nets = [
    { name: 'D10', length_mm: 1.03, open_connections: 0, via_count: 1 },
    { name: 'D2', length_mm: 1.02, open_connections: 0, via_count: 2 },
    { name: 'CLK', length_mm: 0, open_connections: 2, via_count: 0 },
  ];
  const names = (sort, query = '') => searchNets(nets, query, sort).map(n => n.name);
  assert.deepEqual(names('name'), ['CLK', 'D2', 'D10']);
  assert.deepEqual(names('length'), ['D10', 'D2', 'CLK']);
  assert.deepEqual(names('open'), ['CLK', 'D2', 'D10']);
  assert.deepEqual(names('vias'), ['D2', 'D10', 'CLK']);
  assert.deepEqual(names('vias', 'd'), ['D2', 'D10']);
  assert.deepEqual(nets.map(n => n.name), ['D10', 'D2', 'CLK']);
});
