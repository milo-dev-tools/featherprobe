//! Only the local public egress is checked. Both address families use the
//! same four providers plus IPinfo metadata. No target or token is accepted.
mod source;

use serde_json::Value;
use source::{Reason, Row, Source};
use std::env;
use std::io::{self, Read};
use std::net::IpAddr;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use ureq::config::IpFamily;
use ureq::unversioned::{
    resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver},
    transport::{DefaultConnector, NextTimeout},
};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_BODY: u64 = 64 * 1024;
const REQ_TIMEOUT: Duration = Duration::from_secs(6);
const IPINFO_TIMEOUT: Duration = Duration::from_secs(3);
const IPINFO_V4: &str = "https://ipinfo.io/json";
const IPINFO_V6: &str = "https://v6.ipinfo.io/json";
// Keep all twelve possible requests inside the same wall-clock budget.
const BUDGET: Duration = Duration::from_secs(54);
const SCOREIP: &str = "https://www.scoreip.net/api/score";
const LOOKUPS: [(Source, &str); 3] = [
    (Source::Ip99, "https://ip99.com/v1/ip/"),
    (Source::FFraud, "https://api.ffraud.com/public/ip/"),
    (Source::Ipto, "https://ipto.to/v1/ip/"),
];

fn read_json(body: impl Read) -> Result<Value, Reason> {
    let mut bytes = Vec::new();
    body.take(MAX_BODY + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| {
            if matches!(
                e.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
            ) {
                Reason::Timeout
            } else {
                Reason::InvalidResponse
            }
        })?;
    if bytes.len() as u64 > MAX_BODY {
        return Err(Reason::InvalidResponse);
    }
    serde_json::from_slice(&bytes).map_err(|_| Reason::InvalidResponse)
}

// As in the Agent installer, categorize getaddrinfo failures before ureq
// combines them with socket errors. Address selection and timeouts are unchanged.
#[derive(Debug)]
struct EgressResolver;

impl Resolver for EgressResolver {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        match DefaultResolver::default().resolve(uri, config, timeout) {
            Err(ureq::Error::Io(e)) if e.kind() != io::ErrorKind::TimedOut => {
                Err(ureq::Error::HostNotFound)
            }
            result => result,
        }
    }
}

fn fetch_json(url: &str, v6: bool, timeout: Duration) -> Result<Value, Reason> {
    let config = ureq::Agent::config_builder()
        .ip_family(if v6 {
            IpFamily::Ipv6Only
        } else {
            IpFamily::Ipv4Only
        })
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .http_status_as_error(false)
        .user_agent(concat!(
            "FeatherProbe-IPQuality/",
            env!("CARGO_PKG_VERSION")
        ))
        .build();
    let client = ureq::Agent::with_parts(config, DefaultConnector::default(), EgressResolver);
    let mut resp = client
        .get(url)
        .header("Accept", "application/json")
        .config()
        .timeout_global(Some(timeout))
        .build()
        .call()
        .map_err(|e| match e {
            ureq::Error::Timeout(_) => Reason::Timeout,
            ureq::Error::Io(e) if e.kind() == io::ErrorKind::TimedOut => Reason::Timeout,
            ureq::Error::Io(e) if e.get_ref().is_some_and(|x| x.is::<rustls::Error>()) => {
                Reason::Tls
            }
            ureq::Error::HostNotFound => Reason::Dns,
            ureq::Error::Rustls(_) | ureq::Error::Tls(_) => Reason::Tls,
            _ => Reason::Connect,
        })?;
    match resp.status().as_u16() {
        200 => (),
        429 => return Err(Reason::RateLimited),
        _ => return Err(Reason::Http),
    }
    if resp
        .headers()
        .get("X-Pulse-Degraded")
        .is_some_and(|v| v == "1")
    {
        return Err(Reason::InvalidResponse);
    }
    read_json(resp.body_mut().as_reader())
}

// Use the same conservative global-unicast policy as the fixed TCP probes.
// Never forward a private, mapped, documentation or wrong-family address.
fn egress(v: &Value, v6: bool) -> Result<IpAddr, Reason> {
    let ip = source::address(v)?;
    if ip.is_ipv6() != v6 {
        return Err(Reason::AddressMismatch);
    }
    let public = match ip {
        IpAddr::V4(v) => {
            !v.is_private()
                && !v.is_documentation()
                && !v.is_link_local()
                && !v.is_loopback()
                && !matches!(
                    v.octets(),
                    [0 | 224..=255, ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                        | [198, 18..=19, ..]
                )
        }
        IpAddr::V6(v) => {
            matches!(v.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    v.segments(),
                    [0x2001, 0..=0x01ff | 0x0db8, ..] | [0x2002, ..] | [0x3fff, 0..=0x0fff, ..]
                )
        }
    };
    public.then_some(ip).ok_or(Reason::InvalidResponse)
}

fn build_report(
    deadline: Instant,
    mut fetch: impl FnMut(&str, bool, Duration) -> Result<Value, Reason>,
) -> Vec<Row> {
    let mut rows = Vec::with_capacity(12);
    let mut info_rows = Vec::with_capacity(2);
    for v6 in [false, true] {
        let mut request = |url: &str, cap: Duration| {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining < Duration::from_millis(50) {
                return Err(Reason::Deadline);
            }
            fetch(url, v6, remaining.min(cap))
        };
        let identify = |v: Value| Ok((egress(&v, v6)?, v));
        let primary = request(SCOREIP, REQ_TIMEOUT).and_then(identify);
        let info_url = if v6 { IPINFO_V6 } else { IPINFO_V4 };
        let info = request(info_url, IPINFO_TIMEOUT).and_then(identify);

        // Retain ScoreIP's choice when the two egress routes differ. Never
        // associate metadata with a different IP or re-query by IP address.
        let ip = primary
            .as_ref()
            .or(info.as_ref())
            .map(|(ip, _)| *ip)
            .or_else(|_| {
                let fallback = if v6 {
                    "https://api6.ipify.org?format=json"
                } else {
                    "https://api.ipify.org?format=json"
                };
                request(fallback, REQ_TIMEOUT).and_then(|v| egress(&v, v6))
            });
        rows.push(Row::egress(v6, ip));
        rows.push(match primary {
            Ok((ip, v)) => Source::ScoreIp.parse(&v, ip),
            Err(reason) => Row::unavailable(Source::ScoreIp.kind(v6), reason),
        });
        info_rows.push(Row::ipinfo(
            v6,
            info.and_then(|(seen, v)| {
                if ip == Ok(seen) {
                    Ok(v)
                } else {
                    Err(Reason::AddressMismatch)
                }
            }),
        ));
        for (source, prefix) in LOOKUPS {
            let row = ip
                .map_err(|_| Reason::NoEgress)
                .and_then(|ip| {
                    request(&format!("{prefix}{ip}"), REQ_TIMEOUT).map(|v| source.parse(&v, ip))
                })
                .unwrap_or_else(|reason| Row::unavailable(source.kind(v6), reason));
            rows.push(row);
        }
    }
    // The four-source comparison keeps its original ten positions.
    rows.extend(info_rows);
    rows
}

const HELP: &str = "用法
  featherprobe-ipquality --json     输出 JSON 报告（无参数，不接受 IP 输入）
  featherprobe-ipquality --version  输出版本
  featherprobe-ipquality --help     输出本帮助

按 IPv4 和 IPv6 分别查询 ScoreIP、IP99、FFraud、ipto。免费 IPinfo 只查本机归属，
无需令牌，仅保留国家代码、ASN 和机构。出口地址依次使用 ScoreIP、IPinfo、ipify。
查询会向服务发送本机公网 IP，分数各自展示。unknown 表示没有明确证据。
";

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["--version"] => {
            println!("{ID} {VERSION}");
            ExitCode::SUCCESS
        }
        ["--help"] => {
            println!("{ID} {VERSION} — 本机出口 IP 质量\n\n{HELP}");
            ExitCode::SUCCESS
        }
        ["--json"] => {
            // The reviewed static musl build enables the ring provider only.
            #[allow(deprecated)]
            let _ = rustls::crypto::ring::default_provider().install_default();
            let start = Instant::now();
            let checked = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let results = build_report(start + BUDGET, fetch_json);
            let report = serde_json::json!({
                "schema_version": 1,
                "plugin": ID,
                "version": VERSION,
                "checked_at_ms": checked,
                "duration_ms": start.elapsed().as_millis() as u64,
                "results": results,
            });
            println!("{report}");
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("参数错误，只接受 --json / --version / --help，不接受 IP 输入");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests;
