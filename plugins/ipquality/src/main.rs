//! IP quality of the local egress address; no IP input is accepted.
//!
//! Source order is fixed: ScoreIP first (it also reveals the egress IP,
//! separately for IPv4 and IPv6), then IP99, FFraud and ipto for the same
//! address. If ScoreIP is unreachable, api.ipify.org / api6.ipify.org
//! supply the egress IP and ScoreIP is reported unavailable. Every source
//! is reported as-is; disagreements are shown, never merged into an
//! invented verdict. Only fixed HTTPS hosts are contacted, redirects are
//! not followed, and response bodies are capped.

use serde::Serialize;
use serde_json::Value;
use std::env;
use std::io::Read;
use std::net::IpAddr;
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use ureq::config::IpFamily;

const ID: &str = env!("CARGO_PKG_NAME");
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_BODY: u64 = 64 * 1024;
const REQ_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Serialize, Clone)]
struct Row {
    kind: &'static str,
    rank: u32,
    label: Option<String>,
    value: Option<f64>,
    status: &'static str,
    detail: Option<String>,
}

fn row(kind: &'static str, label: Option<String>, value: Option<f64>,
       status: &'static str, detail: Option<String>) -> Row {
    Row { kind, rank: 0, label, value, status, detail: detail.map(|d| truncate(&d, 128)) }
}

fn truncate(s: &str, max: usize) -> String {
    let clean: String = s.chars().filter(|c| !c.is_control()).collect();
    if clean.chars().count() <= max { clean } else {
        clean.chars().take(max - 1).collect::<String>() + "…"
    }
}

// ---------- classification normalisation (pure, unit tested) ----------

/// Map a source-specific type string to a coarse class for comparison.
/// Returns None when the source gives no usable class.
fn coarse(raw: &str) -> Option<&'static str> {
    let s = raw.to_ascii_lowercase();
    let has = |keys: &[&str]| keys.iter().any(|k| s.contains(k));
    if has(&["residential", "broadband", "dyn", "isp", "cable", "dsl", "fiber", "fibre"]) {
        Some("residential")
    } else if has(&["mobile", "mob", "cellular", "wireless carrier"]) {
        Some("mobile")
    } else if has(&["hosting", "datacenter", "data center", "idc", "cloud", "cdn", "server"]) {
        Some("hosting")
    } else if has(&["business", "enterprise", "corporate"]) {
        Some("business")
    } else if has(&["education", "university", "school"]) {
        Some("education")
    } else if has(&["government", "gov"]) {
        Some("government")
    } else if has(&["backbone", "transit"]) {
        Some("backbone")
    } else if has(&["proxy", "vpn", "tor"]) {
        Some("proxy")
    } else if has(&["gateway", "gtw", "nat"]) {
        Some("gateway")
    } else {
        None
    }
}

fn class_zh(c: &str) -> &str {
    match c {
        "residential" => "住宅宽带",
        "mobile" => "移动网络",
        "hosting" => "机房/云",
        "business" => "企业网络",
        "education" => "教育网",
        "government" => "政府网络",
        "backbone" => "骨干转接",
        "proxy" => "代理/VPN",
        "gateway" => "网关/NAT出口",
        _ => "未知",
    }
}

/// Score band status shared by scored sources (higher = riskier).
fn score_status(score: f64) -> &'static str {
    if score >= 70.0 { "risk" } else if score >= 40.0 { "notice" } else { "ok" }
}

// ---------- per-source parsing (pure, unit tested) ----------

struct Finding {
    label: Option<String>,   // coarse class zh + raw type
    value: Option<f64>,      // score when the source gives one
    status: &'static str,
    detail: Option<String>,
    class: Option<&'static str>,
}

fn unavailable(reason: &str) -> Finding {
    Finding { label: None, value: None, status: "unavailable",
              detail: Some(reason.to_string()), class: None }
}

fn s(v: &Value, path: &[&str]) -> Option<String> {
    let mut cur = v;
    for p in path { cur = cur.get(p)?; }
    cur.as_str().map(str::to_string)
        .or_else(|| cur.as_i64().map(|n| n.to_string()))
}

fn n(v: &Value, path: &[&str]) -> Option<f64> {
    let mut cur = v;
    for p in path { cur = cur.get(p)?; }
    cur.as_f64().filter(|x| x.is_finite() && (0.0..=100.0).contains(x))
}

fn parse_scoreip(v: &Value) -> Option<(String, Finding)> {
    let ip = s(v, &["ip"])?;
    ip.parse::<IpAddr>().ok()?;
    let score = n(v, &["score"]);
    let raw_type = s(v, &["asn_type"]).unwrap_or_default();
    let class = coarse(&raw_type);
    let mut parts = Vec::new();
    if let Some(g) = s(v, &["grade"]) { parts.push(g); }
    if let Some(a) = s(v, &["asn"]) { parts.push(format!("AS{a}")); }
    if let Some(h) = s(v, &["as_holder"]) { parts.push(h); }
    if let Some(l) = s(v, &["asn_type_label"]) { parts.push(l); }
    Some((ip, Finding {
        label: class.map(|c| format!("{} ({})", class_zh(c), raw_type)),
        value: score,
        status: score.map(score_status).unwrap_or("notice"),
        detail: Some(parts.join(" · ")),
        class,
    }))
}

fn parse_ip99(v: &Value) -> Finding {
    let score = n(v, &["risk", "score"]);
    let usage = s(v, &["network", "usage_type"]).unwrap_or_default();
    let class = coarse(&usage);
    let mut parts = Vec::new();
    if let Some(a) = s(v, &["network", "asn"]) { parts.push(format!("AS{a}")); }
    if let Some(l) = s(v, &["risk", "level"]) { parts.push(format!("level={l}")); }
    if let Some(sig) = v.pointer("/risk/signals").and_then(Value::as_array) {
        let names: Vec<&str> = sig.iter().filter_map(Value::as_str).take(6).collect();
        if !names.is_empty() { parts.push(format!("signals={}", names.join(","))); }
    }
    if score.is_none() && class.is_none() { return unavailable("响应缺少分数与分类"); }
    Finding {
        label: class.map(|c| format!("{} ({})", class_zh(c), usage)),
        value: score,
        status: score.map(score_status).unwrap_or("notice"),
        detail: Some(parts.join(" · ")),
        class,
    }
}

fn parse_ffraud(v: &Value) -> Finding {
    let score = n(v, &["fraud_score"]);
    let conn = s(v, &["connection_type"]).unwrap_or_default();
    let class = coarse(&conn);
    let mut parts = Vec::new();
    if let Some(a) = s(v, &["ASN"]) { parts.push(format!("AS{a}")); }
    if let Some(i) = s(v, &["ISP"]) { parts.push(i); }
    for (key, name) in [("hosting", "hosting"), ("is_residential_proxy", "residential_proxy")] {
        if v.get(key).and_then(Value::as_bool) == Some(true) { parts.push(name.into()); }
    }
    if score.is_none() && class.is_none() { return unavailable("响应缺少分数与分类"); }
    Finding {
        label: class.map(|c| format!("{} ({})", class_zh(c), conn)),
        value: score,
        status: score.map(score_status).unwrap_or("notice"),
        detail: Some(parts.join(" · ")),
        class,
    }
}

fn parse_ipto(v: &Value) -> Finding {
    let raw = s(v, &["asn_type"]).unwrap_or_default();
    let class = coarse(&raw);
    let mut parts = Vec::new();
    if let Some(a) = s(v, &["asn"]) { parts.push(format!("AS{a}")); }
    if let Some(o) = s(v, &["asn_org"]).or_else(|| s(v, &["asn_name"])) { parts.push(o); }
    if let Some(c) = s(v, &["country_name"]) { parts.push(c); }
    if class.is_none() && parts.is_empty() { return unavailable("响应缺少 ASN 分类"); }
    Finding {
        label: class.map(|c| format!("{} ({})", class_zh(c), raw)),
        value: None,
        status: "ok",
        detail: Some(parts.join(" · ")),
        class,
    }
}

// ---------- HTTPS fetching ----------

fn fetch_json(url: &str, family: IpFamily) -> Result<Value, String> {
    let client: ureq::Agent = ureq::Agent::config_builder()
        .ip_family(family)
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .http_status_as_error(false)
        .user_agent(concat!("FeatherProbe-IPQuality/", env!("CARGO_PKG_VERSION")))
        .build()
        .into();
    let mut resp = client.get(url)
        .header("Accept", "application/json")
        .config().timeout_global(Some(REQ_TIMEOUT)).build()
        .call().map_err(|e| match e {
            ureq::Error::Timeout(_) => "请求超时".to_string(),
            ureq::Error::HostNotFound => "DNS 无此地址族解析".to_string(),
            ureq::Error::Rustls(_) | ureq::Error::Tls(_) => "TLS 失败".to_string(),
            _ => "连接失败".to_string(),
        })?;
    let code = resp.status().as_u16();
    if code != 200 { return Err(format!("HTTP {code}")); }
    let mut bytes = Vec::new();
    resp.body_mut().as_reader().take(MAX_BODY + 1).read_to_end(&mut bytes)
        .map_err(|_| "读取响应失败".to_string())?;
    if bytes.len() as u64 > MAX_BODY { return Err("响应过大".into()); }
    serde_json::from_slice(&bytes).map_err(|_| "响应不是 JSON".to_string())
}

struct FamilyResult {
    ip: Option<String>,
    ip_row: Row,
    source_rows: Vec<Row>,
    classes: Vec<&'static str>,
    scoreip_score: Option<f64>,
    any_source_ok: bool,
}

fn probe_family(v6: bool) -> FamilyResult {
    let (fam, fam_name) = if v6 { (IpFamily::Ipv6Only, "IPv6") } else { (IpFamily::Ipv4Only, "IPv4") };
    let kind = |base: &'static str| -> &'static str {
        match (base, v6) {
            ("ip", false) => "ip_v4", ("ip", true) => "ip_v6",
            ("scoreip", false) => "scoreip_v4", ("scoreip", true) => "scoreip_v6",
            ("ip99", false) => "ip99_v4", ("ip99", true) => "ip99_v6",
            ("ffraud", false) => "ffraud_v4", ("ffraud", true) => "ffraud_v6",
            _ => if v6 { "ipto_v6" } else { "ipto_v4" },
        }
    };

    // 1) ScoreIP first; it also reveals the egress IP for this family.
    let mut ip: Option<String> = None;
    let mut scoreip: Finding;
    match fetch_json("https://www.scoreip.net/api/score", fam) {
        Ok(v) => match parse_scoreip(&v) {
            Some((found, f)) => { ip = Some(found); scoreip = f; }
            None => scoreip = unavailable("响应缺少本机 IP"),
        },
        Err(e) => scoreip = unavailable(&format!("ScoreIP 不可用：{e}")),
    }
    let scoreip_score = scoreip.value;

    // Fallback egress discovery only when ScoreIP failed.
    if ip.is_none() {
        let url = if v6 { "https://api6.ipify.org?format=json" }
                  else { "https://api.ipify.org?format=json" };
        if let Ok(v) = fetch_json(url, fam) {
            if let Some(found) = s(&v, &["ip"]) {
                if found.parse::<IpAddr>().is_ok() { ip = Some(found); }
            }
        }
    }

    let ip_row = match &ip {
        Some(addr) => row(kind("ip"), Some(addr.clone()), None, "ok",
                          Some(format!("{fam_name} 出口（本机公网 IP）"))),
        None => row(kind("ip"), None, None, "unavailable",
                    Some(format!("无 {fam_name} 出口或全部数据源不可达"))),
    };

    let mut rows = vec![row(kind("scoreip"), scoreip.label.clone(), scoreip.value,
                            scoreip.status, scoreip.detail.clone())];
    let mut classes: Vec<&'static str> = scoreip.class.into_iter().collect();
    let mut any_ok = scoreip.status != "unavailable";

    // 2-4) Remaining sources need the address as input.
    let others: [(&str, String, fn(&Value) -> Finding); 3] = [
        ("ip99", format!("https://ip99.com/v1/ip/{}", ip.clone().unwrap_or_default()), parse_ip99),
        ("ffraud", format!("https://api.ffraud.com/public/ip/{}", ip.clone().unwrap_or_default()), parse_ffraud),
        ("ipto", format!("https://ipto.to/v1/ip/{}", ip.clone().unwrap_or_default()), parse_ipto),
    ];
    for (base, url, parse) in others {
        let f = if ip.is_none() {
            unavailable("无本机 IP，未查询")
        } else {
            match fetch_json(&url, fam) {
                Ok(v) => parse(&v),
                Err(e) => unavailable(&e),
            }
        };
        if f.status != "unavailable" { any_ok = true; }
        if let Some(c) = f.class { classes.push(c); }
        rows.push(row(kind(base), f.label, f.value, f.status, f.detail));
    }

    FamilyResult { ip, ip_row, source_rows: rows, classes, scoreip_score, any_source_ok: any_ok }
}

fn build_report() -> Vec<Row> {
    let v4 = probe_family(false);
    let v6 = probe_family(true);

    // Summary: ScoreIP score first; classification agreement across sources.
    let mut detail_parts: Vec<String> = Vec::new();
    for (name, fam) in [("IPv4", &v4), ("IPv6", &v6)] {
        if fam.ip.is_none() {
            detail_parts.push(format!("{name} 无出口"));
            continue;
        }
        let mut uniq: Vec<&str> = Vec::new();
        for c in &fam.classes { if !uniq.contains(c) { uniq.push(c); } }
        if uniq.is_empty() {
            detail_parts.push(format!("{name} 分类未知"));
        } else if uniq.len() == 1 {
            detail_parts.push(format!("{name} {}（{} 源一致）", class_zh(uniq[0]), fam.classes.len()));
        } else {
            let names: Vec<&str> = uniq.iter().map(|c| class_zh(c)).collect();
            detail_parts.push(format!("{name} 分类分歧：{}", names.join(" / ")));
        }
    }
    let score = v4.scoreip_score.or(v6.scoreip_score);
    let any_ip = v4.ip.is_some() || v6.ip.is_some();
    let disagreement = [&v4, &v6].iter().any(|f| {
        let mut u: Vec<&str> = Vec::new();
        for c in &f.classes { if !u.contains(c) { u.push(c); } }
        u.len() > 1
    });
    let status = if !any_ip || (!v4.any_source_ok && !v6.any_source_ok) {
        "unavailable"
    } else if score.map(|x| x >= 70.0).unwrap_or(false) {
        "risk"
    } else if disagreement || score.map(|x| x >= 40.0).unwrap_or(false) || score.is_none() {
        "notice"
    } else {
        "ok"
    };
    let label = score.map(|x| format!("ScoreIP {x:.0} 分"))
        .or_else(|| Some("ScoreIP 不可用".into()));

    let mut rows = vec![row("summary", label, score, status, Some(detail_parts.join("；")))];
    rows.push(v4.ip_row.clone());
    rows.extend(v4.source_rows.iter().cloned());
    rows.push(v6.ip_row.clone());
    rows.extend(v6.source_rows.iter().cloned());
    rows
}

const HELP: &str = "\
nodepulse-ipquality 0.1.0 — 本机出口 IP 质量（多源对照，ScoreIP 第一）

用法:
  nodepulse-ipquality --json     输出 JSON 报告（无参数，不接受 IP 输入）
  nodepulse-ipquality --version  输出版本
  nodepulse-ipquality --help     输出本帮助

数据源（固定顺序）: ScoreIP → IP99 → FFraud → ipto；ScoreIP 失败时用
ipify 取得本机 IP。IPv4 与 IPv6 出口分别探测。单源失败标 unavailable。
";

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["--version"] => { println!("{ID} {VERSION}"); ExitCode::SUCCESS }
        ["--help"] => { print!("{HELP}"); ExitCode::SUCCESS }
        ["--json"] => {
            let _ = rustls::crypto::ring::default_provider().install_default();
            let start = Instant::now();
            let checked = SystemTime::now().duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64).unwrap_or(0);
            let results = build_report();
            let report = serde_json::json!({
                "schema_version": 1,
                "plugin": ID,
                "version": VERSION,
                "checked_at_ms": checked,
                "duration_ms": start.elapsed().as_millis() as u64,
                "results": results,
            });
            println!("{}", serde_json::to_string(&report).unwrap());
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("参数错误：只接受 --json / --version / --help，不接受 IP 输入");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn coarse_mapping() {
        assert_eq!(coarse("hosting"), Some("hosting"));
        assert_eq!(coarse("IDC"), Some("hosting"));
        assert_eq!(coarse("DYN"), Some("residential"));
        assert_eq!(coarse("Residential"), Some("residential"));
        assert_eq!(coarse("Data Center"), Some("hosting"));
        assert_eq!(coarse("isp"), Some("residential"));
        assert_eq!(coarse("MOB"), Some("mobile"));
        assert_eq!(coarse("business"), Some("business"));
        assert_eq!(coarse(""), None);
        assert_eq!(coarse("unknown"), None);
    }

    #[test]
    fn scoreip_parse() {
        let v = json!({"ip":"203.0.113.7","score":35,"grade":"Standard","asn":"64500",
                       "as_holder":"EXAMPLE-NET","asn_type":"hosting",
                       "asn_type_label":"Cloud / CDN operator"});
        let (ip, f) = parse_scoreip(&v).unwrap();
        assert_eq!(ip, "203.0.113.7");
        assert_eq!(f.value, Some(35.0));
        assert_eq!(f.class, Some("hosting"));
        assert_eq!(f.status, "ok");
        assert!(parse_scoreip(&json!({"score":10})).is_none());
        assert!(parse_scoreip(&json!({"ip":"not-an-ip"})).is_none());
    }

    #[test]
    fn other_sources_parse_and_degrade() {
        let f = parse_ip99(&json!({"network":{"asn":64500,"usage_type":"DYN"},
            "risk":{"score":72,"level":"high","signals":["proxy","vpn"]}}));
        assert_eq!(f.class, Some("residential"));
        assert_eq!(f.status, "risk");
        assert!(f.detail.unwrap().contains("proxy"));

        let f = parse_ffraud(&json!({"fraud_score":5,"connection_type":"Data Center",
            "ASN":64500,"ISP":"Example","hosting":true,"is_residential_proxy":false}));
        assert_eq!(f.class, Some("hosting"));
        assert_eq!(f.value, Some(5.0));

        let f = parse_ipto(&json!({"asn":64500,"asn_org":"Example ISP",
            "asn_type":"isp","country_name":"Exampleland"}));
        assert_eq!(f.class, Some("residential"));
        assert_eq!(f.value, None);

        // Empty/garbage payloads degrade to unavailable, never fake zeros.
        assert_eq!(parse_ip99(&json!({})).status, "unavailable");
        assert_eq!(parse_ffraud(&json!({"error":"x"})).status, "unavailable");
        assert_eq!(parse_ipto(&json!({})).status, "unavailable");
        assert_eq!(parse_ip99(&json!({"risk":{"score":999}})).value, None);
    }

    #[test]
    fn truncate_and_clean() {
        assert_eq!(truncate("a\u{7}b", 10), "ab");
        assert_eq!(truncate(&"x".repeat(200), 128).chars().count(), 128);
    }
}
