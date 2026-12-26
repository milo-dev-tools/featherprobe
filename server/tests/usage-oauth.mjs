// Tests run entirely offline. No application registration or Cloudflare secrets.
import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {CloudflareUsage} from "../src/usage.js";
import {UsageOAuth} from "../src/usage-oauth.js";
import {startLocalWorker} from "./auth-fixture.mjs";

const origin = "https://demo.featherprobe.com";
const callback = "https://console.featherprobe.com/api/cloudflare/oauth/callback";
const path = "/api/settings/usage/oauth/";
const consent = {consent:"usage-v1",mode:"relay"};
const client = "client-id-fixture";
const dash = "https://dash.cloudflare.com/oauth2/";
const api = "https://api.cloudflare.com/client/v4/";
const account = {id:"a".repeat(32),name:"Account"};
const first = {id:"c".repeat(32),class:"Hub",script:"featherprobe-test"};
const other = {...first,id:"d".repeat(32),script:"other"};
const data = {worker:[{sum:{requests:11}}],allWorkers:[],inv:[],allInv:[],per:[],allPer:[],storage:[]};
const analytics = {data:{viewer:{accounts:[data]}}};
const token = {token_type:"Bearer",access_token:"mock-secret",refresh_token:"mock-refresh",expires_in:3600};
const accounts = api+"accounts?page=1&per_page=20";
const hubs = api+"accounts/"+account.id+"/workers/durable_objects/namespaces?page=1&per_page=100";
const fixtures = {
  [dash+"token"]:token, [dash+"revoke"]:{},
  [accounts]:{success:true,result:[account]}, [hubs]:{success:true,result:[first]},
  [api+"graphql"]:analytics,
};

function fixture(t) {
  const now = Date.parse("2026-10-11T16:00:00Z");
  t.mock.timers.enable({apis:["Date"],now});
  const settings = new Map(), audit = [], wakes = [];
  const hub = {
    env:{SESSION_SECRET:randomUUID(),CF_USAGE_CLIENT_ID:client},
    getSetting:(key,fallback)=>structuredClone(settings.get(key)??fallback),
    setSetting:(key,value)=>settings.set(key,structuredClone(value)),
    auth:{active:()=>true,limit:()=>false},wakeBy:async time=>wakes.push(time),
    audit:{context:()=>({}),record:(...args)=>audit.push(args)},
  };
  const connect = ()=>new UsageOAuth(hub,new CloudflareUsage(hub));
  let oauth = connect();
  const session = {id:"first-session"};
  const responses = {...fixtures}, calls = [];
  t.mock.method(globalThis,"fetch",async(input,init)=>{
    const req = new Request(input,init);
    const reply = responses[req.url];
    const body = req.method==="GET"?null:req.url.startsWith(dash)?
      Object.fromEntries(new URLSearchParams(await req.text())):await req.json();
    calls.push({req,body});
    if (!reply) throw Error("unexpected request");
    return typeof reply==="function"?reply(req,body):Response.json(reply);
  });
  const post = async (op,body={},user=session,site=origin,headers={})=>{
    const url = new URL(site+path+op);
    const request = new Request(url,{method:"POST",headers:{origin:site,"content-type":"application/json",...headers},
      body:JSON.stringify(body)});
    return (await oauth.handle(request,user,url)).json();
  };
  const start = async()=>new URL((await post("start",consent)).url);
  const finish = async()=>post("finish",{state:(await start()).searchParams.get("state"),code:"mock-code"});
  return {hub,calls,audit,settings,responses,start,finish,post,wakes,
    read:(user=session,site=origin)=>oauth.read("today",user,site),sweep:()=>oauth.sweep(),restart:()=>{oauth=connect();}};
}
function privateValuesMissing(...objects) {
  const text = JSON.stringify(objects);
  for(const s of [token.access_token,token.refresh_token,account.id,first.id,other.id,"mock-code"])
    assert.ok(!text.includes(s),"private OAuth or API information in response");
}

test("missing, outdated or mismatched consent cannot initiate or replace a request",async t=>{
  const f=fixture(t);
  for (const body of [{},{...consent,consent:"usage-v0"},{...consent,mode:"direct"},{...consent,bridge:true}]) {
    assert.equal((await f.post("start",body)).error,"consent_required");
  }
  assert.equal(f.settings.has("cf_usage_flow"),false);
  assert.equal(f.calls.length,0);
  await f.start();
  const active=f.settings.get("cf_usage_flow");
  await f.post("start");
  assert.deepEqual(f.settings.get("cf_usage_flow"),active);
});

test("public client works across independent HTTPS deployments with no local client registration",async t=>{
  const f=fixture(t), site="https://monitor.example.org";
  delete f.hub.env.CF_USAGE_CLIENT_ID;
  const start={...consent,bridge:true};
  assert.deepEqual(JSON.parse(JSON.stringify((await f.read(undefined,site)).oauth)),{enabled:true,connected:false,...start});
  assert.equal((await f.post("start",consent,undefined,site)).error,"consent_required");
  const {bridge}=await f.post("start",start,undefined,site);
  assert.deepEqual(Object.keys(bridge).sort(),["challenge","state"]);
  assert.match(bridge.state,/^[\w-]{43}$/);
  assert.equal(f.calls.length,0);
  f.restart();
  const result={state:bridge.state,code:"mock-code"};
  assert.equal((await f.post("finish",result,undefined,"https://other.example.org")).result,"expired");
  assert.equal((await f.post("finish",result,undefined,site)).result,"connected");
  assert.equal((await f.post("finish",result,undefined,site)).result,"expired");
  const {body}=f.calls[0];
  assert.equal(body.redirect_uri,"https://console.featherprobe.com/api/cloudflare/oauth/return");
  assert.match(body.client_id,/^[0-9a-f]{32}$/);
  assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"),bridge.challenge);
  const usage=await f.read(undefined,site);
  assert.equal(usage.status,"ok");
  privateValuesMissing(usage,f.audit);
  assert.equal((await f.post("start",start,undefined,"https://other.example.org")).error,"forbidden");
  assert.equal((await f.read(undefined,site)).status,"ok");
  assert.equal((await f.post("disconnect",{},undefined,site)).revoked,true);
  assert.equal(f.calls.some(({req})=>req.url.includes("featherprobe.com")),false);
  await f.sweep();
  await f.post("start",start,undefined,site);
  t.mock.timers.tick(601_000);
  await f.sweep();
  assert.equal(f.settings.get("cf_usage_flow"),null);
});

test("public flow is opt-out and unavailable on local / insecure sites, or with manual or broken private config",async t=>{
  const f=fixture(t), site="https://one.example.org";
  assert.equal((await f.read(undefined,site)).oauth.enabled,false);
  delete f.hub.env.CF_USAGE_CLIENT_ID;
  for (const bad of ["http://one.example.org","https://localhost","https://127.0.0.1","https://one.example.org:444","https://console.featherprobe.com"])
    assert.equal((await f.read(undefined,bad)).oauth.enabled,false);
  f.hub.env.CF_USAGE_OAUTH="off";
  assert.equal((await f.read(undefined,site)).oauth.enabled,false);
  delete f.hub.env.CF_USAGE_OAUTH;
  Object.assign(f.hub.env,{CF_ACCOUNT_ID:account.id,CF_HUB_NAMESPACE_ID:first.id,CF_WORKER_NAME:first.script,CF_ANALYTICS_TOKEN:"fixture"});
  assert.equal((await f.post("start",{...consent,bridge:true},undefined,site)).error,"not_enabled");
});

test("private PKCE binds the initiating origin, state, session, redirect, scope and verifier",async t=>{
  const {start,post,read,restart,calls,settings,audit} = fixture(t);
  assert.deepEqual((await read()).oauth.enabled,true);
  const url = await start(), p = url.searchParams;
  assert.equal(url.origin+url.pathname,dash+"auth");
  assert.equal(p.get("redirect_uri"),callback);
  assert.equal(p.get("client_id"),client);
  assert.equal(p.get("code_challenge_method"),"S256");
  assert.equal(p.get("scope"),"account-analytics.read account-settings.read workers-scripts.metadata_read offline_access");
  assert.match(p.get("state"),/^[\w-]{43}$/);
  assert.ok(!p.has("client_secret") && !p.has("code_verifier"));
  const payload = {state:p.get("state"),code:"mock-code"};
  assert.equal((await post("finish",payload,{id:"second-session"})).result,"expired");
  assert.equal((await post("finish",{...payload,state:"a".repeat(43)})).result,"expired");
  assert.equal((await post("finish",payload,undefined,origin,{origin:"https://elsewhere.invalid"})).error,"forbidden");
  assert.equal(calls.length,0);
  restart();
  assert.equal((await post("finish",payload)).result,"connected");
  assert.equal((await post("finish",payload)).result,"expired");
  assert.equal(calls.length,3);
  const {body,req} = calls[0];
  assert.equal(req.url,dash+"token");
  assert.equal(body.redirect_uri,callback);
  assert.equal(body.grant_type,"authorization_code");
  assert.equal(body.client_secret,undefined);
  assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"),p.get("code_challenge"));
  privateValuesMissing(audit,await read());
  assert.equal(calls[3].body.variables.namespace,first.id);
  assert.equal(calls[3].req.headers.get("authorization"),"Bearer mock-secret");
  assert.equal(calls.every(c=>c.req.redirect==="manual"),true);
  const disk = JSON.stringify([...settings]);
  assert.ok(![token.access_token,token.refresh_token,body.code_verifier,payload.code].some(v=>disk.includes(v)));
  assert.equal((await post("disconnect",{},undefined,"https://other.invalid")).error,"forbidden");
  assert.equal((await read()).panel.workers,11);
  assert.deepEqual(await post("disconnect"),{ok:true,revoked:true});
  assert.equal((await read()).status,"unconfigured");
  assert.equal(settings.get("cf_usage_today"),null);
  assert.equal(settings.get("cf_usage_grant"),null);
  assert.deepEqual(calls.slice(-2).map(c=>c.body.token).sort(),[token.refresh_token,token.access_token].sort());
});

test("mutations expire and denial has no exchange; attempt cannot be replayed",async t=>{
  const f = fixture(t);
  const url = await f.start(), state = url.searchParams.get("state");
  assert.equal((await f.post("finish",{state,error:"access_denied"})).result,"denied");
  assert.equal((await f.post("finish",{state,code:"mock-code"})).result,"expired");
  await f.start();
  t.mock.timers.tick(601_000);
  await f.sweep();
  assert.equal(f.settings.get("cf_usage_flow"),null);
  assert.equal(f.calls.length,0);
  f.hub.env.CF_USAGE_CLIENT_ID = "";
  assert.equal((await f.post("start")).error,"not_enabled");
});

test("chooses only server-discovered targets, scoped to the initiating session",async t=>{
  const f = fixture(t);
  f.responses[hubs] = {success:true,result:[first,other]};
  assert.equal((await f.finish()).result,"select");
  const {oauth,status} = await f.read();
  assert.equal(status,"select_required");
  assert.equal(oauth.choices.length,2);
  privateValuesMissing(oauth);
  assert.deepEqual((await f.read({id:"other"})).oauth.choices,[]);
  const choice = {id:oauth.choices[1].id};
  assert.equal((await f.post("select",choice,{id:"other"})).error,"expired");
  assert.equal((await f.post("select",{id:first.id})).error,"invalid_choice");
  assert.equal((await f.post("select",choice)).ok,true);
  assert.equal((await f.read()).worker,other.script);
  assert.equal(f.calls.at(-1).body.variables.namespace,other.id);
  assert.equal((await f.post("cancel")).error,"conflict");
});

test("timeouts clear pending credentials and report a failed upstream revocation",async t=>{
  const f = fixture(t);
  f.responses[hubs] = {success:true,result:[first,other]};
  f.responses[dash+"revoke"] = ()=>new Response(null,{status:503});
  assert.equal((await f.finish()).result,"select");
  t.mock.timers.tick(610_000);
  await f.sweep();
  assert.equal(f.settings.get("cf_usage_grant"),null);
  assert.equal((await f.read()).oauth.revoked,false);
});

test("never falls back to an unrelated Hub; server-side hint is authoritative",async t=>{
  const f = fixture(t);
  f.hub.env.CF_WORKER_NAME = "different";
  assert.equal((await f.finish()).result,"no_hub");
  assert.equal((await f.read()).status,"unconfigured");
  assert.equal(f.calls.filter(c=>c.req.url===dash+"revoke").length,2);
});

test("concurrent refresh rotates both credentials once, survives hibernation, rejects expired grants",async t=>{
  const f = fixture(t);
  await f.finish();
  f.restart();
  t.mock.timers.tick(3550_000);
  f.responses[dash+"token"] = {...token,access_token:"replacement",refresh_token:"next-refresh"};
  const [a,b] = await Promise.all([f.read(),f.read()]);
  assert.equal(a.status,"ok");
  assert.deepEqual(a,b);
  assert.equal(f.calls.filter(c=>c.body?.grant_type==="refresh_token").length,1);
  assert.equal(f.calls.at(-1).req.headers.get("authorization"),"Bearer replacement");
  f.restart();
  t.mock.timers.tick(3550_000);
  f.responses[dash+"token"] = ()=>new Response(null,{status:400});
  assert.equal((await f.read()).oauth.reauthorize,true);
  assert.equal(f.calls.at(-1).body.refresh_token,"next-refresh");
  assert.equal((await f.read()).panel,undefined);
  assert.equal(f.settings.get("cf_usage_today"),null);
});

test("an in-flight GraphQL read cannot restore caches or expose data after disconnect",async t=>{
  const f = fixture(t);
  await f.finish();
  const ready = Promise.withResolvers(), response = Promise.withResolvers();
  f.responses[api+"graphql"] = ()=>{ready.resolve();return response.promise;};
  const read = f.read();
  await ready.promise;
  await f.post("disconnect");
  response.resolve(Response.json(analytics));
  assert.equal((await read).panel,undefined);
  assert.equal(f.settings.get("cf_usage_today"),null);
});

test("Worker routing requires a session, TLS origin and valid state; no network outside mocks",async t=>{
  const password = randomUUID(), site = "https://127.0.0.1:9443";
  const {base,close} = await startLocalWorker({password,httpsPanel:true,
    vars:{CF_USAGE_CLIENT_ID:client,CF_USAGE_ORIGIN:site},mockJson:fixtures});
  t.after(close);
  const headers = {origin:site,"content-type":"application/json"};
  const post = (p,body={})=>fetch(base+p,{method:"POST",headers,body:JSON.stringify(body),redirect:"error"});
  assert.equal((await post(path+"start")).status,401);
  const login = await post("/api/login",{password});
  assert.equal(login.status,200);
  headers.cookie = login.headers.get("set-cookie").split(";")[0];
  assert.equal((await post(path+"start")).status,409);
  const url = new URL((await (await post(path+"start",{...consent,mode:"direct"})).json()).url);
  assert.equal(url.searchParams.get("redirect_uri"),site+path+"return");
  const state = url.searchParams.get("state");
  assert.equal((await (await post(path+"finish",{code:"mock-code",state})).json()).result,"connected");
  const res = await fetch(base+"/api/settings/usage",{headers});
  const usage = await res.json();
  assert.equal(usage.status,"ok");
  assert.equal(usage.oauth.connected,true);
  privateValuesMissing(usage);
  assert.equal((await (await post(path+"disconnect")).json()).revoked,true);
});
