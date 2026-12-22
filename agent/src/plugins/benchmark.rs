//! The reviewed high-cost profile is a narrow exception. The Hub consumes
//! the user's one-time grant; the node independently checks the WSS command,
//! signed profile, disk and network budgets and local cooldown before execution.
use super::{management, Result};
use serde_json::{json, Value};
use std::ffi::CStr;
use std::fs::File;
use std::io::{self, ErrorKind};
use std::os::unix::{
    fs::MetadataExt,
    io::{AsRawFd, FromRawFd},
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(super) const ID: &str = "nodepulse-benchmark";
const COOLDOWN: u64 = 600;
const SCRATCH: &str = "scratch_unavailable";
const CLEANUP: &str = "scratch_cleanup_failed";
const ROOT: &CStr = c"featherprobe-benchmark";

pub(super) const LEGACY: &str = "0.1.0";
pub(super) const WITH_NETWORK: &str = "0.2.0";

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
        Some(WITH_NETWORK) => {
            parameters["items"]["choices"] = json!(["cpu", "memory", "disk", "network"]);
            parameters["network_mib"] =
                json!({"type":"integer","minimum":10,"maximum":500,"default":10});
            parameters["ip"] = json!({"type":"enum","choices":["auto","4","6"],"default":"auto"});
            cost["network_bytes"] = json!(524288000);
            (
                "0.12.0",
                json!([
                    "cpu.benchmark",
                    "disk.temporary",
                    "system.read",
                    "network.bulk"
                ]),
            )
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
    disk_bytes: u64,
    network_bytes: u64,
}

fn confirmation(v: &Value, params: &Value, now: u64) -> Result<Budget> {
    // generic::executable matched the signed version, then Descriptor::arguments
    // validated and expanded params. Do not accept implicit defaults on the wire.
    let grant = &v["benchmark"];
    let expiry = grant["expires_at"]
        .as_u64()
        .ok_or("confirmation_required")?;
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
    let fields = match v["version"].as_str() {
        Some(LEGACY) if network_bytes == 0 => 4,
        Some(WITH_NETWORK) if grant["network_bytes"] == network_bytes => 5,
        _ => return Err("confirmation_required"),
    };
    if !management::valid_uuid(v["run_id"].as_str().unwrap_or(""))
        || v["params"] != *params
        || !grant.as_object().is_some_and(|o| o.len() == fields)
        || grant["confirmed"] != true
        || grant["cpu_threads"] != 1
        || grant["temporary_bytes"] != disk_bytes
    {
        return Err("confirmation_required");
    }
    if expiry <= now || expiry - now > 60 {
        return Err("confirmation_expired");
    }
    Ok(Budget {
        disk_bytes,
        network_bytes,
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
fn cooldown(parent: &File, commit: bool) -> Result<()> {
    if !commit && !exists(parent, ROOT)? {
        return Ok(());
    }
    let fresh = commit && mkdir(parent, ROOT)?;
    let marker = private_dir(parent, ROOT)?;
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

pub(super) struct Permit {
    pub(super) file: Option<File>,
    pub(super) bytes: u64,
    pub(super) allow_network: bool,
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
    // Reject replays before accessing disk, then recheck under the lock
    // at commit in case another Agent got there during preparation.
    cooldown(&runtime, false)?;
    let file = if bytes == 0 {
        None
    } else {
        Some(scratch(&trusted_path(&[c"var", c"lib"])?, bytes)?)
    };
    confirmation(v, params, now()?)?;
    cooldown(&runtime, true)?;
    Ok(Permit {
        file,
        bytes,
        allow_network: budget.network_bytes != 0,
    })
}

#[cfg(test)]
mod tests;
