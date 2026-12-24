use super::*;
use serde_json::json;

// All URLs below are observed by a stub only. These addresses are valid
// global unicast so the egress guard can be tested without network access.
const V4: &str = "1.1.1.1";
const V6: &str = "2606:4700:4700::1111";
const FLAGS: [&str; 5] = ["proxy", "vpn", "tor", "abuse", "blocklist"];

fn observed(source: Source, mut v: Value, v6: bool) -> Value {
    let ip = if v6 { V6 } else { V4 };
    if v.get("ip").is_none() {
        v["ip"] = json!(ip);
    }
    json!(source.parse(&v, ip.parse().unwrap()))
}

fn check_unknown(row: &Value) {
    for key in FLAGS {
        assert_eq!(row[key], "unknown", "{row}");
    }
}

fn check_failure(row: &Value, reason: &str) {
    assert_eq!(row["status"], "unavailable");
    assert_eq!(row["reason"], reason);
    assert_eq!(row["network_type"], "unknown");
    for key in ["label", "value", "detail"] {
        assert!(row[key].is_null());
    }
    check_unknown(row);
}

#[test]
fn all_queries_are_fixed_same_family_ordered_and_each_address_appears_once() {
    let mut urls = vec![];
    let rows = json!(build_report(Instant::now() + BUDGET, |url, v6, timeout| {
        assert!(timeout > Duration::ZERO && timeout <= REQ_TIMEOUT);
        urls.push((url.to_owned(), v6));
        let ip = if v6 { V6 } else { V4 };
        if url.contains("ipinfo.io") {
            assert_eq!(timeout, Duration::from_secs(3));
            return Ok(json!({"ip":ip,"org":"AS64500 Example Cloud","country":"US",
                "hostname":"do.not.show","city":"Secret","loc":"123,456","is_proxy":true,"score":100}));
        }
        Ok(
            json!({"ip":ip,"score":10,"risk":{"score":34},"fraud_score":85,"asn":64496,"asn_type":"hosting"}),
        )
    }));
    let rows = rows.as_array().unwrap();
    assert_eq!((urls.len(), rows.len()), (10, 12));
    for (index, (ip, suffix)) in [(V4, "v4"), (V6, "v6")].iter().enumerate() {
        for (i, prefix) in [
            SCOREIP,
            if index == 1 {
                "https://v6.ipinfo.io/json"
            } else {
                "https://ipinfo.io/json"
            },
            "https://ip99.com/v1/ip/",
            "https://api.ffraud.com/public/ip/",
            "https://ipto.to/v1/ip/",
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(
                urls[5 * index + i],
                (
                    if i < 2 {
                        prefix.to_string()
                    } else {
                        format!("{prefix}{ip}")
                    },
                    index == 1
                )
            );
        }
        let extra = &rows[10 + index];
        assert_eq!(extra["kind"], format!("ipinfo_{suffix}"));
        assert_eq!(extra["status"], "info");
        assert_eq!(extra["rank"], 0);
        assert_eq!(extra["reason"], "none");
        assert_eq!(extra["network_type"], "unknown");
        assert_eq!(extra["detail"], "US · AS64500 · Example Cloud");
        assert!(extra["label"].is_null() && extra["value"].is_null());
        check_unknown(extra);
        for (i, source) in ["ip", "scoreip", "ip99", "ffraud", "ipto"]
            .iter()
            .enumerate()
        {
            let row = &rows[5 * index + i];
            assert_eq!(row["kind"], format!("{source}_{suffix}"));
            assert_eq!(row["rank"], 0);
            assert_eq!(row["label"], if i == 0 { json!(ip) } else { Value::Null });
            assert_eq!(
                row["value"],
                json!([None, Some(10.), Some(34.), Some(85.), None][i])
            );
            assert_eq!(row["status"], ["ok", "ok", "ok", "risk", "info"][i]);
            check_unknown(row);
        }
    }
}

#[test]
fn fallback_cannot_merge_unrelated_ips_or_lose_other_sources() {
    let mut calls = 0;
    let report = json!(build_report(Instant::now() + BUDGET, |url, v6, _| {
        calls += 1;
        if url == SCOREIP {
            return Err(Reason::Timeout);
        }
        let ip = if v6 { V6 } else { V4 };
        if url.contains("ipinfo.io") {
            return Err(Reason::RateLimited);
        }
        if url.starts_with("https://ip99.") {
            return Err(Reason::RateLimited);
        }
        if url.starts_with("https://api.ffraud.") {
            return Ok(json!({"ip":"8.8.8.8","proxy":true}));
        }
        if url.starts_with("https://ipto.") {
            return Ok(json!({"ip":ip,"asn":64496,"asn_type":"isp"}));
        }
        assert_eq!(
            url,
            if v6 {
                "https://api6.ipify.org?format=json"
            } else {
                "https://api.ipify.org?format=json"
            }
        );
        Ok(json!({"ip":ip}))
    }));
    assert_eq!(calls, 12);
    for i in [10, 11] {
        check_failure(&report[i], "rate_limited");
    }
    for i in [0, 5] {
        assert_eq!(report[i]["status"], "ok");
        check_failure(&report[i + 1], "timeout");
        check_failure(&report[i + 2], "rate_limited");
        check_failure(&report[i + 3], "address_mismatch");
        assert_eq!(report[i + 4]["network_type"], "residential");
    }
}

#[test]
fn no_egress_no_queries_or_inferred_negatives() {
    let mut calls = 0;
    let rows = json!(build_report(Instant::now() + BUDGET, |url, v6, _| {
        calls += 1;
        assert!(url == SCOREIP || url.contains("ipify.org") || url.contains("ipinfo.io"));
        Ok(json!({"ip":if v6 {V4}else{V6},"score":95}))
    }));
    assert_eq!(calls, 6);
    for i in [10, 11] {
        check_failure(&rows[i], "address_mismatch");
    }
    for i in [0, 5] {
        check_failure(&rows[i], "address_mismatch");
        check_failure(&rows[i + 1], "address_mismatch");
        for j in 2..=4 {
            check_failure(&rows[i + j], "no_egress");
        }
    }
}

#[test]
fn special_use_addresses_are_not_forwarded() {
    for ip in [
        "127.1.1.1",
        "0.0.0.0",
        "10.1.2.3",
        "100.64.0.1",
        "172.16.0.1",
        "192.168.0.2",
        "169.254.3.1",
        "192.0.2.1",
        "203.0.113.7",
        "198.18.1.2",
        "224.0.0.1",
        "255.255.255.255",
        "::1",
        "::",
        "::ffff:1.1.1.1",
        "2001:db8::a",
        "2002::1",
        "fe80::1",
        "fd00::1",
        "ff02::1",
        "1.1.1.1?secret",
        "1.1.1.1:443",
        "not-an-ip",
    ] {
        assert!(egress(&json!({"ip":ip}), ip.contains(':')).is_err(), "{ip}");
    }
    for v in [
        json!({"ip":V4,"is_private":true}),
        json!({"ip":V4,"success":false}),
        json!({"ip":V4,"bogon":true}),
        json!({"ip":V4,"error":"bad"}),
    ] {
        assert!(egress(&v, false).is_err());
    }
}

#[test]
fn exhausted_budget_avoids_further_requests() {
    let rows = json!(build_report(Instant::now(), |_, _, _| panic!(
        "deadline should abort"
    )));
    for i in [10, 11] {
        check_failure(&rows[i], "deadline");
    }
    for i in [0, 5] {
        check_failure(&rows[i], "deadline");
        check_failure(&rows[i + 1], "deadline");
        for j in 2..=4 {
            check_failure(&rows[i + j], "no_egress");
        }
    }
}

#[test]
fn score_and_network_type_are_not_evidence() {
    for (raw, category) in [
        ("hosting", "hosting"),
        ("IDC", "hosting"),
        ("Data Center", "hosting"),
        ("DYN", "residential"),
        ("Residential", "residential"),
        ("ISP", "residential"),
        ("MOB", "mobile"),
        ("business", "business"),
        ("government", "government"),
        ("School", "education"),
        ("backbone", "backbone"),
        ("nat", "gateway"),
        ("VPN", "proxy"),
        ("operator", "unknown"),
        ("national", "unknown"),
        ("", "unknown"),
    ] {
        let row = observed(
            Source::ScoreIp,
            json!({"asn_type":raw,"score":99,"is_proxy":true}),
            false,
        );
        assert_eq!(row["network_type"], category);
        assert_eq!(row["status"], "risk");
        check_unknown(&row);
    }
    for (score, status) in [
        (0.0, "ok"),
        (39.9, "ok"),
        (40.0, "notice"),
        (69.9, "notice"),
        (70.0, "risk"),
        (100.0, "risk"),
    ] {
        assert_eq!(
            observed(Source::ScoreIp, json!({"score":score}), false)["status"],
            status
        );
    }
    for score in [json!(101), json!(-1), json!("0"), Value::Null] {
        check_failure(
            &observed(Source::ScoreIp, json!({"score":score}), false),
            "invalid_response",
        );
    }
}

#[test]
fn ip99_only_exact_current_signals_are_hits() {
    let signals = json!([
        "tor",
        "blacklist",
        "abuse",
        "public_proxy",
        "dialup_pool",
        "osint",
        "mobile",
        "hosting",
        "vpn_old"
    ]);
    for list in [signals, json!([]), Value::Null] {
        check_unknown(&observed(
            Source::Ip99,
            json!({"risk":{"score":12,"signals":list}}),
            false,
        ));
    }
    let risk = json!({"score":0,"signals":["proxy","proxy","vpn","hijacked_proxy"]});
    let row = observed(
        Source::Ip99,
        json!({"risk":risk,"evidence_state":"active"}),
        false,
    );
    assert_eq!(row["status"], "risk");
    assert_eq!(row["proxy"], "hit");
    assert_eq!(row["vpn"], "hit");
    assert!(row["detail"].is_null());
    for (state, reason) in [("stale", "stale"), ("none", "no_evidence")] {
        let row = observed(
            Source::Ip99,
            json!({"evidence_state":state,"risk":risk,"network":{"asn":64496}}),
            false,
        );
        assert_eq!(row["reason"], reason);
        assert_eq!(row["status"], "info");
        assert_eq!(row["detail"], "AS64496");
        assert!(row["value"].is_null());
        check_unknown(&row);
    }
}

#[test]
fn ffraud_negative_subtypes_do_not_clear_broad_categories() {
    let row = observed(
        Source::FFraud,
        json!({"fraud_score":1,"connection_type":"hosting",
        "hosting":true,"is_residential_proxy":false,"recent_abuse":false,"vpn":"false","tor":0}),
        false,
    );
    check_unknown(&row);
    let negative = observed(
        Source::FFraud,
        json!({"proxy":false,"vpn":false,"tor":false,"is_abuser":false}),
        false,
    );
    for key in ["proxy", "vpn", "tor", "abuse"] {
        assert_eq!(negative[key], "clear");
    }
    assert_eq!(negative["blocklist"], "unknown");
    assert_eq!(negative["status"], "ok");
    let positive = observed(
        Source::FFraud,
        json!({"proxy":false,"is_residential_proxy":true,"vpn":true,
        "tor":true,"is_abuser":false,"recent_abuse":true,"fraud_score":0}),
        false,
    );
    for key in ["proxy", "vpn", "tor", "abuse"] {
        assert_eq!(positive[key], "hit");
    }
    assert_eq!(positive["status"], "risk");
    let tunnel = observed(Source::FFraud, json!({"tunnel":{"ip":V4},"vpn":true}), true);
    check_failure(&tunnel, "address_mismatch");
}

#[test]
fn ipto_ipv6_placeholders_are_unknown_even_for_explicit_false() {
    let v = json!({"asn_type":"mobile","is_proxy":false,"is_vpn":false,"is_tor":false,
        "is_abuser":false,"flags":{"blacklisted":false}});
    let v4 = observed(Source::Ipto, v.clone(), false);
    for key in FLAGS {
        assert_eq!(v4[key], "clear");
    }
    let v6 = observed(Source::Ipto, v, true);
    check_unknown(&v6);
    assert_eq!(v6["status"], "info");
    let v6 = observed(
        Source::Ipto,
        json!({"ip":"2606:4700:4700:0:0:0:0:1111","is_proxy":true,
        "flags":{"vpn":true,"tor":true,"abuser":true,"blacklisted":true}}),
        true,
    );
    for key in FLAGS {
        assert_eq!(v6[key], "hit");
    }
    assert_eq!(v6["status"], "risk");
}

#[test]
fn metadata_cannot_smuggle_addresses_control_sequences_or_raw_signals() {
    for text in [
        "ASN 1.1.1.1",
        "AS 2001:db8::1",
        "https://example.test",
        "A\u{202e}B",
        "a\nb",
    ] {
        let row = observed(
            Source::FFraud,
            json!({"ASN":"AS64496","ISP":text,"fraud_score":1}),
            false,
        );
        assert_eq!(row["detail"], "AS64496");
    }
    let company = observed(
        Source::FFraud,
        json!({"ISP":"Example Networks, Inc."}),
        false,
    );
    assert_eq!(company["detail"], "Example Networks, Inc.");
    let row = observed(Source::FFraud, json!({"ISP":"网络".repeat(512)}), false);
    assert_eq!(row["detail"].as_str().unwrap().chars().count(), 128);
}

#[test]
fn body_limit_and_invalid_json_fail_closed() {
    for data in [vec![b' '; MAX_BODY as usize + 1], b"{".to_vec()] {
        assert_eq!(read_json(data.as_slice()), Err(Reason::InvalidResponse));
    }
    assert_eq!(read_json(b"{}".as_slice()).unwrap(), json!({}));
}

#[test]
fn reject_invalid_source_replies_and_keep_unusable_scores_absent() {
    for input in [
        json!({"ip":null}),
        json!({"ip":"bad"}),
        json!({"error":"unexpected"}),
        json!({"success":false}),
        json!({"bogon":true}),
        json!({"is_private":true}),
    ] {
        let mut input = input;
        input["fraud_score"] = json!(3);
        input["proxy"] = json!(false);
        check_failure(&observed(Source::FFraud, input, false), "invalid_response");
    }
    check_failure(
        &observed(Source::Ipto, json!({"version":"v6","is_tor":false}), false),
        "address_mismatch",
    );
    for state in [json!("pending"), json!(false), json!(null), json!([])] {
        check_failure(
            &observed(
                Source::Ip99,
                json!({"evidence_state":state,"risk":{"score":0,"signals":["proxy"]}}),
                false,
            ),
            "invalid_response",
        );
    }
    let row = observed(
        Source::FFraud,
        json!({"fraud_score":102,"connection_type":"Data Center"}),
        false,
    );
    assert_eq!(row["status"], "info");
    assert!(row["value"].is_null());
}

#[test]
fn one_unavailable_family_leaves_the_other_intact() {
    let report = json!(build_report(Instant::now() + BUDGET, |_, v6, _| {
        if v6 {
            return Err(Reason::Dns);
        }
        Ok(
            json!({"ip":V4,"asn":64496,"risk":{"signals":["hijacked_proxy"]},"tor":true,
            "flags":{"blacklisted":true}}),
        )
    }));
    assert_eq!(report[2]["proxy"], "hit");
    assert_eq!(report[3]["tor"], "hit");
    assert_eq!(report[4]["blocklist"], "hit");
    for i in [5, 6] {
        check_failure(&report[i], "dns");
    }
    for i in 7..10 {
        check_failure(&report[i], "no_egress");
    }
}

#[test]
fn ipinfo_verified_egress_replaces_ipify_on_primary_failure() {
    let mut calls = 0;
    let report = json!(build_report(Instant::now() + BUDGET, |url, v6, _| {
        calls += 1;
        let ip = if v6 { V6 } else { V4 };
        if url == SCOREIP {
            return Err(Reason::Tls);
        }
        if url.contains("ipinfo.io") {
            return Ok(json!({"ip":ip,"org":"AS64500 Example Cloud"}));
        }
        assert!(url.ends_with(ip));
        Ok(json!({"ip":ip,"asn":64496}))
    }));
    assert_eq!(calls, 10);
    for (base, ip) in [(0, V4), (5, V6)] {
        assert_eq!(report[base]["label"], ip);
        check_failure(&report[base + 1], "tls");
        assert_eq!(report[base + 4]["status"], "info");
    }
    for i in [10, 11] {
        assert_eq!(report[i]["detail"], "AS64500 · Example Cloud");
    }
}

#[test]
fn different_ipinfo_egress_never_changes_the_scoreip_subject() {
    let report = json!(build_report(Instant::now() + BUDGET, |url, v6, _| {
        let ip = if v6 { V6 } else { V4 };
        if url == SCOREIP {
            return Ok(json!({"ip":ip,"score":22}));
        }
        if url.contains("ipinfo.io") {
            return Ok(json!({"ip":if v6{"2001:4860:4860::8888"}else{"8.8.8.8"},"country":"US"}));
        }
        assert!(url.ends_with(ip));
        Ok(json!({"ip":ip,"asn":64496}))
    }));
    for (base, ip) in [(0, V4), (5, V6)] {
        assert_eq!(report[base]["label"], ip);
        assert_eq!(report[base + 1]["value"], json!(22.0));
    }
    for i in [10, 11] {
        check_failure(&report[i], "address_mismatch");
    }
}

#[test]
fn private_ipinfo_egress_cannot_be_used_as_lookup_input() {
    let report = json!(build_report(Instant::now() + BUDGET, |url, v6, _| {
        if url == SCOREIP {
            return Err(Reason::Timeout);
        }
        if url.contains("ipinfo.io") {
            return Ok(
                json!({"ip":if v6{"fd00::12"}else{"10.0.0.1"},"org":"AS64500 Example Cloud"}),
            );
        }
        assert!(url.contains("ipify.org"));
        Err(Reason::Dns)
    }));
    for i in [10, 11] {
        check_failure(&report[i], "invalid_response");
    }
    for base in [0, 5] {
        check_failure(&report[base], "dns");
        check_failure(&report[base + 1], "timeout");
        for j in 2..=4 {
            check_failure(&report[base + j], "no_egress");
        }
    }
}

#[test]
fn ipinfo_accepts_only_useful_metadata_and_ignores_unrelated_fields() {
    let row = |v| json!(Row::ipinfo(false, Ok(v)));
    for (v, expected) in [
        (json!({"country":"GB"}), "GB"),
        (json!({"org":"AS64496"}), "AS64496"),
        (json!({"country":"JP","org":"AS64496"}), "JP · AS64496"),
        (
            json!({"country":"USA","org":"Example Cloud"}),
            "Example Cloud",
        ),
        (
            json!({"country":"CN","org":"Example Cloud"}),
            "CN · Example Cloud",
        ),
        (json!({"org":"AS64496 https://secret.test"}), "AS64496"),
    ] {
        assert_eq!(row(v)["detail"], expected);
    }
    for invalid in [
        json!({"country":"USA","org":"AS4294967296"}),
        json!({"country":"12","org":"AS0"}),
        json!({"city":"London","hostname":"example.com","loc":"1.2,2.3"}),
        json!({"org":"<img>" }),
        json!({"org":"1.1.1.1 Corp"}),
        json!({"org":"carrier\u{202e}evil"}),
        json!({"org":true}),
    ] {
        check_failure(&row(invalid), "invalid_response");
    }
    let long = row(json!({"country":"GB","org":format!("AS64496 {}","网络".repeat(200))}));
    assert_eq!(long["detail"].as_str().unwrap().chars().count(), 128);
}

#[test]
fn all_requests_share_the_remaining_budget() {
    assert_eq!(BUDGET, Duration::from_secs(54));
    let cap = Duration::from_secs(2);
    let mut calls = 0;
    let _ = build_report(Instant::now() + cap, |_, _, timeout| {
        calls += 1;
        assert!(timeout <= cap && timeout > Duration::ZERO);
        Err(Reason::Timeout)
    });
    assert_eq!(calls, 6);
}
