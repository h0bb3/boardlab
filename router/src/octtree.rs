// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).

//! 64-byte cache-line-aligned SSE2 SIMD OctTree directly ported from t611 native core
//! (zero JNI/FFI, pure Rust API). Includes:
//! - 2-level per-layer spatial grid (48x48 fine + 12x12 coarse + large) for O(1) overlaps()
//! - Per-layer tight octagon bounds + path-compressed layer_target skip pointers for complete_shape()
//! - Optional local-first spatial-grid-ring complete_shape_fast()

#[cfg(target_arch = "x86_64")]
use std::arch::x86_64::*;

use std::collections::HashMap;
use crate::geom::{IntOctagon, CRIT_INT};

const EMPTY_OCT: [i32; 8] = [
    CRIT_INT, CRIT_INT, -CRIT_INT, -CRIT_INT, CRIT_INT, -CRIT_INT, CRIT_INT, -CRIT_INT,
];

const GRID_DIM: usize = 48;
const GRID_CELLS: usize = GRID_DIM * GRID_DIM;
const COARSE_DIV: usize = 4;
const COARSE_DIM: usize = GRID_DIM / COARSE_DIV; // 12
const COARSE_CELLS: usize = COARSE_DIM * COARSE_DIM; // 144
const MAX_LEAF_CELLS: usize = 16;
const MAX_COARSE_CELLS: usize = 24;
const MAX_PER_LAYER_BOUNDS: usize = 16;
const UNINIT_MIN: [i32; 4] = [i32::MAX; 4];
const UNINIT_MAX: [i32; 4] = [i32::MIN; 4];

#[repr(C, align(64))]
#[derive(Clone, Copy)]
struct Node {
    mins: [i32; 4],      // lx, ly, ulx, llx (16B)
    maxs: [i32; 4],      // rx, uy, lrx, urx (16B)
    layer_mask: u64,     // bitmask of layers in subtree (8B)
    first_child: i32,    // >= 0 for InnerNode, -1 for Leaf (4B)
    second_child: i32,   // InnerNode: right child; Leaf: leaf_id (4B)
    parent: i32,         // parent node idx, -1 for root (4B)
    obstacle_mode: i32,  // Leaf: 0=always, -1=never, >0=single net_no, -2=dynamic (4B)
    obj_id: i32,         // Leaf: unique object identity id (4B)
    leaf_layer: i16,     // Leaf: layer index (2B)
    flags: u16,          // bit 0: is_free_space_room, bit 1: in_large, bit 2: in_coarse (2B)
}

const _: () = assert!(std::mem::size_of::<Node>() == 64);

#[inline(always)]
fn oct_to_minmax(o: &[i32; 8]) -> ([i32; 4], [i32; 4]) {
    ([o[0], o[1], o[4], o[6]], [o[2], o[3], o[5], o[7]])
}

#[inline(always)]
fn minmax_to_oct(mins: [i32; 4], maxs: [i32; 4]) -> [i32; 8] {
    [
        mins[0], mins[1], maxs[0], maxs[1], mins[2], maxs[2], mins[3], maxs[3],
    ]
}

// NOTE: plain SSE2 only (the x86_64 baseline). The SSE4.1 `_mm_max_epi32`/`_mm_min_epi32`
// intrinsics cannot be inlined into code built for the baseline target, so they became real
// function calls in the hottest loops. The lane-wise identities used below are exact:
//   max(a,b) <= min(c,d)  <=>  a<=c && a<=d && b<=c && b<=d
#[inline(always)]
fn oct_intersects_mm(a_min: &[i32; 4], a_max: &[i32; 4], b_min: &[i32; 4], b_max: &[i32; 4]) -> bool {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        let amn = _mm_loadu_si128(a_min.as_ptr() as *const __m128i);
        let amx = _mm_loadu_si128(a_max.as_ptr() as *const __m128i);
        let bmn = _mm_loadu_si128(b_min.as_ptr() as *const __m128i);
        let bmx = _mm_loadu_si128(b_max.as_ptr() as *const __m128i);
        let gt = _mm_or_si128(
            _mm_or_si128(_mm_cmpgt_epi32(amn, amx), _mm_cmpgt_epi32(amn, bmx)),
            _mm_or_si128(_mm_cmpgt_epi32(bmn, amx), _mm_cmpgt_epi32(bmn, bmx)),
        );
        _mm_movemask_epi8(gt) == 0
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        a_min[0].max(b_min[0]) <= a_max[0].min(b_max[0])
            && a_min[1].max(b_min[1]) <= a_max[1].min(b_max[1])
            && a_min[2].max(b_min[2]) <= a_max[2].min(b_max[2])
            && a_min[3].max(b_min[3]) <= a_max[3].min(b_max[3])
    }
}

#[inline(always)]
fn oct_overlaps_mm(a_min: &[i32; 4], a_max: &[i32; 4], b_min: &[i32; 4], b_max: &[i32; 4]) -> bool {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        let amn = _mm_loadu_si128(a_min.as_ptr() as *const __m128i);
        let amx = _mm_loadu_si128(a_max.as_ptr() as *const __m128i);
        let bmn = _mm_loadu_si128(b_min.as_ptr() as *const __m128i);
        let bmx = _mm_loadu_si128(b_max.as_ptr() as *const __m128i);
        let lt = _mm_and_si128(
            _mm_and_si128(_mm_cmpgt_epi32(amx, amn), _mm_cmpgt_epi32(bmx, amn)),
            _mm_and_si128(_mm_cmpgt_epi32(amx, bmn), _mm_cmpgt_epi32(bmx, bmn)),
        );
        _mm_movemask_epi8(lt) == 0xFFFF
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        a_min[0].max(b_min[0]) < a_max[0].min(b_max[0])
            && a_min[1].max(b_min[1]) < a_max[1].min(b_max[1])
            && a_min[2].max(b_min[2]) < a_max[2].min(b_max[2])
            && a_min[3].max(b_min[3]) < a_max[3].min(b_max[3])
    }
}

#[inline(always)]
fn oct_union_mm(a_min: &[i32; 4], a_max: &[i32; 4], b_min: &[i32; 4], b_max: &[i32; 4]) -> ([i32; 4], [i32; 4]) {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        let amn = _mm_loadu_si128(a_min.as_ptr() as *const __m128i);
        let bmn = _mm_loadu_si128(b_min.as_ptr() as *const __m128i);
        let amx = _mm_loadu_si128(a_max.as_ptr() as *const __m128i);
        let bmx = _mm_loadu_si128(b_max.as_ptr() as *const __m128i);
        // min(a,b) = a > b ? b : a ; max(a,b) = a > b ? a : b   (SSE2 select via mask)
        let m_min = _mm_cmpgt_epi32(amn, bmn);
        let vmin = _mm_or_si128(_mm_and_si128(m_min, bmn), _mm_andnot_si128(m_min, amn));
        let m_max = _mm_cmpgt_epi32(amx, bmx);
        let vmax = _mm_or_si128(_mm_and_si128(m_max, amx), _mm_andnot_si128(m_max, bmx));
        let mut rmin = [0i32; 4];
        let mut rmax = [0i32; 4];
        _mm_storeu_si128(rmin.as_mut_ptr() as *mut __m128i, vmin);
        _mm_storeu_si128(rmax.as_mut_ptr() as *mut __m128i, vmax);
        (rmin, rmax)
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        (
            [
                a_min[0].min(b_min[0]),
                a_min[1].min(b_min[1]),
                a_min[2].min(b_min[2]),
                a_min[3].min(b_min[3]),
            ],
            [
                a_max[0].max(b_max[0]),
                a_max[1].max(b_max[1]),
                a_max[2].max(b_max[2]),
                a_max[3].max(b_max[3]),
            ],
        )
    }
}

#[inline(always)]
fn oct_area_mm(mins: &[i32; 4], maxs: &[i32; 4]) -> f64 {
    let lx = mins[0];
    let ly = mins[1];
    let ulx = mins[2];
    let llx = mins[3];
    let rx = maxs[0];
    let uy = maxs[1];
    let lrx = maxs[2];
    let urx = maxs[3];
    let mut r = (llx - ly) as f64 * (ly - llx + lx) as f64;
    r += (lrx + ly) as f64 * (rx - lrx - ly) as f64;
    r += rx as f64 * (urx - 2 * rx - ly + uy + lrx) as f64;
    r += (urx - uy) as f64 * (uy - urx + rx) as f64;
    r += (ulx + uy) as f64 * (lx - ulx - uy) as f64;
    r += lx as f64 * (llx - 2 * lx - uy + ly + ulx) as f64;
    0.5 * r.abs()
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
fn oct_normalize(
    mut lx: i32,
    mut ly: i32,
    mut rx: i32,
    mut uy: i32,
    mut ulx: i32,
    mut lrx: i32,
    mut llx: i32,
    mut urx: i32,
) -> [i32; 8] {
    if lx > rx || ly > uy || llx > urx || ulx > lrx {
        return EMPTY_OCT;
    }
    let mut t = llx - uy;
    if lx < t { lx = t; }
    t = ulx + ly;
    if lx < t { lx = t; }
    t = urx - ly;
    if rx > t { rx = t; }
    t = lrx + uy;
    if rx > t { rx = t; }
    t = lx - lrx;
    if ly < t { ly = t; }
    t = llx - rx;
    if ly < t { ly = t; }
    t = urx - lx;
    if uy > t { uy = t; }
    t = rx - ulx;
    if uy > t { uy = t; }

    if llx - lx < ly { llx = lx + ly; }
    if rx - lrx < ly { lrx = rx - ly; }
    if urx - rx > uy { urx = uy + rx; }
    if lx - ulx > uy { ulx = lx - uy; }

    let diag_upper_y = (((urx as i64) - (ulx as i64) + 1) >> 1) as i32;
    if uy > diag_upper_y { uy = diag_upper_y; }
    let diag_lower_y = (((llx as i64) - (lrx as i64)) >> 1) as i32;
    if ly < diag_lower_y { ly = diag_lower_y; }
    let diag_right_x = (((urx as i64) + (lrx as i64) + 1) >> 1) as i32;
    if rx > diag_right_x { rx = diag_right_x; }
    let diag_left_x = (((llx as i64) + (ulx as i64)) >> 1) as i32;
    if lx < diag_left_x { lx = diag_left_x; }

    if lx > rx || ly > uy || llx > urx || ulx > lrx {
        return EMPTY_OCT;
    }
    [lx, ly, rx, uy, ulx, lrx, llx, urx]
}

#[inline(always)]
fn oct_is_empty(o: &[i32; 8]) -> bool {
    o[0] > o[2] || o[1] > o[3] || o[6] > o[7] || o[4] > o[5]
}

#[inline(always)]
fn oct_dimension(o: &[i32; 8]) -> i32 {
    if oct_is_empty(o) {
        return -1;
    }
    if o[2] > o[0] && o[3] > o[1] && o[5] > o[4] && o[7] > o[6] {
        2
    } else if o[2] == o[0] && o[3] == o[1] {
        0
    } else {
        1
    }
}

#[inline(always)]
fn oct_contains(outer: &[i32; 8], inner: &[i32; 8]) -> bool {
    inner[0] >= outer[0]
        && inner[1] >= outer[1]
        && inner[2] <= outer[2]
        && inner[3] <= outer[3]
        && inner[6] >= outer[6]
        && inner[4] >= outer[4]
        && inner[5] <= outer[5]
        && inner[7] <= outer[7]
}

#[inline(always)]
fn oct_intersection(a: &[i32; 8], b: &[i32; 8]) -> [i32; 8] {
    oct_normalize(
        a[0].max(b[0]),
        a[1].max(b[1]),
        a[2].min(b[2]),
        a[3].min(b[3]),
        a[4].max(b[4]),
        a[5].min(b[5]),
        a[6].max(b[6]),
        a[7].min(b[7]),
    )
}

#[inline(always)]
fn obstacle_segment_touches_inside(o: &[i32; 8], line_no: i32, r: &[i32; 8]) -> bool {
    let (olx, oly, orx, ouy, oulx, olrx, ollx, ourx) =
        (o[0], o[1], o[2], o[3], o[4], o[5], o[6], o[7]);
    let (rlx, rly, rrx, ruy, rulx, rlrx, rllx, rurx) =
        (r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7]);
    match line_no {
        0 => {
            let p0x = ollx - oly;
            if !(rly < oly && p0x - oly < rlrx && p0x < rrx && ollx < rurx && oly < ruy) {
                return false;
            }
            let p1x = olrx + oly;
            rulx < olrx && rlx < p1x && rllx < p1x + oly
        }
        1 => {
            let p0x = olrx + oly;
            if !(olrx < rlrx && p0x < rrx && p0x + oly < rurx && oly < ruy && rulx < olrx) {
                return false;
            }
            let p1y = orx - olrx;
            rlx < orx && rllx < orx + p1y && rly < p1y
        }
        2 => {
            let p0y = orx - olrx;
            if !(orx < rrx && orx + p0y < rurx && p0y < ruy && rulx < olrx && rlx < orx) {
                return false;
            }
            let p1y = ourx - orx;
            rllx < ourx && rly < p1y && orx - p1y < rlrx
        }
        3 => {
            let p0y = ourx - orx;
            if !(ourx < rurx && p0y < ruy && rulx < orx - p0y && rlx < orx && rllx < ourx) {
                return false;
            }
            let p1x = ourx - ouy;
            rly < ouy && p1x - ouy < rlrx && p1x < rrx
        }
        4 => {
            let p0x = ourx - ouy;
            if !(ouy < ruy && rulx < p0x - ouy && rlx < p0x && rllx < ourx && rly < ouy) {
                return false;
            }
            let p1x = oulx + ouy;
            oulx < rlrx && p1x < rrx && p1x + ouy < rurx
        }
        5 => {
            let p0x = oulx + ouy;
            if !(rulx < oulx && rlx < p0x && rllx < p0x + ouy && rly < ouy && oulx < rlrx) {
                return false;
            }
            let p1y = olx - oulx;
            olx < rrx && olx + p1y < rurx && p1y < ruy
        }
        6 => {
            let p0y = olx - oulx;
            if !(rlx < olx && rllx < olx + p0y && rly < p0y && oulx < rlrx && olx < rrx) {
                return false;
            }
            let p1y = ollx - olx;
            ollx < rurx && p1y < ruy && rulx < olx - p1y
        }
        7 => {
            let p0y = ollx - olx;
            if !(rllx < ollx && rly < p0y && olx - p0y < rlrx && olx < rrx && ollx < rurx) {
                return false;
            }
            let p1x = ollx - oly;
            oly < ruy && rulx < p1x - oly && rlx < p1x
        }
        _ => false,
    }
}

#[inline(always)]
fn signed_line_distance(o: &[i32; 8], line_no: i32, c: &[i32; 8]) -> f64 {
    match line_no {
        0 => (o[1] - c[3]) as f64,
        2 => (c[0] - o[2]) as f64,
        4 => (c[1] - o[3]) as f64,
        6 => (o[0] - c[2]) as f64,
        1 => 0.5 * (c[4] - o[5]) as f64,
        3 => 0.5 * (c[6] - o[7]) as f64,
        5 => 0.5 * (o[4] - c[5]) as f64,
        7 => 0.5 * (o[6] - c[7]) as f64,
        _ => 0.0,
    }
}

#[inline(always)]
fn calc_outside_restrained(o: &[i32; 8], line_no: i32, r: &[i32; 8]) -> [i32; 8] {
    let mut n = *r;
    match line_no {
        0 => n[3] = o[1],
        2 => n[0] = o[2],
        4 => n[1] = o[3],
        6 => n[2] = o[0],
        1 => n[4] = o[5],
        3 => n[6] = o[7],
        5 => n[5] = o[4],
        7 => n[7] = o[6],
        _ => {}
    }
    oct_normalize(n[0], n[1], n[2], n[3], n[4], n[5], n[6], n[7])
}

#[inline(always)]
fn calc_inside_restrained(o: &[i32; 8], line_no: i32, r: &[i32; 8]) -> [i32; 8] {
    let mut n = *r;
    match line_no {
        0 => n[1] = o[1],
        2 => n[2] = o[2],
        4 => n[3] = o[3],
        6 => n[0] = o[0],
        1 => n[5] = o[5],
        3 => n[7] = o[7],
        5 => n[4] = o[4],
        7 => n[6] = o[6],
        _ => {}
    }
    oct_normalize(n[0], n[1], n[2], n[3], n[4], n[5], n[6], n[7])
}

#[inline(always)]
fn contained_collinear_with_border_line(o: &[i32; 8], line_no: i32, c: &[i32; 8]) -> bool {
    let (clx, cly, crx, cuy, culx, clrx, cllx, curx) =
        (c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]);
    let corners: [(i32, i32); 8] = [
        (cllx - cly, cly),
        (clrx + cly, cly),
        (crx, crx - clrx),
        (crx, curx - crx),
        (curx - cuy, cuy),
        (culx + cuy, cuy),
        (clx, clx - culx),
        (clx, cllx - clx),
    ];
    let mut has_pos = false;
    let mut has_neg = false;
    for &(px, py) in &corners {
        let d: i64 = match line_no {
            0 => (o[1] as i64) - (py as i64),
            2 => (px as i64) - (o[2] as i64),
            4 => (py as i64) - (o[3] as i64),
            6 => (o[0] as i64) - (px as i64),
            1 => (px as i64) - (py as i64) - (o[5] as i64),
            3 => (px as i64) + (py as i64) - (o[7] as i64),
            5 => (o[4] as i64) + (py as i64) - (px as i64),
            7 => (o[6] as i64) - (px as i64) - (py as i64),
            _ => 0,
        };
        if d > 0 {
            has_pos = true;
        } else if d < 0 {
            has_neg = true;
        }
        if has_pos && has_neg {
            return true;
        }
    }
    false
}

fn restrain_shape_split(
    r: &[i32; 8],
    c: &[i32; 8],
    obs: &[i32; 8],
    out: &mut Vec<([i32; 8], [i32; 8])>,
) {
    let mut curr_contained = *c;
    for line_no in 0..8 {
        if contained_collinear_with_border_line(obs, line_no, &curr_contained) {
            let new_contained = calc_outside_restrained(obs, line_no, &curr_contained);
            if !oct_is_empty(&new_contained) {
                let new_room = calc_outside_restrained(obs, line_no, r);
                if oct_dimension(&new_room) == 2 {
                    out.push((new_room, new_contained));
                }
            }
            curr_contained = calc_inside_restrained(obs, line_no, &curr_contained);
            if oct_is_empty(&curr_contained) {
                break;
            }
        }
    }
}

fn restrain_shape_into(
    r: &[i32; 8],
    c: &[i32; 8],
    obs: &[i32; 8],
    out: &mut Vec<([i32; 8], [i32; 8])>,
) {
    if oct_is_empty(c) {
        return;
    }
    let mut cut_dist = -1.0_f64;
    let mut line_best = -1;
    for line_no in 0..8 {
        let d = signed_line_distance(obs, line_no, c);
        if d > cut_dist && obstacle_segment_touches_inside(obs, line_no, r) {
            cut_dist = d;
            line_best = line_no;
        }
    }
    if cut_dist >= 0.0 {
        let new_r = calc_outside_restrained(obs, line_best, r);
        if oct_dimension(&new_r) == 2 {
            out.push((new_r, *c));
        }
        return;
    }
    restrain_shape_split(r, c, obs, out);
}

#[derive(Clone)]
struct DynamicNets {
    is_obstacle: bool,
    nets: Vec<i32>,
}

#[derive(Clone)]
pub struct OctTree {
    nodes: Vec<Node>,
    areas: Vec<f64>,
    free_list: Vec<i32>,
    root: i32,
    leaf_to_node: Vec<i32>,
    dynamic_map: HashMap<i32, DynamicNets>,
    per_layer_stride: usize,
    layer_mins: Vec<[i32; 4]>,
    layer_maxs: Vec<[i32; 4]>,
    layer_target: Vec<i32>,
    use_grid: bool,
    grid_min_x: i32,
    grid_min_y: i32,
    grid_cell_w: i32,
    grid_cell_h: i32,
    grid_layers: usize,
    grid_cells: Vec<Vec<i32>>,
    coarse_cells: Vec<Vec<i32>>,
    grid_large: Vec<Vec<i32>>,
    grid_unlayered: Vec<i32>,
    stamps: Vec<u32>,
    query_stamp: u32,
    dfs_stack: Vec<i32>,
    multi_buf_a: Vec<([i32; 8], [i32; 8])>,
    multi_buf_b: Vec<([i32; 8], [i32; 8])>,
    pub fast_complete: bool,
}

impl OctTree {
    pub fn new(
        min_x: i32,
        min_y: i32,
        max_x: i32,
        max_y: i32,
        layers: usize,
        with_layer_bounds: bool,
    ) -> Self {
        let use_grid = layers > 0 && max_x >= min_x && max_y >= min_y;
        let grid_layers = if use_grid { layers } else { 0 };
        let per_layer_stride = if with_layer_bounds && grid_layers > 0 && grid_layers <= MAX_PER_LAYER_BOUNDS {
            grid_layers
        } else {
            0
        };
        let w = ((max_x as i64) - (min_x as i64)).max(1);
        let h = ((max_y as i64) - (min_y as i64)).max(1);
        let grid_cell_w = ((w + GRID_DIM as i64 - 1) / GRID_DIM as i64).max(1) as i32;
        let grid_cell_h = ((h + GRID_DIM as i64 - 1) / GRID_DIM as i64).max(1) as i32;

        Self {
            nodes: Vec::with_capacity(256),
            areas: Vec::with_capacity(256),
            free_list: Vec::with_capacity(64),
            root: -1,
            leaf_to_node: Vec::with_capacity(256),
            dynamic_map: HashMap::new(),
            per_layer_stride,
            layer_mins: Vec::with_capacity(256 * per_layer_stride),
            layer_maxs: Vec::with_capacity(256 * per_layer_stride),
            layer_target: Vec::with_capacity(256 * per_layer_stride),
            use_grid,
            grid_min_x: min_x,
            grid_min_y: min_y,
            grid_cell_w,
            grid_cell_h,
            grid_layers,
            grid_cells: if use_grid { vec![Vec::new(); grid_layers * GRID_CELLS] } else { Vec::new() },
            coarse_cells: if use_grid { vec![Vec::new(); grid_layers * COARSE_CELLS] } else { Vec::new() },
            grid_large: if use_grid { vec![Vec::new(); grid_layers] } else { Vec::new() },
            grid_unlayered: Vec::new(),
            stamps: Vec::with_capacity(256),
            query_stamp: 0,
            dfs_stack: Vec::with_capacity(256),
            multi_buf_a: Vec::with_capacity(16),
            multi_buf_b: Vec::with_capacity(16),
            fast_complete: false,
        }
    }

    #[inline(always)]
    fn alloc_node(&mut self, node: Node, area: f64) -> i32 {
        let stride = self.per_layer_stride;
        if let Some(idx) = self.free_list.pop() {
            let u = idx as usize;
            self.nodes[u] = node;
            self.areas[u] = area;
            self.stamps[u] = 0;
            if !self.dynamic_map.is_empty() {
                self.dynamic_map.remove(&idx);
            }
            if stride > 0 {
                let off = u * stride;
                for l in 0..stride {
                    self.layer_mins[off + l] = UNINIT_MIN;
                    self.layer_maxs[off + l] = UNINIT_MAX;
                    self.layer_target[off + l] = -1;
                }
            }
            idx
        } else {
            let idx = self.nodes.len() as i32;
            self.nodes.push(node);
            self.areas.push(area);
            self.stamps.push(0);
            if stride > 0 {
                for _ in 0..stride {
                    self.layer_mins.push(UNINIT_MIN);
                    self.layer_maxs.push(UNINIT_MAX);
                    self.layer_target.push(-1);
                }
            }
            idx
        }
    }

    #[inline(always)]
    fn free_node(&mut self, idx: i32) {
        if !self.dynamic_map.is_empty() {
            self.dynamic_map.remove(&idx);
        }
        self.free_list.push(idx);
    }

    #[inline(always)]
    fn cell_x(&self, x: i32) -> usize {
        if x <= self.grid_min_x {
            return 0;
        }
        let cx = (((x as i64) - (self.grid_min_x as i64)) / (self.grid_cell_w as i64)) as usize;
        if cx >= GRID_DIM { GRID_DIM - 1 } else { cx }
    }

    #[inline(always)]
    fn cell_y(&self, y: i32) -> usize {
        if y <= self.grid_min_y {
            return 0;
        }
        let cy = (((y as i64) - (self.grid_min_y as i64)) / (self.grid_cell_h as i64)) as usize;
        if cy >= GRID_DIM { GRID_DIM - 1 } else { cy }
    }

    fn grid_insert(&mut self, node_idx: i32) {
        if !self.use_grid {
            return;
        }
        let n = self.nodes[node_idx as usize];
        let layer = n.leaf_layer as i32;
        if layer < 0 || (layer as usize) >= self.grid_layers {
            self.nodes[node_idx as usize].flags |= 2;
            self.grid_unlayered.push(node_idx);
            return;
        }
        let l = layer as usize;
        let cx0 = self.cell_x(n.mins[0]);
        let cx1 = self.cell_x(n.maxs[0]);
        let cy0 = self.cell_y(n.mins[1]);
        let cy1 = self.cell_y(n.maxs[1]);
        if (cx1 - cx0 + 1) * (cy1 - cy0 + 1) <= MAX_LEAF_CELLS {
            let base = l * GRID_CELLS;
            for cy in cy0..=cy1 {
                let row = base + cy * GRID_DIM;
                for cx in cx0..=cx1 {
                    self.grid_cells[row + cx].push(node_idx);
                }
            }
        } else {
            let ccx0 = cx0 / COARSE_DIV;
            let ccx1 = cx1 / COARSE_DIV;
            let ccy0 = cy0 / COARSE_DIV;
            let ccy1 = cy1 / COARSE_DIV;
            if (ccx1 - ccx0 + 1) * (ccy1 - ccy0 + 1) <= MAX_COARSE_CELLS {
                self.nodes[node_idx as usize].flags |= 4;
                let base = l * COARSE_CELLS;
                for ccy in ccy0..=ccy1 {
                    let row = base + ccy * COARSE_DIM;
                    for ccx in ccx0..=ccx1 {
                        self.coarse_cells[row + ccx].push(node_idx);
                    }
                }
            } else {
                self.nodes[node_idx as usize].flags |= 2;
                self.grid_large[l].push(node_idx);
            }
        }
    }

    #[inline(always)]
    fn swap_remove_val(vec: &mut Vec<i32>, val: i32) {
        for i in (0..vec.len()).rev() {
            if vec[i] == val {
                vec.swap_remove(i);
                return;
            }
        }
    }

    fn grid_remove(&mut self, node_idx: i32) {
        if !self.use_grid {
            return;
        }
        let n = self.nodes[node_idx as usize];
        let layer = n.leaf_layer as i32;
        if layer < 0 || (layer as usize) >= self.grid_layers {
            Self::swap_remove_val(&mut self.grid_unlayered, node_idx);
            return;
        }
        let l = layer as usize;
        if (n.flags & 2) != 0 {
            Self::swap_remove_val(&mut self.grid_large[l], node_idx);
            return;
        }
        let cx0 = self.cell_x(n.mins[0]);
        let cx1 = self.cell_x(n.maxs[0]);
        let cy0 = self.cell_y(n.mins[1]);
        let cy1 = self.cell_y(n.maxs[1]);
        if (n.flags & 4) != 0 {
            let ccx0 = cx0 / COARSE_DIV;
            let ccx1 = cx1 / COARSE_DIV;
            let ccy0 = cy0 / COARSE_DIV;
            let ccy1 = cy1 / COARSE_DIV;
            let base = l * COARSE_CELLS;
            for ccy in ccy0..=ccy1 {
                let row = base + ccy * COARSE_DIM;
                for ccx in ccx0..=ccx1 {
                    Self::swap_remove_val(&mut self.coarse_cells[row + ccx], node_idx);
                }
            }
            return;
        }
        let base = l * GRID_CELLS;
        for cy in cy0..=cy1 {
            let row = base + cy * GRID_DIM;
            for cx in cx0..=cx1 {
                Self::swap_remove_val(&mut self.grid_cells[row + cx], node_idx);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    #[inline]
    pub fn node_slots(&self) -> usize {
        self.nodes.len()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_leaf(
        &mut self,
        leaf_id: i32,
        oct: IntOctagon,
        layer: i32,
        obstacle_mode: i32,
        obj_id: i32,
        is_free_space_room: bool,
        dyn_is_obs: bool,
        dyn_nets: &[i32],
    ) {
        let arr = oct.to_arr();
        let (mins, maxs) = oct_to_minmax(&arr);
        let area = oct_area_mm(&mins, &maxs);
        let layer_mask = if (0..64).contains(&layer) {
            1u64 << (layer as u32)
        } else {
            u64::MAX
        };
        let leaf_node = Node {
            mins,
            maxs,
            layer_mask,
            first_child: -1,
            second_child: leaf_id,
            parent: -1,
            obstacle_mode,
            obj_id,
            leaf_layer: layer as i16,
            flags: if is_free_space_room { 1 } else { 0 },
        };
        let leaf_idx = self.alloc_node(leaf_node, area);
        let stride = self.per_layer_stride;
        let has_pl = stride > 0 && layer >= 0 && (layer as usize) < stride;
        let pl_l = if has_pl { layer as usize } else { 0 };
        if has_pl {
            let off = (leaf_idx as usize) * stride + pl_l;
            self.layer_mins[off] = mins;
            self.layer_maxs[off] = maxs;
            self.layer_target[off] = leaf_idx;
        }
        if obstacle_mode == -2 {
            self.dynamic_map.insert(
                leaf_idx,
                DynamicNets {
                    is_obstacle: dyn_is_obs,
                    nets: dyn_nets.to_vec(),
                },
            );
        }
        let lid = leaf_id as usize;
        if lid >= self.leaf_to_node.len() {
            self.leaf_to_node.resize(lid + 1, -1);
        }
        self.leaf_to_node[lid] = leaf_idx;

        if self.root < 0 {
            self.root = leaf_idx;
            self.grid_insert(leaf_idx);
            return;
        }

        let mut curr = self.root;
        while self.nodes[curr as usize].first_child >= 0 {
            let cu = curr as usize;
            let old_mask = self.nodes[cu].layer_mask;
            self.nodes[cu].layer_mask = old_mask | layer_mask;
            if has_pl {
                let off = cu * stride + pl_l;
                if (old_mask & layer_mask) == 0 {
                    self.layer_mins[off] = mins;
                    self.layer_maxs[off] = maxs;
                } else {
                    let (lm, lx) =
                        oct_union_mm(&mins, &maxs, &self.layer_mins[off], &self.layer_maxs[off]);
                    self.layer_mins[off] = lm;
                    self.layer_maxs[off] = lx;
                }
            }
            let (nmin, nmax) = oct_union_mm(&mins, &maxs, &self.nodes[cu].mins, &self.nodes[cu].maxs);
            if nmin != self.nodes[cu].mins || nmax != self.nodes[cu].maxs {
                self.nodes[cu].mins = nmin;
                self.nodes[cu].maxs = nmax;
                self.areas[cu] = oct_area_mm(&nmin, &nmax);
            }
            let c1 = self.nodes[cu].first_child as usize;
            let c2 = self.nodes[cu].second_child as usize;
            let (u1_min, u1_max) =
                oct_union_mm(&mins, &maxs, &self.nodes[c1].mins, &self.nodes[c1].maxs);
            let inc1 = oct_area_mm(&u1_min, &u1_max) - self.areas[c1];
            let (u2_min, u2_max) =
                oct_union_mm(&mins, &maxs, &self.nodes[c2].mins, &self.nodes[c2].maxs);
            let inc2 = oct_area_mm(&u2_min, &u2_max) - self.areas[c2];
            curr = if inc1 <= inc2 { c1 as i32 } else { c2 as i32 };
        }

        let leaf_to_replace = curr;
        let lru = leaf_to_replace as usize;
        let curr_parent = self.nodes[lru].parent;
        let (nb_min, nb_max) =
            oct_union_mm(&mins, &maxs, &self.nodes[lru].mins, &self.nodes[lru].maxs);
        let nb_area = oct_area_mm(&nb_min, &nb_max);
        let nb_mask = layer_mask | self.nodes[lru].layer_mask;

        let new_inner = Node {
            mins: nb_min,
            maxs: nb_max,
            layer_mask: nb_mask,
            first_child: leaf_to_replace,
            second_child: leaf_idx,
            parent: curr_parent,
            obstacle_mode: 0,
            obj_id: 0,
            leaf_layer: -1,
            flags: 0,
        };
        let new_idx = self.alloc_node(new_inner, nb_area);
        if stride > 0 {
            let new_off = (new_idx as usize) * stride;
            let lru_off = lru * stride;
            let lru_layer = self.nodes[lru].leaf_layer as i32;
            if lru_layer >= 0 && (lru_layer as usize) < stride {
                let ll = lru_layer as usize;
                self.layer_mins[new_off + ll] = self.layer_mins[lru_off + ll];
                self.layer_maxs[new_off + ll] = self.layer_maxs[lru_off + ll];
                self.layer_target[new_off + ll] = leaf_to_replace;
            }
            if has_pl {
                if lru_layer == layer {
                    let (lm, lx) = oct_union_mm(
                        &mins,
                        &maxs,
                        &self.layer_mins[new_off + pl_l],
                        &self.layer_maxs[new_off + pl_l],
                    );
                    self.layer_mins[new_off + pl_l] = lm;
                    self.layer_maxs[new_off + pl_l] = lx;
                    self.layer_target[new_off + pl_l] = new_idx;
                } else {
                    self.layer_mins[new_off + pl_l] = mins;
                    self.layer_maxs[new_off + pl_l] = maxs;
                    self.layer_target[new_off + pl_l] = leaf_idx;
                }
            }
        }

        if curr_parent >= 0 {
            let pu = curr_parent as usize;
            if self.nodes[pu].first_child == leaf_to_replace {
                self.nodes[pu].first_child = new_idx;
            } else {
                self.nodes[pu].second_child = new_idx;
            }
        }
        self.nodes[lru].parent = new_idx;
        self.nodes[leaf_idx as usize].parent = new_idx;
        if self.root == leaf_to_replace {
            self.root = new_idx;
        }
        if has_pl {
            let mut up = curr_parent;
            while up >= 0 {
                let uu = up as usize;
                let c1 = self.nodes[uu].first_child as usize;
                let c2 = self.nodes[uu].second_child as usize;
                let t1 = self.layer_target[c1 * stride + pl_l];
                let t2 = self.layer_target[c2 * stride + pl_l];
                let nt = if t1 >= 0 && t2 >= 0 {
                    up
                } else if t1 >= 0 {
                    t1
                } else {
                    t2
                };
                let off = uu * stride + pl_l;
                if self.layer_target[off] == nt {
                    break;
                }
                self.layer_target[off] = nt;
                up = self.nodes[uu].parent;
            }
        }
        self.grid_insert(leaf_idx);
    }

    pub fn remove_leaf(&mut self, leaf_id: i32) {
        let lid = leaf_id as usize;
        if lid >= self.leaf_to_node.len() {
            return;
        }
        let leaf_idx = self.leaf_to_node[lid];
        if leaf_idx < 0 {
            return;
        }
        let removed_layer = self.nodes[leaf_idx as usize].leaf_layer as i32;
        self.leaf_to_node[lid] = -1;
        self.grid_remove(leaf_idx);

        let parent = self.nodes[leaf_idx as usize].parent;
        self.free_node(leaf_idx);

        if parent < 0 {
            self.root = -1;
            return;
        }
        let pu = parent as usize;
        let other = if self.nodes[pu].second_child == leaf_idx {
            self.nodes[pu].first_child
        } else {
            self.nodes[pu].second_child
        };
        let grand_parent = self.nodes[pu].parent;
        self.nodes[other as usize].parent = grand_parent;
        if grand_parent < 0 {
            self.root = other;
        } else {
            let gpu = grand_parent as usize;
            if self.nodes[gpu].second_child == parent {
                self.nodes[gpu].second_child = other;
            } else {
                self.nodes[gpu].first_child = other;
            }
        }
        self.free_node(parent);

        let stride = self.per_layer_stride;
        let has_pl = stride > 0 && removed_layer >= 0 && (removed_layer as usize) < stride;
        let pl_l = if has_pl { removed_layer as usize } else { 0 };
        let pl_bit = if has_pl { 1u64 << (removed_layer as u32) } else { 0u64 };

        let mut curr = grand_parent;
        while curr >= 0 {
            let cu = curr as usize;
            let c1 = self.nodes[cu].first_child as usize;
            let c2 = self.nodes[cu].second_child as usize;
            let new_mask = self.nodes[c1].layer_mask | self.nodes[c2].layer_mask;
            let (nmin, nmax) = oct_union_mm(
                &self.nodes[c1].mins,
                &self.nodes[c1].maxs,
                &self.nodes[c2].mins,
                &self.nodes[c2].maxs,
            );
            let cur_min = self.nodes[cu].mins;
            let cur_max = self.nodes[cu].maxs;
            let bounds_unchanged = nmin[0] <= cur_min[0]
                && nmin[1] <= cur_min[1]
                && nmin[2] <= cur_min[2]
                && nmin[3] <= cur_min[3]
                && nmax[0] >= cur_max[0]
                && nmax[1] >= cur_max[1]
                && nmax[2] >= cur_max[2]
                && nmax[3] >= cur_max[3];

            let mut pl_changed = false;
            if has_pl {
                let c1_has = (self.nodes[c1].layer_mask & pl_bit) != 0;
                let c2_has = (self.nodes[c2].layer_mask & pl_bit) != 0;
                let (nlmin, nlmax) = match (c1_has, c2_has) {
                    (true, true) => oct_union_mm(
                        &self.layer_mins[c1 * stride + pl_l],
                        &self.layer_maxs[c1 * stride + pl_l],
                        &self.layer_mins[c2 * stride + pl_l],
                        &self.layer_maxs[c2 * stride + pl_l],
                    ),
                    (true, false) => (
                        self.layer_mins[c1 * stride + pl_l],
                        self.layer_maxs[c1 * stride + pl_l],
                    ),
                    (false, true) => (
                        self.layer_mins[c2 * stride + pl_l],
                        self.layer_maxs[c2 * stride + pl_l],
                    ),
                    (false, false) => (UNINIT_MIN, UNINIT_MAX),
                };
                let off = cu * stride + pl_l;
                if nlmin != self.layer_mins[off] || nlmax != self.layer_maxs[off] {
                    self.layer_mins[off] = nlmin;
                    self.layer_maxs[off] = nlmax;
                    pl_changed = true;
                }
                let t1 = self.layer_target[c1 * stride + pl_l];
                let t2 = self.layer_target[c2 * stride + pl_l];
                let nt = if t1 >= 0 && t2 >= 0 {
                    curr
                } else if t1 >= 0 {
                    t1
                } else {
                    t2
                };
                if nt != self.layer_target[off] {
                    self.layer_target[off] = nt;
                    pl_changed = true;
                }
            }

            if bounds_unchanged && !pl_changed && new_mask == self.nodes[cu].layer_mask {
                break;
            }
            self.nodes[cu].layer_mask = new_mask;
            if !bounds_unchanged {
                self.nodes[cu].mins = nmin;
                self.nodes[cu].maxs = nmax;
                self.areas[cu] = oct_area_mm(&nmin, &nmax);
            }
            curr = self.nodes[cu].parent;
        }
    }

    pub fn overlaps(&mut self, query: IntOctagon, layer: i32, out: &mut Vec<i32>) {
        out.clear();
        if self.root < 0 || query.is_empty() {
            return;
        }
        let arr = query.to_arr();
        let (qmin, qmax) = oct_to_minmax(&arr);

        if !self.use_grid {
            let layer_bit = if (0..64).contains(&layer) {
                1u64 << (layer as u32)
            } else {
                u64::MAX
            };
            self.dfs_stack.clear();
            self.dfs_stack.push(self.root);
            while let Some(idx) = self.dfs_stack.pop() {
                let n = &self.nodes[idx as usize];
                if layer >= 0 && (n.layer_mask & layer_bit) == 0 {
                    continue;
                }
                if !oct_intersects_mm(&qmin, &qmax, &n.mins, &n.maxs) {
                    continue;
                }
                if n.first_child < 0 {
                    if layer < 0 || n.leaf_layer as i32 == layer {
                        out.push(n.second_child);
                    }
                } else {
                    self.dfs_stack.push(n.first_child);
                    self.dfs_stack.push(n.second_child);
                }
            }
            return;
        }

        self.query_stamp = self.query_stamp.wrapping_add(1);
        if self.query_stamp == 0 {
            self.stamps.fill(0);
            self.query_stamp = 1;
        }
        let stamp = self.query_stamp;

        let cx0 = self.cell_x(qmin[0]);
        let cx1 = self.cell_x(qmax[0]);
        let cy0 = self.cell_y(qmin[1]);
        let cy1 = self.cell_y(qmax[1]);
        let ccx0 = cx0 / COARSE_DIV;
        let ccx1 = cx1 / COARSE_DIV;
        let ccy0 = cy0 / COARSE_DIV;
        let ccy1 = cy1 / COARSE_DIV;

        let (l_start, l_end) = if layer >= 0 {
            if (layer as usize) < self.grid_layers {
                (layer as usize, layer as usize + 1)
            } else {
                (0, 0)
            }
        } else {
            (0, self.grid_layers)
        };

        let nodes = &self.nodes;
        let stamps = &mut self.stamps;

        for l in l_start..l_end {
            for &nidx in &self.grid_large[l] {
                let n = &nodes[nidx as usize];
                if oct_intersects_mm(&qmin, &qmax, &n.mins, &n.maxs) {
                    out.push(n.second_child);
                }
            }
            let cbase = l * COARSE_CELLS;
            for ccy in ccy0..=ccy1 {
                let crow = cbase + ccy * COARSE_DIM;
                for ccx in ccx0..=ccx1 {
                    for &nidx in &self.coarse_cells[crow + ccx] {
                        let u = nidx as usize;
                        if stamps[u] == stamp {
                            continue;
                        }
                        stamps[u] = stamp;
                        let n = &nodes[u];
                        if oct_intersects_mm(&qmin, &qmax, &n.mins, &n.maxs) {
                            out.push(n.second_child);
                        }
                    }
                }
            }
            let base = l * GRID_CELLS;
            for cy in cy0..=cy1 {
                let row = base + cy * GRID_DIM;
                for cx in cx0..=cx1 {
                    for &nidx in &self.grid_cells[row + cx] {
                        let u = nidx as usize;
                        if stamps[u] == stamp {
                            continue;
                        }
                        stamps[u] = stamp;
                        let n = &nodes[u];
                        if oct_intersects_mm(&qmin, &qmax, &n.mins, &n.maxs) {
                            out.push(n.second_child);
                        }
                    }
                }
            }
        }
        if !self.grid_unlayered.is_empty() {
            for &nidx in &self.grid_unlayered {
                let n = &nodes[nidx as usize];
                if layer >= 0 && n.leaf_layer as i32 != layer {
                    continue;
                }
                if oct_intersects_mm(&qmin, &qmax, &n.mins, &n.maxs) {
                    out.push(n.second_child);
                }
            }
        }
    }

    #[inline(always)]
    fn is_dynamic_obstacle(&self, node_idx: usize, net_no: i32) -> bool {
        if let Some(d) = self.dynamic_map.get(&(node_idx as i32)) {
            if !d.is_obstacle {
                return false;
            }
            if net_no <= 0 {
                return true;
            }
            for &n in &d.nets {
                if n == net_no {
                    return false;
                }
            }
            true
        } else {
            true
        }
    }

    /// Exact 45-degree complete_shape: appends `(shape, contained)` pairs to `out`.
    #[allow(clippy::too_many_arguments)]
    pub fn complete_shape(
        &mut self,
        room_layer: i32,
        net_no: i32,
        ignore_obj_id: i32,
        start_shape: IntOctagon,
        contained_shape: IntOctagon,
        ignore_shape: Option<IntOctagon>,
        out: &mut Vec<(IntOctagon, IntOctagon)>,
    ) {
        out.clear();
        if self.root < 0 || start_shape.is_empty() {
            return;
        }
        let start_oct = start_shape.to_arr();
        let contained_oct = contained_shape.to_arr();
        let has_ignore_oct = ignore_shape.is_some();
        let ignore_oct = ignore_shape.map(|o| o.to_arr()).unwrap_or(EMPTY_OCT);

        let layer_bit = if (0..64).contains(&room_layer) {
            1u64 << (room_layer as u32)
        } else {
            u64::MAX
        };
        let stride = self.per_layer_stride;
        let use_pl = stride > 0 && room_layer >= 0 && (room_layer as usize) < stride;
        let pl_l = if use_pl { room_layer as usize } else { 0 };

        let (mut bmin, mut bmax) = oct_to_minmax(&start_oct);
        let mut r0 = start_oct;
        let (mut r0_min, mut r0_max) = (bmin, bmax);
        let mut multi = false;
        let mut empty = false;

        self.dfs_stack.clear();
        let mut cur_opt: Option<i32> = if use_pl {
            let start = self.layer_target[self.root as usize * stride + pl_l];
            if start < 0 {
                out.push((start_shape, contained_shape));
                return;
            }
            Some(start)
        } else {
            Some(self.root)
        };

        while let Some(idx) = cur_opt {
            let u = idx as usize;
            let n = &self.nodes[u];
            if !use_pl && (0..64).contains(&room_layer) && (n.layer_mask & layer_bit) == 0 {
                cur_opt = self.dfs_stack.pop();
                continue;
            }
            if n.first_child >= 0 {
                if use_pl {
                    let off = u * stride + pl_l;
                    if !oct_intersects_mm(&self.layer_mins[off], &self.layer_maxs[off], &bmin, &bmax)
                    {
                        cur_opt = self.dfs_stack.pop();
                        continue;
                    }
                    let t1 = self.layer_target[n.first_child as usize * stride + pl_l];
                    let t2 = self.layer_target[n.second_child as usize * stride + pl_l];
                    let t1_off = (t1 as usize) * stride + pl_l;
                    if oct_intersects_mm(
                        &self.layer_mins[t1_off],
                        &self.layer_maxs[t1_off],
                        &bmin,
                        &bmax,
                    ) {
                        self.dfs_stack.push(t1);
                    }
                    cur_opt = Some(t2);
                } else {
                    if !oct_intersects_mm(&n.mins, &n.maxs, &bmin, &bmax) {
                        cur_opt = self.dfs_stack.pop();
                        continue;
                    }
                    self.dfs_stack.push(n.first_child);
                    cur_opt = Some(n.second_child);
                }
                continue;
            }
            // Leaf
            if !use_pl && n.leaf_layer as i32 != room_layer {
                cur_opt = self.dfs_stack.pop();
                continue;
            }
            if !oct_intersects_mm(&n.mins, &n.maxs, &bmin, &bmax) {
                cur_opt = self.dfs_stack.pop();
                continue;
            }
            if n.obj_id == ignore_obj_id && ignore_obj_id != 0 {
                cur_opt = self.dfs_stack.pop();
                continue;
            }
            let obs_mode = n.obstacle_mode;
            if obs_mode == -1 || (obs_mode > 0 && obs_mode == net_no) {
                cur_opt = self.dfs_stack.pop();
                continue;
            }
            let n_mins = n.mins;
            let n_maxs = n.maxs;
            let n_flags = n.flags;
            if obs_mode == -2 && !self.is_dynamic_obstacle(u, net_no) {
                cur_opt = self.dfs_stack.pop();
                continue;
            }

            if !multi {
                if !oct_overlaps_mm(&n_mins, &n_maxs, &r0_min, &r0_max) {
                    cur_opt = self.dfs_stack.pop();
                    continue;
                }
                let obs = minmax_to_oct(n_mins, n_maxs);
                if (n_flags & 1) != 0 && has_ignore_oct {
                    let inter = oct_intersection(&r0, &obs);
                    if oct_contains(&ignore_oct, &inter) {
                        if oct_contains(&ignore_oct, &r0) {
                            empty = true;
                            break;
                        }
                        cur_opt = self.dfs_stack.pop();
                        continue;
                    }
                }
                if oct_is_empty(&contained_oct) {
                    empty = true;
                    break;
                }
                let mut cut_dist = -1.0_f64;
                let mut line_best = -1;
                for line_no in 0..8 {
                    let d = signed_line_distance(&obs, line_no, &contained_oct);
                    if d > cut_dist && obstacle_segment_touches_inside(&obs, line_no, &r0) {
                        cut_dist = d;
                        line_best = line_no;
                    }
                }
                if cut_dist >= 0.0 {
                    r0 = calc_outside_restrained(&obs, line_best, &r0);
                    let (mn, mx) = oct_to_minmax(&r0);
                    r0_min = mn;
                    r0_max = mx;
                    bmin = mn;
                    bmax = mx;
                    cur_opt = self.dfs_stack.pop();
                    continue;
                }
                multi = true;
                self.multi_buf_a.clear();
                restrain_shape_split(&r0, &contained_oct, &obs, &mut self.multi_buf_a);
                if self.multi_buf_a.is_empty() {
                    empty = true;
                    break;
                }
                bmin = [i32::MAX; 4];
                bmax = [i32::MIN; 4];
                for (sh, _) in &self.multi_buf_a {
                    let (mn, mx) = oct_to_minmax(sh);
                    for k in 0..4 {
                        if mn[k] < bmin[k] { bmin[k] = mn[k]; }
                        if mx[k] > bmax[k] { bmax[k] = mx[k]; }
                    }
                }
            } else {
                let mut any_overlap = false;
                for (sh, _) in &self.multi_buf_a {
                    let (smn, smx) = oct_to_minmax(sh);
                    if oct_overlaps_mm(&n_mins, &n_maxs, &smn, &smx) {
                        any_overlap = true;
                        break;
                    }
                }
                if !any_overlap {
                    cur_opt = self.dfs_stack.pop();
                    continue;
                }
                let obs = minmax_to_oct(n_mins, n_maxs);
                self.multi_buf_b.clear();
                let mut nbmin = [i32::MAX; 4];
                let mut nbmax = [i32::MIN; 4];
                let is_fs = (n_flags & 1) != 0;
                for i in 0..self.multi_buf_a.len() {
                    let (sh, cont) = self.multi_buf_a[i];
                    let (smn, smx) = oct_to_minmax(&sh);
                    if oct_overlaps_mm(&n_mins, &n_maxs, &smn, &smx) {
                        if is_fs && has_ignore_oct {
                            let inter = oct_intersection(&sh, &obs);
                            if oct_contains(&ignore_oct, &inter) {
                                if !oct_contains(&ignore_oct, &sh) {
                                    self.multi_buf_b.push((sh, cont));
                                    for k in 0..4 {
                                        if smn[k] < nbmin[k] { nbmin[k] = smn[k]; }
                                        if smx[k] > nbmax[k] { nbmax[k] = smx[k]; }
                                    }
                                }
                                continue;
                            }
                        }
                        let before = self.multi_buf_b.len();
                        restrain_shape_into(&sh, &cont, &obs, &mut self.multi_buf_b);
                        for added in &self.multi_buf_b[before..] {
                            let (mn, mx) = oct_to_minmax(&added.0);
                            for k in 0..4 {
                                if mn[k] < nbmin[k] { nbmin[k] = mn[k]; }
                                if mx[k] > nbmax[k] { nbmax[k] = mx[k]; }
                            }
                        }
                    } else {
                        self.multi_buf_b.push((sh, cont));
                        for k in 0..4 {
                            if smn[k] < nbmin[k] { nbmin[k] = smn[k]; }
                            if smx[k] > nbmax[k] { nbmax[k] = smx[k]; }
                        }
                    }
                }
                std::mem::swap(&mut self.multi_buf_a, &mut self.multi_buf_b);
                if self.multi_buf_a.is_empty() {
                    empty = true;
                    break;
                }
                bmin = nbmin;
                bmax = nbmax;
            }
            cur_opt = self.dfs_stack.pop();
        }

        if empty {
            return;
        }
        if !multi {
            let s = IntOctagon::from_arr(r0);
            if s.dimension() == 2 {
                out.push((s, contained_shape));
            }
        } else {
            for &(sh, cont) in &self.multi_buf_a {
                let s = IntOctagon::from_arr(sh);
                if s.dimension() == 2 {
                    out.push((s, IntOctagon::from_arr(cont)));
                }
            }
        }
    }
}
