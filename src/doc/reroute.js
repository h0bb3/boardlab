// SPDX-License-Identifier: GPL-3.0-only
// Route marked copper again and nothing else. The browser tab and headless MCP pass in their own
// router, so both give the same proposal.

import { copperIn, copperSelection, padBox, ripUp, trackKey, viaKey } from './copper.js';
import { computeBoardDiff, displayPcbText, fmtMm, fmtOpenConnections, fmtVias } from './explain.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

const middle = t => [(t.from[0] + t.to[0]) / 2, (t.from[1] + t.to[1]) / 2];
const span = t => Math.hypot(t.to[0] - t.from[0], t.to[1] - t.from[1]);

function covers(track, [x, y]) {
  const [ax, ay] = track.from;
  const dx = track.to[0] - ax;
  const dy = track.to[1] - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy) < 2e-3;
}

// The router can split or join straight pieces, so compare where the copper runs.
function samePath(before, after) {
  const drawn = (tracks, on) => tracks.every(t => [t.from, middle(t), t.to]
    .every(p => on.some(o => o.net === t.net && o.layer === t.layer && covers(o, p))));
  const holes = copper => copper.vias.map(v => v.at.join()).sort().join(' ');
  return holes(before) === holes(after) && drawn(before.tracks, after.tracks) && drawn(after.tracks, before.tracks);
}

export function isBox(box) {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) && box[0] < box[2] && box[1] < box[3];
}

const isNames = list => Array.isArray(list) && list.every(name => typeof name === 'string');

function checkArgs({ goal, avoid, avoid_area_mm: avoidArea, margin_mm: margin, nets, area_mm: area }) {
  if (goal !== undefined && !['reroute', 'shorter'].includes(goal)) throw new Error('goal must be "reroute" or "shorter".');
  if (nets !== undefined && !isNames(nets)) throw new Error('nets must be a list of net names.');
  if (avoid !== undefined && !isNames(avoid)) throw new Error('avoid must be a list of component references or "keepouts".');
  if (area !== undefined && !isBox(area)) throw new Error('area_mm must be [min_x, min_y, max_x, max_y] in millimetres.');
  if (avoidArea !== undefined && !isBox(avoidArea)) throw new Error('avoid_area_mm must be [min_x, min_y, max_x, max_y] in millimetres.');
  if (margin !== undefined && (!Number.isFinite(margin) || margin < 0)) throw new Error('margin_mm must be zero or more.');
}

/** Calls wait in a queue, so the proposal may have been replaced since the caller saw it. */
export function requireSeenProposal(proposal, sha256) {
  if (proposal && sha256 !== undefined && sha256 !== proposal.sha256) {
    throw new Error('The proposal has changed since then. Review the new one first.');
  }
}

export function listNets(nets) {
  const names = nets.map(net => displayPcbText(net) || 'no net');
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more nets` : names.join(', ');
}

/** The proposal for a changed copy of the board, compared with the approved revision. */
export async function proposalFrom({ board, approved, base, result, label, inspect }) {
  // A fresh reading splits tracks the way the result does, so untouched nets compare equal.
  const approvedInspect = board === approved ? base.inspect : (await inspect({
    filename: board.filename, proBytes: board.proBytes, druBytes: board.druBytes, boardBytes: approved.boardBytes,
  })).inspect;
  const diff = computeBoardDiff(approvedInspect, result.inspect);
  const { keepoutLabel } = board.inspect;
  return {
    baseRevision: approved.revision,
    filename: board.filename,
    proBytes: board.proBytes,
    druBytes: board.druBytes,
    format: board.format,
    boardBytes: result.boardBytes,
    routedOutputName: board.filename.replace(/\.kicad_pcb$/i, '_routed.kicad_pcb'),
    routedOutputBytes: result.boardBytes,
    inspect: keepoutLabel ? { ...result.inspect, keepoutLabel } : result.inspect,
    drc: result.drc,
    sha256: result.sha256,
    ms: result.ms,
    engine: result.engine,
    // Applying commits everything in the proposal, not only the last change.
    label: board === approved ? label : `Edited copper on ${listNets(diff.changed_nets.map(n => n.name))}`,
    diff,
  };
}

/** What to reroute: explicit nets and area from the call, otherwise what the user marked. */
export function markedCopper(inspect, args, selection = null) {
  checkArgs(args);
  const { nets, area_mm: area } = args;
  let marked = selection;
  if (nets?.length || area) {
    for (const net of nets || []) {
      if (!inspect.nets.some(n => n.name === net)) throw new Error(`Net "${net}" is not on this PCB.`);
    }
    marked = copperSelection(copperIn(inspect, area ?? null, { nets: nets?.length ? nets : null }));
    if (!marked) throw new Error('No tracks or vias there.');
  }
  if (!marked?.tracks) {
    throw new Error('No tracks or vias are marked on the PCB. Tap a track, or use Mark to pick several or an area. Agents can also pass nets or area_mm.');
  }
  return copperSelection(marked);
}

function boxesToAvoid(inspect, { avoid = [], avoid_area_mm: area }) {
  const boxes = area ? [area] : [];
  for (const name of avoid) {
    const points = name === 'keepouts'
      ? inspect.keepouts.map(k => k.pts)
      : [inspect.pads.filter(p => p.comp_ref === name).map(padBox).flatMap(([x0, y0, x1, y1]) => [[x0, y0], [x1, y1]])];
    const found = points.filter(pts => pts.length);
    if (!found.length) {
      throw new Error(name === 'keepouts' ? 'This PCB has no keepout areas.' : `"${name}" is not a component on this PCB. Use a reference such as "U3", or "keepouts".`);
    }
    for (const pts of found) {
      const xs = pts.map(p => p[0]);
      const ys = pts.map(p => p[1]);
      boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    }
  }
  return boxes;
}

/** Free distance from a box to the copper's edge. */
function clearance(copper, [x0, y0, x1, y1]) {
  const toBox = ([x, y]) => Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(y0 - y, 0, y - y1));
  // The distance to a convex box is convex along a straight track, so a ternary search finds the least.
  const tracks = copper.tracks.map(t => {
    const at = k => toBox([t.from[0] + k * (t.to[0] - t.from[0]), t.from[1] + k * (t.to[1] - t.from[1])]);
    let [lo, hi] = [0, 1];
    for (let i = 0; i < 60; i++) {
      const third = (hi - lo) / 3;
      if (at(lo + third) <= at(hi - third)) hi -= third;
      else lo += third;
    }
    return at(lo) - t.width_mm / 2;
  });
  return Math.min(...tracks, ...copper.vias.map(v => toBox(v.at) - v.radius_mm));
}

const grow = ([x0, y0, x1, y1], by) => [x0 - by, y0 - by, x1 + by, y1 + by];

/**
 * @param {object} board approved revision, or the pending proposal to change further
 * @param {object} approved approved revision, which the new proposal is compared with
 * @param {object} marked copperSelection of the copper to replace
 * @param {object} args reroute_selection arguments
 * @param {{ inspect: Function, route: Function }} router
 */
export async function rerouteCopper({ board, approved, marked, args, router }) {
  if (board.format !== 'kicad_pcb') {
    throw new Error('Only KiCad boards can be rerouted in part. A Specctra .dsn keeps its routing in a separate .ses file.');
  }
  if (marked.nets.includes('')) throw new Error('The marking includes copper without a net, which the router cannot rebuild.');
  const margin = args.margin_mm ?? 1;
  const files = { filename: board.filename, proBytes: board.proBytes, druBytes: board.druBytes };
  // A fresh reading splits copper the way the result will, so untouched nets compare equal.
  const base = await router.inspect({ ...files, boardBytes: board.boardBytes });
  const { text, removed, lifted, missing } = ripUp(dec.decode(board.boardBytes), marked);
  if (missing) throw new Error('Some of the marked copper is not in the PCB file. Mark it again.');
  if (!lifted.size) throw new Error('Everything marked is locked in KiCad, so nothing was changed.');
  const openOn = (inspect, net) => inspect.nets.find(n => n.name === net).open_connections;
  // The router would finish these too, with copper nobody asked for.
  const unfinished = base.inspect.nets.find(n => marked.nets.includes(n.name) && n.open_connections && !n.has_pour);
  if (unfinished) {
    throw new Error(`${displayPcbText(unfinished.name)} is not fully connected yet, so rerouting a part would also add the missing tracks. Route the board first.`);
  }
  const boardBytes = enc.encode(text);
  const avoid = boxesToAvoid(base.inspect, args);
  const longest = marked.tracks.reduce((a, b) => (a && span(a) >= span(b) ? a : b), null);

  // Runs take a fraction of a second. Without a wish to stay clear of something, block the old
  // path's middle to get another one, and try other net orders.
  const tries = avoid.length
    ? [margin, margin / 2, margin / 4].map(by => ({ margin: by, avoid: avoid.map(b => grow(b, by)) }))
    : [
      {},
      ...(longest ? [{ detour: true, avoid: [grow([...middle(longest), ...middle(longest)], Math.min(1, span(longest) / 4))] }] : []),
      { seed: 1 },
      { seed: 2 },
    ];
  const before = copperIn(base.inspect, null, { nets: marked.nets });
  const lengthBefore = copperSelection(before).length_mm;
  const shorter = args.goal === 'shorter';
  let best = null;
  let kept = null;
  let nothingNew = '';
  const isNew = (items, old, key) => {
    const untouched = new Set(old.map(key).filter(k => !lifted.has(k)));
    return items.filter(item => !untouched.has(key(item)));
  };
  let ms = 0;
  for (const { margin: used, detour, ...options } of tries) {
    const res = await router.route({ ...files, boardBytes, maxPasses: 40, seed: 0, onlyNets: marked.nets, ...options });
    ms += res.ms;
    if (res.drc.error_count > base.drc.error_count) continue;
    if (marked.nets.some(net => openOn(res.inspect, net) < openOn(base.inspect, net))) continue;
    const after = copperIn(res.inspect, null, { nets: marked.nets });
    // The new copper becomes "this", so the user sees it and can ask for another change.
    const added = {
      tracks: isNew(after.tracks, before.tracks, trackKey),
      vias: isNew(after.vias, before.vias, viaKey),
    };
    if (!added.tracks.length && !added.vias.length) {
      nothingNew = res.inspect.stats.open_connections > base.inspect.stats.open_connections
        ? 'The router leaves this connection to the copper pour and adds no new track.'
        : 'Everything stays connected without the marked copper, so there is nothing to route again.';
      continue;
    }
    if (avoid.some(box => clearance(added, box) < used - 1e-3)) continue;
    if (samePath(before, after)) {
      kept ??= used ?? 0;
      continue;
    }
    const length = copperSelection(after)?.length_mm ?? 0;
    const opened = res.inspect.stats.open_connections - base.inspect.stats.open_connections;
    if (shorter && (opened > 0 || length > lengthBefore - 0.01)) continue;
    if (best && (opened > best.opened || (opened === best.opened && (!shorter || length >= best.length)))) continue;
    best = { res, after, added, length, opened, detour, margin: used };
    if (!shorter && opened <= 0) break;
  }
  if (!best) {
    const why = nothingNew || (avoid.length
      ? `${kept !== null ? `The marked copper already keeps ${fmtMm(kept)} of distance. ` : ''}` +
        (kept === margin ? '' : 'The router found no way to keep more without breaking a connection or a design rule. Try a smaller margin_mm or mark more of the route.')
      : shorter
        ? 'The router found nothing shorter with everything else in place. Mark more of the route, or the tracks in its way.'
        : 'The router found no other path with everything else in place. Mark more of the route, or the tracks in its way.');
    throw new Error(`${why.trim()} The board is unchanged.`);
  }

  const { res, after, length, opened } = best;
  const listed = listNets(marked.nets);
  const rerouted = {
    nets: marked.nets,
    tracks_removed: removed.tracks,
    vias_removed: removed.vias,
    ...(removed.locked ? { locked_kept: removed.locked } : {}),
    ...(best.margin !== undefined ? { margin_mm: best.margin } : {}),
    length_before_mm: lengthBefore,
    length_after_mm: length,
    vias_before: before.vias.length,
    vias_after: after.vias.length,
  };
  return {
    proposal: await proposalFrom({
      board,
      approved,
      base,
      result: { ...res, boardBytes: res.routedBytes, ms },
      label: `Rerouted ${listed}`,
      inspect: router.inspect,
    }),
    rerouted,
    selection: copperSelection(best.added),
    explanation:
      `Rerouted only the marked copper on ${listed}: ${fmtMm(lengthBefore, 1)} → ${fmtMm(length, 1)} on ` +
      `${marked.nets.length === 1 ? 'that net' : 'those nets'}, ${fmtVias(before.vias.length)} → ${after.vias.length}. All other copper is unchanged. ` +
      (best.detour ? 'The router first chose the same path again, so this one goes around the middle of it. ' : '') +
      (best.margin !== undefined && best.margin < margin ? `There was only room for ${fmtMm(best.margin)} of clearance. ` : '') +
      (removed.locked ? `${removed.locked} locked in KiCad stayed in place. ` : '') +
      (opened > 0 ? `${fmtOpenConnections(opened)} more than before. A copper pour may close them after a refill in KiCad. ` : '') +
      `DRC: ${res.drc.error_count} errors, ${res.drc.warning_count} warnings.`,
  };
}
