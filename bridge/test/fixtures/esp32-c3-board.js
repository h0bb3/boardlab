// SPDX-License-Identifier: GPL-3.0-only
// A synthetic 30 x 40 mm ESP32-C3 board built from an empty project: the assignment of the
// blind agent runs (t1519). USB-C for power, a 3.3 V regulator, two buttons, an LED, a 1 x 6 header.
import { addSymbol, connectPins, createBlankProject, placeComponents, setNoConnect } from '../../../src/eda/project.js';

export const PARTS = [
  ['U1', 'C2934560'], ['J1', 'usb_c_6p'], ['U2', 'ap2112k_3v3'], ['C1', 'cap_10u'], ['C2', 'cap_10u'], ['C3', 'cap_100n'],
  ['R1', 'res_5k1'], ['R2', 'res_5k1'], ['R3', 'res_10k'], ['R4', 'res_10k'], ['R5', 'res_1k'],
  ['SW1', 'tact_switch_5x5'], ['SW2', 'tact_switch_5x5'], ['D1', 'led_green'], ['J2', 'pin_hdr_1x06'],
];
export const WIRES = [
  { net: 'VBUS', pins: ['J1.1', 'U2.1', 'U2.3', 'C1.1'] },
  { net: 'GND', pins: ['J1.2', 'U2.2', 'C1.2', 'C2.2', 'C3.2', 'R1.2', 'R2.2', 'U1.9', 'U1.19', 'SW1.2', 'SW2.2', 'D1.2', 'J2.6'] },
  { net: '3V3', pins: ['U2.4', 'C2.1', 'C3.1', 'U1.1', 'R3.1', 'R4.1', 'J2.1'] },
  { net: 'CC1', pins: ['J1.5', 'R1.1'] },
  { net: 'CC2', pins: ['J1.6', 'R2.1'] },
  { net: 'EN', pins: ['U1.2', 'R3.2', 'SW1.1'] },
  { net: 'BOOT', pins: ['U1.8', 'R4.2', 'SW2.1'] },
  { net: 'LED', pins: ['U1.10', 'R5.1'] },
  { net: 'LED_A', pins: ['R5.2', 'D1.1'] },
  { net: 'IO4', pins: ['U1.3', 'J2.2'] },
  { net: 'IO5', pins: ['U1.4', 'J2.3'] },
  { net: 'IO6', pins: ['U1.5', 'J2.4'] },
  { net: 'IO7', pins: ['U1.6', 'J2.5'] },
];
export const UNUSED = ['J1.3', 'J1.4', 'U1.7', 'U1.11', 'U1.12', 'U1.13', 'U1.14', 'U1.15', 'U1.16', 'U1.17', 'U1.18'];
// PCB millimetres, Y up: the antenna at the top edge and the USB opening at the bottom edge.
export const PLACEMENTS = [
  { ref: 'U1', at: [15, -11.1] },
  { ref: 'J1', at: [15, -35.4], rotation_deg: 90 },
  { ref: 'J2', at: [2.6, -30.3], rotation_deg: 90 },
  { ref: 'U2', at: [9.5, -25] },
  { ref: 'C1', at: [9.5, -29.5] },
  { ref: 'C2', at: [15.5, -24] },
  { ref: 'C3', at: [2.9, -9.6], rotation_deg: 90 },
  { ref: 'R3', at: [2.9, -14.2], rotation_deg: 90 },
  { ref: 'R4', at: [27.1, -18], rotation_deg: 90 },
  { ref: 'R5', at: [27.1, -9.6], rotation_deg: 90 },
  { ref: 'D1', at: [27.1, -13.8], rotation_deg: 90 },
  { ref: 'SW1', at: [25.4, -25] },
  { ref: 'SW2', at: [25.4, -31.5] },
  { ref: 'R1', at: [7.6, -33.5] },
  { ref: 'R2', at: [7.6, -37] },
];

/** The same design without the tool queue, placed and ready to compile. */
export function esp32Project() {
  let project = createBlankProject({ name: 'ESP32-C3 dev board', width_mm: 30, height_mm: 40 });
  for (const [ref, part] of PARTS) project = addSymbol(project, { ref, part }).project;
  for (const wire of WIRES) project = connectPins(project, wire).project;
  for (const pin of UNUSED) project = setNoConnect(project, { pin }).project;
  return placeComponents(project, { placements: PLACEMENTS }).project;
}
