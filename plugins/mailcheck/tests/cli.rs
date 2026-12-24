//! Exercise metadata and bad arguments only. Valid check runs use mock
//! transports in src/tests.rs, so cargo test never contacts a service.
use std::process::{Command, Output};

fn cli(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-mailcheck"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn offline_metadata() {
    assert_eq!(cli(&["--version"]).stdout, b"featherprobe-mailcheck 0.1.0\n");
    assert_eq!(
        cli(&["--list"]).stdout,
        b"[\"smtp\",\"dns\",\"reputation\"]\n"
    );
    let help = String::from_utf8(cli(&["--help"]).stdout).unwrap();
    assert!(help.contains("smtp only, IPv4"));
    assert!(help.contains("No SMTP commands"));
    assert!(help.contains("ipify"));
}

#[test]
fn invalid_arguments_return_two_and_do_not_echo_user_input() {
    for args in [
        vec![],
        vec!["--json", "--checks"],
        vec!["--json", "--checks", ""],
        vec!["--json", "--checks", "SMTP"],
        vec!["--json", "--checks", "smtp,"],
        vec!["--json", "--checks", "dns, reputation"],
        vec!["--json", "--checks", "smtp,smtp"],
        vec!["--json", "--checks", "dns", "--checks", "reputation"],
        vec!["--json", "--checks", "smtp,private.invalid"],
        vec!["--json", "--target", "private.invalid"],
        vec!["--json", "--port", "25"],
        vec!["--json", "--ip", "127.0.0.1"],
        vec!["--json", "--ip", "6", "--ip", "4"],
        vec!["--json", "--ip", "4", "--checks", "dns", "--help"],
    ] {
        let output = cli(&args);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        assert_eq!(
            output.stderr,
            b"Invalid arguments. Run featherprobe-mailcheck --help\n"
        );
    }
}
