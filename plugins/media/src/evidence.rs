//! Only read service-specific page state. Never deserialize a whole page into
//! a JSON tree or treat strings in ad data or translations as region evidence.
use base64::prelude::*;
use serde::Deserialize;

pub fn country(raw: &str) -> Option<String> {
    // Assigned ISO 3166-1 alpha-2 codes. A language, placeholder or CDN code
    // in a country field cannot establish a market.
    const ISO: &str = "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ \
        BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ \
        CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ \
        EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY \
        HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ \
        LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ \
        NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW \
        SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ \
        TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW";
    if raw.len() != 2 || !raw.is_ascii() {
        return None;
    }
    let code = raw.to_ascii_uppercase();
    ISO.split_ascii_whitespace()
        .any(|c| c == code)
        .then_some(code)
}

#[derive(Default)]
pub struct Evidence {
    pub region: Option<String>,
    pub supported: Option<bool>,
    pub conflict: bool,
    pub offer: bool,
    pub premium_metadata: bool,
    pub app: bool,
}

impl Evidence {
    pub fn locale(&mut self, tag: &str) {
        let mut pieces = tag.split(['-', '_']);
        let language = pieces.next().unwrap_or("");
        if language.len() != 2 || !language.bytes().all(|b| b.is_ascii_alphabetic()) {
            return;
        }
        let mut suffix = pieces.next().unwrap_or("");
        if suffix.len() == 4 && suffix.bytes().all(|b| b.is_ascii_alphabetic()) {
            suffix = pieces.next().unwrap_or("");
        }
        if pieces.next().is_none() {
            self.observe(Some(suffix), None);
        }
    }

    // Keep the flag and market tied to the same object. In particular, one
    // script's country must not turn another script's bare true into support.
    fn observe(&mut self, raw: Option<&str>, supported: Option<bool>) {
        let code = raw.and_then(country);
        let supported = supported.filter(|&yes| !yes || code.is_some());
        if self.region.is_some() && code.is_some() && self.region != code
            || self.supported.is_some() && supported.is_some() && self.supported != supported
        {
            self.conflict = true;
        }
        if code.is_some() {
            self.region = code;
        }
        if supported.is_some() {
            self.supported = supported;
        }
    }

    fn session(&mut self, code: Option<&str>, location: Option<Location>, supported: Option<bool>) {
        if let Some(flag) = supported {
            self.observe(code, Some(flag));
            if let Some(location) = location {
                self.observe(location.code, Some(flag));
            }
        }
    }

    pub fn script(&mut self, service: &str, id: &str, mime: &str, body: &str) {
        let content = body.trim().trim_end_matches(';').trim_end();
        if service == "spotify" {
            if id == "appServerConfig"
                && mime.eq_ignore_ascii_case("text/plain")
                && content.len() <= 128 * 1024
            {
                if let Ok(decoded) = BASE64_STANDARD.decode(content) {
                    if let Ok(config) = serde_json::from_slice::<Market>(&decoded) {
                        self.observe(config.market, None);
                    }
                }
            }
            return;
        }
        let json = mime.eq_ignore_ascii_case("application/json");
        let js = mime.is_empty()
            || mime.eq_ignore_ascii_case("text/javascript")
            || mime.eq_ignore_ascii_case("application/javascript")
            || mime.eq_ignore_ascii_case("module");
        if !json && !js {
            return;
        }
        match service {
            "chatgpt" if js => self.app |= app_state(content, "window.__reactRouterContext"),
            "claude" if json && id == "__NEXT_DATA__" => {
                #[derive(Deserialize)]
                struct Next<'a> {
                    page: &'a str,
                    #[serde(rename = "buildId")]
                    build_id: &'a str,
                }
                self.app |= serde_json::from_str::<Next>(content)
                    .is_ok_and(|n| n.page.starts_with('/') && !n.build_id.is_empty());
            }
            "gemini" if js => self.app |= app_state(content, "window.WIZ_global_data"),
            "netflix" => {
                let content = content
                    .strip_prefix("window.netflix = window.netflix || {};")
                    .unwrap_or(content)
                    .trim_start();
                let context = assignment(content, "window.netflix.reactContext")
                    .or_else(|| assignment(content, "netflix.reactContext"));
                let state = context.unwrap_or(content);
                // Netflix uses JS hex escapes in this specific assignment.
                // Normalize to JSON escapes without evaluating any script.
                let normalized;
                let state = if js
                    && context.is_some()
                    && state.len() <= 512 * 1024
                    && state.contains(r"\x")
                {
                    normalized = state.replace(r"\x", r"\u00");
                    &normalized
                } else {
                    state
                };
                if let Ok(n) = serde_json::from_str::<Netflix>(state) {
                    let models = n.models.unwrap_or_default();
                    let geo = models
                        .geo
                        .and_then(|g| g.data)
                        .and_then(|d| d.request_country);
                    for request in [n.request_country, models.request_country, geo]
                        .into_iter()
                        .flatten()
                    {
                        self.observe(request.id, None);
                        self.observe(request.data.map(|d| d.id), None);
                    }
                }
            }
            "youtube_premium" => {
                if js {
                    if let Some(config) = youtube_bootstrap(content) {
                        self.observe(config.gl, None);
                        self.observe(config.context_gl, None);
                        return;
                    }
                }
                let initial = assignment(content, "var ytInitialData");
                let state = content
                    .strip_prefix("ytcfg.set(")
                    .and_then(|v| v.strip_suffix(')'))
                    .or(initial)
                    .unwrap_or(content);
                if let Ok(y) = serde_json::from_str::<Youtube>(state) {
                    self.observe(y.gl, None);
                    self.observe(y.context_gl, None);
                    if js && initial.is_some() {
                        self.premium_metadata |=
                            y.microformat.and_then(|m| m.renderer).is_some_and(|m| {
                                m.site == Some("YouTube")
                                    && m.title == Some("YouTube Premium")
                                    && m.url == Some("https://www.youtube.com/premium")
                            });
                    }
                    self.offer |= y
                        .purchase
                        .and_then(|p| p.button_renderer)
                        .is_some_and(|r| r.text.is_some() || r.endpoint.is_some());
                }
            }
            "tiktok" => {
                if let Ok(t) = serde_json::from_str::<TikTok>(content) {
                    for app in [t.context, t.scope.and_then(|s| s.context)]
                        .into_iter()
                        .flatten()
                    {
                        self.observe(Some(app.region), None);
                    }
                }
            }
            "disneyplus" | "hbo_max" | "prime_video" => {
                let state = assignment(content, "window.__INITIAL_STATE__").unwrap_or(content);
                match service {
                    "disneyplus" => {
                        if let Ok(d) = serde_json::from_str::<Disney>(state) {
                            self.session(d.code, d.location, d.supported);
                            if let Some(session) =
                                d.extensions.and_then(|e| e.sdk).and_then(|s| s.session)
                            {
                                self.session(session.code, session.location, session.supported);
                            }
                        }
                    }
                    "hbo_max" => {
                        if let Ok(h) = serde_json::from_str::<Hbo>(state) {
                            self.observe(h.market, None);
                            self.observe(h.code, None);
                        }
                    }
                    _ => {
                        if let Ok(p) = serde_json::from_str::<Prime>(state) {
                            self.observe(p.territory, p.restricted.map(|v| !v));
                        }
                        if json && id == "dv-web-global-store-data" {
                            if let Ok(store) = serde_json::from_str::<PrimeStore>(content) {
                                let context = store.context;
                                self.observe(context.territory, context.restricted.map(|v| !v));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

// Consume exactly the first config object in the known bootstrap. Never
// search arbitrary JS strings, translations or subsequent calls for a GL.
fn youtube_bootstrap(text: &str) -> Option<Youtube<'_>> {
    let input = text
        .strip_prefix("(function ytBootstrapConfig() {window.ytplayer={};")?
        .trim_start()
        .strip_prefix("ytcfg.set(")?
        .trim_start();
    let mut stream = serde_json::Deserializer::from_str(input).into_iter::<Youtube>();
    let config = stream.next()?.ok()?;
    input[stream.byte_offset()..]
        .trim_start()
        .starts_with(");")
        .then_some(config)
}

// No evaluation of JavaScript. Only a whole assignment to a known variable.
fn assignment<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    let rhs = text
        .strip_prefix(name)?
        .trim_start()
        .strip_prefix('=')?
        .trim_start();
    (rhs.starts_with('{') && rhs.ends_with('}') && rhs.len() > 2).then_some(rhs)
}

fn app_state(content: &str, name: &str) -> bool {
    assignment(content, name).is_some_and(|s| {
        s[1..].trim_start().starts_with('"')
            && serde_json::from_str::<serde::de::IgnoredAny>(s).is_ok()
    })
}

#[derive(Deserialize)]
struct Market<'a> {
    market: Option<&'a str>,
}
#[derive(Deserialize)]
struct Hbo<'a> {
    market: Option<&'a str>,
    #[serde(rename = "countryCode")]
    code: Option<&'a str>,
}

#[derive(Deserialize)]
struct Location<'a> {
    #[serde(rename = "countryCode")]
    code: Option<&'a str>,
}

#[derive(Deserialize)]
struct Session<'a> {
    #[serde(rename = "countryCode")]
    code: Option<&'a str>,
    #[serde(rename = "inSupportedLocation")]
    supported: Option<bool>,
    #[serde(borrow)]
    location: Option<Location<'a>>,
}

#[derive(Deserialize)]
struct Sdk<'a> {
    #[serde(borrow)]
    session: Option<Session<'a>>,
}

#[derive(Deserialize)]
struct Extensions<'a> {
    #[serde(borrow)]
    sdk: Option<Sdk<'a>>,
}

#[derive(Deserialize)]
struct Disney<'a> {
    #[serde(rename = "countryCode")]
    code: Option<&'a str>,
    #[serde(rename = "inSupportedLocation")]
    supported: Option<bool>,
    #[serde(borrow)]
    location: Option<Location<'a>>,
    #[serde(borrow)]
    extensions: Option<Extensions<'a>>,
}
#[derive(Deserialize)]
struct PrimeStore<'a> {
    #[serde(borrow, rename = "RequestContext")]
    context: Prime<'a>,
}
#[derive(Deserialize)]
struct Prime<'a> {
    #[serde(rename = "currentTerritory")]
    territory: Option<&'a str>,
    #[serde(rename = "isServiceRestricted")]
    restricted: Option<bool>,
}
#[derive(Deserialize)]
struct CountryId<'a> {
    id: &'a str,
}
#[derive(Deserialize)]
struct Request<'a> {
    id: Option<&'a str>,
    #[serde(borrow)]
    data: Option<CountryId<'a>>,
}
#[derive(Deserialize)]
struct GeoData<'a> {
    #[serde(borrow, rename = "requestCountry")]
    request_country: Option<Request<'a>>,
}
#[derive(Deserialize)]
struct Geo<'a> {
    #[serde(borrow)]
    data: Option<GeoData<'a>>,
}
#[derive(Default, Deserialize)]
struct Models<'a> {
    #[serde(borrow, rename = "requestCountry")]
    request_country: Option<Request<'a>>,
    #[serde(borrow)]
    geo: Option<Geo<'a>>,
}
#[derive(Deserialize)]
struct Netflix<'a> {
    #[serde(borrow, rename = "requestCountry")]
    request_country: Option<Request<'a>>,
    #[serde(borrow)]
    models: Option<Models<'a>>,
}
#[derive(Deserialize)]
struct AppContext<'a> {
    region: &'a str,
}
#[derive(Deserialize)]
struct Scope<'a> {
    #[serde(borrow, rename = "webapp.app-context")]
    context: Option<AppContext<'a>>,
}
#[derive(Deserialize)]
struct TikTok<'a> {
    #[serde(borrow, rename = "webapp.app-context")]
    context: Option<AppContext<'a>>,
    #[serde(borrow, rename = "__DEFAULT_SCOPE__")]
    scope: Option<Scope<'a>>,
}
#[derive(Deserialize)]
struct Purchase {
    #[serde(rename = "buttonRenderer")]
    button_renderer: Option<Renderer>,
}
#[derive(Deserialize)]
struct Renderer {
    text: Option<serde::de::IgnoredAny>,
    #[serde(rename = "navigationEndpoint")]
    endpoint: Option<serde::de::IgnoredAny>,
}
#[derive(Deserialize)]
struct Microformat<'a> {
    #[serde(borrow, rename = "microformatDataRenderer")]
    renderer: Option<PremiumPage<'a>>,
}
#[derive(Deserialize)]
struct PremiumPage<'a> {
    #[serde(rename = "siteName")]
    site: Option<&'a str>,
    #[serde(rename = "urlCanonical")]
    url: Option<&'a str>,
    title: Option<&'a str>,
}
#[derive(Deserialize)]
struct Youtube<'a> {
    #[serde(borrow)]
    microformat: Option<Microformat<'a>>,
    #[serde(rename = "GL")]
    gl: Option<&'a str>,
    #[serde(rename = "INNERTUBE_CONTEXT_GL")]
    context_gl: Option<&'a str>,
    #[serde(rename = "premiumPurchaseButton")]
    purchase: Option<Purchase>,
}
