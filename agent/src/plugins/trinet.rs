//! A single reviewed TCP-connect program, not a general network permission.
//! Its signed implementation fixes the DNS suffix and port and filters the
//! returned addresses. seccomp restricts socket types, not remote destinations.
use serde_json::{json, Value};

pub(super) const ID: &str = "featherprobe-trinet";
const REGIONS: [&str; 31] = [
    "bj", "tj", "he", "sx", "nm", "ln", "jl", "hl", "sh", "js", "zj", "ah", "fj", "jx", "sd", "ha",
    "hb", "hn", "gd", "gx", "hi", "cq", "sc", "gz", "yn", "xz", "sn", "gs", "qh", "nx", "xj",
];
const CARRIERS: [&str; 3] = ["ct", "cu", "cm"];

pub(super) fn reviewed(doc: &Value) -> bool {
    let m = &doc["manifest"];
    m["id"] == ID
        && m["version"] == "0.1.0"
        && m["name"] == "全国三网质量"
        && m["category"] == "network"
        && doc["metadata"]["author"] == "FeatherProbe"
        && doc["metadata"]["min_agent_version"] == "0.13.0"
        && doc.get("cost").is_none()
        && m["permissions"] == json!(["network.tcp_connect"])
        && m["cache_ttl_sec"] == 120
        && m["limits"]
            == json!({
                "timeout_sec":120,"memory_mib":32,"min_interval_sec":300,
                "stdout_bytes":32768,"stderr_bytes":1024
            })
        && m["parameters"]
            == json!({
                "regions":{"type":"enum_list","choices":REGIONS,"default":["bj","sh","gd"]},
                "carriers":{"type":"enum_list","choices":CARRIERS,"default":CARRIERS},
                "ip":{"type":"enum","choices":["4","6"],"default":"4"},
                "samples":{"type":"integer","minimum":3,"maximum":5,"default":3}
            })
}

// The generic validator checks individual field types and unique row keys.
// This report additionally covers a cross product, with no address or
// arbitrary text fields allowed to leave the node.
pub(super) fn valid_rows(rows: &[Value], params: &Value) -> bool {
    let (Some(regions), Some(carriers), Some(samples)) = (
        params["regions"].as_array(),
        params["carriers"].as_array(),
        params["samples"].as_u64(),
    ) else {
        return false;
    };
    if !(3..=5).contains(&samples)
        || rows.len() != regions.len() * carriers.len()
        || rows.is_empty()
    {
        return false;
    }
    rows.iter().enumerate().all(|(i, row)| {
        row.as_object().is_some_and(|o| o.len() == 13)
            && row["region"] == regions[i / carriers.len()]
            && row["carrier"] == carriers[i % carriers.len()]
            && row["ip"] == params["ip"]
            && valid_measurement(row, samples)
    })
}

fn valid_measurement(row: &Value, samples: u64) -> bool {
    let [Some(attempts), Some(ok), Some(timeouts), Some(refused), Some(unreachable)] = [
        "attempts",
        "successful",
        "timeouts",
        "refused",
        "unreachable",
    ]
    .map(|k| row[k].as_u64().filter(|n| *n <= samples)) else {
        return false;
    };
    if ok + timeouts + refused + unreachable != attempts {
        return false;
    }
    if ok == 0 {
        if !["min_ms", "median_ms", "max_ms", "jitter_ms"]
            .iter()
            .all(|&k| row.get(k).is_some_and(Value::is_null))
        {
            return false;
        }
        return match row["status"].as_str() {
            Some("dns_failed" | "no_public_address") => attempts == 0,
            Some("timeout") => timeouts == samples,
            Some("unreachable") => unreachable == samples,
            Some("refused") => refused == samples,
            Some("deadline") => attempts < samples,
            Some("unavailable") => {
                attempts < samples || timeouts.max(refused).max(unreachable) < attempts
            }
            _ => false,
        };
    }
    let [Some(min), Some(mid), Some(max)] = ["min_ms", "median_ms", "max_ms"]
        .map(|k| row[k].as_f64().filter(|v| (0.0..=120_000.0).contains(v)))
    else {
        return false;
    };
    let expected = if ok == samples { "ok" } else { "partial" };
    if row["status"] != expected || min > mid || mid > max {
        return false;
    }
    if ok == 1 {
        return min == max && row.get("jitter_ms").is_some_and(Value::is_null);
    }
    // The extrema, median and mean absolute differences are rounded to
    // hundredths independently. Allow one rounding step plus FP tolerance.
    const EPSILON: f64 = 0.011;
    let range = max - min;
    row["jitter_ms"].as_f64().is_some_and(|j| {
        (0.0..=range + EPSILON).contains(&j)
            && (ok != 2
                || ((j - range).abs() <= EPSILON && (mid - (min + max) / 2.).abs() <= EPSILON))
    })
}

#[cfg(test)]
mod tests;
