// SPDX-License-Identifier: GPL-3.0-only
// Only the selected width comes from the PCB. What-if values stay local to this disclosure.

import { displayPcbText } from '../doc/explain.js';
import { calculateImpedance, impedanceSource, STACKUPS } from '../doc/impedance.js';

const ohms = value => `${value.toFixed(1)} Ω`;
const percent = value => value === null ? '—' : `${value >= 0.05 ? '+' : ''}${Number(value.toFixed(1))}%`;

export function createImpedance(card) {
  const field = id => card.querySelector('#impedance-' + id);
  const width = field('width'), gap = field('gap'), target = field('target'), copper = field('copper');
  const stackup = field('stackup'), height = field('height'), er = field('er');
  const restore = field('restore'), source = field('source'), error = field('error'), results = field('results');
  const modes = card.querySelectorAll('[data-mode-z]'), presets = card.querySelectorAll('[data-ohm]');
  const targets = { single: '50', differential: '90' };
  let mode = 'single', manual = width.value, usingBoard = false;
  let selected, context, dimensions, origin;

  function render() {
    const pair = mode === 'differential';
    for (const button of modes) button.setAttribute('aria-pressed', String(mode === button.dataset.modeZ));
    for (const button of presets) {
      const match = Number(button.dataset.ohm) === target.valueAsNumber && pair === (button.dataset.ohm !== '50');
      button.setAttribute('aria-pressed', String(match));
    }
    field('strips').setAttribute('d', pair ? 'M11 1h16v4H11zM37 1h16v4H37z' : 'M20 1h24v4H20z');
    gap.parentElement.hidden = !pair;
    field('geometry').classList.toggle('trace-fields', pair);
    field('modes').hidden = !pair;
    restore.hidden = usingBoard || !dimensions?.layer;
    if (usingBoard) source.textContent = origin;
    else if (!dimensions) source.textContent = 'Manual width · Tap a PCB trace or choose a net.';
    else source.textContent = dimensions.layer ? 'Manual width' : `${origin} has no routed traces. Manual width.`;
    const preset = STACKUPS[stackup.value];
    field('custom').hidden = !!preset;
    field('stack').hidden = !preset;
    if (preset) {
      field('stack').textContent = `Height to plane ${preset.height_mm} mm · εr ${preset.er} · ${35 * Number(copper.value)} µm copper`;
    }
    field('note').textContent = (pair ? 'Equal widths and fixed edge gap. Delay and εeff use odd mode. ' : '') +
      'Outer microstrip over a solid plane, without solder mask. Confirm the stackup with your fabricator.';
    let r;
    try {
      if (usingBoard && dimensions.inner) throw new Error('Inner layer. Enter a manual width to model an outer trace.');
      r = calculateImpedance({
        mode, width_mm: width.valueAsNumber, target_ohm: target.valueAsNumber,
        stackup: stackup.value, copper_oz: Number(copper.value),
        ...(preset ? {} : { height_mm: height.valueAsNumber, er: er.valueAsNumber }),
        ...(pair ? { spacing_mm: gap.valueAsNumber } : {}),
      });
    } catch (e) {
      results.hidden = true;
      error.hidden = false;
      error.textContent = e.message;
      return;
    }
    results.hidden = false;
    error.textContent = r.recommended_width_mm === null ? 'Target is outside the width solver’s range.'
      : r.extrapolated ? 'Pair dimensions are outside the model’s usual range. Results are extrapolated.' : '';
    error.hidden = !error.textContent;
    field('label').textContent = pair ? 'diff' : '0';
    field('value').textContent = ohms(r.impedance_ohm);
    field('deviation').textContent = percent(r.deviation_percent);
    field('recommended').textContent = r.recommended_width_mm === null ? '—' : `${Number(r.recommended_width_mm.toPrecision(4))} mm`;
    field('width-error').textContent = percent(r.width_deviation_percent);
    field('effective').textContent = r.effective_er.toFixed(3);
    field('delay').textContent = `${r.delay_ps_mm.toFixed(2)} ps/mm`;
    if (pair) {
      field('single').textContent = ohms(r.z0_ohm);
      field('odd').textContent = ohms(r.z_odd_ohm);
      field('even').textContent = ohms(r.z_even_ohm);
    }
  }

  function changeMode(next, value = targets[next]) {
    targets[mode] = target.value;
    mode = next;
    target.value = value;
    render();
  }

  for (const button of modes) button.addEventListener('click', () => {
    if (button.dataset.modeZ !== mode) changeMode(button.dataset.modeZ);
  });
  for (const button of presets) button.addEventListener('click', () => {
    const value = button.dataset.ohm;
    changeMode(value === '50' ? 'single' : 'differential', value);
  });
  let previous = stackup.value;
  card.addEventListener('input', event => {
    if (event.target === width) {
      usingBoard = false;
      manual = width.value;
    }
    if (event.target === stackup) {
      if (stackup.value === 'custom' && STACKUPS[previous] && !height.value && !er.value) {
        height.value = STACKUPS[previous].height_mm;
        er.value = STACKUPS[previous].er;
      }
      previous = stackup.value;
    }
    render();
  });
  card.addEventListener('toggle', () => {
    if (card.open) card.scrollIntoView({ block: 'start' });
  });
  restore.addEventListener('click', () => {
    usingBoard = true;
    width.value = dimensions.width_mm;
    render();
    width.focus({ preventScroll: true });
  });

  // Preserve drafts and focus on unrelated store notifications, even during a preview.
  return function update(inspect, next, prefix) {
    if (selected === next && context === prefix) return;
    selected = next;
    context = prefix;
    dimensions = next ? impedanceSource(inspect, next) : null;
    usingBoard = !!dimensions?.layer;
    if (dimensions) {
      const net = displayPcbText(dimensions.net || '#' + next.id);
      const what = dimensions.source === 'trace' ? 'Trace' : 'Net';
      origin = `${prefix}${what} ${net}`;
      if (usingBoard) origin += ` · ${displayPcbText(dimensions.layer)}` + (what === 'Net' && !dimensions.inner ? ' · min outer width' : '');
    }
    width.value = usingBoard ? dimensions.width_mm : manual;
    render();
  };
}
