// node --test tests/panel-catalog.mjs. All requests intercepted in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import sample from "../../docs/project-plugins.example.json" with {type:"json"};
import { snapshot } from "./feed-fixture.mjs";
import { readFileSync } from "node:fs";
import { KEYS, initialReleases, verifiedRelease, sha256 } from "../src/plugin-release.js";
import { genericManifest } from "../src/plugin-contract.js";
import { ProjectCatalog } from "../src/project-catalog.js";

const origin = "https://console.featherprobe.com";
const media = sample.plugins.find(p => p.id === "featherprobe-media");
const load = sample.plugins.find(p => p.id === "featherprobe-load");
const tag = value => '"' + value.revision + '"';
const reply = (value=sample,etag=tag(value)) => Response.json(value,{headers:{etag}});
const unchanged = etag => new Response(null,{status:304,headers:etag ? {etag} : {}});

test("documented catalog exactly matches the four verified bootstrap releases and local trust roots",async()=>{
  const plugins = (await initialReleases()).sort((a,b)=>a.id.localeCompare(b.id));
  const read = relative => readFileSync(new URL(relative,import.meta.url),"utf8").trim();
  assert.equal(read("../../plugins/generic-release-key.hex"),KEYS.generic);
  assert.equal(read("../../plugins/media/release-key.hex"),KEYS.media);
  assert.deepEqual(await snapshot(plugins),sample);
  assert.equal(plugins.length,4);
  assert.equal(load.descriptor_json,readFileSync(new URL("../public/plugins/load/0.2.1/plugin.json",import.meta.url),"utf8"));
  assert.equal(load.descriptor_signature,read("../public/plugins/load/0.2.1/plugin.json.sig"));
  const malformed = {descriptor_json:load.descriptor_json+" ",descriptor_signature:load.descriptor_signature};
  await assert.rejects(verifiedRelease(malformed),/签名/);
  await assert.rejects(verifiedRelease(load,"featherprobe-load-v9.0.0"),/不匹配/);
  const modified = structuredClone(media);
  modified.manifest.artifacts["linux-aarch64"].bytes++;
  await assert.rejects(verifiedRelease(modified),/签名/);
  await assert.rejects(verifiedRelease({manifest:{...media.manifest,permissions:[]}}),/适配器/);
});

test("a fixed public request, five-minute cache, coalesced refresh and instance-local conditional GET",async t => {
  let now = Date.now();
  t.mock.method(Date,"now",() => now);
  const get = t.mock.method(globalThis,"fetch",async () => reply());
  assert.equal(get.mock.callCount(),0);
  const client = new ProjectCatalog();
  const [first,parallel] = await Promise.all([client.read(),client.read(true)]);
  assert.equal(first.status,"ok");
  assert.equal(first.items,parallel.items);
  assert.deepEqual(first.items.map(i=>i.manifest.id),sample.plugins.map(p=>p.id));
  const [url,init] = get.mock.calls[0].arguments;
  assert.equal(url,origin+"/api/plugins");
  assert.equal(init.method,"GET");
  assert.equal(init.redirect,"manual");
  assert(init.signal instanceof AbortSignal);
  assert.equal(init.body,undefined);
  assert.deepEqual(init.headers,{accept:"application/json","x-featherprobe-catalog":"3"});
  now += 299999;
  assert.equal((await client.read()).items,first.items);
  assert.equal(get.mock.callCount(),1);
  get.mock.mockImplementation(async () => unchanged(tag(sample)));
  now++;
  assert.equal((await client.read()).items,first.items);
  assert.equal(get.mock.callCount(),2);
  assert.deepEqual(get.mock.calls[1].arguments[1].headers,{accept:"application/json","x-featherprobe-catalog":"3","if-none-match":tag(sample)});
  get.mock.mockImplementation(async () => unchanged());
  assert.equal((await client.read(true)).status,"ok");
  assert.equal(get.mock.callCount(),3);
  const other = new ProjectCatalog();
  assert.deepEqual(await other.read(),{status:"failed",items:null});
  assert.deepEqual(get.mock.calls.at(-1).arguments[1].headers,{accept:"application/json","x-featherprobe-catalog":"3"});
});

test("the catalog accepts only the exact canonical release link",async t => {
  const old = "https://github.com/milo-dev-tools/featherprobe/releases/tag/"+load.id+"-v"+load.version;
  const value = async url => reply(await snapshot([{...load,release_url:url}]));
  const get = t.mock.method(globalThis,"fetch",()=>value(old));
  const client = new ProjectCatalog();
  const first = await client.read();
  assert.equal(first.status,"ok");
  assert.equal(first.items[0].display.release_url,"https://github.com/milo-dev-tools/featherprobe/releases/tag/"+load.id+"-v"+load.version);
  for(const attempt of [old+"?x",old+"1",old.replace("milo-dev-tools","milo-dev-tools2")]) {
    get.mock.mockImplementation(()=>value(attempt));
    assert.equal((await client.read(true)).status,"stale");
  }
});

test("trusted manifests remain separate from curated presentation and untrusted execution fields",async t => {
  const renamed = {...load,featured:true,name:"商店名称",category:"tools",icon:"puzzle",description:"商店简介",
    sort_order:9,min_agent_version:"0.8.0",permissions:[],parameters:{},limits:{},adapter:"media",supported:true,
    download_url:"https://invalid.example.org/fake",public_key:"untrusted"};
  const extra = structuredClone(media);
  extra.manifest.artifacts["linux-x86_64"].url = "https://invalid.example.org/fake";
  const edited = await snapshot([extra,renamed]);
  t.mock.method(globalThis,"fetch",async () => reply(edited));
  const {items,status} = await new ProjectCatalog().read();
  assert.equal(status,"ok");
  assert.equal(items.length,2);
  assert.deepEqual(items[0].manifest,genericManifest({
    ...JSON.parse(load.descriptor_json),descriptor_sha256:load.descriptor_sha256,
  }));
  assert.deepEqual(items[0].display,{name:"商店名称",icon:"puzzle",category:"tools",description:"商店简介",
    sort_order:9,featured:true,min_agent_version:"0.8.0",release_url:load.release_url});
  assert.deepEqual(items[1].manifest,media.manifest);
  assert.equal(items[1].display.min_agent_version,"0.3.0");
  assert(!JSON.stringify(items).includes("invalid.example.org"));
});

test("reject a whole revision if any identity, policy, descriptor or platform signature fails",async t => {
  const get = t.mock.method(globalThis,"fetch",async () => reply());
  const client = new ProjectCatalog();
  const trusted = await client.read();
  assert.equal(trusted.status,"ok");
  const modified = load.descriptor_json+" ";
  const invalid = [
    {...load,id:"featherprobe-fake"}, {...load,version:"1.0.0"}, {...load,standard_version:"1.2"},
    {...load,descriptor_sha256:"a".repeat(64)}, {...load,descriptor_signature:"0".repeat(128)},
    {...load,descriptor_json:modified,descriptor_sha256:await sha256(modified)},
    {...load,manifest:media.manifest}, {...load,release_url:"https://another.example.org/release"},
    {...load,min_agent_version:"0.1.0"}, {...load,icon:"https://another.example.org/evil.svg"},
    {...load,featured:1}, {...load,sort_order:10000}, {...load,name:"bad\nname"},
    {...media,descriptor_json:load.descriptor_json}, {...media,standard_version:"1.1"},
    {...media,manifest:{...media.manifest,permissions:[]}},
    {...media,manifest:{...media.manifest,parameters:{}}},
    {...media,manifest:{...media.manifest,limits:{}}},
  ];
  for (const arch of ["linux-aarch64","linux-x86_64"]) {
    const bad = structuredClone(media);
    bad.manifest.artifacts[arch].bytes++;
    invalid.push(bad);
  }
  const valid = sample.plugins[0];
  for (const entry of [...invalid,valid]) {
    // A fresh, correctly computed revision cannot authenticate a forged entry.
    const value = await snapshot([valid,entry]);
    get.mock.mockImplementation(async () => reply(value));
    const result = await client.read(true);
    assert.equal(result.status,"stale");
    assert.equal(result.items,trusted.items);
    assert.equal(get.mock.calls.at(-1).arguments[1].headers["if-none-match"],tag(sample));
  }
  get.mock.mockImplementation(async () => unchanged(tag(sample)));
  assert.equal((await client.read(true)).status,"ok");
});

test("unavailable or malformed catalogs permit local fallback only before a verified snapshot",async t => {
  const get = t.mock.method(globalThis,"fetch",async () => new Response(null,{status:405}));
  const client = new ProjectCatalog();
  assert.deepEqual(await client.read(),{status:"failed",items:null});
  const fail = [
    () => Response.redirect(origin+"/elsewhere",307), () => { throw new DOMException("timeout","TimeoutError"); },
    () => new Response("invalid JSON"), () => reply({...sample,schema_version:2}),
    () => reply({...sample,revision:"invalid"}), () => reply(sample,sample.revision),
    () => reply(sample,'"'+ "f".repeat(64)+'"'), () => Response.json(sample),
    () => reply({...sample,plugins:Array(201).fill(load)}),
    () => Response.json(sample,{headers:{etag:tag(sample),"content-length":String(1024*1024+1)}}),
    () => new Response(JSON.stringify(sample)+" ".repeat(1024*1024),{headers:{etag:tag(sample)}}),
  ];
  for (const simulate of fail) {
    get.mock.mockImplementation(async () => simulate());
    assert.deepEqual(await client.read(true),{status:"failed",items:null});
  }
  const empty = await snapshot([]);
  get.mock.mockImplementation(async () => reply(empty));
  assert.deepEqual(await client.read(true),{status:"ok",items:[]});
  assert.equal(get.mock.calls.at(-1).arguments[1].headers["if-none-match"],undefined);
  get.mock.mockImplementation(async () => unchanged(tag(sample)));
  assert.deepEqual(await client.read(true),{status:"stale",items:[]});
  get.mock.mockImplementation(async () => new Response(null,{status:503}));
  assert.deepEqual(await client.read(true),{status:"stale",items:[]});
  assert.deepEqual(await client.read(),{status:"stale",items:[]});
  get.mock.mockImplementation(async () => reply());
  assert.equal((await client.read(true)).items.length,4);
  assert.equal(get.mock.calls.at(-1).arguments[1].headers["if-none-match"],tag(empty));
});

test("mixed legacy entries cannot replace a verified catalog or masquerade as a withdrawal",async t => {
  const mixed = await snapshot([load,{...media,id:"nodepulse-media"}]);
  const get = t.mock.method(globalThis,"fetch",async () => reply());
  const client = new ProjectCatalog();
  const first = await client.read();
  get.mock.mockImplementation(async () => reply(mixed));
  assert.deepEqual(await client.read(true),{status:"stale",items:first.items,reason:"legacy_catalog"});
  get.mock.mockImplementation(async () => unchanged(tag(sample)));
  assert.deepEqual(await client.read(true),first);
});

test("compressed responses preserve the revision even with a weak ETag",async t => {
  const get = t.mock.method(globalThis,"fetch",async () => reply(sample,"W/"+tag(sample)));
  const client = new ProjectCatalog();
  assert.equal((await client.read()).status,"ok");
  get.mock.mockImplementation(async () => unchanged("W/"+tag(sample)));
  assert.equal((await client.read(true)).status,"ok");
  assert.equal(get.mock.calls.at(-1).arguments[1].headers["if-none-match"],tag(sample));
  get.mock.mockImplementation(async () => reply({...sample,plugins:[]},"W/"+tag(sample)));
  assert.equal((await client.read(true)).status,"stale");
  get.mock.mockImplementation(async () => unchanged('W/"wrong"'));
  assert.equal((await client.read(true)).status,"stale");
});
