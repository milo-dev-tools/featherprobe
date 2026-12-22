use super::{rules, Service};
use serde::Serialize;
use std::io::Read;
use std::time::{Duration, Instant};
use ureq::config::IpFamily;
use ureq::http::Uri;

// Cap decompressed bytes, not the server-provided Content-Length.
// Netflix embeds the request country late in the title page.
fn body_limit(service: &str) -> u64 {
    match service {
        "netflix" => 3 * 1024 * 1024,
        "youtube_premium" => 1024 * 1024,
        _ => 512 * 1024,
    }
}

#[derive(Serialize)]
pub struct ResultRow {
    service: &'static str,
    ip_version: u8,
    #[serde(flatten)]
    finding: rules::Finding,
    http_status: Option<u16>,
    elapsed_ms: u128,
    truncated: bool,
}

fn failure(err: ureq::Error) -> rules::Finding {
    let reason = match err {
        ureq::Error::Timeout(_) => "timeout",
        ureq::Error::HostNotFound => "no_address",
        ureq::Error::Rustls(_) | ureq::Error::Tls(_) => "tls_error",
        ureq::Error::Io(e) if e.kind() == std::io::ErrorKind::TimedOut => "timeout",
        _ => "connection_failed",
    };
    rules::Finding::network(reason)
}

// Never follow redirects to third-party hosts or to an arbitrary port.
fn same_host(base: &Uri, location: &str) -> Option<Uri> {
    if location.is_empty() || location.starts_with("//") || location.contains('\\') {
        return None;
    }
    let dest: Uri = if location.starts_with('/') {
        format!("https://{}{location}", base.authority()?)
            .parse()
            .ok()?
    } else {
        location.parse().ok()?
    };
    (dest.scheme_str() == Some("https") && dest.authority() == base.authority()).then_some(dest)
}

pub fn check((service, url): Service, ip_version: u8, timeout: Duration) -> ResultRow {
    let start = Instant::now();
    let limit = body_limit(service);
    let mut row = ResultRow {
        service,
        ip_version,
        finding: rules::Finding::network("timeout"),
        http_status: None,
        elapsed_ms: 0,
        truncated: false,
    };
    let mut uri = url.parse::<Uri>().expect("fixed URL");
    let client: ureq::Agent = ureq::Agent::config_builder()
        .ip_family(if ip_version == 4 {
            IpFamily::Ipv4Only
        } else {
            IpFamily::Ipv6Only
        })
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .http_status_as_error(false)
        .user_agent(concat!("NodePulse-Media/", env!("CARGO_PKG_VERSION")))
        .build()
        .into();
    for hop in 0..=3 {
        let Some(left) = timeout.checked_sub(start.elapsed()) else {
            break;
        };
        let request = client
            .get(uri.clone())
            .header("Accept", "text/html,application/json")
            .config()
            .timeout_global(Some(left))
            .build();
        let mut response = match request.call() {
            Ok(r) => r,
            Err(e) => {
                row.finding = failure(e);
                break;
            }
        };
        let code = response.status().as_u16();
        row.http_status = Some(code);
        let header = |name: &str| {
            response
                .headers()
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
        };
        if header("cf-mitigated").eq_ignore_ascii_case("challenge") {
            row.finding = rules::Finding::unknown("challenge");
            break;
        }
        if response.status().is_redirection() {
            let location = header("location");
            if let Some(dest) = same_host(&uri, location) {
                if let Some(reason) = rules::blocked_path(service, dest.path()) {
                    row.finding = rules::Finding::restricted(reason);
                    break;
                }
                if hop < 3 && dest != uri {
                    uri = dest;
                    continue;
                }
            }
            row.finding = rules::Finding::unknown("redirect");
            break;
        }
        let mut bytes = Vec::new();
        let mut reader = response.body_mut().as_reader().take(limit + 1);
        if let Err(e) = reader.read_to_end(&mut bytes) {
            row.finding = rules::Finding::network(if e.kind() == std::io::ErrorKind::TimedOut {
                "timeout"
            } else {
                "body_read_failed"
            });
            break;
        }
        row.truncated = bytes.len() > limit as usize;
        bytes.truncate(limit as usize);
        row.finding = rules::classify(service, code, uri.path(), &String::from_utf8_lossy(&bytes));
        break;
    }
    row.elapsed_ms = start.elapsed().as_millis();
    row
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redirects_are_confined_to_original_https_origin() {
        let base = "https://www.spotify.com/".parse().unwrap();
        assert_eq!(same_host(&base, "/jp/").unwrap().path(), "/jp/");
        assert!(same_host(&base, "https://www.spotify.com/us/").is_some());
        for url in [
            "http://www.spotify.com/",
            "//other.invalid",
            "https://www.spotify.com:99/",
            "https://www.spotify.com@other.invalid/",
            "/\\other.invalid",
            "https://other.invalid/",
        ] {
            assert!(same_host(&base, url).is_none(), "{url}");
        }
    }
}
