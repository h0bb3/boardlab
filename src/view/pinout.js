// SPDX-License-Identifier: GPL-3.0-only
// Local controls for Parts → Pinout. Only locating a pin changes the viewer.
import { displayPcbText } from '../doc/explain.js';
import { inspectPinout, pinoutCsv } from '../doc/pinout.js';
import { pinFunction, pinoutSvg } from '../doc/pinout-svg.js';
import { fileSlug } from '../doc/project-file.js';

export function createPinout({ locate, download }) {
  const panel = document.getElementById('tab-parts');
  const select = document.getElementById('pinout-ref');
  const diagram = document.getElementById('pinout-map');
  const table = document.querySelector('#pinout-table tbody');
  const hint = document.getElementById('pinout-hint');
  let root, revision, preview, sheet, component, selection;
  let groups, endpoints;

  function button(text, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mono';
    btn.textContent = displayPcbText(text);
    btn.setAttribute('aria-label', displayPcbText(label));
    return btn;
  }

  function addRow(pin, index, pad) {
    const row = table.insertRow();
    row.dataset.pin = index;
    if (pad) row.dataset.pad = pad.id;
    const key = `${component.ref}.${pin.number}`;
    const number = button(pin.number, `Locate ${key} · ${pin.net}`);
    number.dataset.category = pin.category;
    row.insertCell().append(number);
    const description = row.insertCell();
    const net = document.createElement('strong');
    net.textContent = displayPcbText(pin.net);
    description.append(net);
    const position = pad && `${pad.layers.join(' / ')} · ${pad.point_mm.join(', ')} mm`;
    for (const text of [pinFunction(pin), position]) {
      if (!text) continue;
      const line = document.createElement('div');
      line.textContent = displayPcbText(text);
      description.append(line);
    }
    const others = row.insertCell();
    const peers = pin.category !== 'NC' && groups.get(pin.net);
    if (peers) {
      // Only expand a long rail on demand. A board can have hundreds of
      // ground pins, each sharing the same list.
      const addPeer = (container, peer) => {
        // Two-terminal parts have no diagram. Still show their pin numbers.
        if (!endpoints.has(peer)) {
          const label = document.createElement('span');
          label.textContent = displayPcbText(peer);
          label.className = 'mono';
          container.append(label);
          return;
        }
        const link = button(peer, `Go to ${peer} on ${pin.net}`);
        link.addEventListener('click', () => {
          const { part, pin } = endpoints.get(peer);
          showComponent(part);
          locate(part, pin, pin.pads[0]);
          panel.scrollTop = 0;
          const active = diagram.querySelector('[aria-pressed="true"]');
          active?.focus({ preventScroll: true });
          active?.scrollIntoView({ block: 'nearest' });
        });
        container.append(link);
      };
      let shown = 0;
      for (const peer of peers) {
        if (peer === key) continue;
        addPeer(others, peer);
        if (++shown === 2) break;
      }
      if (peers.length > 3) {
        const more = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = `+${peers.length - 3} more`;
        more.append(summary);
        more.addEventListener('toggle', () => {
          if (more.open && more.childElementCount === 1) {
            for (const peer of peers.filter(p => p !== key).slice(2)) addPeer(more, peer);
          }
        });
        others.append(more);
      }
    } else others.textContent = '—';
    row.addEventListener('click', e => {
      if (!e.target.closest('details, td:last-child button, td:last-child span')) locate(component, pin, pad);
    });
  }

  function highlight() {
    const ref = selection?.component ?? selection?.ref;
    for (const scope of [diagram, table]) {
      for (const item of scope.querySelectorAll('[data-pin]')) {
        const pin = component.pins[item.dataset.pin];
        const match = ref === component.ref && selection.pin === pin.number &&
          (scope === diagram || selection.kind !== 'pad' || item.dataset.pad === String(selection.id));
        if (scope === diagram) item.setAttribute('aria-pressed', String(match));
        else item.querySelector('button').setAttribute('aria-pressed', String(match));
      }
    }
  }

  function showComponent(part) {
    component = part;
    select.value = part.ref;
    document.getElementById('pinout-count').textContent = `${part.pins.length} pins`;
    diagram.innerHTML = pinoutSvg(sheet, part, { interactive: true });
    table.replaceChildren();
    part.pins.forEach((pin, index) => {
      if (!pin.pads.length) addRow(pin, index);
      for (const pad of pin.pads) addRow(pin, index, pad);
    });
    document.getElementById('pinout-scope').textContent =
      `SVG covers ${displayPcbText(part.ref)}. CSV includes every component with 3+ pins.` +
      (sheet.target === 'schematic' ? '' : ' Pad coordinates are in mm, Y up.');
    highlight();
  }

  select.addEventListener('change', () => showComponent(sheet.components[select.selectedIndex]));
  function activate(event) {
    const target = event.target.closest('[data-pin]');
    if (!target) return;
    event.preventDefault();
    const pin = component.pins[target.dataset.pin];
    locate(component, pin, pin.pads[0]);
  }
  diagram.addEventListener('click', activate);
  diagram.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') activate(e);
  });
  document.getElementById('dl-pinout-svg').addEventListener('click', () => {
    download(`${fileSlug(sheet.board)}-${fileSlug(component.ref)}-pinout.svg`, pinoutSvg(sheet, component), 'image/svg+xml');
  });
  document.getElementById('dl-pinout-csv').addEventListener('click', () => {
    download(`${fileSlug(sheet.board)}-pinout.csv`, pinoutCsv(sheet), 'text/csv');
  });

  // Preserve scroll, disclosures and keyboard focus across store notifications.
  return function update(rev, state) {
    const changed = selection !== state.selection;
    selection = state.selection;
    if (revision !== rev || preview !== state.proposal) {
      const wanted = root === state.history[0] ? select.value : selection?.ref ?? selection?.component;
      root = state.history[0];
      revision = rev;
      preview = state.proposal;
      sheet = inspectPinout(rev, preview);
      groups = new Map(sheet.shared_nets.map(g => [g.net, g.pins]));
      endpoints = new Map();
      select.replaceChildren();
      for (const part of sheet.components) {
        select.add(new Option(displayPcbText([part.ref, part.value].filter(Boolean).join(' · ')), part.ref));
        for (const pin of part.pins) endpoints.set(`${part.ref}.${pin.number}`, { part, pin });
      }
      const empty = !sheet.components.length;
      document.getElementById('pinout-empty').hidden = !empty;
      document.getElementById('pinout-sheet').hidden = empty;
      document.getElementById('pinout-stale').hidden = !sheet.pcb_stale;
      if (!empty) showComponent(sheet.components.find(c => c.ref === wanted) ?? sheet.components[0]);
    } else if (changed && sheet.components.length) highlight();
    const where = state.viewMode !== 'pcb' || sheet.target === 'schematic' ? 'schematic'
      : sheet.target === 'proposal' ? 'PCB preview' : 'PCB';
    const text = `Logical pin order · Select a pin to locate it on the ${where}.`;
    if (hint.textContent !== text) hint.textContent = text;
  };
}
