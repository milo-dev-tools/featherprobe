use super::*;
use crate::plugins::{descriptor::parse, restrict, Guard, Runner};

fn draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/tcproute/plugin.draft.json"
    ))
    .unwrap();
    doc["manifest"]["artifacts"] = json!({"linux-aarch64":{},"linux-x86_64":{}});
    doc
}

#[test]
fn fixed_profile_has_no_network_in_child() {
    let desc = Descriptor::new(draft()).unwrap();
    assert!(matches!(desc.network(), Network::None));
    let (_, params) = desc.arguments(&json!({})).unwrap();
    let plan = Plan::parse(&params).unwrap();
    assert_eq!(plan.0.len(), 3);
    assert_eq!(plan.0[0].host, "bj-ct-v4.ip.zstaticcdn.com.");
    assert_eq!(plan.0[1].id, "bj_cu");
    let rows = desc
        .report(
            include_bytes!("../../../../plugins/tcproute/report.example.json"),
            &params,
        )
        .unwrap();
    assert!(rows["results"].as_array().unwrap().len() > 5);
    for (path, value) in [
        ("/manifest/id", json!("featherprobe-test")),
        ("/manifest/version", json!("0.1.1")),
        ("/manifest/name", json!("Other")),
        ("/manifest/permissions", json!(["network.tcp_connect"])),
        (
            "/manifest/permissions",
            json!(["network.icmp", "network.tcp_route"]),
        ),
        ("/manifest/parameters/rounds/maximum", json!(4)),
        ("/manifest/parameters/region/choices/1", json!("host")),
        ("/manifest/limits/min_interval_sec", json!(119)),
        ("/manifest/limits/timeout_sec", json!(76)),
        ("/metadata/author", json!("other")),
        ("/metadata/min_agent_version", json!("0.12.0")),
    ] {
        let mut altered = draft();
        *altered.pointer_mut(path).unwrap() = value;
        assert!(
            matches!(Descriptor::new(altered), Err("policy_denied")),
            "{path}"
        );
    }
    for (key, value) in [
        ("region", json!("foo")),
        ("ip", json!("auto")),
        ("carriers", json!(["ct", "ct"])),
        ("carriers", json!([])),
        ("carriers", json!(["test"])),
        ("rounds", json!(4)),
        ("max_hops", json!(26)),
        ("timeout_ms", json!(900)),
        ("host", json!("example")),
        ("port", json!(443)),
        ("address", json!("10.0.0.1")),
    ] {
        let mut bad = params.clone();
        bad[key] = value;
        assert!(matches!(Plan::parse(&bad), Err("invalid_params")), "{key}");
        assert!(
            matches!(desc.arguments(&bad), Err("invalid_params")),
            "{key}"
        );
    }
}

#[test]
fn public_only_and_fixed_port() {
    for addr in [
        "127.0.0.1",
        "10.0.0.1",
        "169.254.1.1",
        "192.0.2.1",
        "192.168.1.1",
        "224.0.0.1",
        "0.0.0.0",
        "100.64.0.1",
        "172.31.0.1",
        "198.18.0.1",
        "::1",
        "::ffff:1.1.1.1",
        "2001:db8::1",
        "2002::1",
        "fe80::1",
        "fc00::1",
        "64:ff9b::1",
        "ff02::1",
        "3fff::2",
    ] {
        let ip: IpAddr = addr.parse().unwrap();
        let a = SocketAddr::new(ip, 80);
        assert_eq!(
            select([a].into_iter(), if ip.is_ipv4() { "4" } else { "6" }),
            Err("no_public_address"),
            "{addr}"
        );
    }
    let good: SocketAddr = "93.184.216.34:443".parse().unwrap();
    assert_eq!(select([good].into_iter(), "6"), Err("dns_failed"));
    assert_eq!(
        select([good].into_iter(), "4"),
        Ok(SocketAddr::new(good.ip(), 80))
    );
}

#[test]
fn output_cannot_change_input_observations() {
    let r = Row {
        target: "gd_ct".into(),
        ip: "6",
        hop: 1,
        round: 2,
        status: "hop",
        address: Some("fd00::1".parse().unwrap()),
        rtt_ms: Some(12.34),
    };
    let mut row = json!(r);
    row["asn"] = Value::Null;
    row["country"] = Value::Null;
    row["line"] = json!("unknown");
    assert!(r.matches(&row));
    for (key, value) in [
        ("target", json!("bj_ct")),
        ("ip", json!("4")),
        ("round", json!(1)),
        ("hop", json!(2)),
        ("address", json!("fd00::2")),
        ("rtt_ms", json!(42.3)),
        ("status", json!("reached")),
        ("note", json!("extra")),
    ] {
        let mut edited = row.clone();
        edited[key] = value;
        assert!(!r.matches(&edited), "{key}");
    }
}

#[test]
fn cancellation_stops_before_resolution() {
    let params = Descriptor::new(draft())
        .unwrap()
        .arguments(&json!({"rounds":3}))
        .unwrap()
        .1;
    let plan = Plan::parse(&params).unwrap();
    let stop = Mutex::new(true);
    let rows = plan.0[0].run(Instant::now() + Duration::from_secs(30), &stop);
    assert_eq!(rows.len(), 3);
    assert!(rows
        .iter()
        .enumerate()
        .all(|(i, r)| r.round as usize == i + 1
            && r.hop == 1
            && r.status == "deadline"
            && r.address.is_none()));
}

// Test-only source copy pinned to an ephemeral descriptor. One isolated veth
// router, one closed peer, one local listener and one disallowed DNS answer.
// Never run this on a networked machine.
#[test]
#[ignore = "disposable offline VM with signed tcproute fixture and private dual-stack topology"]
fn signed_tcproute_in_offline_vm() {
    let mode = std::env::var("FP_OFFLINE_TCP_ROUTE").unwrap();
    assert!(matches!(
        mode.as_str(),
        "off" | "denied" | "unapproved" | "no_listener" | "dual"
    ));
    let mut names = std::fs::read_dir("/sys/class/net")
        .unwrap()
        .map(|f| f.unwrap().file_name())
        .collect::<Vec<_>>();
    names.sort();
    assert_eq!(names, ["lo", "probe0"]);
    assert!(!std::fs::read_to_string("/proc/net/route")
        .unwrap()
        .lines()
        .skip(1)
        .any(|r| r.split_whitespace().nth(1) == Some("00000000")));
    let mut node = Runner::new("wss://panel.example/ws/agent");
    let mut hello = Value::Null;
    node.advertise(&mut hello);
    let pkg = hello["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == ID)
        .unwrap();
    let request = |id: &str, ip: &str| {
        json!({"type":"plugin_run","protocol_version":1,"plugin":ID,
        "version":pkg["version"],"descriptor_sha256":pkg["descriptor_sha256"],
        "timeout_sec":75,"run_id":id,"params":{"ip":ip,"rounds":2,"max_hops":3,"timeout_ms":400}})
    };
    let mut guard = Guard::default();
    let req = request("offline-tcp-route-01", "4");
    let mut forged = req.clone();
    forged["descriptor_sha256"] = json!("a".repeat(64));
    assert_eq!(
        node.handle(&forged, &mut guard).unwrap()["code"],
        "verification_failed"
    );
    if mode == "off" || mode == "denied" || mode == "unapproved" {
        assert_eq!(
            node.handle(&req, &mut guard).unwrap()["code"],
            if mode == "off" {
                "tcp_route_disabled"
            } else {
                "policy_denied"
            }
        );
        return;
    }
    let v4 = std::net::TcpListener::bind("93.184.216.34:80").unwrap();
    let _v6 = std::net::TcpListener::bind("[2001:4860:4860::8888]:80").unwrap();
    if mode == "no_listener" {
        assert_eq!(
            unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) },
            0
        );
        restrict::Filter::block_socket_for_test().apply().unwrap();
    }
    for (id, ip) in [("offline-tcp-route-04", "4"), ("offline-tcp-route-06", "6")] {
        let req = request(id, ip);
        let mut guard = Guard::default();
        let reply = node.handle(&req, &mut guard).unwrap();
        assert_eq!(reply["type"], "plugin_started", "{reply}");
        let job = node.active.as_ref().unwrap();
        assert!(job.tcp_route.is_some() && job.broker.is_none());
        let status = std::fs::read_to_string(format!("/proc/{}/status", job.child.id())).unwrap();
        for (label, expected) in [
            ("Uid:", "65534"),
            ("Gid:", "65534"),
            ("CapEff:", "0000000000000000"),
            ("NoNewPrivs:", "1"),
            ("Seccomp:", "2"),
        ] {
            assert!(
                status
                    .lines()
                    .any(|l| l.starts_with(label) && l.split_whitespace().nth(1) == Some(expected)),
                "{status}"
            );
        }
        let end = Instant::now() + Duration::from_secs(12);
        let reply = loop {
            assert!(Instant::now() < end);
            if let Some(v) = node.poll() {
                if v["type"] != "plugins_updated" {
                    break v;
                }
            }
            thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(reply["type"], "plugin_result", "{reply}");
        println!("offline {ip} {}", reply["report"]);
        let rows = reply["report"]["results"].as_array().unwrap();
        let statuses = rows
            .iter()
            .map(|row| row["status"].as_str().unwrap())
            .collect::<Vec<_>>();
        if mode == "no_listener" {
            assert_eq!(
                statuses,
                [
                    "no_listener",
                    "no_listener",
                    "no_listener",
                    "no_listener",
                    "no_public_address",
                    "no_public_address"
                ]
            );
        } else {
            assert_eq!(
                statuses,
                [
                    "hop",
                    "refused",
                    "hop",
                    "refused",
                    "reached",
                    "reached",
                    "no_public_address",
                    "no_public_address"
                ]
            );
            assert_eq!(
                rows[0]["address"],
                if ip == "4" {
                    "192.0.2.1"
                } else {
                    "2001:db8:1::1"
                }
            );
        }
        assert_eq!(
            node.handle(&request(&format!("{id}-new"), ip), &mut guard)
                .unwrap()["code"],
            "rate_limited"
        );
    }
    // Count actual TCP connections from the previous two rounds. The blocked
    // listener case must have sent none, not simply hidden their results.
    v4.set_nonblocking(true).unwrap();
    let mut count = 0;
    while v4.accept().is_ok() {
        count += 1;
    }
    if mode == "no_listener" {
        assert_eq!(count, 0);
        return;
    }
    assert_eq!(count, 2);
    let id = "offline-tcp-route-cancel";
    let mut req = request(id, "4");
    req["params"]["carriers"] = json!(["cu"]);
    req["params"]["rounds"] = json!(3);
    assert_eq!(
        node.handle(&req, &mut Guard::default()).unwrap()["type"],
        "plugin_started"
    );
    let end = Instant::now() + Duration::from_secs(2);
    while v4.accept().is_err() {
        assert!(Instant::now() < end);
        thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(
        node.handle(
            &json!({"type":"plugin_cancel","protocol_version":1,"run_id":id}),
            &mut guard
        )
        .unwrap()["code"],
        "cancelled"
    );
    assert!(node.active.is_none());
    thread::sleep(Duration::from_millis(180));
    assert_eq!(ACTIVE.load(Ordering::Acquire), 0);
    assert_eq!(v4.accept().unwrap_err().kind(), io::ErrorKind::WouldBlock);
}
