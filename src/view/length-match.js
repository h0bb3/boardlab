// SPDX-License-Identifier: GPL-3.0-only
// Route → Length match. Tolerance, vias and the user's own nets are view state, so neither the
// project, its history nor MCP previews change. The app keeps which group is lit on the PCB.

import { displayPcbText } from '../doc/explain.js';
import { customGroup, lengthMatchCsv, matchGroup, measureLengths, viaLength } from '../doc/length-match.js';
import { searchNets } from '../doc/nets.js';

const STATUS = { pass: 'Pass', warn: 'Warn', unknown: 'Incomplete' };
const PROBLEM = { open: 'Open connections', pour: 'Copper pour', unrouted: 'Not routed' };
const mm = value => `${value.toFixed(2)} mm`;
const signed = (value, digits, unit) => {
  const text = Math.abs(value).toFixed(digits);
  return `${Number(text) === 0 ? '' : value < 0 ? '−' : '+'}${text} ${unit}`;
};

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function createLengthMatch(card, { onToggle, onChange, onClear, onCsv }) {
  const field = id => card.querySelector('#length-' + id);
  const tolerance = field('tolerance'), vias = field('vias'), search = field('search');
  const presets = card.querySelectorAll('[data-tolerance]');
  const picked = new Set();
  let root, inspect, bytes, measured = null, groups = [], overlay = null, selected = '', dirty = true;
  let allowed = tolerance.valueAsNumber; // The last valid tolerance, while a new one is being typed.

  function matches() {
    const options = { tolerance_mm: allowed, include_vias: vias.checked };
    const own = [...picked].filter(net => measured.nets.has(net));
    return [...measured.groups, ...(own.length > 1 ? [customGroup(own)] : [])].map(g => matchGroup(measured, g, options));
  }

  function row(net, longest, equal) {
    const li = element('li', `length-net ${net.role}`);
    const name = element('span', 'length-name');
    name.append(element('i', 'length-swatch'), element('span', 'mono', displayPcbText(net.net)));
    const tag = PROBLEM[net.problem] || { longest: equal ? 'Reference' : 'Longest', shortest: 'Shortest' }[net.role];
    if (tag) name.append(element('small', '', tag));
    const bar = element('span', 'length-bar');
    bar.append(element('i'));
    bar.firstChild.style.width = `${longest ? 100 * net.length_mm / longest : 0}%`;
    const facts = [`${net.via_count} via${net.via_count === 1 ? '' : 's'}`];
    if (net.delta_mm !== null && net.role !== 'longest') {
      facts.unshift(`Δ ${signed(net.delta_mm, 2, 'mm')}`, `Δ ${signed(net.delta_ps, 1, 'ps')}`);
    }
    if (net.pad_count > 2) facts.push(`${net.pad_count} pads`);
    li.append(name, element('strong', '', mm(net.length_mm)), bar, element('span', 'length-facts', facts.join(' · ')));
    return li;
  }

  function section(group) {
    const box = element('section', `length-group ${group.status}`);
    box.dataset.lengthGroup = group.id;
    const head = element('button', 'length-head');
    head.type = 'button';
    const kind = { pair: 'Differential pair', bus: 'Bus', custom: 'Custom' }[group.type];
    const result = group.delta_mm === null ? `${kind} · Needs two routed nets`
      : `${kind} · Δ ${mm(group.delta_mm)} · about ${group.skew_ps.toFixed(1)} ps skew`;
    head.append(element('span', 'mono', group.name), element('span', 'length-pill', STATUS[group.status]), element('span', 'length-result', result));
    const list = element('ul');
    list.setAttribute('aria-label', `Nets in ${group.name}`);
    const longest = Math.max(...group.nets.map(n => n.length_mm));
    list.append(...group.nets.map(net => row(net, longest, !group.nets.some(n => n.role === 'shortest'))));
    box.append(head, list);
    return box;
  }

  function renderPicker() {
    const nets = measured ? searchNets([...measured.nets.values()], search.value, 'name') : [];
    field('picks').replaceChildren(...nets.map(net => {
      const label = element('label');
      const box = element('input');
      box.type = 'checkbox';
      box.value = net.name;
      box.checked = picked.has(net.name);
      label.append(box, element('span', 'mono', displayPcbText(net.name)), element('small'));
      return label;
    }));
    field('no-match').hidden = !!nets.length;
    showPickLengths();
    countPicks();
  }

  function showPickLengths() {
    for (const label of field('picks').children) {
      const net = measured.nets.get(label.firstChild.value);
      label.lastChild.textContent = mm(net.length_mm + viaLength(measured, net, vias.checked));
    }
  }

  function countPicks() {
    const count = measured ? [...picked].filter(net => measured.nets.has(net)).length : 0;
    field('picked').textContent = count ? `${count} selected${count === 1 ? ' · choose one more' : ''}` : '';
    field('unpick').hidden = !count;
  }

  function render() {
    dirty = false;
    const valid = tolerance.checkValidity() && tolerance.valueAsNumber > 0;
    if (valid) allowed = tolerance.valueAsNumber;
    groups = measured ? matches() : [];
    for (const button of presets) button.setAttribute('aria-pressed', String(Number(button.dataset.tolerance) === tolerance.valueAsNumber));
    field('error').hidden = valid;
    const holder = field('groups');
    holder.hidden = !valid;
    const focused = holder.contains(document.activeElement) && document.activeElement.parentElement.dataset.lengthGroup;
    holder.replaceChildren(...groups.map(section));
    if (focused) [...holder.children].find(el => el.dataset.lengthGroup === focused)?.firstChild.focus({ preventScroll: true });
    field('empty').hidden = !valid || !!groups.length;
    field('csv').disabled = !valid || !groups.length;
    const count = status => groups.filter(g => g.status === status).length;
    const [warn, unknown] = [count('warn'), count('unknown')];
    const pill = field('status');
    pill.hidden = !valid || !groups.length;
    pill.className = warn ? 'warn' : unknown ? 'unknown' : 'pass';
    pill.textContent = warn ? `${warn} of ${groups.length} to review` : unknown ? `${unknown} incomplete` : 'Pass';
    if (measured) {
      showPickLengths();
      const { board_thickness_mm: height, thickness_source: from } = measured;
      field('via-size').textContent = `Add ${height} mm per via${from === 'assumed' ? ' (assumed board thickness)' : ''}`;
    }
  }

  // The canvases compare the overlay by identity, so build it only when something changed.
  function makeOverlay(id) {
    const group = groups.find(g => g.id === id);
    if (!group) return null;
    const ids = new Map(inspect.nets.map(n => [n.name, n.id]));
    const roles = new Map(group.nets.map(n => [ids.get(n.net), n.role]));
    const boxes = group.nets.map(n => n.bounds_mm).filter(Boolean);
    const bounds_mm = boxes.length ? [0, 1, 2, 3].map(i => Math[i < 2 ? 'min' : 'max'](...boxes.map(b => b[i]))) : null;
    const difference = group.delta_mm === null ? '' : ` · Δ ${mm(group.delta_mm)}`;
    return {
      groupId: id, group, roles, bounds_mm,
      names: group.nets.map(n => n.net),
      focus: bounds_mm && {
        x_mm: (bounds_mm[0] + bounds_mm[2]) / 2, y_mm: (bounds_mm[1] + bounds_mm[3]) / 2,
        span_mm: Math.max(8, 1.3 * Math.max(bounds_mm[2] - bounds_mm[0], bounds_mm[3] - bounds_mm[1])),
      },
      label: `${group.name}${difference}${field('error').hidden ? ` · ${STATUS[group.status]}` : ''}`,
    };
  }

  function changed() {
    dirty = true;
    onChange();
  }

  tolerance.addEventListener('input', changed);
  vias.addEventListener('change', changed);
  for (const button of presets) button.addEventListener('click', () => {
    tolerance.value = button.dataset.tolerance;
    changed();
  });
  search.addEventListener('input', renderPicker);
  field('picks').addEventListener('change', event => {
    if (event.target.checked) picked.add(event.target.value);
    else picked.delete(event.target.value);
    countPicks();
    changed();
  });
  field('unpick').addEventListener('click', () => {
    picked.clear();
    renderPicker();
    search.focus({ preventScroll: true });
    changed();
  });
  card.addEventListener('toggle', () => {
    if (card.open) card.scrollIntoView({ block: 'start' });
  });
  field('groups').addEventListener('click', event => {
    const id = event.target.closest('[data-length-group]')?.dataset.lengthGroup;
    if (!id) return;
    const { nets } = groups.find(g => g.id === id);
    const ids = new Set(nets.map(n => inspect.nets.find(net => net.name === n.net).id));
    // Through holes show on their own. Everything else needs its layer to be on.
    const traces = inspect.traces.filter(t => ids.has(t.net_id));
    onToggle(id, new Set([
      ...traces.map(t => t.layer),
      ...inspect.pads.filter(p => p.is_smd && ids.has(p.net_id)).flatMap(p => p.layers),
    ]), !traces.length);
  });
  field('clear').addEventListener('click', event => {
    // The button disappears. Leave keyboard focus on the group.
    if (event.currentTarget.matches(':focus-visible')) {
      (field('groups').hidden ? tolerance : field('groups').querySelector('[aria-pressed="true"]'))?.focus();
    }
    onClear();
  });
  field('csv').addEventListener('click', () => {
    onCsv(lengthMatchCsv(groups, { tolerance_mm: tolerance.valueAsNumber, include_vias: vias.checked }));
  });

  /** Returns what to light on the PCB, or null when the group no longer exists. */
  return function update({ board, project, wanted, prefix }) {
    if (root !== project) {
      root = project;
      picked.clear();
      search.value = '';
    }
    if (inspect !== board?.inspect || bytes !== board?.boardBytes) {
      inspect = board?.inspect;
      bytes = board?.boardBytes;
      measured = board ? measureLengths(board) : null;
      renderPicker();
      dirty = true;
    }
    card.hidden = !board;
    const redraw = dirty;
    if (redraw) render();
    if (redraw || wanted !== selected) {
      const members = o => o?.group.nets.map(n => n.net).sort().join('\n');
      const before = overlay;
      overlay = wanted ? makeOverlay(wanted) : null;
      // Rerouting or a new tolerance keeps the camera. Choosing a group or adding a net moves it.
      if (overlay && before?.groupId === wanted && members(before) === members(overlay)) overlay.focus = before.focus;
      selected = wanted;
      for (const box of field('groups').children) {
        const on = box.dataset.lengthGroup === overlay?.groupId;
        box.classList.toggle('selected', on);
        box.firstChild.setAttribute('aria-pressed', String(on));
      }
      field('clear').hidden = !overlay;
    }
    const source = `${prefix}Select a group to light all its nets on the PCB.`;
    if (field('source').textContent !== source) field('source').textContent = source;
    return overlay;
  };
}
