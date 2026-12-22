use super::*;
use crate::plugins::{descriptor::parse, restrict, Descriptor, Guard, Runner};
use std::fs;
use std::os::unix::fs::{symlink, DirBuilderExt, OpenOptionsExt};
use std::time::Instant;

const RUN: &str = "ab335da9-fce1-41de-8721-fef3d32b8748";
const PANEL: &str = "wss://panel.example/ws/agent";

fn draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/benchmark/plugin.draft.json"
    ))
    .unwrap();
    // Signature and artifact content are checked in the offline lifecycle test.
    doc["manifest"]["artifacts"] = json!({"linux-x86_64": {}, "linux-aarch64": {}});
    doc
}

fn legacy() -> Value {
    parse(include_bytes!(
        "../../../../server/public/plugins/benchmark/0.1.0/plugin.json"
    ))
    .unwrap()
}

#[test]
fn exact_legacy_upgrade_preserves_offline_defaults() {
    let old = Descriptor::new(legacy()).unwrap();
    let next = Descriptor::new(draft()).unwrap();
    assert_eq!(old.version(), LEGACY);
    assert_eq!(next.version(), WITH_NETWORK);
    let (_, params) = old.arguments(&json!({})).unwrap();
    assert_eq!(
        params,
        json!({"items":["cpu","memory","disk"],"seconds":2,"disk_mib":64})
    );
    assert!(matches!(old.network(), restrict::Network::None));
    assert!(old.arguments(&json!({"items":["network"]})).is_err());
    assert!(old.arguments(&json!({"network_mib":10})).is_err());
    assert!(old.allows_update(&next));
    assert!(!next.allows_update(&old));
    let ordinary =
        Descriptor::new(parse(include_bytes!("../../../../plugins/load/plugin.json")).unwrap())
            .unwrap();
    assert!(!ordinary.allows_update(&next));
    assert!(!old.allows_update(&ordinary));
    let mut hybrid = legacy();
    hybrid["manifest"]["permissions"] = draft()["manifest"]["permissions"].clone();
    assert!(Descriptor::new(hybrid).is_err());
}

#[test]
fn network_upgrade_needs_a_specific_permission_grant() {
    let response = |req: &Value| {
        management::handle(req, &mut Guard::default(), false, false, &mut None).unwrap()["code"]
            .clone()
    };
    let mut req = json!({"type":"plugin_manage","protocol_version":1,"request_id":RUN,
        "plugin":ID,"action":"update","version":WITH_NETWORK});
    assert_eq!(response(&req), "confirmation_required");
    for bad in [
        json!(true),
        json!([]),
        json!(["network.https"]),
        json!(["network.bulk", "system.read"]),
    ] {
        req["approved_permissions"] = bad;
        assert_eq!(response(&req), "confirmation_required");
    }
    // Correct approval still doesn't authorize installation on this node.
    req["approved_permissions"] = json!(["network.bulk"]);
    assert_eq!(response(&req), "install_disabled");
    for (field, value) in [
        ("plugin", "nodepulse-load"),
        ("action", "install"),
        ("action", "enable"),
        ("version", LEGACY),
    ] {
        let mut wrong = req.clone();
        wrong[field] = json!(value);
        assert_eq!(response(&wrong), "invalid_params");
    }
}

#[test]
fn only_the_reviewed_profile_is_accepted() {
    let doc = draft();
    let desc = Descriptor::new(doc.clone()).unwrap();
    assert!(matches!(desc.network(), restrict::Network::None));
    let (_, params) = desc.arguments(&json!({})).unwrap();
    assert_eq!(
        params,
        json!({"items":["cpu","memory","disk"],"seconds":2,"disk_mib":64,"network_mib":10,"ip":"auto"})
    );
    desc.report(
        include_bytes!("../../../../plugins/benchmark/report.example.json"),
        &params,
    )
    .unwrap();
    for (key, bad) in [
        ("/manifest/id", json!("nodepulse-fake")),
        ("/manifest/name", json!("other")),
        ("/manifest/version", json!("0.1.1")),
        ("/manifest/category", json!("system")),
        ("/manifest/cache_ttl_sec", json!(10)),
        ("/manifest/limits/min_interval_sec", json!(599)),
        ("/manifest/limits/memory_mib", json!(40)),
        ("/manifest/parameters/disk_mib/maximum", json!(512)),
        ("/manifest/permissions/2", json!("network.https")),
        ("/manifest/permissions/3", json!("network.https")),
        ("/manifest/parameters/items/default/2", json!("network")),
        ("/manifest/parameters/network_mib/default", json!(500)),
        ("/manifest/parameters/network_mib/maximum", json!(501)),
        ("/manifest/parameters/ip/choices/1", json!("any")),
        ("/cost/network_bytes", json!(524288001)),
        ("/cost/cpu_threads", json!(2)),
        ("/cost/temporary_bytes", json!(0)),
        ("/metadata/author", json!("other")),
        ("/metadata/min_agent_version", json!("0.9.0")),
    ] {
        let mut changed = doc.clone();
        *changed.pointer_mut(key).unwrap() = bad;
        assert!(Descriptor::new(changed).is_err(), "{key}");
    }
    for bad in [
        json!({"items":[]}),
        json!({"items":["disk","disk"]}),
        json!({"disk_mib":257}),
        json!({"disk_mib":15}),
        json!({"seconds":6}),
        json!({"network_mib":9}),
        json!({"network_mib":501}),
        json!({"network_mib":"10"}),
        json!({"ip":"127.0.0.1"}),
        json!({"url":"https://example.org"}),
        json!({"dir":"/tmp"}),
    ] {
        assert!(desc.arguments(&bad).is_err());
    }
    let mut ordinary = parse(include_bytes!("../../../../plugins/load/plugin.json")).unwrap();
    ordinary["manifest"]["id"] = json!(ID);
    assert!(Descriptor::new(ordinary).is_err());
}

fn command() -> Value {
    json!({"type":"plugin_run", "protocol_version":1, "run_id":RUN, "plugin":ID,"version":"0.1.0",
        "timeout_sec":60, "params":{"disk_mib":16,"items":["cpu","memory","disk"],"seconds":1},
        "benchmark":{"confirmed":true, "cpu_threads":1, "temporary_bytes":16777216, "expires_at":160}})
}

#[test]
fn require_a_secure_fresh_budget_for_every_run() {
    let req = command();
    let params = &req["params"];
    assert_eq!(
        confirmation(&req, params, 100),
        Ok(Budget {
            disk_bytes: 16 << 20,
            network_bytes: 0
        })
    );
    assert_eq!(confirmation(&req, params, 160), Err("confirmation_expired"));
    assert_eq!(confirmation(&req, params, 99), Err("confirmation_expired"));
    for (key, value) in [
        ("confirmed", json!(false)),
        ("expires_at", json!("160")),
        ("temporary_bytes", json!(0)),
        ("cpu_threads", json!(2)),
        ("other", json!(true)),
        ("network_bytes", json!(0)),
    ] {
        let mut invalid = req.clone();
        invalid["benchmark"][key] = value;
        assert_eq!(
            confirmation(&invalid, params, 100),
            Err("confirmation_required")
        );
    }
    let mut no_disk = req.clone();
    no_disk["params"]["items"] = json!(["cpu"]);
    no_disk["benchmark"]["temporary_bytes"] = json!(0);
    assert_eq!(
        confirmation(&no_disk, &no_disk["params"], 100),
        Ok(Budget {
            disk_bytes: 0,
            network_bytes: 0
        })
    );
    assert!(confirmation(&no_disk, params, 100).is_err());
    let mut runner = Runner::new("ws://panel.example/ws/agent");
    let mut guard = Guard::default();
    assert!(!runner.benchmark);
    assert_eq!(
        runner.handle(&req, &mut guard).unwrap()["code"],
        "policy_denied"
    );
    no_disk["plugin"] = json!("nodepulse-media");
    assert_eq!(
        runner.handle(&no_disk, &mut guard).unwrap()["code"],
        "invalid_params"
    );
}

fn with_network_grant(mut req: Value) -> Value {
    req["version"] = json!(WITH_NETWORK);
    req["params"]["network_mib"] = json!(10);
    req["params"]["ip"] = json!("auto");
    req["benchmark"]["network_bytes"] = json!(0);
    req
}

#[test]
fn require_exact_combined_disk_and_network_grants() {
    let desc = Descriptor::new(draft()).unwrap();
    for (items, disk, network, ip) in [
        (json!(["network"]), 0, 10u64, "4"),
        (json!(["cpu", "memory", "disk", "network"]), 16, 500, "6"),
        (json!(["disk"]), 16, 0, "auto"),
    ] {
        let mut req = with_network_grant(command());
        req["params"]["items"] = items;
        req["params"]["network_mib"] = json!(network.max(10));
        req["params"]["ip"] = json!(ip);
        req["benchmark"]["temporary_bytes"] = json!(disk << 20);
        req["benchmark"]["network_bytes"] = json!(network << 20);
        let (args, params) = desc.arguments(&req["params"]).unwrap();
        assert!(args.windows(2).any(|w| w == ["--ip", ip]));
        assert!(args
            .windows(2)
            .any(|w| w == ["--network-mib", &network.max(10).to_string()]));
        assert_eq!(
            confirmation(&req, &params, 100),
            Ok(Budget {
                disk_bytes: disk << 20,
                network_bytes: network << 20
            })
        );
        assert_eq!(
            confirmation(&req, &params, 160),
            Err("confirmation_expired")
        );
        let mut wrong = req.clone();
        wrong["benchmark"]
            .as_object_mut()
            .unwrap()
            .remove("network_bytes");
        assert_eq!(
            confirmation(&wrong, &params, 100),
            Err("confirmation_required")
        );
        for bad in [json!((network + 1) << 20), json!("0"), Value::Null] {
            wrong["benchmark"]["network_bytes"] = bad;
            assert_eq!(
                confirmation(&wrong, &params, 100),
                Err("confirmation_required")
            );
        }
        let mut implicit = req;
        implicit["params"].as_object_mut().unwrap().remove("ip");
        assert_eq!(
            confirmation(&implicit, &params, 100),
            Err("confirmation_required")
        );
    }
}

#[test]
fn space_checks_fail_closed() {
    assert_eq!(check_space(100, 32, 1 << 20, 16 << 20), Ok(()));
    assert_eq!(
        check_space(100, 31, 1 << 20, 16 << 20),
        Err("insufficient_space")
    );
    for (blocks, available, unit) in [
        (0, 0, 0),
        (1, 2, 1),
        (u64::MAX, 1, 4096),
        (1 << 62, 1 << 62, 4096),
    ] {
        assert_eq!(check_space(blocks, available, unit, 1), Err(SCRATCH));
    }
}

#[test]
fn benchmark_sandbox_rejects_threads_network_and_path_writes() {
    std::thread::spawn(|| {
        assert_eq!(
            unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) },
            0
        );
        restrict::Filter::benchmark(false).apply().unwrap();
        assert!(File::open("/proc/meminfo").is_ok());
        assert_eq!(
            fs::OpenOptions::new()
                .write(true)
                .open("/dev/null")
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EPERM)
        );
        assert_eq!(
            unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) },
            -1
        );
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::EPERM));
        assert!(std::thread::Builder::new().spawn(|| {}).is_err());
        assert_eq!(unsafe { libc::fallocate(-1, 0, 0, 1) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::EPERM));
    })
    .join()
    .unwrap();
}

#[test]
#[ignore = "offline disposable Linux VM with signed benchmark and isolated 48 MiB /var/lib"]
fn signed_benchmark_in_offline_vm() {
    const DIR: &str = "/var/lib/featherprobe-benchmark";
    const MARKER: &str = "/run/featherprobe-benchmark";
    let pending = format!("{DIR}/run");
    let data = format!("{pending}/data");
    let empty = || assert_eq!(fs::read_dir(DIR).unwrap().count(), 0);
    assert_eq!(std::env::var("FP_OFFLINE_BENCHMARK").as_deref(), Ok("1"));
    assert!(fs::symlink_metadata(DIR).is_err() && fs::symlink_metadata(MARKER).is_err());
    let mut node = Runner::new(PANEL);
    let mut guard = Guard::default();
    let mut hello = Value::Null;
    node.advertise(&mut hello);
    assert!(hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "plugin_benchmark_v1"));
    let pkg = hello["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["id"] == ID)
        .unwrap();
    let mut req = if pkg["version"] == WITH_NETWORK {
        with_network_grant(command())
    } else {
        command()
    };
    req["descriptor_sha256"] = pkg["descriptor_sha256"].clone();
    req["benchmark"]["expires_at"] = json!(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 60
    );
    let mut bad = req.clone();
    bad.as_object_mut().unwrap().remove("benchmark");
    assert_eq!(
        node.handle(&bad, &mut guard).unwrap()["code"],
        "confirmation_required"
    );
    bad = req.clone();
    bad["benchmark"]["expires_at"] = json!(0);
    assert_eq!(
        node.handle(&bad, &mut guard).unwrap()["code"],
        "confirmation_expired"
    );
    bad["benchmark"]["expires_at"] = json!(u64::MAX);
    assert_eq!(
        node.handle(&bad, &mut guard).unwrap()["code"],
        "confirmation_expired"
    );
    bad = req.clone();
    bad["params"]["disk_mib"] = json!(32);
    assert_eq!(
        node.handle(&bad, &mut guard).unwrap()["code"],
        "confirmation_required"
    );
    assert!(fs::symlink_metadata(DIR).is_err());
    bad["benchmark"]["temporary_bytes"] = json!(32 << 20);
    assert_eq!(
        node.handle(&bad, &mut guard).unwrap()["code"],
        "insufficient_space"
    );
    empty();

    // Recover a pre-exec crash. Never follow symlinks or remove other files.
    fs::DirBuilder::new().mode(0o700).create(&pending).unwrap();
    symlink("/etc/passwd", &data).unwrap();
    assert_eq!(node.handle(&req, &mut guard).unwrap()["code"], CLEANUP);
    assert!(fs::symlink_metadata(&data).unwrap().is_symlink());
    fs::remove_file(&data).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&data)
        .unwrap();
    recover();
    empty();
    let parent = trusted_path(&[c"var", c"lib"]).unwrap();
    let root = private_dir(&parent, ROOT).unwrap();
    assert_eq!(scratch(&parent, 16 << 20).unwrap_err(), "busy");
    drop(root);
    fs::remove_dir(DIR).unwrap();

    let start = |node: &mut Runner, guard: &mut Guard, msg: &Value| {
        let res = node.handle_wire(msg.to_string().as_bytes(), guard).unwrap();
        assert_eq!(res["type"], "plugin_started", "{res}");
        node.active.as_ref().unwrap().child.id()
    };
    let mut cpu = req.clone();
    cpu["params"]["items"] = json!(["cpu"]);
    cpu["benchmark"]["temporary_bytes"] = json!(0);
    start(&mut node, &mut guard, &cpu);
    assert!(fs::symlink_metadata(DIR).is_err());
    drop(node);
    let mut node = Runner::new(PANEL);
    assert_eq!(
        node.handle(&req, &mut guard).unwrap()["code"],
        "rate_limited"
    );
    assert_eq!(
        node.handle(&req, &mut Guard::default()).unwrap()["code"],
        "rate_limited"
    );

    assert!(fs::symlink_metadata(DIR).is_err());
    if pkg["version"] == WITH_NETWORK {
        for items in [
            json!(["network"]),
            json!(["cpu", "memory", "disk", "network"]),
        ] {
            fs::remove_dir(MARKER).unwrap();
            let mut node = Runner::new(PANEL);
            let mut guard = Guard::default();
            let mut run = req.clone();
            let combined = items.as_array().unwrap().len() > 1;
            run["params"]["items"] = items;
            if !combined {
                run["benchmark"]["temporary_bytes"] = json!(0);
            }
            assert_eq!(
                node.handle(&run, &mut guard).unwrap()["code"],
                "confirmation_required"
            );
            run["benchmark"]["network_bytes"] = json!(10 << 20);
            start(&mut node, &mut guard, &run);
            let reply = loop {
                if let Some(result) = node.poll() {
                    break result;
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            assert_eq!(reply["type"], "plugin_result", "{reply}");
            let rows = reply["report"]["results"].as_array().unwrap();
            assert_eq!(rows.len(), 18);
            // No NIC or DNS in this fixture. The plugin must retain local
            // results and account for no network payload, never invent a speed.
            assert_eq!(rows[9]["kind"], "download_mbps");
            assert_eq!(rows[9]["status"], "unavailable");
            assert_eq!(rows[9]["note"], "dns_failed");
            assert!(rows[9]["value"].is_null() && rows[10]["value"].is_null());
            for row in &rows[15..17] {
                assert_eq!(row["value"].as_f64(), Some(0.));
            }
            if combined {
                assert!(rows.iter().take(6).all(|r| r["status"] == "ok"));
                empty();
                fs::remove_dir(DIR).unwrap();
            } else {
                assert!(fs::symlink_metadata(DIR).is_err());
            }
        }
    }
    for mode in ["cancel", "timeout", "kill", "disconnect", "complete"] {
        fs::remove_dir(MARKER).unwrap(); // reset only the disposable VM's fixture
        let mut node = Runner::new(PANEL);
        let mut guard = Guard::default();
        let pid = start(&mut node, &mut guard, &req);
        assert!(node.handle(&req, &mut guard).is_none());
        empty();
        let status = fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
        assert!(status.contains("Uid:\t65534\t65534") && status.contains("Gid:\t65534\t65534"));
        let limits = fs::read_to_string(format!("/proc/{pid}/limits")).unwrap();
        assert!(limits
            .lines()
            .any(|s| s.starts_with("Max file size") && s.contains("16777216")));
        assert!(limits
            .lines()
            .any(|s| s.starts_with("Max address space") && s.contains("33554432")));
        match mode {
            "cancel" => {
                let mut cancel = req.clone();
                cancel["type"] = json!("plugin_cancel");
                assert_eq!(
                    node.handle(&cancel, &mut guard).unwrap()["code"],
                    "cancelled"
                );
            }
            "timeout" => {
                node.active.as_mut().unwrap().deadline = Instant::now();
                assert_eq!(node.poll().unwrap()["code"], "timeout");
            }
            "disconnect" => drop(node),
            _ => {
                if mode == "kill" {
                    node.active.as_mut().unwrap().child.kill().unwrap();
                }
                let result = loop {
                    if let Some(result) = node.poll() {
                        break result;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                };
                if mode == "kill" {
                    assert_eq!(result["code"], "plugin_failed");
                } else {
                    assert_eq!(result["type"], "plugin_result", "{result}");
                    let rows = result["report"]["results"].as_array().unwrap();
                    assert!(rows[0]["note"].as_str().unwrap().contains("配额"));
                    assert!(rows[3]["note"].as_str().unwrap().contains("tmpfs"));
                    for row in rows.iter().take(6) {
                        assert_eq!(row["status"], "ok", "{result}");
                    }
                    assert!(
                        rows.iter()
                            .any(|r| r["kind"] == "disk_file_mib"
                                && r["value"].as_f64() == Some(16.0))
                    );
                }
            }
        }
        empty();
        assert!(fs::metadata(format!("/proc/{pid}")).is_err());
    }
}
