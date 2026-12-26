// SPDX-License-Identifier: GPL-3.0-only
// Assembly data shared by the 3D inspector and the pick-and-place download.
import { getPart } from '../eda/library.js';
import { csv } from './csv.js';
import { child, children, parse, topLevelForms } from './kicad.js';

// For KiCad the router groups pins by reference. It reports an empty
// footprint, a guessed side and zero rotation even on rotated footprints.
// Read the missing fields from the same board, including legacy modules.
function footprintInfo(bytes) {
  const text = new TextDecoder().decode(bytes);
  const info = new Map();
  for (const [start, end] of topLevelForms(text)) {
    if (!/^\(\s*(footprint|module)\s/.test(text.slice(start, start + 32))) continue;
    const fp = parse(text.slice(start, end));
    const prop = name => children(fp, 'fp_text').find(n => n[1] === name.toLowerCase())?.[2]
      || children(fp, 'property').find(n => n[1] === name)?.[2];
    const ref = prop('Reference');
    if (!ref) continue;
    const attrs = child(fp, 'attr') || [];
    const dnp = attrs.includes('dnp');
    const excluded = attrs.includes('exclude_from_pos_files') || dnp || attrs.includes('virtual');
    const previous = info.get(ref);
    if (previous && excluded) continue; // Mounting holes can share a reference.
    const at = child(fp, 'at');
    // Some through-hole footprints start at a lead (ECC83 R1, for
    // example). Only then prefer the inspection's pin centre to the
    // placement origin. A connector or RF module can have all pads
    // on one edge and a very different pick-up point.
    const onLead = children(fp, 'pad').some(pad => {
      const xy = child(pad, 'at');
      return pad[2] === 'thru_hole' && Number(xy?.[1]) === 0 && Number(xy?.[2]) === 0;
    });
    info.set(ref, {
      footprint: fp[1], value: prop('Value'), rotation: Number(at?.[3] ?? 0),
      point: at && !onLead ? [Number(at[1]), -Number(at[2])] : null,
      back: child(fp, 'layer')?.[1] === 'B.Cu',
      excluded, dnp, duplicate: previous && !previous.excluded,
    });
  }
  return info;
}

export function placements(inspect, symbols = [], boardBytes) {
  const info = inspect.format === 'kicad_pcb' && boardBytes ? footprintInfo(boardBytes) : null;
  const byRef = new Map(symbols.map(sym => [sym.ref, sym]));
  const parts = new Map();
  for (const c of inspect.components || []) {
    const ref = c.ref_des;
    const sym = byRef.get(ref), fp = info?.get(ref);
    const part = getPart(sym?.part_id);
    const angle = fp?.rotation ?? sym?.placement_mm?.rot ?? c.rotation_deg ?? 0;
    const footprint = fp?.footprint || sym?.footprint_id || c.footprint || '';
    const back = fp?.back ?? (c.side === 'back');
    parts.set(ref, {
      ref, value: sym?.value || fp?.value || '', package: part?.package || footprint,
      mpn: part?.mpn || '', lcsc: part?.lcsc || '',
      side: back ? 'Bottom' : 'Top', point_mm: fp?.point ?? [c.x_mm, c.y_mm],
      rotation_deg: Number(((angle % 360 + 360) % 360).toFixed(6)) % 360,
      excluded: !!fp?.excluded, dnp: !!fp?.dnp, ambiguous: !!(info && !fp) || !!fp?.duplicate || parts.has(ref),
    });
  }
  return parts;
}

// Imported text may be interpreted as a spreadsheet formula. Leave signed
// numeric coordinates alone so the file retains the Gerbers' Y-up origin.
const literal = s => /^\s*[=+@-]/.test(s) ? "'" + s : s;

export function cplCsv({ inspect, boardBytes }, symbols) {
  if (inspect.format !== 'kicad_pcb') throw new Error('CPL needs a KiCad PCB with placement data.');
  const rows = [['Designator', 'Val', 'Package', 'Mid X', 'Mid Y', 'Rotation', 'Layer']];
  for (const p of placements(inspect, symbols, boardBytes).values()) {
    if (p.excluded) continue;
    if (p.ambiguous || !p.ref) throw new Error('CPL needs a unique reference for every footprint.');
    if (![...p.point_mm, p.rotation_deg].every(Number.isFinite)) {
      throw new Error(`Missing placement for ${p.ref}.`);
    }
    rows.push([literal(p.ref), literal(p.value), literal(p.package), ...p.point_mm, p.rotation_deg, p.side]);
  }
  if (rows.length === 1) throw new Error('This board has no components for placement.');
  return csv(rows);
}
