use std::process::{Command, Output, Stdio};

fn invoke(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-trace"))
        .env_clear()
        .stdin(Stdio::null())
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn offline_metadata_matches_manifest() {
    let doc: serde_json::Value =
        serde_json::from_str(include_str!("../plugin.draft.json")).unwrap();
    let m = &doc["manifest"];
    let version = invoke(&["--version"]);
    assert!(version.status.success() && version.stderr.is_empty());
    assert_eq!(
        String::from_utf8(version.stdout).unwrap(),
        format!(
            "{} {}\n",
            m["id"].as_str().unwrap(),
            m["version"].as_str().unwrap()
        )
    );
    let help = invoke(&["--help"]);
    assert!(help.status.success() && help.stderr.is_empty());
    let text = String::from_utf8(help.stdout).unwrap();
    for key in m["parameters"].as_object().unwrap().keys() {
        assert!(text.contains(&format!("--{}", key.replace('_', "-"))));
    }
}

#[test]
fn rejects_unapproved_targets_and_bad_parameters_without_echoing_them() {
    for args in [
        &[][..],
        &["--target", "cloudflare"],
        &["--help", "--json"],
        &["--json", "--target"],
        &["--json", "--target", ""],
        &["--json", "--target", "localhost"],
        &["--json", "--target", "1.1.1.1"],
        &["--json", "--target", "https://example.org"],
        &["--json", "--target", "secret"],
        &["--json", "--target", "google", "--target", "alidns"],
        &["--json", "--ip", "both"],
        &["--json", "--ip", "4", "--ip", "4"],
        &["--json", "--max-hops", "0"],
        &["--json", "--max-hops", "33"],
        &["--json", "--max-hops", "1", "--max-hops", "2"],
        &["--json", "--timeout-ms", "100", "--timeout-ms", "200"],
        &["--json", "--timeout-ms", "99"],
        &["--json", "--timeout-ms", "1001"],
        &["--json", "--max-hops", "01"],
        &["--json", "--max-hops", "+1"],
        &["--json", "--max-hops", "1.0"],
        &["--json", "--port", "443"],
        &[
            "--json",
            "--ip",
            "6",
            "--target",
            "alidns",
            "--max-hops",
            "1",
            "--timeout-ms",
            "100",
            "--json",
        ],
    ] {
        let out = invoke(args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty());
        assert_eq!(
            out.stderr,
            b"Invalid arguments. Run featherprobe-trace --help\n"
        );
    }
}

// Keep the test suite offline. Linux integration is exercised in an isolated
// network namespace with a router and a local copy of the destination address.
#[cfg(not(target_os = "linux"))]
#[test]
fn development_host_emits_one_unavailable_row() {
    let out = invoke(&[
        "--json",
        "--max-hops",
        "1",
        "--target",
        "google",
        "--ip",
        "6",
        "--timeout-ms",
        "100",
    ]);
    assert!(out.status.success() && out.stderr.is_empty());
    assert!(out.stdout.ends_with(b"\n") && out.stdout.len() <= 8192);
    assert_eq!(out.stdout.iter().filter(|&&b| b == b'\n').count(), 1);
    let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(
        report["results"],
        serde_json::json!([{
            "hop":1,"address":null,"rtt_ms":null,"status":"unavailable","destination":"2001:4860:4860::8888"
        }])
    );
}
