use crate::{Direction, Failure, Options, Row, Target, Transfer};
use std::time::{Duration, Instant};

pub(super) trait Session {
    fn family(&self) -> &'static str;
    fn transfer(
        &self,
        transfer: Transfer,
        deadline: Instant,
        bytes: &mut u64,
    ) -> Result<Duration, Failure>;
}

// The same integer schedule is verified on receipt by the Agent and Hub.
// A single request never needs more than 8 MiB, even on a 100 MiB run.
pub(super) fn plan(mib: u64) -> impl Iterator<Item = u64> {
    let count = mib.div_ceil(8).max(mib.min(3));
    (0..count).map(move |i| mib / count + u64::from(i < mib % count))
}

pub(super) fn run<S: Session>(
    options: &Options,
    deadline: Instant,
    mut open: impl FnMut(Target, &str, u64, Instant) -> Result<S, Failure>,
) -> Vec<Row> {
    let count = options.targets.len() * options.directions.len();
    let mut rows = Vec::with_capacity(count);
    for &target in &options.targets {
        // Resolve once per target. Reuse the exact address and client for
        // both directions; never retry a failed lookup or transfer.
        let mut connection = None;
        for &direction in options.directions {
            let start = Instant::now();
            let remaining = (count - rows.len()) as u32;
            let end = start + deadline.saturating_duration_since(start) / remaining;
            let session = connection.get_or_insert_with(|| {
                if start >= end {
                    Err("timeout")
                } else {
                    open(target, options.family, options.per_row_mib, end)
                }
            });
            rows.push(direction_row(
                target,
                direction,
                options.per_row_mib,
                start,
                end,
                session.as_ref().map_err(|&e| e),
            ));
        }
    }
    rows
}

fn direction_row(
    target: Target,
    direction: Direction,
    mib: u64,
    start: Instant,
    end: Instant,
    session: Result<&impl Session, Failure>,
) -> Row {
    let mut row = Row {
        target: target.id,
        direction,
        ip: "unknown",
        status: "failed",
        reason: "none",
        samples: 0,
        bytes: 0,
        elapsed_ms: 0,
        mbps: None,
    };
    match session {
        Err(e) => row.reason = e,
        Ok(session) => {
            row.ip = session.family();
            let mut complete = 0;
            let mut elapsed = Duration::ZERO;
            for (index, size) in plan(mib).enumerate() {
                if Instant::now() >= end {
                    row.reason = "timeout";
                    break;
                }
                let transfer = Transfer {
                    index,
                    direction,
                    mib: size,
                };
                let mut used = 0;
                let sample = session.transfer(transfer, end, &mut used);
                row.bytes += used;
                match sample {
                    Ok(duration) if used == transfer.bytes() && !duration.is_zero() => {
                        elapsed += duration;
                        complete += used;
                        row.samples += 1;
                    }
                    other => {
                        row.reason = other.err().unwrap_or("invalid_response");
                        break;
                    }
                }
            }
            if complete != 0 {
                // Aggregate payload divided by total completed request time,
                // including TLS setup when cold. Partial samples never enter.
                let rate = complete as f64 * 8.0 / elapsed.as_secs_f64() / 1_000_000.0;
                row.mbps = Some((rate * 1000.0).round() / 1000.0);
                row.status = if row.reason == "none" {
                    "ok"
                } else {
                    "partial"
                };
            }
        }
    }
    row.elapsed_ms = (start.elapsed().as_millis() as u64).max(u64::from(row.bytes > 0));
    row
}
