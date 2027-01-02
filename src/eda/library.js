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
  // 3-terminal fixed linear regulator (e.g. AMS1117-3.3 SOT-223); pin numbers follow the datasheet.
  ldo_3v3_3p: {
    id: 'ldo_3v3_3p',
    name: '3.3V Linear Regulator (3-pin)',
    category: 'regulator',
    prefix: 'U',
    width: 12,
    height: 8,
    pins: [
      { number: '1', name: 'GND', type: 'power_in', side: 'right', offset: 6, voltage_v: 0.0 },
      { number: '2', name: 'VOUT', type: 'power_out', side: 'right', offset: 2, voltage_v: 3.3 },
      { number: '3', name: 'VIN', type: 'power_in', side: 'left', offset: 4, voltage_v: 5.0, max_voltage_v: 15.0 },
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
  // HRO TYPE-C-31-M-12 (LCSC C165948): land pattern from the HRO datasheet drawing (2020.12.08)
  // and KiCad Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12, turned 90° CW so the opening faces
  // left (-X) at 0°. Checked 2027-01-02. Origin sits at the midpoint of the PCB-mounted copper
  // (1.38 mm behind shell centre) so the 7.30 mm shell extends to x = -5.03 mm (~0.6 mm past the
  // board edge when placed at edge margin). The 12 SMD lands carry the 16 USB-C contacts (A1/B12,
  // A4/B9, B4/A9, B1/A12 share pads internally), plus 4 plated oval shell slots tied to GND (0.26 mm
  // annular ring, matching the HRO 1.7×0.6 and 1.4×0.6 slot drills) and 2 NPTH Ø0.65 alignment holes.
  'BoardLab:USB_C_Receptacle_HRO_TYPE-C-31-M-12': {
    id: 'BoardLab:USB_C_Receptacle_HRO_TYPE-C-31-M-12',
    description: 'HRO TYPE-C-31-M-12 16-contact USB-C 2.0 receptacle (12 SMD lands, 4 plated shell slots, 2 NPTH holes)',
    courtyard_mm: [7.2, 10.64],
    placement_hint: 'At 0° the opening faces left (-X). Put it on a board edge with the opening pointing out.',
    pads: [
      { number: '2', type: 'smd', shape: 'rect', x: 2.665, y: -3.25, w: 1.45, h: 0.6 },  // A1/B12 GND
      { number: '1', type: 'smd', shape: 'rect', x: 2.665, y: -2.45, w: 1.45, h: 0.6 },  // A4/B9 VBUS
      { number: '',  type: 'smd', shape: 'rect', x: 2.665, y: -1.75, w: 1.45, h: 0.3 },  // B8 SBU2
      { number: '5', type: 'smd', shape: 'rect', x: 2.665, y: -1.25, w: 1.45, h: 0.3 },  // A5 CC1
      { number: '4', type: 'smd', shape: 'rect', x: 2.665, y: -0.75, w: 1.45, h: 0.3 },  // B7 DN2
      { number: '3', type: 'smd', shape: 'rect', x: 2.665, y: -0.25, w: 1.45, h: 0.3 },  // A6 DP1
      { number: '4', type: 'smd', shape: 'rect', x: 2.665, y:  0.25, w: 1.45, h: 0.3 },  // A7 DN1
      { number: '3', type: 'smd', shape: 'rect', x: 2.665, y:  0.75, w: 1.45, h: 0.3 },  // B6 DP2
      { number: '',  type: 'smd', shape: 'rect', x: 2.665, y:  1.25, w: 1.45, h: 0.3 },  // A8 SBU1
      { number: '6', type: 'smd', shape: 'rect', x: 2.665, y:  1.75, w: 1.45, h: 0.3 },  // B5 CC2
      { number: '1', type: 'smd', shape: 'rect', x: 2.665, y:  2.45, w: 1.45, h: 0.6 },  // B4/A9 VBUS
      { number: '2', type: 'smd', shape: 'rect', x: 2.665, y:  3.25, w: 1.45, h: 0.6 },  // B1/A12 GND
      { number: '2', type: 'thru_hole', shape: 'oval', x:  1.75, y: -4.32, w: 2.22, h: 1.12, drill: [1.7, 0.6] },
      { number: '2', type: 'thru_hole', shape: 'oval', x:  1.75, y:  4.32, w: 2.22, h: 1.12, drill: [1.7, 0.6] },
      { number: '2', type: 'thru_hole', shape: 'oval', x: -2.43, y: -4.32, w: 1.92, h: 1.12, drill: [1.4, 0.6] },
      { number: '2', type: 'thru_hole', shape: 'oval', x: -2.43, y:  4.32, w: 1.92, h: 1.12, drill: [1.4, 0.6] },
      { number: '', type: 'np_thru_hole', shape: 'circle', x: 1.22, y: -2.89, w: 0.65, h: 0.65, drill: 0.65 },
      { number: '', type: 'np_thru_hole', shape: 'circle', x: 1.22, y:  2.89, w: 0.65, h: 0.65, drill: 0.65 },
    ],
  },
  // Molex 48037-2200 (LCSC C2765195): land pattern from Molex drawing SD-48037-004 and KiCad
  // Connector_USB:USB_A_Molex_48037-2200_Horizontal, turned 180° so the plug points left (-X) at 0°.
  // Origin sits at the rear of the metal shell (KiCad x = -9.375) so the PCB-mounted pads span
  // x ∈ [-2.60, +2.60] (nominal PCB edge at x = -3.75) while the 15 mm plug overhangs past -X.
  // Checked 2027-01-02.
  'BoardLab:USB_A_Molex_48037-2200_Horizontal': {
    id: 'BoardLab:USB_A_Molex_48037-2200_Horizontal',
    description: 'Molex 48037-2200 USB-A 2.0 male edge-mount plug (4 SMD lands, 2 plated oval shell legs, 2 NPTH bosses)',
    courtyard_mm: [7.2, 13.8],
    placement_hint: 'At 0° the plug points left (-X), with the nominal PCB edge 3.75 mm left of the origin. Put it on a board edge with the plug pointing out.',
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: 1.6, y:  3.5, w: 2.0, h: 1.2 },  // Circuit 1 VBUS
      { number: '2', type: 'smd', shape: 'rect', x: 1.6, y:  1.0, w: 2.0, h: 1.2 },  // Circuit 2 D-
      { number: '3', type: 'smd', shape: 'rect', x: 1.6, y: -1.0, w: 2.0, h: 1.2 },  // Circuit 3 D+
      { number: '4', type: 'smd', shape: 'rect', x: 1.6, y: -3.5, w: 2.0, h: 1.2 },  // Circuit 4 GND
      { number: '4', type: 'thru_hole', shape: 'oval', x: -1.0, y: -5.85, w: 3.2, h: 1.3, drill: [2.5, 0.7] },
      { number: '4', type: 'thru_hole', shape: 'oval', x: -1.0, y:  5.85, w: 3.2, h: 1.3, drill: [2.5, 0.7] },
      { number: '', type: 'np_thru_hole', shape: 'circle', x: -1.0, y: -2.25, w: 1.1, h: 1.1, drill: 1.1 },
      { number: '', type: 'np_thru_hole', shape: 'circle', x: -1.0, y:  2.25, w: 1.1, h: 1.1, drill: 1.1 },
    ],
  },
  // Diodes Inc. AP2112K-3.3TRG1 (LCSC C51118): JEDEC MO-178 AA / SOT-23-5 (SOT25), matching
  // KiCad Package_TO_SOT_SMD:SOT-23-5 and AP2112 datasheet p. 1 & p. 14, checked 2027-01-02.
  // Physical pins 1=VIN, 2=GND, 3=EN, 4=NC (unassigned), 5=VOUT (symbol pin 4).
  'BoardLab:SOT-23-5': {
    id: 'BoardLab:SOT-23-5',
    description: 'SOT-23-5 (SOT25, 0.95 mm pitch) 5-lead SMD package for AP2112K-3.3',
    courtyard_mm: [4.1, 3.4],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -1.1375, y: -0.95, w: 1.325, h: 0.6 }, // Phys 1: VIN
      { number: '2', type: 'smd', shape: 'rect', x: -1.1375, y:  0,    w: 1.325, h: 0.6 }, // Phys 2: GND
      { number: '3', type: 'smd', shape: 'rect', x: -1.1375, y:  0.95, w: 1.325, h: 0.6 }, // Phys 3: EN
      { number: '',  type: 'smd', shape: 'rect', x:  1.1375, y:  0.95, w: 1.325, h: 0.6 }, // Phys 4: NC
      { number: '4', type: 'smd', shape: 'rect', x:  1.1375, y: -0.95, w: 1.325, h: 0.6 }, // Phys 5: VOUT
    ],
  },
  // AMS AMS1117-3.3 (LCSC C6186): SOT-223-3 with wide VOUT tab, matching KiCad
  // Package_TO_SOT_SMD:SOT-223-3_TabPin2 and AMS1117 datasheet p. 1 & p. 7, checked 2027-01-02.
  // Physical pins: 1=GND, 2=VOUT, 3=VIN, wide tab=VOUT (internally tied to pin 2).
  'BoardLab:SOT-223-3_TabPin2': {
    id: 'BoardLab:SOT-223-3_TabPin2',
    description: 'SOT-223-3 (2.3 mm pitch) with wide VOUT thermal tab for AMS1117-3.3',
    courtyard_mm: [8.8, 7.2],
    pads: [
      { number: '1', type: 'smd', shape: 'rect', x: -3.15, y: -2.3, w: 2.0, h: 1.5 }, // Phys 1: GND
      { number: '2', type: 'smd', shape: 'rect', x: -3.15, y:  0,   w: 2.0, h: 1.5 }, // Phys 2: VOUT
      { number: '3', type: 'smd', shape: 'rect', x: -3.15, y:  2.3, w: 2.0, h: 1.5 }, // Phys 3: VIN
      { number: '2', type: 'smd', shape: 'rect', x:  3.15, y:  0,   w: 2.0, h: 3.8 }, // Tab: VOUT
    ],
  },
  // Silicon Labs CP2102N-A02-GQFN28R (LCSC C964632): QFN-28 5×5 mm, 0.50 mm pitch, 3.35×3.35 mm
  // exposed thermal pad, matching KiCad Package_DFN_QFN:QFN-28-1EP_5x5mm_P0.5mm_EP3.35x3.35mm
  // and CP2102N Rev. 1.5 datasheet Fig. 2.3 (Regulator Bypass Mode), p. 27–28 & p. 35–36, checked 2027-01-02.
  // Active symbol pins: 3=GND ('2'), 4=D+ ('3'), 5=D- ('4'), 6=VDD ('7'), 7=VREGIN ('7', bypass mode
  // tied to VDD so the internal LDO never fights an external 3.3 V regulator), 8=VBUS sense ('1'),
  // 9=RSTb ('8'), 25=RXD ('6'), 26=TXD ('5'), EP=GND ('2').
  'BoardLab:QFN-28-1EP_5x5mm_P0.5mm_EP3.35x3.35mm': {
    id: 'BoardLab:QFN-28-1EP_5x5mm_P0.5mm_EP3.35x3.35mm',
    description: 'QFN-28 5 × 5 mm (0.5 mm pitch) with 3.35 × 3.35 mm exposed GND pad for CP2102N',
    courtyard_mm: [6.2, 6.2],
    pads: (() => {
      const map = { 3: '2', 4: '3', 5: '4', 6: '7', 7: '7', 8: '1', 9: '8', 25: '6', 26: '5' };
      const out = [];
      for (let i = 0; i < 7; i++) {
        out.push({ number: map[i + 1] || '', type: 'smd', shape: 'rect', x: -2.45, y: mm(-1.5 + i * 0.5), w: 0.8, h: 0.25 });
      }
      for (let i = 0; i < 7; i++) {
        out.push({ number: map[i + 8] || '', type: 'smd', shape: 'rect', x: mm(-1.5 + i * 0.5), y: 2.45, w: 0.25, h: 0.8 });
      }
      for (let i = 0; i < 7; i++) {
        out.push({ number: map[i + 15] || '', type: 'smd', shape: 'rect', x: 2.45, y: mm(1.5 - i * 0.5), w: 0.8, h: 0.25 });
      }
      for (let i = 0; i < 7; i++) {
        out.push({ number: map[i + 22] || '', type: 'smd', shape: 'rect', x: mm(1.5 - i * 0.5), y: -2.45, w: 0.25, h: 0.8 });
      }
      out.push({ number: '2', type: 'smd', shape: 'rect', x: 0, y: 0, w: 3.35, h: 3.35, paste_ratio: -0.1 });
      return out;
    })(),
  },
  // WCH CH340C (LCSC C84681): JEDEC MS-012 AC / SOP-16 (3.9×9.9 mm, 1.27 mm pitch), matching KiCad
  // Package_SO:SOIC-16_3.9x9.9mm_P1.27mm and WCH CH340 V3C datasheet p. 2–4 & p. 15, checked 2027-01-02.
  // Active symbol pins: 1=GND ('2'), 2=TXD ('5'), 3=RXD ('6'), 4=V3 ('7'), 5=UD+ ('3'), 6=UD- ('4'),
  // 13=DTR# ('8', active-low reset drive), 16=VCC ('1').
  'BoardLab:SOIC-16_3.9x9.9mm_P1.27mm': {
    id: 'BoardLab:SOIC-16_3.9x9.9mm_P1.27mm',
    description: 'SOIC-16 narrow 3.9 × 9.9 mm (1.27 mm pitch) for CH340C USB-UART bridge',
    courtyard_mm: [7.4, 10.4],
    pads: (() => {
      const map = { 1: '2', 2: '5', 3: '6', 4: '7', 5: '3', 6: '4', 13: '8', 16: '1' };
      const out = [];
      for (let i = 0; i < 8; i++) {
        out.push({ number: map[i + 1] || '', type: 'smd', shape: 'rect', x: -2.475, y: mm(-4.445 + i * 1.27), w: 1.95, h: 0.6 });
      }
      for (let i = 0; i < 8; i++) {
        out.push({ number: map[i + 9] || '', type: 'smd', shape: 'rect', x: 2.475, y: mm(4.445 - i * 1.27), w: 1.95, h: 0.6 });
      }
      return out;
    })(),
  },
  // EBYTE E18-MS1-PCB (LCSC C97344): 14.1 × 23.0 mm module with 24 castellated pads at 1.27 mm pitch,
  // from EBYTE E18 Series User Manual p. 9 & p. 11–12 and KiCad RF_Module:E18-MS1-PCB (turned 90° CW
  // so the PCB trace antenna is on the right, +X, at 0°). Checked 2027-01-02.
  // Active symbol pins: 1=GND ('2'), 2=VCC ('1'), 3=P2.2/DC ('8'), 4=P2.1/DD ('7'), 10=P1.5/TX ('3'),
  // 11=P1.4/RX ('4'), 12=P1.3/LED ('6'), 24=RESET ('5').
  'BoardLab:E18-MS1-PCB': {
    id: 'BoardLab:E18-MS1-PCB',
    description: 'EBYTE E18-MS1-PCB 23.0 × 14.1 mm Zigbee module (24 castellated pads at 1.27 mm pitch + PCB antenna keepout)',
    courtyard_mm: [25.5, 16.6],
    placement_hint: 'At 0° the antenna is on the right (+X). Put that end on a board edge and route nothing in its keepout.',
    keepout_mm: { x: 6.0, y: -7.05, w: 5.5, h: 14.1, label: '2.4 GHz Antenna Keepout' },
    pads: (() => {
      const map = { 1: '2', 2: '1', 3: '8', 4: '7', 10: '3', 11: '4', 12: '6', 24: '5' };
      const out = [];
      for (let i = 0; i < 8; i++) {
        out.push({ number: map[i + 1] || '', type: 'smd', shape: 'rect', x: mm(-0.35 - i * 1.27), y: -7.05, w: 0.7, h: 2.0 });
      }
      for (let i = 0; i < 8; i++) {
        out.push({ number: map[i + 9] || '', type: 'smd', shape: 'rect', x: -11.5, y: mm(-4.46 + i * 1.27), w: 2.0, h: 0.7 });
      }
      for (let i = 0; i < 8; i++) {
        out.push({ number: map[i + 17] || '', type: 'smd', shape: 'rect', x: mm(-9.24 + i * 1.27), y: 7.05, w: 0.7, h: 2.0 });
      }
      return out;
    })(),
  },
  // EBYTE E180-ZG120B (LCSC C518908): 11.5 × 18.0 mm module with 37 castellated pads at 1.00 mm pitch
  // (14 + 9 + 14) and IPEX / Pin 1 external antenna port, from EBYTE E180-ZG120A/B Product Specification
  // p. 10–11 (turned 90° CW so the IPEX / ANT end is on the right, +X, at 0°). Checked 2027-01-02.
  // Active symbol pins: 2=GND ('2'), 5=PA0/TX ('3'), 6=PA1/RX ('4'), 13=VCC ('1'), 14=GND ('2'),
  // 25=SWCLK ('8'), 26=SWDIO ('7'), 30=PF3/LINK LED ('6'), 36=GND ('2'), 37=nRESET ('5').
  'BoardLab:E180-ZG120B': {
    id: 'BoardLab:E180-ZG120B',
    description: 'EBYTE E180-ZG120B 18.0 × 11.5 mm Zigbee 3.0 EFR32 module (37 castellated pads at 1.0 mm pitch, IPEX/ANT port)',
    courtyard_mm: [20.4, 13.8],
    placement_hint: 'At 0° the IPEX antenna connector and Pin 1 RF pad are at the right (+X) end. Put that end near a board edge for the external antenna.',
    pads: (() => {
      const map = { 2: '2', 5: '3', 6: '4', 13: '1', 14: '2', 25: '8', 26: '7', 30: '6', 36: '2', 37: '5' };
      const out = [];
      for (let i = 0; i < 14; i++) {
        out.push({ number: map[i + 1] || '', type: 'smd', shape: 'rect', x: mm(6.7 - i * 1.0), y: -5.75, w: 0.65, h: 1.8 });
      }
      for (let i = 0; i < 9; i++) {
        out.push({ number: map[i + 15] || '', type: 'smd', shape: 'rect', x: -9.0, y: mm(-4.0 + i * 1.0), w: 1.8, h: 0.65 });
      }
      for (let i = 0; i < 14; i++) {
        out.push({ number: map[i + 24] || '', type: 'smd', shape: 'rect', x: mm(-6.3 + i * 1.0), y: 5.75, w: 0.65, h: 1.8 });
      }
      return out;
    })(),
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
  // The eight parts below were checked against manufacturer datasheets, KiCad 10 footprints,
  // and JLCPCB/LCSC stock and price breaks on 2027-01-02.
  {
    id: 'usb_c_6p',
    lcsc: 'C165948',
    mpn: 'TYPE-C-31-M-12',
    manufacturer: 'Korean Hroparts Elec',
    title: 'USB-C 2.0 Receptacle (16-contact SMD + 4 through-hole shell tabs)',
    category: 'usb_connector',
    symbol_id: 'usb_c_6p',
    footprint_id: 'BoardLab:USB_C_Receptacle_HRO_TYPE-C-31-M-12',
    package: 'USB-C 16P SMD',
    jlc_type: 'Extended',
    stock: 137794,
    stock_status: 'in_stock',
    unit_price_usd: 0.1871,
    price_breaks: [
      { qty: 1, unit_usd: 0.1871 },
      { qty: 50, unit_usd: 0.1478 },
      { qty: 150, unit_usd: 0.1285 },
      { qty: 1000, unit_usd: 0.1042 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C165948.html',
    snapshot_date: '2027-01-02',
    specs: { usb_standard: 'USB-C', voltage_v: 5, cc_resistors_required: true },
  },
  {
    id: 'usb_a_4p',
    lcsc: 'C2765195',
    mpn: '48037-2200',
    manufacturer: 'Molex',
    title: 'USB-A 2.0 Male Edge-Mount Plug (4 SMD contacts + 2 shell tabs)',
    category: 'usb_connector',
    symbol_id: 'usb_a_4p',
    footprint_id: 'BoardLab:USB_A_Molex_48037-2200_Horizontal',
    package: 'USB-A Plug SMD',
    jlc_type: 'Extended',
    stock: 6888,
    stock_status: 'in_stock',
    unit_price_usd: 0.9927,
    price_breaks: [
      { qty: 1, unit_usd: 0.9927 },
      { qty: 10, unit_usd: 0.8486 },
      { qty: 30, unit_usd: 0.7748 },
      { qty: 100, unit_usd: 0.7028 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C2765195.html',
    snapshot_date: '2027-01-02',
    specs: { usb_standard: 'USB-A', voltage_v: 5, cc_resistors_required: false },
  },
  {
    id: 'cp2102n',
    lcsc: 'C964632',
    mpn: 'CP2102N-A02-GQFN28R',
    manufacturer: 'Silicon Labs',
    title: 'USB-to-UART Bridge IC (integrated clock, 3 Mbps, QFN-28)',
    category: 'usb_uart',
    symbol_id: 'usb_uart_bridge',
    footprint_id: 'BoardLab:QFN-28-1EP_5x5mm_P0.5mm_EP3.35x3.35mm',
    package: 'QFN-28-EP (5×5 mm)',
    jlc_type: 'Extended',
    stock: 65985,
    stock_status: 'in_stock',
    unit_price_usd: 1.7822,
    price_breaks: [
      { qty: 1, unit_usd: 1.7822 },
      { qty: 10, unit_usd: 1.5529 },
      { qty: 30, unit_usd: 1.3907 },
      { qty: 100, unit_usd: 1.2417 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C964632.html',
    snapshot_date: '2027-01-02',
    specs: {
      baud_max: '3 Mbps',
      crystal_needed: false,
      logic_v: 3.3,
      vbus_note: 'VREGIN (pin 7) ties to VDD (pin 6 / symbol pin 7) in regulator-bypass mode per Silicon Labs Rev. 1.5 Fig. 2.3 so the internal LDO never fights an external 3.3 V regulator. Physical pin 8 (VBUS sense) ties to symbol pin 1; add a 22.1 kΩ / 47.5 kΩ divider on VBUS whenever VDD may be unpowered while VBUS is present.',
    },
  },
  {
    id: 'ch340c',
    lcsc: 'C84681',
    mpn: 'CH340C',
    manufacturer: 'WCH (Jiangsu Qinheng)',
    title: 'Budget USB-to-UART Bridge IC (internal clock, SOP-16)',
    category: 'usb_uart',
    symbol_id: 'usb_uart_bridge',
    footprint_id: 'BoardLab:SOIC-16_3.9x9.9mm_P1.27mm',
    package: 'SOP-16',
    jlc_type: 'Extended',
    stock: 40437,
    stock_status: 'in_stock',
    unit_price_usd: 0.5455,
    price_breaks: [
      { qty: 1, unit_usd: 0.5455 },
      { qty: 10, unit_usd: 0.4554 },
      { qty: 50, unit_usd: 0.3883 },
      { qty: 100, unit_usd: 0.3342 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C84681.html',
    snapshot_date: '2027-01-02',
    specs: {
      baud_max: '2 Mbps',
      crystal_needed: false,
      logic_v: 3.3,
      power_note: 'For 3.3 V UART logic, connect both VCC (pin 16 / symbol pin 1) and V3 (pin 4 / symbol pin 7) to 3.3 V. At 5 V VCC, decouple V3 with 100 nF to GND only (do not tie V3 to an external 3.3 V rail; ERC flags this contention). Physical pin 13 (DTR#) drives symbol pin 8 (nRST).',
    },
  },
  {
    id: 'ap2112k_3v3',
    lcsc: 'C51118',
    mpn: 'AP2112K-3.3TRG1',
    manufacturer: 'Diodes Incorporated',
    title: '3.3V 600 mA Low-Dropout Regulator (SOT-23-5, low noise)',
    category: 'regulator',
    symbol_id: 'ldo_3v3',
    footprint_id: 'BoardLab:SOT-23-5',
    package: 'SOT-23-5',
    jlc_type: 'Extended',
    stock: 15468,
    stock_status: 'in_stock',
    unit_price_usd: 0.1539,
    price_breaks: [
      { qty: 1, unit_usd: 0.1539 },
      { qty: 50, unit_usd: 0.1196 },
      { qty: 150, unit_usd: 0.1029 },
      { qty: 500, unit_usd: 0.088 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C51118.html',
    snapshot_date: '2027-01-02',
    specs: { vout_v: 3.3, current_ma: 600, dropout_mv: 250 },
  },
  {
    id: 'ams1117_3v3',
    lcsc: 'C6186',
    mpn: 'AMS1117-3.3',
    manufacturer: 'Advanced Monolithic Systems',
    title: '3.3V 1 A Linear Regulator (SOT-223, 3-pin, JLCPCB Basic)',
    category: 'regulator',
    symbol_id: 'ldo_3v3_3p',
    footprint_id: 'BoardLab:SOT-223-3_TabPin2',
    package: 'SOT-223',
    jlc_type: 'Basic',
    stock: 694055,
    stock_status: 'in_stock',
    unit_price_usd: 0.2015,
    price_breaks: [
      { qty: 1, unit_usd: 0.2015 },
      { qty: 50, unit_usd: 0.156 },
      { qty: 150, unit_usd: 0.1339 },
      { qty: 500, unit_usd: 0.1141 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C6186.html',
    snapshot_date: '2027-01-02',
    specs: { vout_v: 3.3, current_ma: 1000, dropout_mv: 1100 },
  },
  {
    id: 'zigbee_e18',
    lcsc: 'C97344',
    mpn: 'E18-MS1-PCB',
    manufacturer: 'EBYTE',
    title: 'Zigbee 2.4 GHz Radio Module (CC2530, 23 × 14.1 mm, PCB antenna)',
    category: 'zigbee_radio',
    symbol_id: 'zigbee_module',
    footprint_id: 'BoardLab:E18-MS1-PCB',
    package: 'SMD Module 23×14.1 mm',
    jlc_type: 'Extended',
    stock: 545,
    stock_status: 'in_stock',
    unit_price_usd: 6.5391,
    price_breaks: [
      { qty: 1, unit_usd: 6.5391 },
      { qty: 10, unit_usd: 5.594 },
      { qty: 30, unit_usd: 5.0174 },
      { qty: 100, unit_usd: 4.4899 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C97344.html',
    snapshot_date: '2027-01-02',
    specs: { protocol: 'Zigbee / 802.15.4 (CC2530)', tx_dbm: 4, antenna: 'PCB trace (keepout required)', supply_v: 3.3 },
  },
  {
    id: 'zigbee_efr32',
    lcsc: 'C518908',
    mpn: 'E180-ZG120B',
    manufacturer: 'EBYTE',
    title: 'Zigbee 3.0 Pro Radio Module (EFR32MG1B, 18 × 11.5 mm, IPEX antenna)',
    category: 'zigbee_radio',
    symbol_id: 'zigbee_module',
    footprint_id: 'BoardLab:E180-ZG120B',
    package: 'SMD Module 18×11.5 mm',
    jlc_type: 'Extended',
    stock: 155,
    stock_status: 'in_stock',
    unit_price_usd: 6.7422,
    price_breaks: [
      { qty: 1, unit_usd: 6.7422 },
      { qty: 10, unit_usd: 6.5719 },
    ],
    datasheet_url: 'https://www.lcsc.com/product-detail/C518908.html',
    snapshot_date: '2027-01-02',
    specs: { protocol: 'Zigbee 3.0 / Thread (EFR32MG1B)', tx_dbm: 20, antenna: 'IPEX (u.FL) / Pin 1 external stamp hole', supply_v: 3.3 },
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

/** Pre-t1525 simplified footprint IDs kept only to migrate saved .boardlab.json project files. */
export const LEGACY_FOOTPRINTS = Object.freeze({
  'BoardLab:USB_C_Receptacle_6P_SMD': 'BoardLab:USB_C_Receptacle_HRO_TYPE-C-31-M-12',
  'BoardLab:USB_A_Plug_4P_TH': 'BoardLab:USB_A_Molex_48037-2200_Horizontal',
  'BoardLab:SOT-23-5_LDO_4P': 'BoardLab:SOT-23-5',
  'BoardLab:SOT-223_LDO_4P': 'BoardLab:SOT-223-3_TabPin2',
  'BoardLab:SOIC-8_Bridge_P1.5mm': 'BoardLab:QFN-28-1EP_5x5mm_P0.5mm_EP3.35x3.35mm',
  'BoardLab:Zigbee_Module_8P_AntennaKeepout': 'BoardLab:E18-MS1-PCB',
  'BoardLab:Zigbee_Module_Pro_8P_AntennaKeepout': 'BoardLab:E180-ZG120B',
});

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
