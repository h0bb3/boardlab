// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles, routeNative } from '../native-router.js';
import { createZigbeeProject } from '../../src/eda/project.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { createAiAgent } from '../../src/ai/agent.js';
import { createAiConfigStore } from '../../src/ai/providers.js';
import { TOOLS } from '../../src/api/schema.js';
import { buildDrillsResponse, drillsCsv, exportDrills, summarizeDrills } from '../../src/doc/drills.js';
import { buildDrillHighlightMesh } from '../../src/view/board3d.js';

test('Zigbee dongle groups PTH before routing and adds Vias after routing', async () => {
  const project = createZigbeeProject();
  const compiled = compileProjectToKicad(project);
  const boardBytes = Buffer.from(compiled.kicadPcbText);
  const proBytes = Buffer.from(compiled.kicadProText);
  const { inspect } = await inspectNative({ filename: compiled.filename, boardBytes, proBytes });

  const unrouted = summarizeDrills({ filename: compiled.filename, boardBytes, inspect });
  assert.equal(unrouted.total_holes, 10);
  assert.equal(unrouted.unique_sizes, 4);
  assert.equal(unrouted.tool_count, 4);
  assert.equal(unrouted.plated_count, 8);
  assert.equal(unrouted.unplated_count, 2);
  assert.deepEqual(unrouted.by_type, { Via: 0, PTH: 4, NPTH: 2, Slot: 4 });
  assert.deepEqual(
    unrouted.groups.map((g) => [g.tool, g.diameter_mm, g.slot_mm, g.type, g.plated, g.count]),
    [
      ['T1', 0.6, '0.6x1.4', 'Slot', true, 2],
      ['T2', 0.6, '0.6x1.7', 'Slot', true, 2],
      ['T3', 0.65, '', 'NPTH', false, 2],
      ['T4', 0.95, '', 'PTH', true, 4],
    ]
  );
  assert.equal(unrouted.groups[3].size_label, '0.95 mm');
  assert.equal(unrouted.groups[3].holes.length, 4);

  const routed = await routeNative({
    filename: compiled.filename,
    boardBytes,
    proBytes,
    deterministic: true,
    maxPasses: 40,
  });
  const after = summarizeDrills({
    filename: compiled.filename,
    boardBytes: routed.routedBytes,
    inspect: routed.inspect,
  });
  assert.equal(after.total_holes, 18);
  assert.equal(after.unique_sizes, 6);
  assert.equal(after.tool_count, 6);
  assert.deepEqual(after.by_type, { Via: 8, PTH: 4, NPTH: 2, Slot: 4 });
  assert.deepEqual(
    after.groups.map((g) => [g.tool, g.diameter_mm, g.slot_mm, g.type, g.plated, g.count]),
    [
      ['T1', 0.35, '', 'Via', true, 5],
      ['T2', 0.4, '', 'Via', true, 3],
      ['T3', 0.6, '0.6x1.4', 'Slot', true, 2],
      ['T4', 0.6, '0.6x1.7', 'Slot', true, 2],
      ['T5', 0.65, '', 'NPTH', false, 2],
      ['T6', 0.95, '', 'PTH', true, 4],
    ]
  );

  const csvText = drillsCsv(after);
  assert.equal(
    csvText,
    'tool,diameter_mm,slot_mm,type,plated,count\r\nT1,0.35,,Via,true,5\r\nT2,0.4,,Via,true,3\r\nT3,0.6,0.6x1.4,Slot,true,2\r\nT4,0.6,0.6x1.7,Slot,true,2\r\nT5,0.65,,NPTH,false,2\r\nT6,0.95,,PTH,true,4\r\n'
  );
});

test('ECC83 groups all 33 PTH holes across 5 ascending diameters', async () => {
  const files = loadDemoFiles('ecc83');
  const { inspect } = await inspectNative(files);
  const summary = summarizeDrills({ ...files, inspect });

  assert.equal(summary.total_holes, 33);
  assert.equal(summary.unique_sizes, 5);
  assert.equal(summary.plated_count, 33);
  assert.equal(summary.unplated_count, 0);
  assert.deepEqual(
    summary.groups.map((g) => [g.tool, g.diameter_mm, g.type, g.count]),
    [
      ['T1', 0.8, 'PTH', 10],
      ['T2', 1, 'PTH', 2],
      ['T3', 1.02, 'PTH', 9],
      ['T4', 1.5, 'PTH', 8],
      ['T5', 3.2, 'PTH', 4],
    ]
  );
});

test('PIC Programmer includes all 7 unplated NPTH mounting holes alongside 238 PTH holes', async () => {
  const files = loadDemoFiles('pic_programmer');
  const { inspect } = await inspectNative(files);
  const summary = summarizeDrills({ ...files, inspect });

  assert.equal(summary.total_holes, 245);
  assert.equal(summary.unique_sizes, 13);
  assert.equal(summary.plated_count, 238);
  assert.equal(summary.unplated_count, 7);
  assert.deepEqual(summary.by_type, { Via: 0, PTH: 238, NPTH: 7, Slot: 0 });

  const npth = summary.groups.filter((g) => g.type === 'NPTH');
  assert.deepEqual(
    npth.map((g) => [g.diameter_mm, g.plated, g.count]),
    [
      [3.5, false, 1],
      [4.3, false, 6],
    ]
  );
  // Every group is sorted ascending by diameter.
  for (let i = 1; i < summary.groups.length; i++) {
    assert.ok(summary.groups[i].diameter_mm >= summary.groups[i - 1].diameter_mm);
  }
});

test('Oval plated and unplated slots, rotated footprints, drill offsets, and DSN boards are handled accurately', () => {
  const boardBytes = Buffer.from(`(kicad_pcb
    (footprint "Mount" (at 100 50 90) (property "Reference" "J1")
      (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu"))
      (pad "1" thru_hole oval (at 4 5 90) (size 2 3) (drill oval 1 2) (layers "*.Cu"))
      (pad "2" thru_hole oval (at 4 -5 0) (size 3 2) (drill oval 2 1 (offset 0.5 0)) (layers "*.Cu"))
      (pad "" np_thru_hole oval (at -2 0 0) (size 1.2 2.4) (drill oval 1 2) (layers "*.Cu"))
      (pad "3" thru_hole circle (at 0 2) (size 1.6 1.6) (drill 0.8) (layers "*.Cu"))
      (pad "" np_thru_hole circle (at 0 -2) (size 0.8 0.8) (drill 0.8) (layers "*.Cu"))))`);
  const inspect = {
    format: 'kicad_pcb',
    design_name: 'slots_test',
    pads: [],
    vias: [{ x_mm: 102, y_mm: -48, drill_mm: 0.3 }],
  };
  const summary = summarizeDrills({ filename: 'demo/Slots Test.kicad_pcb', boardBytes, inspect });
  assert.equal(summary.total_holes, 7);
  // Unique physical sizes: 0.3, 0.8, 1x2, 3.2 -> 4 unique sizes across 6 tool groups
  assert.equal(summary.unique_sizes, 4);
  assert.equal(summary.tool_count, 6);
  assert.deepEqual(summary.by_type, { Via: 1, PTH: 1, NPTH: 2, Slot: 3 });
  assert.deepEqual(
    summary.groups.map((g) => [g.tool, g.diameter_mm, g.slot_mm, g.type, g.plated, g.count]),
    [
      ['T1', 0.3, '', 'Via', true, 1],
      ['T2', 0.8, '', 'PTH', true, 1],
      ['T3', 0.8, '', 'NPTH', false, 1],
      ['T4', 1, '1x2', 'Slot', true, 2],
      ['T5', 1, '1x2', 'Slot', false, 1],
      ['T6', 3.2, '', 'NPTH', false, 1],
    ]
  );

  // Verify rotated slot angles and that KiCad drill (offset ox oy) moves copper, not the drill centre.
  const platedSlots = summary.groups.find((g) => g.type === 'Slot' && g.plated);
  assert.equal(platedSlots.size_label, '1.00 × 2.00 mm');
  // Pad 1 at footprint (100,50,90) local (4,5) -> board (105, -46), drill oval 1x2 @ 90° -> major along X (0°)
  const pad1 = platedSlots.holes.find((h) => Math.abs(h.x_mm - 105) < 1e-3);
  assert.ok(pad1);
  assert.equal(pad1.y_mm, -46);
  assert.equal(pad1.angle_deg, 0);
  // Pad 2 at local (4,-5) -> board (95, -46); (offset 0.5 0) shifts copper, leaving the drill at x = 95.
  const pad2 = platedSlots.holes.find((h) => Math.abs(h.x_mm - 95) < 1e-3);
  assert.ok(pad2);
  assert.equal(pad2.y_mm, -46);
  assert.equal(pad2.angle_deg, 0);

  // DSN board reads drills from inspect.pads and inspect.vias.
  const dsn = summarizeDrills({
    filename: 'dir/sample.dsn',
    inspect: {
      format: 'dsn',
      design_name: 'dir/sample.dsn',
      pads: [
        { x_mm: 10, y_mm: -10, drill_mm: 1.0, comp_ref: 'J1' },
        { x_mm: 12, y_mm: -10, drill_mm: 0, comp_ref: 'R1' },
      ],
      vias: [{ x_mm: 11, y_mm: -12, drill_mm: 0.4 }],
    },
  });
  assert.equal(dsn.dsn_partial, true);
  assert.equal(dsn.total_holes, 2);
  assert.deepEqual(
    dsn.groups.map((g) => [g.diameter_mm, g.type, g.count]),
    [
      [0.4, 'Via', 1],
      [1, 'PTH', 1],
    ]
  );

  const exp = exportDrills({ filename: 'demo/Slots Test.kicad_pcb', boardBytes, inspect });
  assert.equal(exp.filename, 'slots_test-drills.csv');
  assert.match(exp.text, /^tool,diameter_mm,slot_mm,type,plated,count\r\n/);
  assert.match(exp.text, /T4,1,1x2,Slot,true,2\r\n/);
  assert.match(exp.text, /T5,1,1x2,Slot,false,1\r\n/);
});

test('Headless MCP export_files kind "drills" returns summary + CSV inline, supports download, and enforces pcb_stale', async () => {
  const session = createHeadlessSession();
  const call = async (name, args) => {
    const { content: [{ text }], isError } = await session.runTool(name, args);
    return isError ? { error: text } : JSON.parse(text);
  };

  await call('load_project', { preset: 'zigbee_dongle' });
  assert.match((await call('export_files', { kind: 'drills' })).error, /No board/);

  await call('compile_to_pcb', {});
  const inline = await call('export_files', { kind: 'drills' });
  assert.equal(inline.kind, 'drills');
  assert.equal(inline.filename, 'zigbee-dongle-drills.csv');
  assert.equal(inline.total_holes, 10);
  assert.equal(inline.unique_sizes, 4);
  assert.equal(inline.groups.length, 4);
  assert.equal(inline.groups[3].coordinates_mm.length, 4);
  assert.equal(
    inline.text,
    'tool,diameter_mm,slot_mm,type,plated,count\r\nT1,0.6,0.6x1.4,Slot,true,2\r\nT2,0.6,0.6x1.7,Slot,true,2\r\nT3,0.65,,NPTH,false,2\r\nT4,0.95,,PTH,true,4\r\n'
  );

  const dl = await call('export_files', { kind: 'drills', download: true });
  assert.equal(dl.downloaded, true);
  assert.equal(dl.text, undefined);
  const stored = session.downloads.get(dl.fileId);
  assert.equal(stored.contentType, 'text/csv; charset=utf-8');
  assert.equal(stored.bytes.toString('utf8'), inline.text);

  // Stale PCB blocks drills export until recompiled.
  await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  assert.match((await call('export_files', { kind: 'drills' })).error, /recompile/i);

  // Imported PIC Programmer exposes 7 NPTH holes.
  await call('load_board', { demo: 'pic_programmer' });
  const pic = await call('export_files', { kind: 'drills' });
  assert.equal(pic.total_holes, 245);
  assert.equal(pic.unplated_count, 7);
  assert.equal(pic.plated_count, 238);
  assert.ok(pic.text.includes(',4.3,,NPTH,false,6\r\n'));
  assert.ok(pic.text.includes(',3.5,,NPTH,false,1\r\n'));
});

test('buildDrillHighlightMesh builds finite 3D collar rings for round holes and slots', () => {
  const verts = buildDrillHighlightMesh(
    [
      { x_mm: 10, y_mm: -5, diameter_mm: 0.4, slot_length_mm: null, angle_deg: 0 },
      { x_mm: 20, y_mm: -8, diameter_mm: 1.0, slot_length_mm: 2.0, angle_deg: 45 },
    ],
    [15, -6]
  );
  assert.equal(verts.length, 2 * 24 * 54);
  assert.ok(verts.every(Number.isFinite));
  assert.equal(buildDrillHighlightMesh([], [0, 0]).length, 0);
});

test('In-browser AI agent blocks automatic downloads for export_files kind "drills"', async () => {
  const seen = [];
  const cfgStore = createAiConfigStore({ shared: true });
  cfgStore.configure({
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'test-model',
    enabled: true,
  });
  let callIndex = 0;
  const agent = createAiAgent({
    configStore: cfgStore,
    tools: TOOLS,
    commands: {
      async run(name, args) {
        seen.push({ name, args });
        return { ok: true, result: { kind: 'drills', total_holes: 4 } };
      },
    },
    async fetchImpl() {
      callIndex += 1;
      const body = callIndex === 1
        ? 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc1","type":"function","function":{"name":"export_files","arguments":"{\\"kind\\":\\"drills\\",\\"download\\":true}"}},{"index":1,"id":"tc2","type":"function","function":{"name":"export_files","arguments":"{\\"kind\\":\\"drills\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
        : 'data: {"choices":[{"delta":{"content":"Checked drills."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const res = await agent.send('Check drills');
  assert.equal(res.ok, true);
  // Only the non-download call reached commands.run; download: true was rejected.
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { name: 'export_files', args: { kind: 'drills', download: false } });
  const toolMsgs = agent.getHistory().filter((m) => m.role === 'tool');
  assert.equal(toolMsgs[0].isError, true);
  assert.match(toolMsgs[0].content, /downloads are disabled/i);
  assert.equal(toolMsgs[1].isError, false);
});

test('KiCad drill (offset ox oy) matches router inspect.pads centre on ECC83', async () => {
  const files = loadDemoFiles('ecc83');
  const origText = files.boardBytes.toString('utf8');
  const patched = origText.replace('(drill 1.5)', '(drill 1.5 (offset 0.7 0))');
  assert.notEqual(patched, origText, 'ECC83 must contain a 1.5 mm drill pad');
  const boardBytes = Buffer.from(patched, 'utf8');
  const { inspect } = await inspectNative({ ...files, boardBytes });
  const summary = summarizeDrills({ ...files, boardBytes, inspect });
  const d15 = summary.groups.find((g) => g.diameter_mm === 1.5 && g.type === 'PTH');
  const insp15 = inspect.pads
    .filter((p) => Math.abs(p.drill_mm - 1.5) < 1e-3)
    .map((p) => [Number(p.x_mm.toFixed(4)), Number(p.y_mm.toFixed(4))])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const drill15 = d15.holes.map((h) => [h.x_mm, h.y_mm]);
  assert.deepEqual(drill15, insp15, 'Drill centres must match inspect.pads even with (drill ... (offset 0.7 0))');
});

test('64 KiB response limit omits coordinates_mm on dense boards for both inline and download responses', async () => {
  const vias = Array.from({ length: 6000 }, (_, i) => ({
    x_mm: Number((10 + (i % 100) * 0.5).toFixed(3)),
    y_mm: Number((-10 - Math.floor(i / 100) * 0.5).toFixed(3)),
    drill_mm: 0.3,
  }));
  const exported = exportDrills({
    filename: 'dense.kicad_pcb',
    inspect: { format: 'dsn', design_name: 'dense', pads: [], vias },
  });
  assert.equal(exported.summary.total_holes, 6000);
  const bytes = Buffer.from(exported.text, 'utf8').length;
  assert.ok(bytes < 200, 'CSV itself is tiny');
  assert.ok(Buffer.byteLength(JSON.stringify(exported.info), 'utf8') > 65_536, 'Full coordinates exceed 64 KiB');

  const meta = { kind: 'drills', target: 'current', open_connections: 0, filename: exported.filename, bytes, sha256: 'abc' };
  const inline = buildDrillsResponse(exported, meta, { inlineText: true, limitBytes: 65_536 });
  assert.equal(inline.coordinates_omitted, true);
  assert.equal(inline.groups[0].coordinates_mm, undefined);
  assert.equal(inline.text, exported.text);
  assert.ok(Buffer.byteLength(JSON.stringify(inline), 'utf8') <= 65_536);

  const dl = buildDrillsResponse(exported, { ...meta, downloaded: true }, { inlineText: false, limitBytes: 65_536 });
  assert.equal(dl.coordinates_omitted, true);
  assert.equal(dl.groups[0].coordinates_mm, undefined);
  assert.equal(dl.text, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(dl), 'utf8') <= 65_536);

  // Table tool IDs sort deterministically when Via, PTH, and NPTH share a diameter, and expose tool_numbering_note.
  assert.match(inline.tool_numbering_note, /may differ from Excellon \.drl/i);
  const sameDiam = summarizeDrills({
    filename: 'same.kicad_pcb',
    boardBytes: Buffer.from(`(kicad_pcb
      (footprint "F" (at 10 10) (property "Reference" "J1")
        (pad "1" thru_hole circle (at 0 0) (size 1.4 1.4) (drill 0.8) (layers "*.Cu"))
        (pad "" np_thru_hole circle (at 3 0) (size 0.8 0.8) (drill 0.8) (layers "*.Cu"))))`),
    inspect: { format: 'kicad_pcb', pads: [], vias: [{ x_mm: 15, y_mm: -10, drill_mm: 0.8 }] },
  });
  assert.equal(sameDiam.unique_sizes, 1);
  assert.equal(sameDiam.tool_count, 3);
  assert.deepEqual(
    sameDiam.groups.map((g) => [g.tool, g.type, g.plated, g.diameter_mm]),
    [
      ['T1', 'Via', true, 0.8],
      ['T2', 'PTH', true, 0.8],
      ['T3', 'NPTH', false, 0.8],
    ]
  );
});
