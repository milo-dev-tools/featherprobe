//! Observe the actual resolver result used by the HTTPS probe. Compare with
//! one independent answer, without ever dialing addresses from the comparison.
use serde_json::Value;
use std::io::Read;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use ureq::config::{Config, IpFamily};
use ureq::http::Uri;
use ureq::unversioned::{
    resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver},
    transport::{DefaultConnector, NextTimeout},
};

type Observation = Option<(String, Vec<IpAddr>)>;

#[derive(Clone, Debug)]
pub struct Observer {
    family: u8,
    local: Arc<Mutex<Observation>>,
}

fn public(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => {
            !a.is_private()
                && !a.is_documentation()
                && !a.is_loopback()
                && !a.is_link_local()
                && !matches!(
                    a.octets(),
                    [0 | 224..=255, ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, _]
                        | [192, 88, 99, _]
                        | [198, 18..=19, ..]
                )
        }
        IpAddr::V6(a) => {
            matches!(a.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    a.segments(),
                    [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x2002, ..] | [0x3fff, 0..=0xfff, ..]
                )
        }
    }
}

impl Resolver for Observer {
    fn resolve(
        &self,
        uri: &Uri,
        cfg: &Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let addresses = DefaultResolver::default().resolve(uri, cfg, timeout)?;
        let ips: Vec<_> = addresses.iter().map(|a| a.ip()).collect();
        let blocked = ips.is_empty() || !ips.iter().all(public);
        let mut saved = self.local.lock().unwrap_or_else(|e| e.into_inner());
        if saved.is_none() || blocked {
            *saved = Some((uri.host().unwrap_or_default().to_owned(), ips));
        }
        if blocked {
            Err(ureq::Error::HostNotFound)
        } else {
            Ok(addresses)
        }
    }
}

impl Observer {
    pub fn new(family: u8) -> Self {
        Self {
            family,
            local: Arc::default(),
        }
    }
    pub fn compare(&self, url: &str, remaining: Duration) -> &'static str {
        let Some((host, ips)) = self.local.lock().ok().and_then(|a| a.clone()) else {
            return "unknown";
        };
        if ips.is_empty() {
            return "unknown";
        }
        if !ips.iter().all(public) {
            return "non_public";
        }
        if remaining < Duration::from_millis(100)
            || !super::SERVICES.iter().any(|s| s.1 == url)
            || url.parse::<Uri>().ok().as_ref().and_then(Uri::host) != Some(host.as_str())
        {
            return "unknown";
        }
        let typ = if self.family == 4 { 1 } else { 28 };
        let Some(response) = reference(&host, typ, remaining.min(Duration::from_millis(1600)))
        else {
            return "unknown";
        };
        compare_answer(&host, typ, &ips, &response).unwrap_or("unknown")
    }
}

fn reference(host: &str, typ: u64, timeout: Duration) -> Option<Value> {
    let config = ureq::Agent::config_builder()
        .proxy(None)
        .https_only(true)
        .max_redirects(0)
        .ip_family(if typ == 1 {
            IpFamily::Ipv4Only
        } else {
            IpFamily::Ipv6Only
        })
        .build();
    let client = ureq::Agent::with_parts(
        config,
        DefaultConnector::default(),
        Observer::new(if typ == 1 { 4 } else { 6 }),
    );
    let mut response = client
        .get(format!(
            "https://dns.google/resolve?name={host}&type={typ}&edns_client_subnet=0.0.0.0/0"
        ))
        .header("Accept", "application/dns-json")
        .config()
        .timeout_global(Some(timeout))
        .build()
        .call()
        .ok()?;
    if response.status().as_u16() != 200 {
        return None;
    }
    let mut bytes = Vec::new();
    response
        .body_mut()
        .as_reader()
        .take(32769)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 32768 {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn compare_answer(host: &str, typ: u64, ips: &[IpAddr], response: &Value) -> Option<&'static str> {
    let q = response["Question"].as_array()?;
    if response["Status"] != 0
        || response["TC"] != false
        || q.len() != 1
        || q[0]["type"] != typ
        || !q[0]["name"]
            .as_str()?
            .trim_end_matches('.')
            .eq_ignore_ascii_case(host)
    {
        return None;
    }
    let answers = response["Answer"].as_array()?;
    let mut name = host;
    // Follow only CNAME links in this response, never resolving extra names.
    for _ in 0..=8 {
        let mut next = None;
        let mut found = false;
        let mut overlap = false;
        for a in answers {
            if !a["name"]
                .as_str()?
                .trim_end_matches('.')
                .eq_ignore_ascii_case(name)
            {
                continue;
            }
            let data = a["data"].as_str()?;
            if a["type"] == 5 {
                if next.is_some() || data.is_empty() {
                    return None;
                }
                next = Some(data.trim_end_matches('.'));
            } else if a["type"] == typ {
                let ip = data.parse::<IpAddr>().ok()?;
                if !public(&ip) || ip.is_ipv4() != (typ == 1) {
                    return None;
                }
                found = true;
                overlap |= ips.contains(&ip);
            }
        }
        if found {
            if next.is_some() {
                return None;
            }
            return Some(if overlap { "consistent" } else { "different" });
        }
        name = next?;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn answer() -> Value {
        json!({"Status":0,"TC":false,"Question":[{"name":"Example.org.","type":1}],
            "Answer":[{"name":"example.org.","type":5,"data":"edge.example.org."},
                {"name":"edge.example.org.","type":1,"data":"1.1.1.1"},
                {"name":"edge.example.org.","type":1,"data":"1.0.0.1"}]})
    }

    #[test]
    fn overlap_is_not_equality_and_missing_is_not_a_difference() {
        let a = answer();
        let check = |a: &Value| compare_answer("example.org", 1, &["1.0.0.1".parse().unwrap()], a);
        assert_eq!(check(&a), Some("consistent"));
        assert_eq!(
            compare_answer("example.org", 1, &["8.8.8.8".parse().unwrap()], &a),
            Some("different")
        );
        for (path, value) in [
            ("/TC", json!(true)),
            ("/Status", json!(2)),
            ("/Answer", json!([])),
            ("/Question/0/type", json!(28)),
            ("/Question/0/name", json!("elsewhere.org.")),
            ("/Answer/0/data", json!("example.org.")),
            ("/Answer/0/name", json!("example.com")),
            ("/Answer/1/data", json!("::1")),
            ("/Answer/2/data", json!("192.168.1.1")),
            ("/Answer/1/data", json!("not an address")),
        ] {
            let mut bad = a.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert_eq!(check(&bad), None, "{path}");
        }
    }

    #[test]
    fn aaaa_requires_an_ipv6_answer_on_the_queried_chain() {
        let ip = "2606:4700:4700::1111".parse().unwrap();
        let mut a = json!({"Status":0,"TC":false,"Question":[{"name":"example.org","type":28}],
          "Answer":[{"name":"example.org.","type":28,"data":"2606:4700:4700:0::1111"}]});
        assert_eq!(
            compare_answer("example.org", 28, &[ip], &a),
            Some("consistent")
        );
        a["Answer"][0]["data"] = json!("1.1.1.1");
        assert_eq!(compare_answer("example.org", 28, &[ip], &a), None);
    }

    #[test]
    fn non_public_answers_and_budget_exhaustion_do_not_trigger_a_reference_request() {
        let o = Observer::new(4);
        let domain = "www.netflix.com".to_owned();
        let url = super::super::SERVICES[0].1;
        assert_eq!(o.compare(url, Duration::from_secs(1)), "unknown");
        for addr in [
            "127.0.0.1",
            "100.64.0.1",
            "172.16.0.4",
            "169.254.169.254",
            "192.0.2.1",
            "::1",
            "2001:db8::1",
            "fe80::1",
            "fc00::1",
            "::ffff:127.0.0.1",
        ] {
            *o.local.lock().unwrap() = Some((domain.clone(), vec![addr.parse().unwrap()]));
            assert_eq!(
                o.compare(url, Duration::from_secs(1)),
                "non_public",
                "{addr}"
            );
        }
        *o.local.lock().unwrap() = Some((domain, vec!["1.1.1.1".parse().unwrap()]));
        assert_eq!(o.compare(url, Duration::ZERO), "unknown");
        assert_eq!(
            o.compare("https://example.org", Duration::from_secs(1)),
            "unknown"
        );
    }
}
