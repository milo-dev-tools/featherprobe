use std::process::{Command, Output};
fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nodepulse-load"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn metadata_and_validation() {
    assert_eq!(run(&["--version"]).stdout, b"nodepulse-load 0.2.0\n");
    assert!(String::from_utf8(run(&["--help"]).stdout)
        .unwrap()
        .contains("--processes"));
    for args in [
        vec![],
        vec!["--json", "--seconds", "01"],
        vec!["--json", "--seconds", "3"],
        vec!["--json", "--seconds", "0"],
        vec!["--json", "--processes", "all"],
        vec!["--json", "--processes", "top", "--processes", "summary"],
        vec!["--json", "--seconds", "2", "--seconds", "1"],
        vec!["--json", "--windows", "1"],
        vec!["--json", "--processes"],
        vec!["--json", "--path", "/proc"],
        vec!["--processes", "summary"],
    ] {
        let out = run(&args);
        assert_eq!(out.status.code(), Some(2));
        assert!(out.stdout.is_empty());
    }
}

#[test]
fn summary_has_no_process_identifiers() {
    let out = run(&["--json", "--processes", "summary", "--seconds", "1"]);
    assert!(out.status.success() && out.stderr.is_empty());
    assert!(out.stdout.len() <= 4096 && out.stdout.ends_with(b"\n"));
    assert_eq!(out.stdout.iter().filter(|b| **b == b'\n').count(), 1);
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let schema: serde_json::Value =
        serde_json::from_str(include_str!("../plugin.draft.json")).unwrap();
    assert_eq!(v["version"], schema["manifest"]["version"]);
    assert_eq!(v["plugin"], schema["manifest"]["id"]);
    let rows = v["results"].as_array().unwrap();
    assert_eq!(rows.len(), 22);
    for (i, r) in rows.iter().enumerate() {
        assert_eq!(r["kind"], schema["report"]["fields"]["kind"]["choices"][i]);
        assert!(r["pid"].is_null() && r["name"].is_null() && r["rank"] == 0);
        if i >= 20 {
            assert!(r["value"].is_null());
        }
    }
}
