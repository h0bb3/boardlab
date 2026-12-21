// SPDX-License-Identifier: GPL-3.0-only
// Derived from freerouting-rs (066f806), GPL-3.0-only.
//! Which CPU a worker thread runs on, where a rule decides that better than the scheduler.
//!
//! Two hyperthreads of one core run at about 60 % each, so on a CPU set with fewer physical
//! cores than busy workers, two workers share a core, and which two is the scheduler's choice
//! from run to run. The Cooperative Island is a race between its workers; who is slow changes
//! who wins it (see AGENTS.md). This module lets the caller decide who shares.
//!
//! Linux only, through two libc calls that `std` links anyway. Elsewhere, and whenever the
//! system does not answer, the functions report nothing and change nothing, and the scheduler
//! decides as before. A pinned thread stays on its CPU also when something else takes that CPU.

#[cfg(target_os = "linux")]
mod imp {
    /// The kernel's CPU mask is an array of `unsigned long`, which is `usize` on Linux.
    const WORD_BITS: usize = usize::BITS as usize;
    /// Room for 1024 CPUs, the size of glibc's `cpu_set_t`.
    const SET_WORDS: usize = 1024 / WORD_BITS;
    type CpuSet = [usize; SET_WORDS];

    extern "C" {
        fn sched_getaffinity(pid: i32, cpusetsize: usize, mask: *mut usize) -> i32;
        fn sched_setaffinity(pid: i32, cpusetsize: usize, mask: *const usize) -> i32;
    }

    /// The CPUs the calling thread may run on.
    pub fn allowed_cpus() -> Option<Vec<usize>> {
        let mut set: CpuSet = [0; SET_WORDS];
        // SAFETY: the buffer has the size that is passed and the alignment of `unsigned long`;
        // pid 0 is the calling thread.
        let rc = unsafe { sched_getaffinity(0, std::mem::size_of::<CpuSet>(), set.as_mut_ptr()) };
        if rc != 0 {
            return None;
        }
        let cpus: Vec<usize> =
            (0..SET_WORDS * WORD_BITS).filter(|&c| set[c / WORD_BITS] & (1 << (c % WORD_BITS)) != 0).collect();
        if cpus.is_empty() {
            None
        } else {
            Some(cpus)
        }
    }

    /// Restrict the calling thread to one CPU.
    pub fn pin_current_thread(cpu: usize) -> bool {
        if cpu >= SET_WORDS * WORD_BITS {
            return false;
        }
        let mut set: CpuSet = [0; SET_WORDS];
        set[cpu / WORD_BITS] |= 1 << (cpu % WORD_BITS);
        // SAFETY: the buffer has the size that is passed and is only read; pid 0 is the calling
        // thread.
        unsafe { sched_setaffinity(0, std::mem::size_of::<CpuSet>(), set.as_ptr()) == 0 }
    }

    /// The highest clock frequency of `cpu` in kHz, 0 when the system does not say.
    pub fn max_khz(cpu: usize) -> u64 {
        let path = format!("/sys/devices/system/cpu/cpu{cpu}/cpufreq/cpuinfo_max_freq");
        std::fs::read_to_string(path).ok().and_then(|t| t.trim().parse().ok()).unwrap_or(0)
    }

    /// The lowest-numbered hyperthread of the core `cpu` belongs to: a name for that core.
    pub fn core_of(cpu: usize) -> Option<usize> {
        let path = format!("/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list");
        let text = std::fs::read_to_string(path).ok()?;
        // "0,5" or "1-2": the first number is the lowest sibling.
        let first = text.trim().split([',', '-']).next()?;
        first.parse().ok()
    }
}

#[cfg(not(target_os = "linux"))]
mod imp {
    pub fn allowed_cpus() -> Option<Vec<usize>> {
        None
    }
    pub fn pin_current_thread(_cpu: usize) -> bool {
        false
    }
    pub fn core_of(_cpu: usize) -> Option<usize> {
        None
    }
    pub fn max_khz(_cpu: usize) -> u64 {
        0
    }
}

pub use imp::pin_current_thread;

/// The CPUs this thread may use, grouped by physical core, each core with its highest clock
/// frequency in kHz (0 if unknown). `None` when the system does not say.
pub fn allowed_cores() -> Option<Vec<(Vec<usize>, u64)>> {
    let cpus = imp::allowed_cpus()?;
    let mut cores: Vec<(usize, Vec<usize>, u64)> = Vec::new();
    for c in cpus {
        let core = imp::core_of(c)?;
        match cores.iter_mut().find(|(k, _, _)| *k == core) {
            Some((_, v, _)) => v.push(c),
            None => cores.push((core, vec![c], imp::max_khz(c))),
        }
    }
    Some(cores.into_iter().map(|(_, v, f)| (v, f)).collect())
}

/// One CPU for each of `n` workers, for a CPU set that has fewer physical cores than workers
/// but a CPU for each. Entry `i` is the CPU of the worker with rank `i`. The first ranks get a
/// core to themselves, the fastest core first; the ranks after them share the remaining cores,
/// those that follow each other the same core. `None` when every worker can have a core of its
/// own (the scheduler spreads them), when there are more workers than CPUs (they take turns
/// whatever is done), or when the system does not say.
pub fn plan_cores(n: usize) -> Option<Vec<usize>> {
    let cores = allowed_cores()?;
    plan_from_cores(&cores, n)
}

fn plan_from_cores(cores: &[(Vec<usize>, u64)], n: usize) -> Option<Vec<usize>> {
    let total: usize = cores.iter().map(|c| c.0.len()).sum();
    if n <= cores.len() || n > total {
        return None;
    }
    // The cores from the fastest to the slowest. Of two equally fast cores, the one with fewer
    // CPUs in the set first: no other thread of the process can land beside its worker.
    let mut order: Vec<usize> = (0..cores.len()).collect();
    order.sort_by_key(|&i| (std::cmp::Reverse(cores[i].1), cores[i].0.len()));
    // How many workers each core takes: one each, then one more at a time on the cores with
    // room, the slowest first, until every worker has a place.
    let mut load = vec![1usize; cores.len()];
    let mut placed = cores.len();
    while placed < n {
        let before = placed;
        for &i in order.iter().rev() {
            if placed < n && load[i] < cores[i].0.len() {
                load[i] += 1;
                placed += 1;
            }
        }
        if placed == before {
            return None;
        }
    }
    // The first ranks take the cores that stay single. Then come the shared cores, each with
    // its workers in a row, so that ranks that follow each other share a core.
    let mut plan: Vec<usize> = order.iter().filter(|&&i| load[i] == 1).map(|&i| cores[i].0[0]).collect();
    for &i in &order {
        if load[i] > 1 {
            plan.extend(cores[i].0.iter().take(load[i]));
        }
    }
    Some(plan)
}

#[cfg(test)]
mod tests {
    use super::plan_from_cores;

    /// The bench slot: CPU 0 (4.5 GHz) and CPU 3 (4.8 GHz) are cores of their own, CPU 1 and 2
    /// are the two hyperthreads of one core.
    fn slot() -> Vec<(Vec<usize>, u64)> {
        vec![(vec![0], 4_500_000), (vec![1, 2], 4_800_000), (vec![3], 4_800_000)]
    }

    #[test]
    fn four_workers_on_three_cores_share_the_double_one() {
        assert_eq!(plan_from_cores(&slot(), 4), Some(vec![3, 0, 1, 2]));
    }

    #[test]
    fn a_core_for_each_worker_or_too_few_cpus_give_no_plan() {
        assert_eq!(plan_from_cores(&slot(), 3), None);
        assert_eq!(plan_from_cores(&slot(), 2), None);
        assert_eq!(plan_from_cores(&slot(), 5), None);
    }

    #[test]
    fn equally_fast_cores_keep_their_order() {
        let cores = vec![(vec![0], 0), (vec![1, 2], 0), (vec![3], 0)];
        assert_eq!(plan_from_cores(&cores, 4), Some(vec![0, 3, 1, 2]));
    }

    #[test]
    fn on_two_double_cores_the_ranks_share_two_and_two() {
        let cores = vec![(vec![0, 1], 0), (vec![2, 3], 0)];
        assert_eq!(plan_from_cores(&cores, 4), Some(vec![0, 1, 2, 3]));
        assert_eq!(plan_from_cores(&cores, 3), Some(vec![0, 2, 3]));
        assert_eq!(plan_from_cores(&cores, 2), None);
    }

    #[test]
    fn cores_with_four_threads_give_every_worker_a_cpu() {
        assert_eq!(plan_from_cores(&[(vec![0, 1, 2, 3], 0)], 3), Some(vec![0, 1, 2]));
        let two = vec![(vec![0, 1, 2, 3], 0), (vec![4, 5, 6, 7], 0)];
        assert_eq!(plan_from_cores(&two, 6), Some(vec![0, 1, 2, 4, 5, 6]));
        assert_eq!(plan_from_cores(&two, 3), Some(vec![0, 4, 5]));
    }
}
