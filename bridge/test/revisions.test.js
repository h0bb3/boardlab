// SPDX-License-Identifier: GPL-3.0-only
// Exercise both command queues with the same revision transitions.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { createDesigner } from '../../src/demo/designer.js';
import { createStore } from '../../src/doc/state.js';
import { addBlock, addSymbol, bindPart, connectPins, createZigbeeProject, setNoConnect, setRequirement } from '../../src/eda/project.js';
import { exportFabWasm, inspectBoardWasm, routeBoardWasm } from '../../src/router/wasi.js';
import { createHeadlessSession } from '../mcp-headless.js';

test('Renaming a block preserves omitted associations, explicit empty arrays clear them', () => {
  const project = createZigbeeProject();
  const original = project.blocks.find(b => b.id === 'blk_usb');
  const rename = { id: original.id, name: 'External USB' };
  const { block } = addBlock(project, rename);
  assert.deepEqual(block, { ...original, name: rename.name });
  const clear = { links: [], requirements: [], refs: [] };
  assert.deepEqual(addBlock(project, { ...rename, ...clear }).block, { ...block, ...clear });
  assert.throws(() => addBlock(project, { ...rename, links: [null] }), /link/i);
});

test('USB swaps preserve extra pins on CC nets and only rewire the primary connector', () => {
  let project = addSymbol(createZigbeeProject(), { ref: 'R4', part: 'res_1k' }).project;
  project = connectPins(project, { net: 'CC1', pins: ['R4.1'] }).project;
  const swapped = setRequirement(project, { key: 'usb_connector', value: 'USBA' }).project;
  assert.equal(swapped.requirements.usb_connector.value, 'USB-A');
  assert.deepEqual(swapped.schematic.nets.find(n => n.name === 'CC1').pins, ['R4.1']);
  assert.ok(!swapped.schematic.nets.some(n => n.name === 'CC2'));
  assert.ok(swapped.erc.issues.some(i => i.code === 'unconnected_pin' && i.net === 'CC1'));
  const restored = bindPart(swapped, { ref: 'J1', part: 'usb_c_6p' }).project;
  assert.deepEqual(restored.schematic.nets.find(n => n.name === 'CC1').pins, ['R4.1', 'J1.5', 'R1.1']);
});

test('Binding another USB port leaves the primary requirement and wiring alone', () => {
  const added = addSymbol(createZigbeeProject(), { ref: 'J3', symbol_id: 'usb_a_4p' }).project;
  const { project, impact } = bindPart(added, { ref: 'J3', part: 'usb_a_4p' });
  assert.equal(impact.new_part, 'usb_a_4p');
  assert.equal(impact.new_footprint, 'BoardLab:USB_A_Molex_48037-2200_Horizontal');
  assert.deepEqual(project.requirements, added.requirements);
  assert.deepEqual(project.schematic.nets, added.schematic.nets);
  assert.throws(() => bindPart(project, { ref: 'J3', part: 'usb_c_6p' }), /incompatible/i);
});

test('Old no-connect markers can be removed even when the symbol or pin is missing', () => {
  const project = createZigbeeProject();
  project.schematic.no_connects = ['R98.1', 'R1.3'];
  const cleared = setNoConnect(project, { pin: 'R98.1', no_connect: false }).project;
  assert.deepEqual(cleared.schematic.no_connects, ['R1.3']);
  assert.deepEqual(setNoConnect(cleared, { pin: 'R1.3', no_connect: false }).project.schematic.no_connects, []);
  assert.deepEqual(project.schematic.no_connects, ['R98.1', 'R1.3']);
});

const wasm = await WebAssembly.compile(readFileSync(new URL('../../assets/router/freerouting-rs.wasm', import.meta.url)));
function browserCommands(store = createStore()) {
  const routerClient = {
    inspect: args => inspectBoardWasm(wasm, args),
    routeWasm: args => routeBoardWasm(wasm, args),
    exportFab: args => exportFabWasm(wasm, args),
  };
  return createCommands({ store, routerClient, board2d: { setData() {} } }).run;
}

test('Requesting a preview manifest never replaces the approved files in the Export tab', async () => {
  const store = createStore();
  const run = browserCommands(store);
  await run('load_project');
  await run('compile_to_pcb');
  const { result: proposal } = await run('route_board');
  assert.ok(proposal.proposal_ready);
  const approved = await run('export_files', { kind: 'manifest', target: 'current' });
  const cached = store.state.fabCache;
  assert.deepEqual(cached.manifest, approved.result.manifest);
  const preview = await run('export_files', { kind: 'manifest', target: 'proposal' });
  assert.notDeepEqual(preview.result.manifest.files, cached.manifest.files);
  assert.ok(store.state.fabCache === cached, 'Individual downloads must still use the approved copper');
  await run('apply_proposal', { base_revision: proposal.base_revision });
  assert.equal(store.state.fabCache, null);
  await run('export_files', { kind: 'manifest' });
  assert.deepEqual(store.state.fabCache.manifest.files, preview.result.manifest.files);
});

test('Demo export warns about the approved board until the routed proposal is applied', async () => {
  const store = createStore();
  const run = browserCommands(store);
  const designer = createDesigner({ store, commands: { run } });
  const call = checkedCalls(run);
  await call('load_project');
  await call('compile_to_pcb');
  const preview = await call('route_board');
  await designer.stepFab();
  assert.match(store.state.messages.at(-1).text, /40 open connections.*before ordering/);
  await call('apply_proposal', { base_revision: preview.base_revision });
  await designer.stepFab();
  assert.doesNotMatch(store.state.messages.at(-1).text, /open connection/);
  assert.equal(store.state.messages.at(-1).trace.open_connections, 0);
});

function headlessCommands() {
  const session = createHeadlessSession();
  return async (name, args) => {
    const reply = await session.runTool(name, args);
    const text = reply.content[0].text;
    return reply.isError ? { ok: false, error: text } : { ok: true, result: JSON.parse(text) };
  };
}

function checkedCalls(run) {
  return async (name, args) => {
    const { ok, error, result } = await run(name, args);
    assert.ok(ok, error);
    return result;
  };
}

test('Only identical PCB files, rules, routed sessions and reports can share a snapshot', () => {
  const store = createStore();
  const board = {
    filename: 'test.dsn', format: 'dsn', boardBytes: new Uint8Array(1024 * 1024),
    proBytes: Uint8Array.of(1), druBytes: Uint8Array.of(2),
    routedOutputName: 'test.ses', routedOutputBytes: Uint8Array.of(3),
    inspect: { nets: [{ name: 'GND' }] }, drc: { issues: [] },
  };
  store.loadInitial(board);
  const original = store.currentRev().board;
  const commit = next => store.commitRevision({ board: next }).board;
  for (const change of [
    b => b.boardBytes[b.boardBytes.length - 1]++,
    b => b.proBytes[0]++,
    b => b.druBytes[0]++,
    b => b.routedOutputBytes[0]++,
    b => { b.routedOutputName = 'other.ses'; },
    b => { b.inspect.nets[0].name = 'VBUS'; },
    b => b.drc.issues.push({ id: 'drc-1' }),
  ]) {
    const different = structuredClone(board);
    change(different);
    assert.ok(commit(different) === different);
  }
  assert.ok(commit(structuredClone(board)) === original);
});

test('Repeated compile and route keep every revision but only two distinct boards', async () => {
  const store = createStore();
  const call = checkedCalls(browserCommands(store));
  await call('load_project');
  await call('compile_to_pcb');
  const compiled = store.currentRev().board;
  const preview = await call('route_board');
  await call('apply_proposal', { base_revision: preview.base_revision });
  const routed = store.currentRev().board;
  assert.ok(routed !== compiled);
  await call('compile_to_pcb');
  assert.ok(store.currentRev().board === compiled);
  await call('route_board', { apply: true });
  assert.ok(store.currentRev().board === routed);
  for (const revision of [4, 3, 2, 1]) assert.equal((await call('undo')).revision, revision);
  for (const revision of [2, 3, 4, 5]) assert.equal((await call('redo')).revision, revision);

  // The result of an abandoned redo branch must not act as a cache.
  for (let i = 0; i < 4; i++) await call('undo');
  await call('compile_to_pcb');
  assert.ok(store.currentRev().board !== compiled);
  assert.equal(store.state.history.length, 2);
  const second = store.currentRev().board;
  await call('load_project');
  await call('compile_to_pcb');
  assert.ok(store.currentRev().board !== second);
});

for (const makeCommands of [browserCommands, headlessCommands]) {
  test(`${makeCommands.name}: exports count open connections on the requested PCB`, async () => {
    const call = checkedCalls(makeCommands());
    await call('load_project');
    await call('compile_to_pcb');
    const preview = await call('route_board');
    for (const kind of ['manifest', 'fab', 'board']) {
      const fabFiles = kind === 'fab' ? { files: ['zigbee-dongle-F_SilkS.gto', 'zigbee-dongle-F_Paste.gtp'] } : {};
      const approved = await call('export_files', { kind, ...fabFiles });
      const proposed = await call('export_files', { kind, target: 'proposal', ...fabFiles });
      assert.equal(approved.open_connections, 40, kind);
      assert.equal(proposed.open_connections, 0, kind);
      if (kind === 'board') continue;
      for (const result of [approved, proposed]) {
        for (const fn of ['Legend,Top', 'Paste,Top']) {
          const entry = result.manifest.files.find(f => f.function === fn);
          assert.ok(entry, fn);
          if (kind === 'fab') assert.ok(result.files.find(f => f.name === entry.name)?.text.includes('%TF.FileFunction,' + fn + '*%'));
        }
      }
    }
    await call('apply_proposal', { base_revision: preview.base_revision });
    assert.equal((await call('export_files', { kind: 'manifest' })).open_connections, 0);
    await call('undo');
    assert.equal((await call('export_files', { kind: 'manifest' })).open_connections, 40);
  });

  test(`${makeCommands.name}: revision labels use the requirement name and routed via count`, async () => {
    const call = checkedCalls(makeCommands());
    await call('load_project');
    await call('set_requirement', { key: 'usb_connector', value: 'USBA' });
    await call('compile_to_pcb');
    assert.equal((await call('undo')).label, 'USB connector → USB-A');
    await call('redo');
    const preview = await call('route_board');
    await call('apply_proposal', { base_revision: preview.base_revision });
    await call('undo');
    assert.equal((await call('redo')).label, 'Routed (5 vias, 0 open)');

    await call('set_requirement', { key: 'usb_connector', label: 'Host port', value: 'USB-C' });
    assert.equal((await call('get_board_state')).label, 'Host port → USB-C');
    await call('compile_to_pcb');
    await call('route_board', { apply: true });
    assert.equal((await call('get_board_state')).label, 'Routed (8 vias, 0 open)');
  });

  test(`${makeCommands.name}: inspect_diff distinguishes schematic changes, proposals and committed copper`, async () => {
    const run = makeCommands();
    const call = checkedCalls(run);
    await call('load_project');
    await call('compile_to_pcb');
    assert.equal((await call('inspect_diff')).comparing, 'none');

    for (const [value, change, before, after] of [['USB-A', 'removed', 40, 30], ['USB-C', 'added', 30, 40]]) {
      const { revision } = await call('set_requirement', { key: 'usb_connector', value });
      const stale = await call('inspect_diff');
      assert.equal(stale.diff.changed_net_count, 0);
      assert.match(stale.explanation, /out of date/i);
      await call('compile_to_pcb');
      const comparison = await call('inspect_diff');
      const { diff, explanation } = comparison;
      assert.equal(comparison.comparing, `revision ${revision} -> revision ${revision + 1}`);
      assert.equal(comparison.base_revision, revision);
      assert.deepEqual([diff.open_before, diff.open_after, diff.open_delta], [before, after, after - before]);
      assert.equal(diff.traces_before + diff.traces_after, 0);
      assert.equal(diff.changed_net_count, 6);
      assert.deepEqual(diff.changed_nets.map(n => [n.name, n.change]), [
        ['VBUS', 'modified'], ['GND', 'modified'], ['USB_DP', 'modified'], ['USB_DM', 'modified'],
        ['CC1', change], ['CC2', change],
      ]);
      for (const n of diff.changed_nets.slice(4)) {
        assert.deepEqual([n.open_before, n.open_after], change === 'removed' ? [1, 0] : [0, 1]);
      }
      assert.ok(explanation.includes(`${before} to ${after}`));
      assert.doesNotMatch(explanation, /rout|proposal|apply|WebAssembly|server/i);
      const short = await call('inspect_diff', { limit: 1 });
      assert.equal(short.diff.changed_nets.length, 1);
      assert.equal(short.diff.changed_net_count, 6);
      assert.equal(short.explanation, explanation);
      assert.deepEqual(await call('inspect_diff', { limit: 'invalid' }), comparison);
      await call('undo');
      assert.deepEqual(await call('inspect_diff'), stale);
      await call('redo');
      assert.deepEqual(await call('inspect_diff'), comparison);
    }

    const beforeRoute = await call('inspect_diff');
    const preview = await call('route_board');
    const pending = await call('inspect_diff');
    assert.match(pending.comparing, /pending proposal/);
    assert.match(pending.explanation, /review.*proposal/i);
    assert.deepEqual(pending.diff, preview.diff);
    assert.equal((await run('apply_proposal', { base_revision: 1 })).ok, false);
    assert.deepEqual(await call('inspect_diff'), pending);
    await call('apply_proposal', { base_revision: preview.base_revision });
    const applied = await call('inspect_diff');
    assert.deepEqual(applied.diff, pending.diff);
    assert.equal(applied.diff.open_after, 0);
    assert.ok(applied.diff.traces_after > 0);
    assert.doesNotMatch(applied.explanation, /proposal|apply|router/i);
    await call('undo');
    assert.deepEqual(await call('inspect_diff'), beforeRoute);
    await call('redo');
    assert.deepEqual(await call('inspect_diff'), applied);
    await call('compile_to_pcb');
    const immediate = await call('route_board', { apply: true });
    assert.doesNotMatch(immediate.explanation, /review|proposal/i);
    assert.deepEqual((await call('inspect_diff')).diff, applied.diff);
  });

  test(`${makeCommands.name}: rejected commands preserve the redo branch and project reload resets history`, async () => {
    const run = makeCommands();
    const call = checkedCalls(run);
    await call('load_project', { inject_uart_conflict: true });
    await call('compile_to_pcb', { allow_erc_errors: true });
    await call('compile_to_pcb', { allow_erc_errors: true });
    await call('undo');
    const before = await call('get_board_state');
    assert.equal(before.redo_depth, 1);
    assert.match((await run('compile_to_pcb')).error, /ERC failed/);
    assert.deepEqual(await call('get_board_state'), before);
    assert.equal((await call('redo')).revision, 3);
    await call('load_project');
    const fresh = await call('get_board_state');
    assert.equal(fresh.loaded, false);
    assert.equal(fresh.undo_depth + fresh.redo_depth, 0);
  });

  test(`${makeCommands.name}: only existing pins can be marked no-connect, rejected edits preserve redo`, async () => {
    const run = makeCommands();
    const call = checkedCalls(run);
    const warnings = erc => erc.issues.filter(i => i.code === 'unconnected_pin').flatMap(i => i.pins).sort();
    await call('load_project');
    await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
    await call('undo');
    const before = await call('get_board_state');
    const project = await call('project_status');
    assert.equal(before.redo_depth, 1);
    for (const pin of ['R98.1', 'R1.3', 'R1.01', 'R1.1.extra', 'R1.']) {
      const rejected = await run('set_no_connect', { pin });
      assert.equal(rejected.ok, false, pin);
      assert.match(rejected.error, /symbol|pin/i);
      assert.deepEqual(await call('get_board_state'), before);
      assert.deepEqual(await call('project_status'), project);
    }
    await call('redo');
    // USB-A has no CC1 pin, even though the previous J1 did.
    assert.equal((await run('set_no_connect', { pin: 'J1.5' })).ok, false);
    await call('add_symbol', { ref: 'R98', part: 'res_1k' });
    assert.deepEqual(warnings(await call('check_schematic')), ['R98.1', 'R98.2']);
    const marked = await call('set_no_connect', { pin: ' R98.1 ' });
    assert.deepEqual(warnings(marked.erc), ['R98.2']);
    assert.equal((await call('project_status')).schematic.no_connect_count, 1);
    const wired = await call('connect_pins', { net: 'GND', pins: ['R98.1'] });
    assert.ok(wired.nets[0].pins.includes('R98.1'));
    assert.deepEqual(warnings(wired.erc), ['R98.2']);
    assert.equal((await call('project_status')).schematic.no_connect_count, 0);
  });

  test(`${makeCommands.name}: stale PCB cannot be routed or sent to fabrication across undo, redo and branching`, async () => {
    const run = makeCommands();
    const call = checkedCalls(run);
    await call('load_project');
    const original = await call('compile_to_pcb');
    await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
    await call('undo');
    assert.equal((await call('get_board_state')).pcb_stale, false);
    await call('redo');
    const stale = await call('get_board_state');
    assert.equal(stale.pcb_stale, true);
    assert.equal((await call('run_drc')).pcb_stale, true);
    for (const apply of [false, true]) {
      assert.match((await run('route_board', { apply, max_passes: 1 })).error, /recompile/i);
    }
    for (const kind of ['manifest', 'fab']) {
      assert.match((await run('export_files', { kind })).error, /recompile/i);
    }
    assert.deepEqual(await call('get_board_state'), stale);
    const updated = await call('compile_to_pcb');
    assert.equal(updated.board.stats.total_components, original.board.stats.total_components - 2);
    assert.ok((await call('export_files', { kind: 'manifest' })).manifest);
    await call('undo');
    assert.equal((await call('get_board_state')).pcb_stale, true);
    const bad = await run('connect_pins', { wires: [
      { net: 'TEST', pins: ['U1.5'] },
      { net: 'GND', pins: ['  '], replace: true },
    ] });
    assert.match(bad.error, /pin/i);
    assert.equal((await call('get_board_state')).redo_depth, 1);
    await call('redo');
    assert.equal((await call('get_board_state')).pcb_stale, false);
    await call('undo');
    await call('set_no_connect', { pin: 'U1.8' });
    assert.equal((await call('get_board_state')).redo_depth, 0);
    assert.equal((await run('redo')).ok, false);
  });
}

test('Selections and issue IDs belong to one inspection, independent highlights survive', () => {
  const store = createStore();
  const base = { inspect: { stats: {} }, drc: {} };
  store.loadInitial(base);
  const issue = { kind: 'issue', id: 'drc-1', net: 'A' };
  const proposal = { ...base, baseRevision: 1 };
  store.setSelection(issue, { highlight_net: 'A', focus_issue: issue.id });
  store.state.selectedIssueDetail = issue;
  store.setProposal(proposal);
  assert.equal(store.state.selection, null);
  assert.equal(store.state.selectedIssueDetail, null);
  assert.equal(store.state.view.focus_issue, '');
  assert.equal(store.state.view.highlight_net, '');
  store.setSelection({ kind: 'via', id: 5, net: 'B' }, { highlight_net: 'B' });
  store.discardProposal();
  assert.equal(store.state.selection, null);
  assert.equal(store.state.view.highlight_net, '');
  store.setProposal(proposal);
  store.setSelection({ kind: 'trace', id: 2, net: 'A' }, { highlight_net: 'B' });
  store.applyProposal(1);
  assert.equal(store.state.selection, null);
  assert.equal(store.state.view.highlight_net, 'B');
  store.setSelection({ kind: 'pad', id: 1, net: 'C' }, { highlight_net: 'C' });
  store.undo();
  assert.equal(store.state.view.highlight_net, '');
  store.redo();
  assert.equal(store.state.selection, null);

  const project = createZigbeeProject({ injectUartConflict: true });
  store.loadProject(project);
  store.setSelection({ kind: 'erc_issue', id: 'erc-1', net: 'UART_TX_BUS' },
    { focus_issue: 'erc-1', highlight_net: 'UART_TX_BUS' });
  store.commitRevision({ project: createZigbeeProject() });
  assert.equal(store.state.selection, null);
  assert.equal(store.state.view.focus_issue, '');
  assert.equal(store.state.view.highlight_net, '');
});

test('Discard without a proposal preserves generated files and the current focus', () => {
  const store = createStore();
  store.loadInitial({ filename: 'test.kicad_pcb' });
  const fab = { files: [] };
  store.setFabCache(fab);
  store.setView({ focus_issue: 'drc-1' });
  assert.equal(store.discardProposal(), false);
  assert.equal(store.state.fabCache, fab);
  assert.equal(store.state.view.focus_issue, 'drc-1');
});
