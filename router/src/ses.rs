// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).

//! Specctra SES file writer (KiCad 6/9 & Freerouting 1.9.0 compatible).

use std::collections::BTreeMap;
use std::fmt::Write as FmtWrite;
use std::fs;
use std::path::Path;

use crate::board::{Board, FixedState, ItemKind, PadShape};
use crate::sexp::quote_atom;

pub fn write_ses(board: &Board, path: &Path) -> Result<(), String> {
    let text = format_ses(board);
    fs::write(path, text).map_err(|e| format!("Failed to write SES {}: {e}", path.display()))
}

pub fn format_ses(board: &Board) -> String {
    let mut out = String::with_capacity(64 * 1024);
    let res_int = board.resolution.round() as i64;
    let design_q = quote_atom(&board.design_name);

    let _ = writeln!(out, "(session {design_q}");
    let _ = writeln!(out, "  (base_design {design_q})");

    // Placement
    let _ = writeln!(out, "  (placement");
    let _ = writeln!(out, "    (resolution {} {res_int})", board.unit);
    let mut by_image: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (i, pl) in board.placements.iter().enumerate() {
        by_image.entry(pl.image_name.as_str()).or_default().push(i);
    }
    for (img, indices) in by_image {
        let _ = writeln!(out, "    (component {}", quote_atom(img));
        for idx in indices {
            let pl = &board.placements[idx];
            let rot = pl.rotation.round() as i32;
            let _ = writeln!(
                out,
                "      (place {} {} {} {} {})",
                quote_atom(&pl.ref_des),
                pl.x,
                pl.y,
                pl.side,
                rot
            );
        }
        let _ = writeln!(out, "    )");
    }
    let _ = writeln!(out, "  )");

    // was_is
    let _ = writeln!(out, "  (was_is");
    let _ = writeln!(out, "  )");

    // routes
    let _ = writeln!(out, "  (routes");
    let _ = writeln!(out, "    (resolution {} {res_int})", board.unit);
    let _ = writeln!(out, "    (parser");
    let _ = writeln!(out, "      (host_cad {})", quote_atom(&board.host_cad));
    let _ = writeln!(out, "      (host_version {})", quote_atom(&board.host_version));
    let _ = writeln!(out, "    )");

    // library_out (via padstacks)
    let _ = writeln!(out, "    (library_out");
    for &ps_idx in &board.via_padstack_indices {
        let ps = &board.padstacks[ps_idx];
        let _ = writeln!(out, "      (padstack {}", quote_atom(&ps.name));
        for (l, sh_opt) in ps.shapes.iter().enumerate() {
            let Some(sh) = sh_opt else { continue };
            let lname = quote_atom(&board.layers[l].name);
            match sh {
                PadShape::Circle { cx, cy, radius } => {
                    let diam = radius * 2;
                    if *cx == 0 && *cy == 0 {
                        let _ = writeln!(out, "        (shape (circle {lname} {diam}))");
                    } else {
                        let _ = writeln!(out, "        (shape (circle {lname} {diam} {cx} {cy}))");
                    }
                }
                PadShape::Rect { lx, ly, rx, uy } | PadShape::Oval { lx, ly, rx, uy, .. } => {
                    let _ = writeln!(out, "        (shape (rect {lname} {lx} {ly} {rx} {uy}))");
                }
                PadShape::Polygon { pts } => {
                    let _ = write!(out, "        (shape (polygon {lname} 0");
                    for p in pts {
                        let _ = write!(out, " {} {}", p.x, p.y);
                    }
                    let _ = writeln!(out, "))");
                }
                PadShape::Path { width, pts } => {
                    let _ = write!(out, "        (shape (path {lname} {width}");
                    for p in pts {
                        let _ = write!(out, " {} {}", p.x, p.y);
                    }
                    let _ = writeln!(out, "))");
                }
            }
        }
        if !ps.attach_allowed {
            let _ = writeln!(out, "        (attach off)");
        }
        let _ = writeln!(out, "      )");
    }
    let _ = writeln!(out, "    )");

    // network_out
    let _ = writeln!(out, "    (network_out");
    for net_no in 1..board.nets.len() {
        let net_items: Vec<usize> = board
            .items
            .iter()
            .filter(|it| {
                it.alive
                    && it.net_no == net_no as i32
                    && it.fixed != FixedState::SystemFixed
                    && matches!(it.kind, ItemKind::Trace { .. } | ItemKind::Via { .. })
            })
            .map(|it| it.id)
            .collect();
        if net_items.is_empty() {
            continue;
        }
        let _ = writeln!(out, "      (net {}", quote_atom(&board.nets[net_no].name));
        for id in net_items {
            let item = &board.items[id];
            match &item.kind {
                ItemKind::Trace {
                    layer,
                    half_width,
                    pts,
                } => {
                    if pts.len() < 2 {
                        continue;
                    }
                    let lname = quote_atom(&board.layers[*layer].name);
                    let width = half_width * 2;
                    let _ = writeln!(out, "        (wire");
                    let _ = writeln!(out, "          (path {lname} {width}");
                    let mut prev = None;
                    for &p in pts {
                        if prev != Some(p) {
                            let _ = writeln!(out, "            {} {}", p.x, p.y);
                            prev = Some(p);
                        }
                    }
                    let _ = writeln!(out, "          )");
                    if item.fixed == FixedState::UserFixed {
                        let _ = writeln!(out, "          (type protect)");
                    }
                    let _ = writeln!(out, "        )");
                }
                ItemKind::Via {
                    center,
                    padstack_idx,
                    ..
                } => {
                    let ps_name = quote_atom(&board.padstacks[*padstack_idx].name);
                    if item.fixed == FixedState::UserFixed {
                        let _ = writeln!(
                            out,
                            "        (via {ps_name} {} {}\n          (type protect)\n        )",
                            center.x, center.y
                        );
                    } else {
                        let _ = writeln!(out, "        (via {ps_name} {} {})", center.x, center.y);
                    }
                }
                _ => {}
            }
        }
        let _ = writeln!(out, "      )");
    }
    let _ = writeln!(out, "    )");

    let _ = writeln!(out, "  )");
    let _ = writeln!(out, ")");
    out
}
