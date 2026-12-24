//! 4 KiB random I/O, one outstanding operation at a time. All offsets are
//! within the already-filled anonymous file; never create or reopen a path.
use std::fs::File;
use std::io;
use std::time::{Duration, Instant};

const BLOCK: usize = 4096;
const OPS: usize = 4096;
const BUDGET: Duration = Duration::from_secs(4);

#[repr(align(4096))]
struct Buffer([u8; BLOCK]);

#[derive(Default)]
pub(super) struct Stats {
    pub ops: usize,
    pub iops: Option<f64>,
    pub p95_us: Option<f64>,
    pub p99_us: Option<f64>,
    pub error: Option<&'static str>,
}

pub(super) struct Measurement {
    pub direct: bool,
    pub read: Stats,
    pub write: Stats,
}

fn summarize(mut times: Vec<Duration>, elapsed: Duration, error: Option<&'static str>) -> Stats {
    let ops = times.len();
    if ops == 0 {
        return Stats {
            error,
            ..Stats::default()
        };
    }
    times.sort_unstable();
    // Nearest rank, including the tail for small samples.
    let percentile = |p: usize| times[(ops * p).div_ceil(100) - 1].as_secs_f64() * 1e6;
    Stats {
        ops,
        iops: Some(ops as f64 / elapsed.as_secs_f64().max(1e-9)),
        p95_us: Some(percentile(95)),
        p99_us: Some(percentile(99)),
        error,
    }
}

// xorshift64 gives a repeatable sequence without allocating an offset table.
fn next(x: &mut u64) -> u64 {
    *x ^= *x << 13;
    *x ^= *x >> 7;
    *x ^= *x << 17;
    *x
}

fn sample(
    size: u64,
    deadline: Instant,
    failure: &'static str,
    mut op: impl FnMut(u64) -> io::Result<usize>,
) -> Stats {
    let mut times = Vec::with_capacity(OPS);
    let mut random = 0xE547_C482_B9D2_0A51;
    let mut error = None;
    let start = Instant::now();
    for _ in 0..OPS {
        let offset = next(&mut random) % (size / BLOCK as u64) * BLOCK as u64;
        let before = Instant::now();
        if before >= deadline {
            error = Some("timeout");
            break;
        }
        match op(offset) {
            Ok(BLOCK) => times.push(before.elapsed()),
            _ => {
                error = Some(failure);
                break;
            }
        }
    }
    summarize(times, start.elapsed(), error)
}

// Changing flags on an inherited fd also affects its owner. Restore the
// original flags before returning, including when the first direct read fails.
#[cfg(target_os = "linux")]
struct Direct<'a> {
    file: &'a File,
    flags: libc::c_int,
}

#[cfg(target_os = "linux")]
impl Direct<'_> {
    fn flags(file: &File) -> libc::c_int {
        use std::os::fd::AsRawFd;
        // SAFETY: file is live and F_GETFL takes no argument.
        unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) }
    }

    fn set_flags(&self, flags: libc::c_int) -> bool {
        use std::os::fd::AsRawFd;
        // SAFETY: F_SETFL takes an integer and file is borrowed throughout.
        unsafe { libc::fcntl(self.file.as_raw_fd(), libc::F_SETFL, flags) == 0 }
    }

    fn enable(file: &File) -> Option<Direct<'_>> {
        let flags = Self::flags(file);
        if flags < 0 {
            return None;
        }
        let guard = Direct { file, flags };
        let target = flags | libc::O_DIRECT;
        (guard.set_flags(target) && Self::flags(file) == target).then_some(guard)
    }
}

#[cfg(target_os = "linux")]
impl Drop for Direct<'_> {
    fn drop(&mut self) {
        self.set_flags(self.flags);
    }
}

#[cfg(unix)]
pub(super) fn measure(
    file: &File,
    size: u64,
    tmpfs: Option<bool>,
    deadline: Instant,
    written: &mut u64,
) -> Result<Measurement, &'static str> {
    use std::os::unix::fs::FileExt;
    let mut block = Buffer([0; BLOCK]);
    let start = Instant::now();
    if start >= deadline {
        return Err("timeout");
    }
    let read_end = start + BUDGET.min(deadline.duration_since(start) / 2);
    #[cfg(target_os = "linux")]
    let mut guard = if tmpfs == Some(false) {
        Direct::enable(file)
    } else {
        None
    };
    #[cfg(not(target_os = "linux"))]
    let _ = tmpfs;

    let mut read_once = || {
        let mut unsupported = false;
        let stats = sample(size, read_end, "read_failed", |offset| {
            let n = file.read_at(&mut block.0, offset);
            if let Err(e) = &n {
                unsupported = matches!(e.raw_os_error(), Some(libc::EINVAL | libc::EOPNOTSUPP));
            }
            n
        });
        (stats, unsupported)
    };

    #[cfg(target_os = "linux")]
    let (direct, read) = {
        let (mut stats, unsupported) = read_once();
        // Fall back only before any successful direct sample; never mix
        // buffered and direct measurements or retry a random write.
        if guard.is_some() && unsupported && stats.ops == 0 {
            drop(guard.take());
            if Direct::flags(file) & libc::O_DIRECT != 0 {
                return Err("read_failed");
            }
            stats = read_once().0;
        }
        (guard.is_some(), stats)
    };
    #[cfg(not(target_os = "linux"))]
    let (direct, read) = (false, read_once().0);

    // Non-zero data even if the read failed. Vary the first word per write.
    let mut random = 0x2545_F491_4F6C_DD1D;
    for chunk in block.0.as_chunks_mut::<8>().0 {
        chunk.copy_from_slice(&next(&mut random).to_le_bytes());
    }
    let write_end = deadline.min(Instant::now() + BUDGET);
    let initial = *written;
    let mut write = sample(size, write_end, "write_failed", |offset| {
        block.0[..8].copy_from_slice(&next(&mut random).to_le_bytes());
        let bytes = file.write_at(&block.0, offset)?;
        *written += bytes as u64; // Count even short writes, but don't time them as successes.
        Ok(bytes)
    });
    // QD1 completion measures the syscall, not a per-write durability barrier.
    if *written != initial {
        if Instant::now() >= deadline {
            write.error = Some("timeout");
        } else if file.sync_all().is_err() {
            write.error = Some("sync_failed");
        }
    }
    Ok(Measurement {
        direct,
        read,
        write,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_use_nearest_rank_and_only_completed_operations() {
        let times = (1..=100).rev().map(Duration::from_micros).collect();
        let stats = summarize(times, Duration::from_millis(50), Some("timeout"));
        assert_eq!(stats.ops, 100);
        assert_eq!(stats.iops, Some(2000.));
        assert_eq!(stats.p95_us, Some(95.));
        assert_eq!(stats.p99_us, Some(99.));
        assert_eq!(stats.error, Some("timeout"));
        let stats = summarize(
            vec![Duration::from_micros(10)],
            Duration::from_secs(1),
            None,
        );
        assert_eq!(stats.p99_us, Some(10.));
    }

    #[test]
    fn deadline_and_short_io_do_not_make_zero_speed_samples() {
        let stats = sample(16 * crate::MIB, Instant::now(), "read_failed", |_| {
            panic!("expired")
        });
        assert_eq!(stats.error, Some("timeout"));
        assert_eq!(stats.ops, 0);
        assert_eq!((stats.iops, stats.p95_us, stats.p99_us), (None, None, None));
        let mut writes = 0;
        let stats = sample(
            16 * crate::MIB,
            Instant::now() + BUDGET,
            "write_failed",
            |_| {
                writes += 1;
                Ok(if writes == 3 { BLOCK / 2 } else { BLOCK })
            },
        );
        assert_eq!(stats.ops, 2);
        assert_eq!(writes, 3);
        assert_eq!(stats.error, Some("write_failed"));
        assert!(stats.iops.unwrap() > 0.);
        assert!(stats.p99_us.unwrap() >= stats.p95_us.unwrap());
    }

    #[test]
    fn offsets_never_extend_the_file_and_writes_are_bounded() {
        assert_eq!(std::mem::align_of::<Buffer>(), BLOCK);
        for size in [16, 17, 256].map(|mib| mib * crate::MIB) {
            let mut offsets = std::collections::HashSet::new();
            let stats = sample(size, Instant::now() + BUDGET, "write_failed", |offset| {
                assert_eq!(offset % BLOCK as u64, 0);
                assert!(offset + BLOCK as u64 <= size);
                offsets.insert(offset);
                Ok(BLOCK)
            });
            assert!(offsets.len() > 2000);
            assert_eq!(stats.error, None);
            assert_eq!(stats.ops, 4096);
            assert_eq!((stats.ops * BLOCK) as u64, 16 * crate::MIB);
        }
    }
}
