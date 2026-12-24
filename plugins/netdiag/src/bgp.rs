//! RIPEstat Looking Glass supplies collector observations, not a list of
//! contracted providers. Count only the hop immediately before the origin.
use crate::{net, CheckResult, Row};
use serde::de::{self, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::marker::PhantomData;
use std::net::IpAddr;
use std::time::Instant;

const IPIFY_LIMIT: usize = 4096;
const RIPE_LIMIT: usize = 8 * 1024 * 1024;
const MAX_PEERS: usize = 8192;

fn egress(body: &[u8], ip: &str) -> CheckResult<IpAddr> {
    #[derive(Deserialize)]
    struct Reply {
        ip: IpAddr,
    }
    let reply: Reply = serde_json::from_slice(body).map_err(|_| "invalid_response")?;
    if reply.ip.is_ipv6() != (ip == "6") {
        return Err("invalid_response");
    }
    if !net::public(reply.ip) {
        return Err("no_public_address");
    }
    Ok(reply.ip)
}

pub(super) fn run(ip: &'static str, end: Instant) -> Vec<Row> {
    lookup(ip, |host, path, limit| net::get(host, path, ip, limit, end))
}

fn lookup(
    ip: &'static str,
    mut get: impl FnMut(&'static str, &str, usize) -> CheckResult<Vec<u8>>,
) -> Vec<Row> {
    let host = if ip == "4" {
        "api.ipify.org"
    } else {
        "api6.ipify.org"
    };
    let addr = match get(host, "/?format=json", IPIFY_LIMIT).and_then(|data| egress(&data, ip)) {
        Ok(v) => v,
        Err(reason) => return vec![Row::new("bgp", ip, "ipify", reason)],
    };
    let path = format!("/data/looking-glass/data.json?resource={addr}&sourceapp=FeatherProbe");
    match get("stat.ripe.net", &path, RIPE_LIMIT).and_then(|data| summarize(&data, addr, ip)) {
        Ok(rows) => rows,
        Err(reason) => vec![Row::new("bgp", ip, "ripe", reason)],
    }
}

#[derive(Deserialize)]
struct Response<'a> {
    status: &'a str,
    data_call_status: Option<&'a str>,
    #[serde(borrow)]
    data: Data<'a>,
}
#[derive(Deserialize)]
struct Data<'a> {
    #[serde(borrow)]
    rrcs: &'a RawValue,
}
#[derive(Deserialize)]
struct Collector<'a> {
    #[serde(borrow)]
    peers: &'a RawValue,
}
#[derive(Deserialize)]
struct Peer<'a> {
    prefix: Option<&'a str>,
    as_path: Option<&'a str>,
    #[serde(borrow)]
    asn_origin: Option<&'a RawValue>,
}

// Parse only borrowed fields, one bounded array at a time. In particular,
// arbitrary BGP community metadata never becomes a second in-memory tree.
fn bounded<'a, T: Deserialize<'a>>(raw: &'a RawValue, limit: usize) -> CheckResult<Vec<T>> {
    struct Records<'a, T> {
        limit: usize,
        overflow: &'a mut bool,
        ty: PhantomData<T>,
    }
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Records<'_, T> {
        type Value = Vec<T>;
        fn expecting(&self, fmt: &mut std::fmt::Formatter) -> std::fmt::Result {
            fmt.write_str("record list")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<T>, A::Error> {
            let mut out = Vec::new();
            while let Some(value) = seq.next_element()? {
                if out.len() >= self.limit {
                    *self.overflow = true;
                    return Err(de::Error::custom("record limit"));
                }
                out.push(value);
            }
            Ok(out)
        }
    }
    let mut overflow = false;
    serde_json::Deserializer::from_str(raw.get())
        .deserialize_seq(Records {
            limit,
            overflow: &mut overflow,
            ty: PhantomData,
        })
        .map_err(|_| {
            if overflow {
                "response_limit"
            } else {
                "invalid_response"
            }
        })
}

fn prefix_len(cidr: &str, addr: IpAddr) -> Option<u8> {
    let (network, length) = cidr.split_once('/')?;
    let len = length.parse::<u8>().ok()?;
    if len == 0 || length != len.to_string() {
        return None;
    }
    let covered = match (network.parse().ok()?, addr) {
        (IpAddr::V4(prefix), IpAddr::V4(ip)) if len <= 32 => {
            prefix.to_bits() == ip.to_bits() & (u32::MAX << (32 - len))
        }
        (IpAddr::V6(prefix), IpAddr::V6(ip)) if len <= 128 => {
            prefix.to_bits() == ip.to_bits() & (u128::MAX << (128 - len))
        }
        _ => false,
    };
    covered.then_some(len)
}

fn asn(s: &str) -> Option<u32> {
    if s.is_empty() || s.len() > 10 || s.starts_with('0') || !s.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let n = s.parse().ok()?;
    (!matches!(n,0|23456|64496..=131071|4200000000..)).then_some(n)
}

fn route(path: &str) -> Option<(u32, Option<u32>)> {
    // Reject AS sets, confederations and reserved/private numbers instead
    // of guessing a contiguous public path. Collapse origin prepending.
    if path.len() > 4096 {
        return None;
    }
    let mut numbers = path.split_ascii_whitespace().rev();
    let origin = asn(numbers.next()?)?;
    let mut adjacent = None;
    for field in numbers {
        let hop = asn(field)?;
        if hop != origin && adjacent.is_none() {
            adjacent = Some(hop);
        }
        if hop == origin && adjacent.is_some() {
            return None;
        }
    }
    Some((origin, adjacent))
}

#[derive(Default)]
struct Observations {
    length: u8,
    origin: Option<u32>,
    multiple: bool,
    conflict: bool,
    samples: u32,
    neighbors: BTreeMap<u32, u32>,
}

impl Observations {
    fn add(&mut self, addr: IpAddr, peer: Peer) {
        let Some(length) = peer.prefix.and_then(|p| prefix_len(p, addr)) else {
            return;
        };
        if length < self.length {
            return;
        }
        if length > self.length {
            // Even an unusable more-specific route precludes claiming
            // that a covering aggregate was the observed best match.
            *self = Self {
                length,
                ..Default::default()
            };
        }
        let Some((origin, adjacent)) = peer.as_path.and_then(route) else {
            return;
        };
        if let Some(raw) = peer.asn_origin {
            let s = raw.get();
            let value = s
                .strip_prefix('"')
                .and_then(|v| v.strip_suffix('"'))
                .unwrap_or(s);
            if asn(value) != Some(origin) {
                self.conflict = true;
                return;
            }
        }
        if self.origin.is_some_and(|n| n != origin) {
            self.multiple = true;
            return;
        }
        self.origin = Some(origin);
        self.samples += 1;
        if let Some(n) = adjacent {
            *self.neighbors.entry(n).or_default() += 1;
        }
    }

    fn rows(self, ip: &'static str) -> CheckResult<Vec<Row>> {
        if self.multiple {
            return Err("multiple_origins");
        }
        if self.conflict {
            return Err("invalid_response");
        }
        let origin = self.origin.ok_or("no_route")?;
        let mut summary = Row {
            asn: Some(origin),
            samples: self.samples,
            ..Row::new("bgp", ip, "ripe", "none")
        };
        if self.neighbors.is_empty() {
            summary.status = "partial";
            summary.reason = "no_neighbor";
        }
        let mut rows = vec![summary];
        let mut neighbors = self.neighbors.into_iter().collect::<Vec<_>>();
        neighbors.sort_unstable_by_key(|&(asn, n)| (std::cmp::Reverse(n), asn));
        for (index, (asn, samples)) in neighbors.into_iter().take(3).enumerate() {
            rows.push(Row {
                rank: (index + 1) as u8,
                asn: Some(asn),
                samples,
                ..Row::new("neighbor", ip, "ripe", "none")
            });
        }
        Ok(rows)
    }
}

fn summarize(body: &[u8], addr: IpAddr, ip: &'static str) -> CheckResult<Vec<Row>> {
    let response: Response = serde_json::from_slice(body).map_err(|_| "invalid_response")?;
    if response.status != "ok" || response.data_call_status.is_some_and(|s| s != "supported") {
        return Err("invalid_response");
    }
    let mut result = Observations::default();
    let mut remaining = MAX_PEERS;
    for collector in bounded::<Collector>(response.data.rrcs, 128)? {
        let peers = bounded::<Peer>(collector.peers, remaining)?;
        remaining -= peers.len();
        for peer in peers {
            result.add(addr, peer)
        }
    }
    result.rows(ip)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn response(peers: Value) -> Vec<u8> {
        serde_json::to_vec(&json!({"status":"ok","data_call_status":"supported","data":{"rrcs":[{"rrc":"RRC00","peers":peers}]}})).unwrap()
    }
    fn ipv4(peers: Value) -> CheckResult<Vec<Row>> {
        summarize(&response(peers), "1.1.1.1".parse().unwrap(), "4")
    }

    #[test]
    fn egress_must_be_public_and_of_the_right_family_before_querying_ripe() {
        for (value, reason) in [
            ("127.0.0.1", "no_public_address"),
            ("198.51.100.10", "no_public_address"),
            ("2606:4700:4700::1111", "invalid_response"),
            ("not an address", "invalid_response"),
        ] {
            let rows = lookup("4", |host, path, limit| {
                assert_eq!(
                    (host, path, limit),
                    ("api.ipify.org", "/?format=json", IPIFY_LIMIT)
                );
                Ok(json!({"ip":value}).to_string().into_bytes())
            });
            assert_eq!(rows.len(), 1);
            assert_eq!((rows[0].source, rows[0].reason), ("ipify", reason));
            assert!(!serde_json::to_string(&rows).unwrap().contains(value));
        }
        let rows = lookup("6", |host, path, limit| match host {
            "api6.ipify.org" => Ok(br#"{"ip":"2606:4700:4700::1111"}"#.to_vec()),
            "stat.ripe.net" => {
                assert_eq!(path,"/data/looking-glass/data.json?resource=2606:4700:4700::1111&sourceapp=FeatherProbe");
                assert_eq!(limit, RIPE_LIMIT);
                Err("rate_limited")
            }
            _ => panic!("unexpected destination"),
        });
        assert_eq!((rows[0].source, rows[0].reason), ("ripe", "rate_limited"));
        assert_eq!(run("4", Instant::now())[0].reason, "deadline");
    }

    #[test]
    fn longest_prefix_wins_and_only_the_immediate_neighbors_are_counted() {
        let peers = json!([
            {"prefix":"1.1.0.0/16","as_path":"21 22"},
            {"prefix":"1.1.0.0/16","as_path":"7 8"},
            {"prefix":"1.1.1.0/24","as_path":"101 99 13335 13335","asn_origin":"13335","origin":"IGP"},
            {"prefix":"1.1.1.0/24","as_path":"102 77 13335","asn_origin":13335},
            {"prefix":"1.1.1.0/24","as_path":"103 99 99 13335"},
            {"prefix":"1.1.1.0/24","as_path":"104 33 13335"},
            {"prefix":"1.1.1.0/24","as_path":"105 89 13335"},
            {"prefix":"1.1.1.0/24","as_path":"13335"},
            {"prefix":"1.1.1.0/24","as_path":"{7,8} 13335"},
            {"prefix":"1.1.2.0/24","as_path":"7 8"},
            {"prefix":"1.0.0.0/8","as_path":"7 8"}
        ]);
        let rows = ipv4(peers).unwrap();
        let stats = rows
            .iter()
            .map(|r| (r.rank, r.asn.unwrap(), r.samples))
            .collect::<Vec<_>>();
        assert_eq!(stats, [(0, 13335, 6), (1, 99, 2), (2, 33, 1), (3, 77, 1)]);
        assert!(rows
            .iter()
            .all(|r| r.source == "ripe" && r.status == "ok" && r.reason == "none"));
        let raw = serde_json::to_string(&rows).unwrap();
        for secret in ["1.1.1.0", "as_path", "asn_origin", "RRC00"] {
            assert!(!raw.contains(secret));
        }
    }

    #[test]
    fn moas_ambiguous_fields_and_missing_neighbors_never_imply_an_upstream() {
        let moas = ipv4(json!([
            {"prefix":"1.1.1.0/24","as_path":"15169 6939"},
            {"prefix":"1.1.1.0/24","as_path":"15169 13335"}
        ]));
        assert_eq!(moas.unwrap_err(), "multiple_origins");
        let conflict =
            ipv4(json!([{"prefix":"1.1.1.0/24","as_path":"15169 13335","asn_origin":"1234"}]));
        assert_eq!(conflict.unwrap_err(), "invalid_response");
        let origin = ipv4(json!([{"prefix":"1.1.1.0/24","as_path":"13335 13335"}])).unwrap();
        assert_eq!(origin.len(), 1);
        assert_eq!(
            (
                origin[0].status,
                origin[0].reason,
                origin[0].asn,
                origin[0].samples
            ),
            ("partial", "no_neighbor", Some(13335), 1)
        );
        assert_eq!(ipv4(json!([{"prefix":"1.0.0.0/8","as_path":"2 4"},{"prefix":"1.1.1.0/24","as_path":"{1,2} 4"}])).unwrap_err(),"no_route");
    }

    #[test]
    fn rejects_non_canonical_prefixes_bad_paths_and_special_asns() {
        let addr = "1.1.1.1".parse().unwrap();
        for bad in [
            "1.1.1.01/24",
            "1.1.1.1/24",
            "1.1.2.0/24",
            "1.1.1.0/024",
            "1.1.1.0/33",
            "0.0.0.0/0",
            "::/0",
            "2001::/64",
            "1.1.1.1",
        ] {
            assert_eq!(prefix_len(bad, addr), None, "{bad}");
        }
        assert_eq!(prefix_len("1.1.1.1/32", addr), Some(32));
        for bad in [
            "",
            "0",
            "AS1",
            "23456",
            "64496",
            "64512",
            "65535",
            "65536",
            "65551",
            "65552",
            "131071",
            "4200000000",
            "4294967295",
            "4294967296",
            "099",
            "-3",
            "+3",
            "1.5",
            "1 {2,3} 4",
            "3 2 3",
            "4 64512 15169",
            "(2 4) 6",
        ] {
            assert_eq!(route(bad), None, "{bad}");
        }
        assert_eq!(
            route("1 131072 4199999999"),
            Some((4199999999, Some(131072)))
        );
    }

    #[test]
    fn ipv6_comparison_is_binary_and_has_its_own_prefix_length() {
        let peers = json!([
            {"prefix":"2606:4700::/32","as_path":"222 333"},
            {"prefix":"2606:4700:4700::/48","as_path":"15169 13335 13335"},
            {"prefix":"1.1.1.0/24","as_path":"111 123"}
        ]);
        let rows = summarize(
            &response(peers),
            "2606:4700:4700:0:0:0:0:1111".parse().unwrap(),
            "6",
        )
        .unwrap();
        assert_eq!(
            (rows[0].ip, rows[0].asn, rows[1].asn),
            ("6", Some(13335), Some(15169))
        );
    }

    #[test]
    fn malformed_and_oversized_reports_cannot_yield_partial_counts() {
        let addr = "1.1.1.1".parse().unwrap();
        for bad in [
            r#"{}"#,
            r#"{"status":"error","data":{"rrcs":[]}}"#,
            r#"{"status":"ok","data":{"rrcs":{}}}"#,
            r#"{"status":"ok","data_call_status":"unsupported","data":{"rrcs":[]}}"#,
        ] {
            assert_eq!(
                summarize(bad.as_bytes(), addr, "4").unwrap_err(),
                "invalid_response"
            );
        }
        assert_eq!(ipv4(json!([])).unwrap_err(), "no_route");
        let peers = Value::Array(vec![json!({}); MAX_PEERS + 1]);
        assert_eq!(ipv4(peers).unwrap_err(), "response_limit");
    }
}
