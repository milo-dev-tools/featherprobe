use super::*;
use crate::plugins::Runner;
use serde_json::json;

fn request_for(index: usize, action_name: &str, n: usize) -> Value {
    let (plugin, version, digest) = RELEASES[index];
    json!({"type":"plugin_run","protocol_version":1,
        "run_id":format!("12345678-aaaa-4000-8000-{n:012}"),
        "plugin":plugin,"version":version,"descriptor_sha256":digest,
        "action":action_name,"params":{},"timeout_sec":if action_name == ACTION { 5 } else { 45 }})
}

#[test]
fn store_cannot_choose_a_helper_or_bypass_opt_in() {
    let mut runner = Runner::new("ws://panel.invalid/ws/agent");
    let mut guard = Guard::default();
    for index in 0..RELEASES.len() {
        for name in [INSTALL, REMOVE] {
            let msg = request_for(index, name, 1);
            assert_eq!(
                runner.handle(&msg, &mut guard).unwrap()["code"],
                "policy_denied"
            );
            for (key, value) in [
                ("timeout_sec", json!(5)),
                ("params", json!({"path":"/tmp/other"})),
                ("url", json!("https://example.invalid")),
                ("sha256", json!("0".repeat(64))),
                ("plugin", json!("featherprobe-other")),
                ("version", json!("0.2.2")),
                ("descriptor_sha256", json!("0".repeat(64))),
                (
                    "descriptor_sha256",
                    json!(RELEASES[(index + 1) % RELEASES.len()].2),
                ),
            ] {
                let mut changed = msg.clone();
                changed[key] = value;
                assert_eq!(
                    runner.handle(&changed, &mut guard).unwrap()["code"],
                    "invalid_params",
                    "{changed}"
                );
            }
        }
    }
    let msg = request_for(0, INSTALL, 1);
    let id = msg["run_id"].as_str().unwrap();
    let mut policy = Policy::new("wss://panel.invalid/ws/agent", false);
    assert!(matches!(
        policy.change(id, &msg, &mut guard),
        Err("policy_denied")
    ));
    policy.manage = true;
    policy.manual_pin = Some(String::new());
    assert!(matches!(
        policy.change(id, &msg, &mut guard),
        Err("policy_denied")
    ));
    assert!(runner.collector.is_none() && guard.recent_changes.is_empty());
}

#[test]
#[ignore = "isolated Linux VM only: FP_OFFLINE_SSH_STORE=1, PLUGIN_INSTALL=1, /load, /receipt, /payload and synthetic auth.log"]
fn signed_ssh_store_in_offline_vm() {
    store_lifecycle(0, "/load", "/receipt");
}

#[test]
#[ignore = "isolated Linux VM only: as above, using /security and /security-receipt"]
fn signed_ssh_store_security_in_offline_vm() {
    store_lifecycle(1, "/security", "/security-receipt");
}

fn store_lifecycle(index: usize, binary: &str, signed_receipt: &str) {
    use std::fs::{self, Permissions};
    use std::os::unix::fs::{symlink, DirBuilderExt, PermissionsExt};
    assert_eq!(std::env::var("FP_OFFLINE_SSH_STORE").unwrap(), "1");
    assert!(std::path::Path::new("/payload").is_file());
    let root = std::env::temp_dir().join(format!("fp-ssh-store-{}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&root).unwrap();
    let dir = File::open(&root).unwrap();
    management::trusted_dir(&dir).unwrap();
    management::SCRATCH.with(|s| *s.borrow_mut() = Some(dir));
    let request = |name: &str, n| request_for(index, name, n);
    let plugin = RELEASES[index].0;
    let diagnostic = root.join(plugin);
    let managed = root.join(collector::NAME.to_str().unwrap());
    let manual = root.join(MANUAL.to_str().unwrap());
    let url = "wss://panel.invalid/ws/agent";
    let mut runner = Runner::new(url);
    let mut guard = Guard::default();
    let has = |msg: &Value, cap: &str| {
        msg["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!(cap))
    };
    let poll = |runner: &mut Runner| loop {
        if let Some(v) = runner.poll() {
            break v;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let mut caps = json!({});
    runner.advertise(&mut caps);
    assert!(has(&caps, "plugin_ssh_install_v1"));
    assert!(!has(&caps, "plugin_ssh_summary_v1"));
    assert_eq!(
        runner.handle(&request(INSTALL, 1), &mut guard).unwrap()["code"],
        "not_installed"
    );

    fs::copy(binary, &diagnostic).unwrap();
    let digest = file_hash(&mut File::open(&diagnostic).unwrap()).unwrap();
    let receipt = root.join(format!(".{plugin}-{digest}.v11"));
    fs::copy(signed_receipt, &receipt).unwrap();
    fs::copy("/payload", &manual).unwrap();
    runner.refresh();

    // A lost connection can never publish its staged file.
    let abandoned = request(INSTALL, 2);
    assert_eq!(
        runner.handle(&abandoned, &mut guard).unwrap()["type"],
        "plugin_started"
    );
    drop(runner);
    let mut runner = Runner::new(url);
    assert_eq!(
        runner.handle(&abandoned, &mut guard).unwrap()["code"],
        "rate_limited"
    );
    assert!(!managed.exists());

    // Re-check the signed plugin at commit time, even after download.
    assert_eq!(
        runner.handle(&request(INSTALL, 3), &mut guard).unwrap()["type"],
        "plugin_started"
    );
    fs::write(&receipt, b"invalid").unwrap();
    assert_eq!(poll(&mut runner)["code"], "verification_failed");
    assert!(!managed.exists());
    assert_eq!(
        runner.handle(&request(INSTALL, 4), &mut guard).unwrap()["code"],
        "verification_failed"
    );
    fs::copy(signed_receipt, &receipt).unwrap();
    // Store installs start disabled. Staging a helper must not enable the
    // diagnostic, run it, or grant access to logs.
    fs::set_permissions(&diagnostic, Permissions::from_mode(0o644)).unwrap();

    // A preexisting file, including a symlink, is never overwritten.
    symlink(&manual, &managed).unwrap();
    let mut runner = Runner::new(url);
    assert_eq!(
        runner.handle(&request(INSTALL, 5), &mut guard).unwrap()["type"],
        "plugin_started"
    );
    assert_eq!(poll(&mut runner)["code"], "install_failed");
    assert!(managed.is_symlink());
    fs::remove_file(&managed).unwrap();

    let install = request(INSTALL, 6);
    assert_eq!(
        runner.handle(&install, &mut guard).unwrap()["type"],
        "plugin_started"
    );
    assert!(runner.handle(&install, &mut guard).is_none());
    assert_eq!(
        runner.handle(&request(ACTION, 7), &mut guard).unwrap()["code"],
        "busy"
    );
    let mut cancel = install.clone();
    cancel["type"] = json!("plugin_cancel");
    assert!(runner.handle(&cancel, &mut guard).is_none());
    let result = poll(&mut runner);
    assert_eq!(result["report"], json!({"action": INSTALL}), "{result}");
    let updated = poll(&mut runner);
    assert_eq!(updated["type"], "plugins_updated");
    for cap in [
        "plugin_ssh_install_v1",
        "plugin_ssh_managed_v1",
        "plugin_ssh_summary_v1",
    ] {
        assert!(has(&updated, cap));
    }
    assert_eq!(fs::metadata(&managed).unwrap().mode() & 0o777, 0o755);
    assert_eq!(
        runner.handle(&request(INSTALL, 8), &mut guard).unwrap()["code"],
        "policy_denied"
    );
    assert_eq!(fs::metadata(&diagnostic).unwrap().mode() & 0o777, 0o644);
    assert_eq!(
        runner.handle(&request(ACTION, 10), &mut guard).unwrap()["code"],
        "disabled"
    );
    fs::set_permissions(&diagnostic, Permissions::from_mode(0o755)).unwrap();
    let mut runner = Runner::new(url);
    assert_eq!(
        runner.handle(&request(ACTION, 9), &mut guard).unwrap()["type"],
        "plugin_started"
    );
    let summary = poll(&mut runner);
    assert_eq!(summary["report"]["failed_password"], 1, "{summary}");
    assert_eq!(summary["report"]["failed_publickey"], 2);

    // Both store entries share one helper, one cooldown and one revocation.
    // Switching the originating package cannot bypass per-node limits.
    assert_eq!(
        runner
            .handle(&request_for(1 - index, INSTALL, 15), &mut guard)
            .unwrap()["code"],
        "policy_denied"
    );
    assert_eq!(
        runner
            .handle(&request_for(1 - index, ACTION, 16), &mut guard)
            .unwrap()["code"],
        "rate_limited"
    );

    // Removing the live helper withdraws capability without a service restart.
    assert_eq!(
        runner
            .handle(&request_for(1 - index, REMOVE, 11), &mut guard)
            .unwrap()["type"],
        "plugin_started"
    );
    assert_eq!(poll(&mut runner)["report"], json!({"action": REMOVE}));
    let updated = poll(&mut runner);
    assert!(has(&updated, "plugin_ssh_install_v1"));
    assert!(!has(&updated, "plugin_ssh_managed_v1") && !has(&updated, "plugin_ssh_summary_v1"));
    assert!(!managed.exists());
    assert_eq!(
        runner.handle(&request(ACTION, 12), &mut guard).unwrap()["code"],
        "policy_denied"
    );
    assert_eq!(
        runner.handle(&request(INSTALL, 13), &mut guard).unwrap()["type"],
        "plugin_started"
    );
    assert_eq!(poll(&mut runner)["report"], json!({"action": INSTALL}));
    assert_eq!(poll(&mut runner)["type"], "plugins_updated");

    // Revocation still works without the diagnostic and leaves a local
    // admin's explicit pin and manual file untouched.
    fs::remove_file(&diagnostic).unwrap();
    runner.ssh.manual_pin = Some(collector::pin().unwrap().1.to_owned());
    runner.refresh();
    assert_eq!(
        runner.handle(&request(REMOVE, 14), &mut guard).unwrap()["type"],
        "plugin_started"
    );
    assert_eq!(poll(&mut runner)["report"], json!({"action": REMOVE}));
    let updated = poll(&mut runner);
    assert!(!has(&updated, "plugin_ssh_managed_v1") && !has(&updated, "plugin_ssh_install_v1"));
    assert!(has(&updated, "plugin_ssh_summary_v1"));
    assert!(!managed.exists());
    assert_eq!(
        file_hash(&mut File::open(&manual).unwrap()).unwrap(),
        collector::pin().unwrap().1
    );
    assert!(!Runner::new(url).ssh.ready());
    management::SCRATCH.with(|s| *s.borrow_mut() = None);
    fs::remove_dir_all(root).unwrap();
}
