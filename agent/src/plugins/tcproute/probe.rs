//! Connected TCP on a fixed port, never a handcrafted probe. Linux reports
//! TCP errors via SO_ERROR without the identity of an intermediate router.
//! Read only time exceeded and destination unreachable notifications for
//! this connection in the parent, then close both descriptors.
use nix::{
    errno::Errno,
    poll::{poll, PollFd, PollFlags},
    sys::socket::{
        connect, getsockopt, recv, recvmsg, setsockopt, socket, sockopt, AddressFamily,
        ControlMessageOwned, MsgFlags, SockFlag, SockProtocol, SockType, SockaddrIn, SockaddrIn6,
    },
};
use std::{
    io::IoSliceMut,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream},
    os::fd::{AsFd, AsRawFd, OwnedFd, RawFd},
    sync::Mutex,
    time::Instant,
};

type Reply = (&'static str, Option<IpAddr>);
const FLAGS: SockFlag = SockFlag::SOCK_NONBLOCK.union(SockFlag::SOCK_CLOEXEC);

pub(super) fn measure(
    peer: SocketAddr,
    hop: u8,
    deadline: Instant,
    stop: &Mutex<bool>,
) -> (&'static str, Option<IpAddr>, Option<f64>) {
    let domain = if peer.is_ipv4() {
        AddressFamily::Inet
    } else {
        AddressFamily::Inet6
    };
    let Ok(listener) = listener(domain) else {
        return ("no_listener", None, None);
    };
    let mut start = Instant::now();
    let (status, addr) = attempt(domain, &listener, peer, hop, deadline, stop, &mut start)
        .unwrap_or_else(|e| failure(e, peer.ip()));
    let rtt = addr.map(|_| (start.elapsed().as_secs_f64() * 100_000.).round() / 100.);
    (status, addr, rtt)
}

fn failure(error: Errno, peer: IpAddr) -> Reply {
    match error {
        Errno::ECONNREFUSED => ("refused", Some(peer)),
        Errno::ENETUNREACH | Errno::ENETDOWN | Errno::EADDRNOTAVAIL => ("unreachable", None),
        Errno::ETIMEDOUT | Errno::EAGAIN => ("timeout", None),
        Errno::EHOSTUNREACH | Errno::ECONNRESET => ("unknown", None),
        _ => ("unavailable", None),
    }
}

fn listener(domain: AddressFamily) -> nix::Result<OwnedFd> {
    let v4 = domain == AddressFamily::Inet;
    let protocol = if v4 {
        SockProtocol::Icmp
    } else {
        SockProtocol::IcmpV6
    };
    let fd = socket(domain, SockType::Raw, FLAGS, protocol)?;
    // Linux ICMP_FILTER and ICMP6_FILTER both use 1 for blocked types.
    let mut mask = [u32::MAX; 8];
    let (level, option, size) = if v4 {
        mask[0] = !((1 << 3) | (1 << 11));
        (libc::SOL_RAW, 1, 4)
    } else {
        mask[0] = !((1 << 1) | (1 << 3));
        setsockopt(&fd, sockopt::Ipv6RecvPacketInfo, &true)?;
        (libc::IPPROTO_ICMPV6, libc::ICMP6_FILTER, 32)
    };
    // SAFETY: mask contains eight initialized native-endian words. The kernel
    // copies either the first word (IPv4) or all eight words (IPv6) here.
    Errno::result(unsafe {
        libc::setsockopt(fd.as_raw_fd(), level, option, mask.as_ptr().cast(), size)
    })?;
    Ok(fd)
}

fn attempt(
    domain: AddressFamily,
    listener: &OwnedFd,
    peer: SocketAddr,
    hop: u8,
    deadline: Instant,
    stop: &Mutex<bool>,
    start: &mut Instant,
) -> nix::Result<Reply> {
    let fd = socket(domain, SockType::Stream, FLAGS, SockProtocol::Tcp)?;
    let cancelled = stop.lock().map_err(|_| Errno::EIO)?;
    if *cancelled || Instant::now() >= deadline {
        return Err(Errno::ETIMEDOUT);
    }
    let raw = fd.as_raw_fd();
    let result = match peer {
        SocketAddr::V4(addr) => {
            setsockopt(&fd, sockopt::Ipv4Ttl, &i32::from(hop))?;
            *start = Instant::now();
            connect(raw, &SockaddrIn::from(addr))
        }
        SocketAddr::V6(addr) => {
            setsockopt(&fd, sockopt::Ipv6Ttl, &i32::from(hop))?;
            *start = Instant::now();
            connect(raw, &SockaddrIn6::from(addr))
        }
    };
    drop(cancelled);
    match result {
        Ok(()) => return Ok(("reached", Some(peer.ip()))),
        Err(Errno::EINPROGRESS) => {}
        Err(e) => return Err(e),
    }
    let stream = TcpStream::from(fd);
    let local = stream.local_addr().map_err(|_| Errno::EIO)?;
    let mut fds = [
        PollFd::new(listener.as_fd(), PollFlags::POLLIN),
        PollFd::new(stream.as_fd(), PollFlags::POLLOUT),
    ];
    let mut received = 0;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if super::cancelled(stop) || remaining.is_zero() {
            return Err(Errno::ETIMEDOUT);
        }
        match poll(
            &mut fds,
            remaining.as_nanos().div_ceil(1_000_000).min(25) as u16,
        ) {
            Ok(0) | Err(Errno::EINTR) => continue,
            Err(e) => return Err(e),
            _ => {}
        }
        let events = fds[0].revents().unwrap_or_else(PollFlags::empty);
        if events.contains(PollFlags::POLLIN) {
            // Bound work even on a host receiving many unrelated ICMP errors.
            received += 1;
            if received > 128 {
                return Ok(("unknown", None));
            }
            match receive(listener.as_raw_fd(), local, peer) {
                Ok(Some(reply)) => return Ok(reply),
                Ok(None) | Err(Errno::EINTR | Errno::EAGAIN) => {}
                Err(_) => return Ok(("no_listener", None)),
            }
        } else if !events.is_empty() {
            return Ok(("no_listener", None));
        }
        if !fds[1].revents().unwrap_or_else(PollFlags::empty).is_empty() {
            let error = getsockopt(&stream, sockopt::SocketError)?;
            if error != 0 {
                return Err(Errno::from_raw(error));
            }
            if stream.peer_addr().ok() == Some(peer) {
                return Ok(("reached", Some(peer.ip())));
            }
            return Ok(("unknown", None));
        }
    }
}

fn receive(raw: RawFd, local: SocketAddr, peer: SocketAddr) -> nix::Result<Option<Reply>> {
    let mut packet = [0; 2048];
    let flags = MsgFlags::MSG_DONTWAIT;
    if peer.is_ipv4() {
        let n = recv(raw, &mut packet, flags)?;
        return Ok(v4(&packet[..n], local, peer));
    }
    // IPv6 raw delivery starts at the ICMPv6 header. Require the local
    // destination from packet info in addition to the embedded tuple.
    let mut iov = [IoSliceMut::new(&mut packet)];
    let mut control = nix::cmsg_space!(libc::in6_pktinfo);
    let msg = recvmsg::<SockaddrIn6>(raw, &mut iov, Some(&mut control), flags)?;
    if msg
        .flags
        .intersects(MsgFlags::MSG_TRUNC | MsgFlags::MSG_CTRUNC)
    {
        return Ok(None);
    }
    let Some(from) = msg.address else {
        return Ok(None);
    };
    if !msg.cmsgs()?.any(|c| {
        matches!(c,ControlMessageOwned::Ipv6PacketInfo(info)
        if IpAddr::V6(Ipv6Addr::from(info.ipi6_addr.s6_addr))==local.ip())
    }) {
        return Ok(None);
    }
    let n = msg.bytes;
    Ok(v6(&packet[..n], from.ip(), local, peer))
}

fn checked_v4_header(bytes: &[u8], protocol: u8) -> Option<(Ipv4Addr, Ipv4Addr, usize)> {
    let header = bytes.get(..20)?;
    let offset = usize::from(header[0] & 15) * 4;
    if header[0] >> 4 != 4
        || offset < 20
        || offset > bytes.len()
        || header[9] != protocol
        || header[6] & 0x3f != 0
        || header[7] != 0
    {
        return None;
    }
    Some((
        Ipv4Addr::from(<[u8; 4]>::try_from(&header[12..16]).ok()?),
        Ipv4Addr::from(<[u8; 4]>::try_from(&header[16..20]).ok()?),
        offset,
    ))
}

fn v4(packet: &[u8], local: SocketAddr, peer: SocketAddr) -> Option<Reply> {
    let (router, recipient, offset) = checked_v4_header(packet, libc::IPPROTO_ICMP as u8)?;
    if matches!(router.octets(), [0 | 127 | 224..=255, ..])
        || IpAddr::V4(recipient) != local.ip()
        || usize::from(u16::from_be_bytes([packet[2], packet[3]])) != packet.len()
    {
        return None;
    }
    let icmp = &packet[offset..];
    let status = match icmp.get(..2)? {
        [11, 0] => "hop",
        [3, 0..=15] => "unreachable",
        _ => return None,
    };
    // Raw IPv4 delivery can happen before the ICMP handler checks its checksum.
    let mut sum = icmp
        .chunks(2)
        .map(|word| {
            u32::from(u16::from_be_bytes([
                word[0],
                word.get(1).copied().unwrap_or_default(),
            ]))
        })
        .sum::<u32>();
    while sum > 0xffff {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    if sum != 0xffff {
        return None;
    }
    let quoted = icmp.get(8..)?;
    let (src, dst, start) = checked_v4_header(quoted, libc::IPPROTO_TCP as u8)?;
    if IpAddr::V4(src) != local.ip()
        || IpAddr::V4(dst) != peer.ip()
        || !tcp(&quoted[start..], local, peer)
    {
        return None;
    }
    Some((status, Some(router.into())))
}

fn v6(icmp: &[u8], router: Ipv6Addr, local: SocketAddr, peer: SocketAddr) -> Option<Reply> {
    let status = match icmp.get(..2)? {
        [3, 0] => "hop",
        [1, 0..=7] => "unreachable",
        _ => return None,
    };
    if router.is_multicast()
        || router.is_unspecified()
        || router.is_loopback()
        || router.to_ipv4_mapped().is_some()
    {
        return None;
    }
    // Our TCP socket sends no extension headers. Fail closed on fragments,
    // unexpected next-header fields or incomplete quotations.
    let quoted = icmp.get(8..)?;
    let (SocketAddr::V6(src), SocketAddr::V6(dst)) = (local, peer) else {
        return None;
    };
    if quoted.len() < 40
        || quoted[0] >> 4 != 6
        || quoted[6] != libc::IPPROTO_TCP as u8
        || quoted[8..24] != src.ip().octets()
        || quoted[24..40] != dst.ip().octets()
        || !tcp(&quoted[40..], local, peer)
    {
        return None;
    }
    Some((status, Some(router.into())))
}

fn tcp(quoted: &[u8], local: SocketAddr, peer: SocketAddr) -> bool {
    // ICMP errors may include just the first eight bytes of the TCP segment.
    // A longer quotation must describe an initial SYN, not established data.
    quoted.len() >= 8
        && quoted[..2] == local.port().to_be_bytes()
        && quoted[2..4] == peer.port().to_be_bytes()
        && (quoted.len() < 14 || quoted[13] & 0x17 == 2)
}

#[cfg(test)]
mod tests;
