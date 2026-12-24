use super::*;

#[test]
fn local_only_default_and_invalid_arguments() {
    let options = parse(&[]).unwrap();
    assert_eq!(options.checks, ["local"]);
    assert_eq!(options.families, ["4", "6"]);
    let line = report(&options, |kind, family, end| {
        assert_eq!((kind, family), ("local", "system"));
        local::run(end)
    })
    .unwrap();
    assert!(line.len() < OUTPUT_LIMIT && !line.contains('\n'));
    for bad in [
        vec!["--checks", ""],
        vec!["--checks", "local,local"],
        vec!["--checks", "local,"],
        vec!["--checks", "bgp, nat"],
        vec!["--checks", "https://example.org"],
        vec!["--ip", "auto"],
        vec!["--ip", "4", "--ip", "6"],
        vec!["--checks", "bgp", "--checks", "nat"],
        vec!["--host", "1.1.1.1"],
        vec!["--checks"],
    ] {
        assert!(parse(&bad).is_none(), "{bad:?}");
    }
}

#[test]
fn requested_order_and_every_field_survive_all_failed_checks() {
    let options = parse(&["--checks", "nat,local,bgp", "--ip", "both"]).unwrap();
    let line = report(&options, |kind, family, _| {
        dispatch(kind, family, Instant::now())
    })
    .unwrap();
    let data: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(data["plugin"], ID);
    assert_eq!(data["version"], "0.1.0");
    assert_eq!(data["schema_version"], 1);
    let rows = data["results"].as_array().unwrap();
    let kinds = rows
        .iter()
        .map(|r| (r["kind"].as_str().unwrap(), r["ip"].as_str().unwrap()))
        .collect::<Vec<_>>();
    assert_eq!(
        kinds,
        [
            ("nat", "4"),
            ("nat", "6"),
            ("congestion", "system"),
            ("available", "system"),
            ("qdisc", "system"),
            ("bgp", "4"),
            ("bgp", "6")
        ]
    );
    for row in rows {
        assert_eq!(row.as_object().unwrap().len(), 11);
        assert_eq!(row["status"], "unavailable");
        assert_eq!(row["reason"], "deadline");
        assert_eq!(row["samples"], 0);
        assert!(row["asn"].is_null() && row["value"].is_null());
    }
}
