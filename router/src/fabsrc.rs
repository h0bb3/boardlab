// SPDX-License-Identifier: GPL-3.0-only
// What the board file itself says about holes and Edge.Cuts, for the fabrication export.
// Copyright (C) 2026 BoardLab contributors. Licensed under GPL-3.0-only.

//! The router keeps a simplified board: round holes, through vias, one outline polygon, and
//! unplated holes only as keepouts. A manufacturer needs the originals, so the exporter reads
//! them from the `.kicad_pcb` again. Coordinates are millimetres with Y up.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::Path;

use crate::geom::IntPoint;
use crate::kicad::{
    extract_at, extract_layer_atom, extract_stroke_width, extract_xy, fp_local_to_board,
};
use crate::sexp::{parse, Sexp};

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

/// The copper of a pad on one layer: a rectangle with corners of radius `r`, which also covers
/// circles and ovals. `offset` and `turn` are as in the file, with Y down.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Land {
    w: f64,
    h: f64,
    r: f64,
    offset: Pt,
    turn: f64,
}

impl Land {
    /// The outline from the hole's centre, `grow` mm larger on every side.
    pub fn outline(&self, grow: f64) -> Vec<Pt> {
        let (hw, hh) = (self.w * 0.5 + grow, self.h * 0.5 + grow);
        let r = (self.r + grow).min(hw).min(hh);
        let path = rounded_path((-hw, -hh), (hw, hh), r);
        let Some((start, steps)) = closed(path) else { return Vec::new() };
        let (s, c) = self.turn.to_radians().sin_cos();
        let mut pts: Vec<Pt> = flatten(start, &steps, 0.0005).into_iter().map(|(x, y)| {
            let (x, y) = (x + self.offset.0, y + self.offset.1);
            (x * c + y * s, x * s - y * c)
        }).collect();
        pts.pop(); // The same as the first.
        pts
    }
}

/// An unplated pad can still have copper around the hole and an opening in the solder mask.
#[derive(Debug, Clone)]
pub struct BareLand {
    pub center: IntPoint,
    pub copper: Vec<(usize, Land)>,
    pub front_mask: Option<Land>,
    pub back_mask: Option<Land>,
}

/// What the router's own pad lacks: the exact copper when the corners are rounded, where the
/// router has an octagon around it, and whether the solder mask opens on this side.
#[derive(Debug, Clone)]
pub struct PadLayer {
    pub land: Option<Land>,
    pub open: bool,
}

#[derive(Debug, Clone)]
pub struct FileVia {
    pub center: IntPoint,
    pub drill: Option<f64>,
    pub from_layer: usize,
    pub to_layer: usize,
    /// The diameter on each layer that has one of its own.
    pub sizes: Vec<Option<f64>>,
}

#[derive(Debug, Default)]
pub struct FabSource {
    pub edges: Vec<Stroke>,
    pub holes: Vec<PadHole>,
    pub bare: Vec<BareLand>,
    pub vias: Vec<FileVia>,
    /// The plated and surface-mount pads at a point and layer, in file order.
    pub pads: HashMap<(i32, i32, usize), VecDeque<PadLayer>>,
    /// Something on Edge.Cuts, such as text, that is not a drawing this can read.
    pub unread_edges: bool,
    /// An unplated pad whose copper has a shape this cannot read.
    pub unread_land: bool,
    /// Counterbores, countersinks and backdrills, which these files cannot describe.
    pub machining: bool,
}

const SAME: f64 = 1e-6;

fn same(a: Pt, b: Pt) -> bool {
    (a.0 - b.0).abs() < SAME && (a.1 - b.1).abs() < SAME
}

fn number(node: &Sexp, key: &str) -> Option<f64> {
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

fn end_of(step: &Step) -> Pt {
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
    Some(rounded_path((x0, y0), (x1, y1), r))
}

fn rounded_path((x0, y0): Pt, (x1, y1): Pt, r: f64) -> Vec<Step> {
    if r <= SAME {
        return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)].map(Step::Line).to_vec();
    }
    let k = r * (1.0 - std::f64::consts::FRAC_1_SQRT_2);
    let mut path = Vec::new();
    for (from, mid, to) in [
        ((x1 - r, y0), (x1 - k, y0 + k), (x1, y0 + r)),
        ((x1, y1 - r), (x1 - k, y1 - k), (x1 - r, y1)),
        ((x0 + r, y1), (x0 + k, y1 - k), (x0, y1 - r)),
        ((x0, y0 + r), (x0 + k, y0 + k), (x0 + r, y0)),
    ] {
        follow(&mut path, Step::Line(from));
        path.push(Step::Arc(mid, to));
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
    if same(s, e) {
        // A whole circle: the middle is straight across.
        let c = ((s.0 + m.0) * 0.5, (s.1 + m.1) * 0.5);
        let r = (s.0 - c.0).hypot(s.1 - c.1);
        return (r > SAME).then_some((c, r, std::f64::consts::TAU));
    }
    let (bx, by) = (m.0 - s.0, m.1 - s.1);
    let (cx, cy) = (e.0 - s.0, e.1 - s.1);
    let cross = bx * cy - by * cx;
    let (b2, c2) = (bx * bx + by * by, cx * cx + cy * cy);
    // The height of the middle over the chord: under 0.1 µm the arc is a line.
    if cross.abs() < 1e-4 * c2.sqrt() {
        return None;
    }
    let (ux, uy) = ((cy * b2 - by * c2) / (2.0 * cross), (bx * c2 - cx * b2) / (2.0 * cross));
    let r = ux.hypot(uy);
    let (a0, a1) = ((-uy).atan2(-ux), (cy - uy).atan2(cx - ux));
    let sweep = if cross > 0.0 {
        (a1 - a0).rem_euclid(std::f64::consts::TAU)
    } else {
        -(a0 - a1).rem_euclid(std::f64::consts::TAU)
    };
    Some(((s.0 + ux, s.1 + uy), r, sweep))
}

/// The drawing as points, with at most `error` mm between a chord and its arc.
pub fn flatten(start: Pt, steps: &[Step], error: f64) -> Vec<Pt> {
    let mut out = vec![start];
    for step in steps {
        if let Step::Arc(m, e) = *step {
            let s = out[out.len() - 1];
            if let Some((c, r, sweep)) = arc_circle(s, m, e) {
                let chord = 2.0 * (1.0 - (error / r).min(0.5)).acos();
                let n = ((sweep.abs() / chord).ceil() as usize).clamp(4, 4096);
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

fn add_pad(pad: &Sexp, frame: (f64, f64, f64), names: &HashMap<&str, usize>, out: &mut FabSource) {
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
    if plated {
        for &l in &copper {
            let own = own_layer(pad, l, last, names);
            let kind = own.and_then(|o| o.find_first("shape")?.as_list()?.get(1)?.as_atom()).or(shape.as_atom());
            let land = if kind == Some("roundrect") { read_land(pad, "roundrect", own, turn) } else { None };
            let side = if l == 0 { "F.Mask" } else { "B.Mask" };
            let open = on.iter().any(|m| *m == "*.Mask" || *m == side);
            out.pads.entry((center.x, center.y, l)).or_default().push_back(PadLayer { land, open });
        }
    }
    let Some(drill) = pad.find_first("drill").and_then(|d| d.as_list()) else { return };
    let sizes: Vec<f64> = drill.iter().skip(1).filter_map(|v| v.as_f64()).filter(|v| *v > 0.0).collect();
    let Some(&w) = sizes.first() else { return };
    let h = sizes.get(1).copied().unwrap_or(w);
    let half_slot = ((w - h).abs() > 1e-4).then(|| {
        let half = (w.max(h) - w.min(h)) * 0.5;
        let a = (if w > h { turn } else { turn - 90.0 }).to_radians();
        (half * a.cos(), half * a.sin())
    });
    out.holes.push(PadHole { center, diameter: w.min(h), half_slot, plated });
    if plated {
        return;
    }
    let mut land = |layer: usize| {
        let read = read_land(pad, shape.as_atom()?, own_layer(pad, layer, last, names), turn);
        out.unread_land |= read.is_none();
        read
    };
    // Drilled away completely, as in KiCad's own plots.
    let gone = |l: &Land| {
        l.offset == (0.0, 0.0) && (l.w - w).abs() < 1e-4 && (l.h - h).abs() < 1e-4 && l.r >= w.min(h) * 0.5 - 1e-4
    };
    let copper = copper.into_iter().filter_map(|l| Some((l, land(l)?))).filter(|(_, l)| !gone(l)).collect();
    let front_mask = if on.iter().any(|l| matches!(*l, "*.Mask" | "F.Mask")) { land(0) } else { None };
    let back_mask = if on.iter().any(|l| matches!(*l, "*.Mask" | "B.Mask")) { land(last) } else { None };
    out.bare.push(BareLand { center, copper, front_mask, back_mask });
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
    let shape = own.and_then(|o| o.find_first("shape")?.as_list()?.get(1)?.as_atom()).unwrap_or(shape);
    let (w, h) = own.and_then(|o| extract_xy(o, "size")).or_else(|| extract_xy(pad, "size"))?;
    let short = w.min(h);
    let r = match shape {
        "circle" | "oval" => short * 0.5,
        "rect" if pick("rect_delta").is_none() => 0.0,
        "roundrect" if pick("chamfer").is_none() => {
            short * pick("roundrect_rratio")?.as_list()?.get(1)?.as_f64()?.clamp(0.0, 0.5)
        }
        _ => return None,
    };
    let h = if shape == "circle" { w } else { h };
    let r = if shape == "circle" { w * 0.5 } else { r };
    // A padstack layer has its own offset, or none.
    let offset = own.or_else(|| pad.find_first("drill")).and_then(|n| extract_xy(n, "offset")).unwrap_or((0.0, 0.0));
    (w > 0.0 && h > 0.0).then_some(Land { w, h, r, offset, turn })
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

/// `layers` are the copper layers of the loaded board, from the front.
pub fn read(path: &Path, layers: &[&str]) -> Result<FabSource, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
    let roots = parse(&text)?;
    let pcb = roots.iter().find(|n| n.is_head("kicad_pcb"))
        .ok_or_else(|| "Missing top-level (kicad_pcb ...) form".to_string())?;
    let mut names: HashMap<&str, usize> = layers.iter().enumerate().map(|(i, n)| (*n, i)).collect();
    for row in pcb.find_first("layers").and_then(|l| l.as_list()).unwrap_or(&[]).iter().skip(1) {
        let Some([_, name, _, alias, ..]) = row.as_list() else { continue };
        if let (Some(&i), Some(alias)) = (name.as_atom().and_then(|n| names.get(n)), alias.as_atom()) {
            names.insert(alias, i);
        }
    }
    let mut out = FabSource::default();
    let classes = class_drills(pcb);
    let last = layers.len().saturating_sub(1);
    for node in pcb.as_list().unwrap_or(&[]).iter().skip(1) {
        match node.head().unwrap_or("") {
            "footprint" | "module" => {
                let frame = extract_at(node).unwrap_or((0.0, 0.0, 0.0));
                for part in node.as_list().unwrap_or(&[]).iter().skip(1) {
                    match part.head().unwrap_or("") {
                        "pad" => {
                            out.machining |= machined(part);
                            add_pad(part, frame, &names, &mut out);
                        }
                        head if head.starts_with("fp_") || matches!(head, "dimension" | "property") => add_edge(part, Some(frame), &mut out),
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
                out.vias.push(FileVia {
                    center: fp_local_to_board(0.0, 0.0, 0.0, x, y),
                    drill: number(node, "drill").or(class).filter(|d| *d > 0.0),
                    from_layer,
                    to_layer,
                    sizes: (0..=last).map(|l| number(own_layer(node, l, last, &names)?, "size").filter(|d| *d > 0.0)).collect(),
                });
            }
            head if head.starts_with("gr_") || matches!(head, "dimension" | "target") => add_edge(node, None, &mut out),
            _ => {}
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!((land(0).w, land(0).r, land(1).w, land(1).r, land(2).w, land(2).r), (10.0, 1.5, 4.0, 0.0, 3.0, 1.5));
        // Turned a quarter: the offset along +X now points up. Other layers do not inherit it.
        near(land(1).outline(0.0).iter().fold((0.0, 0.0), |s, p| (s.0 + p.0 / 4.0, s.1 + p.1 / 4.0)), (0.0, 0.0));
        let top = land(0).outline(0.05);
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
