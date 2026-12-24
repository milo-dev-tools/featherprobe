//! FeatherProbe IPv4 return paths to a fixed set of carrier endpoints.
mod agent_input;
mod networks;
mod probe;
mod targets;
use networks::{line, Networks};
use probe::Reply;
use serde::Serialize;
use std::{
    env,
    net::Ipv4Addr,
    process::ExitCode,
    thread,
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use targets::TARGETS;

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
type Target = (&'static str, Ipv4Addr);

struct Options {
    targets: Vec<Target>,
    max_hops: u8,
    timeout_ms: u16,
}

fn decimal(s: &str, min: u16, max: u16) -> Option<u16> {
    let value = s.parse::<u16>().ok()?;
    (value.to_string() == s && (min..=max).contains(&value)).then_some(value)
}

fn parse(args: &[&str]) -> Option<Options> {
    let (mut targets, mut hops, mut timeout) = (None, None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--targets", raw] if targets.is_none() => {
                let mut selected = vec![];
                for id in raw.split(',') {
                    let target = *TARGETS.iter().find(|t| t.0 == id)?;
                    if selected.contains(&target) {
                        return None;
                    }
                    selected.push(target);
                }
                targets = Some(selected)
            }
            ["--max-hops", value] if hops.is_none() => hops = Some(decimal(value, 1, 30)? as u8),
            ["--timeout-ms", value] if timeout.is_none() => {
                timeout = Some(decimal(value, 100, 800)?)
            }
            _ => return None,
        }
    }
    Some(Options {
        targets: targets.unwrap_or_else(|| TARGETS.to_vec()),
        max_hops: hops.unwrap_or(30),
        timeout_ms: timeout.unwrap_or(600),
    })
}

#[derive(Serialize)]
struct Row<'a> {
    target: &'static str,
    hop: u8,
    address: Option<Ipv4Addr>,
    rtt_ms: Option<f64>,
    asn: Option<u32>,
    country: Option<&'a str>,
    status: &'static str,
    line: &'static str,
}

impl Reply {
    fn terminal(self) -> bool {
        matches!(
            self,
            Self::Reached | Self::Unreachable(_) | Self::Unavailable
        )
    }
}

// Both the standalone ping path and measurements supplied by the Agent
// derive all AS and line information from the embedded data.
fn row(
    (target, ip): Target,
    hop: u8,
    reply: Reply,
    elapsed_ms: f64,
    networks: &Networks,
) -> Row<'_> {
    let (status, address) = match reply {
        Reply::Hop(router) => ("hop", Some(router)),
        Reply::Reached => ("reached", Some(ip)),
        Reply::Unreachable(router) => ("unreachable", router),
        Reply::Unavailable => ("unavailable", None),
        Reply::Timeout => ("timeout", None),
        Reply::Unknown => ("unknown", None),
    };
    let network = address.and_then(|addr| networks.lookup(addr));
    let asn = network.map(|row| row.0);
    let line = if status == "hop" && address != Some(ip) {
        line(asn)
    } else {
        "unknown"
    };
    Row {
        target,
        hop,
        address,
        rtt_ms: address.map(|_| elapsed_ms),
        asn,
        country: network.and_then(|row| row.1),
        status,
        line,
    }
}

fn trace<'a>(
    (target, ip): Target,
    options: &Options,
    networks: &'a Networks,
    mut probe: impl FnMut(Ipv4Addr, u8, u16) -> Reply,
) -> Vec<Row<'a>> {
    let mut rows = Vec::new();
    for hop in 1..=options.max_hops {
        let sent = Instant::now();
        let reply = probe(ip, hop, options.timeout_ms);
        let elapsed_ms = (sent.elapsed().as_secs_f64() * 100_000.).round() / 100.;
        rows.push(row((target, ip), hop, reply, elapsed_ms, networks));
        if reply.terminal() {
            break;
        }
    }
    rows
}

// At most three simultaneous targets. Each thread handles up to five
// destinations sequentially. Join in selection order, not completion order.
fn collect<'a>(
    options: &Options,
    networks: &'a Networks,
    probe: fn(Ipv4Addr, u8, u16) -> Reply,
) -> Option<Vec<Row<'a>>> {
    thread::scope(|scope| {
        let mut workers = Vec::new();
        for group in options.targets.chunks(options.targets.len().div_ceil(3)) {
            workers.push(
                thread::Builder::new()
                    .stack_size(256 * 1024)
                    .spawn_scoped(scope, move || {
                        group
                            .iter()
                            .flat_map(|&t| trace(t, options, networks, probe))
                            .collect::<Vec<_>>()
                    })
                    .ok()?,
            );
        }
        let mut rows = Vec::new();
        for worker in workers {
            rows.extend(worker.join().ok()?);
        }
        Some(rows)
    })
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
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let started = Instant::now();
    let networks = Networks::load()?;
    let results = match env::var_os("FEATHERPROBE_ICMP_INPUT") {
        None => collect(&options, &networks, probe::probe)?,
        Some(mode) if mode == "1" => {
            agent_input::read(std::io::stdin().lock(), &options, &networks)?
        }
        Some(_) => return None,
    };
    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms: started.elapsed().as_millis(),
        results,
    };
    let output = serde_json::to_string(&report).ok()?;
    if output.len() >= 65536 {
        return None;
    }
    println!("{output}");
    Some(())
}

fn main() -> ExitCode {
    let args = env::args_os().skip(1).take(8).collect::<Vec<_>>();
    let text = args.iter().map(|v| v.to_str()).collect::<Option<Vec<_>>>();
    match text.as_deref() {
        Some(["--help"]) => {
            println!(
                "{ID} --json [--targets ID,ID,...] [--max-hops 1..30] [--timeout-ms 100..800]"
            );
            println!("IPv4 ICMP return paths. Defaults: all targets, 30 hops, 600 ms per hop.");
            for (id, ip) in TARGETS {
                println!("  {id}  {ip}");
            }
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
                eprintln!("Unable to prepare or complete route report");
                return ExitCode::FAILURE;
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
    fn no_inference_from_endpoint_or_silent_hops() {
        let table = Networks::load().unwrap();
        let options = parse(&["--targets", "gz_ct,bj_cu"]).unwrap();
        let rows = collect(&options, &table, |_, hop, _| {
            if hop == 1 {
                Reply::Timeout
            } else {
                Reply::Reached
            }
        })
        .unwrap();
        assert_eq!(rows.len(), 4);
        assert!(rows.iter().all(|r| r.line == "unknown"));
        assert_eq!(rows[1].asn, Some(4134));
        assert_eq!(rows[1].target, "gz_ct");
        assert_eq!(rows[2].target, "bj_cu");
        assert!(rows[0].rtt_ms.is_none());
        let rows = collect(&options, &table, |_, _, _| Reply::Unavailable).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows
            .iter()
            .all(|r| r.rtt_ms.is_none() && r.status == "unavailable"));
    }
    #[test]
    fn max_report_fits_stdout() {
        let options = parse(&[]).unwrap();
        let table = Networks::load().unwrap();
        let mut results =
            collect(&options, &table, |_, _, _| Reply::Hop(Ipv4Addr::BROADCAST)).unwrap();
        assert_eq!(results.len(), 390);
        for r in &mut results {
            r.asn = Some(u32::MAX);
            r.country = Some("CN");
            r.line = "unknown";
            r.status = "unreachable";
            r.rtt_ms = Some(149999.99);
        }
        let report = Report {
            schema_version: 1,
            plugin: ID,
            version: VERSION,
            checked_at_ms: 1_800_000_000_000,
            duration_ms: 150000,
            results,
        };
        assert!(serde_json::to_vec(&report).unwrap().len() < 65536);
    }
}
