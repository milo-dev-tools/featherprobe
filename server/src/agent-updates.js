import {AGENT_REPO, verifyAgentManifest} from "./agent-manifest.js";
import {version, compareVersions, readJson} from "./project-contract.js";
import {bundledAgent, buildAgentRelease} from "./releases.js";

const setting = "agent_updates_v1";
const interval = 6 * 60 * 60 * 1000;
const tagPrefix = "featherprobe-agent-v";
const tags = "https://api.github.com/repos/" + AGENT_REPO + "/releases?per_page=20";
const cdns = new Set(["release-assets.githubusercontent.com", "objects.githubusercontent.com"]);
const download = "https://github.com/" + AGENT_REPO + "/releases/download/";
const binaries = [
  ["install.sh","installer_sha256"],
  ["featherprobe-agent-x86_64","x86_64_sha256"],
  ["featherprobe-agent-aarch64","aarch64_sha256"],
];

class Unverified extends Error {}
function requireValid(condition) {
  if (!condition) throw new Unverified();
}

async function request(url, signal) {
  const response = await fetch(url, {redirect:"manual", signal,
    headers:{"User-Agent":"FeatherProbe-Panel", Accept:"application/json"}});
  if (response.status === 429 || response.status === 403 || response.status >= 500)
    throw Error("GitHub unavailable");
  return response;
}

// The latest release may be a plugin. Never consume links or commands from
// the release description, an asset URL in the API response, or the panel feed.
async function candidate(signal) {
  let best;
  for (let page = 1; page <= 3; page++) {
    const response = await request(tags + (page === 1 ? "" : "&page=" + page), signal);
    if (response.status !== 200) throw Error("GitHub unavailable");
    const list = await readJson(response, 1024 * 1024);
    requireValid(Array.isArray(list) && list.length <= 20);
    for (const release of list) {
      if (release?.draft !== false || release.prerelease !== false ||
          typeof release.tag_name !== "string" || !release.tag_name.startsWith(tagPrefix)) continue;
      const v = release.tag_name.slice(tagPrefix.length);
      if (version(v) && (!best || compareVersions(v, best.version) > 0))
        best = {version:v, assets:release.assets};
    }
    if (list.length < 20) break;
  }
  if (best) return best;
  throw new Unverified();
}

async function manifestFor(release, signal) {
  requireValid(Array.isArray(release.assets));
  function asset(name, limit) {
    const matches = release.assets.filter(item => item?.name === name);
    const [item] = matches;
    requireValid(matches.length === 1 && item.state === "uploaded" &&
      Number.isSafeInteger(item.size) && item.size > 0 && item.size <= limit);
    return item;
  }
  asset("agent-release.json", 2048);
  let response = await request(download + tagPrefix + release.version + "/agent-release.json", signal);
  if ([301,302,303,307,308].includes(response.status)) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    let url;
    try { url = new URL(location); } catch { throw new Unverified(); }
    requireValid(url.protocol === "https:" && cdns.has(url.hostname) &&
      !url.username && !url.password && !url.port);
    response = await request(url.href, signal);
  }
  requireValid(response.status === 200);
  let manifest, verified;
  try {
    manifest = await readJson(response, 2048);
    verified = await verifyAgentManifest(manifest);
  } catch { throw new Unverified(); }
  requireValid(verified.version === release.version);
  for (const [name, key] of binaries) {
    const file = asset(name, name === "install.sh" ? 262144 : 4 * 1024 * 1024);
    requireValid(file.digest === "sha256:" + verified[key]);
  }
  return {manifest, verified};
}

function canReplace(current, next) {
  const cmp = compareVersions(next.version, current.version);
  return cmp > 0 || (cmp === 0 && binaries.every(([,key]) => next[key] === current[key]));
}

export class AgentUpdates {
  constructor(hub) {
    this.hub = hub;
    this.pin = bundledAgent;
    this.status = "pending";
    this.enabled = hub.env.AGENT_UPDATES !== "off";
  }
  ready() {
    return this.loading ??= this.restore();
  }
  async restore() {
    const state = this.hub.getSetting(setting, null);
    if (!state) return;
    this.automatic = this.enabled && state.automatic === true;
    if (Number.isSafeInteger(state.manual_at) && state.manual_at <= Date.now()) this.lastManual = state.manual_at;
    if (Number.isSafeInteger(state.checked_at) && state.checked_at <= Date.now() &&
        ["ok","failed","unverified"].includes(state.status)) {
      this.checked = state.checked_at;
      this.status = state.status;
      this.latest = version(state.latest_version) ? state.latest_version : null;
    }
    // Persist only the signed record. Rebuild all shell commands after wake-up.
    if (state.manifest) {
      try {
        const pin = await verifyAgentManifest(state.manifest);
        requireValid(canReplace(this.pin, pin));
        this.pin = pin;
        this.manifest = state.manifest;
      } catch {
        this.status = "unverified";
        this.checked = null;
      }
    } else if (this.status === "ok") {
      this.status = "unverified";
      this.checked = null;
    }
  }
  view() {
    return {...buildAgentRelease(this.pin), source:this.manifest ? "github" : "bundled",
      status:!this.enabled && !this.checked ? "off" : this.status,
      checked_at:this.checked ?? null, latest_version:this.latest ?? null,
      next_check_at:this.automatic && this.checked ? this.checked + interval : null};
  }

  // Start only on authenticated HTTPS access. Use the Hub's shared earliest
  // deadline, including when an unrelated earlier alarm consumed the wake-up.
  async schedule(start = false) {
    if (!this.enabled) return;
    await this.ready();
    if (start && !this.automatic) {
      this.automatic = true;
      if (this.checked && Date.now() < this.checked + interval) this.save();
    }
    if (!this.automatic) return;
    if (!this.checked || Date.now() >= this.checked + interval) await this.check();
    else if (!start || !this.armed) await this.arm();
  }
  async arm() {
    if (!this.automatic || !this.checked) return;
    await this.hub.wakeBy(this.checked + interval);
    this.armed = true;
  }
  save() {
    this.hub.setSetting(setting, {automatic:!!this.automatic, manifest:this.manifest,
      status:this.status, latest_version:this.latest, checked_at:this.checked, manual_at:this.lastManual});
  }
  async manual(https) {
    await this.ready();
    if (https && this.enabled && !this.automatic) {
      this.automatic = true;
      if (this.checked) {
        this.save();
        await this.arm();
      }
    }
    return this.check(true);
  }
  async check(manual = false) {
    await this.ready();
    if (this.inflight) return this.inflight;
    if (manual && this.lastManual && Date.now() - this.lastManual < 30_000) return this.view();
    if (manual) this.lastManual = Date.now();
    this.inflight = this.refresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }
  async refresh() {
    let latest = null;
    try {
      const signal = AbortSignal.timeout(12_000);
      const release = await candidate(signal);
      latest = release.version;
      requireValid(compareVersions(release.version, this.pin.version) >= 0);
      const {manifest, verified} = await manifestFor(release, signal);
      requireValid(canReplace(this.pin, verified));
      this.pin = verified;
      this.manifest = manifest;
      this.status = "ok";
    } catch (err) {
      this.status = err instanceof Unverified ? "unverified" : "failed";
    }
    this.checked = Date.now();
    this.latest = latest;
    this.save();
    const agent_release = this.view();
    this.hub.broadcastToBrowsers({type:"agent_release", agent_release});
    await this.arm();
    return agent_release;
  }
}
