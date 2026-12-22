//! One TCP route to a built-in HTTPS endpoint per invocation.
use serde::Serialize;
use std::env;
use std::net::IpAddr;
use std::process::ExitCode;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "linux")]
mod linux;

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const TARGETS: [(&str, &str, &str); 3] = [
    ("cloudflare", "1.1.1.1", "2606:4700:4700::1111"),
    ("google", "8.8.8.8", "2001:4860:4860::8888"),
    ("alidns", "223.5.5.5", "2400:3200::1"),
];

#[derive(Debug, PartialEq)]
struct Options {
    destination: IpAddr,
    max_hops: u8,
    timeout_ms: u16,
}

fn decimal(value: &str, min: u16, max: u16) -> Option<u16> {
    let n = value.parse().ok()?;
    ((min..=max).contains(&n) && value == n.to_string()).then_some(n)
}

fn parse(args: &[&str]) -> Option<Options> {
    let (mut target, mut ip, mut hops, mut timeout) = (None, None, None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--target", value] if target.is_none() => target = Some(value),
            ["--ip", value] if ip.is_none() => ip = Some(value),
            ["--max-hops", value] if hops.is_none() => hops = Some(decimal(value, 1, 32)? as u8),
            ["--timeout-ms", value] if timeout.is_none() => {
                timeout = Some(decimal(value, 100, 1000)?)
            }
            _ => return None,
        }
    }
    // Never pass user input to a resolver or a socket.
    let (_, v4, v6) = TARGETS
        .iter()
        .find(|x| x.0 == target.unwrap_or("cloudflare"))?;
    let address = match ip.unwrap_or("4") {
        "4" => v4,
        "6" => v6,
        _ => return None,
    };
    Some(Options {
        destination: address.parse().ok()?,
        max_hops: hops.unwrap_or(24),
        timeout_ms: timeout.unwrap_or(800),
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
enum Status {
    Hop,
    Reached,
    Timeout,
    Unreachable,
    Refused,
    Unavailable,
    Unknown,
}

#[derive(Debug, Serialize)]
struct Row {
    hop: u8,
    address: Option<IpAddr>,
    rtt_ms: Option<f64>,
    status: Status,
    destination: IpAddr,
}

type Reply = (Status, Option<IpAddr>);

fn trace(options: &Options, mut probe: impl FnMut(IpAddr, u8, u16) -> Reply) -> Vec<Row> {
    let destination = options.destination;
    let mut rows = Vec::new();
    for hop in 1..=options.max_hops {
        let sent = Instant::now();
        let (status, address) = probe(destination, hop, options.timeout_ms);
        // A local error or a silent router has no measured round trip.
        let rtt_ms = address.map(|_| (sent.elapsed().as_secs_f64() * 100_000.0).round() / 100.0);
        rows.push(Row {
            hop,
            address,
            rtt_ms,
            status,
            destination,
        });
        if !matches!(status, Status::Hop | Status::Timeout | Status::Unknown) {
            break;
        }
    }
    rows
}

fn run(options: Options) -> ExitCode {
    let Ok(time) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        eprintln!("Invalid system clock");
        return ExitCode::FAILURE;
    };
    let started = Instant::now();
    #[cfg(target_os = "linux")]
    let results = trace(&options, linux::probe);
    #[cfg(not(target_os = "linux"))]
    let results = trace(&options, |_, _, _| (Status::Unavailable, None));
    let report = serde_json::json!({
        "schema_version": 1,
        "plugin": ID,
        "version": VERSION,
        "checked_at_ms": time.as_millis(),
        "duration_ms": started.elapsed().as_millis(),
        "results": results,
    });
    println!("{report}");
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args = env::args_os().skip(1).take(10).collect::<Vec<_>>();
    let args = args.iter().map(|s| s.to_str()).collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--help"]) => {
            println!("{ID} --json [--target cloudflare|google|alidns] [--ip 4|6] [--max-hops 1..32] [--timeout-ms 100..1000]");
            println!(
                "Linux TCP/443 traceroute, one connection attempt per hop. Linux 5.8+ recommended."
            );
            println!("Defaults and example: {ID} --json --target cloudflare --ip 4 --max-hops 24 --timeout-ms 800");
            for (name, v4, v6) in TARGETS {
                println!("  {name}: {v4}, {v6}");
            }
            return ExitCode::SUCCESS;
        }
        Some(["--version"]) => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(["--json", rest @ ..]) => {
            if let Some(options) = parse(rest) {
                return run(options);
            }
        }
        _ => {}
    }
    eprintln!("Invalid arguments. Run {ID} --help");
    ExitCode::from(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_allowlist_match_descriptor() {
        let draft: serde_json::Value =
            serde_json::from_str(include_str!("../plugin.draft.json")).unwrap();
        let p = &draft["manifest"]["parameters"];
        let options = parse(&[]).unwrap();
        assert_eq!(options.destination.to_string(), "1.1.1.1");
        assert_eq!(p["target"]["default"], "cloudflare");
        assert_eq!(p["ip"]["default"], "4");
        assert_eq!(p["max_hops"]["default"], options.max_hops);
        assert_eq!(p["timeout_ms"]["default"], options.timeout_ms);
        assert_eq!(
            p["target"]["choices"],
            serde_json::json!(TARGETS.map(|t| t.0))
        );
        for (name, v4, v6) in TARGETS {
            for (family, literal) in [("4", v4), ("6", v6)] {
                let opts = parse(&[
                    "--ip",
                    family,
                    "--timeout-ms",
                    "1000",
                    "--target",
                    name,
                    "--max-hops",
                    "32",
                ])
                .unwrap();
                assert_eq!(opts.destination.to_string(), literal);
                assert_eq!((opts.max_hops, opts.timeout_ms), (32, 1000));
            }
        }
    }

    #[test]
    fn missing_replies_do_not_end_a_trace_or_invent_latency() {
        let options = parse(&["--timeout-ms", "250"]).unwrap();
        let rows = trace(&options, |ip, ttl, wait| {
            assert_eq!(wait, 250);
            match ttl {
                1 => (Status::Hop, Some("192.0.2.1".parse().unwrap())),
                2 => (Status::Timeout, None),
                3 => (Status::Unknown, None),
                4 => (Status::Reached, Some(ip)),
                _ => panic!("must stop at destination"),
            }
        });
        assert_eq!(rows.len(), 4);
        assert!(rows[0].rtt_ms.is_some());
        for row in &rows[1..3] {
            assert!(row.address.is_none() && row.rtt_ms.is_none());
        }
        assert_eq!(rows[3].address, Some(options.destination));
        assert_eq!(rows[3].hop, 4);
    }

    #[test]
    fn stops_on_terminal_errors_and_bounds_silent_paths() {
        let options = parse(&["--max-hops", "32"]).unwrap();
        for status in [Status::Unreachable, Status::Refused, Status::Unavailable] {
            let rows = trace(&options, |_, _, _| (status, None));
            assert_eq!(rows.len(), 1);
            assert!(rows[0].rtt_ms.is_none());
        }
        let rows = trace(&options, |_, _, _| (Status::Timeout, None));
        assert_eq!(rows.len(), 32);
        assert_eq!(rows[31].hop, 32);
    }
}
