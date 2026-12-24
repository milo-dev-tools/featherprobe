//! A separate, explicitly authorized action. A signed plugin, including the
//! associated package, can neither request a log nor inherit its fd.
use super::install::collector;
use super::{descriptor, file_hash, generic, install, management, Guard, Job, JobKind, Result};
use serde_json::Value;
use std::ffi::CStr;
use std::fs::File;
use std::os::unix::{fs::MetadataExt, io::AsRawFd};
use std::time::{Duration, Instant};

const ACTION: &str = "ssh_summary";
pub(super) const INSTALL: &str = "ssh_summary_install";
pub(super) const REMOVE: &str = "ssh_summary_remove";
const MANUAL: &CStr = c"featherprobe-ssh-summary";
// The same fixed collector serves the reviewed releases. Match the plugin
// ID, version and signed descriptor digest together for every action.
const RELEASES: [(&str, &str, &str); 3] = [
    (
        "featherprobe-load",
        "0.2.0",
        "09a273568566b7fbf3959a41771a069e5758df19f765d5bc37ef8a1c85af93e4",
    ),
    (
        "featherprobe-security",
        "0.2.0",
        "257dd3347eee01d56d3adf8e0ff16f8824e45d6f0432bf4a076cc6918c7b8d6a",
    ),
    (
        "featherprobe-load",
        "0.2.1",
        "c0bc8e8004180b13a88ce50aecb3769de83a75fda6a0235a7f6463a158f351de",
    ),
];
const MAX: u64 = 1 << 20;

// O_PATH first so even a device node cannot trigger an open before fstat.
// Reopen that exact inode, never resolve the original name a second time.
fn regular(path: File, helper: bool) -> Result<File> {
    let m = path.metadata().map_err(|_| "policy_denied")?;
    if !m.is_file()
        || m.uid() != 0
        || m.nlink() != 1
        || m.mode() & 0o6022 != 0
        || m.len() == 0
        || (helper && m.mode() & 1 == 0)
        || (!helper && m.mode() & 0o117 != 0)
    {
        return Err("policy_denied");
    }
    File::open(format!("/proc/self/fd/{}", path.as_raw_fd())).map_err(|_| "policy_denied")
}

pub(super) fn verified(dir: &File, name: &CStr, pin: &str) -> Result<File> {
    let mut file = regular(management::open_at(dir, name, libc::O_PATH)?, true)?;
    if file_hash(&mut file)? != pin {
        return Err("verification_failed");
    }
    Ok(file)
}

// Only inventory is cached. Every operation re-opens and verifies its inputs.
type Stamp = (u64, u64, i64, i64);

fn stamp(name: &CStr, pin: &str, previous: Option<Stamp>) -> Option<Stamp> {
    let dir = management::plugin_dir().ok()?;
    let path = management::open_at(&dir, name, libc::O_PATH).ok()?;
    let m = path.metadata().ok()?;
    let current = (m.dev(), m.ino(), m.ctime(), m.ctime_nsec());
    if previous != Some(current) && file_hash(&mut regular(path, true).ok()?).ok()? != pin {
        return None;
    }
    Some(current)
}

pub(super) struct Policy {
    manual_pin: Option<String>,
    manage: bool,
    manual: Option<Stamp>,
    managed: Option<Stamp>,
}

impl Policy {
    pub(super) fn new(url: &str, installer: bool) -> Self {
        let secure = install::secure_panel(url);
        let mut policy = Self {
            manual_pin: secure
                .then(|| crate::setting(&["SSH_SUMMARY_SHA256"]))
                .flatten(),
            manage: secure && installer,
            manual: None,
            managed: None,
        };
        policy.refresh();
        policy
    }

    pub(super) fn refresh(&mut self) -> bool {
        let before = (self.manual, self.managed);
        self.manual = self
            .manual_pin
            .as_deref()
            .and_then(|pin| stamp(MANUAL, pin, self.manual));
        if self.manage {
            self.managed = collector::pin()
                .ok()
                .and_then(|(_, pin)| stamp(collector::NAME, pin, self.managed));
        }
        before != (self.manual, self.managed)
    }

    fn ready(&self) -> bool {
        // An explicit (even invalid) pin always overrides the managed copy.
        if self.manual_pin.is_some() {
            self.manual.is_some()
        } else {
            self.managed.is_some()
        }
    }

    pub(super) fn advertise(&self, capabilities: &mut Vec<&'static str>) {
        if self.manage && (self.manual_pin.is_none() || self.managed.is_some()) {
            capabilities.push("plugin_ssh_install_v1");
        }
        if self.managed.is_some() {
            capabilities.push("plugin_ssh_managed_v1");
        }
        if self.ready() {
            capabilities.push("plugin_ssh_summary_v1");
        }
    }

    fn executable(&self) -> Result<File> {
        let dir = management::plugin_dir()?;
        if let Some(pin) = &self.manual_pin {
            verified(&dir, MANUAL, pin)
        } else {
            verified(&dir, collector::NAME, collector::pin()?.1)
        }
    }

    pub(super) fn change(
        &self,
        id: &str,
        v: &Value,
        guard: &mut Guard,
    ) -> Result<collector::Change> {
        validate(id, v, 45)?;
        let install = match v["action"].as_str() {
            Some(INSTALL) if self.manual_pin.is_none() && self.managed.is_none() => true,
            Some(REMOVE) if self.managed.is_some() => false,
            _ => return Err("policy_denied"),
        };
        if !self.manage {
            return Err("policy_denied");
        }
        // Keep download/removal replay protection across reconnects.
        guard.record_change(id)?;
        collector::Change::start(id, v, install)
    }
}

pub(super) fn log_file() -> Result<File> {
    fn open() -> Result<File> {
        let mut dir = File::open("/").map_err(|_| "unavailable")?;
        for name in [c"var", c"log"] {
            dir = management::open_at(&dir, name, libc::O_DIRECTORY)?;
            management::trusted_dir(&dir)?;
        }
        let path = management::open_at(&dir, c"auth.log", libc::O_PATH)
            .or_else(|_| management::open_at(&dir, c"secure", libc::O_PATH))?;
        regular(path, false)
    }
    open().map_err(|_| "unavailable")
}

fn validate(id: &str, v: &Value, timeout: u64) -> Result<()> {
    // Runner checked type, protocol_version and run_id. Require exactly the
    // other six fields, with no path, argv, time window or destination.
    if !management::valid_uuid(id)
        || !v.as_object().is_some_and(|m| m.len() == 9)
        || !RELEASES.iter().any(|(id, version, digest)| {
            v["plugin"] == *id && v["version"] == *version && v["descriptor_sha256"] == *digest
        })
        || v["timeout_sec"] != timeout
        || !v["params"].as_object().is_some_and(|p| p.is_empty())
    {
        return Err("invalid_params");
    }
    Ok(())
}

pub(super) fn start(policy: &Policy, id: &str, v: &Value, guard: &mut Guard) -> Result<Job> {
    validate(id, v, 5)?;
    if v["action"] != ACTION {
        return Err("invalid_params");
    }
    if !policy.ready() {
        return Err("policy_denied");
    }
    let now = Instant::now();
    if guard
        .cooldowns
        .get(ACTION)
        .is_some_and(|until| *until > now)
    {
        return Err("rate_limited");
    }
    // Revalidate receipt, signature, version, digest, executable and enabled
    // bit without running the ordinary plugin. Only the local collector runs.
    generic::executable(v)?;
    let version = v["version"].as_str().unwrap_or_default().to_owned();
    let job = Job::spawn(
        id,
        policy.executable()?,
        version,
        vec![],
        5,
        JobKind::SshSummary,
        None,
    )?;
    guard
        .cooldowns
        .insert(ACTION.to_owned(), now + Duration::from_secs(60));
    Ok(job)
}

pub(super) fn report(raw: &[u8]) -> Result<Value> {
    let data = descriptor::parse(raw).map_err(|_| "invalid_report")?;
    let bytes = data["bytes"].as_u64().ok_or("invalid_report")?;
    let truncated = data["truncated"].as_bool().ok_or("invalid_report")?;
    let password = data["failed_password"].as_u64().ok_or("invalid_report")?;
    let publickey = data["failed_publickey"].as_u64().ok_or("invalid_report")?;
    if !data.as_object().is_some_and(|m| m.len() == 5)
        || data["action"] != ACTION
        || !(1..=MAX).contains(&bytes)
        || (truncated && bytes != MAX)
        || password.saturating_add(publickey) > bytes / 15
    {
        return Err("invalid_report");
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::Runner;
    use serde_json::json;

    fn action() -> Value {
        json!({"type":"plugin_run","protocol_version":1,
            "run_id":"12345678-aaaa-4000-8000-0123456789ab",
            "plugin":RELEASES[0].0,"version":RELEASES[0].1,
            "descriptor_sha256":RELEASES[0].2,"action":ACTION,"params":{},"timeout_sec":5})
    }

    #[test]
    fn named_actions_are_strict_and_cannot_fall_back_to_normal_runs() {
        let mut runner = Runner::new("ws://example.invalid/ws/agent");
        let mut guard = Guard::default();
        let mut hello = json!({});
        runner.advertise(&mut hello);
        assert!(!hello["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("plugin_ssh_summary_v1")));
        assert_eq!(
            runner.handle(&action(), &mut guard).unwrap()["code"],
            "policy_denied"
        );
        // The security entry is accepted as a reviewed release (then denied
        // locally for lack of a collector), but cross-paired id/digest and
        // the previous security version are not.
        let mut security = action();
        security["plugin"] = json!(RELEASES[1].0);
        security["version"] = json!(RELEASES[1].1);
        security["descriptor_sha256"] = json!(RELEASES[1].2);
        assert_eq!(
            runner.handle(&security, &mut guard).unwrap()["code"],
            "policy_denied"
        );
        for (key, mutation) in [
            ("plugin", json!("featherprobe-load")),
            ("version", json!("0.1.0")),
        ] {
            let mut msg = security.clone();
            msg[key] = mutation;
            assert_eq!(
                runner.handle(&msg, &mut guard).unwrap()["code"],
                "invalid_params",
                "{msg}"
            );
        }
        for (key, mutation) in [
            ("plugin", json!("featherprobe-media")),
            ("plugin", json!("featherprobe-sample")),
            ("version", json!("0.2.1")),
            ("descriptor_sha256", json!("a".repeat(64))),
            ("action", json!("other")),
            ("action", Value::Null),
            ("params", json!({"path":"/tmp/other"})),
            ("params", json!([])),
            ("timeout_sec", json!(6)),
            ("run_id", json!("test-other-id")),
            ("extra", json!(true)),
        ] {
            let mut msg = action();
            msg[key] = mutation;
            assert_eq!(
                runner.handle(&msg, &mut guard).unwrap()["code"],
                "invalid_params",
                "{msg}"
            );
        }
    }

    #[test]
    fn reject_free_text_duplicate_fields_and_invalid_counters() {
        let good = json!({"action":ACTION,"failed_password":3,"failed_publickey":0,"bytes":300,"truncated":false});
        assert_eq!(report(good.to_string().as_bytes()), Ok(good.clone()));
        for (key, value) in [
            ("message", json!("sensitive")),
            ("failed_password", json!(-1)),
            ("failed_password", json!(u64::MAX)),
            ("failed_publickey", json!(18)),
            ("failed_publickey", json!(301)),
            ("bytes", json!(MAX + 1)),
            ("bytes", json!(0)),
            ("action", json!("other")),
            ("truncated", json!(true)),
        ] {
            let mut changed = good.clone();
            changed[key] = value;
            assert_eq!(
                report(changed.to_string().as_bytes()),
                Err("invalid_report")
            );
        }
        let duplicate = good
            .to_string()
            .replace("\"bytes\":300", "\"bytes\":1,\"bytes\":300");
        assert_eq!(report(duplicate.as_bytes()), Err("invalid_report"));
    }

    #[test]
    #[ignore = "requires the offline VM fixtures described in collectors/ssh-summary/README.md"]
    fn signed_ssh_summary_in_offline_vm() {
        let mode = std::env::var("FP_OFFLINE_SSH_TEST").unwrap();
        let url = "wss://panel.invalid/ws/agent";
        let mut runner = Runner::new(url);
        let mut guard = Guard::default();
        let mut hello = json!({});
        runner.advertise(&mut hello);
        assert_eq!(
            hello["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("plugin_ssh_summary_v1")),
            mode != "policy_denied"
        );
        let msg = action();
        let reply = runner
            .handle_wire(msg.to_string().as_bytes(), &mut guard)
            .unwrap();
        if reply["type"] == "plugin_error" {
            assert_eq!(reply["code"], mode, "{reply}");
            return;
        }
        assert_eq!(reply["type"], "plugin_started", "{reply}");
        assert!(runner.handle(&msg, &mut guard).is_none());
        let mut next = msg.clone();
        next["run_id"] = json!("12345678-aaaa-4000-8000-0123456789ac");
        assert_eq!(runner.handle(&next, &mut guard).unwrap()["code"], "busy");
        let result = loop {
            if let Some(reply) = runner.poll() {
                break reply;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        if mode != "ok" {
            assert_eq!(result["code"], mode, "{result}");
            return;
        }
        assert_eq!(result["type"], "plugin_result", "{result}");
        let data = &result["report"];
        assert_eq!(data["failed_password"], 1);
        assert_eq!(data["failed_publickey"], 2);
        assert_eq!(data["truncated"], false);
        assert!(runner.handle(&msg, &mut guard).is_none());
        let mut fresh = Runner::new(url);
        assert_eq!(
            fresh.handle(&next, &mut guard).unwrap()["code"],
            "rate_limited"
        );
        guard.cooldowns.clear();
        assert_eq!(
            fresh.handle(&next, &mut guard).unwrap()["type"],
            "plugin_started"
        );
        next["type"] = json!("plugin_cancel");
        assert_eq!(
            fresh.handle(&next, &mut guard).unwrap()["code"],
            "cancelled"
        );
        assert!(fresh.active.is_none());
    }
}

#[cfg(test)]
mod store_tests;
