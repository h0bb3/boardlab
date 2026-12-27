// SPDX-License-Identifier: GPL-3.0-only
// BoardLab board inspector: exports Board geometry, nets, ratsnest, and stats as JSON.
// Copyright (C) 2026 BoardLab contributors. Licensed under GPL-3.0-only.

//! Compact JSON board export for the 2D web viewer, MCP tools, and diff inspection.

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write as _;
use std::fs;
use std::path::Path;

use crate::board::{Board, ItemKind, PadShape};
use crate::geom::IntPoint;

/// Converts an internal board distance/coordinate to millimetres.
pub fn to_mm(board: &Board, v: f64) -> f64 {
    let res = if board.resolution.is_finite() && board.resolution > 0.0 {
        board.resolution
    } else {
        1.0
    };
    let dsn_units = v / res;
    match board.unit.to_ascii_lowercase().as_str() {
        "um" => dsn_units / 1000.0,
        "mm" => dsn_units,
        "cm" => dsn_units * 10.0,
        "mil" => dsn_units * 0.0254,
        "inch" | "in" => dsn_units * 25.4,
        _ => dsn_units / 1000.0,
    }
}

pub fn round_mm(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

pub fn pt_mm(board: &Board, p: IntPoint) -> (f64, f64) {
    (
        round_mm(to_mm(board, p.x as f64)),
        round_mm(to_mm(board, p.y as f64)),
    )
}

pub fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn fmt_f64(v: f64) -> String {
    if !v.is_finite() {
        return "0".to_string();
    }
    let r = round_mm(v);
    if r == 0.0 {
        "0".to_string()
    } else {
        let s = format!("{r:.4}");
        let trimmed = s.trim_end_matches('0').trim_end_matches('.');
        if trimmed.is_empty() || trimmed == "-0" {
            "0".to_string()
        } else {
            trimmed.to_string()
        }
    }
}

fn push_pt(out: &mut String, x: f64, y: f64) {
    out.push('[');
    out.push_str(&fmt_f64(x));
    out.push(',');
    out.push_str(&fmt_f64(y));
    out.push(']');
}

fn write_pad_shape(out: &mut String, board: &Board, shape: &PadShape) {
    match shape {
        PadShape::Circle { cx, cy, radius } => {
            let _ = write!(
                out,
                "{{\"kind\":\"circle\",\"cx\":{},\"cy\":{},\"r\":{}}}",
                fmt_f64(to_mm(board, *cx as f64)),
                fmt_f64(to_mm(board, *cy as f64)),
                fmt_f64(to_mm(board, *radius as f64))
            );
        }
        PadShape::Rect { lx, ly, rx, uy } => {
            let _ = write!(
                out,
                "{{\"kind\":\"rect\",\"lx\":{},\"ly\":{},\"rx\":{},\"uy\":{}}}",
                fmt_f64(to_mm(board, *lx as f64)),
                fmt_f64(to_mm(board, *ly as f64)),
                fmt_f64(to_mm(board, *rx as f64)),
                fmt_f64(to_mm(board, *uy as f64))
            );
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
            let _ = write!(
                out,
                "{{\"kind\":\"oval\",\"lx\":{},\"ly\":{},\"rx\":{},\"uy\":{},\"ax\":{},\"ay\":{},\"bx\":{},\"by\":{},\"r\":{}}}",
                fmt_f64(to_mm(board, *lx as f64)),
                fmt_f64(to_mm(board, *ly as f64)),
                fmt_f64(to_mm(board, *rx as f64)),
                fmt_f64(to_mm(board, *uy as f64)),
                fmt_f64(to_mm(board, a.x as f64)),
                fmt_f64(to_mm(board, a.y as f64)),
                fmt_f64(to_mm(board, b.x as f64)),
                fmt_f64(to_mm(board, b.y as f64)),
                fmt_f64(to_mm(board, *radius as f64))
            );
        }
        PadShape::Polygon { pts } => {
            out.push_str("{\"kind\":\"poly\",\"pts\":[");
            for (i, p) in pts.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_pt(out, to_mm(board, p.x as f64), to_mm(board, p.y as f64));
            }
            out.push_str("]}");
        }
        PadShape::Path { width, pts } => {
            let _ = write!(
                out,
                "{{\"kind\":\"path\",\"w\":{},\"pts\":[",
                fmt_f64(to_mm(board, *width as f64))
            );
            for (i, p) in pts.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                push_pt(out, to_mm(board, p.x as f64), to_mm(board, p.y as f64));
            }
            out.push_str("]}");
        }
    }
}

pub struct Airwire {
    pub net_id: i32,
    pub from: IntPoint,
    pub to: IntPoint,
    pub length_mm: f64,
}

/// Computes MST airwires connecting the disconnected pin-bearing components of each net.
pub fn compute_ratsnest(board: &Board) -> Vec<Airwire> {
    let mut wires = Vec::new();
    for net_no in 1..board.nets.len() {
        let comps = board.net_components(net_no as i32);
        let mut comp_pts: Vec<Vec<IntPoint>> = Vec::new();
        for comp in comps {
            // Only count components that contain a Pin or ConductionArea (matches open_connection_count).
            let has_terminal = comp.iter().any(|&item_id| {
                let it = &board.items[item_id];
                it.alive
                    && matches!(
                        it.kind,
                        ItemKind::Pin { .. } | ItemKind::ConductionArea { .. }
                    )
            });
            if !has_terminal {
                continue;
            }
            let mut pts = Vec::new();
            for item_id in comp {
                let it = &board.items[item_id];
                if !it.alive {
                    continue;
                }
                match &it.kind {
                    ItemKind::Pin { center, .. } => pts.push(*center),
                    ItemKind::ConductionArea { shape, .. } => pts.push(shape.center()),
                    ItemKind::Via { center, .. } => pts.push(*center),
                    ItemKind::Trace { pts: tpts, .. } => {
                        if let Some(&first) = tpts.first() {
                            pts.push(first);
                        }
                        if let Some(&last) = tpts.last() {
                            pts.push(last);
                        }
                    }
                    _ => {}
                }
            }
            if !pts.is_empty() {
                comp_pts.push(pts);
            }
        }
        if comp_pts.len() <= 1 {
            continue;
        }
        // Prim's MST over components using closest-pair distance between component points.
        let k = comp_pts.len();
        let mut in_tree = vec![false; k];
        in_tree[0] = true;
        for _ in 1..k {
            let mut best: Option<(i64, usize, IntPoint, IntPoint)> = None;
            for (u, u_pts) in comp_pts.iter().enumerate() {
                if !in_tree[u] {
                    continue;
                }
                for (v, v_pts) in comp_pts.iter().enumerate() {
                    if in_tree[v] {
                        continue;
                    }
                    for &pa in u_pts {
                        for &pb in v_pts {
                            let d2 = pa.dist_sq(pb);
                            if best.is_none_or(|b| d2 < b.0) {
                                best = Some((d2, v, pa, pb));
                            }
                        }
                    }
                }
            }
            if let Some((d2, v, pa, pb)) = best {
                in_tree[v] = true;
                wires.push(Airwire {
                    net_id: net_no as i32,
                    from: pa,
                    to: pb,
                    length_mm: to_mm(board, (d2 as f64).sqrt()),
                });
            } else {
                break;
            }
        }
    }
    wires
}

fn outline_points(board: &Board) -> Vec<IntPoint> {
    if board.boundary_poly.len() >= 3 {
        board.boundary_poly.clone()
    } else {
        let b = board.bounding_box;
        vec![
            IntPoint::new(b.lx, b.ly),
            IntPoint::new(b.rx, b.ly),
            IntPoint::new(b.rx, b.uy),
            IntPoint::new(b.lx, b.uy),
        ]
    }
}

fn oct_corners(o: &crate::geom::IntOctagon) -> Vec<IntPoint> {
    let mut pts = Vec::with_capacity(8);
    for i in 0..8 {
        let p = o.corner(i);
        if pts.last().is_none_or(|&prev: &IntPoint| prev != p) {
            pts.push(p);
        }
    }
    if pts.len() > 1 && pts.first() == pts.last() {
        pts.pop();
    }
    pts
}

pub fn build_inspect_json(board: &Board, input_format: &str) -> String {
    let outline = outline_points(board);
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    for p in &outline {
        let (x, y) = pt_mm(board, *p);
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }
    if !min_x.is_finite() {
        let (lx, ly) = pt_mm(board, IntPoint::new(board.bounding_box.lx, board.bounding_box.ly));
        let (rx, uy) = pt_mm(board, IntPoint::new(board.bounding_box.rx, board.bounding_box.uy));
        min_x = lx;
        min_y = ly;
        max_x = rx;
        max_y = uy;
    }

    let (via_count, raw_len) = board.routed_stats();
    let total_length_mm = to_mm(board, raw_len);
    let open_connections = board.open_connection_count();
    let ratsnest = compute_ratsnest(board);

    let mut trace_count = 0usize;
    let mut pin_count = 0usize;
    let mut keepout_count = 0usize;
    let mut net_trace_counts: HashMap<i32, usize> = HashMap::new();
    let mut net_via_counts: HashMap<i32, usize> = HashMap::new();
    let mut net_lengths_mm: HashMap<i32, f64> = HashMap::new();
    let mut net_open_counts: HashMap<i32, usize> = HashMap::new();
    for w in &ratsnest {
        *net_open_counts.entry(w.net_id).or_insert(0) += 1;
    }
    let mut pour_nets: HashMap<i32, bool> = HashMap::new();
    for z in &board.pour.zones {
        pour_nets.insert(z.net_no, true);
    }

    // Derive component centroids from pins as fallback when placements are absent (e.g. KiCad loader).
    let mut pin_groups: BTreeMap<String, (f64, f64, usize, bool)> = BTreeMap::new();
    for it in &board.items {
        if !it.alive {
            continue;
        }
        match &it.kind {
            ItemKind::Pin {
                comp_ref,
                center,
                shapes,
                ..
            } => {
                pin_count += 1;
                if !comp_ref.is_empty() {
                    let (x, y) = pt_mm(board, *center);
                    let on_back = shapes.first().is_none_or(Option::is_none)
                        && shapes.last().is_some_and(Option::is_some);
                    let e = pin_groups
                        .entry(comp_ref.clone())
                        .or_insert((0.0, 0.0, 0, on_back));
                    e.0 += x;
                    e.1 += y;
                    e.2 += 1;
                }
            }
            ItemKind::Trace { pts, .. } => {
                trace_count += 1;
                *net_trace_counts.entry(it.net_no).or_insert(0) += 1;
                let mut len = 0.0;
                for w in pts.windows(2) {
                    len += w[0].dist(w[1]);
                }
                *net_lengths_mm.entry(it.net_no).or_insert(0.0) += to_mm(board, len);
            }
            ItemKind::Via { .. } => {
                *net_via_counts.entry(it.net_no).or_insert(0) += 1;
            }
            ItemKind::ObstacleArea { .. } => {
                keepout_count += 1;
            }
            ItemKind::ConductionArea { .. } => {}
        }
    }

    let comp_count = if !board.placements.is_empty() {
        board.placements.len()
    } else {
        pin_groups.len()
    };

    let mut out = String::with_capacity(64 * 1024);
    out.push('{');
    let _ = write!(
        out,
        "\"format\":{},\"design_name\":{},\"host_cad\":{},\"unit\":{},\"resolution\":{},",
        json_str(input_format),
        json_str(&board.design_name),
        json_str(&board.host_cad),
        json_str(&board.unit),
        fmt_f64(board.resolution)
    );
    let _ = write!(
        out,
        "\"bounds_mm\":{{\"min_x\":{},\"min_y\":{},\"max_x\":{},\"max_y\":{},\"width\":{},\"height\":{}}},",
        fmt_f64(min_x),
        fmt_f64(min_y),
        fmt_f64(max_x),
        fmt_f64(max_y),
        fmt_f64((max_x - min_x).max(0.0)),
        fmt_f64((max_y - min_y).max(0.0))
    );
    let _ = write!(
        out,
        "\"rules_mm\":{{\"default_clearance\":{},\"default_trace_width\":{},\"edge_clearance\":{},\"hole_clearance\":{}}},",
        fmt_f64(to_mm(board, board.clearance.default_clearance as f64)),
        fmt_f64(to_mm(board, (board.default_trace_half_width * 2) as f64)),
        fmt_f64(to_mm(board, board.boundary_clearance as f64)),
        fmt_f64(to_mm(board, board.hole_clearance as f64))
    );
    let _ = write!(
        out,
        "\"stats\":{{\"total_nets\":{},\"signal_layers\":{},\"total_pins\":{},\"total_components\":{},\"total_traces\":{},\"total_vias\":{},\"total_length_mm\":{},\"open_connections\":{},\"pour_zones\":{},\"keepouts\":{}}},",
        board.nets.len().saturating_sub(1),
        board.signal_layers().len(),
        pin_count,
        comp_count,
        trace_count,
        via_count,
        fmt_f64(total_length_mm),
        open_connections,
        board.pour.zones.len(),
        keepout_count
    );

    // Layers
    out.push_str("\"layers\":[");
    for (i, l) in board.layers.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"index\":{},\"name\":{},\"is_signal\":{}}}",
            l.index,
            json_str(&l.name),
            l.is_signal
        );
    }
    out.push_str("],");

    // Outline
    out.push_str("\"outline_mm\":[");
    for (i, p) in outline.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        let (x, y) = pt_mm(board, *p);
        push_pt(&mut out, x, y);
    }
    out.push_str("],");

    // Components
    out.push_str("\"components\":[");
    if !board.placements.is_empty() {
        for (i, pl) in board.placements.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let (x, y) = pt_mm(board, IntPoint::new(pl.x, pl.y));
            let _ = write!(
                out,
                "{{\"ref_des\":{},\"footprint\":{},\"x_mm\":{},\"y_mm\":{},\"side\":{},\"rotation_deg\":{}}}",
                json_str(&pl.ref_des),
                json_str(&pl.image_name),
                fmt_f64(x),
                fmt_f64(y),
                json_str(&pl.side),
                fmt_f64(pl.rotation)
            );
        }
    } else {
        for (i, (ref_des, (sx, sy, cnt, on_back))) in pin_groups.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            let cx = sx / (*cnt as f64);
            let cy = sy / (*cnt as f64);
            let side = if *on_back { "back" } else { "front" };
            let _ = write!(
                out,
                "{{\"ref_des\":{},\"footprint\":\"\",\"x_mm\":{},\"y_mm\":{},\"side\":{},\"rotation_deg\":0,\"pin_count\":{}}}",
                json_str(ref_des),
                fmt_f64(cx),
                fmt_f64(cy),
                json_str(side),
                cnt
            );
        }
    }
    out.push_str("],");

    // Nets
    out.push_str("\"nets\":[");
    for (i, net) in board.nets.iter().skip(1).enumerate() {
        if i > 0 {
            out.push(',');
        }
        let tc = net_trace_counts.get(&net.id).copied().unwrap_or(0);
        let vc = net_via_counts.get(&net.id).copied().unwrap_or(0);
        let len = net_lengths_mm.get(&net.id).copied().unwrap_or(0.0);
        let open = net_open_counts.get(&net.id).copied().unwrap_or(0);
        let has_pour = pour_nets.contains_key(&net.id) || !net.signal_pour_layers.is_empty();
        let class = board.clearance_class_for_net(net.id);
        let via = &board.padstacks[board.via_padstack_for_net(net.id)];
        let _ = write!(
            out,
            "{{\"id\":{},\"name\":{},\"pin_count\":{},\"open_connections\":{},\"trace_count\":{},\"via_count\":{},\"length_mm\":{},\"has_pour\":{},\"track_width_mm\":{},\"clearance_mm\":{},\"via_diameter_mm\":{},\"via_drill_mm\":{}}}",
            net.id,
            json_str(&net.name),
            net.pin_ids.len(),
            open,
            tc,
            vc,
            fmt_f64(len),
            has_pour,
            fmt_f64(to_mm(board, (board.trace_half_width_for_net(net.id) * 2) as f64)),
            fmt_f64(to_mm(board, board.clearance.value(class, class) as f64)),
            fmt_f64(to_mm(board, (via.radius_on(0) * 2) as f64)),
            fmt_f64(to_mm(board, (via.drill_radius * 2) as f64))
        );
    }
    out.push_str("],");

    // Pads
    out.push_str("\"pads\":[");
    let mut first = true;
    for it in &board.items {
        if !it.alive {
            continue;
        }
        if let ItemKind::Pin {
            comp_ref,
            pin_name,
            center,
            shapes,
            is_smd,
            drill_radius,
        } = &it.kind
        {
            if !first {
                out.push(',');
            }
            first = false;
            let (x, y) = pt_mm(board, *center);
            let layers: Vec<usize> = shapes
                .iter()
                .enumerate()
                .filter_map(|(l, s)| s.as_ref().map(|_| l))
                .collect();
            let first_shape = shapes.iter().flatten().next();
            let _ = write!(
                out,
                "{{\"id\":{},\"comp_ref\":{},\"pin_name\":{},\"net_id\":{},\"x_mm\":{},\"y_mm\":{},\"is_smd\":{},\"drill_mm\":{},\"layers\":[",
                it.id,
                json_str(comp_ref),
                json_str(pin_name),
                it.net_no,
                fmt_f64(x),
                fmt_f64(y),
                is_smd,
                fmt_f64(to_mm(board, (*drill_radius * 2) as f64))
            );
            for (li, l) in layers.iter().enumerate() {
                if li > 0 {
                    out.push(',');
                }
                let _ = write!(out, "{l}");
            }
            out.push_str("],\"shape\":");
            if let Some(sh) = first_shape {
                write_pad_shape(&mut out, board, sh);
            } else {
                out.push_str("{\"kind\":\"circle\",\"cx\":0,\"cy\":0,\"r\":0.3}");
            }
            out.push('}');
        }
    }
    out.push_str("],");

    // Traces
    out.push_str("\"traces\":[");
    first = true;
    for it in &board.items {
        if !it.alive {
            continue;
        }
        if let ItemKind::Trace {
            layer,
            half_width,
            pts,
        } = &it.kind
        {
            if !first {
                out.push(',');
            }
            first = false;
            let _ = write!(
                out,
                "{{\"id\":{},\"net_id\":{},\"layer\":{},\"width_mm\":{},\"fixed\":{},\"pts\":[",
                it.id,
                it.net_no,
                layer,
                fmt_f64(to_mm(board, (*half_width * 2) as f64)),
                it.fixed.is_fixed()
            );
            for (pi, p) in pts.iter().enumerate() {
                if pi > 0 {
                    out.push(',');
                }
                let (x, y) = pt_mm(board, *p);
                push_pt(&mut out, x, y);
            }
            out.push(']');
            if let Some(mid) = board.curves.get(&it.id) {
                out.push_str(",\"mid\":");
                let (x, y) = pt_mm(board, *mid);
                push_pt(&mut out, x, y);
            }
            out.push('}');
        }
    }
    out.push_str("],");

    // Vias
    out.push_str("\"vias\":[");
    first = true;
    for it in &board.items {
        if !it.alive {
            continue;
        }
        if let ItemKind::Via {
            center,
            padstack_idx,
            from_layer,
            to_layer,
        } = &it.kind
        {
            if !first {
                out.push(',');
            }
            first = false;
            let (x, y) = pt_mm(board, *center);
            let ps = &board.padstacks[*padstack_idx];
            let rad = ps.radius_on(*from_layer).max(1);
            let drill = if ps.drill_radius > 0 {
                ps.drill_radius * 2
            } else {
                rad
            };
            let _ = write!(
                out,
                "{{\"id\":{},\"net_id\":{},\"x_mm\":{},\"y_mm\":{},\"radius_mm\":{},\"drill_mm\":{},\"from_layer\":{},\"to_layer\":{},\"fixed\":{}}}",
                it.id,
                it.net_no,
                fmt_f64(x),
                fmt_f64(y),
                fmt_f64(to_mm(board, rad as f64)),
                fmt_f64(to_mm(board, drill as f64)),
                from_layer,
                to_layer,
                it.fixed.is_fixed()
            );
        }
    }
    out.push_str("],");

    // Zones
    out.push_str("\"zones\":[");
    for (zi, z) in board.pour.zones.iter().enumerate() {
        if zi > 0 {
            out.push(',');
        }
        let _ = write!(
            out,
            "{{\"net_id\":{},\"layer\":{},\"solid_fill\":{},\"pts\":[",
            z.net_no, z.layer, z.solid_fill
        );
        for (pi, p) in z.outline.iter().enumerate() {
            if pi > 0 {
                out.push(',');
            }
            let (x, y) = pt_mm(board, *p);
            push_pt(&mut out, x, y);
        }
        out.push_str("]}");
    }
    out.push_str("],");

    // Keepouts
    out.push_str("\"keepouts\":[");
    first = true;
    for it in &board.items {
        if !it.alive {
            continue;
        }
        if let ItemKind::ObstacleArea {
            layer,
            shape,
            is_via_keepout,
            is_trace_keepout,
            is_pour_keepout,
        } = &it.kind
        {
            if !first {
                out.push(',');
            }
            first = false;
            let _ = write!(
                out,
                "{{\"id\":{},\"layer\":{},\"via_keepout\":{},\"trace_keepout\":{},\"pour_keepout\":{},\"pts\":[",
                it.id, layer, is_via_keepout, is_trace_keepout, is_pour_keepout
            );
            for (pi, p) in oct_corners(shape).iter().enumerate() {
                if pi > 0 {
                    out.push(',');
                }
                let (x, y) = pt_mm(board, *p);
                push_pt(&mut out, x, y);
            }
            out.push_str("]}");
        }
    }
    out.push_str("],");

    // Ratsnest airwires
    out.push_str("\"ratsnest\":[");
    for (wi, w) in ratsnest.iter().enumerate() {
        if wi > 0 {
            out.push(',');
        }
        let (x1, y1) = pt_mm(board, w.from);
        let (x2, y2) = pt_mm(board, w.to);
        let _ = write!(out, "{{\"net_id\":{},\"from\":", w.net_id);
        push_pt(&mut out, x1, y1);
        out.push_str(",\"to\":");
        push_pt(&mut out, x2, y2);
        let _ = write!(out, ",\"length_mm\":{}}}", fmt_f64(w.length_mm));
    }
    out.push_str("]}");
    out
}

pub fn write_inspect_json(board: &Board, input_format: &str, out_path: &Path) -> Result<(), String> {
    let json = build_inspect_json(board, input_format);
    fs::write(out_path, json).map_err(|e| format!("failed to write inspect JSON {}: {e}", out_path.display()))
}
