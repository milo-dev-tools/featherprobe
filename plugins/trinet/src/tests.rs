use super::*;
use probe::Outcome::*;
use serde_json::{json, Value};

fn target() -> Target {
    Target {
        region: "bj",
        carrier: "ct",
        ip: "4",
    }
}

#[test]
fn defaults_and_allowlists_match_the_development_manifest() {
    let draft: Value = serde_json::from_str(include_str!("../plugin.draft.json")).unwrap();
    let p = &draft["manifest"]["parameters"];
    assert_eq!(p["regions"]["choices"], json!(REGIONS));
    assert_eq!(p["carriers"]["choices"], json!(CARRIERS));
    assert_eq!(p["regions"]["default"], json!(DEFAULT_REGIONS));
    let opts = parse(&[]).unwrap();
    assert_eq!((opts.samples, opts.targets.len()), (3, 9));
    let actual = run(opts, |targets, n, _| {
        targets
            .iter()
            .map(|&t| summarize(t, &[DnsFailed], n))
            .collect()
    })
    .unwrap();
    let actual: Value = serde_json::from_str(&actual).unwrap();
    let sample: Value = serde_json::from_str(include_str!("../report.example.json")).unwrap();
    assert_eq!(actual["plugin"], sample["plugin"]);
    assert_eq!(actual["version"], sample["version"]);
    for (i, row) in actual["results"].as_array().unwrap().iter().enumerate() {
        for key in ["region", "carrier", "ip"] {
            assert_eq!(row[key], sample["results"][i][key]);
        }
    }
}

#[test]
fn restricted_target_set_and_custom_order() {
    let p = parse(&[
        "--ip",
        "6",
        "--samples",
        "5",
        "--regions",
        "xz,nx",
        "--carriers",
        "cm,cu",
    ])
    .unwrap();
    assert_eq!(p.samples, 5);
    let keys: Vec<_> = p
        .targets
        .iter()
        .map(|t| (t.region, t.carrier, t.ip))
        .collect();
    assert_eq!(
        keys,
        [
            ("xz", "cm", "6"),
            ("xz", "cu", "6"),
            ("nx", "cm", "6"),
            ("nx", "cu", "6")
        ]
    );
    for args in [
        vec!["--regions", "bj,bj"],
        vec!["--regions", "bj,"],
        vec!["--regions", ""],
        vec!["--regions", "BJ"],
        vec!["--regions", "localhost"],
        vec!["--regions", "bj.example"],
        vec!["--carriers", "cu,cu"],
        vec!["--carriers", "ct, cm"],
        vec!["--ip", "auto"],
        vec!["--ip", "4", "--ip", "6"],
        vec!["--samples", "03"],
        vec!["--samples", "2"],
        vec!["--samples", "6"],
        vec!["--url", "https://example.com"],
        vec!["--port", "8080"],
        vec!["--samples"],
    ] {
        assert!(parse(&args).is_none(), "{args:?}");
    }
}

#[test]
fn timing_statistics_respect_sample_order_and_missing_values() {
    let row = summarize(target(), &[Success(20.), Success(10.), Success(40.)], 3);
    assert_eq!(row.status, "ok");
    assert_eq!(
        (row.min_ms, row.median_ms, row.max_ms, row.jitter_ms),
        (Some(10.), Some(20.), Some(40.), Some(20.))
    );
    let row = summarize(
        target(),
        &[Success(42.), Timeout, Success(48.), Refused, Unreachable],
        5,
    );
    assert_eq!(
        (
            row.status,
            row.successful,
            row.attempts,
            row.timeouts,
            row.refused,
            row.unreachable
        ),
        ("partial", 2, 5, 1, 1, 1)
    );
    assert_eq!((row.median_ms, row.jitter_ms), (Some(45.), Some(6.)));
    let row = summarize(target(), &[Success(1.234), Timeout, Deadline], 3);
    assert_eq!(
        (row.median_ms, row.jitter_ms, row.attempts),
        (Some(1.23), None, 2)
    );
    assert_eq!(row.status, "partial");
}

#[test]
fn failures_do_not_manufacture_latency_or_timeouts() {
    for (event, status) in [
        (DnsFailed, "dns_failed"),
        (NoPublicAddress, "no_public_address"),
        (Deadline, "deadline"),
        (Unavailable, "unavailable"),
    ] {
        let row = summarize(target(), &[event], 3);
        assert_eq!((row.status, row.attempts, row.timeouts), (status, 0, 0));
        assert_eq!(
            (row.min_ms, row.median_ms, row.max_ms, row.jitter_ms),
            (None, None, None, None)
        );
    }
    for (event, status) in [
        (Timeout, "timeout"),
        (Refused, "refused"),
        (Unreachable, "unreachable"),
    ] {
        let row = summarize(target(), &[event; 3], 3);
        assert_eq!(
            (row.status, row.attempts, row.successful, row.median_ms),
            (status, 3, 0, None)
        );
    }
    assert_eq!(
        summarize(target(), &[Timeout, Refused, Unreachable], 3).status,
        "unavailable"
    );
}

#[test]
fn national_report_fits_the_strict_stdout_budget_and_has_no_addresses() {
    let regions = REGIONS.join(",");
    for family in ["4", "6"] {
        let p = parse(&["--regions", &regions, "--ip", family, "--samples", "5"]).unwrap();
        let line = run(p, |targets, samples, _| {
            targets
                .iter()
                .map(|&t| {
                    summarize(
                        t,
                        &[
                            Success(1150.55),
                            Success(12.42),
                            Timeout,
                            Unreachable,
                            Refused,
                        ],
                        samples,
                    )
                })
                .collect()
        })
        .unwrap();
        assert!(line.len() < OUTPUT_LIMIT && !line.contains('\n') && !line.contains("zstatic"));
        let rows = serde_json::from_str::<Value>(&line).unwrap()["results"].take();
        assert_eq!(rows.as_array().unwrap().len(), 93);
        assert!(rows
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["ip"] == family && r.as_object().unwrap().len() == 13));
    }
}
