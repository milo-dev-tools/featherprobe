use std::process::{Command, Output};

fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-load"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

fn success(args: &[&str]) -> String {
    let output = run(args);
    assert!(output.status.success() && output.stderr.is_empty());
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn offline_metadata() {
    assert_eq!(success(&["--version"]), "featherprobe-load 0.1.0\n");
    assert!(success(&["--help"]).contains("--windows"));
}

#[test]
fn one_line_in_requested_order() {
    let all = success(&["--json"]);
    assert!(all.starts_with(r#"{"schema_version":1,"plugin":"featherprobe-load","version":"0.1.0","#));
    assert!(all.ends_with("]}\n"));
    assert_eq!(all.lines().count(), 1);
    assert_eq!(all.matches("\"window_min\":").count(), 3);
    let subset = success(&["--json", "--windows", "15,1"]);
    assert_eq!(subset.matches("\"window_min\":").count(), 2);
    assert!(subset.find("\"window_min\":15,").unwrap() < subset.find("\"window_min\":1,").unwrap());
    if !cfg!(target_os = "linux") {
        assert_eq!(subset.matches(r#""load":null,"status":"unavailable""#).count(), 2);
    }
}

#[test]
fn rejects_invalid_input_without_echoing_arguments() {
    for args in [
        &[][..],
        &["--unknown"],
        &["--version", "--json"],
        &["--help", "--windows", "1"],
        &["--windows", "1"],
        &["--json", "--json"],
        &["--json", "--windows"],
        &["--json", "--windows", "1", "--windows", "5"],
        &["--json", "--windows", ""],
        &["--json", "--windows", "1,1"],
        &["--json", "--windows", "5,"],
        &["--json", "--windows", "01"],
        &["--json", "--windows", "private-input"],
    ] {
        let output = run(args);
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&output.stderr).contains("private-input"));
    }
}
