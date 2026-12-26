import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import pkg from "../package.json" with {type:"json"};
import {PANEL_VERSION, PanelProject} from "../src/project.js";
import {content, domainName, published, publicLink} from "../src/project-contract.js";

const ad = {kind:"ad",title:"公告栏广告",text:"说明",link:"https://example.org/",target:"overview",enabled:true,start:null,end:null};
const release = {kind:"release",title:"面板新版",text:"更新内容",link:"https://example.org/releases",target:"panel",version:"0.10.0",enabled:true};
const notice = {kind:"notice",title:"维护",text:"公告",link:"",enabled:true,start:null,end:null};

test("normalize hostnames, reject private names, IPs, URLs and unsafe update links", () => {
  for (const invalid of ["192.168.0.1","127.1","0x7f000001","[::1]","::1","localhost","host.local","x.lan","a.internal",
    "admin:pass@a.com","a.example.org:8443","a.b/secret","a.b.com?token=s","https://example.org","*.example.org",
    "abc...com","foo-.org","example.org#secret","a.com\n","abc%2ecom",null,3,["example.org"]])
    assert.equal(domainName(invalid),null,String(invalid));
  assert.equal(domainName("Example.ORG."),"example.org");
  assert.equal(domainName("例子.中国"),"xn--fsqu00a.xn--fiqs8s");
  for (const link of ["javascript:alert(1)","http://example.org","data:text/html,oops","https://user:pass@foo.com","https://127.1/"])
    assert.equal(publicLink(link),null);
  assert.equal(pkg.version,PANEL_VERSION);
});

test("schedule, overlap, version ordering and retraction", () => {
  const first = {...ad,start:10,end:20,title:"short"};
  const items = [first, ad, notice, {...ad,target:"plugins"}, {...release,version:"0.9.0"}, release];
  assert.equal(published(items,9)[0].title,ad.title);
  assert.equal(published(items,10)[0].title,"short");
  assert.equal(published(items,20)[0].title,ad.title);
  assert.equal(published(items,20).at(-1).version,"0.10.0");
  assert.equal(published(items.slice(0,-1),20).at(-1).version,"0.9.0");
  assert.throws(() => content({...ad,start:2,end:1}));
  assert.throws(() => content({...release,version:"v1.2.0"}));
});

test("unconfigured panel is silent. Only the opted-in domain leaves the panel, once across cold starts", async t => {
  const values = new Map(), calls = [];
  const ctx = {storage:{get:k=>values.get(k),put:(k,v)=>values.set(k,v)}};
  const env = {PROJECT_URL:"https://console.example.org", PROJECT_DOMAIN:"Panel.Example.ORG.",
    PROJECT_INSTALL_KEY:randomUUID(), SESSION_SECRET:randomUUID(), ADMIN_PASSWORD:randomUUID()};
  t.mock.method(globalThis,"fetch", async (url,init) => {
    calls.push({url,init});
    return Response.json(url.endsWith("install") ? {ok:true} : {entries:[]});
  });
  assert.equal((await new PanelProject(ctx,{}).read()).status,"off");
  assert.equal((await new PanelProject(ctx,{...env, PROJECT_URL:"https://evil.org/?x=xx"}).read()).status,"invalid");
  assert.equal(calls.length,0);
  assert.equal((await new PanelProject(ctx,{PROJECT_URL:env.PROJECT_URL}).read()).registration,"off");
  assert.equal((await new PanelProject(ctx,{...env,PROJECT_DOMAIN:"127.0.0.1"}).read()).registration,"invalid");
  const client = new PanelProject(ctx,env);
  await Promise.all([client.read(),client.read()]);
  await client.read();
  await new PanelProject(ctx,env).read();
  const installs = calls.filter(c => c.url.endsWith("install"));
  assert.equal(installs.length,1);
  assert.equal(installs[0].init.body,'{"domain":"panel.example.org"}');
  assert.deepEqual(installs[0].init.headers,{"content-type":"application/json",authorization:"Bearer "+env.PROJECT_INSTALL_KEY});
  for (const {url,init} of calls) {
    assert.equal(init.redirect,"error");
    if (init.method === "GET") {
      assert.equal(url,env.PROJECT_URL+"/api/feed");
      assert.equal(init.headers,undefined);
      assert.equal(init.body,undefined);
    }
  }
});

test("panel ignores malformed feeds and retries a failed registration", async t => {
  const ctx = {storage:new Map()};
  ctx.storage.put = ctx.storage.set;
  const client = new PanelProject(ctx, {PROJECT_URL:"https://console.example.org", PROJECT_DOMAIN:"site.example.org", PROJECT_INSTALL_KEY:randomUUID()});
  const request = t.mock.method(globalThis,"fetch", async () => {throw Error("offline");});
  const result = await client.read();
  assert.equal(result.registration,"failed");
  assert.equal(result.status,"failed");
  request.mock.mockImplementation(async url => Response.json(url.endsWith("install") ? {ok:true} : {entries:[
    {...ad,revision:randomUUID(),link:"javascript:alert(1)"}]}));
  const invalid = await client.read(true);
  assert.equal(invalid.registration,"registered");
  assert.equal(invalid.status,"failed");
  assert.deepEqual(invalid.entries,[]);
});

test("empty, single and mixed feeds revalidate independently of registration and share one expiry", async t => {
  let now = Date.now(), entries = [];
  t.mock.method(Date, "now", () => now);
  const client = new PanelProject({}, {PROJECT_URL:"https://console.example.org"});
  const registration = t.mock.method(client, "register", async () => "registered");
  const requests = t.mock.method(globalThis, "fetch", async () => Response.json({entries}));
  const banner = {...ad, revision:randomUUID()};
  const message = {...notice, revision:randomUUID()};
  const read = async (refresh = false) => (await client.read(refresh)).entries.map(e => e.kind).sort();

  assert.deepEqual(await read(), []);
  now += 59_000;
  entries = [message];
  assert.equal((await client.read()).refreshAfterMs, 1000);
  assert.equal(requests.mock.callCount(), 1);
  now += 1000;
  assert.deepEqual(await read(), ["notice"]);
  entries = [banner];
  assert.deepEqual(await Promise.all([read(true), read(true)]), [["ad"],["ad"]]);
  assert.equal(requests.mock.callCount(), 3);
  entries = [banner, {...message, end:now+2000}];
  assert.deepEqual(await read(true), ["ad","notice"]);
  assert.equal((await client.read()).refreshAfterMs, 2000);
  now += 2000;
  assert.deepEqual(await read(), ["ad"]);
  entries = [];
  assert.deepEqual(await read(true), []);
  assert.equal(registration.mock.callCount(), 1);
  requests.mock.mockImplementation(async () => { throw Error("offline"); });
  assert.equal((await client.read(true)).refreshAfterMs, 30_000);
});
