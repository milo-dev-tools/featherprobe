//! Management is opt-in on each node. All possible filesystem targets are fixed here.
pub(super) mod install;
use super::{benchmark, descriptor, verify_media, Guard, Result, ID};
use install::{Download, InstallResult};
use serde_json::{json, Value};
use std::ffi::CStr;
use std::fs::{File, Permissions};
use std::io;
use std::os::unix::{
    fs::{MetadataExt, PermissionsExt},
    io::{AsRawFd, FromRawFd},
};

const MARKER: &CStr = c".media-managed";
const MEDIA: &CStr = c"featherprobe-media";
const DENIED: &str = "policy_denied";

pub(super) fn open_at(dir: &File, name: &CStr, flags: i32) -> Result<File> {
    let flags = flags | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOCTTY;
    let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
    if fd < 0 {
        return Err(
            if name.to_bytes().starts_with(b"featherprobe-")
                && io::Error::last_os_error().kind() == io::ErrorKind::NotFound
            {
                "not_installed"
            } else {
                DENIED
            },
        );
    }
    // SAFETY: openat returned a fresh fd and File takes sole ownership.
    Ok(unsafe { File::from_raw_fd(fd) })
}

pub(super) fn trusted_dir(dir: &File) -> Result<()> {
    let m = dir.metadata().map_err(|_| DENIED)?;
    if !m.is_dir() || m.uid() != 0 || m.mode() & 0o022 != 0 {
        return Err(DENIED);
    }
    Ok(())
}

pub(super) fn plugin_dir() -> Result<File> {
    if unsafe { libc::geteuid() } != 0 {
        return Err(DENIED);
    }
    open_plugin_dir()
}

// Tests override only their own thread's directory. Production always uses
// the fixed, root-controlled path below.
#[cfg(test)]
thread_local! {
    pub(super) static SCRATCH: std::cell::RefCell<Option<File>> = const { std::cell::RefCell::new(None) };
}

fn open_plugin_dir() -> Result<File> {
    #[cfg(test)]
    if let Some(file) = SCRATCH.with(|s| s.borrow().as_ref().map(File::try_clone)) {
        return file.map_err(|_| DENIED);
    }
    let mut dir = File::open("/").map_err(|_| DENIED)?;
    trusted_dir(&dir)?;
    for name in [c"usr", c"local", c"libexec", c"featherprobe"] {
        dir = open_at(&dir, name, libc::O_DIRECTORY)?;
        trusted_dir(&dir)?;
    }
    Ok(dir)
}

fn protected_file(dir: &File, name: &CStr) -> Result<File> {
    let file = open_at(dir, name, libc::O_RDONLY)?;
    let m = file.metadata().map_err(|_| DENIED)?;
    if !m.is_file() || m.uid() != 0 || m.nlink() != 1 || m.mode() & 0o6022 != 0 {
        return Err(DENIED);
    }
    Ok(file)
}

pub(super) fn authorized() -> bool {
    plugin_dir()
        .and_then(|d| protected_file(&d, MARKER))
        .is_ok()
}

fn unlink_checked(dir: &File, name: &CStr, expected: &File) -> Result<()> {
    // Only root can change this directory. Also fail closed on replacement
    // by a concurrent administrator or package update.
    let before = expected.metadata().map_err(|_| DENIED)?;
    let now = protected_file(dir, name)?.metadata().map_err(|_| DENIED)?;
    if before.dev() != now.dev()
        || before.ino() != now.ino()
        || unsafe { libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) } != 0
    {
        return Err(DENIED);
    }
    Ok(())
}

pub(super) fn can_install() -> bool {
    plugin_dir().is_ok()
}

fn apply(dir: &File, action: &str, version: &str, installer: bool) -> Result<()> {
    // Always recheck local approval and release bytes for each request.
    let marker = match protected_file(dir, MARKER) {
        Ok(file) => Some(file),
        Err(_) if installer => None,
        Err(code) => return Err(code),
    };
    let media = verify_media(protected_file(dir, MEDIA)?, false)?;
    if version != media.version {
        return Err("unsupported_version");
    }
    match action {
        "enable" | "disable" => {
            let mode = if action == "enable" { 0o755 } else { 0o644 };
            media
                .file
                .set_permissions(Permissions::from_mode(mode))
                .map_err(|_| DENIED)
        }
        "uninstall" => {
            // Revoke first so a failed deletion cannot grant a future install
            // remote management permissions left by this one.
            if let Some(marker) = marker {
                unlink_checked(dir, MARKER, &marker)?;
            }
            unlink_checked(dir, MEDIA, &media.file)?;
            install::forget(dir, &media.hash);
            Ok(())
        }
        _ => Err("invalid_params"),
    }
}

pub(super) fn valid_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

fn change(
    v: &Value,
    request_id: &str,
    action: &str,
    guard: &mut Guard,
    busy: bool,
    install_authorized: bool,
) -> InstallResult<Option<Download>> {
    let plugin = v["plugin"].as_str().ok_or("unsupported_version")?;
    let generic = descriptor::valid_id(plugin);
    let version = v["version"].as_str().ok_or("unsupported_version")?;
    if v["protocol_version"] != 1 || (!generic && plugin != ID) {
        return Err("unsupported_version".into());
    }
    let installs = matches!(action, "install" | "update");
    // Installation approval is distinct from the single-use runtime budget.
    let benchmark_upgrade = action == "update"
        && plugin == benchmark::ID
        && matches!(
            version,
            benchmark::WITH_NETWORK | benchmark::WITH_RANDOM | benchmark::WITH_DEEP
        );
    if benchmark_upgrade {
        benchmark::check_upgrade(None, version, v)?;
    }
    let allowed = [
        "protocol_version",
        "plugin",
        "version",
        "type",
        "action",
        "request_id",
    ];
    if v["type"] != "plugin_manage"
        || !(installs || matches!(action, "enable" | "disable" | "uninstall"))
        || !v.as_object().is_some_and(|obj| {
            obj.keys().all(|k| {
                allowed.contains(&k.as_str())
                    || (installs && k == "release")
                    || (benchmark_upgrade && k == "approved_permissions")
                    || (generic && k == "descriptor_sha256")
            })
        })
    {
        return Err("invalid_params".into());
    }
    guard.record_change(request_id)?;
    if busy {
        return Err("busy".into());
    }
    // The old Media marker must never authorize downloads or other plugin IDs.
    if (installs || generic) && !install_authorized {
        return Err("install_disabled".into());
    }
    if installs {
        return Download::start(v, request_id, action).map(Some);
    }
    if generic {
        install::generic::apply(&plugin_dir()?, v, action)?;
        return Ok(None);
    }
    apply(
        &plugin_dir()?,
        action,
        v["version"].as_str().ok_or("invalid_params")?,
        install_authorized,
    )?;
    Ok(None)
}

fn response(
    id: &str,
    plugin: &str,
    action: &str,
    version: &str,
    result: InstallResult<()>,
) -> Value {
    let mut msg = json!({"type":"plugin_managed","protocol_version":1,"request_id":id,
        "plugin":plugin,"version":version,"action":action,"ok":result.is_ok()});
    if let Err(error) = result {
        msg["code"] = json!(error.code());
        if matches!(action, "install" | "update") {
            if let Some(diagnostic) = error.diagnostic() {
                msg["diagnostic"] = json!(diagnostic);
            }
        }
    }
    msg
}

pub(super) fn handle(
    v: &Value,
    guard: &mut Guard,
    busy: bool,
    install_authorized: bool,
    pending: &mut Option<Download>,
) -> Option<Value> {
    let id = v["request_id"].as_str().filter(|s| valid_uuid(s))?;
    let action = v["action"].as_str().filter(|s| s.len() <= 16).unwrap_or("");
    let version = v["version"]
        .as_str()
        .filter(|s| s.len() <= 32)
        .unwrap_or("");
    let result = match change(
        v,
        id,
        action,
        guard,
        busy || pending.is_some(),
        install_authorized,
    ) {
        Ok(Some(job)) => {
            *pending = Some(job);
            return None;
        }
        Ok(None) => Ok(()),
        Err(code) => Err(code),
    };
    let plugin = v["plugin"]
        .as_str()
        .filter(|s| descriptor::valid_id(s))
        .unwrap_or(ID);
    Some(response(id, plugin, action, version, result))
}

pub(super) fn poll(pending: &mut Option<Download>) -> Option<Value> {
    let job = pending.as_ref()?;
    let result = job.poll()?;
    let reply = response(
        &job.request_id,
        &job.plugin,
        &job.action,
        &job.version,
        result,
    );
    *pending = None;
    Some(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{Runner, PATH, VERSION};
    use std::fs;
    use std::os::unix::fs::{symlink, DirBuilderExt};

    #[test]
    fn validate_management_envelope() {
        let mut guard = Guard::default();
        let mut req = json!({
            "type":"plugin_manage", "protocol_version":1, "plugin":ID, "version":VERSION,
            "request_id":"00000000-dada-4aaa-8fff-000000000001", "action":"disable"
        });
        // Busy requests are rejected before opening any local target.
        assert_eq!(
            handle(&req, &mut guard, true, false, &mut None).unwrap()["code"],
            "busy"
        );
        let mut runner = Runner::new("");
        let replay = runner.handle(&req, &mut guard).unwrap();
        assert_eq!(replay["type"], "plugin_managed");
        assert_eq!(replay["request_id"], req["request_id"]);
        assert_eq!(replay["code"], "rate_limited");
        assert_eq!(replay["ok"], false);
        assert_eq!(replay["capabilities"][0], "plugins_v1");
        assert!(replay["plugins"].is_array());
        req["action"] = json!("remove");
        assert_eq!(
            handle(&req, &mut guard, true, false, &mut None).unwrap()["code"],
            "invalid_params"
        );
        req["action"] = json!("uninstall");
        req["path"] = json!("ignored");
        assert_eq!(
            handle(&req, &mut guard, true, false, &mut None).unwrap()["code"],
            "invalid_params"
        );
        req["plugin"] = json!("other");
        assert_eq!(
            handle(&req, &mut guard, true, false, &mut None).unwrap()["code"],
            "unsupported_version"
        );
        req["request_id"] = json!("bad-id");
        assert!(handle(&req, &mut guard, true, false, &mut None).is_none());
    }

    #[test]
    #[ignore = "requires root, a writable /tmp, and the pinned Media binary as a read-only fixture"]
    fn managed_media_lifecycle() {
        // Only a fresh, private scratch directory is ever passed to apply().
        let path = std::env::temp_dir().join(format!("featherprobe-test-{}", std::process::id()));
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
        let dir = File::open(&path).unwrap();
        trusted_dir(&dir).unwrap();
        let media = path.join(ID);
        let marker = path.join(".media-managed");
        let fixture = path.join("fixture");
        fs::copy(PATH, &fixture).unwrap();
        let initial_mode = fs::metadata(&fixture).unwrap().mode();
        assert_eq!(apply(&dir, "disable", VERSION, false), Err(DENIED));
        symlink(&fixture, &marker).unwrap();
        assert_eq!(apply(&dir, "enable", VERSION, false), Err(DENIED));
        fs::remove_file(&marker).unwrap();
        fs::write(&marker, b"").unwrap();
        fs::set_permissions(&marker, Permissions::from_mode(0o666)).unwrap();
        assert_eq!(apply(&dir, "disable", VERSION, false), Err(DENIED));
        fs::set_permissions(&marker, Permissions::from_mode(0o600)).unwrap();
        assert_eq!(apply(&dir, "enable", VERSION, false), Err("not_installed"));
        symlink(&fixture, &media).unwrap();
        assert_eq!(apply(&dir, "uninstall", VERSION, false), Err(DENIED));
        fs::remove_file(&media).unwrap();
        fs::hard_link(&fixture, &media).unwrap();
        assert_eq!(apply(&dir, "disable", VERSION, false), Err(DENIED));
        fs::remove_file(&media).unwrap();
        fs::write(&media, b"wrong release").unwrap();
        assert_eq!(
            apply(&dir, "enable", VERSION, false),
            Err("unsupported_version")
        );
        fs::copy(&fixture, &media).unwrap();
        apply(&dir, "disable", VERSION, false).unwrap();
        assert_eq!(fs::metadata(&media).unwrap().mode() & 0o777, 0o644);
        apply(&dir, "enable", VERSION, false).unwrap();
        assert_eq!(fs::metadata(&media).unwrap().mode() & 0o777, 0o755);
        apply(&dir, "uninstall", VERSION, false).unwrap();
        assert!(!media.exists() && !marker.exists());
        assert_eq!(fs::metadata(&fixture).unwrap().mode(), initial_mode);
        fs::remove_file(&fixture).unwrap();
        fs::remove_dir(&path).unwrap();
    }
}
