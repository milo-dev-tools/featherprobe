//! Fixed, public connectivity references. Time only TCP establishment. Resolve
//! once per target so that all its samples use the same peer and address family.
use crate::{summarize, Row, Target, CARRIERS, REGIONS};
use std::io;
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};

const PORT: u16 = 80;
const WORKERS: usize = 6;
const CONNECT_TIMEOUT: Duration = Duration::from_millis(1200);
const SAMPLE_GAP: Duration = Duration::from_millis(60);

#[derive(Copy, Debug, Clone, PartialEq)]
pub enum Outcome {
    Success(f64),
    Timeout,
    Refused,
    Unreachable,
    DnsFailed,
    NoPublicAddress,
    Deadline,
    Unavailable,
}

// No configurable resolver, endpoint, port, proxy or payload. Tests inject
// their own resolver and transport and never use the host's network.
trait Transport: Send + Sync + 'static {
    fn resolve(&self, host: &str) -> io::Result<Vec<IpAddr>>;
    fn connect(&self, address: SocketAddr, timeout: Duration) -> io::Result<Duration>;
}

struct Tcp;
impl Transport for Tcp {
    fn resolve(&self, host: &str) -> io::Result<Vec<IpAddr>> {
        Ok((host, PORT).to_socket_addrs()?.map(|a| a.ip()).collect())
    }

    fn connect(&self, address: SocketAddr, timeout: Duration) -> io::Result<Duration> {
        let start = Instant::now();
        let _stream = TcpStream::connect_timeout(&address, timeout)?;
        // Stop the clock before the socket is closed.
        Ok(start.elapsed())
    }
}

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
        // Global unicast only, excluding special-use, documentation and
        // tunnel ranges. This also rules out IPv4-mapped and NAT64 addresses.
        IpAddr::V6(ip) => {
            matches!(ip.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    ip.segments(),
                    [0x2001, 0..=0x01ff | 0x0db8, ..] | [0x2002, ..] | [0x3fff, 0..=0x0fff, ..]
                )
        }
    }
}

fn destination(t: Target, net: &impl Transport) -> Result<SocketAddr, Outcome> {
    if !REGIONS.contains(&t.region) || !CARRIERS.contains(&t.carrier) || !matches!(t.ip, "4" | "6")
    {
        return Err(Outcome::Unavailable);
    }
    // An absolute DNS name avoids appending local search domains.
    let host = format!("{}-{}-v{}.ip.zstaticcdn.com.", t.region, t.carrier, t.ip);
    let addresses = net.resolve(&host).map_err(|_| Outcome::DnsFailed)?;
    let mut error = Outcome::DnsFailed;
    for ip in addresses {
        if ip.is_ipv4() != (t.ip == "4") {
            continue;
        }
        if public(ip) {
            return Ok(SocketAddr::new(ip, PORT));
        }
        error = Outcome::NoPublicAddress;
    }
    Err(error)
}

fn probe(
    net: &impl Transport,
    target: Target,
    samples: u8,
    deadline: Instant,
    emit: impl Fn(Outcome) -> bool,
) {
    let address = match destination(target, net) {
        Ok(a) => a,
        Err(e) => {
            emit(e);
            return;
        }
    };
    for n in 0..samples {
        if n != 0 {
            if deadline.saturating_duration_since(Instant::now()) <= SAMPLE_GAP {
                emit(Outcome::Deadline);
                return;
            }
            thread::sleep(SAMPLE_GAP);
        }
        let start = Instant::now();
        let remaining = deadline.saturating_duration_since(start);
        if remaining.is_zero() {
            emit(Outcome::Deadline);
            return;
        }
        let timeout = remaining.min(CONNECT_TIMEOUT);
        let result = match net.connect(address, timeout) {
            Ok(elapsed) => Outcome::Success(elapsed.as_secs_f64() * 1000.0),
            Err(e) => match e.kind() {
                io::ErrorKind::ConnectionRefused => Outcome::Refused,
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => {
                    if timeout < CONNECT_TIMEOUT {
                        emit(Outcome::Deadline);
                        return;
                    }
                    Outcome::Timeout
                }
                io::ErrorKind::HostUnreachable | io::ErrorKind::NetworkUnreachable => {
                    Outcome::Unreachable
                }
                // Local policy or resource errors are not evidence about a peer.
                _ => {
                    emit(Outcome::Unavailable);
                    return;
                }
            },
        };
        if !emit(result) {
            return;
        }
    }
}

// The system resolver can block longer than a run. The parent owns no
// blocking joins, and sees each completed sample before a worker continues.
// On deadline the one-shot CLI prints the partial report and exits. A worker
// released from DNS after the deadline will not open a connection.
fn collect(
    targets: &[Target],
    samples: u8,
    deadline: Instant,
    net: impl Transport,
) -> Vec<Vec<Outcome>> {
    if !(3..=5).contains(&samples) || targets.len() > REGIONS.len() * CARRIERS.len() {
        return vec![vec![Outcome::Unavailable]; targets.len()];
    }
    let targets: Arc<[Target]> = targets.into();
    let next = Arc::new(AtomicUsize::new(0));
    let net = Arc::new(net);
    let (tx, rx) = mpsc::channel();
    let mut rows = vec![Vec::new(); targets.len()];
    for _ in 0..WORKERS.min(targets.len()) {
        if Instant::now() >= deadline {
            break;
        }
        let targets = Arc::clone(&targets);
        let next = Arc::clone(&next);
        let net = Arc::clone(&net);
        let tx = tx.clone();
        // A smaller pool can still drain the queue on constrained nodes.
        let _ = thread::Builder::new()
            .stack_size(384 * 1024)
            .spawn(move || {
                while Instant::now() < deadline {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some(&target) = targets.get(index) else {
                        break;
                    };
                    probe(&*net, target, samples, deadline, |outcome| {
                        tx.send((index, outcome)).is_ok()
                    });
                }
            });
    }
    drop(tx);
    while let Some(wait) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(wait) {
            Ok((index, sample)) => rows[index].push(sample),
            Err(_) => break,
        }
    }
    let pending = if Instant::now() >= deadline {
        Outcome::Deadline
    } else {
        Outcome::Unavailable
    };
    for row in &mut rows {
        if row.len() < samples as usize
            && !matches!(
                row.last(),
                Some(
                    Outcome::DnsFailed
                        | Outcome::NoPublicAddress
                        | Outcome::Unavailable
                        | Outcome::Deadline
                )
            )
        {
            row.push(pending);
        }
    }
    rows
}

pub fn measure(targets: &[Target], samples: u8, deadline: Instant) -> Vec<Row> {
    targets
        .iter()
        .copied()
        .zip(collect(targets, samples, deadline, Tcp))
        .map(|(target, outcomes)| summarize(target, &outcomes, samples))
        .collect()
}

#[cfg(test)]
mod tests;
