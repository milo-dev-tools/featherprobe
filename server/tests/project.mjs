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

test("all panels fetch official notices and releases without a deployment variable or statistics consent",async t => {
  const data = [{...notice, text:"", revision:randomUUID()}, {...release,revision:randomUUID()}];
  const requests = t.mock.method(globalThis,"fetch",async () => Response.json({entries:data}));
  for (const obsolete of [{}, {PROJECT_URL:""}, {PROJECT_URL:"off"},
      {PROJECT_URL:"https://third-party.example.org"}, {PROJECT_URL:"https://example.org/?x=xx"}]) {
    const panel = new PanelProject({}, obsolete);
    const result = await panel.read();
    assert.equal(result.status,"ok");
    assert.equal(result.registration,"off");
    assert.deepEqual(result.entries.map(x=>x.kind),["notice","release"]);
    assert.equal(requests.mock.calls.at(-1).arguments[0],"https://console.featherprobe.com/api/feed");
  }
  assert.equal(requests.mock.callCount(),5);
});

test("feed reads never register a domain, even with obsolete settings, retries or cold starts", async t => {
  const ctx = {};
  const env = {PROJECT_URL:"https://console.example.org", PROJECT_DOMAIN:"Panel.Example.ORG.",
    PROJECT_INSTALL_KEY:randomUUID(), SESSION_SECRET:randomUUID(), ADMIN_PASSWORD:randomUUID()};
  const requests = t.mock.method(globalThis,"fetch", async () => Response.json({entries:[]}));
  const client = new PanelProject(ctx,env);
  assert.equal((await client.read()).registration,"off");
  assert.equal((await client.read(true,true)).registration,"opted_in");
  requests.mock.mockImplementation(async () => {throw Error("offline");});
  assert.equal((await new PanelProject(ctx,env).read()).status,"failed");
  requests.mock.mockImplementation(async () => Response.json({entries:[
    {...ad,revision:randomUUID(),link:"javascript:alert(1)"}]}));
  const invalid = await client.read(true);
  assert.equal(invalid.status,"failed");
  assert.deepEqual(invalid.entries,[]);
  assert.equal(requests.mock.callCount(),4);
  for (const {arguments:[url,init]} of requests.mock.calls) {
    assert.equal(init.redirect,"error");
    assert.equal(init.method,"GET");
    assert.equal(url,"https://console.featherprobe.com/api/feed");
    assert.equal(init.headers,undefined);
    assert.equal(init.body,undefined);
  }
});

test("empty, single and mixed feeds revalidate and share one expiry", async t => {
  let now = Date.now(), entries = [];
  t.mock.method(Date, "now", () => now);
  const client = new PanelProject();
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
  requests.mock.mockImplementation(async () => { throw Error("offline"); });
  assert.equal((await client.read(true)).refreshAfterMs, 30_000);
});
