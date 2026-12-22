//! Inclusive IPv4 range ends, ASN and registry region, in network byte order.
use std::net::Ipv4Addr;

const WIDTH: usize = 10;
pub struct Networks(Vec<u8>);

impl Networks {
    pub fn load() -> Option<Self> {
        let bytes = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(
            include_bytes!("../data/ip2asn.zlib"),
            8 * 1024 * 1024,
        )
        .ok()?;
        (!bytes.is_empty() && bytes.len() % WIDTH == 0).then_some(Self(bytes))
    }

    pub fn lookup(&self, ip: Ipv4Addr) -> Option<(u32, Option<&str>)> {
        let (ranges, _) = self.0.as_chunks::<WIDTH>();
        let pos = ranges.partition_point(|row| row[..4] < ip.octets()[..]);
        let entry = ranges.get(pos)?;
        let number = u32::from_be_bytes(entry[4..8].try_into().ok()?);
        let country = std::str::from_utf8(&entry[8..]).ok().filter(|v| *v != "--");
        (number != 0).then_some((number, country))
    }
}

// Identify the network of this responding transit hop only. Do not infer a
// transport product (such as GIA vs GT) or a route from the destination.
pub fn line(asn: Option<u32>) -> &'static str {
    match asn {
        Some(4134) => "ct163",
        Some(4809) => "cn2",
        Some(4837) => "cu4837",
        Some(9929) => "cu9929",
        Some(10099) => "cug",
        Some(58453) => "cmi",
        Some(58807) => "cmin2",
        Some(9808) => "cmnet",
        Some(4538) => "cernet",
        _ => "unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn backbone_examples_and_reserved_space() {
        let table = Networks::load().unwrap();
        for (ip, id, code) in [
            ("202.97.40.101", 4134, "ct163"),
            ("219.158.36.161", 4837, "cu4837"),
            ("223.120.10.85", 58453, "cmi"),
            ("221.183.55.110", 9808, "cmnet"),
            ("202.115.255.210", 4538, "cernet"),
        ] {
            let number = table.lookup(ip.parse().unwrap()).unwrap().0;
            assert_eq!(number, id);
            assert_eq!(line(Some(number)), code);
        }
        for ip in [
            "0.0.0.0",
            "10.0.0.1",
            "192.0.2.1",
            "192.168.1.1",
            "255.255.255.255",
        ] {
            assert_eq!(table.lookup(ip.parse().unwrap()), None);
        }
    }
}
