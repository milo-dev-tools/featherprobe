//! Conservative rules for anonymous pages. "reachable" never promises playback.
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct Finding {
    status: &'static str,
    reason: &'static str,
    region_hint: Option<String>,
    region_source: Option<&'static str>,
}

impl Finding {
    pub fn unknown(reason: &'static str) -> Self {
        Self {
            status: "unknown",
            reason,
            region_hint: None,
            region_source: None,
        }
    }
    pub fn network(reason: &'static str) -> Self {
        Self {
            status: "network_error",
            reason,
            region_hint: None,
            region_source: None,
        }
    }
    pub fn restricted(reason: &'static str) -> Self {
        Self {
            status: "restricted",
            reason,
            region_hint: None,
            region_source: None,
        }
    }
}

pub fn blocked_path(service: &str, path: &str) -> Option<&'static str> {
    let path = path.trim_end_matches('/');
    match (service, path) {
        ("chatgpt" | "claude" | "gemini", "/unsupported-country") => Some("region_redirect"),
        _ => None,
    }
}

fn country(raw: &str) -> Option<String> {
    let code = raw.trim();
    (code.len() == 2
        && code.bytes().all(|b| b.is_ascii_alphabetic())
        && !matches!(code.to_ascii_uppercase().as_str(), "XX" | "ZZ"))
    .then(|| code.to_ascii_uppercase())
}

fn field<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let (_, value) = text.split_once(name)?;
    value
        .trim_start()
        .strip_prefix(':')?
        .trim_start()
        .strip_prefix('"')?
        .split_once('"')
        .map(|s| s.0)
}

fn meta<'a>(text: &'a str, selector: &str) -> Option<&'a str> {
    text.split("<meta ")
        .skip(1)
        .filter_map(|tag| tag.split_once('>'))
        .find(|(tag, _)| tag.contains(selector))?
        .0
        .split_once("content=\"")?
        .1
        .split_once('"')
        .map(|v| v.0)
}

fn hint(service: &str, path: &str, text: &str) -> Option<String> {
    // These are page hints. They may differ from an account or billing country.
    match service {
        "netflix" => {
            let data = text.split_once("\"requestCountry\"")?.1.split_once('}')?.0;
            country(field(data, "\"id\"")?)
        }
        "disneyplus" | "hbo_max" => {
            let key = if service == "disneyplus" {
                r#"name="locale""#
            } else {
                r#"http-equiv="content-language""#
            };
            let value = meta(text, key)?;
            country(value.rsplit_once(['-', '_'])?.1)
        }
        "youtube_premium" => country(field(text, "\"GL\"")?),
        "spotify" => country(path.split('/').nth(1)?.split('-').next()?),
        "tiktok" => {
            let data = text
                .split_once("\"webapp.app-context\"")?
                .1
                .split("</script>")
                .next()?;
            country(field(data, "\"region\"")?)
        }
        _ => None,
    }
}

pub fn classify(service: &str, code: u16, path: &str, text: &str) -> Finding {
    let s = text[..text.floor_char_boundary(1024 * 1024)].to_ascii_lowercase();
    if code == 429 {
        return Finding::unknown("rate_limited");
    }
    if code >= 500 {
        return Finding::unknown("server_error");
    }
    if [
        "<title>just a moment",
        "<title>attention required",
        "<title>captcha",
        "<title>security check",
        "<title>verify you are human",
        "/cdn-cgi/challenge-platform/h/g/orchestrate/",
    ]
    .iter()
    .any(|x| s.contains(x))
    {
        return Finding::unknown("challenge");
    }
    if code == 451 {
        return Finding::restricted("http_451");
    }
    let error = if text.trim_start().starts_with('{') {
        serde_json::from_str::<serde_json::Value>(text).ok()
    } else {
        None
    };
    let error_code = error
        .as_ref()
        .and_then(|e| e.pointer("/error/code").or_else(|| e.get("code")));
    if let Some(value) = error_code {
        if matches!(
            value.as_str(),
            Some(
                "unsupported_country_region_territory"
                    | "unsupported_country"
                    | "geo_blocked"
                    | "country_not_supported"
            )
        ) {
            return Finding::restricted("region_error");
        }
        if service == "disneyplus" && (value.as_str() == Some("73") || value.as_u64() == Some(73)) {
            return Finding::restricted("disney_error_73");
        }
    }
    // Avoid matching unused translations embedded in a JavaScript bundle.
    let title = s
        .split_once("<title")
        .and_then(|(_, r)| r.split_once('>'))
        .and_then(|(_, r)| r.split_once("</title>"))
        .map(|(t, _)| t.trim())
        .unwrap_or("");
    if [
        "not available in your country",
        "not available in your region",
        "unavailable in your region",
        "not available in your location",
        "unsupported country",
        "not supported in your country",
        "您所在的地区暂不支持",
        "您所在的国家或地区无法使用",
    ]
    .iter()
    .any(|x| title.contains(x))
    {
        return Finding::restricted("region_title");
    }
    if code == 403 {
        return Finding::unknown("access_denied");
    }
    if code == 401 {
        return Finding::unknown("authentication_required");
    }
    if !(200..300).contains(&code) {
        return Finding::unknown("http_error");
    }
    if text.is_empty() {
        return Finding::unknown("empty_response");
    }
    let brand = match service {
        "netflix" => "netflix",
        "disneyplus" => "disney",
        "youtube_premium" => "youtube",
        "spotify" => "spotify",
        "tiktok" => "tiktok",
        "chatgpt" => "chatgpt",
        "claude" => "claude",
        "gemini" => "gemini",
        "prime_video" => "prime video",
        "hbo_max" => "hbo max",
        _ => return Finding::unknown("unknown_service"),
    };
    let metadata = service == "netflix"
        && (s.contains("property=\"og:video\"") || s.contains("property='og:video'"));
    let region_hint = hint(service, path, text);
    let region_source = region_hint.as_ref().map(|_| match service {
        "netflix" => "request_country",
        "disneyplus" | "hbo_max" => "page_locale",
        "tiktok" => "app_context",
        "youtube_premium" => "page_gl",
        _ => "url_locale",
    });
    let application = meta(&s, r#"name="application-name""#);
    if !title.contains(brand)
        && !metadata
        && application != Some(brand)
        && !(region_hint.is_some() && s.contains(brand))
    {
        return Finding::unknown("unrecognized_page");
    }
    let reason = if metadata {
        "title_metadata"
    } else if service == "youtube_premium" && title.contains("premium") {
        "premium_page"
    } else if path.starts_with("/login") || path.starts_with("/auth/") {
        "login_page"
    } else {
        "public_page"
    };
    Finding {
        status: "reachable",
        reason,
        region_hint,
        region_source,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn netflix_region_is_only_a_hint() {
        let f = classify(
            "netflix",
            200,
            "/title/1",
            r#"<meta property="og:video" content="..."><script>{"requestCountry":{"id":"jp"}}</script>"#,
        );
        assert_eq!(f.region_hint.as_deref(), Some("JP"));
        assert_eq!(f.reason, "title_metadata");
        assert_eq!(classify("netflix", 404, "/title/1", "").status, "unknown");
    }
    #[test]
    fn hints_are_scoped_and_validated() {
        let youtube = r#"<title>YouTube Premium</title>{"GL": "SG"}"#;
        assert_eq!(
            classify("youtube_premium", 200, "/", youtube)
                .region_hint
                .as_deref(),
            Some("SG")
        );
        let tiktok = r#"<title>TikTok</title>{"webapp.app-context":{"region":"DE"}}"#;
        assert_eq!(
            classify("tiktok", 200, "/", tiktok).region_hint.as_deref(),
            Some("DE")
        );
        assert_eq!(
            classify("spotify", 200, "/ca-fr/", "<title>Spotify</title>")
                .region_hint
                .as_deref(),
            Some("CA")
        );
        for bad in ["ZZ", "XX", "3A", "XYZ", "東京", ""] {
            assert!(country(bad).is_none())
        }
    }
    #[test]
    fn distinguishes_challenges_from_explicit_restrictions() {
        let geo = r#"{"error":{"code":"unsupported_country_region_territory"}}"#;
        assert_eq!(classify("chatgpt", 403, "/", geo).status, "restricted");
        assert_eq!(
            classify("disneyplus", 403, "/", r#"{"error":{"code":73}}"#).reason,
            "disney_error_73"
        );
        assert_eq!(
            classify("claude", 200, "/", "<title>Just a moment...</title>").reason,
            "challenge"
        );
        assert_eq!(
            classify("gemini", 403, "/", "Access denied").status,
            "unknown"
        );
        assert_eq!(
            classify(
                "prime_video",
                200,
                "/",
                "<title>Prime Video</title><script>not available in your country</script>"
            )
            .status,
            "reachable"
        );
        assert_eq!(
            classify(
                "hbo_max",
                200,
                "/",
                "<title>HBO Max not available in your region</title>"
            )
            .status,
            "restricted"
        );
    }
    #[test]
    fn locale_is_not_a_confirmed_account_country() {
        let test = classify(
            "disneyplus",
            200,
            "/",
            r#"<title>Disney+</title><meta name="locale" content="en-us"/>"#,
        );
        assert_eq!(test.region_hint.as_deref(), Some("US"));
        assert_eq!(test.region_source, Some("page_locale"));
        let gemini = classify(
            "gemini",
            200,
            "/",
            r#"<meta name="application-name" content="Gemini">"#,
        );
        assert_eq!(gemini.status, "reachable");
        assert_eq!(gemini.region_source, None);
    }
    #[test]
    fn http_success_alone_is_insufficient() {
        for code in [200, 204, 301, 401, 403, 404, 429, 503] {
            assert_eq!(
                classify("chatgpt", code, "/", "login portal").status,
                "unknown"
            );
        }
    }
}
