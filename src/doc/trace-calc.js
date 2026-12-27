// SPDX-License-Identifier: GPL-3.0-only
// IPC-2221 conductor chart fit. Dimensions are in mm except the cross-section in square mils.

import { trackLength } from './geometry.js';
import { summarizeNets } from './nets.js';

const MM_PER_MIL = 0.0254;
const UM_PER_OZ = 35;
// International Annealed Copper Standard at 20 °C (NBS Handbook 100, §1.2).
const RHO_20 = 1 / 58; // Ω·mm²/m
const ALPHA_20 = 0.00393;

function positive(value, label) {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive number.`);
}

/** One uniform conductor, evaluated at the allowed temperature rise. */
export function calculateTraceCurrent({
  width_mm, length_mm, current_a, copper_oz = 1, layer = 'outer',
  delta_t_c = 10, ambient_c = 25, voltage_v,
}) {
  positive(width_mm, 'Width (mm)');
  positive(length_mm, 'Length (mm)');
  positive(current_a, 'Target current (A)');
  positive(delta_t_c, 'Temperature rise (°C)');
  if (voltage_v !== undefined) positive(voltage_v, 'Supply voltage (V)');
  if (!Number.isFinite(ambient_c)) throw new Error('Enter an ambient temperature in °C.');
  if (ambient_c <= 20 - 1 / ALPHA_20) throw new Error('Ambient temperature is too low for the copper resistance model.');
  if (![0.5, 1, 2].includes(copper_oz)) throw new Error('Choose 0.5, 1 or 2 oz copper.');
  if (!['outer', 'inner'].includes(layer)) throw new Error('Choose an outer or inner layer.');

  const thickness_um = UM_PER_OZ * copper_oz;
  const thickness = thickness_um / 1000;
  const area = width_mm * thickness;
  const factor = (layer === 'outer' ? 0.048 : 0.024) * delta_t_c ** 0.44;
  const max_current_a = factor * (area / MM_PER_MIL ** 2) ** 0.725;
  const min_width_mm = (current_a / factor) ** (1 / 0.725) * MM_PER_MIL ** 2 / thickness;
  const temperature_c = ambient_c + delta_t_c;
  // Length in mm cancels the factor of 1000 from Ω to mΩ.
  const resistance_mohm = RHO_20 * (1 + ALPHA_20 * (temperature_c - 20)) * length_mm / area;
  const voltage_drop_mv = resistance_mohm * current_a;
  const values = {
    max_current_a, min_width_mm, resistance_mohm, voltage_drop_mv,
    power_loss_mw: voltage_drop_mv * current_a,
  };
  if (voltage_v !== undefined) values.voltage_drop_percent = voltage_drop_mv / (10 * voltage_v);
  if (Object.values(values).some(v => !Number.isFinite(v) || v <= 0)) {
    throw new Error('The input values are outside the calculation range.');
  }
  // Flag extrapolated values separately from the width comparison. See KiCad's Track Width calculator.
  const chartAmps = layer === 'inner' ? 17.5 : 35;
  const extrapolated = Math.max(width_mm, min_width_mm) > 400 * MM_PER_MIL ||
    Math.max(current_a, max_current_a) > chartAmps || delta_t_c < 10 || delta_t_c > 100;
  return {
    width_mm, length_mm, current_a, copper_oz, thickness_um, layer, delta_t_c, ambient_c, temperature_c,
    ...(voltage_v === undefined ? {} : { voltage_v }),
    ...values, extrapolated, status: current_a <= max_current_a ? 'PASS' : 'WARN',
  };
}

// Use physical stack order, including for DSN boards with custom layer names.
function isOuter(layers, name) {
  return name === layers[0].name || name === layers.at(-1).name;
}

/** Use the entire run highlighted by a 2D tap, including bends and changes of width. */
export function traceDimensions(layers, selection) {
  let length_mm = 0, width_mm = Infinity;
  for (const track of selection.tracks) {
    const length = trackLength(track);
    if (!length) continue;
    length_mm += length;
    width_mm = Math.min(width_mm, track.width_mm);
  }
  if (!length_mm) return null;
  return { width_mm, length_mm, layer: isOuter(layers, selection.layer) ? 'outer' : 'inner' };
}

/** Model the sum of all routed branches as one conductor at the narrowest width. */
export function netDimensions(layers, net) {
  if (!net.length_mm) return null;
  const names = Object.keys(net.length_by_layer_mm).filter(name => net.length_by_layer_mm[name] > 0);
  const inner = names.some(name => !isOuter(layers, name));
  return {
    width_mm: net.min_width_mm, length_mm: net.length_mm, layer: inner ? 'inner' : 'outer',
    mixed_layers: inner && names.some(name => isOuter(layers, name)),
  };
}

/** Both MCP queues read the same active inspection as Route. Manual input needs no board. */
export function traceCurrentForBoard(args, current, proposal, stale) {
  const { net, ...inputs } = args;
  if (net === undefined) return { target: 'manual', ...calculateTraceCurrent(inputs) };
  if (typeof net !== 'string' || !net) throw new Error('Specify an exact PCB net name.');
  if (['width_mm', 'length_mm', 'layer'].some(key => key in inputs)) {
    throw new Error('Use either a net or manual dimensions and layer.');
  }
  if (!current) throw new Error('Load or compile a PCB before choosing a net.');
  const { inspect } = proposal ?? current;
  const row = summarizeNets(inspect).find(n => n.name === net);
  if (!row) throw new Error(`No net named "${net}" on this PCB.`);
  const dimensions = netDimensions(inspect.layers, row);
  if (!dimensions) throw new Error(`Net "${net}" has no routed traces. Supply manual dimensions instead.`);
  return {
    net, target: proposal ? 'proposal' : 'current', revision: current.revision, pcb_stale: !!stale,
    open_connections: row.open_connections, mixed_layers: dimensions.mixed_layers,
    assumption: 'All routed traces in series at minimum width. Any inner copper uses the inner rating. Vias, pours and current sharing are excluded.',
    ...calculateTraceCurrent({ ...inputs, ...dimensions }),
  };
}
