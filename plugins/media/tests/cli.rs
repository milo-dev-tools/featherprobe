use std::process::Command;

#[test]
fn list_is_machine_readable() {
    let out = Command::new(env!("CARGO_BIN_EXE_nodepulse-media"))
        .arg("--list")
        .output()
        .unwrap();
    assert!(out.status.success() && out.stderr.is_empty());
    let services: Vec<String> = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(services.len(), 10);
    for s in ["netflix", "chatgpt", "youtube_premium"] {
        assert!(services.iter().any(|id| id == s));
    }
}
#[test]
fn bad_arguments_never_pollute_stdout() {
    let out = Command::new(env!("CARGO_BIN_EXE_nodepulse-media"))
        .args(["--services", "unknown"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty() && !out.stderr.is_empty());
}

#[test]
#[ignore = "contacts public services, explicitly opt in with --ignored"]
fn check_json_contract() {
    let out = Command::new(env!("CARGO_BIN_EXE_nodepulse-media"))
        .args([
            "--json",
            "--services",
            "spotify,netflix",
            "--jobs",
            "1",
            "--timeout",
            "4",
        ])
        .output()
        .unwrap();
    assert!(out.status.success() && out.stderr.is_empty());
    assert_eq!(out.stdout.iter().filter(|c| **c == b'\n').count(), 1);
    let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(report["schema_version"], 1);
    let rows = report["results"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    for (i, r) in rows.iter().enumerate() {
        assert_eq!(r["service"], ["spotify", "netflix"][i / 2]);
        assert_eq!(r["ip_version"], [4, 6][i % 2]);
        assert!(matches!(
            r["status"].as_str(),
            Some("reachable" | "restricted" | "unknown" | "network_error")
        ));
        assert!(r["reason"].is_string());
    }
}
