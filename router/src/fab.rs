// SPDX-License-Identifier: GPL-3.0-only
// BoardLab fabrication exporter: RS-274X Gerber layers + Excellon metric drill + manifest.
// Copyright (C) 2026 BoardLab contributors. Licensed under GPL-3.0-only.
// Modified 2026-12-29: plot positive silkscreen and stencil Gerbers on populated faces.

//! Generates standard RS-274X Gerber copper, mask, legend, paste and outline files plus
//! Excellon metric drill files from the internal `Board` geometry (works in both native Rust and
//! `wasm32-wasip1`). Holes and the board outline of a KiCad board come from the file itself.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fmt::Write as _;
use std::fs;
use std::path::Path;

use crate::board::{Board, ItemKind, PadShape, Padstack};
use crate::drawn::{Drawn, Mark};
use crate::fabsrc::{arc_circle, bounds, flatten, FabSource, FileVia, Land, Opening, Pt, Step, Stroke, WIDEST};
use crate::geom::IntPoint;
use crate::inspect::{fmt_f64, json_str, pt_mm, to_mm};

/// Formats millimetres as Gerber 4.6 integer coordinates (nanometres: 1 mm = 1_000_000).
fn gerber_coord(mm: f64) -> i64 {
    (mm * 1_000_000.0).round() as i64
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum ApertureKey {
    Circle(i64),       // diameter in um (rounded to 1 um)
    Rect(i64, i64),    // width, height in um
    Obround(i64, i64), // width, height in um
}

struct GerberLayer {
    function: String,
    filename: String,
    apertures: BTreeMap<ApertureKey, usize>,
    next_code: usize,
    body: String,
    current_ap: Option<usize>,
}

/// The pen a line is drawn with, in whole micrometres.
pub fn pen_width(width: f64) -> f64 {
    let width = if width > 0.0 { width } else { 0.1 };
    (width.max(0.001) * 1000.0).round() / 1000.0
}

impl GerberLayer {
    fn new(filename: String, function: String) -> Self {
        Self {
            function,
            filename,
            apertures: BTreeMap::new(),
            next_code: 10,
            body: String::with_capacity(16 * 1024),
            current_ap: None,
        }
    }

    fn aperture(&mut self, key: ApertureKey) -> usize {
        if let Some(&code) = self.apertures.get(&key) {
            return code;
        }
        let code = self.next_code;
        self.next_code += 1;
        self.apertures.insert(key, code);
        code
    }

    fn select(&mut self, code: usize) {
        if self.current_ap != Some(code) {
            let _ = writeln!(self.body, "D{code}*");
            self.current_ap = Some(code);
        }
    }

    fn flash_circle(&mut self, x_mm: f64, y_mm: f64, diam_mm: f64) {
        let d_um = (diam_mm.max(0.01) * 1000.0).round() as i64;
        let code = self.aperture(ApertureKey::Circle(d_um));
        self.select(code);
        let _ = writeln!(
            self.body,
            "X{}Y{}D03*",
            gerber_coord(x_mm),
            gerber_coord(y_mm)
        );
    }

    fn flash_rect(&mut self, x_mm: f64, y_mm: f64, w_mm: f64, h_mm: f64) {
        let w_um = (w_mm.max(0.01) * 1000.0).round() as i64;
        let h_um = (h_mm.max(0.01) * 1000.0).round() as i64;
        let code = self.aperture(ApertureKey::Rect(w_um, h_um));
        self.select(code);
        let _ = writeln!(
            self.body,
            "X{}Y{}D03*",
            gerber_coord(x_mm),
            gerber_coord(y_mm)
        );
    }

    fn flash_obround(&mut self, x_mm: f64, y_mm: f64, w_mm: f64, h_mm: f64) {
        let w_um = (w_mm.max(0.01) * 1000.0).round() as i64;
        let h_um = (h_mm.max(0.01) * 1000.0).round() as i64;
        let code = self.aperture(ApertureKey::Obround(w_um, h_um));
        self.select(code);
        let _ = writeln!(
            self.body,
            "X{}Y{}D03*",
            gerber_coord(x_mm),
            gerber_coord(y_mm)
        );
    }

    fn draw_polyline(&mut self, pts: &[(f64, f64)], width_mm: f64) {
        if pts.len() < 2 {
            return;
        }
        let d_um = (width_mm.max(0.01) * 1000.0).round() as i64;
        let code = self.aperture(ApertureKey::Circle(d_um));
        self.select(code);
        let (x0, y0) = pts[0];
        let _ = writeln!(self.body, "X{}Y{}D02*", gerber_coord(x0), gerber_coord(y0));
        for &(x, y) in &pts[1..] {
            let _ = writeln!(self.body, "X{}Y{}D01*", gerber_coord(x), gerber_coord(y));
        }
    }

    /// Lines and true arcs (G02/G03) with one round pen.
    fn draw_stroke(&mut self, stroke: &Stroke) {
        let code = self.aperture(ApertureKey::Circle((pen_width(stroke.width) * 1000.0).round() as i64));
        self.select(code);
        let at = |p: Pt| (gerber_coord(p.0), gerber_coord(p.1));
        let mut last = stroke.start;
        let (x, y) = at(last);
        let _ = writeln!(self.body, "X{x}Y{y}D02*");
        for step in &stroke.steps {
            let to = match *step {
                Step::Line(to) | Step::Arc(_, to) => to,
            };
            let (x, y) = at(to);
            let circle = match *step {
                Step::Arc(mid, _) => arc_circle(last, mid, to),
                Step::Line(_) => None,
            };
            match (circle, *step) {
                // In two halves, as in KiCad: gerbv can take a whole turn in one arc for a point.
                (Some((c, _, sweep)), Step::Arc(_, to)) if sweep.abs() == std::f64::consts::TAU => {
                    let across = (2.0 * c.0 - last.0, 2.0 * c.1 - last.1);
                    let turn = if sweep > 0.0 { "G03" } else { "G02" };
                    let _ = writeln!(self.body, "{turn}*");
                    // It ends at the very coordinate where it began.
                    for (from, (x, y)) in [(last, at(across)), (across, at(last))] {
                        let (i, j) = (gerber_coord(c.0 - from.0), gerber_coord(c.1 - from.1));
                        let _ = writeln!(self.body, "X{x}Y{y}I{i}J{j}D01*");
                    }
                    let _ = writeln!(self.body, "G01*");
                    last = to;
                    continue;
                }
                // A coordinate has four digits before the point, and equal ends would mean a whole turn.
                (Some((c, r, sweep)), _) if r < WIDEST && (at(last) != (x, y) || sweep.abs() > 6.0) => {
                    let (i, j) = (gerber_coord(c.0 - last.0), gerber_coord(c.1 - last.1));
                    let turn = if sweep > 0.0 { "G03" } else { "G02" };
                    let _ = writeln!(self.body, "{turn}*\nX{x}Y{y}I{i}J{j}D01*\nG01*");
                }
                (_, Step::Arc(..)) => {
                    for p in &flatten(last, &[*step], 0.001)[1..] {
                        let (x, y) = at(*p);
                        let _ = writeln!(self.body, "X{x}Y{y}D01*");
                    }
                }
                _ => {
                    let _ = writeln!(self.body, "X{x}Y{y}D01*");
                }
            }
            last = to;
        }
    }

    fn fill_polygon(&mut self, pts: &[(f64, f64)]) {
        if pts.len() < 3 {
            return;
        }
        let _ = writeln!(self.body, "G36*");
        let (x0, y0) = pts[0];
        let _ = writeln!(self.body, "X{}Y{}D02*", gerber_coord(x0), gerber_coord(y0));
        for &(x, y) in &pts[1..] {
            let _ = writeln!(self.body, "X{}Y{}D01*", gerber_coord(x), gerber_coord(y));
        }
        let _ = writeln!(self.body, "X{}Y{}D01*", gerber_coord(x0), gerber_coord(y0));
        let _ = writeln!(self.body, "G37*");
    }

    /// Clears what was drawn before instead of adding to it, or goes back to adding.
    fn clear(&mut self, on: bool) {
        let _ = writeln!(self.body, "{}", if on { "%LPC*%" } else { "%LPD*%" });
    }

    fn draw_mark(&mut self, mark: &Mark) {
        match mark {
            Mark::Line(stroke) => self.draw_stroke(stroke),
            Mark::Fill(ring) => self.fill_polygon(ring),
        }
    }

    fn render(&self, design_name: &str) -> String {
        let mut out = String::with_capacity(self.body.len() + 1024);
        let _ = writeln!(out, "%TF.GenerationSoftware,BoardLab,freerouting-rs,0.1.0*%");
        let _ = writeln!(out, "%TF.FileFunction,{}*%", self.function);
        if matches!(self.function.split(',').next(), Some("Copper" | "Legend" | "Paste")) {
            let _ = writeln!(out, "%TF.FilePolarity,Positive*%");
        } else if self.function.starts_with("Soldermask") {
            let _ = writeln!(out, "%TF.FilePolarity,Negative*%");
        }
        let _ = writeln!(out, "%TF.SameCoordinates,Original*%");
        let _ = writeln!(out, "%FSLAX46Y46*%");
        let _ = writeln!(out, "%MOMM*%");
        let _ = writeln!(out, "G04 BoardLab RS-274X Gerber for {}*", sanitize_comment(design_name));
        let _ = writeln!(out, "%LPD*%");
        // Sort apertures by D-code so output is deterministic.
        let mut by_code: Vec<(usize, &ApertureKey)> =
            self.apertures.iter().map(|(k, &c)| (c, k)).collect();
        by_code.sort_by_key(|(c, _)| *c);
        for (code, key) in by_code {
            match key {
                ApertureKey::Circle(d_um) => {
                    let _ = writeln!(out, "%ADD{}C,{:.6}*%", code, (*d_um as f64) / 1000.0);
                }
                ApertureKey::Rect(w_um, h_um) => {
                    let _ = writeln!(
                        out,
                        "%ADD{}R,{:.6}X{:.6}*%",
                        code,
                        (*w_um as f64) / 1000.0,
                        (*h_um as f64) / 1000.0
                    );
                }
                ApertureKey::Obround(w_um, h_um) => {
                    let _ = writeln!(
                        out,
                        "%ADD{}O,{:.6}X{:.6}*%",
                        code,
                        (*w_um as f64) / 1000.0,
                        (*h_um as f64) / 1000.0
                    );
                }
            }
        }
        let _ = writeln!(out, "G01*");
        let _ = writeln!(out, "G75*");
        out.push_str(&self.body);
        let _ = writeln!(out, "M02*");
        out
    }
}

fn sanitize_comment(s: &str) -> String {
    s.chars()
        .map(|c| if c == '*' || c == '%' || c.is_control() { ' ' } else { c })
        .collect()
}

fn emit_pad_shape(
    g: &mut GerberLayer,
    board: &Board,
    center: IntPoint,
    shape: &PadShape,
) {
    let (cx0, cy0) = pt_mm(board, center);
    match shape {
        PadShape::Circle { cx, cy, radius } => {
            let x = cx0 + to_mm(board, *cx as f64);
            let y = cy0 + to_mm(board, *cy as f64);
            let d = to_mm(board, (*radius * 2) as f64);
            g.flash_circle(x, y, d);
        }
        PadShape::Rect { lx, ly, rx, uy } => {
            let mx = cx0 + to_mm(board, ((*lx + *rx) as f64) * 0.5);
            let my = cy0 + to_mm(board, ((*ly + *uy) as f64) * 0.5);
            let w = to_mm(board, (*rx - *lx).abs() as f64);
            let h = to_mm(board, (*uy - *ly).abs() as f64);
            g.flash_rect(mx, my, w, h);
        }
        PadShape::Oval { lx, ly, rx, uy, .. } => {
            let mx = cx0 + to_mm(board, ((*lx + *rx) as f64) * 0.5);
            let my = cy0 + to_mm(board, ((*ly + *uy) as f64) * 0.5);
            let w = to_mm(board, (*rx - *lx).abs() as f64);
            let h = to_mm(board, (*uy - *ly).abs() as f64);
            g.flash_obround(mx, my, w, h);
        }
        PadShape::Polygon { pts } => {
            let world: Vec<(f64, f64)> = pts
                .iter()
                .map(|p| (cx0 + to_mm(board, p.x as f64), cy0 + to_mm(board, p.y as f64)))
                .collect();
            g.fill_polygon(&world);
        }
        PadShape::Path { width, pts } => {
            let world: Vec<(f64, f64)> = pts
                .iter()
                .map(|p| (cx0 + to_mm(board, p.x as f64), cy0 + to_mm(board, p.y as f64)))
                .collect();
            let w = to_mm(board, *width as f64);
            g.draw_polyline(&world, w);
        }
    }
}

fn draw_land(gl: &mut GerberLayer, (x, y): Pt, land: &Land, grow: f64) {
    for ink in land.ink(grow) {
        let mut pts: Vec<Pt> = ink.pts.iter().map(|p| (x + p.0, y + p.1)).collect();
        if ink.filled {
            gl.fill_polygon(&pts);
            pts.push(pts[0]);
        }
        if ink.pen > 0.0 {
            gl.draw_polyline(&pts, ink.pen);
        }
    }
}

fn plot_opening(gl: &mut GerberLayer, (x, y): Pt, land: &Land, grow: f64) {
    match land.flash(grow) {
        // The standard flashes below have a 10 µm minimum. Never enlarge a tiny stencil window.
        Some(f) if gl.function.starts_with("Paste") && f.w.min(f.h) < 0.01 => draw_land(gl, (x, y), land, grow),
        Some(f) if f.rect => gl.flash_rect(x + f.offset.0, y + f.offset.1, f.w, f.h),
        Some(f) if f.w == f.h => gl.flash_circle(x + f.offset.0, y + f.offset.1, f.w),
        Some(f) => gl.flash_obround(x + f.offset.0, y + f.offset.1, f.w, f.h),
        None => draw_land(gl, (x, y), land, grow),
    }
}

fn plot_knockouts(layers: &mut [GerberLayer], drawn: &Drawn) {
    // First, so that clearing the letters touches no other artwork.
    for knockout in &drawn.knockouts {
        let gl = &mut layers[knockout.layer];
        gl.fill_polygon(&knockout.hull);
        gl.clear(true);
        knockout.letters.iter().for_each(|m| gl.draw_mark(m));
        gl.clear(false);
    }
}

fn plot_marks(layers: &mut [GerberLayer], drawn: &Drawn) {
    for (layer, mark) in &drawn.marks {
        layers[*layer].draw_mark(mark);
    }
}

fn plot_faces(board: &Board, mut faces: [GerberLayer; 2], drawn: &Drawn, pads: &[Opening]) -> impl Iterator<Item = GerberLayer> {
    plot_knockouts(&mut faces, drawn);
    plot_marks(&mut faces, drawn);
    for o in pads {
        plot_opening(&mut faces[usize::from(!o.front)], pt_mm(board, o.center), &o.land, o.grow);
    }
    faces.into_iter().filter(|gl| !gl.body.is_empty())
}

/// The holes that go in one drill file: plated ones by the layers they join, and unplated ones.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum DrillSet {
    Plated,
    Unplated,
    Span(usize, usize),
}

#[derive(Debug, Clone, Copy)]
struct Hit {
    x: f64,
    y: f64,
    /// Half a slot, from the centre to one end.
    slot: Option<Pt>,
}

/// Holes per file and tool, in units of 0.1 µm.
#[derive(Default)]
struct Drills(BTreeMap<DrillSet, BTreeMap<i64, Vec<Hit>>>);

impl Drills {
    fn add(&mut self, set: DrillSet, diameter_mm: f64, (x, y): Pt, slot: Option<Pt>) {
        let tool = (diameter_mm * 10_000.0).round() as i64;
        if tool > 0 {
            self.0.entry(set).or_default().entry(tool).or_default().push(Hit { x, y, slot });
        }
    }
}

fn excellon(function: &str, tools: &BTreeMap<i64, Vec<Hit>>) -> String {
    let mut out = String::with_capacity(4096);
    out.push_str("M48\n;DRILL file {BoardLab freerouting-rs 0.1.0}\n;FORMAT={-:-/ absolute / metric / decimal}\n");
    let _ = writeln!(out, "; #@! TF.FileFunction,{function}");
    out.push_str("FMAT,2\nMETRIC\n");
    for (i, tool) in tools.keys().enumerate() {
        let _ = writeln!(out, "T{}C{:.4}", i + 1, *tool as f64 / 10_000.0);
    }
    out.push_str("%\nG90\nG05\n");
    // No "-0.0000", which some readers refuse.
    let c = |v: f64| (v * 10_000.0).round() / 10_000.0 + 0.0;
    for (i, hits) in tools.values().enumerate() {
        let _ = writeln!(out, "T{}", i + 1);
        for hit in hits {
            let _ = match hit.slot {
                Some((dx, dy)) => writeln!(
                    out, "X{:.4}Y{:.4}G85X{:.4}Y{:.4}", c(hit.x - dx), c(hit.y - dy), c(hit.x + dx), c(hit.y + dy)
                ),
                None => writeln!(out, "X{:.4}Y{:.4}", c(hit.x), c(hit.y)),
            };
        }
    }
    out.push_str("T0\nM30\n");
    out
}

/// The drill of a via as the router loaded it.
pub fn via_drill(board: &Board, ps: &Padstack, layer: usize) -> f64 {
    let radius = if ps.drill_radius > 0 { ps.drill_radius } else { (ps.radius_on(layer) / 2).max(1) };
    to_mm(board, (radius * 2) as f64)
}

pub fn export_fab(board: &Board, source: Option<&FabSource>, out_dir: &Path, stem: &str) -> Result<String, String> {
    let layer_count = board.layers.len().max(1);
    let mut copper_layers: Vec<GerberLayer> = Vec::with_capacity(layer_count);
    for (idx, _layer) in board.layers.iter().enumerate() {
        let (fname, func) = if idx == 0 {
            (format!("{stem}-F_Cu.gtl"), "Copper,L1,Top".to_string())
        } else if idx + 1 == layer_count {
            (
                format!("{stem}-B_Cu.gbl"),
                format!("Copper,L{layer_count},Bot"),
            )
        } else {
            (
                format!("{stem}-In{idx}_Cu.g{}", idx + 1),
                format!("Copper,L{},Inr", idx + 1),
            )
        };
        copper_layers.push(GerberLayer::new(fname, func));
    }

    let mut f_mask = GerberLayer::new(format!("{stem}-F_Mask.gts"), "Soldermask,Top".to_string());
    let mut b_mask = GerberLayer::new(format!("{stem}-B_Mask.gbs"), "Soldermask,Bot".to_string());
    let mut edge_cuts =
        GerberLayer::new(format!("{stem}-Edge_Cuts.gm1"), "Profile,NP".to_string());

    if let Some(src) = source {
        plot_knockouts(&mut copper_layers, &src.drawn);
    }

    let mut drills = Drills::default();
    let whole = (0, layer_count - 1);
    let mut guessed_drill = false;
    let mut file_pads = source.map(|s| s.pads.clone()).unwrap_or_default();
    // The router takes every via through the whole board and shares padstacks between vias of
    // almost the same size, so the file has the last word on both.
    let mut file_vias: HashMap<(i32, i32), VecDeque<&FileVia>> = HashMap::new();
    for via in source.map_or(&[][..], |s| &s.vias) {
        file_vias.entry((via.center.x, via.center.y)).or_default().push_back(via);
    }

    let unused = |conductor: usize, layer: usize| source.is_some_and(|s| s.unused.lands.contains(&(conductor, layer)));

    for it in &board.items {
        if !it.alive {
            continue;
        }
        match &it.kind {
            ItemKind::Pin {
                center,
                shapes,
                drill_radius,
                ..
            } => {
                for (l, sh) in shapes.iter().enumerate() {
                    if let Some(pad) = sh {
                        let own = file_pads.get_mut(&(center.x, center.y, l)).and_then(|v| v.pop_front());
                        let left_out = own.as_ref().is_some_and(|o| unused(o.conductor, l));
                        if let Some(gl) = copper_layers.get_mut(l).filter(|_| !left_out) {
                            match own.and_then(|o| o.land) {
                                Some(land) => draw_land(gl, pt_mm(board, *center), &land, 0.0),
                                None => emit_pad_shape(gl, board, *center, pad),
                            }
                        }
                        // Only a KiCad file says how much the solder mask opens.
                        let sides = [(l == 0, &mut f_mask), (l + 1 == layer_count, &mut b_mask)];
                        for (_, mask) in sides.into_iter().filter(|(here, _)| *here && source.is_none()) {
                            emit_pad_shape(mask, board, *center, pad);
                        }
                    }
                }
                if source.is_none() {
                    drills.add(DrillSet::Plated, to_mm(board, (*drill_radius * 2) as f64), pt_mm(board, *center), None);
                }
            }
            ItemKind::Trace {
                layer,
                half_width,
                pts,
            } if source.is_none() || !board.curves.contains_key(&it.id) => {
                if let Some(gl) = copper_layers.get_mut(*layer) {
                    let w_mm = to_mm(board, (*half_width * 2) as f64);
                    let wpts: Vec<(f64, f64)> = pts.iter().map(|p| pt_mm(board, *p)).collect();
                    gl.draw_polyline(&wpts, w_mm);
                }
            }
            ItemKind::Via {
                center,
                padstack_idx,
                from_layer,
                to_layer,
            } => {
                let (x, y) = pt_mm(board, *center);
                let ps = &board.padstacks[*padstack_idx];
                let own = file_vias.get_mut(&(center.x, center.y)).and_then(|v| v.pop_front());
                guessed_drill |= source.is_some() && own.is_none_or(|v| v.drill.is_none());
                let (from, to) = own.map_or((*from_layer, *to_layer), |v| (v.from_layer, v.to_layer));
                for l in from..=to {
                    if own.is_some_and(|v| unused(v.conductor, l)) {
                        continue;
                    }
                    if let Some(gl) = copper_layers.get_mut(l) {
                        let d_mm = own.and_then(|v| *v.sizes.get(l)?)
                            .unwrap_or_else(|| to_mm(board, (ps.radius_on(l).max(1) * 2) as f64));
                        gl.flash_circle(x, y, d_mm);
                    }
                }
                let d_mm = own.and_then(|v| v.drill).unwrap_or_else(|| via_drill(board, ps, from));
                let set = if (from, to) == whole { DrillSet::Plated } else { DrillSet::Span(from, to) };
                drills.add(set, d_mm, (x, y), None);
            }
            // A curved track is drawn from the file below.
            ItemKind::Trace { .. } | ItemKind::ConductionArea { .. } | ItemKind::ObstacleArea { .. } => {}
        }
    }

    // Board outline, with every cutout
    let size;
    if let Some(src) = source {
        for hole in &src.holes {
            let set = if hole.plated { DrillSet::Plated } else { DrillSet::Unplated };
            drills.add(set, hole.diameter, pt_mm(board, hole.center), hole.half_slot);
        }
        for land in &src.bare {
            let at = pt_mm(board, land.center);
            for (l, shape) in &land.copper {
                if let Some(gl) = copper_layers.get_mut(*l) {
                    draw_land(gl, at, shape, 0.0);
                }
            }
        }
        for (l, track) in src.arcs.iter().filter(|(_, t)| t.width > 0.0) {
            if let Some(gl) = copper_layers.get_mut(*l) {
                gl.draw_stroke(track);
            }
        }
        plot_marks(&mut copper_layers, &src.drawn);
        for o in &src.openings {
            plot_opening(if o.front { &mut f_mask } else { &mut b_mask }, pt_mm(board, o.center), &o.land, o.grow);
        }
        for stroke in &src.edges {
            edge_cuts.draw_stroke(stroke);
        }
        size = bounds(&src.edges);
    } else {
        let outline: Vec<Pt> = if board.boundary_poly.len() >= 3 {
            board.boundary_poly.iter().map(|p| pt_mm(board, *p)).collect()
        } else {
            let (lx, ly) = pt_mm(board, IntPoint::new(board.bounding_box.lx, board.bounding_box.ly));
            let (rx, uy) = pt_mm(board, IntPoint::new(board.bounding_box.rx, board.bounding_box.uy));
            vec![(lx, ly), (rx, ly), (rx, uy), (lx, uy)]
        };
        let steps = outline.iter().cycle().skip(1).take(outline.len()).map(|p| Step::Line(*p)).collect();
        let stroke = Stroke { start: outline[0], steps, width: 0.10 };
        edge_cuts.draw_stroke(&stroke);
        size = bounds(&[stroke]);
    }

    // A board without holes still gets its plated file, as it always has.
    drills.0.entry(DrillSet::Plated).or_default();

    // Write all files (directory creation is best-effort for WASI virtual FS compatibility)
    let _ = fs::create_dir_all(out_dir);

    let mut manifest_files: Vec<(String, String, usize)> = Vec::new();
    let mut all_layers = copper_layers;
    all_layers.push(f_mask);
    all_layers.push(b_mask);
    if let Some(src) = source {
        let layer = |suffix, function: &str| GerberLayer::new(format!("{stem}-{suffix}"), function.into());
        let silk = [layer("F_SilkS.gto", "Legend,Top"), layer("B_SilkS.gbo", "Legend,Bot")];
        let paste = [layer("F_Paste.gtp", "Paste,Top"), layer("B_Paste.gbp", "Paste,Bot")];
        all_layers.extend(plot_faces(board, silk, &src.silk, &src.silk_pads));
        all_layers.extend(plot_faces(board, paste, &src.paste, &src.paste_pads));
    }
    all_layers.push(edge_cuts);

    for gl in &all_layers {
        let content = gl.render(&board.design_name);
        let p = out_dir.join(&gl.filename);
        fs::write(&p, &content)
            .map_err(|e| format!("failed to write Gerber {}: {e}", p.display()))?;
        manifest_files.push((gl.filename.clone(), gl.function.clone(), content.len()));
    }
    let mut drill_tools: Vec<String> = Vec::new();
    let (mut total_holes, mut unplated_holes, mut slots) = (0, 0, 0);
    for (set, tools) in &drills.0 {
        let (suffix, function) = match *set {
            DrillSet::Plated => ("PTH".to_string(), format!("Plated,1,{layer_count},PTH")),
            DrillSet::Unplated => ("NPTH".to_string(), format!("NonPlated,1,{layer_count},NPTH")),
            DrillSet::Span(a, b) => {
                let kind = if a == 0 || b + 1 == layer_count { "Blind" } else { "Buried" };
                (format!("L{}-L{}", a + 1, b + 1), format!("Plated,{},{},{kind}", a + 1, b + 1))
            }
        };
        let name = format!("{stem}-{suffix}.drl");
        let text = excellon(&function, tools);
        let p = out_dir.join(&name);
        fs::write(&p, &text).map_err(|e| format!("failed to write Excellon drill {}: {e}", p.display()))?;
        for (i, (tool, hits)) in tools.iter().enumerate() {
            let long = hits.iter().filter(|h| h.slot.is_some()).count();
            total_holes += hits.len();
            slots += long;
            if *set == DrillSet::Unplated {
                unplated_holes += hits.len();
            }
            drill_tools.push(format!(
                "{{\"file\":{},\"tool\":\"T{}\",\"diameter_mm\":{},\"plated\":{},\"hits\":{},\"slots\":{long}}}",
                json_str(&name), i + 1, fmt_f64(*tool as f64 / 10_000.0), *set != DrillSet::Unplated, hits.len()
            ));
        }
        manifest_files.push((name, function, text.len()));
    }

    // Board dimensions
    let (width_mm, height_mm) = size.map_or((0.0, 0.0), |(lo, hi)| (hi.0 - lo.0, hi.1 - lo.1));

    let mut manifest = String::with_capacity(2048);
    let _ = write!(
        manifest,
        "{{\"design_name\":{},\"layer_count\":{},\"width_mm\":{},\"height_mm\":{},\"total_holes\":{},\"unplated_holes\":{},\"slots\":{},\"has_unfilled_zones\":{},\"files\":[",
        json_str(&board.design_name),
        layer_count,
        fmt_f64(width_mm),
        fmt_f64(height_mm),
        total_holes,
        unplated_holes,
        slots,
        !board.pour.zones.is_empty()
    );
    for (i, (fname, func, bytes)) in manifest_files.iter().enumerate() {
        if i > 0 {
            manifest.push(',');
        }
        let _ = write!(
            manifest,
            "{{\"name\":{},\"function\":{},\"bytes\":{}}}",
            json_str(fname),
            json_str(func),
            bytes
        );
    }
    manifest.push_str("],\"drill_tools\":[");
    manifest.push_str(&drill_tools.join(","));
    manifest.push_str("],\"notes\":[");
    let mut notes = vec![
        "RS-274X Gerbers use metric 4.6 absolute coordinates (Y-up) and X2 FileFunction attributes.",
        "Excellon files are metric with decimal points: plated holes in -PTH.drl, unplated ones in -NPTH.drl, and blind or buried vias in a file for each layer span. Slots use G85.",
        "Copper pour zones are not polygon-refilled in Step 1 fab export; for boards with copper pours, refill zones in KiCad before production ordering.",
        "Always inspect exported Gerber and Excellon files in an independent Gerber viewer before submitting to a PCB manufacturer.",
    ];
    if all_layers.iter().any(|gl| gl.function.starts_with("Legend,")) {
        notes.push("Silkscreen is not clipped at solder mask openings. Check the legend against the mask before ordering.");
    }
    if let Some(src) = source {
        if src.silk.unread {
            notes.push("Some silkscreen artwork could not be plotted. Check fonts, variables, dimensions and zones. Export the legend from KiCad.");
        }
        if src.paste.unread {
            notes.push("Some solder paste openings are missing. Check unsupported drawings, zones and custom or trapezoid pads with negative margins. Export the stencil from KiCad.");
        }
        if src.collapsed_paste {
            notes.push("A solder paste margin closes one or more openings. These openings are omitted. Check the stencil in KiCad.");
        }
    } else {
        notes.push("Silkscreen and solder paste layers require a .kicad_pcb file and are omitted for DSN input.");
    }
    if source.is_some_and(|s| s.edges.is_empty()) {
        notes.push("The board file has no outline on Edge.Cuts, so the outline Gerber is empty. Draw the outline in KiCad before ordering.");
    }
    if guessed_drill {
        notes.push("Some vias have no drill size in the board file. They use BoardLab's default, so check the drill files against KiCad.");
    }
    if source.is_some_and(|s| s.unread_land) {
        notes.push("Some pads have a shape that cannot be exported exactly. Their copper or mask opening can be missing or simplified. Check them in KiCad.");
    }
    if source.is_some_and(|s| s.unshrunk_mask) {
        notes.push("Some custom or trapezoid pads have a negative solder mask margin, which cannot be exported. Their mask openings are as large as the copper. Export the solder mask from KiCad.");
    }
    if source.is_some_and(|s| s.other_openings) {
        notes.push("The solder mask files only open over pads. This board also opens the mask over vias, or with tracks, zones, text or drawings on a mask layer, and those openings are missing. Export the solder mask from KiCad.");
    }
    let web = source.map_or(0.0, |s| s.mask_web);
    let web_note = format!("The board asks for solder mask at least {} mm wide between openings. KiCad joins openings that are closer, but these files keep them apart.", fmt_f64(web));
    if web > 0.0 {
        notes.push(&web_note);
    }
    if source.is_some_and(|s| s.machining) {
        notes.push("The board has backdrills, counterbores or countersinks, which these files leave out. Export the fabrication files from KiCad.");
    }
    if source.is_some_and(|s| !s.unused.lands.is_empty()) {
        notes.push("Some pads or vias are set to remove unused layers. As in KiCad, they have copper only where a track, via or pad connects, where the last zone fill saved in the board file connects, and on the end layers if they are kept. Refill zones in KiCad first if they have changed.");
    }
    if source.is_some_and(|s| s.unused.loose) {
        notes.push("Some tracks reach only the land of a pad or via, not its hole, on a layer where that land is removed. They may be unconnected, and BoardLab's DRC does not see it. Extend them to the hole in KiCad, or keep the land there.");
    }
    if source.is_some_and(|s| !s.drawn.marks.is_empty() || !s.drawn.knockouts.is_empty()) {
        notes.push("The copper layers have text or drawings. They are in the Gerber files, but BoardLab's DRC does not measure the distance from them to other copper. Run the DRC in KiCad too.");
    }
    if source.is_some_and(|s| s.drawn.unread) {
        notes.push("Some text or drawings on copper layers cannot be exported and are missing from the Gerber files, such as dimensions, tables, characters outside KiCad's basic font, or text that depends on the date or file name. Export the copper layers from KiCad.");
    }
    if source.is_some_and(|s| s.unread_edges) {
        notes.push("Text or another object on Edge.Cuts cannot be exported and is missing from the outline Gerber. Check the outline in KiCad.");
    }
    for (i, n) in notes.iter().enumerate() {
        if i > 0 {
            manifest.push(',');
        }
        manifest.push_str(&json_str(n));
    }
    manifest.push_str("]}");

    let manifest_path = out_dir.join(format!("{stem}-manifest.json"));
    fs::write(&manifest_path, &manifest)
        .map_err(|e| format!("failed to write fab manifest {}: {e}", manifest_path.display()))?;
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legend() -> (Board, FabSource) {
        let path = Path::new("tests/legend.kicad_pcb");
        let board = crate::kicad::load_kicad_pcb(path).unwrap();
        let source = crate::fabsrc::read(path, path, &board).unwrap();
        (board, source)
    }

    #[test]
    fn legend_has_the_reference_but_no_hidden_value() {
        let (_, src) = legend();
        let mut sides = ["Top", "Bot"].map(|s| GerberLayer::new(String::new(), format!("Legend,{s}")));
        plot_marks(&mut sides, &src.silk);
        let top = sides[0].render("t");
        assert!(top.contains("%TF.FileFunction,Legend,Top*%\n%TF.FilePolarity,Positive*%"));
        // The reference is centred on X 7, its hidden value on X 34.
        assert!(top.contains("X6454819Y-10761905D02*"));
        assert!(top.lines().filter_map(|line| line.strip_prefix('X')?.split_once('Y')?.0.parse::<i64>().ok())
            .all(|x| x < 30_000_000));
        assert!(sides[1].body.contains("X6454819Y-9238095D02*"));
        assert!(!src.silk.unread);
    }

    #[test]
    fn stencil_uses_both_margins_and_only_explicit_paste_layers() {
        let (board, src) = legend();
        let sides = ["Top", "Bot"].map(|s| GerberLayer::new(String::new(), format!("Paste,{s}")));
        let plots: Vec<_> = plot_faces(&board, sides, &src.paste, &src.paste_pads).map(|g| g.render("t")).collect();
        assert_eq!(plots.len(), 2);
        // Twice (-0.02 mm - 5% of each dimension), then turned through 90 degrees.
        assert!(plots[0].contains("R,0.860000X1.760000*%"));
        assert!(plots[0].contains("O,0.900000X1.800000*%"));
        for plot in plots {
            assert!(plot.contains("X19000000Y-10000000D03*")); // *.Paste
            assert!(!plot.contains("X16000000Y-10000000D03*")); // *.Mask alone
        }
    }

    #[test]
    fn arcs_circles_and_slots_are_written_as_such() {
        let mut gl = GerberLayer::new("t.gm1".into(), "Profile,NP".into());
        gl.draw_stroke(&Stroke {
            start: (10.0, 0.0),
            steps: vec![Step::Arc((0.0, 10.0), (-10.0, 0.0)), Step::Line((10.0, 0.0))],
            width: 0.05,
        });
        gl.draw_stroke(&Stroke { start: (3.0, 0.0), steps: vec![Step::Arc((-3.0, 0.0), (3.0, 0.0))], width: 0.0 });
        let text = gl.render("demo");
        assert!(text.contains("G75*\nD10*\nX10000000Y0D02*\nG03*\nX-10000000Y0I-10000000J0D01*\nG01*\nX10000000Y0D01*\n"));
        assert!(text.contains("D11*\nX3000000Y0D02*\nG03*\nX-3000000Y0I-3000000J0D01*\nX3000000Y0I3000000J0D01*\n"));
        assert!(text.contains("%ADD10C,0.050000*%") && text.contains("%ADD11C,0.100000*%"));

        let mut drills = Drills::default();
        drills.add(DrillSet::Plated, 1.0, (5.0, -0.5), Some((0.0, 0.5)));
        drills.add(DrillSet::Plated, 0.075, (1.0, 1.0), None);
        let text = excellon("Plated,1,2,PTH", &drills.0[&DrillSet::Plated]);
        assert!(text.contains("T1C0.0750\nT2C1.0000\n%\nG90\nG05\nT1\nX1.0000Y1.0000\nT2\nX5.0000Y-1.0000G85X5.0000Y0.0000\nT0\nM30\n"));
    }

    #[test]
    fn gerber_render_produces_valid_rs274x_header_and_footer() {
        let mut gl = GerberLayer::new("test-F_Cu.gtl".into(), "Copper,L1,Top".into());
        gl.flash_circle(10.0, 20.0, 1.6);
        gl.draw_polyline(&[(10.0, 20.0), (15.0, 25.0)], 0.25);
        let text = gl.render("demo");
        assert!(text.contains("%FSLAX46Y46*%"));
        assert!(text.contains("%MOMM*%"));
        assert!(text.contains("%TF.FileFunction,Copper,L1,Top*%"));
        assert!(text.contains("%ADD10C,1.600000*%"));
        assert!(text.contains("%ADD11C,0.250000*%"));
        assert!(text.contains("X10000000Y20000000D03*"));
        assert!(text.contains("X15000000Y25000000D01*"));
        assert!(text.trim_end().ends_with("M02*"));
    }
}
