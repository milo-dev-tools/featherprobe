//! Bind the ipto observation to the same public egress the DNS lookup uses.
use crate::{net, CheckResult, Row};
use serde::Deserialize;
use serde_json::Value;
use std::net::IpAddr;

pub(super) fn egress(
    ip: &str,
    mut get: impl FnMut(&'static str, &str, usize) -> CheckResult<Vec<u8>>,
) -> CheckResult<IpAddr> {
    #[derive(Deserialize)]
    struct Reply {
        ip: IpAddr,
    }
    let host = if ip == "4" {
        "api.ipify.org"
    } else {
        "api6.ipify.org"
    };
    let bytes = get(host, "/?format=json", 4096)?;
    let reply: Reply = serde_json::from_slice(&bytes).map_err(|_| "invalid_response")?;
    if reply.ip.is_ipv6() != (ip == "6") {
        return Err("invalid_response");
    }
    if !net::public(reply.ip) {
        return Err("no_public_address");
    }
    Ok(reply.ip)
}

fn flags(bytes: &[u8], addr: IpAddr) -> CheckResult<(&'static str, &'static str)> {
    let data: Value = serde_json::from_slice(bytes).map_err(|_| "invalid_response")?;
    if data["success"] == false
        || data["is_private"] == true
        || data["bogon"] == true
        || !matches!(data["error"], Value::Null | Value::Bool(false))
    {
        return Err("invalid_response");
    }
    let actual = data["ip"]
        .as_str()
        .and_then(|s| s.parse::<IpAddr>().ok())
        .ok_or("invalid_response")?;
    if actual != addr
        || matches!(
            (data["version"].as_str(), addr.is_ipv6()),
            (Some("v6"), false) | (Some("v4"), true)
        )
    {
        return Err("address_mismatch");
    }
    // Explicit IPv6 lookups may contain placeholder false values.
    let signal = |flag: &Value| match flag.as_bool() {
        Some(true) => "hit",
        Some(false) if addr.is_ipv4() => "clear",
        _ => "unknown",
    };
    let f = &data["flags"];
    let abuse = if f["abuser"] == true || data["is_abuser"] == true {
        "hit"
    } else if data["is_abuser"].is_null() {
        signal(&f["abuser"])
    } else {
        signal(&data["is_abuser"])
    };
    Ok((signal(&f["blacklisted"]), abuse))
}

pub(super) fn reputation(
    ip: &'static str,
    addr: IpAddr,
    mut get: impl FnMut(&'static str, &str, usize) -> CheckResult<Vec<u8>>,
) -> Row {
    let mut row = Row::new("reputation", ip, "ipto");
    match get("ipto.to", &format!("/v1/ip/{addr}"), 65536).and_then(|data| flags(&data, addr)) {
        Ok((blocklist, abuse)) => {
            row.blocklist = Some(blocklist);
            row.abuse = Some(abuse);
            match (blocklist, abuse) {
                ("hit", _) | (_, "hit") => row.state("notice", "flagged"),
                ("clear", "clear") => row,
                _ => row.state("partial", "incomplete"),
            }
        }
        Err(reason) => row.state("unavailable", reason),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn egress_requires_one_public_ip_of_the_requested_family() {
        for (family, raw, reason) in [
            ("4", r#"{"ip":"2606:4700:4700::1111"}"#, "invalid_response"),
            ("6", r#"{"ip":"1.1.1.1"}"#, "invalid_response"),
            ("6", r#"{"ip":"::ffff:1.1.1.1"}"#, "no_public_address"),
            ("4", r#"{"ip":"10.0.0.1"}"#, "no_public_address"),
            (
                "4",
                r#"{"ip":"1.1.1.1","ip":"8.8.8.8"}"#,
                "invalid_response",
            ),
            ("4", r#"{"ip":"1.1.1.1/path"}"#, "invalid_response"),
            ("4", "1.1.1.1", "invalid_response"),
        ] {
            assert_eq!(
                egress(family, |_, _, _| Ok(raw.as_bytes().to_vec())),
                Err(reason)
            );
        }
    }

    #[test]
    fn reputation_requires_matching_ip_and_error_free_response() {
        let ip = "1.1.1.1".parse().unwrap();
        for (payload, reason) in [
            (json!({"ip":"8.8.8.8"}), "address_mismatch"),
            (json!({"ip":"1.1.1.1","version":"v6"}), "address_mismatch"),
            (json!({"ip":"1.1.1.1","success":false}), "invalid_response"),
            (json!({"ip":"1.1.1.1","bogon":true}), "invalid_response"),
            (
                json!({"ip":"1.1.1.1","error":"rate limit"}),
                "invalid_response",
            ),
            (json!({"flags":{"blacklisted":false}}), "invalid_response"),
        ] {
            let row = reputation("4", ip, |_, _, _| Ok(payload.to_string().into_bytes()));
            assert_eq!((row.status, row.reason), ("unavailable", reason));
            assert_eq!((row.blocklist, row.abuse), (None, None));
        }
    }

    #[test]
    fn only_explicit_boolean_flags_are_evidence() {
        let v4 = "1.1.1.1".parse().unwrap();
        let v6 = "2606:4700:4700::1111".parse().unwrap();
        for (addr, flags, abuser, expected) in [
            (
                v4,
                json!({"blacklisted":false,"abuser":false}),
                Value::Null,
                ("clear", "clear", "ok"),
            ),
            (
                v4,
                json!({"blacklisted":false,"abuser":true}),
                json!(false),
                ("clear", "hit", "notice"),
            ),
            (
                v4,
                json!({"blacklisted":1,"abuser":false}),
                json!(true),
                ("unknown", "hit", "notice"),
            ),
            (
                v4,
                json!({"blacklisted":"false"}),
                json!(0),
                ("unknown", "unknown", "partial"),
            ),
            (v4, json!({}), json!(false), ("unknown", "clear", "partial")),
            (
                v6,
                json!({"blacklisted":false,"abuser":false}),
                json!(false),
                ("unknown", "unknown", "partial"),
            ),
            (
                v6,
                json!({"blacklisted":true}),
                Value::Null,
                ("hit", "unknown", "notice"),
            ),
        ] {
            let payload = json!({"ip":addr, "flags":flags, "is_abuser":abuser});
            let row = reputation(if addr == v4 { "4" } else { "6" }, addr, |_, _, _| {
                Ok(payload.to_string().into_bytes())
            });
            assert_eq!(
                (row.blocklist.unwrap(), row.abuse.unwrap(), row.status),
                expected
            );
        }
    }
}
