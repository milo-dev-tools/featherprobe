//! Pure v1.1 descriptor, argv and report checks. No data from a report is ever a command.
use super::{
    benchmark, install, mailcheck, netdiag, regionspeed, restrict::Network, tcproute, trinet,
    Result,
};
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fmt;

const INVALID: &str = "verification_failed";
const PARAMS: &str = "invalid_params";
const REPORT: &str = "invalid_report";
const MAX_SAFE: u64 = (1u64 << 53) - 1;
pub(super) const MAX_DESCRIPTOR: usize = 32768;

// serde_json::Value normally discards duplicate keys. Reject them, including
// differently escaped versions of a key, before validating the resulting map.
struct Unique(Value);
impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct JsonVisitor;
        impl<'de> Visitor<'de> for JsonVisitor {
            type Value = Unique;
            fn expecting(&self, fmt: &mut fmt::Formatter) -> fmt::Result {
                fmt.write_str("a JSON value without duplicate keys")
            }
            fn visit_bool<E: de::Error>(self, v: bool) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> std::result::Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_unit<E: de::Error>(self) -> std::result::Result<Unique, E> {
                Ok(Unique(Value::Null))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> std::result::Result<Unique, E> {
                if v.chars().any(|c| {
                    c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                }) {
                    return Err(E::custom("control characters"));
                }
                Ok(Unique(v.into()))
            }
            fn visit_seq<A: SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<Unique, A::Error> {
                let mut values = vec![];
                while let Some(Unique(value)) = seq.next_element()? {
                    values.push(value);
                }
                Ok(Unique(Value::Array(values)))
            }
            fn visit_map<A: MapAccess<'de>>(
                self,
                mut obj: A,
            ) -> std::result::Result<Unique, A::Error> {
                let mut values = Map::new();
                while let Some(key) = obj.next_key::<String>()? {
                    if values.contains_key(&key) {
                        return Err(de::Error::custom("duplicate JSON key"));
                    }
                    values.insert(key, obj.next_value::<Unique>()?.0);
                }
                Ok(Unique(Value::Object(values)))
            }
        }
        d.deserialize_any(JsonVisitor)
    }
}

pub(super) fn parse(bytes: &[u8]) -> Result<Value> {
    serde_json::from_slice::<Unique>(bytes)
        .map(|v| v.0)
        .map_err(|_| INVALID)
}

pub(super) fn valid_id(id: &str) -> bool {
    let Some(slug) = id.strip_prefix("featherprobe-") else {
        return false;
    };
    id != super::ID
        && id.len() <= 48
        && slug.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && slug.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

fn key(name: &str) -> bool {
    name.len() <= 32
        && !matches!(name, "constructor" | "prototype")
        && name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && name
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
}

fn keys(obj: &Value, required: &[&str], optional: &[&str]) -> bool {
    obj.as_object().is_some_and(|map| {
        required.iter().all(|k| map.contains_key(*k))
            && map
                .keys()
                .all(|k| required.contains(&k.as_str()) || optional.contains(&k.as_str()))
    })
}

fn label(v: &Value, max: usize) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && s.chars().count() <= max)
}

fn in_range(v: &Value, min: u64, max: u64) -> bool {
    v.as_u64().is_some_and(|n| (min..=max).contains(&n))
}

fn items(v: &Value, min: usize, max: usize, test: impl Fn(&str) -> bool) -> bool {
    v.as_array().is_some_and(|a| {
        (min..=max).contains(&a.len())
            && a.iter()
                .enumerate()
                .all(|(i, s)| s.as_str().is_some_and(&test) && !a[..i].contains(s))
    })
}

fn choices(v: &Value) -> bool {
    items(v, 1, 64, |s| {
        !s.is_empty()
            && s.len() <= 48
            && !s.starts_with(['-', '_'])
            && s.bytes()
                .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase() || b == b'-' || b == b'_')
    })
}

fn contains(v: &Value, item: &str) -> bool {
    v.as_array().is_some_and(|a| a.iter().any(|s| s == item))
}

fn parameter(name: &str, spec: &Value) -> bool {
    key(name)
        && !matches!(name, "json" | "help" | "version" | "pretty" | "list")
        && match spec["type"].as_str() {
            Some("integer") => {
                keys(spec, &["type", "minimum", "maximum", "default"], &[])
                    && in_range(&spec["minimum"], 0, i32::MAX as u64)
                    && in_range(&spec["maximum"], 0, i32::MAX as u64)
            }
            Some("enum" | "enum_list") => {
                keys(spec, &["type", "choices", "default"], &[]) && choices(&spec["choices"])
            }
            _ => false,
        }
}

fn field(spec: &Value) -> bool {
    if !label(&spec["label"], 64) || spec.get("nullable").is_some_and(|v| !v.is_boolean()) {
        return false;
    }
    match spec["type"].as_str() {
        Some("integer" | "number") => {
            let (Some(min), Some(max)) = (spec["minimum"].as_f64(), spec["maximum"].as_f64())
            else {
                return false;
            };
            keys(
                spec,
                &["type", "label", "minimum", "maximum"],
                &["nullable", "unit"],
            ) && min <= max
                && min >= -(MAX_SAFE as f64)
                && max <= MAX_SAFE as f64
                && (spec["type"] != "integer"
                    || (spec["minimum"].is_i64() && spec["maximum"].is_i64()))
                && spec.get("unit").is_none_or(|v| {
                    matches!(
                        v.as_str(),
                        Some("ms" | "s" | "min" | "bytes" | "pct" | "count")
                    )
                })
        }
        Some("enum") => {
            keys(spec, &["type", "label", "choices"], &["nullable"]) && choices(&spec["choices"])
        }
        Some("string") => {
            keys(spec, &["type", "label", "max_length"], &["nullable"])
                && in_range(&spec["max_length"], 1, 256)
        }
        Some("boolean") => keys(spec, &["type", "label"], &["nullable"]),
        _ => false,
    }
}

// Called only after field() accepts the declaration.
fn value_ok(spec: &Value, v: &Value) -> bool {
    if v.is_null() {
        return spec["nullable"] == true;
    }
    match spec["type"].as_str() {
        Some("integer" | "number") => {
            (spec["type"] != "integer" || v.is_i64())
                && v.as_f64().is_some_and(|n| {
                    (spec["minimum"].as_f64().unwrap()..=spec["maximum"].as_f64().unwrap())
                        .contains(&n)
                })
        }
        Some("enum") => v.as_str().is_some_and(|s| contains(&spec["choices"], s)),
        Some("string") => v
            .as_str()
            .is_some_and(|s| s.chars().count() <= spec["max_length"].as_u64().unwrap() as usize),
        Some("boolean") => v.is_boolean(),
        _ => false,
    }
}

fn valid_layout(report: &Value, params: &Value, views: &Value) -> bool {
    let fields = &report["fields"];
    let key_cols = &report["row_key"];
    let Some(views) = views.as_array() else {
        return false;
    };
    if !keys(
        report,
        &["row_key", "fields", "min_rows", "max_rows"],
        &["coverage"],
    ) || !in_range(&report["max_rows"], 1, 512)
        || !in_range(&report["min_rows"], 0, report["max_rows"].as_u64().unwrap())
        || !fields.as_object().is_some_and(|obj| {
            (1..=32).contains(&obj.len()) && obj.iter().all(|(k, v)| key(k) && field(v))
        })
        || !items(key_cols, 1, 4, |s| {
            matches!(
                fields[s]["type"].as_str(),
                Some("integer" | "enum" | "string")
            ) && fields[s]["nullable"] != true
        })
        || !(1..=8).contains(&views.len())
        || !views.iter().any(|v| v["type"] == "table")
    {
        return false;
    }
    let single = |v: &Value| key_cols.as_array().unwrap().len() == 1 && key_cols[0] == *v;
    if let Some(c) = report.get("coverage") {
        let Some(p) = c["parameter"].as_str() else {
            return false;
        };
        if !keys(c, &["parameter", "field"], &[])
            || !single(&c["field"])
            || params[p]["type"] != "enum_list"
            || report["min_rows"].as_u64().unwrap() > 1
        {
            return false;
        }
        let f = &fields[c["field"].as_str().unwrap()];
        if !items(
            &params[p]["choices"],
            1,
            report["max_rows"].as_u64().unwrap() as usize,
            |s| {
                if f["type"] == "integer" {
                    s.parse::<u64>()
                        .is_ok_and(|n| s == n.to_string() && value_ok(f, &n.into()))
                } else {
                    value_ok(f, &s.into())
                }
            },
        ) {
            return false;
        }
    }
    let numeric = |v: &Value| {
        v.as_str()
            .is_some_and(|s| matches!(fields[s]["type"].as_str(), Some("integer" | "number")))
    };
    views.iter().enumerate().all(|(i, v)| {
        !views[..i].contains(v)
            && match v["type"].as_str() {
                Some("table") => {
                    keys(v, &["type", "columns"], &[])
                        && items(&v["columns"], 1, 32, |s| fields.get(s).is_some())
                }
                Some("metric") => keys(v, &["type", "field"], &[]) && numeric(&v["field"]),
                Some("chart") => {
                    keys(v, &["type", "style", "x", "y"], &[])
                        && single(&v["x"])
                        && numeric(&v["y"])
                        && matches!(v["style"].as_str(), Some("line" | "bar"))
                }
                Some("status") => {
                    let Some(name) = v["field"].as_str() else {
                        return false;
                    };
                    let f = &fields[name];
                    keys(v, &["type", "field", "positive", "negative"], &[])
                        && f["type"] == "enum"
                        && items(&v["positive"], 1, 64, |s| {
                            contains(&f["choices"], s) && !contains(&v["negative"], s)
                        })
                        && items(&v["negative"], 1, 64, |s| contains(&f["choices"], s))
                }
                _ => false,
            }
    })
}

pub(super) struct Descriptor(Value);
impl Descriptor {
    pub(super) fn new(doc: Value) -> Result<Self> {
        let m = &doc["manifest"];
        let meta = &doc["metadata"];
        let l = &m["limits"];
        let params = &m["parameters"];
        let permissions = &m["permissions"];
        let min_agent = install::version(meta["min_agent_version"].as_str().ok_or(INVALID)?)?;
        if m["id"] == benchmark::ID {
            if !benchmark::reviewed(&doc) {
                return Err("policy_denied");
            }
        } else if m["id"] == mailcheck::ID {
            if !mailcheck::reviewed(&doc) {
                return Err("policy_denied");
            }
        } else if m["id"] == netdiag::ID {
            if !netdiag::reviewed(&doc) {
                return Err("policy_denied");
            }
        } else if m["id"] == regionspeed::ID {
            if !regionspeed::reviewed(&doc) {
                return Err("policy_denied");
            }
        } else if m["id"] == tcproute::ID {
            if !tcproute::reviewed(&doc) {
                return Err("policy_denied");
            }
        } else if m["id"] == trinet::ID {
            if !trinet::reviewed(&doc) {
                return Err("policy_denied");
            }
        } else if doc.get("cost").is_some()
            || !matches!(m["category"].as_str(), Some("system" | "network"))
            || !items(permissions, 0, 2, |s| {
                matches!(s, "system.read" | "network.https" | "network.icmp")
            })
            || (contains(permissions, "network.icmp")
                && (permissions.get(1).is_some()
                    || m["category"] != "network"
                    || min_agent < [0, 6, 0]))
            || !in_range(&l["memory_mib"], 1, 40)
        {
            return Err("policy_denied");
        }
        if min_agent > install::version(crate::AGENT_VERSION)? {
            return Err("unsupported_version");
        }
        if !keys(
            &doc,
            &[
                "standard_version",
                "metadata",
                "manifest",
                "report",
                "views",
            ],
            &["cost"],
        ) || doc["standard_version"] != "1.1"
            || !keys(
                meta,
                &["min_agent_version", "author", "description", "icon"],
                &[],
            )
            || !label(&meta["author"], 64)
            || !label(&meta["description"], 240)
            || !matches!(
                meta["icon"].as_str(),
                Some(
                    "activity"
                        | "network"
                        | "globe"
                        | "cpu"
                        | "hard-drive"
                        | "server"
                        | "gauge"
                        | "puzzle"
                )
            )
            || !keys(
                m,
                &[
                    "manifest_version",
                    "schema_version",
                    "id",
                    "name",
                    "version",
                    "category",
                    "permissions",
                    "parameters",
                    "limits",
                    "cache_ttl_sec",
                    "artifacts",
                ],
                &[],
            )
            || m["manifest_version"] != 1
            || m["schema_version"] != 1
            || !m["id"].as_str().is_some_and(valid_id)
            || !label(&m["name"], 64)
            || install::version(m["version"].as_str().ok_or(INVALID)?).is_err()
            || !in_range(&m["cache_ttl_sec"], 0, 86400)
            || !keys(
                l,
                &[
                    "timeout_sec",
                    "stdout_bytes",
                    "stderr_bytes",
                    "memory_mib",
                    "min_interval_sec",
                ],
                // reviewed() above requires the exact limit and value on this version.
                if m["id"] == regionspeed::ID && m["version"] == regionspeed::POOL_VERSION {
                    &["community_min_interval_sec"]
                } else {
                    &[]
                },
            )
            || !in_range(&l["timeout_sec"], 1, 360)
            || !in_range(&l["stdout_bytes"], 1, 65536)
            || !in_range(&l["stderr_bytes"], 1, 4096)
            || !in_range(&l["min_interval_sec"], 1, 86400)
            || !params
                .as_object()
                .is_some_and(|p| p.len() <= 16 && p.iter().all(|(k, v)| parameter(k, v)))
            || !valid_layout(&doc["report"], params, &doc["views"])
            || !keys(
                &m["artifacts"],
                &["linux-x86_64", "linux-aarch64"],
                &["macos-aarch64"],
            )
        {
            return Err(INVALID);
        }
        let desc = Self(doc);
        desc.arguments(&Value::Object(Map::new()))
            .map_err(|_| INVALID)?;
        Ok(desc)
    }

    pub(super) fn manifest(&self) -> &Value {
        &self.0["manifest"]
    }
    pub(super) fn network(&self) -> Network {
        self.network_for(&Value::Null)
    }
    pub(super) fn network_for(&self, params: &Value) -> Network {
        // The default netdiag run reads three sysctls. Grant ordinary DNS,
        // HTTPS and UDP sockets only for explicitly selected external checks.
        if self.id() == netdiag::ID
            && !contains(&params["checks"], "bgp")
            && !contains(&params["checks"], "nat")
        {
            return Network::None;
        }
        let permissions = &self.manifest()["permissions"];
        if contains(permissions, "network.icmp") {
            Network::Icmp
        } else if contains(permissions, "network.https") || self.id() == trinet::ID {
            // Both use ordinary TCP and DNS. Neither needs ICMP or raw sockets.
            Network::Https
        } else {
            Network::None
        }
    }
    pub(super) fn id(&self) -> &str {
        self.manifest()["id"].as_str().unwrap()
    }
    pub(super) fn version(&self) -> &str {
        self.manifest()["version"].as_str().unwrap()
    }
    pub(super) fn limit(&self, key: &str) -> u64 {
        self.manifest()["limits"][key].as_u64().unwrap()
    }
    pub(super) fn allows_update(&self, next: &Descriptor) -> bool {
        if self.id() != next.id() {
            return false;
        }
        if self.id() == benchmark::ID {
            // Both versions must have passed benchmark::reviewed. Never relax
            // the ordinary permission-subset rule for any other transition.
            return benchmark::allows_update(self.version(), next.version());
        }
        let current = &self.manifest()["permissions"];
        items(&next.manifest()["permissions"], 0, 2, |s| {
            contains(current, s)
        }) && ["memory_mib", "stderr_bytes", "stdout_bytes", "timeout_sec"]
            .iter()
            .all(|k| next.limit(k) <= self.limit(k))
            && next.limit("min_interval_sec") >= self.limit("min_interval_sec")
    }

    pub(super) fn arguments(&self, supplied: &Value) -> Result<(Vec<String>, Value)> {
        let specs = self.manifest()["parameters"].as_object().unwrap();
        let mut params = supplied.as_object().ok_or(PARAMS)?.clone();
        if params.keys().any(|name| !specs.contains_key(name)) {
            return Err(PARAMS);
        }
        let mut args = vec!["--json".to_owned()];
        for (key, spec) in specs {
            let value = params
                .entry(key.clone())
                .or_insert_with(|| spec["default"].clone());
            let arg = match spec["type"].as_str() {
                Some("integer")
                    if in_range(
                        value,
                        spec["minimum"].as_u64().unwrap(),
                        spec["maximum"].as_u64().unwrap(),
                    ) =>
                {
                    value.to_string()
                }
                Some("enum") => value
                    .as_str()
                    .filter(|s| contains(&spec["choices"], s))
                    .ok_or(PARAMS)?
                    .to_owned(),
                Some("enum_list") if items(value, 1, 64, |s| contains(&spec["choices"], s)) => {
                    value
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|s| s.as_str().unwrap())
                        .collect::<Vec<_>>()
                        .join(",")
                }
                _ => return Err(PARAMS),
            };
            args.push(format!("--{}", key.replace('_', "-")));
            args.push(arg);
        }
        let params = Value::Object(params);
        if params.to_string().len() > 4096 {
            return Err(PARAMS);
        }
        if self.id() == benchmark::ID && self.version() == benchmark::WITH_DEEP {
            benchmark::deep_selection(&params)?;
        }
        if self.id() == regionspeed::ID {
            regionspeed::network_bytes(&params)?;
        }
        Ok((args, params))
    }

    pub(super) fn report(&self, bytes: &[u8], params: &Value) -> Result<Value> {
        let line = bytes.strip_suffix(b"\n").ok_or(REPORT)?;
        if bytes.len() as u64 > self.limit("stdout_bytes")
            || line.contains(&b'\n')
            || line.contains(&b'\r')
        {
            return Err(REPORT);
        }
        let r = parse(line).map_err(|_| REPORT)?;
        let spec = &self.0["report"];
        let fields = spec["fields"].as_object().unwrap();
        let rows = r["results"].as_array().ok_or(REPORT)?;
        if !keys(
            &r,
            &[
                "schema_version",
                "plugin",
                "version",
                "checked_at_ms",
                "duration_ms",
                "results",
            ],
            &[],
        ) || r["schema_version"] != 1
            || r["plugin"] != self.id()
            || r["version"] != self.version()
            || !in_range(&r["checked_at_ms"], 0, MAX_SAFE)
            || !in_range(&r["duration_ms"], 0, MAX_SAFE)
            || !(spec["min_rows"].as_u64().unwrap()..=spec["max_rows"].as_u64().unwrap())
                .contains(&(rows.len() as u64))
        {
            return Err(REPORT);
        }
        let coverage = spec
            .get("coverage")
            .map(|c| &params[c["parameter"].as_str().unwrap()]);
        if coverage.is_some_and(|p| p.as_array().is_none_or(|a| a.len() != rows.len())) {
            return Err(REPORT);
        }
        let mut seen = HashSet::new();
        for (i, row) in rows.iter().enumerate() {
            if !row.as_object().is_some_and(|o| o.len() == fields.len())
                || !fields
                    .iter()
                    .all(|(k, f)| row.get(k).is_some_and(|v| value_ok(f, v)))
            {
                return Err(REPORT);
            }
            let values: Vec<_> = spec["row_key"]
                .as_array()
                .unwrap()
                .iter()
                .map(|k| &row[k.as_str().unwrap()])
                .collect();
            if let Some(tokens) = coverage {
                let expected = &tokens[i];
                if values[0] != expected
                    && (!values[0].is_u64() || expected != &values[0].to_string())
                {
                    return Err(REPORT);
                }
            }
            if !seen.insert(values) {
                return Err(REPORT);
            }
        }
        if self.id() == trinet::ID && !trinet::valid_rows(rows, params) {
            return Err(REPORT);
        }
        if self.id() == mailcheck::ID
            && !mailcheck::valid_rows(rows, params, r["duration_ms"].as_u64().ok_or(REPORT)?)
        {
            return Err(REPORT);
        }
        if self.id() == netdiag::ID
            && (r["duration_ms"].as_u64().ok_or(REPORT)? > self.limit("timeout_sec") * 1000
                || !netdiag::valid_rows(rows, params))
        {
            return Err(REPORT);
        }
        if self.id() == regionspeed::ID
            && !regionspeed::valid_rows(rows, params, r["duration_ms"].as_u64().ok_or(REPORT)?)
        {
            return Err(REPORT);
        }
        if self.id() == benchmark::ID
            && matches!(
                self.version(),
                benchmark::WITH_RANDOM | benchmark::WITH_DEEP
            )
            && !benchmark::valid_rows(rows, params, self.version())
        {
            return Err(REPORT);
        }
        Ok(r)
    }
}
