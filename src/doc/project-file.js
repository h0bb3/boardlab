// SPDX-License-Identifier: GPL-3.0-only
// The editable schematic project as a file. Everything the schematic is made from is
// saved. ERC is run again on opening, and the PCB is compiled again from the schematic.

import { runErc } from '../eda/erc.js';
import { getPart, getSymbol, LEGACY_FOOTPRINTS } from '../eda/library.js';
import { REF_RE } from '../eda/project.js';
import { sameData } from './revisions.js';

// Pre-t1525 Zigbee dongle default placements (used only when migrating legacy simplified footprints).
const LEGACY_ZIGBEE_PLACEMENTS = Object.freeze({
  J1: [4.8, 12],
  R1: [11.6, 16],
  R2: [11.6, 20],
  U2: [18, 6.2],
  C1: [11.6, 5.2],
  C2: [24.8, 5.2],
  U1: [20.8, 15],
  C3: [28.4, 11.2],
  U3: [39.2, 12],
  R3: [32, 4.5],
  D1: [37.8, 4.5],
  J2: [29.8, 20.6],
});

const MIGRATED_ZIGBEE_PLACEMENTS = Object.freeze({
  J1: [4.4, 12],
  R1: [13.2, 11],
  R2: [13.2, 14.5],
  C1: [13.5, 4.5],
  U2: [18.5, 4.5],
  C2: [23.2, 4.5],
  U1: [20, 13],
  C3: [13.2, 18],
  U3: [38.4, 12],
  R3: [29, 2],
  D1: [34, 2],
  J2: [18.5, 21.3],
});

// Old ldo_3v3 (1=VIN, 2=GND, 3=EN, 4=VOUT) -> ldo_3v3_3p (1=GND, 2=VOUT, 3=VIN); EN is removed.
const LDO_4P_TO_3P_PIN = Object.freeze({ '1': '3', '2': '1', '3': null, '4': '2' });

/**
 * Upgrades projects saved before t1525 (simplified footprint IDs and 4-pin AMS1117 symbol)
 * to the real datasheet footprints so existing .boardlab.json files still open and compile.
 */
function migrateLegacyProject(saved) {
  let migratedAny = false;
  const ldoRemappedRefs = new Set();

  const symbols = saved.schematic.symbols.map((sym) => {
    const next = { ...sym, ...(sym.placement_mm ? { placement_mm: { ...sym.placement_mm } } : {}) };
    if (next.footprint_id && Object.hasOwn(LEGACY_FOOTPRINTS, next.footprint_id)) {
      const part = next.part_id ? getPart(next.part_id) : null;
      next.footprint_id = part?.footprint_id || LEGACY_FOOTPRINTS[next.footprint_id];
      migratedAny = true;
    }
    if (
      next.symbol_id === 'ldo_3v3' &&
      (next.part_id === 'ams1117_3v3' || next.footprint_id === 'BoardLab:SOT-223-3_TabPin2')
    ) {
      next.symbol_id = 'ldo_3v3_3p';
      if (!next.footprint_id || Object.hasOwn(LEGACY_FOOTPRINTS, next.footprint_id)) {
        next.footprint_id = 'BoardLab:SOT-223-3_TabPin2';
      }
      ldoRemappedRefs.add(next.ref);
      migratedAny = true;
    }
    return next;
  });

  if (!migratedAny) return saved;

  const remapPinList = (list) => {
    const out = [];
    const seen = new Set();
    for (const entry of list) {
      const dot = entry.lastIndexOf('.');
      const ref = dot > 0 ? entry.slice(0, dot) : '';
      const pin = dot > 0 ? entry.slice(dot + 1) : '';
      let mapped = entry;
      if (ldoRemappedRefs.has(ref) && Object.hasOwn(LDO_4P_TO_3P_PIN, pin)) {
        const nextPin = LDO_4P_TO_3P_PIN[pin];
        if (!nextPin) continue;
        mapped = `${ref}.${nextPin}`;
      }
      if (!seen.has(mapped)) {
        seen.add(mapped);
        out.push(mapped);
      }
    }
    return out;
  };

  let nets = saved.schematic.nets;
  let noConnects = saved.schematic.no_connects;
  if (ldoRemappedRefs.size > 0) {
    nets = saved.schematic.nets
      .map((n) => ({ ...n, pins: remapPinList(n.pins) }))
      .filter((n, i) => n.pins.length > 0 || saved.schematic.nets[i].pins.length === 0);
    noConnects = remapPinList(saved.schematic.no_connects);
  }

  // Only update untouched pre-t1525 Zigbee demo default placements on a 52×24 mm outline so the
  // larger real E18/QFN/SOIC/SOT-223 courtyards do not collide on compile. Custom placements stay put.
  const { width, height } = saved.meta.board_mm;
  if (width === 52 && height === 24) {
    const hasSot223U2 = symbols.some((s) => s.ref === 'U2' && s.footprint_id === 'BoardLab:SOT-223-3_TabPin2');
    const hasSoic16U1 = symbols.some((s) => s.ref === 'U1' && s.footprint_id === 'BoardLab:SOIC-16_3.9x9.9mm_P1.27mm');
    const overrides = hasSot223U2
      ? { C1: [10.6, 4.5], U2: [17.0, 4.5], C2: [23.5, 4.5], ...(hasSoic16U1 ? { U1: [20, 13.5] } : {}) }
      : {};
    for (const sym of symbols) {
      const legacyAt = LEGACY_ZIGBEE_PLACEMENTS[sym.ref];
      const nextAt = overrides[sym.ref] || MIGRATED_ZIGBEE_PLACEMENTS[sym.ref];
      if (
        legacyAt &&
        nextAt &&
        sym.placement_mm &&
        sym.placement_mm.x === legacyAt[0] &&
        sym.placement_mm.y === legacyAt[1] &&
        (sym.placement_mm.rot || 0) === 0
      ) {
        sym.placement_mm = { x: nextAt[0], y: nextAt[1], rot: 0 };
      }
    }
  }

  return {
    ...saved,
    schematic: { ...saved.schematic, symbols, nets, no_connects: noConnects },
  };
}

const FORMAT = 'boardlab-project';
const VERSION = 1;
export const MAX_PROJECT_FILE_BYTES = 2 * 1024 * 1024;
const tooLarge = (content) => new TextEncoder().encode(content).length > MAX_PROJECT_FILE_BYTES;

function fail(message) {
  throw new Error(`Cannot open the project: ${message}`);
}

function object(v, what) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`${what} is missing or damaged.`);
  return v;
}

function array(v, what) {
  if (!Array.isArray(v)) fail(`${what} is missing or damaged.`);
  return v;
}

function number(v, what) {
  if (!Number.isFinite(v)) fail(`${what} must be a number.`);
  return v;
}

function size(v, what, min, max) {
  if (!(number(v, what) >= min && v <= max)) fail(`${what} must be from ${min} to ${max} mm.`);
  return v;
}

const text = (v) => (v !== null && typeof v === 'object' ? '' : String(v ?? ''));
const optional = (key, v) => (v ? { [key]: text(v) } : {});

function unique(items, what) {
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item)) fail(`${what} "${item}" appears twice.`);
    seen.add(item);
  }
}

/** Copies the known fields, so that saving and opening agree on what a project is. */
function readProject(raw) {
  const src = object(raw, 'The project');
  const meta = object(src.meta, 'The project description');
  const board = object(meta.board_mm, 'The board outline');
  const sch = object(src.schematic, 'The schematic');
  if (board.layers !== 2) fail('only 2-layer boards are supported.');

  const requirements = Object.fromEntries(
    Object.entries(object(src.requirements, 'The requirement list')).map(([key, value]) => {
      const r = object(value, `Requirement "${key}"`);
      if (!/^[a-z0-9_]+$/.test(key)) fail(`requirement key "${key}" is not valid.`);
      if (!['confirmed', 'assumed', 'open'].includes(r.status)) fail(`requirement "${key}" has no valid status.`);
      return [key, {
        key,
        label: text(r.label) || key,
        value: text(r.value),
        status: r.status,
        ...(Array.isArray(r.options) ? { options: r.options.map(text) } : {}),
        note: text(r.note),
      }];
    })
  );

  const blocks = array(src.blocks, 'The block list').map((value) => {
    const b = object(value, 'A block');
    const id = text(b.id);
    if (!id) fail('a block has no id.');
    return {
      id,
      name: text(b.name) || id,
      role: text(b.role),
      x: number(b.x, `Block ${id} x`),
      y: number(b.y, `Block ${id} y`),
      w: number(b.w, `Block ${id} width`),
      h: number(b.h, `Block ${id} height`),
      requirements: array(b.requirements, `The requirements of block ${id}`).map(text),
      refs: array(b.refs, `The components of block ${id}`).map(text),
      links: array(b.links, `The links of block ${id}`).map((link) => {
        const l = object(link, `A link of block ${id}`);
        return { to: text(l.to), label: text(l.label) };
      }),
    };
  });
  unique(blocks.map((b) => b.id), 'block');

  const symbols = array(sch.symbols, 'The component list').map((value) => {
    const s = object(value, 'A component');
    const ref = text(s.ref);
    if (!REF_RE.test(ref)) fail(`"${ref}" is not a valid component reference.`);
    const symbolId = text(s.symbol_id);
    if (getSymbol(symbolId)?.id !== symbolId) fail(`${ref} uses the unknown symbol "${symbolId}".`);
    const part = s.part_id ? getPart(text(s.part_id)) : null;
    if (s.part_id && !part) fail(`${ref} uses part "${text(s.part_id)}", which is not in the catalog.`);
    const at = s.placement_mm ? object(s.placement_mm, `The placement of ${ref}`) : null;
    return {
      ref,
      symbol_id: symbolId,
      part_id: part?.id ?? null,
      footprint_id: text(s.footprint_id) || null,
      value: text(s.value),
      block_id: text(s.block_id) || null,
      ...optional('role', s.role),
      ...optional('cc_channel', s.cc_channel),
      x: number(s.x, `${ref} x`),
      y: number(s.y, `${ref} y`),
      placement_mm: at && {
        x: number(at.x, `${ref} placement x`),
        y: number(at.y, `${ref} placement y`),
        rot: number(at.rot ?? 0, `${ref} rotation`),
      },
    };
  });
  unique(symbols.map((s) => s.ref), 'component');

  const nets = array(sch.nets, 'The net list').map((value) => {
    const n = object(value, 'A net');
    const name = text(n.name);
    if (!name) fail('a net has no name.');
    return { name, pins: array(n.pins, `The pins of net ${name}`).map(text) };
  });
  unique(nets.map((n) => n.name), 'net');

  return {
    version: 1,
    meta: {
      id: text(meta.id),
      name: text(meta.name) || 'Untitled project',
      description: text(meta.description),
      // The same limits as the enclosure_size requirement.
      board_mm: {
        width: size(board.width, 'Board width', 30, 200),
        height: size(board.height, 'Board height', 18, 150),
        layers: 2,
      },
    },
    requirements,
    blocks,
    schematic: { symbols, nets, no_connects: array(sch.no_connects, 'The no-connect list').map(text) },
  };
}

/** The project's name in downloaded files. */
export function fileSlug(id) {
  return text(id).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[^a-z0-9]+/, '').slice(0, 80) || 'project';
}

/** The file for one project revision. */
export function projectFile(project) {
  const saved = readProject(project);
  const content = `${JSON.stringify({ format: FORMAT, version: VERSION, project: saved }, null, 2)}\n`;
  if (tooLarge(content)) throw new Error('Cannot save the project: the file would be larger than 2 MB.');
  return { filename: `${fileSlug(saved.meta.id)}.boardlab.json`, text: content };
}

/** Reads a saved project. Throws, with a reason for the user, before anything is replaced. */
export function openProjectFile(content) {
  if (typeof content !== 'string' || tooLarge(content)) fail('the file is larger than 2 MB.');
  let file;
  try {
    file = JSON.parse(content);
  } catch {
    fail('the file is damaged or is not a BoardLab project.');
  }
  if (file?.format !== FORMAT) fail('this is not a BoardLab project file (.boardlab.json).');
  if (file.version !== VERSION) fail('the file was saved by another version of BoardLab. Reload the page and try again.');
  const saved = readProject(file.project);
  // A missing part or a changed type would otherwise be dropped without a word.
  if (!sameData(saved, file.project)) fail('some of its fields are missing or damaged.');
  const migrated = migrateLegacyProject(saved);
  const project = {
    ...migrated,
    stale: { erc: false, pcb: true, drc: true, fab: true },
    erc: null,
  };
  project.erc = runErc(project);
  return project;
}

export function openedLabel(project) {
  const usb = project.requirements.usb_connector?.value;
  return `Opened ${project.meta.name}${usb ? ` (${usb})` : ''}`;
}
