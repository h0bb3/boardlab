// SPDX-License-Identifier: GPL-3.0-only
// Comprehensive Step 2 tests: Requirements & Block Diagram impact propagation (USB-C <-> USB-A),
// read-only LCSC/JLCPCB catalog & BOM estimation, deterministic ERC (TX<->TX, RX<->RX, pin_map_mismatch,
// missing_power, voltage_domain_mismatch including VDD->GND, capacitor non-driver, multi-USB GND,
// dangling nets, no_connect), 1-step undo/redo, KiCad 9 PCB compilation (with rotation & overlap checks),
// WASM vs native bit-identical routing of the compiled Zigbee dongle, Gerber/Excellon fab export,
// headless MCP concurrency safety & end-to-end workflow, and /api/parts security boundaries.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { runErc } from '../../src/eda/erc.js';
import { bomCsv } from '../../src/eda/bom.js';
import { estimateProjectCost, PARTS_CATALOG, searchParts } from '../../src/eda/library.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import {
  addBlock,
  addSymbol,
  bindPart,
  connectPins,
  createZigbeeProject,
  setNoConnect,
  setRequirement,
} from '../../src/eda/project.js';
import { runWasi } from '../../src/router/wasi.js';
import { createHeadlessSession } from '../mcp-headless.js';
import { exportFabNative, routeNative } from '../native-router.js';
import { start } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WASM_PATH = path.join(REPO_ROOT, 'assets', 'router', 'freerouting-rs.wasm');

function fixUartWithConnectPins(proj) {
  let next = connectPins(proj, { net: 'UART_HOST_TX', pins: ['U1.5', 'U3.4'], replace: true }).project;
  next = connectPins(next, { net: 'UART_HOST_RX', pins: ['U3.3', 'U1.6'], replace: true }).project;
  return next;
}

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  assert.ok(!res.isError, `Tool ${name} returned error: ${res.content?.[0]?.text}`);
  return JSON.parse(res.content[0].text);
}

test('requirements & block diagram: USB-C <-> USB-A swap preserves single-pin nets, custom R1 resistors, and no-op notes', () => {
  const proj = createZigbeeProject({ usbConnector: 'USB-C', injectUartConflict: false });
  assert.equal(proj.requirements.usb_connector.value, 'USB-C');
  assert.equal(proj.requirements.usb_connector.status, 'confirmed');
  assert.equal(proj.requirements.enclosure_size.status, 'assumed');
  assert.equal(proj.requirements.cert_target.status, 'open');
  assert.equal(proj.erc.passed, true);

  // Regression M1: single-pin net must NOT vanish when swapping USB-C -> USB-A
  const loneNetProj = structuredClone(proj);
  const dpNet = loneNetProj.schematic.nets.find((n) => n.name === 'USB_DP');
  dpNet.pins = ['J1.3'];
  const afterLoneSwap = setRequirement(loneNetProj, { key: 'usb_connector', value: 'USB-A', status: 'confirmed' });
  const dpAfter = afterLoneSwap.project.schematic.nets.find((n) => n.name === 'USB_DP');
  assert.ok(dpAfter && dpAfter.pins.includes('J1.3'), 'USB_DP must not vanish when J1 was its only pin');

  // Normal swap USB-C -> USB-A
  const swappedA = setRequirement(proj, { key: 'usb_connector', value: 'USB-A', status: 'confirmed' });
  assert.equal(swappedA.project.requirements.usb_connector.value, 'USB-A');
  assert.ok(swappedA.impact.impacted_blocks.includes('blk_usb'));
  assert.deepEqual(swappedA.impact.removed_refs.sort(), ['R1', 'R2']);
  assert.equal(swappedA.impact.impacted_parts[0].lcsc, 'C2765195');
  assert.ok(swappedA.impact.cost_delta_per_board_usd !== 0);
  assert.equal(swappedA.project.erc.passed, true);

  // Regression M2: user adds custom resistor (gets R1) while on USB-A; swapping back to USB-C must NOT hijack R1!
  let withCustomR = addSymbol(swappedA.project, { symbol_id: 'resistor', part: 'res_1k', value: '10k' }).project;
  assert.ok(withCustomR.schematic.symbols.some((s) => s.ref === 'R1' && s.value === '10k'));
  withCustomR = connectPins(withCustomR, { net: 'RADIO_nRST', pins: ['R1.1'] }).project;
  withCustomR = connectPins(withCustomR, { net: '3V3', pins: ['R1.2'] }).project;

  const swappedBackC = setRequirement(withCustomR, { key: 'usb_connector', value: 'USB-C', status: 'confirmed' });
  const customR1 = swappedBackC.project.schematic.symbols.find((s) => s.ref === 'R1');
  assert.equal(customR1.value, '10k', 'User R1 must keep its custom value');
  assert.equal(customR1.part_id, 'res_1k', 'User R1 must keep its custom part_id');
  assert.ok(
    swappedBackC.project.schematic.nets.find((n) => n.name === 'RADIO_nRST').pins.includes('R1.1'),
    'User R1 must remain connected to RADIO_nRST'
  );
  assert.equal(swappedBackC.impact.added_refs.length, 2, 'Fresh CC resistors should be allocated alongside user R1');
  assert.equal(swappedBackC.project.erc.passed, true);

  // Regression m3: no-op USB-C requirement update preserves custom note
  const noopNote = setRequirement(swappedBackC.project, {
    key: 'usb_connector',
    value: 'USB-C',
    status: 'confirmed',
    note: 'Waterproof USB-C',
  });
  assert.equal(noopNote.project.requirements.usb_connector.note, 'Waterproof USB-C');
});

test('bind_part preserves footprint_id & shape on J1, rejects incompatible symbols, and addSymbol blocks XSS refs', () => {
  const proj = createZigbeeProject();

  // Regression C1: invalid/XSS component ref rejected at model layer
  assert.throws(
    () => addSymbol(proj, { ref: '<img src=x onerror=alert(1)>', symbol_id: 'usb_a_4p' }),
    /Invalid component reference/i
  );

  // Regression M3: bind_part on J1 preserves footprint_id override AND consistent bindPart impact shape
  const j1Mis = bindPart(proj, {
    ref: 'J1',
    part: 'usb_a_4p',
    footprint_id: 'BoardLab:SOT-23-3_MismatchTest',
  });
  assert.equal(j1Mis.impact.ref, 'J1');
  assert.equal(j1Mis.impact.lcsc, 'C2765195');
  assert.equal(j1Mis.impact.new_footprint, 'BoardLab:SOT-23-3_MismatchTest');
  assert.equal(j1Mis.project.erc.passed, false);
  assert.ok(j1Mis.project.erc.issues.some((i) => i.code === 'pin_map_mismatch' && i.refs.includes('J1')));

  // Regression M3: binding incompatible part (Zigbee radio onto USB-UART bridge) is rejected
  assert.throws(
    () => bindPart(proj, { ref: 'U1', part: 'zigbee_e18' }),
    /incompatible/i
  );
});

test('read-only LCSC/JLCPCB catalog search & BOM + bare PCB cost estimate', () => {
  const res = searchParts({ query: 'Zigbee', quantity: 10 });
  assert.equal(res.read_only, true);
  assert.ok(res.stock_disclaimer.toLowerCase().includes('never places orders'));
  assert.ok(res.parts.length >= 2);
  assert.ok(res.parts.some((p) => p.lcsc === 'C97344'));
  assert.ok(res.parts.some((p) => p.lcsc === 'C518908'));

  // A limited result still reports how many parts matched.
  const limited = searchParts({ limit: 3 });
  assert.equal(limited.parts.length, 3);
  assert.equal(limited.total_matches, PARTS_CATALOG.length);
  const zigbee = searchParts({ query: 'zigbee', limit: 1 });
  assert.deepEqual([zigbee.parts.length, zigbee.total_matches], [1, 2]);
  assert.equal(searchParts({ limit: PARTS_CATALOG.length }).parts.length, PARTS_CATALOG.length);

  // Regression m7: oversized query safely bounded
  const bounded = searchParts({ query: 'a '.repeat(500) });
  assert.equal(bounded.read_only, true);

  const proj = createZigbeeProject();
  const cost5 = estimateProjectCost(proj, 5);
  const cost25 = estimateProjectCost(proj, 25);
  assert.equal(cost5.read_only, true);
  assert.ok(cost5.bom_per_board_usd > 0);
  assert.ok(cost5.pcb_bare_batch_usd >= 2.0);
  assert.ok(cost25.bom_per_board_usd <= cost5.bom_per_board_usd);
});

test('BOM CSV covers the batch, adds up to the estimate and keeps unpriced parts', () => {
  const proj = createZigbeeProject();
  const resistors = (qty) => bomCsv(estimateProjectCost(proj, qty)).split('\r\n').find((row) => row.includes('C23186'));
  assert.equal(resistors(5), '"R1, R2",0805W8F5101T5E,C23186,10,0.008,0.08');
  assert.equal(resistors(10), '"R1, R2",0805W8F5101T5E,C23186,20,0.005,0.1');

  for (const qty of [1, 3, 5, 10, 25]) {
    const cost = estimateProjectCost(proj, qty);
    const rows = bomCsv(cost).trimEnd().split('\r\n').slice(1);
    assert.equal(rows.length, cost.bom_lines.length);
    const sum = rows.reduce((total, row) => total + Number(row.split(',').at(-1)), 0);
    assert.equal(sum.toFixed(2), cost.bom_batch_usd.toFixed(2));
  }

  proj.schematic.symbols.push({ ...proj.schematic.symbols[0], ref: 'R90', part_id: null });
  assert.ok(bomCsv(estimateProjectCost(proj, 5)).endsWith('\r\nR90,,,5,,\r\n'));
});

test('ERC catches TX<->TX, RX<->RX (even with capacitor attached), VDD-to-GND short, pin_map_mismatch, missing_power, over-voltage, dangling net, and allows multi-USB GND', () => {
  // 1. Intentional UART TX<->TX + RX<->RX conflict
  const badUart = createZigbeeProject({ injectUartConflict: true });
  assert.equal(badUart.erc.passed, false);
  assert.equal(badUart.erc.error_count, 2);
  const codes = new Set(badUart.erc.issues.map((i) => i.code));
  assert.ok(codes.has('output_conflict'));
  assert.ok(codes.has('input_undriven'));
  assert.ok(badUart.erc.unsupported_rules.length >= 4);

  // Regression M4.1: adding a capacitor between RX<->RX and GND must NOT silence input_undriven!
  let withCap = addSymbol(badUart, { ref: 'C99', symbol_id: 'capacitor', part: 'cap_100n' }).project;
  withCap = connectPins(withCap, { net: 'UART_RX_BUS', pins: ['C99.1'] }).project;
  withCap = connectPins(withCap, { net: 'GND', pins: ['C99.2'] }).project;
  assert.ok(
    withCap.erc.issues.some((i) => i.code === 'input_undriven' && i.net === 'UART_RX_BUS'),
    'Capacitor blocks DC and must not count as an input driver'
  );

  // Fixing UART via connectPins resolves both
  const fixed = fixUartWithConnectPins(badUart);
  assert.equal(fixed.erc.passed, true);
  assert.equal(fixed.erc.error_count, 0);
  assert.equal(fixed.erc.warning_count, 0);

  // Regression M4.2: wiring 3.3V VDD directly to GND (0V) must trigger voltage_domain_mismatch!
  const vddToGnd = connectPins(fixed, { net: 'GND', pins: ['U3.1'] }).project;
  assert.equal(vddToGnd.erc.passed, false);
  assert.ok(
    vddToGnd.erc.issues.some((i) => i.code === 'voltage_domain_mismatch' && i.pins.includes('U3.1')),
    'Wiring 3.3V VDD to GND must fail ERC'
  );

  // Regression M4.3: second USB connector sharing GND reference must NOT trigger false output_conflict on GND!
  let twoUsb = addSymbol(fixed, { ref: 'J3', symbol_id: 'usb_a_4p', part: 'usb_a_4p' }).project;
  twoUsb = connectPins(twoUsb, { net: 'GND', pins: ['J3.4'] }).project;
  assert.equal(
    twoUsb.erc.issues.some((i) => i.code === 'output_conflict' && i.net === 'GND'),
    false,
    'Shared 0V GND return pins must not raise output_conflict'
  );

  // 2. Symbol-to-footprint pin-map mismatch
  const badFp = bindPart(fixed, { ref: 'U2', footprint_id: 'BoardLab:SOT-23-3_MismatchTest' }).project;
  assert.equal(badFp.erc.passed, false);
  assert.ok(badFp.erc.issues.some((i) => i.code === 'pin_map_mismatch' && i.refs.includes('U2')));

  // 3. Over-voltage: 5V VBUS wired to 3.3V-max Zigbee VDD
  const overVolt = connectPins(fixed, { net: 'VBUS', pins: ['U3.1'] }).project;
  assert.equal(overVolt.erc.passed, false);
  assert.ok(overVolt.erc.issues.some((i) => i.code === 'voltage_domain_mismatch' && i.pins.includes('U3.1')));

  // 4. Unconnected pin warning cleared cleanly via set_no_connect + single-pin dangling net warning (m4)
  const extraRes = addSymbol(fixed, { ref: 'R99', symbol_id: 'resistor', part: 'res_1k' }).project;
  assert.ok(extraRes.erc.issues.some((i) => i.code === 'unconnected_pin' && i.pins.includes('R99.1')));
  const danglingNet = connectPins(extraRes, { net: 'DANGLING_TEST', pins: ['R99.1'] }).project;
  assert.ok(
    danglingNet.erc.issues.some((i) => i.code === 'unconnected_pin' && i.net === 'DANGLING_TEST'),
    'Single-pin dangling net must raise warning'
  );
  const nc1 = setNoConnect(extraRes, { pin: 'R99.1', no_connect: true }).project;
  const nc2 = setNoConnect(nc1, { pin: 'R99.2', no_connect: true }).project;
  assert.equal(nc2.erc.warning_count, 0);
  assert.equal(nc2.erc.error_count, 0);

  // 5. Missing power when U2.4 (3.3V LDO output) is disconnected from 3V3
  const noPwr = structuredClone(fixed);
  const rail = noPwr.schematic.nets.find((n) => n.name === '3V3');
  rail.pins = rail.pins.filter((p) => p !== 'U2.4');
  const ercNoPwr = runErc(noPwr);
  assert.equal(ercNoPwr.passed, false);
  assert.ok(ercNoPwr.issues.some((i) => i.code === 'missing_power' && i.net === '3V3'));
});

test('compile_to_pcb validates ERC, rotation, overlap/stacking, layers, escapes S-exps, and routes bit-identically in native & WASM', async () => {
  const conflictProj = createZigbeeProject({ injectUartConflict: true });
  assert.throws(() => compileProjectToKicad(conflictProj), /ERC failed/i);

  const healthy = fixUartWithConnectPins(conflictProj);

  // Regression m8: unsupported layer count rejected explicitly
  const fourLayer = structuredClone(healthy);
  fourLayer.meta.board_mm.layers = 4;
  assert.throws(() => compileProjectToKicad(fourLayer), /2-layer/i);

  // Regression M5: rotated footprint rotates its keepout polygon too!
  const rotatedProj = structuredClone(healthy);
  rotatedProj.schematic.symbols.find((s) => s.ref === 'U3').placement_mm = { x: 38.4, y: 12.0, rot: 180 };
  const rotCompiled = compileProjectToKicad(rotatedProj);
  // At rot=180 around x=38.4, local ko.x=6.0..11.5 maps to 38.4 - 11.5 = 26.9 .. 38.4 - 6.0 = 32.4 (left of center, NOT >44!)
  const polyBlock = rotCompiled.kicadPcbText.slice(rotCompiled.kicadPcbText.indexOf('(keepout'));
  assert.ok(polyBlock.includes('(xy 26.9 '), 'Rotated 180° keepout polygon must rotate to left of U3 origin');

  // Regression M5: overcrowding auto-placement fails loudly instead of silently stacking at (14, 12)
  let crowded = structuredClone(healthy);
  for (let i = 1; i <= 25; i++) {
    const r = `R${50 + i}`;
    crowded = addSymbol(crowded, { ref: r, symbol_id: 'resistor', part: 'res_1k' }).project;
    crowded = setNoConnect(crowded, { pin: `${r}.1`, no_connect: true }).project;
    crowded = setNoConnect(crowded, { pin: `${r}.2`, no_connect: true }).project;
  }
  assert.throws(() => compileProjectToKicad(crowded), /No collision-free board space/i);

  // Standard USB-C Zigbee compilation + native/WASM bit-identity + Gerbers
  const compiled = compileProjectToKicad(healthy);
  assert.equal(compiled.filename, 'zigbee-dongle.kicad_pcb');
  assert.equal(compiled.summary.keepout_zones, 1);

  const boardBuf = Buffer.from(compiled.kicadPcbText, 'utf8');
  const proBuf = Buffer.from(compiled.kicadProText, 'utf8');
  const nat = await routeNative({
    filename: compiled.filename,
    boardBytes: boardBuf,
    proBytes: proBuf,
    maxPasses: 40,
    seed: 0,
    deterministic: true,
  });
  assert.equal(nat.inspect.stats.open_connections, 0);
  assert.equal(nat.drc.passed, true);
  assert.equal(nat.drc.error_count, 0);
  assert.equal(nat.drc.warning_count, 0);
  assert.equal(nat.inspect.keepouts.length, 6); // 2 layers RF keepout + 2 layers × 2 USB-C NPTH alignment holes

  // WASM deterministic route must be byte-identical to native
  const wasmBytes = fs.readFileSync(WASM_PATH);
  const wasmModule = await WebAssembly.compile(wasmBytes);
  const inFiles = new Map([
    [compiled.filename, new Uint8Array(boardBuf)],
    [compiled.proFilename, new Uint8Array(proBuf)],
  ]);
  const outName = 'zigbee-routed.kicad_pcb';
  const wasiRes = await runWasi(
    wasmModule,
    ['freerouting-rs', compiled.filename, '-o', outName, '--max-passes', '40', '--seed', '0', '--deterministic'],
    inFiles
  );
  assert.equal(wasiRes.exitCode, 0, `WASM routing failed: ${wasiRes.log}`);
  const wasmSha = crypto.createHash('sha256').update(wasiRes.files.get(outName)).digest('hex');
  assert.equal(wasmSha, nat.sha256);

  const fab = await exportFabNative({
    filename: compiled.filename,
    boardBytes: nat.routedBytes,
    proBytes: proBuf,
  });
  const names = fab.files.map((f) => f.name);
  assert.ok(names.includes('zigbee-dongle-F_Cu.gtl'));
  assert.ok(names.includes('zigbee-dongle-B_Cu.gbl'));
  assert.ok(names.includes('zigbee-dongle-Edge_Cuts.gm1'));
  assert.ok(names.includes('zigbee-dongle-PTH.drl'));
});

test('headless MCP serializes concurrent calls (M6), validates args (m2), and executes full Zigbee flow + /api/parts security', async () => {
  // Regression M6: concurrent compile_to_pcb + set_requirement(USB-A) must serialize cleanly (USB-A must NOT be lost!)
  const direct = createHeadlessSession();
  await direct.runTool('load_project', { preset: 'zigbee_dongle', usb_connector: 'USB-C', inject_uart_conflict: false });
  const [compConcurrent, swapConcurrent] = await Promise.all([
    direct.runTool('compile_to_pcb', {}),
    direct.runTool('set_requirement', { key: 'usb_connector', value: 'USB-A', status: 'confirmed' }),
  ]);
  assert.ok(!compConcurrent.isError);
  assert.ok(!swapConcurrent.isError);
  const stAfterRace = JSON.parse((await direct.runTool('project_status', {})).content[0].text);
  assert.equal(
    stAfterRace.requirements.confirmed.find((r) => r.key === 'usb_connector').value,
    'USB-A',
    'Serialized headless queue must preserve USB-A update after compile_to_pcb'
  );

  // Full HTTP MCP + /api/parts security boundaries
  const srv = await start({ port: 0, host: '127.0.0.1', base: '/BoardLab', relayOptions: { allowLocalOrigins: false, origins: ['https://boardlab.example'] } });
  const client = new Client({ name: 'boardlab-step2-test', version: '0.2.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/BoardLab/mcp`));

  try {
    // Regression m7: /api/parts read-only & Origin/Host checks
    const okParts = await fetch(`http://127.0.0.1:${srv.port}/BoardLab/api/parts?q=USB-C&qty=5`);
    assert.equal(okParts.status, 200);
    const partsJson = await okParts.json();
    assert.equal(partsJson.read_only, true);
    assert.ok(partsJson.parts.some((p) => p.lcsc === 'C165948'));

    const badOriginParts = await fetch(`http://127.0.0.1:${srv.port}/BoardLab/api/parts?q=USB-C`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(badOriginParts.status, 403, 'Disallowed Origin must be rejected on /api/parts');

    const postParts = await fetch(`http://127.0.0.1:${srv.port}/BoardLab/api/parts`, { method: 'POST' });
    assert.equal(postParts.status, 404, 'POST /api/parts must not exist (strictly read-only)');

    await client.connect(transport);

    // 1. Start Zigbee project with intentional UART conflict
    const startRes = await callJson(client, 'load_project', {
      preset: 'zigbee_dongle',
      usb_connector: 'USB-C',
      inject_uart_conflict: true,
    });
    assert.equal(startRes.revision, 1);
    assert.equal(startRes.status.erc.error_count, 2);

    // Regression m2: explain_issue({ net }) inspects schematic nets and rejects nonexistent net!
    const netExp = await callJson(client, 'explain_issue', { net: 'UART_TX_BUS' });
    assert.equal(netExp.kind, 'schematic_net');
    assert.equal(netExp.issues.length, 1);
    const badNetExp = await client.callTool({ name: 'explain_issue', arguments: { net: 'NO_SUCH_NET' } });
    assert.equal(badNetExp.isError, true);

    // Regression m2: preview_board clamps metadata width/height & handles extra blocks beyond 96x42
    await callJson(client, 'add_block', { name: 'Sensor Expansion', role: 'I2C sensor header', x: 105, y: 50 });
    const prevBlocks = await client.callTool({
      name: 'preview_board',
      arguments: { view_mode: 'blocks', width: 9999, height: 10 },
    });
    assert.ok(!prevBlocks.isError);
    assert.equal(prevBlocks.content[0].type, 'image');
    const blocksMeta = JSON.parse(prevBlocks.content[1].text);
    assert.equal(blocksMeta.width, 1600);
    assert.equal(blocksMeta.height, 240);

    // 2. Fix TX<->TX / RX<->RX atomically -> Undo restores 2 errors -> Redo restores 0!
    const fixRes = await callJson(client, 'connect_pins', {
      wires: [
        { net: 'UART_HOST_TX', pins: ['U1.5', 'U3.4'], replace: true },
        { net: 'UART_HOST_RX', pins: ['U3.3', 'U1.6'], replace: true },
      ],
    });
    assert.equal(fixRes.erc.passed, true);
    assert.equal(fixRes.erc.error_count, 0);

    const undoFix = await callJson(client, 'undo');
    assert.equal(undoFix.erc.error_count, 2);
    const redoFix = await callJson(client, 'redo');
    assert.equal(redoFix.erc.error_count, 0);

    // 3. Compile -> route -> apply -> reject invalid export kind -> export manifest
    const comp = await callJson(client, 'compile_to_pcb');
    assert.equal(comp.compiled, true);
    const routeProp = await callJson(client, 'route_board', { max_passes: 40, apply: false });
    assert.equal(routeProp.diff.open_after, 0);
    const applied = await callJson(client, 'apply_proposal', { base_revision: comp.revision });
    assert.equal(applied.applied, true);

    const badExport = await client.callTool({ name: 'export_files', arguments: { kind: 'invalid_kind' } });
    assert.equal(badExport.isError, true, 'Invalid export_files kind must be rejected');

    const fab = await callJson(client, 'export_files', { kind: 'manifest', target: 'current' });
    assert.ok(fab.manifest.files.some((f) => f.name.endsWith('-F_Cu.gtl')));
    assert.ok(fab.manifest.files.some((f) => f.name.endsWith('.drl')));
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    await srv.close();
  }
});
