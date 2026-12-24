//! Resolve each fixed name on this thread and pin the selected address.
use crate::CheckResult;
use std::io::{self, Read};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::sync::Arc;
use std::time::{Duration, Instant};
use ureq::http::Uri;
use ureq::unversioned::resolver::{ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use ureq::{Agent, Error};

pub(super) fn public(ip: IpAddr) -> bool {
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
    port: u16,
    family: &str,
) -> CheckResult<SocketAddr> {
    let mut selected = None;
    for addr in addresses.filter(|a| match family {
        "4" => a.is_ipv4(),
        "6" => a.is_ipv6(),
        _ => false,
    }) {
        if addr.port() != port || !public(addr.ip()) {
            return Err("no_public_address");
        }
        selected.get_or_insert(addr);
    }
    selected.ok_or("dns_failed")
}

pub(super) fn resolve(
    host: &str,
    port: u16,
    family: &str,
    deadline: Instant,
) -> CheckResult<SocketAddr> {
    if Instant::now() >= deadline {
        return Err("deadline");
    }
    let addresses = (host, port).to_socket_addrs();
    if Instant::now() >= deadline {
        return Err("deadline");
    }
    select(addresses.map_err(|_| "dns_failed")?, port, family)
}

#[derive(Debug)]
struct Pinned {
    host: String,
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
            || uri.authority().map(|a| a.as_str()) != Some(self.host.as_str())
            || self.address.port() != 443
            || !public(self.address.ip())
        {
            return Err(Error::HostNotFound);
        }
        let mut result = self.empty();
        result.push(self.address);
        Ok(result)
    }
}

fn client(host: &str, address: SocketAddr) -> Agent {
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
        .user_agent(concat!("FeatherProbe-NetDiag/", env!("CARGO_PKG_VERSION")))
        .build();
    Agent::with_parts(
        config,
        DefaultConnector::default(),
        Pinned {
            host: host.to_owned(),
            address,
        },
    )
}

fn classify(error: Error) -> &'static str {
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
        Error::BodyExceedsLimit(_) => "response_limit",
        _ => "connection_failed",
    }
}

fn read_limited(mut input: impl Read, limit: usize) -> CheckResult<Vec<u8>> {
    let mut data = Vec::with_capacity(limit);
    let mut buf = [0u8; 16384];
    loop {
        let n = input.read(&mut buf).map_err(|e| classify(e.into()))?;
        if n == 0 {
            break;
        }
        if data.len() + n > limit {
            return Err("response_limit");
        }
        data.extend_from_slice(&buf[..n]);
    }
    Ok(data)
}

pub(super) fn get(
    host: &'static str,
    path: &str,
    family: &str,
    limit: usize,
    deadline: Instant,
) -> CheckResult<Vec<u8>> {
    let edge = resolve(host, 443, family, deadline)?;
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("deadline");
    }
    let response = client(host, edge)
        .get(format!("https://{host}{path}"))
        .header("Accept", "application/json")
        .config()
        .timeout_global(Some(remaining.min(Duration::from_secs(9))))
        .build()
        .call()
        .map_err(classify)?;
    match response.status().as_u16() {
        200 => {}
        429 => return Err("rate_limited"),
        _ => return Err("http_error"),
    }
    if response.headers().contains_key("cf-mitigated") {
        return Err("invalid_response");
    }
    if response
        .body()
        .content_length()
        .is_some_and(|n| n > limit as u64)
    {
        return Err("response_limit");
    }
    let data = read_limited(
        response
            .into_body()
            .into_with_config()
            .limit(limit as u64)
            .reader(),
        limit,
    )?;
    if Instant::now() >= deadline {
        return Err("deadline");
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_addresses_only_and_no_mixed_answers() {
        for s in [
            "127.0.0.1",
            "10.0.0.1",
            "192.168.1.1",
            "172.16.0.2",
            "100.64.0.1",
            "169.254.169.254",
            "192.0.2.1",
            "198.18.0.1",
            "203.0.113.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:1.1.1.1",
            "fe80::1",
            "fc00::1",
            "ff02::1",
            "2001:db8::1",
            "2002::1",
            "3fff::1",
        ] {
            assert!(!public(s.parse().unwrap()), "{s}");
        }
        let v4 = "1.1.1.1:3478".parse().unwrap();
        let v6 = "[2606:4700:4700::1111]:3478".parse().unwrap();
        let private = "127.0.0.1:3478".parse().unwrap();
        assert_eq!(select([v6, v4].into_iter(), 3478, "4"), Ok(v4));
        assert_eq!(select([v4, v6].into_iter(), 3478, "6"), Ok(v6));
        assert_eq!(select([v4].into_iter(), 3478, "6"), Err("dns_failed"));
        assert_eq!(
            select([v4, private].into_iter(), 3478, "4"),
            Err("no_public_address")
        );
        assert_eq!(
            select([v4].into_iter(), 19302, "4"),
            Err("no_public_address")
        );
    }

    #[test]
    fn pinning_and_body_limit_are_enforced_offline() {
        let edge = "1.1.1.1:443".parse().unwrap();
        let host = "stat.ripe.net";
        let c = client(host, edge);
        let config = c.config();
        assert!(config.https_only() && config.proxy().is_none());
        assert_eq!(config.max_redirects(), 0);
        let pinned = Pinned {
            host: host.into(),
            address: edge,
        };
        let test =
            |url: &str| pinned.resolve(&url.parse().unwrap(), config, NextTimeout::default());
        assert_eq!(test("https://stat.ripe.net/").unwrap()[0], edge);
        for url in [
            "http://stat.ripe.net/",
            "https://stat.ripe.net:8080/",
            "https://user@stat.ripe.net/",
            "https://stat.ripe.net.other/",
        ] {
            assert!(test(url).is_err());
        }
        assert_eq!(read_limited(&b"abc"[..], 3), Ok(b"abc".to_vec()));
        assert_eq!(read_limited(&b"abcd"[..], 3), Err("response_limit"));
    }
}
