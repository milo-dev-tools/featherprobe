use super::*;

fn deadline() -> Instant {
    Instant::now() + Duration::from_secs(45)
}

#[test]
fn invalid_or_expired_configuration_never_needs_dns() {
    for (budget, family) in [
        (9, "4"),
        (501, "auto"),
        (u64::MAX, "6"),
        (10, "https://test"),
    ] {
        let m = measure(budget, family, deadline());
        assert_eq!(m.error, Some("invalid_params"));
        assert_eq!(m.download.bytes + m.upload.bytes, 0);
        assert!(m.ip_version.is_none());
    }
    let m = measure(10, "auto", Instant::now());
    assert_eq!(m.upload.error, Some("timeout"));
    assert!(m.download.samples.is_empty());
}

#[test]
fn warmup_is_free_and_excluded_from_median_and_adjacent_jitter() {
    let mut delays = [2000, 30, 10, 40, 20, 15].into_iter();
    let m = run(10 * MIB, deadline(), |t, _, bytes| match t {
        Transfer::Download(0) => Ok(Duration::from_millis(delays.next().unwrap())),
        Transfer::Download(n) | Transfer::Upload(n) => {
            *bytes += n;
            Ok(Duration::from_secs(1))
        }
    });
    assert_eq!(delays.next(), None);
    assert_eq!(m.latency_ms, Some(20.0));
    assert_eq!(m.jitter_ms, Some((20.0 + 30.0 + 20.0 + 5.0) / 4.0));
    assert_eq!(m.download.samples, vec![8.388608; 5]);
}

#[test]
fn samples_use_exactly_the_confirmed_payload_and_aggregate_by_elapsed_time() {
    for mib in [10, 11, 107, 499, 500] {
        let mut reserved = 0;
        let mut calls = 0;
        let m = run(mib * MIB, deadline(), |t, _, bytes| {
            let (Transfer::Download(n) | Transfer::Upload(n)) = t;
            if n == 0 {
                return Ok(Duration::from_millis(5));
            }
            calls += 1;
            reserved += n;
            *bytes += n;
            Ok(Duration::from_secs(if n == MIB { 1 } else { 2 }))
        });
        assert_eq!(reserved, mib * MIB);
        assert_eq!(calls, 10);
        for d in [m.download, m.upload] {
            assert_eq!(d.samples.len(), 5);
            assert_eq!(d.bytes, mib * MIB / 2);
            assert_eq!(d.peak_mbps, d.samples.iter().copied().reduce(f64::max));
            let seconds = if mib == 10 { 5 } else { 9 };
            assert_eq!(d.mbps, Some(mbps(d.bytes, Duration::from_secs(seconds))));
            assert_eq!(d.error, None);
        }
    }
}

#[test]
fn partial_timeout_preserves_completed_results_and_still_attempts_upload() {
    let end = deadline();
    let mut down = 0;
    let m = run(10 * MIB, end, |t, until, bytes| {
        match t {
            Transfer::Download(0) => return Err("http_error"),
            Transfer::Download(n) => {
                assert!(until < end);
                down += 1;
                if down == 2 {
                    *bytes += 123;
                    return Err("timeout");
                }
                *bytes += n;
            }
            Transfer::Upload(n) => {
                assert_eq!(until, end);
                *bytes += n;
            }
        }
        Ok(Duration::from_secs(1))
    });
    assert_eq!(m.error, Some("http_error"));
    assert_eq!(m.latency_ms, None);
    assert_eq!(m.download.error, Some("timeout"));
    assert_eq!(m.download.bytes, MIB + 123);
    assert_eq!(m.download.samples.len(), 1);
    assert_eq!(m.download.mbps, Some(8.388608));
    assert_eq!(down, 2);
    assert_eq!(m.upload.error, None);
    assert_eq!(m.upload.samples.len(), 5);
    assert_eq!(m.upload.bytes, 5 * MIB);
}

#[test]
fn failed_upload_does_not_invalidate_download_or_create_a_zero_speed() {
    let m = run(500 * MIB, deadline(), |t, _, bytes| match t {
        Transfer::Download(n) => {
            *bytes += n;
            Ok(Duration::from_millis(250))
        }
        Transfer::Upload(n) => {
            *bytes += n;
            Err("rate_limited")
        }
    });
    assert_eq!(m.download.samples.len(), 5);
    assert_eq!(m.upload.bytes, MIB);
    assert_eq!(m.upload.error, Some("rate_limited"));
    assert_eq!(m.upload.mbps, None);
    assert_eq!(m.upload.peak_mbps, None);
    assert!(m.upload.samples.is_empty());
}
