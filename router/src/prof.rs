// SPDX-License-Identifier: GPL-3.0-only
// Part of freerouting-rs (derived from Freerouting v1.9.0, GPLv3).
// Added 2026-12-18: opt-in sampling profiler for development builds (t651 speed work).

//! Sampling profiler for development builds: `RUSTFLAGS="--cfg fr_prof -C force-frame-pointers=yes -g"`
//! and `FR_PROF=<file>` in the environment. Not part of a normal build (`start` is then empty).
//!
//! For machines where `perf` is not open to ordinary users. A CPU-time timer (`ITIMER_PROF`,
//! 1 kHz of process CPU time by default, `FR_PROF_HZ`) raises `SIGPROF` in a running thread; the
//! handler walks the frame pointers of that thread and stores the return addresses. At exit
//! the samples go to `<file>` (binary, see `dump`) and the memory map to `<file>.maps`;
//! `compare/bench_t651/prof_report.py` turns them into function tables with `addr2line`.
//! The handler only reads: memory through `process_vm_readv`, so a register that holds no
//! frame pointer ends the walk instead of the process.

#[cfg(all(fr_prof, target_os = "linux", target_arch = "x86_64"))]
mod imp {
    use std::sync::atomic::{AtomicPtr, AtomicUsize, Ordering};
    use std::sync::OnceLock;

    const DEPTH: usize = 48;
    /// One record: thread id, number of addresses, the addresses (innermost first).
    const REC: usize = DEPTH + 2;
    const MAX_SAMPLES: usize = 500_000;

    static BUF: AtomicPtr<u64> = AtomicPtr::new(std::ptr::null_mut());
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    static PATH: OnceLock<std::path::PathBuf> = OnceLock::new();

    /// glibc's `struct sigaction` on x86-64.
    #[repr(C)]
    struct SigAction {
        handler: usize,
        mask: [u64; 16],
        flags: i32,
        restorer: usize,
    }
    #[repr(C)]
    struct TimeVal {
        sec: i64,
        usec: i64,
    }
    #[repr(C)]
    struct ITimerVal {
        interval: TimeVal,
        value: TimeVal,
    }
    #[repr(C)]
    struct IoVec {
        base: *mut u8,
        len: usize,
    }

    extern "C" {
        fn sigaction(sig: i32, act: *const SigAction, old: *mut SigAction) -> i32;
        fn setitimer(which: i32, new: *const ITimerVal, old: *mut ITimerVal) -> i32;
        fn process_vm_readv(pid: i32, lvec: *const IoVec, lcnt: usize, rvec: *const IoVec, rcnt: usize, flags: usize)
            -> isize;
        fn getpid() -> i32;
        fn gettid() -> i32;
        fn atexit(f: extern "C" fn()) -> i32;
        fn __errno_location() -> *mut i32;
    }
    const SIGPROF: i32 = 27;
    const ITIMER_PROF: i32 = 2;
    const SA_SIGINFO: i32 = 4;
    const SA_RESTART: i32 = 0x1000_0000;
    /// Offsets of the saved registers in glibc's `ucontext_t` on x86-64 (`uc_mcontext.gregs`).
    const UC_GREGS: usize = 40;
    const REG_RBP: usize = 10;
    const REG_RSP: usize = 15;
    const REG_RIP: usize = 16;

    extern "C" fn on_sigprof(_sig: i32, _info: *mut u8, uctx: *mut u8) {
        let buf = BUF.load(Ordering::Relaxed);
        if buf.is_null() || uctx.is_null() {
            return;
        }
        let i = NEXT.fetch_add(1, Ordering::Relaxed);
        if i >= MAX_SAMPLES {
            return;
        }
        // SAFETY: `uctx` is the ucontext the kernel passed; the record lies inside the buffer
        // (`i < MAX_SAMPLES`) and belongs to this handler call alone; foreign memory is read
        // only through `process_vm_readv`, which fails instead of faulting.
        unsafe {
            let errno_p = __errno_location();
            let saved_errno = *errno_p;
            let greg = |n: usize| *(uctx.add(UC_GREGS + 8 * n) as *const u64);
            let (mut fp, sp, ip) = (greg(REG_RBP), greg(REG_RSP), greg(REG_RIP));
            let rec = buf.add(i * REC);
            *rec.add(2) = ip;
            let mut n = 1usize;
            let pid = getpid();
            while n < DEPTH {
                if fp < sp || fp & 7 != 0 || fp - sp > (64 << 20) {
                    break;
                }
                let mut pair = [0u64; 2];
                let l = IoVec { base: pair.as_mut_ptr() as *mut u8, len: 16 };
                let r = IoVec { base: fp as *mut u8, len: 16 };
                if process_vm_readv(pid, &l, 1, &r, 1, 0) != 16 || pair[1] < 4096 {
                    break;
                }
                *rec.add(2 + n) = pair[1];
                n += 1;
                if pair[0] <= fp {
                    break;
                }
                fp = pair[0];
            }
            *rec = gettid() as u64;
            *rec.add(1) = n as u64;
            *errno_p = saved_errno;
        }
    }

    /// Writes `<file>`: the magic `FRPROF1\n`, the record length as u64, then the records
    /// (little-endian u64 words: thread id, address count, addresses innermost first).
    extern "C" fn dump() {
        let zero = ITimerVal { interval: TimeVal { sec: 0, usec: 0 }, value: TimeVal { sec: 0, usec: 0 } };
        // SAFETY: a valid itimerval; stops the timer.
        unsafe {
            setitimer(ITIMER_PROF, &zero, std::ptr::null_mut());
        }
        let buf = BUF.swap(std::ptr::null_mut(), Ordering::SeqCst);
        let Some(path) = PATH.get() else { return };
        if buf.is_null() {
            return;
        }
        let n = NEXT.load(Ordering::SeqCst).min(MAX_SAMPLES);
        let mut out: Vec<u8> = Vec::with_capacity(16 + n * REC * 8);
        out.extend_from_slice(b"FRPROF1\n");
        out.extend_from_slice(&(REC as u64).to_le_bytes());
        // SAFETY: the buffer holds MAX_SAMPLES records and no handler writes any more.
        let words = unsafe { std::slice::from_raw_parts(buf, n * REC) };
        for w in words {
            out.extend_from_slice(&w.to_le_bytes());
        }
        let _ = std::fs::write(path, out);
        if let Ok(maps) = std::fs::read("/proc/self/maps") {
            let mut p = path.clone().into_os_string();
            p.push(".maps");
            let _ = std::fs::write(p, maps);
        }
        eprintln!("prof: {n} samples -> {}", path.display());
    }

    pub fn start() {
        let Some(path) = std::env::var_os("FR_PROF") else { return };
        let hz: i64 = std::env::var("FR_PROF_HZ").ok().and_then(|v| v.parse().ok()).unwrap_or(1000);
        let usec = (1_000_000 / hz.clamp(10, 20_000)).max(50);
        let _ = PATH.set(path.into());
        // Zeroed memory that the system maps on first touch: only the samples taken cost RAM.
        let v: Vec<u64> = vec![0u64; MAX_SAMPLES * REC];
        BUF.store(Box::leak(v.into_boxed_slice()).as_mut_ptr(), Ordering::SeqCst);
        let act = SigAction { handler: on_sigprof as *const () as usize, mask: [0; 16], flags: SA_SIGINFO | SA_RESTART, restorer: 0 };
        let tv = ITimerVal { interval: TimeVal { sec: 0, usec }, value: TimeVal { sec: 0, usec } };
        // SAFETY: valid structures of the layouts libc expects; the handler is async-signal-safe
        // (atomics and system calls only).
        unsafe {
            if sigaction(SIGPROF, &act, std::ptr::null_mut()) != 0 {
                return;
            }
            atexit(dump);
            setitimer(ITIMER_PROF, &tv, std::ptr::null_mut());
        }
    }
}

#[cfg(not(all(fr_prof, target_os = "linux", target_arch = "x86_64")))]
mod imp {
    #[inline]
    pub fn start() {}
}

pub use imp::start;
