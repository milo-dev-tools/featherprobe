//! Single-threaded hardware benchmark: CPU, memory bandwidth, and a
//! temporary-file sequential disk test. Network speed is opt-in.
//!
//! For a confirmed disk test the Agent supplies one already-unlinked file
//! on stdin. Path-based writes are only used by the standalone CLI.

use serde::Serialize;
use std::env;
use std::fs::{File, OpenOptions};
use std::hint::black_box;
use std::io::{self, Read, Seek, SeekFrom, Write};
#[cfg(unix)]
use std::os::fd::{AsFd, AsRawFd};
use std::path::Path;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(any(target_os = "linux", all(unix, test)))]
mod quota;
mod speed;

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
    network: bool,
    network_mib: u64,
    ip: &'static str,
}

impl Default for Params {
    fn default() -> Self {
        Params {
            disk_mib: 64,
            seconds: 2,
            cpu: true,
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
    for pair in args.chunks(2) {
        match *pair {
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
    tmpfs: bool,
}

/// Sequential write (with fsync) then sequential read of a `disk_mib` MiB
/// anonymous file. Require at least twice the file size in available space.
/// Error notes are categories only; no paths are reported.
fn bench_disk(
    scratch: Result<File, &'static str>,
    disk_mib: u64,
    deadline: Option<Instant>,
) -> DiskResult {
    let mut result = DiskResult {
        write_note: "unavailable",
        read_note: "unavailable",
        ..Default::default()
    };
    let total = disk_mib * MIB;
    let mut file = match scratch.and_then(|mut file| {
        check_scratch(&mut file, total)?;
        Ok(file)
    }) {
        Ok(file) => file,
        Err(reason) => {
            result.write_note = reason;
            result.read_note = reason;
            return result;
        }
    };
    #[cfg(target_os = "linux")]
    {
        let mut stat = std::mem::MaybeUninit::<libc::statfs>::uninit();
        // SAFETY: check the same live descriptor. fstatfs initializes stat on success.
        result.tmpfs = unsafe {
            libc::fstatfs(file.as_raw_fd(), stat.as_mut_ptr()) == 0
                && stat.assume_init().f_type as u64 == libc::TMPFS_MAGIC as u64
        };
    }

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
    let mut write_error: Option<&'static str> = None;
    for i in 0..disk_mib {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            write_error = Some("timeout");
            break;
        }
        block[..8].copy_from_slice(&i.to_le_bytes());
        if file.write_all(&block).is_err() {
            write_error = Some("write_failed");
            break;
        }
    }
    if write_error.is_none() && file.sync_all().is_err() {
        write_error = Some("sync_failed");
    }
    if let Some(note) = write_error {
        // A short write can leave a partial block on the file.
        result.file_mib = file.metadata().ok().map(|m| m.len() as f64 / MIB as f64);
        result.write_note = note;
        result.read_note = note;
        return result;
    }
    result.write_mib_s = Some(disk_mib as f64 / write_start.elapsed().as_secs_f64());
    result.file_mib = Some(disk_mib as f64);
    result.write_note = if result.tmpfs {
        "MiB/s 含 fsync，tmpfs 内存文件系统"
    } else {
        "MiB/s 含 fsync"
    };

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
            result.read_note = if result.tmpfs {
                "MiB/s tmpfs 内存文件系统"
            } else {
                "MiB/s 可能命中缓存"
            };
            result.complete = true;
        }
        Some(note) => result.read_note = note,
    }
    result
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

fn network_rows(results: &mut Vec<Row>, measurement: Option<speed::Measurement>) {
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
        Some(bench_disk(scratch_file(), params.disk_mib, Some(deadline)))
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
    #[cfg(target_os = "linux")]
    let percent = quota::visible_percent();
    #[cfg(not(target_os = "linux"))]
    let percent: Option<f64> = None;
    let cpu_limit = match percent {
        Some(p) => format!("可见 CPU 配额约为单核的 {p}%（组内共享）"),
        None => "CPU 有效配额未知，可能受限".to_string(),
    };
    let storage = if disk.as_ref().is_some_and(|d| d.tmpfs) {
        "，磁盘项使用 tmpfs"
    } else {
        ""
    };

    let not_selected = "not_selected";
    let mut results = Vec::with_capacity(28);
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
        Some(d) if d.complete => row("disk_file_mib", d.file_mib, "ok", "MiB 匿名临时文件"),
        Some(d) => match d.file_mib {
            Some(v) => row("disk_file_mib", Some(v), "partial", "MiB 匿名临时文件"),
            None => row("disk_file_mib", None, "unavailable", d.write_note),
        },
        None => row("disk_file_mib", None, "unavailable", not_selected),
    });
    network_rows(
        &mut results,
        params
            .network
            .then(|| speed::measure(params.network_mib, params.ip, deadline)),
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
            println!("{ID} --json [--disk-mib 16-256] [--seconds 1-5] [--items cpu,memory,disk,network] [--network-mib 10-500] [--ip auto|4|6]");
            println!(
                "Single-threaded hardware benchmark. Defaults: disk-mib 64, seconds 2, items cpu,memory,disk."
            );
            println!("Warning: the disk item writes an anonymous temporary file of disk_mib MiB (default 64, max 256), fsyncs, then reads it back. CPU and memory items each run up to seconds. Only selecting network contacts speed.cloudflare.com (default 10 MiB combined download and upload payload, plus overhead).");
            println!("Agent runs require per-run confirmation and a dedicated scratch file. Standalone disk runs use TMPDIR or /tmp.");
            return ExitCode::SUCCESS;
        }
        Some(["--version"]) => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(["--json", rest @ ..]) if rest.len() <= 10 => {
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
        network_rows(&mut rows, Some(m));
        assert_eq!((rows[0].status, rows[0].value), ("partial", Some(10.0)));
        assert_eq!((rows[1].status, rows[1].value), ("unavailable", None));
        assert_eq!(rows[1].note, "http_error");
        assert_eq!((rows[9].kind, rows[9].rank), ("download_sample", 1));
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
        let result = bench_disk(Err("cleanup_failed"), 16, None);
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
        file.seek(SeekFrom::Start(1)).unwrap();
        assert_eq!(check_scratch(&mut file, MIB), Err("invalid_scratch"));
        file.write_all(b"test").unwrap();
        file.rewind().unwrap();
        assert_eq!(check_scratch(&mut file, MIB), Err("invalid_scratch"));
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
        let result = bench_disk(create_temp(&dir), 16, Some(Instant::now()));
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
        let result = bench_disk(create_temp(&dir), 1, None);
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
