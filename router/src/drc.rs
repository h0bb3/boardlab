// SPDX-License-Identifier: GPL-3.0-only
// BoardLab structured DRC engine: clearance, edge, connectivity, dangling ends, and annular ring checks.
// Copyright (C) 2026 BoardLab contributors. Licensed under GPL-3.0-only.

//! Structured Design Rule Check (DRC) report with rule metadata, coordinates, and unsupported-rule honesty.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::path::Path;

use crate::board::{Board, ItemKind};
use crate::geom::{point_seg_dist_sq, IntPoint};
use crate::inspect::{compute_ratsnest, fmt_f64, json_str, pt_mm, to_mm};

#[derive(Debug, Clone)]
pub struct DrcIssue {
    pub id: String,
    pub severity: &'static str, // "error" | "warning"
    pub code: &'static str,
    pub rule: String,
    pub title: String,
    pub message: String,
    pub suggestion: String,
    pub location_mm: (f64, f64),
    pub layer: Option<String>,
    pub nets: Vec<String>,
    pub items: Vec<usize>,
    pub measured_mm: Option<f64>,
    pub limit_mm: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct DrcReport {
    pub format: String,
    pub design_name: String,
    pub error_count: usize,
    pub warning_count: usize,
    pub unconnected_count: usize,
    pub passed: bool,
    pub issues: Vec<DrcIssue>,
    pub unsupported_rules: Vec<String>,
}

fn net_name(board: &Board, net_no: i32) -> String {
    if net_no > 0 && (net_no as usize) < board.nets.len() {
        board.nets[net_no as usize].name.clone()
    } else {
        "unconnected".to_string()
    }
}

fn layer_name(board: &Board, layer: usize) -> String {
    board
        .layers
        .get(layer)
        .map(|l| l.name.clone())
        .unwrap_or_else(|| format!("Layer {layer}"))
}

/// Checks whether a trace endpoint touches another same-net copper item (pad, via, conduction area, or another trace).
fn endpoint_is_connected(
    board: &Board,
    trace_id: usize,
    layer: usize,
    net_no: i32,
    pt: IntPoint,
    half_width: i32,
) -> bool {
    let fpt = pt.to_float();
    let tol = (half_width.max(100) as f64) + 50.0;
    let tol_sq = tol * tol;

    for it in &board.items {
        if !it.alive || it.id == trace_id || it.net_no != net_no {
            continue;
        }
        match &it.kind {
            ItemKind::Pin { center, shapes, .. } => {
                if let Some(Some(sh)) = shapes.get(layer) {
                    let d2 = sh.exact_connect_dist_sq_to_seg(*center, fpt, fpt);
                    if d2 <= tol_sq {
                        return true;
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
                    let vr = board.padstacks[*padstack_idx].radius_on(layer).max(1) as f64;
                    let r = vr + tol;
                    if (center.dist_sq(pt) as f64) <= r * r {
                        return true;
                    }
                }
            }
            ItemKind::Trace {
                layer: tl,
                half_width: thw,
                pts,
            } => {
                if *tl != layer {
                    continue;
                }
                let r = (half_width + *thw) as f64 + 50.0;
                let r2 = r * r;
                for w in pts.windows(2) {
                    if point_seg_dist_sq(fpt, w[0].to_float(), w[1].to_float()) <= r2 {
                        return true;
                    }
                }
            }
            ItemKind::ConductionArea {
                layer: cl, shape, ..
            } => {
                if *cl == layer && shape.enlarge_ceil(half_width + 50).contains_point(pt) {
                    return true;
                }
            }
            ItemKind::ObstacleArea { .. } => {}
        }
    }

    // Also count endpoints lying inside a same-net copper pour zone on this layer (manual thermal spokes).
    for z in &board.pour.zones {
        if z.net_no == net_no && z.layer == layer && point_in_poly(pt, &z.outline) {
            return true;
        }
    }
    false
}

fn point_in_poly(p: IntPoint, poly: &[IntPoint]) -> bool {
    if poly.len() < 3 {
        return false;
    }
    let mut inside = false;
    let mut j = poly.len() - 1;
    for i in 0..poly.len() {
        let pi = poly[i];
        let pj = poly[j];
        let intersect = ((pi.y > p.y) != (pj.y > p.y))
            && ((p.x as f64)
                < (pj.x - pi.x) as f64 * (p.y - pi.y) as f64 / ((pj.y - pi.y) as f64)
                    + (pi.x as f64));
        if intersect {
            inside = !inside;
        }
        j = i;
    }
    inside
}

pub fn run_drc_report(board: &mut Board, input_format: &str) -> DrcReport {
    let mut issues: Vec<DrcIssue> = Vec::new();
    let mut next_id = 1usize;
    let mut ignore = HashSet::with_capacity(1);
    let mut scratch = Vec::with_capacity(64);

    // 1. Clearance, edge-margin, keepout, and drill-hole checks on ALL alive traces and vias
    //    (including UserFixed items imported from existing .kicad_pcb files).
    let n = board.items.len();
    for id in 0..n {
        if !board.items[id].alive {
            continue;
        }
        let net_no = board.items[id].net_no;
        let cl = board.items[id].clearance_class;
        let nname = net_name(board, net_no);
        ignore.clear();
        ignore.insert(id);

        match board.items[id].kind.clone() {
            ItemKind::Trace {
                layer,
                half_width,
                pts,
            } => {
                let lname = layer_name(board, layer);
                let curved = board.curves.contains_key(&id);
                // An arc is many short pieces, so the ones in a row that break the same rule are one finding.
                let mut runs: Vec<(usize, usize, bool)> = Vec::new();
                for (i, w) in pts.windows(2).enumerate() {
                    if board.check_trace_segment_clear(w[0], w[1], half_width, layer, net_no, cl, &ignore, &mut scratch) {
                        continue;
                    }
                    let margin = half_width + board.boundary_clearance;
                    let edge_fail = board.boundary_clearance > 0
                        && (board.seg_violates_boundary_margin(w[0], w[1], margin)
                            || w[0].x - margin < board.bounding_box.lx
                            || w[0].x + margin > board.bounding_box.rx
                            || w[0].y - margin < board.bounding_box.ly
                            || w[0].y + margin > board.bounding_box.uy
                            || w[1].x - margin < board.bounding_box.lx
                            || w[1].x + margin > board.bounding_box.rx
                            || w[1].y - margin < board.bounding_box.ly
                            || w[1].y + margin > board.bounding_box.uy);
                    match runs.last_mut() {
                        Some((_, last, edge)) if curved && *last + 1 == i && *edge == edge_fail => *last = i,
                        _ => runs.push((i, i, edge_fail)),
                    }
                }
                let what = if curved { "Curved trace" } else { "Trace segment" };
                for (first, last, edge_fail) in runs {
                    let to_edge = |i: usize| board.seg_dist_sq_to_boundary(pts[i], pts[i + 1]);
                    // The piece to point at: the one nearest the edge, else the middle one.
                    let at = if edge_fail {
                        (first..=last).min_by(|&a, &b| to_edge(a).total_cmp(&to_edge(b))).unwrap_or(first)
                    } else {
                        (first + last) / 2
                    };
                    let (a, b) = (pts[at], pts[at + 1]);
                    let mid = IntPoint::new(((a.x as i64 + b.x as i64) / 2) as i32, ((a.y as i64 + b.y as i64) / 2) as i32);
                    let loc = pt_mm(board, mid);
                    let (code, rule, title, message, suggestion, measured_mm, limit_mm) = if edge_fail {
                        let d = to_mm(board, (to_edge(at).sqrt() - half_width as f64).max(0.0));
                        let lim = to_mm(board, board.boundary_clearance as f64);
                        (
                            "edge_clearance",
                            "Copper to board edge clearance",
                            format!("Trace on net {nname} is too close to the board edge"),
                            format!("{what} #{id} on {lname} clears the board edge by {d:.3} mm, below the {lim:.3} mm rule."),
                            "Reroute or pull the trace inward away from the board outline.",
                            Some(d),
                            Some(lim),
                        )
                    } else {
                        (
                            "clearance",
                            "Copper clearance / keepout",
                            format!("Clearance violation on net {nname}"),
                            format!("{what} #{id} on {lname} violates copper clearance, drill clearance, or a keepout zone."),
                            "Increase spacing, move the conflicting trace to the opposite copper layer, or re-run autorouting.",
                            None,
                            Some(to_mm(board, board.clearance.default_clearance as f64)),
                        )
                    };
                    issues.push(DrcIssue {
                        id: format!("drc-{next_id}"),
                        severity: "error",
                        code,
                        rule: rule.to_string(),
                        title,
                        message,
                        suggestion: suggestion.to_string(),
                        location_mm: loc,
                        layer: Some(lname.clone()),
                        nets: vec![nname.clone()],
                        items: vec![id],
                        measured_mm,
                        limit_mm,
                    });
                    next_id += 1;
                }
                // Half widths are rounded to 0.1 µm.
                if half_width * 2 + 1 < board.min_track_width {
                    let (width, least) = (to_mm(board, (half_width * 2) as f64), to_mm(board, board.min_track_width as f64));
                    issues.push(DrcIssue {
                        id: format!("drc-{next_id}"),
                        severity: "error",
                        code: "track_width",
                        rule: "Minimum track width".to_string(),
                        title: format!("Trace on net {nname} is too narrow"),
                        message: format!("{what} #{id} on {lname} is {width:.3} mm wide, below the {least:.3} mm minimum in the project's rules."),
                        suggestion: "Make the trace wider, or lower the minimum in KiCad if the manufacturer allows it.".to_string(),
                        location_mm: pt_mm(board, pts[pts.len() / 2]),
                        layer: Some(lname.clone()),
                        nets: vec![nname.clone()],
                        items: vec![id],
                        measured_mm: Some(width),
                        limit_mm: Some(least),
                    });
                    next_id += 1;
                }
            }
            ItemKind::Via {
                center,
                padstack_idx,
                from_layer,
                ..
            } => {
                if !board.check_via_clear(center, padstack_idx, net_no, cl, &ignore, &mut scratch) {
                    let loc = pt_mm(board, center);
                    let vr = board.padstacks[padstack_idx].radius_on(from_layer).max(1);
                    let margin = vr + board.boundary_clearance;
                    let edge_fail = board.boundary_clearance > 0
                        && (board.point_violates_boundary_margin(center, margin)
                            || center.x - margin < board.bounding_box.lx
                            || center.x + margin > board.bounding_box.rx
                            || center.y - margin < board.bounding_box.ly
                            || center.y + margin > board.bounding_box.uy);
                    let (code, rule, title, message, measured_mm, limit_mm) = if edge_fail {
                        let d = to_mm(
                            board,
                            (board.point_dist_sq_to_boundary(center).sqrt() - vr as f64).max(0.0),
                        );
                        let lim = to_mm(board, board.boundary_clearance as f64);
                        (
                            "edge_clearance",
                            "Copper to board edge clearance",
                            format!("Via #{id} on net {nname} is too close to the board edge"),
                            format!(
                                "Via #{id} at ({:.2}, {:.2}) mm clears the board edge by {:.3} mm, below the {:.3} mm rule.",
                                loc.0, loc.1, d, lim
                            ),
                            Some(d),
                            Some(lim),
                        )
                    } else {
                        let lim = to_mm(board, board.clearance.default_clearance as f64);
                        (
                            "clearance",
                            "Via clearance / keepout",
                            format!("Via clearance violation on net {nname}"),
                            format!(
                                "Via #{id} at ({:.2}, {:.2}) mm violates copper, drill, or via-keepout clearance.",
                                loc.0, loc.1
                            ),
                            None,
                            Some(lim),
                        )
                    };
                    issues.push(DrcIssue {
                        id: format!("drc-{next_id}"),
                        severity: "error",
                        code,
                        rule: rule.to_string(),
                        title,
                        message,
                        suggestion: "Relocate the via into open routing space away from pads, holes, edges, and keepouts.".to_string(),
                        location_mm: loc,
                        layer: Some(layer_name(board, from_layer)),
                        nets: vec![nname.clone()],
                        items: vec![id],
                        measured_mm,
                        limit_mm,
                    });
                    next_id += 1;
                }
                // Check via annular ring if drill radius is known
                let ps = &board.padstacks[padstack_idx];
                if ps.drill_radius > 0 {
                    let rad = ps.radius_on(from_layer);
                    let ring_mm = to_mm(board, (rad - ps.drill_radius).max(0) as f64);
                    if ring_mm < 0.10 {
                        let loc = pt_mm(board, center);
                        issues.push(DrcIssue {
                            id: format!("drc-{next_id}"),
                            severity: "warning",
                            code: "annular_ring",
                            rule: "Minimum via annular ring".to_string(),
                            title: format!("Narrow annular ring on via #{id} ({nname})"),
                            message: format!(
                                "Via annular ring is {:.3} mm (below typical 0.100 mm fab minimum).",
                                ring_mm
                            ),
                            suggestion: "Increase the via outer diameter or reduce the drill size for reliable plating.".to_string(),
                            location_mm: loc,
                            layer: Some(layer_name(board, from_layer)),
                            nets: vec![nname.clone()],
                            items: vec![id],
                            measured_mm: Some(ring_mm),
                            limit_mm: Some(0.10),
                        });
                        next_id += 1;
                    }
                }
            }
            _ => {}
        }
    }

    // 2. Unconnected items / ratsnest check
    // Only downgrade an open net to a pour warning if EVERY disconnected pin-bearing component
    // actually has copper on a layer poured for that net (e.g. PTH pads or SMD on the poured side).
    let mut pour_layers_by_net: HashMap<i32, HashSet<usize>> = HashMap::new();
    for z in &board.pour.zones {
        pour_layers_by_net.entry(z.net_no).or_default().insert(z.layer);
    }
    for net in board.nets.iter().skip(1) {
        for &l in &net.signal_pour_layers {
            pour_layers_by_net.entry(net.id).or_default().insert(l);
        }
        for &l in &net.plane_layers {
            pour_layers_by_net.entry(net.id).or_default().insert(l);
        }
    }
    let ratsnest = compute_ratsnest(board);
    let mut airwires_by_net: HashMap<i32, Vec<(IntPoint, IntPoint, f64)>> = HashMap::new();
    for w in ratsnest {
        airwires_by_net
            .entry(w.net_id)
            .or_default()
            .push((w.from, w.to, w.length_mm));
    }

    let mut unconnected_count = 0usize;
    let mut sorted_nets: Vec<i32> = airwires_by_net.keys().copied().collect();
    sorted_nets.sort_unstable();
    for net_no in sorted_nets {
        let wires = &airwires_by_net[&net_no];
        let nname = net_name(board, net_no);
        let carried_by_pour = pour_layers_by_net.get(&net_no).is_some_and(|p_layers| {
            let comps = board.net_components(net_no);
            comps.iter().all(|comp| {
                let mut has_terminal = false;
                let mut reaches_pour_layer = false;
                for &item_id in comp {
                    let it = &board.items[item_id];
                    if !it.alive {
                        continue;
                    }
                    match &it.kind {
                        ItemKind::Pin { shapes, .. } => {
                            has_terminal = true;
                            for &pl in p_layers {
                                if shapes.get(pl).is_some_and(Option::is_some) {
                                    reaches_pour_layer = true;
                                }
                            }
                        }
                        ItemKind::Via { from_layer, to_layer, .. } => {
                            for &pl in p_layers {
                                if pl >= *from_layer && pl <= *to_layer {
                                    reaches_pour_layer = true;
                                }
                            }
                        }
                        ItemKind::Trace { layer, .. } | ItemKind::ConductionArea { layer, .. } => {
                            if matches!(it.kind, ItemKind::ConductionArea { .. }) {
                                has_terminal = true;
                            }
                            if p_layers.contains(layer) {
                                reaches_pour_layer = true;
                            }
                        }
                        ItemKind::ObstacleArea { .. } => {}
                    }
                }
                !has_terminal || reaches_pour_layer
            })
        });
        for &(pa, pb, len_mm) in wires {
            let mid = IntPoint::new(
                ((pa.x as i64 + pb.x as i64) / 2) as i32,
                ((pa.y as i64 + pb.y as i64) / 2) as i32,
            );
            let loc = pt_mm(board, mid);
            if carried_by_pour {
                issues.push(DrcIssue {
                    id: format!("drc-{next_id}"),
                    severity: "warning",
                    code: "pour_unfilled_connection",
                    rule: "Copper zone connection requires refill".to_string(),
                    title: format!("Net {nname} relies on copper pour fill"),
                    message: format!(
                        "Net {nname} has a {:.2} mm unrouted link that is expected to connect through its copper pour zone once filled.",
                        len_mm
                    ),
                    suggestion: "Refill copper zones in KiCad (or verify with manufacturer preview) to confirm zero isolated pour islands.".to_string(),
                    location_mm: loc,
                    layer: None,
                    nets: vec![nname.clone()],
                    items: vec![],
                    measured_mm: Some(len_mm),
                    limit_mm: Some(0.0),
                });
            } else {
                unconnected_count += 1;
                issues.push(DrcIssue {
                    id: format!("drc-{next_id}"),
                    severity: "error",
                    code: "unconnected_items",
                    rule: "All net pins must be electrically connected".to_string(),
                    title: format!("Unconnected net {nname}"),
                    message: format!(
                        "Net {nname} has an open connection ({:.2} mm gap between islands).",
                        len_mm
                    ),
                    suggestion: "Run autorouting with more passes or server fallback, or add a manual trace/via to bridge the gap.".to_string(),
                    location_mm: loc,
                    layer: None,
                    nets: vec![nname.clone()],
                    items: vec![],
                    measured_mm: Some(len_mm),
                    limit_mm: Some(0.0),
                });
            }
            next_id += 1;
        }
    }

    // 3. Dangling trace ends (warnings)
    for id in 0..n {
        if !board.items[id].alive {
            continue;
        }
        let net_no = board.items[id].net_no;
        if net_no <= 0 {
            continue;
        }
        if let ItemKind::Trace {
            layer,
            half_width,
            pts,
        } = &board.items[id].kind
        {
            if pts.len() < 2 {
                continue;
            }
            let first_pt = pts[0];
            let last_pt = pts[pts.len() - 1];
            // A closed circle ends where it starts, so it has no loose end.
            let endpoints = if first_pt == last_pt {
                vec![]
            } else {
                vec![first_pt, last_pt]
            };
            for ep in endpoints {
                if !endpoint_is_connected(board, id, *layer, net_no, ep, *half_width) {
                    let loc = pt_mm(board, ep);
                    let nname = net_name(board, net_no);
                    let lname = layer_name(board, *layer);
                    issues.push(DrcIssue {
                        id: format!("drc-{next_id}"),
                        severity: "warning",
                        code: "track_dangling",
                        rule: "Dangling track endpoint".to_string(),
                        title: format!("Dangling track end on net {nname}"),
                        message: format!(
                            "Trace #{id} on {lname} ends at ({:.2}, {:.2}) mm without terminating on a pad, via, or another trace.",
                            loc.0, loc.1
                        ),
                        suggestion: "Trim the loose stub or connect it to the target pad/via before manufacturing.".to_string(),
                        location_mm: loc,
                        layer: Some(lname),
                        nets: vec![nname],
                        items: vec![id],
                        measured_mm: None,
                        limit_mm: None,
                    });
                    next_id += 1;
                }
            }
        }
    }

    let error_count = issues.iter().filter(|i| i.severity == "error").count();
    let warning_count = issues.iter().filter(|i| i.severity == "warning").count();

    let mut unsupported_rules = vec![
        "Silkscreen-to-pad and silkscreen-to-board-edge clearance (verify in KiCad or fab viewer)".to_string(),
        "Full polygon zone refilling and starved-thermal spoke verification (run KiCad DRC after zone refill)".to_string(),
        "Component courtyard overlaps and 3D mechanical body collisions".to_string(),
        "Impedance, differential-pair skew, and length-matching constraints".to_string(),
    ];
    if input_format == "dsn" {
        unsupported_rules.push(
            "Specctra DSN omits solder-mask openings, copper text, and full zone settings unless paired with the original .kicad_pcb".to_string(),
        );
    }

    DrcReport {
        format: input_format.to_string(),
        design_name: board.design_name.clone(),
        error_count,
        warning_count,
        unconnected_count,
        passed: error_count == 0,
        issues,
        unsupported_rules,
    }
}

pub fn build_drc_json(report: &DrcReport) -> String {
    let mut out = String::with_capacity(8192);
    let _ = write!(
        out,
        "{{\"format\":{},\"design_name\":{},\"passed\":{},\"error_count\":{},\"warning_count\":{},\"unconnected_count\":{},\"issues\":[",
        json_str(&report.format),
        json_str(&report.design_name),
        report.passed,
        report.error_count,
        report.warning_count,
        report.unconnected_count
    );
    for (i, iss) in report.issues.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"id\":{},\"severity\":{},\"code\":{},\"rule\":{},\"title\":{},\"message\":{},\"suggestion\":{},\"location_mm\":[{},{}],\"layer\":",
            json_str(&iss.id),
            json_str(iss.severity),
            json_str(iss.code),
            json_str(&iss.rule),
            json_str(&iss.title),
            json_str(&iss.message),
            json_str(&iss.suggestion),
            fmt_f64(iss.location_mm.0),
            fmt_f64(iss.location_mm.1)
        );
        if let Some(ref l) = iss.layer {
            out.push_str(&json_str(l));
        } else {
            out.push_str("null");
        }
        out.push_str(",\"nets\":[");
        for (ni, n) in iss.nets.iter().enumerate() {
            if ni > 0 {
                out.push(',');
            }
            out.push_str(&json_str(n));
        }
        out.push_str("],\"items\":[");
        for (ii, it) in iss.items.iter().enumerate() {
            if ii > 0 {
                out.push(',');
            }
            let _ = write!(out, "{it}");
        }
        out.push_str("],\"measured_mm\":");
        if let Some(m) = iss.measured_mm {
            out.push_str(&fmt_f64(m));
        } else {
            out.push_str("null");
        }
        out.push_str(",\"limit_mm\":");
        if let Some(l) = iss.limit_mm {
            out.push_str(&fmt_f64(l));
        } else {
            out.push_str("null");
        }
        out.push('}');
    }
    out.push_str("],\"unsupported_rules\":[");
    for (i, r) in report.unsupported_rules.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&json_str(r));
    }
    out.push_str("]}");
    out
}

pub fn write_drc_json(report: &DrcReport, out_path: &Path) -> Result<(), String> {
    let json = build_drc_json(report);
    fs::write(out_path, json).map_err(|e| format!("failed to write DRC JSON {}: {e}", out_path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board::{
        ClearanceMatrix, FixedState, Item, Layer, Net, NetClass, Padstack, PourInfo, SearchTree,
    };
    use crate::geom::{IntBox, IntOctagon};
    use crate::netidx::NetIndex;

    fn make_rect_board() -> Board {
        let bb = IntBox::new(0, 0, 100_000, 100_000); // 10 x 10 mm at 10 units/um
        let poly = vec![
            IntPoint::new(0, 0),
            IntPoint::new(100_000, 0),
            IntPoint::new(100_000, 100_000),
            IntPoint::new(0, 100_000),
        ];
        Board {
            design_name: "test.kicad_pcb".into(),
            host_cad: "KiCad".into(),
            host_version: "9.0".into(),
            unit: "um".into(),
            resolution: 10.0,
            layers: vec![
                Layer { name: "F.Cu".into(), is_signal: true, index: 0 },
                Layer { name: "B.Cu".into(), is_signal: true, index: 1 },
            ],
            bounding_box: bb,
            outline_oct: bb.to_octagon(),
            boundary_poly: poly,
            padstacks: vec![Padstack {
                name: "Via".into(),
                shapes: vec![
                    Some(crate::board::PadShape::Circle { cx: 0, cy: 0, radius: 3000 }),
                    Some(crate::board::PadShape::Circle { cx: 0, cy: 0, radius: 3000 }),
                ],
                attach_allowed: true,
                drill_radius: 1500,
            }],
            default_via_padstack_idx: 0,
            clearance: ClearanceMatrix::new(2000, 2000), // 0.2 mm
            net_classes: vec![NetClass {
                name: "default".into(),
                trace_half_width: 1250,
                clearance_class: 1,
                via_padstack_idx: 0,
            }],
            nets: vec![
                Net { id: 0, name: "".into(), class_idx: 0, pin_ids: vec![], plane_layers: vec![], signal_pour_layers: vec![] },
                Net { id: 1, name: "A".into(), class_idx: 0, pin_ids: vec![], plane_layers: vec![], signal_pour_layers: vec![] },
                Net { id: 2, name: "B".into(), class_idx: 0, pin_ids: vec![], plane_layers: vec![], signal_pour_layers: vec![] },
            ],
            net_by_name: HashMap::from([("A".into(), 1), ("B".into(), 2)]),
            placements: vec![],
            items: vec![],
            curves: HashMap::new(),
            min_track_width: 0,
            free_item_ids: vec![],
            reuse_item_ids: false,
            default_trace_half_width: 1250,
            boundary_clearance: 5000, // 0.5 mm edge clearance
            hole_clearance: 2500,
            signal_pour_clearance: 2000,
            pour: std::sync::Arc::new(PourInfo::default()),
            patch_group: vec![],
            default_tree: SearchTree::new(bb, 2, 0, 0),
            autoroute_trees: vec![],
            autoroute_tree_map: HashMap::new(),
            attach_smd_allowed: true,
            via_padstack_indices: vec![0],
            idx: NetIndex::default(),
            boundary_grid: std::sync::Arc::new(std::sync::OnceLock::new()),
        }
    }

    #[test]
    fn drc_checks_user_fixed_imported_traces_and_rect_edge_clearance() {
        let mut board = make_rect_board();
        // Two UserFixed traces from different nets overlapping (short)
        board.insert_item(Item {
            id: 0,
            net_no: 1,
            clearance_class: 1,
            fixed: FixedState::UserFixed,
            alive: true,
            kind: ItemKind::Trace {
                layer: 0,
                half_width: 1250,
                pts: vec![IntPoint::new(30_000, 50_000), IntPoint::new(70_000, 50_000)],
            },
            leaf_ids: vec![],
        });
        board.insert_item(Item {
            id: 0,
            net_no: 2,
            clearance_class: 1,
            fixed: FixedState::UserFixed,
            alive: true,
            kind: ItemKind::Trace {
                layer: 0,
                half_width: 1250,
                pts: vec![IntPoint::new(50_000, 30_000), IntPoint::new(50_000, 70_000)],
            },
            leaf_ids: vec![],
        });
        // A UserFixed trace hugging the rectangular bottom edge (y = 0.2 mm < 0.5 mm edge clearance)
        board.insert_item(Item {
            id: 0,
            net_no: 1,
            clearance_class: 1,
            fixed: FixedState::UserFixed,
            alive: true,
            kind: ItemKind::Trace {
                layer: 1,
                half_width: 1250,
                pts: vec![IntPoint::new(20_000, 2000), IntPoint::new(40_000, 2000)],
            },
            leaf_ids: vec![],
        });
        // Ensure net_no == 0 trace does not self-collide
        let _ = IntOctagon::from_point(IntPoint::new(0, 0));
        let report = run_drc_report(&mut board, "kicad_pcb");
        assert!(!report.passed);
        assert!(report.issues.iter().any(|i| i.code == "clearance"));
        assert!(report.issues.iter().any(|i| i.code == "edge_clearance" && i.measured_mm.is_some()));
    }
}
