//! Only wait for the initial SMTP reply. No SMTP commands are sent, even
//! when a server invites authentication or requires STARTTLS.
use crate::{net, CheckResult, Row};
use rustls::{pki_types::ServerName, ClientConfig, ClientConnection, RootCertStore, Stream};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::{Duration, Instant};

const PER_TARGET: Duration = Duration::from_secs(4);

// Use one absolute deadline across the TCP handshake, optional TLS handshake
// and greeting. A peer sending one byte at a time cannot extend the budget.
struct Socket {
    inner: TcpStream,
    end: Instant,
}
impl Socket {
    fn remaining(&self) -> io::Result<Duration> {
        self.end
            .checked_duration_since(Instant::now())
            .filter(|t| !t.is_zero())
            .ok_or(io::ErrorKind::TimedOut.into())
    }
}
impl Read for Socket {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.inner.set_read_timeout(Some(self.remaining()?))?;
        self.inner.read(buf)
    }
}
// Rustls owns the only writes on this transport.
impl Write for Socket {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.inner.set_write_timeout(Some(self.remaining()?))?;
        self.inner.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn tls(socket: &mut Socket, host: &'static str) -> CheckResult<ClientConnection> {
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    // Use the same ring provider as the HTTPS client.
    #[allow(deprecated)]
    let config =
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|_| "tls_error")?
            .with_root_certificates(roots)
            .with_no_client_auth();
    let name = ServerName::try_from(host).map_err(|_| "tls_error")?;
    let mut session = ClientConnection::new(Arc::new(config), name).map_err(|_| "tls_error")?;
    session
        .complete_io(socket)
        .map_err(|err| classify(err, "tls_error"))?;
    if session.is_handshaking() {
        return Err("tls_error");
    }
    Ok(session)
}

fn classify(e: io::Error, default: &'static str) -> &'static str {
    match e.kind() {
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => "timeout",
        _ => default,
    }
}

// RFC 5321 reply lines are at most 512 octets, including the CRLF.
// Treat a truncated, mixed-code or excessive multiline reply as unknown.
fn greeting(stream: impl Read) -> CheckResult<u16> {
    let mut reader = BufReader::with_capacity(512, stream);
    let mut line = Vec::with_capacity(512);
    let mut first = None;
    for _ in 0..8 {
        line.clear();
        let n = reader
            .by_ref()
            .take(513)
            .read_until(b'\n', &mut line)
            .map_err(|e| classify(e, "connection_failed"))?;
        if n == 0 && first.is_none() {
            return Err("no_greeting");
        }
        if n > 512 {
            return Err("invalid_response");
        }
        let data = line.strip_suffix(b"\r\n").ok_or("invalid_response")?;
        let code = data.get(..3).ok_or("invalid_response")?;
        if !matches!(code, [b'2'..=b'5', b'0'..=b'9', b'0'..=b'9'])
            || !data.iter().all(|&c| matches!(c, b'\t' | b' '..=b'~'))
        {
            return Err("invalid_response");
        }
        let value = u16::from(code[0] - b'0') * 100
            + u16::from(code[1] - b'0') * 10
            + u16::from(code[2] - b'0');
        if *first.get_or_insert(value) != value {
            return Err("invalid_response");
        }
        match data.get(3) {
            Some(b'-') => continue,
            None | Some(b' ') => return Ok(value),
            _ => return Err("invalid_response"),
        }
    }
    Err("invalid_response")
}

struct Target {
    kind: &'static str,
    host: &'static str,
    port: u16,
    source: &'static str,
}
const TARGETS: [Target; 3] = [
    Target {
        kind: "office25",
        host: "smtp.office365.com",
        port: 25,
        source: "office",
    },
    Target {
        kind: "gmail465",
        host: "smtp.gmail.com",
        port: 465,
        source: "gmail",
    },
    Target {
        kind: "office587",
        host: "smtp.office365.com",
        port: 587,
        source: "office",
    },
];

fn connect(target: &Target, ip: &str, end: Instant) -> CheckResult<(Socket, u64)> {
    let peer = net::resolve(target.host, target.port, ip, end)?;
    let start = Instant::now();
    let timeout = end.saturating_duration_since(start);
    if timeout.is_zero() {
        return Err("deadline");
    }
    let inner = TcpStream::connect_timeout(&peer, timeout).map_err(|e| match e.kind() {
        io::ErrorKind::ConnectionRefused => "refused",
        _ => classify(e, "connection_failed"),
    })?;
    Ok((Socket { inner, end }, start.elapsed().as_millis() as u64))
}

fn status(mut row: Row, response: CheckResult<u16>) -> Row {
    let (state, reason) = match response {
        Ok(220) => ("ok", "none"),
        Ok(400..=499) => ("notice", "smtp_temporary"),
        Ok(500..=599) => ("notice", "smtp_rejected"),
        Ok(_) => return row.state("partial", "invalid_response"),
        Err(reason) => return row.state("partial", reason),
    };
    row.code = response.ok();
    row.state(state, reason)
}

fn check(target: &Target, ip: &'static str, end: Instant) -> Row {
    let mut row = Row::new(target.kind, ip, target.source);
    let limit = end.min(Instant::now() + PER_TARGET);
    let (mut stream, ms) = match connect(target, ip, limit) {
        Ok(pair) => pair,
        Err(reason) => return row.state("unavailable", reason),
    };
    row.tcp_ms = Some(ms);
    if target.port == 465 {
        let mut session = match tls(&mut stream, target.host) {
            Ok(conn) => conn,
            Err(reason) => {
                row.tls = Some("failed");
                return row.state("partial", reason);
            }
        };
        row.tls = Some("verified");
        status(row, greeting(Stream::new(&mut session, &mut stream)))
    } else {
        status(row, greeting(stream))
    }
}

pub(super) fn run(ip: &'static str, end: Instant) -> Vec<Row> {
    TARGETS
        .iter()
        .map(|target| check(target, ip, end))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_targets_and_expired_budget() {
        assert_eq!(
            TARGETS.map(|t| (t.kind, t.host, t.port, t.source)),
            [
                ("office25", "smtp.office365.com", 25, "office"),
                ("gmail465", "smtp.gmail.com", 465, "gmail"),
                ("office587", "smtp.office365.com", 587, "office"),
            ]
        );
        let rows = run("6", Instant::now());
        assert_eq!(rows.len(), 3);
        for row in rows {
            assert_eq!((row.status, row.reason), ("unavailable", "deadline"));
            assert_eq!((row.tcp_ms, row.tls, row.code), (None, None, None));
        }
    }

    #[test]
    fn passive_read_distinguishes_codes_without_storing_text() {
        for (reply, code, state, reason) in [
            ("220 mail.example ESMTP ready\r\n", Some(220), "ok", "none"),
            ("220-mail.example\r\n220 final\r\n", Some(220), "ok", "none"),
            ("421 try later\r\n", Some(421), "notice", "smtp_temporary"),
            ("554\r\n", Some(554), "notice", "smtp_rejected"),
            ("250 OK\r\n", None, "partial", "invalid_response"),
            ("", None, "partial", "no_greeting"),
        ] {
            let mut row = Row::new("gmail465", "4", "gmail");
            row.tcp_ms = Some(0);
            row.tls = Some("verified");
            let row = status(row, greeting(reply.as_bytes()));
            assert_eq!((row.code, row.status, row.reason), (code, state, reason));
            assert_eq!((row.tcp_ms, row.tls), (Some(0), Some("verified")));
            assert!(!serde_json::to_string(&row)
                .unwrap()
                .contains("mail.example"));
        }
    }

    #[test]
    fn rejects_truncated_malformed_or_excessive_replies() {
        for reply in [
            "\r\n",
            "220",
            "220 OK\n",
            "220 OK\0\r\n",
            "220x\r\n",
            "22x\r\n",
            "620\r\n",
            "220-first\r\n",
            "220-start\r\n421 end\r\n",
            "connected\r\n220\r\n",
        ] {
            assert_eq!(
                greeting(reply.as_bytes()),
                Err("invalid_response"),
                "{reply:?}"
            );
        }
        let long = |n| format!("220 {}\r\n", "x".repeat(n));
        assert_eq!(greeting(long(506).as_bytes()), Ok(220));
        assert_eq!(greeting(long(507).as_bytes()), Err("invalid_response"));
        let many = |n| format!("{}220 OK\r\n", "220-continue\r\n".repeat(n));
        assert_eq!(greeting(many(7).as_bytes()), Ok(220));
        assert_eq!(greeting(many(8).as_bytes()), Err("invalid_response"));
    }

    #[test]
    fn timeout_after_tcp_is_not_a_refusal() {
        struct Timeout;
        impl Read for Timeout {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::ErrorKind::WouldBlock.into())
            }
        }
        let mut row = Row::new("office25", "4", "office");
        row.tcp_ms = Some(12);
        let row = status(row, greeting(Timeout));
        assert_eq!(
            (row.status, row.reason, row.code, row.tcp_ms),
            ("partial", "timeout", None, Some(12))
        );
    }
}
