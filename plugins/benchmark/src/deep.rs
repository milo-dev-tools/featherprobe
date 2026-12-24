//! Optional comparisons use the same CPU kernel and memory footprint as the
//! single-thread and copy tests. They never enter the composite score.
use super::{cpu_ops_until, row, Row, MEM_BUFFER_BYTES, MIB};
use std::hint::black_box;
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

type Sample = Result<f64, &'static str>;
const SKIPPED: &str = "not_selected";

pub(super) struct Measurement {
    pub multi: Result<(u8, f64), &'static str>,
    pub memory: [Sample; 3],
}

impl Measurement {
    pub fn append(self, rows: &mut Vec<Row>) {
        let mut metric = |kind, sample: Sample, unit: &'static str| {
            rows.push(match sample {
                Ok(n) => row(kind, Some(n), "ok", unit),
                Err(reason) => row(kind, None, "unavailable", reason),
            });
        };
        metric(
            "cpu_threads",
            self.multi.map(|(n, _)| f64::from(n)),
            "threads",
        );
        metric("cpu_multi_ops", self.multi.map(|(_, ops)| ops), "ops/s");
        let [read, write, latency] = self.memory;
        metric("memory_read_mib_s", read, "MiB/s");
        metric("memory_write_mib_s", write, "MiB/s");
        metric("memory_latency_ns", latency, "ns");
    }
}

// available_parallelism can round a fractional cgroup CPU quota up to one.
// The quota is reported separately. Use the inherited mask for placement.
#[cfg(target_os = "linux")]
pub(super) fn affinity() -> Option<usize> {
    // SAFETY: the kernel receives a writable CPU set of the specified size.
    unsafe {
        let mut mask = std::mem::zeroed::<libc::cpu_set_t>();
        if libc::sched_getaffinity(0, std::mem::size_of_val(&mask), &mut mask) != 0 {
            return None;
        }
        let count = libc::CPU_COUNT(&mask);
        (count > 0).then_some(count as usize)
    }
}

#[cfg(not(target_os = "linux"))]
pub(super) fn affinity() -> Option<usize> {
    thread::available_parallelism().ok().map(usize::from)
}

// A worker that never entered the shared time window must invalidate the
// comparison, even though the standalone baseline always runs one batch.
fn parallel_ops_until(deadline: Instant) -> u64 {
    if Instant::now() >= deadline {
        return 0;
    }
    cpu_ops_until(deadline)
}

pub(super) fn multi(
    threads: u8,
    duration: Duration,
    deadline: Instant,
) -> Result<(u8, f64), &'static str> {
    if threads == 1 {
        return Err(SKIPPED);
    }
    if affinity().ok_or("affinity_unknown")? < usize::from(threads) {
        return Err("insufficient_cpus");
    }
    let gate = Mutex::new(None);
    thread::scope(|scope| {
        // Workers wait until all N-1 launches succeed. If spawn fails, the
        // lock drops with None so existing workers exit before scope joins.
        let mut start = gate.lock().unwrap();
        let mut workers = Vec::with_capacity(usize::from(threads - 1));
        for _ in 1..threads {
            let worker = thread::Builder::new()
                .stack_size(256 * 1024)
                .spawn_scoped(scope, || {
                    let end = *gate.lock().unwrap();
                    end.map(parallel_ops_until).unwrap_or(0)
                })
                .map_err(|_| "thread_unavailable")?;
            workers.push(worker);
        }
        let begin = Instant::now();
        let end = begin + duration;
        if end > deadline {
            return Err("timeout");
        }
        *start = Some(end);
        drop(start);

        // Main thread is one of the N participants. Share a single wall
        // clock window, including time spent throttled or descheduled.
        let mut ops = parallel_ops_until(end);
        for worker in workers {
            let count = worker.join().map_err(|_| "thread_unavailable")?;
            if count == 0 || ops == 0 {
                return Err("timeout");
            }
            ops += count;
        }
        Ok((threads, ops as f64 / begin.elapsed().as_secs_f64()))
    })
}

// One entry per 64 bytes of the 16 MiB buffer. Independent accumulators
// allow the compiler to vectorize a read pass. Every word is consumed.
type Line = [u64; 8];
fn read_pass(lines: &[Line]) {
    let mut sums = [0u64; 8];
    for line in black_box(lines) {
        for (sum, word) in sums.iter_mut().zip(line) {
            *sum = sum.wrapping_add(*word);
        }
    }
    black_box(sums);
}

// Insert each new index after a pseudorandom earlier one. This constructs
// exactly one cycle, covering every entry without a second index array.
fn build_cycle(lines: &mut [Line]) {
    let mut rng = 0xA3C5_9AC3_1ED0_23B7u64;
    lines[0][0] = 0;
    for i in 1..lines.len() {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        let j = rng as usize % i;
        lines[i][0] = lines[j][0];
        lines[j][0] = i as u64;
    }
}

fn rate(duration: Duration, deadline: Instant, mut batch: impl FnMut()) -> Sample {
    let start = Instant::now();
    let end = start + duration;
    if end > deadline {
        return Err("timeout");
    }
    let mut count = 0u64;
    loop {
        batch();
        count += 1;
        if Instant::now() >= end {
            return Ok(count as f64 / start.elapsed().as_secs_f64());
        }
    }
}

pub(super) fn memory(enabled: bool, duration: Duration, deadline: Instant) -> [Sample; 3] {
    if !enabled {
        return [Err(SKIPPED); 3];
    }
    if Instant::now() + duration > deadline {
        return [Err("timeout"); 3];
    }
    let n = MEM_BUFFER_BYTES / std::mem::size_of::<Line>();
    let mut lines = Vec::new();
    if lines.try_reserve_exact(n).is_err() {
        return [Err("alloc_failed"); 3];
    }
    // Fault pages in before measuring. The copy buffer has been released.
    lines.resize(n, [0x4141_4141_4141_4141; 8]);
    let mib = MEM_BUFFER_BYTES as f64 / MIB as f64;
    let read = rate(duration, deadline, || read_pass(&lines)).map(|r| r * mib);
    let mut pattern = 0u64;
    let write = rate(duration, deadline, || {
        pattern = !pattern;
        lines.fill([pattern; 8]);
        black_box(&lines);
    })
    .map(|r| r * mib);
    if Instant::now() + duration > deadline {
        return [read, write, Err("timeout")];
    }
    build_cycle(&mut lines);
    let mut index = 0;
    const LOADS: usize = 4096;
    let latency = rate(duration, deadline, || {
        // Each load must finish before the next address is known.
        for _ in 0..LOADS {
            index = lines[index][0] as usize;
        }
        black_box(index);
    })
    .map(|r| 1e9 / (r * LOADS as f64));
    [read, write, latency]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dependency_chain_visits_every_line_once() {
        let mut lines = vec![[0; 8]; 4096];
        build_cycle(&mut lines);
        let mut visited = vec![false; lines.len()];
        let mut next = 0;
        for _ in 0..lines.len() {
            assert!(!visited[next]);
            visited[next] = true;
            next = lines[next][0] as usize;
        }
        assert_eq!(next, 0);
        assert!(lines
            .iter()
            .enumerate()
            .any(|(i, line)| line[0] as usize != i + 1));
    }

    #[test]
    fn late_start_preserves_only_the_single_thread_baseline() {
        let expired = Instant::now();
        assert_eq!(cpu_ops_until(expired), 1_000_000);
        assert_eq!(parallel_ops_until(expired), 0);
    }

    #[test]
    fn skipped_and_deadline_are_distinct() {
        let duration = Duration::from_secs(1);
        let end = Instant::now();
        assert_eq!(multi(1, duration, end), Err(SKIPPED));
        assert_eq!(memory(false, duration, end), [Err(SKIPPED); 3]);
        assert_eq!(memory(true, duration, end), [Err("timeout"); 3]);
        // An expired gate after spawn must release the waiting threads too.
        if affinity().is_some_and(|n| n >= 2) {
            assert_eq!(multi(2, duration, end), Err("timeout"));
        }
    }
}
