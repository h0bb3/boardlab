// SPDX-License-Identifier: GPL-3.0-only
// Tests for native freerouting-rs runner, WASM-vs-native byte identity, DRC, and Gerber/Excellon validity.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  DEMOS_DIR,
  REPO_ROOT,
  exportFabNative,
  inspectNative,
  loadDemoFiles,
  routeNative,
} from '../native-router.js';
import { renderBoardPng } from '../preview-png.js';
import { routeBoardWasm } from '../../src/router/wasi.js';

const EXPECTED_ROUTING_HASHES = {
  // Original t720 fixtures.
  ecc83: '75f453cc900cf0f6cb98b3d8ff7b195d609082e6f0aed286cf83d814445e24ee',
  sonde_xilinx: 'cfbe686ff3fa9c208b9efdc685a644dc40332838d62b3af343167733d883e047',
  // Larger board verified with both engines at 48d22d7.
  pic_programmer: '96d88619622c2095d5ba7d3b8baca83931d2ebfbe60fec5b0dbd69d5f3d90444',
};

function parseGerberStats(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const apertures = lines.filter((l) => l.startsWith('%ADD'));
  const flashes = lines.filter((l) => l.endsWith('D03*'));
  const draws = lines.filter((l) => l.endsWith('D01*'));
  return {
    hasFs: lines.some((l) => l.startsWith('%FSLAX46Y46*%')),
    hasMm: lines.includes('%MOMM*%'),
    hasEnd: lines[lines.length - 1] === 'M02*',
    apertures: apertures.length,
    flashes: flashes.length,
    draws: draws.length,
  };
}

function parseExcellonStats(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tools = lines.filter((l) => /^T\d+C\d+\.\d+$/.test(l));
  const hits = lines.filter((l) => /^X-?\d+\.\d+Y-?\d+\.\d+$/.test(l));
  return {
    hasHeader: lines[0] === 'M48',
    hasMetric: lines.includes('METRIC'),
    hasEnd: lines[lines.length - 1] === 'M30',
    tools: tools.length,
    hits: hits.length,
  };
}

test('native inspect and DRC on sonde_xilinx and ecc83', async () => {
  const sonde = loadDemoFiles('sonde_xilinx');
  const r = await inspectNative(sonde);
  assert.equal(r.inspect.format, 'kicad_pcb');
  assert.equal(r.inspect.stats.open_connections, 66);
  assert.equal(r.inspect.stats.signal_layers, 2);
  assert.equal(r.drc.passed, false);
  const pourWarns = r.drc.issues.filter((i) => i.code === 'pour_unfilled_connection').length;
  assert.equal(r.drc.unconnected_count + pourWarns, 66);
  assert.ok(r.drc.unconnected_count > 0);
  assert.ok(r.drc.unsupported_rules.length >= 3);

  const ecc = loadDemoFiles('ecc83');
  const re = await inspectNative(ecc);
  assert.equal(re.inspect.stats.open_connections, 20);
  assert.ok(re.inspect.stats.pour_zones >= 1);
});

test('WASM and native deterministic routing are byte-identical and match reference hashes', async () => {
  const wasmPath = path.join(REPO_ROOT, 'assets', 'router', 'freerouting-rs.wasm');
  assert.ok(fs.existsSync(wasmPath), 'WASM binary must exist; run ./tools/build-router.sh');
  const mod = await WebAssembly.compile(fs.readFileSync(wasmPath));
  assert.equal(WebAssembly.Module.customSections(mod, 'name').length, 0);
  const [producers] = WebAssembly.Module.customSections(mod, 'producers');
  assert.match(new TextDecoder().decode(producers), /rustc/);
  assert.equal(WebAssembly.Module.customSections(mod, 'target_features').length, 1);

  for (const [id, expected] of Object.entries(EXPECTED_ROUTING_HASHES)) {
    const demo = loadDemoFiles(id);
    const [nat, wasm] = await Promise.all([
      routeNative({ ...demo, maxPasses: 40, deterministic: true }),
      routeBoardWasm(mod, { ...demo, maxPasses: 40 }),
    ]);
    assert.equal(wasm.sha256, nat.sha256, `${id}: WASM and native deterministic outputs must match byte-for-byte`);
    assert.equal(wasm.sha256, expected, `${id}: must match reference hash`);
    assert.equal(wasm.drc.error_count, 0);
  }
});

test('Specctra DSN routing produces valid SES and DRC notes DSN limits', async () => {
  const dsn = loadDemoFiles('sonde_xilinx-dsn');
  const r = await routeNative({ ...dsn, maxPasses: 40, deterministic: true });
  assert.equal(r.outputName, 'sonde_xilinx.ses');
  assert.ok(r.routedBytes.toString('utf8').startsWith('(session '));
  assert.equal(r.inspect.stats.open_connections, 0);
  assert.equal(r.drc.error_count, 0);
  assert.ok(r.drc.unsupported_rules.some((u) => /DSN/i.test(u)));
});

test('DRC inspects reloaded routed .kicad_pcb (UserFixed tracks)', async () => {
  const sonde = loadDemoFiles('sonde_xilinx');
  const routed = await routeNative({ ...sonde, maxPasses: 40, deterministic: true });
  // Reload the routed file as input (tracks become UserFixed) and confirm DRC passes cleanly
  const cleanCheck = await inspectNative({
    filename: 'sonde_xilinx.kicad_pcb',
    boardBytes: routed.routedBytes,
    proBytes: sonde.proBytes,
  });
  assert.equal(cleanCheck.drc.passed, true);
  assert.equal(cleanCheck.drc.error_count, 0);
  assert.ok(cleanCheck.inspect.stats.total_traces > 20);
});

test('Gerber RS-274X and Excellon drill export parses back cleanly', async () => {
  const sonde = loadDemoFiles('sonde_xilinx');
  const routed = await routeNative({ ...sonde, maxPasses: 40, deterministic: true });
  const fab = await exportFabNative({
    filename: 'sonde_xilinx.kicad_pcb',
    boardBytes: routed.routedBytes,
    proBytes: sonde.proBytes,
  });

  const byName = new Map(fab.files.map((f) => [f.name, f]));
  assert.ok(byName.has('sonde_xilinx-F_Cu.gtl'));
  assert.ok(byName.has('sonde_xilinx-B_Cu.gbl'));
  assert.ok(byName.has('sonde_xilinx-F_Mask.gts'));
  assert.ok(byName.has('sonde_xilinx-B_Mask.gbs'));
  assert.ok(byName.has('sonde_xilinx-Edge_Cuts.gm1'));
  assert.ok(byName.has('sonde_xilinx-PTH.drl'));
  assert.ok(byName.has('sonde_xilinx-manifest.json'));

  const top = parseGerberStats(byName.get('sonde_xilinx-F_Cu.gtl').text);
  assert.equal(top.hasFs, true);
  assert.equal(top.hasMm, true);
  assert.equal(top.hasEnd, true);
  assert.ok(top.apertures >= 2);
  assert.ok(top.flashes > 20);
  assert.ok(top.draws > 20);

  const edge = parseGerberStats(byName.get('sonde_xilinx-Edge_Cuts.gm1').text);
  assert.equal(edge.hasEnd, true);
  assert.ok(edge.draws >= 4);

  const drl = parseExcellonStats(byName.get('sonde_xilinx-PTH.drl').text);
  assert.equal(drl.hasHeader, true);
  assert.equal(drl.hasMetric, true);
  assert.equal(drl.hasEnd, true);
  assert.ok(drl.tools >= 1);
  assert.equal(drl.hits, fab.manifest.total_holes);
  assert.ok(drl.hits > 50);
});

test('headless PNG preview renders valid PNG with non-background copper pixels', async () => {
  const sonde = loadDemoFiles('sonde_xilinx');
  const routed = await routeNative({ ...sonde, maxPasses: 40, deterministic: true });
  const png = renderBoardPng(routed.inspect, { drc: routed.drc, width: 640, height: 420 });
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(png.length > 4000, 'PNG should contain non-trivial board imagery');
});

test('headless preview marks the first 80 DRC issues and draws a late focus last', async () => {
  const { inspect, drc } = await inspectNative(loadDemoFiles('pic_programmer'));
  const render = (issues, focus_issue = '') => renderBoardPng(inspect, {
    drc: { issues }, view: { focus_issue }, width: 480, height: 320,
  });
  const first = drc.issues.slice(0, 80);
  const last = drc.issues.at(-1);
  assert.equal(last.id, 'drc-125');
  assert.deepEqual(render(drc.issues), render(first));
  assert.notDeepEqual(render(first), render(first.slice(0, 79)));
  // Put the late issue on top of a warning at exactly the same point.
  const warning = { ...last, id: 'drc-1', severity: 'warning' };
  const full = [warning, ...Array(79).fill({ location_mm: null }), last];
  const focused = render(full, last.id);
  assert.deepEqual(focused, render([last, warning], last.id));
  assert.notDeepEqual(focused, render(full, warning.id));
});

test('native router rejects invalid filenames cleanly without leaking host paths', async () => {
  await assert.rejects(
    () =>
      inspectNative({
        filename: '../../etc/passwd',
        boardBytes: Buffer.from('(kicad_pcb)'),
      }),
    /Filename must be a plain \.kicad_pcb or \.dsn filename/
  );
  assert.ok(fs.existsSync(path.join(DEMOS_DIR, 'sonde_xilinx.kicad_pcb')));
});
