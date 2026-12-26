// SPDX-License-Identifier: GPL-3.0-only
// Record canvas work deterministically without making CI depend on machine speed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createBoard2D } from '../../src/view/board2d.js';
import { createSchematic2D } from '../../src/view/schematic2d.js';
import { canvasPalette } from '../../src/theme.js';

globalThis.window = { devicePixelRatio: 1 };
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null } });
globalThis.ResizeObserver = class { observe() {} };

function mockCanvas() {
  const events = {};
  const strokes = [];
  const labels = [];
  const ctx = {
    frames: 0,
    setTransform() { this.frames++; labels.length = 0; },
    stroke() { strokes.push(this.strokeStyle); },
    fillText(text) { labels.push(text); },
    measureText(text) { return { width: text.length * 7 }; },
    setLineDash() {}, closePath() {}, roundRect() {},
    save() {}, restore() {}, fillRect() {}, beginPath() {},
    moveTo() {}, lineTo() {}, arc() {}, fill() {},
  };
  return {
    ctx, strokes, labels, resets: 0, hidden: false,
    set width(value) { this.resets++; },
    set height(value) { this.resets++; },
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 400 }),
    addEventListener(type, cb) { events[type] = cb; },
    tap(clientX = 200, clientY = 200) {
      const point = { pointerId: 1, clientX, clientY, button: 0 };
      events.pointerdown(point);
      events.pointerup({ ...point, type: 'pointerup' });
    },
    toDataURL: () => 'data:image/png;base64,',
  };
}

const board = {
  design_name: 'test',
  bounds_mm: { min_x: 0, min_y: 0, max_x: 100, max_y: 100, width: 100, height: 100 },
  layers: [{ name: 'F.Cu' }, { name: 'B.Cu' }],
  nets: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
};

for (const create of [createBoard2D, createSchematic2D]) {
  test(`${create.name}: unchanged bounds keep the bitmap, DPR changes resize, hidden canvases skip drawing`, () => {
    window.devicePixelRatio = 1;
    const canvas = mockCanvas();
    const view = create(canvas);
    const resets = canvas.resets;
    const frames = canvas.ctx.frames;
    view.resize();
    assert.equal(canvas.resets, resets);
    assert.equal(canvas.ctx.frames, frames);
    window.devicePixelRatio = 2;
    view.resize();
    assert.ok(canvas.resets > resets);
    assert.equal(canvas.ctx.frames, frames + 1);
    canvas.hidden = true;
    view.draw();
    assert.equal(canvas.ctx.frames, frames + 1);
    window.devicePixelRatio = 1;
  });
}

test('Ruler picks the nearest visible pad or via, and keeps only taps in board mm', () => {
  const canvas = mockCanvas();
  const fail = () => assert.fail('Measuring must not select or mark copper');
  const view = createBoard2D(canvas, { onSelect: fail, onMark: fail });
  const pcb = {
    ...board,
    pads: [{ x_mm: 50, y_mm: 50, is_smd: true, layers: [0] }],
    vias: [{ x_mm: 52, y_mm: 50 }, { x_mm: 53, y_mm: 54 }],
  };
  view.setData(pcb);
  view.setTool('measure');
  // At Fit the scale is 3.36 CSS pixels per mm. Both first targets are in range.
  canvas.tap(202, 200);
  canvas.tap(210, 188);
  assert.deepEqual(canvas.labels, ['Δx 3.000   Δy 4.000', '5.000 mm']);
  view.zoomBy(2);
  view.setData(pcb, null, { front: false });
  assert.deepEqual(canvas.labels, ['Δx 3.000   Δy 4.000', '5.000 mm']);
  view.fit();
  canvas.tap(202, 200);
  assert.deepEqual(canvas.labels, [], 'Third tap starts over');
  canvas.tap(210, 188);
  assert.deepEqual(canvas.labels, ['Δx 1.000   Δy 4.000', '4.123 mm']);
  view.zoomBy(2);
  canvas.tap(200, 200); // Hidden pad, nearest via now 13.44 px away.
  canvas.tap(200, 233.6);
  assert.deepEqual(canvas.labels, ['Δx 0.000   Δy -5.000', '5.000 mm']);
  view.setData({ ...pcb });
  assert.equal(view.hasMeasurement, false, 'A different inspection can have the same design name');
  assert.deepEqual(canvas.labels, []);
});

test('Pads on hidden layers cannot intercept a tap on visible copper', () => {
  const canvas = mockCanvas();
  let hit;
  const view = createBoard2D(canvas, { onSelect: sel => { hit = sel; } });
  const pad = { id: 1, is_smd: true, x_mm: 50, y_mm: 50, net_id: 1, layers: [0] };
  const pcb = { ...board, pads: [pad], traces: [{ layer: 1, net_id: 2, pts: [[40, 50], [60, 50]] }] };
  for (const [options, kind, net] of [
    [{}, 'pad', 'A'],
    [{ front: false }, 'trace', 'B'],
    [{ front: true, pads: false }, 'trace', 'B'],
    [{ back: false }, undefined, undefined],
  ]) {
    view.setData(pcb, null, options);
    canvas.tap();
    assert.equal(hit?.kind, kind);
    assert.equal(hit?.net, net);
  }
  const through = { ...pad, is_smd: false, layers: [0, 1] };
  view.setData({ ...pcb, pads: [through] }, null, { front: false, back: false, pads: true });
  canvas.tap();
  assert.equal(hit.kind, 'pad');
});

test('Zoom skips offscreen traces but retains crossings, bends and wide edges in layer order', () => {
  const canvas = mockCanvas();
  const view = createBoard2D(canvas);
  const traces = [
    { layer: 0, net_id: 1, pts: [[0, 50], [100, 50]] },
    { layer: 1, net_id: 2, pts: [[2, 1], [49, 50], [2, 90]] },
    { layer: 1, net_id: 1, pts: [[19, 40], [19, 60]], width_mm: 4 },
    { layer: 0, net_id: 2, pts: [[3, 10], [4, 50]] },
  ];
  const original = structuredClone(traces);
  const pcb = { ...board, traces };
  view.setData(pcb, null, { highlight_net: 'B' });
  assert.equal(canvas.strokes.length, 4);
  canvas.strokes.length = 0;
  view.zoomBy(2);
  const pal = canvasPalette();
  assert.deepEqual(canvas.strokes, [pal.highlight, pal.botCopper, pal.topCopper]);
  assert.deepEqual(traces, original);

  // The same design name can refer to a different revision in an MCP screenshot.
  const other = { ...board, nets: [{ id: 1, name: 'B' }], traces: [traces[0]] };
  const offscreen = mockCanvas();
  globalThis.document = { createElement: () => offscreen };
  view.screenshot({ targetInspect: other });
  assert.deepEqual(offscreen.strokes, [pal.highlight]);
  canvas.strokes.length = 0;
  view.setData(pcb, null, { front: false });
  assert.deepEqual(canvas.strokes, [pal.highlight, pal.botCopper]);
  canvas.strokes.length = 0;
  view.setData(other, null, { front: true });
  assert.deepEqual(canvas.strokes, [pal.highlight]);
});
