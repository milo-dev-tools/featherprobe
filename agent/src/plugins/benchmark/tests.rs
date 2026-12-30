use super::*;
use crate::plugins::{descriptor::parse, restrict, Descriptor, Guard, Runner};
use std::fs;
use std::os::unix::fs::{symlink, DirBuilderExt, OpenOptionsExt};
use std::time::Instant;

const RUN: &str = "ab335da9-fce1-41de-8721-fef3d32b8748";
const PANEL: &str = "wss://panel.example/ws/agent";

fn draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/benchmark/previous/plugin.draft.json"
    ))
    .unwrap();
    // Signature and artifact content are checked in the offline lifecycle test.
    doc["manifest"]["artifacts"] = json!({"linux-x86_64": {}, "linux-aarch64": {}});
    doc
}

fn random_draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/benchmark/next/plugin.draft.json"
    ))
    .unwrap();
    doc["manifest"]["artifacts"] = json!({"linux-x86_64": {}, "linux-aarch64": {}});
    doc
}

fn deep_draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/benchmark/deep/plugin.draft.json"
    ))
    .unwrap();
    doc["manifest"]["artifacts"] = json!({"linux-x86_64": {}, "linux-aarch64": {}});
    doc
}

#[test]
fn deep_profile_preserves_single_thread_and_copy_defaults() {
    let deep = Descriptor::new(deep_draft()).unwrap();
    let (_, defaults) = deep.arguments(&json!({})).unwrap();
    assert_eq!(defaults["cpu_threads"], 1);
    assert_eq!(defaults["memory_mode"], "copy");
    assert!(matches!(deep.network(), restrict::Network::None));
    for legacy in [legacy(), draft(), random_draft()] {
        let old = Descriptor::new(legacy).unwrap();
        assert!(old.allows_update(&deep));
        assert!(!deep.allows_update(&old));
        assert!(old.arguments(&defaults).is_err());
    }
    for bad in [
        json!({"cpu_threads":0}),
        json!({"cpu_threads":5}),
        json!({"cpu_threads":"2"}),
        json!({"cpu_threads":1.5}),
        json!({"items":["memory"],"cpu_threads":2}),
        json!({"items":["cpu"],"memory_mode":"deep"}),
        json!({"memory_mode":"unknown"}),
    ] {
        assert!(deep.arguments(&bad).is_err(), "{bad}");
    }
    for (key, bad) in [
        ("/manifest/permissions/4", json!("system.read")),
        ("/manifest/parameters/cpu_threads/default", json!(2)),
        ("/manifest/parameters/cpu_threads/maximum", json!(8)),
        ("/manifest/parameters/memory_mode/default", json!("deep")),
        ("/manifest/limits/memory_mib", json!(64)),
        ("/cost/cpu_threads", json!(5)),
        ("/report/fields/kind/choices/33", json!("read")),
        ("/report/fields/value/maximum", json!(200)),
        ("/report/min_rows", json!(30)),
    ] {
        let mut doc = deep_draft();
        *doc.pointer_mut(key).unwrap() = bad;
        assert!(Descriptor::new(doc).is_err(), "{key}");
    }
}

#[test]
fn deep_upgrade_requires_only_new_permissions_from_signed_version() {
    let mut req = json!({"type":"plugin_manage","protocol_version":1,"request_id":RUN,
        "plugin":ID,"action":"update","version":WITH_DEEP});
    let response = |req: &Value| {
        management::handle(req, &mut Guard::default(), false, false, &mut None).unwrap()["code"]
            .clone()
    };
    assert_eq!(response(&req), "confirmation_required");
    for bad in [
        json!(["network.bulk"]),
        json!(["cpu.multithread", "network.bulk"]),
        json!(["cpu.multithread", "cpu.multithread"]),
        json!("cpu.multithread"),
        json!(["cpu.multithread", "disk.temporary"]),
        Value::Null,
    ] {
        req["approved_permissions"] = bad;
        assert_eq!(response(&req), "confirmation_required");
    }
    for version in [LEGACY, WITH_NETWORK, WITH_RANDOM] {
        for (perms, expected) in [
            (
                json!(["network.bulk", "cpu.multithread"]),
                version == LEGACY,
            ),
            (json!(["cpu.multithread"]), version != LEGACY),
        ] {
            req["approved_permissions"] = perms;
            assert_eq!(response(&req), "install_disabled");
            assert_eq!(
                check_upgrade(Some(version), WITH_DEEP, &req).is_ok(),
                expected
            );
        }
    }
}

#[test]
fn only_explicit_and_exact_multithread_budgets_unlock_workers() {
    let desc = Descriptor::new(deep_draft()).unwrap();
    for threads in 1..=4 {
        let mut req = with_deep_grant(command());
        req["params"]["cpu_threads"] = json!(threads);
        req["benchmark"]["cpu_threads"] = json!(threads);
        if threads == 1 {
            req["benchmark"]
                .as_object_mut()
                .unwrap()
                .remove("multithread_confirmed");
        }
        let (args, params) = desc.arguments(&req["params"]).unwrap();
        assert!(args
            .windows(2)
            .any(|a| a[0] == "--cpu-threads" && a[1] == threads.to_string()));
        assert!(args.windows(2).any(|a| a == ["--memory-mode", "deep"]));
        assert_eq!(
            confirmation(&req, &params, 100).unwrap().cpu_threads,
            threads
        );
        assert_eq!(
            confirmation(&req, &params, 160),
            Err("confirmation_expired")
        );
        for (name, value) in [
            ("multithread_confirmed", json!(threads == 1)),
            ("multithread_confirmed", json!("true")),
            ("cpu_threads", json!(threads + 1)),
            ("network_bytes", json!(10485760)),
            ("disk_write_bytes", json!(0)),
            ("extra", Value::Null),
        ] {
            let mut bad = req.clone();
            bad["benchmark"][name] = value;
            assert_eq!(
                confirmation(&bad, &params, 100),
                Err("confirmation_required"),
                "{name}"
            );
        }
    }
    let mut old = with_random_grant(command());
    old["benchmark"]["multithread_confirmed"] = json!(true);
    assert_eq!(
        confirmation(&old, &old["params"], 100),
        Err("confirmation_required")
    );
}

#[test]
fn deep_report_must_match_each_selected_metric_and_thread_count() {
    let desc = Descriptor::new(deep_draft()).unwrap();
    let (_, params) = desc
        .arguments(&json!({"cpu_threads":4,"memory_mode":"deep"}))
        .unwrap();
    let example = include_bytes!("../../../../plugins/benchmark/deep/report.example.json");
    let mut report = desc.report(example, &params).unwrap();
    let accepted = |r: &Value, p: &Value| desc.report(format!("{r}\n").as_bytes(), p).is_ok();
    for (i, key, bad) in [
        (1, "value", json!(0)),
        (30, "value", json!(3)),
        (31, "value", json!(0)),
        (32, "rank", json!(1)),
        (33, "status", json!("partial")),
        (34, "note", json!("ms")),
    ] {
        let mut invalid = report.clone();
        invalid["results"][i][key] = bad;
        assert!(!accepted(&invalid, &params));
    }
    let (_, default) = desc.arguments(&json!({})).unwrap();
    assert!(!accepted(&report, &default));
    let unavailable = |row: &mut Value, note: &str| {
        row["status"] = json!("unavailable");
        row["note"] = json!(note);
        row["value"] = Value::Null;
    };
    unavailable(&mut report["results"][30], "thread_unavailable");
    assert!(!accepted(&report, &params));
    unavailable(&mut report["results"][31], "thread_unavailable");
    unavailable(&mut report["results"][34], "timeout");
    assert!(accepted(&report, &params));
    unavailable(&mut report["results"][32], "alloc_failed");
    assert!(!accepted(&report, &params));
    for i in 30..35 {
        unavailable(&mut report["results"][i], "not_selected");
    }
    assert!(accepted(&report, &default));
    assert!(!accepted(&report, &params));
}

#[test]
#[cfg(target_env = "musl")]
fn benchmark_workers_inherit_network_and_process_restrictions() {
    std::thread::spawn(|| {
        assert_eq!(
            unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) },
            0
        );
        restrict::Filter::benchmark(false, 2).apply().unwrap();
        std::thread::spawn(|| {
            // Invalid clone requests would yield EINVAL without seccomp.
            for (call, arg) in [
                (libc::SYS_clone, libc::CLONE_THREAD),
                (libc::SYS_clone3, 0),
                (libc::SYS_socket, libc::AF_INET),
                (libc::SYS_fallocate, -1),
            ] {
                assert_eq!(unsafe { libc::syscall(call, arg, 0, 0, 0, 0) }, -1);
                assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::EPERM));
            }
            assert!(fs::OpenOptions::new()
                .write(true)
                .open("/dev/null")
                .is_err());
        })
        .join()
        .unwrap();
    })
    .join()
    .unwrap();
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
        ("plugin", "featherprobe-load"),
        ("action", "install"),
        ("action", "enable"),
        ("version", LEGACY),
    ] {
        let mut wrong = req.clone();
        wrong[field] = json!(value);
        assert_eq!(response(&wrong), "invalid_params");
    }
    req["version"] = json!(WITH_RANDOM);
    assert_eq!(response(&req), "install_disabled");
    req["approved_permissions"] = json!(["network.bulk", "disk.temporary"]);
    assert_eq!(response(&req), "confirmation_required");
    req.as_object_mut().unwrap().remove("approved_permissions");
    assert_eq!(response(&req), "install_disabled");
}

#[test]
fn random_profile_preserves_permissions_and_sequential_default() {
    let legacy = Descriptor::new(legacy()).unwrap();
    let current = Descriptor::new(draft()).unwrap();
    let next = Descriptor::new(random_draft()).unwrap();
    assert!(legacy.allows_update(&next) && current.allows_update(&next));
    assert!(!next.allows_update(&legacy) && !next.allows_update(&current));
    assert!(!next.allows_update(&next));
    assert!(matches!(next.network(), restrict::Network::None));
    let (_, mut expected) = current.arguments(&json!({})).unwrap();
    expected["disk_mode"] = json!("sequential");
    assert_eq!(next.arguments(&json!({})).unwrap().1, expected);
    assert!(current.arguments(&expected).is_err());
    assert!(next.arguments(&json!({"disk_mode":"direct"})).is_err());
    for (key, bad) in [
        ("/manifest/permissions/3", json!("network.https")),
        ("/manifest/parameters/disk_mode/default", json!("both")),
        ("/manifest/parameters/disk_mode/choices/2", json!("direct")),
        ("/manifest/limits/memory_mib", json!(64)),
        ("/cost/temporary_bytes", json!(285212672)),
        ("/metadata/min_agent_version", json!("0.12.0")),
    ] {
        let mut doc = random_draft();
        *doc.pointer_mut(key).unwrap() = bad;
        assert!(Descriptor::new(doc).is_err(), "{key}");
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
        include_bytes!("../../../../plugins/benchmark/previous/report.example.json"),
        &params,
    )
    .unwrap();
    for (key, bad) in [
        ("/manifest/id", json!("featherprobe-fake")),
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
fn region_speed_grant_covers_only_the_exact_network_budget() {
    let mut req = command();
    req["plugin"] = json!(regionspeed::ID);
    req["params"] = json!({"targets":["tokyo"],"direction":"both","ip":"auto","network_mib":10});
    req["benchmark"]["temporary_bytes"] = json!(0);
    req["benchmark"]["network_bytes"] = json!(10 << 20);
    let params = &req["params"];
    assert_eq!(
        confirmation(&req, params, 100),
        Ok(Budget {
            cpu_threads: 1,
            disk_bytes: 0,
            network_bytes: 10 << 20
        })
    );
    assert_eq!(confirmation(&req, params, 99), Err("confirmation_expired"));
    assert_eq!(confirmation(&req, params, 160), Err("confirmation_expired"));
    for (field, value) in [
        ("cpu_threads", json!(2)),
        ("temporary_bytes", json!(1)),
        ("disk_write_bytes", json!(0)),
        ("network_bytes", json!(0)),
        ("network_bytes", json!(11 << 20)),
        ("network_bytes", json!("10485760")),
        ("confirmed", json!(false)),
        ("multithread_confirmed", json!(true)),
        ("expires_at", Value::Null),
    ] {
        let mut bad = req.clone();
        bad["benchmark"][field] = value;
        assert_eq!(
            confirmation(&bad, params, 100),
            Err("confirmation_required"),
            "{field}"
        );
    }
    for key in [
        "confirmed",
        "expires_at",
        "cpu_threads",
        "temporary_bytes",
        "network_bytes",
    ] {
        let mut bad = req.clone();
        bad["benchmark"].as_object_mut().unwrap().remove(key);
        assert!(confirmation(&bad, params, 100).is_err(), "{key}");
    }
    for (field, value) in [
        ("plugin", json!(ID)),
        ("version", json!("0.3.0")),
        ("run_id", json!("region-test")),
        ("params", json!({"targets":["tokyo"]})),
    ] {
        let mut bad = req.clone();
        bad[field] = value;
        assert!(confirmation(&bad, params, 100).is_err(), "{field}");
    }
}

#[test]
fn community_still_requires_a_fresh_exact_grant() {
    let mut req = json!({
        "plugin":regionspeed::ID,"version":regionspeed::POOL_VERSION,"run_id":RUN,
        "params":{"targets":["community_uk"],"direction":"download","ip":"4","network_mib":10},
        "benchmark":{"confirmed":true,"cpu_threads":1,"temporary_bytes":0,"network_bytes":10 << 20,"expires_at":160}
    });
    let params = req["params"].clone();
    assert_eq!(
        confirmation(&req, &params, 100).unwrap().network_bytes,
        10 << 20
    );
    assert_eq!(
        confirmation(&req, &params, 160),
        Err("confirmation_expired")
    );
    assert_eq!(confirmation(&req, &params, 99), Err("confirmation_expired"));
    for (path, invalid) in [
        ("/run_id", json!("not-a-uuid")),
        ("/params/ip", json!("auto")),
        ("/benchmark/network_bytes", json!(0)),
        ("/benchmark/confirmed", json!(false)),
    ] {
        let mut bad = req.clone();
        *bad.pointer_mut(path).unwrap() = invalid;
        assert_eq!(
            confirmation(&bad, &params, 100),
            Err("confirmation_required")
        );
    }
    req["params"]["targets"] = json!(["tokyo"]);
    assert!(confirmation(&req, &req["params"], 100).is_ok());
}

#[test]
fn require_a_secure_fresh_budget_for_every_run() {
    let req = command();
    let params = &req["params"];
    assert_eq!(
        confirmation(&req, params, 100),
        Ok(Budget {
            cpu_threads: 1,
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
            cpu_threads: 1,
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
    no_disk["plugin"] = json!("featherprobe-media");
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

fn with_deep_grant(req: Value) -> Value {
    let mut req = with_random_grant(req);
    req["version"] = json!(WITH_DEEP);
    req["params"]["cpu_threads"] = json!(4);
    req["params"]["memory_mode"] = json!("deep");
    req["benchmark"]["cpu_threads"] = json!(4);
    req["benchmark"]["multithread_confirmed"] = json!(true);
    req
}

fn with_random_grant(req: Value) -> Value {
    let mut req = with_network_grant(req);
    req["version"] = json!(WITH_RANDOM);
    req["params"]["disk_mode"] = json!("both");
    req["benchmark"]["disk_write_bytes"] = json!(32 << 20);
    req
}

#[test]
fn cumulative_write_grant_is_distinct_from_file_size() {
    let desc = Descriptor::new(random_draft()).unwrap();
    for (items, mode, size, written, network) in [
        (json!(["disk"]), "sequential", 64u64, 64u64, 0u64),
        (json!(["disk"]), "random4k", 16, 32, 0),
        (json!(["disk", "network"]), "both", 256, 272, 10),
        (json!(["network"]), "both", 0, 0, 10),
        (json!(["cpu"]), "random4k", 0, 0, 0),
    ] {
        let mut req = with_random_grant(command());
        req["params"]["items"] = items;
        req["params"]["disk_mode"] = json!(mode);
        req["params"]["disk_mib"] = json!(size.max(16));
        req["benchmark"]["temporary_bytes"] = json!(size << 20);
        req["benchmark"]["disk_write_bytes"] = json!(written << 20);
        req["benchmark"]["network_bytes"] = json!(network << 20);
        let (args, params) = desc.arguments(&req["params"]).unwrap();
        assert!(args.windows(2).any(|w| w == ["--disk-mode", mode]));
        assert_eq!(
            confirmation(&req, &params, 100),
            Ok(Budget {
                cpu_threads: 1,
                disk_bytes: size << 20,
                network_bytes: network << 20
            })
        );
        for bad in [json!((written << 20) + 1), json!("0"), Value::Null] {
            req["benchmark"]["disk_write_bytes"] = bad;
            assert_eq!(
                confirmation(&req, &params, 100),
                Err("confirmation_required")
            );
        }
        req["benchmark"]
            .as_object_mut()
            .unwrap()
            .remove("disk_write_bytes");
        assert_eq!(
            confirmation(&req, &params, 100),
            Err("confirmation_required")
        );
    }
    let mut old = with_network_grant(command());
    old["benchmark"]["disk_write_bytes"] = json!(16 << 20);
    assert_eq!(
        confirmation(&old, &old["params"], 100),
        Err("confirmation_required")
    );
}

#[test]
fn report_counters_cannot_exceed_confirmed_budgets() {
    let desc = Descriptor::new(random_draft()).unwrap();
    let (_, mut params) = desc.arguments(&json!({})).unwrap();
    let example = include_bytes!("../../../../plugins/benchmark/next/report.example.json");
    let mut report = desc.report(example, &params).unwrap();
    let accepted = |r: &Value, p: &Value| desc.report(format!("{r}\n").as_bytes(), p).is_ok();
    report["results"][21]["value"] = json!((64 << 20) + 1);
    assert!(!accepted(&report, &params));
    params["disk_mode"] = json!("both");
    let rows = &mut report["results"];
    for (i, v) in [(20, 0.), (21, 83886080.), (22, 4096.), (26, 4096.)] {
        rows[i]["value"] = json!(v);
        rows[i]["status"] = json!("ok");
        rows[i]["note"] = json!("");
    }
    assert!(accepted(&report, &params));
    for (i, value) in [
        (8, json!(65)),
        (21, json!(83886081)),
        (21, json!(83886079)),
        (21, Value::Null),
        (22, json!(4097)),
        (22, json!(1.5)),
        (26, json!(4097)),
    ] {
        let mut bad = report.clone();
        bad["results"][i]["value"] = value;
        assert!(!accepted(&bad, &params), "row {i}");
    }
    params["disk_mode"] = json!("sequential");
    assert!(!accepted(&report, &params));
    params["items"] = json!(["cpu"]);
    assert!(!accepted(&report, &params));
    params["items"] = json!(["disk", "network"]);
    params["disk_mode"] = json!("both");
    for i in [15, 16] {
        report["results"][i]["value"] = json!(5 << 20);
    }
    assert!(accepted(&report, &params));
    report["results"][16]["value"] = json!((5 << 20) + 1);
    assert!(!accepted(&report, &params));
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
                cpu_threads: 1,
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
        restrict::Filter::benchmark(false, 1).apply().unwrap();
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

const DIR: &str = "/var/lib/featherprobe-benchmark";
const MARKER: &str = "/run/featherprobe-benchmark";

fn offline_request(node: &mut Runner) -> Value {
    assert_eq!(std::env::var("FP_OFFLINE_BENCHMARK").as_deref(), Ok("1"));
    assert_eq!(fs::read_dir("/sys/class/net").unwrap().count(), 1);
    assert!(fs::metadata("/sys/class/net/lo").is_ok());
    assert!(fs::symlink_metadata(DIR).is_err() && fs::symlink_metadata(MARKER).is_err());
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
    let mut req = match pkg["version"].as_str().unwrap() {
        WITH_RANDOM => with_random_grant(command()),
        WITH_DEEP => with_deep_grant(command()),
        WITH_NETWORK => with_network_grant(command()),
        LEGACY => command(),
        _ => panic!("unexpected fixture"),
    };
    req["descriptor_sha256"] = pkg["descriptor_sha256"].clone();
    req["benchmark"]["expires_at"] = json!(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 60
    );
    req
}

fn start(node: &mut Runner, guard: &mut Guard, msg: &Value) -> u32 {
    let res = node.handle_wire(msg.to_string().as_bytes(), guard).unwrap();
    assert_eq!(res["type"], "plugin_started", "{res}");
    node.active.as_ref().unwrap().child.id()
}

fn assert_isolated(pid: u32) {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    assert!(status.contains("Uid:\t65534\t65534") && status.contains("Gid:\t65534\t65534"));
    assert!(status.contains("NoNewPrivs:\t1") && status.contains("Seccomp:\t2"));
    assert_eq!(
        fs::metadata(format!("/proc/{pid}/fd/0")).unwrap().nlink(),
        0
    );
    let limits = fs::read_to_string(format!("/proc/{pid}/limits")).unwrap();
    assert!(limits
        .lines()
        .any(|s| s.starts_with("Max file size") && s.contains("16777216")));
    assert!(limits
        .lines()
        .any(|s| s.starts_with("Max address space") && s.contains("33554432")));
}

#[test]
#[ignore = "offline disposable Linux VM with four CPUs and signed 0.4 benchmark"]
fn signed_deep_benchmark_in_offline_vm() {
    let mut node = Runner::new(PANEL);
    let mut guard = Guard::default();
    let req = offline_request(&mut node);
    assert_eq!(req["version"], WITH_DEEP);
    let mut bad = req.clone();
    bad["benchmark"]
        .as_object_mut()
        .unwrap()
        .remove("multithread_confirmed");
    assert_eq!(
        node.handle(&bad, &mut guard).unwrap()["code"],
        "confirmation_required"
    );
    assert!(fs::symlink_metadata(DIR).is_err() && fs::symlink_metadata(MARKER).is_err());

    let pid = start(&mut node, &mut guard, &req);
    assert_isolated(pid);
    let limits = fs::read_to_string(format!("/proc/{pid}/limits")).unwrap();
    let line = limits
        .lines()
        .find(|s| s.starts_with("Max processes"))
        .unwrap();
    assert!(line.split_whitespace().skip(2).take(2).eq(["4", "4"]));
    let mut peak = 0;
    let result = loop {
        if let Some(result) = node.poll() {
            break result;
        }
        if let Ok(tasks) = fs::read_dir(format!("/proc/{pid}/task")) {
            peak = peak.max(tasks.count());
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    eprintln!("offline report {}", result["report"]);
    assert_eq!(result["type"], "plugin_result", "{result}");
    let rows = result["report"]["results"].as_array().unwrap();
    assert_eq!(rows.len(), 35);
    assert_eq!(peak, 4);
    assert_eq!(rows[30]["value"].as_f64(), Some(4.));
    assert!(rows[30..35].iter().all(|row| row["status"] == "ok"));
    assert!(rows[9..18].iter().all(skipped));
    assert!(fs::metadata(format!("/proc/{pid}")).is_err());
    assert_eq!(fs::read_dir(DIR).unwrap().count(), 0);

    // Exercise cancellation while a worker is actually alive. Then occupy
    // one slot of the real UID's process budget so only a *partial* team
    // can start. Existing workers must join and no partial speed may leak.
    use std::os::unix::process::CommandExt;
    for threads in [2, 3] {
        fs::remove_dir(MARKER).unwrap();
        let mut node = Runner::new(PANEL);
        let mut guard = Guard::default();
        let mut cpu = req.clone();
        cpu["params"]["items"] = json!(["cpu"]);
        cpu["params"]["cpu_threads"] = json!(threads);
        cpu["params"]["memory_mode"] = json!("copy");
        cpu["benchmark"]["temporary_bytes"] = json!(0);
        cpu["benchmark"]["disk_write_bytes"] = json!(0);
        cpu["benchmark"]["cpu_threads"] = json!(threads);
        let pid = if threads == 2 {
            let pid = start(&mut node, &mut guard, &cpu);
            let deadline = Instant::now() + Duration::from_secs(5);
            while fs::read_dir(format!("/proc/{pid}/task")).unwrap().count() != 2 {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(5));
            }
            cpu["type"] = json!("plugin_cancel");
            assert_eq!(node.handle(&cpu, &mut guard).unwrap()["code"], "cancelled");
            pid
        } else {
            let mut occupant = std::process::Command::new("/bin/busybox")
                .args(["sleep", "20"])
                .uid(65534)
                .gid(65534)
                .spawn()
                .unwrap();
            let pid = start(&mut node, &mut guard, &cpu);
            let result = loop {
                if let Some(result) = node.poll() {
                    break result;
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            occupant.kill().unwrap();
            occupant.wait().unwrap();
            assert_eq!(result["type"], "plugin_result", "{result}");
            let rows = result["report"]["results"].as_array().unwrap();
            assert_eq!(rows[1]["status"], "ok");
            for row in &rows[30..32] {
                assert_eq!(row["note"], "thread_unavailable");
                assert!(row["value"].is_null());
            }
            assert!(rows[32..].iter().all(skipped));
            pid
        };
        assert!(fs::metadata(format!("/proc/{pid}")).is_err());
    }
}

#[test]
#[ignore = "offline VM with signed 0.3, ext4 loop device, and 50% parent CPU quota"]
fn signed_benchmark_direct_io_in_offline_vm() {
    let mut node = Runner::new(PANEL);
    let req = offline_request(&mut node);
    assert_eq!(req["version"], WITH_RANDOM);
    let pid = start(&mut node, &mut Guard::default(), &req);
    assert_isolated(pid);
    let mut direct = false;
    let result = loop {
        if let Some(result) = node.poll() {
            break result;
        }
        // Observe the inherited file descriptor in the kernel, independently
        // of the plugin's report. The flag is restored after random I/O.
        if let Ok(info) = fs::read_to_string(format!("/proc/{pid}/fdinfo/0")) {
            direct |= info
                .lines()
                .filter_map(|line| line.strip_prefix("flags:"))
                .filter_map(|flags| i32::from_str_radix(flags.trim(), 8).ok())
                .any(|flags| flags & libc::O_DIRECT != 0);
        }
        std::thread::sleep(Duration::from_millis(1));
    };
    assert_eq!(result["type"], "plugin_result", "{result}");
    println!("offline report {}", result["report"]);
    let rows = &result["report"]["results"];
    assert_eq!(rows[18]["value"].as_f64(), Some(50.));
    assert_eq!(rows[19]["note"], "other");
    assert_eq!(rows[20]["note"], "direct");
    assert!(direct);
    assert_eq!(rows[21]["value"].as_f64(), Some(33554432.));
    assert_eq!(rows[22]["value"].as_f64(), Some(4096.));
    assert_eq!(rows[26]["value"].as_f64(), Some(4096.));
    assert_eq!(fs::read_dir(DIR).unwrap().count(), 0);
    assert!(fs::metadata(format!("/proc/{pid}")).is_err());
}

#[test]
#[ignore = "offline disposable Linux VM with signed benchmark and isolated 48 MiB /var/lib"]
fn signed_benchmark_in_offline_vm() {
    let pending = format!("{DIR}/run");
    let data = format!("{pending}/data");
    let empty = || assert_eq!(fs::read_dir(DIR).unwrap().count(), 0);
    let mut node = Runner::new(PANEL);
    let mut guard = Guard::default();
    let mut req = offline_request(&mut node);
    let deep = req["version"] == WITH_DEEP;
    let random = deep || req["version"] == WITH_RANDOM;
    let fixed_rows = if deep {
        35
    } else if random {
        30
    } else {
        18
    };
    if deep {
        // Ordinary runs retain all older sandbox restrictions.
        req["params"]["memory_mode"] = json!("copy");
        req["params"]["cpu_threads"] = json!(1);
        req["benchmark"]["cpu_threads"] = json!(1);
        req["benchmark"]
            .as_object_mut()
            .unwrap()
            .remove("multithread_confirmed");
    }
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
    if random {
        assert_eq!(
            node.handle(&bad, &mut guard).unwrap()["code"],
            "confirmation_required"
        );
        assert!(fs::symlink_metadata(DIR).is_err());
        bad["benchmark"]["disk_write_bytes"] = json!(48 << 20);
    }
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

    let mut cpu = req.clone();
    cpu["params"]["items"] = json!(["cpu"]);
    cpu["benchmark"]["temporary_bytes"] = json!(0);
    if random {
        cpu["benchmark"]["disk_write_bytes"] = json!(0);
    }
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
    if req["version"] == WITH_NETWORK || random {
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
            if combined && deep {
                run = with_deep_grant(run);
            }
            if !combined {
                run["benchmark"]["temporary_bytes"] = json!(0);
                if random {
                    run["benchmark"]["disk_write_bytes"] = json!(0);
                }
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
            assert_eq!(rows.len(), fixed_rows);
            if deep {
                if combined {
                    assert!(rows[30..].iter().all(|r| r["status"] == "ok"));
                } else {
                    assert!(rows[30..].iter().all(skipped));
                }
            }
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
                assert!(rows.iter().take(5).all(|r| r["status"] == "ok"));
                assert_eq!(rows[5]["status"], if random { "partial" } else { "ok" });
                empty();
                fs::remove_dir(DIR).unwrap();
            } else {
                assert!(fs::symlink_metadata(DIR).is_err());
            }
        }
    }
    if random {
        for (mode, written) in [("sequential", 16), ("random4k", 32)] {
            fs::remove_dir(MARKER).unwrap();
            let mut node = Runner::new(PANEL);
            let mut run = req.clone();
            run["params"]["items"] = json!(["disk"]);
            run["params"]["disk_mode"] = json!(mode);
            run["benchmark"]["disk_write_bytes"] = json!(written << 20);
            start(&mut node, &mut Guard::default(), &run);
            let result = loop {
                if let Some(result) = node.poll() {
                    break result;
                }
                std::thread::sleep(Duration::from_millis(5));
            };
            assert_eq!(result["type"], "plugin_result", "{result}");
            let rows = &result["report"]["results"];
            assert_eq!(rows[21]["value"].as_f64(), Some((written << 20) as f64));
            assert_eq!(rows[5]["status"], "unavailable"); // tmpfs contributes no score
            if mode == "random4k" {
                assert_eq!(rows[3]["note"], "not_selected");
                assert_eq!(rows[4]["note"], "not_selected");
                assert_eq!(rows[20]["note"], "buffered");
                assert_eq!(rows[22]["value"].as_f64(), Some(4096.));
                assert_eq!(rows[26]["value"].as_f64(), Some(4096.));
            } else {
                assert_eq!(rows[3]["status"], "ok");
                assert_eq!(rows[4]["status"], "ok");
                assert_eq!(rows[20]["note"], "not_selected");
            }
            empty();
        }
    }
    for mode in ["cancel", "timeout", "kill", "disconnect", "complete"] {
        fs::remove_dir(MARKER).unwrap(); // reset only the disposable VM's fixture
        let mut node = Runner::new(PANEL);
        let mut guard = Guard::default();
        let pid = start(&mut node, &mut guard, &req);
        assert!(node.handle(&req, &mut guard).is_none());
        empty();
        assert_isolated(pid);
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
                    for row in rows.iter().take(5) {
                        assert_eq!(row["status"], "ok", "{result}");
                    }
                    assert_eq!(rows[5]["status"], if random { "partial" } else { "ok" });
                    if random {
                        assert_eq!(rows.len(), fixed_rows);
                        assert_eq!(rows[19]["note"], "tmpfs");
                        assert_eq!(rows[20]["note"], "buffered");
                        assert_eq!(rows[21]["value"].as_f64(), Some(33554432.));
                        assert_eq!(rows[22]["value"].as_f64(), Some(4096.));
                        assert_eq!(rows[26]["value"].as_f64(), Some(4096.));
                        assert!(rows[22..30].iter().all(|r| r["status"] == "ok"));
                        println!("offline report {}", result["report"]);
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
