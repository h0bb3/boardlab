// SPDX-License-Identifier: GPL-3.0-only
// Open electronic symbols, KiCad-compatible footprints, and a curated read-only
// LCSC/JLCPCB component catalog for BoardLab.
// Read-only policy: BoardLab never places component or PCB orders.

export const CATALOG_META = Object.freeze({
  provider: 'LCSC / JLCPCB (curated read-only snapshot)',
  snapshot_date: '2026-12-21',
  currency: 'USD',
  read_only: true,
  stock_disclaimer:
    'Distributor stock and unit prices are read-only reference snapshots. Confirm JLCPCB SMT assembly feeder stock separately before fabrication; BoardLab never places orders.',
  cost_disclaimer:
    'Estimate covers component BOM unit prices (at quantity price breaks) and bare 2-layer FR-4 PCB area baseline only. Shipping, taxes, tariffs, stencils, and SMT assembly labor/extended-reel fees are excluded.',
});

/**
 * Open schematic symbols with explicit electrical pin types and voltage ratings for ERC.
 * Pin offsets are in schematic grid units (1 unit = 10 px at 1x zoom).
 */
export const SYMBOLS = Object.freeze({
  usb_c_6p: {
    id: 'usb_c_6p',
    name: 'USB-C 2.0 Receptacle',
    category: 'usb_connector',
    prefix: 'J',
    width: 11,
    height: 14,
    pins: [
      { number: '1', name: 'VBUS', type: 'power_out', side: 'right', offset: 2, voltage_v: 5.0 },
      { number: '2', name: 'GND', type: 'power_out', side: 'right', offset: 4, voltage_v: 0.0 },
      { number: '3', name: 'D+', type: 'bidirectional', side: 'right', offset: 6, voltage_v: 3.3, max_voltage_v: 5.25 },
      { number: '4', name: 'D-', type: 'bidirectional', side: 'right', offset: 8, voltage_v: 3.3, max_voltage_v: 5.25 },
      { number: '5', name: 'CC1', type: 'passive', side: 'right', offset: 10 },
      { number: '6', name: 'CC2', type: 'passive', side: 'right', offset: 12 },
    ],
  },
  usb_a_4p: {
    id: 'usb_a_4p',
    name: 'USB-A Male Plug',
    category: 'usb_connector',
    prefix: 'J',
    width: 11,
    height: 10,
    pins: [
      { number: '1', name: 'VBUS', type: 'power_out', side: 'right', offset: 2, voltage_v: 5.0 },
      { number: '2', name: 'D-', type: 'bidirectional', side: 'right', offset: 4, voltage_v: 3.3, max_voltage_v: 5.25 },
      { number: '3', name: 'D+', type: 'bidirectional', side: 'right', offset: 6, voltage_v: 3.3, max_voltage_v: 5.25 },
      { number: '4', name: 'GND', type: 'power_out', side: 'right', offset: 8, voltage_v: 0.0 },
    ],
  },
  ldo_3v3: {
    id: 'ldo_3v3',
    name: '3.3V LDO Regulator',
    category: 'regulator',
    prefix: 'U',
    width: 12,
    height: 10,
    pins: [
      { number: '1', name: 'VIN', type: 'power_in', side: 'left', offset: 3, voltage_v: 5.0, max_voltage_v: 6.0 },
      { number: '3', name: 'EN', type: 'input', side: 'left', offset: 7, max_voltage_v: 6.0 },
      { number: '4', name: 'VOUT', type: 'power_out', side: 'right', offset: 3, voltage_v: 3.3 },
      { number: '2', name: 'GND', type: 'power_in', side: 'right', offset: 7, voltage_v: 0.0 },
    ],
  },
  usb_uart_bridge: {
    id: 'usb_uart_bridge',
    name: 'USB-to-UART Bridge',
    category: 'usb_uart',
    prefix: 'U',
    width: 14,
    height: 12,
    pins: [
      { number: '1', name: 'VBUS', type: 'power_in', side: 'left', offset: 2, voltage_v: 5.0, max_voltage_v: 5.5 },
      { number: '3', name: 'D+', type: 'bidirectional', side: 'left', offset: 4, voltage_v: 3.3, max_voltage_v: 5.25 },
      { number: '4', name: 'D-', type: 'bidirectional', side: 'left', offset: 6, voltage_v: 3.3, max_voltage_v: 5.25 },
      { number: '2', name: 'GND', type: 'power_in', side: 'left', offset: 10, voltage_v: 0.0 },
      { number: '7', name: 'VDD', type: 'power_in', side: 'right', offset: 2, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '5', name: 'TXD', type: 'output', side: 'right', offset: 5, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '6', name: 'RXD', type: 'input', side: 'right', offset: 7, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '8', name: 'nRST', type: 'bidirectional', side: 'right', offset: 10, voltage_v: 3.3, max_voltage_v: 3.6 },
    ],
  },
  zigbee_module: {
    id: 'zigbee_module',
    name: 'Zigbee 2.4 GHz Radio Module',
    category: 'zigbee_radio',
    prefix: 'U',
    width: 16,
    height: 14,
    pins: [
      { number: '1', name: 'VDD', type: 'power_in', side: 'left', offset: 2, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '3', name: 'TXD', type: 'output', side: 'left', offset: 5, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '4', name: 'RXD', type: 'input', side: 'left', offset: 7, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '5', name: 'nRST', type: 'input', side: 'left', offset: 9, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '2', name: 'GND', type: 'power_in', side: 'left', offset: 12, voltage_v: 0.0 },
      { number: '6', name: 'LED', type: 'output', side: 'right', offset: 3, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '7', name: 'SWDIO', type: 'bidirectional', side: 'right', offset: 7, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '8', name: 'SWCLK', type: 'input', side: 'right', offset: 10, voltage_v: 3.3, max_voltage_v: 3.6 },
    ],
  },
  resistor: {
    id: 'resistor',
    name: 'Resistor',
    category: 'resistor',
    prefix: 'R',
    width: 8,
    height: 4,
    pins: [
      { number: '1', name: '1', type: 'passive', side: 'left', offset: 2 },
      { number: '2', name: '2', type: 'passive', side: 'right', offset: 2 },
    ],
  },
  capacitor: {
    id: 'capacitor',
    name: 'Capacitor',
    category: 'capacitor',
    prefix: 'C',
    width: 8,
    height: 4,
    pins: [
      { number: '1', name: '1', type: 'passive', side: 'left', offset: 2 },
      { number: '2', name: '2', type: 'passive', side: 'right', offset: 2 },
    ],
  },
  led: {
    id: 'led',
    name: 'Status LED',
    category: 'led',
    prefix: 'D',
    width: 8,
    height: 4,
    pins: [
      { number: '1', name: 'A', type: 'passive', side: 'left', offset: 2 },
      { number: '2', name: 'K', type: 'passive', side: 'right', offset: 2 },
    ],
  },
  swd_header: {
    id: 'swd_header',
    name: '4-Pin SWD Header',
    category: 'header',
    prefix: 'J',
    width: 10,
    height: 10,
    pins: [
      { number: '1', name: 'VDD', type: 'power_in', side: 'left', offset: 2, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '2', name: 'SWDIO', type: 'bidirectional', side: 'left', offset: 4, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '3', name: 'SWCLK', type: 'bidirectional', side: 'left', offset: 6, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '4', name: 'GND', type: 'power_in', side: 'left', offset: 8, voltage_v: 0.0 },
    ],
  },
  // ESP32-C3-WROOM-02: pin numbers and names follow the module datasheet.
  esp32_c3_module: {
    id: 'esp32_c3_module',
    name: 'ESP32-C3 Wi-Fi / BLE Module',
    category: 'mcu_module',
    prefix: 'U',
    width: 18,
    height: 22,
    pins: [
      { number: '1', name: '3V3', type: 'power_in', side: 'left', offset: 2, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '2', name: 'EN', type: 'input', side: 'left', offset: 4, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '3', name: 'IO4', type: 'bidirectional', side: 'left', offset: 6, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '4', name: 'IO5', type: 'bidirectional', side: 'left', offset: 8, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '5', name: 'IO6', type: 'bidirectional', side: 'left', offset: 10, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '6', name: 'IO7', type: 'bidirectional', side: 'left', offset: 12, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '7', name: 'IO8', type: 'bidirectional', side: 'left', offset: 14, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '8', name: 'IO9', type: 'bidirectional', side: 'left', offset: 16, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '9', name: 'GND', type: 'power_in', side: 'left', offset: 20, voltage_v: 0.0 },
      { number: '10', name: 'IO10', type: 'bidirectional', side: 'right', offset: 18, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '11', name: 'RXD0', type: 'bidirectional', side: 'right', offset: 16, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '12', name: 'TXD0', type: 'bidirectional', side: 'right', offset: 14, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '13', name: 'IO18', type: 'bidirectional', side: 'right', offset: 12, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '14', name: 'IO19', type: 'bidirectional', side: 'right', offset: 10, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '15', name: 'IO3', type: 'bidirectional', side: 'right', offset: 8, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '16', name: 'IO2', type: 'bidirectional', side: 'right', offset: 6, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '17', name: 'IO1', type: 'bidirectional', side: 'right', offset: 4, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '18', name: 'IO0', type: 'bidirectional', side: 'right', offset: 2, voltage_v: 3.3, max_voltage_v: 3.6 },
      { number: '19', name: 'GND', type: 'power_in', side: 'right', offset: 20, voltage_v: 0.0 },
    ],
  },
  push_button: {
    id: 'push_button',
    name: 'Push Button (normally open)',
    category: 'switch',
    prefix: 'SW',
    width: 8,
    height: 4,
    pins: [
      { number: '1', name: 'A', type: 'passive', side: 'left', offset: 2 },
      { number: '2', name: 'B', type: 'passive', side: 'right', offset: 2 },
    ],
  },
  pin_header_1x06: {
    id: 'pin_header_1x06',
    name: '6-Pin Header (1 × 6)',
    category: 'header',
    prefix: 'J',
    width: 8,
    height: 14,
    pins: [
      { number: '1', name: '1', type: 'passive', side: 'left', offset: 2 },
      { number: '2', name: '2', type: 'passive', side: 'left', offset: 4 },
      { number: '3', name: '3', type: 'passive', side: 'left', offset: 6 },
      { number: '4', name: '4', type: 'passive', side: 'left', offset: 8 },
      { number: '5', name: '5', type: 'passive', side: 'left', offset: 10 },
      { number: '6', name: '6', type: 'passive', side: 'left', offset: 12 },
    ],
  },
});

const mm = (v) => Number(v.toFixed(3));

/**
 * Open KiCad-compatible footprints with realistic 2-layer pad spacing and optional RF antenna keepouts.
 */
export const FOOTPRINTS = Object.freeze({
  'BoardLab:USB_C_Receptacle_6P_SMD': {
    id: 'BoardLab:USB_C_Receptacle_6P_SMD',
    description: '6-pin USB-C 2.0 edge-mount receptacle (1.5 mm pad pitch)',
    simplified: 'Six lands at 1.5 mm pitch stand in for the receptacle. The real 16-contact part has finer pitch and shell tabs in holes.',
    courtyard_mm: [7.6, 9.6],
    placement_hint: 'At 0° the opening faces left (-X). Put it on a board edge with the opening pointing out.',
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: 1.8, y: -3.75, w: 1.6, h: 0.85 },
      { number: '2', type: 'smd', shape: 'rect', x: 1.8, y: -2.25, w: 1.6, h: 0.85 },
      { number: '3', type: 'smd', shape: 'rect', x: 1.8, y: -0.75, w: 1.6, h: 0.85 },
      { number: '4', type: 'smd', shape: 'rect', x: 1.8, y: 0.75, w: 1.6, h: 0.85 },
      { number: '5', type: 'smd', shape: 'rect', x: 1.8, y: 2.25, w: 1.6, h: 0.85 },
      { number: '6', type: 'smd', shape: 'rect', x: 1.8, y: 3.75, w: 1.6, h: 0.85 },
    ],
  },
  'BoardLab:USB_A_Plug_4P_TH': {
    id: 'BoardLab:USB_A_Plug_4P_TH',
    description: '4-pin USB-A edge-mount male plug (2.5 mm pad pitch)',
    simplified: 'The four signal pins only, without holes for the shell. Not compared with the part’s datasheet.',
    courtyard_mm: [8.0, 12.2],
    placement_hint: 'At 0° the plug points left (-X). Put it on a board edge with the plug pointing out.',
    pads: [
      { number: '1', type: 'thru_hole', shape: 'circle', x: 2.0, y: -3.5, w: 1.6, h: 1.6, drill: 0.9 },
      { number: '2', type: 'thru_hole', shape: 'circle', x: 2.0, y: -1.0, w: 1.6, h: 1.6, drill: 0.9 },
      { number: '3', type: 'thru_hole', shape: 'circle', x: 2.0, y: 1.0, w: 1.6, h: 1.6, drill: 0.9 },
      { number: '4', type: 'thru_hole', shape: 'circle', x: 2.0, y: 3.5, w: 1.6, h: 1.6, drill: 0.9 },
    ],
  },
  'BoardLab:SOT-23-5_LDO_4P': {
    id: 'BoardLab:SOT-23-5_LDO_4P',
    description: 'Compact 4-active-pin 3.3V LDO SMD footprint (1.5 mm pitch)',
    simplified: 'Four corner lands stand in for the package. A real SOT-23-5 has three leads on one side and two on the other, with ground in the middle of the three.',
    courtyard_mm: [5.4, 4.6],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -1.6, y: -1.2, w: 1.2, h: 0.8 },
      { number: '3', type: 'smd', shape: 'rect', x: -1.6, y: 1.2, w: 1.2, h: 0.8 },
      { number: '4', type: 'smd', shape: 'rect', x: 1.6, y: -1.2, w: 1.2, h: 0.8 },
      { number: '2', type: 'smd', shape: 'rect', x: 1.6, y: 1.2, w: 1.2, h: 0.8 },
    ],
  },
  'BoardLab:SOT-223_LDO_4P': {
    id: 'BoardLab:SOT-223_LDO_4P',
    description: 'Higher-current SOT-223 3.3V LDO footprint (2.3 mm pitch)',
    simplified: 'Four corner lands stand in for the package. A real SOT-223 has three leads on one side and a wide tab on the other.',
    courtyard_mm: [7.0, 6.8],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -2.3, y: -2.0, w: 1.3, h: 1.5 },
      { number: '3', type: 'smd', shape: 'rect', x: -2.3, y: 2.0, w: 1.3, h: 1.5 },
      { number: '4', type: 'smd', shape: 'rect', x: 2.3, y: -2.0, w: 1.3, h: 1.5 },
      { number: '2', type: 'smd', shape: 'rect', x: 2.3, y: 2.0, w: 1.3, h: 1.5 },
    ],
  },
  'BoardLab:SOIC-8_Bridge_P1.5mm': {
    id: 'BoardLab:SOIC-8_Bridge_P1.5mm',
    description: '8-pin USB-to-UART bridge SMD footprint (1.5 mm pitch)',
    simplified: 'Eight lands stand in for the bridge IC. The real parts are a QFN-28 and a SOP-16.',
    courtyard_mm: [7.6, 7.2],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -2.6, y: -2.25, w: 1.5, h: 0.75 },
      { number: '3', type: 'smd', shape: 'rect', x: -2.6, y: -0.75, w: 1.5, h: 0.75 },
      { number: '4', type: 'smd', shape: 'rect', x: -2.6, y: 0.75, w: 1.5, h: 0.75 },
      { number: '2', type: 'smd', shape: 'rect', x: -2.6, y: 2.25, w: 1.5, h: 0.75 },
      { number: '7', type: 'smd', shape: 'rect', x: 2.6, y: -2.25, w: 1.5, h: 0.75 },
      { number: '5', type: 'smd', shape: 'rect', x: 2.6, y: -0.75, w: 1.5, h: 0.75 },
      { number: '6', type: 'smd', shape: 'rect', x: 2.6, y: 0.75, w: 1.5, h: 0.75 },
      { number: '8', type: 'smd', shape: 'rect', x: 2.6, y: 2.25, w: 1.5, h: 0.75 },
    ],
  },
  'BoardLab:Zigbee_Module_8P_AntennaKeepout': {
    id: 'BoardLab:Zigbee_Module_8P_AntennaKeepout',
    description: '2.4 GHz Zigbee castellated module with PCB-edge antenna copper keepout',
    simplified: 'Eight lands stand in for the module’s castellated pads. Not the datasheet land pattern.',
    courtyard_mm: [14.0, 11.4],
    placement_hint: 'At 0° the antenna is on the right (+X). Put that end on a board edge and route nothing in its keepout.',
    keepout_mm: { x: 2.4, y: -5.4, w: 8.4, h: 10.8, label: '2.4 GHz Antenna Keepout' },
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -4.2, y: -4.0, w: 1.8, h: 0.9 },
      { number: '3', type: 'smd', shape: 'rect', x: -4.2, y: -2.0, w: 1.8, h: 0.9 },
      { number: '4', type: 'smd', shape: 'rect', x: -4.2, y: 0.0, w: 1.8, h: 0.9 },
      { number: '5', type: 'smd', shape: 'rect', x: -4.2, y: 2.0, w: 1.8, h: 0.9 },
      { number: '2', type: 'smd', shape: 'rect', x: -4.2, y: 4.0, w: 1.8, h: 0.9 },
      { number: '6', type: 'smd', shape: 'rect', x: -1.4, y: -4.6, w: 0.9, h: 1.6 },
      { number: '7', type: 'smd', shape: 'rect', x: -1.4, y: 4.6, w: 0.9, h: 1.6 },
      { number: '8', type: 'smd', shape: 'rect', x: 0.6, y: 4.6, w: 0.9, h: 1.6 },
    ],
  },
  'BoardLab:Zigbee_Module_Pro_8P_AntennaKeepout': {
    id: 'BoardLab:Zigbee_Module_Pro_8P_AntennaKeepout',
    description: 'High-stock Zigbee 3.0 EFR32 module with PCB-edge antenna keepout',
    simplified: 'Eight lands stand in for the module’s castellated pads. Not the datasheet land pattern.',
    courtyard_mm: [14.4, 11.6],
    placement_hint: 'At 0° the antenna is on the right (+X). Put that end on a board edge and route nothing in its keepout.',
    keepout_mm: { x: 2.4, y: -5.5, w: 8.6, h: 11.0, label: '2.4 GHz RF Keepout (Pro)' },
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -4.4, y: -4.0, w: 1.8, h: 0.9 },
      { number: '3', type: 'smd', shape: 'rect', x: -4.4, y: -2.0, w: 1.8, h: 0.9 },
      { number: '4', type: 'smd', shape: 'rect', x: -4.4, y: 0.0, w: 1.8, h: 0.9 },
      { number: '5', type: 'smd', shape: 'rect', x: -4.4, y: 2.0, w: 1.8, h: 0.9 },
      { number: '2', type: 'smd', shape: 'rect', x: -4.4, y: 4.0, w: 1.8, h: 0.9 },
      { number: '6', type: 'smd', shape: 'rect', x: -1.4, y: -4.6, w: 0.9, h: 1.6 },
      { number: '7', type: 'smd', shape: 'rect', x: -1.4, y: 4.6, w: 0.9, h: 1.6 },
      { number: '8', type: 'smd', shape: 'rect', x: 0.6, y: 4.6, w: 0.9, h: 1.6 },
    ],
  },
  'BoardLab:R_0805_2012Metric': {
    id: 'BoardLab:R_0805_2012Metric',
    description: '0805 SMD chip resistor (2.0 × 1.25 mm)',
    courtyard_mm: [3.6, 1.9],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -1.0, y: 0, w: 1.0, h: 1.25 },
      { number: '2', type: 'smd', shape: 'rect', x: 1.0, y: 0, w: 1.0, h: 1.25 },
    ],
  },
  'BoardLab:C_0805_2012Metric': {
    id: 'BoardLab:C_0805_2012Metric',
    description: '0805 SMD MLCC capacitor (2.0 × 1.25 mm)',
    courtyard_mm: [3.6, 1.9],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -1.0, y: 0, w: 1.0, h: 1.25 },
      { number: '2', type: 'smd', shape: 'rect', x: 1.0, y: 0, w: 1.0, h: 1.25 },
    ],
  },
  'BoardLab:LED_0805_2012Metric': {
    id: 'BoardLab:LED_0805_2012Metric',
    description: '0805 SMD indicator LED',
    courtyard_mm: [3.6, 1.9],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -1.05, y: 0, w: 0.95, h: 1.25 },
      { number: '2', type: 'smd', shape: 'rect', x: 1.05, y: 0, w: 0.95, h: 1.25 },
    ],
  },
  'BoardLab:PinHeader_1x04_P2.54mm': {
    id: 'BoardLab:PinHeader_1x04_P2.54mm',
    description: '4-pin 2.54 mm through-hole SWD debug header',
    courtyard_mm: [10.8, 3.2],
    pads: [
      { number: '1', type: 'thru_hole', shape: 'rect', x: -3.81, y: 0, w: 1.65, h: 1.65, drill: 0.95 },
      { number: '2', type: 'thru_hole', shape: 'circle', x: -1.27, y: 0, w: 1.65, h: 1.65, drill: 0.95 },
      { number: '3', type: 'thru_hole', shape: 'circle', x: 1.27, y: 0, w: 1.65, h: 1.65, drill: 0.95 },
      { number: '4', type: 'thru_hole', shape: 'circle', x: 3.81, y: 0, w: 1.65, h: 1.65, drill: 0.95 },
    ],
  },
  // Land pattern from the Espressif datasheet (18 x 20 mm module, 1.5 mm pitch), checked
  // against KiCad's RF_Module:ESP32-C3-WROOM-02 and LCSC C2934560 on 2026-12-30. The origin
  // is the middle of the module, and the antenna is the 6.2 mm at the top (-Y in KiCad).
  'BoardLab:ESP32-C3-WROOM-02': {
    id: 'BoardLab:ESP32-C3-WROOM-02',
    description: 'ESP32-C3-WROOM-02 module, 18 × 20 mm, 18 edge pads at 1.5 mm pitch and a ground pad',
    // The lands reach 9.5 mm from the middle, half a millimetre outside the module.
    courtyard_mm: [20, 20.5],
    placement_hint: 'At 0° the antenna is the top 6 mm (+Y). Put that end on a board edge, pointing out. Its keepout reaches 5 mm past the module on three sides: no parts or copper there.',
    // As the antenna area of KiCad's RF_Module:ESP32-C3-WROOM-02: 5 mm around the free end.
    keepout_mm: { x: -14, y: -15, w: 28, h: 11.2, label: '2.4 GHz Antenna Keepout' },
    pads: [
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => (
        { number: String(n), type: 'smd', shape: 'rect', x: -8.75, y: mm(-2.9 + (n - 1) * 1.5), w: 1.5, h: 0.9 }
      )),
      ...[10, 11, 12, 13, 14, 15, 16, 17, 18].map((n) => (
        { number: String(n), type: 'smd', shape: 'rect', x: 8.75, y: mm(9.1 - (n - 10) * 1.5), w: 1.5, h: 0.9 }
      )),
      { number: '19', type: 'smd', shape: 'rect', x: 0.96, y: 3.3, w: 2.9, h: 2.9 },
    ],
  },
  // XKB TS-1187A-B-A-B (LCSC C318884), land pattern as on LCSC, checked 2026-12-30. Only two
  // diagonal lands carry the nets: whichever way the lands of such a switch are joined
  // inside, opposite corners are never the same contact.
  'BoardLab:SW_Push_SMD_5.1x5.1mm': {
    id: 'BoardLab:SW_Push_SMD_5.1x5.1mm',
    description: 'SMD tactile switch 5.1 × 5.1 mm, 4 lands (two diagonal lands are wired)',
    courtyard_mm: [7.6, 5.6],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -3.0, y: -1.85, w: 1.0, h: 0.75 },
      { number: '', type: 'smd', shape: 'rect', x: 3.0, y: -1.85, w: 1.0, h: 0.75 },
      { number: '', type: 'smd', shape: 'rect', x: -3.0, y: 1.85, w: 1.0, h: 0.75 },
      { number: '2', type: 'smd', shape: 'rect', x: 3.0, y: 1.85, w: 1.0, h: 0.75 },
    ],
  },
  'BoardLab:PinHeader_1x06_P2.54mm': {
    id: 'BoardLab:PinHeader_1x06_P2.54mm',
    description: '6-pin 2.54 mm through-hole header, single row',
    courtyard_mm: [16.2, 3.5],
    placement_hint: 'At 0° pin 1 is on the left (-X) and the row runs along X.',
    pads: [1, 2, 3, 4, 5, 6].map((n) => (
      { number: String(n), type: 'thru_hole', shape: n === 1 ? 'rect' : 'circle', x: mm(-6.35 + (n - 1) * 2.54), y: 0, w: 1.7, h: 1.7, drill: 1.0 }
    )),
  },
  // Intentionally 3-pin SOT-23 footprint to demonstrate ERC pin_map_mismatch detection when mis-bound.
  'BoardLab:SOT-23-3_MismatchTest': {
    id: 'BoardLab:SOT-23-3_MismatchTest',
    description: '3-pin SOT-23 footprint (missing pin 4; triggers ERC pin_map_mismatch on 4-pin LDO)',
    courtyard_mm: [4.2, 3.6],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -1.2, y: -0.95, w: 1.0, h: 0.7 },
      { number: '2', type: 'smd', shape: 'rect', x: -1.2, y: 0.95, w: 1.0, h: 0.7 },
      { number: '3', type: 'smd', shape: 'rect', x: 1.2, y: 0.0, w: 1.0, h: 0.7 },
    ],
  },
});

/**
 * Curated read-only LCSC / JLCPCB part catalog.
 * Numbers reflect representative LCSC catalog identifiers and public pricing tiers.
 */
export const PARTS_CATALOG = Object.freeze([
  {
    id: 'usb_c_6p',
    lcsc: 'C165948',
    mpn: 'TYPE-C-31-M-12',
    manufacturer: 'Korean Hrop Elec',
    title: 'USB-C 2.0 Receptacle (16P/6P simplified power+D+/D-/CC)',
    category: 'usb_connector',
    symbol_id: 'usb_c_6p',
    footprint_id: 'BoardLab:USB_C_Receptacle_6P_SMD',
    package: 'USB-C SMD',
    jlc_type: 'Extended',
    stock: 94210,
    stock_status: 'in_stock',
    unit_price_usd: 0.24,
    price_breaks: [
      { qty: 1, unit_usd: 0.24 },
      { qty: 10, unit_usd: 0.19 },
      { qty: 50, unit_usd: 0.15 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C165948.html',
    specs: { usb_standard: 'USB-C', voltage_v: 5, cc_resistors_required: true },
  },
  {
    id: 'usb_a_4p',
    lcsc: 'C46411',
    mpn: 'USB-A-M-90-4P',
    manufacturer: 'Jing Extension',
    title: 'USB-A Male Edge-Mount Plug (4-pin direct dongle plug)',
    category: 'usb_connector',
    symbol_id: 'usb_a_4p',
    footprint_id: 'BoardLab:USB_A_Plug_4P_TH',
    package: 'USB-A Plug TH',
    jlc_type: 'Extended',
    stock: 52800,
    stock_status: 'in_stock',
    unit_price_usd: 0.14,
    price_breaks: [
      { qty: 1, unit_usd: 0.14 },
      { qty: 10, unit_usd: 0.11 },
      { qty: 50, unit_usd: 0.09 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C46411.html',
    specs: { usb_standard: 'USB-A', voltage_v: 5, cc_resistors_required: false },
  },
  {
    id: 'cp2102n',
    lcsc: 'C6568',
    mpn: 'CP2102N-A02-GQFN28',
    manufacturer: 'Silicon Labs',
    title: 'USB-to-UART Bridge IC (integrated crystal, 3 Mbps)',
    category: 'usb_uart',
    symbol_id: 'usb_uart_bridge',
    footprint_id: 'BoardLab:SOIC-8_Bridge_P1.5mm',
    package: 'QFN-28 / Bridge-8P',
    jlc_type: 'Extended',
    stock: 31450,
    stock_status: 'in_stock',
    unit_price_usd: 1.48,
    price_breaks: [
      { qty: 1, unit_usd: 1.48 },
      { qty: 10, unit_usd: 1.32 },
      { qty: 50, unit_usd: 1.18 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C6568.html',
    specs: { baud_max: '3 Mbps', crystal_needed: false, logic_v: 3.3 },
  },
  {
    id: 'ch340c',
    lcsc: 'C84681',
    mpn: 'CH340C',
    manufacturer: 'WCH (Jiangsu Qinheng)',
    title: 'Budget USB-to-UART Bridge IC (internal clock, SOP-16)',
    category: 'usb_uart',
    symbol_id: 'usb_uart_bridge',
    footprint_id: 'BoardLab:SOIC-8_Bridge_P1.5mm',
    package: 'SOP-16 / Bridge-8P',
    jlc_type: 'Basic',
    stock: 186400,
    stock_status: 'in_stock',
    unit_price_usd: 0.49,
    price_breaks: [
      { qty: 1, unit_usd: 0.49 },
      { qty: 10, unit_usd: 0.41 },
      { qty: 50, unit_usd: 0.35 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C84681.html',
    specs: { baud_max: '2 Mbps', crystal_needed: false, logic_v: 3.3 },
  },
  {
    id: 'ap2112k_3v3',
    lcsc: 'C51118',
    mpn: 'AP2112K-3.3TRG1',
    manufacturer: 'Diodes Incorporated',
    title: '3.3V 600 mA Low-Dropout Regulator (SOT-23-5, low noise)',
    category: 'regulator',
    symbol_id: 'ldo_3v3',
    footprint_id: 'BoardLab:SOT-23-5_LDO_4P',
    package: 'SOT-23-5',
    jlc_type: 'Basic',
    stock: 218900,
    stock_status: 'in_stock',
    unit_price_usd: 0.12,
    price_breaks: [
      { qty: 1, unit_usd: 0.12 },
      { qty: 10, unit_usd: 0.09 },
      { qty: 50, unit_usd: 0.07 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C51118.html',
    specs: { vout_v: 3.3, current_ma: 600, dropout_mv: 250 },
  },
  {
    id: 'ams1117_3v3',
    lcsc: 'C6186',
    mpn: 'AMS1117-3.3',
    manufacturer: 'Advanced Monolithic',
    title: '3.3V 1 A Linear Regulator (SOT-223, JLCPCB Basic)',
    category: 'regulator',
    symbol_id: 'ldo_3v3',
    footprint_id: 'BoardLab:SOT-223_LDO_4P',
    package: 'SOT-223',
    jlc_type: 'Basic',
    stock: 1450000,
    stock_status: 'in_stock',
    unit_price_usd: 0.05,
    price_breaks: [
      { qty: 1, unit_usd: 0.05 },
      { qty: 10, unit_usd: 0.04 },
      { qty: 50, unit_usd: 0.03 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C6186.html',
    specs: { vout_v: 3.3, current_ma: 1000, dropout_mv: 1100 },
  },
  {
    id: 'zigbee_e18',
    lcsc: 'C2838502',
    mpn: 'E18-MS1-PCB',
    manufacturer: 'EBYTE',
    title: 'Zigbee 2.4 GHz Radio Module (CC2530, PCB trace antenna)',
    category: 'zigbee_radio',
    symbol_id: 'zigbee_module',
    footprint_id: 'BoardLab:Zigbee_Module_8P_AntennaKeepout',
    package: 'SMD Module 14×11 mm',
    jlc_type: 'Extended',
    stock: 4620,
    stock_status: 'in_stock',
    unit_price_usd: 3.45,
    price_breaks: [
      { qty: 1, unit_usd: 3.45 },
      { qty: 10, unit_usd: 3.12 },
      { qty: 50, unit_usd: 2.85 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C2838502.html',
    specs: { protocol: 'Zigbee 3.0 / 802.15.4', tx_dbm: 4, antenna: 'PCB trace (keepout required)', supply_v: 3.3 },
  },
  {
    id: 'zigbee_efr32',
    lcsc: 'C2909978',
    mpn: 'E180-ZG120B',
    manufacturer: 'EBYTE (EFR32MG1B)',
    title: 'Zigbee 3.0 Pro Radio Module (EFR32MG, +20 dBm, high stock)',
    category: 'zigbee_radio',
    symbol_id: 'zigbee_module',
    footprint_id: 'BoardLab:Zigbee_Module_Pro_8P_AntennaKeepout',
    package: 'SMD Module 14.4×11.6 mm',
    jlc_type: 'Extended',
    stock: 19840,
    stock_status: 'in_stock',
    unit_price_usd: 4.85,
    price_breaks: [
      { qty: 1, unit_usd: 4.85 },
      { qty: 10, unit_usd: 4.45 },
      { qty: 50, unit_usd: 4.10 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C2909978.html',
    specs: { protocol: 'Zigbee 3.0 / Thread', tx_dbm: 20, antenna: 'PCB trace (keepout required)', supply_v: 3.3 },
  },
  {
    id: 'res_5k1',
    lcsc: 'C23186',
    mpn: '0805W8F5101T5E',
    manufacturer: 'UNI-ROYAL',
    title: '5.1 kΩ ±1% 0805 Resistor (USB-C CC pull-down, Basic)',
    category: 'resistor',
    symbol_id: 'resistor',
    footprint_id: 'BoardLab:R_0805_2012Metric',
    package: '0805',
    jlc_type: 'Basic',
    stock: 2840000,
    stock_status: 'in_stock',
    unit_price_usd: 0.008,
    price_breaks: [
      { qty: 1, unit_usd: 0.008 },
      { qty: 20, unit_usd: 0.005 },
      { qty: 100, unit_usd: 0.003 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C23186.html',
    specs: { resistance: '5.1k', tolerance: '1%', power_w: 0.125 },
  },
  {
    id: 'res_1k',
    lcsc: 'C21190',
    mpn: '0805W8F1001T5E',
    manufacturer: 'UNI-ROYAL',
    title: '1 kΩ ±1% 0805 Resistor (LED current limit, Basic)',
    category: 'resistor',
    symbol_id: 'resistor',
    footprint_id: 'BoardLab:R_0805_2012Metric',
    package: '0805',
    jlc_type: 'Basic',
    stock: 4120000,
    stock_status: 'in_stock',
    unit_price_usd: 0.007,
    price_breaks: [
      { qty: 1, unit_usd: 0.007 },
      { qty: 20, unit_usd: 0.004 },
      { qty: 100, unit_usd: 0.003 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C21190.html',
    specs: { resistance: '1k', tolerance: '1%', power_w: 0.125 },
  },
  {
    id: 'cap_100n',
    lcsc: 'C14663',
    mpn: 'CL21B104KBCNNNC',
    manufacturer: 'Samsung Electro-Mechanics',
    title: '100 nF 50V X7R 0805 Decoupling Capacitor (Basic)',
    category: 'capacitor',
    symbol_id: 'capacitor',
    footprint_id: 'BoardLab:C_0805_2012Metric',
    package: '0805',
    jlc_type: 'Basic',
    stock: 9650000,
    stock_status: 'in_stock',
    unit_price_usd: 0.012,
    price_breaks: [
      { qty: 1, unit_usd: 0.012 },
      { qty: 20, unit_usd: 0.008 },
      { qty: 100, unit_usd: 0.006 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C14663.html',
    specs: { capacitance: '100nF', voltage_v: 50, dielectric: 'X7R' },
  },
  {
    id: 'cap_10u',
    lcsc: 'C15850',
    mpn: 'CL21A106KAYNNNE',
    manufacturer: 'Samsung Electro-Mechanics',
    title: '10 µF 25V X5R 0805 Bulk Capacitor (Basic)',
    category: 'capacitor',
    symbol_id: 'capacitor',
    footprint_id: 'BoardLab:C_0805_2012Metric',
    package: '0805',
    jlc_type: 'Basic',
    stock: 3420000,
    stock_status: 'in_stock',
    unit_price_usd: 0.032,
    price_breaks: [
      { qty: 1, unit_usd: 0.032 },
      { qty: 20, unit_usd: 0.024 },
      { qty: 100, unit_usd: 0.018 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C15850.html',
    specs: { capacitance: '10uF', voltage_v: 25, dielectric: 'X5R' },
  },
  {
    id: 'led_green',
    lcsc: 'C72043',
    mpn: '17-215/G6C-BM1N2B/3T',
    manufacturer: 'Everlight',
    title: 'Green 0805 Status LED (525 nm, Basic)',
    category: 'led',
    symbol_id: 'led',
    footprint_id: 'BoardLab:LED_0805_2012Metric',
    package: '0805',
    jlc_type: 'Basic',
    stock: 1290000,
    stock_status: 'in_stock',
    unit_price_usd: 0.028,
    price_breaks: [
      { qty: 1, unit_usd: 0.028 },
      { qty: 20, unit_usd: 0.021 },
      { qty: 100, unit_usd: 0.016 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C72043.html',
    specs: { color: 'Green', vf_v: 2.1, current_ma: 5 },
  },
  {
    id: 'swd_hdr_4p',
    lcsc: 'C492401',
    mpn: 'PM254-1-04-G-8.5',
    manufacturer: 'Boom Precision Elec',
    title: '4-Pin 2.54 mm Pitch Single-Row Header (SWD Debug)',
    category: 'header',
    symbol_id: 'swd_header',
    footprint_id: 'BoardLab:PinHeader_1x04_P2.54mm',
    package: 'PinHeader 1x4 2.54mm',
    jlc_type: 'Extended',
    stock: 41800,
    stock_status: 'in_stock',
    unit_price_usd: 0.06,
    price_breaks: [
      { qty: 1, unit_usd: 0.06 },
      { qty: 10, unit_usd: 0.045 },
      { qty: 50, unit_usd: 0.035 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C492401.html',
    specs: { pitch_mm: 2.54, pins: 4 },
  },
  // The four parts below were read from lcsc.com on 2026-12-30 (stock and price breaks).
  {
    id: 'esp32_c3_wroom_02',
    lcsc: 'C2934560',
    mpn: 'ESP32-C3-WROOM-02-N4',
    manufacturer: 'Espressif',
    title: 'ESP32-C3 Wi-Fi + Bluetooth LE Module (4 MB flash, PCB antenna)',
    category: 'mcu_module',
    symbol_id: 'esp32_c3_module',
    footprint_id: 'BoardLab:ESP32-C3-WROOM-02',
    package: 'SMD Module 18×20 mm',
    jlc_type: 'Extended',
    stock: 17932,
    stock_status: 'in_stock',
    unit_price_usd: 3.0645,
    price_breaks: [
      { qty: 1, unit_usd: 3.0645 },
      { qty: 10, unit_usd: 2.6703 },
      { qty: 30, unit_usd: 2.4691 },
      { qty: 100, unit_usd: 2.2003 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C2934560.html',
    snapshot_date: '2026-12-30',
    specs: {
      supply_v: 3.3,
      antenna: 'PCB trace (keepout required)',
      strapping: 'EN needs a pull-up. IO9 low at reset enters the bootloader, IO8 must be high then. IO2 is a strapping pin too.',
      usb: 'IO18 is USB D-, IO19 is USB D+',
    },
  },
  {
    id: 'tact_switch_5x5',
    lcsc: 'C318884',
    mpn: 'TS-1187A-B-A-B',
    manufacturer: 'XKB Connection',
    title: 'Tactile Push Button SPST 5.1 × 5.1 mm SMD (160 gf)',
    category: 'switch',
    symbol_id: 'push_button',
    footprint_id: 'BoardLab:SW_Push_SMD_5.1x5.1mm',
    package: 'SMD-4P 5.1×5.1 mm',
    jlc_type: 'Basic',
    stock: 745520,
    stock_status: 'in_stock',
    unit_price_usd: 0.0198,
    price_breaks: [
      { qty: 20, unit_usd: 0.0198 },
      { qty: 200, unit_usd: 0.0151 },
      { qty: 600, unit_usd: 0.013 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C318884.html',
    snapshot_date: '2026-12-30',
    specs: { contact: 'SPST, normally open', force_gf: 160 },
  },
  {
    id: 'pin_hdr_1x06',
    lcsc: 'C492405',
    mpn: 'PZ254V-11-06P',
    manufacturer: 'XFCN',
    title: '6-Pin 2.54 mm Pitch Single-Row Header (through hole)',
    category: 'header',
    symbol_id: 'pin_header_1x06',
    footprint_id: 'BoardLab:PinHeader_1x06_P2.54mm',
    package: 'PinHeader 1x6 2.54mm',
    jlc_type: 'Extended',
    stock: 88460,
    stock_status: 'in_stock',
    unit_price_usd: 0.0442,
    price_breaks: [
      { qty: 20, unit_usd: 0.0442 },
      { qty: 200, unit_usd: 0.0359 },
      { qty: 1000, unit_usd: 0.0288 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C492405.html',
    snapshot_date: '2026-12-30',
    specs: { pitch_mm: 2.54, pins: 6 },
  },
  {
    id: 'res_10k',
    lcsc: 'C17414',
    mpn: '0805W8F1002T5E',
    manufacturer: 'UNI-ROYAL',
    title: '10 kΩ ±1% 0805 Resistor (pull-up, Basic)',
    category: 'resistor',
    symbol_id: 'resistor',
    footprint_id: 'BoardLab:R_0805_2012Metric',
    package: '0805',
    jlc_type: 'Basic',
    stock: 22756000,
    stock_status: 'in_stock',
    unit_price_usd: 0.0032,
    price_breaks: [
      { qty: 100, unit_usd: 0.0032 },
      { qty: 1000, unit_usd: 0.0024 },
      { qty: 5000, unit_usd: 0.0016 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C17414.html',
    snapshot_date: '2026-12-30',
    specs: { resistance: '10k', tolerance: '1%', power_w: 0.125 },
  },
]);

// Own keys only: "constructor" is not a symbol.
export function getSymbol(symbolId) {
  return Object.hasOwn(SYMBOLS, String(symbolId)) ? SYMBOLS[symbolId] : null;
}

export function getFootprint(footprintId) {
  return Object.hasOwn(FOOTPRINTS, String(footprintId)) ? FOOTPRINTS[footprintId] : null;
}

export function getPart(idOrLcsc) {
  if (!idOrLcsc) return null;
  const needle = String(idOrLcsc).trim().toLowerCase();
  return (
    PARTS_CATALOG.find(
      (p) =>
        p.id.toLowerCase() === needle ||
        p.lcsc.toLowerCase() === needle ||
        p.mpn.toLowerCase() === needle
    ) || null
  );
}

export function unitPriceForQty(part, qty = 1) {
  if (!part) return 0;
  const n = Math.max(1, Number(qty) || 1);
  let price = part.unit_price_usd;
  for (const br of part.price_breaks || []) {
    if (n >= br.qty) price = br.unit_usd;
  }
  return price;
}

export function searchParts({
  query = '',
  category = '',
  jlc_type = '',
  in_stock_only = true,
  quantity = 5,
  limit = 20,
} = {}) {
  const q = String(query || '').trim().slice(0, 200).toLowerCase();
  const cat = String(category || '').trim().slice(0, 64).toLowerCase();
  const jt = String(jlc_type || '').trim().slice(0, 32).toLowerCase();
  const qty = Math.max(1, Math.min(10000, Math.round(Number(quantity) || 5)));
  const lim = Math.max(1, Math.min(PARTS_CATALOG.length, Math.round(Number(limit) || 20)));

  const tokens = q ? q.split(/\s+/).filter(Boolean).slice(0, 12) : [];

  const matches = PARTS_CATALOG.filter((p) => {
    if (in_stock_only && p.stock <= 0) return false;
    if (cat && p.category.toLowerCase() !== cat) return false;
    if (jt && p.jlc_type.toLowerCase() !== jt) return false;
    if (tokens.length) {
      const hay = `${p.id} ${p.lcsc} ${p.mpn} ${p.manufacturer} ${p.title} ${p.category} ${p.package} ${p.jlc_type}`.toLowerCase();
      if (!tokens.every((t) => hay.includes(t))) return false;
    }
    return true;
  });

  const categories = [...new Set(PARTS_CATALOG.map((p) => p.category))];
  return {
    provider: CATALOG_META.provider,
    snapshot_date: CATALOG_META.snapshot_date,
    read_only: true,
    stock_disclaimer: CATALOG_META.stock_disclaimer,
    quantity: qty,
    total_matches: matches.length,
    catalog_size: PARTS_CATALOG.length,
    // The catalog is small and fixed, so a miss should say what there is instead.
    ...(matches.length ? {} : {
      hint: `Nothing matches. The catalog has ${PARTS_CATALOG.length} parts in these categories: ${categories.join(', ')}. ` +
        'Search with no query to list them all. A part that is not in the catalog cannot be placed, so tell the user if the design needs one.',
    }),
    parts: matches.slice(0, lim).map((p) => ({
      ...p,
      // What add_symbol({ part }) gives: the pins to wire, by number and name.
      pins: (getSymbol(p.symbol_id)?.pins || []).map((pin) => `${pin.number} ${pin.name}`).join(', '),
      ...footprintFacts(getFootprint(p.footprint_id)),
      unit_price_at_qty_usd: Number(unitPriceForQty(p, qty).toFixed(4)),
      extended_total_usd: Number((unitPriceForQty(p, qty) * qty).toFixed(3)),
    })),
  };
}

/**
 * What an agent needs of a footprint to plan a placement before the first compile: its
 * courtyard, where each land lies from the origin at 0° (PCB millimetres, Y up, as
 * place_component takes them), which way it faces, and whether it is the real land pattern.
 */
export function footprintFacts(fp) {
  if (!fp) return {};
  const ko = fp.keepout_mm;
  return {
    courtyard_mm: fp.courtyard_mm,
    lands_mm: fp.pads.map((pad) => `${pad.number || '-'} [${pad.x}, ${pad.y ? -pad.y : 0}]`).join(', '),
    ...(fp.placement_hint && { placement_hint: fp.placement_hint }),
    ...(ko && { keepout_mm: { x: [mm(ko.x), mm(ko.x + ko.w)], y: [mm(-(ko.y + ko.h)), mm(-ko.y)] } }),
    ...(fp.simplified && { footprint_note: `Simplified footprint, not for ordering. ${fp.simplified}` }),
  };
}

/**
 * The parts of a schematic whose footprint is a stand-in and not the real land pattern.
 * The checks compare a board with its own footprints, so only this says it. null without any.
 */
export function footprintWarning(symbols) {
  const groups = new Map();
  for (const sym of symbols || []) {
    const fp = getFootprint(sym.footprint_id);
    if (!fp?.simplified) continue;
    if (!groups.has(fp.id)) groups.set(fp.id, { refs: [], footprint: fp.id, differs: fp.simplified });
    groups.get(fp.id).refs.push(sym.ref);
  }
  if (!groups.size) return null;
  const parts = [...groups.values()];
  const refs = parts.flatMap((g) => g.refs);
  return {
    warning: `Do not order boards from this design as it is: ${refs.join(', ')} ` +
      `${refs.length === 1 ? 'has a simplified footprint that does not fit the real part' : 'have simplified footprints that do not fit the real parts'}. ` +
      'ERC, DRC and DFM compare the board with its own footprints and do not see this. Tell the user.',
    parts,
  };
}

/**
 * Estimates read-only BOM component cost + bare 2-layer PCB fabrication baseline for a BoardLab project.
 */
export function estimateProjectCost(project, quantity = 5) {
  const qty = Math.max(1, Math.min(1000, Math.round(Number(quantity) || 5)));
  const symbols = project?.schematic?.symbols || [];
  const grouped = new Map();
  const unboundRefs = [];

  for (const sym of symbols) {
    const part = getPart(sym.part_id);
    if (!part) {
      unboundRefs.push(sym.ref);
      continue;
    }
    const existing = grouped.get(part.id);
    if (existing) {
      existing.refs.push(sym.ref);
      existing.per_board += 1;
    } else {
      grouped.set(part.id, { part, refs: [sym.ref], per_board: 1 });
    }
  }

  let bomPerBoardUsd = 0;
  let bomBatchUsd = 0;
  let basicLines = 0;
  let extendedLines = 0;
  const bomLines = [];

  for (const { part, refs, per_board } of grouped.values()) {
    const totalUnits = per_board * qty;
    const unitUsd = unitPriceForQty(part, totalUnits);
    const linePerBoard = unitUsd * per_board;
    const lineBatch = unitUsd * totalUnits;
    bomPerBoardUsd += linePerBoard;
    bomBatchUsd += lineBatch;
    if (part.jlc_type === 'Basic') basicLines += 1;
    else extendedLines += 1;

    bomLines.push({
      refs,
      part_id: part.id,
      lcsc: part.lcsc,
      mpn: part.mpn,
      title: part.title,
      jlc_type: part.jlc_type,
      stock: part.stock,
      per_board,
      total_qty: totalUnits,
      unit_usd: Number(unitUsd.toFixed(4)),
      per_board_usd: Number(linePerBoard.toFixed(3)),
      batch_usd: Number(lineBatch.toFixed(2)),
    });
  }

  // Bare 2-layer FR-4 prototype PCB estimate (JLCPCB-style <=100x100 mm baseline)
  const wMm = Number(project?.meta?.board_mm?.width) || 52;
  const hMm = Number(project?.meta?.board_mm?.height) || 24;
  const layers = Number(project?.meta?.board_mm?.layers) || 2;
  const areaCm2 = (wMm * hMm) / 100;
  const billableBoards = Math.max(5, qty);
  const layerMult = layers <= 2 ? 1 : layers === 4 ? 2.8 : 5.5;
  const pcbBatchUsd =
    areaCm2 <= 100 && billableBoards <= 5
      ? Number((2.0 * layerMult).toFixed(2))
      : Number(((2.0 + Math.max(0, areaCm2 * billableBoards - 500) * 0.0045) * layerMult).toFixed(2));
  const pcbPerBoardUsd = Number((pcbBatchUsd / qty).toFixed(2));

  const totalBatchUsd = Number((bomBatchUsd + pcbBatchUsd).toFixed(2));
  const totalPerBoardUsd = Number((totalBatchUsd / qty).toFixed(2));

  return {
    quantity: qty,
    currency: CATALOG_META.currency,
    read_only: true,
    board_mm: { width: wMm, height: hMm, layers, area_cm2: Number(areaCm2.toFixed(2)) },
    bom_per_board_raw_usd: bomPerBoardUsd,
    bom_per_board_usd: Number(bomPerBoardUsd.toFixed(2)),
    bom_batch_usd: Number(bomBatchUsd.toFixed(2)),
    pcb_bare_batch_usd: pcbBatchUsd,
    pcb_bare_per_board_usd: pcbPerBoardUsd,
    total_batch_usd: totalBatchUsd,
    total_per_board_usd: totalPerBoardUsd,
    basic_part_lines: basicLines,
    extended_part_lines: extendedLines,
    extended_feeder_note:
      extendedLines > 0
        ? `${extendedLines} Extended part line(s) (optional JLCPCB PCBA feeder change fee is typically ~$3/line; excluded from bare BOM total).`
        : 'All BOM parts are JLCPCB Basic parts.',
    unbound_refs: unboundRefs,
    bom_lines: bomLines,
    stock_disclaimer: CATALOG_META.stock_disclaimer,
    cost_disclaimer: CATALOG_META.cost_disclaimer,
  };
}
