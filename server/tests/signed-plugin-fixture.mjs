// Test/preview process only. Exercise the same upgrade, descriptor and sharing
// code as a signed release without contacting a registry or serving an artifact.
import assert from "node:assert/strict";
import {createHash,generateKeyPairSync,sign} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {PluginStore,agentAtLeast} from "../src/plugins.js";
import {KEYS} from "../src/plugin-release.js";
import {restoreDescriptor} from "../src/project-catalog.js";

const {privateKey,publicKey} = generateKeyPairSync("ed25519");
const signature = text => sign(null,Buffer.from(text),privateKey).toString("hex");
KEYS.generic = Buffer.from(publicKey.export({format:"jwk"}).x,"base64url").toString("hex");

export function signedDraft(draft) {
  const doc = structuredClone(draft);
  const m = doc.manifest;
  m.artifacts = {};
  for (const platform of ["linux-x86_64","linux-aarch64"]) {
    const bytes = Buffer.byteLength(platform);
    const sha256 = createHash("sha256").update(platform).digest("hex");
    const message = ["featherprobe-release-v1",m.id,m.version,m.schema_version,platform,bytes,sha256,""].join("\n");
    m.artifacts[platform] = {bytes,sha256,signature:signature(message)};
  }
  const descriptor_json = JSON.stringify(doc)+"\n";
  return {descriptor_json,
    descriptor_signature:signature("featherprobe-plugin-v1.1\n"+descriptor_json)};
}
export const testManifest = draft => restoreDescriptor(signedDraft(draft));

export function installDraft(t,manifest) {
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const hub = {
    ctx:{storage:{transactionSync:fn=>fn()}},
    sql:{exec(query,...args) {
      if (/^\s*CREATE/.test(query)) return db.exec(query);
      const stmt = db.prepare(query);
      return /^SELECT/.test(query) ? {toArray:()=>stmt.all(...args)} : stmt.run(...args);
    }},
  };
  hub.startingEntries = beforePublication(hub,manifest);
  const old = hub.startingEntries.get(manifest.id);
  const store = new PluginStore(hub,hub.startingEntries);
  store.accept([{manifest}]);
  assert.equal(store.registry.get(manifest.id),manifest);
  return {store,old,hub};
}

export function beforePublication(hub,manifest) {
  // Simulate the catalog before publication. Preserve actual prior release
  // identities, never present a test signature as a replacement for the same
  // version. Hibernation tests must restart from this same initial catalog.
  const bundled = new PluginStore(hub);
  const old = [...bundled.previous.values(),...bundled.registry.values()]
    .filter(p=>p.id===manifest.id && !agentAtLeast(p.version,manifest.version))
    .reduce((best,p)=>!best || agentAtLeast(p.version,best.version) ? p : best,undefined);
  const entries = new Map(bundled.registry);
  if (old) entries.set(old.id,old);
  else entries.delete(manifest.id);
  return entries;
}
