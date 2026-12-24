//! An on-demand, read-only Linux performance sample. No commands or network.
mod process;
mod resources;

use process::{Entry, Ranks};
use resources::Stats;
use serde::Serialize;
use std::env;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_VALUE: f64 = 1_000_000_000_000.0;
const MAX_BYTES: usize = 4096;

fn parse(args: &[&str]) -> Option<(u64, bool)> {
    let (mut seconds, mut top) = (None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--seconds", s @ ("1" | "2")] if seconds.is_none() => seconds = s.parse().ok(),
            ["--processes", mode @ ("top" | "summary")] if top.is_none() => {
                top = Some(mode == "top")
            }
            _ => return None,
        }
    }
    Some((seconds.unwrap_or(1), top.unwrap_or(true)))
}

#[derive(Serialize)]
struct Row<'a> {
    kind: &'static str,
    rank: usize,
    pid: Option<u32>,
    name: Option<&'a str>,
    #[serde(serialize_with = "serialize_measurement")]
    value: Option<f64>,
}

// Emit counters, interval and state codes as JSON integers. All measurements
// are nonnegative and bounded by MAX_VALUE before serialization.
fn serialize_measurement<S: serde::Serializer>(
    v: &Option<f64>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match v {
        Some(x) if x.fract() == 0. => serializer.serialize_u64(*x as u64),
        _ => v.serialize(serializer),
    }
}

fn rounded(v: Option<f64>) -> Option<f64> {
    v.filter(|x| (0.0..=MAX_VALUE).contains(x))
        .map(|x| (x * 100.).round() / 100.)
}

fn rows<'a>(stats: &Stats, procs: Option<&'a Ranks>) -> Vec<Row<'a>> {
    let mut items = Vec::with_capacity(45);
    let mut metric = |kind, value: Option<f64>| {
        // One 512-byte sector in a two-second window is 0.000244 MiB/s.
        // Rounding these readings to hundredths would incorrectly show zero.
        let value = if matches!(kind, "read_mib_s" | "write_mib_s") {
            value.map(|n| (n * 1_000_000.).round() / 1_000_000.)
        } else {
            rounded(value)
        };
        items.push(Row {
            kind,
            rank: 0,
            pid: None,
            name: None,
            value,
        })
    };
    macro_rules! gauges {
        ($($field:ident),+) => { $(metric(stringify!($field),stats.$field);)+ };
    }
    gauges!(
        cores,
        load1,
        load5,
        load15,
        cpu_busy,
        iowait,
        steal,
        mem_total_mib,
        mem_available_mib,
        swap_total_mib,
        swap_free_mib,
        read_mib_s,
        write_mib_s,
        swap_in_mib_s,
        swap_out_mib_s,
        cpu_psi,
        io_psi,
        mem_psi,
        running,
        blocked
    );
    metric("visible", procs.map(|p| p.visible as f64));
    metric("truncated", procs.map(|p| u8::from(p.truncated) as f64));
    metric("disk_sample_ms", Some(stats.disk_sample_ms as f64));
    metric("disk_state", Some(stats.disk_state as u8 as f64));
    metric("psi_state", Some(stats.psi_state as u8 as f64));
    if let Some(p) = procs {
        for (kind, list) in [("cpu_top", &p.cpu), ("rss_top", &p.memory)] {
            for entry in list {
                let Entry {
                    pid,
                    name,
                    cpu,
                    rss_mib,
                } = entry;
                let Some(value) = rounded(if kind == "cpu_top" { *cpu } else { *rss_mib }) else {
                    continue;
                };
                let rank = items
                    .last()
                    .filter(|r| r.kind == kind)
                    .map_or(1, |r| r.rank + 1);
                items.push(Row {
                    kind,
                    rank,
                    pid: Some(*pid),
                    name: Some(name),
                    value: Some(value),
                });
            }
        }
    }
    items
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

fn encode(mut report: Report) -> Option<String> {
    // The original signed release allows 4096 bytes including LF. Bound
    // names by UTF-8 bytes and keep all metrics and both full rankings.
    for limit in [32, 16, 8] {
        for row in &mut report.results {
            if let Some(name) = row.name {
                row.name = Some(&name[..name.floor_char_boundary(limit)]);
            }
        }
        let line = serde_json::to_string(&report).ok()?;
        if line.len() < MAX_BYTES {
            return Some(line);
        }
    }
    None
}

fn run(seconds: u64, top: bool) -> Option<()> {
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let start = Instant::now();
    let before = top.then(process::sample);
    let first = resources::sample();
    std::thread::sleep(Duration::from_secs(seconds));
    let stats = resources::summarize(&first, &resources::sample());
    let ranks = before.map(|a| process::rank(&a, &process::sample()));
    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms: start.elapsed().as_millis(),
        results: rows(&stats, ranks.as_ref()),
    };
    println!("{}", encode(report)?);
    Some(())
}

fn main() -> ExitCode {
    let args = env::args_os().skip(1).take(6).collect::<Vec<_>>();
    let args = args.iter().map(|s| s.to_str()).collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--help"]) => {
            println!("{ID} --json [--seconds 1|2] [--processes top|summary]");
            println!("Linux system diagnostics. Default: sample for 1 second with CPU and RSS top 10. Use summary to skip process collection.");
            return ExitCode::SUCCESS;
        }
        Some(["--version"]) => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(["--json", rest @ ..]) => {
            if let Some((seconds, top)) = parse(rest) {
                if run(seconds, top).is_some() {
                    return ExitCode::SUCCESS;
                }
                eprintln!("Unable to produce diagnostics");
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
    fn full_rankings_fit_the_original_limit() {
        let entries: Vec<_> = (1..=10)
            .map(|i| Entry {
                pid: 2147483647 - i,
                name: "名".repeat(10),
                cpu: Some(MAX_VALUE - 0.01),
                rss_mib: Some(MAX_VALUE - 0.01),
            })
            .collect();
        let ranks = Ranks {
            cpu: entries.clone(),
            memory: entries,
            visible: 8192,
            truncated: true,
        };
        let mut results = rows(&Stats::default(), Some(&ranks));
        assert_eq!(results.len(), 45);
        for row in &mut results[..20] {
            row.value = Some(MAX_VALUE - 0.01);
        }
        results[22].value = Some(4999.);
        let report = Report {
            schema_version: 1,
            plugin: ID,
            version: VERSION,
            checked_at_ms: 1799999999999,
            duration_ms: 4999,
            results,
        };
        let output = encode(report).unwrap();
        assert!(output.len() < MAX_BYTES);
        assert_eq!(output.matches("cpu_top").count(), 10);
        assert_eq!(output.matches("rss_top").count(), 10);
    }

    #[test]
    fn missing_metrics_stay_null() {
        let stats = Stats::default();
        let items = rows(&stats, None);
        assert_eq!(items.len(), 25);
        assert!(items[..22]
            .iter()
            .all(|r| r.value.is_none() && r.name.is_none() && r.pid.is_none() && r.rank == 0));
        assert_eq!(rounded(Some(0.0)), Some(0.0));
        assert!(rounded(Some(f64::NAN)).is_none());
    }

    #[test]
    fn a_single_sector_is_not_an_idle_disk() {
        let stats = Stats {
            read_mib_s: Some(1. / 4096.),
            write_mib_s: Some(0.),
            disk_sample_ms: 2000,
            disk_state: resources::DiskState::Ready,
            psi_state: resources::PsiState::Missing,
            ..Stats::default()
        };
        let items = serde_json::to_value(rows(&stats, None)).unwrap();
        assert_eq!(items[11]["value"], 0.000244);
        assert_eq!(items[12]["value"], 0);
        assert_eq!(items[22]["value"], 2000);
        assert_eq!(items[23]["value"], 0);
        assert_eq!(items[24]["value"], 1);
    }
}
