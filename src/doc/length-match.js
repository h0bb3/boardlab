// SPDX-License-Identifier: GPL-3.0-only
// Length and skew between nets that should arrive together. Lengths are the routed copper of each net
// (as in All nets), never a pin-to-pin path, so a branch counts in full.

import { csv, literal } from './csv.js';
import { displayPcbText } from './explain.js';
import { buriedDelay, microstripDelay, STACKUPS } from './impedance.js';
import { child, parse, topLevelForms } from './kicad.js';
import { summarizeNets } from './nets.js';
import { pinCategory } from './pinout.js';

export const DEFAULT_TOLERANCE_MM = 2;
const NOMINAL_THICKNESS_MM = 1.6;
const names = new Intl.Collator('en', { numeric: true });
const byName = (a, b) => names.compare(displayPcbText(a), displayPcbText(b));

// Sheet path and signal. KiCad names an unlabelled net after a pin, e.g. Net-(J1-D+-PadA6).
function splitName(net) {
  const auto = /^Net-\((.+?)(?:-Pad[^-()]*)?\)$/.exec(net);
  if (auto) return { path: 'Net-(', signal: auto[1], auto: true };
  const at = net.lastIndexOf('/') + 1;
  return { path: net.slice(0, at), signal: net.slice(at) };
}

// The root sheet needs no path, and an unlabelled net is best known by its pin.
const shortName = net => (splitName(net).auto ? splitName(net).signal : net.replace(/^\/(?=[^/]+$)/, ''));

// Every way to read a name as one side of a pair: [spelling and the rest of the name, P or N].
// Both sides must exist, so a name that merely ends in P or N finds no partner.
function polarities(signal) {
  const found = [];
  const add = (spelling, stem, tail, positive) => found.push([`${spelling}|${stem}|${tail}`.toUpperCase(), positive ? 'P' : 'N']);
  const symbol = /^(.+?)([+-])(_?\d*)$/.exec(signal);
  if (symbol) add('+-', symbol[1], symbol[3], symbol[2] === '+');
  const word = /^(.+?)_?(PLUS|MINUS|POS|NEG)(_?\d*)$/i.exec(signal);
  if (word) add(/^(PLUS|MINUS)$/i.test(word[2]) ? 'plus' : 'pos', word[1], word[3], /^P/i.test(word[2]));
  const letter = /^(.+?)([PN])(_?\d*)$/i.exec(signal);
  if (letter) add('pn', letter[1], letter[3], /P/i.test(letter[2]));
  // M is the negative side only after D, as in USB.
  const usb = /^(|.*[^A-Z]|.*USB)D([PM])(_?\d*)$/i.exec(signal);
  if (usb) add('dm', usb[1], usb[3], /P/i.test(usb[2]));
  return found;
}

function findPairs(nets) {
  const sides = new Map();
  for (const net of nets) {
    const { path, signal } = splitName(net);
    for (const [stem, side] of polarities(signal)) {
      const key = path + '\n' + stem;
      if (!sides.has(key)) sides.set(key, { P: [], N: [] });
      sides.get(key)[side].push(net);
    }
  }
  // DP next to both DM and DN, or two names that differ only in case: nothing says who belongs together.
  const partners = new Map();
  const candidates = [...sides.values()].flatMap(({ P, N }) => P.flatMap(p => N.map(n => [p, n])));
  for (const [p, n] of candidates) {
    for (const [a, b] of [[p, n], [n, p]]) partners.set(a, (partners.get(a) ?? new Set()).add(b));
  }
  return candidates.filter(pair => pair.every(net => partners.get(net).size === 1)).map(([p, n]) => ({
    type: 'pair', name: displayPcbText(`${shortName(p)} / ${splitName(n).signal}`), nets: [p, n],
  }));
}

const INTERFACE = /^((?:.*[_.-])?(?:[QO]?SPI|I2C|I2S|UART|USART|SDIO|SDMMC|JTAG|SWD|R?G?MII|ULPI)\d*)[_.-].+$/i;
// Signals that are usually named without their interface.
const KNOWN_SIGNALS = [
  ['JTAG', 3, /^(?:TCK|TMS|TD[IO0]|N?TRST)(?=$|[-_.])/i],
  ['SPI', 3, /^(?:MOSI|MISO|SCK|SCLK|N?CS|N?SS)$/i],
  ['SWD', 2, /^(?:SWDIO|SWCLK)$/i],
  ['I2C', 2, /^(?:SDA|SCL)$/i],
];
const NOT_A_BUS = /(?:^|[_.-])(?:LED|BTN|BUTTON|KEY|SW|TP|CC|NC|R|C|L|U|Q|J)$/i;

function findBuses(nets) {
  const used = new Set(), buses = [];
  function collect(least, keyOf, order = byName) {
    const found = new Map();
    for (const net of nets) {
      if (used.has(net)) continue;
      const { path, signal, auto } = splitName(net);
      const stem = auto ? null : keyOf(signal);
      if (!stem) continue;
      const key = path + '\n' + stem.toUpperCase();
      if (!found.has(key)) found.set(key, { path, stem, nets: [] });
      found.get(key).nets.push(net);
    }
    for (const { path, stem, nets: members } of found.values()) {
      if (members.length < least) continue;
      members.sort(order);
      for (const net of members) used.add(net);
      buses.push({ type: 'bus', name: displayPcbText(shortName(path + stem)), nets: members });
    }
  }
  const indexed = signal => {
    const stem = /^(.*[A-Za-z_])[[<]?\d+[\]>]?$/.exec(signal)?.[1];
    return stem && !NOT_A_BUS.test(stem) ? stem : null;
  };
  collect(2, signal => INTERFACE.exec(signal)?.[1]);
  collect(3, indexed);
  // A line can carry two names, such as CLK-D1 and TMS-PROG-D2 on a Xilinx cable. Its index comes last.
  const alias = net => net.split('-').at(-1);
  collect(3, signal => (signal.includes('-') ? indexed(alias(signal)) : null), (a, b) => byName(alias(a), alias(b)));
  for (const [name, least, signals] of KNOWN_SIGNALS) collect(least, signal => (signals.test(signal) ? name : null));
  return buses;
}

/** Differential pairs, then buses. Each net belongs to one group at most. Supplies are left out. */
export function detectGroups(nets) {
  const signals = nets.filter(net => pinCategory({ net, name: '', type: '' }) === 'Signal' &&
    !/^(?:V|BAT|PWR|AC|SPK|SPEAKER)[+-]$/i.test(splitName(net).signal));
  const pairs = findPairs(signals);
  const paired = new Set(pairs.flatMap(p => p.nets));
  const sort = list => list.sort((a, b) => names.compare(a.name, b.name));
  const groups = [...sort(pairs), ...sort(findBuses(signals.filter(n => !paired.has(n))))];
  // SPI_MOSI and a plain MOSI make two buses called SPI. Tell them apart by their first net.
  const count = name => groups.filter(g => g.name === name).length;
  return groups.map(g => ({
    ...g, id: `${g.type}:${g.nets.join('\n')}`, name: count(g.name) > 1 ? `${g.name} (${g.nets[0]} …)` : g.name,
  }));
}

function boardThickness({ inspect, boardBytes }) {
  if (inspect.format === 'kicad_pcb' && boardBytes) {
    const text = new TextDecoder().decode(boardBytes);
    for (const [start, end] of topLevelForms(text)) {
      if (!/^\(\s*general\b/.test(text.slice(start, start + 32))) continue;
      const mm = Number(child(parse(text.slice(start, end)), 'thickness')?.[1]);
      if (mm > 0) return { board_thickness_mm: mm, thickness_source: 'board file' };
      break;
    }
  }
  return { board_thickness_mm: NOMINAL_THICKNESS_MM, thickness_source: 'assumed' };
}

/** Everything that depends only on the board. Tolerance and via length are applied later. */
export function measureLengths(board) {
  const { inspect } = board;
  const rows = summarizeNets(inspect);
  const ids = new Map(inspect.nets.map(n => [n.name, n.id]));
  // A plane in a DSN has no zone in the inspection, only the flag on its net.
  const poured = new Set([...(inspect.zones || []).map(z => z.net_id), ...inspect.nets.filter(n => n.has_pour).map(n => n.id)]);
  const delays = new Map(), widths = new Map();
  const last = inspect.layers.length - 1;
  for (const trace of inspect.traces || []) {
    const outer = trace.layer === 0 || trace.layer === last;
    if (outer && !widths.has(trace.width_mm)) widths.set(trace.width_mm, microstripDelay(trace.width_mm));
    const rate = outer ? widths.get(trace.width_mm) : buriedDelay();
    const mm = trace.pts.reduce((sum, [x, y], i, all) => (i ? sum + Math.hypot(x - all[i - 1][0], y - all[i - 1][1]) : 0), 0);
    delays.set(trace.net_id, (delays.get(trace.net_id) || 0) + mm * rate);
  }
  const nets = new Map(rows.map(row => {
    const id = ids.get(row.name);
    // A pour carries the signal along a path that nobody has drawn, so the traces alone say too little.
    const problem = row.open_connections ? 'open' : poured.has(id) ? 'pour' : row.length_mm > 0 ? '' : 'unrouted';
    return [row.name, { ...row, track_delay_ps: delays.get(id) || 0, problem }];
  }));
  return { nets, groups: detectGroups([...nets.keys()]), ...boardThickness(board) };
}

/** What the card, the CSV file and MCP all call the length of a net. */
export const viaLength = (measured, net, include_vias) => (include_vias ? net.via_count * measured.board_thickness_mm : 0);

function checkTolerance(tolerance_mm) {
  if (!Number.isFinite(tolerance_mm) || tolerance_mm <= 0) throw new Error('Tolerance (mm) must be a positive number.');
}

/** Compare one group. Every figure is against its longest complete net. */
export function matchGroup(measured, group, { tolerance_mm = DEFAULT_TOLERANCE_MM, include_vias = true } = {}) {
  checkTolerance(tolerance_mm);
  const nets = group.nets.map(name => {
    const row = measured.nets.get(name);
    const { via_count, pad_count, open_connections, problem, length_mm, track_delay_ps, bounds_mm } = row;
    const via_length_mm = viaLength(measured, row, include_vias);
    return {
      net: name, length_mm: length_mm + via_length_mm, track_mm: length_mm, via_length_mm,
      delay_ps: track_delay_ps + via_length_mm * buriedDelay(),
      via_count, pad_count, open_connections, problem, bounds_mm,
    };
  });
  const complete = nets.filter(n => !n.problem);
  const comparable = complete.length > 1;
  const longest = comparable ? complete.reduce((a, b) => (b.length_mm > a.length_mm ? b : a)) : null;
  const shortest = comparable ? complete.reduce((a, b) => (b.length_mm < a.length_mm ? b : a)) : null;
  // Equal lengths in the file can differ in the last bits after summing.
  const NOISE = 1e-9;
  const over = delta => delta > tolerance_mm + NOISE;
  for (const n of nets) {
    const known = comparable && !n.problem;
    n.delta_mm = known ? n.length_mm - longest.length_mm : null;
    n.delta_ps = known ? n.delay_ps - longest.delay_ps : null;
    n.status = !known ? 'unknown' : over(-n.delta_mm) ? 'warn' : 'pass';
    n.role = n === longest ? 'longest' : n === shortest && n.delta_mm < -NOISE ? 'shortest' : 'other';
  }
  const delta_mm = comparable ? longest.length_mm - shortest.length_mm : null;
  const times = complete.map(n => n.delay_ps);
  return {
    id: group.id, type: group.type, name: group.name,
    // A difference that is already too large stays so. Otherwise every net has to be complete.
    status: comparable && over(delta_mm) ? 'warn' : complete.length === nets.length && comparable ? 'pass' : 'unknown',
    min_mm: shortest?.length_mm ?? null, max_mm: longest?.length_mm ?? null, delta_mm,
    skew_ps: comparable ? Math.max(...times) - Math.min(...times) : null,
    longest: longest?.net ?? null, shortest: shortest?.net ?? null, nets,
  };
}

/** The user's own selection, in the order it was picked. */
export const customGroup = nets => ({ id: 'custom', type: 'custom', name: 'My nets', nets });

export function lengthMatchCsv(groups, { tolerance_mm, include_vias }) {
  const fixed = v => (v === null ? '' : Number(v.toFixed(4)));
  return csv([
    ['group', 'type', 'net', 'length_mm', 'track_mm', 'via_length_mm', 'delta_mm', 'est_delay_ps', 'est_delta_ps', 'vias',
      'pads', 'open_connections', 'tolerance_mm', 'vias_included', 'status'],
    ...groups.flatMap(g => g.nets.map(n => [
      literal(g.name), g.type, literal(n.net), fixed(n.length_mm), fixed(n.track_mm), fixed(n.via_length_mm), fixed(n.delta_mm),
      fixed(n.delay_ps), fixed(n.delta_ps), n.via_count, n.pad_count, n.open_connections, tolerance_mm, include_vias,
      n.problem || n.status,
    ])),
  ]);
}

/** Both MCP queues read the same active inspection as Route. */
export function lengthMatchForBoard(args, current, proposal, stale) {
  const { nets, tolerance_mm = DEFAULT_TOLERANCE_MM, include_vias = true } = args;
  if (typeof include_vias !== 'boolean') throw new Error('include_vias must be true or false.');
  checkTolerance(tolerance_mm);
  if (!current) throw new Error('Load or compile a PCB before comparing net lengths.');
  const measured = measureLengths(proposal ?? current);
  let groups = measured.groups;
  if (nets !== undefined) {
    if (!Array.isArray(nets) || new Set(nets).size < 2) throw new Error('Specify at least two different PCB net names.');
    for (const net of nets) if (!measured.nets.has(net)) throw new Error(`No net named "${net}" on this PCB.`);
    groups = [customGroup([...new Set(nets)])];
  }
  const round = v => (v === null ? null : Number(v.toFixed(4)));
  return {
    target: proposal ? 'proposal' : 'current', revision: current.revision, pcb_stale: !!stale,
    tolerance_mm, include_vias, board_thickness_mm: measured.board_thickness_mm, thickness_source: measured.thickness_source,
    assumption: LENGTH_ASSUMPTION,
    groups: groups.map(g => {
      const { id: _id, ...m } = matchGroup(measured, g, { tolerance_mm, include_vias });
      return {
        ...m, min_mm: round(m.min_mm), max_mm: round(m.max_mm), delta_mm: round(m.delta_mm), skew_ps: round(m.skew_ps),
        nets: m.nets.map(({ bounds_mm: _, role, ...n }) => ({
          ...n, problem: n.problem || null,
          ...Object.fromEntries(['length_mm', 'track_mm', 'via_length_mm', 'delay_ps', 'delta_mm', 'delta_ps'].map(k => [k, round(n[k])])),
        })),
      };
    }),
  };
}

export const LENGTH_ASSUMPTION =
  'Length is all routed copper of a net, including branches, not a pin-to-pin path. Each via counts the full board thickness when included. ' +
  `Delay is an estimate for single traces on ${STACKUPS.fr4.height_mm} mm FR-4 (εr ${STACKUPS.fr4.er}) without coupling. Package and connector lengths are excluded. ` +
  'Nets with open connections or a copper pour are not compared.';
