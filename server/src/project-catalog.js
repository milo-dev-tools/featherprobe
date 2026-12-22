// The console curates listings. Only local trust roots and release signatures
// determine manifests. Adapter selection and install policy stay in PluginStore.
import { displayFields, LEGACY_REPO, MEDIA, releasePage, verifiedRelease } from "./plugin-release.js";
import { genericManifest, isDigest } from "./plugin-contract.js";
import { readJson } from "./project-contract.js";

const TTL = 300_000;
const RETRY = 30_000;
const MAX_BYTES = 1024 * 1024;

async function verifyEntry(entry) {
  const media = entry.id === MEDIA;
  if (media ? (!entry.manifest || entry.descriptor_json !== null ||
      entry.descriptor_sha256 !== null || entry.descriptor_signature !== null)
    : (entry.manifest !== null || !isDigest(entry.descriptor_sha256))) throw Error("Invalid plugin envelope");

  // Verify the original descriptor string, both Linux artifacts and, for
  // Media, the exact fixed adapter fields before reading any display overrides.
  const release = await verifiedRelease(entry);
  if (entry.id !== release.id || entry.version !== release.version ||
      entry.standard_version !== release.standard_version ||
      (entry.release_url !== release.release_url && entry.release_url !== releasePage(release,LEGACY_REPO)) ||
      entry.descriptor_sha256 !== release.descriptor_sha256) throw Error("Plugin identity mismatch");

  const manifest = media ? release.manifest : genericManifest({
    ...JSON.parse(release.descriptor_json), descriptor_sha256:release.descriptor_sha256,
  });
  const display = {...displayFields(entry,release),release_url:release.release_url};
  return {manifest,display};
}

async function fetchCatalog(origin, previous) {
  const headers = {accept:"application/json"};
  if (previous) headers["if-none-match"] = previous.etag;
  const res = await fetch(origin + "/api/plugins", {
    method:"GET",headers,redirect:"manual",signal:AbortSignal.timeout(4000),
  });
  const etag = res.headers.get("etag");
  if (!res.redirected && res.status === 304 && previous && (etag === null || etag === previous.etag))
    return previous;
  if (res.redirected || res.status !== 200 || Number(res.headers.get("content-length")) > MAX_BYTES) {
    await res.body?.cancel();
    throw Error("Catalog unavailable");
  }
  const data = await readJson(res,MAX_BYTES);
  if (data?.schema_version !== 1 || !isDigest(data.revision) || etag !== '"' + data.revision + '"' ||
      !Array.isArray(data.plugins) || data.plugins.length > 200) throw Error("Invalid plugin catalog");

  // Keep the last known-good ETag and snapshot intact until every entry passes.
  const ids = new Set(), items = [];
  for (const entry of data.plugins) {
    if (typeof entry?.id !== "string" || ids.has(entry.id)) throw Error("Invalid or duplicate plugin id");
    ids.add(entry.id);
    items.push(await verifyEntry(entry));
  }
  items.sort((a,b) => Number(b.display.featured) - Number(a.display.featured) ||
    a.display.sort_order - b.display.sort_order ||
    (a.manifest.id < b.manifest.id ? -1 : a.manifest.id > b.manifest.id ? 1 : 0));
  return {etag,items};
}

export class ProjectCatalog {
  // One instance per validated PanelProject origin. Never share an ETag or
  // previous listing with a replacement instance after configuration changes.
  #origin;
  constructor(origin) { this.#origin = origin; }

  async read(refresh = false) {
    if (!this.#origin) return {status:"off",items:null};
    if (!this.loading && (refresh || !this.expires || Date.now() >= this.expires)) {
      this.loading = fetchCatalog(this.#origin,this.previous).then(next => {
        this.previous = next;
        this.status = "ok";
        this.expires = Date.now() + TTL;
      }).catch(() => {
        this.status = this.previous ? "stale" : "failed";
        this.expires = Date.now() + RETRY;
      }).finally(() => { this.loading = null; });
    }
    if (this.loading) await this.loading;
    // An empty verified snapshot withdraws all listings. Null alone allows
    // fallback to the panel's bundled catalog.
    return {status:this.status,items:this.previous?.items ?? null};
  }
}
