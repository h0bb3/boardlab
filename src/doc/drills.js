// SPDX-License-Identifier: GPL-3.0-only
// Drill table and hole map: extracts vias, PTH pads, NPTH mounting holes, and
// oval slots from KiCad .kicad_pcb bytes and router inspections (including DSN),
// groups them by size and type, and exports RFC 4180 Drill CSV.

import { csv } from './csv.js';
import { place } from './hidden.js';
import { child, children, parse, topLevelForms } from './kicad.js';
import { fileSlug } from './project-file.js';

const TYPE_ORDER = { Via: 0, PTH: 1, NPTH: 2, Slot: 3 };
const SLOT_EPS_MM = 1e-4;

const roundMm = (v, places = 3) => {
  const n = Number(Number(v).toFixed(places));
  return Object.is(n, -0) ? 0 : n;
};

function fmtDim(mm) {
  const rounded = roundMm(mm, 3);
  const fixed3 = rounded.toFixed(3);
  return fixed3.endsWith('0') ? rounded.toFixed(2) : fixed3;
}

function normalizeAngle(deg) {
  let a = ((Number(deg) || 0) % 180 + 180) % 180;
  if (Math.abs(a - 180) < 1e-6) a = 0;
  return roundMm(a, 2);
}

/** The drill of every via in file order. KiCad 5 leaves it out when it is the net class's own.
 * A via without either gives a value that is not above 0. */
export function viaDrills(text) {
  const vias = [], nets = new Map(), byNet = new Map();
  let standard = null;
  for (const [start, end] of topLevelForms(text)) {
    const head = /^\(\s*(\w+)/.exec(text.slice(start, start + 32))?.[1];
    if (head !== 'via' && head !== 'net' && head !== 'net_class') continue;
    const node = parse(text.slice(start, end));
    if (head === 'via') {
      if (child(node, 'at')) vias.push({ drill: Number(child(node, 'drill')?.[1]), micro: node.includes('micro'), net: child(node, 'net')?.[1] });
    } else if (head === 'net') {
      nets.set(node[1], node[2]);
    } else {
      const drills = ['via_drill', 'uvia_drill'].map((k) => Number(child(node, k)?.[1]));
      if (node[1] === 'Default') standard = drills;
      for (const [, name] of children(node, 'add_net')) byNet.set(name, drills);
    }
  }
  return vias.map((v) => v.drill || (standard && (byNet.get(nets.get(v.net)) ?? standard)[v.micro ? 1 : 0]));
}

// The same holes as the Excellon files (router/src/fabsrc.rs).
function readKicadDrills(boardBytes) {
  const text = new TextDecoder().decode(boardBytes);
  const holes = [];
  for (const [start, end] of topLevelForms(text)) {
    const head = /^\(\s*(\w+)/.exec(text.slice(start, start + 32))?.[1];
    if (head !== 'footprint' && head !== 'module') continue;
    const fp = parse(text.slice(start, end));
    const at = child(fp, 'at');
    if (!at) continue;
    const origin = [Number(at[1]), Number(at[2])];
    const turn = Number(at[3] ?? 0);
    const ref =
      children(fp, 'property').find((n) => n[1] === 'Reference')?.[2] ||
      children(fp, 'fp_text').find((n) => n[1] === 'reference')?.[2] ||
      '';

    for (const pad of children(fp, 'pad')) {
      const drillNode = child(pad, 'drill');
      if (!drillNode) continue;
      const nums = drillNode
        .slice(1)
        .filter((v) => typeof v === 'string')
        .map(Number)
        .filter((v) => Number.isFinite(v) && v > 0);
      if (!nums.length) continue;

      const w = nums[0];
      const h = nums[1] ?? w;
      const padAt = child(pad, 'at');
      if (!padAt) continue;
      const padLocal = [Number(padAt[1]), Number(padAt[2])];
      // KiCad saves pad rotation as its total board-space CCW angle.
      // Any (drill ... (offset ox oy)) shifts the copper pad, not the drill centre.
      const padAngle = Number(padAt[3] ?? 0);
      const [[x, y]] = place({ pts: [padLocal] }, origin, turn).pts;

      const padType = pad[2];
      const plated = padType !== 'np_thru_hole';
      const isSlot = Math.abs(w - h) > SLOT_EPS_MM;
      const minor = roundMm(Math.min(w, h), 3);
      const major = roundMm(Math.max(w, h), 3);
      // In board Y-up coordinates, pad local +X points at +padAngle and local +Y at padAngle - 90.
      const majorAngle = isSlot ? normalizeAngle(w >= h ? padAngle : padAngle - 90) : 0;

      holes.push({
        x_mm: roundMm(x, 4),
        y_mm: roundMm(y, 4),
        diameter_mm: minor,
        slot_length_mm: isSlot ? major : null,
        angle_deg: majorAngle,
        type: isSlot ? 'Slot' : plated ? 'PTH' : 'NPTH',
        plated,
        ref,
      });
    }
  }
  return { holes, drills: viaDrills(text) };
}

function collectHoles(board) {
  const inspect = board?.inspect;
  if (!inspect) return [];
  const boardBytes = board?.boardBytes || null;
  const isKicad = inspect.format === 'kicad_pcb' && Boolean(boardBytes);

  const holes = [];
  // The router keeps one drill size for vias that are nearly alike, so take each via's own.
  // The inspection lists them in the file's order.
  let own = [];
  if (isKicad) {
    const read = readKicadDrills(boardBytes);
    holes.push(...read.holes);
    if (read.drills.length === inspect.vias?.length) own = read.drills;
  } else {
    for (const p of inspect.pads || []) {
      const d = Number(p.drill_mm || 0);
      if (!(d > 0)) continue;
      holes.push({
        x_mm: roundMm(p.x_mm, 4),
        y_mm: roundMm(p.y_mm, 4),
        diameter_mm: roundMm(d, 3),
        slot_length_mm: null,
        angle_deg: 0,
        type: 'PTH',
        plated: true,
        ref: p.comp_ref || '',
      });
    }
  }

  for (const [i, v] of (inspect.vias || []).entries()) {
    const drill = own[i] || Number(v.drill_mm);
    const d = drill > 0 ? drill : 0.3;
    holes.push({
      x_mm: roundMm(v.x_mm, 4),
      y_mm: roundMm(v.y_mm, 4),
      diameter_mm: roundMm(d, 3),
      slot_length_mm: null,
      angle_deg: 0,
      type: 'Via',
      plated: true,
      ref: '',
    });
  }

  return holes;
}

function holeBounds(holes) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const h of holes) {
    const r = (h.slot_length_mm || h.diameter_mm) * 0.5;
    if (h.x_mm - r < minX) minX = h.x_mm - r;
    if (h.y_mm - r < minY) minY = h.y_mm - r;
    if (h.x_mm + r > maxX) maxX = h.x_mm + r;
    if (h.y_mm + r > maxY) maxY = h.y_mm + r;
  }
  return Number.isFinite(minX) ? [roundMm(minX, 4), roundMm(minY, 4), roundMm(maxX, 4), roundMm(maxY, 4)] : null;
}

/**
 * Summarize and group all drill holes and slots on a PCB.
 * Accepts `{ inspect, boardBytes, filename }` (approved revision or active preview).
 */
export function summarizeDrills(board) {
  const inspect = board?.inspect || null;
  const dsnPartial = inspect?.format === 'dsn';
  const raw = collectHoles(board);
  const byKey = new Map();

  for (const hole of raw) {
    const sizeKey = hole.slot_length_mm
      ? `${hole.diameter_mm.toFixed(3)}x${hole.slot_length_mm.toFixed(3)}`
      : hole.diameter_mm.toFixed(3);
    const id = `${hole.type}|${hole.plated ? 'P' : 'N'}|${sizeKey}`;
    let group = byKey.get(id);
    if (!group) {
      group = {
        id,
        tool: '',
        diameter_mm: hole.diameter_mm,
        slot_length_mm: hole.slot_length_mm,
        slot_mm: hole.slot_length_mm ? `${hole.diameter_mm}x${hole.slot_length_mm}` : '',
        size_label: hole.slot_length_mm
          ? `${fmtDim(hole.diameter_mm)} × ${fmtDim(hole.slot_length_mm)} mm`
          : `${fmtDim(hole.diameter_mm)} mm`,
        type: hole.type,
        plated: hole.plated,
        count: 0,
        bounds_mm: null,
        holes: [],
      };
      byKey.set(id, group);
    }
    group.holes.push(hole);
  }

  const groups = [...byKey.values()].sort((a, b) => {
    if (a.diameter_mm !== b.diameter_mm) return a.diameter_mm - b.diameter_mm;
    const al = a.slot_length_mm || 0;
    const bl = b.slot_length_mm || 0;
    if (al !== bl) return al - bl;
    const to = (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9);
    if (to) return to;
    if (a.plated !== b.plated) return a.plated ? -1 : 1;
    return a.id.localeCompare(b.id, 'en');
  });

  const byType = { Via: 0, PTH: 0, NPTH: 0, Slot: 0 };
  const uniqueSizes = new Set();
  let platedCount = 0;
  let unplatedCount = 0;

  groups.forEach((g, idx) => {
    g.tool = `T${idx + 1}`;
    g.holes.sort((a, b) => a.x_mm - b.x_mm || a.y_mm - b.y_mm || a.angle_deg - b.angle_deg);
    g.count = g.holes.length;
    g.bounds_mm = holeBounds(g.holes);
    byType[g.type] = (byType[g.type] || 0) + g.count;
    if (g.plated) platedCount += g.count;
    else unplatedCount += g.count;
    uniqueSizes.add(g.slot_length_mm ? `${g.diameter_mm.toFixed(3)}x${g.slot_length_mm.toFixed(3)}` : g.diameter_mm.toFixed(3));
  });

  return {
    total_holes: raw.length,
    unique_sizes: uniqueSizes.size,
    tool_count: groups.length,
    plated_count: platedCount,
    unplated_count: unplatedCount,
    by_type: byType,
    dsn_partial: dsnPartial,
    groups,
  };
}

/** Generate RFC 4180 Drill CSV with dot decimal separator regardless of locale. */
export function drillsCsv(summary) {
  const groups = summary?.groups || [];
  const rows = [
    ['tool', 'diameter_mm', 'slot_mm', 'type', 'plated', 'count'],
    ...groups.map((g) => [
      g.tool,
      g.diameter_mm,
      g.slot_mm,
      g.type,
      g.plated,
      g.count,
    ]),
  ];
  return csv(rows);
}

/** Build the Drill CSV filename, text, and structured summary for Export / MCP. */
export function exportDrills(board) {
  if (!board?.inspect) throw new Error('No board is loaded.');
  const summary = summarizeDrills(board);
  const rawName = String(board.filename || board.inspect.design_name || 'board')
    .split(/[/\\]/)
    .pop()
    .replace(/\.(kicad_pcb|dsn)$/i, '');
  const filename = `${fileSlug(rawName)}-drills.csv`;
  const text = drillsCsv(summary);
  const compactGroups = summary.groups.map((g) => ({
    tool: g.tool,
    diameter_mm: g.diameter_mm,
    slot_mm: g.slot_mm,
    type: g.type,
    plated: g.plated,
    count: g.count,
  }));
  const fullGroups = summary.groups.map((g, i) => ({
    ...compactGroups[i],
    coordinates_mm: g.holes.map((h) => [h.x_mm, h.y_mm]),
  }));
  const baseInfo = {
    total_holes: summary.total_holes,
    unique_sizes: summary.unique_sizes,
    tool_count: summary.tool_count,
    plated_count: summary.plated_count,
    unplated_count: summary.unplated_count,
    by_type: summary.by_type,
    dsn_partial: summary.dsn_partial,
    tool_numbering_note: 'Table tool IDs (T1..Tn) group by size, type, and plating and may differ from Excellon .drl tool numbers.',
  };
  return {
    filename,
    text,
    summary,
    info: { ...baseInfo, groups: fullGroups },
    compactInfo: {
      ...baseInfo,
      coordinates_omitted: true,
      coordinates_note: 'Per-hole coordinates omitted to stay within the 64 KiB response limit.',
      groups: compactGroups,
    },
  };
}

/**
 * Fit an export_files({ kind: "drills" }) response payload within the 64 KiB limit.
 * Omits per-hole coordinates_mm when needed (for both inline and download responses),
 * and rejects oversized CSV text unless download: true is passed.
 */
export function buildDrillsResponse(exported, meta, { inlineText = false, limitBytes = 65_536 } = {}) {
  const enc = new TextEncoder();
  const full = { ...meta, ...exported.info, ...(inlineText ? { text: exported.text } : {}) };
  if (enc.encode(JSON.stringify(full)).length <= limitBytes) return full;
  const compact = { ...meta, ...exported.compactInfo, ...(inlineText ? { text: exported.text } : {}) };
  if (enc.encode(JSON.stringify(compact)).length <= limitBytes) return compact;
  if (inlineText) {
    throw new Error(
      `The inline export limit is 64 KiB (${exported.filename} is ${meta.bytes} bytes). Pass download: true.`
    );
  }
  return compact;
}
