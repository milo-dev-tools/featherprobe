//! Linux process rankings. Only /proc/<pid>/stat is read. The command line,
//! environment, usernames and paths are never requested.
use std::time::Instant;

#[derive(Clone)]
pub struct Entry {
    pub pid: u32,
    pub name: String,
    pub cpu: Option<f64>,
    pub rss_mib: Option<f64>,
}

pub struct Ranks {
    pub cpu: Vec<Entry>,
    pub memory: Vec<Entry>,
    pub visible: usize,
    pub truncated: bool,
}

struct Reading {
    pid: u32,
    name: String,
    ticks: u64,
    start: u64,
    pages: Option<u64>,
    at: Instant,
}

#[derive(Default)]
pub struct Snapshot {
    readings: Vec<Reading>,
    truncated: bool,
}

#[cfg(any(target_os = "linux", test))]
fn process_name(bytes: &[u8]) -> String {
    let mut name = String::new();
    for ch in String::from_utf8_lossy(bytes).chars() {
        // Keep one line of text with a strict JSON byte budget even when a
        // process supplies malformed UTF-8, controls or bidirectional overrides.
        let ch = match ch {
            '"'
            | '\\'
            | '\u{061c}'
            | '\u{200b}'..='\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2066}'..='\u{2069}' => '_',
            c if c.is_control() => '_',
            c => c,
        };
        if name.len() + ch.len_utf8() > 32 {
            break;
        }
        name.push(ch);
    }
    if name.trim().is_empty() {
        "?".into()
    } else {
        name
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_stat(pid: u32, bytes: &[u8], at: Instant) -> Option<Reading> {
    // Field 2 (comm) can itself contain spaces, parentheses and newlines.
    let begin = bytes.iter().position(|&b| b == b'(')?;
    let end = bytes.iter().rposition(|&b| b == b')')?;
    let actual = std::str::from_utf8(&bytes[..begin])
        .ok()?
        .trim()
        .parse::<u32>()
        .ok()?;
    if actual != pid || begin >= end {
        return None;
    }
    let mut fields = std::str::from_utf8(&bytes[end + 1..])
        .ok()?
        .split_ascii_whitespace();
    let user = fields.nth(11)?.parse::<u64>().ok()?; // field 14, starting at 3
    let system = fields.next()?.parse::<u64>().ok()?; // field 15
    let start = fields.nth(6)?.parse().ok()?; // field 22, skip child time etc.
    let pages = fields.nth(1)?.parse().ok(); // field 24, skip virtual size
    Some(Reading {
        pid,
        name: process_name(&bytes[begin + 1..end]),
        ticks: user.checked_add(system)?,
        start,
        pages,
        at,
    })
}

#[cfg(target_os = "linux")]
pub fn sample() -> Snapshot {
    use std::fs::{read_dir, File};
    use std::io::{ErrorKind, Read};
    use std::time::Duration;

    // Bound both scans under the plugin's 16 MiB address space and 5 s
    // deadline. A restricted /proc view can hide entries altogether.
    const LIMIT: usize = 8192;
    let started = Instant::now();
    let mut snapshot = Snapshot::default();
    let Ok(entries) = read_dir("/proc") else {
        snapshot.truncated = true;
        return snapshot;
    };
    let own_pid = std::process::id();
    let mut attempted = 0;
    let mut bytes = [0; 4096];
    for entry in entries {
        if started.elapsed() >= Duration::from_millis(750) {
            snapshot.truncated = true;
            break;
        }
        let Ok(entry) = entry else {
            snapshot.truncated = true;
            continue;
        };
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        if pid == own_pid {
            continue;
        }
        if attempted == LIMIT {
            snapshot.truncated = true;
            break;
        }
        attempted += 1;
        match File::open(entry.path().join("stat")).and_then(|mut f| f.read(&mut bytes)) {
            Ok(n) => match parse_stat(pid, &bytes[..n], Instant::now()) {
                Some(reading) => snapshot.readings.push(reading),
                None => snapshot.truncated = true,
            },
            // The process may have exited while the directory was enumerated.
            Err(e) if e.kind() == ErrorKind::NotFound || e.raw_os_error() == Some(libc::ESRCH) => {}
            Err(_) => snapshot.truncated = true,
        }
    }
    snapshot.readings.sort_unstable_by_key(|r| r.pid);
    snapshot
}

#[cfg(not(target_os = "linux"))]
pub fn sample() -> Snapshot {
    Snapshot::default()
}

fn cpu_percent(first: &Reading, last: &Reading, hz: i64) -> Option<f64> {
    // A PID can be recycled between samples. Use each process's own read
    // timestamps so scanning a large process table does not bias the rates.
    if first.start != last.start || hz <= 0 {
        return None;
    }
    let elapsed = last.at.checked_duration_since(first.at)?.as_secs_f64();
    let ticks = last.ticks.checked_sub(first.ticks)?;
    (elapsed > 0.0).then(|| 100.0 * ticks as f64 / hz as f64 / elapsed)
}

fn top_ten(list: &mut Vec<Entry>, candidate: &Entry, metric: fn(&Entry) -> Option<f64>) {
    let Some(score) = metric(candidate) else {
        return;
    };
    let index = list.partition_point(|e| {
        let value = metric(e).unwrap_or_default();
        value > score || (value == score && e.pid < candidate.pid)
    });
    if index < 10 {
        list.insert(index, candidate.clone());
        list.truncate(10);
    }
}

fn rank_with_units(first: &Snapshot, last: &Snapshot, hz: i64, page_size: i64) -> Ranks {
    let mut result = Ranks {
        cpu: Vec::new(),
        memory: Vec::new(),
        visible: last.readings.len(),
        truncated: first.truncated || last.truncated,
    };
    for r in &last.readings {
        let cpu = first
            .readings
            .binary_search_by_key(&r.pid, |v| v.pid)
            .ok()
            .and_then(|i| cpu_percent(&first.readings[i], r, hz));
        let rss_mib = r
            .pages
            .filter(|_| page_size > 0)
            .map(|pages| pages as f64 * page_size as f64 / 1_048_576.0);
        let item = Entry {
            pid: r.pid,
            name: r.name.clone(),
            cpu,
            rss_mib,
        };
        top_ten(&mut result.cpu, &item, |e| e.cpu);
        top_ten(&mut result.memory, &item, |e| e.rss_mib);
    }
    result
}

pub fn rank(first: &Snapshot, last: &Snapshot) -> Ranks {
    // SAFETY: sysconf only reads the system constants for the specified keys.
    #[cfg(target_os = "linux")]
    let (hz, page_size) = unsafe {
        (
            libc::sysconf(libc::_SC_CLK_TCK),
            libc::sysconf(libc::_SC_PAGESIZE),
        )
    };
    #[cfg(not(target_os = "linux"))]
    let (hz, page_size) = (0, 0);
    rank_with_units(first, last, hz, page_size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn reading(pid: u32, ticks: u64, pages: u64, at: Instant) -> Reading {
        Reading {
            pid,
            name: format!("task{pid}"),
            start: 7,
            ticks,
            pages: Some(pages),
            at,
        }
    }

    #[test]
    fn stat_fields_skip_comm_and_child_time() {
        let line = b"17 (one ) (two)\nthree) S 1 2 3 4 5 6 7 8 9 10 45 15 99 98 17 0 1 0 102 670023 480 0\n";
        let t = Instant::now();
        let row = parse_stat(17, line, t).unwrap();
        assert_eq!(row.name, "one ) (two)_three");
        assert_eq!((row.ticks, row.start, row.pages), (60, 102, Some(480)));
        assert!(parse_stat(18, line, t).is_none());
        assert!(parse_stat(17, b"17 ) (broken", t).is_none());
        assert!(parse_stat(17, b"17 (gone) S", t).is_none());
    }

    #[test]
    fn process_names_are_bounded_single_line_text() {
        let text = process_name(b"\xff\n\t\"\\");
        assert_eq!(text, "�____");
        assert_eq!(process_name(b""), "?");
        assert_eq!(process_name("进".repeat(20).as_bytes()).len(), 30);
        assert_eq!(process_name("abc\u{202e}def".as_bytes()), "abc_def");
    }

    #[test]
    fn cpu_uses_elapsed_time_and_excludes_reused_pids() {
        let t = Instant::now();
        let a = reading(1, 3, 256, t);
        let mut b = reading(1, 103, 256, t + Duration::from_millis(500));
        assert_eq!(cpu_percent(&a, &b, 100), Some(200.0));
        assert_eq!(cpu_percent(&a, &a, 100), None);
        assert_eq!(cpu_percent(&b, &a, 100), None);
        assert_eq!(cpu_percent(&a, &b, 0), None);
        b.start += 1;
        assert_eq!(cpu_percent(&a, &b, 100), None);
    }

    #[test]
    fn independent_rankings_with_memory_only_new_process() {
        let t = Instant::now();
        let mut first = Snapshot::default();
        let mut last = Snapshot::default();
        for n in 1..=14 {
            first.readings.push(reading(n, 0, 0, t));
            last.readings
                .push(reading(n, n as u64, 64, t + Duration::from_secs(1)));
        }
        last.readings
            .push(reading(15, 500, 128, t + Duration::from_secs(1)));
        first.truncated = true;
        let ranks = rank_with_units(&first, &last, 100, 16384);
        assert!(ranks.truncated);
        assert_eq!(ranks.visible, 15);
        assert_eq!((ranks.cpu.len(), ranks.memory.len()), (10, 10));
        assert_eq!(ranks.cpu[0].pid, 14);
        assert_eq!(ranks.cpu[9].pid, 5);
        assert_eq!(ranks.memory[0].pid, 15);
        assert_eq!(ranks.memory[0].cpu, None);
        assert_eq!(ranks.memory[0].rss_mib, Some(2.0));
        assert_eq!(ranks.memory[1].pid, 1);
        assert_eq!(ranks.memory[9].pid, 9);
        let missing = rank_with_units(&first, &last, -1, -1);
        assert!(missing.memory.is_empty() && missing.cpu.is_empty());
    }
}
