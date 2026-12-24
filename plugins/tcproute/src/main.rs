//! Offline consumer of the Agent's one-way TCP route observations. The CLI
//! never resolves a name, opens a socket, or starts a probe itself.
mod table;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::env;
use std::io::{self, Read};
use std::net::IpAddr;
use std::process::ExitCode;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use table::Table;

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const LIMIT: usize = 65_536;
const REGIONS: &[&str] = &["bj", "sh", "gd", "sc"];
const CARRIERS: &[&str] = &["ct", "cu", "cm"];

struct Options {
    targets: Vec<String>,
    ip: &'static str,
    rounds: u8,
    max_hops: u8,
}

fn decimal(text: &str, min: u16, max: u16) -> Option<u16> {
    let n = text.parse::<u16>().ok()?;
    (n.to_string() == text && (min..=max).contains(&n)).then_some(n)
}

fn parse(args: &[&str]) -> Option<Options> {
    let (mut region, mut carriers, mut ip) = (None, None, None);
    let (mut rounds, mut max_hops, mut timeout) = (None, None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--region", value] if region.is_none() && REGIONS.contains(&value) => {
                region = Some(value)
            }
            ["--carriers", value] if carriers.is_none() => {
                let mut selected = vec![];
                for c in value.split(',') {
                    if !CARRIERS.contains(&c) || selected.contains(&c) {
                        return None;
                    }
                    selected.push(c);
                }
                carriers = Some(selected);
            }
            ["--ip", value] if ip.is_none() => {
                ip = Some(match value {
                    "4" => "4",
                    "6" => "6",
                    _ => return None,
                });
            }
            ["--rounds", value] if rounds.is_none() => rounds = Some(decimal(value, 1, 3)? as u8),
            ["--max-hops", value] if max_hops.is_none() => {
                max_hops = Some(decimal(value, 1, 25)? as u8)
            }
            // Timeout is applied by the Agent. Still validate the exact CLI contract.
            ["--timeout-ms", value] if timeout.is_none() => {
                timeout = Some(decimal(value, 100, 800)?)
            }
            _ => return None,
        }
    }
    let region = region.unwrap_or("bj");
    let targets = carriers
        .as_deref()
        .unwrap_or(CARRIERS)
        .iter()
        .map(|c| format!("{region}_{c}"))
        .collect();
    Some(Options {
        targets,
        ip: ip.unwrap_or("4"),
        rounds: rounds.unwrap_or(2),
        max_hops: max_hops.unwrap_or(24),
    })
}

// Same public destination policy as the fixed TCP connectivity references.
// Private addresses may appear as intermediate replies but never as peers.
fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            !v.is_private()
                && !v.is_documentation()
                && !v.is_link_local()
                && !v.is_loopback()
                && !matches!(
                    v.octets(),
                    [0 | 224..=255, ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                        | [198, 18..=19, ..]
                )
        }
        IpAddr::V6(v) => {
            matches!(v.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    v.segments(),
                    [0x2001, 0..=0x01ff | 0x0db8, ..] | [0x2002, ..] | [0x3fff, 0..=0xfff, ..]
                )
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Sample<'a> {
    target: &'a str,
    ip: &'a str,
    round: u8,
    hop: u8,
    status: &'a str,
    // Require both keys, even when the values are null.
    #[serde(borrow, deserialize_with = "Option::deserialize")]
    address: Option<&'a str>,
    #[serde(deserialize_with = "Option::deserialize")]
    rtt_ms: Option<f64>,
}

impl Sample<'_> {
    fn validate(&self, peer: &mut Option<IpAddr>) -> Option<Option<IpAddr>> {
        let ip = match (self.address, self.rtt_ms) {
            (Some(raw), Some(ms)) => {
                let ip: IpAddr = raw.parse().ok()?;
                if raw.len() > 39
                    || ip.to_string() != raw
                    || ip.is_ipv4() != (self.ip == "4")
                    || ip.is_unspecified()
                    || ip.is_loopback()
                    || ip.is_multicast()
                    || matches!(ip, IpAddr::V4(v) if matches!(v.octets()[0], 0 | 224..=255))
                    || matches!(ip, IpAddr::V6(v) if v.to_ipv4_mapped().is_some())
                    || !(0.0..=75_000.0).contains(&ms)
                    || (ms * 100.0).round() / 100.0 != ms
                {
                    return None;
                }
                Some(ip)
            }
            (None, None) => None,
            _ => return None,
        };
        match (self.status, ip) {
            ("hop", Some(_)) | ("unreachable", _) => (),
            ("reached" | "refused", Some(addr)) if public(addr) => {
                if peer.is_some_and(|p| p != addr) {
                    return None;
                }
                *peer = Some(addr);
            }
            ("dns_failed" | "no_public_address" | "no_listener", None) if self.hop == 1 => (),
            ("unknown" | "timeout" | "unavailable" | "deadline", None) => (),
            _ => return None,
        }
        Some(ip)
    }
}

#[derive(Serialize)]
struct Row<'a> {
    #[serde(flatten)]
    sample: Sample<'a>,
    asn: Option<u32>,
    country: Option<&'a str>,
    line: &'static str,
}

fn decode<'a>(input: &'a [u8], options: &Options, table: &'a Table) -> Option<Vec<Row<'a>>> {
    // Keep raw objects until struct deserialization rejects duplicate keys.
    // A positional array must not be accepted as a struct.
    let samples: Vec<&RawValue> = serde_json::from_slice(input).ok()?;
    let rounds = options.targets.len() * usize::from(options.rounds);
    if !(rounds..=rounds * usize::from(options.max_hops)).contains(&samples.len()) {
        return None;
    }
    let mut rows = Vec::with_capacity(samples.len());
    let mut samples = samples.into_iter();
    for target in &options.targets {
        let mut peer = None;
        let mut observed = Vec::new();
        for round in 1..=options.rounds {
            for hop in 1..=options.max_hops {
                let raw = samples.next()?.get();
                if !raw.starts_with('{') {
                    return None;
                }
                let sample: Sample = serde_json::from_str(raw).ok()?;
                if sample.target != target
                    || sample.ip != options.ip
                    || sample.hop != hop
                    || sample.round != round
                {
                    return None;
                }
                let ip = sample.validate(&mut peer)?;
                let terminal = !matches!(sample.status, "hop" | "timeout" | "unknown");
                observed.push((sample, ip));
                if terminal {
                    break;
                }
            }
        }
        // A later round may reveal that a prior TTL reply came from the
        // destination itself. Never count it as evidence of a transit network.
        for (sample, ip) in observed {
            let network = ip.filter(|ip| public(*ip)).and_then(|ip| table.lookup(ip));
            let asn = network.map(|(number, _)| number);
            let country = network.and_then(|(_, country)| country);
            let line = if sample.status == "hop" && ip != peer {
                table::line(asn)
            } else {
                "unknown"
            };
            rows.push(Row {
                sample,
                asn,
                country,
                line,
            });
        }
    }
    samples.next().is_none().then_some(rows)
}

#[derive(Serialize)]
struct Report<'a> {
    schema_version: u8,
    plugin: &'static str,
    version: &'static str,
    checked_at_ms: u128,
    duration_ms: u128,
    results: Vec<Row<'a>>,
}

fn run(options: Options) -> Option<()> {
    if env::var_os("FEATHERPROBE_TCP_ROUTE_INPUT")? != "1" {
        return None;
    }
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let start = Instant::now();
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > LIMIT {
        return None;
    }
    let table = Table::load(options.ip)?;
    let results = decode(&bytes, &options, &table)?;
    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms: start.elapsed().as_millis(),
        results,
    };
    let json = serde_json::to_string(&report).ok()?;
    if json.len() >= LIMIT {
        return None;
    }
    println!("{json}");
    Some(())
}

fn main() -> ExitCode {
    let args = env::args_os().skip(1).take(14).collect::<Vec<_>>();
    let args = args.iter().map(|v| v.to_str()).collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--help"]) => {
            println!("{ID} --json [--region bj|sh|gd|sc] [--carriers ct,cu,cm] [--ip 4|6] [--rounds 1..3] [--max-hops 1..25] [--timeout-ms 100..800]");
            println!("Defaults: bj, ct,cu,cm, IPv4, 2 rounds, 24 hops, 500 ms. Requires one-way Agent input. No standalone network probes.");
            return ExitCode::SUCCESS;
        }
        Some(["--version"]) => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(["--json", rest @ ..]) => {
            if let Some(options) = parse(rest) {
                if run(options).is_some() {
                    return ExitCode::SUCCESS;
                }
                eprintln!("Missing or invalid TCP route observations from Agent");
                return ExitCode::FAILURE;
            }
        }
        _ => (),
    }
    eprintln!("Invalid arguments. Run {ID} --help");
    ExitCode::from(2)
}
