//! These are network namespace defaults, not live per-interface settings.
use crate::{CheckResult, Row};
use std::fs::File;
use std::io::{self, Read};
use std::time::Instant;

const ITEMS: [(&str, &str); 3] = [
    ("congestion", "/proc/sys/net/ipv4/tcp_congestion_control"),
    (
        "available",
        "/proc/sys/net/ipv4/tcp_available_congestion_control",
    ),
    ("qdisc", "/proc/sys/net/core/default_qdisc"),
];

fn failure(error: io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::NotFound => "missing",
        io::ErrorKind::PermissionDenied => "denied",
        io::ErrorKind::Unsupported => "unsupported",
        _ => "invalid_data",
    }
}

fn parse(raw: &[u8], list: bool) -> CheckResult<String> {
    let text = std::str::from_utf8(raw).map_err(|_| "invalid_data")?;
    let mut tokens = vec![];
    for field in text.split_ascii_whitespace() {
        if !tokens.is_empty() && !list
            || field.len() > 32
            || !field.as_bytes()[0].is_ascii_alphanumeric()
            || !field
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
            return Err("invalid_data");
        }
        if !tokens.contains(&field) {
            tokens.push(field);
        }
    }
    let value = tokens.join(" ");
    if value.is_empty() || value.len() > 128 {
        return Err("invalid_data");
    }
    Ok(value)
}

fn read(path: &str, list: bool) -> CheckResult<String> {
    if !cfg!(target_os = "linux") {
        return Err("unsupported");
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(failure)?
        .take(4097)
        .read_to_end(&mut bytes)
        .map_err(failure)?;
    if bytes.len() > 4096 {
        return Err("invalid_data");
    }
    parse(&bytes, list)
}

pub(super) fn run(end: Instant) -> Vec<Row> {
    ITEMS
        .into_iter()
        .map(|(kind, path)| {
            let setting = if Instant::now() >= end {
                Err("deadline")
            } else {
                read(path, kind == "available")
            };
            match setting {
                Ok(value) => Row {
                    value: Some(value),
                    ..Row::new(kind, "system", "procfs", "none")
                },
                Err(e) => Row::new(kind, "system", "procfs", e),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_identifiers_and_bounded_read_only_values() {
        assert_eq!(
            parse(b"  reno cubic\tbbr reno\n", true).unwrap(),
            "reno cubic bbr"
        );
        assert_eq!(parse(b"fq_codel\n", false).unwrap(), "fq_codel");
        assert_eq!(parse(b"BBR-v3", false).unwrap(), "BBR-v3");
        for raw in [
            b"".as_slice(),
            b" ",
            b"bad|command",
            b"name=1",
            b"-leading",
            b"cubic bbr",
            b"1.1.1.1",
            b"aa\x00",
            b"\xff",
        ] {
            assert_eq!(parse(raw, false), Err("invalid_data"));
        }
        assert!(parse("a".repeat(33).as_bytes(), false).is_err());
        assert!(parse(
            (0..50)
                .map(|n| format!("p{n} "))
                .collect::<String>()
                .as_bytes(),
            true
        )
        .is_err());
    }
    #[test]
    fn expired_local_results_still_cover_every_item() {
        let rows = run(Instant::now());
        assert_eq!(
            rows.iter().map(|r| r.kind).collect::<Vec<_>>(),
            ["congestion", "available", "qdisc"]
        );
        assert!(rows
            .iter()
            .all(|r| r.status == "unavailable" && r.reason == "deadline" && r.value.is_none()));
        assert_eq!(failure(io::ErrorKind::NotFound.into()), "missing");
        assert_eq!(failure(io::ErrorKind::PermissionDenied.into()), "denied");
    }
}
