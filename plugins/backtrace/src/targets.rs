// Shared with the Agent. Target IDs and destinations are part of the reviewed release.
use std::net::Ipv4Addr;

pub const TARGETS: [(&str, Ipv4Addr); 13] = [
    ("bj_ct", Ipv4Addr::new(219, 141, 147, 210)),
    ("sh_ct", Ipv4Addr::new(202, 96, 209, 133)),
    ("gz_ct", Ipv4Addr::new(202, 96, 128, 86)),
    ("cd_ct", Ipv4Addr::new(118, 112, 11, 12)),
    ("bj_cu", Ipv4Addr::new(202, 106, 50, 1)),
    ("sh_cu", Ipv4Addr::new(210, 22, 97, 1)),
    ("gz_cu", Ipv4Addr::new(210, 21, 196, 6)),
    ("cd_cu", Ipv4Addr::new(119, 6, 6, 6)),
    ("bj_cm", Ipv4Addr::new(221, 179, 155, 161)),
    ("sh_cm", Ipv4Addr::new(211, 136, 112, 200)),
    ("gz_cm", Ipv4Addr::new(120, 196, 165, 24)),
    ("cd_cm", Ipv4Addr::new(211, 137, 96, 205)),
    ("cd_edu", Ipv4Addr::new(202, 112, 14, 151)),
];
