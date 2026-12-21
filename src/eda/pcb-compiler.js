// SPDX-License-Identifier: GPL-3.0-only
// Compiles a verified BoardLab schematic + bound footprints into a real KiCad 9
// `.kicad_pcb` + `.kicad_pro` pair that freerouting-rs (WASM & native) can inspect,
// autoroute, DRC-check, and export to RS-274X Gerbers + Excellon drill files.

import { runErc } from './erc.js';
import { getFootprint, getSymbol } from './library.js';

function num(v) {
  return Number((Number(v) || 0).toFixed(4));
}

function q(str) {
  return `"${String(str ?? '').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Compiles a BoardLab project into KiCad 9 `.kicad_pcb` and `.kicad_pro` UTF-8 strings.
 * Refuses compilation if ERC has errors unless `allowErcErrors: true` is explicitly passed.
 */
export function compileProjectToKicad(project, { allowErcErrors = false } = {}) {
  if (!project?.schematic?.symbols?.length) {
    throw new Error('Cannot compile an empty schematic to PCB.');
  }

  const erc = runErc(project);
  if (!erc.passed && !allowErcErrors) {
    const top = erc.issues
      .filter((i) => i.severity === 'error')
      .slice(0, 3)
      .map((i) => `${i.id}: ${i.title}`)
      .join('; ');
    throw new Error(
      `ERC failed with ${erc.error_count} error(s) (${top}). Fix schematic ERC errors before compiling to PCB.`
    );
  }

  const width = Math.max(30, Number(project.meta?.board_mm?.width) || 52);
  const height = Math.max(18, Number(project.meta?.board_mm?.height) || 24);
  const slug = String(project.meta?.id || 'boardlab_design')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_');

  // Assign deterministic KiCad net IDs (1..N)
  const netDefs = [];
  const netByPin = new Map();
  let netSeq = 1;
  for (const net of project.schematic.nets || []) {
    if (!net.name || !net.pins?.length) continue;
    const id = netSeq++;
    netDefs.push({ id, name: net.name });
    for (const pinRef of net.pins) {
      netByPin.set(pinRef, { id, name: net.name });
    }
  }

  // Deterministic placement: use symbol.placement_mm when present, else auto-place in open grid slots.
  const placedBoxes = [];
  const placements = [];

  for (const sym of project.schematic.symbols) {
    const fp = getFootprint(sym.footprint_id);
    if (!fp) {
      throw new Error(`Symbol ${sym.ref} has no valid footprint "${sym.footprint_id}".`);
    }
    const symDef = getSymbol(sym.symbol_id);
    const [cw, ch] = fp.courtyard_mm || [6, 6];
    let px;
    let py;
    let rot = 0;

    if (sym.placement_mm && typeof sym.placement_mm.x === 'number' && typeof sym.placement_mm.y === 'number') {
      px = clamp(sym.placement_mm.x, cw * 0.5 + 0.8, width - cw * 0.5 - 0.8);
      py = clamp(sym.placement_mm.y, ch * 0.5 + 0.8, height - ch * 0.5 - 0.8);
      rot = Number(sym.placement_mm.rot) || 0;
    } else {
      // Grid search for non-overlapping slot left of any RF keepout
      px = 14;
      py = 12;
      outer: for (let gy = 3.5; gy <= height - 3.5; gy += 4.0) {
        for (let gx = 9.0; gx <= width - 15.0; gx += 5.0) {
          const overlaps = placedBoxes.some(
            (b) => Math.abs(gx - b.x) < (cw + b.w) * 0.5 + 1.0 && Math.abs(gy - b.y) < (ch + b.h) * 0.5 + 1.0
          );
          if (!overlaps) {
            px = gx;
            py = gy;
            break outer;
          }
        }
      }
    }

    placedBoxes.push({ x: px, y: py, w: cw, h: ch });
    placements.push({ sym, symDef, fp, x: px, y: py, rot });
  }

  const lines = [];
  lines.push('(kicad_pcb');
  lines.push('  (version 20241229)');
  lines.push('  (generator "boardlab")');
  lines.push('  (generator_version "0.2")');
  lines.push('  (general (thickness 1.6))');
  lines.push('  (paper "A4")');
  lines.push('  (layers');
  lines.push('    (0 "F.Cu" signal)');
  lines.push('    (31 "B.Cu" signal)');
  lines.push('    (36 "B.SilkS" user "B.Silkscreen")');
  lines.push('    (37 "F.SilkS" user "F.Silkscreen")');
  lines.push('    (38 "B.Mask" user)');
  lines.push('    (39 "F.Mask" user)');
  lines.push('    (44 "Edge.Cuts" user)');
  lines.push('    (46 "B.CrtYd" user "B.Courtyard")');
  lines.push('    (47 "F.CrtYd" user "F.Courtyard")');
  lines.push('    (48 "B.Fab" user)');
  lines.push('    (49 "F.Fab" user)');
  lines.push('  )');
  lines.push('  (setup');
  lines.push('    (pad_to_mask_clearance 0.05)');
  lines.push('  )');
  lines.push('  (net 0 "")');
  for (const n of netDefs) {
    lines.push(`  (net ${n.id} ${q(n.name)})`);
  }

  // Board outline rectangle on Edge.Cuts
  lines.push(
    `  (gr_rect (start 0 0) (end ${num(width)} ${num(height)}) (stroke (width 0.15) (type solid)) (fill none) (layer "Edge.Cuts"))`
  );

  // Footprints + pads
  const keepoutZones = [];
  for (const { sym, fp, x, y, rot } of placements) {
    const [cw, ch] = fp.courtyard_mm || [5, 5];
    lines.push(`  (footprint ${q(fp.id)}`);
    lines.push('    (layer "F.Cu")');
    lines.push(`    (at ${num(x)} ${num(y)} ${num(rot)})`);
    lines.push(
      `    (property "Reference" ${q(sym.ref)} (at 0 ${num(-ch * 0.5 - 1.2)} 0) (layer "F.SilkS") (effects (font (size 0.9 0.9) (thickness 0.15))))`
    );
    lines.push(
      `    (property "Value" ${q(sym.value || sym.part_id || fp.id)} (at 0 ${num(ch * 0.5 + 1.2)} 0) (layer "F.Fab") (effects (font (size 0.8 0.8) (thickness 0.12))))`
    );
    lines.push(
      `    (fp_rect (start ${num(-cw * 0.5)} ${num(-ch * 0.5)}) (end ${num(cw * 0.5)} ${num(ch * 0.5)}) (stroke (width 0.05) (type solid)) (fill none) (layer "F.CrtYd"))`
    );

    for (const pad of fp.pads) {
      const assigned = netByPin.get(`${sym.ref}.${pad.number}`);
      const netExpr = assigned ? `(net ${assigned.id} ${q(assigned.name)})` : '(net 0 "")';
      if (pad.type === 'thru_hole') {
        const drill = pad.drill ?? Math.min(pad.w, pad.h) * 0.55;
        lines.push(
          `    (pad ${q(pad.number)} thru_hole ${pad.shape || 'circle'} (at ${num(pad.x)} ${num(pad.y)}) (size ${num(pad.w)} ${num(pad.h)}) (drill ${num(drill)}) (layers "*.Cu" "*.Mask") ${netExpr})`
        );
      } else {
        lines.push(
          `    (pad ${q(pad.number)} smd ${pad.shape || 'rect'} (at ${num(pad.x)} ${num(pad.y)}) (size ${num(pad.w)} ${num(pad.h)}) (layers "F.Cu" "F.Paste" "F.Mask") ${netExpr})`
        );
      }
    }
    lines.push('  )');

    // Collect footprint RF antenna keepout in board coordinates
    if (fp.keepout_mm) {
      const ko = fp.keepout_mm;
      const x0 = clamp(x + ko.x, 0.5, width - 0.5);
      const y0 = clamp(y + ko.y, 0.5, height - 0.5);
      const x1 = clamp(x + ko.x + ko.w, 0.5, width - 0.5);
      const y1 = clamp(y + ko.y + ko.h, 0.5, height - 0.5);
      keepoutZones.push({ x0, y0, x1, y1, label: ko.label || 'Keepout' });
    }
  }

  // Emit copper/via/pour keepout zones (e.g. 2.4 GHz Zigbee antenna keepout)
  for (const kz of keepoutZones) {
    lines.push('  (zone');
    lines.push('    (net 0)');
    lines.push('    (net_name "")');
    lines.push('    (layers "F.Cu" "B.Cu")');
    lines.push('    (keepout');
    lines.push('      (tracks not_allowed)');
    lines.push('      (vias not_allowed)');
    lines.push('      (pads not_allowed)');
    lines.push('      (copperpour not_allowed)');
    lines.push('      (footprints not_allowed)');
    lines.push('    )');
    lines.push('    (polygon');
    lines.push('      (pts');
    lines.push(`        (xy ${num(kz.x0)} ${num(kz.y0)})`);
    lines.push(`        (xy ${num(kz.x1)} ${num(kz.y0)})`);
    lines.push(`        (xy ${num(kz.x1)} ${num(kz.y1)})`);
    lines.push(`        (xy ${num(kz.x0)} ${num(kz.y1)})`);
    lines.push('      )');
    lines.push('    )');
    lines.push('  )');
  }

  lines.push(')');
  const kicadPcbText = lines.join('\n') + '\n';

  const powerAssignments = {};
  for (const n of netDefs) {
    if (/^(VBUS|3V3|5V|GND|VDD)$/i.test(n.name)) {
      powerAssignments[n.name] = 'Power';
    }
  }

  const kicadPro = {
    meta: { filename: `${slug}.kicad_pro`, version: 1 },
    board: {
      design_settings: {
        rules: {
          min_clearance: 0.18,
          min_track_width: 0.2,
          min_via_diameter: 0.6,
          min_through_hole_diameter: 0.3,
          min_hole_to_hole: 0.25,
          min_copper_edge_clearance: 0.35,
        },
      },
    },
    net_settings: {
      classes: [
        {
          name: 'Default',
          clearance: 0.2,
          track_width: 0.25,
          via_diameter: 0.7,
          via_drill: 0.35,
        },
        {
          name: 'Power',
          clearance: 0.2,
          track_width: 0.4,
          via_diameter: 0.8,
          via_drill: 0.4,
        },
      ],
      netclass_assignments: powerAssignments,
    },
  };

  return {
    filename: `${slug}.kicad_pcb`,
    proFilename: `${slug}.kicad_pro`,
    kicadPcbText,
    kicadProText: JSON.stringify(kicadPro, null, 2) + '\n',
    summary: {
      board_mm: { width, height, layers: 2 },
      footprints: placements.length,
      nets: netDefs.length,
      keepout_zones: keepoutZones.length,
      erc_errors: erc.error_count,
      erc_warnings: erc.warning_count,
    },
  };
}
