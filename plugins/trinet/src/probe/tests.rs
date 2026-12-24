use super::*;
use std::sync::Mutex;

struct Fake<R, C>(R, C);
impl<R, C> Transport for Fake<R, C>
where
    R: Fn(&str) -> io::Result<Vec<IpAddr>> + Send + Sync + 'static,
    C: Fn(SocketAddr, Duration) -> io::Result<Duration> + Send + Sync + 'static,
{
    fn resolve(&self, name: &str) -> io::Result<Vec<IpAddr>> {
        self.0(name)
    }
    fn connect(&self, addr: SocketAddr, timeout: Duration) -> io::Result<Duration> {
        self.1(addr, timeout)
    }
}

const T: Target = Target {
    region: "bj",
    carrier: "ct",
    ip: "4",
};

fn ip(s: &str) -> IpAddr {
    s.parse().unwrap()
}

fn no_connection(_: SocketAddr, _: Duration) -> io::Result<Duration> {
    panic!("unexpected connection")
}

#[test]
fn reject_reserved_private_and_transition_addresses() {
    for addr in [
        "0.1.2.3",
        "10.1.2.3",
        "127.0.0.1",
        "100.64.0.1",
        "100.127.255.255",
        "169.254.169.254",
        "172.31.1.1",
        "192.0.0.1",
        "192.0.2.1",
        "192.88.99.1",
        "192.168.1.1",
        "198.18.1.108",
        "198.19.255.255",
        "198.51.100.2",
        "203.0.113.2",
        "224.0.0.1",
        "240.1.2.3",
        "255.255.255.255",
        "::",
        "::1",
        "fe80::1",
        "fd00::1",
        "ff02::1",
        "::ffff:1.1.1.1",
        "::ffff:127.0.0.1",
        "64:ff9b::1",
        "2001:db8::1",
        "2001:2::1",
        "2001::1",
        "2002:abcd::",
        "3fff:fff::1",
    ] {
        assert!(!public(ip(addr)), "{addr}");
    }
    for addr in ["1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"] {
        assert!(public(ip(addr)), "{addr}");
    }
}

#[test]
fn only_fixed_domains_and_selected_family() {
    let fake = Fake(
        |_: &str| {
            Ok(vec![
                ip("fe80::1"),
                ip("1.1.1.1"),
                ip("2606:4700:4700::1111"),
            ])
        },
        no_connection,
    );
    assert_eq!(destination(T, &fake).unwrap().ip(), ip("1.1.1.1"));
    let v6 = destination(Target { ip: "6", ..T }, &fake).unwrap();
    assert_eq!(v6.ip(), ip("2606:4700:4700::1111"));
    assert_eq!(v6.port(), 80);
    let reject = Fake(|_: &str| panic!("unexpected DNS"), no_connection);
    for invalid in [
        Target {
            region: "1.1.1.1",
            ..T
        },
        Target {
            carrier: "bogus",
            ..T
        },
        Target { ip: "4:25", ..T },
    ] {
        assert_eq!(destination(invalid, &reject), Err(Outcome::Unavailable));
    }
}

#[test]
fn full_matrix_preserves_order_and_never_connects_after_dns_failure() {
    let targets: Vec<_> = REGIONS
        .iter()
        .flat_map(|&region| {
            CARRIERS.iter().map(move |&carrier| Target {
                region,
                carrier,
                ..T
            })
        })
        .collect();
    assert_eq!(targets.len(), 93);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&seen);
    let fake = Fake(
        move |host: &str| {
            observed.lock().unwrap().push(host.to_owned());
            if host.contains("-ct-") {
                Err(io::ErrorKind::NotFound.into())
            } else if host.contains("-cu-") {
                Ok(vec![ip("10.0.0.1"), ip("198.18.0.1")])
            } else {
                Ok(vec![ip("2606:4700:4700::1111")])
            }
        },
        no_connection,
    );
    let rows = collect(&targets, 3, Instant::now() + Duration::from_secs(3), fake);
    let mut names = seen.lock().unwrap();
    names.sort();
    names.dedup();
    assert_eq!(names.len(), 93);
    assert_eq!(rows.len(), targets.len());
    for (row, t) in rows.iter().zip(&targets) {
        assert!(names.contains(&format!("{}-{}-v4.ip.zstaticcdn.com.", t.region, t.carrier)));
        assert_eq!(
            row,
            &[if t.carrier == "cu" {
                Outcome::NoPublicAddress
            } else {
                Outcome::DnsFailed
            }]
        );
    }
}

#[test]
fn pinned_peer_and_distinct_connect_outcomes() {
    let calls = Arc::new(AtomicUsize::new(0));
    let lookups = Arc::clone(&calls);
    let n = AtomicUsize::new(0);
    let fake = Fake(
        move |host: &str| {
            assert_eq!(host, "bj-ct-v4.ip.zstaticcdn.com.");
            lookups.fetch_add(1, Ordering::Relaxed);
            Ok(vec![ip("127.0.0.1"), ip("1.1.1.1"), ip("8.8.8.8")])
        },
        move |addr: SocketAddr, timeout: Duration| {
            assert_eq!(addr, SocketAddr::new(ip("1.1.1.1"), 80));
            assert_eq!(timeout, Duration::from_millis(1200));
            match n.fetch_add(1, Ordering::Relaxed) {
                0 | 4 => Ok(Duration::from_millis(13)),
                1 => Err(io::ErrorKind::TimedOut.into()),
                2 => Err(io::ErrorKind::ConnectionRefused.into()),
                _ => Err(io::ErrorKind::NetworkUnreachable.into()),
            }
        },
    );
    let rows = collect(&[T], 5, Instant::now() + Duration::from_secs(4), fake);
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert!(matches!(
        rows[0].as_slice(),
        [
            Outcome::Success(_),
            Outcome::Timeout,
            Outcome::Refused,
            Outcome::Unreachable,
            Outcome::Success(_)
        ]
    ));
}

#[test]
fn local_policy_failure_does_not_count_as_peer_unreachable() {
    let fake = Fake(
        |_: &str| Ok(vec![ip("1.1.1.1")]),
        |_: SocketAddr, _: Duration| Err(io::ErrorKind::PermissionDenied.into()),
    );
    let rows = collect(&[T], 3, Instant::now() + Duration::from_secs(3), fake);
    assert_eq!(rows[0], [Outcome::Unavailable]);
    let row = summarize(T, &rows[0], 3);
    assert_eq!(
        (row.attempts, row.unreachable, row.status),
        (0, 0, "unavailable")
    );
}

#[test]
fn deadline_keeps_partial_results_without_waiting_for_stuck_dns() {
    let (release, paused) = mpsc::channel::<()>();
    let paused = Mutex::new(paused);
    let fake = Fake(
        move |host: &str| {
            if host.starts_with("sh-") {
                let _ = paused.lock().unwrap().recv_timeout(Duration::from_secs(5));
            }
            Ok(vec![ip("1.1.1.1")])
        },
        |_: SocketAddr, limit: Duration| {
            // A bounded partial window is passed into the connector.
            assert!(limit <= Duration::from_millis(400));
            Ok(Duration::from_millis(1))
        },
    );
    let start = Instant::now();
    let rows = collect(
        &[Target { region: "sh", ..T }, T],
        3,
        start + Duration::from_millis(400),
        fake,
    );
    drop(release);
    assert!(start.elapsed() < Duration::from_secs(3));
    assert_eq!(rows[0], [Outcome::Deadline]);
    assert!(matches!(
        rows[1].as_slice(),
        [
            Outcome::Success(_),
            Outcome::Success(_),
            Outcome::Success(_)
        ]
    ));
}

#[test]
fn overall_deadline_is_not_a_peer_timeout() {
    let calls = AtomicUsize::new(0);
    let fake = Fake(
        |_: &str| Ok(vec![ip("1.1.1.1")]),
        move |_: SocketAddr, _: Duration| {
            if calls.fetch_add(1, Ordering::Relaxed) == 0 {
                Ok(Duration::from_millis(1))
            } else {
                Err(io::ErrorKind::TimedOut.into())
            }
        },
    );
    let rows = collect(&[T], 3, Instant::now() + Duration::from_millis(800), fake);
    assert!(matches!(
        rows[0].as_slice(),
        [Outcome::Success(_), Outcome::Deadline]
    ));
    let reject = Fake(|_: &str| panic!("expired before startup"), no_connection);
    assert_eq!(
        collect(&[T], 3, Instant::now(), reject),
        [vec![Outcome::Deadline]]
    );
}

#[test]
fn resolver_concurrency_and_sample_limits_are_bounded() {
    let active = AtomicUsize::new(0);
    let peak = Arc::new(AtomicUsize::new(0));
    let observed = Arc::clone(&peak);
    let fake = Fake(
        move |_: &str| {
            let count = active.fetch_add(1, Ordering::Relaxed) + 1;
            observed.fetch_max(count, Ordering::Relaxed);
            thread::sleep(Duration::from_millis(3));
            active.fetch_sub(1, Ordering::Relaxed);
            Err(io::ErrorKind::NotFound.into())
        },
        no_connection,
    );
    let deadline = Instant::now() + Duration::from_secs(3);
    let rows = collect(&[T; 31], 3, deadline, fake);
    assert!(rows.iter().all(|r| r == &[Outcome::DnsFailed]));
    assert!((1..=6).contains(&peak.load(Ordering::Relaxed)));
    for samples in [0, 2, 6, 255] {
        let reject = Fake(|_: &str| panic!("invalid budget"), no_connection);
        assert_eq!(
            collect(&[T], samples, deadline, reject),
            [vec![Outcome::Unavailable]]
        );
    }
}
