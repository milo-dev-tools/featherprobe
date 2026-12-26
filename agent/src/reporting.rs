//! Per-connection demand. Sampling and the independent connection watchdog
//! continue when no browser needs a live stream.
use super::Metrics;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Idle,
    Overview,
    Detail,
}

#[derive(Default)]
pub(super) struct Reporting {
    mode: Option<Mode>,
    threshold: f64,
    cpu_alarm: bool,
    storage_alarm: bool,
    refresh: bool,
    next_history: Option<Instant>,
}

impl Reporting {
    pub fn configure(&mut self, msg: &serde_json::Value) {
        let mode = match msg["mode"].as_str() {
            Some("idle") => Mode::Idle,
            Some("overview") => Mode::Overview,
            Some("detail") => Mode::Detail,
            _ => return,
        };
        let Some(threshold) = msg["threshold"]
            .as_f64()
            .filter(|v| (50.0..=99.0).contains(v))
        else {
            return;
        };
        self.refresh |= self.mode != Some(mode) || self.threshold != threshold;
        self.mode = Some(mode);
        self.threshold = threshold;
    }

    pub fn interval(&self, base: u64, busy: bool) -> Duration {
        // Never slow down an explicitly faster sampling interval. Peers
        // without a demand message keep the existing interval protocol.
        Duration::from_secs(match self.mode {
            None => base,
            Some(mode) if busy || mode == Mode::Detail => base.min(2),
            Some(_) => base.min(5),
        })
    }

    // One monotonic schedule for local samples, a second one for history.
    // A switch e.g. from 2s to 5s at t=28 must not skip the t=30 point.
    pub fn wait(&self, now: Instant, last: Instant, base: u64, busy: bool) -> Duration {
        let sampling = self
            .interval(base, busy)
            .saturating_sub(now.saturating_duration_since(last));
        match (self.mode, self.next_history) {
            (Some(_), Some(next)) => sampling.min(next.saturating_duration_since(now)),
            _ => sampling,
        }
    }

    pub fn publish(&mut self, now: Instant, busy: bool, m: &Metrics) -> bool {
        const HISTORY: Duration = Duration::from_secs(30);
        let Some(mode) = self.mode else {
            // The first metrics frame normally precedes the hello response.
            self.next_history = Some(now + HISTORY);
            return true;
        };
        // Match checkMetricAlerts on the wire, including rounding of CPU,
        // a strict threshold and absent/zero totals. Send every hot sample
        // and the first normal sample, independent of the periodic deadline.
        let above = |used: u64, total: u64| {
            total > 0 && used as f64 / total as f64 * 100.0 > self.threshold
        };
        // A missing interval is neither a healthy sample nor an ongoing
        // incident. Keep the last known CPU state until a real reading.
        let cpu = m.cpu_pct.map(|value| value > self.threshold);
        let cpu_event = cpu.is_some_and(|hot| hot || self.cpu_alarm);
        if let Some(hot) = cpu {
            self.cpu_alarm = hot;
        }
        let storage_alarm = above(m.mem_used, m.mem_total) || above(m.disk_used, m.disk_total);
        let periodic = self.next_history.is_none_or(|when| now >= when);
        if periodic {
            let due = self.next_history.unwrap_or(now);
            self.next_history = Some(if now.duration_since(due) < Duration::from_secs(5) {
                due + HISTORY
            } else {
                now + HISTORY
            });
        }
        let send = mode != Mode::Idle
            || busy
            || self.refresh
            || periodic
            || cpu_event
            || storage_alarm
            || self.storage_alarm;
        self.storage_alarm = storage_alarm;
        self.refresh = false;
        send
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(mode: &str, threshold: f64) -> serde_json::Value {
        json!({"mode":mode, "threshold":threshold})
    }

    #[test]
    fn idle_catches_one_sample_incidents_and_recovery_without_shifting_history() {
        let mut r = Reporting::default();
        let now = Instant::now();
        r.configure(&config("idle", 85.0));
        let mut times = Vec::new();
        for n in 0..=24 {
            let m = Metrics {
                cpu_pct: Some(if n == 2 { 85.1 } else { 85.0 }),
                mem_total: 1000,
                mem_used: if n == 8 { 851 } else { 500 },
                disk_total: 100,
                disk_used: if n == 14 || n == 15 { 99 } else { 85 },
                ..Default::default()
            };
            if r.publish(now + Duration::from_secs(n * 5), false, &m) {
                times.push(n * 5);
            }
        }
        assert_eq!(times, [0, 10, 15, 30, 40, 45, 60, 70, 75, 80, 90, 120]);
    }

    #[test]
    fn missing_cpu_preserves_the_last_alarm_until_valid_recovery() {
        let mut r = Reporting::default();
        let start = Instant::now();
        let at = |s| start + Duration::from_secs(s);
        r.configure(&config("idle", 85.0));
        let mut m = Metrics {
            cpu_pct: Some(95.0),
            ..Default::default()
        };
        assert!(r.publish(start, false, &m));
        m.cpu_pct = None;
        assert!(!r.publish(at(5), false, &m));
        assert!(r.publish(at(30), false, &m));
        m.cpu_pct = Some(20.0);
        assert!(r.publish(at(35), false, &m));
        assert!(!r.publish(at(40), false, &m));
    }

    #[test]
    fn history_stays_on_schedule_across_mode_switches_and_sampler_drift() {
        let mut r = Reporting::default();
        let start = Instant::now();
        let at = |s| start + Duration::from_secs(s);
        let m = Metrics::default();
        assert!(r.publish(start, false, &m)); // handshake pending
        r.configure(&config("detail", 85.0));
        assert!(r.publish(at(28), false, &m));
        r.configure(&config("idle", 85.0));
        assert_eq!(r.wait(at(28), at(28), 5, false), Duration::from_secs(2));
        let late = at(30) + Duration::from_millis(120);
        assert!(r.publish(late, false, &m));
        assert!(!r.publish(at(55), false, &m));
        assert!(r.publish(at(60), false, &m));
        assert!(r.publish(at(150), false, &m));
        assert_eq!(r.wait(at(150), at(150), 5, false), Duration::from_secs(5));
    }

    #[test]
    fn viewer_busy_threshold_and_legacy() {
        let mut r = Reporting::default();
        let now = Instant::now();
        let m = Metrics {
            cpu_pct: Some(70.0),
            ..Default::default()
        };
        assert_eq!(r.interval(17, true).as_secs(), 17);
        assert!(r.publish(now, false, &m));
        r.configure(&config("idle", 85.0));
        assert!(r.publish(now, false, &m));
        assert!(!r.publish(now, false, &m));
        assert!(r.publish(now, true, &m));
        assert_eq!(r.interval(5, true).as_secs(), 2);
        r.configure(&config("detail", 100.0));
        r.configure(&config("bogus", 60.0));
        assert!(!r.publish(now, false, &m));
        r.configure(&config("idle", 69.0));
        assert!(r.publish(now, false, &m));
        assert!(r.publish(now, false, &m));
        r.configure(&config("overview", 85.0));
        assert_eq!(r.interval(5, false).as_secs(), 5);
        assert_eq!(r.interval(2, false).as_secs(), 2);
        r.configure(&config("detail", 85.0));
        assert_eq!(r.interval(5, false).as_secs(), 2);
        assert_eq!(r.interval(1, false).as_secs(), 1);
        assert!(r.publish(now, false, &m));
    }
}
