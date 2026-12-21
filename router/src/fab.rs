// SPDX-License-Identifier: GPL-3.0-only
// Kortlabbet fabrication exporter: RS-274X Gerber layers + Excellon metric drill + manifest.
// Copyright (C) 2026 Kortlabbet contributors. Licensed under GPL-3.0-only.

//! Generates standard RS-274X Gerber copper, solder-mask, and board-outline files plus an
//! Excellon metric drill file directly from the internal `Board` geometry (works in both native
//! Rust and `wasm32-wasip1`).

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::fs;
use std::path::Path;

use crate::board::{Board, ItemKind, PadShape};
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

    fn render(&self, design_name: &str) -> String {
        let mut out = String::with_capacity(self.body.len() + 1024);
        let _ = writeln!(out, "%TF.GenerationSoftware,Kortlabbet,freerouting-rs,0.1.0*%");
        let _ = writeln!(out, "%TF.FileFunction,{}*%", self.function);
        let _ = writeln!(out, "%TF.SameCoordinates,Original*%");
        let _ = writeln!(out, "%FSLAX46Y46*%");
        let _ = writeln!(out, "%MOMM*%");
        let _ = writeln!(out, "G04 Kortlabbet RS-274X Gerber for {}*", sanitize_comment(design_name));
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
    expand_mm: f64,
) {
    let (cx0, cy0) = pt_mm(board, center);
    match shape {
        PadShape::Circle { cx, cy, radius } => {
            let x = cx0 + to_mm(board, *cx as f64);
            let y = cy0 + to_mm(board, *cy as f64);
            let d = to_mm(board, (*radius * 2) as f64) + 2.0 * expand_mm;
            g.flash_circle(x, y, d);
        }
        PadShape::Rect { lx, ly, rx, uy } => {
            let mx = cx0 + to_mm(board, ((*lx + *rx) as f64) * 0.5);
            let my = cy0 + to_mm(board, ((*ly + *uy) as f64) * 0.5);
            let w = to_mm(board, (*rx - *lx).abs() as f64) + 2.0 * expand_mm;
            let h = to_mm(board, (*uy - *ly).abs() as f64) + 2.0 * expand_mm;
            g.flash_rect(mx, my, w, h);
        }
        PadShape::Oval { lx, ly, rx, uy, .. } => {
            let mx = cx0 + to_mm(board, ((*lx + *rx) as f64) * 0.5);
            let my = cy0 + to_mm(board, ((*ly + *uy) as f64) * 0.5);
            let w = to_mm(board, (*rx - *lx).abs() as f64) + 2.0 * expand_mm;
            let h = to_mm(board, (*uy - *ly).abs() as f64) + 2.0 * expand_mm;
            g.flash_obround(mx, my, w, h);
        }
        PadShape::Polygon { pts } => {
            let mut world: Vec<(f64, f64)> = pts
                .iter()
                .map(|p| (cx0 + to_mm(board, p.x as f64), cy0 + to_mm(board, p.y as f64)))
                .collect();
            if expand_mm > 0.0 && world.len() >= 3 {
                let n = world.len() as f64;
                let mx = world.iter().map(|p| p.0).sum::<f64>() / n;
                let my = world.iter().map(|p| p.1).sum::<f64>() / n;
                for p in &mut world {
                    let dx = p.0 - mx;
                    let dy = p.1 - my;
                    let d = dx.hypot(dy);
                    if d > 1e-6 {
                        p.0 += (dx / d) * expand_mm;
                        p.1 += (dy / d) * expand_mm;
                    }
                }
            }
            g.fill_polygon(&world);
        }
        PadShape::Path { width, pts } => {
            let world: Vec<(f64, f64)> = pts
                .iter()
                .map(|p| (cx0 + to_mm(board, p.x as f64), cy0 + to_mm(board, p.y as f64)))
                .collect();
            let w = to_mm(board, *width as f64) + 2.0 * expand_mm;
            g.draw_polyline(&world, w);
        }
    }
}

pub fn export_fab(board: &Board, out_dir: &Path, stem: &str) -> Result<String, String> {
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

    // Drill hits grouped by rounded tool diameter (in um -> mm)
    let mut drills: BTreeMap<i64, Vec<(f64, f64)>> = BTreeMap::new();
    let mask_expansion_mm = 0.05;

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
                        if let Some(gl) = copper_layers.get_mut(l) {
                            emit_pad_shape(gl, board, *center, pad, 0.0);
                        }
                        if l == 0 {
                            emit_pad_shape(&mut f_mask, board, *center, pad, mask_expansion_mm);
                        }
                        if l + 1 == layer_count {
                            emit_pad_shape(&mut b_mask, board, *center, pad, mask_expansion_mm);
                        }
                    }
                }
                if *drill_radius > 0 {
                    let d_mm = to_mm(board, (*drill_radius * 2) as f64);
                    let d_um = (d_mm * 1000.0).round() as i64;
                    if d_um >= 100 {
                        drills.entry(d_um).or_default().push(pt_mm(board, *center));
                    }
                }
            }
            ItemKind::Trace {
                layer,
                half_width,
                pts,
            } => {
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
                for l in *from_layer..=*to_layer {
                    if let Some(gl) = copper_layers.get_mut(l) {
                        let d_mm = to_mm(board, (ps.radius_on(l).max(1) * 2) as f64);
                        gl.flash_circle(x, y, d_mm);
                    }
                }
                let drill_r = if ps.drill_radius > 0 {
                    ps.drill_radius
                } else {
                    (ps.radius_on(*from_layer) / 2).max(1)
                };
                let d_mm = to_mm(board, (drill_r * 2) as f64);
                let d_um = (d_mm * 1000.0).round() as i64;
                if d_um >= 100 {
                    drills.entry(d_um).or_default().push((x, y));
                }
            }
            ItemKind::ConductionArea { .. } | ItemKind::ObstacleArea { .. } => {}
        }
    }

    // Board outline
    let outline: Vec<(f64, f64)> = if board.boundary_poly.len() >= 3 {
        let mut pts: Vec<(f64, f64)> = board
            .boundary_poly
            .iter()
            .map(|p| pt_mm(board, *p))
            .collect();
        if let Some(&first) = pts.first() {
            pts.push(first);
        }
        pts
    } else {
        let (lx, ly) = pt_mm(board, IntPoint::new(board.bounding_box.lx, board.bounding_box.ly));
        let (rx, uy) = pt_mm(board, IntPoint::new(board.bounding_box.rx, board.bounding_box.uy));
        vec![(lx, ly), (rx, ly), (rx, uy), (lx, uy), (lx, ly)]
    };
    edge_cuts.draw_polyline(&outline, 0.10);

    // Excellon metric drill file
    let drl_name = format!("{stem}.drl");
    let mut drl = String::with_capacity(4096);
    let _ = writeln!(drl, "M48");
    let _ = writeln!(drl, ";DRILL file {{Kortlabbet freerouting-rs 0.1.0}}");
    let _ = writeln!(drl, ";FORMAT={{-:-/ absolute / metric / decimal}}");
    let _ = writeln!(drl, "FMAT,2");
    let _ = writeln!(drl, "METRIC");
    let mut tool_summary: Vec<(usize, f64, usize)> = Vec::new();
    for (idx, (&d_um, hits)) in drills.iter().enumerate() {
        let t = idx + 1;
        let d_mm = (d_um as f64) / 1000.0;
        let _ = writeln!(drl, "T{t}C{d_mm:.4}");
        tool_summary.push((t, d_mm, hits.len()));
    }
    let _ = writeln!(drl, "%");
    let _ = writeln!(drl, "G90");
    let _ = writeln!(drl, "G05");
    for (idx, hits) in drills.values().enumerate() {
        let t = idx + 1;
        let _ = writeln!(drl, "T{t}");
        for &(x, y) in hits {
            let _ = writeln!(drl, "X{x:.4}Y{y:.4}");
        }
    }
    let _ = writeln!(drl, "T0");
    let _ = writeln!(drl, "M30");

    // Write all files (directory creation is best-effort for WASI virtual FS compatibility)
    let _ = fs::create_dir_all(out_dir);

    let mut manifest_files: Vec<(String, String, usize)> = Vec::new();
    let mut all_layers = copper_layers;
    all_layers.push(f_mask);
    all_layers.push(b_mask);
    all_layers.push(edge_cuts);

    for gl in &all_layers {
        let content = gl.render(&board.design_name);
        let p = out_dir.join(&gl.filename);
        fs::write(&p, &content)
            .map_err(|e| format!("failed to write Gerber {}: {e}", p.display()))?;
        manifest_files.push((gl.filename.clone(), gl.function.clone(), content.len()));
    }
    {
        let p = out_dir.join(&drl_name);
        fs::write(&p, &drl)
            .map_err(|e| format!("failed to write Excellon drill {}: {e}", p.display()))?;
        manifest_files.push((
            drl_name.clone(),
            format!("Plated,1,{layer_count},PTH"),
            drl.len(),
        ));
    }

    // Board dimensions
    let (mut min_x, mut min_y, mut max_x, mut max_y) =
        (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for &(x, y) in &outline {
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    let width_mm = if min_x.is_finite() { (max_x - min_x).max(0.0) } else { 0.0 };
    let height_mm = if min_y.is_finite() { (max_y - min_y).max(0.0) } else { 0.0 };
    let total_holes: usize = tool_summary.iter().map(|t| t.2).sum();

    let mut manifest = String::with_capacity(2048);
    let _ = write!(
        manifest,
        "{{\"design_name\":{},\"layer_count\":{},\"width_mm\":{},\"height_mm\":{},\"total_holes\":{},\"has_unfilled_zones\":{},\"files\":[",
        json_str(&board.design_name),
        layer_count,
        fmt_f64(width_mm),
        fmt_f64(height_mm),
        total_holes,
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
    for (i, (t, d_mm, count)) in tool_summary.iter().enumerate() {
        if i > 0 {
            manifest.push(',');
        }
        let _ = write!(
            manifest,
            "{{\"tool\":\"T{}\",\"diameter_mm\":{},\"hits\":{}}}",
            t,
            fmt_f64(*d_mm),
            count
        );
    }
    manifest.push_str("],\"notes\":[");
    let notes = [
        "RS-274X Gerbers use metric 4.6 absolute coordinates (Y-up) and X2 FileFunction attributes.",
        "Excellon .drl exports plated through-hole (PTH) pads and vias only; non-plated mounting holes (NPTH) are not exported in Step 1 and must be verified/exported in KiCad before ordering.",
        "Copper pour zones are not polygon-refilled in Step 1 fab export; for boards with copper pours, refill zones in KiCad before production ordering.",
        "Always inspect exported Gerber and Excellon files in an independent Gerber viewer before submitting to a PCB manufacturer.",
    ];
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
