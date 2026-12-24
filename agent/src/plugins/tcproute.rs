//! One-way TCP route observations. Only this Agent chooses endpoints and opens
//! sockets. The offline, signed ASN annotator gets a pipe and no socket access.
mod probe;

use super::{restrict::Network, Descriptor, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    net::{IpAddr, SocketAddr, ToSocketAddrs},
    process::ChildStdin,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub(super) const ID: &str = "featherprobe-tcproute";
// Only this signed descriptor may use the separately enabled TCP broker.
const APPROVED: &str = "1d0902d363b38b1d3d4328e6a1b9a59cc7f1e120c57e8704f6b1aae8eb706092";
const REGIONS: [&str; 4] = ["bj", "sh", "gd", "sc"];
const CARRIERS: [&str; 3] = ["ct", "cu", "cm"];
const PORT: u16 = 80;
const MAX_INPUT: usize = 65_536;

pub(super) fn reviewed(doc: &Value) -> bool {
    let m = &doc["manifest"];
    m["id"] == ID
        && m["version"] == "0.1.0"
        && m["name"] == "TCP 回程线路检测"
        && m["category"] == "network"
        && doc["metadata"]["author"] == "FeatherProbe"
        && doc["metadata"]["min_agent_version"] == "0.13.0"
        && doc.get("cost").is_none()
        && m["permissions"] == json!(["network.tcp_route"])
        && m["cache_ttl_sec"] == 300
        && m["limits"]
            == json!({
                "timeout_sec":75,"memory_mib":32,"min_interval_sec":120,
                "stdout_bytes":65536,"stderr_bytes":1024
            })
        && m["parameters"]
            == json!({
                "region":{"type":"enum","choices":REGIONS,"default":"bj"},
                "carriers":{"type":"enum_list","choices":CARRIERS,"default":CARRIERS},
                "ip":{"type":"enum","choices":["4","6"],"default":"4"},
                "rounds":{"type":"integer","minimum":1,"maximum":3,"default":2},
                "max_hops":{"type":"integer","minimum":1,"maximum":25,"default":24},
                "timeout_ms":{"type":"integer","minimum":100,"maximum":800,"default":500}
            })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    region: String,
    carriers: Vec<String>,
    ip: String,
    rounds: u8,
    max_hops: u8,
    timeout_ms: u16,
}

pub(super) struct Plan(Vec<Target>);

#[derive(Clone)]
struct Target {
    id: String,
    host: String,
    ip: &'static str,
    rounds: u8,
    max_hops: u8,
    timeout: Duration,
}

impl Plan {
    pub(super) fn for_job(
        desc: &Descriptor,
        digest: &Value,
        params: &Value,
        managed: bool,
    ) -> Result<Self> {
        if crate::setting(&["TCP_ROUTE_BROKER"]).as_deref() != Some("1") {
            return Err("tcp_route_disabled");
        }
        // The executable and on-disk receipt were verified in generic::executable.
        if !managed
            || desc.id() != ID
            || desc.version() != "0.1.0"
            || !matches!(desc.network(), Network::None)
            || digest.as_str() != Some(APPROVED)
        {
            return Err("policy_denied");
        }
        Self::parse(params)
    }

    fn parse(params: &Value) -> Result<Self> {
        let p: Params = serde_json::from_value(params.clone()).map_err(|_| "invalid_params")?;
        let ip = match p.ip.as_str() {
            "4" => "4",
            "6" => "6",
            _ => return Err("invalid_params"),
        };
        if !REGIONS.contains(&p.region.as_str())
            || !(1..=3).contains(&p.rounds)
            || !(1..=25).contains(&p.max_hops)
            || !(100..=800).contains(&p.timeout_ms)
            || !(1..=CARRIERS.len()).contains(&p.carriers.len())
        {
            return Err("invalid_params");
        }
        let mut targets = Vec::new();
        for (i, c) in p.carriers.iter().enumerate() {
            if !CARRIERS.contains(&c.as_str()) || p.carriers[..i].contains(c) {
                return Err("invalid_params");
            }
            targets.push(Target {
                id: format!("{}_{c}", p.region),
                host: format!("{}-{c}-v{ip}.ip.zstaticcdn.com.", p.region),
                ip,
                rounds: p.rounds,
                max_hops: p.max_hops,
                timeout: Duration::from_millis(p.timeout_ms.into()),
            });
        }
        Ok(Self(targets))
    }

    pub(super) fn start(self, pipe: ChildStdin, deadline: Instant) -> Result<Broker> {
        super::nonblocking(&pipe)?;
        // Reserve time for pipe delivery, offline annotation and validation.
        let mut broker = Broker {
            deadline: deadline - Duration::from_secs(4),
            stop: Arc::default(),
            workers: Vec::new(),
            pipe: Some(pipe),
            rows: Vec::new(),
            bytes: Vec::new(),
            written: 0,
        };
        // Reserve every worker before dispatching a target. A resolver still
        // unwinding from a cancelled run must not cause partial dispatch.
        let slots = (0..self.0.len())
            .map(|_| Slot::acquire())
            .collect::<Result<Vec<_>>>()?;
        for (target, slot) in self.0.into_iter().zip(slots) {
            let stop = broker.stop.clone();
            let deadline = broker.deadline;
            let worker_target = target.clone();
            let handle = thread::Builder::new()
                .stack_size(256 * 1024)
                .spawn(move || {
                    let _slot = slot;
                    worker_target.run(deadline, &stop)
                })
                .map_err(|_| "plugin_failed")?;
            broker.workers.push((target, handle));
        }
        Ok(broker)
    }
}

// libc DNS may block beyond a cancellation. Never wait for the resolver on
// the heartbeat thread, nor accumulate unbounded detached workers on retries.
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
struct Slot;
impl Slot {
    fn acquire() -> Result<Self> {
        ACTIVE
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < CARRIERS.len()).then_some(n + 1)
            })
            .map(|_| Slot)
            .map_err(|_| "busy")
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::AcqRel);
    }
}

// Synchronize cancellation with the short nonblocking connect call only.
// Never hold this lock across name resolution, sleeps or network waits.
fn cancel(stop: &Mutex<bool>) {
    if let Ok(mut cancelled) = stop.lock() {
        *cancelled = true;
    }
}
fn cancelled(stop: &Mutex<bool>) -> bool {
    stop.lock().map_or(true, |cancelled| *cancelled)
}

#[derive(Serialize)]
struct Row {
    target: String,
    ip: &'static str,
    round: u8,
    hop: u8,
    address: Option<IpAddr>,
    rtt_ms: Option<f64>,
    status: &'static str,
}

impl Target {
    fn failure(&self, status: &'static str) -> Vec<Row> {
        (1..=self.rounds)
            .map(|round| Row {
                target: self.id.clone(),
                ip: self.ip,
                round,
                hop: 1,
                address: None,
                rtt_ms: None,
                status,
            })
            .collect()
    }

    fn run(&self, deadline: Instant, stop: &Mutex<bool>) -> Vec<Row> {
        if cancelled(stop) || Instant::now() >= deadline {
            return self.failure("deadline");
        }
        let Ok(resolved) = (self.host.as_str(), PORT).to_socket_addrs() else {
            return self.failure("dns_failed");
        };
        let peer = match select(resolved, self.ip) {
            Ok(addr) => addr,
            Err(status) => return self.failure(status),
        };
        let mut rows = Vec::new();
        let mut next = Instant::now();
        for round in 1..=self.rounds {
            for hop in 1..=self.max_hops {
                thread::sleep(next.min(deadline).saturating_duration_since(Instant::now()));
                if cancelled(stop) {
                    return self.failure("deadline");
                }
                let start = Instant::now();
                next = start + Duration::from_millis(60);
                let (status, address, rtt_ms) = if start >= deadline {
                    ("deadline", None, None)
                } else {
                    probe::measure(peer, hop, (start + self.timeout).min(deadline), stop)
                };
                let status = if status == "no_listener" && hop != 1 {
                    "unavailable"
                } else {
                    status
                };
                rows.push(Row {
                    target: self.id.clone(),
                    ip: self.ip,
                    round,
                    hop,
                    address,
                    rtt_ms,
                    status,
                });
                if !matches!(status, "hop" | "timeout" | "unknown") {
                    break;
                }
            }
        }
        rows
    }
}

fn select(addrs: impl Iterator<Item = SocketAddr>, ip: &str) -> Result<SocketAddr> {
    let mut error = "dns_failed";
    for a in addrs {
        if a.is_ipv4() != (ip == "4") {
            continue;
        }
        if public(a.ip()) {
            return Ok(SocketAddr::new(a.ip(), PORT));
        }
        error = "no_public_address";
    }
    Err(error)
}

// Same public-only reference policy as the trinet plugin. Never accept an
// address, port, URL or resolver from a request or from the annotator.
fn public(addr: IpAddr) -> bool {
    match addr {
        IpAddr::V4(ip) => {
            !ip.is_private()
                && !ip.is_documentation()
                && !ip.is_link_local()
                && !ip.is_loopback()
                && !matches!(
                    ip.octets(),
                    [0 | 224..=255, ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                        | [198, 18..=19, ..]
                )
        }
        IpAddr::V6(ip) => {
            matches!(ip.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    ip.segments(),
                    [0x2001, 0..=0x01ff | 0x0db8, ..] | [0x2002, ..] | [0x3fff, 0..=0x0fff, ..]
                )
        }
    }
}

pub(super) struct Broker {
    workers: Vec<(Target, JoinHandle<Vec<Row>>)>,
    stop: Arc<Mutex<bool>>,
    deadline: Instant,
    pipe: Option<ChildStdin>,
    rows: Vec<Row>,
    bytes: Vec<u8>,
    written: usize,
}

impl Broker {
    pub(super) fn poll(&mut self) -> Result<()> {
        let Some(pipe) = &mut self.pipe else {
            return Ok(());
        };
        if !self.workers.is_empty() {
            if self.workers.iter().any(|(_, w)| !w.is_finished()) {
                if Instant::now() < self.deadline {
                    return Ok(());
                }
                cancel(&self.stop);
            }
            for (target, worker) in self.workers.drain(..) {
                if worker.is_finished() {
                    self.rows
                        .extend(worker.join().map_err(|_| "plugin_failed")?);
                } else {
                    self.rows.extend(target.failure("deadline"));
                }
            }
            self.bytes = serde_json::to_vec(&self.rows).map_err(|_| "plugin_failed")?;
            if self.bytes.len() > MAX_INPUT {
                return Err("output_limit");
            }
        }
        while self.written < self.bytes.len() {
            match pipe.write(&self.bytes[self.written..]) {
                Ok(0) => return Err("plugin_failed"),
                Ok(n) => self.written += n,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(()),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return Err("plugin_failed"),
            }
        }
        self.pipe.take();
        Ok(())
    }

    // A trusted annotator can only add ASN, registry and network metadata.
    // It cannot substitute a different hop or change a measurement.
    pub(super) fn matches(&self, results: &Value) -> bool {
        self.pipe.is_none()
            && results.as_array().is_some_and(|results| {
                self.rows.len() == results.len()
                    && self
                        .rows
                        .iter()
                        .zip(results)
                        .all(|(expected, row)| expected.matches(row))
            })
    }
}
impl Drop for Broker {
    fn drop(&mut self) {
        cancel(&self.stop);
    }
}

impl Row {
    fn matches(&self, row: &Value) -> bool {
        row.as_object().is_some_and(|o| {
            o.len() == 10
                && ["asn", "country", "line"]
                    .iter()
                    .all(|&k| o.contains_key(k))
        }) && row["target"] == self.target
            && row["ip"] == self.ip
            && row["round"] == self.round
            && row["hop"] == self.hop
            && row["status"] == self.status
            && row.get("address") == Some(&json!(self.address))
            && row.get("rtt_ms") == Some(&json!(self.rtt_ms))
    }
}

#[cfg(test)]
mod tests;
