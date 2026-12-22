import {content, domainName, published, readJson, validKey} from "./project-contract.js";

// Kept in sync with server/package.json by tests/project.mjs.
export const PANEL_VERSION = "0.1.0";
const TTL = 300_000;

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
  const res = await fetch(url, {...init, redirect:"error", signal:AbortSignal.timeout(4000)});
  if (!res.ok) throw Error("project unavailable");
  return readJson(res, 32768);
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

  async entries() {
    const feed = await fetchJson(this.origin + "/api/feed", {method:"GET"});
    if (!Array.isArray(feed?.entries) || feed.entries.length > 5) throw Error("invalid feed");
    return feed.entries.map(raw => {
      if (typeof raw?.revision !== "string" || !/^[a-f0-9-]{36}$/.test(raw.revision)) throw Error("invalid revision");
      return {...content(raw), revision:raw.revision, enabled:true};
    });
  }

  async read(refresh = false) {
    const base = {panel:PANEL_VERSION, entries:[], registration:"off"};
    if (!this.origin) return {...base, status:this.env.PROJECT_URL ? "invalid" : "off"};
    if (!this.pending && (refresh || !this.cache || Date.now() >= this.cache.expires)) {
      this.pending = Promise.all([this.register().catch(() => "failed"), this.entries().catch(() => null)])
        .then(([registration, entries]) => {
          const expires = Date.now() + (entries ? TTL : 30000);
          this.cache = {registration, entries,
            expires:Math.min(expires, ...(entries || []).map(i => i.end || expires))};
        }).finally(() => { this.pending = null; });
    }
    if (this.pending) await this.pending;
    const {registration, entries} = this.cache;
    const now = Date.now();
    return {...base, status:entries ? "ok" : "failed", registration, now,
      entries:published(entries || [], now)};
  }
}
