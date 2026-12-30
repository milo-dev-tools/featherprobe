//! The reviewed high-cost profile is a narrow exception. The Hub consumes
//! the user's one-time grant; the node independently checks the WSS command,
//! signed profile, CPU, disk and network budgets, and local replay guards before execution.
mod community;
use super::{management, regionspeed, Result};
use serde_json::{json, Value};
use std::ffi::CStr;
use std::fs::File;
use std::io::{self, ErrorKind};
use std::os::unix::{
    fs::MetadataExt,
    io::{AsRawFd, FromRawFd},
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(super) const ID: &str = "featherprobe-benchmark";
const COOLDOWN: u64 = 600;
const GRANT_LIFETIME: u64 = 60;
const SCRATCH: &str = "scratch_unavailable";
const CLEANUP: &str = "scratch_cleanup_failed";
const ROOT: &CStr = c"featherprobe-benchmark";

pub(super) fn requires_confirmation(plugin: &str) -> bool {
    matches!(plugin, ID | regionspeed::ID)
}

pub(super) const LEGACY: &str = "0.1.0";
pub(super) const WITH_NETWORK: &str = "0.2.0";
pub(super) const WITH_RANDOM: &str = "0.3.0";
pub(super) const WITH_DEEP: &str = "0.4.0";
const MAX_THREADS: u64 = 4;
const UPGRADES: &[(&str, &str, &[&str])] = &[
    (LEGACY, WITH_NETWORK, &["network.bulk"]),
    (LEGACY, WITH_RANDOM, &["network.bulk"]),
    (WITH_NETWORK, WITH_RANDOM, &[]),
    (LEGACY, WITH_DEEP, &["network.bulk", "cpu.multithread"]),
    (WITH_NETWORK, WITH_DEEP, &["cpu.multithread"]),
    (WITH_RANDOM, WITH_DEEP, &["cpu.multithread"]),
];
const RANDOM_OPS: u64 = 4096;
const BLOCK_BYTES: u64 = 4096;

pub(super) fn allows_update(from: &str, to: &str) -> bool {
    UPGRADES
        .iter()
        .any(|(old, new, _)| *old == from && *new == to)
}

// Validate the request shape before dispatch. Before any download, check
// again with the installed version from the signed local receipt.
pub(super) fn check_upgrade(from: Option<&str>, to: &str, msg: &Value) -> Result<()> {
    let approved = msg.get("approved_permissions");
    let mut error = "invalid_params";
    for &(old, new, required) in UPGRADES {
        if new != to || from.is_some_and(|v| old != v) {
            continue;
        }
        if required.is_empty() {
            if approved.is_none() {
                return Ok(());
            }
        } else {
            if approved.is_some_and(|v| *v == json!(required)) {
                return Ok(());
            }
            error = "confirmation_required";
        }
    }
    Err(error)
}

pub(super) fn reviewed(doc: &Value) -> bool {
    let m = &doc["manifest"];
    let defaults = ["cpu", "memory", "disk"];
    let mut parameters = json!({
        "items":{"type":"enum_list","choices":defaults,"default":defaults},
        "seconds":{"type":"integer","minimum":1,"maximum":5,"default":2},
        "disk_mib":{"type":"integer","minimum":16,"maximum":256,"default":64}
    });
    let mut cost = json!({"cpu_threads":1, "temporary_bytes":268435456});
    let (min_agent, permissions) = match m["version"].as_str() {
        Some(LEGACY) => (
            "0.10.0",
            json!(["cpu.benchmark", "disk.temporary", "system.read"]),
        ),
        Some(version @ (WITH_NETWORK | WITH_RANDOM | WITH_DEEP)) => {
            parameters["items"]["choices"] = json!(["cpu", "memory", "disk", "network"]);
            parameters["network_mib"] =
                json!({"type":"integer","minimum":10,"maximum":500,"default":10});
            parameters["ip"] = json!({"type":"enum","choices":["auto","4","6"],"default":"auto"});
            cost["network_bytes"] = json!(524288000);
            let minimum = if matches!(version, WITH_RANDOM | WITH_DEEP) {
                parameters["disk_mode"] = json!({
                    "type":"enum","choices":["sequential","random4k","both"],"default":"sequential"
                });
                "0.13.0"
            } else {
                "0.12.0"
            };
            let mut permissions = vec![
                "cpu.benchmark",
                "disk.temporary",
                "system.read",
                "network.bulk",
            ];
            if version == WITH_DEEP {
                permissions.push("cpu.multithread");
                cost["cpu_threads"] = json!(MAX_THREADS);
                parameters["cpu_threads"] =
                    json!({"type":"integer","minimum":1,"maximum":MAX_THREADS,"default":1});
                parameters["memory_mode"] =
                    json!({"type":"enum","choices":["copy","deep"],"default":"copy"});
                if !deep_layout(&doc["report"]) {
                    return false;
                }
            }
            (minimum, json!(permissions))
        }
        _ => return false,
    };
    m["id"] == ID
        && m["name"] == "硬件测评"
        && m["category"] == "benchmark"
        && doc["metadata"]["author"] == "FeatherProbe"
        && doc["metadata"]["min_agent_version"] == min_agent
        && m["cache_ttl_sec"] == 0
        && m["permissions"] == permissions
        && doc["cost"] == cost
        && m["limits"]
            == json!({"memory_mib":32,"min_interval_sec":COOLDOWN,
            "stderr_bytes":1024,"stdout_bytes":8192,"timeout_sec":60})
        && m["parameters"] == parameters
}

#[derive(Debug, PartialEq)]
struct Budget {
    cpu_threads: u64,
    disk_bytes: u64,
    network_bytes: u64,
}

// Random writes overwrite the same anonymous file. Keep RLIMIT_FSIZE and
// scratch free-space checks tied to its size, not the cumulative byte count.
fn write_limit(bytes: u64, mode: &Value) -> Result<u64> {
    match mode.as_str() {
        Some("sequential") => Ok(bytes),
        Some("both" | "random4k") if bytes == 0 => Ok(0),
        Some("both" | "random4k") => Ok(bytes + RANDOM_OPS * BLOCK_BYTES),
        _ => Err("invalid_params"),
    }
}

// Validate the relationship between normalized parameters, in addition
// to the individual bounds checked by the descriptor.
pub(super) fn deep_selection(params: &Value) -> Result<u64> {
    let items = params["items"].as_array().ok_or("invalid_params")?;
    let threads = params["cpu_threads"]
        .as_u64()
        .filter(|n| (1..=MAX_THREADS).contains(n))
        .ok_or("invalid_params")?;
    if (threads > 1 && !items.iter().any(|s| s == "cpu"))
        || !(params["memory_mode"] == "copy"
            || (params["memory_mode"] == "deep" && items.iter().any(|s| s == "memory")))
    {
        return Err("invalid_params");
    }
    Ok(threads)
}

fn hardware_budget(v: &Value, params: &Value) -> Result<(Budget, usize)> {
    let grant = &v["benchmark"];
    let items = params["items"].as_array().ok_or("invalid_params")?;
    let selected = |name: &str| items.iter().any(|s| s == name);
    let disk_bytes = if selected("disk") {
        params["disk_mib"]
            .as_u64()
            .filter(|n| (16..=256).contains(n))
            .ok_or("invalid_params")?
            << 20
    } else {
        0
    };
    let network_bytes = if selected("network") {
        params["network_mib"]
            .as_u64()
            .filter(|n| (10..=500).contains(n))
            .ok_or("invalid_params")?
            << 20
    } else {
        0
    };
    let cpu_threads = if v["version"] == WITH_DEEP {
        deep_selection(params)?
    } else {
        1
    };
    if cpu_threads > 1 && grant["multithread_confirmed"] != true {
        return Err("confirmation_required");
    }
    let fields = match v["version"].as_str() {
        Some(LEGACY) if network_bytes == 0 => 4,
        Some(WITH_NETWORK) => 5,
        Some(WITH_RANDOM | WITH_DEEP)
            if grant["disk_write_bytes"] == write_limit(disk_bytes, &params["disk_mode"])? =>
        {
            6 + usize::from(cpu_threads > 1)
        }
        _ => return Err("confirmation_required"),
    };
    Ok((
        Budget {
            cpu_threads,
            disk_bytes,
            network_bytes,
        },
        fields,
    ))
}

fn confirmation(v: &Value, params: &Value, now: u64) -> Result<Budget> {
    // generic::executable matched the signed version, then Descriptor::arguments
    // validated and expanded params. Do not accept implicit defaults on the wire.
    let grant = &v["benchmark"];
    let expiry = grant["expires_at"]
        .as_u64()
        .ok_or("confirmation_required")?;
    let (budget, fields) = match v["plugin"].as_str() {
        Some(ID) => hardware_budget(v, params)?,
        Some(regionspeed::ID) if regionspeed::supported(&v["version"]) => (
            Budget {
                cpu_threads: 1,
                disk_bytes: 0,
                network_bytes: regionspeed::network_bytes(params)?,
            },
            5,
        ),
        _ => return Err("confirmation_required"),
    };
    if !management::valid_uuid(v["run_id"].as_str().unwrap_or(""))
        || v["params"] != *params
        || !grant.as_object().is_some_and(|o| o.len() == fields)
        || grant["confirmed"] != true
        || grant["cpu_threads"] != budget.cpu_threads
        || grant["temporary_bytes"] != budget.disk_bytes
        || (fields >= 5 && grant["network_bytes"] != budget.network_bytes)
    {
        return Err("confirmation_required");
    }
    if expiry <= now || expiry - now > GRANT_LIFETIME {
        return Err("confirmation_expired");
    }
    Ok(budget)
}

// The 0.3 report carries cumulative counters, including bytes transferred
// before an error. Values are serialized as doubles even for integer counts.
fn counter(row: &Value, limit: u64) -> Option<u64> {
    row["value"]
        .as_f64()
        .filter(|n| n.fract() == 0.0 && (0.0..=limit as f64).contains(n))
        .map(|n| n as u64)
}

const FIXED: [&str; 30] = [
    "cpu_score",
    "cpu_ops",
    "memory_mib_s",
    "disk_write_mib_s",
    "disk_read_mib_s",
    "total_score",
    "cores",
    "mem_total_mib",
    "disk_file_mib",
    "download_mbps",
    "upload_mbps",
    "download_peak_mbps",
    "upload_peak_mbps",
    "latency_ms",
    "jitter_ms",
    "download_bytes",
    "upload_bytes",
    "ip_version",
    "cpu_quota_pct",
    "disk_fs",
    "disk_io_mode",
    "disk_written_bytes",
    "random_read_ops",
    "random_read_iops",
    "random_read_p95_us",
    "random_read_p99_us",
    "random_write_ops",
    "random_write_iops",
    "random_write_p95_us",
    "random_write_p99_us",
];
const EXTRA: [&str; 5] = [
    "cpu_threads",
    "cpu_multi_ops",
    "memory_read_mib_s",
    "memory_write_mib_s",
    "memory_latency_ns",
];

fn deep_layout(report: &Value) -> bool {
    let f = &report["fields"];
    let kinds = FIXED
        .into_iter()
        .chain(EXTRA)
        .chain(["download_sample", "upload_sample"]);
    report["min_rows"] == 35
        && report["max_rows"] == 45
        && report["row_key"] == json!(["kind", "rank"])
        && f.as_object().is_some_and(|obj| obj.len() == 5)
        && f["kind"]["type"] == "enum"
        && f["kind"]["nullable"] != true
        && f["kind"]["choices"]
            .as_array()
            .is_some_and(|choices| choices.iter().map(Value::as_str).eq(kinds.map(Some)))
        && f["status"]["type"] == "enum"
        && f["status"]["nullable"] != true
        && f["status"]["choices"] == json!(["ok", "unavailable", "partial"])
        && f["rank"]["type"] == "integer"
        && f["rank"]["nullable"] != true
        && f["rank"]["minimum"] == 0
        && f["rank"]["maximum"] == 5
        && f["note"]["type"] == "string"
        && f["note"]["max_length"] == 128
        && f["note"]["nullable"] == true
        && f["value"]["type"] == "number"
        && f["value"]["nullable"] == true
        && f["value"]["minimum"] == 0
        && f["value"]["maximum"] == 1_000_000_000_000u64
}

fn skipped(row: &Value) -> bool {
    row["value"].is_null() && row["status"] == "unavailable" && row["note"] == "not_selected"
}

// Extra metrics must match the approved run. Thread count and throughput
// describe one measurement, and cannot independently succeed or fail.
fn valid_deep(rows: &[Value], params: &Value, baseline: &Value) -> bool {
    let Ok(threads) = deep_selection(params) else {
        return false;
    };
    if rows.len() != EXTRA.len()
        || rows
            .iter()
            .zip(EXTRA)
            .any(|(r, k)| r["kind"] != k || r["rank"] != 0)
    {
        return false;
    }
    let (cpu, memory) = rows.split_at(2);
    let measured = |r: &Value, unit: &str| {
        r["status"] == "ok" && r["note"] == unit && r["value"].as_f64().is_some_and(|v| v > 0.0)
    };
    let failed = |r: &Value| r["status"] == "unavailable" && r["value"].is_null();
    let cpu_ok = if threads == 1 {
        cpu.iter().all(skipped)
    } else if cpu[0]["status"] == "ok" {
        baseline["status"] == "ok"
            && baseline["value"].as_f64().is_some_and(|n| n > 0.)
            && measured(&cpu[0], "threads")
            && counter(&cpu[0], MAX_THREADS) == Some(threads)
            && measured(&cpu[1], "ops/s")
    } else {
        cpu.iter().all(failed)
            && cpu[0]["note"] == cpu[1]["note"]
            && matches!(
                cpu[0]["note"].as_str(),
                Some("affinity_unknown" | "insufficient_cpus" | "thread_unavailable" | "timeout")
            )
    };
    if !cpu_ok {
        return false;
    }
    if params["memory_mode"] != "deep" {
        return memory.iter().all(skipped);
    }
    if memory[0]["note"] == "alloc_failed" {
        return memory
            .iter()
            .all(|r| failed(r) && r["note"] == "alloc_failed");
    }
    let mut timed_out = false;
    for (row, unit) in memory.iter().zip(["MiB/s", "MiB/s", "ns"]) {
        if failed(row) && row["note"] == "timeout" {
            timed_out = true;
        } else if timed_out || !measured(row, unit) {
            return false;
        }
    }
    true
}

pub(super) fn valid_rows(rows: &[Value], params: &Value, version: &str) -> bool {
    if rows.len() < FIXED.len()
        || rows
            .iter()
            .zip(FIXED)
            .any(|(r, kind)| r["kind"] != kind || r["rank"] != 0)
    {
        return false;
    }
    let Some(items) = params["items"].as_array() else {
        return false;
    };
    let selected = |name: &str| items.iter().any(|s| s == name);
    let mut samples = &rows[FIXED.len()..];
    if version == WITH_DEEP {
        if samples.len() < EXTRA.len() || !valid_deep(&samples[..EXTRA.len()], params, &rows[1]) {
            return false;
        }
        samples = &samples[EXTRA.len()..];
    }
    if selected("network") {
        let Some(mib) = params["network_mib"].as_u64() else {
            return false;
        };
        if rows[15..17].iter().any(|r| counter(r, mib << 19).is_none())
            || samples.iter().any(|r| {
                !matches!(
                    r["kind"].as_str(),
                    Some("download_sample" | "upload_sample")
                ) || r["rank"] == 0
            })
        {
            return false;
        }
    } else if !samples.is_empty() || !rows[9..18].iter().all(skipped) {
        return false;
    }
    if !selected("disk") {
        return rows[3..5].iter().all(skipped)
            && skipped(&rows[8])
            && rows[19..30].iter().all(skipped);
    }
    let Some(mib) = params["disk_mib"].as_u64() else {
        return false;
    };
    let mode = &params["disk_mode"];
    let bytes = mib << 20;
    let Ok(limit) = write_limit(bytes, mode) else {
        return false;
    };
    let Some(written) = counter(&rows[21], limit) else {
        return false;
    };
    if rows[8]["value"].as_f64().is_some_and(|n| n > mib as f64) {
        return false;
    }
    if mode == "sequential" {
        return skipped(&rows[20]) && rows[22..30].iter().all(skipped);
    }
    if mode == "random4k" && !rows[3..5].iter().all(skipped) {
        return false;
    }
    // Initialization may fail before the random phase starts. Count short
    // writes against the byte budget, but never as completed 4 KiB operations.
    if rows[22]["value"].is_null() || rows[26]["value"].is_null() {
        return written <= bytes && rows[22..30].iter().all(|r| r["value"].is_null());
    }
    counter(&rows[22], RANDOM_OPS).is_some()
        && counter(&rows[26], RANDOM_OPS).is_some_and(|n| {
            (bytes + n * BLOCK_BYTES..bytes + (n + 1) * BLOCK_BYTES).contains(&written)
        })
}

fn trusted_path(names: &[&CStr]) -> Result<File> {
    let mut dir = File::open("/").map_err(|_| SCRATCH)?;
    management::trusted_dir(&dir)?;
    for name in names {
        dir = management::open_at(&dir, name, libc::O_DIRECTORY)?;
        management::trusted_dir(&dir)?;
    }
    Ok(dir)
}

fn mkdir(parent: &File, name: &CStr) -> Result<bool> {
    if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } == 0 {
        return Ok(true);
    }
    if io::Error::last_os_error().kind() == ErrorKind::AlreadyExists {
        return Ok(false);
    }
    Err(SCRATCH)
}

// Every path component is root-controlled. Never follow a symlink, even
// during recovery. Only one agent may prepare or recover a run at a time.
fn private_dir(parent: &File, name: &CStr) -> Result<File> {
    let dir = management::open_at(parent, name, libc::O_DIRECTORY)?;
    let m = dir.metadata().map_err(|_| SCRATCH)?;
    if m.uid() != 0 || m.mode() & 0o7777 != 0o700 {
        return Err(SCRATCH);
    }
    if unsafe { libc::flock(dir.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("busy");
    }
    Ok(dir)
}

// A root-owned /run directory stores only the last launch time (mtime).
// No file, token or run ID is stored. This supplements Guard's monotonic
// cooldown across Agent restarts, beyond the grant's 60-second lifetime.
fn cooldown(parent: &File, name: &CStr, commit: bool) -> Result<()> {
    if !commit && !exists(parent, name)? {
        return Ok(());
    }
    let fresh = commit && mkdir(parent, name)?;
    let marker = private_dir(parent, name)?;
    if !fresh {
        let last = marker
            .metadata()
            .and_then(|m| m.modified())
            .map_err(|_| SCRATCH)?;
        if last.elapsed().unwrap_or_default() < Duration::from_secs(COOLDOWN) {
            return Err("rate_limited");
        }
    }
    if commit && unsafe { libc::futimens(marker.as_raw_fd(), std::ptr::null()) } != 0 {
        return Err(SCRATCH);
    }
    Ok(())
}

// open_at maps ENOENT to a policy error. Distinguish a missing object
// explicitly without following links or opening a possible device.
fn exists(dir: &File, name: &CStr) -> Result<bool> {
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    if unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } == 0
    {
        return Ok(true);
    }
    if io::Error::last_os_error().kind() == ErrorKind::NotFound {
        return Ok(false);
    }
    Err(CLEANUP)
}

// Called under the exclusive parent lock. Only remove our own known name
// and a *regular*, private, single-link file. Never recurse or glob.
fn sweep(root: &File) -> Result<()> {
    if !exists(root, c"run")? {
        return Ok(());
    }
    let dir = private_dir(root, c"run").map_err(|_| CLEANUP)?;
    if exists(&dir, c"data")? {
        let path = management::open_at(&dir, c"data", libc::O_PATH).map_err(|_| CLEANUP)?;
        let m = path.metadata().map_err(|_| CLEANUP)?;
        if !m.is_file()
            || m.nlink() != 1
            || m.uid() != 0
            || m.mode() & 0o7777 != 0o600
            || unsafe { libc::unlinkat(dir.as_raw_fd(), c"data".as_ptr(), 0) } != 0
        {
            return Err(CLEANUP);
        }
    }
    if unsafe { libc::unlinkat(root.as_raw_fd(), c"run".as_ptr(), libc::AT_REMOVEDIR) } != 0 {
        return Err(CLEANUP);
    }
    Ok(())
}

pub(crate) fn recover() {
    if unsafe { libc::geteuid() } != 0 {
        return;
    }
    // Don't create any state for a node that never runs disk benchmarks.
    let Ok(parent) = trusted_path(&[c"var", c"lib"]) else {
        return;
    };
    if exists(&parent, ROOT) == Ok(false) {
        return;
    }
    if let Err(code) = private_dir(&parent, ROOT).and_then(|dir| sweep(&dir)) {
        crate::log(&format!("benchmark scratch recovery failed ({code})"));
    }
}

fn check_space(blocks: u64, available: u64, unit: u64, bytes: u64) -> Result<()> {
    if unit == 0 || available > blocks || blocks == u64::MAX {
        return Err(SCRATCH);
    }
    if available.checked_mul(unit).ok_or(SCRATCH)? < bytes.checked_mul(2).ok_or(SCRATCH)? {
        return Err("insufficient_space");
    }
    Ok(())
}

fn scratch(parent: &File, bytes: u64) -> Result<File> {
    mkdir(parent, ROOT)?;
    let root = private_dir(parent, ROOT)?;
    sweep(&root)?;
    if !mkdir(&root, c"run")? {
        return Err(SCRATCH);
    }
    let result = (|| {
        let dir = private_dir(&root, c"run")?;
        let flags =
            libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_CLOEXEC | libc::O_NOFOLLOW;
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                c"data".as_ptr(),
                flags,
                0o600 as libc::mode_t,
            )
        };
        if fd < 0 {
            return Err(SCRATCH);
        }
        // SAFETY: openat returned a fresh descriptor owned by this scope.
        let file = unsafe { File::from_raw_fd(fd) };
        let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
        if unsafe { libc::fstatvfs(fd, stat.as_mut_ptr()) } != 0 {
            return Err(SCRATCH);
        }
        let stat = unsafe { stat.assume_init() };
        check_space(stat.f_blocks, stat.f_bavail, stat.f_frsize, bytes)?;
        Ok(file)
    })();
    // Remove both names BEFORE allowing any write, even on space errors.
    // Kernel lifetime is now tied to the open descriptor, including SIGKILL.
    sweep(&root)?;
    let file = result?;
    if file.metadata().map_err(|_| CLEANUP)?.nlink() != 0 {
        return Err(CLEANUP);
    }
    Ok(file)
}

// Called only in the child after dropping all root IDs. NPROC counts
// Linux threads (including our main thread) for the whole real UID.
// Other nobody jobs can reduce available slots but never increase them.
pub(super) fn limit_threads(threads: u64) -> io::Result<()> {
    if threads == 1 {
        return Ok(());
    }
    let limit = libc::rlimit {
        rlim_cur: threads,
        rlim_max: threads,
    };
    if !(2..=MAX_THREADS).contains(&threads)
        || unsafe {
            libc::getuid() != 65534
                || libc::geteuid() != 65534
                || libc::setrlimit(libc::RLIMIT_NPROC, &limit) != 0
        }
    {
        return Err(io::Error::from_raw_os_error(libc::EPERM));
    }
    Ok(())
}

pub(super) struct Permit {
    pub(super) file: Option<File>,
    pub(super) community_lock: Option<File>,
    pub(super) bytes: u64,
    pub(super) allow_network: bool,
    pub(super) cpu_threads: u64,
}

pub(super) fn prepare(v: &Value, params: &Value) -> Result<Permit> {
    let now = || {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .map_err(|_| "confirmation_expired")
    };
    let budget = confirmation(v, params, now()?)?;
    let bytes = budget.disk_bytes;
    let runtime = trusted_path(&[c"run"])?;
    if regionspeed::community_download(v, params) {
        let lock = community::claim(
            &runtime,
            v["run_id"].as_str().ok_or("confirmation_required")?,
        )?;
        confirmation(v, params, now()?)?;
        return Ok(Permit {
            file: None,
            community_lock: Some(lock),
            bytes,
            allow_network: budget.network_bytes != 0,
            cpu_threads: budget.cpu_threads,
        });
    }
    let marker = if v["plugin"] == regionspeed::ID {
        c"featherprobe-regionspeed"
    } else {
        ROOT
    };
    // Reject replays before accessing disk, then recheck under the lock
    // at commit in case another Agent got there during preparation.
    cooldown(&runtime, marker, false)?;
    let file = if bytes == 0 {
        None
    } else {
        Some(scratch(&trusted_path(&[c"var", c"lib"])?, bytes)?)
    };
    confirmation(v, params, now()?)?;
    cooldown(&runtime, marker, true)?;
    Ok(Permit {
        file,
        community_lock: None,
        bytes,
        allow_network: budget.network_bytes != 0,
        cpu_threads: budget.cpu_threads,
    })
}

#[cfg(test)]
mod tests;
