import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {verifyAgentManifest, AGENT_REPO} from "../src/agent-manifest.js";
import {AgentUpdates} from "../src/agent-updates.js";
import {bundledAgent, buildAgentRelease, installCommand} from "../src/releases.js";
import manifest from "./fixtures/agent-release-0.16.0.json" with {type:"json"};
import previous from "./fixtures/agent-release-0.15.0.json" with {type:"json"};
import {startLocalWorker} from "./auth-fixture.mjs";

const list = "https://api.github.com/repos/"+AGENT_REPO+"/releases?per_page=20";
const tag = "featherprobe-agent-v"+manifest.version;
const assetUrl = "https://github.com/"+AGENT_REPO+"/releases/download/"+tag+"/agent-release.json";
const cdn = "https://release-assets.githubusercontent.com/asset";
const asset = (name, hash) => ({name,size:512,digest:"sha256:"+hash,state:"uploaded"});
const stable = {tag_name:tag,draft:false,prerelease:false,assets:[
  asset("agent-release.json","0".repeat(64)),asset("install.sh",manifest.installer_sha256),
  asset("featherprobe-agent-x86_64",manifest.x86_64_sha256),
  asset("featherprobe-agent-aarch64",manifest.aarch64_sha256),
]};
const mixed = [{...stable,tag_name:"featherprobe-media-v99.0.0"},
  {...stable,tag_name:"featherprobe-agent-v9.9.9",draft:true},
  {...stable,tag_name:"featherprobe-agent-v8.0.0",prerelease:true},
  {...stable,tag_name:"featherprobe-agent-v1.0.0;exit"},
  {...stable,tag_name:"featherprobe-agent-v0.9.0"},stable];
const sixHours = 6 * 3600_000;

function fixture(t) {
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const f = {calls:[], sent:[], wake:[], data:manifest, list:mixed, redirect:cdn};
  f.hub = {
    env:{}, getSetting(){ return structuredClone(f.state); },
    setSetting(key,value){ f.state = structuredClone(value); },
    wakeBy(at){ f.wake.push(at); }, broadcastToBrowsers(event){ f.sent.push(event); },
  };
  f.boot = () => new AgentUpdates(f.hub);
  t.mock.method(globalThis,"fetch",async (url,init) => {
    f.calls.push(url);
    assert.equal(init.redirect,"manual");
    assert.ok(init.signal);
    assert.deepEqual(Object.keys(init.headers).sort(),["Accept","User-Agent"]);
    if (url===list) return f.fail ? new Response("",{status:503}) : Response.json(f.list);
    if (url===list+"&page=2") return Response.json(f.page2);
    if (url===assetUrl) return Response.redirect(f.redirect,302);
    if (url===cdn) return Response.json(f.data);
    throw Error("Unexpected request");
  });
  return f;
}

test("the published signature binds every field, including architecture and repository",async () => {
  const fields = await verifyAgentManifest(manifest);
  for (const key of Object.keys(bundledAgent)) assert.equal(fields[key],bundledAgent[key]);
  for (const edit of [{schema:2},{version:previous.version},{repository:"other/featherprobe"},
    {signature:"0".repeat(128)},{installer_sha256:"0".repeat(64)},{x86_64_sha256:"1".repeat(64)},
    {aarch64_sha256:"2".repeat(64)},{command:"ignore"}])
    await assert.rejects(verifyAgentManifest({...manifest,...edit}));
});

test("a valid signed 0.15.0 cache cannot downgrade the bundled Agent after a panel update",async t=>{
  await verifyAgentManifest(previous);
  const f=fixture(t);
  f.state={manifest:previous,status:"ok",checked_at:Date.now(),latest_version:previous.version};
  const manager=f.boot();
  await manager.ready();
  assert.equal(manager.view().version,manifest.version);
  assert.equal(manager.view().source,"bundled");
  assert.equal(manager.view().status,"unverified");
  assert.equal(manager.view().upgrade,buildAgentRelease(bundledAgent).upgrade);
  assert.deepEqual(f.calls,[]);
});

test("one shared six-hour check, authenticated manual refresh and cold-start fallback",async t => {
  const f=fixture(t), manager=f.boot();
  await manager.schedule();
  assert.equal(f.calls.length,0);
  await Promise.all([manager.schedule(true),manager.schedule(true),manager.manual(true)]);
  assert.deepEqual(f.calls,[list,assetUrl,cdn]);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].agent_release.source,"github");
  assert.equal(f.sent[0].agent_release.status,"ok");
  assert.equal(f.wake.at(-1),Date.now()+sixHours);
  assert(!JSON.stringify(f.state).includes("sudo"));
  t.mock.timers.tick(5000);
  const next = f.boot();
  await next.schedule();
  assert.equal(next.view().source,"github");
  assert.equal(f.wake.at(-1),Date.now()+sixHours-5000);
  assert.equal(f.calls.length,3);
  t.mock.timers.tick(sixHours-5000);
  f.fail=true;
  await next.schedule();
  assert.equal(next.view().status,"failed");
  assert.equal(next.view().source,"github");
  assert.equal(f.calls.length,4);
  assert.equal(f.wake.at(-1),Date.now()+sixHours);
  f.fail=false;
  const manual = await next.manual(true);
  assert.equal(manual.status,"ok");
  assert.equal(f.calls.length,7);
  assert.deepEqual(await f.boot().manual(true),manual);
  assert.equal(f.calls.length,7);
  f.state.manifest.installer_sha256 = "f".repeat(64);
  const restored = f.boot();
  await restored.ready();
  assert.equal(restored.view().source,"bundled");
  assert.equal(restored.view().status,"unverified");
});

test("authenticated checks ignore legacy opt-out and survive hibernation",async t => {
  const f=fixture(t);
  f.hub.env.AGENT_UPDATES="off";
  const manager=f.boot();
  await manager.schedule(true);
  assert.equal(manager.view().status,"ok");
  assert.equal(manager.view().source,"github");
  assert.equal(f.wake.at(-1),Date.now()+sixHours);
  assert.equal(f.calls.length,3);
  await f.boot().schedule(true);
  assert.equal(f.state.automatic,true);
  t.mock.timers.tick(sixHours);
  await f.boot().schedule();
  assert.equal(f.calls.length,6);
});

test("highest stable Agent wins across pages and commands never follow a bad candidate",async t => {
  const f=fixture(t), manager=f.boot();
  f.list=Array(20).fill(mixed.at(-2));
  f.page2=mixed;
  const valid=await manager.check();
  assert.equal(valid.status,"ok");
  assert.deepEqual(f.calls,[list,list+"&page=2",assetUrl,cdn]);
  for (const release of [
    {...stable,assets:stable.assets.slice(1)},
    {...stable,assets:[...stable.assets,stable.assets[1]]},
    {...stable,assets:stable.assets.map((a,i)=>i===2?{...a,digest:"sha256:"+"f".repeat(64)}:a)},
    {...stable,tag_name:"featherprobe-agent-v0.2.0"},
    {...stable,tag_name:"featherprobe-agent-v0.20.0",assets:[]},
  ]) {
    f.list=[release];
    const result=await manager.check();
    assert.equal(result.status,"unverified");
    assert.equal(result.upgrade,valid.upgrade);
    assert.equal(result.source,"github");
  }
  f.list=mixed;
  for (const evil of ["https://example.com/a","https://evil@objects.githubusercontent.com/a",
    "http://objects.githubusercontent.com/a","https://objects.githubusercontent.com:8080/a"]) {
    f.redirect=evil;
    assert.equal((await manager.check()).status,"unverified");
    assert(!f.calls.includes(evil));
  }
  f.redirect=cdn;
  for (const edit of [{signature:"0".repeat(128)},{huge:"x".repeat(3000)}]) {
    f.data={...manifest,...edit};
    assert.equal((await manager.check()).status,"unverified");
  }
});

test("a newer pin changes every installer and the migration helper arguments",() => {
  const pin={...bundledAgent,version:"2.3.4",installer_sha256:"b".repeat(64)};
  const release=buildAgentRelease(pin);
  const enroll = reissue => installCommand("https://panel.invalid","srv_test","fp_abc",2,true,reissue,pin);
  for (const command of [enroll(true),enroll(false),release.migrate,release.authorize,release.upgrade]) {
    assert.ok(command.includes("/featherprobe-agent-v2.3.4/install.sh"));
    assert.ok(command.includes(pin.installer_sha256));
    if (command.includes("migrate-agent.sh")) assert.ok(command.includes("--release 2.3.4 "+pin.installer_sha256));
  }
  assert.throws(()=>buildAgentRelease({...pin,version:"1.0.0;echo"}));
  assert.throws(()=>buildAgentRelease({...pin,installer_sha256:"$(echo)"}));
});

test("local workerd requires an admin, checks origin, verifies the real signature and serves cached metadata",async t=>{
  const password = randomUUID();
  const {base,close} = await startLocalWorker({password,httpsPanel:true,mockJson:{[list]:mixed,[assetUrl]:manifest}});
  t.after(close);
  const origin="https://127.0.0.1:9443", check="/api/agent-release/check";
  const post = (path,body,headers={})=>fetch(base+path,{method:"POST",
    headers:{origin,"content-type":"application/json",...headers},body:JSON.stringify(body)});
  assert.equal((await post(check,{})).status,401);
  const login=await post("/api/login",{password});
  assert.equal(login.status,200);
  const cookie=login.headers.get("set-cookie").split(";")[0];
  assert.equal((await post(check,{},{cookie,origin:"https://another.invalid"})).status,403);
  const checked=await post(check,{},{cookie});
  assert.equal(checked.status,200);
  const {agent_release:verified}=await checked.json();
  assert.equal(verified.status,"ok");
  assert.equal(verified.source,"github");
  assert.equal(verified.next_check_at-verified.checked_at,sixHours);
  const snapshot=await (await fetch(base+"/api/servers",{headers:{cookie}})).json();
  assert.deepEqual(snapshot.agent_release,verified);
});
