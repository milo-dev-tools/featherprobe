use super::*;
use crate::plugins::{descriptor::parse, restrict::Network, Descriptor, Guard, Runner};

fn draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../server/public/plugins/regionspeed/0.1.0/plugin.json"
    ))
    .unwrap();
    doc["manifest"]["artifacts"] = json!({"linux-aarch64":{},"linux-x86_64":{}});
    doc
}

#[test]
fn only_the_reviewed_bulk_profile_and_fixed_choices() {
    let desc = Descriptor::new(draft()).unwrap();
    // Without a budget-bound permit, this descriptor grants no sockets.
    assert!(matches!(desc.network(), Network::None));
    let (argv, defaults) = desc.arguments(&json!({})).unwrap();
    assert_eq!(
        defaults,
        json!({"targets":["cloudflare"],"direction":"both","ip":"auto","network_mib":10})
    );
    assert!(argv.windows(2).any(|p| p == ["--network-mib", "10"]));
    assert!(desc
        .arguments(&json!({"targets":TARGETS,"network_mib":14}))
        .is_ok());
    assert!(desc
        .arguments(&json!({"targets":TARGETS,"direction":"upload"}))
        .is_ok());
    for bad in [
        json!({"targets":TARGETS,"network_mib":13}),
        json!({"targets":[]}),
        json!({"targets":["cn_east","cn_east"]}),
        json!({"targets":["example.org"]}),
        json!({"targets":["127.0.0.1"]}),
        json!({"targets":["tokyo,frankfurt"]}),
        json!({"direction":"auto"}),
        json!({"ip":"both"}),
        json!({"network_mib":10.0}),
        json!({"network_mib":9}),
        json!({"network_mib":101}),
        json!({"host":"example.org"}),
        json!({"port":443}),
        json!({"url":"https://example.org"}),
        json!({"cpu_threads":2}),
        json!({"disk_mib":16}),
        json!({"items":["network"]}),
    ] {
        assert_eq!(desc.arguments(&bad).unwrap_err(), "invalid_params", "{bad}");
    }
    for (path, value) in [
        ("/manifest/id", json!("featherprobe-other")),
        ("/manifest/version", json!("0.2.0")),
        ("/manifest/name", json!("硬件测评")),
        ("/manifest/category", json!("benchmark")),
        ("/manifest/permissions", json!(["network.https"])),
        (
            "/manifest/permissions",
            json!(["network.bulk", "system.read"]),
        ),
        ("/metadata/min_agent_version", json!("0.12.0")),
        ("/metadata/author", json!("unknown")),
        ("/cost", json!({"network_bytes":104857600,"cpu_threads":1})),
        ("/cost/network_bytes", json!(104857601)),
        ("/manifest/cache_ttl_sec", json!(1)),
        ("/manifest/limits/min_interval_sec", json!(599)),
        ("/manifest/limits/memory_mib", json!(33)),
        ("/manifest/limits/timeout_sec", json!(91)),
        ("/manifest/parameters/network_mib/maximum", json!(101)),
        ("/manifest/parameters/targets/choices/1", json!("custom")),
        ("/report/fields/target/choices/1", json!("custom")),
        (
            "/report/fields/reason",
            json!({"label":"reason","type":"string","max_length":64}),
        ),
        ("/report/fields/bytes/maximum", json!(104857601)),
        ("/report/max_rows", json!(15)),
    ] {
        let mut bad = draft();
        *bad.pointer_mut(path).unwrap() = value;
        assert!(Descriptor::new(bad).is_err(), "{path}");
    }
}

#[test]
fn only_pass_selected_valid_operator_hosts() {
    for name in ["speed.example.org", "north-1.example.org", "a.b.co"] {
        assert!(valid_host(name));
    }
    for name in [
        "",
        "localhost",
        "home.arpa",
        "127.0.0.1",
        "0x7f.0.1",
        "[::1]",
        "a.",
        "a.b",
        "a.CN",
        ".a.cn",
        "a..cn",
        "a.cn.",
        "server-1",
        "https://a.cn",
        "a.cn:443",
        "a.cn/x",
        "a.cn?x",
        "x@a.cn",
        "a.cn\n",
        " a.cn",
        "a_c.cn",
        "-a.cn",
        "a-.cn",
        "a.cn\0",
        "域名.cn",
        "a.local",
        "a.internal",
        "a.localhost",
        "a.home.arpa",
        "a.invalid",
        "a.test",
        "a.example",
        "a.onion",
        &format!("{}.cn", "a".repeat(64)),
        &"a.co.".repeat(52),
    ] {
        assert!(!valid_host(name), "{name:?}");
    }
    let mut cmd = Command::new("unused");
    cmd.env_clear();
    configure_with(
        &mut cmd,
        &json!({"targets":["cn_south","cloudflare","cn_north"]}),
        |key| {
            Some(
                match key {
                    "FEATHERPROBE_SPEED_CN_NORTH" => "speed.example.org",
                    "FEATHERPROBE_SPEED_CN_SOUTH" => "invalid:443",
                    _ => panic!("unselected setting {key}"),
                }
                .into(),
            )
        },
    );
    assert_eq!(
        cmd.get_envs().collect::<Vec<_>>(),
        vec![(
            "FEATHERPROBE_SPEED_CN_NORTH".as_ref(),
            Some("speed.example.org".as_ref())
        )]
    );
}

#[test]
fn rates_and_partial_counters_cannot_spend_the_next_sample() {
    let desc = Descriptor::new(draft()).unwrap();
    let (_, params) = desc.arguments(&json!({})).unwrap();
    let check = |r: &Value, p: &Value| desc.report(format!("{r}\n").as_bytes(), p).is_ok();
    let example = parse(include_bytes!(
        "../../../../plugins/regionspeed/report.0.1.0.example.json"
    ))
    .unwrap();
    assert!(check(&example, &params));
    let mut partial = example.clone();
    let row = &mut partial["results"][0];
    row["status"] = json!("partial");
    row["reason"] = json!("transfer_failed");
    row["samples"] = json!(1);
    row["bytes"] = json!(2 * MIB + 1);
    assert!(check(&partial, &params));
    for (path, v) in [
        ("/duration_ms", json!(90_001)),
        ("/results/0/elapsed_ms", json!(90_000)),
        ("/results/0/elapsed_ms", json!(0)),
        ("/results/0/bytes", json!(2 * MIB - 1)),
        ("/results/0/bytes", json!(4 * MIB + 1)),
        ("/results/0/mbps", Value::Null),
        ("/results/0/mbps", json!(0)),
        ("/results/0/ip", json!("unknown")),
        ("/results/0/ip", json!("6")),
        ("/results/0/status", json!("ok")),
        ("/results/0/reason", json!("none")),
        ("/results/0/reason", json!("dns_failed")),
        ("/results/0/target", json!("tokyo")),
        ("/results/1/direction", json!("download")),
        ("/results/1/samples", json!(2)),
        ("/results/1/bytes", json!(5 * MIB - 1)),
    ] {
        let mut bad = partial.clone();
        *bad.pointer_mut(path).unwrap() = v;
        assert!(!check(&bad, &params), "{path}");
    }
    let mut failed = partial;
    let r = &mut failed["results"][0];
    r["status"] = json!("failed");
    r["samples"] = json!(0);
    r["bytes"] = json!(2 * MIB);
    r["mbps"] = Value::Null;
    assert!(check(&failed, &params));
    failed["results"][0]["bytes"] = json!(2 * MIB + 1);
    assert!(!check(&failed, &params));
    assert!(!check(
        &example,
        &json!({"targets":["cloudflare"],"direction":"both","ip":"6","network_mib":10})
    ));
}

#[test]
fn complete_cartesian_order_and_remainder_limits() {
    let desc = Descriptor::new(draft()).unwrap();
    let (_, params) = desc
        .arguments(&json!({"targets":TARGETS,"network_mib":15}))
        .unwrap();
    let mut report = parse(include_bytes!(
        "../../../../plugins/regionspeed/report.0.1.0.example.json"
    ))
    .unwrap();
    let mut rows = Vec::new();
    for target in TARGETS {
        for direction in ["download", "upload"] {
            rows.push(
                json!({"target":target,"direction":direction,"status":"failed",
                "reason":if target.starts_with("cn_") {"unavailable"} else {"dns_failed"},
                "ip":"unknown","samples":0,"bytes":0,"elapsed_ms":0,"mbps":null}),
            );
        }
    }
    assert!(valid_rows(&rows, &params, 0));
    rows[0]["reason"] = json!("unavailable");
    assert!(!valid_rows(&rows, &params, 0));
    rows[0]["reason"] = json!("dns_failed");
    rows.swap(0, 1);
    assert!(!valid_rows(&rows, &params, 0));
    rows.swap(0, 1);
    rows[0] = json!({"target":"cloudflare","direction":"download","ip":"4","samples":1,
        "bytes":2*MIB,"mbps":10,"elapsed_ms":500,"status":"ok","reason":"none"});
    rows[1]["ip"] = json!("4");
    rows[1]["reason"] = json!("timeout");
    assert!(!valid_rows(&rows, &params, 500)); // 15 MiB / 14 rows leaves 1 MiB unused.
    rows[0]["bytes"] = json!(MIB);
    assert!(!valid_rows(&rows, &params, 499));
    report["results"] = json!(rows);
    assert!(desc
        .report(format!("{report}\n").as_bytes(), &params)
        .is_ok());
    let (_, single) = desc
        .arguments(&json!({"direction":"download","network_mib":100}))
        .unwrap();
    rows[0]["samples"] = json!(13);
    rows[0]["bytes"] = json!(100 * MIB);
    assert!(valid_rows(&rows[..1], &single, 500));
    rows[0]["samples"] = json!(12);
    assert!(!valid_rows(&rows[..1], &single, 500));
}

#[test]
fn manual_only_and_no_privilege_on_plain_websocket() {
    let mut node = Runner::new("ws://panel.example/ws/agent");
    let mut guard = Guard::default();
    let mut req = json!({"type":"plugin_run","protocol_version":1,"plugin":ID,"version":VERSION,
        "run_id":"ab335da9-fce1-41de-8721-fef3d32b8748","params":{},"timeout_sec":90,
        "descriptor_sha256":"0".repeat(64)});
    assert_eq!(
        node.handle(&req, &mut guard).unwrap()["code"],
        "policy_denied"
    );
    node.benchmark = true;
    assert_eq!(
        node.handle(&req, &mut guard).unwrap()["code"],
        "confirmation_required"
    );
    req["benchmark"] = json!({});
    req["trigger"] = json!("schedule");
    assert_eq!(
        node.handle(&req, &mut guard).unwrap()["code"],
        "invalid_params"
    );
    assert!(node.active.is_none());
}

// This opt-in fixture uses only the disposable guest's /run and loopback.
// Install the test-signed release before booting. Point DNS at 127.0.0.1,
// map north.example.org to 127.0.0.1 and leave the east setting invalid.
#[test]
#[ignore = "requires signed RegionSpeed in a disposable Linux guest without network interfaces"]
fn signed_region_speed_in_offline_vm() {
    use std::fs;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    const MARKER: &str = "/run/featherprobe-regionspeed";
    assert_eq!(
        std::env::var("FEATHERPROBE_OFFLINE_TEST").as_deref(),
        Ok("regionspeed")
    );
    assert_eq!(
        fs::read_dir("/sys/class/net")
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect::<Vec<_>>(),
        ["lo"]
    );
    assert!(fs::read_to_string("/etc/resolv.conf")
        .unwrap()
        .starts_with("nameserver 127.0.0.1\n"));
    let _dns = std::net::UdpSocket::bind("127.0.0.1:53").unwrap();
    let mut runner = Runner::new("wss://panel.example/ws/agent");
    let mut guard = Guard::default();
    let mut hello = json!({});
    runner.advertise(&mut hello);
    assert!(hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s == "plugin_benchmark_v1"));
    let entry = hello["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == ID)
        .unwrap();
    assert_eq!(entry["enabled"], true);
    assert_eq!(entry["version"], VERSION);
    let mut req = json!({
        "type":"plugin_run","protocol_version":1,"plugin":ID,"version":VERSION,"timeout_sec":90,
        "run_id":"ab335da9-fce1-41de-8721-fef3d32b8748","descriptor_sha256":entry["descriptor_sha256"],
        "params":{"targets":["cloudflare","cn_north","cn_east"],"ip":"4","direction":"both","network_mib":10},
        "benchmark":{"cpu_threads":1,"temporary_bytes":0,"network_bytes":10*MIB,"confirmed":true,
            "expires_at":SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()+60}
    });
    for (path, value, code) in [
        (
            "/descriptor_sha256",
            json!("0".repeat(64)),
            "verification_failed",
        ),
        (
            "/benchmark/network_bytes",
            json!(9 * MIB),
            "confirmation_required",
        ),
        ("/benchmark/expires_at", json!(0), "confirmation_expired"),
        ("/params/targets", json!(["example.org"]), "invalid_params"),
        ("/params/targets", json!(TARGETS), "invalid_params"),
        ("/timeout_sec", json!(91), "invalid_params"),
    ] {
        let mut bad = req.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert_eq!(
            runner
                .handle_wire(bad.to_string().as_bytes(), &mut guard)
                .unwrap()["code"],
            code,
            "{path}"
        );
    }
    assert!(!std::path::Path::new(MARKER).exists());
    let reply = runner
        .handle_wire(req.to_string().as_bytes(), &mut guard)
        .unwrap();
    assert_eq!(reply["type"], "plugin_started", "{reply}");
    let pid = runner.active.as_ref().unwrap().child.id();
    let status = fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
    for field in [
        "Uid:\t65534\t65534",
        "Gid:\t65534\t65534",
        "NoNewPrivs:\t1",
        "Seccomp:\t2",
        "Threads:\t1\n",
    ] {
        assert!(status.contains(field), "{field}");
    }
    let limits = fs::read_to_string(format!("/proc/{pid}/limits")).unwrap();
    assert!(limits
        .lines()
        .any(|l| l.starts_with("Max address space") && l.matches("33554432").count() == 2));
    assert!(limits
        .lines()
        .any(|l| l.starts_with("Max file size")
            && l.split_whitespace().skip(3).take(2).eq(["0", "0"])));
    let reply = loop {
        if let Some(reply) = runner.poll() {
            if reply["type"] != "plugins_updated" {
                break reply;
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(reply["type"], "plugin_result", "{reply}");
    let rows = reply["report"]["results"].as_array().unwrap();
    assert_eq!(rows.len(), 6);
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(
            row["reason"],
            ["dns_failed", "no_public_address", "unavailable"][i / 2]
        );
        assert_eq!(row["bytes"], 0);
        assert_eq!(row["ip"], "unknown");
    }
    assert!(!reply.to_string().contains("example.org"));
    assert!(runner.handle(&req, &mut guard).is_none());
    req["run_id"] = json!("ab335da9-fce1-41de-8721-fef3d32b8749");
    assert_eq!(
        runner.handle(&req, &mut guard).unwrap()["code"],
        "rate_limited"
    );
    let mut fresh = Runner::new("wss://panel.example/ws/agent");
    assert_eq!(
        fresh.handle(&req, &mut Guard::default()).unwrap()["code"],
        "rate_limited"
    );
    assert!(std::path::Path::new(MARKER).is_dir());
    assert!(!std::path::Path::new("/var/lib/featherprobe-benchmark").exists());
    println!("REGIONSPEED_REPORT {}", reply["report"]);
}

fn pool_draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/regionspeed/plugin.json"
    ))
    .unwrap();
    doc["manifest"]["artifacts"] = json!({"linux-aarch64":{},"linux-x86_64":{}});
    doc
}

#[test]
fn only_the_reviewed_pool_declares_an_interval_exception() {
    let pool = Descriptor::new(pool_draft()).unwrap();
    assert_eq!(pool.limit("community_min_interval_sec"), 0);
    assert_eq!(pool.limit("min_interval_sec"), 600);
    assert!(Descriptor::new(draft()).unwrap().allows_update(&pool));
    let mut missing = pool_draft();
    missing["manifest"]["limits"]
        .as_object_mut()
        .unwrap()
        .remove("community_min_interval_sec");
    assert!(Descriptor::new(missing).is_err());
    for (key, value) in [
        ("community_min_interval_sec", json!(1)),
        ("community_min_interval_sec", json!(0.0)),
        ("community_min_interval_sec", json!(null)),
        ("min_interval_sec", json!(0)),
        ("extra", json!(0)),
    ] {
        let mut bad = pool_draft();
        bad["manifest"]["limits"][key] = value;
        assert!(Descriptor::new(bad).is_err(), "{key}");
    }
    for mut other in [
        draft(),
        parse(include_bytes!("../../../../plugins/load/plugin.json")).unwrap(),
    ] {
        other["manifest"]["artifacts"] = json!({"linux-aarch64":{},"linux-x86_64":{}});
        assert!(Descriptor::new(other.clone()).is_ok());
        other["manifest"]["limits"]["community_min_interval_sec"] = json!(0);
        assert!(Descriptor::new(other).is_err());
    }
}

#[test]
fn pool_is_exclusive_and_download_only() {
    let mut doc = pool_draft();
    let desc = Descriptor::new(doc.clone()).unwrap();
    doc["manifest"]["version"] = json!(VERSION);
    assert!(Descriptor::new(doc).is_err());
    let params =
        json!({"targets":["community_hk"],"direction":"download","ip":"auto","network_mib":10});
    assert!(Descriptor::new(draft())
        .unwrap()
        .arguments(&params)
        .is_err());
    assert_eq!(desc.arguments(&params).unwrap().1, params);
    let job = json!({"plugin":ID,"version":POOL_VERSION});
    assert!(community_download(&job, &params));
    assert!(!community_download(
        &json!({"plugin":ID,"version":VERSION}),
        &params
    ));
    assert!(!community_download(
        &json!({"plugin":"other","version":POOL_VERSION}),
        &params
    ));
    assert!(!community_download(
        &job,
        &desc.arguments(&json!({"direction":"download"})).unwrap().1
    ));
    for bad in [
        json!({"targets":["community_us","community_fi"],"direction":"download","ip":"4"}),
        json!({"targets":["community_unknown"],"direction":"download","ip":"4"}),
        json!({"targets":["community_hk"]}),
        json!({"targets":["community_hk","community_sg"],"direction":"download"}),
        json!({"targets":["tokyo","community_hk"],"direction":"download"}),
        json!({"targets":["community_la"],"direction":"upload"}),
        json!({"targets":["community_tokyo"],"direction":"download","ip":"6"}),
    ] {
        assert!(!community_download(&job, &bad));
        assert!(desc.arguments(&bad).is_err());
    }
    let report = parse(include_bytes!(
        "../../../../plugins/regionspeed/report.community.example.json"
    ))
    .unwrap();
    let mut rows = report["results"].as_array().unwrap().clone();
    assert!(valid_rows(&rows, &params, 585));
    let legacy = Descriptor::new(draft()).unwrap();
    for target in ["community_uk", "community_us", "community_fi"] {
        let mut selected = params.clone();
        selected["targets"] = json!([target]);
        let mut result = rows.clone();
        result[0]["target"] = json!(target);
        for ip in ["auto", "4"] {
            selected["ip"] = json!(ip);
            assert_eq!(desc.arguments(&selected).unwrap().1, selected);
            assert!(community_download(&job, &selected));
            assert!(legacy.arguments(&selected).is_err());
            assert!(valid_rows(&result, &selected, 585));
            assert!(!valid_rows(&result, &params, 585));
        }
        for (key, value) in [("direction", "upload"), ("ip", "6")] {
            let mut bad = selected.clone();
            bad[key] = json!(value);
            assert!(!community_download(&job, &bad));
            assert!(desc.arguments(&bad).is_err());
        }
    }
    rows[0]["ip"] = json!("6");
    assert!(!valid_rows(&rows, &params, 585));
    let busy = parse(include_bytes!(
        "../../../../plugins/regionspeed/report.community.busy.example.json"
    ))
    .unwrap();
    let mut rows = busy["results"].as_array().unwrap().clone();
    assert!(valid_rows(&rows, &params, 90000));
    rows[0]["ip"] = json!("4");
    assert!(!valid_rows(&rows, &params, 90000));
    rows[0]["reason"] = json!("ticket_rejected");
    assert!(valid_rows(&rows, &params, 90000));
    rows[0]["target"] = json!("tokyo");
    assert!(!valid_rows(
        &rows,
        &json!({"targets":["tokyo"],"direction":"download","ip":"auto","network_mib":10}),
        90000
    ));
}
