//! Resource pressure and CPU time for the live metrics frame.
use std::fs::File;
use std::io::Read;
use std::time::{Duration, Instant};

// The aggregate CPU counters and each PSI "some" record fit in one short
// read. Never allocate for the per-core counters or IRQ table in /proc/stat.
fn proc_line<T>(path: &str, parse: fn(&str) -> Option<T>) -> Option<T> {
    let mut buf = [0; 512];
    let n = File::open(path).ok()?.read(&mut buf).ok()?;
    let s = std::str::from_utf8(&buf[..n]).ok()?;
    parse(s.split_once('\n')?.0)
}

// user, nice, system, idle, iowait, irq, softirq, steal. Linux already
// includes guest/guest_nice in user/nice, so do not sum those fields again.
type Ticks = [u64; 8];

fn ticks(line: &str) -> Option<Ticks> {
    let mut fields = line.split_ascii_whitespace();
    if fields.next()? != "cpu" {
        return None;
    }
    let mut values = [0; 8];
    for value in &mut values {
        *value = fields.next()?.parse().ok()?;
    }
    Some(values)
}

pub(super) struct Cpu(Option<Ticks>);

impl Cpu {
    pub fn new() -> Self {
        Self(proc_line("/proc/stat", ticks))
    }

    pub fn sample(&mut self) -> [Option<f64>; 3] {
        self.update(proc_line("/proc/stat", ticks))
            .map_or([None; 3], |values| values.map(Some))
    }

    fn update(&mut self, current: Option<Ticks>) -> Option<[f64; 3]> {
        // After a read error or counter reset, require two good readings.
        let prev = std::mem::replace(&mut self.0, current)?;
        let mut delta = current?;
        let mut total = 0u64;
        for (value, old) in delta.iter_mut().zip(prev) {
            *value = value.checked_sub(old)?;
            total = total.checked_add(*value)?;
        }
        if total == 0 {
            return None;
        }
        let pct = |n: u64| (n as f64 * 1000.0 / total as f64).round() / 10.0;
        Some([
            pct(total - delta[3] - delta[4]),
            pct(delta[4]),
            pct(delta[7]),
        ])
    }
}

fn avg10(line: &str) -> Option<f64> {
    let mut fields = line.split_ascii_whitespace();
    if fields.next()? != "some" {
        return None;
    }
    let value = fields
        .find_map(|s| s.strip_prefix("avg10="))?
        .parse()
        .ok()?;
    (0.0..=100.0).contains(&value).then_some(value)
}

#[derive(Default)]
pub(super) struct Pressure {
    next: Option<Instant>,
    values: [Option<f64>; 3],
}

impl Pressure {
    pub fn sample(&mut self, now: Instant) -> [Option<f64>; 3] {
        self.refresh(now, |path| proc_line(path, avg10));
        self.values
    }

    fn refresh(&mut self, now: Instant, read: impl FnMut(&str) -> Option<f64>) {
        if self.next.is_some_and(|next| now < next) {
            return;
        }
        self.values = [
            "/proc/pressure/cpu",
            "/proc/pressure/memory",
            "/proc/pressure/io",
        ]
        .map(read);
        // Some kernels disable PSI at boot. Avoid probing three absent files
        // on every local sample, but recover from temporary read errors.
        let seconds = if self.values.iter().all(Option::is_none) {
            300
        } else {
            10
        };
        self.next = Some(now + Duration::from_secs(seconds));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_uses_one_interval_without_double_counting_guest_ticks() {
        let mut cpu = Cpu(ticks("cpu  100 0 0 100 10 0 0 5 3 0"));
        let next = ticks("cpu  120 1 2 155 20 1 1 15 9 1");
        assert_eq!(cpu.update(next), Some([35.0, 10.0, 10.0]));
        assert_eq!(cpu.update(next), None);
        assert_eq!(cpu.update(None), None);
        assert_eq!(cpu.update(next), None);
        assert_eq!(cpu.update(ticks("cpu 220 1 2 155 19 1 1 15")), None);
        assert_eq!(
            cpu.update(ticks("cpu 220 1 2 255 19 1 1 15")),
            Some([0.0; 3])
        );
        assert_eq!(ticks("cpu 0 0 0 0 0 0 0"), None);
        assert_eq!(ticks("cpu 0 0 0 bad 0 0 0 0 0 0"), None);
        assert_eq!(ticks("cpu0 0 0 0 0 0 0 0 0"), None);
    }

    #[test]
    fn pressure_only_accepts_some_avg10_percent() {
        assert_eq!(avg10("some avg10=0.00 avg60=12.00 total=1"), Some(0.0));
        assert_eq!(avg10("some avg60=2 avg10=57.39 total=1"), Some(57.39));
        for line in [
            "",
            "full avg10=20",
            "some total=1",
            "some avg10=NaN",
            "some avg10=inf",
            "some avg10=-1",
            "some avg10=100.001",
        ] {
            assert_eq!(avg10(line), None);
        }
    }

    #[test]
    fn pressure_cache_expires_and_backs_off_when_disabled() {
        let mut p = Pressure::default();
        let start = Instant::now();
        let at = |s| start + Duration::from_secs(s);
        p.refresh(start, |path| path.ends_with("memory").then_some(1.5));
        assert_eq!(p.values, [None, Some(1.5), None]);
        p.refresh(at(9), |_| panic!("early refresh"));
        p.refresh(at(10), |_| None);
        assert_eq!(p.values, [None; 3]);
        p.refresh(at(309), |_| panic!("expected backoff"));
        p.refresh(at(310), |_| Some(0.0));
        assert_eq!(p.values, [Some(0.0); 3]);
    }
}
