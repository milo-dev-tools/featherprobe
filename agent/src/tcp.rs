//! Count ESTABLISHED rows without retaining a TCP table or allocating per line.

use std::fs::File;
use std::io::{self, BufRead, Read};

pub(super) fn established() -> u64 {
    // Share the same scratch space between IPv4 and IPv6. A missing or
    // unreadable table contributes zero, independently of the other family.
    let mut scratch = [0; 8192];
    ["/proc/net/tcp", "/proc/net/tcp6"]
        .into_iter()
        .map(|path| {
            File::open(path)
                .and_then(|f| count(f, &mut scratch))
                .unwrap_or(0)
        })
        .sum()
}

fn count(mut table: impl Read, scratch: &mut [u8]) -> io::Result<u64> {
    // Only the fourth field matters. Carry the parser across reads, even
    // when a buffer ends in the middle of the state code or a long row.
    let mut fields = 4; // Skip the header as if all four fields were consumed.
    let mut in_field = false;
    let mut matched = 0;
    let mut total = 0;
    loop {
        let n = match table.read(scratch) {
            Ok(0) => return Ok(total + u64::from(matched == 2)),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        let mut chunk = &scratch[..n];
        while !chunk.is_empty() {
            // Find the next row boundary with the standard byte search.
            // The last segment can be just the beginning of the next row.
            let mut rest = chunk;
            let end = rest.skip_until(b'\n')?;
            for &byte in &chunk[..end] {
                if fields == 4 {
                    break;
                }
                if byte.is_ascii_whitespace() {
                    fields += u8::from(in_field);
                    in_field = false;
                } else {
                    in_field = true;
                    if fields == 3 {
                        if b"01".get(matched) != Some(&byte) {
                            matched = 0;
                            fields = 4; // Wrong state or a longer token like 010.
                            break;
                        }
                        matched += 1;
                    }
                }
            }
            if chunk[end - 1] == b'\n' {
                total += u64::from(matched == 2);
                fields = 0;
                in_field = false;
                matched = 0;
            }
            chunk = rest;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_only_exact_established_states_across_arbitrary_read_boundaries() {
        let rows = b"sl local_address rem_address st\n\
            0: 0100007F:2710 0100007F:01BB 01 00000000:00000000\n\
            1: 00000000:0050 00000000:0000 0A 01\n\
            2:\t00000000000000000000000001000000:C000  00000000000000000000000001000000:0050\t01\r\n\
            3: local remote 010\n4: local remote 001\n5: local remote 0\n\
            6: local 01\n\n7: local remote 01";
        for size in 1..=rows.len() {
            assert_eq!(count(&rows[..], &mut vec![0; size]).unwrap(), 3);
        }
    }

    #[test]
    fn skips_header_and_handles_empty_tables_and_very_long_rows() {
        let mut scratch = [0; 127];
        for table in [
            "",
            "header",
            "sl local remote 01\n",
            "sl local remote st\n\n",
        ] {
            assert_eq!(count(table.as_bytes(), &mut scratch).unwrap(), 0);
        }
        let long = io::repeat(b'x').take(1 << 20);
        let rows = (&b"header\n0: local remote 01 "[..])
            .chain(long)
            .chain(&b"\n1: local remote 01\n"[..]);
        assert_eq!(count(rows, &mut scratch).unwrap(), 2);
    }

    #[test]
    fn retries_interrupts_and_rejects_partial_tables_on_error() {
        struct ErrorOnce(Option<io::ErrorKind>);
        impl Read for ErrorOnce {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                self.0.take().map_or(Ok(0), |kind| Err(kind.into()))
            }
        }
        let mut scratch = [0; 8];
        let rows = &b"header\n0: local remote 01\n"[..];
        let interrupted = ErrorOnce(Some(io::ErrorKind::Interrupted)).chain(rows);
        assert_eq!(count(interrupted, &mut scratch).unwrap(), 1);
        let failed = rows.chain(ErrorOnce(Some(io::ErrorKind::PermissionDenied)));
        assert!(count(failed, &mut scratch).is_err());
    }
}
