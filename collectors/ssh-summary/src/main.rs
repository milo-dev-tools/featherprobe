//! One-shot, no dependencies. Read only the already-open stdin file and
//! return counters. Neither user-controlled strings nor errors go to stdout.
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::fd::AsFd;
use std::process::ExitCode;

const LIMIT: u64 = 1 << 20;
const UNAVAILABLE: u8 = 3;

// The helper shares UID 65534 with other unprivileged programs. Disable
// process dumps and same-UID debugging before reading any log bytes.
#[cfg(target_os = "linux")]
fn private_process() -> bool {
    use std::os::raw::{c_int, c_ulong};
    const PR_SET_DUMPABLE: c_int = 4;
    unsafe extern "C" {
        fn prctl(option: c_int, ...) -> c_int;
    }
    let zero: c_ulong = 0;
    // SAFETY: PR_SET_DUMPABLE accepts one scalar, followed by three zeros.
    unsafe { prctl(PR_SET_DUMPABLE, zero, zero, zero, zero) == 0 }
}

#[derive(Default, Debug, PartialEq)]
struct Summary {
    failed_password: u64,
    failed_publickey: u64,
    bytes: u64,
    truncated: bool,
}

// Match the program tag at the syslog header boundary. A username or an
// unrelated application's message containing "sshd[...]" is not evidence.
enum Event {
    Password,
    Publickey,
    Other,
}

fn event(line: &[u8]) -> Option<Event> {
    let mut words = line
        .split(u8::is_ascii_whitespace)
        .filter(|w| !w.is_empty());
    let first = words.next()?;
    if first.len() == 3 && first.iter().all(u8::is_ascii_alphabetic) {
        let day = words.next()?;
        if day.len() > 2 || !day.iter().all(u8::is_ascii_digit) || !words.next()?.contains(&b':') {
            return None;
        }
    } else if first.get(4) != Some(&b'-') || first.get(10) != Some(&b'T') {
        return None;
    }
    words.next()?; // hostname
    let tag = words.next()?.strip_suffix(b":")?;
    if tag != b"sshd" && tag != b"sshd-session" && tag != b"sshd-auth" {
        let pid = tag
            .strip_prefix(b"sshd[")
            .or_else(|| tag.strip_prefix(b"sshd-session["))
            .or_else(|| tag.strip_prefix(b"sshd-auth["))?
            .strip_suffix(b"]")?;
        if pid.is_empty() || !pid.iter().all(u8::is_ascii_digit) {
            return None;
        }
    }
    if words.next()? != b"Failed" {
        return Some(Event::Other);
    }
    let method = words.next()?;
    Some(match (method, words.next()?) {
        (b"password", b"for") => Event::Password,
        (b"publickey", b"for") => Event::Publickey,
        _ => Event::Other,
    })
}

fn summarize(mut file: impl Read + Seek) -> io::Result<Option<Summary>> {
    let size = file.seek(SeekFrom::End(0))?;
    let bytes = size.min(LIMIT);
    file.seek(SeekFrom::Start(size - bytes))?;
    let mut reader = BufReader::new(file.take(bytes));
    let mut result = Summary {
        bytes,
        truncated: size > LIMIT,
        ..Default::default()
    };
    if result.truncated {
        // The tail can begin in the middle of a record.
        reader.skip_until(b'\n')?;
    }
    let mut complete = false;
    let mut line = Vec::with_capacity(512);
    loop {
        line.clear();
        // Cap scratch space even for a single malformed megabyte-long line.
        let n = (&mut reader).take(4096).read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        if !line.ends_with(b"\n") {
            reader.skip_until(b'\n')?;
            continue;
        }
        if let Some(record) = event(&line) {
            complete = true;
            match record {
                Event::Password => result.failed_password += 1,
                Event::Publickey => result.failed_publickey += 1,
                Event::Other => {}
            }
        }
    }
    // A concurrent truncate is not a clean zero.
    Ok((complete && reader.get_ref().limit() == 0).then_some(result))
}

fn main() -> ExitCode {
    if std::env::args_os().len() != 1 {
        return ExitCode::from(2);
    }
    #[cfg(target_os = "linux")]
    if !private_process() {
        return ExitCode::from(UNAVAILABLE);
    }
    let Ok(fd) = io::stdin().as_fd().try_clone_to_owned() else {
        return ExitCode::from(UNAVAILABLE);
    };
    let Ok(Some(s)) = summarize(File::from(fd)) else {
        return ExitCode::from(UNAVAILABLE);
    };
    println!(
        r#"{{"action":"ssh_summary","failed_password":{},"failed_publickey":{},"bytes":{},"truncated":{}}}"#,
        s.failed_password, s.failed_publickey, s.bytes, s.truncated,
    );
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    const LOGIN: &[u8] = b"Dec  2 11:09:07 host sshd[23]: Accepted publickey for test\n";
    const FAIL: &[u8] = b"Jan 22 01:02:03 host sshd[121]: Failed password for invalid user foo\n";

    #[test]
    fn counts_only_the_sshd_message_not_a_quoted_event() {
        let lines = [
            LOGIN,
            FAIL,
            b"2026-01-23T01:02:03.0000Z host sshd-session[665]: Failed publickey for test\n",
            b"Dec 22 11:00:12 host sshd-auth[41]: Failed publickey for user\n",
            b"Dec 22 11:00:12 host program: sshd[41]: Failed password for user\n",
            b"Dec 22 11:00:12 host sshd[41]: Invalid user Failed password for user\n",
            b"Dec 22 11:00:12 host sshd[wrong]: Failed password for user\n",
            b"Dec 22 11:00:12 host sshd[41]: Failed password for unfinished",
        ]
        .concat();
        let result = summarize(Cursor::new(&lines)).unwrap().unwrap();
        assert_eq!(
            result,
            Summary {
                failed_password: 1,
                failed_publickey: 2,
                bytes: lines.len() as u64,
                truncated: false,
            }
        );
    }

    #[test]
    fn unavailable_is_distinct_from_zero_failures() {
        for bytes in [
            &b""[..],
            b"Dec  2 22:23:24 host sudo: session opened\n",
            b"unrecognized\n",
            b"\n",
            &FAIL[..FAIL.len() - 1],
        ] {
            assert!(summarize(Cursor::new(bytes)).unwrap().is_none());
        }
        let result = summarize(Cursor::new(LOGIN)).unwrap().unwrap();
        assert_eq!(result.failed_password + result.failed_publickey, 0);
    }

    #[test]
    fn bounds_log_tail_and_discards_fragments_and_long_lines() {
        let mut log = FAIL.to_vec();
        log.resize(LIMIT as usize + 1, b'A');
        log.push(b'\n');
        log.extend_from_slice(&FAIL[..FAIL.len() - 1]);
        log.extend_from_slice(&[b'x'; 8192]);
        log.push(b'\n');
        log.extend_from_slice(FAIL);
        let result = summarize(Cursor::new(log)).unwrap().unwrap();
        assert_eq!(
            result,
            Summary {
                failed_password: 1,
                failed_publickey: 0,
                bytes: LIMIT,
                truncated: true
            }
        );
    }
}
