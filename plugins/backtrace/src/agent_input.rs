//! One-way Agent input. No addresses from stdin are ever used for probing.
use super::{row, Ipv4Addr, Networks, Options, Reply, Row};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::io::Read;

const INPUT_LIMIT: usize = 65_536;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Sample<'a> {
    target: &'a str,
    hop: u8,
    status: &'a str,
    // Both keys must be present even when the observation is null.
    #[serde(deserialize_with = "Option::deserialize")]
    address: Option<Ipv4Addr>,
    #[serde(deserialize_with = "Option::deserialize")]
    rtt_ms: Option<f64>,
}

impl Sample<'_> {
    fn reply(&self, destination: Ipv4Addr) -> Option<Reply> {
        if self.address.is_some() != self.rtt_ms.is_some()
            || self
                .rtt_ms
                .is_some_and(|ms| !(0.0..=150_000.).contains(&ms))
            || self
                .address
                .is_some_and(|ip| ip.is_unspecified() || ip.is_multicast() || ip.is_broadcast())
        {
            return None;
        }
        Some(match (self.status, self.address) {
            ("hop", Some(ip)) => Reply::Hop(ip),
            ("reached", Some(ip)) if ip == destination => Reply::Reached,
            ("unreachable", router) => Reply::Unreachable(router),
            ("unavailable", None) => Reply::Unavailable,
            ("timeout", None) => Reply::Timeout,
            ("unknown", None) => Reply::Unknown,
            _ => return None,
        })
    }
}

pub(super) fn read<'a>(
    input: impl Read,
    options: &Options,
    networks: &'a Networks,
) -> Option<Vec<Row<'a>>> {
    let mut bytes = Vec::new();
    input
        .take(INPUT_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > INPUT_LIMIT {
        return None;
    }
    // Keep the wire representation until validation. Deriving Deserialize
    // for a struct also allows positional arrays, while Value loses duplicate keys.
    let samples: Vec<&RawValue> = serde_json::from_slice(&bytes).ok()?;
    let max_rows = options.targets.len() * usize::from(options.max_hops);
    if !(options.targets.len()..=max_rows).contains(&samples.len()) {
        return None;
    }
    let mut rows = Vec::with_capacity(samples.len());
    let mut samples = samples.into_iter();
    for &target in &options.targets {
        for hop in 1..=options.max_hops {
            let raw = samples.next()?.get();
            if !raw.starts_with('{') {
                return None;
            }
            let sample: Sample = serde_json::from_str(raw).ok()?;
            if sample.target != target.0 || sample.hop != hop {
                return None;
            }
            let reply = sample.reply(target.1)?;
            rows.push(row(
                target,
                hop,
                reply,
                sample.rtt_ms.unwrap_or_default(),
                networks,
            ));
            if reply.terminal() {
                break;
            }
        }
    }
    samples.next().is_none().then_some(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse;
    use serde_json::json;

    #[test]
    fn matches_selected_targets_and_computes_lines_locally() {
        let options = parse(&["--targets", "gz_ct,bj_ct,bj_cu,sh_cm", "--max-hops", "3"]).unwrap();
        let table = Networks::load().unwrap();
        let data = br#"[
          {"target":"gz_ct","hop":1,"status":"hop","address":"202.97.40.101","rtt_ms":1.25},
          {"target":"gz_ct","hop":2,"status":"timeout","address":null,"rtt_ms":null},
          {"target":"gz_ct","hop":3,"status":"reached","address":"202.96.128.86","rtt_ms":5},
          {"target":"bj_ct","hop":1,"status":"unavailable","address":null,"rtt_ms":null},
          {"target":"bj_cu","hop":1,"status":"unknown","address":null,"rtt_ms":null},
          {"target":"bj_cu","hop":2,"status":"unreachable","address":"10.1.1.1","rtt_ms":2},
          {"target":"sh_cm","hop":1,"status":"unreachable","address":null,"rtt_ms":null}
        ]"#;
        let rows = read(&data[..], &options, &table).unwrap();
        assert_eq!(rows.len(), 7);
        assert_eq!(rows[0].asn, Some(4134));
        assert_eq!(rows[0].rtt_ms, Some(1.25));
        assert_eq!(rows[0].line, "ct163");
        assert_eq!(rows[2].asn, Some(4134));
        assert!(rows[1..].iter().all(|r| r.line == "unknown"));
        assert!(rows[6].address.is_none());
    }

    #[test]
    fn requires_complete_ordered_paths_and_strict_objects() {
        let options = parse(&["--targets", "gz_ct", "--max-hops", "2"]).unwrap();
        let table = Networks::load().unwrap();
        let valid = |raw: &str| read(raw.as_bytes(), &options, &table).is_some();
        let reached = json!({"target":"gz_ct","hop":1,"address":"202.96.128.86","rtt_ms":1,"status":"reached"});
        let timeout =
            json!({"target":"gz_ct","hop":1,"address":null,"rtt_ms":null,"status":"timeout"});
        let mut last = timeout.clone();
        last["hop"] = json!(2);
        assert!(valid(&json!([timeout, last]).to_string()));
        for bad in [
            json!([]),
            json!([timeout]),
            json!([last]),
            json!([timeout, timeout]),
            json!([reached, last]),
            json!([timeout, last, last]),
            json!([["gz_ct", 1, "reached", "202.96.128.86", 1]]),
        ] {
            assert!(!valid(&bad.to_string()), "{bad}");
        }
        for (key, value) in [
            ("address", json!("192.0.2.1")),
            ("rtt_ms", json!(-1)),
            ("rtt_ms", json!(150001)),
            ("target", json!("bj_ct")),
            ("hop", json!(0)),
            ("status", json!("done")),
            ("status", json!("unavailable")),
            ("asn", json!(4134)),
            ("line", json!("ct163")),
        ] {
            let mut bad = reached.clone();
            bad[key] = value;
            assert!(!valid(&json!([bad]).to_string()), "{key}");
        }
        let ok =
            r#"[{"target":"gz_ct","hop":1,"address":null,"rtt_ms":null,"status":"unavailable"}]"#;
        assert!(valid(ok));
        for bad in [
            String::new(),
            ok[..ok.len() - 1].into(),
            format!("{ok}[]"),
            ok.replace("\"address\":null,", ""),
            ok.replace("\"rtt_ms\":null,", ""),
            ok.replace("\"rtt_ms\":null", "\"rtt_ms\":0"),
            ok.replace("\"hop\":1", "\"hop\":1,\"hop\":1"),
        ] {
            assert!(!valid(&bad), "{bad}");
        }
        let padded = ok.to_owned() + &" ".repeat(INPUT_LIMIT - ok.len());
        assert!(valid(&padded));
        assert!(!valid(&(padded + " ")));
    }

    #[test]
    fn accepts_full_hop_budget() {
        let options = parse(&[]).unwrap();
        let table = Networks::load().unwrap();
        let samples: Vec<_> = options.targets.iter().flat_map(|&(target, _)| {
            (1..=options.max_hops).map(move |hop| {
                json!({"target":target,"hop":hop,"address":"192.0.2.1","rtt_ms":0.75,"status":"hop"})
            })
        }).collect();
        let input = serde_json::to_vec(&samples).unwrap();
        assert_eq!(read(&input[..], &options, &table).unwrap().len(), 390);
    }
}
