//! Hardware benchmark with optional multi-thread CPU, deep memory tests,
//! temporary-file sequential and random disk I/O and opt-in network speed.
//!
//! For a confirmed disk test the Agent supplies one already-unlinked file
//! on stdin. Path-based writes are only used by the standalone CLI.

use serde::Serialize;
use std::env;
use std::fs::{File, OpenOptions};
use std::hint::black_box;
use std::io::{self, Read, Seek, Write};
#[cfg(unix)]
use std::os::fd::{AsFd, AsRawFd};
use std::path::Path;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

mod deep;
#[cfg(any(target_os = "linux", all(unix, test)))]
mod quota;
mod random_io;
mod speed;

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(not(any(target_os = "linux", all(unix, test))), allow(dead_code))]
enum Quota {
    Limited(f64),
    NoLimit,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DiskMode {
    Sequential,
    Random4k,
    Both,
}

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
    disk_mode: DiskMode,
    disk_mib: u64,
    seconds: u64,
    cpu: bool,
    cpu_threads: u8,
    deep_memory: bool,
    memory: bool,
    disk: bool,
    network: bool,
    network_mib: u64,
    ip: &'static str,
}

impl Default for Params {
    fn default() -> Self {
        Params {
            disk_mode: DiskMode::Sequential,
            disk_mib: 64,
            seconds: 2,
            cpu: true,
            cpu_threads: 1,
            deep_memory: false,
            memory: true,
            disk: true,
            network: false,
            network_mib: 10,
            ip: "auto",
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
    let mut network = false;
    for item in s.split(',') {
        match item {
            "cpu" if !cpu => cpu = true,
            "memory" if !memory => memory = true,
            "disk" if !disk => disk = true,
            "network" if !network => network = true,
            _ => return None,
        }
    }
    if !(cpu || memory || disk || network) {
        return None;
    }
    p.cpu = cpu;
    p.memory = memory;
    p.disk = disk;
    p.network = network;
    Some(())
}

fn parse(args: &[&str]) -> Option<Params> {
    let mut p = Params::default();
    let (mut seen_disk, mut seen_seconds, mut seen_items) = (false, false, false);
    let (mut seen_network, mut seen_ip) = (false, false);
    let mut seen_mode = false;
    let (mut seen_threads, mut seen_memory) = (false, false);
    for pair in args.chunks(2) {
        match *pair {
            ["--cpu-threads", v] if !seen_threads => {
                seen_threads = true;
                p.cpu_threads = parse_int(v, 1, 4)? as u8;
            }
            ["--memory-mode", v] if !seen_memory => {
                seen_memory = true;
                p.deep_memory = match v {
                    "copy" => false,
                    "deep" => true,
                    _ => return None,
                };
            }
            ["--disk-mode", v] if !seen_mode => {
                seen_mode = true;
                p.disk_mode = match v {
                    "sequential" => DiskMode::Sequential,
                    "random4k" => DiskMode::Random4k,
                    "both" => DiskMode::Both,
                    _ => return None,
                };
            }
            ["--disk-mib", v] if !seen_disk => {
                seen_disk = true;
                p.disk_mib = parse_int(v, 16, 256)?;
            }
            ["--network-mib", v] if !seen_network => {
                seen_network = true;
                p.network_mib = parse_int(v, 10, 500)?;
            }
            ["--ip", v] if !seen_ip => {
                seen_ip = true;
                p.ip = match v {
                    "auto" => "auto",
                    "4" => "4",
                    "6" => "6",
                    _ => return None,
                };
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
    if (p.cpu_threads > 1 && !p.cpu) || (p.deep_memory && !p.memory) {
        return None;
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

/// The same kernel and batch size are used for every CPU participant.
fn cpu_ops_until(deadline: Instant) -> u64 {
    const BATCH: u64 = 1_000_000;
    let mut state = 0x1234_5678_9ABC_DEF0u64;
    let mut ops: u64 = 0;
    // Preserve at least one baseline batch even when descheduled just
    // after starting the clock. Late parallel participants opt out first.
    loop {
        state = cpu_batch(state, BATCH);
        ops += BATCH;
        black_box(state);
        if Instant::now() >= deadline {
            return ops;
        }
    }
}

fn bench_cpu(seconds: u64) -> f64 {
    let start = Instant::now();
    let ops = cpu_ops_until(start + Duration::from_secs(seconds));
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

fn random_suffix() -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    nanos ^ ((std::process::id() as u64) << 32) ^ 0xA076_1D64_78BD_642F
}

/// Standalone CLI only. Unlink before the first write so an abrupt exit
/// cannot leave benchmark data behind. Never truncate an existing file.
fn create_temp(dir: &Path) -> Result<File, &'static str> {
    for attempt in 0..16u64 {
        let name = format!(
            "featherprobe-benchmark-{}-{:016x}.tmp",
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
            Ok(file) => {
                std::fs::remove_file(path).map_err(|_| "cleanup_failed")?;
                return Ok(file);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err("create_failed"),
        }
    }
    Err("create_failed")
}

fn scratch_file() -> Result<File, &'static str> {
    match env::var_os("FEATHERPROBE_BENCHMARK_FD") {
        // Never interpret the variable as a user-selected fd or fall back
        // to TMPDIR if the Agent's descriptor is invalid.
        #[cfg(unix)]
        Some(value) if value == "0" => io::stdin()
            .as_fd()
            .try_clone_to_owned()
            .map(File::from)
            .map_err(|_| "invalid_scratch"),
        Some(_) => Err("invalid_scratch"),
        None => match env::var_os("TMPDIR") {
            Some(path) if !path.is_empty() => create_temp(Path::new(&path)),
            _ => create_temp(Path::new("/tmp")),
        },
    }
}

fn check_space(
    blocks: u64,
    available: u64,
    block_size: u64,
    total: u64,
) -> Result<(), &'static str> {
    if blocks == u64::MAX || available > blocks || block_size == 0 {
        return Err("space_unknown");
    }
    let free = available.checked_mul(block_size).ok_or("space_unknown")?;
    if free < total.checked_mul(2).ok_or("space_unknown")? {
        return Err("insufficient_space");
    }
    Ok(())
}

/// Verify the actual open file, not a path. Recheck the Agent's free
/// space decision here since CPU and memory tests may have run first.
#[cfg(unix)]
fn check_scratch(file: &mut File, total: u64) -> Result<(), &'static str> {
    use std::os::unix::fs::MetadataExt;
    let info = file.metadata().map_err(|_| "invalid_scratch")?;
    let fd = file.as_raw_fd();
    // SAFETY: file owns a live fd; F_GETFL takes no third argument.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    #[cfg(target_os = "linux")]
    if flags & libc::O_DIRECT != 0 {
        return Err("invalid_scratch");
    }
    if !info.is_file()
        || info.nlink() != 0
        || info.len() != 0
        || flags < 0
        || flags & (libc::O_ACCMODE | libc::O_APPEND) != libc::O_RDWR
        || file.stream_position().ok() != Some(0)
    {
        return Err("invalid_scratch");
    }
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: fstatvfs writes the output struct on success.
    if unsafe { libc::fstatvfs(fd, stat.as_mut_ptr()) } != 0 {
        return Err("space_unknown");
    }
    let stat = unsafe { stat.assume_init() };
    #[allow(clippy::unnecessary_cast)] // statvfs field widths differ across platforms.
    check_space(
        stat.f_blocks as u64,
        stat.f_bavail as u64,
        stat.f_frsize as u64,
        total,
    )
}

#[cfg(not(unix))]
fn check_scratch(_file: &mut File, _total: u64) -> Result<(), &'static str> {
    Err("space_unknown")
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
    tmpfs: Option<bool>,
    written: u64,
    random: Option<random_io::Measurement>,
    error: Option<&'static str>,
}

/// Always fill and sync the file. In random-only mode this is setup, not
/// a scored sequential benchmark. A failure always preserves bytes written.
fn bench_disk(
    scratch: Result<File, &'static str>,
    disk_mib: u64,
    mode: DiskMode,
    deadline: Instant,
) -> DiskResult {
    let mut result = DiskResult::default();
    let outcome = scratch.and_then(|mut file| {
        let total = disk_mib * MIB;
        check_scratch(&mut file, total)?;
        #[cfg(target_os = "linux")]
        {
            let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
            // SAFETY: fstatfs initializes stat on success for the live fd.
            if unsafe { libc::fstatfs(file.as_raw_fd(), stat.as_mut_ptr()) } == 0 {
                let magic = unsafe { stat.assume_init() }.f_type;
                // Linux libc bindings use both signed and unsigned f_type fields.
                result.tmpfs = Some(i128::from(magic) == i128::from(libc::TMPFS_MAGIC));
            }
        }

        let mut block = vec![0u8; MIB as usize];
        let mut x: u64 = 0x2545_F491_4F6C_DD1D;
        for chunk in block.as_chunks_mut::<8>().0 {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            chunk.copy_from_slice(&x.to_le_bytes());
        }
        let write_start = Instant::now();
        let init = fill(
            &mut file,
            &mut block,
            disk_mib,
            deadline,
            &mut result.written,
        );
        result.file_mib = file.metadata().ok().map(|m| m.len() as f64 / MIB as f64);
        init?;
        file.sync_all().map_err(|_| "sync_failed")?;
        if result.file_mib != Some(disk_mib as f64) {
            return Err("verify_failed");
        }
        if mode != DiskMode::Random4k {
            result.write_mib_s = Some(disk_mib as f64 / write_start.elapsed().as_secs_f64());
            result.write_note = if result.tmpfs == Some(true) {
                "MiB/s 含 fsync，tmpfs 内存文件系统"
            } else {
                "MiB/s 含 fsync"
            };
            result.read_mib_s = Some(sequential_read(&mut file, &mut block, disk_mib, deadline)?);
            result.read_note = if result.tmpfs == Some(true) {
                "MiB/s tmpfs 内存文件系统"
            } else {
                "MiB/s 可能命中缓存"
            };
        }
        #[cfg(unix)]
        if mode != DiskMode::Sequential {
            result.random = Some(random_io::measure(
                &file,
                total,
                result.tmpfs,
                deadline,
                &mut result.written,
            )?);
        }
        Ok(())
    });
    result.complete = outcome.is_ok();
    result.error = outcome.err();
    if mode == DiskMode::Random4k {
        result.write_note = "not_selected";
        result.read_note = "not_selected";
    } else if let Some(error) = result.error {
        if result.write_mib_s.is_none() {
            result.write_note = error;
        }
        if result.read_mib_s.is_none() {
            result.read_note = error;
        }
    }
    result
}

fn fill(
    file: &mut impl Write,
    block: &mut [u8],
    disk_mib: u64,
    deadline: Instant,
    written: &mut u64,
) -> Result<(), &'static str> {
    for i in 0..disk_mib {
        block[..8].copy_from_slice(&i.to_le_bytes());
        let mut remaining = &*block;
        while !remaining.is_empty() {
            if Instant::now() >= deadline {
                return Err("timeout");
            }
            match file.write(remaining) {
                Ok(0) => return Err("write_failed"),
                Ok(n) => {
                    *written += n as u64;
                    remaining = &remaining[n..];
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return Err("write_failed"),
            }
        }
    }
    if Instant::now() >= deadline {
        return Err("timeout");
    }
    Ok(())
}

fn sequential_read(
    file: &mut File,
    block: &mut [u8],
    disk_mib: u64,
    deadline: Instant,
) -> Result<f64, &'static str> {
    let read_start = Instant::now();
    file.rewind().map_err(|_| "read_failed")?;
    let mut checksum = 0u64;
    for _ in 0..disk_mib {
        if Instant::now() >= deadline {
            return Err("timeout");
        }
        file.read_exact(block).map_err(|e| match e.kind() {
            io::ErrorKind::UnexpectedEof => "verify_failed",
            _ => "read_failed",
        })?;
        checksum = checksum.wrapping_add(block[0] as u64);
    }
    black_box(checksum);
    if file.read(&mut [0u8; 1]).map_err(|_| "read_failed")? != 0 {
        return Err("verify_failed");
    }
    Ok(disk_mib as f64 / read_start.elapsed().as_secs_f64())
}

// ---------- Environment ----------

fn logical_cores() -> Option<f64> {
    if let Some(n) = deep::affinity() {
        return Some(n as f64);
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

fn scored_disk(disk: Option<&DiskResult>) -> (Option<f64>, Option<f64>) {
    match disk {
        Some(d) if d.tmpfs != Some(true) => (d.write_mib_s, d.read_mib_s),
        _ => (None, None),
    }
}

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
    note: String,
}

fn rounded(v: Option<f64>) -> Option<f64> {
    v.filter(|x| x.is_finite() && (0.0..=MAX_VALUE).contains(x))
        .map(|x| (x * 100.).round() / 100.)
}

fn row(
    kind: &'static str,
    value: Option<f64>,
    status: &'static str,
    note: impl Into<String>,
) -> Row {
    Row {
        kind,
        rank: 0,
        value: rounded(value),
        status,
        note: note.into(),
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

// Preserve earlier fixed rows, then add deep metrics before ranked samples.
fn append_details(
    results: &mut Vec<Row>,
    measurement: Option<speed::Measurement>,
    quota: Quota,
    disk: Option<&DiskResult>,
    mode: DiskMode,
    extra: deep::Measurement,
) {
    let skipped = measurement.is_none().then_some("not_selected");
    let m = measurement.unwrap_or_default();
    let down = m.download;
    let up = m.upload;
    // Keep completed samples and account for transferred payload even if a
    // later request fails. Do not substitute zero for a missing speed.
    for (kind, value, error) in [
        ("download_mbps", down.mbps, down.error),
        ("upload_mbps", up.mbps, up.error),
        ("download_peak_mbps", down.peak_mbps, down.error),
        ("upload_peak_mbps", up.peak_mbps, up.error),
        ("latency_ms", m.latency_ms, m.error),
        ("jitter_ms", m.jitter_ms, m.error),
        ("download_bytes", Some(down.bytes as f64), down.error),
        ("upload_bytes", Some(up.bytes as f64), up.error),
        ("ip_version", m.ip_version.map(f64::from), None),
    ] {
        let value = value.filter(|_| skipped.is_none());
        let error = skipped
            .or(error)
            .or_else(|| value.is_none().then_some(m.error.unwrap_or("unavailable")));
        let status = if value.is_none() {
            "unavailable"
        } else if error.is_some() {
            "partial"
        } else {
            "ok"
        };
        results.push(row(kind, value, status, error.unwrap_or("")));
    }
    details(results, quota, disk, mode);
    extra.append(results);
    for (kind, samples) in [
        ("download_sample", down.samples),
        ("upload_sample", up.samples),
    ] {
        for (i, value) in samples.into_iter().enumerate() {
            let mut sample = row(kind, Some(value), "ok", "Mbps");
            sample.rank = i as u32 + 1;
            results.push(sample);
        }
    }
}

fn details(rows: &mut Vec<Row>, quota: Quota, disk: Option<&DiskResult>, mode: DiskMode) {
    rows.push(match quota {
        Quota::Limited(p) => row("cpu_quota_pct", Some(p), "ok", "limited"),
        Quota::NoLimit => row("cpu_quota_pct", None, "unavailable", "no_limit"),
        Quota::Unknown => row("cpu_quota_pct", None, "unavailable", "unknown"),
    });
    rows.push(match disk {
        None => row("disk_fs", None, "unavailable", "not_selected"),
        Some(d) => match d.tmpfs {
            Some(true) => row("disk_fs", Some(1.), "ok", "tmpfs"),
            Some(false) => row("disk_fs", Some(0.), "ok", "other"),
            None => row("disk_fs", None, "unavailable", "unknown"),
        },
    });
    let random = disk.and_then(|d| d.random.as_ref());
    let missing = if disk.is_none() || mode == DiskMode::Sequential {
        "not_selected"
    } else {
        disk.and_then(|d| d.error).unwrap_or("unavailable")
    };
    rows.push(match random {
        Some(m) if m.direct => row("disk_io_mode", Some(1.), "ok", "direct"),
        Some(_) => row("disk_io_mode", Some(0.), "ok", "buffered"),
        None => row("disk_io_mode", None, "unavailable", missing),
    });
    rows.push(match disk {
        None => row("disk_written_bytes", None, "unavailable", "not_selected"),
        Some(d) => {
            let error = d.error.or_else(|| random.and_then(|m| m.write.error));
            row(
                "disk_written_bytes",
                Some(d.written as f64),
                if error.is_some() { "partial" } else { "ok" },
                error.unwrap_or("bytes"),
            )
        }
    });
    for (stats, names) in [
        (
            random.map(|m| &m.read),
            [
                "random_read_ops",
                "random_read_iops",
                "random_read_p95_us",
                "random_read_p99_us",
            ],
        ),
        (
            random.map(|m| &m.write),
            [
                "random_write_ops",
                "random_write_iops",
                "random_write_p95_us",
                "random_write_p99_us",
            ],
        ),
    ] {
        let Some(stats) = stats else {
            rows.extend(names.map(|name| row(name, None, "unavailable", missing)));
            continue;
        };
        for (name, value, unit) in [
            (names[0], Some(stats.ops as f64), "ops"),
            (names[1], stats.iops, "IOPS"),
            (names[2], stats.p95_us, "us"),
            (names[3], stats.p99_us, "us"),
        ] {
            let status = if value.is_none() {
                "unavailable"
            } else if stats.error.is_some() {
                "partial"
            } else {
                "ok"
            };
            rows.push(row(name, value, status, stats.error.unwrap_or(unit)));
        }
    }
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
    let duration = Duration::from_secs(params.seconds);
    let multi = deep::multi(params.cpu_threads, duration, deadline);
    let memory = if params.memory {
        bench_memory(params.seconds)
    } else {
        None
    };
    let extra = deep::Measurement {
        multi,
        memory: deep::memory(params.deep_memory, duration, deadline),
    };
    let disk = if params.disk {
        Some(bench_disk(
            scratch_file(),
            params.disk_mib,
            params.disk_mode,
            deadline,
        ))
    } else {
        None
    };
    let (disk_write, disk_read) = scored_disk(disk.as_ref());
    let total = total_score(cpu_points, memory, disk_write, disk_read);
    let cores = logical_cores();
    let mem_total = mem_total_mib();
    #[cfg(target_os = "linux")]
    let percent = quota::visible();
    #[cfg(not(target_os = "linux"))]
    let percent = Quota::Unknown;
    let cpu_limit = match percent {
        Quota::Limited(p) => format!("当前受限环境，可见 CPU 配额约为单核的 {p}%（组内共享）"),
        Quota::NoLimit => "可见 CPU 配额无限制".to_string(),
        Quota::Unknown => "CPU 有效配额未知，可能受限".to_string(),
    };
    let storage = if disk.as_ref().is_some_and(|d| d.tmpfs == Some(true)) {
        "，tmpfs 不计分"
    } else if params.disk && params.disk_mode == DiskMode::Random4k {
        "，随机读写不计分"
    } else {
        ""
    };

    let not_selected = "not_selected";
    let mut results = Vec::with_capacity(45);
    results.push(match cpu_points {
        Some(v) => row("cpu_score", Some(v), "ok", format!("单核分，{cpu_limit}")),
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
        Some((v, partial)) => {
            let weights = if partial {
                "缺项已按可用项重算"
            } else {
                "CPU 50% 内存 25% 磁盘 25%"
            };
            row(
                "total_score",
                Some(v),
                if partial { "partial" } else { "ok" },
                format!("{weights}。仅反映当前环境，{cpu_limit}{storage}"),
            )
        }
        None if !params.cpu && !params.memory && !params.disk => {
            row("total_score", None, "unavailable", not_selected)
        }
        None => row(
            "total_score",
            None,
            "unavailable",
            format!("无可计分项{storage}"),
        ),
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
        Some(d) if d.complete => row("disk_file_mib", d.file_mib, "ok", "MiB 匿名临时文件"),
        Some(d) => match d.file_mib {
            Some(v) => row("disk_file_mib", Some(v), "partial", "MiB 匿名临时文件"),
            None => row(
                "disk_file_mib",
                None,
                "unavailable",
                d.error.unwrap_or("unavailable"),
            ),
        },
        None => row("disk_file_mib", None, "unavailable", not_selected),
    });
    append_details(
        &mut results,
        params
            .network
            .then(|| speed::measure(params.network_mib, params.ip, deadline)),
        percent,
        disk.as_ref(),
        params.disk_mode,
        extra,
    );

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
            println!("{ID} --json [--cpu-threads 1-4] [--memory-mode copy|deep] [--disk-mib 16-256] [--disk-mode sequential|random4k|both] [--seconds 1-5] [--items cpu,memory,disk,network] [--network-mib 10-500] [--ip auto|4|6]");
            println!(
                "Hardware benchmark. Defaults: cpu-threads 1, memory-mode copy, disk-mib 64, disk-mode sequential, seconds 2, items cpu,memory,disk."
            );
            println!("Warning: the disk item writes an anonymous temporary file of disk_mib MiB (default 64, max 256), fsyncs, then reads it back. Random modes add up to 16 MiB of writes and 16 MiB of reads (4 KiB QD1). CPU and memory copy run for seconds each. Selecting 2-4 CPU threads adds one parallel run including the main thread. Deep memory adds sequential read, write and dependent load latency. Each extra phase runs for seconds. Peak buffer 16 MiB. Only selecting network contacts speed.cloudflare.com (default 10 MiB combined download and upload payload, plus overhead).");
            println!("Agent runs require per-run confirmation and a dedicated scratch file. Standalone disk runs use TMPDIR or /tmp.");
            return ExitCode::SUCCESS;
        }
        Some(["--version"]) => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(["--json", rest @ ..]) if rest.len() <= 16 => {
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
                disk: true,
                ..Params::default()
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
            vec!["--items", "network,network"],
            vec!["--network-mib", "9"],
            vec!["--network-mib", "501"],
            vec!["--network-mib", "010"],
            vec!["--network-mib", "10", "--network-mib", "500"],
            vec!["--ip", "ipv4"],
            vec!["--ip", "auto", "--ip", "4"],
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
    fn network_selection_and_partial_report() {
        let p = parse(&["--items", "network", "--ip", "6", "--network-mib", "500"]).unwrap();
        assert!(p.network && !(p.cpu || p.memory || p.disk));
        assert_eq!((p.ip, p.network_mib), ("6", 500));
        let all = parse(&["--items", "cpu,memory,disk,network"]).unwrap();
        assert!(all.cpu && all.memory && all.disk && all.network);
        assert!(!parse(&["--network-mib", "10"]).unwrap().network);
        let mut m = speed::Measurement::default();
        m.download.mbps = Some(10.0);
        m.download.peak_mbps = Some(10.0);
        m.download.samples = vec![10.0];
        m.download.error = Some("timeout");
        m.upload.error = Some("http_error");
        let mut rows = Vec::new();
        append_details(
            &mut rows,
            Some(m),
            Quota::Unknown,
            None,
            DiskMode::Sequential,
            deep::Measurement {
                multi: Err("not_selected"),
                memory: [Err("not_selected"); 3],
            },
        );
        assert_eq!((rows[0].status, rows[0].value), ("partial", Some(10.0)));
        assert_eq!((rows[1].status, rows[1].value), ("unavailable", None));
        assert_eq!(rows[1].note, "http_error");
        assert_eq!((rows[26].kind, rows[26].rank), ("download_sample", 1));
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
    fn check_available_space() {
        assert_eq!(check_space(100, 32, MIB, 16 * MIB), Ok(()));
        assert_eq!(
            check_space(100, 31, MIB, 16 * MIB),
            Err("insufficient_space")
        );
        assert_eq!(check_space(100, 32, 0, 16 * MIB), Err("space_unknown"));
        assert_eq!(
            check_space(100, u64::MAX, MIB, 16 * MIB),
            Err("space_unknown")
        );
        assert_eq!(
            check_space(u64::MAX, u64::MAX, MIB, 16 * MIB),
            Err("space_unknown")
        );
    }

    #[test]
    fn failed_unlink_is_reported() {
        let result = bench_disk(
            Err("cleanup_failed"),
            16,
            DiskMode::Sequential,
            Instant::now() + SOFT_DEADLINE,
        );
        assert_eq!(result.write_note, "cleanup_failed");
        assert_eq!(result.read_note, "cleanup_failed");
        assert_eq!(result.file_mib, None);
        assert!(!result.complete);
    }

    #[cfg(unix)]
    #[test]
    fn temp_file_is_private_and_anonymous_before_write() {
        use std::os::unix::fs::MetadataExt;
        let mut file = create_temp(&env::temp_dir()).unwrap();
        let info = file.metadata().unwrap();
        assert_eq!(info.mode() & 0o777, 0o600);
        assert_eq!(info.nlink(), 0);
        assert_eq!(check_scratch(&mut file, MIB), Ok(()));
        file.seek(io::SeekFrom::Start(1)).unwrap();
        assert_eq!(check_scratch(&mut file, MIB), Err("invalid_scratch"));
        file.write_all(b"test").unwrap();
        file.rewind().unwrap();
        assert_eq!(check_scratch(&mut file, MIB), Err("invalid_scratch"));
    }

    #[test]
    fn disk_bench_deadline_cleans_up() {
        let dir = env::temp_dir().join(format!(
            "featherprobe-benchmark-test-{}-{:016x}",
            std::process::id(),
            random_suffix()
        ));
        std::fs::create_dir(&dir).unwrap();
        // Deadline already passed: no write completes, file still removed.
        let result = bench_disk(create_temp(&dir), 16, DiskMode::Sequential, Instant::now());
        assert!(!result.complete);
        assert_eq!(result.write_note, "timeout");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir(&dir).unwrap();
    }

    #[test]
    fn disk_bench_cleans_up() {
        let dir = env::temp_dir().join(format!(
            "featherprobe-benchmark-test-{}-{:016x}",
            std::process::id(),
            random_suffix()
        ));
        std::fs::create_dir(&dir).unwrap();
        let result = bench_disk(
            create_temp(&dir),
            1,
            DiskMode::Sequential,
            Instant::now() + SOFT_DEADLINE,
        );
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

    #[test]
    fn initialization_accounts_for_partial_writes() {
        // A small fixed slice takes one partial write then returns Ok(0).
        let mut target = [0; 35];
        let mut written = 0;
        let result = fill(
            &mut &mut target[..],
            &mut [0; 32],
            2,
            Instant::now() + SOFT_DEADLINE,
            &mut written,
        );
        assert_eq!(result, Err("write_failed"));
        assert_eq!(written, 35);
    }

    #[test]
    fn selected_and_skipped_details_are_distinct() {
        for (quota, note) in [(Quota::NoLimit, "no_limit"), (Quota::Unknown, "unknown")] {
            let mut rows = Vec::new();
            details(&mut rows, quota, None, DiskMode::Both);
            assert_eq!(rows.len(), 12);
            assert_eq!(rows[0].note, note);
            assert!(rows
                .iter()
                .all(|r| r.value.is_none() && r.status == "unavailable"));
            assert!(rows[1..].iter().all(|r| r.note == "not_selected"));
        }
        let disk = bench_disk(
            Err("invalid_scratch"),
            16,
            DiskMode::Random4k,
            Instant::now(),
        );
        assert_eq!(disk.write_note, "not_selected");
        let mut rows = Vec::new();
        details(
            &mut rows,
            Quota::Limited(20.),
            Some(&disk),
            DiskMode::Random4k,
        );
        assert_eq!(
            (rows[0].value, rows[0].note.as_str()),
            (Some(20.), "limited")
        );
        assert_eq!((rows[3].value, rows[3].status), (Some(0.), "partial"));
        assert!(rows[4..]
            .iter()
            .all(|r| r.note == "invalid_scratch" && r.value.is_none()));
    }

    #[test]
    fn tmpfs_is_unscored_and_partial_random_results_keep_their_values() {
        let mut disk = DiskResult {
            tmpfs: Some(true),
            write_mib_s: Some(2000.),
            read_mib_s: Some(3000.),
            written: 16 * MIB + 512,
            random: Some(random_io::Measurement {
                direct: false,
                read: random_io::Stats {
                    ops: 10,
                    iops: Some(200.),
                    p95_us: Some(8.),
                    p99_us: Some(10.),
                    error: Some("timeout"),
                },
                write: random_io::Stats {
                    error: Some("write_failed"),
                    ..Default::default()
                },
            }),
            ..Default::default()
        };
        assert_eq!(scored_disk(Some(&disk)), (None, None));
        let mut rows = Vec::new();
        details(&mut rows, Quota::Unknown, Some(&disk), DiskMode::Both);
        assert_eq!((rows[1].value, rows[1].note.as_str()), (Some(1.), "tmpfs"));
        assert_eq!(
            (rows[2].value, rows[2].note.as_str()),
            (Some(0.), "buffered")
        );
        assert_eq!(
            (rows[3].value, rows[3].status),
            (Some(disk.written as f64), "partial")
        );
        assert!(rows[4..8]
            .iter()
            .all(|r| r.value.is_some() && r.status == "partial" && r.note == "timeout"));
        assert_eq!((rows[8].value, rows[8].status), (Some(0.), "partial"));
        assert!(rows[9..]
            .iter()
            .all(|r| r.value.is_none() && r.status == "unavailable" && r.note == "write_failed"));
        disk.tmpfs = Some(false);
        assert_eq!(scored_disk(Some(&disk)), (Some(2000.), Some(3000.)));
    }

    #[test]
    fn full_network_sample_set_fits_after_fixed_rows() {
        let mut m = speed::Measurement::default();
        m.download.samples = vec![999999999999.99; 5];
        m.upload.samples = vec![999999999999.99; 5];
        let mut rows = vec![];
        for _ in 0..9 {
            rows.push(row(
                "disk_write_mib_s",
                Some(MAX_VALUE),
                "partial",
                "测".repeat(80),
            ));
        }
        append_details(
            &mut rows,
            Some(m),
            Quota::Limited(100.),
            None,
            DiskMode::Both,
            deep::Measurement {
                multi: Ok((4, MAX_VALUE)),
                memory: [Ok(MAX_VALUE); 3],
            },
        );
        assert_eq!(rows.len(), 45);
        assert!(rows[..35].iter().all(|row| row.rank == 0));
        assert_eq!((rows[35].kind, rows[35].rank), ("download_sample", 1));
        assert_eq!((rows[44].kind, rows[44].rank), ("upload_sample", 5));
        let report = Report {
            schema_version: 1,
            plugin: ID,
            version: VERSION,
            checked_at_ms: 1780000000000,
            duration_ms: 55000,
            results: rows,
        };
        assert!(serde_json::to_vec(&report).unwrap().len() < MAX_BYTES);
    }
}
