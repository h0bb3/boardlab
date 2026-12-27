// SPDX-License-Identifier: GPL-3.0-only
// Which copper layers a pad or via leaves out because nothing connects there.
// Copyright (C) 2026 BoardLab contributors. Licensed under GPL-3.0-only.

//! KiCad can leave out the land of a plated hole on layers without a connection. The rules are
//! those of `FlashLayer` and `IsConnectedOnLayer` in KiCad 9: tracks, vias and pads count, and
//! pours only by the layers that KiCad saved at the last fill. Coordinates are millimetres with
//! Y up.

use std::collections::{HashMap, HashSet};

use crate::fabsrc::{Ink, Pt};
use crate::sexp::Sexp;

/// KiCad works in whole nanometres.
const SAME: f64 = 1e-7;

/// Copper that conducts, or the hole's wall on a layer where the land is conditional.
#[derive(Debug, Clone)]
pub struct Piece {
    pub layer: usize,
    pub ink: Vec<Ink>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Pad,
    /// Keeps its net whatever it touches.
    FreeVia,
    Via,
    Track,
}

#[derive(Debug, Clone)]
pub struct Conductor {
    pub kind: Kind,
    /// As in the file: a number, or a name from KiCad 10. Empty for none.
    pub net: String,
    pub pieces: Vec<Piece>,
    /// The first and last layer it joins. KiCad counts a contact on one of them for all.
    pub span: (usize, usize),
    pub rule: Rule,
    /// The lands of the conditional layers.
    pub lands: Vec<Piece>,
}

/// What a pad or via says about lands without a connection.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Rule {
    /// Layers with a conditional land. For connections, only the hole counts there.
    pub conditional: Vec<usize>,
    /// Those of them where a pour connected at KiCad's last fill, so the land stays.
    poured: Vec<usize>,
    /// From KiCad 10: no land on the layers between the ends, connected or not.
    ends_only: bool,
}

/// The net of a pad, via or track, empty for none.
pub fn net_of(node: &Sexp) -> String {
    let net = node.find_first("net").and_then(|n| n.as_list()?.get(1)?.as_atom()).unwrap_or("");
    if net == "0" { String::new() } else { net.to_string() }
}

impl Rule {
    /// `ends` are the outermost layers of the hole.
    pub fn read(node: &Sexp, layers: &[usize], ends: (usize, usize), names: &HashMap<&str, usize>) -> Self {
        let (mut remove, mut keep_ends, mut ends_only) = (false, false, false);
        // KiCad lets the last setting decide: keeping the ends implies removing the rest.
        for part in node.as_list().unwrap_or(&[]) {
            let yes = !matches!(part.as_list().and_then(|l| l.get(1)?.as_atom()), Some("no" | "false"));
            match part.head() {
                Some("remove_unused_layers") => (remove, keep_ends, ends_only) = (yes, false, false),
                Some("keep_end_layers") => (remove, keep_ends, ends_only) = (true, yes, false),
                Some("start_end_only") if yes => (remove, keep_ends, ends_only) = (true, true, true),
                _ => {}
            }
        }
        if !remove {
            return Self::default();
        }
        let poured = node.find_first("zone_layer_connections").and_then(|z| z.as_list()).unwrap_or(&[]).iter().skip(1)
            .filter_map(|l| names.get(l.as_atom()?).copied()).collect();
        let conditional = layers.iter().copied().filter(|l| !(keep_ends && (*l == ends.0 || *l == ends.1))).collect();
        Self { conditional, poured, ends_only }
    }
}

fn inside(p: Pt, ring: &[Pt]) -> bool {
    let mut odd = false;
    for (i, a) in ring.iter().enumerate() {
        let b = ring[(i + 1) % ring.len()];
        if (a.1 > p.1) != (b.1 > p.1) && p.0 < a.0 + (p.1 - a.1) / (b.1 - a.1) * (b.0 - a.0) {
            odd = !odd;
        }
    }
    odd
}

fn to_line(p: Pt, (a, b): (Pt, Pt)) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len = dx * dx + dy * dy;
    let t = if len > 0.0 { (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / len).clamp(0.0, 1.0) } else { 0.0 };
    (a.0 + t * dx - p.0).hypot(a.1 + t * dy - p.1)
}

fn between(l: (Pt, Pt), m: (Pt, Pt)) -> f64 {
    let side = |(a, b): (Pt, Pt), p: Pt| (b.0 - a.0) * (p.1 - a.1) - (b.1 - a.1) * (p.0 - a.0);
    if side(l, m.0) * side(l, m.1) < 0.0 && side(m, l.0) * side(m, l.1) < 0.0 {
        return 0.0;
    }
    to_line(l.0, m).min(to_line(l.1, m)).min(to_line(m.0, l)).min(to_line(m.1, l))
}

/// The lines of a drawing. A single point is a line without length.
fn lines(ink: &Ink) -> impl Iterator<Item = (Pt, Pt)> + '_ {
    let n = ink.pts.len();
    let count = if ink.filled || n == 1 { n } else { n.saturating_sub(1) };
    (0..count).map(move |i| (ink.pts[i], ink.pts[(i + 1) % n]))
}

pub fn meet(a: &Ink, b: &Ink) -> bool {
    let (Some(&p), Some(&q)) = (a.pts.first(), b.pts.first()) else { return false };
    if a.filled && inside(q, &a.pts) || b.filled && inside(p, &b.pts) {
        return true;
    }
    // Copper that only touches does not count, but lines that cross always do.
    let reach = (a.pen + b.pen) * 0.5 - SAME;
    lines(a).any(|l| lines(b).any(|m| between(l, m) < reach.max(SAME)))
}

type Bounds = (Pt, Pt);

fn bounds(c: &Conductor) -> Bounds {
    let mut b = ((f64::MAX, f64::MAX), (f64::MIN, f64::MIN));
    for ink in c.pieces.iter().chain(&c.lands).flat_map(|p| &p.ink) {
        let r = ink.pen * 0.5;
        for p in &ink.pts {
            b = ((b.0 .0.min(p.0 - r), b.0 .1.min(p.1 - r)), (b.1 .0.max(p.0 + r), b.1 .1.max(p.1 + r)));
        }
    }
    b
}

/// Everything that conducts, from left to right.
struct Field<'a> {
    all: &'a [Conductor],
    bounds: Vec<Bounds>,
    order: Vec<usize>,
    /// The right edge of the widest so far, for each place in the order.
    reach: Vec<f64>,
}

impl<'a> Field<'a> {
    fn new(all: &'a [Conductor]) -> Self {
        let bounds: Vec<Bounds> = all.iter().map(bounds).collect();
        let mut order: Vec<usize> = (0..all.len()).collect();
        order.sort_by(|a, b| bounds[*a].0 .0.total_cmp(&bounds[*b].0 .0));
        let mut far = f64::MIN;
        let reach = order.iter().map(|i| {
            far = far.max(bounds[*i].1 .0);
            far
        }).collect();
        Self { all, bounds, order, reach }
    }

    fn near(&self, i: usize) -> impl Iterator<Item = usize> + '_ {
        let a = self.bounds[i];
        let first = self.reach.partition_point(|r| *r < a.0 .0);
        self.order[first..].iter().copied().take_while(move |j| self.bounds[*j].0 .0 <= a.1 .0).filter(move |j| {
            let b = self.bounds[*j];
            *j != i && a.0 .0 <= b.1 .0 && a.0 .1 <= b.1 .1 && b.0 .1 <= a.1 .1
        })
    }

    fn joined(&self, i: usize, j: usize) -> bool {
        let (a, b) = (&self.all[i], &self.all[j]);
        let fixed = |c: &Conductor| matches!(c.kind, Kind::Pad | Kind::FreeVia);
        !(fixed(a) && fixed(b) && a.net != b.net) && a.pieces.iter().any(|p| touches(p, &b.pieces))
    }

    /// The net KiCad gives everything joined to this one that can change net: that of its pads.
    /// None when the pads disagree, or nothing has a net.
    fn shared_net(&self, i: usize, seen: &mut HashMap<usize, usize>, nets: &mut Vec<Option<String>>) -> Option<String> {
        if !seen.contains_key(&i) {
            let id = nets.len();
            let (mut queue, mut pad, mut other, mut conflict) = (vec![i], "", "", false);
            seen.insert(i, id);
            while let Some(k) = queue.pop() {
                let c = &self.all[k];
                if c.kind == Kind::Pad && !c.net.is_empty() {
                    conflict |= !pad.is_empty() && pad != c.net;
                    pad = &c.net;
                } else if other.is_empty() {
                    other = &c.net;
                }
                for j in self.near(k) {
                    if !seen.contains_key(&j) && self.joined(k, j) {
                        seen.insert(j, id);
                        queue.push(j);
                    }
                }
            }
            let net = if pad.is_empty() { other } else { pad };
            nets.push((!conflict && !net.is_empty()).then(|| net.to_string()));
        }
        nets[seen[&i]].clone()
    }
}

fn touches(p: &Piece, others: &[Piece]) -> bool {
    others.iter().filter(|q| q.layer == p.layer).any(|q| p.ink.iter().any(|x| q.ink.iter().any(|y| meet(x, y))))
}

#[derive(Debug, Default)]
pub struct Unused {
    /// The lands KiCad leaves out: the conductor's index and the layer.
    pub lands: HashSet<(usize, usize)>,
    /// A track reaches such a land but not the hole.
    pub loose: bool,
}

pub fn unused(all: &[Conductor]) -> Unused {
    let mut out = Unused::default();
    if all.iter().all(|c| c.rule.conditional.is_empty()) {
        return out;
    }
    let field = Field::new(all);
    let (mut seen, mut nets) = (HashMap::new(), Vec::new());
    for (i, me) in all.iter().enumerate().filter(|(_, c)| !c.rule.conditional.is_empty()) {
        let mut left = me.rule.conditional.clone();
        if !me.rule.ends_only {
            left.retain(|l| !me.rule.poured.contains(l));
            for j in field.near(i) {
                let other = &all[j];
                let covers = |l: &usize| (other.span.0..=other.span.1).contains(l);
                if !left.iter().any(covers) || !field.joined(i, j) {
                    continue;
                }
                // Tracks and vias take over the net of the pads they join, when those agree. That
                // leaves equal nets equal, except beside a free via, which keeps its own.
                let follows = |c: &Conductor| matches!(c.kind, Kind::Via | Kind::Track);
                let free = me.kind == Kind::FreeVia || other.kind == Kind::FreeVia;
                let same = me.net == other.net && !me.net.is_empty() && !free || {
                    let shared = field.shared_net(i, &mut seen, &mut nets);
                    let now = |c: &Conductor| shared.clone().filter(|_| follows(c)).unwrap_or_else(|| c.net.clone());
                    now(me) == now(other)
                };
                if same {
                    left.retain(|l| !covers(l));
                }
            }
        }
        out.loose |= me.lands.iter().filter(|p| left.contains(&p.layer)).any(|p| {
            field.near(i).any(|j| {
                all[j].kind == Kind::Track && all[j].net == me.net && touches(p, &all[j].pieces)
                    && !me.pieces.iter().filter(|q| q.layer == p.layer).any(|q| touches(q, &all[j].pieces))
            })
        });
        out.lands.extend(left.into_iter().map(|l| (i, l)));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sexp::parse;

    /// The layers that are conditional, and those where only a pour keeps the land.
    fn rule(settings: &str) -> (Vec<usize>, Vec<usize>, bool) {
        let text = format!("(via {settings})");
        let nodes = parse(&text).unwrap();
        let names = HashMap::from([("F.Cu", 0), ("In1.Cu", 1), ("In2.Cu", 2), ("B.Cu", 3)]);
        let r = Rule::read(&nodes[0], &[0, 1, 2, 3], (0, 3), &names);
        (r.conditional, r.poured, r.ends_only)
    }

    #[test]
    fn the_last_setting_decides_as_in_kicad() {
        for (settings, conditional) in [
            ("", vec![]),
            ("\"remove_unused_layers\"", vec![]),
            ("(remove_unused_layers no)", vec![]),
            ("(remove_unused_layers)", vec![0, 1, 2, 3]),
            ("(remove_unused_layers yes) (keep_end_layers no)", vec![0, 1, 2, 3]),
            ("(remove_unused_layers yes) (keep_end_layers yes)", vec![1, 2]),
            ("(keep_end_layers)", vec![1, 2]),
        ] {
            assert_eq!(rule(settings), (conditional, vec![], false), "{settings}");
        }
        assert_eq!(rule("(remove_unused_layers) (keep_end_layers) (zone_layer_connections \"In2.Cu\")"), (vec![1, 2], vec![2], false));
        assert_eq!(rule("(start_end_only yes)"), (vec![1, 2], vec![], true));
    }

    fn pen(pts: &[Pt], pen: f64) -> Ink {
        Ink { pts: pts.to_vec(), filled: false, pen }
    }

    #[test]
    fn copper_meets_when_it_overlaps() {
        let hole = pen(&[(0.0, 0.0)], 1.0);
        assert!(meet(&hole, &pen(&[(0.0, 0.0), (5.0, 0.0)], 0.2)));
        assert!(meet(&hole, &pen(&[(0.599999, -3.0), (0.599999, 3.0)], 0.2)));
        // Edge to edge is not a connection.
        assert!(!meet(&hole, &pen(&[(0.6, -3.0), (0.6, 3.0)], 0.2)));
        let square = Ink { pts: vec![(-2.0, -2.0), (2.0, -2.0), (2.0, 2.0), (-2.0, 2.0)], filled: true, pen: 0.0 };
        assert!(meet(&square, &hole) && meet(&hole, &square));
        assert!(meet(&square, &pen(&[(-5.0, 0.0), (5.0, 0.0)], 0.0)));
        assert!(!meet(&square, &pen(&[(2.2, 0.0), (5.0, 0.0)], 0.2)));
    }

    #[test]
    fn a_neighbour_counts_on_every_layer_it_joins() {
        let through = |x: f64, d: f64| (0..4).map(|layer| Piece { layer, ink: vec![pen(&[(x, 0.0)], d)] }).collect::<Vec<_>>();
        let pad = |x: f64, conditional: &[usize], net: &str| Conductor {
            kind: Kind::Pad,
            net: net.into(),
            pieces: through(x, 0.4),
            span: (0, 3),
            rule: Rule { conditional: conditional.to_vec(), ..Rule::default() },
            lands: through(x, 1.0),
        };
        let track = |layer, net: &str| Conductor {
            kind: Kind::Track, net: net.into(), span: (layer, layer), rule: Rule::default(), lands: vec![],
            pieces: vec![Piece { layer, ink: vec![pen(&[(0.0, 0.0), (0.0, 9.0)], 0.2)] }],
        };
        let sorted = |all: &[Conductor]| {
            let mut v: Vec<_> = unused(all).lands.into_iter().collect();
            v.sort_unstable();
            v
        };
        let both = [(0, 1), (0, 2)];
        assert_eq!(sorted(&[pad(0.0, &[1, 2], "1"), track(1, "1")]), [(0, 2)]);
        assert_eq!(sorted(&[pad(0.0, &[1, 2], "1"), pad(0.3, &[], "1")]), []);
        assert_eq!(sorted(&[pad(0.0, &[1, 2], "1"), pad(0.5, &[], "1")]), both);
        assert_eq!(sorted(&[pad(0.0, &[1, 2], "1"), pad(0.3, &[], "2")]), both);
        // A track takes the net of the pad, unless the pad has none or another pad disagrees.
        assert_eq!(sorted(&[pad(0.0, &[1, 2], "1"), track(1, "2")]), [(0, 2)]);
        assert_eq!(sorted(&[pad(0.0, &[1, 2], ""), track(1, "2")]), both);
        assert_eq!(sorted(&[pad(0.0, &[1, 2], ""), track(1, "")]), [(0, 2)]);
        let mut far = pad(0.0, &[], "2");
        far.pieces.iter_mut().flat_map(|p| &mut p.ink).for_each(|i| i.pts[0].1 = 9.0);
        assert_eq!(sorted(&[pad(0.0, &[1, 2], "1"), track(1, "2"), far]), both);
        // Over the land, past the hole.
        assert!(unused(&[pad(0.35, &[1, 2], "1"), track(1, "1")]).loose);
        assert!(!unused(&[pad(0.0, &[1, 2], "1"), track(1, "1")]).loose);
    }
}
