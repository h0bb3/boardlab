// SPDX-License-Identifier: GPL-3.0-only
// Text and drawings on the copper, silkscreen and paste layers of a KiCad board, for the fabrication export.
// Copyright (C) 2026 BoardLab contributors. Licensed under GPL-3.0-only.
// Modified 2026-12-29: plot visible drawings on silkscreen and stencil layers too.
// The rules follow KiCad 9.0.9 (pcbnew/plot_brditems_plotter.cpp, pcbnew/pcb_text.cpp,
// pcbnew/pcb_textbox.cpp, common/common.cpp), Copyright The KiCad Developers, GPL-2.0-or-later,
// and common/stroke_params.cpp, Copyright The KiCad Developers, GPL-3.0-or-later.

//! The file has Y down, and what comes out has Y up.

use std::collections::HashMap;

use crate::fab::pen_width;
use crate::fabsrc::{arc_circle, drawing_path, end_of, filling, flatten, hidden, number, points_of, Ink, Pt, Step, Stroke, WIDEST};
use crate::kicad::{extract_at, extract_xy};
use crate::sexp::Sexp;
use crate::text::{nm, readable, strokes, turn, wrap, Align, Style};
use crate::unused::meet;

#[derive(Debug, Clone)]
pub enum Mark {
    Line(Stroke),
    Fill(Vec<Pt>),
}

/// A filled box with a text cut out of it.
#[derive(Debug, Clone)]
pub struct Knockout {
    pub layer: usize,
    pub hull: Vec<Pt>,
    pub letters: Vec<Mark>,
}

#[derive(Debug, Default)]
pub struct Drawn {
    pub marks: Vec<(usize, Mark)>,
    pub knockouts: Vec<Knockout>,
    /// Something on these layers that this cannot draw.
    pub unread: bool,
    points: usize,
    /// With what was refused, so that a hostile file cannot go on for long.
    tried: usize,
}

/// What a text variable stands for.
enum Value {
    Text(String),
    /// KiCad shows a variable it does not know as it was written.
    Unknown,
    /// KiCad knows, but the board file does not say.
    Elsewhere,
}

/// A footprint's place and what its texts can refer to.
pub struct Owner<'a> {
    node: &'a Sexp<'a>,
    at: (f64, f64, f64),
    private: Vec<&'a str>,
}

impl<'a> Owner<'a> {
    pub fn new(node: &'a Sexp<'a>) -> Self {
        let private = node.find_first("private_layers").and_then(|l| l.as_list()).unwrap_or(&[]);
        Self {
            node,
            at: extract_at(node).unwrap_or((0.0, 0.0, 0.0)),
            private: private.iter().skip(1).filter_map(|l| l.as_atom()).collect(),
        }
    }

    /// The text of a field, and the layer it stands on.
    fn field(&self, name: &str, book: &Book) -> Option<(String, Option<&str>)> {
        let layer = |n: &'a Sexp<'a>| word(n.find_first("layer")?, 1);
        if let Some(n) = self.node.find_all("property").find(|n| word(n, 1) == Some(name)) {
            if let Some(text) = word(n, 2) {
                return Some((text.to_string(), layer(n)));
            }
        }
        let old = match name {
            "Reference" => "reference",
            "Value" => "value",
            _ => return None,
        };
        self.node.find_all("fp_text").find(|n| word(n, 1) == Some(old)).and_then(|n| Some((book.written(n, 2)?, layer(n))))
    }

    fn variable(&self, name: &str, book: &Book, depth: usize) -> Option<Value> {
        let library = word(self.node, 1).unwrap_or("");
        Some(match name {
            "REFERENCE" | "VALUE" => {
                let field = if name == "VALUE" { "Value" } else { "Reference" };
                // `${LAYER}` in the field means the field's own layer.
                let (text, layer) = self.field(field, book).unwrap_or_default();
                return book.shown(&text, Some(self), layer, depth + 2).map_or(Some(Value::Elsewhere), |t| Some(Value::Text(t)));
            }
            "LAYER" => Value::Text(book.layer_name(word(self.node.find_first("layer")?, 1)?)),
            "FOOTPRINT_LIBRARY" => Value::Text(library.split_once(':').map_or("", |l| l.0).to_string()),
            "FOOTPRINT_NAME" => Value::Text(library.split_once(':').map_or(library, |l| l.1).to_string()),
            _ if ["SHORT_NET_NAME(", "NET_NAME(", "NET_CLASS(", "PIN_NAME("].iter().any(|p| name.starts_with(p)) => Value::Elsewhere,
            _ => Value::Text(self.field(name, book)?.0),
        })
    }
}

/// A longer text, in bytes, is a mistake or an attack, and is left out.
const LONGEST: usize = 10_000;

/// The most points to draw. A small file can ask for far more by using a variable many times.
const MOST: usize = 1_000_000;

/// What the whole board has to say about its texts.
#[derive(Default)]
pub struct Book {
    pub version: f64,
    /// Copper layers by name, with the user's own names too, and what KiCad calls each layer.
    pub copper: HashMap<String, usize>,
    pub last: usize,
    pub names: HashMap<String, String>,
    properties: HashMap<String, String>,
    title: HashMap<String, String>,
    /// The text variables of the project file.
    project: HashMap<String, String>,
    /// Lengths of a dash and a gap in pen widths.
    dash: f64,
    gap: f64,
}

fn word<'s>(node: &'s Sexp, i: usize) -> Option<&'s str> {
    node.as_list()?.get(i)?.as_atom()
}

/// The text of a node after `i - 1` other words. KiCad 7 and older wrote `locked` before it.
fn value_of<'s>(node: &'s Sexp, i: usize) -> Option<&'s str> {
    let first = word(node, i)?;
    if first == "locked" { word(node, i + 1).or(Some(first)) } else { Some(first) }
}

/// A setting that is on, as `(bold yes)` or an older `bold` alone after the first `skip` words,
/// which can be a text or a name of the user's.
fn on(node: &Sexp, key: &str, skip: usize) -> bool {
    match node.find_first(key) {
        Some(n) => !matches!(word(n, 1), Some("no" | "false")),
        None => node.as_list().unwrap_or(&[]).iter().skip(skip).any(|a| a.as_atom() == Some(key)),
    }
}

/// Names of the two faces, in the same order as the output layers.
pub const SILK: [&str; 2] = ["F.SilkS", "B.SilkS"];
pub const PASTE: [&str; 2] = ["F.Paste", "B.Paste"];

fn layers<'a>(node: &'a Sexp) -> impl Iterator<Item = &'a str> {
    let one = node.find_first("layer").and_then(|l| word(l, 1));
    let several = node.find_first("layers").and_then(|l| l.as_list()).unwrap_or(&[]).iter().skip(1).filter_map(|l| l.as_atom());
    one.into_iter().chain(several)
}

impl Book {
    pub fn matches(&self, name: &str, face: &str) -> bool {
        let silk = face.ends_with(".SilkS");
        match name {
            "F.Silkscreen" => face == SILK[0],
            "B.Silkscreen" => face == SILK[1],
            "*.SilkS" | "*.Silkscreen" | "F&B.SilkS" => silk,
            "*.Paste" | "F&B.Paste" => !silk,
            _ => name == face || (!crate::fabsrc::is_own_name(name)
                && self.names.get(face).is_some_and(|alias| alias == name)),
        }
    }

    pub fn read(pcb: &Sexp, copper: &HashMap<&str, usize>, last: usize, project: HashMap<String, String>) -> Self {
        let own = |s: &str| s.to_string();
        let plot = pcb.find_first("setup").and_then(|s| s.find_first("pcbplotparams"));
        let ratio = |key: &str, usual: f64| plot.and_then(|p| number(p, key)).unwrap_or(usual);
        let mut title = HashMap::new();
        for row in pcb.find_first("title_block").and_then(|t| t.as_list()).unwrap_or(&[]) {
            let (key, i) = match row.head() {
                Some("title") => (own("TITLE"), 1),
                Some("date") => (own("ISSUE_DATE"), 1),
                Some("rev") => (own("REVISION"), 1),
                Some("company") => (own("COMPANY"), 1),
                Some("comment") => (format!("COMMENT{}", word(row, 1).unwrap_or("")), 2),
                _ => continue,
            };
            title.insert(key, own(word(row, i).unwrap_or("")));
        }
        Self {
            version: number(pcb, "version").unwrap_or(0.0),
            copper: copper.iter().map(|(n, i)| (own(n), *i)).collect(),
            last,
            names: pcb.find_first("layers").and_then(|l| l.as_list()).unwrap_or(&[]).iter()
                .filter_map(|row| Some((own(word(row, 1)?), own(word(row, 3).or(word(row, 1))?)))).collect(),
            properties: pcb.find_all("property").filter_map(|p| Some((own(word(p, 1)?), own(word(p, 2)?)))).collect(),
            title,
            project,
            dash: (ratio("dashed_line_dash_ratio", 12.0) - 1.0).max(1.0),
            gap: (ratio("dashed_line_gap_ratio", 3.0) + 1.0).max(1.0),
        }
    }

    /// The text of a node, in the way KiCad writes it now.
    fn written(&self, node: &Sexp, i: usize) -> Option<String> {
        let mut text = value_of(node, i)?.to_string();
        if node.head() != Some("property") {
            text = text.replace("%V", "${VALUE}").replace("%R", "${REFERENCE}");
        }
        Some(if self.version < 20_210_606.0 { new_overbars(&text) } else { text })
    }

    fn layer_name(&self, layer: &str) -> String {
        self.names.get(layer).map_or(layer, |n| n.as_str()).to_string()
    }

    /// The copper layers a name stands for, or none when KiCad's choice cannot be known here.
    fn named(&self, name: &str) -> Option<Vec<usize>> {
        match name {
            "F&B.Cu" => Some(vec![0, self.last]),
            _ if name.starts_with('*') && name.ends_with(".Cu") => None,
            _ => Some(self.copper.get(name).copied().into_iter().collect()),
        }
    }

    /// The copper layer a drawing is on, if any. One that opens the mask too lists several layers,
    /// and of several copper layers KiCad keeps the last in its own order: front, back, then the
    /// inner ones. Only then does it look for private layers.
    fn layer(&self, node: &Sexp, private: &[&str]) -> Result<Option<usize>, ()> {
        let mut all = Vec::new();
        for name in layers(node) {
            all.extend(self.named(name).ok_or(())?);
        }
        let kept = all.into_iter().max_by_key(|l| if *l == 0 { 0 } else if *l == self.last { 1 } else { l + 1 });
        Ok(kept.filter(|l| !private.iter().any(|p| self.named(p).is_none_or(|p| p.contains(l)))))
    }

    fn project_variable(&self, name: &str) -> Value {
        match (name, self.project.get(name)) {
            ("PROJECTNAME" | "CURRENT_DATE", _) => Value::Elsewhere,
            (_, Some(v)) => Value::Text(v.clone()),
            _ => Value::Unknown,
        }
    }

    fn variable(&self, name: &str) -> Value {
        // Another footprint's, by its identity.
        if name.contains(':') || matches!(name, "FILENAME" | "FILEPATH" | "PROJECTNAME") {
            return Value::Elsewhere;
        }
        // KiCad keeps a copy of the project's variables in the board, but the project decides.
        if let Some(v) = self.project.get(name).or_else(|| self.properties.get(name)) {
            return Value::Text(v.clone());
        }
        let is_title = matches!(name, "ISSUE_DATE" | "REVISION" | "TITLE" | "COMPANY")
            || name.strip_prefix("COMMENT").is_some_and(|n| matches!(n.as_bytes(), [b'1'..=b'9']));
        if is_title {
            let text = self.title.get(name).map_or("", |t| t.as_str());
            return expand(text, &|n| self.project_variable(n)).map_or(Value::Elsewhere, Value::Text);
        }
        self.project_variable(name)
    }

    /// The text as KiCad shows it, or none when that takes more than the file.
    fn shown(&self, text: &str, owner: Option<&Owner>, layer: Option<&str>, depth: usize) -> Option<String> {
        if text.len() > LONGEST {
            return None;
        }
        let text = unescape(text);
        if depth >= 3 {
            return Some(text);
        }
        expand(&text, &|name| match (name, layer) {
            ("LAYER", Some(l)) => Value::Text(self.layer_name(l)),
            _ => owner.and_then(|o| o.variable(name, self, depth)).unwrap_or_else(|| self.variable(name)),
        }).filter(|t| t.len() <= LONGEST)
    }
}

fn expand(text: &str, value: &dyn Fn(&str) -> Value) -> Option<String> {
    let (mut out, mut rest) = (String::new(), text);
    while let Some(at) = rest.find("${") {
        out.push_str(&rest[..at]);
        let (name, after) = rest[at + 2..].split_once('}').unwrap_or((&rest[at + 2..], ""));
        rest = after;
        if name.is_empty() || ["ERC_WARNING", "ERC_ERROR", "DRC_WARNING", "DRC_ERROR"].iter().any(|p| name.starts_with(p)) {
            continue;
        }
        match value(name) {
            Value::Text(t) => out.push_str(&t),
            Value::Unknown => out.push_str(&format!("${{{name}}}")),
            Value::Elsewhere => return None,
        }
        if out.len() > LONGEST {
            return None;
        }
    }
    out.push_str(rest);
    Some(out)
}

/// KiCad's names in braces for characters with a meaning of their own.
fn unescape(text: &str) -> String {
    unescape_within(text, 0)
}

fn unescape_within(text: &str, depth: usize) -> String {
    // Nobody nests names this deep, and each level takes a piece of the stack.
    if depth > 40 || text.chars().count() <= 2 {
        return text.to_string();
    }
    let (mut out, mut last, mut rest) = (String::new(), ' ', text);
    while let Some(c) = rest.chars().next() {
        rest = &rest[c.len_utf8()..];
        if c != '{' {
            out.push(c);
            last = c;
            continue;
        }
        let mut open = 1;
        let end = rest.char_indices().find(|(_, c)| {
            open += i32::from(*c == '{') - i32::from(*c == '}');
            open == 0
        });
        let Some((end, _)) = end else {
            // The rest is read as a text of its own.
            out.push('{');
            last = ' ';
            if rest.chars().count() <= 2 {
                return out + rest;
            }
            continue;
        };
        let name = &rest[..end];
        rest = &rest[end + 1..];
        let plain = match name {
            _ if matches!(last, '$' | '~' | '^' | '_') => None,
            "dblquote" => Some("\""),
            "quote" => Some("'"),
            "lt" => Some("<"),
            "gt" => Some(">"),
            "backslash" => Some("\\"),
            "slash" => Some("/"),
            "bar" => Some("|"),
            "comma" => Some(","),
            "colon" => Some(":"),
            "space" => Some(" "),
            "dollar" => Some("$"),
            "tab" => Some("\t"),
            "return" => Some("\n"),
            "brace" => Some("{"),
            _ => None,
        };
        match plain {
            Some(p) => out.push_str(p),
            None => out.push_str(&format!("{{{}}}", unescape_within(name, depth + 1))),
        }
        last = '}';
    }
    out
}

/// Before June 2021 an overbar was `~...~`.
fn new_overbars(text: &str) -> String {
    if text == "~" {
        return text.to_string();
    }
    let chars: Vec<char> = text.chars().collect();
    let (mut out, mut inside, mut i) = (String::new(), false, 0);
    while let Some(&c) = chars.get(i) {
        i += 1;
        if c == '~' {
            match (chars.get(i), chars.get(i + 1)) {
                (Some('~'), Some('{')) => out.push_str("~~{}"),
                (Some('~'), _) => {
                    out.push('~');
                    i += 1;
                }
                (Some('{'), _) => return text.to_string(),
                _ => {
                    out.push_str(if inside { "}" } else { "~{" });
                    inside = !inside;
                }
            }
            continue;
        }
        if inside && matches!(c, ' ' | '}' | ')') {
            out.push('}');
            inside = false;
        }
        out.push(c);
    }
    if inside {
        out.push('}');
    }
    out
}

/// Size, pen and place of a text, and whether it uses a font of its own.
fn style(node: &Sexp, angle: f64, usual_pen: f64) -> (Style, bool) {
    let effects = node.find_first("effects");
    let font = effects.and_then(|e| e.find_first("font"));
    let (h, w) = font.and_then(|f| extract_xy(f, "size")).unwrap_or((1.524, 1.524));
    let (h, w) = (h.clamp(0.001, 250.0), w.clamp(0.001, 250.0));
    let bold = font.is_some_and(|f| on(f, "bold", 1));
    let named = font.and_then(|f| number(f, "thickness")).unwrap_or(usual_pen);
    let pen = if named > 1e-6 { named } else if bold { w / 5.0 } else { w / 8.0 };
    let justify: Vec<&str> = effects.and_then(|e| e.find_first("justify")).and_then(|j| j.as_list()).unwrap_or(&[]).iter()
        .filter_map(|a| a.as_atom()).collect();
    let align = |start: &str, end: &str| {
        justify.iter().rev().find_map(|a| if *a == start { Some(Align::Start) } else if *a == end { Some(Align::End) } else { None })
            .unwrap_or(Align::Middle)
    };
    let own_font = font.and_then(|f| word(f.find_first("face")?, 1)).is_some_and(|f| !f.is_empty() && !f.starts_with("KiCad Font"));
    (Style {
        w,
        h,
        pen: pen.min(w.min(h) * 0.25),
        shift: named,
        italic: font.is_some_and(|f| on(f, "italic", 1)),
        mirror: justify.contains(&"mirror"),
        across: align("left", "right"),
        down: align("top", "bottom"),
        angle,
        spacing: font.and_then(|f| number(f, "line_spacing")).unwrap_or(1.0),
    }, own_font)
}

fn up(p: Pt) -> Pt {
    (p.0, -p.1)
}

/// The outlines of a TrueType text, which KiCad saves with the board, already in their place.
fn saved_letters(node: &Sexp, text: &str, angle: f64) -> Option<Vec<Mark>> {
    let cache = node.find_first("render_cache")?;
    let turned = (word(cache, 2)?.parse::<f64>().ok()? - angle).rem_euclid(360.0);
    if word(cache, 1)? != text || turned.min(360.0 - turned) > 0.01 {
        return None;
    }
    let marks: Option<Vec<Option<Mark>>> = cache.find_all("polygon").map(|polygon| {
        let mut rings: Vec<Vec<Pt>> = polygon.find_all("pts").map(|pts| {
            let row = pts.as_list()?.iter().skip(1);
            row.map(|p| Some((word(p, 1)?.parse().ok()?, -word(p, 2)?.parse::<f64>().ok()?))).collect()
        }).collect::<Option<_>>()?;
        // KiCad can save a glyph with a piece of a single point.
        rings.retain(|r| r.len() > 2);
        Some(if rings.is_empty() { None } else { Some(Mark::Fill(joined(rings)?)) })
    }).collect();
    let marks: Vec<Mark> = marks?.into_iter().flatten().collect();
    (!marks.is_empty()).then_some(marks)
}

fn area(ring: &[Pt]) -> f64 {
    ring.iter().zip(ring.iter().cycle().skip(1)).map(|(a, b)| a.0 * b.1 - b.0 * a.1).sum::<f64>() * 0.5
}

/// One ring with the holes joined to it by cuts without width, since a Gerber region has no holes.
fn joined(rings: Vec<Vec<Pt>>) -> Option<Vec<Pt>> {
    let mut rings = rings.into_iter();
    let mut out = rings.next()?;
    let outer = area(&out) > 0.0;
    let mut holes: Vec<Vec<Pt>> = rings.map(|mut hole| {
        if (area(&hole) > 0.0) == outer {
            hole.reverse();
        }
        let left = (0..hole.len()).min_by(|a, b| hole[*a].0.total_cmp(&hole[*b].0)).unwrap_or(0);
        hole.rotate_left(left);
        hole
    }).collect();
    // From the left, so that a hole can be joined through the ones already there.
    holes.sort_by(|a, b| a[0].0.total_cmp(&b[0].0));
    for hole in holes {
        let p = hole[0];
        let hit = (0..out.len()).filter_map(|i| {
            let (a, b) = (out[i], out[(i + 1) % out.len()]);
            if (a.1 > p.1) == (b.1 > p.1) {
                return None;
            }
            let x = a.0 + (p.1 - a.1) / (b.1 - a.1) * (b.0 - a.0);
            (x <= p.0).then_some((i, x))
        }).max_by(|a, b| a.1.total_cmp(&b.1));
        let (i, x) = hit?;
        let cut = [(x, p.1)].into_iter().chain(hole).chain([p, (x, p.1)]);
        out.splice(i + 1..i + 1, cut.collect::<Vec<_>>());
    }
    Some(out)
}

/// The corners of a rectangle in a footprint, first along the board's X when it is turned by quarters.
fn rectangle(a: Pt, b: Pt, turned: f64) -> [Pt; 4] {
    let (second, fourth) = ((b.0, a.1), (a.0, b.1));
    if turned.rem_euclid(180.0) == 90.0 { [a, fourth, b, second] } else { [a, second, b, fourth] }
}

/// The corners of a text box in reading order, from the top left of its text.
fn corners(box_: &[Pt], angle: f64, pen: f64) -> Option<[Pt; 4]> {
    let first = *box_.first()?;
    let angle = angle.rem_euclid(360.0);
    let quarter = (angle / 90.0) as usize % 4;
    if angle % 90.0 == 0.0 {
        // Half the pen in whole nanometres, rounded down.
        let half = (nm(pen.max(0.0)) / 2.0).floor() / 1e6;
        let (lo, hi) = box_.iter().fold((first, first), |(lo, hi), p| ((lo.0.min(p.0), lo.1.min(p.1)), (hi.0.max(p.0), hi.1.max(p.1))));
        let (x0, y0, x1, y1) = (lo.0 - half, lo.1 - half, hi.0 + half, hi.1 + half);
        let mut ring = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)];
        ring.rotate_right(quarter);
        return Some(ring);
    }
    let most = |key: fn(&Pt) -> f64| box_.iter().copied().reduce(|a, b| if key(&b) > key(&a) { b } else { a });
    let mut ring = [most(|p| -p.0)?, most(|p| -p.1)?, most(|p| p.0)?, most(|p| p.1)?];
    ring.rotate_right(quarter);
    Some(ring)
}

/// Whether every coordinate fits in a Gerber file, with its four digits before the point.
fn in_reach(mark: &Mark) -> bool {
    let fits = |p: &Pt| p.0.abs() < 5000.0 && p.1.abs() < 5000.0;
    match mark {
        Mark::Fill(ring) => ring.iter().all(fits),
        Mark::Line(s) => s.width < 5000.0 && fits(&s.start) && s.steps.iter().all(|step| match step {
            Step::Line(p) => fits(p),
            Step::Arc(m, p) => fits(m) && fits(p),
        }),
    }
}

/// How many points the Gerber file gets. An arc with a radius it cannot hold becomes many.
fn cost(marks: &[Mark]) -> usize {
    marks.iter().map(|m| match m {
        Mark::Fill(ring) => ring.len(),
        Mark::Line(s) => points_of(s.start, &s.steps, 0.001, WIDEST),
    }).fold(0, usize::saturating_add)
}

fn at_angle(c: Pt, r: f64, a: f64) -> Pt {
    (c.0 + r * a.cos(), c.1 + r * a.sin())
}

impl Drawn {
    /// Any item of the board, or of a footprint, that is not a pad, track, via or zone.
    pub fn add(&mut self, node: &Sexp, owner: Option<&Owner>, book: &Book) {
        let private = owner.map_or(&[][..], |o| &o.private);
        let layer = match book.layer(node, private) {
            Ok(Some(layer)) => layer,
            Ok(None) => return,
            _ => {
                self.unread = true;
                return;
            }
        };
        self.add_on(node, layer, owner, book);
    }

    /// Keep a separate drawing budget for each pair of technical layers. A large legend
    /// must never crowd out copper. Private layers can use the user-defined name too.
    pub fn add_faces(&mut self, node: &Sexp, faces: [&str; 2], owner: Option<&Owner>, book: &Book) {
        for (side, face) in faces.into_iter().enumerate() {
            if layers(node).any(|l| book.matches(l, face))
                && !owner.is_some_and(|o| o.private.iter().any(|p| book.matches(p, face)))
            {
                self.add_on(node, side, owner, book);
            }
        }
    }

    fn add_on(&mut self, node: &Sexp, layer: usize, owner: Option<&Owner>, book: &Book) {
        if self.tried > 4 * MOST {
            self.unread = true;
            return;
        }
        let done = match node.head().unwrap_or("") {
            // Pictures are only for the screen.
            "image" => Some(()),
            // Fields were not drawn before KiCad 8, and the footprint's own name never is.
            "property" if book.version < 20_230_620.0 || matches!(word(node, 1), Some("ki_fp_filters" | "Footprint")) => Some(()),
            "fp_text" | "property" if hidden(node) => Some(()),
            "gr_text" => self.text(node, 1, layer, owner, book),
            "fp_text" | "property" => self.text(node, 2, layer, owner, book),
            "gr_text_box" | "fp_text_box" => self.text_box(node, layer, owner, book),
            _ => self.shape(node, layer, owner, book),
        };
        self.unread |= done.is_none();
    }

    /// Whether the marks fit, in the Gerber format and in what is left of the budget.
    fn fits(&mut self, marks: &[Mark]) -> Option<()> {
        let more = cost(marks);
        self.tried = self.tried.saturating_add(more);
        if self.points.saturating_add(more) > MOST || !marks.iter().all(in_reach) {
            return None;
        }
        self.points += more;
        Some(())
    }

    fn put(&mut self, layer: usize, marks: Vec<Mark>) -> Option<()> {
        self.fits(&marks)?;
        self.marks.extend(marks.into_iter().map(|m| (layer, m)));
        Some(())
    }

    fn shape(&mut self, node: &Sexp, layer: usize, owner: Option<&Owner>, book: &Book) -> Option<()> {
        let (start, steps) = drawing_path(node)?;
        let (filled, pen) = filling(node);
        let kind = node.find_first("stroke").and_then(|s| word(s.find_first("type")?, 1)).unwrap_or("solid");
        let mut marks = Vec::new();
        let solid = matches!(kind, "solid" | "default");
        // KiCad starts the pattern anew on each short line it makes of these curves.
        let head = node.head().unwrap_or("");
        if !solid && (head.ends_with("curve") || head.ends_with("poly") && steps.iter().any(|s| matches!(s, Step::Arc(..)))) {
            return None;
        }
        if solid {
            if filled {
                let more = points_of(start, &steps, 0.0005, 0.0);
                if self.points.saturating_add(more) > MOST {
                    self.tried = self.tried.saturating_add(more);
                    return None;
                }
                let mut ring = flatten(start, &steps, 0.0005);
                ring.pop();
                marks.push(Mark::Fill(ring));
            }
            if pen > 0.0 {
                marks.push(Mark::Line(Stroke { start, steps, width: pen }));
            }
        } else {
            // KiCad leaves out the filling of a drawing with a broken line, and begins a rectangle
            // of a footprint at the corner in the file, along the board's X.
            let (mut start, mut steps) = (start, steps);
            if let (Some(o), Some("fp_rect"), Some(a), Some(b)) = (owner, node.head(), extract_xy(node, "start"), extract_xy(node, "end")) {
                let [a, second, b, fourth] = rectangle(a, b, o.at.2);
                (start, steps) = (a, [second, b, fourth, a].map(Step::Line).to_vec());
            }
            marks = self.broken(start, &steps, pen, kind, book)?.into_iter().map(Mark::Line).collect();
        }
        let at = owner.map_or((0.0, 0.0, 0.0), |o| o.at);
        let place = |p: Pt| {
            let (x, y) = turn(p, at.2);
            up((x + at.0, y + at.1))
        };
        for mark in &mut marks {
            match mark {
                Mark::Fill(ring) => ring.iter_mut().for_each(|p| *p = place(*p)),
                Mark::Line(s) => {
                    s.start = place(s.start);
                    s.steps.iter_mut().for_each(|step| *step = match *step {
                        Step::Line(p) => Step::Line(place(p)),
                        Step::Arc(m, e) => Step::Arc(place(m), place(e)),
                    });
                }
            }
        }
        self.put(layer, marks)
    }

    /// Dashes and dots, which start anew on each side of a drawing.
    fn broken(&mut self, start: Pt, steps: &[Step], pen: f64, kind: &str, book: &Book) -> Option<Vec<Stroke>> {
        let (dash, dot, gap) = (book.dash * pen, 0.2 * pen, book.gap * pen);
        let pattern = match kind {
            "dash" => vec![dash, gap],
            "dot" => vec![dot, gap],
            "dash_dot" => vec![dash, gap, dot, gap],
            "dash_dot_dot" => vec![dash, gap, dot, gap, dot, gap],
            _ => return None,
        };
        let mut out = Vec::new();
        if pen <= 0.0 {
            return Some(out);
        }
        let mut last = start;
        for step in steps {
            let to = end_of(step);
            let circle = match *step {
                Step::Arc(m, e) => arc_circle(last, m, e),
                Step::Line(_) => None,
            };
            // KiCad goes clockwise on the screen along every arc.
            let begin = if circle.is_some_and(|c| c.2 < 0.0) { to } else { last };
            let length = circle.map_or((to.0 - last.0).hypot(to.1 - last.1), |(_, r, sweep)| r * sweep.abs());
            if !length.is_finite() {
                self.tried = self.tried.saturating_add(out.len());
                return None;
            }
            let (mut at, mut i) = (0.0, 0);
            while at < length {
                // KiCad stops here too, and leaves the rest of the line out.
                if i >= 10_000 || out.len() >= MOST / 10 {
                    self.tried = self.tried.saturating_add(out.len());
                    return None;
                }
                let next = at + pattern[i % pattern.len()];
                let end = next.min(length);
                if i % 2 == 0 {
                    out.push(if let Some((c, r, _)) = circle {
                        let a0 = (begin.1 - c.1).atan2(begin.0 - c.0);
                        let p = |s: f64| at_angle(c, r, a0 + s / r);
                        Stroke { start: p(at), steps: vec![Step::Arc(p((at + end) * 0.5), p(end))], width: pen }
                    } else {
                        let p = |s: f64| (last.0 + (to.0 - last.0) * s / length, last.1 + (to.1 - last.1) * s / length);
                        Stroke { start: p(at), steps: vec![Step::Line(p(end))], width: pen }
                    });
                }
                (at, i) = (next, i + 1);
            }
            last = to;
        }
        Some(out)
    }

    fn text(&mut self, node: &Sexp, i: usize, layer: usize, owner: Option<&Owner>, book: &Book) -> Option<()> {
        let text = book.written(node, i)?;
        let named = node.find_first("layer");
        let text = book.shown(&text, owner, named.and_then(|l| word(l, 1)), 0)?;
        let (x, y, written) = extract_at(node).unwrap_or((0.0, 0.0, 0.0));
        let mut at = (x, y);
        // The angle in the file is the text's own on the board, also in a turned footprint.
        let mut angle = written.rem_euclid(360.0);
        if let Some(o) = owner {
            let (x, y) = turn(at, o.at.2);
            at = (x + o.at.0, y + o.at.1);
            // KiCad stores the angle relative to the footprint's and adds that again. The rounding
            // decides which way a text at 90 degrees is read.
            let own = match o.at.2 {
                a if a > -180.0 && a <= 180.0 => a,
                a if a > 180.0 && a <= 540.0 => a - 360.0,
                a if a > -540.0 && a <= -180.0 => a + 360.0,
                a => a.rem_euclid(360.0),
            };
            angle = ((written - own) + own).rem_euclid(360.0);
            // Kept readable from below or from the right, unless the text says otherwise.
            let free = on(node, "unlocked", usize::MAX) || node.find_first("at").is_some_and(|a| on(a, "unlocked", 1));
            if !free {
                angle = if angle > 270.0 { angle - 360.0 } else if angle > 90.0 { angle - 180.0 } else { angle };
            }
        }
        let (mut style, own_font) = style(node, angle, if owner.is_some() { 0.15 } else { 0.0 });
        let knockout = named.is_some_and(|l| on(l, "knockout", 2));
        if !knockout {
            (style.spacing, style.shift) = (1.0, style.pen);
        }
        let marks = letters(node, &text, at, &style, own_font)?;
        if marks.is_empty() || !knockout {
            self.put(layer, marks)?;
            // KiCad cuts a box for blanks too, which nobody wants on a board.
            return if knockout && !text.is_empty() { None } else { Some(()) };
        }
        // A box around the letters, along the text, with a margin.
        let margin = (style.pen * 0.5).max(style.h / 9.0);
        let (mut lo, mut hi) = ((f64::MAX, f64::MAX), (f64::MIN, f64::MIN));
        for mark in &marks {
            let (pts, half) = match mark {
                Mark::Fill(ring) => (ring.clone(), 0.0),
                Mark::Line(s) => (flatten(s.start, &s.steps, 0.0005), s.width.max(pen_width(s.width)) * 0.5),
            };
            for p in pts {
                let (x, y) = turn((p.0 - at.0, -p.1 - at.1), -angle);
                lo = (lo.0.min(x - half), lo.1.min(y - half));
                hi = (hi.0.max(x + half), hi.1.max(y + half));
            }
        }
        let (lo, hi) = ((lo.0 - margin, lo.1 - margin), (hi.0 + margin, hi.1 + margin));
        let hull: Vec<Pt> = [lo, (hi.0, lo.1), hi, (lo.0, hi.1)].into_iter().map(|p| {
            let (x, y) = turn(p, angle);
            up((x + at.0, y + at.1))
        }).collect();
        // The letters are cleared from everything drawn before them, so two boxes must not meet.
        // The pen leaves room for coordinates that are rounded.
        let ink = |ring: &[Pt]| Ink { pts: ring.to_vec(), filled: true, pen: 0.002 };
        if !in_reach(&Mark::Fill(hull.clone())) || self.knockouts.iter().any(|k| k.layer == layer && meet(&ink(&k.hull), &ink(&hull))) {
            self.tried = self.tried.saturating_add(cost(&marks));
            return None;
        }
        self.fits(&marks)?;
        self.knockouts.push(Knockout { layer, hull, letters: marks });
        Some(())
    }

    fn text_box(&mut self, node: &Sexp, layer: usize, owner: Option<&Owner>, book: &Book) -> Option<()> {
        // Only KiCad 10 and later can cut a text out of its box.
        if on(node, "knockout", 2) || node.find_first("layer").is_some_and(|l| on(l, "knockout", 2)) {
            return None;
        }
        let stroke = node.find_first("stroke");
        let pen = stroke.and_then(|s| number(s, "width")).unwrap_or(-1e-6); // KiCad's mark for none
        let place = |p: Pt| {
            let at = owner.map_or((0.0, 0.0, 0.0), |o| o.at);
            let (x, y) = turn(p, at.2);
            (x + at.0, y + at.1)
        };
        let ring: Vec<Pt> = match (extract_xy(node, "start"), extract_xy(node, "end")) {
            (Some(a), Some(b)) => rectangle(a, b, owner.map_or(0.0, |o| o.at.2)).to_vec(),
            _ => node.find_first("pts")?.find_all("xy").map(|p| Some((word(p, 1)?.parse().ok()?, word(p, 2)?.parse().ok()?))).collect::<Option<_>>()?,
        };
        let ring: Vec<Pt> = ring.into_iter().map(place).collect();
        let angle = (number(node, "angle").unwrap_or(0.0) + owner.map_or(0.0, |o| o.at.2)).rem_euclid(360.0);
        let [a, b, c, d] = corners(&ring, angle, pen)?;
        let (mut style, own_font) = style(node, angle, 0.0);
        (style.spacing, style.shift) = (1.0, style.pen);
        if node.find_first("effects").is_none() {
            style.across = Align::Start;
        }
        let border = node.find_first("border").map_or(book.version < 20_230_825.0 && pen >= 0.0, |b| word(b, 1) != Some("no"))
            || node.find_first("border").is_none() && book.version >= 20_230_825.0;
        let usual = ((nm(pen) / 2.0).round() + (nm(style.h) * 0.75).round()) / 1e6;
        let margins = node.find_first("margins");
        let margin = |i: usize| margins.map_or(Some(usual), |m| word(m, i)?.parse().ok());
        let (left, top, right, bottom) = (margin(1)?, margin(2)?, margin(3)?, margin(4)?);
        let text = book.shown(value_of(node, 1)?, owner, node.find_first("layer").and_then(|l| word(l, 1)), 0)?;
        // As in KiCad, a turned box takes the margins of its other sides from its width.
        let sides = if angle == 0.0 || angle == 180.0 { left + right } else { top + bottom };
        let thickness = node.find_first("effects").and_then(|e| number(e.find_first("font")?, "thickness")).unwrap_or(0.0);
        let text = wrap(&text, (b.0 - a.0).hypot(b.1 - a.1) - sides - thickness, &style);
        let across = match (style.across, style.mirror) {
            (Align::Start, true) => Align::End,
            (Align::End, true) => Align::Start,
            (side, _) => side,
        };
        let mix = |p: Pt, q: Pt, side: Align| match side {
            Align::Start => p,
            Align::Middle => ((p.0 + q.0) * 0.5, (p.1 + q.1) * 0.5),
            Align::End => q,
        };
        let inset = |side: Align, start: f64, end: f64| match side {
            Align::Start => start,
            Align::Middle => 0.0,
            Align::End => -end,
        };
        let anchor = mix(mix(a, b, across), mix(d, c, across), style.down);
        let off = turn((inset(across, left, right), inset(style.down, top, bottom)), angle);
        let mut marks = letters(node, &text, (anchor.0 + off.0, anchor.1 + off.1), &style, own_font)?;
        if border && pen > 0.0 {
            let ring: Vec<Pt> = ring.into_iter().map(up).collect();
            let steps: Vec<Step> = ring.iter().cycle().skip(1).take(ring.len()).map(|p| Step::Line(*p)).collect();
            match stroke.and_then(|s| word(s.find_first("type")?, 1)).unwrap_or("solid") {
                "solid" | "default" => marks.push(Mark::Line(Stroke { start: ring[0], steps, width: pen })),
                kind => marks.extend(self.broken(ring[0], &steps, pen, kind, book)?.into_iter().map(Mark::Line)),
            }
        }
        self.put(layer, marks)
    }
}

fn letters(node: &Sexp, text: &str, at: Pt, style: &Style, own_font: bool) -> Option<Vec<Mark>> {
    if text.trim().is_empty() {
        return Some(Vec::new());
    }
    if own_font {
        return saved_letters(node, text, style.angle);
    }
    readable(text).then(|| strokes(text, at, style).into_iter().map(|line| Mark::Line(Stroke {
        start: up(line[0]),
        steps: line[1..].iter().map(|p| Step::Line(up(*p))).collect(),
        width: style.pen,
    })).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_in_braces_become_characters() {
        assert_eq!(unescape("A{slash}B"), "A/B");
        assert_eq!(unescape("~{A{slash}B} ${X}"), "~{A/B} ${X}");
        assert_eq!(unescape("{other} {open"), "{other} {open");
        assert_eq!(unescape("{open {slash}{"), "{open /{");
        assert_eq!(unescape(&"{".repeat(9000)).len(), 9000);
        assert_eq!(new_overbars("~RST~ a ~CS b"), "~{RST} a ~{CS} b");
        assert_eq!(new_overbars("~{RST}"), "~{RST}");
        assert_eq!(new_overbars("a~~b"), "a~b");
    }

    #[test]
    fn variables_can_be_unknown_or_out_of_reach() {
        let known = |n: &str| match n {
            "A" => Value::Text("1".into()),
            "DATE" => Value::Elsewhere,
            _ => Value::Unknown,
        };
        assert_eq!(expand("x${A}y${B}${DRC_ERROR no}", &known).as_deref(), Some("x1y${B}"));
        assert_eq!(expand("${DATE}", &known), None);
    }

    #[test]
    fn holes_are_joined_to_their_outline() {
        let square = |a: f64, b: f64| vec![(a, a), (b, a), (b, b), (a, b)];
        let ring = joined(vec![square(0.0, 10.0), square(2.0, 4.0), square(6.0, 8.0)]).unwrap();
        assert!((area(&ring) - 92.0).abs() < 1e-9);
    }
}
