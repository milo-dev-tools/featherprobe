//! Network access is an explicit check selection, never a side effect of
//! reading local TCP settings. Peers and protocols live in the signed binary.
use serde_json::{json, Value};
use std::collections::HashSet;
use std::iter::Peekable;
use std::slice::Iter;

pub(super) const ID: &str = "featherprobe-netdiag";

pub(super) fn reviewed(doc: &Value) -> bool {
    let m = &doc["manifest"];
    m["id"] == ID
        && m["version"] == "0.1.0"
        && m["name"] == "网络环境诊断"
        && m["category"] == "network"
        && doc["metadata"]["author"] == "FeatherProbe"
        && doc["metadata"]["min_agent_version"] == "0.13.0"
        && doc.get("cost").is_none()
        && m["cache_ttl_sec"] == 120
        && m["permissions"] == json!(["system.read", "network.https", "network.stun"])
        && m["limits"]
            == json!({
                "timeout_sec":60,"memory_mib":32,"min_interval_sec":120,
                "stdout_bytes":16384,"stderr_bytes":1024
            })
        && m["parameters"]
            == json!({
                "checks":{"type":"enum_list","choices":["local","bgp","nat"],"default":["local"]},
                "ip":{"type":"enum","choices":["both","4","6"],"default":"both"}
            })
        && reviewed_layout(&doc["report"])
}

fn reviewed_layout(report: &Value) -> bool {
    let mut fields = report["fields"].clone();
    let Some(specs) = fields.as_object_mut() else {
        return false;
    };
    for spec in specs.values_mut() {
        let Some(map) = spec.as_object_mut() else {
            return false;
        };
        map.remove("label");
    }
    report["row_key"] == json!(["kind", "ip", "rank"])
        && report["min_rows"] == 1
        && report["max_rows"] == 13
        && fields
            == json!({
                "kind":{"type":"enum","choices":["congestion","available","qdisc","bgp","neighbor","nat"]},
                "ip":{"type":"enum","choices":["system","4","6"]},
                "rank":{"type":"integer","minimum":0,"maximum":3},
                "status":{"type":"enum","choices":["ok","partial","unavailable"]},
                "source":{"type":"enum","choices":["procfs","ipify","ripe","stun","cloudflare","google"]},
                "reason":{"type":"enum","choices":["none","missing","denied","invalid_data","unsupported",
                    "dns_failed","no_public_address","timeout","connection_failed","tls_error","http_error",
                    "rate_limited","invalid_response","response_limit","no_route","multiple_origins",
                    "no_neighbor","no_reply","single_reply","source_changed","local_unavailable","deadline"]},
                "value":{"type":"string","max_length":128,"nullable":true},
                "asn":{"type":"integer","minimum":1,"maximum":4294967294_u64,"nullable":true},
                "samples":{"type":"integer","minimum":0,"maximum":100000},
                "translation":{"type":"enum","choices":["unchanged","translated","unknown"],"nullable":true},
                "mapping":{"type":"enum","choices":["stable","changed","unknown"],"nullable":true}
            })
}

fn valid_setting(text: &str, list: bool) -> bool {
    let mut seen = HashSet::new();
    text.split(' ').all(|word| {
        (list || seen.is_empty())
            && (1..=32).contains(&word.len())
            && word.as_bytes()[0].is_ascii_alphanumeric()
            && word
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            && seen.insert(word)
    })
}

fn local(row: &Value, kind: &str) -> bool {
    row["kind"] == kind
        && row["ip"] == "system"
        && row["rank"] == 0
        && row["source"] == "procfs"
        && row["asn"].is_null()
        && row["samples"] == 0
        && row["translation"].is_null()
        && row["mapping"].is_null()
        && match row["status"].as_str() {
            Some("ok") => {
                row["reason"] == "none"
                    && row["value"]
                        .as_str()
                        .is_some_and(|s| valid_setting(s, kind == "available"))
            }
            Some("unavailable") => {
                row["value"].is_null()
                    && matches!(
                        row["reason"].as_str(),
                        Some("missing" | "denied" | "invalid_data" | "unsupported" | "deadline")
                    )
            }
            _ => false,
        }
}

fn public_asn(row: &Value) -> Option<u64> {
    row["asn"]
        .as_u64()
        .filter(|n| matches!(*n,1..=23455|23457..=64495|131072..=4199999999))
}

fn path_fields(row: &Value) -> bool {
    row["value"].is_null() && row["translation"].is_null() && row["mapping"].is_null()
}

fn bgp(row: &Value, rows: &mut Peekable<Iter<'_, Value>>) -> bool {
    if row["kind"] != "bgp" || !path_fields(row) {
        return false;
    }
    if row["status"] == "unavailable" {
        return row["asn"].is_null()
            && row["samples"] == 0
            && matches!(row["source"].as_str(), Some("ipify" | "ripe"))
            && match row["reason"].as_str() {
                Some("no_route" | "multiple_origins") => row["source"] == "ripe",
                Some(
                    "dns_failed" | "no_public_address" | "timeout" | "connection_failed"
                    | "tls_error" | "http_error" | "rate_limited" | "invalid_response"
                    | "response_limit" | "deadline",
                ) => true,
                _ => false,
            };
    }
    let (Some(origin), Some(mut remaining)) = (public_asn(row), row["samples"].as_u64()) else {
        return false;
    };
    if row["source"] != "ripe" || remaining == 0 {
        return false;
    }
    if row["status"] == "partial" {
        return row["reason"] == "no_neighbor";
    }
    if row["status"] != "ok" || row["reason"] != "none" {
        return false;
    }

    // A path contributes to only one adjacent AS. Limit the sum even
    // when the plugin reports only the top three distinct neighbors.
    let mut seen = HashSet::from([origin]);
    let mut previous = None;
    while let Some(peer) = rows.next_if(|r| r["kind"] == "neighbor") {
        let (Some(asn), Some(n)) = (public_asn(peer), peer["samples"].as_u64()) else {
            return false;
        };
        if peer["ip"] != row["ip"]
            || peer["rank"] != seen.len()
            || !path_fields(peer)
            || peer["source"] != "ripe"
            || peer["status"] != "ok"
            || peer["reason"] != "none"
            || n == 0
            || n > remaining
            || !seen.insert(asn)
            || previous.is_some_and(|(count, id)| n > count || (n == count && asn <= id))
        {
            return false;
        }
        previous = Some((n, asn));
        remaining -= n;
    }
    previous.is_some()
}

fn nat(row: &Value) -> bool {
    if row["kind"] != "nat" || !row["value"].is_null() || !row["asn"].is_null() {
        return false;
    }
    let known = matches!(
        row["translation"].as_str(),
        Some("unchanged" | "translated")
    );
    let unknown = row["translation"] == "unknown" && row["mapping"] == "unknown";
    match (
        row["status"].as_str(),
        row["reason"].as_str(),
        row["source"].as_str(),
    ) {
        (Some("ok"), Some("none"), Some("stun")) => {
            row["samples"] == 2
                && known
                && (row["mapping"] == "stable"
                    || row["mapping"] == "changed" && row["translation"] == "translated")
        }
        (Some("partial"), Some("single_reply"), Some("cloudflare" | "google")) => {
            row["samples"] == 1 && known && row["mapping"] == "unknown"
        }
        (Some("partial"), Some("source_changed"), Some("stun")) => row["samples"] == 2 && unknown,
        (
            Some("unavailable"),
            Some(
                "dns_failed" | "no_public_address" | "timeout" | "connection_failed"
                | "invalid_response" | "no_reply" | "local_unavailable" | "deadline",
            ),
            Some("stun"),
        ) => row["samples"] == 0 && unknown,
        _ => false,
    }
}

// Descriptor::report has already checked the exact row keys and individual
// field types. Bind the groups and their order to this run's selection.
pub(super) fn valid_rows(rows: &[Value], params: &Value) -> bool {
    let Some(checks) = params["checks"].as_array() else {
        return false;
    };
    let families: &[&str] = match params["ip"].as_str() {
        Some("both") => &["4", "6"],
        Some("4") => &["4"],
        Some("6") => &["6"],
        _ => return false,
    };
    let mut iter = rows.iter().peekable();
    for check in checks {
        if check == "local" {
            for kind in ["congestion", "available", "qdisc"] {
                if !iter.next().is_some_and(|r| local(r, kind)) {
                    return false;
                }
            }
            continue;
        }
        for &ip in families {
            let Some(row) = iter.next() else { return false };
            if row["ip"] != ip || row["rank"] != 0 {
                return false;
            }
            let valid = match check.as_str() {
                Some("bgp") => bgp(row, &mut iter),
                Some("nat") => nat(row),
                _ => false,
            };
            if !valid {
                return false;
            }
        }
    }
    iter.next().is_none()
}

#[cfg(test)]
mod tests;
