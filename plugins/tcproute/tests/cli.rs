//! Offline replay only. The binary sees a pipe, no network configuration.
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Output, Stdio};

const INPUT: &str = "FEATHERPROBE_TCP_ROUTE_INPUT";

fn run(args: &[&str], mode: Option<&str>, bytes: &[u8]) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_featherprobe-tcproute"));
    cmd.env_clear()
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(mode) = mode {
        cmd.env(INPUT, mode);
    }
    let mut child = cmd.spawn().unwrap();
    let mut pipe = child.stdin.take().unwrap();
    if !bytes.is_empty() {
        pipe.write_all(bytes).unwrap();
    }
    drop(pipe);
    child.wait_with_output().unwrap()
}

fn report(args: &[&str], bytes: &[u8]) -> Value {
    let output = run(args, Some("1"), bytes);
    assert!(output.status.success(), "{output:?}");
    assert!(output.stderr.is_empty() && output.stdout.len() <= 65_536);
    assert!(output.stdout.ends_with(b"\n"));
    assert_eq!(output.stdout.iter().filter(|&&b| b == b'\n').count(), 1);
    let result: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(result["plugin"], "featherprobe-tcproute");
    assert_eq!(result["version"], "0.1.0");
    assert_eq!(result["schema_version"], 1);
    assert_eq!(result.as_object().unwrap().len(), 6);
    result
}

fn invalid(args: &[&str], bytes: &[u8]) {
    let output = run(args, Some("1"), bytes);
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(output.stdout.is_empty());
    assert_eq!(
        output.stderr,
        b"Missing or invalid TCP route observations from Agent\n"
    );
}

const SINGLE: &[&str] = &[
    "--json",
    "--carriers",
    "ct",
    "--rounds",
    "1",
    "--max-hops",
    "1",
];
const SILENT: &str = r#"[{"target":"bj_ct","ip":"4","round":1,"hop":1,"address":null,"rtt_ms":null,"status":"timeout"}]"#;

#[test]
fn metadata_and_strict_arguments() {
    let version = run(&["--version"], None, &[]);
    assert!(version.status.success());
    assert_eq!(version.stdout, b"featherprobe-tcproute 0.1.0\n");
    let help = run(&["--help"], None, &[]);
    assert!(help.status.success());
    assert!(String::from_utf8(help.stdout)
        .unwrap()
        .contains("Agent input"));
    for args in [
        &[][..],
        &["--json", "--region"],
        &["--json", "--region", "gz"],
        &["--json", "--region", "bj", "--region", "sh"],
        &["--json", "--ip", "auto"],
        &["--json", "--carriers", "cu,cu"],
        &["--json", "--carriers", "ct,cu,"],
        &["--json", "--carriers", ""],
        &["--json", "--carriers", "ct, cu"],
        &["--json", "--rounds", "0"],
        &["--json", "--rounds", "4"],
        &["--json", "--rounds", "01"],
        &["--json", "--max-hops", "26"],
        &["--json", "--max-hops", "+2"],
        &["--json", "--timeout-ms", "99"],
        &["--json", "--timeout-ms", "801"],
        &["--json", "--timeout-ms", "800", "--timeout-ms", "100"],
        &["--json", "--address", "127.0.0.1"],
        &["--json", "--port", "443"],
        &["--json", "--host", "example.invalid"],
        &["--json", "--protocol", "icmp"],
        &["--json", "--targets", "bj_ct"],
        &["--help", "--json"],
    ] {
        let out = run(args, Some("1"), &[]);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty());
    }
}

#[test]
fn requires_explicit_input_and_bounded_pipe() {
    for mode in [None, Some(""), Some("0"), Some("true")] {
        let out = run(SINGLE, mode, &[]);
        assert_eq!(out.status.code(), Some(1));
        assert!(out.stdout.is_empty());
    }
    let mut input = SILENT.as_bytes().to_vec();
    input.resize(65_536, b' ');
    assert_eq!(report(SINGLE, &input)["results"][0]["status"], "timeout");
    input.push(b' ');
    invalid(SINGLE, &input);
}

#[test]
fn strict_shape_and_identity() {
    for bad in [
        "".into(),
        "[]".into(),
        format!("{SILENT}[]"),
        r#"[["bj_ct","4",1,1,"timeout",null,null]]"#.into(),
        SILENT.replace("bj_ct", "sh_ct"),
        SILENT.replace("\"4\"", "4"),
        SILENT.replace("\"hop\":1", "\"hop\":1,\"hop\":1"),
        SILENT.replace("\"round\":1", "\"round\":2"),
        SILENT.replace("\"address\":null,", ""),
        SILENT.replace("\"rtt_ms\":null,", ""),
        SILENT.replace("\"rtt_ms\":null", "\"rtt_ms\":0"),
        SILENT.replace("\"address\":null", "\"address\":\"10.0.0.1\""),
        SILENT.replace("\"address\":null", "\"address\":null,\"asn\":4134"),
        SILENT.replace("timeout", "hop"),
        SILENT.replace("timeout", "reached"),
        SILENT.replace("timeout", "refused"),
        SILENT.replace("timeout", "unrecognized"),
    ] {
        invalid(SINGLE, bad.as_bytes());
    }
}

#[test]
fn explicit_failure_reasons_do_not_become_timeouts_or_missing_hops() {
    let states = [
        "dns_failed",
        "no_public_address",
        "no_listener",
        "unavailable",
        "deadline",
        "unreachable",
        "unknown",
        "timeout",
        "unavailable",
    ];
    let mut rows = Vec::new();
    for (index, status) in states.into_iter().enumerate() {
        rows.push(
            json!({"target":(["sc_cu","sc_cm","sc_ct"][index/3]),"ip":"6","round":index%3+1,
            "hop":1,"status":status,"address":null,"rtt_ms":null}),
        );
    }
    let result = report(
        &[
            "--json",
            "--region",
            "sc",
            "--carriers",
            "cu,cm,ct",
            "--rounds",
            "3",
            "--max-hops",
            "1",
            "--ip",
            "6",
            "--timeout-ms",
            "100",
        ],
        &serde_json::to_vec(&rows).unwrap(),
    );
    for (i, row) in result["results"].as_array().unwrap().iter().enumerate() {
        assert_eq!(row["status"], states[i]);
        assert_eq!(row["line"], "unknown");
        for key in ["address", "rtt_ms", "asn", "country"] {
            assert_eq!(row[key], Value::Null);
        }
    }
}

#[test]
fn preserves_each_round_and_suppresses_destination_as_transit_evidence() {
    let rows = json!([
      {"target":"bj_ct","ip":"4","round":1,"hop":1,"status":"hop","address":"10.0.0.1","rtt_ms":0},
      {"target":"bj_ct","ip":"4","round":1,"hop":2,"status":"timeout","address":null,"rtt_ms":null},
      {"target":"bj_ct","ip":"4","round":1,"hop":3,"status":"hop","address":"202.97.40.101","rtt_ms":3.21},
      {"target":"bj_ct","ip":"4","round":2,"hop":1,"status":"hop","address":"219.158.36.161","rtt_ms":0.29},
      {"target":"bj_ct","ip":"4","round":2,"hop":2,"status":"refused","address":"202.97.40.101","rtt_ms":75.91}
    ]);
    let args = &["--json", "--carriers", "ct", "--max-hops", "3"];
    let result = report(args, &serde_json::to_vec(&rows).unwrap());
    let r = result["results"].as_array().unwrap();
    assert_eq!(r.len(), 5);
    assert!(r[0]["asn"].is_null() && r[0]["country"].is_null());
    assert_eq!(r[1]["status"], "timeout");
    assert_eq!(r[2]["asn"], 4134);
    assert_eq!(r[2]["line"], "unknown");
    assert_eq!(r[3]["line"], "cu4837");
    assert_eq!(r[3]["country"], "CN");
    assert_eq!(r[4]["status"], "refused");
    assert_eq!(r[4]["line"], "unknown");

    let mut cases = Vec::new();
    let mut changed = rows.clone();
    changed[2]["status"] = json!("reached");
    changed[2]["address"] = json!("1.1.1.1");
    cases.push(changed);
    let mut changed = rows.clone();
    changed[1]["status"] = json!("no_listener");
    cases.push(changed);
    let mut changed = rows.clone();
    changed[4]["status"] = json!("hop"); // truncated round
    cases.push(changed);
    let mut changed = rows.clone();
    changed.as_array_mut().unwrap().swap(1, 2);
    cases.push(changed);
    let mut changed = rows.clone();
    changed.as_array_mut().unwrap().remove(1);
    cases.push(changed);
    let mut changed = rows.clone();
    changed.as_array_mut().unwrap().push(rows[3].clone());
    cases.push(changed);
    for bad in cases {
        invalid(args, &serde_json::to_vec(&bad).unwrap());
    }
}

#[test]
fn address_family_rtt_and_public_peer_checks() {
    let good = json!([{"target":"bj_ct","ip":"4","round":1,"hop":1,
        "status":"reached","address":"1.1.1.1","rtt_ms":1.99}]);
    for addr in [
        "127.0.0.1",
        "10.0.0.1",
        "192.0.2.1",
        "169.254.3.1",
        "192.168.1.1",
        "100.64.0.1",
        "198.19.0.1",
        "255.255.255.255",
        "224.0.0.2",
        "::1",
        "2001:4860::1",
    ] {
        let mut bad = good.clone();
        bad[0]["address"] = json!(addr);
        invalid(SINGLE, &serde_json::to_vec(&bad).unwrap());
    }
    for ms in [json!(-0.1), json!(75_000.01), json!(1.234), json!("1.23")] {
        let mut bad = good.clone();
        bad[0]["rtt_ms"] = ms;
        invalid(SINGLE, &serde_json::to_vec(&bad).unwrap());
    }
    let v6 = [SINGLE, &["--ip", "6"]].concat();
    for addr in [
        "::1",
        "2001:db8::1",
        "fc00::1",
        "fe80::1%test",
        "ff01::1",
        "::ffff:1.1.1.1",
        "2002::1",
        "2402:4F00::1",
        "2402:04f0::1",
        "8.8.8.8",
    ] {
        let mut bad = good.clone();
        bad[0]["ip"] = json!("6");
        bad[0]["address"] = json!(addr);
        invalid(&v6, &serde_json::to_vec(&bad).unwrap());
    }
}

#[test]
fn ipv6_uses_registration_codes_and_preserves_observed_paths() {
    let input = json!([
      {"target":"gd_cm","ip":"6","round":1,"hop":1,"status":"hop","address":"fd00::1","rtt_ms":1},
      {"target":"gd_cm","ip":"6","round":1,"hop":2,"status":"hop","address":"2402:4f00::1","rtt_ms":1.02},
      {"target":"gd_cm","ip":"6","round":1,"hop":3,"status":"hop","address":"2401:1320::1","rtt_ms":2.15},
      {"target":"gd_cm","ip":"6","round":1,"hop":4,"status":"reached","address":"2409:8000::1","rtt_ms":4.22},
      {"target":"gd_cm","ip":"6","round":2,"hop":1,"status":"unknown","address":null,"rtt_ms":null},
      {"target":"gd_cm","ip":"6","round":2,"hop":2,"status":"unreachable","address":"2402:4f00:f000::1","rtt_ms":1.03}
    ]);
    let report = report(
        &["--json", "--ip", "6", "--region", "gd", "--carriers", "cm"],
        &serde_json::to_vec(&input).unwrap(),
    );
    let rows = report["results"].as_array().unwrap();
    assert_eq!(rows[0]["asn"], Value::Null);
    assert_eq!(rows[1]["line"], "cmi");
    assert_eq!(rows[1]["country"], "HK");
    assert_eq!(rows[2]["line"], "cmnet");
    assert_eq!(rows[3]["status"], "reached");
    assert_eq!(rows[4]["status"], "unknown");
    assert_eq!(rows[5]["asn"], 58807);
    assert_eq!(rows[5]["line"], "unknown");
}

#[test]
fn all_225_observations_fit_the_output_limit() {
    let mut rows = Vec::new();
    for target in ["sh_cm", "sh_ct", "sh_cu"] {
        for round in 1..=3 {
            for hop in 1..=25 {
                rows.push(json!({"target":target,"ip":"6","round":round,"hop":hop,
                    "status":"hop","address":"2400:9380:9001:ffff:ffff:ffff:ffff:ffff","rtt_ms":74999.99}));
            }
        }
    }
    let report = report(
        &[
            "--json",
            "--rounds",
            "3",
            "--region",
            "sh",
            "--ip",
            "6",
            "--max-hops",
            "25",
            "--carriers",
            "cm,ct,cu",
            "--timeout-ms",
            "800",
        ],
        &serde_json::to_vec(&rows).unwrap(),
    );
    let result = report["results"].as_array().unwrap();
    assert_eq!(result.len(), 225);
    for row in result {
        assert_eq!(row.as_object().unwrap().len(), 10);
        assert_eq!(row["line"], "cn2");
    }
}

#[test]
fn default_report_replays_the_agents_observations_exactly() {
    let sample: Value = serde_json::from_slice(include_bytes!("../report.example.json")).unwrap();
    let mut input = sample["results"].clone();
    for row in input.as_array_mut().unwrap() {
        let fields = row.as_object_mut().unwrap();
        for annotation in ["asn", "country", "line"] {
            assert!(fields.remove(annotation).is_some());
        }
    }
    let actual = report(&["--json"], &serde_json::to_vec(&input).unwrap());
    for field in ["plugin", "version", "schema_version"] {
        assert_eq!(actual[field], sample[field]);
    }
    let result = actual["results"].as_array().unwrap();
    let expected = sample["results"].as_array().unwrap();
    assert_eq!(result.len(), expected.len());
    for (i, (a, b)) in result.iter().zip(expected).enumerate() {
        assert_eq!(a, b, "row {i}");
    }
}
