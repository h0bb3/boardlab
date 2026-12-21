// SPDX-License-Identifier: GPL-3.0-only
// Part of freerouting-rs (GPL-3.0-only). Written 2026-12-18.

//! Copper pour model: which copper of a poured net the fill joins, as KiCad fills a zone.
//!
//! A net with a filled zone on every signal layer needs no traces between pads that the fill
//! joins. The fill is what is left of the zone after every other net's copper has taken its
//! clearance and every neck narrower than the zone's minimum width is gone, so routed traces cut
//! it into islands. This module rasters that fill on a fine grid, a little smaller than KiCad
//! makes it (so that what the model joins, KiCad joins), finds the islands, and joins the groups
//! of the net's copper that the islands leave apart with vias and short traces.
//!
//! KiCad 9 fill, as measured on filled boards and read from its zone filler: the fill keeps
//! `max(zone clearance, class clearance) + 0.5 um` to other copper (polygon approximation adds
//! up to 5 um more), then loses everything a disc of `min_thickness / 2 - 1 um` cannot reach
//! (an opening). A pad joins an island when its shape touches it, a via likewise, a track when
//! one of its end points lies in it. An island that touches no copper of its net is removed.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};

use crate::board::{Board, FixedState, Item, ItemKind, PadConn, PadShape, PourZone};
use crate::geom::{point_seg_dist_sq, FloatPoint, IntOctagon, IntPoint};

/// What KiCad adds to the clearance when it cuts the fill: 0.5 um by rule, up to 5 um by the
/// polygons that stand for round shapes.
const FILL_EXTRA: f64 = 55.0;
/// Cost of one grid step along an axis and along a diagonal, and of a via in axis steps.
const STEP_AXIS: u32 = 10;
const STEP_DIAG: u32 = 14;
const VIA_STEPS: u32 = 60;
/// `Repair::prev` of a cell the search began in, and of one reached by a via (plus the layer it
/// came from); the values below 9 are a step from a neighbour, `(dj + 1) * 3 + (di + 1)`.
const STEP_SEED: u8 = 255;
const STEP_VIA: u8 = 16;

/// What the pour did for one net.
#[derive(Debug, Clone)]
pub struct PourOutcome {
    pub net_no: i32,
    /// Islands of the fill, all layers.
    pub islands: usize,
    /// Groups of the net's copper that the fill left apart, before and after the repair.
    pub groups_before: usize,
    pub groups_after: usize,
    pub vias_added: usize,
    pub traces_added: usize,
    /// Vias and tracks of the net taken away again on a complete board (`prune`).
    pub pruned: (usize, usize),
    /// The items of each group that is left, the one with the most pins first.
    pub groups: Vec<Vec<usize>>,
    /// The fill for `insert_view`: (layer, shape, group), when asked for.
    pub patches: Vec<(usize, IntOctagon, u32)>,
}

/// Whether the board is of the kind `carried_nets` can find a net on, going by what every loader
/// knows: two layers, both for signals, and a net poured on both. The fill settings are not
/// asked for, so this says whether they are worth reading (`kicad::read_sibling_pour_info`).
pub fn may_carry(board: &Board) -> bool {
    board.layers.len() == 2
        && board.layers.iter().all(|l| l.is_signal)
        && board.nets.iter().skip(1).any(|n| n.signal_pour_layers.len() == 2 && n.pin_ids.len() >= 3)
}

/// Nets that the pour may carry: a two-layer board whose file gave the fill settings, and a net
/// with one solid-filled zone on each layer that joins surface pads directly and covers most of
/// the board.
pub fn carried_nets(board: &Board) -> Vec<i32> {
    let info = &board.pour;
    if !info.exact || !may_carry(board) {
        return Vec::new();
    }
    let mut out = Vec::new();
    for net_no in 1..board.nets.len() as i32 {
        if board.nets[net_no as usize].signal_pour_layers.len() != board.layers.len() {
            continue;
        }
        let ok = (0..board.layers.len()).all(|l| {
            let mut zs = info.zones.iter().filter(|z| z.net_no == net_no && z.layer == l);
            match (zs.next(), zs.next()) {
                (Some(z), None) => {
                    z.solid_fill && z.smd_conn == PadConn::Solid && z.outline.len() >= 3 && z.min_thickness > 0
                }
                _ => false,
            }
        });
        if ok && board.nets[net_no as usize].pin_ids.len() >= 3 {
            out.push(net_no);
        }
    }
    out
}

/// Stand-ins for the fill while the other nets are routed: one conduction area per zone, which
/// the connectivity takes as joining every pad of the net in it. `finish` replaces that belief
/// with the model.
pub fn insert_proxies(board: &mut Board, nets: &[i32]) {
    for &net_no in nets {
        let zones: Vec<PourZone> = board.pour.zones.iter().filter(|z| z.net_no == net_no).cloned().collect();
        let cl_class = board.clearance_class_for_net(net_no);
        for z in zones {
            board.insert_item(Item {
                id: 0,
                net_no,
                clearance_class: cl_class,
                fixed: FixedState::SystemFixed,
                alive: true,
                kind: ItemKind::ConductionArea {
                    layer: z.layer,
                    shape: IntOctagon::from_points(&z.outline),
                    is_obstacle: false,
                },
                leaf_ids: Vec::new(),
            });
        }
    }
}

/// Shows the board the fill as the model found it, in place of the one stand-in per zone: small
/// conduction areas inside the fill, those of one group marked as one conductor. One lies where
/// each pad, via and track end meets the fill, the others on a lattice, so that the router can
/// end a track or a via of the net anywhere near in the fill. The picture is as old as the model
/// it came from: after routing against it, `finish` judges anew.
pub fn insert_view(board: &mut Board, outcomes: &[PourOutcome]) {
    for o in outcomes {
        let cl_class = board.clearance_class_for_net(o.net_no);
        for &(layer, shape, group) in &o.patches {
            let id = board.insert_item(Item {
                id: 0,
                net_no: o.net_no,
                clearance_class: cl_class,
                fixed: FixedState::SystemFixed,
                alive: true,
                kind: ItemKind::ConductionArea { layer, shape, is_obstacle: false },
                leaf_ids: Vec::new(),
            });
            if board.patch_group.len() <= id {
                board.patch_group.resize(id + 1, 0);
            }
            board.patch_group[id] = group + 1;
        }
    }
}

/// Removes the stand-ins of `insert_proxies` and `insert_view`.
pub fn remove_proxies(board: &mut Board, nets: &[i32]) {
    for id in 0..board.items.len() {
        let it = &board.items[id];
        let is_proxy = it.alive
            && nets.contains(&it.net_no)
            && match &it.kind {
                ItemKind::ConductionArea { layer, is_obstacle, .. } => !*is_obstacle && board.layers[*layer].is_signal,
                _ => false,
            };
        if is_proxy {
            board.remove_item(id);
            if let Some(g) = board.patch_group.get_mut(id) {
                *g = 0;
            }
        }
    }
}

/// Open connections of the board when the pour carries `outcomes`' nets: theirs by the model,
/// the others by the board's connectivity.
pub fn open_connections(board: &Board, outcomes: &[PourOutcome]) -> usize {
    let mut total = 0usize;
    for net_no in 1..board.nets.len() as i32 {
        if let Some(o) = outcomes.iter().find(|o| o.net_no == net_no) {
            total += o.groups_after.saturating_sub(1);
            continue;
        }
        let pin_comps = board
            .net_components(net_no)
            .iter()
            .filter(|c| {
                c.iter().any(|&id| {
                    matches!(board.items[id].kind, ItemKind::Pin { .. } | ItemKind::ConductionArea { .. })
                })
            })
            .count();
        total += pin_comps.saturating_sub(1);
    }
    total
}

// ---------------------------------------------------------------------------------------------
// Grid and shapes
// ---------------------------------------------------------------------------------------------

struct Grid {
    x0: f64,
    y0: f64,
    h: f64,
    nx: usize,
    ny: usize,
}

impl Grid {
    #[inline]
    fn cx(&self, i: usize) -> f64 {
        self.x0 + i as f64 * self.h
    }
    #[inline]
    fn cy(&self, j: usize) -> f64 {
        self.y0 + j as f64 * self.h
    }
    #[inline]
    fn cell_at(&self, x: f64, y: f64) -> Option<usize> {
        let i = ((x - self.x0) / self.h).round();
        let j = ((y - self.y0) / self.h).round();
        if i < 0.0 || j < 0.0 || i >= self.nx as f64 || j >= self.ny as f64 {
            None
        } else {
            Some(j as usize * self.nx + i as usize)
        }
    }
    #[inline]
    fn point(&self, cell: usize) -> IntPoint {
        IntPoint::new(self.cx(cell % self.nx).round() as i32, self.cy(cell / self.nx).round() as i32)
    }
    /// The cells whose centres lie in the box, as inclusive index ranges.
    fn range(&self, lx: f64, ly: f64, rx: f64, uy: f64) -> Option<(usize, usize, usize, usize)> {
        let i0 = ((lx - self.x0) / self.h).ceil().max(0.0);
        let i1 = ((rx - self.x0) / self.h).floor().min(self.nx as f64 - 1.0);
        let j0 = ((ly - self.y0) / self.h).ceil().max(0.0);
        let j1 = ((uy - self.y0) / self.h).floor().min(self.ny as f64 - 1.0);
        if i0 > i1 || j0 > j1 {
            None
        } else {
            Some((i0 as usize, i1 as usize, j0 as usize, j1 as usize))
        }
    }
}

enum Shape {
    Seg { ax: f64, ay: f64, bx: f64, by: f64, hw: f64 },
    Circle { cx: f64, cy: f64, r: f64 },
    Rect { lx: f64, ly: f64, rx: f64, uy: f64 },
    /// Convex, corners in order.
    Poly { pts: Vec<(f64, f64)> },
}

impl Shape {
    fn bbox(&self) -> (f64, f64, f64, f64) {
        match self {
            Shape::Seg { ax, ay, bx, by, hw } => (ax.min(*bx) - hw, ay.min(*by) - hw, ax.max(*bx) + hw, ay.max(*by) + hw),
            Shape::Circle { cx, cy, r } => (cx - r, cy - r, cx + r, cy + r),
            Shape::Rect { lx, ly, rx, uy } => (*lx, *ly, *rx, *uy),
            Shape::Poly { pts } => {
                let mut b = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
                for &(x, y) in pts {
                    b = (b.0.min(x), b.1.min(y), b.2.max(x), b.3.max(y));
                }
                b
            }
        }
    }

    /// Distance from the point to the shape, 0 inside.
    fn dist(&self, x: f64, y: f64) -> f64 {
        match self {
            Shape::Seg { ax, ay, bx, by, hw } => {
                let d = point_seg_dist_sq(FloatPoint::new(x, y), FloatPoint::new(*ax, *ay), FloatPoint::new(*bx, *by))
                    .sqrt();
                (d - hw).max(0.0)
            }
            Shape::Circle { cx, cy, r } => ((x - cx).hypot(y - cy) - r).max(0.0),
            Shape::Rect { lx, ly, rx, uy } => {
                let dx = (lx - x).max(x - rx).max(0.0);
                let dy = (ly - y).max(y - uy).max(0.0);
                dx.hypot(dy)
            }
            Shape::Poly { pts } => {
                let n = pts.len();
                let p = FloatPoint::new(x, y);
                let (mut pos, mut neg) = (false, false);
                let mut best = f64::MAX;
                for i in 0..n {
                    let (ax, ay) = pts[i];
                    let (bx, by) = pts[(i + 1) % n];
                    let cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
                    if cross > 0.0 {
                        pos = true;
                    } else if cross < 0.0 {
                        neg = true;
                    }
                    best = best.min(point_seg_dist_sq(p, FloatPoint::new(ax, ay), FloatPoint::new(bx, by)));
                }
                if !(pos && neg) {
                    0.0
                } else {
                    best.sqrt()
                }
            }
        }
    }
}

/// True for a simple convex polygon given corner by corner.
fn is_convex_ring(pts: &[(f64, f64)]) -> bool {
    let n = pts.len();
    if n < 3 {
        return false;
    }
    let (mut pos, mut neg) = (false, false);
    let mut turn = 0.0f64;
    for i in 0..n {
        let (ax, ay) = pts[i];
        let (bx, by) = pts[(i + 1) % n];
        let (cx, cy) = pts[(i + 2) % n];
        let (ux, uy) = (bx - ax, by - ay);
        let (vx, vy) = (cx - bx, cy - by);
        let cross = ux * vy - uy * vx;
        if cross > 0.0 {
            pos = true;
        } else if cross < 0.0 {
            neg = true;
        }
        turn += cross.atan2(ux * vx + uy * vy);
    }
    !(pos && neg) && (turn.abs() - std::f64::consts::TAU).abs() < 1e-3
}

fn oct_shape(o: IntOctagon) -> Shape {
    let mut pts: Vec<(f64, f64)> = Vec::with_capacity(8);
    for i in 0..8 {
        let c = o.corner(i);
        let p = (c.x as f64, c.y as f64);
        if pts.last() != Some(&p) {
            pts.push(p);
        }
    }
    if pts.len() > 1 && pts.first() == pts.last() {
        pts.pop();
    }
    if pts.len() < 3 {
        let b = o.bounding_box();
        return Shape::Rect { lx: b.lx as f64, ly: b.ly as f64, rx: b.rx as f64, uy: b.uy as f64 };
    }
    Shape::Poly { pts }
}

/// A pad's copper on one layer, and whether the shape is the pad's own outline (true) or only a
/// bound around it (false).
fn pad_shape(ps: &PadShape, center: IntPoint) -> (Shape, bool) {
    let (ox, oy) = (center.x as f64, center.y as f64);
    match ps {
        PadShape::Circle { cx, cy, radius } => (Shape::Circle { cx: ox + *cx as f64, cy: oy + *cy as f64, r: *radius as f64 }, true),
        PadShape::Rect { lx, ly, rx, uy } | PadShape::Oval { lx, ly, rx, uy, .. } => (
            Shape::Rect { lx: ox + *lx as f64, ly: oy + *ly as f64, rx: ox + *rx as f64, uy: oy + *uy as f64 },
            true,
        ),
        PadShape::Polygon { pts } => {
            let ring: Vec<(f64, f64)> = pts.iter().map(|p| (ox + p.x as f64, oy + p.y as f64)).collect();
            if is_convex_ring(&ring) {
                (Shape::Poly { pts: ring }, true)
            } else {
                (oct_shape(ps.to_octagon(center)), false)
            }
        }
        PadShape::Path { .. } => (oct_shape(ps.to_octagon(center)), false),
    }
}

/// Lowers the cells of each map to their distance from `shape` less the map's offset, where that
/// is below `cap`.
fn stamp(g: &Grid, shape: &Shape, cap: f64, maps: &mut [(&mut [u16], f64)]) {
    let reach = maps.iter().map(|m| cap + m.1).fold(0.0f64, f64::max);
    if reach <= 0.0 {
        return;
    }
    let (lx, ly, rx, uy) = shape.bbox();
    let Some((i0, i1, j0, j1)) = g.range(lx - reach, ly - reach, rx + reach, uy + reach) else {
        return;
    };
    for j in j0..=j1 {
        let y = g.cy(j);
        let row = j * g.nx;
        for i in i0..=i1 {
            let d = shape.dist(g.cx(i), y);
            for (map, off) in maps.iter_mut() {
                let v = d - *off;
                if v < cap {
                    let v = v.max(0.0) as u16;
                    let c = &mut map[row + i];
                    if v < *c {
                        *c = v;
                    }
                }
            }
        }
    }
}

/// Calls `f(row, spans)` for every grid row with the inclusive column spans whose cell centres
/// lie inside the polygon.
fn poly_rows(g: &Grid, pts: &[(f64, f64)], mut f: impl FnMut(usize, &[(usize, usize)])) {
    let n = pts.len();
    let mut xs: Vec<f64> = Vec::new();
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for j in 0..g.ny {
        let y = g.cy(j);
        xs.clear();
        for i in 0..n {
            let (ax, ay) = pts[i];
            let (bx, by) = pts[(i + 1) % n];
            if (ay <= y) != (by <= y) {
                xs.push(ax + (bx - ax) * (y - ay) / (by - ay));
            }
        }
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
        spans.clear();
        for k in (0..xs.len().saturating_sub(1)).step_by(2) {
            let i0 = ((xs[k] - g.x0) / g.h).ceil().max(0.0);
            let i1 = ((xs[k + 1] - g.x0) / g.h).floor().min(g.nx as f64 - 1.0);
            if i0 <= i1 {
                spans.push((i0 as usize, i1 as usize));
            }
        }
        f(j, &spans);
    }
}

/// Zeroes the map inside (or outside) the polygon and lowers it near the polygon's edges to the
/// distance from them less `off`.
fn stamp_polygon(g: &Grid, pts: &[IntPoint], inside: bool, off: f64, cap: f64, map: &mut [u16]) {
    let ring: Vec<(f64, f64)> = pts.iter().map(|p| (p.x as f64, p.y as f64)).collect();
    let nx = g.nx;
    poly_rows(g, &ring, |j, spans| {
        let row = j * nx;
        if inside {
            for &(a, b) in spans {
                map[row + a..=row + b].fill(0);
            }
        } else {
            let mut start = 0usize;
            for &(a, b) in spans {
                if a > start {
                    map[row + start..row + a].fill(0);
                }
                start = b + 1;
            }
            if start < nx {
                map[row + start..row + nx].fill(0);
            }
        }
    });
    for i in 0..ring.len() {
        let (ax, ay) = ring[i];
        let (bx, by) = ring[(i + 1) % ring.len()];
        stamp(g, &Shape::Seg { ax, ay, bx, by, hw: 0.0 }, cap, &mut [(&mut *map, off)]);
    }
}

// ---------------------------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------------------------

/// The highest island or copper group number a cell can hold.
const MAX_LABEL: u16 = u16::MAX - 2;

/// The mark of copper group `ci` in `Model::own`, 0 (no copper known there) past the last one
/// sixteen bits hold.
#[inline]
fn own_id(ci: usize) -> u16 {
    if ci < MAX_LABEL as usize {
        ci as u16 + 1
    } else {
        0
    }
}

struct Model {
    g: Grid,
    nl: usize,
    ncell: usize,
    /// Per layer and cell: room beyond the trace clearance to other nets' copper, keepouts and
    /// the board edge.
    cu: Vec<Vec<u16>>,
    /// Per layer and cell: room beyond the fill's clearance to everything that cuts the fill.
    pour: Vec<Vec<u16>>,
    /// Cells where a via of the net may not be centred for reasons `cu` does not hold.
    novia: Vec<bool>,
    /// Per layer and cell: island number + 1 of the fill, 0 where there is none. Sixteen bits,
    /// like `own`: four models at once hold these per cell (see `Gate`), and a board with more
    /// islands than that is judged with the surplus left out, which only makes the model see
    /// less fill than there is.
    label: Vec<Vec<u16>>,
    /// Per layer and cell: number + 1 of the group of the net's copper that covers the cell.
    own: Vec<Vec<u16>>,
    k_core: u16,
    k_trace: u16,
    k_via: Vec<u16>,
    n_islands: usize,
    /// One cell of each island: (layer, cell).
    island_rep: Vec<(usize, usize)>,
}

fn pad_conn_of(board: &Board, item: &Item, zone: &PourZone) -> (PadConn, f64) {
    if let Some(&(_, conn, gap)) = board.pour.pad_conn.iter().find(|&&(id, _, _)| id == item.id) {
        return (conn, if gap >= 0 { gap as f64 } else { zone.thermal_gap as f64 });
    }
    let is_pth = matches!(&item.kind, ItemKind::Pin { drill_radius, is_smd, .. } if *drill_radius > 0 && !*is_smd);
    (if is_pth { zone.pth_conn } else { zone.smd_conn }, zone.thermal_gap as f64)
}

impl Model {
    fn build(board: &Board, net_no: i32, h: i32, cut_non_pour_obs: bool) -> Model {
        let bb = board.bounding_box;
        let g = Grid {
            x0: bb.lx as f64,
            y0: bb.ly as f64,
            h: h as f64,
            nx: ((bb.rx - bb.lx) / h + 1).max(1) as usize,
            ny: ((bb.uy - bb.ly) / h + 1).max(1) as usize,
        };
        let nl = board.layers.len();
        let ncell = g.nx * g.ny;
        let info = board.pour.clone();
        let cl_class = board.clearance_class_for_net(net_no);
        let hw = board.trace_half_width_for_net(net_no) as f64;
        let via_ps = board.via_padstack_for_net(net_no);
        let zone_on: Vec<Option<&PourZone>> =
            (0..nl).map(|l| info.zones.iter().find(|z| z.net_no == net_no && z.layer == l)).collect();
        let min_thick = zone_on.iter().flatten().map(|z| z.min_thickness).max().unwrap_or(0) as f64;

        // A cell is fill when a disc of the minimum width's radius around its centre is clear:
        // the half cell on top makes the fill between two neighbouring such cells certain.
        let k_core = FILL_EXTRA + (min_thick * 0.5 - 10.0).max(0.0) + g.h * 0.5 + 5.0;
        // A trace between the centres of two neighbouring cells strays at most half a diagonal.
        let k_trace = hw + g.h * std::f64::consts::FRAC_1_SQRT_2 + 2.0;
        let k_via: Vec<f64> = (0..nl).map(|l| board.padstacks[via_ps].radius_on(l) as f64 + 2.0).collect();
        let cap = k_core.max(k_trace).max(k_via.iter().cloned().fold(0.0, f64::max)) + 2.0 * g.h;
        let cap16 = cap.min(65000.0) as u16;

        let mut cu: Vec<Vec<u16>> = (0..nl).map(|_| vec![cap16; ncell]).collect();
        let mut pour: Vec<Vec<u16>> = (0..nl).map(|_| vec![cap16; ncell]).collect();
        let mut novia = vec![false; ncell];

        // The board outline: nothing outside, traces keep the router's edge clearance, the fill
        // keeps KiCad's.
        let outline: Vec<IntPoint> = if board.boundary_poly.len() >= 3 {
            board.boundary_poly.clone()
        } else {
            vec![
                IntPoint::new(bb.lx, bb.ly),
                IntPoint::new(bb.rx, bb.ly),
                IntPoint::new(bb.rx, bb.uy),
                IntPoint::new(bb.lx, bb.uy),
            ]
        };
        for l in 0..nl {
            stamp_polygon(&g, &outline, false, board.boundary_clearance as f64, cap, &mut cu[l]);
            stamp_polygon(&g, &outline, false, info.edge_clearance as f64 + FILL_EXTRA, cap, &mut pour[l]);
            // The fill ends at its zone's outline, and before it where the corners are rounded.
            if let Some(z) = zone_on[l] {
                stamp_polygon(&g, &z.outline, false, 0.0, cap, &mut pour[l]);
                if z.corner_radius > 0 {
                    for p in &z.outline {
                        let c = Shape::Circle { cx: p.x as f64, cy: p.y as f64, r: z.corner_radius as f64 };
                        stamp(&g, &c, cap, &mut [(&mut pour[l][..], 0.0)]);
                    }
                }
                // Another net's zone that does not rank below takes its whole outline.
                for o in info.zones.iter().filter(|o| o.layer == l && o.net_no != net_no && o.priority >= z.priority) {
                    let off = z.clearance.max(o.clearance).max(board.clearance.value(cl_class, board.clearance_class_for_net(o.net_no))) as f64;
                    stamp_polygon(&g, &o.outline, true, off, cap, &mut pour[l]);
                }
            }
            for (kl, poly) in &info.keepouts {
                if *kl == l {
                    stamp_polygon(&g, poly, true, 0.0, cap, &mut pour[l]);
                }
            }
        }

        // Copper of other nets, keepouts, and what the net's own pads and vias demand of a via.
        let via_r_max = (0..nl).map(|l| board.padstacks[via_ps].radius_on(l)).max().unwrap_or(0) as f64;
        for item in board.items.iter().filter(|it| it.alive) {
            let own = item.net_no == net_no;
            let t = board.clearance.value(cl_class, item.clearance_class) as f64;
            match &item.kind {
                ItemKind::Pin { center, shapes, is_smd, drill_radius, .. } => {
                    for l in 0..nl {
                        let Some(Some(ps)) = shapes.get(l) else { continue };
                        let (shape, _) = pad_shape(ps, *center);
                        if !own {
                            let p = zone_on[l].map_or(t, |z| t.max(z.clearance as f64));
                            stamp(&g, &shape, cap, &mut [(&mut cu[l][..], t), (&mut pour[l][..], p)]);
                            if *drill_radius > 0 && info.hole_clearance > 0 {
                                let hole = Shape::Circle { cx: center.x as f64, cy: center.y as f64, r: *drill_radius as f64 };
                                stamp(&g, &hole, cap, &mut [(&mut pour[l][..], info.hole_clearance as f64)]);
                            }
                            continue;
                        }
                        if let Some(z) = zone_on[l] {
                            match pad_conn_of(board, item, z) {
                                (PadConn::Solid, _) => {}
                                (PadConn::Thermal, gap) => stamp(&g, &shape, cap, &mut [(&mut pour[l][..], gap)]),
                                (PadConn::None, _) => {
                                    stamp(&g, &shape, cap, &mut [(&mut pour[l][..], t.max(z.clearance as f64))])
                                }
                            }
                        }
                        // No via of the net on or beside its own surface pads.
                        if *is_smd {
                            mark_near(&g, &shape, via_r_max + t + 2.0, &mut novia);
                        }
                    }
                }
                ItemKind::Via { center, padstack_idx, from_layer, to_layer } => {
                    for l in *from_layer..=(*to_layer).min(nl - 1) {
                        let r = board.padstacks[*padstack_idx].radius_on(l) as f64;
                        let shape = Shape::Circle { cx: center.x as f64, cy: center.y as f64, r };
                        if own {
                            // Two vias of one net keep the default clearance (hole to hole).
                            mark_near(&g, &shape, via_r_max + board.clearance.default_clearance as f64 + 2.0, &mut novia);
                            continue;
                        }
                        let p = zone_on[l].map_or(t, |z| t.max(z.clearance as f64));
                        stamp(&g, &shape, cap, &mut [(&mut cu[l][..], t), (&mut pour[l][..], p)]);
                        let dr = board.padstacks[*padstack_idx].drill_radius;
                        if dr > 0 && info.hole_clearance > 0 {
                            let hole = Shape::Circle { cx: center.x as f64, cy: center.y as f64, r: dr as f64 };
                            stamp(&g, &hole, cap, &mut [(&mut pour[l][..], info.hole_clearance as f64)]);
                        }
                    }
                }
                ItemKind::Trace { layer, half_width, pts } => {
                    if own || *layer >= nl {
                        continue;
                    }
                    let l = *layer;
                    let p = zone_on[l].map_or(t, |z| t.max(z.clearance as f64));
                    for w in pts.windows(2) {
                        let shape = Shape::Seg {
                            ax: w[0].x as f64,
                            ay: w[0].y as f64,
                            bx: w[1].x as f64,
                            by: w[1].y as f64,
                            hw: *half_width as f64,
                        };
                        stamp(&g, &shape, cap, &mut [(&mut cu[l][..], t), (&mut pour[l][..], p)]);
                    }
                }
                ItemKind::ConductionArea { layer, shape, is_obstacle } => {
                    if own || !*is_obstacle || *layer >= nl {
                        continue;
                    }
                    let l = *layer;
                    let p = zone_on[l].map_or(t, |z| t.max(z.clearance as f64));
                    stamp(&g, &oct_shape(*shape), cap, &mut [(&mut cu[l][..], t), (&mut pour[l][..], p)]);
                }
                ItemKind::ObstacleArea {
                    layer,
                    shape,
                    is_via_keepout,
                    is_trace_keepout,
                    is_pour_keepout,
                } => {
                    if *layer >= nl {
                        continue;
                    }
                    let l = *layer;
                    let s = oct_shape(*shape);
                    let cuts_pour = *is_pour_keepout || (cut_non_pour_obs && *is_trace_keepout);
                    if *is_trace_keepout && cuts_pour {
                        let p = zone_on[l].map_or(t, |z| t.max(z.clearance as f64));
                        stamp(&g, &s, cap, &mut [(&mut cu[l][..], t), (&mut pour[l][..], p)]);
                    } else if *is_trace_keepout {
                        stamp(&g, &s, cap, &mut [(&mut cu[l][..], t)]);
                    } else if cuts_pour {
                        let p = zone_on[l].map_or(t, |z| t.max(z.clearance as f64));
                        stamp(&g, &s, cap, &mut [(&mut pour[l][..], p)]);
                    }
                    if *is_via_keepout || *is_trace_keepout {
                        mark_near(&g, &s, board.padstacks[via_ps].radius_on(l) as f64 + t + 2.0, &mut novia);
                    }
                }
            }
        }

        let mut m = Model {
            g,
            nl,
            ncell,
            cu,
            pour,
            novia,
            label: (0..nl).map(|_| vec![0u16; ncell]).collect(),
            own: (0..nl).map(|_| vec![0u16; ncell]).collect(),
            k_core: k_core.ceil() as u16,
            k_trace: k_trace.ceil() as u16,
            k_via: k_via.iter().map(|v| v.ceil() as u16).collect(),
            n_islands: 0,
            island_rep: Vec::new(),
        };
        for (l, z) in zone_on.iter().enumerate() {
            if let Some(z) = z {
                m.find_islands(l, z.min_thickness as f64);
            }
        }
        m
    }

    /// Labels the islands of the fill on one layer: cells joined side to side. An island that
    /// spans less than the minimum width both ways is left out, as KiCad drops it.
    fn find_islands(&mut self, l: usize, min_thick: f64) {
        let (nx, ny) = (self.g.nx, self.g.ny);
        let need = (min_thick / self.g.h).ceil() as usize;
        let mut stack: Vec<usize> = Vec::new();
        let mut cells: Vec<usize> = Vec::new();
        for start in 0..self.ncell {
            if self.pour[l][start] < self.k_core || self.label[l][start] != 0 {
                continue;
            }
            let id: u16 = if self.n_islands < MAX_LABEL as usize { self.n_islands as u16 + 1 } else { u16::MAX };
            cells.clear();
            stack.push(start);
            self.label[l][start] = id;
            let (mut i_lo, mut i_hi, mut j_lo, mut j_hi) = (usize::MAX, 0usize, usize::MAX, 0usize);
            while let Some(c) = stack.pop() {
                cells.push(c);
                let (i, j) = (c % nx, c / nx);
                i_lo = i_lo.min(i);
                i_hi = i_hi.max(i);
                j_lo = j_lo.min(j);
                j_hi = j_hi.max(j);
                let mut visit = |n: usize, stack: &mut Vec<usize>| {
                    if self.pour[l][n] >= self.k_core && self.label[l][n] == 0 {
                        self.label[l][n] = id;
                        stack.push(n);
                    }
                };
                if i > 0 {
                    visit(c - 1, &mut stack);
                }
                if i + 1 < nx {
                    visit(c + 1, &mut stack);
                }
                if j > 0 {
                    visit(c - nx, &mut stack);
                }
                if j + 1 < ny {
                    visit(c + nx, &mut stack);
                }
            }
            if id == u16::MAX || (i_hi - i_lo < need && j_hi - j_lo < need) {
                for &c in &cells {
                    self.label[l][c] = u16::MAX;
                }
                continue;
            }
            self.n_islands += 1;
            self.island_rep.push((l, start));
        }
        for v in self.label[l].iter_mut() {
            if *v == u16::MAX {
                *v = 0;
            }
        }
    }

    #[inline]
    fn trace_ok(&self, l: usize, c: usize) -> bool {
        self.cu[l][c] >= self.k_trace
    }

    #[inline]
    fn via_ok(&self, c: usize) -> bool {
        !self.novia[c] && (0..self.nl).all(|l| self.cu[l][c] >= self.k_via[l])
    }
}

/// Marks the cells within `reach` of the shape.
fn mark_near(g: &Grid, shape: &Shape, reach: f64, mask: &mut [bool]) {
    let (lx, ly, rx, uy) = shape.bbox();
    let Some((i0, i1, j0, j1)) = g.range(lx - reach, ly - reach, rx + reach, uy + reach) else {
        return;
    };
    for j in j0..=j1 {
        let y = g.cy(j);
        for i in i0..=i1 {
            if shape.dist(g.cx(i), y) < reach {
                mask[j * g.nx + i] = true;
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Groups and their repair
// ---------------------------------------------------------------------------------------------

struct Sets {
    parent: Vec<u32>,
    /// Pins of the set (at its root).
    pins: Vec<u32>,
    /// Whether the set holds copper of the net (at its root): an island alone does not.
    real: Vec<bool>,
}

impl Sets {
    fn find(&mut self, mut x: u32) -> u32 {
        while self.parent[x as usize] != x {
            let p = self.parent[x as usize];
            self.parent[x as usize] = self.parent[p as usize];
            x = p;
        }
        x
    }
    fn union(&mut self, a: u32, b: u32) -> u32 {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra == rb {
            return ra;
        }
        // The lower index stays the root: the outcome does not depend on the order of unions.
        let (keep, drop) = if ra < rb { (ra, rb) } else { (rb, ra) };
        self.parent[drop as usize] = keep;
        self.pins[keep as usize] += self.pins[drop as usize];
        self.real[keep as usize] |= self.real[drop as usize];
        keep
    }
}

struct Repair<'a> {
    m: &'a mut Model,
    sets: Sets,
    /// Cells of each group of copper: (layer, cell).
    comp_cells: Vec<Vec<(usize, usize)>>,
    ban_trace: HashSet<(usize, usize)>,
    ban_via: HashSet<usize>,
    /// Per layer and cell, for `search`: the cost of the cheapest way found (`u32::MAX`: none
    /// yet) and how it came there (`STEP_SEED`, a neighbour's direction, or a via's layer).
    cost: Vec<u32>,
    prev: Vec<u8>,
    /// The cells `search` gave a cost: they are all it has to wipe.
    touched: Vec<u32>,
}

impl Repair<'_> {
    /// The set a cell's copper belongs to, None for a cell without copper of the net.
    #[inline]
    fn set_of(&mut self, l: usize, c: usize) -> Option<u32> {
        let o = self.m.own[l][c] as u32;
        if o != 0 {
            return Some(self.sets.find(self.m.n_islands as u32 + o - 1));
        }
        let i = self.m.label[l][c] as u32;
        if i != 0 {
            return Some(self.sets.find(i - 1));
        }
        None
    }

    /// Cheapest way from the set `src` to another set that holds copper: the cells from the
    /// first one outside `src`'s reach to the first one of the other set.
    fn search(&mut self, src: u32) -> Option<Vec<(usize, usize)>> {
        let (nx, ny, ncell, nl) = (self.m.g.nx, self.m.g.ny, self.m.ncell, self.m.nl);
        if self.cost.is_empty() {
            // Only a model that has something to join pays for these.
            self.cost = vec![u32::MAX; nl * ncell];
            self.prev = vec![STEP_SEED; nl * ncell];
        }
        for &n in &self.touched {
            self.cost[n as usize] = u32::MAX;
        }
        self.touched.clear();
        let mut heap: BinaryHeap<Reverse<(u32, u32)>> = BinaryHeap::new();
        let seed = |me: &mut Self, l: usize, c: usize, heap: &mut BinaryHeap<Reverse<(u32, u32)>>| {
            let node = l * ncell + c;
            if me.cost[node] == u32::MAX {
                me.cost[node] = 0;
                me.prev[node] = STEP_SEED;
                me.touched.push(node as u32);
                heap.push(Reverse((0, node as u32)));
            }
        };
        for i in 0..self.m.n_islands {
            if self.sets.find(i as u32) == src {
                let (l, c) = self.m.island_rep[i];
                seed(self, l, c, &mut heap);
            }
        }
        for ci in 0..self.comp_cells.len() {
            if self.sets.find((self.m.n_islands + ci) as u32) == src {
                for k in 0..self.comp_cells[ci].len() {
                    let (l, c) = self.comp_cells[ci][k];
                    seed(self, l, c, &mut heap);
                }
            }
        }
        let mut goal: Option<usize> = None;
        while let Some(Reverse((g_u, node))) = heap.pop() {
            let node = node as usize;
            if g_u > self.cost[node] {
                continue;
            }
            let (l, c) = (node / ncell, node % ncell);
            let s_u = self.set_of(l, c);
            if let Some(r) = s_u {
                if r != src && self.sets.real[r as usize] {
                    goal = Some(node);
                    break;
                }
            }
            let (i, j) = (c % nx, c / nx);
            let u_ok = self.m.trace_ok(l, c) && !self.ban_trace.contains(&(l, c));
            for dj in -1i32..=1 {
                for di in -1i32..=1 {
                    if di == 0 && dj == 0 {
                        continue;
                    }
                    let (ni, nj) = (i as i32 + di, j as i32 + dj);
                    if ni < 0 || nj < 0 || ni >= nx as i32 || nj >= ny as i32 {
                        continue;
                    }
                    let v = nj as usize * nx + ni as usize;
                    let s_v = self.set_of(l, v);
                    let step = if s_u.is_some() && s_u == s_v {
                        0
                    } else {
                        // Copper has to be laid between the two cells.
                        if !u_ok || !self.m.trace_ok(l, v) || self.ban_trace.contains(&(l, v)) {
                            continue;
                        }
                        if di != 0 && dj != 0 {
                            STEP_DIAG
                        } else {
                            STEP_AXIS
                        }
                    };
                    let vn = l * ncell + v;
                    let g_v = g_u + step;
                    if g_v < self.cost[vn] {
                        if self.cost[vn] == u32::MAX {
                            self.touched.push(vn as u32);
                        }
                        self.cost[vn] = g_v;
                        self.prev[vn] = ((dj + 1) * 3 + (di + 1)) as u8;
                        heap.push(Reverse((g_v, vn as u32)));
                    }
                }
            }
            if self.m.via_ok(c) && !self.ban_via.contains(&c) {
                for l2 in 0..nl {
                    if l2 == l {
                        continue;
                    }
                    let vn = l2 * ncell + c;
                    let g_v = g_u + VIA_STEPS * STEP_AXIS;
                    if g_v < self.cost[vn] {
                        if self.cost[vn] == u32::MAX {
                            self.touched.push(vn as u32);
                        }
                        self.cost[vn] = g_v;
                        self.prev[vn] = STEP_VIA + l as u8;
                        heap.push(Reverse((g_v, vn as u32)));
                    }
                }
            }
        }
        let mut node = goal?;
        let mut path: Vec<(usize, usize)> = Vec::new();
        loop {
            let (l, c) = (node / ncell, node % ncell);
            path.push((l, c));
            let p = self.prev[node];
            if p == STEP_SEED {
                break;
            }
            node = if p >= STEP_VIA {
                (p - STEP_VIA) as usize * ncell + c
            } else {
                // The step that led here, taken back.
                let (di, dj) = ((p % 3) as i32 - 1, (p / 3) as i32 - 1);
                let (i, j) = ((c % nx) as i32 - di, (c / nx) as i32 - dj);
                l * ncell + j as usize * nx + i as usize
            };
        }
        path.reverse();
        Some(path)
    }
}

/// Copper to lay along a path of `Repair::search`.
struct Copper {
    traces: Vec<(usize, Vec<IntPoint>)>,
    vias: Vec<IntPoint>,
    /// Cells of the copper: (layer, cell), a via's on every layer.
    cells: Vec<(usize, usize)>,
    /// Cells where the copper may not be laid again if the board refuses it.
    trace_cells: Vec<(usize, usize)>,
    via_cells: Vec<usize>,
}

fn simplify(pts: &[IntPoint]) -> Vec<IntPoint> {
    let mut out: Vec<IntPoint> = Vec::with_capacity(pts.len());
    for &p in pts {
        if out.last() == Some(&p) {
            continue;
        }
        while out.len() >= 2 {
            let a = out[out.len() - 2];
            let b = out[out.len() - 1];
            let cross = (b.x - a.x) as i64 * (p.y - b.y) as i64 - (b.y - a.y) as i64 * (p.x - b.x) as i64;
            let dot = (b.x - a.x) as i64 * (p.x - b.x) as i64 + (b.y - a.y) as i64 * (p.y - b.y) as i64;
            if cross == 0 && dot >= 0 {
                out.pop();
            } else {
                break;
            }
        }
        out.push(p);
    }
    out
}

/// Lets at most two models exist at a time. A model holds some ten bytes per cell and layer
/// (7 MB on stickhub, 11 MB while it searches), and the walks of `pour_fix_rounds` judge their
/// boards on up to four threads: without the gate the run peaked at 103 MB, three times what
/// the routing itself needs. A walk spends about a fifth of its time in the model, so two at a
/// time seldom keep a third waiting.
struct Gate;

static GATE: (std::sync::Mutex<usize>, std::sync::Condvar) = (std::sync::Mutex::new(0), std::sync::Condvar::new());

impl Gate {
    const MODELS: usize = 2;

    fn enter() -> Gate {
        let (count, freed) = &GATE;
        let mut n = count.lock().unwrap_or_else(|e| e.into_inner());
        while *n >= Self::MODELS {
            n = freed.wait(n).unwrap_or_else(|e| e.into_inner());
        }
        *n += 1;
        Gate
    }
}

impl Drop for Gate {
    fn drop(&mut self) {
        let (count, freed) = &GATE;
        *count.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        freed.notify_one();
    }
}

/// Joins the groups of `net_no`'s copper that the fill leaves apart, as far as vias and traces
/// can without moving other nets, and reports what is left. The proxies must be gone.
fn repair(board: &mut Board, net_no: i32, h: i32, want_view: bool, stitch: bool) -> PourOutcome {
    let _gate = Gate::enter();
    // What the round before this left freed goes back first, so that it does not lie under the
    // model.
    crate::batch::trim_allocator();
    let mut m = Model::build(board, net_no, h, true);
    let nl = m.nl;
    let cl_class = board.clearance_class_for_net(net_no);
    let hw = board.trace_half_width_for_net(net_no);
    let via_ps = board.via_padstack_for_net(net_no);
    let zone_on: Vec<Option<PourZone>> =
        (0..nl).map(|l| board.pour.zones.iter().find(|z| z.net_no == net_no && z.layer == l).cloned()).collect();

    // Groups of the net's copper as the board joins them, and the islands each one touches.
    let comps = board.net_components(net_no);
    let n_isl = m.n_islands;
    let mut sets = Sets {
        parent: (0..(n_isl + comps.len()) as u32).collect(),
        pins: vec![0; n_isl + comps.len()],
        real: (0..n_isl + comps.len()).map(|i| i >= n_isl).collect(),
    };
    let mut comp_cells: Vec<Vec<(usize, usize)>> = vec![Vec::new(); comps.len()];
    // Where a pad, a via or a track end meets the fill: (layer, cell), one per item and island.
    let mut contacts: Vec<(usize, usize)> = Vec::new();
    // The islands each pad joins: (item, island), for `prune`.
    let mut pin_isl: Vec<(usize, u32)> = Vec::new();
    // The islands a spoke of a pad with thermal relief can end in, for `prune`.
    let mut spoke_isl: Vec<u32> = Vec::new();
    for (ci, comp) in comps.iter().enumerate() {
        let node = (n_isl + ci) as u32;
        for &id in comp {
            let item = &board.items[id];
            match &item.kind {
                ItemKind::Pin { center, shapes, .. } => {
                    sets.pins[node as usize] += 1;
                    for (l, zone) in zone_on.iter().enumerate() {
                        let Some(Some(ps)) = shapes.get(l) else { continue };
                        let (shape, exact) = pad_shape(ps, *center);
                        let conn = zone.as_ref().map(|z| pad_conn_of(board, item, z));
                        let solid = matches!(conn, Some((PadConn::Solid, _)));
                        let mut cells: Vec<usize> = Vec::new();
                        let (lx, ly, rx, uy) = shape.bbox();
                        if let Some((PadConn::Thermal, gap)) = conn {
                            // Every island with fill within three cells of the relief.
                            let reach = gap + 3.0 * m.g.h;
                            if let Some((i0, i1, j0, j1)) = m.g.range(lx - reach, ly - reach, rx + reach, uy + reach) {
                                for j in j0..=j1 {
                                    for i in i0..=i1 {
                                        let lab = m.label[l][j * m.g.nx + i];
                                        if lab != 0
                                            && !spoke_isl.contains(&(lab as u32 - 1))
                                            && shape.dist(m.g.cx(i), m.g.cy(j)) <= reach
                                        {
                                            spoke_isl.push(lab as u32 - 1);
                                        }
                                    }
                                }
                            }
                        }
                        if exact {
                            if let Some((i0, i1, j0, j1)) = m.g.range(lx, ly, rx, uy) {
                                for j in j0..=j1 {
                                    for i in i0..=i1 {
                                        if shape.dist(m.g.cx(i), m.g.cy(j)) <= 0.0 {
                                            cells.push(j * m.g.nx + i);
                                        }
                                    }
                                }
                            }
                        }
                        if cells.is_empty() {
                            cells.extend(m.g.cell_at(center.x as f64, center.y as f64));
                        }
                        let mut met: Vec<u16> = Vec::new();
                        for c in cells {
                            m.own[l][c] = own_id(ci);
                            comp_cells[ci].push((l, c));
                            // A pad joins the island whose fill reaches into its shape.
                            if solid && m.label[l][c] != 0 {
                                sets.union(node, m.label[l][c] as u32 - 1);
                                if !met.contains(&m.label[l][c]) {
                                    met.push(m.label[l][c]);
                                    contacts.push((l, c));
                                    pin_isl.push((id, m.label[l][c] as u32 - 1));
                                }
                            }
                        }
                    }
                }
                ItemKind::Via { center, from_layer, to_layer, .. } => {
                    let Some(c) = m.g.cell_at(center.x as f64, center.y as f64) else { continue };
                    for l in *from_layer..=(*to_layer).min(nl - 1) {
                        m.own[l][c] = own_id(ci);
                        comp_cells[ci].push((l, c));
                        if m.label[l][c] != 0 {
                            sets.union(node, m.label[l][c] as u32 - 1);
                            contacts.push((l, c));
                        }
                    }
                }
                ItemKind::Trace { layer, pts, .. } => {
                    let l = *layer;
                    if l >= nl {
                        continue;
                    }
                    for w in pts.windows(2) {
                        let (a, b) = (w[0], w[1]);
                        let len = a.dist(b);
                        let n = (len / (m.g.h * 0.5)).ceil().max(1.0) as usize;
                        for k in 0..=n {
                            let t = k as f64 / n as f64;
                            let (x, y) = (a.x as f64 + (b.x - a.x) as f64 * t, a.y as f64 + (b.y - a.y) as f64 * t);
                            if let Some(c) = m.g.cell_at(x, y) {
                                if m.own[l][c] == 0 {
                                    m.own[l][c] = own_id(ci);
                                    comp_cells[ci].push((l, c));
                                }
                            }
                        }
                    }
                    // A track joins the island that holds one of its end points.
                    for p in pts {
                        if let Some(c) = m.g.cell_at(p.x as f64, p.y as f64) {
                            if m.label[l][c] != 0 {
                                sets.union(node, m.label[l][c] as u32 - 1);
                                contacts.push((l, c));
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    let count_groups = |sets: &mut Sets| -> usize {
        let n = sets.parent.len() as u32;
        (0..n).filter(|&x| sets.find(x) == x && sets.real[x as usize]).count()
    };
    let groups_before = count_groups(&mut sets);
    let mut rp = Repair {
        m: &mut m,
        sets,
        comp_cells,
        ban_trace: HashSet::new(),
        ban_via: HashSet::new(),
        cost: Vec::new(),
        prev: Vec::new(),
        touched: Vec::new(),
    };
    let empty: HashSet<usize> = HashSet::new();
    let mut scratch: Vec<i32> = Vec::new();
    let mut failed: HashSet<u32> = HashSet::new();
    let (mut vias_added, mut traces_added) = (0usize, 0usize);
    // Items laid here, with the component their group is known by.
    let mut laid: Vec<(usize, usize)> = Vec::new();
    loop {
        if !stitch {
            break;
        }
        // The smallest group that has not failed goes looking for another one.
        let n = rp.sets.parent.len() as u32;
        let mut roots: Vec<(u32, u32)> = Vec::new();
        for x in 0..n {
            if rp.sets.find(x) == x && rp.sets.real[x as usize] {
                roots.push((rp.sets.pins[x as usize], x));
            }
        }
        if roots.len() <= 1 {
            break;
        }
        roots.sort_unstable();
        // The largest group is never the one that searches: the others come to it.
        roots.pop();
        let Some(&(_, src)) = roots.iter().find(|(_, x)| !failed.contains(x)) else {
            break;
        };
        let mut joined = false;
        for _attempt in 0..12 {
            let Some(path) = rp.search(src) else { break };
            // Copper between cells of different sets, a via where the layer changes.
            let mut cu = Copper { traces: Vec::new(), vias: Vec::new(), cells: Vec::new(), trace_cells: Vec::new(), via_cells: Vec::new() };
            let mut run: Vec<IntPoint> = Vec::new();
            let mut run_layer = 0usize;
            let mut touched: Vec<u32> = Vec::new();
            for k in 0..path.len() {
                let (l, c) = path[k];
                if let Some(s) = rp.set_of(l, c) {
                    touched.push(s);
                }
                if k == 0 {
                    continue;
                }
                let (pl, pc) = path[k - 1];
                if pl != l {
                    if run.len() >= 2 {
                        cu.traces.push((run_layer, std::mem::take(&mut run)));
                    }
                    run.clear();
                    cu.vias.push(rp.m.g.point(c));
                    cu.via_cells.push(c);
                    for vl in 0..nl {
                        cu.cells.push((vl, c));
                    }
                    continue;
                }
                let (sa, sb) = (rp.set_of(pl, pc), rp.set_of(l, c));
                if sa.is_some() && sa == sb {
                    if run.len() >= 2 {
                        cu.traces.push((run_layer, std::mem::take(&mut run)));
                    }
                    run.clear();
                    continue;
                }
                if run.is_empty() {
                    run.push(rp.m.g.point(pc));
                    run_layer = l;
                    cu.cells.push((pl, pc));
                    cu.trace_cells.push((pl, pc));
                }
                run.push(rp.m.g.point(c));
                cu.cells.push((l, c));
                cu.trace_cells.push((l, c));
            }
            if run.len() >= 2 {
                cu.traces.push((run_layer, run));
            }

            // The board has the last word on every piece.
            let mut ok = true;
            for (l, pts) in cu.traces.iter_mut() {
                *pts = simplify(pts);
                for w in pts.windows(2) {
                    if !board.check_trace_segment_clear(w[0], w[1], hw, *l, net_no, cl_class, &empty, &mut scratch) {
                        ok = false;
                    }
                }
            }
            for (vi, &v) in cu.vias.iter().enumerate() {
                if !board.check_via_clear(v, via_ps, net_no, cl_class, &empty, &mut scratch) {
                    ok = false;
                    rp.ban_via.insert(cu.via_cells[vi]);
                }
            }
            if !ok {
                // Refused: the same cells are not tried again. (A via refused on its own bans
                // only itself; a refused trace bans its free cells.)
                if cu.vias.iter().enumerate().all(|(vi, _)| !rp.ban_via.contains(&cu.via_cells[vi])) {
                    for &(l, c) in &cu.trace_cells {
                        if rp.m.own[l][c] == 0 && rp.m.label[l][c] == 0 {
                            rp.ban_trace.insert((l, c));
                        }
                    }
                    if cu.trace_cells.iter().all(|&(l, c)| rp.m.own[l][c] != 0 || rp.m.label[l][c] != 0) {
                        for &(l, c) in &cu.trace_cells {
                            rp.ban_trace.insert((l, c));
                        }
                    }
                }
                continue;
            }
            // Everything on the path is one set now, and the new copper is part of it.
            let mut root = src;
            for s in touched {
                root = rp.sets.union(root, s);
            }
            let ci = (0..rp.comp_cells.len())
                .find(|&ci| rp.sets.find((rp.m.n_islands + ci) as u32) == root)
                .expect("a group that holds copper has a component");
            for (vi, &v) in cu.vias.iter().enumerate() {
                let id = board.insert_item(Item {
                    id: 0,
                    net_no,
                    clearance_class: cl_class,
                    fixed: FixedState::Unfixed,
                    alive: true,
                    kind: ItemKind::Via { center: v, padstack_idx: via_ps, from_layer: 0, to_layer: nl - 1 },
                    leaf_ids: Vec::new(),
                });
                laid.push((id, ci));
                vias_added += 1;
                for (vl, labels) in rp.m.label.iter().enumerate() {
                    if labels[cu.via_cells[vi]] != 0 {
                        contacts.push((vl, cu.via_cells[vi]));
                    }
                }
            }
            for (l, pts) in cu.traces {
                for p in &pts {
                    if let Some(c) = rp.m.g.cell_at(p.x as f64, p.y as f64) {
                        if rp.m.label[l][c] != 0 {
                            contacts.push((l, c));
                        }
                    }
                }
                let id = board.insert_item(Item {
                    id: 0,
                    net_no,
                    clearance_class: cl_class,
                    fixed: FixedState::Unfixed,
                    alive: true,
                    kind: ItemKind::Trace { layer: l, half_width: hw, pts },
                    leaf_ids: Vec::new(),
                });
                laid.push((id, ci));
                traces_added += 1;
            }
            for (l, c) in cu.cells {
                if rp.m.own[l][c] == 0 {
                    rp.m.own[l][c] = own_id(ci);
                    rp.comp_cells[ci].push((l, c));
                }
            }
            joined = true;
            break;
        }
        if !joined {
            failed.insert(src);
        }
    }
    let groups_after = count_groups(&mut rp.sets);
    // The board is complete: nothing is routed against this fill any more. When the board has
    // non-pour obstacles (e.g. solder-mask openings on F.Mask/B.Mask that block traces/vias but
    // not KiCad's copper fill), rebuild the model once without cutting those out of `pour` so
    // `prune` removes vias that KiCad's actual fill makes redundant.
    let pruned = if stitch && groups_after == 1 {
        let has_non_pour_obs = board.items.iter().any(|it| {
            it.alive
                && matches!(
                    it.kind,
                    ItemKind::ObstacleArea {
                        is_trace_keepout: true,
                        is_pour_keepout: false,
                        ..
                    }
                )
        });
        if has_non_pour_obs {
            // Free search/repair buffers no longer needed once the board is complete so `m_true`
            // does not stack on top of `m` in peak RSS.
            rp.cost = Vec::new();
            rp.prev = Vec::new();
            rp.m.cu.clear();
            rp.m.novia.clear();
            rp.m.own.clear();
            crate::batch::trim_allocator();
            let m_true = Model::build(board, net_no, h, false);
            let (p_isl, s_isl) = collect_pad_islands(board, net_no, &m_true, &zone_on);
            let fine = fine_island_bridges(board, net_no, &m_true, &p_isl);
            prune(board, net_no, &m_true, &p_isl, &s_isl, &fine)
        } else {
            let fine = fine_island_bridges(board, net_no, rp.m, &pin_isl);
            prune(board, net_no, rp.m, &pin_isl, &spoke_isl, &fine)
        }
    } else {
        (0, 0)
    };
    if std::env::var("FR_POUR_TRACE").is_ok() {
        let n_isl = rp.m.n_islands;
        let mut by_root: std::collections::BTreeMap<u32, Vec<String>> = std::collections::BTreeMap::new();
        for (ci, comp) in comps.iter().enumerate() {
            let r = rp.sets.find((n_isl + ci) as u32);
            for &id in comp {
                if let ItemKind::Pin { comp_ref, pin_name, center, .. } = &board.items[id].kind {
                    by_root.entry(r).or_default().push(format!(
                        "{comp_ref}.{pin_name}@{:.2},{:.2}",
                        center.x as f64 / 1e4,
                        -center.y as f64 / 1e4
                    ));
                }
            }
        }
        for (r, pins) in &by_root {
            eprintln!("@ pour-group {} pins {}: {}", r, pins.len(), if pins.len() > 12 { pins[..12].join(" ") + " ..." } else { pins.join(" ") });
        }
    }
    if let Ok(path) = std::env::var("FR_POUR_DUMP") {
        dump(&path, rp.m, &mut rp.sets);
    }
    let mut by_root: std::collections::BTreeMap<u32, Vec<usize>> = std::collections::BTreeMap::new();
    for (ci, comp) in comps.iter().enumerate() {
        let r = rp.sets.find((n_isl + ci) as u32);
        by_root.entry(r).or_default().extend(comp.iter().copied());
    }
    for &(id, ci) in &laid {
        let r = rp.sets.find((n_isl + ci) as u32);
        by_root.entry(r).or_default().push(id);
    }
    let mut groups: Vec<(u32, u32, Vec<usize>)> =
        by_root.into_iter().map(|(r, items)| (rp.sets.pins[r as usize], r, items)).collect();
    groups.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    // Copper that the fill joins to no pad is of no use, and KiCad would count it as unconnected.
    let mut groups_after = groups_after;
    while groups.len() > 1 && groups.last().is_some_and(|g| g.0 == 0) {
        let (_, _, items) = groups.pop().unwrap();
        for id in items {
            if board.items[id].alive && board.items[id].is_routable() {
                board.remove_item(id);
            }
        }
        groups_after -= 1;
    }
    let mut patches: Vec<(usize, IntOctagon, u32)> = Vec::new();
    if want_view {
        let (nx, ny, hh) = (rp.m.g.nx, rp.m.g.ny, rp.m.g.h);
        let square = |g: &Grid, c: usize, cells: usize| -> IntOctagon {
            let p = g.point(c);
            let r = (cells as f64 * hh) as i32 + 1;
            IntOctagon::from_points(&[
                IntPoint::new(p.x - r, p.y - r),
                IntPoint::new(p.x + r, p.y - r),
                IntPoint::new(p.x + r, p.y + r),
                IntPoint::new(p.x - r, p.y + r),
            ])
        };
        // The group of an island that pads hang on, None for one that joins nothing.
        let group_of = |sets: &mut Sets, island: u32| -> Option<u32> {
            let r = sets.find(island);
            (sets.real[r as usize] && sets.pins[r as usize] > 0).then_some(r)
        };
        contacts.sort_unstable();
        contacts.dedup();
        for &(l, c) in &contacts {
            let lab = rp.m.label[l][c] as u32;
            if lab == 0 {
                continue;
            }
            if let Some(gr) = group_of(&mut rp.sets, lab - 1) {
                patches.push((l, square(&rp.m.g, c, 0), gr));
            }
        }
        // The lattice: a square of fill every `PITCH` cells, where one island covers all of it.
        const PITCH: usize = 16;
        const HALF: usize = 3;
        for l in 0..nl {
            let mut j = HALF;
            while j + HALF < ny {
                let mut i = HALF;
                while i + HALF < nx {
                    let c = j * nx + i;
                    let lab = rp.m.label[l][c];
                    if lab != 0
                        && (j - HALF..=j + HALF)
                            .all(|jj| (i - HALF..=i + HALF).all(|ii| rp.m.label[l][jj * nx + ii] == lab))
                    {
                        if let Some(gr) = group_of(&mut rp.sets, lab as u32 - 1) {
                            patches.push((l, square(&rp.m.g, c, HALF), gr));
                        }
                    }
                    i += PITCH;
                }
                j += PITCH;
            }
        }
    }
    PourOutcome {
        net_no,
        islands: n_isl,
        groups_before,
        groups_after,
        vias_added,
        traces_added,
        pruned,
        groups: groups.into_iter().map(|g| g.2).collect(),
        patches,
    }
}

/// Collects solid-pad island links and thermal-spoke islands for `net_no` on a rebuilt `Model`.
fn collect_pad_islands(
    board: &Board,
    net_no: i32,
    m: &Model,
    zone_on: &[Option<PourZone>],
) -> (Vec<(usize, u32)>, Vec<u32>) {
    let mut pin_isl: Vec<(usize, u32)> = Vec::new();
    let mut spoke_isl: Vec<u32> = Vec::new();
    for item in board.items.iter().filter(|it| it.alive && it.net_no == net_no) {
        let ItemKind::Pin { center, shapes, .. } = &item.kind else {
            continue;
        };
        for (l, zone) in zone_on.iter().enumerate() {
            let Some(Some(ps)) = shapes.get(l) else { continue };
            let (shape, exact) = pad_shape(ps, *center);
            let conn = zone.as_ref().map(|z| pad_conn_of(board, item, z));
            let solid = matches!(conn, Some((PadConn::Solid, _)));
            let (lx, ly, rx, uy) = shape.bbox();
            if let Some((PadConn::Thermal, gap)) = conn {
                let reach = gap + 3.0 * m.g.h;
                if let Some((i0, i1, j0, j1)) = m.g.range(lx - reach, ly - reach, rx + reach, uy + reach) {
                    for j in j0..=j1 {
                        for i in i0..=i1 {
                            let lab = m.label[l][j * m.g.nx + i];
                            if lab != 0
                                && !spoke_isl.contains(&(lab as u32 - 1))
                                && shape.dist(m.g.cx(i), m.g.cy(j)) <= reach
                            {
                                spoke_isl.push(lab as u32 - 1);
                            }
                        }
                    }
                }
            }
            if !solid {
                continue;
            }
            let mut cells: Vec<usize> = Vec::new();
            if exact {
                if let Some((i0, i1, j0, j1)) = m.g.range(lx, ly, rx, uy) {
                    for j in j0..=j1 {
                        for i in i0..=i1 {
                            if shape.dist(m.g.cx(i), m.g.cy(j)) <= 0.0 {
                                cells.push(j * m.g.nx + i);
                            }
                        }
                    }
                }
            }
            if cells.is_empty() {
                cells.extend(m.g.cell_at(center.x as f64, center.y as f64));
            }
            let mut met: Vec<u16> = Vec::new();
            for c in cells {
                let lab = m.label[l][c];
                if lab != 0 && !met.contains(&lab) {
                    met.push(lab);
                    pin_isl.push((item.id, lab as u32 - 1));
                }
            }
        }
    }
    (pin_isl, spoke_isl)
}

type BBox4 = (f64, f64, f64, f64);

struct FineRefinement {
    bridges: Vec<(u32, u32)>,
    extra_item_isl: Vec<(usize, u32)>,
}

/// Locally refines narrow pour necks (between 40 um model islands, and around solid pads that
/// touched no 40 um island) on a 10 um raster, returning island bridge pairs and extra solid-pad
/// or via island links.
fn fine_island_bridges(
    board: &Board,
    net_no: i32,
    m: &Model,
    pin_isl: &[(usize, u32)],
) -> FineRefinement {
    let mut bridges: Vec<(u32, u32)> = Vec::new();
    let mut extra_item_isl: Vec<(usize, u32)> = Vec::new();
    if m.g.h <= 150.0 || m.n_islands < 2 {
        return FineRefinement { bridges, extra_item_isl };
    }
    let info = &board.pour;
    let cl_class = board.clearance_class_for_net(net_no);
    let bb = board.bounding_box;
    let outline: Vec<IntPoint> = if board.boundary_poly.len() >= 3 {
        board.boundary_poly.clone()
    } else {
        vec![
            IntPoint::new(bb.lx, bb.ly),
            IntPoint::new(bb.rx, bb.ly),
            IntPoint::new(bb.rx, bb.uy),
            IntPoint::new(bb.lx, bb.uy),
        ]
    };
    let (nx, ny) = (m.g.nx, m.g.ny);
    let h_fine = 100.0f64; // 10 um local neck verification
    let mut has_pin_isl: HashSet<usize> = HashSet::new();
    for &(id, _) in pin_isl {
        has_pin_isl.insert(id);
    }

    for l in 0..m.nl {
        let Some(z) = info.zones.iter().find(|z| z.net_no == net_no && z.layer == l) else {
            continue;
        };
        let min_thick = z.min_thickness as f64;
        // Same conservative formula as `Model::build`, at 10 um pitch (`FILL_EXTRA` + half-cell + 0.5 um).
        let k_core_fine = FILL_EXTRA + (min_thick * 0.5 - 10.0).max(0.0) + h_fine * 0.5 + 5.0;
        let k_core_u16 = k_core_fine.ceil() as u16;
        let narrow_thresh = (k_core_fine - m.g.h * 0.72).max(0.0).floor() as u16;
        let cap = k_core_fine + 2.0 * h_fine;
        let cap16 = cap.min(65000.0) as u16;

        // Collect all solid pads and vias of `net_no` on layer `l`; orphan solid pads (those with
        // no 40 um island yet) also seed their own local box.
        let mut solid_pads: Vec<(usize, BBox4, Shape, bool)> = Vec::new();
        let mut own_vias: Vec<(usize, f64, f64)> = Vec::new();
        for item in board.items.iter().filter(|it| it.alive && it.net_no == net_no) {
            match &item.kind {
                ItemKind::Pin { center, shapes, .. } => {
                    if let Some(Some(ps)) = shapes.get(l) {
                        if matches!(pad_conn_of(board, item, z), (PadConn::Solid, _)) {
                            let (sh, _) = pad_shape(ps, *center);
                            let bb = sh.bbox();
                            solid_pads.push((item.id, bb, sh, !has_pin_isl.contains(&item.id)));
                        }
                    }
                }
                ItemKind::Via { center, from_layer, to_layer, .. } if l >= *from_layer && l <= *to_layer => {
                    own_vias.push((item.id, center.x as f64, center.y as f64));
                }
                _ => {}
            }
        }

        // Flood-fill connected components of "almost-fill" coarse cells (`label == 0 && pour >= narrow_thresh`).
        let mut cvis = vec![false; nx * ny];
        let mut cstack: Vec<usize> = Vec::new();
        let mut boxes: Vec<(usize, usize, usize, usize)> = Vec::new();
        for start in 0..nx * ny {
            if cvis[start] || m.label[l][start] != 0 || m.pour[l][start] < narrow_thresh {
                continue;
            }
            cvis[start] = true;
            cstack.push(start);
            let (mut i_lo, mut i_hi, mut j_lo, mut j_hi) = (usize::MAX, 0usize, usize::MAX, 0usize);
            let mut first_isl = 0u16;
            let mut two_isl = false;
            while let Some(c) = cstack.pop() {
                let (i, j) = (c % nx, c / nx);
                i_lo = i_lo.min(i);
                i_hi = i_hi.max(i);
                j_lo = j_lo.min(j);
                j_hi = j_hi.max(j);
                let nbrs = [
                    (i > 0).then(|| c - 1),
                    (i + 1 < nx).then(|| c + 1),
                    (j > 0).then(|| c - nx),
                    (j + 1 < ny).then(|| c + nx),
                ];
                for nb in nbrs.into_iter().flatten() {
                    let lab = m.label[l][nb];
                    if lab != 0 {
                        if first_isl == 0 {
                            first_isl = lab;
                        } else if lab != first_isl {
                            two_isl = true;
                        }
                    } else if !cvis[nb] && m.pour[l][nb] >= narrow_thresh {
                        cvis[nb] = true;
                        cstack.push(nb);
                    }
                }
            }
            if two_isl {
                boxes.push((
                    i_lo.saturating_sub(2),
                    (i_hi + 2).min(nx - 1),
                    j_lo.saturating_sub(2),
                    (j_hi + 2).min(ny - 1),
                ));
            }
        }
        // Also add a local box around each orphan solid pad (no 40 um island yet).
        for &(_, (plx, ply, prx, puy), _, is_orphan) in &solid_pads {
            if is_orphan {
                if let Some((i0, i1, j0, j1)) = m.g.range(plx - 10_000.0, ply - 10_000.0, prx + 10_000.0, puy + 10_000.0) {
                    boxes.push((i0, i1, j0, j1));
                }
            }
        }
        if boxes.is_empty() {
            continue;
        }
        // Merge overlapping/adjacent boxes up to ~4.8 mm (120 coarse cells) per side.
        let mut merged: Vec<(usize, usize, usize, usize)> = Vec::new();
        for b in boxes {
            let mut joined = false;
            for mb in &mut merged {
                let ni0 = mb.0.min(b.0);
                let ni1 = mb.1.max(b.1);
                let nj0 = mb.2.min(b.2);
                let nj1 = mb.3.max(b.3);
                if b.0 <= mb.1 + 2
                    && b.1 + 2 >= mb.0
                    && b.2 <= mb.3 + 2
                    && b.3 + 2 >= mb.2
                    && (ni1 - ni0) <= 120
                    && (nj1 - nj0) <= 120
                {
                    *mb = (ni0, ni1, nj0, nj1);
                    joined = true;
                    break;
                }
            }
            if !joined {
                merged.push(b);
            }
        }

        let other_zones: Vec<&PourZone> = info
            .zones
            .iter()
            .filter(|o| o.layer == l && o.net_no != net_no && o.priority >= z.priority)
            .collect();

        // Pre-collect layer obstacle shapes with their bboxes once per layer.
        let mut layer_obs: Vec<(BBox4, Shape, f64)> = Vec::new();
        for item in board.items.iter().filter(|it| it.alive) {
            let own = item.net_no == net_no;
            let t = board.clearance.value(cl_class, item.clearance_class) as f64;
            let p_off = t.max(z.clearance as f64);
            match &item.kind {
                ItemKind::Pin { center, shapes, drill_radius, .. } => {
                    let Some(Some(ps)) = shapes.get(l) else { continue };
                    let (shape, _) = pad_shape(ps, *center);
                    if !own {
                        let bb = shape.bbox();
                        layer_obs.push((bb, shape, p_off));
                        if *drill_radius > 0 && info.hole_clearance > 0 {
                            let hole = Shape::Circle { cx: center.x as f64, cy: center.y as f64, r: *drill_radius as f64 };
                            layer_obs.push((hole.bbox(), hole, info.hole_clearance as f64));
                        }
                    } else {
                        match pad_conn_of(board, item, z) {
                            (PadConn::Solid, _) => {}
                            (PadConn::Thermal, gap) => {
                                let bb = shape.bbox();
                                layer_obs.push((bb, shape, gap));
                            }
                            (PadConn::None, _) => {
                                let bb = shape.bbox();
                                layer_obs.push((bb, shape, p_off));
                            }
                        }
                    }
                }
                ItemKind::Via { center, padstack_idx, from_layer, to_layer } => {
                    if own || l < *from_layer || l > *to_layer {
                        continue;
                    }
                    let r = board.padstacks[*padstack_idx].radius_on(l) as f64;
                    let shape = Shape::Circle { cx: center.x as f64, cy: center.y as f64, r };
                    layer_obs.push((shape.bbox(), shape, p_off));
                    let dr = board.padstacks[*padstack_idx].drill_radius;
                    if dr > 0 && info.hole_clearance > 0 {
                        let hole = Shape::Circle { cx: center.x as f64, cy: center.y as f64, r: dr as f64 };
                        layer_obs.push((hole.bbox(), hole, info.hole_clearance as f64));
                    }
                }
                ItemKind::Trace { layer, half_width, pts } => {
                    if own || *layer != l {
                        continue;
                    }
                    for w in pts.windows(2) {
                        let shape = Shape::Seg {
                            ax: w[0].x as f64,
                            ay: w[0].y as f64,
                            bx: w[1].x as f64,
                            by: w[1].y as f64,
                            hw: *half_width as f64,
                        };
                        layer_obs.push((shape.bbox(), shape, p_off));
                    }
                }
                ItemKind::ConductionArea { layer, shape, is_obstacle } => {
                    if own || !*is_obstacle || *layer != l {
                        continue;
                    }
                    let s = oct_shape(*shape);
                    layer_obs.push((s.bbox(), s, p_off));
                }
                ItemKind::ObstacleArea { layer, shape, is_pour_keepout, .. } => {
                    if !*is_pour_keepout || *layer != l {
                        continue;
                    }
                    let s = oct_shape(*shape);
                    layer_obs.push((s.bbox(), s, p_off));
                }
            }
        }

        for (i0, i1, j0, j1) in merged {
            let x0 = m.g.cx(i0);
            let y0 = m.g.cy(j0);
            let x1 = m.g.cx(i1);
            let y1 = m.g.cy(j1);
            let fnx = (((x1 - x0) / h_fine).ceil() as usize + 1).max(2);
            let fny = (((y1 - y0) / h_fine).ceil() as usize + 1).max(2);
            if fnx * fny > 280_000 {
                continue;
            }
            let fg = Grid { x0, y0, h: h_fine, nx: fnx, ny: fny };
            let mut pf = vec![cap16; fnx * fny];

            stamp_polygon(&fg, &outline, false, info.edge_clearance as f64 + FILL_EXTRA, cap, &mut pf);
            stamp_polygon(&fg, &z.outline, false, 0.0, cap, &mut pf);
            if z.corner_radius > 0 {
                for p in &z.outline {
                    let c = Shape::Circle { cx: p.x as f64, cy: p.y as f64, r: z.corner_radius as f64 };
                    stamp(&fg, &c, cap, &mut [(&mut pf[..], 0.0)]);
                }
            }
            for o in &other_zones {
                let off = z
                    .clearance
                    .max(o.clearance)
                    .max(board.clearance.value(cl_class, board.clearance_class_for_net(o.net_no)))
                    as f64;
                stamp_polygon(&fg, &o.outline, true, off, cap, &mut pf);
            }
            for (kl, poly) in &info.keepouts {
                if *kl == l {
                    stamp_polygon(&fg, poly, true, 0.0, cap, &mut pf);
                }
            }
            for ((olx, oly, orx, ouy), shape, off) in &layer_obs {
                let reach = cap + off;
                if *orx + reach < x0 || *olx - reach > x1 || *ouy + reach < y0 || *oly - reach > y1 {
                    continue;
                }
                stamp(&fg, shape, cap, &mut [(&mut pf[..], *off)]);
            }

            let box_pads: Vec<usize> = solid_pads
                .iter()
                .enumerate()
                .filter(|(_, (_, (plx, ply, prx, puy), _, _))| *prx >= x0 && *plx <= x1 && *puy >= y0 && *ply <= y1)
                .map(|(idx, _)| idx)
                .collect();
            let box_vias: Vec<(usize, usize)> = own_vias
                .iter()
                .filter_map(|&(vid, vx, vy)| fg.cell_at(vx, vy).map(|fc| (vid, fc)))
                .collect();

            // Flood-fill 10 um fill cells and record which 40 um islands, solid pads, and vias each component joins.
            let mut vis = vec![false; fnx * fny];
            let mut stack: Vec<usize> = Vec::new();
            let mut touched: Vec<u32> = Vec::new();
            let mut touched_items: Vec<usize> = Vec::new();
            for start in 0..fnx * fny {
                if vis[start] || pf[start] < k_core_u16 {
                    continue;
                }
                vis[start] = true;
                stack.push(start);
                touched.clear();
                touched_items.clear();
                while let Some(fc) = stack.pop() {
                    let (fi, fj) = (fc % fnx, fc / fnx);
                    let (fx, fy) = (fg.cx(fi), fg.cy(fj));
                    if let Some(cc) = m.g.cell_at(fx, fy) {
                        let lab = m.label[l][cc];
                        if lab != 0 {
                            let isl = lab as u32 - 1;
                            if !touched.contains(&isl) {
                                touched.push(isl);
                            }
                        }
                    }
                    for &pidx in &box_pads {
                        let (pid, (plx, ply, prx, puy), ref sh, _) = solid_pads[pidx];
                        if fx >= plx && fx <= prx && fy >= ply && fy <= puy && !touched_items.contains(&pid) && sh.dist(fx, fy) <= 0.0 {
                            touched_items.push(pid);
                        }
                    }
                    for &(vid, vfc) in &box_vias {
                        if vfc == fc && !touched_items.contains(&vid) {
                            touched_items.push(vid);
                        }
                    }
                    if fi > 0 && !vis[fc - 1] && pf[fc - 1] >= k_core_u16 {
                        vis[fc - 1] = true;
                        stack.push(fc - 1);
                    }
                    if fi + 1 < fnx && !vis[fc + 1] && pf[fc + 1] >= k_core_u16 {
                        vis[fc + 1] = true;
                        stack.push(fc + 1);
                    }
                    if fj > 0 && !vis[fc - fnx] && pf[fc - fnx] >= k_core_u16 {
                        vis[fc - fnx] = true;
                        stack.push(fc - fnx);
                    }
                    if fj + 1 < fny && !vis[fc + fnx] && pf[fc + fnx] >= k_core_u16 {
                        vis[fc + fnx] = true;
                        stack.push(fc + fnx);
                    }
                }
                if touched.len() >= 2 {
                    let first = touched[0];
                    for &other in &touched[1..] {
                        bridges.push((first, other));
                    }
                }
                if let Some(&first_isl) = touched.first() {
                    for &iid in &touched_items {
                        extra_item_isl.push((iid, first_isl));
                    }
                }
            }
        }
    }
    FineRefinement { bridges, extra_item_isl }
}

/// Takes away the vias of the net that a complete board does not need, and the tracks that led
/// to them: (vias, tracks) removed. The rounds lay copper for the fill as it was shown to them,
/// group by group, and the fill of the board they end with joins much of that anyway (stickhub:
/// 14 of its 23 GND vias could each be left out, by KiCad's own fill and DRC). The net is taken
/// as a graph of its items and the islands of the fill, with the edges the repair itself goes
/// by: two items that touch, a pad with solid connection and the island that reaches into it, a
/// via and the island under its centre, a track and the island under one of its corners. A via
/// goes when every pad is still in one piece without it and no island that a thermal spoke can
/// end in has lost its hold on the net; what then hangs on no pad goes with it, and if that is
/// copper the router may not remove, the via stays.
fn prune(
    board: &mut Board,
    net_no: i32,
    m: &Model,
    pin_isl: &[(usize, u32)],
    spoke_isl: &[u32],
    fine: &FineRefinement,
) -> (usize, usize) {
    if !board.nets[net_no as usize].plane_layers.is_empty() {
        return (0, 0);
    }
    let bridge_pairs = &fine.bridges;
    let extra_item_isl = &fine.extra_item_isl;
    let (items, pairs) = board.net_touch_pairs(net_no);
    let n = items.len();
    let n_isl = m.n_islands;
    let index: HashMap<usize, usize> = items.iter().enumerate().map(|(i, &id)| (id, i)).collect();
    let mut isl_of: Vec<Vec<u32>> = vec![Vec::new(); n];
    for &(id, isl) in pin_isl.iter().chain(extra_item_isl.iter()) {
        if let Some(&i) = index.get(&id) {
            if !isl_of[i].contains(&isl) {
                isl_of[i].push(isl);
            }
        }
    }
    let mut is_pin = vec![false; n];
    for (i, &id) in items.iter().enumerate() {
        match &board.items[id].kind {
            ItemKind::Pin { .. } => is_pin[i] = true,
            ItemKind::Via { center, from_layer, to_layer, .. } => {
                if let Some(c) = m.g.cell_at(center.x as f64, center.y as f64) {
                    for lab in &m.label[*from_layer..=(*to_layer).min(m.nl - 1)] {
                        if lab[c] != 0 {
                            isl_of[i].push(lab[c] as u32 - 1);
                        }
                    }
                }
            }
            ItemKind::Trace { layer, pts, .. } => {
                if *layer < m.nl {
                    for p in pts {
                        let (x, y) = (p.x as f64, p.y as f64);
                        let Some(c) = m.g.cell_at(x, y) else { continue };
                        // KiCad joins a track to the fill that holds one of its end points, and
                        // the model knows the fill at the centre of the cell. The room there
                        // falls by no more than the way to the point, so this much room at the
                        // centre is fill at the point as well (the half cell is in `k_core`).
                        let off = ((m.g.cx(c % m.g.nx) - x).powi(2) + (m.g.cy(c / m.g.nx) - y).powi(2)).sqrt();
                        if m.label[*layer][c] != 0 && m.pour[*layer][c] as f64 >= m.k_core as f64 - m.g.h * 0.5 + off {
                            isl_of[i].push(m.label[*layer][c] as u32 - 1);
                        }
                    }
                }
            }
            // Copper of another kind: this graph does not know how it joins.
            _ => return (0, 0),
        }
    }
    // Whether the pads are one piece without the items in `dead`, and which items are in it.
    // An island that a spoke of a pad with thermal relief can end in may not fall off either
    // (`held`: those of them that the pads' piece holds on the board as it is): KiCad counts a
    // spoke only while its island hangs on the net by something else, this graph knows no
    // spokes, and a pad short of spokes is a DRC error (`starved_thermal`).
    let held: std::cell::RefCell<Option<Vec<bool>>> = std::cell::RefCell::new(None);
    let joined = |dead: &[bool]| -> Option<Vec<bool>> {
        let mut parent: Vec<u32> = (0..(n + n_isl) as u32).collect();
        fn find(p: &mut [u32], mut x: u32) -> u32 {
            while p[x as usize] != x {
                p[x as usize] = p[p[x as usize] as usize];
                x = p[x as usize];
            }
            x
        }
        for &(a, b) in &pairs {
            if !dead[a as usize] && !dead[b as usize] {
                let (ra, rb) = (find(&mut parent, a), find(&mut parent, b));
                parent[ra as usize] = rb;
            }
        }
        for &(a, b) in bridge_pairs {
            let (ra, rb) = (find(&mut parent, n as u32 + a), find(&mut parent, n as u32 + b));
            parent[ra as usize] = rb;
        }
        for i in 0..n {
            if !dead[i] {
                for &isl in &isl_of[i] {
                    let (ra, rb) = (find(&mut parent, i as u32), find(&mut parent, n as u32 + isl));
                    parent[ra as usize] = rb;
                }
            }
        }
        let mut root: Option<u32> = None;
        for i in 0..n {
            if is_pin[i] && !dead[i] {
                let r = find(&mut parent, i as u32);
                if *root.get_or_insert(r) != r {
                    return None;
                }
            }
        }
        let root = root?;
        let mut held = held.borrow_mut();
        match held.as_ref() {
            Some(h) => {
                if (0..n_isl).any(|k| h[k] && find(&mut parent, (n + k) as u32) != root) {
                    return None;
                }
            }
            None => {
                *held = Some(
                    (0..n_isl).map(|k| spoke_isl.contains(&(k as u32)) && find(&mut parent, (n + k) as u32) == root).collect(),
                )
            }
        }
        Some((0..n).map(|i| !dead[i] && find(&mut parent, i as u32) == root).collect())
    };
    let mut dead = vec![false; n];
    match joined(&dead) {
        Some(main) if main.iter().all(|&x| x) => {}
        _ => return (0, 0),
    }
    let routable: Vec<bool> = items.iter().map(|&id| board.items[id].is_routable()).collect();
    // Tries the board without item `i`; on success `dead` also holds what hung on it alone.
    let drop_item = |i: usize, dead: &mut Vec<bool>| -> bool {
        dead[i] = true;
        if let Some(main) = joined(dead) {
            let stray: Vec<usize> = (0..n).filter(|&k| !dead[k] && !main[k]).collect();
            if stray.iter().all(|&k| routable[k]) {
                for k in stray {
                    dead[k] = true;
                }
                return true;
            }
        }
        dead[i] = false;
        false
    };
    // Try four greedy via-removal orderings on the pure in-memory graph (< 0.2 ms) and keep the
    // subset that removes the most vias (tie-break: newest-first ordering).
    let base_vias: Vec<usize> =
        (0..n).filter(|&i| routable[i] && matches!(board.items[items[i]].kind, ItemKind::Via { .. })).collect();
    let mut orders: Vec<Vec<usize>> = Vec::with_capacity(4);
    let mut o_rev = base_vias.clone();
    o_rev.sort_by_key(|&i| Reverse(items[i]));
    orders.push(o_rev);
    let mut o_fwd = base_vias.clone();
    o_fwd.sort_by_key(|&i| items[i]);
    orders.push(o_fwd);
    let mut o_deg_lo = base_vias.clone();
    o_deg_lo.sort_by_key(|&i| (isl_of[i].len(), Reverse(items[i])));
    orders.push(o_deg_lo);
    let mut o_deg_hi = base_vias;
    o_deg_hi.sort_by_key(|&i| (Reverse(isl_of[i].len()), Reverse(items[i])));
    orders.push(o_deg_hi);

    let mut best_dead = dead.clone();
    let mut best_vias_dropped = 0usize;
    for ord in &orders {
        let mut trial = vec![false; n];
        for &i in ord {
            if !trial[i] {
                drop_item(i, &mut trial);
            }
        }
        let dropped = (0..n)
            .filter(|&i| trial[i] && matches!(board.items[items[i]].kind, ItemKind::Via { .. }))
            .count();
        if dropped > best_vias_dropped {
            best_vias_dropped = dropped;
            best_dead = trial;
        }
    }
    dead = best_dead;
    let mut loose: Vec<IntPoint> = Vec::new();
    for i in 0..n {
        if dead[i] {
            if let ItemKind::Via { center, .. } = &board.items[items[i]].kind {
                loose.push(*center);
            }
        }
    }
    // A track that ended in a via now gone, if the pads do without it too; then the next one.
    let mut tracks: Vec<usize> =
        (0..n).filter(|&i| routable[i] && matches!(board.items[items[i]].kind, ItemKind::Trace { .. })).collect();
    tracks.sort_by_key(|&i| Reverse(items[i]));
    loop {
        let mut changed = false;
        for &i in &tracks {
            if dead[i] {
                continue;
            }
            let ItemKind::Trace { pts, .. } = &board.items[items[i]].kind else { continue };
            let (Some(&a), Some(&b)) = (pts.first(), pts.last()) else { continue };
            if (loose.contains(&a) || loose.contains(&b)) && drop_item(i, &mut dead) {
                loose.push(a);
                loose.push(b);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    let (mut n_vias, mut n_tracks) = (0usize, 0usize);
    for i in 0..n {
        if dead[i] {
            match board.items[items[i]].kind {
                ItemKind::Via { .. } => n_vias += 1,
                _ => n_tracks += 1,
            }
            board.remove_item(items[i]);
        }
    }
    (n_vias, n_tracks)
}

/// Development aid (`FR_POUR_DUMP=<file>`): the model's islands for a comparison with KiCad's
/// fill. A text header `POUR x0 y0 h nx ny layers`, then per layer `nx * ny` little-endian u32:
/// 0 for no fill, else 1 + the set the island belongs to.
fn dump(path: &str, m: &Model, sets: &mut Sets) {
    use std::io::Write;
    let Ok(mut f) = std::fs::File::create(path) else { return };
    let _ = writeln!(f, "POUR {} {} {} {} {} {}", m.g.x0, m.g.y0, m.g.h, m.g.nx, m.g.ny, m.nl);
    for l in 0..m.nl {
        let mut buf: Vec<u8> = Vec::with_capacity(m.ncell * 4);
        for &label in &m.label[l] {
            let v = label as u32;
            let out = if v == 0 { 0 } else { sets.find(v - 1) + 1 };
            buf.extend_from_slice(&out.to_le_bytes());
        }
        let _ = f.write_all(&buf);
    }
}

/// Ends the pour's part of a run: takes the stand-ins away and joins what the fill leaves apart.
pub fn finish(board: &mut Board, nets: &[i32], want_view: bool) -> Vec<PourOutcome> {
    remove_proxies(board, nets);
    // New copper is laid only on a board whose other nets are complete: a via set down while a
    // net is open may stand in the only way that net has, and would be set down there again
    // every time the net took the place back.
    let stitch = (1..board.nets.len() as i32).all(|n| {
        nets.contains(&n)
            || board
                .net_components(n)
                .iter()
                .filter(|c| c.iter().any(|&id| matches!(board.items[id].kind, ItemKind::Pin { .. })))
                .count()
                <= 1
    });
    // The traces get their final end points before the fill is judged against them.
    board.snap_t_junctions();
    let mut out = Vec::new();
    for &net_no in nets {
        let bb = board.bounding_box;
        let area = (bb.rx - bb.lx) as f64 * (bb.uy - bb.ly) as f64;
        // 40 um cells, coarser on a board where that would be more than four million of them.
        let h = (400.0f64).max((area / 4.0e6).sqrt()).ceil() as i32;
        out.push(repair(board, net_no, h, want_view, stitch));
    }
    // The model is megabytes that the allocator would keep in the arena of the thread that
    // judged: four walks so grew the run from 22 MB to 68 MB in two seconds.
    crate::batch::trim_allocator();
    out
}
