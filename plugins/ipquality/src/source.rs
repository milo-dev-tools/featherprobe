//! Separate provider facts from presentation. A score, a network category
//! and an explicit signal are three independent pieces of information.
use serde::Serialize;
use serde_json::Value;
use std::net::IpAddr;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    None,
    NoEgress,
    Deadline,
    Timeout,
    Dns,
    Tls,
    Connect,
    Http,
    RateLimited,
    InvalidResponse,
    AddressMismatch,
    Stale,
    NoEvidence,
}

#[derive(Clone, Copy, PartialEq, Default, Serialize)]
#[serde(rename_all = "lowercase")]
enum Signal {
    Hit,
    Clear,
    #[default]
    Unknown,
}

#[derive(Default, Serialize)]
struct Evidence {
    proxy: Signal,
    vpn: Signal,
    tor: Signal,
    abuse: Signal,
    blocklist: Signal,
}

#[derive(Serialize)]
pub struct Row {
    kind: &'static str,
    rank: u32,
    label: Option<String>,
    value: Option<f64>,
    status: &'static str,
    detail: Option<String>,
    network_type: &'static str,
    reason: Reason,
    #[serde(flatten)]
    evidence: Evidence,
}

impl Row {
    pub fn unavailable(kind: &'static str, reason: Reason) -> Self {
        Self {
            kind,
            rank: 0,
            label: None,
            value: None,
            status: "unavailable",
            detail: None,
            network_type: "unknown",
            reason,
            evidence: Evidence::default(),
        }
    }

    pub fn ipinfo(v6: bool, data: Result<Value, Reason>) -> Self {
        let kind = if v6 { "ipinfo_v6" } else { "ipinfo_v4" };
        match data.and_then(|v| ipinfo_detail(&v).ok_or(Reason::InvalidResponse)) {
            Ok(detail) => Self {
                detail: Some(detail),
                status: "info",
                ..Self::unavailable(kind, Reason::None)
            },
            Err(reason) => Self::unavailable(kind, reason),
        }
    }

    pub fn egress(v6: bool, ip: Result<IpAddr, Reason>) -> Self {
        let kind = if v6 { "ip_v6" } else { "ip_v4" };
        match ip {
            Ok(ip) => Self {
                label: Some(ip.to_string()),
                status: "ok",
                ..Self::unavailable(kind, Reason::None)
            },
            Err(reason) => Self::unavailable(kind, reason),
        }
    }
}

#[derive(Clone, Copy)]
pub enum Source {
    ScoreIp,
    Ip99,
    FFraud,
    Ipto,
}

pub fn address(v: &Value) -> Result<IpAddr, Reason> {
    if v["success"] == false
        || v["is_private"] == true
        || v["bogon"] == true
        || !matches!(
            v.get("error"),
            None | Some(Value::Null | Value::Bool(false))
        )
    {
        return Err(Reason::InvalidResponse);
    }
    v["ip"]
        .as_str()
        .and_then(|s| s.parse().ok())
        .ok_or(Reason::InvalidResponse)
}

impl Source {
    pub fn kind(self, v6: bool) -> &'static str {
        match (self, v6) {
            (Self::ScoreIp, false) => "scoreip_v4",
            (Self::ScoreIp, true) => "scoreip_v6",
            (Self::Ip99, false) => "ip99_v4",
            (Self::Ip99, true) => "ip99_v6",
            (Self::FFraud, false) => "ffraud_v4",
            (Self::FFraud, true) => "ffraud_v6",
            (Self::Ipto, false) => "ipto_v4",
            (Self::Ipto, true) => "ipto_v6",
        }
    }

    pub fn parse(self, v: &Value, ip: IpAddr) -> Row {
        let kind = self.kind(ip.is_ipv6());
        let observed = match address(v) {
            Ok(addr) => addr,
            Err(reason) => return Row::unavailable(kind, reason),
        };
        if observed != ip
            || matches!(self, Self::Ipto)
                && matches!(
                    (v["version"].as_str(), ip.is_ipv6()),
                    (Some("v6"), false) | (Some("v4"), true)
                )
            || (matches!(self, Self::FFraud) && !v["tunnel"].is_null() && v["tunnel"] != false)
        {
            return Row::unavailable(kind, Reason::AddressMismatch);
        }
        let mut evidence = Evidence::default();
        let mut reason = Reason::None;
        let (score, category, detail) = match self {
            Self::ScoreIp => (
                &v["score"],
                &v["asn_type"],
                metadata(&v["asn"], &[&v["as_holder"]]),
            ),
            Self::Ip99 => {
                let risk = &v["risk"];
                let state = match v.get("evidence_state") {
                    None => None,
                    Some(Value::String(s)) => Some(s.as_str()),
                    _ => return Row::unavailable(kind, Reason::InvalidResponse),
                };
                match state {
                    Some("stale") => reason = Reason::Stale,
                    Some("none") => reason = Reason::NoEvidence,
                    Some("active") | None => {
                        if let Some(signals) = risk["signals"].as_array() {
                            for signal in signals {
                                match signal.as_str() {
                                    Some("proxy" | "hijacked_proxy") => {
                                        evidence.proxy = Signal::Hit
                                    }
                                    Some("vpn") => evidence.vpn = Signal::Hit,
                                    _ => {}
                                }
                            }
                        }
                    }
                    _ => return Row::unavailable(kind, Reason::InvalidResponse),
                }
                let network = &v["network"];
                (
                    &risk["score"],
                    &network["usage_type"],
                    metadata(&network["asn"], &[]),
                )
            }
            Self::FFraud => {
                // Negative values for subtypes and limited time windows don't
                // refute other proxies or older abuse. Positive evidence wins.
                let flag = |name: &str, extra: &str| {
                    if v[extra] == true {
                        Signal::Hit
                    } else {
                        boolean(&v[name], true)
                    }
                };
                evidence.proxy = flag("proxy", "is_residential_proxy");
                evidence.vpn = boolean(&v["vpn"], true);
                evidence.tor = boolean(&v["tor"], true);
                evidence.abuse = flag("is_abuser", "recent_abuse");
                (
                    &v["fraud_score"],
                    &v["connection_type"],
                    metadata(&v["ASN"], &[&v["ISP"]]),
                )
            }
            Self::Ipto => {
                // Explicit IPv6 lookups may return placeholder false values.
                let flags = &v["flags"];
                let flag = |name: &str, key: &str| {
                    if v[name] == true || flags[key] == true {
                        Signal::Hit
                    } else if v[name].is_null() {
                        boolean(&flags[key], ip.is_ipv4())
                    } else {
                        boolean(&v[name], ip.is_ipv4())
                    }
                };
                evidence.proxy = boolean(&v["is_proxy"], ip.is_ipv4());
                evidence.vpn = flag("is_vpn", "vpn");
                evidence.tor = flag("is_tor", "tor");
                evidence.abuse = flag("is_abuser", "abuser");
                evidence.blocklist = boolean(&flags["blacklisted"], ip.is_ipv4());
                let org = if v["asn_org"].is_string() {
                    &v["asn_org"]
                } else {
                    &v["asn_name"]
                };
                (
                    &Value::Null,
                    &v["asn_type"],
                    metadata(&v["asn"], &[org, &v["country_name"]]),
                )
            }
        };

        let network_type = coarse(category.as_str().unwrap_or_default());
        let value = score
            .as_f64()
            .filter(|x| reason == Reason::None && (0.0..=100.0).contains(x));
        let signals = [
            evidence.proxy,
            evidence.vpn,
            evidence.tor,
            evidence.abuse,
            evidence.blocklist,
        ];
        let status = if signals.contains(&Signal::Hit) || value.is_some_and(|n| n >= 70.) {
            "risk"
        } else if value.is_some_and(|n| n >= 40.) {
            "notice"
        } else if value.is_some() || signals.contains(&Signal::Clear) {
            "ok"
        } else if network_type != "unknown" || detail.is_some() || reason != Reason::None {
            "info"
        } else {
            return Row::unavailable(kind, Reason::InvalidResponse);
        };
        Row {
            kind,
            rank: 0,
            label: None,
            value,
            status,
            detail,
            network_type,
            reason,
            evidence,
        }
    }
}

fn boolean(value: &Value, trust_negative: bool) -> Signal {
    match value.as_bool() {
        Some(true) => Signal::Hit,
        Some(false) if trust_negative => Signal::Clear,
        _ => Signal::Unknown,
    }
}

// Restrict display strings to network metadata. Omit values that could
// carry a literal IP address, URL, control character or bidi override.
fn safe_name(name: &str) -> bool {
    name.chars().any(char::is_alphabetic)
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || " .-_&(),+'".contains(c))
        && !name
            .as_bytes()
            .windows(3)
            .any(|s| s[0].is_ascii_digit() && s[1] == b'.' && s[2].is_ascii_digit())
}

// The unauthenticated endpoint returns a combined "AS<number> <name>".
// Deliberately discard hostname, city, location, and every other field.
fn ipinfo_detail(v: &Value) -> Option<String> {
    let mut parts = Vec::with_capacity(3);
    if let Some(code) = v["country"]
        .as_str()
        .filter(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_uppercase()))
    {
        parts.push(code.to_owned());
    }
    if let Some(org) = v["org"].as_str().map(str::trim) {
        let (first, rest) = org.split_once(' ').unwrap_or((org, ""));
        let mut name = org;
        if let Some(id) = first
            .strip_prefix("AS")
            .filter(|s| s.is_empty() || s.starts_with(|c: char| c.is_ascii_digit()))
        {
            if let Ok(asn @ 1..) = id.parse::<u32>() {
                parts.push(format!("AS{asn}"));
            }
            name = rest.trim();
        }
        if safe_name(name) && !parts.iter().any(|p| p == name) {
            parts.push(name.chars().take(128).collect());
        }
    }
    (!parts.is_empty()).then(|| parts.join(" · ").chars().take(128).collect())
}

fn metadata(asn: &Value, names: &[&Value]) -> Option<String> {
    let number = asn.as_u64().or_else(|| {
        let s = asn.as_str()?.trim();
        s.strip_prefix("AS").unwrap_or(s).parse().ok()
    });
    let mut parts = Vec::new();
    if let Some(asn @ 1..=4294967295) = number {
        parts.push(format!("AS{asn}"));
    }
    for name in names {
        let Some(name) = name.as_str().map(str::trim) else {
            continue;
        };
        if !safe_name(name) || parts.iter().any(|part| part == name) {
            continue;
        }
        parts.push(name.chars().take(128).collect());
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" · ").chars().take(128).collect())
    }
}

// Compare normalized tokens, never arbitrary substrings like "tor" in "operator".
fn coarse(raw: &str) -> &'static str {
    let lower = raw.trim().to_ascii_lowercase();
    let has = |keys: &[&str]| {
        lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|token| keys.contains(&token))
    };
    if has(&["proxy", "vpn", "tor"]) {
        "proxy"
    } else if has(&["mobile", "mob", "cellular"]) || lower == "wireless carrier" {
        "mobile"
    } else if has(&["hosting", "datacenter", "idc", "cloud", "cdn", "server"])
        || lower == "data center"
    {
        "hosting"
    } else if has(&[
        "residential",
        "broadband",
        "dyn",
        "isp",
        "cable",
        "dsl",
        "fiber",
        "fibre",
    ]) {
        "residential"
    } else if has(&["business", "enterprise", "corporate"]) {
        "business"
    } else if has(&["education", "university", "school"]) {
        "education"
    } else if has(&["government", "gov"]) {
        "government"
    } else if has(&["backbone", "transit"]) {
        "backbone"
    } else if has(&["gateway", "gtw", "nat"]) {
        "gateway"
    } else {
        "unknown"
    }
}
