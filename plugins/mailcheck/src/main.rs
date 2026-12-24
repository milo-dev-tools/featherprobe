//! Outbound mail prerequisites. Results contain only fixed labels and measurements.
mod dns;
mod lookup;
mod net;
mod smtp;
#[cfg(test)]
mod tests;

use serde::Serialize;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const CHECKS: &[&str] = &["smtp", "dns", "reputation"];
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
        checks: checks.unwrap_or_else(|| vec!["smtp"]),
        families: families.unwrap_or(&["4"]),
    })
}

#[derive(Serialize, Debug)]
struct Row {
    kind: &'static str,
    ip: &'static str,
    status: &'static str,
    source: &'static str,
    reason: &'static str,
    tcp_ms: Option<u64>,
    tls: Option<&'static str>,
    code: Option<u16>,
    ptr: Option<&'static str>,
    blocklist: Option<&'static str>,
    abuse: Option<&'static str>,
}
impl Row {
    fn new(kind: &'static str, ip: &'static str, source: &'static str) -> Self {
        Self {
            kind,
            ip,
            source,
            status: "ok",
            reason: "none",
            tcp_ms: None,
            tls: None,
            code: None,
            ptr: None,
            blocklist: None,
            abuse: None,
        }
    }
    fn state(mut self, status: &'static str, reason: &'static str) -> Self {
        self.status = status;
        self.reason = reason;
        self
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

fn report(
    options: &Options,
    mut smtp: impl FnMut(&'static str, Instant) -> Vec<Row>,
    mut get: impl FnMut(&'static str, &str, &str, usize, Instant) -> CheckResult<Vec<u8>>,
) -> Option<String> {
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let start = Instant::now();
    let end = start + BUDGET;
    let mut rows = Vec::new();
    // Reuse one egress observation per family, including failures.
    let mut egress = [None, None];
    for &name in &options.checks {
        for (i, &ip) in options.families.iter().enumerate() {
            if name == "smtp" {
                rows.extend(smtp(ip, end));
                continue;
            }
            let mut request =
                |host: &'static str, path: &str, limit| get(host, path, ip, limit, end);
            let addr = *egress[i].get_or_insert_with(|| lookup::egress(ip, &mut request));
            rows.push(match addr {
                Err(reason) => Row::new(name, ip, "ipify").state("unavailable", reason),
                Ok(addr) if name == "dns" => dns::run(ip, addr, request),
                Ok(addr) => lookup::reputation(ip, addr, request),
            });
        }
    }
    if rows.is_empty() || rows.len() > 10 {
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
            println!("{ID} --json [--checks smtp,dns,reputation] [--ip 4|6|both]");
            println!("Defaults: smtp only, IPv4. --list prints supported checks.");
            println!("smtp waits for greetings on Microsoft 365 (25, 587) and Gmail (465 with implicit TLS).");
            println!("No SMTP commands, STARTTLS, sign-in or mail. Results do not establish deliverability.");
            println!("dns checks PTR and forward records via Google Public DNS. reputation checks general ipto flags.");
            println!(
                "Both opt-in checks use ipify. Selected services see your IP. 50 s soft limit."
            );
        }
        Some(["--json", rest @ ..]) if rest.len() <= 4 => {
            let Some(options) = parse(rest) else {
                return invalid();
            };
            let Some(line) = report(&options, smtp::run, net::get) else {
                eprintln!("Report unavailable");
                return ExitCode::FAILURE;
            };
            println!("{line}");
        }
        _ => return invalid(),
    }
    ExitCode::SUCCESS
}
