//! Anonymous, platform-specific evidence. Visibility never proves playback,
//! purchase rights, account registration or the ability to run a model.
use crate::page::Page;
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct Finding {
    pub status: &'static str,
    pub reason: &'static str,
    pub access: &'static str,
    pub region_hint: Option<String>,
    pub region_source: Option<&'static str>,
}

impl Finding {
    pub fn unknown(reason: &'static str) -> Self {
        Self {
            status: "unknown",
            reason,
            access: "unknown",
            region_hint: None,
            region_source: None,
        }
    }
    pub fn network(reason: &'static str) -> Self {
        Self {
            status: "network_error",
            ..Self::unknown(reason)
        }
    }
    pub fn restricted(reason: &'static str) -> Self {
        Self {
            status: "restricted",
            access: if reason == "http_451" {
                "unknown"
            } else {
                "region_blocked"
            },
            ..Self::unknown(reason)
        }
    }
    pub fn page(reason: &'static str) -> Self {
        let access = match reason {
            "title_metadata" => "catalog_visible",
            "originals_only" => "originals_only",
            "premium_offer" => "offer_visible",
            "region_supported" => "region_supported",
            "market_detected" => "market_visible",
            "app_entry" => "entry_verified",
            _ => "unknown",
        };
        Self {
            status: "reachable",
            access,
            ..Self::unknown(reason)
        }
    }
    fn hint(mut self, code: Option<String>, source: &'static str) -> Self {
        if code.is_some() {
            self.region_hint = code;
            self.region_source = Some(source);
        }
        self
    }
}

pub fn blocked_path(service: &str, path: &str) -> Option<&'static str> {
    let path = path.trim_end_matches('/');
    match (service, path) {
        ("chatgpt" | "claude" | "gemini", "/unsupported-country" | "/unsupported-region")
        | ("claude", "/unavailable-in-region") => Some("region_redirect"),
        _ => None,
    }
}

fn brand(service: &str) -> &'static [&'static str] {
    match service {
        "netflix" => &["netflix"],
        "disneyplus" => &["disney+", "disney plus", "disney&#43;"],
        "youtube_premium" => &["youtube"],
        "prime_video" => &["prime video"],
        "hbo_max" => &["hbo max"],
        "spotify" => &["spotify"],
        "tiktok" => &["tiktok"],
        "chatgpt" => &["chatgpt"],
        "claude" => &["claude"],
        "gemini" => &["gemini"],
        _ => &[],
    }
}

fn phrase(s: &str, key: &str) -> bool {
    let separator = |c: char| !c.is_alphanumeric() && c != '_';
    s.match_indices(key).any(|(i, _)| {
        s[..i].chars().next_back().is_none_or(separator)
            && s[i + key.len()..].chars().next().is_none_or(separator)
    })
}

fn login(title: &str, path: &str) -> bool {
    path.split('/')
        .any(|p| matches!(p, "login" | "signin" | "log-in" | "sign-in" | "auth"))
        || ["sign in", "log in", "login", "signin", "sign-in", "log-in"]
            .iter()
            .any(|s| phrase(title, s))
        || title.contains("登录")
        || title.contains("登入")
}

fn has_error(title: &str) -> bool {
    [
        "error",
        "forbidden",
        "blocked",
        "access denied",
        "not found",
        "not available",
        "unavailable",
        "permission denied",
        "bad gateway",
        "request failed",
        "something went wrong",
        "oops",
        "maintenance",
        "unauthorized",
        "service disruption",
        "try again later",
        "too many requests",
        "400",
        "401",
        "403",
        "404",
        "429",
        "500",
        "502",
        "503",
        "504",
    ]
    .iter()
    .any(|s| phrase(title, s))
        || [
            "出错",
            "错误",
            "找不到",
            "不存在",
            "无法访问",
            "拒绝访问",
            "暂不可用",
        ]
        .iter()
        .any(|s| title.contains(s))
}

fn region_error(service: &str, text: &str) -> Option<&'static str> {
    if text.len() > 64 * 1024 {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    let code = value.pointer("/error/code").or_else(|| value.get("code"))?;
    if service == "disneyplus" && (code.as_str() == Some("73") || code.as_u64() == Some(73)) {
        Some("disney_error_73")
    } else if matches!(
        code.as_str(),
        Some(
            "unsupported_country_region_territory"
                | "unsupported_country"
                | "geo_blocked"
                | "country_not_supported"
        )
    ) {
        Some("region_error")
    } else {
        None
    }
}

pub fn http_finding(code: u16) -> Option<Finding> {
    match code {
        429 => Some(Finding::unknown("rate_limited")),
        451 => Some(Finding::restricted("http_451")),
        500.. => Some(Finding::unknown("server_error")),
        _ => None,
    }
}

pub fn classify(service: &str, code: u16, path: &str, body: &[u8], truncated: bool) -> Finding {
    if let Some(f) = http_finding(code) {
        return f;
    }
    let fallback = || {
        Finding::unknown(match code {
            401 => "authentication_required",
            403 => "access_denied",
            200..=299 => "unrecognized_page",
            300..=399 => "redirect",
            _ => "http_error",
        })
    };
    if truncated || !matches!(code, 200 | 400 | 401 | 403 | 404) {
        return fallback();
    }
    let Ok(text) = std::str::from_utf8(body) else {
        return fallback();
    };
    let text = text.trim_start_matches('\u{feff}').trim();
    if text.is_empty() && code == 200 {
        return Finding::unknown("empty_response");
    }
    if text.starts_with('{') && code != 404 {
        if let Some(reason) = region_error(service, text) {
            return Finding::restricted(reason);
        }
        return fallback();
    }
    if !text.starts_with('<') {
        return fallback();
    }
    let Some(page) = Page::parse(service, path, text) else {
        return fallback();
    };
    let title = page
        .title
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    if page.challenge
        || [
            "just a moment",
            "attention required",
            "captcha",
            "security check",
            "verify you are human",
            "verify you are a human",
            "checking your browser",
            "human verification",
            "robot check",
        ]
        .iter()
        .any(|s| phrase(&title, s))
        || title.contains("人机验证")
    {
        return Finding::unknown("challenge");
    }
    let names = brand(service);
    if names.is_empty() {
        return Finding::unknown("unknown_service");
    }
    let branded = names.iter().any(|name| {
        phrase(&title, name)
            || page
                .application
                .is_some_and(|v| v.eq_ignore_ascii_case(name))
    });
    let geo = [
        "not available in your country",
        "not available in your region",
        "unavailable in your region",
        "unavailable in your country",
        "not available in your location",
        "unsupported country",
        "not supported in your country",
        "not supported in your region",
        "您所在的地区暂不支持",
        "您所在的国家或地区无法使用",
    ];
    if code == 404 {
        return fallback();
    }
    if branded && page.unavailable {
        return Finding::restricted("region_flag");
    }
    if geo
        .iter()
        .any(|&s| title == s || branded && title.contains(s))
    {
        return Finding::restricted("region_title");
    }
    if code != 200 || has_error(&title) || !(branded || page.video) {
        return fallback();
    }
    if login(&title, path) {
        return Finding::page("login_page");
    }
    let data = page.signals;
    let public = Finding::page("public_page");
    if data.conflict {
        return public;
    }
    match service {
        "netflix" => {
            let f = if page.video {
                Finding::page("title_metadata")
            } else {
                public
            };
            f.hint(data.region, "request_country")
        }
        "disneyplus" | "prime_video" => match data.supported {
            Some(false) => Finding::restricted("region_flag"),
            Some(true) => Finding::page("region_supported").hint(
                data.region,
                if service == "disneyplus" {
                    "supported_location"
                } else {
                    "current_territory"
                },
            ),
            None if service == "prime_video" && data.region.is_some() => {
                Finding::page("market_detected").hint(data.region, "current_territory")
            }
            None if service == "disneyplus" && !page.locale.conflict => {
                public.hint(page.locale.region, "page_locale")
            }
            None => public,
        },
        "youtube_premium" => {
            let f = if data.offer && path.trim_end_matches('/').ends_with("/premium") {
                Finding::page("premium_offer")
            } else if phrase(&title, "youtube premium") {
                Finding::page("premium_page")
            } else {
                public
            };
            f.hint(data.region, "page_gl")
        }
        "hbo_max" | "tiktok" | "spotify" if data.region.is_some() => {
            Finding::page("market_detected").hint(
                data.region,
                match service {
                    "hbo_max" => "market",
                    "spotify" => "app_market",
                    _ => "app_context",
                },
            )
        }
        "hbo_max" if !page.locale.conflict => public.hint(page.locale.region, "page_locale"),
        "claude" | "chatgpt" | "gemini" if data.app => Finding::page("app_entry"),
        _ => public,
    }
}
