//! Metadata and local settings only. No external check is ever launched.
use std::process::{Command, Output};
fn cli(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-netdiag"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}
#[test]
fn metadata_and_local_only_are_offline() {
    assert_eq!(cli(&["--version"]).stdout, b"featherprobe-netdiag 0.1.0\n");
    assert_eq!(cli(&["--list"]).stdout, b"[\"local\",\"bgp\",\"nat\"]\n");
    let help = String::from_utf8(cli(&["--help"]).stdout).unwrap();
    assert!(help.contains("local only") && help.contains("--ip"));
    for args in [
        vec!["--json"],
        vec!["--json", "--ip", "6", "--checks", "local"],
    ] {
        let output = cli(&args);
        assert!(output.status.success() && output.stderr.is_empty());
        assert_eq!(output.stdout.last(), Some(&b'\n'));
        assert_eq!(output.stdout.iter().filter(|&&b| b == b'\n').count(), 1);
        let data: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let rows = data["results"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        for (i, r) in rows.iter().enumerate() {
            assert_eq!(r["kind"], ["congestion", "available", "qdisc"][i]);
            assert_eq!(r["source"], "procfs");
            assert_eq!(r["ip"], "system");
            if !cfg!(target_os = "linux") {
                assert_eq!(r["reason"], "unsupported")
            }
        }
    }
}
#[test]
fn invalid_arguments_return_two_and_do_not_echo_user_input() {
    for args in [
        vec![],
        vec!["--json", "--checks", "bgp,private.invalid"],
        vec!["--json", "--target", "private.invalid"],
        vec!["--json", "--ip", "private.invalid"],
        vec!["--json", "--checks", "nat,nat"],
        vec!["--json", "--ip", "6", "--ip", "4"],
    ] {
        let output = cli(&args);
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        assert!(!String::from_utf8(output.stderr)
            .unwrap()
            .contains("private"));
    }
}
