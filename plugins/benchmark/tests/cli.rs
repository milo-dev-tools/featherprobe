use std::process::{Command, Output};
fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_nodepulse-benchmark"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn metadata_and_validation() {
    assert_eq!(run(&["--version"]).stdout, b"nodepulse-benchmark 0.2.0\n");
    let help = String::from_utf8(run(&["--help"]).stdout).unwrap();
    assert!(help.contains("--disk-mib") && help.contains("--items"));
    // Help must warn about the disk write and state the network budget.
    assert!(help.contains("temporary file") && help.contains("10 MiB combined"));
    for args in [
        vec![],
        vec!["--json", "--disk-mib", "15"],
        vec!["--json", "--disk-mib", "257"],
        vec!["--json", "--disk-mib", "064"],
        vec!["--json", "--seconds", "0"],
        vec!["--json", "--seconds", "6"],
        vec!["--json", "--seconds", "02"],
        vec!["--json", "--items", "cpu,cpu"],
        vec!["--json", "--items", "network", "--network-mib", "501"],
        vec!["--json", "--items", ""],
        vec!["--json", "--disk-mib", "64", "--disk-mib", "32"],
        vec!["--json", "--path", "/tmp"],
        vec!["--json", "--seconds"],
        vec!["--disk-mib", "64"],
        vec!["--version", "--json"],
    ] {
        let out = run(&args);
        assert_eq!(out.status.code(), Some(2), "{args:?}");
        assert!(out.stdout.is_empty(), "{args:?}");
    }
}

#[test]
fn disk_only_report_shape() {
    // Smallest allowed file; env_clear means TMPDIR is unset, so /tmp is used.
    let out = run(&[
        "--json",
        "--items",
        "disk",
        "--disk-mib",
        "16",
        "--seconds",
        "1",
    ]);
    assert!(out.status.success() && out.stderr.is_empty());
    assert!(out.stdout.len() <= 8192 && out.stdout.ends_with(b"\n"));
    assert_eq!(out.stdout.iter().filter(|b| **b == b'\n').count(), 1);
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let schema: serde_json::Value =
        serde_json::from_str(include_str!("../plugin.draft.json")).unwrap();
    assert_eq!(v["version"], schema["manifest"]["version"]);
    assert_eq!(v["plugin"], schema["manifest"]["id"]);
    let rows = v["results"].as_array().unwrap();
    assert_eq!(rows.len(), 18);
    for (i, r) in rows.iter().enumerate() {
        assert_eq!(r["kind"], schema["report"]["fields"]["kind"]["choices"][i]);
        assert_eq!(r["rank"], 0);
    }
    let by_kind = |kind: &str| rows.iter().find(|r| r["kind"] == kind).unwrap();
    // Unselected items stay unavailable.
    for kind in [
        "cpu_score",
        "cpu_ops",
        "memory_mib_s",
        "download_mbps",
        "upload_mbps",
        "download_bytes",
        "ip_version",
    ] {
        assert_eq!(by_kind(kind)["status"], "unavailable", "{kind}");
        assert!(by_kind(kind)["value"].is_null(), "{kind}");
    }
    // A disk-only total, when present, is partial by construction.
    let total = by_kind("total_score");
    if !total["value"].is_null() {
        assert_eq!(total["status"], "partial");
        let note = total["note"].as_str().unwrap();
        assert!(note.contains("CPU") && note.contains("配额"));
        assert!(!note.contains("/sys/") && !note.contains("/proc/"));
        assert_eq!(by_kind("disk_file_mib")["value"], 16.0);
    }
}

#[cfg(unix)]
mod agent {
    use std::fs::{remove_file, File, OpenOptions};
    use std::os::unix::fs::OpenOptionsExt;
    use std::process::Command;

    fn invoke(fd: &str, stdin: &File, items: &str) -> serde_json::Value {
        let out = Command::new(env!("CARGO_BIN_EXE_nodepulse-benchmark"))
            .env_clear()
            .env("FEATHERPROBE_BENCHMARK_FD", fd)
            .env("TMPDIR", "/dev/null/unusable")
            .stdin(stdin.try_clone().unwrap())
            .args([
                "--json",
                "--items",
                items,
                "--disk-mib",
                "16",
                "--seconds",
                "1",
            ])
            .output()
            .unwrap();
        assert!(out.status.success() && out.stderr.is_empty());
        let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        report["results"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["kind"] == "disk_file_mib")
            .unwrap()
            .clone()
    }

    #[test]
    fn only_write_to_an_empty_unlinked_file_on_stdin_when_disk_selected() {
        let path = std::env::temp_dir().join(format!(
            "nodepulse-benchmark-{}-cli.tmp",
            std::process::id()
        ));
        let file = OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        let read_only = File::open(&path).unwrap();
        // Refuse a named file even if it is empty and writable.
        assert_eq!(invoke("0", &file, "disk")["note"], "invalid_scratch");
        remove_file(path).unwrap();
        for fd in ["", "3", "00", "/tmp"] {
            assert_eq!(invoke(fd, &file, "disk")["note"], "invalid_scratch");
        }
        assert_eq!(invoke("0", &read_only, "disk")["note"], "invalid_scratch");
        assert_eq!(invoke("0", &file, "cpu")["note"], "not_selected");
        assert_eq!(file.metadata().unwrap().len(), 0);
        let result = invoke("0", &file, "disk");
        assert_eq!(result["status"], "ok", "{result}");
        assert_eq!(result["value"], 16.0);
        assert_eq!(file.metadata().unwrap().len(), 16 * 1024 * 1024);
        // A descriptor from an earlier run is no longer valid.
        assert_eq!(invoke("0", &file, "disk")["note"], "invalid_scratch");
    }
}
