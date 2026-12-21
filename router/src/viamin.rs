// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-17: added topological 2-layer via minimization via single-net
// layer-flip DP and multi-net planar max-cut cluster swaps (t619 P8).

//! Topological 2-layer via minimization (`t619` P8).
//!
//! Decomposes each net's unfixed traces into same-layer connected groups, classifies
//! each group as pinned (touches a single-layer SMD pad / fixed item on its layer) or
//! flippable (all touching pads/fixed items also exist on the opposite signal layer),
//! and performs:
//!   1. Exact single-group layer flips that strictly eliminate >= 1 via;
//!   2. Exact multi-group simultaneous layer swaps (planar max-cut coordinate descent:
//!      flip a via-eliminating group `G` from `L -> L_other` while simultaneously flipping
//!      up to 4 blocking flippable groups `D_1..D_k` from `L_other -> L` whenever the net
//!      change in total board vias is strictly negative and every moved segment passes
//!      exact Euclidean DRC without opening any net).

use std::collections::{HashMap, HashSet};

use crate::board::{Board, FixedState, Item, ItemKind};
use crate::geom::{point_seg_dist_sq, IntPoint};

#[derive(Clone)]
struct TraceGroup {
    net_no: i32,
    layer: usize,
    other_layer: usize,
    trace_ids: Vec<usize>,
    /// Unfixed vias of `net_no` touching this group.
    touching_vias: Vec<usize>,
    /// True if any pin or fixed item touching this group does NOT exist on `other_layer`.
    pinned: bool,
    /// Number of touching unfixed vias that become redundant (connect only `other_layer`
    /// copper after this group moves to `other_layer`) if this group flips.
    vias_eliminated: usize,
    /// Specific via IDs that become redundant if this group flips alone.
    removable_vias: Vec<usize>,
}

/// Returns true if item `id` is a Pin, Fixed Via, or Fixed Trace/ConductionArea present on `layer`.
fn item_present_on_layer(board: &Board, id: usize, layer: usize) -> bool {
    let it = &board.items[id];
    if !it.alive {
        return false;
    }
    match &it.kind {
        ItemKind::Pin { shapes, .. } => shapes.get(layer).and_then(|s| s.as_ref()).is_some(),
        ItemKind::Via {
            from_layer,
            to_layer,
            ..
        } => layer >= *from_layer && layer <= *to_layer,
        ItemKind::Trace { layer: tl, .. } => *tl == layer,
        ItemKind::ConductionArea { layer: cl, .. } => *cl == layer,
        _ => false,
    }
}

/// Does a trace polyline touch a point (pad/via center) within `radius`?
#[inline]
fn trace_touches_point(pts: &[IntPoint], p: IntPoint, radius: f64) -> bool {
    let fp = p.to_float();
    let r2 = radius * radius;
    for w in pts.windows(2) {
        if point_seg_dist_sq(fp, w[0].to_float(), w[1].to_float()) <= r2 {
            return true;
        }
    }
    false
}

/// Do two trace polylines on the same layer touch?
fn traces_touch(pa: &[IntPoint], hwa: i32, pb: &[IntPoint], hwb: i32) -> bool {
    let tol = (hwa.max(hwb) as f64) * 1.05 + 2.0;
    let tol2 = tol * tol;
    for &ep in &[pa[0], *pa.last().unwrap()] {
        let fe = ep.to_float();
        for wb in pb.windows(2) {
            if point_seg_dist_sq(fe, wb[0].to_float(), wb[1].to_float()) <= tol2 {
                return true;
            }
        }
    }
    for &ep in &[pb[0], *pb.last().unwrap()] {
        let fe = ep.to_float();
        for wa in pa.windows(2) {
            if point_seg_dist_sq(fe, wa[0].to_float(), wa[1].to_float()) <= tol2 {
                return true;
            }
        }
    }
    false
}

/// Build all same-layer unfixed trace groups on a 2-signal-layer board.
fn build_trace_groups(board: &Board, l0: usize, l1: usize) -> Vec<TraceGroup> {
    let mut by_net_layer: HashMap<(i32, usize), Vec<usize>> = HashMap::new();
    let mut net_vias: HashMap<i32, Vec<usize>> = HashMap::new();
    let mut net_fixed_or_pins: HashMap<i32, Vec<usize>> = HashMap::new();

    for it in &board.items {
        if !it.alive || it.net_no <= 0 {
            continue;
        }
        match &it.kind {
            ItemKind::Trace { layer, .. } if it.is_routable() && (*layer == l0 || *layer == l1) => {
                by_net_layer.entry((it.net_no, *layer)).or_default().push(it.id);
            }
            ItemKind::Via { .. } if it.is_routable() => {
                net_vias.entry(it.net_no).or_default().push(it.id);
            }
            ItemKind::Pin { .. }
            | ItemKind::ConductionArea { .. }
            | ItemKind::Trace { .. }
            | ItemKind::Via { .. } => {
                net_fixed_or_pins.entry(it.net_no).or_default().push(it.id);
            }
            _ => {}
        }
    }

    let mut groups: Vec<TraceGroup> = Vec::new();
    let mut keys: Vec<(i32, usize)> = by_net_layer.keys().copied().collect();
    keys.sort_unstable();

    for (net_no, layer) in keys {
        let other_layer = if layer == l0 { l1 } else { l0 };
        let tids = &by_net_layer[&(net_no, layer)];
        let n = tids.len();
        let mut visited = vec![false; n];
        let vias = net_vias.get(&net_no).map(|v| v.as_slice()).unwrap_or(&[]);
        let anchors = net_fixed_or_pins
            .get(&net_no)
            .map(|v| v.as_slice())
            .unwrap_or(&[]);
        let other_traces = by_net_layer
            .get(&(net_no, other_layer))
            .map(|v| v.as_slice())
            .unwrap_or(&[]);
        let net_has_plane = !board.nets[net_no as usize].plane_layers.is_empty();

        for start in 0..n {
            if visited[start] {
                continue;
            }
            let mut comp_idx = vec![start];
            visited[start] = true;
            let mut head = 0usize;
            while head < comp_idx.len() {
                let u = comp_idx[head];
                head += 1;
                let ItemKind::Trace {
                    pts: ref pu,
                    half_width: hwu,
                    ..
                } = board.items[tids[u]].kind
                else {
                    continue;
                };
                for v in 0..n {
                    if visited[v] {
                        continue;
                    }
                    let ItemKind::Trace {
                        pts: ref pv,
                        half_width: hwv,
                        ..
                    } = board.items[tids[v]].kind
                    else {
                        continue;
                    };
                    if traces_touch(pu, hwu, pv, hwv) {
                        visited[v] = true;
                        comp_idx.push(v);
                    }
                }
            }
            let trace_ids: Vec<usize> = comp_idx.iter().map(|&i| tids[i]).collect();

            // Check if any anchor (pin or fixed trace/via/area) on `layer` touches this group
            // and is NOT present on `other_layer` (which pins this group to `layer`).
            let mut pinned = false;
            for &aid in anchors {
                if !item_present_on_layer(board, aid, layer) {
                    continue;
                }
                let touches = match &board.items[aid].kind {
                    ItemKind::Pin { center, shapes, .. } => {
                        let r = shapes
                            .get(layer)
                            .and_then(|s| s.as_ref())
                            .map(|ps| {
                                let oct = ps.to_octagon(*center);
                                (((oct.rx - oct.lx).max(oct.uy - oct.ly)) as f64) * 0.5
                            })
                            .unwrap_or(0.0);
                        trace_ids.iter().any(|&tid| {
                            if let ItemKind::Trace {
                                pts, half_width, ..
                            } = &board.items[tid].kind
                            {
                                trace_touches_point(pts, *center, r + (*half_width as f64) + 2.0)
                            } else {
                                false
                            }
                        })
                    }
                    ItemKind::Via {
                        center,
                        padstack_idx,
                        ..
                    } => {
                        let r = board.padstacks[*padstack_idx].radius_on(layer) as f64;
                        trace_ids.iter().any(|&tid| {
                            if let ItemKind::Trace {
                                pts, half_width, ..
                            } = &board.items[tid].kind
                            {
                                trace_touches_point(pts, *center, r + (*half_width as f64) + 2.0)
                            } else {
                                false
                            }
                        })
                    }
                    ItemKind::Trace {
                        pts: pa,
                        half_width: hwa,
                        ..
                    } => trace_ids.iter().any(|&tid| {
                        if let ItemKind::Trace {
                            pts, half_width, ..
                        } = &board.items[tid].kind
                        {
                            traces_touch(pts, *half_width, pa, *hwa)
                        } else {
                            false
                        }
                    }),
                    ItemKind::ConductionArea { .. } => true, // conservative: don't flip off conduction area
                    _ => false,
                };
                if touches && !item_present_on_layer(board, aid, other_layer) {
                    pinned = true;
                    break;
                }
            }

            // Find all unfixed vias touching this group, and check which become redundant if group flips.
            let mut touching_vias = Vec::new();
            let mut removable_vias = Vec::new();
            let group_set: HashSet<usize> = trace_ids.iter().copied().collect();

            for &vid in vias {
                let ItemKind::Via {
                    center,
                    padstack_idx,
                    ..
                } = board.items[vid].kind
                else {
                    continue;
                };
                let vr = board.padstacks[padstack_idx].radius_on(layer) as f64;
                let hits_group = trace_ids.iter().any(|&tid| {
                    if let ItemKind::Trace {
                        pts, half_width, ..
                    } = &board.items[tid].kind
                    {
                        trace_touches_point(pts, center, vr + (*half_width as f64) + 2.0)
                    } else {
                        false
                    }
                });
                if !hits_group {
                    continue;
                }
                touching_vias.push(vid);

                // If net has an internal power/ground plane, a via might connect to that plane!
                if net_has_plane {
                    continue;
                }
                // Check whether ANY OTHER trace or anchor on `layer` (outside this group) still touches `vid`.
                let other_on_same_layer = tids.iter().any(|&tid| {
                    if group_set.contains(&tid) {
                        return false;
                    }
                    if let ItemKind::Trace {
                        pts, half_width, ..
                    } = &board.items[tid].kind
                    {
                        trace_touches_point(pts, center, vr + (*half_width as f64) + 2.0)
                    } else {
                        false
                    }
                }) || anchors.iter().any(|&aid| {
                    if !item_present_on_layer(board, aid, layer) {
                        return false;
                    }
                    match &board.items[aid].kind {
                        ItemKind::Pin { center: pc, .. } => {
                            (pc.x - center.x).abs() <= (vr as i32) + 500
                                && (pc.y - center.y).abs() <= (vr as i32) + 500
                        }
                        ItemKind::Trace {
                            pts, half_width, ..
                        } => trace_touches_point(pts, center, vr + (*half_width as f64) + 2.0),
                        ItemKind::ConductionArea { .. } => true,
                        _ => false,
                    }
                });

                // And check that there IS copper on `other_layer` at `vid` (so removing `vid` after
                // moving `group` to `other_layer` preserves full electrical connectivity!).
                let has_other_layer_copper = other_traces.iter().any(|&tid| {
                    if let ItemKind::Trace {
                        pts, half_width, ..
                    } = &board.items[tid].kind
                    {
                        trace_touches_point(pts, center, vr + (*half_width as f64) + 2.0)
                    } else {
                        false
                    }
                });

                if !other_on_same_layer && has_other_layer_copper {
                    removable_vias.push(vid);
                }
            }

            let vias_eliminated = removable_vias.len();
            groups.push(TraceGroup {
                net_no,
                layer,
                other_layer,
                trace_ids,
                touching_vias,
                pinned,
                vias_eliminated,
                removable_vias,
            });
        }
    }

    groups
}

/// Collect unfixed foreign item IDs on `target_layer` that violate clearance with any segment of `trace_ids`.
/// Returns `None` if a fixed obstacle, pin, or board boundary blocks the flip.
fn find_blockers_on_layer(
    board: &mut Board,
    trace_ids: &[usize],
    target_layer: usize,
    net_no: i32,
    cl_class: usize,
    ignore_ids: &HashSet<usize>,
) -> Option<Vec<usize>> {
    let mut blockers: HashSet<usize> = HashSet::new();
    let mut scratch: Vec<i32> = Vec::with_capacity(64);
    let segs: Vec<(IntPoint, IntPoint, i32)> = trace_ids
        .iter()
        .flat_map(|&tid| {
            if let ItemKind::Trace {
                pts, half_width, ..
            } = &board.items[tid].kind
            {
                let hw = *half_width;
                pts.windows(2).map(|w| (w[0], w[1], hw)).collect::<Vec<_>>()
            } else {
                Vec::new()
            }
        })
        .collect();
    for (a, b, hw) in segs {
        let seg_blk = board.find_trace_segment_blockers(
            a,
            b,
            hw,
            target_layer,
            net_no,
            cl_class,
            ignore_ids,
            &mut scratch,
        )?;
        for bid in seg_blk {
            blockers.insert(bid);
        }
    }
    let mut out: Vec<usize> = blockers.into_iter().collect();
    out.sort_unstable();
    Some(out)
}

/// Check if every segment in `trace_ids` is 100% DRC-clean on `target_layer` (ignoring `ignore_ids`).
fn check_group_clear_on_layer(
    board: &mut Board,
    trace_ids: &[usize],
    target_layer: usize,
    net_no: i32,
    cl_class: usize,
    ignore_ids: &HashSet<usize>,
) -> bool {
    let mut scratch: Vec<i32> = Vec::with_capacity(64);
    let segs: Vec<(IntPoint, IntPoint, i32)> = trace_ids
        .iter()
        .flat_map(|&tid| {
            if let ItemKind::Trace {
                pts, half_width, ..
            } = &board.items[tid].kind
            {
                let hw = *half_width;
                pts.windows(2).map(|w| (w[0], w[1], hw)).collect::<Vec<_>>()
            } else {
                Vec::new()
            }
        })
        .collect();
    for (a, b, hw) in segs {
        if !board.check_trace_segment_clear(
            a,
            b,
            hw,
            target_layer,
            net_no,
            cl_class,
            ignore_ids,
            &mut scratch,
        ) {
            return false;
        }
    }
    true
}

/// Run topological 2-layer via minimization (`t619` P8):
/// single-group layer flips + multi-group simultaneous planar max-cut swaps.
/// Returns total number of vias eliminated.
pub fn run_via_minimization(board: &mut Board, verbose: bool) -> usize {
    let sig_layers = board.signal_layers();
    if sig_layers.len() != 2 {
        return 0;
    }
    let (l0, l1) = (sig_layers[0], sig_layers[1]);
    let vias_start = board.routed_stats().0;
    if vias_start == 0 {
        return 0;
    }
    let open_start = board.open_connection_count();
    let mut total_eliminated = 0usize;

    for _pass in 0..8 {
        let groups = build_trace_groups(board, l0, l1);
        let mut trace_to_group: HashMap<usize, usize> = HashMap::new();
        for (gi, g) in groups.iter().enumerate() {
            for &tid in &g.trace_ids {
                trace_to_group.insert(tid, gi);
            }
        }

        // Order candidate groups by vias_eliminated desc, trace_ids.len() asc (prefer clean small bridges)
        let mut cands: Vec<usize> = (0..groups.len())
            .filter(|&gi| !groups[gi].pinned && groups[gi].vias_eliminated > 0)
            .collect();
        cands.sort_by_key(|&gi| {
            (
                std::cmp::Reverse(groups[gi].vias_eliminated),
                groups[gi].trace_ids.len(),
                groups[gi].net_no,
            )
        });

        let mut pass_eliminated = 0usize;
        let mut touched_items: HashSet<usize> = HashSet::new();

        for gi in cands {
            let g = &groups[gi];
            if g.trace_ids.iter().any(|id| touched_items.contains(id))
                || g.removable_vias.iter().any(|id| touched_items.contains(id))
            {
                continue;
            }
            if !g.trace_ids.iter().all(|&id| board.items[id].alive)
                || !g.removable_vias.iter().all(|&id| board.items[id].alive)
            {
                continue;
            }
            let cl_g = board.items[g.trace_ids[0]].clearance_class;
            let ignore_self: HashSet<usize> = g
                .trace_ids
                .iter()
                .chain(g.removable_vias.iter())
                .copied()
                .collect();

            // Step 1: Try exact single-group flip!
            if check_group_clear_on_layer(
                board,
                &g.trace_ids,
                g.other_layer,
                g.net_no,
                cl_g,
                &ignore_self,
            ) {
                let mut backup: Vec<(i32, usize, ItemKind)> = Vec::new();
                for &tid in &g.trace_ids {
                    backup.push((
                        board.items[tid].net_no,
                        board.items[tid].clearance_class,
                        board.items[tid].kind.clone(),
                    ));
                }
                for &vid in &g.removable_vias {
                    backup.push((
                        board.items[vid].net_no,
                        board.items[vid].clearance_class,
                        board.items[vid].kind.clone(),
                    ));
                }
                let mut flipped_kinds: Vec<(usize, ItemKind)> = Vec::new();
                for &tid in &g.trace_ids {
                    let cl = board.items[tid].clearance_class;
                    let mut k = board.items[tid].kind.clone();
                    if let ItemKind::Trace { ref mut layer, .. } = k {
                        *layer = g.other_layer;
                    }
                    flipped_kinds.push((cl, k));
                }
                for &tid in &g.trace_ids {
                    board.remove_item(tid);
                }
                for &vid in &g.removable_vias {
                    board.remove_item(vid);
                }
                let mut new_ids = Vec::new();
                for (cl, k) in flipped_kinds {
                    let nid = board.insert_item(Item {
                        id: 0,
                        net_no: g.net_no,
                        clearance_class: cl,
                        fixed: FixedState::Unfixed,
                        alive: true,
                        kind: k,
                        leaf_ids: Vec::new(),
                    });
                    new_ids.push(nid);
                }
                if board.open_connection_count() <= open_start {
                    pass_eliminated += g.removable_vias.len();
                    for &id in &g.trace_ids {
                        touched_items.insert(id);
                    }
                    for &id in &g.removable_vias {
                        touched_items.insert(id);
                    }
                    continue;
                } else {
                    for nid in new_ids {
                        board.remove_item(nid);
                    }
                    for (nno, cl, k) in backup {
                        board.insert_item(Item {
                            id: 0,
                            net_no: nno,
                            clearance_class: cl,
                            fixed: FixedState::Unfixed,
                            alive: true,
                            kind: k,
                            leaf_ids: Vec::new(),
                        });
                    }
                }
                continue;
            }

            // Step 2: Planar Max-Cut Alternating Bipartite Cluster Swap (t619 P8)!
            // Start with `G` on `g.layer -> g.other_layer`. Transitive BFS collects blocking
            // flippable groups on the opposite layer (up to 12 groups total) whose simultaneous
            // flip adds ZERO vias (`touching_vias.len() <= removable_vias.len()`), then swaps
            // the entire bipartite component atomically if exact Euclidean DRC & connectivity pass!
            let mut cluster: Vec<usize> = vec![gi];
            let mut in_cluster: HashSet<usize> = HashSet::new();
            in_cluster.insert(gi);
            let mut head = 0usize;
            let mut all_swappable = true;
            const MAX_CLUSTER: usize = 12;

            while head < cluster.len() && all_swappable {
                let ci = cluster[head];
                head += 1;
                let cg = &groups[ci];
                let cl_c = board.items[cg.trace_ids[0]].clearance_class;
                let mut ign_c: HashSet<usize> = HashSet::new();
                for &mi in &cluster {
                    for &tid in &groups[mi].trace_ids {
                        ign_c.insert(tid);
                    }
                    for &vid in &groups[mi].removable_vias {
                        ign_c.insert(vid);
                    }
                }
                let Some(blockers) = find_blockers_on_layer(
                    board,
                    &cg.trace_ids,
                    cg.other_layer,
                    cg.net_no,
                    cl_c,
                    &ign_c,
                ) else {
                    all_swappable = false;
                    break;
                };
                for &bid in &blockers {
                    if !board.items[bid].is_routable()
                        || !matches!(board.items[bid].kind, ItemKind::Trace { .. })
                    {
                        all_swappable = false;
                        break;
                    }
                    let Some(&bgi) = trace_to_group.get(&bid) else {
                        all_swappable = false;
                        break;
                    };
                    if in_cluster.contains(&bgi) {
                        continue;
                    }
                    let bg = &groups[bgi];
                    if bg.pinned
                        || bg.touching_vias.len() > bg.removable_vias.len()
                        || bg.trace_ids.iter().any(|id| touched_items.contains(id))
                        || !bg.trace_ids.iter().all(|&id| board.items[id].alive)
                    {
                        all_swappable = false;
                        break;
                    }
                    if cluster.len() >= MAX_CLUSTER {
                        all_swappable = false;
                        break;
                    }
                    in_cluster.insert(bgi);
                    cluster.push(bgi);
                }
            }
            if !all_swappable || cluster.len() <= 1 {
                continue;
            }
            let blk_groups = &cluster[1..];

            // Build combined ignore set of all swapped groups + their removable vias
            let mut ignore_all = ignore_self.clone();
            for &bgi in blk_groups {
                for &tid in &groups[bgi].trace_ids {
                    ignore_all.insert(tid);
                }
                for &vid in &groups[bgi].removable_vias {
                    ignore_all.insert(vid);
                }
            }

            // Verify every group in the cluster is clear on its target layer (ignoring cluster items)
            let mut all_blk_clear = true;
            for &ci in &cluster {
                let cg = &groups[ci];
                let cl_c = board.items[cg.trace_ids[0]].clearance_class;
                if !check_group_clear_on_layer(
                    board,
                    &cg.trace_ids,
                    cg.other_layer,
                    cg.net_no,
                    cl_c,
                    &ignore_all,
                ) {
                    all_blk_clear = false;
                    break;
                }
            }
            if !all_blk_clear {
                continue;
            }

            // Perform atomic swap and verify exact DRC between newly-flipped blocking groups + connectivity!
            let mut backup: Vec<(i32, usize, ItemKind)> = Vec::new();
            let mut remove_ids: Vec<usize> = Vec::new();
            let mut insert_items: Vec<(i32, usize, ItemKind)> = Vec::new();

            // A via between two groups of the cluster is a removable via of both: take it once, or
            // a rolled-back swap would put it back twice.
            let mut collect_group = |grp: &TraceGroup| {
                for &tid in &grp.trace_ids {
                    let it = &board.items[tid];
                    backup.push((it.net_no, it.clearance_class, it.kind.clone()));
                    remove_ids.push(tid);
                    let mut k = it.kind.clone();
                    if let ItemKind::Trace { ref mut layer, .. } = k {
                        *layer = grp.other_layer;
                    }
                    insert_items.push((it.net_no, it.clearance_class, k));
                }
                for &vid in &grp.removable_vias {
                    if remove_ids.contains(&vid) {
                        continue;
                    }
                    let it = &board.items[vid];
                    backup.push((it.net_no, it.clearance_class, it.kind.clone()));
                    remove_ids.push(vid);
                }
            };
            for &ci in &cluster {
                collect_group(&groups[ci]);
            }

            let vias_before_swap = board.routed_stats().0;
            for &id in &remove_ids {
                board.remove_item(id);
            }
            let empty_ign = HashSet::new();
            let mut scratch = Vec::with_capacity(64);
            let mut new_ids: Vec<usize> = Vec::new();
            let mut swap_ok = true;
            for (nno, cl, k) in insert_items {
                if let ItemKind::Trace {
                    layer,
                    half_width,
                    ref pts,
                } = k
                {
                    for w in pts.windows(2) {
                        if !board.check_trace_segment_clear(
                            w[0],
                            w[1],
                            half_width,
                            layer,
                            nno,
                            cl,
                            &empty_ign,
                            &mut scratch,
                        ) {
                            swap_ok = false;
                            break;
                        }
                    }
                }
                if !swap_ok {
                    break;
                }
                let nid = board.insert_item(Item {
                    id: 0,
                    net_no: nno,
                    clearance_class: cl,
                    fixed: FixedState::Unfixed,
                    alive: true,
                    kind: k,
                    leaf_ids: Vec::new(),
                });
                new_ids.push(nid);
            }

            let vias_after_swap = board.routed_stats().0;
            if swap_ok && vias_after_swap < vias_before_swap && board.open_connection_count() <= open_start {
                pass_eliminated += vias_before_swap - vias_after_swap;
                for &id in &remove_ids {
                    touched_items.insert(id);
                }
            } else {
                for nid in new_ids {
                    board.remove_item(nid);
                }
                for (nno, cl, k) in backup {
                    board.insert_item(Item {
                        id: 0,
                        net_no: nno,
                        clearance_class: cl,
                        fixed: FixedState::Unfixed,
                        alive: true,
                        kind: k,
                        leaf_ids: Vec::new(),
                    });
                }
            }
        }

        total_eliminated += pass_eliminated;
        if pass_eliminated == 0 {
            break;
        }
    }

    if verbose && total_eliminated > 0 {
        let vias_end = board.routed_stats().0;
        eprintln!(
            "viamin: eliminated {} vias ({} -> {}) via 2-layer max-cut",
            total_eliminated, vias_start, vias_end
        );
    }
    total_eliminated
}
