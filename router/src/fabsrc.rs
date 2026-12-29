// SPDX-License-Identifier: GPL-3.0-only
// What the board file itself says about holes, pads, outlines and artwork.
// Modified 2026-12-29: read silkscreen, solder paste and per-axis stencil margins.
// Copyright (C) 2026 BoardLab contributors. Licensed under GPL-3.0-only.

//! The router keeps a simplified board: round holes, through vias, one outline polygon, and
//! unplated holes only as keepouts. A manufacturer needs the originals, so the exporter reads
//! them from the `.kicad_pcb` again. Coordinates are millimetres with Y up.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;

use crate::board::{Board, ItemKind};
use crate::fab::via_drill;
use crate::geom::IntPoint;
use crate::drawn::{Book, Drawn, Owner, PASTE, SILK};
use crate::kicad::{
    extract_at, extract_layer_atom, extract_stroke_width, extract_xy, fp_local_to_board, project_variables,
};
use crate::sexp::{parse_kicad, Sexp};
use crate::unused::{net_of, unused, Conductor, Kind, Piece, Rule, Unused};

pub type Pt = (f64, f64);

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Step {
    Line(Pt),
    /// Through the first point to the second.
    Arc(Pt, Pt),
}

/// A drawing as a pen stroke. Closed drawings end where they start.
#[derive(Debug, Clone, PartialEq)]
pub struct Stroke {
    pub start: Pt,
    pub steps: Vec<Step>,
    pub width: f64,
}

#[derive(Debug, Clone)]
pub struct PadHole {
    pub center: IntPoint,
    /// The short side of a slot, and its two ends measured from the centre.
    pub diameter: f64,
    pub half_slot: Option<Pt>,
    pub plated: bool,
}

/// One piece of a pad: the area its line encloses when `filled`, and the line itself when the
/// round `pen` has a width.
#[derive(Debug, Clone, PartialEq)]
pub struct Ink {
    pub pts: Vec<Pt>,
    pub filled: bool,
    pub pen: f64,
}

#[derive(Debug, Clone, PartialEq)]
enum Shape {
    Circle,
    Oval,
    Rect,
    /// Corner radius and cut as shares of the short side, and which corners are cut, clockwise
    /// on the screen from the top right.
    Rounded { radius: f64, cut: f64, corners: [bool; 4] },
    /// A trapezoid or a custom pad.
    Drawn(Vec<Ink>),
}

/// What stands in a layer for a simple pad: a size and whether it is a rectangle.
pub struct Flash {
    pub offset: Pt,
    pub w: f64,
    pub h: f64,
    pub rect: bool,
}

/// The copper of a pad on one layer. `offset` and `turn` are as in the file, with Y down.
#[derive(Debug, Clone, PartialEq)]
pub struct Land {
    w: f64,
    h: f64,
    shape: Shape,
    offset: Pt,
    turn: f64,
}

impl Land {
    /// From the hole's centre to a point of the pad, with Y up.
    fn place(&self, (x, y): Pt) -> Pt {
        let (s, c) = self.turn.to_radians().sin_cos();
        let (x, y) = (x + self.offset.0, y + self.offset.1);
        (x * c + y * s, x * s - y * c)
    }

    /// The pad `grow` mm larger on every side, as KiCad plots a mask opening: straight edges move
    /// out and get round corners, and a rounded pad keeps the ratio of its corners.
    pub fn ink(&self, grow: f64) -> Vec<Ink> {
        let ring = |grow: f64, radius: f64, cut: [f64; 4]| {
            let (hw, hh) = (self.w * 0.5 + grow, self.h * 0.5 + grow);
            if hw <= SAME || hh <= SAME {
                return Vec::new();
            }
            let Some((start, steps)) = closed(rounded_path((-hw, -hh), (hw, hh), radius.min(hw).min(hh), cut)) else { return Vec::new() };
            let mut pts = flatten(start, &steps, 0.0005);
            pts.pop(); // The same as the first.
            pts
        };
        let short = self.w.min(self.h);
        let plain = |radius: f64| vec![Ink { pts: ring(grow, radius, [0.0; 4]), filled: true, pen: 0.0 }];
        let mut parts = match &self.shape {
            Shape::Circle | Shape::Oval => plain(short * 0.5 + grow),
            Shape::Rect => plain(grow.max(0.0)),
            Shape::Rounded { radius, cut, corners } if *cut > 0.0 => {
                // The corners are only cut anew when shrinking. Growing goes round it with a pen.
                let shrink = grow.min(0.0);
                let short = short + 2.0 * shrink;
                let pts = ring(shrink, radius * short, corners.map(|c| if c { cut * short } else { 0.0 }));
                vec![Ink { pts, filled: true, pen: 2.0 * grow.max(0.0) }]
            }
            Shape::Rounded { radius, .. } => plain(radius * (short + 2.0 * grow)),
            Shape::Drawn(parts) => parts.iter().map(|p| Ink { pen: p.pen + 2.0 * grow.max(0.0), ..p.clone() }).collect(),
        };
        parts.retain(|p| !p.pts.is_empty());
        for part in &mut parts {
            for p in &mut part.pts {
                *p = self.place(*p);
            }
        }
        parts
    }

    /// The same as one standard aperture, when there is one.
    pub fn flash(&self, grow: f64) -> Option<Flash> {
        let (w, h) = (self.w + 2.0 * grow, self.h + 2.0 * grow);
        let quarter = self.turn.rem_euclid(180.0);
        let rect = match self.shape {
            Shape::Circle => false,
            Shape::Oval if quarter == 0.0 || quarter == 90.0 => false,
            Shape::Rect if grow <= 0.0 && (quarter == 0.0 || quarter == 90.0) => true,
            _ => return None,
        };
        let (w, h) = if quarter == 90.0 { (h, w) } else { (w, h) };
        (w > SAME && h > SAME).then_some(Flash { offset: self.place((0.0, 0.0)), w, h, rect })
    }

    /// Its copper around this centre, with round ends as pens.
    fn copper(&self, (x, y): Pt) -> Vec<Ink> {
        let short = self.w.min(self.h);
        let half = ((self.w - short) * 0.5, (self.h - short) * 0.5);
        let mut parts = match self.shape {
            Shape::Circle | Shape::Oval => {
                vec![Ink { pts: vec![self.place((-half.0, -half.1)), self.place(half)], filled: false, pen: short }]
            }
            _ => self.ink(0.0),
        };
        parts.iter_mut().flat_map(|p| &mut p.pts).for_each(|p| *p = (x + p.0, y + p.1));
        parts
    }

    fn can_shrink(&self) -> bool {
        !matches!(self.shape, Shape::Drawn(_))
    }
}

/// The copper around an unplated hole.
#[derive(Debug, Clone)]
pub struct BareLand {
    pub center: IntPoint,
    pub copper: Vec<(usize, Land)>,
}

/// A pad on a technical layer, `grow` mm larger than the pad on every side.
#[derive(Debug, Clone)]
pub struct Opening {
    pub center: IntPoint,
    pub land: Land,
    pub grow: f64,
    pub front: bool,
}

#[derive(Debug, Clone)]
pub struct FileVia {
    pub center: IntPoint,
    pub drill: Option<f64>,
    pub from_layer: usize,
    pub to_layer: usize,
    /// The diameter on each layer that has one of its own.
    pub sizes: Vec<Option<f64>>,
    /// Its place among the conductors, as in `FabSource::unused`.
    pub conductor: usize,
}

/// The copper of a plated or surface-mount pad on one layer.
#[derive(Debug, Clone)]
pub struct PadCopper {
    /// Only for a pad the router simplifies, such as one with rounded corners.
    pub land: Option<Land>,
    pub conductor: usize,
}

#[derive(Debug, Default)]
pub struct FabSource {
    pub edges: Vec<Stroke>,
    pub holes: Vec<PadHole>,
    pub bare: Vec<BareLand>,
    pub vias: Vec<FileVia>,
    /// The curved tracks and their layers. The router's own are made of straight pieces.
    pub arcs: Vec<(usize, Stroke)>,
    /// The plated and surface-mount pads at a point and layer, in file order.
    pub pads: HashMap<(i32, i32, usize), VecDeque<PadCopper>>,
    pub unused: Unused,
    pub openings: Vec<Opening>,
    /// Text and drawings on the copper layers.
    pub drawn: Drawn,
    pub silk: Drawn,
    pub paste: Drawn,
    pub silk_pads: Vec<Opening>,
    pub paste_pads: Vec<Opening>,
    pub collapsed_paste: bool,
    /// Something on Edge.Cuts, such as text, that is not a drawing this can read.
    pub unread_edges: bool,
    /// A pad with a shape this cannot read.
    pub unread_land: bool,
    /// A pad drawn freely, whose mask opening should be smaller than its copper.
    pub unshrunk_mask: bool,
    /// Something other than a pad that opens the solder mask.
    pub other_openings: bool,
    /// The board's narrowest web of solder mask, or 0.
    pub mask_web: f64,
    /// Counterbores, countersinks and backdrills, which these files cannot describe.
    pub machining: bool,
}

const SAME: f64 = 1e-6;

fn same(a: Pt, b: Pt) -> bool {
    (a.0 - b.0).abs() < SAME && (a.1 - b.1).abs() < SAME
}

pub fn number(node: &Sexp, key: &str) -> Option<f64> {
    node.find_first(key)?.as_list()?.get(1)?.as_f64()
}

/// Start, middle and end of an arc. KiCad 5 saved the centre as `start`, the first point as
/// `end`, and an angle that is positive clockwise on the screen.
pub fn arc_points(node: &Sexp) -> Option<(Pt, Pt, Pt)> {
    let (start, end) = (extract_xy(node, "start")?, extract_xy(node, "end")?);
    if let Some(mid) = extract_xy(node, "mid") {
        return Some((start, mid, end));
    }
    let angle = number(node, "angle")?.to_radians();
    let (dx, dy) = (end.0 - start.0, end.1 - start.1);
    let turn = |a: f64| {
        let (s, c) = a.sin_cos();
        (start.0 + dx * c - dy * s, start.1 + dx * s + dy * c)
    };
    let last = if (angle.abs() - std::f64::consts::TAU).abs() < 1e-9 { end } else { turn(angle) };
    Some((end, turn(angle * 0.5), last))
}

pub fn end_of(step: &Step) -> Pt {
    match *step {
        Step::Line(p) | Step::Arc(_, p) => p,
    }
}

/// Follows points and arcs, joining them with straight lines.
fn follow(path: &mut Vec<Step>, step: Step) {
    if !matches!((path.last(), step), (Some(last), Step::Line(p)) if same(end_of(last), p)) {
        path.push(step);
    }
}

fn closed(mut path: Vec<Step>) -> Option<(Pt, Vec<Step>)> {
    let start = end_of(path.first()?);
    path.remove(0);
    if !same(end_of(path.last()?), start) {
        path.push(Step::Line(start));
    }
    Some((start, path))
}

fn poly_path(node: &Sexp) -> Option<Vec<Step>> {
    let mut path = Vec::new();
    for part in node.find_first("pts")?.as_list()?.iter().skip(1) {
        if part.is_head("arc") {
            let (s, m, e) = arc_points(part)?;
            follow(&mut path, Step::Line(s));
            path.push(Step::Arc(m, e));
        } else if let Some([_, x, y, ..]) = part.as_list() {
            follow(&mut path, Step::Line((x.as_f64()?, y.as_f64()?)));
        }
    }
    Some(path)
}

fn rect_path(node: &Sexp) -> Option<Vec<Step>> {
    let (a, b) = (extract_xy(node, "start")?, extract_xy(node, "end")?);
    let (x0, x1) = (a.0.min(b.0), a.0.max(b.0));
    let (y0, y1) = (a.1.min(b.1), a.1.max(b.1));
    // KiCad 10 can round the corners.
    let r = number(node, "radius").unwrap_or(0.0).min((x1 - x0) * 0.5).min((y1 - y0) * 0.5);
    Some(rounded_path((x0, y0), (x1, y1), r, [0.0; 4]))
}

/// `cut` is how much of each corner is cut off straight instead, clockwise on the screen from the top right.
fn rounded_path((x0, y0): Pt, (x1, y1): Pt, r: f64, cut: [f64; 4]) -> Vec<Step> {
    if r <= SAME && cut == [0.0; 4] {
        return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)].map(Step::Line).to_vec();
    }
    let mut path = Vec::new();
    for ((x, y, sx, sy), cut) in [(x1, y0, -1.0, 1.0), (x1, y1, -1.0, -1.0), (x0, y1, 1.0, -1.0), (x0, y0, 1.0, 1.0)].into_iter().zip(cut) {
        let d = if cut > 0.0 { cut } else { r };
        let k = d * (1.0 - std::f64::consts::FRAC_1_SQRT_2);
        let (along, down) = ((x + sx * d, y), (x, y + sy * d));
        // Every other corner is entered from its vertical side.
        let (from, to) = if sx * sy < 0.0 { (along, down) } else { (down, along) };
        follow(&mut path, Step::Line(from));
        if cut > 0.0 || d <= SAME {
            follow(&mut path, Step::Line(to));
        } else {
            path.push(Step::Arc((x + sx * k, y + sy * k), to));
        }
    }
    path
}

/// A `gr_*` or `fp_*` drawing in the coordinates of its own frame.
pub fn drawing_path(node: &Sexp) -> Option<(Pt, Vec<Step>)> {
    let head = node.head()?;
    match head.strip_prefix("gr_").or_else(|| head.strip_prefix("fp_"))? {
        "line" => Some((extract_xy(node, "start")?, vec![Step::Line(extract_xy(node, "end")?)])),
        "arc" => {
            let (s, m, e) = arc_points(node)?;
            Some((s, vec![Step::Arc(m, e)]))
        }
        "circle" => {
            let (c, e) = (extract_xy(node, "center")?, extract_xy(node, "end")?);
            Some((e, vec![Step::Arc((2.0 * c.0 - e.0, 2.0 * c.1 - e.1), e)]))
        }
        "rect" => closed(rect_path(node)?),
        "poly" => closed(poly_path(node)?),
        "curve" => {
            let p: Vec<Pt> = node.find_first("pts")?.find_all("xy")
                .filter_map(|c| Some((c.as_list()?.get(1)?.as_f64()?, c.as_list()?.get(2)?.as_f64()?)))
                .collect();
            let [a, b, c, d] = p[..] else { return None };
            let mix = |t: f64, k: fn(Pt) -> f64| {
                let u = 1.0 - t;
                u * u * u * k(a) + 3.0 * u * u * t * k(b) + 3.0 * u * t * t * k(c) + t * t * t * k(d)
            };
            let steps = (1..=128).map(|i| f64::from(i) / 128.0);
            Some((a, steps.map(|t| Step::Line((mix(t, |p| p.0), mix(t, |p| p.1)))).collect()))
        }
        _ => None,
    }
}

/// Centre and radius of an arc, and its sweep, positive counter-clockwise with Y up. None when it is straight.
pub fn arc_circle(s: Pt, m: Pt, e: Pt) -> Option<(Pt, f64, f64)> {
    // arcPoints in geometry.js decides in the same way. The limits lie where a rounding error, such
    // as from a move or a turn, cannot matter.
    let (bx, by) = (m.0 - s.0, m.1 - s.1);
    let (cx, cy) = (e.0 - s.0, e.1 - s.1);
    let (b2, c2) = (bx * bx + by * by, cx * cx + cy * cy);
    // KiCad counts in whole nanometres, so ends one apart are not the same point.
    if c2 < 0.25 * SAME * SAME {
        // A whole circle: the middle is straight across.
        let r = b2.sqrt() * 0.5;
        return (r > SAME).then_some(((s.0 + bx * 0.5, s.1 + by * 0.5), r, std::f64::consts::TAU));
    }
    let cross = bx * cy - by * cx;
    if cross == 0.0 {
        return None;
    }
    let (ux, uy) = ((cy * b2 - by * c2) / (2.0 * cross), (bx * c2 - cx * b2) / (2.0 * cross));
    let r = ux.hypot(uy);
    // Under half a turn, an arc within 0.1 µm of its chord is a line. The height of the middle
    // alone says too little, since it can be near one end. Over half a turn, 5 m is beyond any board.
    let minor = bx * (cx - bx) + by * (cy - by) > 0.0;
    if (minor && c2 < 8e-4 * r) || (!minor && r > 5000.0) {
        return None;
    }
    let (a0, a1) = ((-uy).atan2(-ux), (cy - uy).atan2(cx - ux));
    let sweep = if cross > 0.0 {
        (a1 - a0).rem_euclid(std::f64::consts::TAU)
    } else {
        -(a0 - a1).rem_euclid(std::f64::consts::TAU)
    };
    Some(((s.0 + ux, s.1 + uy), r, sweep))
}

/// From this radius on, an arc is drawn as chords, since a Gerber coordinate has four digits.
pub const WIDEST: f64 = 5000.0;

/// How many chords an arc needs, with at most `error` mm between them and the arc.
fn chords(r: f64, sweep: f64, error: f64) -> usize {
    let chord = 2.0 * (1.0 - (error / r).min(0.5)).acos();
    ((sweep.abs() / chord).ceil() as usize).clamp(4, 4096)
}

/// How many points `flatten` gives, without making them. Arcs with a radius below `arcs` stay
/// arcs, and count as two. Saturates, since a file can ask for more than 32 bits hold.
pub fn points_of(start: Pt, steps: &[Step], error: f64, arcs: f64) -> usize {
    let mut last = start;
    steps.iter().map(|step| {
        let from = std::mem::replace(&mut last, end_of(step));
        match *step {
            Step::Arc(m, e) => arc_circle(from, m, e).map_or(2, |(_, r, sweep)| if r < arcs { 2 } else { chords(r, sweep, error) }),
            Step::Line(_) => 1,
        }
    }).fold(1, usize::saturating_add)
}

/// The drawing as points, with at most `error` mm between a chord and its arc.
pub fn flatten(start: Pt, steps: &[Step], error: f64) -> Vec<Pt> {
    let mut out = vec![start];
    for step in steps {
        if let Step::Arc(m, e) = *step {
            let s = out[out.len() - 1];
            if let Some((c, r, sweep)) = arc_circle(s, m, e) {
                let n = chords(r, sweep, error);
                let a0 = (s.1 - c.1).atan2(s.0 - c.0);
                for i in 1..n {
                    let a = a0 + sweep * (i as f64) / (n as f64);
                    out.push((c.0 + r * a.cos(), c.1 + r * a.sin()));
                }
            } else {
                out.push(m);
            }
        }
        out.push(end_of(step));
    }
    out
}

/// Lowest and highest corner of everything the pen's centre passes, exact for arcs.
pub fn bounds(strokes: &[Stroke]) -> Option<(Pt, Pt)> {
    let mut b: Option<(Pt, Pt)> = None;
    let mut add = |p: Pt| {
        let (lo, hi) = b.unwrap_or((p, p));
        b = Some(((lo.0.min(p.0), lo.1.min(p.1)), (hi.0.max(p.0), hi.1.max(p.1))));
    };
    for stroke in strokes {
        let mut last = stroke.start;
        add(last);
        for step in &stroke.steps {
            if let Step::Arc(m, e) = *step {
                if let Some((c, r, sweep)) = arc_circle(last, m, e) {
                    let a0 = (last.1 - c.1).atan2(last.0 - c.0);
                    for (i, (x, y)) in [(1.0, 0.0), (0.0, 1.0), (-1.0, 0.0), (0.0, -1.0)].into_iter().enumerate() {
                        let a = (i as f64) * std::f64::consts::FRAC_PI_2;
                        let along = if sweep > 0.0 { a - a0 } else { a0 - a }.rem_euclid(std::f64::consts::TAU);
                        if along <= sweep.abs() {
                            add((c.0 + r * x, c.1 + r * y));
                        }
                    }
                }
            }
            last = end_of(step);
            add(last);
        }
    }
    b
}

fn add_edge(node: &Sexp, frame: Option<(f64, f64, f64)>, out: &mut FabSource) {
    if extract_layer_atom(node) != Some("Edge.Cuts") {
        return;
    }
    let Some((start, steps)) = drawing_path(node) else {
        out.unread_edges = true;
        return;
    };
    let place = |(x, y): Pt| match frame {
        Some((fx, fy, turn)) => {
            let (s, c) = turn.to_radians().sin_cos();
            (fx + x * c + y * s, -(fy - x * s + y * c))
        }
        None => (x, -y),
    };
    out.edges.push(Stroke {
        start: place(start),
        steps: steps.iter().map(|step| match *step {
            Step::Line(p) => Step::Line(place(p)),
            Step::Arc(m, e) => Step::Arc(place(m), place(e)),
        }).collect(),
        width: extract_stroke_width(node),
    });
}

/// Absolute paste clearance and the share of each dimension inherit independently.
/// As for mask, a zero override meant "inherit" through KiCad 8.
#[derive(Clone, Copy, Default)]
struct Margins {
    mask: f64,
    paste: f64,
    ratio: f64,
    old: bool,
}

impl Margins {
    fn board(setup: Option<&Sexp>, old: bool) -> Self {
        let get = |key| setup.and_then(|s| number(s, key)).unwrap_or_default();
        Self {
            mask: get("pad_to_mask_clearance"),
            paste: get("pad_to_paste_clearance"),
            ratio: get("pad_to_paste_clearance_ratio"),
            old,
        }
    }

    fn local(self, node: &Sexp) -> Self {
        let get = |key| number(node, key).filter(|m| !self.old || *m != 0.0);
        Self {
            mask: get("solder_mask_margin").unwrap_or(self.mask),
            paste: get("solder_paste_margin").unwrap_or(self.paste),
            ratio: get("solder_paste_margin_ratio").or_else(|| get("solder_paste_ratio")).unwrap_or(self.ratio),
            ..self
        }
    }

    /// Apply both margins before turning the pad. Only a uniform polygon offset can
    /// use the round pen. KiCad uses the X margin for custom and trapezoid pads.
    fn stencil(self, mut land: Land, out: &mut FabSource) -> Option<(Land, f64)> {
        let grow = |size| self.paste + crate::text::nm(size * self.ratio) / 1e6;
        let (x, y) = (grow(land.w), grow(land.h));
        if !x.is_finite() || !y.is_finite() {
            out.paste.unread = true;
            return None;
        }
        if !land.can_shrink() {
            if x < 0.0 {
                out.paste.unread = true;
                return None;
            }
            return Some((land, x));
        }
        let (w, h) = (land.w + 2.0 * x, land.h + 2.0 * y);
        if w <= SAME || h <= SAME {
            out.collapsed_paste = true;
            return None;
        }
        if x == y {
            return Some((land, x));
        }
        if x > 0.0 && land.shape == Shape::Rect {
            land.shape = Shape::Rounded { radius: (x / w.min(h)).min(0.5), cut: 0.0, corners: [false; 4] };
        }
        (land.w, land.h) = (w, h);
        Some((land, 0.0))
    }
}

fn add_pad(pad: &Sexp, frame: (f64, f64, f64), names: &HashMap<&str, usize>, margins: Margins, book: &Book, wires: &mut Vec<Conductor>, out: &mut FabSource) {
    let Some([_, _, kind, shape, ..]) = pad.as_list() else { return };
    // A pad's saved angle is its total angle on the board, counter-clockwise.
    let (lx, ly, turn) = extract_at(pad).unwrap_or((0.0, 0.0, 0.0));
    let center = fp_local_to_board(frame.0, frame.1, frame.2, lx, ly);
    let plated = kind.as_atom() != Some("np_thru_hole");
    let on: Vec<&str> = pad.find_first("layers").and_then(|l| l.as_list()).unwrap_or(&[]).iter().skip(1)
        .filter_map(|l| l.as_atom()).collect();
    let last = names.values().copied().max().unwrap_or(0);
    let mut copper: Vec<usize> = on.iter().flat_map(|l| match *l {
        "*.Cu" => (0..=last).collect(),
        "F&B.Cu" => vec![0, last],
        name => names.get(name).copied().into_iter().collect::<Vec<_>>(),
    }).collect();
    copper.sort_unstable();
    copper.dedup();
    let land = |layer: usize| read_land(pad, shape.as_atom()?, own_layer(pad, layer, last, names), turn);
    if plated {
        for &l in &copper {
            let simplified = |land: &Land| matches!(land.shape, Shape::Rounded { .. } | Shape::Drawn(_));
            out.pads.entry((center.x, center.y, l)).or_default().push_back(PadCopper { land: land(l).filter(simplified), conductor: wires.len() });
        }
    }
    let drill = pad.find_first("drill").and_then(|d| d.as_list()).unwrap_or(&[]);
    let sizes: Vec<f64> = drill.iter().skip(1).filter_map(|v| v.as_f64()).filter(|v| *v > 0.0).collect();
    let hole = sizes.first().map(|&w| {
        let h = sizes.get(1).copied().unwrap_or(w);
        let half = (w.max(h) - w.min(h)) * 0.5;
        let a = (if w > h { turn } else { turn - 90.0 }).to_radians();
        (w, h, (half * a.cos(), half * a.sin()))
    });
    if let Some(&first) = copper.first() {
        let through = kind.as_atom() == Some("thru_hole");
        // To the nanometre, as KiCad does. The router's own unit is a hundred times larger.
        let (s, c) = frame.2.to_radians().sin_cos();
        let nm = |v: f64| (v * 1e6).round() / 1e6;
        let at = (nm(frame.0) + nm(lx * c + ly * s), -nm(frame.1) - nm(ly * c - lx * s));
        let rule = if through { Rule::read(pad, &copper, (0, last), names) } else { Rule::default() };
        let (w, h, (dx, dy)) = hole.unwrap_or_default();
        let wall = Ink { pts: vec![(at.0 - dx, at.1 - dy), (at.0 + dx, at.1 + dy)], filled: false, pen: w.min(h) };
        wires.push(Conductor {
            kind: Kind::Pad,
            net: net_of(pad),
            pieces: copper.iter().map(|&layer| {
                let own = if rule.conditional.contains(&layer) { None } else { land(layer) };
                Piece { layer, ink: own.map_or_else(|| vec![wall.clone()], |l| l.copper(at)) }
            }).collect(),
            lands: rule.conditional.iter().filter_map(|&layer| Some(Piece { layer, ink: land(layer)?.copper(at) })).collect(),
            // KiCad takes a pad without a plated hole for its first layer only.
            span: if through { (0, last) } else { (first, first) },
            rule,
        });
    }
    // A pad on technical layers alone already describes the opening itself.
    let margins = if copper.is_empty() { Margins::default() } else { margins.local(pad) };
    for (side, layer) in [0, last].into_iter().enumerate() {
        let front = side == 0;
        if on.iter().any(|l| book.matches(l, SILK[side])) {
            if let Some(land) = land(layer) {
                out.silk_pads.push(Opening { center, land, grow: 0.0, front });
            } else {
                out.silk.unread = true;
            }
        }
        if on.iter().any(|l| book.matches(l, PASTE[side])) {
            if let Some(land) = land(layer) {
                if let Some((land, grow)) = margins.stencil(land, out) {
                    out.paste_pads.push(Opening { center, land, grow, front });
                }
            } else {
                out.paste.unread = true;
            }
        }
        let side = if front { "F.Mask" } else { "B.Mask" };
        if !on.iter().any(|l| *l == "*.Mask" || *l == side) {
            continue;
        }
        let Some(land) = land(layer) else {
            out.unread_land = true;
            continue;
        };
        let grow = margins.mask;
        out.unshrunk_mask |= grow < 0.0 && !land.can_shrink();
        out.openings.push(Opening { center, land, grow, front });
    }
    let Some((w, h, half)) = hole else { return };
    let half_slot = ((w - h).abs() > 1e-4).then_some(half);
    out.holes.push(PadHole { center, diameter: w.min(h), half_slot, plated });
    if plated {
        return;
    }
    // Drilled away completely, as in KiCad's own plots.
    let gone = |l: &Land| {
        l.offset == (0.0, 0.0) && (l.w - w).abs() < 1e-4 && (l.h - h).abs() < 1e-4
            && match l.shape {
                Shape::Circle | Shape::Oval => true,
                Shape::Rounded { radius, cut, .. } => cut == 0.0 && radius >= 0.5 - 1e-4,
                _ => false,
            }
    };
    let mut bare = Vec::new();
    for l in copper {
        match land(l) {
            Some(land) if gone(&land) => {}
            Some(land) => bare.push((l, land)),
            None => out.unread_land = true,
        }
    }
    out.bare.push(BareLand { center, copper: bare });
}

/// The part of a KiCad 9 padstack that differs from the pad or via itself on this layer.
pub fn own_layer<'a, 's, K>(node: &'s Sexp<'a>, layer: usize, last: usize, names: &HashMap<K, usize>) -> Option<&'s Sexp<'a>>
where
    K: std::borrow::Borrow<str> + std::hash::Hash + Eq,
{
    let named = |want: &dyn Fn(&str) -> bool| {
        node.find_first("padstack")?.as_list()?.iter()
            .find(|n| n.is_head("layer") && n.as_list().and_then(|l| l.get(1)?.as_atom()).is_some_and(want))
    };
    named(&|n| names.get(n) == Some(&layer))
        .or_else(|| if layer > 0 && layer < last { named(&|n| n == "Inner") } else { None })
}

fn read_land(pad: &Sexp, shape: &str, own: Option<&Sexp>, turn: f64) -> Option<Land> {
    let pick = |key: &str| own.and_then(|o| o.find_first(key)).or_else(|| pad.find_first(key));
    let share = |key: &str, default: f64| {
        pick(key).and_then(|n| n.as_list()?.get(1)?.as_f64()).unwrap_or(default).clamp(0.0, 0.5)
    };
    let cut_here = |n: &Sexp| {
        number(n, "chamfer_ratio").is_some_and(|r| r > 0.0) || n.find_first("chamfer").and_then(|c| c.as_list()).is_some_and(|c| c.len() > 1)
    };
    // A padstack layer that names a shape starts without cut corners.
    let own_shape = own.and_then(|o| o.find_first("shape")?.as_list()?.get(1)?.as_atom());
    let chamfered = own.is_some_and(cut_here) || own_shape.is_none() && cut_here(pad);
    let shape = if chamfered { "roundrect" } else { own_shape.unwrap_or(shape) };
    let (w, h) = own.and_then(|o| extract_xy(o, "size")).or_else(|| extract_xy(pad, "size"))?;
    let h = if shape == "circle" { w } else { h };
    let shape = match shape {
        "circle" => Shape::Circle,
        "oval" => Shape::Oval,
        "rect" => Shape::Rect,
        "roundrect" => {
            let named = pick("chamfer").and_then(|c| c.as_list()).unwrap_or(&[]);
            let corners = ["top_right", "bottom_right", "bottom_left", "top_left"]
                .map(|c| named.iter().any(|n| n.as_atom() == Some(c)));
            let cut = if chamfered { share("chamfer_ratio", 0.2) } else { 0.0 };
            Shape::Rounded { radius: share("roundrect_rratio", 0.25), cut, corners }
        }
        "trapezoid" => {
            // A padstack layer has its own, or none.
            let (dx, dy) = extract_xy(own.unwrap_or(pad), "rect_delta").unwrap_or((0.0, 0.0));
            let (x, y, dx, dy) = (w * 0.5, h * 0.5, dx * 0.5, dy * 0.5);
            let pts = vec![(-x - dy, y + dx), (x + dy, y - dx), (x - dy, -y + dx), (-x + dy, -y - dx)];
            Shape::Drawn(vec![Ink { pts, filled: true, pen: 0.0 }])
        }
        "custom" => {
            let anchor = pick("options").and_then(|o| o.find_first("anchor")?.as_list()?.get(1)?.as_atom());
            let shape = if anchor == Some("rect") { Shape::Rect } else { Shape::Circle };
            let h = if anchor == Some("rect") { h } else { w };
            let mut parts = Land { w, h, shape, offset: (0.0, 0.0), turn: 0.0 }.ink(0.0);
            // That turned Y up, and the drawing has it down.
            parts.iter_mut().flat_map(|p| &mut p.pts).for_each(|p| p.1 = -p.1);
            // KiCad adds the drawing of a padstack layer to the pad's.
            let drawn = [Some(pad), own].into_iter().flatten().filter_map(|n| n.find_first("primitives")?.as_list());
            for node in drawn.flat_map(|p| &p[1..]) {
                // Only guides for KiCad's own drawing.
                if !matches!(node.head(), Some("gr_bbox" | "gr_vector")) {
                    parts.push(primitive(node)?);
                }
            }
            Shape::Drawn(parts)
        }
        _ => return None,
    };
    // A padstack layer has its own offset, or none.
    let offset = own.or_else(|| pad.find_first("drill")).and_then(|n| extract_xy(n, "offset")).unwrap_or((0.0, 0.0));
    let sized = w > 0.0 && h > 0.0;
    (sized || matches!(shape, Shape::Drawn(_))).then_some(Land { w, h, shape, offset, turn })
}

/// Whether a drawing is filled, and its pen. Without `fill`, KiCad fills polygons and closed
/// drawings without a line.
pub fn filling(node: &Sexp) -> (bool, f64) {
    let width = node.find_first("stroke").and_then(|s| number(s, "width")).or_else(|| number(node, "width")).unwrap_or(0.0);
    let kind = node.head().and_then(|h| h.get(3..)).unwrap_or("");
    let filled = match (kind, node.find_first("fill").and_then(|f| f.as_list()?.get(1)?.as_atom())) {
        ("poly" | "rect" | "circle", Some(fill)) => !matches!(fill, "no" | "none"),
        ("poly", None) => true,
        ("rect" | "circle", None) => width <= 0.0,
        _ => false,
    };
    (filled, if width > 0.0 { width } else if filled { 0.0 } else { 0.1 })
}

/// A drawing in a custom pad.
fn primitive(node: &Sexp) -> Option<Ink> {
    let (filled, pen) = filling(node);
    let (start, steps) = drawing_path(node)?;
    Some(Ink { pts: flatten(start, &steps, 0.0005), filled, pen })
}

/// The drill the router gave a via that has none in the file, after `before` others at its centre.
fn loaded_drill(board: &Board, at: IntPoint, before: usize) -> Option<f64> {
    board.items.iter().filter_map(|item| match item.kind {
        ItemKind::Via { center, padstack_idx, from_layer, .. } if item.alive && center == at => {
            Some(via_drill(board, &board.padstacks[padstack_idx], from_layer))
        }
        _ => None,
    }).nth(before)
}

/// A setting that is on: `(free)` or `(free yes)`.
fn is_set(node: &Sexp, key: &str) -> bool {
    node.find_first(key).and_then(|n| n.as_list()).is_some_and(|l| !matches!(l.get(1).and_then(|v| v.as_atom()), Some("no" | "false")))
}

/// A track, straight or curved, and its layer.
pub fn track(node: &Sexp, copper: impl Fn(&str) -> Option<usize>) -> Option<(usize, Stroke)> {
    // One that also opens the mask lists both layers.
    let layer = ["layer", "layers"].iter().filter_map(|k| node.find_first(k)?.as_list())
        .flat_map(|l| &l[1..]).find_map(|l| copper(l.as_atom()?))?;
    let ((x, y), step) = if node.is_head("arc") {
        let (s, m, e) = arc_points(node)?;
        (s, Step::Arc((m.0, -m.1), (e.0, -e.1)))
    } else {
        let e = extract_xy(node, "end")?;
        (extract_xy(node, "start")?, Step::Line((e.0, -e.1)))
    };
    Some((layer, Stroke { start: (x, -y), steps: vec![step], width: number(node, "width").unwrap_or(0.0) }))
}

/// Whether KiCad covers a via with solder mask on this side, when this says so: a list of the
/// covered sides, or an answer for each side.
fn tented(node: &Sexp, side: &str) -> Option<bool> {
    let list = node.find_first("tenting")?;
    match list.find_first(side) {
        Some(own) => match own.as_list()?.get(1)?.as_atom()? {
            "yes" => Some(true),
            "no" => Some(false),
            _ => None,
        },
        None if list.as_list()?.iter().skip(1).any(|n| n.as_list().is_some()) => None,
        None => Some(list.as_list()?.iter().skip(1).any(|n| n.as_atom() == Some(side))),
    }
}

/// Anything drawn on, or also on, a solder mask layer. A rule area draws nothing, and neither do
/// the `private` layers of a footprint.
fn on_mask(node: &Sexp, private: &[Sexp]) -> bool {
    let is_private = |n: &Sexp| private.iter().any(|p| p.as_atom() == n.as_atom());
    node.find_first("keepout").is_none() && ["layer", "layers"].iter().filter_map(|k| node.find_first(k)?.as_list())
        .any(|l| l.iter().skip(1).any(|n| matches!(n.as_atom(), Some("F.Mask" | "B.Mask" | "*.Mask" | "F&B.Mask")) && !is_private(n)))
}

/// KiCad keeps hidden fields and footprint text but forces board text visible.
/// It also plots text boxes regardless of a legacy hide flag in their effects.
pub fn hidden(node: &Sexp) -> bool {
    if !matches!(node.head(), Some("fp_text" | "property")) {
        return false;
    }
    let says = |n: &Sexp, skip: usize| {
        n.as_list().unwrap_or(&[]).iter().skip(skip).any(|a| a.as_atom() == Some("hide"))
            || n.find_first("hide").and_then(|h| h.as_list()?.get(1)?.as_atom()) == Some("yes")
    };
    // The kind and the text itself come first, before KiCad 8 with `locked` between them.
    let word = |i: usize| node.as_list()?.get(i)?.as_atom();
    let text = if word(2) == Some("locked") && word(3).is_some() { 3 } else { 2 };
    says(node, text + 1) || node.find_first("effects").is_some_and(|e| says(e, 1))
}

fn machined(node: &Sexp) -> bool {
    ["backdrill", "tertiary_drill", "front_post_machining", "back_post_machining"].iter().any(|k| node.find_first(k).is_some())
}

/// KiCad 5 leaves a via's drill out when it is the net class's own. By net name and number.
fn class_drills(pcb: &Sexp) -> HashMap<String, (Option<f64>, Option<f64>)> {
    let word = |n: &Sexp, i: usize| n.as_list().and_then(|l| l.get(i)?.as_atom()).map(str::to_string);
    let mut by_net = HashMap::new();
    let mut default = None;
    for class in pcb.find_all("net_class") {
        let drills = (number(class, "via_drill"), number(class, "uvia_drill"));
        if word(class, 1).as_deref() == Some("Default") {
            default = Some(drills);
        }
        by_net.extend(class.find_all("add_net").filter_map(|n| Some((word(n, 1)?, drills))));
    }
    let Some(default) = default else { return HashMap::new() };
    let mut out: HashMap<_, _> = pcb.find_all("net")
        .filter_map(|n| Some((word(n, 1)?, by_net.get(&word(n, 2)?).copied().unwrap_or(default)))).collect();
    out.insert(String::new(), default);
    out
}

impl FabSource {
    fn artwork(&mut self, node: &Sexp, owner: Option<&Owner>, book: &Book) {
        if !node.is_head("zone") {
            self.drawn.add(node, owner, book);
        } else if node.find_first("keepout").is_some() {
            return;
        }
        self.silk.add_faces(node, SILK, owner, book);
        self.paste.add_faces(node, PASTE, owner, book);
    }
}

/// KiCad's own names, which win over a name the user has given another layer.
pub fn is_own_name(name: &str) -> bool {
    [".Cu", ".Mask", ".Paste", ".SilkS", ".Silkscreen", ".Adhes", ".CrtYd", ".Fab", ".User"].iter().any(|end| name.ends_with(end))
        || name.starts_with("User.") || matches!(name, "Edge.Cuts" | "Margin" | "Rescue")
}

/// `board` is the same board as the router loaded it, and `input` its file before any routing,
/// which has the project beside it.
pub fn read(path: &Path, input: &Path, board: &Board) -> Result<FabSource, String> {
    let layers: Vec<&str> = board.layers.iter().map(|l| l.name.as_str()).collect();
    let text = fs::read_to_string(path).map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
    let roots = parse_kicad(&text)?;
    let pcb = roots.iter().find(|n| n.is_head("kicad_pcb"))
        .ok_or_else(|| "Missing top-level (kicad_pcb ...) form".to_string())?;
    let mut names: HashMap<&str, usize> = layers.iter().enumerate().map(|(i, n)| (*n, i)).collect();
    for row in pcb.find_first("layers").and_then(|l| l.as_list()).unwrap_or(&[]).iter().skip(1) {
        let Some([_, name, _, alias, ..]) = row.as_list() else { continue };
        if let (Some(&i), Some(alias)) = (name.as_atom().and_then(|n| names.get(n)), alias.as_atom()) {
            if !is_own_name(alias) {
                names.entry(alias).or_insert(i);
            }
        }
    }
    let mut out = FabSource::default();
    let book = Book::read(pcb, &names, layers.len().saturating_sub(1), project_variables(input));
    let mut wires: Vec<Conductor> = Vec::new();
    let classes = class_drills(pcb);
    let last = layers.len().saturating_sub(1);
    let setup = pcb.find_first("setup");
    let old = number(pcb, "version").is_some_and(|v| v <= 20_240_201.0);
    let margins = Margins::board(setup, old);
    out.mask_web = setup.and_then(|s| number(s, "solder_mask_min_width")).unwrap_or(0.0);
    // KiCad 8 and older had one answer for the whole board, among the plot settings.
    let open_vias = setup.and_then(|s| s.find_first("pcbplotparams")?.find_first("viasonmask")?.as_list()?.get(1)?.as_atom())
        .is_some_and(|v| matches!(v, "yes" | "true"));
    let covered = ["front", "back"].map(|side| setup.and_then(|s| tented(s, side)).unwrap_or(!open_vias));
    for node in pcb.as_list().unwrap_or(&[]).iter().skip(1) {
        match node.head().unwrap_or("") {
            "footprint" | "module" => {
                let frame = extract_at(node).unwrap_or((0.0, 0.0, 0.0));
                let margins = margins.local(node);
                let owner = Owner::new(node);
                let private = node.find_first("private_layers").and_then(|l| l.as_list()).unwrap_or(&[]);
                for part in node.as_list().unwrap_or(&[]).iter().skip(1) {
                    match part.head().unwrap_or("") {
                        "pad" => {
                            out.machining |= machined(part);
                            add_pad(part, frame, &names, margins, &book, &mut wires, &mut out);
                        }
                        head if head.starts_with("fp_") || matches!(head, "dimension" | "property" | "zone" | "table" | "barcode") => {
                            out.other_openings |= on_mask(part, private) && !hidden(part);
                            add_edge(part, Some(frame), &mut out);
                            out.artwork(part, Some(&owner), &book);
                        }
                        _ => {}
                    }
                }
            }
            "via" => {
                let Some((x, y, _)) = extract_at(node) else { continue };
                let on: Vec<&str> = node.find_first("layers").and_then(|l| l.as_list()).unwrap_or(&[]).iter().skip(1)
                    .filter_map(|l| l.as_atom()).collect();
                let is = |word: &str| node.as_list().unwrap_or(&[]).iter().any(|a| a.as_atom() == Some(word));
                let micro = is("micro");
                let special = micro || is("blind") || is("buried");
                let span: Vec<usize> = on.iter().filter_map(|l| names.get(l).copied()).collect();
                let (from_layer, to_layer) = match span[..] {
                    _ if on.is_empty() && !special => (0, last),
                    [a, b] if a != b && on.len() == 2 => (a.min(b), a.max(b)),
                    _ => return Err(format!(
                        "The via at X {x}, Y {y} in the board file joins layers \"{}\", which are not two copper layers of this board. Correct it in KiCad before exporting fabrication files",
                        on.join(" and ")
                    )),
                };
                let net = node.find_first("net").and_then(|n| n.as_list()?.get(1)?.as_atom()).unwrap_or("");
                let class = classes.get(net).or_else(|| classes.get("")).and_then(|c| if micro { c.1 } else { c.0 });
                out.machining |= machined(node);
                out.other_openings |= [("front", from_layer == 0, covered[0]), ("back", to_layer == last, covered[1])].into_iter()
                    .any(|(side, reaches, board)| reaches && !tented(node, side).unwrap_or(board));
                let drill = number(node, "drill").or(class).filter(|d| *d > 0.0);
                let sizes: Vec<Option<f64>> = (0..=last)
                    .map(|l| number(own_layer(node, l, last, &names)?, "size").filter(|d| *d > 0.0)).collect();
                let through: Vec<usize> = (from_layer..=to_layer).collect();
                let center = fp_local_to_board(0.0, 0.0, 0.0, x, y);
                let rule = Rule::read(node, &through, (from_layer, to_layer), &names);
                let hole = || drill.or_else(|| loaded_drill(board, center, out.vias.iter().filter(|v| v.center == center).count())).unwrap_or(0.0);
                let round = |layer: usize, pen: f64| Piece { layer, ink: vec![Ink { pts: vec![(x, -y)], filled: false, pen }] };
                let land = |layer: usize| sizes[layer].or_else(|| number(node, "size")).unwrap_or(0.0);
                let conductor = wires.len();
                wires.push(Conductor {
                    kind: if is_set(node, "free") { Kind::FreeVia } else { Kind::Via },
                    net: net_of(node),
                    pieces: through.iter().map(|&l| round(l, if rule.conditional.contains(&l) { hole() } else { land(l) })).collect(),
                    lands: rule.conditional.iter().map(|&l| round(l, land(l))).collect(),
                    span: (from_layer, to_layer),
                    rule,
                });
                out.vias.push(FileVia { center, drill, from_layer, to_layer, sizes, conductor });
            }
            "segment" | "arc" => {
                out.other_openings |= on_mask(node, &[]);
                let Some((layer, stroke)) = track(node, |l| names.get(l).copied()) else { continue };
                // Within 10 nm, since a whole land can depend on whether the track reaches the hole.
                let pts = flatten(stroke.start, &stroke.steps, 0.00001);
                let ink = vec![Ink { pts, filled: false, pen: stroke.width }];
                wires.push(Conductor {
                    kind: Kind::Track, net: net_of(node), pieces: vec![Piece { layer, ink }], span: (layer, layer), rule: Rule::default(), lands: Vec::new(),
                });
                if node.is_head("arc") {
                    out.arcs.push((layer, stroke));
                }
            }
            head if head.starts_with("gr_") || matches!(head, "dimension" | "target" | "zone" | "table" | "barcode") => {
                out.other_openings |= on_mask(node, &[]);
                add_edge(node, None, &mut out);
                out.artwork(node, None, &book);
            }
            _ => {}
        }
    }
    out.unused = unused(&wires);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sexp::parse;

    fn arc(text: &str) -> (Pt, Pt, Pt) {
        let nodes = parse(text).unwrap();
        arc_points(&nodes[0]).unwrap()
    }

    fn near(a: Pt, b: Pt) {
        assert!((a.0 - b.0).hypot(a.1 - b.1) < 1e-9, "{a:?} is not {b:?}");
    }

    #[test]
    fn kicad_5_arcs_turn_clockwise_on_the_screen() {
        let (s, m, e) = arc("(gr_arc (start 20 20) (end 10 20) (angle 180) (layer Edge.Cuts))");
        near(s, (10.0, 20.0));
        near(m, (20.0, 10.0));
        near(e, (30.0, 20.0));
        let (s, _, e) = arc("(gr_arc (start 0 0) (end 5 0) (angle -90))");
        near(s, (5.0, 0.0));
        near(e, (0.0, -5.0));
        let (s, m, e) = arc("(gr_arc (start 0 0) (end 5 0) (angle 360))");
        near(m, (-5.0, 0.0));
        assert_eq!(s, e);
    }

    #[test]
    fn arcs_keep_their_direction_and_long_way_round() {
        let (c, r, sweep) = arc_circle((1.0, 0.0), (0.0, 1.0), (-1.0, 0.0)).unwrap();
        near(c, (0.0, 0.0));
        assert!((r - 1.0).abs() < 1e-9 && (sweep - std::f64::consts::PI).abs() < 1e-9);
        let (_, _, sweep) = arc_circle((1.0, 0.0), (-1.0, 0.0), (0.0, 1.0)).unwrap();
        assert!((sweep + 1.5 * std::f64::consts::PI).abs() < 1e-9);
        let half = Stroke { start: (0.6, 0.8), steps: vec![Step::Arc((0.0, 1.0), (-1.0, 0.0))], width: 0.1 };
        let (lo, hi) = bounds(&[half]).unwrap();
        near(lo, (-1.0, 0.0));
        near(hi, (0.6, 1.0));
        assert!(arc_circle((0.0, 0.0), (5.0, 0.0), (10.0, 0.0)).is_none());
        let circle = flatten((1.0, 0.0), &[Step::Arc((-1.0, 0.0), (1.0, 0.0))], 0.001);
        assert!(circle.len() > 50 && circle.iter().all(|p| (p.0.hypot(p.1) - 1.0).abs() < 1e-9));
    }

    #[test]
    fn lands_follow_their_own_layer_corners_and_offset() {
        let nodes = parse("(pad \"\" np_thru_hole roundrect (at 0 0) (size 10 6) (drill 2 (offset 1 0)) (layers *.Cu) (roundrect_rratio 0.25)
            (padstack (mode front_inner_back) (layer \"Inner\" (shape rect) (size 4 4)) (layer \"B.Cu\" (shape circle) (size 3 3))))").unwrap();
        let names = HashMap::from([("F.Cu", 0), ("In1.Cu", 1), ("B.Cu", 2)]);
        let land = |l| read_land(&nodes[0], "roundrect", own_layer(&nodes[0], l, 2, &names), 90.0).unwrap();
        assert_eq!((land(0).w, land(1).w, land(2).w), (10.0, 4.0, 3.0));
        assert_eq!([land(1).shape, land(2).shape], [Shape::Rect, Shape::Circle]);
        // Turned a quarter: the offset along +X now points up. Other layers do not inherit it.
        near(land(1).ink(0.0)[0].pts.iter().fold((0.0, 0.0), |s, p| (s.0 + p.0 / 4.0, s.1 + p.1 / 4.0)), (0.0, 0.0));
        let top = land(0).ink(0.05).remove(0).pts;
        assert!((top.iter().map(|p| p.1).fold(0.0, f64::max) - 6.05).abs() < 1e-9);
        let corner = (3.0_f64, 6.0_f64);
        assert!(top.iter().all(|p| (p.0 - corner.0).hypot(p.1 - corner.1) > 0.5));
    }

    #[test]
    fn rounded_and_mixed_drawings_are_closed() {
        let nodes = parse("(gr_rect (start 0 0) (end 10 6) (radius 1)) (gr_poly (pts (xy 0 0) (arc (start 4 0) (mid 5 1) (end 4 2)) (xy 0 2)))").unwrap();
        for node in &nodes {
            let (start, steps) = drawing_path(node).unwrap();
            assert!(same(end_of(steps.last().unwrap()), start));
        }
        let (start, steps) = drawing_path(&nodes[0]).unwrap();
        assert_eq!(steps.iter().filter(|s| matches!(s, Step::Arc(..))).count(), 4);
        assert!(flatten(start, &steps, 0.001).iter().all(|p| p.0 > -1e-9 && p.0 < 10.0 + 1e-9 && p.1 > -1e-9 && p.1 < 6.0 + 1e-9));
    }
}
