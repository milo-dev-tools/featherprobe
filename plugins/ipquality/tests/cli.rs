use std::process::{Command, Output};
fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nodepulse-ipquality"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn metadata_and_validation() {
    assert_eq!(run(&["--version"]).stdout, b"nodepulse-ipquality 0.1.0\n");
    let help = String::from_utf8(run(&["--help"]).stdout).unwrap();
    assert!(help.contains("ScoreIP") && help.contains("不接受 IP 输入"));
    // No IP input is accepted in any form.
    for args in [
        vec![],
        vec!["--json", "--ip", "203.0.113.7"],
        vec!["--json", "203.0.113.7"],
        vec!["--json", "--detail", "full"],
        vec!["--json", "--json"],
        vec!["--pretty"],
    ] {
        let out = run(&args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty(), "{args:?}");
    }
}
