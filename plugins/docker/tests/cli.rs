use std::process::{Command, Output};
fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-docker"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn metadata_and_validation() {
    assert_eq!(run(&["--version"]).stdout, b"featherprobe-docker 0.1.0\n");
    let help = String::from_utf8(run(&["--help"]).stdout).unwrap();
    assert!(help.contains("--detail") && help.contains("--seconds"));
    for args in [
        vec![],
        vec!["--json", "--seconds", "01"],
        vec!["--json", "--seconds", "3"],
        vec!["--json", "--seconds", "0"],
        vec!["--json", "--detail", "all"],
        vec!["--json", "--detail", "full", "--detail", "summary"],
        vec!["--json", "--seconds", "2", "--seconds", "1"],
        vec!["--json", "--processes", "top"],
        vec!["--json", "--detail"],
        vec!["--json", "--path", "/var/run/docker.sock"],
        vec!["--detail", "summary"],
    ] {
        let out = run(&args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty(), "{args:?}");
    }
}

#[test]
fn summary_report_shape() {
    let out = run(&["--json", "--detail", "summary", "--seconds", "1"]);
    assert!(out.status.success() && out.stderr.is_empty());
    assert!(out.stdout.len() <= 16384 && out.stdout.ends_with(b"\n"));
    assert_eq!(out.stdout.iter().filter(|b| **b == b'\n').count(), 1);
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let schema: serde_json::Value =
        serde_json::from_str(include_str!("../plugin.draft.json")).unwrap();
    assert_eq!(v["version"], schema["manifest"]["version"]);
    assert_eq!(v["plugin"], schema["manifest"]["id"]);
    assert_eq!(v["schema_version"], 1);
    let rows = v["results"].as_array().unwrap();
    // Summary detail returns exactly the seven fixed rows, in order.
    let kinds = ["summary", "containers", "running", "empty", "memory_total_mib", "dockerd", "alert"];
    assert_eq!(rows.len(), kinds.len());
    for (row, kind) in rows.iter().zip(kinds) {
        assert_eq!(row["kind"], kind);
        assert_eq!(row["rank"], 0);
        assert!(row["id"].is_null());
        // Every row carries exactly the declared fields.
        assert_eq!(row.as_object().unwrap().len(), 9);
    }
}

#[test]
fn full_report_shape() {
    let out = run(&["--json"]);
    assert!(out.status.success() && out.stderr.is_empty());
    assert!(out.stdout.len() <= 16384 && out.stdout.ends_with(b"\n"));
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let rows = v["results"].as_array().unwrap();
    assert!((7..=71).contains(&rows.len()));
    for (i, row) in rows.iter().enumerate() {
        if i < 7 {
            assert_eq!(row["rank"], 0);
        } else {
            assert_eq!(row["kind"], "container");
            assert_eq!(row["rank"], i - 6);
            // Only the 12-character short ID is reported.
            assert_eq!(row["id"].as_str().unwrap().len(), 12);
        }
    }
}
