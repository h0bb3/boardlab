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
  const safe = String(str ?? '')
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ')
    .replace(/[\x00-\x1f\x7f]/g, ' ');
  return `"${safe}"`;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Transforms a footprint-local KiCad (Y-down) point by footprint origin (fx, fy) and
 * KiCad angle rotDeg (CCW in math Y-up, matching router/src/kicad.rs fp_local_to_board).
 */
function rotateFpLocal(fx, fy, rotDeg, lx, ly) {
  const rad = (Number(rotDeg) || 0) * (Math.PI / 180);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [fx + lx * cos + ly * sin, fy - lx * sin + ly * cos];
}

function rotatedBounds(w, h, rotDeg) {
  const rad = (Number(rotDeg) || 0) * (Math.PI / 180);
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  return [w * c + h * s, w * s + h * c];
}

function boxesOverlap(a, b, gap = 0.25) {
  return (
    Math.abs(a.x - b.x) < (a.w + b.w) * 0.5 + gap &&
    Math.abs(a.y - b.y) < (a.h + b.h) * 0.5 + gap
  );
}

/**
 * Compiles a BoardLab project into KiCad 9 `.kicad_pcb` and `.kicad_pro` UTF-8 strings.
 * Refuses compilation if ERC has errors unless `allowErcErrors: true` is explicitly passed.
 */
export function compileProjectToKicad(project, { allowErcErrors = false } = {}) {
  if (!project?.schematic?.symbols?.length) {
    throw new Error('Cannot compile an empty schematic to PCB.');
  }

  const requestedLayers = Number(project.meta?.board_mm?.layers ?? 2);
  if (requestedLayers !== 2) {
    throw new Error(
      `PCB compiler currently generates 2-layer KiCad boards (requested ${requestedLayers} layers). Set board_mm.layers to 2.`
    );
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
  const rawSlug = String(project.meta?.id || 'boardlab_design')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^[^a-z0-9]+/, '');
  const slug = rawSlug || 'boardlab_design';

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

  // Two-pass placement:
  //   Pass 1: validate & place all explicit `placement_mm` footprints + their rotated keepout boxes first.
  //   Pass 2: auto-place any additional symbols into open, non-overlapping slots respecting board edges & keepouts.
  const placedBoxes = []; // { ref, x, y, w, h }
  const keepoutBoxes = []; // { ref, x, y, w, h, polyPts, label }
  const placementsByRef = new Map();
  const explicitSyms = [];
  const autoSyms = [];

  for (const sym of project.schematic.symbols) {
    const fp = getFootprint(sym.footprint_id);
    if (!fp) {
      throw new Error(`Symbol ${sym.ref} has no valid footprint "${sym.footprint_id}".`);
    }
    if (
      sym.placement_mm &&
      typeof sym.placement_mm.x === 'number' &&
      Number.isFinite(sym.placement_mm.x) &&
      typeof sym.placement_mm.y === 'number' &&
      Number.isFinite(sym.placement_mm.y)
    ) {
      explicitSyms.push({ sym, fp, symDef: getSymbol(sym.symbol_id) });
    } else {
      autoSyms.push({ sym, fp, symDef: getSymbol(sym.symbol_id) });
    }
  }

  const edgeMargin = 0.8;

  for (const { sym, fp, symDef } of explicitSyms) {
    const rot = Number.isFinite(Number(sym.placement_mm.rot)) ? Number(sym.placement_mm.rot) : 0;
    const [cw, ch] = fp.courtyard_mm || [6, 6];
    const [bw, bh] = rotatedBounds(cw, ch, rot);
    if (bw + edgeMargin * 2 > width || bh + edgeMargin * 2 > height) {
      throw new Error(
        `Footprint ${sym.ref} (${bw.toFixed(1)}×${bh.toFixed(1)} mm) does not fit inside ${width}×${height} mm board outline.`
      );
    }
    const px = clamp(sym.placement_mm.x, bw * 0.5 + edgeMargin, width - bw * 0.5 - edgeMargin);
    const py = clamp(sym.placement_mm.y, bh * 0.5 + edgeMargin, height - bh * 0.5 - edgeMargin);
    const box = { ref: sym.ref, x: px, y: py, w: bw, h: bh };
    const clash = placedBoxes.find((b) => boxesOverlap(box, b, 0.1));
    if (clash) {
      throw new Error(
        `Board outline (${width}×${height} mm) is too tight: footprint ${sym.ref} overlaps ${clash.ref}. Increase enclosure_size or adjust placement.`
      );
    }
    placedBoxes.push(box);
    placementsByRef.set(sym.ref, { sym, symDef, fp, x: px, y: py, rot });

    if (fp.keepout_mm) {
      const ko = fp.keepout_mm;
      const localCorners = [
        [ko.x, ko.y],
        [ko.x + ko.w, ko.y],
        [ko.x + ko.w, ko.y + ko.h],
        [ko.x, ko.y + ko.h],
      ];
      const polyPts = localCorners.map(([lx, ly]) => {
        const [bx, by] = rotateFpLocal(px, py, rot, lx, ly);
        return [clamp(bx, 0.5, width - 0.5), clamp(by, 0.5, height - 0.5)];
      });
      const xs = polyPts.map((p) => p[0]);
      const ys = polyPts.map((p) => p[1]);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      keepoutBoxes.push({
        ref: sym.ref,
        x: (minX + maxX) * 0.5,
        y: (minY + maxY) * 0.5,
        w: maxX - minX,
        h: maxY - minY,
        polyPts,
        label: ko.label || 'Keepout',
      });
    }
  }

  // Pass 2: auto-place remaining footprints with strict edge margins, courtyard & keepout collision checks
  for (const { sym, fp, symDef } of autoSyms) {
    const [cw, ch] = fp.courtyard_mm || [6, 6];
    const minX = cw * 0.5 + 1.2;
    const maxX = width - cw * 0.5 - 1.2;
    const minY = ch * 0.5 + 1.2;
    const maxY = height - ch * 0.5 - 1.2;

    let found = null;
    outer: for (let gy = minY; gy <= maxY + 1e-6; gy += 2.0) {
      for (let gx = minX; gx <= maxX + 1e-6; gx += 2.5) {
        const cand = { ref: sym.ref, x: gx, y: gy, w: cw, h: ch };
        if (placedBoxes.some((b) => boxesOverlap(cand, b, 0.5))) continue;
        if (keepoutBoxes.some((k) => boxesOverlap(cand, k, 0.5))) continue;
        found = cand;
        break outer;
      }
    }
    if (!found) {
      throw new Error(
        `No collision-free board space remaining on ${width}×${height} mm outline to auto-place ${sym.ref} (${cw}×${ch} mm). Enlarge enclosure_size.`
      );
    }
    placedBoxes.push(found);
    placementsByRef.set(sym.ref, { sym, symDef, fp, x: found.x, y: found.y, rot: 0 });
  }

  const placements = project.schematic.symbols.map((s) => placementsByRef.get(s.ref));

  const lines = [];
  lines.push('(kicad_pcb');
  lines.push('  (version 20241229)');
  lines.push('  (generator "boardlab")');
  lines.push('  (generator_version "0.2.0")');
  lines.push('  (general (thickness 1.6))');
  lines.push('  (paper "A4")');
  lines.push('  (layers');
  lines.push('    (0 "F.Cu" signal)');
  lines.push('    (31 "B.Cu" signal)');
  lines.push('    (34 "B.Paste" user)');
  lines.push('    (35 "F.Paste" user)');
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

  // Keep the horizontal reference above the part when possible. For example, U3's
  // usual position on the Zigbee board prints over D1. Try the opposite edge
  // before falling back to the original position. This is not a silk DRC.
  const occupied = [...placedBoxes, ...keepoutBoxes];
  function referenceY(ref, x, y, rot, ch) {
    const w = ref.length * 1.1 + 0.2, h = 1.3;
    // The label stays horizontal on the board, even beside a turned footprint.
    const distance = ch * 0.5 + rotatedBounds(w, h, rot)[1] * 0.5 + 0.55;
    const box = dy => {
      const [cx, cy] = rotateFpLocal(x, y, rot, 0, dy);
      return { x: cx, y: cy, w, h };
    };
    const free = b => b.x >= w / 2 + 0.25 && b.x <= width - w / 2 - 0.25 &&
      b.y >= h / 2 + 0.25 && b.y <= height - h / 2 - 0.25 &&
      !occupied.some(other => boxesOverlap(b, other, 0.1));
    const dy = !free(box(-distance)) && free(box(distance)) ? distance : -distance;
    occupied.push(box(dy));
    return num(dy);
  }

  // Footprints + pads
  for (const { sym, fp, x, y, rot } of placements) {
    const [cw, ch] = fp.courtyard_mm || [5, 5];
    lines.push(`  (footprint ${q(fp.id)}`);
    lines.push('    (layer "F.Cu")');
    lines.push(`    (at ${num(x)} ${num(y)} ${num(rot)})`);
    lines.push(
      `    (property "Reference" ${q(sym.ref)} (at 0 ${referenceY(sym.ref, x, y, rot, ch)} 0) (layer "F.SilkS") (effects (font (size 0.9 0.9) (thickness 0.15))))`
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
  }

  // Emit rotated copper/via/pour keepout zones (e.g. 2.4 GHz Zigbee antenna keepout)
  for (const kz of keepoutBoxes) {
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
    for (const [kx, ky] of kz.polyPts) {
      lines.push(`        (xy ${num(kx)} ${num(ky)})`);
    }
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
    // Inspection reports geometry only. Reserve the RF label for known antenna zones.
    keepoutLabel: keepoutBoxes.length && keepoutBoxes.every(k => /\b(antenna|RF)\b/i.test(k.label))
      ? 'RF Keepout' : 'Keepout',
    kicadPcbText,
    kicadProText: JSON.stringify(kicadPro, null, 2) + '\n',
    summary: {
      board_mm: { width, height, layers: 2 },
      footprints: placements.length,
      nets: netDefs.length,
      keepout_zones: keepoutBoxes.length,
      erc_errors: erc.error_count,
      erc_warnings: erc.warning_count,
    },
  };
}
