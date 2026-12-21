// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).

//! Exact 45-degree planar geometry ported from Freerouting 1.9.0
//! (IntPoint, FloatPoint, FloatLine, IntBox, IntOctagon, segment/capsule distance).

pub const CRIT_INT: i32 = 33_554_432;
pub const SQRT2: f64 = std::f64::consts::SQRT_2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct IntPoint {
    pub x: i32,
    pub y: i32,
}

impl IntPoint {
    #[inline(always)]
    pub const fn new(x: i32, y: i32) -> Self {
        Self { x, y }
    }

    #[inline(always)]
    pub fn to_float(self) -> FloatPoint {
        FloatPoint {
            x: self.x as f64,
            y: self.y as f64,
        }
    }

    #[inline(always)]
    pub fn dist_sq(self, o: Self) -> i64 {
        let dx = (self.x as i64) - (o.x as i64);
        let dy = (self.y as i64) - (o.y as i64);
        dx * dx + dy * dy
    }

    #[inline(always)]
    pub fn dist(self, o: Self) -> f64 {
        (self.dist_sq(o) as f64).sqrt()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct FloatPoint {
    pub x: f64,
    pub y: f64,
}

impl FloatPoint {
    #[inline(always)]
    pub const fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }

    #[inline(always)]
    pub fn round(self) -> IntPoint {
        IntPoint {
            x: self.x.round() as i32,
            y: self.y.round() as i32,
        }
    }

    #[inline(always)]
    pub fn middle(self, o: Self) -> Self {
        Self {
            x: 0.5 * (self.x + o.x),
            y: 0.5 * (self.y + o.y),
        }
    }

    #[inline(always)]
    pub fn dist_sq(self, o: Self) -> f64 {
        let dx = self.x - o.x;
        let dy = self.y - o.y;
        dx * dx + dy * dy
    }

    #[inline(always)]
    pub fn dist(self, o: Self) -> f64 {
        self.dist_sq(o).sqrt()
    }

    #[inline(always)]
    pub fn weighted_dist(self, o: Self, hw: f64, vw: f64) -> f64 {
        let dx = (self.x - o.x) * hw;
        let dy = (self.y - o.y) * vw;
        (dx * dx + dy * dy).sqrt()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct FloatLine {
    pub a: FloatPoint,
    pub b: FloatPoint,
}

impl FloatLine {
    #[inline(always)]
    pub const fn new(a: FloatPoint, b: FloatPoint) -> Self {
        Self { a, b }
    }

    #[inline(always)]
    pub fn middle(self) -> FloatPoint {
        self.a.middle(self.b)
    }

    #[inline(always)]
    pub fn length(self) -> f64 {
        self.a.dist(self.b)
    }

    pub fn shrink_segment(self, offset: f64) -> Self {
        let dx = self.b.x - self.a.x;
        let dy = self.b.y - self.a.y;
        let len = (dx * dx + dy * dy).sqrt();
        if len <= 2.0 * offset || len < 1e-9 {
            let m = self.middle();
            return Self::new(m, m);
        }
        let f = offset / len;
        Self::new(
            FloatPoint::new(self.a.x + dx * f, self.a.y + dy * f),
            FloatPoint::new(self.b.x - dx * f, self.b.y - dy * f),
        )
    }

    pub fn divide_into_sections(self, count: usize, out: &mut Vec<FloatLine>) {
        out.clear();
        if count <= 1 {
            out.push(self);
            return;
        }
        let inv = 1.0 / (count as f64);
        let dx = (self.b.x - self.a.x) * inv;
        let dy = (self.b.y - self.a.y) * inv;
        let mut prev = self.a;
        for i in 1..count {
            let cur = FloatPoint::new(self.a.x + dx * (i as f64), self.a.y + dy * (i as f64));
            out.push(FloatLine::new(prev, cur));
            prev = cur;
        }
        out.push(FloatLine::new(prev, self.b));
    }

    /// Nearest point on this line segment to p.
    #[inline(always)]
    pub fn nearest_point(self, p: FloatPoint) -> FloatPoint {
        let dx = self.b.x - self.a.x;
        let dy = self.b.y - self.a.y;
        let len2 = dx * dx + dy * dy;
        if len2 < 1e-12 {
            return self.a;
        }
        let t = (((p.x - self.a.x) * dx + (p.y - self.a.y) * dy) / len2).clamp(0.0, 1.0);
        FloatPoint::new(self.a.x + dx * t, self.a.y + dy * t)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IntBox {
    pub lx: i32,
    pub ly: i32,
    pub rx: i32,
    pub uy: i32,
}

impl IntBox {
    pub const EMPTY: Self = Self {
        lx: CRIT_INT,
        ly: CRIT_INT,
        rx: -CRIT_INT,
        uy: -CRIT_INT,
    };

    #[inline(always)]
    pub const fn new(lx: i32, ly: i32, rx: i32, uy: i32) -> Self {
        Self { lx, ly, rx, uy }
    }

    #[inline(always)]
    pub fn is_empty(self) -> bool {
        self.lx > self.rx || self.ly > self.uy
    }

    #[inline(always)]
    pub fn union(self, o: Self) -> Self {
        if self.is_empty() {
            return o;
        }
        if o.is_empty() {
            return self;
        }
        Self {
            lx: self.lx.min(o.lx),
            ly: self.ly.min(o.ly),
            rx: self.rx.max(o.rx),
            uy: self.uy.max(o.uy),
        }
    }

    #[inline(always)]
    pub fn intersects(self, o: Self) -> bool {
        !(self.rx < o.lx || o.rx < self.lx || self.uy < o.ly || o.uy < self.ly)
    }

    #[inline(always)]
    pub fn to_octagon(self) -> IntOctagon {
        if self.is_empty() {
            return IntOctagon::EMPTY;
        }
        IntOctagon {
            lx: self.lx,
            ly: self.ly,
            rx: self.rx,
            uy: self.uy,
            ulx: self.lx - self.uy,
            lrx: self.rx - self.ly,
            llx: self.lx + self.ly,
            urx: self.rx + self.uy,
        }
    }

    #[inline(always)]
    pub fn nearest_point_f(self, p: FloatPoint) -> FloatPoint {
        FloatPoint::new(
            p.x.clamp(self.lx as f64, self.rx as f64),
            p.y.clamp(self.ly as f64, self.uy as f64),
        )
    }
}

/// Freerouting 1.9.0 IntOctagon: 8 half-planes in 45-degree directions.
///   x >= lx, y >= ly, x <= rx, y <= uy,
///   x - y >= ulx, x - y <= lrx, x + y >= llx, x + y <= urx.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct IntOctagon {
    pub lx: i32,
    pub ly: i32,
    pub rx: i32,
    pub uy: i32,
    pub ulx: i32,
    pub lrx: i32,
    pub llx: i32,
    pub urx: i32,
}

impl IntOctagon {
    pub const EMPTY: Self = Self {
        lx: CRIT_INT,
        ly: CRIT_INT,
        rx: -CRIT_INT,
        uy: -CRIT_INT,
        ulx: CRIT_INT,
        lrx: -CRIT_INT,
        llx: CRIT_INT,
        urx: -CRIT_INT,
    };

    #[inline(always)]
    pub const fn from_arr(a: [i32; 8]) -> Self {
        Self {
            lx: a[0],
            ly: a[1],
            rx: a[2],
            uy: a[3],
            ulx: a[4],
            lrx: a[5],
            llx: a[6],
            urx: a[7],
        }
    }

    #[inline(always)]
    pub const fn to_arr(self) -> [i32; 8] {
        [
            self.lx, self.ly, self.rx, self.uy, self.ulx, self.lrx, self.llx, self.urx,
        ]
    }

    #[inline(always)]
    pub fn is_empty(self) -> bool {
        self.lx > self.rx || self.ly > self.uy || self.llx > self.urx || self.ulx > self.lrx
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    pub fn normalize(
        mut lx: i32,
        mut ly: i32,
        mut rx: i32,
        mut uy: i32,
        mut ulx: i32,
        mut lrx: i32,
        mut llx: i32,
        mut urx: i32,
    ) -> Self {
        if lx > rx || ly > uy || llx > urx || ulx > lrx {
            return Self::EMPTY;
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
            return Self::EMPTY;
        }
        Self { lx, ly, rx, uy, ulx, lrx, llx, urx }
    }

    #[inline(always)]
    pub fn from_point(p: IntPoint) -> Self {
        Self {
            lx: p.x,
            ly: p.y,
            rx: p.x,
            uy: p.y,
            ulx: p.x - p.y,
            lrx: p.x - p.y,
            llx: p.x + p.y,
            urx: p.x + p.y,
        }
    }

    #[inline(always)]
    pub fn from_circle(cx: i32, cy: i32, r: i32) -> Self {
        let diag = ((r as f64) * SQRT2).ceil() as i32;
        Self::normalize(
            cx - r,
            cy - r,
            cx + r,
            cy + r,
            cx - cy - diag,
            cx - cy + diag,
            cx + cy - diag,
            cx + cy + diag,
        )
    }

    #[inline(always)]
    pub fn from_points(pts: &[IntPoint]) -> Self {
        if pts.is_empty() {
            return Self::EMPTY;
        }
        let mut lx = i32::MAX;
        let mut ly = i32::MAX;
        let mut rx = i32::MIN;
        let mut uy = i32::MIN;
        let mut ulx = i32::MAX;
        let mut lrx = i32::MIN;
        let mut llx = i32::MAX;
        let mut urx = i32::MIN;
        for &p in pts {
            lx = lx.min(p.x);
            ly = ly.min(p.y);
            rx = rx.max(p.x);
            uy = uy.max(p.y);
            let d1 = p.x - p.y;
            let d2 = p.x + p.y;
            ulx = ulx.min(d1);
            lrx = lrx.max(d1);
            llx = llx.min(d2);
            urx = urx.max(d2);
        }
        Self::normalize(lx, ly, rx, uy, ulx, lrx, llx, urx)
    }

    /// `from_points` of the points moved by `origin`, without building the moved list.
    #[inline]
    pub fn from_points_shifted(pts: &[IntPoint], origin: IntPoint) -> Self {
        if pts.is_empty() {
            return Self::EMPTY;
        }
        let mut lx = i32::MAX;
        let mut ly = i32::MAX;
        let mut rx = i32::MIN;
        let mut uy = i32::MIN;
        let mut ulx = i32::MAX;
        let mut lrx = i32::MIN;
        let mut llx = i32::MAX;
        let mut urx = i32::MIN;
        for &q in pts {
            let p = IntPoint::new(origin.x + q.x, origin.y + q.y);
            lx = lx.min(p.x);
            ly = ly.min(p.y);
            rx = rx.max(p.x);
            uy = uy.max(p.y);
            let d1 = p.x - p.y;
            let d2 = p.x + p.y;
            ulx = ulx.min(d1);
            lrx = lrx.max(d1);
            llx = llx.min(d2);
            urx = urx.max(d2);
        }
        Self::normalize(lx, ly, rx, uy, ulx, lrx, llx, urx)
    }

    /// Bounding octagon of a trace segment (p0 -> p1) with half-width hw.
    #[inline(always)]
    pub fn from_segment(p0: IntPoint, p1: IntPoint, hw: i32) -> Self {
        let base = Self::from_points(&[p0, p1]);
        base.offset(hw as f64)
    }

    #[inline(always)]
    pub fn offset(self, dist: f64) -> Self {
        if self.is_empty() {
            return Self::EMPTY;
        }
        let w = dist.round() as i32;
        if w == 0 {
            return self;
        }
        let dw = (SQRT2 * dist).round() as i32;
        Self::normalize(
            self.lx - w,
            self.ly - w,
            self.rx + w,
            self.uy + w,
            self.ulx - dw,
            self.lrx + dw,
            self.llx - dw,
            self.urx + dw,
        )
    }

    /// Exact conservative enlargement (ceiling) for clearance checking.
    #[inline(always)]
    pub fn enlarge_ceil(self, dist: i32) -> Self {
        if self.is_empty() || dist == 0 {
            return self;
        }
        let dw = (SQRT2 * (dist as f64)).ceil() as i32;
        Self::normalize(
            self.lx - dist,
            self.ly - dist,
            self.rx + dist,
            self.uy + dist,
            self.ulx - dw,
            self.lrx + dw,
            self.llx - dw,
            self.urx + dw,
        )
    }

    #[inline(always)]
    pub fn shrink(self, dist: f64) -> Self {
        self.offset(-dist)
    }

    #[inline(always)]
    pub fn intersection(self, o: Self) -> Self {
        Self::normalize(
            self.lx.max(o.lx),
            self.ly.max(o.ly),
            self.rx.min(o.rx),
            self.uy.min(o.uy),
            self.ulx.max(o.ulx),
            self.lrx.min(o.lrx),
            self.llx.max(o.llx),
            self.urx.min(o.urx),
        )
    }

    #[inline(always)]
    pub fn union(self, o: Self) -> Self {
        if self.is_empty() {
            return o;
        }
        if o.is_empty() {
            return self;
        }
        Self {
            lx: self.lx.min(o.lx),
            ly: self.ly.min(o.ly),
            rx: self.rx.max(o.rx),
            uy: self.uy.max(o.uy),
            ulx: self.ulx.min(o.ulx),
            lrx: self.lrx.max(o.lrx),
            llx: self.llx.min(o.llx),
            urx: self.urx.max(o.urx),
        }
    }

    #[inline(always)]
    pub fn intersects(self, o: Self) -> bool {
        self.lx.max(o.lx) <= self.rx.min(o.rx)
            && self.ly.max(o.ly) <= self.uy.min(o.uy)
            && self.ulx.max(o.ulx) <= self.lrx.min(o.lrx)
            && self.llx.max(o.llx) <= self.urx.min(o.urx)
    }

    #[inline(always)]
    pub fn overlaps(self, o: Self) -> bool {
        self.lx.max(o.lx) < self.rx.min(o.rx)
            && self.ly.max(o.ly) < self.uy.min(o.uy)
            && self.ulx.max(o.ulx) < self.lrx.min(o.lrx)
            && self.llx.max(o.llx) < self.urx.min(o.urx)
    }

    #[inline(always)]
    pub fn contains_oct(self, inner: Self) -> bool {
        inner.lx >= self.lx
            && inner.ly >= self.ly
            && inner.rx <= self.rx
            && inner.uy <= self.uy
            && inner.ulx >= self.ulx
            && inner.lrx <= self.lrx
            && inner.llx >= self.llx
            && inner.urx <= self.urx
    }

    #[inline(always)]
    pub fn contains_point(self, p: IntPoint) -> bool {
        if self.is_empty() {
            return false;
        }
        if p.x < self.lx || p.y < self.ly || p.x > self.rx || p.y > self.uy {
            return false;
        }
        let d1 = (p.x as i64) - (p.y as i64);
        let d2 = (p.x as i64) + (p.y as i64);
        d1 >= self.ulx as i64
            && d1 <= self.lrx as i64
            && d2 >= self.llx as i64
            && d2 <= self.urx as i64
    }

    #[inline(always)]
    pub fn contains_inside_point(self, p: IntPoint) -> bool {
        if self.is_empty() {
            return false;
        }
        if p.x <= self.lx || p.y <= self.ly || p.x >= self.rx || p.y >= self.uy {
            return false;
        }
        let d1 = (p.x as i64) - (p.y as i64);
        let d2 = (p.x as i64) + (p.y as i64);
        d1 > self.ulx as i64
            && d1 < self.lrx as i64
            && d2 > self.llx as i64
            && d2 < self.urx as i64
    }

    #[inline(always)]
    pub fn contains_float(self, p: FloatPoint) -> bool {
        if self.is_empty() {
            return false;
        }
        if p.x < self.lx as f64 || p.y < self.ly as f64 || p.x > self.rx as f64 || p.y > self.uy as f64 {
            return false;
        }
        let d1 = p.x - p.y;
        let d2 = p.x + p.y;
        d1 >= self.ulx as f64 && d1 <= self.lrx as f64 && d2 >= self.llx as f64 && d2 <= self.urx as f64
    }

    #[inline(always)]
    pub fn dimension(self) -> i32 {
        if self.is_empty() {
            return -1;
        }
        if self.rx > self.lx && self.uy > self.ly && self.lrx > self.ulx && self.urx > self.llx {
            2
        } else if self.rx == self.lx && self.uy == self.ly {
            0
        } else {
            1
        }
    }

    #[inline(always)]
    pub fn bounding_box(self) -> IntBox {
        if self.is_empty() {
            IntBox::EMPTY
        } else {
            IntBox::new(self.lx, self.ly, self.rx, self.uy)
        }
    }

    #[inline(always)]
    pub fn center(self) -> IntPoint {
        if self.is_empty() {
            return IntPoint::new(0, 0);
        }
        let cx = ((self.lx as i64) + (self.rx as i64)) / 2;
        let cy = ((self.ly as i64) + (self.uy as i64)) / 2;
        let p = FloatPoint::new(cx as f64, cy as f64);
        self.nearest_point_approx(p).round()
    }

    #[inline(always)]
    pub fn min_width(self) -> f64 {
        let w1 = (self.rx - self.lx).min(self.uy - self.ly) as f64;
        let w2 = (self.urx - self.llx).min(self.lrx - self.ulx) as f64;
        w1.min(w2 / SQRT2)
    }

    #[inline(always)]
    pub fn max_width(self) -> f64 {
        let w1 = (self.rx - self.lx).max(self.uy - self.ly) as f64;
        let w2 = (self.urx - self.llx).max(self.lrx - self.ulx) as f64;
        w1.max(w2 / SQRT2)
    }

    #[inline(always)]
    pub fn area(self) -> f64 {
        if self.is_empty() {
            return 0.0;
        }
        let mut r = (self.llx - self.ly) as f64 * (self.ly - self.llx + self.lx) as f64;
        r += (self.lrx + self.ly) as f64 * (self.rx - self.lrx - self.ly) as f64;
        r += self.rx as f64 * (self.urx - 2 * self.rx - self.ly + self.uy + self.lrx) as f64;
        r += (self.urx - self.uy) as f64 * (self.uy - self.urx + self.rx) as f64;
        r += (self.ulx + self.uy) as f64 * (self.lx - self.ulx - self.uy) as f64;
        r += self.lx as f64 * (self.llx - 2 * self.lx - self.uy + self.ly + self.ulx) as f64;
        0.5 * r.abs()
    }

    #[inline(always)]
    pub fn corner(self, i: usize) -> IntPoint {
        match i & 7 {
            0 => IntPoint::new(self.llx - self.ly, self.ly),
            1 => IntPoint::new(self.lrx + self.ly, self.ly),
            2 => IntPoint::new(self.rx, self.rx - self.lrx),
            3 => IntPoint::new(self.rx, self.urx - self.rx),
            4 => IntPoint::new(self.urx - self.uy, self.uy),
            5 => IntPoint::new(self.ulx + self.uy, self.uy),
            6 => IntPoint::new(self.lx, self.lx - self.ulx),
            _ => IntPoint::new(self.lx, self.llx - self.lx),
        }
    }

    #[inline(always)]
    pub fn corner_x(self, i: usize) -> i32 {
        match i & 7 {
            0 => self.llx - self.ly,
            1 => self.lrx + self.ly,
            2 | 3 => self.rx,
            4 => self.urx - self.uy,
            5 => self.ulx + self.uy,
            _ => self.lx,
        }
    }

    #[inline(always)]
    pub fn corner_y(self, i: usize) -> i32 {
        match i & 7 {
            0 | 1 => self.ly,
            2 => self.rx - self.lrx,
            3 => self.urx - self.rx,
            4 | 5 => self.uy,
            6 => self.lx - self.ulx,
            _ => self.llx - self.lx,
        }
    }

    #[inline(always)]
    pub fn center_of_gravity(self) -> FloatPoint {
        let mut sx = 0.0;
        let mut sy = 0.0;
        let mut cnt = 0;
        let mut prev = self.corner(7);
        for i in 0..8 {
            let c = self.corner(i);
            if c != prev {
                sx += c.x as f64;
                sy += c.y as f64;
                cnt += 1;
                prev = c;
            }
        }
        if cnt == 0 {
            let c = self.corner(0);
            c.to_float()
        } else {
            FloatPoint::new(sx / (cnt as f64), sy / (cnt as f64))
        }
    }

    /// For a 1-dimensional octagon (an edge segment), returns its two endpoints.
    pub fn diagonal_corner_segment(self) -> FloatLine {
        if self.is_empty() {
            return FloatLine::new(FloatPoint::new(0.0, 0.0), FloatPoint::new(0.0, 0.0));
        }
        let mut best_a = self.corner(0);
        let mut best_b = best_a;
        let mut max_d2: i64 = -1;
        let corners = [
            self.corner(0),
            self.corner(1),
            self.corner(2),
            self.corner(3),
            self.corner(4),
            self.corner(5),
            self.corner(6),
            self.corner(7),
        ];
        for i in 0..8 {
            for j in (i + 1)..8 {
                let d2 = corners[i].dist_sq(corners[j]);
                if d2 > max_d2 {
                    max_d2 = d2;
                    best_a = corners[i];
                    best_b = corners[j];
                }
            }
        }
        FloatLine::new(best_a.to_float(), best_b.to_float())
    }

    /// Nearest point on or inside this octagon to p.
    pub fn nearest_point_approx(self, p: FloatPoint) -> FloatPoint {
        if self.contains_float(p) {
            return p;
        }
        let mut best = self.corner(0).to_float();
        let mut best_d2 = best.dist_sq(p);
        for i in 0..8 {
            let a = self.corner(i).to_float();
            let b = self.corner((i + 1) & 7).to_float();
            let q = FloatLine::new(a, b).nearest_point(p);
            let d2 = q.dist_sq(p);
            if d2 < best_d2 {
                best_d2 = d2;
                best = q;
            }
        }
        best
    }

    /// Returns the 2 nearest border points on distinct edges (matching IntOctagon.nearest_border_points_approx).
    pub fn second_nearest_border_dist(self, p: FloatPoint) -> f64 {
        let mut d0 = f64::MAX;
        let mut d1 = f64::MAX;
        for i in 0..8 {
            let c0 = self.corner(i);
            let c1 = self.corner((i + 1) & 7);
            if c0 == c1 {
                continue;
            }
            let q = FloatLine::new(c0.to_float(), c1.to_float()).nearest_point(p);
            let d2 = q.dist_sq(p);
            if d2 < d0 {
                d1 = d0;
                d0 = d2;
            } else if d2 < d1 {
                d1 = d2;
            }
        }
        if d1 < f64::MAX {
            d1.sqrt()
        } else {
            0.0
        }
    }
}

/// Exact squared distance from point p to segment a-b.
#[inline(always)]
pub fn point_seg_dist_sq(p: FloatPoint, a: FloatPoint, b: FloatPoint) -> f64 {
    let q = FloatLine::new(a, b).nearest_point(p);
    p.dist_sq(q)
}

/// Exact squared distance between two 2D line segments a1-a2 and b1-b2.
pub fn seg_seg_dist_sq(a1: FloatPoint, a2: FloatPoint, b1: FloatPoint, b2: FloatPoint) -> f64 {
    // Check proper intersection first
    let orient = |p: FloatPoint, q: FloatPoint, r: FloatPoint| -> f64 {
        (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)
    };
    let o1 = orient(a1, a2, b1);
    let o2 = orient(a1, a2, b2);
    let o3 = orient(b1, b2, a1);
    let o4 = orient(b1, b2, a2);
    if ((o1 > 0.0 && o2 < 0.0) || (o1 < 0.0 && o2 > 0.0))
        && ((o3 > 0.0 && o4 < 0.0) || (o3 < 0.0 && o4 > 0.0))
    {
        return 0.0;
    }
    let d1 = point_seg_dist_sq(a1, b1, b2);
    let d2 = point_seg_dist_sq(a2, b1, b2);
    let d3 = point_seg_dist_sq(b1, a1, a2);
    let d4 = point_seg_dist_sq(b2, a1, a2);
    d1.min(d2).min(d3).min(d4)
}

/// Exact squared distance from segment a-b to axis-aligned rectangle [lx..rx, ly..uy].
pub fn seg_rect_dist_sq(a: FloatPoint, b: FloatPoint, lx: f64, ly: f64, rx: f64, uy: f64) -> f64 {
    // Check if either endpoint inside rect
    if (a.x >= lx && a.x <= rx && a.y >= ly && a.y <= uy)
        || (b.x >= lx && b.x <= rx && b.y >= ly && b.y <= uy)
    {
        return 0.0;
    }
    let c0 = FloatPoint::new(lx, ly);
    let c1 = FloatPoint::new(rx, ly);
    let c2 = FloatPoint::new(rx, uy);
    let c3 = FloatPoint::new(lx, uy);
    seg_seg_dist_sq(a, b, c0, c1)
        .min(seg_seg_dist_sq(a, b, c1, c2))
        .min(seg_seg_dist_sq(a, b, c2, c3))
        .min(seg_seg_dist_sq(a, b, c3, c0))
}

/// Exact squared distance from segment a-b to convex octagon.
pub fn seg_oct_dist_sq(a: FloatPoint, b: FloatPoint, oct: IntOctagon) -> f64 {
    if oct.contains_float(a) || oct.contains_float(b) {
        return 0.0;
    }
    let mut best = f64::MAX;
    for i in 0..8 {
        let c0 = oct.corner(i);
        let c1 = oct.corner((i + 1) & 7);
        if c0 == c1 {
            continue;
        }
        let d2 = seg_seg_dist_sq(a, b, c0.to_float(), c1.to_float());
        if d2 == 0.0 {
            return 0.0;
        }
        if d2 < best {
            best = d2;
        }
    }
    if best == f64::MAX {
        point_seg_dist_sq(oct.corner(0).to_float(), a, b)
    } else {
        best
    }
}

/// Connect two points p0 -> p1 using a 45-degree 2-segment elbow (returns 0 or 1 intermediate point).
/// `diag_first`: if true, take the 45° diagonal leg first, then orthogonal; else orthogonal first.
pub fn elbow_45(p0: IntPoint, p1: IntPoint, diag_first: bool) -> Option<IntPoint> {
    let dx = p1.x - p0.x;
    let dy = p1.y - p0.y;
    let adx = dx.abs();
    let ady = dy.abs();
    if adx == 0 || ady == 0 || adx == ady {
        return None; // already horizontal, vertical, or exact 45°
    }
    let sx = dx.signum();
    let sy = dy.signum();
    let diag = adx.min(ady);
    if diag_first {
        Some(IntPoint::new(p0.x + sx * diag, p0.y + sy * diag))
    } else if adx > ady {
        Some(IntPoint::new(p1.x - sx * diag, p0.y))
    } else {
        Some(IntPoint::new(p0.x, p1.y - sy * diag))
    }
}

/// Exact integer projection of point `p` onto a polyline `pts` (exact 0-error on H/V/45° segments).
/// Returns `(projected_point, squared_distance_i64)`.
pub fn project_point_onto_polyline_45(p: IntPoint, pts: &[IntPoint]) -> Option<(IntPoint, i64)> {
    if pts.len() < 2 {
        return None;
    }
    let mut best: Option<(IntPoint, i64)> = None;
    for w in pts.windows(2) {
        let a = w[0];
        let b = w[1];
        let dx = (b.x - a.x) as i64;
        let dy = (b.y - a.y) as i64;
        let q = if dx == 0 && dy == 0 {
            a
        } else if dx == 0 {
            IntPoint::new(a.x, p.y.clamp(a.y.min(b.y), a.y.max(b.y)))
        } else if dy == 0 {
            IntPoint::new(p.x.clamp(a.x.min(b.x), a.x.max(b.x)), a.y)
        } else if dx.abs() == dy.abs() {
            let len = dx.abs();
            let sx = dx.signum();
            let sy = dy.signum();
            let num = (p.x - a.x) as i64 * sx + (p.y - a.y) as i64 * sy;
            let t = ((num + 1).div_euclid(2)).clamp(0, len);
            IntPoint::new(a.x + (t * sx) as i32, a.y + (t * sy) as i32)
        } else {
            let len2 = (dx * dx + dy * dy) as f64;
            let t = (((p.x - a.x) as f64 * dx as f64 + (p.y - a.y) as f64 * dy as f64) / len2)
                .clamp(0.0, 1.0);
            IntPoint::new(
                a.x + (t * dx as f64).round() as i32,
                a.y + (t * dy as f64).round() as i32,
            )
        };
        let ddx = (p.x - q.x) as i64;
        let ddy = (p.y - q.y) as i64;
        let d2 = ddx * ddx + ddy * ddy;
        if best.is_none_or(|(_, bd2)| d2 < bd2) {
            best = Some((q, d2));
        }
    }
    best
}
