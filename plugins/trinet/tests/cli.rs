//! These invocations must all terminate before resolving any target.
use std::process::{Command, Output};
fn cli(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-trinet"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn offline_metadata() {
    assert_eq!(cli(&["--version"]).stdout, b"featherprobe-trinet 0.1.0\n");
    let list = serde_json::from_slice::<Vec<String>>(&cli(&["--list"]).stdout).unwrap();
    assert_eq!(list.len(), 31);
    assert!(String::from_utf8(cli(&["--help"]).stdout)
        .unwrap()
        .contains("--carriers"));
}

#[test]
fn invalid_arguments_never_print_a_report_or_echo_user_input() {
    for args in [
        vec![],
        vec!["--json", "--regions", "secret.invalid"],
        vec!["--json", "--ip", "4", "--ip", "4"],
        vec!["--json", "--target", "127.0.0.1"],
        vec!["--json", "--samples", "6"],
        vec!["--json", "--carriers", "ct,ct"],
    ] {
        let out = cli(&args);
        assert_eq!(out.status.code(), Some(2));
        assert!(out.stdout.is_empty());
        assert!(!String::from_utf8(out.stderr).unwrap().contains("secret"));
    }
}
