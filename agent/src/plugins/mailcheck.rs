//! SMTP is reserved for the signed mailcheck binary. Its peers and ports are
//! fixed in the binary. It runs with the ordinary HTTPS socket filter.
use serde_json::{json, Value};

pub(super) const ID: &str = "featherprobe-mailcheck";

pub(super) fn reviewed(doc: &Value) -> bool {
    let m = &doc["manifest"];
    m["id"] == ID
        && m["version"] == "0.1.0"
        && m["name"] == "邮件可用性"
        && m["category"] == "network"
        && doc["metadata"]["author"] == "FeatherProbe"
        && doc["metadata"]["min_agent_version"] == "0.13.0"
        && doc.get("cost").is_none()
        && m["cache_ttl_sec"] == 300
        && m["permissions"] == json!(["network.https", "network.smtp"])
        && m["limits"]
            == json!({
                "timeout_sec":60,"memory_mib":32,"min_interval_sec":300,
                "stdout_bytes":16384,"stderr_bytes":1024
            })
        && m["parameters"]
            == json!({
                "checks":{"type":"enum_list","choices":["smtp","dns","reputation"],"default":["smtp"]},
                "ip":{"type":"enum","choices":["4","6","both"],"default":"4"}
            })
        && reviewed_layout(&doc["report"])
}

fn reviewed_layout(report: &Value) -> bool {
    let mut layout = report.clone();
    let Some(fields) = layout.get_mut("fields").and_then(Value::as_object_mut) else {
        return false;
    };
    for spec in fields.values_mut() {
        let Some(map) = spec.as_object_mut() else {
            return false;
        };
        map.remove("label");
    }
    layout
        == json!({
            "row_key":["kind","ip"],"min_rows":1,"max_rows":10,
            "fields":{
                "kind":{"type":"enum","choices":["office25","gmail465","office587","dns","reputation"]},
                "ip":{"type":"enum","choices":["4","6"]},
                "status":{"type":"enum","choices":["ok","notice","partial","unavailable"]},
                "source":{"type":"enum","choices":["office","gmail","ipify","google","ipto"]},
                "reason":{"type":"enum","choices":["none","dns_failed","no_public_address","timeout","refused",
                    "connection_failed","tls_error","no_greeting","invalid_response","smtp_temporary",
                    "smtp_rejected","http_error","rate_limited","response_limit","address_mismatch",
                    "dns_error","no_ptr","forward_mismatch","multiple_ptr","incomplete","flagged","deadline"]},
                "tcp_ms":{"type":"integer","minimum":0,"maximum":60000,"nullable":true},
                "tls":{"type":"enum","choices":["verified","failed"],"nullable":true},
                "code":{"type":"integer","minimum":100,"maximum":599,"nullable":true},
                "ptr":{"type":"enum","choices":["confirmed","mismatch","missing","unverified"],"nullable":true},
                "blocklist":{"type":"enum","choices":["hit","clear","unknown"],"nullable":true},
                "abuse":{"type":"enum","choices":["hit","clear","unknown"],"nullable":true}
            }
        })
}

fn outcome(row: &Value, status: &str, reason: &str) -> bool {
    row["status"] == status && row["reason"] == reason
}

fn smtp(row: &Value, kind: &str) -> bool {
    let implicit_tls = kind == "gmail465";
    if row["kind"] != kind
        || row["source"] != (if implicit_tls { "gmail" } else { "office" })
        || !row["ptr"].is_null()
        || !row["blocklist"].is_null()
        || !row["abuse"].is_null()
    {
        return false;
    }
    if row["tcp_ms"].is_null() {
        return row["code"].is_null()
            && row["tls"].is_null()
            && row["status"] == "unavailable"
            && matches!(
                row["reason"].as_str(),
                Some(
                    "dns_failed"
                        | "no_public_address"
                        | "timeout"
                        | "refused"
                        | "connection_failed"
                        | "deadline"
                )
            );
    }
    if implicit_tls {
        if row["tls"] == "failed" {
            return row["code"].is_null()
                && row["status"] == "partial"
                && matches!(
                    row["reason"].as_str(),
                    Some("tls_error" | "timeout" | "deadline")
                );
        }
        if row["tls"] != "verified" {
            return false;
        }
    } else if !row["tls"].is_null() {
        return false;
    }
    match row["code"].as_u64() {
        Some(220) => outcome(row, "ok", "none"),
        Some(400..=499) => outcome(row, "notice", "smtp_temporary"),
        Some(500..=599) => outcome(row, "notice", "smtp_rejected"),
        None => {
            row["status"] == "partial"
                && matches!(
                    row["reason"].as_str(),
                    Some(
                        "no_greeting"
                            | "timeout"
                            | "invalid_response"
                            | "connection_failed"
                            | "deadline"
                    )
                )
        }
        _ => false,
    }
}

fn https_failure(row: &Value) -> bool {
    matches!(
        row["reason"].as_str(),
        Some(
            "dns_failed"
                | "no_public_address"
                | "timeout"
                | "connection_failed"
                | "tls_error"
                | "http_error"
                | "rate_limited"
                | "invalid_response"
                | "response_limit"
                | "deadline"
        )
    )
}

fn dns(row: &Value) -> bool {
    if row["source"] != "google" || !row["blocklist"].is_null() || !row["abuse"].is_null() {
        return false;
    }
    let failure = https_failure(row) || row["reason"] == "dns_error";
    match row["ptr"].as_str() {
        Some("confirmed") => outcome(row, "ok", "none"),
        Some("missing") => outcome(row, "notice", "no_ptr"),
        Some("mismatch") => outcome(row, "notice", "forward_mismatch"),
        Some("unverified") => {
            row["status"] == "partial" && (failure || row["reason"] == "multiple_ptr")
        }
        None => row["status"] == "unavailable" && failure,
        _ => false,
    }
}

fn reputation(row: &Value) -> bool {
    if row["source"] != "ipto" || !row["ptr"].is_null() {
        return false;
    }
    let signals = [&row["abuse"], &row["blocklist"]];
    if row["status"] == "unavailable" {
        return signals.iter().all(|v| v.is_null())
            && (https_failure(row) || row["reason"] == "address_mismatch");
    }
    if signals
        .iter()
        .any(|v| v.is_null() || (row["ip"] == "6" && *v == "clear"))
    {
        return false;
    }
    if signals.iter().any(|v| *v == "hit") {
        outcome(row, "notice", "flagged")
    } else if signals.iter().any(|v| *v == "unknown") {
        outcome(row, "partial", "incomplete")
    } else {
        outcome(row, "ok", "none")
    }
}

fn lookup(row: &Value, check: &str) -> bool {
    if row["kind"] != check
        || !row["tcp_ms"].is_null()
        || !row["tls"].is_null()
        || !row["code"].is_null()
    {
        return false;
    }
    if row["source"] == "ipify" {
        return row["ptr"].is_null()
            && row["blocklist"].is_null()
            && row["abuse"].is_null()
            && row["status"] == "unavailable"
            && https_failure(row);
    }
    match check {
        "dns" => dns(row),
        "reputation" => reputation(row),
        _ => false,
    }
}

// The descriptor already checked exact keys, types, ranges and uniqueness.
// Bind every observation to the requested order and its supporting evidence.
pub(super) fn valid_rows(rows: &[Value], params: &Value, duration_ms: u64) -> bool {
    let Some(checks) = params["checks"].as_array() else {
        return false;
    };
    let families: &[&str] = match params["ip"].as_str() {
        Some("4") => &["4"],
        Some("6") => &["6"],
        Some("both") => &["4", "6"],
        _ => return false,
    };
    let tcp_ms: u64 = rows.iter().filter_map(|r| r["tcp_ms"].as_u64()).sum();
    if duration_ms > 60_000 || tcp_ms > duration_ms {
        return false;
    }
    let mut iter = rows.iter();
    let mut previous = [None::<&Value>; 2];
    for check in checks {
        for (index, &ip) in families.iter().enumerate() {
            match check.as_str() {
                Some("smtp") => {
                    for kind in ["office25", "gmail465", "office587"] {
                        if !iter
                            .next()
                            .is_some_and(|row| row["ip"] == ip && smtp(row, kind))
                        {
                            return false;
                        }
                    }
                }
                Some(kind @ ("dns" | "reputation")) => {
                    let Some(row) = iter.next() else { return false };
                    if row["ip"] != ip || !lookup(row, kind) {
                        return false;
                    }
                    // Both lookups share one ipify result per family, including failures.
                    if let Some(other) = previous[index] {
                        if (other["source"] == "ipify" || row["source"] == "ipify")
                            && (other["source"] != row["source"]
                                || other["reason"] != row["reason"])
                        {
                            return false;
                        }
                    }
                    previous[index] = Some(row);
                }
                _ => return false,
            }
        }
    }
    iter.next().is_none()
}

#[cfg(test)]
mod tests;
