//! One process per check. Only versioned, structured output goes to stdout.
mod dns;
mod evidence;
mod page;
mod probe;
mod rules;
#[cfg(test)]
mod samples;

use serde::Serialize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

type Service = (&'static str, &'static str);
const SERVICES: &[Service] = &[
    ("netflix", "https://www.netflix.com/title/81280792"),
    ("disneyplus", "https://www.disneyplus.com/"),
    ("youtube_premium", "https://www.youtube.com/premium"),
    ("prime_video", "https://www.primevideo.com/"),
    ("hbo_max", "https://www.hbomax.com/"),
    ("spotify", "https://open.spotify.com/"),
    ("tiktok", "https://www.tiktok.com/"),
    ("chatgpt", "https://chatgpt.com/"),
    ("claude", "https://claude.ai/"),
    ("gemini", "https://gemini.google.com/app"),
];

const HELP: &str =
    "featherprobe-media [--ip 4|6|both] [--services ID,ID] [--timeout 1..15] [--jobs 1..3] [--json|--pretty]
  --list       Print supported service IDs and exit
  --ip         IPv4, IPv6, or both (default)
  --services   Comma-separated IDs, default all
  --timeout    Seconds per service and IP family, default 8
  --jobs       Parallel checks (default 3, use 1 for small VPS)
  --json       One JSON line (default)
  --pretty     Indented JSON
Anonymous HTTPS checks include page, market and DNS evidence.
No accounts, playback, purchases or AI conversations are tested.";

struct Options {
    services: Vec<Service>,
    families: &'static [u8],
    timeout: Duration,
    pretty: bool,
    jobs: usize,
}

fn options(mut args: impl Iterator<Item = String>) -> Result<Options, String> {
    let mut opt = Options {
        services: SERVICES.to_vec(),
        families: &[4, 6],
        timeout: Duration::from_secs(8),
        pretty: false,
        jobs: 3,
    };
    while let Some(arg) = args.next() {
        let mut value = || {
            args.next()
                .ok_or_else(|| format!("missing value for {arg}"))
        };
        match arg.as_str() {
            "--json" => opt.pretty = false,
            "--pretty" => opt.pretty = true,
            "--ip" => {
                opt.families = match value()?.as_str() {
                    "4" => &[4],
                    "6" => &[6],
                    "both" => &[4, 6],
                    _ => return Err("--ip expects 4, 6 or both".into()),
                }
            }
            "--jobs" => {
                opt.jobs = value()?
                    .parse::<usize>()
                    .ok()
                    .filter(|n| (1..=3).contains(n))
                    .ok_or("--jobs expects 1..3")?;
            }
            "--timeout" => {
                let secs = value()?
                    .parse::<u64>()
                    .ok()
                    .filter(|n| (1..=15).contains(n))
                    .ok_or("--timeout expects 1..15 seconds")?;
                opt.timeout = Duration::from_secs(secs);
            }
            "--services" => {
                opt.services.clear();
                for id in value()?.split(',').map(str::trim) {
                    let service = SERVICES
                        .iter()
                        .find(|s| s.0 == id)
                        .ok_or("unknown service, see --list")?;
                    if !opt.services.contains(service) {
                        opt.services.push(*service);
                    }
                }
            }
            _ => return Err("unknown argument, see --help".into()),
        }
    }
    Ok(opt)
}

#[derive(Serialize)]
struct Report {
    schema_version: u8,
    plugin: &'static str,
    version: &'static str,
    checked_at_ms: u128,
    duration_ms: u128,
    results: Vec<probe::ResultRow>,
}

fn run(opt: &Options, check: impl Fn(Service, u8, Duration) -> probe::ResultRow + Sync) -> Report {
    let start = Instant::now();
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let jobs: Vec<_> = opt
        .services
        .iter()
        .flat_map(|&s| opt.families.iter().map(move |&ip| (s, ip)))
        .collect();
    let index = AtomicUsize::new(0);
    let mut rows = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..jobs.len().min(opt.jobs))
            .map(|_| {
                scope.spawn(|| {
                    let mut done = Vec::new();
                    loop {
                        let i = index.fetch_add(1, Ordering::Relaxed);
                        let Some(&(service, ip)) = jobs.get(i) else {
                            break;
                        };
                        done.push((i, check(service, ip, opt.timeout)));
                    }
                    done
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|w| w.join().expect("probe thread"))
            .collect::<Vec<_>>()
    });
    rows.sort_unstable_by_key(|item| item.0);
    Report {
        schema_version: 1,
        plugin: "featherprobe-media",
        version: env!("CARGO_PKG_VERSION"),
        checked_at_ms,
        duration_ms: start.elapsed().as_millis(),
        results: rows.into_iter().map(|(_, row)| row).collect(),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() == 1 {
        match args[0].as_str() {
            "--help" | "-h" => {
                println!("{HELP}");
                return;
            }
            "--version" => {
                println!("featherprobe-media {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "--list" => {
                println!(
                    "{}",
                    serde_json::json!(SERVICES.iter().map(|s| s.0).collect::<Vec<_>>())
                );
                return;
            }
            _ => {}
        }
    }
    let opt = options(args.into_iter()).unwrap_or_else(|err| {
        eprintln!("{err}");
        std::process::exit(2)
    });
    // Match the small TLS provider used by the Linux probe.
    #[allow(deprecated)]
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("TLS provider");
    let report = run(&opt, probe::check);
    let encoded = if opt.pretty {
        serde_json::to_string_pretty(&report)
    } else {
        serde_json::to_string(&report)
    };
    println!("{}", encoded.expect("serialize report"));
}

#[cfg(test)]
mod tests {
    use super::*;
    fn parse(s: &str) -> Result<Options, String> {
        options(s.split_whitespace().map(str::to_owned))
    }
    #[test]
    fn stable_order_and_no_duplicate_jobs() {
        let opt = parse("--ip 6 --services claude,netflix,claude --timeout 4 --jobs 1").unwrap();
        assert_eq!(opt.services, [SERVICES[8], SERVICES[0]]);
        assert_eq!(opt.families, [6]);
        assert_eq!(opt.jobs, 1);
        assert_eq!(opt.timeout, Duration::from_secs(4));
        assert_eq!(parse("").unwrap().families, [4, 6]);
    }
    #[test]
    fn rejects_untrusted_targets_and_bad_options() {
        for s in [
            "--url https://test.invalid",
            "--ip 5",
            "--jobs 0",
            "--jobs 4",
            "--services netflix,",
            "--services https://test.invalid",
            "--timeout 0",
            "--timeout 16",
            "--ip",
        ] {
            assert!(parse(s).is_err(), "{s}");
        }
    }
}
