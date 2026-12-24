//! Read-only security inspection. No commands, no network, no writes.
//!
//! The generic executor runs plugins as UID/GID 65534 with a seccomp filter
//! that forbids file writes and (without a network permission) sockets.
//! Anything this process cannot read as that identity -- typically
//! /var/log/auth.log and /var/log/secure (root:adm 0640), journald, and
//! firewall rules (root only) -- is reported as `unavailable` with a reason
//! category instead of being guessed. Only bounded reads of plain files and
//! /proc are used; no external program is ever executed.

use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::net::IpAddr;
use std::path::Path;
use std::process::ExitCode;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_STDOUT: usize = 16_384;
const LOG_TAIL_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PROCESSES: usize = 8_192;
const MAX_FD_SCANNED: usize = 65_536;
const MAX_LISTEN_ROWS: usize = 64;
const MAX_TOP_SOURCES: usize = 10;
const MAX_SOURCES: usize = 16_384;
const MAX_INODES_PER_ENTRY: usize = 8;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Detail {
    Summary,
    Full,
}

fn parse_args(args: &[&str]) -> Option<(u32, Detail)> {
    let (mut hours, mut detail) = (None, None);
    for pair in args.chunks(2) {
        match *pair {
            ["--hours", s] if hours.is_none() => {
                // Decimal without leading zeros, matching the manifest range.
                if s.is_empty()
                    || !s.bytes().all(|b| b.is_ascii_digit())
                    || (s.len() > 1 && s.starts_with('0'))
                {
                    return None;
                }
                let value: u32 = s.parse().ok()?;
                if !(1..=168).contains(&value) {
                    return None;
                }
                hours = Some(value);
            }
            ["--detail", "summary"] if detail.is_none() => detail = Some(Detail::Summary),
            ["--detail", "full"] if detail.is_none() => detail = Some(Detail::Full),
            _ => return None,
        }
    }
    Some((hours.unwrap_or(24), detail.unwrap_or(Detail::Summary)))
}

// ---------------------------------------------------------------------------
// Report rows
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone)]
struct Row {
    kind: &'static str,
    rank: usize,
    label: Option<String>,
    value: Option<u64>,
    status: &'static str,
    detail: Option<String>,
}

fn clean(text: &str, max_chars: usize) -> String {
    // The standard forbids control characters and direction override /
    // isolate controls in report strings; process names and distro IDs
    // are the only free-form inputs, so strip both classes here.
    text.chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(max_chars)
        .collect()
}

fn row(
    kind: &'static str,
    rank: usize,
    label: Option<String>,
    value: Option<u64>,
    status: &'static str,
    detail: Option<String>,
) -> Row {
    Row {
        kind,
        rank,
        label: label.map(|s| clean(&s, 64)),
        value: value.filter(|v| *v <= 1_000_000_000),
        status,
        detail: detail.map(|s| clean(&s, 128)),
    }
}

#[derive(Serialize)]
struct Report {
    schema_version: u8,
    plugin: &'static str,
    version: &'static str,
    checked_at_ms: u128,
    duration_ms: u128,
    results: Vec<Row>,
}

/// Serialize to one line within the stdout budget, dropping detail rows
/// (listen ports first, then SSH top sources) before ever touching a
/// fixed row.
fn encode(mut report: Report) -> Option<String> {
    loop {
        let line = serde_json::to_string(&report).ok()?;
        if line.len() + 1 <= MAX_STDOUT {
            return Some(line);
        }
        let pos = report
            .results
            .iter()
            .rposition(|r| r.kind == "listen_port")
            .or_else(|| report.results.iter().rposition(|r| r.kind == "ssh_top"))?;
        if report.results[pos].kind == "listen_port" {
            // Keep the truncation row truthful about rows dropped here,
            // not only about rows beyond the listing cap.
            if let Some(truncated) = report
                .results
                .iter_mut()
                .find(|r| r.kind == "listen_truncated")
            {
                if let Some(value) = truncated.value {
                    truncated.value = Some(value + 1);
                    truncated.status = "notice";
                    if truncated.detail.is_none() {
                        truncated.detail = Some("报告超长，部分监听项未列出".to_string());
                    }
                }
            }
        }
        report.results.remove(pos);
    }
}

// ---------------------------------------------------------------------------
// Time helpers (no date crate; civil-date conversion after Hinnant)
// ---------------------------------------------------------------------------

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((m + 9) % 12) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn valid_date(y: i64, m: u32, d: u32) -> bool {
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    (1..=12).contains(&m) && d >= 1 && d <= days[(m - 1) as usize]
}

fn parse_hms(text: &str) -> Option<i64> {
    let mut parts = text.split(':');
    let h: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let s: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some()
        || !(0..24).contains(&h)
        || !(0..60).contains(&m)
        || !(0..=60).contains(&s)
    {
        return None;
    }
    Some(h * 3600 + m * 60 + s)
}

/// Parse a syslog line timestamp to Unix seconds. Supports ISO 8601
/// (with optional offset) and the traditional `Dec 22 18:04:50` form,
/// which carries no year or zone: the local offset from /etc/localtime is
/// applied and the year is inferred against `now`.
fn parse_log_timestamp(line: &str, now: i64, local_offset: i64) -> Option<i64> {
    let bytes = line.as_bytes();
    if bytes.len() >= 19
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && (bytes[10] == b'T' || bytes[10] == b' ')
        && bytes[13] == b':'
        && bytes[16] == b':'
    {
        let y: i64 = line.get(0..4)?.parse().ok()?;
        let mo: u32 = line.get(5..7)?.parse().ok()?;
        let d: u32 = line.get(8..10)?.parse().ok()?;
        if !valid_date(y, mo, d) {
            return None;
        }
        let secs = parse_hms(line.get(11..19)?)?;
        let rest = &line[19..];
        let rest = if let Some(frac) = rest.strip_prefix('.') {
            let digits = frac.bytes().take_while(|b| b.is_ascii_digit()).count();
            if digits == 0 {
                return None;
            }
            &frac[digits..]
        } else {
            rest
        };
        let offset = if rest.starts_with('Z') || rest.starts_with('z') {
            0
        } else if rest.starts_with('+') || rest.starts_with('-') {
            let sign = if rest.starts_with('-') { -1 } else { 1 };
            let body: String = rest[1..]
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == ':')
                .collect();
            let digits: String = body.chars().filter(|c| c.is_ascii_digit()).collect();
            if digits.len() != 4 {
                return None;
            }
            let oh: i64 = digits[0..2].parse().ok()?;
            let om: i64 = digits[2..4].parse().ok()?;
            if oh > 14 || om > 59 {
                return None;
            }
            sign * (oh * 3600 + om * 60)
        } else {
            local_offset
        };
        return Some(days_from_civil(y, mo, d) * 86_400 + secs - offset);
    }
    // Traditional form: "Dec 22 18:04:50 host sshd[..]: ..."
    let mut tokens = line.split_whitespace();
    let month = match tokens.next()? {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let day: u32 = tokens.next()?.parse().ok()?;
    let secs = parse_hms(tokens.next()?)?;
    let (year, _, _) = civil_from_days((now + local_offset).div_euclid(86_400));
    // Feb 29 in a non-leap current year belongs to the previous leap year;
    // days_from_civil would silently roll it into Mar 1 of this year.
    let year = if valid_date(year, month, day) {
        year
    } else if valid_date(year - 1, month, day) {
        year - 1
    } else {
        return None;
    };
    let mut candidate = days_from_civil(year, month, day) * 86_400 + secs - local_offset;
    if candidate > now + 86_400 && valid_date(year - 1, month, day) {
        candidate = days_from_civil(year - 1, month, day) * 86_400 + secs - local_offset;
    }
    Some(candidate)
}

/// Minimal TZif reader: UTC offset in effect at `now`, for traditional
/// syslog timestamps. Returns None on any malformed input.
fn tz_offset_from_tzif(data: &[u8], now: i64) -> Option<i64> {
    fn u32be(data: &[u8], at: usize) -> Option<u32> {
        Some(u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?))
    }
    fn header(data: &[u8], at: usize) -> Option<(u8, [usize; 6])> {
        if data.get(at..at + 4)? != b"TZif" {
            return None;
        }
        let version = *data.get(at + 4)?;
        let mut counts = [0usize; 6];
        for (i, count) in counts.iter_mut().enumerate() {
            *count = u32be(data, at + 20 + i * 4)? as usize;
        }
        Some((version, counts))
    }
    // counts: isut, isstd, leap, time, type, char
    fn block_len(counts: [usize; 6], wide: bool) -> usize {
        let time_size = if wide { 8 } else { 4 };
        counts[3] * time_size
            + counts[3]
            + counts[4] * 6
            + counts[5]
            + counts[2] * (time_size + 4)
            + counts[1]
            + counts[0]
    }
    let (version, counts) = header(data, 0)?;
    let (base, counts, wide) = if version == 0 || version == b'1' {
        (44, counts, false)
    } else {
        let second = 44 + block_len(counts, false);
        let (_, counts2) = header(data, second)?;
        (second + 44, counts2, true)
    };
    let time_size = if wide { 8 } else { 4 };
    let types_at = base + counts[3] * time_size + counts[3];
    let offset_of = |index: usize| -> Option<i64> {
        let at = types_at + index * 6;
        Some(i32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?) as i64)
    };
    if counts[4] == 0 {
        return None;
    }
    let mut chosen = None;
    for i in 0..counts[3] {
        let at = base + i * time_size;
        let transition = if wide {
            i64::from_be_bytes(data.get(at..at + 8)?.try_into().ok()?)
        } else {
            i32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?) as i64
        };
        if transition <= now {
            chosen = Some(*data.get(base + counts[3] * time_size + i)? as usize);
        } else {
            break;
        }
    }
    match chosen {
        Some(index) if index < counts[4] => offset_of(index),
        _ => offset_of(0),
    }
}

fn local_offset(now: i64) -> i64 {
    read_bounded_bytes("/etc/localtime", 256 * 1024)
        .ok()
        .and_then(|data| tz_offset_from_tzif(&data, now))
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Bounded file reads
// ---------------------------------------------------------------------------

fn read_bounded_bytes(path: &str, cap: u64) -> io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    File::open(path)?.take(cap).read_to_end(&mut buf)?;
    Ok(buf)
}

fn read_bounded(path: &str, cap: u64) -> io::Result<String> {
    Ok(String::from_utf8_lossy(&read_bounded_bytes(path, cap)?).into_owned())
}

/// Feed the last `cap` bytes of a file to `on_line`, one line at a time,
/// with a bounded line buffer. A partial first line after seeking is
/// discarded. Memory stays flat regardless of log size.
fn process_tail(path: &str, cap: u64, on_line: &mut dyn FnMut(&str)) -> io::Result<()> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let start = len.saturating_sub(cap);
    if start > 0 {
        file.seek(SeekFrom::Start(start))?;
    }
    let mut remaining = len - start;
    let mut chunk = [0u8; 64 * 1024];
    let mut line: Vec<u8> = Vec::with_capacity(1024);
    let mut skipping = start > 0; // drop partial first line
    while remaining > 0 {
        let want = remaining.min(chunk.len() as u64) as usize;
        let read = file.read(&mut chunk[..want])?;
        if read == 0 {
            break;
        }
        remaining -= read as u64;
        for &byte in &chunk[..read] {
            if byte == b'\n' {
                if !skipping {
                    on_line(&String::from_utf8_lossy(&line));
                }
                line.clear();
                skipping = false;
            } else if !skipping && line.len() < 8 * 1024 {
                line.push(byte);
            }
        }
    }
    if !skipping && !line.is_empty() {
        on_line(&String::from_utf8_lossy(&line));
    }
    Ok(())
}

fn error_category(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::NotFound => "missing",
        io::ErrorKind::PermissionDenied => "denied",
        _ => "error",
    }
}

// ---------------------------------------------------------------------------
// SSH failed logins
// ---------------------------------------------------------------------------

#[derive(Default)]
struct SshStats {
    total: u64,
    sources: HashMap<IpAddr, u64>,
    sources_truncated: bool,
}

impl SshStats {
    fn add_line(&mut self, line: &str, now: i64, hours: u32, offset: i64) {
        let Some(source) = ssh_failure_source(line) else {
            return;
        };
        let Some(ts) = parse_log_timestamp(line, now, offset) else {
            return; // undated lines cannot be placed in the window
        };
        if ts < now - i64::from(hours) * 3600 || ts > now + 300 {
            return;
        }
        self.total += 1;
        // Bound memory under the 16 MiB budget: beyond the cap the
        // distinct-source count becomes a stated lower bound.
        if let Some(count) = self.sources.get_mut(&source) {
            *count += 1;
        } else if self.sources.len() < MAX_SOURCES {
            self.sources.insert(source, 1);
        } else {
            self.sources_truncated = true;
        }
    }
}

/// Source address of an sshd "Failed password" / "Invalid user" line.
/// The raw line (which contains the attempted username) is never returned.
fn ssh_failure_source(line: &str) -> Option<IpAddr> {
    if !line.contains("sshd")
        || !(line.contains("Failed password") || line.contains("Invalid user"))
    {
        return None;
    }
    let after = &line[line.rfind(" from ")? + 6..];
    let token = after.split_whitespace().next()?;
    token
        .trim_end_matches(|c: char| !c.is_ascii_alphanumeric() && c != ':' && c != '.')
        .parse()
        .ok()
}

/// Mask a source for summary mode: IPv4 to its /24, IPv6 to its /64.
fn mask_ip(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            format!("{}.{}.{}.0/24", o[0], o[1], o[2])
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            let masked = std::net::Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0);
            format!("{masked}/64")
        }
    }
}

fn top_sources(stats: &SshStats, detail: Detail, limit: usize) -> Vec<(String, u64)> {
    let mut counts: HashMap<String, u64> = HashMap::new();
    for (ip, count) in &stats.sources {
        let key = match detail {
            Detail::Full => ip.to_string(),
            Detail::Summary => mask_ip(*ip),
        };
        *counts.entry(key).or_insert(0) += count;
    }
    let mut ranked: Vec<(String, u64)> = counts.into_iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    ranked.truncate(limit);
    ranked
}

struct SshOutcome {
    stats: Option<SshStats>,
    detail: String,
    /// Log file readable but not modified inside the window: it may no
    /// longer be the live auth log (e.g. journald-only after rsyslog was
    /// removed), so a zero count must not read as "no risk".
    stale: bool,
}

fn collect_ssh(hours: u32, now: i64, offset: i64) -> SshOutcome {
    // Debian family first, then RHEL family; never both, to avoid double
    // counting on hosts that write both. Only the plain .1 rotation is
    // read; compressed rotations are not decompressed.
    collect_ssh_from(
        &[
            ["/var/log/auth.log", "/var/log/auth.log.1"],
            ["/var/log/secure", "/var/log/secure.1"],
        ],
        hours,
        now,
        offset,
    )
}

fn collect_ssh_from(families: &[[&str; 2]], hours: u32, now: i64, offset: i64) -> SshOutcome {
    let mut reasons: Vec<String> = Vec::new();
    for family in families.iter().copied() {
        let mut stats = SshStats::default();
        let mut read_any = false;
        let mut used: Vec<&str> = Vec::new();
        let mut partial: Vec<String> = Vec::new();
        let mut newest_mtime: Option<i64> = None;
        for path in family {
            let name = path.rsplit('/').next().unwrap_or(path);
            match process_tail(path, LOG_TAIL_BYTES, &mut |line| {
                stats.add_line(line, now, hours, offset)
            }) {
                Ok(()) => {
                    read_any = true;
                    used.push(name);
                    if let Ok(mtime) = std::fs::metadata(path).and_then(|m| m.modified()) {
                        if let Ok(since) = mtime.duration_since(UNIX_EPOCH) {
                            let secs = since.as_secs() as i64;
                            newest_mtime = Some(newest_mtime.map_or(secs, |m: i64| m.max(secs)));
                        }
                    }
                }
                Err(error) => {
                    let category = error_category(&error);
                    if path == family[0] {
                        reasons.push(format!("{name}:{category}"));
                    }
                    if category == "denied" {
                        partial.push(format!("{name}:denied"));
                    }
                }
            }
        }
        if read_any {
            let note = if partial.is_empty() {
                String::new()
            } else {
                format!(" · {} 未计入", partial.join(" "))
            };
            let stale = newest_mtime
                .map(|mtime| mtime < now - i64::from(hours) * 3600)
                .unwrap_or(false);
            let stale_note = if stale {
                " · 文件窗口内未更新，可能未记录（journald 不可达）"
            } else {
                ""
            };
            return SshOutcome {
                stats: Some(stats),
                detail: format!(
                    "{} 尾部最多 4MiB · {}h 窗口{note}{stale_note}",
                    used.join("+"),
                    hours
                ),
                stale,
            };
        }
    }
    SshOutcome {
        stats: None,
        detail: format!(
            "{} · 日志不可读，可启用高级 SSH 统计（采集器逐次确认）",
            reasons.join(" ")
        ),
        stale: false,
    }
}

fn ssh_status(total: u64, hours: u32) -> &'static str {
    let per_hour = total as f64 / f64::from(hours.max(1));
    if total >= 100 && per_hour >= 50.0 {
        "risk"
    } else if total >= 20 && per_hour >= 5.0 {
        "notice"
    } else {
        "ok"
    }
}

fn sources_status(unique: usize) -> &'static str {
    if unique >= 100 {
        "risk"
    } else if unique >= 20 {
        "notice"
    } else {
        "ok"
    }
}

// ---------------------------------------------------------------------------
// Listening ports from /proc/net/{tcp,tcp6,udp,udp6}
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct ListenEntry {
    proto: &'static str,
    port: u16,
    scope: &'static str, // any | loopback | specific
    inodes: Vec<u64>,
}

fn proto_order(proto: &str) -> u8 {
    match proto {
        "tcp" => 0,
        "tcp6" => 1,
        "udp" => 2,
        _ => 3,
    }
}

fn address_scope(hex: &str, v6: bool) -> Option<&'static str> {
    if !v6 {
        let value = u32::from_str_radix(hex, 16).ok()?;
        let octets = value.to_le_bytes();
        if octets == [0, 0, 0, 0] {
            Some("any")
        } else if octets[0] == 127 {
            Some("loopback")
        } else {
            Some("specific")
        }
    } else {
        if hex.len() != 32 {
            return None;
        }
        let mut bytes = [0u8; 16];
        for word in 0..4 {
            let value = u32::from_str_radix(hex.get(word * 8..word * 8 + 8)?, 16).ok()?;
            bytes[word * 4..word * 4 + 4].copy_from_slice(&value.to_le_bytes());
        }
        let v4_mapped = bytes[..10] == [0; 10] && bytes[10] == 0xff && bytes[11] == 0xff;
        if bytes == [0; 16] || (v4_mapped && bytes[12..] == [0, 0, 0, 0]) {
            Some("any")
        } else if (bytes[..15] == [0; 15] && bytes[15] == 1) || (v4_mapped && bytes[12] == 127) {
            Some("loopback")
        } else {
            Some("specific")
        }
    }
}

/// Parse one /proc/net table. TCP rows must be in LISTEN state (0A);
/// UDP rows must be unconnected (state 07, remote port 0). Only the
/// bind scope category is kept, never a specific bind address.
fn parse_proc_net(text: &str, proto: &'static str) -> Vec<ListenEntry> {
    let v6 = proto.ends_with('6');
    let udp = proto.starts_with("udp");
    let mut entries = Vec::new();
    for line in text.lines().take(65_536) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 10 {
            continue;
        }
        let (local, remote, state) = (cols[1], cols[2], cols[3]);
        let Some((addr_hex, port_hex)) = local.split_once(':') else {
            continue;
        };
        let Ok(port) = u16::from_str_radix(port_hex, 16) else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let listening = if udp {
            let remote_port = remote
                .split_once(':')
                .and_then(|(_, p)| u16::from_str_radix(p, 16).ok())
                .unwrap_or(1);
            state == "07" && remote_port == 0
        } else {
            state == "0A"
        };
        if !listening {
            continue;
        }
        let Some(scope) = address_scope(addr_hex, v6) else {
            continue;
        };
        let inode = cols[9].parse::<u64>().unwrap_or(0);
        entries.push(ListenEntry {
            proto,
            port,
            scope,
            inodes: if inode > 0 { vec![inode] } else { Vec::new() },
        });
    }
    entries
}

fn dedup_listen(entries: Vec<ListenEntry>) -> Vec<ListenEntry> {
    let mut merged: Vec<ListenEntry> = Vec::new();
    let mut index: HashMap<(&'static str, u16, &'static str), usize> = HashMap::new();
    for entry in entries {
        let key = (entry.proto, entry.port, entry.scope);
        if let Some(&at) = index.get(&key) {
            // Only a few inodes are needed to find an owning process name.
            let room = MAX_INODES_PER_ENTRY.saturating_sub(merged[at].inodes.len());
            merged[at]
                .inodes
                .extend(entry.inodes.into_iter().take(room));
        } else {
            index.insert(key, merged.len());
            merged.push(entry);
        }
    }
    merged.sort_by(|a, b| {
        proto_order(a.proto)
            .cmp(&proto_order(b.proto))
            .then(a.port.cmp(&b.port))
            .then(a.scope.cmp(b.scope))
    });
    merged
}

struct ListenOutcome {
    entries: Vec<ListenEntry>,
    /// Tables that exist but could not be read (a missing tcp6/udp6 on a
    /// host without IPv6 is normal and not counted here).
    denied_tables: usize,
}

fn collect_listen() -> Option<ListenOutcome> {
    let mut all = Vec::new();
    let mut read_any = false;
    let mut denied_tables = 0usize;
    for proto in ["tcp", "tcp6", "udp", "udp6"] {
        match read_bounded(&format!("/proc/net/{proto}"), 4 * 1024 * 1024) {
            Ok(text) => {
                read_any = true;
                all.extend(parse_proc_net(&text, proto));
            }
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                denied_tables += 1;
            }
            Err(_) => {}
        }
    }
    read_any.then(|| ListenOutcome {
        entries: dedup_listen(all),
        denied_tables,
    })
}

// ---------------------------------------------------------------------------
// Processes: root count and listen-socket owners, from /proc/<pid>/status
// and /proc/<pid>/fd symlink targets. Command lines, environments and
// usernames are never read.
// ---------------------------------------------------------------------------

fn parse_status(text: &str) -> (Option<String>, Option<u32>) {
    let (mut name, mut uid) = (None, None);
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("Name:") {
            let value = clean(rest.trim(), 32);
            if !value.is_empty() {
                name = Some(value);
            }
        } else if let Some(rest) = line.strip_prefix("Uid:") {
            uid = rest.split_whitespace().next().and_then(|v| v.parse().ok());
        }
    }
    (name, uid)
}

struct ProcOutcome {
    total: usize,
    root: usize,
    truncated: bool,
    unreadable: usize,
    inode_names: HashMap<u64, String>,
}

fn collect_processes(listen_inodes: &HashSet<u64>) -> Option<ProcOutcome> {
    let entries = std::fs::read_dir("/proc").ok()?;
    let self_pid = std::process::id();
    // Count every visible process for proc_total, but only retain the
    // first MAX_PROCESSES PIDs for the status/fd scan (bounded memory).
    let mut pids: Vec<u32> = Vec::new();
    let mut total = 0usize;
    for entry in entries.flatten() {
        if let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() {
            if pid != self_pid {
                total += 1;
                if pids.len() < MAX_PROCESSES {
                    pids.push(pid);
                }
            }
        }
    }
    pids.sort_unstable();
    let truncated = total > MAX_PROCESSES;

    let mut outcome = ProcOutcome {
        total,
        root: 0,
        truncated,
        unreadable: 0,
        inode_names: HashMap::new(),
    };
    let mut fd_scanned = 0usize;
    for pid in pids {
        let (name, uid) = match read_bounded(&format!("/proc/{pid}/status"), 8 * 1024) {
            Ok(text) => parse_status(&text),
            Err(_) => {
                outcome.unreadable += 1;
                (None, None)
            }
        };
        if uid == Some(0) {
            outcome.root += 1;
        }
        // Match listening sockets to a process name where permissions
        // allow. As UID 65534 other users' fd directories are normally
        // denied, in which case the name simply stays unknown.
        if listen_inodes.is_empty() || fd_scanned >= MAX_FD_SCANNED {
            continue;
        }
        let Some(name) = name else { continue };
        if outcome.inode_names.len() >= listen_inodes.len() {
            continue;
        }
        let Ok(fds) = std::fs::read_dir(format!("/proc/{pid}/fd")) else {
            continue;
        };
        for fd in fds.take(512).flatten() {
            fd_scanned += 1;
            if fd_scanned > MAX_FD_SCANNED {
                break;
            }
            let Ok(target) = std::fs::read_link(fd.path()) else {
                continue;
            };
            let target = target.to_string_lossy();
            if let Some(inode) = target
                .strip_prefix("socket:[")
                .and_then(|rest| rest.strip_suffix(']'))
                .and_then(|rest| rest.parse::<u64>().ok())
            {
                if listen_inodes.contains(&inode) {
                    outcome
                        .inode_names
                        .entry(inode)
                        .or_insert_with(|| name.clone());
                }
            }
        }
    }
    Some(outcome)
}

// ---------------------------------------------------------------------------
// Accounts from /etc/passwd: counts only, usernames never leave the process
// ---------------------------------------------------------------------------

fn parse_passwd(text: &str) -> (u64, u64) {
    const LOGIN_SHELLS: [&str; 16] = [
        "sh", "bash", "rbash", "dash", "ash", "zsh", "fish", "ksh", "rksh", "mksh", "tcsh", "csh",
        "yash", "elvish", "xonsh", "pwsh",
    ];
    let (mut uid0, mut login_shell) = (0u64, 0u64);
    for line in text.lines().take(65_536) {
        let fields: Vec<&str> = line.split(':').collect();
        if fields.len() < 7 {
            continue;
        }
        if fields[2].trim().parse::<u32>() == Ok(0) {
            uid0 += 1;
        }
        let shell = fields[6].trim();
        let base = shell.rsplit('/').next().unwrap_or(shell);
        if LOGIN_SHELLS.contains(&base) {
            login_shell += 1;
        }
    }
    (uid0, login_shell)
}

// ---------------------------------------------------------------------------
// Pending updates: read-only hints only, apt/yum are never executed
// ---------------------------------------------------------------------------

fn parse_os_release_id(text: &str) -> Option<String> {
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("ID=") {
            let value = clean(rest.trim().trim_matches('"'), 32);
            if !value.is_empty() {
                return Some(value);
            }
        }
    }
    None
}

/// Parse update-notifier's summary. Returns (total, security) counts.
fn parse_updates_available(text: &str) -> Option<(u64, Option<u64>)> {
    let (mut total, mut security) = (None, None);
    for line in text.lines() {
        let first_number = line
            .split_whitespace()
            .find_map(|token| token.parse::<u64>().ok());
        // Older: "12 packages can be updated." / "5 updates are security
        // updates." Newer: "5 updates can be applied immediately." /
        // "2 of these updates are standard security updates."
        if line.contains("can be updated") || line.contains("can be applied") {
            total = first_number;
        } else if line.contains("security update") {
            security = first_number;
        }
    }
    match (total, security) {
        (Some(total), security) => Some((total.max(security.unwrap_or(0)), security)),
        (None, Some(security)) => Some((security, Some(security))),
        (None, None) => None,
    }
}

struct UpdatesOutcome {
    label: &'static str, // available | unavailable | unknown
    value: Option<u64>,
    status: &'static str,
    detail: String,
    security: Option<u64>,
    total: Option<u64>,
}

fn collect_updates(now: i64) -> UpdatesOutcome {
    let distro = read_bounded("/etc/os-release", 64 * 1024)
        .ok()
        .and_then(|text| parse_os_release_id(&text))
        .unwrap_or_else(|| "unknown".to_string());
    let notifier = "/var/lib/update-notifier/updates-available";
    if let Ok(text) = read_bounded(notifier, 64 * 1024) {
        let age_days = std::fs::metadata(notifier)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|mtime| mtime.duration_since(UNIX_EPOCH).ok())
            .map(|since| ((now - since.as_secs() as i64).max(0)) / 86_400);
        let age = age_days
            .map(|days| format!(" · 数据 {days} 天前"))
            .unwrap_or_default();
        return match parse_updates_available(&text) {
            Some((total, security)) => {
                let value = security.unwrap_or(total);
                let status = match security {
                    Some(count) if count >= 10 => "risk",
                    Some(count) if count > 0 => "notice",
                    Some(_) => "ok",
                    None if total > 0 => "notice",
                    None => "ok",
                };
                let detail = match security {
                    Some(count) => format!("{distro} · 安全更新 {count} / 可更新 {total}{age}"),
                    None => format!("{distro} · 可更新 {total}，安全更新数未知{age}"),
                };
                UpdatesOutcome {
                    label: "available",
                    value: Some(value),
                    status,
                    detail,
                    security,
                    total: Some(total),
                }
            }
            None => UpdatesOutcome {
                label: "unknown",
                value: None,
                status: "unavailable",
                detail: format!("{distro} · update-notifier 数据无法解析{age}"),
                security: None,
                total: None,
            },
        };
    }
    let apt_cache = Path::new("/var/cache/apt/pkgcache.bin").exists()
        || Path::new("/var/cache/apt/srcpkgcache.bin").exists();
    if apt_cache {
        UpdatesOutcome {
            label: "unknown",
            value: None,
            status: "unavailable",
            detail: format!("{distro} · 仅见 apt 缓存，计数需运行 apt，未执行"),
            security: None,
            total: None,
        }
    } else {
        UpdatesOutcome {
            label: "unavailable",
            value: None,
            status: "unavailable",
            detail: format!("{distro} · 无可读的更新数据源，未运行包管理器"),
            security: None,
            total: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Firewall: module presence only. Rule contents need root and are never
// claimed to be verified.
// ---------------------------------------------------------------------------

fn firewall_assess(
    sys_module_readable: bool,
    nf_tables: bool,
    ip_tables: bool,
    ip6_tables: bool,
    conntrack: bool,
    denied: bool,
) -> (&'static str, Option<u64>, &'static str, String) {
    if nf_tables || ip_tables || ip6_tables {
        let mut modules = Vec::new();
        if nf_tables {
            modules.push("nf_tables");
        }
        if ip_tables {
            modules.push("ip_tables");
        }
        if ip6_tables {
            modules.push("ip6_tables");
        }
        if conntrack {
            modules.push("nf_conntrack");
        }
        (
            "loaded",
            Some(1),
            "ok",
            format!("{} 已加载；规则内容需 root，未核验", modules.join("+")),
        )
    } else if !sys_module_readable || denied {
        // Permission denied must not be reported as "not loaded".
        (
            "unknown",
            None,
            "unavailable",
            "/sys/module 不可读，无法判断；规则内容需 root，未核验".to_string(),
        )
    } else {
        (
            "not_loaded",
            Some(0),
            "notice",
            "nf_tables/ip_tables/ip6_tables 模块未加载；可能按需加载或使用外部防火墙，规则未核验"
                .to_string(),
        )
    }
}

fn collect_firewall() -> (&'static str, Option<u64>, &'static str, String) {
    let mut denied = false;
    let mut present = |path: &str| match Path::new(path).try_exists() {
        Ok(found) => found,
        Err(error) => {
            if error.kind() != io::ErrorKind::NotFound {
                denied = true;
            }
            false
        }
    };
    let sys_ok = std::fs::metadata("/sys/module").is_ok();
    let nf_tables = present("/sys/module/nf_tables");
    let ip_tables = present("/sys/module/ip_tables");
    let ip6_tables = present("/sys/module/ip6_tables");
    let conntrack = Path::new("/proc/net/nf_conntrack").exists();
    firewall_assess(sys_ok, nf_tables, ip_tables, ip6_tables, conntrack, denied)
}

// ---------------------------------------------------------------------------
// Overall rating. Thresholds are documented in README.md.
// ---------------------------------------------------------------------------

struct RateInput {
    ssh_failed: Option<u64>,
    ssh_stale: bool,
    hours: u32,
    ssh_sources: Option<usize>,
    listen_total: Option<usize>,
    listen_any: Option<usize>,
    uid0: Option<u64>,
    updates_security: Option<u64>,
    updates_total: Option<u64>,
    firewall_label: &'static str,
    unavailable_core: usize,
}

fn level_rank(level: &str) -> u8 {
    match level {
        "risk" => 2,
        "notice" => 1,
        _ => 0,
    }
}

/// Returns (level, trigger count). A trigger is any notice/risk condition.
fn rate(input: &RateInput) -> (&'static str, usize) {
    if input.ssh_failed.is_none() && input.listen_total.is_none() && input.uid0.is_none() {
        return ("unavailable", 0);
    }
    let mut level = "ok";
    let mut triggers = 0usize;
    let mut apply = |candidate: &'static str| {
        if candidate != "ok" && candidate != "unavailable" {
            triggers += 1;
            if level_rank(candidate) > level_rank(level) {
                level = candidate;
            }
        }
    };
    if let Some(total) = input.ssh_failed {
        apply(ssh_status(total, input.hours));
    }
    if input.ssh_stale {
        apply("notice");
    }
    if let Some(unique) = input.ssh_sources {
        apply(sources_status(unique));
    }
    if let Some(any) = input.listen_any {
        apply(if any >= 30 {
            "risk"
        } else if any >= 15 {
            "notice"
        } else {
            "ok"
        });
    }
    if let Some(total) = input.listen_total {
        apply(if total >= 100 {
            "risk"
        } else if total >= 50 {
            "notice"
        } else {
            "ok"
        });
    }
    if let Some(uid0) = input.uid0 {
        apply(if uid0 > 1 {
            "risk"
        } else if uid0 == 0 {
            "notice"
        } else {
            "ok"
        });
    }
    match (input.updates_security, input.updates_total) {
        (Some(security), _) => apply(if security >= 10 {
            "risk"
        } else if security > 0 {
            "notice"
        } else {
            "ok"
        }),
        (None, Some(total)) => apply(if total > 0 { "notice" } else { "ok" }),
        (None, None) => {}
    }
    if input.firewall_label == "not_loaded" {
        apply("notice");
    }
    if input.unavailable_core > 0 {
        apply("notice");
    }
    (level, triggers)
}

// ---------------------------------------------------------------------------
// Assemble
// ---------------------------------------------------------------------------

fn run(hours: u32, detail: Detail) -> Option<()> {
    let checked_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let start = Instant::now();
    let now = (checked_at_ms / 1000) as i64;
    let offset = local_offset(now);

    let ssh = collect_ssh(hours, now, offset);
    let listen = collect_listen();
    let listen_inodes: HashSet<u64> = listen
        .iter()
        .flat_map(|outcome| outcome.entries.iter())
        .flat_map(|entry| entry.inodes.iter().copied())
        .collect();
    let processes = collect_processes(&listen_inodes);
    let accounts = read_bounded("/etc/passwd", 1024 * 1024)
        .ok()
        .map(|text| parse_passwd(&text));
    let updates = collect_updates(now);
    let (fw_label, fw_value, fw_status, fw_detail) = collect_firewall();

    let listen_total = listen.as_ref().map(|outcome| outcome.entries.len());
    let listen_any = listen
        .as_ref()
        .map(|outcome| outcome.entries.iter().filter(|e| e.scope == "any").count());
    let unavailable_core = usize::from(ssh.stats.is_none())
        + usize::from(listen.is_none())
        + usize::from(accounts.is_none());
    let (level, triggers) = rate(&RateInput {
        ssh_failed: ssh.stats.as_ref().map(|s| s.total),
        ssh_stale: ssh.stale,
        hours,
        ssh_sources: ssh.stats.as_ref().map(|s| s.sources.len()),
        listen_total,
        listen_any,
        uid0: accounts.map(|a| a.0),
        updates_security: updates.security,
        updates_total: updates.total,
        firewall_label: fw_label,
        unavailable_core,
    });

    let mut basis: Vec<String> = Vec::new();
    match &ssh.stats {
        Some(stats) if ssh.stale => basis.push(format!(
            "失败登录 {}（{}h，日志未更新）",
            stats.total, hours
        )),
        Some(stats) => basis.push(format!("失败登录 {}（{}h）", stats.total, hours)),
        None => basis.push("失败登录不可用".to_string()),
    }
    match listen_any {
        Some(any) => basis.push(format!("any 监听 {any}")),
        None => basis.push("监听端口不可用".to_string()),
    }
    match accounts {
        Some((uid0, _)) => basis.push(format!("UID0 {uid0}")),
        None => basis.push("账户计数不可用".to_string()),
    }
    if let Some(security) = updates.security {
        basis.push(format!("安全更新 {security}"));
    } else if let Some(total) = updates.total {
        if total > 0 {
            basis.push(format!("可更新 {total}（安全数未知）"));
        }
    }
    if fw_label == "not_loaded" {
        basis.push("防火墙模块未加载".to_string());
    }

    let mut rows: Vec<Row> = Vec::with_capacity(87);
    rows.push(row(
        "overall",
        0,
        Some(level.to_string()),
        if level == "unavailable" {
            None
        } else {
            Some(triggers as u64)
        },
        level,
        Some(basis.join(" · ")),
    ));

    // SSH fixed rows + top sources.
    match &ssh.stats {
        Some(stats) => {
            let failed_status = match ssh_status(stats.total, hours) {
                "ok" if ssh.stale => "notice",
                status => status,
            };
            rows.push(row(
                "ssh_failed",
                0,
                Some(format!("{hours}h")),
                Some(stats.total),
                failed_status,
                Some(ssh.detail.clone()),
            ));
            let sources_detail = match detail {
                Detail::Summary => "独立来源 IP 数；明细为脱敏网段",
                Detail::Full => "独立来源 IP 数；明细为完整来源",
            };
            rows.push(row(
                "ssh_sources",
                0,
                None,
                Some(stats.sources.len() as u64),
                sources_status(stats.sources.len()),
                Some(if stats.sources_truncated {
                    format!("{sources_detail}；来源超过 {MAX_SOURCES} 上限，计数为下限")
                } else {
                    sources_detail.to_string()
                }),
            ));
            for (index, (label, count)) in top_sources(stats, detail, MAX_TOP_SOURCES)
                .into_iter()
                .enumerate()
            {
                let share = if stats.total > 0 {
                    format!("{:.1}%", count as f64 * 100.0 / stats.total as f64)
                } else {
                    "0.0%".to_string()
                };
                rows.push(row(
                    "ssh_top",
                    index + 1,
                    Some(label),
                    Some(count),
                    "ok",
                    Some(share),
                ));
            }
        }
        None => {
            rows.push(row(
                "ssh_failed",
                0,
                Some(format!("{hours}h")),
                None,
                "unavailable",
                Some(ssh.detail.clone()),
            ));
            rows.push(row(
                "ssh_sources",
                0,
                None,
                None,
                "unavailable",
                Some("日志不可读，无法统计来源；高级 SSH 统计只汇总失败总数".to_string()),
            ));
        }
    }

    // Listening ports.
    match &listen {
        Some(outcome) => {
            let entries = &outcome.entries;
            let total = entries.len();
            let any = listen_any.unwrap_or(0);
            let truncated = total.saturating_sub(MAX_LISTEN_ROWS);
            rows.push(row(
                "listen_total",
                0,
                None,
                Some(total as u64),
                if total >= 100 {
                    "risk"
                } else if total >= 50 {
                    "notice"
                } else {
                    "ok"
                },
                Some(if outcome.denied_tables > 0 {
                    format!(
                        "tcp/tcp6/udp/udp6 去重后；{} 张表不可读，计数为下限",
                        outcome.denied_tables
                    )
                } else {
                    "tcp/tcp6/udp/udp6 去重后".to_string()
                }),
            ));
            rows.push(row(
                "listen_any",
                0,
                None,
                Some(any as u64),
                if any >= 30 {
                    "risk"
                } else if any >= 15 {
                    "notice"
                } else {
                    "ok"
                },
                Some("绑定 0.0.0.0/::，对外可达面".to_string()),
            ));
            rows.push(row(
                "listen_truncated",
                0,
                None,
                Some(truncated as u64),
                if truncated > 0 { "notice" } else { "ok" },
                (truncated > 0).then(|| format!("仅列前 {MAX_LISTEN_ROWS} 个监听项")),
            ));
            for (index, entry) in entries.iter().take(MAX_LISTEN_ROWS).enumerate() {
                let process_name = processes.as_ref().and_then(|outcome| {
                    entry
                        .inodes
                        .iter()
                        .find_map(|inode| outcome.inode_names.get(inode))
                });
                let detail_text = match process_name {
                    Some(name) => format!("{} · {}", entry.scope, name),
                    None => entry.scope.to_string(),
                };
                rows.push(row(
                    "listen_port",
                    index + 1,
                    Some(format!("{}/{}", entry.proto, entry.port)),
                    Some(u64::from(entry.port)),
                    "ok",
                    Some(detail_text),
                ));
            }
        }
        None => {
            for kind in ["listen_total", "listen_any", "listen_truncated"] {
                rows.push(row(
                    kind,
                    0,
                    None,
                    None,
                    "unavailable",
                    Some("/proc/net 不可读".to_string()),
                ));
            }
        }
    }

    // Processes.
    match &processes {
        Some(outcome) => {
            rows.push(row(
                "root_processes",
                0,
                None,
                Some(outcome.root as u64),
                "ok",
                (outcome.unreadable > 0)
                    .then(|| format!("{} 个进程状态不可读", outcome.unreadable)),
            ));
            rows.push(row(
                "proc_total",
                0,
                None,
                Some(outcome.total as u64),
                "ok",
                outcome
                    .truncated
                    .then(|| format!("仅扫描前 {MAX_PROCESSES} 个进程")),
            ));
            rows.push(row(
                "proc_truncated",
                0,
                None,
                Some(u64::from(outcome.truncated)),
                if outcome.truncated { "notice" } else { "ok" },
                outcome
                    .truncated
                    .then(|| "进程数超过扫描上限，root 计数为下限".to_string()),
            ));
        }
        None => {
            for kind in ["root_processes", "proc_total", "proc_truncated"] {
                rows.push(row(
                    kind,
                    0,
                    None,
                    None,
                    "unavailable",
                    Some("/proc 不可读".to_string()),
                ));
            }
        }
    }

    // Accounts (counts only).
    match accounts {
        Some((uid0, login_shell)) => {
            rows.push(row(
                "uid0_accounts",
                0,
                None,
                Some(uid0),
                if uid0 > 1 {
                    "risk"
                } else if uid0 == 0 {
                    "notice"
                } else {
                    "ok"
                },
                match uid0 {
                    0 => Some("未发现 UID 0 账户".to_string()),
                    1 => None,
                    _ => Some("存在多个 UID 0 账户".to_string()),
                },
            ));
            rows.push(row(
                "login_shell_accounts",
                0,
                None,
                Some(login_shell),
                "ok",
                Some("仅计数，不回传用户名".to_string()),
            ));
        }
        None => {
            for kind in ["uid0_accounts", "login_shell_accounts"] {
                rows.push(row(
                    kind,
                    0,
                    None,
                    None,
                    "unavailable",
                    Some("/etc/passwd 不可读".to_string()),
                ));
            }
        }
    }

    rows.push(row(
        "updates",
        0,
        Some(updates.label.to_string()),
        updates.value,
        updates.status,
        Some(updates.detail),
    ));
    rows.push(row(
        "firewall",
        0,
        Some(fw_label.to_string()),
        fw_value,
        fw_status,
        Some(fw_detail),
    ));

    let report = Report {
        schema_version: 1,
        plugin: ID,
        version: VERSION,
        checked_at_ms,
        duration_ms: start.elapsed().as_millis(),
        results: rows,
    };
    println!("{}", encode(report)?);
    Some(())
}

fn main() -> ExitCode {
    let args = env::args_os().skip(1).take(6).collect::<Vec<_>>();
    let args = args.iter().map(|s| s.to_str()).collect::<Option<Vec<_>>>();
    match args.as_deref() {
        Some(["--help"]) => {
            println!("{ID} --json [--hours 1-168] [--detail summary|full]");
            println!("Read-only security inspection: SSH failed logins, listening ports, root processes, UID 0 / login-shell account counts, pending security updates and firewall module state.");
            println!("Defaults: --hours 24 --detail summary. Summary masks sources to /24 (IPv6 /64); full returns complete source addresses.");
            println!("Runs unprivileged (UID/GID 65534): unreadable logs, journald and firewall rules degrade to unavailable. No external commands are executed.");
            return ExitCode::SUCCESS;
        }
        Some(["--version"]) => {
            println!("{ID} {VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(["--json", rest @ ..]) => {
            if let Some((hours, detail)) = parse_args(rest) {
                if run(hours, detail).is_some() {
                    return ExitCode::SUCCESS;
                }
                eprintln!("Unable to produce security report");
                return ExitCode::FAILURE;
            }
        }
        _ => {}
    }
    eprintln!("Invalid arguments. Run {ID} --help");
    ExitCode::from(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    // 2026-12-22T10:00:00Z
    const NOW: i64 = 1_797_933_600;

    #[test]
    fn args_validation() {
        assert_eq!(parse_args(&[]), Some((24, Detail::Summary)));
        assert_eq!(
            parse_args(&["--detail", "full", "--hours", "168"]),
            Some((168, Detail::Full))
        );
        for bad in [
            vec!["--hours", "0"],
            vec!["--hours", "169"],
            vec!["--hours", "01"],
            vec!["--hours", "-1"],
            vec!["--hours", "24h"],
            vec!["--hours"],
            vec!["--detail", "all"],
            vec!["--detail", "full", "--detail", "summary"],
            vec!["--hours", "24", "--hours", "48"],
            vec!["--path", "/var/log/auth.log"],
        ] {
            assert_eq!(parse_args(&bad), None, "{bad:?}");
        }
    }

    #[test]
    fn timestamps_iso_and_traditional() {
        assert_eq!(
            parse_log_timestamp("2026-12-22T18:00:00+08:00 host sshd[1]: x", NOW, 0),
            Some(NOW)
        );
        assert_eq!(
            parse_log_timestamp("2026-12-22T10:00:00.123Z host sshd[1]: x", NOW, 0),
            Some(NOW)
        );
        // Traditional form with a +08:00 local offset.
        assert_eq!(
            parse_log_timestamp("Dec 22 18:00:00 host sshd[1]: x", NOW, 8 * 3600),
            Some(NOW)
        );
        // Year inference across New Year: Jan 1 local, Dec 31 log line.
        let jan1 = days_from_civil(2027, 1, 1) * 86_400;
        assert_eq!(
            parse_log_timestamp("Dec 31 23:00:00 host sshd[1]: x", jan1, 0),
            Some(jan1 - 3600)
        );
        assert_eq!(parse_log_timestamp("not a log line", NOW, 0), None);
        assert_eq!(parse_log_timestamp("2026-02-30T10:00:00Z x", NOW, 0), None);
        // Feb 29 seen in a non-leap year is last leap year's, not Mar 1.
        let mar1_2025 = days_from_civil(2025, 3, 1) * 86_400;
        assert_eq!(
            parse_log_timestamp("Feb 29 12:00:00 host sshd[1]: x", mar1_2025, 0),
            Some(days_from_civil(2024, 2, 29) * 86_400 + 12 * 3600)
        );
    }

    #[test]
    fn clean_strips_control_and_bidi() {
        assert_eq!(clean("a\u{202e}b\u{2066}c\u{0007}d", 64), "abcd");
        assert_eq!(clean("abcdef", 3), "abc");
    }

    #[test]
    fn tzif_v1_offset() {
        let mut data = Vec::new();
        data.extend_from_slice(b"TZif\0");
        data.extend_from_slice(&[0; 15]);
        for count in [0u32, 0, 0, 1, 1, 4] {
            data.extend_from_slice(&count.to_be_bytes());
        }
        data.extend_from_slice(&0i32.to_be_bytes()); // transition at epoch
        data.push(0); // type index
        data.extend_from_slice(&(8 * 3600i32).to_be_bytes()); // ttinfo offset
        data.extend_from_slice(&[0, 0]);
        data.extend_from_slice(b"CST\0");
        assert_eq!(tz_offset_from_tzif(&data, NOW), Some(8 * 3600));
        assert_eq!(tz_offset_from_tzif(b"junk", NOW), None);
    }

    #[test]
    fn ssh_aggregation_window_and_masking() {
        let mut stats = SshStats::default();
        let lines = [
            "Dec 22 09:00:00 host sshd[11]: Failed password for root from 203.0.113.7 port 22 ssh2",
            "Dec 22 09:05:00 host sshd[11]: Failed password for invalid user admin from 203.0.113.9 port 22 ssh2",
            "Dec 22 09:06:00 host sshd[11]: Invalid user oracle from 198.51.100.3 port 22",
            "Dec 22 09:07:00 host sshd[11]: Accepted password for root from 192.0.2.1 port 22 ssh2",
            "Dec 20 09:00:00 host sshd[11]: Failed password for root from 203.0.113.7 port 22 ssh2",
            "Dec 22 09:08:00 host cron[1]: Failed password for root from 203.0.113.7 port 22",
            "Dec 22 09:09:00 host sshd[11]: Failed publickey for root from 203.0.113.7 port 22 ssh2",
        ];
        for line in lines {
            stats.add_line(line, NOW, 24, 0);
        }
        assert_eq!(stats.total, 3);
        assert_eq!(stats.sources.len(), 3);
        // Summary merges the two 203.0.113.x sources into one /24.
        let summary = top_sources(&stats, Detail::Summary, 10);
        assert_eq!(summary[0], ("203.0.113.0/24".to_string(), 2));
        let full = top_sources(&stats, Detail::Full, 10);
        assert_eq!(full.len(), 3);
        assert!(full
            .iter()
            .all(|(label, _)| label.parse::<IpAddr>().is_ok()));
        assert_eq!(
            mask_ip("2001:db8:1:2:3:4:5:6".parse().unwrap()),
            "2001:db8:1:2::/64"
        );
        // Distinct-source storage is capped; the count becomes a lower bound.
        let mut many = SshStats::default();
        for i in 0..(MAX_SOURCES as u32 + 5) {
            let ip = std::net::Ipv4Addr::from(i);
            many.add_line(
                &format!(
                    "Dec 22 09:00:00 host sshd[1]: Failed password for root from {ip} port 22 ssh2"
                ),
                NOW,
                24,
                0,
            );
        }
        assert_eq!(many.total, MAX_SOURCES as u64 + 5);
        assert_eq!(many.sources.len(), MAX_SOURCES);
        assert!(many.sources_truncated);
    }

    #[test]
    fn ssh_log_files_missing_stale_and_fresh() {
        let dir =
            std::env::temp_dir().join(format!("featherprobe-security-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let auth = dir.join("auth.log");
        let auth1 = dir.join("auth.log.1");
        let secure = dir.join("secure");
        let secure1 = dir.join("secure.1");
        let families = [
            [auth.to_str().unwrap(), auth1.to_str().unwrap()],
            [secure.to_str().unwrap(), secure1.to_str().unwrap()],
        ];
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;

        // Missing everywhere: unavailable, never a fabricated zero.
        let missing = collect_ssh_from(&families, 24, now, 0);
        assert!(missing.stats.is_none());
        assert!(missing.detail.contains("missing"));

        // Fresh readable log with one failure inside the window.
        let (year, month, day) = civil_from_days(now.div_euclid(86_400));
        let secs = now.rem_euclid(86_400);
        std::fs::write(
            &auth,
            format!(
                "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z host sshd[1]: Failed password for root from 203.0.113.7 port 22 ssh2\n",
                secs / 3600,
                secs % 3600 / 60,
                secs % 60
            ),
        )
        .unwrap();
        let fresh = collect_ssh_from(&families, 24, now, 0);
        assert_eq!(fresh.stats.as_ref().map(|stats| stats.total), Some(1));
        assert!(!fresh.stale);

        // Same file viewed 48h later: readable but stale, zero in window
        // must be flagged instead of reading as clean.
        let stale = collect_ssh_from(&families, 24, now + 48 * 3600, 0);
        assert_eq!(stale.stats.as_ref().map(|stats| stats.total), Some(0));
        assert!(stale.stale);
        assert!(stale.detail.contains("未更新"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn proc_net_parsing() {
        let tcp = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 ffff 100 0 0 10 0
   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12346 1 ffff 100 0 0 10 0
   2: 0101A8C0:01BB 0202A8C0:C350 01 00000000:00000000 00:00000000 00000000     0        0 12347 1 ffff 100 0 0 10 0
   3: 0101A8C0:0CEA 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12348 1 ffff 100 0 0 10 0";
        let entries = dedup_listen(parse_proc_net(tcp, "tcp"));
        assert_eq!(entries.len(), 3); // established row excluded
        assert_eq!((entries[0].port, entries[0].scope), (22, "any"));
        assert_eq!((entries[1].port, entries[1].scope), (3306, "specific"));
        assert_eq!((entries[2].port, entries[2].scope), (8080, "loopback"));

        let udp = "\
   0: 00000000:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 222 1 ffff 100 0 0 10 0
   1: 0100007F:0035 0100007F:0035 01 00000000:00000000 00:00000000 00000000     0        0 223 1 ffff 100 0 0 10 0";
        let entries = parse_proc_net(udp, "udp");
        assert_eq!(entries.len(), 1);
        assert_eq!((entries[0].port, entries[0].scope), (53, "any"));

        // tcp6 :: and ::1
        let tcp6 = "\
   0: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A 0:0 00:0 0 0 0 333 1 ffff 100 0 0 10 0
   1: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 0:0 00:0 0 0 0 334 1 ffff 100 0 0 10 0";
        let entries = dedup_listen(parse_proc_net(tcp6, "tcp6"));
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].scope, "any");
        assert_eq!(entries[1].scope, "loopback");
    }

    #[test]
    fn passwd_counts_only() {
        let text = "\
root:x:0:0:root:/root:/bin/bash
daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin
backup:x:0:0:backup:/home/backup:/bin/sh
git:x:1001:1001:git:/home/git:/bin/git-shell
alice:x:1000:1000:alice:/home/alice:/usr/bin/fish
nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin
rescue:x:00:0:rescue:/root:/bin/rbash";
        assert_eq!(parse_passwd(text), (3, 4));
    }

    #[test]
    fn updates_and_os_release_parsing() {
        assert_eq!(
            parse_updates_available(
                "12 packages can be updated.\n5 updates are security updates.\n"
            ),
            Some((12, Some(5)))
        );
        assert_eq!(
            parse_updates_available(
                "0 packages can be updated.\n0 updates are security updates.\n"
            ),
            Some((0, Some(0)))
        );
        assert_eq!(
            parse_updates_available(
                "5 updates can be applied immediately.\n2 of these updates are standard security updates.\n"
            ),
            Some((5, Some(2)))
        );
        assert_eq!(
            parse_updates_available(
                "1 update can be applied immediately.\n1 of these updates is a standard security update.\n"
            ),
            Some((1, Some(1)))
        );
        assert_eq!(parse_updates_available(""), None);
        assert_eq!(
            parse_os_release_id("PRETTY_NAME=\"Debian\"\nID=debian\n"),
            Some("debian".to_string())
        );
    }

    #[test]
    fn rating_thresholds() {
        let base = RateInput {
            ssh_failed: Some(0),
            ssh_stale: false,
            hours: 24,
            ssh_sources: Some(0),
            listen_total: Some(5),
            listen_any: Some(2),
            uid0: Some(1),
            updates_security: Some(0),
            updates_total: Some(0),
            firewall_label: "loaded",
            unavailable_core: 0,
        };
        assert_eq!(rate(&base), ("ok", 0));
        // 120 failures in 24h = 5/h -> notice; 1200 = 50/h -> risk.
        assert_eq!(
            rate(&RateInput {
                ssh_failed: Some(120),
                ..base_ref()
            })
            .0,
            "notice"
        );
        assert_eq!(
            rate(&RateInput {
                ssh_failed: Some(1200),
                ..base_ref()
            })
            .0,
            "risk"
        );
        assert_eq!(
            rate(&RateInput {
                uid0: Some(2),
                ..base_ref()
            })
            .0,
            "risk"
        );
        assert_eq!(
            rate(&RateInput {
                listen_any: Some(15),
                ..base_ref()
            })
            .0,
            "notice"
        );
        assert_eq!(
            rate(&RateInput {
                unavailable_core: 1,
                ..base_ref()
            })
            .0,
            "notice"
        );
        // A readable but stale auth log must not rate as clean.
        assert_eq!(
            rate(&RateInput {
                ssh_stale: true,
                ..base_ref()
            })
            .0,
            "notice"
        );
        assert_eq!(
            rate(&RateInput {
                ssh_failed: None,
                listen_total: None,
                uid0: None,
                ..base_ref()
            }),
            ("unavailable", 0)
        );
        fn base_ref() -> RateInput {
            RateInput {
                ssh_failed: Some(0),
                ssh_stale: false,
                hours: 24,
                ssh_sources: Some(0),
                listen_total: Some(5),
                listen_any: Some(2),
                uid0: Some(1),
                updates_security: Some(0),
                updates_total: Some(0),
                firewall_label: "loaded",
                unavailable_core: 0,
            }
        }
    }

    #[test]
    fn firewall_states() {
        assert_eq!(
            firewall_assess(true, true, false, false, true, false).0,
            "loaded"
        );
        assert_eq!(
            firewall_assess(true, false, false, true, false, false).0,
            "loaded"
        );
        assert_eq!(
            firewall_assess(true, false, false, false, false, false).0,
            "not_loaded"
        );
        let unknown = firewall_assess(false, false, false, false, false, false);
        assert_eq!(
            (unknown.0, unknown.1, unknown.2),
            ("unknown", None, "unavailable")
        );
        // Denied is unknown, never a false not_loaded.
        let denied = firewall_assess(true, false, false, false, false, true);
        assert_eq!(
            (denied.0, denied.1, denied.2),
            ("unknown", None, "unavailable")
        );
    }

    #[test]
    fn encode_truncates_detail_rows_only() {
        let mut rows = vec![
            row("overall", 0, Some("ok".into()), Some(0), "ok", None),
            row("listen_truncated", 0, None, Some(0), "ok", None),
        ];
        for rank in 1..=128 {
            rows.push(row(
                "listen_port",
                rank,
                Some(format!("tcp6/{rank}")),
                Some(rank as u64),
                "ok",
                Some("specific · ".to_string() + &"x".repeat(110)),
            ));
        }
        let report = Report {
            schema_version: 1,
            plugin: ID,
            version: VERSION,
            checked_at_ms: 1_780_000_000_000,
            duration_ms: 5,
            results: rows,
        };
        let line = encode(report).unwrap();
        assert!(line.len() + 1 <= MAX_STDOUT);
        assert!(line.contains("\"overall\""));
        // Rows dropped for size are reflected in listen_truncated.
        let value: serde_json::Value = serde_json::from_str(&line).unwrap();
        let results = value["results"].as_array().unwrap();
        let kept = results
            .iter()
            .filter(|r| r["kind"] == "listen_port")
            .count();
        let truncated = results
            .iter()
            .find(|r| r["kind"] == "listen_truncated")
            .unwrap();
        assert_eq!(truncated["value"].as_u64().unwrap(), (128 - kept) as u64);
        assert_eq!(truncated["status"], "notice");
    }
}
