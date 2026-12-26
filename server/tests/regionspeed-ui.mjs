// Offline profiles, synthetic transfers and a loopback preview only.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import vm from "node:vm";
import {permissionProfile} from "../src/plugin-contract.js";
import {regionAllocation} from "../src/regionspeed.js";
import {manifest,sample,allParams,regionRows} from "./regionspeed-fixture.mjs";

const plugin=manifest.id;
const defaults={targets:["cloudflare"],direction:"both",ip:"auto",network_mib:10};
const code=filename=>readFile(new URL("../public/"+filename,import.meta.url),"utf8");
const ui=vm.createContext({esc:String,pluginIcon:()=>""});
vm.runInContext(await code("plugin-report.js"),ui);
const render=(params,results=regionRows(params))=>ui.pluginReportViews(manifest,{params,report:{...sample,results}});

test("only the reviewed network-only release and Agent capability can run this profile",async()=>{
  const listener={addEventListener(){}};
  const base=["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"];
  const capabilities=[...base,"plugin_benchmark_v1"];
  const entry={id:plugin,version:manifest.version,enabled:true,schema_version:1,descriptor_sha256:manifest.descriptor_sha256};
  let item=manifest,profile=permissionProfile(item);
  const browser=vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},scheduleRender(){},
    api:async()=>({plugins:[item],supported:[item.id],permission_profiles:{[item.id]:profile}}),
  });
  vm.runInContext(await code("plugins.js"),browser);
  const info=(plugins=[entry],extra={})=>browser.pluginInfo({online:true,hello:{
    agent_version:"0.13.0",capabilities,plugins_reported_at:1,arch:"aarch64",plugins,...extra,
  }},item);
  await browser.pluginCatalog();
  assert.equal(info().ready,true);
  assert.equal(info([]).action,"install");
  assert.equal(info([entry],{capabilities:base}).needsUpgrade,true);
  assert.equal(info([entry],{agent_version:"0.12.0"}).ready,false);
  assert.equal(info([{...entry,descriptor_sha256:"a".repeat(64)}]).ready,false);
  for (const change of [{version:"0.1.1"},{id:"featherprobe-other"},{cache_ttl_sec:30},{category:"system"},
    {permissions:["network.bulk","network.https"]},{permissions:["network.https"]},{cost:null},
    {cost:{network_bytes:500*1048576}},{limits:{...manifest.limits,min_interval_sec:60}},
    {parameters:{...manifest.parameters,targets:{...manifest.parameters.targets,default:["tokyo"]}}},
    {parameters:{...manifest.parameters,network_mib:{...manifest.parameters.network_mib,maximum:500}}}]) {
    item={...manifest,...change};
    profile=permissionProfile(item);
    await browser.pluginCatalog(true);
    assert.equal(info().unsupported,true);
    assert.equal(info([]).action,null);
  }
  item=manifest;
  for (profile of [null,{...permissionProfile(item),high_cost:false},{...permissionProfile(item),descriptor_sha256:"b".repeat(64)}]) {
    await browser.pluginCatalog(true);
    assert.equal(info().unsupported,true);
  }
});

test("all selectable limits match the Hub allocation for one and two directions",()=>{
  for (let network_mib=10;network_mib<=100;network_mib++) {
    for (let n=1;n<=7;n++) for (const direction of ["both","upload","download"]) {
      const params={targets:allParams.targets.slice(0,n),ip:"auto",network_mib,direction};
      const plan=ui.regionSpeedPlan(params),hub=regionAllocation(params);
      if (!hub) {
        assert.equal(plan.size,0);
        continue;
      }
      assert.equal(plan.size,hub.per);
      assert.equal(plan.samples,hub.samples);
      assert.equal(plan.total,hub.per*n*hub.dirs.length);
      assert.ok(plan.total<=network_mib);
    }
  }
  for (const change of [{network_mib:101},{network_mib:9},{network_mib:10.5},{ip:"both"},
    {direction:"?"},{targets:[]},{targets:["x"]},{targets:["cloudflare","cloudflare"]}])
    assert.equal(ui.regionSpeedPlan({...defaults,...change}),undefined);
});

test("reports separate anycast, global and domestic sites and show actual per-direction bytes",()=>{
  const mixed=regionRows(allParams,{mixed:true});
  const html=render(allParams,mixed);
  assert.equal((html.match(/class="rs-site"/g)||[]).length,7);
  assert.equal((html.match(/本机未配置测速点/g)||[]).length,1);
  for (const text of ["自动就近","全球固定地点","国内固定地点","Cloudflare","东京","洛杉矶","华北","华南",
    "部分完成 · 请求超时","2.18 MiB","成功 2/3","587.31","IPv6","35 / 42","协议开销"]) assert.ok(html.includes(text),text);
  assert.doesNotMatch(html,/undefined|NaN|Infinity|pr-table|0 Mbps|测速总分/);
  const only={...defaults,ip:"6",direction:"upload",targets:["tokyo"]};
  const single=render(only);
  assert.equal((single.match(/class="rs-direction"/g)||[]).length,1);
  assert.match(single,/data-direction="upload"/);
  assert.doesNotMatch(single,/data-direction="download"|Cloudflare|国内固定地点/);
  assert.match(render(defaults,sample.results),/186\.414/);
  const bad=regionRows(only);
  Object.assign(bad[0],{samples:0,status:"failed",reason:"transfer_failed",bytes:512,mbps:null});
  assert.match(render(only,bad),/未测得[\s\S]*512 B[\s\S]*传输中断/);
  for (const change of [{reason:"<img>"},{status:"ok"},{samples:4},{ip:"4"},{bytes:11*1048576},{elapsed_ms:0},
    {ip:"unknown",reason:"unavailable",bytes:0},{reason:"dns_failed"},
    {target:"<script>"},{direction:"download"},{mbps:12}])
    assert.throws(()=>render(only,[{...bad[0],...change}]),/invalid_report/);
  assert.throws(()=>render(allParams,mixed.slice(0,-1)),/invalid_report/);
  assert.throws(()=>render(allParams,mixed.toReversed()),/invalid_report/);
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code!=="MODULE_NOT_FOUND") throw e; }

test("local panel requires a matching one-use confirmation and allows cancellation",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=35000+process.pid%10000;
  const origin="http://127.0.0.1:"+port;
  const demo=spawn(process.execPath,["tests/plugin-preview.mjs","--regionspeed"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready]=await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const desktop={width:1440,height:1120},mobile={width:390,height:900};
  const context=await browser.newContext({viewport:desktop,reducedMotion:"reduce"});
  context.setDefaultTimeout(6500);
  const errors=[],submissions=[],reviews=[];
  const endpoint=origin+"/api/servers/jp/plugin-runs";
  let corrupt,ageCancelled=false;
  context.on("weberror",e=>errors.push(e.error().message));
  await context.route("**/*",async route=>{
    const request=route.request();
    if (!request.url().startsWith(origin+"/") || /\/api\/.*\/(?:plugin-shares|automation)/.test(request.url())) {
      errors.push("Unexpected request "+new URL(request.url()).pathname);
      return route.abort();
    }
    if (ageCancelled && request.method()==="GET" && request.url()===endpoint+"?plugin="+plugin) {
      // Only the in-memory cancelled job is advanced beyond the cooldown.
      const response=await route.fetch(),json=await response.json();
      if (json.latest?.status==="cancelled") json.latest.created_at-=610000;
      return route.fulfill({response,json});
    }
    if (request.method()==="POST" && request.url()===endpoint) {
      const body=request.postDataJSON();
      submissions.push(body);
      if (body.confirmation==="prepare") {
        const response=await route.fetch(),plan=await response.json();
        reviews.push(plan);
        if (corrupt) corrupt(plan);
        return route.fulfill({response,json:plan});
      }
    }
    return route.continue();
  });
  const shot=async(name,view,opts={})=>{
    if (process.env.REGIONSPEED_SCREENSHOTS)
      await view.screenshot({path:join(process.env.REGIONSPEED_SCREENSHOTS,name+".png"),...opts});
  };
  const page=await context.newPage();
  const fits=async()=>assert.deepEqual(await page.evaluate(()=>{
    const elements=document.querySelectorAll(".pr-region-speed,.rs-site,.rs-direction,.rs-options,.pr-config,#pr-benchmark,.rs-summary");
    return [document.documentElement,...elements].filter(e=>e.clientWidth<e.scrollWidth).map(e=>e.className||e.id);
  }),[]);
  await page.addInitScript(() => localStorage.setItem("np-theme","light"));
  await page.goto(origin);
  await page.waitForSelector(".pr-region-speed");
  await page.waitForSelector("#pr-run:enabled");
  await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
  assert.equal(submissions.length,0);
  assert.equal(await page.locator(".rs-site").count(),7);
  assert.equal(await page.locator("#pr-automation:visible,#pr-share:visible,#pr-refresh,.pr-raw[open]").count(),0);
  assert.equal(await page.locator("#pr-param-targets input:checked").count(),1);
  assert.ok(await page.isChecked('#pr-param-targets input[value="cloudflare"]'));
  assert.match(await page.locator("#pr-cost-hint").innerText(),/1 个地点 × 2 个方向.+5 MiB.+3 个样本/);
  assert.match(await page.locator("#pr-fields").innerText(),/已获授权的 LibreSpeed/);
  assert.match(await page.locator(".pr-region-speed").innerText(),/本机未配置测速点/);
  await page.click("#pr-origin");
  await fits();
  await shot("desktop",page,{fullPage:true});
  await page.click("#np-theme");
  await page.waitForSelector("html.dark");
  await shot("dark",page.locator(".pr-report"));
  await page.click("#np-theme");
  for (const width of [320,375,520,768,960,1100,1280,390]) {
    await page.setViewportSize({width,height:900});
    if (await page.isVisible("#pr-report-tab")) await page.click("#pr-report-tab");
    await fits();
  }
  await shot("mobile",page,{fullPage:true});
  await page.click("#pr-settings-tab");
  await page.click("#pr-param-targets .pr-all");
  assert.ok(await page.isDisabled("#pr-run"));
  assert.match(await page.locator("#pr-cost-hint").innerText(),/至少需要 14 MiB/);
  await page.fill("#pr-param-network_mib","101");
  assert.ok(await page.isDisabled("#pr-run"));
  await page.click('#pr-network-presets [data-mib="50"]');
  await page.mouse.move(0,0);
  await fits();
  assert.match(await page.locator("#pr-cost-hint").innerText(),/合计最多传输 42 MiB/);
  await shot("settings-mobile",page,{fullPage:true});
  const dialog=page.locator("#pr-benchmark[open]");
  const run=page.locator("#pr-run");
  await run.click();
  await dialog.waitFor();
  assert.deepEqual(submissions,[{plugin,confirmation:"prepare",params:{...allParams,network_mib:50}}]);
  const reviewText=await dialog.innerText();
  for (const phrase of ["分地区测速","自动就近","东京","华东","42 MiB","50 MiB","协议开销","出口 IP","10 分钟","不缓存"])
    assert.ok(reviewText.includes(phrase),phrase);
  assert.doesNotMatch(reviewText,/硬件测评|CPU|磁盘|confirmation_id/);
  assert.equal(await page.evaluate(()=>document.activeElement.id),"pr-benchmark-cancel");
  await shot("confirm-mobile",page);
  for (const width of [320,768,1440]) {
    await page.setViewportSize({width,height:760});
    await fits();
  }
  await page.setViewportSize(desktop);
  await shot("confirm",page);
  const cancelled=page.waitForResponse(r=>r.url()===endpoint && r.request().postDataJSON().confirm===false);
  await page.keyboard.press("Escape");
  await page.waitForSelector("#pr-run:enabled");
  await cancelled;
  assert.deepEqual(submissions.at(-1),{plugin,confirmation_id:reviews.at(-1).confirmation_id,confirm:false});
  assert.equal(submissions.filter(s=>s.confirm===true).length,0);
  for (const change of [r=>r.budget.network_bytes++,r=>r.params.direction="upload",r=>r.descriptor_sha256="0".repeat(64)]) {
    corrupt=change;
    await run.click();
    await page.waitForSelector("#pr-cost-error:visible");
    assert.equal(await dialog.count(),0);
    assert.equal(submissions.filter(s=>s.confirm===true).length,0);
    await page.waitForSelector("#pr-run:enabled");
  }
  corrupt=null;
  await page.click("#pr-reset");
  await page.check('#pr-param-targets input[value="tokyo"]');
  await page.check('#pr-param-direction input[value="upload"]');
  await page.check('#pr-param-ip input[value="6"]');
  await run.click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(),/上传 · IPv6/);
  await page.evaluate(()=>document.querySelector("#pr-param-network_mib").value="100");
  await page.click("#pr-benchmark-run");
  await page.waitForSelector("#pr-cost-error:visible");
  assert.equal(submissions.filter(s=>s.confirm===true).length,0);
  await page.waitForSelector("#pr-run:enabled");
  await run.click();
  await dialog.waitFor();
  const review=reviews.at(-1);
  await page.click("#pr-benchmark-run");
  await page.waitForSelector("#pr-stop:visible");
  assert.deepEqual(submissions.filter(s=>s.confirm===true),[{plugin,confirm:true,
    confirmation_id:review.confirmation_id,params:{...defaults,targets:["cloudflare","tokyo"],network_mib:100,direction:"upload",ip:"6"}}]);
  await page.click("#pr-stop");
  await page.waitForSelector("#pr-stop",{state:"hidden"});
  assert.match(await page.locator("#pr-hint").innerText(),/下次可测时间/);
  assert.ok(await run.isDisabled());
  ageCancelled=true;
  await page.click("#pr-reload");
  await page.waitForSelector("#pr-run:enabled");
  await page.click("#pr-reset");
  await page.check('#pr-param-direction input[value="download"]');
  await run.click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(),/下载 · 自动/);
  await page.click("#pr-benchmark-run");
  await page.waitForFunction(()=>document.querySelectorAll(".pr-region-speed .rs-direction").length===1);
  assert.equal(await page.locator('.rs-direction[data-direction="download"]').count(),1);
  assert.match(await page.locator(".pr-region-speed").innerText(),/成功 3\/3/);
  assert.ok(await run.isDisabled());
  assert.deepEqual(errors,[]);
});
