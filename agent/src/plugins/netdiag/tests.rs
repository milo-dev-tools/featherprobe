use super::*;
use crate::plugins::{
    descriptor::parse,
    restrict::{Filter, Network},
    Descriptor,
};

fn draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/netdiag/plugin.draft.json"
    ))
    .unwrap();
    doc["manifest"]["artifacts"] = json!({"linux-x86_64":{},"linux-aarch64":{}});
    doc
}

#[test]
fn stun_is_exclusive_to_the_audited_profile() {
    let desc = Descriptor::new(draft()).unwrap();
    let (argv, defaults) = desc.arguments(&json!({})).unwrap();
    assert_eq!(defaults, json!({"checks":["local"],"ip":"both"}));
    assert!(argv.windows(2).any(|p| p == ["--checks", "local"]));
    assert!(matches!(desc.network(), Network::None));
    for params in [
        json!({"checks":[]}),
        json!({"checks":["bgp","bgp"]}),
        json!({"checks":["stun"]}),
        json!({"checks":["local,bgp"]}),
        json!({"checks":["nat"],"ip":"auto"}),
        json!({"peer":"example.org"}),
        json!({"url":"https://example.org"}),
        json!({"port":3478}),
        json!({"ip":"127.0.0.1"}),
        json!({"path":"/proc/version"}),
    ] {
        assert_eq!(
            desc.arguments(&params).unwrap_err(),
            "invalid_params",
            "{params}"
        );
    }
    for (path, value) in [
        ("/manifest/id", json!("featherprobe-other")),
        ("/manifest/version", json!("0.2.0")),
        ("/manifest/name", json!("other")),
        ("/manifest/category", json!("system")),
        ("/metadata/min_agent_version", json!("0.12.0")),
        ("/metadata/author", json!("other")),
        (
            "/manifest/permissions",
            json!(["system.read", "network.https"]),
        ),
        ("/manifest/permissions", json!(["network.stun"])),
        ("/manifest/permissions/0", json!("network.icmp")),
        ("/manifest/limits/timeout_sec", json!(61)),
        ("/manifest/limits/memory_mib", json!(33)),
        ("/manifest/limits/min_interval_sec", json!(119)),
        ("/manifest/cache_ttl_sec", json!(240)),
        ("/manifest/parameters/checks/default", json!(["nat"])),
        ("/manifest/parameters/checks/choices/0", json!("remote")),
        ("/report/fields/value/max_length", json!(129)),
        (
            "/report/fields/reason",
            json!({"type":"string","label":"reason","max_length":16}),
        ),
        ("/report/fields/source/choices/0", json!("other")),
        ("/report/max_rows", json!(14)),
    ] {
        let mut changed = draft();
        *changed.pointer_mut(path).unwrap() = value;
        assert!(Descriptor::new(changed).is_err(), "{path}");
    }
    let mut ordinary = draft();
    ordinary["manifest"]["id"] = json!("featherprobe-other");
    ordinary["manifest"]["permissions"] = json!(["network.stun"]);
    assert!(Descriptor::new(ordinary).is_err());
    let mut cost = draft();
    cost["cost"] = json!({"network_bytes":1});
    assert!(Descriptor::new(cost).is_err());
}

#[test]
fn local_checks_cannot_create_sockets() {
    for (params, online) in [
        (json!({}), false),
        (json!({"checks":["local"],"ip":"6"}), false),
        (json!({"checks":["bgp"]}), true),
        (json!({"checks":["nat"]}), true),
        (json!({"checks":["nat","local","bgp"]}), true),
    ] {
        let desc = Descriptor::new(draft()).unwrap();
        let (_, params) = desc.arguments(&params).unwrap();
        let network = desc.network_for(&params);
        assert_eq!(matches!(network, Network::Https), online);
        // Apply only to this short-lived thread. Never connect to a peer.
        std::thread::spawn(move || {
            assert_eq!(
                unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) },
                0
            );
            Filter::new(network).apply().unwrap();
            for (kind, proto, allowed) in [
                (libc::SOCK_STREAM, libc::IPPROTO_TCP, online),
                (libc::SOCK_DGRAM, libc::IPPROTO_UDP, online),
                (libc::SOCK_DGRAM, libc::IPPROTO_ICMP, false),
                (libc::SOCK_RAW, libc::IPPROTO_ICMP, false),
            ] {
                let fd = unsafe { libc::socket(libc::AF_INET, kind | libc::SOCK_CLOEXEC, proto) };
                if allowed {
                    assert!(fd >= 0);
                    assert_eq!(unsafe { libc::close(fd) }, 0);
                } else {
                    assert_eq!(fd, -1);
                    assert_eq!(
                        std::io::Error::last_os_error().raw_os_error(),
                        Some(libc::EPERM)
                    );
                }
            }
        })
        .join()
        .unwrap();
    }
}

#[test]
fn local_report_only_contains_linux_setting_tokens() {
    let desc = Descriptor::new(draft()).unwrap();
    let (_, params) = desc.arguments(&json!({})).unwrap();
    let example = parse(include_bytes!(
        "../../../../plugins/netdiag/report.example.json"
    ))
    .unwrap();
    let check = |v: &Value| desc.report(format!("{v}\n").as_bytes(), &params).is_ok();
    assert!(check(&example));
    for (path, value) in [
        ("/duration_ms", json!(60001)),
        ("/results/0/value", json!("127.0.0.1")),
        ("/results/1/value", json!("cubic\nsecret")),
        ("/results/2/value", json!("https://example.org/")),
        ("/results/2/value", json!("fq cubic")),
        ("/results/1/value", json!("")),
        ("/results/0/value", Value::Null),
        ("/results/0/source", json!("stun")),
        ("/results/0/translation", json!("unchanged")),
        ("/results/0/mapping", json!("stable")),
        ("/results/1/asn", json!(123)),
        ("/results/1/samples", json!(1)),
        ("/results/1/ip", json!("4")),
    ] {
        let mut bad = example.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert!(!check(&bad), "{path}");
    }
    let mut bad = example;
    bad["results"].as_array_mut().unwrap().swap(1, 2);
    assert!(!check(&bad));
    bad["results"].as_array_mut().unwrap().remove(1);
    assert!(!check(&bad));
}

fn bgp_rows() -> Vec<Value> {
    [(13335, 10), (3356, 4), (1299, 3), (2914, 3)]
        .into_iter()
        .enumerate()
        .map(|(rank, (asn, samples))| {
            json!({"kind":if rank==0{"bgp"}else{"neighbor"},"ip":"4","rank":rank,"source":"ripe",
            "status":"ok","reason":"none","asn":asn,"samples":samples,"value":null,
            "translation":null,"mapping":null})
        })
        .collect()
}

#[test]
fn bgp_neighbors_require_a_single_public_origin_and_ordered_votes() {
    let params = json!({"ip":"4","checks":["bgp"]});
    let rows = bgp_rows();
    let valid = |r: &[Value]| valid_rows(r, &params);
    assert!(valid(&rows));
    assert!(valid(&rows[..2]));
    assert!(!valid(&rows[..1]));
    for (idx, key, value) in [
        (0, "asn", json!(23456)),
        (1, "asn", json!(64496)),
        (2, "asn", json!(65536)),
        (3, "asn", json!(131071)),
        (3, "asn", json!(4200000000_u64)),
        (1, "asn", json!(13335)),
        (3, "asn", json!(3356)),
        (3, "asn", json!(100)),
        (2, "rank", json!(3)),
        (2, "ip", json!("6")),
        (0, "samples", json!(9)),
        (3, "samples", json!(0)),
        (0, "source", json!("ipify")),
        (0, "value", json!("public")),
        (2, "samples", json!(5)),
        (1, "translation", json!("unknown")),
    ] {
        let mut bad = rows.clone();
        bad[idx][key] = value;
        assert!(!valid(&bad), "{idx} {key}");
    }
    let mut no_neighbor = rows.clone();
    no_neighbor[0]["status"] = json!("partial");
    no_neighbor[0]["reason"] = json!("no_neighbor");
    assert!(valid(&no_neighbor[..1]));
    assert!(!valid(&no_neighbor));
    let mut unavailable = no_neighbor[0].clone();
    unavailable["status"] = json!("unavailable");
    unavailable["asn"] = Value::Null;
    unavailable["samples"] = json!(0);
    unavailable["reason"] = json!("multiple_origins");
    assert!(valid(std::slice::from_ref(&unavailable)));
    unavailable["source"] = json!("ipify");
    assert!(!valid(std::slice::from_ref(&unavailable)));
    unavailable["reason"] = json!("dns_failed");
    assert!(valid(&[unavailable]));
}

#[test]
fn only_comparable_stun_replies_can_describe_a_mapping() {
    let row = json!({"kind":"nat","ip":"6","rank":0,"source":"stun","status":"ok","reason":"none",
        "asn":null,"samples":2,"value":null,"translation":"unchanged","mapping":"stable"});
    let params = json!({"checks":["nat"],"ip":"6"});
    let valid = |r: &Value| valid_rows(std::slice::from_ref(r), &params);
    assert!(valid(&row));
    for (key, value) in [
        ("mapping", json!("changed")),
        ("mapping", json!("unknown")),
        ("translation", json!("unknown")),
        ("samples", json!(1)),
        ("source", json!("google")),
        ("asn", json!(13335)),
        ("value", json!("127.0.0.1:3478")),
        ("ip", json!("4")),
        ("reason", json!("single_reply")),
    ] {
        let mut bad = row.clone();
        bad[key] = value;
        assert!(!valid(&bad), "{key}");
    }
    let mut changed = row;
    changed["mapping"] = json!("changed");
    changed["translation"] = json!("translated");
    assert!(valid(&changed));
    changed["mapping"] = json!("unknown");
    changed["status"] = json!("partial");
    changed["reason"] = json!("single_reply");
    changed["samples"] = json!(1);
    assert!(!valid(&changed));
    changed["source"] = json!("cloudflare");
    assert!(valid(&changed));
    changed["translation"] = json!("unknown");
    assert!(!valid(&changed));
    changed["source"] = json!("stun");
    changed["reason"] = json!("source_changed");
    changed["samples"] = json!(2);
    assert!(valid(&changed));
    changed["status"] = json!("unavailable");
    changed["reason"] = json!("no_reply");
    changed["samples"] = json!(0);
    assert!(valid(&changed));
    changed["reason"] = json!("tls_error");
    assert!(!valid(&changed));
}

#[test]
fn requested_checks_and_each_address_family_have_exact_coverage() {
    let desc = Descriptor::new(draft()).unwrap();
    let (_, params) = desc
        .arguments(&json!({"checks":["nat","local","bgp"]}))
        .unwrap();
    let mut report = parse(include_bytes!(
        "../../../../plugins/netdiag/report.example.json"
    ))
    .unwrap();
    let rows = report["results"].as_array_mut().unwrap();
    for ip in ["6", "4"] {
        rows.insert(0,json!({"kind":"nat","ip":ip,"rank":0,"source":"stun","status":"unavailable",
            "reason":"no_reply","value":null,"asn":null,"samples":0,"translation":"unknown","mapping":"unknown"}));
    }
    for ip in ["4", "6"] {
        rows.extend(bgp_rows().into_iter().map(|mut r| {
            r["ip"] = json!(ip);
            r
        }));
    }
    assert_eq!(rows.len(), 13);
    let check = |v: &Value| desc.report(format!("{v}\n").as_bytes(), &params).is_ok();
    assert!(check(&report));
    let mut extra = report.clone();
    extra["results"][0]["port"] = json!(3478);
    assert!(!check(&extra));
    report["results"].as_array_mut().unwrap().swap(0, 1);
    assert!(!check(&report));
    report["results"].as_array_mut().unwrap().remove(1);
    assert!(!check(&report));
}
