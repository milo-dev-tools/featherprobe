use super::*;
use crate::plugins::{descriptor::parse, restrict, Descriptor, Guard, Runner};
use std::time::{Duration, Instant};

fn draft() -> Value {
    let mut doc = parse(include_bytes!(
        "../../../../plugins/trinet/plugin.draft.json"
    ))
    .unwrap();
    doc["manifest"]["artifacts"] = json!({"linux-aarch64":{},"linux-x86_64":{}});
    doc
}

#[test]
fn fixed_program_and_parameters_only() {
    let desc = Descriptor::new(draft()).unwrap();
    assert!(matches!(desc.network(), restrict::Network::Https));
    let (_, defaults) = desc.arguments(&json!({})).unwrap();
    assert_eq!(
        defaults,
        json!({"regions":["bj","sh","gd"],"carriers":CARRIERS,"samples":3,"ip":"4"})
    );
    let (argv, _) = desc
        .arguments(&json!({"regions":REGIONS,"ip":"6","samples":5}))
        .unwrap();
    assert!(argv.contains(&REGIONS.join(",")));
    for bad in [
        json!({"regions":["bj","bj"]}),
        json!({"regions":[]}),
        json!({"regions":["127.0.0.1"]}),
        json!({"carriers":["ct,cu"]}),
        json!({"ip":"both"}),
        json!({"samples":6}),
        json!({"port":80}),
        json!({"target":"localhost"}),
        json!({"samples":3.0}),
    ] {
        assert_eq!(desc.arguments(&bad).unwrap_err(), "invalid_params");
    }
    for (path, value) in [
        ("/manifest/id", json!("featherprobe-other")),
        ("/manifest/permissions", json!(["network.https"])),
        (
            "/manifest/permissions",
            json!(["network.tcp_connect", "network.icmp"]),
        ),
        ("/manifest/version", json!("0.1.1")),
        ("/manifest/category", json!("system")),
        ("/manifest/limits/timeout_sec", json!(121)),
        ("/manifest/limits/min_interval_sec", json!(60)),
        ("/manifest/cache_ttl_sec", json!(0)),
        ("/manifest/parameters/samples/maximum", json!(6)),
        ("/manifest/parameters/carriers/choices/0", json!("example")),
        ("/manifest/parameters/regions/choices/0", json!("test")),
        ("/metadata/min_agent_version", json!("0.12.0")),
        ("/metadata/author", json!("other")),
    ] {
        let mut altered = draft();
        *altered.pointer_mut(path).unwrap() = value;
        assert!(
            matches!(Descriptor::new(altered), Err("policy_denied")),
            "{path}"
        );
    }
    let mut costly = draft();
    costly["cost"] = json!({"network_bytes":1024});
    assert!(matches!(Descriptor::new(costly), Err("policy_denied")));
}

#[test]
fn rows_match_the_authorized_selection() {
    let desc = Descriptor::new(draft()).unwrap();
    let (_, params) = desc.arguments(&json!({})).unwrap();
    let report = desc
        .report(
            include_bytes!("../../../../plugins/trinet/report.example.json"),
            &params,
        )
        .unwrap();
    let rows = report["results"].as_array().unwrap();
    assert!(!valid_rows(&rows[..rows.len() - 1], &params));
    for (key, value) in [
        ("status", json!("partial")),
        ("attempts", json!(4)),
        ("successful", json!(2)),
        ("jitter_ms", Value::Null),
        ("median_ms", json!(120000)),
        ("ip", json!("6")),
        ("carrier", json!("cu")),
        ("region", json!("xj")),
        ("address", json!("127.0.0.1")),
    ] {
        let mut altered = rows.clone();
        altered[0][key] = value;
        assert!(!valid_rows(&altered, &params), "{key}");
    }
}

#[test]
fn metrics_match_error_classes_and_sample_counts() {
    let mut row = json!({"attempts":3,"successful":0,"timeouts":3,"refused":0,"unreachable":0,
        "min_ms":null,"median_ms":null,"max_ms":null,"jitter_ms":null,"status":"timeout"});
    assert!(valid_measurement(&row, 3));
    assert!(!valid_measurement(&row, 4));
    row["status"] = json!("deadline");
    assert!(!valid_measurement(&row, 3));
    assert!(valid_measurement(&row, 4));
    row["status"] = json!("unavailable");
    assert!(!valid_measurement(&row, 3));
    row["timeouts"] = json!(2);
    row["refused"] = json!(1);
    assert!(valid_measurement(&row, 3));
    row["status"] = json!("partial");
    row["successful"] = json!(1);
    row["refused"] = json!(0);
    for key in ["min_ms", "median_ms", "max_ms"] {
        row[key] = json!(12.0);
    }
    assert!(valid_measurement(&row, 3));
    row["max_ms"] = json!(13.0);
    assert!(!valid_measurement(&row, 3));
    row["successful"] = json!(2);
    row["timeouts"] = json!(1);
    row["jitter_ms"] = json!(0.99);
    assert!(!valid_measurement(&row, 3));
    row["median_ms"] = json!(12.50);
    assert!(valid_measurement(&row, 3));
    row["jitter_ms"] = json!(0.92);
    assert!(!valid_measurement(&row, 3));
}

// Test-only fixture. Give the VM loopback-only IPv4 and IPv6 aliases and map
// bj-ct-v{4,6} to the listeners below, bj-cu-v4 to a closed loopback alias,
// and the rest to 127.0.0.1. No production key or external interface is used.
#[test]
#[ignore = "isolated Linux VM with temporary test signatures and loopback-only host aliases"]
fn signed_trinet_in_offline_vm() {
    assert_eq!(std::env::var("FP_OFFLINE_TRINET").as_deref(), Ok("1"));
    let interfaces: Vec<_> = std::fs::read_dir("/sys/class/net")
        .unwrap()
        .map(|p| p.unwrap().file_name())
        .collect();
    assert_eq!(interfaces, ["lo"]);
    let _v4 = std::net::TcpListener::bind("93.184.216.34:80").unwrap();
    let _v6 = std::net::TcpListener::bind("[2001:4860:4860::8888]:80").unwrap();
    let mut node = Runner::new("wss://panel.example/ws/agent");
    let mut hello = Value::Null;
    node.advertise(&mut hello);
    let pkg = hello["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == ID)
        .unwrap();
    let request = |n, params: Value| {
        json!({"type":"plugin_run","protocol_version":1,"plugin":ID,
        "version":pkg["version"],"descriptor_sha256":pkg["descriptor_sha256"],"timeout_sec":120,
        "run_id": format!("ab335da9-fce1-41de-8721-fef3d32b874{n}"), "params":params})
    };
    let run = |node: &mut Runner, guard: &mut Guard, req: &Value| {
        let reply = node.handle(req, guard).unwrap();
        assert_eq!(reply["type"], "plugin_started", "{reply}");
        let end = Instant::now() + Duration::from_secs(15);
        while Instant::now() < end {
            if let Some(reply) = node.poll() {
                if reply["type"] == "plugins_updated" {
                    continue;
                }
                assert_eq!(reply["type"], "plugin_result", "{reply}");
                return reply["report"]["results"].as_array().unwrap().clone();
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        panic!("offline fixture timed out");
    };
    let mut guard = Guard::default();
    let req = request(1, json!({"regions":REGIONS}));
    let mut invalid = req.clone();
    invalid["descriptor_sha256"] = json!("a".repeat(64));
    assert_eq!(
        node.handle(&invalid, &mut guard).unwrap()["code"],
        "verification_failed"
    );
    let rows = run(&mut node, &mut guard, &req);
    assert_eq!(rows.len(), 93);
    assert_eq!(rows[0]["successful"], 3, "{:?}", rows[0]);
    assert_eq!(rows[1]["refused"], 3, "{:?}", rows[1]);
    assert!(rows[2..]
        .iter()
        .all(|row| row["status"] == "no_public_address"));
    let v6 = request(
        2,
        json!({"regions":["bj"],"carriers":["ct"],"samples":5,"ip":"6"}),
    );
    assert_eq!(
        node.handle(&v6, &mut guard).unwrap()["code"],
        "rate_limited"
    );
    let rows = run(&mut node, &mut Guard::default(), &v6);
    assert_eq!(rows[0]["successful"], 5);
    let mut cancel = request(3, json!({}));
    let mut guard = Guard::default();
    assert_eq!(
        node.handle(&cancel, &mut guard).unwrap()["type"],
        "plugin_started"
    );
    cancel["type"] = json!("plugin_cancel");
    assert_eq!(
        node.handle(&cancel, &mut guard).unwrap()["code"],
        "cancelled"
    );
    assert!(node.active.is_none());
}
