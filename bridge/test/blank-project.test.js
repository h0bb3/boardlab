// SPDX-License-Identifier: GPL-3.0-only
// A design from scratch over the tool queue: empty project, catalog parts, placement,
// compile, route and the files a manufacturer asks for. Found by blind agent runs (t1519).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { EXPORT_KINDS, TOOLS } from '../../src/api/schema.js';
import { openProjectFile, projectFile } from '../../src/doc/project-file.js';
import { createStore } from '../../src/doc/state.js';
import { runErc } from '../../src/eda/erc.js';
import { FOOTPRINTS, PARTS_CATALOG, SYMBOLS, searchParts } from '../../src/eda/library.js';
import { compileProjectToKicad } from '../../src/eda/pcb-compiler.js';
import { addSymbol, bindPart, createBlankProject, placeComponents, setRequirement } from '../../src/eda/project.js';
import { exportFabWasm, inspectBoardWasm, routeBoardWasm } from '../../src/router/wasi.js';
import { createHeadlessSession } from '../mcp-headless.js';
import { esp32Project, PARTS, PLACEMENTS, UNUSED, WIRES } from './fixtures/esp32-c3-board.js';

function headless() {
  const session = createHeadlessSession();
  return async (name, args) => {
    const reply = await session.runTool(name, args);
    const text = reply.content[0].text;
    return reply.isError ? { ok: false, error: text } : { ok: true, result: JSON.parse(text) };
  };
}

const wasm = await WebAssembly.compile(readFileSync(new URL('../../assets/router/freerouting-rs.wasm', import.meta.url)));
function browser(store = createStore()) {
  const routerClient = {
    inspect: args => inspectBoardWasm(wasm, args),
    routeWasm: args => routeBoardWasm(wasm, args),
    exportFab: args => exportFabWasm(wasm, args),
  };
  return createCommands({ store, routerClient, board2d: { setData() {} } }).run;
}

const must = run => async (name, args) => {
  const { ok, error, result } = await run(name, args);
  assert.ok(ok, `${name}: ${error}`);
  return result;
};

test('Every catalog part has a symbol, a footprint with a land for each pin, and a category the search offers', () => {
  const categories = TOOLS.find(t => t.name === 'search_parts').input.properties.category.enum;
  for (const part of PARTS_CATALOG) {
    const symbol = SYMBOLS[part.symbol_id], footprint = FOOTPRINTS[part.footprint_id];
    assert.ok(symbol && footprint, part.id);
    const lands = new Set(footprint.pads.map(p => p.number));
    for (const pin of symbol.pins) assert.ok(lands.has(pin.number), `${part.id} pin ${pin.number}`);
    assert.ok(categories.includes(part.category), part.category);
    assert.ok(part.price_breaks.length && part.price_breaks[0].unit_usd === part.unit_price_usd, part.id);
  }
  // Placement compares courtyards, so no land may reach outside its own.
  for (const footprint of Object.values(FOOTPRINTS)) {
    const [w, h] = footprint.courtyard_mm;
    for (const pad of footprint.pads) {
      assert.ok(Math.abs(pad.x) + pad.w / 2 <= w / 2 && Math.abs(pad.y) + pad.h / 2 <= h / 2, `${footprint.id} land ${pad.number}`);
    }
  }
  // The page's own filter lists the categories by hand.
  const page = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  for (const category of categories) assert.ok(page.includes(`<option value="${category}">`), category);
  const ids = TOOLS.find(t => t.name === 'add_symbol').input.properties.symbol_id.description;
  for (const id of Object.keys(SYMBOLS)) assert.ok(ids.includes(id), id);
  // The parts that the first blind runs asked for and did not find.
  for (const query of ['ESP32-C3', 'button', '1x6', '10k']) assert.equal(searchParts({ query }).total_matches > 0, true, query);
});

test('The catalog says which footprints are stand-ins, and where the lands of each part are', () => {
  const parts = new Map(searchParts({}).parts.map(part => [part.id, part]));
  // The demo's connector, regulators, bridge ICs and Zigbee modules are drawn with a few lands each.
  assert.deepEqual([...parts.values()].filter(part => part.footprint_note).map(part => part.id).sort(),
    ['ams1117_3v3', 'ap2112k_3v3', 'ch340c', 'cp2102n', 'usb_a_4p', 'usb_c_6p', 'zigbee_e18', 'zigbee_efr32']);
  assert.match(parts.get('ap2112k_3v3').footprint_note, /^Simplified footprint, not for ordering\. Four corner lands stand in for the package\. A real SOT-23-5 has three leads/);
  // Lands are given as place_component counts: Y up, from the origin, at 0°.
  const module = parts.get('esp32_c3_wroom_02');
  assert.match(module.lands_mm, /^1 \[-8\.75, 2\.9\], 2 \[-8\.75, 1\.4\], .* 18 \[8\.75, 2\.9\], 19 \[0\.96, -3\.3\]$/);
  assert.deepEqual(module.keepout_mm, { x: [-14, 14], y: [3.8, 15] });
  assert.match(module.placement_hint, /antenna is the top 6 mm \(\+Y\)/);
  assert.equal(parts.get('tact_switch_5x5').lands_mm, '1 [-3, 1.85], - [3, 1.85], - [-3, -1.85], 2 [3, -1.85]');
  assert.equal(parts.get('usb_c_6p').placement_hint, 'At 0° the opening faces left (-X). Put it on a board edge with the opening pointing out.');
  for (const id of ['res_10k', 'pin_hdr_1x06', 'esp32_c3_wroom_02', 'tact_switch_5x5']) assert.equal(parts.get(id).footprint_note, undefined);
});

test('A search without a match says what the catalog holds', () => {
  const miss = searchParts({ query: 'stm32' });
  assert.equal(miss.total_matches, 0);
  assert.match(miss.hint, new RegExp(`${PARTS_CATALOG.length} parts.*mcu_module.*no query`));
  const all = searchParts({});
  assert.equal(all.hint, undefined);
  assert.equal(all.catalog_size, PARTS_CATALOG.length);
  assert.equal(all.parts.length, PARTS_CATALOG.length);
  const module = all.parts.find(p => p.lcsc === 'C2934560');
  assert.match(module.pins, /^1 3V3, 2 EN, .*19 GND$/);
  assert.deepEqual(module.courtyard_mm, [20, 20.5]);
});

test('The ESP32-C3 module has its datasheet land pattern', () => {
  const pads = FOOTPRINTS['BoardLab:ESP32-C3-WROOM-02'].pads;
  const at = n => pads.find(p => p.number === String(n));
  // 1.5 mm pitch, rows 17.5 mm apart, pin 1 top left and pin 18 top right, seen from above.
  assert.deepEqual([at(1).x, at(1).y, at(9).y, at(10).x, at(10).y, at(18).y], [-8.75, -2.9, 9.1, 8.75, 9.1, -2.9]);
  assert.equal(at(2).y - at(1).y, 1.5);
  assert.equal(pads.length, 19);
  assert.deepEqual(SYMBOLS.esp32_c3_module.pins.filter(p => p.name === 'GND').map(p => p.number), ['9', '19']);
  // A push button has four lands and two contacts: the two that carry nets are opposite corners.
  const [a, , , b] = FOOTPRINTS['BoardLab:SW_Push_SMD_5.1x5.1mm'].pads;
  assert.deepEqual([a.number, b.number, Math.sign(a.x * b.x), Math.sign(a.y * b.y)], ['1', '2', -1, -1]);
});

test('An empty project has the outline asked for and survives its own file', () => {
  const project = createBlankProject({ name: 'ESP32-C3 dev board', width_mm: 30, height_mm: 40 });
  assert.deepEqual(project.meta.board_mm, { width: 30, height: 40, layers: 2 });
  assert.equal(project.meta.id, 'esp32-c3-dev-board');
  assert.deepEqual([project.schematic.symbols, project.blocks], [[], []]);
  assert.equal(project.erc.passed, true);
  assert.throws(() => createBlankProject({ width_mm: 20 }), /width_mm must be a number from 30 to 200 mm/);
  assert.throws(() => createBlankProject({ height_mm: '40' }), /height_mm must be a number from 18 to 150 mm/);
  assert.deepEqual(createBlankProject().meta.board_mm, { width: 50, height: 40, layers: 2 });
  assert.equal(createBlankProject({ name: '\n ' }).meta.name, 'Untitled board');

  let filled = project;
  for (const [ref, part] of PARTS) filled = addSymbol(filled, { ref, part }).project;
  filled = placeComponents(filled, { placements: PLACEMENTS }).project;
  const opened = openProjectFile(projectFile(filled).text);
  assert.deepEqual(opened.schematic, filled.schematic);
  assert.deepEqual(opened.meta.board_mm, filled.meta.board_mm);
});

test('The outline requirement says what it did to the board', () => {
  const project = createBlankProject({ width_mm: 50, height_mm: 40 });
  const { impact, project: next } = setRequirement(project, { key: 'enclosure_size', value: '30 × 40 mm' });
  assert.deepEqual(impact.board_mm, { width: 30, height: 40, layers: 2 });
  assert.match(impact.summary, /Board outline is now 30 × 40 mm\. Parts keep their positions: move them with place_component/);
  assert.match(setRequirement(next, { key: 'enclosure_size', value: '20x10' }).impact.summary, /now 30 × 18 mm \(20 × 10 mm is outside the supported 30\.\.200 × 18\.\.150 mm\)/);
  assert.match(setRequirement(next, { key: 'enclosure_size', value: 'small' }).impact.summary, /outline is unchanged: give the value as "W × H mm"/);
});

test('A connector wired by hand is not rewired by a note about USB', () => {
  const project = esp32Project();
  const noted = setRequirement(project, { key: 'usb_connector', value: 'USB-A' });
  assert.deepEqual(noted.project.schematic, project.schematic);
  assert.deepEqual([noted.impact.impacted_parts, noted.impact.removed_refs], [[], []]);
  assert.equal(noted.project.requirements.usb_connector.value, 'USB-A');
  // Binding another connector to it changes that part only, as for any symbol.
  assert.throws(() => bindPart(project, { ref: 'J1', part: 'usb_a_4p' }), /incompatible with J1/);
  assert.deepEqual(bindPart(project, { ref: 'J1', part: 'usb_c_6p' }).project.schematic.nets, project.schematic.nets);
});

test('Unknown symbols, parts and footprints are refused with what there is', () => {
  const project = createBlankProject();
  assert.throws(() => addSymbol(project, { symbol_id: 'esp32_c3' }), /Unknown symbol_id "esp32_c3"\. Symbols: usb_c_6p \(USB-C 2\.0 Receptacle\).*esp32_c3_module/);
  assert.throws(() => addSymbol(project, {}), /Give "part" \(a catalog part.*or "symbol_id"\. Symbols: /);
  assert.throws(() => addSymbol(project, { part: 'C0' }), /Catalog part "C0" not found\. search_parts with no query lists the whole catalog/);
  const withLed = addSymbol(project, { part: 'led_green' }).project;
  assert.throws(() => bindPart(withLed, { ref: 'D1', footprint_id: 'Package_SO:SOIC-8' }),
    /Unknown footprint_id "Package_SO:SOIC-8"\. Leave footprint_id out.*BoardLab:LED_0805_2012Metric/);
  assert.equal(bindPart(withLed, { ref: 'D1', footprint_id: 'BoardLab:R_0805_2012Metric' }).project.schematic.symbols[0].footprint_id, 'BoardLab:R_0805_2012Metric');
  // Names that every object has are not symbols or footprints.
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.throws(() => addSymbol(project, { symbol_id: name }), /Unknown symbol_id/);
    assert.throws(() => bindPart(withLed, { ref: 'D1', footprint_id: name }), /Unknown footprint_id/);
  }
});

test('Added symbols get a free place in the schematic beside a large module', () => {
  let project = createBlankProject();
  for (const [ref, part] of PARTS) project = addSymbol(project, { ref, part }).project;
  const boxes = project.schematic.symbols.map(s => ({ ...s, ...SYMBOLS[s.symbol_id] }));
  for (const a of boxes) {
    for (const b of boxes) {
      if (a.ref >= b.ref) continue;
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      assert.ok(apart, `${a.ref} is drawn over ${b.ref}`);
    }
  }
  // An explicit position is still taken as given.
  assert.deepEqual([10, 40], (({ x, y }) => [x, y])(addSymbol(project, { part: 'res_1k', x: 10, y: 40 }).symbol));
});

test('Placement takes PCB millimetres with Y up and refuses what the compiler would', () => {
  let project = createBlankProject({ width_mm: 30, height_mm: 40 });
  for (const [ref, part] of PARTS.slice(0, 3)) project = addSymbol(project, { ref, part }).project;
  const before = JSON.stringify(project);

  const placed = placeComponents(project, { ref: 'U1', at: [15, -11.1] });
  assert.deepEqual(placed.project.schematic.symbols[0].placement_mm, { x: 15, y: 11.1, rot: 0 });
  assert.deepEqual(placed.board, { width_mm: 30, height_mm: 40, x: [0, 30], y: [-40, 0] });
  assert.deepEqual(placed.placements.map(p => [p.ref, p.at, p.auto]), [['U1', [15, -11.1], false], ['J1', null, true], ['U2', null, true]]);
  assert.match(placed.placements[0].hint, /antenna is the top 6 mm \(\+Y\)/);
  assert.equal(before, JSON.stringify(project));

  // Too near the edge, with the range that works.
  assert.throws(() => placeComponents(project, { ref: 'U1', at: [15, -5] }),
    /U1 \(20 × 20\.5 mm at 0°\) does not fit at \[15, -5\]: with 0\.8 mm to the edge its centre must be within x 10\.8\.\.19\.2 and y -28\.95\.\.-11\.05/);
  // A KiCad style position with Y down is outside the board.
  assert.throws(() => placeComponents(project, { ref: 'U1', at: [15, 11.1] }), /does not fit at \[15, 11\.1\].*y −40\.\.0 \(Y up\)/);
  assert.throws(() => placeComponents(project, { ref: 'U9', at: [1, -1] }), /Component "U9" not found\. The schematic has: U1, J1, U2\./);
  assert.throws(() => placeComponents(project, { ref: 'U1' }), /Give "at" for U1 as \[x, y\] in PCB millimetres/);
  assert.throws(() => placeComponents(project, { ref: 'U1', at: [15, -11.1], rotation_deg: '90' }), /rotation_deg for U1 must be a number/);
  assert.throws(() => placeComponents(project, {}), /Give "ref" and "at" for a part, or auto: true without ref/);
  assert.throws(() => placeComponents(createBlankProject(), { auto: true }), /no parts yet\. Add them with add_symbol/);

  // A turn keeps the size along the board's axes right, and is kept by a later move.
  const turned = placeComponents(placed.project, { ref: 'J1', at: [15, -35.4], rotation_deg: 450 });
  const j1 = turned.placements[1];
  assert.deepEqual([j1.rotation_deg, j1.size_mm], [90, [9.6, 7.6]]);
  assert.equal(placeComponents(turned.project, { ref: 'J1', at: [14, -35.4] }).placements[1].rotation_deg, 90);

  // Overlap is said here and not first at compile, and two parts can change places in one call.
  assert.throws(() => placeComponents(turned.project, { ref: 'U2', at: [15, -33] }),
    /U2 \(5\.4 × 4\.6 mm at \[15, -33\]\) would overlap J1 \(9\.6 × 7\.6 mm at \[15, -35\.4\]\)\. Move it at least 7\.61 mm away in x or 6\.21 mm in y/);
  // The distance it names is enough, also where binary fractions fall just short.
  for (const at of [[15 + 7.61, -33], [15 - 7.61, -33], [15, -35.4 + 6.21]]) placeComponents(turned.project, { ref: 'U2', at });
  let row = createBlankProject({ width_mm: 60, height_mm: 40 });
  for (const part of ['res_1k', 'res_10k']) row = addSymbol(row, { part }).project;
  // 13.7 - 10 is a hair under 3.7, which the limit itself would therefore not clear.
  assert.throws(() => placeComponents(placeComponents(row, { ref: 'R1', at: [10, -20] }).project, { ref: 'R2', at: [13.7, -20] }),
    /at least 3\.71 mm away in x or 2\.01 mm in y/);
  for (let i = 0; i < 40; i++) {
    const x = 5 + i * 0.37;
    const first = placeComponents(row, { ref: 'R1', at: [x, -20] }).project;
    placeComponents(first, { ref: 'R2', at: [x + 3.71, -20] });
    placeComponents(first, { ref: 'R2', at: [x, -20 - 2.01] });
  }
  // The ends of the range it names are accepted at any angle.
  for (const rotation_deg of [17, 30, 33.3, 45, 60, 135]) {
    let message = '';
    try { placeComponents(row, { ref: 'R1', at: [0, 0], rotation_deg }); } catch (error) { message = error.message; }
    const [, x0, x1, y0, y1] = message.match(/within x (\d+(?:\.\d+)?)\.\.(\d+(?:\.\d+)?) and y (-\d+(?:\.\d+)?)\.\.(-\d+(?:\.\d+)?)/).map(Number);
    for (const at of [[x0, y0], [x1, y1], [x0, y1], [x1, y0]]) placeComponents(row, { ref: 'R1', at, rotation_deg });
    assert.throws(() => placeComponents(row, { ref: 'R1', at: [x0 - 0.001, y0], rotation_deg }), /does not fit/);
  }

  // Keys are checked inside the list too, and the list is not mixed with a single part.
  assert.throws(() => placeComponents(row, { placements: [{ ref: 'R1', at: [10, -10], rotate: 90 }] }),
    /Unknown key "rotate" in placements\. Each entry takes ref, at, rotation_deg, auto\./);
  assert.throws(() => placeComponents(row, { ref: 'R2', at: [30, -10], placements: [{ ref: 'R1', at: [10, -10] }] }),
    /Give either "placements" or ref, at, not both\./);
  for (const entry of [null, 7, [], 'R1']) assert.throws(() => placeComponents(row, { placements: [entry] }), /Give "ref" and "at"/);
  let pair = createBlankProject({ width_mm: 30, height_mm: 40 });
  for (const part of ['res_1k', 'res_10k']) pair = addSymbol(pair, { part }).project;
  pair = placeComponents(pair, { placements: [{ ref: 'R1', at: [10, -10] }, { ref: 'R2', at: [20, -10] }] }).project;
  assert.throws(() => placeComponents(pair, { ref: 'R1', at: [20, -10] }), /would overlap R2/);
  const swapped = placeComponents(pair, { placements: [{ ref: 'R1', at: [20, -10] }, { ref: 'R2', at: [10, -10] }] });
  assert.deepEqual(swapped.placements.map(p => p.at), [[20, -10], [10, -10]]);

  // Handing parts back.
  const one = placeComponents(turned.project, { ref: 'J1', auto: true });
  assert.deepEqual(one.placements.map(p => p.auto), [false, true, true]);
  const all = placeComponents(turned.project, { auto: true });
  assert.ok(all.all && all.placements.every(p => p.auto && p.at === null));
});

test('An antenna keepout follows its module and keeps placed parts out', () => {
  let project = createBlankProject({ width_mm: 60, height_mm: 50 });
  for (const part of ['C2934560', 'res_10k']) project = addSymbol(project, { part }).project;
  // Placed by BoardLab: the zone is there all the same, and the resistor is kept out of it.
  const auto = compileProjectToKicad(project, { allowErcErrors: true });
  assert.equal(auto.summary.keepout_zones, 1);
  assert.match(auto.kicadPcbText, /\(zone[\s\S]*?\(keepout\s+\(tracks not_allowed\)/);
  const [module, resistor] = auto.placements;
  assert.ok(module.auto && resistor.auto);
  assert.ok(resistor.at[0] - 1.8 > module.at[0] + 10 || resistor.at[1] + 0.95 < module.at[1] - 10.25);

  // Placed by hand: beside the antenna is refused, below the module is fine.
  const placed = placeComponents(project, { ref: 'U1', at: [30, -12] }).project;
  assert.throws(() => placeComponents(placed, { ref: 'R1', at: [45, -5] }),
    /R1 \(3\.6 × 1\.9 mm at \[45, -5\]\) would stand in the 2\.4 ghz antenna keepout of U1, which covers x 16\.\.44 and y -8\.2\.\.-0\.5\. Nothing can be routed there/);
  placeComponents(placed, { ref: 'R1', at: [45, -12] });
  // Moving the module over a part that is already placed is refused the same way.
  const beside = placeComponents(placed, { ref: 'R1', at: [50, -5] }).project;
  assert.throws(() => placeComponents(beside, { ref: 'U1', at: [35, -12] }), /R1 .* would stand in the 2\.4 ghz antenna keepout of U1/);
  // The Zigbee module's keepout reaches past its courtyard as well.
  let zigbee = createBlankProject({ width_mm: 60, height_mm: 40 });
  for (const part of ['zigbee_e18', 'res_10k']) zigbee = addSymbol(zigbee, { part }).project;
  zigbee = placeComponents(zigbee, { ref: 'U1', at: [40, -12] }).project;
  assert.throws(() => placeComponents(zigbee, { ref: 'R1', at: [49.5, -12], rotation_deg: 90 }), /antenna keepout of U1/);
});

test('A turned footprint turns its lands too', () => {
  let project = createBlankProject({ width_mm: 30, height_mm: 40 });
  project = addSymbol(project, { part: 'usb_c_6p' }).project;
  const upright = compileProjectToKicad(placeComponents(project, { ref: 'J1', at: [5, -20] }).project, { allowErcErrors: true });
  assert.match(upright.kicadPcbText, /\(pad "1" smd rect \(at 1\.8 -3\.75\) \(size 1\.6 0\.85\)/);
  // KiCad saves the angle of a pad on the board. Without it the six lands of this
  // connector kept their unturned shape and overlapped: 1.6 mm wide at a 1.5 mm pitch.
  const turned = compileProjectToKicad(placeComponents(project, { ref: 'J1', at: [15, -35.4], rotation_deg: 90 }).project, { allowErcErrors: true });
  assert.match(turned.kicadPcbText, /\(at 15 35\.4 90\)/);
  assert.match(turned.kicadPcbText, /\(pad "1" smd rect \(at 1\.8 -3\.75 90\) \(size 1\.6 0\.85\)/);
  assert.deepEqual(turned.placements, [{
    ref: 'J1', at: [15, -35.4], rotation_deg: 90, size_mm: [9.6, 7.6], auto: false,
    hint: 'At 0° the opening faces left (-X). Put it on a board edge with the opening pointing out.',
  }]);
});

const esp32Unplaced = () => placeComponents(esp32Project(), { auto: true }).project;

test('Compile errors name the tool that moves a part', () => {
  let project = createBlankProject({ width_mm: 30, height_mm: 18 });
  project = addSymbol(project, { part: 'C2934560' }).project;
  assert.throws(() => compileProjectToKicad(project, { allowErcErrors: true }),
    /No collision-free board space remaining on 30×18 mm outline to auto-place U1 .*place_component.*set_requirement\(\{ key: "enclosure_size"/);
  // With nothing placed by hand, arranging again would end the same way: the message does not offer it.
  assert.throws(() => compileProjectToKicad(esp32Unplaced(), { allowErcErrors: true }),
    /to auto-place \w+ .*Automatic placement spreads parts out and cannot pack a board this full\. Place the parts yourself with place_component \(search_parts gives each courtyard_mm and lands_mm/);
  // With one part placed, it does.
  const one = placeComponents(esp32Unplaced(), { ref: 'U1', at: [15, -11.1] }).project;
  assert.throws(() => compileProjectToKicad(one, { allowErcErrors: true }), /Make room by moving parts with place_component, or call place_component\(\{ auto: true \}\)/);
  // A saved file can hold positions that placeComponents would refuse.
  let crowded = createBlankProject({ width_mm: 30, height_mm: 40 });
  for (const part of ['res_1k', 'res_10k']) crowded = addSymbol(crowded, { part }).project;
  for (const symbol of crowded.schematic.symbols) symbol.placement_mm = { x: 10, y: 10, rot: 0 };
  assert.throws(() => compileProjectToKicad(crowded, { allowErcErrors: true }),
    /footprint R2 \(3\.6 × 1\.9 mm at \[10, -10\]\) overlaps R1 \(3\.6 × 1\.9 mm at \[10, -10\]\)\. Move one of them with place_component \(the board spans x 0\.\.30 and y −40\.\.0\), or call place_component\(\{ auto: true \}\)/);
});

async function design(run) {
  const call = must(run);
  const started = await call('load_project', { preset: 'blank', name: 'ESP32-C3 dev board', width_mm: 30, height_mm: 40 });
  assert.equal(started.view_mode, 'schematic');
  assert.deepEqual(started.status.board_mm, { width: 30, height: 40, layers: 2 });
  assert.match(started.next, /add_symbol\(\{ part \}\).*place_component.*compile_to_pcb/);
  for (const [ref, part] of PARTS) {
    const added = await call('add_symbol', { ref, part });
    assert.equal(added.pins[0].pin, `${ref}.1`);
    // What placing it takes is in the reply, and whether its footprint is the real one.
    assert.ok(added.courtyard_mm.length === 2 && added.lands_mm.startsWith('1 ['), ref);
    assert.equal(Boolean(added.footprint_note), ['J1', 'U2'].includes(ref), ref);
  }
  await call('connect_pins', { wires: WIRES });
  for (const pin of UNUSED) await call('set_no_connect', { pin });
  const erc = await call('check_schematic');
  assert.deepEqual([erc.error_count, erc.warning_count], [0, 0]);
  return call;
}

for (const [queue, make] of [['headless', headless], ['browser', browser]]) {
  test(`From an empty project to fabrication files in the ${queue} queue`, async () => {
    const run = make();
    const call = await design(run);

    const refused = await run('place_component', { ref: 'J1', at: [15, -1] });
    assert.match(refused.error, /J1 \(7\.6 × 9\.6 mm at 0°\) does not fit at \[15, -1\]/);
    assert.match((await run('place_component', { ref: 'J1', at: [15, -35.4], rotate: 90 })).error, /rotate/);
    const placed = await call('place_component', { placements: PLACEMENTS });
    assert.equal(placed.pcb_stale, true);
    assert.ok(placed.placements.every(p => !p.auto));
    assert.match(placed.next, /compile_to_pcb/);
    const status = await call('project_status');
    assert.deepEqual(status.schematic.symbols.find(s => s.ref === 'J1').at, [15, -35.4]);
    assert.equal(status.schematic.symbols.find(s => s.ref === 'J1').rotation_deg, 90);

    const compiled = await call('compile_to_pcb');
    assert.equal(compiled.filename, 'esp32-c3-dev-board.kicad_pcb');
    assert.deepEqual(compiled.placements.map(p => [p.ref, ...p.at, p.rotation_deg]).sort(),
      PLACEMENTS.map(p => [p.ref, ...p.at, p.rotation_deg ?? 0]).sort());
    assert.deepEqual([compiled.board.bounds_mm.width, compiled.board.bounds_mm.height], [30, 40]);
    // The lands of the turned connector no longer touch, so the only findings are the open nets.
    assert.equal(compiled.board.drc.error_count, compiled.board.drc.unconnected_count);

    const routed = await call('route_board', { apply: true });
    assert.equal(routed.applied, true);
    const drc = await call('run_drc');
    assert.deepEqual([drc.passed, drc.error_count, drc.unconnected_count], [true, 0, 0]);
    const state = await call('get_board_state');
    assert.equal(state.board.stats.open_connections, 0);
    assert.equal(state.board.stats.total_components, PARTS.length);

    const manifest = await call('export_files', { kind: 'manifest' });
    assert.equal(manifest.open_connections, 0);
    const kinds = manifest.manifest.files.map(f => f.name.replace('esp32-c3-dev-board-', ''));
    assert.deepEqual(kinds, ['F_Cu.gtl', 'B_Cu.gbl', 'F_Mask.gts', 'B_Mask.gbs', 'F_SilkS.gto', 'F_Paste.gtp', 'Edge_Cuts.gm1', 'PTH.drl']);

    // The connector and the regulator are stand-ins, which no check can see: the replies say it.
    const stand = /^Do not order boards from this design as it is: J1, U2 have simplified footprints that do not fit the real parts\. ERC, DRC and DFM compare the board with its own footprints and do not see this\. Tell the user\.$/;
    assert.match(compiled.footprint_warning.warning, stand);
    assert.deepEqual(compiled.footprint_warning.parts.map(part => [part.refs, part.footprint]),
      [[['J1'], 'BoardLab:USB_C_Receptacle_6P_SMD'], [['U2'], 'BoardLab:SOT-23-5_LDO_4P']]);
    assert.match(manifest.footprint_warning.warning, stand);
    // The manifest itself is the router's and is not touched.
    assert.equal(JSON.stringify(manifest.manifest).includes('simplified'), false);

    // This board's package is over the inline limit, and the answer says how to get it anyway.
    const whole = await run('export_files', { kind: 'fab' });
    assert.match(whole.error, /^The inline export limit is 64 KiB \(the fab package is \d+ bytes across 9 files\)\. Ask for a few files at a time with files: \[\.\.\.\], which returns the same text\. The files are esp32-c3-dev-board-F_Cu\.gtl \(\d+ bytes\), /);
    const names = manifest.manifest.files.map(f => f.name);
    const texts = new Map();
    for (const group of [names.slice(0, 2), names.slice(2, 3), names.slice(3, 4), names.slice(4)]) {
      const part = await call('export_files', { kind: 'fab', files: group });
      assert.match(part.footprint_warning.warning, stand);
      assert.deepEqual(part.files.map(f => f.name), group);
      for (const file of part.files) texts.set(file.name, file.text);
    }
    assert.equal(texts.size, 8);
    assert.match(texts.get('esp32-c3-dev-board-F_Cu.gtl'), /^%TF\.GenerationSoftware,[\s\S]*M02\*\s*$/);
    assert.match(texts.get('esp32-c3-dev-board-PTH.drl'), /^M48[\s\S]*M30\s*$/);
    for (const file of manifest.manifest.files) assert.equal(Buffer.byteLength(texts.get(file.name)), file.bytes);
    assert.match((await run('export_files', { kind: 'fab', files: ['F_Cu.gtl'] })).error, /The fab package has no file "F_Cu\.gtl"\. It has: esp32-c3-dev-board-F_Cu\.gtl, /);
    assert.match((await run('export_files', { kind: 'fab', files: [] })).error, /files must be a list of file names from the manifest/);

    const bom = await call('export_files', { kind: 'bom', quantity: 4 });
    assert.match(bom.footprint_warning.warning, stand);
    assert.equal(bom.filename, 'esp32-c3-dev-board-bom-4x.csv');
    assert.deepEqual([bom.quantity, bom.lines, bom.unbound_refs], [4, 11, []]);
    const rows = bom.text.trim().split('\r\n');
    assert.equal(rows[0], 'References,MPN,LCSC,Quantity,Unit price (USD),Line total (USD)');
    assert.equal(rows[1], 'U1,ESP32-C3-WROOM-02-N4,C2934560,4,3.0645,12.258');
    assert.ok(rows.includes('"SW1, SW2",TS-1187A-B-A-B,C318884,8,0.0198,0.1584'));
    assert.ok(rows.includes('J2,PZ254V-11-06P,C492405,4,0.0442,0.1768'));

    const cpl = await call('export_files', { kind: 'cpl' });
    assert.equal(cpl.filename, 'esp32-c3-dev-board-cpl.csv');
    const placedRows = cpl.text.trim().split('\r\n');
    assert.equal(placedRows.length, PARTS.length + 1);
    assert.ok(placedRows.includes('J1,TYPE-C-31-M-12,USB-C SMD,15,-35.4,90,Top'));
    assert.match((await run('export_files', { kind: 'cpl', target: 'proposal' })).error, /No pending routing proposal|no pending routing proposal|approved PCB only/);
    assert.match((await run('export_files', { kind: 'gerber' })).error, /"fab" \(Gerber and drill files\).*"bom".*"cpl" \(pick & place\)/);

    const panel = await call('plan_panel', { cols: 2, rows: 2, separation: 'mouse-bites', rail_mm: 5, include_svg: false });
    assert.deepEqual([panel.boards, panel.width_mm, panel.height_mm], [4, 76, 82]);
    assert.match((await call('plan_panel', { cols: 2, rows: 2, include_svg: false })).how_to_order, /no rails, panel 60 × 80 mm, with the manufacturer’s own panel option \(at JLCPCB “Panel by JLCPCB”\)\. Hand/);
    assert.match(panel.how_to_order, /5 mm rails on the left and right, panel 76 × 82 mm, with the manufacturer’s own panel option \(at JLCPCB “Panel by JLCPCB”, with Edge Rails for the rails\)/);
    assert.match(panel.how_to_order, /^BoardLab writes no panel Gerbers, and a manufacturer does not need them: send the single-board files from export_files\(\{ kind: "fab" \}\) and ask for a panel of 2 × 2 boards, mouse-bite tabs across a 2 mm gap, 5 mm rails on the left and right, panel 76 × 82 mm/);

    // A move makes the PCB stale, and one undo takes it back.
    const moved = await call('place_component', { ref: 'R2', at: [7.6, -37.2] });
    assert.match((await run('export_files', { kind: 'cpl' })).error, /PCB out of date/);
    assert.equal((await call('undo')).revision, moved.revision - 1);
    assert.equal((await call('export_files', { kind: 'cpl' })).sha256, cpl.sha256);
  });
}

test('Both queues answer the new calls alike', async () => {
  const replies = [];
  for (const make of [headless, browser]) {
    const run = make();
    const call = await design(run);
    const placed = await call('place_component', { placements: PLACEMENTS });
    const compiled = await call('compile_to_pcb');
    replies.push({
      placed: { ...placed, revision: 0 },
      placements: compiled.placements,
      bom: (await call('export_files', { kind: 'bom' })).text,
      errors: [
        (await run('load_project', { preset: 'esp32' })).error,
        (await run('load_project', { preset: 'blank', width_mm: 500 })).error,
        (await run('add_symbol', { symbol_id: 'button' })).error,
        (await run('place_component', { ref: 'U1', at: [0, 0] })).error,
      ],
    });
  }
  assert.deepEqual(replies[0], replies[1]);
  assert.match(replies[0].errors[0], /Unknown project preset "esp32"\. Supported: "blank" \(an empty board for a new design\) and "zigbee_dongle"/);
  assert.match(replies[0].errors[1], /width_mm must be a number from 30 to 200 mm/);
  assert.ok(EXPORT_KINDS.includes('bom') && EXPORT_KINDS.includes('cpl'));
});

test('An empty project has nothing for ERC to object to, and parts alone do', () => {
  const project = createBlankProject();
  assert.deepEqual([runErc(project).error_count, runErc(project).warning_count], [0, 0]);
  const withModule = addSymbol(project, { part: 'C2934560' }).project;
  assert.ok(withModule.erc.error_count > 0);
});
