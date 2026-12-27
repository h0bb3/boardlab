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
    setLineDash() {}, closePath() {}, roundRect() {}, strokeRect() {},
    save() {}, restore() {}, fillRect() {}, rect() {}, beginPath() {}, clip() {},
    createLinearGradient() { return { addColorStop() {} }; },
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
    drag(x, y, clientX, clientY) {
      events.pointerdown({ pointerId: 1, clientX: x, clientY: y, button: 0 });
      const end = { pointerId: 1, clientX, clientY, button: 0 };
      events.pointermove({ ...end, buttons: 1 });
      events.pointerup({ ...end, type: 'pointerup' });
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

test('Net framing fits the visible canvas between overlays and keeps the selected side', () => {
  const canvas = mockCanvas();
  const view = createBoard2D(canvas, { visibleBounds: () => [100, 360] });
  const pads = [
    { net_id: 1, x_mm: 11, y_mm: 24 },
    { net_id: 1, x_mm: 19, y_mm: 6 },
  ].map(p => ({ ...p, shape: { kind: 'circle', r: 1 } }));
  view.setData({ ...board, pads }, null, { highlight_net: 'A' });
  view.flip();
  const circles = [];
  canvas.ctx.arc = (x, y, r) => circles.push([x, y, r].map(Math.round));
  view.focusBounds([10, 5, 20, 25]);
  // 260 px visible, 84% occupied. The upper left pad appears on the right.
  assert.deepEqual(circles, [[244, 132, 11], [156, 328, 11]]);
  assert.equal(view.flipped, true);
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

test('Flip paints whole layers in depth order and picks the exposed copper at overlaps', () => {
  const canvas = mockCanvas();
  const { ctx } = canvas;
  const pal = canvasPalette();
  const paint = [], boxes = [];
  ctx.fill = () => paint.push(ctx.fillStyle);
  ctx.stroke = () => paint.push(ctx.strokeStyle);
  ctx.rect = ctx.roundRect = (x, y, w, h) => {
    if (![pal.padTop, pal.padBot].includes(ctx.fillStyle)) return;
    boxes.push([x, y, w, h].map(Math.round));
  };
  let hit;
  const view = createBoard2D(canvas, { onSelect: p => { hit = p; }, onMark: p => { hit = p; } });
  const pcb = {
    ...board,
    zones: [0, 1].map(layer => ({ layer, pts: [[0, 0], [100, 0], [100, 100]] })),
    traces: [1, 0].map(layer => ({ layer, net_id: layer + 1, width_mm: 1, pts: [[10, 50], [80, 50]] })),
    pads: [0, 1].map(layer => ({
      id: layer, is_smd: true, x_mm: 25, y_mm: 50, net_id: layer + 1, layers: [layer],
      shape: { kind: layer ? 'oval' : 'rect', lx: -3, rx: 3, ly: -1, uy: 1, ax: -2, ay: 0, bx: 2, by: 0, r: 1 },
    })),
  };
  const original = structuredClone(pcb);
  const front = [pal.zoneTop, pal.topCopper, pal.padTop];
  const back = [pal.zoneBot, pal.botCopper, pal.padBot];
  const colors = () => paint.splice(0).filter(c => front.includes(c) || back.includes(c));
  view.setData(pcb);
  assert.deepEqual(colors(), [...back, ...front]);
  assert.deepEqual(boxes.splice(0), Array(2).fill([106, 197, 20, 7]));
  canvas.tap(116, 200);
  assert.equal(hit.net, 'A');
  view.flip();
  assert.deepEqual(colors(), [...front, ...back]);
  assert.deepEqual(boxes.splice(0), Array(2).fill([274, 197, 20, 7]));
  canvas.tap(284, 200);
  assert.deepEqual([hit.kind, hit.net, hit.point_mm], ['pad', 'B', [25, 50]]);
  canvas.tap(116, 200);
  assert.deepEqual([hit.layer, hit.point_mm], ['B.Cu', [75, 50]]);
  const frontPadOnly = { ...pcb, pads: [pcb.pads[0]] };
  view.setData(frontPadOnly);
  canvas.tap(284, 200);
  assert.equal(hit.layer, 'B.Cu', 'The back trace crosses a front pad');
  view.setData(pcb);
  view.setTool('mark');
  canvas.tap(284, 200);
  assert.equal(hit.layer, 'B.Cu');
  view.setData(pcb, null, { back: false });
  canvas.drag(322, 190, 314, 210); // Only the mirrored trace reaches this box.
  assert.deepEqual(hit.tracks.map(t => t.layer), ['F.Cu']);
  assert.deepEqual(pcb, original);
});

test('A direct hit on a long pad beats a closer centre and follows layer order on either side', () => {
  const canvas = mockCanvas();
  let hit;
  const view = createBoard2D(canvas, { onSelect: p => { hit = p; } });
  const front = { id: 1, is_smd: true, x_mm: 25, y_mm: 50, layers: [0],
    shape: { kind: 'rect', lx: -1, rx: 1, ly: -1, uy: 1 } };
  for (const shape of [
    { kind: 'rect', lx: -11, rx: 11, ly: -1, uy: 1 },
    { kind: 'oval', lx: -11, rx: 11, ly: -1, uy: 1, ax: -10, ay: 0, bx: 10, by: 0, r: 1 },
    { kind: 'circle', cx: -10, cy: 0, r: 4 },
    { kind: 'poly', pts: [[-11, -1], [11, -1], [11, 1], [-11, 1]] },
    { kind: 'path', pts: [[-10, 0], [10, 0]], w: 2 },
  ]) {
    const back = { ...front, id: 2, x_mm: 35, layers: [1], shape };
    view.setData({ ...board, pads: [front, back] });
    canvas.tap(116, 200); // x = 25 mm, both pads
    assert.equal(hit?.id, 1, shape.kind);
    canvas.tap(126, 200); // x ≈ 28 mm, only the far pad, outside its centre tolerance
    assert.equal(hit?.id, 2, shape.kind);
    view.flip();
    canvas.tap(284, 200);
    assert.equal(hit?.id, 2, shape.kind);
    view.flip();
  }
});

test('Bottom view keeps the zoom anchor, pan direction, DRC focus and signed ruler offsets', () => {
  const canvas = mockCanvas();
  let hit;
  const view = createBoard2D(canvas, { onSelect: p => { hit = p; } });
  const pcb = {
    ...board,
    pads: [{ x_mm: 25, y_mm: 50, is_smd: true, layers: [1] }],
    vias: [{ x_mm: 40, y_mm: 70 }],
  };
  view.setData(pcb, { issues: [{ id: 'drc-1', location_mm: [25, 50] }] });
  view.flip();
  view.zoomBy(4, 284, 200);
  canvas.tap(284, 200);
  assert.equal(hit?.id, 'drc-1');
  canvas.drag(284, 200, 320, 160);
  canvas.tap(320, 160);
  assert.equal(hit?.id, 'drc-1');
  view.focusPoint(40, 70);
  canvas.tap();
  assert.equal(hit?.kind, 'via');
  view.fit();
  view.setTool('measure');
  canvas.tap(283, 202);
  canvas.tap(236, 135);
  const expected = ['Δx 15.000   Δy 20.000', '25.000 mm'];
  assert.deepEqual(canvas.labels, expected);
  view.flip();
  assert.deepEqual(canvas.labels, expected);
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

test('Fab uses the exposed face for silk, copper, picking, area marks and ruler snaps', () => {
  const pcb = {
    ...board,
    outline_mm: [[0, 0], [100, 0], [100, 100], [0, 100]],
    layers: [{ name: 'F.Cu' }, { name: 'In1.Cu' }, { name: 'B.Cu' }],
    components: [
      { ref_des: 'J{slash}1', side: 'front', x_mm: 25, y_mm: 50 },
      { ref_des: 'U2', side: 'back', x_mm: 75, y_mm: 50 },
    ],
    pads: [
      { id: 1, x_mm: 25, is_smd: true, layers: [0], net_id: 1, comp_ref: 'J{slash}1' },
      { id: 2, x_mm: 75, is_smd: true, layers: [2], net_id: 2, comp_ref: 'U2' },
      { id: 3, x_mm: 50, is_smd: false, drill_mm: 1, layers: [0, 1, 2] },
      { id: 4, x_mm: 10, is_smd: true, layers: [1, 2] },
    ].map(p => ({ ...p, y_mm: 50, shape: { kind: 'circle', cx: 0, cy: 0, r: 1 } })),
    traces: [0, 1, 2].map(layer => ({ layer, net_id: 1, width_mm: 1, pts: [[10, 30], [90, 30]] })),
    vias: [{ id: 5, x_mm: 50, y_mm: 80, net_id: 2, radius_mm: 1, drill_mm: 0.5 }],
    ratsnest: [{ from: [25, 50], to: [75, 50] }],
  };
  const original = structuredClone(pcb);
  const canvas = mockCanvas();
  let hit;
  const view = createBoard2D(canvas, { onSelect: p => { hit = p; }, onMark: p => { hit = p; } });
  // CAD visibility choices must survive entering and leaving the physical view.
  view.setData(pcb, null, { front: false, back: false, pads: false });
  assert.equal(view.fab, false);
  view.setFab(true);
  assert.equal(view.mask, 'green');
  assert.deepEqual(canvas.labels, ['J/1']);
  const pick = (x, y = 200) => { canvas.tap(x, y); return hit; };
  assert.equal(pick(116).component, 'J{slash}1');
  assert.equal(pick(284), null);
  assert.equal(pick(66), null);
  assert.equal(pick(200).id, 3);
  assert.equal(pick(200, 99).id, 5);
  assert.equal(pick(116, 267).layer, 'F.Cu');
  view.flip();
  assert.deepEqual(canvas.labels, ['U2']);
  assert.equal(pick(116).id, 2);
  assert.equal(pick(284), null);
  assert.equal(pick(334).id, 4);
  assert.equal(pick(200).id, 3);
  assert.equal(pick(200, 99).id, 5);
  assert.equal(pick(116, 267).layer, 'B.Cu');
  view.setTool('mark');
  canvas.drag(110, 255, 130, 275);
  assert.deepEqual(hit.tracks.map(t => t.layer), ['B.Cu']);
  view.setTool('measure');
  canvas.tap(281, 200); // The front pad is 3 px away, hidden under the laminate.
  canvas.tap(118, 200); // Snap to the back pad at 116.
  assert.equal(canvas.labels.at(-1), '49.107 mm');
  view.setFab(true, 'white');
  assert.equal(canvas.labels.at(-1), '49.107 mm');
  view.setTool('');
  view.setFab(false);
  assert.equal(pick(116), null);
  assert.equal(pick(116, 267).layer, 'In1.Cu');
  assert.equal(view.flipped, true);
  assert.deepEqual(pcb, original);
});

test('Fab shares DRC and net highlights, follows a new inspection and leaves MCP previews in CAD', () => {
  const canvas = mockCanvas();
  const pal = canvasPalette();
  const pcb = {
    ...board,
    components: [{ ref_des: 'C1', side: 'front', x_mm: 20, y_mm: 40 }],
    traces: [0, 1].map(layer => ({ layer, net_id: layer + 1, pts: [[0, 50], [100, 50]] })),
    ratsnest: [{ from: [45, 50], to: [55, 50] }],
  };
  const drc = { issues: [{ id: 'drc-1', severity: 'error', location_mm: [50, 50] }] };
  let hit;
  const view = createBoard2D(canvas, { onSelect: p => { hit = p; } });
  view.setFab(true);
  view.setData(pcb, drc);
  assert.deepEqual(canvas.labels, ['C1']);
  assert.ok(canvas.strokes.includes(pal.issueError));
  assert.ok(!canvas.strokes.includes(pal.ratsnest));
  canvas.tap();
  assert.equal(hit.id, 'drc-1');
  const normal = canvas.strokes[0];
  canvas.strokes.length = 0;
  view.setData(pcb, drc, { issues: false, highlight_net: 'A' });
  assert.equal(canvas.strokes.length, 1);
  assert.notEqual(canvas.strokes[0], normal, 'Visible trace should light up');
  canvas.tap();
  assert.equal(hit.net, 'A');
  view.setData({ ...pcb, components: [{ ...pcb.components[0], ref_des: 'R3' }] }, drc);
  assert.deepEqual(canvas.labels, ['R3']);
  view.flip();
  const preview = mockCanvas();
  globalThis.document = { createElement: () => preview };
  view.screenshot({ viewOverride: { highlight_net: '' } });
  assert.deepEqual(preview.strokes, [pal.botCopper, pal.topCopper, pal.ratsnest]);
  assert.equal(view.fab && view.flipped, true);
});

test('setDrills skips redundant redraws on empty or unchanged overlays and stays out of MCP screenshots', () => {
  const canvas = mockCanvas();
  const view = createBoard2D(canvas);
  view.setData(board);
  const framesAfterData = canvas.ctx.frames;
  // Repeated empty overlays (even with fresh empty arrays) must not redraw.
  view.setDrills({ groupId: '', holes: [] });
  view.setDrills({ groupId: '', holes: [] });
  assert.equal(canvas.ctx.frames, framesAfterData);
  const holes = [{ x_mm: 50, y_mm: 50, diameter_mm: 0.4, type: 'Via', plated: true }];
  view.setDrills({ groupId: 'Via|P|0.400', holes });
  assert.equal(canvas.ctx.frames, framesAfterData + 1);
  // Same group + same holes array skips redraw.
  view.setDrills({ groupId: 'Via|P|0.400', holes });
  assert.equal(canvas.ctx.frames, framesAfterData + 1);
  // MCP screenshot must not draw local drill highlights.
  const preview = mockCanvas();
  globalThis.document = { createElement: () => preview };
  view.screenshot();
  assert.ok(!preview.strokes.includes('#53faff'));
  // Clearing redraws once, then stays idle.
  view.setDrills({ groupId: '', holes: [] });
  assert.equal(canvas.ctx.frames, framesAfterData + 2);
  view.setDrills({ groupId: '', holes: [] });
  assert.equal(canvas.ctx.frames, framesAfterData + 2);
});
