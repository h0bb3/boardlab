// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).
// Modified 2026-12-27: keeps which tracks are arcs in the board file, and the narrowest track allowed.

//! Board database, clearance rules, connectivity graph, and SIMD spatial search trees.

use std::collections::{HashMap, HashSet};

use crate::geom::{
    point_seg_dist_sq, seg_oct_dist_sq, seg_rect_dist_sq, seg_seg_dist_sq, FloatPoint, IntBox,
    IntOctagon, IntPoint,
};
use crate::netidx::NetIndex;
use crate::octtree::OctTree;

#[derive(Debug, Clone)]
pub struct Layer {
    pub name: String,
    pub is_signal: bool,
    pub index: usize,
}

#[derive(Debug, Clone)]
pub enum PadShape {
    Circle { cx: i32, cy: i32, radius: i32 },
    Rect { lx: i32, ly: i32, rx: i32, uy: i32 },
    /// Axis-aligned KiCad oval (stadium/capsule): uses conservative bounding rect for clearance
    /// (`to_octagon` / `exact_dist_sq_to_seg`) and exact capsule (`a..b`, `radius`) for trace
    /// landing and connectivity (`to_connect_octagon` / `exact_connect_dist_sq_to_seg`).
    Oval {
        lx: i32,
        ly: i32,
        rx: i32,
        uy: i32,
        a: IntPoint,
        b: IntPoint,
        radius: i32,
    },
    Polygon { pts: Vec<IntPoint> },
    Path { width: i32, pts: Vec<IntPoint> },
}

impl PadShape {
    pub fn to_octagon(&self, origin: IntPoint) -> IntOctagon {
        match self {
            PadShape::Circle { cx, cy, radius } => {
                IntOctagon::from_circle(origin.x + cx, origin.y + cy, *radius)
            }
            PadShape::Rect { lx, ly, rx, uy } | PadShape::Oval { lx, ly, rx, uy, .. } => {
                IntBox::new(origin.x + lx, origin.y + ly, origin.x + rx, origin.y + uy)
                    .to_octagon()
            }
            PadShape::Polygon { pts } => IntOctagon::from_points_shifted(pts, origin),
            PadShape::Path { width, pts } => {
                IntOctagon::from_points_shifted(pts, origin).offset((*width as f64) * 0.5)
            }
        }
    }

    /// Octagon strictly inside true copper for trace-to-pad landing/anchoring.
    /// For `Oval` pads, excludes the empty bounding-box corners outside the rounded ends
    /// (inscribed octagon with radius * 0.92 < radius * cos(22.5°)).
    pub fn to_connect_octagon(&self, origin: IntPoint) -> IntOctagon {
        match self {
            PadShape::Oval { a, b, radius, .. } => {
                let r_in = ((*radius as f64) * 0.92).floor().max(1.0) as i32;
                IntOctagon::from_segment(
                    IntPoint::new(origin.x + a.x, origin.y + a.y),
                    IntPoint::new(origin.x + b.x, origin.y + b.y),
                    r_in,
                )
            }
            _ => self.to_octagon(origin),
        }
    }

    pub fn exact_dist_sq_to_seg(&self, origin: IntPoint, a: FloatPoint, b: FloatPoint) -> f64 {
        match self {
            PadShape::Circle { cx, cy, radius } => {
                let c = FloatPoint::new((origin.x + cx) as f64, (origin.y + cy) as f64);
                let d = crate::geom::point_seg_dist_sq(c, a, b).sqrt() - (*radius as f64);
                if d <= 0.0 { 0.0 } else { d * d }
            }
            PadShape::Rect { lx, ly, rx, uy } | PadShape::Oval { lx, ly, rx, uy, .. } => {
                seg_rect_dist_sq(
                    a,
                    b,
                    (origin.x + lx) as f64,
                    (origin.y + ly) as f64,
                    (origin.x + rx) as f64,
                    (origin.y + uy) as f64,
                )
            }
            PadShape::Polygon { .. } | PadShape::Path { .. } => {
                seg_oct_dist_sq(a, b, self.to_octagon(origin))
            }
        }
    }

    /// Exact squared distance from segment `sa..sb` to true pad copper for connectivity checks.
    pub fn exact_connect_dist_sq_to_seg(
        &self,
        origin: IntPoint,
        sa: FloatPoint,
        sb: FloatPoint,
    ) -> f64 {
        match self {
            PadShape::Oval { a, b, radius, .. } => {
                let pa = FloatPoint::new((origin.x + a.x) as f64, (origin.y + a.y) as f64);
                let pb = FloatPoint::new((origin.x + b.x) as f64, (origin.y + b.y) as f64);
                let d = crate::geom::seg_seg_dist_sq(sa, sb, pa, pb).sqrt() - (*radius as f64);
                if d <= 0.0 { 0.0 } else { d * d }
            }
            _ => self.exact_dist_sq_to_seg(origin, sa, sb),
        }
    }

    pub fn rotate_and_mirror(&self, mirror_x: bool, rot_deg: f64) -> PadShape {
        let rad = rot_deg.to_radians();
        let cos = rad.cos();
        let sin = rad.sin();
        let xf = |x: i32, y: i32| -> IntPoint {
            let mx = if mirror_x { -x as f64 } else { x as f64 };
            let my = y as f64;
            IntPoint::new(
                (mx * cos - my * sin).round() as i32,
                (mx * sin + my * cos).round() as i32,
            )
        };
        match self {
            PadShape::Circle { cx, cy, radius } => {
                let p = xf(*cx, *cy);
                PadShape::Circle {
                    cx: p.x,
                    cy: p.y,
                    radius: *radius,
                }
            }
            PadShape::Rect { lx, ly, rx, uy } => {
                let c0 = xf(*lx, *ly);
                let c1 = xf(*rx, *ly);
                let c2 = xf(*rx, *uy);
                let c3 = xf(*lx, *uy);
                // If axis-aligned (multiple of 90 deg), keep exact Rect
                let norm_deg = ((rot_deg % 90.0) + 90.0) % 90.0;
                if norm_deg < 1e-3 || (90.0 - norm_deg) < 1e-3 {
                    let nlx = c0.x.min(c1.x).min(c2.x).min(c3.x);
                    let nly = c0.y.min(c1.y).min(c2.y).min(c3.y);
                    let nrx = c0.x.max(c1.x).max(c2.x).max(c3.x);
                    let nuy = c0.y.max(c1.y).max(c2.y).max(c3.y);
                    PadShape::Rect {
                        lx: nlx,
                        ly: nly,
                        rx: nrx,
                        uy: nuy,
                    }
                } else {
                    PadShape::Polygon {
                        pts: vec![c0, c1, c2, c3],
                    }
                }
            }
            PadShape::Oval {
                lx,
                ly,
                rx,
                uy,
                a,
                b,
                radius,
            } => {
                let na = xf(a.x, a.y);
                let nb = xf(b.x, b.y);
                let c0 = xf(*lx, *ly);
                let c1 = xf(*rx, *ly);
                let c2 = xf(*rx, *uy);
                let c3 = xf(*lx, *uy);
                let norm_deg = ((rot_deg % 90.0) + 90.0) % 90.0;
                if norm_deg < 1e-3 || (90.0 - norm_deg) < 1e-3 {
                    PadShape::Oval {
                        lx: c0.x.min(c1.x).min(c2.x).min(c3.x),
                        ly: c0.y.min(c1.y).min(c2.y).min(c3.y),
                        rx: c0.x.max(c1.x).max(c2.x).max(c3.x),
                        uy: c0.y.max(c1.y).max(c2.y).max(c3.y),
                        a: na,
                        b: nb,
                        radius: *radius,
                    }
                } else {
                    PadShape::Path {
                        width: (*radius) * 2,
                        pts: vec![na, nb],
                    }
                }
            }
            PadShape::Polygon { pts } => PadShape::Polygon {
                pts: pts.iter().map(|p| xf(p.x, p.y)).collect(),
            },
            PadShape::Path { width, pts } => PadShape::Path {
                width: *width,
                pts: pts.iter().map(|p| xf(p.x, p.y)).collect(),
            },
        }
    }
}

#[derive(Debug, Clone)]
pub struct Padstack {
    pub name: String,
    /// Shapes per layer index (None if pad does not exist on that layer).
    pub shapes: Vec<Option<PadShape>>,
    pub attach_allowed: bool,
    pub drill_radius: i32,
}

impl Padstack {
    #[allow(clippy::wrong_self_convention)]
    pub fn from_layer(&self) -> usize {
        self.shapes.iter().position(|s| s.is_some()).unwrap_or(0)
    }
    pub fn to_layer(&self) -> usize {
        self.shapes.iter().rposition(|s| s.is_some()).unwrap_or(0)
    }
    pub fn is_through(&self) -> bool {
        self.from_layer() < self.to_layer()
    }
    pub fn radius_on(&self, layer: usize) -> i32 {
        match self.shapes.get(layer).and_then(|s| s.as_ref()) {
            Some(PadShape::Circle { radius, .. }) => *radius,
            Some(PadShape::Rect { lx, ly, rx, uy } | PadShape::Oval { lx, ly, rx, uy, .. }) => {
                ((rx - lx).max(uy - ly)) / 2
            }
            Some(other) => {
                let o = other.to_octagon(IntPoint::new(0, 0));
                ((o.rx - o.lx).max(o.uy - o.ly)) / 2
            }
            None => 0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct NetClass {
    pub name: String,
    pub trace_half_width: i32,
    pub clearance_class: usize,
    pub via_padstack_idx: usize,
}

#[derive(Debug, Clone)]
pub struct Net {
    pub id: i32, // 1-based (0 = no net)
    pub name: String,
    pub class_idx: usize,
    pub pin_ids: Vec<usize>,
    pub plane_layers: Vec<usize>,
    /// Signal layers with a full-board (>= 80% area) copper pour polygon for this net.
    /// NOT auto-connected during routing (since traces on that layer can split the pour),
    /// but if the final routed board has ZERO traces/vias on that layer and all pins of this
    /// net exist on that layer (e.g. single-sided THT boards with a solid bottom GND pour),
    /// redundant top-side jumper traces for this net can be pruned cleanly.
    pub signal_pour_layers: Vec<usize>,
}

/// How a pad of a zone's own net joins the zone's fill.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PadConn {
    /// The fill runs over the pad.
    Solid,
    /// The fill keeps a gap around the pad and reaches it through spokes.
    Thermal,
    /// The fill keeps its clearance to the pad, as to another net.
    None,
}

/// A filled copper zone on a signal layer, with the settings that decide its fill.
#[derive(Debug, Clone)]
pub struct PourZone {
    pub net_no: i32,
    pub layer: usize,
    pub outline: Vec<IntPoint>,
    /// The zone's own clearance to other nets (the larger of it and the class clearance holds).
    pub clearance: i32,
    /// Narrower necks of the fill are removed.
    pub min_thickness: i32,
    pub smd_conn: PadConn,
    pub pth_conn: PadConn,
    pub thermal_gap: i32,
    pub priority: i32,
    /// Corner rounding of the outline (0: none).
    pub corner_radius: i32,
    /// False for a hatched fill, which the pour model does not describe.
    pub solid_fill: bool,
}

/// What the CAD file says about copper pours on signal layers (see `pour.rs`).
#[derive(Debug, Clone, Default)]
pub struct PourInfo {
    pub zones: Vec<PourZone>,
    /// Pads with a zone connection of their own: (item id, connection, thermal gap or -1).
    pub pad_conn: Vec<(usize, PadConn, i32)>,
    /// Rule areas that forbid copper pour: (layer, polygon).
    pub keepouts: Vec<(usize, Vec<IntPoint>)>,
    /// Distance the fill keeps to the board edge.
    pub edge_clearance: i32,
    /// Distance the fill keeps to a drilled hole's wall (0: none beyond the pad's clearance).
    pub hole_clearance: i32,
    /// True when the settings above were read from the board file and not assumed.
    pub exact: bool,
}

#[derive(Debug, Clone)]
pub struct PlacementInfo {
    pub image_name: String,
    pub ref_des: String,
    pub x: i32,
    pub y: i32,
    pub side: String,
    pub rotation: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FixedState {
    Unfixed,
    ShoveFixed,
    UserFixed,
    SystemFixed,
}

impl FixedState {
    pub fn is_fixed(self) -> bool {
        !matches!(self, FixedState::Unfixed)
    }
}

#[derive(Debug, Clone)]
pub enum ItemKind {
    Pin {
        comp_ref: String,
        pin_name: String,
        center: IntPoint,
        shapes: Vec<Option<PadShape>>, // already rotated/mirrored in local coords around `center`
        is_smd: bool,
        drill_radius: i32,
    },
    Via {
        center: IntPoint,
        padstack_idx: usize,
        from_layer: usize,
        to_layer: usize,
    },
    Trace {
        layer: usize,
        half_width: i32,
        pts: Vec<IntPoint>, // >= 2 corners
    },
    ConductionArea {
        layer: usize,
        shape: IntOctagon,
        is_obstacle: bool,
    },
    ObstacleArea {
        layer: usize,
        shape: IntOctagon,
        is_via_keepout: bool,
        is_trace_keepout: bool,
        is_pour_keepout: bool,
    },
}

#[derive(Debug, Clone)]
pub struct Item {
    pub id: usize, // index in board.items
    pub net_no: i32, // 0 = no net, >= 1 = net id
    pub clearance_class: usize,
    pub fixed: FixedState,
    pub alive: bool,
    pub kind: ItemKind,
    /// OctTree leaf ids per tree index (tree 0 = default uncompensated; tree k = compensated for class k)
    pub leaf_ids: Vec<Vec<i32>>,
}

impl Item {
    pub fn is_routable(&self) -> bool {
        self.alive
            && !self.fixed.is_fixed()
            && matches!(self.kind, ItemKind::Trace { .. } | ItemKind::Via { .. })
    }

    pub fn is_connectable(&self) -> bool {
        self.alive
            && self.net_no > 0
            && matches!(
                self.kind,
                ItemKind::Pin { .. }
                    | ItemKind::Via { .. }
                    | ItemKind::Trace { .. }
                    | ItemKind::ConductionArea { .. }
            )
    }

    pub fn shape_count(&self) -> usize {
        match &self.kind {
            ItemKind::Pin { shapes, .. } => shapes.iter().filter(|s| s.is_some()).count(),
            ItemKind::Via { from_layer, to_layer, .. } => to_layer - from_layer + 1,
            ItemKind::Trace { pts, .. } => pts.len().saturating_sub(1),
            ItemKind::ConductionArea { .. } | ItemKind::ObstacleArea { .. } => 1,
        }
    }

    /// Entry `shape_idx` of `uncompensated_shapes`, without building the list.
    #[inline]
    pub fn shape_at(&self, padstacks: &[Padstack], shape_idx: usize) -> Option<(usize, IntOctagon)> {
        match &self.kind {
            ItemKind::Pin { center, shapes, .. } => shapes
                .iter()
                .enumerate()
                .filter_map(|(l, sh)| sh.as_ref().map(|ps| (l, ps)))
                .nth(shape_idx)
                .map(|(l, ps)| (l, ps.to_octagon(*center))),
            ItemKind::Via {
                center,
                padstack_idx,
                from_layer,
                to_layer,
            } => {
                let l = *from_layer + shape_idx;
                if l > *to_layer {
                    return None;
                }
                let r = padstacks[*padstack_idx].radius_on(l).max(1);
                Some((l, IntOctagon::from_circle(center.x, center.y, r)))
            }
            ItemKind::Trace {
                layer,
                half_width,
                pts,
            } => {
                if shape_idx + 1 >= pts.len() {
                    return None;
                }
                Some((*layer, IntOctagon::from_segment(pts[shape_idx], pts[shape_idx + 1], *half_width)))
            }
            ItemKind::ConductionArea { layer, shape, .. } | ItemKind::ObstacleArea { layer, shape, .. } => {
                (shape_idx == 0).then_some((*layer, *shape))
            }
        }
    }

    /// Calls `f(layer, octagon)` for the entries of `uncompensated_shapes` in order, without
    /// building the list, until `f` returns true. Returns whether it did.
    #[inline]
    pub fn any_shape(&self, padstacks: &[Padstack], mut f: impl FnMut(usize, IntOctagon) -> bool) -> bool {
        match &self.kind {
            ItemKind::Pin { center, shapes, .. } => {
                for (l, sh) in shapes.iter().enumerate() {
                    if let Some(ps) = sh {
                        if f(l, ps.to_octagon(*center)) {
                            return true;
                        }
                    }
                }
                false
            }
            ItemKind::Via {
                center,
                padstack_idx,
                from_layer,
                to_layer,
            } => {
                let ps = &padstacks[*padstack_idx];
                for l in *from_layer..=*to_layer {
                    let r = ps.radius_on(l).max(1);
                    if f(l, IntOctagon::from_circle(center.x, center.y, r)) {
                        return true;
                    }
                }
                false
            }
            ItemKind::Trace {
                layer,
                half_width,
                pts,
            } => {
                for w in pts.windows(2) {
                    if f(*layer, IntOctagon::from_segment(w[0], w[1], *half_width)) {
                        return true;
                    }
                }
                false
            }
            ItemKind::ConductionArea { layer, shape, .. } | ItemKind::ObstacleArea { layer, shape, .. } => {
                f(*layer, *shape)
            }
        }
    }

    /// Returns `(layer, uncompensated_octagon)` for each tree shape of this item.
    pub fn uncompensated_shapes(&self, padstacks: &[Padstack]) -> Vec<(usize, IntOctagon)> {
        match &self.kind {
            ItemKind::Pin { center, shapes, .. } => {
                let mut out = Vec::new();
                for (l, sh) in shapes.iter().enumerate() {
                    if let Some(ps) = sh {
                        out.push((l, ps.to_octagon(*center)));
                    }
                }
                out
            }
            ItemKind::Via {
                center,
                padstack_idx,
                from_layer,
                to_layer,
            } => {
                let ps = &padstacks[*padstack_idx];
                let mut out = Vec::new();
                for l in *from_layer..=*to_layer {
                    let r = ps.radius_on(l).max(1);
                    out.push((l, IntOctagon::from_circle(center.x, center.y, r)));
                }
                out
            }
            ItemKind::Trace {
                layer,
                half_width,
                pts,
            } => {
                let mut out = Vec::with_capacity(pts.len().saturating_sub(1));
                for w in pts.windows(2) {
                    out.push((*layer, IntOctagon::from_segment(w[0], w[1], *half_width)));
                }
                out
            }
            ItemKind::ConductionArea { layer, shape, .. }
            | ItemKind::ObstacleArea { layer, shape, .. } => vec![(*layer, *shape)],
        }
    }
}

/// Entry mapped from OctTree `leaf_id`.
#[derive(Debug, Clone, Copy)]
pub enum LeafRef {
    Item { item_id: usize, shape_idx: usize },
    FreeSpaceRoom { room_id: usize },
}

#[derive(Clone)]
pub struct SearchTree {
    pub clearance_class: usize, // 0 = default uncompensated
    pub trace_half_width: i32,
    pub layer_to_slot: Vec<i32>,
    pub oct_tree: OctTree,
    pub leaf_refs: Vec<Option<LeafRef>>,
    pub free_ids: Vec<i32>,
    pub next_id: i32,
}

impl SearchTree {
    #[inline]
    pub fn node_slots(&self) -> usize {
        self.oct_tree.node_slots()
    }

    pub fn new(bounds: IntBox, layers: usize, clearance_class: usize, trace_half_width: i32) -> Self {
        let layer_to_slot: Vec<i32> = (0..layers).map(|l| l as i32).collect();
        Self::new_with_slots(bounds, layer_to_slot, layers, clearance_class, trace_half_width)
    }

    pub fn new_with_slots(
        bounds: IntBox,
        layer_to_slot: Vec<i32>,
        slot_count: usize,
        clearance_class: usize,
        trace_half_width: i32,
    ) -> Self {
        Self {
            clearance_class,
            trace_half_width,
            layer_to_slot,
            oct_tree: OctTree::new(
                bounds.lx,
                bounds.ly,
                bounds.rx,
                bounds.uy,
                slot_count,
                clearance_class != 0,
            ),
            leaf_refs: Vec::with_capacity(256),
            free_ids: Vec::with_capacity(64),
            next_id: 0,
        }
    }

    #[inline(always)]
    pub fn layer_slot(&self, layer: usize) -> i32 {
        self.layer_to_slot.get(layer).copied().unwrap_or(layer as i32)
    }

    pub fn alloc_id(&mut self, r: LeafRef) -> i32 {
        if let Some(id) = self.free_ids.pop() {
            self.leaf_refs[id as usize] = Some(r);
            id
        } else {
            let id = self.next_id;
            self.next_id += 1;
            self.leaf_refs.push(Some(r));
            id
        }
    }

    pub fn free_id(&mut self, id: i32) {
        if (id as usize) < self.leaf_refs.len() {
            self.leaf_refs[id as usize] = None;
            self.free_ids.push(id);
        }
    }

    pub fn insert_room(&mut self, room_id: usize, layer: usize, shape: IntOctagon) -> i32 {
        let slot = self.layer_slot(layer);
        let lid = self.alloc_id(LeafRef::FreeSpaceRoom { room_id });
        // obj_id > 0 for rooms (1 + room_id), obj_id < 0 for items
        self.oct_tree.insert_leaf(
            lid,
            shape,
            slot,
            0, // always obstacle for other rooms
            (room_id as i32) + 1,
            true,
            true,
            &[],
        );
        lid
    }

    pub fn remove_leaf(&mut self, lid: i32) {
        self.oct_tree.remove_leaf(lid);
        self.free_id(lid);
    }
}

#[derive(Clone)]
pub struct ClearanceMatrix {
    /// clearance[c1][c2] in internal board units (symmetric).
    pub matrix: Vec<Vec<i32>>,
    pub names: Vec<String>,
    pub default_clearance: i32,
    pub smd_smd_clearance: i32,
}

impl ClearanceMatrix {
    pub fn new(default_cl: i32, smd_smd: i32) -> Self {
        // Class 0 = null/zero, Class 1 = default
        Self {
            matrix: vec![vec![0, 0], vec![0, default_cl]],
            names: vec!["null".into(), "default".into()],
            default_clearance: default_cl,
            smd_smd_clearance: smd_smd,
        }
    }

    pub fn add_class(&mut self, name: String, clearance: i32) -> usize {
        if let Some(idx) = self.names.iter().position(|n| n == &name) {
            // Update if larger
            let n = self.matrix.len();
            for j in 1..n {
                let v = self.matrix[idx][j].max(clearance);
                self.matrix[idx][j] = v;
                self.matrix[j][idx] = v;
            }
            return idx;
        }
        let idx = self.names.len();
        self.names.push(name);
        for row in &mut self.matrix {
            row.push(0);
        }
        let mut new_row = vec![0; idx + 1];
        for (j, slot) in new_row.iter_mut().enumerate().skip(1) {
            let v = if j == idx {
                clearance
            } else {
                let other_self = self.matrix[j][j];
                clearance.max(other_self)
            };
            *slot = v;
            if j < idx {
                self.matrix[j][idx] = v;
            }
        }
        self.matrix.push(new_row);
        idx
    }

    #[inline(always)]
    pub fn value(&self, c1: usize, c2: usize) -> i32 {
        if c1 == 0 || c2 == 0 {
            return 0;
        }
        self.matrix
            .get(c1)
            .and_then(|r| r.get(c2))
            .copied()
            .unwrap_or(self.default_clearance)
    }

    pub fn max_value(&self) -> i32 {
        let mut m = self.default_clearance;
        for row in &self.matrix {
            for &v in row {
                if v > m {
                    m = v;
                }
            }
        }
        m
    }
}

/// The edges of the boundary polygon bucketed on a uniform grid. A margin test only looks at
/// the edges whose bounding box shares a cell with the query box, which are exactly the edges
/// the linear scan would not reject by its bounding-box test.
#[derive(Clone, Debug, Default)]
pub struct BoundaryGrid {
    lx: i64,
    ly: i64,
    cell: i64,
    nx: i64,
    ny: i64,
    /// Cell (cx, cy) holds `edges[starts[cy * nx + cx]..starts[cy * nx + cx + 1]]`; an edge is
    /// named by the index of its second vertex in `boundary_poly`.
    starts: Vec<u32>,
    edges: Vec<u32>,
    /// Row `r` (height `row_h`, from `ly` up) holds `row_edges[row_starts[r]..row_starts[r + 1]]`:
    /// the edges whose y range meets the row, in ascending order. A horizontal ray at height y
    /// can only cross edges of the row y lies in.
    row_h: i64,
    n_rows: i64,
    uy: i64,
    row_starts: Vec<u32>,
    row_edges: Vec<u32>,
}

impl BoundaryGrid {
    /// At most this many cells per query; a larger query box falls back to the linear scan.
    const MAX_QUERY_CELLS: i64 = 16;

    fn build(poly: &[IntPoint]) -> Self {
        let n = poly.len();
        if n < 3 {
            return Self::default();
        }
        let (mut lx, mut ly, mut rx, mut uy) = (i64::MAX, i64::MAX, i64::MIN, i64::MIN);
        for p in poly {
            lx = lx.min(p.x as i64);
            ly = ly.min(p.y as i64);
            rx = rx.max(p.x as i64);
            uy = uy.max(p.y as i64);
        }
        let cell = (((rx - lx).max(uy - ly) + 63) / 64).max(1);
        let row_h = ((uy - ly + 255) / 256).max(1);
        let mut g = BoundaryGrid {
            lx,
            ly,
            cell,
            nx: (rx - lx) / cell + 1,
            ny: (uy - ly) / cell + 1,
            starts: Vec::new(),
            edges: Vec::new(),
            row_h,
            n_rows: (uy - ly) / row_h + 1,
            uy,
            row_starts: Vec::new(),
            row_edges: Vec::new(),
        };
        {
            let row_of = |y: i32| (y as i64 - ly) / row_h;
            let edge_rows = |i: usize| {
                let (a, b) = (poly[if i == 0 { n - 1 } else { i - 1 }], poly[i]);
                (row_of(a.y.min(b.y)), row_of(a.y.max(b.y)))
            };
            let n_rows = g.n_rows as usize;
            let mut counts = vec![0u32; n_rows + 1];
            for i in 0..n {
                let (r0, r1) = edge_rows(i);
                for r in r0..=r1 {
                    counts[r as usize + 1] += 1;
                }
            }
            for r in 0..n_rows {
                counts[r + 1] += counts[r];
            }
            let mut fill = counts.clone();
            let mut row_edges = vec![0u32; counts[n_rows] as usize];
            for i in 0..n {
                let (r0, r1) = edge_rows(i);
                for r in r0..=r1 {
                    let slot = &mut fill[r as usize];
                    row_edges[*slot as usize] = i as u32;
                    *slot += 1;
                }
            }
            g.row_starts = counts;
            g.row_edges = row_edges;
        }
        let n_cells = (g.nx * g.ny) as usize;
        let edge_cells = |i: usize| {
            let (a, b) = (poly[if i == 0 { n - 1 } else { i - 1 }], poly[i]);
            g.cell_range(a.x.min(b.x), a.x.max(b.x), a.y.min(b.y), a.y.max(b.y))
        };
        let mut counts = vec![0u32; n_cells + 1];
        for i in 0..n {
            let (cx0, cx1, cy0, cy1) = edge_cells(i);
            for cy in cy0..=cy1 {
                for cx in cx0..=cx1 {
                    counts[(cy * g.nx + cx) as usize + 1] += 1;
                }
            }
        }
        for c in 0..n_cells {
            counts[c + 1] += counts[c];
        }
        let mut fill = counts.clone();
        let mut edges = vec![0u32; counts[n_cells] as usize];
        for i in 0..n {
            let (cx0, cx1, cy0, cy1) = edge_cells(i);
            for cy in cy0..=cy1 {
                for cx in cx0..=cx1 {
                    let slot = &mut fill[(cy * g.nx + cx) as usize];
                    edges[*slot as usize] = i as u32;
                    *slot += 1;
                }
            }
        }
        g.starts = counts;
        g.edges = edges;
        g
    }

    /// Inclusive cell range (cx0, cx1, cy0, cy1) of a box; coordinates outside the grid clamp
    /// to its border cells, for edges and queries alike.
    #[inline]
    fn cell_range(&self, min_x: i32, max_x: i32, min_y: i32, max_y: i32) -> (i64, i64, i64, i64) {
        let cx = |x: i32| ((x as i64 - self.lx).div_euclid(self.cell)).clamp(0, self.nx - 1);
        let cy = |y: i32| ((y as i64 - self.ly).div_euclid(self.cell)).clamp(0, self.ny - 1);
        (cx(min_x), cx(max_x), cy(min_y), cy(max_y))
    }

    /// The edges a horizontal ray at height `y` can cross (none outside the polygon's y range).
    #[inline]
    fn row_edges_at(&self, y: i32) -> &[u32] {
        let y = y as i64;
        if y < self.ly || y > self.uy {
            return &[];
        }
        let r = (((y - self.ly) / self.row_h).min(self.n_rows - 1)) as usize;
        &self.row_edges[self.row_starts[r] as usize..self.row_starts[r + 1] as usize]
    }

    #[inline]
    fn cell_edges(&self, cx: i64, cy: i64) -> &[u32] {
        let c = (cy * self.nx + cx) as usize;
        &self.edges[self.starts[c] as usize..self.starts[c + 1] as usize]
    }
}

#[derive(Clone)]
pub struct Board {
    pub design_name: String,
    pub host_cad: String,
    pub host_version: String,
    pub unit: String,
    pub resolution: f64, // board units per DSN unit (e.g. 10.0 for (resolution um 10))
    pub layers: Vec<Layer>,
    pub bounding_box: IntBox,
    pub outline_oct: IntOctagon,
    pub boundary_poly: Vec<IntPoint>,
    pub padstacks: Vec<Padstack>,
    pub default_via_padstack_idx: usize,
    pub clearance: ClearanceMatrix,
    pub net_classes: Vec<NetClass>,
    pub nets: Vec<Net>, // 1-indexed: nets[0] is dummy "no net"
    pub net_by_name: HashMap<String, i32>,
    pub placements: Vec<PlacementInfo>,
    pub items: Vec<Item>,
    /// The tracks that are arcs in the board file, by item id, and the middle of each. As items
    /// they are fixed polylines, close enough to the arc for clearances (see `kicad::CURVE`).
    pub curves: HashMap<usize, IntPoint>,
    /// The narrowest track the project allows, 0 when it does not say.
    pub min_track_width: i32,
    pub free_item_ids: Vec<usize>,
    pub reuse_item_ids: bool,
    pub default_trace_half_width: i32,
    pub boundary_clearance: i32,
    pub hole_clearance: i32,
    pub signal_pour_clearance: i32,
    /// Copper zones on signal layers and their fill settings (shared by every copy of the board).
    pub pour: std::sync::Arc<PourInfo>,
    /// Per item id: 1 + the piece of pour fill a conduction area stands for, 0 for none. The
    /// areas of one piece are one conductor, wherever they lie (see `pour::insert_view`).
    pub patch_group: Vec<u32>,
    pub default_tree: SearchTree,
    /// Compensated autoroute trees keyed by `(clearance_class, trace_half_width)`.
    /// Obstacles in tree `k` are enlarged by `clearance(cl_class, item.cl) + trace_hw + 1`,
    /// so every free-space expansion room in tree `k` is directly the valid centerline region
    /// for traces of half-width `trace_hw`!
    pub autoroute_trees: Vec<SearchTree>,
    pub autoroute_tree_map: HashMap<(usize, i32), usize>,
    pub attach_smd_allowed: bool,
    pub via_padstack_indices: Vec<usize>,
    /// Per-net item index + connectivity cache (pure bookkeeping, see `netidx.rs`).
    pub idx: NetIndex,
    /// Grid over `boundary_poly` for the margin tests, built at the first one (shared across clones).
    pub boundary_grid: std::sync::Arc<std::sync::OnceLock<BoundaryGrid>>,
}

impl Board {
    pub fn layer_count(&self) -> usize {
        self.layers.len()
    }

    pub fn signal_layers(&self) -> Vec<usize> {
        self.layers
            .iter()
            .enumerate()
            .filter(|(_, l)| l.is_signal)
            .map(|(i, _)| i)
            .collect()
    }

    #[inline]
    pub fn has_non_rect_boundary(&self) -> bool {
        self.boundary_poly.len() >= 5
    }

    /// Ray-casting point-in-polygon test against the exact DSN `(boundary ...)` polygon.
    pub fn point_inside_boundary(&self, p: IntPoint) -> bool {
        let n = self.boundary_poly.len();
        if n < 3 {
            return p.x >= self.bounding_box.lx
                && p.x <= self.bounding_box.rx
                && p.y >= self.bounding_box.ly
                && p.y <= self.bounding_box.uy;
        }
        let px = p.x as f64;
        let py = p.y as f64;
        let mut inside = false;
        // Only an edge with one end above the ray and one at or below it flips the parity, and
        // every such edge lies in the ray's row: the result is that of the scan over all edges.
        let g = self.boundary_grid.get_or_init(|| BoundaryGrid::build(&self.boundary_poly));
        for &i in g.row_edges_at(p.y) {
            let i = i as usize;
            let a = self.boundary_poly[i];
            let b = self.boundary_poly[if i == 0 { n - 1 } else { i - 1 }];
            let ax = a.x as f64;
            let ay = a.y as f64;
            let bx = b.x as f64;
            let by = b.y as f64;
            if ((ay > py) != (by > py)) && (px < (bx - ax) * (py - ay) / (by - ay) + ax) {
                inside = !inside;
            }
        }
        inside
    }

    /// Fast exact check: returns `true` iff segment `(a, b)` comes strictly closer than `margin`
    /// to any edge of `boundary_poly` (integer AABB rejection + early exit).
    #[inline]
    pub fn seg_violates_boundary_margin(&self, a: IntPoint, b: IntPoint, margin: i32) -> bool {
        let n = self.boundary_poly.len();
        if n < 3 {
            return self.point_violates_boundary_margin(a, margin)
                || self.point_violates_boundary_margin(b, margin);
        }
        let min_x = a.x.min(b.x) - margin;
        let max_x = a.x.max(b.x) + margin;
        let min_y = a.y.min(b.y) - margin;
        let max_y = a.y.max(b.y) + margin;
        let fa = a.to_float();
        let fb = b.to_float();
        let m2 = (margin as f64) * (margin as f64);
        let hits = |prev: IntPoint, cur: IntPoint| {
            prev.x.max(cur.x) >= min_x
                && prev.x.min(cur.x) <= max_x
                && prev.y.max(cur.y) >= min_y
                && prev.y.min(cur.y) <= max_y
                && seg_seg_dist_sq(fa, fb, prev.to_float(), cur.to_float()) < m2
        };
        let g = self.boundary_grid.get_or_init(|| BoundaryGrid::build(&self.boundary_poly));
        let (cx0, cx1, cy0, cy1) = g.cell_range(min_x, max_x, min_y, max_y);
        if (cx1 - cx0 + 1) * (cy1 - cy0 + 1) <= BoundaryGrid::MAX_QUERY_CELLS {
            for cy in cy0..=cy1 {
                for cx in cx0..=cx1 {
                    for &ei in g.cell_edges(cx, cy) {
                        let ei = ei as usize;
                        if hits(self.boundary_poly[if ei == 0 { n - 1 } else { ei - 1 }], self.boundary_poly[ei]) {
                            return true;
                        }
                    }
                }
            }
            return false;
        }
        let mut prev = self.boundary_poly[n - 1];
        for &cur in &self.boundary_poly {
            if hits(prev, cur) {
                return true;
            }
            prev = cur;
        }
        false
    }

    /// Fast exact check: returns `true` iff point `p` comes strictly closer than `margin`
    /// to any edge of `boundary_poly` (integer AABB rejection + early exit).
    #[inline]
    pub fn point_violates_boundary_margin(&self, p: IntPoint, margin: i32) -> bool {
        let n = self.boundary_poly.len();
        if n < 3 {
            let dx = (p.x - self.bounding_box.lx).min(self.bounding_box.rx - p.x).max(0);
            let dy = (p.y - self.bounding_box.ly).min(self.bounding_box.uy - p.y).max(0);
            return dx.min(dy) < margin;
        }
        let min_x = p.x - margin;
        let max_x = p.x + margin;
        let min_y = p.y - margin;
        let max_y = p.y + margin;
        let fp = p.to_float();
        let m2 = (margin as f64) * (margin as f64);
        let hits = |prev: IntPoint, cur: IntPoint| {
            prev.x.max(cur.x) >= min_x
                && prev.x.min(cur.x) <= max_x
                && prev.y.max(cur.y) >= min_y
                && prev.y.min(cur.y) <= max_y
                && point_seg_dist_sq(fp, prev.to_float(), cur.to_float()) < m2
        };
        let g = self.boundary_grid.get_or_init(|| BoundaryGrid::build(&self.boundary_poly));
        let (cx0, cx1, cy0, cy1) = g.cell_range(min_x, max_x, min_y, max_y);
        if (cx1 - cx0 + 1) * (cy1 - cy0 + 1) <= BoundaryGrid::MAX_QUERY_CELLS {
            for cy in cy0..=cy1 {
                for cx in cx0..=cx1 {
                    for &ei in g.cell_edges(cx, cy) {
                        let ei = ei as usize;
                        if hits(self.boundary_poly[if ei == 0 { n - 1 } else { ei - 1 }], self.boundary_poly[ei]) {
                            return true;
                        }
                    }
                }
            }
            return false;
        }
        let mut prev = self.boundary_poly[n - 1];
        for &cur in &self.boundary_poly {
            if hits(prev, cur) {
                return true;
            }
            prev = cur;
        }
        false
    }

    /// Exact squared Euclidean distance from segment `(a, b)` to the nearest edge of the PCB outline.
    pub fn seg_dist_sq_to_boundary(&self, a: IntPoint, b: IntPoint) -> f64 {
        let n = self.boundary_poly.len();
        if n < 3 {
            return self.point_dist_sq_to_boundary(a).min(self.point_dist_sq_to_boundary(b));
        }
        let fa = a.to_float();
        let fb = b.to_float();
        let mut best = f64::MAX;
        for i in 0..n {
            let p0 = self.boundary_poly[i].to_float();
            let p1 = self.boundary_poly[(i + 1) % n].to_float();
            let d2 = seg_seg_dist_sq(fa, fb, p0, p1);
            if d2 < best {
                best = d2;
                if best == 0.0 {
                    return 0.0;
                }
            }
        }
        best
    }

    /// Exact squared Euclidean distance from point `p` to the nearest edge of the PCB outline.
    pub fn point_dist_sq_to_boundary(&self, p: IntPoint) -> f64 {
        let n = self.boundary_poly.len();
        let fp = p.to_float();
        if n >= 3 {
            let mut best = f64::MAX;
            for i in 0..n {
                let a = self.boundary_poly[i].to_float();
                let b = self.boundary_poly[(i + 1) % n].to_float();
                let d2 = point_seg_dist_sq(fp, a, b);
                if d2 < best {
                    best = d2;
                }
            }
            best
        } else {
            let dx = (p.x - self.bounding_box.lx)
                .min(self.bounding_box.rx - p.x)
                .max(0) as f64;
            let dy = (p.y - self.bounding_box.ly)
                .min(self.bounding_box.uy - p.y)
                .max(0) as f64;
            let d = dx.min(dy);
            d * d
        }
    }

    pub fn trace_half_width_for_net(&self, net_no: i32) -> i32 {
        if let Some(net) = self.nets.get(net_no as usize) {
            if let Some(nc) = self.net_classes.get(net.class_idx) {
                if nc.trace_half_width > 0 {
                    return nc.trace_half_width;
                }
            }
        }
        self.default_trace_half_width
    }

    pub fn clearance_class_for_net(&self, net_no: i32) -> usize {
        if let Some(net) = self.nets.get(net_no as usize) {
            if let Some(nc) = self.net_classes.get(net.class_idx) {
                return nc.clearance_class;
            }
        }
        1
    }

    pub fn via_padstack_for_net(&self, net_no: i32) -> usize {
        if let Some(net) = self.nets.get(net_no as usize) {
            if let Some(nc) = self.net_classes.get(net.class_idx) {
                if nc.via_padstack_idx < self.padstacks.len() {
                    return nc.via_padstack_idx;
                }
            }
        }
        self.default_via_padstack_idx
    }

    /// Alive items of `net_no` in ascending id order (same order as a scan over `self.items`).
    #[inline]
    pub fn net_items(&self, net_no: i32) -> impl Iterator<Item = &Item> + '_ {
        self.idx.items_of(net_no).iter().map(move |&id| &self.items[id as usize])
    }

    /// Ids of the alive items of `net_no`, ascending (a snapshot: safe to remove items while iterating).
    #[inline]
    pub fn net_item_ids(&self, net_no: i32) -> Vec<usize> {
        self.idx.items_of(net_no).iter().map(|&id| id as usize).collect()
    }

    pub fn clear_autoroute_trees(&mut self) {
        if self.autoroute_trees.is_empty() {
            return;
        }
        self.autoroute_trees.clear();
        self.autoroute_tree_map.clear();
        for it in &mut self.items {
            if it.leaf_ids.len() > 1 {
                it.leaf_ids.truncate(1);
            }
        }
    }

    pub fn ensure_autoroute_tree(&mut self, cl_class: usize, trace_hw: i32) -> usize {
        if let Some(&tidx) = self.autoroute_tree_map.get(&(cl_class, trace_hw)) {
            return tidx;
        }
        let tidx = self.autoroute_trees.len();
        let mut layer_to_slot = Vec::with_capacity(self.layers.len());
        let mut sig_count = 0usize;
        for l in &self.layers {
            if l.is_signal {
                layer_to_slot.push(sig_count as i32);
                sig_count += 1;
            } else {
                layer_to_slot.push(-1);
            }
        }
        let mut tree = SearchTree::new_with_slots(
            self.bounding_box,
            layer_to_slot,
            sig_count.max(1),
            cl_class,
            trace_hw,
        );
        for idx in 0..self.items.len() {
            if !self.items[idx].alive {
                continue;
            }
            let shapes = self.items[idx].uncompensated_shapes(&self.padstacks);
            let item_cl = self.items[idx].clearance_class;
            let net_no = self.items[idx].net_no;
            let comp = self.clearance.value(cl_class, item_cl) + trace_hw + 3;
            let (obs_mode, dyn_is_obs) = match &self.items[idx].kind {
                ItemKind::ConductionArea { is_obstacle, .. } => {
                    if *is_obstacle {
                        if net_no > 0 { (net_no, true) } else { (0, true) }
                    } else {
                        (-1, false)
                    }
                }
                ItemKind::ObstacleArea {
                    is_trace_keepout, ..
                } => {
                    if *is_trace_keepout {
                        (0, true)
                    } else {
                        (-1, false)
                    }
                }
                _ => {
                    if net_no > 0 { (net_no, true) } else { (0, true) }
                }
            };
            let mut lids = Vec::with_capacity(shapes.len());
            for (sidx, (layer, oct)) in shapes.into_iter().enumerate() {
                let slot = tree.layer_slot(layer);
                if slot < 0 {
                    continue;
                }
                let comp_oct = if comp > 0 && obs_mode != -1 {
                    oct.enlarge_ceil(comp)
                } else {
                    oct
                };
                let lid = tree.alloc_id(LeafRef::Item {
                    item_id: idx,
                    shape_idx: sidx,
                });
                tree.oct_tree.insert_leaf(
                    lid,
                    comp_oct,
                    slot,
                    obs_mode,
                    -((idx as i32) + 1),
                    false,
                    dyn_is_obs,
                    &[],
                );
                lids.push(lid);
            }
            while self.items[idx].leaf_ids.len() <= tidx + 1 {
                self.items[idx].leaf_ids.push(Vec::new());
            }
            self.items[idx].leaf_ids[tidx + 1] = lids;
        }
        self.autoroute_trees.push(tree);
        self.autoroute_tree_map.insert((cl_class, trace_hw), tidx);
        tidx
    }

    pub fn insert_item(&mut self, mut item: Item) -> usize {
        let reuse_idx = if self.reuse_item_ids {
            self.free_item_ids.pop()
        } else {
            None
        };
        let idx = reuse_idx.unwrap_or(self.items.len());
        item.id = idx;
        item.alive = true;
        let shapes = item.uncompensated_shapes(&self.padstacks);
        let item_cl = item.clearance_class;
        let net_no = item.net_no;
        let (obs_mode, dyn_is_obs) = match &item.kind {
            ItemKind::ConductionArea { is_obstacle, .. } => {
                if *is_obstacle {
                    if net_no > 0 { (net_no, true) } else { (0, true) }
                } else {
                    (-1, false)
                }
            }
            ItemKind::ObstacleArea {
                is_trace_keepout, ..
            } => {
                if *is_trace_keepout {
                    (0, true)
                } else {
                    (-1, false)
                }
            }
            _ => {
                if net_no > 0 { (net_no, true) } else { (0, true) }
            }
        };

        // Insert into default_tree (index 0)
        let mut def_lids = Vec::with_capacity(shapes.len());
        for (sidx, &(layer, oct)) in shapes.iter().enumerate() {
            let lid = self.default_tree.alloc_id(LeafRef::Item {
                item_id: idx,
                shape_idx: sidx,
            });
            self.default_tree.oct_tree.insert_leaf(
                lid,
                oct,
                layer as i32,
                obs_mode,
                -((idx as i32) + 1),
                false,
                dyn_is_obs,
                &[],
            );
            def_lids.push(lid);
        }
        item.leaf_ids = vec![def_lids];

        // Insert into any existing compensated autoroute trees
        for tidx in 0..self.autoroute_trees.len() {
            let cl = self.autoroute_trees[tidx].clearance_class;
            let hw = self.autoroute_trees[tidx].trace_half_width;
            let comp = self.clearance.value(cl, item_cl) + hw + 3;
            let tree = &mut self.autoroute_trees[tidx];
            let mut lids = Vec::with_capacity(shapes.len());
            for (sidx, &(layer, oct)) in shapes.iter().enumerate() {
                let slot = tree.layer_slot(layer);
                if slot < 0 {
                    continue;
                }
                let comp_oct = if comp > 0 && obs_mode != -1 {
                    oct.enlarge_ceil(comp)
                } else {
                    oct
                };
                let lid = tree.alloc_id(LeafRef::Item {
                    item_id: idx,
                    shape_idx: sidx,
                });
                tree.oct_tree.insert_leaf(
                    lid,
                    comp_oct,
                    slot,
                    obs_mode,
                    -((idx as i32) + 1),
                    false,
                    dyn_is_obs,
                    &[],
                );
                lids.push(lid);
            }
            item.leaf_ids.push(lids);
        }

        if let Some(ri) = reuse_idx {
            self.items[ri] = item;
        } else {
            self.items.push(item);
        }
        self.idx.on_insert(net_no, idx);
        idx
    }

    pub fn remove_item(&mut self, item_id: usize) {
        if !self.items[item_id].alive {
            return;
        }
        self.items[item_id].alive = false;
        self.idx.on_remove(self.items[item_id].net_no, item_id);
        let all_lids = std::mem::take(&mut self.items[item_id].leaf_ids);
        if let ItemKind::Trace { pts, .. } = &mut self.items[item_id].kind {
            *pts = Vec::new();
        }
        if let Some(def_lids) = all_lids.first() {
            for &lid in def_lids {
                self.default_tree.remove_leaf(lid);
            }
        }
        for (i, lids) in all_lids.iter().enumerate().skip(1) {
            let tidx = i - 1;
            if lids.is_empty() || tidx >= self.autoroute_trees.len() {
                continue;
            }
            let tree = &mut self.autoroute_trees[tidx];
            for &lid in lids {
                tree.remove_leaf(lid);
            }
        }
        self.free_item_ids.push(item_id);
    }

    /// Compute centroid of all pins belonging to each component reference designator.
    pub fn component_centroids(&self) -> HashMap<String, FloatPoint> {
        let mut accum: HashMap<String, (f64, f64, usize)> = HashMap::new();
        for it in &self.items {
            if !it.alive {
                continue;
            }
            if let ItemKind::Pin { comp_ref, center, .. } = &it.kind {
                let e = accum.entry(comp_ref.clone()).or_insert((0.0, 0.0, 0));
                e.0 += center.x as f64;
                e.1 += center.y as f64;
                e.2 += 1;
            }
        }
        accum
            .into_iter()
            .map(|(k, (sx, sy, n))| {
                let inv = 1.0 / (n.max(1) as f64);
                (k, FloatPoint::new(sx * inv, sy * inv))
            })
            .collect()
    }

    /// Check if segment `a -> b` on `layer` is clear or blocked ONLY by rippable unfixed items.
    /// Returns `None` if blocked by board boundary, pin, fixed trace/via, or keepout.
    /// Returns `Some(blockers)` (possibly empty) if only unfixed foreign traces/vias block it.
    #[allow(clippy::too_many_arguments)]
    pub fn find_trace_segment_blockers(
        &mut self,
        a: IntPoint,
        b: IntPoint,
        half_width: i32,
        layer: usize,
        net_no: i32,
        cl_class: usize,
        ignore_items: &HashSet<usize>,
        scratch: &mut Vec<i32>,
    ) -> Option<Vec<usize>> {
        let margin = half_width + self.boundary_clearance;
        if a.x - margin < self.bounding_box.lx
            || a.x + margin > self.bounding_box.rx
            || a.y - margin < self.bounding_box.ly
            || a.y + margin > self.bounding_box.uy
            || b.x - margin < self.bounding_box.lx
            || b.x + margin > self.bounding_box.rx
            || b.y - margin < self.bounding_box.ly
            || b.y + margin > self.bounding_box.uy
        {
            return None;
        }
        let max_cl = self.clearance.max_value();
        let query = IntOctagon::from_segment(a, b, half_width + max_cl + 2);
        self.default_tree.oct_tree.overlaps(query, layer as i32, scratch);

        let fa = a.to_float();
        let fb = b.to_float();
        let mut blockers: Vec<usize> = Vec::new();

        for &lid in scratch.iter() {
            let Some(LeafRef::Item { item_id, shape_idx }) = self.default_tree.leaf_refs[lid as usize] else {
                continue;
            };
            if ignore_items.contains(&item_id) {
                continue;
            }
            let item = &self.items[item_id];
            if !item.alive {
                continue;
            }
            if item.net_no == net_no && net_no > 0 {
                continue;
            }
            match &item.kind {
                ItemKind::ConductionArea { is_obstacle, .. } if !*is_obstacle => continue,
                ItemKind::ObstacleArea { is_trace_keepout, .. } if !*is_trace_keepout => continue,
                _ => {}
            }
            let req_cl = self.clearance.value(cl_class, item.clearance_class);
            let min_dist = (half_width + req_cl) as f64 + 0.5;
            let min_dist_sq = min_dist * min_dist;

            let hit = match &item.kind {
                ItemKind::Pin { center, shapes, .. } => {
                    if let Some(Some(ps)) = shapes.get(layer) {
                        ps.exact_dist_sq_to_seg(*center, fa, fb) < min_dist_sq
                    } else {
                        false
                    }
                }
                ItemKind::Via {
                    center,
                    padstack_idx,
                    from_layer,
                    to_layer,
                } => {
                    if layer >= *from_layer && layer <= *to_layer {
                        let vr = self.padstacks[*padstack_idx].radius_on(layer) as f64;
                        let req = min_dist + vr;
                        crate::geom::point_seg_dist_sq(center.to_float(), fa, fb) < req * req
                    } else {
                        false
                    }
                }
                ItemKind::Trace {
                    layer: tl,
                    half_width: thw,
                    pts,
                } => {
                    if *tl == layer && shape_idx + 1 < pts.len() {
                        let req = min_dist + (*thw as f64);
                        seg_seg_dist_sq(
                            fa,
                            fb,
                            pts[shape_idx].to_float(),
                            pts[shape_idx + 1].to_float(),
                        ) < req * req
                    } else {
                        false
                    }
                }
                ItemKind::ConductionArea { shape, .. } | ItemKind::ObstacleArea { shape, .. } => {
                    seg_oct_dist_sq(fa, fb, *shape) < min_dist_sq
                }
            };
            if hit {
                if item.is_routable() {
                    if !blockers.contains(&item_id) {
                        blockers.push(item_id);
                    }
                } else {
                    return None;
                }
            }
        }
        Some(blockers)
    }

    /// Exact DRC-safe clearance check for a candidate trace segment (a -> b) of `half_width` on `layer`.
    /// Returns true iff the segment stays inside the board outline and respects exact Euclidean clearance
    /// to every foreign item and keepout on `layer`.
    #[allow(clippy::too_many_arguments)]
    pub fn check_trace_segment_clear(
        &mut self,
        a: IntPoint,
        b: IntPoint,
        half_width: i32,
        layer: usize,
        net_no: i32,
        cl_class: usize,
        ignore_items: &HashSet<usize>,
        scratch: &mut Vec<i32>,
    ) -> bool {
        // Must stay inside board outline with half_width + boundary_clearance margin
        let margin = half_width + self.boundary_clearance;
        if a.x - margin < self.bounding_box.lx
            || a.x + margin > self.bounding_box.rx
            || a.y - margin < self.bounding_box.ly
            || a.y + margin > self.bounding_box.uy
            || b.x - margin < self.bounding_box.lx
            || b.x + margin > self.bounding_box.rx
            || b.y - margin < self.bounding_box.ly
            || b.y + margin > self.bounding_box.uy
        {
            return false;
        }
        if self.has_non_rect_boundary() {
            let mid = IntPoint::new(((a.x as i64 + b.x as i64) / 2) as i32, ((a.y as i64 + b.y as i64) / 2) as i32);
            if !self.point_inside_boundary(mid) {
                return false;
            }
            if self.boundary_clearance > 0 {
                if self.seg_violates_boundary_margin(a, b, margin) {
                    return false;
                }
            } else if self.seg_violates_boundary_margin(a, b, 1) {
                // Without an edge clearance (a DSN that gives none) the centre line must still
                // stay on the board: a segment whose midpoint is inside can cut across a concave
                // corner of the outline, and pull-tight took such a shortcut on stickhub.
                return false;
            }
        }
        let max_cl = self.clearance.max_value();
        let query = IntOctagon::from_segment(a, b, half_width + max_cl + 2);
        self.default_tree.oct_tree.overlaps(query, layer as i32, scratch);

        let fa = a.to_float();
        let fb = b.to_float();

        for &lid in scratch.iter() {
            let Some(LeafRef::Item { item_id, shape_idx }) = self.default_tree.leaf_refs[lid as usize] else {
                continue;
            };
            if ignore_items.contains(&item_id) {
                continue;
            }
            let item = &self.items[item_id];
            if !item.alive {
                continue;
            }
            if item.net_no == net_no && net_no > 0 {
                continue;
            }
            match &item.kind {
                ItemKind::ConductionArea { is_obstacle, .. } if !*is_obstacle => continue,
                ItemKind::ObstacleArea { is_trace_keepout, .. } if !*is_trace_keepout => continue,
                _ => {}
            }
            let req_cl = self.clearance.value(cl_class, item.clearance_class);
            // Add tiny +0.5 safety margin (0.05 um at res=10) strictly above required clearance
            let min_dist = (half_width + req_cl) as f64 + 0.5;
            let min_dist_sq = min_dist * min_dist;

            match &item.kind {
                ItemKind::Pin { center, shapes, .. } => {
                    if let Some(Some(ps)) = shapes.get(layer) {
                        if ps.exact_dist_sq_to_seg(*center, fa, fb) < min_dist_sq {
                            return false;
                        }
                    }
                }
                ItemKind::Via {
                    center,
                    padstack_idx,
                    from_layer,
                    to_layer,
                } => {
                    if layer >= *from_layer && layer <= *to_layer {
                        let vr = self.padstacks[*padstack_idx].radius_on(layer) as f64;
                        let req = min_dist + vr;
                        let d2 = crate::geom::point_seg_dist_sq(center.to_float(), fa, fb);
                        if d2 < req * req {
                            return false;
                        }
                    }
                }
                ItemKind::Trace {
                    layer: tl,
                    half_width: thw,
                    pts,
                } => {
                    if *tl == layer && shape_idx + 1 < pts.len() {
                        let req = min_dist + (*thw as f64);
                        let d2 = seg_seg_dist_sq(
                            fa,
                            fb,
                            pts[shape_idx].to_float(),
                            pts[shape_idx + 1].to_float(),
                        );
                        if d2 < req * req {
                            return false;
                        }
                    }
                }
                ItemKind::ConductionArea { shape, .. } | ItemKind::ObstacleArea { shape, .. } => {
                    if seg_oct_dist_sq(fa, fb, *shape) < min_dist_sq {
                        return false;
                    }
                }
            }
        }
        true
    }

    /// Exact DRC-safe clearance check for a candidate via at `center` using `padstack_idx`.
    pub fn check_via_clear(
        &mut self,
        center: IntPoint,
        padstack_idx: usize,
        net_no: i32,
        cl_class: usize,
        ignore_items: &HashSet<usize>,
        scratch: &mut Vec<i32>,
    ) -> bool {
        let from_l = self.padstacks[padstack_idx].from_layer();
        let to_l = self.padstacks[padstack_idx].to_layer();
        let max_cl = self.clearance.max_value();
        let fc = center.to_float();

        for l in from_l..=to_l {
            let vr = self.padstacks[padstack_idx].radius_on(l);
            let margin = vr + self.boundary_clearance;
            if center.x - margin < self.bounding_box.lx
                || center.x + margin > self.bounding_box.rx
                || center.y - margin < self.bounding_box.ly
                || center.y + margin > self.bounding_box.uy
            {
                return false;
            }
            if self.has_non_rect_boundary() {
                if !self.point_inside_boundary(center) {
                    return false;
                }
                if self.boundary_clearance > 0
                    && self.point_violates_boundary_margin(center, margin)
                {
                    return false;
                }
            }
            let query = IntOctagon::from_circle(center.x, center.y, vr + max_cl + 2);
            self.default_tree.oct_tree.overlaps(query, l as i32, scratch);

            for &lid in scratch.iter() {
                let Some(LeafRef::Item { item_id, shape_idx }) = self.default_tree.leaf_refs[lid as usize] else {
                    continue;
                };
                if ignore_items.contains(&item_id) {
                    continue;
                }
                let item = &self.items[item_id];
                if !item.alive {
                    continue;
                }
                let attach_smd_ok = self.attach_smd_allowed && self.padstacks[padstack_idx].attach_allowed;
                let v_drill_r = self.padstacks[padstack_idx].drill_radius;
                if self.hole_clearance > 0 && v_drill_r > 0 {
                    if let ItemKind::Pin { center: pc, drill_radius: pdr, .. } = &item.kind {
                        if *pdr > 0 {
                            let req_h = (v_drill_r + *pdr + self.hole_clearance) as f64 + 1.0;
                            if fc.dist_sq(pc.to_float()) < req_h * req_h {
                                return false;
                            }
                        }
                    }
                }
                if item.net_no == net_no && net_no > 0 {
                    // Prevent KiCad hole_to_hole DRC violations between two nearby same-net vias!
                    if let ItemKind::Via { center: vc, padstack_idx: vps, .. } = &item.kind {
                        if *vc != center {
                            let ovr = self.padstacks[*vps].radius_on(l) as f64;
                            let req = (vr as f64) + ovr + (self.clearance.default_clearance as f64);
                            if fc.dist_sq(vc.to_float()) < req * req {
                                return false;
                            }
                        }
                        continue;
                    }
                    // Specctra (attach off) / (via_at_smd off): forbid via-in-pad & enforce solder-mask
                    // clearance even against same-net SMD pads (matches Freerouting 1.9.0).
                    let is_same_net_smd = matches!(item.kind, ItemKind::Pin { is_smd: true, .. });
                    if attach_smd_ok || !is_same_net_smd {
                        continue;
                    }
                }
                match &item.kind {
                    ItemKind::ConductionArea { is_obstacle, .. } if !*is_obstacle => continue,
                    ItemKind::ObstacleArea { is_via_keepout, is_trace_keepout, .. }
                        if !*is_via_keepout && !*is_trace_keepout => continue,
                    _ => {}
                }
                let req_cl = self.clearance.value(cl_class, item.clearance_class);
                let min_dist = (vr + req_cl) as f64 + 0.5;
                let min_dist_sq = min_dist * min_dist;

                match &item.kind {
                    ItemKind::Pin { center: pc, shapes, .. } => {
                        if let Some(Some(ps)) = shapes.get(l) {
                            if ps.exact_dist_sq_to_seg(*pc, fc, fc) < min_dist_sq {
                                return false;
                            }
                        }
                    }
                    ItemKind::Via {
                        center: vc,
                        padstack_idx: vps,
                        from_layer,
                        to_layer,
                    } => {
                        if l >= *from_layer && l <= *to_layer {
                            let ovr = self.padstacks[*vps].radius_on(l) as f64;
                            let req = min_dist + ovr;
                            if fc.dist_sq(vc.to_float()) < req * req {
                                return false;
                            }
                        }
                    }
                    ItemKind::Trace {
                        layer: tl,
                        half_width: thw,
                        pts,
                    } => {
                        if *tl == l && shape_idx + 1 < pts.len() {
                            let req = min_dist + (*thw as f64);
                            let d2 = crate::geom::point_seg_dist_sq(
                                fc,
                                pts[shape_idx].to_float(),
                                pts[shape_idx + 1].to_float(),
                            );
                            if d2 < req * req {
                                return false;
                            }
                        }
                    }
                    ItemKind::ConductionArea { shape, .. } | ItemKind::ObstacleArea { shape, .. } => {
                        if seg_oct_dist_sq(fc, fc, *shape) < min_dist_sq {
                            return false;
                        }
                    }
                }
            }
        }
        true
    }

    /// Find all unfixed, routable items blocking a candidate via at `center`.
    /// Returns `None` if blocked by board edge, a fixed item (pin/keepout/protected), or a same-net via.
    pub fn find_via_blockers(
        &mut self,
        center: IntPoint,
        padstack_idx: usize,
        net_no: i32,
        cl_class: usize,
        ignore_items: &HashSet<usize>,
        scratch: &mut Vec<i32>,
    ) -> Option<Vec<usize>> {
        let from_l = self.padstacks[padstack_idx].from_layer();
        let to_l = self.padstacks[padstack_idx].to_layer();
        let max_cl = self.clearance.max_value();
        let fc = center.to_float();
        let mut blockers: Vec<usize> = Vec::new();

        for l in from_l..=to_l {
            let vr = self.padstacks[padstack_idx].radius_on(l);
            let margin = vr + self.boundary_clearance;
            if center.x - margin < self.bounding_box.lx
                || center.x + margin > self.bounding_box.rx
                || center.y - margin < self.bounding_box.ly
                || center.y + margin > self.bounding_box.uy
            {
                return None;
            }
            if self.has_non_rect_boundary() {
                if !self.point_inside_boundary(center) {
                    return None;
                }
                if self.boundary_clearance > 0
                    && self.point_violates_boundary_margin(center, margin)
                {
                    return None;
                }
            }
            let query = IntOctagon::from_circle(center.x, center.y, vr + max_cl + 2);
            self.default_tree.oct_tree.overlaps(query, l as i32, scratch);

            for &lid in scratch.iter() {
                let Some(LeafRef::Item { item_id, shape_idx }) = self.default_tree.leaf_refs[lid as usize] else {
                    continue;
                };
                if ignore_items.contains(&item_id) {
                    continue;
                }
                let item = &self.items[item_id];
                if !item.alive {
                    continue;
                }
                let attach_smd_ok = self.attach_smd_allowed && self.padstacks[padstack_idx].attach_allowed;
                let v_drill_r = self.padstacks[padstack_idx].drill_radius;
                if self.hole_clearance > 0 && v_drill_r > 0 {
                    if let ItemKind::Pin { center: pc, drill_radius: pdr, .. } = &item.kind {
                        if *pdr > 0 {
                            let req_h = (v_drill_r + *pdr + self.hole_clearance) as f64 + 1.0;
                            if fc.dist_sq(pc.to_float()) < req_h * req_h {
                                return None;
                            }
                        }
                    }
                }
                if item.net_no == net_no && net_no > 0 {
                    if let ItemKind::Via { center: vc, padstack_idx: vps, .. } = &item.kind {
                        if *vc != center {
                            let ovr = self.padstacks[*vps].radius_on(l) as f64;
                            let req = (vr as f64) + ovr + (self.clearance.default_clearance as f64);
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
                    ItemKind::ObstacleArea { is_via_keepout, is_trace_keepout, .. }
                        if !*is_via_keepout && !*is_trace_keepout => continue,
                    _ => {}
                }
                let req_cl = self.clearance.value(cl_class, item.clearance_class);
                let min_dist = (vr + req_cl) as f64 + 0.5;
                let min_dist_sq = min_dist * min_dist;

                let hit = match &item.kind {
                    ItemKind::Pin { center: pc, shapes, .. } => {
                        shapes.get(l).and_then(|s| s.as_ref()).is_some_and(|ps| {
                            ps.exact_dist_sq_to_seg(*pc, fc, fc) < min_dist_sq
                        })
                    }
                    ItemKind::Via { center: vc, padstack_idx: vps, from_layer, to_layer } => {
                        if l >= *from_layer && l <= *to_layer {
                            let ovr = self.padstacks[*vps].radius_on(l) as f64;
                            let req = min_dist + ovr;
                            fc.dist_sq(vc.to_float()) < req * req
                        } else {
                            false
                        }
                    }
                    ItemKind::Trace { layer: tl, half_width: thw, pts } => {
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
                        seg_oct_dist_sq(fc, fc, *shape) < min_dist_sq
                    }
                };
                if hit {
                    if !item.is_routable() {
                        return None;
                    }
                    if !blockers.contains(&item_id) {
                        blockers.push(item_id);
                    }
                }
            }
        }
        Some(blockers)
    }

    /// Computes connected components of all connectable items on `net_no`.
    /// Returns list of components (each is a Vec of item IDs).
    pub fn net_components(&self, net_no: i32) -> Vec<Vec<usize>> {
        if let Some(c) = self.idx.cached_comps(net_no) {
            return c;
        }
        let comps = self.net_components_uncached(net_no);
        self.idx.store(net_no, &comps, self.count_pin_comps(&comps));
        comps
    }

    /// Components (of a `net_components` result) that hold at least one Pin or ConductionArea.
    fn count_pin_comps(&self, comps: &[Vec<usize>]) -> u32 {
        comps
            .iter()
            .filter(|c| {
                c.iter().any(|&id| {
                    matches!(
                        self.items[id].kind,
                        ItemKind::Pin { .. } | ItemKind::ConductionArea { .. }
                    )
                })
            })
            .count() as u32
    }

    fn net_components_uncached(&self, net_no: i32) -> Vec<Vec<usize>> {
        // Alive items of the net in ascending id order (identical to a scan over `self.items`).
        let net_items: Vec<usize> = self
            .idx
            .items_of(net_no)
            .iter()
            .map(|&id| id as usize)
            .filter(|&id| self.items[id].is_connectable())
            .collect();
        let n = net_items.len();
        if n == 0 {
            return Vec::new();
        }
        let mut parent: Vec<usize> = (0..n).collect();
        fn find(p: &mut [usize], mut x: usize) -> usize {
            while p[x] != x {
                p[x] = p[p[x]];
                x = p[x];
            }
            x
        }
        fn union(p: &mut [usize], a: usize, b: usize) {
            let ra = find(p, a);
            let rb = find(p, b);
            if ra != rb {
                p[ra] = rb;
            }
        }

        // Precompute layer shapes for each item of this net
        let shapes_per_item: Vec<Vec<(usize, IntOctagon)>> = net_items
            .iter()
            .map(|&id| self.items[id].uncompensated_shapes(&self.padstacks))
            .collect();

        // Check plane layers for this net: any item touching a plane layer joins the plane
        let plane_layers = &self.nets[net_no as usize].plane_layers;
        for &pl in plane_layers {
            let mut first_on_plane: Option<usize> = None;
            for (i, &item_id) in net_items.iter().enumerate() {
                let touches_plane = match &self.items[item_id].kind {
                    ItemKind::Via { from_layer, to_layer, .. } => pl >= *from_layer && pl <= *to_layer,
                    ItemKind::Pin { shapes, .. } => shapes.get(pl).and_then(|s| s.as_ref()).is_some(),
                    ItemKind::Trace { layer, .. } => *layer == pl,
                    ItemKind::ConductionArea { layer, .. } => *layer == pl,
                    _ => false,
                };
                if touches_plane {
                    if let Some(f) = first_on_plane {
                        union(&mut parent, f, i);
                    } else {
                        first_on_plane = Some(i);
                    }
                }
            }
        }

        // The conduction areas that stand for one piece of pour fill are one conductor.
        if !self.patch_group.is_empty() {
            let mut first_of: HashMap<u32, usize> = HashMap::new();
            for (i, &item_id) in net_items.iter().enumerate() {
                let g = self.patch_group.get(item_id).copied().unwrap_or(0);
                if g != 0 {
                    if let Some(&f) = first_of.get(&g) {
                        union(&mut parent, f, i);
                    } else {
                        first_of.insert(g, i);
                    }
                }
            }
        }

        // Bounding octagon of each item's shapes, plain and grown by the touch tolerance:
        // `items_touch` needs a shape of one item, grown, to meet a shape of the other, so two
        // items whose bounds do not meet that way cannot touch.
        let hull = |grow: bool| -> Vec<IntOctagon> {
            shapes_per_item
                .iter()
                .map(|sh| {
                    sh.iter().fold(IntOctagon::EMPTY, |acc, &(_, o)| {
                        acc.union(if grow { o.offset(2.0) } else { o })
                    })
                })
                .collect()
        };
        let (hull_plain, hull_grown) = (hull(false), hull(true));

        // Pairwise touch check within the same net (nets typically have 2..30 items!)
        for i in 0..n {
            for j in (i + 1)..n {
                if !hull_grown[i].intersects(hull_plain[j]) {
                    continue;
                }
                if find(&mut parent, i) == find(&mut parent, j) {
                    continue;
                }
                if self.items_touch(&self.items[net_items[i]], &shapes_per_item[i], &self.items[net_items[j]], &shapes_per_item[j]) {
                    union(&mut parent, i, j);
                }
            }
        }

        let mut comps_map: HashMap<usize, Vec<usize>> = HashMap::new();
        for (i, &item_id) in net_items.iter().enumerate() {
            let r = find(&mut parent, i);
            comps_map.entry(r).or_default().push(item_id);
        }
        let mut comps: Vec<Vec<usize>> = comps_map.into_values().collect();
        // Deterministic ordering by smallest item id in component
        for c in &mut comps {
            c.sort_unstable();
        }
        comps.sort_by_key(|c| c[0]);
        comps
    }

    /// The connectable items of a net and every pair of them that touches, as indices into that
    /// list: the edges `net_components` joins, for a caller that asks what the net would be
    /// without one of its items (`pour::prune`). Plane layers and pour stand-ins are not looked
    /// at: the caller has neither.
    pub(crate) fn net_touch_pairs(&self, net_no: i32) -> (Vec<usize>, Vec<(u32, u32)>) {
        let net_items: Vec<usize> = self
            .idx
            .items_of(net_no)
            .iter()
            .map(|&id| id as usize)
            .filter(|&id| self.items[id].is_connectable())
            .collect();
        let shapes: Vec<Vec<(usize, IntOctagon)>> =
            net_items.iter().map(|&id| self.items[id].uncompensated_shapes(&self.padstacks)).collect();
        let hull = |grow: bool| -> Vec<IntOctagon> {
            shapes
                .iter()
                .map(|sh| sh.iter().fold(IntOctagon::EMPTY, |acc, &(_, o)| acc.union(if grow { o.offset(2.0) } else { o })))
                .collect()
        };
        let (hull_plain, hull_grown) = (hull(false), hull(true));
        let mut pairs: Vec<(u32, u32)> = Vec::new();
        for i in 0..net_items.len() {
            for j in (i + 1)..net_items.len() {
                if hull_grown[i].intersects(hull_plain[j])
                    && self.items_touch(&self.items[net_items[i]], &shapes[i], &self.items[net_items[j]], &shapes[j])
                {
                    pairs.push((i as u32, j as u32));
                }
            }
        }
        (net_items, pairs)
    }

    fn items_touch(
        &self,
        a: &Item,
        sa: &[(usize, IntOctagon)],
        b: &Item,
        sb: &[(usize, IntOctagon)],
    ) -> bool {
        // Check exact endpoint / copper connectivity
        for &(la, oa) in sa {
            for &(lb, ob) in sb {
                if la != lb {
                    continue;
                }
                if !oa.offset(2.0).intersects(ob) {
                    continue;
                }
                match (&a.kind, &b.kind) {
                    (ItemKind::Trace { pts: pa, half_width: hwa, .. }, ItemKind::Trace { pts: pb, half_width: hwb, .. }) => {
                        // KiCad joins copper that overlaps. The margin of 15% of the narrower track's half
                        // width keeps two that only graze each other apart. Between straight tracks only the
                        // narrower one's copper counts, since the reference routing depends on it.
                        let mut tol = ((*hwa).min(*hwb) as f64) * 0.85;
                        if self.curves.contains_key(&a.id) || self.curves.contains_key(&b.id) {
                            tol += (*hwa).max(*hwb) as f64;
                        }
                        let tol2 = tol * tol;
                        // Tracks that cross are joined in KiCad too, although neither ends there.
                        for wa in pa.windows(2) {
                            for wb in pb.windows(2) {
                                if crate::geom::seg_seg_dist_sq(wa[0].to_float(), wa[1].to_float(), wb[0].to_float(), wb[1].to_float()) <= tol2 {
                                    return true;
                                }
                            }
                        }
                        // This looked at all of both tracks, so no other pair of pieces says more.
                        return false;
                    }
                    (ItemKind::Trace { pts, .. }, ItemKind::Pin { center, shapes, .. }) => {
                        // Use exact PadShape connection geometry so rotated RoundRect and Oval pads
                        // match KiCad 9.0.2's strict connectivity check (zero ghost connections!).
                        if let Some(Some(ps)) = shapes.get(la) {
                            for w in pts.windows(2) {
                                if ps.exact_connect_dist_sq_to_seg(*center, w[0].to_float(), w[1].to_float()) <= 1.0 {
                                    return true;
                                }
                            }
                        }
                        return false;
                    }
                    (ItemKind::Pin { center, shapes, .. }, ItemKind::Trace { pts, .. }) => {
                        if let Some(Some(ps)) = shapes.get(la) {
                            for w in pts.windows(2) {
                                if ps.exact_connect_dist_sq_to_seg(*center, w[0].to_float(), w[1].to_float()) <= 1.0 {
                                    return true;
                                }
                            }
                        }
                        return false;
                    }
                    // A via's octagon reaches up to 8% outside its copper, which a thin track can pass through.
                    // KiCad joins what overlaps. The margin is the one between two tracks.
                    (ItemKind::Trace { pts, half_width, .. }, ItemKind::Via { center, padstack_idx, .. })
                    | (ItemKind::Via { center, padstack_idx, .. }, ItemKind::Trace { pts, half_width, .. }) => {
                        let reach = self.padstacks[*padstack_idx].radius_on(la) as f64 + *half_width as f64 * 0.85;
                        for w in pts.windows(2) {
                            if crate::geom::point_seg_dist_sq(center.to_float(), w[0].to_float(), w[1].to_float()) <= reach * reach {
                                return true;
                            }
                        }
                        return false;
                    }
                    (ItemKind::Trace { pts, .. }, _) => {
                        // Require trace centerline to enter the pad/via copper (matching KiCad 9.0.2
                        // strict connectivity so grazing outside a pad never reads as connected!).
                        let tol2 = 4.0f64;
                        for w in pts.windows(2) {
                            if seg_oct_dist_sq(w[0].to_float(), w[1].to_float(), ob) <= tol2 {
                                return true;
                            }
                        }
                    }
                    (_, ItemKind::Trace { pts, .. }) => {
                        let tol2 = 4.0f64;
                        for w in pts.windows(2) {
                            if seg_oct_dist_sq(w[0].to_float(), w[1].to_float(), oa) <= tol2 {
                                return true;
                            }
                        }
                    }
                    _ => {
                        if oa.offset(2.0).intersects(ob) {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    /// Count total open connections (only counting components that contain at least one Pin or fixed item).
    pub fn open_connection_count(&self) -> usize {
        let mut total = 0usize;
        for net_no in 1..self.nets.len() {
            let pin_comps = match self.idx.cached_pin_comps(net_no as i32) {
                Some(pc) => pc as usize,
                None => {
                    let comps = self.net_components(net_no as i32);
                    self.count_pin_comps(&comps) as usize
                }
            };
            if pin_comps > 1 {
                total += pin_comps - 1;
            }
        }
        total
    }

    pub fn routed_stats(&self) -> (usize, f64) {
        let mut vias = 0usize;
        let mut length = 0.0f64;
        for it in &self.items {
            if !it.alive {
                continue;
            }
            match &it.kind {
                ItemKind::Via { .. } => vias += 1,
                ItemKind::Trace { pts, .. } => {
                    for w in pts.windows(2) {
                        length += w[0].dist(w[1]);
                    }
                }
                _ => {}
            }
        }
        (vias, length)
    }

    /// Remove dangling unfixed trace stubs, lone unfixed vias, and orphan unfixed copper
    /// belonging to components with <= 1 pin/plane. For ripup passes: a tail that still carries a
    /// connection goes with the rest, and the next pass routes that connection again.
    pub fn remove_trace_tails(&mut self) {
        self.remove_trace_tails_impl(false)
    }

    /// As `remove_trace_tails`, for a board that nothing routes again afterwards (tidy-up of a
    /// finished candidate, optimizer): a tail whose removal would split its net stays, cut back
    /// to its last junction where that can be told.
    pub fn remove_trace_tails_keeping_connections(&mut self) {
        self.remove_trace_tails_impl(true)
    }

    fn remove_trace_tails_impl(&mut self, keep_connections: bool) {
        // First remove orphan unfixed items in components that don't connect >= 2 pins/planes
        let num_nets = self.nets.len();
        // Nets proven orphan- and tail-free at their current version are skipped: both steps only
        // ever look at a net's own items, so an unchanged net would be left untouched again.
        // `orphan_ok_ver[n]` = version at which the orphan step had nothing to remove (0 = it removed).
        let mut orphan_ok_ver: Vec<u64> = vec![0; num_nets];
        #[allow(clippy::needless_range_loop)] // the body removes items of `self` by net number
        for net_no in 1..num_nets {
            if self.idx.tails_clean(net_no as i32) {
                orphan_ok_ver[net_no] = self.idx.version_of(net_no as i32);
                continue;
            }
            let mut orphan_removed = false;
            let comps = self.net_components(net_no as i32);
            let plane_layers = self.nets[net_no].plane_layers.clone();
            for comp in comps {
                let mut anchors = 0usize;
                let mut has_plane_anchor = false;
                for &id in &comp {
                    match &self.items[id].kind {
                        ItemKind::Pin { .. } | ItemKind::ConductionArea { .. } => anchors += 1,
                        ItemKind::Via {
                            from_layer,
                            to_layer,
                            ..
                        }
                            if plane_layers
                                .iter()
                                .any(|&pl| pl >= *from_layer && pl <= *to_layer)
                            => {
                                has_plane_anchor = true;
                            }
                        _ => {}
                    }
                }
                let effective_anchors = anchors + usize::from(has_plane_anchor);
                if effective_anchors < 2 {
                    for &id in &comp {
                        if self.items[id].is_routable() {
                            self.remove_item(id);
                            orphan_removed = true;
                        }
                    }
                }
            }
            if !orphan_removed {
                orphan_ok_ver[net_no] = self.idx.version_of(net_no as i32);
            }
        }

        // Nets in which a connection-carrying tail was kept: not clean for the ripup-pass rule.
        let mut kept_tail: Vec<bool> = vec![false; if keep_connections { num_nets } else { 0 }];
        // Iteratively trim dangling trace tails & lone vias
        loop {
            let mut removed_any = false;
            let n = self.items.len();
            for id in 0..n {
                if !self.items[id].is_routable() {
                    continue;
                }
                let net_no = self.items[id].net_no;
                if net_no <= 0 || self.idx.tails_clean(net_no) {
                    continue;
                }
                let remove_it = match &self.items[id].kind {
                    ItemKind::Trace { layer, half_width, pts } => {
                        if pts.len() < 2 {
                            true
                        } else {
                            let p_start = pts[0];
                            let p_end = *pts.last().unwrap();
                            let s_other = self.first_other_net_item_at(id, net_no, *layer, p_start, *half_width + 2);
                            let e_other = self.first_other_net_item_at(id, net_no, *layer, p_end, *half_width + 2);
                            match (s_other, e_other) {
                                (None, _) | (_, None) => true,
                                (Some(a), Some(b)) if a == b => true, // loop on single item
                                _ => false,
                            }
                        }
                    }
                    ItemKind::Via { center, padstack_idx, from_layer, to_layer } => {
                        let plane_layers = &self.nets[net_no as usize].plane_layers;
                        let mut touched_layers = 0usize;
                        for l in *from_layer..=*to_layer {
                            let vr = self.padstacks[*padstack_idx].radius_on(l);
                            if plane_layers.contains(&l)
                                || self.first_other_net_item_at(id, net_no, l, *center, vr + 2).is_some()
                            {
                                touched_layers += 1;
                            }
                        }
                        touched_layers < 2
                    }
                    _ => false,
                };
                // A "tail" can still carry a connection: another trace joining it between its ends,
                // or two traces meeting only inside a via pad. Then it stays, cut back to its last
                // junction where that can be told.
                if remove_it {
                    if !keep_connections || !self.removal_splits_net(id, net_no) {
                        self.remove_item(id);
                        removed_any = true;
                    } else if self.trim_tail_to_last_junction(id, net_no) {
                        removed_any = true;
                    } else {
                        kept_tail[net_no as usize] = true;
                    }
                }
            }
            if !removed_any {
                break;
            }
        }
        // A net is clean when neither step removed anything from it during this call.
        for (net_no, &ok_ver) in orphan_ok_ver.iter().enumerate().skip(1) {
            let v = self.idx.version_of(net_no as i32);
            let kept = keep_connections && kept_tail[net_no];
            self.idx.set_tails_clean(net_no as i32, ok_ver == v && !kept);
        }
    }

    /// Trace `id` has one end that nothing joins, yet other items join it along its length: cut it
    /// back to the junction furthest from its connected end. Returns whether it got shorter.
    fn trim_tail_to_last_junction(&mut self, id: usize, net_no: i32) -> bool {
        let (layer, half_width, mut pts) = match &self.items[id].kind {
            ItemKind::Trace { layer, half_width, pts } if pts.len() >= 2 => (*layer, *half_width, pts.clone()),
            _ => return false,
        };
        let s_other = self.first_other_net_item_at(id, net_no, layer, pts[0], half_width + 2);
        let e_other = self.first_other_net_item_at(id, net_no, layer, *pts.last().unwrap(), half_width + 2);
        match (s_other, e_other) {
            (Some(_), None) => {}
            (None, Some(_)) => pts.reverse(),
            _ => return false,
        }
        // Distance along the polyline of the point of it nearest to `p`, with the squared distance.
        let along = |p: IntPoint| -> (f64, IntPoint, i64) {
            let mut best = (0.0f64, pts[0], i64::MAX);
            let mut acc = 0.0f64;
            for w in pts.windows(2) {
                if let Some((q, d2)) = crate::geom::project_point_onto_polyline_45(p, w) {
                    if d2 < best.2 {
                        best = (acc + w[0].dist(q), q, d2);
                    }
                }
                acc += w[0].dist(w[1]);
            }
            best
        };
        let total: f64 = pts.windows(2).map(|w| w[0].dist(w[1])).sum();
        let my_shapes = self.items[id].uncompensated_shapes(&self.padstacks);
        let mut cut: Option<(f64, IntPoint)> = None;
        for &oid in self.idx.items_of(net_no) {
            let oid = oid as usize;
            if oid == id || !self.items[oid].is_connectable() {
                continue;
            }
            let o_shapes = self.items[oid].uncompensated_shapes(&self.padstacks);
            if !self.items_touch(&self.items[id], &my_shapes, &self.items[oid], &o_shapes) {
                continue;
            }
            let cands: Vec<(IntPoint, f64)> = match &self.items[oid].kind {
                ItemKind::Trace { pts: op, half_width: ohw, .. } => {
                    let tol = (half_width.min(*ohw) as f64) * 0.85;
                    vec![(op[0], tol), (*op.last().unwrap(), tol)]
                }
                ItemKind::Via { center, .. } | ItemKind::Pin { center, .. } => vec![(*center, f64::MAX)],
                // An area can touch anywhere along the trace: leave the trace alone.
                _ => return false,
            };
            let mut here: Option<(f64, IntPoint)> = None;
            for (p, tol) in cands {
                let (t, q, d2) = along(p);
                if (tol == f64::MAX || (d2 as f64) <= tol * tol) && here.is_none_or(|(ht, _)| t > ht) {
                    here = Some((t, q));
                }
            }
            // A neighbour whose own ends are elsewhere is joined at this trace's connected end.
            let (t, q) = here.unwrap_or((0.0, pts[0]));
            if cut.is_none_or(|(ct, _)| t > ct) {
                cut = Some((t, q));
            }
        }
        let Some((t_cut, q_cut)) = cut else {
            return false;
        };
        if t_cut < 1.0 || t_cut > total - 1.0 {
            return false;
        }
        let mut new_pts: Vec<IntPoint> = Vec::with_capacity(pts.len());
        let mut acc = 0.0f64;
        for w in pts.windows(2) {
            new_pts.push(w[0]);
            let seg = w[0].dist(w[1]);
            if acc + seg >= t_cut - 1e-6 {
                break;
            }
            acc += seg;
        }
        if *new_pts.last().unwrap() != q_cut {
            new_pts.push(q_cut);
        }
        if new_pts.len() < 2 {
            return false;
        }
        let comps_before = self.net_components(net_no).len();
        let cl = self.items[id].clearance_class;
        let orig = self.items[id].kind.clone();
        self.remove_item(id);
        let new_id = self.insert_item(Item {
            id: 0,
            net_no,
            clearance_class: cl,
            fixed: FixedState::Unfixed,
            alive: true,
            kind: ItemKind::Trace {
                layer,
                half_width,
                pts: new_pts,
            },
            leaf_ids: Vec::new(),
        });
        if self.net_components(net_no).len() > comps_before {
            self.remove_item(new_id);
            self.insert_item(Item {
                id: 0,
                net_no,
                clearance_class: cl,
                fixed: FixedState::Unfixed,
                alive: true,
                kind: orig,
                leaf_ids: Vec::new(),
            });
            return false;
        }
        true
    }

    /// Would removing item `id` leave the other items of its connected component in more than
    /// one piece? Same notion of contact as `net_components` (touching copper, or a shared plane).
    fn removal_splits_net(&self, id: usize, net_no: i32) -> bool {
        let comps = self.net_components(net_no);
        let Some(comp) = comps.iter().find(|c| c.contains(&id)) else {
            return false;
        };
        let rest: Vec<usize> = comp.iter().copied().filter(|&x| x != id).collect();
        if rest.len() <= 1 {
            return false;
        }
        let plane_layers = &self.nets[net_no as usize].plane_layers;
        let on_plane = |x: usize| -> bool {
            plane_layers.iter().any(|&pl| match &self.items[x].kind {
                ItemKind::Via { from_layer, to_layer, .. } => pl >= *from_layer && pl <= *to_layer,
                ItemKind::Pin { shapes, .. } => shapes.get(pl).and_then(|s| s.as_ref()).is_some(),
                ItemKind::Trace { layer, .. } => *layer == pl,
                ItemKind::ConductionArea { layer, .. } => *layer == pl,
                _ => false,
            })
        };
        let my_shapes = self.items[id].uncompensated_shapes(&self.padstacks);
        let me_plane = on_plane(id);
        let shapes: Vec<Vec<(usize, IntOctagon)>> =
            rest.iter().map(|&x| self.items[x].uncompensated_shapes(&self.padstacks)).collect();
        let rest_plane: Vec<bool> = rest.iter().map(|&x| on_plane(x)).collect();
        // Only the neighbours of `id` can be separated: flood from one of them through the rest
        // and see whether the flood reaches all the others.
        let nbrs: Vec<usize> = (0..rest.len())
            .filter(|&i| {
                (me_plane && rest_plane[i])
                    || self.items_touch(&self.items[id], &my_shapes, &self.items[rest[i]], &shapes[i])
            })
            .collect();
        if nbrs.len() <= 1 {
            return false;
        }
        let mut seen = vec![false; rest.len()];
        let mut stack = vec![nbrs[0]];
        seen[nbrs[0]] = true;
        let mut missing = nbrs.len() - 1;
        while let Some(i) = stack.pop() {
            for j in 0..rest.len() {
                if seen[j] {
                    continue;
                }
                if (rest_plane[i] && rest_plane[j])
                    || self.items_touch(&self.items[rest[i]], &shapes[i], &self.items[rest[j]], &shapes[j])
                {
                    seen[j] = true;
                    if nbrs.contains(&j) {
                        missing -= 1;
                        if missing == 0 {
                            return false;
                        }
                    }
                    stack.push(j);
                }
            }
        }
        true
    }

    fn first_other_net_item_at(&self, skip_id: usize, net_no: i32, layer: usize, p: IntPoint, radius: i32) -> Option<usize> {
        let poct = IntOctagon::from_circle(p.x, p.y, radius.max(2));
        if net_no <= 0 {
            // Untracked "no net" items: full scan (never reached from remove_trace_tails).
            for other in &self.items {
                if !other.alive || other.id == skip_id || other.net_no != net_no {
                    continue;
                }
                if other.any_shape(&self.padstacks, |l, oct| l == layer && oct.intersects(poct)) {
                    return Some(other.id);
                }
            }
            return None;
        }
        for &oid in self.idx.items_of(net_no) {
            let other = &self.items[oid as usize];
            if other.id == skip_id {
                continue;
            }
            if other.any_shape(&self.padstacks, |l, oct| l == layer && oct.intersects(poct)) {
                return Some(other.id);
            }
        }
        None
    }

    /// Snap any routable trace endpoint that grazes a same-net trace (without touching its exact
    /// centerline or landing inside a pad/via) directly onto the exact integer H/V/45° centerline.
    /// Eliminates KiCad `[track_dangling]` DRC violations caused by micrometer-level T-junction offsets.
    pub fn snap_t_junctions(&mut self) {
        let n = self.items.len();
        let empty = HashSet::new();
        let mut scratch = Vec::with_capacity(64);
        for id in 0..n {
            if !self.items[id].is_routable() {
                continue;
            }
            let (net_no, cl_class, layer, hw, mut pts) = match &self.items[id].kind {
                ItemKind::Trace {
                    layer,
                    half_width,
                    pts,
                } if pts.len() >= 2 => (
                    self.items[id].net_no,
                    self.items[id].clearance_class,
                    *layer,
                    *half_width,
                    pts.clone(),
                ),
                _ => continue,
            };
            if net_no <= 0 {
                continue;
            }
            let mut changed = false;
            for is_start in [true, false] {
                let p = if is_start {
                    pts[0]
                } else {
                    *pts.last().unwrap()
                };
                // Check if already anchored inside a same-net Pin, Via, or ConductionArea on `layer`
                let mut anchored = false;
                let mut best_proj: Option<(IntPoint, i64)> = None;
                for other in &self.items {
                    if !other.alive || other.id == id || other.net_no != net_no {
                        continue;
                    }
                    match &other.kind {
                        ItemKind::Pin { center, shapes, .. } => {
                            if let Some(Some(ps)) = shapes.get(layer) {
                                if ps.to_connect_octagon(*center).contains_point(p) {
                                    anchored = true;
                                    break;
                                }
                            }
                        }
                        ItemKind::Via {
                            center,
                            padstack_idx,
                            from_layer,
                            to_layer,
                        } if layer >= *from_layer && layer <= *to_layer => {
                            let vr = self.padstacks[*padstack_idx].radius_on(layer) as i64;
                            let dx = (p.x - center.x) as i64;
                            let dy = (p.y - center.y) as i64;
                            if dx * dx + dy * dy <= (vr + 2) * (vr + 2) {
                                anchored = true;
                                break;
                            }
                        }
                        ItemKind::ConductionArea {
                            layer: cl, shape, ..
                        } if *cl == layer && shape.contains_point(p) => {
                            anchored = true;
                            break;
                        }
                        ItemKind::Trace {
                            layer: ol,
                            half_width: ohw,
                            pts: opts,
                        } if *ol == layer => {
                            if let Some((q, d2)) =
                                crate::geom::project_point_onto_polyline_45(p, opts)
                            {
                                if d2 <= 1 {
                                    anchored = true;
                                    break;
                                }
                                let max_r = (hw + *ohw + 8) as i64;
                                if d2 <= max_r * max_r && best_proj.is_none_or(|(_, bd)| d2 < bd) {
                                    best_proj = Some((q, d2));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                if anchored {
                    continue;
                }
                if let Some((q, _)) = best_proj {
                    for diag_first in [false, true] {
                        let mut seg_pts = Vec::with_capacity(3);
                        seg_pts.push(p);
                        if let Some(mid) = crate::geom::elbow_45(p, q, diag_first) {
                            if mid != p && mid != q {
                                seg_pts.push(mid);
                            }
                        }
                        seg_pts.push(q);
                        let ok = seg_pts.windows(2).all(|w| {
                            self.find_trace_segment_blockers(
                                w[0], w[1], hw, layer, net_no, cl_class, &empty, &mut scratch,
                            )
                            .is_none()
                        });
                        if ok {
                            if is_start {
                                let mut prefix: Vec<IntPoint> =
                                    seg_pts.into_iter().skip(1).rev().collect();
                                prefix.extend(pts);
                                pts = prefix;
                            } else {
                                pts.extend(seg_pts.into_iter().skip(1));
                            }
                            changed = true;
                            break;
                        }
                    }
                }
            }
            if changed {
                let mut new_item = self.items[id].clone();
                new_item.kind = ItemKind::Trace {
                    layer,
                    half_width: hw,
                    pts,
                };
                self.remove_item(id);
                self.insert_item(new_item);
            }
        }
    }

    /// Verify that every alive unfixed trace and via satisfies exact Euclidean clearance rules.
    pub fn verify_drc(&mut self) -> (usize, Vec<String>) {
        let mut violations = 0usize;
        let mut samples = Vec::new();
        let empty = HashSet::new();
        let mut scratch = Vec::with_capacity(64);
        let n = self.items.len();
        for id in 0..n {
            if !self.items[id].is_routable() {
                continue;
            }
            let net_no = self.items[id].net_no;
            let cl = self.items[id].clearance_class;
            match self.items[id].kind.clone() {
                ItemKind::Trace {
                    layer,
                    half_width,
                    pts,
                } => {
                    for w in pts.windows(2) {
                        if !self.check_trace_segment_clear(
                            w[0],
                            w[1],
                            half_width,
                            layer,
                            net_no,
                            cl,
                            &empty,
                            &mut scratch,
                        ) {
                            violations += 1;
                            if samples.len() < 10 {
                                samples.push(format!(
                                    "trace id={} net={} layer={} ({},{})->({},{})",
                                    id, net_no, layer, w[0].x, w[0].y, w[1].x, w[1].y
                                ));
                            }
                        }
                    }
                }
                ItemKind::Via {
                    center,
                    padstack_idx,
                    ..
                }
                    if !self.check_via_clear(center, padstack_idx, net_no, cl, &empty, &mut scratch) => {
                        violations += 1;
                        if samples.len() < 10 {
                            samples.push(format!(
                                "via id={} net={} ({},{})",
                                id, net_no, center.x, center.y
                            ));
                        }
                    }
                _ => {}
            }
        }
        (violations, samples)
    }

    /// Fast deterministic order-independent geometry hash for ripup cycle detection.
    pub fn copper_hash(&self) -> u64 {
        let mut acc: u64 = 0;
        let mix = |h: &mut u64, v: u64| {
            *h ^= v;
            *h = h.wrapping_mul(0x100000001b3);
        };
        for it in &self.items {
            if !it.alive {
                continue;
            }
            let mut h: u64 = 0xcbf29ce484222325;
            match &it.kind {
                ItemKind::Via { center, padstack_idx, .. } => {
                    mix(&mut h, 1);
                    mix(&mut h, it.net_no as u64);
                    mix(&mut h, center.x as u64);
                    mix(&mut h, center.y as u64);
                    mix(&mut h, *padstack_idx as u64);
                }
                ItemKind::Trace { layer, half_width, pts } => {
                    mix(&mut h, 2);
                    mix(&mut h, it.net_no as u64);
                    mix(&mut h, *layer as u64);
                    mix(&mut h, *half_width as u64);
                    for p in pts {
                        mix(&mut h, p.x as u64);
                        mix(&mut h, p.y as u64);
                    }
                }
                _ => continue,
            }
            // SplitMix64 finalizer before commutative addition
            h = (h ^ (h >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
            h = (h ^ (h >> 27)).wrapping_mul(0x94d049bb133111eb);
            h ^= h >> 31;
            acc = acc.wrapping_add(h);
        }
        acc
    }
}

#[cfg(test)]
mod pad_shape_tests {
    use super::*;

    #[test]
    fn oval_pad_clearance_is_rect_but_connection_excludes_corners() {
        // 2.0 x 1.905 mm oval at origin (resolution = 10 units/um -> 10000 units/mm).
        let oval = PadShape::Oval {
            lx: -10000,
            ly: -9525,
            rx: 10000,
            uy: 9525,
            a: IntPoint::new(-475, 0),
            b: IntPoint::new(475, 0),
            radius: 9525,
        };
        let origin = IntPoint::new(0, 0);
        // Corner inside bounding rect but outside the rounded oval end:
        let corner = IntPoint::new(8752, 9152);
        assert!(oval.to_octagon(origin).contains_point(corner));
        assert!(!oval.to_connect_octagon(origin).contains_point(corner));
        assert!(oval.exact_dist_sq_to_seg(origin, corner.to_float(), corner.to_float()) <= 1.0);
        assert!(oval.exact_connect_dist_sq_to_seg(origin, corner.to_float(), corner.to_float()) > 1.0);

        // Point genuinely inside the oval copper:
        let inside = IntPoint::new(6000, 6000);
        assert!(oval.to_connect_octagon(origin).contains_point(inside));
        assert!(oval.exact_connect_dist_sq_to_seg(origin, inside.to_float(), inside.to_float()) <= 1.0);
    }
}
