//! Single-threaded hardware benchmark: CPU, memory bandwidth, and a
//! temporary-file sequential disk test. No network traffic is generated.
//!
//! This is a high-cost plugin (`cpu.benchmark` + `disk.temporary`). The
//! current generic executor, release tooling, and Agent seccomp policy all
//! reject it; it is meant for local standalone runs until a second-phase
//! high-cost executor exists. See README.md.

use serde::Serialize;
use std::env;
use std::fs::{File, OpenOptions};
use std::hint::black_box;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_VALUE: f64 = 1_000_000_000_000.0;
const MAX_BYTES: usize = 8192;
const MIB: u64 = 1024 * 1024;
/// Memory buffer: 16 MiB total, split into two 8 MiB halves for copying.
/// Together with the binary and stack this stays inside the declared
/// 32 MiB address-space budget (generic executor cap is 40 MiB).
const MEM_BUFFER_BYTES: usize = 16 * 1024 * 1024;
/// Soft internal deadline so a very slow disk cannot run into the declared
/// 60 second executor timeout; the disk test aborts and cleans up instead.
const SOFT_DEADLINE: Duration = Duration::from_secs(55);

// Score normalization baselines (see README for the full formula).
/// 100M mixed ops/sec on one core scores 1000 CPU points.
const CPU_OPS_PER_POINT: f64 = 100_000.0;
/// 10,000 MiB/s memory bandwidth scores 1000 memory points.
const MEM_MIB_S_PER_POINT: f64 = 10.0;
/// 500 MiB/s average disk throughput scores 1000 disk points.
const DISK_MIB_S_PER_POINT: f64 = 0.5;
/// Each component is capped so a tmpfs-backed temp dir (or a huge L3
/// cache) cannot dominate the total.
const COMPONENT_CAP: f64 = 3000.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Params {
    disk_mib: u64,
    seconds: u64,
    cpu: bool,
    memory: bool,
    disk: bool,
}

impl Default for Params {
    fn default() -> Self {
        Params {
            disk_mib: 64,
            seconds: 2,
            cpu: true,
            memory: true,
            disk: true,
        }
    }
}

/// Canonical decimal integer in range: no sign, no leading zeros, no spaces.
fn parse_int(s: &str, min: u64, max: u64) -> Option<u64> {
    if s.is_empty() || (s.len() > 1 && s.starts_with('0')) {
        return None;
    }
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let v: u64 = s.parse().ok()?;
    (min..=max).contains(&v).then_some(v)
}

fn parse_items(s: &str, p: &mut Params) -> Option<()> {
    let (mut cpu, mut memory, mut disk) = (false, false, false);
    for item in s.split(',') {
        match item {
            "cpu" if !cpu => cpu = true,
            "memory" if !memory => memory = true,
            "disk" if !disk => disk = true,
            _ => return None,
        }
    }
    if !(cpu || memory || disk) {
        return None;
    }
    p.cpu = cpu;
    p.memory = memory;
    p.disk = disk;
    Some(())
}

fn parse(args: &[&str]) -> Option<Params> {
    let mut p = Params::default();
    let (mut seen_disk, mut seen_seconds, mut seen_items) = (false, false, false);
    for pair in args.chunks(2) {
        match *pair {
            ["--disk-mib", v] if !seen_disk => {
                seen_disk = true;
                p.disk_mib = parse_int(v, 16, 256)?;
            }
            ["--seconds", v] if !seen_seconds => {
                seen_seconds = true;
                p.seconds = parse_int(v, 1, 5)?;
            }
            ["--items", v] if !seen_items => {
                seen_items = true;
                parse_items(v, &mut p)?;
            }
            _ => return None,
        }
    }
    Some(p)
}

// ---------- CPU ----------

/// One batch of mixed integer/hash work. Returns the final state so the
/// caller can `black_box` it; the loop cannot be optimized away.
fn cpu_batch(mut state: u64, iterations: u64) -> u64 {
    for i in 0..iterations {
        state ^= i.wrapping_add(0x9E37_79B9_7F4A_7C15);
        state = state.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        state ^= state >> 27;
        state = state.rotate_left(23);
        state = state.wrapping_add(state << 7);
        state ^= state >> 31;
        state = state.wrapping_mul(0x94D0_49BB_1331_11EB);
    }
    state
}

/// Mixed ops per second on a single thread, measured for `seconds`.
fn bench_cpu(seconds: u64) -> f64 {
    const BATCH: u64 = 1_000_000;
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let start = Instant::now();
    let mut state = 0x1234_5678_9ABC_DEF0u64;
    let mut ops: u64 = 0;
    loop {
        state = cpu_batch(state, BATCH);
        ops += BATCH;
        black_box(state);
        if Instant::now() >= deadline {
            break;
        }
    }
    ops as f64 / start.elapsed().as_secs_f64()
}

fn cpu_score(ops_per_sec: f64) -> f64 {
    ops_per_sec / CPU_OPS_PER_POINT
}

// ---------- Memory ----------

/// Sequential copy bandwidth in MiB/s using a 16 MiB buffer (two 8 MiB
/// halves copied back and forth). `None` if the buffer cannot be allocated.
fn bench_memory(seconds: u64) -> Option<f64> {
    let mut buf: Vec<u8> = Vec::new();
    buf.try_reserve_exact(MEM_BUFFER_BYTES).ok()?;
    buf.resize(MEM_BUFFER_BYTES, 0);
    // Touch every page before timing so faults are not measured.
    for (i, chunk) in buf.chunks_mut(4096).enumerate() {
        chunk[0] = i as u8;
    }
    let half = MEM_BUFFER_BYTES / 2;
    let deadline = Instant::now() + Duration::from_secs(seconds);
    let start = Instant::now();
    let mut copied: u64 = 0;
    loop {
        let (a, b) = buf.split_at_mut(half);
        b.copy_from_slice(a);
        copied += half as u64;
        black_box(&*b);
        if Instant::now() >= deadline {
            break;
        }
        let (a, b) = buf.split_at_mut(half);
        a.copy_from_slice(b);
        copied += half as u64;
        black_box(&*a);
        if Instant::now() >= deadline {
            break;
        }
    }
    let secs = start.elapsed().as_secs_f64();
    // Keep the buffer observable so copies cannot be elided.
    black_box(buf.iter().step_by(1 << 20).fold(0u64, |s, &x| s + x as u64));
    Some(copied as f64 / MIB as f64 / secs)
}

// ---------- Disk ----------

/// Deletes the temporary file on drop, on every success and failure path.
struct TempFile {
    path: PathBuf,
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn random_suffix() -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    nanos ^ ((std::process::id() as u64) << 32) ^ 0xA076_1D64_78BD_642F
}

/// Create a uniquely named temp file with `create_new` (never truncates an
/// existing file). The guard owns cleanup.
fn create_temp(dir: &Path) -> io::Result<(File, TempFile)> {
    let mut last_err = None;
    for attempt in 0..16u64 {
        let name = format!(
            "nodepulse-benchmark-{}-{:016x}.tmp",
            std::process::id(),
            random_suffix() ^ attempt.wrapping_mul(0x9E37_79B9_7F4A_7C15)
        );
        let path = dir.join(name);
        let mut options = OpenOptions::new();
        options.write(true).read(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(file) => return Ok((file, TempFile { path })),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => last_err = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::new(io::ErrorKind::AlreadyExists, "name collision")))
}

/// Free bytes available to unprivileged users on the filesystem holding
/// `dir`, via statvfs. `None` when it cannot be determined.
#[cfg(unix)]
fn free_bytes(dir: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(not(unix))]
fn free_bytes(_dir: &Path) -> Option<u64> {
    None
}

#[derive(Default)]
struct DiskResult {
    write_mib_s: Option<f64>,
    read_mib_s: Option<f64>,
    /// Actual temporary file size in MiB, when a file was created.
    file_mib: Option<f64>,
    write_note: &'static str,
    read_note: &'static str,
    complete: bool,
}

/// Sequential write (with fsync) then sequential read of a `disk_mib` MiB
/// temporary file in `dir`. Refuses to start when free space is known to be
/// below twice the file size. The file is always removed before returning.
/// Error notes are categories only; no paths are reported.
fn bench_disk(dir: &Path, disk_mib: u64, deadline: Option<Instant>) -> DiskResult {
    let mut result = DiskResult {
        write_note: "unavailable",
        read_note: "unavailable",
        ..Default::default()
    };
    let total = disk_mib * MIB;
    if let Some(free) = free_bytes(dir) {
        if free < total.saturating_mul(2) {
            result.write_note = "insufficient_space";
            result.read_note = "insufficient_space";
            return result;
        }
    }
    let (mut file, guard) = match create_temp(dir) {
        Ok(pair) => pair,
        Err(_) => {
            result.write_note = "create_failed";
            result.read_note = "create_failed";
            return result;
        }
    };
    result.file_mib = Some(0.0);

    // 1 MiB block with a non-trivial pattern (avoids zero-page/compression
    // shortcuts); the first bytes vary per block.
    let mut block = vec![0u8; MIB as usize];
    let mut x: u64 = 0x2545_F491_4F6C_DD1D;
    for chunk in block.chunks_mut(8) {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        chunk.copy_from_slice(&x.to_le_bytes()[..chunk.len()]);
    }

    let write_start = Instant::now();
    let mut written: u64 = 0;
    let mut write_error: Option<&'static str> = None;
    for i in 0..disk_mib {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            write_error = Some("timeout");
            break;
        }
        block[..8].copy_from_slice(&i.to_le_bytes());
        match file.write_all(&block) {
            Ok(()) => written += MIB,
            Err(_) => {
                write_error = Some("write_failed");
                break;
            }
        }
    }
    result.file_mib = Some(written as f64 / MIB as f64);
    if write_error.is_none() && file.sync_all().is_err() {
        write_error = Some("sync_failed");
    }
    if let Some(note) = write_error {
        result.write_note = note;
        result.read_note = note;
        drop(file);
        drop(guard);
        return result;
    }
    result.write_mib_s = Some(disk_mib as f64 / write_start.elapsed().as_secs_f64());
    result.write_note = "MiB/s 含 fsync";

    // Sequential read-back with byte-count verification.
    let read_start = Instant::now();
    let mut read_total: u64 = 0;
    let mut checksum: u64 = 0;
    let mut read_error: Option<&'static str> = None;
    if file.seek(SeekFrom::Start(0)).is_err() {
        read_error = Some("read_failed");
    } else {
        for _ in 0..disk_mib {
            if deadline.is_some_and(|d| Instant::now() >= d) {
                read_error = Some("timeout");
                break;
            }
            match file.read_exact(&mut block) {
                Ok(()) => {
                    read_total += MIB;
                    checksum = checksum.wrapping_add(block[0] as u64);
                }
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                    read_error = Some("verify_failed");
                    break;
                }
                Err(_) => {
                    read_error = Some("read_failed");
                    break;
                }
            }
        }
        if read_error.is_none() {
            // Exactly `total` bytes: one more byte must be EOF.
            let mut extra = [0u8; 1];
            match file.read(&mut extra) {
                Ok(0) if read_total == total => {}
                Ok(_) => read_error = Some("verify_failed"),
                Err(_) => read_error = Some("read_failed"),
            }
        }
    }
    black_box(checksum);
    match read_error {
        None => {
            result.read_mib_s = Some(disk_mib as f64 / read_start.elapsed().as_secs_f64());
            result.read_note = "MiB/s 可能命中缓存";
            result.complete = true;
        }
        Some(note) => result.read_note = note,
    }
    drop(file);
    drop(guard);
    result
}

fn temp_dir() -> PathBuf {
    match env::var_os("TMPDIR") {
        Some(v) if !v.is_empty() => PathBuf::from(v),
        _ => PathBuf::from("/tmp"),
    }
}

// ---------- Environment ----------

fn logical_cores() -> Option<f64> {
    if let Ok(n) = std::thread::available_parallelism() {
        return Some(n.get() as f64);
    }
    let text = std::fs::read_to_string("/proc/cpuinfo").ok()?;
    parse_cpuinfo_cores(&text)
}

fn parse_cpuinfo_cores(text: &str) -> Option<f64> {
    let n = text.lines().filter(|l| l.starts_with("processor")).count();
    (n > 0).then_some(n as f64)
}

fn mem_total_mib() -> Option<f64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    parse_meminfo_total_mib(&text)
}

fn parse_meminfo_total_mib(text: &str) -> Option<f64> {
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            let kib: f64 = rest.split_whitespace().next()?.parse().ok()?;
            return Some(kib / 1024.0);
        }
    }
    None
}

// ---------- Scoring ----------

fn capped(points: f64) -> f64 {
    points.clamp(0.0, COMPONENT_CAP)
}

/// Weighted total over the available components (CPU 50%, memory 25%,
/// disk 25%), renormalizing weights when components are missing. The disk
/// component averages whichever of write/read is available. Returns the
/// score and whether it is partial (any component missing, or disk based
/// on a single direction). `None` when nothing was measured.
fn total_score(
    cpu: Option<f64>,
    memory_mib_s: Option<f64>,
    disk_write_mib_s: Option<f64>,
    disk_read_mib_s: Option<f64>,
) -> Option<(f64, bool)> {
    let disk_points = match (disk_write_mib_s, disk_read_mib_s) {
        (Some(w), Some(r)) => Some(capped((w + r) / 2.0 / DISK_MIB_S_PER_POINT)),
        (Some(v), None) | (None, Some(v)) => Some(capped(v / DISK_MIB_S_PER_POINT)),
        (None, None) => None,
    };
    let disk_partial = disk_write_mib_s.is_none() || disk_read_mib_s.is_none();
    let components = [
        (cpu.map(capped), 0.50),
        (memory_mib_s.map(|v| capped(v / MEM_MIB_S_PER_POINT)), 0.25),
        (disk_points, 0.25),
    ];
    let (mut weighted, mut weights, mut present) = (0.0, 0.0, 0usize);
    for (points, weight) in components {
        if let Some(points) = points {
            weighted += points * weight;
            weights += weight;
            present += 1;
        }
    }
    if present == 0 {
        return None;
    }
    Some((weighted / weights, present < 3 || disk_partial))
}

// ---------- Report ----------

#[derive(Serialize)]
struct Row {
    kind: &'static str,
    rank: u32,
    value: Option<f64>,
    status: &'static str,
    note: Option<&'static str>,
}

fn rounded(v: Option<f64>) -> Option<f64> {
    v.filter(|x| x.is_finite() && (0.0..=MAX_VALUE).contains(x))
        .map(|x| (x * 100.).round() / 100.)
}

fn row(kind: &'static str, value: Option<f64>, status: &'static str, note: &'static str) -> Row {
    Row {
        kind,
        rank: 0,
        value: rounded(value),
        status,
        note: Some(note),
    }
}

#[derive(Serialize)]
struct Report {
    schema_version: u8,
    plugin: &'static str,
    version: &'static str,
    checked_at_ms: u128,
    duration_ms: u128,
    results: Vec<Row>,
}

fn run(params: Params) -> Option<()> {
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let start = Instant::now();
    let deadline = start + SOFT_DEADLINE;

    let cpu_ops = params.cpu.then(|| bench_cpu(params.seconds));
    let cpu_points = cpu_ops.map(cpu_score);
    let memory = if params.memory {
        bench_memory(params.seconds)
    } else {
        None
    };
    let disk = if params.disk {
        Some(bench_disk(&temp_dir(), params.disk_mib, Some(deadline)))
    } else {
        None
    };
    let (disk_write, disk_read) = match &disk {
        Some(d) => (d.write_mib_s, d.read_mib_s),
        None => (None, None),
    };
    let total = total_score(cpu_points, memory, disk_write, disk_read);
    let cores = logical_cores();
    let mem_total = mem_total_mib();

    let not_selected = "not_selected";
    let mut results = Vec::with_capacity(10);
    results.push(match cpu_points {
        Some(v) => row("cpu_score", Some(v), "ok", "单核综合分"),
        None if !params.cpu => row("cpu_score", None, "unavailable", not_selected),
        None => row("cpu_score", None, "unavailable", "unavailable"),
    });
    results.push(match cpu_ops {
        Some(v) => row("cpu_ops", Some(v), "ok", "ops/s 单线程"),
        None if !params.cpu => row("cpu_ops", None, "unavailable", not_selected),
        None => row("cpu_ops", None, "unavailable", "unavailable"),
    });
    results.push(match memory {
        Some(v) => row("memory_mib_s", Some(v), "ok", "MiB/s 16MiB 缓冲拷贝"),
        None if !params.memory => row("memory_mib_s", None, "unavailable", not_selected),
        None => row("memory_mib_s", None, "unavailable", "alloc_failed"),
    });
    results.push(match &disk {
        Some(d) => match d.write_mib_s {
            Some(v) => row("disk_write_mib_s", Some(v), "ok", d.write_note),
            None => row("disk_write_mib_s", None, "unavailable", d.write_note),
        },
        None => row("disk_write_mib_s", None, "unavailable", not_selected),
    });
    results.push(match &disk {
        Some(d) => match d.read_mib_s {
            Some(v) => row("disk_read_mib_s", Some(v), "ok", d.read_note),
            None => row("disk_read_mib_s", None, "unavailable", d.read_note),
        },
        None => row("disk_read_mib_s", None, "unavailable", not_selected),
    });
    results.push(match total {
        Some((v, false)) => row("total_score", Some(v), "ok", "CPU 50% 内存 25% 磁盘 25%"),
        Some((v, true)) => row("total_score", Some(v), "partial", "缺项已按可用项重算"),
        None => row("total_score", None, "unavailable", "无可用测评项"),
    });
    results.push(match cores {
        Some(v) => row("cores", Some(v), "ok", "逻辑核"),
        None => row("cores", None, "unavailable", "unavailable"),
    });
    results.push(match mem_total {
        Some(v) => row("mem_total_mib", Some(v), "ok", "MiB"),
        None => row("mem_total_mib", None, "unavailable", "unavailable"),
    });
    results.push(match &disk {
        Some(d) if d.complete => row("disk_file_mib", d.file_mib, "ok", "MiB 临时文件已删除"),
        Some(d) => match d.file_mib {
            Some(v) => row("disk_file_mib", Some(v), "partial", "MiB 临时文件已删除"),
            None => row("disk_file_mib", None, "unavailable", d.write_note),
        },
        None => row("disk_file_mib", None, "unavailable", not_selected),
    });
    // Network speed is deliberately not measured: it would consume traffic.
    results.push(row("network", None, "unavailable", "未测：避免流量消耗"));

    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms: start.elapsed().as_millis(),
        results,
    };
    let line = serde_json::to_string(&report).ok()?;
    if line.len() >= MAX_BYTES {
        return None;
    }
    println!("{line}");
    Some(())
}

fn main() -> ExitCode {
    let args = env::args_os().collect::<Vec<_>>();
    let args = args[1..]
        .iter()
        .map(|s| s.to_str())
        .collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--help"]) => {
            println!("{ID} --json [--disk-mib 16-256] [--seconds 1-5] [--items cpu,memory,disk]");
            println!(
                "Single-threaded hardware benchmark. Defaults: disk-mib 64, seconds 2, all items."
            );
            println!("Warning: the disk item writes a temporary file of disk_mib MiB (default 64, max 256) under TMPDIR or /tmp, fsyncs, reads it back, then deletes it. CPU and memory items each run up to seconds. Network speed is not tested, so no traffic is consumed.");
            println!(
                "High-cost plugin: pending a second-phase executor; local standalone use only."
            );
            return ExitCode::SUCCESS;
        }
        Some(["--version"]) => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(["--json", rest @ ..]) if rest.len() <= 6 => {
            if let Some(params) = parse(rest) {
                if run(params).is_some() {
                    return ExitCode::SUCCESS;
                }
                eprintln!("Unable to produce benchmark report");
                return ExitCode::FAILURE;
            }
        }
        _ => {}
    }
    eprintln!("Invalid arguments. Run {ID} --help");
    ExitCode::from(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_defaults_and_valid() {
        assert_eq!(parse(&[]), Some(Params::default()));
        assert_eq!(
            parse(&["--items", "disk,cpu", "--seconds", "5", "--disk-mib", "256"]),
            Some(Params {
                disk_mib: 256,
                seconds: 5,
                cpu: true,
                memory: false,
                disk: true
            })
        );
        assert_eq!(parse(&["--disk-mib", "16"]).unwrap().disk_mib, 16);
    }

    #[test]
    fn parse_rejects_invalid() {
        for args in [
            vec!["--disk-mib", "15"],
            vec!["--disk-mib", "257"],
            vec!["--disk-mib", "064"],
            vec!["--disk-mib", "+64"],
            vec!["--disk-mib", "64.0"],
            vec!["--seconds", "0"],
            vec!["--seconds", "6"],
            vec!["--seconds", "02"],
            vec!["--items", ""],
            vec!["--items", "cpu,cpu"],
            vec!["--items", "cpu,network"],
            vec!["--items", "cpu,"],
            vec!["--items", "CPU"],
            vec!["--disk-mib", "64", "--disk-mib", "32"],
            vec!["--unknown", "1"],
            vec!["--seconds"],
        ] {
            assert_eq!(parse(&args), None, "{args:?}");
        }
    }

    #[test]
    fn score_normalization() {
        assert_eq!(cpu_score(100_000_000.0), 1000.0);
        // Baselines: CPU 1000, memory 1000, disk 1000 -> total 1000, full.
        assert_eq!(
            total_score(Some(1000.0), Some(10_000.0), Some(500.0), Some(500.0)),
            Some((1000.0, false))
        );
        // Missing memory: weights renormalize to 2/3 CPU + 1/3 disk.
        let (v, partial) = total_score(Some(1200.0), None, Some(600.0), Some(1400.0)).unwrap();
        assert!(partial);
        assert!((v - (1200.0 * 2.0 / 3.0 + 2000.0 / 3.0)).abs() < 1e-9);
        // Single disk direction is partial.
        let (_, partial) = total_score(Some(1000.0), Some(10_000.0), Some(500.0), None).unwrap();
        assert!(partial);
        // Component cap: tmpfs-like disk speed cannot exceed 3000 points.
        let (v, _) = total_score(None, None, Some(100_000.0), Some(100_000.0)).unwrap();
        assert_eq!(v, COMPONENT_CAP);
        assert_eq!(total_score(None, None, None, None), None);
    }

    #[test]
    fn environment_parsing() {
        assert_eq!(
            parse_meminfo_total_mib("MemTotal:       16384000 kB\nMemFree: 1 kB\n"),
            Some(16000.0)
        );
        assert_eq!(parse_meminfo_total_mib("MemFree: 1 kB\n"), None);
        assert_eq!(
            parse_cpuinfo_cores("processor\t: 0\nmodel name\t: x\nprocessor\t: 1\n"),
            Some(2.0)
        );
        assert_eq!(parse_cpuinfo_cores("model name\t: x\n"), None);
    }

    #[test]
    fn temp_file_guard_removes_file() {
        let dir = env::temp_dir();
        let (file, guard) = create_temp(&dir).unwrap();
        let path = guard.path.clone();
        assert!(path.exists());
        drop(file);
        drop(guard);
        assert!(!path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn temp_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let (file, guard) = create_temp(&env::temp_dir()).unwrap();
        let mode = std::fs::metadata(&guard.path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        drop(file);
        drop(guard);
    }

    #[test]
    fn disk_bench_deadline_cleans_up() {
        let dir = env::temp_dir().join(format!(
            "nodepulse-benchmark-test-{}-{:016x}",
            std::process::id(),
            random_suffix()
        ));
        std::fs::create_dir(&dir).unwrap();
        // Deadline already passed: no write completes, file still removed.
        let result = bench_disk(&dir, 16, Some(Instant::now()));
        assert!(!result.complete);
        assert_eq!(result.write_note, "timeout");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir(&dir).unwrap();
    }

    #[test]
    fn disk_bench_cleans_up() {
        let dir = env::temp_dir().join(format!(
            "nodepulse-benchmark-test-{}-{:016x}",
            std::process::id(),
            random_suffix()
        ));
        std::fs::create_dir(&dir).unwrap();
        let result = bench_disk(&dir, 1, None);
        assert!(
            result.complete,
            "write={} read={}",
            result.write_note, result.read_note
        );
        assert!(result.write_mib_s.unwrap() > 0.0);
        assert!(result.read_mib_s.unwrap() > 0.0);
        assert_eq!(result.file_mib, Some(1.0));
        // No temporary file remains.
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir(&dir).unwrap();
    }
}
