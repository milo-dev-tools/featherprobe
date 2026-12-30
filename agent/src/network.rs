//! Read interface counters once per sample. Billing choices stay on the Hub.
use serde::Serialize;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::time::{Duration, Instant};

const MAX_INTERFACES: usize = 32;

#[derive(Default, Serialize)]
pub struct Sample {
    net_rx_bps: u64,
    net_tx_bps: u64,
    net_rx_total: u64,
    net_tx_total: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    net_interfaces: Option<Vec<(String, u64, u64)>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    net_interfaces_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    net_default_interface: Option<String>,
}

#[derive(Default)]
pub struct Sampler {
    previous: Option<(Instant, u64, u64)>,
    route: Option<String>,
    checked: Option<Instant>,
}

impl Sampler {
    pub fn new() -> Self {
        let mut sampler = Self::default();
        sampler.sample(Instant::now());
        sampler
    }

    pub fn sample(&mut self, now: Instant) -> Sample {
        if self
            .checked
            .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(30))
        {
            self.route = File::open("/proc/net/route")
                .ok()
                .and_then(|f| default_route(BufReader::new(f)));
            self.checked = Some(now);
        }
        let counters = File::open("/proc/net/dev")
            .ok()
            .and_then(|f| read_devices(BufReader::new(f), self.route.as_deref()));
        self.rates(now, counters)
    }

    fn rates(&mut self, now: Instant, counters: Option<Sample>) -> Sample {
        // A failed read must not become the next zero baseline.
        let Some(mut sample) = counters else {
            return Sample::default();
        };
        let (rx, tx) = (sample.net_rx_total, sample.net_tx_total);
        if let Some((at, old_rx, old_tx)) = self.previous.replace((now, rx, tx)) {
            let seconds = now.duration_since(at).as_secs_f64().max(0.001);
            sample.net_rx_bps = (rx.saturating_sub(old_rx) as f64 / seconds) as u64;
            sample.net_tx_bps = (tx.saturating_sub(old_tx) as f64 / seconds) as u64;
        }
        sample
    }
}

fn selectable(name: &str) -> bool {
    !matches!(name, "" | "." | ".." | "lo")
        && name.len() <= 15
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
}

fn read_devices(mut dev: impl BufRead, route: Option<&str>) -> Option<Sample> {
    for _ in 0..2 {
        if dev.skip_until(b'\n').ok()? == 0 {
            return None;
        }
    }
    let mut sample = Sample::default();
    let mut interfaces = Vec::new();
    let mut line = String::new();
    while dev.read_line(&mut line).ok()? > 0 {
        let (name, rest) = line.rsplit_once(':')?;
        let name = name.trim();
        if name != "lo" {
            // Parse the two fixed columns. Skipping bad tokens would move TX.
            let mut fields = rest.split_ascii_whitespace();
            let rx = fields.next()?.parse::<u64>().ok()?;
            let tx = fields.nth(7)?.parse::<u64>().ok()?;
            sample.net_rx_total = sample.net_rx_total.checked_add(rx)?;
            sample.net_tx_total = sample.net_tx_total.checked_add(tx)?;
            let allowed = selectable(name);
            if allowed && Some(name) == route {
                sample.net_default_interface = Some(name.to_owned());
                if interfaces.len() == MAX_INTERFACES {
                    interfaces.pop();
                    sample.net_interfaces_truncated = true;
                }
            }
            if allowed && interfaces.len() < MAX_INTERFACES {
                interfaces.push((name.to_owned(), rx, tx));
            } else {
                sample.net_interfaces_truncated = true;
            }
        }
        line.clear();
    }
    sample.net_interfaces = Some(interfaces);
    Some(sample)
}

// A hint from the main IPv4 table only. Equal-cost routes on different
// devices provide no unique hint. Never select a billing device automatically.
fn default_route(mut routes: impl BufRead) -> Option<String> {
    const UP: u32 = 0x1;
    const REJECT: u32 = 0x200;
    let mut best = None;
    let mut name: Option<String> = None;
    let mut line = String::new();
    while routes.read_line(&mut line).ok()? > 0 {
        let mut fields = line.split_ascii_whitespace();
        let iface = fields.next()?;
        if fields.next()? == "00000000" {
            let flags = u32::from_str_radix(fields.nth(1)?, 16).ok()?;
            let metric = fields.nth(2)?.parse::<u32>().ok()?;
            if fields.next()? == "00000000" && flags & (UP | REJECT) == UP {
                if best.is_none_or(|m| metric < m) {
                    best = Some(metric);
                    name = selectable(iface).then(|| iface.to_owned());
                } else if best == Some(metric) && name.as_deref() != Some(iface) {
                    name = None;
                }
            }
        }
        line.clear();
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row(name: &str, rx: u64, tx: u64) -> String {
        format!(" {name}: {rx} 1 2 3 4 5 6 7 {tx} 9 10 11 12 13 14 15\n")
    }

    #[test]
    fn metrics_keep_totals_and_export_only_names_and_counters() {
        let dev = format!(
            "header\nheader\n{}{}{}",
            row("lo", 700, 800),
            row("ens3.1", 11, 22),
            row("br-0123_4", 33, 44)
        );
        let network = read_devices(dev.as_bytes(), Some("ens3.1")).unwrap();
        let frame = serde_json::to_value(crate::Metrics {
            network,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(frame["net_rx_total"], 44);
        assert_eq!(frame["net_tx_total"], 66);
        assert_eq!(
            frame["net_interfaces"],
            json!([["ens3.1", 11, 22], ["br-0123_4", 33, 44]])
        );
        assert_eq!(frame["net_default_interface"], "ens3.1");
        assert!(frame.get("net_interfaces_truncated").is_none());
    }

    #[test]
    fn limited_list_keeps_default_and_counts_every_device() {
        let mut dev = String::from("header\nheader\n");
        for name in [".", "..", "bad@name", "1234567890123456"] {
            dev.push_str(&row(name, 1, 2));
        }
        for i in 0..40 {
            dev.push_str(&row(&format!("veth{i}"), 1, 2));
        }
        dev.push_str(&row("ens3", 50, 51));
        let sample = read_devices(dev.as_bytes(), Some("ens3")).unwrap();
        assert_eq!((sample.net_rx_total, sample.net_tx_total), (94, 139));
        assert!(sample.net_interfaces_truncated);
        let list = sample.net_interfaces.unwrap();
        assert_eq!(list.len(), MAX_INTERFACES);
        assert_eq!(list[0].0, "veth0");
        assert_eq!(list[31], ("ens3".into(), 50, 51));
        assert_eq!(sample.net_default_interface.as_deref(), Some("ens3"));
    }

    #[test]
    fn failed_reads_do_not_move_columns_or_reset_rates() {
        let mut sampler = Sampler::default();
        let at = Instant::now();
        let dev = format!("header\nheader\n{}", row("eth0", 1000, 2000));
        sampler.rates(at, read_devices(dev.as_bytes(), None));
        let bad = dev.replace("2000", "bad");
        let unavailable = sampler.rates(
            at + Duration::from_secs(1),
            read_devices(bad.as_bytes(), None),
        );
        assert!(unavailable.net_interfaces.is_none());
        let dev = "header\nheader\neth0: 1010 1 2 x 4 5 6 7 2040 9 10\n";
        let sample = sampler.rates(
            at + Duration::from_secs(2),
            read_devices(dev.as_bytes(), Some("eth1")),
        );
        assert_eq!((sample.net_rx_bps, sample.net_tx_bps), (5, 20));
        assert!(sample.net_default_interface.is_none());
        assert!(read_devices(&b"header\n"[..], None).is_none());
    }

    #[test]
    fn route_hint_requires_a_unique_lowest_metric_on_an_up_default() {
        let mut routes = String::from(
            "Iface Destination Gateway Flags RefCnt Use Metric Mask\n\
             eth0 00000000 00000000 0001 0 0 100 00000000\n\
             down 00000000 00000000 0000 0 0 1 00000000\n\
             reject 00000000 00000000 0201 0 0 2 00000000\n\
             private 00000000 00000000 0001 0 0 1 00FFFFFF\n\
             eth1 00000000 0100000A 0003 0 0 20 00000000\n",
        );
        assert_eq!(default_route(routes.as_bytes()).as_deref(), Some("eth1"));
        routes.push_str("eth2 00000000 00000000 0001 0 0 20 00000000\n");
        assert_eq!(default_route(routes.as_bytes()), None);
    }
}
