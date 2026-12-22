//! Single-stream, single-threaded Cloudflare test. The budget covers application
//! test bytes, excluding HTTP/TLS overhead and small control responses.
use std::time::{Duration, Instant};

mod https;

const MIB: u64 = 1024 * 1024;
const SAMPLES: u64 = 5;
type Failure = &'static str;

#[derive(Debug, Default)]
pub struct Measurement {
    pub latency_ms: Option<f64>,
    pub jitter_ms: Option<f64>,
    pub ip_version: Option<u8>,
    pub error: Option<Failure>,
    pub download: Direction,
    pub upload: Direction,
}

#[derive(Debug, Default)]
pub struct Direction {
    /// Includes incomplete transfers. Only fully verified samples affect speeds.
    pub bytes: u64,
    pub mbps: Option<f64>,
    pub peak_mbps: Option<f64>,
    pub samples: Vec<f64>,
    pub error: Option<Failure>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Transfer {
    Download(u64),
    Upload(u64),
}

pub fn measure(budget_mib: u64, family: &str, deadline: Instant) -> Measurement {
    let failed = |error| Measurement {
        error: Some(error),
        download: Direction {
            error: Some(error),
            ..Default::default()
        },
        upload: Direction {
            error: Some(error),
            ..Default::default()
        },
        ..Default::default()
    };
    if !(10..=500).contains(&budget_mib) || !matches!(family, "auto" | "4" | "6") {
        return failed("invalid_params");
    }
    if Instant::now() >= deadline {
        return failed("timeout");
    }
    let address = match https::resolve(family) {
        _ if Instant::now() >= deadline => return failed("timeout"),
        Ok(address) => address,
        Err(error) => return failed(error),
    };
    let client = https::client(address);
    let mut result = run(budget_mib * MIB, deadline, |transfer, end, bytes| {
        https::request(&client, transfer, end, bytes)
    });
    result.ip_version = Some(if address.is_ipv4() { 4 } else { 6 });
    result
}

fn run(
    budget: u64,
    deadline: Instant,
    mut request: impl FnMut(Transfer, Instant, &mut u64) -> Result<Duration, Failure>,
) -> Measurement {
    let mut result = Measurement::default();
    // Bound the entire warm-up + latency phase so that a slow edge cannot
    // consume the time reserved for the two throughput tests.
    let now = Instant::now();
    let latency_end =
        now + (deadline.saturating_duration_since(now) / 4).min(Duration::from_secs(8));
    let mut latency = Vec::new();
    for i in 0..=SAMPLES {
        match request(Transfer::Download(0), latency_end, &mut 0) {
            Ok(elapsed) if i > 0 => latency.push(elapsed.as_secs_f64() * 1000.0),
            Ok(_) => {} // Discard the cold TCP/TLS connection.
            Err(error) => {
                result.error = Some(error);
                break;
            }
        }
    }
    if latency.len() >= 2 {
        let sum = latency
            .windows(2)
            .map(|pair| (pair[1] - pair[0]).abs())
            .sum::<f64>();
        result.jitter_ms = Some(sum / (latency.len() - 1) as f64);
    }
    if !latency.is_empty() {
        latency.sort_unstable_by(f64::total_cmp);
        let n = latency.len();
        result.latency_ms = Some((latency[(n - 1) / 2] + latency[n / 2]) / 2.0);
    }

    // Reserve at least half of the remaining time for upload. Time left
    // over after a completed or failed download is available for upload.
    let now = Instant::now();
    let download_end = now + deadline.saturating_duration_since(now) / 2;
    for (direction, end, make_transfer) in [
        (
            &mut result.download,
            download_end,
            Transfer::Download as fn(u64) -> Transfer,
        ),
        (&mut result.upload, deadline, Transfer::Upload),
    ] {
        let mut remaining = budget / 2;
        let mut completed = 0;
        let mut elapsed = Duration::ZERO;
        for i in 0..SAMPLES {
            // Start small even on a large budget, preserving a usable first
            // result on slow links. Divide the remainder without rounding up.
            let size = if i == 0 {
                MIB
            } else {
                remaining / (SAMPLES - i)
            };
            remaining -= size;
            match request(make_transfer(size), end, &mut direction.bytes) {
                Ok(duration) if !duration.is_zero() => {
                    direction.samples.push(mbps(size, duration));
                    completed += size;
                    elapsed += duration;
                }
                outcome => {
                    direction.error = Some(outcome.err().unwrap_or("invalid_response"));
                    break;
                }
            }
        }
        if completed > 0 {
            direction.mbps = Some(mbps(completed, elapsed));
            direction.peak_mbps = direction.samples.iter().copied().reduce(f64::max);
        }
    }
    result
}

fn mbps(bytes: u64, duration: Duration) -> f64 {
    bytes as f64 * 8.0 / duration.as_secs_f64() / 1_000_000.0
}

#[cfg(test)]
mod tests;
