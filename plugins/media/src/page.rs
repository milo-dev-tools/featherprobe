//! A bounded, read-only recognizer for the small subset of HTML used as
//! evidence. It skips comments and raw-text elements, and never loads a URL.
use crate::evidence::Evidence;
use serde::Deserialize;
use ureq::http::Uri;

#[derive(Default)]
pub struct Page<'a> {
    pub title: Option<&'a str>,
    pub application: Option<&'a str>,
    pub video: bool,
    pub challenge: bool,
    pub unavailable: bool,
    pub signals: Evidence,
    pub locale: Evidence,
}

// A tag ends only outside quotes. Do not mistake a second tag inside an
// attribute for a real tag or recover from malformed metadata by substring.
fn tag_end(s: &str) -> Option<usize> {
    let mut quote = 0;
    for (i, b) in s.bytes().enumerate() {
        match b {
            b'>' if quote == 0 => return Some(i),
            b'"' | b'\'' if quote == 0 => quote = b,
            _ if quote == b => quote = 0,
            _ => {}
        }
    }
    None
}

fn attr<'a>(mut raw: &'a str, key: &str) -> Option<&'a str> {
    let mut found = None;
    loop {
        raw = raw.trim_ascii_start();
        if raw.is_empty() || raw == "/" {
            return found;
        }
        let end = raw
            .find(|c: char| c.is_ascii_whitespace() || c == '=')
            .unwrap_or(raw.len());
        if end == 0 {
            return None;
        }
        let name = &raw[..end];
        raw = raw[end..].trim_ascii_start();
        let Some(rest) = raw.strip_prefix('=') else {
            continue;
        };
        raw = rest.trim_ascii_start();
        let value;
        match raw.as_bytes().first()? {
            b @ (b'"' | b'\'') => {
                (value, raw) = raw[1..].split_once(*b as char)?;
                if !raw.is_empty()
                    && !raw.starts_with(|c: char| c.is_ascii_whitespace() || c == '/')
                {
                    return None;
                }
            }
            _ => {
                let end = raw
                    .find(|c: char| c.is_ascii_whitespace())
                    .unwrap_or(raw.len());
                (value, raw) = raw.split_at(end);
            }
        }
        if name.eq_ignore_ascii_case(key) && found.replace(value).is_some() {
            return None;
        }
    }
}

fn raw_content<'a>(rest: &mut &'a str, name: &str) -> Option<&'a str> {
    for (i, _) in rest.match_indices("</") {
        let tail = &rest[i + 2..];
        if tail
            .get(..name.len())
            .is_some_and(|tag| tag.eq_ignore_ascii_case(name))
        {
            if let Some(after) = tail[name.len()..].trim_ascii_start().strip_prefix('>') {
                let content = &rest[..i];
                *rest = after;
                return Some(content);
            }
        }
    }
    None
}

fn title_id(path: &str) -> Option<&str> {
    let (prefix, id) = path.trim_end_matches('/').rsplit_once('/')?;
    (prefix.ends_with("/title") && !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
        .then_some(id)
}

fn netflix_video(path: &str, content: &str) -> bool {
    let (Some(id), Ok(video)) = (title_id(path), content.parse::<Uri>()) else {
        return false;
    };
    video.scheme_str() == Some("https")
        && matches!(
            video.authority().map(|a| a.as_str()),
            Some("www.netflix.com" | "netflix.com")
        )
        && ["/watch/", "/title/"]
            .iter()
            .any(|prefix| video.path().trim_end_matches('/').strip_prefix(prefix) == Some(id))
}

// The Open Graph video may be a CDN trailer with no title ID. Only trust
// structured film/series data whose URL belongs to the requested title.
fn netflix_title(path: &str, script: &str) -> bool {
    #[derive(Deserialize)]
    struct Title<'a> {
        #[serde(rename = "@context")]
        context: &'a str,
        #[serde(rename = "@type")]
        kind: &'a str,
        name: String,
        url: &'a str,
    }
    script.len() <= 64 * 1024
        && serde_json::from_str::<Title>(script).is_ok_and(|data| {
            matches!(data.context, "https://schema.org" | "http://schema.org")
                && matches!(data.kind, "TVSeries" | "Movie")
                && !data.name.trim().is_empty()
                && netflix_video(path, data.url)
        })
}

impl<'a> Page<'a> {
    pub fn parse(service: &str, path: &str, mut rest: &'a str) -> Option<Self> {
        let mut page = Self::default();
        let mut head = true;
        let premium = service == "youtube_premium" && path.trim_end_matches('/') == "/premium";
        let mut late_title = None;
        while let Some((visible, tail)) = rest.split_once('<') {
            if service == "youtube_premium" && visible.len() <= 512 {
                let text = visible.trim().to_ascii_lowercase();
                page.unavailable |= [
                    "premium is not available in your country",
                    "premium is unavailable in your country",
                    "premium is not available in your region",
                    "premium is unavailable in your region",
                    "premium isn’t available in your country",
                    "premium isn't available in your country",
                    "您所在的国家或地区无法使用 youtube premium",
                    "您所在的地区暂不支持 youtube premium",
                ]
                .iter()
                .any(|s| text.contains(s));
            }
            if let Some(comment) = tail.strip_prefix("!--") {
                rest = comment.split_once("-->")?.1;
                continue;
            }
            let end = tag_end(tail)?;
            let tag = &tail[..end];
            rest = &tail[end + 1..];
            let mut parts = tag.splitn(2, |c: char| c.is_ascii_whitespace());
            let name = parts.next()?;
            if name.len() > 12 {
                continue;
            }
            let attrs = parts.next().unwrap_or("");
            match name.to_ascii_lowercase().as_str() {
                "body" | "/head" => head = false,
                "style" | "textarea" | "template" | "noscript" | "iframe" | "xmp" | "svg" => {
                    raw_content(&mut rest, name)?;
                }
                "title" => {
                    let title = raw_content(&mut rest, name)?.trim();
                    if !head && premium && late_title.replace(title).is_some() {
                        return None;
                    }
                    if head
                        && (title.len() > 1024
                            || title.contains('<')
                            || page.title.replace(title).is_some())
                    {
                        return None;
                    }
                }
                "meta" if head && attrs.len() <= 4096 => {
                    let Some(value) = attr(attrs, "content")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let key = attr(attrs, "name").unwrap_or("");
                    if key.eq_ignore_ascii_case("application-name")
                        && page.application.replace(value).is_some()
                    {
                        return None;
                    }
                    if service == "netflix"
                        && attr(attrs, "property").is_some_and(|s| {
                            ["og:video", "og:video:url", "og:video:secure_url"]
                                .iter()
                                .any(|name| s.eq_ignore_ascii_case(name))
                        })
                    {
                        page.video |= netflix_video(path, value);
                    }
                    if (service == "disneyplus" && key.eq_ignore_ascii_case("locale"))
                        || (service == "hbo_max"
                            && attr(attrs, "http-equiv")
                                .is_some_and(|s| s.eq_ignore_ascii_case("content-language")))
                    {
                        page.locale.locale(value);
                    }
                }
                "script" => {
                    let script = raw_content(&mut rest, name)?;
                    let mime = attr(attrs, "type").unwrap_or("");
                    if let Some(src) = attr(attrs, "src") {
                        page.challenge |= src.starts_with("/cdn-cgi/challenge-platform/");
                    } else if head
                        && service == "netflix"
                        && mime.eq_ignore_ascii_case("application/ld+json")
                    {
                        page.video |= netflix_title(path, script);
                    } else {
                        page.signals
                            .script(service, attr(attrs, "id").unwrap_or(""), mime, script);
                    }
                }
                "a" | "button" if service == "youtube_premium" => {
                    page.signals.offer |= attr(attrs, "id") == Some("premiumPurchaseButton")
                        || attr(attrs, "href").is_some_and(|s| {
                            s.split(['?', '#']).next() == Some("/premium/checkout")
                        });
                }
                "a" if service == "chatgpt" => {
                    page.signals.app |= matches!(
                        attr(attrs, "href"),
                        Some("/auth/login" | "https://chatgpt.com/auth/login")
                    );
                }
                "chat-app" if service == "gemini" => page.signals.app = true,
                "form" => {
                    page.challenge |=
                        matches!(attr(attrs, "id"), Some("challenge-form" | "captcha-form"))
                }
                _ => {}
            }
        }
        // YouTube sometimes emits the document title after <body>. Require
        // independent, matching first-party page metadata in ytInitialData.
        if page.title.is_none()
            && page.signals.premium_metadata
            && late_title == Some("YouTube Premium")
        {
            page.title = late_title;
        }
        Some(page)
    }
}
