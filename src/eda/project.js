// SPDX-License-Identifier: GPL-3.0-only
// BoardLab project model: Requirements (confirmed / assumed / open) -> Block Diagram ->
// Bound LCSC/JLCPCB Parts -> Schematic -> Impact Propagation.
// Pure ES module shared identically by the browser tab and headless MCP server.

import { estimateProjectCost, getPart, getSymbol } from './library.js';
import { runErc } from './erc.js';

export function cloneProject(proj) {
  return proj ? JSON.parse(JSON.stringify(proj)) : null;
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
          footprint_id: isUsbA ? 'BoardLab:USB_A_Plug_4P_TH' : 'BoardLab:USB_C_Receptacle_6P_SMD',
          value: isUsbA ? 'USB-A Plug' : 'USB-C 2.0',
          block_id: 'blk_usb',
          x: 4,
          y: 13,
          placement_mm: { x: 4.8, y: 12.0, rot: 0 },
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
                x: 20,
                y: 29,
                placement_mm: { x: 11.6, y: 16.0, rot: 0 },
              },
              {
                ref: 'R2',
                symbol_id: 'resistor',
                part_id: 'res_5k1',
                footprint_id: 'BoardLab:R_0805_2012Metric',
                value: '5.1k',
                block_id: 'blk_usb',
                x: 20,
                y: 35,
                placement_mm: { x: 11.6, y: 20.0, rot: 0 },
              },
            ]),
        {
          ref: 'U2',
          symbol_id: 'ldo_3v3',
          part_id: 'ap2112k_3v3',
          footprint_id: 'BoardLab:SOT-23-5_LDO_4P',
          value: 'AP2112K-3.3',
          block_id: 'blk_power',
          x: 37,
          y: 2,
          placement_mm: { x: 18.0, y: 6.2, rot: 0 },
        },
        {
          ref: 'C1',
          symbol_id: 'capacitor',
          part_id: 'cap_10u',
          footprint_id: 'BoardLab:C_0805_2012Metric',
          value: '10uF',
          block_id: 'blk_power',
          x: 19,
          y: 3,
          placement_mm: { x: 11.6, y: 5.2, rot: 0 },
        },
        {
          ref: 'C2',
          symbol_id: 'capacitor',
          part_id: 'cap_10u',
          footprint_id: 'BoardLab:C_0805_2012Metric',
          value: '10uF',
          block_id: 'blk_power',
          x: 56,
          y: 3,
          placement_mm: { x: 24.8, y: 5.2, rot: 0 },
        },
        {
          ref: 'U1',
          symbol_id: 'usb_uart_bridge',
          part_id: 'cp2102n',
          footprint_id: 'BoardLab:SOIC-8_Bridge_P1.5mm',
          value: 'CP2102N',
          block_id: 'blk_uart',
          x: 36,
          y: 16,
          placement_mm: { x: 20.8, y: 15.0, rot: 0 },
        },
        {
          ref: 'C3',
          symbol_id: 'capacitor',
          part_id: 'cap_100n',
          footprint_id: 'BoardLab:C_0805_2012Metric',
          value: '100nF',
          block_id: 'blk_uart',
          x: 39,
          y: 33,
          placement_mm: { x: 28.4, y: 11.2, rot: 0 },
        },
        {
          ref: 'U3',
          symbol_id: 'zigbee_module',
          part_id: 'zigbee_e18',
          footprint_id: 'BoardLab:Zigbee_Module_8P_AntennaKeepout',
          value: 'E18-MS1-PCB',
          block_id: 'blk_radio',
          x: 66,
          y: 13,
          placement_mm: { x: 39.2, y: 12.0, rot: 0 },
        },
        {
          ref: 'R3',
          symbol_id: 'resistor',
          part_id: 'res_1k',
          footprint_id: 'BoardLab:R_0805_2012Metric',
          value: '1k',
          block_id: 'blk_radio',
          x: 90,
          y: 8,
          placement_mm: { x: 32.0, y: 4.5, rot: 0 },
        },
        {
          ref: 'D1',
          symbol_id: 'led',
          part_id: 'led_green',
          footprint_id: 'BoardLab:LED_0805_2012Metric',
          value: 'Green LED',
          block_id: 'blk_radio',
          x: 90,
          y: 14,
          placement_mm: { x: 37.8, y: 4.5, rot: 0 },
        },
        {
          ref: 'J2',
          symbol_id: 'swd_header',
          part_id: 'swd_hdr_4p',
          footprint_id: 'BoardLab:PinHeader_1x04_P2.54mm',
          value: 'SWD 1x4',
          block_id: 'blk_debug',
          x: 90,
          y: 23,
          placement_mm: { x: 29.8, y: 20.6, rot: 0 },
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
          pins: [isUsbA ? 'J1.3' : 'J1.3', 'U1.3'],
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
  let net = project.schematic.nets.find((n) => n.name === name);
  if (!net) {
    net = { name, pins: [] };
    project.schematic.nets.push(net);
  }
  for (const p of pins) {
    removePinFromAllNets(project, p);
    if (!net.pins.includes(p)) net.pins.push(p);
  }
}

/**
 * Applies USB-C <-> USB-A swap cleanly across requirements, block diagram, parts, and schematic.
 */
function propagateUsbConnectorSwap(project, targetUsb) {
  const wantUsbA = String(targetUsb).toUpperCase().includes('USB-A');
  const nextVal = wantUsbA ? 'USB-A' : 'USB-C';
  const j1 = project.schematic.symbols.find((s) => s.ref === 'J1');
  const blkUsb = project.blocks.find((b) => b.id === 'blk_usb');

  const addedRefs = [];
  const removedRefs = [];
  const impactedParts = [];

  if (j1) {
    const newPart = getPart(wantUsbA ? 'usb_a_4p' : 'usb_c_6p');
    const prevPartId = j1.part_id;
    j1.symbol_id = newPart.symbol_id;
    j1.part_id = newPart.id;
    j1.footprint_id = newPart.footprint_id;
    j1.value = wantUsbA ? 'USB-A Plug' : 'USB-C 2.0';
    if (prevPartId !== newPart.id) {
      impactedParts.push({ ref: 'J1', from: prevPartId, to: newPart.id, lcsc: newPart.lcsc });
    }
    // Clear previous J1 net pins before remapping to new connector pinout
    for (let i = 1; i <= 6; i++) removePinFromAllNets(project, `J1.${i}`);
    project.schematic.no_connects = project.schematic.no_connects.filter((p) => !p.startsWith('J1.'));

    if (wantUsbA) {
      // Remove R1/R2 CC pull-down resistors and CC1/CC2 nets
      for (const ref of ['R1', 'R2']) {
        const idx = project.schematic.symbols.findIndex((s) => s.ref === ref);
        if (idx >= 0) {
          project.schematic.symbols.splice(idx, 1);
          removedRefs.push(ref);
          removePinFromAllNets(project, `${ref}.1`);
          removePinFromAllNets(project, `${ref}.2`);
        }
      }
      project.schematic.nets = project.schematic.nets.filter((n) => n.name !== 'CC1' && n.name !== 'CC2');
      // Wire USB-A pinout: 1=VBUS, 2=D-, 3=D+, 4=GND
      addPinsToNet(project, 'VBUS', ['J1.1']);
      addPinsToNet(project, 'USB_DM', ['J1.2']);
      addPinsToNet(project, 'USB_DP', ['J1.3']);
      addPinsToNet(project, 'GND', ['J1.4']);
      if (blkUsb) {
        blkUsb.role = 'USB-A 4-pin plug (5V + D+/D-)';
        blkUsb.refs = blkUsb.refs.filter((r) => r !== 'R1' && r !== 'R2');
      }
    } else {
      // Ensure R1 & R2 (5.1k CC pull-downs) exist
      const ccDefs = [
        { ref: 'R1', y: 29, py: 16.0, net: 'CC1', jPin: 'J1.5' },
        { ref: 'R2', y: 35, py: 20.0, net: 'CC2', jPin: 'J1.6' },
      ];
      for (const cc of ccDefs) {
        if (!project.schematic.symbols.some((s) => s.ref === cc.ref)) {
          project.schematic.symbols.push({
            ref: cc.ref,
            symbol_id: 'resistor',
            part_id: 'res_5k1',
            footprint_id: 'BoardLab:R_0805_2012Metric',
            value: '5.1k',
            block_id: 'blk_usb',
            x: 20,
            y: cc.y,
            placement_mm: { x: 11.6, y: cc.py, rot: 0 },
          });
          addedRefs.push(cc.ref);
        }
        upsertNet(project, cc.net, [cc.jPin, `${cc.ref}.1`]);
        addPinsToNet(project, 'GND', [`${cc.ref}.2`]);
      }
      // Wire USB-C pinout: 1=VBUS, 2=GND, 3=D+, 4=D-, 5=CC1, 6=CC2
      addPinsToNet(project, 'VBUS', ['J1.1']);
      addPinsToNet(project, 'GND', ['J1.2']);
      addPinsToNet(project, 'USB_DP', ['J1.3']);
      addPinsToNet(project, 'USB_DM', ['J1.4']);
      if (blkUsb) {
        blkUsb.role = 'USB-C receptacle + 5.1k CC1/CC2';
        for (const r of ['R1', 'R2']) {
          if (!blkUsb.refs.includes(r)) blkUsb.refs.push(r);
        }
      }
    }
  }

  return {
    nextVal,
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

  if (k === 'usb_connector' && /usb-?[ac]/i.test(valStr)) {
    const swap = propagateUsbConnectorSwap(next, valStr);
    next.requirements[k].value = swap.nextVal;
    next.requirements[k].note =
      swap.nextVal === 'USB-A'
        ? 'Direct USB-A male plug (CC1/CC2 pull-downs removed).'
        : 'USB-C receptacle with dual 5.1 kΩ CC1/CC2 pull-downs.';
    impactedBlocks = [...new Set([...impactedBlocks, ...swap.impactedBlocks])];
    impactedParts = swap.impactedParts;
    addedRefs = swap.addedRefs;
    removedRefs = swap.removedRefs;
  }

  // Optional board outline update if key === 'enclosure_size' contains "WxH"
  if (k === 'enclosure_size') {
    const m = valStr.match(/(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)/i);
    if (m) {
      const w = Math.max(30, Math.min(200, Number(m[1])));
      const h = Math.max(18, Math.min(150, Number(m[2])));
      next.meta.board_mm.width = w;
      next.meta.board_mm.height = h;
    }
  }

  next.stale = { erc: false, pcb: true, drc: true, fab: true };
  next.erc = runErc(next);
  const costAfter = estimateProjectCost(next, 5);
  const deltaPerBoard = Number((costAfter.bom_per_board_usd - costBefore.bom_per_board_usd).toFixed(3));
  const deltaBatch = Number((costAfter.total_batch_usd - costBefore.total_batch_usd).toFixed(2));

  const fmtDelta = (d) => `${d < 0 ? '-' : '+'}$${Math.abs(d).toFixed(2)}`;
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
      erc_after: {
        passed: next.erc.passed,
        error_count: next.erc.error_count,
        warning_count: next.erc.warning_count,
      },
      cost_before_per_board_usd: costBefore.bom_per_board_usd,
      cost_after_per_board_usd: costAfter.bom_per_board_usd,
      cost_delta_per_board_usd: deltaPerBoard,
      cost_delta_batch5_usd: deltaBatch,
      summary:
        `Updated requirement "${k}" (${prev?.value || 'unset'} → ${next.requirements[k].value}, ${status}). ` +
        `Impacted blocks: ${impactedBlocks.join(', ') || 'none'}. ` +
        `${impactedParts.length ? `Swapped parts: ${impactedParts.map((p) => `${p.ref}→${p.lcsc}`).join(', ')}. ` : ''}` +
        `${addedRefs.length ? `Added ${addedRefs.join(', ')}. ` : ''}` +
        `${removedRefs.length ? `Removed ${removedRefs.join(', ')}. ` : ''}` +
        `BOM delta: ${fmtDelta(deltaPerBoard)}/board. PCB/DRC/fab marked stale.`,
    },
  };
}

/**
 * Adds or updates a functional block in the block diagram.
 */
export function addBlock(project, { id, name, role = '', requirements = [], refs = [], links = [], x, y, w, h } = {}) {
  if (!name) throw new Error('Block "name" is required.');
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
  const block = {
    id: blockId,
    name: String(name),
    role: String(role || existing?.role || ''),
    x: typeof x === 'number' ? x : existing?.x ?? 6 + col * 29,
    y: typeof y === 'number' ? y : existing?.y ?? 38 + row * 15,
    w: typeof w === 'number' ? w : existing?.w ?? 23,
    h: typeof h === 'number' ? h : existing?.h ?? 11,
    requirements: Array.isArray(requirements) ? requirements.map(String) : existing?.requirements || [],
    refs: Array.isArray(refs) ? refs.map(String) : existing?.refs || [],
    links: Array.isArray(links) ? links : existing?.links || [],
  };
  if (idx >= 0) next.blocks[idx] = block;
  else next.blocks.push(block);
  next.stale.pcb = true;
  return { project: next, block, updated: idx >= 0 };
}

/**
 * Binds an LCSC/JLCPCB catalog part (and optional footprint override) to a schematic component ref.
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
    if (!catPart) throw new Error(`Catalog part "${part}" not found. Call search_parts first.`);
  }

  // If swapping J1 between USB-C and USB-A, propagate the connector requirement automatically!
  if (r === 'J1' && catPart && (catPart.id === 'usb_a_4p' || catPart.id === 'usb_c_6p')) {
    return setRequirement(project, {
      key: 'usb_connector',
      value: catPart.id === 'usb_a_4p' ? 'USB-A' : 'USB-C',
      status: 'confirmed',
    });
  }

  const prevPartId = sym.part_id;
  const prevFp = sym.footprint_id;

  if (catPart) {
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
  const deltaPerBoard = Number((costAfter.bom_per_board_usd - costBefore.bom_per_board_usd).toFixed(3));

  return {
    project: next,
    impact: {
      ref: r,
      previous_part: prevPartId,
      new_part: sym.part_id,
      lcsc: catPart?.lcsc || null,
      previous_footprint: prevFp,
      new_footprint: sym.footprint_id,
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
        `Bound ${r} to ${catPart ? `${catPart.mpn} (${catPart.lcsc})` : sym.footprint_id}. ` +
        `BOM delta: ${deltaPerBoard < 0 ? '-' : '+'}$${Math.abs(deltaPerBoard).toFixed(2)}/board. ` +
        `ERC: ${next.erc.error_count} error(s), ${next.erc.warning_count} warning(s). PCB marked stale.`,
    },
  };
}

/**
 * Adds a symbol to the schematic (optionally bound to a catalog part and block).
 */
export function addSymbol(project, { ref, symbol_id, part = null, value = '', block_id = null, x, y } = {}) {
  const next = cloneProject(project);
  const catPart = part ? getPart(part) : null;
  if (part && !catPart) throw new Error(`Catalog part "${part}" not found.`);
  const symId = symbol_id || catPart?.symbol_id;
  const def = getSymbol(symId);
  if (!def) throw new Error(`Unknown symbol_id "${symId}".`);

  let chosenRef = String(ref || '').trim();
  if (!chosenRef) {
    let n = 1;
    while (next.schematic.symbols.some((s) => s.ref === `${def.prefix}${n}`)) n += 1;
    chosenRef = `${def.prefix}${n}`;
  } else if (next.schematic.symbols.some((s) => s.ref === chosenRef)) {
    throw new Error(`Symbol reference "${chosenRef}" already exists.`);
  }

  const count = next.schematic.symbols.length;
  const sym = {
    ref: chosenRef,
    symbol_id: def.id,
    part_id: catPart?.id || null,
    footprint_id: catPart?.footprint_id || null,
    value: value || catPart?.mpn || def.name,
    block_id: block_id || null,
    x: typeof x === 'number' ? x : 10 + (count % 4) * 20,
    y: typeof y === 'number' ? y : 36 + Math.floor(count / 4) * 10,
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
  if (!Array.isArray(pins) || pins.length === 0) {
    throw new Error('Provide at least one pin reference in "pins" (e.g. ["U1.5", "U3.4"]).');
  }
  const next = cloneProject(project);
  const cleanPins = [...new Set(pins.map((p) => String(p).trim()).filter(Boolean))];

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
  const key = String(pin || '').trim();
  if (!key || !key.includes('.')) throw new Error('Provide "pin" in REF.PIN format (e.g. "U1.8").');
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

/**
 * Convenience single-step fix for the Zigbee demo UART TX<->TX / RX<->RX swap conflict.
 * Rewires both nets atomically so Undo reverses the entire fix in one step!
 */
export function fixUartCrossover(project) {
  const next = cloneProject(project);
  // Remove old UART pins from any existing nets
  for (const p of ['U1.5', 'U1.6', 'U3.3', 'U3.4']) {
    removePinFromAllNets(next, p);
  }
  next.schematic.nets = next.schematic.nets.filter(
    (n) => !['UART_TX_BUS', 'UART_RX_BUS', 'UART_HOST_TX', 'UART_HOST_RX'].includes(n.name)
  );
  next.schematic.nets.push(
    { name: 'UART_HOST_TX', pins: ['U1.5', 'U3.4'] },
    { name: 'UART_HOST_RX', pins: ['U3.3', 'U1.6'] }
  );
  next.stale = { erc: false, pcb: true, drc: true, fab: true };
  next.erc = runErc(next);
  return { project: next };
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
