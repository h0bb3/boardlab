// SPDX-License-Identifier: GPL-3.0-only
// Quasi-static outer-layer microstrip over a continuous plane. All dimensions in mm.

export const STACKUPS = {
  fr4: { height_mm: 1.6, er: 4.5 },
  '7628': { height_mm: 0.21, er: 4.6 },
  '3313': { height_mm: 0.10, er: 4.05 },
};

const Z_VACUUM = 376.730313668;
const C_MM_PER_PS = 0.299792458;
const { log, log1p, exp, sqrt, PI } = Math;

// Hammerstad–Jensen. u is width / dielectric height.
// https://qucs.github.io/tech/node75.html, eqs. 11.4–6, 11.15–17 and strip thickness correction.
function airImpedance(u) {
  const f = 6 + (2 * PI - 6) * exp(-((30.666 / u) ** 0.7528));
  return Z_VACUUM / (2 * PI) * log(f / u + Math.hypot(1, 2 / u));
}

function permittivity(u, er) {
  const a = 1 + log((u ** 4 + (u / 52) ** 2) / (u ** 4 + 0.432)) / 49 + log1p((u / 18.1) ** 3) / 18.7;
  const b = 0.564 * ((er - 0.9) / (er + 3)) ** 0.053;
  return (er + 1 + (er - 1) * (1 + 10 / u) ** (-a * b)) / 2;
}

// Kirschning–Jansen static modes, https://qucs.github.io/tech/node77.html, eqs. 11.89–99, 11.118–129.
// The two equivalent strips keep their centre positions, so widening them reduces their effective gap.
function coupled(u, g, er, air, effective) {
  const v = u * (20 + g * g) / (10 + g * g) + g * exp(-g);
  const even = permittivity(v, er);
  const mid = (er + 1) / 2;
  const a = 0.7287 * (effective - mid) * (1 - exp(-0.179 * u));
  const b = 0.747 * er / (0.15 + er);
  const c = b - (b - 0.207) * exp(-0.414 * u);
  const d = 0.593 + 0.694 * exp(-0.562 * u);
  const odd = effective + (mid + a - effective) * exp(-c * g ** d);

  const q1 = 0.8695 * u ** 0.194;
  const q2 = 1 + 0.7519 * g + 0.189 * g ** 2.31;
  const q3 = 0.1975 + (16.6 + (8.4 / g) ** 6) ** -0.387 + log(g ** 10 / (1 + (g / 3.4) ** 10)) / 241;
  const q4 = 2 * q1 / q2 / (exp(-g) * u ** q3 + (2 - exp(-g)) * u ** -q3);
  const q5 = 1.794 + 1.14 * log1p(0.638 / (g + 0.517 * g ** 2.43));
  const q6 = 0.2305 + log(g ** 10 / (1 + (g / 5.8) ** 10)) / 281.3 + log1p(0.598 * g ** 1.154) / 5.1;
  const q7 = (10 + 190 * g ** 2) / (1 + 82.3 * g ** 3);
  const q8 = exp(-6.5 - 0.95 * log(g) - (g / 0.15) ** 5);
  const q9 = log(q7) * (q8 + 1 / 16.5);
  const q10 = q4 - q5 / q2 * u ** (q6 * u ** -q9);
  const modal = (epsilon, q) => air / (sqrt(epsilon) * (1 - air * q / Z_VACUUM));
  const z_odd_ohm = modal(odd, q10);
  return { z_odd_ohm, z_even_ohm: modal(even, q4), z_diff_ohm: 2 * z_odd_ohm, odd };
}

function correction(w, t, er) {
  const delta = t / PI * log1p(4 * Math.E / t * Math.tanh(sqrt(6.517 * w)) ** 2);
  return { delta, widening: delta * (1 + 1 / Math.cosh(sqrt(er - 1))) / 2 };
}

function evaluate(width, { height_mm, er, thickness_um, spacing_mm, mode }) {
  const w = width / height_mm, t = thickness_um / 1000 / height_mm;
  const { delta, widening } = correction(w, t, er);
  const u = w + widening;
  const air = airImpedance(u), effective = permittivity(u, er);
  const z0_ohm = air / sqrt(effective);
  const differential = mode === 'differential';
  const g = differential ? spacing_mm / height_mm - widening : 0;
  const { odd, ...pair } = differential ? coupled(u, g, er, air, effective) : {};
  const effective_er = (odd ?? effective) * (airImpedance(w + delta) / air) ** 2;
  return {
    z0_ohm, ...pair, impedance_ohm: pair.z_diff_ohm ?? z0_ohm,
    effective_er, delay_ps_mm: sqrt(effective_er) / C_MM_PER_PS,
    // Check both actual and equivalent geometry against the coupled-line fit (11.90).
    extrapolated: differential && (w < 0.1 || u > 10 || g < 0.1 || spacing_mm / height_mm > 10),
  };
}

/** Propagation delay in ps/mm of one outer trace over a plane, with the model above. */
export function microstripDelay(width_mm, { height_mm, er } = STACKUPS.fr4) {
  // Below about 0.01 H the delay no longer depends on the width.
  return evaluate(Math.max(width_mm, 0.01 * height_mm), { height_mm, er, thickness_um: 35, mode: 'single' }).delay_ps_mm;
}

/** Copper inside the dielectric, such as an inner trace or a via barrel, has no air around it. */
export const buriedDelay = (er = STACKUPS.fr4.er) => sqrt(er) / C_MM_PER_PS;

function positive(value, label) {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive number.`);
}

function model({ mode = 'single', stackup, height_mm, er, copper_oz = 1, spacing_mm }) {
  if (!['single', 'differential'].includes(mode)) throw new Error('Choose single or differential mode.');
  if (![0.5, 1, 2].includes(copper_oz)) throw new Error('Choose 0.5, 1 or 2 oz copper.');
  if (stackup === undefined) stackup = height_mm === undefined && er === undefined ? 'fr4' : 'custom';
  if (stackup !== 'custom') {
    if (typeof stackup !== 'string' || !Object.hasOwn(STACKUPS, stackup)) throw new Error('Unknown stackup.');
    if (height_mm !== undefined || er !== undefined) throw new Error('Use Custom for a different height or dielectric constant.');
    ({ height_mm, er } = STACKUPS[stackup]);
  }
  positive(height_mm, 'Height to the reference plane (mm)');
  const thickness_um = 35 * copper_oz;
  if (height_mm < thickness_um / 1000 || height_mm > 100) throw new Error('Use a dielectric height from the copper thickness to 100 mm.');
  if (!Number.isFinite(er) || er < 1 || er > 18) throw new Error('Dielectric constant εr must be between 1 and 18.');
  const result = { mode, stackup, height_mm, er, copper_oz, thickness_um };
  if (mode === 'differential') {
    if (spacing_mm === undefined) spacing_mm = 0.2;
    positive(spacing_mm, 'Edge gap (mm)');
    // Keep the equivalent gap positive throughout the width search, including for thick copper.
    const maxWidening = correction(Infinity, thickness_um / 1000 / height_mm, er).widening;
    if (spacing_mm / height_mm < maxWidening + 0.01) throw new Error('Edge gap is too small for this copper thickness and stackup.');
    if (spacing_mm / height_mm > 100) throw new Error('Edge gap exceeds 100 times the dielectric height. Use single-ended mode.');
    result.spacing_mm = spacing_mm;
  } else if (spacing_mm !== undefined) throw new Error('Edge gap only applies to differential mode.');
  return result;
}

// Impedance decreases as W increases. Keep S fixed and never report a clamped endpoint as a solution.
function bisect(target, params) {
  const pair = params.mode === 'differential';
  let lo = params.height_mm * (pair ? 0.1 : 0.01), hi = params.height_mm * (pair ? 10 : 100);
  const impedance = width => evaluate(width, params).impedance_ohm;
  if (target > impedance(lo) || target < impedance(hi)) return null;
  for (let i = 0; i < 52; i++) {
    const mid = (lo + hi) / 2;
    if (impedance(mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export function solveTraceWidth(targetOhm, inputs = {}) {
  positive(targetOhm, 'Target (Ω)');
  return bisect(targetOhm, model(inputs));
}

export function calculateImpedance(inputs) {
  const params = model(inputs);
  const { width_mm, target_ohm = params.mode === 'single' ? 50 : 90 } = inputs;
  positive(width_mm, 'Width (mm)');
  positive(target_ohm, 'Target (Ω)');
  const w = width_mm / params.height_mm;
  const maxRatio = params.mode === 'differential' ? 10 : 100;
  if (w < 0.01 || w > maxRatio) throw new Error(`Width must be 0.01 to ${maxRatio} times the dielectric height.`);
  const result = evaluate(width_mm, params);
  const recommended_width_mm = bisect(target_ohm, params);
  if (recommended_width_mm !== null && evaluate(recommended_width_mm, params).extrapolated) result.extrapolated = true;
  const deviation_percent = 100 * (result.impedance_ohm / target_ohm - 1);
  if (!Number.isFinite(deviation_percent)) throw new Error('Target is outside the calculation range.');
  return {
    ...params, width_mm, target_ohm, ...result, deviation_percent, recommended_width_mm,
    width_deviation_percent: recommended_width_mm === null ? null : 100 * (width_mm / recommended_width_mm - 1),
  };
}

// A tap identifies one cross-section. trackRun puts it first, before any changes of width.
// For a whole net choose the narrowest routed outer trace, never a routing rule or a pad.
export function impedanceSource(inspect, selected) {
  const outer = layer => layer === inspect.layers[0].name || layer === inspect.layers.at(-1).name;
  if (selected.kind === 'trace') {
    const { net, layer, tracks } = selected;
    return { source: 'trace', net, layer, width_mm: tracks[0].width_mm, inner: !outer(layer) };
  }
  const net = inspect.nets.find(n => n.name === selected.name);
  if (!net) throw new Error(`No net named "${selected.name}" on this PCB.`);
  const result = { source: 'net', net: net.name, open_connections: net.open_connections ?? 0 };
  for (const trace of inspect.traces) {
    if (trace.net_id !== net.id || !trace.pts.some(([x, y]) => x !== trace.pts[0][0] || y !== trace.pts[0][1])) continue;
    const layer = inspect.layers[trace.layer].name;
    const inner = !outer(layer);
    if (!result.layer || (result.inner && !inner) || (result.inner === inner && trace.width_mm < result.width_mm)) {
      Object.assign(result, { layer, inner, width_mm: trace.width_mm });
    }
  }
  return result;
}

export function traceImpedanceForBoard(args, current, proposal, stale, { viewMode, view, selection }) {
  const { net, ...inputs } = args;
  const assumption = 'Estimated outer microstrip over a solid plane. Stackup and equal-width pair gap are inputs. Solder mask and nearby copper are excluded.';
  if (inputs.width_mm !== undefined) {
    if (net !== undefined) throw new Error('Use either a net or a manual width.');
    return { target: 'manual', source: 'manual', assumption, ...calculateImpedance(inputs) };
  }
  if (net !== undefined && (typeof net !== 'string' || !net)) throw new Error('Specify an exact PCB net name.');
  if (!current) throw new Error('Supply width_mm or load or compile a PCB.');
  const highlight = viewMode === 'pcb' ? view.highlight_net : '';
  const trace = net === undefined && selection?.kind === 'trace' && selection.net === highlight;
  const name = net ?? highlight;
  if (!trace && !name) throw new Error('Select a PCB trace or net, or supply net or width_mm.');
  const source = impedanceSource((proposal ?? current).inspect, trace ? selection : { name });
  if (!source.layer) throw new Error(`Net "${name}" has no routed traces. Supply width_mm for a manual estimate.`);
  if (source.inner) throw new Error('Inner traces require a stripline model. Select an outer trace or supply width_mm for an outer microstrip.');
  return {
    ...source, target: proposal ? 'proposal' : 'current', revision: current.revision, pcb_stale: !!stale,
    assumption: (trace ? 'Tapped segment. ' : 'Minimum outer trace width. ') + assumption,
    ...calculateImpedance({ ...inputs, width_mm: source.width_mm }),
  };
}
