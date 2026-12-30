//! Synthetic transfers only. Tests exercise the real planner and serializer
//! without resolving hosts or connecting to a network.
use super::*;
use measure::{plan, run, Session};
use std::cell::{Cell, RefCell};

const ALL: &str = "cloudflare,tokyo,frankfurt,los_angeles,cn_north,cn_east,cn_south";

struct Mock<F>(F);
impl<F: Fn(Transfer, Instant, &mut u64) -> Result<Duration, Failure>> Session for Mock<F> {
    fn family(&self) -> &'static str {
        "6"
    }
    fn transfer(&self, s: Transfer, end: Instant, bytes: &mut u64) -> Result<Duration, Failure> {
        (self.0)(s, end, bytes)
    }
}

fn good(t: Transfer, _: Instant, bytes: &mut u64) -> Result<Duration, Failure> {
    *bytes = t.bytes();
    Ok(Duration::from_millis(50))
}

#[test]
fn strict_parameters_reject_bad_ids_duplicates_and_insufficient_budget() {
    let p = parse(&[]).unwrap();
    assert_eq!(p.targets, [TARGETS[0]]);
    assert_eq!(p.directions, [Download, Upload]);
    assert_eq!(p.family, "auto");
    assert_eq!(p.per_row_mib, 5);
    for bad in [
        vec!["--targets", "cloudflare,"],
        vec!["--targets", ""],
        vec!["--targets", "tokyo,tokyo"],
        vec!["--targets", "TOKYO"],
        vec!["--targets", "tokyo, cn_east"],
        vec!["--targets", "https://example.org"],
        vec!["--direction", ""],
        vec!["--direction", "auto"],
        vec!["--ip", "both"],
        vec!["--ip", "4", "--ip", "6"],
        vec!["--network-mib", "9"],
        vec!["--network-mib", "101"],
        vec!["--network-mib", "010"],
        vec!["--network-mib", "+11"],
        vec!["--network-mib", "15.0"],
        vec!["--network-mib", "18446744073709551616"],
        vec!["--network-mib"],
        vec!["--targets", ALL, "--network-mib", "13"],
    ] {
        assert!(parse(&bad).is_none(), "{bad:?}");
    }
    assert_eq!(
        parse(&["--targets", ALL, "--network-mib", "14"])
            .unwrap()
            .per_row_mib,
        1
    );
    assert_eq!(
        parse(&["--targets", ALL, "--direction", "download"])
            .unwrap()
            .per_row_mib,
        1
    );
}

#[test]
fn every_valid_budget_has_whole_mib_samples_and_never_overspends() {
    for budget in 10..=100u64 {
        for rows in 1..=14 {
            let mib = budget / rows;
            if mib == 0 {
                continue;
            }
            let split = plan(mib).collect::<Vec<_>>();
            assert_eq!(split.iter().sum::<u64>(), mib);
            assert_eq!(split.len() as u64, mib.div_ceil(8).max(3.min(mib)));
            assert!(split.iter().all(|&size| (1..=8).contains(&size)));
            assert!(split.windows(2).all(|w| w[0] >= w[1] && w[0] - w[1] <= 1));
            assert!(mib * rows <= budget);
        }
    }
    assert_eq!(plan(5).collect::<Vec<_>>(), [2, 2, 1]);
    assert_eq!(
        plan(100).collect::<Vec<_>>(),
        [8, 8, 8, 8, 8, 8, 8, 8, 8, 7, 7, 7, 7]
    );
}

#[test]
fn direction_order_reuses_one_session_and_preserves_time_for_later_rows() {
    let p = parse(&[
        "--targets",
        "tokyo,cloudflare",
        "--ip",
        "6",
        "--network-mib",
        "23",
    ])
    .unwrap();
    let mut opens = vec![];
    let calls = RefCell::new(vec![]);
    let start = Instant::now();
    let end = start + Duration::from_secs(40);
    let responses = run(&p, end, |target, family, _, _| {
        assert_eq!(family, "6");
        opens.push(target.id);
        Ok(Mock(|t: Transfer, deadline: Instant, b: &mut u64| {
            calls.borrow_mut().push((t, deadline));
            good(t, deadline, b)
        }))
    });
    assert_eq!(opens, ["tokyo", "cloudflare"]);
    assert_eq!(responses.len(), 4);
    assert_eq!(calls.borrow().len(), 12);
    for (i, row) in responses.iter().enumerate() {
        assert_eq!(row.target, opens[i / 2]);
        assert_eq!(row.direction, [Download, Upload][i % 2]);
        assert_eq!((row.status, row.reason, row.ip), ("ok", "none", "6"));
        assert_eq!((row.samples, row.bytes), (3, 5 * MIB));
        assert_eq!(row.mbps, Some(279.62));
        let calls = calls.borrow();
        let (_, deadline) = calls[i * 3];
        assert!(deadline <= end);
        assert!(calls[i * 3..i * 3 + 3]
            .iter()
            .all(|(t, d)| t.direction == row.direction && *d == deadline));
        if i != 0 {
            assert!(deadline > calls[i * 3 - 1].1)
        }
    }
    assert_eq!(responses.iter().map(|r| r.bytes).sum::<u64>(), 20 * MIB);
}

#[test]
fn interrupted_sample_records_partial_payload_and_excludes_its_speed() {
    let p = parse(&[]).unwrap();
    let down = Cell::new(0);
    let rows = run(&p, Instant::now() + SOFT_LIMIT, |_, _, _, _| {
        Ok(Mock(|s: Transfer, now: Instant, bytes: &mut u64| {
            if s.direction == Upload {
                return good(s, now, bytes);
            }
            down.set(down.get() + 1);
            if down.get() == 2 {
                *bytes = 321;
                return Err("timeout");
            }
            *bytes = s.bytes();
            Ok(Duration::from_secs(1))
        }))
    });
    assert_eq!(down.get(), 2);
    let d = &rows[0];
    assert_eq!(
        (d.status, d.reason, d.samples, d.bytes),
        ("partial", "timeout", 1, 2 * MIB + 321)
    );
    assert_eq!(d.mbps, Some(16.777));
    assert_eq!((rows[1].status, rows[1].bytes), ("ok", 5 * MIB));
}

#[test]
fn missing_or_invalid_response_never_produces_a_rate() {
    let p = parse(&[]).unwrap();
    let rows = run(&p, Instant::now() + SOFT_LIMIT, |_, _, _, _| {
        Ok(Mock(|t: Transfer, _: Instant, bytes: &mut u64| {
            *bytes = t.bytes();
            if t.direction == Upload {
                Err("http_error")
            } else {
                Ok(Duration::ZERO)
            }
        }))
    });
    for r in &rows {
        assert_eq!((r.status, r.samples, r.bytes), ("failed", 0, 2 * MIB));
        assert_eq!(r.mbps, None);
        assert!(r.elapsed_ms > 0);
    }
    assert_eq!(rows[0].reason, "invalid_response");
    assert_eq!(rows[1].reason, "http_error");
}

#[test]
fn failed_resolution_or_elapsed_deadline_cannot_trigger_transfers() {
    let p = parse(&["--targets", "tokyo,frankfurt,cn_north"]).unwrap();
    let mut count = 0;
    let rows = run::<https::Connection>(&p, Instant::now() + SOFT_LIMIT, |t, _, _, _| {
        count += 1;
        Err(match t.id {
            "tokyo" => "dns_failed",
            "frankfurt" => "no_public_address",
            _ => "unavailable",
        })
    });
    assert_eq!(count, 3);
    let expired = run::<https::Connection>(&p, Instant::now(), |_, _, _, _| {
        panic!("no DNS after deadline")
    });
    assert_eq!(expired.len(), 6);
    assert!(expired.iter().all(|row| row.reason == "timeout"));
    for row in rows.iter().chain(expired.iter()) {
        assert_eq!(
            (row.ip, row.status, row.samples, row.bytes, row.mbps),
            ("unknown", "failed", 0, 0, None)
        );
    }
}

#[test]
fn complete_report_is_single_line_and_never_includes_raw_endpoints() {
    let p = parse(&["--network-mib", "100", "--targets", ALL]).unwrap();
    let line = report(&p, |p, end| run(p, end, |_, _, _, _| Ok(Mock(good)))).unwrap();
    assert!(!line.contains('\n') && line.len() < OUTPUT_LIMIT);
    assert!(!line.contains("FEATHERPROBE") && !line.contains("speed.cloudflare.com"));
    let data: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(data["schema_version"], 1);
    assert_eq!(data["plugin"], ID);
    assert_eq!(data["version"], "0.2.0");
    let rows = data["results"].as_array().unwrap();
    assert_eq!(rows.len(), 14);
    assert!(rows.iter().all(|r| r.as_object().unwrap().len() == 9));
    let sum = rows
        .iter()
        .map(|r| r["elapsed_ms"].as_u64().unwrap())
        .sum::<u64>();
    assert!(sum <= data["duration_ms"].as_u64().unwrap());
    assert!(report(&p, |_, _| vec![]).is_none());
}

#[test]
fn throughput_uses_total_completed_time_instead_of_mean_of_sample_rates() {
    let durations = RefCell::new([1, 2, 3].into_iter());
    let rows = run(
        &parse(&["--direction", "download"]).unwrap(),
        Instant::now() + SOFT_LIMIT,
        |_, _, _, _| {
            Ok(Mock(|t: Transfer, _: Instant, bytes: &mut u64| {
                *bytes = t.bytes();
                Ok(Duration::from_secs(durations.borrow_mut().next().unwrap()))
            }))
        },
    );
    assert_eq!(rows[0].mbps, Some(13.981));
}

#[test]
fn community_target_choices_match_descriptor_and_only_allow_one_ipv4_download() {
    let draft: serde_json::Value =
        serde_json::from_str(include_str!("../plugin.draft.json")).unwrap();
    let ids = TARGETS.iter().map(|t| t.id).collect::<Vec<_>>();
    assert_eq!(draft["manifest"]["version"], VERSION);
    assert_eq!(
        draft["manifest"]["parameters"]["targets"]["choices"],
        serde_json::json!(ids)
    );
    assert_eq!(
        draft["report"]["fields"]["target"]["choices"],
        serde_json::json!(ids)
    );
    for (id, prefix) in [
        ("community_hk", "hk"),
        ("community_tokyo", "tyo"),
        ("community_sg", "sg"),
        ("community_la", "la"),
        ("community_fra", "fra"),
        ("community_uk", "uk"),
        ("community_us", "us"),
        ("community_fi", "fi"),
    ] {
        for family in ["auto", "4"] {
            let params = parse(&[
                "--targets",
                id,
                "--ip",
                family,
                "--direction",
                "download",
                "--network-mib",
                "100",
            ])
            .unwrap();
            assert_eq!(params.targets[0].backend, Backend::Community(prefix));
            let rows = run::<https::Connection>(
                &params,
                Instant::now() + SOFT_LIMIT,
                |target, ip, mib, _| {
                    assert_eq!((target.id, ip, mib), (id, family, 100));
                    Err("node_busy")
                },
            );
            assert_eq!(rows.len(), 1);
            let r = &rows[0];
            assert_eq!(
                (r.ip, r.status, r.reason, r.bytes, r.samples, r.mbps),
                ("unknown", "failed", "node_busy", 0, 0, None)
            );
        }
        assert!(parse(&["--targets", id, "--direction", "both"]).is_none());
        assert!(parse(&["--targets", id, "--direction", "download", "--ip", "6"]).is_none());
    }
}

#[test]
fn community_rejection_stops_without_replaying_or_reassigning_segments() {
    struct Node(Cell<usize>);
    impl Session for Node {
        fn family(&self) -> &'static str {
            "4"
        }
        fn transfer(&self, t: Transfer, _: Instant, bytes: &mut u64) -> Result<Duration, Failure> {
            assert_eq!(self.0.get(), t.index);
            self.0.set(t.index + 1);
            match t.index {
                0 => {
                    assert_eq!(t.mib, 4);
                    *bytes = t.bytes();
                    Ok(Duration::from_millis(250))
                }
                1 => {
                    assert_eq!(t.mib, 3);
                    Err("node_limited")
                }
                _ => panic!("no further segments"),
            }
        }
    }
    let opts = parse(&["--targets", "community_hk", "--direction", "download"]).unwrap();
    let rows = run(&opts, Instant::now() + SOFT_LIMIT, |_, _, _, _| {
        Ok(Node(Cell::new(0)))
    });
    assert_eq!(rows.len(), 1);
    let r = &rows[0];
    assert_eq!(
        (r.ip, r.status, r.reason, r.samples, r.bytes, r.mbps),
        ("4", "partial", "node_limited", 1, 4 * MIB, Some(134.218))
    );
}
