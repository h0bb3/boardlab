// SPDX-License-Identifier: GPL-3.0-only
// Plain-English AI Designer explanations for Kortlabbet board states, diffs, DRC issues, and fab packages.

/**
 * Formats a millimetre value cleanly for display.
 * @param {number | null | undefined} v
 * @param {number} [digits=2]
 */
export function fmtMm(v, digits = 2) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${Number(v.toFixed(digits))} mm`;
}

/**
 * Summarizes a loaded board in plain English for the AI Designer panel and MCP responses.
 * @param {object} inspect
 */
export function explainBoardSummary(inspect) {
  if (!inspect) return 'No board is loaded yet. Load a KiCad .kicad_pcb, a Specctra .dsn, or pick a demo board.';
  const s = inspect.stats || {};
  const b = inspect.bounds_mm || {};
  const formatNote =
    inspect.format === 'dsn'
      ? 'Loaded from Specctra DSN (routing exchange format — solder-mask openings and full zone rules require the original .kicad_pcb).'
      : 'Loaded from native KiCad .kicad_pcb with board rules and copper zones.';
  const openText =
    s.open_connections === 0
      ? 'All connections are currently routed.'
      : `${s.open_connections} open connections remain to be routed across ${s.total_nets} nets.`;
  const pourText =
    s.pour_zones > 0
      ? ` The board includes ${s.pour_zones} copper pour zone${s.pour_zones === 1 ? '' : 's'}.`
      : '';
  return (
    `${inspect.design_name}: ${fmtMm(b.width, 1)} × ${fmtMm(b.height, 1)}, ` +
    `${s.signal_layers} signal layers, ${s.total_components} components (${s.total_pins} pads). ` +
    `${openText}${pourText} ${formatNote}`
  );
}

/**
 * Computes a structured diff between a base inspect snapshot and a candidate/routed inspect snapshot.
 * @param {object} baseInspect
 * @param {object} nextInspect
 */
export function computeBoardDiff(baseInspect, nextInspect) {
  const b = baseInspect?.stats || {};
  const n = nextInspect?.stats || {};
  const baseNets = new Map((baseInspect?.nets || []).map((x) => [x.name, x]));
  const changedNets = [];
  for (const net of nextInspect?.nets || []) {
    const prev = baseNets.get(net.name);
    if (
      !prev ||
      prev.open_connections !== net.open_connections ||
      prev.trace_count !== net.trace_count ||
      prev.via_count !== net.via_count ||
      Math.abs((prev.length_mm || 0) - (net.length_mm || 0)) > 0.01
    ) {
      changedNets.push({
        name: net.name,
        open_before: prev?.open_connections ?? 0,
        open_after: net.open_connections ?? 0,
        vias_before: prev?.via_count ?? 0,
        vias_after: net.via_count ?? 0,
        length_before_mm: prev?.length_mm ?? 0,
        length_after_mm: net.length_mm ?? 0,
        has_pour: !!net.has_pour,
      });
    }
  }
  const openBefore = b.open_connections ?? 0;
  const openAfter = n.open_connections ?? 0;
  const viasBefore = b.total_vias ?? 0;
  const viasAfter = n.total_vias ?? 0;
  const lenBefore = b.total_length_mm ?? 0;
  const lenAfter = n.total_length_mm ?? 0;
  return {
    open_before: openBefore,
    open_after: openAfter,
    open_delta: openAfter - openBefore,
    vias_before: viasBefore,
    vias_after: viasAfter,
    vias_delta: viasAfter - viasBefore,
    traces_before: b.total_traces ?? 0,
    traces_after: n.total_traces ?? 0,
    length_before_mm: Number(lenBefore.toFixed(2)),
    length_after_mm: Number(lenAfter.toFixed(2)),
    length_delta_mm: Number((lenAfter - lenBefore).toFixed(2)),
    changed_net_count: changedNets.length,
    changed_nets: changedNets,
  };
}

/**
 * Plain-English explanation of a routing result and diff.
 * @param {object} diff
 * @param {object} [meta]
 */
export function explainRoutingDiff(diff, meta = {}) {
  const engineLabel =
    meta.engine === 'server'
      ? 'native multi-threaded server router'
      : 'local in-browser WebAssembly router';
  const timeText = typeof meta.ms === 'number' ? ` in ${(meta.ms / 1000).toFixed(2)} s` : '';
  const solved = diff.open_before - diff.open_after;
  const completion =
    diff.open_after === 0
      ? `All ${diff.open_before} connections are now routed cleanly`
      : `Routed ${solved} of ${diff.open_before} connections (${diff.open_after} still open — check if a copper pour carries a remaining net)`;
  return (
    `${completion} using the ${engineLabel}${timeText}. ` +
    `Result: ${diff.vias_after} vias, ${diff.length_after_mm.toFixed(1)} mm total copper length across ${diff.changed_net_count} changed nets. ` +
    `Review the highlighted proposal in the 2D view before applying.`
  );
}

/**
 * Plain-English designer explanation for a specific DRC issue.
 * @param {object} issue
 */
export function explainDrcIssue(issue) {
  if (!issue) return 'No DRC issue selected.';
  const loc = Array.isArray(issue.location_mm)
    ? `at (${Number(issue.location_mm[0]).toFixed(2)}, ${Number(issue.location_mm[1]).toFixed(2)}) mm`
    : '';
  const layer = issue.layer ? ` on ${issue.layer}` : '';
  const nets = issue.nets?.length ? ` affecting net ${issue.nets.join(', ')}` : '';
  const measure =
    issue.measured_mm !== null && issue.measured_mm !== undefined && issue.limit_mm !== null && issue.limit_mm !== undefined
      ? ` Measured ${fmtMm(issue.measured_mm, 3)} against rule limit ${fmtMm(issue.limit_mm, 3)}.`
      : '';

  let plainWhy = issue.message;
  if (issue.code === 'pour_unfilled_connection') {
    plainWhy =
      `This net has a copper pour zone that connects its pads once polygons are refilled. ` +
      `The router deliberately avoided laying redundant traces over the pour. Refill zones in KiCad to confirm zero isolated islands.`;
  } else if (issue.code === 'track_dangling') {
    plainWhy =
      `A copper track ends in open space${layer} ${loc}${nets} without landing on a pad, via, or same-net trace. ` +
      `Loose copper stubs act as unintended antennas and can trigger fab warnings.`;
  } else if (issue.code === 'edge_clearance') {
    plainWhy =
      `A routed copper track comes too close to the cut edge of the PCB${layer} ${loc}${nets}. ` +
      `During depaneling/routing at the factory, exposed copper near the edge can short or delaminate.`;
  } else if (issue.code === 'clearance') {
    plainWhy =
      `Copper on ${issue.nets?.join(', ') || 'this net'}${layer} ${loc} violates minimum spacing to a neighboring pad, trace, hole, or keepout area. ` +
      `Fabrication tolerances could bridge this gap into a short circuit.`;
  } else if (issue.code === 'unconnected_items') {
    plainWhy =
      `Net ${issue.nets?.join(', ') || ''} is split into disconnected islands ${loc}. ` +
      `The circuit will not function electrically until all pads of this net are joined.`;
  }

  return {
    id: issue.id,
    severity: issue.severity,
    code: issue.code,
    rule: issue.rule,
    title: issue.title,
    location_mm: issue.location_mm,
    layer: issue.layer,
    nets: issue.nets,
    items: issue.items,
    measured_mm: issue.measured_mm,
    limit_mm: issue.limit_mm,
    explanation: `${plainWhy}${measure}`,
    recommended_action: issue.suggestion,
  };
}

/**
 * Plain-English summary of a full DRC report.
 * @param {object} drc
 */
export function explainDrcSummary(drc) {
  if (!drc) return 'DRC has not been run on this revision yet.';
  const status = drc.passed
    ? `DRC passed with 0 errors`
    : `DRC found ${drc.error_count} error${drc.error_count === 1 ? '' : 's'}`;
  const warn =
    drc.warning_count > 0
      ? ` and ${drc.warning_count} warning${drc.warning_count === 1 ? '' : 's'}`
      : ' and 0 warnings';
  const note = drc.unsupported_rules?.length
    ? ` Note: ${drc.unsupported_rules.length} check categories (such as silkscreen clearance and full KiCad polygon refill) are outside the built-in checker and should be verified in KiCad before production.`
    : '';
  return `${status}${warn}.${note}`;
}
