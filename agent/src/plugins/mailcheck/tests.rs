use super::*;
use crate::plugins::{descriptor::parse, restrict::Network, Descriptor};

fn draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/mailcheck/plugin.draft.json"
    ))
    .unwrap();
    doc["manifest"]["artifacts"] = json!({"linux-x86_64":{},"linux-aarch64":{}});
    doc
}

fn example() -> Value {
    parse(include_bytes!(
        "../../../../plugins/mailcheck/report.example.json"
    ))
    .unwrap()
}

#[test]
fn smtp_is_exclusive_to_the_reviewed_profile() {
    for (path, value) in [
        ("/manifest/id", json!("featherprobe-other")),
        ("/manifest/version", json!("0.2.0")),
        ("/manifest/name", json!("other")),
        ("/manifest/category", json!("system")),
        ("/metadata/author", json!("other")),
        ("/metadata/min_agent_version", json!("0.12.0")),
        ("/manifest/permissions", json!(["network.smtp"])),
        ("/manifest/permissions", json!(["network.https"])),
        (
            "/manifest/permissions",
            json!(["network.smtp", "network.https"]),
        ),
        ("/manifest/permissions/0", json!("network.icmp")),
        ("/manifest/limits/timeout_sec", json!(61)),
        ("/manifest/limits/memory_mib", json!(33)),
        ("/manifest/limits/min_interval_sec", json!(299)),
        ("/manifest/cache_ttl_sec", json!(180)),
        ("/manifest/parameters/checks/default", json!(["dns"])),
        ("/manifest/parameters/checks/choices/0", json!("host")),
        ("/manifest/parameters/ip/default", json!("both")),
        ("/report", json!(true)),
        ("/report/fields/tcp_ms/maximum", json!(60001)),
        (
            "/report/fields/reason",
            json!({"type":"string","label":"reason","max_length":64}),
        ),
        ("/report/fields/source/choices/0", json!("other")),
        ("/report/max_rows", json!(11)),
    ] {
        let mut modified = draft();
        *modified.pointer_mut(path).unwrap() = value;
        assert!(
            matches!(Descriptor::new(modified), Err("policy_denied")),
            "{path}"
        );
    }
    let mut other = draft();
    other["manifest"]["id"] = json!("featherprobe-other");
    other["manifest"]["permissions"] = json!(["network.smtp"]);
    assert!(Descriptor::new(other).is_err());
    let mut cost = draft();
    cost["cost"] = json!({"network_bytes":1});
    assert!(Descriptor::new(cost).is_err());
}

#[test]
fn only_check_selection_and_ip_family_cross_the_boundary() {
    let desc = Descriptor::new(draft()).unwrap();
    let (args, params) = desc.arguments(&json!({})).unwrap();
    assert_eq!(params, json!({"checks":["smtp"],"ip":"4"}));
    assert_eq!(args, ["--json", "--checks", "smtp", "--ip", "4"]);
    assert!(matches!(desc.network_for(&params), Network::Https));
    let (args, params) = desc
        .arguments(&json!({"checks":["reputation","smtp","dns"],"ip":"both"}))
        .unwrap();
    assert_eq!(
        args,
        ["--json", "--checks", "reputation,smtp,dns", "--ip", "both"]
    );
    assert!(matches!(desc.network_for(&params), Network::Https));
    for bad in [
        json!({"checks":[]}),
        json!({"checks":["smtp","smtp"]}),
        json!({"checks":["smtp,dns"]}),
        json!({"checks":["starttls"]}),
        json!({"checks":["smtp","--ip"]}),
        json!({"checks":"smtp"}),
        json!({"ip":"127.0.0.1"}),
        json!({"ip":4}),
        json!({"ip":"auto"}),
        json!({"host":"example.org"}),
        json!({"port":25}),
        json!({"url":"https://example.org"}),
        json!({"command":"EHLO"}),
        json!({"credentials":"secret"}),
    ] {
        assert_eq!(desc.arguments(&bad).unwrap_err(), "invalid_params", "{bad}");
    }
}

#[test]
fn smtp_binds_service_handshake_reply_and_elapsed_time() {
    let desc = Descriptor::new(draft()).unwrap();
    let (_, params) = desc.arguments(&json!({})).unwrap();
    let valid = |r: &Value| desc.report(format!("{r}\n").as_bytes(), &params).is_ok();
    let report = example();
    assert!(valid(&report));
    for (path, value) in [
        ("/duration_ms", json!(60001)),
        ("/duration_ms", json!(93)),
        ("/results/0/reason", json!("tls_error")),
        ("/results/0/code", json!(220)),
        ("/results/0/tcp_ms", json!(0)),
        ("/results/0/tls", json!("failed")),
        ("/results/1/source", json!("office")),
        ("/results/1/tls", Value::Null),
        ("/results/1/tls", json!("failed")),
        ("/results/1/tcp_ms", Value::Null),
        ("/results/1/code", json!(250)),
        ("/results/1/code", json!(451)),
        ("/results/1/ip", json!("6")),
        ("/results/1/ptr", json!("missing")),
        ("/results/2/tls", json!("verified")),
        ("/results/2/abuse", json!("hit")),
        ("/results/2/blocklist", json!("unknown")),
    ] {
        let mut bad = report.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert!(!valid(&bad), "{path}");
    }
    for (tls, code, status, reason) in [
        ("verified", Some(400), "notice", "smtp_temporary"),
        ("verified", Some(499), "notice", "smtp_temporary"),
        ("verified", Some(500), "notice", "smtp_rejected"),
        ("verified", Some(599), "notice", "smtp_rejected"),
        ("verified", None, "partial", "no_greeting"),
        ("verified", None, "partial", "invalid_response"),
        ("failed", None, "partial", "tls_error"),
        ("failed", None, "partial", "timeout"),
    ] {
        let mut good = report.clone();
        good["duration_ms"] = json!(94);
        let row = &mut good["results"][1];
        row["code"] = json!(code);
        row["tls"] = json!(tls);
        row["status"] = json!(status);
        row["reason"] = json!(reason);
        assert!(valid(&good), "{good}");
        good["results"][1]["reason"] = json!("none");
        assert!(!valid(&good));
    }
}

fn lookup_row(check: &str, source: &str, status: &str, reason: &str) -> Value {
    json!({"kind":check,"ip":"4","status":status,"source":source,"reason":reason,
        "tcp_ms":null,"tls":null,"code":null,"ptr":null,"blocklist":null,"abuse":null})
}

#[test]
fn ptr_evidence_matches_the_lookup_stage() {
    let params = json!({"checks":["dns"],"ip":"4"});
    let valid = |r: &Value| valid_rows(std::slice::from_ref(r), &params, 10);
    for (ptr, status, reason) in [
        (Some("confirmed"), "ok", "none"),
        (Some("missing"), "notice", "no_ptr"),
        (Some("mismatch"), "notice", "forward_mismatch"),
        (Some("unverified"), "partial", "multiple_ptr"),
        (Some("unverified"), "partial", "dns_error"),
        (Some("unverified"), "partial", "deadline"),
        (None, "unavailable", "dns_error"),
        (None, "unavailable", "http_error"),
    ] {
        let mut row = lookup_row("dns", "google", status, reason);
        row["ptr"] = json!(ptr);
        assert!(valid(&row));
        for (key, value) in [
            ("source", json!("ipto")),
            ("reason", json!("address_mismatch")),
            ("tcp_ms", json!(0)),
            ("tls", json!("failed")),
            ("code", json!(220)),
            ("abuse", json!("clear")),
            ("blocklist", json!("hit")),
        ] {
            let mut bad = row.clone();
            bad[key] = value;
            assert!(!valid(&bad), "{key}");
        }
    }
}

#[test]
fn reputation_requires_both_signals_and_never_clears_ipv6() {
    for (a, b, status, reason) in [
        ("clear", "clear", "ok", "none"),
        ("unknown", "clear", "partial", "incomplete"),
        ("unknown", "unknown", "partial", "incomplete"),
        ("hit", "unknown", "notice", "flagged"),
        ("unknown", "hit", "notice", "flagged"),
        ("clear", "hit", "notice", "flagged"),
    ] {
        let mut row = lookup_row("reputation", "ipto", status, reason);
        row["blocklist"] = json!(a);
        row["abuse"] = json!(b);
        assert!(reputation(&row));
        row["ip"] = json!("6");
        assert_eq!(reputation(&row), a != "clear" && b != "clear");
        row["ip"] = json!("4");
        row["abuse"] = Value::Null;
        assert!(!reputation(&row));
    }
    let mut failed = lookup_row("reputation", "ipto", "unavailable", "address_mismatch");
    assert!(reputation(&failed));
    failed["blocklist"] = json!("unknown");
    assert!(!reputation(&failed));
}

#[test]
fn dual_stack_enforces_selection_order_and_per_family_shared_egress() {
    let desc = Descriptor::new(draft()).unwrap();
    let (_, params) = desc
        .arguments(&json!({"checks":["reputation","smtp","dns"],"ip":"both"}))
        .unwrap();
    let valid = |r: &Value| desc.report(format!("{r}\n").as_bytes(), &params).is_ok();
    let mut report = example();
    let mut rows = Vec::new();
    for check in ["reputation", "smtp", "dns"] {
        for ip in ["4", "6"] {
            if check == "smtp" {
                for mut row in report["results"].as_array().unwrap().iter().cloned() {
                    row["ip"] = json!(ip);
                    rows.push(row);
                }
            } else {
                let mut row = lookup_row(
                    check,
                    "ipify",
                    "unavailable",
                    if ip == "4" { "timeout" } else { "rate_limited" },
                );
                row["ip"] = json!(ip);
                rows.push(row);
            }
        }
    }
    report["results"] = json!(rows);
    assert!(valid(&report));
    for (idx, key, value) in [
        (0, "reason", json!("deadline")),
        (1, "source", json!("ipto")),
        (8, "source", json!("google")),
        (9, "reason", json!("dns_failed")),
        (9, "reason", json!("dns_error")),
        (8, "ptr", json!("unverified")),
        (0, "blocklist", json!("unknown")),
        (2, "host", json!("private.invalid")),
    ] {
        let mut bad = report.clone();
        bad["results"][idx][key] = value;
        assert!(!valid(&bad), "{idx} {key}");
    }
    for (a, b) in [(0, 1), (2, 4), (2, 5), (8, 0)] {
        let mut bad = report.clone();
        bad["results"].as_array_mut().unwrap().swap(a, b);
        assert!(!valid(&bad));
    }
    report["results"][0] = lookup_row("reputation", "ipto", "unavailable", "address_mismatch");
    report["results"][8] = lookup_row("dns", "google", "unavailable", "dns_error");
    assert!(valid(&report));
    report["results"].as_array_mut().unwrap().pop();
    assert!(!valid(&report));
}
