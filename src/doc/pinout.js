// SPDX-License-Identifier: GPL-3.0-only
// One logical pin per number. A pin can have several physical lands.
import { pinSchematicPosition } from '../eda/erc.js';
import { getSymbol } from '../eda/library.js';
import { compareRef } from './assemble.js';
import { csv, literal } from './csv.js';
import { child, children, footprints } from './kicad.js';

export function pinCategory({ net, name, type }) {
  // A KiCad no_connect pin type describes intent. Keep any real net
  // attached to it visible, even when the file contradicts that intent.
  if (!net || /^unconnected-\(/i.test(net)) return 'NC';
  // Match a whole rail name, never a control signal such as /VPP_ON.
  const rail = net.split('/').at(-1);
  const ground = /^(?:[ADPS]?GND|[AD]?VSS|0V)(?:_?[ADP]|_?IO|_ANA|_DIG)?$/i;
  if (ground.test(rail) || ground.test(name)) return 'Ground';
  const supply = /^(?:[AD]?V(?:CC|DD)(?:[AD]|_?IO)?|VBUS|VBAT|VPP|VIN|VOUT)$/i;
  // Includes 3V3, +3.3VA and the Sonde Xilinx connector's PWR_3,3-5V.
  const voltage = /^(?:PWR_)?[+-]?\d+(?:[.,]\d+)?(?:-\d+(?:[.,]\d+)?)?V\d*[AD]?$/i;
  if (/^power_(in|out)/.test(type) || [rail, name].some(s => supply.test(s) || voltage.test(s))) return 'Power';
  return 'Signal';
}

// The inspection knows physical coordinates but loses KiCad pin functions,
// electrical types and values. Read them only for standalone imports.
function importedMetadata(board) {
  const parts = new Map();
  if (board.inspect.format === 'kicad_pcb' && board.boardBytes) {
    for (const { fp, ref, value } of footprints(board.boardBytes)) {
      const pins = new Map();
      for (const pad of children(fp, 'pad')) {
        if (pad[2] === 'np_thru_hole') continue;
        pins.set(pad[1], {
          name: child(pad, 'pinfunction')?.[1] || '', type: child(pad, 'pintype')?.[1] || '',
          repeated: pins.has(pad[1]),
        });
      }
      parts.set(ref, { value, pins });
    }
  } else {
    for (const c of board.inspect.components) parts.set(c.ref_des, { value: c.footprint });
  }
  return parts;
}

function collectPins(project, board) {
  const parts = new Map();
  function part(ref, value) {
    if (!parts.has(ref)) parts.set(ref, { ref, value: value || '', pins: new Map() });
    return parts.get(ref);
  }
  if (project) {
    const nets = new Map();
    for (const net of project.schematic.nets) for (const key of net.pins) nets.set(key, net.name);
    for (const sym of project.schematic.symbols) {
      const { pins } = part(sym.ref, sym.value);
      for (const pin of getSymbol(sym.symbol_id).pins) {
        const { number, name, type } = pin;
        pins.set(number, {
          number, name, type, net: nets.get(`${sym.ref}.${number}`) || '',
          location: pinSchematicPosition(sym, pin), pads: [],
        });
      }
    }
  }
  if (board) {
    const { inspect } = board;
    const metadata = project ? null : importedMetadata(board);
    const nets = new Map(inspect.nets.map(n => [n.id, n.name]));
    for (const pad of inspect.pads) {
      const { comp_ref: ref, pin_name: number } = pad;
      if (!ref || !number) continue;
      const meta = metadata?.get(ref);
      const { pins } = part(ref, meta?.value);
      if (!pins.has(number)) {
        const net = nets.get(pad.net_id) || '';
        const { name = '', type = '' } = meta?.pins?.get(number) || {};
        // E.g. the two unassigned mounting bolts on PIC Programmer J1.
        if (number === '0' && !net && !name && !type && meta?.pins?.get(number)?.repeated) continue;
        pins.set(number, { number, name, type, net, pads: [] });
      }
      pins.get(number).pads.push({
        id: pad.id, point_mm: [pad.x_mm, pad.y_mm],
        layers: pad.layers.map(i => inspect.layers[i].name),
      });
    }
  }
  // Put peers with diagrams first, then include smaller parts in the
  // net index so signals ending at passives still show their destination.
  return [...parts.values()]
    .sort((a, b) => (a.pins.size < 3) - (b.pins.size < 3) || compareRef(a.ref, b.ref))
    .map(({ ref, value, pins }) => ({
      ref, value, pins: [...pins.values()].sort((a, b) => compareRef(a.number, b.number)),
    }));
}

/** View and MCP share this snapshot. Never join a new schematic to old pads. */
export function inspectPinout(rev, proposal, { ref } = {}) {
  if (!rev) throw new Error('Open a schematic or PCB to inspect its pinout.');
  const { project, revision } = rev;
  const stale = Boolean(rev.board && project?.stale?.pcb);
  const board = stale ? null : proposal ?? rev.board;
  const target = !board ? 'schematic' : proposal ? 'proposal' : 'current';
  const all = collectPins(project, board);
  const components = all.filter(c => c.pins.length >= 3 && (ref === undefined || c.ref === ref));
  if (!components.length && ref !== undefined) throw new Error('No component with that reference and at least three pins.');
  // Index once per net, including peers outside a requested reference.
  const groups = new Map();
  for (const c of all) {
    for (const pin of c.pins) {
      pin.category = pinCategory(pin);
      if (pin.category === 'NC') {
        pin.net = 'NC';
        continue;
      }
      if (!groups.has(pin.net)) groups.set(pin.net, { pins: [], category: 'Signal' });
      const group = groups.get(pin.net);
      group.pins.push(`${c.ref}.${pin.number}`);
      // A passive connector can share a custom-named supply with a power pin.
      if (pin.category === 'Ground' || group.category === 'Signal') group.category = pin.category;
    }
  }
  const shared = new Map();
  for (const c of components) {
    for (const pin of c.pins) {
      if (pin.category === 'NC') continue;
      const group = groups.get(pin.net);
      pin.category = group.category;
      if (group.pins.length > 1) shared.set(pin.net, { net: pin.net, pins: group.pins });
    }
  }
  return {
    board: project?.meta.name ?? board.filename.split(/[/\\]/).pop().replace(/\.(kicad_pcb|dsn)$/i, ''),
    revision, target, pcb_stale: stale, components, shared_nets: [...shared.values()],
  };
}

/** The full sheet, one row per physical pad or unplaced logical pin. */
export function pinoutCsv(sheet) {
  const rows = [['ref', 'value', 'pin', 'name', 'type', 'net', 'category', 'layers', 'x_mm', 'y_mm']];
  for (const c of sheet.components) {
    for (const p of c.pins) {
      const fields = [c.ref, c.value, p.number, p.name, p.type, p.net, p.category].map(literal);
      if (!p.pads.length) rows.push([...fields, '', '', '']);
      for (const pad of p.pads) rows.push([...fields, literal(pad.layers.join(' ')), ...pad.point_mm]);
    }
  }
  return csv(rows);
}
