// SPDX-License-Identifier: GPL-3.0-only
// Route's calculator is local to the panel. It never edits the PCB or the selection.

import { displayPcbText, fmtMm } from '../doc/explain.js';
import { calculateTraceCurrent, netDimensions, traceDimensions } from '../doc/trace-calc.js';

const format = value => String(Number(value.toPrecision(4)));
// Both displayed limits should still pass when copied back into the form.
const limit = roundingMode => new Intl.NumberFormat('en', { maximumSignificantDigits: 4, roundingMode, useGrouping: false });
const minimum = limit('ceil'), maximum = limit('floor');

export function createTraceCurrent(card) {
  const field = id => card.querySelector('#trace-' + id);
  const width = field('width'), length = field('length'), layer = field('layer');
  const current = field('current'), copper = field('copper'), rise = field('rise');
  const ambient = field('ambient'), voltage = field('voltage');
  const source = field('source'), restore = field('restore'), status = field('status');
  const error = field('error'), results = field('results'), note = field('note');
  let selected, dimensions, origin, context;
  let autoOpen = true;
  const empty = { width_mm: '', length_mm: '', layer: 'outer' };
  let manual = empty;

  function fill(values) {
    width.value = values.width_mm;
    length.value = values === dimensions ? Number(values.length_mm.toFixed(4)) : values.length_mm;
    layer.value = values.layer;
    render();
  }

  function render() {
    // Display a readable length but use every bend at full precision until edited.
    const sameLength = dimensions && length.valueAsNumber === Number(dimensions.length_mm.toFixed(4));
    const fromBoard = sameLength && width.valueAsNumber === dimensions.width_mm && layer.value === dimensions.layer;
    restore.hidden = !dimensions || fromBoard;
    source.textContent = fromBoard
      ? `${context}${origin} · min ${fmtMm(dimensions.width_mm, 4)} · ${fmtMm(dimensions.length_mm, 2)}`
      : dimensions || width.value || length.value ? 'Manual dimensions' : origin;
    field('options-label').textContent = `Ambient ${ambient.value || '—'} °C · ${voltage.value ? 'Supply ' + voltage.value + ' V' : 'Add supply voltage'}`;
    let result;
    try {
      result = calculateTraceCurrent({
        width_mm: width.valueAsNumber,
        length_mm: sameLength ? dimensions.length_mm : length.valueAsNumber,
        current_a: current.valueAsNumber, copper_oz: Number(copper.value), layer: layer.value,
        delta_t_c: rise.valueAsNumber, ambient_c: ambient.valueAsNumber,
        voltage_v: voltage.value || voltage.validity.badInput ? voltage.valueAsNumber : undefined,
      });
    } catch (e) {
      status.hidden = results.hidden = true;
      status.textContent = note.textContent = '';
      error.hidden = !dimensions && !width.value && !length.value;
      error.textContent = e.message;
      return;
    }
    error.hidden = !result.extrapolated;
    error.textContent = result.extrapolated ? 'Outside the IPC-2221 chart range. Values are extrapolated.' : '';
    status.hidden = results.hidden = false;
    status.textContent = result.status;
    status.classList.toggle('warn', result.status === 'WARN');
    status.title = result.status === 'WARN' ? 'Target exceeds estimated current capacity' : 'Target is within estimated current capacity';
    field('limit').textContent = result.status === 'WARN' ? 'Max current exceeded' : 'Max current';
    field('max').textContent = `${maximum.format(result.max_current_a)} A`;
    field('min').textContent = `${minimum.format(result.min_width_mm)} mm`;
    field('resistance').textContent = `${format(result.resistance_mohm)} mΩ`;
    const percent = result.voltage_drop_percent;
    field('drop').textContent = `${format(result.voltage_drop_mv)} mV` + (percent === undefined ? '' : ` (${format(percent)}%)`);
    const loss = result.power_loss_mw;
    field('loss').textContent = loss >= 1000 ? `${format(loss / 1000)} W` : `${format(loss)} mW`;
    note.textContent = `DC estimate at ${format(result.temperature_c)} °C · ${result.thickness_um} µm copper.` +
      (fromBoard ? ' All segments in series at minimum width. Vias and pours excluded.' : '') +
      (fromBoard && dimensions.mixed_layers ? ' Mixed layers use the inner rating.' : '');
  }

  card.addEventListener('input', render);
  // Once the user toggles the disclosure, leave it under their control.
  card.querySelector('summary').addEventListener('click', () => { autoOpen = false; });
  restore.addEventListener('click', () => {
    fill(dimensions);
    card.querySelector('summary').focus({ preventScroll: true });
  });

  // Preserve drafts, focus and disclosure state across unrelated store notifications.
  return function update(layers, next, prefix) {
    if (selected === next && (!next || context === prefix)) return;
    if (!selected) manual = { width_mm: width.value, length_mm: length.value, layer: layer.value };
    selected = next;
    context = prefix;
    dimensions = null;
    origin = 'Enter dimensions or select a PCB trace or net.';
    if (selected) {
      const net = displayPcbText(selected.net ?? selected.name);
      if (selected.kind === 'trace') {
        dimensions = traceDimensions(layers, selected);
        origin = `From trace ${net || '#' + selected.id} (${displayPcbText(selected.layer)})`;
      } else {
        dimensions = netDimensions(layers, selected);
        origin = `From net ${net}` + (selected.open_connections ? ` · ${selected.open_connections} open` : '');
      }
      if (dimensions && autoOpen) card.open = true;
      if (!dimensions) origin = `${prefix}${net || 'Selection'} has no routed traces. Enter dimensions.`;
    }
    fill(dimensions || (selected ? empty : manual));
  };
}
