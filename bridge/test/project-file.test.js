// SPDX-License-Identifier: GPL-3.0-only
// A saved project must open as the same schematic in both command queues.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { MAX_PROJECT_FILE_BYTES, openProjectFile, projectFile } from '../../src/doc/project-file.js';
import { createStore } from '../../src/doc/state.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import {
  addBlock, addSymbol, bindPart, connectPins, createZigbeeProject, setNoConnect, setRequirement,
} from '../../src/eda/project.js';
import { createHeadlessSession } from '../mcp-headless.js';

function edited() {
  let p = setRequirement(createZigbeeProject(), { key: 'usb_connector', value: 'USB-A' }).project;
  p = bindPart(p, { ref: 'U1', part: 'ch340c' }).project;
  p = addSymbol(p, { ref: 'R9', part: 'res_1k', value: '4k7 "å" <b>' }).project;
  p = addSymbol(p, { ref: 'J3', symbol_id: 'usb_a_4p' }).project;
  p = connectPins(p, { net: 'EXTRA/1', pins: ['R9.1', 'U9.1'] }).project;
  p = setNoConnect(p, { pin: 'R9.2' }).project;
  p = setRequirement(p, { key: 'enclosure_size', value: '80 x 60 mm' }).project;
  return addBlock(p, { name: 'Extra', refs: ['R9'], links: [{ to: 'blk_usb', label: 'x' }] }).project;
}

const plain = v => JSON.parse(JSON.stringify(v));
const content = p => { const { stale, erc, ...rest } = plain(p); return rest; };
const change = (fn) => {
  const file = JSON.parse(projectFile(createZigbeeProject()).text);
  fn(file.project, file);
  return JSON.stringify(file);
};

test('Every editable field survives saving, and the ERC report is made again', () => {
  for (const p of [createZigbeeProject(), createZigbeeProject({ usbConnector: 'USB-A', injectUartConflict: true }), edited()]) {
    const { filename, text } = projectFile(p);
    assert.equal(filename, 'zigbee-dongle.boardlab.json');
    const opened = openProjectFile(text);
    assert.deepEqual(content(opened), content(p));
    assert.deepEqual(opened.erc, p.erc);
    assert.deepEqual(opened.stale, { erc: false, pcb: true, drc: true, fab: true });
    assert.equal(projectFile(opened).text, text);
  }
});

test('An opened project compiles to the same PCB and can still swap back to USB-C', () => {
  const usbA = setRequirement(createZigbeeProject(), { key: 'usb_connector', value: 'USB-A' }).project;
  const opened = openProjectFile(projectFile(usbA).text);
  assert.deepEqual(compileProjectToKicad(opened), compileProjectToKicad(usbA));
  const back = setRequirement(opened, { key: 'usb_connector', value: 'USB-C' });
  assert.deepEqual(back.impact.added_refs, ['R1', 'R2']);
  assert.equal(back.project.erc.passed, true);
});

test('Damaged and foreign files are refused with a reason', () => {
  const cases = [
    ['{"format":', /damaged/],
    ['null', /not a BoardLab project/],
    ['{"manifest":{},"files":[]}', /not a BoardLab project/],
    [' '.repeat(MAX_PROJECT_FILE_BYTES + 1), /2 MB/],
    [change((p, f) => { f.version = 2; }), /another version/],
    [change((p, f) => { f.project = []; }), /project is missing/],
    [change(p => { delete p.schematic.nets; }), /net list/],
    [change(p => { p.schematic.symbols[0].ref = '<img src=x>'; }), /valid component reference/],
    [change(p => { p.schematic.symbols[1].ref = 'J1'; }), /"J1" appears twice/],
    [change(p => { p.schematic.symbols[0].symbol_id = 'constructor'; }), /unknown symbol/],
    [change(p => { p.schematic.symbols[0].part_id = 'nope'; }), /not in the catalog/],
    [change(p => { delete p.schematic.symbols[5].part_id; }), /fields are missing/],
    [change(p => { p.schematic.symbols[5].value = { a: 1 }; }), /fields are missing/],
    [change(p => { p.requirements.usb_connector.note = 'å'.repeat(1_050_000); }), /2 MB/],
    [change(p => { p.schematic.symbols[0].x = null; }), /J1 x must be a number/],
    [change(p => { p.schematic.nets.push({ ...p.schematic.nets[0] }); }), /net "VBUS" appears twice/],
    [change(p => { p.blocks.push(p.blocks[0]); }), /block "blk_usb" appears twice/],
    [change(p => { p.blocks[0].links = [null]; }), /link/],
    [change(p => { p.requirements.usb_connector.status = 'maybe'; }), /status/],
    [change(p => { p.meta.board_mm.width = 1e9; }), /Board width/],
    [change(p => { p.meta.board_mm.layers = 4; }), /2-layer/],
  ];
  for (const [text, reason] of cases) assert.throws(() => openProjectFile(text), reason);
  assert.throws(() => openProjectFile(7), /Cannot open/);
  const { project } = setRequirement(createZigbeeProject(), { key: 'usb_connector', note: 'å'.repeat(1_050_000) });
  assert.throws(() => projectFile(project), /Cannot save.*2 MB/);
});

function browserQueue() {
  const store = createStore();
  return createCommands({ store, routerClient: {}, board2d: { setData() {} } }).run;
}

function headlessQueue() {
  const session = createHeadlessSession();
  return async (name, args) => {
    const reply = await session.runTool(name, args);
    const text = reply.content[0].text;
    return reply.isError ? { ok: false, error: text } : { ok: true, result: JSON.parse(text) };
  };
}

test('Both queues save the current revision and open it in a new session', async () => {
  const files = [];
  for (const queue of [browserQueue, headlessQueue]) {
    const run = queue();
    assert.match((await run('export_files', { kind: 'project' })).error, /No schematic project/);
    assert.match((await run('export_files', { kind: 'project', download: 'false' })).error, /boolean/);
    await run('load_project', {});
    await run('set_requirement', { key: 'usb_connector', value: 'USB-A' });
    await run('add_symbol', { ref: 'R9', part: 'res_1k' });
    await run('undo');
    const saved = (await run('export_files', { kind: 'project' })).result;
    assert.equal(saved.revision, 2);
    assert.equal(saved.bytes, Buffer.byteLength(saved.text));
    files.push(saved);

    const next = queue();
    await next('load_project', {});
    const before = (await next('project_status')).result;
    const refused = await next('load_project', { content: '{}' });
    assert.match(refused.error, /not a BoardLab project/);
    assert.deepEqual((await next('project_status')).result, before, 'A refused file must leave the open project alone');

    const { result } = await next('load_project', { content: saved.text });
    assert.equal(result.revision, 1);
    assert.equal(result.view_mode, 'schematic');
    assert.equal((await next('get_board_state')).result.label, 'Opened Zigbee 3.0 USB Dongle (USB-A)');
    const { revision, view_mode, pcb_compiled, ...status } = (await run('project_status')).result;
    assert.deepEqual(result.status, status);
    assert.equal((await next('export_files', { kind: 'project' })).result.text, saved.text);
    assert.ok((await next('set_requirement', { key: 'usb_connector', value: 'USB-C' })).ok);
  }
  assert.deepEqual(files[0], files[1]);
});
