// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommands } from '../../src/api/commands.js';
import { READS, TOOLS } from '../../src/api/schema.js';
import { inspectPinout, pinoutCsv } from '../../src/doc/pinout.js';
import { pinoutSvg } from '../../src/doc/pinout-svg.js';
import { createStore } from '../../src/doc/state.js';
import { createZigbeeProject, setNoConnect } from '../../src/eda/project.js';
import { createHeadlessSession } from '../mcp-headless.js';
import { inspectNative, loadDemoFiles } from '../native-router.js';

const part = (sheet, ref) => sheet.components.find(c => c.ref === ref);
const peers = (sheet, net) => sheet.shared_nets.find(g => g.net === net)?.pins;

test('Logical pins use library numbers, exact grid positions, types and shared nets before compilation', () => {
  const { project } = setNoConnect(createZigbeeProject(), { pin: 'U1.8' });
  const before = structuredClone(project);
  const sheet = inspectPinout({ project, revision: 2 });
  assert.equal(sheet.target, 'schematic');
  assert.deepEqual(sheet.components.map(c => c.ref), ['J1', 'J2', 'U1', 'U2', 'U3']);
  assert.deepEqual(part(sheet, 'J1').pins.map(p => p.category), ['Power', 'Ground', 'Signal', 'Signal', 'Signal', 'Signal']);
  assert.deepEqual(part(sheet, 'U2').pins.map(p => p.number), ['1', '2', '3', '4']);
  assert.deepEqual(part(sheet, 'U3').pins[6], {
    number: '7', name: 'SWDIO', type: 'bidirectional', net: 'SWDIO', category: 'Signal', location: [90, 21], pads: [],
  });
  assert.equal(part(sheet, 'U1').pins[7].category, 'NC');
  assert.equal(peers(sheet, 'RADIO_nRST'), undefined);
  assert.deepEqual(peers(sheet, 'LED_DRIVE'), ['U3.6', 'R3.1']);
  assert.deepEqual(peers(sheet, 'UART_HOST_TX'), ['U1.5', 'U3.4']);
  assert.deepEqual(peers(sheet, '3V3'), ['J2.1', 'U1.7', 'U2.4', 'U3.1', 'C2.1', 'C3.1']);
  assert.match(pinoutCsv(sheet), /J1,USB-C 2.0,1,VBUS,power_out,VBUS,Power,,,\r\n/);
  assert.deepEqual(project, before);
});

test('PIC Programmer keeps physical lands, KiCad pin names, NC flags and exact net identifiers', async () => {
  const board = loadDemoFiles('pic_programmer');
  board.inspect = (await inspectNative(board)).inspect;
  const sheet = inspectPinout({ board, revision: 1 });
  assert.equal(sheet.components.length, 13);
  assert.equal(part(sheet, 'J1').pins.length, 9);
  assert.equal(part(sheet, 'P3').pins.length, 40);
  assert.equal(part(sheet, 'J1').pins[2].category, 'Signal'); // /VPP_ON
  const u1 = part(sheet, 'U1');
  assert.equal(u1.value, '24Cxx');
  assert.deepEqual(u1.pins[4].pads[0].point_mm, [186.69, -116.84]);
  assert.deepEqual(u1.pins[4].pads[0].layers, ['F.Cu', 'B.Cu']);
  assert.equal(u1.pins[4].name, 'SDA');
  assert.equal(u1.pins[6].net, 'NC');
  assert.equal(u1.pins[6].category, 'NC');
  assert.equal(peers(sheet, 'NC'), undefined);
  assert.equal(part(sheet, 'P2').pins[19].category, 'Power');
  assert.deepEqual(peers(sheet, '/VPP{slash}MCLR'), ['P2.1', 'P3.1', 'U5.4', 'U6.4', 'R18.2']);
  assert.match(pinoutCsv(sheet), /,\/VPP\{slash\}MCLR,/);
  assert.match(pinoutSvg(sheet, part(sheet, 'P2')), /\/VPP\/MCLR/);
  const u5 = pinoutSvg(sheet, part(sheet, 'U5'), { interactive: true });
  assert.match(u5, />ICSPC\/RB6 I\/O</);
  assert.match(u5, />ICSPD\/RB7 I\/O</);
  assert.doesNotMatch(u5, />…\/O</);
});

test('Rail aliases and a no_connect type on a real net preserve PCB connectivity', () => {
  const names = ['GNDA', 'GNDD', '/audio/VSSA', '+3.3VA', 'CLK', 'CLK', 'VPP_ON', '3V3_EN',
    'VCCIO', 'VDDIO', 'VSSIO', 'VDDIO_EN'];
  const inspect = {
    format: 'kicad_pcb', layers: [{ name: 'F.Cu' }],
    nets: names.map((name, i) => ({ id: i + 1, name })),
    pads: names.map((net, i) => ({
      comp_ref: 'U1', pin_name: String(i + 1), id: i, net_id: names.indexOf(net) + 1,
      x_mm: i, y_mm: 0, layers: [0],
    })),
  };
  const pads = names.map((_, i) => `(pad "${i + 1}" smd rect (pintype "${i < 3 ? 'power_in' : i === 4 ? 'no_connect' : 'passive'}"))`);
  const boardBytes = Buffer.from(`(kicad_pcb (footprint "IC" (property "Reference" "U1") ${pads.join(' ')}))`);
  const sheet = inspectPinout({ board: { inspect, boardBytes, filename: 'test.kicad_pcb' } });
  assert.deepEqual(sheet.components[0].pins.map(p => p.category),
    ['Ground', 'Ground', 'Ground', 'Power', 'Signal', 'Signal', 'Signal', 'Signal',
      'Power', 'Power', 'Ground', 'Signal']);
  assert.deepEqual(peers(sheet, 'CLK'), ['U1.5', 'U1.6']);
  assert.match(pinoutCsv(sheet), /,no_connect,CLK,Signal,/);
});

test('ECC83 and Specctra imports use the input name and reported layer stack', async () => {
  for (const demo of ['ecc83', 'sonde_xilinx-dsn']) {
    const board = loadDemoFiles(demo);
    board.inspect = (await inspectNative(board)).inspect;
    const sheet = inspectPinout({ board, revision: 1 });
    if (demo === 'ecc83') {
      assert.deepEqual(sheet.components.map(c => [c.ref, c.pins.length]), [['U1', 9]]);
    } else {
      assert.equal(sheet.board, 'sonde_xilinx');
      const pins = part(sheet, 'J1').pins;
      assert.equal(pins.find(p => p.net === '/VCC_SENSE-ERROR*').category, 'Signal');
      assert.equal(part(sheet, 'J2').pins.find(p => p.net === '/PWR_3,3-5V').category, 'Power');
      assert.equal(pins.length, 25);
      assert.ok(pins.some(p => p.pads[0].layers[0] === 'bottom_copper'));
      assert.ok(pins.some(p => p.pads[0].layers[0] === 'top_copper'));
    }
  }
});

test('Repeated lands remain addressable, numbered pins sort naturally and exported text stays literal', () => {
  const value = '="A,B"&<tag>';
  const inspect = {
    format: 'dsn', components: [{ ref_des: 'J10', footprint: value }],
    layers: [{ name: 'F.Cu' }], nets: [{ id: 1, name: '/bus<&>"' }],
    pads: ['J10', 'J2'].flatMap((comp_ref, i) => ['A10', 'A2', 'A1', 'A1'].map((pin_name, j) => ({
      comp_ref, pin_name, net_id: j >= 2 ? 1 : 0, id: i * 4 + j, layers: [0], x_mm: i, y_mm: -j,
    }))),
  };
  const sheet = inspectPinout({ board: { inspect, filename: 'test.dsn' }, revision: 5 });
  assert.deepEqual(sheet.components.map(c => c.ref), ['J2', 'J10']);
  const c = part(sheet, 'J10');
  assert.deepEqual(c.pins.map(p => p.number), ['A1', 'A2', 'A10']);
  assert.equal(c.pins[0].pads.length, 2);
  assert.deepEqual(peers(sheet, '/bus<&>"'), ['J2.A1', 'J10.A1']);
  const text = pinoutCsv(sheet);
  assert.equal(text.trimEnd().split('\r\n').length, 9);
  assert.ok(text.includes(`J10,"'=""A,B""&<tag>",A1,,,"/bus<&>""",Signal,F.Cu,0,-3\r\n`));
  for (const interactive of [false, true]) {
    const svg = pinoutSvg(sheet, c, { interactive });
    assert.ok(svg.includes('&lt;tag&gt;') && !svg.includes('<tag>'));
    assert.match(svg, /\/bus&lt;&amp;&gt;&quot;/);
    assert.equal(svg.includes('tabindex'), interactive);
    if (!interactive) assert.match(svg, /<rect width="100%" height="100%" fill="#ffffff"/);
  }
});

test('Browser and headless inspect_pinout agree and preserve revisions, previews, selections and undo', async () => {
  const tool = 'inspect_pinout';
  assert.ok(READS.has(tool));
  assert.deepEqual(TOOLS.find(t => t.name === tool).input.required, []);
  const session = createHeadlessSession();
  const store = createStore();
  const commands = createCommands({ store, routerClient: { inspect: inspectNative }, board2d: { setData() {} } });
  async function call(name, args = {}, error) {
    const before = name === tool ? structuredClone(store.state) : null;
    const browser = await commands.run(name, args);
    const headless = await session.runTool(name, args);
    if (before) assert.deepEqual(store.state, before);
    assert.equal(browser.ok, !error, browser.error);
    assert.equal(!headless.isError, !error, headless.content[0].text);
    if (error) {
      assert.match(browser.error, error);
      assert.match(headless.content[0].text, error);
    } else if (name === tool) assert.deepEqual(browser.result, JSON.parse(headless.content[0].text));
    return browser.result;
  }
  await call(tool, {}, /Open a schematic/);
  await call('load_project');
  await call(tool, { ref: 'R1' }, /three pins/);
  await call(tool, { download: true }, /download/);
  const j2 = await call(tool, { ref: 'J2' });
  assert.equal(j2.components.length, 1);
  assert.deepEqual(peers(j2, 'SWDIO'), ['J2.2', 'U3.7']);
  await call('compile_to_pcb');
  const current = await call(tool);
  assert.deepEqual(part(current, 'J1').pins[0].pads[0].point_mm, [7.065, -9.55]);
  await call('set_requirement', { key: 'usb_connector', value: 'USB-A' });
  const stale = await call(tool);
  assert.ok(stale.pcb_stale);
  assert.equal(stale.target, 'schematic');
  assert.equal(part(stale, 'J1').pins.length, 4);
  assert.deepEqual(part(stale, 'J1').pins[0].pads, []);
  await call('undo');
  assert.deepEqual(await call(tool), current);
  await call('redo');
  assert.deepEqual(await call(tool), stale);
});
