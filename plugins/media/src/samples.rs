//! Offline pages only. All assertions concern observable evidence, never
//! account permissions. No sample host is contacted.
use crate::rules::{blocked_path, classify, Finding};
use base64::prelude::*;

fn page(service: &str, path: &str, html: &str) -> Finding {
    classify(service, 200, path, html.as_bytes(), false)
}

fn article(service: &str, title: &str, script: &str) -> Finding {
    page(
        service,
        "/",
        &format!("<title>{title}</title><script type='application/json'>{script}</script>"),
    )
}

fn check(f: Finding, reason: &str, access: &str, region: Option<(&str, &str)>) {
    assert_eq!((f.reason, f.access), (reason, access), "{f:?}");
    assert_eq!(f.region_hint.as_deref(), region.map(|v| v.0), "{f:?}");
    assert_eq!(f.region_source, region.map(|v| v.1), "{f:?}");
}

#[test]
fn netflix_requires_real_title_metadata_and_request_country() {
    let html = r#"<META content='https://www.netflix.com/watch/81280792?q=1' property="og:video">
    <script>netflix.reactContext = {"models":{"requestCountry":{"data":{"id":"jp"}}},"country":"US"};</script>"#;
    check(
        page("netflix", "/ca/title/81280792", html),
        "title_metadata",
        "catalog_visible",
        Some(("JP", "request_country")),
    );
    for h in [
        html.replace("/watch/81280792", "/watch/70143836"),
        html.replace("property=", "data-property="),
        html.replace("https://www.netflix.com", "https://example.invalid"),
        html.replace("content=", "data-content="),
        html.replace("og:video", "og:video:type"),
        html.replace("https://", "http://"),
        html.replace("https://www.netflix.com/watch/81280792?q=1", ""),
    ] {
        check(
            page("netflix", "/title/81280792", &h),
            "unrecognized_page",
            "unknown",
            None,
        );
    }
    check(
        article(
            "netflix",
            "Netflix",
            r#"{"country":"CA","requestCountry":{"nested":{"id":"JP"}}}"#,
        ),
        "public_page",
        "unknown",
        None,
    );
}

#[test]
fn netflix_structured_titles_must_reference_the_requested_film() {
    let html = r#"<title>Watch Sample | Netflix</title>
        <meta property="og:video" content="https://cdn.invalid/trailer.mp4">
        <script type="application/ld+json">{"@context":"http://schema.org","@type":"TVSeries","name":"Sample","url":"https://www.netflix.com/title/81280792"}</script>
        <script>window.netflix = window.netflix || {};
        netflix.reactContext = {"models":{"geo":{"data":{"requestCountry":{"id":"US","countryName":"United\x20States"}}}}};</script>"#;
    let inspect = |s: &str| page("netflix", "/title/81280792", s);
    for valid in [html.to_owned(), html.replace("TVSeries", "Movie")] {
        check(
            inspect(&valid),
            "title_metadata",
            "catalog_visible",
            Some(("US", "request_country")),
        );
    }
    for invalid in [
        html.replace("/title/81280792", "/title/812807921"),
        html.replace("www.netflix.com", "netflix.com.example.org"),
        html.replace("TVSeries", "Article"),
        html.replace("http://schema.org", "http://example.org"),
        html.replace("application/ld+json", "text/javascript"),
        html.replace(r#""name":"Sample""#, r#""name":"" "#),
        html.replace("<script type=", "<body><script type="),
    ] {
        assert_eq!(inspect(&invalid).reason, "public_page");
    }
    for unknown in [
        html.replace("geo", "recommendations"),
        html.replace(r"\x20", r"\xGG"),
        html.replace("netflix.reactContext =", "some.otherContext ="),
        html.replace(r#""models":"#, r#""requestCountry":{"id":"MX"},"models":"#),
    ] {
        assert_eq!(inspect(&unknown).region_hint, None);
    }
}

#[test]
fn disney_support_is_distinct_from_locale_and_errors() {
    let locale = "<title>Disney+</title><meta content='zh-Hant-tw' name='locale'>";
    check(
        page("disneyplus", "/", locale),
        "public_page",
        "unknown",
        Some(("TW", "page_locale")),
    );
    check(
        article(
            "disneyplus",
            "Disney+",
            r#"{"inSupportedLocation":true,"countryCode":"DE"}"#,
        ),
        "region_supported",
        "region_supported",
        Some(("DE", "supported_location")),
    );
    check(
        article(
            "disneyplus",
            "Disney+",
            r#"{"inSupportedLocation":false,"countryCode":"DE"}"#,
        ),
        "region_flag",
        "region_blocked",
        None,
    );
    for bad in [
        r#"{"inSupportedLocation":true}"#,
        r#"{"inSupportedLocation":"false","countryCode":"US"}"#,
        r#"{"inSupportedLocation":true,"countryCode":"EN"}"#,
        r#"{"countryCode":"US"}"#,
    ] {
        check(
            article("disneyplus", "Disney+", bad),
            "public_page",
            "unknown",
            None,
        );
    }
    for body in [r#"{"error":{"code":"73"}}"#, r#"{"code":73}"#] {
        check(
            classify("disneyplus", 403, "/", body.as_bytes(), false),
            "disney_error_73",
            "region_blocked",
            None,
        );
        check(
            classify("claude", 403, "/", body.as_bytes(), false),
            "access_denied",
            "unknown",
            None,
        );
    }
}

#[test]
fn youtube_explicit_rejection_outweighs_a_button() {
    let html = r#"<title>YouTube Premium</title><script>ytcfg.set({"GL":"SG"});</script>
        <script>let translation = "Premium is not available in your country";</script>"#;
    check(
        page("youtube_premium", "/premium", html),
        "premium_page",
        "unknown",
        Some(("SG", "page_gl")),
    );
    let offer = format!("{html}<button id='premiumPurchaseButton'>Join</button>");
    check(
        page("youtube_premium", "/premium", &offer),
        "premium_offer",
        "offer_visible",
        Some(("SG", "page_gl")),
    );
    let unavailable = format!("{offer}<p>YouTube Premium is not available in your country.</p>");
    check(
        page("youtube_premium", "/premium", &unavailable),
        "region_flag",
        "region_blocked",
        None,
    );
    check(
        page(
            "youtube_premium",
            "/premium",
            "<title>YouTube Premium</title><p>USD 10/month</p>",
        ),
        "premium_page",
        "unknown",
        None,
    );
    check(
        page(
            "youtube_premium",
            "/premium",
            r#"<title>YouTube Premium</title>
        <script>var ytInitialData = {"premiumPurchaseButton":{"buttonRenderer":{"text":"Try"}}};</script>"#,
        ),
        "premium_offer",
        "offer_visible",
        None,
    );
}

#[test]
fn youtube_late_title_requires_matching_premium_metadata() {
    let html = r#"<head><script>(function ytBootstrapConfig() {window.ytplayer={};
        ytcfg.set({"GL":"US","INNERTUBE_CONTEXT_GL":"US"}); window.ytcfg.obfuscatedData_ = [];})();</script></head>
        <body><title>YouTube Premium</title>
        <script>var ytInitialData = {"microformat":{"microformatDataRenderer":{"urlCanonical":"https://www.youtube.com/premium","siteName":"YouTube","title":"YouTube Premium"}},"translations":["premiumPurchaseButtonRenderer"]};</script></body>"#;
    let inspect = |s: &str| page("youtube_premium", "/premium", s);
    check(
        inspect(html),
        "premium_page",
        "unknown",
        Some(("US", "page_gl")),
    );
    for invalid in [
        html.replace("www.youtube.com", "www.youtube.com.example.org"),
        html.replace("var ytInitialData", "var otherData"),
        html.replace("microformatDataRenderer", "advertisement"),
        html.replace("<title>YouTube Premium</title>", "<title>Other</title>"),
        html.replace("<body>", "<body><title>YouTube Premium</title>"),
        html.replace("<head>", "<head><title>Access Denied</title>"),
    ] {
        assert_eq!(inspect(&invalid).status, "unknown");
    }
    assert_eq!(page("youtube_premium", "/", html).status, "unknown");
    assert_eq!(
        inspect(&html.replace("<head>", "<head><title>Just a moment</title>")).reason,
        "challenge"
    );
    assert_eq!(
        inspect(&html.replace(
            "</body>",
            "<p>Premium is not available in your region</p></body>"
        ))
        .reason,
        "region_flag"
    );
    for invalid in [
        html.replace("ytBootstrapConfig", "unrelated"),
        html.replace("}); window", "}, extra); window"),
        html.replace(r#""GL":"US""#, r#""GL":"GB""#),
    ] {
        assert_eq!(inspect(&invalid).region_hint, None);
    }
}

#[test]
fn prime_market_must_belong_to_the_store_request() {
    let html = r#"<title>Prime Video</title>
        <script id="dv-web-global-store-data" type="application/json">{"RequestContext":{"currentTerritory":"US"},"ad":{"currentTerritory":"JP"}}</script>"#;
    let inspect = |s: &str| page("prime_video", "/", s);
    check(
        inspect(html),
        "market_detected",
        "market_visible",
        Some(("US", "current_territory")),
    );
    for invalid in [
        html.replace("dv-web-global-store-data", "other"),
        html.replace("application/json", "text/javascript"),
        html.replace("RequestContext", "promotions"),
        html.replace("US", "ZZ"),
        format!(r#"{html}<script>{{"currentTerritory":"CA"}}</script>"#),
    ] {
        check(inspect(&invalid), "public_page", "unknown", None);
    }
}

#[test]
fn prime_territory_alone_is_a_market_not_a_subscription() {
    let prime = |s: &str| article("prime_video", "Prime Video", s);
    check(
        prime(r#"{"currentTerritory":"US","isServiceRestricted":false}"#),
        "region_supported",
        "region_supported",
        Some(("US", "current_territory")),
    );
    check(
        prime(r#"{"currentTerritory":"GB"}"#),
        "market_detected",
        "market_visible",
        Some(("GB", "current_territory")),
    );
    check(
        prime(r#"{"currentTerritory":"NZ","isServiceRestricted":true}"#),
        "region_flag",
        "region_blocked",
        None,
    );
    check(
        prime(r#"{"isServiceRestricted":false}"#),
        "public_page",
        "unknown",
        None,
    );
    check(
        prime(r#"{"ad":{"currentTerritory":"US","isServiceRestricted":false}}"#),
        "public_page",
        "unknown",
        None,
    );
}

#[test]
fn hbo_does_not_confuse_language_and_market() {
    let h = "<title>HBO Max</title><meta http-equiv='Content-Language' content='en-US'>";
    check(
        page("hbo_max", "/", h),
        "public_page",
        "unknown",
        Some(("US", "page_locale")),
    );
    check(
        page(
            "hbo_max",
            "/",
            &format!(r#"{h}<script>{{"market":"br"}}</script>"#),
        ),
        "market_detected",
        "market_visible",
        Some(("BR", "market")),
    );
    for raw in [
        "en",
        "de",
        "zh-XX",
        "invalid-uk",
        "en-ZZ",
        "en-US-CA",
        "en-12",
        "en-EN",
        "market-US",
    ] {
        check(
            page("hbo_max", "/", &h.replace("en-US", raw)),
            "public_page",
            "unknown",
            None,
        );
    }
}

#[test]
fn spotify_market_comes_from_embedded_config_only() {
    let config = BASE64_STANDARD.encode(br#"{"market":"NL","language":"de"}"#);
    let h = format!(
        "<title>Spotify</title><script type='text/plain' id='appServerConfig'>{config}</script>"
    );
    check(
        page("spotify", "/intl-de/", &h),
        "market_detected",
        "market_visible",
        Some(("NL", "app_market")),
    );
    for path in ["/ca-fr/", "/fr/", "/intl-us/", "/de-DE/", "/us/"] {
        check(
            page("spotify", path, "<title>Spotify</title>"),
            "public_page",
            "unknown",
            None,
        );
    }
    for bad in [
        h.replace("appServerConfig", "unrelated"),
        h.replace("text/plain", "text/javascript"),
        h.replace(&config, " ! ! "),
        h.replace(&config, &BASE64_STANDARD.encode(br#"{"market":"ZZ"}"#)),
        h.replace(
            &config,
            &BASE64_STANDARD.encode(br#"{"ad":{"market":"US"}}"#),
        ),
    ] {
        check(page("spotify", "/", &bad), "public_page", "unknown", None);
    }
}

#[test]
fn tiktok_uses_app_context_and_ignores_nearby_regions() {
    check(
        article(
            "tiktok",
            "TikTok",
            r#"{"__DEFAULT_SCOPE__":{"webapp.app-context":{"region":"DE"}},"region":"US"}"#,
        ),
        "market_detected",
        "market_visible",
        Some(("DE", "app_context")),
    );
    for bad in [
        r#"{"webapp.app-context":{},"ad":{"region":"CA"}}"#,
        r#"{"region":"JP"}"#,
        r#"{"webapp.app-context":{"region":"CN","region":"CA"}}"#,
    ] {
        check(
            article("tiktok", "TikTok", bad),
            "public_page",
            "unknown",
            None,
        );
    }
    check(
        page(
            "tiktok",
            "/",
            r#"<title>TikTok</title><script>{"webapp.app-context":{"region":"JP"}}</script>
        <script>{"webapp.app-context":{"region":"HK"}}</script>"#,
        ),
        "public_page",
        "unknown",
        None,
    );
}

#[test]
fn ai_checks_require_app_evidence_and_observe_login_first() {
    for (service, title, marker) in [
        (
            "chatgpt",
            "ChatGPT",
            r#"<script>window.__reactRouterContext = {"state":{}};</script>"#,
        ),
        (
            "claude",
            "Claude",
            r#"<script id="__NEXT_DATA__" type="application/json">{"page":"/","buildId":"app"}</script>"#,
        ),
        ("gemini", "Google Gemini", "<chat-app></chat-app>"),
    ] {
        let html = format!("<title>{title}</title>{marker}");
        check(
            page(service, "/", &html),
            "app_entry",
            "entry_verified",
            None,
        );
        check(
            page(service, "/auth/login", &html),
            "login_page",
            "unknown",
            None,
        );
        check(
            page(
                service,
                "/",
                &format!("<title>Sign In | {title}</title>{marker}"),
            ),
            "login_page",
            "unknown",
            None,
        );
        check(
            page(service, "/", &format!("<title>{title}</title>")),
            "public_page",
            "unknown",
            None,
        );
        assert_eq!(
            blocked_path(service, "/unsupported-country/"),
            Some("region_redirect")
        );
        assert!(blocked_path(service, "/unsupported-country/help").is_none());
    }
    check(
        page(
            "gemini",
            "/",
            "<META CONTENT='Gemini' NAME='application-name'>",
        ),
        "public_page",
        "unknown",
        None,
    );
    assert!(blocked_path("netflix", "/unsupported-country").is_none());
}

#[test]
fn partial_pages_and_invalid_encoding_cannot_prove_access() {
    let body = b"<title>ChatGPT</title><a href='/auth/login'>Login</a>";
    check(
        classify("chatgpt", 200, "/", body, true),
        "unrecognized_page",
        "unknown",
        None,
    );
    check(
        classify("chatgpt", 206, "/", body, false),
        "unrecognized_page",
        "unknown",
        None,
    );
    check(
        classify("chatgpt", 200, "/", b"<title>ChatGPT</title>\xff", false),
        "unrecognized_page",
        "unknown",
        None,
    );
    check(
        classify("disneyplus", 403, "/", br#"{"code":"73"}"#, true),
        "access_denied",
        "unknown",
        None,
    );
}

#[test]
fn incidental_brands_comments_scripts_and_error_pages_fail_closed() {
    for html in [
        "<title>ClaudeBot</title>",
        "<title>AntiClaude</title>",
        "<title>Access Denied | Claude</title>",
        "<title>Claude 404</title>",
        "<title>Claude - Something went wrong</title>",
        "<title>Claude Error</title>",
        "<title>Claude</title><title>Oops</title>",
        "<script>let html='<title>Claude</title>';</script>",
        "<template><title>Claude</title></template>",
        "<!--<title>Claude</title>-->",
        "<div data-tag=\"<title>Claude</title>\"></div>",
        "<title-extra>Claude</title-extra>",
        "<meta data-name='application-name' content='Claude'>",
        "<meta name='application-name' data-content='Claude'>",
        "<body><meta name='application-name' content='Claude'>",
        "<title>Claude",
        "<title>Claude</title><!--",
    ] {
        check(
            page("claude", "/", html),
            "unrecognized_page",
            "unknown",
            None,
        );
    }
}

#[test]
fn http_denials_challenges_and_geographic_rejections_are_distinct() {
    for (code, reason) in [
        (401, "authentication_required"),
        (403, "access_denied"),
        (404, "http_error"),
        (429, "rate_limited"),
        (451, "http_451"),
        (503, "server_error"),
    ] {
        check(
            classify("chatgpt", code, "/", b"<title>ChatGPT</title>", false),
            reason,
            "unknown",
            None,
        );
    }
    check(
        page("claude", "/", "<title>Just a moment...</title>"),
        "challenge",
        "unknown",
        None,
    );
    check(
        page(
            "claude",
            "/",
            "<title>Claude</title><script src='/cdn-cgi/challenge-platform/a'></script>",
        ),
        "challenge",
        "unknown",
        None,
    );
    check(
        page(
            "hbo_max",
            "/",
            "<title>HBO Max not available in your region</title>",
        ),
        "region_title",
        "region_blocked",
        None,
    );
    check(
        classify(
            "chatgpt",
            403,
            "/",
            br#"{"error":{"code":"unsupported_country_region_territory"}}"#,
            false,
        ),
        "region_error",
        "region_blocked",
        None,
    );
    check(
        page(
            "claude",
            "/",
            "<title>Claude</title><script>const msg='not available in your country'</script>",
        ),
        "public_page",
        "unknown",
        None,
    );
}

#[test]
fn platform_aliases_are_scoped_and_must_agree() {
    let disney = |state: &str| article("disneyplus", "Disney+", state);
    let state = r#"{"extensions":{"sdk":{"session":{"location":{"countryCode":"JP"},"inSupportedLocation":true}}}}"#;
    check(
        disney(state),
        "region_supported",
        "region_supported",
        Some(("JP", "supported_location")),
    );
    check(
        disney(&state.replace("true", "false")),
        "region_flag",
        "region_blocked",
        None,
    );
    check(
        disney(&state.replace("sdk", "ad")),
        "public_page",
        "unknown",
        None,
    );
    check(
        disney(
            r#"{"extensions":{"sdk":{"session":{"countryCode":"JP","inSupportedLocation":true}}}}"#,
        ),
        "region_supported",
        "region_supported",
        Some(("JP", "supported_location")),
    );
    check(
        disney(
            r#"{"inSupportedLocation":true,"countryCode":"GB","extensions":{"sdk":{"session":{"countryCode":"DE","inSupportedLocation":false}}}}"#,
        ),
        "public_page",
        "unknown",
        None,
    );
    check(
        article("hbo_max", "HBO Max", r#"{"countryCode":"MX"}"#),
        "market_detected",
        "market_visible",
        Some(("MX", "market")),
    );
    check(
        article(
            "hbo_max",
            "HBO Max",
            r#"{"countryCode":"MX","market":"CL"}"#,
        ),
        "public_page",
        "unknown",
        None,
    );
    let y = r#"<title>YouTube Premium</title><script>ytcfg.set({"INNERTUBE_CONTEXT_GL":"JP"});</script>"#;
    check(
        page("youtube_premium", "/premium", y),
        "premium_page",
        "unknown",
        Some(("JP", "page_gl")),
    );
    check(
        page(
            "youtube_premium",
            "/premium",
            &y.replace("{", r#"{"GL":"US","#),
        ),
        "public_page",
        "unknown",
        None,
    );
    for name in ["og:video", "og:video:url", "og:video:secure_url"] {
        check(
            page(
                "netflix",
                "/title/12",
                &format!("<meta property='{name}' content='https://www.netflix.com/watch/12'>"),
            ),
            "title_metadata",
            "catalog_visible",
            None,
        );
    }
}

#[test]
fn ai_assignments_are_complete_json_objects() {
    for (service, brand, variable) in [
        ("chatgpt", "ChatGPT", "__reactRouterContext"),
        ("gemini", "Google Gemini", "WIZ_global_data"),
    ] {
        let f = |rhs: &str| {
            page(
                service,
                "/",
                &format!("<title>{brand}</title><script>window.{variable} = {rhs};</script>"),
            )
        };
        check(f(r#"{"state":true}"#), "app_entry", "entry_verified", None);
        for invalid in [
            "{bad}",
            "{ }",
            r#"{"broken":}"#,
            r#"{"key":"value"}; bad(); {}"#,
        ] {
            check(f(invalid), "public_page", "unknown", None);
        }
    }
}
