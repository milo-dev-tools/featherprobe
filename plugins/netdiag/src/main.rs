//! Network environment checks. Local settings never trigger network I/O.
mod bgp;
mod local;
mod nat;
mod net;
#[cfg(test)]
mod tests;

use serde::Serialize;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const CHECKS: &[&str] = &["local", "bgp", "nat"];
const OUTPUT_LIMIT: usize = 16384;
// Leave a margin for system resolution and JSON delivery before the Agent
// enforces its 60-second limit. All checks run sequentially.
const BUDGET: Duration = Duration::from_secs(50);
type CheckResult<T> = Result<T, &'static str>;

#[derive(Debug)]
struct Options {
    checks: Vec<&'static str>,
    families: &'static [&'static str],
}

fn parse(args: &[&str]) -> Option<Options> {
    let (mut checks, mut families) = (None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--checks", raw] if checks.is_none() => {
                let mut selected = Vec::new();
                for id in raw.split(',') {
                    let check = CHECKS.iter().copied().find(|&s| s == id)?;
                    if selected.contains(&check) {
                        return None;
                    }
                    selected.push(check);
                }
                checks = Some(selected);
            }
            ["--ip", raw] if families.is_none() => {
                let value: &'static [&str] = match raw {
                    "4" => &["4"],
                    "6" => &["6"],
                    "both" => &["4", "6"],
                    _ => return None,
                };
                families = Some(value);
            }
            _ => return None,
        }
    }
    Some(Options {
        checks: checks.unwrap_or_else(|| vec!["local"]),
        families: families.unwrap_or(&["4", "6"]),
    })
}

#[derive(Serialize, Debug)]
struct Row {
    kind: &'static str,
    ip: &'static str,
    rank: u8,
    status: &'static str,
    source: &'static str,
    reason: &'static str,
    value: Option<String>,
    asn: Option<u32>,
    samples: u32,
    translation: Option<&'static str>,
    mapping: Option<&'static str>,
}

impl Row {
    fn new(
        kind: &'static str,
        ip: &'static str,
        source: &'static str,
        reason: &'static str,
    ) -> Self {
        Self {
            kind,
            ip,
            rank: 0,
            status: if reason == "none" {
                "ok"
            } else {
                "unavailable"
            },
            source,
            reason,
            value: None,
            asn: None,
            samples: 0,
            translation: None,
            mapping: None,
        }
    }
}

#[derive(Serialize)]
struct Report {
    schema_version: u8,
    plugin: &'static str,
    version: &'static str,
    checked_at_ms: u128,
    duration_ms: u128,
    results: Vec<Row>,
}

fn dispatch(check: &'static str, ip: &'static str, end: Instant) -> Vec<Row> {
    match check {
        "local" => local::run(end),
        "bgp" => bgp::run(ip, end),
        "nat" => vec![nat::run(ip, end)],
        _ => unreachable!("fixed check"),
    }
}

fn report(
    options: &Options,
    mut check: impl FnMut(&'static str, &'static str, Instant) -> Vec<Row>,
) -> Option<String> {
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let start = Instant::now();
    let end = start + BUDGET;
    let mut rows = Vec::new();
    for &name in &options.checks {
        if name == "local" {
            rows.extend(check(name, "system", end));
        } else {
            for &ip in options.families {
                rows.extend(check(name, ip, end));
            }
        }
    }
    if rows.is_empty() || rows.len() > 13 {
        return None;
    }
    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms: start.elapsed().as_millis(),
        results: rows,
    };
    let output = serde_json::to_string(&report).ok()?;
    (output.len() < OUTPUT_LIMIT).then_some(output)
}

fn invalid() -> ExitCode {
    eprintln!("Invalid arguments. Run {ID} --help");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let raw = std::env::args_os().skip(1).collect::<Vec<_>>();
    let args = raw.iter().map(|v| v.to_str()).collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--version"]) => println!("{ID} {VERSION}"),
        Some(["--list"]) => println!("{}", serde_json::json!(CHECKS)),
        Some(["--help"]) => {
            println!("{ID} --json [--checks local,bgp,nat] [--ip both|4|6]");
            println!(
                "Defaults: local only, both address families. --list prints the supported checks."
            );
            println!("Example: {ID} --json --checks local,bgp,nat --ip 4");
            println!("local reads Linux congestion control and default queue settings without network access.");
            println!("bgp sends the public egress from ipify to RIPEstat. AS paths are observations from route collectors.");
            println!("nat compares two STUN bindings per family (Cloudflare and Google). A comparison cannot determine NAT type.");
            println!("External services see your IP. No custom targets. No addresses or ports in the report. 50 s soft limit.");
        }
        Some(["--json", rest @ ..]) if rest.len() <= 4 => {
            let Some(options) = parse(rest) else {
                return invalid();
            };
            let Some(line) = report(&options, dispatch) else {
                eprintln!("Report unavailable");
                return ExitCode::FAILURE;
            };
            println!("{line}");
        }
        _ => return invalid(),
    }
    ExitCode::SUCCESS
}
