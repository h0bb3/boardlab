// SPDX-License-Identifier: GPL-3.0-only
// Interactive assembly checklist (iBOM): component grouping, progress tracking,
// and origin-aware checklist persistence.

import { isSharedOrigin } from '../origin.js';
import { padBox } from './copper.js';
import { placements } from './cpl.js';
import { displayPcbText } from './explain.js';

const MAX_STORED_BOARDS = 64;
const MAX_STORED_ITEMS = 4096;

/** Clean a footprint/package name for display and grouping (strips KiCad library prefixes and DSN variant suffixes). */
export function displayPackage(pkg) {
  let s = displayPcbText(String(pkg || '').trim());
  s = s.replace(/::\d+$/, '');
  s = s.replace(/^[^\s:]+:/, '');
  return s.trim();
}

/** Natural comparison for reference designators (R1, R2, R10 rather than R1, R10, R2). */
export function compareRef(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  const ma = sa.match(/^([A-Za-z_]+)(\d+)(.*)$/);
  const mb = sb.match(/^([A-Za-z_]+)(\d+)(.*)$/);
  if (ma && mb) {
    const prefix = ma[1].localeCompare(mb[1], 'en', { sensitivity: 'base' });
    if (prefix) return prefix;
    const num = Number(ma[2]) - Number(mb[2]);
    if (num) return num;
    if (ma[3] !== mb[3]) return ma[3].localeCompare(mb[3], 'en');
  }
  return sa.localeCompare(sb, 'en', { numeric: true, sensitivity: 'base' });
}

function normalizeKeyPart(text) {
  return String(text || '').trim().normalize('NFKC').toLowerCase();
}

/** Stable placed-item token binding a reference to its side, MPN, value, and package. */
export function refPlaceKey(group, ref) {
  return `${ref}|${group.id}`;
}

function groupBounds(inspect, parts) {
  const refs = new Set(parts.map((p) => p.ref));
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const covered = new Set();

  for (const pad of inspect?.pads || []) {
    if (!pad.comp_ref || !refs.has(pad.comp_ref)) continue;
    covered.add(pad.comp_ref);
    const [x0, y0, x1, y1] = pad.shape
      ? padBox(pad)
      : [pad.x_mm - 0.5, pad.y_mm - 0.5, pad.x_mm + 0.5, pad.y_mm + 0.5];
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x1 > maxX) maxX = x1;
    if (y1 > maxY) maxY = y1;
  }

  for (const part of parts) {
    if (covered.has(part.ref)) continue;
    const [x, y] = part.point_mm || [];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x - 1 < minX) minX = x - 1;
    if (y - 1 < minY) minY = y - 1;
    if (x + 1 > maxX) maxX = x + 1;
    if (y + 1 > maxY) maxY = y + 1;
  }

  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
}

/** Expand a component group's bounding box so framing it in 2D leaves comfortable surrounding context. */
export function paddedGroupBounds(bounds, boardBounds) {
  if (!bounds) return null;
  let [x0, y0, x1, y1] = bounds;
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  const padX = Math.max(3.5, w * 0.22, (14 - w) * 0.5);
  const padY = Math.max(3.5, h * 0.22, (14 - h) * 0.5);
  x0 -= padX;
  x1 += padX;
  y0 -= padY;
  y1 += padY;
  if (boardBounds && Number.isFinite(boardBounds.min_x)) {
    const margin = 3;
    // Extend the clamp envelope to always contain components placed outside the board outline.
    const bx0 = Math.min(boardBounds.min_x - margin, bounds[0] - 3.5);
    const by0 = Math.min(boardBounds.min_y - margin, bounds[1] - 3.5);
    const bx1 = Math.max(boardBounds.max_x + margin, bounds[2] + 3.5);
    const by1 = Math.max(boardBounds.max_y + margin, bounds[3] + 3.5);
    if (x1 - x0 >= bx1 - bx0) {
      x0 = bx0;
      x1 = bx1;
    } else {
      x0 = Math.max(bx0, x0);
      x1 = Math.min(bx1, x1);
    }
    if (y1 - y0 >= by1 - by0) {
      y0 = by0;
      y1 = by1;
    } else {
      y0 = Math.max(by0, y0);
      y1 = Math.min(by1, y1);
    }
  }
  return [x0, y0, x1, y1];
}

/**
 * Compute assembly groups, placement metadata map (for Fab silkscreen side accuracy),
 * and any duplicate/ambiguous non-excluded references in a single pass.
 */
export function assembleBoard(inspect, symbols = [], boardBytes = null) {
  if (!inspect?.components?.length) {
    return { groups: [], placementsMap: new Map(), ambiguousRefs: [] };
  }
  const all = placements(inspect, symbols, boardBytes);
  const map = new Map();
  const ambiguous = [];

  for (const part of all.values()) {
    if (!part.ref || part.excluded) continue;
    if (part.ambiguous) ambiguous.push(part.ref);
    const side = part.side === 'Bottom' ? 'Bottom' : 'Top';
    const value = displayPcbText(String(part.value || '').trim());
    const mpn = String(part.mpn || '').trim();
    const lcsc = String(part.lcsc || '').trim();
    const pkg = displayPackage(part.package);
    const id = [
      side,
      normalizeKeyPart(mpn),
      normalizeKeyPart(value),
      normalizeKeyPart(pkg),
    ].join('|');

    let group = map.get(id);
    if (!group) {
      group = {
        id,
        side,
        value,
        mpn,
        lcsc,
        package: pkg,
        refs: [],
        parts: [],
        bounds_mm: null,
      };
      map.set(id, group);
    }
    group.refs.push(part.ref);
    group.parts.push({
      ref: part.ref,
      side,
      value,
      package: pkg,
      mpn,
      lcsc,
      point_mm: part.point_mm,
      rotation_deg: part.rotation_deg,
    });
  }

  const groups = [...map.values()];
  for (const g of groups) {
    g.refs.sort(compareRef);
    g.parts.sort((a, b) => compareRef(a.ref, b.ref));
    g.bounds_mm = groupBounds(inspect, g.parts);
    const specParts = [];
    if (g.value) specParts.push(g.value);
    if (g.package) specParts.push(g.package);
    if (g.mpn && g.mpn.toLowerCase() !== g.value.toLowerCase()) specParts.push(g.mpn);
    g.label = specParts.join(' · ') || 'Component';
  }

  groups.sort((a, b) => {
    if (a.side !== b.side) return a.side === 'Top' ? -1 : 1;
    return compareRef(a.refs[0], b.refs[0]);
  });

  ambiguous.sort(compareRef);
  return { groups, placementsMap: all, ambiguousRefs: ambiguous };
}

/**
 * Group placed components from the active PCB inspection (plus optional schematic symbols and KiCad bytes)
 * by value/MPN, package, and board side (Top / Bottom).
 * Mounting holes, DNP, and excluded footprints are omitted.
 */
export function assembleGroups(inspect, symbols = [], boardBytes = null) {
  return assembleBoard(inspect, symbols, boardBytes).groups;
}

export function filterAssembleGroups(groups, side = 'All') {
  if (!Array.isArray(groups)) return [];
  if (side === 'Top' || side === 'Bottom') {
    return groups.filter((g) => g.side === side);
  }
  return groups;
}

export function groupStatus(group, placedKeys) {
  const total = group?.refs?.length || 0;
  let placed = 0;
  if (placedKeys && total) {
    for (const ref of group.refs) {
      if (placedKeys.has(refPlaceKey(group, ref))) placed += 1;
    }
  }
  const state = total > 0 && placed === total ? 'done' : placed > 0 ? 'partial' : 'todo';
  return { placed, total, state };
}

export function assembleProgress(groups, placedKeys) {
  const bySide = {
    Top: { placed: 0, total: 0 },
    Bottom: { placed: 0, total: 0 },
  };
  let placed = 0;
  let total = 0;
  for (const g of groups || []) {
    const bucket = g.side === 'Bottom' ? bySide.Bottom : bySide.Top;
    for (const ref of g.refs) {
      total += 1;
      bucket.total += 1;
      if (placedKeys?.has(refPlaceKey(g, ref))) {
        placed += 1;
        bucket.placed += 1;
      }
    }
  }
  const percent = total > 0 ? Math.round((placed / total) * 100) : 0;
  return { placed, total, percent, bySide };
}

/** Resolve the Set of reference designators currently marked placed on this board. */
export function placedRefSet(groups, placedKeys) {
  const refs = new Set();
  if (!placedKeys?.size) return refs;
  for (const g of groups || []) {
    for (const ref of g.refs) {
      if (placedKeys.has(refPlaceKey(g, ref))) refs.add(ref);
    }
  }
  return refs;
}

export function toggleGroupPlaced(placedKeys, group, checked) {
  const next = new Set(placedKeys || []);
  for (const ref of group?.refs || []) {
    const key = refPlaceKey(group, ref);
    if (checked) next.add(key);
    else next.delete(key);
  }
  return next;
}

export function toggleRefPlaced(placedKeys, group, ref, checked) {
  const next = new Set(placedKeys || []);
  if (!group || !ref) return next;
  const key = refPlaceKey(group, ref);
  if (checked) next.add(key);
  else next.delete(key);
  return next;
}

/** Deterministic per-board storage key so checklist progress survives routing and reloads. */
export function boardChecklistKey({ project = null, filename = '', inspect = null } = {}) {
  const projectId = String(project?.meta?.id || '').trim();
  if (projectId) return `project:${projectId.toLowerCase()}`;
  const raw = String(filename || inspect?.design_name || '').trim();
  if (!raw) return '';
  const base = raw.split(/[/\\]/).pop().trim().toLowerCase();
  if (!base) return '';
  const b = inspect?.bounds_mm;
  const dims = b && Number.isFinite(b.width) && Number.isFinite(b.height)
    ? `:${Math.round(b.width * 10)}x${Math.round(b.height * 10)}`
    : '';
  return `board:${base}${dims}`;
}

function sanitizeItems(items) {
  const out = [];
  const seen = new Set();
  for (const item of items || []) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    // Only keep typed ref|side|mpn|value|pkg tokens; discard legacy bare ref strings.
    if (!trimmed || !trimmed.includes('|') || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_STORED_ITEMS) break;
  }
  out.sort((a, b) => a.localeCompare(b, 'en'));
  return out;
}

/**
 * Per-board checklist storage.
 * Persists in localStorage on standalone origins (boardlab.vibedit.app, localhost)
 * and stays strictly in memory on shared origins (*.github.io) per src/origin.js.
 */
export function createAssembleStore({
  keySuffix = '',
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  shared = isSharedOrigin(),
} = {}) {
  const storageKey = `boardlab.assemble${keySuffix}`;
  const memory = new Map();
  const canPersist = !shared && !!storage;

  function readAllFromStorage() {
    if (!canPersist) return {};
    try {
      const raw = storage.getItem(storageKey);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const clean = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof k !== 'string' || !k || !Array.isArray(v)) continue;
        const items = sanitizeItems(v);
        if (items.length) clean[k] = items;
      }
      return clean;
    } catch {
      return {};
    }
  }

  function writeAllToStorage(mapObj) {
    if (!canPersist) return;
    try {
      const entries = Object.entries(mapObj).slice(-MAX_STORED_BOARDS);
      if (!entries.length) {
        storage.removeItem(storageKey);
      } else {
        storage.setItem(storageKey, JSON.stringify(Object.fromEntries(entries)));
      }
    } catch {
      /* ignore quota / privacy errors */
    }
  }

  // Hydrate initial memory map from localStorage on non-shared origins.
  if (canPersist) {
    const saved = readAllFromStorage();
    for (const [k, items] of Object.entries(saved)) {
      memory.set(k, new Set(items));
    }
  }

  function getPlaced(boardKey) {
    if (!boardKey) return new Set();
    return new Set(memory.get(boardKey) || []);
  }

  function setPlaced(boardKey, itemsIterable) {
    if (!boardKey) return new Set();
    const items = sanitizeItems(itemsIterable);
    const nextSet = new Set(items);
    if (items.length) {
      memory.set(boardKey, nextSet);
    } else {
      memory.delete(boardKey);
    }
    if (canPersist) {
      const all = readAllFromStorage();
      if (items.length) {
        delete all[boardKey]; // Move to end as most recently updated
        all[boardKey] = items;
      } else {
        delete all[boardKey];
      }
      writeAllToStorage(all);
    }
    return new Set(nextSet);
  }

  function reset(boardKey) {
    return setPlaced(boardKey, []);
  }

  return {
    getPlaced,
    setPlaced,
    reset,
    get memoryOnly() {
      return !canPersist;
    },
    get storageKey() {
      return storageKey;
    },
  };
}
