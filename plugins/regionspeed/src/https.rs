//! Stream one HTTPS transfer at a time. Like the hardware benchmark, do
//! synchronous resolution, pin the address, and keep the original TLS name.
use crate::{community, measure::Session, Backend, Direction::*, Failure, Target, Transfer};
use std::io::{self, Read};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, Instant};
use ureq::http::{Response, Uri};
use ureq::unversioned::resolver::{ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use ureq::{Agent, Body, Error, SendBody};

const ACK_LIMIT: u64 = 4096;

fn public(ip: IpAddr) -> bool {
    match ip {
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
        // Global unicast only. Exclude special-purpose, documentation and
        // tunnel ranges, including all IPv4-mapped addresses.
        IpAddr::V6(ip) => {
            matches!(ip.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    ip.segments(),
                    [0x2001, 0..=0x01ff | 0x0db8, ..] | [0x2002, ..] | [0x3fff, 0..=0x0fff, ..]
                )
        }
    }
}

fn select_port(
    port: u16,
    addresses: impl Iterator<Item = SocketAddr>,
    family: &str,
) -> Result<SocketAddr, Failure> {
    let mut selected = None;
    for addr in addresses.filter(|a| match family {
        "4" => a.is_ipv4(),
        "6" => a.is_ipv6(),
        "auto" => true,
        _ => false,
    }) {
        // Fail closed for a mixed answer. Never retry a different address,
        // including after transfer errors or connection reuse.
        if addr.port() != port || !allowed_port(port) || !public(addr.ip()) {
            return Err("no_public_address");
        }
        selected.get_or_insert(addr);
    }
    selected.ok_or("dns_failed")
}

pub(super) fn allowed_port(port: u16) -> bool {
    port == 443 || port >= 1024
}

pub(super) fn resolve(host: &str, port: u16, family: &str) -> Result<SocketAddr, Failure> {
    let addresses = (host, port).to_socket_addrs().map_err(|_| "dns_failed")?;
    select_port(port, addresses, family)
}

#[derive(Debug)]
struct Pinned {
    authority: String,
    address: SocketAddr,
}

impl Resolver for Pinned {
    fn resolve(
        &self,
        uri: &Uri,
        _: &ureq::config::Config,
        _: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, Error> {
        if uri.scheme_str() != Some("https")
            || uri.authority().map(|a| a.as_str()) != Some(self.authority.as_str())
            || uri.port_u16().unwrap_or(443) != self.address.port()
            || !allowed_port(self.address.port())
            || !public(self.address.ip())
        {
            return Err(Error::HostNotFound);
        }
        let mut result = self.empty();
        result.push(self.address);
        Ok(result)
    }
}

pub(super) fn client(authority: &str, address: SocketAddr) -> Agent {
    // Same ring provider as the other static musl plugins.
    #[allow(deprecated)]
    let tls = ureq::tls::TlsConfig::builder()
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .build();
    let config = Agent::config_builder()
        .tls_config(tls)
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .max_idle_connections(1)
        .max_idle_connections_per_host(1)
        .http_status_as_error(false)
        .max_response_header_size(16 * 1024)
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_per_read(Some(Duration::from_secs(5)))
        .timeout_per_write(Some(Duration::from_secs(5)))
        .user_agent(concat!(
            "FeatherProbe-RegionSpeed/",
            env!("CARGO_PKG_VERSION")
        ))
        .build();
    Agent::with_parts(
        config,
        DefaultConnector::default(),
        Pinned {
            authority: authority.to_owned(),
            address,
        },
    )
}

pub(super) fn classify(error: Error) -> Failure {
    match error {
        Error::Timeout(_) => "timeout",
        Error::Io(e)
            if matches!(
                e.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
            ) =>
        {
            "timeout"
        }
        Error::Io(e) if e.get_ref().is_some_and(|inner| inner.is::<rustls::Error>()) => "tls_error",
        Error::Rustls(_) | Error::Tls(_) | Error::TlsRequired => "tls_error",
        Error::HostNotFound => "connection_failed",
        Error::TooManyRedirects | Error::RedirectFailed => "http_error",
        Error::Protocol(_) | Error::LargeResponseHeader(_, _) => "invalid_response",
        Error::BodyExceedsLimit(_) => "invalid_response",
        _ => "connection_failed",
    }
}

// Only operator-installed hosts may be used for domestic regions. The
// Agent applies the same grammar; neither argument values nor response
// headers ever supply a host, path or port.
fn operator_host(host: &str) -> bool {
    host.len() <= 253
        && host != "home.arpa"
        && ![
            ".local",
            ".internal",
            ".localhost",
            ".home.arpa",
            ".invalid",
            ".test",
            ".example",
            ".onion",
        ]
        .iter()
        .any(|s| host.ends_with(s))
        && host
            .rsplit_once('.')
            .is_some_and(|(_, tld)| tld.len() >= 2 && tld.bytes().all(|c| c.is_ascii_lowercase()))
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        })
}

fn hostname(target: Target, read: impl FnOnce(&str) -> Option<String>) -> Result<String, Failure> {
    match target.backend {
        Backend::Cloudflare => Ok("speed.cloudflare.com".to_owned()),
        Backend::LibreSpeed(host) => Ok(host.to_owned()),
        Backend::Operator(key) => read(key).filter(|h| operator_host(h)).ok_or("unavailable"),
        Backend::Community(_) => Err("lease_invalid"),
    }
}

pub(super) struct Connection {
    authority: String,
    backend: Backend,
    family: &'static str,
    agent: Agent,
    permit: Option<community::Permit>,
}

pub(super) fn open(
    target: Target,
    family: &str,
    mib: u64,
    end: Instant,
) -> Result<Connection, Failure> {
    if let Backend::Community(prefix) = target.backend {
        let permit = community::request(target.id, prefix, family, mib, end)?;
        let address = resolve(&permit.host, permit.port, "4")?;
        if Instant::now() >= permit.first_until {
            return Err("lease_invalid");
        }
        let authority = format!("{}:{}", permit.host, permit.port);
        return Ok(Connection {
            agent: client(&authority, address),
            authority,
            backend: target.backend,
            family: "4",
            permit: Some(permit),
        });
    }
    let host = hostname(target, |k| std::env::var(k).ok())?;
    let address = resolve(&host, 443, family)?;
    Ok(Connection {
        agent: client(&host, address),
        authority: host,
        backend: target.backend,
        family: if address.is_ipv4() { "4" } else { "6" },
        permit: None,
    })
}

fn path(backend: Backend, transfer: Transfer) -> String {
    match (backend, transfer.direction) {
        (Backend::Community(_), Download) => format!("/v1/download/{}", transfer.index),
        (Backend::Cloudflare, Download) => format!("/__down?bytes={}", transfer.bytes()),
        (Backend::Cloudflare, Upload) => "/__up".into(),
        (_, Download) => format!("/backend/garbage.php?ckSize={}", transfer.mib),
        (_, Upload) => "/backend/empty.php".into(),
    }
}

impl Session for Connection {
    fn family(&self) -> &'static str {
        self.family
    }

    fn transfer(
        &self,
        transfer: Transfer,
        deadline: Instant,
        bytes: &mut u64,
    ) -> Result<Duration, Failure> {
        let url = format!("https://{}{}", self.authority, path(self.backend, transfer));
        let start = Instant::now();
        let deadline = match &self.permit {
            Some(permit) => {
                if transfer.direction != Download
                    || (transfer.index == 0 && start >= permit.first_until)
                {
                    return Err("ticket_rejected");
                }
                deadline.min(permit.expires)
            }
            None => deadline,
        };
        let left = deadline.saturating_duration_since(start);
        if left.is_zero() {
            return Err("timeout");
        }
        let response = match transfer.direction {
            Download => {
                let mut get = self.agent.get(url);
                if let Some(permit) = &self.permit {
                    get = get
                        .header("Authorization", format!("Bearer {}", permit.ticket))
                        .header("Connection", "close");
                }
                get.header("Accept-Encoding", "identity")
                    .header("Cache-Control", "no-store")
                    .config()
                    .timeout_global(Some(left))
                    .build()
                    .call()
                    .map_err(classify)?
            }
            Upload => {
                let size = transfer.bytes();
                let mut data = io::repeat(0).take(size);
                let response = self
                    .agent
                    .post(url)
                    .header("Accept-Encoding", "identity")
                    .header("Content-Type", "application/octet-stream")
                    .header("Content-Length", size.to_string())
                    .config()
                    .timeout_global(Some(left))
                    .build()
                    .send(SendBody::from_reader(&mut data));
                // Count application bytes passed to HTTPS even if delivery
                // fails. They are not a claim of receipt by the remote host.
                *bytes = size - data.limit();
                let response = response.map_err(classify)?;
                if data.limit() != 0 {
                    return Err("transfer_failed");
                }
                response
            }
        };
        consume(response, self.backend, transfer, bytes)?;
        let elapsed = start.elapsed();
        if elapsed > left {
            return Err("timeout");
        }
        Ok(elapsed)
    }
}

fn consume(
    response: Response<Body>,
    backend: Backend,
    transfer: Transfer,
    bytes: &mut u64,
) -> Result<(), Failure> {
    if matches!(backend, Backend::Community(_)) {
        match response.status().as_u16() {
            401 | 403 | 409 | 410 => return Err("ticket_rejected"),
            429 | 503 => return Err("node_limited"),
            200 => (),
            _ => return Err("http_error"),
        }
        let headers = response.headers();
        if transfer.direction != Download
            || headers.get_all("content-type").iter().count() != 1
            || !headers["content-type"]
                .as_bytes()
                .eq_ignore_ascii_case(b"application/octet-stream")
            || !headers.contains_key("content-length")
            || headers.contains_key("transfer-encoding")
        {
            return Err("invalid_response");
        }
    } else if response.status().as_u16() != 200 {
        return Err("http_error");
    }
    let download = transfer.direction == Download;
    // LibreSpeed empty.php can advertise PHP's default text/html even
    // though its successful response is empty. Require actual EOF. A
    // single byte of an error page, even without Content-Length, fails.
    let empty_ack = !download && backend != Backend::Cloudflare;
    let limit = if download {
        transfer.bytes()
    } else if empty_ack {
        0
    } else {
        ACK_LIMIT
    };
    let headers = response.headers();
    if headers.contains_key("cf-mitigated")
        || headers.contains_key("content-range")
        || headers
            .get_all("content-encoding")
            .iter()
            .any(|h| !h.as_bytes().eq_ignore_ascii_case(b"identity"))
        || headers.get_all("content-type").iter().any(|h| {
            let Ok(s) = h.to_str() else { return true };
            let mime = s.split(';').next().unwrap_or("").trim();
            (!empty_ack && mime.eq_ignore_ascii_case("text/html"))
                || mime.eq_ignore_ascii_case("application/xhtml+xml")
                || (download && mime.eq_ignore_ascii_case("application/json"))
        })
    {
        return Err("invalid_response");
    }
    let mut encodings = headers.get_all("transfer-encoding").iter();
    let encoding = encodings.next();
    if encodings.next().is_some()
        || encoding.is_some_and(|e| !e.as_bytes().eq_ignore_ascii_case(b"chunked"))
    {
        return Err("invalid_response");
    }
    let mut lengths = headers.get_all("content-length").iter();
    let mut length = None;
    if let Some(h) = lengths.next() {
        if encoding.is_some()
            || lengths.next().is_some()
            || !h.as_bytes().iter().all(u8::is_ascii_digit)
        {
            return Err("invalid_response");
        }
        let value = h
            .to_str()
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or("invalid_response")?;
        if value > limit || download && value != limit {
            return Err("invalid_response");
        }
        length = Some(value);
    }
    // The limited reader checks EOF after the last byte, including for a
    // chunked reply. Excess data never counts toward a completed transfer.
    let mut body = response
        .into_body()
        .into_with_config()
        .limit(limit)
        .reader();
    let mut received = 0;
    let mut buffer = [0u8; 16 * 1024];
    loop {
        let n = body
            .read(&mut buffer)
            .map_err(|err| match classify(err.into()) {
                "connection_failed" => "transfer_failed",
                code => code,
            })?;
        if n == 0 {
            break;
        }
        received += n as u64;
        if download {
            *bytes = received
        }
    }
    if length.is_some_and(|n| n != received) || download && received != limit {
        return Err("transfer_failed");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{MIB, TARGETS};

    const DOWN: Transfer = Transfer {
        index: 0,
        direction: Download,
        mib: 1,
    };
    const UP: Transfer = Transfer {
        index: 0,
        direction: Upload,
        mib: 1,
    };

    #[test]
    fn public_hosts_and_paths_are_immutable() {
        for (t, host) in TARGETS.iter().zip([
            "speed.cloudflare.com",
            "librespeed.a573.net",
            "fra.speedtest.clouvider.net",
            "la.speedtest.clouvider.net",
        ]) {
            assert_eq!(
                hostname(*t, |_| panic!("public targets ignore environment")).unwrap(),
                host
            );
        }
        for (t, k) in TARGETS[4..].iter().zip([
            "FEATHERPROBE_SPEED_CN_NORTH",
            "FEATHERPROBE_SPEED_CN_EAST",
            "FEATHERPROBE_SPEED_CN_SOUTH",
        ]) {
            let h = hostname(*t, |key| {
                assert_eq!(key, k);
                Some("node-2.speed.demo.org".to_owned())
            });
            assert_eq!(h.unwrap(), "node-2.speed.demo.org");
            assert_eq!(hostname(*t, |_| None), Err("unavailable"));
            assert_eq!(
                hostname(*t, |_| Some("https://speed.demo.org".into())),
                Err("unavailable")
            );
        }
        assert_eq!(path(Backend::Cloudflare, DOWN), "/__down?bytes=1048576");
        assert_eq!(path(Backend::Cloudflare, UP), "/__up");
        for t in &TARGETS[1..7] {
            assert_eq!(
                path(
                    t.backend,
                    Transfer {
                        index: 0,
                        direction: Download,
                        mib: 8
                    }
                ),
                "/backend/garbage.php?ckSize=8"
            );
            assert_eq!(path(t.backend, UP), "/backend/empty.php");
        }
    }

    #[test]
    fn domestic_host_grammar_is_strict() {
        for ok in [
            "speed.demo.org",
            "cn-2.demo.cn",
            "1.speed-lab.net",
            "host123.co.uk",
        ] {
            assert!(operator_host(ok));
        }
        for bad in [
            "",
            "single",
            "127.0.0.1",
            "127.0.0.1:443",
            "[::1]",
            "::ffff:127.0.0.1",
            "192.168.1.2",
            "router.home.arpa",
            "home.arpa",
            "s.local",
            "s.localhost",
            "s.test",
            "s.example",
            "s.invalid",
            "s.internal",
            "s.onion",
            "a.a",
            "a.1a",
            "a.0x01",
            "a.11",
            "a.COM",
            " A.test.cn",
            "Host.cn",
            "a..b.cn",
            "-host.cn",
            "host-.cn",
            "a.-cn",
            "a.cn.",
            "a.cn ",
            "a.cn\n",
            "a.cn:443",
            "a.cn/",
            "a.cn?t=1",
            "a.cn#h",
            "a.cn@user",
            "https://a.cn",
            "a%2ecn",
            "a_b.cn",
            "测速.cn",
        ] {
            assert!(!operator_host(bad), "{bad:?}");
        }
        assert!(!operator_host(&format!("{}.cn", "a".repeat(64))));
        let h = format!("{}cn", format!("{}.", "a".repeat(62)).repeat(4));
        assert!(h.len() > 253 && !operator_host(&h));
    }

    #[test]
    fn dns_filtered_by_family_fails_closed_on_mixed_or_private_answers() {
        for addr in [
            "0.0.0.0",
            "10.0.1.1",
            "172.16.0.1",
            "192.168.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "224.0.0.1",
            "192.0.2.1",
            "198.18.10.1",
            "203.0.113.2",
            "255.255.255.255",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "ff01::1",
            "::ffff:127.0.0.1",
            "2001:db8::1",
            "2002::1",
            "3fff::1",
        ] {
            assert!(!public(addr.parse().unwrap()), "{addr}");
        }
        let a = "1.1.1.1:443".parse().unwrap();
        let aaaa = "[2606:4700:4700::1111]:443".parse().unwrap();
        let local = "127.0.0.1:443".parse().unwrap();
        assert_eq!(select_port(443, [aaaa, a].into_iter(), "auto"), Ok(aaaa));
        assert_eq!(select_port(443, [aaaa, a].into_iter(), "4"), Ok(a));
        assert_eq!(select_port(443, [a, aaaa].into_iter(), "6"), Ok(aaaa));
        assert_eq!(select_port(443, [a].into_iter(), "6"), Err("dns_failed"));
        assert_eq!(
            select_port(443, [a, local].into_iter(), "auto"),
            Err("no_public_address")
        );
        assert_eq!(
            select_port(443, [local, a].into_iter(), "4"),
            Err("no_public_address")
        );
        assert_eq!(
            select_port(443, ["1.1.1.1:80".parse().unwrap()].into_iter(), "4"),
            Err("no_public_address")
        );
    }

    #[test]
    fn pinned_client_never_follows_a_redirect_or_uses_a_proxy() {
        let addr = "1.1.1.1:443".parse().unwrap();
        let host = "speed.cloudflare.com";
        let agent = client(host, addr);
        let config = agent.config();
        assert!(config.https_only() && config.proxy().is_none());
        assert_eq!(config.max_redirects(), 0);
        let resolve = |url: &str, address| {
            Pinned {
                authority: host.to_owned(),
                address,
            }
            .resolve(&url.parse().unwrap(), config, NextTimeout::default())
        };
        let valid = "https://speed.cloudflare.com/__up";
        assert_eq!(resolve(valid, addr).unwrap()[0], addr);
        assert!(resolve(valid, "127.0.0.1:443".parse().unwrap()).is_err());
        assert!(resolve(valid, "1.1.1.1:80".parse().unwrap()).is_err());
        for url in [
            "http://speed.cloudflare.com/__up",
            "https://x@speed.cloudflare.com/__up",
            "https://speed.cloudflare.com:8443/",
            "https://speed.cloudflare.com.other.org/",
        ] {
            assert!(resolve(url, addr).is_err(), "{url}");
        }
    }

    fn payload(n: u64) -> Body {
        Body::builder().reader(io::repeat(1).take(n))
    }

    #[test]
    fn full_short_and_overlong_streams_account_only_for_test_payload() {
        for (size, result) in [
            (MIB, Ok(())),
            (MIB - 1, Err("transfer_failed")),
            (3, Err("transfer_failed")),
            (MIB + 1, Err("invalid_response")),
        ] {
            let response = Response::builder()
                .header("Transfer-Encoding", "chunked")
                .body(payload(size))
                .unwrap();
            let mut bytes = 0;
            assert_eq!(
                consume(response, Backend::Cloudflare, DOWN, &mut bytes),
                result
            );
            assert_eq!(bytes, size.min(MIB));
        }
        let mut bytes = 0;
        let response = Response::builder()
            .header("Content-Length", MIB.to_string())
            .body(payload(MIB))
            .unwrap();
        assert_eq!(
            consume(response, Backend::Cloudflare, DOWN, &mut bytes),
            Ok(())
        );
        assert_eq!(bytes, MIB);
        for size in [0, 42, ACK_LIMIT, ACK_LIMIT + 1] {
            let response = Response::new(payload(size));
            assert_eq!(
                consume(response, Backend::Cloudflare, UP, &mut bytes).is_ok(),
                size <= ACK_LIMIT
            );
            assert_eq!(bytes, MIB);
        }
    }

    #[test]
    fn untrusted_metadata_http_errors_and_challenges_never_create_samples() {
        for code in [
            201, 204, 206, 301, 302, 307, 308, 400, 403, 404, 429, 500, 503,
        ] {
            let response = Response::builder().status(code).body(payload(MIB)).unwrap();
            let mut bytes = 0;
            assert_eq!(
                consume(response, Backend::Cloudflare, DOWN, &mut bytes),
                Err("http_error")
            );
            assert_eq!(bytes, 0);
        }
        for (k, v) in [
            ("Content-Encoding", "gzip"),
            ("content-type", "text/html; charset=utf-8"),
            ("content-type", "application/json"),
            ("cf-mitigated", "challenge"),
            ("content-length", "oops"),
            ("content-length", "+1048576"),
            ("content-length", "1048577"),
            ("content-length", "22"),
            ("content-range", "bytes 0-1/2"),
            ("transfer-encoding", "gzip"),
        ] {
            let response = Response::builder().header(k, v).body(payload(MIB)).unwrap();
            let mut bytes = 0;
            assert_eq!(
                consume(response, Backend::Cloudflare, DOWN, &mut bytes),
                Err("invalid_response"),
                "{k} {v}"
            );
            assert_eq!(bytes, 0);
        }
        for (k, v) in [
            ("content-length", "1048576"),
            ("transfer-encoding", "chunked"),
        ] {
            let r = Response::builder()
                .header("content-length", "1048576")
                .header(k, v)
                .body(payload(MIB))
                .unwrap();
            assert_eq!(
                consume(r, Backend::Cloudflare, DOWN, &mut 0),
                Err("invalid_response")
            );
        }
    }

    #[test]
    fn librespeed_requires_empty_upload_reply_regardless_of_default_php_content_type() {
        for backend in [TARGETS[1].backend, TARGETS[4].backend] {
            let mut bytes = MIB;
            for mime in [
                "text/html;charset=UTF-8",
                "text/plain",
                "application/octet-stream",
            ] {
                for chunked in [false, true] {
                    let builder = Response::builder().header("content-type", mime);
                    let response = if chunked {
                        builder.header("transfer-encoding", "chunked")
                    } else {
                        builder.header("content-length", "0")
                    };
                    assert_eq!(
                        consume(response.body(payload(0)).unwrap(), backend, UP, &mut bytes),
                        Ok(())
                    );
                }
            }
            for body in ["x", "<html>Login</html>", r#"{"error":"denied"}"#] {
                for mime in ["text/html;charset=UTF-8", "application/json", "text/plain"] {
                    let r = Response::builder()
                        .header("content-type", mime)
                        .body(Body::builder().data(body))
                        .unwrap();
                    assert_eq!(consume(r, backend, UP, &mut bytes), Err("invalid_response"));
                }
            }
            let redirect = Response::builder().status(302).body(payload(0)).unwrap();
            assert_eq!(
                consume(redirect, backend, UP, &mut bytes),
                Err("http_error")
            );
            let oversized = Response::builder()
                .header("Content-Length", "1")
                .body(payload(1))
                .unwrap();
            assert_eq!(
                consume(oversized, backend, UP, &mut bytes),
                Err("invalid_response")
            );
            assert_eq!(bytes, MIB);
        }
        let mut total = MIB;
        let cf = Response::builder()
            .header("content-type", "text/html")
            .body(payload(0))
            .unwrap();
        assert_eq!(
            consume(cf, Backend::Cloudflare, UP, &mut total),
            Err("invalid_response")
        );
    }
    #[test]
    fn community_resolver_pins_exact_authority_port_and_public_address() {
        let address = "1.1.1.1:23015".parse().unwrap();
        let authority = "hk01.speed.featherprobe.com:23015";
        let agent = client(authority, address);
        let resolve = |url: &str, address| {
            Pinned {
                authority: authority.to_owned(),
                address,
            }
            .resolve(
                &url.parse().unwrap(),
                agent.config(),
                NextTimeout::default(),
            )
        };
        let valid = "https://hk01.speed.featherprobe.com:23015/v1/download/0";
        assert_eq!(resolve(valid, address).unwrap()[0], address);
        for url in [
            "https://hk01.speed.featherprobe.com/",
            "https://hk02.speed.featherprobe.com:23015/",
            "https://hk01.speed.featherprobe.com:23016/",
            "http://hk01.speed.featherprobe.com:23015/",
            "https://x@hk01.speed.featherprobe.com:23015/",
        ] {
            assert!(resolve(url, address).is_err());
        }
        assert!(resolve(valid, "1.1.1.1:443".parse().unwrap()).is_err());
        let local = "127.0.0.1:23015".parse().unwrap();
        assert!(resolve(valid, local).is_err());
        assert_eq!(
            select_port(23015, [address, local].into_iter(), "4"),
            Err("no_public_address")
        );
        assert_eq!(
            select_port(80, ["1.1.1.1:80".parse().unwrap()].into_iter(), "4"),
            Err("no_public_address")
        );
    }

    #[test]
    fn community_requires_bounded_uncompressed_downloads_and_maps_node_errors() {
        let backend = Backend::Community("hk");
        assert_eq!(path(backend, DOWN), "/v1/download/0");
        assert_eq!(
            path(backend, Transfer { index: 12, ..DOWN }),
            "/v1/download/12"
        );
        for (status, reason) in [
            (401, "ticket_rejected"),
            (403, "ticket_rejected"),
            (409, "ticket_rejected"),
            (410, "ticket_rejected"),
            (429, "node_limited"),
            (503, "node_limited"),
            (302, "http_error"),
        ] {
            let response = Response::builder()
                .status(status)
                .body(payload(MIB))
                .unwrap();
            let mut count = 0;
            assert_eq!(consume(response, backend, DOWN, &mut count), Err(reason));
            assert_eq!(count, 0);
        }
        let builder = || Response::builder().header("Content-Type", "application/octet-stream");
        let complete = || builder().header("Content-Length", MIB.to_string());
        for bad in [
            Response::builder().header("Content-Length", MIB.to_string()),
            builder(),
            builder().header("Content-Length", "123"),
            complete().header("Content-Type", "application/octet-stream"),
            complete().header("Transfer-Encoding", "chunked"),
            complete().header("Content-Encoding", "gzip"),
            complete().header("Content-Range", "bytes 0-1/2"),
        ] {
            let mut count = 0;
            assert_eq!(
                consume(bad.body(payload(MIB)).unwrap(), backend, DOWN, &mut count),
                Err("invalid_response")
            );
            assert_eq!(count, 0);
        }
        for (size, expected) in [(MIB, Ok(())), (MIB - 1, Err("transfer_failed"))] {
            let mut count = 0;
            assert_eq!(
                consume(
                    complete().body(payload(size)).unwrap(),
                    backend,
                    DOWN,
                    &mut count
                ),
                expected
            );
            assert_eq!(count, size);
        }
    }
}
