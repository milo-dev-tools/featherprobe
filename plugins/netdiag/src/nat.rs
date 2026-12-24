//! Compare two anonymous RFC 8489 Binding responses. No retries, alternate
//! servers or hairpin/filtering tests. Addresses stay inside this module.
use crate::{net, CheckResult, Row};
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

const COOKIE: [u8; 4] = [0x21, 0x12, 0xa4, 0x42];
const HEADER: usize = 20;
const MAX_PACKET: usize = 2048;
const WAIT: Duration = Duration::from_millis(2000);
const FIRST: (&str, u16) = ("stun.cloudflare.com", 3478);
const SECOND: (&str, u16) = ("stun.l.google.com", 19302);
type Id = [u8; 12];

fn request(id: &Id) -> [u8; HEADER] {
    let mut bytes = [0; HEADER];
    bytes[1] = 1;
    bytes[4..8].copy_from_slice(&COOKIE);
    bytes[8..].copy_from_slice(id);
    bytes
}

fn address(value: &[u8], id: &Id, xor: bool) -> Option<SocketAddr> {
    let mut port = u16::from_be_bytes(value.get(2..4)?.try_into().ok()?);
    if xor {
        port ^= u16::from_be_bytes([COOKIE[0], COOKIE[1]])
    }
    if port == 0 || value[0] != 0 {
        return None;
    }
    let octets = &value[4..];
    let mut addr = [0; 16];
    if octets.len() > addr.len() {
        return None;
    }
    addr[..octets.len()].copy_from_slice(octets);
    if xor {
        for (b, key) in addr.iter_mut().zip(COOKIE.iter().chain(id)) {
            *b ^= *key
        }
    }
    let ip = match (value[1], octets.len()) {
        (1, 4) => IpAddr::V4(Ipv4Addr::new(addr[0], addr[1], addr[2], addr[3])),
        (2, 16) => IpAddr::V6(Ipv6Addr::from(addr)),
        _ => return None,
    };
    net::public(ip).then(|| SocketAddr::new(ip, port))
}

fn binding(packet: &[u8], id: &Id, from: SocketAddr, peer: SocketAddr) -> Option<SocketAddr> {
    if from != peer
        || !(HEADER..=MAX_PACKET).contains(&packet.len())
        || !packet.len().is_multiple_of(4)
        || packet[..2] != [0x01, 0x01]
        || packet[4..8] != COOKIE
        || packet[8..20] != *id
        || u16::from_be_bytes([packet[2], packet[3]]) as usize != packet.len() - HEADER
    {
        return None;
    }
    let mut cursor = HEADER;
    let (mut plain, mut xor) = (None, None);
    while cursor < packet.len() {
        let start = cursor;
        let kind = u16::from_be_bytes(packet.get(cursor..cursor + 2)?.try_into().ok()?);
        let size =
            u16::from_be_bytes(packet.get(cursor + 2..cursor + 4)?.try_into().ok()?) as usize;
        cursor += 4;
        let value = packet.get(cursor..cursor + size)?;
        cursor += size.next_multiple_of(4);
        match kind {
            0x0020 if xor.is_none() => xor = Some(address(value, id, true)?),
            0x0001 if plain.is_none() => plain = Some(address(value, id, false)?),
            0x8028 => {
                if cursor != packet.len()
                    || value != (crc32fast::hash(&packet[..start]) ^ 0x5354554e).to_be_bytes()
                {
                    return None;
                }
            }
            // Ignore comprehension-optional extensions only. In particular
            // do not follow ALTERNATE-SERVER or send a second request.
            0x8000..=0xffff => {}
            _ => return None,
        }
    }
    if xor.is_some() && plain.is_some() && xor != plain {
        return None;
    }
    xor.or(plain)
        .filter(|mapped| mapped.is_ipv6() == peer.is_ipv6())
}

#[derive(Clone, Copy)]
struct Observation {
    peer: SocketAddr,
    local: SocketAddr,
    mapped: SocketAddr,
}
impl Observation {
    fn translated(self) -> bool {
        self.local != self.mapped
    }
}

fn network_error(e: io::Error, timeout: &'static str) -> &'static str {
    match e.kind() {
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => timeout,
        _ => "connection_failed",
    }
}

fn probe(
    socket: &UdpSocket,
    target: (&str, u16),
    ip: &str,
    end: Instant,
) -> CheckResult<Observation> {
    let peer = net::resolve(target.0, target.1, ip, end)?;
    let mut id = [0; 12];
    getrandom::getrandom(&mut id).map_err(|_| "local_unavailable")?;
    socket
        .connect(peer)
        .map_err(|e| network_error(e, "timeout"))?;
    let local = socket.local_addr().map_err(|_| "local_unavailable")?;
    if local.ip().is_unspecified() || local.port() == 0 {
        return Err("local_unavailable");
    }
    let left = end.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err("deadline");
    }
    socket
        .set_write_timeout(Some(left.min(WAIT)))
        .map_err(|_| "local_unavailable")?;
    if socket
        .send(&request(&id))
        .map_err(|e| network_error(e, "timeout"))?
        != HEADER
    {
        return Err("connection_failed");
    }
    let left = end.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err("deadline");
    }
    socket
        .set_read_timeout(Some(left.min(WAIT)))
        .map_err(|_| "local_unavailable")?;
    let mut packet = [0u8; MAX_PACKET + 1];
    let (n, from) = socket
        .recv_from(&mut packet)
        .map_err(|e| network_error(e, "no_reply"))?;
    let mapped = binding(&packet[..n], &id, from, peer).ok_or("invalid_response")?;
    Ok(Observation {
        peer,
        local,
        mapped,
    })
}

fn compare(
    ip: &'static str,
    first: CheckResult<Observation>,
    second: CheckResult<Observation>,
) -> Row {
    let mut row = Row {
        translation: Some("unknown"),
        mapping: Some("unknown"),
        ..Row::new("nat", ip, "stun", "no_reply")
    };
    let translation = |changed| Some(if changed { "translated" } else { "unchanged" });
    match (first, second) {
        (Ok(a), Ok(b)) => {
            row.samples = 2;
            if a.local != b.local || a.peer.ip() == b.peer.ip() {
                row.status = "partial";
                row.reason = "source_changed";
            } else {
                row.status = "ok";
                row.reason = "none";
                row.translation = translation(a.translated() || b.translated());
                row.mapping = Some(if a.mapped == b.mapped {
                    "stable"
                } else {
                    "changed"
                });
            }
        }
        (Ok(one), Err(_)) | (Err(_), Ok(one)) => {
            row.source = if first.is_ok() {
                "cloudflare"
            } else {
                "google"
            };
            row.status = "partial";
            row.reason = "single_reply";
            row.samples = 1;
            row.translation = translation(one.translated());
        }
        (Err(a), Err(b)) => {
            // Prefer a received but unusable reply over a lookup failure.
            row.reason = [
                "invalid_response",
                "no_reply",
                "timeout",
                "connection_failed",
                "no_public_address",
                "dns_failed",
                "local_unavailable",
                "deadline",
            ]
            .into_iter()
            .find(|&r| r == a || r == b)
            .unwrap_or(a);
        }
    }
    row
}

pub(super) fn run(ip: &'static str, end: Instant) -> Row {
    if Instant::now() >= end {
        return compare(ip, Err("deadline"), Err("deadline"));
    }
    let bind = if ip == "4" { "0.0.0.0:0" } else { "[::]:0" };
    let Ok(socket) = UdpSocket::bind(bind) else {
        return compare(ip, Err("local_unavailable"), Err("local_unavailable"));
    };
    let first = probe(&socket, FIRST, ip, end);
    let second = probe(&socket, SECOND, ip, end);
    compare(ip, first, second)
}

#[cfg(test)]
mod tests {
    use super::*;
    const TX: Id = [11, 22, 33, 44, 55, 66, 77, 88, 99, 111, 122, 133];

    fn sample(mapped: SocketAddr, encoded: bool) -> Vec<u8> {
        let mut data = request(&TX).to_vec();
        data[0] = 1;
        let mut ip = match mapped.ip() {
            IpAddr::V4(a) => a.octets().to_vec(),
            IpAddr::V6(a) => a.octets().to_vec(),
        };
        let port = if encoded {
            for (v, k) in ip.iter_mut().zip(COOKIE.into_iter().chain(TX)) {
                *v ^= k;
            }
            mapped.port() ^ 0x2112
        } else {
            mapped.port()
        };
        let size = (4 + ip.len()) as u8;
        data[3] = 4 + size;
        data.extend_from_slice(&[
            0,
            if encoded { 0x20 } else { 1 },
            0,
            size,
            0,
            if mapped.is_ipv4() { 1 } else { 2 },
        ]);
        data.extend_from_slice(&port.to_be_bytes());
        data.extend_from_slice(&ip);
        data
    }

    #[test]
    fn binding_request_is_anonymous_and_xor_decodes_both_families() {
        let raw = request(&TX);
        assert_eq!(&raw[..8], &[0, 1, 0, 0, 0x21, 0x12, 0xa4, 0x42]);
        assert_eq!(&raw[8..], &TX);
        for (target, address) in [
            ("8.8.8.8:3478", "1.1.1.1:41234"),
            (
                "[2001:4860:4860::8888]:19302",
                "[2606:4700:4700::1111]:50001",
            ),
        ] {
            let peer = target.parse().unwrap();
            let mapped = address.parse().unwrap();
            for xor in [true, false] {
                assert_eq!(binding(&sample(mapped, xor), &TX, peer, peer), Some(mapped));
            }
        }
    }

    #[test]
    fn requires_verified_source_transaction_and_valid_public_address() {
        let peer = "8.8.8.8:3478".parse().unwrap();
        let packet = sample("1.1.1.1:32123".parse().unwrap(), true);
        for from in ["8.8.8.8:3479", "1.1.1.1:3478"] {
            assert_eq!(binding(&packet, &TX, from.parse().unwrap(), peer), None);
        }
        assert_eq!(binding(&packet, &[0; 12], peer, peer), None);
        for n in 0..packet.len() {
            assert_eq!(binding(&packet[..n], &TX, peer, peer), None);
        }
        for i in [0, 1, 2, 3, 4, 7, 8, 19, 20, 21, 22, 23, 24, 25] {
            let mut invalid = packet.clone();
            invalid[i] ^= 0x20;
            assert_eq!(binding(&invalid, &TX, peer, peer), None, "offset {i}");
        }
        for bad in [
            "1.1.1.1:0",
            "127.0.0.1:4567",
            "192.168.0.1:4567",
            "[2606:4700:4700::1111]:4988",
        ] {
            assert_eq!(
                binding(&sample(bad.parse().unwrap(), true), &TX, peer, peer),
                None
            );
        }
    }

    #[test]
    fn checks_fingerprint_padding_duplicate_and_conflicting_attributes() {
        let peer = "8.8.8.8:3478".parse().unwrap();
        let mapped = "1.1.1.1:49152".parse().unwrap();
        let mut good = sample(mapped, true);
        good.extend_from_slice(&[0x80, 0x22, 0, 1, b'A', 0, 0, 0]);
        good[3] += 16;
        let crc = crc32fast::hash(&good) ^ 0x5354554e;
        good.extend_from_slice(&[0x80, 0x28, 0, 4]);
        good.extend_from_slice(&crc.to_be_bytes());
        assert_eq!(binding(&good, &TX, peer, peer), Some(mapped));
        *good.last_mut().unwrap() ^= 1;
        assert_eq!(binding(&good, &TX, peer, peer), None);
        for second in [
            sample(mapped, true),
            sample("1.1.1.1:55555".parse().unwrap(), false),
        ] {
            let mut invalid = sample(mapped, true);
            invalid.extend_from_slice(&second[HEADER..]);
            invalid[3] += 12;
            assert_eq!(binding(&invalid, &TX, peer, peer), None);
        }
    }

    fn observed(peer: &str, local: &str, mapped: &str) -> Observation {
        Observation {
            peer: peer.parse().unwrap(),
            local: local.parse().unwrap(),
            mapped: mapped.parse().unwrap(),
        }
    }

    #[test]
    fn two_distinct_peers_need_a_common_local_source_and_cannot_identify_nat_type() {
        let first = observed("8.8.8.8:3478", "10.0.0.1:42000", "1.1.1.1:50000");
        let mut second = observed("9.9.9.9:19302", "10.0.0.1:42000", "1.1.1.1:50000");
        let row = |a, b| compare("4", Ok(a), Ok(b));
        let stable = row(first, second);
        assert_eq!(
            (stable.status, stable.source, stable.reason, stable.samples),
            ("ok", "stun", "none", 2)
        );
        assert_eq!(
            (stable.translation, stable.mapping),
            (Some("translated"), Some("stable"))
        );
        second.mapped.set_port(50001);
        let changed = row(first, second);
        assert_eq!(
            (changed.translation, changed.mapping),
            (Some("translated"), Some("changed"))
        );
        let serialized = serde_json::to_string(&changed).unwrap();
        for secret in [
            "10.0.0.1",
            "1.1.1.1",
            "8.8.8.8",
            "9.9.9.9",
            "50000",
            "50001",
            "42000",
            "3478",
            "19302",
            "symmetric",
            "cone",
        ] {
            assert!(!serialized.contains(secret));
        }
        let mut different = second;
        different.local.set_port(43000);
        second.peer.set_ip(first.peer.ip());
        for other in [second, different] {
            let result = row(first, other);
            assert_eq!(
                (result.status, result.reason, result.samples),
                ("partial", "source_changed", 2)
            );
            assert_eq!(
                (result.translation, result.mapping),
                (Some("unknown"), Some("unknown"))
            );
        }
        let a = observed("8.8.8.8:3478", "1.1.1.1:40000", "1.1.1.1:40000");
        let b = observed("9.9.9.9:19302", "1.1.1.1:40000", "1.1.1.1:40000");
        let direct = row(a, b);
        assert_eq!(
            (direct.translation, direct.mapping),
            (Some("unchanged"), Some("stable"))
        );
    }

    #[test]
    fn no_reply_or_single_reply_cannot_compare_mappings() {
        let answer = observed("8.8.8.8:3478", "10.0.0.1:42000", "1.1.1.1:42000");
        for (r, source) in [
            (compare("4", Ok(answer), Err("timeout")), "cloudflare"),
            (compare("4", Err("dns_failed"), Ok(answer)), "google"),
        ] {
            assert_eq!(
                (r.status, r.source, r.reason, r.samples),
                ("partial", source, "single_reply", 1)
            );
            assert_eq!(
                (r.translation, r.mapping),
                (Some("translated"), Some("unknown"))
            );
        }
        let r = compare("4", Err("no_reply"), Err("dns_failed"));
        assert_eq!(
            (r.status, r.source, r.reason, r.samples),
            ("unavailable", "stun", "no_reply", 0)
        );
        assert_eq!(
            (r.translation, r.mapping),
            (Some("unknown"), Some("unknown"))
        );
        assert_eq!(run("6", Instant::now()).reason, "deadline");
    }
}
