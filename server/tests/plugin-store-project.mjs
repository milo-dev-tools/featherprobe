// Run with node --test tests/plugin-store-project.mjs. Browser coverage uses
// the local multi-node preview with the project catalog as its only API stub.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import vm from "node:vm";
import { catalog } from "../src/plugins.js";
import {storeCatalog} from "./feed-fixture.mjs";

const sample = await storeCatalog();

const listing = id => {
  const {version,name,description,category,icon,featured,sort_order,min_agent_version,release_url} =
    sample.plugins.find(p => p.id === id);
  return {id,version,name,description,category,icon,featured,sort_order,min_agent_version,release_url,compatible:true};
};
const load = listing("featherprobe-load"), media = listing("featherprobe-media");

test("project listings restrict downloads without changing signed manifests or installed capabilities", async () => {
  const local = await catalog().json(), original = structuredClone(local);
  const listener = {addEventListener(){}};
  let project;
  const paths = [];
  const ui = vm.createContext({
    window:listener, document:{...listener,getElementById:()=>listener}, state:{loggedIn:true},
    api:async path => { paths.push(path); return {...local,project}; }, scheduleRender(){},
  });
  vm.runInContext(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"),ui);
  const manifest = local.plugins.find(p => p.id === load.id);
  const entry = {id:load.id,version:load.version,schema_version:1,enabled:true,descriptor_sha256:manifest.descriptor_sha256};
  const info = (plugins=[],version="0.7.0") => ui.pluginInfo({online:true,hello:{
    arch:"x86_64",agent_version:version,plugins,plugins_reported_at:1,
    capabilities:["plugins_v1","plugin_manage_v1","plugin_install_v1","plugin_generic_v1"],
  }},manifest);
  await ui.pluginCatalog();
  assert.equal(info().action,"install");
  const override = {...load,name:"项目新标题",permissions:[],artifacts:{},min_agent_version:"0.10.0"};
  for (const entries of [[],[override],[{...load,compatible:false}],[{...load,version:"0.1.0"}]]) {
    project = {status:"ok",entries};
    assert.deepEqual(await ui.pluginCatalog(true),original.plugins);
    assert.equal(info().action,null);
    assert.equal(info([{...entry,version:"0.0.1",update_available:true}]).action,null);
    assert.ok(info([entry]).managed && info([entry]).ready);
    assert.equal(info([],"0.10.0").action,entries[0] === override ? "install" : null);
  }
  assert.deepEqual(local,original);
  assert.equal(paths[0],"/api/plugins");
  assert.ok(paths.slice(1).every(url => url === "/api/plugins?refresh=1"));
  project = {status:"failed",entries:null};
  await ui.pluginCatalog();
  assert.equal(info().action,"install");
});

test("catalog polling respects visibility, handles timeouts and ignores the previous login", async () => {
  const local = await catalog().json(), calls = [], statuses = [];
  const listener = {addEventListener(){}};
  let now = Date.now(), timer, visibility, pending, project = {status:"ok",entries:[load]};
  const ui = vm.createContext({
    window:listener, document:{hidden:false,getElementById:()=>listener,
      addEventListener(type,fn) { if (type === "visibilitychange") visibility = fn; },
      removeEventListener(type,fn) { if (type === "visibilitychange" && visibility === fn) visibility = null; }},
    state:{loggedIn:true,view:"servers"}, scheduleRender(){},
    projectUI:{catalogStatus() { statuses.push(vm.runInContext("pluginListingStatus",ui)); }},
    Date:{now:()=>now},
    setTimeout(fn,ms) { assert(!timer); return timer = {fn,ms}; },
    clearTimeout(id) { if (timer === id) timer = null; },
    async api(path,opts) {
      calls.push([path,opts?.method ?? "GET"]);
      if (pending) return pending.promise;
      if (project instanceof Error) throw project;
      return {...local,project};
    },
  });
  const run = source => vm.runInContext(source,ui);
  const tick = ms => {
    assert.equal(timer?.ms,ms);
    now += ms;
    const {fn} = timer;
    timer = null;
    return fn();
  };
  run(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"));
  run("pluginUpdates.start()");
  await ui.pluginCatalog();
  assert.equal(timer.ms,300000);
  ui.document.hidden = true;
  visibility();
  assert.equal(timer,null);
  now += 600000;
  ui.document.hidden = false;
  visibility();
  project = new Error("timeout");
  await tick(0);
  assert.deepEqual(statuses,["ok","failed"]);
  assert.equal(run("pluginListings.size"),1);
  project = {status:"stale",entries:[load]};
  await tick(30000);
  project = {status:"ok",entries:[load,media]};
  await tick(30000);
  assert.equal(run("pluginListings.size"),2);
  assert.equal(calls.length,4);
  pending = Promise.withResolvers();
  const oldRequest = tick(300000);
  run("state.loggedIn=false; pluginUpdates.stop(); catalogRequest=null");
  assert.equal(visibility,null);
  const old = pending;
  pending = null;
  run("state.loggedIn=true; pluginUpdates.start()");
  await ui.pluginCatalog();
  old.resolve({...local,project:{status:"ok",entries:[]}});
  await oldRequest;
  assert.equal(run("pluginListings.size"),2);
  assert.deepEqual(statuses,["ok","failed","stale","ok","ok"]);
  for (project of [{status:"off",entries:null},undefined]) {
    await ui.pluginCatalog();
    assert.equal(statuses.at(-1),"off");
    assert.equal(timer,null);
  }
  assert.ok(calls.every(([path,method]) => path === "/api/plugins" && method === "GET"));
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

test("store shows escaped project copy, respects availability, refreshes and retains a selected server",
  {skip:!chromium && "Requires playwright-core and Chrome"}, async t => {
    const port = 28000 + process.pid % 10000, origin = "http://127.0.0.1:"+port;
    const demo = spawn(process.execPath,["tests/plugin-preview.mjs"],{
      cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
    });
    t.after(() => demo.kill());
    const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
    assert.match(String(ready),/本地演示/);
    const browser = await chromium.launch({channel:"chrome"});
    t.after(() => browser.close());
    const page = await browser.newPage({reducedMotion:"reduce"});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror",e => errors.push(e.message));
    const custom = {...load,name:'<img src="x"> 项目负载',description:"负载 <b>简介</b>",featured:true,
      icon:'"></svg><img src="x">',release_url:"https://example.invalid/",min_agent_version:"0.9.0"};
    const future = {...media,id:"featherprobe-future",category:"tools",icon:"network",name:"新工具",compatible:false,sort_order:5};
    let project = {status:"ok",entries:[{...media,compatible:false},future,custom]};
    let refreshes = 0, unavailable = true;
    await page.route(origin+"/api/plugins*", async route => {
      if (route.request().url().endsWith("?refresh=1")) refreshes++;
      if (unavailable) return route.fulfill({status:503,json:{error:"unavailable"}});
      const local = await (await route.fetch()).json();
      if (project.entries?.[0]?.community) {
        const item = project.entries[0];
        const example = structuredClone(local.plugins.find(p=>p.id===load.id));
        Object.assign(example,{id:item.id,version:item.version,descriptor_sha256:item.community.descriptor_sha256});
        example.icon_sha256 = item.icon_sha256;
        example.metadata.author = "@octocat";
        local.plugins.push(example);
        local.supported.push(item.id);
      }
      await route.fulfill({json:{...local,project}});
    });
    await page.clock.install();
    await page.goto(origin);
    await page.getByText(/读取商店失败/).waitFor();
    unavailable = false;
    await page.clock.fastForward(30100);
    const cards = page.locator("#ps-list article");
    await cards.first().waitFor();
    assert.deepEqual(await cards.locator("h2").allTextContents(),[custom.name,future.name,media.name]);
    assert.equal(await cards.locator("b,img[src=x]").count(),0);
    assert.equal(await cards.locator("button:disabled").count(),2);
    for (const width of [320,375,768,1440]) {
      await page.setViewportSize({width,height:820});
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),"width "+width);
    }
    await page.click("[data-ps=choose]");
    await page.click('[data-install-node="sg"] [data-ps=select-node]');
    project = {status:"ok",entries:[{...custom,name:"目录自动同步"},future]};
    await page.fill("#ps-query","负载");
    await page.clock.fastForward(300100);
    assert.equal(await page.evaluate(() => pluginListings.size),3);
    await page.locator("#ps-query").blur();
    await page.clock.fastForward(30100);
    await cards.first().getByText("目录自动同步",{exact:true}).waitFor();
    assert.equal(await page.inputValue("#ps-query"),"负载");
    await page.fill("#ps-query","");
    assert.equal(refreshes,0);
    await cards.first().locator("[data-ps=detail]").click();
    await page.getByText("需升级 Agent",{exact:true}).waitFor();
    assert.equal(await page.locator("[data-ps=install]").count(),0);
    await page.click("[data-ps=about]");
    project = {status:"ok",entries:[]};
    await page.clock.fastForward(300100);
    assert.equal(await page.evaluate(() => pluginListings.size),2);
    assert.equal(await page.locator("#ps-dialog a").getAttribute("href"),load.release_url);
    await page.click("[data-ps=close]");
    await page.click("[data-ps=back]");
    project = {status:"stale",entries:[load]};
    await page.click("[data-ps=refresh]");
    await page.getByText(/上次验证的目录/).waitFor();
    await page.click("[data-ps=detail]");
    await page.waitForSelector('[data-install-node="sg"] [data-ps=install]');
    await page.click("[data-ps=back]");
    project = {status:"ok",entries:[]};
    await page.click("[data-ps=refresh]");
    await page.getByText("暂时没有上架的插件").waitFor();
    assert.equal(await page.evaluate(() => installedPlugins(state.servers.get("hk")).some(p=>p.id==="featherprobe-load")),true);
    project = {status:"failed",entries:null};
    await page.click("[data-ps=refresh]");
    await page.getByText(/面板内置目录/).waitFor();
    assert.ok(await cards.count() >= 4);
    assert.equal(refreshes,3);
    project = {status:"failed",reason:"legacy_catalog",entries:null};
    await page.clock.fastForward(30100);
    await page.locator(".ps-catalog-notice").filter({hasText:"旧版 NodePulse"}).waitFor();
    assert.ok(await cards.count() >= 4);
    const ipCard = cards.filter({has:page.locator('[data-id="featherprobe-ipquality"]')});
    assert.equal(await ipCard.locator("h2").innerText(),"IP 质量");
    assert.equal(await ipCard.locator(".ps-card-body p").count(),0);
    await ipCard.locator("[data-ps=detail]").click();
    assert.equal(await page.locator(".ps-copy p").count(),0);
    await page.click("[data-ps=about]");
    const details = await page.locator("#ps-dialog").innerText();
    assert.doesNotMatch(details,/scoreip\.net|分享报告会暴露/);
    assert.match(details,/出站 HTTPS/);
    await page.click("[data-ps=close]");
    await page.click("[data-ps=back]");
    assert.equal(await page.locator(".ps-contribute").getAttribute("href"),
      "https://github.com/milo-dev-tools/featherprobe-plugins/blob/main/CONTRIBUTING.md");
    const id = "featherprobe-sample", version = "0.1.0", sha = "a".repeat(40);
    const digest = "a".repeat(64), image = "/api/plugin-icons/"+digest+".svg";
    await page.route(origin+image,route=>route.fulfill({
      contentType:"image/svg+xml",body:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle r="30" cx="32" cy="32"/></svg>',
    }));
    project = {status:"ok",entries:[{...load,id,version,name:"社区测试",min_agent_version:"0.8.1",icon_sha256:digest,
      community:{id,version,author:"octocat",number:7,sha,reviewed_at:"2026-12-22T00:00:00.000Z",descriptor_sha256:"f".repeat(64)}}]};
    await page.click("[data-ps=refresh]");
    await page.getByText("社区认证",{exact:true}).waitFor();
    assert.equal(await cards.locator(".np-logo img").getAttribute("src"),image);
    await cards.locator(".np-logo img").evaluate(img=>img.decode());
    // A new content hash avoids reusing Chrome's already decoded image.
    project.entries[0].icon_sha256 = "b".repeat(64);
    await page.route(origin+"/api/plugin-icons/"+"b".repeat(64)+".svg",route=>route.fulfill({status:404}));
    await page.click("[data-ps=refresh]");
    await cards.locator(".np-logo svg").waitFor({state:"visible"});
    assert.equal(await cards.locator(".np-logo img").count(),0);
    await page.click("[data-ps=detail]");
    await page.click("[data-ps=about]");
    const links=await page.locator("#ps-dialog a").evaluateAll(els=>els.map(el=>el.href));
    assert(links.includes("https://github.com/octocat"));
    assert(links.includes("https://github.com/milo-dev-tools/featherprobe-plugins/tree/"+sha+"/plugins/sample"));
    assert(links.includes("https://github.com/milo-dev-tools/featherprobe-plugins/pull/7"));
    for (const width of [320,375,1280]) {
      await page.setViewportSize({width,height:820});
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth<=innerWidth &&
        document.getElementById("ps-dialog").scrollWidth<=document.getElementById("ps-dialog").clientWidth));
    }
    assert.deepEqual(errors,[]);
  });

test("node actions use the installed signed descriptor while the store offers a newer release", async () => {
  const base = await catalog().json();
  const next = base.plugins.find(item => item.id === load.id);
  const old = {...next,version:"0.1.0",descriptor_sha256:"a".repeat(64)};
  const listener = {addEventListener(){}};
  const ui = vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},
    api:async()=>({...base,previous:[old],project:{status:"ok",entries:[load]}}),scheduleRender(){},
  });
  vm.runInContext(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"),ui);
  const node = {online:true,hello:{arch:"x86_64",agent_version:"0.8.1",plugins_reported_at:1,
    plugins:[{id:old.id,version:old.version,schema_version:1,enabled:true,descriptor_sha256:old.descriptor_sha256}],
    capabilities:["plugins_v1","plugin_manage_v1","plugin_install_v1","plugin_generic_v1"]}};
  await ui.pluginCatalog();
  assert.equal(ui.installedPlugins(node)[0],old);
  assert(ui.pluginInfo(node,old).ready);
  assert.equal(ui.pluginInfo(node,next).action,"update");
  assert.equal(ui.pluginUpdate(node,old.id),next);
  ui.esc = String;
  ui.pluginArtwork = {render:()=>""};
  assert(ui.pluginAvatars(node).includes("新版 v"+next.version));
  vm.runInContext("pluginListings.clear()",ui);
  assert.equal(ui.pluginUpdate(node,old.id),undefined);
  assert(!ui.pluginAvatars(node).includes("新版 v"));
  node.hello.plugins[0].descriptor_sha256 = "b".repeat(64);
  assert(!ui.pluginInfo(node,ui.nodePlugin(node,old.id)).ready);
});
