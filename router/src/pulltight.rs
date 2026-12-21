// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).

//! Pull-tight 45-degree trace shortening & corner reduction (strictly DRC-checked).

use std::collections::HashSet;

use crate::autoroute::simplify_polyline_45;
use crate::board::{Board, FixedState, Item, ItemKind};
use crate::geom::{elbow_45, IntPoint};

fn polyline_len(pts: &[IntPoint]) -> f64 {
    pts.windows(2).map(|w| w[0].dist(w[1])).sum()
}

/// Pull tight all unfixed traces on `board` while strictly preserving endpoints and exact clearance.
/// Returns the number of traces improved.
pub fn pull_tight_board(board: &mut Board) -> usize {
    let mut improved = 0usize;
    let mut scratch = Vec::with_capacity(64);
    let mut ignore = HashSet::with_capacity(1);
    let n = board.items.len();

    for id in 0..n {
        if !board.items[id].is_routable() {
            continue;
        }
        let (layer, half_width, pts, net_no, cl_class) = match &board.items[id].kind {
            ItemKind::Trace {
                layer,
                half_width,
                pts,
            } if pts.len() >= 3 => (
                *layer,
                *half_width,
                pts.clone(),
                board.items[id].net_no,
                board.items[id].clearance_class,
            ),
            _ => continue,
        };

        ignore.clear();
        ignore.insert(id);

        let orig_len = polyline_len(&pts);
        let orig_corners = pts.len();
        let orig_pts_backup = pts.clone();
        let mut best = pts;

        // Pass 1: Greedy 45-degree shortcutting from every corner to farthest reachable corner
        let mut short: Vec<IntPoint> = Vec::with_capacity(best.len());
        short.push(best[0]);
        let mut i = 0usize;
        while i + 1 < best.len() {
            let a = best[i];
            let mut jumped = false;
            for j in ((i + 2)..best.len()).rev() {
                let b = best[j];
                let dx = (b.x - a.x).abs();
                let dy = (b.y - a.y).abs();
                if dx == 0 || dy == 0 || dx == dy {
                    if board.check_trace_segment_clear(
                        a,
                        b,
                        half_width,
                        layer,
                        net_no,
                        cl_class,
                        &ignore,
                        &mut scratch,
                    ) {
                        short.push(b);
                        i = j;
                        jumped = true;
                        break;
                    }
                } else {
                    for ortho_first in [false, true] {
                        if let Some(m) = elbow_45(a, b, ortho_first) {
                            if board.check_trace_segment_clear(
                                a,
                                m,
                                half_width,
                                layer,
                                net_no,
                                cl_class,
                                &ignore,
                                &mut scratch,
                            ) && board.check_trace_segment_clear(
                                m,
                                b,
                                half_width,
                                layer,
                                net_no,
                                cl_class,
                                &ignore,
                                &mut scratch,
                            ) {
                                short.push(m);
                                short.push(b);
                                i = j;
                                jumped = true;
                                break;
                            }
                        }
                    }
                    if jumped {
                        break;
                    }
                }
            }
            if !jumped {
                short.push(best[i + 1]);
                i += 1;
            }
        }
        let cand = simplify_polyline_45(&short);
        let cand_len = polyline_len(&cand);
        if cand.len() >= 2 && (cand_len + 1.0 < orig_len || (cand_len <= orig_len + 0.5 && cand.len() < orig_corners)) {
            best = cand;
        }

        // Pass 2: Corner chamfer / jog pull on 3-segment U-bends or Z-bends
        if best.len() >= 4 {
            let mut k = 0usize;
            while k + 3 < best.len() {
                let a = best[k];
                let d = best[k + 3];
                let cur_seg_len =
                    a.dist(best[k + 1]) + best[k + 1].dist(best[k + 2]) + best[k + 2].dist(d);
                let mut replaced = false;
                for ortho_first in [false, true] {
                    if let Some(m) = elbow_45(a, d, ortho_first) {
                        let new_len = a.dist(m) + m.dist(d);
                        if new_len + 1.0 < cur_seg_len
                            && board.check_trace_segment_clear(
                                a,
                                m,
                                half_width,
                                layer,
                                net_no,
                                cl_class,
                                &ignore,
                                &mut scratch,
                            )
                            && board.check_trace_segment_clear(
                                m,
                                d,
                                half_width,
                                layer,
                                net_no,
                                cl_class,
                                &ignore,
                                &mut scratch,
                            )
                        {
                            best.splice((k + 1)..=(k + 2), [m]);
                            best = simplify_polyline_45(&best);
                            replaced = true;
                            break;
                        }
                    }
                }
                if !replaced {
                    k += 1;
                }
            }
        }

        let new_len = polyline_len(&best);
        if best.len() >= 2 && (new_len + 1.0 < orig_len || (new_len <= orig_len + 0.5 && best.len() < orig_corners)) {
            let comps_before = board.net_components(net_no).len();
            board.remove_item(id);
            let new_id = board.insert_item(Item {
                id: 0,
                net_no,
                clearance_class: cl_class,
                fixed: FixedState::Unfixed,
                alive: true,
                kind: ItemKind::Trace {
                    layer,
                    half_width,
                    pts: best,
                },
                leaf_ids: Vec::new(),
            });
            // Never allow pull-tight to detach a T-junction on the same net!
            if board.net_components(net_no).len() > comps_before {
                board.remove_item(new_id);
                board.insert_item(Item {
                    id: 0,
                    net_no,
                    clearance_class: cl_class,
                    fixed: FixedState::Unfixed,
                    alive: true,
                    kind: ItemKind::Trace {
                        layer,
                        half_width,
                        pts: orig_pts_backup,
                    },
                    leaf_ids: Vec::new(),
                });
            } else {
                improved += 1;
            }
        }
    }

    improved
}
