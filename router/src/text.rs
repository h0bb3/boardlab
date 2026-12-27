// SPDX-License-Identifier: GPL-3.0-only
// KiCad's stroke font: from a text to the lines of a pen.
// Copyright (C) 2026 BoardLab contributors. Licensed under GPL-3.0-only.
// The layout follows KiCad 9.0.9 (common/font, common/eda_text.cpp),
// Copyright The KiCad Developers, GPL-2.0-or-later.

//! Coordinates are millimetres with Y down, as in the board file.

use std::sync::OnceLock;

use crate::fabsrc::Pt;

const BOX: &str = "F^K[KFYFY[K[";
/// The line between two rows of text, and the height of one, as shares of the text height.
const INTERLINE: f64 = 1.68 * 0.9583;
const ROW: f64 = 1.17;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Align {
    /// Left or top.
    Start,
    Middle,
    End,
}

#[derive(Debug, Clone)]
pub struct Style {
    pub w: f64,
    pub h: f64,
    pub pen: f64,
    /// The pen that places the text. KiCad takes the one in the file, however thick, when the
    /// text is cut out of a box, and otherwise the one it draws with.
    pub shift: f64,
    pub italic: bool,
    pub mirror: bool,
    pub across: Align,
    pub down: Align,
    /// In degrees, counter-clockwise on the screen.
    pub angle: f64,
    /// KiCad 9 only follows the line spacing in a plot when the text is cut out of a box.
    pub spacing: f64,
}

/// Turned about the origin, counter-clockwise on the screen.
pub fn turn((x, y): Pt, degrees: f64) -> Pt {
    let (s, c) = match degrees.rem_euclid(360.0) {
        0.0 => (0.0, 1.0),
        90.0 => (1.0, 0.0),
        180.0 => (0.0, -1.0),
        270.0 => (-1.0, 0.0),
        a => a.to_radians().sin_cos(),
    };
    (x * c + y * s, y * c - x * s)
}

fn font() -> &'static [&'static str] {
    static FONT: OnceLock<Vec<&'static str>> = OnceLock::new();
    FONT.get_or_init(|| {
        let mut glyphs = Vec::with_capacity(0x2600 - 0x20);
        for line in include_str!("newstroke.txt").lines().filter(|l| !l.starts_with('#')) {
            match line.strip_prefix('~').and_then(|n| n.parse().ok()) {
                Some(n) => glyphs.extend(std::iter::repeat_n(BOX, n)),
                None => glyphs.push(line),
            }
        }
        glyphs
    })
}

/// KiCad draws a control character as a question mark.
fn glyph(c: char) -> Option<&'static [u8]> {
    let i = (c as usize).checked_sub(0x20).unwrap_or('?' as usize - 0x20);
    font().get(i).map(|g| g.as_bytes())
}

/// Whether the font here has every character. KiCad has more, mostly Chinese, Japanese and Korean.
pub fn readable(text: &str) -> bool {
    text.chars().all(|c| glyph(c).is_some())
}

fn unit(byte: u8) -> f64 {
    (f64::from(byte) - f64::from(b'R')) / 21.0
}

fn width(glyph: &[u8]) -> f64 {
    unit(glyph[1]) - unit(glyph[0])
}

/// KiCad's markup: `~{overbar}`, `^{superscript}` and `_{subscript}`.
#[derive(Debug, Clone, PartialEq)]
enum Node {
    Text(String),
    Group(char, Vec<Node>),
}

struct Markup {
    text: Vec<char>,
    /// Where a group starts but never ends, so that it is ordinary text.
    open: Vec<bool>,
}

impl Markup {
    fn parse(text: &str) -> Vec<Node> {
        let text: Vec<char> = text.chars().collect();
        let mut markup = Self { open: vec![false; text.len()], text };
        let (mut nodes, mut at) = (Vec::new(), 0);
        while at < markup.text.len() {
            at = markup.next(&mut nodes, at, 0);
        }
        nodes
    }

    fn group(&mut self, at: usize, depth: usize) -> Option<(Node, usize)> {
        let kind = self.text[at];
        if !matches!(kind, '~' | '^' | '_') || self.text.get(at + 1) != Some(&'{') || self.open[at] || depth > 40 {
            return None;
        }
        let (mut nodes, mut i) = (Vec::new(), at + 2);
        while let Some(&c) = self.text.get(i) {
            if c == '}' {
                return Some((Node::Group(kind, nodes), i + 1));
            }
            // A name in braces, such as a variable, is text up to its own end.
            let name = self.text[i + 1..].iter().take_while(|c| c.is_ascii_alphanumeric() || **c == '_').count();
            if c == '{' && name > 0 && !self.text[i + 1].is_ascii_digit() && self.text.get(i + 1 + name) == Some(&'}') {
                self.text[i..i + name + 2].iter().for_each(|c| push(&mut nodes, *c));
                i += name + 2;
            } else {
                i = self.next(&mut nodes, i, depth + 1);
            }
        }
        self.open[at] = true;
        None
    }

    fn next(&mut self, nodes: &mut Vec<Node>, at: usize, depth: usize) -> usize {
        if let Some((node, end)) = self.group(at, depth) {
            nodes.push(node);
            return end;
        }
        push(nodes, self.text[at]);
        at + 1
    }
}

fn push(nodes: &mut Vec<Node>, c: char) {
    match nodes.last_mut() {
        Some(Node::Text(t)) => t.push(c),
        _ => nodes.push(Node::Text(c.to_string())),
    }
}

/// How far a run of characters is raised, and its size, from the groups it is in.
#[derive(Clone, Copy, Default)]
struct Level {
    sub: bool,
    sup: bool,
}

impl Level {
    fn within(self, kind: char) -> Self {
        Self { sub: self.sub || kind == '_', sup: self.sup || kind == '^' }
    }
}

/// Whole nanometres, as KiCad counts. In a text box, one of them decides where a line breaks.
pub fn nm(mm: f64) -> f64 {
    (mm * 1e6).round()
}

/// Draws from `x` on the base line at zero, and gives the `x` where the next text starts.
fn run(text: &str, x: f64, style: &Style, level: Level, out: &mut Vec<Vec<Pt>>) -> f64 {
    let scale = if level.sub || level.sup { 0.8 } else { 1.0 };
    let (w, h) = (style.w * scale, style.h * scale);
    let y = if level.sub { h * 0.15 } else if level.sup { -h * 0.35 } else { 0.0 };
    let space = width(font()[0].as_bytes());
    let (mut cursor, mut count) = (x, 0usize);
    for c in text.chars() {
        if c == '\t' {
            // To the next fourth column.
            count = (count / 4 + 1) * 4 - 1;
            let mut to = x + style.w * (count as f64 + space);
            while to <= cursor {
                count += 4;
                to += style.w * 4.0;
            }
            cursor = to;
        } else if let Some(g) = glyph(c) {
            let left = unit(g[0]);
            for line in g[2..].as_chunks::<2>().0.split(|p| p == b" R") {
                let at = |p: &[u8; 2]| {
                    let (px, py) = ((unit(p[0]) - left) * w, (unit(p[1]) - 8.0 / 21.0) * h);
                    (cursor + if style.italic { px - py / 8.0 } else { px }, y + py)
                };
                if c != ' ' && line.len() > 1 {
                    out.push(line.iter().map(at).collect());
                }
            }
            cursor += nm(width(g) * w) / 1e6;
        }
        count += 1;
    }
    cursor
}

fn nodes(list: &[Node], mut x: f64, style: &Style, level: Level, out: &mut Vec<Vec<Pt>>) -> f64 {
    for node in list {
        x = match node {
            Node::Text(t) => run(t, x, style, level, out),
            Node::Group(kind, inner) => {
                let end = nodes(inner, x, style, level.within(*kind), out);
                if *kind == '~' && !inner.is_empty() {
                    let (trim, y) = (style.w * 0.1, -style.h * 1.23);
                    out.push(vec![(x + trim, y), (end - trim, y)]);
                }
                end
            }
        };
    }
    x
}

/// The lines of the pen for a text at `at`.
pub fn strokes(text: &str, at: Pt, style: &Style) -> Vec<Vec<Pt>> {
    let mut rows: Vec<&str> = text.split('\n').collect();
    if rows.last() == Some(&"") {
        rows.pop();
    }
    let interline = style.h * INTERLINE * style.spacing;
    let lead = |rest: f64| match style.down {
        Align::Start => 0.0,
        Align::Middle => rest * 0.5,
        Align::End => rest,
    };
    let first = style.h - style.shift * 0.052 - lead(style.h * ROW) - lead(interline * (rows.len().max(1) - 1) as f64);
    let mut out = Vec::new();
    for (i, row) in rows.iter().enumerate() {
        let mut lines = Vec::new();
        let length = nodes(&Markup::parse(row), 0.0, style, Level::default(), &mut lines);
        let indent = style.shift / 1.52;
        let x = match style.across {
            Align::Start => indent,
            Align::Middle => -length * 0.5,
            Align::End => -(length + indent),
        };
        let y = first + interline * i as f64;
        for line in &mut lines {
            for p in line.iter_mut() {
                let (px, py) = (p.0 + x, p.1 + y);
                let (px, py) = turn((if style.mirror { -px } else { px }, py), style.angle);
                *p = (at.0 + px, at.1 + py);
            }
        }
        out.append(&mut lines);
    }
    out
}

/// The pieces between which KiCad can break a line, with their widths.
fn words(list: &[Node], style: &Style, level: Level, out: &mut Vec<(String, f64)>) {
    let long = |t: &str| run(t, 0.0, style, level, &mut Vec::new());
    for node in list {
        match node {
            Node::Text(t) => {
                // KiCad's tokenizer stops when only blanks remain, so it drops all but the first of them.
                let blanks = t.len() - t.trim_end_matches(' ').len();
                let kept = &t[..t.len() - blanks.saturating_sub(1)];
                out.extend(kept.split_inclusive(' ').map(|w| (w.to_string(), long(w.trim_end()))));
            }
            Node::Group(kind, inner) => {
                let mut parts = Vec::new();
                // The innermost group alone decides the size here.
                let level = if *kind == '~' { level } else { Level::default().within(*kind) };
                words(inner, style, level, &mut parts);
                let text: String = parts.iter().map(|p| p.0.as_str()).collect();
                out.push((format!("{kind}{{{text}}}"), parts.iter().map(|p| p.1).sum()));
            }
        }
    }
}

/// Breaks the lines that are longer than `room`, as in a text box.
pub fn wrap(text: &str, room: f64, style: &Style) -> String {
    let space = run(" ", 0.0, style, Level::default(), &mut Vec::new());
    let mut rows = Vec::new();
    for row in text.split('\n') {
        let mut parts = Vec::new();
        words(&Markup::parse(row), style, Level::default(), &mut parts);
        let mut whole: Vec<(String, f64)> = Vec::new();
        for (part, w) in parts {
            match whole.last_mut() {
                Some(last) if !last.0.ends_with(' ') => {
                    last.0.push_str(&part);
                    last.1 += w;
                }
                _ => whole.push((part, w)),
            }
        }
        let (mut line, mut used, mut pending, mut bury) = (String::new(), 0.0, 0usize, false);
        for (word, w) in whole {
            if nm(used + pending as f64 * space + w) > nm(room) && pending > 0 {
                rows.push(std::mem::take(&mut line));
                (used, pending, bury) = (0.0, 0, true);
            }
            if word == " " {
                pending += 1;
                continue;
            }
            if !std::mem::take(&mut bury) {
                line.push_str(&" ".repeat(pending));
                used += pending as f64 * space;
            }
            let bare = word.strip_suffix(' ');
            line.push_str(bare.unwrap_or(&word));
            pending = usize::from(bare.is_some());
            used += w;
        }
        rows.push(line);
    }
    rows.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAIN: Style = Style {
        w: 1.0, h: 1.0, pen: 0.0, shift: 0.0, italic: false, mirror: false, across: Align::Start, down: Align::Start, angle: 0.0, spacing: 1.0,
    };

    #[test]
    fn the_font_is_whole() {
        assert_eq!(font().len(), 0x2600 - 0x20);
        assert_eq!(glyph('A'), Some(&b"I[MUWU RK[RFY["[..]));
        assert_eq!(glyph('\u{3b1}'), Some(&b"H]YMVWUYTZR[P[NZMYLVLRMONNPMRMTNUOVQWXXZZ["[..]));
        assert!(font().iter().all(|g| g.len() >= 2 && g.len() % 2 == 0));
        assert!(readable("Ångström Ω €") && !readable("電") && !readable("😀"));
    }

    #[test]
    fn markup_needs_its_end() {
        let text = |t: &str| Node::Text(t.to_string());
        assert_eq!(Markup::parse("a~{B}c"), [text("a"), Node::Group('~', vec![text("B")]), text("c")]);
        assert_eq!(Markup::parse("~{B"), [text("~{B")]);
        assert_eq!(Markup::parse("x_{a^{b}}"), [text("x"), Node::Group('_', vec![text("a"), Node::Group('^', vec![text("b")])])]);
        assert_eq!(Markup::parse("~{${X}Y}"), [Node::Group('~', vec![text("${X}Y")])]);
        // Every start is tried only once.
        Markup::parse(&"~{".repeat(5000));
    }

    #[test]
    fn long_lines_break_at_spaces() {
        let one = run("ab", 0.0, &PLAIN, Level::default(), &mut Vec::new());
        assert_eq!(wrap("ab ab ab", one * 1.5, &PLAIN), "ab\nab\nab");
        assert_eq!(wrap("ab ab\nab", one * 9.0, &PLAIN), "ab ab\nab");
        assert_eq!(wrap("abab", one, &PLAIN), "abab");
        // Exactly as wide as the room, but not in whole nanometres.
        assert_eq!(wrap("_ / }", 4.8, &Style { w: 1.2, ..PLAIN }), "_ /\n}");
        assert_eq!(wrap("ab   \ncd", 1.5, &PLAIN), "ab\ncd");
        assert_eq!(wrap("a  ~{b}", 100.0, &PLAIN), "a ~{b}");
    }
}
