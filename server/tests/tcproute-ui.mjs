// Signed fixture and loopback browser only. No resolver, live Agent or probe.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import vm from "node:vm";
import {manifest as plugin,routeRows} from "./tcproute-fixture.mjs";
import {permissionProfile} from "../src/plugin-contract.js";

const defaults = Object.fromEntries(Object.entries(plugin.parameters).map(([key,spec])=>[key,spec.default]));
const source = file => readFile(new URL("../public/"+file,import.meta.url),"utf8");

test("TCP route requires a dedicated permission, approved profile and compatible Agent",async () => {
  const listener = {addEventListener(){}};
  let item = plugin, profile = permissionProfile(plugin);
  const ui = vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},scheduleRender(){},
    api:async () => ({plugins:[item],supported:[item.id],permission_profiles:{[item.id]:profile}}),
  });
  vm.runInContext(await source("plugins.js"),ui);
  const info = (agent_version="0.13.0") => ui.pluginInfo({online:true,hello:{arch:"aarch64",agent_version,
    plugins_reported_at:1,capabilities:["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"],
    plugins:[{id:item.id,version:item.version,schema_version:1,enabled:true,descriptor_sha256:item.descriptor_sha256}],
  }},item);
  await ui.pluginCatalog();
  assert(info().ready);
  assert(info("0.12.0").needsUpgrade && !info("0.12.0").ready);
  assert.match(ui.pluginPermissionText(plugin),/Agent 代测 TCP 回程/);
  for (const edit of [
    p=>p.id="featherprobe-alt",p=>p.version="0.1.1",p=>p.permissions=["network.icmp"],
    p=>p.permissions=["network.tcp_connect"],p=>p.permissions.push("network.icmp"),
    p=>p.parameters.ip.choices.push("both"),p=>p.parameters.region.choices.push("dynamic"),
    p=>p.parameters.rounds.maximum++,p=>p.parameters.max_hops.maximum++,
    p=>p.parameters.timeout_ms.maximum++,p=>p.metadata.min_agent_version="0.7.0",
  ]) {
    item=structuredClone(plugin);
    edit(item);
    profile=permissionProfile(item);
    await ui.pluginCatalog(true);
    assert(info().unsupported && !info().ready,String(edit));
  }
  item=plugin;
  profile=null;
  await ui.pluginCatalog(true);
  assert(info().unsupported && !info().ready);
});

const ui = vm.createContext({esc:s=>String(s).replaceAll("&","&amp;").replaceAll("<","&lt;")});
vm.runInContext(await source("plugin-report.js"),ui);
const render = (params,results=routeRows(params)) => ui.pluginReportViews(plugin,{params,report:{results}});

test("visible transit AS paths, registration source, timeouts and terminal status stay separate",()=>{
  const html=render(defaults);
  assert.match(html,/北京 · IPv4 · TCP 80/);
  assert.match(html,/可见 AS 路径有差异/);
  assert.match(html,/AS4134[\s\S]*AS4809[\s\S]*登记地 中国/);
  assert.match(html,/IPtoASN 离线数据/);
  assert.match(html,/\* 未响应/);
  assert.match(html,/建连 1\/2[\s\S]*连接被拒绝/);
  assert.doesNotMatch(html,/GIA|NaN|undefined|丢包率/);
  const params={...defaults,region:"sc",carriers:["cu"],rounds:1,ip:"6"};
  const rows=routeRows(params);
  const last={...rows.at(-1),hop:1,asn:4809,line:"unknown"};
  const terminal=render(params,[last]);
  assert.match(terminal,/四川 · IPv6[\s\S]*未识别骨干网[\s\S]*AS4809/);
  assert.doesNotMatch(terminal,/电信 CN2/);
  assert.match(render({...params,max_hops:3}),/达到跳数上限/);
  for (const edit of [
    r=>r[0].hop++,r=>r[0].round++,r=>r[0].ip="4",r=>r[0].address="<img>",
    r=>r[1].country="x!",r=>r[2].asn=1,r=>r[3].line="cmi",r=>r.at(-1).line="cu4837",
    r=>r.splice(2,1),r=>r.pop(),r=>r.reverse(),
  ]) {
    const invalid=structuredClone(rows);
    edit(invalid);
    assert.throws(()=>render(params,invalid),/invalid_report/,String(edit));
  }
});

test("setup failures and incomplete routes surface their real cause without inventing latency or transit",()=>{
  const params={...defaults,carriers:["ct"],rounds:1};
  const hop={...routeRows(params)[0],address:null,rtt_ms:null};
  for (const [status,hint] of [
    ["no_listener","CAP_NET_RAW"],["unavailable","探测不可用"],["dns_failed","解析失败"],
    ["no_public_address","无公网地址"],["deadline","达到时限"],["unreachable","不可达"],
  ]) {
    const html=render(params,[{...hop,status}]);
    assert(html.includes(hint));
    assert.doesNotMatch(html,/\d\.\d+ ms|AS\d+|建连成功/);
    if (status==="no_listener") assert(html.includes("未探测"));
  }
  const html=render({...params,max_hops:2},[{...hop,status:"unknown"},{...hop,hop:2,status:"timeout"}]);
  assert.match(html,/跳点未知[\s\S]*未响应/);
  assert.equal(html.match(/<li>/g)?.length,2);
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch(e) { if (e.code!=="MODULE_NOT_FOUND") throw e; }

test("loopback TCP report switches carriers, preserves rounds, exports JSON and opens ICMP independently",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=50000+process.pid%9000;
  const origin="http://127.0.0.1:"+port;
  const demo=spawn(process.execPath,["tests/plugin-preview.mjs","--tcproute"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready]=await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1450,height:1140},reducedMotion:"reduce"});
  page.setDefaultTimeout(9000);
  const errors=[], posts=[];
  page.on("pageerror",e=>errors.push(e.message));
  page.on("request",req=>{ if(req.method()==="POST") posts.push(req); });
  await page.route("**/*",route=>route.request().url().startsWith(origin+"/") ? route.continue() : route.abort());
  const screenshot=async name=>{
    if (!process.env.TCP_ROUTE_SCREENSHOTS) return;
    await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
    await page.evaluate(async()=>{document.activeElement.blur(); await document.fonts.ready;});
    await page.screenshot({path:join(process.env.TCP_ROUTE_SCREENSHOTS,name+".png")});
    if (name==="mobile" || name==="ipv6")
      await page.locator(".pr-report").screenshot({path:join(process.env.TCP_ROUTE_SCREENSHOTS,name+"-full.png")});
  };
  const report=page.locator(".pr-tcp-report");
  const budget=page.locator("#pr-tcp-budget");
  const select=key=>page.locator('[aria-controls="pr-tcp-'+key+'"]').click();
  await page.goto(origin);
  await report.waitFor();
  await page.waitForSelector("#pr-run:enabled");
  assert(!await page.isVisible("#pr-share") && await page.isVisible("#pr-automation"));
  assert.match(await budget.innerText(),/最多 144 次/);
  assert.equal(await page.locator("#pr-tcp-ct-round-1 li").count(),7);
  assert(!await page.locator(".pr-raw").evaluate(el=>el.open));
  await screenshot("desktop");
  await select("ct");
  await select("ct-round-2");
  assert(await page.isVisible("#pr-tcp-ct-round-2") && !await page.isVisible("#pr-tcp-ct-round-1"));
  await select("cu");
  await select("cu-round-2");
  assert.match(await report.innerText(),/连接被拒绝/);
  await select("ct");
  assert(await page.isVisible("#pr-tcp-ct-round-2"));
  await select("ct-round-1");
  const [download]=await Promise.all([page.waitForEvent("download"),page.click("#pr-export")]);
  const exported=JSON.parse(await readFile(await download.path(),"utf8"));
  assert.equal(exported.plugin,plugin.id);
  assert.deepEqual(exported.results,routeRows(defaults));
  await page.click("#pr-switch-route");
  await page.waitForSelector(".pr-routes details");
  assert(await page.isVisible("#pr-share") && await page.isVisible("#pr-automation"));
  await page.click("#pr-switch-route");
  await report.waitFor();
  assert.equal(posts.length,0);
  await page.setViewportSize({width:390,height:920});
  await page.click("#pr-report-tab");
  assert(await report.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await screenshot("mobile");
  await page.click("#pr-settings-tab");
  await page.click("#pr-param-carriers .pr-all");
  assert(await page.isDisabled("#pr-run"));
  await page.click("#pr-reset");
  await page.fill("#pr-param-max_hops","26");
  assert.match(await budget.innerText(),/1 至 25/);
  await page.fill("#pr-param-max_hops","25");
  await page.selectOption("#pr-param-rounds","3");
  assert.match(await budget.innerText(),/最多 225 次/);
  await page.selectOption("#pr-param-region","gd");
  await page.check('input[name="pr-ip"][value="6"]');
  await page.fill("#pr-param-timeout_ms","600");
  await page.uncheck('#pr-param-carriers input[value="cu"]');
  assert.match(await budget.innerText(),/最多 150 次/);
  await screenshot("settings");
  await page.click("#pr-run");
  await report.getByText("广东 · IPv6 · TCP 80").waitFor();
  assert.equal(posts.length,1);
  assert.deepEqual(posts[0].postDataJSON().params,{region:"gd",carriers:["ct","cm"],ip:"6",rounds:3,max_hops:25,timeout_ms:600});
  await select("cm");
  await select("cm-round-3");
  assert.match(await report.innerText(),/fd00::1/);
  assert(await report.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await screenshot("ipv6");
  await page.setViewportSize({width:320,height:820});
  assert(await report.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.route("**/api/servers/de/plugin-runs*",route=>route.fulfill({status:403,json:{error:"tcp_route_disabled"}}));
  await page.click("#pr-reload");
  await page.locator("#pr-status").getByText(/FEATHERPROBE_TCP_ROUTE_BROKER=1/).waitFor();
  assert(await page.locator("#pr-status").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.route("**/api/servers/de/plugin-runs*",route=>route.fulfill({status:403,json:{error:"policy_denied"}}));
  await page.click("#pr-reload");
  await page.locator("#pr-status").getByText(/描述摘要是否已通过 Agent 审核/).waitFor();
  assert.equal(posts.length,1);
  assert.deepEqual(errors,[]);
});
