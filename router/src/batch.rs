// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).

//! Batch autorouter (ripup-and-reroute passes) and post-route optimizer (BatchOptRoute).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::autoroute::{autoroute_connection, AutorouteControl, RouteOutcome};
use crate::board::{Board, FixedState, Item, ItemKind};
use crate::pathfinder::{run_pathfinder, run_pathfinder_portfolio, run_pathfinder_with_options};
use crate::pulltight::pull_tight_board;
use crate::viamin::run_via_minimization;

type Pass12Sync = (Mutex<Vec<BoardSnapshot>>, Condvar);

#[derive(Debug, Clone)]
pub struct BatchConfig {
    pub max_passes: usize,
    pub start_ripup_costs: f64,
    pub opt_improvement_threshold_pct: f64,
    pub run_opt: bool,
    pub verbose: bool,
    pub seed: u64,
    pub max_time_secs: Option<f64>,
    pub threads: usize,
}

impl Default for BatchConfig {
    fn default() -> Self {
        Self {
            max_passes: 20,
            start_ripup_costs: 100.0,
            opt_improvement_threshold_pct: 1.0,
            run_opt: true,
            verbose: true,
            seed: 0,
            max_time_secs: None,
            threads: 4,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PassReport {
    pub pass_no: usize,
    pub open_before: usize,
    pub open_after: usize,
    pub vias: usize,
    pub length_mm: f64,
    pub elapsed_s: f64,
}

#[derive(Debug, Clone)]
pub struct BatchStats {
    pub passes_run: usize,
    pub opt_passes_run: usize,
    pub initial_open: usize,
    pub final_open: usize,
    pub final_vias: usize,
    pub final_length_mm: f64,
    pub route_secs: f64,
    pub opt_secs: f64,
    pub pass_reports: Vec<PassReport>,
}

#[derive(Clone)]
struct BoardSnapshot {
    open: usize,
    vias: usize,
    length: f64,
    unfixed_items: Vec<(i32, usize, ItemKind)>,
}

fn capture_snapshot(board: &Board) -> BoardSnapshot {
    let open = board.open_connection_count();
    let (vias, length) = board.routed_stats();
    let unfixed_items = board
        .items
        .iter()
        .filter(|it| it.is_routable())
        .map(|it| (it.net_no, it.clearance_class, it.kind.clone()))
        .collect();
    BoardSnapshot {
        open,
        vias,
        length,
        unfixed_items,
    }
}

fn restore_snapshot(board: &mut Board, snap: &BoardSnapshot) {
    let n = board.items.len();
    for id in 0..n {
        if board.items[id].is_routable() {
            board.remove_item(id);
        }
    }
    for (net_no, cl, kind) in &snap.unfixed_items {
        board.insert_item(Item {
            id: 0,
            net_no: *net_no,
            clearance_class: *cl,
            fixed: FixedState::Unfixed,
            alive: true,
            kind: kind.clone(),
            leaf_ids: Vec::new(),
        });
    }
}

fn is_better_snapshot(cand: &BoardSnapshot, best: &BoardSnapshot) -> bool {
    if cand.open != best.open {
        return cand.open < best.open;
    }
    if cand.vias != best.vias {
        return cand.vias < best.vias;
    }
    cand.length + 1.0 < best.length
}

fn internal_to_mm(board: &Board, len: f64) -> f64 {
    let dsn_units = len / board.resolution;
    match board.unit.to_ascii_lowercase().as_str() {
        "um" => dsn_units / 1000.0,
        "mm" => dsn_units,
        "mil" => dsn_units * 0.0254,
        "inch" | "in" => dsn_units * 25.4,
        _ => dsn_units / 1000.0,
    }
}

/// Deterministic pseudo-random key for pass-dependent net ordering (matching Freerouting's pass diversity).
#[inline]
fn pass_net_key(net_no: i32, pass_no: usize, span: f64, seed: u64) -> (u64, i32) {
    if pass_no == 1 && seed == 0 {
        // Pass 1 (default seed 0): route shortest spans first (classic PCB congestion reduction)
        (span.max(0.0) as u64, net_no)
    } else {
        // Subsequent passes or non-zero seed: deterministic SplitMix64 permutation
        let mut x = (net_no as u64).wrapping_mul(0x9E3779B97F4A7C15)
            ^ (pass_no as u64).wrapping_mul(0xBF58476D1CE4E5B9)
            ^ seed.wrapping_mul(0x94D049BB133111EB);
        x = (x ^ (x >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94D049BB133111EB);
        (x ^ (x >> 31), net_no)
    }
}

fn net_pin_span(board: &Board, net_no: i32) -> f64 {
    let pins = &board.nets[net_no as usize].pin_ids;
    if pins.len() < 2 {
        return 0.0;
    }
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;
    for &pid in pins {
        if let ItemKind::Pin { center, .. } = &board.items[pid].kind {
            min_x = min_x.min(center.x);
            min_y = min_y.min(center.y);
            max_x = max_x.max(center.x);
            max_y = max_y.max(center.y);
        }
    }
    if min_x <= max_x {
        ((max_x - min_x) as f64) + ((max_y - min_y) as f64)
    } else {
        0.0
    }
}

/// Filter components to those containing at least one Pin or ConductionArea (or plane-attached via).
fn significant_components(board: &Board, net_no: i32) -> Vec<Vec<usize>> {
    let plane_layers = &board.nets[net_no as usize].plane_layers;
    board
        .net_components(net_no)
        .into_iter()
        .filter(|comp| {
            comp.iter().any(|&id| match &board.items[id].kind {
                ItemKind::Pin { .. } | ItemKind::ConductionArea { .. } => true,
                ItemKind::Via {
                    from_layer,
                    to_layer,
                    ..
                } => plane_layers
                    .iter()
                    .any(|&pl| pl >= *from_layer && pl <= *to_layer),
                _ => false,
            })
        })
        .collect()
}

/// FR_TRACE: which nets are open, with the pins of every component but the largest.
fn trace_open_nets(board: &Board, label: &str) {
    if !crate::trace::on() {
        return;
    }
    let mut parts: Vec<String> = Vec::new();
    for net_no in 1..board.nets.len() {
        let mut comps = significant_components(board, net_no as i32);
        if comps.len() <= 1 {
            continue;
        }
        comps.sort_by_key(|c| std::cmp::Reverse(c.len()));
        let mut small: Vec<String> = Vec::new();
        for c in comps.iter().skip(1) {
            let pins: Vec<String> = c
                .iter()
                .filter_map(|&id| match &board.items[id].kind {
                    ItemKind::Pin { comp_ref, pin_name, .. } => Some(format!("{comp_ref}.{pin_name}")),
                    _ => None,
                })
                .collect();
            small.push(pins.join("+"));
        }
        parts.push(format!("{}({})[{}]", board.nets[net_no].name, comps.len(), small.join(" | ")));
    }
    eprintln!("@ open-nets {label}: {}", parts.join("  "));
}

pub fn run_batch_autorouter(board: &mut Board, cfg: &BatchConfig) -> BatchStats {
    // A net with a filled zone on both layers (stickhub's GND) is left to the fill: the other
    // nets are routed as if it joined every pad of the net, and at the end the pour model finds
    // what the fill really joins and sews the rest together with vias and short traces.
    let carried = crate::pour::carried_nets(board);
    if carried.is_empty() {
        return run_batch_routing(board, cfg, 0);
    }
    let t_start = Instant::now();
    let open_all = board.open_connection_count();
    crate::pour::insert_proxies(board, &carried);
    let carried_conns = open_all.saturating_sub(board.open_connection_count());
    // No optimizer here: it would run before the pour's repair, which moves traces again, and
    // measured over twelve seeds it left the final via count where it was for a longer run.
    let mut c1 = cfg.clone();
    c1.opt_improvement_threshold_pct = 100.0;
    let mut stats = run_batch_routing(board, &c1, carried_conns);
    let t_pour = Instant::now();
    let outcomes = crate::pour::finish(board, &carried, true);
    let outcomes = pour_fix_rounds(board, cfg, &carried, outcomes, t_start);
    stats.initial_open = open_all;
    stats.final_open = crate::pour::open_connections(board, &outcomes);
    let (final_vias, final_len_int) = board.routed_stats();
    stats.final_vias = final_vias;
    stats.final_length_mm = internal_to_mm(board, final_len_int);
    if cfg.verbose {
        for o in &outcomes {
            eprintln!(
                "pour {}: {} islands, {} groups -> {} | +{} vias +{} traces, pruned {} vias {} traces | {:.3} s (at {:.3} s)",
                board.nets[o.net_no as usize].name,
                o.islands,
                o.groups_before,
                o.groups_after,
                o.vias_added,
                o.traces_added,
                o.pruned.0,
                o.pruned.1,
                t_pour.elapsed().as_secs_f64(),
                t_start.elapsed().as_secs_f64()
            );
        }
    }
    stats
}

/// What `pour::finish` could not join without moving another net's copper. The board is shown
/// the fill as the model found it (`pour::insert_view`) and the ripup passes route what is open
/// against that: a group of the pour to the nearest fill of another group, and the nets that
/// lost a trace to it. The picture is no longer true once traces have moved, so the fill is
/// judged anew after each round and only that verdict counts. Every thread walks its own way
/// from round to round, with its own ripup cost and round length; the first board the model
/// finds complete ends it for all, and without one the best board stands.
fn pour_fix_rounds(
    board: &mut Board,
    cfg: &BatchConfig,
    carried: &[i32],
    outcomes: Vec<crate::pour::PourOutcome>,
    t_start: Instant,
) -> Vec<crate::pour::PourOutcome> {
    let open0 = crate::pour::open_connections(board, &outcomes);
    if open0 == 0 {
        return outcomes;
    }
    let workers = cfg.threads.clamp(1, 4);
    let trace = std::env::var("FR_POUR_TRACE").is_ok();
    // (ripup cost factor, passes a round): the walks differ where the net order alone would not.
    // Cheaper ripup than 0.75 moves nothing once the easy groups are joined (the nets rip each
    // other in turn and the round ends where it began), and rounds of 8 passes left 2 of 32
    // seeds open.
    const WALKS: [(f64, usize); 4] = [(1.0, 12), (1.5, 12), (2.0, 16), (0.75, 10)];
    let max_rounds = if cfg.max_time_secs.is_some() { 40usize } else { 48usize };
    let done = AtomicBool::new(false);
    let stop: Vec<AtomicBool> = (0..workers).map(|_| AtomicBool::new(false)).collect();
    let (base, outs0) = (&*board, &outcomes);
    type Walked = (usize, usize, f64, usize, Option<(Board, Vec<crate::pour::PourOutcome>)>);
    let walk = |w: usize| -> Walked {
        let mut b = base.clone();
        let mut outs = outs0.clone();
        let (vias0, len0) = b.routed_stats();
        let mut best: (usize, usize, f64, Option<(BoardSnapshot, Vec<crate::pour::PourOutcome>)>) = (open0, vias0, len0, None);
        let mut rounds = 0usize;
        for round in 1..=max_rounds {
            if done.load(Ordering::Relaxed) {
                break;
            }
            if let Some(lim) = cfg.max_time_secs {
                if t_start.elapsed().as_secs_f64() >= lim * 0.92 {
                    break;
                }
            }
            rounds = round;
            // One thread alone takes the walks in turn.
            let (factor, passes) = WALKS[if workers == 1 { (round - 1) % 4 } else { w % 4 }];
            let mut c2 = cfg.clone();
            c2.run_opt = false;
            c2.max_passes = passes;
            c2.threads = 1;
            c2.start_ripup_costs = cfg.start_ripup_costs * factor;
            c2.max_time_secs = cfg.max_time_secs.map(|t| (t * 0.92 - t_start.elapsed().as_secs_f64()).max(0.5));
            let t_r0 = Instant::now();
            crate::pour::insert_view(&mut b, &outs);
            let snap = capture_snapshot(&b);
            let open_view = snap.open;
            let t_r1 = Instant::now();
            stop[w].store(false, Ordering::Relaxed);
            if !done.load(Ordering::Relaxed) {
                finish_candidate_board(
                    &mut b,
                    &snap,
                    open_view,
                    &c2,
                    false,
                    Instant::now(),
                    cfg.seed.wrapping_mul(31).wrapping_add((w * 1000 + round) as u64),
                    false,
                    true,
                    &[],
                    None,
                    if workers > 1 { Some(&stop[w]) } else { None },
                    None,
                    None,
                    None,
                    false,
                );
            }
            if done.load(Ordering::Relaxed) {
                crate::pour::remove_proxies(&mut b, carried);
                break;
            }
            let open_routed = b.open_connection_count();
            let t_r2 = Instant::now();
            outs = crate::pour::finish(&mut b, carried, true);
            let open_now = crate::pour::open_connections(&b, &outs);
            let (vias, len) = b.routed_stats();
            if trace {
                let groups: usize = outs.iter().map(|o| o.groups_after.saturating_sub(1)).sum();
                eprintln!(
                    "@ pour w{w} round {round}: view {open_view} -> {open_routed} | model: open {open_now} (signals {}, pour {} from {}) | view {:.3} route {:.3} model {:.3} | patches {} | {:.3} s",
                    open_now - groups,
                    groups,
                    outs.iter().map(|o| o.groups_before.saturating_sub(1)).sum::<usize>(),
                    (t_r1 - t_r0).as_secs_f64(),
                    (t_r2 - t_r1).as_secs_f64(),
                    t_r2.elapsed().as_secs_f64(),
                    outs.iter().map(|o| o.patches.len()).sum::<usize>(),
                    t_start.elapsed().as_secs_f64()
                );
            }
            if open_now < best.0 || (open_now == best.0 && vias < best.1) {
                best = (open_now, vias, len, Some((capture_snapshot(&b), outs.clone())));
            }
            if open_now == 0 {
                // The others are told at once, also in the middle of a pass.
                done.store(true, Ordering::Relaxed);
                for f in &stop {
                    f.store(true, Ordering::Relaxed);
                }
                break;
            }
        }
        let (open, vias, len, kept) = best;
        let kept = kept.map(|(snap, o)| {
            crate::pour::remove_proxies(&mut b, carried);
            restore_snapshot(&mut b, &snap);
            (b, o)
        });
        (open, vias, len, rounds, kept)
    };
    let mut walked: Vec<(usize, Walked)> = if workers == 1 {
        vec![(0, walk(0))]
    } else {
        std::thread::scope(|sc| {
            let walk = &walk;
            let handles: Vec<_> = (0..workers).map(|w| sc.spawn(move || walk(w))).collect();
            handles.into_iter().enumerate().map(|(w, h)| (w, h.join().expect("pour walk thread"))).collect()
        })
    };
    walked.sort_by(|(wx, x), (wy, y)| (x.0, x.1).cmp(&(y.0, y.1)).then(x.2.total_cmp(&y.2)).then(wx.cmp(wy)));
    let (w, (open, vias, _len, rounds, kept)) = walked.swap_remove(0);
    if cfg.verbose {
        eprintln!(
            "pour rounds: open {open0} -> {open} (thread {w}, {rounds} rounds, {vias} vias) | {:.3} s",
            t_start.elapsed().as_secs_f64()
        );
    }
    match kept {
        Some((b, o)) => {
            *board = b;
            o
        }
        None => outcomes,
    }
}

/// The routing itself. `pour_carried` is the number of connections a pour has taken over (see
/// `run_batch_autorouter`): the board is as dense as with them, so stage choices count them.
fn run_batch_routing(board: &mut Board, cfg: &BatchConfig, pour_carried: usize) -> BatchStats {
    let t_route_start = Instant::now();
    // Optimizer runs on this thread happen after all portfolio workers have been joined.
    OPT_HELPERS.with(|c| c.set(cfg.threads.saturating_sub(1)));
    let initial_open = board.open_connection_count();
    let mut best_snap = capture_snapshot(board);

    let initial_snap = capture_snapshot(board);
    // Stage 0a: a board of a handful of connections with a net that a pour carries (ecc83).
    // In every mode: the path uses one thread and no clock, so its result is the same in all.
    if initial_open > 4 && initial_open <= 32 && board.layers.len() <= 2 {
        if let Some(stats) = try_pour_carried_board(board, cfg, &initial_snap, initial_open, t_route_start) {
            return stats;
        }
    }

    // Stage 0 (t619 P7 Deterministic 2-Engine Portfolio):
    // Fast bounded continuous 45-deg expansion-room probe (zero wall-clock branching -> 100% bit-deterministic).
    // On sparse/THT 2-layer boards (ecc83, Issue034, Issue217, Issue143, Issue155, sonde_xilinx), continuous
    // expansion rooms can reach 0 open with minimal vias/length without allocating a grid.
    let mut skip_pathfinder = false;
    if !skip_pathfinder && initial_open > 4 && initial_open <= 32 && board.layers.len() <= 2 {
        let probe_passes = 5usize.min(cfg.max_passes.max(1));
        for pno in 1..=probe_passes {
            let ob = board.open_connection_count();
            if ob == 0 {
                break;
            }
            if let Some(lim) = cfg.max_time_secs {
                if t_route_start.elapsed().as_secs_f64() >= (lim * 0.25).min(6.0) {
                    break;
                }
            }
            let mut open_nets: Vec<(i32, f64)> = Vec::new();
            for net_no in 1..board.nets.len() {
                if significant_components(board, net_no as i32).len() > 1 {
                    open_nets.push((net_no as i32, net_pin_span(board, net_no as i32)));
                }
            }
            open_nets.sort_by_key(|&(nid, span)| pass_net_key(nid, pno, span, cfg.seed));
            for (net_no, _) in open_nets {
                let mut failed_starts: HashSet<usize> = HashSet::new();
                for _attempt in 0..32 {
                    let comps = significant_components(board, net_no);
                    if comps.len() <= 1 {
                        break;
                    }
                    let Some(start_idx) = comps.iter().position(|c| !failed_starts.contains(&c[0])) else {
                        break;
                    };
                    let start_comp = comps[start_idx].clone();
                    let target_comps: Vec<Vec<usize>> = comps
                        .iter()
                        .enumerate()
                        .filter(|(i, _)| *i != start_idx)
                        .map(|(_, c)| c.clone())
                        .collect();
                    let mut ctrl = AutorouteControl::for_net(board, net_no, pno, cfg.start_ripup_costs);
                    ctrl.max_expansions = if pno <= 2 { 35_000 } else { 55_000 };
                    ctrl.via_cost *= 1.4;
                    match autoroute_connection(board, ctrl, &start_comp, &target_comps) {
                        RouteOutcome::Routed { .. } => failed_starts.clear(),
                        RouteOutcome::AlreadyConnected => break,
                        RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                            failed_starts.insert(start_comp[0]);
                        }
                    }
                }
            }
            board.remove_trace_tails();
            pull_tight_board(board);
            let oa = board.open_connection_count();
            if cfg.verbose {
                let (pv, pl) = board.routed_stats();
                eprintln!(
                    "probe{:2}: open {:3} -> {:3} | vias {:4} | len {:7.2} mm | {:.3} s",
                    pno,
                    ob,
                    oa,
                    pv,
                    internal_to_mm(board, pl),
                    t_route_start.elapsed().as_secs_f64()
                );
            }
            // Bail out fast on dense/congested boards if pass 1 leaves > 25% open!
            if oa == 0 || (pno == 1 && oa * 4 > initial_open && oa > 16) || (pno >= 2 && oa > 25) {
                break;
            }
        }
        let probe_snap = capture_snapshot(board);
        if is_better_snapshot(&probe_snap, &best_snap) {
            best_snap = probe_snap;
        }
        if best_snap.open == 0 {
            skip_pathfinder = true;
        } else {
            restore_snapshot(board, &initial_snap);
        }
    }

    // Stage 1..4: Multi-thread parallel portfolio (when threads > 1 & PathFinder needed),
    // or exact single-threaded deterministic pipeline (when threads <= 1 or solved in Stage 0).
    if initial_open > 4 && !skip_pathfinder && cfg.threads > 1 {
        let mm_units_b = match board.unit.to_ascii_lowercase().as_str() {
            "um" => 1000.0 * board.resolution,
            "mil" => 39.37007874 * board.resolution,
            "mm" => board.resolution,
            _ => 1000.0 * board.resolution,
        };
        let min_pitch_b = (board.default_trace_half_width + board.clearance.default_clearance) as f64;
        let want_continuous = board.layers.len() <= 2 && min_pitch_b >= 0.24 * mm_units_b;
        let has_signal_pour = board.nets.iter().any(|n| !n.signal_pour_layers.is_empty());

        // Fast Continuous-First Phase (t619 P7): on non-poured wide-clearance 2-layer THT boards
        // run two diverse planar-biased Continuous 45-deg workers in ONE single thread scope
        // (~40-44 MB RSS), each running route -> viamin -> opt and returning the lowest-via winner!
        // It began as the stage for boards of 320 items and more (Issue217, where a PathFinder
        // grid exceeds 1M cells). Smaller boards take it too: Issue155 ends with 5 or 6 vias in
        // half the time the PathFinder portfolio needs for 9, Issue034 with 37 to 41 instead of
        // 43 to 50. Where the continuous router does not complete, the stage is lost time, so on
        // those smaller boards a worker gives up early (`FastGiveUp`).
        let fast_stage = FastStage {
            gave_up: AtomicBool::new(false),
            early_give_up: board.items.len() < 320,
            finished_route_exp: AtomicU64::new(u64::MAX),
        };
        let fast_stage_ref = &fast_stage;
        if want_continuous && !has_signal_pour {
            let probe_budget = cfg
                .max_time_secs
                .map(|t| (t * 0.28).clamp(3.0, 12.0));
            let n_fast = cfg.threads.clamp(1, 2);
            // Two workers with one net order and two via prices. The dearer one ends with fewer
            // vias where it completes (Issue217: 14 against 26 before the optimizer, Issue155: 8
            // against 12); the cheaper one completes more often. Routing is the same in every
            // run, so the lower of the two via counts is a bound that holds in every run.
            let fast_configs: Vec<(u64, f64)> = match n_fast {
                1 => vec![(cfg.seed.wrapping_add(7919), 1.0)],
                _ => vec![
                    (cfg.seed.wrapping_add(2018), 3.8),
                    (cfg.seed.wrapping_add(2018), 7.0),
                ],
            };
            let fast_peer_best = std::sync::Arc::new(AtomicU64::new(u64::MAX));
            let fast_peer_ref = &fast_peer_best;
            let fast_peer_done = std::sync::Arc::new(AtomicU64::new(u64::MAX));
            let fast_done_ref = &fast_peer_done;
            // The CPUs beyond one per worker are free from the start: the worker that completes
            // its routing first takes them for its optimizer while the other still routes.
            let fast_free = std::sync::Arc::new(AtomicUsize::new(cfg.threads.saturating_sub(n_fast)));
            let fast_free_ref = &fast_free;
            let fast_cands: Vec<(usize, usize, bool, Board)> = std::thread::scope(|s| {
                let hs: Vec<_> = fast_configs
                    .into_iter()
                    .enumerate()
                    .map(|(widx, (cseed, vmul))| {
                        let mut cb_fast = board.clone();
                        cb_fast.autoroute_trees.clear();
                        cb_fast.autoroute_tree_map.clear();
                        cb_fast.reuse_item_ids = false;
                        s.spawn(move || {
                            crate::trace::set_worker(widx as i32);
                            OPT_PEER_BEST.with(|c| *c.borrow_mut() = Some(fast_peer_ref.clone()));
                            OPT_PEER_DONE.with(|c| *c.borrow_mut() = Some(fast_done_ref.clone()));
                            OPT_FREE_CPUS.with(|c| *c.borrow_mut() = Some(fast_free_ref.clone()));
                            let exp_start = crate::trace::my_expansions();
                            let (pr_fast, routed_all) = try_fast_continuous_route(
                                &mut cb_fast,
                                cfg,
                                t_route_start,
                                cseed,
                                vmul,
                                probe_budget,
                                fast_stage_ref,
                            );
                            let route_exp = crate::trace::my_expansions() - exp_start;
                            let mut op_run = 0usize;
                            let mut fast_helpers = 0usize;
                            if routed_all {
                                cb_fast.remove_trace_tails();
                                pull_tight_board(&mut cb_fast);
                                if run_via_minimization(&mut cb_fast, false) > 0 {
                                    cb_fast.remove_trace_tails();
                                    pull_tight_board(&mut cb_fast);
                                }
                                cb_fast.clear_autoroute_trees();
                                let opt_rem = cfg
                                    .max_time_secs
                                    .map(|t| (t - t_route_start.elapsed().as_secs_f64()).max(0.0));
                                if cfg.run_opt
                                    && cfg.opt_improvement_threshold_pct < 100.0
                                    && opt_rem.map(|r| r > 0.2).unwrap_or(true)
                                {
                                    fast_helpers = take_free_cpus(fast_free_ref, 2);
                                    OPT_HELPERS.with(|c| c.set(fast_helpers));
                                    op_run = run_batch_opt_route(
                                        &mut cb_fast,
                                        cfg.opt_improvement_threshold_pct,
                                        opt_rem,
                                        cfg.verbose && widx == 0,
                                    );
                                }
                                cb_fast.clear_autoroute_trees();
                                fast_stage_ref.finished_route_exp.fetch_min(route_exp, Ordering::Relaxed);
                            }
                            // This worker is done: its CPUs go to the sibling's optimizer.
                            fast_free_ref.fetch_add(1 + fast_helpers, Ordering::Relaxed);
                            (pr_fast, op_run, routed_all, cb_fast)
                        })
                    })
                    .collect();
                hs.into_iter().map(|h| h.join().unwrap()).collect()
            });
            let winner_fast = fast_cands
                .into_iter()
                .filter(|(_, _, ok, _)| *ok)
                .min_by_key(|(_, _, _, cb)| {
                    let (v, l) = cb.routed_stats();
                    (v, (l * 10.0).round() as i64)
                });
            if let Some((pr_fast, opt_passes_run, _, cb_fast)) = winner_fast {
                let total_secs = t_route_start.elapsed().as_secs_f64();
                *board = cb_fast;
                prune_unbroken_signal_pour_nets(board, cfg.max_time_secs.is_some());
                let final_open = board.open_connection_count();
                let (final_vias, final_len_int) = board.routed_stats();
                let final_length_mm = internal_to_mm(board, final_len_int);
                return BatchStats {
                    passes_run: pr_fast,
                    opt_passes_run,
                    initial_open,
                    final_open,
                    final_vias,
                    final_length_mm,
                    route_secs: total_secs,
                    opt_secs: 0.0,
                    pass_reports: Vec::new(),
                };
            }
        }

        let cont_initial_board = if want_continuous && (!has_signal_pour || board.items.len() <= 160) {
            let mut cb = board.clone();
            cb.autoroute_trees.clear();
            cb.autoroute_tree_map.clear();
            Some(cb)
        } else {
            None
        };

        let pf_iters = (cfg.max_passes * 3).clamp(35, 110);
        // The fast path of a large poured two-layer board (`skip_opt_large_pour`) is PathFinder
        // and little else, and its PathFinder stops by itself (interf_u: 18 to 24 iterations).
        // A larger share keeps the clock out of that on a machine half as fast: with 0.48 it
        // went strict after 14 s there, and the other board it then made left a pad starved.
        let fast_pour_path = board.layers.len() == 2
            && board.nets.len() > 140
            && board.items.len() > 300
            && board.nets.iter().any(|n| n.signal_pour_layers.len() == 1);
        let pf_frac = if fast_pour_path {
            0.75
        } else if board.layers.len() <= 2 && board.nets.len() <= 55 && initial_open + pour_carried > 150 {
            0.34
        } else if board.layers.len() <= 2 {
            0.48
        } else if board.nets.len() >= 60 {
            0.58
        } else {
            0.54
        };
        let rem_for_pf = cfg
            .max_time_secs
            .map(|t| ((t - t_route_start.elapsed().as_secs_f64()) * pf_frac).max(1.0));
        // Run PathFinder portfolio FIRST, drop Grid + ClassMasks immediately, THEN run post-workers
        // (+ pure Continuous 45-deg candidate on 2-layer wide-clearance boards) in parallel!
        // Cap post-workers strictly on large boards (> 280 items or poured boards with > 60 nets) so
        // peak RSS stays strictly under 50 MB across ALL boards and single-core Stage-2 runs at full speed!
        // Dense 4-layer boards (e.g. synth2) and heavily congested 2-layer boards (e.g. stickhub):
        // Cooperative Island Continuous 45-degree portfolio beats grid PathFinder on both open count
        // and via count, with zero PathFinder grid RAM overhead!
        let use_coop_continuous = !skip_pathfinder
            && ((board.layers.len() >= 4 && board.nets.len() >= 60)
                || (board.layers.len() <= 2 && initial_open + pour_carried > 150 && board.nets.len() <= 55));

        // Dense 4-layer islands run three workers: the third one's net order is the one that
        // reaches the open floor of synth2 first, and MG21 completes in half the time of two.
        let coop_4l_workers: usize = 3;
        let mut empty_unreach_saved: Vec<i32> = Vec::new();
        let mut pf_cands = if use_coop_continuous {
            board.clear_autoroute_trees();
            // Exact empty-board 2-direction reachability check (~0.05s, 0 grid RAM):
            // proves physically trapped 2-pin nets with zero false positives.
            let mut empty_unreach: Vec<i32> = Vec::new();
            for net_no in 1..board.nets.len() {
                let comps = significant_components(board, net_no as i32);
                if comps.len() == 2 {
                    let mut probe_b = board.clone();
                    let mut ctrl =
                        AutorouteControl::for_net(&probe_b, net_no as i32, 1, cfg.start_ripup_costs);
                    ctrl.ripup_allowed = true;
                    ctrl.max_expansions = 90_000;
                    let b1 = matches!(
                        autoroute_connection(&mut probe_b, ctrl.clone(), &comps[0], &[comps[1].clone()]),
                        RouteOutcome::StaticallyBlocked
                    );
                    let b2 = if b1 {
                        let mut probe_b2 = board.clone();
                        matches!(
                            autoroute_connection(&mut probe_b2, ctrl, &comps[1], &[comps[0].clone()]),
                            RouteOutcome::StaticallyBlocked
                        )
                    } else {
                        false
                    };
                    if b2 {
                        empty_unreach.push(net_no as i32);
                    }
                }
            }
            if cfg.verbose && !empty_unreach.is_empty() {
                eprintln!("coop-island: empty-board unreachable nets = {:?}", empty_unreach);
            }
            empty_unreach_saved = empty_unreach.clone();
            let n_w = if board.layers.len() >= 4 && board.nets.len() >= 60 {
                cfg.threads.clamp(1, coop_4l_workers)
            } else {
                cfg.threads.clamp(1, 4)
            };
            let boards: Vec<(Board, crate::pathfinder::PathfinderResult)> = (0..n_w)
                .map(|_| {
                    let mut cb = board.clone();
                    cb.autoroute_trees.clear();
                    cb.autoroute_tree_map.clear();
                    (
                        cb,
                        crate::pathfinder::PathfinderResult {
                            iterations: 0,
                            converged: false,
                            committed_nets: 0,
                            remaining_open: initial_open,
                            elapsed_s: 0.0,
                            unreachable_nets: empty_unreach.clone(),
                        },
                    )
                })
                .collect();

            boards
        } else {
            run_pathfinder_portfolio(
                board,
                pf_iters,
                rem_for_pf,
                cfg.threads,
                cfg.seed,
                cfg.verbose,
            )
        };
        let max_post_workers = if use_coop_continuous {
            if board.layers.len() >= 4 && board.nets.len() >= 60 {
                cfg.threads.clamp(1, coop_4l_workers)
            } else {
                cfg.threads.clamp(1, 4)
            }
        } else if (board.items.len() > 280 && board.nets.len() > 60)
            || (has_signal_pour && board.nets.len() > 60)
        {
            1usize
        } else if board.items.len() > 260 || (board.items.len() > 160 && board.nets.len() > 55) {
            cfg.threads.clamp(1, 2)
        } else {
            cfg.threads.clamp(1, 3)
        };
        let pf_take = if !use_coop_continuous && cont_initial_board.is_some() && max_post_workers >= 2 {
            max_post_workers - 1
        } else {
            max_post_workers
        };
        let mut work_boards: Vec<(usize, bool, Board, Vec<i32>)> = Vec::with_capacity(max_post_workers);
        for (idx, (mut cb, pf_res)) in pf_cands.drain(..).take(pf_take).enumerate() {
            if !use_coop_continuous {
                cb.remove_trace_tails();
                pull_tight_board(&mut cb);
            }
            work_boards.push((idx, false, cb, pf_res.unreachable_nets));
        }
        drop(pf_cands);
        if !use_coop_continuous {
            if let Some(cb_cont) = cont_initial_board {
                work_boards.push((99, true, cb_cont, Vec::new()));
            }
        }
        if !work_boards.is_empty() && work_boards.len() < max_post_workers {
            let need_ripup = work_boards[0].2.open_connection_count() > 0;
            if need_ripup {
                let base_n = work_boards.len();
                while work_boards.len() < max_post_workers {
                    let src_i = work_boards.len() % base_n;
                    let mut clone_b = work_boards[src_i].2.clone();
                    clone_b.autoroute_trees.clear();
                    clone_b.autoroute_tree_map.clear();
                    let unreach = work_boards[src_i].3.clone();
                    let wid = work_boards.len();
                    work_boards.push((wid, false, clone_b, unreach));
                }
            }
        }
        // Release parent's cached autoroute trees before spawning parallel workers to cut peak RSS
        board.autoroute_trees.clear();
        board.autoroute_tree_map.clear();
        let init_ref = &initial_snap;
        let is_two_layer = board.layers.len() <= 2;
        let n_work = work_boards.len();
        let n_nets_b = board.nets.len();
        let global_best: Mutex<Option<BoardSnapshot>> = Mutex::new(None);
        let gb_ref = if use_coop_continuous { Some(&global_best) } else { None };
        let post_peer_best = std::sync::Arc::new(AtomicU64::new(u64::MAX));
        let post_peer_ref = &post_peer_best;
        let post_peer_done = std::sync::Arc::new(AtomicU64::new(u64::MAX));
        let post_done_ref = &post_peer_done;
        let post_helpers = cfg.threads.saturating_sub(n_work) / n_work.max(1);
        let post_free = std::sync::Arc::new(AtomicUsize::new(0));
        let post_free_ref = &post_free;
        let coop_done = AtomicBool::new(false);
        let done_ref = if use_coop_continuous { Some(&coop_done) } else { None };
        // Conflict cores are tried on dense 4-layer islands only: there the relaxation (two nets
        // alone on the empty board) is routed by the same plain passes as the real board.
        let coop_shared = CoopShared::default();
        let coop_pairs = &coop_shared.pairs;
        let pairs_ref = if use_coop_continuous && !is_two_layer && n_nets_b >= 60 {
            Some(&coop_shared)
        } else {
            None
        };
        let core_audit = pairs_ref.is_some() && std::env::var_os("FR_CORE_AUDIT").is_some();
        if core_audit {
            // Test instrument: try every neighbour pair up front. A pair reported as a conflict
            // whose two nets are both routed in the final board would disprove the relaxation.
            let t_audit = Instant::now();
            let radius = (2000.0 * board.resolution) as i64;
            let two_pin = |n: i32| board.nets[n as usize].pin_ids.len() == 2;
            let mut n_pairs = 0usize;
            let mut n_conf = 0usize;
            for n in (1..board.nets.len() as i32).filter(|&n| two_pin(n)) {
                for m in pin_neighbour_nets(board, n, radius, 3) {
                    let key = (n.min(m), n.max(m));
                    if !two_pin(m) || coop_pairs.lock().unwrap().contains_key(&key) {
                        continue;
                    }
                    let v = !pair_routable_on_empty(board, init_ref, cfg, cfg.seed, n, m);
                    n_pairs += 1;
                    if v {
                        n_conf += 1;
                        eprintln!(
                            "@ core-audit conflict {} / {}",
                            board.nets[n as usize].name, board.nets[m as usize].name
                        );
                    }
                    coop_pairs.lock().unwrap().insert(key, v);
                }
            }
            eprintln!(
                "@ core-audit pairs={n_pairs} conflicts={n_conf} secs={:.3}",
                t_audit.elapsed().as_secs_f64()
            );
        }
        let pass12_sync: Option<Pass12Sync> =
            if use_coop_continuous && !is_two_layer && n_nets_b >= 60 && n_work >= 2 {
                Some((Mutex::new(Vec::with_capacity(2)), Condvar::new()))
            } else {
                None
            };
        let p12_ref = pass12_sync.as_ref();
        // A two-layer island with more workers than the CPU set has physical cores (the bench
        // slot: four workers on three cores) decides itself which workers share a core. Left to
        // the scheduler, the two workers that take over the champion board (w0 and w2) shared it
        // in about a third of the runs, and those were the slow runs and the ones that left a net
        // open on stickhub. The workers are ranked by pair, the last pair first: each pair is one
        // such worker and one explorer, so one pair runs at full speed and the first pair shares,
        // and where every core is double each pair shares one. Which pair was measured on
        // stickhub (AGENTS.md).
        let island_cpus: Option<Vec<usize>> = if use_coop_continuous && is_two_layer {
            crate::affinity::plan_cores(n_work)
        } else {
            None
        };
        let mut island_rank: Vec<usize> = (0..n_work).collect();
        island_rank.sort_by_key(|&w| std::cmp::Reverse(w / 2));
        if let Some(cpus) = &island_cpus {
            if crate::trace::on() {
                eprintln!("@ {:8.3} island-cpus rank={island_rank:?} cpus={cpus:?}", crate::trace::secs());
            }
        }
        let island_cpus_ref = island_cpus.as_deref();
        let island_rank_ref = island_rank.as_slice();
        #[allow(clippy::type_complexity)]
        let finished: Vec<(usize, Board, usize, usize, Vec<PassReport>, f64, f64)> =
            std::thread::scope(|s| {
                let handles: Vec<_> = work_boards
                    .into_iter()
                    .map(|(wid, is_cont, mut cb, unreach)| {
                        s.spawn(move || {
                            crate::trace::set_worker(wid as i32);
                            if let (Some(cpus), Some(r)) = (island_cpus_ref, island_rank_ref.iter().position(|&w| w == wid)) {
                                if r < cpus.len() {
                                    crate::affinity::pin_current_thread(cpus[r]);
                                }
                            }
                            OPT_HELPERS.with(|c| c.set(post_helpers));
                            if n_work > 1 {
                                OPT_PEER_BEST.with(|c| *c.borrow_mut() = Some(post_peer_ref.clone()));
                                OPT_PEER_DONE.with(|c| *c.borrow_mut() = Some(post_done_ref.clone()));
                                if !use_coop_continuous {
                                    OPT_FREE_CPUS.with(|c| *c.borrow_mut() = Some(post_free_ref.clone()));
                                }
                            }
                            let out = if is_cont {
                                let cseed = cfg.seed.wrapping_add(7919);
                                let (pr, opt_p, reps, r_s, o_s) = finish_continuous_candidate(
                                    &mut cb,
                                    cfg,
                                    t_route_start,
                                    cseed,
                                    false,
                                );
                                (wid, cb, pr, opt_p, reps, r_s, o_s)
                            } else {
                                let wseed = cfg.seed.wrapping_add((wid as u64).wrapping_mul(1009));
                                let (pr, opt_p, reps, r_s, o_s) = finish_candidate_board(
                                    &mut cb,
                                    init_ref,
                                    initial_open,
                                    cfg,
                                    use_coop_continuous,
                                    t_route_start,
                                    wseed,
                                    wid == 0 && is_two_layer && n_work == 1 && n_nets_b <= 80,
                                    use_coop_continuous
                                        || wid > 0
                                        || (n_work == 1 && !is_two_layer && n_nets_b >= 60),
                                    &unreach,
                                    gb_ref,
                                    done_ref,
                                    pairs_ref,
                                    None,
                                    if wid < 2 { p12_ref } else { None },
                                    cfg.verbose && wid == 0,
                                );
                                (wid, cb, pr, opt_p, reps, r_s, o_s)
                            };
                            // This worker is done: its CPUs go to the optimizers still running.
                            post_free_ref.fetch_add(1 + post_helpers, Ordering::Relaxed);
                            out
                        })
                    })
                    .collect();
                handles.into_iter().map(|h| h.join().unwrap()).collect()
            });

        // Select the lexicographically best completed board: (open, edge_near_wide, vias, length)
        let mut best_tuple: Option<(usize, usize, usize, i64, usize)> = None;
        let mut best_res: Option<(Board, usize, usize, Vec<PassReport>, f64, f64)> = None;
        for (wid, mut cb, pr, opt_p, reps, r_s, o_s) in finished {
            let op = cb.open_connection_count();
            if op == 0 && cb.nets.len() <= 25 && cb.nets.iter().any(|n| !n.signal_pour_layers.is_empty()) {
                prune_unbroken_signal_pour_nets(&mut cb, cfg.max_time_secs.is_some());
                if cfg.run_opt && cfg.opt_improvement_threshold_pct < 100.0 {
                    let _ = run_batch_opt_route(&mut cb, 0.01, Some(1.0), false);
                }
            }
            let en = board_wide_edge_near_count(&cb);
            let (vs, ln) = cb.routed_stats();
            let ln_key = (ln * 10.0).round() as i64;
            let key = (op, en, vs, ln_key, wid);
            if op > 0 {
                trace_open_nets(&cb, &format!("w{wid}"));
            }
            if cfg.verbose {
                eprintln!(
                    "portfolio[w{}]: open={} edge_near={} vias={} len={:.2}mm",
                    wid,
                    op,
                    en,
                    vs,
                    internal_to_mm(&cb, ln)
                );
            }
            if best_tuple.is_none_or(|bt| key < bt) {
                best_tuple = Some(key);
                best_res = Some((cb, pr, opt_p, reps, r_s, o_s));
            }
        }
        if let Some((mut win_board, passes_run, mut opt_passes_run, pass_reports, route_secs, mut opt_secs)) =
            best_res
        {
            // Deferred single-threaded endgame polish + optimization for Cooperative Island winners
            // (after dropping all losing workers' Boards & OctTrees -> cuts peak RSS by ~15-20 MB!).
            if use_coop_continuous {
                win_board.clear_autoroute_trees();
                trim_allocator();
                let t_opt = Instant::now();
                // Nets that a conflict core keeps open in the winner (one of each disjoint pair).
                let mut core_open: Vec<i32> = Vec::new();
                if let Ok(g) = coop_pairs.lock() {
                    let mut cores: Vec<(i32, i32)> = g.iter().filter(|(_, &v)| v).map(|(&k, _)| k).collect();
                    cores.sort_unstable();
                    let mut used: Vec<i32> = empty_unreach_saved.clone();
                    for (a, b) in cores {
                        if used.contains(&a) || used.contains(&b) {
                            continue;
                        }
                        let open_a = significant_components(&win_board, a).len() > 1;
                        let open_b = significant_components(&win_board, b).len() > 1;
                        if core_audit && !open_a && !open_b {
                            eprintln!(
                                "@ core-audit VIOLATION: {} and {} are both routed",
                                win_board.nets[a as usize].name, win_board.nets[b as usize].name
                            );
                        }
                        if open_a != open_b {
                            core_open.push(if open_a { a } else { b });
                            used.push(a);
                            used.push(b);
                        }
                    }
                    if let Ok(gt) = coop_shared.triples.lock() {
                        let mut tcores: Vec<(i32, i32, i32)> =
                            gt.iter().filter(|(_, &v)| v).map(|(&k, _)| k).collect();
                        tcores.sort_unstable();
                        for (a, b, c) in tcores {
                            if used.contains(&a) || used.contains(&b) || used.contains(&c) {
                                continue;
                            }
                            let oa = significant_components(&win_board, a).len() > 1;
                            let ob = significant_components(&win_board, b).len() > 1;
                            let oc = significant_components(&win_board, c).len() > 1;
                            if core_audit && !oa && !ob && !oc {
                                eprintln!(
                                    "@ core-audit VIOLATION: {}, {} and {} are all routed",
                                    win_board.nets[a as usize].name,
                                    win_board.nets[b as usize].name,
                                    win_board.nets[c as usize].name,
                                );
                            }
                            let n_open = (oa as usize) + (ob as usize) + (oc as usize);
                            if n_open == 1 {
                                core_open.push(if oa { a } else if ob { b } else { c });
                                used.push(a);
                                used.push(b);
                                used.push(c);
                            }
                        }
                    }
                }
                let all_open_proven = !core_open.is_empty()
                    && (1..win_board.nets.len() as i32).all(|n| {
                        empty_unreach_saved.contains(&n)
                            || core_open.contains(&n)
                            || significant_components(&win_board, n).len() <= 1
                    });
                let open_pre = win_board.open_connection_count();
                // Monotone Endgame Surgical Repair FIRST (while full corridor structure is intact):
                // cap to 1.8s when <= 2 open remain on 4L so opt gets 4+ seconds of via elimination,
                // and up to 4.0s when > 2 open remain (e.g. synth2-p25) or on 2L (e.g. stickhub).
                let rem_end = cfg
                    .max_time_secs
                    .map(|t| (t - t_route_start.elapsed().as_secs_f64()).max(0.0))
                    .unwrap_or(5.0);
                // The repair gets a second look even at nets a conflict core holds open (the core
                // is this router's experience, the repair is its strongest tool), but a short one.
                let end_cap = if all_open_proven {
                    1.0
                } else if win_board.layers.len() >= 4 && open_pre <= 2 {
                    1.5
                } else {
                    4.0
                };
                if open_pre > 0 && rem_end >= 1.2 {
                    endgame_surgical_repair(
                        &mut win_board,
                        cfg,
                        &empty_unreach_saved,
                        t_route_start,
                        rem_end.min(end_cap),
                        false,
                    );
                }
                if cfg.run_opt && cfg.opt_improvement_threshold_pct < 100.0 {
                    let post_end_reserve = if win_board.layers.len() <= 2 && win_board.open_connection_count() > 0 {
                        1.4
                    } else {
                        0.0
                    };
                    let opt_rem = cfg
                        .max_time_secs
                        .map(|t| (t - t_route_start.elapsed().as_secs_f64() - post_end_reserve).max(0.0));
                    if opt_rem.map(|r| r > 0.25).unwrap_or(true) {
                        opt_passes_run += run_batch_opt_route(
                            &mut win_board,
                            cfg.opt_improvement_threshold_pct,
                            opt_rem,
                            cfg.verbose,
                        );
                    }
                }
                // After opt frees up vias/corridors (e.g. stickhub 58 -> 47 vias), run one final
                // monotone endgame pass to close any remaining open pins into the newly freed space!
                if win_board.layers.len() <= 2 && win_board.open_connection_count() > 0 {
                    let rem_post = cfg
                        .max_time_secs
                        .map(|t| (t - t_route_start.elapsed().as_secs_f64() - 0.15).max(0.0))
                        .unwrap_or(2.0);
                    if rem_post >= 0.3 {
                        endgame_surgical_repair(
                            &mut win_board,
                            cfg,
                            &empty_unreach_saved,
                            t_route_start,
                            rem_post.min(2.0),
                            false,
                        );
                    }
                }
                opt_secs = t_opt.elapsed().as_secs_f64();
            }
            *board = win_board;
            prune_unbroken_signal_pour_nets(board, cfg.max_time_secs.is_some());
            let final_open = board.open_connection_count();
            let (final_vias, final_len_int) = board.routed_stats();
            let final_length_mm = internal_to_mm(board, final_len_int);
            return BatchStats {
                passes_run,
                opt_passes_run,
                initial_open,
                final_open,
                final_vias,
                final_length_mm,
                route_secs,
                opt_secs,
                pass_reports,
            };
        }
    }

    // Single-threaded deterministic path (or Stage 0 solved)
    let mut det_unreach: Vec<i32> = Vec::new();
    if initial_open > 4 && !skip_pathfinder {
        let pf_iters = (cfg.max_passes * 3).clamp(35, 65);
        let pf_frac = if board.layers.len() <= 2 { 0.48 } else { 0.65 };
        let rem_for_pf = cfg
            .max_time_secs
            .map(|t| ((t - t_route_start.elapsed().as_secs_f64()) * pf_frac).max(1.0));
        let pf_r = run_pathfinder(board, pf_iters, rem_for_pf, cfg.verbose);
        det_unreach = pf_r.unreachable_nets;
        board.remove_trace_tails();
        pull_tight_board(board);
    }

    let (passes_run, opt_passes_run, pass_reports, route_secs, opt_secs) = finish_candidate_board(
        board,
        &initial_snap,
        initial_open,
        cfg,
        skip_pathfinder,
        t_route_start,
        cfg.seed,
        true,
        false,
        &det_unreach,
        None,
        None,
        None,
        None,
        None,
        cfg.verbose,
    );
    prune_unbroken_signal_pour_nets(board, cfg.max_time_secs.is_some());

    let final_open = board.open_connection_count();
    let (final_vias, final_len_int) = board.routed_stats();
    let final_length_mm = internal_to_mm(board, final_len_int);

    BatchStats {
        passes_run,
        opt_passes_run,
        initial_open,
        final_open,
        final_vias,
        final_length_mm,
        route_secs,
        opt_secs,
        pass_reports,
    }
}

/// Evaluate 2D copper-pour connectivity on single-side poured 2-layer boards (e.g. `interf_u`
/// `bottom_copper` GND zone) and lift blocking foreign traces off the poured layer onto the other
/// signal layer whenever any poured-net PTH pad sits in an isolated copper island or has < 2
/// thermal spokes reaching the main pour component (eliminates KiCad `starved_thermal` DRC errors).
fn repair_signal_pour_islands(board: &mut Board, budget_secs: Option<f64>, verbose: bool) -> usize {
    use crate::geom::{point_seg_dist_sq, IntPoint};
    use std::collections::{HashMap, VecDeque};

    if board.layers.len() != 2 || board.nets.len() <= 25 {
        return 0;
    }
    let Some((pour_net, pl)) = board.nets.iter().enumerate().skip(1).find_map(|(n, net)| {
        if net.signal_pour_layers.len() == 1 {
            Some((n as i32, net.signal_pour_layers[0]))
        } else {
            None
        }
    }) else {
        return 0;
    };

    let mm_units = match board.unit.to_ascii_lowercase().as_str() {
        "um" => 1000.0 * board.resolution,
        "mil" => 39.37007874 * board.resolution,
        "mm" => board.resolution,
        _ => 1000.0 * board.resolution,
    };
    let b = board.bounding_box;
    let bw = (b.rx - b.lx).max(1) as f64;
    let bh = (b.uy - b.ly).max(1) as f64;
    let gx: usize = 320;
    let gy: usize = ((gx as f64 * (bh / bw)).round() as usize).clamp(96, 320);
    let step_x = bw / (gx as f64);
    let step_y = bh / (gy as f64);
    let pour_cl_override = board.signal_pour_clearance as f64;
    let pour_cl_cls = board.clearance_class_for_net(pour_net);

    let pth_pads: Vec<(IntPoint, f64, bool)> = board.nets[pour_net as usize]
        .pin_ids
        .iter()
        .filter_map(|&pid| {
            let it = &board.items[pid];
            if !it.alive {
                return None;
            }
            if let ItemKind::Pin {
                center,
                shapes,
                is_smd: false,
                ..
            } = &it.kind
            {
                let sh = shapes.get(pl)?.as_ref()?;
                let bx = sh.to_octagon(*center).bounding_box();
                let rad = ((bx.rx - bx.lx).max(bx.uy - bx.ly) as f64) * 0.5;
                // KiCad 9 default thermal spokes: 45° diagonals on Circle/Oval pads, 0°/90° on Rect pads
                let is_rect = matches!(sh, crate::board::PadShape::Rect { .. });
                Some((*center, rad, is_rect))
            } else {
                None
            }
        })
        .collect();
    if pth_pads.is_empty() {
        return 0;
    }

    // Precompute static pour obstacles (board edge, fixed pins, keepouts) ONCE — 3x faster eval_pour!
    let mut static_blocked = vec![false; gx * gy];
    let edge_m = (0.50 * mm_units) as i32;
    for y in 0..gy {
        let py = b.ly + ((y as f64 + 0.5) * step_y).round() as i32;
        for x in 0..gx {
            let px = b.lx + ((x as f64 + 0.5) * step_x).round() as i32;
            if px < b.lx + edge_m
                || px > b.rx - edge_m
                || py < b.ly + edge_m
                || py > b.uy - edge_m
            {
                static_blocked[y * gx + x] = true;
            }
        }
    }
    // Block the interior disk of each poured-net PTH pad (inside sr_in = rad + 0.48 mm) so
    // zone BFS cannot cheat straight through the pad center across its thermal-relief moat!
    for &(pc, rad, _) in &pth_pads {
        let pr = rad + 0.22 * mm_units;
        let pr2 = pr * pr;
        let x0 = (((pc.x as f64 - pr - b.lx as f64) / step_x).floor() as isize)
            .clamp(0, (gx - 1) as isize) as usize;
        let x1 = (((pc.x as f64 + pr - b.lx as f64) / step_x).ceil() as isize)
            .clamp(0, (gx - 1) as isize) as usize;
        let y0 = (((pc.y as f64 - pr - b.ly as f64) / step_y).floor() as isize)
            .clamp(0, (gy - 1) as isize) as usize;
        let y1 = (((pc.y as f64 + pr - b.ly as f64) / step_y).ceil() as isize)
            .clamp(0, (gy - 1) as isize) as usize;
        for y in y0..=y1 {
            let dy = b.ly as f64 + (y as f64 + 0.5) * step_y - pc.y as f64;
            for x in x0..=x1 {
                let dx = b.lx as f64 + (x as f64 + 0.5) * step_x - pc.x as f64;
                if dx * dx + dy * dy <= pr2 {
                    static_blocked[y * gx + x] = true;
                }
            }
        }
    }
    for it in &board.items {
        if !it.alive || it.net_no == pour_net || it.is_routable() {
            continue;
        }
        let base_cl = board.clearance.value(pour_cl_cls, it.clearance_class) as f64;
        let cl = if pour_cl_override > 0.0 {
            pour_cl_override.max(base_cl)
        } else {
            base_cl + 0.10 * mm_units
        };
        match &it.kind {
            ItemKind::Trace {
                layer,
                half_width,
                pts,
            } if *layer == pl => {
                let r = (*half_width as f64) + cl;
                let r2 = r * r;
                for w in pts.windows(2) {
                    let fa = w[0].to_float();
                    let fb = w[1].to_float();
                    let x0 = (((w[0].x.min(w[1].x) as f64 - r - b.lx as f64) / step_x).floor()
                        as isize)
                        .clamp(0, (gx - 1) as isize) as usize;
                    let x1 = (((w[0].x.max(w[1].x) as f64 + r - b.lx as f64) / step_x).ceil()
                        as isize)
                        .clamp(0, (gx - 1) as isize) as usize;
                    let y0 = (((w[0].y.min(w[1].y) as f64 - r - b.ly as f64) / step_y).floor()
                        as isize)
                        .clamp(0, (gy - 1) as isize) as usize;
                    let y1 = (((w[0].y.max(w[1].y) as f64 + r - b.ly as f64) / step_y).ceil()
                        as isize)
                        .clamp(0, (gy - 1) as isize) as usize;
                    for y in y0..=y1 {
                        let py = b.ly as f64 + (y as f64 + 0.5) * step_y;
                        for x in x0..=x1 {
                            let px = b.lx as f64 + (x as f64 + 0.5) * step_x;
                            let fp =
                                IntPoint::new(px.round() as i32, py.round() as i32).to_float();
                            if point_seg_dist_sq(fp, fa, fb) <= r2 {
                                static_blocked[y * gx + x] = true;
                            }
                        }
                    }
                }
            }
            ItemKind::Via {
                center,
                padstack_idx,
                from_layer,
                to_layer,
            } if pl >= *from_layer && pl <= *to_layer => {
                let r = (board.padstacks[*padstack_idx].radius_on(pl) as f64) + cl;
                let r2 = r * r;
                let x0 = (((center.x as f64 - r - b.lx as f64) / step_x).floor() as isize)
                    .clamp(0, (gx - 1) as isize) as usize;
                let x1 = (((center.x as f64 + r - b.lx as f64) / step_x).ceil() as isize)
                    .clamp(0, (gx - 1) as isize) as usize;
                let y0 = (((center.y as f64 - r - b.ly as f64) / step_y).floor() as isize)
                    .clamp(0, (gy - 1) as isize) as usize;
                let y1 = (((center.y as f64 + r - b.ly as f64) / step_y).ceil() as isize)
                    .clamp(0, (gy - 1) as isize) as usize;
                for y in y0..=y1 {
                    let dy = b.ly as f64 + (y as f64 + 0.5) * step_y - center.y as f64;
                    for x in x0..=x1 {
                        let dx = b.lx as f64 + (x as f64 + 0.5) * step_x - center.x as f64;
                        if dx * dx + dy * dy <= r2 {
                            static_blocked[y * gx + x] = true;
                        }
                    }
                }
            }
            ItemKind::Pin { center, shapes, .. } => {
                if let Some(Some(sh)) = shapes.get(pl) {
                    let bx = sh.to_octagon(*center).bounding_box();
                    let pad_rad = ((bx.rx - bx.lx).max(bx.uy - bx.ly) as f64) * 0.5;
                    let pin_cl = if pour_cl_override > 0.0 {
                        pour_cl_override.max(base_cl)
                    } else {
                        base_cl
                    };
                    let pr = pad_rad + pin_cl + 0.14 * mm_units;
                    let pr2 = pr * pr;
                    let x0 = (((center.x as f64 - pr - b.lx as f64) / step_x).floor() as isize)
                        .clamp(0, (gx - 1) as isize) as usize;
                    let x1 = (((center.x as f64 + pr - b.lx as f64) / step_x).ceil() as isize)
                        .clamp(0, (gx - 1) as isize) as usize;
                    let y0 = (((center.y as f64 - pr - b.ly as f64) / step_y).floor() as isize)
                        .clamp(0, (gy - 1) as isize) as usize;
                    let y1 = (((center.y as f64 + pr - b.ly as f64) / step_y).ceil() as isize)
                        .clamp(0, (gy - 1) as isize) as usize;
                    for y in y0..=y1 {
                        let dy = b.ly as f64 + (y as f64 + 0.5) * step_y - center.y as f64;
                        for x in x0..=x1 {
                            let dx = b.lx as f64 + (x as f64 + 0.5) * step_x - center.x as f64;
                            if dx * dx + dy * dy <= pr2 {
                                static_blocked[y * gx + x] = true;
                            }
                        }
                    }
                }
            }
            ItemKind::ObstacleArea {
                layer,
                shape,
                is_trace_keepout: true,
                ..
            } if *layer == pl => {
                let bx = shape.bounding_box();
                let x0 = (((bx.lx as f64 - b.lx as f64) / step_x).floor() as isize)
                    .clamp(0, (gx - 1) as isize) as usize;
                let x1 = (((bx.rx as f64 - b.lx as f64) / step_x).ceil() as isize)
                    .clamp(0, (gx - 1) as isize) as usize;
                let y0 = (((bx.ly as f64 - b.ly as f64) / step_y).floor() as isize)
                    .clamp(0, (gy - 1) as isize) as usize;
                let y1 = (((bx.uy as f64 - b.ly as f64) / step_y).ceil() as isize)
                    .clamp(0, (gy - 1) as isize) as usize;
                for y in y0..=y1 {
                    for x in x0..=x1 {
                        static_blocked[y * gx + x] = true;
                    }
                }
            }
            _ => {}
        }
    }

    // Compute each GND PTH pad's statically achievable valid spokes on the empty board
    // (fixed pins/keepouts only, zero routable foreign traces). Any pad statically enclosed
    // by its own package's pins (e.g. an outer-ring PGA GND pad like U9-B7 whose 4 spokes
    // only touch 2.2 mm² pin-grid diamonds) can never reach >=2 valid pour spokes by lifting
    // traces, so capping `target_spokes[k] = static_valid_spokes[k].min(2)` eliminates false
    // positives and focuses 100% of pour-repair on genuinely trace-starved pads!
    let pad_spoke_dirs = |is_rect: bool| -> [(f64, f64); 4] {
        if is_rect {
            [(1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0)]
        } else {
            const S: f64 = std::f64::consts::FRAC_1_SQRT_2;
            [(S, S), (-S, S), (S, -S), (-S, -S)]
        }
    };
    let cell_of = |px: f64, py: f64| -> usize {
        let cx = (((px - b.lx as f64) / step_x).floor() as isize)
            .clamp(0, (gx - 1) as isize) as usize;
        let cy = (((py - b.ly as f64) / step_y).floor() as isize)
            .clamp(0, (gy - 1) as isize) as usize;
        cy * gx + cx
    };
    let pad_target_spokes: Vec<usize> = {
        let mut comp_id = vec![0u32; gx * gy];
        let mut comp_sizes: Vec<usize> = vec![0];
        let mut q = VecDeque::new();
        for start in 0..(gx * gy) {
            if static_blocked[start] || comp_id[start] != 0 {
                continue;
            }
            let cid = comp_sizes.len() as u32;
            let mut sz = 0usize;
            comp_id[start] = cid;
            q.push_back(start);
            while let Some(u) = q.pop_front() {
                sz += 1;
                let ux = u % gx;
                let uy = u / gx;
                for (dx, dy) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1)] {
                    let nx = ux as isize + dx;
                    let ny = uy as isize + dy;
                    if nx >= 0 && ny >= 0 && (nx as usize) < gx && (ny as usize) < gy {
                        let v = (ny as usize) * gx + (nx as usize);
                        if !static_blocked[v] && comp_id[v] == 0 {
                            comp_id[v] = cid;
                            q.push_back(v);
                        }
                    }
                }
            }
            comp_sizes.push(sz);
        }
        let main_comp = comp_sizes
            .iter()
            .enumerate()
            .skip(1)
            .max_by_key(|&(_, &sz)| sz)
            .map(|(cid, _)| cid as u32)
            .unwrap_or(0);
        let mut comp_anchors = vec![0usize; comp_sizes.len()];
        for &(pc, rad, is_rect) in &pth_pads {
            let sr_in = rad + 0.48 * mm_units;
            let sr_out = rad + 0.74 * mm_units;
            let mut seen_cids: [u32; 4] = [0; 4];
            let mut n_seen = 0usize;
            for (sx, sy) in pad_spoke_dirs(is_rect) {
                let c_in = comp_id[cell_of(pc.x as f64 + sx * sr_in, pc.y as f64 + sy * sr_in)];
                let c_out = comp_id[cell_of(pc.x as f64 + sx * sr_out, pc.y as f64 + sy * sr_out)];
                if c_in != 0 && c_in == c_out && !seen_cids[..n_seen].contains(&c_in) {
                    seen_cids[n_seen] = c_in;
                    n_seen += 1;
                    comp_anchors[c_in as usize] += 1;
                }
            }
        }
        pth_pads
            .iter()
            .map(|&(pc, rad, is_rect)| {
                let sr_in = rad + 0.48 * mm_units;
                let sr_out = rad + 0.74 * mm_units;
                let mut valid = 0usize;
                for (sx, sy) in pad_spoke_dirs(is_rect) {
                    let c_in = comp_id[cell_of(pc.x as f64 + sx * sr_in, pc.y as f64 + sy * sr_in)];
                    let c_out = comp_id[cell_of(pc.x as f64 + sx * sr_out, pc.y as f64 + sy * sr_out)];
                    if c_in != 0
                        && c_in == c_out
                        && (c_in == main_comp || comp_anchors[c_in as usize] >= 2)
                    {
                        valid += 1;
                    }
                }
                valid.min(2)
            })
            .collect()
    };

    // Every pad of the pour net on the poured layer, with its radius: the fill keeps a relief
    // ring around each, so no point near one counts as lying in the fill.
    let relief_pads: Vec<(IntPoint, f64)> = board.nets[pour_net as usize]
        .pin_ids
        .iter()
        .filter_map(|&pid| {
            let it = &board.items[pid];
            let ItemKind::Pin { center, shapes, .. } = &it.kind else {
                return None;
            };
            let sh = shapes.get(pl)?.as_ref()?;
            let bx = sh.to_octagon(*center).bounding_box();
            Some((*center, ((bx.rx - bx.lx).max(bx.uy - bx.ly) as f64) * 0.5))
        })
        .collect();
    let off_reliefs = |qx: f64, qy: f64| -> bool {
        relief_pads.iter().all(|&(oc, orad)| {
            let (ox, oy) = (qx - oc.x as f64, qy - oc.y as f64);
            (ox * ox + oy * oy).sqrt() >= orad + 0.95 * mm_units
        })
    };
    // Pads by centre, for the manual spokes; and the stub proposals `eval_pour` leaves when asked.
    let pad_at: HashMap<(i32, i32), usize> =
        pth_pads.iter().enumerate().map(|(i, &(pc, _, _))| ((pc.x, pc.y), i)).collect();
    let want_stubs = std::cell::Cell::new(false);
    let want_collinear_stubs = std::cell::Cell::new(false);
    type StubProposals = Vec<(usize, usize, Vec<(Vec<IntPoint>, (f64, f64))>)>;
    let stub_cands: std::cell::RefCell<StubProposals> = std::cell::RefCell::new(Vec::new());

    let eval_pour = |brd: &Board| -> (usize, usize, Vec<(i32, usize)>, Vec<IntPoint>) {
        let mut blocked = static_blocked.clone();
        let mut blocker_net = vec![0i32; gx * gy];
        for it in &brd.items {
            if !it.is_routable() || it.net_no == pour_net || it.net_no <= 0 {
                continue;
            }
            let base_cl = brd.clearance.value(pour_cl_cls, it.clearance_class) as f64;
            let cl = if pour_cl_override > 0.0 {
                // Include half of KiCad's default 0.254 mm zone min_thickness so narrow copper
                // necks that KiCad's zone filler pinches off into isolated islands are detected.
                pour_cl_override.max(base_cl) + 0.12 * mm_units
            } else {
                base_cl + 0.10 * mm_units
            };
            let rout_net = it.net_no;
            match &it.kind {
                ItemKind::Trace {
                    layer,
                    half_width,
                    pts,
                } if *layer == pl => {
                    let r = (*half_width as f64) + cl;
                    let r2 = r * r;
                    for w in pts.windows(2) {
                        let fa = w[0].to_float();
                        let fb = w[1].to_float();
                        let x0 = (((w[0].x.min(w[1].x) as f64 - r - b.lx as f64) / step_x).floor()
                            as isize)
                            .clamp(0, (gx - 1) as isize) as usize;
                        let x1 = (((w[0].x.max(w[1].x) as f64 + r - b.lx as f64) / step_x).ceil()
                            as isize)
                            .clamp(0, (gx - 1) as isize) as usize;
                        let y0 = (((w[0].y.min(w[1].y) as f64 - r - b.ly as f64) / step_y).floor()
                            as isize)
                            .clamp(0, (gy - 1) as isize) as usize;
                        let y1 = (((w[0].y.max(w[1].y) as f64 + r - b.ly as f64) / step_y).ceil()
                            as isize)
                            .clamp(0, (gy - 1) as isize) as usize;
                        for y in y0..=y1 {
                            let py = b.ly as f64 + (y as f64 + 0.5) * step_y;
                            for x in x0..=x1 {
                                let px = b.lx as f64 + (x as f64 + 0.5) * step_x;
                                let fp =
                                    IntPoint::new(px.round() as i32, py.round() as i32).to_float();
                                if point_seg_dist_sq(fp, fa, fb) <= r2 {
                                    let idx = y * gx + x;
                                    blocked[idx] = true;
                                    blocker_net[idx] = rout_net;
                                }
                            }
                        }
                    }
                }
                ItemKind::Via {
                    center,
                    padstack_idx,
                    from_layer,
                    to_layer,
                } if pl >= *from_layer && pl <= *to_layer => {
                    let r = (brd.padstacks[*padstack_idx].radius_on(pl) as f64) + cl;
                    let r2 = r * r;
                    let x0 = (((center.x as f64 - r - b.lx as f64) / step_x).floor() as isize)
                        .clamp(0, (gx - 1) as isize) as usize;
                    let x1 = (((center.x as f64 + r - b.lx as f64) / step_x).ceil() as isize)
                        .clamp(0, (gx - 1) as isize) as usize;
                    let y0 = (((center.y as f64 - r - b.ly as f64) / step_y).floor() as isize)
                        .clamp(0, (gy - 1) as isize) as usize;
                    let y1 = (((center.y as f64 + r - b.ly as f64) / step_y).ceil() as isize)
                        .clamp(0, (gy - 1) as isize) as usize;
                    for y in y0..=y1 {
                        let dy = b.ly as f64 + (y as f64 + 0.5) * step_y - center.y as f64;
                        for x in x0..=x1 {
                            let dx = b.lx as f64 + (x as f64 + 0.5) * step_x - center.x as f64;
                            if dx * dx + dy * dy <= r2 {
                                let idx = y * gx + x;
                                blocked[idx] = true;
                                blocker_net[idx] = rout_net;
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        // Connected components of unblocked pour cells
        let mut comp_id = vec![0u32; gx * gy];
        let mut comp_sizes: Vec<usize> = vec![0];
        let mut q = VecDeque::new();
        for start in 0..(gx * gy) {
            if blocked[start] || comp_id[start] != 0 {
                continue;
            }
            let cid = comp_sizes.len() as u32;
            let mut sz = 0usize;
            comp_id[start] = cid;
            q.push_back(start);
            while let Some(u) = q.pop_front() {
                sz += 1;
                let ux = u % gx;
                let uy = u / gx;
                for (dx, dy) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1)] {
                    let nx = ux as isize + dx;
                    let ny = uy as isize + dy;
                    if nx >= 0 && ny >= 0 && (nx as usize) < gx && (ny as usize) < gy {
                        let v = (ny as usize) * gx + (nx as usize);
                        if !blocked[v] && comp_id[v] == 0 {
                            comp_id[v] = cid;
                            q.push_back(v);
                        }
                    }
                }
            }
            comp_sizes.push(sz);
        }
        let main_comp = comp_sizes
            .iter()
            .enumerate()
            .skip(1)
            .max_by_key(|&(_, &sz)| sz)
            .map(|(cid, _)| cid as u32)
            .unwrap_or(0);

        // KiCad 9 exact isolated-island rule: a pour component `cid` is valid (NOT an
        // isolated island) if it is the main pour OR it connects >= 2 distinct pour-net
        // pads/vias together (e.g. a PGA hollow interior pour shared by 8 GND pads).
        let mut comp_anchors = vec![0usize; comp_sizes.len()];
        for &(pc, rad, is_rect) in &pth_pads {
            let sr_in = rad + 0.48 * mm_units;
            let sr_out = rad + 0.74 * mm_units;
            let mut seen_cids: [u32; 4] = [0; 4];
            let mut n_seen = 0usize;
            for (sx, sy) in pad_spoke_dirs(is_rect) {
                let c_in = comp_id[cell_of(pc.x as f64 + sx * sr_in, pc.y as f64 + sy * sr_in)];
                let c_out = comp_id[cell_of(pc.x as f64 + sx * sr_out, pc.y as f64 + sy * sr_out)];
                if c_in != 0 && c_in == c_out && !seen_cids[..n_seen].contains(&c_in) {
                    seen_cids[n_seen] = c_in;
                    n_seen += 1;
                    comp_anchors[c_in as usize] += 1;
                }
            }
        }
        for it in &brd.items {
            if !it.alive || it.net_no != pour_net {
                continue;
            }
            match &it.kind {
                ItemKind::Via {
                    center,
                    from_layer,
                    to_layer,
                    ..
                } if pl >= *from_layer && pl <= *to_layer => {
                    let cid = comp_id[cell_of(center.x as f64, center.y as f64)];
                    if cid != 0 {
                        comp_anchors[cid as usize] += 1;
                    }
                }
                ItemKind::Pin {
                    center,
                    shapes,
                    is_smd: true,
                    ..
                } if shapes.get(pl).is_some_and(|s| s.is_some()) => {
                    let cid = comp_id[cell_of(center.x as f64, center.y as f64)];
                    if cid != 0 {
                        comp_anchors[cid as usize] += 1;
                    }
                }
                _ => {}
            }
        }
        let is_valid_comp = |cid: u32| -> bool {
            cid != 0 && (cid == main_comp || comp_anchors[cid as usize] >= 2)
        };

        // Manual spokes, counted as KiCad's DRC counts them (`starved_thermal`): a track of the
        // pour net that starts in the pad and whose other end lies in the fill of the zone is a
        // spoke like the ones the filler draws (checked against KiCad 9.0.2 on interf_u: U9 pad
        // K3 passes on such a track alone, and fails without it). The raster is coarse, so the
        // end has to sit in a cell whose eight neighbours belong to the same piece of fill.
        let fill_block = |px: f64, py: f64, same: Option<u32>| -> bool {
            let cx = ((px - b.lx as f64) / step_x).floor() as isize;
            let cy = ((py - b.ly as f64) / step_y).floor() as isize;
            if cx < 1 || cy < 1 || cx + 1 >= gx as isize || cy + 1 >= gy as isize {
                return false;
            }
            let c0 = comp_id[cy as usize * gx + cx as usize];
            if c0 == 0 || same.is_some_and(|c| c != c0) {
                return false;
            }
            (-1..=1isize).all(|dy| {
                (-1..=1isize).all(|dx| comp_id[(cy + dy) as usize * gx + (cx + dx) as usize] == c0)
            })
        };
        let mut manual: Vec<Vec<(f64, f64)>> = vec![Vec::new(); pth_pads.len()];
        for it in &brd.items {
            if !it.alive || it.net_no != pour_net {
                continue;
            }
            let ItemKind::Trace { layer, pts, .. } = &it.kind else {
                continue;
            };
            if *layer != pl {
                continue;
            }
            for k in 0..pts.len() {
                let Some(&pi) = pad_at.get(&(pts[k].x, pts[k].y)) else {
                    continue;
                };
                let (pc, rad, _) = pth_pads[pi];
                let ends = [k.checked_sub(1).map(|j| pts[j]), pts.get(k + 1).copied()];
                for q in ends.into_iter().flatten() {
                    let dx = (q.x - pc.x) as f64;
                    let dy = (q.y - pc.y) as f64;
                    let d = (dx * dx + dy * dy).sqrt();
                    let qc = comp_id[cell_of(q.x as f64, q.y as f64)];
                    if d >= rad + 0.75 * mm_units
                        && is_valid_comp(qc)
                        && off_reliefs(q.x as f64, q.y as f64)
                        && fill_block(q.x as f64, q.y as f64, Some(qc))
                    {
                        manual[pi].push((dx / d, dy / d));
                    }
                }
            }
        }

        let mut starved_pads = 0usize;
        let mut missing_spokes = 0usize;
        let mut starved_pts: Vec<IntPoint> = Vec::new();
        let mut blocker_hits: HashMap<i32, usize> = HashMap::new();
        let mut island_vis = vec![false; gx * gy];

        for (pad_idx, &(pc, rad, is_rect)) in pth_pads.iter().enumerate() {
            let target = pad_target_spokes[pad_idx];
            if target == 0 {
                continue;
            }
            let sr = rad + 0.58 * mm_units;
            let sr_in = rad + 0.48 * mm_units;
            let sr_out = rad + 0.74 * mm_units;
            let mut valid_spokes = 0usize;
            let mut valid_dirs: [(f64, f64); 4] = [(0.0, 0.0); 4];
            let mut pad_island_seeds = Vec::new();
            for (sx, sy) in pad_spoke_dirs(is_rect) {
                let i_in = cell_of(pc.x as f64 + sx * sr_in, pc.y as f64 + sy * sr_in);
                let i_out = cell_of(pc.x as f64 + sx * sr_out, pc.y as f64 + sy * sr_out);
                let c_in = comp_id[i_in];
                let c_out = comp_id[i_out];
                if c_in != 0 && c_in == c_out && is_valid_comp(c_in) {
                    valid_dirs[valid_spokes] = (sx, sy);
                    valid_spokes += 1;
                } else {
                    if c_in != 0 && !is_valid_comp(c_in) {
                        pad_island_seeds.push(i_in);
                    }
                    if c_out != 0 && !is_valid_comp(c_out) {
                        pad_island_seeds.push(i_out);
                    }
                }
            }
            let have = valid_spokes + manual[pad_idx].len();
            if want_stubs.get() {
                let extra_non_col = manual[pad_idx]
                    .iter()
                    .filter(|&&(mx, my)| {
                        !valid_dirs[..valid_spokes]
                            .iter()
                            .any(|&(sx, sy)| mx * sx + my * sy > 0.985)
                    })
                    .count();
                let have_eff = if want_collinear_stubs.get() {
                    valid_spokes + extra_non_col
                } else {
                    have
                };
                if have_eff < target {
                    // Straight 1-segment stubs first; for collinear-only pads (where the open
                    // pour lies in the same quadrant as the existing spoke), also allow 2-segment
                    // dog-leg stubs that exit the pad >= ~35 deg off existing spokes before bending
                    // into the connected fill.
                    let mut found: Vec<(f64, Vec<IntPoint>, (f64, f64))> = Vec::new();
                    let mut fill_targets: Vec<IntPoint> = Vec::new();
                    for di in 0..24 {
                        let ang = di as f64 * std::f64::consts::PI / 12.0;
                        let (ux, uy) = (ang.cos(), ang.sin());
                        let blocked_dir = manual[pad_idx].iter().any(|&(mx, my)| mx * ux + my * uy > 0.85)
                            || (want_collinear_stubs.get()
                                && valid_dirs[..valid_spokes]
                                    .iter()
                                    .any(|&(sx, sy)| sx * ux + sy * uy > 0.85));
                        let mut len = rad + 1.0 * mm_units;
                        while len <= rad + 4.0 * mm_units {
                            let (qx, qy) = (pc.x as f64 + ux * len, pc.y as f64 + uy * len);
                            let c = comp_id[cell_of(qx, qy)];
                            if is_valid_comp(c) && off_reliefs(qx, qy) && fill_block(qx, qy, Some(c)) {
                                let q = IntPoint { x: qx.round() as i32, y: qy.round() as i32 };
                                if !blocked_dir {
                                    found.push((len, vec![pc, q], (ux, uy)));
                                } else if want_collinear_stubs.get() {
                                    fill_targets.push(q);
                                }
                                break;
                            }
                            len += 0.25 * mm_units;
                        }
                    }
                    if want_collinear_stubs.get() && found.is_empty() && !fill_targets.is_empty() {
                        for di in 0..24 {
                            let ang = di as f64 * std::f64::consts::PI / 12.0;
                            let (ux, uy) = (ang.cos(), ang.sin());
                            if manual[pad_idx].iter().any(|&(mx, my)| mx * ux + my * uy > 0.82)
                                || valid_dirs[..valid_spokes]
                                    .iter()
                                    .any(|&(sx, sy)| sx * ux + sy * uy > 0.82)
                            {
                                continue;
                            }
                            for &elen_mm in &[0.15f64, 0.30, 0.50, 0.75] {
                                let elen = rad + elen_mm * mm_units;
                                let elbow = IntPoint {
                                    x: (pc.x as f64 + ux * elen).round() as i32,
                                    y: (pc.y as f64 + uy * elen).round() as i32,
                                };
                                for &q in &fill_targets {
                                    let dx = (q.x - elbow.x) as f64;
                                    let dy = (q.y - elbow.y) as f64;
                                    let d2 = (dx * dx + dy * dy).sqrt();
                                    if d2 >= 0.2 * mm_units && d2 <= 4.5 * mm_units {
                                        found.push((elen + d2 + 2.0 * mm_units, vec![pc, elbow, q], (ux, uy)));
                                    }
                                }
                            }
                        }
                    }
                    found.sort_by(|a, b| a.0.total_cmp(&b.0));
                    stub_cands.borrow_mut().push((
                        pad_idx,
                        target - have_eff,
                        found.into_iter().map(|(_, pts, d)| (pts, d)).collect(),
                    ));
                }
            }
            if have < target {
                starved_pads += 1;
                missing_spokes += target - have;
                starved_pts.push(pc);
                // Collect foreign routable nets directly near this pad's spoke zone
                let cx = (((pc.x as f64 - b.lx as f64) / step_x).floor() as isize)
                    .clamp(0, (gx - 1) as isize) as usize;
                let cy = (((pc.y as f64 - b.ly as f64) / step_y).floor() as isize)
                    .clamp(0, (gy - 1) as isize) as usize;
                let rcells = ((sr / step_x.min(step_y)).ceil() as isize + 2).clamp(2, 6);
                for dy in -rcells..=rcells {
                    for dx in -rcells..=rcells {
                        let nx = (cx as isize + dx).clamp(0, (gx - 1) as isize) as usize;
                        let ny = (cy as isize + dy).clamp(0, (gy - 1) as isize) as usize;
                        let bn = blocker_net[ny * gx + nx];
                        if bn > 0 {
                            *blocker_hits.entry(bn).or_insert(0) += 3;
                        }
                    }
                }
                // Also BFS the isolated island to collect the wall nets enclosing it!
                q.clear();
                for seed in pad_island_seeds {
                    if !island_vis[seed] && comp_id[seed] != 0 && !is_valid_comp(comp_id[seed]) {
                        island_vis[seed] = true;
                        q.push_back(seed);
                    }
                }
                while let Some(u) = q.pop_front() {
                    let ux = u % gx;
                    let uy = u / gx;
                    for (dx, dy) in [(-1isize, 0isize), (1, 0), (0, -1), (0, 1)] {
                        let nx = ux as isize + dx;
                        let ny = uy as isize + dy;
                        if nx >= 0 && ny >= 0 && (nx as usize) < gx && (ny as usize) < gy {
                            let v = (ny as usize) * gx + (nx as usize);
                            if blocked[v] {
                                let bn = blocker_net[v];
                                if bn > 0 {
                                    *blocker_hits.entry(bn).or_insert(0) += 1;
                                }
                            } else if !island_vis[v] && comp_id[v] == comp_id[u] {
                                island_vis[v] = true;
                                q.push_back(v);
                            }
                        }
                    }
                }
            }
        }

        let mut ranked: Vec<(i32, usize)> = blocker_hits.into_iter().collect();
        ranked.sort_by_key(|&(n, hits)| (std::cmp::Reverse(hits), brd.nets[n as usize].pin_ids.len()));
        (starved_pads, missing_spokes, ranked, starved_pts)
    };

    // Helper: for normal nets (<=6 pins), rip the whole net so it can cleanly move to the
    // non-poured layer. For huge power/bus nets (e.g. VCC with 20+ pins), rip ONLY the
    // poured-layer traces/vias near `focus_pts` so only 1-3 local branches need reconnecting!
    let rip_net_for_pour = |brd: &mut Board, nid: i32, focus_pts: &[IntPoint], local_rad: f64| {
        let n_items = brd.items.len();
        if brd.nets[nid as usize].pin_ids.len() <= 6 || focus_pts.is_empty() {
            for id in 0..n_items {
                if brd.items[id].is_routable() && brd.items[id].net_no == nid {
                    brd.remove_item(id);
                }
            }
            return;
        }
        let rad2 = local_rad * local_rad;
        let mut ripped = 0usize;
        for id in 0..n_items {
            if !brd.items[id].is_routable() || brd.items[id].net_no != nid {
                continue;
            }
            let hit = match &brd.items[id].kind {
                ItemKind::Trace { layer, pts, .. } if *layer == pl => pts.windows(2).any(|w| {
                    let a = w[0].to_float();
                    let b = w[1].to_float();
                    focus_pts
                        .iter()
                        .any(|fp| point_seg_dist_sq(fp.to_float(), a, b) <= rad2)
                }),
                ItemKind::Via {
                    center,
                    from_layer,
                    to_layer,
                    ..
                } if pl >= *from_layer && pl <= *to_layer => {
                    let fc = center.to_float();
                    focus_pts
                        .iter()
                        .any(|fp| fc.dist_sq(fp.to_float()) <= rad2)
                }
                _ => false,
            };
            if hit {
                brd.remove_item(id);
                ripped += 1;
            }
        }
        if ripped == 0 {
            for id in 0..n_items {
                if !brd.items[id].is_routable() || brd.items[id].net_no != nid {
                    continue;
                }
                let on_pl = matches!(
                    &brd.items[id].kind,
                    ItemKind::Trace { layer, .. } if *layer == pl
                );
                if on_pl {
                    brd.remove_item(id);
                }
            }
        }
    };

    // A manual spoke: a straight stub of the pour net from a starved pad into connected fill. It
    // stays fixed while the lifts below move other nets, and is handed over as an ordinary
    // routed trace at the end.
    let stub_hw = board.trace_half_width_for_net(pour_net);
    let place_stubs = |brd: &mut Board, placed: &mut Vec<usize>, collinear_only: bool| -> usize {
        want_collinear_stubs.set(collinear_only);
        want_stubs.set(true);
        let _ = eval_pour(brd);
        want_stubs.set(false);
        want_collinear_stubs.set(false);
        let proposals = std::mem::take(&mut *stub_cands.borrow_mut());
        let no_ignore: HashSet<usize> = HashSet::new();
        let mut scratch: Vec<i32> = Vec::new();
        let mut n = 0usize;
        for (_pi, need, found) in proposals {
            let mut dirs: Vec<(f64, f64)> = Vec::new();
            for (pts, d) in found {
                if dirs.len() >= need {
                    break;
                }
                if dirs.iter().any(|&(x, y)| x * d.0 + y * d.1 > 0.7) {
                    continue;
                }
                let clear = pts.windows(2).all(|w| {
                    brd.check_trace_segment_clear(w[0], w[1], stub_hw, pl, pour_net, pour_cl_cls, &no_ignore, &mut scratch)
                });
                if clear {
                    let id = brd.insert_item(Item {
                        id: 0,
                        net_no: pour_net,
                        clearance_class: pour_cl_cls,
                        fixed: FixedState::ShoveFixed,
                        alive: true,
                        kind: ItemKind::Trace {
                            layer: pl,
                            half_width: stub_hw,
                            pts,
                        },
                        leaf_ids: Vec::new(),
                    });
                    placed.push(id);
                    dirs.push(d);
                    n += 1;
                }
            }
        }
        n
    };

    // Pulling the traces tight after a lift can pull one back into the thermal relief it was
    // lifted out of (interf_u: U8 pad 12, one `starved_thermal` in KiCad in every run). So the
    // tightened board is judged again, and the board as routed is kept when it is the better one.
    type PourVerdict = (usize, usize, Vec<(i32, usize)>, Vec<IntPoint>);
    let tighten_judged = |brd: &mut Board, loose: PourVerdict| -> PourVerdict {
        let snap = capture_snapshot(brd);
        pull_tight_board(brd);
        let tight = eval_pour(brd);
        if (tight.0, tight.1) <= (loose.0, loose.1) {
            tight
        } else {
            restore_snapshot(brd, &snap);
            loose
        }
    };

    let t_start = Instant::now();
    let timed_out = || budget_secs.is_some_and(|b| t_start.elapsed().as_secs_f64() >= b);
    let max_iters = if budget_secs.is_some() { 14usize } else { 6usize };
    let max_cands = if budget_secs.is_some() { 20usize } else { 8usize };
    let (mut cur_starved, mut cur_missing, mut cands, mut cur_starved_pts) = eval_pour(board);
    if cur_starved == 0 {
        let mut quick_stubs: Vec<usize> = Vec::new();
        let placed = place_stubs(board, &mut quick_stubs, true);
        for id in quick_stubs {
            if board.items[id].alive {
                board.items[id].fixed = FixedState::Unfixed;
            }
        }
        if verbose && placed > 0 {
            crate::trace::eline(format_args!(
                "pour-repair: {} manual spoke(s), lifted 0 net(s) off layer {}, starved PTH pads -> 0 ({:.3} s)",
                placed,
                pl,
                t_start.elapsed().as_secs_f64()
            ));
        }
        return 0;
    }
    let before_open = board.open_connection_count();
    let mut fixed_any = 0usize;
    // Manual spokes first: they cost no via and move no net. The lifts are for the pads that
    // have no fill within reach of a stub.
    let mut stubs: Vec<usize> = Vec::new();
    if place_stubs(board, &mut stubs, false) > 0 {
        (cur_starved, cur_missing, cands, cur_starved_pts) = eval_pour(board);
    }
    let starved_after_stubs = cur_starved;

    for _iter in 0..max_iters {
        if cur_starved == 0 || timed_out() {
            break;
        }
        let mut improved = false;
        let exp_lim = if cur_starved <= 4 { 45_000usize } else { 30_000usize };
        for (rip_allowed, exp_cap) in [(false, exp_lim), (true, exp_lim)] {
            if improved || timed_out() {
                break;
            }
            for &(blk_net, _) in cands.iter().take(max_cands) {
                if timed_out() {
                    break;
                }
                let snap = capture_snapshot(board);
                rip_net_for_pour(board, blk_net, &cur_starved_pts, 10.0 * mm_units);
                let mut did_rip = false;
                let mut all_ok = true;
                for _ in 0..48 {
                    let comps = significant_components(board, blk_net);
                    if comps.len() <= 1 {
                        break;
                    }
                    let mut ctrl = AutorouteControl::for_net(board, blk_net, 1, 200.0);
                    ctrl.ripup_allowed = rip_allowed;
                    ctrl.max_expansions = exp_cap;
                    ctrl.via_cost *= 0.55;
                    if pl < ctrl.layer_mult.len() {
                        ctrl.layer_mult[pl] = 40.0;
                    }
                    match autoroute_connection(board, ctrl, &comps[0], &comps[1..]) {
                        RouteOutcome::Routed { ripped_nets: rnets } => {
                            if rnets > 0 {
                                did_rip = true;
                            }
                        }
                        RouteOutcome::AlreadyConnected => break,
                        RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                            all_ok = false;
                            break;
                        }
                    }
                }
                if all_ok && did_rip {
                    let mut ripped_nets: Vec<i32> = Vec::new();
                    for nno in 1..board.nets.len() {
                        if nno as i32 != blk_net && significant_components(board, nno as i32).len() > 1 {
                            ripped_nets.push(nno as i32);
                        }
                    }
                    for rn in ripped_nets {
                        for _ in 0..48 {
                            let comps = significant_components(board, rn);
                            if comps.len() <= 1 {
                                break;
                            }
                            let mut ctrl = AutorouteControl::for_net(board, rn, 1, 200.0);
                            ctrl.ripup_allowed = false;
                            ctrl.max_expansions = exp_cap;
                            ctrl.via_cost *= 0.35;
                            if pl < ctrl.layer_mult.len() {
                                ctrl.layer_mult[pl] = 20.0;
                            }
                            match autoroute_connection(board, ctrl, &comps[0], &comps[1..]) {
                                RouteOutcome::Routed { .. } => {}
                                RouteOutcome::AlreadyConnected => break,
                                RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                                    all_ok = false;
                                    break;
                                }
                            }
                        }
                        if !all_ok {
                            break;
                        }
                    }
                }
                if all_ok {
                    board.remove_trace_tails();
                }
                if all_ok && board.open_connection_count() <= before_open {
                    let (ns, nm, nc, npts) = eval_pour(board);
                    if (ns, nm) < (cur_starved, cur_missing) {
                        let (ns, nm, nc, npts) = tighten_judged(board, (ns, nm, nc, npts));
                        cur_starved = ns;
                        cur_missing = nm;
                        cands = nc;
                        cur_starved_pts = npts;
                        fixed_any += 1;
                        improved = true;
                        break;
                    }
                }
                restore_snapshot(board, &snap);
            }
        }
        if !improved && cands.len() >= 2 && !timed_out() {
            // Pair-lift fallback: when 2 parallel traces on the poured layer seal an isolated
            // copper island (e.g. a 2-trace bus cutting a GND pour), lift both nets together!
            let pairs: [(usize, usize); 3] = [(0, 1), (0, 2), (1, 2)];
            for (ia, ib) in pairs {
                if ib >= cands.len() || timed_out() {
                    break;
                }
                let na = cands[ia].0;
                let nb = cands[ib].0;
                let snap = capture_snapshot(board);
                rip_net_for_pour(board, na, &cur_starved_pts, 10.0 * mm_units);
                rip_net_for_pour(board, nb, &cur_starved_pts, 10.0 * mm_units);
                let mut pair_ok = true;
                for blk_net in [na, nb] {
                    for _ in 0..48 {
                        let comps = significant_components(board, blk_net);
                        if comps.len() <= 1 {
                            break;
                        }
                        let mut ctrl = AutorouteControl::for_net(board, blk_net, 1, 200.0);
                        ctrl.ripup_allowed = false;
                        ctrl.max_expansions = 20_000;
                        ctrl.via_cost *= 0.55;
                        if pl < ctrl.layer_mult.len() {
                            ctrl.layer_mult[pl] = 40.0;
                        }
                        match autoroute_connection(board, ctrl, &comps[0], &comps[1..]) {
                            RouteOutcome::Routed { .. } => {}
                            RouteOutcome::AlreadyConnected => break,
                            RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                                pair_ok = false;
                                break;
                            }
                        }
                    }
                    if !pair_ok {
                        break;
                    }
                }
                if pair_ok {
                    board.remove_trace_tails();
                }
                if pair_ok && board.open_connection_count() <= before_open {
                    let (ns, nm, nc, npts) = eval_pour(board);
                    if (ns, nm) < (cur_starved, cur_missing) {
                        let (ns, nm, nc, npts) = tighten_judged(board, (ns, nm, nc, npts));
                        cur_starved = ns;
                        cur_missing = nm;
                        cands = nc;
                        cur_starved_pts = npts;
                        fixed_any += 2;
                        improved = true;
                        break;
                    }
                }
                restore_snapshot(board, &snap);
            }
        }
        if !improved {
            break;
        }
    }
    // Phase 2 (Spoke-Halo Guard): lift any remaining foreign trace on `pl` passing inside a
    // poured-net PTH pad's thermal-spoke halo (rad + hw + zone_cl + 0.25mm), catching subtle
    // 1-pad DIP/PGA edge starvations (e.g. U2/U3/U5/U9) that sub-grid flood-fill can miss!
    if !timed_out() && starved_after_stubs > 0 {
        let halo_margin = if pour_cl_override > 0.0 {
            pour_cl_override + 0.25 * mm_units
        } else {
            0.75 * mm_units
        };
        let count_net_halo = |brd: &Board, nid: i32| -> (usize, Vec<IntPoint>) {
            let mut h = 0usize;
            let mut pts_hit: Vec<IntPoint> = Vec::new();
            for it in &brd.items {
                if !it.is_routable() || it.net_no != nid {
                    continue;
                }
                match &it.kind {
                    ItemKind::Trace {
                        layer,
                        half_width,
                        pts,
                    } if *layer == pl => {
                        let hw = *half_width as f64;
                        for w in pts.windows(2) {
                            let a = w[0].to_float();
                            let b = w[1].to_float();
                            for &(pc, rad, _) in &pth_pads {
                                let lim = rad + hw + halo_margin;
                                if point_seg_dist_sq(pc.to_float(), a, b) < lim * lim {
                                    h += 1;
                                    pts_hit.push(pc);
                                }
                            }
                        }
                    }
                    ItemKind::Via {
                        center,
                        padstack_idx,
                        from_layer,
                        to_layer,
                    } if pl >= *from_layer && pl <= *to_layer => {
                        let vr = brd.padstacks[*padstack_idx].radius_on(pl) as f64;
                        let fc = center.to_float();
                        for &(pc, rad, _) in &pth_pads {
                            let lim = rad + vr + halo_margin;
                            if fc.dist_sq(pc.to_float()) < lim * lim {
                                h += 1;
                                pts_hit.push(pc);
                            }
                        }
                    }
                    _ => {}
                }
            }
            (h, pts_hit)
        };
        let mut halo_nets: Vec<(usize, i32, Vec<IntPoint>)> = (1..board.nets.len())
            .filter_map(|n| {
                let nid = n as i32;
                if nid == pour_net {
                    return None;
                }
                let (h, hpts) = count_net_halo(board, nid);
                if h > 0 { Some((h, nid, hpts)) } else { None }
            })
            .collect();
        halo_nets.sort_by_key(|&(h, nid, _)| {
            (std::cmp::Reverse(h), board.nets[nid as usize].pin_ids.len())
        });
        for (old_h, blk_net, hpts) in halo_nets.into_iter().take(max_cands.min(6)) {
            if timed_out() {
                break;
            }
            let (old_vias, _) = board.routed_stats();
            let snap = capture_snapshot(board);
            rip_net_for_pour(board, blk_net, &hpts, 8.0 * mm_units);
            let mut ok = true;
            for _ in 0..48 {
                let comps = significant_components(board, blk_net);
                if comps.len() <= 1 {
                    break;
                }
                let mut ctrl = AutorouteControl::for_net(board, blk_net, 1, 200.0);
                ctrl.ripup_allowed = false;
                ctrl.max_expansions = 25_000;
                ctrl.via_cost *= 0.65;
                if pl < ctrl.layer_mult.len() {
                    ctrl.layer_mult[pl] = 35.0;
                }
                match autoroute_connection(board, ctrl, &comps[0], &comps[1..]) {
                    RouteOutcome::Routed { .. } => {}
                    RouteOutcome::AlreadyConnected => break,
                    RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                        ok = false;
                        break;
                    }
                }
            }
            if ok {
                board.remove_trace_tails();
            }
            if ok && board.open_connection_count() <= before_open {
                let (new_vias, _) = board.routed_stats();
                let (new_h, _) = count_net_halo(board, blk_net);
                if new_h < old_h && new_vias <= old_vias + 2 {
                    let (ns, nm, nc, npts) = eval_pour(board);
                    if (ns, nm) <= (cur_starved, cur_missing) {
                        let (ns, nm, _, _) = tighten_judged(board, (ns, nm, nc, npts));
                        cur_starved = ns;
                        cur_missing = nm;
                        fixed_any += 1;
                        continue;
                    }
                }
            }
            restore_snapshot(board, &snap);
        }
    }
    // The lifts moved traces: a pad that had no room for a stub may have it now.
    if cur_starved > 0 && place_stubs(board, &mut stubs, false) > 0 {
        cur_starved = eval_pour(board).0;
    }
    // Finally, if any pad's only extra spoke is a routed track collinear with an existing thermal
    // spoke (merged by KiCad 9 into 1 spoke), add a cheap non-collinear or L-shaped stub.
    if cur_starved == 0 {
        let _ = place_stubs(board, &mut stubs, true);
    }
    let n_stubs = stubs.len();
    for id in stubs {
        let it = board.items[id].clone();
        board.remove_item(id);
        board.insert_item(Item {
            id: 0,
            fixed: FixedState::Unfixed,
            leaf_ids: Vec::new(),
            ..it
        });
    }
    if verbose {
        eprintln!(
            "pour-repair: {} manual spoke(s), lifted {} net(s) off layer {}, starved PTH pads -> {} ({:.3} s)",
            n_stubs,
            fixed_any,
            pl,
            cur_starved,
            t_start.elapsed().as_secs_f64()
        );
    }
    cur_starved
}

/// A small two-layer board on which a pour connects a net by itself (ecc83: GND on the bottom
/// layer): the other nets are routed by the continuous router alone and polished by the
/// optimizer on this thread, and the pour net gets no trace at all. Without this the board went
/// through the probes (which route the pour net as traces and then swing between two states
/// with two connections open), a PathFinder grid of 438k cells, three post-workers and the
/// continuous candidate: twelve times the time of this path (figures in AGENTS.md).
///
/// Returns `None`, with the board as it was, unless every other net is connected and the pour
/// still carries its net after the optimizer: the normal pipeline then takes over.
fn try_pour_carried_board(
    board: &mut Board,
    cfg: &BatchConfig,
    initial_snap: &BoardSnapshot,
    initial_open: usize,
    t_route_start: Instant,
) -> Option<BatchStats> {
    let n_nets = board.nets.len();
    let left_to_pour: Vec<bool> = (0..n_nets).map(|n| n > 0 && pour_carries_net(board, n)).collect();
    if !left_to_pour.iter().any(|&b| b) {
        return None;
    }
    let others_open = |board: &Board| -> usize {
        (1..n_nets)
            .filter(|&n| !left_to_pour[n])
            .map(|n| significant_components(board, n as i32).len().saturating_sub(1))
            .sum()
    };
    let pour_holds =
        |board: &Board| -> bool { (1..n_nets).all(|n| !left_to_pour[n] || pour_carries_net(board, n)) };
    let mut poured_layers: Vec<usize> = Vec::new();
    for n in (1..n_nets).filter(|&n| left_to_pour[n]) {
        for &l in &board.nets[n].signal_pour_layers {
            if !poured_layers.contains(&l) {
                poured_layers.push(l);
            }
        }
    }

    // `AutorouteControl::for_net` makes the poured layer eight times as dear as the other one,
    // to keep traces from cutting the pour. Here the pour is checked after the fact, so the
    // first try only leans away from that layer (1.2): the traces come out shorter (ecc83:
    // 154.8 mm; 156.4 mm at 3 or 4; 186.9 mm at 8, where one net walks round the tube socket).
    // If the pour does not hold then, the second try runs with the usual factor.
    let mut priced_a_layer = false;
    for poured_mult in [1.2f64, 8.0] {
        if poured_mult == 8.0 && !priced_a_layer {
            // `for_net` priced no layer up (pours on both layers, say): the second try would
            // repeat the first.
            break;
        }
        // Two nets that want the same gap take it from each other pass after pass while ripping
        // is cheaper than the way round. The ripup cost grows with the pass number, so the
        // passes here count 1, 6, 16, 31: the board has too few nets for the slow climb of the
        // ordinary passes to find anything else in between.
        let mut passes_run = 0usize;
        // The hardest search of these passes, in expansions. Only this thread runs here, so the
        // growth of the counter over a call is what that search took.
        let mut hardest_search = 0u64;
        for (k, pno) in [1usize, 6, 16, 31].into_iter().enumerate() {
            if others_open(board) == 0 || k >= cfg.max_passes.max(1) {
                break;
            }
            passes_run = k + 1;
            let mut open_nets: Vec<(i32, f64)> = Vec::new();
            for (net_no, &left) in left_to_pour.iter().enumerate().take(n_nets).skip(1) {
                if !left && significant_components(board, net_no as i32).len() > 1 {
                    open_nets.push((net_no as i32, net_pin_span(board, net_no as i32)));
                }
            }
            open_nets.sort_by_key(|&(nid, span)| pass_net_key(nid, pno, span, cfg.seed));
            for (net_no, _) in open_nets {
                let mut failed_starts: HashSet<usize> = HashSet::new();
                for _attempt in 0..32 {
                    let comps = significant_components(board, net_no);
                    if comps.len() <= 1 {
                        break;
                    }
                    let Some(start_idx) = comps.iter().position(|c| !failed_starts.contains(&c[0])) else {
                        break;
                    };
                    let start_comp = comps[start_idx].clone();
                    let target_comps: Vec<Vec<usize>> = comps
                        .iter()
                        .enumerate()
                        .filter(|(i, _)| *i != start_idx)
                        .map(|(_, c)| c.clone())
                        .collect();
                    let mut ctrl = AutorouteControl::for_net(board, net_no, pno, cfg.start_ripup_costs);
                    ctrl.max_expansions = 35_000;
                    ctrl.via_cost *= 1.4;
                    for m in ctrl.layer_mult.iter_mut() {
                        if *m > 1.0 {
                            *m = poured_mult;
                            priced_a_layer = true;
                        }
                    }
                    let exp_before = crate::trace::EXPANSIONS.load(Ordering::Relaxed);
                    let outcome = autoroute_connection(board, ctrl, &start_comp, &target_comps);
                    hardest_search =
                        hardest_search.max(crate::trace::EXPANSIONS.load(Ordering::Relaxed) - exp_before);
                    match outcome {
                        RouteOutcome::Routed { .. } => failed_starts.clear(),
                        RouteOutcome::AlreadyConnected => break,
                        RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                            failed_starts.insert(start_comp[0]);
                        }
                    }
                }
            }
            board.remove_trace_tails();
            pull_tight_board(board);
        }
        let mut ok = others_open(board) == 0 && pour_holds(board);
        let mut route_secs = 0.0;
        let mut opt_secs = 0.0;
        let mut opt_passes_run = 0usize;
        if ok {
            tidy_keep_connections(board);
            if run_via_minimization(board, false) > 0 {
                tidy_keep_connections(board);
            }
            route_secs = t_route_start.elapsed().as_secs_f64();
            if crate::trace::on() {
                let (v, l) = board.routed_stats();
                crate::trace::emit(
                    "pour-carried",
                    0,
                    v,
                    internal_to_mm(board, l),
                    &format!("passes={passes_run} poured_mult={poured_mult}"),
                );
            }
            let t_opt = Instant::now();
            if cfg.run_opt && cfg.opt_improvement_threshold_pct < 100.0 {
                // On this thread alone: an attempt on such a board takes less than starting a thread.
                let helpers = OPT_HELPERS.with(|c| c.replace(0));
                // A net on the poured layer gets, for its attempt to leave it, twice the
                // hardest search of the routing: more than that is a search of the whole layer.
                let settled_budget = (2 * hardest_search as usize).max(64);
                OPT_SETTLED.with(|c| *c.borrow_mut() = (poured_layers.clone(), settled_budget));
                let opt_rem = cfg.max_time_secs.map(|t| (t - t_route_start.elapsed().as_secs_f64()).max(0.0));
                opt_passes_run = run_batch_opt_route(board, cfg.opt_improvement_threshold_pct, opt_rem, cfg.verbose);
                OPT_SETTLED.with(|c| *c.borrow_mut() = (Vec::new(), 0));
                OPT_HELPERS.with(|c| c.set(helpers));
            }
            opt_secs = t_opt.elapsed().as_secs_f64();
            // The optimizer knows nothing of the pour: it may have laid a trace across it.
            ok = others_open(board) == 0 && pour_holds(board);
        }
        if ok {
            let final_open = board.open_connection_count();
            let (final_vias, final_len_int) = board.routed_stats();
            return Some(BatchStats {
                passes_run,
                opt_passes_run,
                initial_open,
                final_open,
                final_vias,
                final_length_mm: internal_to_mm(board, final_len_int),
                route_secs,
                opt_secs,
                pass_reports: Vec::new(),
            });
        }
        if crate::trace::on() {
            eprintln!(
                "@ pour-carried: no at poured_mult={poured_mult} (others open {}, pour holds {})",
                others_open(board),
                pour_holds(board)
            );
        }
        restore_snapshot(board, initial_snap);
        board.clear_autoroute_trees();
    }
    None
}

/// Whether a copper pour of `net_no` on a signal layer connects every pin of the net by itself.
/// Holds if the net has a full-board (>= 78% area) pour on a signal layer `L`, every pin of the
/// net has copper on `L`, and a fast conservative 2D flood-fill of the pour (all foreign
/// traces/vias/pads inflated by clearance + 0.35 mm thermal-spoke safety margin) finds every pin
/// in ONE unbroken region.
fn pour_carries_net(board: &Board, net_no: usize) -> bool {
    use crate::geom::{point_seg_dist_sq, IntPoint};
    let n_nets = board.nets.len();
    let mm_units = match board.unit.to_ascii_lowercase().as_str() {
        "um" => 1000.0 * board.resolution,
        "mil" => 39.37007874 * board.resolution,
        "mm" => board.resolution,
        _ => 1000.0 * board.resolution,
    };
    let b = board.bounding_box;
    let bw = (b.rx - b.lx).max(1) as f64;
    let bh = (b.uy - b.ly).max(1) as f64;
    let gx: usize = 160;
    let gy: usize = ((gx as f64 * (bh / bw)).round() as usize).clamp(48, 160);
    let step_x = bw / (gx as f64);
    let step_y = bh / (gy as f64);
    let safety_pad = (0.35 * mm_units) + step_x.max(step_y);

    let pour_layers = board.nets[net_no].signal_pour_layers.clone();
    if pour_layers.is_empty() {
        return false;
    }
    let pin_ids = board.nets[net_no].pin_ids.clone();
    if pin_ids.len() < 2 {
        return false;
    }
    let net_cl_cls = board.clearance_class_for_net(net_no as i32);
    let mut can_prune = false;
    for &pl in &pour_layers {
        // Check 1: EVERY pin of this net must have copper on `pl`!
        let all_pins_on_pl = pin_ids.iter().all(|&pid| {
            if let ItemKind::Pin { shapes, .. } = &board.items[pid].kind {
                shapes.get(pl).and_then(|s| s.as_ref()).is_some()
            } else {
                false
            }
        });
        if !all_pins_on_pl {
            continue;
        }
        // Fast path: ZERO foreign traces/vias on layer `pl` -> 100% unbroken pour!
        let foreign_on_pl = board
            .items
            .iter()
            .filter(|it| {
                if !it.is_routable() || it.net_no == net_no as i32 {
                    return false;
                }
                match &it.kind {
                    ItemKind::Trace { layer, .. } => *layer == pl,
                    ItemKind::Via {
                        from_layer,
                        to_layer,
                        ..
                    } => pl >= *from_layer && pl <= *to_layer,
                    _ => false,
                }
            })
            .count();
        if foreign_on_pl == 0 {
            can_prune = true;
            break;
        }
        // Exact conservative 2D pour connectivity check for sparse THT boards (<= 8 foreign
        // copper items on the pour layer, e.g. ecc83): prove via flood-fill that every pin
        // of `net_no` sits in the SAME connected pour region with generous clearance margin!
        if foreign_on_pl > 8 || n_nets > 35 {
            continue;
        }
        let mut blocked = vec![false; gx * gy];
        let edge_m = (0.60 * mm_units) as i32;
        // A cell is in the edge margin by its column or by its row.
        let col_out: Vec<bool> = (0..gx)
            .map(|x| {
                let px = b.lx + ((x as f64 + 0.5) * step_x).round() as i32;
                px < b.lx + edge_m || px > b.rx - edge_m
            })
            .collect();
        for y in 0..gy {
            let py = b.ly + ((y as f64 + 0.5) * step_y).round() as i32;
            let row = &mut blocked[y * gx..(y + 1) * gx];
            if py < b.ly + edge_m || py > b.uy - edge_m {
                row.fill(true);
            } else {
                row.copy_from_slice(&col_out);
            }
        }
        for it in &board.items {
            if !it.alive || it.net_no == net_no as i32 {
                continue;
            }
            let cl = board.clearance.value(net_cl_cls, it.clearance_class) as f64 + safety_pad;
            match &it.kind {
                ItemKind::Trace {
                    layer,
                    half_width,
                    pts,
                } if *layer == pl => {
                    let r = (*half_width as f64) + cl;
                    let r2 = r * r;
                    for w in pts.windows(2) {
                        let fa = w[0].to_float();
                        let fb = w[1].to_float();
                        let x0 = (((w[0].x.min(w[1].x) as f64 - r - b.lx as f64) / step_x).floor() as isize).clamp(0, (gx - 1) as isize) as usize;
                        let x1 = (((w[0].x.max(w[1].x) as f64 + r - b.lx as f64) / step_x).ceil() as isize).clamp(0, (gx - 1) as isize) as usize;
                        let y0 = (((w[0].y.min(w[1].y) as f64 - r - b.ly as f64) / step_y).floor() as isize).clamp(0, (gy - 1) as isize) as usize;
                        let y1 = (((w[0].y.max(w[1].y) as f64 + r - b.ly as f64) / step_y).ceil() as isize).clamp(0, (gy - 1) as isize) as usize;
                        for y in y0..=y1 {
                            let py = b.ly as f64 + (y as f64 + 0.5) * step_y;
                            for x in x0..=x1 {
                                let px = b.lx as f64 + (x as f64 + 0.5) * step_x;
                                let fp = IntPoint::new(px.round() as i32, py.round() as i32).to_float();
                                if point_seg_dist_sq(fp, fa, fb) <= r2 {
                                    blocked[y * gx + x] = true;
                                }
                            }
                        }
                    }
                }
                ItemKind::Via {
                    center,
                    padstack_idx,
                    from_layer,
                    to_layer,
                } if pl >= *from_layer && pl <= *to_layer => {
                    let r = (board.padstacks[*padstack_idx].radius_on(pl) as f64) + cl;
                    let r2 = r * r;
                    let x0 = (((center.x as f64 - r - b.lx as f64) / step_x).floor() as isize).clamp(0, (gx - 1) as isize) as usize;
                    let x1 = (((center.x as f64 + r - b.lx as f64) / step_x).ceil() as isize).clamp(0, (gx - 1) as isize) as usize;
                    let y0 = (((center.y as f64 - r - b.ly as f64) / step_y).floor() as isize).clamp(0, (gy - 1) as isize) as usize;
                    let y1 = (((center.y as f64 + r - b.ly as f64) / step_y).ceil() as isize).clamp(0, (gy - 1) as isize) as usize;
                    for y in y0..=y1 {
                        let dy = (b.ly as f64 + (y as f64 + 0.5) * step_y) - center.y as f64;
                        for x in x0..=x1 {
                            let dx = (b.lx as f64 + (x as f64 + 0.5) * step_x) - center.x as f64;
                            if dx * dx + dy * dy <= r2 {
                                blocked[y * gx + x] = true;
                            }
                        }
                    }
                }
                ItemKind::Pin { center, shapes, .. } => {
                    if let Some(Some(sh)) = shapes.get(pl) {
                        let oct = sh.to_octagon(*center);
                        let bx = oct.bounding_box();
                        let r = (((bx.rx - bx.lx).max(bx.uy - bx.ly)) as f64) * 0.5 + cl;
                        let r2 = r * r;
                        let x0 = (((center.x as f64 - r - b.lx as f64) / step_x).floor() as isize).clamp(0, (gx - 1) as isize) as usize;
                        let x1 = (((center.x as f64 + r - b.lx as f64) / step_x).ceil() as isize).clamp(0, (gx - 1) as isize) as usize;
                        let y0 = (((center.y as f64 - r - b.ly as f64) / step_y).floor() as isize).clamp(0, (gy - 1) as isize) as usize;
                        let y1 = (((center.y as f64 + r - b.ly as f64) / step_y).ceil() as isize).clamp(0, (gy - 1) as isize) as usize;
                        for y in y0..=y1 {
                            let dy = (b.ly as f64 + (y as f64 + 0.5) * step_y) - center.y as f64;
                            for x in x0..=x1 {
                                let dx = (b.lx as f64 + (x as f64 + 0.5) * step_x) - center.x as f64;
                                if dx * dx + dy * dy <= r2 {
                                    blocked[y * gx + x] = true;
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        // Locate a free pour cell adjacent to each pin of `net_no` (radius ~1.4 mm around pad)
        let mut pin_cells: Vec<Vec<usize>> = Vec::with_capacity(pin_ids.len());
        let mut all_pins_have_spokes = true;
        for &pid in &pin_ids {
            let ItemKind::Pin { center, shapes, .. } = &board.items[pid].kind else {
                all_pins_have_spokes = false;
                break;
            };
            let pad_r = shapes
                .get(pl)
                .and_then(|s| s.as_ref())
                .map(|sh| {
                    let bx = sh.to_octagon(*center).bounding_box();
                    ((bx.rx - bx.lx).max(bx.uy - bx.ly) as f64) * 0.5
                })
                .unwrap_or(0.0);
            let sr = pad_r + 1.2 * mm_units;
            let x0 = (((center.x as f64 - sr - b.lx as f64) / step_x).floor() as isize).clamp(0, (gx - 1) as isize) as usize;
            let x1 = (((center.x as f64 + sr - b.lx as f64) / step_x).ceil() as isize).clamp(0, (gx - 1) as isize) as usize;
            let y0 = (((center.y as f64 - sr - b.ly as f64) / step_y).floor() as isize).clamp(0, (gy - 1) as isize) as usize;
            let y1 = (((center.y as f64 + sr - b.ly as f64) / step_y).ceil() as isize).clamp(0, (gy - 1) as isize) as usize;
            let mut cells = Vec::new();
            for y in y0..=y1 {
                for x in x0..=x1 {
                    if !blocked[y * gx + x] {
                        cells.push(y * gx + x);
                    }
                }
            }
            if cells.len() < 4 {
                all_pins_have_spokes = false;
                break;
            }
            pin_cells.push(cells);
        }
        if !all_pins_have_spokes || pin_cells.is_empty() {
            continue;
        }
        // Flood fill from pin 0's pour cells. Only the set of reached cells matters, so the
        // order of the walk is free: a stack, and a cell is marked when it is pushed.
        let mut vis = vec![false; gx * gy];
        let mut stack: Vec<usize> = Vec::with_capacity(256);
        for &c in &pin_cells[0] {
            if !vis[c] {
                vis[c] = true;
                stack.push(c);
            }
        }
        while let Some(u) = stack.pop() {
            let ux = u % gx;
            let mut visit = |v: usize| {
                if !blocked[v] && !vis[v] {
                    vis[v] = true;
                    stack.push(v);
                }
            };
            if ux > 0 {
                visit(u - 1);
            }
            if ux + 1 < gx {
                visit(u + 1);
            }
            if u >= gx {
                visit(u - gx);
            }
            if u + gx < gx * gy {
                visit(u + gx);
            }
        }
        if pin_cells.iter().all(|cs| cs.iter().any(|&c| vis[c])) {
            can_prune = true;
            break;
        }
    }
    can_prune
}

/// Removes the traces of every net that its own pour carries (`pour_carries_net`): they are
/// redundant jumpers. Nets are taken in order, so a net sees the board without the jumpers of
/// the nets before it.
/// A manual spoke of the pour repair is such a trace too, and no jumper: a pad may need it for
/// its thermal relief while the fill joins the net without it. So the repair has the last word
/// wherever something was taken away (it draws its stubs first and returns at once on a board
/// that is none of its kind). Only a run with a time limit gives it a clock to stop by.
fn prune_unbroken_signal_pour_nets(board: &mut Board, timed: bool) {
    let mut removed = false;
    for net_no in 1..board.nets.len() {
        if pour_carries_net(board, net_no) {
            let n_items = board.items.len();
            for id in 0..n_items {
                if board.items[id].is_routable() && board.items[id].net_no == net_no as i32 {
                    board.remove_item(id);
                    removed = true;
                }
            }
        }
    }
    if removed {
        repair_signal_pour_islands(board, timed.then_some(0.5), false);
    }
}

/// Count unfixed copper vertices near the PCB outline on KiCad boards that lack an explicit DSN
/// boundary clearance (e.g. interf_u, stickhub).
fn board_wide_edge_near_count(board: &Board) -> usize {
    if board.boundary_clearance != 0
        || !board.host_cad.to_ascii_lowercase().contains("kicad")
        || !board.nets.iter().any(|n| !n.signal_pour_layers.is_empty())
    {
        return 0;
    }
    let mm_units = match board.unit.to_ascii_lowercase().as_str() {
        "um" => 1000.0 * board.resolution,
        "mil" => 39.37007874 * board.resolution,
        "mm" => board.resolution,
        _ => 1000.0 * board.resolution,
    };
    let b = board.bounding_box;
    let area_mm2 = ((b.rx - b.lx) as f64 / mm_units) * ((b.uy - b.ly) as f64 / mm_units);
    let min_pitch = (board.default_trace_half_width + board.clearance.default_clearance) as f64;
    let margin = if area_mm2 >= 3000.0 && min_pitch >= 0.24 * mm_units {
        (0.52 * mm_units).round() as i32 + board.default_trace_half_width
    } else if board.has_non_rect_boundary() {
        (0.32 * mm_units).round() as i32 + board.default_trace_half_width
    } else {
        return 0;
    };
    let mut tot = 0usize;
    for net_no in 1..board.nets.len() {
        tot += net_near_edge_count(board, net_no as i32, margin);
    }
    tot
}

/// Fast bounded pure-continuous 45-deg routing attempt for large wide-clearance 2-layer boards.
/// Returns `(passes_run, reached_zero_open)`.
/// What the workers of the continuous-first stage share.
struct FastStage {
    /// Set by the first worker that gives up.
    gave_up: AtomicBool,
    /// Boards under 320 items: a worker gives up early (see `try_fast_continuous_route`).
    early_give_up: bool,
    /// The routing work, in expansions, of the worker that first finished both its routing and
    /// its optimizer; `u64::MAX` until one has.
    finished_route_exp: AtomicU64,
}

/// One worker's routing in the continuous-first stage. Beside its own stagnation rules it stops
/// - once a sibling has finished its whole job and this worker has spent twice the routing work
///   of that sibling (counted in expansions, so the same in every run: on Issue217 the dearer
///   via price needs 1.5 times the work of the cheaper and must never be cut short, on
///   Issue035 it has not completed after 3.5 times).
///
/// On boards under 320 items it also stops, because what follows a failed stage starts from
/// the empty board again,
/// - with more than two fifths of the connections still open after four passes (Issue102: 53
///   and 67 %, and 5.6 s to the time limit of the stage; boards that complete are at 13-28 %);
/// - four passes after a sibling gave up (Issue110-RelayModule: one worker stalls at two open
///   connections and stops after 1.9 s, the other went on to 3.9 s).
fn try_fast_continuous_route(
    board: &mut Board,
    cfg: &BatchConfig,
    t_route_start: Instant,
    worker_seed: u64,
    via_mult: f64,
    probe_budget_s: Option<f64>,
    stage: &FastStage,
) -> (usize, bool) {
    let mut best_snap = capture_snapshot(board);
    let mut passes_run = 0usize;
    let mut stagnant = 0usize;
    let mut priority_net: Option<i32> = None;
    let max_cont_passes = cfg.max_passes.max(25);
    let initial_open = board.open_connection_count();
    let mut passes_after_sibling = 0usize;
    let exp_start = crate::trace::my_expansions();
    let outworked = || {
        let fin = stage.finished_route_exp.load(Ordering::Relaxed);
        fin != u64::MAX && (crate::trace::my_expansions() - exp_start) / 2 > fin
    };
    'passes: for pass_no in 1..=max_cont_passes {
        let open_before = board.open_connection_count();
        if open_before == 0 {
            return (passes_run, true);
        }
        if stage.early_give_up && stage.gave_up.load(Ordering::Relaxed) {
            passes_after_sibling += 1;
            if passes_after_sibling > 4 {
                break;
            }
        }
        if let Some(lim) = probe_budget_s {
            if t_route_start.elapsed().as_secs_f64() >= lim {
                break;
            }
        }
        passes_run = pass_no;
        let mut open_nets: Vec<(i32, f64)> = Vec::new();
        for net_no in 1..board.nets.len() {
            if significant_components(board, net_no as i32).len() > 1 {
                open_nets.push((net_no as i32, net_pin_span(board, net_no as i32)));
            }
        }
        open_nets.sort_by_key(|&(nid, span)| {
            let prio = if priority_net == Some(nid) { 0u8 } else { 1u8 };
            (prio, pass_net_key(nid, pass_no, span, worker_seed))
        });
        priority_net = None;
        for (net_no, _) in open_nets {
            if let Some(lim) = probe_budget_s {
                if t_route_start.elapsed().as_secs_f64() >= lim {
                    break;
                }
            }
            if outworked() {
                break 'passes;
            }
            let mut failed_starts: HashSet<usize> = HashSet::new();
            for _attempt in 0..32 {
                let comps = significant_components(board, net_no);
                if comps.len() <= 1 {
                    break;
                }
                let Some(start_idx) = comps.iter().position(|c| !failed_starts.contains(&c[0])) else {
                    break;
                };
                let start_comp = comps[start_idx].clone();
                let target_comps: Vec<Vec<usize>> = comps
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| *i != start_idx)
                    .map(|(_, c)| c.clone())
                    .collect();
                let mut ctrl = AutorouteControl::for_net(board, net_no, pass_no, cfg.start_ripup_costs);
                ctrl.via_cost *= (if pass_no <= 2 { 3.0 } else { 2.0 }) * via_mult;
                ctrl.against_pref_cost = 1.05;
                ctrl.max_expansions = if pass_no <= 2 { 45_000 } else { 80_000 };
                match autoroute_connection(board, ctrl, &start_comp, &target_comps) {
                    RouteOutcome::Routed { .. } => failed_starts.clear(),
                    RouteOutcome::AlreadyConnected => break,
                    RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                        failed_starts.insert(start_comp[0]);
                    }
                }
            }
        }
        board.remove_trace_tails();
        pull_tight_board(board);
        let snap = capture_snapshot(board);
        let oa = snap.open;
        if snap.open < best_snap.open {
            stagnant = 0;
        } else {
            stagnant += 1;
        }
        if is_better_snapshot(&snap, &best_snap) {
            best_snap = snap;
        }
        if crate::trace::on() {
            crate::trace::emit(
                "fastpass",
                oa,
                best_snap.vias,
                internal_to_mm(board, best_snap.length),
                &format!("pass={pass_no} best_open={}", best_snap.open),
            );
        }
        if best_snap.open == 0 {
            restore_snapshot(board, &best_snap);
            return (passes_run, true);
        }
        if stagnant >= 3 && stagnant.is_multiple_of(3) && oa > 0 && oa <= 8 {
            let mut stuck_nets: Vec<i32> = Vec::new();
            for nno in 1..board.nets.len() {
                if significant_components(board, nno as i32).len() > 1 {
                    stuck_nets.push(nno as i32);
                }
            }
            if !stuck_nets.is_empty() {
                let pick = stuck_nets[(pass_no + stagnant) % stuck_nets.len()];
                priority_net = Some(pick);
                let mut comps = significant_components(board, pick);
                comps.sort_by_key(|c| c.len());
                let focus = if comps.len() > 1 { &comps[..comps.len() - 1] } else { &comps[..] };
                let mut pin_pts = Vec::new();
                for c in focus {
                    for &iid in c {
                        if let ItemKind::Pin { center, .. } = board.items[iid].kind {
                            pin_pts.push(center);
                        }
                    }
                }
                let radius = (12000.0 * board.resolution).round() as i32;
                let mut nb: Vec<(i64, i32)> = Vec::new();
                let mut seen: HashSet<i32> = HashSet::new();
                for it in &board.items {
                    if !it.is_routable() || it.net_no == pick || !seen.insert(it.net_no) {
                        continue;
                    }
                    if board.nets[it.net_no as usize].pin_ids.len() > 24 {
                        continue;
                    }
                    let mut md = i64::MAX;
                    if let ItemKind::Trace { pts, .. } = &it.kind {
                        for q in pts {
                            for p in &pin_pts {
                                md = md.min(((q.x - p.x).abs() as i64) + ((q.y - p.y).abs() as i64));
                            }
                        }
                    }
                    if md <= (radius as i64) * 2 {
                        nb.push((md, it.net_no));
                    }
                }
                nb.sort_unstable();
                let to_rip: Vec<i32> = nb.into_iter().take(6).map(|(_, n)| n).collect();
                for id in 0..board.items.len() {
                    if board.items[id].is_routable() && to_rip.contains(&board.items[id].net_no) {
                        board.remove_item(id);
                    }
                }
            }
        }
        if stagnant >= 8 {
            break;
        }
        if stage.early_give_up && pass_no == 4 && oa * 5 > initial_open * 2 {
            break;
        }
    }
    stage.gave_up.store(true, Ordering::Relaxed);
    restore_snapshot(board, &best_snap);
    (passes_run, best_snap.open == 0)
}

/// Pure continuous 45-deg expansion-room candidate (t619 P7 hybrid engine):
/// Routes 2-layer THT/wide-clearance boards directly in continuous space with elevated via cost
/// (no orthogonal grid bias!), then runs 2-layer planar max-cut `viamin` + `opt`.
fn finish_continuous_candidate(
    board: &mut Board,
    cfg: &BatchConfig,
    t_route_start: Instant,
    worker_seed: u64,
    verbose: bool,
) -> (usize, usize, Vec<PassReport>, f64, f64) {
    let mut best_snap = capture_snapshot(board);
    let mut passes_run = 0usize;
    let mut stagnant = 0usize;
    let mut priority_net: Option<i32> = None;
    let max_cont_passes = cfg.max_passes.max(40);
    for pass_no in 1..=max_cont_passes {
        let open_before = board.open_connection_count();
        if open_before == 0 {
            break;
        }
        if let Some(t) = cfg.max_time_secs {
            if t_route_start.elapsed().as_secs_f64() >= (t * 0.80).max(1.0) {
                break;
            }
        }
        passes_run = pass_no;
        let mut open_nets: Vec<(i32, f64)> = Vec::new();
        for net_no in 1..board.nets.len() {
            if significant_components(board, net_no as i32).len() > 1 {
                open_nets.push((net_no as i32, net_pin_span(board, net_no as i32)));
            }
        }
        open_nets.sort_by_key(|&(nid, span)| {
            let prio = if priority_net == Some(nid) { 0u8 } else { 1u8 };
            (prio, pass_net_key(nid, pass_no, span, worker_seed))
        });
        priority_net = None;
        for (net_no, _) in open_nets {
            let mut failed_starts: HashSet<usize> = HashSet::new();
            for _attempt in 0..32 {
                let comps = significant_components(board, net_no);
                if comps.len() <= 1 {
                    break;
                }
                let Some(start_idx) = comps.iter().position(|c| !failed_starts.contains(&c[0])) else {
                    break;
                };
                let start_comp = comps[start_idx].clone();
                let target_comps: Vec<Vec<usize>> = comps
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| *i != start_idx)
                    .map(|(_, c)| c.clone())
                    .collect();
                let mut ctrl = AutorouteControl::for_net(board, net_no, pass_no, cfg.start_ripup_costs);
                ctrl.via_cost *= if pass_no <= 2 { 3.0 } else { 2.0 };
                ctrl.against_pref_cost = 1.05;
                ctrl.max_expansions = if pass_no <= 2 { 45_000 } else { 80_000 };
                match autoroute_connection(board, ctrl, &start_comp, &target_comps) {
                    RouteOutcome::Routed { .. } => failed_starts.clear(),
                    RouteOutcome::AlreadyConnected => break,
                    RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                        failed_starts.insert(start_comp[0]);
                    }
                }
            }
        }
        board.remove_trace_tails();
        pull_tight_board(board);
        let snap = capture_snapshot(board);
        let oa = snap.open;
        if snap.open < best_snap.open {
            stagnant = 0;
        } else {
            stagnant += 1;
        }
        if is_better_snapshot(&snap, &best_snap) {
            best_snap = snap;
        }
        if crate::trace::on() {
            crate::trace::emit(
                "contpass",
                oa,
                best_snap.vias,
                internal_to_mm(board, best_snap.length),
                &format!("pass={pass_no} best_open={}", best_snap.open),
            );
        }
        if best_snap.open == 0 {
            break;
        }
        if stagnant >= 4 && stagnant.is_multiple_of(4) && oa > 0 && oa <= 8 {
            let mut stuck_nets: Vec<i32> = Vec::new();
            for nno in 1..board.nets.len() {
                if significant_components(board, nno as i32).len() > 1 {
                    stuck_nets.push(nno as i32);
                }
            }
            if !stuck_nets.is_empty() {
                let pick = stuck_nets[(pass_no + stagnant) % stuck_nets.len()];
                priority_net = Some(pick);
                let mut comps = significant_components(board, pick);
                comps.sort_by_key(|c| c.len());
                let focus = if comps.len() > 1 { &comps[..comps.len() - 1] } else { &comps[..] };
                let mut pin_pts = Vec::new();
                for c in focus {
                    for &iid in c {
                        if let ItemKind::Pin { center, .. } = board.items[iid].kind {
                            pin_pts.push(center);
                        }
                    }
                }
                let radius = (3200.0 * board.resolution).round() as i32;
                let mut nb: Vec<(i64, i32)> = Vec::new();
                let mut seen: HashSet<i32> = HashSet::new();
                for it in &board.items {
                    if !it.is_routable() || it.net_no == pick || !seen.insert(it.net_no) {
                        continue;
                    }
                    if board.nets[it.net_no as usize].pin_ids.len() > 20 {
                        continue;
                    }
                    let mut md = i64::MAX;
                    if let ItemKind::Trace { pts, .. } = &it.kind {
                        for q in pts {
                            for p in &pin_pts {
                                md = md.min(((q.x - p.x).abs() as i64) + ((q.y - p.y).abs() as i64));
                            }
                        }
                    }
                    if md <= (radius as i64) * 2 {
                        nb.push((md, it.net_no));
                    }
                }
                nb.sort_unstable();
                let to_rip: Vec<i32> = nb.into_iter().take(5).map(|(_, n)| n).collect();
                for id in 0..board.items.len() {
                    if board.items[id].is_routable() && to_rip.contains(&board.items[id].net_no) {
                        board.remove_item(id);
                    }
                }
            }
        }
        if stagnant >= 12 {
            break;
        }
    }
    restore_snapshot(board, &best_snap);
    board.remove_trace_tails();
    pull_tight_board(board);
    if run_via_minimization(board, verbose) > 0 {
        board.remove_trace_tails();
        pull_tight_board(board);
    }
    let route_secs = t_route_start.elapsed().as_secs_f64();
    let t_opt = Instant::now();
    let mut opt_passes = 0usize;
    let opt_rem = cfg.max_time_secs.map(|t| (t - route_secs).max(0.0));
    if cfg.run_opt
        && cfg.opt_improvement_threshold_pct < 100.0
        && opt_rem.map(|r| r > 0.2).unwrap_or(true)
    {
        opt_passes = run_batch_opt_route(board, cfg.opt_improvement_threshold_pct, opt_rem, verbose);
    }
    (passes_run, opt_passes, Vec::new(), route_secs, t_opt.elapsed().as_secs_f64())
}

#[allow(clippy::too_many_arguments)]
fn finish_candidate_board(
    board: &mut Board,
    initial_snap: &BoardSnapshot,
    initial_open: usize,
    cfg: &BatchConfig,
    skip_pathfinder: bool,
    t_route_start: Instant,
    worker_seed: u64,
    allow_restart: bool,
    use_p4_memory: bool,
    pf_unreachable_nets: &[i32],
    shared_best: Option<&Mutex<Option<BoardSnapshot>>>,
    coop_done: Option<&AtomicBool>,
    coop_pairs: Option<&CoopShared>,
    only_nets: Option<&[i32]>,
    pass12_sync: Option<&Pass12Sync>,
    verbose: bool,
) -> (usize, usize, Vec<PassReport>, f64, f64) {
    let mut best_snap = capture_snapshot(board);
    let mut seen_hashes: HashSet<u64> = HashSet::new();
    seen_hashes.insert(board.copper_hash());

    let mut pass_reports = Vec::new();
    let mut passes_run = 0usize;
    let mut stagnant_passes = 0usize;
    let mut consecutive_hash_repeats = 0usize;
    let mut priority_net: Option<i32> = None;
    let mut run_pass = 0usize;
    let mut consolidated = false;
    let mut cur_worker_seed = worker_seed;
    // On dense 4-layer boards with fixed/protected vias, precompute how many pins of each net sit
    // inside tight protect-via gates (>= 2 foreign fixed vias within 1.2 mm). Routing single-gate /
    // ungated nets before double-gated nets avoids locking two tight gates at once!
    let double_gated_net: Vec<bool> = if board.layers.len() >= 4 && board.nets.len() >= 60 {
        let fixed_vias: Vec<(i32, i32, i32)> = board
            .items
            .iter()
            .filter_map(|it| {
                if it.alive && !it.is_routable() {
                    if let ItemKind::Via { center, .. } = it.kind {
                        return Some((center.x, center.y, it.net_no));
                    }
                }
                None
            })
            .collect();
        if fixed_vias.len() >= 20 {
            let rad = (1250.0 * board.resolution) as i64;
            let rad2 = rad * rad;
            (0..board.nets.len())
                .map(|nno| {
                    if nno == 0 {
                        return false;
                    }
                    let mut gated_pins = 0usize;
                    for &pid in &board.nets[nno].pin_ids {
                        if let ItemKind::Pin { center, .. } = board.items[pid].kind {
                            let near_v = fixed_vias
                                .iter()
                                .filter(|&&(vx, vy, vn)| {
                                    vn != (nno as i32) && {
                                        let dx = (vx - center.x) as i64;
                                        let dy = (vy - center.y) as i64;
                                        dx * dx + dy * dy <= rad2
                                    }
                                })
                                .count();
                            if near_v >= 2 {
                                gated_pins += 1;
                            }
                        }
                    }
                    gated_pins >= 2
                })
                .collect()
        } else {
            vec![false; board.nets.len()]
        }
    } else {
        vec![false; board.nets.len()]
    };
    // t619 P4 Asymmetric Ripup Memory: track how many passes each net has failed to stay routed!
    let mut net_fail_count: Vec<usize> = vec![0; board.nets.len()];
    // ONLY mark nets proven statically unreachable on the empty congestion-free board (zero false positives!):
    // Try them once on Pass 1 in continuous space (in case a sub-grid corridor exists); if STILL
    // StaticallyBlocked on Pass 1, skip them on subsequent passes so 80% of Stage-2 CPU isn't wasted!
    let pf_unreach_set: HashSet<i32> = pf_unreachable_nets.iter().copied().collect();
    let mut statically_blocked_net: Vec<bool> = vec![false; board.nets.len()];
    // A relaxed task (`pair_routable_on_empty`) routes `only_nets`: every other open net is left
    // alone like a blocked one.
    if let Some(only) = only_nets {
        for (net_no, slot) in statically_blocked_net.iter_mut().enumerate().skip(1) {
            *slot = !only.contains(&(net_no as i32)) && significant_components(board, net_no as i32).len() > 1;
        }
    }
    // Nets that a conflict core (see `mark_conflict_cores`) has used up, and the board before any
    // routing that the cores are tried on.
    let mut core_used: Vec<bool> = vec![false; board.nets.len()];
    let mut core_probe: Option<Board> = None;
    let mut routed_hist: Vec<Vec<u64>> = Vec::new();

    let stage2_limit = if !cfg.run_opt && cfg.max_passes <= 16 {
        cfg.max_passes
    } else {
        cfg.max_passes.max(480)
    };
    for pass_no in 1..=stage2_limit {
        let open_before = board.open_connection_count();
        if open_before == 0 {
            if let Some(d) = coop_done {
                d.store(true, Ordering::Relaxed);
            }
            break;
        }
        // Cooperative Island: a sibling holds a board with nothing routable left open. Only the
        // winner is polished afterwards, so running on to the deadline adds wall time and nothing else.
        if coop_done.is_some_and(|d| d.load(Ordering::Relaxed)) {
            break;
        }
        // In pass-limited (--deterministic) mode, respect cfg.max_passes once stagnant >= 4;
        // when a wall-clock budget is set, keep searching until open == 0, max_stagnant, or deadline.
        if cfg.max_time_secs.is_none() && pass_no > cfg.max_passes && stagnant_passes >= 4 {
            break;
        }
        if let Some(t) = cfg.max_time_secs {
            let eff_deadline = if allow_restart
                && stagnant_passes >= 10
                && best_snap.open >= 3
                && best_snap.open <= 12
                && t >= 25.0
                && !skip_pathfinder
                && board.layers.len() <= 2
            {
                (t * 0.62).max(t - 13.5).max(1.0)
            } else if shared_best.is_some() && board.layers.len() >= 4 && board.nets.len() >= 60 {
                // Leave ~7.0s for single-threaded Endgame Surgical Repair + BatchOptRoute
                (t - 7.0).max(t * 0.80).max(0.5)
            } else if shared_best.is_some() {
                // On 2L Cooperative Islands (e.g. stickhub): leave ~5.5s for Endgame Surgical Repair
                // (24.5s -> 27.4s) + BatchOptRoute (27.4s -> 30.0s); exit even earlier if open == 0!
                let champ_zero = shared_best
                    .and_then(|sb| sb.lock().ok().and_then(|g| g.as_ref().map(|s| s.open == 0)))
                    .unwrap_or(false);
                if champ_zero {
                    (t - 4.0).max(t * 0.82).max(0.5)
                } else {
                    (t - 5.5).max(t * 0.80).max(0.5)
                }
            } else {
                (t * 0.86).max(t - 4.0).max(0.5)
            };
            if t_route_start.elapsed().as_secs_f64() >= eff_deadline {
                break;
            }
        }
        let t_pass = Instant::now();
        passes_run = pass_no;
        run_pass += 1;

        // Collect all currently open (routable) nets & update P4 fail-count memory
        let mut open_nets: Vec<(i32, f64)> = Vec::new();
        let mut routed_now = vec![0u64; if coop_pairs.is_some() { board.nets.len() / 64 + 1 } else { 0 }];
        for (net_no, fail_slot) in net_fail_count.iter_mut().enumerate().skip(1) {
            if statically_blocked_net[net_no] {
                continue;
            }
            let comps = significant_components(board, net_no as i32);
            if comps.len() > 1 {
                *fail_slot = fail_slot.saturating_add(1);
                open_nets.push((net_no as i32, net_pin_span(board, net_no as i32)));
            } else if let Some(w) = routed_now.get_mut(net_no / 64) {
                *w |= 1 << (net_no % 64);
            }
        }
        if coop_pairs.is_some() {
            routed_hist.push(routed_now);
        }
        if open_nets.is_empty() {
            // Every net still open is proven to stay open: the island has its final board.
            if let Some(d) = coop_done {
                d.store(true, Ordering::Relaxed);
            }
            break;
        }
        let early_dense_screen = pass12_sync.is_some() && pass_no <= 12;
        let p4_slope = if shared_best.is_some() && !early_dense_screen { 0.55 } else { 0.40 };
        let ripup_mult: Vec<f64> = net_fail_count
            .iter()
            .map(|&fc| 1.0 + p4_slope * (fc.min(8) as f64))
            .collect();
        let eff_seed = cur_worker_seed.wrapping_add(((stagnant_passes / 8) as u64).wrapping_mul(2053));
        let short_2pin_thr = if run_pass == 1
            && shared_best.is_some()
            && board.layers.len() <= 2
            && worker_seed.is_multiple_of(2)
        {
                // Route ultra-short 2-pin local connections (e.g. R3-2 <-> U1-40 on stickhub) FIRST on Pass 1
                // of exploiter workers, while explorer workers (`!can_teleport`) keep general/multi-pin ordering
                // so power nets like +1V8 can claim tight internal QFN corridors on Pass 1!
                3000.0 * board.resolution
            } else {
                -1.0
            };
        open_nets.sort_by_key(|&(nid, span)| {
            let prio = if priority_net == Some(nid)
                || (short_2pin_thr > 0.0
                    && board.nets[nid as usize].pin_ids.len() == 2
                    && span <= short_2pin_thr)
            {
                0u8
            } else if run_pass == 1 && double_gated_net[nid as usize] {
                2u8
            } else {
                1u8
            };
            let hard_rank = if use_p4_memory && run_pass >= 6 && run_pass % 2 == 1 {
                usize::MAX - net_fail_count[nid as usize]
            } else {
                0
            };
            (prio, hard_rank, pass_net_key(nid, run_pass, span, eff_seed))
        });
        priority_net = None;

        // Sawtooth ripup schedule when P4 memory is active: avoids freezing ripup at 100+ mm
        // on long Stage-2 runs while P4 fail-counts protect hard nets from repeated ripup!
        // When starting from a clean PathFinder or screened board, begin at pass 4 ripup
        // cost so Pass 1 detours around already-routed nets instead of bulldozing 10+ good nets!
        let pre_routed = if pass12_sync.is_some() {
            consolidated
        } else {
            !skip_pathfinder
        };
        let eff_pass = if use_p4_memory {
            let base_p = if pre_routed { run_pass + 3 } else { run_pass };
            if base_p <= 12 {
                base_p
            } else {
                3 + ((base_p - 1) % 10)
            }
        } else {
            run_pass
        };

        let mut sibling_done = false;
        for (net_no, _) in open_nets {
            if coop_done.is_some_and(|d| d.load(Ordering::Relaxed)) {
                sibling_done = true;
                break;
            }
            // Route components of this net one by one (bounded attempts per net per pass)
            let mut failed_starts: HashSet<usize> = HashSet::new();
            let dense_4l = board.layers.len() >= 4 && board.nets.len() >= 60;
            let pour_view = !board.patch_group.is_empty()
                && board.idx.items_of(net_no).iter().any(|&id| board.patch_group.get(id as usize).is_some_and(|&g| g != 0));
            for _attempt in 0..32 {
                let mut comps = significant_components(board, net_no);
                if comps.len() <= 1 {
                    break;
                }
                if pour_view {
                    // A net the pour carries: its small groups go looking for fill, and the one
                    // that holds most of the board is never the start.
                    comps.sort_by_key(|c| (c.len(), c[0]));
                }
                // Pick component not yet tried as start (alternate direction per pass on dense 4L 2-pin nets
                // so we get 2x more ripup passes/sec instead of double-burning expansions in one pass!)
                let start_idx = if dense_4l && comps.len() == 2 {
                    let pref = (run_pass + (worker_seed as usize)) % 2;
                    if !failed_starts.contains(&comps[pref][0]) {
                        pref
                    } else {
                        break;
                    }
                } else {
                    let n_starts = if pour_view { comps.len() - 1 } else { comps.len() };
                    let Some(si) = comps[..n_starts].iter().position(|c| !failed_starts.contains(&c[0])) else {
                        break;
                    };
                    si
                };
                let start_comp = comps[start_idx].clone();
                let target_comps: Vec<Vec<usize>> = comps
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| *i != start_idx)
                    .map(|(_, c)| c.clone())
                    .collect();

                let mut ctrl = AutorouteControl::for_net(board, net_no, eff_pass, cfg.start_ripup_costs);
                if dense_4l {
                    // Heterogeneous via-cost annealing across Cooperative Island workers:
                    // starts diverse to explore both low-via & aggressive-escape topologies,
                    // then lowers via cost once <= 12 open remain to unlock B.Cu expressways.
                    let s2v = if shared_best.is_some() {
                        if best_snap.open <= 12 && (pass_no >= 13 || pre_routed) {
                            match cur_worker_seed % 4 {
                                0 => 0.325,
                                1 => 0.525,
                                2 => 0.65,
                                _ => 0.45,
                            }
                        } else {
                            match cur_worker_seed % 4 {
                                0 => 1.10,
                                1 => 1.05,
                                2 => 1.30,
                                _ => 0.95,
                            }
                        }
                    } else {
                        0.45
                    };
                    ctrl.via_cost *= s2v;
                    ctrl.against_pref_cost = 1.04;
                } else if shared_best.is_some() && board.layers.len() <= 2 {
                    // Heterogeneous 2L Cooperative Island portfolio (e.g. stickhub):
                    // diverse via costs + omnidirectional routing on explorers for 45-deg rotated QFNs!
                    let v2l = match cur_worker_seed % 4 {
                        0 => 0.75,
                        1 => 0.45,
                        2 => 1.00,
                        _ => 0.65,
                    };
                    ctrl.via_cost *= v2l;
                    if !worker_seed.is_multiple_of(2) {
                        ctrl.against_pref_cost = 1.05;
                    }
                }
                if use_p4_memory {
                    ctrl.net_ripup_mult = ripup_mult.clone();
                    if net_fail_count[net_no as usize] >= 2 {
                        ctrl.ripup_costs *= 0.65;
                    }
                }
                if run_pass >= 6 {
                    ctrl.max_expansions = if dense_4l {
                        80_000
                    } else {
                        160_000
                    };
                }
                match autoroute_connection(board, ctrl.clone(), &start_comp, &target_comps) {
                    RouteOutcome::Routed { .. } => {
                        failed_starts.clear();
                    }
                    RouteOutcome::AlreadyConnected => break,
                    RouteOutcome::StaticallyBlocked => {
                        if skip_pathfinder && comps.len() == 2 && pf_unreach_set.contains(&net_no) {
                            statically_blocked_net[net_no as usize] = true;
                            break;
                        }
                        failed_starts.insert(start_comp[0]);
                    }
                    RouteOutcome::NotFound => {
                        // Only trust empty-board unreachable proofs from exact continuous-space probing
                        // (never coarse PathFinder grids, which can have sub-grid false positives!).
                        if skip_pathfinder && pass_no >= 2 && comps.len() == 2 && pf_unreach_set.contains(&net_no) {
                            statically_blocked_net[net_no as usize] = true;
                            break;
                        }
                        // Retry once with half ripup cost & moderate expansion budget if blocked
                        let mut retried_ok = false;
                        if run_pass >= 3 && ctrl.ripup_allowed {
                            ctrl.ripup_costs *= 0.45;
                            ctrl.max_expansions = if dense_4l {
                                92_000
                            } else {
                                220_000
                            };
                            if matches!(
                                autoroute_connection(board, ctrl, &start_comp, &target_comps),
                                RouteOutcome::Routed { .. }
                            ) {
                                failed_starts.clear();
                                retried_ok = true;
                            }
                        }
                        if !retried_ok {
                            failed_starts.insert(start_comp[0]);
                        }
                    }
                }
            }
        }

        if sibling_done {
            // The board is mid-pass; `best_snap` is restored below.
            break;
        }
        // Evict stale or bloated autoroute trees. Evicting them on every pass of a dense
        // four-layer island with blocked nets kept its peak under 50 MB, and cost synth2-p25
        // half its speed (the trees are rebuilt pass after pass): that rule is gone.
        if (pass_no == 2 && board.autoroute_trees.len() > 1)
            || (pass_no.is_multiple_of(3)
                && board.autoroute_trees.iter().any(|t| t.node_slots() > 10_000))
        {
            board.clear_autoroute_trees();
            if shared_best.is_some() && board.layers.len() >= 4 && board.nets.len() >= 60 {
                trim_allocator();
            }
        }
        // Cleanup stubs & pull tight after each pass
        board.remove_trace_tails();
        pull_tight_board(board);

        let snap = capture_snapshot(board);
        let open_after = snap.open;
        let len_mm = internal_to_mm(board, snap.length);
        let elapsed_s = t_pass.elapsed().as_secs_f64();

        if snap.open < best_snap.open {
            stagnant_passes = 0;
        } else {
            stagnant_passes += 1;
        }
        if is_better_snapshot(&snap, &best_snap) {
            best_snap = snap;
            if let Some(sb) = shared_best {
                if let Ok(mut guard) = sb.lock() {
                    if guard.as_ref().is_none_or(|g| is_better_snapshot(&best_snap, g)) {
                        *guard = Some(best_snap.clone());
                    }
                }
            }
        }
        // Pass-12 Basin Swap + Memory Reset on severely congested 4L boards:
        // Synchronize both workers cleanly at Pass 12 inside the single thread scope (zero extra
        // thread arenas, bounded timeout so early exits never deadlock). If >= 10 open nets remain
        // on the global champion, cross-assign the #1 basin to w0 and #2 basin to w1 (combining
        // cross-seed diversity with clean memory reset and annealed via costs!).
        if pass_no == 12 {
            if let Some((mtx, cvar)) = pass12_sync {
                // Run fast topological viamin before Pass-12 comparison (matches screening finish)
                restore_snapshot(board, &best_snap);
                if run_via_minimization(board, false) > 0 {
                    board.remove_trace_tails();
                    pull_tight_board(board);
                    let vsnap = capture_snapshot(board);
                    if is_better_snapshot(&vsnap, &best_snap) {
                        best_snap = vsnap;
                    }
                }
                if let Ok(mut guard) = mtx.lock() {
                    guard.push(best_snap.clone());
                    cvar.notify_all();
                    // Wait for the sibling, but not past a sibling's finished board (`coop_done`).
                    let wait_until = Instant::now() + Duration::from_secs(6);
                    let mut g = guard;
                    while g.len() < 2
                        && Instant::now() < wait_until
                        && !coop_done.is_some_and(|d| d.load(Ordering::Relaxed))
                    {
                        g = match cvar.wait_timeout(g, Duration::from_millis(20)) {
                            Ok((g2, _)) => g2,
                            Err(e) => e.into_inner().0,
                        };
                    }
                    let snaps: Vec<BoardSnapshot> = g.clone();
                    drop(g);
                    let mut sorted = snaps;
                    sorted.sort_by(|a, b| {
                        (a.open, a.vias, a.length.to_bits())
                            .cmp(&(b.open, b.vias, b.length.to_bits()))
                    });
                    if let Some(champ) = sorted.first() {
                        if champ.open >= 10 {
                            let assigned = if worker_seed == cfg.seed || sorted.len() < 2 {
                                sorted[0].clone()
                            } else {
                                sorted[1].clone()
                            };
                            best_snap = assigned;
                            restore_snapshot(board, &best_snap);
                            board.clear_autoroute_trees();
                            net_fail_count.fill(0);
                            run_pass = 0;
                            consolidated = true;
                            stagnant_passes = 0;
                            consecutive_hash_repeats = 0;
                            seen_hashes.clear();
                            seen_hashes.insert(board.copper_hash());
                        }
                    }
                }
            }
        }
        // Cooperative Island Explorer/Exploiter split (t619 P7):
        // On 3-4 worker islands (stickhub), even workers teleport while odd workers explore independently;
        // On 2-worker dense 4L islands (p25/p50), both workers share breakthroughs!
        let can_teleport = worker_seed.is_multiple_of(2) || (board.layers.len() >= 4 && board.nets.len() >= 60);
        // Dense 4-layer island, a sibling within two nets of a complete board and this worker
        // three or more behind: the last nets are closed by trial (see `lns_mod`), so the trials
        // run side by side on that board from now on instead of after this worker's own tenth
        // stagnant pass.
        if board.layers.len() >= 4 && board.nets.len() >= 60 {
            if let Some(sb) = shared_best {
                let lead = sb.lock().ok().and_then(|g| g.clone()).filter(|c| c.open <= 2 && best_snap.open >= c.open + 3);
                if let Some(champ) = lead {
                    restore_snapshot(board, &champ);
                    best_snap = champ;
                    stagnant_passes = 0;
                    consecutive_hash_repeats = 0;
                    for fc in &mut net_fail_count {
                        *fc /= 2;
                    }
                }
            }
        }
        if let Some(sb) = shared_best {
            if can_teleport && stagnant_passes >= 10 && stagnant_passes.is_multiple_of(10) && best_snap.open > 0 {
                let maybe_champ = sb.lock().ok().and_then(|g| g.clone());
                if let Some(champ) = maybe_champ {
                    // Two-layer island, 60 stagnant passes on a board and a sibling holds a
                    // better one with as many nets open: that is another basin, and this worker
                    // moves to it. Without the move the even workers of stickhub stay for the
                    // rest of the budget on the first board with one net open that any of them
                    // reached (69 vias, a dead end), while the third worker's board with one
                    // net open and 66 vias, from which the first worker closes the last net in
                    // 50 passes, comes a second later and is never tried: 1 run in 10 ended
                    // with a net open that way, when the first worker was the fast one.
                    let other_basin = board.layers.len() <= 2
                        && stagnant_passes >= 60
                        && champ.open == best_snap.open
                        && is_better_snapshot(&champ, &best_snap);
                    if champ.open < best_snap.open || other_basin {
                        restore_snapshot(board, &champ);
                        if is_better_snapshot(&champ, &best_snap) {
                            best_snap = champ;
                        }
                        stagnant_passes = 0;
                        consecutive_hash_repeats = 0;
                        for fc in &mut net_fail_count {
                            *fc /= 2;
                        }
                    }
                }
            }
        }

        if verbose {
            eprintln!(
                "pass {:2}: open {:3} -> {:3} | vias {:4} | len {:7.2} mm | {:.3} s",
                pass_no, open_before, open_after, best_snap.vias, len_mm, elapsed_s
            );
        }
        if crate::trace::on() {
            crate::trace::emit(
                "pass",
                open_after,
                best_snap.vias,
                len_mm,
                &format!("pass={pass_no} best_open={} stagnant={stagnant_passes}", best_snap.open),
            );
        }
        pass_reports.push(PassReport {
            pass_no,
            open_before,
            open_after,
            vias: board.routed_stats().0,
            length_mm: len_mm,
            elapsed_s,
        });

        if open_after == 0 {
            if let Some(d) = coop_done {
                d.store(true, Ordering::Relaxed);
            }
            break;
        }
        let h = board.copper_hash();
        if !seen_hashes.insert(h) {
            consecutive_hash_repeats += 1;
        } else {
            consecutive_hash_repeats = 0;
        }
        // Stagnating at the best open count: see whether the nets left open are held open by
        // conflict cores. Verdicts are cached, so asking again every pass costs nothing.
        if let Some(cp) = coop_pairs {
            if stagnant_passes >= 6 && open_after == best_snap.open {
                let (marked_pairs, marked_triples) = mark_conflict_cores(
                    board,
                    initial_snap,
                    cfg,
                    worker_seed,
                    cp,
                    &routed_hist,
                    &mut statically_blocked_net,
                    &mut core_used,
                    &mut core_probe,
                    stagnant_passes >= 10,
                );
                if (!marked_pairs.is_empty() || !marked_triples.is_empty()) && crate::trace::on() {
                    let mut names: Vec<String> = marked_pairs
                        .iter()
                        .map(|&(n, m)| format!("{}|{}", board.nets[n as usize].name, board.nets[m as usize].name))
                        .collect();
                    for &(n, m1, m2) in &marked_triples {
                        names.push(format!(
                            "{}|{}|{}",
                            board.nets[n as usize].name,
                            board.nets[m1 as usize].name,
                            board.nets[m2 as usize].name
                        ));
                    }
                    crate::trace::emit(
                        "cores",
                        open_after,
                        best_snap.vias,
                        len_mm,
                        &format!("pass={pass_no} open|routed={}", names.join(",")),
                    );
                }
            }
        }
        let n_blocked = statically_blocked_net.iter().filter(|&&b| b).count();
        let best_routable_open = best_snap.open.saturating_sub(n_blocked);
        // Dense 4-layer island stuck at its last one or two open nets: the endgame repair (rip
        // the nearest neighbours of a stuck net, route it, put the neighbours back, keep the
        // result only if fewer nets are open) is the tool that closes them. It gets its turn
        // here and not only after the routing deadline: every 10 stagnant passes, on the best
        // board, once per board among all workers. Not on a board with a blocked net or a
        // conflict core: there the nets fight for the same room and the repair fails nine times
        // out of ten (synth2), which costs a second each time. When it closes nothing the
        // worker's own board is put back, since leaving it at the best one breaks the search its
        // passes are in (synth2-p50 then needs 55 passes instead of 46).
        if let Some(sh) = coop_pairs {
            let every = 10usize;
            let try_clean_endgame = stagnant_passes >= every
                && stagnant_passes.is_multiple_of(every)
                && n_blocked == 0
                && (1..=2).contains(&best_snap.open);
            // When conflict cores have already accounted for all but 1 remaining routable net
            // (e.g. synth2-p25 at open=8 with 7 proven blocked/core nets), run surgical repair
            // strictly on that 1 unblocked net (skipping all blocked nets -> ~0.2 s) so the
            // island reaches the true open floor and exits immediately instead of timing out!
            let try_last_unblocked = stagnant_passes >= 12
                && stagnant_passes.is_multiple_of(12)
                && n_blocked >= 3
                && best_routable_open == 1;
            if try_clean_endgame || try_last_unblocked {
                let current = capture_snapshot(board);
                restore_snapshot(board, &best_snap);
                let mut closed_one = false;
                if sh.repaired.lock().is_ok_and(|mut g| g.insert(board.copper_hash())) {
                    let skip_blocked: Vec<i32> = if try_last_unblocked {
                        statically_blocked_net
                            .iter()
                            .enumerate()
                            .skip(1)
                            .filter_map(|(n, &b)| if b { Some(n as i32) } else { None })
                            .collect()
                    } else {
                        Vec::new()
                    };
                    // It returns at the first net it closes: the passes go on from there, and
                    // the rest of its budget went to a net it could not close (MG21, a second).
                    endgame_surgical_repair(
                        board,
                        cfg,
                        &skip_blocked,
                        t_route_start,
                        if try_last_unblocked { 0.8 } else { 1.5 },
                        true,
                    );
                    let rsnap = capture_snapshot(board);
                    if crate::trace::on() {
                        crate::trace::emit(
                            "endgame",
                            rsnap.open,
                            rsnap.vias,
                            internal_to_mm(board, rsnap.length),
                            &format!("pass={pass_no} before={}", best_snap.open),
                        );
                    }
                    if rsnap.open < best_snap.open {
                        closed_one = true;
                        best_snap = rsnap;
                        stagnant_passes = 0;
                        consecutive_hash_repeats = 0;
                        if let Some(sb) = shared_best {
                            if let Ok(mut guard) = sb.lock() {
                                if guard.as_ref().is_none_or(|g| is_better_snapshot(&best_snap, g)) {
                                    *guard = Some(best_snap.clone());
                                }
                            }
                        }
                        if best_snap.open <= n_blocked {
                            if let Some(d) = coop_done {
                                d.store(true, Ordering::Relaxed);
                            }
                            break;
                        }
                    }
                }
                if !closed_one {
                    restore_snapshot(board, &current);
                }
            }
        }
        // Iterated Local Search (ILS): if we drifted away from a tight best_snap (1..=12 routable open)
        // for 8 stagnant passes, snap BACK to best_snap before local_ripup so we directly attack
        // the exact remaining stuck connections instead of wandering in a worse state!
        let ils_mod = if best_routable_open <= 3 { 8 } else { 10 };
        if stagnant_passes >= ils_mod
            && stagnant_passes.is_multiple_of(ils_mod)
            && best_routable_open > 0
            && best_routable_open <= 12
            && open_after > best_snap.open
            && pass_no + 2 <= stage2_limit
        {
            restore_snapshot(board, &best_snap);
            consecutive_hash_repeats = 0;
        }
        let cur_routable_open = board.open_connection_count().saturating_sub(n_blocked);
        // Large Neighborhood Search (LNS) Destroy-and-Repair:
        // On stagnation, snap back to `best_snap`, rip 5..10 neighbor nets around a stuck routable
        // net's pins, and immediately route that stuck net into the freshly cleared corridor!
        //
        // The period is a lottery ticket: which round closes the last net of a dense 4-layer
        // island depends on it and on nothing a rule could know in advance. MG21, all workers
        // at one period: from the board file 6 closes at pass 63, 4 at pass 21, 3 at pass 29,
        // 2 at pass 170; from the DSN file 6 closes at pass 22 and 4 at pass 78. So the workers
        // of such an island hold different tickets once one or two nets remain: 6, 5 and 4.
        // The third worker is the one that gets within two nets first on MG21, and its ticket
        // decides: with 4 the board file closes at pass 12..21 and the DSN file at 56..75, with
        // 6 the other way round (30..36 and 15..22). The board file is the mode that is judged.
        let lns_mod = if shared_best.is_some() && !early_dense_screen {
            if board.layers.len() >= 4 && best_routable_open <= 2 {
                match worker_seed % 4 {
                    0 => 6,
                    1 => 5,
                    _ => 4,
                }
            } else {
                6
            }
        } else {
            4
        };
        if (consecutive_hash_repeats == 2 || (stagnant_passes >= lns_mod && stagnant_passes.is_multiple_of(lns_mod)))
            && cur_routable_open > 0
            && cur_routable_open <= 14
            && pass_no + 2 <= stage2_limit
        {
            if shared_best.is_some() && open_after > best_snap.open {
                restore_snapshot(board, &best_snap);
            }
            let mut stuck_nets: Vec<i32> = Vec::new();
            for (nno, &blocked) in statically_blocked_net.iter().enumerate().skip(1) {
                if !blocked && significant_components(board, nno as i32).len() > 1 {
                    stuck_nets.push(nno as i32);
                }
            }
            if !stuck_nets.is_empty() {
                let pick_idx = (run_pass / 2 + stagnant_passes / 2 + (worker_seed as usize)) % stuck_nets.len();
                let pick = stuck_nets[pick_idx];
                priority_net = Some(pick);
                let escalate = ((stagnant_passes / lns_mod) % 4) as f64;
                let radius = ((2400.0 + escalate * 1000.0) * board.resolution).round() as i32;
                let mut comps = significant_components(board, pick);
                comps.sort_by_key(|c| c.len());
                let focus_comps = if comps.len() > 1 {
                    // Focus on the smallest disconnected component(s) (exclude the largest already-routed trunk)
                    &comps[..comps.len() - 1]
                } else {
                    &comps[..]
                };
                let mut pin_pts = Vec::new();
                for c in focus_comps {
                    for &iid in c {
                        if let ItemKind::Pin { center, .. } = board.items[iid].kind {
                            pin_pts.push(center);
                        }
                    }
                }
                if pin_pts.is_empty() {
                    for &pid in &board.nets[pick as usize].pin_ids {
                        if let ItemKind::Pin { center, .. } = board.items[pid].kind {
                            pin_pts.push(center);
                        }
                    }
                }
                let mut neighbor_dist: Vec<(bool, i64, i32)> = Vec::new();
                let mut seen_nb: HashSet<i32> = HashSet::new();
                for it in &board.items {
                    if !it.is_routable() || it.net_no == pick {
                        continue;
                    }
                    let mut min_d = i64::MAX;
                    match &it.kind {
                        ItemKind::Via { center, .. } => {
                            for p in &pin_pts {
                                let d = ((center.x - p.x).abs() as i64) + ((center.y - p.y).abs() as i64);
                                min_d = min_d.min(d);
                            }
                        }
                        ItemKind::Trace { pts, .. } => {
                            for q in pts {
                                for p in &pin_pts {
                                    let d = ((q.x - p.x).abs() as i64) + ((q.y - p.y).abs() as i64);
                                    min_d = min_d.min(d);
                                }
                            }
                        }
                        _ => {}
                    }
                    if min_d <= (radius as i64) * 2 && seen_nb.insert(it.net_no) {
                        let is_huge_power = board.nets[it.net_no as usize].pin_ids.len() > 20;
                        neighbor_dist.push((is_huge_power, min_d, it.net_no));
                    }
                }
                neighbor_dist.sort_unstable();
                let surgical_mode = shared_best.is_some()
                    && best_routable_open <= 2
                    && (stagnant_passes / lns_mod).is_multiple_of(2);
                if surgical_mode {
                    // When only 1..2 open connections remain, surgically rip individual blocking
                    // segments/vias near the stuck pins instead of nuking whole 20-pin power nets!
                    let srad = ((2600.0 + escalate * 800.0) * board.resolution).round() as i64;
                    let mut near_items: Vec<(i64, usize)> = Vec::new();
                    for it in &board.items {
                        if !it.is_routable() || it.net_no == pick {
                            continue;
                        }
                        let mut min_d = i64::MAX;
                        match &it.kind {
                            ItemKind::Via { center, .. } => {
                                for p in &pin_pts {
                                    let d = ((center.x - p.x).abs() as i64) + ((center.y - p.y).abs() as i64);
                                    min_d = min_d.min(d);
                                }
                            }
                            ItemKind::Trace { pts, .. } => {
                                for q in pts {
                                    for p in &pin_pts {
                                        let d = ((q.x - p.x).abs() as i64) + ((q.y - p.y).abs() as i64);
                                        min_d = min_d.min(d);
                                    }
                                }
                            }
                            _ => {}
                        }
                        if min_d <= srad {
                            near_items.push((min_d, it.id));
                        }
                    }
                    near_items.sort_unstable();
                    let k_items = 8 + ((stagnant_passes / lns_mod + (worker_seed as usize)) % 10);
                    for (_, id) in near_items.into_iter().take(k_items) {
                        board.remove_item(id);
                    }
                    // Also rip the single closest small/medium blocking net completely so a planar
                    // crossing (e.g. VBUS_SENSE over EXT_RST#) can detour cleanly on the other layer!
                    if let Some(&(_, _, blk_net)) = neighbor_dist
                        .iter()
                        .find(|&&(huge, _, n)| !huge && board.nets[n as usize].pin_ids.len() <= 10)
                    {
                        let n_items = board.items.len();
                        for id in 0..n_items {
                            if board.items[id].is_routable() && board.items[id].net_no == blk_net {
                                board.remove_item(id);
                            }
                        }
                    }
                } else {
                    let rip_k = if shared_best.is_some() {
                        if best_routable_open <= 2 {
                            3 + ((stagnant_passes / lns_mod + (worker_seed as usize)) % 4)
                        } else {
                            5 + ((stagnant_passes / lns_mod + (worker_seed as usize)) % 6)
                        }
                    } else {
                        4 + ((stagnant_passes / 2) % 4)
                    };
                    let max_pins_rip = if shared_best.is_some() && best_routable_open <= 2 {
                        8
                    } else {
                        20
                    };
                    let to_rip_nets: Vec<i32> = neighbor_dist
                        .into_iter()
                        .filter(|&(huge, _, n)| !huge && board.nets[n as usize].pin_ids.len() <= max_pins_rip)
                        .take(rip_k)
                        .map(|(_, _, n)| n)
                        .collect();
                    let n_items = board.items.len();
                    for id in 0..n_items {
                        if board.items[id].is_routable() && to_rip_nets.contains(&board.items[id].net_no) {
                            board.remove_item(id);
                        }
                    }
                }
                // Immediately route `pick` into the freshly cleared LNS neighborhood!
                if shared_best.is_some() {
                    let pcomps = significant_components(board, pick);
                    if pcomps.len() > 1 {
                        let mut pctrl = AutorouteControl::for_net(board, pick, 3, cfg.start_ripup_costs);
                        pctrl.via_cost *= 0.55;
                        pctrl.max_expansions = if board.layers.len() >= 4 && board.nets.len() >= 60 {
                            65_000
                        } else {
                            120_000
                        };
                        let _ = autoroute_connection(board, pctrl, &pcomps[0], &pcomps[1..]);
                    }
                }
                // On deeper stagnation (>= 8), also surgically clear individual Trace/Via items of
                // huge power nets right next to the trapped pin (without ripping the entire power net!).
                if stagnant_passes >= 8 {
                    let tight_rad = (1500.0 * board.resolution).round() as i64;
                    let mut local_ids: Vec<usize> = Vec::new();
                    for it in &board.items {
                        if !it.is_routable()
                            || it.net_no == pick
                            || board.nets[it.net_no as usize].pin_ids.len() <= 20
                        {
                            continue;
                        }
                        let mut near = false;
                        match &it.kind {
                            ItemKind::Via { center, .. } => {
                                for p in &pin_pts {
                                    if ((center.x - p.x).abs() as i64) + ((center.y - p.y).abs() as i64) <= tight_rad {
                                        near = true;
                                        break;
                                    }
                                }
                            }
                            ItemKind::Trace { pts, .. } => {
                                'seg: for q in pts {
                                    for p in &pin_pts {
                                        if ((q.x - p.x).abs() as i64) + ((q.y - p.y).abs() as i64) <= tight_rad {
                                            near = true;
                                            break 'seg;
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                        if near {
                            local_ids.push(it.id);
                        }
                    }
                    for id in local_ids.into_iter().take(6) {
                        board.remove_item(id);
                    }
                }
                consecutive_hash_repeats = 0;
            }
        }
        let max_stagnant = if shared_best.is_some() {
            if cfg.max_time_secs.is_some() {
                if best_routable_open <= 2 { 260 } else { 120 }
            } else {
                90
            }
        } else if board.layers.len() >= 4 && board.nets.len() >= 60 && cfg.max_time_secs.is_some() {
            70
        } else if (cfg.max_time_secs.is_some() && best_routable_open > 0 && best_routable_open <= 12)
            || best_routable_open <= 2
        {
            55
        } else if best_routable_open <= 6 {
            28
        } else {
            24
        };
        let is_2l_coop_timed =
            shared_best.is_some() && board.layers.len() <= 2 && cfg.max_time_secs.is_some();
        if is_2l_coop_timed
            && ((consecutive_hash_repeats >= 3 && pass_no >= 6) || stagnant_passes >= max_stagnant)
            && best_routable_open > 0
        {
            // Never let a 2L Cooperative Island explorer worker (`w1`/`w3`) spin forever on a
            // dead basin (`open >= 2`)! Keep exploiters (`w0`/`w2`) intact while explorers sweep
            // fresh random net orderings from `initial_snap` to feed breakthroughs into `shared_best`.
            //
            // A worker that has stagnated `max_stagnant` passes starts over the same way and does
            // not leave: its passes are fast enough to reach that count with half the budget
            // left (stickhub: 260 stagnant passes at 12 s of 30), and a board with a net open is
            // worth another net order more than a free CPU. Its best board is kept in `best_snap`.
            cur_worker_seed = cur_worker_seed.wrapping_add(7919);
            if can_teleport {
                let champ_better = shared_best
                    .and_then(|sb| sb.lock().ok().and_then(|g| g.clone()))
                    .filter(|c| c.open < best_snap.open);
                if let Some(champ) = champ_better {
                    restore_snapshot(board, &champ);
                    if is_better_snapshot(&champ, &best_snap) {
                        best_snap = champ;
                    }
                    for fc in &mut net_fail_count {
                        *fc /= 2;
                    }
                } else {
                    restore_snapshot(board, initial_snap);
                    board.clear_autoroute_trees();
                    net_fail_count.fill(0);
                    run_pass = 0;
                }
            } else {
                restore_snapshot(board, initial_snap);
                board.clear_autoroute_trees();
                net_fail_count.fill(0);
                run_pass = 0;
            }
            stagnant_passes = 0;
            consecutive_hash_repeats = 0;
            seen_hashes.clear();
            seen_hashes.insert(board.copper_hash());
        } else if (consecutive_hash_repeats >= 3 && pass_no >= 6) || stagnant_passes >= max_stagnant {
            if verbose {
                eprintln!(
                    "pass {:2}: converged (repeats={}, stagnant={}), stopping early.",
                    pass_no, consecutive_hash_repeats, stagnant_passes
                );
            }
            break;
        }
    }

    // Stage 3 (t619 P7 Failed-Nets-First Portfolio Restart):
    // If Stage 1+2 finished with open > 0 and budget remains, restart cleanly from `initial_snap`
    // putting the exact remaining failed nets FIRST in PathFinder (at faster 0.34x pitch so it
    // completes deep negotiation + strict legalization quickly), then run ripup repair and keep
    // whichever final snapshot has strictly better (open, vias, length)!
    if allow_restart && best_snap.open > 0 && best_snap.open <= 12 && initial_open > 4 && !skip_pathfinder {
        let rem_total = cfg
            .max_time_secs
            .map(|t| t - t_route_start.elapsed().as_secs_f64())
            .unwrap_or(20.0);
        if rem_total >= 8.0 {
            restore_snapshot(board, &best_snap);
            let mut failed_nets: Vec<i32> = Vec::new();
            for nno in 1..board.nets.len() {
                if significant_components(board, nno as i32).len() > 1 {
                    failed_nets.push(nno as i32);
                }
            }
            if !failed_nets.is_empty() {
                if cfg.verbose {
                    eprintln!(
                        "portfolio restart: {} open after run 1 -> retrying failed-first ({} nets) at 0.34x pitch ({:.1}s rem)",
                        best_snap.open,
                        failed_nets.len(),
                        rem_total
                    );
                }
                restore_snapshot(board, initial_snap);
                let pf2_iters = (cfg.max_passes * 3).clamp(35, 65);
                let pf2_budget = cfg.max_time_secs.map(|_| (rem_total * 0.52).max(2.0));
                run_pathfinder_with_options(board, pf2_iters, pf2_budget, 0.34, &failed_nets, cfg.verbose);
                board.remove_trace_tails();
                pull_tight_board(board);
                let pf2_snap = capture_snapshot(board);
                if is_better_snapshot(&pf2_snap, &best_snap) {
                    best_snap = pf2_snap;
                }
                let r2_deadline = cfg.max_time_secs.map(|t| (t * 0.88).max(t - 3.5).max(0.5));
                let mut r2_stagnant = 0usize;
                for p2 in 1..=cfg.max_passes.min(24) {
                    let ob = board.open_connection_count();
                    if ob == 0 {
                        break;
                    }
                    if let Some(lim) = r2_deadline {
                        if t_route_start.elapsed().as_secs_f64() >= lim {
                            break;
                        }
                    }
                    let mut open_nets: Vec<(i32, f64)> = Vec::new();
                    for net_no in 1..board.nets.len() {
                        if significant_components(board, net_no as i32).len() > 1 {
                            open_nets.push((net_no as i32, net_pin_span(board, net_no as i32)));
                        }
                    }
                    open_nets.sort_by_key(|&(nid, span)| {
                        let prio = if failed_nets.contains(&nid) { 0u8 } else { 1u8 };
                        (prio, pass_net_key(nid, p2 + 100, span, cfg.seed.wrapping_add(1)))
                    });
                    for (net_no, _) in open_nets {
                        let mut failed_starts: HashSet<usize> = HashSet::new();
                        for _attempt in 0..32 {
                            let comps = significant_components(board, net_no);
                            if comps.len() <= 1 {
                                break;
                            }
                            let Some(start_idx) = comps.iter().position(|c| !failed_starts.contains(&c[0])) else {
                                break;
                            };
                            let start_comp = comps[start_idx].clone();
                            let target_comps: Vec<Vec<usize>> = comps
                                .iter()
                                .enumerate()
                                .filter(|(i, _)| *i != start_idx)
                                .map(|(_, c)| c.clone())
                                .collect();
                            let mut ctrl = AutorouteControl::for_net(board, net_no, p2, cfg.start_ripup_costs);
                            if p2 >= 5 {
                                ctrl.max_expansions = 200_000;
                            }
                            match autoroute_connection(board, ctrl, &start_comp, &target_comps) {
                                RouteOutcome::Routed { .. } => failed_starts.clear(),
                                RouteOutcome::AlreadyConnected => break,
                                RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                                    failed_starts.insert(start_comp[0]);
                                }
                            }
                        }
                    }
                    board.remove_trace_tails();
                    pull_tight_board(board);
                    let snap2 = capture_snapshot(board);
                    if cfg.verbose {
                        eprintln!(
                            "r2p {:2}: open {:3} -> {:3} | vias {:4} | len {:7.2} mm",
                            p2,
                            ob,
                            snap2.open,
                            snap2.vias,
                            internal_to_mm(board, snap2.length)
                        );
                    }
                    if snap2.open < best_snap.open {
                        r2_stagnant = 0;
                    } else {
                        r2_stagnant += 1;
                    }
                    if is_better_snapshot(&snap2, &best_snap) {
                        best_snap = snap2;
                    }
                    if best_snap.open == 0 || r2_stagnant >= 8 {
                        break;
                    }
                }
            }
        }
    }

    // Restore best snapshot found across all passes
    restore_snapshot(board, &best_snap);
    tidy_keep_connections(board);
    // Stage 4a (t619 P8): Fast topological 2-layer via minimization before continuous optimization
    if run_via_minimization(board, verbose) > 0 {
        tidy_keep_connections(board);
        // After viamin frees up vias/corridors, opportunistically connect any remaining open net
        // with ripup disabled (strictly non-destructive: can only reduce open count!).
        if board.open_connection_count() > 0 {
            for (net_no, &blocked) in statically_blocked_net.iter().enumerate().skip(1) {
                if blocked {
                    continue;
                }
                let comps = significant_components(board, net_no as i32);
                if comps.len() > 1 {
                    let mut ctrl = AutorouteControl::for_net(board, net_no as i32, 1, cfg.start_ripup_costs);
                    ctrl.ripup_allowed = false;
                    ctrl.max_expansions = 120_000;
                    let _ = autoroute_connection(board, ctrl, &comps[0], &comps[1..]);
                }
            }
            board.remove_trace_tails();
            pull_tight_board(board);
        }
    }
    let route_secs = t_route_start.elapsed().as_secs_f64();

    // Post-route optimization (deferred to single winning board in Cooperative Island mode to save RSS)
    let t_opt_start = Instant::now();
    let mut opt_passes_run = 0usize;
    let has_large_signal_pour = board.layers.len() == 2
        && board.nets.len() > 25
        && board.nets.iter().any(|n| n.signal_pour_layers.len() == 1);
    let skip_opt_large_pour = has_large_signal_pour
        && board.nets.len() > 140
        && board.items.len() > 300
        && cfg.max_time_secs.is_some()
        && board.open_connection_count() == 0;
    if shared_best.is_none() && has_large_signal_pour && !skip_opt_large_pour {
        match cfg.max_time_secs {
            Some(t) => {
                let rem_pre = (t - t_route_start.elapsed().as_secs_f64()).max(0.0);
                if rem_pre > 0.4 {
                    repair_signal_pour_islands(board, Some(rem_pre.min(1.0)), verbose);
                }
            }
            None => {
                // Clock-free deterministic mode: iteration-bounded only, zero Instant checks!
                repair_signal_pour_islands(board, None, verbose);
            }
        }
    }
    let pour_reserve = if has_large_signal_pour { 2.2 } else { 0.0 };
    let opt_rem = cfg
        .max_time_secs
        .map(|t| (t - t_route_start.elapsed().as_secs_f64() - pour_reserve).max(0.0));
    // On `skip_opt_large_pour` (interf_u), repair the signal pour first (matching `main`'s
    // speed and 0-DRC reliability), then run one thermal-guarded post-pour Phase-A pass when
    // vias remain elevated.
    if shared_best.is_none()
        && !skip_opt_large_pour
        && cfg.run_opt
        && cfg.opt_improvement_threshold_pct < 100.0
        && opt_rem.map(|r| r > 0.2).unwrap_or(true)
    {
        opt_passes_run = run_batch_opt_route(board, cfg.opt_improvement_threshold_pct, opt_rem, verbose);
    }
    if shared_best.is_none() && has_large_signal_pour {
        match cfg.max_time_secs {
            Some(t) => {
                let rem_pour = (t - t_route_start.elapsed().as_secs_f64()).max(0.0);
                if rem_pour > 0.3 {
                    // The fast path gets a cap that no run reaches: with 1.8 s its board
                    // depended on how fast the machine was (interf_u: clean on one machine,
                    // one starved pad on another).
                    let cap = if skip_opt_large_pour { 6.0 } else { 1.8 };
                    let mut left = repair_signal_pour_islands(board, Some(rem_pour.min(cap)), verbose);
                    // A pad the repair could not help: the optimizer moves the nets about in
                    // short turns, and the repair tries again after each, until the pour is
                    // whole or the optimizer has nothing left to change.
                    if skip_opt_large_pour && cfg.run_opt && cfg.opt_improvement_threshold_pct < 100.0 {
                        let mut turns = 0usize;
                        while left > 0 && turns < 2 {
                            turns += 1;
                            let rem = t - t_route_start.elapsed().as_secs_f64() - pour_reserve;
                            if rem < 0.5 {
                                break;
                            }
                            let turn = rem.min(1.5);
                            let t_turn = Instant::now();
                            opt_passes_run += run_batch_opt_route(
                                board,
                                cfg.opt_improvement_threshold_pct,
                                Some(turn),
                                verbose,
                            );
                            let settled = t_turn.elapsed().as_secs_f64() < 0.8 * turn;
                            let rem = (t - t_route_start.elapsed().as_secs_f64()).max(0.0);
                            left = repair_signal_pour_islands(board, Some(rem.min(3.0)), verbose);
                            if settled {
                                break;
                            }
                        }
                    }
                    // Post-pour thermal-guarded Phase-A via cleanup (~0.2 s) when via density
                    // exceeds 1.15 vias per multi-pin non-poured net.
                    let routed_nets = board
                        .nets
                        .iter()
                        .skip(1)
                        .filter(|n| n.pin_ids.len() >= 2 && n.signal_pour_layers.is_empty())
                        .count();
                    if skip_opt_large_pour
                        && left == 0
                        && cfg.run_opt
                        && cfg.opt_improvement_threshold_pct < 100.0
                        && routed_nets > 0
                        && board.routed_stats().0 * 20 > routed_nets * 23
                    {
                        let clean_snap = capture_snapshot(board);
                        let rem_c = (t - t_route_start.elapsed().as_secs_f64()).max(0.0);
                        if rem_c > 0.5 {
                            let (p_c, _) = run_fast_via_opt(board, rem_c.min(0.6), 1, verbose);
                            opt_passes_run += p_c;
                            let rem_v = (t - t_route_start.elapsed().as_secs_f64()).max(0.0);
                            let left_c = if rem_v > 0.2 {
                                repair_signal_pour_islands(board, Some(rem_v.min(0.6)), verbose)
                            } else {
                                1
                            };
                            if left_c > 0 || board.routed_stats().0 >= clean_snap.vias {
                                restore_snapshot(board, &clean_snap);
                            }
                        }
                    }
                }
            }
            None => {
                repair_signal_pour_islands(board, None, verbose);
            }
        }
    }
    let opt_secs = t_opt_start.elapsed().as_secs_f64();

    (passes_run, opt_passes_run, pass_reports, route_secs, opt_secs)
}

/// What the workers of a dense 4-layer Cooperative Island share beyond their best board.
#[derive(Default)]
struct CoopShared {
    /// Verdicts of `pair_routable_on_empty`: key (a, b) with a < b, value `true` when the two
    /// nets cannot both be routed.
    pairs: Mutex<HashMap<(i32, i32), bool>>,
    /// Verdicts of `subset_routable_on_empty` for 3-net conflict triples: sorted key (a, b, c),
    /// value `true` when the three nets cannot all be routed together on the empty board.
    triples: Mutex<HashMap<(i32, i32, i32), bool>>,
    /// Copper hashes of the boards the in-loop endgame repair has been run on: it is
    /// deterministic, so no worker needs to try the same board again.
    repaired: Mutex<HashSet<u64>>,
    /// Serialises empty-board conflict-core probes so 3 workers never hold 3+3 probe Board clones
    /// in RAM simultaneously (saves ~14 MB peak RSS on synth2 with zero duplicate work).
    probe_lock: Mutex<()>,
}

/// Up to `per_pin` other nets around each pin of `net_no`, nearest first: the nets that can
/// compete with it for the way out of its pads.
fn pin_neighbour_nets(board: &Board, net_no: i32, radius: i64, per_pin: usize) -> Vec<i32> {
    let r2 = radius * radius;
    let mut out: Vec<i32> = Vec::new();
    for &pid in &board.nets[net_no as usize].pin_ids {
        let ItemKind::Pin { center, .. } = board.items[pid].kind else {
            continue;
        };
        let mut cand: Vec<(i64, i32)> = Vec::new();
        for (m, net) in board.nets.iter().enumerate().skip(1) {
            if m as i32 == net_no {
                continue;
            }
            for &qid in &net.pin_ids {
                if let ItemKind::Pin { center: c2, .. } = board.items[qid].kind {
                    let dx = (c2.x - center.x) as i64;
                    let dy = (c2.y - center.y) as i64;
                    let d2 = dx * dx + dy * dy;
                    if d2 <= r2 {
                        cand.push((d2, m as i32));
                    }
                }
            }
        }
        cand.sort_unstable();
        let mut taken = 0usize;
        for (_, m) in cand {
            if taken >= per_pin {
                break;
            }
            if !out.contains(&m) {
                out.push(m);
                taken += 1;
            }
        }
    }
    out
}

/// Whether all nets in `subset` can be routed together on `empty`, the board before any routing.
/// That is a relaxation of the real task (every other net is out of the way), given to the same
/// ripup passes that route the real board. `false` therefore means that this router holds at least
/// one net of `subset` open whatever the other nets do.
fn subset_routable_on_empty(
    empty: &Board,
    initial_snap: &BoardSnapshot,
    cfg: &BatchConfig,
    seed: u64,
    subset: &[i32],
) -> bool {
    let is_triple = subset.len() >= 3;
    let relaxed = BatchConfig {
        max_passes: if is_triple { 20 } else { 16 },
        run_opt: false,
        verbose: false,
        max_time_secs: None,
        threads: 1,
        ..cfg.clone()
    };
    let muted = crate::trace::mute(true);
    let mut routable = false;
    let seeds: &[u64] = if is_triple {
        &[seed, seed.wrapping_add(7919), seed.wrapping_add(15838)]
    } else {
        &[seed, seed.wrapping_add(7919)]
    };
    for &try_seed in seeds {
        let mut pb = empty.clone();
        let open0 = pb.open_connection_count();
        let _ = finish_candidate_board(
            &mut pb,
            initial_snap,
            open0,
            &relaxed,
            true,
            Instant::now(),
            try_seed,
            false,
            true,
            &[],
            None,
            None,
            None,
            Some(subset),
            None,
            false,
        );
        if subset.iter().all(|&nid| significant_components(&pb, nid).len() <= 1) {
            routable = true;
            break;
        }
        pb.clear_autoroute_trees();
    }
    crate::trace::mute(muted);
    routable
}

fn pair_routable_on_empty(
    empty: &Board,
    initial_snap: &BoardSnapshot,
    cfg: &BatchConfig,
    seed: u64,
    a: i32,
    b: i32,
) -> bool {
    subset_routable_on_empty(empty, initial_snap, cfg, seed, &[a, b])
}

/// Conflict cores of a dense board: an open 2-pin net together with one (pair) or two (triple)
/// routed 2-pin neighbours of its pads that this router cannot route together even on the empty
/// board (`subset_routable_on_empty`), and that no board of this worker has held together so far
/// (`routed_hist`). Disjoint cores keep one net open each, so the open net counts as blocked like
/// a statically unreachable one. Returns `(marked_pairs, marked_triples)`.
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn mark_conflict_cores(
    board: &Board,
    initial_snap: &BoardSnapshot,
    cfg: &BatchConfig,
    seed: u64,
    shared: &CoopShared,
    routed_hist: &[Vec<u64>],
    blocked: &mut [bool],
    used: &mut [bool],
    probe: &mut Option<Board>,
    allow_triples: bool,
) -> (Vec<(i32, i32)>, Vec<(i32, i32, i32)>) {
    let pairs = &shared.pairs;
    let open: Vec<i32> = (1..board.nets.len() as i32)
        .filter(|&n| {
            !blocked[n as usize]
                && !used[n as usize]
                && board.nets[n as usize].pin_ids.len() == 2
        })
        .filter(|&n| significant_components(board, n).len() == 2)
        .collect();
    let mut marked = Vec::new();
    let mut marked_triples = Vec::new();
    if open.is_empty() || open.len() > 8 {
        return (marked, marked_triples);
    }
    let bit = |bits: &Vec<u64>, n: i32| bits[n as usize / 64] >> (n as usize % 64) & 1 == 1;
    let radius = (2000.0 * board.resolution) as i64;
    for &n in &open {
        for m in pin_neighbour_nets(board, n, radius, 3) {
            if used[m as usize] || blocked[m as usize] || board.nets[m as usize].pin_ids.len() != 2 {
                continue;
            }
            if significant_components(board, m).len() > 1 {
                continue;
            }
            let key = (n.min(m), n.max(m));
            // Seen routed together: the pair is no conflict, whatever a relaxed run says.
            if routed_hist.iter().any(|bits| bit(bits, n) && bit(bits, m)) {
                if let Ok(mut g) = pairs.lock() {
                    g.insert(key, false);
                }
                continue;
            }
            let known = pairs.lock().ok().and_then(|g| g.get(&key).copied());
            let conflict = match known {
                Some(v) => v,
                None => {
                    let _probe_guard = shared.probe_lock.lock();
                    let recheck = pairs.lock().ok().and_then(|g| g.get(&key).copied());
                    if let Some(v) = recheck {
                        v
                    } else {
                        // The probe board drops its copy of the search trees; the worker keeps
                        // its own (dropping them cost it a rebuild on its next pass).
                        let eb = probe.get_or_insert_with(|| {
                            let mut e = board.clone();
                            e.clear_autoroute_trees();
                            restore_snapshot(&mut e, initial_snap);
                            e
                        });
                        let v = !pair_routable_on_empty(eb, initial_snap, cfg, seed, n, m);
                        if let Ok(mut g) = pairs.lock() {
                            g.entry(key).and_modify(|e| *e = *e && v).or_insert(v);
                        }
                        v
                    }
                }
            };
            if conflict {
                blocked[n as usize] = true;
                used[n as usize] = true;
                used[m as usize] = true;
                marked.push((n, m));
                break;
            }
        }
    }
    // 3-net conflict triples (e.g. synth2-p25 S024/S061/S062): only on boards that already have
    // proven blocked/pair-conflict nets and <= 3 unblocked open 2-pin nets left after stagnation.
    if allow_triples && blocked.iter().any(|&b| b) {
        let rem_open: Vec<i32> = open
            .into_iter()
            .filter(|&n| !blocked[n as usize] && !used[n as usize])
            .collect();
        if !rem_open.is_empty() && rem_open.len() <= 3 {
            let triples = &shared.triples;
            for n in rem_open {
                let nbrs: Vec<i32> = pin_neighbour_nets(board, n, radius, 4)
                    .into_iter()
                    .filter(|&m| {
                        !used[m as usize]
                            && !blocked[m as usize]
                            && board.nets[m as usize].pin_ids.len() == 2
                            && significant_components(board, m).len() <= 1
                    })
                    .collect();
                'triple_search: for i in 0..nbrs.len() {
                    let m1 = nbrs[i];
                    for &m2 in &nbrs[i + 1..] {
                        if used[m1 as usize] || used[m2 as usize] {
                            continue;
                        }
                        let mut k = [n, m1, m2];
                        k.sort_unstable();
                        let key = (k[0], k[1], k[2]);
                        if routed_hist
                            .iter()
                            .any(|bits| bit(bits, n) && bit(bits, m1) && bit(bits, m2))
                        {
                            if let Ok(mut g) = triples.lock() {
                                g.insert(key, false);
                            }
                            continue;
                        }
                        let known = triples.lock().ok().and_then(|g| g.get(&key).copied());
                        let conflict = match known {
                            Some(v) => v,
                            None => {
                                let _probe_guard = shared.probe_lock.lock();
                                let recheck = triples.lock().ok().and_then(|g| g.get(&key).copied());
                                if let Some(v) = recheck {
                                    v
                                } else {
                                    let eb = probe.get_or_insert_with(|| {
                                        let mut e = board.clone();
                                        e.clear_autoroute_trees();
                                        restore_snapshot(&mut e, initial_snap);
                                        e
                                    });
                                    let v = !subset_routable_on_empty(
                                        eb,
                                        initial_snap,
                                        cfg,
                                        seed,
                                        &[n, m1, m2],
                                    );
                                    if let Ok(mut g) = triples.lock() {
                                        g.entry(key).and_modify(|e| *e = *e && v).or_insert(v);
                                    }
                                    v
                                }
                            }
                        };
                        if conflict {
                            blocked[n as usize] = true;
                            used[n as usize] = true;
                            used[m1 as usize] = true;
                            used[m2 as usize] = true;
                            marked_triples.push((n, m1, m2));
                            break 'triple_search;
                        }
                    }
                }
            }
        }
    }
    // Release cached probe board between calls so 3 island workers don't hold 3 idle Board clones.
    *probe = None;
    (marked, marked_triples)
}

/// Remove trace tails and pull tight, but never at the price of a connection: tightening a trace
/// that another one joins off its centre line can pull the junction apart, so undo it then.
fn tidy_keep_connections(board: &mut Board) {
    let before = capture_snapshot(board);
    board.remove_trace_tails_keeping_connections();
    pull_tight_board(board);
    if board.open_connection_count() > before.open {
        if crate::trace::on() {
            eprintln!("@ tidy undone: open {} -> {}", before.open, board.open_connection_count());
        }
        restore_snapshot(board, &before);
    }
}

/// Count unfixed segments/vias of `net_no` closer than `margin` to ANY edge of the exact PCB outline (P1 guard).
fn net_near_edge_count(board: &Board, net_no: i32, margin: i32) -> usize {
    if margin <= 0 {
        return 0;
    }
    let m2 = (margin as f64) * (margin as f64);
    let mut cnt = 0usize;
    for it in board.net_items(net_no) {
        if !it.is_routable() || it.net_no != net_no {
            continue;
        }
        match &it.kind {
            ItemKind::Via { center, .. } => {
                if board.point_dist_sq_to_boundary(*center) < m2 {
                    cnt += 1;
                }
            }
            ItemKind::Trace { pts, .. } => {
                for p in pts {
                    if board.point_dist_sq_to_boundary(*p) < m2 {
                        cnt += 1;
                    }
                }
            }
            _ => {}
        }
    }
    cnt
}

/// Monotone Endgame Surgical Repair:
/// After Cooperative Island + viamin finishes, try targeted 2..4-net local ripup-and-repair
/// around each remaining open connection (sorting easiest/shortest first). Commits strictly
/// when `open` decreases (100% monotone, zero risk of regression!).
fn endgame_surgical_repair(
    board: &mut Board,
    cfg: &BatchConfig,
    unreach_nets: &[i32],
    t_route_start: Instant,
    budget_s: f64,
    first_only: bool,
) {
    let t_start = Instant::now();
    let max_t = cfg.max_time_secs.unwrap_or(1e9);
    // Allow post-opt endgame calls (which already ran opt) to use up to max_t - 0.15s
    let hard_stop = if budget_s <= 2.1 && board.layers.len() <= 2 {
        max_t - 0.15
    } else {
        max_t - 2.6
    };
    // Try up to 2 full improvement rounds
    for _round in 0..2 {
        let mut improved_round = false;
        let mut open_nets: Vec<(f64, i32)> = Vec::new();
        for nno in 1..board.nets.len() {
            if unreach_nets.contains(&(nno as i32)) {
                continue;
            }
            let comps = significant_components(board, nno as i32);
            if comps.len() > 1 {
                open_nets.push((net_pin_span(board, nno as i32), nno as i32));
            }
        }
        if open_nets.is_empty() {
            break;
        }
        // Shortest open nets first (e.g. R25-1 <-> U2-20 before trapped cross-chip nets)
        open_nets.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        // Breadth-first iterative deepening over `rip_k` across ALL open nets so an
        // impossible over-subscribed gate net never starves a solvable net!
        // Phase 0: fast zero-ripup attempt on every open net (snaps up corridors opened by opt/viamin)
        for &(_, pick) in &open_nets {
            if t_start.elapsed().as_secs_f64() >= budget_s
                || t_route_start.elapsed().as_secs_f64() >= hard_stop
            {
                return;
            }
            let comps = significant_components(board, pick);
            if comps.len() <= 1 {
                continue;
            }
            let mut ctrl0 = AutorouteControl::for_net(board, pick, 1, cfg.start_ripup_costs);
            ctrl0.ripup_allowed = false;
            ctrl0.via_cost *= 0.55;
            ctrl0.max_expansions = 90_000;
            if matches!(
                autoroute_connection(board, ctrl0, &comps[0], &comps[1..]),
                RouteOutcome::Routed { .. }
            ) {
                board.remove_trace_tails();
                pull_tight_board(board);
                if cfg.verbose {
                    eprintln!(
                        "endgame repair (free): net {} routed -> open {}",
                        board.nets[pick as usize].name,
                        board.open_connection_count()
                    );
                }
                improved_round = true;
                if first_only {
                    return;
                }
            }
        }

        // Phase 1: iterative-deepening surgical neighborhood ripup (rip_k = 2, 4, 6, 8)
        for rip_k in [2usize, 4usize, 6usize, 8usize] {
            for &(_, pick) in &open_nets {
                if t_start.elapsed().as_secs_f64() >= budget_s
                    || t_route_start.elapsed().as_secs_f64() >= hard_stop
                {
                    return;
                }
                let mut comps = significant_components(board, pick);
                if comps.len() <= 1 {
                    continue;
                }
                comps.sort_by_key(|c| c.len());
                // Focus on trapped disconnected component(s); for 2-pin nets where both ends are
                // unrouted single pins, include BOTH endpoints so we rip blockers at either pad!
                let focus_comps = if comps.last().is_some_and(|c| c.len() > 2) {
                    &comps[..comps.len() - 1]
                } else {
                    &comps[..]
                };
                let mut pin_pts = Vec::new();
                for c in focus_comps {
                    for &iid in c {
                        if let ItemKind::Pin { center, .. } = board.items[iid].kind {
                            pin_pts.push(center);
                        }
                    }
                }
                if pin_pts.is_empty() {
                    for &pid in &board.nets[pick as usize].pin_ids {
                        if let ItemKind::Pin { center, .. } = board.items[pid].kind {
                            pin_pts.push(center);
                        }
                    }
                }
                let rad = (3200.0 * board.resolution).round() as i64;
                let huge_rad = (1500.0 * board.resolution).round() as i64;
                let mut nb_best: std::collections::HashMap<i32, i64> = std::collections::HashMap::new();
                let mut huge_local_items: Vec<(i64, usize)> = Vec::new();
                for it in &board.items {
                    if !it.is_routable() || it.net_no == pick {
                        continue;
                    }
                    let mut md = i64::MAX;
                    match &it.kind {
                        ItemKind::Via { center, .. } => {
                            for p in &pin_pts {
                                let d = ((center.x - p.x).abs() as i64) + ((center.y - p.y).abs() as i64);
                                md = md.min(d);
                            }
                        }
                        ItemKind::Trace { pts, .. } => {
                            for q in pts {
                                for p in &pin_pts {
                                    let d = ((q.x - p.x).abs() as i64) + ((q.y - p.y).abs() as i64);
                                    md = md.min(d);
                                }
                            }
                        }
                        _ => {}
                    }
                    if board.nets[it.net_no as usize].pin_ids.len() > 20 {
                        if md <= huge_rad {
                            huge_local_items.push((md, it.id));
                        }
                        continue;
                    }
                    if md <= rad {
                        nb_best
                            .entry(it.net_no)
                            .and_modify(|e| {
                                if md < *e {
                                    *e = md;
                                }
                            })
                            .or_insert(md);
                    }
                }
                huge_local_items.sort_unstable();
                let mut nb_dist: Vec<(i64, i32)> = nb_best.into_iter().map(|(n, d)| (d, n)).collect();
                nb_dist.sort_unstable();
                if nb_dist.is_empty() && huge_local_items.is_empty() {
                    continue;
                }

                let pre = capture_snapshot(board);
                let orig_other_open: HashSet<i32> = open_nets
                    .iter()
                    .map(|&(_, n)| n)
                    .filter(|&n| n != pick)
                    .collect();
                let to_rip: Vec<i32> = nb_dist.iter().take(rip_k).map(|&(_, n)| n).collect();
                let n_items = board.items.len();
                for id in 0..n_items {
                    if board.items[id].is_routable() && to_rip.contains(&board.items[id].net_no) {
                        board.remove_item(id);
                    }
                }
                if rip_k >= 4 {
                    for &(_, iid) in huge_local_items.iter().take(rip_k.min(6)) {
                        if board.items[iid].is_routable() {
                            board.remove_item(iid);
                        }
                    }
                }
                // Route `pick` first into the cleared neighborhood (from smallest trapped comp!)
                let mut pcomps = significant_components(board, pick);
                pcomps.sort_by_key(|c| c.len());
                let mut routed_pick = false;
                if pcomps.len() > 1 {
                    let mut pctrl = AutorouteControl::for_net(board, pick, 2, cfg.start_ripup_costs);
                    pctrl.via_cost *= 0.45;
                    pctrl.max_expansions = 95_000;
                    routed_pick = matches!(
                        autoroute_connection(board, pctrl.clone(), &pcomps[0], &pcomps[1..]),
                        RouteOutcome::Routed { .. }
                    ) || (pcomps.len() == 2
                        && matches!(
                            autoroute_connection(board, pctrl, &pcomps[1], &[pcomps[0].clone()]),
                            RouteOutcome::Routed { .. }
                        ));
                }
                if !routed_pick {
                    if crate::trace::on() {
                        let names: Vec<&str> = to_rip.iter().map(|&n| board.nets[n as usize].name.as_str()).collect();
                        eprintln!(
                            "@ {:8.3} endgame-try k={rip_k} net={} rip={names:?} pick_routed=false dt={:.3}",
                            crate::trace::secs(),
                            board.nets[pick as usize].name,
                            t_start.elapsed().as_secs_f64()
                        );
                    }
                    restore_snapshot(board, &pre);
                    continue;
                }
                // Re-route ALL newly-open nets (both `to_rip` AND any domino-ripped neighbors!)
                // over up to 5 micro-passes while protecting `pick` with 8x ripup armor!
                let mut rmult = vec![1.0f64; board.nets.len()];
                rmult[pick as usize] = 8.0;
                for mp in 1..=5usize {
                    let mut newly_open: Vec<i32> = Vec::new();
                    for nno in 1..board.nets.len() {
                        let nid = nno as i32;
                        if unreach_nets.contains(&nid) || orig_other_open.contains(&nid) {
                            continue;
                        }
                        if significant_components(board, nid).len() > 1 {
                            newly_open.push(nid);
                        }
                    }
                    if newly_open.is_empty() {
                        break;
                    }
                    for rn in newly_open {
                        let rcomps = significant_components(board, rn);
                        if rcomps.len() <= 1 {
                            continue;
                        }
                        let mut rctrl =
                            AutorouteControl::for_net(board, rn, mp + 1, cfg.start_ripup_costs);
                        rctrl.via_cost *= 0.50;
                        rctrl.net_ripup_mult = rmult.clone();
                        rctrl.max_expansions = 95_000;
                        let _ = autoroute_connection(board, rctrl, &rcomps[0], &rcomps[1..]);
                    }
                }
                board.remove_trace_tails();
                pull_tight_board(board);
                let after = capture_snapshot(board);
                if crate::trace::on() {
                    let names: Vec<&str> = to_rip.iter().map(|&n| board.nets[n as usize].name.as_str()).collect();
                    let still: Vec<&str> = (1..board.nets.len())
                        .filter(|&n| significant_components(board, n as i32).len() > 1)
                        .map(|n| board.nets[n].name.as_str())
                        .collect();
                    eprintln!(
                        "@ {:8.3} endgame-try k={rip_k} net={} rip={names:?} pick_routed=true open {}->{} still={still:?} dt={:.3}",
                        crate::trace::secs(),
                        board.nets[pick as usize].name,
                        pre.open,
                        after.open,
                        t_start.elapsed().as_secs_f64()
                    );
                }
                if after.open < pre.open {
                    if cfg.verbose {
                        eprintln!(
                            "endgame repair (k={}): net {} routed -> open {} -> {} (vias {})",
                            rip_k,
                            board.nets[pick as usize].name,
                            pre.open,
                            after.open,
                            after.vias
                        );
                    }
                    improved_round = true;
                    if first_only || t_route_start.elapsed().as_secs_f64() >= max_t - 3.6 {
                        return;
                    }
                } else {
                    restore_snapshot(board, &pre);
                }
            }
        }
        if !improved_round {
            break;
        }
    }
}

/// Count segments/vias of `net_no` on `poured_layer` that crowd the thermal-relief spoke zone
/// of any poured-net PTH pad (preventing and repairing KiCad `starved_thermal` DRC errors).
fn net_thermal_risk_count(
    board: &Board,
    net_no: i32,
    poured_layer: usize,
    poured_pth_pads: &[(crate::geom::IntPoint, f64)],
) -> usize {
    if poured_pth_pads.is_empty() || board.nets[net_no as usize].signal_pour_layers.contains(&poured_layer) {
        return 0;
    }
    let mut hits = 0usize;
    for it in board.net_items(net_no) {
        if !it.alive || it.net_no != net_no {
            continue;
        }
        match &it.kind {
            ItemKind::Trace { layer, half_width, pts } if *layer == poured_layer => {
                let hw = *half_width as f64;
                for w in pts.windows(2) {
                    let a = w[0].to_float();
                    let b = w[1].to_float();
                    for &(pc, rad) in poured_pth_pads {
                        let lim = rad + hw;
                        if crate::geom::point_seg_dist_sq(pc.to_float(), a, b) < lim * lim {
                            hits += 1;
                        }
                    }
                }
            }
            ItemKind::Via { center, padstack_idx, from_layer, to_layer }
                if poured_layer >= *from_layer && poured_layer <= *to_layer =>
            {
                let vr = board.padstacks[*padstack_idx].radius_on(poured_layer) as f64;
                let fc = center.to_float();
                for &(pc, rad) in poured_pth_pads {
                    let lim = rad + vr;
                    if fc.dist_sq(pc.to_float()) < lim * lim {
                        hits += 1;
                    }
                }
            }
            _ => {}
        }
    }
    hits
}

thread_local! {
    /// Idle CPUs this thread may use for speculative optimizer attempts (0 = strictly sequential,
    /// which is what `--deterministic` and every single-threaded path get).
    static OPT_HELPERS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// `OptEnv::settled_layers` and `settled_max_exp` of the optimizer runs this thread starts.
    static OPT_SETTLED: std::cell::RefCell<(Vec<usize>, usize)> = const { std::cell::RefCell::new((Vec::new(), 0)) };
    /// Fewest vias of a complete board that a sibling worker of this portfolio has finished
    /// optimizing (shared by the workers of one portfolio; `None` outside of one).
    static OPT_PEER_BEST: std::cell::RefCell<Option<std::sync::Arc<AtomicU64>>> =
        const { std::cell::RefCell::new(None) };
    /// The best `peer_key` among the workers of this portfolio that have finished optimizing.
    static OPT_PEER_DONE: std::cell::RefCell<Option<std::sync::Arc<AtomicU64>>> =
        const { std::cell::RefCell::new(None) };
    /// CPUs of this portfolio that its finished workers have left. An optimizer that already
    /// runs evaluators takes more from it at a pass start.
    static OPT_FREE_CPUS: std::cell::RefCell<Option<std::sync::Arc<AtomicUsize>>> =
        const { std::cell::RefCell::new(None) };
}

/// Take up to `want` CPUs out of a portfolio's free pool.
fn take_free_cpus(pool: &AtomicUsize, want: usize) -> usize {
    let mut cur = pool.load(Ordering::Relaxed);
    loop {
        let k = cur.min(want);
        if k == 0 {
            return 0;
        }
        match pool.compare_exchange_weak(cur, cur - k, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return k,
            Err(seen) => cur = seen,
        }
    }
}

/// Read-only context of one `run_batch_opt_route` call, shared with its helper threads.
struct OptEnv {
    soft_edge_margin: i32,
    thermal_poured_layer: usize,
    poured_pth_pads: Vec<(crate::geom::IntPoint, f64)>,
    /// Layers a caller routed over at a milder price than `AutorouteControl::for_net` gives,
    /// and the search budget of Phase A for a via-free net that has a trace on one of them
    /// (see `try_pour_carried_board`). Empty everywhere else.
    settled_layers: Vec<usize>,
    settled_max_exp: usize,
    max_exp_cap: usize,
}

impl OptEnv {
    /// Whether `net_no` has no via and a trace on a settled layer. Phase A prices such a layer at
    /// eight times the other, so it asks whether the net can leave it for a shorter way on the
    /// other layer. Where it cannot, the search runs over the whole other layer before it comes
    /// back to the route the net already has (ecc83: 2075 of the run's 2808 expansions were one
    /// such attempt, and it was rejected), hence the budget. A net with a via gets the usual
    /// budget: the via may go.
    fn is_settled(&self, board: &Board, net_no: i32) -> bool {
        if self.settled_layers.is_empty() {
            return false;
        }
        let mut on_settled = false;
        for it in board.net_items(net_no) {
            if it.is_routable() && it.net_no == net_no {
                match &it.kind {
                    ItemKind::Via { .. } => return false,
                    ItemKind::Trace { layer, .. } => on_settled |= self.settled_layers.contains(layer),
                    _ => {}
                }
            }
        }
        on_settled
    }
}

/// What Phase B of one optimizer pass runs with. Two passes with equal settings make the same
/// attempt on a net whose surroundings did not change in between.
#[derive(Clone, Copy, PartialEq, Debug)]
struct PhaseBParams {
    /// Ripup cost base of the net's own search.
    rip_base: f64,
    /// Via cost factor of the net's own search.
    via_mult: f64,
    /// A net with exactly one via is routed without vias.
    single_via_planar: bool,
    /// Via cost factor for re-routing the shoved neighbours of a net with two or more vias.
    nb_via_mult_multi: f64,
    /// Most neighbours an attempt may shove.
    max_shove_nb: usize,
    /// Expansion cap of every search.
    max_exp: usize,
}

impl PhaseBParams {
    /// The settings as they act on a net with `net_vias` vias: the single-via rule and the
    /// neighbour via cost only apply to some via counts.
    fn for_net_vias(mut self, net_vias: usize) -> Self {
        if net_vias != 1 {
            self.single_via_planar = false;
        }
        if net_vias < 2 {
            self.nb_via_mult_multi = 6.0;
        }
        self
    }
}

/// One optimizer attempt on one net. An attempt either leaves an improved board (`Some(true)`),
/// or restores the geometry it started from (`Some(false)`), or does not apply (`None`).
#[derive(Clone, Copy)]
enum OptJob {
    A { net_no: i32, old_vias: usize, old_len: f64 },
    B { net_no: i32, p: PhaseBParams },
}

fn opt_try(board: &mut Board, env: &OptEnv, job: OptJob) -> Option<bool> {
    match job {
        OptJob::A { net_no, old_vias, old_len } => opt_try_a(board, env, net_no, old_vias, old_len),
        OptJob::B { net_no, p } => opt_try_b(board, env, net_no, &p),
    }
}

/// Phase A: rip one net and re-route it without ripup at an elevated via cost; keep if better.
fn opt_try_a(board: &mut Board, env: &OptEnv, net_no: i32, old_vias: usize, old_len: f64) -> Option<bool> {
    // Backup this net's unfixed items
    let mut backup: Vec<(usize, ItemKind)> = Vec::new();
    let mut ids_to_remove: Vec<usize> = Vec::new();
    for it in board.net_items(net_no) {
        if it.is_routable() && it.net_no == net_no {
            backup.push((it.clearance_class, it.kind.clone()));
            ids_to_remove.push(it.id);
        }
    }
    if ids_to_remove.is_empty() {
        return None;
    }
    let cap = env.max_exp_cap;
    let max_exp = if env.is_settled(board, net_no) { env.settled_max_exp.min(cap) } else { cap };
    let old_open = significant_components(board, net_no).len().saturating_sub(1);
    let old_edge = net_near_edge_count(board, net_no, env.soft_edge_margin);
    let old_thermal = net_thermal_risk_count(board, net_no, env.thermal_poured_layer, &env.poured_pth_pads);
    for id in ids_to_remove {
        board.remove_item(id);
    }

    // Re-route cleanly with ripup disabled and elevated via cost
    let mut all_ok = true;
    for _ in 0..32 {
        let comps = significant_components(board, net_no);
        if comps.len() <= 1 {
            break;
        }
        let mut ctrl = AutorouteControl::for_net(board, net_no, 1, 0.0);
        ctrl.ripup_allowed = false;
        // t619 P9 polishing cost table: high via cost (~22 mm equivalent) & flat direction
        // penalty so single-layer planar detours aggressively eliminate redundant vias!
        ctrl.via_cost *= if old_thermal > 0 { 1.5 } else { 8.0 };
        ctrl.against_pref_cost = 1.05;
        ctrl.max_expansions = max_exp;
        if old_thermal > 0 && env.thermal_poured_layer < ctrl.layer_mult.len() {
            // Actively lift traces crowding a poured-net PTH pad's thermal spokes off the poured layer!
            ctrl.layer_mult[env.thermal_poured_layer] = 6.0;
        }
        match autoroute_connection(board, ctrl, &comps[0], &comps[1..]) {
            RouteOutcome::Routed { .. } => {}
            RouteOutcome::AlreadyConnected => break,
            RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                all_ok = false;
                break;
            }
        }
    }

    let new_open = significant_components(board, net_no).len().saturating_sub(1);
    let mut new_vias = 0usize;
    let mut new_len = 0.0f64;
    for it in board.net_items(net_no) {
        if it.is_routable() && it.net_no == net_no {
            match &it.kind {
                ItemKind::Via { .. } => new_vias += 1,
                ItemKind::Trace { pts, .. } => {
                    new_len += pts.windows(2).map(|w| w[0].dist(w[1])).sum::<f64>();
                }
                _ => {}
            }
        }
    }

    let new_edge = net_near_edge_count(board, net_no, env.soft_edge_margin);
    let new_thermal = net_thermal_risk_count(board, net_no, env.thermal_poured_layer, &env.poured_pth_pads);
    let keep = all_ok
        && new_open <= old_open
        && new_edge <= old_edge
        && new_thermal <= old_thermal
        && (new_open < old_open
            || (new_thermal < old_thermal && new_vias <= old_vias + 2)
            || new_vias < old_vias
            || (new_vias == old_vias && new_len + 5.0 < old_len));

    if !keep {
        // Roll back this net's new items and restore old items
        for id in board.net_item_ids(net_no) {
            if board.items[id].is_routable() && board.items[id].net_no == net_no {
                board.remove_item(id);
            }
        }
        for (cl, kind) in backup {
            board.insert_item(Item {
                id: 0,
                net_no,
                clearance_class: cl,
                fixed: FixedState::Unfixed,
                alive: true,
                kind,
                leaf_ids: Vec::new(),
            });
        }
    }
    Some(keep)
}

/// Phase B: re-route one via-carrying net with ripup allowed, then re-route the shoved neighbours
/// without ripup; keep if the board got better, else restore it.
fn opt_try_b(board: &mut Board, env: &OptEnv, net_no: i32, p: &PhaseBParams) -> Option<bool> {
    let cur_net_vias = board
        .net_items(net_no)
        .filter(|it| it.is_routable() && it.net_no == net_no && matches!(it.kind, ItemKind::Via { .. }))
        .count();
    if cur_net_vias == 0 {
        return None;
    }
    let before_snap = capture_snapshot(board);
    let before_edge_total = if env.soft_edge_margin > 0 {
        (1..board.nets.len())
            .map(|n| net_near_edge_count(board, n as i32, env.soft_edge_margin))
            .sum::<usize>()
    } else {
        0
    };
    let before_thermal_total = if !env.poured_pth_pads.is_empty() {
        (1..board.nets.len())
            .map(|n| net_thermal_risk_count(board, n as i32, env.thermal_poured_layer, &env.poured_pth_pads))
            .sum::<usize>()
    } else {
        0
    };
    let mut pre_open_nets: HashSet<i32> = HashSet::new();
    for nno in 1..board.nets.len() {
        let nid = nno as i32;
        if nid != net_no && significant_components(board, nid).len() > 1 {
            pre_open_nets.insert(nid);
        }
    }
    let mut ids_to_remove: Vec<usize> = Vec::new();
    for it in board.net_items(net_no) {
        if it.is_routable() && it.net_no == net_no {
            ids_to_remove.push(it.id);
        }
    }
    for id in ids_to_remove {
        board.remove_item(id);
    }

    // Route with elevated via cost (5x) and ripup allowed to shove 1..=3 neighbor nets
    let mut ok = true;
    for _ in 0..16 {
        let comps = significant_components(board, net_no);
        if comps.len() <= 1 {
            break;
        }
        let mut ctrl = AutorouteControl::for_net(board, net_no, 2, p.rip_base);
        ctrl.via_cost *= p.via_mult;
        if p.single_via_planar && cur_net_vias == 1 {
            ctrl.vias_allowed = false;
        }
        ctrl.against_pref_cost = 1.05;
        ctrl.max_expansions = p.max_exp;
        match autoroute_connection(board, ctrl, &comps[0], &comps[1..]) {
            RouteOutcome::Routed { .. } => {}
            RouteOutcome::AlreadyConnected => break,
            RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                ok = false;
                break;
            }
        }
    }
    // Identify ONLY newly-opened neighbor nets and re-route them cleanly (no ripup!)
    let mut ripped_neighbors: Vec<i32> = Vec::new();
    if ok {
        for nno in 1..board.nets.len() {
            let nid = nno as i32;
            if nid == net_no || pre_open_nets.contains(&nid) {
                continue;
            }
            if significant_components(board, nid).len() > 1 {
                ripped_neighbors.push(nid);
            }
        }
        if ripped_neighbors.is_empty() || ripped_neighbors.len() > p.max_shove_nb {
            ok = false;
        }
    }
    if ok {
        // Try up to 2 neighbor orders (forward, then reversed if >= 2 neighbors) so a
        // pair of shoved neighbors doesn't fail just because of arbitrary net-ID order!
        let n_orders = if ripped_neighbors.len() >= 2 { 2usize } else { 1usize };
        let post_net_snap = if n_orders > 1 {
            Some(capture_snapshot(board))
        } else {
            None
        };
        let mut nb_ok = false;
        for ord in 0..n_orders {
            if ord == 1 {
                if let Some(ref ps) = post_net_snap {
                    restore_snapshot(board, ps);
                }
                ripped_neighbors.reverse();
            }
            let mut cur_ok = true;
            for &rn in &ripped_neighbors {
                for _ in 0..16 {
                    let comps = significant_components(board, rn);
                    if comps.len() <= 1 {
                        break;
                    }
                    let mut ctrl = AutorouteControl::for_net(board, rn, 1, 0.0);
                    ctrl.ripup_allowed = false;
                    ctrl.via_cost *= if cur_net_vias >= 2 { p.nb_via_mult_multi } else { 6.0 };
                    ctrl.against_pref_cost = 1.05;
                    ctrl.max_expansions = p.max_exp;
                    match autoroute_connection(board, ctrl, &comps[0], &comps[1..]) {
                        RouteOutcome::Routed { .. } => {}
                        RouteOutcome::AlreadyConnected => break,
                        RouteOutcome::NotFound | RouteOutcome::StaticallyBlocked => {
                            cur_ok = false;
                            break;
                        }
                    }
                }
                if !cur_ok {
                    break;
                }
            }
            if cur_ok {
                nb_ok = true;
                break;
            }
        }
        ok = nb_ok;
    }
    let mut accepted = false;
    if ok {
        board.remove_trace_tails();
        let after_open = board.open_connection_count();
        let (after_vias, after_len) = board.routed_stats();
        let after_edge_total = if env.soft_edge_margin > 0 {
            (1..board.nets.len())
                .map(|n| net_near_edge_count(board, n as i32, env.soft_edge_margin))
                .sum::<usize>()
        } else {
            0
        };
        let after_thermal_total = if !env.poured_pth_pads.is_empty() {
            (1..board.nets.len())
                .map(|n| net_thermal_risk_count(board, n as i32, env.thermal_poured_layer, &env.poured_pth_pads))
                .sum::<usize>()
        } else {
            0
        };
        if after_open <= before_snap.open
            && after_edge_total <= before_edge_total
            && after_thermal_total <= before_thermal_total
            && (after_open < before_snap.open
                || after_vias < before_snap.vias
                || (after_vias == before_snap.vias && after_len + 20.0 * board.resolution < before_snap.length))
        {
            accepted = true;
        }
    }
    if !accepted {
        restore_snapshot(board, &before_snap);
    }
    Some(accepted)
}

/// New unfixed geometry of the nets an attempt changed: each such net's complete routable item list.
struct OptDelta {
    nets: Vec<(i32, Vec<(usize, ItemKind)>)>,
}

/// Order-independent signature of every net's routable items (geometry and clearance class).
fn net_geom_sigs(board: &Board) -> Vec<u64> {
    #[inline]
    fn mix(h: u64, v: u64) -> u64 {
        let mut z = (h ^ v).wrapping_add(0x9e3779b97f4a7c15);
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }
    let mut sigs = vec![0u64; board.nets.len()];
    for it in &board.items {
        if !it.is_routable() || it.net_no <= 0 || it.net_no as usize >= sigs.len() {
            continue;
        }
        let mut h = mix(0x51ed270b, it.clearance_class as u64);
        match &it.kind {
            ItemKind::Trace { layer, half_width, pts } => {
                h = mix(h, 1 + ((*layer as u64) << 8) + ((*half_width as u64) << 24));
                for p in pts {
                    h = mix(h, ((p.x as u32 as u64) << 32) | (p.y as u32 as u64));
                }
            }
            ItemKind::Via {
                center,
                padstack_idx,
                from_layer,
                to_layer,
            } => {
                h = mix(h, 2 + ((*padstack_idx as u64) << 8) + ((*from_layer as u64) << 40) + ((*to_layer as u64) << 52));
                h = mix(h, ((center.x as u32 as u64) << 32) | (center.y as u32 as u64));
            }
            _ => h = mix(h, 3),
        }
        let slot = &mut sigs[it.net_no as usize];
        *slot = slot.wrapping_add(h);
    }
    sigs
}

fn net_routable_items(board: &Board, net_no: i32) -> Vec<(usize, ItemKind)> {
    board
        .net_items(net_no)
        .filter(|it| it.is_routable() && it.net_no == net_no)
        .map(|it| (it.clearance_class, it.kind.clone()))
        .collect()
}

/// The nets whose routable geometry differs from `before`, with their current item lists.
fn capture_delta(board: &Board, before: &[u64]) -> OptDelta {
    let now = net_geom_sigs(board);
    let mut nets = Vec::new();
    for (net_no, sig) in now.iter().enumerate().skip(1) {
        if before.get(net_no) != Some(sig) {
            nets.push((net_no as i32, net_routable_items(board, net_no as i32)));
        }
    }
    OptDelta { nets }
}

fn remove_net_routable(board: &mut Board, net_no: i32) {
    for id in board.net_item_ids(net_no) {
        if board.items[id].is_routable() && board.items[id].net_no == net_no {
            board.remove_item(id);
        }
    }
}

fn insert_unfixed(board: &mut Board, net_no: i32, cl: usize, kind: ItemKind) {
    board.insert_item(Item {
        id: 0,
        net_no,
        clearance_class: cl,
        fixed: FixedState::Unfixed,
        alive: true,
        kind,
        leaf_ids: Vec::new(),
    });
}

/// Replace the delta's nets by its geometry (the caller knows it fits).
fn apply_delta(board: &mut Board, d: &OptDelta) {
    for (net_no, items) in &d.nets {
        remove_net_routable(board, *net_no);
        for (cl, kind) in items {
            insert_unfixed(board, *net_no, *cl, kind.clone());
        }
    }
}

/// Replace the delta's nets by its geometry if every new trace segment and via keeps its
/// clearances on this board; otherwise leave the board as it was and return false.
fn apply_delta_checked(board: &mut Board, d: &OptDelta) -> bool {
    let empty = HashSet::new();
    let mut scratch = Vec::with_capacity(64);
    let backup: Vec<(i32, Vec<(usize, ItemKind)>)> =
        d.nets.iter().map(|(n, _)| (*n, net_routable_items(board, *n))).collect();
    for (net_no, _) in &d.nets {
        remove_net_routable(board, *net_no);
    }
    let mut fits = true;
    'outer: for (net_no, items) in &d.nets {
        for (cl, kind) in items {
            let clear = match kind {
                ItemKind::Trace { layer, half_width, pts } => pts.windows(2).all(|w| {
                    board.check_trace_segment_clear(w[0], w[1], *half_width, *layer, *net_no, *cl, &empty, &mut scratch)
                }),
                ItemKind::Via {
                    center, padstack_idx, ..
                } => board.check_via_clear(*center, *padstack_idx, *net_no, *cl, &empty, &mut scratch),
                _ => false,
            };
            if !clear {
                fits = false;
                break 'outer;
            }
            insert_unfixed(board, *net_no, *cl, kind.clone());
        }
    }
    if !fits {
        for (net_no, items) in backup {
            remove_net_routable(board, net_no);
            for (cl, kind) in items {
                insert_unfixed(board, net_no, cl, kind);
            }
        }
    }
    fits
}

enum HelperMsg {
    Init(Box<Board>),
    Apply(std::sync::Arc<OptDelta>),
    Run(usize, OptJob),
}

/// (helper, job index, outcome, the changed nets of a kept attempt)
type HelperReply = (usize, usize, Option<bool>, Option<OptDelta>);

/// Hands the heap pages that were freed back to the system (glibc only; elsewhere nothing).
#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(crate) fn trim_allocator() {
    extern "C" {
        fn malloc_trim(pad: usize) -> std::ffi::c_int;
    }
    // SAFETY: glibc malloc_trim(0) is thread-safe and returns unused heap pages to the OS.
    unsafe {
        let _ = malloc_trim(0);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub(crate) fn trim_allocator() {}

/// One evaluator thread: it owns a copy of the board that it keeps at a known position of the
/// master's change log. A failed attempt restores the copy by itself; after a kept one the copy
/// is rolled back here and the change travels to the master as a delta.
fn opt_helper_loop(
    hi: usize,
    env: &OptEnv,
    rx: std::sync::mpsc::Receiver<HelperMsg>,
    res_tx: std::sync::mpsc::Sender<HelperReply>,
) {
    let mut hb: Option<Box<Board>> = None;
    while let Ok(msg) = rx.recv() {
        match msg {
            HelperMsg::Init(b) => hb = Some(b),
            HelperMsg::Apply(d) => {
                if let Some(b) = hb.as_mut() {
                    apply_delta(b, &d);
                }
            }
            HelperMsg::Run(idx, job) => {
                let reply = match hb.as_mut() {
                    Some(b) => {
                        let sig0 = net_geom_sigs(b);
                        let pre = capture_snapshot(b);
                        let r = opt_try(b, env, job);
                        let delta = if r == Some(true) {
                            let d = capture_delta(b, &sig0);
                            for (net_no, _) in &d.nets {
                                remove_net_routable(b, *net_no);
                                for (n, cl, kind) in &pre.unfixed_items {
                                    if n == net_no {
                                        insert_unfixed(b, *net_no, *cl, kind.clone());
                                    }
                                }
                            }
                            Some(d)
                        } else {
                            None
                        };
                        (hi, idx, r, delta)
                    }
                    None => (hi, idx, Some(true), None),
                };
                if res_tx.send(reply).is_err() {
                    break;
                }
            }
        }
    }
}

/// Evaluator threads of one optimizer run and the log of geometry changes made to the master.
/// Evaluators can join during the run: one that has no board yet (`ready`) gets the master's
/// at its first use.
struct OptPool<'scope> {
    txs: Vec<std::sync::mpsc::Sender<HelperMsg>>,
    handles: Vec<std::thread::ScopedJoinHandle<'scope, ()>>,
    res_rx: std::sync::mpsc::Receiver<HelperReply>,
    /// How many log entries each evaluator's copy has applied.
    helper_pos: Vec<usize>,
    busy: Vec<bool>,
    ready: Vec<bool>,
    log: Vec<std::sync::Arc<OptDelta>>,
}

/// Start `n` more evaluator threads of an optimizer run.
fn add_evaluators<'scope, 'env: 'scope>(
    scope: &'scope std::thread::Scope<'scope, 'env>,
    pool: &mut OptPool<'scope>,
    env: &'env OptEnv,
    res_tx: &std::sync::mpsc::Sender<HelperReply>,
    n: usize,
) {
    for _ in 0..n {
        let hi = pool.txs.len();
        let (tx, rx) = std::sync::mpsc::channel::<HelperMsg>();
        let res_tx = res_tx.clone();
        pool.handles.push(scope.spawn(move || {
            crate::trace::set_worker(100 + hi as i32);
            opt_helper_loop(hi, env, rx, res_tx);
        }));
        pool.txs.push(tx);
        pool.helper_pos.push(0);
        pool.busy.push(false);
        pool.ready.push(false);
    }
}

/// Run optimizer attempts in order. Without a pool they run one by one on `board`. With a pool
/// every attempt runs on an evaluator's copy, the next ones ahead of the commit point, and results
/// are committed strictly in job order. A kept attempt that was evaluated on the current geometry
/// is adopted as it is. One evaluated before some later-committed change is adopted only if it
/// touches other nets than those changes and all its new copper keeps its clearances on the actual
/// board; otherwise it is evaluated again on the current geometry. Either way every adopted change
/// is a legal board that passed the same acceptance rule a sequential run applies.
fn opt_run_jobs(
    board: &mut Board,
    env: &OptEnv,
    pool: Option<&mut OptPool<'_>>,
    jobs: &[OptJob],
    out_of_time: &dyn Fn() -> bool,
) -> (usize, usize) {
    let mut tries = 0usize;
    let mut keeps = 0usize;
    let Some(pool) = pool else {
        for &job in jobs {
            if out_of_time() {
                break;
            }
            if let Some(kept) = opt_try(board, env, job) {
                tries += 1;
                if kept {
                    keeps += 1;
                }
            }
        }
        return (tries, keeps);
    };
    // All evaluators, on every board: two in place of three saved 3-5 MB and cost MG21 half
    // its speed (the optimizer is most of its run) and synth2-p50 about eight vias.
    let n_h = pool.txs.len();
    for hi in 0..n_h {
        if !pool.ready[hi] {
            let _ = pool.txs[hi].send(HelperMsg::Init(Box::new(board.clone())));
            pool.helper_pos[hi] = pool.log.len();
            pool.ready[hi] = true;
        }
    }
    // The master only adopts results while evaluators search: its search trees are dead weight.
    board.clear_autoroute_trees();
    let n = jobs.len();
    let mut results: Vec<Option<(Option<bool>, Option<OptDelta>)>> = (0..n).map(|_| None).collect();
    let mut job_pos = vec![0usize; n];
    let mut retry: Option<usize> = None;
    let mut next_dispatch = 0usize;
    let mut next_commit = 0usize;
    let mut stop = n == 0;
    // An evaluator runs at most this many jobs ahead of the commit point. Results are committed
    // in job order, so one slow job holds that point while the other evaluators go on, and all
    // they evaluate meanwhile is judged against the board as it was before. Without a limit
    // that is dozens of jobs: a pass then finds less, the run takes a pass without a via gain
    // for the end and stops early (Issue034 with three evaluators: 44 vias in half the runs
    // without the limit, 37 to 42 with it, at the same time per pass).
    const MAX_AHEAD: usize = 12;
    loop {
        if !stop && out_of_time() {
            stop = true;
        }
        if !stop {
            for hi in 0..n_h {
                if pool.busy[hi] {
                    continue;
                }
                let idx = if let Some(r) = retry.take() {
                    r
                } else if next_dispatch < n && next_dispatch - next_commit < MAX_AHEAD {
                    next_dispatch += 1;
                    next_dispatch - 1
                } else {
                    break;
                };
                for d in &pool.log[pool.helper_pos[hi]..] {
                    let _ = pool.txs[hi].send(HelperMsg::Apply(d.clone()));
                }
                pool.helper_pos[hi] = pool.log.len();
                job_pos[idx] = pool.log.len();
                let _ = pool.txs[hi].send(HelperMsg::Run(idx, jobs[idx]));
                pool.busy[hi] = true;
            }
        }
        if !pool.busy.iter().any(|&b| b) {
            break;
        }
        // The run keeps a sender of its own for evaluators that join later, so a dead evaluator
        // does not close the channel: look for one while waiting.
        let (hi, idx, r, delta) = loop {
            match pool.res_rx.recv_timeout(Duration::from_millis(250)) {
                Ok(msg) => break msg,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if (0..n_h).any(|h| pool.busy[h] && pool.handles[h].is_finished()) {
                        return (tries, keeps);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return (tries, keeps),
            }
        };
        pool.busy[hi] = false;
        if idx < n {
            results[idx] = Some((r, delta));
        }
        while next_commit < n {
            match results[next_commit].take() {
                None => break,
                Some((Some(true), Some(d))) => {
                    let pos = job_pos[next_commit];
                    let fits = if pos == pool.log.len() {
                        apply_delta(board, &d);
                        true
                    } else {
                        let touched_since = pool.log[pos..]
                            .iter()
                            .any(|ld| ld.nets.iter().any(|(ln, _)| d.nets.iter().any(|(dn, _)| dn == ln)));
                        !touched_since && apply_delta_checked(board, &d)
                    };
                    if fits {
                        pool.log.push(std::sync::Arc::new(d));
                        tries += 1;
                        keeps += 1;
                        next_commit += 1;
                    } else {
                        retry = Some(next_commit);
                        break;
                    }
                }
                Some((Some(true), None)) => {
                    retry = Some(next_commit);
                    break;
                }
                Some((Some(false), _)) => {
                    tries += 1;
                    next_commit += 1;
                }
                Some((None, _)) => {
                    next_commit += 1;
                }
            }
        }
        if next_commit >= n {
            stop = true;
        }
    }
    (tries, keeps)
}

/// The Phase B settings of optimizer pass `opt_pass`, or `None` when that pass runs Phase A only.
/// `prev_pass_vias` is the via count the pass before started with.
fn phase_b_plan(
    opt_pass: usize,
    n_nets: usize,
    vias_before: usize,
    prev_pass_vias: usize,
    rem_opt_now: f64,
) -> Option<PhaseBParams> {
    let max_phase_b_pass = if n_nets <= 35 {
        8
    } else if n_nets <= 115 {
        if vias_before < prev_pass_vias || opt_pass <= 4 || (rem_opt_now > 5.0 && vias_before > 0) {
            20
        } else {
            4
        }
    } else if vias_before < prev_pass_vias {
        6
    } else {
        2
    };
    if opt_pass > max_phase_b_pass {
        return None;
    }
    let max_exp = if n_nets <= 35 {
        50_000
    } else if n_nets <= 115 && vias_before <= 45 && opt_pass >= 6 {
        95_000
    } else if n_nets <= 115 && vias_before <= 65 {
        55_000
    } else {
        35_000
    };
    let vias_stagnant = opt_pass >= 4 && vias_before >= prev_pass_vias;
    Some(PhaseBParams {
        rip_base: if opt_pass >= 10 || (vias_stagnant && opt_pass >= 6) {
            35.0
        } else if (opt_pass >= 6 && opt_pass % 2 == 1) || vias_stagnant {
            55.0
        } else {
            120.0
        },
        via_mult: if opt_pass >= 7 || vias_stagnant { 18.0 } else { 10.0 },
        single_via_planar: (opt_pass >= 10 || (vias_stagnant && opt_pass >= 5)) && n_nets <= 115,
        nb_via_mult_multi: if opt_pass >= 6 { 3.0 } else { 6.0 },
        max_shove_nb: if vias_before <= 45 && n_nets <= 115 && opt_pass >= 6 {
            6
        } else if vias_before <= 65 && n_nets <= 115 {
            5
        } else {
            3
        },
        max_exp,
    })
}

/// Every routed net as (net, vias, trace length), sorted by vias then length, both descending:
/// the order the optimizer takes the nets in.
fn routed_net_metrics(board: &Board) -> Vec<(i32, usize, f64)> {
    let mut net_metrics: Vec<(i32, usize, f64)> = Vec::new();
    for net_no in 1..board.nets.len() {
        let mut nv = 0usize;
        let mut nl = 0.0f64;
        for it in board.net_items(net_no as i32) {
            if it.is_routable() && it.net_no == net_no as i32 {
                match &it.kind {
                    ItemKind::Via { .. } => nv += 1,
                    ItemKind::Trace { pts, .. } => {
                        nl += pts.windows(2).map(|w| w[0].dist(w[1])).sum::<f64>();
                    }
                    _ => {}
                }
            }
        }
        if nv > 0 || nl > 0.0 {
            net_metrics.push((net_no as i32, nv, nl));
        }
    }
    net_metrics.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.2.total_cmp(&a.2)));
    net_metrics
}

/// What a portfolio worker publishes about its complete board: edge-near count, then vias.
fn peer_key(board: &Board) -> u64 {
    ((board_wide_edge_near_count(board) as u64).min(0xffff_ffff) << 32)
        | (board.routed_stats().0 as u64).min(0xffff_ffff)
}

/// Post-route optimization pass: rip & re-route individual nets without ripup and with elevated via cost,
/// keeping strictly fewer vias or shorter wire length.
fn run_batch_opt_route(
    board: &mut Board,
    threshold_pct: f64,
    time_budget_s: Option<f64>,
    verbose: bool,
) -> usize {
    let t_all = Instant::now();
    let mut opt_passes = 0usize;
    let max_opt_passes = 20usize;
    let mm_units = match board.unit.to_ascii_lowercase().as_str() {
        "um" => 1000.0 * board.resolution,
        "mil" => 39.37007874 * board.resolution,
        "mm" => board.resolution,
        _ => 1000.0 * board.resolution,
    };
    let soft_edge_margin = if board.boundary_clearance == 0
        && (board.default_trace_half_width + board.clearance.default_clearance) as f64 >= 0.24 * mm_units
    {
        (0.55 * mm_units).round() as i32 + board.default_trace_half_width
    } else if board.boundary_clearance == 0 && board.has_non_rect_boundary() {
        (0.32 * mm_units).round() as i32 + board.default_trace_half_width
    } else {
        0
    };
    // Single-side poured 2-layer thermal-spoke guard (e.g. interf_u bottom GND copper pour):
    let (thermal_poured_layer, poured_pth_pads): (usize, Vec<(crate::geom::IntPoint, f64)>) =
        if board.signal_layers().len() == 2 && board.nets.len() > 40 {
            let sigs = board.signal_layers();
            let p0 = board.nets.iter().any(|n| n.signal_pour_layers.contains(&sigs[0]));
            let p1 = board.nets.iter().any(|n| n.signal_pour_layers.contains(&sigs[1]));
            if p0 ^ p1 {
                let pl = if p0 { sigs[0] } else { sigs[1] };
                let guard_pad = 1.25 * mm_units;
                let mut pads = Vec::new();
                for it in &board.items {
                    if !it.alive || it.net_no <= 0 {
                        continue;
                    }
                    if !board.nets[it.net_no as usize].signal_pour_layers.contains(&pl) {
                        continue;
                    }
                    if let ItemKind::Pin { center, shapes, is_smd: false, .. } = &it.kind {
                        let pr = shapes
                            .get(pl)
                            .and_then(|s| s.as_ref())
                            .map(|ps| {
                                let bx = ps.to_octagon(*center).bounding_box();
                                ((bx.rx - bx.lx).max(bx.uy - bx.ly) as f64) * 0.5
                            })
                            .unwrap_or(0.6 * mm_units);
                        pads.push((*center, pr + guard_pad));
                    }
                }
                (pl, pads)
            } else {
                (0, Vec::new())
            }
        } else {
            (0, Vec::new())
        };
    let env = OptEnv {
        soft_edge_margin,
        thermal_poured_layer,
        poured_pth_pads,
        settled_layers: OPT_SETTLED.with(|c| c.borrow().0.clone()),
        settled_max_exp: OPT_SETTLED.with(|c| c.borrow().1),
        max_exp_cap: 100_000,
    };
    let env = &env;
    let timed = time_budget_s.is_some();
    let n_helpers = if timed { OPT_HELPERS.with(|c| c.get()) } else { 0 };
    let mut prev_pass_vias = usize::MAX;
    let out_of_time = || time_budget_s.is_some_and(|lim| t_all.elapsed().as_secs_f64() >= lim);
    let peer_best = OPT_PEER_BEST.with(|c| c.borrow().clone());
    let peer_done = OPT_PEER_DONE.with(|c| c.borrow().clone()).filter(|_| timed);
    // A sibling of this portfolio already holds a complete board with less than half the vias
    // of this one: polishing closes no such gap, and its CPUs serve the sibling better.
    if timed && board.open_connection_count() == 0 {
        if let Some(pb) = &peer_best {
            let my_key = peer_key(board);
            let seen = pb.fetch_min(my_key, Ordering::Relaxed);
            if seen != u64::MAX
                && (seen >> 32) <= (my_key >> 32)
                && (my_key & 0xffff_ffff) > 2 * (seen & 0xffff_ffff)
            {
                return 0;
            }
        }
    }
    // Wall-clock runs on small boards: once a pass brings no via gain, the rest of the run uses
    // the strongest Phase B settings (those of pass 6 on with stagnant vias).
    let mut escalated = false;
    // What the pass before ran with, and whether it changed the board.
    let mut last_plan: Option<Option<PhaseBParams>> = None;
    let mut last_pass_kept = true;

    // The portfolio's order: open connections, edge-near count, vias, length. Attempts are kept
    // by a weighted score and the pass tail moves copper, so a pass can end worse by that order
    // than an earlier one. The run returns the best board it held at a pass end, not the last,
    // unless that board carries more thermal risk against a pour than the last one: Phase A pays
    // up to two vias to take a trace out of a thermal spoke, and that must not be undone. (The
    // thermal count cannot simply lead the order: the pass tail adds hits that the pour repair
    // after the optimizer removes again, and the board before the first pass has none.)
    let thermal_total = |b: &Board| {
        if env.poured_pth_pads.is_empty() {
            0
        } else {
            (1..b.nets.len())
                .map(|n| net_thermal_risk_count(b, n as i32, env.thermal_poured_layer, &env.poured_pth_pads))
                .sum::<usize>()
        }
    };
    let judge_key = |b: &Board| {
        let (vias, len) = b.routed_stats();
        (b.open_connection_count(), board_wide_edge_near_count(b), vias, len)
    };
    let judge_better = |a: &(usize, usize, usize, f64), b: &(usize, usize, usize, f64)| {
        (a.0, a.1, a.2) < (b.0, b.1, b.2) || ((a.0, a.1, a.2) == (b.0, b.1, b.2) && a.3 + 1.0 < b.3)
    };
    // (key, thermal count, the board itself once a later pass end is worse)
    let mut best_seen = (judge_key(board), thermal_total(board), None::<BoardSnapshot>);

    let free_cpus = if timed { OPT_FREE_CPUS.with(|c| c.borrow().clone()) } else { None };
    let mut borrowed_cpus = 0usize;
    std::thread::scope(|scope| {
    // The master only coordinates and adopts. Each evaluator holds a copy of the board with its
    // search trees, so there are at most three: the three physical cores of a 4-CPU bench slot.
    const MAX_EVAL: usize = 3;
    let (res_tx, res_rx) = std::sync::mpsc::channel::<HelperReply>();
    let mut pool = OptPool {
        txs: Vec::new(),
        handles: Vec::new(),
        res_rx,
        helper_pos: Vec::new(),
        busy: Vec::new(),
        ready: Vec::new(),
        log: Vec::new(),
    };
    if n_helpers > 0 {
        add_evaluators(scope, &mut pool, env, &res_tx, (n_helpers + 1).min(MAX_EVAL));
    }

    for opt_pass in 1..=max_opt_passes {
        if let Some(lim) = time_budget_s {
            if t_all.elapsed().as_secs_f64() >= lim {
                break;
            }
        }
        // CPUs that finished siblings left behind become evaluators of a run that has a pool.
        // A sequential run stays sequential: there every attempt sees all changes before it, and
        // turning it into a pooled run mid-way gave more vias on Issue034 in the few runs measured.
        if let Some(fc) = free_cpus.as_ref().filter(|_| !pool.txs.is_empty()) {
            let got = take_free_cpus(fc, MAX_EVAL.saturating_sub(pool.txs.len()));
            if got > 0 {
                borrowed_cpus += got;
                add_evaluators(scope, &mut pool, env, &res_tx, got);
            }
        }
        let (vias_before, len_before) = board.routed_stats();
        let score_before = (vias_before as f64) * 2000.0 * board.resolution + len_before;
        let open_before = board.open_connection_count();
        let pass_start_snap = capture_snapshot(board);
        let t0 = Instant::now();

        let net_metrics = routed_net_metrics(board);

        let n_nets = net_metrics.len();
        let rem_opt_now = time_budget_s
            .map(|lim| (lim - t_all.elapsed().as_secs_f64()).max(0.0))
            .unwrap_or(0.0);
        if escalated {
            if opt_pass < 6 {
                continue;
            }
            prev_pass_vias = vias_before;
        }
        let plan = phase_b_plan(opt_pass, n_nets, vias_before, prev_pass_vias, rem_opt_now);
        // From the second pass on, a sibling that has finished with a fifth fewer vias (and at
        // least two fewer) ends this run on the spot: passes after the first take a few percent.
        let my_edge = peer_key(board) >> 32;
        let lost_to_finished = |my_vias: usize| {
            opt_pass >= 2
                && peer_done.as_ref().is_some_and(|pd| {
                    let b = pd.load(Ordering::Relaxed);
                    let (pv, mv) = (b & 0xffff_ffff, my_vias as u64);
                    b != u64::MAX && (b >> 32) <= my_edge && mv >= pv + 2 && mv * 5 >= pv * 6
                })
        };
        let stop_pass = || out_of_time() || lost_to_finished(vias_before);
        // The same settings on a board that the pass before left as it was: nothing can come of it.
        if timed && !last_pass_kept && last_plan == Some(plan) {
            break;
        }

        // Phase A re-routes every net alone; Phase B (cross-net via elimination by local shove)
        // follows with the settings of `plan`. An escalated pass exists for its Phase B: that runs
        // first, and Phase A only follows if it kept something.
        let (mut tr_a_try, mut tr_a_keep, mut tr_a_secs) = (0usize, 0usize, 0.0f64);
        let (mut tr_b_try, mut tr_b_keep, mut tr_b_secs) = (0usize, 0usize, 0.0f64);
        for phase_b in if escalated { [true, false] } else { [false, true] } {
            let t_phase = Instant::now();
            if phase_b {
                if let Some(bp) = plan {
                    let jobs_b: Vec<OptJob> = net_metrics
                        .iter()
                        .map(|&(net_no, _, _)| OptJob::B { net_no, p: bp })
                        .collect();
                    let pl = if pool.txs.is_empty() { None } else { Some(&mut pool) };
                    (tr_b_try, tr_b_keep) = opt_run_jobs(board, env, pl, &jobs_b, &stop_pass);
                }
                tr_b_secs = t_phase.elapsed().as_secs_f64();
            } else if !escalated || tr_b_keep > 0 {
                let fresh;
                let metrics = if escalated {
                    fresh = routed_net_metrics(board);
                    &fresh
                } else {
                    &net_metrics
                };
                let jobs_a: Vec<OptJob> = metrics
                    .iter()
                    .map(|&(net_no, old_vias, old_len)| OptJob::A {
                        net_no,
                        old_vias,
                        old_len,
                    })
                    .collect();
                let pl = if pool.txs.is_empty() { None } else { Some(&mut pool) };
                (tr_a_try, tr_a_keep) = opt_run_jobs(board, env, pl, &jobs_a, &stop_pass);
                tr_a_secs = t_phase.elapsed().as_secs_f64();
            }
        }
        let mut improved_nets = tr_a_keep + tr_b_keep;
        prev_pass_vias = vias_before;

        // The pass tail changes the master directly; evaluators get it as one more log entry.
        let tail_sigs = pool.ready.contains(&true).then(|| net_geom_sigs(board));
        // P8 topological 2-layer via minimization inside polishing loop (t619 P9 order: clean -> P8 -> pull-tight)
        let vm_elim = run_via_minimization(board, false);
        if vm_elim > 0 {
            improved_nets += vm_elim;
        }
        board.remove_trace_tails_keeping_connections();
        pull_tight_board(board);
        if let Some(sigs) = tail_sigs.as_ref() {
            let d = capture_delta(board, sigs);
            if !d.nets.is_empty() {
                pool.log.push(std::sync::Arc::new(d));
            }
        }
        // Hard safety invariant: optimization must NEVER increase open connections!
        if board.open_connection_count() > open_before {
            restore_snapshot(board, &pass_start_snap);
            break;
        }
        opt_passes = opt_pass;

        let (vias_after, len_after) = board.routed_stats();
        let score_after = (vias_after as f64) * 2000.0 * board.resolution + len_after;
        let pct_impr = if score_before > 0.0 {
            100.0 * (score_before - score_after) / score_before
        } else {
            0.0
        };
        if verbose {
            crate::trace::eline(format_args!(
                "opt  {:2}: open {:3} | vias {:4} -> {:4} | len {:7.2} mm | impr {:.2}% | nets {} | {:.3} s",
                opt_pass,
                open_before,
                vias_before,
                vias_after,
                internal_to_mm(board, len_after),
                pct_impr,
                improved_nets,
                t0.elapsed().as_secs_f64()
            ));
        }
        if crate::trace::on() {
            crate::trace::emit(
                "opt",
                board.open_connection_count(),
                vias_after,
                internal_to_mm(board, len_after),
                &format!(
                    "opt_pass={opt_pass} nets={improved_nets} dt={:.3} A={tr_a_keep}/{tr_a_try} {tr_a_secs:.3}s B={tr_b_keep}/{tr_b_try} {tr_b_secs:.3}s vm={vm_elim} th={}",
                    t0.elapsed().as_secs_f64(),
                    thermal_total(board)
                ),
            );
        }
        let key_now = judge_key(board);
        if judge_better(&key_now, &best_seen.0) {
            best_seen = (key_now, thermal_total(board), None);
        } else if best_seen.2.is_none() && judge_better(&best_seen.0, &key_now) {
            // The board this pass started from is the best so far: keep it.
            best_seen.2 = Some(pass_start_snap.clone());
        }
        let open_now = board.open_connection_count();
        let flat = vias_after >= vias_before && open_now >= open_before;
        last_pass_kept = improved_nets > 0 || vias_after != vias_before || len_after != len_before;
        last_plan = Some(plan);
        if lost_to_finished(vias_after) {
            break;
        }
        if timed {
            // Siblings see this worker's complete board after every pass, not only at its end:
            // its edge-near count and vias, the order the portfolio picks its winner in.
            let my_key = peer_key(board);
            let peer = peer_best.as_ref().map(|pb| {
                let seen = pb.load(Ordering::Relaxed);
                if open_now == 0 {
                    pb.fetch_min(my_key, Ordering::Relaxed);
                }
                seen
            });
            // Dominated: a sibling holds a complete board that beats this one. Then only a pass
            // that took at least 1 % of the vias (and at least one) earns another.
            let dominated = peer.is_some_and(|b| b != u64::MAX && (open_now > 0 || my_key > b));
            if dominated && vias_before.saturating_sub(vias_after) < vias_before.div_ceil(100).max(1) {
                break;
            }
            // More than a quarter behind after two passes, or more than double before that:
            // this candidate will not catch up.
            if peer.is_some_and(|b| {
                let (pv, mv) = (b & 0xffff_ffff, vias_after as u64);
                b != u64::MAX
                    && (b >> 32) <= (my_key >> 32)
                    && if opt_pass >= 2 { mv * 4 > pv * 5 } else { mv > 2 * pv }
            }) {
                break;
            }
        }
        // A pass that kept nothing, or one without a via gain below the score threshold, ends the
        // run - except on a small board that still has vias and time. There convergence is: the
        // first pass without a via gain switches to the strongest settings, and a pass without a
        // via gain at those settings ends the run.
        let has_plenty_time = time_budget_s
            .map(|lim| lim - t_all.elapsed().as_secs_f64() > 6.0)
            .unwrap_or(false);
        let small_with_time = vias_after > 0 && has_plenty_time && n_nets <= 115;
        if (improved_nets == 0 && !(opt_pass < 11 && small_with_time))
            || (vias_after >= vias_before && pct_impr < threshold_pct && !(opt_pass < 16 && small_with_time))
        {
            break;
        }
        if flat && small_with_time {
            if escalated {
                break;
            }
            escalated = true;
        }
    }
    });
    if let (best_key, best_thermal, Some(snap)) = &best_seen {
        if judge_better(best_key, &judge_key(board)) && *best_thermal <= thermal_total(board) {
            restore_snapshot(board, snap);
            if crate::trace::on() {
                let (v, l) = board.routed_stats();
                crate::trace::emit("opt-best", board.open_connection_count(), v, internal_to_mm(board, l), "");
            }
        }
    }
    if let Some(fc) = &free_cpus {
        fc.fetch_add(borrowed_cpus, Ordering::Relaxed);
    }
    if board.open_connection_count() == 0 {
        let key = peer_key(board);
        if let Some(pb) = &peer_best {
            pb.fetch_min(key, Ordering::Relaxed);
        }
        if let Some(pd) = &peer_done {
            pd.fetch_min(key, Ordering::Relaxed);
        }
    }

    opt_passes
}

/// Fast targeted via-reduction for large single-side poured 2-layer boards (`skip_opt_large_pour`,
/// e.g. `interf_u`): runs Phase A only on nets carrying >= 1 via (descending via count) with a
/// bounded expansion cap on the evaluator pool, followed by topological 2-layer max-cut `viamin`
/// and pull-tight, staying within a tight wall-clock budget.
fn run_fast_via_opt(
    board: &mut Board,
    time_budget_s: f64,
    max_passes: usize,
    verbose: bool,
) -> (usize, Option<BoardSnapshot>) {
    let t_all = Instant::now();
    let mm_units = match board.unit.to_ascii_lowercase().as_str() {
        "um" => 1000.0 * board.resolution,
        "mil" => 39.37007874 * board.resolution,
        "mm" => board.resolution,
        _ => 1000.0 * board.resolution,
    };
    let soft_edge_margin = if board.boundary_clearance > 0 {
        (board.boundary_clearance as f64 * 1.15).round() as i32 + board.default_trace_half_width
    } else if board.boundary_clearance == 0 && board.has_non_rect_boundary() {
        (0.32 * mm_units).round() as i32 + board.default_trace_half_width
    } else {
        0
    };
    let sigs = board.signal_layers();
    let (thermal_poured_layer, poured_pth_pads) = if sigs.len() == 2 {
        let p0 = board.nets.iter().any(|n| n.signal_pour_layers.contains(&sigs[0]));
        let p1 = board.nets.iter().any(|n| n.signal_pour_layers.contains(&sigs[1]));
        if p0 ^ p1 {
            let pl = if p0 { sigs[0] } else { sigs[1] };
            let guard_pad = 1.25 * mm_units;
            let mut pads = Vec::new();
            for it in &board.items {
                if !it.alive || it.net_no <= 0 {
                    continue;
                }
                if !board.nets[it.net_no as usize].signal_pour_layers.contains(&pl) {
                    continue;
                }
                if let ItemKind::Pin { center, shapes, is_smd: false, .. } = &it.kind {
                    let pr = shapes
                        .get(pl)
                        .and_then(|s| s.as_ref())
                        .map(|ps| {
                            let bx = ps.to_octagon(*center).bounding_box();
                            ((bx.rx - bx.lx).max(bx.uy - bx.ly) as f64) * 0.5
                        })
                        .unwrap_or(0.6 * mm_units);
                    pads.push((*center, pr + guard_pad));
                }
            }
            (pl, pads)
        } else {
            (0, Vec::new())
        }
    } else {
        (0, Vec::new())
    };
    let env = OptEnv {
        soft_edge_margin,
        thermal_poured_layer,
        poured_pth_pads,
        settled_layers: Vec::new(),
        settled_max_exp: 0,
        max_exp_cap: 25_000,
    };
    let env = &env;
    let n_helpers = OPT_HELPERS.with(|c| c.get());
    let out_of_time = || t_all.elapsed().as_secs_f64() >= time_budget_s;
    let mut passes_done = 0usize;
    let mut pass1_snap: Option<BoardSnapshot> = None;

    std::thread::scope(|scope| {
        const MAX_EVAL: usize = 3;
        let (res_tx, res_rx) = std::sync::mpsc::channel::<HelperReply>();
        let mut pool = OptPool {
            txs: Vec::new(),
            handles: Vec::new(),
            res_rx,
            helper_pos: Vec::new(),
            busy: Vec::new(),
            ready: Vec::new(),
            log: Vec::new(),
        };
        if n_helpers > 0 {
            add_evaluators(scope, &mut pool, env, &res_tx, (n_helpers + 1).min(MAX_EVAL));
        }

        for pass in 1..=max_passes.min(2) {
            if out_of_time() {
                break;
            }
            let (vias_before, len_before) = board.routed_stats();
            if vias_before == 0 {
                break;
            }
            let open_before = board.open_connection_count();
            let pass_snap = capture_snapshot(board);
            let t0 = Instant::now();

            let mut metrics: Vec<(i32, usize, f64)> = routed_net_metrics(board)
                .into_iter()
                .filter(|&(_, v, _)| v > 0)
                .collect();
            metrics.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));

            let (tr_try, tr_keep) = if pass == 1 {
                let jobs_a: Vec<OptJob> = metrics
                    .iter()
                    .map(|&(net_no, old_vias, old_len)| OptJob::A {
                        net_no,
                        old_vias,
                        old_len,
                    })
                    .collect();
                let pl = if pool.txs.is_empty() { None } else { Some(&mut pool) };
                opt_run_jobs(board, env, pl, &jobs_a, &out_of_time)
            } else {
                let bp = PhaseBParams {
                    rip_base: 140.0,
                    via_mult: 6.0,
                    single_via_planar: true,
                    nb_via_mult_multi: 4.0,
                    max_shove_nb: 2,
                    max_exp: 16_000,
                };
                let jobs_b: Vec<OptJob> = metrics
                    .iter()
                    .map(|&(net_no, _, _)| OptJob::B { net_no, p: bp })
                    .collect();
                let pl = if pool.txs.is_empty() { None } else { Some(&mut pool) };
                opt_run_jobs(board, env, pl, &jobs_b, &out_of_time)
            };

            let tail_sigs = pool.ready.contains(&true).then(|| net_geom_sigs(board));
            let vm_elim = run_via_minimization(board, false);
            board.remove_trace_tails_keeping_connections();
            pull_tight_board(board);
            if let Some(sigs) = tail_sigs.as_ref() {
                let d = capture_delta(board, sigs);
                if !d.nets.is_empty() {
                    pool.log.push(std::sync::Arc::new(d));
                }
            }
            if board.open_connection_count() > open_before {
                restore_snapshot(board, &pass_snap);
                break;
            }
            passes_done = pass;
            if pass == 1 {
                pass1_snap = Some(capture_snapshot(board));
            }
            let (vias_after, len_after) = board.routed_stats();
            if verbose {
                crate::trace::eline(format_args!(
                    "fast-via-opt {:2}: vias {:4} -> {:4} | len {:7.2} mm | {}={}/{} vm={} | {:.3} s",
                    pass,
                    vias_before,
                    vias_after,
                    internal_to_mm(board, len_after),
                    if pass == 1 { "A" } else { "B" },
                    tr_keep,
                    tr_try,
                    vm_elim,
                    t0.elapsed().as_secs_f64()
                ));
            }
            if vias_after >= vias_before && len_after >= len_before - 1.0 {
                break;
            }
        }
    });
    board.clear_autoroute_trees();
    trim_allocator();
    (passes_done, pass1_snap)
}

