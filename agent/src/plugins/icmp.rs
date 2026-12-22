//! Narrow, one-way input for the reviewed return-path plugin. Nothing read
//! from plugin stdout, stderr or the network can select a probe destination.
#[path = "../../../plugins/backtrace/src/targets.rs"]
mod targets;

use super::{restrict::Network, Descriptor, Result};
use nix::{
    errno::Errno,
    poll::{poll, PollFd, PollFlags},
    sys::socket::{
        connect, recv, recvmsg, send, setsockopt, socket, sockopt, AddressFamily,
        ControlMessageOwned, MsgFlags, SockFlag, SockProtocol, SockType, SockaddrIn,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::{self, IoSliceMut, Write},
    net::{Ipv4Addr, SocketAddrV4},
    os::fd::{AsFd, AsRawFd, RawFd},
    process::ChildStdin,
    sync::{
        atomic::{AtomicBool, AtomicU16, Ordering},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use targets::TARGETS;

// This is a second gate after generic::executable has verified the release,
// receipt, executable, enablement and the digest supplied by the Hub.
// A new package, including one with the same permission, requires review.
const APPROVED: &str = "73d56c38fc7a19cc979c26a3a5bbe2304bc666723b490d0986e51bd4b5c9b08c";
type Target = (&'static str, Ipv4Addr);

fn blocked(range: &str) -> bool {
    let mut fields = range.split_whitespace();
    let mut number = || fields.next()?.parse::<u32>().ok();
    matches!((number(),number(),fields.next()),(Some(lo),Some(hi),None) if !(lo..=hi).contains(&65534))
}

fn approved(desc: &Descriptor, digest: &Value, managed: bool) -> bool {
    managed
        && desc.id() == "nodepulse-backtrace"
        && desc.version() == "0.2.0"
        && matches!(desc.network(), Network::Icmp)
        && digest == APPROVED
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    targets: Vec<String>,
    max_hops: u8,
    timeout_ms: u16,
}

pub(super) struct Plan {
    targets: Vec<Target>,
    hops: u8,
    timeout: Duration,
}

impl Plan {
    pub(super) fn for_job(
        desc: &Descriptor,
        digest: &Value,
        params: &Value,
        managed: bool,
    ) -> Result<Option<Self>> {
        if !approved(desc, digest, managed)
            || std::env::var_os("NODEPULSE_ICMP_BROKER").is_some_and(|v| v != "1")
            || !std::fs::read_to_string("/proc/sys/net/ipv4/ping_group_range")
                .is_ok_and(|range| blocked(&range))
        {
            return Ok(None);
        }
        Self::parse(params).map(Some)
    }

    fn parse(params: &Value) -> Result<Self> {
        let p: Params = serde_json::from_value(params.clone()).map_err(|_| "invalid_params")?;
        if !(1..=TARGETS.len()).contains(&p.targets.len())
            || !(1..=30).contains(&p.max_hops)
            || !(100..=800).contains(&p.timeout_ms)
        {
            return Err("invalid_params");
        }
        let mut targets = Vec::new();
        for id in p.targets {
            let &target = TARGETS.iter().find(|t| t.0 == id).ok_or("invalid_params")?;
            if targets.contains(&target) {
                return Err("invalid_params");
            }
            targets.push(target);
        }
        Ok(Self {
            targets,
            hops: p.max_hops,
            timeout: Duration::from_millis(p.timeout_ms.into()),
        })
    }

    pub(super) fn start(self, pipe: ChildStdin, deadline: Instant) -> Result<Broker> {
        super::nonblocking(&pipe)?;
        let mut broker = Broker {
            workers: Vec::new(),
            cancelled: Arc::default(),
            pipe,
            input: Vec::new(),
            written: 0,
        };
        for group in self.targets.chunks(self.targets.len().div_ceil(3)) {
            let (targets, stop) = (group.to_vec(), broker.cancelled.clone());
            let worker = thread::Builder::new()
                .stack_size(256 * 1024)
                .spawn(move || {
                    let mut rows = Vec::new();
                    for (target, ip) in targets {
                        for hop in 1..=self.hops {
                            let start = Instant::now();
                            if stop.load(Ordering::Acquire) || start >= deadline {
                                return rows;
                            }
                            let (status, address) =
                                match echo(ip, hop, (start + self.timeout).min(deadline), &stop) {
                                    Ok(reply) => reply,
                                    Err(
                                        Errno::ENETDOWN | Errno::ENETUNREACH | Errno::EADDRNOTAVAIL,
                                    ) => ("unreachable", None),
                                    Err(Errno::EAGAIN | Errno::ETIMEDOUT) => ("timeout", None),
                                    Err(Errno::EHOSTUNREACH) => ("unknown", None),
                                    Err(_) => ("unavailable", None),
                                };
                            let rtt_ms = address
                                .map(|_| (start.elapsed().as_secs_f64() * 100_000.).round() / 100.);
                            rows.push(Hop {
                                target,
                                hop,
                                address,
                                status,
                                rtt_ms,
                            });
                            if matches!(status, "reached" | "unreachable" | "unavailable") {
                                break;
                            }
                        }
                    }
                    rows
                })
                .map_err(|_| "plugin_failed")?;
            broker.workers.push(worker);
        }
        Ok(broker)
    }
}

#[derive(Serialize)]
struct Hop {
    target: &'static str,
    hop: u8,
    address: Option<Ipv4Addr>,
    status: &'static str,
    rtt_ms: Option<f64>,
}

pub(super) struct Broker {
    workers: Vec<JoinHandle<Vec<Hop>>>,
    cancelled: Arc<AtomicBool>,
    pipe: ChildStdin,
    input: Vec<u8>,
    written: usize,
}
impl Broker {
    // Never block heartbeats or terminal traffic on a slow route or reader.
    pub(super) fn poll(&mut self) -> Result<bool> {
        if !self.workers.is_empty() {
            if self.workers.iter().any(|w| !w.is_finished()) {
                return Ok(false);
            }
            let mut rows = Vec::new();
            for worker in self.workers.drain(..) {
                rows.extend(worker.join().map_err(|_| "plugin_failed")?);
            }
            self.input = serde_json::to_vec(&rows).map_err(|_| "plugin_failed")?;
            if self.input.len() > 65536 {
                return Err("output_limit");
            }
        }
        while self.written < self.input.len() {
            match self.pipe.write(&self.input[self.written..]) {
                Ok(0) => return Err("plugin_failed"),
                Ok(n) => self.written += n,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => return Ok(false),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return Err("plugin_failed"),
            }
        }
        Ok(true)
    }
}
impl Drop for Broker {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
    }
}

type Reply = (&'static str, Option<Ipv4Addr>);

// The Agent sends only an empty Echo to a connected, preset IPv4 endpoint.
// A short-lived close-on-exec descriptor never enters the plugin. Keep ICMP
// errors in the kernel error queue; accept only matching Echo replies.
fn echo(ip: Ipv4Addr, ttl: u8, deadline: Instant, stop: &AtomicBool) -> nix::Result<Reply> {
    let fd = socket(
        AddressFamily::Inet,
        SockType::Raw,
        SockFlag::SOCK_CLOEXEC | SockFlag::SOCK_NONBLOCK,
        SockProtocol::Icmp,
    )?;
    let raw = fd.as_raw_fd();
    let mask = !1u32; // Linux ICMP_FILTER rejects all types except ECHOREPLY.
    const ICMP_FILTER: i32 = 1;
    Errno::result(unsafe {
        libc::setsockopt(
            raw,
            libc::SOL_RAW,
            ICMP_FILTER,
            (&mask as *const u32).cast(),
            std::mem::size_of_val(&mask) as libc::socklen_t,
        )
    })?;
    setsockopt(&fd, sockopt::Ipv4RecvErr, &true)?;
    setsockopt(&fd, sockopt::Ipv4Ttl, &i32::from(ttl))?;
    connect(raw, &SockaddrIn::from(SocketAddrV4::new(ip, 0)))?;
    let mut request = [8, 0, 0, 0, 0, 0, 0, ttl];
    // Correlate successive measurements without waiting for early-boot RNG
    // initialization. The identifier is not an authentication token.
    static NEXT_ID: AtomicU16 = AtomicU16::new(0);
    let id = (std::process::id() as u16).wrapping_add(NEXT_ID.fetch_add(1, Ordering::Relaxed));
    request[4..6].copy_from_slice(&id.to_be_bytes());
    let checksum = checksum(&request);
    request[2..4].copy_from_slice(&checksum.to_be_bytes());
    if stop.load(Ordering::Acquire) || Instant::now() >= deadline {
        return Err(Errno::ETIMEDOUT);
    }
    if send(raw, &request, MsgFlags::MSG_DONTWAIT)? != 8 {
        return Err(Errno::EIO);
    }
    let mut fds = [PollFd::new(fd.as_fd(), PollFlags::POLLIN)];
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if stop.load(Ordering::Acquire) || remaining.is_zero() {
            return Ok(("timeout", None));
        }
        match poll(
            &mut fds,
            remaining.as_nanos().div_ceil(1_000_000).min(25) as u16,
        ) {
            Ok(0) | Err(Errno::EINTR) => continue,
            Err(e) => return Err(e),
            _ => {}
        }
        let flags = fds[0].revents().unwrap_or_else(PollFlags::empty);
        if flags.contains(PollFlags::POLLERR) {
            match queued(raw, ip, &request) {
                Ok(Some(result)) => return Ok(result),
                Err(Errno::EINTR | Errno::EAGAIN) | Ok(None) => continue,
                Err(e) => return Err(e),
            }
        }
        if !flags.contains(PollFlags::POLLIN) {
            return Err(Errno::EIO);
        }
        let mut buf = [0; 69];
        let n = match recv(raw, &mut buf, MsgFlags::MSG_DONTWAIT) {
            Err(Errno::EAGAIN | Errno::EINTR) => continue,
            v => v?,
        };
        if reply_matches(&buf[..n], ip, &request) {
            return Ok(("reached", Some(ip)));
        }
    }
}

fn reply_matches(bytes: &[u8], ip: Ipv4Addr, request: &[u8; 8]) -> bool {
    let Some(first) = bytes.first() else {
        return false;
    };
    let offset = usize::from(first & 15) * 4;
    if first >> 4 != 4
        || offset < 20
        || bytes.len() != offset + 8
        || bytes[9] != libc::IPPROTO_ICMP as u8
        || bytes[12..16] != ip.octets()
    {
        return false;
    }
    let body = &bytes[offset..];
    body[..2] == [0, 0] && body[4..] == request[4..] && checksum(body) == 0
}

fn checksum(echo: &[u8]) -> u16 {
    let sum: u32 = echo
        .chunks_exact(2)
        .map(|w| u32::from(u16::from_be_bytes([w[0], w[1]])))
        .sum();
    let sum = (sum & 0xffff) + (sum >> 16);
    !((sum + (sum >> 16)) as u16)
}

fn queued(raw: RawFd, ip: Ipv4Addr, request: &[u8; 8]) -> nix::Result<Option<Reply>> {
    let mut quoted = [0; 8];
    let mut iov = [IoSliceMut::new(&mut quoted)];
    let mut control = nix::cmsg_space!(libc::sock_extended_err, libc::sockaddr_in);
    let msg = recvmsg::<SockaddrIn>(
        raw,
        &mut iov,
        Some(&mut control),
        MsgFlags::MSG_ERRQUEUE | MsgFlags::MSG_DONTWAIT,
    )?;
    if msg.bytes != 8
        || msg.address.map(|s| s.ip()) != Some(ip)
        || msg
            .flags
            .intersects(MsgFlags::MSG_CTRUNC | MsgFlags::MSG_TRUNC)
    {
        return Ok(None);
    }
    let result = msg.cmsgs()?.find_map(|message| match message {
        ControlMessageOwned::Ipv4RecvErr(err, addr) if err.ee_origin == libc::SO_EE_ORIGIN_ICMP => {
            let addr = addr
                .filter(|a| i32::from(a.sin_family) == libc::AF_INET)
                .map(|a| Ipv4Addr::from(a.sin_addr.s_addr.to_ne_bytes()))
                .filter(|a| !a.is_unspecified() && !a.is_multicast() && !a.is_broadcast());
            match (err.ee_type, err.ee_code) {
                (11, 0) if addr.is_some() => Some(("hop", addr)),
                (3, 0..=15) => Some(("unreachable", addr)),
                _ => Some(("unknown", None)),
            }
        }
        _ => None,
    });
    Ok(result.filter(|_| quoted == *request))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{descriptor::parse, Guard, Runner};
    use serde_json::json;

    const DOC: &[u8] = include_bytes!("../../../plugins/backtrace/plugin.json");

    #[test]
    fn restricted_groups_only_and_local_consent() {
        assert!(blocked("1\t0\n"));
        assert!(blocked("1000 2000"));
        for value in ["0 2147483647", "65534 65534", "1", "", "1 0 1", "unknown 1"] {
            assert!(!blocked(value));
        }
        let manifest = parse(DOC).unwrap();
        let desc = Descriptor::new(manifest.clone()).unwrap();
        let hash: String = ring::digest::digest(&ring::digest::SHA256, DOC)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(hash, APPROVED);
        assert!(approved(&desc, &json!(hash), true));
        assert!(!approved(&desc, &json!(hash), false));
        assert!(!approved(&desc, &json!("0".repeat(64)), true));
        let other =
            Descriptor::new(parse(include_bytes!("../../../plugins/trace/plugin.json")).unwrap())
                .unwrap();
        assert!(!approved(&other, &json!(hash), true));
        let old = Descriptor::new(
            parse(include_bytes!(
                "../../../server/public/plugins/backtrace/0.1.0/plugin.json"
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(!approved(&old, &json!(hash), true));
        let (_, defaults) = desc.arguments(&json!({})).unwrap();
        let plan = Plan::parse(&defaults).unwrap();
        assert_eq!(plan.targets, TARGETS);
        assert_eq!(plan.hops, 30);
        assert_eq!(plan.timeout, Duration::from_millis(600));
    }

    #[test]
    fn rejects_unbounded_requests_before_network_io() {
        let params = json!({"targets":["bj_ct"],"max_hops":1,"timeout_ms":100});
        let mut bad = params.clone();
        bad["address"] = json!("127.0.0.1");
        assert!(Plan::parse(&bad).is_err());
        for (key, value) in [
            ("targets", json!([])),
            ("targets", json!(["bj_ct", "bj_ct"])),
            ("targets", json!(["127.0.0.1"])),
            ("max_hops", json!(0)),
            ("max_hops", json!(31)),
            ("timeout_ms", json!(99)),
            ("timeout_ms", json!(801)),
        ] {
            let mut bad = params.clone();
            bad[key] = value;
            assert!(Plan::parse(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn ignores_unrelated_and_truncated_echoes() {
        let ip = TARGETS[0].1;
        let request = [8, 0, 0, 0, 0, 1, 0, 1];
        let mut packet = [0; 28];
        packet[0] = 0x45;
        packet[9] = 1;
        packet[12..16].copy_from_slice(&ip.octets());
        packet[20..].copy_from_slice(&[0, 0, 255, 253, 0, 1, 0, 1]);
        assert!(reply_matches(&packet, ip, &request));
        assert!(!reply_matches(&packet, TARGETS[1].1, &request));
        for len in 0..packet.len() {
            assert!(!reply_matches(&packet[..len], ip, &request));
        }
        for idx in [0, 9, 13, 20, 21, 22, 24, 25, 26, 27] {
            let mut changed = packet;
            changed[idx] ^= 1;
            assert!(!reply_matches(&changed, ip, &request));
        }
    }

    // Only in an offline Linux VM with the signed fixture installed. The
    // special test flag is set by the guest, never by the actual service.
    #[test]
    #[ignore = "requires isolated Linux VM with signed backtrace and simulated bj_ct"]
    fn signed_backtrace_in_offline_vm() {
        let mode = std::env::var("NP_OFFLINE_ICMP_TEST").unwrap();
        assert!(matches!(
            mode.as_str(),
            "broker" | "direct" | "denied" | "optout" | "two_hops" | "no_raw"
        ));
        let before = std::fs::read_to_string("/proc/sys/net/ipv4/ping_group_range").unwrap();
        assert_eq!(blocked(&before), mode != "direct");
        let mut runner = Runner::new("wss://example.invalid/ws/agent");
        assert_eq!(runner.install_authorized, mode != "denied");
        if mode == "no_raw" {
            // Simulate the container blocking raw sockets, independently of
            // the plugin sandbox. Seccomp applies only to this test thread
            // and the workers it creates.
            assert_eq!(
                unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) },
                0
            );
            crate::plugins::restrict::Filter::block_socket_for_test()
                .apply()
                .unwrap();
        }
        let mut guard = Guard::default();
        let mut run = json!({"type":"plugin_run","protocol_version":1,"run_id":"offline-icmp-01",
            "plugin":"nodepulse-backtrace","version":"0.2.0","descriptor_sha256":APPROVED,
            "timeout_sec":150,"params":{"targets":["bj_ct"],"max_hops":3,"timeout_ms":250}});
        let mut wrong = run.clone();
        wrong["descriptor_sha256"] = json!("f".repeat(64));
        assert_eq!(
            runner.handle(&wrong, &mut guard).unwrap()["code"],
            "verification_failed"
        );
        let started = runner.handle(&run, &mut guard).unwrap();
        assert_eq!(started["type"], "plugin_started", "{started}");
        let job = runner.active.as_ref().unwrap();
        assert_eq!(
            job.broker.is_some(),
            matches!(mode.as_str(), "broker" | "two_hops" | "no_raw")
        );
        let status = std::fs::read_to_string(format!("/proc/{}/status", job.child.id())).unwrap();
        for (key, value) in [
            ("Uid:", "65534"),
            ("Gid:", "65534"),
            ("CapEff:", "0000000000000000"),
            ("NoNewPrivs:", "1"),
            ("Seccomp:", "2"),
        ] {
            assert!(
                status
                    .lines()
                    .any(|l| l.starts_with(key) && l.split_whitespace().nth(1) == Some(value)),
                "{status}"
            );
        }
        let reply = loop {
            if let Some(v) = runner.poll() {
                break v;
            }
            thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(reply["type"], "plugin_result", "{reply}");
        let rows = reply["report"]["results"].as_array().unwrap();
        println!("offline {mode}: {}", reply["report"]["results"]);
        if matches!(mode.as_str(), "denied" | "optout" | "no_raw") {
            assert_eq!(rows[0]["status"], "unavailable");
        } else {
            if mode == "two_hops" {
                assert_eq!(rows[0]["status"], "hop");
                assert_eq!(rows.len(), 2);
            }
            assert_eq!(rows.last().unwrap()["status"], "reached");
        }
        run["run_id"] = json!("offline-icmp-02");
        assert_eq!(
            runner.handle(&run, &mut guard).unwrap()["code"],
            "rate_limited"
        );
        assert_eq!(
            before,
            std::fs::read_to_string("/proc/sys/net/ipv4/ping_group_range").unwrap()
        );
        if mode == "broker" {
            let mut new = Guard::default();
            assert_eq!(
                runner.handle(&run, &mut new).unwrap()["type"],
                "plugin_started"
            );
            let cancel =
                json!({"type":"plugin_cancel","protocol_version":1,"run_id":"offline-icmp-02"});
            assert_eq!(
                runner.handle(&cancel, &mut new).unwrap()["code"],
                "cancelled"
            );
            assert!(runner.active.is_none());
        }
    }
}
