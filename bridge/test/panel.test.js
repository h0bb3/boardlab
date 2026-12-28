// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles } from '../native-router.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { createZigbeeProject } from '../../src/eda/project.js';
import { bestFitPanel, exportPanel, panelForBoard, planPanel, readPanelBoard } from '../../src/doc/panel.js';

const load = async (text, filename = 'test.kicad_pcb') => {
  const boardBytes = Buffer.from(text);
  return { filename, boardBytes, ...(await inspectNative({ filename, boardBytes, proBytes: null })) };
};
const demo = async id => {
  const files = loadDemoFiles(id);
  return readPanelBoard({ ...files, ...(await inspectNative(files)) });
};
const zigbee = async usbConnector => {
  const project = createZigbeeProject({ usbConnector });
  const { kicadPcbText, filename } = compileProjectToKicad(project);
  return readPanelBoard(await load(kicadPcbText, filename), project.schematic.symbols);
};
const kicad = async (body, { thickness = 1.6 } = {}) => readPanelBoard(await load(`(kicad_pcb (version 20240108) (generator "test") (general (thickness ${thickness}))
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "") (net 1 "A") ${body})`));
const edge = (kind, points) => `(${kind} ${points} (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))`;
const box = (w, h) => edge('gr_rect', `(start 10 10) (end ${10 + w} ${10 + h})`);
const poly = points => edge('gr_poly', `(pts ${points.map(([x, y]) => `(xy ${x} ${y})`).join(' ')})`);
const warns = (plan, words) => assert.ok(plan.warnings.some(w => words.test(w)), `${words} in ${plan.warnings.join(' | ')}`);
const silent = (plan, words) => assert.ok(!plan.warnings.some(w => words.test(w)), `${words} in ${plan.warnings.join(' | ')}`);
const drawn = svg => {
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.doesNotMatch(svg, /NaN|undefined|Infinity|null|<script/);
  const ids = new Set([...svg.matchAll(/ id="([^"]+)"/g)].map(m => m[1]));
  for (const [, ref] of svg.matchAll(/xlink:href="#([^"]+)"/g)) assert.ok(ids.has(ref), ref);
  return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map(m => m[1]);
};

test('grid, gap and rails add up to the panel size and utilisation', async () => {
  const board = await kicad(box(40, 20));
  assert.deepEqual([board.width, board.height, board.verified], [40, 20, true]);
  const size = options => { const p = planPanel(board, options); return [p.width, p.height, p.boards, p.utilisation]; };
  assert.deepEqual(size({ cols: 2, rows: 3 }), [80, 60, 6, 100]);
  assert.deepEqual(size({ cols: 2, rows: 3, rotate: true }), [40, 120, 6, 100]);
  assert.deepEqual(size({ cols: 2, rows: 3, separation: 'mouse-bites' }), [82, 64, 6, 91.5]);
  assert.deepEqual(size({ cols: 2, rows: 3, rail_mm: 5 }), [90, 60, 6, 88.9]);
  assert.deepEqual(size({ cols: 2, rows: 3, rail_mm: 5, rails: 'frame' }), [90, 70, 6, 76.2]);
  // A routed rail has a gap of its own.
  assert.deepEqual(size({ cols: 2, rows: 3, rail_mm: 5, separation: 'mouse-bites' }), [96, 64, 6, 78.1]);
  assert.deepEqual(size({ cols: 2, rows: 3, rail_mm: 5, rails: 'frame', separation: 'mouse-bites' }), [96, 78, 6, 64.1]);
  assert.deepEqual(planPanel(board, { cols: 2, rows: 3 }).cuts, { x: [40], y: [20, 40] });
  assert.deepEqual(planPanel(board, { cols: 2, rows: 3, rail_mm: 5 }).cuts, { x: [5, 45, 85], y: [20, 40] });
  assert.deepEqual(planPanel(board, { cols: 1, rows: 1, rail_mm: 5, rails: 'frame' }).cuts, { x: [5, 45], y: [5, 25] });
  for (const [options, words] of [
    [{ cols: 0 }, /cols must be/], [{ rows: 1.5 }, /rows must be/], [{ cols: 51 }, /cols must be/], [{ cols: '2' }, /cols must be/],
    [{ rail_mm: 2 }, /rail_mm must be/], [{ rail_mm: Infinity }, /rail_mm must be/], [{ separation: 'laser' }, /separation must be/], [{ rails: 'top' }, /rails must be/],
    [{ rotate: 'yes' }, /rotate must be/], [{ fit_mm: 100, cols: 2 }, /not both/], [{ fit_mm: 5 }, /fit_mm must be/],
  ]) assert.throws(() => planPanel(board, options), words);
});

test('the best fit tries both rotations and counts gaps and rails', async () => {
  const fit = (board, options) => { const f = bestFitPanel(board, options); return [f.cols, f.rows, f.rotate, f.fits]; };
  const strip = await kicad(box(30, 48));
  assert.deepEqual(fit(strip), [3, 2, false, true]);
  assert.deepEqual(fit(strip, { rotate: true }), [2, 3, true, true]);
  // Rails on the left and right leave 90 mm: exactly three boards, or two turned ones of 48 mm no longer.
  assert.deepEqual(fit(strip, { rail_mm: 5 }), [3, 2, false, true]);
  assert.deepEqual(fit(strip, { rail_mm: 5, rotate: true }), [1, 3, true, true]);
  assert.deepEqual(fit(strip, { separation: 'mouse-bites' }), [3, 2, false, true]);
  assert.deepEqual(fit(strip, { separation: 'mouse-bites', rail_mm: 5 }), [2, 2, false, true]);
  // Only turned: 26 x 70 mm. Exact multiples are not lost to rounding.
  assert.deepEqual(fit(await kicad(box(70, 26)), { rail_mm: 15 }), [1, 3, false, true]);
  assert.deepEqual(fit(await kicad(box(33.3, 25))), [3, 4, false, true]);
  assert.deepEqual(fit(await kicad(box(120, 40))), [1, 1, false, false]);
  assert.deepEqual(fit(await kicad(box(120, 40)), { maxW: 50, maxH: 130 }), [1, 1, true, true]);
  // The plan never exceeds the limit, and one more row or column always would.
  for (const [w, h] of [[52, 24], [17.3, 41.9], [100, 100], [12.7, 25.4]]) {
    const board = await kicad(box(w, h));
    for (const separation of ['v-score', 'mouse-bites']) for (const rails of ['none', 'sides', 'frame']) {
      const options = { separation, rails, rail_mm: 5 };
      const plan = planPanel(board, { ...options, fit_mm: 100 });
      if (!plan.fits) continue;
      assert.ok(plan.width <= 100 && plan.height <= 100, `${w} × ${h} ${separation} ${rails}`);
      for (const more of [[1, 0], [0, 1]]) {
        const next = planPanel(board, { ...options, rotate: plan.rotate, cols: plan.cols + more[0], rows: plan.rows + more[1] });
        assert.ok(next.width > 100 || next.height > 100);
      }
    }
  }
});

test('the Zigbee dongle and the KiCad demos fit as in the card', async () => {
  const board = await zigbee();
  const fit = planPanel(board, { fit_mm: 100 });
  assert.deepEqual([fit.cols, fit.rows, fit.rotate, fit.width, fit.height, fit.utilisation], [1, 4, false, 52, 96, 100]);
  warns(fit, /too narrow for V-score at JLCPCB, which needs at least 70 × 70 mm/);
  silent(fit, /J1/); // Nothing is on the side of the connector.
  warns(planPanel(board, { cols: 2, rows: 2 }), /J1 extends about 0\.8 mm past the board edge .* Use a single column without rails on that side, or Mouse-bites/);
  warns(planPanel(board, { cols: 2, rows: 2, rotate: true }), /J1 extends .* single row/);
  silent(planPanel(board, { cols: 4, rows: 1, rotate: true }), /J1/);
  silent(planPanel(board, { cols: 2, rows: 2, separation: 'mouse-bites' }), /J1/);
  warns(planPanel(await zigbee('USB-A'), { cols: 2, rows: 2, separation: 'mouse-bites' }), /J1 extends about 6\.[56] mm .* across the 2 mm gap\. Use a single column without rails on that side\./);
  // No tab under the connector, which sits in the middle of the left side.
  for (const rotate of [false, true]) {
    const plan = planPanel(board, { cols: 1, rows: 1, rail_mm: 5, rails: 'frame', separation: 'mouse-bites', rotate });
    const seam = plan.seams.find(s => (rotate ? s.axis === 'y' : s.axis === 'x') && s.kind === 'in');
    const [{ span: [from, to] }] = plan.board.overhang[rotate ? 'bottom' : 'left'];
    assert.equal(seam.tabs.length, 2);
    for (const { at, width } of seam.tabs) assert.ok(at + width / 2 <= from + 1e-6 || at - width / 2 >= to - 1e-6, `${at} between ${from} and ${to}`);
  }
  for (const [id, grid] of [['ecc83', [1, 2, true]], ['sonde_xilinx', [1, 2, true]], ['sonde_xilinx-dsn', [1, 2, true]], ['pic_programmer', [1, 1, false]]]) {
    const plan = planPanel(await demo(id), { fit_mm: 100 });
    assert.deepEqual([plan.cols, plan.rows, plan.fits], grid, id);
    assert.equal(plan.rectangular, true, id);
  }
  warns(planPanel(await demo('pic_programmer'), { fit_mm: 100 }), /Not even one board fits: .* 160\.02 × 99\.06 mm/);
});

test('V-score needs a rectangle, and tabs follow the outline instead', async () => {
  const round = await kicad(edge('gr_circle', '(center 50 50) (end 65 50)'));
  const scored = planPanel(round, { cols: 2, rows: 2 });
  assert.equal(scored.rectangular, false);
  warns(scored, /not a rectangle.*193\.1 mm² outside.*Use Mouse-bites/);
  assert.ok(Math.abs(scored.utilisation - 78.5) < 0.1);
  const bitten = planPanel(round, { cols: 2, rows: 1, separation: 'mouse-bites' });
  silent(bitten, /rectangle/);
  warns(bitten, /no straight edge/);
  const [tab] = bitten.seams[0].tabs;
  assert.ok(Math.abs(tab.at - 15) < 0.01 && tab.from > 0.2 && tab.from < 0.22, JSON.stringify(tab));
  // Each hole lies on the circle.
  for (const [t, d] of tab.holes) { const inside = d <= 0 ? -d : d - 2; assert.ok(Math.abs(Math.hypot(t - 15, 15 - inside) - 15) < 0.001); }

  // A notch on the right: tabs move to the straight parts, on both boards at once.
  const notched = await kicad(poly([[10, 10], [50, 10], [50, 20], [40, 20], [40, 40], [50, 40], [50, 50], [10, 50]]));
  const plan = planPanel(notched, { cols: 2, rows: 1, separation: 'mouse-bites' });
  assert.equal(plan.rectangular, false);
  assert.deepEqual(plan.seams[0].tabs.map(t => [t.at, t.from, t.to]), [[7.5, 0, 0], [32.5, 0, 0]]);
  assert.deepEqual(plan.warnings, []);
  // Small cut corners count too. A line split in two does not.
  assert.equal(planPanel(await kicad(poly([[10.5, 10], [50, 10], [50, 50], [10, 50], [10, 10.5]])), { cols: 2 }).rectangular, false);
  assert.equal(planPanel(await kicad(poly([[10, 10], [30, 10], [50, 10], [50, 50], [10, 50]])), { cols: 2 }).rectangular, true);
});

test('limits for size, thickness, copper and rails are pointed out', async () => {
  const board = await kicad(box(40, 40));
  assert.deepEqual(planPanel(board, { cols: 2, rows: 2 }).warnings, []);
  assert.deepEqual(planPanel(board, { cols: 2, rows: 2, rail_mm: 5, rails: 'frame' }).warnings, []);
  warns(planPanel(board, { cols: 3, rows: 2 }), /over 100 × 100 mm, the usual price step/);
  warns(planPanel(board, { cols: 12, rows: 2 }), /V-score panels up to 475 × 475 mm/);
  warns(planPanel(board, { cols: 20, rows: 2, separation: 'mouse-bites' }), /over 670 × 600 mm/);
  silent(planPanel(board, { cols: 1, rows: 1 }), /V-score/);
  const small = await kicad(box(8, 16));
  warns(planPanel(small, { cols: 30, rows: 5 }), /at most 25 V-score lines .* has 29/);
  warns(planPanel(small, { cols: 9, rows: 5 }), /extra for V-score with a board side under 15 mm/);
  warns(planPanel(small, { cols: 3, rows: 1, separation: 'mouse-bites' }), /under 20 mm is beyond PCBWay/);
  warns(planPanel(await kicad(box(40, 40), { thickness: 0.4 }), { cols: 2, rows: 2 }), /0\.4 mm thick/);
  // Copper 0.2 mm from the right edge matters only where that edge is cut.
  const near = await kicad(`${box(40, 40)} (segment (start 30 30) (end 49.7 30) (width 0.2) (layer "F.Cu") (net 1))`);
  warns(planPanel(near, { cols: 2, rows: 2 }), /A track is 0\.2 mm from a V-score line/);
  silent(planPanel(near, { cols: 1, rows: 2 }), /track/);
  warns(planPanel(near, { cols: 2, rows: 1, rotate: true }), /too narrow/);
  silent(planPanel(near, { cols: 2, rows: 1, rotate: true }), /track/);
  warns(planPanel(near, { cols: 1, rows: 2, rotate: true }), /A track is 0\.2 mm/);
  silent(planPanel(near, { cols: 2, rows: 2, separation: 'mouse-bites' }), /track/);
  // Rails: three fiducials, clear of the holes and inside the rail.
  const railed = planPanel(board, { cols: 2, rows: 2, rail_mm: 5 });
  assert.deepEqual([railed.tooling.length, railed.fiducials.length], [4, 3]);
  for (const [x, y] of railed.fiducials) {
    assert.ok(Math.min(x, railed.width - x) + 0.5 <= 5);
    for (const [u, v] of railed.tooling) assert.ok(Math.hypot(x - u, y - v) > 2.5);
  }
  const thin = planPanel(board, { cols: 2, rows: 2, rail_mm: 3 });
  assert.equal(thin.tooling.length, 0);
  warns(thin, /needs 5 mm rails for assembly/);
  warns(planPanel(small, { cols: 4, rows: 1, rail_mm: 5 }), /no room for tooling holes/);
});

test('odd boards from the review: exact sizes, scored rails, facing connectors, notches and cutouts', async () => {
  const fifty = await kicad(box(50.001, 40));
  assert.equal(fifty.width, 50.001);
  assert.deepEqual([bestFitPanel(fifty).cols, bestFitPanel(fifty).rows, bestFitPanel(fifty).rotate], [1, 2, false]);
  assert.equal(planPanel(await kicad(box(2.0014, 40)), { cols: 40 }).utilisation, 100);
  assert.equal((await kicad(edge('gr_circle', '(center 50 50) (end 75 50)'))).width, 50);

  // Fiducials and tooling holes stay clear of the lines, or are left out with a warning.
  for (const [w, h, options] of [[40, 20, { cols: 2, rows: 4, rail_mm: 10, rails: 'frame' }], [40, 10, { cols: 2, rows: 8, rail_mm: 5 }], [40, 5, { cols: 2, rows: 12, rail_mm: 5 }], [40, 2, { cols: 1, rows: 30, rail_mm: 5 }]]) {
    const plan = planPanel(await kicad(box(w, h)), options);
    if (!plan.fiducials.length) warns(plan, /no room for tooling holes/);
    for (const [r, spots] of [[1, plan.tooling], [0.5, plan.fiducials]]) for (const [x, y] of spots) {
      assert.ok(plan.cuts.y.every(c => Math.abs(c - y) > r) && plan.cuts.x.every(c => Math.abs(c - x) > r), `${x}, ${y}`);
    }
    if (h >= 10) assert.equal(plan.fiducials.length, 3);
  }

  const plain = await kicad(box(40, 40));
  const part = (ref, span, z = [0.8, 7]) => [{ ref, mm: 1.3, span, z }];
  const facing = { ...plain, overhang: { left: part('J1', [10, 20]), right: part('J2', [15, 25]), bottom: [], top: [] } };
  warns(planPanel(facing, { cols: 2, separation: 'mouse-bites' }), /J2 and J1 on neighbouring boards meet across the 2 mm gap. Use a single column/);
  warns(planPanel(facing, { rows: 2, rotate: true, separation: 'mouse-bites' }), /neighbouring boards meet .* single row/);
  silent(planPanel(facing, { rows: 2, separation: 'mouse-bites' }), /meet/);
  silent(planPanel({ ...facing, overhang: { ...facing.overhang, right: part('J2', [25, 35]) } }, { cols: 2, separation: 'mouse-bites' }), /meet/);

  // A curved edge with a connector in the middle.
  const round = await kicad(edge('gr_circle', '(center 50 50) (end 70 50)'));
  const seam = board => planPanel(board, { cols: 2, separation: 'mouse-bites' }).seams[0].tabs;
  const [tab] = seam({ ...round, overhang: { ...round.overhang, right: part('J1', [15, 25]) } });
  assert.ok(tab.at + 2.5 <= 15.001 || tab.at - 2.5 >= 24.999, String(tab.at));

  // Every hole lies on its tab, beside a narrow notch as well.
  const notch = await kicad(poly([[15, 10], [50, 10], [50, 29], [44, 29], [44, 29.5], [50, 29.5], [50, 50], [15, 50], [10, 30]]));
  for (const rotate of [false, true]) {
    const plan = planPanel(notch, { cols: rotate ? 1 : 2, rows: rotate ? 2 : 1, rotate, separation: 'mouse-bites' });
    for (const t of plan.seams[0].tabs) for (const [, d] of t.holes) assert.ok(d >= -t.from - 0.001 && d <= 2 + t.to + 0.001, `${d} on ${-t.from} to ${2 + t.to}`);
  }

  // Cutouts that open the edge, or come close to it.
  for (const x of [10, 10.2]) {
    const cut = await kicad(`${box(40, 40)} ${edge('gr_rect', `(start ${x} 15) (end 15 25)`)}`);
    for (const t of seam(cut)) assert.ok(t.at + 2.5 <= 25.001 || t.at - 2.5 >= 34.999, String(t.at));
    assert.equal(planPanel(cut, { cols: 2 }).rectangular, x !== 10);
  }

  const drawnOn = await kicad(`${box(40, 40)} (gr_line (start 49.85 20) (end 49.85 30) (stroke (width 0.2) (type solid)) (layer "F.Cu"))`);
  warns(planPanel(drawnOn, { cols: 2, rows: 2 }), /text or drawings on copper/);

  const sliver = planPanel(await kicad(box(40, 0.5)), { cols: 2, rows: 10, separation: 'mouse-bites' });
  warns(sliver, /only 0\.5 mm\. JLCPCB asks for 5 mm wide tabs/);
  assert.deepEqual(sliver.seams[0].tabs[0].holes, []);
  assert.ok(sliver.notes.some(t => t.startsWith('Tabs are at most 5 mm')));

  const apart = await kicad(`${box(40, 40)} ${edge('gr_rect', '(start 90 10) (end 110 30)')}`);
  assert.equal(apart.cutouts.length, 0);
  assert.equal(apart.verified, false);
});

test('slanted sides, sub-micrometre sizes, aliases and parts on opposite faces', async () => {
  const slanted = await kicad(poly([[10, 10], [58, 10], [59.001, 30], [58, 50], [10, 50]]));
  assert.equal(slanted.width, 49.001);
  const fit = planPanel(slanted, { fit_mm: 100, separation: 'mouse-bites' });
  assert.ok(fit.width <= 100 && fit.height <= 100 && !(fit.cols === 2 && !fit.rotate), JSON.stringify([fit.cols, fit.rows, fit.rotate, fit.width]));
  const fine = planPanel(await kicad(box(50.0002, 40)), { cols: 2, rows: 2 });
  assert.equal(fine.width, 100.0004);
  warns(fine, /over 100 × 100 mm/);
  const over = exportPanel(await kicad(box(100.001, 40)), { fit_mm: 100 });
  assert.equal(over.info.fits, false);
  assert.ok(drawn(over.text).includes('100.001 mm'));

  const board = await kicad(box(40, 40));
  const part = (ref, z) => [{ ref, mm: 1.3, span: [10, 20], z }];
  const parts = (left, right) => ({ ...board, overhang: { left: part('J1', left), right: part('J2', right), bottom: [], top: [] } });
  for (const rotate of [false, true]) {
    const grid = { cols: rotate ? 1 : 2, rows: rotate ? 2 : 1, rotate };
    silent(planPanel(parts([0.8, 7], [-7, -0.8]), { ...grid, separation: 'mouse-bites' }), /meet/);
    warns(planPanel(parts([0.8, 7], [-7, -0.8]), grid), /or Mouse-bites\. Part/);
    warns(planPanel(parts([0.8, 7], [0.8, 7]), grid), /without rails on that side\. Part/);
  }

  const text = `(kicad_pcb (version 20240108) (generator "test") (general (thickness 1.6))
    (layers (0 "F.Cu" signal "TopSignal") (31 "B.Cu" signal) (44 "Edge.Cuts" user)) (net 0 "") ${box(40, 40)}
    (gr_line (start 49.85 20) (end 49.85 30) (stroke (width 0.2) (type solid)) (layer "TopSignal")))`;
  assert.equal(readPanelBoard(await load(text)).copper_drawn, true);

  // A cutout behind a sloped edge, far from the side of the bounding box.
  const diamond = await kicad(`${poly([[10, 20], [30, 10], [50, 20], [30, 30]])} ${edge('gr_circle', '(center 46.11 18.78) (end 46.61 18.78)')}`);
  const plan = planPanel(diamond, { cols: 2, separation: 'mouse-bites' });
  const [cutout] = plan.board.cutouts;
  const inRing = ([x, y]) => cutout.every(([u, v]) => Math.hypot(u - x, v - y) > 0.3);
  const covered = plan.warnings.some(w => /next to a cutout/.test(w));
  assert.ok(covered || plan.seams[0].tabs.every(t => t.holes.filter(([, d]) => d <= 0).every(([y, d]) => inRing([plan.board.width + d, y]))));

  await assert.rejects(kicad(poly([[10, 10], [10, 30], [10, 50]])), /no closed outline|encloses no area/);
  const sliver = exportPanel(await kicad(box(40, 0.5)), { cols: 2, rows: 1, separation: 'mouse-bites' });
  assert.ok(drawn(sliver.text).includes('Tab, narrow ones without holes (1)'));
});

test('round boards count to the nanometre, and copper fields are seen', async () => {
  const circle = d => edge('gr_circle', `(center 100 100) (end ${100 + d / 2} 100)`);
  const seen = [];
  const arcs = d => { const r = d / 2; return edge('gr_arc', `(start ${100 - r} 100) (mid 100 ${100 - r}) (end ${100 + r} 100)`) + edge('gr_arc', `(start ${100 + r} 100) (mid 100 ${100 + r}) (end ${100 - r} 100)`); };
  // Turned, so that no point of the arcs lies at an extreme.
  const turned = d => { const at = a => `${(100 + d / 2 * Math.cos(a)).toFixed(6)} ${(100 + d / 2 * Math.sin(a)).toFixed(6)}`; return edge('gr_arc', `(start ${at(0.4)}) (mid ${at(1.9)}) (end ${at(3.3)})`) + edge('gr_arc', `(start ${at(3.3)}) (mid ${at(5)}) (end ${at(0.4)})`); };
  for (const shape of [circle, arcs, turned]) for (const [d, grid] of [[12.571, 49], [9.333, 81], [49.0005, 1], [49, 4], [30, 9]]) {
    const board = await kicad(shape(d));
    assert.ok(Math.abs(board.width - d) <= 1e-5 && Math.abs(board.height - d) <= 1e-5, `${d}: ${board.width} × ${board.height}`);
    if (shape !== turned) assert.equal(planPanel(board, { fit_mm: 100, separation: 'mouse-bites' }).boards, grid, `${shape.name} ${d}`);
  }
  // Straight pieces that look like a curve are exact as they are.
  for (const points of [[[10, 10], [55, 10], [58.997, 29.25], [59, 29.75], [59, 30.25], [58.997, 30.75], [55, 50], [10, 50]],
    Array.from({ length: 360 }, (_, i) => [0, 1].map(k => Number((50 + 24.5 * [Math.cos, Math.sin][k](i * Math.PI / 180)).toFixed(6))))]) {
    const board = await kicad(poly(points));
    assert.equal(board.width, 49);
    assert.equal(planPanel(board, { fit_mm: 100, separation: 'mouse-bites' }).boards, 4);
  }
  // One arc in a straight outline, and an extreme that does not depend on the first point.
  const mixed = await kicad(poly([[10, 10], [55, 10], [58.997, 29.25], [59, 29.75], [59, 30.25], [58.997, 30.75], [55, 50], [10, 50]])
    .replace(/(\(xy 10 50\))/, '$1 (arc (start 10 32) (mid 12 30) (end 10 28))'));
  assert.deepEqual([mixed.width, planPanel(mixed, { fit_mm: 100, separation: 'mouse-bites' }).boards], [49, 4]);
  const stepped = [[10, 10], [59, 10], [59, 20], [59.001, 25], [59.001, 35], [59, 40], [59, 50], [10, 50]];
  for (let i = 0; i < stepped.length; i++) {
    const board = await kicad(poly([...stepped.slice(i), ...stepped.slice(0, i)]));
    assert.deepEqual([board.width, planPanel(board, { fit_mm: 100, separation: 'mouse-bites' }).boards], [49.001, 2]);
  }
  // Random outlines of every kind, against a very fine sampling of the same curves.
  let seed = 7;
  const random = (a, b) => { seed = (seed * 16807) % 2147483647; return a + (b - a) * seed / 2147483647; };
  for (let i = 0; i < 40; i++) {
    const [x, y, r, a, turn] = [random(40, 60), random(40, 60), random(5, 30), random(0, 6), random(-180, 180)];
    const on = t => [0, 1].map(k => [x, y][k] + r * [Math.cos, Math.sin][k](t)), xy = p => p.map(v => v.toFixed(6)).join(' ');
    const sweep = random(1, 5.5), ends = [on(a), on(a + sweep / 2), on(a + sweep)];
    const c = [on(a), [random(0, 100), random(0, 100)], [random(0, 100), random(0, 100)], on(a + sweep)];
    const curve = i % 2 ? edge('gr_arc', `(start ${xy(ends[0])}) (mid ${xy(ends[1])}) (end ${xy(ends[2])})`) : edge('gr_curve', `(pts ${c.map(p => `(xy ${xy(p)})`).join(' ')})`);
    const nodes = [curve, edge('gr_line', `(start ${xy(ends[2])}) (end ${xy(ends[0])})`)].map(t => t.replaceAll('gr_', 'fp_').replace('(fill none)', ''));
    let board;
    try { board = await kicad(`(footprint "T:E" (layer "F.Cu") (at 100 100 ${turn.toFixed(3)}) ${nodes.join(' ')})`); } catch { continue; }
    const at = t => (i % 2 ? on(a + sweep * t) : [0, 1].map(k => (1 - t) ** 3 * c[0][k] + 3 * (1 - t) ** 2 * t * c[1][k] + 3 * (1 - t) * t * t * c[2][k] + t ** 3 * c[3][k]));
    const [s, u] = [Math.sin, Math.cos].map(f => f(Number(turn.toFixed(3)) * Math.PI / 180));
    const points = Array.from({ length: 40001 }, (_, k) => at(k / 40000)).map(([px, py]) => [px * u + py * s, -px * s + py * u]);
    const span = k => points.reduce((m, p) => Math.max(m, p[k]), -Infinity) - points.reduce((m, p) => Math.min(m, p[k]), Infinity);
    seen.push(Math.max(Math.abs(board.width - span(0)), Math.abs(board.height - span(1))));
  }
  assert.ok(seen.length > 25 && Math.max(...seen) < 2e-5, `${seen.length}: ${Math.max(...seen)}`);
  // A rounded rectangle, turned: its size follows from the centres of its corners.
  for (const [turn, w, h, r] of [[30, 38.2, 33.3, 1], [0, 38.2, 33.3, 1], [90, 38.2, 33.3, 1], [-52.5, 40, 20, 10], [17, 30, 12, 50], [45, 30, 20, 0]]) {
    const board = await kicad(`(footprint "T:E" (layer "F.Cu") (at 100 100 ${turn}) ${edge('fp_rect', `(start 0 0) (end ${w} ${h}) (radius ${r})`)})`);
    const [c, s, k] = [Math.abs(Math.cos(turn * Math.PI / 180)), Math.abs(Math.sin(turn * Math.PI / 180)), Math.min(r, w / 2, h / 2)];
    const [a, b] = [w - 2 * k, h - 2 * k];
    assert.ok(Math.abs(board.width - (a * c + b * s + 2 * k)) < 1.1e-5 && Math.abs(board.height - (a * s + b * c + 2 * k)) < 1.1e-5, `${turn}: ${board.width} × ${board.height}`);
    if (turn === 30) assert.equal(planPanel(board, { fit_mm: 100, separation: 'mouse-bites' }).boards, 2);
  }
  // Rounding a board to 10 nm would change these counts.
  for (const [w, h, turn, boards] of [[4.7, 31.9, 15, 18], [6, 5.12, 25, 121]]) {
    const board = await kicad(`(footprint "T:E" (layer "F.Cu") (at 100 100 ${turn}) ${edge('fp_rect', `(start 0 0) (end ${w} ${h}) (radius 0.5)`)})`);
    const plan = planPanel(board, { fit_mm: 100, separation: 'mouse-bites' });
    assert.equal(plan.boards, boards);
    silent(plan, /over 100/);
  }
  // Exactly at the allowance, where a division can come out just below a whole number.
  for (const [w, h, options, boards] of [[15.320002, 45, { fit_mm: 100, rail_mm: 5.7, separation: 'mouse-bites' }, 10],
    [30.000001, 100, { fit_mm: 300 }, 30], [95.000001, 95, { fit_mm: 475 }, 25]]) {
    const plan = planPanel(await kicad(box(w, h)), options);
    assert.equal(plan.boards, boards);
    silent(plan, options.fit_mm === 100 ? /over 100 × 100 mm/ : /V-score panels up to/);
  }
  // An oval with straight sides, and its curved ends.
  const oval = await kicad(`${edge('gr_line', '(start 20 10) (end 40 10)').replace('(fill none)', '')} ${edge('gr_line', '(start 20 22.571) (end 40 22.571)').replace('(fill none)', '')}
    ${edge('gr_arc', '(start 40 10) (mid 46.2855 16.2855) (end 40 22.571)')} ${edge('gr_arc', '(start 20 22.571) (mid 13.7145 16.2855) (end 20 10)')}`);
  assert.deepEqual([oval.width, oval.height, oval.verified], [32.571, 12.571, true]);

  const field = node => kicad(`${box(40, 40)} (footprint "T:U" (layer "F.Cu") (at 30 13.4) ${node})`);
  const effects = more => `(effects (font (size 1.2 1) (thickness 0.15)) ${more})`;
  for (const [node, seen] of [
    [`(property "Reference" "U7" (at 0 -2.5 0) (layer "F.Cu") ${effects('')})`, true],
    [`(property "Reference" "U7" (at 0 -2.5 0) (layer "F.Cu") (hide yes) ${effects('')})`, false],
    [`(property "Reference" "U7" (at 0 -2.5 0) (layer "F.SilkS") ${effects('')})`, false],
    [`(fp_text reference "U7" (at 0 -2.5) (layer "F.Cu") ${effects('')})`, true],
    [`(fp_text reference "U7" (at 0 -2.5) (layer "F.Cu") hide ${effects('')})`, false],
    [`(fp_text reference "U7" (at 0 -2.5) (layer "F.Cu") ${effects('hide')})`, false],
    [`(fp_text user "hide" (at 0 -2.5) (layer "F.Cu") ${effects('')})`, true],
    [`(fp_text user "U7" (at 0 -2.5) (layer "F.Cu") ${effects('(hide yes)')})`, false],
  ]) assert.equal((await field(node)).copper_drawn, seen, node);
});

test('an open outline is refused, and one that cannot be verified says so', async () => {
  const line = (a, b) => edge('gr_line', `(start ${a}) (end ${b})`).replace('(fill none)', '');
  await assert.rejects(kicad(`${line('10 10', '50 10')} ${line('50 10', '50 40')} ${line('50 40', '10 40')}`), /no closed outline/);
  const loose = await kicad(`${box(40, 30)} ${line('20 20', '30 20')}`);
  const { text, info } = exportPanel(loose, { cols: 2, rows: 2 });
  assert.equal(info.outline_verified, false);
  assert.match(info.warnings[0], /^Board outline not verified/);
  assert.ok(drawn(text).includes('80.00 mm (?)'));
});

test('the drawing shows every board, cut and dimension, and stays small', async () => {
  const board = await kicad(box(40, 20));
  const { text, filename } = exportPanel(board, { cols: 2, rows: 3, rail_mm: 5 }, { title: 'A & B <4>', revision: 7 });
  assert.equal(filename, 'test-panel-2x3.svg');
  const words = drawn(text);
  for (const word of ['A &amp; B &lt;4&gt;', '90.00 mm', '60.00 mm', '40.00', '20.00', '6 (2 × 3)', 'V-score, no gap', '5 mm, left and right', '88.9%', '7', 'V-score (5 lines)', 'Fiducial, 1 mm (3)']) {
    assert.ok(words.includes(word), `${word} in ${words.join(' | ')}`);
  }
  assert.equal([...text.match(/id="row">.*?<\/g>/)[0].matchAll(/<use /g)].length, 2);
  assert.equal([...text.match(/id="boards">.*?<\/g>/)[0].matchAll(/<use /g)].length, 3);
  const bites = exportPanel(board, { cols: 2, rows: 3, separation: 'mouse-bites' });
  assert.equal(bites.info.tabs, 2 * 2 * 2 + 3);
  assert.ok(drawn(bites.text).includes('Tab with mouse-bites (11)'));
  assert.ok(exportPanel(board, { cols: 50, rows: 50, separation: 'mouse-bites', rail_mm: 5 }).text.length < 60_000);
});

test('plan_panel over MCP needs a current PCB and changes nothing', async () => {
  const session = createHeadlessSession();
  const call = async (name, args) => {
    const res = await session.runTool(name, args);
    if (res.isError) throw new Error(res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  await assert.rejects(call('plan_panel', {}), /No PCB/);
  await call('load_project');
  await assert.rejects(call('plan_panel', {}));
  await call('compile_to_pcb');
  const before = await call('get_board_state');
  const plan = await call('plan_panel', {});
  assert.deepEqual([plan.fit_mm, plan.fits, plan.boards, plan.cols, plan.rows, plan.width_mm, plan.height_mm, plan.utilisation_percent], [100, true, 4, 1, 4, 52, 96, 100]);
  assert.deepEqual(plan.v_score_mm, { x: [], y: [24, 48, 72] });
  assert.ok(drawn(plan.svg).includes('Zigbee 3.0 USB Dongle'));
  const more = await call('plan_panel', { cols: 2, rows: 3, separation: 'mouse-bites', rail_mm: 5, include_svg: false });
  assert.deepEqual([more.width_mm, more.height_mm, more.rails, more.gap_mm, 'svg' in more], [120, 76, 'sides', 2, false]);
  assert.deepEqual(await call('get_board_state'), before);
  await assert.rejects(call('plan_panel', { columns: 2 }), /no argument "columns"/);
  await assert.rejects(call('plan_panel', { fit_mm: 100, rows: 2 }), /not both/);
  await assert.rejects(call('plan_panel', { include_svg: 'no' }), /include_svg must be/);
  await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  await assert.rejects(call('plan_panel', {}), /ecompile/);
  await call('load_board', { demo: 'ecc83' });
  assert.equal((await call('plan_panel', {})).boards, 2);
  const files = loadDemoFiles('ecc83'), board = { ...files, ...(await inspectNative(files)) };
  assert.match(panelForBoard({}, board, [], { revision: 1 }, 2000).svg_omitted, /64 KiB/);
});
