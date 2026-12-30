//! One manual run. Hub and Agent bind the user's one-time approval to the
//! selected targets, directions, IP family and total payload before dispatch.
mod community;
mod https;
mod measure;
#[cfg(test)]
mod tests;

use serde::Serialize;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MIB: u64 = 1024 * 1024;
// Reserve time for a synchronous DNS lookup and report delivery before
// the 90-second Agent limit. No thread is required inside the sandbox.
const SOFT_LIMIT: Duration = Duration::from_secs(80);
const OUTPUT_LIMIT: usize = 16384;
type Failure = &'static str;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Backend {
    Cloudflare,
    LibreSpeed(&'static str),
    Operator(&'static str),
    Community(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Target {
    id: &'static str,
    backend: Backend,
}

const TARGETS: &[Target] = &[
    Target {
        id: "cloudflare",
        backend: Backend::Cloudflare,
    },
    Target {
        id: "tokyo",
        backend: Backend::LibreSpeed("librespeed.a573.net"),
    },
    Target {
        id: "frankfurt",
        backend: Backend::LibreSpeed("fra.speedtest.clouvider.net"),
    },
    Target {
        id: "los_angeles",
        backend: Backend::LibreSpeed("la.speedtest.clouvider.net"),
    },
    Target {
        id: "cn_north",
        backend: Backend::Operator("FEATHERPROBE_SPEED_CN_NORTH"),
    },
    Target {
        id: "cn_east",
        backend: Backend::Operator("FEATHERPROBE_SPEED_CN_EAST"),
    },
    Target {
        id: "cn_south",
        backend: Backend::Operator("FEATHERPROBE_SPEED_CN_SOUTH"),
    },
    Target {
        id: "community_hk",
        backend: Backend::Community("hk"),
    },
    Target {
        id: "community_tokyo",
        backend: Backend::Community("tyo"),
    },
    Target {
        id: "community_sg",
        backend: Backend::Community("sg"),
    },
    Target {
        id: "community_la",
        backend: Backend::Community("la"),
    },
    Target {
        id: "community_fra",
        backend: Backend::Community("fra"),
    },
    Target {
        id: "community_uk",
        backend: Backend::Community("uk"),
    },
    Target {
        id: "community_us",
        backend: Backend::Community("us"),
    },
    Target {
        id: "community_fi",
        backend: Backend::Community("fi"),
    },
];

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Download,
    Upload,
}
use Direction::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Transfer {
    index: usize,
    direction: Direction,
    mib: u64,
}
impl Transfer {
    fn bytes(self) -> u64 {
        self.mib * MIB
    }
}

#[derive(Debug)]
struct Options {
    targets: Vec<Target>,
    directions: &'static [Direction],
    family: &'static str,
    per_row_mib: u64,
}

fn parse(args: &[&str]) -> Option<Options> {
    let (mut targets, mut directions, mut family, mut budget) = (None, None, None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--targets", value] if targets.is_none() => {
                let mut ids = vec![];
                for id in value.split(',') {
                    let &target = TARGETS.iter().find(|t| t.id == id)?;
                    if ids.contains(&target) {
                        return None;
                    }
                    ids.push(target);
                }
                targets = Some(ids);
            }
            ["--direction", value] if directions.is_none() => {
                let selected: &'static [_] = match value {
                    "download" => &[Download],
                    "upload" => &[Upload],
                    "both" => &[Download, Upload],
                    _ => return None,
                };
                directions = Some(selected);
            }
            ["--ip", value] if family.is_none() => {
                family = Some(match value {
                    "auto" => "auto",
                    "4" => "4",
                    "6" => "6",
                    _ => return None,
                });
            }
            ["--network-mib", value] if budget.is_none() => {
                let n = value.parse::<u64>().ok()?;
                if !(10..=100).contains(&n) || n.to_string() != value {
                    return None;
                }
                budget = Some(n);
            }
            _ => return None,
        }
    }
    let targets = targets.unwrap_or_else(|| vec![TARGETS[0]]);
    let directions = directions.unwrap_or(&[Download, Upload]);
    let family = family.unwrap_or("auto");
    if targets
        .iter()
        .any(|t| matches!(t.backend, Backend::Community(_)))
        && (targets.len() != 1 || directions != [Download] || family == "6")
    {
        return None;
    }
    let rows = targets.len() * directions.len();
    let per_row_mib = budget.unwrap_or(10).checked_div(rows as u64)?;
    (per_row_mib >= 1).then_some(Options {
        targets,
        directions,
        family,
        per_row_mib,
    })
}

#[derive(Debug, Serialize)]
struct Row {
    target: &'static str,
    direction: Direction,
    ip: &'static str,
    status: &'static str,
    reason: Failure,
    samples: u64,
    bytes: u64,
    elapsed_ms: u64,
    mbps: Option<f64>,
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

fn report(
    options: &Options,
    measure: impl FnOnce(&Options, Instant) -> Vec<Row>,
) -> Option<String> {
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let start = Instant::now();
    let results = measure(options, start + SOFT_LIMIT);
    if results.len() != options.targets.len() * options.directions.len() {
        return None;
    }
    // Rows with a positive payload round up to at least one millisecond.
    // Keep their sum inside the top-level duration even on a very fast link.
    let row_ms = results
        .iter()
        .map(|r| u128::from(r.elapsed_ms))
        .sum::<u128>();
    let duration_ms = start.elapsed().as_millis().max(row_ms);
    if duration_ms > 90_000 {
        return None;
    }
    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms,
        results,
    };
    let line = serde_json::to_string(&report).ok()?;
    (line.len() < OUTPUT_LIMIT).then_some(line)
}

fn main() -> ExitCode {
    let raw = std::env::args_os().skip(1).collect::<Vec<_>>();
    let args = raw.iter().map(|v| v.to_str()).collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--version"]) => println!("{ID} {VERSION}"),
        Some(["--list"]) => println!(
            "{}",
            serde_json::json!(TARGETS.iter().map(|t| t.id).collect::<Vec<_>>())
        ),
        Some(["--help"]) => {
            println!("{ID} --json [--targets ID,ID] [--direction both|download|upload] [--ip auto|4|6] [--network-mib 10..100]");
            println!("Defaults: cloudflare, both, auto, 10 MiB total. --list shows the fixed HTTPS targets.");
            println!("Example: {ID} --json --targets cloudflare,tokyo --direction download --network-mib 20");
            println!("cn_north, cn_east and cn_south require operator-configured LibreSpeed hosts. Missing hosts are unavailable.");
            println!("Community pilot: one community_* target only, --direction download and --ip auto|4. The scheduler also sees your source IP.");
            println!("Manual only. Running --json transfers data and reveals the source IP to selected services. No custom URLs.");
            println!("One stream at a time. Whole MiB split equally across rows, at least 1 MiB each. Unused bytes are not reassigned.");
            println!("80 s soft limit. HTTP, DNS, TLS and small acknowledgements add overhead. Mbps uses completed transfers only.");
        }
        Some(["--json", rest @ ..]) if rest.len() <= 8 => {
            let Some(options) = parse(rest) else {
                return invalid();
            };
            let Some(line) = report(&options, |p, end| measure::run(p, end, https::open)) else {
                eprintln!("Report unavailable");
                return ExitCode::FAILURE;
            };
            println!("{line}");
        }
        _ => return invalid(),
    }
    ExitCode::SUCCESS
}
fn invalid() -> ExitCode {
    eprintln!("Invalid arguments. Run {ID} --help");
    ExitCode::from(2)
}
