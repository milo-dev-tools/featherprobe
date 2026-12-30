//! The fixed HTTPS scheduler authenticates the lease to this client. The node
//! verifies the issuer's signature. Never forward unchecked bytes to a host
//! outside the selected region or include the bearer in errors or reports.
use crate::{https, measure, Failure, VERSION};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Deserializer};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use ureq::{http::Response, Body};

const CONTROL: &str = "console.featherprobe.com";
const LIMIT: u64 = 4096;
const INVALID: Failure = "lease_invalid";

pub(super) struct Permit {
    pub host: String,
    pub port: u16,
    pub ticket: String,
    pub first_until: Instant,
    pub expires: Instant,
}

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Grant {
    v: u8,
    request_id: String,
    lease_id: String,
    target: String,
    node: String,
    port: u16,
    ip: String,
    direction: String,
    network_mib: u64,
    samples_mib: Vec<u64>,
    iat: u64,
    exp: u64,
    // Missing in the signed payload, mandatory in the outer response.
    #[serde(default, deserialize_with = "present_ticket")]
    ticket: Option<String>,
}

// Explicit null must not be treated as an omitted key.
fn present_ticket<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rejection {
    error: String,
}

fn object<'a, T: Deserialize<'a>>(data: &'a [u8]) -> Result<T, Failure> {
    if !data.trim_ascii_start().starts_with(b"{") {
        return Err(INVALID);
    }
    serde_json::from_slice(data).map_err(|_| INVALID)
}

struct Expected<'a> {
    request_id: &'a str,
    target: &'a str,
    prefix: &'a str,
    mib: u64,
}

fn validate(
    response: Response<Body>,
    expected: Expected<'_>,
    clock: impl FnOnce() -> Result<Duration, Failure>,
) -> Result<Permit, Failure> {
    let status = response.status().as_u16();
    let headers = response.headers();
    let mut types = headers.get_all("content-type").iter();
    let json = types
        .next()
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json"));
    if !json
        || types.next().is_some()
        || headers.contains_key("content-range")
        || headers
            .get_all("content-encoding")
            .iter()
            .any(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
        || (headers.contains_key("content-length") && headers.contains_key("transfer-encoding"))
        || headers.get_all("content-length").iter().count() > 1
        || headers.get_all("transfer-encoding").iter().count() > 1
        || headers
            .get("transfer-encoding")
            .is_some_and(|v| !v.as_bytes().eq_ignore_ascii_case(b"chunked"))
    {
        return Err(INVALID);
    }
    let data = response
        .into_body()
        .into_with_config()
        .limit(LIMIT)
        .read_to_vec()
        .map_err(control_error)?;
    if status != 200 {
        let rejection: Rejection = object(&data)?;
        return Err(match (status, rejection.error.as_str()) {
            (403, "pilot_denied") => "pilot_denied",
            (409 | 410, "lease_invalid") => INVALID,
            (429, "quota_exceeded") => "quota_exceeded",
            (503, "node_busy") => "node_busy",
            (503, "pool_unavailable") => "pool_unavailable",
            _ => INVALID,
        });
    }

    let mut grant: Grant = object(&data)?;
    let ticket = grant.ticket.take().ok_or(INVALID)?;
    let (payload, signature) = ticket.split_once('.').ok_or(INVALID)?;
    let contents = URL_SAFE_NO_PAD.decode(payload).map_err(|_| INVALID)?;
    let signed: Grant = object(&contents)?;
    if signed != grant
        || URL_SAFE_NO_PAD
            .decode(signature)
            .map_err(|_| INVALID)?
            .len()
            != 64
        || grant.v != 1
        || grant.request_id != expected.request_id
        || grant.lease_id.len() != 32
        || !grant
            .lease_id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || grant.target != expected.target
        || !grant
            .node
            .strip_prefix(expected.prefix)
            .is_some_and(|n| n.len() == 2 && n != "00" && n.bytes().all(|b| b.is_ascii_digit()))
        || !https::allowed_port(grant.port)
        || grant.ip != "4"
        || grant.direction != "download"
        || grant.network_mib != expected.mib
        || grant
            .samples_mib
            .into_iter()
            .ne(measure::plan(expected.mib))
        || grant.iat.checked_add(85) != Some(grant.exp)
    {
        return Err(INVALID);
    }
    let start = Instant::now();
    let now = clock()?;
    if grant.iat > now.as_secs().saturating_add(5) || now.as_secs() > grant.iat + 15 {
        return Err(INVALID);
    }
    // Ticket times are whole epoch seconds. Convert once to monotonic cutoffs.
    Ok(Permit {
        host: format!("{}.speed.featherprobe.com", grant.node),
        port: grant.port,
        ticket,
        first_until: start + (Duration::from_secs(grant.iat + 16) - now),
        expires: start + (Duration::from_secs(grant.exp) - now),
    })
}

fn control_error(err: ureq::Error) -> Failure {
    match https::classify(err) {
        "timeout" => "timeout",
        "connection_failed" | "tls_error" => "pool_unavailable",
        _ => INVALID,
    }
}

pub(super) fn request(
    target: &str,
    prefix: &str,
    family: &str,
    mib: u64,
    end: Instant,
) -> Result<Permit, Failure> {
    let mut nonce = [0; 16];
    getrandom::getrandom(&mut nonce).map_err(|_| "pool_unavailable")?;
    let request_id = format!("{:032x}", u128::from_be_bytes(nonce));
    let body = serde_json::json!({
        "v":1, "request_id":request_id, "target":target, "direction":"download",
        "ip":family, "network_mib":mib, "plugin_version":VERSION
    });
    let address = https::resolve(CONTROL, 443, "4")?;
    let agent = https::client(CONTROL, address);
    let left = end
        .saturating_duration_since(Instant::now())
        .min(Duration::from_secs(10));
    if left.is_zero() {
        return Err("timeout");
    }
    let response = agent
        .post(format!("https://{CONTROL}/api/speed/v1/lease"))
        .header("Content-Type", "application/json")
        .header("Accept-Encoding", "identity")
        .header("Cache-Control", "no-store")
        .config()
        .timeout_global(Some(left))
        .build()
        .send(body.to_string().as_bytes())
        .map_err(control_error)?;
    let permit = validate(
        response,
        Expected {
            request_id: &request_id,
            target,
            prefix,
            mib,
        },
        || {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_err(|_| INVALID)
        },
    )?;
    if Instant::now() >= end {
        return Err("timeout");
    }
    Ok(permit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const REQUEST: &str = "f123456789abcdef0123456789abcdef";

    fn grant() -> Value {
        json!({
            "v":1, "target":"community_hk", "node":"hk01", "port":23015,
            "network_mib":10, "samples_mib":[4,3,3], "direction":"download",
            "request_id":REQUEST, "lease_id":"a123456789abcdef0123456789abcdef",
            "ip":"4", "iat":1000, "exp":1085
        })
    }

    // Synthetic signature only. The issuer is authenticated by HTTPS here,
    // and the node enforces cryptographic validity independently.
    fn envelope(mut payload: Value) -> Value {
        payload["ticket"] = json!(format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(payload.to_string()),
            URL_SAFE_NO_PAD.encode([42; 64])
        ));
        payload
    }

    fn parse(status: u16, body: String, now: u64) -> Result<Permit, Failure> {
        parse_region(status, body, now, "community_hk", "hk")
    }

    fn parse_region(
        status: u16,
        body: String,
        now: u64,
        target: &str,
        prefix: &str,
    ) -> Result<Permit, Failure> {
        let response = Response::builder()
            .status(status)
            .header("content-type", "application/json; charset=utf-8")
            .body(Body::builder().data(body))
            .unwrap();
        validate(
            response,
            Expected {
                request_id: REQUEST,
                target,
                prefix,
                mib: 10,
            },
            || Ok(Duration::from_secs(now)),
        )
    }

    #[test]
    fn country_leases_require_a_matching_two_digit_node() {
        for prefix in ["uk", "us", "fi"] {
            let target = format!("community_{prefix}");
            let issue = |node: &str| {
                let mut data = grant();
                data["target"] = json!(target);
                data["node"] = json!(node);
                parse_region(200, envelope(data).to_string(), 1000, &target, prefix)
            };
            for node in [format!("{prefix}01"), format!("{prefix}99")] {
                assert_eq!(
                    issue(&node).unwrap().host,
                    format!("{node}.speed.featherprobe.com")
                );
            }
            for node in [
                format!("{prefix}00"),
                format!("{prefix}1"),
                format!("{prefix}100"),
                format!("{}01", prefix.to_uppercase()),
                format!("{prefix}01.example.org"),
            ] {
                assert_eq!(issue(&node).err(), Some(INVALID), "{node}");
            }
            for node in ["hk01", "la01", "fra01", "uk01", "us01", "fi01"] {
                if !node.starts_with(prefix) {
                    assert_eq!(issue(node).err(), Some(INVALID), "{target} / {node}");
                }
            }
        }
    }

    #[test]
    fn node_and_intervals_come_only_from_a_current_matching_lease() {
        for (node, port) in [("hk01", 443), ("hk09", 1024), ("hk99", 65535)] {
            let mut data = grant();
            data["node"] = json!(node);
            data["port"] = json!(port);
            let reply = envelope(data).to_string();
            for now in [995, 1000, 1015] {
                let permit = parse(200, reply.clone(), now).unwrap();
                assert_eq!(permit.host, format!("{node}.speed.featherprobe.com"));
                assert_eq!(permit.port, port);
                assert_eq!(permit.expires - permit.first_until, Duration::from_secs(69));
            }
            for now in [994, 1016, 1085] {
                assert_eq!(parse(200, reply.clone(), now).err(), Some(INVALID));
            }
        }
    }

    #[test]
    fn malformed_grant_or_mismatched_payload_rejected_before_node_lookup() {
        for (field, value) in [
            ("v", json!(2)),
            ("request_id", json!("0".repeat(32))),
            ("lease_id", json!("A".repeat(32))),
            ("target", json!("community_la")),
            ("node", json!("la01")),
            ("node", json!("hk00")),
            ("node", json!("hk001")),
            ("node", json!("hk01.example.org")),
            ("node", json!("hk01@x")),
            ("node", json!("hk1")),
            ("node", json!("hk-1")),
            ("node", json!("hk+1")),
            ("port", json!(0)),
            ("port", json!(80)),
            ("port", json!(1023)),
            ("port", json!(65536)),
            ("port", json!("23015")),
            ("direction", json!("upload")),
            ("ip", json!("auto")),
            ("network_mib", json!(11)),
            ("samples_mib", json!([3, 4, 3])),
            ("samples_mib", json!([10])),
            ("iat", json!(u64::MAX)),
            ("exp", json!(1086)),
            ("ticket", Value::Null),
            ("url", json!("https://example.org")),
            ("address", json!("127.0.0.1")),
        ] {
            let mut bad = grant();
            bad[field] = value;
            assert_eq!(
                parse(200, envelope(bad).to_string(), 1000).err(),
                Some(INVALID),
                "{field}"
            );
        }
        let mut bad = envelope(grant());
        bad["node"] = json!("hk02");
        assert_eq!(parse(200, bad.to_string(), 1000).err(), Some(INVALID));
        for ticket in ["", "abc", "ab.cd.ef", "abc\r\nX: 1", "AAAA=.AAAA"] {
            bad["ticket"] = json!(ticket);
            assert_eq!(parse(200, bad.to_string(), 1000).err(), Some(INVALID));
        }
        let good = envelope(grant()).to_string();
        for body in [
            grant().to_string(),
            good.replacen('{', "{\"node\":\"hk01\",", 1),
            good.replacen('{', "{\"host\":\"127.0.0.1\",", 1),
            format!("{good}{}", " ".repeat(LIMIT as usize)),
            format!("{good}{good}"),
        ] {
            assert_eq!(parse(200, body, 1000).err(), Some(INVALID));
        }
    }

    #[test]
    fn control_errors_require_matching_status_and_exact_json() {
        for (status, reason) in [
            (403, "pilot_denied"),
            (409, INVALID),
            (410, INVALID),
            (429, "quota_exceeded"),
            (503, "node_busy"),
            (503, "pool_unavailable"),
        ] {
            let body = json!({"error":reason});
            assert_eq!(parse(status, body.to_string(), 1000).err(), Some(reason));
            assert_eq!(parse(302, body.to_string(), 1000).err(), Some(INVALID));
            assert_eq!(
                parse(
                    status,
                    json!({"error":reason,"details":"secret"}).to_string(),
                    1000
                )
                .err(),
                Some(INVALID)
            );
        }
        assert_eq!(
            parse(403, r#"["pilot_denied"]"#.into(), 1000).err(),
            Some(INVALID)
        );
    }
}
