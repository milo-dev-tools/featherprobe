//! Linux queues ICMP errors for connecting TCP sockets since 5.8. A fresh
//! socket per hop keeps late replies from being attributed to another TTL.
use super::{Reply, Status};
use nix::errno::Errno;
use nix::libc::{self, SO_EE_ORIGIN_ICMP, SO_EE_ORIGIN_ICMP6};
use nix::poll::{poll, PollFd, PollFlags};
use nix::sys::socket::{
    connect, getpeername, getsockopt, recvmsg, setsockopt, socket, sockopt, AddressFamily,
    ControlMessageOwned, MsgFlags, SockFlag, SockType, SockaddrStorage,
};
use std::io::IoSliceMut;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::os::fd::{AsFd, AsRawFd, RawFd};
use std::time::{Duration, Instant};

pub(super) fn probe(ip: IpAddr, ttl: u8, timeout_ms: u16) -> Reply {
    attempt(SocketAddr::new(ip, 443), ttl, timeout_ms).unwrap_or((Status::Unavailable, None))
}

fn attempt(dest: SocketAddr, ttl: u8, timeout_ms: u16) -> nix::Result<Reply> {
    let family = if dest.is_ipv4() {
        AddressFamily::Inet
    } else {
        AddressFamily::Inet6
    };
    let fd = socket(
        family,
        SockType::Stream,
        SockFlag::SOCK_NONBLOCK | SockFlag::SOCK_CLOEXEC,
        None,
    )?;
    if dest.is_ipv4() {
        setsockopt(&fd, sockopt::Ipv4RecvErr, &true)?;
        setsockopt(&fd, sockopt::Ipv4Ttl, &i32::from(ttl))?;
    } else {
        setsockopt(&fd, sockopt::Ipv6RecvErr, &true)?;
        setsockopt(&fd, sockopt::Ipv6Ttl, &i32::from(ttl))?;
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.into());
    let raw = fd.as_raw_fd();
    let target = SockaddrStorage::from(dest);
    let error = match connect(raw, &target) {
        Ok(()) => return Ok((Status::Reached, Some(dest.ip()))),
        Err(Errno::EINPROGRESS) => {
            let mut fds = [PollFd::new(fd.as_fd(), PollFlags::POLLOUT)];
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Ok((Status::Timeout, None));
                }
                match poll(&mut fds, left.as_micros().div_ceil(1000) as u16) {
                    Ok(0) => return Ok((Status::Timeout, None)),
                    Err(Errno::EINTR) => continue,
                    Err(e) => return Err(e),
                    Ok(_) => break,
                }
            }
            // POLLOUT can also mean failure. Save SO_ERROR before reading
            // the error queue, which may clear the pending socket error.
            let code = getsockopt(&fd, sockopt::SocketError)?;
            if code == 0
                && fds[0]
                    .revents()
                    .is_some_and(|events| events.contains(PollFlags::POLLOUT))
                && getpeername::<SockaddrStorage>(raw) == Ok(target)
            {
                return Ok((Status::Reached, Some(dest.ip())));
            }
            Errno::from_raw(code)
        }
        Err(e) => e,
    };
    Ok(queued_reply(raw).unwrap_or_else(|| socket_error(error)))
}

fn socket_error(error: Errno) -> Reply {
    let status = match error {
        Errno::ECONNREFUSED => Status::Refused,
        Errno::ETIMEDOUT => Status::Timeout,
        Errno::ENETUNREACH | Errno::ENETDOWN | Errno::EADDRNOTAVAIL => Status::Unreachable,
        // Older kernels translate TTL expiry to EHOSTUNREACH without
        // supplying a router address. Keep going without inventing one.
        Errno::EHOSTUNREACH => Status::Unknown,
        _ => Status::Unavailable,
    };
    (status, None)
}

fn queued_reply(fd: RawFd) -> Option<Reply> {
    // Use only the control data (SO_EE_OFFENDER). The message's destination
    // and quoted payload do not identify the router that sent the error.
    // A zero-length receive can return without populating ancillary data
    // under syscall emulation. Read a single byte and discard it.
    let mut quoted = [0u8; 1];
    let mut iov = [IoSliceMut::new(&mut quoted)];
    let mut control = nix::cmsg_space!(libc::sock_extended_err, libc::sockaddr_in6);
    let msg = recvmsg::<()>(
        fd,
        &mut iov,
        Some(&mut control),
        MsgFlags::MSG_ERRQUEUE | MsgFlags::MSG_DONTWAIT,
    )
    .ok()?;
    if msg.bytes == 0 {
        return None;
    }
    for cmsg in msg.cmsgs().ok()? {
        let (error, address) = match cmsg {
            ControlMessageOwned::Ipv4RecvErr(e, addr) if e.ee_origin == SO_EE_ORIGIN_ICMP => {
                let ip = addr
                    .filter(|a| i32::from(a.sin_family) == libc::AF_INET)
                    .map(|a| IpAddr::V4(Ipv4Addr::from(a.sin_addr.s_addr.to_ne_bytes())));
                (e, ip)
            }
            ControlMessageOwned::Ipv6RecvErr(e, addr) if e.ee_origin == SO_EE_ORIGIN_ICMP6 => {
                let ip = addr
                    .filter(|a| i32::from(a.sin6_family) == libc::AF_INET6)
                    .map(|a| IpAddr::V6(Ipv6Addr::from(a.sin6_addr.s6_addr)));
                (e, ip)
            }
            _ => continue,
        };
        let status = match (error.ee_origin, error.ee_type, error.ee_code) {
            (SO_EE_ORIGIN_ICMP, 11, 0) | (SO_EE_ORIGIN_ICMP6, 3, 0) => Status::Hop,
            (SO_EE_ORIGIN_ICMP, 3, _) | (SO_EE_ORIGIN_ICMP6, 1, _) => Status::Unreachable,
            _ => Status::Unknown,
        };
        return Some((status, address.filter(|ip| !ip.is_unspecified())));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_error_has_no_guessed_address() {
        assert_eq!(socket_error(Errno::EHOSTUNREACH), (Status::Unknown, None));
        assert_eq!(
            socket_error(Errno::ENETUNREACH),
            (Status::Unreachable, None)
        );
        assert_eq!(socket_error(Errno::ECONNREFUSED), (Status::Refused, None));
    }
}
