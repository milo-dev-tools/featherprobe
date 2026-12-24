//! Load only the address family in use. Keep all lookups and AS labels local.
use std::net::IpAddr;

#[path = "../../backtrace/src/networks.rs"]
mod ipv4;
pub use ipv4::line;

pub enum Table {
    V4(ipv4::Networks),
    V6(Vec<u8>),
}

// Each entry holds an inclusive IPv6 range end, a big-endian ASN and its
// two-letter registration code. AS zero marks gaps, not a transit network.
const WIDTH: usize = 22;

impl Table {
    pub fn load(family: &str) -> Option<Self> {
        match family {
            "4" => ipv4::Networks::load().map(Self::V4),
            "6" => {
                let bytes = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(
                    include_bytes!("../data/ip2asn-v6.zlib"),
                    4 * 1024 * 1024,
                )
                .ok()?;
                (!bytes.is_empty() && bytes.len() % WIDTH == 0).then_some(Self::V6(bytes))
            }
            _ => None,
        }
    }

    pub fn lookup(&self, ip: IpAddr) -> Option<(u32, Option<&str>)> {
        match (self, ip) {
            (Self::V4(table), IpAddr::V4(addr)) => table.lookup(addr),
            (Self::V6(bytes), IpAddr::V6(addr)) => {
                let (ranges, _) = bytes.as_chunks::<WIDTH>();
                let pos = ranges.partition_point(|row| row[..16] < addr.octets()[..]);
                let row = ranges.get(pos)?;
                let asn = u32::from_be_bytes(row[16..20].try_into().ok()?);
                let country = std::str::from_utf8(&row[20..]).ok().filter(|s| *s != "--");
                (asn != 0).then_some((asn, country))
            }
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipv6_lookup_has_inclusive_ends_and_keeps_unknowns() {
        let table = Table::load("6").unwrap();
        for (addr, asn, cc, label) in [
            ("2400:9380:8001::", 4134, "CN", "ct163"),
            ("2400:9380:9001:ffff:ffff:ffff:ffff:ffff", 4809, "CN", "cn2"),
            ("2402:4f00::1", 58453, "HK", "cmi"),
            ("2402:4f00:f000::1", 58807, "HK", "cmin2"),
            ("2408:8120:1::2", 9929, "CN", "cu9929"),
            ("2001:4860:4860::8888", 15169, "US", "unknown"),
        ] {
            let found = table.lookup(addr.parse().unwrap()).unwrap();
            assert_eq!(found, (asn, Some(cc)));
            assert_eq!(line(Some(found.0)), label);
        }
        for addr in ["::", "::1", "2001:db8::1", "fd00::1", "fe80::1", "8.8.8.8"] {
            assert_eq!(table.lookup(addr.parse().unwrap()), None);
        }
    }
}
