// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).

//! Freerouting 1.9.0-style 45-degree expansion-room decomposition, A* maze search,
//! ripup-and-reroute, and exact DRC-checked 45-degree trace/via insertion.

use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};

use crate::board::{Board, FixedState, Item, ItemKind, LeafRef};
use crate::fxhash::{self, FxHashMap, FxHashSet};
use crate::geom::{elbow_45, FloatPoint, IntBox, IntOctagon, IntPoint, SQRT2};

/// Routing parameters for a single net/connection attempt.
#[derive(Debug, Clone)]
pub struct AutorouteControl {
    pub net_no: i32,
    pub cl_class: usize,
    pub trace_hw: i32,
    pub via_ps_idx: usize,
    pub ripup_allowed: bool,
    pub ripup_costs: f64,
    /// Per-net ripup protection multiplier (t619 P4 asymmetric ripup memory):
    /// chronically difficult nets get higher ripup protection so easy nets detour instead of ping-ponging!
    pub net_ripup_mult: Vec<f64>,
    pub vias_allowed: bool,
    pub via_cost: f64,
    pub plane_via_cost: f64,
    pub prefer_horiz: Vec<bool>,
    pub layer_mult: Vec<f64>,
    pub pref_cost: f64,
    pub against_pref_cost: f64,
    pub max_expansions: usize,
    pub pass_no: usize,
}

impl AutorouteControl {
    pub fn for_net(board: &Board, net_no: i32, pass_no: usize, ripup_cost_base: f64) -> Self {
        let trace_hw = board.trace_half_width_for_net(net_no);
        let cl_class = board.clearance_class_for_net(net_no);
        let via_ps_idx = board.via_padstack_for_net(net_no);
        let n_layers = board.layer_count();
        // Alternate preferred routing directions across signal layers (horizontal on first, vertical on second, ...)
        let mut prefer_horiz = vec![true; n_layers];
        let mut sig_idx = 0usize;
        for (l, layer) in board.layers.iter().enumerate() {
            if layer.is_signal {
                prefer_horiz[l] = sig_idx.is_multiple_of(2);
                sig_idx += 1;
            }
        }
        // Scale via cost relative to internal board resolution (~2.5 mm trace equivalent, matching Freerouting)
        let mm_units = match board.unit.to_ascii_lowercase().as_str() {
            "um" => 1000.0 * board.resolution,
            "mil" => 39.37007874 * board.resolution,
            "mm" => board.resolution,
            _ => 1000.0 * board.resolution,
        };
        let via_cost = 2.8 * mm_units;
        let plane_via_cost = 0.6 * mm_units;
        let ripup_costs = ripup_cost_base * (pass_no as f64) * (0.03 * mm_units);
        let vias_allowed = board.signal_layers().len() > 1
            || !board.nets[net_no as usize].plane_layers.is_empty();
        // On small 2-layer boards with a single full-board signal-layer copper pour (e.g. solid
        // bottom GND pour), gently prefer the non-poured layer for signal traces so the pour stays unbroken!
        let mut layer_mult = vec![1.0f64; n_layers];
        let mut against_pref_cost = 1.4;
        if board.signal_layers().len() == 2 && board.nets.len() <= 25 {
            let sigs = board.signal_layers();
            let p0 = board.nets.iter().any(|n| n.signal_pour_layers.contains(&sigs[0]));
            let p1 = board.nets.iter().any(|n| n.signal_pour_layers.contains(&sigs[1]));
            if (p0 ^ p1) && board.nets[net_no as usize].signal_pour_layers.is_empty() {
                let poured = if p0 { sigs[0] } else { sigs[1] };
                layer_mult[poured] = 8.0;
                against_pref_cost = 1.05;
            }
        }

        Self {
            net_no,
            cl_class,
            trace_hw,
            via_ps_idx,
            ripup_allowed: ripup_cost_base > 0.0,
            ripup_costs,
            net_ripup_mult: Vec::new(),
            vias_allowed,
            via_cost,
            plane_via_cost,
            prefer_horiz,
            layer_mult,
            pref_cost: 1.0,
            against_pref_cost,
            max_expansions: 120_000,
            pass_no,
        }
    }

    #[inline(always)]
    pub fn ripup_cost_for_net(&self, other_net: i32) -> f64 {
        let m = if other_net > 0 {
            self.net_ripup_mult.get(other_net as usize).copied().unwrap_or(1.0)
        } else {
            1.0
        };
        self.ripup_costs * m
    }

    #[inline(always)]
    pub fn seg_cost(&self, a: IntPoint, b: IntPoint, layer: usize) -> f64 {
        let dx = ((b.x as f64) - (a.x as f64)).abs();
        let dy = ((b.y as f64) - (a.y as f64)).abs();
        let diag = dx.min(dy);
        let rem_x = dx - diag;
        let rem_y = dy - diag;
        let horiz = self.prefer_horiz.get(layer).copied().unwrap_or(true);
        let (cx, cy) = if horiz {
            (self.pref_cost, self.against_pref_cost)
        } else {
            (self.against_pref_cost, self.pref_cost)
        };
        let diag_c = 0.5 * (cx + cy) * SQRT2;
        let lm = self.layer_mult.get(layer).copied().unwrap_or(1.0);
        (rem_x * cx + rem_y * cy + diag * diag_c) * lm
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteOutcome {
    Routed { ripped_nets: usize },
    NotFound,
    StaticallyBlocked,
    AlreadyConnected,
}

// -----------------------------------------------------------------------------
// Internal Expansion-Room & Maze-Search Structures
// -----------------------------------------------------------------------------

#[derive(Debug, Clone)]
enum RoomKind {
    FreeSpace {
        leaf_id: i32,
        drills_checked: bool,
    },
    Obstacle {
        item_id: usize,
        shape_idx: usize,
    },
}

#[derive(Debug, Clone)]
struct Room {
    layer: usize,
    shape: IntOctagon,
    kind: RoomKind,
    doors: Vec<u32>,
    drills: Vec<u32>,
    neighbours_expanded: bool,
}

#[derive(Debug, Clone)]
struct DoorSection {
    pt: IntPoint,
    best_g: f64,
}

#[derive(Debug, Clone, Copy)]
enum DoorKind {
    RoomToRoom {
        room_a: u32,
        room_b: u32,
    },
    Target {
        item_id: u32,
    },
    Incomplete {
        parent_room: u32,
        seed: IntOctagon,
        expanded: bool,
    },
}

#[derive(Debug, Clone)]
struct Door {
    kind: DoorKind,
    sections: Vec<DoorSection>,
}

#[derive(Debug, Clone)]
struct Drill {
    center: IntPoint,
    from_layer: u8,
    to_layer: u8,
    ripup_items: Vec<u32>,
    connects_plane: bool,
    layer_rooms: Vec<Option<u32>>,
    best_g_per_layer: Vec<f64>,
}

#[derive(Debug, Clone, Copy)]
enum TraceStepKind {
    Start { room_id: u32 },
    Door { room_id: u32 },
    Obstacle { room_id: u32, item_id: u32 },
    Via { drill_id: u32 },
    Target { item_id: u32 },
}

#[derive(Debug, Clone, Copy)]
struct TraceStep {
    parent: i32,
    pt: IntPoint,
    layer: u16,
    kind: TraceStepKind,
}

#[derive(Debug, Clone, Copy)]
enum HeapAction {
    EnterRoom {
        room_id: u32,
        pt: IntPoint,
        door_id: u32,
        layer: u8,
        sec_idx: u8,
    },
    ExpandIncomplete {
        door_id: u32,
        pt: IntPoint,
        layer: u8,
    },
    UseDrill {
        drill_id: u32,
        pt: IntPoint,
        to_layer: u8,
    },
    ReachTarget {
        item_id: u32,
        pt: IntPoint,
        layer: u8,
    },
}

#[derive(Debug, Clone, Copy)]
struct HeapEntry {
    f_cost: f32,
    g_cost: f32,
    tie: u32,
    trace_idx: i32,
    action: HeapAction,
}

impl PartialEq for HeapEntry {
    fn eq(&self, other: &Self) -> bool {
        self.f_cost.to_bits() == other.f_cost.to_bits() && self.tie == other.tie
    }
}
impl Eq for HeapEntry {}

impl PartialOrd for HeapEntry {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for HeapEntry {
    fn cmp(&self, other: &Self) -> Ordering {
        // Min-heap via reversed comparison
        other
            .f_cost
            .total_cmp(&self.f_cost)
            .then_with(|| other.tie.cmp(&self.tie))
    }
}

/// Admissible octilinear + layer-change heuristic to the target set.
struct TargetHeuristic {
    boxes_per_layer: Vec<Vec<IntBox>>,
    any_box: Vec<IntBox>,
    target_has_plane: bool,
    min_via_cost: f64,
    plane_via_cost: f64,
    min_seg_cost: f64,
}

impl TargetHeuristic {
    fn new(
        board: &Board,
        target_items: &HashSet<usize>,
        target_has_plane: bool,
        ctrl: &AutorouteControl,
    ) -> Self {
        let mut boxes_per_layer = vec![Vec::new(); board.layer_count()];
        let mut any_box = Vec::new();
        for &id in target_items {
            board.items[id].any_shape(&board.padstacks, |l, oct| {
                let bx = oct.bounding_box();
                if !bx.is_empty() && l < boxes_per_layer.len() {
                    boxes_per_layer[l].push(bx);
                    any_box.push(bx);
                }
                false
            });
        }
        Self {
            boxes_per_layer,
            any_box,
            target_has_plane,
            min_via_cost: ctrl.via_cost.min(ctrl.plane_via_cost),
            plane_via_cost: ctrl.plane_via_cost,
            min_seg_cost: ctrl.pref_cost.min(ctrl.against_pref_cost),
        }
    }

    #[inline]
    fn estimate(&self, p: IntPoint, layer: usize) -> f64 {
        if self.target_has_plane {
            // Can connect to plane anywhere with one via, or directly on same layer
            let mut best = self.plane_via_cost;
            if let Some(bxs) = self.boxes_per_layer.get(layer) {
                for &b in bxs {
                    let d = oct_dist_to_box(p, b) * self.min_seg_cost;
                    if d < best {
                        best = d;
                    }
                }
            }
            return best;
        }
        let mut best = f64::INFINITY;
        if let Some(bxs) = self.boxes_per_layer.get(layer) {
            for &b in bxs {
                let d = oct_dist_to_box(p, b) * self.min_seg_cost;
                if d < best {
                    best = d;
                }
            }
        }
        for &b in &self.any_box {
            let d = oct_dist_to_box(p, b) * self.min_seg_cost + self.min_via_cost;
            if d < best {
                best = d;
            }
        }
        if best.is_finite() { best } else { 0.0 }
    }

    fn nearest_target_point(&self, p: IntPoint) -> IntPoint {
        let mut best_d = f64::INFINITY;
        let mut best_p = p;
        let fp = p.to_float();
        for &b in &self.any_box {
            let np = b.nearest_point_f(fp);
            let d = fp.dist_sq(np);
            if d < best_d {
                best_d = d;
                best_p = np.round();
            }
        }
        best_p
    }
}

#[inline(always)]
fn oct_dist_to_box(p: IntPoint, b: IntBox) -> f64 {
    let dx = if p.x < b.lx {
        (b.lx - p.x) as f64
    } else if p.x > b.rx {
        (p.x - b.rx) as f64
    } else {
        0.0
    };
    let dy = if p.y < b.ly {
        (b.ly - p.y) as f64
    } else if p.y > b.uy {
        (p.y - b.uy) as f64
    } else {
        0.0
    };
    let mn = dx.min(dy);
    let mx = dx.max(dy);
    mx + (SQRT2 - 1.0) * mn
}

/// Outward normal `(nx, ny)` for each of the 8 sides of an IntOctagon (`corner(s) -> corner(s+1)`).
const SIDE_NORMALS: [(i32, i32); 8] = [
    (0, -1),  // 0: bottom (y = ly)
    (1, -1),  // 1: bottom-right (x - y = lrx)
    (1, 0),   // 2: right (x = rx)
    (1, 1),   // 3: top-right (x + y = urx)
    (0, 1),   // 4: top (y = uy)
    (-1, 1),  // 5: top-left (x - y = ulx)
    (-1, 0),  // 6: left (x = lx)
    (-1, -1), // 7: bottom-left (x + y = llx)
];

/// Sample 1..=5 representative points along a door's octagon shape.
fn sample_door_sections(shape: IntOctagon, step_hint: i32, wall_hug: bool) -> Vec<DoorSection> {
    let bx = shape.bounding_box();
    let dx = (bx.rx - bx.lx) as f64;
    let dy = (bx.uy - bx.ly) as f64;
    let span = dx.hypot(dy);
    if span <= 2.0 {
        return vec![DoorSection {
            pt: shape.center(),
            best_g: f64::INFINITY,
        }];
    }
    // Find the two farthest corners of `shape` (for 1D doors these are exact endpoints)
    let mut c0 = shape.corner(0);
    let mut c1 = c0;
    let mut max_d2 = -1.0f64;
    for i in 0..8 {
        let a = shape.corner(i);
        for j in (i + 1)..8 {
            let b = shape.corner(j);
            let d2 = a.dist_sq(b) as f64;
            if d2 > max_d2 {
                max_d2 = d2;
                c0 = a;
                c1 = b;
            }
        }
    }
    let seg_len = max_d2.sqrt();
    if wall_hug {
        if seg_len <= (step_hint.max(100) as f64) * 0.25 {
            return vec![DoorSection {
                pt: shape.center(),
                best_g: f64::INFINITY,
            }];
        }
        // Wall-hugging door sampling for dense 4-layer narrow gates:
        // sample exact endpoints (c0, c1) so parallel traces pack tightly against obstacle walls!
        let n_int = if seg_len <= (step_hint.max(100) as f64) {
            1usize
        } else {
            ((seg_len / (step_hint.max(100) as f64)).ceil() as usize).clamp(2, 3)
        };
        let mut secs = Vec::with_capacity(n_int + 1);
        for k in 0..=n_int {
            let t = (k as f64) / (n_int as f64);
            let px = ((c0.x as f64) * (1.0 - t) + (c1.x as f64) * t).round() as i32;
            let py = ((c0.y as f64) * (1.0 - t) + (c1.y as f64) * t).round() as i32;
            let pt = shape.nearest_point_approx(FloatPoint::new(px as f64, py as f64)).round();
            if !secs.iter().any(|s: &DoorSection| s.pt == pt) {
                secs.push(DoorSection {
                    pt,
                    best_g: f64::INFINITY,
                });
            }
        }
        return secs;
    }
    let n_sec = ((seg_len / (step_hint.max(100) as f64)).ceil() as usize).clamp(1, 5);
    let mut secs = Vec::with_capacity(n_sec);
    for k in 0..n_sec {
        let t = (k as f64 + 0.5) / (n_sec as f64);
        let px = ((c0.x as f64) * (1.0 - t) + (c1.x as f64) * t).round() as i32;
        let py = ((c0.y as f64) * (1.0 - t) + (c1.y as f64) * t).round() as i32;
        let pt = shape.nearest_point_approx(FloatPoint::new(px as f64, py as f64)).round();
        secs.push(DoorSection {
            pt,
            best_g: f64::INFINITY,
        });
    }
    secs
}

/// Subtract `covered` 1D intervals from `[0.0, total_len]` and return remaining gaps > `min_gap`.
fn subtract_intervals(
    total_len: f64,
    covered: &mut [(f64, f64)],
    min_gap: f64,
) -> Vec<(f64, f64)> {
    if total_len <= min_gap {
        return Vec::new();
    }
    if covered.is_empty() {
        return vec![(0.0, total_len)];
    }
    covered.sort_by(|a, b| a.0.total_cmp(&b.0));
    let mut out = Vec::new();
    let mut cur = 0.0f64;
    for &(a, b) in covered.iter() {
        let a = a.clamp(0.0, total_len);
        let b = b.clamp(0.0, total_len);
        if a > cur + min_gap {
            out.push((cur, a));
        }
        if b > cur {
            cur = b;
        }
    }
    if total_len > cur + min_gap {
        out.push((cur, total_len));
    }
    out
}

/// Project an octagon onto the 1D segment `[p0, p1]` (returning `Some((t0, t1))` in `[0, len]` if touching).
/// `seg_oct` is `IntOctagon::from_segment(p0, p1, 1)` and `(ux, uy)` the unit vector `p0 -> p1`.
#[inline]
fn project_oct_on_edge(
    oct: IntOctagon,
    seg_oct: IntOctagon,
    p0: IntPoint,
    ux: f64,
    uy: f64,
    len: f64,
) -> Option<(f64, f64)> {
    // Bounds that do not meet give an empty intersection: skip its normalisation.
    if !oct.intersects(seg_oct) {
        return None;
    }
    let inter = oct.intersection(seg_oct);
    if inter.is_empty() {
        return None;
    }
    let mut tmin = f64::INFINITY;
    let mut tmax = f64::NEG_INFINITY;
    for i in 0..8 {
        let c = inter.corner(i);
        let t = ((c.x - p0.x) as f64) * ux + ((c.y - p0.y) as f64) * uy;
        if t < tmin {
            tmin = t;
        }
        if t > tmax {
            tmax = t;
        }
    }
    if tmax >= tmin {
        Some((tmin.clamp(0.0, len), tmax.clamp(0.0, len)))
    } else {
        None
    }
}

/// Ephemeral engine state for routing one connection (all temporary FreeSpaceRooms are cleaned from the tree on Drop).
struct SearchSession<'a> {
    board: &'a mut Board,
    tree_idx: usize,
    ctrl: AutorouteControl,
    board_inner_oct: IntOctagon,
    target_items: HashSet<usize>,
    target_has_plane: bool,
    heur: TargetHeuristic,
    rooms: Vec<Room>,
    doors: Vec<Door>,
    drills: Vec<Drill>,
    obs_room_map: FxHashMap<(u32, u16), u32>, // (item_id, shape_idx) -> room_id
    drill_map: FxHashMap<(i32, i32), u32>,     // (x, y) -> drill_id
    /// Points at which `check_via_with_ripup` said no. The board does not change during a
    /// search, so the answer for a point stands for every room that proposes it again.
    failed_drills: FxHashSet<(i32, i32)>,
    door_pair_set: FxHashSet<(u32, u32)>,      // (min_room, max_room)
    heap: BinaryHeap<HeapEntry>,
    trace_pool: Vec<TraceStep>,
    /// Per trace step: index of the nearest step at-or-above it that placed a via (-1 = none).
    /// Lets the same-net via spacing check visit only the vias of a path instead of every step.
    prev_via: Vec<i32>,
    next_tie: u64,
    scratch_lids: Vec<i32>,
    scratch_shapes: Vec<(IntOctagon, IntOctagon)>,
    room_leaf_ids: Vec<i32>,
}

impl<'a> Drop for SearchSession<'a> {
    fn drop(&mut self) {
        // Always remove all temporary FreeSpaceRoom leaves from the persistent autoroute SearchTree!
        let tree = &mut self.board.autoroute_trees[self.tree_idx];
        for &lid in &self.room_leaf_ids {
            tree.remove_leaf(lid);
        }
    }
}

impl<'a> SearchSession<'a> {
    fn new(
        board: &'a mut Board,
        ctrl: AutorouteControl,
        target_items: HashSet<usize>,
        target_has_plane: bool,
    ) -> Self {
        let tree_idx = board.ensure_autoroute_tree(ctrl.cl_class, ctrl.trace_hw);
        let margin = ctrl.trace_hw + board.boundary_clearance + 1;
        let board_inner_oct = board.outline_oct.offset(-(margin as f64));
        let heur = TargetHeuristic::new(board, &target_items, target_has_plane, &ctrl);

        Self {
            board,
            tree_idx,
            ctrl,
            board_inner_oct,
            target_items,
            target_has_plane,
            heur,
            rooms: Vec::with_capacity(256),
            doors: Vec::with_capacity(512),
            drills: Vec::with_capacity(64),
            obs_room_map: fxhash::map_with_capacity(128),
            drill_map: fxhash::map_with_capacity(64),
            failed_drills: fxhash::set_with_capacity(64),
            door_pair_set: fxhash::set_with_capacity(512),
            heap: BinaryHeap::with_capacity(512),
            trace_pool: Vec::with_capacity(1024),
            prev_via: Vec::with_capacity(1024),
            next_tie: 0,
            scratch_lids: Vec::with_capacity(64),
            scratch_shapes: Vec::with_capacity(8),
            room_leaf_ids: Vec::with_capacity(256),
        }
    }

    #[inline(always)]
    fn push_trace(&mut self, step: TraceStep) -> i32 {
        let idx = self.trace_pool.len() as i32;
        let pv = if matches!(step.kind, TraceStepKind::Via { .. }) {
            idx
        } else if step.parent >= 0 {
            self.prev_via[step.parent as usize]
        } else {
            -1
        };
        self.prev_via.push(pv);
        self.trace_pool.push(step);
        idx
    }

    #[inline(always)]
    fn next_tie(&mut self) -> u64 {
        let t = self.next_tie;
        self.next_tie += 1;
        t
    }

    /// Complete a free-space room from `contained_seed` on `layer`, insert into OctTree, and return created room IDs.
    fn complete_free_space_rooms(&mut self, layer: usize, contained_seed: IntOctagon) -> Vec<usize> {
        if !self.board.layers[layer].is_signal {
            return Vec::new();
        }
        let clipped_seed = contained_seed.intersection(self.board_inner_oct);
        if clipped_seed.is_empty() {
            return Vec::new();
        }
        let net_no = self.ctrl.net_no;
        {
            let tree = &mut self.board.autoroute_trees[self.tree_idx];
            let slot = tree.layer_slot(layer);
            tree.oct_tree.complete_shape(
                slot,
                net_no,
                0,
                self.board_inner_oct,
                clipped_seed,
                None,
                &mut self.scratch_shapes,
            );
        }
        let mut created = Vec::with_capacity(self.scratch_shapes.len());
        for i in 0..self.scratch_shapes.len() {
            let (shape, _cont) = self.scratch_shapes[i];
            if shape.dimension() < 2 {
                continue;
            }
            let room_id = self.rooms.len();
            let leaf_id = self.board.autoroute_trees[self.tree_idx].insert_room(room_id, layer, shape);
            self.room_leaf_ids.push(leaf_id);
            self.rooms.push(Room {
                layer,
                shape,
                kind: RoomKind::FreeSpace {
                    leaf_id,
                    drills_checked: false,
                },
                doors: Vec::new(),
                drills: Vec::new(),
                neighbours_expanded: false,
            });
            created.push(room_id);
        }
        created
    }

    /// Find existing FreeSpaceRoom on `layer` containing `p`, or complete a new one around `p`.
    fn find_or_create_room_at(&mut self, layer: usize, p: IntPoint) -> Option<usize> {
        if !self.board.layers[layer].is_signal {
            return None;
        }
        let q = IntOctagon::from_point(p);
        let mut found_existing = None;
        {
            let tree = &mut self.board.autoroute_trees[self.tree_idx];
            let slot = tree.layer_slot(layer);
            tree.oct_tree.overlaps(q, slot, &mut self.scratch_lids);
            for &lid in &self.scratch_lids {
                if let Some(LeafRef::FreeSpaceRoom { room_id }) = tree.leaf_refs[lid as usize] {
                    if self.rooms[room_id].shape.contains_point(p) {
                        found_existing = Some(room_id);
                        break;
                    }
                }
            }
        }
        if found_existing.is_some() {
            return found_existing;
        }
        // Create tiny 2x2 seed around p
        let seed = IntBox::new(p.x - 1, p.y - 1, p.x + 1, p.y + 1).to_octagon();
        let created = self.complete_free_space_rooms(layer, seed);
        for &rid in &created {
            if self.rooms[rid].shape.contains_point(p) {
                return Some(rid);
            }
        }
        created.first().copied()
    }

    /// Find or create ObstacleRooms for rippable foreign items covering `p` on `layer`.
    fn find_or_create_obstacle_rooms_at(&mut self, layer: usize, p: IntPoint) -> Vec<(usize, usize)> {
        if !self.ctrl.ripup_allowed || !self.board.layers[layer].is_signal {
            return Vec::new();
        }
        let q = IntOctagon::from_point(p).offset(2.0);
        let mut hits: Vec<(usize, usize, IntOctagon)> = Vec::new();
        {
            let tree = &mut self.board.autoroute_trees[self.tree_idx];
            let slot = tree.layer_slot(layer);
            tree.oct_tree.overlaps(q, slot, &mut self.scratch_lids);
            for &lid in &self.scratch_lids {
                let Some(LeafRef::Item { item_id, shape_idx }) = tree.leaf_refs[lid as usize] else {
                    continue;
                };
                let it = &self.board.items[item_id];
                if !it.is_routable() || it.net_no == self.ctrl.net_no {
                    continue;
                }
                if let Some((sl, uoct)) = it.shape_at(&self.board.padstacks, shape_idx) {
                    if sl == layer {
                        let comp = self.board.clearance.value(self.ctrl.cl_class, it.clearance_class)
                            + self.ctrl.trace_hw
                            + 3;
                        let comp_oct = uoct.enlarge_ceil(comp).intersection(self.board_inner_oct);
                        if !comp_oct.is_empty() && comp_oct.offset(2.0).contains_point(p) {
                            hits.push((item_id, shape_idx, comp_oct));
                        }
                    }
                }
            }
        }
        let mut out = Vec::with_capacity(hits.len().min(4));
        for (item_id, shape_idx, comp_oct) in hits.into_iter().take(4) {
            let obs_rid = if let Some(&existing) = self.obs_room_map.get(&(item_id as u32, shape_idx as u16)) {
                existing as usize
            } else {
                let rid = self.rooms.len();
                self.rooms.push(Room {
                    layer,
                    shape: comp_oct,
                    kind: RoomKind::Obstacle { item_id, shape_idx },
                    doors: Vec::new(),
                    drills: Vec::new(),
                    neighbours_expanded: false,
                });
                self.obs_room_map.insert((item_id as u32, shape_idx as u16), rid as u32);
                rid
            };
            out.push((obs_rid, item_id));
        }
        out
    }

    /// Expand a room's neighbours (doors to other FreeSpaceRooms, TargetDoors, ObstacleRooms, and IncompleteDoors on free edges).
    fn expand_room_neighbours(&mut self, room_id: usize) {
        if self.rooms[room_id].neighbours_expanded {
            return;
        }
        self.rooms[room_id].neighbours_expanded = true;

        let layer = self.rooms[room_id].layer;
        let shape = self.rooms[room_id].shape;
        let is_free_space = matches!(self.rooms[room_id].kind, RoomKind::FreeSpace { .. });
        let obs_self_item = match self.rooms[room_id].kind {
            RoomKind::Obstacle { item_id, .. } => Some(item_id),
            _ => None,
        };

        // Query overlapping/touching leaves in the compensated autoroute tree
        let q = shape.offset(1.0);
        let mut neighbour_rooms: Vec<usize> = Vec::new();
        let mut neighbour_items: Vec<(usize, usize, IntOctagon)> = Vec::new();
        {
            let tree = &mut self.board.autoroute_trees[self.tree_idx];
            let slot = tree.layer_slot(layer);
            tree.oct_tree.overlaps(q, slot, &mut self.scratch_lids);
            for &lid in &self.scratch_lids {
                match tree.leaf_refs[lid as usize] {
                    Some(LeafRef::FreeSpaceRoom { room_id: other_rid }) => {
                        if other_rid != room_id {
                            neighbour_rooms.push(other_rid);
                        }
                    }
                    Some(LeafRef::Item { item_id, shape_idx }) => {
                        if obs_self_item == Some(item_id) {
                            continue;
                        }
                        if !self.board.items[item_id].alive {
                            continue;
                        }
                        let item_net = self.board.items[item_id].net_no;
                        // Reconstruct compensated octagon for this item shape
                        if let Some((sl, uoct)) = self.board.items[item_id].shape_at(&self.board.padstacks, shape_idx) {
                            if sl == layer {
                                let comp_oct = if item_net == self.ctrl.net_no {
                                    uoct
                                } else {
                                    let comp = self.board.clearance.value(
                                        self.ctrl.cl_class,
                                        self.board.items[item_id].clearance_class,
                                    ) + self.ctrl.trace_hw
                                        + 3;
                                    uoct.enlarge_ceil(comp)
                                };
                                neighbour_items.push((item_id, shape_idx, comp_oct));
                            }
                        }
                    }
                    None => {}
                }
            }
        }

        let wall_hug = self.board.layers.len() >= 4 && self.board.nets.len() >= 60;
        let step_hint = (self.ctrl.trace_hw * 8).max(400);
        let mut blocking_octs: Vec<IntOctagon> = Vec::with_capacity(neighbour_rooms.len() + neighbour_items.len());

        // 1. Connect to touching FreeSpaceRooms
        for other_rid in neighbour_rooms {
            let oshape = self.rooms[other_rid].shape;
            blocking_octs.push(oshape);
            let inter = shape.intersection(oshape);
            if inter.is_empty() {
                continue;
            }
            let pair = (room_id.min(other_rid) as u32, room_id.max(other_rid) as u32);
            if self.door_pair_set.insert(pair) {
                let sections = sample_door_sections(inter, step_hint, wall_hug);
                let did = self.doors.len() as u32;
                self.doors.push(Door {
                    kind: DoorKind::RoomToRoom {
                        room_a: room_id as u32,
                        room_b: other_rid as u32,
                    },
                    sections,
                });
                self.rooms[room_id].doors.push(did);
                self.rooms[other_rid].doors.push(did);
            }
        }

        // 2. Process touching items: Targets vs Obstacles (rippable or fixed)
        for (item_id, shape_idx, ioct) in neighbour_items {
            let item_net = self.board.items[item_id].net_no;
            if item_net == self.ctrl.net_no {
                if self.target_items.contains(&item_id) {
                    // Intersect with the REAL UNCOMPENSATED target copper (not the bloated compensated
                    // clearance halo `ioct`!) so Target endpoints ALWAYS land legally on target copper
                    // and centered inside fine-pitch QFN pads (eliminating c1=false FAIL_BUILD_45!).
                    let real_target_oct = match &self.board.items[item_id].kind {
                        ItemKind::Pin { center, shapes, .. } => shapes
                            .get(layer)
                            .and_then(|s| s.as_ref())
                            .map(|ps| ps.to_connect_octagon(*center)),
                        ItemKind::Via { center, padstack_idx, from_layer, to_layer } => {
                            if layer >= *from_layer && layer <= *to_layer {
                                let r = self.board.padstacks[*padstack_idx].radius_on(layer).max(1);
                                Some(IntOctagon::from_circle(center.x, center.y, r))
                            } else {
                                None
                            }
                        }
                        ItemKind::Trace { layer: tl, half_width, pts } => {
                            if *tl == layer && shape_idx + 1 < pts.len() {
                                Some(IntOctagon::from_segment(pts[shape_idx], pts[shape_idx + 1], *half_width))
                            } else {
                                None
                            }
                        }
                        ItemKind::ConductionArea { layer: cl, shape: csh, .. } => {
                            if *cl == layer { Some(*csh) } else { None }
                        }
                        ItemKind::ObstacleArea { .. } => None,
                    };
                    let Some(real_oct) = real_target_oct else {
                        continue;
                    };
                    let inter = shape.intersection(real_oct);
                    if !inter.is_empty() {
                        let is_smd_pin = matches!(
                            self.board.items[item_id].kind,
                            ItemKind::Pin { is_smd: true, .. }
                        );
                        let sections: Vec<DoorSection> = if wall_hug || is_smd_pin {
                            let empty_ignore = HashSet::new();
                            let mut cand_pts: Vec<IntPoint> = Vec::new();
                            let is_pin = matches!(self.board.items[item_id].kind, ItemKind::Pin { .. });
                            if let ItemKind::Pin { center, .. } = self.board.items[item_id].kind {
                                if inter.contains_point(center) {
                                    cand_pts.push(center);
                                } else {
                                    let safe = real_oct.offset(-(self.ctrl.trace_hw as f64));
                                    let safe_inter = if !safe.is_empty() {
                                        shape.intersection(safe)
                                    } else {
                                        IntOctagon::EMPTY
                                    };
                                    if !safe_inter.is_empty() {
                                        cand_pts.push(safe_inter.nearest_point_approx(center.to_float()).round());
                                    }
                                    let edge_pt = inter.nearest_point_approx(center.to_float()).round();
                                    if !cand_pts.contains(&edge_pt) {
                                        cand_pts.push(edge_pt);
                                    }
                                    if matches!(self.rooms[room_id].kind, RoomKind::Obstacle { .. })
                                        && !cand_pts.contains(&center)
                                    {
                                        cand_pts.push(center);
                                    }
                                }
                            } else {
                                for s in sample_door_sections(inter, step_hint, wall_hug) {
                                    cand_pts.push(s.pt);
                                }
                            }
                            let mut secs = Vec::new();
                            for pt in cand_pts {
                                if self
                                    .board
                                    .find_trace_segment_blockers(
                                        pt,
                                        pt,
                                        self.ctrl.trace_hw,
                                        layer,
                                        self.ctrl.net_no,
                                        self.ctrl.cl_class,
                                        &empty_ignore,
                                        &mut self.scratch_lids,
                                    )
                                    .is_some()
                                {
                                    secs.push(DoorSection {
                                        pt,
                                        best_g: f64::INFINITY,
                                    });
                                    if is_pin {
                                        break;
                                    }
                                }
                            }
                            secs
                        } else {
                            let mut secs = sample_door_sections(inter, step_hint, false);
                            if let ItemKind::Pin { center, .. } = self.board.items[item_id].kind {
                                if shape.contains_point(center) {
                                    secs.insert(
                                        0,
                                        DoorSection {
                                            pt: center,
                                            best_g: f64::INFINITY,
                                        },
                                    );
                                }
                            }
                            secs
                        };
                        if !sections.is_empty() {
                            let did = self.doors.len() as u32;
                            self.doors.push(Door {
                                kind: DoorKind::Target {
                                    item_id: item_id as u32,
                                },
                                sections,
                            });
                            self.rooms[room_id].doors.push(did);
                        }
                    }
                }
                continue;
            }
            // Foreign obstacle
            match &self.board.items[item_id].kind {
                ItemKind::ConductionArea { is_obstacle, .. } if !*is_obstacle => continue,
                ItemKind::ObstacleArea { is_trace_keepout, .. } if !*is_trace_keepout => continue,
                _ => {}
            }
            blocking_octs.push(ioct);

            // If rippable trace/via and ripup allowed, create/link an ObstacleRoom!
            if self.ctrl.ripup_allowed && self.board.items[item_id].is_routable() {
                let inter = shape.intersection(ioct);
                if inter.is_empty() {
                    continue;
                }
                let obs_rid = if let Some(&existing) = self.obs_room_map.get(&(item_id as u32, shape_idx as u16)) {
                    existing as usize
                } else {
                    let rid = self.rooms.len();
                    self.rooms.push(Room {
                        layer,
                        shape: ioct.intersection(self.board_inner_oct),
                        kind: RoomKind::Obstacle { item_id, shape_idx },
                        doors: Vec::new(),
                        drills: Vec::new(),
                        neighbours_expanded: false,
                    });
                    self.obs_room_map.insert((item_id as u32, shape_idx as u16), rid as u32);
                    rid
                };
                if !self.rooms[obs_rid].shape.is_empty() && obs_rid != room_id {
                    let pair = (room_id.min(obs_rid) as u32, room_id.max(obs_rid) as u32);
                    if self.door_pair_set.insert(pair) {
                        let sections = sample_door_sections(inter, step_hint, wall_hug);
                        let did = self.doors.len() as u32;
                        self.doors.push(Door {
                            kind: DoorKind::RoomToRoom {
                                room_a: room_id as u32,
                                room_b: obs_rid as u32,
                            },
                            sections,
                        });
                        self.rooms[room_id].doors.push(did);
                        self.rooms[obs_rid].doors.push(did);
                    }
                }
            }
        }

        // 3. Find uncovered free boundary segments along all 8 sides of `shape` -> create lazy IncompleteDoors!
        // Works for BOTH FreeSpaceRooms and ObstacleRooms (so ripup can exit an ObstacleRoom into new free space!).
        let _ = is_free_space;
        let min_gap = 4.0f64;
        let mut covered: Vec<(f64, f64)> = Vec::with_capacity(16);
        for (side, &(nx, ny)) in SIDE_NORMALS.iter().enumerate() {
            let p0 = shape.corner(side);
            let p1 = shape.corner((side + 1) & 7);
            let len = p0.dist(p1);
            if len <= min_gap {
                continue;
            }
            // Skip side if it already lies flush on the outer board boundary
            let mid = IntPoint::new((p0.x + p1.x) / 2 + nx * 2, (p0.y + p1.y) / 2 + ny * 2);
            if !self.board_inner_oct.contains_point(mid) {
                continue;
            }

            covered.clear();
            let ux = ((p1.x - p0.x) as f64) / len;
            let uy = ((p1.y - p0.y) as f64) / len;
            let seg_oct = IntOctagon::from_segment(p0, p1, 1);
            for &boct in &blocking_octs {
                if let Some(iv) = project_oct_on_edge(boct, seg_oct, p0, ux, uy, len) {
                    covered.push(iv);
                }
            }
            let gaps = subtract_intervals(len, &mut covered, min_gap);

            for (ta, tb) in gaps {
                // Slightly inset ends by 1 unit if gap is wide enough to avoid corner touching obstacles
                let pad = if tb - ta > 6.0 { 1.0 } else { 0.0 };
                let qa = IntPoint::new(
                    ((p0.x as f64) + ux * (ta + pad)).round() as i32,
                    ((p0.y as f64) + uy * (ta + pad)).round() as i32,
                );
                let qb = IntPoint::new(
                    ((p0.x as f64) + ux * (tb - pad)).round() as i32,
                    ((p0.y as f64) + uy * (tb - pad)).round() as i32,
                );
                let qa_out = IntPoint::new(qa.x + nx * 2, qa.y + ny * 2);
                let qb_out = IntPoint::new(qb.x + nx * 2, qb.y + ny * 2);
                let seed = IntOctagon::from_points(&[qa, qb, qa_out, qb_out])
                    .intersection(self.board_inner_oct);
                if seed.dimension() < 2 {
                    continue;
                }
                let mid_pt = IntPoint::new((qa.x + qb.x) / 2, (qa.y + qb.y) / 2);
                let did = self.doors.len() as u32;
                self.doors.push(Door {
                    kind: DoorKind::Incomplete {
                        parent_room: room_id as u32,
                        seed,
                        expanded: false,
                    },
                    sections: vec![DoorSection {
                        pt: mid_pt,
                        best_g: f64::INFINITY,
                    }],
                });
                self.rooms[room_id].doors.push(did);
            }
        }
    }

    /// Generate valid cross-layer via Drills inside a FreeSpaceRoom.
    fn populate_room_drills(&mut self, room_id: usize) {
        if !self.ctrl.vias_allowed {
            return;
        }
        let (layer, shape) = match self.rooms[room_id].kind {
            RoomKind::FreeSpace { drills_checked, .. } => {
                if drills_checked {
                    return;
                }
                (self.rooms[room_id].layer, self.rooms[room_id].shape)
            }
            RoomKind::Obstacle { .. } => return,
        };
        if let RoomKind::FreeSpace {
            ref mut drills_checked,
            ..
        } = self.rooms[room_id].kind
        {
            *drills_checked = true;
        }

        let ps_idx = self.ctrl.via_ps_idx;
        let vr = self.board.padstacks[ps_idx].radius_on(layer);
        let extra = (vr - self.ctrl.trace_hw).max(0);
        // Shrink room shape by `extra` so candidate via fits on THIS layer (with a fallback to unshrunk center)
        let inner = if extra > 0 {
            shape.offset(-(extra as f64))
        } else {
            shape
        };
        let cand_oct = if !inner.is_empty() { inner } else { shape };

        // Candidate points:
        // 1) Nearest point inside room to nearest target (often finds optimal via spot immediately!)
        // 2) Room center
        // 3) Coarse global drill-page grid points inside room (capped to 9 points per room)
        let mut candidates: Vec<IntPoint> = Vec::with_capacity(12);
        let center = cand_oct.center();
        let target_near = self.heur.nearest_target_point(center);
        let proj = cand_oct.nearest_point_approx(target_near.to_float()).round();
        candidates.push(proj);
        if center != proj {
            candidates.push(center);
        }

        // Global drill grid (Freerouting DrillPage concept) + midline corridor sampling
        // (skip dense midline/half-step extras on giant sparse THT continuous-first boards)
        let dense_drills = self.board.reuse_item_ids;
        let bx = cand_oct.bounding_box();
        let grid_step = ((vr * 2 + self.board.clearance.default_clearance).max(self.ctrl.trace_hw * 6)).max(400);
        let bw = bx.rx - bx.lx;
        let bh = bx.uy - bx.ly;
        if dense_drills {
            if bw >= bh && bw >= grid_step / 2 {
                for frac in [1, 3] {
                    let raw = IntPoint::new(bx.lx + (bw * frac) / 4, center.y);
                    let pt = cand_oct.nearest_point_approx(raw.to_float()).round();
                    if cand_oct.contains_point(pt) && !candidates.contains(&pt) {
                        candidates.push(pt);
                    }
                }
            } else if bh > bw && bh >= grid_step / 2 {
                for frac in [1, 3] {
                    let raw = IntPoint::new(center.x, bx.ly + (bh * frac) / 4);
                    let pt = cand_oct.nearest_point_approx(raw.to_float()).round();
                    if cand_oct.contains_point(pt) && !candidates.contains(&pt) {
                        candidates.push(pt);
                    }
                }
            }
        }
        let max_cands = if dense_drills { 13 } else { 11 };
        let gx0 = ((bx.lx as i64).div_euclid(grid_step as i64) * (grid_step as i64)) as i32;
        let gy0 = ((bx.ly as i64).div_euclid(grid_step as i64) * (grid_step as i64)) as i32;
        let mut gx = if gx0 < bx.lx { gx0 + grid_step } else { gx0 };
        while gx <= bx.rx && candidates.len() < max_cands {
            let mut gy = if gy0 < bx.ly { gy0 + grid_step } else { gy0 };
            while gy <= bx.uy && candidates.len() < max_cands {
                let pt = IntPoint::new(gx, gy);
                if cand_oct.contains_point(pt) && !candidates.contains(&pt) {
                    candidates.push(pt);
                }
                gy += grid_step;
            }
            gx += grid_step;
        }

        let from_l = self.board.padstacks[ps_idx].from_layer();
        let to_l = self.board.padstacks[ps_idx].to_layer();
        if layer < from_l || layer > to_l {
            return;
        }
        let connects_plane = self.target_has_plane
            && self.board.nets[self.ctrl.net_no as usize]
                .plane_layers
                .iter()
                .any(|&pl| pl >= from_l && pl <= to_l);
        let n_layers = self.board.layer_count();

        let mut added = 0usize;
        let mut extra_store: Vec<IntPoint>;
        for pass in 0..2 {
            let pts: &[IntPoint] = if pass == 0 {
                &candidates
            } else {
                if !dense_drills || added > 0 || (bw < 200 && bh < 200) {
                    break;
                }
                // Half-step fallback around `proj` and `center` when coarse grid missed a tight via pocket!
                let hs = (grid_step / 2).max(200);
                let mut extra_pts = Vec::with_capacity(8);
                for base in [proj, center] {
                    for (dx, dy) in [(hs, 0), (-hs, 0), (0, hs), (0, -hs)] {
                        let raw = IntPoint::new(base.x + dx, base.y + dy);
                        let pt = cand_oct.nearest_point_approx(raw.to_float()).round();
                        if cand_oct.contains_point(pt)
                            && !candidates.contains(&pt)
                            && !extra_pts.contains(&pt)
                        {
                            extra_pts.push(pt);
                        }
                    }
                }
                extra_store = extra_pts;
                &extra_store
            };
            for &pt in pts {
                if let Some(&existing_did) = self.drill_map.get(&(pt.x, pt.y)) {
                    self.drills[existing_did as usize].layer_rooms[layer] = Some(room_id as u32);
                    if !self.rooms[room_id].drills.contains(&existing_did) {
                        self.rooms[room_id].drills.push(existing_did);
                    }
                    added += 1;
                    continue;
                }

                // Check via clearance across all spanned layers (collecting rippable blockers if ripup enabled)
                if self.failed_drills.contains(&(pt.x, pt.y)) {
                    continue;
                }
                let Some(ripup_items) = self.check_via_with_ripup(pt, ps_idx) else {
                    self.failed_drills.insert((pt.x, pt.y));
                    continue;
                };
                let did = self.drills.len() as u32;
                let mut layer_rooms = vec![None; n_layers];
                layer_rooms[layer] = Some(room_id as u32);
                self.drills.push(Drill {
                    center: pt,
                    from_layer: from_l as u8,
                    to_layer: to_l as u8,
                    ripup_items,
                    connects_plane,
                    layer_rooms,
                    best_g_per_layer: vec![f64::INFINITY; n_layers],
                });
                self.drill_map.insert((pt.x, pt.y), did);
                self.rooms[room_id].drills.push(did);
                added += 1;
            }
        }
    }

    /// Check if a via at `center` is clear, or blocked ONLY by rippable items (returns `Some(ripup_items)`).
    /// Returns `None` if blocked by any fixed pin/via/trace/keepout or board boundary.
    fn check_via_with_ripup(&mut self, center: IntPoint, ps_idx: usize) -> Option<Vec<u32>> {
        let from_l = self.board.padstacks[ps_idx].from_layer();
        let to_l = self.board.padstacks[ps_idx].to_layer();
        let max_cl = self.board.clearance.max_value();
        let fc = center.to_float();
        let mut ripup: Vec<u32> = Vec::new();

        // The outline tests do not depend on the layer (only the margin can): run the O(outline)
        // parts once per via instead of once per spanned layer. Any failing test rejects the via,
        // so the order of the tests does not matter for the result.
        let non_rect = self.board.has_non_rect_boundary();
        if non_rect && from_l <= to_l && !self.board.point_inside_boundary(center) {
            return None;
        }
        let mut margin_checked = i32::MIN;

        for l in from_l..=to_l {
            let vr = self.board.padstacks[ps_idx].radius_on(l);
            let margin = vr + self.board.boundary_clearance;
            if center.x - margin < self.board.bounding_box.lx
                || center.x + margin > self.board.bounding_box.rx
                || center.y - margin < self.board.bounding_box.ly
                || center.y + margin > self.board.bounding_box.uy
            {
                return None;
            }
            if non_rect && self.board.boundary_clearance > 0 && margin != margin_checked {
                // Same predicate as `point_dist_sq_to_boundary(center) < margin^2`, with early exit.
                if self.board.point_violates_boundary_margin(center, margin) {
                    return None;
                }
                margin_checked = margin;
            }
            let query = IntOctagon::from_circle(center.x, center.y, vr + max_cl + 2);
            self.board
                .default_tree
                .oct_tree
                .overlaps(query, l as i32, &mut self.scratch_lids);

            let attach_smd_ok = self.board.attach_smd_allowed
                && self.board.padstacks[ps_idx].attach_allowed;
            let v_drill_r = self.board.padstacks[ps_idx].drill_radius;
            for &lid in &self.scratch_lids {
                let Some(LeafRef::Item { item_id, shape_idx }) =
                    self.board.default_tree.leaf_refs[lid as usize]
                else {
                    continue;
                };
                let item = &self.board.items[item_id];
                if !item.alive {
                    continue;
                }
                if self.board.hole_clearance > 0 && v_drill_r > 0 {
                    if let ItemKind::Pin { center: pc, drill_radius: pdr, .. } = &item.kind {
                        if *pdr > 0 {
                            let req_h = (v_drill_r + *pdr + self.board.hole_clearance) as f64 + 1.0;
                            if fc.dist_sq(pc.to_float()) < req_h * req_h {
                                return None;
                            }
                        }
                    }
                }
                if item.net_no == self.ctrl.net_no && self.ctrl.net_no > 0 {
                    if let ItemKind::Via { center: vc, padstack_idx: vps, .. } = &item.kind {
                        if self.board.reuse_item_ids && *vc != center {
                            let ovr = self.board.padstacks[*vps].radius_on(l) as f64;
                            let req = (vr as f64) + ovr + (self.board.clearance.default_clearance as f64);
                            if fc.dist_sq(vc.to_float()) < req * req {
                                return None;
                            }
                        }
                        continue;
                    }
                    let is_same_net_smd = matches!(item.kind, ItemKind::Pin { is_smd: true, .. });
                    if attach_smd_ok || !is_same_net_smd {
                        continue;
                    }
                }
                match &item.kind {
                    ItemKind::ConductionArea { is_obstacle, .. } if !*is_obstacle => continue,
                    ItemKind::ObstacleArea {
                        is_via_keepout,
                        is_trace_keepout,
                        ..
                    } if !*is_via_keepout && !*is_trace_keepout => continue,
                    _ => {}
                }
                let req_cl = self.board.clearance.value(self.ctrl.cl_class, item.clearance_class);
                let min_dist = (vr + req_cl) as f64 + 0.5;
                let min_dist_sq = min_dist * min_dist;

                let blocked = match &item.kind {
                    ItemKind::Pin { center: pc, shapes, .. } => {
                        if let Some(Some(ps)) = shapes.get(l) {
                            ps.exact_dist_sq_to_seg(*pc, fc, fc) < min_dist_sq
                        } else {
                            false
                        }
                    }
                    ItemKind::Via {
                        center: vc,
                        padstack_idx: vps,
                        from_layer,
                        to_layer,
                    } => {
                        if l >= *from_layer && l <= *to_layer {
                            let ovr = self.board.padstacks[*vps].radius_on(l) as f64;
                            let req = min_dist + ovr;
                            fc.dist_sq(vc.to_float()) < req * req
                        } else {
                            false
                        }
                    }
                    ItemKind::Trace {
                        layer: tl,
                        half_width: thw,
                        pts,
                    } => {
                        if *tl == l && shape_idx + 1 < pts.len() {
                            let req = min_dist + (*thw as f64);
                            crate::geom::point_seg_dist_sq(
                                fc,
                                pts[shape_idx].to_float(),
                                pts[shape_idx + 1].to_float(),
                            ) < req * req
                        } else {
                            false
                        }
                    }
                    ItemKind::ConductionArea { shape, .. } | ItemKind::ObstacleArea { shape, .. } => {
                        crate::geom::seg_oct_dist_sq(fc, fc, *shape) < min_dist_sq
                    }
                };
                if blocked {
                    if self.ctrl.ripup_allowed && item.is_routable() {
                        let iid32 = item_id as u32;
                        if !ripup.contains(&iid32) {
                            ripup.push(iid32);
                        }
                    } else {
                        return None;
                    }
                }
            }
        }
        Some(ripup)
    }

    /// Push all outgoing transitions (doors & drills) from `(room_id, from_pt, g_cost, trace_idx)`.
    fn expand_from_room(&mut self, room_id: usize, from_pt: IntPoint, g_cost: f64, trace_idx: i32) {
        self.expand_room_neighbours(room_id);
        self.populate_room_drills(room_id);

        let layer = self.rooms[room_id].layer;
        // Nothing below adds a door or a drill to this room: the lists are walked in place.
        let n_doors = self.rooms[room_id].doors.len();
        let n_drills = self.rooms[room_id].drills.len();

        for door_k in 0..n_doors {
            let did = self.rooms[room_id].doors[door_k] as usize;
            let kind_copy = self.doors[did].kind;
            match kind_copy {
                DoorKind::RoomToRoom { room_a, room_b } => {
                    let ra = room_a as usize;
                    let rb = room_b as usize;
                    let next_room = if ra == room_id { rb } else { ra };
                    let ripup_penalty = match self.rooms[next_room].kind {
                        RoomKind::Obstacle { item_id, .. } => {
                            let onet = self.board.items[item_id].net_no;
                            self.ctrl.ripup_cost_for_net(onet)
                        }
                        RoomKind::FreeSpace { .. } => 0.0,
                    };
                    let n_sec = self.doors[did].sections.len();
                    for sidx in 0..n_sec {
                        let spt = self.doors[did].sections[sidx].pt;
                        let step_c = self.ctrl.seg_cost(from_pt, spt, layer) + ripup_penalty;
                        let ng = g_cost + step_c;
                        if ng + 1e-6 < self.doors[did].sections[sidx].best_g {
                            self.doors[did].sections[sidx].best_g = ng;
                            let next_tidx = match self.rooms[next_room].kind {
                                RoomKind::Obstacle { item_id, .. } => self.push_trace(TraceStep {
                                    parent: trace_idx,
                                    pt: spt,
                                    layer: layer as u16,
                                    kind: TraceStepKind::Obstacle {
                                        room_id: next_room as u32,
                                        item_id: item_id as u32,
                                    },
                                }),
                                RoomKind::FreeSpace { .. } => self.push_trace(TraceStep {
                                    parent: trace_idx,
                                    pt: spt,
                                    layer: layer as u16,
                                    kind: TraceStepKind::Door { room_id: next_room as u32 },
                                }),
                            };
                            let h = self.heur.estimate(spt, layer);
                            let tie = self.next_tie() as u32;
                            self.heap.push(HeapEntry {
                                f_cost: (ng + h) as f32,
                                g_cost: ng as f32,
                                tie,
                                trace_idx: next_tidx,
                                action: HeapAction::EnterRoom {
                                    room_id: next_room as u32,
                                    pt: spt,
                                    door_id: did as u32,
                                    layer: layer as u8,
                                    sec_idx: sidx as u8,
                                },
                            });
                        }
                    }
                }
                DoorKind::Target { item_id } => {
                    let n_sec = self.doors[did].sections.len();
                    for sidx in 0..n_sec {
                        let spt = self.doors[did].sections[sidx].pt;
                        let ng = g_cost + self.ctrl.seg_cost(from_pt, spt, layer);
                        if ng + 1e-6 < self.doors[did].sections[sidx].best_g {
                            self.doors[did].sections[sidx].best_g = ng;
                            let next_tidx = self.push_trace(TraceStep {
                                parent: trace_idx,
                                pt: spt,
                                layer: layer as u16,
                                kind: TraceStepKind::Target { item_id },
                            });
                            let tie = self.next_tie() as u32;
                            self.heap.push(HeapEntry {
                                f_cost: ng as f32,
                                g_cost: ng as f32,
                                tie,
                                trace_idx: next_tidx,
                                action: HeapAction::ReachTarget {
                                    item_id,
                                    pt: spt,
                                    layer: layer as u8,
                                },
                            });
                        }
                    }
                }
                DoorKind::Incomplete { expanded, .. } => {
                    if expanded {
                        continue;
                    }
                    let spt = self.doors[did].sections[0].pt;
                    let ng = g_cost + self.ctrl.seg_cost(from_pt, spt, layer);
                    if ng + 1e-6 < self.doors[did].sections[0].best_g {
                        self.doors[did].sections[0].best_g = ng;
                        let h = self.heur.estimate(spt, layer);
                        let tie = self.next_tie() as u32;
                        self.heap.push(HeapEntry {
                            f_cost: (ng + h) as f32,
                            g_cost: ng as f32,
                            tie,
                            trace_idx,
                            action: HeapAction::ExpandIncomplete {
                                door_id: did as u32,
                                pt: spt,
                                layer: layer as u8,
                            },
                        });
                    }
                }
            }
        }

        // Drills (layer transitions + direct power-plane connection)
        let same_net_via_min_d2: f64 = if self.board.reuse_item_ids && n_drills > 0 {
            let vps = &self.board.padstacks[self.ctrl.via_ps_idx];
            let vr = (vps.from_layer()..=vps.to_layer())
                .map(|l| vps.radius_on(l))
                .max()
                .unwrap_or(0) as f64;
            let md = 2.0 * vr + (self.board.clearance.default_clearance as f64) + 1.0;
            md * md
        } else {
            0.0
        };
        for drill_k in 0..n_drills {
            let drill_id = self.rooms[room_id].drills[drill_k] as usize;
            let center = self.drills[drill_id].center;
            // Prevent placing two vias in the SAME path closer than same-net via spacing!
            let mut same_via_conflict = false;
            if same_net_via_min_d2 > 0.0 {
                // Walk only the via steps of this path (same vias, same order as a full walk).
                let mut cur_t = if trace_idx >= 0 { self.prev_via[trace_idx as usize] } else { -1 };
                while cur_t >= 0 {
                    let st = self.trace_pool[cur_t as usize];
                    if let TraceStepKind::Via { drill_id: prev_did } = st.kind {
                        let prev_c = self.drills[prev_did as usize].center;
                        let dx = (center.x - prev_c.x) as f64;
                        let dy = (center.y - prev_c.y) as f64;
                        if dx * dx + dy * dy < same_net_via_min_d2 {
                            same_via_conflict = true;
                            break;
                        }
                    }
                    cur_t = if st.parent >= 0 { self.prev_via[st.parent as usize] } else { -1 };
                }
            }
            if same_via_conflict {
                continue;
            }
            let from_l = self.drills[drill_id].from_layer as usize;
            let to_l = self.drills[drill_id].to_layer as usize;
            let connects_plane = self.drills[drill_id].connects_plane;
            let dist_c = self.ctrl.seg_cost(from_pt, center, layer);
            let rip_c: f64 = self.drills[drill_id]
                .ripup_items
                .iter()
                .map(|&iid| self.ctrl.ripup_cost_for_net(self.board.items[iid as usize].net_no))
                .sum();

            if connects_plane {
                let ng = g_cost + dist_c + self.ctrl.plane_via_cost + rip_c;
                let tidx = self.push_trace(TraceStep {
                    parent: trace_idx,
                    pt: center,
                    layer: layer as u16,
                    kind: TraceStepKind::Via { drill_id: drill_id as u32 },
                });
                let tie = self.next_tie() as u32;
                self.heap.push(HeapEntry {
                    f_cost: ng as f32,
                    g_cost: ng as f32,
                    tie,
                    trace_idx: tidx,
                    action: HeapAction::ReachTarget {
                        item_id: u32::MAX, // plane target
                        pt: center,
                        layer: layer as u8,
                    },
                });
            }

            for tl in from_l..=to_l {
                if tl == layer || !self.board.layers[tl].is_signal {
                    continue;
                }
                let ng = g_cost + dist_c + self.ctrl.via_cost + rip_c;
                if ng + 1e-6 < self.drills[drill_id].best_g_per_layer[tl] {
                    self.drills[drill_id].best_g_per_layer[tl] = ng;
                    let tidx = self.push_trace(TraceStep {
                        parent: trace_idx,
                        pt: center,
                        layer: tl as u16,
                        kind: TraceStepKind::Via { drill_id: drill_id as u32 },
                    });
                    let h = self.heur.estimate(center, tl);
                    let tie = self.next_tie() as u32;
                    self.heap.push(HeapEntry {
                        f_cost: (ng + h) as f32,
                        g_cost: ng as f32,
                        tie,
                        trace_idx: tidx,
                        action: HeapAction::UseDrill {
                            drill_id: drill_id as u32,
                            pt: center,
                            to_layer: tl as u8,
                        },
                    });
                }
            }
        }
    }

    /// Seed the A* search from all items in the start component.
    fn seed_start_component(&mut self, start_items: &[usize]) {
        for &item_id in start_items {
            if !self.board.items[item_id].alive {
                continue;
            }
            let seeds: Vec<(usize, IntPoint)> = match &self.board.items[item_id].kind {
                ItemKind::Pin { center, shapes, .. } => {
                    let mut v = Vec::new();
                    for (l, sh_opt) in shapes.iter().enumerate() {
                        if let Some(sh) = sh_opt {
                            if self.board.layers[l].is_signal {
                                v.push((l, *center));
                                // For elongated SMD pads, also seed near both ends of the long axis
                                // so traces can exit cleanly even on fine-pitch QFNs!
                                let oct = sh.to_octagon(*center);
                                let bx = oct.bounding_box();
                                let w = bx.rx - bx.lx;
                                let h = bx.uy - bx.ly;
                                if w > h * 3 / 2 && w > self.ctrl.trace_hw * 2 {
                                    let dx = w / 3;
                                    v.push((l, IntPoint::new(center.x - dx, center.y)));
                                    v.push((l, IntPoint::new(center.x + dx, center.y)));
                                } else if h > w * 3 / 2 && h > self.ctrl.trace_hw * 2 {
                                    let dy = h / 3;
                                    v.push((l, IntPoint::new(center.x, center.y - dy)));
                                    v.push((l, IntPoint::new(center.x, center.y + dy)));
                                }
                            }
                        }
                    }
                    v
                }
                ItemKind::Via {
                    center,
                    from_layer,
                    to_layer,
                    ..
                } => (*from_layer..=*to_layer)
                    .filter(|&l| self.board.layers[l].is_signal)
                    .map(|l| (l, *center))
                    .collect(),
                ItemKind::Trace { layer, pts, .. } => {
                    if self.board.layers[*layer].is_signal && !pts.is_empty() {
                        let mut v = vec![(*layer, pts[0])];
                        if pts.len() > 1 {
                            v.push((*layer, *pts.last().unwrap()));
                            if pts.len() > 2 {
                                v.push((*layer, pts[pts.len() / 2]));
                            }
                        }
                        v
                    } else {
                        Vec::new()
                    }
                }
                _ => Vec::new(),
            };

            let mut seeded_free = false;
            for &(layer, pt) in &seeds {
                if let Some(rid) = self.find_or_create_room_at(layer, pt) {
                    seeded_free = true;
                    let start_pt = self.rooms[rid]
                        .shape
                        .nearest_point_approx(pt.to_float())
                        .round();
                    let tidx = self.push_trace(TraceStep {
                        parent: -1,
                        pt: start_pt,
                        layer: layer as u16,
                        kind: TraceStepKind::Start { room_id: rid as u32 },
                    });
                    self.expand_from_room(rid, start_pt, 0.0, tidx);
                }
            }
            if !seeded_free && self.ctrl.ripup_allowed {
                for &(layer, pt) in &seeds {
                    for (obs_rid, obs_item_id) in self.find_or_create_obstacle_rooms_at(layer, pt) {
                        let start_pt = self.rooms[obs_rid]
                            .shape
                            .nearest_point_approx(pt.to_float())
                            .round();
                        let tidx = self.push_trace(TraceStep {
                            parent: -1,
                            pt: start_pt,
                            layer: layer as u16,
                            kind: TraceStepKind::Obstacle {
                                room_id: obs_rid as u32,
                                item_id: obs_item_id as u32,
                            },
                        });
                        self.expand_from_room(obs_rid, start_pt, self.ctrl.ripup_costs, tidx);
                    }
                }
            }
        }
    }

    /// Run A* search until minimum-cost target is popped or queue exhausted.
    fn run_search(&mut self) -> Option<FoundPath> {
        let mut expansions = 0usize;
        let mut capped = false;
        while let Some(entry) = self.heap.pop() {
            expansions += 1;
            if expansions > self.ctrl.max_expansions {
                capped = true;
                break;
            }
            let eg = entry.g_cost as f64;
            match entry.action {
                HeapAction::ReachTarget { .. } => {
                    crate::trace::count_search(expansions, 0);
                    return Some(self.reconstruct_path(entry.trace_idx));
                }
                HeapAction::EnterRoom {
                    room_id,
                    pt,
                    door_id,
                    sec_idx,
                    ..
                } => {
                    let did = door_id as usize;
                    let sidx = sec_idx as usize;
                    if eg > self.doors[did].sections[sidx].best_g * (1.0 + 1e-5) + 1e-3 {
                        continue;
                    }
                    self.expand_from_room(room_id as usize, pt, eg, entry.trace_idx);
                }
                HeapAction::ExpandIncomplete {
                    door_id,
                    pt,
                    layer,
                } => {
                    let did = door_id as usize;
                    let l = layer as usize;
                    let (parent_room, seed) = match &mut self.doors[did].kind {
                        DoorKind::Incomplete {
                            parent_room,
                            seed,
                            expanded,
                        } => {
                            if *expanded {
                                continue;
                            }
                            *expanded = true;
                            (*parent_room as usize, *seed)
                        }
                        _ => continue,
                    };
                    let new_rooms = self.complete_free_space_rooms(l, seed);
                    let parent_shape = self.rooms[parent_room].shape;
                    let step_hint = (self.ctrl.trace_hw * 8).max(400);
                    for nrid in new_rooms {
                        let nshape = self.rooms[nrid].shape;
                        let inter = parent_shape.intersection(nshape);
                        if inter.is_empty() {
                            continue;
                        }
                        let pair = (parent_room.min(nrid) as u32, parent_room.max(nrid) as u32);
                        if self.door_pair_set.insert(pair) {
                            let wh = self.board.layers.len() >= 4 && self.board.nets.len() >= 60;
                            let sections = sample_door_sections(inter, step_hint, wh);
                            let ndid = self.doors.len() as u32;
                            self.doors.push(Door {
                                kind: DoorKind::RoomToRoom {
                                    room_a: parent_room as u32,
                                    room_b: nrid as u32,
                                },
                                sections,
                            });
                            self.rooms[parent_room].doors.push(ndid);
                            self.rooms[nrid].doors.push(ndid);
                        }
                        let entry_pt = inter.nearest_point_approx(pt.to_float()).round();
                        let tidx = self.push_trace(TraceStep {
                            parent: entry.trace_idx,
                            pt: entry_pt,
                            layer: l as u16,
                            kind: TraceStepKind::Door { room_id: nrid as u32 },
                        });
                        self.expand_from_room(nrid, entry_pt, eg, tidx);
                    }
                }
                HeapAction::UseDrill {
                    drill_id,
                    to_layer,
                    pt,
                } => {
                    let drid = drill_id as usize;
                    let tl = to_layer as usize;
                    if eg > self.drills[drid].best_g_per_layer[tl] * (1.0 + 1e-5) + 1e-3 {
                        continue;
                    }
                    let target_rid = if let Some(r) = self.drills[drid].layer_rooms[tl] {
                        Some(r as usize)
                    } else {
                        let r = self.find_or_create_room_at(tl, pt);
                        self.drills[drid].layer_rooms[tl] = r.map(|v| v as u32);
                        r
                    };
                    if let Some(rid) = target_rid {
                        let entry_pt = self.rooms[rid]
                            .shape
                            .nearest_point_approx(pt.to_float())
                            .round();
                        let tidx = self.push_trace(TraceStep {
                            parent: entry.trace_idx,
                            pt: entry_pt,
                            layer: tl as u16,
                            kind: TraceStepKind::Door { room_id: rid as u32 },
                        });
                        self.expand_from_room(rid, entry_pt, eg, tidx);
                    } else if self.ctrl.ripup_allowed {
                        for (obs_rid, obs_item_id) in self.find_or_create_obstacle_rooms_at(tl, pt) {
                            let entry_pt = self.rooms[obs_rid]
                                .shape
                                .nearest_point_approx(pt.to_float())
                                .round();
                            let tidx = self.push_trace(TraceStep {
                                parent: entry.trace_idx,
                                pt: entry_pt,
                                layer: tl as u16,
                                kind: TraceStepKind::Obstacle {
                                    room_id: obs_rid as u32,
                                    item_id: obs_item_id as u32,
                                },
                            });
                            self.expand_from_room(obs_rid, entry_pt, eg, tidx);
                        }
                    }
                }
            }
        }
        crate::trace::count_search(expansions, if capped { 2 } else { 1 });
        None
    }

    fn reconstruct_path(&self, end_trace_idx: i32) -> FoundPath {
        let mut steps = Vec::new();
        let mut cur = end_trace_idx;
        while cur >= 0 {
            let st = self.trace_pool[cur as usize];
            steps.push(st);
            cur = st.parent;
        }
        steps.reverse();

        let mut segments: Vec<LayerRun> = Vec::new();
        let mut vias: Vec<IntPoint> = Vec::new();
        let mut ripped_items: HashSet<usize> = HashSet::new();

        let mut cur_layer = steps.first().map(|s| s.layer as usize).unwrap_or(0);
        let mut cur_pts: Vec<(IntPoint, Option<IntOctagon>)> = Vec::new();

        for st in &steps {
            let l = st.layer as usize;
            match st.kind {
                TraceStepKind::Start { room_id } | TraceStepKind::Door { room_id } => {
                    if l != cur_layer && !cur_pts.is_empty() {
                        segments.push(LayerRun {
                            layer: cur_layer,
                            waypoints: std::mem::take(&mut cur_pts),
                        });
                        cur_layer = l;
                    }
                    cur_pts.push((st.pt, Some(self.rooms[room_id as usize].shape)));
                }
                TraceStepKind::Obstacle { room_id, item_id } => {
                    ripped_items.insert(item_id as usize);
                    cur_pts.push((st.pt, Some(self.rooms[room_id as usize].shape)));
                }
                TraceStepKind::Via { drill_id } => {
                    let drill = &self.drills[drill_id as usize];
                    for &rid in &drill.ripup_items {
                        ripped_items.insert(rid as usize);
                    }
                    // Finish current layer run at via center
                    cur_pts.push((drill.center, None));
                    if cur_pts.len() >= 2 {
                        segments.push(LayerRun {
                            layer: cur_layer,
                            waypoints: std::mem::take(&mut cur_pts),
                        });
                    } else {
                        cur_pts.clear();
                    }
                    vias.push(drill.center);
                    cur_layer = l;
                    // Start next layer run at via center
                    cur_pts.push((drill.center, None));
                }
                TraceStepKind::Target { .. } => {
                    cur_pts.push((st.pt, None));
                }
            }
        }
        if cur_pts.len() >= 2 {
            segments.push(LayerRun {
                layer: cur_layer,
                waypoints: cur_pts,
            });
        }

        FoundPath {
            runs: segments,
            vias,
            ripped_items,
        }
    }
}

struct LayerRun {
    layer: usize,
    waypoints: Vec<(IntPoint, Option<IntOctagon>)>,
}

struct FoundPath {
    runs: Vec<LayerRun>,
    vias: Vec<IntPoint>,
    ripped_items: HashSet<usize>,
}

/// Connect `a` to `b` with a 45-degree polyline strictly inside convex octagon `oct` (up to recursion depth 4).
fn connect_45_inside_oct(a: IntPoint, b: IntPoint, oct: IntOctagon, depth: u8, out: &mut Vec<IntPoint>) {
    if a == b {
        return;
    }
    let dx = (b.x - a.x).abs();
    let dy = (b.y - a.y).abs();
    if dx == 0 || dy == 0 || dx == dy {
        out.push(b);
        return;
    }
    if let Some(m) = elbow_45(a, b, false) {
        if oct.contains_point(m) {
            out.push(m);
            out.push(b);
            return;
        }
    }
    if let Some(m) = elbow_45(a, b, true) {
        if oct.contains_point(m) {
            out.push(m);
            out.push(b);
            return;
        }
    }
    if depth >= 4 || dx.max(dy) <= 4 {
        // Fallback: straight line or single ortho-diag elbow
        if let Some(m) = elbow_45(a, b, false) {
            out.push(m);
        }
        out.push(b);
        return;
    }
    let mid = IntPoint::new((a.x + b.x) / 2, (a.y + b.y) / 2);
    connect_45_inside_oct(a, mid, oct, depth + 1, out);
    connect_45_inside_oct(mid, b, oct, depth + 1, out);
}

/// Remove consecutive duplicate and collinear points from a 45-degree polyline.
pub fn simplify_polyline_45(pts: &[IntPoint]) -> Vec<IntPoint> {
    let mut dedup: Vec<IntPoint> = Vec::with_capacity(pts.len());
    for &p in pts {
        if dedup.last() != Some(&p) {
            dedup.push(p);
        }
    }
    if dedup.len() <= 2 {
        return dedup;
    }
    let mut out: Vec<IntPoint> = Vec::with_capacity(dedup.len());
    out.push(dedup[0]);
    for i in 1..(dedup.len() - 1) {
        let a = *out.last().unwrap();
        let b = dedup[i];
        let c = dedup[i + 1];
        let dx1 = (b.x - a.x) as i64;
        let dy1 = (b.y - a.y) as i64;
        let dx2 = (c.x - b.x) as i64;
        let dy2 = (c.y - b.y) as i64;
        // Collinear in same direction -> skip b
        if dx1 * dy2 == dy1 * dx2 && (dx1 * dx2 + dy1 * dy2) >= 0 {
            continue;
        }
        out.push(b);
    }
    out.push(*dedup.last().unwrap());
    out
}

/// Fast exact-DRC 8-direction local micro-A* between two close waypoints `a` and `b`.
/// Used as a surgical fallback inside `build_clean_run_45` when simple 1/2-segment 45° elbows
/// graze a fixed pad or via along a tight corridor (e.g. QFN escapes and S-curves).
#[allow(clippy::too_many_arguments)]
fn micro_connect_45(
    board: &mut Board,
    a: IntPoint,
    b: IntPoint,
    half_width: i32,
    layer: usize,
    net_no: i32,
    cl_class: usize,
    ignore: &HashSet<usize>,
    scratch: &mut Vec<i32>,
) -> Option<Vec<IntPoint>> {
    if !board.reuse_item_ids {
        return None;
    }
    let dist = a.dist(b);
    if dist < 2.0 || dist > (half_width as f64) * 120.0 {
        return None;
    }
    let step = ((dist / 16.0).clamp((half_width as f64) * 0.55, (half_width as f64) * 1.15))
        .round()
        .max(250.0) as i32;
    let pad = step * 10;
    let lx = a.x.min(b.x) - pad;
    let rx = a.x.max(b.x) + pad;
    let ly = a.y.min(b.y) - pad;
    let uy = a.y.max(b.y) + pad;

    const D8: [(i32, i32, u32); 8] = [
        (1, 0, 100),
        (-1, 0, 100),
        (0, 1, 100),
        (0, -1, 100),
        (1, 1, 141),
        (1, -1, 141),
        (-1, 1, 141),
        (-1, -1, 141),
    ];
    let h_fn = |p: IntPoint| -> u32 {
        let dx = ((p.x - b.x).abs() as f64) / (step as f64);
        let dy = ((p.y - b.y).abs() as f64) / (step as f64);
        let mn = dx.min(dy);
        let mx = dx.max(dy);
        ((mx - mn) * 100.0 + mn * 141.0).round() as u32
    };

    let mut g_map: HashMap<(i16, i16), u32> = HashMap::with_capacity(256);
    let mut p_map: HashMap<(i16, i16), (i16, i16)> = HashMap::with_capacity(256);
    let mut closed: HashSet<(i16, i16)> = HashSet::with_capacity(256);
    let mut heap: BinaryHeap<std::cmp::Reverse<(u32, i16, i16)>> = BinaryHeap::with_capacity(256);

    g_map.insert((0, 0), 0);
    heap.push(std::cmp::Reverse((h_fn(a), 0, 0)));

    let mut pops = 0usize;
    while let Some(std::cmp::Reverse((_, ix, iy))) = heap.pop() {
        let key = (ix, iy);
        if !closed.insert(key) {
            continue;
        }
        pops += 1;
        if pops > 360 {
            break;
        }
        let gu = g_map[&key];
        let cur = IntPoint::new(a.x + (ix as i32) * step, a.y + (iy as i32) * step);

        // Check if we can cleanly connect `cur -> b` directly or via either 45° elbow!
        let mut finish_tail: Option<Vec<IntPoint>> = None;
        let dx = (b.x - cur.x).abs();
        let dy = (b.y - cur.y).abs();
        if (dx == 0 || dy == 0 || dx == dy)
            && board.check_trace_segment_clear(cur, b, half_width, layer, net_no, cl_class, ignore, scratch)
        {
            finish_tail = Some(vec![b]);
        } else if dx.max(dy) <= step * 16 {
            for of in [false, true] {
                if let Some(m) = elbow_45(cur, b, of) {
                    if board.check_trace_segment_clear(cur, m, half_width, layer, net_no, cl_class, ignore, scratch)
                        && board.check_trace_segment_clear(m, b, half_width, layer, net_no, cl_class, ignore, scratch)
                    {
                        finish_tail = Some(vec![m, b]);
                        break;
                    }
                }
            }
        }
        if let Some(tail) = finish_tail {
            let mut path = Vec::new();
            let mut k = key;
            loop {
                path.push(IntPoint::new(a.x + (k.0 as i32) * step, a.y + (k.1 as i32) * step));
                if let Some(&pk) = p_map.get(&k) {
                    k = pk;
                } else {
                    break;
                }
            }
            path.reverse();
            path.extend(tail);
            return Some(path);
        }

        for &(ddx, ddy, sc) in &D8 {
            let nx = ix + ddx as i16;
            let ny = iy + ddy as i16;
            let nkey = (nx, ny);
            if closed.contains(&nkey) {
                continue;
            }
            let npt = IntPoint::new(a.x + (nx as i32) * step, a.y + (ny as i32) * step);
            if npt.x < lx || npt.x > rx || npt.y < ly || npt.y > uy {
                continue;
            }
            let ng = gu.saturating_add(sc);
            if g_map.get(&nkey).copied().unwrap_or(u32::MAX) <= ng {
                continue;
            }
            if !board.check_trace_segment_clear(cur, npt, half_width, layer, net_no, cl_class, ignore, scratch) {
                continue;
            }
            g_map.insert(nkey, ng);
            p_map.insert(nkey, key);
            heap.push(std::cmp::Reverse((ng.saturating_add(h_fn(npt)), nx, ny)));
        }
    }
    None
}

/// Build a clean, DRC-checked 45-degree polyline for a `LayerRun` using greedy 45-degree shortcuts.
fn build_clean_run_45(
    board: &mut Board,
    run: &LayerRun,
    half_width: i32,
    net_no: i32,
    cl_class: usize,
    ignore: &HashSet<usize>,
    scratch: &mut Vec<i32>,
) -> Option<Vec<IntPoint>> {
    if run.waypoints.len() < 2 {
        return None;
    }
    // Step 1: Expand waypoints inside each room into a raw 45-degree polyline,
    // preferring elbows that pass exact DRC clearance (skipping/nudging any bad intermediate
    // door waypoint that grazes an obstacle wall or octagon corner!).
    let mut raw: Vec<IntPoint> = Vec::with_capacity(run.waypoints.len() * 2);
    raw.push(run.waypoints[0].0);
    let n_wp = run.waypoints.len();
    for wp_idx in 1..n_wp {
        let a = *raw.last().unwrap();
        let mut b = run.waypoints[wp_idx].0;
        let is_intermediate = wp_idx + 1 < n_wp;
        if a == b {
            continue;
        }
        // If an intermediate door waypoint is itself inside a clearance halo, nudge it into clear
        // space inside its room or skip it cleanly so `a` connects to the next valid waypoint!
        if board.reuse_item_ids
            && is_intermediate
            && !board.check_trace_segment_clear(b, b, half_width, run.layer, net_no, cl_class, ignore, scratch)
        {
            let mut nudged = None;
            let room_oct = run.waypoints[wp_idx].1.or(run.waypoints[wp_idx - 1].1);
            if let Some(oct) = room_oct {
                let c = oct.center();
                if board.check_trace_segment_clear(c, c, half_width, run.layer, net_no, cl_class, ignore, scratch) {
                    nudged = Some(c);
                }
            }
            if nudged.is_none() {
                let d1 = half_width.max(250);
                'nudge: for mult in [1, 2, 3] {
                    let s = d1 * mult;
                    for (ddx, ddy) in [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)] {
                        let cand = IntPoint::new(b.x + ddx * s, b.y + ddy * s);
                        if board.check_trace_segment_clear(cand, cand, half_width, run.layer, net_no, cl_class, ignore, scratch) {
                            nudged = Some(cand);
                            break 'nudge;
                        }
                    }
                }
            }
            if let Some(nb) = nudged {
                b = nb;
            } else {
                continue;
            }
        }
        // Try direct 1-segment or either 2-segment 45-degree elbow that clears exact DRC first!
        let dx = (b.x - a.x).abs();
        let dy = (b.y - a.y).abs();
        if (dx == 0 || dy == 0 || dx == dy)
            && board.check_trace_segment_clear(a, b, half_width, run.layer, net_no, cl_class, ignore, scratch)
        {
            raw.push(b);
            continue;
        }
        let mut elbow_ok = None;
        for ortho_first in [false, true] {
            if let Some(m) = elbow_45(a, b, ortho_first) {
                if board.check_trace_segment_clear(a, m, half_width, run.layer, net_no, cl_class, ignore, scratch)
                    && board.check_trace_segment_clear(m, b, half_width, run.layer, net_no, cl_class, ignore, scratch)
                {
                    elbow_ok = Some(m);
                    break;
                }
            }
        }
        if let Some(m) = elbow_ok {
            raw.push(m);
            raw.push(b);
            continue;
        }
        // Try routing via room center (strictly interior to the convex free-space room, away from pin walls!)
        let mut routed_via_center = false;
        if let Some(oct) = run.waypoints[wp_idx - 1].1.or(run.waypoints[wp_idx].1) {
            let c = oct.center();
            if c != a && c != b {
                let mut part1: Option<Vec<IntPoint>> = None;
                let mut part2: Option<Vec<IntPoint>> = None;
                for (p_from, p_to, slot) in [(a, c, &mut part1), (c, b, &mut part2)] {
                    let ddx = (p_to.x - p_from.x).abs();
                    let ddy = (p_to.y - p_from.y).abs();
                    if (ddx == 0 || ddy == 0 || ddx == ddy)
                        && board.check_trace_segment_clear(p_from, p_to, half_width, run.layer, net_no, cl_class, ignore, scratch)
                    {
                        *slot = Some(vec![p_to]);
                    } else {
                        for of in [false, true] {
                            if let Some(m) = elbow_45(p_from, p_to, of) {
                                if board.check_trace_segment_clear(p_from, m, half_width, run.layer, net_no, cl_class, ignore, scratch)
                                    && board.check_trace_segment_clear(m, p_to, half_width, run.layer, net_no, cl_class, ignore, scratch)
                                {
                                    *slot = Some(vec![m, p_to]);
                                    break;
                                }
                            }
                        }
                    }
                }
                if let (Some(p1), Some(p2)) = (part1, part2) {
                    raw.extend(p1);
                    raw.extend(p2);
                    routed_via_center = true;
                }
            }
            if !routed_via_center {
                // Try cardinal axis-aligned approach to `b` AND escape from `a` (exiting/entering fine-pitch QFN pad rows!)
                let mut axis_ok = false;
                let step_base = if board.reuse_item_ids {
                    (half_width * 2).max(200)
                } else {
                    (half_width * 4).max(300)
                };
                let mults: &[i32] = if board.reuse_item_ids {
                    &[1, 2, 4, 6, 10]
                } else {
                    &[1, 2, 4]
                };
                'axis_b: for &mult in mults {
                    let dist = step_base * mult;
                    for (ddx, ddy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                        let p_esc = IntPoint::new(b.x + ddx * dist, b.y + ddy * dist);
                        if !board.check_trace_segment_clear(
                            p_esc, b, half_width, run.layer, net_no, cl_class, ignore, scratch,
                        ) {
                            continue;
                        }
                        let adx = (p_esc.x - a.x).abs();
                        let ady = (p_esc.y - a.y).abs();
                        if (adx == 0 || ady == 0 || adx == ady)
                            && board.check_trace_segment_clear(
                                a, p_esc, half_width, run.layer, net_no, cl_class, ignore, scratch,
                            )
                        {
                            raw.push(p_esc);
                            raw.push(b);
                            axis_ok = true;
                            break 'axis_b;
                        }
                        for of in [false, true] {
                            if let Some(m) = elbow_45(a, p_esc, of) {
                                if board.check_trace_segment_clear(
                                    a, m, half_width, run.layer, net_no, cl_class, ignore, scratch,
                                ) && board.check_trace_segment_clear(
                                    m, p_esc, half_width, run.layer, net_no, cl_class, ignore, scratch,
                                ) {
                                    raw.push(m);
                                    raw.push(p_esc);
                                    raw.push(b);
                                    axis_ok = true;
                                    break 'axis_b;
                                }
                            }
                        }
                    }
                }
                if !axis_ok && board.reuse_item_ids {
                    'axis_a: for mult in [1, 2, 4, 6, 10] {
                        let dist = step_base * mult;
                        for (ddx, ddy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                            let p_esc = IntPoint::new(a.x + ddx * dist, a.y + ddy * dist);
                            if !board.check_trace_segment_clear(
                                a, p_esc, half_width, run.layer, net_no, cl_class, ignore, scratch,
                            ) {
                                continue;
                            }
                            let bdx = (b.x - p_esc.x).abs();
                            let bdy = (b.y - p_esc.y).abs();
                            if (bdx == 0 || bdy == 0 || bdx == bdy)
                                && board.check_trace_segment_clear(
                                    p_esc, b, half_width, run.layer, net_no, cl_class, ignore, scratch,
                                )
                            {
                                raw.push(p_esc);
                                raw.push(b);
                                axis_ok = true;
                                break 'axis_a;
                            }
                            for of in [false, true] {
                                if let Some(m) = elbow_45(p_esc, b, of) {
                                    if board.check_trace_segment_clear(
                                        p_esc, m, half_width, run.layer, net_no, cl_class, ignore, scratch,
                                    ) && board.check_trace_segment_clear(
                                        m, b, half_width, run.layer, net_no, cl_class, ignore, scratch,
                                    ) {
                                        raw.push(p_esc);
                                        raw.push(m);
                                        raw.push(b);
                                        axis_ok = true;
                                        break 'axis_a;
                                    }
                                }
                            }
                        }
                    }
                }
                if !axis_ok {
                    // Exact DRC-checked local 8-direction micro-A* fallback between `a` and `b`
                    // (resolves S-curves, Z-jogs, and tight QFN pad escapes around nearby fixed vias!).
                    if let Some(micro) = micro_connect_45(
                        board, a, b, half_width, run.layer, net_no, cl_class, ignore, scratch,
                    ) {
                        raw.extend(micro.into_iter().skip(1));
                    } else if !is_intermediate || !board.reuse_item_ids {
                        connect_45_inside_oct(a, b, oct, 0, &mut raw);
                    }
                }
            }
        } else if let Some(micro) = micro_connect_45(
            board, a, b, half_width, run.layer, net_no, cl_class, ignore, scratch,
        ) {
            raw.extend(micro.into_iter().skip(1));
        } else if !is_intermediate || !board.reuse_item_ids {
            if let Some(m) = elbow_45(a, b, false) {
                raw.push(m);
            }
            raw.push(b);
        }
    }
    let raw = simplify_polyline_45(&raw);
    if raw.len() < 2 {
        return None;
    }

    // Step 2: Greedy 45-degree shortcutting directly verified by exact board clearance!
    let mut short: Vec<IntPoint> = Vec::with_capacity(raw.len());
    let mut i = 0usize;
    short.push(raw[0]);
    while i + 1 < raw.len() {
        let a = raw[i];
        let mut jumped = false;
        // Try jumping as far forward as possible with a single 45° or 2-segment 45° elbow
        for j in ((i + 1)..raw.len()).rev() {
            let b = raw[j];
            if a == b {
                i = j;
                jumped = true;
                break;
            }
            let dx = (b.x - a.x).abs();
            let dy = (b.y - a.y).abs();
            if dx == 0 || dy == 0 || dx == dy {
                if board.check_trace_segment_clear(a, b, half_width, run.layer, net_no, cl_class, ignore, scratch) {
                    short.push(b);
                    i = j;
                    jumped = true;
                    break;
                }
            } else {
                // Try both 45-degree elbows (diag-first and ortho-first)
                let mut ok_mid = None;
                for ortho_first in [false, true] {
                    if let Some(m) = elbow_45(a, b, ortho_first) {
                        if board.check_trace_segment_clear(a, m, half_width, run.layer, net_no, cl_class, ignore, scratch)
                            && board.check_trace_segment_clear(m, b, half_width, run.layer, net_no, cl_class, ignore, scratch)
                        {
                            ok_mid = Some(m);
                            break;
                        }
                    }
                }
                if let Some(m) = ok_mid {
                    short.push(m);
                    short.push(b);
                    i = j;
                    jumped = true;
                    break;
                }
            }
        }
        if !jumped {
            // Even single step raw[i] -> raw[i+1] failed exact DRC check!
            // Try direct straight segment, or local exact-DRC micro-A* jumping up to 4 waypoints ahead!
            let b = raw[i + 1];
            if board.check_trace_segment_clear(a, b, half_width, run.layer, net_no, cl_class, ignore, scratch) {
                short.push(b);
                i += 1;
            } else {
                let mut rescued = false;
                let max_k = (i + 4).min(raw.len() - 1);
                for (k, &rk) in raw.iter().enumerate().take(max_k + 1).skip(i + 1) {
                    if let Some(micro) = micro_connect_45(
                        board, a, rk, half_width, run.layer, net_no, cl_class, ignore, scratch,
                    ) {
                        short.extend(micro.into_iter().skip(1));
                        i = k;
                        rescued = true;
                        break;
                    }
                }
                if !rescued {
                    return None;
                }
            }
        }
    }
    let clean = simplify_polyline_45(&short);
    if clean.len() < 2 {
        return None;
    }
    // Final verification of every segment
    for w in clean.windows(2) {
        if !board.check_trace_segment_clear(w[0], w[1], half_width, run.layer, net_no, cl_class, ignore, scratch) {
            return None;
        }
    }
    Some(clean)
}

/// Collect all routable items belonging to the connected components of `seed_items` (so ripping rips whole connections cleanly).
fn expand_ripup_set(board: &Board, seed_items: &HashSet<usize>) -> Vec<usize> {
    let mut to_rip: HashSet<usize> = HashSet::new();
    let mut nets_seen: HashSet<i32> = HashSet::new();
    for &id in seed_items {
        if board.items[id].is_routable() {
            to_rip.insert(id);
            nets_seen.insert(board.items[id].net_no);
        }
    }
    // For each touched net, also include any unfixed traces/vias directly connected to the ripped items
    // (stops at Pins or Fixed items so we don't nuke the whole net unnecessarily!)
    let mut queue: Vec<usize> = to_rip.iter().copied().collect();
    while let Some(cur_id) = queue.pop() {
        let net_no = board.items[cur_id].net_no;
        if net_no <= 0 {
            continue;
        }
        let cur_shapes = board.items[cur_id].uncompensated_shapes(&board.padstacks);
        // Find adjacent unfixed items of the same net that only connect via cur_id (simple chain expansion)
        for other in board.net_items(net_no) {
            if !other.is_routable() || other.net_no != net_no || to_rip.contains(&other.id) {
                continue;
            }
            // Only cascade if `other` is a trace whose endpoint touches `cur_id`
            if let ItemKind::Trace { layer, pts, .. } = &other.kind {
                if let (Some(&p0), Some(&p1)) = (pts.first(), pts.last()) {
                    let touches = cur_shapes.iter().any(|&(l, oct)| {
                        l == *layer
                            && (oct.offset(2.0).contains_point(p0)
                                || oct.offset(2.0).contains_point(p1))
                    });
                    if touches {
                        to_rip.insert(other.id);
                        queue.push(other.id);
                    }
                }
            }
        }
    }
    let mut out: Vec<usize> = to_rip.into_iter().collect();
    out.sort_unstable();
    out
}

/// Snapshot of a removed item for atomic rollback if insertion fails DRC verification.
struct RemovedItemBackup {
    net_no: i32,
    clearance_class: usize,
    fixed: FixedState,
    kind: ItemKind,
}

/// Route one open connection of `net_no` (joining `start_comp` to any other component of `net_no`).
pub fn autoroute_connection(
    board: &mut Board,
    ctrl: AutorouteControl,
    start_comp: &[usize],
    target_comps: &[Vec<usize>],
) -> RouteOutcome {
    if start_comp.is_empty() || target_comps.is_empty() {
        return RouteOutcome::AlreadyConnected;
    }

    let mut target_items: HashSet<usize> = HashSet::new();
    let mut target_has_plane = false;
    let plane_layers = board.nets[ctrl.net_no as usize].plane_layers.clone();
    for comp in target_comps {
        for &id in comp {
            target_items.insert(id);
            if !plane_layers.is_empty() {
                match &board.items[id].kind {
                    ItemKind::Via { from_layer, to_layer, .. } => {
                        if plane_layers.iter().any(|&pl| pl >= *from_layer && pl <= *to_layer) {
                            target_has_plane = true;
                        }
                    }
                    ItemKind::Pin { shapes, .. }
                        if plane_layers.iter().any(|&pl| shapes.get(pl).and_then(|s| s.as_ref()).is_some()) => {
                            target_has_plane = true;
                        }
                    _ => {}
                }
            }
        }
    }

    // Run expansion-room + A* maze search (session drops and cleans all temporary room leaves on exit)
    let (found_opt, statically_blocked) = {
        let mut session = SearchSession::new(board, ctrl.clone(), target_items, target_has_plane);
        session.seed_start_component(start_comp);
        let init_rooms = session.rooms.len();
        let res = session.run_search();
        let blocked = res.is_none() && (init_rooms == 0 || session.heap.is_empty());
        (res, blocked)
    };

    let Some(found) = found_opt else {
        if ctrl.ripup_allowed && statically_blocked {
            return RouteOutcome::StaticallyBlocked;
        }
        return RouteOutcome::NotFound;
    };

    // Expand ripped items cleanly and back them up for atomic rollback
    let rip_ids = if !found.ripped_items.is_empty() {
        expand_ripup_set(board, &found.ripped_items)
    } else {
        Vec::new()
    };
    let mut ripped_nets_set: HashSet<i32> = HashSet::new();
    let mut backups: Vec<RemovedItemBackup> = Vec::with_capacity(rip_ids.len());
    for &rid in &rip_ids {
        let it = &board.items[rid];
        if it.alive && it.is_routable() {
            ripped_nets_set.insert(it.net_no);
            backups.push(RemovedItemBackup {
                net_no: it.net_no,
                clearance_class: it.clearance_class,
                fixed: it.fixed,
                kind: it.kind.clone(),
            });
            board.remove_item(rid);
        }
    }

    // Validate and build all vias & 45-degree trace runs against exact board clearance.
    // If a 45-degree corner grazes <= 6 extra unfixed rippable items (and ripup is allowed),
    // cleanly rip those grazing blockers and retry once (100% atomic rollback on any fixed blocker!).
    let empty_ignore = HashSet::new();
    let mut scratch = Vec::with_capacity(64);
    let mut built_traces: Vec<(usize, Vec<IntPoint>)> = Vec::with_capacity(found.runs.len());
    let mut all_ok = false;

    for attempt in 0..2 {
        all_ok = true;
        built_traces.clear();
        let mut failed_via_idxs: Vec<usize> = Vec::new();
        for (vi, &vp) in found.vias.iter().enumerate() {
            if !board.check_via_clear(vp, ctrl.via_ps_idx, ctrl.net_no, ctrl.cl_class, &empty_ignore, &mut scratch) {
                all_ok = false;
                failed_via_idxs.push(vi);
            }
        }
        let mut failed_run_idxs: Vec<usize> = Vec::new();
        if all_ok {
            for (ri, run) in found.runs.iter().enumerate() {
                if let Some(pts) = build_clean_run_45(
                    board,
                    run,
                    ctrl.trace_hw,
                    ctrl.net_no,
                    ctrl.cl_class,
                    &empty_ignore,
                    &mut scratch,
                ) {
                    built_traces.push((run.layer, pts));
                } else {
                    all_ok = false;
                    failed_run_idxs.push(ri);
                }
            }
        }
        if all_ok || attempt == 1 || !ctrl.ripup_allowed {
            break;
        }
        let mut extra_seeds: HashSet<usize> = HashSet::new();
        let mut hit_fixed = false;
        for &vi in &failed_via_idxs {
            let vp = found.vias[vi];
            if let Some(blks) = board.find_via_blockers(
                vp,
                ctrl.via_ps_idx,
                ctrl.net_no,
                ctrl.cl_class,
                &empty_ignore,
                &mut scratch,
            ) {
                for b in blks {
                    extra_seeds.insert(b);
                }
            } else {
                hit_fixed = true;
                break;
            }
        }
        if !hit_fixed {
            'scan: for &ri in &failed_run_idxs {
                let run = &found.runs[ri];
                if run.waypoints.len() < 2 {
                    continue;
                }
                let mut raw: Vec<IntPoint> = Vec::with_capacity(run.waypoints.len() * 2);
                raw.push(run.waypoints[0].0);
                for w in run.waypoints.windows(2) {
                    let a = *raw.last().unwrap();
                    let b = w[1].0;
                    if a == b {
                        continue;
                    }
                    let mut seg_ok = false;
                    let dx = (b.x - a.x).abs();
                    let dy = (b.y - a.y).abs();
                    if (dx == 0 || dy == 0 || dx == dy)
                        && board.check_trace_segment_clear(a, b, ctrl.trace_hw, run.layer, ctrl.net_no, ctrl.cl_class, &empty_ignore, &mut scratch)
                    {
                        raw.push(b);
                        seg_ok = true;
                    } else {
                        for of in [false, true] {
                            if let Some(m) = elbow_45(a, b, of) {
                                if board.check_trace_segment_clear(a, m, ctrl.trace_hw, run.layer, ctrl.net_no, ctrl.cl_class, &empty_ignore, &mut scratch)
                                    && board.check_trace_segment_clear(m, b, ctrl.trace_hw, run.layer, ctrl.net_no, ctrl.cl_class, &empty_ignore, &mut scratch)
                                {
                                    raw.push(m);
                                    raw.push(b);
                                    seg_ok = true;
                                    break;
                                }
                            }
                        }
                    }
                    if !seg_ok {
                        if let Some(oct) = w[0].1.or(w[1].1) {
                            connect_45_inside_oct(a, b, oct, 0, &mut raw);
                        } else {
                            if let Some(m) = elbow_45(a, b, false) {
                                raw.push(m);
                            }
                            raw.push(b);
                        }
                    }
                }
                let raw = simplify_polyline_45(&raw);
                for w in raw.windows(2) {
                    if let Some(blks) = board.find_trace_segment_blockers(
                        w[0],
                        w[1],
                        ctrl.trace_hw,
                        run.layer,
                        ctrl.net_no,
                        ctrl.cl_class,
                        &empty_ignore,
                        &mut scratch,
                    ) {
                        for b in blks {
                            extra_seeds.insert(b);
                        }
                    } else {
                        hit_fixed = true;
                        break 'scan;
                    }
                }
            }
        }
        if hit_fixed || extra_seeds.is_empty() || extra_seeds.len() > 8 {
            break;
        }
        let extra_rip = expand_ripup_set(board, &extra_seeds);
        for &rid in &extra_rip {
            let it = &board.items[rid];
            if it.alive && it.is_routable() {
                ripped_nets_set.insert(it.net_no);
                backups.push(RemovedItemBackup {
                    net_no: it.net_no,
                    clearance_class: it.clearance_class,
                    fixed: it.fixed,
                    kind: it.kind.clone(),
                });
                board.remove_item(rid);
            }
        }
    }

    // Verify no two newly-placed vias in this path violate same-net hole-to-hole spacing!
    if all_ok && found.vias.len() >= 2 {
        let fl = board.padstacks[ctrl.via_ps_idx].from_layer();
        let tl = board.padstacks[ctrl.via_ps_idx].to_layer();
        let vr = (fl..=tl)
            .map(|l| board.padstacks[ctrl.via_ps_idx].radius_on(l))
            .max()
            .unwrap_or(0) as f64;
        let min_d = 2.0 * vr + (board.clearance.default_clearance as f64);
        let min_d2 = min_d * min_d;
        'via_pair: for i in 0..found.vias.len() {
            for j in (i + 1)..found.vias.len() {
                let dx = (found.vias[i].x - found.vias[j].x) as f64;
                let dy = (found.vias[i].y - found.vias[j].y) as f64;
                if dx * dx + dy * dy < min_d2 {
                    all_ok = false;
                    break 'via_pair;
                }
            }
        }
    }

    if !all_ok || (built_traces.is_empty() && found.vias.is_empty()) {
        // Atomic rollback: restore every ripped item so board stays 100% consistent!
        for bk in backups {
            board.insert_item(Item {
                id: 0,
                net_no: bk.net_no,
                clearance_class: bk.clearance_class,
                fixed: bk.fixed,
                alive: true,
                kind: bk.kind,
                leaf_ids: Vec::new(),
            });
        }
        if ctrl.ripup_allowed && statically_blocked {
            return RouteOutcome::StaticallyBlocked;
        }
        return RouteOutcome::NotFound;
    }

    // Commit vias & traces to Board!
    let from_l = board.padstacks[ctrl.via_ps_idx].from_layer();
    let to_l = board.padstacks[ctrl.via_ps_idx].to_layer();
    for vp in found.vias {
        board.insert_item(Item {
            id: 0,
            net_no: ctrl.net_no,
            clearance_class: ctrl.cl_class,
            fixed: FixedState::Unfixed,
            alive: true,
            kind: ItemKind::Via {
                center: vp,
                padstack_idx: ctrl.via_ps_idx,
                from_layer: from_l,
                to_layer: to_l,
            },
            leaf_ids: Vec::new(),
        });
    }
    for (layer, pts) in built_traces {
        board.insert_item(Item {
            id: 0,
            net_no: ctrl.net_no,
            clearance_class: ctrl.cl_class,
            fixed: FixedState::Unfixed,
            alive: true,
            kind: ItemKind::Trace {
                layer,
                half_width: ctrl.trace_hw,
                pts,
            },
            leaf_ids: Vec::new(),
        });
    }

    RouteOutcome::Routed {
        ripped_nets: ripped_nets_set.len(),
    }
}
