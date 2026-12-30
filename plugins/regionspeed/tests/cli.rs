//! No public connection. Only metadata, rejected input or an absent local
//! LibreSpeed configuration can run through this integration test.
use std::process::{Command, Output};
const ID: &str = env!("CARGO_BIN_EXE_featherprobe-regionspeed");

fn cli(args: &[&str]) -> Output {
    Command::new(ID).env_clear().args(args).output().unwrap()
}

#[test]
fn offline_metadata_is_machine_readable() {
    assert_eq!(
        cli(&["--version"]).stdout,
        b"featherprobe-regionspeed 0.2.0\n"
    );
    let ids: Vec<String> = serde_json::from_slice(&cli(&["--list"]).stdout).unwrap();
    assert_eq!(
        ids,
        [
            "cloudflare",
            "tokyo",
            "frankfurt",
            "los_angeles",
            "cn_north",
            "cn_east",
            "cn_south",
            "community_hk",
            "community_tokyo",
            "community_sg",
            "community_la",
            "community_fra",
            "community_uk",
            "community_us",
            "community_fi"
        ]
    );
    let help = String::from_utf8(cli(&["--help"]).stdout).unwrap();
    assert!(help.contains("--network-mib") && help.contains("--targets"));
}

#[test]
fn invalid_input_never_prints_a_report_or_echoes_an_address() {
    for args in [
        vec![],
        vec!["--json", "--targets", "secret.invalid"],
        vec!["--json", "--url", "secret.invalid"],
        vec!["--json", "--network-mib", "101"],
        vec!["--json", "--ip", "6", "--ip", "6"],
        vec!["--json", "--direction", "test"],
        vec!["--json", "--targets", "community_hk"],
        vec![
            "--json",
            "--targets",
            "community_hk",
            "--direction",
            "upload",
        ],
        vec![
            "--json",
            "--targets",
            "community_hk",
            "--direction",
            "download",
            "--ip",
            "6",
        ],
        vec![
            "--json",
            "--targets",
            "tokyo,community_hk",
            "--direction",
            "download",
        ],
        vec![
            "--json",
            "--targets",
            "community_hk,community_la",
            "--direction",
            "download",
        ],
        vec![
            "--json",
            "--targets",
            "cloudflare,tokyo,frankfurt,los_angeles,cn_north,cn_east,cn_south",
        ],
    ] {
        let out = cli(&args);
        assert_eq!(out.status.code(), Some(2));
        assert!(out.stdout.is_empty());
        assert!(!String::from_utf8(out.stderr).unwrap().contains("secret"));
    }
}

#[test]
fn no_local_host_and_invalid_host_return_unavailable_without_network() {
    let args = [
        "--json",
        "--targets",
        "cn_east,cn_south,cn_north",
        "--ip",
        "4",
        "--direction",
        "both",
        "--network-mib",
        "10",
    ];
    let out = Command::new(ID)
        .env_clear()
        .env(
            "FEATHERPROBE_SPEED_CN_SOUTH",
            "https://secret.invalid:8123/",
        )
        .env("FEATHERPROBE_SPEED_CN_NORTH", "127.0.0.1")
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success() && out.stderr.is_empty());
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(text.ends_with('\n') && text.lines().count() == 1);
    assert!(!text.contains("secret") && !text.contains("127.0.0.1"));
    let data: serde_json::Value = serde_json::from_str(&text).unwrap();
    let rows = data["results"].as_array().unwrap();
    assert_eq!(rows.len(), 6);
    for (i, r) in rows.iter().enumerate() {
        assert_eq!(r["target"], ["cn_east", "cn_south", "cn_north"][i / 2]);
        assert_eq!(r["direction"], ["download", "upload"][i % 2]);
        assert_eq!(r["ip"], "unknown");
        assert_eq!(r["status"], "failed");
        assert_eq!(r["reason"], "unavailable");
        assert_eq!(r["samples"], 0);
        assert_eq!(r["bytes"], 0);
        assert!(r["mbps"].is_null());
    }
}
