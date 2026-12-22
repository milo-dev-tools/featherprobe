use std::env;
use std::process::ExitCode;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_WINDOWS: &str = "1,5,15";

// The three columns in /proc/loadavg are ordered by averaging window.
const MINUTES: [u8; 3] = [1, 5, 15];

fn columns(value: &str) -> Option<Vec<usize>> {
    let mut selected = Vec::new();
    for token in value.split(',') {
        let index = match token {
            "1" => 0,
            "5" => 1,
            "15" => 2,
            _ => return None,
        };
        if selected.contains(&index) {
            return None;
        }
        selected.push(index);
    }
    Some(selected)
}

fn row(source: &str, index: usize) -> String {
    let window = MINUTES[index];
    let load = source
        .split_ascii_whitespace()
        .nth(index)
        .and_then(|token| token.parse::<f64>().ok())
        .filter(|number| (0.0..=1_000_000.0).contains(number));
    // Only bounded numbers and fixed status values enter the JSON.
    let (value, status) = match load {
        Some(number) => (number.to_string(), "ok"),
        None => ("null".to_string(), "unavailable"),
    };
    format!(r#"{{"window_min":{window},"load":{value},"status":"{status}"}}"#)
}

fn report(selected: &[usize]) -> ExitCode {
    let started = Instant::now();
    let Ok(time) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        eprintln!("Invalid system clock");
        return ExitCode::FAILURE;
    };
    let source = if cfg!(target_os = "linux") {
        std::fs::read_to_string("/proc/loadavg").unwrap_or_default()
    } else {
        String::new()
    };
    let rows = selected
        .iter()
        .map(|&index| row(&source, index))
        .collect::<Vec<_>>()
        .join(",");
    println!(
        concat!(
            r#"{{"schema_version":1,"plugin":"{}","version":"{}","#,
            r#""checked_at_ms":{},"duration_ms":{},"results":[{}]}}"#
        ),
        ID,
        VERSION,
        time.as_millis(),
        started.elapsed().as_millis(),
        rows
    );
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    let windows = match args.as_slice() {
        [flag] if flag == "--help" => {
            println!("{ID} --json [--windows 1,5,15] | --version | --help");
            println!("Select load averages for 1, 5 or 15 minutes, each once. Defaults to {DEFAULT_WINDOWS}.");
            return ExitCode::SUCCESS;
        }
        [flag] if flag == "--version" => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        [flag] if flag == "--json" => Some(DEFAULT_WINDOWS),
        [flag, option, value] if flag == "--json" && option == "--windows" => value.to_str(),
        _ => None,
    };
    match windows.and_then(columns) {
        Some(selected) => report(&selected),
        None => {
            eprintln!("Invalid arguments. Run {ID} --help");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_requested_columns_are_reported() {
        let source = "0.10 0.25 1.75 1/203 13891\n";
        assert_eq!(row(source, 2), r#"{"window_min":15,"load":1.75,"status":"ok"}"#);
        assert_eq!(row(source, 0), r#"{"window_min":1,"load":0.1,"status":"ok"}"#);
    }

    #[test]
    fn invalid_samples_are_unavailable() {
        for source in ["", "malformed", "NaN", "inf", "-1", "1000001"] {
            assert_eq!(
                row(source, 0),
                r#"{"window_min":1,"load":null,"status":"unavailable"}"#
            );
        }
    }
}
