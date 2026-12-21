// SPDX-License-Identifier: GPL-3.0-only
// Comprehensive Step 2 tests: Requirements & Block Diagram impact propagation (USB-C <-> USB-A),
// read-only LCSC/JLCPCB catalog & BOM estimation, deterministic ERC (TX<->TX, RX<->RX, pin_map_mismatch,
// missing_power, voltage_domain_mismatch, no_connect), 1-step undo/redo, KiCad 9 PCB compilation,
// WASM vs native bit-identical routing of the compiled Zigbee dongle, Gerber/Excellon fab export,
// headless MCP end-to-end workflow, and /api/parts read-only endpoint.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { runErc } from '../../src/eda/erc.js';
import { estimateProjectCost, searchParts } from '../../src/eda/library.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import {
  addSymbol,
  bindPart,
  connectPins,
  createZigbeeProject,
  fixUartCrossover,
  setNoConnect,
  setRequirement,
} from '../../src/eda/project.js';
import { runWasi } from '../../src/router/wasi.js';
import { exportFabNative, routeNative } from '../native-router.js';
import { start } from '../server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WASM_PATH = path.join(REPO_ROOT, 'assets', 'router', 'freerouting-rs.wasm');

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  assert.ok(!res.isError, `Tool ${name} returned error: ${res.content?.[0]?.text}`);
  return JSON.parse(res.content[0].text);
}

test('requirements & block diagram: USB-C <-> USB-A swap propagates across blocks, parts, nets, staleness, and BOM cost', () => {
  const proj = createZigbeeProject({ usbConnector: 'USB-C', injectUartConflict: false });
  assert.equal(proj.requirements.usb_connector.value, 'USB-C');
  assert.equal(proj.requirements.usb_connector.status, 'confirmed');
  assert.equal(proj.requirements.enclosure_size.status, 'assumed');
  assert.equal(proj.requirements.cert_target.status, 'open');
  assert.equal(proj.erc.passed, true);
  assert.ok(proj.schematic.symbols.some((s) => s.ref === 'R1'));
  assert.ok(proj.schematic.symbols.some((s) => s.ref === 'R2'));

  const swappedA = setRequirement(proj, { key: 'usb_connector', value: 'USB-A', status: 'confirmed' });
  assert.equal(swappedA.project.requirements.usb_connector.value, 'USB-A');
  assert.ok(swappedA.impact.impacted_blocks.includes('blk_usb'));
  assert.deepEqual(swappedA.impact.removed_refs.sort(), ['R1', 'R2']);
  assert.equal(swappedA.impact.impacted_parts[0].lcsc, 'C46411');
  assert.ok(swappedA.impact.cost_delta_per_board_usd < 0, 'USB-A + removing CC resistors should reduce BOM cost');
  assert.deepEqual(swappedA.impact.invalidated, ['pcb', 'drc', 'fab']);
  assert.equal(swappedA.project.erc.passed, true, 'USB-A swapped schematic must still pass ERC cleanly');
  assert.equal(swappedA.project.schematic.symbols.some((s) => s.ref === 'R1'), false);

  // Swap back to USB-C and confirm R1/R2 and CC1/CC2 return cleanly
  const swappedC = setRequirement(swappedA.project, { key: 'usb_connector', value: 'USB-C', status: 'confirmed' });
  assert.deepEqual(swappedC.impact.added_refs.sort(), ['R1', 'R2']);
  assert.equal(swappedC.project.erc.passed, true);
  assert.ok(swappedC.project.schematic.nets.some((n) => n.name === 'CC1'));
  assert.ok(swappedC.project.schematic.nets.some((n) => n.name === 'CC2'));
});

test('read-only LCSC/JLCPCB catalog search & BOM + bare PCB cost estimate', () => {
  const res = searchParts({ query: 'Zigbee', quantity: 10 });
  assert.equal(res.read_only, true);
  assert.ok(res.stock_disclaimer.toLowerCase().includes('never places orders'));
  assert.ok(res.parts.length >= 2);
  assert.ok(res.parts.some((p) => p.lcsc === 'C2838502'));
  assert.ok(res.parts.some((p) => p.lcsc === 'C2909978'));

  const proj = createZigbeeProject();
  const cost5 = estimateProjectCost(proj, 5);
  const cost25 = estimateProjectCost(proj, 25);
  assert.equal(cost5.read_only, true);
  assert.ok(cost5.bom_per_board_usd > 0);
  assert.ok(cost5.pcb_bare_batch_usd >= 2.0);
  assert.ok(cost25.bom_per_board_usd <= cost5.bom_per_board_usd, 'Higher quantity price break should not increase unit cost');
  assert.ok(cost5.cost_disclaimer.toLowerCase().includes('shipping'));
});

test('ERC catches TX<->TX output_conflict, RX<->RX input_undriven, pin_map_mismatch, missing_power, voltage_domain_mismatch, and no_connect', () => {
  // 1. Intentional UART TX<->TX + RX<->RX conflict
  const badUart = createZigbeeProject({ injectUartConflict: true });
  assert.equal(badUart.erc.passed, false);
  assert.equal(badUart.erc.error_count, 2);
  const codes = new Set(badUart.erc.issues.map((i) => i.code));
  assert.ok(codes.has('output_conflict'), 'ERC must catch TX<->TX output conflict');
  assert.ok(codes.has('input_undriven'), 'ERC must catch RX<->RX undriven input');
  assert.ok(badUart.erc.unsupported_rules.length >= 4, 'ERC must list unsupported verification rules');

  // Fixing UART resolves both
  const fixed = fixUartCrossover(badUart).project;
  assert.equal(fixed.erc.passed, true);
  assert.equal(fixed.erc.error_count, 0);
  assert.equal(fixed.erc.warning_count, 0);

  // 2. Symbol-to-footprint pin-map mismatch
  const badFp = bindPart(fixed, { ref: 'U2', footprint_id: 'BoardLab:SOT-23-3_MismatchTest' }).project;
  assert.equal(badFp.erc.passed, false);
  assert.ok(badFp.erc.issues.some((i) => i.code === 'pin_map_mismatch' && i.refs.includes('U2')));

  // 3. Voltage-domain mismatch: connect 5V VBUS directly to 3.3V-max Zigbee VDD (U3.1)
  const overVolt = connectPins(fixed, { net: 'VBUS', pins: ['U3.1'] }).project;
  assert.equal(overVolt.erc.passed, false);
  assert.ok(overVolt.erc.issues.some((i) => i.code === 'voltage_domain_mismatch' && i.pins.includes('U3.1')));

  // 4. Unconnected pin warning cleared cleanly via set_no_connect
  const extraRes = addSymbol(fixed, { ref: 'R99', symbol_id: 'resistor', part: 'res_1k' }).project;
  assert.ok(extraRes.erc.issues.some((i) => i.code === 'unconnected_pin' && i.pins.includes('R99.1')));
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

test('compile_to_pcb blocks ERC errors, compiles valid KiCad 9 PCB with RF keepout, routes bit-identically in native & WASM, and exports valid Gerbers', async () => {
  const conflictProj = createZigbeeProject({ injectUartConflict: true });
  assert.throws(() => compileProjectToKicad(conflictProj), /ERC failed/i);

  const healthy = fixUartCrossover(conflictProj).project;
  const compiled = compileProjectToKicad(healthy);
  assert.equal(compiled.filename, 'zigbee-dongle.kicad_pcb');
  assert.equal(compiled.summary.keepout_zones, 1);
  assert.ok(compiled.kicadPcbText.includes('(keepout'));

  // Native deterministic route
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
  assert.equal(nat.inspect.stats.open_connections, 0, 'Compiled Zigbee PCB must route to 0 open connections');
  assert.equal(nat.drc.passed, true, 'Routed Zigbee PCB must pass DRC with 0 errors');
  assert.equal(nat.drc.error_count, 0);
  assert.equal(nat.drc.warning_count, 0);
  assert.equal(nat.inspect.keepouts.length, 2, 'RF antenna keepout must be active on both F.Cu and B.Cu');

  // WASM deterministic route -> must be byte-for-byte identical to native!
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
  assert.equal(wasmSha, nat.sha256, 'Zigbee PCB WASM route must be bit-identical to native deterministic route');

  // Fab export produces RS-274X Gerbers + Excellon drill
  const fab = await exportFabNative({
    filename: compiled.filename,
    boardBytes: nat.routedBytes,
    proBytes: proBuf,
  });
  const names = fab.files.map((f) => f.name);
  assert.ok(names.includes('zigbee-dongle-F_Cu.gtl'));
  assert.ok(names.includes('zigbee-dongle-B_Cu.gbl'));
  assert.ok(names.includes('zigbee-dongle-Edge_Cuts.gm1'));
  assert.ok(names.includes('zigbee-dongle.drl'));
});

test('headless MCP end-to-end Zigbee dongle workflow + 1-step undo/redo + Blocks/Schematic/PCB PNG previews + read-only /api/parts', async () => {
  const srv = await start({ port: 0, host: '127.0.0.1', base: '/BoardLab', relayOptions: { allowLocalOrigins: true } });
  const client = new Client({ name: 'boardlab-step2-test', version: '0.2.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/BoardLab/mcp`));

  try {
    // Verify read-only HTTP GET /BoardLab/api/parts
    const partsResp = await fetch(`http://127.0.0.1:${srv.port}/BoardLab/api/parts?q=USB-C&qty=5`);
    assert.equal(partsResp.status, 200);
    const partsJson = await partsResp.json();
    assert.equal(partsJson.read_only, true);
    assert.ok(partsJson.parts.some((p) => p.lcsc === 'C165948'));

    await client.connect(transport);

    // 1. Start Zigbee project with intentional UART TX<->TX conflict
    const startRes = await callJson(client, 'load_project', {
      preset: 'zigbee_dongle',
      usb_connector: 'USB-C',
      inject_uart_conflict: true,
    });
    assert.equal(startRes.revision, 1);
    assert.equal(startRes.status.erc.error_count, 2);

    // 2. Preview Blocks PNG
    const prevBlocks = await client.callTool({
      name: 'preview_board',
      arguments: { view_mode: 'blocks', width: 640, height: 420 },
    });
    assert.ok(!prevBlocks.isError);
    assert.equal(prevBlocks.content[0].type, 'image');
    const blocksPng = Buffer.from(prevBlocks.content[0].data, 'base64');
    assert.deepEqual([...blocksPng.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    // 3. Swap USB-C -> USB-A via set_requirement, inspect impact, then Undo in 1 step!
    const swapRes = await callJson(client, 'set_requirement', {
      key: 'usb_connector',
      value: 'USB-A',
      status: 'confirmed',
    });
    assert.equal(swapRes.revision, 2);
    assert.equal(swapRes.impact.impacted_parts[0].lcsc, 'C46411');
    assert.deepEqual(swapRes.impact.removed_refs.sort(), ['R1', 'R2']);

    const undoSwap = await callJson(client, 'undo');
    assert.equal(undoSwap.revision, 1);
    const stAfterUndo = await callJson(client, 'project_status');
    assert.equal(stAfterUndo.requirements.confirmed.find((r) => r.key === 'usb_connector').value, 'USB-C');

    // 4. Bind higher-stock Zigbee radio module (Radio B C2909978)
    const bindRes = await callJson(client, 'bind_part', { ref: 'U3', part: 'C2909978' });
    assert.equal(bindRes.impact.lcsc, 'C2909978');
    assert.ok(bindRes.impact.cost_delta_per_board_usd > 0);

    // 5. Run check_schematic (ERC) & explain_issue on erc-1
    const ercBad = await callJson(client, 'check_schematic');
    assert.equal(ercBad.passed, false);
    assert.equal(ercBad.error_count, 2);
    const exp1 = await callJson(client, 'explain_issue', { issue_id: 'erc-1' });
    assert.equal(exp1.code, 'output_conflict');

    // Preview Schematic PNG with ERC rings
    const prevSch = await client.callTool({
      name: 'preview_board',
      arguments: { view_mode: 'schematic', focus_issue: 'erc-1', width: 640, height: 420 },
    });
    assert.ok(!prevSch.isError);
    assert.equal(prevSch.content[0].type, 'image');
    const schPng = Buffer.from(prevSch.content[0].data, 'base64');
    assert.deepEqual([...schPng.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);

    // 6. Fix TX<->TX / RX<->RX atomically in 1 step -> 0 errors -> Undo restores 2 errors -> Redo restores 0!
    const fixRes = await callJson(client, 'connect_pins', {
      wires: [
        { net: 'UART_HOST_TX', pins: ['U1.5', 'U3.4'], replace: true },
        { net: 'UART_HOST_RX', pins: ['U3.3', 'U1.6'], replace: true },
      ],
    });
    assert.equal(fixRes.erc.passed, true);
    assert.equal(fixRes.erc.error_count, 0);

    const undoFix = await callJson(client, 'undo');
    assert.equal(undoFix.erc.error_count, 2, '1-step undo must restore the ERC errors');
    const redoFix = await callJson(client, 'redo');
    assert.equal(redoFix.erc.error_count, 0, '1-step redo must restore the clean schematic');

    // 7. Compile to real KiCad 9 PCB -> route -> DRC -> apply -> preview PCB PNG -> export Gerbers!
    const comp = await callJson(client, 'compile_to_pcb');
    assert.equal(comp.compiled, true);
    assert.equal(comp.compile_summary.keepout_zones, 1);

    const routeProp = await callJson(client, 'route_board', { max_passes: 40, apply: false });
    assert.equal(routeProp.diff.open_after, 0);
    assert.equal(routeProp.drc.error_count, 0);

    const applied = await callJson(client, 'apply_proposal', { base_revision: comp.revision });
    assert.equal(applied.applied, true);

    const prevPcb = await client.callTool({
      name: 'preview_board',
      arguments: { view_mode: 'pcb', width: 640, height: 420 },
    });
    assert.ok(!prevPcb.isError);
    assert.equal(prevPcb.content[0].type, 'image');

    const fab = await callJson(client, 'export_files', { kind: 'manifest', target: 'current' });
    assert.ok(fab.manifest.files.some((f) => f.name.endsWith('-F_Cu.gtl')));
    assert.ok(fab.manifest.files.some((f) => f.name.endsWith('.drl')));
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    await srv.close();
  }
});
