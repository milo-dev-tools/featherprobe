use std::process::{Command, Output};
fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-ipquality"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn metadata_and_validation() {
    assert_eq!(run(&["--version"]).stdout, b"featherprobe-ipquality 0.2.0\n");
    let help = String::from_utf8(run(&["--help"]).stdout).unwrap();
    assert!(help.contains("不接受 IP 输入"));
    for service in ["ScoreIP", "IP99", "FFraud", "ipto", "IPinfo", "ipify"] {
        assert!(help.contains(service));
    }
    assert!(help.contains("无需令牌"));
    // No IP input is accepted in any form.
    for args in [
        vec![],
        vec!["--json", "--ip", "203.0.113.7"],
        vec!["--json", "203.0.113.7"],
        vec!["--json", "--detail", "full"],
        vec!["--json", "--host", "localhost"],
        vec!["--json", "--port", "443"],
        vec!["--json", "--source", "IP99"],
        vec!["--json", "--json"],
        vec!["--json", "--token", "never-used"],
        vec!["--json", "--url", "https://ipinfo.io/json"],
        vec!["--pretty"],
    ] {
        let out = run(&args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty(), "{args:?}");
    }
}
