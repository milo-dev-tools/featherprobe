use std::process::{Command, Output};
fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-security"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

const FIXED_KINDS: [&str; 13] = [
    "overall",
    "ssh_failed",
    "ssh_sources",
    "listen_total",
    "listen_any",
    "listen_truncated",
    "root_processes",
    "proc_total",
    "proc_truncated",
    "uid0_accounts",
    "login_shell_accounts",
    "updates",
    "firewall",
];

#[test]
fn metadata_and_validation() {
    assert_eq!(run(&["--version"]).stdout, b"featherprobe-security 0.2.0\n");
    let help = String::from_utf8(run(&["--help"]).stdout).unwrap();
    assert!(help.contains("--hours") && help.contains("--detail"));
    assert!(help.contains("summary") && help.contains("65534"));
    for args in [
        vec![],
        vec!["--json", "--hours", "0"],
        vec!["--json", "--hours", "169"],
        vec!["--json", "--hours", "01"],
        vec!["--json", "--hours", "-1"],
        vec!["--json", "--detail", "all"],
        vec!["--json", "--detail", "full", "--detail", "summary"],
        vec!["--json", "--hours", "24", "--hours", "48"],
        vec!["--json", "--path", "/var/log/auth.log"],
        vec!["--json", "--hours"],
        vec!["--hours", "24"],
        vec!["--version", "--json"],
        vec!["--help", "extra"],
        vec!["--JSON"],
        vec!["--json", "--detail"],
        vec!["--json", "--hours", "24.0"],
        vec!["--json", "--hours", "+24"],
        vec![
            "--json", "--hours", "24", "--detail", "full", "--hours", "1",
        ],
        vec![
            "--json", "--detail", "full", "--detail", "full", "--hours", "24",
        ],
    ] {
        let out = run(&args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty(), "{args:?}");
        assert!(!out.stderr.is_empty(), "{args:?}");
        assert!(out.stderr.len() <= 1024, "{args:?}");
    }
}

#[test]
fn summary_report_shape() {
    let out = run(&["--json", "--hours", "24", "--detail", "summary"]);
    assert!(out.status.success() && out.stderr.is_empty());
    assert!(out.stdout.len() <= 16384 && out.stdout.ends_with(b"\n"));
    assert_eq!(out.stdout.iter().filter(|b| **b == b'\n').count(), 1);
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let schema: serde_json::Value =
        serde_json::from_str(include_str!("../plugin.draft.json")).unwrap();
    assert_eq!(v["schema_version"], 1);
    assert_eq!(v["version"], schema["manifest"]["version"]);
    assert_eq!(v["plugin"], schema["manifest"]["id"]);
    let rows = v["results"].as_array().unwrap();
    assert!(rows.len() >= 13 && rows.len() <= 87);
    // Fixed rows keep their declared order; detail rows carry rank >= 1.
    let fixed: Vec<&str> = rows
        .iter()
        .filter(|r| r["rank"] == 0)
        .map(|r| r["kind"].as_str().unwrap())
        .collect();
    assert_eq!(fixed, FIXED_KINDS);
    let mut keys = std::collections::HashSet::new();
    for r in rows {
        assert!(keys.insert((r["kind"].as_str().unwrap(), r["rank"].as_u64().unwrap())));
        assert!(["ok", "notice", "risk", "unavailable"].contains(&r["status"].as_str().unwrap()));
        if let Some(label) = r["label"].as_str() {
            assert!(label.chars().count() <= 64);
            assert!(!label.chars().any(char::is_control));
        }
        if let Some(detail) = r["detail"].as_str() {
            assert!(detail.chars().count() <= 128);
            assert!(!detail.chars().any(char::is_control));
        }
        // Summary mode never returns a complete source address.
        if r["kind"] == "ssh_top" {
            let label = r["label"].as_str().unwrap();
            assert!(label.ends_with("/24") || label.ends_with("/64"), "{label}");
        }
        if r["status"] == "unavailable" {
            assert!(r["value"].is_null(), "unknown values stay null: {r}");
        }
    }
}

#[test]
fn full_report_runs() {
    let out = run(&["--json", "--hours", "1", "--detail", "full"]);
    assert!(out.status.success() && out.stderr.is_empty());
    assert!(out.stdout.len() <= 16384);
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    for r in v["results"].as_array().unwrap() {
        if r["kind"] == "ssh_top" {
            // Full mode labels are complete addresses.
            assert!(r["label"]
                .as_str()
                .unwrap()
                .parse::<std::net::IpAddr>()
                .is_ok());
        }
    }
}
