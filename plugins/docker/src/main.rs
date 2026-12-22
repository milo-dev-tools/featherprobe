//! Docker container snapshot from read-only cgroup and /proc data.
//!
//! The v1 plugin standard grants no Docker socket capability: generic
//! plugins run as UID/GID 65534 and, without network permission, seccomp
//! forbids creating sockets (Unix sockets included). This plugin therefore
//! never connects to /var/run/docker.sock and never executes external
//! commands (no docker CLI). Containers are identified only from
//! /sys/fs/cgroup (v2 unified and v1 controller hierarchies) and
//! /proc/<pid>/cgroup, /proc/<pid>/stat. Image names, container names and
//! restart counts are not available this way and are never fabricated;
//! only the first 12 characters of each container ID are reported.

use serde::Serialize;
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_BYTES: usize = 16384;
const MAX_CONTAINERS: usize = 64;
const MAX_PROCESSES_SCANNED: usize = 8192;
const MAX_DIR_ENTRIES: usize = 8192;
/// Linux USER_HZ on x86_64/aarch64 is 100 in practice; without a libc
/// dependency this is the documented assumption for starttime conversion.
const CLK_TCK: f64 = 100.0;
const V1_CONTROLLERS: [&str; 8] = [
    "cpu,cpuacct",
    "cpuacct,cpu",
    "memory",
    "systemd",
    "devices",
    "blkio",
    "pids",
    "freezer",
];

fn parse(args: &[&str]) -> Option<(u64, bool)> {
    let (mut seconds, mut full) = (None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--seconds", s @ ("1" | "2")] if seconds.is_none() => seconds = s.parse().ok(),
            ["--detail", mode @ ("summary" | "full")] if full.is_none() => {
                full = Some(mode == "full")
            }
            _ => return None,
        }
    }
    Some((seconds.unwrap_or(1), full.unwrap_or(true)))
}

// ---------- pure parsing helpers (unit tested) ----------

fn is_container_id(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn short_id(full: &str) -> String {
    full.chars().take(12).collect()
}

/// Extract a container ID from one cgroup path component, accepting the
/// systemd scope form `docker-<64hex>.scope` and the plain `<64hex>` form
/// used under a `docker/` directory. The plain form is only accepted when
/// `under_docker_dir` is set, so unrelated 64-hex cgroups are not claimed.
fn id_from_component(name: &str, under_docker_dir: bool) -> Option<String> {
    if let Some(rest) = name.strip_prefix("docker-") {
        if let Some(id) = rest.strip_suffix(".scope") {
            if is_container_id(id) {
                return Some(id.to_owned());
            }
        }
        return None;
    }
    if under_docker_dir && is_container_id(name) {
        return Some(name.to_owned());
    }
    None
}

/// Find a Docker container ID anywhere in a cgroup path such as
/// `/system.slice/docker-<id>.scope` or `/docker/<id>`.
fn id_from_cgroup_path(path: &str) -> Option<String> {
    let mut prev_docker = false;
    for part in path.split('/').filter(|p| !p.is_empty()) {
        if let Some(id) = id_from_component(part, prev_docker) {
            return Some(id);
        }
        prev_docker = part == "docker";
    }
    None
}

/// Parse one /proc/<pid>/cgroup line into (controllers, path). The v2
/// unified line is `0::/path`; v1 lines are `5:cpu,cpuacct:/path`.
fn parse_proc_cgroup_line(line: &str) -> Option<(&str, &str)> {
    let mut it = line.splitn(3, ':');
    let _hierarchy = it.next()?;
    let controllers = it.next()?;
    let path = it.next()?;
    if path.starts_with('/') {
        Some((controllers, path))
    } else {
        None
    }
}

/// cgroup v2 cpu.stat: cumulative CPU time in microseconds.
fn parse_cpu_stat_usage_usec(text: &str) -> Option<u64> {
    text.lines().find_map(|line| {
        let mut it = line.split_whitespace();
        match (it.next(), it.next()) {
            (Some("usage_usec"), Some(v)) => v.parse().ok(),
            _ => None,
        }
    })
}

/// cgroup v2 memory.max: a byte count, or `max` for no limit.
fn parse_memory_max(text: &str) -> Option<Option<u64>> {
    let t = text.trim();
    if t == "max" {
        Some(None)
    } else {
        t.parse::<u64>().ok().map(Some)
    }
}

/// cgroup v1 memory.limit_in_bytes: huge sentinel values mean unlimited.
fn parse_memory_limit_v1(text: &str) -> Option<Option<u64>> {
    let v: u64 = text.trim().parse().ok()?;
    if v >= (1u64 << 60) {
        Some(None)
    } else {
        Some(Some(v))
    }
}

/// CPU percent where one fully busy logical core is 100%. Multi-core
/// containers can exceed 100%.
fn cpu_pct(before_usec: u64, after_usec: u64, elapsed: Duration) -> Option<f64> {
    let elapsed_usec = elapsed.as_micros() as f64;
    if elapsed_usec <= 0.0 || after_usec < before_usec {
        return None;
    }
    let pct = (after_usec - before_usec) as f64 / elapsed_usec * 100.0;
    (0.0..=100_000.0).contains(&pct).then_some(pct)
}

fn memory_pct(current_bytes: u64, limit_bytes: u64) -> Option<f64> {
    if limit_bytes == 0 {
        return None;
    }
    Some(current_bytes as f64 / limit_bytes as f64 * 100.0)
}

/// comm from /proc/<pid>/stat, between the first '(' and the last ')'.
fn parse_stat_comm(text: &str) -> Option<&str> {
    let start = text.find('(')? + 1;
    let end = text.rfind(')')?;
    (end > start).then(|| &text[start..end])
}

/// starttime (field 22, clock ticks since boot) from /proc/<pid>/stat.
/// Fields after the parenthesised comm start at field 3 (state).
fn parse_stat_starttime(text: &str) -> Option<u64> {
    let after = &text[text.rfind(')')? + 1..];
    after.split_whitespace().nth(22 - 3)?.parse().ok()
}

fn parse_uptime_sec(text: &str) -> Option<f64> {
    text.split_whitespace().next()?.parse().ok()
}

/// btime (boot time, epoch seconds) from /proc/stat.
fn parse_btime(text: &str) -> Option<u64> {
    text.lines().find_map(|line| {
        let mut it = line.split_whitespace();
        match (it.next(), it.next()) {
            (Some("btime"), Some(v)) => v.parse().ok(),
            _ => None,
        }
    })
}

fn rounded(v: Option<f64>) -> Option<f64> {
    v.filter(|x| x.is_finite() && (0.0..=1_000_000_000_000.0).contains(x))
        .map(|x| (x * 100.).round() / 100.)
}

fn mib(bytes: u64) -> f64 {
    bytes as f64 / 1_048_576.0
}

// ---------- discovery ----------

#[derive(Default)]
struct Container {
    /// Candidate cgroup directories (v2 unified and/or v1 controllers).
    dirs: Vec<PathBuf>,
    /// PIDs seen in /proc whose cgroup names this container.
    proc_pids: Vec<u32>,
}

#[derive(Default)]
struct Discovery {
    containers: BTreeMap<String, Container>,
    /// A docker scope / docker cgroup directory was present.
    scope_signal: bool,
    dockerd_visible: bool,
    proc_scan_ok: bool,
    truncated: bool,
}

fn add_container(d: &mut Discovery, id: String, dir: Option<PathBuf>) {
    let entry = d.containers.entry(id).or_default();
    if let Some(dir) = dir {
        if !entry.dirs.contains(&dir) {
            entry.dirs.push(dir);
        }
    }
}

/// Scan one directory whose entries may be container cgroups. When
/// `under_docker_dir` is false only `docker-<id>.scope` names match.
fn scan_cgroup_dir(d: &mut Discovery, dir: &Path, under_docker_dir: bool) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.take(MAX_DIR_ENTRIES).flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if let Some(id) = id_from_component(name, under_docker_dir) {
            d.scope_signal = true;
            add_container(d, id, Some(entry.path()));
        }
    }
}

fn discover_cgroups(d: &mut Discovery) {
    let root = Path::new("/sys/fs/cgroup");
    // cgroup v2 unified hierarchy.
    scan_cgroup_dir(d, &root.join("system.slice"), false);
    if root.join("docker").is_dir() || root.join("system.slice/docker.service").is_dir() {
        d.scope_signal = true;
    }
    scan_cgroup_dir(d, &root.join("docker"), true);
    // cgroup v1 controller hierarchies.
    for ctrl in V1_CONTROLLERS {
        let base = root.join(ctrl);
        if base.join("docker").is_dir() {
            d.scope_signal = true;
        }
        scan_cgroup_dir(d, &base.join("docker"), true);
        scan_cgroup_dir(d, &base.join("system.slice"), false);
    }
}

/// Bounded /proc scan: dockerd/containerd visibility by comm name only,
/// plus a fallback container enumeration from /proc/<pid>/cgroup. No
/// command lines, environment or usernames are read or reported.
fn scan_proc(d: &mut Discovery) {
    let Ok(entries) = fs::read_dir("/proc") else {
        return;
    };
    let mut pids: Vec<u32> = entries
        .take(MAX_DIR_ENTRIES)
        .flatten()
        .filter_map(|e| e.file_name().to_str().and_then(|n| n.parse().ok()))
        .collect();
    pids.sort_unstable();
    pids.truncate(MAX_PROCESSES_SCANNED);
    d.proc_scan_ok = true;
    for pid in pids {
        let base = PathBuf::from(format!("/proc/{pid}"));
        if let Ok(stat) = fs::read_to_string(base.join("stat")) {
            if let Some(comm) = parse_stat_comm(&stat) {
                // comm is truncated to 15 bytes by the kernel.
                if comm == "dockerd" || comm == "containerd" {
                    d.dockerd_visible = true;
                }
            }
        }
        if let Ok(cgroup) = fs::read_to_string(base.join("cgroup")) {
            for line in cgroup.lines() {
                let Some((controllers, path)) = parse_proc_cgroup_line(line) else {
                    continue;
                };
                let Some(id) = id_from_cgroup_path(path) else {
                    continue;
                };
                d.scope_signal = true;
                let dir = if controllers.is_empty() {
                    PathBuf::from(format!("/sys/fs/cgroup{path}"))
                } else {
                    PathBuf::from(format!("/sys/fs/cgroup/{controllers}{path}"))
                };
                add_container(d, id.clone(), Some(dir));
                if let Some(c) = d.containers.get_mut(&id) {
                    if c.proc_pids.len() < MAX_PROCESSES_SCANNED {
                        c.proc_pids.push(pid);
                    }
                }
            }
        }
    }
}

// ---------- per-container sampling ----------

#[derive(Default, Clone)]
struct Sample {
    cpu_usec: Option<u64>,
    memory_bytes: Option<u64>,
    /// Outer None: unknown. Inner None: no limit set.
    memory_limit: Option<Option<u64>>,
    processes: Option<u64>,
    main_pid: Option<u32>,
}

fn read_u64(path: &Path) -> Option<u64> {
    fs::read_to_string(path).ok()?.trim().parse().ok()
}

fn sample_container(c: &Container) -> Sample {
    let mut s = Sample::default();
    for dir in &c.dirs {
        if s.cpu_usec.is_none() {
            // v2 cpu.stat usage_usec; v1 cpuacct.usage is nanoseconds.
            s.cpu_usec = fs::read_to_string(dir.join("cpu.stat"))
                .ok()
                .and_then(|t| parse_cpu_stat_usage_usec(&t))
                .or_else(|| read_u64(&dir.join("cpuacct.usage")).map(|ns| ns / 1000));
        }
        if s.memory_bytes.is_none() {
            s.memory_bytes = read_u64(&dir.join("memory.current"))
                .or_else(|| read_u64(&dir.join("memory.usage_in_bytes")));
        }
        if s.memory_limit.is_none() {
            s.memory_limit = fs::read_to_string(dir.join("memory.max"))
                .ok()
                .and_then(|t| parse_memory_max(&t))
                .or_else(|| {
                    fs::read_to_string(dir.join("memory.limit_in_bytes"))
                        .ok()
                        .and_then(|t| parse_memory_limit_v1(&t))
                });
        }
        if s.processes.is_none() {
            if let Ok(procs) = fs::read_to_string(dir.join("cgroup.procs")) {
                let pids: Vec<u32> = procs
                    .lines()
                    .filter_map(|l| l.trim().parse().ok())
                    .take(MAX_PROCESSES_SCANNED)
                    .collect();
                s.processes = Some(pids.len() as u64);
                s.main_pid = pids.iter().min().copied();
            }
        }
    }
    if s.processes.is_none() && !c.proc_pids.is_empty() {
        s.processes = Some(c.proc_pids.len() as u64);
        s.main_pid = c.proc_pids.iter().min().copied();
    }
    s
}

/// Runtime of the container's lowest PID (usually its init process) from
/// /proc/<pid>/stat starttime against /proc/uptime, cross-checked with
/// btime from /proc/stat when available. None when not derivable.
fn uptime_sec(main_pid: Option<u32>) -> Option<u64> {
    let pid = main_pid?;
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let start_ticks = parse_stat_starttime(&stat)? as f64;
    let boot_uptime = fs::read_to_string("/proc/uptime")
        .ok()
        .and_then(|t| parse_uptime_sec(&t));
    let mut age = boot_uptime.map(|up| up - start_ticks / CLK_TCK);
    if age.is_none() {
        // Fall back to btime + starttime against the wall clock.
        if let (Some(btime), Ok(now)) = (
            fs::read_to_string("/proc/stat")
                .ok()
                .and_then(|t| parse_btime(&t)),
            SystemTime::now().duration_since(UNIX_EPOCH),
        ) {
            age = Some(now.as_secs_f64() - (btime as f64 + start_ticks / CLK_TCK));
        }
    }
    age.filter(|a| (0.0..=3_153_600_000.0).contains(a))
        .map(|a| a as u64)
}

// ---------- report ----------

#[derive(Serialize, Clone)]
struct Row {
    kind: &'static str,
    rank: usize,
    id: Option<String>,
    value: Option<f64>,
    memory_mib: Option<f64>,
    cpu_pct: Option<f64>,
    processes: Option<u64>,
    uptime_sec: Option<u64>,
    status: &'static str,
}

impl Row {
    fn summary(kind: &'static str, value: Option<f64>, status: &'static str) -> Row {
        Row {
            kind,
            rank: 0,
            id: None,
            value: rounded(value),
            memory_mib: None,
            cpu_pct: None,
            processes: None,
            uptime_sec: None,
            status,
        }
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

/// Serialize within the stdout budget, dropping lowest-ranked container
/// rows first and always keeping the fixed summary rows.
fn encode(mut report: Report) -> Option<String> {
    loop {
        let line = serde_json::to_string(&report).ok()?;
        if line.len() < MAX_BYTES {
            return Some(line);
        }
        let pos = report.results.iter().rposition(|r| r.kind == "container")?;
        report.results.remove(pos);
    }
}

fn run(seconds: u64, full: bool) -> Option<()> {
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let start = Instant::now();

    let mut discovery = Discovery::default();
    discover_cgroups(&mut discovery);
    scan_proc(&mut discovery);
    // Existence only: stat, never read contents.
    let data_dir_signal = fs::metadata("/var/lib/docker").is_ok();
    let docker_present = discovery.scope_signal || discovery.dockerd_visible || data_dir_signal;

    if !docker_present {
        // No signal at all: the summary line reports unavailable and the
        // remaining fixed rows stay null, still exiting 0.
        let kinds = [
            "summary",
            "containers",
            "running",
            "empty",
            "memory_total_mib",
            "dockerd",
            "alert",
        ];
        let results = kinds
            .iter()
            .map(|k| {
                let value = if *k == "dockerd" && discovery.proc_scan_ok {
                    Some(0.0)
                } else {
                    None
                };
                Row::summary(k, value, "unavailable")
            })
            .collect();
        let report = Report {
            schema_version: 1,
            plugin: ID,
            version: VERSION,
            checked_at_ms,
            duration_ms: start.elapsed().as_millis(),
            results,
        };
        println!("{}", encode(report)?);
        return Some(());
    }

    // Bound the sampled set deterministically by full ID.
    let mut ids: Vec<String> = discovery.containers.keys().cloned().collect();
    if ids.len() > MAX_CONTAINERS {
        discovery.truncated = true;
        ids.truncate(MAX_CONTAINERS);
    }

    // Two CPU samples `seconds` apart; other fields come from the second.
    let first: BTreeMap<String, Sample> = ids
        .iter()
        .map(|id| (id.clone(), sample_container(&discovery.containers[id])))
        .collect();
    let sample_start = Instant::now();
    std::thread::sleep(Duration::from_secs(seconds));
    let elapsed = sample_start.elapsed();
    let second: BTreeMap<String, Sample> = ids
        .iter()
        .map(|id| (id.clone(), sample_container(&discovery.containers[id])))
        .collect();

    struct ContainerRow {
        id: String,
        sample: Sample,
        cpu: Option<f64>,
        mem_pct: Option<f64>,
    }
    let mut containers: Vec<ContainerRow> = ids
        .iter()
        .map(|id| {
            let sample = second[id].clone();
            let cpu = match (first[id].cpu_usec, sample.cpu_usec) {
                (Some(a), Some(b)) => cpu_pct(a, b, elapsed),
                _ => None,
            };
            let mem_pct = match (sample.memory_bytes, sample.memory_limit) {
                (Some(cur), Some(Some(limit))) => memory_pct(cur, limit),
                _ => None,
            };
            ContainerRow {
                id: id.clone(),
                sample,
                cpu,
                mem_pct,
            }
        })
        .collect();
    // Rank by memory use descending, unknown last, then short ID.
    containers.sort_by(|a, b| {
        b.sample
            .memory_bytes
            .cmp(&a.sample.memory_bytes)
            .then_with(|| a.id.cmp(&b.id))
    });

    let total = containers.len() as u64;
    let running = containers
        .iter()
        .filter(|c| c.sample.processes.is_some_and(|p| p > 0))
        .count() as u64;
    let empty = containers
        .iter()
        .filter(|c| c.sample.processes == Some(0))
        .count() as u64;
    let high_memory = containers
        .iter()
        .filter(|c| c.mem_pct.is_some_and(|p| p >= 90.0))
        .count() as u64;
    let alerts = high_memory + empty + u64::from(discovery.truncated);
    // Sum only when every sampled container reported memory; a partial
    // sum would understate the total, so it stays null instead.
    let memory_total = if containers.iter().all(|c| c.sample.memory_bytes.is_some()) {
        Some(mib(containers
            .iter()
            .filter_map(|c| c.sample.memory_bytes)
            .sum()))
    } else {
        None
    };
    let dockerd = if discovery.dockerd_visible {
        Some(1.0)
    } else if discovery.proc_scan_ok {
        Some(0.0)
    } else {
        None
    };

    let mut results = vec![
        Row::summary(
            "summary",
            Some(1.0),
            if alerts > 0 { "notice" } else { "ok" },
        ),
        Row::summary("containers", Some(total as f64), "ok"),
        Row::summary("running", Some(running as f64), "ok"),
        Row::summary(
            "empty",
            Some(empty as f64),
            if empty > 0 { "notice" } else { "ok" },
        ),
        Row::summary("memory_total_mib", memory_total, "ok"),
        Row::summary("dockerd", dockerd, "ok"),
        Row::summary(
            "alert",
            Some(alerts as f64),
            if alerts > 0 { "notice" } else { "ok" },
        ),
    ];

    if full {
        for (i, c) in containers.iter().enumerate() {
            let status = match c.sample.processes {
                None => "unavailable",
                Some(0) => "empty",
                Some(_) if c.mem_pct.is_some_and(|p| p >= 90.0) => "notice",
                Some(_) => "running",
            };
            results.push(Row {
                kind: "container",
                rank: i + 1,
                id: Some(short_id(&c.id)),
                // value: memory limit in MiB; null = unlimited or unknown.
                value: rounded(match c.sample.memory_limit {
                    Some(Some(limit)) => Some(mib(limit)),
                    _ => None,
                }),
                memory_mib: rounded(c.sample.memory_bytes.map(mib)),
                cpu_pct: rounded(c.cpu),
                processes: c.sample.processes,
                uptime_sec: uptime_sec(c.sample.main_pid),
                status,
            });
        }
    }

    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms: start.elapsed().as_millis(),
        results,
    };
    println!("{}", encode(report)?);
    Some(())
}

fn main() -> ExitCode {
    let args = env::args_os().skip(1).take(8).collect::<Vec<_>>();
    let args = args.iter().map(|s| s.to_str()).collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--help"]) => {
            println!("{ID} --json [--seconds 1|2] [--detail summary|full]");
            println!("Read-only Docker container snapshot from cgroup and /proc. Default: sample CPU for 1 second with per-container rows. Use summary for totals only.");
            println!("Never connects to the Docker socket and never runs external commands, so image names, container names and restart counts are unavailable. Only 12-character short IDs are reported.");
            println!("Limits: at most {MAX_CONTAINERS} containers, {MAX_PROCESSES_SCANNED} processes scanned, {MAX_BYTES} bytes of stdout.");
            return ExitCode::SUCCESS;
        }
        Some(["--version"]) => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(["--json", rest @ ..]) => {
            if let Some((seconds, full)) = parse(rest) {
                if run(seconds, full).is_some() {
                    return ExitCode::SUCCESS;
                }
                eprintln!("Unable to produce report");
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

    const ID64: &str = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";

    #[test]
    fn cgroup_path_parsing() {
        assert_eq!(ID64.len(), 64);
        assert_eq!(
            id_from_cgroup_path(&format!("/system.slice/docker-{ID64}.scope")).as_deref(),
            Some(ID64)
        );
        assert_eq!(
            id_from_cgroup_path(&format!("/docker/{ID64}")).as_deref(),
            Some(ID64)
        );
        // Plain 64-hex outside a docker directory is not claimed.
        assert_eq!(id_from_cgroup_path(&format!("/kubepods/{ID64}")), None);
        assert_eq!(id_from_cgroup_path("/system.slice/docker.service"), None);
        assert_eq!(id_from_cgroup_path("/"), None);
        assert_eq!(id_from_component("docker-xyz.scope", false), None);
        assert_eq!(short_id(ID64), "a1b2c3d4e5f6");
        assert_eq!(short_id(ID64).len(), 12);
    }

    #[test]
    fn proc_cgroup_lines() {
        assert_eq!(
            parse_proc_cgroup_line("0::/system.slice/docker-x.scope"),
            Some(("", "/system.slice/docker-x.scope"))
        );
        assert_eq!(
            parse_proc_cgroup_line("5:cpu,cpuacct:/docker/abc"),
            Some(("cpu,cpuacct", "/docker/abc"))
        );
        assert_eq!(parse_proc_cgroup_line("garbage"), None);
    }

    #[test]
    fn cpu_and_memory_parsing() {
        assert_eq!(
            parse_cpu_stat_usage_usec("usage_usec 123456\nuser_usec 1\n"),
            Some(123456)
        );
        assert_eq!(parse_cpu_stat_usage_usec("user_usec 1\n"), None);
        assert_eq!(parse_memory_max("max\n"), Some(None));
        assert_eq!(parse_memory_max("536870912\n"), Some(Some(536870912)));
        assert_eq!(parse_memory_max("bogus"), None);
        assert_eq!(
            parse_memory_limit_v1("9223372036854771712"),
            Some(None)
        );
        assert_eq!(parse_memory_limit_v1("268435456"), Some(Some(268435456)));
    }

    #[test]
    fn cpu_percent_single_core_basis() {
        // Half a core-second over one second is 50%.
        assert_eq!(
            cpu_pct(1_000_000, 1_500_000, Duration::from_secs(1)),
            Some(50.0)
        );
        // Two cores busy over two seconds is 200%.
        assert_eq!(
            cpu_pct(0, 4_000_000, Duration::from_secs(2)),
            Some(200.0)
        );
        assert_eq!(cpu_pct(10, 5, Duration::from_secs(1)), None);
        assert_eq!(cpu_pct(0, 10, Duration::ZERO), None);
        assert_eq!(memory_pct(240, 256), Some(93.75));
        assert_eq!(memory_pct(1, 0), None);
    }

    #[test]
    fn proc_stat_parsing() {
        // comm may contain spaces and parentheses.
        let stat = "123 (my (odd) proc) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 424242 20";
        assert_eq!(parse_stat_comm(stat), Some("my (odd) proc"));
        assert_eq!(parse_stat_starttime(stat), Some(424242));
        assert_eq!(parse_uptime_sec("12345.67 890.1"), Some(12345.67));
        assert_eq!(parse_btime("cpu 1 2\nbtime 1700000000\n"), Some(1700000000));
    }

    #[test]
    fn cli_parsing() {
        assert_eq!(parse(&[]), Some((1, true)));
        assert_eq!(parse(&["--seconds", "2"]), Some((2, true)));
        assert_eq!(parse(&["--detail", "summary"]), Some((1, false)));
        assert_eq!(parse(&["--seconds", "3"]), None);
        assert_eq!(parse(&["--seconds", "1", "--seconds", "2"]), None);
        assert_eq!(parse(&["--detail", "all"]), None);
        assert_eq!(parse(&["--seconds"]), None);
    }
}
