use super::{dns, rules, Service};
use serde::Serialize;
use std::io::Read;
use std::time::{Duration, Instant};
use ureq::config::IpFamily;
use ureq::http::Uri;
use ureq::unversioned::transport::DefaultConnector;

// Cap decompressed bytes, not the server-provided Content-Length.
// Two Netflix title pages share one budget. With at most two address
// families per service, the largest three concurrent buffers total 17 MiB.
fn body_limit(service: &str) -> u64 {
    const MIB: u64 = 1024 * 1024;
    match service {
        "prime_video" => 6 * MIB,
        "netflix" => 5 * MIB,
        "disneyplus" | "hbo_max" => 4 * MIB,
        "youtube_premium" | "gemini" => 2 * MIB,
        _ => MIB / 2,
    }
}

#[derive(Serialize)]
pub struct ResultRow {
    service: &'static str,
    ip_version: u8,
    #[serde(flatten)]
    result: Outcome,
    elapsed_ms: u128,
    dns_evidence: &'static str,
}

#[derive(Serialize)]
struct Outcome {
    #[serde(flatten)]
    finding: rules::Finding,
    http_status: Option<u16>,
    truncated: bool,
    #[serde(skip)]
    title_path: bool,
}

impl Outcome {
    fn from(finding: rules::Finding, http_status: Option<u16>) -> Self {
        Self {
            finding,
            http_status,
            truncated: false,
            title_path: false,
        }
    }

    fn missing_title(&self) -> bool {
        self.title_path
            && self.http_status == Some(404)
            && self.finding.reason == "http_error"
            && !self.truncated
    }
}

fn failure(err: ureq::Error) -> rules::Finding {
    let reason = match err {
        ureq::Error::Timeout(_) => "timeout",
        ureq::Error::HostNotFound => "no_address",
        ureq::Error::Rustls(_) | ureq::Error::Tls(_) => "tls_error",
        ureq::Error::Io(e) if e.kind() == std::io::ErrorKind::TimedOut => "timeout",
        ureq::Error::Io(e) if e.get_ref().is_some_and(|inner| inner.is::<rustls::Error>()) => {
            "tls_error"
        }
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

// All title checks share one client, deadline, redirect count and byte limit.
// A completed check releases its response body before the next request.
struct Budget {
    deadline: Instant,
    bytes: u64,
    redirects: u8,
}

impl Budget {
    fn read(&mut self, input: impl Read) -> std::io::Result<(Vec<u8>, bool)> {
        // Avoid geometric growth at the limit. Leave room for the overflow
        // probe and a spare byte so read_to_end never needs to grow the Vec.
        let mut bytes = Vec::new();
        bytes
            .try_reserve_exact(self.bytes as usize + 2)
            .map_err(std::io::Error::other)?;
        input.take(self.bytes + 1).read_to_end(&mut bytes)?;
        let truncated = bytes.len() as u64 > self.bytes;
        self.bytes = self.bytes.saturating_sub(bytes.len() as u64);
        Ok((bytes, truncated))
    }
}

fn request(client: &ureq::Agent, service: &str, url: &str, budget: &mut Budget) -> Outcome {
    let target = url.parse::<Uri>().expect("fixed URL");
    let mut uri = target.clone();
    loop {
        let left = budget.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Outcome::from(rules::Finding::network("timeout"), None);
        }
        let response = client
            .get(uri.clone())
            .header("Accept", "text/html,application/json")
            .config()
            .timeout_global(Some(left))
            .build()
            .call();
        let mut response = match response {
            Ok(r) => r,
            Err(e) => return Outcome::from(failure(e), None),
        };
        let code = response.status().as_u16();
        let finish = |finding| Outcome::from(finding, Some(code));
        if let Some(f) = rules::http_finding(code) {
            return finish(f);
        }
        let header = |k: &str| {
            response
                .headers()
                .get(k)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
        };
        if header("cf-mitigated").eq_ignore_ascii_case("challenge") {
            return finish(rules::Finding::unknown("challenge"));
        }
        if response.status().is_redirection() {
            if let Some(dest) = same_host(&uri, header("location")) {
                if let Some(reason) = rules::blocked_path(service, dest.path()) {
                    return finish(rules::Finding::restricted(reason));
                }
                // A different title's page, or an unrelated 404, is not
                // evidence about the specific sample we requested.
                if service == "netflix"
                    && !dest.path().trim_end_matches('/').ends_with(target.path())
                    && !dest
                        .path()
                        .split('/')
                        .any(|p| matches!(p, "login" | "signin" | "auth"))
                {
                    return finish(rules::Finding::unknown("redirect"));
                }
                if budget.redirects > 0
                    && uri != dest
                    && matches!(code, 301 | 302 | 303 | 307 | 308)
                {
                    budget.redirects -= 1;
                    uri = dest;
                    continue;
                }
            }
            return finish(rules::Finding::unknown("redirect"));
        }
        let (bytes, truncated) = match budget.read(response.body_mut().as_reader()) {
            Ok(body) => body,
            Err(e) => {
                return finish(rules::Finding::network(
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                    ) {
                        "timeout"
                    } else {
                        "body_read_failed"
                    },
                ))
            }
        };
        let finding = rules::classify(service, code, uri.path(), &bytes, truncated);
        return Outcome {
            finding,
            http_status: Some(code),
            truncated,
            title_path: service == "netflix"
                && uri.path().trim_end_matches('/').ends_with(target.path()),
        };
    }
}

const LICENSED: &str = "https://www.netflix.com/title/70143836";
const CONTROL: &str = "https://www.netflix.com/title/80018499";

fn netflix(mut first: Outcome, mut next: impl FnMut(&'static str) -> Option<Outcome>) -> Outcome {
    if !(first.missing_title() || matches!(first.finding.reason, "title_metadata" | "public_page"))
    {
        return first;
    }
    let Some(mut second) = next(LICENSED) else {
        return first;
    };
    if first.missing_title() && second.missing_title() {
        if let Some(mut control) = next(CONTROL) {
            if control.finding.reason == "title_metadata" {
                control.finding.reason = "originals_only";
                control.finding.access = "originals_only";
            }
            return control;
        }
        return second;
    }
    if first.finding.region_hint.is_some()
        && second.finding.region_hint.is_some()
        && first.finding.region_hint != second.finding.region_hint
    {
        for result in [&mut first, &mut second] {
            result.finding.region_hint = None;
            result.finding.region_source = None;
        }
    }
    if first.finding.reason == "title_metadata" {
        first
    } else if second.finding.reason == "title_metadata" || first.missing_title() {
        second
    } else {
        first
    }
}

pub fn check((service, url): Service, ip_version: u8, timeout: Duration) -> ResultRow {
    let start = Instant::now();
    let mut budget = Budget {
        deadline: start + timeout,
        bytes: body_limit(service),
        redirects: 3,
    };
    let observer = dns::Observer::new(ip_version);
    let config = ureq::Agent::config_builder()
        .ip_family(if ip_version == 4 {
            IpFamily::Ipv4Only
        } else {
            IpFamily::Ipv6Only
        })
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .http_status_as_error(false)
        .user_agent(concat!("FeatherProbe-Media/", env!("CARGO_PKG_VERSION")))
        .build();
    let client = ureq::Agent::with_parts(config, DefaultConnector::default(), observer.clone());
    let first = request(&client, service, url, &mut budget);
    let result = if service == "netflix" {
        netflix(first, |other| {
            (budget.bytes > 0 && Instant::now() < budget.deadline)
                .then(|| request(&client, service, other, &mut budget))
        })
    } else {
        first
    };
    let dns_evidence = observer.compare(url, timeout.saturating_sub(start.elapsed()));
    finish(service, ip_version, result, dns_evidence, start.elapsed())
}

fn finish(
    service: &'static str,
    ip_version: u8,
    result: Outcome,
    dns_evidence: &'static str,
    elapsed: Duration,
) -> ResultRow {
    // A later lookup can invalidate an earlier sample for this name.
    let result = if dns_evidence == "non_public" {
        Outcome::from(rules::Finding::network("no_address"), None)
    } else {
        result
    };
    ResultRow {
        service,
        ip_version,
        result,
        elapsed_ms: elapsed.as_millis(),
        dns_evidence,
    }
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
    fn title(code: u16, id: &str, region: &str) -> Outcome {
        let body = format!(
            r#"<meta property="og:video" content="https://www.netflix.com/watch/{id}"><script>{{"requestCountry":{{"id":"{region}"}}}}</script>"#
        );
        let finding = rules::classify(
            "netflix",
            code,
            &format!("/title/{id}"),
            body.as_bytes(),
            false,
        );
        Outcome {
            finding,
            http_status: Some(code),
            truncated: false,
            title_path: true,
        }
    }

    #[test]
    fn licensed_titles_share_a_control_only_after_two_complete_404s() {
        let mut calls = vec![];
        let f = netflix(title(404, "81280792", ""), |next| {
            calls.push(next);
            Some(if next == LICENSED {
                title(404, "70143836", "")
            } else {
                title(200, "80018499", "CA")
            })
        });
        assert_eq!(calls, [LICENSED, CONTROL]);
        assert_eq!(f.finding.reason, "originals_only");
        assert_eq!(f.finding.region_hint.as_deref(), Some("CA"));
        let mut skipped = title(404, "81280792", "");
        skipped.truncated = true;
        assert_eq!(netflix(skipped, |_| panic!()).finding.status, "unknown");
        let mut wrong_path = title(404, "81280792", "");
        wrong_path.title_path = false;
        assert_eq!(netflix(wrong_path, |_| panic!()).finding.status, "unknown");
        let blocked = title(429, "81280792", "");
        assert_eq!(
            netflix(blocked, |_| panic!()).finding.reason,
            "rate_limited"
        );
        let timeout = netflix(title(404, "81280792", ""), |url| {
            assert_eq!(url, LICENSED);
            Some(Outcome::from(rules::Finding::network("timeout"), None))
        });
        assert_eq!(timeout.finding.reason, "timeout");
    }

    #[test]
    fn alternate_title_can_confirm_catalog_but_not_a_conflicting_region() {
        let f = netflix(title(404, "81280792", ""), |url| {
            assert_eq!(url, LICENSED);
            Some(title(200, "70143836", "SG"))
        });
        assert_eq!(f.finding.access, "catalog_visible");
        assert_eq!(f.finding.region_hint.as_deref(), Some("SG"));
        let f = netflix(title(200, "81280792", "US"), |_| {
            Some(title(200, "70143836", "SG"))
        });
        assert_eq!(f.finding.access, "catalog_visible");
        assert_eq!(f.finding.region_hint, None);
        assert_eq!(f.finding.region_source, None);
        let f = finish("netflix", 4, f, "non_public", Duration::ZERO);
        assert_eq!(f.result.finding.status, "network_error");
        assert_eq!(f.result.finding.reason, "no_address");
        assert_eq!(f.result.http_status, None);
    }

    #[test]
    fn decompressed_budget_is_shared_and_a_complete_result_survives_exhaustion() {
        let mut budget = Budget {
            deadline: Instant::now(),
            bytes: 10,
            redirects: 3,
        };
        assert_eq!(
            budget.read(&b"first"[..]).unwrap(),
            (b"first".to_vec(), false)
        );
        assert_eq!(budget.bytes, 5);
        let (prefix, truncated) = budget.read(&b"second response"[..]).unwrap();
        assert_eq!(prefix.len(), 6);
        assert!(truncated);
        assert_eq!(budget.bytes, 0);
        let complete = netflix(title(200, "81280792", "DE"), |_| None);
        assert_eq!(complete.finding.access, "catalog_visible");
        assert!(!complete.truncated);
    }

    #[test]
    fn large_pages_are_read_to_completion_and_late_challenges_win() {
        for (service, title, size) in [
            ("disneyplus", "Disney+", 2_432_582),
            ("hbo_max", "HBO Max", 2_491_102),
            ("prime_video", "Prime Video", 4_194_305),
            ("gemini", "Gemini", 878_040),
            ("youtube_premium", "YouTube Premium", 1_100_000),
        ] {
            let mut html = format!("<title>{title}</title>").into_bytes();
            html.resize(size, b' ');
            for challenged in [false, true] {
                if challenged {
                    html.extend_from_slice(b"<form id='challenge-form'></form>");
                }
                let mut budget = Budget {
                    deadline: Instant::now(),
                    bytes: body_limit(service),
                    redirects: 0,
                };
                let (body, truncated) = budget.read(html.as_slice()).unwrap();
                assert!(!truncated, "{service}");
                let f = rules::classify(service, 200, "/", &body, truncated);
                if challenged {
                    assert_eq!(f.reason, "challenge", "{service}");
                } else {
                    assert_eq!(f.status, "reachable", "{service}");
                }
            }
        }
    }

    #[test]
    fn exact_limit_and_extra_byte_are_distinct_even_with_a_valid_title() {
        let limit = body_limit("prime_video");
        for extra in [0, 1] {
            let mut budget = Budget {
                deadline: Instant::now(),
                bytes: limit,
                redirects: 0,
            };
            let title = b"<title>Prime Video</title>";
            let input = title
                .as_slice()
                .chain(std::io::repeat(b' '))
                .take(limit + extra);
            let (body, truncated) = budget.read(input).unwrap();
            assert_eq!(truncated, extra != 0);
            assert_eq!(budget.bytes, 0);
            assert!(body.capacity() <= limit as usize + 2);
            let finding = rules::classify("prime_video", 200, "/", &body, truncated);
            assert_eq!(
                finding.status,
                if truncated { "unknown" } else { "reachable" }
            );
        }
        let mut budget = Budget {
            deadline: Instant::now(),
            bytes: body_limit("netflix"),
            redirects: 0,
        };
        for size in [2_339_998, 2_359_864] {
            assert!(!budget.read(std::io::repeat(0).take(size)).unwrap().1);
        }
    }

    #[test]
    fn offline_full_report_keeps_service_order_and_eleven_public_columns() {
        let opt = crate::options(std::iter::empty()).unwrap();
        let report = crate::run(&opt, |(service, _), family, _| {
            let result = if family == 4 {
                Outcome::from(rules::Finding::page("public_page"), Some(200))
            } else {
                Outcome::from(rules::Finding::network("timeout"), None)
            };
            finish(
                service,
                family,
                result,
                "unknown",
                Duration::from_millis(12),
            )
        });
        let value = serde_json::to_value(report).unwrap();
        assert_eq!(value["version"], "0.2.1");
        assert_eq!(value["plugin"], "featherprobe-media");
        assert_eq!(value["schema_version"], 1);
        let rows = value["results"].as_array().unwrap();
        assert_eq!(rows.len(), 20);
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row["service"], crate::SERVICES[i / 2].0);
            assert_eq!(row["ip_version"], [4, 6][i % 2]);
            assert_eq!(row.as_object().unwrap().len(), 11);
            for key in [
                "service",
                "ip_version",
                "status",
                "reason",
                "region_hint",
                "region_source",
                "http_status",
                "elapsed_ms",
                "truncated",
                "access",
                "dns_evidence",
            ] {
                assert!(row.get(key).is_some());
            }
        }
    }
}
