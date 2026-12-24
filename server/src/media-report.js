// Media 0.2 keeps the v1 envelope. An installed release, never the row itself,
// selects this stricter profile. Only reviewed enum values are publishable.
export const mediaEvidenceVersion = version => ["0.2.0","0.2.1"].includes(version);
export const mediaColumns = ["service","ip_version","status","reason","region_hint","region_source","http_status","elapsed_ms","truncated"];
export const evidenceColumns = [...mediaColumns,"access","dns_evidence"];
export const legacyReasons = new Set([
  "title_metadata","premium_page","login_page","public_page","no_address","timeout","tls_error",
  "connection_failed","challenge","redirect","body_read_failed","region_redirect","rate_limited",
  "server_error","http_451","region_error","disney_error_73","region_title","access_denied",
  "authentication_required","http_error","empty_response","unrecognized_page","unknown_service",
]);
export const mediaReasons = new Set([...legacyReasons,"originals_only","premium_offer","market_detected",
  "region_supported","app_entry","region_flag"]);
const ai = ["chatgpt","gemini","claude"];
// Match the assigned country codes accepted by the Media probe.
const countries = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS
BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE
EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM
HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC
LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA
NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO
TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/));
const sources = {
  netflix:["request_country"],disneyplus:["supported_location","page_locale"],
  youtube_premium:["page_gl"],prime_video:["current_territory"],hbo_max:["market","page_locale"],
  spotify:["app_market"],tiktok:["app_context"],
};

function validPage(r) {
  const {service,reason,region_source:source,access} = r;
  if (r.http_status !== 200 || r.truncated) return false;
  if (source !== null && !sources[service]?.includes(source)) return false;
  switch (reason) {
    case "login_page": return access==="unknown" && source===null;
    case "public_page": return access==="unknown" && (source===null || ["page_locale","page_gl","request_country"].includes(source));
    case "premium_page": return service==="youtube_premium" && access==="unknown";
    case "premium_offer": return service==="youtube_premium" && access==="offer_visible";
    case "title_metadata": return service==="netflix" && access==="catalog_visible";
    case "originals_only": return service==="netflix" && access==="originals_only";
    case "region_supported": return access==="region_supported" &&
      (source==="supported_location" || source==="current_territory");
    case "market_detected": return access==="market_visible" &&
      ["market","app_context","app_market","current_territory"].includes(source);
    case "app_entry": return ai.includes(service) && access==="entry_verified";
    default: return false;
  }
}

export function validMediaEvidence(r) {
  const {http_status:code,status,service,reason,access,region_hint:hint,region_source:source} = r;
  if (!["consistent","different","non_public","unknown"].includes(r.dns_evidence) ||
      !mediaReasons.has(reason) || (hint===null)!==(source===null) ||
      (hint!==null && !countries.has(hint))) return false;
  if (r.dns_evidence==="non_public" && (status!=="network_error" || reason!=="no_address" || code!==null)) return false;
  if (status==="reachable") return validPage(r);
  if (source!==null) return false;
  if (status==="network_error") return access==="unknown" && !r.truncated &&
    ["timeout","no_address","tls_error","connection_failed","body_read_failed"].includes(reason) &&
    (reason!=="body_read_failed" || code!==null);
  if (code===null) return false;
  if (status==="restricted") {
    if (reason==="http_451") return code===451 && access==="unknown";
    if (access!=="region_blocked" || r.truncated) return false;
    if (reason==="region_redirect") return ai.includes(service) && code>=300 && code<400;
    if (![200,400,401,403].includes(code)) return false;
    return reason==="region_title" || reason==="region_error" ||
      (reason==="disney_error_73" && service==="disneyplus") ||
      (reason==="region_flag" && ["disneyplus","prime_video","youtube_premium"].includes(service));
  }
  if (status!=="unknown" || access!=="unknown") return false;
  switch (reason) {
    case "challenge": return true;
    case "rate_limited": return code===429;
    case "server_error": return code>=500;
    case "redirect": return code>=300 && code<400;
    case "access_denied": return code===403;
    case "authentication_required": return code===401;
    case "http_error": return (code<300 && code!==200 || code>=400 && code<500) && ![401,403,429,451].includes(code);
    case "empty_response": return code===200;
    case "unrecognized_page": return code>=200 && code<300;
    default: return false;
  }
}
