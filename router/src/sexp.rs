// SPDX-License-Identifier: GPL-3.0-only
// Derived from Freerouting v1.9.0 (https://github.com/freerouting/freerouting),
// originally authored by Alfons Wirtz and Freerouting contributors (GPLv3).
// Modified 2026-12-16: ported to standalone native Rust CLI (freerouting-rs).
// Modified 2026-12-27: parse_kicad, with control characters and whole characters after an escape.

//! Fast Specctra S-expression tokenizer & parser.
//! Handles `(string_quote ")`, quoted strings with escapes, `#` comments,
//! and Specctra compound pin tokens like `"J3"-"D+"`.

use std::borrow::Cow;

/// An atom borrows its text from the input wherever the input holds it in one piece (no
/// escapes, no compound token): a board file has tens of thousands of atoms, and an owned
/// string for each was a third of the time to read a small board.
#[derive(Debug, Clone)]
pub enum Sexp<'a> {
    Atom(Cow<'a, str>),
    List(Vec<Sexp<'a>>),
}

/// The text of an atom while it is being read: one borrowed piece, or an owned string as soon
/// as there is a second piece or an escape.
struct AtomBuf<'a> {
    first: Option<&'a str>,
    owned: Option<String>,
}

impl<'a> AtomBuf<'a> {
    fn push_str(&mut self, piece: &'a str) {
        if let Some(o) = self.owned.as_mut() {
            o.push_str(piece);
        } else if let Some(f) = self.first.take() {
            let mut o = String::with_capacity(f.len() + piece.len());
            o.push_str(f);
            o.push_str(piece);
            self.owned = Some(o);
        } else {
            self.first = Some(piece);
        }
    }

    fn push(&mut self, c: char) {
        if self.owned.is_none() {
            self.owned = Some(self.first.take().unwrap_or("").to_string());
        }
        self.owned.as_mut().unwrap().push(c);
    }

    fn finish(self) -> Cow<'a, str> {
        match self.owned {
            Some(o) => Cow::Owned(o),
            None => Cow::Borrowed(self.first.unwrap_or("")),
        }
    }
}

impl<'a> Sexp<'a> {
    pub fn as_atom(&self) -> Option<&str> {
        match self {
            Sexp::Atom(s) => Some(s.as_ref()),
            Sexp::List(_) => None,
        }
    }

    pub fn as_list(&self) -> Option<&[Sexp<'a>]> {
        match self {
            Sexp::List(v) => Some(v.as_slice()),
            Sexp::Atom(_) => None,
        }
    }

    pub fn head(&self) -> Option<&str> {
        self.as_list()
            .and_then(|v| v.first())
            .and_then(|x| x.as_atom())
    }

    pub fn is_head(&self, name: &str) -> bool {
        self.head()
            .map(|h| h.eq_ignore_ascii_case(name))
            .unwrap_or(false)
    }

    pub fn find_first(&self, name: &str) -> Option<&Sexp<'a>> {
        self.as_list()?
            .iter()
            .skip(1)
            .find(|c| c.is_head(name))
    }

    pub fn find_all<'s>(&'s self, name: &'s str) -> impl Iterator<Item = &'s Sexp<'a>> {
        let slice: &'s [Sexp<'a>] = self.as_list().unwrap_or(&[]);
        slice.iter().skip(1).filter(move |c| c.is_head(name))
    }

    pub fn as_f64(&self) -> Option<f64> {
        self.as_atom()?.parse::<f64>().ok()
    }

    pub fn as_i32(&self) -> Option<i32> {
        self.as_atom()?.parse::<i32>().ok()
    }
}

pub fn parse(input: &str) -> Result<Vec<Sexp<'_>>, String> {
    parse_with(input, false)
}

/// A KiCad file as KiCad reads it: a backslash can also stand for a new line or a tab.
pub fn parse_kicad(input: &str) -> Result<Vec<Sexp<'_>>, String> {
    parse_with(input, true)
}

/// The router has always read byte by byte after an escape. That decides the size of the keepouts
/// it makes for texts, so its own reading stays as it is.
fn letter(input: &str, i: usize, whole: bool) -> char {
    if whole { input[i..].chars().next().unwrap_or(' ') } else { input.as_bytes()[i] as char }
}

fn parse_with(input: &str, controls: bool) -> Result<Vec<Sexp<'_>>, String> {
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut quote_char: u8 = b'"';

    // The children of every open list lie on one stack, each list's from its mark in `starts`
    // on. A closed list takes its children off as a vector of exactly their number: one
    // allocation per list, where a vector grown child by child took several.
    let mut nodes: Vec<Sexp<'_>> = Vec::with_capacity(256);
    let mut starts: Vec<usize> = Vec::with_capacity(32);

    while i < len {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Top-level '#' comment only (inside lists, KiCad uses unquoted '#PWR01' / '#FLG01' tokens!)
        if b == b'#' && starts.is_empty() {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'(' {
            starts.push(nodes.len());
            i += 1;
            continue;
        }
        if b == b')' {
            let Some(start) = starts.pop() else {
                return Err(format!("Unexpected ')' at byte {i}"));
            };
            let list: Vec<Sexp<'_>> = nodes.drain(start..).collect();
            if list.len() == 2 {
                if let (Some(k), Some(v)) = (list[0].as_atom(), list[1].as_atom()) {
                    if k.eq_ignore_ascii_case("string_quote") && v.len() == 1 {
                        quote_char = v.as_bytes()[0];
                    }
                }
            }
            nodes.push(Sexp::List(list));
            i += 1;
            continue;
        }

        // Special Specctra rule: inside `(string_quote X)`, X is a literal single-character token
        // even if X equals the current quote_char (e.g. `(string_quote ")`).
        let start = starts.last().copied().unwrap_or(0);
        if nodes.len() == start + 1 {
            if let Some(h) = nodes[start].as_atom() {
                if h.eq_ignore_ascii_case("string_quote") {
                    let ch = bytes[i] as char;
                    i += 1;
                    nodes.push(Sexp::Atom(Cow::Owned(ch.to_string())));
                    continue;
                }
            }
        }

        // Parse an atom, allowing compound tokens like `"J3"-"D+"` or `U1-"1"`
        // (adjacent quoted and unquoted chunks with no whitespace or parens between them).
        let mut atom = AtomBuf { first: None, owned: None };
        while i < len {
            let c = bytes[i];
            if c.is_ascii_whitespace() || c == b'(' || c == b')' || (c == b'#' && starts.is_empty()) {
                break;
            }
            if c == quote_char {
                i += 1;
                let start = i;
                let mut has_escape = false;
                while i < len && bytes[i] != quote_char {
                    if bytes[i] == b'\\' && i + 1 < len {
                        if !has_escape {
                            atom.push_str(&input[start..i]);
                            has_escape = true;
                        }
                        i += 1;
                        let c = letter(input, i, controls);
                        atom.push(match c {
                            'n' if controls => '\n',
                            'r' if controls => '\r',
                            't' if controls => '\t',
                            _ => c,
                        });
                        i += if controls { c.len_utf8() } else { 1 };
                    } else {
                        let c = letter(input, i, controls);
                        if has_escape {
                            atom.push(c);
                        }
                        i += if controls { c.len_utf8() } else { 1 };
                    }
                }
                if !has_escape {
                    atom.push_str(&input[start..i]);
                }
                if i < len && bytes[i] == quote_char {
                    i += 1;
                }
                // Only continue into a compound atom if immediately followed by '-' (Specctra pin ref)
                if i < len && bytes[i] == b'-' {
                    continue;
                }
                break;
            } else {
                let start = i;
                while i < len {
                    let ch = bytes[i];
                    if ch.is_ascii_whitespace()
                        || ch == b'('
                        || ch == b')'
                        || (ch == b'#' && starts.is_empty())
                        || ch == quote_char
                    {
                        break;
                    }
                    i += 1;
                }
                atom.push_str(&input[start..i]);
                // Continue if immediately followed by quote_char (e.g. `U1-"D+"` or `-"D+"`)
                if i < len && bytes[i] == quote_char {
                    continue;
                }
                break;
            }
        }
        nodes.push(Sexp::Atom(atom.finish()));
    }

    if !starts.is_empty() {
        return Err(format!("Unclosed '(' ({} open)", starts.len()));
    }
    Ok(nodes)
}

pub fn quote_atom(s: &str) -> String {
    if s.is_empty()
        || s.bytes().any(|b| {
            b.is_ascii_whitespace()
                || b == b'('
                || b == b')'
                || b == b'"'
                || b == b'-'
                || b == b'+'
                || b == b':'
                || b == b'/'
                || b == b'['
                || b == b']'
                || b == b'$'
                || b == b'~'
                || b == b'{'
                || b == b'}'
                || b == b','
                || b == b';'
        })
    {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unquoted_hash_inside_list_does_not_hang() {
        let input = "# top comment
(pcb x (place W2 0 0 front 0 (PN FLOAT#)) (net /bus/P_RST# (pins W2-1)))";
        let parsed = parse(input).expect("parse ok");
        assert_eq!(parsed.len(), 1);
        let pcb = &parsed[0];
        let place = pcb.find_first("place").unwrap();
        let pn = place.find_first("PN").unwrap().as_list().unwrap();
        assert_eq!(pn[1].as_atom(), Some("FLOAT#"));
        let net = pcb.find_first("net").unwrap().as_list().unwrap();
        assert_eq!(net[1].as_atom(), Some("/bus/P_RST#"));
    }
}
