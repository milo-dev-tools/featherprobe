use super::{Failure, Transfer};
use std::io::{self, Read};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, Instant};
use ureq::http::{Response, Uri};
use ureq::unversioned::resolver::{ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use ureq::{Agent, Body, Error, SendBody};

const HOST: &str = "speed.cloudflare.com";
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

fn select(
    addresses: impl Iterator<Item = SocketAddr>,
    family: &str,
) -> Result<SocketAddr, Failure> {
    let mut error = "dns_failed";
    for address in addresses {
        if (family == "4" && !address.is_ipv4()) || (family == "6" && !address.is_ipv6()) {
            continue;
        }
        if public(address.ip()) {
            return Ok(address);
        }
        error = "no_public_address";
    }
    Err(error)
}

pub(super) fn resolve(family: &str) -> Result<SocketAddr, Failure> {
    // ureq's timed default resolver spawns a thread, which the benchmark
    // sandbox denies. Resolve once on this thread, preserving system order.
    let addresses = (HOST, 443).to_socket_addrs().map_err(|_| "dns_failed")?;
    select(addresses, family)
}

#[derive(Debug)]
struct Pinned(SocketAddr);

impl Resolver for Pinned {
    fn resolve(
        &self,
        uri: &Uri,
        _: &ureq::config::Config,
        _: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, Error> {
        if uri.scheme_str() != Some("https")
            || uri.authority().map(|a| a.as_str()) != Some(HOST)
            || self.0.port() != 443
            || !public(self.0.ip())
        {
            return Err(Error::HostNotFound);
        }
        let mut result = self.empty();
        result.push(self.0);
        Ok(result)
    }
}

pub(super) fn client(address: SocketAddr) -> Agent {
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
        .http_status_as_error(false)
        .max_response_header_size(16 * 1024)
        .timeout_connect(Some(Duration::from_secs(5)))
        .timeout_per_read(Some(Duration::from_secs(5)))
        .timeout_per_write(Some(Duration::from_secs(5)))
        .user_agent(concat!("FeatherProbe-Benchmark/", env!("CARGO_PKG_VERSION")))
        .build();
    Agent::with_parts(config, DefaultConnector::default(), Pinned(address))
}

fn classify(error: Error) -> Failure {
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
        Error::HostNotFound => "dns_failed",
        Error::TooManyRedirects | Error::RedirectFailed => "redirect",
        Error::Protocol(_) | Error::LargeResponseHeader(_, _) => "invalid_response",
        Error::BodyExceedsLimit(_) => "body_length",
        _ => "connection_failed",
    }
}

pub(super) fn request(
    client: &Agent,
    transfer: Transfer,
    deadline: Instant,
    bytes: &mut u64,
) -> Result<Duration, Failure> {
    let start = Instant::now();
    let left = deadline.checked_duration_since(start).ok_or("timeout")?;
    let response = match transfer {
        Transfer::Download(size) => client
            .get(format!("https://{HOST}/__down?bytes={size}"))
            .header("Accept-Encoding", "identity")
            .header("Cache-Control", "no-store")
            .config()
            .timeout_global(Some(left))
            .build()
            .call()
            .map_err(classify)?,
        Transfer::Upload(size) => {
            let mut body = io::repeat(0).take(size);
            let response = client
                .post(format!("https://{HOST}/__up"))
                .header("Accept-Encoding", "identity")
                .header("Content-Type", "application/octet-stream")
                .header("Content-Length", size.to_string())
                .config()
                .timeout_global(Some(left))
                .build()
                .send(SendBody::from_reader(&mut body));
            // Count payload passed into the HTTP client even on interruption.
            *bytes += size - body.limit();
            let response = response.map_err(classify)?;
            if body.limit() != 0 {
                return Err("body_length");
            }
            response
        }
    };
    consume(response, transfer, bytes)?;
    let elapsed = start.elapsed();
    if elapsed > left {
        return Err("timeout");
    }
    Ok(elapsed)
}

fn consume(
    mut response: Response<Body>,
    transfer: Transfer,
    bytes: &mut u64,
) -> Result<(), Failure> {
    match response.status().as_u16() {
        200 => {}
        300..=399 => return Err("redirect"),
        429 => return Err("rate_limited"),
        _ => return Err("http_error"),
    }
    let headers = response.headers();
    if headers.contains_key("cf-mitigated")
        || headers
            .get_all("content-encoding")
            .iter()
            .any(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
        || headers.get("content-type").is_some_and(|v| {
            v.as_bytes()
                .get(..9)
                .is_some_and(|t| t.eq_ignore_ascii_case(b"text/html"))
        })
    {
        return Err("invalid_response");
    }
    let (limit, download) = match transfer {
        Transfer::Download(size) => (size, true),
        Transfer::Upload(_) => (ACK_LIMIT, false),
    };
    let mut lengths = headers.get_all("content-length").iter();
    let length = if let Some(value) = lengths.next() {
        if lengths.next().is_some() || headers.contains_key("transfer-encoding") {
            return Err("invalid_response");
        }
        let n = value
            .to_str()
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or("invalid_response")?;
        if n > limit || (download && n != limit) {
            return Err("body_length");
        }
        Some(n)
    } else {
        None
    };
    let mut reader = response.body_mut().as_reader().take(limit + 1);
    let mut buffer = [0; 16 * 1024];
    let mut received = 0;
    loop {
        let n = reader
            .read(&mut buffer)
            .map_err(|e| match classify(e.into()) {
                "connection_failed" => "stream_failed",
                reason => reason,
            })?;
        if n == 0 {
            break;
        }
        received += n as u64;
        if received > limit {
            return Err("body_length");
        }
        if download {
            *bytes += n as u64;
        }
    }
    if length.is_some_and(|n| n != received) || (download && received != limit) {
        return Err("body_length");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolver_limits_family_and_discards_non_public_targets() {
        for address in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.0.8",
            "100.64.0.1",
            "192.0.2.1",
            "198.18.1.1",
            "169.254.169.254",
            "224.1.1.1",
            "255.255.255.255",
            "::",
            "::1",
            "fc00::1",
            "ff02::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "2001:db8::1",
            "2002::1",
        ] {
            assert!(!public(address.parse().unwrap()), "{address}");
        }
        let private = "127.0.0.1:443".parse().unwrap();
        let v4 = "1.1.1.1:443".parse().unwrap();
        let v6 = "[2606:4700:4700::1111]:443".parse().unwrap();
        let candidates = [private, v6, v4];
        assert_eq!(select(candidates.into_iter(), "auto"), Ok(v6));
        assert_eq!(select(candidates.into_iter(), "4"), Ok(v4));
        assert_eq!(select(candidates.into_iter(), "6"), Ok(v6));
        assert_eq!(select([private].into_iter(), "4"), Err("no_public_address"));
        assert_eq!(select([v4].into_iter(), "6"), Err("dns_failed"));
    }

    #[test]
    fn fixed_origin_no_proxy_redirects_or_dns_rebinding() {
        let edge = "1.1.1.1:443".parse().unwrap();
        let agent = client(edge);
        let config = agent.config();
        assert!(config.https_only());
        assert!(config.proxy().is_none());
        assert_eq!(config.max_redirects(), 0);
        let resolve =
            |url: &str| Pinned(edge).resolve(&url.parse().unwrap(), config, NextTimeout::default());
        assert_eq!(
            resolve("https://speed.cloudflare.com/__up").unwrap()[0],
            edge
        );
        for url in [
            "http://speed.cloudflare.com/__up",
            "https://user@speed.cloudflare.com/__up",
            "https://speed.cloudflare.com:444/__up",
            "https://speed.cloudflare.com.example/__up",
        ] {
            assert!(resolve(url).is_err());
        }
    }

    #[test]
    fn status_encoding_challenges_and_length_errors_cannot_create_speed_samples() {
        use Transfer::Download;
        let body = || Body::builder().data("abc");
        for (status, reason) in [
            (301, "redirect"),
            (403, "http_error"),
            (429, "rate_limited"),
            (503, "http_error"),
        ] {
            let r = Response::builder().status(status).body(body()).unwrap();
            assert_eq!(consume(r, Download(3), &mut 0), Err(reason));
        }
        for (name, value, reason) in [
            ("content-encoding", "gzip", "invalid_response"),
            ("cf-mitigated", "challenge", "invalid_response"),
            (
                "content-type",
                "text/html; charset=utf-8",
                "invalid_response",
            ),
            ("content-length", "abc", "invalid_response"),
            ("content-length", "2", "body_length"),
        ] {
            let r = Response::builder()
                .header(name, value)
                .body(body())
                .unwrap();
            assert_eq!(consume(r, Download(3), &mut 0), Err(reason));
        }
        for n in [0, 2, 4] {
            assert_eq!(
                consume(Response::new(body()), Download(n), &mut 0),
                Err("body_length")
            );
        }
        let mut bytes = 0;
        assert_eq!(
            consume(Response::new(body()), Download(3), &mut bytes),
            Ok(())
        );
        assert_eq!(bytes, 3);
        assert_eq!(
            consume(Response::new(body()), Transfer::Upload(5), &mut bytes),
            Ok(())
        );
        assert_eq!(bytes, 3);
        let oversized_ack = Body::builder().reader(io::repeat(0));
        assert_eq!(
            consume(
                Response::new(oversized_ack),
                Transfer::Upload(5),
                &mut bytes
            ),
            Err("body_length")
        );
    }
}
