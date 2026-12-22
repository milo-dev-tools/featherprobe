//! A separate, locally opted-in action. A signed plugin, including the
//! associated diagnostic, can neither request a log nor inherit its fd.
use super::{descriptor, file_hash, generic, install, management, Guard, Job, JobKind, Result};
use serde_json::Value;
use std::fs::File;
use std::os::unix::{fs::MetadataExt, io::AsRawFd};
use std::time::{Duration, Instant};

const ACTION: &str = "ssh_summary";
// Reviewed releases that may offer the action: exact plugin id, version and
// signed descriptor digest. The security digest is the unsigned 0.2.0
// descriptor digest; signing changes plugin.json, so replace it with the
// signed digest (and the Hub pin) before release. Until then the security
// entry fails closed and only the diagnostic entry can run.
const RELEASES: [(&str, &str, &str); 2] = [
    (
        "nodepulse-load",
        "0.2.0",
        "2014c4986af2da92daa3c4f7e45e6b145f23fbe4e5cc008ac15c604430c2edaa",
    ),
    (
        "nodepulse-security",
        "0.2.0",
        "32965f7fc24a42b0b927c91442ff8474c980dc87e9817f5a1550666b738857e4",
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

pub(super) struct Policy(String);
impl Policy {
    // Capability is negotiated at hello, separately from plugin inventory.
    // A package install, a terminal grant or a remote flag cannot opt in.
    pub(super) fn new(url: &str) -> Option<Self> {
        let pin = crate::setting(&["SSH_SUMMARY_SHA256"])?;
        if !install::secure_panel(url)
            || pin.len() != 64
            || !pin
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        let policy = Self(pin);
        policy.executable().ok()?;
        Some(policy)
    }

    fn executable(&self) -> Result<File> {
        // plugin_dir checks euid and every directory in the path. A separate
        // name outside the nodepulse-* namespace prevents package replacement.
        let dir = management::plugin_dir()?;
        let path = management::open_at(&dir, c"featherprobe-ssh-summary", libc::O_PATH)?;
        let mut file = regular(path, true)?;
        if file_hash(&mut file)? != self.0 {
            return Err("verification_failed");
        }
        Ok(file)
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

pub(super) fn start(
    policy: Option<&Policy>,
    id: &str,
    v: &Value,
    guard: &mut Guard,
) -> Result<Job> {
    // Runner checked type, protocol_version and run_id. Require exactly the
    // other six fields, with no path, argv, time window or destination.
    if !management::valid_uuid(id)
        || !v.as_object().is_some_and(|m| m.len() == 9)
        || v["action"] != ACTION
        || !RELEASES.iter().any(|(id, version, digest)| {
            v["plugin"] == *id && v["version"] == *version && v["descriptor_sha256"] == *digest
        })
        || v["timeout_sec"] != 5
        || !v["params"].as_object().is_some_and(|p| p.is_empty())
    {
        return Err("invalid_params");
    }
    let policy = policy.ok_or("policy_denied")?;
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
            ("plugin", json!("nodepulse-security")),
            ("version", json!("0.1.0")),
        ] {
            let mut msg = security.clone();
            msg[key] = if key == "plugin" {
                json!("nodepulse-load")
            } else {
                mutation
            };
            assert_eq!(
                runner.handle(&msg, &mut guard).unwrap()["code"],
                "invalid_params",
                "{msg}"
            );
        }
        for (key, mutation) in [
            ("plugin", json!("nodepulse-media")),
            ("plugin", json!("nodepulse-sample")),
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
