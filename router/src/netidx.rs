// SPDX-License-Identifier: GPL-3.0-only
// Part of freerouting-rs (derived from Freerouting v1.9.0, GPLv3).
// Added 2026-12-17: per-net item index and connectivity cache (t640 speed work).

//! Per-net item index and connectivity cache.
//!
//! Pure bookkeeping: everything here returns exactly what a full scan over `board.items`
//! (ascending item id) would return, only without the scan. `Board::insert_item` and
//! `Board::remove_item` are the only writers, so the index can never drift from the items.

use std::sync::Mutex;

/// Marks a net whose tail-free state is unknown (see `Board::remove_trace_tails`).
pub const TAILS_UNKNOWN: u64 = u64::MAX;

#[derive(Clone, Default)]
struct CachedNet {
    valid: bool,
    version: u64,
    comps: Vec<Vec<usize>>,
    /// Components holding at least one Pin or ConductionArea (what `open_connection_count` counts).
    pin_comps: u32,
}

#[derive(Default)]
pub struct NetIndex {
    /// Ascending ids of the alive items of each net (index = net_no; only nets >= 1 are tracked).
    items: Vec<Vec<u32>>,
    /// Bumped on every insert/remove of an item of the net (starts at 1).
    version: Vec<u64>,
    /// Version at which the net was last proven free of orphans and dangling tails.
    tails_clean: Vec<u64>,
    cache: Mutex<Vec<CachedNet>>,
}

impl Clone for NetIndex {
    fn clone(&self) -> Self {
        let cache = self.cache.lock().map(|g| g.clone()).unwrap_or_default();
        Self {
            items: self.items.clone(),
            version: self.version.clone(),
            tails_clean: self.tails_clean.clone(),
            cache: Mutex::new(cache),
        }
    }
}

impl NetIndex {
    #[inline]
    fn ensure(&mut self, n: usize) {
        if n >= self.items.len() {
            self.items.resize_with(n + 1, Vec::new);
            self.version.resize(n + 1, 1);
            self.tails_clean.resize(n + 1, TAILS_UNKNOWN);
        }
    }

    /// Record that item `id` of `net_no` became alive.
    #[inline]
    pub fn on_insert(&mut self, net_no: i32, id: usize) {
        if net_no <= 0 {
            return;
        }
        let n = net_no as usize;
        self.ensure(n);
        let v = &mut self.items[n];
        let id32 = id as u32;
        match v.last() {
            Some(&last) if last >= id32 => {
                if let Err(pos) = v.binary_search(&id32) {
                    v.insert(pos, id32);
                }
            }
            _ => v.push(id32),
        }
        self.version[n] += 1;
    }

    /// Record that item `id` of `net_no` was removed.
    #[inline]
    pub fn on_remove(&mut self, net_no: i32, id: usize) {
        if net_no <= 0 {
            return;
        }
        let n = net_no as usize;
        self.ensure(n);
        let v = &mut self.items[n];
        if let Ok(pos) = v.binary_search(&(id as u32)) {
            v.remove(pos);
        }
        self.version[n] += 1;
    }

    /// Ascending ids of the alive items of `net_no` (empty for `net_no <= 0`).
    #[inline]
    pub fn items_of(&self, net_no: i32) -> &[u32] {
        if net_no <= 0 {
            return &[];
        }
        self.items.get(net_no as usize).map(|v| v.as_slice()).unwrap_or(&[])
    }

    #[inline]
    pub fn version_of(&self, net_no: i32) -> u64 {
        if net_no <= 0 {
            return 0;
        }
        self.version.get(net_no as usize).copied().unwrap_or(1)
    }

    /// Drop every cached result (call after editing anything connectivity depends on other than
    /// the items themselves: plane layers, padstacks).
    pub fn invalidate_all(&mut self) {
        for v in &mut self.version {
            *v += 1;
        }
        self.tails_clean.fill(TAILS_UNKNOWN);
    }

    #[inline]
    pub fn tails_clean(&self, net_no: i32) -> bool {
        if net_no <= 0 {
            return false;
        }
        let n = net_no as usize;
        match (self.tails_clean.get(n), self.version.get(n)) {
            (Some(&c), Some(&v)) => c == v,
            _ => false,
        }
    }

    #[inline]
    pub fn set_tails_clean(&mut self, net_no: i32, clean: bool) {
        if net_no <= 0 {
            return;
        }
        let n = net_no as usize;
        self.ensure(n);
        self.tails_clean[n] = if clean { self.version[n] } else { TAILS_UNKNOWN };
    }

    /// Cached connected components of `net_no`, if still current.
    pub fn cached_comps(&self, net_no: i32) -> Option<Vec<Vec<usize>>> {
        if net_no <= 0 {
            return None;
        }
        let n = net_no as usize;
        let ver = *self.version.get(n)?;
        let g = self.cache.lock().ok()?;
        let e = g.get(n)?;
        if e.valid && e.version == ver {
            Some(e.comps.clone())
        } else {
            None
        }
    }

    /// Cached count of components holding a Pin/ConductionArea, if still current.
    pub fn cached_pin_comps(&self, net_no: i32) -> Option<u32> {
        if net_no <= 0 {
            return None;
        }
        let n = net_no as usize;
        let ver = *self.version.get(n)?;
        let g = self.cache.lock().ok()?;
        let e = g.get(n)?;
        if e.valid && e.version == ver {
            Some(e.pin_comps)
        } else {
            None
        }
    }

    pub fn store(&self, net_no: i32, comps: &[Vec<usize>], pin_comps: u32) {
        if net_no <= 0 {
            return;
        }
        let n = net_no as usize;
        let Some(&ver) = self.version.get(n) else {
            return;
        };
        if let Ok(mut g) = self.cache.lock() {
            if g.len() <= n {
                g.resize_with(n + 1, CachedNet::default);
            }
            let e = &mut g[n];
            e.valid = true;
            e.version = ver;
            e.comps = comps.to_vec();
            e.pin_comps = pin_comps;
        }
    }
}
