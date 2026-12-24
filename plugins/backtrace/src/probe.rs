//! One IPv4 echo per TTL. Linux ping sockets require an allowed group in
//! ping_group_range. If disabled, report that to the caller and stop.
use std::net::Ipv4Addr;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub enum Reply {
    Hop(Ipv4Addr),
    Reached,
    Timeout,
    Unreachable(Option<Ipv4Addr>),
    Unavailable,
    Unknown,
}

#[cfg(not(target_os = "linux"))]
pub fn probe(_: Ipv4Addr, _: u8, _: u16) -> Reply {
    Reply::Unavailable
}

#[cfg(target_os = "linux")]
pub use linux::probe;

#[cfg(any(target_os = "linux", test))]
struct Echo {
    target: Ipv4Addr,
    id: u16,
    ttl: u8,
}

#[cfg(any(target_os = "linux", test))]
impl Echo {
    // For an echo reply the address is the sender. For MSG_ERRQUEUE it
    // is the original destination and the bytes quote our echo request.
    fn matches(&self, addr: Option<Ipv4Addr>, bytes: &[u8], kind: u8) -> bool {
        addr == Some(self.target)
            && bytes.len() == 8
            && bytes[..2] == [kind, 0]
            && bytes[4..6] == self.id.to_be_bytes()
            && bytes[6..] == [0, self.ttl]
    }
}

#[cfg(any(target_os = "linux", test))]
fn icmp_error(kind: u8, code: u8, offender: Option<Ipv4Addr>) -> Reply {
    let router = offender.filter(|a| !a.is_unspecified() && !a.is_multicast() && !a.is_broadcast());
    match (kind, code) {
        (11, 0) => router.map_or(Reply::Unknown, Reply::Hop),
        (3, 0..=15) => Reply::Unreachable(router),
        _ => Reply::Unknown,
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{icmp_error, Echo, Ipv4Addr, Reply};
    use nix::errno::Errno;
    use nix::libc;
    use nix::poll::{poll, PollFd, PollFlags};
    use nix::sys::socket::{
        getsockname, recvfrom, recvmsg, sendto, setsockopt, socket, sockopt, AddressFamily,
        ControlMessageOwned, MsgFlags, SockFlag, SockProtocol, SockType, SockaddrIn,
    };
    use std::io::IoSliceMut;
    use std::net::SocketAddrV4;
    use std::os::fd::{AsFd, AsRawFd, RawFd};
    use std::time::{Duration, Instant};

    pub fn probe(ip: Ipv4Addr, ttl: u8, timeout_ms: u16) -> Reply {
        match attempt(ip, ttl, timeout_ms) {
            Ok(reply) => reply,
            Err(Errno::ENETUNREACH | Errno::ENETDOWN | Errno::EADDRNOTAVAIL) => {
                Reply::Unreachable(None)
            }
            Err(Errno::EHOSTUNREACH) => Reply::Unknown,
            Err(Errno::ETIMEDOUT | Errno::EAGAIN) => Reply::Timeout,
            Err(_) => Reply::Unavailable,
        }
    }

    fn attempt(ip: Ipv4Addr, ttl: u8, timeout_ms: u16) -> nix::Result<Reply> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms.into());
        let fd = socket(
            AddressFamily::Inet,
            SockType::Datagram,
            SockFlag::SOCK_NONBLOCK | SockFlag::SOCK_CLOEXEC,
            SockProtocol::Icmp,
        )?;
        setsockopt(&fd, sockopt::Ipv4RecvErr, &true)?;
        setsockopt(&fd, sockopt::Ipv4Ttl, &i32::from(ttl))?;
        let raw = fd.as_raw_fd();
        let target = SockaddrIn::from(SocketAddrV4::new(ip, 0));
        // The kernel fills in the checksum and replaces the identifier
        // with the socket's auto-assigned local port on the first send.
        let request = [8, 0, 0, 0, 0, 0, 0, ttl];
        sendto(raw, &request, &target, MsgFlags::MSG_DONTWAIT)?;
        let echo = Echo {
            target: ip,
            id: getsockname::<SockaddrIn>(raw)?.port(),
            ttl,
        };
        let mut fds = [PollFd::new(fd.as_fd(), PollFlags::POLLIN)];
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(Reply::Timeout);
            }
            match poll(&mut fds, left.as_nanos().div_ceil(1_000_000) as u16) {
                Ok(0) => return Ok(Reply::Timeout),
                Err(Errno::EINTR) => continue,
                Err(e) => return Err(e),
                Ok(_) => {}
            }
            let flags = fds[0].revents().unwrap_or_else(PollFlags::empty);
            if flags.contains(PollFlags::POLLERR) {
                match queued_error(raw, &echo) {
                    Ok(Some(reply)) => return Ok(reply),
                    Ok(None) | Err(Errno::EINTR) => continue,
                    Err(Errno::EAGAIN) => return Ok(Reply::Unknown),
                    Err(e) => return Err(e),
                }
            }
            if !flags.contains(PollFlags::POLLIN) {
                return Ok(Reply::Unknown);
            }
            let mut buf = [0; 9];
            match recvfrom::<SockaddrIn>(raw, &mut buf) {
                Ok((len, addr)) if echo.matches(addr.map(|a| a.ip()), &buf[..len], 0) => {
                    return Ok(Reply::Reached);
                }
                Ok(_) | Err(Errno::EAGAIN | Errno::EINTR) => continue,
                Err(e) => return Err(e),
            }
        }
    }

    fn queued_error(fd: RawFd, echo: &Echo) -> nix::Result<Option<Reply>> {
        let mut quoted = [0; 8];
        let mut iov = [IoSliceMut::new(&mut quoted)];
        let mut control = nix::cmsg_space!(libc::sock_extended_err, libc::sockaddr_in);
        let msg = recvmsg::<SockaddrIn>(
            fd,
            &mut iov,
            Some(&mut control),
            MsgFlags::MSG_ERRQUEUE | MsgFlags::MSG_DONTWAIT,
        )?;
        if msg.bytes != 8 || msg.flags.contains(MsgFlags::MSG_CTRUNC) {
            return Ok(None);
        }
        let destination = msg.address.map(|a| a.ip());
        // Only SO_EE_OFFENDER identifies the router that returned the error.
        let reply = msg.cmsgs()?.find_map(|cmsg| match cmsg {
            ControlMessageOwned::Ipv4RecvErr(e, addr) if e.ee_origin == libc::SO_EE_ORIGIN_ICMP => {
                let router = addr
                    .filter(|a| i32::from(a.sin_family) == libc::AF_INET)
                    .map(|a| Ipv4Addr::from(a.sin_addr.s_addr.to_ne_bytes()));
                Some(icmp_error(e.ee_type, e.ee_code, router))
            }
            _ => None,
        });
        Ok(reply.filter(|_| echo.matches(destination, &quoted, 8)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_both_echo_reply_and_quoted_request() {
        let target = Ipv4Addr::new(192, 0, 2, 1);
        let echo = Echo {
            target,
            id: 0x1234,
            ttl: 7,
        };
        let mut packet = [0, 0, 0xaa, 0x55, 0x12, 0x34, 0, 7];
        assert!(echo.matches(Some(target), &packet, 0));
        assert!(!echo.matches(Some(Ipv4Addr::LOCALHOST), &packet, 0));
        assert!(!echo.matches(None, &packet, 0));
        assert!(!echo.matches(Some(target), &packet[..7], 0));
        assert!(!echo.matches(Some(target), &packet, 8));
        packet[0] = 8;
        assert!(echo.matches(Some(target), &packet, 8));
        for index in [1, 4, 5, 6, 7] {
            let mut stale = packet;
            stale[index] ^= 1;
            assert!(!echo.matches(Some(target), &stale, 8));
        }
    }

    #[test]
    fn only_ttl_expiry_with_a_valid_offender_reports_a_hop() {
        let router = Ipv4Addr::new(192, 0, 2, 2);
        assert_eq!(icmp_error(11, 0, Some(router)), Reply::Hop(router));
        assert_eq!(icmp_error(11, 1, Some(router)), Reply::Unknown);
        assert_eq!(icmp_error(11, 0, None), Reply::Unknown);
        assert_eq!(
            icmp_error(11, 0, Some(Ipv4Addr::UNSPECIFIED)),
            Reply::Unknown
        );
        assert_eq!(
            icmp_error(3, 1, Some(router)),
            Reply::Unreachable(Some(router))
        );
        assert_eq!(icmp_error(3, 13, None), Reply::Unreachable(None));
    }
}
