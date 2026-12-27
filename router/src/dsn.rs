// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).
// Modified 2026-12-27: fills in the two new board fields, which a DSN file does not have.

//! Specctra DSN file parser -> Board.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::board::{
    Board, ClearanceMatrix, FixedState, Item, ItemKind, Layer, Net, NetClass, PadShape, Padstack,
    PlacementInfo, SearchTree,
};
use crate::geom::{IntBox, IntOctagon, IntPoint};
use crate::sexp::{parse, Sexp};

#[derive(Debug, Clone)]
struct ImagePin {
    padstack_name: String,
    pin_name: String,
    x: i32,
    y: i32,
    rot_deg: f64,
}

#[derive(Debug, Clone)]
struct ImageKeepout {
    layer_name: String,
    shape: PadShape,
    is_via: bool,
    is_trace: bool,
}

#[derive(Debug, Clone)]
struct ImageDef {
    pins: Vec<ImagePin>,
    keepouts: Vec<ImageKeepout>,
    mask_outlines: Vec<PadShape>,
}

/// Parses drill diameter from KiCad Specctra via padstack names like `Via[0-1]_800:400_um`.
fn parse_kicad_via_drill_radius(name: &str, board_unit: &str, scale: f64) -> i32 {
    let Some(colon) = name.rfind(':') else {
        return 0;
    };
    let rest = &name[colon + 1..];
    let num_end = rest
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(rest.len());
    if num_end == 0 {
        return 0;
    }
    let Ok(diam) = rest[..num_end].parse::<f64>() else {
        return 0;
    };
    if diam <= 0.0 {
        return 0;
    }
    let suffix = rest[num_end..].trim_start_matches('_');
    let src_um = match suffix.to_ascii_lowercase().as_str() {
        "um" | "" => 1.0,
        "mm" => 1000.0,
        "mil" => 25.4,
        "inch" | "in" => 25400.0,
        _ => return 0,
    };
    let dst_um = unit_to_um(board_unit);
    ((diam * 0.5 * src_um / dst_um) * scale).round() as i32
}

fn unit_to_um(unit: &str) -> f64 {
    match unit.to_ascii_lowercase().as_str() {
        "um" => 1.0,
        "mm" => 1000.0,
        "cm" => 10000.0,
        "mil" => 25.4,
        "inch" | "in" => 25400.0,
        _ => 1.0,
    }
}

fn transform_point(p: IntPoint, mirror_x: bool, rot_deg: f64, rotate_first: bool) -> IntPoint {
    let mut x = p.x as f64;
    let y = p.y as f64;
    if mirror_x && !rotate_first {
        x = -x;
    }
    let rad = rot_deg.to_radians();
    let cos = rad.cos();
    let sin = rad.sin();
    let rx = x * cos - y * sin;
    let ry = x * sin + y * cos;
    let fx = if mirror_x && rotate_first { -rx } else { rx };
    IntPoint::new(fx.round() as i32, ry.round() as i32)
}

fn transform_pad_shape(
    shape: &PadShape,
    pin_rot: f64,
    mirror_x: bool,
    comp_rot: f64,
    rotate_first: bool,
) -> PadShape {
    // Step 1: pin's own rotation in package coords
    let s1 = if pin_rot.abs() > 1e-6 {
        shape.rotate_and_mirror(false, pin_rot)
    } else {
        shape.clone()
    };
    // Step 2: component mirror + rotation
    if !mirror_x {
        if comp_rot.abs() > 1e-6 {
            s1.rotate_and_mirror(false, comp_rot)
        } else {
            s1
        }
    } else if !rotate_first {
        // mirror_x first, then rotate by comp_rot
        s1.rotate_and_mirror(true, comp_rot)
    } else {
        // rotate by comp_rot first, then mirror_x
        let s2 = if comp_rot.abs() > 1e-6 {
            s1.rotate_and_mirror(false, comp_rot)
        } else {
            s1
        };
        s2.rotate_and_mirror(true, 0.0)
    }
}

fn parse_shape_geom(node: &Sexp, scale: f64) -> Option<(String, PadShape)> {
    let list = node.as_list()?;
    if list.len() < 3 {
        return None;
    }
    let kind = list[0].as_atom()?.to_ascii_lowercase();
    let layer_name = list[1].as_atom()?.to_string();
    let sc = |v: f64| (v * scale).round() as i32;

    match kind.as_str() {
        "circle" | "circ" => {
            let diam = list[2].as_f64()?;
            let r = ((diam * 0.5 * scale).round() as i32).max(1);
            let cx = list.get(3).and_then(|x| x.as_f64()).map(sc).unwrap_or(0);
            let cy = list.get(4).and_then(|x| x.as_f64()).map(sc).unwrap_or(0);
            Some((layer_name, PadShape::Circle { cx, cy, radius: r }))
        }
        "rect" => {
            if list.len() < 6 {
                return None;
            }
            let x1 = sc(list[2].as_f64()?);
            let y1 = sc(list[3].as_f64()?);
            let x2 = sc(list[4].as_f64()?);
            let y2 = sc(list[5].as_f64()?);
            Some((
                layer_name,
                PadShape::Rect {
                    lx: x1.min(x2),
                    ly: y1.min(y2),
                    rx: x1.max(x2),
                    uy: y1.max(y2),
                },
            ))
        }
        "polygon" => {
            // (polygon layer aperture_width x1 y1 x2 y2 ...)
            if list.len() < 7 {
                return None;
            }
            let mut pts = Vec::new();
            let mut idx = 3;
            while idx + 1 < list.len() {
                if let (Some(x), Some(y)) = (list[idx].as_f64(), list[idx + 1].as_f64()) {
                    pts.push(IntPoint::new(sc(x), sc(y)));
                }
                idx += 2;
            }
            if pts.is_empty() {
                return None;
            }
            Some((layer_name, PadShape::Polygon { pts }))
        }
        "path" | "polyline_path" => {
            if list.len() < 7 {
                return None;
            }
            let width = sc(list[2].as_f64().unwrap_or(0.0));
            let mut pts = Vec::new();
            let mut idx = 3;
            while idx + 1 < list.len() {
                if let (Some(x), Some(y)) = (list[idx].as_f64(), list[idx + 1].as_f64()) {
                    pts.push(IntPoint::new(sc(x), sc(y)));
                }
                idx += 2;
            }
            if pts.is_empty() {
                return None;
            }
            Some((layer_name, PadShape::Path { width, pts }))
        }
        _ => None,
    }
}

pub fn load_dsn(path: &Path) -> Result<Board, String> {
    let text = fs::read_to_string(path).map_err(|e| format!("Failed to read DSN {}: {e}", path.display()))?;
    parse_dsn_str(&text)
}

pub fn parse_dsn_str(text: &str) -> Result<Board, String> {
    let roots = parse(text)?;
    let pcb = roots
        .iter()
        .find(|n| n.is_head("pcb"))
        .ok_or_else(|| "Missing top-level (pcb ...) in DSN".to_string())?;
    let pcb_list = pcb.as_list().ok_or("Invalid pcb node")?;
    let design_name = pcb_list
        .get(1)
        .and_then(|x| x.as_atom())
        .unwrap_or("design.dsn")
        .to_string();

    // Parser info
    let mut host_cad = String::from("KiCad's Pcbnew");
    let mut host_version = String::from("9.0");
    if let Some(p) = pcb.find_first("parser") {
        if let Some(hc) = p.find_first("host_cad").and_then(|n| n.as_list()).and_then(|l| l.get(1)).and_then(|x| x.as_atom()) {
            host_cad = hc.to_string();
        }
        if let Some(hv) = p.find_first("host_version").and_then(|n| n.as_list()).and_then(|l| l.get(1)).and_then(|x| x.as_atom()) {
            host_version = hv.to_string();
        }
    }

    // Resolution & unit
    let mut res_unit = String::from("um");
    let mut resolution = 10.0f64;
    if let Some(r) = pcb.find_first("resolution").and_then(|n| n.as_list()) {
        if let Some(u) = r.get(1).and_then(|x| x.as_atom()) {
            res_unit = u.to_string();
        }
        if let Some(val) = r.get(2).and_then(|x| x.as_f64()) {
            resolution = val;
        }
    }
    let mut dsn_unit = res_unit.clone();
    if let Some(u) = pcb.find_first("unit").and_then(|n| n.as_list()).and_then(|l| l.get(1)).and_then(|x| x.as_atom()) {
        dsn_unit = u.to_string();
    }
    // Scale converts DSN coordinates (in `dsn_unit`) to internal integer board coords (in `res_unit / resolution`)
    let scale = resolution * (unit_to_um(&dsn_unit) / unit_to_um(&res_unit));
    let sc = |v: f64| (v * scale).round() as i32;

    // Structure: layers, boundary, planes, keepouts, vias, rules, control
    let structure = pcb
        .find_first("structure")
        .ok_or_else(|| "Missing (structure ...) in DSN".to_string())?;

    let mut layers: Vec<Layer> = Vec::new();
    let mut layer_by_name: HashMap<String, usize> = HashMap::new();
    for lnode in structure.find_all("layer") {
        let llist = match lnode.as_list() {
            Some(l) if l.len() >= 2 => l,
            _ => continue,
        };
        let name = llist[1].as_atom().unwrap_or("L").to_string();
        let ltype = lnode
            .find_first("type")
            .and_then(|t| t.as_list())
            .and_then(|l| l.get(1))
            .and_then(|x| x.as_atom())
            .unwrap_or("signal");
        let is_signal = ltype.eq_ignore_ascii_case("signal") || ltype.eq_ignore_ascii_case("mixed");
        let idx = layers.len();
        layer_by_name.insert(name.clone(), idx);
        layers.push(Layer {
            name,
            is_signal,
            index: idx,
        });
    }
    if layers.is_empty() {
        return Err("No layers found in DSN structure".into());
    }
    let layer_count = layers.len();

    // Boundary
    let mut bbox = IntBox::EMPTY;
    let mut outline_pts: Vec<IntPoint> = Vec::new();
    let mut pcb_polys: Vec<Vec<IntPoint>> = Vec::new();
    for bnode in structure.find_all("boundary") {
        if let Some(blist) = bnode.as_list() {
            for child in blist.iter().skip(1) {
                if let Some((lay, sh)) = parse_shape_geom(child, scale) {
                    let oct = sh.to_octagon(IntPoint::new(0, 0));
                    let bx = oct.bounding_box();
                    bbox = bbox.union(bx);
                    let is_pcb_outline = lay.eq_ignore_ascii_case("pcb");
                    match sh {
                        PadShape::Rect { lx, ly, rx, uy } => {
                            let pts = vec![
                                IntPoint::new(lx, ly),
                                IntPoint::new(rx, ly),
                                IntPoint::new(rx, uy),
                                IntPoint::new(lx, uy),
                            ];
                            outline_pts.extend(pts.iter().copied());
                            if is_pcb_outline {
                                pcb_polys.push(pts);
                            }
                        }
                        PadShape::Polygon { pts } | PadShape::Path { pts, .. } => {
                            outline_pts.extend(pts.iter().copied());
                            if is_pcb_outline {
                                pcb_polys.push(pts);
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    if bbox.is_empty() {
        bbox = IntBox::new(-100_000, -100_000, 100_000, 100_000);
    }
    let outline_oct = if outline_pts.is_empty() {
        bbox.to_octagon()
    } else {
        IntOctagon::from_points(&outline_pts)
    };
    // Only keep an exact polygon boundary when the DSN defines ONE single closed PCB outline
    // (ignores multi-board panels like Issue034 and duplicate clearance paths like Issue143).
    let mut boundary_poly: Vec<IntPoint> = Vec::new();
    if pcb_polys.len() == 1 {
        for &pt in &pcb_polys[0] {
            if boundary_poly.last().copied() != Some(pt) {
                boundary_poly.push(pt);
            }
        }
        if boundary_poly.len() > 1 && boundary_poly.first() == boundary_poly.last() {
            boundary_poly.pop();
        }
    }

    // Rules in structure
    let mut default_width = sc(200.0);
    let mut default_clearance = sc(150.0);
    let mut smd_smd_clearance = sc(50.0);
    let mut boundary_clearance = 0i32;

    for rnode in structure.find_all("rule") {
        if let Some(rlist) = rnode.as_list() {
            for child in rlist.iter().skip(1) {
                if child.is_head("width") {
                    if let Some(w) = child.as_list().and_then(|l| l.get(1)).and_then(|x| x.as_f64()) {
                        default_width = sc(w);
                    }
                } else if child.is_head("clearance") {
                    let clist = child.as_list().unwrap();
                    let val = clist.get(1).and_then(|x| x.as_f64()).map(sc).unwrap_or(0);
                    if let Some(tnode) = child.find_first("type") {
                        let tname = tnode
                            .as_list()
                            .and_then(|l| l.get(1))
                            .and_then(|x| x.as_atom())
                            .unwrap_or("")
                            .to_ascii_lowercase();
                        if tname == "smd_smd" {
                            smd_smd_clearance = val;
                        } else if tname.contains("boundary") {
                            boundary_clearance = boundary_clearance.max(val);
                        } else if tname == "default_smd" {
                            // keep default_clearance >= default_smd
                            default_clearance = default_clearance.max(val);
                        }
                    } else {
                        default_clearance = val;
                    }
                }
            }
        }
    }
    let default_trace_half_width = (default_width / 2).max(1);
    let mut clearance_matrix = ClearanceMatrix::new(default_clearance, smd_smd_clearance);

    // Control
    let mut attach_smd_allowed = false;
    if let Some(ctrl) = structure.find_first("control") {
        if let Some(vas) = ctrl.find_first("via_at_smd") {
            if let Some(v) = vas.as_list().and_then(|l| l.get(1)).and_then(|x| x.as_atom()) {
                attach_smd_allowed = v.eq_ignore_ascii_case("on") || v.eq_ignore_ascii_case("true");
            }
        }
    }

    // Via names in structure
    let mut structure_via_names: Vec<String> = Vec::new();
    for vnode in structure.find_all("via") {
        if let Some(vlist) = vnode.as_list() {
            for tok in vlist.iter().skip(1) {
                if let Some(name) = tok.as_atom() {
                    structure_via_names.push(name.to_string());
                }
            }
        }
    }

    // Planes in structure: net_name -> list of (layer_idx, octagon)
    let mut plane_defs: HashMap<String, Vec<(usize, IntOctagon)>> = HashMap::new();
    let mut signal_pour_defs: HashMap<String, Vec<usize>> = HashMap::new();
    let board_area = ((bbox.rx - bbox.lx).max(1) as f64)
        * ((bbox.uy - bbox.ly).max(1) as f64);
    for pnode in structure.find_all("plane") {
        let plist = match pnode.as_list() {
            Some(l) if l.len() >= 3 => l,
            _ => continue,
        };
        let net_name = plist[1].as_atom().unwrap_or("").to_string();
        for child in plist.iter().skip(2) {
            if let Some((lay_name, sh)) = parse_shape_geom(child, scale) {
                if let Some(&lidx) = layer_by_name.get(&lay_name) {
                    let oct = sh.to_octagon(IntPoint::new(0, 0));
                    let pb = oct.bounding_box();
                    let p_area = ((pb.rx - pb.lx).max(0) as f64) * ((pb.uy - pb.ly).max(0) as f64);
                    // Only treat board-wide planes on dedicated power layers as auto-connecting
                    // solid planes (tiny teardrop zones on a `power`-typed layer must not skip routing).
                    if !layers[lidx].is_signal {
                        if p_area >= board_area * 0.25 {
                            plane_defs
                                .entry(net_name.clone())
                                .or_default()
                                .push((lidx, oct));
                        }
                    } else if p_area >= board_area * 0.78 {
                        let entry = signal_pour_defs.entry(net_name.clone()).or_default();
                        if !entry.contains(&lidx) {
                            entry.push(lidx);
                        }
                    }
                }
            }
        }
    }
    // Promote any `power`-typed layer with no actual board-wide plane to signal so routing can use it.
    for (li, lay) in layers.iter_mut().enumerate() {
        if !lay.is_signal && !plane_defs.values().any(|v| v.iter().any(|&(pl, _)| pl == li)) {
            lay.is_signal = true;
        }
    }

    // Structure-level keepouts
    let mut pending_keepouts: Vec<(usize, IntOctagon, bool, bool)> = Vec::new();
    for head in ["keepout", "via_keepout", "wire_keepout"] {
        let is_via = head == "keepout" || head == "via_keepout";
        let is_trace = head == "keepout" || head == "wire_keepout";
        for knode in structure.find_all(head) {
            if let Some(klist) = knode.as_list() {
                for child in klist.iter().skip(1) {
                    if let Some((lay_name, sh)) = parse_shape_geom(child, scale) {
                        let oct = sh.to_octagon(IntPoint::new(0, 0));
                        if lay_name.eq_ignore_ascii_case("signal") || lay_name.eq_ignore_ascii_case("pcb") {
                            for l in 0..layer_count {
                                pending_keepouts.push((l, oct, is_via, is_trace));
                            }
                        } else if let Some(&l) = layer_by_name.get(&lay_name) {
                            pending_keepouts.push((l, oct, is_via, is_trace));
                        }
                    }
                }
            }
        }
    }

    // Library: padstacks and images
    let library = pcb
        .find_first("library")
        .ok_or_else(|| "Missing (library ...) in DSN".to_string())?;

    let mut padstacks: Vec<Padstack> = Vec::new();
    let mut padstack_by_name: HashMap<String, usize> = HashMap::new();
    for psnode in library.find_all("padstack") {
        let pslist = match psnode.as_list() {
            Some(l) if l.len() >= 2 => l,
            _ => continue,
        };
        let name = pslist[1].as_atom().unwrap_or("").to_string();
        let mut shapes: Vec<Option<PadShape>> = vec![None; layer_count];
        let mut attach_allowed = true;

        for child in pslist.iter().skip(2) {
            if child.is_head("shape") {
                if let Some(inner) = child.as_list().and_then(|l| l.get(1)) {
                    if let Some((lay_name, sh)) = parse_shape_geom(inner, scale) {
                        if lay_name.eq_ignore_ascii_case("signal") {
                            for slot in shapes.iter_mut().take(layer_count) {
                                *slot = Some(sh.clone());
                            }
                        } else if let Some(&l) = layer_by_name.get(&lay_name) {
                            shapes[l] = Some(sh);
                        }
                    }
                }
            } else if child.is_head("attach") {
                if let Some(v) = child.as_list().and_then(|l| l.get(1)).and_then(|x| x.as_atom()) {
                    attach_allowed = v.eq_ignore_ascii_case("on") || v.eq_ignore_ascii_case("true");
                }
            }
        }
        // If a via/through padstack has shapes on first and last layers (e.g. F.Cu and B.Cu),
        // ensure inner layers also have the via copper/drill clearance shape if it's a through-hole!
        let first_l = shapes.iter().position(|s| s.is_some());
        let last_l = shapes.iter().rposition(|s| s.is_some());
        if let (Some(fl), Some(ll)) = (first_l, last_l) {
            if fl < ll {
                if let Some(ref base_sh) = shapes[fl].clone() {
                    for slot in shapes.iter_mut().take(ll).skip(fl + 1) {
                        if slot.is_none() {
                            *slot = Some(base_sh.clone());
                        }
                    }
                }
            }
        }
        let drill_radius = parse_kicad_via_drill_radius(&name, &dsn_unit, scale);
        let idx = padstacks.len();
        padstack_by_name.insert(name.clone(), idx);
        padstacks.push(Padstack {
            name,
            shapes,
            attach_allowed,
            drill_radius,
        });
    }

    let mut via_padstack_indices: Vec<usize> = Vec::new();
    for vname in &structure_via_names {
        if let Some(&idx) = padstack_by_name.get(vname) {
            via_padstack_indices.push(idx);
        }
    }
    if via_padstack_indices.is_empty() {
        // Fallback: first padstack spanning all layers
        if let Some(idx) = padstacks.iter().position(|p| p.is_through()) {
            via_padstack_indices.push(idx);
        } else {
            // Synthesize default via padstack
            let r = (default_trace_half_width * 2).max(sc(300.0));
            let shapes = vec![Some(PadShape::Circle { cx: 0, cy: 0, radius: r }); layer_count];
            let idx = padstacks.len();
            padstacks.push(Padstack {
                name: "ViaDefault".into(),
                shapes,
                attach_allowed: false,
                drill_radius: 0,
            });
            via_padstack_indices.push(idx);
        }
    }
    let default_via_padstack_idx = via_padstack_indices[0];

    // Images
    let mut images: HashMap<String, ImageDef> = HashMap::new();
    for imnode in library.find_all("image") {
        let imlist = match imnode.as_list() {
            Some(l) if l.len() >= 2 => l,
            _ => continue,
        };
        let im_name = imlist[1].as_atom().unwrap_or("").to_string();
        let mut pins = Vec::new();
        let mut keepouts = Vec::new();
        let mut raw_outlines = Vec::new();

        for child in imlist.iter().skip(2) {
            if child.is_head("pin") {
                let plist = child.as_list().unwrap();
                if plist.len() < 5 {
                    continue;
                }
                let ps_name = plist[1].as_atom().unwrap_or("").to_string();
                let (rot_deg, idx) = if plist[2].is_head("rotate") {
                    let r = plist[2]
                        .as_list()
                        .and_then(|l| l.get(1))
                        .and_then(|x| x.as_f64())
                        .unwrap_or(0.0);
                    (r, 3)
                } else {
                    (0.0, 2)
                };
                if idx + 2 < plist.len() {
                    let pin_name = plist[idx].as_atom().unwrap_or("").to_string();
                    let px = plist[idx + 1].as_f64().map(sc).unwrap_or(0);
                    let py = plist[idx + 2].as_f64().map(sc).unwrap_or(0);
                    pins.push(ImagePin {
                        padstack_name: ps_name,
                        pin_name,
                        x: px,
                        y: py,
                        rot_deg,
                    });
                }
            } else if child.is_head("keepout") || child.is_head("via_keepout") || child.is_head("wire_keepout") {
                let is_via = child.is_head("keepout") || child.is_head("via_keepout");
                let is_trace = child.is_head("keepout") || child.is_head("wire_keepout");
                for sub in child.as_list().unwrap().iter().skip(1) {
                    if let Some((lay_name, sh)) = parse_shape_geom(sub, scale) {
                        keepouts.push(ImageKeepout {
                            layer_name: lay_name,
                            shape: sh,
                            is_via,
                            is_trace,
                        });
                    }
                }
            } else if child.is_head("outline") {
                for sub in child.as_list().unwrap().iter().skip(1) {
                    if let Some((_, sh)) = parse_shape_geom(sub, scale) {
                        raw_outlines.push(sh);
                    }
                }
            }
        }
        // Naming heuristic for DSN-only mode (no sibling .kicad_pcb): padless image definitions
        // whose name contains "mask" (case-insensitive, e.g. `Creative_Commons_*_Mask`) carry
        // solder-mask opening geometry in `(outline ...)`; treat them as keepouts.
        let mask_outlines = if pins.is_empty() && im_name.to_ascii_lowercase().contains("mask") {
            raw_outlines
        } else {
            Vec::new()
        };
        images.insert(im_name, ImageDef { pins, keepouts, mask_outlines });
    }

    // Placement
    let mut flip_rotate_first = false;
    let mut placements: Vec<PlacementInfo> = Vec::new();
    let mut comp_by_ref: HashMap<String, usize> = HashMap::new();
    if let Some(pl_section) = pcb.find_first("placement") {
        if let Some(pc) = pl_section.find_first("place_control") {
            if let Some(fs_node) = pc.find_first("flip_style") {
                if let Some(v) = fs_node.as_list().and_then(|l| l.get(1)).and_then(|x| x.as_atom()) {
                    flip_rotate_first = v.eq_ignore_ascii_case("rotate_first");
                }
            }
        }
        for cnode in pl_section.find_all("component") {
            let clist = match cnode.as_list() {
                Some(l) if l.len() >= 2 => l,
                _ => continue,
            };
            let image_name = clist[1].as_atom().unwrap_or("").to_string();
            for pnode in cnode.find_all("place") {
                let plist = match pnode.as_list() {
                    Some(l) if l.len() >= 5 => l,
                    _ => continue,
                };
                let ref_des = plist[1].as_atom().unwrap_or("").to_string();
                let x = plist[2].as_f64().map(sc).unwrap_or(0);
                let y = plist[3].as_f64().map(sc).unwrap_or(0);
                let side = plist[4].as_atom().unwrap_or("front").to_ascii_lowercase();
                let rotation = plist.get(5).and_then(|v| v.as_f64()).unwrap_or(0.0);
                let idx = placements.len();
                comp_by_ref.insert(ref_des.clone(), idx);
                placements.push(PlacementInfo {
                    image_name: image_name.clone(),
                    ref_des,
                    x,
                    y,
                    side,
                    rotation,
                });
            }
        }
    }

    // Network: nets & net classes
    let mut nets: Vec<Net> = vec![Net {
        id: 0,
        name: String::new(),
        class_idx: 0,
        pin_ids: Vec::new(),
        plane_layers: Vec::new(),
        signal_pour_layers: Vec::new(),
    }];
    let mut net_by_name: HashMap<String, i32> = HashMap::new();
    let mut pin_to_net: HashMap<(String, String), i32> = HashMap::new();
    let mut net_classes: Vec<NetClass> = vec![NetClass {
        name: "default".into(),
        trace_half_width: default_trace_half_width,
        clearance_class: 1,
        via_padstack_idx: default_via_padstack_idx,
    }];

    if let Some(net_section) = pcb.find_first("network") {
        for nnode in net_section.find_all("net") {
            let nlist = match nnode.as_list() {
                Some(l) if l.len() >= 2 => l,
                _ => continue,
            };
            let net_name = nlist[1].as_atom().unwrap_or("").to_string();
            if net_name.is_empty() {
                continue;
            }
            let net_id = if let Some(&existing) = net_by_name.get(&net_name) {
                existing
            } else {
                let id = nets.len() as i32;
                let plane_layers: Vec<usize> = plane_defs
                    .get(&net_name)
                    .map(|v| v.iter().map(|(l, _)| *l).collect())
                    .unwrap_or_default();
                let signal_pour_layers: Vec<usize> =
                    signal_pour_defs.get(&net_name).cloned().unwrap_or_default();
                nets.push(Net {
                    id,
                    name: net_name.clone(),
                    class_idx: 0,
                    pin_ids: Vec::new(),
                    plane_layers,
                    signal_pour_layers,
                });
                net_by_name.insert(net_name.clone(), id);
                id
            };
            if let Some(pins_node) = nnode.find_first("pins") {
                if let Some(plist) = pins_node.as_list() {
                    for ptok in plist.iter().skip(1) {
                        if let Some(pin_ref) = ptok.as_atom() {
                            if let Some((comp_ref, pin_name)) = split_pin_ref(pin_ref, &comp_by_ref) {
                                pin_to_net.insert((comp_ref, pin_name), net_id);
                            }
                        }
                    }
                }
            }
        }

        // Net classes
        for cnode in net_section.find_all("class") {
            let clist = match cnode.as_list() {
                Some(l) if l.len() >= 2 => l,
                _ => continue,
            };
            let class_name = clist[1].as_atom().unwrap_or("default").to_string();
            let mut class_nets: Vec<String> = Vec::new();
            let mut class_width = default_width;
            let mut class_clearance = default_clearance;
            let mut class_via = default_via_padstack_idx;

            for child in clist.iter().skip(2) {
                if let Some(atom) = child.as_atom() {
                    if !atom.is_empty() {
                        class_nets.push(atom.to_string());
                    }
                } else if child.is_head("rule") {
                    for rchild in child.as_list().unwrap().iter().skip(1) {
                        if rchild.is_head("width") {
                            if let Some(w) = rchild.as_list().and_then(|l| l.get(1)).and_then(|x| x.as_f64()) {
                                class_width = sc(w);
                            }
                        } else if rchild.is_head("clearance")
                            && rchild.find_first("type").is_none() {
                                if let Some(cl) = rchild.as_list().and_then(|l| l.get(1)).and_then(|x| x.as_f64()) {
                                    class_clearance = sc(cl);
                                }
                            }
                    }
                } else if child.is_head("circuit") {
                    if let Some(uv) = child.find_first("use_via") {
                        if let Some(vname) = uv.as_list().and_then(|l| l.get(1)).and_then(|x| x.as_atom()) {
                            if let Some(&vidx) = padstack_by_name.get(vname) {
                                class_via = vidx;
                                if !via_padstack_indices.contains(&vidx) {
                                    via_padstack_indices.push(vidx);
                                }
                            }
                        }
                    }
                }
            }

            let cl_idx = if class_clearance == default_clearance {
                1
            } else {
                clearance_matrix.add_class(class_name.clone(), class_clearance)
            };
            let nc_idx = net_classes.len();
            net_classes.push(NetClass {
                name: class_name,
                trace_half_width: (class_width / 2).max(1),
                clearance_class: cl_idx,
                via_padstack_idx: class_via,
            });
            if class_nets.is_empty() {
                // Default class applies to all nets currently on class 0
                net_classes[0] = net_classes[nc_idx].clone();
            } else {
                for nn in class_nets {
                    if let Some(&nid) = net_by_name.get(&nn) {
                        nets[nid as usize].class_idx = nc_idx;
                    }
                }
            }
        }
    }

    // Build Board
    let default_tree = SearchTree::new(bbox, layer_count, 0, 0);
    let mut board = Board {
        design_name,
        host_cad,
        host_version,
        unit: res_unit,
        resolution,
        layers,
        bounding_box: bbox,
        outline_oct,
        boundary_poly,
        padstacks,
        default_via_padstack_idx,
        clearance: clearance_matrix,
        net_classes,
        nets,
        net_by_name,
        placements: placements.clone(),
        items: Vec::with_capacity(2048),
        curves: HashMap::new(),
        min_track_width: 0,
        free_item_ids: Vec::new(),
        reuse_item_ids: true,
        default_trace_half_width,
        boundary_clearance,
        hole_clearance: 0,
        signal_pour_clearance: 0,
        pour: std::sync::Arc::new(crate::board::PourInfo::default()),
        patch_group: Vec::new(),
        default_tree,
        autoroute_trees: Vec::new(),
        autoroute_tree_map: HashMap::new(),
        attach_smd_allowed,
        via_padstack_indices,
        idx: Default::default(),
        boundary_grid: Default::default(),
    };

    // Insert structure keepouts
    for (layer, shape, is_via, is_trace) in pending_keepouts {
        board.insert_item(Item {
            id: 0,
            net_no: 0,
            clearance_class: 1,
            fixed: FixedState::SystemFixed,
            alive: true,
            kind: ItemKind::ObstacleArea {
                layer,
                shape,
                is_via_keepout: is_via,
                is_trace_keepout: is_trace,
                is_pour_keepout: is_trace,
            },
            leaf_ids: Vec::new(),
        });
    }

    // Insert placed pins & image keepouts
    for pl in &placements {
        let Some(img) = images.get(&pl.image_name) else {
            continue;
        };
        let is_back = pl.side.eq_ignore_ascii_case("back");
        let comp_origin = IntPoint::new(pl.x, pl.y);

        for ipin in &img.pins {
            let Some(&ps_idx) = padstack_by_name.get(&ipin.padstack_name) else {
                continue;
            };
            let rel = transform_point(
                IntPoint::new(ipin.x, ipin.y),
                is_back,
                pl.rotation,
                flip_rotate_first,
            );
            let center = IntPoint::new(comp_origin.x + rel.x, comp_origin.y + rel.y);

            let ps = &board.padstacks[ps_idx];
            let mut shapes: Vec<Option<PadShape>> = vec![None; layer_count];
            let mut active_layers = 0usize;
            for (l, sh_opt) in ps.shapes.iter().enumerate() {
                if let Some(sh) = sh_opt {
                    let target_l = if is_back { layer_count - 1 - l } else { l };
                    shapes[target_l] = Some(transform_pad_shape(
                        sh,
                        ipin.rot_deg,
                        is_back,
                        pl.rotation,
                        flip_rotate_first,
                    ));
                    active_layers += 1;
                }
            }
            if active_layers == 0 {
                continue;
            }
            let is_smd = active_layers == 1;
            let net_no = pin_to_net
                .get(&(pl.ref_des.clone(), ipin.pin_name.clone()))
                .copied()
                .unwrap_or(0);
            let cl_class = if net_no > 0 {
                board.clearance_class_for_net(net_no)
            } else {
                1
            };

            let item_id = board.insert_item(Item {
                id: 0,
                net_no,
                clearance_class: cl_class,
                fixed: FixedState::SystemFixed,
                alive: true,
                kind: ItemKind::Pin {
                    comp_ref: pl.ref_des.clone(),
                    pin_name: ipin.pin_name.clone(),
                    center,
                    shapes,
                    is_smd,
                    drill_radius: 0,
                },
                leaf_ids: Vec::new(),
            });
            if net_no > 0 {
                board.nets[net_no as usize].pin_ids.push(item_id);
            }
        }

        // Image keepouts
        for ik in &img.keepouts {
            let xsh = transform_pad_shape(&ik.shape, 0.0, is_back, pl.rotation, flip_rotate_first);
            let oct = xsh.to_octagon(comp_origin);
            if ik.layer_name.eq_ignore_ascii_case("signal") || ik.layer_name.eq_ignore_ascii_case("pcb") {
                for l in 0..layer_count {
                    board.insert_item(Item {
                        id: 0,
                        net_no: 0,
                        clearance_class: 1,
                        fixed: FixedState::SystemFixed,
                        alive: true,
                        kind: ItemKind::ObstacleArea {
                            layer: l,
                            shape: oct,
                            is_via_keepout: ik.is_via,
                            is_trace_keepout: ik.is_trace,
                            is_pour_keepout: ik.is_trace,
                        },
                        leaf_ids: Vec::new(),
                    });
                }
            } else if let Some(&l) = layer_by_name.get(&ik.layer_name) {
                let target_l = if is_back { layer_count - 1 - l } else { l };
                board.insert_item(Item {
                    id: 0,
                    net_no: 0,
                    clearance_class: 1,
                    fixed: FixedState::SystemFixed,
                    alive: true,
                    kind: ItemKind::ObstacleArea {
                        layer: target_l,
                        shape: oct,
                        is_via_keepout: ik.is_via,
                        is_trace_keepout: ik.is_trace,
                        is_pour_keepout: ik.is_trace,
                    },
                    leaf_ids: Vec::new(),
                });
            }
        }

        // Padless solder-mask logo outlines (block traces/vias on the mounted outer layer, not copper pour).
        if !img.mask_outlines.is_empty() {
            let target_l = if is_back { layer_count.saturating_sub(1) } else { 0 };
            for sh in &img.mask_outlines {
                let xsh = transform_pad_shape(sh, 0.0, is_back, pl.rotation, flip_rotate_first);
                let oct = xsh.to_octagon(comp_origin);
                board.insert_item(Item {
                    id: 0,
                    net_no: 0,
                    clearance_class: 0,
                    fixed: FixedState::SystemFixed,
                    alive: true,
                    kind: ItemKind::ObstacleArea {
                        layer: target_l,
                        shape: oct,
                        is_via_keepout: true,
                        is_trace_keepout: true,
                        is_pour_keepout: false,
                    },
                    leaf_ids: Vec::new(),
                });
            }
        }
    }

    // Insert pre-existing wiring from (wiring ...)
    if let Some(wiring) = pcb.find_first("wiring") {
        for wnode in wiring.find_all("wire") {
            let path_node = wnode.find_first("path").or_else(|| wnode.find_first("polyline_path"));
            let Some(pnode) = path_node else { continue };
            let plist = pnode.as_list().unwrap();
            if plist.len() < 7 {
                continue;
            }
            let lay_name = plist[1].as_atom().unwrap_or("");
            let Some(&layer) = layer_by_name.get(lay_name) else {
                continue;
            };
            let width = plist[2].as_f64().map(sc).unwrap_or(default_width);
            let half_width = (width / 2).max(1);
            let mut pts: Vec<IntPoint> = Vec::new();
            let mut idx = 3;
            while idx + 1 < plist.len() {
                if let (Some(x), Some(y)) = (plist[idx].as_f64(), plist[idx + 1].as_f64()) {
                    let p = IntPoint::new(sc(x), sc(y));
                    if pts.last() != Some(&p) {
                        pts.push(p);
                    }
                }
                idx += 2;
            }
            if pts.len() < 2 {
                continue;
            }
            let net_no = wnode
                .find_first("net")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|x| x.as_atom())
                .and_then(|nn| board.net_by_name.get(nn).copied())
                .unwrap_or(0);
            let fixed = parse_fixed_state(wnode);
            let cl_class = if net_no > 0 {
                board.clearance_class_for_net(net_no)
            } else {
                1
            };
            board.insert_item(Item {
                id: 0,
                net_no,
                clearance_class: cl_class,
                fixed,
                alive: true,
                kind: ItemKind::Trace {
                    layer,
                    half_width,
                    pts,
                },
                leaf_ids: Vec::new(),
            });
        }

        for vnode in wiring.find_all("via") {
            let vlist = match vnode.as_list() {
                Some(l) if l.len() >= 4 => l,
                _ => continue,
            };
            let ps_name = vlist[1].as_atom().unwrap_or("");
            let ps_idx = padstack_by_name
                .get(ps_name)
                .copied()
                .unwrap_or(default_via_padstack_idx);
            let x = vlist[2].as_f64().map(sc).unwrap_or(0);
            let y = vlist[3].as_f64().map(sc).unwrap_or(0);
            let net_no = vnode
                .find_first("net")
                .and_then(|n| n.as_list())
                .and_then(|l| l.get(1))
                .and_then(|x| x.as_atom())
                .and_then(|nn| board.net_by_name.get(nn).copied())
                .unwrap_or(0);
            let fixed = parse_fixed_state(vnode);
            let cl_class = if net_no > 0 {
                board.clearance_class_for_net(net_no)
            } else {
                1
            };
            let from_layer = board.padstacks[ps_idx].from_layer();
            let to_layer = board.padstacks[ps_idx].to_layer();
            board.insert_item(Item {
                id: 0,
                net_no,
                clearance_class: cl_class,
                fixed,
                alive: true,
                kind: ItemKind::Via {
                    center: IntPoint::new(x, y),
                    padstack_idx: ps_idx,
                    from_layer,
                    to_layer,
                },
                leaf_ids: Vec::new(),
            });
        }
    }

    // Connectivity depends on plane layers / padstacks edited above: drop anything cached meanwhile.
    board.idx.invalidate_all();
    Ok(board)
}

fn parse_fixed_state(node: &Sexp) -> FixedState {
    if let Some(tnode) = node.find_first("type") {
        if let Some(v) = tnode.as_list().and_then(|l| l.get(1)).and_then(|x| x.as_atom()) {
            match v.to_ascii_lowercase().as_str() {
                "protect" => return FixedState::UserFixed,
                "fix" => return FixedState::SystemFixed,
                "shove_fixed" => return FixedState::ShoveFixed,
                _ => {}
            }
        }
    }
    FixedState::Unfixed
}

fn split_pin_ref(pin_ref: &str, comp_by_ref: &HashMap<String, usize>) -> Option<(String, String)> {
    // Fast path: split on last '-'
    if let Some((comp, pin)) = pin_ref.rsplit_once('-') {
        if comp_by_ref.contains_key(comp) {
            return Some((comp.to_string(), pin.to_string()));
        }
    }
    // Fallback: try every '-' split where left side matches a known component ref_des
    for (idx, ch) in pin_ref.char_indices() {
        if ch == '-' {
            let comp = &pin_ref[..idx];
            if comp_by_ref.contains_key(comp) {
                return Some((comp.to_string(), pin_ref[idx + 1..].to_string()));
            }
        }
    }
    pin_ref
        .rsplit_once('-')
        .map(|(a, b)| (a.to_string(), b.to_string()))
}
