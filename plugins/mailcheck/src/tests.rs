use super::*;
use serde_json::{json, Value};

fn smtp_stub(ip: &'static str, _: Instant) -> Vec<Row> {
    // Exercise the real target list but supply an already-expired budget.
    smtp::run(ip, Instant::now())
}

fn json_bytes(value: Value) -> CheckResult<Vec<u8>> {
    Ok(value.to_string().into_bytes())
}

fn https_stub(host: &str, path: &str, ip: &str, limit: usize) -> CheckResult<Vec<u8>> {
    let addr = if ip == "4" {
        "1.2.3.4"
    } else {
        "2606:4700:4700::1111"
    };
    match host {
        "api.ipify.org" | "api6.ipify.org" => {
            assert_eq!(
                host,
                if ip == "4" {
                    "api.ipify.org"
                } else {
                    "api6.ipify.org"
                }
            );
            assert_eq!((path, limit), ("/?format=json", 4096));
            json_bytes(json!({"ip":addr}))
        }
        "ipto.to" => {
            assert_eq!(path, format!("/v1/ip/{addr}"));
            assert_eq!(limit, 65536);
            json_bytes(json!({"ip":addr,"flags":{"blacklisted":false,"abuser":false}}))
        }
        "dns.google" => {
            assert_eq!(limit, 32768);
            let name = path
                .strip_prefix("/resolve?name=")
                .unwrap()
                .split('&')
                .next()
                .unwrap();
            let (query, kind, data) = if name == "mail.example" {
                if ip == "4" {
                    ("A", 1, addr)
                } else {
                    ("AAAA", 28, addr)
                }
            } else {
                assert!(name.ends_with(if ip == "4" {
                    ".in-addr.arpa"
                } else {
                    ".ip6.arpa"
                }));
                ("PTR", 12, "mail.example.")
            };
            assert_eq!(
                path,
                format!("/resolve?name={name}&type={query}&edns_client_subnet=0.0.0.0/0")
            );
            json_bytes(
                json!({"TC":false,"Status":0,"Question":[{"name":name,"type":kind}],
                "Answer":[{"name":name,"type":kind,"data":data}]}),
            )
        }
        _ => panic!("unexpected service"),
    }
}

#[test]
fn defaults_make_no_https_requests() {
    let opts = parse(&[]).unwrap();
    assert_eq!(opts.checks, ["smtp"]);
    assert_eq!(opts.families, ["4"]);
    let output = report(&opts, smtp_stub, |_, _, _, _, _| panic!("not opted in")).unwrap();
    let data: Value = serde_json::from_str(&output).unwrap();
    assert_eq!(data["results"].as_array().unwrap().len(), 3);
}

#[test]
fn all_ordered_selections_emit_only_the_requested_checks() {
    for checks in [
        "smtp",
        "dns",
        "reputation",
        "smtp,dns",
        "smtp,reputation",
        "dns,smtp",
        "dns,reputation",
        "reputation,smtp",
        "reputation,dns",
        "smtp,dns,reputation",
        "smtp,reputation,dns",
        "dns,smtp,reputation",
        "dns,reputation,smtp",
        "reputation,smtp,dns",
        "reputation,dns,smtp",
    ] {
        for ip in ["4", "6", "both"] {
            let opts = parse(&["--ip", ip, "--checks", checks]).unwrap();
            let mut calls = Vec::new();
            let output = report(&opts, smtp_stub, |host, path, family, limit, _| {
                calls.push((host, family.to_owned()));
                https_stub(host, path, family, limit)
            })
            .unwrap();
            assert!(output.len() < OUTPUT_LIMIT);
            for secret in [
                "1.2.3.4",
                "2606:",
                "mail.example",
                "ipify.org",
                "dns.google",
                "ipto.to",
                "smtp.",
            ] {
                assert!(!output.contains(secret), "{secret}");
            }
            let data: Value = serde_json::from_str(&output).unwrap();
            assert_eq!(data["plugin"], ID);
            assert_eq!(data["version"], VERSION);
            let mut rows = data["results"].as_array().unwrap().iter();
            let families = if ip == "both" {
                vec!["4", "6"]
            } else {
                vec![ip]
            };
            for check in checks.split(',') {
                let kinds = if check == "smtp" {
                    vec!["office25", "gmail465", "office587"]
                } else {
                    vec![check]
                };
                for family in &families {
                    for &kind in &kinds {
                        let row = rows.next().unwrap();
                        assert_eq!(row["kind"], kind);
                        assert_eq!(row["ip"], *family);
                        assert_eq!(row.as_object().unwrap().len(), 11);
                        match kind {
                            "dns" => assert_eq!(row["ptr"], "confirmed"),
                            "reputation" => assert_eq!(
                                row["abuse"],
                                if *family == "4" { "clear" } else { "unknown" }
                            ),
                            _ => assert_eq!(row["reason"], "deadline"),
                        }
                    }
                }
            }
            assert!(rows.next().is_none());
            for family in families {
                let count = |s: &str| {
                    calls
                        .iter()
                        .filter(|(host, ip)| host.ends_with(s) && ip == family)
                        .count()
                };
                assert_eq!(count("ipify.org"), usize::from(checks != "smtp"));
                assert_eq!(count("dns.google"), 2 * usize::from(checks.contains("dns")));
                assert_eq!(count("ipto.to"), usize::from(checks.contains("reputation")));
            }
        }
    }
}

#[test]
fn egress_failure_is_cached_per_family_and_blocks_dependent_requests() {
    for checks in ["dns,reputation", "reputation,dns"] {
        let opts = parse(&["--checks", checks, "--ip", "both"]).unwrap();
        let mut attempts = 0;
        let output = report(
            &opts,
            |_, _| panic!("unexpected SMTP"),
            |host, path, family, limit, _| {
                if family == "6" {
                    attempts += 1;
                    assert_eq!(host, "api6.ipify.org");
                    Err("rate_limited")
                } else {
                    https_stub(host, path, family, limit)
                }
            },
        )
        .unwrap();
        assert_eq!(attempts, 1);
        let data: Value = serde_json::from_str(&output).unwrap();
        for row in data["results"].as_array().unwrap() {
            if row["ip"] == "6" {
                assert_eq!(row["source"], "ipify");
                assert_eq!(row["status"], "unavailable");
                assert_eq!(row["reason"], "rate_limited");
                for field in ["tcp_ms", "code", "tls", "ptr", "blocklist", "abuse"] {
                    assert!(row[field].is_null());
                }
            } else {
                assert_eq!(row["status"], "ok");
            }
        }
    }
}
