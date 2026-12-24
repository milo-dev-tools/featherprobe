//! Manual TCP connection timing against an immutable list of public test names.
use serde::Serialize;
use std::env;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

mod probe;
use probe::Outcome;

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const OUTPUT_LIMIT: usize = 32768;
const SOFT_LIMIT: Duration = Duration::from_secs(110);
pub const REGIONS: &[&str] = &[
    "bj", "tj", "he", "sx", "nm", "ln", "jl", "hl", "sh", "js", "zj", "ah", "fj", "jx", "sd", "ha",
    "hb", "hn", "gd", "gx", "hi", "cq", "sc", "gz", "yn", "xz", "sn", "gs", "qh", "nx", "xj",
];
pub const CARRIERS: &[&str] = &["ct", "cu", "cm"];
const DEFAULT_REGIONS: &[&str] = &["bj", "sh", "gd"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Target {
    pub region: &'static str,
    pub carrier: &'static str,
    pub ip: &'static str,
}

#[derive(Debug, PartialEq)]
struct Options {
    targets: Vec<Target>,
    samples: u8,
}

// Only static tokens survive parsing. Preserve the selection order for the
// compound (region, carrier, ip) key that the Hub checks on receipt.
fn selection(input: &str, approved: &'static [&'static str]) -> Option<Vec<&'static str>> {
    let mut result = Vec::new();
    for value in input.split(',') {
        let item = approved.iter().copied().find(|&id| id == value)?;
        if result.contains(&item) {
            return None;
        }
        result.push(item);
    }
    Some(result)
}

fn parse(args: &[&str]) -> Option<Options> {
    let (mut regions, mut carriers, mut ip, mut samples) = (None, None, None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--regions", value] if regions.is_none() => regions = Some(selection(value, REGIONS)?),
            ["--carriers", value] if carriers.is_none() => {
                carriers = Some(selection(value, CARRIERS)?)
            }
            ["--ip", value] if ip.is_none() => {
                ip = Some(match value {
                    "4" => "4",
                    "6" => "6",
                    _ => return None,
                })
            }
            ["--samples", value] if samples.is_none() => {
                samples = Some(match value {
                    "3" => 3,
                    "4" => 4,
                    "5" => 5,
                    _ => return None,
                })
            }
            _ => return None,
        }
    }
    let mut targets = Vec::new();
    for &region in regions.as_deref().unwrap_or(DEFAULT_REGIONS) {
        for &carrier in carriers.as_deref().unwrap_or(CARRIERS) {
            targets.push(Target {
                region,
                carrier,
                ip: ip.unwrap_or("4"),
            });
        }
    }
    Some(Options {
        targets,
        samples: samples.unwrap_or(3),
    })
}

#[derive(Serialize, Clone, Debug)]
pub struct Row {
    region: &'static str,
    carrier: &'static str,
    ip: &'static str,
    status: &'static str,
    attempts: u8,
    successful: u8,
    timeouts: u8,
    refused: u8,
    unreachable: u8,
    median_ms: Option<f64>,
    min_ms: Option<f64>,
    max_ms: Option<f64>,
    jitter_ms: Option<f64>,
}

fn round(ms: f64) -> f64 {
    (ms * 100.).round() / 100.
}

pub fn summarize(target: Target, outcomes: &[Outcome], samples: u8) -> Row {
    let mut times = Vec::new();
    let (mut timeouts, mut refused, mut unreachable) = (0, 0, 0);
    let mut stopped = None;
    for &outcome in outcomes {
        match outcome {
            Outcome::Success(value) if value.is_finite() && (0.0..=120000.).contains(&value) => {
                times.push(value)
            }
            Outcome::Timeout => timeouts += 1,
            Outcome::Refused => refused += 1,
            Outcome::Unreachable => unreachable += 1,
            Outcome::Deadline => stopped = Some("deadline"),
            Outcome::DnsFailed => stopped = Some("dns_failed"),
            Outcome::NoPublicAddress => stopped = Some("no_public_address"),
            Outcome::Unavailable | Outcome::Success(_) => stopped = Some("unavailable"),
        }
    }
    let n = times.len();
    let successful = n as u8;
    let attempts = successful + timeouts + refused + unreachable;
    let status = if successful == samples {
        "ok"
    } else if successful > 0 {
        "partial"
    } else if let Some(reason) = stopped {
        reason
    } else if attempts == 0 {
        "unavailable"
    } else if timeouts == attempts {
        "timeout"
    } else if refused == attempts {
        "refused"
    } else if unreachable == attempts {
        "unreachable"
    } else {
        // Mixed connection errors have no single cause. Keep their counts.
        "unavailable"
    };
    // Use chronological successful samples before sorting for percentiles.
    let jitter_ms = (n >= 2).then(|| {
        let sum: f64 = times.windows(2).map(|w| (w[1] - w[0]).abs()).sum();
        round(sum / (n - 1) as f64)
    });
    times.sort_unstable_by(f64::total_cmp);
    let median_ms = (n != 0).then(|| round((times[(n - 1) / 2] + times[n / 2]) / 2.));
    Row {
        region: target.region,
        carrier: target.carrier,
        ip: target.ip,
        status,
        attempts,
        successful,
        timeouts,
        refused,
        unreachable,
        median_ms,
        min_ms: times.first().copied().map(round),
        max_ms: times.last().copied().map(round),
        jitter_ms,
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

fn run(
    options: Options,
    measure: impl FnOnce(&[Target], u8, Instant) -> Vec<Row>,
) -> Option<String> {
    let start = Instant::now();
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let results = measure(&options.targets, options.samples, start + SOFT_LIMIT);
    if results.len() != options.targets.len() {
        return None;
    }
    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms: start.elapsed().as_millis(),
        results,
    };
    let line = serde_json::to_string(&report).ok()?;
    (line.len() < OUTPUT_LIMIT).then_some(line)
}

fn main() -> ExitCode {
    let raw = env::args_os().skip(1).collect::<Vec<_>>();
    let args = raw.iter().map(|s| s.to_str()).collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--version"]) => println!("{ID} {VERSION}"),
        Some(["--list"]) => println!("{}", serde_json::to_string(REGIONS).unwrap()),
        Some(["--help"]) => {
            println!(
                "{ID} --json [--regions bj,sh,gd] [--carriers ct,cu,cm] [--ip 4|6] [--samples 3-5]"
            );
            println!("Defaults: bj,sh,gd / ct,cu,cm / IPv4 / 3 samples. --list shows the 31 allowed region IDs.");
            println!("Example: {ID} --json --regions bj --carriers ct --ip 6 --samples 3");
            println!("Personal connectivity checks only. Uses DNS and TCP port 80 on fixed Zstatic test names. No application payload. The targets can see your source IP.");
            println!("At most 465 attempts, 6 concurrent workers, 1200 ms per connect, 110 s soft deadline. Connection timeouts are not packet loss.");
        }
        Some(["--json", rest @ ..]) if rest.len() <= 8 => {
            if let Some(opts) = parse(rest) {
                if let Some(line) = run(opts, probe::measure) {
                    println!("{line}");
                    return ExitCode::SUCCESS;
                }
                eprintln!("Report unavailable");
                return ExitCode::FAILURE;
            }
            return invalid();
        }
        _ => return invalid(),
    }
    ExitCode::SUCCESS
}
fn invalid() -> ExitCode {
    eprintln!("Invalid arguments. Run {ID} --help");
    ExitCode::from(2)
}

#[cfg(test)]
mod tests;
