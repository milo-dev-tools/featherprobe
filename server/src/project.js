import {active, domainName, readJson, validKey} from "./project-contract.js";
import {downloadImage, imagePath, parseFeed, visibleFeed} from "./project-ads.js";

// Kept in sync with server/package.json by tests/project.mjs.
export const PANEL_VERSION = "0.1.0";
const REGISTRATION_TTL = 300_000;
const FEED_TTL = 60_000;
const RETRY_TTL = 30_000;

function projectOrigin(value) {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) return null;
    if (u.protocol === "https:" && domainName(u.hostname)) return u.origin;
    if (u.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(u.hostname) && u.port) return u.origin;
  } catch { /* invalid configuration */ }
  return null;
}

async function fetchJson(url, init) {
  // Older Workers compatibility dates support "manual" but not "error".
  // Select the redirect mode before sending anything, never replay a POST.
  let redirect = "manual";
  try { if (new Request(url, {redirect:"error"}).redirect === "error") redirect = "error"; } catch {}
  const res = await fetch(url, {...init, redirect, signal:AbortSignal.timeout(4000)});
  if (res.status !== 200 || res.redirected) {
    await res.body?.cancel();
    throw Error("project unavailable");
  }
  return readJson(res, 65536);
}

export class PanelProject {
  constructor({storage}, env) {
    this.storage = storage;
    this.env = env;
    this.origin = projectOrigin(env.PROJECT_URL);
  }

  async register() {
    const {PROJECT_DOMAIN, PROJECT_INSTALL_KEY} = this.env;
    if (!PROJECT_DOMAIN && !PROJECT_INSTALL_KEY) return "off";
    const domain = domainName(PROJECT_DOMAIN);
    if (!this.origin || !domain || !validKey(PROJECT_INSTALL_KEY)) return "invalid";
    // Only the configured canonical hostname is eligible. No request object,
    // panel credentials, CF metadata, node state or version is passed in.
    const receipt = this.origin + "/" + domain;
    if (await this.storage.get("project:registered") !== receipt) {
      const result = await fetchJson(this.origin + "/api/install", {
        method:"POST", body:JSON.stringify({domain}),
        headers:{"content-type":"application/json", authorization:"Bearer " + PROJECT_INSTALL_KEY},
      });
      if (result?.ok !== true) throw Error("registration failed");
      await this.storage.put("project:registered", receipt);
    }
    return "registered";
  }

  async entries(refresh = false) {
    if (!this.loading && (refresh || !this.cache || this.cache.expires <= Date.now())) {
      this.loading = fetchJson(this.origin + "/api/feed", {method:"GET"})
        .then(parseFeed).catch(() => null)
        .then(entries => {
          const now = Date.now();
          const changes = (entries || []).flatMap(e => [e.start, e.end]).filter(t => t > now);
          this.cache = {entries, expires:Math.min(now + (entries ? FEED_TTL : RETRY_TTL), ...changes)};
        }).finally(() => { this.loading = null; });
    }
    if (this.loading) await this.loading;
    return this.cache.entries;
  }

  async read(refresh = false) {
    const base = {panel:PANEL_VERSION, entries:[], registration:"off"};
    if (!this.origin) return {...base, status:this.env.PROJECT_URL ? "invalid" : "off"};
    // Only the signed-in project check may opt in to domain registration.
    if (!this.pending && (!this.registration || Date.now() >= this.registration.expires ||
        (refresh && this.registration.value === "failed"))) {
      this.pending = this.register().catch(() => "failed").then(value => {
        this.registration = {value, expires:Date.now() + REGISTRATION_TTL};
      }).finally(() => { this.pending = null; });
    }
    const [entries] = await Promise.all([this.entries(refresh), this.pending]);
    const now = Date.now();
    // A tab reading a shared snapshot should check again when that snapshot
    // expires, not start another full polling interval from the time of read.
    return {...base, status:entries ? "ok" : "failed", registration:this.registration.value, now,
      refreshAfterMs:Math.max(0, this.cache.expires - now),
      entries:visibleFeed(entries || [], now)};
  }

  async image(revision) {
    const headers = {"cache-control":"private, no-store", "x-content-type-options":"nosniff",
      "cross-origin-resource-policy":"same-origin"};
    const missing = () => new Response(null, {status:404, headers});
    const path = imagePath(revision);
    if (!path || !this.origin) return missing();
    const current = () => this.cache?.entries?.some(item => item.kind === "ad" &&
      item.image === path && item.revision === revision && active(item, Date.now()));
    try {
      // The Hub can wake with no in-memory cache. Fetch only the public feed.
      await this.entries();
      if (!current()) return missing();
      const image = await downloadImage(this.origin, revision);
      // A concurrent refresh, withdrawal or deadline can invalidate this request.
      if (!image || !current()) return missing();
      return new Response(image, {headers:{...headers,"content-type":"image/jpeg"}});
    } catch { return missing(); }
  }
}
