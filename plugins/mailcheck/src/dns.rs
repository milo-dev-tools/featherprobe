//! Forward-confirm the egress PTR using a fixed DoH endpoint. No connections
//! to names or addresses supplied by answers. No follow-up for multiple PTRs.
use crate::{net, CheckResult, Row};
use serde::Deserialize;
use std::net::IpAddr;

fn reverse(addr: IpAddr) -> String {
    match addr {
        IpAddr::V4(v4) => {
            let [a, b, c, d] = v4.octets();
            format!("{d}.{c}.{b}.{a}.in-addr.arpa")
        }
        IpAddr::V6(v6) => {
            let mut name = String::with_capacity(72);
            for nibble in format!("{:032x}", v6.to_bits()).chars().rev() {
                name.push(nibble);
                name.push('.');
            }
            name.push_str("ip6.arpa");
            name
        }
    }
}

// Only an ASCII DNS hostname can enter the name query parameter. Never
// append an unparsed PTR value, CNAME, service label or URL to the request.
fn hostname(value: &str) -> CheckResult<&str> {
    let name = value.strip_suffix('.').unwrap_or(value);
    if name.len() > 253
        || !name.contains('.')
        || name.parse::<IpAddr>().is_ok()
        || name.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
    {
        return Err("invalid_response");
    }
    Ok(name)
}

#[derive(Deserialize)]
struct Record {
    name: String,
    r#type: u16,
    data: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Reply {
    status: u16,
    #[serde(rename = "TC")]
    truncated: bool,
    question: [Record; 1],
    #[serde(default)]
    answer: Vec<Record>,
}

fn answers(bytes: &[u8], name: &str, kind: u16) -> CheckResult<Vec<String>> {
    let reply: Reply = serde_json::from_slice(bytes).map_err(|_| "invalid_response")?;
    let [q] = reply.question;
    if reply.truncated || q.r#type != kind || !hostname(&q.name)?.eq_ignore_ascii_case(name) {
        return Err("invalid_response");
    }
    if reply.answer.len() > 128 {
        return Err("response_limit");
    }
    if !matches!(reply.status, 0 | 3) {
        return Err("dns_error");
    }
    // Follow at most eight in-response aliases, never issuing more requests.
    let mut owner = name;
    for _ in 0..=8 {
        let mut alias = None;
        let mut result = Vec::new();
        for item in &reply.answer {
            if !hostname(&item.name)?.eq_ignore_ascii_case(owner) {
                continue;
            }
            let value = item.data.as_deref().ok_or("invalid_response")?;
            if item.r#type == 5 {
                if alias.is_some() {
                    return Err("invalid_response");
                }
                alias = Some(hostname(value)?);
            } else if item.r#type == kind {
                let canonical = if kind == 12 {
                    hostname(value)?.to_ascii_lowercase()
                } else {
                    let ip = value.parse::<IpAddr>().map_err(|_| "invalid_response")?;
                    if !net::public(ip) || ip.is_ipv6() != (kind == 28) {
                        return Err("invalid_response");
                    }
                    ip.to_string()
                };
                if !result.contains(&canonical) {
                    result.push(canonical);
                }
            }
        }
        if !result.is_empty() {
            if alias.is_some() || reply.status != 0 {
                return Err("invalid_response");
            }
            return Ok(result);
        }
        if let Some(target) = alias {
            owner = target;
            continue;
        }
        if reply.answer.is_empty() || reply.status == 3 {
            return Ok(Vec::new());
        }
        return Err("invalid_response");
    }
    Err("invalid_response")
}

pub(super) fn run(
    ip: &'static str,
    addr: IpAddr,
    mut get: impl FnMut(&'static str, &str, usize) -> CheckResult<Vec<u8>>,
) -> Row {
    let mut row = Row::new("dns", ip, "google");
    let mut query = |name: &str, kind: u16, qtype: &str| {
        let path = format!("/resolve?name={name}&type={qtype}&edns_client_subnet=0.0.0.0/0");
        let bytes = get("dns.google", &path, 32768)?;
        answers(&bytes, name, kind)
    };
    let names = match query(&reverse(addr), 12, "PTR") {
        Err(reason) => return row.state("unavailable", reason),
        Ok(names) => names,
    };
    if names.is_empty() {
        row.ptr = Some("missing");
        return row.state("notice", "no_ptr");
    }
    row.ptr = Some("unverified");
    if names.len() > 1 {
        return row.state("partial", "multiple_ptr");
    }
    let (kind, kind_name) = if addr.is_ipv4() {
        (1, "A")
    } else {
        (28, "AAAA")
    };
    match query(&names[0], kind, kind_name) {
        Ok(ips) if ips.contains(&addr.to_string()) => {
            row.ptr = Some("confirmed");
            row
        }
        Ok(_) => {
            row.ptr = Some("mismatch");
            row.state("notice", "forward_mismatch")
        }
        Err(reason) => row.state("partial", reason),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    const PTR: &str = "4.3.2.1.in-addr.arpa";
    const MAIL: &str = "mx.example";

    fn packet(name: &str, kind: u16, data: &[&str]) -> Value {
        let records = data
            .iter()
            .map(|d| json!({"name":name,"type":kind,"data":d}))
            .collect::<Vec<_>>();
        json!({"Question":[{"name":name,"type":kind}], "TC":false, "Status":0, "Answer":records})
    }
    fn bytes(data: &Value) -> Vec<u8> {
        serde_json::to_vec(data).unwrap()
    }

    #[test]
    fn reverse_is_family_specific() {
        assert_eq!(reverse("1.2.3.4".parse().unwrap()), PTR);
        assert_eq!(
            reverse("2001:db8::abc".parse().unwrap()),
            "c.b.a.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.8.b.d.0.1.0.0.2.ip6.arpa"
        );
    }

    #[test]
    fn untrusted_names_never_enter_another_query() {
        for unsafe_name in [
            "localhost",
            "127.0.0.1",
            "https://mx.example",
            "mx.example&name=example.com",
            "mx.example%00",
            "mx.example#id",
            "mx..example",
            "-mx.example",
            "mx.example-",
            "mx.example..",
            "mx.exämple",
            "mx.exa\nmple",
            "_mail.example",
            &format!("{}.example", "x".repeat(64)),
            &"mx.example.".repeat(24),
        ] {
            let mut calls = 0;
            let row = run("4", "1.2.3.4".parse().unwrap(), |_, _, _| {
                calls += 1;
                Ok(bytes(&packet(PTR, 12, &[unsafe_name])))
            });
            assert_eq!(calls, 1, "{unsafe_name}");
            assert_eq!((row.ptr, row.reason), (None, "invalid_response"));
        }
    }

    #[test]
    fn missing_multiple_and_inconclusive_ptrs_are_distinct() {
        let mut nx = packet(PTR, 12, &[]);
        nx["Status"] = json!(3);
        nx.as_object_mut().unwrap().remove("Answer");
        let mut failure = nx.clone();
        failure["Status"] = json!(2);
        let mut truncated = packet(PTR, 12, &[MAIL]);
        truncated["TC"] = json!(true);
        for (reply, ptr, reason) in [
            (packet(PTR, 12, &[]), Some("missing"), "no_ptr"),
            (nx, Some("missing"), "no_ptr"),
            (failure, None, "dns_error"),
            (truncated, None, "invalid_response"),
            (packet(MAIL, 12, &[MAIL]), None, "invalid_response"),
            (packet(PTR, 1, &[]), None, "invalid_response"),
            (
                packet(PTR, 12, &[MAIL, "mx2.example"]),
                Some("unverified"),
                "multiple_ptr",
            ),
            (packet(PTR, 12, &[MAIL; 129]), None, "response_limit"),
        ] {
            let mut calls = 0;
            let row = run("4", "1.2.3.4".parse().unwrap(), |_, _, _| {
                calls += 1;
                Ok(bytes(&reply))
            });
            assert_eq!(calls, 1);
            assert_eq!((row.ptr, row.reason), (ptr, reason));
        }
    }

    #[test]
    fn forward_lookup_must_confirm_same_address_and_family() {
        for (reply, expected) in [
            (
                Ok(packet(MAIL, 1, &["1.1.1.1", "1.2.3.4"])),
                ("confirmed", "ok", "none"),
            ),
            (
                Ok(packet(MAIL, 1, &["1.1.1.1"])),
                ("mismatch", "notice", "forward_mismatch"),
            ),
            (
                Ok(packet(MAIL, 1, &[])),
                ("mismatch", "notice", "forward_mismatch"),
            ),
            (
                Ok(packet(MAIL, 1, &["127.0.0.1"])),
                ("unverified", "partial", "invalid_response"),
            ),
            (
                Ok(packet(MAIL, 1, &["2606:4700:4700::1111"])),
                ("unverified", "partial", "invalid_response"),
            ),
            (Err("timeout"), ("unverified", "partial", "timeout")),
        ] {
            let mut calls = 0;
            let row = run("4", "1.2.3.4".parse().unwrap(), |host, path, limit| {
                assert_eq!((host, limit), ("dns.google", 32768));
                calls += 1;
                match calls {
                    1 => {
                        assert!(path.starts_with("/resolve?name=4.3.2.1.in-addr.arpa&type=PTR&"));
                        Ok(bytes(&packet(PTR, 12, &[MAIL, "MX.EXAMPLE."])))
                    }
                    2 => {
                        assert!(path.starts_with("/resolve?name=mx.example&type=A&"));
                        reply.clone().map(|p| bytes(&p))
                    }
                    _ => panic!("unexpected lookup"),
                }
            });
            assert_eq!((row.ptr.unwrap(), row.status, row.reason), expected);
        }
    }

    #[test]
    fn aliases_only_follow_the_owner_within_a_single_reply() {
        let mut data = packet(MAIL, 1, &[]);
        data["Answer"] = json!([
            {"name":"mx.example.", "type":5, "data":"alias.example."},
            {"name":"unrelated.example", "type":1, "data":"1.2.3.4"},
            {"name":"Alias.example.", "type":1, "data":"1.1.1.1"}
        ]);
        assert_eq!(answers(&bytes(&data), MAIL, 1).unwrap(), ["1.1.1.1"]);
        data["Answer"][0]["data"] = json!(MAIL);
        assert_eq!(answers(&bytes(&data), MAIL, 1), Err("invalid_response"));
        data["Answer"][1]["name"] = json!(MAIL);
        assert_eq!(answers(&bytes(&data), MAIL, 1), Err("invalid_response"));
    }
}
