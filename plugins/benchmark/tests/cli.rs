use std::process::{Command, Output};
fn run(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_featherprobe-benchmark"))
        .env_clear()
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn metadata_and_validation() {
    assert_eq!(run(&["--version"]).stdout, b"featherprobe-benchmark 0.4.0\n");
    let help = String::from_utf8(run(&["--help"]).stdout).unwrap();
    assert!(help.contains("--disk-mib") && help.contains("--items"));
    assert!(help.contains("--cpu-threads 1-4") && help.contains("--memory-mode copy|deep"));
    assert!(
        help.contains("--disk-mode sequential|random4k|both") && help.contains("16 MiB of writes")
    );
    // Help must warn about the disk write and state the network budget.
    assert!(help.contains("temporary file") && help.contains("10 MiB combined"));
    for args in [
        vec![],
        vec!["--json", "--cpu-threads", "0"],
        vec!["--json", "--cpu-threads", "5"],
        vec!["--json", "--cpu-threads", "02"],
        vec!["--json", "--cpu-threads", "1", "--cpu-threads", "2"],
        vec!["--json", "--memory-mode", "deep "],
        vec!["--json", "--memory-mode", "copy", "--memory-mode", "deep"],
        vec!["--json", "--items", "memory", "--cpu-threads", "2"],
        vec!["--json", "--memory-mode", "deep", "--items", "cpu"],
        vec!["--json", "--disk-mode", "4k"],
        vec!["--json", "--disk-mode", "random4k "],
        vec!["--json", "--disk-mode", "both", "--disk-mode", "sequential"],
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
        serde_json::from_str(include_str!("../deep/plugin.draft.json")).unwrap();
    assert_eq!(v["version"], schema["manifest"]["version"]);
    assert_eq!(v["plugin"], schema["manifest"]["id"]);
    let rows = v["results"].as_array().unwrap();
    assert_eq!(rows.len(), 35);
    for (i, r) in rows.iter().enumerate() {
        assert_eq!(r["kind"], schema["report"]["fields"]["kind"]["choices"][i]);
        assert_eq!(r["rank"], 0);
    }
    let by_kind = |kind: &str| rows.iter().find(|r| r["kind"] == kind).unwrap();
    for row in &rows[30..] {
        assert!(row["value"].is_null());
        assert_eq!(row["status"], "unavailable");
        assert_eq!(row["note"], "not_selected");
    }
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
    assert_eq!(
        by_kind("disk_written_bytes")["value"],
        16.0 * 1024.0 * 1024.0
    );
    for r in rows.iter().filter(|r| {
        r["kind"] == "disk_io_mode" || r["kind"].as_str().unwrap().starts_with("random_")
    }) {
        assert!(
            r["value"].is_null() && r["note"] == "not_selected" && r["status"] == "unavailable"
        );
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
        let out = Command::new(env!("CARGO_BIN_EXE_featherprobe-benchmark"))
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
            "featherprobe-benchmark-{}-cli.tmp",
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

    #[test]
    fn random_modes_use_the_same_unlinked_file_and_never_exceed_the_write_budget() {
        for mode in ["random4k", "both"] {
            let path = std::env::temp_dir().join(format!(
                "featherprobe-benchmark-{}-{mode}.tmp",
                std::process::id()
            ));
            let file = OpenOptions::new()
                .create_new(true)
                .read(true)
                .write(true)
                .mode(0o600)
                .open(&path)
                .unwrap();
            remove_file(path).unwrap();
            #[cfg(target_os = "linux")]
            let flags = || {
                use std::os::fd::AsRawFd;
                // SAFETY: file is live and F_GETFL has no third argument.
                unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETFL) }
            };
            #[cfg(target_os = "linux")]
            let original = flags();
            let out = Command::new(env!("CARGO_BIN_EXE_featherprobe-benchmark"))
                .env_clear()
                .env("FEATHERPROBE_BENCHMARK_FD", "0")
                .env("TMPDIR", "/dev/null/unusable")
                .stdin(file.try_clone().unwrap())
                .args([
                    "--json",
                    "--items",
                    "disk",
                    "--cpu-threads",
                    "1",
                    "--memory-mode",
                    "copy",
                    "--disk-mib",
                    "16",
                    "--seconds",
                    "1",
                    "--disk-mode",
                    mode,
                    "--network-mib",
                    "500",
                    "--ip",
                    "6",
                ])
                .output()
                .unwrap();
            assert!(out.status.success() && out.stderr.is_empty() && out.stdout.len() <= 8192);
            assert_eq!(file.metadata().unwrap().len(), 16 * 1024 * 1024);
            #[cfg(target_os = "linux")]
            assert_eq!(flags(), original);
            let report: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
            let rows = report["results"].as_array().unwrap();
            assert_eq!(rows.len(), 35);
            let row = |kind: &str| rows.iter().find(|r| r["kind"] == kind).unwrap();
            assert_eq!(row("download_bytes")["note"], "not_selected");
            assert_eq!(row("upload_bytes")["note"], "not_selected");
            let tmpfs = row("disk_fs")["value"].as_f64() == Some(1.);
            if tmpfs || cfg!(not(target_os = "linux")) {
                assert_eq!(row("disk_io_mode")["note"], "buffered");
            }
            if mode == "random4k" || tmpfs {
                assert!(row("total_score")["value"].is_null());
                assert!(row("total_score")["note"]
                    .as_str()
                    .unwrap()
                    .contains("不计分"));
            }
            for direction in ["read", "write"] {
                let seq = row(&format!("disk_{direction}_mib_s"));
                if mode == "random4k" {
                    assert!(seq["value"].is_null() && seq["note"] == "not_selected");
                } else {
                    assert_eq!(seq["status"], "ok");
                }
                let ops = row(&format!("random_{direction}_ops"));
                let count = ops["value"].as_f64().unwrap();
                assert!(count > 0. && count <= 4096.);
                assert_eq!(ops["status"], if count == 4096. { "ok" } else { "partial" });
                let metric = |key: &str| {
                    row(&format!("random_{direction}_{key}"))["value"]
                        .as_f64()
                        .unwrap()
                };
                assert!(metric("iops") > 0.);
                assert!(metric("p95_us") <= metric("p99_us"));
            }
            let actual = row("disk_written_bytes")["value"].as_f64().unwrap();
            assert_eq!(
                actual,
                16. * 1024. * 1024. + 4096. * row("random_write_ops")["value"].as_f64().unwrap()
            );
            assert!(actual <= 32. * 1024. * 1024.);
        }
    }
}

#[test]
fn cpu_and_memory_deep_comparison_preserves_the_base_score() {
    let output = run(&[
        "--json",
        "--items",
        "cpu,memory",
        "--cpu-threads",
        "2",
        "--memory-mode",
        "deep",
        "--seconds",
        "1",
        "--disk-mib",
        "16",
        "--disk-mode",
        "both",
        "--ip",
        "auto",
        "--network-mib",
        "10",
    ]);
    assert!(output.status.success() && output.stderr.is_empty());
    assert!(output.stdout.len() <= 8192);
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let rows = report["results"].as_array().unwrap();
    assert_eq!(rows.len(), 35);
    let row = |kind: &str| rows.iter().find(|r| r["kind"] == kind).unwrap();
    let positive = |kind: &str| {
        assert_eq!(row(kind)["status"], "ok", "{kind}");
        let value = row(kind)["value"].as_f64().unwrap();
        assert!(value > 0.0, "{kind}");
        value
    };
    let cpu = positive("cpu_score").min(3000.);
    let copy = (positive("memory_mib_s") / 10.).min(3000.);
    let total = row("total_score");
    assert_eq!(total["status"], "partial");
    assert!((total["value"].as_f64().unwrap() - (2. * cpu + copy) / 3.).abs() <= 0.02);
    positive("cpu_ops");
    if row("cpu_threads")["value"].is_null() {
        // A single allowed CPU or local thread limits can prevent a run.
        let cause = row("cpu_threads")["note"].as_str().unwrap();
        assert!(matches!(
            cause,
            "insufficient_cpus" | "thread_unavailable" | "affinity_unknown"
        ));
        assert_eq!(row("cpu_multi_ops")["note"], cause);
        assert!(row("cpu_multi_ops")["value"].is_null());
    } else {
        assert_eq!(positive("cpu_threads"), 2.);
        positive("cpu_multi_ops");
    }
    for kind in [
        "memory_read_mib_s",
        "memory_write_mib_s",
        "memory_latency_ns",
    ] {
        positive(kind);
    }
    assert_eq!(row("download_bytes")["note"], "not_selected");
    assert_eq!(row("disk_written_bytes")["note"], "not_selected");
}
