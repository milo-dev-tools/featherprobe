// The console curates listings. Only local trust roots and release signatures
// determine manifests. Adapter selection and install policy stay in PluginStore.
import { displayFields, ICON_LIMIT, MEDIA, pluginIconResponse, releasePage, sha256, verifiedRelease } from "./plugin-release.js";
import { genericManifest, isDigest } from "./plugin-contract.js";
import { readJson } from "./project-contract.js";
import { PROJECT_ORIGIN } from "./project.js";

const TTL = 300_000;
const RETRY = 30_000;
const MAX_BYTES = 1024 * 1024;
class LegacyCatalog extends Error {}

// A copy, an Agent hello or an unsigned display override cannot enroll a
// runtime adapter. Only the objects produced by verifiedRelease have proofs.
const proofs = new WeakMap();
export const descriptorProof = manifest => proofs.get(manifest);

function genericEntry({descriptor_json,descriptor_signature,descriptor_sha256,community,community_json,community_signature,icon_sha256,icon_signature}) {
  const manifest = genericManifest({...JSON.parse(descriptor_json),descriptor_sha256});
  proofs.set(manifest,{descriptor_json,descriptor_signature,
    ...(community && {community_json,community_signature,author_id:community.author_id}),
    ...(icon_sha256 && {icon_sha256,icon_signature})});
  return manifest;
}

// Rebuild from the original signed bytes after DO hibernation. No network,
// panel session or trust in an older Worker's validation is needed.
export async function restoreDescriptor(proof) {
  return genericEntry(await verifiedRelease(proof));
}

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
      entry.release_url !== release.release_url ||
      entry.descriptor_sha256 !== release.descriptor_sha256) throw Error("Plugin identity mismatch");

  const manifest = media ? release.manifest : genericEntry(release);
  const display = {...displayFields(entry,release),release_url:release.release_url};
  if (release.community) display.community = release.community;
  if (release.icon_sha256) display.icon_sha256 = release.icon_sha256;
  return {manifest,display};
}

async function fetchCatalog(previous) {
  // Catalog 4 opts into RegionSpeed 0.2.0. Older panels reject a whole
  // snapshot if it contains the new descriptor.
  const headers = {accept:"application/json","x-featherprobe-catalog":"4"};
  if (previous) headers["if-none-match"] = previous.etag;
  const res = await fetch(PROJECT_ORIGIN + "/api/plugins", {
    method:"GET",headers,redirect:"manual",signal:AbortSignal.timeout(4000),
  });
  // An edge compressing JSON may downgrade the strong validator to W/"…".
  // Match the same revision and independently hash the decoded plugin list.
  const etag = res.headers.get("etag")?.replace(/^W\//,"") ?? null;
  if (!res.redirected && res.status === 304 && previous && (etag === null || etag === previous.etag))
    return previous;
  if (res.redirected || res.status !== 200 || Number(res.headers.get("content-length")) > MAX_BYTES) {
    await res.body?.cancel();
    throw Error("Catalog unavailable");
  }
  const data = await readJson(res,MAX_BYTES);
  if (data?.schema_version !== 1 || !isDigest(data.revision) || etag !== '"' + data.revision + '"' ||
      !Array.isArray(data.plugins) || data.plugins.length > 200 ||
      await sha256(JSON.stringify(data.plugins)) !== data.revision) throw Error("Invalid plugin catalog");

  // Keep the last known-good ETag and snapshot intact until every entry passes.
  // The original product used different signed IDs. Never turn an incompatible
  // catalog into an empty success, which would withdraw every local listing.
  if (data.plugins.some(p => typeof p?.id === "string" && p.id.startsWith("nodepulse-")))
    throw new LegacyCatalog();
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
  // Each Hub owns its verified snapshot and ETag.
  constructor(accept) {
    this.accept = accept;
  }

  async icon(digest, store) {
    const missing = () => new Response(null,{status:404,headers:{"cache-control":"no-store"}});
    if (!isDigest(digest)) return missing();
    // Only a verified community release can authorize a content hash. No
    // browser cookies, report tokens or node details are sent to the console.
    await store.ready();
    const known = [...store.registry.values(),...store.previous.values(),...(this.previous?.items ?? []).map(i=>i.manifest)];
    if (!known.some(m => descriptorProof(m)?.icon_sha256 === digest)) return missing();
    try {
      const res = await fetch(PROJECT_ORIGIN+"/api/plugin-icons/"+digest+".svg",{
        redirect:"manual",signal:AbortSignal.timeout(4000),
      });
      if (res.status !== 200 || !res.body || res.redirected || Number(res.headers.get("content-length")) > ICON_LIMIT ||
          res.headers.get("content-type")?.split(";")[0] !== "image/svg+xml") {
        await res.body?.cancel();
        return missing();
      }
      const decoder = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
      let svg = "", bytes = 0;
      for await (const chunk of res.body) {
        if ((bytes += chunk.byteLength) > ICON_LIMIT) return missing();
        svg += decoder.decode(chunk,{stream:true});
      }
      return await pluginIconResponse(svg+decoder.decode(),digest);
    } catch { return missing(); }
  }

  async read(refresh = false) {
    if (!this.loading && (refresh || !this.expires || Date.now() >= this.expires)) {
      this.loading = fetchCatalog(this.previous).then(next => {
        if (this.previous !== next) this.accept?.(next.items);
        this.previous = next;
        this.status = "ok";
        this.legacy = false;
        this.expires = Date.now() + TTL;
      }).catch(error => {
        this.status = this.previous ? "stale" : "failed";
        this.legacy = error instanceof LegacyCatalog;
        this.expires = Date.now() + RETRY;
      }).finally(() => { this.loading = null; });
    }
    if (this.loading) await this.loading;
    // An empty verified snapshot withdraws all listings. Null alone allows
    // fallback to the panel's bundled catalog.
    return {status:this.status,items:this.previous?.items ?? null,
      ...(this.legacy ? {reason:"legacy_catalog"} : {})};
  }
}
