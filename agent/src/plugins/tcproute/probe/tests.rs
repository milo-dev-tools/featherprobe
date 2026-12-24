// Receive-side parser tests only. These byte slices never leave this process.
use super::*;

#[test]
fn ipv4_checks_the_quoted_connection_and_type() {
    let local = "192.0.2.2:30253".parse().unwrap();
    let peer = "93.184.216.35:80".parse().unwrap();
    let mut p = [0u8; 56];
    p[0] = 0x45;
    p[3] = 56;
    p[9] = 1;
    p[12..20].copy_from_slice(&[192, 0, 2, 1, 192, 0, 2, 2]);
    p[20] = 11;
    p[28] = 0x45;
    p[31] = 60;
    p[37] = 6;
    p[40..48].copy_from_slice(&[192, 0, 2, 2, 93, 184, 216, 35]);
    p[48..52].copy_from_slice(&[0x76, 0x2d, 0, 80]);
    let sum = p[20..]
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| u32::from(u16::from_be_bytes(*b)))
        .sum::<u32>();
    let check = !((sum + (sum >> 16)) as u16);
    p[22..24].copy_from_slice(&check.to_be_bytes());
    assert_eq!(
        v4(&p, local, peer),
        Some(("hop", Some("192.0.2.1".parse().unwrap())))
    );
    for len in 0..p.len() {
        assert!(v4(&p[..len], local, peer).is_none());
    }
    assert!(v4(&p, "192.0.2.2:30254".parse().unwrap(), peer).is_none());
    assert!(v4(&p, local, "93.184.216.36:80".parse().unwrap()).is_none());
    assert!(v4(&p, local, "93.184.216.35:443".parse().unwrap()).is_none());
    for index in [0, 6, 9, 16, 20, 22, 28, 37, 40, 44, 48, 50] {
        let mut changed = p;
        changed[index] ^= 1;
        assert!(v4(&changed, local, peer).is_none());
    }
}

#[test]
fn ipv6_ignores_unrelated_messages_and_extension_headers() {
    let local = "[2001:db8:1::2]:30253".parse().unwrap();
    let peer = "[2001:4860:4860::8844]:80".parse().unwrap();
    let router = "2001:db8:1::1".parse().unwrap();
    let mut p = [0u8; 68];
    p[0] = 3;
    p[8] = 0x60;
    p[13] = 40;
    p[14] = 6;
    p[16..32].copy_from_slice(&"2001:db8:1::2".parse::<Ipv6Addr>().unwrap().octets());
    p[32..48].copy_from_slice(&"2001:4860:4860::8844".parse::<Ipv6Addr>().unwrap().octets());
    p[48..52].copy_from_slice(&[0x76, 0x2d, 0, 80]);
    p[61] = 2;
    assert_eq!(
        v6(&p, router, local, peer),
        Some(("hop", Some(IpAddr::V6(router))))
    );
    for len in 0..56 {
        assert!(v6(&p[..len], router, local, peer).is_none());
    }
    for index in [0, 1, 14, 16, 32, 48, 50, 61] {
        let mut changed = p;
        changed[index] ^= 1;
        assert!(v6(&changed, router, local, peer).is_none());
    }
    assert!(v6(&p, Ipv6Addr::LOCALHOST, local, peer).is_none());
    p[0] = 1;
    assert_eq!(
        v6(&p, router, local, peer),
        Some(("unreachable", Some(IpAddr::V6(router))))
    );
}
