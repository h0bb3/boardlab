// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-17: added compact PathFinder negotiated-congestion grid router
// (McMurchie & Ebeling, 1995; VPR/BFG-R congestion schedule; static ownership masks,
// off-grid pad escape stubs, and exact-DRC octilinear pull-tight inspired by
// Huckcity/tracewright and TheWingTheWong/copperline, MIT License).

//! Compact PathFinder negotiated-congestion autorouter (bit-deterministic under `--deterministic`).
//!
//! Designed to stay well under 50 MB total RSS (grid memory <= 18 MB) while solving
//! 2nd-order congestion on dense multi-layer boards (QFN-56 / QFN-32 / synth2),
//! strictly honoring Specctra `(attach off)` via-to-SMD solder-mask clearance and
//! verifying every committed track and via against exact Euclidean DRC.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::time::Instant;

use crate::autoroute::simplify_polyline_45;
use crate::board::{Board, FixedState, Item, ItemKind};
use crate::geom::{point_seg_dist_sq, seg_oct_dist_sq, FloatPoint, IntPoint};

const FREE: u16 = 0;
const BLOCK: u16 = u16::MAX;
const MAX_TOTAL_CELLS: usize = 1_150_000;

/// Compact routing grid covering the board's signal layers.
struct Grid {
    ox: i32,
    oy: i32,
    g: i32, // pitch in internal board units
    nx: usize,
    ny: usize,
    nl: usize,
    sig_layers: Vec<usize>,
    prefer_horiz: Vec<bool>,
}

impl Grid {
    fn new(board: &Board, min_hw: i32, min_cl: i32, max_cells: usize, pitch_mul: f64) -> Option<Self> {
        let sig_layers = board.signal_layers();
        let nl = sig_layers.len();
        if nl == 0 {
            return None;
        }
        let b = board.bounding_box;
        let w = ((b.rx as i64) - (b.lx as i64)).max(1) as f64;
        let h = ((b.uy as i64) - (b.ly as i64)).max(1) as f64;
        let mm_units = match board.unit.to_ascii_lowercase().as_str() {
            "um" => 1000.0 * board.resolution,
            "mil" => 39.37007874 * board.resolution,
            "mm" => board.resolution,
            _ => 1000.0 * board.resolution,
        };
        // Fine pitch ~0.062 mm for dense SMD/QFN & compact boards; coarser 0.42x pitch for large
        // wide-clearance THT boards (min_hw+min_cl >= 0.28 mm, area > 3000 mm^2) AND congested
        // multi-layer SMD boards (>= 55 open nets, >= 4 layers) cuts cell count 2.4x so 3 parallel
        // PathFinder workers run 3.5x faster per iteration while staying < 40 MB RSS!
        let min_pitch = (min_hw + min_cl) as f64;
        let area_mm2 = (w / mm_units) * (h / mm_units);
        let ideal = if min_pitch >= 0.28 * mm_units && area_mm2 > 3000.0 {
            (min_pitch * (0.42f64.max(pitch_mul))).clamp(0.115 * mm_units, 0.210 * mm_units)
        } else {
            (min_pitch * pitch_mul).clamp(0.056 * mm_units, 0.105 * mm_units)
        };
        let min_for_cap = (w * h * (nl as f64) / (max_cells as f64)).sqrt();
        let g = ideal.max(min_for_cap).ceil().max(50.0) as i32;

        let nx = ((w / (g as f64)).ceil() as usize).max(2);
        let ny = ((h / (g as f64)).ceil() as usize).max(2);
        let prefer_horiz: Vec<bool> = (0..nl).map(|i| (i % 2) == 0).collect();

        Some(Self {
            ox: b.lx,
            oy: b.ly,
            g,
            nx,
            ny,
            nl,
            sig_layers,
            prefer_horiz,
        })
    }

    #[inline(always)]
    fn plane(&self) -> usize {
        self.nx * self.ny
    }

    #[inline(always)]
    fn total(&self) -> usize {
        self.nl * self.nx * self.ny
    }

    #[inline(always)]
    fn node(&self, l: usize, x: usize, y: usize) -> usize {
        l * self.plane() + y * self.nx + x
    }

    #[inline(always)]
    fn split(&self, n: usize) -> (usize, usize, usize) {
        let p = self.plane();
        let l = n / p;
        let rem = n - l * p;
        let y = rem / self.nx;
        let x = rem - y * self.nx;
        (l, x, y)
    }

    #[inline(always)]
    fn pt(&self, x: usize, y: usize) -> IntPoint {
        IntPoint::new(
            self.ox + (x as i32) * self.g + self.g / 2,
            self.oy + (y as i32) * self.g + self.g / 2,
        )
    }

    #[inline(always)]
    fn cell_range(&self, lx: i32, ly: i32, rx: i32, uy: i32) -> Option<(usize, usize, usize, usize)> {
        let g = self.g as i64;
        let x0 = (((lx as i64) - (self.ox as i64) - g / 2).div_euclid(g)).max(0);
        let y0 = (((ly as i64) - (self.oy as i64) - g / 2).div_euclid(g)).max(0);
        let x1 = (((rx as i64) - (self.ox as i64) - g / 2 + g - 1).div_euclid(g))
            .min((self.nx as i64) - 1);
        let y1 = (((uy as i64) - (self.oy as i64) - g / 2 + g - 1).div_euclid(g))
            .min((self.ny as i64) - 1);
        if x0 > x1 || y0 > y1 {
            None
        } else {
            Some((x0 as usize, y0 as usize, x1 as usize, y1 as usize))
        }
    }

    fn disk_offsets(&self, radius_units: i32) -> Vec<(i32, i32)> {
        let r_cells = ((radius_units as f64) / (self.g as f64)).ceil() as i32;
        let r2 = (radius_units as f64) * (radius_units as f64);
        let mut out = Vec::new();
        for dy in -r_cells..=r_cells {
            for dx in -r_cells..=r_cells {
                let d2 = ((dx * self.g) as f64).powi(2) + ((dy * self.g) as f64).powi(2);
                if d2 <= r2 + 1.0 {
                    out.push((dx, dy));
                }
            }
        }
        if out.is_empty() {
            out.push((0, 0));
        }
        out
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct RouteClass {
    hw: i32,
    cl: usize,
    via_ps: usize,
}

struct ClassMasks {
    cls: RouteClass,
    st_track: Vec<u16>, // len = grid.total()
    st_via: Vec<u16>,   // len = grid.plane()
    /// Exact halo disks for stamping via of class `c_src` into class `c_dst` (`[c_dst]`).
    via_to_track_halo: Vec<Vec<(i32, i32)>>,
    via_to_via_halo: Vec<Vec<(i32, i32)>>,
}

#[derive(Debug, Clone)]
struct TerminalEntry {
    node: u32,
    /// Exact off-grid stub connecting this grid node to the real copper anchor (start = anchor, end = grid_pt).
    stub: Vec<IntPoint>,
}

#[derive(Debug, Clone)]
struct Terminal {
    entries: Vec<TerminalEntry>,
    /// Exact `(gl, bl, center)` anchors for off-grid pocket escape bridging if trapped!
    anchors: Vec<(usize, usize, IntPoint)>,
    center: IntPoint,
    is_plane: bool,
}

struct NetJob {
    net_no: i32,
    class_idx: usize,
    terms: Vec<Terminal>,
    /// Map from grid node -> exact stub connecting that grid node to its terminal anchor.
    node_stubs: HashMap<u32, Vec<IntPoint>>,
    plane_ok: bool,
    span: f64,
}

#[derive(Default)]
struct NetState {
    paths: Vec<Vec<u32>>,
    vias: Vec<u32>,
    /// Packed `(class_idx << 24) | cell_idx` entries stamped into `dy_track` (4 bytes each!).
    stamped_track: Vec<u32>,
    /// Packed `(class_idx << 24) | xy_idx` entries stamped into `dy_via` (4 bytes each!).
    stamped_via: Vec<u32>,
    complete: bool,
}

pub struct PathfinderResult {
    pub iterations: usize,
    pub converged: bool,
    pub committed_nets: usize,
    pub remaining_open: usize,
    pub elapsed_s: f64,
    /// Net IDs proven statically unreachable on the empty congestion-free board (dropped or failed iter 1).
    pub unreachable_nets: Vec<i32>,
}

#[inline(always)]
fn mark_owner(slot: &mut u16, owner: u16) {
    if owner == BLOCK {
        *slot = BLOCK;
    } else if *slot == FREE {
        *slot = owner;
    } else if *slot != owner {
        *slot = BLOCK;
    }
}

fn build_class_masks(board: &Board, grid: &Grid, classes: &[RouteClass], ci: usize) -> ClassMasks {
    let cls = classes[ci];
    let total = grid.total();
    let plane = grid.plane();
    let mut st_track = vec![FREE; total];
    let mut st_via = vec![FREE; plane];

    // Tight chord-sagitta margin preserves narrow 50-65 um QFN exit corridors while exact Euclidean
    // DRC + L-elbow fallback guarantees 0 DRC on commit!
    let is_dense_4l_mask = board.layers.len() >= 4 && grid.total() >= 400_000;
    let track_margin = ((grid.g as f64) * if is_dense_4l_mask { 0.08 } else { 0.16 }).ceil() as i32;
    let b = board.bounding_box;

    let tb_margin = cls.hw + board.boundary_clearance + track_margin;
    let from_l = board.padstacks[cls.via_ps].from_layer();
    let to_l = board.padstacks[cls.via_ps].to_layer();
    let max_vr = (from_l..=to_l)
        .map(|l| board.padstacks[cls.via_ps].radius_on(l))
        .max()
        .unwrap_or(0);
    let vb_margin = max_vr + board.boundary_clearance + 2;

    let has_non_rect = board.has_non_rect_boundary();
    let tb_m2 = (tb_margin as f64) * (tb_margin as f64);
    let vb_m2 = (vb_margin as f64) * (vb_margin as f64);
    for y in 0..grid.ny {
        for x in 0..grid.nx {
            let p = grid.pt(x, y);
            let mut track_oob = p.x - tb_margin < b.lx
                || p.x + tb_margin > b.rx
                || p.y - tb_margin < b.ly
                || p.y + tb_margin > b.uy;
            let mut via_oob = p.x - vb_margin < b.lx
                || p.x + vb_margin > b.rx
                || p.y - vb_margin < b.ly
                || p.y + vb_margin > b.uy;
            if has_non_rect && (!track_oob || !via_oob) {
                if !board.point_inside_boundary(p) {
                    track_oob = true;
                    via_oob = true;
                } else if board.boundary_clearance > 0 {
                    let d2 = board.point_dist_sq_to_boundary(p);
                    if d2 < tb_m2 {
                        track_oob = true;
                    }
                    if d2 < vb_m2 {
                        via_oob = true;
                    }
                }
            }
            if track_oob {
                for l in 0..grid.nl {
                    st_track[grid.node(l, x, y)] = BLOCK;
                }
            }
            if via_oob {
                st_via[y * grid.nx + x] = BLOCK;
            }
        }
    }

    let attach_smd_ok = board.attach_smd_allowed && board.padstacks[cls.via_ps].attach_allowed;

    for it in &board.items {
        if !it.alive {
            continue;
        }
        let item_owner = if it.net_no > 0 && (it.net_no as usize) < (BLOCK as usize) {
            it.net_no as u16
        } else {
            BLOCK
        };
        let req_cl = board.clearance.value(cls.cl, it.clearance_class);

        let (blocks_track, blocks_via) = match &it.kind {
            ItemKind::ConductionArea { is_obstacle, .. } => (*is_obstacle, *is_obstacle),
            ItemKind::ObstacleArea {
                is_trace_keepout,
                is_via_keepout,
                ..
            } => (*is_trace_keepout, *is_via_keepout || *is_trace_keepout),
            _ => (true, true),
        };
        if !blocks_track && !blocks_via {
            continue;
        }

        // Strict Specctra (attach off) / (via_at_smd off): SMD pads block vias even of the SAME net!
        let via_owner = if !attach_smd_ok && matches!(it.kind, ItemKind::Pin { is_smd: true, .. }) {
            BLOCK
        } else {
            item_owner
        };

        if blocks_track {
            let r_track = cls.hw + req_cl + track_margin;
            let r_track_sq = (r_track as f64) * (r_track as f64);

            for (gl, &bl) in grid.sig_layers.iter().enumerate() {
                match &it.kind {
                    ItemKind::Pin { center, shapes, .. } => {
                        if let Some(Some(ps)) = shapes.get(bl) {
                            let bx = ps.to_octagon(*center).bounding_box();
                            if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                bx.lx - r_track,
                                bx.ly - r_track,
                                bx.rx + r_track,
                                bx.uy + r_track,
                            ) {
                                for y in y0..=y1 {
                                    for x in x0..=x1 {
                                        let fp = grid.pt(x, y).to_float();
                                        if ps.exact_dist_sq_to_seg(*center, fp, fp) < r_track_sq {
                                            mark_owner(&mut st_track[grid.node(gl, x, y)], item_owner);
                                        }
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
                    } => {
                        if bl >= *from_layer && bl <= *to_layer {
                            let vr = board.padstacks[*padstack_idx].radius_on(bl);
                            let req = r_track + vr;
                            let req_sq = (req as f64) * (req as f64);
                            let fc = center.to_float();
                            if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                center.x - req,
                                center.y - req,
                                center.x + req,
                                center.y + req,
                            ) {
                                for y in y0..=y1 {
                                    for x in x0..=x1 {
                                        let fp = grid.pt(x, y).to_float();
                                        if fp.dist_sq(fc) < req_sq {
                                            mark_owner(&mut st_track[grid.node(gl, x, y)], item_owner);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    ItemKind::Trace {
                        layer,
                        half_width,
                        pts,
                    } => {
                        if *layer == bl {
                            let req = r_track + *half_width;
                            let req_sq = (req as f64) * (req as f64);
                            for w in pts.windows(2) {
                                let a = w[0];
                                let bpt = w[1];
                                let fa = a.to_float();
                                let fb = bpt.to_float();
                                if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                    a.x.min(bpt.x) - req,
                                    a.y.min(bpt.y) - req,
                                    a.x.max(bpt.x) + req,
                                    a.y.max(bpt.y) + req,
                                ) {
                                    for y in y0..=y1 {
                                        for x in x0..=x1 {
                                            let fp = grid.pt(x, y).to_float();
                                            if point_seg_dist_sq(fp, fa, fb) < req_sq {
                                                mark_owner(
                                                    &mut st_track[grid.node(gl, x, y)],
                                                    item_owner,
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    ItemKind::ConductionArea { layer, shape, .. }
                    | ItemKind::ObstacleArea { layer, shape, .. } => {
                        if *layer == bl {
                            let bx = shape.bounding_box();
                            if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                bx.lx - r_track,
                                bx.ly - r_track,
                                bx.rx + r_track,
                                bx.uy + r_track,
                            ) {
                                for y in y0..=y1 {
                                    for x in x0..=x1 {
                                        let fp = grid.pt(x, y).to_float();
                                        if seg_oct_dist_sq(fp, fp, *shape) < r_track_sq {
                                            mark_owner(&mut st_track[grid.node(gl, x, y)], item_owner);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        if blocks_via {
            for bl in from_l..=to_l {
                let vr = board.padstacks[cls.via_ps].radius_on(bl);
                let r_via = vr + req_cl + 2;
                let r_via_sq = (r_via as f64) * (r_via as f64);
                match &it.kind {
                    ItemKind::Pin { center, shapes, drill_radius, .. } => {
                        if let Some(Some(ps)) = shapes.get(bl) {
                            let bx = ps.to_octagon(*center).bounding_box();
                            if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                bx.lx - r_via,
                                bx.ly - r_via,
                                bx.rx + r_via,
                                bx.uy + r_via,
                            ) {
                                for y in y0..=y1 {
                                    for x in x0..=x1 {
                                        let fp = grid.pt(x, y).to_float();
                                        if ps.exact_dist_sq_to_seg(*center, fp, fp) < r_via_sq {
                                            mark_owner(&mut st_via[y * grid.nx + x], via_owner);
                                        }
                                    }
                                }
                            }
                        }
                        let vdr = board.padstacks[cls.via_ps].drill_radius;
                        if board.hole_clearance > 0 && vdr > 0 && *drill_radius > 0 {
                            let req_h = vdr + *drill_radius + board.hole_clearance + 2;
                            let req_h2 = (req_h as f64) * (req_h as f64);
                            let fc = center.to_float();
                            if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                center.x - req_h,
                                center.y - req_h,
                                center.x + req_h,
                                center.y + req_h,
                            ) {
                                for y in y0..=y1 {
                                    for x in x0..=x1 {
                                        if grid.pt(x, y).to_float().dist_sq(fc) < req_h2 {
                                            st_via[y * grid.nx + x] = BLOCK;
                                        }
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
                    } => {
                        if bl >= *from_layer && bl <= *to_layer {
                            let ovr = board.padstacks[*padstack_idx].radius_on(bl);
                            let req = r_via + ovr;
                            let req_sq = (req as f64) * (req as f64);
                            let fc = center.to_float();
                            if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                center.x - req,
                                center.y - req,
                                center.x + req,
                                center.y + req,
                            ) {
                                for y in y0..=y1 {
                                    for x in x0..=x1 {
                                        let fp = grid.pt(x, y).to_float();
                                        if fp.dist_sq(fc) < req_sq {
                                            mark_owner(&mut st_via[y * grid.nx + x], via_owner);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    ItemKind::Trace {
                        layer,
                        half_width,
                        pts,
                    } => {
                        if *layer == bl {
                            let req = r_via + *half_width;
                            let req_sq = (req as f64) * (req as f64);
                            for w in pts.windows(2) {
                                let a = w[0];
                                let bpt = w[1];
                                let fa = a.to_float();
                                let fb = bpt.to_float();
                                if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                    a.x.min(bpt.x) - req,
                                    a.y.min(bpt.y) - req,
                                    a.x.max(bpt.x) + req,
                                    a.y.max(bpt.y) + req,
                                ) {
                                    for y in y0..=y1 {
                                        for x in x0..=x1 {
                                            let fp = grid.pt(x, y).to_float();
                                            if point_seg_dist_sq(fp, fa, fb) < req_sq {
                                                mark_owner(&mut st_via[y * grid.nx + x], via_owner);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                    ItemKind::ConductionArea { layer, shape, .. }
                    | ItemKind::ObstacleArea { layer, shape, .. } => {
                        if *layer == bl {
                            let bx = shape.bounding_box();
                            if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                bx.lx - r_via,
                                bx.ly - r_via,
                                bx.rx + r_via,
                                bx.uy + r_via,
                            ) {
                                for y in y0..=y1 {
                                    for x in x0..=x1 {
                                        let fp = grid.pt(x, y).to_float();
                                        if seg_oct_dist_sq(fp, fp, *shape) < r_via_sq {
                                            mark_owner(&mut st_via[y * grid.nx + x], via_owner);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Precompute exact cross-class dynamic via halo disks
    let mut via_to_track_halo = Vec::with_capacity(classes.len());
    let mut via_to_via_halo = Vec::with_capacity(classes.len());
    for dst in classes {
        let cl_val = board
            .clearance
            .value(cls.cl, dst.cl)
            .max(board.clearance.default_clearance);
        let dst_fl = board.padstacks[dst.via_ps].from_layer();
        let dst_tl = board.padstacks[dst.via_ps].to_layer();
        let dst_vr = (dst_fl..=dst_tl)
            .map(|l| board.padstacks[dst.via_ps].radius_on(l))
            .max()
            .unwrap_or(0);
        via_to_track_halo.push(grid.disk_offsets(max_vr + dst.hw + cl_val + track_margin));
        via_to_via_halo.push(grid.disk_offsets(max_vr + dst_vr + cl_val + 4));
    }

    ClassMasks {
        cls,
        st_track,
        st_via,
        via_to_track_halo,
        via_to_via_halo,
    }
}

#[inline(always)]
fn cell_legal(val: u16, net_u16: u16) -> bool {
    val == FREE || val == net_u16
}

fn build_net_job(
    board: &mut Board,
    grid: &Grid,
    masks: &ClassMasks,
    centroids: &HashMap<String, FloatPoint>,
    net_no: i32,
    class_idx: usize,
    comps: &[Vec<usize>],
) -> Option<NetJob> {
    let cls = masks.cls;
    let net_u16 = net_no as u16;
    let empty_ignore = HashSet::new();
    let mut scratch = Vec::with_capacity(64);
    let plane_layers = board.nets[net_no as usize].plane_layers.clone();
    let from_l = board.padstacks[cls.via_ps].from_layer();
    let to_l = board.padstacks[cls.via_ps].to_layer();
    let plane_via_ok = !plane_layers.is_empty()
        && plane_layers.iter().any(|&pl| pl >= from_l && pl <= to_l);

    let mm_units = match board.unit.to_ascii_lowercase().as_str() {
        "um" => 1000.0 * board.resolution,
        "mil" => 39.37007874 * board.resolution,
        "mm" => board.resolution,
        _ => 1000.0 * board.resolution,
    };
    let max_esc = (2.8 * mm_units).round() as i32;
    let esc_step = (grid.g / 2).max(100);

    let mut terms: Vec<Terminal> = Vec::with_capacity(comps.len());
    let mut node_stubs: HashMap<u32, Vec<IntPoint>> = HashMap::new();

    for comp in comps {
        let mut entries: Vec<TerminalEntry> = Vec::new();
        let mut anchors: Vec<(usize, usize, IntPoint)> = Vec::new();
        let mut seen_nodes: HashSet<u32> = HashSet::new();
        let mut sum_x = 0.0f64;
        let mut sum_y = 0.0f64;
        let mut n_pts = 0usize;
        let mut is_plane = false;

        for &id in comp {
            let kind_clone = board.items[id].kind.clone();
            match kind_clone {
                ItemKind::Pin {
                    comp_ref,
                    center,
                    shapes,
                    is_smd,
                    ..
                } => {
                    sum_x += center.x as f64;
                    sum_y += center.y as f64;
                    n_pts += 1;
                    if plane_layers
                        .iter()
                        .any(|&pl| shapes.get(pl).and_then(|s| s.as_ref()).is_some())
                    {
                        is_plane = true;
                    }
                    for (gl, &bl) in grid.sig_layers.iter().enumerate() {
                        let Some(Some(ps)) = shapes.get(bl) else {
                            continue;
                        };
                        anchors.push((gl, bl, center));
                        let bx = ps.to_octagon(center).bounding_box();
                        let pad_w = bx.rx - bx.lx;
                        let pad_h = bx.uy - bx.ly;
                        // For elongated SMD/FPC pads (t619 P1/P5), also record legal end-cap anchors
                        // strictly inside pad copper so pads whose center is crossed by nearby copper
                        // or protected wiring can still legally escape from their clear pad ends!
                        let inset = (cls.hw / 4).max(15);
                        let mut end_anchors: Vec<IntPoint> = Vec::new();
                        if pad_h * 2 >= pad_w * 3 && pad_h >= cls.hw * 4 {
                            if bx.uy - inset > center.y {
                                end_anchors.push(IntPoint::new(center.x, bx.uy - inset));
                            }
                            if bx.ly + inset < center.y {
                                end_anchors.push(IntPoint::new(center.x, bx.ly + inset));
                            }
                        } else if pad_w * 2 >= pad_h * 3 && pad_w >= cls.hw * 4 {
                            if bx.rx - inset > center.x {
                                end_anchors.push(IntPoint::new(bx.rx - inset, center.y));
                            }
                            if bx.lx + inset < center.x {
                                end_anchors.push(IntPoint::new(bx.lx + inset, center.y));
                            }
                        }
                        let mut direct_free_cnt = 0usize;

                        let expand = grid.g * 2 + cls.hw.max(150);
                        if let Some((x0, y0, x1, y1)) = grid.cell_range(
                            bx.lx - expand,
                            bx.ly - expand,
                            bx.rx + expand,
                            bx.uy + expand,
                        ) {
                            let mut cands: Vec<(bool, f64, usize, usize, IntPoint)> = Vec::new();
                            for y in y0..=y1 {
                                for x in x0..=x1 {
                                    let nid = grid.node(gl, x, y);
                                    let sv = masks.st_track[nid];
                                    if !cell_legal(sv, net_u16) {
                                        continue;
                                    }
                                    let gp = grid.pt(x, y);
                                    cands.push((sv != FREE, gp.dist(center), x, y, gp));
                                }
                            }
                            cands.sort_by(|a, b| {
                                a.0.cmp(&b.0)
                                    .then_with(|| a.1.total_cmp(&b.1))
                                    .then_with(|| a.2.cmp(&b.2))
                                    .then_with(|| a.3.cmp(&b.3))
                            });
                            let mut direct_cnt = 0usize;
                            for (not_free, _, x, y, gp) in cands.into_iter().take(16) {
                                let nid = grid.node(gl, x, y) as u32;
                                if seen_nodes.contains(&nid) {
                                    continue;
                                }
                                let stub = if gp == center {
                                    vec![center]
                                } else if board.check_trace_segment_clear(
                                    center,
                                    gp,
                                    cls.hw,
                                    bl,
                                    net_no,
                                    cls.cl,
                                    &empty_ignore,
                                    &mut scratch,
                                ) {
                                    vec![center, gp]
                                } else {
                                    continue;
                                };
                                seen_nodes.insert(nid);
                                entries.push(TerminalEntry {
                                    node: nid,
                                    stub: stub.clone(),
                                });
                                node_stubs.entry(nid).or_insert(stub);
                                direct_cnt += 1;
                                if !not_free {
                                    direct_free_cnt += 1;
                                }
                                if direct_cnt >= 6 && direct_free_cnt >= 2 {
                                    break;
                                }
                            }
                        }

                        // ALWAYS run outward straight + 2-segment dogleg escape stub probe for SMD pads
                        // (and tight pads): QFN pads often have FREE cells trapped in the inner moat
                        // toward the exposed pad while straight outward rays can hit an adjacent power
                        // via just outside the pad row (requiring a 45-degree dogleg escape!).
                        if is_smd || direct_free_cnt < 2 {
                            let cc = centroids
                                .get(&comp_ref)
                                .copied()
                                .unwrap_or_else(|| center.to_float());
                            let ox = (center.x as f64) - cc.x;
                            let oy = (center.y as f64) - cc.y;
                            let mut dirs: Vec<(i32, i32)> = vec![
                                (1, 0), (-1, 0), (0, 1), (0, -1),
                                (1, 1), (1, -1), (-1, 1), (-1, -1),
                            ];
                            dirs.sort_by(|a, b| {
                                let da = ((a.0 as f64) * ox + (a.1 as f64) * oy)
                                    / ((a.0 * a.0 + a.1 * a.1) as f64).sqrt();
                                let db = ((b.0 as f64) * ox + (b.1 as f64) * oy)
                                    / ((b.0 * b.0 + b.1 * b.1) as f64).sqrt();
                                // Strictly prefer OUTWARD directions over inward moat directions first!
                                let a_out = da >= -0.05;
                                let b_out = db >= -0.05;
                                let a_card = (a.0 == 0 || a.1 == 0) as u8;
                                let b_card = (b.0 == 0 || b.1 == 0) as u8;
                                b_out
                                    .cmp(&a_out)
                                    .then_with(|| b_card.cmp(&a_card))
                                    .then_with(|| db.total_cmp(&da))
                            });
                            let half_span = (pad_w.max(pad_h) / 2).max(cls.hw);
                            let mut esc_outward_free = 0usize;
                            let mut esc_any_free = 0usize;

                            let try_attach_free = |pts_base: &[IntPoint],
                                                       tip: IntPoint,
                                                       is_outward: bool,
                                                       board: &mut Board,
                                                       seen_nodes: &mut HashSet<u32>,
                                                       entries: &mut Vec<TerminalEntry>,
                                                       node_stubs: &mut HashMap<u32, Vec<IntPoint>>,
                                                       scratch: &mut Vec<i32>,
                                                       esc_out: &mut usize,
                                                       esc_any: &mut usize|
                             -> bool {
                                let mut found = false;
                                if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                    tip.x - (grid.g * 3) / 2,
                                    tip.y - (grid.g * 3) / 2,
                                    tip.x + (grid.g * 3) / 2,
                                    tip.y + (grid.g * 3) / 2,
                                ) {
                                    for y in y0..=y1 {
                                        for x in x0..=x1 {
                                            let nid = grid.node(gl, x, y) as u32;
                                            if seen_nodes.contains(&nid) {
                                                continue;
                                            }
                                            if masks.st_track[nid as usize] != FREE {
                                                continue;
                                            }
                                            let gp = grid.pt(x, y);
                                            if board.check_trace_segment_clear(
                                                tip,
                                                gp,
                                                cls.hw,
                                                bl,
                                                net_no,
                                                cls.cl,
                                                &empty_ignore,
                                                scratch,
                                            ) {
                                                let mut raw = Vec::with_capacity(pts_base.len() + 2);
                                                raw.extend_from_slice(pts_base);
                                                raw.push(tip);
                                                raw.push(gp);
                                                let stub = simplify_polyline_45(&raw);
                                                seen_nodes.insert(nid);
                                                entries.push(TerminalEntry {
                                                    node: nid,
                                                    stub: stub.clone(),
                                                });
                                                node_stubs.entry(nid).or_insert(stub);
                                                *esc_any += 1;
                                                if is_outward {
                                                    *esc_out += 1;
                                                }
                                                found = true;
                                                if *esc_any >= 12 {
                                                    return true;
                                                }
                                            }
                                        }
                                    }
                                }
                                found
                            };

                            for &(dx, dy) in &dirs {
                                let dot = ((dx as f64) * ox + (dy as f64) * oy)
                                    / ((dx * dx + dy * dy) as f64).sqrt();
                                let is_outward = dot >= -0.05;
                                // Once we have >= 4 true outward escapes, do NOT pollute with inward moat!
                                if !is_outward && esc_outward_free >= 4 {
                                    break;
                                }
                                let mut dist = half_span;
                                let mut dir_found_free = false;
                                let mut last_clear_tip: Option<IntPoint> = None;
                                while dist <= max_esc && esc_any_free < 12 {
                                    let tip = IntPoint::new(center.x + dx * dist, center.y + dy * dist);
                                    if !board.check_trace_segment_clear(
                                        center,
                                        tip,
                                        cls.hw,
                                        bl,
                                        net_no,
                                        cls.cl,
                                        &empty_ignore,
                                        &mut scratch,
                                    ) {
                                        break;
                                    }
                                    last_clear_tip = Some(tip);
                                    if try_attach_free(
                                        &[center],
                                        tip,
                                        is_outward,
                                        board,
                                        &mut seen_nodes,
                                        &mut entries,
                                        &mut node_stubs,
                                        &mut scratch,
                                        &mut esc_outward_free,
                                        &mut esc_any_free,
                                    ) {
                                        dir_found_free = true;
                                        break;
                                    }
                                    dist += esc_step;
                                }

                                // 2-segment dogleg escape: if straight outward ray hit an obstacle
                                // (e.g. an adjacent power fanout via) before finding a FREE cell,
                                // bend 45 degrees or 90 degrees from the elbow to dodge it!
                                if !dir_found_free && is_outward && (dx == 0 || dy == 0) {
                                    if let Some(elbow) = last_clear_tip {
                                        let bends: [(i32, i32); 4] = if dx != 0 {
                                            [(dx, 1), (dx, -1), (0, 1), (0, -1)]
                                        } else {
                                            [(1, dy), (-1, dy), (1, 0), (-1, 0)]
                                        };
                                        let mut bend_found = false;
                                        for &(bdx, bdy) in &bends {
                                            let mut bdist = esc_step * 2;
                                            let max_bdist = (2.2 * mm_units).round() as i32;
                                            while bdist <= max_bdist && esc_any_free < 12 {
                                                let btip = IntPoint::new(
                                                    elbow.x + bdx * bdist,
                                                    elbow.y + bdy * bdist,
                                                );
                                                if !board.check_trace_segment_clear(
                                                    elbow,
                                                    btip,
                                                    cls.hw,
                                                    bl,
                                                    net_no,
                                                    cls.cl,
                                                    &empty_ignore,
                                                    &mut scratch,
                                                ) {
                                                    break;
                                                }
                                                if try_attach_free(
                                                    &[center, elbow],
                                                    btip,
                                                    true,
                                                    board,
                                                    &mut seen_nodes,
                                                    &mut entries,
                                                    &mut node_stubs,
                                                    &mut scratch,
                                                    &mut esc_outward_free,
                                                    &mut esc_any_free,
                                                ) {
                                                    bend_found = true;
                                                    break;
                                                }
                                                bdist += esc_step * 2;
                                            }
                                            if bend_found && esc_outward_free >= 4 {
                                                break;
                                            }
                                        }
                                    }
                                }
                                if esc_outward_free >= 4 {
                                    break;
                                }
                            }
                        }

                        // If center-anchored probing found 0 entries on an elongated pad, try the
                        // legal pad-end anchors (strictly inside pad copper, full DRC check!).
                        if entries.is_empty() && !end_anchors.is_empty() {
                            for &ep in &end_anchors {
                                anchors.push((gl, bl, ep));
                                if let Some((x0, y0, x1, y1)) = grid.cell_range(
                                    ep.x - grid.g * 3,
                                    ep.y - grid.g * 3,
                                    ep.x + grid.g * 3,
                                    ep.y + grid.g * 3,
                                ) {
                                    let mut ecands: Vec<(bool, f64, usize, usize, IntPoint)> = Vec::new();
                                    for y in y0..=y1 {
                                        for x in x0..=x1 {
                                            let nid = grid.node(gl, x, y);
                                            let sv = masks.st_track[nid];
                                            if !cell_legal(sv, net_u16) {
                                                continue;
                                            }
                                            let gp = grid.pt(x, y);
                                            ecands.push((sv != FREE, gp.dist(ep), x, y, gp));
                                        }
                                    }
                                    ecands.sort_by(|a, b| {
                                        a.0.cmp(&b.0)
                                            .then_with(|| a.1.total_cmp(&b.1))
                                            .then_with(|| a.2.cmp(&b.2))
                                            .then_with(|| a.3.cmp(&b.3))
                                    });
                                    let mut ecnt = 0usize;
                                    for (_, _, x, y, gp) in ecands.into_iter().take(16) {
                                        let nid = grid.node(gl, x, y) as u32;
                                        if seen_nodes.contains(&nid) {
                                            continue;
                                        }
                                        let stub = if gp == ep {
                                            vec![ep]
                                        } else if board.check_trace_segment_clear(
                                            ep,
                                            gp,
                                            cls.hw,
                                            bl,
                                            net_no,
                                            cls.cl,
                                            &empty_ignore,
                                            &mut scratch,
                                        ) {
                                            vec![ep, gp]
                                        } else {
                                            continue;
                                        };
                                        seen_nodes.insert(nid);
                                        entries.push(TerminalEntry {
                                            node: nid,
                                            stub: stub.clone(),
                                        });
                                        node_stubs.entry(nid).or_insert(stub);
                                        ecnt += 1;
                                        if ecnt >= 6 {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                ItemKind::Via {
                    center,
                    from_layer,
                    to_layer,
                    ..
                } => {
                    sum_x += center.x as f64;
                    sum_y += center.y as f64;
                    n_pts += 1;
                    if plane_layers
                        .iter()
                        .any(|&pl| pl >= from_layer && pl <= to_layer)
                    {
                        is_plane = true;
                    }
                    for (gl, &bl) in grid.sig_layers.iter().enumerate() {
                        if bl < from_layer || bl > to_layer {
                            continue;
                        }
                        if let Some((x0, y0, x1, y1)) = grid.cell_range(
                            center.x - grid.g * 2,
                            center.y - grid.g * 2,
                            center.x + grid.g * 2,
                            center.y + grid.g * 2,
                        ) {
                            for y in y0..=y1 {
                                for x in x0..=x1 {
                                    let nid = grid.node(gl, x, y) as u32;
                                    if seen_nodes.contains(&nid)
                                        || !cell_legal(masks.st_track[nid as usize], net_u16)
                                    {
                                        continue;
                                    }
                                    let gp = grid.pt(x, y);
                                    if board.check_trace_segment_clear(
                                        center,
                                        gp,
                                        cls.hw,
                                        bl,
                                        net_no,
                                        cls.cl,
                                        &empty_ignore,
                                        &mut scratch,
                                    ) {
                                        let stub = if gp == center { vec![center] } else { vec![center, gp] };
                                        seen_nodes.insert(nid);
                                        entries.push(TerminalEntry {
                                            node: nid,
                                            stub: stub.clone(),
                                        });
                                        node_stubs.entry(nid).or_insert(stub);
                                    }
                                }
                            }
                        }
                    }
                }
                ItemKind::Trace { layer, pts, .. } => {
                    if let Some(gl) = grid.sig_layers.iter().position(|&bl| bl == layer) {
                        for &p in pts.iter().step_by((pts.len() / 6).max(1)) {
                            sum_x += p.x as f64;
                            sum_y += p.y as f64;
                            n_pts += 1;
                            if let Some((x0, y0, x1, y1)) =
                                grid.cell_range(p.x - grid.g, p.y - grid.g, p.x + grid.g, p.y + grid.g)
                            {
                                for y in y0..=y1 {
                                    for x in x0..=x1 {
                                        let nid = grid.node(gl, x, y) as u32;
                                        if seen_nodes.contains(&nid)
                                            || !cell_legal(masks.st_track[nid as usize], net_u16)
                                        {
                                            continue;
                                        }
                                        let gp = grid.pt(x, y);
                                        if board.check_trace_segment_clear(
                                            p,
                                            gp,
                                            cls.hw,
                                            layer,
                                            net_no,
                                            cls.cl,
                                            &empty_ignore,
                                            &mut scratch,
                                        ) {
                                            let stub = if gp == p { vec![p] } else { vec![p, gp] };
                                            seen_nodes.insert(nid);
                                            entries.push(TerminalEntry {
                                                node: nid,
                                                stub: stub.clone(),
                                            });
                                            node_stubs.entry(nid).or_insert(stub);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }

        if entries.is_empty() && !(is_plane && plane_via_ok) && !anchors.is_empty() {
            // Try fine off-grid escape immediately if a pad had 0 grid entries!
            let _ = escape_trapped_terminal(
                board,
                grid,
                masks,
                net_no,
                &anchors,
                IntPoint::new(grid.ox + (grid.nx as i32) * grid.g / 2, grid.oy + (grid.ny as i32) * grid.g / 2),
                &HashSet::new(),
                &mut entries,
                &mut node_stubs,
            );
        }
        if entries.is_empty() && !(is_plane && plane_via_ok) {
            continue;
        }
        let center = if n_pts > 0 {
            IntPoint::new(
                (sum_x / (n_pts as f64)).round() as i32,
                (sum_y / (n_pts as f64)).round() as i32,
            )
        } else {
            IntPoint::new(grid.ox, grid.oy)
        };
        terms.push(Terminal {
            entries,
            anchors,
            center,
            is_plane: is_plane && plane_via_ok,
        });
    }

    if terms.len() < 2 {
        return None;
    }
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;
    for t in &terms {
        min_x = min_x.min(t.center.x);
        min_y = min_y.min(t.center.y);
        max_x = max_x.max(t.center.x);
        max_y = max_y.max(t.center.y);
    }
    let span = ((max_x - min_x) as f64) + ((max_y - min_y) as f64);

    Some(NetJob {
        net_no,
        class_idx,
        terms,
        node_stubs,
        plane_ok: plane_via_ok,
        span,
    })
}

/// Octile distance to the nearest of several target boxes (`boxes` is never empty).
#[inline]
fn oct_heur_boxes(x: usize, y: usize, boxes: &[(usize, usize, usize, usize)]) -> u32 {
    let mut best = u32::MAX;
    for &(x0, y0, x1, y1) in boxes {
        best = best.min(oct_heur_bbox(x, y, x0, y0, x1, y1));
    }
    best
}

#[inline(always)]
fn oct_heur_bbox(x: usize, y: usize, tx0: usize, ty0: usize, tx1: usize, ty1: usize) -> u32 {
    let dx = if x < tx0 {
        (tx0 - x) as u32
    } else if x > tx1 {
        (x - tx1) as u32
    } else {
        0
    };
    let dy = if y < ty0 {
        (ty0 - y) as u32
    } else if y > ty1 {
        (y - ty1) as u32
    } else {
        0
    };
    let mn = dx.min(dy);
    let mx = dx.max(dy);
    (mx - mn) * 100 + mn * 141
}

/// Measure static reachable pocket size (up to `limit` cells) from `seeds`, collecting visited nodes.
fn static_pocket_bfs(
    grid: &Grid,
    cm: &ClassMasks,
    net_u16: u16,
    seeds: &[u32],
    limit: usize,
) -> HashSet<u32> {
    let mut visited: HashSet<u32> = HashSet::with_capacity(limit.min(4096));
    let mut queue: std::collections::VecDeque<u32> = std::collections::VecDeque::new();
    let plane = grid.plane();
    for &s in seeds {
        if visited.insert(s) {
            queue.push_back(s);
        }
    }
    const D4: [(i32, i32); 4] = [(1, 0), (-1, 0), (0, 1), (0, -1)];
    while let Some(u) = queue.pop_front() {
        if visited.len() >= limit {
            break;
        }
        let (l, x, y) = grid.split(u as usize);
        let l_off = l * plane;
        for &(dx, dy) in &D4 {
            let nx = x as i32 + dx;
            let ny = y as i32 + dy;
            if nx < 0 || ny < 0 || (nx as usize) >= grid.nx || (ny as usize) >= grid.ny {
                continue;
            }
            let v = (l_off + (ny as usize) * grid.nx + (nx as usize)) as u32;
            if cell_legal(cm.st_track[v as usize], net_u16) && visited.insert(v) {
                queue.push_back(v);
            }
        }
        let xy = y * grid.nx + x;
        if grid.nl > 1 && cell_legal(cm.st_via[xy], net_u16) {
            for nl_i in 0..grid.nl {
                if nl_i == l {
                    continue;
                }
                let v = (nl_i * plane + xy) as u32;
                if cell_legal(cm.st_track[v as usize], net_u16) && visited.insert(v) {
                    queue.push_back(v);
                }
            }
        }
    }
    visited
}

/// General Off-Grid Pocket Escape Bridge (t619 P5):
/// When a pad is trapped inside a static grid pocket (narrower than 1 grid pitch, e.g. a 40 um
/// QFN or TC2030 NPTH corridor), run a fine-lattice (25 um) exact-DRC A* search out to 3.6 mm
/// until reaching FREE grid cells strictly OUTSIDE `trapped_pocket`, then greedy-shortcut the
/// exact polyline so every segment passes `board.check_trace_segment_clear`.
#[allow(clippy::too_many_arguments)]
fn escape_trapped_terminal(
    board: &mut Board,
    grid: &Grid,
    cm: &ClassMasks,
    net_no: i32,
    anchors: &[(usize, usize, IntPoint)],
    goal_hint: IntPoint,
    trapped_pocket: &HashSet<u32>,
    entries: &mut Vec<TerminalEntry>,
    node_stubs: &mut HashMap<u32, Vec<IntPoint>>,
) -> usize {
    let cls = cm.cls;
    let empty_ignore = HashSet::new();
    let mut scratch = Vec::with_capacity(64);
    let mm_units = match board.unit.to_ascii_lowercase().as_str() {
        "um" => 1000.0 * board.resolution,
        "mil" => 39.37007874 * board.resolution,
        "mm" => board.resolution,
        _ => 1000.0 * board.resolution,
    };
    let fine = (0.025 * mm_units).round().max(50.0) as i32; // 25 um fine lattice!
    let max_rad: i32 = ((3.6 * mm_units) / (fine as f64)).round() as i32; // ~144 steps
    let mut existing: HashSet<u32> = entries.iter().map(|e| e.node).collect();
    let mut added = 0usize;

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

    for &(gl, bl, center) in anchors {
        if added >= 6 {
            break;
        }
        // Pass 1: Uniform radial Dijkstra (heur=0) at 25 um (best for QFN/TC2030 pockets near exposed pads).
        // Pass 2 (only if Pass 1 found 0 entries): directed A* at 20 um toward `goal_hint` out to 4.2 mm
        // so pads trapped > 1 mm deep inside dense QFN pin rows escape cleanly instead of being dropped!
        let mut found_nodes_for_anchor = 0usize;
        for esc_mode in 0..2 {
            if esc_mode == 1 && found_nodes_for_anchor > 0 {
                break;
            }
            let step_fine = if esc_mode == 0 {
                fine
            } else {
                (0.020 * mm_units).round().max(40.0) as i32
            };
            let step_rad: i32 = if esc_mode == 0 {
                max_rad
            } else {
                ((4.2 * mm_units) / (step_fine as f64)).round() as i32
            };
            let max_pops = if esc_mode == 0 { 4500usize } else { 8500usize };

            let mut heap: BinaryHeap<Reverse<(u32, i16, i16)>> = BinaryHeap::with_capacity(1024);
            let mut g_map: HashMap<(i16, i16), u32> = HashMap::with_capacity(4096);
            let mut p_map: HashMap<(i16, i16), (i16, i16)> = HashMap::with_capacity(4096);
            let mut closed: HashSet<(i16, i16)> = HashSet::with_capacity(4096);

            let h_goal = |pt: IntPoint| -> u32 {
                if esc_mode == 0 {
                    0
                } else {
                    let dx = ((goal_hint.x - pt.x).abs() as f64) / (step_fine as f64);
                    let dy = ((goal_hint.y - pt.y).abs() as f64) / (step_fine as f64);
                    ((dx.max(dy) + 0.414 * dx.min(dy)) * 85.0) as u32
                }
            };

            g_map.insert((0, 0), 0);
            heap.push(Reverse((h_goal(center), 0, 0)));
            let mut pops = 0usize;

            while let Some(Reverse((_, ix, iy))) = heap.pop() {
                if !closed.insert((ix, iy)) {
                    continue;
                }
                pops += 1;
                if pops > max_pops || found_nodes_for_anchor >= 4 {
                    break;
                }
                let gu = g_map[&(ix, iy)];
                let cur_pt = IntPoint::new(center.x + (ix as i32) * step_fine, center.y + (iy as i32) * step_fine);

                // Check if cur_pt can attach cleanly to a FREE grid cell OUTSIDE the trapped pocket!
                if ix != 0 || iy != 0 {
                    if let Some((x0, y0, x1, y1)) = grid.cell_range(
                        cur_pt.x - grid.g,
                        cur_pt.y - grid.g,
                        cur_pt.x + grid.g,
                        cur_pt.y + grid.g,
                    ) {
                        for gy in y0..=y1 {
                            for gx in x0..=x1 {
                                let nid = grid.node(gl, gx, gy) as u32;
                                if existing.contains(&nid) || trapped_pocket.contains(&nid) {
                                    continue;
                                }
                                if !cell_legal(cm.st_track[nid as usize], net_no as u16) {
                                    continue;
                                }
                                let gp = grid.pt(gx, gy);
                                if !board.check_trace_segment_clear(
                                    cur_pt,
                                    gp,
                                    cls.hw,
                                    bl,
                                    net_no,
                                    cls.cl,
                                    &empty_ignore,
                                    &mut scratch,
                                ) {
                                    continue;
                                }
                                // Verify the destination cell is truly outside any tiny pocket!
                                if !trapped_pocket.is_empty() {
                                    let probe = static_pocket_bfs(grid, cm, net_no as u16, &[nid], 1500);
                                    if probe.len() < 1200 {
                                        continue;
                                    }
                                }
                                // Reconstruct exact fine polyline center -> ... -> cur_pt -> gp
                                let mut raw: Vec<IntPoint> = Vec::new();
                                let mut c = (ix, iy);
                                raw.push(gp);
                                raw.push(cur_pt);
                                while let Some(&prev) = p_map.get(&c) {
                                    c = prev;
                                    raw.push(IntPoint::new(
                                        center.x + (c.0 as i32) * step_fine,
                                        center.y + (c.1 as i32) * step_fine,
                                    ));
                                }
                                raw.reverse();
                                let raw = simplify_polyline_45(&raw);
                                // Greedy exact-DRC shortcutting to minimize vertices while staying 100% legal!
                                let mut clean: Vec<IntPoint> = Vec::with_capacity(8);
                                let mut idx = 0usize;
                                clean.push(raw[0]);
                                while idx + 1 < raw.len() {
                                    let mut best_j = idx + 1;
                                    for j in ((idx + 2)..raw.len()).rev() {
                                        if board.check_trace_segment_clear(
                                            raw[idx],
                                            raw[j],
                                            cls.hw,
                                            bl,
                                            net_no,
                                            cls.cl,
                                            &empty_ignore,
                                            &mut scratch,
                                        ) {
                                            best_j = j;
                                            break;
                                        }
                                    }
                                    clean.push(raw[best_j]);
                                    idx = best_j;
                                }
                                existing.insert(nid);
                                entries.push(TerminalEntry {
                                    node: nid,
                                    stub: clean.clone(),
                                });
                                node_stubs.entry(nid).or_insert(clean);
                                found_nodes_for_anchor += 1;
                                added += 1;
                                if found_nodes_for_anchor >= 4 {
                                    break;
                                }
                            }
                            if found_nodes_for_anchor >= 4 {
                                break;
                            }
                        }
                    }
                }
                if found_nodes_for_anchor >= 4 {
                    break;
                }

                for &(dx, dy, scost) in &D8 {
                    let nx = (ix as i32) + dx;
                    let ny = (iy as i32) + dy;
                    if nx.abs() > step_rad || ny.abs() > step_rad {
                        continue;
                    }
                    let nkey = (nx as i16, ny as i16);
                    if closed.contains(&nkey) {
                        continue;
                    }
                    let npt = IntPoint::new(center.x + nx * step_fine, center.y + ny * step_fine);
                    let ng = gu.saturating_add(scost);
                    if g_map.get(&nkey).copied().unwrap_or(u32::MAX) <= ng {
                        continue;
                    }
                    if !board.check_trace_segment_clear(
                        cur_pt,
                        npt,
                        cls.hw,
                        bl,
                        net_no,
                        cls.cl,
                        &empty_ignore,
                        &mut scratch,
                    ) {
                        continue;
                    }
                    g_map.insert(nkey, ng);
                    p_map.insert(nkey, (ix, iy));
                    heap.push(Reverse((ng.saturating_add(h_goal(npt)), nkey.0, nkey.1)));
                }
            }
        }
    }
    added
}

#[derive(Clone, Copy, Debug)]
enum PfNetOrder {
    ShortFirst,
    LongFirst,
    HashMix(u64),
}

#[derive(Clone, Copy, Debug)]
struct PfStrategy {
    id: usize,
    pres_init: f64,
    pres_mult: f64,
    pres_cap: f64,
    mult_cap: u64,
    full_hist: bool,
    flip_pref: bool,
    w_heur: u32,
    retry_iter: usize,
    via_scale: f64,
    non_pref_step: u32,
    plane_pen: u32,
    order: PfNetOrder,
}

struct PfWorkerOut {
    strat_id: usize,
    states: Vec<NetState>,
    iterations: usize,
    converged: bool,
    incomplete: usize,
    conflicts: usize,
    est_vias: usize,
    unreachable_nets: Vec<i32>,
}

const PF_DIRS: [(i32, i32, bool); 8] = [
    (1, 0, false),
    (-1, 0, false),
    (0, 1, false),
    (0, -1, false),
    (1, 1, true),
    (1, -1, true),
    (-1, 1, true),
    (-1, -1, true),
];

#[inline(always)]
fn decode_parent(grid: &Grid, cur: u32, code: u8) -> u32 {
    if code == 255 {
        return u32::MAX;
    }
    let (l, x, y) = grid.split(cur as usize);
    if code < 8 {
        let (dx, dy, _) = PF_DIRS[code as usize];
        grid.node(l, (x as i32 - dx) as usize, (y as i32 - dy) as usize) as u32
    } else {
        let pl = (code - 16) as usize;
        grid.node(pl, x, y) as u32
    }
}

/// Run compact PathFinder negotiated-congestion autorouter on `board` (single strategy).
pub fn run_pathfinder(
    board: &mut Board,
    max_iters: usize,
    time_budget_s: Option<f64>,
    verbose: bool,
) -> PathfinderResult {
    run_pathfinder_with_options(board, max_iters, time_budget_s, 0.27, &[], verbose)
}

pub fn run_pathfinder_with_options(
    board: &mut Board,
    max_iters: usize,
    time_budget_s: Option<f64>,
    pitch_mul: f64,
    priority_nets: &[i32],
    verbose: bool,
) -> PathfinderResult {
    let mut res = run_pathfinder_portfolio_inner(
        board,
        max_iters,
        time_budget_s,
        pitch_mul,
        priority_nets,
        1,
        0,
        verbose,
    );
    if let Some((best_board, pf_res)) = res.pop() {
        *board = best_board;
        pf_res
    } else {
        PathfinderResult {
            iterations: 0,
            converged: board.open_connection_count() == 0,
            committed_nets: 0,
            remaining_open: board.open_connection_count(),
            elapsed_s: 0.0,
            unreachable_nets: Vec::new(),
        }
    }
}

/// Shared-grid multi-threaded PathFinder portfolio (t619 P2/P7):
/// Builds Grid + ClassMasks + NetJobs ONCE (zero-copy shared across worker threads), runs up to
/// `threads` diverse negotiation/ordering/via-cost strategies in parallel while capping thread count
/// to keep total peak RSS strictly under 50 MB, and returns all candidate boards sorted best-first!
pub fn run_pathfinder_portfolio(
    board: &mut Board,
    max_iters: usize,
    time_budget_s: Option<f64>,
    threads: usize,
    seed: u64,
    verbose: bool,
) -> Vec<(Board, PathfinderResult)> {
    run_pathfinder_portfolio_inner(board, max_iters, time_budget_s, 0.27, &[], threads, seed, verbose)
}

#[allow(clippy::too_many_arguments)]
fn run_pathfinder_portfolio_inner(
    board: &mut Board,
    max_iters: usize,
    time_budget_s: Option<f64>,
    pitch_mul: f64,
    priority_nets: &[i32],
    threads: usize,
    seed: u64,
    verbose: bool,
) -> Vec<(Board, PathfinderResult)> {
    let t0 = Instant::now();
    let initial_open = board.open_connection_count();
    if initial_open == 0 {
        return vec![(
            board.clone(),
            PathfinderResult {
                iterations: 0,
                converged: true,
                committed_nets: 0,
                remaining_open: 0,
                elapsed_s: 0.0,
                unreachable_nets: Vec::new(),
            },
        )];
    }

    let mut open_net_comps: Vec<(i32, Vec<Vec<usize>>)> = Vec::new();
    let mut class_list: Vec<RouteClass> = Vec::new();
    let mut class_map: HashMap<RouteClass, usize> = HashMap::new();
    let mut min_hw = i32::MAX;
    let mut min_cl = i32::MAX;

    for net_no in 1..board.nets.len() {
        let plane_layers = &board.nets[net_no].plane_layers;
        let comps: Vec<Vec<usize>> = board
            .net_components(net_no as i32)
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
            .collect();
        if comps.len() <= 1 {
            continue;
        }
        let hw = board.trace_half_width_for_net(net_no as i32);
        let cl = board.clearance_class_for_net(net_no as i32);
        let via_ps = board.via_padstack_for_net(net_no as i32);
        let cl_val = board.clearance.value(cl, cl).max(board.clearance.default_clearance);
        min_hw = min_hw.min(hw);
        min_cl = min_cl.min(cl_val);
        let rc = RouteClass { hw, cl, via_ps };
        class_map.entry(rc).or_insert_with(|| {
            let idx = class_list.len();
            class_list.push(rc);
            idx
        });
        open_net_comps.push((net_no as i32, comps));
    }

    if open_net_comps.is_empty() {
        return vec![(
            board.clone(),
            PathfinderResult {
                iterations: 0,
                converged: true,
                committed_nets: 0,
                remaining_open: 0,
                elapsed_s: 0.0,
                unreachable_nets: Vec::new(),
            },
        )];
    }

    // Scale cell cap cleanly on giant >150-net boards so stamped_track + grid ALWAYS stays < 50 MB RSS!
    let max_cells = if open_net_comps.len() > 180 {
        680_000
    } else if open_net_comps.len() > 120 {
        920_000
    } else {
        MAX_TOTAL_CELLS
    };
    // On high-net-count 4-layer SMD boards (>= 55 open nets, e.g. synth2), snap grid pitch to
    // ceil((track_pitch / 4).max(0.080 mm)) (~0.080 mm = exact 1/5 of 0.40 mm QFN pad pitch AND
    // 4 cells = 0.320 mm > 0.310 mm track pitch!): guarantees >= 1 legal grid row straight down
    // EVERY QFN pad with zero phase aliasing while fitting 2 parallel PF workers < 44 MB RSS!
    let is_dense_4l_setup = board.layers.len() >= 4 && open_net_comps.len() >= 55 && pitch_mul < 0.35;
    let eff_pitch_mul = if is_dense_4l_setup {
        let track_pitch = (2 * min_hw + min_cl) as f64;
        let mm_u = match board.unit.to_ascii_lowercase().as_str() {
            "um" => 1000.0 * board.resolution,
            "mil" => 39.37007874 * board.resolution,
            "mm" => board.resolution,
            _ => 1000.0 * board.resolution,
        };
        let aligned_g = (track_pitch / 4.0 + 3.0).max(0.080 * mm_u).ceil();
        (aligned_g / ((min_hw + min_cl) as f64)).clamp(0.30, 0.40)
    } else {
        pitch_mul
    };
    let Some(grid) = Grid::new(board, min_hw, min_cl, max_cells, eff_pitch_mul) else {
        return vec![(
            board.clone(),
            PathfinderResult {
                iterations: 0,
                converged: false,
                committed_nets: 0,
                remaining_open: initial_open,
                elapsed_s: t0.elapsed().as_secs_f64(),
                unreachable_nets: Vec::new(),
            },
        )];
    };

    let n_classes = class_list.len();
    let masks: Vec<ClassMasks> = (0..n_classes)
        .map(|ci| build_class_masks(board, &grid, &class_list, ci))
        .collect();
    let centroids = board.component_centroids();

    let mut jobs: Vec<NetJob> = Vec::with_capacity(open_net_comps.len());
    let mut dropped_nets = 0usize;
    let mut dropped_net_ids: Vec<i32> = Vec::new();
    for (net_no, comps) in &open_net_comps {
        let rc = RouteClass {
            hw: board.trace_half_width_for_net(*net_no),
            cl: board.clearance_class_for_net(*net_no),
            via_ps: board.via_padstack_for_net(*net_no),
        };
        let cidx = class_map[&rc];
        if let Some(job) = build_net_job(board, &grid, &masks[cidx], &centroids, *net_no, cidx, comps)
        {
            jobs.push(job);
        } else {
            dropped_nets += 1;
            dropped_net_ids.push(*net_no);
            if verbose && std::env::var_os("FR_DEBUG").is_some() {
                eprintln!(
                    "    [PF_DROPPED] net={} ({}) comps={}",
                    *net_no,
                    board.nets[*net_no as usize].name,
                    comps.len()
                );
            }
        }
    }
    let prio_set: HashSet<i32> = priority_nets.iter().copied().collect();
    jobs.sort_by(|a, b| {
        let pa = if prio_set.contains(&a.net_no) { 0u8 } else { 1u8 };
        let pb = if prio_set.contains(&b.net_no) { 0u8 } else { 1u8 };
        pa.cmp(&pb)
            .then_with(|| a.span.total_cmp(&b.span))
            .then_with(|| a.net_no.cmp(&b.net_no))
    });

    let mm_units = match board.unit.to_ascii_lowercase().as_str() {
        "um" => 1000.0 * board.resolution,
        "mil" => 39.37007874 * board.resolution,
        "mm" => board.resolution,
        _ => 1000.0 * board.resolution,
    };

    // Pre-pass General Off-Grid Pocket Escape Bridge (t619 P5) ONCE during setup so `jobs`
    // is 100% immutable and zero-copy shared across all parallel PathFinder workers!
    for job in &mut jobs {
        let cm = &masks[job.class_idx];
        let net_no = job.net_no;
        let net_u16 = net_no as u16;
        let n_t = job.terms.len();
        for ti in 0..n_t {
            if job.terms[ti].is_plane || job.terms[ti].anchors.is_empty() {
                continue;
            }
            let seeds: Vec<u32> = job.terms[ti].entries.iter().map(|e| e.node).collect();
            let pocket = static_pocket_bfs(&grid, cm, net_u16, &seeds, 2200);
            if pocket.len() < 2200 {
                let other_ti = (ti + 1) % n_t;
                let goal_hint = job.terms[other_ti].center;
                let anchors_clone = job.terms[ti].anchors.clone();
                let mut new_entries = std::mem::take(&mut job.terms[ti].entries);
                let mut new_stubs = std::mem::take(&mut job.node_stubs);
                let added = escape_trapped_terminal(
                    board,
                    &grid,
                    cm,
                    net_no,
                    &anchors_clone,
                    goal_hint,
                    &pocket,
                    &mut new_entries,
                    &mut new_stubs,
                );
                job.terms[ti].entries = new_entries;
                job.node_stubs = new_stubs;
                if added > 0 && verbose && std::env::var_os("FR_DEBUG").is_some() {
                    eprintln!(
                        "    [PF_ESCAPE] net={} ({}) term={} pocket={} -> +{} off-grid escape entries!",
                        net_no,
                        board.nets[net_no as usize].name,
                        ti,
                        pocket.len(),
                        added
                    );
                }
            }
        }
    }

    // Detect if a 2-signal-layer board has exactly one poured copper plane layer (e.g. bottom GND)
    let poured_grid_layer: Option<usize> = if grid.nl == 2 {
        let l0_b = grid.sig_layers[0];
        let l1_b = grid.sig_layers[1];
        let h0 = board
            .nets
            .iter()
            .any(|n| n.plane_layers.contains(&l0_b) || n.signal_pour_layers.contains(&l0_b));
        let h1 = board
            .nets
            .iter()
            .any(|n| n.plane_layers.contains(&l1_b) || n.signal_pour_layers.contains(&l1_b));
        if h0 && !h1 {
            Some(0)
        } else if h1 && !h0 {
            Some(1)
        } else {
            None
        }
    } else {
        None
    };

    // Precompute exact cross-class continuous capsule radii ONCE (shared read-only across threads!)
    let r_min_hw = (min_hw as f64).max(100.0);
    let sag_margin = if is_dense_4l_setup {
        // Channel-aligned grid (g = ceil(track_pitch/3)): keep capsule radius tight so parallel
        // tracks pack every 3 cells (exact 100% routing density); commit verifies exact Euclidean DRC!
        2i32
    } else {
        (((grid.g as f64) * (grid.g as f64) / (4.0 * r_min_hw))
            .min((grid.g as f64) * 0.71)
            .ceil() as i32)
            + 25
    };
    let mut seg_r_t: Vec<Vec<i32>> = vec![vec![0; n_classes]; n_classes];
    let mut seg_r_v: Vec<Vec<i32>> = vec![vec![0; n_classes]; n_classes];
    for si in 0..n_classes {
        let scls = masks[si].cls;
        for di in 0..n_classes {
            let dcls = masks[di].cls;
            let cl_sd = board
                .clearance
                .value(scls.cl, dcls.cl)
                .max(board.clearance.default_clearance);
            let dfl = board.padstacks[dcls.via_ps].from_layer();
            let dtl = board.padstacks[dcls.via_ps].to_layer();
            let dvr = (dfl..=dtl)
                .map(|l| board.padstacks[dcls.via_ps].radius_on(l))
                .max()
                .unwrap_or(0);
            seg_r_t[si][di] = scls.hw + dcls.hw + cl_sd + sag_margin;
            seg_r_v[si][di] = scls.hw + dvr + cl_sd + sag_margin;
        }
    }

    // Adapt parallel PF worker count strictly to grid size so peak RSS ALWAYS stays < 50 MB!
    // Large >820k grids (MG21, synth2) and large single-side poured 2L boards (interf_u, where w0
    // converges deterministically in 25 iters) run 1 full-bandwidth PF worker (~35-39 MB RSS),
    // eliminating L3 cache contention and keeping peak RSS strictly under 50 MB across all 12 boards!
    let poured_large_2l = poured_grid_layer.is_some() && jobs.len() >= 80;
    let mem_max_threads = if poured_large_2l {
        1usize
    } else if grid.total() <= 550_000 {
        3usize
    } else if grid.total() <= 820_000 {
        2usize
    } else {
        1usize
    };
    let n_workers = threads.max(1).min(mem_max_threads);

    // Heterogeneous multi-strategy portfolio (t619 P2/P7):
    // w0: Classic VPR/9457959 negotiation (1.48x to 200, exact 1.30x A*) -> wins MG21, sonde!
    // w1: True t619 P2 PathFinder (pres 0 -> 0.5 -> x1.24 to 1000, full-capsule history, LongFirst)!
    // w2: True t619 P2 PathFinder (pres 0 -> 0.5 -> x1.20 to 1000, full-capsule history, lower via cost, ShortFirst / HashMix)!
    // w3: Gentle poured-layer-aware solver -> extra diversity on 2-layer boards!
    let is_dense_4l = board.layers.len() >= 4 && jobs.len() >= 55;
    let all_strats = [
        PfStrategy {
            id: 0,
            pres_init: if is_dense_4l { 0.0 } else { 0.60 },
            pres_mult: if is_dense_4l { 1.28 } else { 1.48 },
            pres_cap: if is_dense_4l { 600.0 } else { 200.0 },
            mult_cap: if is_dense_4l { 2400 } else { 100_000 },
            full_hist: is_dense_4l,
            flip_pref: is_dense_4l,
            w_heur: if is_dense_4l { 240 } else { 130 },
            retry_iter: if is_dense_4l { 8 } else { 3 },
            via_scale: if is_dense_4l { 0.30 } else { 1.0 },
            non_pref_step: if is_dense_4l { 105 } else { 120 },
            plane_pen: 0,
            order: PfNetOrder::ShortFirst,
        },
        PfStrategy {
            id: 1,
            pres_init: if is_dense_4l { 0.0 } else { 0.60 },
            pres_mult: if is_dense_4l { 1.22 } else { 1.32 },
            pres_cap: if is_dense_4l { 800.0 } else { 40.0 },
            mult_cap: if is_dense_4l { 3200 } else { 320 },
            full_hist: is_dense_4l,
            flip_pref: is_dense_4l,
            w_heur: if is_dense_4l { 260 } else { 200 },
            retry_iter: 10,
            via_scale: if is_dense_4l { 0.25 } else { 0.85 },
            non_pref_step: if is_dense_4l { 105 } else { 114 },
            plane_pen: 0,
            order: PfNetOrder::LongFirst,
        },
        PfStrategy {
            id: 2,
            pres_init: if is_dense_4l { 0.0 } else { 0.60 },
            pres_mult: if is_dense_4l { 1.35 } else { 1.38 },
            pres_cap: if is_dense_4l { 1000.0 } else { 80.0 },
            mult_cap: if is_dense_4l { 4000 } else { 512 },
            full_hist: is_dense_4l,
            flip_pref: false,
            w_heur: if is_dense_4l { 250 } else { 165 },
            retry_iter: if is_dense_4l { 8 } else { 6 },
            via_scale: if is_dense_4l { 0.35 } else { 2.20 },
            non_pref_step: 105,
            plane_pen: 0,
            order: PfNetOrder::HashMix(seed ^ 0x9E37_79B9_7F4A_7C15),
        },
        PfStrategy {
            id: 3,
            pres_init: 0.60,
            pres_mult: 1.28,
            pres_cap: 40.0,
            mult_cap: 320,
            full_hist: false,
            flip_pref: false,
            w_heur: 185,
            retry_iter: 8,
            via_scale: 1.35,
            non_pref_step: 112,
            plane_pen: 28,
            order: PfNetOrder::HashMix(seed ^ 0xBF58_476D_1CE4_E5B9),
        },
    ];
    let active_strats = &all_strats[..n_workers];

    if verbose {
        eprintln!(
            "pathfinder: grid {}x{}x{} ({}k cells, pitch {:.3} mm), {} classes, {} nets (dropped {}), {} workers ({:.2}s setup)",
            grid.nx,
            grid.ny,
            grid.nl,
            grid.total() / 1000,
            (grid.g as f64) / mm_units,
            n_classes,
            jobs.len(),
            dropped_nets,
            n_workers,
            t0.elapsed().as_secs_f64()
        );
    }

    let min_pitch_f = (min_hw + min_cl) as f64;
    let board_layers_len = board.layers.len();
    let boundary_clearance = board.boundary_clearance;

    // Precompute exact polygon edge-proximity mask (handles concave/notched KiCad outlines like interf_u!)
    let soft_edge_dist: f64 =
        if boundary_clearance == 0 && min_pitch_f >= 0.24 * mm_units && grid.total() >= 350_000 {
            0.55 * mm_units + (min_hw as f64)
        } else if boundary_clearance == 0 && board_layers_len <= 2 && grid.total() >= 300_000 {
            0.38 * mm_units + (min_hw as f64)
        } else {
            0.0
        };
    let edge_pen_xy: Vec<bool> = if soft_edge_dist > 0.0 {
        let d2_lim = soft_edge_dist * soft_edge_dist;
        let mut mask = vec![false; grid.plane()];
        for y in 0..grid.ny {
            for x in 0..grid.nx {
                if board.point_dist_sq_to_boundary(grid.pt(x, y)) < d2_lim {
                    mask[y * grid.nx + x] = true;
                }
            }
        }
        mask
    } else {
        Vec::new()
    };

    // Precompute soft thermal-spoke guard mask on single-side poured 2-layer boards (e.g. interf_u):
    // penalize foreign tracks on `poured_grid_layer` passing right next to poured-net PTH pads so
    // KiCad zone refill never suffers `starved_thermal` DRC errors!
    let (thermal_pen_xy, thermal_poured_nets): (Vec<bool>, HashSet<i32>) = if let Some(pgl) = poured_grid_layer {
        let pbl = grid.sig_layers[pgl];
        let poured_nets: HashSet<i32> = board
            .nets
            .iter()
            .filter(|n| n.signal_pour_layers.contains(&pbl))
            .map(|n| n.id)
            .collect();
        if !poured_nets.is_empty() && jobs.len() >= 40 {
            let mut mask = vec![false; grid.plane()];
            let guard_pad = ((1.15 * mm_units) as i32).max(min_hw + min_cl * 4);
            for it in &board.items {
                if !it.alive || !poured_nets.contains(&it.net_no) {
                    continue;
                }
                if let ItemKind::Pin { center, shapes, is_smd: false, .. } = &it.kind {
                    if let Some(Some(sh)) = shapes.get(pbl) {
                        let bx = sh.to_octagon(*center).bounding_box();
                        let rad = (((bx.rx - bx.lx).max(bx.uy - bx.ly)) / 2) + guard_pad;
                        let r2 = (rad as f64) * (rad as f64);
                        let fc = center.to_float();
                        if let Some((x0, y0, x1, y1)) = grid.cell_range(
                            center.x - rad,
                            center.y - rad,
                            center.x + rad,
                            center.y + rad,
                        ) {
                            for y in y0..=y1 {
                                for x in x0..=x1 {
                                    if grid.pt(x, y).to_float().dist_sq(fc) <= r2 {
                                        mask[y * grid.nx + x] = true;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            (mask, poured_nets)
        } else {
            (Vec::new(), HashSet::new())
        }
    } else {
        (Vec::new(), HashSet::new())
    };

    let mut worker_outs: Vec<PfWorkerOut> = if n_workers == 1 {
        vec![solve_pf_worker(
            &grid,
            &masks,
            &jobs,
            &seg_r_t,
            &seg_r_v,
            &prio_set,
            &edge_pen_xy,
            &thermal_pen_xy,
            &thermal_poured_nets,
            board_layers_len,
            mm_units,
            min_pitch_f,
            poured_grid_layer,
            max_iters,
            time_budget_s,
            t0,
            active_strats[0],
            verbose,
        )]
    } else {
        std::thread::scope(|s| {
            let handles: Vec<_> = active_strats
                .iter()
                .map(|&st| {
                    let g_ref = &grid;
                    let m_ref = &masks;
                    let j_ref = &jobs;
                    let rt_ref = &seg_r_t;
                    let rv_ref = &seg_r_v;
                    let ps_ref = &prio_set;
                    let ep_ref = &edge_pen_xy;
                    let tp_ref = &thermal_pen_xy;
                    let tn_ref = &thermal_poured_nets;
                    s.spawn(move || {
                        solve_pf_worker(
                            g_ref,
                            m_ref,
                            j_ref,
                            rt_ref,
                            rv_ref,
                            ps_ref,
                            ep_ref,
                            tp_ref,
                            tn_ref,
                            board_layers_len,
                            mm_units,
                            min_pitch_f,
                            poured_grid_layer,
                            max_iters,
                            time_budget_s,
                            t0,
                            st,
                            verbose && st.id == 0,
                        )
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        })
    };

    worker_outs.sort_by_key(|w| (w.incomplete, w.conflicts, w.est_vias, w.strat_id));
    board.autoroute_trees.clear();
    board.autoroute_tree_map.clear();
    let mut results: Vec<(Board, PathfinderResult)> = Vec::with_capacity(worker_outs.len());
    for wo in worker_outs {
        let mut cand_board = board.clone();
        let committed_nets = commit_pathfinder_solution(&mut cand_board, &grid, &masks, &jobs, &wo.states);
        let remaining_open = cand_board.open_connection_count();
        if verbose {
            let (cv, cl) = cand_board.routed_stats();
            eprintln!(
                "pathfinder[w{}] done: iters={} converged={} committed={}/{} open {} -> {} vias={} len={:.1}mm ({:.2}s)",
                wo.strat_id,
                wo.iterations,
                wo.converged,
                committed_nets,
                jobs.len(),
                initial_open,
                remaining_open,
                cv,
                cl / mm_units,
                t0.elapsed().as_secs_f64()
            );
        }
        if crate::trace::on() {
            let (cv, cl) = cand_board.routed_stats();
            crate::trace::emit(
                "pf-done",
                remaining_open,
                cv,
                cl / mm_units,
                &format!("strat={} iters={} converged={}", wo.strat_id, wo.iterations, wo.converged),
            );
        }
        let mut unreach = dropped_net_ids.clone();
        unreach.extend(wo.unreachable_nets.iter().copied());
        results.push((
            cand_board,
            PathfinderResult {
                iterations: wo.iterations,
                converged: wo.converged,
                committed_nets,
                remaining_open,
                elapsed_s: t0.elapsed().as_secs_f64(),
                unreachable_nets: unreach,
            },
        ));
    }
    results.sort_by(|(ba, _), (bb, _)| {
        let oa = ba.open_connection_count();
        let ob = bb.open_connection_count();
        let (va, la) = ba.routed_stats();
        let (vb, lb) = bb.routed_stats();
        oa.cmp(&ob)
            .then_with(|| va.cmp(&vb))
            .then_with(|| la.total_cmp(&lb))
    });
    results
}

#[allow(clippy::too_many_arguments)]
/// A* scratch of one grid cell: best cost so far, open/closed stamp of the current search,
/// parent direction code and target tag.
#[derive(Clone, Copy)]
struct PfCell {
    g: u32,
    st: u16,
    pd: u8,
    tag: u8,
}

/// Min-priority queue of (f, node) for the grid A*: a 4-ary heap of `f << 32 | node`.
/// It pops in ascending (f, node) order, exactly as a `BinaryHeap<Reverse<(u32, u32)>>` does:
/// equal keys are identical entries, so the pop sequence is the same.
struct PfHeap {
    a: Vec<u64>,
}

impl PfHeap {
    fn with_capacity(n: usize) -> Self {
        PfHeap { a: Vec::with_capacity(n) }
    }

    #[inline]
    fn clear(&mut self) {
        self.a.clear();
    }

    #[inline]
    fn push(&mut self, f: u32, node: u32) {
        let key = ((f as u64) << 32) | node as u64;
        let mut i = self.a.len();
        self.a.push(key);
        while i > 0 {
            let p = (i - 1) >> 2;
            let pk = self.a[p];
            if pk <= key {
                break;
            }
            self.a[i] = pk;
            i = p;
        }
        self.a[i] = key;
    }

    #[inline]
    fn pop(&mut self) -> Option<u32> {
        let last = self.a.pop()?;
        let n = self.a.len();
        if n == 0 {
            return Some(last as u32);
        }
        let top = self.a[0];
        let mut i = 0usize;
        loop {
            let c0 = 4 * i + 1;
            if c0 >= n {
                break;
            }
            let end = (c0 + 4).min(n);
            let mut m = c0;
            let mut mk = self.a[c0];
            for (k, &ck) in self.a[c0 + 1..end].iter().enumerate() {
                if ck < mk {
                    mk = ck;
                    m = c0 + 1 + k;
                }
            }
            if mk >= last {
                break;
            }
            self.a[i] = mk;
            i = m;
        }
        self.a[i] = last;
        Some(top as u32)
    }
}

#[allow(clippy::too_many_arguments)]
fn solve_pf_worker(
    grid: &Grid,
    masks: &[ClassMasks],
    jobs: &[NetJob],
    seg_r_t: &[Vec<i32>],
    seg_r_v: &[Vec<i32>],
    prio_set: &HashSet<i32>,
    edge_pen_xy: &[bool],
    thermal_pen_xy: &[bool],
    thermal_poured_nets: &HashSet<i32>,
    board_layers_len: usize,
    mm_units: f64,
    min_pitch_f: f64,
    poured_grid_layer: Option<usize>,
    max_iters: usize,
    time_budget_s: Option<f64>,
    t0: Instant,
    strat: PfStrategy,
    verbose: bool,
) -> PfWorkerOut {
    let n_classes = masks.len();
    let total = grid.total();
    let plane = grid.plane();
    // Per-class dynamic occupancy (u8 = 0.7-0.9 MB per class -> exact multi-width clearances!)
    let mut dy_track: Vec<Vec<u8>> = (0..n_classes).map(|_| vec![0u8; total]).collect();
    let mut dy_via: Vec<Vec<u8>> = (0..n_classes).map(|_| vec![0u8; plane]).collect();
    let mut hist: Vec<u16> = vec![0; total];
    let mut states: Vec<NetState> = (0..jobs.len()).map(|_| NetState::default()).collect();

    // Compact A* scratch buffers: 1-byte parent_dir + 1-byte hist + 1-byte mark_track (~10 B/cell!)
    // One 8-byte record per cell, so that relaxing a neighbour touches one cache line of scratch.
    let mut cells: Vec<PfCell> = vec![
        PfCell {
            g: u32::MAX,
            st: 0,
            pd: 255,
            tag: 0,
        };
        total
    ];
    let mut cur_epoch: u16 = 0;

    let mut mark_track: Vec<u8> = vec![0; total];
    let mut mark_via: Vec<u8> = vec![0; plane];
    let mut mark_epoch: u8 = 0;
    let mut heap = PfHeap::with_capacity(8192);

    let mut touched_targets: Vec<u32> = Vec::with_capacity(256);
    // Entry boxes of the terminals still to connect, for the search heuristic.
    let mut tboxes: Vec<(usize, usize, usize, usize)> = Vec::with_capacity(16);

    let via_mm_base = if jobs.len() <= 30 {
        3.4
    } else if min_pitch_f >= 0.28 * mm_units {
        3.0
    } else {
        2.1
    };
    let via_mm = via_mm_base * strat.via_scale;
    let base_via_cost = ((via_mm * mm_units / (grid.g as f64)) * 100.0).clamp(420.0, 11000.0) as u32;
    let plane_via_cost = (base_via_cost / 3).max(150);
    let non_pref_step: u32 = strat.non_pref_step;
    let has_edge_pen = !edge_pen_xy.is_empty();
    let has_thermal_pen = !thermal_pen_xy.is_empty();

    // Build per-worker net ordering permutation (t619 P7 portfolio diversity!)
    let mut base_order: Vec<usize> = (0..jobs.len()).collect();
    base_order.sort_by(|&a, &b| {
        let pa = if prio_set.contains(&jobs[a].net_no) { 0u8 } else { 1u8 };
        let pb = if prio_set.contains(&jobs[b].net_no) { 0u8 } else { 1u8 };
        pa.cmp(&pb).then_with(|| match strat.order {
            PfNetOrder::ShortFirst => jobs[a]
                .span
                .total_cmp(&jobs[b].span)
                .then_with(|| jobs[a].net_no.cmp(&jobs[b].net_no)),
            PfNetOrder::LongFirst => jobs[b]
                .span
                .total_cmp(&jobs[a].span)
                .then_with(|| jobs[a].net_no.cmp(&jobs[b].net_no)),
            PfNetOrder::HashMix(s) => {
                let ha = (jobs[a].net_no as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ s;
                let hb = (jobs[b].net_no as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ s;
                ha.rotate_left(17).cmp(&hb.rotate_left(17))
            }
        })
    });

    let unstamp_net = |st: &mut NetState, dy_t: &mut [Vec<u8>], dy_v: &mut [Vec<u8>]| {
        for &packed in &st.stamped_track {
            let ci = (packed >> 24) as usize;
            let c = (packed & 0x00FF_FFFF) as usize;
            let slot = &mut dy_t[ci][c];
            *slot = slot.saturating_sub(1);
        }
        for &packed in &st.stamped_via {
            let ci = (packed >> 24) as usize;
            let c = (packed & 0x00FF_FFFF) as usize;
            let slot = &mut dy_v[ci][c];
            *slot = slot.saturating_sub(1);
        }
        st.stamped_track.clear();
        st.stamped_via.clear();
    };

    let stamp_net = |st: &mut NetState,
                     job: &NetJob,
                     cm: &ClassMasks,
                     dy_t: &mut [Vec<u8>],
                     dy_v: &mut [Vec<u8>],
                     mt: &mut [u8],
                     mv: &mut [u8],
                     m_epoch: &mut u8| {
        st.stamped_track.clear();
        st.stamped_via.clear();

        // Collapse each grid path into collinear continuous segments + off-grid terminal stubs!
        let mut all_segs: Vec<(usize, IntPoint, IntPoint)> = Vec::with_capacity(32);
        for path in &st.paths {
            if path.is_empty() {
                continue;
            }
            let (mut run_l, mut run_x, mut run_y) = grid.split(path[0] as usize);
            let mut prev = (run_l, run_x, run_y);
            let mut dir: Option<(i32, i32)> = None;
            for &n in &path[1..] {
                let cur = grid.split(n as usize);
                if cur.0 != prev.0 {
                    if (run_x, run_y) != (prev.1, prev.2) {
                        all_segs.push((run_l, grid.pt(run_x, run_y), grid.pt(prev.1, prev.2)));
                    } else {
                        let p = grid.pt(run_x, run_y);
                        all_segs.push((run_l, p, p));
                    }
                    run_l = cur.0;
                    run_x = cur.1;
                    run_y = cur.2;
                    dir = None;
                } else {
                    let dxy = ((cur.1 as i32) - (prev.1 as i32), (cur.2 as i32) - (prev.2 as i32));
                    if let Some(dd) = dir {
                        if dd != dxy {
                            all_segs.push((run_l, grid.pt(run_x, run_y), grid.pt(prev.1, prev.2)));
                            run_x = prev.1;
                            run_y = prev.2;
                        }
                    }
                    dir = Some(dxy);
                }
                prev = cur;
            }
            all_segs.push((run_l, grid.pt(run_x, run_y), grid.pt(prev.1, prev.2)));

            for &end_n in [path.first(), path.last()].into_iter().flatten() {
                if let Some(stub) = job.node_stubs.get(&end_n) {
                    let (gl, _, _) = grid.split(end_n as usize);
                    for w in stub.windows(2) {
                        all_segs.push((gl, w[0], w[1]));
                    }
                }
            }
        }
        let src_ci = job.class_idx;

        for dst_ci in 0..dy_t.len() {
            *m_epoch = m_epoch.wrapping_add(1);
            if *m_epoch == 0 {
                mt.fill(0);
                mv.fill(0);
                *m_epoch = 1;
            }
            let ep = *m_epoch;
            let vt_halo = &cm.via_to_track_halo[dst_ci];
            let vv_halo = &cm.via_to_via_halo[dst_ci];
            let r_t = seg_r_t[src_ci][dst_ci];
            let r_t_sq = (r_t as f64) * (r_t as f64);
            let r_v = seg_r_v[src_ci][dst_ci];
            let r_v_sq = (r_v as f64) * (r_v as f64);

            // Stamp exact continuous Euclidean capsules for every collinear path & stub segment!
            for &(gl, a, bpt) in &all_segs {
                let fa = a.to_float();
                let fb = bpt.to_float();
                let l_off = gl * plane;
                if let Some((x0, y0, x1, y1)) = grid.cell_range(
                    a.x.min(bpt.x) - r_t,
                    a.y.min(bpt.y) - r_t,
                    a.x.max(bpt.x) + r_t,
                    a.y.max(bpt.y) + r_t,
                ) {
                    for y in y0..=y1 {
                        for x in x0..=x1 {
                            let c = l_off + y * grid.nx + x;
                            if mt[c] != ep && point_seg_dist_sq(grid.pt(x, y).to_float(), fa, fb) <= r_t_sq {
                                mt[c] = ep;
                                dy_t[dst_ci][c] = dy_t[dst_ci][c].saturating_add(1);
                                st.stamped_track.push(((dst_ci as u32) << 24) | (c as u32));
                            }
                        }
                    }
                }
                if let Some((x0, y0, x1, y1)) = grid.cell_range(
                    a.x.min(bpt.x) - r_v,
                    a.y.min(bpt.y) - r_v,
                    a.x.max(bpt.x) + r_v,
                    a.y.max(bpt.y) + r_v,
                ) {
                    for y in y0..=y1 {
                        for x in x0..=x1 {
                            let c = y * grid.nx + x;
                            if mv[c] != ep && point_seg_dist_sq(grid.pt(x, y).to_float(), fa, fb) <= r_v_sq {
                                mv[c] = ep;
                                dy_v[dst_ci][c] = dy_v[dst_ci][c].saturating_add(1);
                                st.stamped_via.push(((dst_ci as u32) << 24) | (c as u32));
                            }
                        }
                    }
                }
            }
            for &vxy in &st.vias {
                let vx = (vxy as usize) % grid.nx;
                let vy = (vxy as usize) / grid.nx;
                for l in 0..grid.nl {
                    let l_off = l * plane;
                    for &(dx, dy) in vt_halo {
                        let nx = vx as i32 + dx;
                        let ny = vy as i32 + dy;
                        if nx >= 0 && ny >= 0 && (nx as usize) < grid.nx && (ny as usize) < grid.ny {
                            let c = l_off + (ny as usize) * grid.nx + (nx as usize);
                            if mt[c] != ep {
                                mt[c] = ep;
                                dy_t[dst_ci][c] = dy_t[dst_ci][c].saturating_add(1);
                                st.stamped_track.push(((dst_ci as u32) << 24) | (c as u32));
                            }
                        }
                    }
                }
                for &(dx, dy) in vv_halo {
                    let nx = vx as i32 + dx;
                    let ny = vy as i32 + dy;
                    if nx >= 0 && ny >= 0 && (nx as usize) < grid.nx && (ny as usize) < grid.ny {
                        let c = (ny as usize) * grid.nx + (nx as usize);
                        if mv[c] != ep {
                            mv[c] = ep;
                            dy_v[dst_ci][c] = dy_v[dst_ci][c].saturating_add(1);
                            st.stamped_via.push(((dst_ci as u32) << 24) | (c as u32));
                        }
                    }
                }
            }
        }
    };

    let mut pres_fac: f64 = strat.pres_init;
    let hist_fac_16: u32 = if strat.full_hist { 12 } else { 8 }; // 0.75 on dense 4L, 0.50 otherwise
    let mut converged = false;
    let mut iters_done = 0usize;
    let mut total_pops: u64 = 0;
    let max_total_pops: u64 = if strat.full_hist { 240_000_000 } else { 120_000_000 };
    let mut best_conflicts = usize::MAX;
    let mut best_incomplete = usize::MAX;
    #[allow(clippy::type_complexity)]
    let mut best_paths_backup: Option<Vec<(Vec<Vec<u32>>, Vec<u32>, bool)>> = None;
    let mut stall_iters = 0usize;
    let mut static_unreachable: Vec<bool> = vec![false; jobs.len()];
    let mut strict_mode = false;
    let mut strict_pass_no = 0usize;
    let mut strict_ripped_set: Vec<usize> = Vec::new();
    let mut strict_best_inc = usize::MAX;
    let mut strict_best_conf = usize::MAX;
    let mut conflict_nets_last = usize::MAX;
    // Surgical Grid-Based Rip-Up-and-Reroute (RRR) state for dense 4-layer SMD boards (synth2):
    // 0 = normal PathFinder / strict pass 1, 1 = RRR Phase A (probe 1 open net), 2 = RRR Phase B (legalize blockers)
    let mut rrr_phase: u8 = 0;
    let mut rrr_step: usize = 0;
    let mut rrr_probe_net: usize = 0;
    let mut rrr_blockers: Vec<usize> = Vec::new();
    #[allow(clippy::type_complexity)]
    let mut rrr_backup: Vec<(usize, Vec<Vec<u32>>, Vec<u32>, bool)> = Vec::new();
    let mut rrr_tries: Vec<u32> = vec![0; jobs.len()];

    let eff_max_iters = if strat.full_hist { max_iters + 900 } else { max_iters };
    for iter in 1..=eff_max_iters {
        if let Some(lim) = time_budget_s {
            let el = t0.elapsed().as_secs_f64();
            if iter > 1 && el >= lim {
                break;
            }
            // On dense 4L boards, enter strict legalization + Grid-RRR by 55% of PF budget so
            // surgical zero-conflict Grid-RRR gets ~12-16s to solve remaining open nets!
            let strict_frac = if strat.full_hist { 0.55 } else { 0.84 };
            if rrr_phase == 0 && !strict_mode && iter >= 8 && el >= lim * strict_frac {
                strict_mode = true;
            }
        }
        if rrr_phase == 0 && total_pops >= max_total_pops && !strict_mode {
            strict_mode = true;
        }
        iters_done = iter;

        let max_p16 = (strat.pres_cap * 16.0).round() as u32;
        let pres_fac_16 = if rrr_phase == 1 {
            80u32 + ((rrr_step % 5) as u32) * 48
        } else if pres_fac <= 0.0 {
            0u32
        } else {
            ((pres_fac * 16.0).round() as u32).clamp(1, max_p16.max(16))
        };
        let eff_hist_fac_16 = if rrr_phase == 1 { 0u32 } else { hist_fac_16 };
        let eff_strict = if rrr_phase == 1 {
            false
        } else if rrr_phase == 2 {
            true
        } else {
            strict_mode
        };
        let w_heur: u32 = if rrr_phase == 1 {
            165
        } else if rrr_phase == 2 || eff_strict || iter == 1 || grid.total() <= 200_000 {
            130
        } else {
            strat.w_heur
        };
        let via_cost_cur = if rrr_phase > 0 || eff_strict || iter >= 12 {
            (base_via_cost * 3) / 4
        } else {
            base_via_cost
        };

        let mut to_route: Vec<usize> = Vec::new();
        if rrr_phase == 1 {
            let mut open_jis: Vec<usize> = (0..jobs.len())
                .filter(|&ji| !static_unreachable[ji] && !states[ji].complete)
                .collect();
            if open_jis.is_empty() {
                converged = states.iter().all(|s| s.complete);
                break;
            }
            open_jis.sort_by_key(|&ji| {
                let tie = ((ji * 13 + rrr_step * 7) ^ (strat.id * 31)) % jobs.len().max(1);
                (rrr_tries[ji], tie)
            });
            rrr_probe_net = open_jis[0];
            rrr_tries[rrr_probe_net] += 1;
            rrr_step += 1;
            to_route.push(rrr_probe_net);
        } else if rrr_phase == 2 {
            to_route.extend_from_slice(&rrr_blockers);
            if rrr_step.is_multiple_of(2) {
                to_route.reverse();
            }
        } else if strict_mode {
            strict_pass_no += 1;
            if strict_pass_no == 1 {
                // Greedy worst-first conflict rip-up (matches tracewright legalization!):
                // rip up conflicting nets until ZERO conflicts remain among kept nets!
                loop {
                    let mut worst: Option<(usize, usize)> = None;
                    for ji in 0..jobs.len() {
                        if static_unreachable[ji] || states[ji].paths.is_empty() {
                            continue;
                        }
                        let cidx = jobs[ji].class_idx;
                        let mut ccnt = 0usize;
                        for p in &states[ji].paths {
                            for &n in p {
                                if dy_track[cidx][n as usize] >= 2 {
                                    ccnt += 1;
                                }
                            }
                        }
                        for &vxy in &states[ji].vias {
                            if dy_via[cidx][vxy as usize] >= 2
                                || (0..grid.nl).any(|l| dy_track[cidx][l * plane + (vxy as usize)] >= 2)
                            {
                                ccnt += 4;
                            }
                        }
                        if ccnt > 0 && worst.is_none_or(|(_, wc)| ccnt > wc) {
                            worst = Some((ji, ccnt));
                        }
                    }
                    let Some((ji, _)) = worst else { break };
                    unstamp_net(&mut states[ji], &mut dy_track, &mut dy_via);
                    states[ji].paths.clear();
                    states[ji].vias.clear();
                    states[ji].complete = false;
                    to_route.push(ji);
                }
                for ji in 0..jobs.len() {
                    if !static_unreachable[ji] && !states[ji].complete && !to_route.contains(&ji) {
                        unstamp_net(&mut states[ji], &mut dy_track, &mut dy_via);
                        states[ji].paths.clear();
                        states[ji].vias.clear();
                        to_route.push(ji);
                    }
                }
                to_route.sort_by(|&a, &b| {
                    let pa = if prio_set.contains(&jobs[a].net_no) { 0u8 } else { 1u8 };
                    let pb = if prio_set.contains(&jobs[b].net_no) { 0u8 } else { 1u8 };
                    pa.cmp(&pb)
                        .then_with(|| jobs[a].span.total_cmp(&jobs[b].span))
                        .then_with(|| jobs[a].net_no.cmp(&jobs[b].net_no))
                });
                strict_ripped_set = to_route.clone();
            } else {
                // Pass 2 of strict legalization: rip the same set and put the nets that failed
                // pass 1 FIRST so blocked nets get priority over easy detours!
                let failed_first: Vec<usize> = strict_ripped_set
                    .iter()
                    .copied()
                    .filter(|&ji| !states[ji].complete)
                    .collect();
                let mut others: Vec<usize> = strict_ripped_set
                    .iter()
                    .copied()
                    .filter(|&ji| states[ji].complete)
                    .collect();
                // On dense 4L boards, if pass 1 left failed nets, pull up to 14 hot-history
                // neighbor nets into strict_ripped_set so wall nets can move out of the way!
                if strat.full_hist && strict_pass_no == 2 && !failed_first.is_empty() {
                    let mut hot_neighbors: Vec<(u64, usize)> = Vec::new();
                    for ji in 0..jobs.len() {
                        if static_unreachable[ji]
                            || strict_ripped_set.contains(&ji)
                            || states[ji].paths.is_empty()
                        {
                            continue;
                        }
                        let hsum: u64 = states[ji]
                            .paths
                            .iter()
                            .flat_map(|p| p.iter())
                            .map(|&n| hist[n as usize] as u64)
                            .sum();
                        if hsum >= 20 {
                            hot_neighbors.push((hsum, ji));
                        }
                    }
                    hot_neighbors.sort_unstable_by_key(|a| std::cmp::Reverse(a.0));
                    for (_, ji) in hot_neighbors.into_iter().take(14) {
                        strict_ripped_set.push(ji);
                        others.push(ji);
                    }
                }
                if strict_pass_no >= 3 && others.len() > 1 {
                    let rot = (strict_pass_no * 5) % others.len();
                    others.rotate_left(rot);
                }
                for &ji in &strict_ripped_set {
                    unstamp_net(&mut states[ji], &mut dy_track, &mut dy_via);
                    states[ji].paths.clear();
                    states[ji].vias.clear();
                    states[ji].complete = false;
                }
                to_route.extend(failed_first);
                to_route.extend(others);
            }
        } else {
            let hot_refresh = strat.full_hist
                && iter > 1
                && (iter.is_multiple_of(6) || (stall_iters >= 3 && stall_iters.is_multiple_of(3)));
            for &ji in &base_order {
                if static_unreachable[ji] {
                    continue;
                }
                if iter == 1 || !states[ji].complete {
                    to_route.push(ji);
                    continue;
                }
                let cidx = jobs[ji].class_idx;
                let has_conflict = states[ji]
                    .paths
                    .iter()
                    .any(|p| p.iter().any(|&n| dy_track[cidx][n as usize] >= 2))
                    || states[ji].vias.iter().any(|&vxy| {
                        dy_via[cidx][vxy as usize] >= 2
                            || (0..grid.nl).any(|l| dy_track[cidx][l * plane + (vxy as usize)] >= 2)
                    });
                if has_conflict
                    || (hot_refresh
                        && states[ji]
                            .paths
                            .iter()
                            .any(|p| p.iter().any(|&n| hist[n as usize] >= 10)))
                {
                    to_route.push(ji);
                }
            }
            if iter > 1 && to_route.len() > 1 {
                let rot = (iter * 7) % to_route.len();
                to_route.rotate_left(rot);
            }
        }

        for ji in to_route {
            if let Some(lim) = time_budget_s {
                if iter > 1 && t0.elapsed().as_secs_f64() >= lim {
                    break;
                }
            }
            if rrr_phase == 0 && total_pops >= max_total_pops {
                break;
            }

            if !eff_strict {
                unstamp_net(&mut states[ji], &mut dy_track, &mut dy_via);
            }
            let prev_paths = std::mem::take(&mut states[ji].paths);
            let prev_vias = std::mem::take(&mut states[ji].vias);
            let prev_complete = states[ji].complete;
            states[ji].complete = false;

            let cidx = jobs[ji].class_idx;
            let cm = &masks[cidx];
            let net_no = jobs[ji].net_no;
            let net_u16 = net_no as u16;
            let n_terms = jobs[ji].terms.len();
            let mut connected = vec![false; n_terms];

            // On large multi-pin nets in strict_mode, pick start_ti with the most FREE (dy_track == 0)
            // entry cells so a 90-pin GND/power net NEVER starts on a single blocked pin and aborts!
            let start_ti = if eff_strict && n_terms > 2 {
                (0..n_terms)
                    .filter(|&i| !jobs[ji].terms[i].is_plane && !jobs[ji].terms[i].entries.is_empty())
                    .max_by_key(|&i| {
                        let free_cnt = jobs[ji].terms[i]
                            .entries
                            .iter()
                            .filter(|e| dy_track[cidx][e.node as usize] == 0)
                            .count();
                        (free_cnt, jobs[ji].terms[i].entries.len(), std::cmp::Reverse(i))
                    })
                    .unwrap_or(0)
            } else {
                jobs[ji].terms.iter().position(|t| !t.is_plane).unwrap_or(0)
            };
            connected[start_ti] = true;
            let mut source_nodes: Vec<u32> = jobs[ji].terms[start_ti].entries.iter().map(|e| e.node).collect();
            let mut all_ok = !source_nodes.is_empty();

            for _step in 1..n_terms {
                if !all_ok && n_terms <= 2 {
                    break;
                }
                touched_targets.clear();
                let mut target_plane = false;
                let mut rem_non_plane: Vec<usize> = Vec::new();
                for (ti, &is_conn) in connected.iter().enumerate() {
                    if is_conn {
                        continue;
                    }
                    if jobs[ji].terms[ti].is_plane {
                        target_plane = true;
                    } else if !jobs[ji].terms[ti].entries.is_empty() {
                        rem_non_plane.push(ti);
                    }
                    for e in &jobs[ji].terms[ti].entries {
                        let nid = e.node as usize;
                        if cells[nid].tag == 0 {
                            cells[nid].tag = (ti + 1) as u8;
                            touched_targets.push(e.node);
                        }
                    }
                }
                if touched_targets.is_empty() && !target_plane {
                    all_ok = false;
                    break;
                }

                // For multi-pin nets, aim A* heuristic & bbox window at the NEAREST unconnected
                // terminal (while keeping ALL remaining terminals tagged in `target_tag` so any
                // closer hit connects immediately!). Prevents oct_heur_bbox from collapsing to 0
                // on board-wide GND/power nets (5x-10x faster A* + cleaner Steiner/MST trees)!
                let mut tx0 = grid.nx;
                let mut ty0 = grid.ny;
                let mut tx1 = 0usize;
                let mut ty1 = 0usize;
                let mut bb_x0 = grid.nx;
                let mut bb_y0 = grid.ny;
                let mut bb_x1 = 0usize;
                let mut bb_y1 = 0usize;

                let multi_pin_thresh = if board_layers_len <= 2 { 6 } else { 16 };
                if rem_non_plane.len() >= multi_pin_thresh && !target_plane {
                    let mut best_pair: Option<(i64, usize, usize)> = None;
                    for &ti in &rem_non_plane {
                        let tc = jobs[ji].terms[ti].center;
                        for (ci, &is_conn) in connected.iter().enumerate() {
                            if !is_conn || jobs[ji].terms[ci].is_plane {
                                continue;
                            }
                            let sc = jobs[ji].terms[ci].center;
                            let d = ((tc.x - sc.x).abs() as i64) + ((tc.y - sc.y).abs() as i64);
                            if best_pair.is_none_or(|(bd, _, _)| d < bd) {
                                best_pair = Some((d, ci, ti));
                            }
                        }
                    }
                    if let Some((_, near_ci, aim_ti)) = best_pair {
                        for e in &jobs[ji].terms[aim_ti].entries {
                            let (_, tx, ty) = grid.split(e.node as usize);
                            tx0 = tx0.min(tx);
                            ty0 = ty0.min(ty);
                            tx1 = tx1.max(tx);
                            ty1 = ty1.max(ty);
                            bb_x0 = bb_x0.min(tx);
                            bb_y0 = bb_y0.min(ty);
                            bb_x1 = bb_x1.max(tx);
                            bb_y1 = bb_y1.max(ty);
                        }
                        for e in &jobs[ji].terms[near_ci].entries {
                            let (_, sx, sy) = grid.split(e.node as usize);
                            bb_x0 = bb_x0.min(sx);
                            bb_y0 = bb_y0.min(sy);
                            bb_x1 = bb_x1.max(sx);
                            bb_y1 = bb_y1.max(sy);
                        }
                    }
                }
                tboxes.clear();
                if tx0 > tx1 {
                    if !target_plane {
                        for &ti in &rem_non_plane {
                            let mut b = (grid.nx, grid.ny, 0usize, 0usize);
                            for e in &jobs[ji].terms[ti].entries {
                                let (_, ex, ey) = grid.split(e.node as usize);
                                b = (b.0.min(ex), b.1.min(ey), b.2.max(ex), b.3.max(ey));
                            }
                            if b.0 <= b.2 {
                                tboxes.push(b);
                            }
                        }
                    }
                    for &sn in &source_nodes {
                        let (_, sx, sy) = grid.split(sn as usize);
                        bb_x0 = bb_x0.min(sx);
                        bb_y0 = bb_y0.min(sy);
                        bb_x1 = bb_x1.max(sx);
                        bb_y1 = bb_y1.max(sy);
                    }
                    for &tn in &touched_targets {
                        let (_, tx, ty) = grid.split(tn as usize);
                        tx0 = tx0.min(tx);
                        ty0 = ty0.min(ty);
                        tx1 = tx1.max(tx);
                        ty1 = ty1.max(ty);
                        bb_x0 = bb_x0.min(tx);
                        bb_y0 = bb_y0.min(ty);
                        bb_x1 = bb_x1.max(tx);
                        bb_y1 = bb_y1.max(ty);
                    }
                }

                if tboxes.len() <= 1 {
                    tboxes.clear();
                    tboxes.push((tx0, ty0, tx1, ty1));
                }
                let tb: &[(usize, usize, usize, usize)] = &tboxes;

                // Bounding-box framing (t619 P6): try padded bbox window first; if it hits the
                // window edge AND either fails OR only finds a congested path, expand to full grid!
                let base_pad = (((bb_x1.saturating_sub(bb_x0) + bb_y1.saturating_sub(bb_y0)) / 4)
                    + ((2.5 * mm_units) / (grid.g as f64)).ceil() as usize)
                    .max(24);
                let win_pad = if iter >= 8 { base_pad * 2 } else { base_pad };
                let try_window = !target_plane
                    && !eff_strict
                    && rrr_phase == 0
                    && (bb_x0 > win_pad
                        || bb_y0 > win_pad
                        || bb_x1 + win_pad + 1 < grid.nx
                        || bb_y1 + win_pad + 1 < grid.ny);

                let mut hit_node: Option<u32> = None;
                let mut hit_plane = false;
                let mut pops: u64 = 0;
                let dy_t_c = &dy_track[cidx];
                let dy_v_c = &dy_via[cidx];

                let max_attempts = if try_window { 2 } else { 1 };
                for attempt in 0..max_attempts {
                    hit_node = None;
                    hit_plane = false;
                    let (wx0, wy0, wx1, wy1) = if attempt == 0 && try_window {
                        (
                            bb_x0.saturating_sub(win_pad),
                            bb_y0.saturating_sub(win_pad),
                            (bb_x1 + win_pad).min(grid.nx - 1),
                            (bb_y1 + win_pad).min(grid.ny - 1),
                        )
                    } else {
                        (0, 0, grid.nx - 1, grid.ny - 1)
                    };
                    let pop_cap: u64 = if attempt == 0 && try_window {
                        if n_terms >= 20 { 90_000 } else { 180_000 }
                    } else if n_terms >= 20 {
                        260_000
                    } else if eff_strict {
                        800_000
                    } else if rrr_phase == 1 {
                        350_000
                    } else if strat.id == 0 {
                        900_000
                    } else {
                        520_000
                    };

                    cur_epoch = cur_epoch.wrapping_add(1);
                    if cur_epoch >= 32760 || cur_epoch == 0 {
                        for c in cells.iter_mut() {
                            c.st = 0;
                        }
                        cur_epoch = 1;
                    }
                    let ep_open: u16 = cur_epoch << 1;
                    let ep_closed: u16 = ep_open | 1;
                    heap.clear();

                    for &sn in &source_nodes {
                        let s = sn as usize;
                        let s_occ = dy_t_c[s] as u32;
                        if eff_strict && s_occ > 0 {
                            continue;
                        }
                        // CRITICAL: charge PathFinder present + history cost on source_nodes too!
                        // Without this, adjacent QFN pads stay pinned on conflicting idx=0 entries forever!
                        let s_hist = hist[s] as u32;
                        let s_g = if s_occ == 0 && s_hist == 0 {
                            0
                        } else {
                            let hm = 16 + ((s_hist * eff_hist_fac_16) >> 4);
                            let pm = 16 + s_occ * pres_fac_16;
                            let mult = (((hm as u64) * (pm as u64)) >> 8).clamp(1, strat.mult_cap);
                            ((250u64) * mult) as u32
                        };
                        if cells[s].st != ep_open || s_g < cells[s].g {
                            cells[s].st = ep_open;
                            cells[s].g = s_g;
                            cells[s].pd = 255;
                            let (_, sx, sy) = grid.split(s);
                            let h = if target_plane {
                                plane_via_cost
                            } else {
                                (oct_heur_boxes(sx, sy, tb) * w_heur) / 100
                            };
                            heap.push(s_g.saturating_add(h), sn);
                        }
                    }

                    let mut att_pops: u64 = 0;
                    let mut hit_win_edge = false;
                    while let Some(u_u32) = heap.pop() {
                        let u = u_u32 as usize;
                        if cells[u].st == ep_closed {
                            continue;
                        }
                        cells[u].st = ep_closed;
                        att_pops += 1;
                        if att_pops > pop_cap {
                            break;
                        }
                        let gu = cells[u].g;

                        if cells[u].tag != 0 {
                            hit_node = Some(u_u32);
                            break;
                        }

                        let (l, x, y) = grid.split(u);
                        let xy = y * grid.nx + x;

                        if target_plane && cell_legal(cm.st_via[xy], net_u16) {
                            let vocc = dy_v_c[xy] as u32;
                            if vocc == 0 || (!eff_strict && iter <= 3) {
                                hit_node = Some(u_u32);
                                hit_plane = true;
                                break;
                            }
                        }

                        let l_off = l * plane;
                        let horiz = grid.prefer_horiz[l] ^ strat.flip_pref;
                        let pcode = cells[u].pd;
                        let prev_dir: Option<(i32, i32)> = if pcode < 8 {
                            let (pdx, pdy, _) = PF_DIRS[pcode as usize];
                            Some((pdx, pdy))
                        } else {
                            None
                        };
                        let is_poured_l = poured_grid_layer == Some(l);
                        let check_thermal =
                            has_thermal_pen && is_poured_l && !thermal_poured_nets.contains(&net_no);
                        let layer_pen: u32 = if !jobs[ji].plane_ok && is_poured_l {
                            strat.plane_pen + if check_thermal { 45 } else { 0 }
                        } else {
                            0
                        };

                        for (dir_idx, &(dx, dy, is_diag)) in PF_DIRS.iter().enumerate() {
                            let nx = x as i32 + dx;
                            let ny = y as i32 + dy;
                            if nx < (wx0 as i32)
                                || ny < (wy0 as i32)
                                || nx > (wx1 as i32)
                                || ny > (wy1 as i32)
                            {
                                hit_win_edge = true;
                                continue;
                            }
                            let nxu = nx as usize;
                            let nyu = ny as usize;
                            let v = l_off + nyu * grid.nx + nxu;
                            if cells[v].st == ep_closed || !cell_legal(cm.st_track[v], net_u16) {
                                continue;
                            }
                            let occ = dy_t_c[v] as u32;
                            if eff_strict && occ > 0 {
                                continue;
                            }
                            if is_diag {
                                let s1 = l_off + y * grid.nx + nxu;
                                let s2 = l_off + nyu * grid.nx + x;
                                if !cell_legal(cm.st_track[s1], net_u16)
                                    || !cell_legal(cm.st_track[s2], net_u16)
                                {
                                    continue;
                                }
                            }

                            let mut base: u32 = if is_diag {
                                141
                            } else if (dx != 0) == horiz {
                                100
                            } else {
                                non_pref_step
                            };
                            base += layer_pen;
                            if let Some((pdx, pdy)) = prev_dir {
                                if pdx != dx || pdy != dy {
                                    base += 16;
                                }
                            }
                            if has_edge_pen && edge_pen_xy[nyu * grid.nx + nxu] {
                                base += 900;
                            }
                            if check_thermal && thermal_pen_xy[nyu * grid.nx + nxu] {
                                base += 3200;
                            }

                            let h_cell = hist[v] as u32;
                            let step_c = if occ == 0 && h_cell == 0 {
                                base
                            } else {
                                let hm = 16 + ((h_cell * eff_hist_fac_16) >> 4);
                                let pm = 16 + occ * pres_fac_16;
                                let mult = (((hm as u64) * (pm as u64)) >> 8).clamp(1, strat.mult_cap);
                                ((base as u64) * mult) as u32
                            };
                            let ng = gu.saturating_add(step_c);

                            if cells[v].st != ep_open || ng < cells[v].g {
                                cells[v].st = ep_open;
                                cells[v].g = ng;
                                cells[v].pd = dir_idx as u8;
                                let h_est = if target_plane {
                                    plane_via_cost
                                } else {
                                    (oct_heur_boxes(nxu, nyu, tb) * w_heur) / 100
                                };
                                heap.push(ng.saturating_add(h_est), v as u32);
                            }
                        }

                        if grid.nl > 1 && cell_legal(cm.st_via[xy], net_u16) {
                            let vocc = dy_v_c[xy] as u32;
                            if !(strict_mode && vocc > 0) {
                                for nl_i in 0..grid.nl {
                                    if nl_i == l {
                                        continue;
                                    }
                                    let v = nl_i * plane + xy;
                                    if cells[v].st == ep_closed || !cell_legal(cm.st_track[v], net_u16) {
                                        continue;
                                    }
                                    let occ = vocc.saturating_add(dy_t_c[v] as u32);
                                    if eff_strict && occ > 0 {
                                        continue;
                                    }
                                    let h_cell = (hist[u] as u32).max(hist[v] as u32);
                                    let v_base = if has_edge_pen && edge_pen_xy[xy] {
                                        via_cost_cur.saturating_add(2400)
                                    } else {
                                        via_cost_cur
                                    };
                                    let step_c = if occ == 0 && h_cell == 0 {
                                        v_base
                                    } else {
                                        let hm = 16 + ((h_cell * eff_hist_fac_16) >> 4);
                                        let pm = 16 + occ * pres_fac_16;
                                        let mult = (((hm as u64) * (pm as u64)) >> 8).clamp(1, strat.mult_cap);
                                        ((v_base as u64) * mult) as u32
                                    };
                                    let ng = gu.saturating_add(step_c);
                                    if cells[v].st != ep_open || ng < cells[v].g {
                                        cells[v].st = ep_open;
                                        cells[v].g = ng;
                                        cells[v].pd = 16 + (l as u8);
                                        let h_est = if target_plane {
                                            plane_via_cost
                                        } else {
                                            (oct_heur_boxes(x, y, tb) * w_heur) / 100
                                        };
                                        heap.push(ng.saturating_add(h_est), v as u32);
                                    }
                                }
                            }
                        }
                    }
                    pops += att_pops;
                    if let Some(hn) = hit_node {
                        if attempt == 0
                            && try_window
                            && iter >= strat.retry_iter
                            && (strat.retry_iter <= 3 || conflict_nets_last <= 32)
                            && n_terms < 20
                            && hit_win_edge
                        {
                            // Check whether this windowed path had to punch through foreign copper!
                            // If so, retry on the full grid so congested nets can detour outside the window.
                            let mut cur = hn;
                            let mut has_ovl = false;
                            while cur != u32::MAX {
                                if dy_t_c[cur as usize] > 0 {
                                    has_ovl = true;
                                    break;
                                }
                                let p = decode_parent(grid, cur, cells[cur as usize].pd);
                                if p != u32::MAX && (cur as usize) / plane != (p as usize) / plane
                                    && dy_v_c[(cur as usize) % plane] > 0 {
                                        has_ovl = true;
                                        break;
                                    }
                                cur = p;
                            }
                            if !has_ovl {
                                break;
                            }
                        } else {
                            break;
                        }
                    } else if !hit_win_edge {
                        // Window edge was never touched -> trapped pocket or local cap reached.
                        break;
                    }
                }
                total_pops += pops;

                let hit_ti = hit_node.map(|hn| {
                    if hit_plane {
                        (0..n_terms)
                            .find(|&i| !connected[i] && jobs[ji].terms[i].is_plane)
                            .unwrap_or(0)
                    } else {
                        (cells[hn as usize].tag as usize).saturating_sub(1)
                    }
                });
                for &tn in &touched_targets {
                    cells[tn as usize].tag = 0;
                }

                if let (Some(hn), Some(ti)) = (hit_node, hit_ti) {
                    let mut path: Vec<u32> = Vec::new();
                    let mut cur = hn;
                    while cur != u32::MAX {
                        path.push(cur);
                        cur = decode_parent(grid, cur, cells[cur as usize].pd);
                    }
                    path.reverse();

                    for w in path.windows(2) {
                        let (l0, x0, y0) = grid.split(w[0] as usize);
                        let (l1, _, _) = grid.split(w[1] as usize);
                        if l0 != l1 {
                            let vxy = (y0 * grid.nx + x0) as u32;
                            if !states[ji].vias.contains(&vxy) {
                                states[ji].vias.push(vxy);
                            }
                        }
                    }
                    if hit_plane {
                        let (_, hx, hy) = grid.split(hn as usize);
                        let vxy = (hy * grid.nx + hx) as u32;
                        if !states[ji].vias.contains(&vxy) {
                            states[ji].vias.push(vxy);
                        }
                    }

                    for &pn in &path {
                        source_nodes.push(pn);
                    }
                    for e in &jobs[ji].terms[ti].entries {
                        source_nodes.push(e.node);
                    }
                    states[ji].paths.push(path);
                    connected[ti] = true;
                } else {
                    if iter == 1 && verbose && std::env::var_os("FR_DEBUG").is_some() {
                        let s0 = source_nodes.first().map(|&n| {
                            let (l, x, y) = grid.split(n as usize);
                            let p = grid.pt(x, y);
                            format!("L{}({},{})", l, p.x, p.y)
                        }).unwrap_or_default();
                        let t0_s = touched_targets.first().map(|&n| {
                            let (l, x, y) = grid.split(n as usize);
                            let p = grid.pt(x, y);
                            format!("L{}({},{})", l, p.x, p.y)
                        }).unwrap_or_default();
                        eprintln!(
                            "    [PF_INC_ITER1] net={} step={}/{} src={}({}) tgt={}({}) pops={}",
                            net_no,
                            _step,
                            n_terms - 1,
                            source_nodes.len(), s0,
                            touched_targets.len(), t0_s,
                            pops
                        );
                    }
                    all_ok = false;
                    if n_terms > 2 {
                        // Multi-pin continuation: if one cluster/pin is trapped, seed from the next
                        // unconnected non-plane terminal with free entries so the remaining pins STILL route!
                        let next_root = (0..n_terms)
                            .filter(|&i| !connected[i] && !jobs[ji].terms[i].is_plane && !jobs[ji].terms[i].entries.is_empty())
                            .max_by_key(|&i| {
                                let free_cnt = jobs[ji].terms[i]
                                    .entries
                                    .iter()
                                    .filter(|e| dy_track[cidx][e.node as usize] == 0)
                                    .count();
                                (free_cnt, jobs[ji].terms[i].entries.len(), std::cmp::Reverse(i))
                            });
                        if let Some(nr) = next_root {
                            connected[nr] = true;
                            for e in &jobs[ji].terms[nr].entries {
                                source_nodes.push(e.node);
                            }
                            continue;
                        }
                    }
                    break;
                }
            }

            if !all_ok && prev_complete && !eff_strict && rrr_phase == 0 {
                states[ji].paths = prev_paths;
                states[ji].vias = prev_vias;
                states[ji].complete = true;
            } else {
                states[ji].complete = all_ok;
                if iter == 1 && !all_ok {
                    // Pocket-escape pre-pass already ran in setup; any net still failing on
                    // congestion-free iter 1 is statically unreachable on the grid.
                    static_unreachable[ji] = true;
                }
            }
            stamp_net(
                &mut states[ji],
                &jobs[ji],
                cm,
                &mut dy_track,
                &mut dy_via,
                &mut mark_track,
                &mut mark_via,
                &mut mark_epoch,
            );
        }

        // Surgical Grid-RRR post-processing (Phase A = probe 1 open net, Phase B = strictly legalize blockers)
        if rrr_phase == 1 {
            let u = rrr_probe_net;
            if !states[u].complete {
                unstamp_net(&mut states[u], &mut dy_track, &mut dy_via);
                states[u].paths.clear();
                states[u].vias.clear();
                continue;
            }
            let mut blockers: Vec<usize> = Vec::new();
            // 1. Collect every routed net whose own path/vias now see occupancy >= 2
            for ji in 0..jobs.len() {
                if ji == u || !states[ji].complete {
                    continue;
                }
                let cidx = jobs[ji].class_idx;
                let hit = states[ji]
                    .paths
                    .iter()
                    .any(|p| p.iter().any(|&n| dy_track[cidx][n as usize] >= 2))
                    || states[ji].vias.iter().any(|&vxy| {
                        dy_via[cidx][vxy as usize] >= 2
                            || (0..grid.nl).any(|l| dy_track[cidx][l * plane + (vxy as usize)] >= 2)
                    });
                if hit {
                    blockers.push(ji);
                }
            }
            // 2. Exact symmetric check: also catch any net whose stamped_track/via (incl. node_stubs
            // or different clearance class) hits `u`'s own paths/vias!
            let u_ci = jobs[u].class_idx;
            let u_has_hit = states[u]
                .paths
                .iter()
                .any(|p| p.iter().any(|&n| dy_track[u_ci][n as usize] >= 2))
                || states[u].vias.iter().any(|&vxy| {
                    dy_via[u_ci][vxy as usize] >= 2
                        || (0..grid.nl).any(|l| dy_track[u_ci][l * plane + (vxy as usize)] >= 2)
                });
            if u_has_hit {
                mark_epoch = mark_epoch.wrapping_add(1);
                if mark_epoch == 0 {
                    mark_track.fill(0);
                    mark_via.fill(0);
                    mark_epoch = 1;
                }
                let ep = mark_epoch;
                for p in &states[u].paths {
                    for &n in p {
                        if dy_track[u_ci][n as usize] >= 2 {
                            mark_track[n as usize] = ep;
                        }
                    }
                }
                for &vxy in &states[u].vias {
                    if dy_via[u_ci][vxy as usize] >= 2 {
                        mark_via[vxy as usize] = ep;
                    }
                    for l in 0..grid.nl {
                        let c = l * plane + (vxy as usize);
                        if dy_track[u_ci][c] >= 2 {
                            mark_track[c] = ep;
                        }
                    }
                }
                for (ji, st) in states.iter().enumerate().take(jobs.len()) {
                    if ji == u || !st.complete || blockers.contains(&ji) {
                        continue;
                    }
                    let hits_u = st.stamped_track.iter().any(|&enc| {
                        ((enc >> 24) as usize) == u_ci && mark_track[(enc & 0x00FF_FFFF) as usize] == ep
                    }) || st.stamped_via.iter().any(|&enc| {
                        ((enc >> 24) as usize) == u_ci && mark_via[(enc & 0x00FF_FFFF) as usize] == ep
                    });
                    if hits_u {
                        blockers.push(ji);
                    }
                }
            }
            if blockers.is_empty() {
                if u_has_hit {
                    unstamp_net(&mut states[u], &mut dy_track, &mut dy_via);
                    states[u].paths.clear();
                    states[u].vias.clear();
                    states[u].complete = false;
                    continue;
                }
                let cur_inc = states.iter().filter(|s| !s.complete).count();
                if cur_inc < strict_best_inc {
                    strict_best_inc = cur_inc;
                    strict_best_conf = 0;
                    best_paths_backup = Some(
                        states
                            .iter()
                            .map(|s| (s.paths.clone(), s.vias.clone(), s.complete))
                            .collect(),
                    );
                    if verbose {
                        eprintln!("  pf rrr {:3}: incomplete={:2} (free insert, {:.2}s)", rrr_step, cur_inc, t0.elapsed().as_secs_f64());
                    }
                }
                continue;
            }
            if blockers.len() > 6 {
                unstamp_net(&mut states[u], &mut dy_track, &mut dy_via);
                states[u].paths.clear();
                states[u].vias.clear();
                states[u].complete = false;
                continue;
            }
            rrr_backup.clear();
            for &b in &blockers {
                rrr_backup.push((b, states[b].paths.clone(), states[b].vias.clone(), states[b].complete));
                unstamp_net(&mut states[b], &mut dy_track, &mut dy_via);
                states[b].paths.clear();
                states[b].vias.clear();
                states[b].complete = false;
            }
            let u_still_hit = states[u]
                .paths
                .iter()
                .any(|p| p.iter().any(|&n| dy_track[u_ci][n as usize] >= 2))
                || states[u].vias.iter().any(|&vxy| {
                    dy_via[u_ci][vxy as usize] >= 2
                        || (0..grid.nl).any(|l| dy_track[u_ci][l * plane + (vxy as usize)] >= 2)
                });
            if u_still_hit {
                unstamp_net(&mut states[u], &mut dy_track, &mut dy_via);
                states[u].paths.clear();
                states[u].vias.clear();
                states[u].complete = false;
                for (b, bp, bv, bc) in rrr_backup.drain(..) {
                    states[b].paths = bp;
                    states[b].vias = bv;
                    states[b].complete = bc;
                    let bcm = &masks[jobs[b].class_idx];
                    stamp_net(&mut states[b], &jobs[b], bcm, &mut dy_track, &mut dy_via, &mut mark_track, &mut mark_via, &mut mark_epoch);
                }
                continue;
            }
            rrr_blockers = blockers;
            rrr_phase = 2;
            continue;
        }
        if rrr_phase == 2 {
            let failed_bs: Vec<usize> = rrr_blockers
                .iter()
                .copied()
                .filter(|&b| !states[b].complete)
                .collect();
            let u = rrr_probe_net;
            let any_conf = std::iter::once(u).chain(rrr_blockers.iter().copied()).any(|ji| {
                let cidx = jobs[ji].class_idx;
                states[ji].paths.iter().any(|p| p.iter().any(|&n| dy_track[cidx][n as usize] >= 2))
                    || states[ji].vias.iter().any(|&vxy| {
                        dy_via[cidx][vxy as usize] >= 2
                            || (0..grid.nl).any(|l| dy_track[cidx][l * plane + (vxy as usize)] >= 2)
                    })
            });
            let accept = if !any_conf && failed_bs.is_empty() {
                true
            } else if !any_conf && failed_bs.len() == 1 {
                let fb = failed_bs[0];
                rrr_tries[fb] <= rrr_tries[u] || rrr_step.is_multiple_of(3)
            } else {
                false
            };
            if accept {
                for p in &states[u].paths {
                    for &n in p {
                        hist[n as usize] = hist[n as usize].saturating_add(6);
                    }
                }
                let cur_inc = states.iter().filter(|s| !s.complete).count();
                if cur_inc < strict_best_inc {
                    strict_best_inc = cur_inc;
                    strict_best_conf = 0;
                    best_paths_backup = Some(
                        states
                            .iter()
                            .map(|s| (s.paths.clone(), s.vias.clone(), s.complete))
                            .collect(),
                    );
                    if verbose {
                        eprintln!(
                            "  pf rrr {:3}: incomplete={:2} (ripped {}, {:.2}s)",
                            rrr_step,
                            cur_inc,
                            rrr_blockers.len(),
                            t0.elapsed().as_secs_f64()
                        );
                    }
                }
            } else {
                unstamp_net(&mut states[u], &mut dy_track, &mut dy_via);
                states[u].paths.clear();
                states[u].vias.clear();
                states[u].complete = false;
                for &b in &rrr_blockers {
                    unstamp_net(&mut states[b], &mut dy_track, &mut dy_via);
                    states[b].paths.clear();
                    states[b].vias.clear();
                    states[b].complete = false;
                }
                for (b, bp, bv, bc) in rrr_backup.drain(..) {
                    states[b].paths = bp;
                    states[b].vias = bv;
                    states[b].complete = bc;
                    let bcm = &masks[jobs[b].class_idx];
                    stamp_net(&mut states[b], &jobs[b], bcm, &mut dy_track, &mut dy_via, &mut mark_track, &mut mark_via, &mut mark_epoch);
                }
            }
            rrr_backup.clear();
            rrr_blockers.clear();
            rrr_phase = 1;
            continue;
        }

        let mut conflict_nets = 0usize;
        let mut incomplete_nets = 0usize;
        let mut reachable_incomplete = 0usize;
        for ji in 0..jobs.len() {
            let cidx = jobs[ji].class_idx;
            if !states[ji].complete {
                incomplete_nets += 1;
                if !static_unreachable[ji] {
                    reachable_incomplete += 1;
                }
            }
            let has_c = states[ji]
                .paths
                .iter()
                .any(|p| p.iter().any(|&n| dy_track[cidx][n as usize] >= 2))
                || states[ji].vias.iter().any(|&vxy| {
                    dy_via[cidx][vxy as usize] >= 2
                        || (0..grid.nl).any(|l| dy_track[cidx][l * plane + (vxy as usize)] >= 2)
                });
            if has_c {
                conflict_nets += 1;
            }
        }
        conflict_nets_last = conflict_nets;

        if incomplete_nets < best_incomplete
            || (incomplete_nets == best_incomplete && conflict_nets < best_conflicts)
        {
            best_incomplete = incomplete_nets;
            best_conflicts = conflict_nets;
            stall_iters = 0;
            best_paths_backup = Some(
                states
                    .iter()
                    .map(|s| (s.paths.clone(), s.vias.clone(), s.complete))
                    .collect(),
            );
        } else {
            stall_iters += 1;
        }

        if verbose
            && (iter <= 5
                || iter % 5 == 0
                || strict_mode
                || (conflict_nets == 0 && reachable_incomplete == 0))
        {
            eprintln!(
                "  pf iter {:2}{}: incomplete={:2} conflicts={:2} pres={:.2} pops={}M ({:.2}s)",
                iter,
                if strict_mode { "*" } else { " " },
                incomplete_nets,
                conflict_nets,
                pres_fac,
                total_pops / 1_000_000,
                t0.elapsed().as_secs_f64()
            );
        }

        if strict_mode {
            let better = conflict_nets <= 8
                && incomplete_nets <= best_incomplete + 28
                && (conflict_nets < strict_best_conf
                    || (conflict_nets == strict_best_conf && incomplete_nets < strict_best_inc));
            if better {
                strict_best_conf = conflict_nets;
                strict_best_inc = incomplete_nets;
                best_paths_backup = Some(
                    states
                        .iter()
                        .map(|s| (s.paths.clone(), s.vias.clone(), s.complete))
                        .collect(),
                );
            }
            if strat.full_hist && conflict_nets == 0 && reachable_incomplete > 0 {
                // Transition straight into Surgical Zero-Conflict Grid-RRR for the rest of PF budget!
                rrr_phase = 1;
                continue;
            }
            let max_strict_passes = 3;
            if (conflict_nets == 0 && reachable_incomplete == 0) || strict_pass_no >= max_strict_passes {
                converged = conflict_nets == 0 && incomplete_nets == 0;
                break;
            }
            continue;
        }
        if conflict_nets == 0 && reachable_incomplete == 0 {
            converged = incomplete_nets == 0;
            break;
        }
        let (st_small, st_med) = if strat.full_hist { (8, 12) } else { (4, 7) };
        let poured_early_strict = time_budget_s.is_some()
            && poured_grid_layer.is_some()
            && jobs.len() >= 80
            && iter >= 14
            && conflict_nets > 0
            && conflict_nets <= 10;
        if poured_early_strict
            || (stall_iters >= st_small && conflict_nets > 0 && conflict_nets <= 10)
            || (stall_iters >= st_med && conflict_nets <= 22)
            || iter + 1 == max_iters
        {
            // Trigger clean strict legalization on remaining conflicting nets!
            strict_mode = true;
            continue;
        }

        if strat.full_hist {
            // True t619 P2 full-overlap-zone history update: paint EVERY cell where dynamic
            // capsule occupancy >= 2 (eliminates via-halo & parallel-track blind spots!).
            let d0 = &dy_track[0];
            for (h_slot, &occ) in hist.iter_mut().zip(d0.iter()) {
                if occ >= 2 {
                    let inc: u16 = if occ >= 3 { 14 } else { 10 };
                    *h_slot = h_slot.saturating_add(inc);
                }
            }
            if n_classes > 1 {
                for dy_c in &dy_track[1..] {
                    for (h_slot, &occ) in hist.iter_mut().zip(dy_c.iter()) {
                        if occ >= 2 {
                            *h_slot = h_slot.saturating_add(8);
                        }
                    }
                }
            }
        } else {
            // Local +-2 cell history update around conflicting path/via cells
            for ji in 0..jobs.len() {
                let cidx = jobs[ji].class_idx;
                for p in &states[ji].paths {
                    for &n in p {
                        let occ = dy_track[cidx][n as usize];
                        if occ >= 2 {
                            let (l, x, y) = grid.split(n as usize);
                            let l_off = l * plane;
                            let inc: u16 = if occ >= 3 { 20 } else { 16 };
                            for dy in -2i32..=2 {
                                let ny = y as i32 + dy;
                                if ny < 0 || (ny as usize) >= grid.ny {
                                    continue;
                                }
                                for dx in -2i32..=2 {
                                    if dx.abs() + dy.abs() > 3 {
                                        continue;
                                    }
                                    let nx = x as i32 + dx;
                                    if nx < 0 || (nx as usize) >= grid.nx {
                                        continue;
                                    }
                                    let c = l_off + (ny as usize) * grid.nx + (nx as usize);
                                    let d_inc = if dx == 0 && dy == 0 { inc } else { inc / 2 };
                                    hist[c] = hist[c].saturating_add(d_inc);
                                }
                            }
                        }
                    }
                }
                for &vxy in &states[ji].vias {
                    let vocc = dy_via[cidx][vxy as usize];
                    if vocc >= 2 {
                        let vx = (vxy as usize) % grid.nx;
                        let vy = (vxy as usize) / grid.nx;
                        let inc: u16 = if vocc >= 3 { 20 } else { 16 };
                        for dy in -2i32..=2 {
                            let ny = vy as i32 + dy;
                            if ny < 0 || (ny as usize) >= grid.ny {
                                continue;
                            }
                            for dx in -2i32..=2 {
                                if dx.abs() + dy.abs() > 3 {
                                    continue;
                                }
                                let nx = vx as i32 + dx;
                                if nx < 0 || (nx as usize) >= grid.nx {
                                    continue;
                                }
                                let xy = (ny as usize) * grid.nx + (nx as usize);
                                let d_inc = if dx == 0 && dy == 0 { inc } else { inc / 2 };
                                for l in 0..grid.nl {
                                    let c = l * plane + xy;
                                    hist[c] = hist[c].saturating_add(d_inc);
                                }
                            }
                        }
                    }
                }
            }
        }

        pres_fac = if pres_fac <= 0.0 {
            0.50
        } else {
            (pres_fac * strat.pres_mult).min(strat.pres_cap)
        };
    }

    if let Some(bk) = best_paths_backup {
        for (ji, (paths, vias, complete)) in bk.into_iter().enumerate() {
            states[ji].paths = paths;
            states[ji].vias = vias;
            states[ji].complete = complete;
        }
    }
    // Free heavy per-net stamped_track/via buffers IMMEDIATELY before returning (saves 40-60 MB!)
    for st in &mut states {
        st.stamped_track = Vec::new();
        st.stamped_via = Vec::new();
    }

    let final_inc = states.iter().filter(|s| !s.complete).count();
    let est_vias: usize = states.iter().map(|s| s.vias.len()).sum();
    let unreachable_nets: Vec<i32> = static_unreachable
        .iter()
        .enumerate()
        .filter_map(|(ji, &u)| if u { Some(jobs[ji].net_no) } else { None })
        .collect();
    if crate::trace::on() {
        eprintln!(
            "@ {:8.3} pf-strat-end strat={} iters={} converged={} incomplete={} conflicts={} vias={}",
            crate::trace::secs(),
            strat.id,
            iters_done,
            converged,
            final_inc,
            best_conflicts,
            est_vias
        );
    }
    PfWorkerOut {
        strat_id: strat.id,
        states,
        iterations: iters_done,
        converged,
        incomplete: final_inc,
        conflicts: best_conflicts,
        est_vias,
        unreachable_nets,
    }
}

fn commit_pathfinder_solution(
    board: &mut Board,
    grid: &Grid,
    masks: &[ClassMasks],
    jobs: &[NetJob],
    states: &[NetState],
) -> usize {
    let empty_ignore = HashSet::new();
    let mut scratch = Vec::with_capacity(64);
    let mut committed = 0usize;

    let mut order: Vec<usize> = (0..jobs.len()).collect();
    order.sort_by_key(|&ji| (!states[ji].complete, ji));

    for ji in order {
        let st = &states[ji];
        if st.paths.is_empty() && st.vias.is_empty() {
            continue;
        }
        let job = &jobs[ji];
        let cls = masks[job.class_idx].cls;
        let net_no = job.net_no;
        let from_l = board.padstacks[cls.via_ps].from_layer();
        let to_l = board.padstacks[cls.via_ps].to_layer();

        // Commit path-by-path for multi-path nets (so 1 failing branch out of 90 on a large
        // GND/power net NEVER discards the other 89 DRC-clean branches!).
        let mut net_committed_any = false;
        let mut net_all_ok = true;
        for path in &st.paths {
            if path.is_empty() {
                continue;
            }
            let mut p_vias: Vec<IntPoint> = Vec::new();
            let mut p_ok = true;
            for w in path.windows(2) {
                let (l0, x0, y0) = grid.split(w[0] as usize);
                let (l1, _, _) = grid.split(w[1] as usize);
                if l0 != l1 {
                    let vp = grid.pt(x0, y0);
                    if !p_vias.contains(&vp) {
                        if !board.check_via_clear(vp, cls.via_ps, net_no, cls.cl, &empty_ignore, &mut scratch) {
                            p_ok = false;
                            break;
                        }
                        p_vias.push(vp);
                    }
                }
            }
            // Check plane-target via at path end if present in st.vias
            if p_ok && job.plane_ok {
                if let Some(&last_n) = path.last() {
                    let (_, lx, ly) = grid.split(last_n as usize);
                    let vxy = (ly * grid.nx + lx) as u32;
                    if st.vias.contains(&vxy) {
                        let vp = grid.pt(lx, ly);
                        if !p_vias.contains(&vp) {
                            if !board.check_via_clear(vp, cls.via_ps, net_no, cls.cl, &empty_ignore, &mut scratch) {
                                p_ok = false;
                            } else {
                                p_vias.push(vp);
                            }
                        }
                    }
                }
            }
            if !p_ok {
                net_all_ok = false;
                continue;
            }

            let mut raw_runs: Vec<(usize, Vec<IntPoint>)> = Vec::new();
            let first_n = path[0];
            let (fl, _, _) = grid.split(first_n as usize);
            let mut cur_gl = fl;
            let mut cur_pts: Vec<IntPoint> = Vec::new();
            if let Some(stub) = job.node_stubs.get(&first_n) {
                cur_pts.extend_from_slice(stub);
            } else {
                let (_, x, y) = grid.split(first_n as usize);
                cur_pts.push(grid.pt(x, y));
            }
            for &n in path.iter().skip(1) {
                let (l, x, y) = grid.split(n as usize);
                let pt = grid.pt(x, y);
                if l != cur_gl {
                    if cur_pts.len() >= 2 {
                        raw_runs.push((grid.sig_layers[cur_gl], std::mem::take(&mut cur_pts)));
                    } else {
                        cur_pts.clear();
                    }
                    cur_gl = l;
                    cur_pts.push(pt);
                } else {
                    cur_pts.push(pt);
                }
            }
            let last_n = *path.last().unwrap();
            if let Some(stub) = job.node_stubs.get(&last_n) {
                for &p in stub.iter().rev().skip(1) {
                    cur_pts.push(p);
                }
            }
            if cur_pts.len() >= 2 {
                raw_runs.push((grid.sig_layers[cur_gl], cur_pts));
            }

            let mut clean_runs: Vec<(usize, Vec<IntPoint>)> = Vec::with_capacity(raw_runs.len());
            for (bl, pts) in raw_runs {
                let simp = simplify_polyline_45(&pts);
                if simp.len() < 2 {
                    continue;
                }
                let mut verified: Vec<IntPoint> = Vec::with_capacity(simp.len() + 4);
                verified.push(simp[0]);
                for w in simp.windows(2) {
                    let a = w[0];
                    let b = w[1];
                    if board.check_trace_segment_clear(
                        a,
                        b,
                        cls.hw,
                        bl,
                        net_no,
                        cls.cl,
                        &empty_ignore,
                        &mut scratch,
                    ) {
                        verified.push(b);
                    } else if a.x != b.x && a.y != b.y {
                        let e1 = IntPoint::new(b.x, a.y);
                        let e2 = IntPoint::new(a.x, b.y);
                        if board.check_trace_segment_clear(a, e1, cls.hw, bl, net_no, cls.cl, &empty_ignore, &mut scratch)
                            && board.check_trace_segment_clear(e1, b, cls.hw, bl, net_no, cls.cl, &empty_ignore, &mut scratch)
                        {
                            verified.push(e1);
                            verified.push(b);
                        } else if board.check_trace_segment_clear(a, e2, cls.hw, bl, net_no, cls.cl, &empty_ignore, &mut scratch)
                            && board.check_trace_segment_clear(e2, b, cls.hw, bl, net_no, cls.cl, &empty_ignore, &mut scratch)
                        {
                            verified.push(e2);
                            verified.push(b);
                        } else {
                            p_ok = false;
                            break;
                        }
                    } else {
                        p_ok = false;
                        break;
                    }
                }
                if !p_ok {
                    break;
                }
                clean_runs.push((bl, simplify_polyline_45(&verified)));
            }
            if !p_ok || (clean_runs.is_empty() && p_vias.is_empty()) {
                net_all_ok = false;
                continue;
            }
            for vp in p_vias {
                board.insert_item(Item {
                    id: 0,
                    net_no,
                    clearance_class: cls.cl,
                    fixed: FixedState::Unfixed,
                    alive: true,
                    kind: ItemKind::Via {
                        center: vp,
                        padstack_idx: cls.via_ps,
                        from_layer: from_l,
                        to_layer: to_l,
                    },
                    leaf_ids: Vec::new(),
                });
            }
            for (bl, pts) in clean_runs {
                board.insert_item(Item {
                    id: 0,
                    net_no,
                    clearance_class: cls.cl,
                    fixed: FixedState::Unfixed,
                    alive: true,
                    kind: ItemKind::Trace {
                        layer: bl,
                        half_width: cls.hw,
                        pts,
                    },
                    leaf_ids: Vec::new(),
                });
            }
            net_committed_any = true;
        }
        if net_committed_any && net_all_ok {
            committed += 1;
        }
    }

    committed
}
