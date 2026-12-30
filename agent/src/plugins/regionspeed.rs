//! A fixed set of reviewed destinations. Only the signed plugin selects
//! hosts and enforces the payload cap. seccomp limits socket types, not peers.
use super::Result;
use serde_json::{json, Value};
use std::process::Command;

pub(super) const ID: &str = "featherprobe-regionspeed";
pub(super) const VERSION: &str = "0.1.0";
pub(super) const POOL_VERSION: &str = "0.2.0";
const COMMUNITY: [&str; 8] = [
    "community_hk",
    "community_tokyo",
    "community_sg",
    "community_la",
    "community_fra",
    "community_uk",
    "community_us",
    "community_fi",
];
const CONTROL_FAILURES: [&str; 5] = [
    "pilot_denied",
    "lease_invalid",
    "quota_exceeded",
    "node_busy",
    "pool_unavailable",
];
const NODE_FAILURES: [&str; 2] = ["ticket_rejected", "node_limited"];

pub(super) fn supported(version: &Value) -> bool {
    version == VERSION || version == POOL_VERSION
}

fn community(target: &Value) -> bool {
    target.as_str().is_some_and(|t| COMMUNITY.contains(&t))
}

// Only called after matching the signed descriptor and normalizing the parameters.
pub(super) fn community_download(v: &Value, params: &Value) -> bool {
    v["plugin"] == ID
        && v["version"] == POOL_VERSION
        && params["targets"]
            .as_array()
            .is_some_and(|targets| targets.len() == 1 && community(&targets[0]))
        && params["direction"] == "download"
        && matches!(params["ip"].as_str(), Some("auto" | "4"))
}

const TARGETS: [&str; 7] = [
    "cloudflare",
    "tokyo",
    "frankfurt",
    "los_angeles",
    "cn_north",
    "cn_east",
    "cn_south",
];
const LOCAL: [(&str, &str); 3] = [
    ("cn_north", "FEATHERPROBE_SPEED_CN_NORTH"),
    ("cn_east", "FEATHERPROBE_SPEED_CN_EAST"),
    ("cn_south", "FEATHERPROBE_SPEED_CN_SOUTH"),
];
const MIB: u64 = 1 << 20;
const MAX_MIB: u64 = 100;
const TIMEOUT_MS: u64 = 90_000;

pub(super) fn reviewed(doc: &Value) -> bool {
    let m = &doc["manifest"];
    let pool = m["version"] == POOL_VERSION;
    let mut targets = TARGETS.to_vec();
    let mut limits = json!({
        "timeout_sec":TIMEOUT_MS/1000,"memory_mib":32,"min_interval_sec":600,
        "stdout_bytes":16384,"stderr_bytes":1024
    });
    if pool {
        targets.extend(COMMUNITY);
        limits["community_min_interval_sec"] = json!(0);
    }
    m["id"] == ID
        && supported(&m["version"])
        && m["name"] == "分地区测速"
        && m["category"] == "network"
        && doc["metadata"]["author"] == "FeatherProbe"
        && doc["metadata"]["min_agent_version"] == if pool { "0.16.0" } else { "0.13.0" }
        && m["cache_ttl_sec"] == 0
        && m["permissions"] == json!(["network.bulk"])
        && doc["cost"] == json!({"network_bytes":MAX_MIB * MIB})
        && m["limits"] == limits
        && m["parameters"]
            == json!({
                "targets":{"type":"enum_list","choices":targets,"default":["cloudflare"]},
                "direction":{"type":"enum","choices":["both","download","upload"],"default":"both"},
                "ip":{"type":"enum","choices":["auto","4","6"],"default":"auto"},
                "network_mib":{"type":"integer","minimum":10,"maximum":MAX_MIB,"default":10}
            })
        && reviewed_layout(&doc["report"], &targets, pool)
}

fn reviewed_layout(report: &Value, targets: &[&str], pool: bool) -> bool {
    let mut reasons = vec![
        "none",
        "dns_failed",
        "no_public_address",
        "timeout",
        "connection_failed",
        "tls_error",
        "http_error",
        "invalid_response",
        "transfer_failed",
        "unavailable",
    ];
    if pool {
        reasons.extend(CONTROL_FAILURES);
        reasons.extend(NODE_FAILURES);
    }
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
    report["row_key"] == json!(["target", "direction"])
        && report["min_rows"] == 1
        && report["max_rows"] == TARGETS.len() * 2
        && fields
            == json!({
                "target":{"type":"enum","choices":targets},
                "direction":{"type":"enum","choices":["download","upload"]},
                "ip":{"type":"enum","choices":["4","6","unknown"]},
                "status":{"type":"enum","choices":["ok","partial","failed"]},
                "reason":{"type":"enum","choices":reasons},
                "samples":{"type":"integer","minimum":0,"maximum":MAX_MIB.div_ceil(8),"unit":"count"},
                "bytes":{"type":"integer","minimum":0,"maximum":MAX_MIB * MIB,"unit":"bytes"},
                "elapsed_ms":{"type":"integer","minimum":0,"maximum":TIMEOUT_MS,"unit":"ms"},
                "mbps":{"type":"number","minimum":0,"maximum":1000000000000_u64,"nullable":true}
            })
}

// Each optional endpoint is a host owned or approved by this node's
// operator. Do not copy any other environment variables or read panel data.
fn valid_host(host: &str) -> bool {
    let Some((_, tld)) = host.rsplit_once('.') else {
        return false;
    };
    host.len() <= 253
        && tld.len() >= 2
        && tld.bytes().all(|b| b.is_ascii_lowercase())
        && !matches!(
            tld,
            "local" | "internal" | "localhost" | "invalid" | "test" | "example" | "onion"
        )
        && host != "home.arpa"
        && !host.ends_with(".home.arpa")
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

pub(super) fn configure(cmd: &mut Command, params: &Value) {
    configure_with(cmd, params, |key| std::env::var(key).ok());
}

fn configure_with(cmd: &mut Command, params: &Value, read: impl Fn(&str) -> Option<String>) {
    let Some(targets) = params["targets"].as_array() else {
        return;
    };
    for (target, key) in LOCAL {
        if targets.iter().any(|t| t == target) {
            if let Some(host) = read(key).filter(|s| valid_host(s)) {
                cmd.env(key, host);
            }
        }
    }
}

fn directions(params: &Value) -> Result<&'static [&'static str]> {
    match params["direction"].as_str() {
        Some("both") => Ok(&["download", "upload"]),
        Some("download") => Ok(&["download"]),
        Some("upload") => Ok(&["upload"]),
        _ => Err("invalid_params"),
    }
}

pub(super) fn network_bytes(params: &Value) -> Result<u64> {
    let targets = params["targets"].as_array().ok_or("invalid_params")?;
    if targets.iter().any(community)
        && (targets.len() != 1
            || params["direction"] != "download"
            || !matches!(params["ip"].as_str(), Some("auto" | "4")))
    {
        return Err("invalid_params");
    }
    let rows = targets.len() * directions(params)?.len();
    params["network_mib"]
        .as_u64()
        .filter(|mib| (10..=MAX_MIB).contains(mib) && rows > 0 && rows as u64 <= *mib)
        .map(|mib| mib * MIB)
        .ok_or("invalid_params")
}

// Divide whole MiB evenly. A failed sample can consume some or all of
// its own allowance, but cannot borrow from the next sample or direction.
fn valid_transfer(row: &Value, mib: u64, ip: &Value) -> bool {
    let planned = mib.div_ceil(8).max(mib.min(3));
    let [Some(done), Some(bytes), Some(elapsed)] =
        ["samples", "bytes", "elapsed_ms"].map(|k| row[k].as_u64())
    else {
        return false;
    };
    let expected = |n: u64| (mib / planned * n + n.min(mib % planned)) * MIB;
    if done > planned || !(expected(done)..=expected((done + 1).min(planned))).contains(&bytes) {
        return false;
    }
    let status = if done == planned {
        "ok"
    } else if done == 0 {
        "failed"
    } else {
        "partial"
    };
    let pool = community(&row["target"]);
    if (pool && row["ip"] == "6")
        || row["status"] != status
        || (row["reason"] == "none") != (done == planned)
        || (bytes > 0 && (elapsed == 0 || row["ip"] == "unknown"))
        || (ip != "auto" && row["ip"] != "unknown" && row["ip"] != *ip)
        || (row["reason"] == "unavailable" && !LOCAL.iter().any(|(t, _)| row["target"] == *t))
        || match row["reason"].as_str() {
            Some("dns_failed" | "no_public_address" | "unavailable") => row["ip"] != "unknown",
            Some(reason) if CONTROL_FAILURES.contains(&reason) => !pool || row["ip"] != "unknown",
            Some(reason) if NODE_FAILURES.contains(&reason) => !pool || row["ip"] != "4",
            Some("timeout") => false,
            _ => row["ip"] == "unknown",
        }
    {
        return false;
    }
    if done == 0 {
        row["mbps"].is_null()
    } else {
        row["mbps"].as_f64().is_some_and(|v| v > 0.)
    }
}

pub(super) fn valid_rows(rows: &[Value], params: &Value, duration_ms: u64) -> bool {
    let Some(targets) = params["targets"].as_array() else {
        return false;
    };
    let Ok(directions) = directions(params) else {
        return false;
    };
    if duration_ms > TIMEOUT_MS || rows.is_empty() || rows.len() != targets.len() * directions.len()
    {
        return false;
    }
    let Ok(bytes) = network_bytes(params) else {
        return false;
    };
    let mib = bytes / MIB / rows.len() as u64;
    let mut remaining = duration_ms;
    mib > 0
        && rows.iter().enumerate().all(|(i, row)| {
            let Some(next) = row["elapsed_ms"]
                .as_u64()
                .and_then(|ms| remaining.checked_sub(ms))
            else {
                return false;
            };
            remaining = next;
            row["target"] == targets[i / directions.len()]
                && row["direction"] == directions[i % directions.len()]
                && (i % directions.len() == 0 || row["ip"] == rows[i - 1]["ip"])
                && valid_transfer(row, mib, &params["ip"])
        })
}

#[cfg(test)]
mod tests;
