// SPDX-License-Identifier: GPL-3.0-only
// Plain-English AI Designer explanations for BoardLab board states, diffs, DRC issues, and fab packages.

// KiCad escapes literal slashes inside net names. Only decode display text,
// keeping the original identifiers for selections, tool arguments and exports.
export function displayPcbText(text) {
  return String(text ?? '').replaceAll('{slash}', '/');
}

export function issueSeverity(issue) {
  return issue.severity === 'warning' ? 'Warning' : 'Error';
}

/**
 * Formats a millimetre value cleanly for display.
 * @param {number | null | undefined} v
 * @param {number} [digits=2]
 */
export function fmtMm(v, digits = 2) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return `${Number(v.toFixed(digits))} mm`;
}

export function fmtVias(count) {
  return `${count} via${count === 1 ? '' : 's'}`;
}

export function fmtOpenConnections(count) {
  return `${count} open connection${count === 1 ? '' : 's'}`;
}

export function fabricationWarning(count, hasCopperZones) {
  if (!count) return '';
  const action = hasCopperZones
    ? 'Refill copper zones in KiCad, route any remaining connections and regenerate the files before ordering.'
    : 'Finish routing and check the board before ordering.';
  return `${fmtOpenConnections(count)}. ${action}`;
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
      : `${fmtOpenConnections(s.open_connections)} across ${s.total_nets} net${s.total_nets === 1 ? '' : 's'}.`;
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

/** A net's tracks and vias as text, to tell a moved track from an unchanged one of equal length. */
function copperByNet(inspect) {
  const place = ([x, y]) => `${x.toFixed(4)},${y.toFixed(4)}`;
  const nets = new Map();
  const add = (id, text) => (nets.get(id) ?? nets.set(id, []).get(id)).push(text);
  for (const t of inspect?.traces || []) {
    for (let i = 1; i < t.pts.length; i++) {
      add(t.net_id, [t.layer, t.width_mm, ...[place(t.pts[i - 1]), place(t.pts[i])].sort()].join(' '));
    }
  }
  for (const v of inspect?.vias || []) add(v.net_id, `via ${place([v.x_mm, v.y_mm])} ${v.radius_mm} ${v.drill_mm}`);
  return id => (nets.get(id) || []).sort().join('|');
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
  const nextNets = new Map((nextInspect?.nets || []).map((x) => [x.name, x]));
  const changedNets = [];
  const copperBefore = copperByNet(baseInspect);
  const copperAfter = copperByNet(nextInspect);
  // Preserve the new board's order, then report nets that disappeared.
  for (const name of new Set([...nextNets.keys(), ...baseNets.keys()])) {
    const prev = baseNets.get(name);
    const net = nextNets.get(name);
    if (
      !prev || !net ||
      prev.pin_count !== net.pin_count ||
      prev.open_connections !== net.open_connections ||
      prev.trace_count !== net.trace_count ||
      prev.via_count !== net.via_count ||
      prev.has_pour !== net.has_pour ||
      Math.abs((prev.length_mm || 0) - (net.length_mm || 0)) > 0.01 ||
      copperBefore(prev.id) !== copperAfter(net.id)
    ) {
      changedNets.push({
        name,
        change: !prev ? 'added' : !net ? 'removed' : 'modified',
        pins_before: prev?.pin_count ?? 0,
        pins_after: net?.pin_count ?? 0,
        open_before: prev?.open_connections ?? 0,
        open_after: net?.open_connections ?? 0,
        traces_before: prev?.trace_count ?? 0,
        traces_after: net?.trace_count ?? 0,
        vias_before: prev?.via_count ?? 0,
        vias_after: net?.via_count ?? 0,
        length_before_mm: prev?.length_mm ?? 0,
        length_after_mm: net?.length_mm ?? 0,
        has_pour_before: !!prev?.has_pour,
        has_pour: !!net?.has_pour,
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

function explainCounts(diff) {
  const count = diff.changed_net_count;
  const open = diff.open_delta === 0
    ? `Open connections stayed at ${diff.open_after}`
    : `Open connections went from ${diff.open_before} to ${diff.open_after}`;
  if (!count) return `${open}. No net changed.`;
  const added = diff.changed_nets.filter(n => n.change === 'added').length;
  const removed = diff.changed_nets.filter(n => n.change === 'removed').length;
  const details = added || removed ? ` (${added} added, ${removed} removed)` : '';
  return `${open}. ${count} net${count === 1 ? '' : 's'} changed${details}.`;
}

export function explainRoutingDiff(diff, { engine, ms, applied = false } = {}) {
  const time = typeof ms === 'number' ? ` in ${(ms / 1000).toFixed(2)} s` : '';
  const done = engine === 'manual'
    ? 'The copper was edited by hand.'
    : `The ${engine === 'server' ? 'native server router' : 'local WebAssembly router'} finished${time}.`;
  const pourHint = diff.open_after > 0 ? 'Check whether a copper pour connects any remaining open nets. ' : '';
  return (
    `${done} ${explainCounts(diff)} ${pourHint}` +
    `The result has ${fmtVias(diff.vias_after)} and ${diff.length_after_mm.toFixed(1)} mm of copper traces. ` +
    (applied ? 'Routing has been applied.' : 'Review the highlighted proposal in the 2D view before applying.')
  );
}

// Revision deltas can come from a different schematic, even with no copper at all.
// Only a pending proposal has known engine and timing metadata here.
export function inspectDiff(previous, current, proposal, limit = 40) {
  if (!current?.board) throw new Error('No board is loaded.');
  if (!proposal && !previous?.board) {
    return { comparing: 'none', message: 'No pending proposal or prior board revision to compare.' };
  }
  const base = proposal ? current.revision : previous.revision;
  const target = proposal ? 'pending proposal' : `revision ${current.revision}`;
  const diff = proposal ? proposal.diff : computeBoardDiff(previous.board.inspect, current.board.inspect);
  const requested = Math.round(limit ?? 40);
  const maxNets = Number.isNaN(requested) ? 40 : Math.max(1, Math.min(200, requested));
  const explanation = proposal
    ? explainRoutingDiff(diff, proposal)
    : `${explainCounts(diff)} ` +
      `PCB revisions ${base} → ${current.revision} · trace segments ${diff.traces_before} → ${diff.traces_after}, vias ${diff.vias_before} → ${diff.vias_after}, ` +
      `trace length ${diff.length_before_mm} → ${diff.length_after_mm} mm.` +
      (current.project?.stale?.pcb ? ' The PCB is out of date. Recompile to include schematic changes.' : '');
  return {
    comparing: `revision ${base} -> ${target}`,
    base_revision: base,
    diff: { ...diff, changed_nets: diff.changed_nets.slice(0, maxNets) },
    explanation,
  };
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
    title: displayPcbText(issue.title),
    location_mm: issue.location_mm,
    layer: issue.layer,
    nets: issue.nets,
    items: issue.items,
    measured_mm: issue.measured_mm,
    limit_mm: issue.limit_mm,
    explanation: displayPcbText(`${issueSeverity(issue)} · ${plainWhy}${measure}`),
    recommended_action: issue.code === 'unconnected_items'
      ? 'Try more autorouting passes, or have an AI agent draw the missing track (add_track, add_via).'
      : displayPcbText(issue.suggestion),
  };
}

/**
 * Plain-English summary of a full DRC report.
 * @param {object} drc
 */
/** brief is for Checks, which lists the rules that are not checked. */
export function explainDrcSummary(drc, brief = false) {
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
  const count = drc.unsupported_rules?.length;
  if (brief) return `${status}${warn}.${count ? ` ${count} rule ${count === 1 ? 'type' : 'types'}, listed below, must be checked in KiCad.` : ''}`;
  return `${status}${warn}.${note}`;
}
