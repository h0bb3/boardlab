// SPDX-License-Identifier: GPL-3.0-only
// Part of freerouting-rs (derived from Freerouting v1.9.0, GPLv3).
// Added 2026-12-17: opt-in timestamped progress trace (t640 speed work).

//! Opt-in timestamped progress trace (`FR_TRACE=1` in the environment).
//!
//! Prints one line per finished pass of every worker with the wall time since process start,
//! so the time at which a given quality (open, vias, length) is first reached can be read off.
//! It only reads state: routing results are identical with and without it.

use std::cell::Cell;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::Instant;

static T0: OnceLock<Instant> = OnceLock::new();
static ON: OnceLock<bool> = OnceLock::new();
/// Maze-search heap pops and finished connection searches (work counters, summed over threads).
pub static EXPANSIONS: AtomicU64 = AtomicU64::new(0);
pub static SEARCHES: AtomicU64 = AtomicU64::new(0);

thread_local! {
    static WID: Cell<i32> = const { Cell::new(-1) };
    static MUTED: Cell<bool> = const { Cell::new(false) };
    static MY_EXPANSIONS: Cell<u64> = const { Cell::new(0) };
}

/// Maze-search heap pops of the current thread so far: a measure of work that does not depend
/// on the clock or on what else the machine does.
pub fn my_expansions() -> u64 {
    MY_EXPANSIONS.with(|c| c.get())
}

/// Silence (or restore) the trace of the current thread, for work that is not part of the
/// board's own timeline. Returns the previous setting.
pub fn mute(m: bool) -> bool {
    MUTED.with(|c| c.replace(m))
}

pub fn init() {
    T0.get_or_init(Instant::now);
    ON.get_or_init(|| std::env::var_os("FR_TRACE").is_some());
}

#[inline]
pub fn on() -> bool {
    *ON.get().unwrap_or(&false) && !MUTED.with(|c| c.get())
}

/// Label the current thread's trace lines with a worker id.
pub fn set_worker(w: i32) {
    WID.with(|c| c.set(w));
}

pub fn secs() -> f64 {
    T0.get().map(|t| t.elapsed().as_secs_f64()).unwrap_or(0.0)
}

/// Searches by outcome: 0 = target reached, 1 = queue exhausted, 2 = expansion cap hit.
pub static OUTCOME_N: [AtomicU64; 3] = [AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0)];
pub static OUTCOME_EXP: [AtomicU64; 3] = [AtomicU64::new(0), AtomicU64::new(0), AtomicU64::new(0)];

#[inline]
pub fn count_search(expansions: usize, outcome: usize) {
    EXPANSIONS.fetch_add(expansions as u64, Ordering::Relaxed);
    MY_EXPANSIONS.with(|c| c.set(c.get() + expansions as u64));
    SEARCHES.fetch_add(1, Ordering::Relaxed);
    OUTCOME_N[outcome].fetch_add(1, Ordering::Relaxed);
    OUTCOME_EXP[outcome].fetch_add(expansions as u64, Ordering::Relaxed);
}

/// One line to stderr in one write. `eprintln!` hands an unbuffered stderr every piece of its
/// format string by itself: the three lines of a run were some hundred system calls.
pub fn eline(args: std::fmt::Arguments) {
    use std::io::Write;
    let mut line = std::fmt::format(args);
    line.push('\n');
    let _ = std::io::stderr().write_all(line.as_bytes());
}

/// Resident set size of this process in MB, where the system tells (Linux `/proc`).
pub fn rss_mb() -> Option<f64> {
    let s = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = s.lines().find(|l| l.starts_with("VmRSS:"))?;
    let kb: f64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb / 1024.0)
}

/// `@   12.345 w0 <stage> open=.. vias=.. len=..mm <extra> rss=..`
pub fn emit(stage: &str, open: usize, vias: usize, len_mm: f64, extra: &str) {
    if !on() {
        return;
    }
    let w = WID.with(|c| c.get());
    let wl = if w < 0 { "main".to_string() } else { format!("w{w}") };
    eprintln!(
        "@ {:8.3} {:4} {:<10} open={} vias={} len={:.2}mm {} rss={:.1}",
        secs(),
        wl,
        stage,
        open,
        vias,
        len_mm,
        extra,
        rss_mb().unwrap_or(0.0)
    );
}

pub fn emit_counters(stage: &str) {
    if !on() {
        return;
    }
    eprintln!(
        "@ {:8.3} main {:<10} searches={} expansions={} | found n={} exp={} | exhausted n={} exp={} | capped n={} exp={}",
        secs(),
        stage,
        SEARCHES.load(Ordering::Relaxed),
        EXPANSIONS.load(Ordering::Relaxed),
        OUTCOME_N[0].load(Ordering::Relaxed),
        OUTCOME_EXP[0].load(Ordering::Relaxed),
        OUTCOME_N[1].load(Ordering::Relaxed),
        OUTCOME_EXP[1].load(Ordering::Relaxed),
        OUTCOME_N[2].load(Ordering::Relaxed),
        OUTCOME_EXP[2].load(Ordering::Relaxed)
    );
}
