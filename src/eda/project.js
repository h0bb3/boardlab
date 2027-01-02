// SPDX-License-Identifier: GPL-3.0-only
// BoardLab project model: Requirements (confirmed / assumed / open) -> Block Diagram ->
// Bound LCSC/JLCPCB Parts -> Schematic -> Impact Propagation.
// Pure ES module shared identically by the browser tab and headless MCP server.

import { FOOTPRINTS, SYMBOLS, estimateProjectCost, getFootprint, getPart, getSymbol } from './library.js';
import { runErc } from './erc.js';
import { EDGE_MARGIN_MM, boxesOverlap, keepoutBox, rotatedBounds } from './pcb-compiler.js';

export const REF_RE = /^[A-Za-z][A-Za-z0-9_]{0,15}$/;
const USB_SYMBOL_IDS = new Set(['usb_c_6p', 'usb_a_4p']);

export function cloneProject(proj) {
  return proj ? JSON.parse(JSON.stringify(proj)) : null;
}

// A retained PCB can still be inspected after editing its source schematic.
export function requireCurrentPcb(project) {
  if (project?.stale?.pcb) {
    throw new Error('PCB out of date. Recompile the schematic with compile_to_pcb before routing or generating fabrication files.');
  }
}

const CATALOG_HINT =
  'search_parts with no query lists the whole catalog, which is all that can be placed: give a part by its id, LCSC code or MPN.';
const symbolList = () => Object.values(SYMBOLS).map((d) => `${d.id} (${d.name})`).join(', ');

function fmtUsdDelta(d) {
  return `${d < 0 ? '-' : '+'}$${Math.abs(d).toFixed(2)}`;
}

function nextUnusedRef(symbols, prefix) {
  let n = 1;
  while (symbols.some((s) => s.ref === `${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

/** The outline sizes the compiler and the project file accept, in mm. */
export const BOARD_LIMITS_MM = Object.freeze({ width: [30, 200], height: [18, 150] });

const mm = (v) => Number(Number(v).toFixed(4));

/** The pins of a symbol as an agent wires them: "U1.3" with its name and electrical type. */
export function symbolPins(ref, symbolId) {
  return (getSymbol(symbolId)?.pins || []).map((p) => ({ pin: `${ref}.${p.number}`, name: p.name, type: p.type }));
}

/**
 * Creates an empty project with only a board outline, for a design made from scratch.
 * @param {{ name?: string, width_mm?: number, height_mm?: number }} [opts]
 */
export function createBlankProject({ name, width_mm, height_mm } = {}) {
  const title = String(name ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) || 'Untitled board';
  const size = (v, fallback, [lo, hi], what) => {
    if (v === undefined || v === null) return fallback;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) {
      throw new Error(`${what} must be a number from ${lo} to ${hi} mm.`);
    }
    return mm(v);
  };
  const width = size(width_mm, 50, BOARD_LIMITS_MM.width, 'width_mm');
  const height = size(height_mm, 40, BOARD_LIMITS_MM.height, 'height_mm');
  const project = {
    version: 1,
    meta: {
      id: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'board',
      name: title,
      description: '',
      board_mm: { width, height, layers: 2 },
    },
    requirements: {
      enclosure_size: {
        key: 'enclosure_size',
        label: 'Board outline',
        value: `${width} × ${height} mm · 2-layer FR-4`,
        status: 'confirmed',
        note: '',
      },
    },
    blocks: [],
    schematic: { symbols: [], nets: [], no_connects: [] },
    stale: { erc: false, pcb: true, drc: true, fab: true },
    erc: null,
  };
  project.erc = runErc(project);
  return project;
}

/**
 * Creates a clean starter Zigbee USB Dongle project.
 * @param {{ usbConnector?: 'USB-C' | 'USB-A', injectUartConflict?: boolean }} [opts]
 */
export function createZigbeeProject({ usbConnector = 'USB-C', injectUartConflict = false } = {}) {
  const isUsbA = String(usbConnector).toUpperCase() === 'USB-A';

  const project = {
    version: 1,
    meta: {
      id: 'zigbee-dongle',
      name: 'Zigbee 3.0 USB Dongle',
      description:
        'Compact 2-layer USB-to-Zigbee 3.0 coordinator dongle with CP2102N bridge, 3.3V LDO, status LED, SWD debug header, and PCB-edge antenna copper keepout.',
      board_mm: { width: 52, height: 24, layers: 2 },
    },
    requirements: {
      power_source: {
        key: 'power_source',
        label: 'Power source',
        value: 'USB 5V bus-powered → 3.3V LDO',
        status: 'confirmed',
        note: '5V VBUS regulated to clean 3.3V rail for UART bridge & Zigbee radio.',
      },
      usb_connector: {
        key: 'usb_connector',
        label: 'USB connector',
        value: isUsbA ? 'USB-A' : 'USB-C',
        status: 'confirmed',
        options: ['USB-C', 'USB-A'],
        note: isUsbA
          ? 'Direct USB-A male plug (no CC pull-down resistors needed).'
          : 'USB-C receptacle with dual 5.1 kΩ CC1/CC2 pull-downs for host 5V.',
      },
      radio_protocol: {
        key: 'radio_protocol',
        label: 'Wireless protocol',
        value: 'Zigbee 3.0 (2.4 GHz)',
        status: 'confirmed',
        note: 'Castellated 2.4 GHz module placed at board edge with full copper keepout under PCB antenna.',
      },
      enclosure_size: {
        key: 'enclosure_size',
        label: 'Board outline',
        value: '52 × 24 mm · 2-layer FR-4',
        status: 'assumed',
        note: 'Defaulted to slim USB dongle form factor; confirm if mounting holes or larger shell needed.',
      },
      debug_header: {
        key: 'debug_header',
        label: 'Debug / flash header',
        value: '4-pin 2.54 mm SWD header',
        status: 'assumed',
        note: 'Defaulted to 2.54 mm SWD header for firmware flashing.',
      },
      status_led: {
        key: 'status_led',
        label: 'Status LED',
        value: 'Green 0805 LED + 1 kΩ resistor',
        status: 'assumed',
        note: 'Driven by Zigbee module GPIO pin 6.',
      },
      cert_target: {
        key: 'cert_target',
        label: 'EMC / regulatory target',
        value: '',
        status: 'open',
        note: 'Open question: personal prototype or pre-certified module target for CE/FCC?',
      },
    },
    blocks: [
      {
        id: 'blk_usb',
        name: 'USB Interface',
        role: isUsbA ? 'USB-A 4-pin plug (5V + D+/D-)' : 'USB-C receptacle + 5.1k CC1/CC2',
        x: 4,
        y: 12,
        w: 23,
        h: 13,
        requirements: ['usb_connector', 'power_source'],
        refs: isUsbA ? ['J1'] : ['J1', 'R1', 'R2'],
        links: [
          { to: 'blk_power', label: 'VBUS 5V' },
          { to: 'blk_uart', label: 'USB D+/D-' },
        ],
      },
      {
        id: 'blk_power',
        name: '3.3V LDO Regulator',
        role: '5V → 3.3V (600 mA) + 10 µF bulk caps',
        x: 38,
        y: 3,
        w: 23,
        h: 12,
        requirements: ['power_source'],
        refs: ['U2', 'C1', 'C2'],
        links: [
          { to: 'blk_uart', label: '3V3 rail' },
          { to: 'blk_radio', label: '3V3 rail' },
        ],
      },
      {
        id: 'blk_uart',
        name: 'USB–UART Bridge',
        role: 'CP2102N serial bridge + 100 nF decoupling',
        x: 38,
        y: 21,
        w: 23,
        h: 12,
        requirements: ['usb_connector'],
        refs: ['U1', 'C3'],
        links: [{ to: 'blk_radio', label: 'UART + nRST' }],
      },
      {
        id: 'blk_radio',
        name: 'Zigbee 2.4 GHz Radio',
        role: 'Radio module + antenna keepout + status LED',
        x: 73,
        y: 7,
        w: 24,
        h: 14,
        requirements: ['radio_protocol', 'status_led'],
        refs: ['U3', 'R3', 'D1'],
        links: [{ to: 'blk_debug', label: 'SWD' }],
      },
      {
        id: 'blk_debug',
        name: 'SWD Debug Header',
        role: '4-pin 2.54 mm programming interface',
        x: 73,
        y: 26,
        w: 24,
        h: 10,
        requirements: ['debug_header'],
        refs: ['J2'],
        links: [],
      },
    ],
    schematic: {
      symbols: [
        {
          ref: 'J1',
          symbol_id: isUsbA ? 'usb_a_4p' : 'usb_c_6p',
          part_id: isUsbA ? 'usb_a_4p' : 'usb_c_6p',
          footprint_id: isUsbA ? 'BoardLab:USB_A_Molex_48037-2200_Horizontal' : 'BoardLab:USB_C_Receptacle_HRO_TYPE-C-31-M-12',
          value: isUsbA ? 'USB-A Plug' : 'USB-C 2.0',
          block_id: 'blk_usb',
          role: 'usb_connector',
          x: 4,
          y: 14,
          placement_mm: { x: 4.4, y: 12.0, rot: 0 },
        },
        ...(isUsbA
          ? []
          : [
              {
                ref: 'R1',
                symbol_id: 'resistor',
                part_id: 'res_5k1',
                footprint_id: 'BoardLab:R_0805_2012Metric',
                value: '5.1k',
                block_id: 'blk_usb',
                role: 'usb_cc_pulldown',
                cc_channel: 'CC1',
                x: 20,
                y: 30,
                placement_mm: { x: 13.2, y: 11.0, rot: 0 },
              },
              {
                ref: 'R2',
                symbol_id: 'resistor',
                part_id: 'res_5k1',
                footprint_id: 'BoardLab:R_0805_2012Metric',
                value: '5.1k',
                block_id: 'blk_usb',
                role: 'usb_cc_pulldown',
                cc_channel: 'CC2',
                x: 20,
                y: 36,
                placement_mm: { x: 13.2, y: 14.5, rot: 0 },
              },
            ]),
        {
          ref: 'U2',
          symbol_id: 'ldo_3v3',
          part_id: 'ap2112k_3v3',
          footprint_id: 'BoardLab:SOT-23-5',
          value: 'AP2112K-3.3',
          block_id: 'blk_power',
          x: 37,
          y: 2,
          placement_mm: { x: 18.5, y: 4.5, rot: 0 },
        },
        {
          ref: 'C1',
          symbol_id: 'capacitor',
          part_id: 'cap_10u',
          footprint_id: 'BoardLab:C_0805_2012Metric',
          value: '10uF',
          block_id: 'blk_power',
          x: 18,
          y: 3,
          placement_mm: { x: 13.5, y: 4.5, rot: 0 },
        },
        {
          ref: 'C2',
          symbol_id: 'capacitor',
          part_id: 'cap_10u',
          footprint_id: 'BoardLab:C_0805_2012Metric',
          value: '10uF',
          block_id: 'blk_power',
          x: 59,
          y: 3,
          placement_mm: { x: 23.2, y: 4.5, rot: 0 },
        },
        {
          ref: 'U1',
          symbol_id: 'usb_uart_bridge',
          part_id: 'cp2102n',
          footprint_id: 'BoardLab:QFN-28-1EP_5x5mm_P0.5mm_EP3.35x3.35mm',
          value: 'CP2102N',
          block_id: 'blk_uart',
          x: 36,
          y: 17,
          placement_mm: { x: 20.0, y: 13.0, rot: 0 },
        },
        {
          ref: 'C3',
          symbol_id: 'capacitor',
          part_id: 'cap_100n',
          footprint_id: 'BoardLab:C_0805_2012Metric',
          value: '100nF',
          block_id: 'blk_uart',
          x: 39,
          y: 34,
          placement_mm: { x: 13.2, y: 18.0, rot: 0 },
        },
        {
          ref: 'U3',
          symbol_id: 'zigbee_module',
          part_id: 'zigbee_e18',
          footprint_id: 'BoardLab:E18-MS1-PCB',
          value: 'E18-MS1-PCB',
          block_id: 'blk_radio',
          x: 72,
          y: 14,
          placement_mm: { x: 38.4, y: 12.0, rot: 0 },
        },
        {
          ref: 'R3',
          symbol_id: 'resistor',
          part_id: 'res_1k',
          footprint_id: 'BoardLab:R_0805_2012Metric',
          value: '1k',
          block_id: 'blk_radio',
          x: 99,
          y: 6,
          placement_mm: { x: 29.0, y: 2.0, rot: 0 },
        },
        {
          ref: 'D1',
          symbol_id: 'led',
          part_id: 'led_green',
          footprint_id: 'BoardLab:LED_0805_2012Metric',
          value: 'Green LED',
          block_id: 'blk_radio',
          x: 99,
          y: 14,
          placement_mm: { x: 34.0, y: 2.0, rot: 0 },
        },
        {
          ref: 'J2',
          symbol_id: 'swd_header',
          part_id: 'swd_hdr_4p',
          footprint_id: 'BoardLab:PinHeader_1x04_P2.54mm',
          value: 'SWD 1x4',
          block_id: 'blk_debug',
          x: 99,
          y: 25,
          placement_mm: { x: 18.5, y: 21.3, rot: 0 },
        },
      ],
      nets: [
        {
          name: 'VBUS',
          pins: ['J1.1', 'U2.1', 'U2.3', 'U1.1', 'C1.1'],
        },
        {
          name: 'GND',
          pins: isUsbA
            ? ['J1.4', 'C1.2', 'U2.2', 'C2.2', 'U1.2', 'C3.2', 'U3.2', 'D1.2', 'J2.4']
            : ['J1.2', 'R1.2', 'R2.2', 'C1.2', 'U2.2', 'C2.2', 'U1.2', 'C3.2', 'U3.2', 'D1.2', 'J2.4'],
        },
        {
          name: '3V3',
          pins: ['U2.4', 'C2.1', 'U1.7', 'C3.1', 'U3.1', 'J2.1'],
        },
        {
          name: 'USB_DP',
          pins: ['J1.3', 'U1.3'],
        },
        {
          name: 'USB_DM',
          pins: [isUsbA ? 'J1.2' : 'J1.4', 'U1.4'],
        },
        ...(isUsbA
          ? []
          : [
              { name: 'CC1', pins: ['J1.5', 'R1.1'] },
              { name: 'CC2', pins: ['J1.6', 'R2.1'] },
            ]),
        ...(injectUartConflict
          ? [
              { name: 'UART_TX_BUS', pins: ['U1.5', 'U3.3'] },
              { name: 'UART_RX_BUS', pins: ['U1.6', 'U3.4'] },
            ]
          : [
              { name: 'UART_HOST_TX', pins: ['U1.5', 'U3.4'] },
              { name: 'UART_HOST_RX', pins: ['U3.3', 'U1.6'] },
            ]),
        { name: 'RADIO_nRST', pins: ['U1.8', 'U3.5'] },
        { name: 'LED_DRIVE', pins: ['U3.6', 'R3.1'] },
        { name: 'LED_ANODE', pins: ['R3.2', 'D1.1'] },
        { name: 'SWDIO', pins: ['U3.7', 'J2.2'] },
        { name: 'SWCLK', pins: ['U3.8', 'J2.3'] },
      ],
      no_connects: [],
    },
    stale: {
      erc: false,
      pcb: true,
      drc: true,
      fab: true,
    },
    erc: null,
  };

  project.erc = runErc(project);
  return project;
}

/**
 * Helper: disconnect a pin from all nets before reconnecting or removing.
 */
function removePinFromAllNets(project, pinRef) {
  for (const net of project.schematic.nets) {
    net.pins = net.pins.filter((p) => p !== pinRef);
  }
  project.schematic.nets = project.schematic.nets.filter((n) => n.pins.length > 0);
}

function upsertNet(project, name, pins) {
  const unique = [...new Set(pins)];
  for (const p of unique) {
    removePinFromAllNets(project, p);
  }
  let net = project.schematic.nets.find((n) => n.name === name);
  if (!net) {
    net = { name, pins: [] };
    project.schematic.nets.push(net);
  }
  net.pins = [...new Set([...net.pins, ...unique])];
}

function addPinsToNet(project, name, pins) {
  // Always remove pins from old nets BEFORE looking up/creating target net
  // so empty-net pruning never drops a newly created net!
  const unique = [...new Set(pins)];
  for (const p of unique) {
    removePinFromAllNets(project, p);
  }
  let net = project.schematic.nets.find((n) => n.name === name);
  if (!net) {
    net = { name, pins: [] };
    project.schematic.nets.push(net);
  }
  for (const p of unique) {
    if (!net.pins.includes(p)) net.pins.push(p);
  }
}

/**
 * Finds the primary USB connector symbol (by role or symbol_id).
 */
function findUsbConnectorSymbol(project) {
  return (
    project.schematic.symbols.find((s) => s.role === 'usb_connector') ||
    project.schematic.symbols.find((s) => USB_SYMBOL_IDS.has(s.symbol_id)) ||
    null
  );
}

/**
 * Applies USB-C <-> USB-A swap cleanly across requirements, block diagram, parts, and schematic.
 * Short-circuits when already on the requested connector unless `footprintOverride` is explicitly given.
 * Only adds/removes explicitly tagged `role: 'usb_cc_pulldown'` resistors so user-added resistors are never touched.
 */
function propagateUsbConnectorSwap(project, targetUsb, { footprintOverride = null } = {}) {
  const wantUsbA = /usb-?a/i.test(targetUsb);
  const nextVal = wantUsbA ? 'USB-A' : 'USB-C';
  const targetPart = getPart(wantUsbA ? 'usb_a_4p' : 'usb_c_6p');
  const usbSym = findUsbConnectorSymbol(project);
  const blkUsb = project.blocks.find((b) => b.id === (usbSym?.block_id || 'blk_usb'));

  const addedRefs = [];
  const removedRefs = [];
  const impactedParts = [];

  if (!usbSym) {
    return { nextVal, changed: false, impactedBlocks: [], impactedParts, addedRefs, removedRefs };
  }

  const alreadyTarget = usbSym.symbol_id === targetPart.symbol_id;
  if (alreadyTarget) {
    if (footprintOverride && usbSym.footprint_id !== footprintOverride) {
      usbSym.footprint_id = footprintOverride;
      return {
        nextVal,
        changed: true,
        impactedBlocks: blkUsb ? [blkUsb.id] : [],
        impactedParts: [{ ref: usbSym.ref, from: usbSym.part_id, to: targetPart.id, lcsc: targetPart.lcsc }],
        addedRefs,
        removedRefs,
      };
    }
    return { nextVal, changed: false, impactedBlocks: [], impactedParts, addedRefs, removedRefs };
  }

  const ref = usbSym.ref;
  const prevPartId = usbSym.part_id;
  usbSym.symbol_id = targetPart.symbol_id;
  usbSym.part_id = targetPart.id;
  usbSym.footprint_id = footprintOverride || targetPart.footprint_id;
  usbSym.value = wantUsbA ? 'USB-A Plug' : 'USB-C 2.0';
  impactedParts.push({ ref, from: prevPartId, to: targetPart.id, lcsc: targetPart.lcsc });

  // Clear previous connector pins before remapping to new connector pinout
  for (let i = 1; i <= 6; i++) removePinFromAllNets(project, `${ref}.${i}`);
  project.schematic.no_connects = project.schematic.no_connects.filter((p) => !p.startsWith(`${ref}.`));

  if (wantUsbA) {
    // Remove ONLY tagged USB-C CC pull-down resistors (never user-added custom resistors!)
    const ccSyms = project.schematic.symbols.filter((s) => s.role === 'usb_cc_pulldown');
    for (const cc of ccSyms) {
      const idx = project.schematic.symbols.findIndex((s) => s.ref === cc.ref);
      if (idx >= 0) {
        project.schematic.symbols.splice(idx, 1);
        removedRefs.push(cc.ref);
        removePinFromAllNets(project, `${cc.ref}.1`);
        removePinFromAllNets(project, `${cc.ref}.2`);
        project.schematic.no_connects = project.schematic.no_connects.filter(
          (nc) => !nc.startsWith(`${cc.ref}.`)
        );
      }
    }
    // removePinFromAllNets already pruned empty CC nets. Keep any user wiring.

    // Wire USB-A pinout: 1=VBUS, 2=D-, 3=D+, 4=GND
    addPinsToNet(project, 'VBUS', [`${ref}.1`]);
    addPinsToNet(project, 'USB_DM', [`${ref}.2`]);
    addPinsToNet(project, 'USB_DP', [`${ref}.3`]);
    addPinsToNet(project, 'GND', [`${ref}.4`]);

    if (blkUsb) {
      blkUsb.role = 'USB-A 4-pin plug (5V + D+/D-)';
      const removedSet = new Set(removedRefs);
      blkUsb.refs = blkUsb.refs.filter((r) => !removedSet.has(r));
    }
  } else {
    // Ensure tagged CC1 and CC2 pull-down resistors exist (allocate fresh unused R* ref if R1/R2 occupied!)
    const ccDefs = [
      { preferredRef: 'R1', channel: 'CC1', y: 30, py: 11.0, jPin: `${ref}.5` },
      { preferredRef: 'R2', channel: 'CC2', y: 36, py: 14.5, jPin: `${ref}.6` },
    ];
    for (const cc of ccDefs) {
      let existingCc = project.schematic.symbols.find(
        (s) => s.role === 'usb_cc_pulldown' && s.cc_channel === cc.channel
      );
      if (!existingCc) {
        const chosenRef = project.schematic.symbols.some((s) => s.ref === cc.preferredRef)
          ? nextUnusedRef(project.schematic.symbols, 'R')
          : cc.preferredRef;
        existingCc = {
          ref: chosenRef,
          symbol_id: 'resistor',
          part_id: 'res_5k1',
          footprint_id: 'BoardLab:R_0805_2012Metric',
          value: '5.1k',
          block_id: blkUsb?.id || 'blk_usb',
          role: 'usb_cc_pulldown',
          cc_channel: cc.channel,
          x: 20,
          y: cc.y,
          placement_mm: { x: 13.2, y: cc.py, rot: 0 },
        };
        project.schematic.symbols.push(existingCc);
        addedRefs.push(chosenRef);
      }
      upsertNet(project, cc.channel, [cc.jPin, `${existingCc.ref}.1`]);
      addPinsToNet(project, 'GND', [`${existingCc.ref}.2`]);
      if (blkUsb && !blkUsb.refs.includes(existingCc.ref)) {
        blkUsb.refs.push(existingCc.ref);
      }
    }

    // Wire USB-C pinout: 1=VBUS, 2=GND, 3=D+, 4=D-, 5=CC1, 6=CC2
    addPinsToNet(project, 'VBUS', [`${ref}.1`]);
    addPinsToNet(project, 'GND', [`${ref}.2`]);
    addPinsToNet(project, 'USB_DP', [`${ref}.3`]);
    addPinsToNet(project, 'USB_DM', [`${ref}.4`]);
    if (blkUsb) {
      blkUsb.role = 'USB-C receptacle + 5.1k CC1/CC2';
    }
  }

  return {
    nextVal,
    changed: true,
    impactedBlocks: blkUsb ? [blkUsb.id] : [],
    impactedParts,
    addedRefs,
    removedRefs,
  };
}

/**
 * Sets or updates a requirement and computes full downstream impact (blocks, parts, schematic, PCB, cost).
 */
export function setRequirement(project, { key, label, value, status = 'confirmed', note } = {}) {
  const k = String(key || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_');
  if (!k) throw new Error('Requirement "key" is required.');
  if (!['confirmed', 'assumed', 'open'].includes(status)) {
    throw new Error('Requirement status must be "confirmed", "assumed", or "open".');
  }

  const next = cloneProject(project);
  const costBefore = estimateProjectCost(next, 5);
  const prev = next.requirements[k] || null;
  const valStr = value === undefined ? (prev?.value ?? '') : String(value);

  next.requirements[k] = {
    key: k,
    label: label || prev?.label || k.replaceAll('_', ' '),
    value: valStr,
    status,
    options: prev?.options,
    note: note !== undefined ? String(note) : prev?.note || '',
  };

  let impactedBlocks = next.blocks
    .filter((b) => (b.requirements || []).includes(k))
    .map((b) => b.id);
  let impactedParts = [];
  let addedRefs = [];
  let removedRefs = [];
  let outline = '';

  // A project made from scratch has no such requirement until now, and its connector
  // is wired by hand: a note about it must not rewire the board.
  if (k === 'usb_connector' && prev && /usb-?[ac]/i.test(valStr)) {
    const swap = propagateUsbConnectorSwap(next, valStr);
    next.requirements[k].value = swap.nextVal;
    if (note === undefined && swap.changed) {
      next.requirements[k].note =
        swap.nextVal === 'USB-A'
          ? 'Direct USB-A male plug (CC1/CC2 pull-downs removed).'
          : 'USB-C receptacle with dual 5.1 kΩ CC1/CC2 pull-downs.';
    }
    impactedBlocks = [...new Set([...impactedBlocks, ...swap.impactedBlocks])];
    impactedParts = swap.impactedParts;
    addedRefs = swap.addedRefs;
    removedRefs = swap.removedRefs;
  }

  // Optional board outline update if key === 'enclosure_size' contains "WxH"
  if (k === 'enclosure_size') {
    const m = valStr.match(/(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)/i);
    if (m) {
      const [[wLo, wHi], [hLo, hHi]] = [BOARD_LIMITS_MM.width, BOARD_LIMITS_MM.height];
      const w = Math.max(wLo, Math.min(wHi, Number(m[1])));
      const h = Math.max(hLo, Math.min(hHi, Number(m[2])));
      next.meta.board_mm.width = w;
      next.meta.board_mm.height = h;
      outline = `Board outline is now ${w} × ${h} mm`;
      if (w !== Number(m[1]) || h !== Number(m[2])) {
        outline += ` (${m[1]} × ${m[2]} mm is outside the supported ${wLo}..${wHi} × ${hLo}..${hHi} mm)`;
      }
      outline += '. Parts keep their positions: move them with place_component if they no longer fit. ';
    } else {
      outline = 'The board outline is unchanged: give the value as "W × H mm", e.g. "30 × 40 mm". ';
    }
  }

  next.stale = { erc: false, pcb: true, drc: true, fab: true };
  next.erc = runErc(next);
  const costAfter = estimateProjectCost(next, 5);
  const deltaPerBoard = Number((costAfter.bom_per_board_raw_usd - costBefore.bom_per_board_raw_usd).toFixed(3));
  const deltaPcbBatch = Number((costAfter.pcb_bare_batch_usd - costBefore.pcb_bare_batch_usd).toFixed(2));
  const deltaBatch = Number((costAfter.total_batch_usd - costBefore.total_batch_usd).toFixed(2));

  return {
    project: next,
    impact: {
      requirement: next.requirements[k],
      previous_value: prev?.value ?? null,
      impacted_blocks: impactedBlocks,
      impacted_parts: impactedParts,
      added_refs: addedRefs,
      removed_refs: removedRefs,
      invalidated: ['pcb', 'drc', 'fab'],
      ...(k === 'enclosure_size' ? { board_mm: { ...next.meta.board_mm } } : {}),
      erc_after: {
        passed: next.erc.passed,
        error_count: next.erc.error_count,
        warning_count: next.erc.warning_count,
      },
      cost_before_per_board_usd: costBefore.bom_per_board_usd,
      cost_after_per_board_usd: costAfter.bom_per_board_usd,
      cost_delta_per_board_usd: deltaPerBoard,
      cost_delta_pcb_batch5_usd: deltaPcbBatch,
      cost_delta_batch5_usd: deltaBatch,
      summary:
        `Updated requirement "${k}" (${prev?.value || 'unset'} → ${next.requirements[k].value}, ${status}). ` +
        outline +
        `Impacted blocks: ${impactedBlocks.join(', ') || 'none'}. ` +
        `${impactedParts.length ? `Swapped parts: ${impactedParts.map((p) => `${p.ref}→${p.lcsc}`).join(', ')}. ` : ''}` +
        `${addedRefs.length ? `Added ${addedRefs.join(', ')}. ` : ''}` +
        `${removedRefs.length ? `Removed ${removedRefs.join(', ')}. ` : ''}` +
        `BOM delta: ${fmtUsdDelta(deltaPerBoard)}/board` +
        `${Math.abs(deltaPcbBatch) >= 0.01 ? `, bare PCB (5×): ${fmtUsdDelta(deltaPcbBatch)}` : ''}. PCB/DRC/fab marked stale.`,
    },
  };
}

/**
 * Adds or updates a functional block in the block diagram.
 */
export function addBlock(project, { id, name, role = '', requirements, refs, links, x, y, w, h } = {}) {
  if (!name) throw new Error('Block "name" is required.');
  if (links !== undefined && (!Array.isArray(links) ||
      links.some((link) => typeof link?.to !== 'string' || typeof link.label !== 'string'))) {
    throw new Error('Block links must each have a destination "to" and a "label".');
  }
  const next = cloneProject(project);
  const blockId =
    id ||
    `blk_${String(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '')}`;
  const idx = next.blocks.findIndex((b) => b.id === blockId);
  const existing = idx >= 0 ? next.blocks[idx] : null;
  const col = next.blocks.length % 3;
  const row = Math.floor(next.blocks.length / 3);
  const finiteOr = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const block = {
    id: blockId,
    name: String(name),
    role: String(role || existing?.role || ''),
    x: finiteOr(x, existing?.x ?? 4 + col * 34),
    y: finiteOr(y, existing?.y ?? 40 + row * 15),
    w: Math.max(8, finiteOr(w, existing?.w ?? 23)),
    h: Math.max(6, finiteOr(h, existing?.h ?? 11)),
    requirements: Array.isArray(requirements) ? requirements.map(String) : existing?.requirements || [],
    refs: Array.isArray(refs) ? refs.map(String) : existing?.refs || [],
    links: links?.map(({ to, label }) => ({ to, label })) ?? existing?.links ?? [],
  };
  if (idx >= 0) next.blocks[idx] = block;
  else next.blocks.push(block);
  next.stale = { ...next.stale, pcb: true, drc: true, fab: true };
  return { project: next, block, updated: idx >= 0 };
}

/**
 * Binds an LCSC/JLCPCB catalog part (and optional footprint override) to a schematic component ref.
 * Enforces symbol compatibility (except USB-C <-> USB-A connector swaps, which propagate cleanly)
 * and always returns a consistent bindPart impact payload.
 */
export function bindPart(project, { ref, part, footprint_id = null } = {}) {
  const r = String(ref || '').trim();
  if (!r) throw new Error('Component "ref" (e.g. "J1" or "U3") is required.');
  const next = cloneProject(project);
  const sym = next.schematic.symbols.find((s) => s.ref === r);
  if (!sym) throw new Error(`Component "${r}" not found in schematic.`);

  const costBefore = estimateProjectCost(next, 5);
  let catPart = null;
  if (part) {
    catPart = getPart(part);
    if (!catPart) throw new Error(`Catalog part "${part}" not found. ${CATALOG_HINT}`);
  }
  if (footprint_id && !getFootprint(footprint_id)) {
    throw new Error(
      `Unknown footprint_id "${footprint_id}". Leave footprint_id out to use the part's own footprint. Footprints: ${Object.keys(FOOTPRINTS).join(', ')}.`
    );
  }

  const prevPartId = sym.part_id;
  const prevFp = sym.footprint_id;
  let addedRefs = [];
  let removedRefs = [];
  let impactedBlocks = sym.block_id ? [sym.block_id] : [];

  // Only the project's primary port owns the USB requirement and CC resistors.
  const isUsbConnectorSwap =
    catPart && USB_SYMBOL_IDS.has(catPart.symbol_id) && sym === findUsbConnectorSymbol(next)
    && (Boolean(next.requirements.usb_connector) || sym.role === 'usb_connector');

  if (isUsbConnectorSwap) {
    const targetUsb = catPart.id === 'usb_a_4p' ? 'USB-A' : 'USB-C';
    const swap = propagateUsbConnectorSwap(next, targetUsb, {
      footprintOverride: footprint_id || catPart.footprint_id,
    });
    if (next.requirements.usb_connector) {
      next.requirements.usb_connector.value = swap.nextVal;
      next.requirements.usb_connector.status = 'confirmed';
      next.requirements.usb_connector.note =
        swap.nextVal === 'USB-A'
          ? 'Direct USB-A male plug (CC1/CC2 pull-downs removed).'
          : 'USB-C receptacle with dual 5.1 kΩ CC1/CC2 pull-downs.';
    }
    addedRefs = swap.addedRefs;
    removedRefs = swap.removedRefs;
    impactedBlocks = [...new Set([...impactedBlocks, ...swap.impactedBlocks])];
  } else if (catPart) {
    if (catPart.symbol_id !== sym.symbol_id) {
      throw new Error(
        `Part "${catPart.mpn}" (${catPart.lcsc}) uses symbol "${catPart.symbol_id}", which is incompatible with ${r} ("${sym.symbol_id}"). Add a "${catPart.symbol_id}" symbol with add_symbol instead.`
      );
    }
    sym.part_id = catPart.id;
    sym.footprint_id = footprint_id || catPart.footprint_id;
    sym.value = catPart.mpn;
  } else if (footprint_id) {
    sym.footprint_id = footprint_id;
  } else {
    throw new Error('Provide "part" (catalog id or LCSC code) or "footprint_id".');
  }

  next.stale = { erc: false, pcb: true, drc: true, fab: true };
  next.erc = runErc(next);
  const costAfter = estimateProjectCost(next, 5);
  const deltaPerBoard = Number((costAfter.bom_per_board_raw_usd - costBefore.bom_per_board_raw_usd).toFixed(3));
  const updatedSym = next.schematic.symbols.find((s) => s.ref === r);

  return {
    project: next,
    impact: {
      ref: r,
      previous_part: prevPartId,
      new_part: updatedSym.part_id,
      lcsc: catPart?.lcsc || getPart(updatedSym.part_id)?.lcsc || null,
      previous_footprint: prevFp,
      new_footprint: updatedSym.footprint_id,
      impacted_blocks: impactedBlocks,
      added_refs: addedRefs,
      removed_refs: removedRefs,
      invalidated: ['pcb', 'drc', 'fab'],
      erc_after: {
        passed: next.erc.passed,
        error_count: next.erc.error_count,
        warning_count: next.erc.warning_count,
      },
      cost_before_per_board_usd: costBefore.bom_per_board_usd,
      cost_after_per_board_usd: costAfter.bom_per_board_usd,
      cost_delta_per_board_usd: deltaPerBoard,
      summary:
        `Bound ${r} to ${catPart ? `${catPart.mpn} (${catPart.lcsc})` : updatedSym.footprint_id}. ` +
        `${addedRefs.length ? `Added ${addedRefs.join(', ')}. ` : ''}` +
        `${removedRefs.length ? `Removed ${removedRefs.join(', ')}. ` : ''}` +
        `BOM delta: ${fmtUsdDelta(deltaPerBoard)}/board. ` +
        `ERC: ${next.erc.error_count} error(s), ${next.erc.warning_count} warning(s). PCB marked stale.`,
    },
  };
}

/**
 * Adds a symbol to the schematic (optionally bound to a catalog part and block).
 * Enforces strict reference designator syntax (e.g. R4, U5, J3).
 */
export function addSymbol(project, { ref, symbol_id, part = null, value = '', block_id = null, x, y } = {}) {
  const next = cloneProject(project);
  const catPart = part ? getPart(part) : null;
  if (part && !catPart) throw new Error(`Catalog part "${part}" not found. ${CATALOG_HINT}`);
  const symId = symbol_id || catPart?.symbol_id;
  if (!symId) throw new Error(`Give "part" (a catalog part, which also sets the footprint) or "symbol_id". Symbols: ${symbolList()}.`);
  const def = getSymbol(symId);
  if (!def) {
    throw new Error(
      `Unknown symbol_id "${symId}". Symbols: ${symbolList()}. Nothing else can be placed: tell the user if the design needs a part that is missing.`
    );
  }
  if (catPart && catPart.symbol_id !== def.id) {
    throw new Error(`Catalog part "${catPart.mpn}" (${catPart.lcsc}) does not match symbol "${def.id}".`);
  }

  let chosenRef = String(ref || '').trim();
  if (!chosenRef) {
    chosenRef = nextUnusedRef(next.schematic.symbols, def.prefix);
  } else {
    if (!REF_RE.test(chosenRef)) {
      throw new Error(
        `Invalid component reference "${chosenRef}". Use letters, digits, and underscores starting with a letter (e.g. "R4", "U5").`
      );
    }
    if (next.schematic.symbols.some((s) => s.ref === chosenRef)) {
      throw new Error(`Symbol reference "${chosenRef}" already exists.`);
    }
  }

  const count = next.schematic.symbols.length;
  const finiteOr = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  // The usual slot is a grid of small symbols. When something is already there, as beside a
  // large module, take the first free place below instead of drawing symbols over each other.
  const slot = { x: 10 + (count % 4) * 22, y: 40 + Math.floor(count / 4) * 10 };
  const taken = ({ x: sx, y: sy }) => next.schematic.symbols.some((other) => {
    const box = getSymbol(other.symbol_id);
    return box && sx < other.x + box.width + 10 && other.x < sx + def.width + 10
      && sy < other.y + box.height + 6 && other.y < sy + def.height + 6;
  });
  if (taken(slot)) {
    scan: for (let sy = 40; sy <= 400; sy += 2) {
      for (let sx = 10; sx <= 76; sx += 2) {
        if (taken({ x: sx, y: sy })) continue;
        Object.assign(slot, { x: sx, y: sy });
        break scan;
      }
    }
  }
  const sym = {
    ref: chosenRef,
    symbol_id: def.id,
    part_id: catPart?.id || null,
    footprint_id: catPart?.footprint_id || null,
    value: value || catPart?.mpn || def.name,
    block_id: block_id || null,
    x: finiteOr(x, slot.x),
    y: finiteOr(y, slot.y),
    placement_mm: null,
  };
  next.schematic.symbols.push(sym);
  if (block_id) {
    const blk = next.blocks.find((b) => b.id === block_id);
    if (blk && !blk.refs.includes(chosenRef)) blk.refs.push(chosenRef);
  }
  next.stale = { erc: false, pcb: true, drc: true, fab: true };
  next.erc = runErc(next);
  return { project: next, symbol: sym };
}

/**
 * Connects one or more "REF.PIN" pins to a named net (optionally replacing existing connections on that net).
 */
export function connectPins(project, { net, pins, replace = false } = {}) {
  const netName = String(net || '').trim();
  if (!netName) throw new Error('Net name is required.');
  if (!Array.isArray(pins) || pins.length === 0 || pins.some((pin) => typeof pin !== 'string' || !pin.trim())) {
    throw new Error('Provide at least one pin reference in "pins" (e.g. ["U1.5", "U3.4"]).');
  }
  const next = cloneProject(project);
  const cleanPins = [...new Set(pins.map((p) => p.trim()))];

  if (replace) {
    const existing = next.schematic.nets.find((n) => n.name === netName);
    if (existing) existing.pins = [];
  }
  for (const p of cleanPins) {
    removePinFromAllNets(next, p);
    next.schematic.no_connects = next.schematic.no_connects.filter((nc) => nc !== p);
  }
  let target = next.schematic.nets.find((n) => n.name === netName);
  if (!target) {
    target = { name: netName, pins: [] };
    next.schematic.nets.push(target);
  }
  target.pins = [...new Set([...target.pins, ...cleanPins])];
  next.schematic.nets = next.schematic.nets.filter((n) => n.pins.length > 0);

  next.stale = { erc: false, pcb: true, drc: true, fab: true };
  next.erc = runErc(next);
  return { project: next, net: target };
}

/**
 * Marks or unmarks a pin as intentionally no-connect (clears ERC unconnected_pin warning).
 */
export function setNoConnect(project, { pin, no_connect = true } = {}) {
  const key = typeof pin === 'string' ? pin.trim() : '';
  const dot = key.indexOf('.');
  if (dot < 0) throw new Error('Provide "pin" in REF.PIN format (e.g. "U1.8").');
  // Only validate new markers. Older projects can contain markers for missing pins.
  if (no_connect) {
    const ref = key.slice(0, dot);
    const number = key.slice(dot + 1);
    const sym = project.schematic.symbols.find((s) => s.ref === ref);
    if (!sym) throw new Error(`Symbol "${ref}" not found in schematic.`);
    if (!getSymbol(sym.symbol_id)?.pins.some((p) => String(p.number) === number)) {
      throw new Error(`Pin "${key}" not found on symbol ${ref} (${sym.symbol_id}).`);
    }
  }
  const next = cloneProject(project);
  if (no_connect) {
    removePinFromAllNets(next, key);
    if (!next.schematic.no_connects.includes(key)) next.schematic.no_connects.push(key);
  } else {
    next.schematic.no_connects = next.schematic.no_connects.filter((p) => p !== key);
  }
  next.stale = { erc: false, pcb: true, drc: true, fab: true };
  next.erc = runErc(next);
  return { project: next, pin: key, no_connect: !!no_connect };
}

const PLACE_KEYS = ['ref', 'at', 'rotation_deg', 'auto'];
const GAP = 0.1; // Between courtyards, as the compiler asks of placed parts.
const SLACK = 1e-6;
// A bound to four decimals that lies on the allowed side of the exact one.
const inward = (v, sign) => (sign > 0 ? Math.ceil(v * 1e4 - SLACK) : Math.floor(v * 1e4 + SLACK)) / 1e4;

/** Where each part stands on the PCB: PCB millimetres with Y up, null while the compiler chooses. */
export function placementReport(project) {
  return project.schematic.symbols.map((sym) => {
    const fp = getFootprint(sym.footprint_id);
    const at = sym.placement_mm;
    const rot = at ? Number(at.rot) || 0 : 0;
    const [w, h] = fp ? rotatedBounds(...fp.courtyard_mm, rot) : [null, null];
    return {
      ref: sym.ref,
      at: at ? [mm(at.x), mm(-at.y)] : null,
      rotation_deg: mm(rot),
      size_mm: fp ? [mm(w), mm(h)] : null,
      auto: !at,
      ...(fp?.placement_hint ? { hint: fp.placement_hint } : {}),
    };
  });
}

/**
 * Sets where parts go on the PCB, or hands them back to automatic placement.
 * Positions are PCB millimetres with Y up: the board spans x 0..width and y -height..0.
 */
export function placeComponents(project, args = {}) {
  const many = Array.isArray(args.placements) && args.placements.length > 0;
  if (many) {
    const extra = PLACE_KEYS.filter((key) => args[key] !== undefined);
    if (extra.length) throw new Error(`Give either "placements" or ${extra.join(', ')}, not both.`);
  }
  const items = many ? args.placements : [args];
  const next = cloneProject(project);
  const { width, height } = next.meta.board_mm;
  const symbols = next.schematic.symbols;
  if (!symbols.length) throw new Error('The schematic has no parts yet. Add them with add_symbol first.');
  const span = `The board is ${width} × ${height} mm and spans x 0..${width} and y −${height}..0 (Y up)`;
  const touched = new Set();
  let all = false;

  for (const item of items) {
    const it = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
    if (many) {
      const unknown = Object.keys(it).filter((key) => !PLACE_KEYS.includes(key));
      if (unknown.length) throw new Error(`Unknown key "${unknown[0]}" in placements. Each entry takes ${PLACE_KEYS.join(', ')}.`);
    }
    const ref = typeof it.ref === 'string' ? it.ref.trim() : '';
    if (!ref) {
      if (it.auto !== true) {
        throw new Error('Give "ref" and "at" for a part, or auto: true without ref to let BoardLab arrange every part.');
      }
      for (const sym of symbols) sym.placement_mm = null;
      all = true;
      continue;
    }
    const sym = symbols.find((s) => s.ref === ref);
    if (!sym) throw new Error(`Component "${ref}" not found. The schematic has: ${symbols.map((s) => s.ref).join(', ')}.`);
    touched.add(ref);
    if (it.auto === true) {
      sym.placement_mm = null;
      continue;
    }
    const fp = getFootprint(sym.footprint_id);
    if (!fp) throw new Error(`${ref} has no footprint yet. Bind a catalog part to it with bind_part first.`);
    const xy = it.at;
    if (!Array.isArray(xy) || xy.length !== 2 || !xy.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new Error(`Give "at" for ${ref} as [x, y] in PCB millimetres. ${span}.`);
    }
    const given = it.rotation_deg;
    if (given !== undefined && (typeof given !== 'number' || !Number.isFinite(given))) {
      throw new Error(`rotation_deg for ${ref} must be a number of degrees, counterclockwise seen from the top.`);
    }
    const rot = mm((((given ?? sym.placement_mm?.rot ?? 0) % 360) + 360) % 360);
    const [bw, bh] = rotatedBounds(...fp.courtyard_mm, rot);
    const [x0, x1] = [bw / 2 + EDGE_MARGIN_MM, width - bw / 2 - EDGE_MARGIN_MM];
    const [y0, y1] = [bh / 2 + EDGE_MARGIN_MM, height - bh / 2 - EDGE_MARGIN_MM];
    const what = `${ref} (${mm(bw)} × ${mm(bh)} mm at ${rot}°)`;
    if (x1 < x0 || y1 < y0) {
      throw new Error(`${what} does not fit on the ${width} × ${height} mm board at this angle. Turn it, or set a larger outline with set_requirement({ key: "enclosure_size", value: "W × H mm" }).`);
    }
    const [x, y] = [xy[0], -xy[1]];
    if (x < x0 - SLACK || x > x1 + SLACK || y < y0 - SLACK || y > y1 + SLACK) {
      // Rounded inwards, so that the ends of the range it names are themselves accepted.
      throw new Error(
        `${what} does not fit at [${xy[0]}, ${xy[1]}]: with ${EDGE_MARGIN_MM} mm to the edge its centre must be within x ${inward(x0, 1)}..${inward(x1, -1)} and y ${inward(-y1, 1)}..${inward(-y0, -1)}. ${span}.`
      );
    }
    sym.placement_mm = { x: mm(x), y: mm(y), rot };
  }

  // The compiler refuses courtyards that overlap, so say it here, where it can still be changed.
  const placed = symbols.filter((s) => s.placement_mm && getFootprint(s.footprint_id));
  const boxes = placed.map((s) => {
    const [w, h] = rotatedBounds(...getFootprint(s.footprint_id).courtyard_mm, s.placement_mm.rot);
    return { ref: s.ref, x: s.placement_mm.x, y: s.placement_mm.y, w, h };
  });
  const describe = (b) => `${b.ref} (${mm(b.w)} × ${mm(b.h)} mm at [${mm(b.x)}, ${mm(-b.y)}])`;
  // A distance that is enough also after rounding: just past the limit, in hundredths.
  const clear = (v) => Math.ceil((v + GAP) * 100 - 1e-9 + 1) / 100;
  for (const a of boxes) {
    if (!touched.has(a.ref)) continue;
    const b = boxes.find((other) => other !== a && boxesOverlap(a, other, GAP));
    if (b) {
      throw new Error(
        `${describe(a)} would overlap ${describe(b)}. Move it at least ${clear((a.w + b.w) / 2)} mm away in x or ${clear((a.h + b.h) / 2)} mm in y, or move both in one call with "placements".`
      );
    }
  }
  // The compiler places nothing in an antenna keepout by itself, and the router leaves
  // the nets of a part that stands in one open. Keep placed parts out as well.
  const zones = placed.map((s) => {
    const { x, y, rot } = s.placement_mm;
    return keepoutBox(s.ref, getFootprint(s.footprint_id), x, y, rot, width, height);
  }).filter(Boolean);
  for (const zone of zones) {
    const part = boxes.find((b) => b.ref !== zone.ref && (touched.has(b.ref) || touched.has(zone.ref)) && boxesOverlap(b, zone, GAP));
    if (part) {
      const [left, right] = [mm(zone.x - zone.w / 2), mm(zone.x + zone.w / 2)];
      const [low, high] = [mm(-(zone.y + zone.h / 2)), mm(-(zone.y - zone.h / 2))];
      throw new Error(
        `${describe(part)} would stand in the ${zone.label.toLowerCase()} of ${zone.ref}, which covers x ${left}..${right} and y ${low}..${high}. ` +
        'Nothing can be routed there, so its nets would stay open. Move one of the two, or turn the antenna towards a board edge.'
      );
    }
  }

  next.stale = { erc: false, pcb: true, drc: true, fab: true };
  const placements = placementReport(next);
  return {
    project: next,
    all,
    refs: [...touched],
    placements,
    board: { width_mm: width, height_mm: height, x: [0, width], y: [-height, 0] },
  };
}

/**
 * Summarizes project status: requirement breakdown (confirmed/assumed/open), blocks, parts, ERC, and staleness.
 */
export function summarizeProjectStatus(project) {
  if (!project) {
    return { active: false, message: 'No schematic project is open.' };
  }
  const reqs = Object.values(project.requirements || {});
  const confirmed = reqs.filter((r) => r.status === 'confirmed');
  const assumed = reqs.filter((r) => r.status === 'assumed');
  const open = reqs.filter((r) => r.status === 'open');
  const cost5 = estimateProjectCost(project, 5);
  const erc = project.erc || runErc(project);

  return {
    active: true,
    id: project.meta.id,
    name: project.meta.name,
    description: project.meta.description,
    board_mm: project.meta.board_mm,
    requirements: {
      total: reqs.length,
      confirmed: confirmed.map((r) => ({ key: r.key, label: r.label, value: r.value, note: r.note })),
      assumed: assumed.map((r) => ({ key: r.key, label: r.label, value: r.value, note: r.note })),
      open: open.map((r) => ({ key: r.key, label: r.label, value: r.value, note: r.note })),
    },
    blocks: (project.blocks || []).map((b) => ({
      id: b.id,
      name: b.name,
      role: b.role,
      requirements: b.requirements,
      refs: b.refs,
      links: b.links,
    })),
    schematic: {
      symbol_count: project.schematic.symbols.length,
      net_count: project.schematic.nets.length,
      no_connect_count: project.schematic.no_connects.length,
      symbols: project.schematic.symbols.map((s) => {
        const part = getPart(s.part_id);
        return {
          ref: s.ref,
          value: s.value,
          symbol_id: s.symbol_id,
          part_id: s.part_id,
          lcsc: part?.lcsc || null,
          jlc_type: part?.jlc_type || null,
          footprint_id: s.footprint_id,
          block_id: s.block_id,
          // PCB millimetres with Y up. null: BoardLab places it at compile_to_pcb.
          at: s.placement_mm ? [mm(s.placement_mm.x), mm(-s.placement_mm.y)] : null,
          rotation_deg: s.placement_mm ? mm(Number(s.placement_mm.rot) || 0) : 0,
        };
      }),
    },
    erc: {
      passed: erc.passed,
      error_count: erc.error_count,
      warning_count: erc.warning_count,
    },
    stale: project.stale,
    cost_5x_usd: {
      bom_per_board_usd: cost5.bom_per_board_usd,
      pcb_bare_batch_usd: cost5.pcb_bare_batch_usd,
      total_batch_usd: cost5.total_batch_usd,
      total_per_board_usd: cost5.total_per_board_usd,
    },
  };
}
