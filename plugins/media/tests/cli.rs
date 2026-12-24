use std::process::Command;

#[test]
fn list_is_machine_readable() {
    let out = Command::new(env!("CARGO_BIN_EXE_featherprobe-media"))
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
    let out = Command::new(env!("CARGO_BIN_EXE_featherprobe-media"))
        .args(["--services", "unknown"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(out.stdout.is_empty() && !out.stderr.is_empty());
}

#[test]
#[ignore = "contacts public services, explicitly opt in with --ignored"]
fn check_json_contract() {
    let out = Command::new(env!("CARGO_BIN_EXE_featherprobe-media"))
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

#[test]
fn version_help_and_fixed_arguments_do_not_require_network() {
    let cli = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_featherprobe-media"))
            .args(args)
            .output()
            .unwrap()
    };
    let version = cli(&["--version"]);
    assert!(version.status.success());
    assert_eq!(version.stdout, b"featherprobe-media 0.2.1\n");
    let help = cli(&["--help"]);
    assert!(help.status.success());
    let text = String::from_utf8(help.stdout).unwrap();
    assert!(text.contains("Anonymous HTTPS") && text.contains("DNS"));
    for args in [
        ["--url", "https://example.invalid"],
        ["--services", "https://example.invalid"],
        ["--token", "unused"],
        ["--cookie", "unused"],
        ["--jobs", "4"],
        ["--timeout", "16"],
        ["--ip", "127.0.0.1"],
    ] {
        let result = cli(&args);
        assert_eq!(result.status.code(), Some(2));
        assert!(result.stdout.is_empty());
    }
}
