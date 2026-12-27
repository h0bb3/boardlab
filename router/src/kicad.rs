// SPDX-License-Identifier: GPL-3.0-only
// Native KiCad 7/8/9 (.kicad_pcb + .kicad_pro + .kicad_dru) reader & writer for freerouting-rs.
// Pure Rust std implementation (zero external crates).
// Modified 2026-12-24: new copper never reuses a UUID that is already in the file, and the board
// outline is the largest Edge.Cuts loop rather than the one with most points.
// Modified 2026-12-27: reads KiCad 5 arcs, and curves, arcs in polygons and rounded rectangles on
// Edge.Cuts, follows curves there within 0.01 mm, and gives pads and vias their own copper on each
// layer of a KiCad 9 padstack. Loads curved tracks and tracks that open the solder mask. Shares its readers with the fabrication export (fabsrc.rs).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::board::{
    Board, ClearanceMatrix, FixedState, Item, ItemKind, Layer, Net, NetClass, PadConn, PadShape,
    Padstack, PourInfo, PourZone, SearchTree,
};
use crate::fabsrc::{arc_points, own_layer, drawing_path, flatten, track, Pt, Step};
use crate::geom::{IntBox, IntOctagon, IntPoint};
use crate::sexp::{parse, Sexp};

/// Internal scale: 1 mm = 10_000 units (0.1 um resolution, identical to KiCad DSN `(resolution um 10)`).
const MM_SCALE: f64 = 10_000.0;

#[inline]
pub fn mm_i32(mm: f64) -> i32 {
    (mm * MM_SCALE).round() as i32
}

#[inline]
fn kicad_pt(x_mm: f64, y_mm: f64) -> IntPoint {
    // Negate Y to map KiCad Y-down into Board's standard math Y-up coordinate system.
    IntPoint::new(mm_i32(x_mm), mm_i32(-y_mm))
}

#[inline]
fn to_kicad_xy(p: IntPoint) -> (f64, f64) {
    ((p.x as f64) / MM_SCALE, -(p.y as f64) / MM_SCALE)
}

/// Transform a footprint-local KiCad (Y-down) point `(lx, ly)` by footprint origin `(fx, fy)`
/// and footprint angle `fp_rot_deg` (KiCad CCW-in-Y-up convention), returning Board Y-up `IntPoint`.
#[inline]
pub fn fp_local_to_board(fx: f64, fy: f64, fp_rot_deg: f64, lx: f64, ly: f64) -> IntPoint {
    let rad = fp_rot_deg.to_radians();
    let cos = rad.cos();
    let sin = rad.sin();
    let bx = fx + lx * cos + ly * sin;
    let by = fy - lx * sin + ly * cos;
    kicad_pt(bx, by)
}

// ============================================================================
// Lightweight pure-std JSON parser for sibling `.kicad_pro` design rules
// ============================================================================

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    /// In file order. A project file has a few hundred keys in all, so a list read from its end
    /// (the last of two equal keys wins, as in a map) is cheaper than a hash map per object.
    Obj(Vec<(String, JsonVal)>),
}

impl JsonVal {
    fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Obj(m) => m.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn as_f64(&self) -> Option<f64> {
        match self {
            JsonVal::Num(n) => Some(*n),
            _ => None,
        }
    }
    fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    fn as_arr(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Arr(a) => Some(a.as_slice()),
            _ => None,
        }
    }
    fn as_obj(&self) -> Option<&[(String, JsonVal)]> {
        match self {
            JsonVal::Obj(m) => Some(m.as_slice()),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    b: &'a [u8],
    i: usize,
}

impl<'a> JsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.i < self.b.len() && self.b[self.i].is_ascii_whitespace() {
            self.i += 1;
        }
    }

    fn parse_val(&mut self) -> Option<JsonVal> {
        self.skip_ws();
        let &ch = self.b.get(self.i)?;
        match ch {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => self.parse_str().map(JsonVal::Str),
            b't' => {
                if self.b[self.i..].starts_with(b"true") {
                    self.i += 4;
                    Some(JsonVal::Bool(true))
                } else {
                    None
                }
            }
            b'f' => {
                if self.b[self.i..].starts_with(b"false") {
                    self.i += 5;
                    Some(JsonVal::Bool(false))
                } else {
                    None
                }
            }
            b'n' => {
                if self.b[self.i..].starts_with(b"null") {
                    self.i += 4;
                    Some(JsonVal::Null)
                } else {
                    None
                }
            }
            b'-' | b'0'..=b'9' => self.parse_num().map(JsonVal::Num),
            _ => None,
        }
    }

    fn parse_str(&mut self) -> Option<String> {
        if self.b.get(self.i) != Some(&b'"') {
            return None;
        }
        self.i += 1;
        let mut out = String::new();
        while self.i < self.b.len() {
            // The run up to the next quote or backslash goes over in one piece. Both are ASCII,
            // so the run ends on a character boundary and is copied as the text it is (pushing
            // it byte by byte, as before, turned every non-ASCII character into two wrong ones).
            let run_start = self.i;
            while self.i < self.b.len() && self.b[self.i] != b'"' && self.b[self.i] != b'\\' {
                self.i += 1;
            }
            if self.i > run_start {
                match std::str::from_utf8(&self.b[run_start..self.i]) {
                    Ok(run) => out.push_str(run),
                    Err(_) => out.extend(self.b[run_start..self.i].iter().map(|&c| c as char)),
                }
                continue;
            }
            let c = self.b[self.i];
            self.i += 1;
            if c == b'"' {
                return Some(out);
            }
            if c == b'\\' && self.i < self.b.len() {
                let esc = self.b[self.i];
                self.i += 1;
                match esc {
                    b'"' | b'\\' | b'/' => out.push(esc as char),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' if self.i + 4 <= self.b.len() => {
                        if let Ok(hex) = std::str::from_utf8(&self.b[self.i..self.i + 4]) {
                            if let Ok(code) = u32::from_str_radix(hex, 16) {
                                if let Some(ch) = char::from_u32(code) {
                                    out.push(ch);
                                }
                            }
                        }
                        self.i += 4;
                    }
                    _ => out.push(esc as char),
                }
            } else {
                out.push(c as char);
            }
        }
        None
    }

    fn parse_num(&mut self) -> Option<f64> {
        let start = self.i;
        while self.i < self.b.len() {
            match self.b[self.i] {
                b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E' => self.i += 1,
                _ => break,
            }
        }
        std::str::from_utf8(&self.b[start..self.i]).ok()?.parse::<f64>().ok()
    }

    fn parse_arr(&mut self) -> Option<JsonVal> {
        self.i += 1; // '['
        let mut arr = Vec::new();
        loop {
            self.skip_ws();
            if self.b.get(self.i) == Some(&b']') {
                self.i += 1;
                return Some(JsonVal::Arr(arr));
            }
            arr.push(self.parse_val()?);
            self.skip_ws();
            if self.b.get(self.i) == Some(&b',') {
                self.i += 1;
            }
        }
    }

    fn parse_obj(&mut self) -> Option<JsonVal> {
        self.i += 1; // '{'
        let mut map: Vec<(String, JsonVal)> = Vec::new();
        loop {
            self.skip_ws();
            if self.b.get(self.i) == Some(&b'}') {
                self.i += 1;
                return Some(JsonVal::Obj(map));
            }
            let k = self.parse_str()?;
            self.skip_ws();
            if self.b.get(self.i) != Some(&b':') {
                return None;
            }
            self.i += 1;
            let v = self.parse_val()?;
            map.push((k, v));
            self.skip_ws();
            if self.b.get(self.i) == Some(&b',') {
                self.i += 1;
            }
        }
    }
}

fn parse_json(src: &str) -> Option<JsonVal> {
    let mut p = JsonParser { b: src.as_bytes(), i: 0 };
    p.parse_val()
}

#[derive(Debug, Clone)]
struct ProNetClass {
    name: String,
    clearance_mm: f64,
    track_width_mm: f64,
    via_diameter_mm: f64,
    via_drill_mm: f64,
}

#[derive(Debug, Clone)]
struct ProRules {
    min_clearance_mm: f64,
    min_track_width_mm: f64,
    /// The same, when the project file says it.
    stated_track_width_mm: Option<f64>,
    min_via_diameter_mm: f64,
    min_through_hole_diameter_mm: f64,
    min_hole_clearance_mm: f64,
    min_hole_to_hole_mm: f64,
    min_copper_edge_clearance_mm: f64,
    classes: Vec<ProNetClass>,
    net_to_class: HashMap<String, String>,
    patterns: Vec<(String, String)>, // (pattern, netclass)
}

impl Default for ProRules {
    fn default() -> Self {
        Self {
            min_clearance_mm: 0.2,
            min_track_width_mm: 0.2,
            stated_track_width_mm: None,
            min_via_diameter_mm: 0.6,
            min_through_hole_diameter_mm: 0.0,
            min_hole_clearance_mm: 0.0,
            min_hole_to_hole_mm: 0.25,
            min_copper_edge_clearance_mm: 0.3,
            classes: vec![ProNetClass {
                name: "Default".to_string(),
                clearance_mm: 0.2,
                track_width_mm: 0.25,
                via_diameter_mm: 0.8,
                via_drill_mm: 0.4,
            }],
            net_to_class: HashMap::new(),
            patterns: Vec::new(),
        }
    }
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            star_t = ti;
            pi += 1;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// The project file beside the board.
fn project_file(pcb_path: &Path) -> Option<PathBuf> {
    let pro_path = pcb_path.with_extension("kicad_pro");
    if pro_path.exists() {
        Some(pro_path)
    } else if let Some(dir) = pcb_path.parent() {
        fs::read_dir(dir)
            .ok()
            .and_then(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.path())
                    .find(|p| p.extension().and_then(|s| s.to_str()) == Some("kicad_pro"))
            })
    } else {
        None
    }
}

/// The text variables of the board's own project, never of another one in the same folder.
pub fn project_variables(pcb_path: &Path) -> HashMap<String, String> {
    let root = fs::read_to_string(pcb_path.with_extension("kicad_pro")).ok().and_then(|t| parse_json(&t));
    root.as_ref().and_then(|r| r.get("text_variables")?.as_obj()).unwrap_or(&[]).iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()
}

fn load_pro_rules(pcb_path: &Path) -> ProRules {
    let mut rules = ProRules::default();
    if let Some(pp) = project_file(pcb_path) {
        if let Ok(txt) = fs::read_to_string(&pp) {
            if let Some(root) = parse_json(&txt) {
                if let Some(r) = root
                    .get("board")
                    .and_then(|b| b.get("design_settings"))
                    .and_then(|d| d.get("rules"))
                {
                    if let Some(v) = r.get("min_clearance").and_then(|x| x.as_f64()) {
                        rules.min_clearance_mm = v;
                    }
                    if let Some(v) = r.get("min_track_width").and_then(|x| x.as_f64()) {
                        rules.min_track_width_mm = v;
                        rules.stated_track_width_mm = Some(v);
                    }
                    if let Some(v) = r.get("min_via_diameter").and_then(|x| x.as_f64()) {
                        rules.min_via_diameter_mm = v;
                    }
                    if let Some(v) = r.get("min_through_hole_diameter").and_then(|x| x.as_f64()) {
                        rules.min_through_hole_diameter_mm = v;
                    }
                    if let Some(v) = r.get("min_hole_clearance").and_then(|x| x.as_f64()) {
                        rules.min_hole_clearance_mm = v;
                    }
                    if let Some(v) = r.get("min_hole_to_hole").and_then(|x| x.as_f64()) {
                        rules.min_hole_to_hole_mm = v;
                    }
                    if let Some(v) = r.get("min_copper_edge_clearance").and_then(|x| x.as_f64()) {
                        rules.min_copper_edge_clearance_mm = v;
                    }
                }
                if let Some(ns) = root.get("net_settings") {
                    if let Some(cls_arr) = ns.get("classes").and_then(|x| x.as_arr()) {
                        let mut parsed = Vec::new();
                        for c in cls_arr {
                            let name = c.get("name").and_then(|x| x.as_str()).unwrap_or("Default").to_string();
                            let clearance_mm = c
                                .get("clearance")
                                .and_then(|x| x.as_f64())
                                .unwrap_or(0.2)
                                .max(rules.min_clearance_mm);
                            let track_width_mm = c
                                .get("track_width")
                                .and_then(|x| x.as_f64())
                                .unwrap_or(0.25)
                                .max(rules.min_track_width_mm);
                            let via_diameter_mm = c
                                .get("via_diameter")
                                .and_then(|x| x.as_f64())
                                .unwrap_or(0.8)
                                .max(rules.min_via_diameter_mm);
                            let via_drill_mm = c
                                .get("via_drill")
                                .and_then(|x| x.as_f64())
                                .unwrap_or(0.4)
                                .max(rules.min_through_hole_diameter_mm);
                            parsed.push(ProNetClass {
                                name,
                                clearance_mm,
                                track_width_mm,
                                via_diameter_mm,
                                via_drill_mm,
                            });
                        }
                        if !parsed.is_empty() {
                            rules.classes = parsed;
                        }
                    }
                    if let Some(asgn) = ns.get("netclass_assignments").and_then(|x| x.as_obj()) {
                        for (net_name, val) in asgn {
                            if let Some(cn) = val.as_str() {
                                rules.net_to_class.insert(net_name.clone(), cn.to_string());
                            }
                        }
                    }
                    if let Some(pats) = ns.get("netclass_patterns").and_then(|x| x.as_arr()) {
                        for item in pats {
                            if let (Some(pat), Some(nc)) = (
                                item.get("pattern").and_then(|x| x.as_str()),
                                item.get("netclass").and_then(|x| x.as_str()),
                            ) {
                                rules.patterns.push((pat.to_string(), nc.to_string()));
                            }
                        }
                    }
                }
            }
        }
    }

    // A project without net classes must not get tracks below its own minimum either.
    for class in &mut rules.classes {
        class.track_width_mm = class.track_width_mm.max(rules.min_track_width_mm);
    }

    // Optional sibling `.kicad_dru` custom DRC rule tightening
    let dru_path = pcb_path.with_extension("kicad_dru");
    if dru_path.exists() {
        if let Ok(txt) = fs::read_to_string(&dru_path) {
            if let Ok(nodes) = parse(&txt) {
                for n in &nodes {
                    if !n.is_head("rule") {
                        continue;
                    }
                    // Apply unconditional global rules (no condition) conservatively
                    if n.find_first("condition").is_some() {
                        continue;
                    }
                    for cn in n.find_all("constraint") {
                        let Some(cl) = cn.as_list() else { continue };
                        let kind = cl.get(1).and_then(|x| x.as_atom()).unwrap_or("");
                        let min_mm = cn
                            .find_first("min")
                            .and_then(|m| m.as_list())
                            .and_then(|l| l.get(1))
                            .and_then(|x| x.as_atom())
                            .and_then(parse_mm_atom);
                        if let Some(v) = min_mm {
                            match kind {
                                "edge_clearance" => {
                                    rules.min_copper_edge_clearance_mm =
                                        rules.min_copper_edge_clearance_mm.max(v);
                                }
                                "hole_clearance" => {
                                    rules.min_hole_clearance_mm =
                                        rules.min_hole_clearance_mm.max(v);
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
    }
    rules
}

fn parse_mm_atom(s: &str) -> Option<f64> {
    let trimmed = s.trim();
    if let Some(v) = trimmed.strip_suffix("mm") {
        v.trim().parse::<f64>().ok()
    } else if let Some(v) = trimmed.strip_suffix("mil") {
        v.trim().parse::<f64>().ok().map(|m| m * 0.0254)
    } else {
        trimmed.parse::<f64>().ok()
    }
}

// ============================================================================
// Geometry helpers: 3-point circular arcs & Edge.Cuts polygon chaining
// ============================================================================

/// How far the straight pieces of a curved track are from its arc at most, in mm.
const CURVE: f64 = 0.0005;

fn discretize_arc_3pt(
    sx: f64,
    sy: f64,
    mx: f64,
    my: f64,
    ex: f64,
    ey: f64,
    n_segs: usize,
) -> Vec<(f64, f64)> {
    let d = 2.0 * (sx * (my - ey) + mx * (ey - sy) + ex * (sy - my));
    if d.abs() < 1e-9 {
        return vec![(sx, sy), (mx, my), (ex, ey)];
    }
    let s2 = sx * sx + sy * sy;
    let m2 = mx * mx + my * my;
    let e2 = ex * ex + ey * ey;
    let cx = (s2 * (my - ey) + m2 * (ey - sy) + e2 * (sy - my)) / d;
    let cy = (s2 * (ex - mx) + m2 * (sx - ex) + e2 * (mx - sx)) / d;
    let r = (sx - cx).hypot(sy - cy);
    let a0 = (sy - cy).atan2(sx - cx);
    let am = (my - cy).atan2(mx - cx);
    let a1 = (ey - cy).atan2(ex - cx);

    let norm = |mut a: f64| -> f64 {
        while a < 0.0 {
            a += std::f64::consts::TAU;
        }
        while a >= std::f64::consts::TAU {
            a -= std::f64::consts::TAU;
        }
        a
    };
    let ccw_m = norm(am - a0);
    let ccw_1 = norm(a1 - a0);
    let sweep = if ccw_m <= ccw_1 {
        ccw_1
    } else {
        ccw_1 - std::f64::consts::TAU
    };
    let mut pts = Vec::with_capacity(n_segs + 1);
    for i in 0..=n_segs {
        let t = (i as f64) / (n_segs as f64);
        let a = a0 + sweep * t;
        pts.push((cx + r * a.cos(), cy + r * a.sin()));
    }
    pts
}

type Seg2D = ((f64, f64), (f64, f64));

fn chain_edge_segments(segs: &[Seg2D]) -> Vec<IntPoint> {
    if segs.is_empty() {
        return Vec::new();
    }
    let mut used = vec![false; segs.len()];
    let mut best_loop: Vec<(f64, f64)> = Vec::new();
    let mut best_size = -1.0;
    // A round cutout has more points than a rectangular board, so size decides.
    let size = |pts: &[(f64, f64)]| {
        let span = |pick: fn(&(f64, f64)) -> f64| {
            let (lo, hi) = pts.iter().map(pick).fold((f64::MAX, f64::MIN), |(lo, hi), v| (lo.min(v), hi.max(v)));
            hi - lo
        };
        span(|p| p.0) * span(|p| p.1)
    };
    let tol = 0.08; // 0.08 mm endpoint matching tolerance

    for start_idx in 0..segs.len() {
        if used[start_idx] {
            continue;
        }
        used[start_idx] = true;
        let mut chain = vec![segs[start_idx].0, segs[start_idx].1];
        loop {
            let cur = *chain.last().unwrap();
            let mut found = None;
            let mut best_d = tol;
            for (j, &(a, b)) in segs.iter().enumerate() {
                if used[j] {
                    continue;
                }
                let da = (a.0 - cur.0).hypot(a.1 - cur.1);
                if da < best_d {
                    best_d = da;
                    found = Some((j, b));
                }
                let db = (b.0 - cur.0).hypot(b.1 - cur.1);
                if db < best_d {
                    best_d = db;
                    found = Some((j, a));
                }
            }
            if let Some((j, next_pt)) = found {
                used[j] = true;
                chain.push(next_pt);
            } else {
                break;
            }
        }
        if size(&chain) > best_size {
            best_size = size(&chain);
            best_loop = chain;
        }
    }
    // Remove closing duplicate if identical to start
    if best_loop.len() >= 2 {
        let f = best_loop[0];
        let l = *best_loop.last().unwrap();
        if (f.0 - l.0).hypot(f.1 - l.1) < tol {
            best_loop.pop();
        }
    }
    best_loop
        .into_iter()
        .map(|(x, y)| kicad_pt(x, y))
        .collect()
}

pub fn extract_xy(node: &Sexp, key: &str) -> Option<(f64, f64)> {
    let sub = node.find_first(key)?.as_list()?;
    if sub.len() >= 3 {
        Some((sub[1].as_f64()?, sub[2].as_f64()?))
    } else {
        None
    }
}

pub fn extract_at(node: &Sexp) -> Option<(f64, f64, f64)> {
    let sub = node.find_first("at")?.as_list()?;
    if sub.len() >= 3 {
        let x = sub[1].as_f64()?;
        let y = sub[2].as_f64()?;
        let ang = sub.get(3).and_then(|a| a.as_f64()).unwrap_or(0.0);
        Some((x, y, ang))
    } else {
        None
    }
}

pub fn extract_layer_atom<'s>(node: &'s Sexp<'_>) -> Option<&'s str> {
    node.find_first("layer")?
        .as_list()?
        .get(1)?
        .as_atom()
}

pub fn extract_stroke_width(node: &Sexp) -> f64 {
    if let Some(st) = node.find_first("stroke") {
        if let Some(w) = st
            .find_first("width")
            .and_then(|x| x.as_list())
            .and_then(|l| l.get(1))
            .and_then(|v| v.as_f64())
        {
            return w;
        }
    }
    node.find_first("width")
        .and_then(|x| x.as_list())
        .and_then(|l| l.get(1))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.15)
}

fn extract_pts(node: &Sexp) -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    let Some(pts_node) = node.find_first("pts") else {
        return out;
    };
    for c in pts_node.find_all("xy") {
        if let Some(l) = c.as_list() {
            if l.len() >= 3 {
                if let (Some(x), Some(y)) = (l[1].as_f64(), l[2].as_f64()) {
                    out.push((x, y));
                }
            }
        }
    }
    out
}

/// Map a KiCad layer name (`"F.Cu"`, `"B.Cu"`, `"F.Mask"`, `"B.Mask"`, or alias) to `(copper_layer_idx, is_mask)`.
fn resolve_obstacle_layer(
    layer_name: &str,
    layer_by_name: &HashMap<String, usize>,
) -> Option<(usize, bool)> {
    if let Some(&idx) = layer_by_name.get(layer_name) {
        return Some((idx, false));
    }
    if layer_name.eq_ignore_ascii_case("F.Mask") {
        return layer_by_name.get("F.Cu").copied().map(|i| (i, true));
    }
    if layer_name.eq_ignore_ascii_case("B.Mask") {
        return layer_by_name.get("B.Cu").copied().map(|i| (i, true));
    }
    None
}

/// Conservative rotated bounding octagon for a KiCad `gr_text` / `fp_text` on a copper layer.
#[allow(clippy::too_many_arguments)]
fn text_keepout_octagon(
    text: &str,
    cx_mm: f64,
    cy_mm: f64,
    rot_deg: f64,
    font_w_mm: f64,
    font_h_mm: f64,
    thickness_mm: f64,
    justify_left: bool,
    justify_right: bool,
    justify_top: bool,
    justify_bottom: bool,
    justify_mirror: bool,
) -> IntOctagon {
    let lines: Vec<&str> = text.split('\n').collect();
    let max_chars = lines
        .iter()
        .map(|l| l.chars().count())
        .max()
        .unwrap_or(1)
        .max(1) as f64;
    let n_lines = lines.len().max(1) as f64;
    // KiCad stroke font advance is ~0.95..1.05 * font_w per glyph + stroke half-width + generous safety pad
    let pad = (thickness_mm * 0.65).max(0.12) + 0.15;
    let total_w = max_chars * font_w_mm * 1.05 + pad * 2.0;
    let total_h = (n_lines * font_h_mm * 1.35) + pad * 2.0;

    let (x0, x1) = if justify_left && !justify_mirror || justify_right && justify_mirror {
        (-pad, total_w - pad)
    } else if justify_right && !justify_mirror || justify_left && justify_mirror {
        (-(total_w - pad), pad)
    } else {
        (-total_w * 0.5, total_w * 0.5)
    };
    let (y0, y1) = if justify_top {
        (-pad, total_h - pad)
    } else if justify_bottom {
        (-(total_h - pad), pad)
    } else {
        (-total_h * 0.5, total_h * 0.5)
    };

    let corners = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)];
    let pts: Vec<IntPoint> = corners
        .iter()
        .map(|&(lx, ly)| fp_local_to_board(cx_mm, cy_mm, rot_deg, lx, ly))
        .collect();
    IntOctagon::from_points(&pts)
}

/// Insert a KiCad graphic item (`gr_*` or `fp_*`) on copper or mask layer as `ObstacleArea`(s).
#[allow(clippy::too_many_arguments)]
fn insert_graphic_obstacle(
    board: &mut Board,
    node: &Sexp,
    layer_idx: usize,
    is_mask: bool,
    fp_origin: Option<(f64, f64, f64)>,
) {
    let head = node.head().unwrap_or("");
    let extra_pad = if is_mask { mm_i32(0.005) } else { mm_i32(0.03) };
    let sw_half = mm_i32(extract_stroke_width(node) * 0.5).max(mm_i32(0.02));
    let xform = |x: f64, y: f64| -> IntPoint {
        if let Some((fx, fy, fa)) = fp_origin {
            fp_local_to_board(fx, fy, fa, x, y)
        } else {
            kicad_pt(x, y)
        }
    };

    let mut octs: Vec<IntOctagon> = Vec::new();
    match head {
        "gr_line" | "fp_line" => {
            if let (Some((x0, y0)), Some((x1, y1))) = (extract_xy(node, "start"), extract_xy(node, "end")) {
                let a = xform(x0, y0);
                let b = xform(x1, y1);
                octs.push(IntOctagon::from_segment(a, b, sw_half + extra_pad));
            }
        }
        "gr_arc" | "fp_arc" => {
            if let Some(((sx, sy), (mx, my), (ex, ey))) = arc_points(node) {
                let pts = discretize_arc_3pt(sx, sy, mx, my, ex, ey, 8);
                for w in pts.windows(2) {
                    let a = xform(w[0].0, w[0].1);
                    let b = xform(w[1].0, w[1].1);
                    octs.push(IntOctagon::from_segment(a, b, sw_half + extra_pad));
                }
            }
        }
        "gr_circle" | "fp_circle" => {
            if let (Some((cx, cy)), Some((ex, ey))) = (extract_xy(node, "center"), extract_xy(node, "end")) {
                let r_mm = (ex - cx).hypot(ey - cy);
                let c = xform(cx, cy);
                octs.push(IntOctagon::from_circle(c.x, c.y, mm_i32(r_mm) + sw_half + extra_pad));
            }
        }
        "gr_rect" | "fp_rect" => {
            if let (Some((x0, y0)), Some((x1, y1))) = (extract_xy(node, "start"), extract_xy(node, "end")) {
                let corners = [
                    xform(x0, y0),
                    xform(x1, y0),
                    xform(x1, y1),
                    xform(x0, y1),
                ];
                octs.push(IntOctagon::from_points(&corners).offset((sw_half + extra_pad) as f64));
            }
        }
        "gr_poly" | "fp_poly" => {
            let raw = extract_pts(node);
            if raw.len() >= 3 {
                let pts: Vec<IntPoint> = raw.iter().map(|&(x, y)| xform(x, y)).collect();
                octs.push(IntOctagon::from_points(&pts).offset((sw_half + extra_pad) as f64));
            }
        }
        _ => {}
    }

    for oct in octs {
        // For solder-mask aperture keepouts (`is_mask`), KiCad DRC only triggers `solder_mask_bridge`
        // when copper overlaps the mask opening (0 mm clearance required beyond trace half-width!).
        // Using clearance_class 0 avoids bloating logo keepouts into nearby SMD pads (e.g. stickhub U1).
        board.insert_item(Item {
            id: 0,
            net_no: 0,
            clearance_class: if is_mask { 0 } else { 1 },
            fixed: FixedState::SystemFixed,
            alive: true,
            kind: ItemKind::ObstacleArea {
                layer: layer_idx,
                shape: oct,
                is_via_keepout: true,
                is_trace_keepout: true,
                is_pour_keepout: !is_mask,
            },
            leaf_ids: Vec::new(),
        });
    }
}

fn polygon_area_abs(pts: &[IntPoint]) -> f64 {
    if pts.len() < 3 {
        return 0.0;
    }
    let mut sum = 0.0f64;
    for i in 0..pts.len() {
        let a = pts[i];
        let b = pts[(i + 1) % pts.len()];
        sum += (a.x as f64) * (b.y as f64) - (b.x as f64) * (a.y as f64);
    }
    (sum * 0.5).abs()
}

/// The number after the head of a child list `(key 1.5)`.
fn child_f64(node: &Sexp, key: &str) -> Option<f64> {
    node.find_first(key)?.as_list()?.get(1)?.as_f64()
}

/// The copper zones on signal layers of a board file with the settings that decide their fill,
/// the pads with a zone connection of their own and the rule areas that forbid pour, mapped onto
/// `board` by net name, layer name and pad position (so it serves a board loaded from the file
/// and one loaded from its Specctra export alike).
fn collect_pour_info(
    pcb: &Sexp,
    pro: &ProRules,
    board: &Board,
    layer_by_name: &HashMap<String, usize>,
) -> PourInfo {
    let mut info = PourInfo {
        edge_clearance: mm_i32(pro.min_copper_edge_clearance_mm.max(0.0)),
        hole_clearance: mm_i32(pro.min_hole_clearance_mm.max(0.0)),
        exact: true,
        ..PourInfo::default()
    };
    let layer_of = |name: &str| {
        layer_by_name
            .get(name)
            .copied()
            .or_else(|| board.layers.iter().position(|l| l.name == name))
    };
    let zone_layers = |znode: &Sexp| -> Vec<usize> {
        let mut out: Vec<usize> = Vec::new();
        for key in ["layer", "layers"] {
            if let Some(l) = znode.find_first(key).and_then(|n| n.as_list()) {
                for a in l.iter().skip(1) {
                    match a.as_atom() {
                        Some("*.Cu") | Some("F&B.Cu") => out.extend(0..board.layers.len()),
                        Some(name) => out.extend(layer_of(name)),
                        None => {}
                    }
                }
            }
        }
        out.sort_unstable();
        out.dedup();
        out
    };
    for znode in pcb.find_all("zone") {
        let layers = zone_layers(znode);
        let polys: Vec<Vec<IntPoint>> = znode
            .find_all("polygon")
            .map(|p| extract_pts(p).into_iter().map(|(x, y)| kicad_pt(x, y)).collect::<Vec<IntPoint>>())
            .filter(|p| p.len() >= 3)
            .collect();
        if layers.is_empty() || polys.is_empty() {
            continue;
        }
        if let Some(ko) = znode.find_first("keepout") {
            let no_pour = ko
                .find_first("copperpour")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|a| a.as_atom())
                == Some("not_allowed");
            if no_pour {
                for &li in &layers {
                    if board.layers[li].is_signal {
                        info.keepouts.push((li, polys[0].clone()));
                    }
                }
            }
            continue;
        }
        let net_no = znode
            .find_first("net_name")
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|a| a.as_atom())
            .and_then(|name| board.net_by_name.get(name).copied())
            .unwrap_or(0);
        if net_no <= 0 {
            continue;
        }
        let cp = znode.find_first("connect_pads");
        let (smd_conn, pth_conn) = match cp
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|a| a.as_atom())
        {
            Some("yes") => (PadConn::Solid, PadConn::Solid),
            Some("no") => (PadConn::None, PadConn::None),
            Some("thru_hole_only") => (PadConn::Solid, PadConn::Thermal),
            _ => (PadConn::Thermal, PadConn::Thermal),
        };
        let fill = znode.find_first("fill");
        let hatched = fill
            .and_then(|f| f.find_first("mode"))
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|a| a.as_atom())
            == Some("hatch");
        let smoothed = fill.and_then(|f| f.find_first("smoothing")).is_some();
        let zone = PourZone {
            net_no,
            layer: 0,
            outline: polys[0].clone(),
            clearance: mm_i32(cp.and_then(|n| child_f64(n, "clearance")).unwrap_or(0.5)),
            min_thickness: mm_i32(child_f64(znode, "min_thickness").unwrap_or(0.25)),
            smd_conn,
            pth_conn,
            thermal_gap: mm_i32(fill.and_then(|f| child_f64(f, "thermal_gap")).unwrap_or(0.5)),
            priority: child_f64(znode, "priority").unwrap_or(0.0) as i32,
            corner_radius: if smoothed {
                mm_i32(fill.and_then(|f| child_f64(f, "radius")).unwrap_or(0.0))
            } else {
                0
            },
            solid_fill: !hatched,
        };
        for &li in &layers {
            if !board.layers[li].is_signal {
                continue;
            }
            info.zones.push(PourZone { layer: li, ..zone.clone() });
            // Further polygons of a zone are cutouts of its outline.
            for hole in polys.iter().skip(1) {
                info.keepouts.push((li, hole.clone()));
            }
        }
    }
    if info.zones.is_empty() {
        return info;
    }

    // Pads with a zone connection of their own, found again on the board by position.
    let mut pins_at: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
    for it in &board.items {
        if let ItemKind::Pin { center, .. } = &it.kind {
            if it.alive && info.zones.iter().any(|z| z.net_no == it.net_no) {
                pins_at.entry((center.x >> 6, center.y >> 6)).or_default().push(it.id);
            }
        }
    }
    for fp in pcb.find_all("footprint").chain(pcb.find_all("module")) {
        let Some((fx, fy, fa)) = extract_at(fp) else { continue };
        let fp_conn = child_f64(fp, "zone_connect").map(|v| v as i32);
        for pnode in fp.find_all("pad") {
            let Some(mode) = child_f64(pnode, "zone_connect").map(|v| v as i32).or(fp_conn) else {
                continue;
            };
            let Some(pl) = pnode.as_list() else { continue };
            let is_pth = pl.get(2).and_then(|a| a.as_atom()) == Some("thru_hole");
            let conn = match mode {
                0 => PadConn::None,
                1 => PadConn::Thermal,
                2 => PadConn::Solid,
                3 if is_pth => PadConn::Thermal,
                3 => PadConn::Solid,
                _ => continue,
            };
            let (lx, ly, _) = extract_at(pnode).unwrap_or((0.0, 0.0, fa));
            let c = fp_local_to_board(fx, fy, fa, lx, ly);
            let gap = child_f64(pnode, "thermal_gap").map(mm_i32).unwrap_or(-1);
            for dx in -1..=1 {
                for dy in -1..=1 {
                    let Some(ids) = pins_at.get(&((c.x >> 6) + dx, (c.y >> 6) + dy)) else { continue };
                    for &id in ids {
                        if let ItemKind::Pin { center, .. } = &board.items[id].kind {
                            if (center.x - c.x).abs() <= 20
                                && (center.y - c.y).abs() <= 20
                                && !info.pad_conn.iter().any(|&(pid, _, _)| pid == id)
                            {
                                info.pad_conn.push((id, conn, gap));
                            }
                        }
                    }
                }
            }
        }
    }
    info
}

/// Maps a KiCad board's copper layer names and aliases onto `board.layers` indices (falling back
/// to stackup order when both have the same number of copper layers, so DSN files with custom
/// aliases like `top_copper` / `top_cu` map cleanly to `F.Cu` / `B.Cu`).
fn map_kicad_layers(pcb: &Sexp, board: &Board) -> HashMap<String, usize> {
    let mut map: HashMap<String, usize> = HashMap::new();
    for (idx, l) in board.layers.iter().enumerate() {
        map.insert(l.name.clone(), idx);
    }
    let mut pcb_cu: Vec<(String, Option<String>)> = Vec::new();
    if let Some(lnode) = pcb.find_first("layers") {
        for entry in lnode.as_list().unwrap_or(&[]).iter().skip(1) {
            let Some(el) = entry.as_list() else { continue };
            if el.len() < 3 {
                continue;
            }
            let Some(cname) = el[1].as_atom() else { continue };
            let Some(ltype) = el[2].as_atom() else { continue };
            let is_cu = cname.ends_with(".Cu")
                || ltype.eq_ignore_ascii_case("signal")
                || ltype.eq_ignore_ascii_case("power")
                || ltype.eq_ignore_ascii_case("mixed");
            if is_cu {
                let alias = el.get(3).and_then(|x| x.as_atom()).map(ToString::to_string);
                pcb_cu.push((cname.to_string(), alias));
            }
        }
    }
    let same_count = pcb_cu.len() == board.layers.len();
    for (pos, (cname, alias)) in pcb_cu.into_iter().enumerate() {
        let target = map
            .get(&cname)
            .copied()
            .or_else(|| alias.as_ref().and_then(|a| map.get(a).copied()))
            .or_else(|| same_count.then_some(pos));
        if let Some(idx) = target {
            map.insert(cname, idx);
            if let Some(a) = alias {
                map.insert(a, idx);
            }
        }
    }
    if !board.layers.is_empty() {
        map.entry("F.Cu".to_string()).or_insert(0);
        map.entry("B.Cu".to_string()).or_insert(board.layers.len() - 1);
    }
    map
}

/// Finds a sibling `.kicad_pcb` beside a `.dsn` file: exact stem match first, otherwise a unique
/// `.kicad_pcb` in the same directory (still verified via `pads_match_board`).
fn find_sibling_pcb(dsn_path: &Path) -> Option<std::path::PathBuf> {
    let same_stem = dsn_path.with_extension("kicad_pcb");
    if same_stem.is_file() {
        return Some(same_stem);
    }
    let parent = dsn_path.parent()?;
    let mut found: Vec<std::path::PathBuf> = fs::read_dir(parent)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|s| s.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("kicad_pcb"))
        })
        .collect();
    if found.len() == 1 {
        found.pop()
    } else {
        None
    }
}

/// For a board loaded from a Specctra `.dsn` file: when the KiCad `.kicad_pcb` it was exported
/// from lies beside it (and passes `pads_match_board`), import the KiCad rules and non-net
/// obstacles that Specctra DSN omits:
/// - zone fill settings (when `pour::may_carry`),
/// - edge clearance, hole-to-hole clearance, and pad drill radii / NPTH clearances,
/// - copper text (`gr_text`, visible `fp_text`), copper/mask graphics (`gr_*`, `fp_*` on padless
///   logo footprints), and footprint-local keepout zones.
pub fn read_sibling_board_extras(dsn_path: &Path, board: &mut Board) -> Option<std::path::PathBuf> {
    let pcb_path = find_sibling_pcb(dsn_path)?;
    let text = fs::read_to_string(&pcb_path).ok()?;
    let roots = parse(&text).ok()?;
    let pcb = roots.iter().find(|n| n.is_head("kicad_pcb"))?;
    if !pads_match_board(pcb, board) {
        return None;
    }

    let pro = load_pro_rules(&pcb_path);
    let layer_by_name = map_kicad_layers(pcb, board);

    // 1. Zone fill settings (only for boards that can carry a net on a pour).
    if crate::pour::may_carry(board) {
        let info = collect_pour_info(pcb, &pro, board, &layer_by_name);
        board.pour = std::sync::Arc::new(info);
    }

    // 1b. Single-side signal-pour effective clearance (matching `load_kicad_pcb`) so
    // `repair_signal_pour_islands` uses the true KiCad zone clearance + half min_thickness in DSN mode.
    if board.nets.iter().any(|n| !n.signal_pour_layers.is_empty()) {
        for znode in pcb.find_all("zone") {
            if znode.find_first("keepout").is_some() {
                continue;
            }
            let is_teardrop = znode
                .find_first("attr")
                .and_then(|a| a.find_first("teardrop"))
                .is_some()
                || znode.find_first("teardrop").is_some();
            if is_teardrop {
                continue;
            }
            let znet_name = znode
                .find_first("net_name")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|v| v.as_atom())
                .unwrap_or("");
            if znet_name.is_empty() {
                continue;
            }
            let matches_pour_net = board
                .nets
                .iter()
                .any(|n| !n.signal_pour_layers.is_empty() && n.name == znet_name);
            if !matches_pour_net {
                continue;
            }
            let z_cl_mm = znode
                .find_first("connect_pads")
                .and_then(|cp| cp.find_first("clearance"))
                .and_then(|c| c.as_list())
                .and_then(|l| l.get(1))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.5);
            let z_min_t_mm = znode
                .find_first("min_thickness")
                .and_then(|m| m.as_list())
                .and_then(|l| l.get(1))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.2);
            let eff_pour_cl = mm_i32(z_cl_mm + 0.5 * z_min_t_mm);
            if eff_pour_cl > board.signal_pour_clearance {
                board.signal_pour_clearance = eff_pour_cl;
            }
        }
    }

    // 2. Edge clearance and hole-to-hole clearance from `.kicad_pro` (matching `load_kicad_pcb`).
    let edge_cl = if pro.min_copper_edge_clearance_mm >= 0.05 {
        mm_i32(pro.min_copper_edge_clearance_mm)
    } else if board.has_non_rect_boundary() {
        mm_i32(0.16)
    } else {
        0
    };
    if edge_cl > board.boundary_clearance {
        board.boundary_clearance = edge_cl;
        board.boundary_grid = Default::default();
    }

    let hole_cl = if pro.min_hole_to_hole_mm >= 0.05 {
        mm_i32(pro.min_hole_to_hole_mm)
    } else {
        mm_i32(0.25)
    };
    if hole_cl > board.hole_clearance {
        board.hole_clearance = hole_cl;
    }

    // Clamp DSN track widths and via padstacks against `.kicad_pro` board design-rule minimums
    // (a board whose netclass sits below board setup constraints otherwise triggers track_width /
    // via_diameter / drill_out_of_range DRC errors after SES import).
    let min_hw = mm_i32(pro.min_track_width_mm * 0.5);
    if min_hw > 0 {
        if board.default_trace_half_width < min_hw {
            board.default_trace_half_width = min_hw;
        }
        for nc in &mut board.net_classes {
            if nc.trace_half_width < min_hw {
                nc.trace_half_width = min_hw;
            }
        }
    }
    let min_via_r = mm_i32(pro.min_via_diameter_mm * 0.5);
    let min_via_drill_r = mm_i32(pro.min_through_hole_diameter_mm * 0.5);
    if min_via_r > 0 || min_via_drill_r > 0 {
        let ps_ok = |ps: &Padstack| -> bool {
            let r = ps.radius_on(0);
            let dr_ok = min_via_drill_r <= 0 || ps.drill_radius <= 0 || ps.drill_radius >= min_via_drill_r;
            let r_ok = min_via_r <= 0 || r >= min_via_r;
            r_ok && dr_ok
        };
        if let Some(&fallback_ps) = board
            .via_padstack_indices
            .iter()
            .filter(|&&idx| board.padstacks.get(idx).is_some_and(ps_ok))
            .min_by_key(|&&idx| board.padstacks[idx].radius_on(0))
        {
            if !board.padstacks.get(board.default_via_padstack_idx).is_some_and(ps_ok) {
                board.default_via_padstack_idx = fallback_ps;
            }
            for nc in &mut board.net_classes {
                if !board.padstacks.get(nc.via_padstack_idx).is_some_and(ps_ok) {
                    nc.via_padstack_idx = fallback_ps;
                }
            }
        }
    }

    // Index existing pins by quantized position so we can fill in exact KiCad `drill_radius`.
    let mut pins_at: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
    for it in &board.items {
        if let ItemKind::Pin { center, .. } = &it.kind {
            if it.alive {
                pins_at.entry((center.x >> 6, center.y >> 6)).or_default().push(it.id);
            }
        }
    }
    // Track padless mask obstacles already inserted by `dsn.rs` so we do not duplicate them.
    let existing_mask_centers: Vec<(usize, IntPoint)> = board
        .items
        .iter()
        .filter_map(|it| {
            if it.alive && it.clearance_class == 0 {
                if let ItemKind::ObstacleArea { layer, shape, is_pour_keepout: false, .. } = &it.kind {
                    let bx = shape.bounding_box();
                    return Some((*layer, IntPoint::new((bx.lx + bx.rx) / 2, (bx.ly + bx.uy) / 2)));
                }
            }
            None
        })
        .collect();

    // 3. Footprints: pad drill radii and copper/mask fp_text & graphics.
    // (Footprint keepout zones and NPTH holes are already exported into Specctra DSN.)
    for child in pcb.as_list().unwrap_or(&[]).iter().skip(1) {
        let h = child.head().unwrap_or("");
        if h != "footprint" && h != "module" {
            continue;
        }
        let (fx, fy, fa) = extract_at(child).unwrap_or((0.0, 0.0, 0.0));
        let fp_center = kicad_pt(fx, fy);

        for fpt in child.find_all("fp_text") {
            let Some(fl) = fpt.as_list() else { continue };
            let Some(lay) = extract_layer_atom(fpt) else { continue };
            let is_hidden = fpt.find_first("hide").is_some()
                && fpt
                    .find_first("hide")
                    .and_then(|hn| hn.as_list())
                    .and_then(|l| l.get(1))
                    .and_then(|a| a.as_atom())
                    != Some("no");
            if is_hidden {
                continue;
            }
            if let Some((lidx, is_mask)) = resolve_obstacle_layer(lay, &layer_by_name) {
                if let (Some(txt), Some((tx, ty, tang))) =
                    (fl.get(2).and_then(|a| a.as_atom()), extract_at(fpt))
                {
                    if !txt.trim().is_empty() {
                        let (fw, fh, th, jl, jr, jt, jb, jm) = extract_text_effects(fpt);
                        let bpt = fp_local_to_board(fx, fy, fa, tx, ty);
                        let (bx_mm, by_mm) = to_kicad_xy(bpt);
                        let oct = text_keepout_octagon(
                            txt, bx_mm, by_mm, tang, fw, fh, th, jl, jr, jt, jb, jm,
                        );
                        board.insert_item(Item {
                            id: 0,
                            net_no: 0,
                            clearance_class: if is_mask { 0 } else { 1 },
                            fixed: FixedState::SystemFixed,
                            alive: true,
                            kind: ItemKind::ObstacleArea {
                                layer: lidx,
                                shape: oct,
                                is_via_keepout: true,
                                is_trace_keepout: true,
                                is_pour_keepout: !is_mask,
                            },
                            leaf_ids: Vec::new(),
                        });
                    }
                }
            }
        }

        let fp_has_pads = child.find_first("pad").is_some();
        for fc in child.as_list().unwrap_or(&[]).iter().skip(1) {
            let fh = fc.head().unwrap_or("");
            if matches!(fh, "fp_line" | "fp_arc" | "fp_circle" | "fp_rect" | "fp_poly") {
                if let Some(lay) = extract_layer_atom(fc) {
                    if let Some((lidx, is_mask)) = resolve_obstacle_layer(lay, &layer_by_name) {
                        if !is_mask {
                            insert_graphic_obstacle(board, fc, lidx, false, Some((fx, fy, fa)));
                        } else if !fp_has_pads {
                            let already = existing_mask_centers.iter().any(|&(ml, mc)| {
                                ml == lidx && (mc.x - fp_center.x).abs() <= 2000 && (mc.y - fp_center.y).abs() <= 2000
                            });
                            if !already {
                                insert_graphic_obstacle(board, fc, lidx, true, Some((fx, fy, fa)));
                            }
                        }
                    }
                }
            }
        }

        // Pad drill radii (for hole-to-hole DRC checks) and per-pad `(clearance X)` overrides.
        for pnode in child.find_all("pad") {
            let Some(pl) = pnode.as_list() else { continue };
            if pl.len() < 4 {
                continue;
            }
            let pad_type = pl[2].as_atom().unwrap_or("smd");
            if pad_type == "np_thru_hole" {
                continue;
            }
            let drill_mm = pnode
                .find_first("drill")
                .and_then(|d| d.as_list())
                .and_then(|dl| {
                    dl.iter().skip(1).filter_map(|x| x.as_f64()).fold(None, |acc: Option<f64>, v| {
                        Some(acc.map_or(v, |a| a.max(v)))
                    })
                })
                .unwrap_or(0.0);
            let drill_r = mm_i32(drill_mm * 0.5);
            let pad_cl = child_f64(pnode, "clearance").map(mm_i32).unwrap_or(0);
            if drill_r <= 0 && pad_cl <= 0 {
                continue;
            }
            let (lx, ly, _) = extract_at(pnode).unwrap_or((0.0, 0.0, fa));
            let c = fp_local_to_board(fx, fy, fa, lx, ly);
            for dx in -1..=1 {
                for dy in -1..=1 {
                    let Some(ids) = pins_at.get(&((c.x >> 6) + dx, (c.y >> 6) + dy)) else { continue };
                    for &id in ids {
                        let matched = matches!(
                            &board.items[id].kind,
                            ItemKind::Pin { center, .. }
                                if (center.x - c.x).abs() <= 20 && (center.y - c.y).abs() <= 20
                        );
                        if !matched {
                            continue;
                        }
                        if drill_r > 0 {
                            if let ItemKind::Pin { drill_radius, .. } = &mut board.items[id].kind {
                                if *drill_radius < drill_r {
                                    *drill_radius = drill_r;
                                }
                            }
                        }
                        if pad_cl > 0 {
                            let cur_cl = board.clearance.value(1, board.items[id].clearance_class);
                            if pad_cl > cur_cl {
                                let cname = format!("__pad_cl_{pad_cl}");
                                let new_cls = if let Some(existing) =
                                    board.clearance.names.iter().position(|n| n == &cname)
                                {
                                    existing
                                } else {
                                    board.clearance.add_class(cname, pad_cl)
                                };
                                board.items[id].clearance_class = new_cls;
                            }
                        }
                    }
                }
            }
        }
    }

    // 4. Top-level copper text (`gr_text`) and copper/mask graphics (`gr_*`, excluding Edge.Cuts).
    for child in pcb.as_list().unwrap_or(&[]).iter().skip(1) {
        let h = child.head().unwrap_or("");
        if h == "gr_text" {
            let Some(lay) = extract_layer_atom(child) else { continue };
            let Some((lidx, is_mask)) = resolve_obstacle_layer(lay, &layer_by_name) else { continue };
            let Some(gl) = child.as_list() else { continue };
            let Some(txt) = gl.get(1).and_then(|a| a.as_atom()) else { continue };
            if txt.trim().is_empty() {
                continue;
            }
            let Some((tx, ty, tang)) = extract_at(child) else { continue };
            let (fw, fh, th, jl, jr, jt, jb, jm) = extract_text_effects(child);
            let oct = text_keepout_octagon(txt, tx, ty, tang, fw, fh, th, jl, jr, jt, jb, jm);
            board.insert_item(Item {
                id: 0,
                net_no: 0,
                clearance_class: if is_mask { 0 } else { 1 },
                fixed: FixedState::SystemFixed,
                alive: true,
                kind: ItemKind::ObstacleArea {
                    layer: lidx,
                    shape: oct,
                    is_via_keepout: true,
                    is_trace_keepout: true,
                    is_pour_keepout: !is_mask,
                },
                leaf_ids: Vec::new(),
            });
        } else if matches!(h, "gr_line" | "gr_arc" | "gr_circle" | "gr_rect" | "gr_poly") {
            let Some(lay) = extract_layer_atom(child) else { continue };
            if lay == "Edge.Cuts" {
                continue;
            }
            if let Some((lidx, is_mask)) = resolve_obstacle_layer(lay, &layer_by_name) {
                insert_graphic_obstacle(board, child, lidx, is_mask, None);
            }
        }
    }

    Some(pcb_path)
}

/// Whether the pads of the board file lie where `board` has its pins. Then the two describe the
/// same placement in the same coordinates; a Specctra file of another resolution, or a board
/// that was changed after the export, does not pass, and its zones would lie elsewhere.
fn pads_match_board(pcb: &Sexp, board: &Board) -> bool {
    let mut pads: HashSet<(i32, i32)> = HashSet::new();
    for fp in pcb.find_all("footprint").chain(pcb.find_all("module")) {
        let Some((fx, fy, fa)) = extract_at(fp) else { continue };
        for pnode in fp.find_all("pad") {
            let (lx, ly, _) = extract_at(pnode).unwrap_or((0.0, 0.0, fa));
            let c = fp_local_to_board(fx, fy, fa, lx, ly);
            pads.insert((c.x >> 6, c.y >> 6));
        }
    }
    let (mut pins, mut found) = (0usize, 0usize);
    for it in &board.items {
        if let ItemKind::Pin { center, .. } = &it.kind {
            if !it.alive {
                continue;
            }
            pins += 1;
            let (bx, by) = (center.x >> 6, center.y >> 6);
            if (-1..=1).any(|dx| (-1..=1).any(|dy| pads.contains(&(bx + dx, by + dy)))) {
                found += 1;
            }
        }
    }
    // All but a few: a pad whose anchor the export moved must not turn the file away.
    pins >= 2 && found * 50 >= pins * 49
}

pub fn load_kicad_pcb(path: &Path) -> Result<Board, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("Failed reading {}: {e}", path.display()))?;
    let roots = parse(&text)?;
    let pcb = roots
        .iter()
        .find(|n| n.is_head("kicad_pcb"))
        .ok_or_else(|| "Missing top-level (kicad_pcb ...) form".to_string())?;

    let pro = load_pro_rules(path);

    // 1. Copper layers
    let mut layers: Vec<Layer> = Vec::new();
    let mut layer_by_name: HashMap<String, usize> = HashMap::new();
    if let Some(lnode) = pcb.find_first("layers") {
        for entry in lnode.as_list().unwrap_or(&[]).iter().skip(1) {
            let Some(el) = entry.as_list() else { continue };
            if el.len() < 3 {
                continue;
            }
            let Some(cname) = el[1].as_atom() else { continue };
            let Some(ltype) = el[2].as_atom() else { continue };
            let is_cu = cname.ends_with(".Cu")
                || ltype.eq_ignore_ascii_case("signal")
                || ltype.eq_ignore_ascii_case("power")
                || ltype.eq_ignore_ascii_case("mixed");
            if !is_cu {
                continue;
            }
            let idx = layers.len();
            let is_signal = ltype.eq_ignore_ascii_case("signal") || ltype.eq_ignore_ascii_case("mixed");
            layers.push(Layer {
                name: cname.to_string(),
                is_signal,
                index: idx,
            });
            layer_by_name.insert(cname.to_string(), idx);
            if let Some(alias) = el.get(3).and_then(|x| x.as_atom()) {
                layer_by_name.insert(alias.to_string(), idx);
            }
        }
    }
    if layers.is_empty() {
        layers.push(Layer { name: "F.Cu".to_string(), is_signal: true, index: 0 });
        layers.push(Layer { name: "B.Cu".to_string(), is_signal: true, index: 1 });
        layer_by_name.insert("F.Cu".to_string(), 0);
        layer_by_name.insert("B.Cu".to_string(), 1);
    }
    let n_layers = layers.len();

    // 2. Edge.Cuts outline (top-level + inside footprints)
    let mut edge_segs: Vec<Seg2D> = Vec::new();
    let mut edge_pts_fallback: Vec<IntPoint> = Vec::new();
    let collect_edge = |node: &Sexp,
                        fp_origin: Option<(f64, f64, f64)>,
                        segs: &mut Vec<Seg2D>,
                        fb: &mut Vec<IntPoint>| {
        if extract_layer_atom(node) != Some("Edge.Cuts") {
            return;
        }
        let xf = |x: f64, y: f64| -> (f64, f64) {
            if let Some((fx, fy, fa)) = fp_origin {
                let rad = fa.to_radians();
                let (c, s) = (rad.cos(), rad.sin());
                (fx + x * c + y * s, fy - x * s + y * c)
            } else {
                (x, y)
            }
        };
        // Shapes with parts that the plain cases below do not follow.
        let bent = node.find_first("radius").is_some()
            || node.find_first("pts").is_some_and(|p| p.find_first("arc").is_some())
            || matches!(node.head(), Some("gr_curve" | "fp_curve"));
        if bent {
            if let Some((start, steps)) = drawing_path(node) {
                let pts: Vec<(f64, f64)> = flatten(start, &steps, 0.01).iter().map(|p| xf(p.0, p.1)).collect();
                for w in pts.windows(2) {
                    segs.push((w[0], w[1]));
                    fb.push(kicad_pt(w[0].0, w[0].1));
                    fb.push(kicad_pt(w[1].0, w[1].1));
                }
            }
            return;
        }
        match node.head().unwrap_or("") {
            "gr_line" | "fp_line" => {
                if let (Some(a), Some(b)) = (extract_xy(node, "start"), extract_xy(node, "end")) {
                    let pa = xf(a.0, a.1);
                    let pb = xf(b.0, b.1);
                    segs.push((pa, pb));
                    fb.push(kicad_pt(pa.0, pa.1));
                    fb.push(kicad_pt(pb.0, pb.1));
                }
            }
            "gr_arc" | "fp_arc" => {
                if let Some((s, m, e)) = arc_points(node) {
                    let pts = flatten(s, &[Step::Arc(m, e)], 0.01);
                    for w in pts.windows(2) {
                        let pa = xf(w[0].0, w[0].1);
                        let pb = xf(w[1].0, w[1].1);
                        segs.push((pa, pb));
                        fb.push(kicad_pt(pa.0, pa.1));
                        fb.push(kicad_pt(pb.0, pb.1));
                    }
                }
            }
            "gr_rect" | "fp_rect" => {
                if let (Some((x0, y0)), Some((x1, y1))) = (extract_xy(node, "start"), extract_xy(node, "end")) {
                    let c = [xf(x0, y0), xf(x1, y0), xf(x1, y1), xf(x0, y1)];
                    for i in 0..4 {
                        segs.push((c[i], c[(i + 1) % 4]));
                        fb.push(kicad_pt(c[i].0, c[i].1));
                    }
                }
            }
            "gr_poly" | "fp_poly" => {
                let raw = extract_pts(node);
                for i in 0..raw.len() {
                    let pa = xf(raw[i].0, raw[i].1);
                    let pb = xf(raw[(i + 1) % raw.len()].0, raw[(i + 1) % raw.len()].1);
                    segs.push((pa, pb));
                    fb.push(kicad_pt(pa.0, pa.1));
                }
            }
            "gr_circle" | "fp_circle" => {
                if let (Some((cx, cy)), Some((ex, ey))) = (extract_xy(node, "center"), extract_xy(node, "end")) {
                    let r = (ex - cx).hypot(ey - cy);
                    let n = flatten((ex, ey), &[Step::Arc((2.0 * cx - ex, 2.0 * cy - ey), (ex, ey))], 0.01).len().max(33) - 1;
                    for i in 0..n {
                        let a0 = (i as f64) * std::f64::consts::TAU / (n as f64);
                        let a1 = ((i + 1) as f64) * std::f64::consts::TAU / (n as f64);
                        let pa = xf(cx + r * a0.cos(), cy + r * a0.sin());
                        let pb = xf(cx + r * a1.cos(), cy + r * a1.sin());
                        segs.push((pa, pb));
                        fb.push(kicad_pt(pa.0, pa.1));
                    }
                }
            }
            _ => {}
        }
    };

    for child in pcb.as_list().unwrap_or(&[]).iter().skip(1) {
        let h = child.head().unwrap_or("");
        if h.starts_with("gr_") {
            collect_edge(child, None, &mut edge_segs, &mut edge_pts_fallback);
        } else if h == "footprint" || h == "module" {
            let fp_at = extract_at(child).unwrap_or((0.0, 0.0, 0.0));
            for fc in child.as_list().unwrap_or(&[]).iter().skip(1) {
                if fc.head().unwrap_or("").starts_with("fp_") {
                    collect_edge(fc, Some(fp_at), &mut edge_segs, &mut edge_pts_fallback);
                }
            }
        }
    }

    let boundary_poly = chain_edge_segments(&edge_segs);
    let outline_pts = if boundary_poly.len() >= 3 {
        &boundary_poly
    } else {
        &edge_pts_fallback
    };
    let (outline_oct, bounding_box) = if outline_pts.len() >= 3 {
        let oct = IntOctagon::from_points(outline_pts);
        (oct, oct.bounding_box())
    } else {
        let bx = IntBox::new(-10_000_000, -10_000_000, 10_000_000, 10_000_000);
        (bx.to_octagon(), bx)
    };

    // 3. Clearance matrix, NetClasses, and Via Padstacks
    let def_cls = &pro.classes[0];
    let default_cl = mm_i32(def_cls.clearance_mm.max(pro.min_clearance_mm).max(0.10));
    let default_hw = mm_i32((def_cls.track_width_mm * 0.5).max(0.05));
    let mut clearance = ClearanceMatrix::new(default_cl, default_cl);

    let mut padstacks: Vec<Padstack> = Vec::new();
    let mut via_padstack_indices: Vec<usize> = Vec::new();
    let mut net_classes: Vec<NetClass> = Vec::new();
    let mut class_idx_by_name: HashMap<String, usize> = HashMap::new();

    for pc in &pro.classes {
        let cl_val = mm_i32(pc.clearance_mm.max(pro.min_clearance_mm).max(0.10));
        let cl_idx = if pc.name == "Default" {
            1
        } else {
            clearance.add_class(pc.name.clone(), cl_val)
        };
        let via_r = mm_i32((pc.via_diameter_mm * 0.5).max(0.15));
        let via_drill_r = mm_i32((pc.via_drill_mm * 0.5).max(0.05));
        let ps_idx = padstacks.len();
        let mut shapes = Vec::with_capacity(n_layers);
        for _ in 0..n_layers {
            shapes.push(Some(PadShape::Circle { cx: 0, cy: 0, radius: via_r }));
        }
        padstacks.push(Padstack {
            name: format!("Via[0-{}]_{:.0}:{:.0}_um", n_layers - 1, pc.via_diameter_mm * 1000.0, pc.via_drill_mm * 1000.0),
            shapes,
            attach_allowed: false,
            drill_radius: via_drill_r,
        });
        via_padstack_indices.push(ps_idx);

        let nc_idx = net_classes.len();
        class_idx_by_name.insert(pc.name.clone(), nc_idx);
        net_classes.push(NetClass {
            name: pc.name.clone(),
            trace_half_width: mm_i32((pc.track_width_mm * 0.5).max(0.05)),
            clearance_class: cl_idx,
            via_padstack_idx: ps_idx,
        });
    }

    // KiCad edge clearance: enforce explicit min_copper_edge_clearance when set (> 0.05 mm),
    // otherwise keep a safe 0.16 mm margin from Edge.Cuts arcs/notches (exact seg-to-edge check).
    let raw_edge_cl = pro.min_copper_edge_clearance_mm;
    let boundary_clearance = if raw_edge_cl >= 0.05 {
        mm_i32(raw_edge_cl)
    } else {
        mm_i32(0.16)
    };
    let hole_clearance = if pro.min_hole_to_hole_mm >= 0.05 {
        mm_i32(pro.min_hole_to_hole_mm)
    } else {
        mm_i32(0.25)
    };
    let npth_copper_cl = mm_i32(pro.min_hole_clearance_mm);

    let default_tree = SearchTree::new(bounding_box, n_layers, 0, 0);
    let mut board = Board {
        design_name: path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("board.kicad_pcb")
            .to_string(),
        host_cad: "KiCad".to_string(),
        host_version: "9.0".to_string(),
        unit: "um".to_string(),
        resolution: 10.0,
        layers,
        bounding_box,
        outline_oct,
        boundary_poly,
        padstacks,
        default_via_padstack_idx: 0,
        clearance,
        net_classes,
        nets: vec![Net {
            id: 0,
            name: String::new(),
            class_idx: 0,
            pin_ids: Vec::new(),
            plane_layers: Vec::new(),
            signal_pour_layers: Vec::new(),
        }],
        net_by_name: HashMap::new(),
        placements: Vec::new(),
        items: Vec::new(),
        curves: HashMap::new(),
        min_track_width: pro.stated_track_width_mm.map_or(0, mm_i32),
        free_item_ids: Vec::new(),
        reuse_item_ids: true,
        default_trace_half_width: default_hw,
        boundary_clearance,
        hole_clearance,
        signal_pour_clearance: 0,
        pour: std::sync::Arc::new(crate::board::PourInfo::default()),
        patch_group: Vec::new(),
        default_tree,
        autoroute_trees: Vec::new(),
        autoroute_tree_map: HashMap::new(),
        attach_smd_allowed: false,
        via_padstack_indices,
        idx: Default::default(),
        boundary_grid: Default::default(),
    };

    // 4. Parse `(net id "name")` -> Board nets (preserve kicad_net_id -> board net_no mapping)
    let mut kicad_to_board_net: HashMap<i32, i32> = HashMap::new();
    for nnode in pcb.find_all("net") {
        let Some(nl) = nnode.as_list() else { continue };
        if nl.len() < 3 {
            continue;
        }
        let Some(kid) = nl[1].as_i32() else { continue };
        let Some(nname) = nl[2].as_atom() else { continue };
        if kid == 0 || nname.is_empty() {
            kicad_to_board_net.insert(kid, 0);
            continue;
        }
        let mut class_idx = 0usize;
        if let Some(cn) = pro.net_to_class.get(nname) {
            if let Some(&ci) = class_idx_by_name.get(cn) {
                class_idx = ci;
            }
        } else {
            for (pat, cn) in &pro.patterns {
                if glob_match(pat, nname) {
                    if let Some(&ci) = class_idx_by_name.get(cn) {
                        class_idx = ci;
                        break;
                    }
                }
            }
        }
        let bnet = board.nets.len() as i32;
        board.net_by_name.insert(nname.to_string(), bnet);
        board.nets.push(Net {
            id: bnet,
            name: nname.to_string(),
            class_idx,
            pin_ids: Vec::new(),
            plane_layers: Vec::new(),
            signal_pour_layers: Vec::new(),
        });
        kicad_to_board_net.insert(kid, bnet);
    }

    // 5. Footprints: pads + copper/mask graphics + copper text
    let mut fp_seq = 0usize;
    for child in pcb.as_list().unwrap_or(&[]).iter().skip(1) {
        let h = child.head().unwrap_or("");
        if h != "footprint" && h != "module" {
            continue;
        }
        fp_seq += 1;
        let (fx, fy, fa) = extract_at(child).unwrap_or((0.0, 0.0, 0.0));
        let mut comp_ref = format!("FP{fp_seq}");
        for prop in child.find_all("property") {
            if let Some(pl) = prop.as_list() {
                if pl.len() >= 3 && pl[1].as_atom() == Some("Reference") {
                    if let Some(rv) = pl[2].as_atom() {
                        if !rv.is_empty() {
                            comp_ref = rv.to_string();
                        }
                    }
                }
            }
        }
        for fpt in child.find_all("fp_text") {
            if let Some(fl) = fpt.as_list() {
                if fl.len() >= 3 && fl[1].as_atom() == Some("reference") {
                    if let Some(rv) = fl[2].as_atom() {
                        if !rv.is_empty() {
                            comp_ref = rv.to_string();
                        }
                    }
                }
                // Check copper fp_text (unless hidden)
                if let Some(lay) = extract_layer_atom(fpt) {
                    let is_hidden = fpt.find_first("hide").is_some()
                        && fpt
                            .find_first("hide")
                            .and_then(|hn| hn.as_list())
                            .and_then(|l| l.get(1))
                            .and_then(|a| a.as_atom())
                            != Some("no");
                    if !is_hidden {
                        if let Some((lidx, is_mask)) = resolve_obstacle_layer(lay, &layer_by_name) {
                            if let (Some(txt), Some((tx, ty, tang))) =
                                (fl.get(2).and_then(|a| a.as_atom()), extract_at(fpt))
                            {
                                if !txt.trim().is_empty() {
                                    let (fw, fh, th, jl, jr, jt, jb, jm) = extract_text_effects(fpt);
                                    let bpt = fp_local_to_board(fx, fy, fa, tx, ty);
                                    let (bx_mm, by_mm) = to_kicad_xy(bpt);
                                    let oct = text_keepout_octagon(
                                        txt, bx_mm, by_mm, tang, fw, fh, th, jl, jr, jt, jb, jm,
                                    );
                                    board.insert_item(Item {
                                        id: 0,
                                        net_no: 0,
                                        clearance_class: if is_mask { 0 } else { 1 },
                                        fixed: FixedState::SystemFixed,
                                        alive: true,
                                        kind: ItemKind::ObstacleArea {
                                            layer: lidx,
                                            shape: oct,
                                            is_via_keepout: true,
                                            is_trace_keepout: true,
                                            is_pour_keepout: !is_mask,
                                        },
                                        leaf_ids: Vec::new(),
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        // Footprint graphic items on copper or solder-mask layers (e.g. stickhub LOGO1..LOGO4!).
        // Only treat footprint-local mask graphics as copper keepouts on padless logo footprints
        // (footprints with pads like solder-bridge jumpers JP1 place mask openings over their own pads!).
        let fp_has_pads = child.find_first("pad").is_some();
        for fc in child.as_list().unwrap_or(&[]).iter().skip(1) {
            let fh = fc.head().unwrap_or("");
            if matches!(fh, "fp_line" | "fp_arc" | "fp_circle" | "fp_rect" | "fp_poly") {
                if let Some(lay) = extract_layer_atom(fc) {
                    if let Some((lidx, is_mask)) = resolve_obstacle_layer(lay, &layer_by_name) {
                        if !is_mask || !fp_has_pads {
                            insert_graphic_obstacle(&mut board, fc, lidx, is_mask, Some((fx, fy, fa)));
                        }
                    }
                }
            }
        }

        // Footprint-local keepout zones (e.g. TC2030 / connector via-keepouts on MG21!)
        for znode in child.find_all("zone") {
            let Some(ko) = znode.find_first("keepout") else { continue };
            let tracks_ko = ko
                .find_first("tracks")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|a| a.as_atom())
                == Some("not_allowed");
            let vias_ko = ko
                .find_first("vias")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|a| a.as_atom())
                == Some("not_allowed");
            let pour_ko = ko
                .find_first("copperpour")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|a| a.as_atom())
                == Some("not_allowed");
            if !tracks_ko && !vias_ko && !pour_ko {
                continue;
            }
            let mut zlayers: Vec<usize> = Vec::new();
            if let Some(lay) = extract_layer_atom(znode) {
                if let Some(&li) = layer_by_name.get(lay) {
                    zlayers.push(li);
                }
            }
            if let Some(ln) = znode.find_first("layers") {
                for tok in ln.as_list().unwrap_or(&[]).iter().skip(1) {
                    if let Some(lname) = tok.as_atom() {
                        if lname == "*.Cu" {
                            zlayers.extend(0..n_layers);
                        } else if let Some(&li) = layer_by_name.get(lname) {
                            zlayers.push(li);
                        }
                    }
                }
            }
            zlayers.sort_unstable();
            zlayers.dedup();
            // KiCad writes a zone outline in board coordinates, also for a zone that belongs to
            // a footprint (pads and graphics of the footprint are relative to it, zones are not).
            let poly_pts: Vec<IntPoint> = znode
                .find_first("polygon")
                .map(extract_pts)
                .unwrap_or_default()
                .into_iter()
                .map(|(x, y)| kicad_pt(x, y))
                .collect();
            if poly_pts.len() >= 3 {
                let oct = IntOctagon::from_points(&poly_pts);
                for &li in &zlayers {
                    board.insert_item(Item {
                        id: 0,
                        net_no: 0,
                        clearance_class: 1,
                        fixed: FixedState::SystemFixed,
                        alive: true,
                        kind: ItemKind::ObstacleArea {
                            layer: li,
                            shape: oct,
                            is_via_keepout: vias_ko,
                            is_trace_keepout: tracks_ko,
                            is_pour_keepout: pour_ko,
                        },
                        leaf_ids: Vec::new(),
                    });
                }
            }
        }

        // Pads
        for pnode in child.find_all("pad") {
            let Some(pl) = pnode.as_list() else { continue };
            if pl.len() < 4 {
                continue;
            }
            let pin_name = pl[1].as_atom().unwrap_or("").to_string();
            let pad_type = pl[2].as_atom().unwrap_or("smd");
            let pad_shape_kind = pl[3].as_atom().unwrap_or("rect");
            let (lx, ly, pad_abs_rot) = extract_at(pnode).unwrap_or((0.0, 0.0, fa));
            let center = fp_local_to_board(fx, fy, fa, lx, ly);
            let (sw_mm, sh_mm) = extract_xy(pnode, "size").unwrap_or((0.5, 0.5));
            let sw = mm_i32(sw_mm).max(2);
            let sh = mm_i32(sh_mm).max(2);

            let drill_mm = pnode
                .find_first("drill")
                .and_then(|d| d.as_list())
                .and_then(|dl| {
                    // `(drill 0.8)` or `(drill oval 0.8 1.2)`
                    dl.iter().skip(1).filter_map(|x| x.as_f64()).fold(None, |acc: Option<f64>, v| {
                        Some(acc.map_or(v, |a| a.max(v)))
                    })
                })
                .unwrap_or(0.0);
            let drill_r = mm_i32(drill_mm * 0.5);

            // Pad layers
            let mut pad_layers: Vec<usize> = Vec::new();
            if let Some(ln) = pnode.find_first("layers") {
                for tok in ln.as_list().unwrap_or(&[]).iter().skip(1) {
                    let Some(lname) = tok.as_atom() else { continue };
                    if lname == "*.Cu" {
                        pad_layers.extend(0..n_layers);
                    } else if lname == "F&B.Cu" {
                        pad_layers.extend([0, n_layers - 1]);
                    } else if let Some(&li) = layer_by_name.get(lname) {
                        pad_layers.push(li);
                    }
                }
            }
            pad_layers.sort_unstable();
            pad_layers.dedup();
            if pad_layers.is_empty() && pad_type == "np_thru_hole" {
                pad_layers.extend(0..n_layers);
            }
            if pad_layers.is_empty() {
                continue;
            }

            let base_shape = build_kicad_pad_shape(pnode, None, pad_shape_kind, sw, sh, pad_abs_rot);
            let mut shapes: Vec<Option<PadShape>> = vec![None; n_layers];
            let own = |li: usize| own_layer(pnode, li, n_layers - 1, &layer_by_name);
            let own_size = |o: &Sexp| extract_xy(o, "size").map_or((sw, sh), |(w, h)| (mm_i32(w).max(2), mm_i32(h).max(2)));
            for &li in &pad_layers {
                shapes[li] = Some(match own(li) {
                    Some(o) => {
                        let kind = o.find_first("shape").and_then(|n| n.as_list()?.get(1)?.as_atom()).unwrap_or(pad_shape_kind);
                        let (w, h) = own_size(o);
                        build_kicad_pad_shape(pnode, Some(o), kind, w, h, pad_abs_rot)
                    }
                    None => base_shape.clone(),
                });
            }

            let net_no = pnode
                .find_first("net")
                .and_then(|nn| nn.as_list())
                .and_then(|nl| nl.get(1))
                .and_then(|v| v.as_i32())
                .and_then(|kid| kicad_to_board_net.get(&kid).copied())
                .unwrap_or(0);
            let mut cl_class = if net_no > 0 {
                board.clearance_class_for_net(net_no)
            } else {
                1
            };
            // Per-pad `(clearance X)` override in KiCad: if larger than the netclass clearance,
            // assign a dedicated clearance class so traces/vias respect the pad's local clearance.
            if let Some(pad_cl_mm) = child_f64(pnode, "clearance") {
                let pad_cl = mm_i32(pad_cl_mm);
                let cur_cl = board.clearance.value(1, cl_class);
                if pad_cl > cur_cl {
                    let cname = format!("__pad_cl_{pad_cl}");
                    if let Some(existing) = board.clearance.names.iter().position(|n| n == &cname) {
                        cl_class = existing;
                    } else {
                        cl_class = board.clearance.add_class(cname, pad_cl);
                    }
                }
            }
            let is_smd = pad_type == "smd" || pad_type == "connect";

            if pad_type == "np_thru_hole" {
                // Non-plated mounting hole: enforce explicit KiCad min_hole_clearance (hole-to-copper)
                // when configured (> 0), without bloating zero-clearance alignment holes (e.g. stickhub J6..J8)!
                let extra_hole_cl = if npth_copper_cl > 0 {
                    (npth_copper_cl - default_cl).max(0) + mm_i32(0.03)
                } else {
                    0
                };
                for li in 0..n_layers {
                    let (w, h) = own(li).map_or((sw, sh), own_size);
                    // Around the hole, and far enough to cover copper that is shifted from it.
                    let shift = own(li).or_else(|| pnode.find_first("drill")).and_then(|d| extract_xy(d, "offset"))
                        .map_or(0, |(x, y)| mm_i32(x.hypot(y)));
                    let kind = own(li).and_then(|o| o.find_first("shape")?.as_list()?.get(1)?.as_atom()).unwrap_or(pad_shape_kind);
                    let reach = if matches!(kind, "circle" | "oval") { w.max(h) / 2 } else { (w as f64 * 0.5).hypot(h as f64 * 0.5).ceil() as i32 };
                    let keep_r = drill_r.max(reach + shift) + extra_hole_cl;
                    board.insert_item(Item {
                        id: 0,
                        net_no: 0,
                        clearance_class: if npth_copper_cl > 0 { 1 } else { 0 },
                        fixed: FixedState::SystemFixed,
                        alive: true,
                        kind: ItemKind::ObstacleArea {
                            layer: li,
                            shape: IntOctagon::from_circle(center.x, center.y, keep_r),
                            is_via_keepout: true,
                            is_trace_keepout: true,
                            is_pour_keepout: true,
                        },
                        leaf_ids: Vec::new(),
                    });
                }
                continue;
            }

            let item_id = board.insert_item(Item {
                id: 0,
                net_no,
                clearance_class: cl_class,
                fixed: FixedState::SystemFixed,
                alive: true,
                kind: ItemKind::Pin {
                    comp_ref: comp_ref.clone(),
                    pin_name,
                    center,
                    shapes,
                    is_smd,
                    drill_radius: drill_r,
                },
                leaf_ids: Vec::new(),
            });
            if net_no > 0 {
                board.nets[net_no as usize].pin_ids.push(item_id);
            }
        }
    }

    // 6. Top-level copper text (`gr_text`) and copper/mask graphic items (`gr_poly`, `gr_line`, ...)
    for child in pcb.as_list().unwrap_or(&[]).iter().skip(1) {
        let h = child.head().unwrap_or("");
        if h == "gr_text" {
            let Some(lay) = extract_layer_atom(child) else { continue };
            let Some((lidx, is_mask)) = resolve_obstacle_layer(lay, &layer_by_name) else { continue };
            let Some(gl) = child.as_list() else { continue };
            let Some(txt) = gl.get(1).and_then(|a| a.as_atom()) else { continue };
            if txt.trim().is_empty() {
                continue;
            }
            let Some((tx, ty, tang)) = extract_at(child) else { continue };
            let (fw, fh, th, jl, jr, jt, jb, jm) = extract_text_effects(child);
            let oct = text_keepout_octagon(txt, tx, ty, tang, fw, fh, th, jl, jr, jt, jb, jm);
            board.insert_item(Item {
                id: 0,
                net_no: 0,
                clearance_class: if is_mask { 0 } else { 1 },
                fixed: FixedState::SystemFixed,
                alive: true,
                kind: ItemKind::ObstacleArea {
                    layer: lidx,
                    shape: oct,
                    is_via_keepout: true,
                    is_trace_keepout: true,
                    is_pour_keepout: !is_mask,
                },
                leaf_ids: Vec::new(),
            });
        } else if matches!(h, "gr_line" | "gr_arc" | "gr_circle" | "gr_rect" | "gr_poly") {
            let Some(lay) = extract_layer_atom(child) else { continue };
            if lay == "Edge.Cuts" {
                continue;
            }
            if let Some((lidx, is_mask)) = resolve_obstacle_layer(lay, &layer_by_name) {
                insert_graphic_obstacle(&mut board, child, lidx, is_mask, None);
            }
        }
    }

    // 7. Zones (power planes, signal pours, keepout zones)
    let board_area = ((board.bounding_box.rx as f64 - board.bounding_box.lx as f64)
        * (board.bounding_box.uy as f64 - board.bounding_box.ly as f64))
        .abs()
        .max(1.0);
    for znode in pcb.find_all("zone") {
        let mut zlayers: Vec<usize> = Vec::new();
        if let Some(lay) = extract_layer_atom(znode) {
            if let Some(&li) = layer_by_name.get(lay) {
                zlayers.push(li);
            }
        }
        if let Some(ln) = znode.find_first("layers") {
            for tok in ln.as_list().unwrap_or(&[]).iter().skip(1) {
                if let Some(lname) = tok.as_atom() {
                    if lname == "*.Cu" {
                        zlayers.extend(0..n_layers);
                    } else if let Some(&li) = layer_by_name.get(lname) {
                        zlayers.push(li);
                    }
                }
            }
        }
        zlayers.sort_unstable();
        zlayers.dedup();
        if zlayers.is_empty() {
            continue;
        }
        let poly_pts: Vec<IntPoint> = znode
            .find_first("polygon")
            .map(extract_pts)
            .unwrap_or_default()
            .into_iter()
            .map(|(x, y)| kicad_pt(x, y))
            .collect();
        if poly_pts.len() < 3 {
            continue;
        }
        let oct = IntOctagon::from_points(&poly_pts);

        if let Some(ko) = znode.find_first("keepout") {
            let tracks_ko = ko
                .find_first("tracks")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|a| a.as_atom())
                == Some("not_allowed");
            let vias_ko = ko
                .find_first("vias")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|a| a.as_atom())
                == Some("not_allowed");
            if tracks_ko || vias_ko {
                for &li in &zlayers {
                    board.insert_item(Item {
                        id: 0,
                        net_no: 0,
                        clearance_class: 1,
                        fixed: FixedState::SystemFixed,
                        alive: true,
                        kind: ItemKind::ObstacleArea {
                            layer: li,
                            shape: oct,
                            is_via_keepout: vias_ko,
                            is_trace_keepout: tracks_ko,
                            is_pour_keepout: false,
                        },
                        leaf_ids: Vec::new(),
                    });
                }
            }
            continue;
        }

        let z_kid = znode
            .find_first("net")
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|v| v.as_i32())
            .unwrap_or(0);
        let net_no = kicad_to_board_net.get(&z_kid).copied().unwrap_or(0);
        if net_no <= 0 {
            continue;
        }
        let cl_class = board.clearance_class_for_net(net_no);
        let zarea = polygon_area_abs(&poly_pts);
        let is_teardrop = znode
            .find_first("attr")
            .and_then(|a| a.find_first("teardrop"))
            .is_some()
            || znode.find_first("teardrop").is_some();
        if is_teardrop {
            continue;
        }

        for &li in &zlayers {
            if !board.layers[li].is_signal {
                if zarea >= board_area * 0.25 {
                    if !board.nets[net_no as usize].plane_layers.contains(&li) {
                        board.nets[net_no as usize].plane_layers.push(li);
                    }
                    board.insert_item(Item {
                        id: 0,
                        net_no,
                        clearance_class: cl_class,
                        fixed: FixedState::SystemFixed,
                        alive: true,
                        kind: ItemKind::ConductionArea {
                            layer: li,
                            shape: oct,
                            is_obstacle: false,
                        },
                        leaf_ids: Vec::new(),
                    });
                }
            } else if zarea >= board_area * 0.50 {
                if !board.nets[net_no as usize].signal_pour_layers.contains(&li) {
                    board.nets[net_no as usize].signal_pour_layers.push(li);
                }
                let z_cl_mm = znode
                    .find_first("connect_pads")
                    .and_then(|cp| cp.find_first("clearance"))
                    .and_then(|c| c.as_list())
                    .and_then(|l| l.get(1))
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.5);
                let z_min_t_mm = znode
                    .find_first("min_thickness")
                    .and_then(|m| m.as_list())
                    .and_then(|l| l.get(1))
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.2);
                let eff_pour_cl = ((z_cl_mm + 0.5 * z_min_t_mm) * 10_000.0).round() as i32;
                if eff_pour_cl > board.signal_pour_clearance {
                    board.signal_pour_clearance = eff_pour_cl;
                }
            }
        }
    }

    // If a layer was declared `(type power)` yet holds no board-wide power plane (e.g. a 2-layer
    // board whose F.Cu only carries teardrop zones or jumper wires), route on it as a signal layer.
    for li in 0..board.layers.len() {
        if !board.layers[li].is_signal && !board.nets.iter().any(|n| n.plane_layers.contains(&li)) {
            board.layers[li].is_signal = true;
        }
    }

    // 8. Pre-existing segments & vias (always preserved as fixed copper so we only append new routing!)
    for snode in pcb.find_all("segment").chain(pcb.find_all("arc")) {
        let Some((layer, stroke)) = track(snode, |l| layer_by_name.get(l).copied()) else { continue };
        let point = |(x, y): Pt| kicad_pt(x, -y);
        let mut pts: Vec<IntPoint> = flatten(stroke.start, &stroke.steps, CURVE).into_iter().map(point).collect();
        pts.dedup();
        let middle = match stroke.steps[..] {
            [Step::Arc(mid, _)] => Some(point(mid)),
            _ => None,
        };
        if pts.len() < 2 {
            // A track without length is still a round spot of copper.
            pts.push(IntPoint::new(pts[0].x + 1, pts[0].y));
        }
        let w_mm = snode
            .find_first("width")
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|v| v.as_f64())
            .unwrap_or(def_cls.track_width_mm);
        let kid = snode
            .find_first("net")
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|v| v.as_i32())
            .unwrap_or(0);
        let net_no = kicad_to_board_net.get(&kid).copied().unwrap_or(0);
        let cl_class = if net_no > 0 { board.clearance_class_for_net(net_no) } else { 1 };
        let id = board.insert_item(Item {
            id: 0,
            net_no,
            clearance_class: cl_class,
            fixed: FixedState::UserFixed,
            alive: true,
            kind: ItemKind::Trace {
                layer,
                half_width: mm_i32(w_mm * 0.5).max(1),
                pts,
            },
            leaf_ids: Vec::new(),
        });
        if let Some(mid) = middle {
            board.curves.insert(id, mid);
        }
    }

    for vnode in pcb.find_all("via") {
        let Some((vx, vy, _)) = extract_at(vnode) else { continue };
        let sz_mm = vnode
            .find_first("size")
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|v| v.as_f64())
            .unwrap_or(def_cls.via_diameter_mm);
        let dr_mm = vnode
            .find_first("drill")
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|v| v.as_f64())
            .unwrap_or(def_cls.via_drill_mm);
        let kid = vnode
            .find_first("net")
            .and_then(|n| n.as_list())
            .and_then(|l| l.get(1))
            .and_then(|v| v.as_i32())
            .unwrap_or(0);
        let net_no = kicad_to_board_net.get(&kid).copied().unwrap_or(0);
        let cl_class = if net_no > 0 { board.clearance_class_for_net(net_no) } else { 1 };
        let vr = mm_i32(sz_mm * 0.5).max(1);
        let vdr = mm_i32(dr_mm * 0.5).max(1);
        let radii: Vec<i32> = (0..n_layers).map(|l| {
            own_layer(vnode, l, n_layers - 1, &layer_by_name).and_then(|o| child_f64(o, "size")).map_or(vr, |d| mm_i32(d * 0.5).max(1))
        }).collect();
        let ps_idx = board
            .padstacks
            .iter()
            .position(|ps| (ps.drill_radius - vdr).abs() <= 5 && radii.iter().enumerate().all(|(l, r)| (ps.radius_on(l) - r).abs() <= 5))
            .unwrap_or_else(|| {
                let idx = board.padstacks.len();
                board.padstacks.push(Padstack {
                    name: format!("Via_fixed_{idx}"),
                    shapes: radii.iter().map(|&radius| Some(PadShape::Circle { cx: 0, cy: 0, radius })).collect(),
                    attach_allowed: false,
                    drill_radius: vdr,
                });
                idx
            });
        board.insert_item(Item {
            id: 0,
            net_no,
            clearance_class: cl_class,
            fixed: FixedState::UserFixed,
            alive: true,
            kind: ItemKind::Via {
                center: kicad_pt(vx, vy),
                padstack_idx: ps_idx,
                from_layer: 0,
                to_layer: n_layers - 1,
            },
            leaf_ids: Vec::new(),
        });
    }

    // Keep boundary_clearance >= 0.30 mm on boards with default KiCad edge clearance
    // (fixed edge-finger pads like USB connectors are exempt from routed-trace edge clearance checks).
    let _ = raw_edge_cl;

    // Connectivity depends on plane layers / padstacks edited above: drop anything cached meanwhile.
    board.idx.invalidate_all();
    let pour_info = collect_pour_info(pcb, &pro, &board, &layer_by_name);
    board.pour = std::sync::Arc::new(pour_info);
    Ok(board)
}

fn extract_text_effects(node: &Sexp) -> (f64, f64, f64, bool, bool, bool, bool, bool) {
    let mut fw = 1.0;
    let mut fh = 1.0;
    let mut th = 0.15;
    let mut jl = false;
    let mut jr = false;
    let mut jt = false;
    let mut jb = false;
    let mut jm = false;
    if let Some(eff) = node.find_first("effects") {
        if let Some(font) = eff.find_first("font") {
            if let Some((w, h)) = extract_xy(font, "size") {
                fw = w;
                fh = h;
            }
            if let Some(t) = font
                .find_first("thickness")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|v| v.as_f64())
            {
                th = t;
            }
        }
        if let Some(just) = eff.find_first("justify") {
            for tok in just.as_list().unwrap_or(&[]).iter().skip(1) {
                match tok.as_atom().unwrap_or("") {
                    "left" => jl = true,
                    "right" => jr = true,
                    "top" => jt = true,
                    "bottom" => jb = true,
                    "mirror" => jm = true,
                    _ => {}
                }
            }
        }
    }
    (fw, fh, th, jl, jr, jt, jb, jm)
}

fn shift_pad_shape(shape: PadShape, ox: i32, oy: i32) -> PadShape {
    if ox == 0 && oy == 0 {
        return shape;
    }
    match shape {
        PadShape::Circle { cx, cy, radius } => PadShape::Circle {
            cx: cx + ox,
            cy: cy + oy,
            radius,
        },
        PadShape::Rect { lx, ly, rx, uy } => PadShape::Rect {
            lx: lx + ox,
            ly: ly + oy,
            rx: rx + ox,
            uy: uy + oy,
        },
        PadShape::Oval {
            lx,
            ly,
            rx,
            uy,
            a,
            b,
            radius,
        } => PadShape::Oval {
            lx: lx + ox,
            ly: ly + oy,
            rx: rx + ox,
            uy: uy + oy,
            a: IntPoint::new(a.x + ox, a.y + oy),
            b: IntPoint::new(b.x + ox, b.y + oy),
            radius,
        },
        PadShape::Polygon { pts } => PadShape::Polygon {
            pts: pts.into_iter().map(|p| IntPoint::new(p.x + ox, p.y + oy)).collect(),
        },
        PadShape::Path { width, pts } => PadShape::Path {
            width,
            pts: pts.into_iter().map(|p| IntPoint::new(p.x + ox, p.y + oy)).collect(),
        },
    }
}

fn build_kicad_pad_shape(
    pnode: &Sexp,
    own: Option<&Sexp>,
    kind: &str,
    sw: i32,
    sh: i32,
    pad_abs_rot: f64,
) -> PadShape {
    let hw = (sw / 2).max(1);
    let hh = (sh / 2).max(1);
    // KiCad `(drill ... (offset ox oy))` shifts the pad copper center relative to the drill/anchor
    // in pad-local coordinates (Y-down in KiCad -> negated Y in board coords) before rotation.
    // A padstack layer has its own offset, or none.
    let (ox, oy) = own
        .or_else(|| pnode.find_first("drill"))
        .and_then(|d| extract_xy(d, "offset"))
        .map(|(x, y)| (mm_i32(x), mm_i32(-y)))
        .unwrap_or((0, 0));
    let local = match kind {
        "circle" => PadShape::Circle { cx: 0, cy: 0, radius: hw.max(hh) },
        "oval" if (sw - sh).abs() <= 4 => PadShape::Circle { cx: 0, cy: 0, radius: hw.max(hh) },
        "oval" => {
            let r = hw.min(hh).max(1);
            let (a, b) = if hw >= hh {
                let span = (hw - r).max(0);
                (IntPoint::new(-span, 0), IntPoint::new(span, 0))
            } else {
                let span = (hh - r).max(0);
                (IntPoint::new(0, -span), IntPoint::new(0, span))
            };
            PadShape::Oval {
                lx: -hw,
                ly: -hh,
                rx: hw,
                uy: hh,
                a,
                b,
                radius: r,
            }
        }
        "custom" => {
            let mut pts: Vec<IntPoint> = vec![
                IntPoint::new(-hw, -hh),
                IntPoint::new(hw, -hh),
                IntPoint::new(hw, hh),
                IntPoint::new(-hw, hh),
            ];
            if let Some(prims) = own.unwrap_or(pnode).find_first("primitives") {
                for pr in prims.as_list().unwrap_or(&[]).iter().skip(1) {
                    match pr.head().unwrap_or("") {
                        "gr_poly" => {
                            for (x, y) in extract_pts(pr) {
                                pts.push(kicad_pt(x, y));
                            }
                        }
                        "gr_line" => {
                            if let (Some((x0, y0)), Some((x1, y1))) =
                                (extract_xy(pr, "start"), extract_xy(pr, "end"))
                            {
                                pts.push(kicad_pt(x0, y0));
                                pts.push(kicad_pt(x1, y1));
                            }
                        }
                        "gr_circle" => {
                            if let (Some((cx, cy)), Some((ex, ey))) =
                                (extract_xy(pr, "center"), extract_xy(pr, "end"))
                            {
                                let r = (ex - cx).hypot(ey - cy);
                                for (dx, dy) in [(r, 0.0), (-r, 0.0), (0.0, r), (0.0, -r)] {
                                    pts.push(kicad_pt(cx + dx, cy + dy));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            PadShape::Polygon { pts }
        }
        "roundrect" => {
            let rratio = own
                .and_then(|o| o.find_first("roundrect_rratio"))
                .or_else(|| pnode.find_first("roundrect_rratio"))
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|v| v.as_f64())
                .unwrap_or(0.25)
                .clamp(0.0, 0.5);
            let r = (sw.min(sh) as f64) * rratio;
            // Exact circumscribed 8-gon tangent to the 4 rounded corners (strictly contains pad, 0 DRC risk)
            let c = (r * (std::f64::consts::SQRT_2 - 1.0)).floor() as i32;
            if c > 2 && c < hw && c < hh {
                let pts = vec![
                    IntPoint::new(-hw + c, -hh),
                    IntPoint::new(hw - c, -hh),
                    IntPoint::new(hw, -hh + c),
                    IntPoint::new(hw, hh - c),
                    IntPoint::new(hw - c, hh),
                    IntPoint::new(-hw + c, hh),
                    IntPoint::new(-hw, hh - c),
                    IntPoint::new(-hw, -hh + c),
                ];
                PadShape::Polygon { pts }
            } else {
                PadShape::Rect {
                    lx: -hw,
                    ly: -hh,
                    rx: hw,
                    uy: hh,
                }
            }
        }
        _ => PadShape::Rect {
            lx: -hw,
            ly: -hh,
            rx: hw,
            uy: hh,
        },
    };
    shift_pad_shape(local, ox, oy).rotate_and_mirror(false, pad_abs_rot)
}

fn deterministic_uuid(idx: u64) -> String {
    let mut h1 = idx.wrapping_mul(0x9E37_79B9_7F4A_7C15).wrapping_add(0xD1B5_4A32_D192_ED03);
    h1 ^= h1 >> 30;
    h1 = h1.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    h1 ^= h1 >> 27;
    let mut h2 = (idx ^ 0x517C_C1B7_2722_0A95).wrapping_mul(0x94D0_49BB_1331_11EB);
    h2 ^= h2 >> 31;
    let p1 = (h1 >> 32) as u32;
    let p2 = ((h1 >> 16) & 0xFFFF) as u16;
    let p3 = (0x4000 | (h1 & 0x0FFF)) as u16;
    let p4 = (0x8000 | ((h2 >> 48) & 0x3FFF)) as u16;
    let p5 = h2 & 0xFFFF_FFFF_FFFF;
    format!("{p1:08x}-{p2:04x}-{p3:04x}-{p4:04x}-{p5:012x}")
}

/// The `(net <id> "<name>")` forms that are direct children of the first `(kicad_pcb ...)` form,
/// as name -> id. Reads only those forms instead of parsing the whole file a second time: the
/// writer needs nothing else from it.
fn top_level_net_ids(text: &str) -> Result<HashMap<String, i32>, String> {
    let bytes = text.as_bytes();
    let len = bytes.len();
    // The end of a quoted string that starts at `i` (the index after its closing quote).
    let skip_string = |mut i: usize| -> usize {
        i += 1;
        while i < len && bytes[i] != b'"' {
            if bytes[i] == b'\\' {
                i += 1;
            }
            i += 1;
        }
        i + 1
    };
    let mut map: HashMap<String, i32> = HashMap::new();
    let mut depth = 0usize;
    // 0: before the first `(kicad_pcb` form, 1: inside it, 2: after it.
    let mut pcb_state = 0u8;
    let mut i = 0usize;
    while i < len {
        match bytes[i] {
            b'"' => i = skip_string(i),
            b'#' if depth == 0 => {
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'(' => {
                depth += 1;
                let rest = &bytes[i + 1..];
                let head_is = |name: &[u8]| {
                    rest.len() > name.len()
                        && rest[..name.len()].eq_ignore_ascii_case(name)
                        && (rest[name.len()].is_ascii_whitespace() || rest[name.len()] == b'(' || rest[name.len()] == b')')
                };
                if depth == 1 && pcb_state == 0 && head_is(b"kicad_pcb") {
                    pcb_state = 1;
                }
                if depth == 2 && pcb_state == 1 && head_is(b"net") {
                    // The whole form, by the parser's own rules for quotes.
                    let start = i;
                    let mut d = 0usize;
                    let mut j = i;
                    while j < len {
                        match bytes[j] {
                            b'"' => {
                                j = skip_string(j);
                                continue;
                            }
                            b'(' => d += 1,
                            b')' => {
                                d -= 1;
                                if d == 0 {
                                    break;
                                }
                            }
                            _ => {}
                        }
                        j += 1;
                    }
                    let end = (j + 1).min(len);
                    for node in parse(&text[start..end])? {
                        if let Some(nl) = node.as_list() {
                            if nl.len() >= 3 {
                                if let (Some(kid), Some(nname)) = (nl[1].as_i32(), nl[2].as_atom()) {
                                    map.insert(nname.to_string(), kid);
                                }
                            }
                        }
                    }
                    depth -= 1;
                    i = end;
                    continue;
                }
                i += 1;
            }
            b')' => {
                depth = depth.saturating_sub(1);
                if depth == 0 && pcb_state == 1 {
                    pcb_state = 2;
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    if pcb_state == 0 {
        return Err("Missing top-level (kicad_pcb ...) form".to_string());
    }
    Ok(map)
}

/// Write routed copper (`!fixed.is_fixed() && alive`) directly into a copy of `input_path` `.kicad_pcb`.
pub fn write_kicad_pcb(
    input_path: &Path,
    output_path: &Path,
    board: &Board,
) -> Result<(), String> {
    let orig = fs::read_to_string(input_path)
        .map_err(|e| format!("Failed reading {}: {e}", input_path.display()))?;
    // Map net name -> original KiCad numeric net ID
    let kicad_net_id_by_name = top_level_net_ids(&orig)?;

    let close_pos = orig
        .rfind(')')
        .ok_or_else(|| "Malformed .kicad_pcb: missing closing ')'".to_string())?;

    let mut add = String::with_capacity(64 * 1024);
    add.push('\n');
    // The sequence starts over on every run, so skip the UUIDs an earlier run left in the file.
    let used: HashSet<&str> = orig
        .split(|c: char| !(c.is_ascii_hexdigit() || c == '-'))
        .filter(|s| s.len() == 36)
        .collect();
    let mut uuids = (1u64..).map(deterministic_uuid).filter(|id| !used.contains(id.as_str()));

    // Emit newly routed traces
    let mut seen_segs: HashSet<(usize, i32, i32, i32, i32, i32)> = HashSet::new();
    for it in &board.items {
        if !it.alive || it.fixed.is_fixed() {
            continue;
        }
        let kid = if it.net_no > 0 {
            let nname = &board.nets[it.net_no as usize].name;
            kicad_net_id_by_name.get(nname).copied().unwrap_or(0)
        } else {
            0
        };
        match &it.kind {
            ItemKind::Trace { layer, half_width, pts } => {
                let lname = &board.layers[*layer].name;
                let w_mm = ((*half_width as f64) * 2.0) / MM_SCALE;
                for w in pts.windows(2) {
                    if w[0] == w[1] {
                        continue;
                    }
                    let key = (*layer, w[0].x, w[0].y, w[1].x, w[1].y, kid);
                    if !seen_segs.insert(key) {
                        continue;
                    }
                    let (x0, y0) = to_kicad_xy(w[0]);
                    let (x1, y1) = to_kicad_xy(w[1]);
                    let uuid = uuids.next().unwrap();
                    add.push_str(&format!(
                        "\t(segment (start {x0:.6} {y0:.6}) (end {x1:.6} {y1:.6}) (width {w_mm:.6}) (layer \"{lname}\") (net {kid}) (uuid \"{uuid}\"))\n"
                    ));
                }
            }
            ItemKind::Via {
                center,
                padstack_idx,
                from_layer,
                to_layer,
            } => {
                let (vx, vy) = to_kicad_xy(*center);
                let ps = &board.padstacks[*padstack_idx];
                let sz_mm = ((ps.radius_on(*from_layer) as f64) * 2.0) / MM_SCALE;
                let dr_mm = ((ps.drill_radius as f64) * 2.0) / MM_SCALE;
                let l_from = &board.layers[*from_layer].name;
                let l_to = &board.layers[*to_layer].name;
                let uuid = uuids.next().unwrap();
                add.push_str(&format!(
                    "\t(via (at {vx:.6} {vy:.6}) (size {sz_mm:.6}) (drill {dr_mm:.6}) (layers \"{l_from}\" \"{l_to}\") (net {kid}) (uuid \"{uuid}\"))\n"
                ));
            }
            _ => {}
        }
    }

    let mut out = String::with_capacity(orig.len() + add.len());
    out.push_str(&orig[..close_pos]);
    out.push_str(&add);
    out.push_str(&orig[close_pos..]);
    fs::write(output_path, out)
        .map_err(|e| format!("Failed writing {}: {e}", output_path.display()))?;
    Ok(())
}
