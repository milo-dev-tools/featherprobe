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
    {limits:{...manifest.limits,community_min_interval_sec:0}},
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

const panelFits=async page=>assert.deepEqual(await page.evaluate(()=>{
  const elements=document.querySelectorAll(".pr-region-speed,.rs-site,.rs-direction,.rs-options,.pr-config,#pr-benchmark,.rs-summary,#pr-community-batch,.rs-batch-row");
  return [document.documentElement,...elements].filter(e=>e.clientWidth<e.scrollWidth).map(e=>e.className||e.id);
}),[]);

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
  const fits=()=>panelFits(page);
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

const communityTargets=["community_hk","community_uk","community_us","community_fi"];
const communityFixture=async name=>JSON.parse(await readFile(new URL("../../plugins/regionspeed/"+name+".json",import.meta.url)));

test("community draft requires both capabilities, enforces a single IPv4 download per job and explains pilot failures",async()=>{
  const {testManifest}=await import("./signed-plugin-fixture.mjs");
  const item=await testManifest(await communityFixture("plugin.draft"));
  const listener={addEventListener(){}};
  const browser=vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},scheduleRender(){},
    api:async()=>({plugins:[item],supported:[item.id],permission_profiles:{[item.id]:permissionProfile(item)}}),
  });
  vm.runInContext(await code("plugins.js"),browser);
  await browser.pluginCatalog();
  assert.equal(item.limits.community_min_interval_sec,0);
  assert.equal(browser.regionSpeedPlugin(item),true);
  for (const value of [undefined,"0",30]) {
    item.limits.community_min_interval_sec=value;
    assert.equal(browser.regionSpeedPlugin(item),false);
  }
  item.limits.community_min_interval_sec=0;
  const base=["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"];
  const full=[...base,"plugin_benchmark_v1","plugin_regionspeed_pool_v1"];
  const info=(capabilities,agent_version="0.16.0")=>browser.pluginInfo({online:true,hello:{
    agent_version,capabilities,plugins_reported_at:1,arch:"aarch64",plugins:[{id:plugin,version:item.version,
      enabled:true,schema_version:1,descriptor_sha256:item.descriptor_sha256}],
  }},item);
  assert.equal(info(full).ready,true);
  assert.equal(info(full,"0.15.0").needsUpgrade,true);
  for (const cap of full.slice(-2)) assert.equal(info(full.filter(k=>k!==cap)).needsUpgrade,true);
  const params={...defaults,direction:"download",targets:["community_hk"]};
  for (const change of [{targets:["community_hk","tokyo"]},{targets:["community_hk","community_uk"]},
    {direction:"both"},{direction:"upload"},{ip:"6"}]) assert.equal(ui.regionSpeedPlan({...params,...change}),undefined);
  assert.equal(ui.regionSpeedPlan(params).size,10);
  const ok=await communityFixture("report.community.example");
  assert.match(ui.pluginReportViews(item,{params,report:ok}),/社区测速[\s\S]*香港[\s\S]*167\.772/);
  // Historical targets must still render even when no longer offered by the picker.
  for (const [target,label] of [["community_uk","英国"],["community_us","美国"],["community_fi","芬兰"],["community_sg","新加坡"]]) {
    const country={...params,targets:[target]};
    const countryReport={...ok,results:[{...ok.results[0],target}]};
    const html=ui.pluginReportViews(item,{params:country,report:countryReport});
    assert.match(html,new RegExp(`社区测速[\\s\\S]*${label}[\\s\\S]*167\\.772`));
    assert.throws(()=>ui.pluginReportViews(item,{params,report:countryReport}),/invalid_report/);
  }
  const report=await communityFixture("report.community.busy.example"),row=report.results[0];
  for (const reason of ["pilot_denied","lease_invalid","quota_exceeded","node_busy","pool_unavailable","ticket_rejected","node_limited"]) {
    const ip=["ticket_rejected","node_limited"].includes(reason)?"4":"unknown";
    const show=family=>ui.pluginReportViews(item,{params,report:{...report,results:[{...row,reason,ip:family}]}});
    assert.match(show(ip),/rs-warning/);
    if (reason==="node_busy") {
      assert.match(show(ip),/当前地区已满，可换地区/);
      assert.doesNotMatch(show(ip),/排队|分钟|稍后重试/);
    }
    if (reason==="quota_exceeded") assert.match(show(ip),/剩余额度不足/);
    assert.throws(()=>show(ip==="4"?"unknown":"4"),/invalid_report/);
  }
});

const communityUI={skip:!chromium && "Requires Chrome and playwright-core"};
const communityParams=(target,network_mib=10)=>({targets:[target],ip:"4",direction:"download",network_mib});
const approvalId=n=>"11111111-1111-4111-8111-"+String(n).padStart(12,"0");

async function communityPanel(t) {
  const {testManifest}=await import("./signed-plugin-fixture.mjs");
  const item=await testManifest(await communityFixture("plugin.draft"));
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage({reducedMotion:"reduce"});
  page.setDefaultTimeout(6500);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  t.after(()=>assert.deepEqual(errors,[]));
  await page.route("**/*",route=>{
    errors.push("Unexpected request "+route.request().url());
    return route.abort();
  });
  await page.setContent('<aside id="drawer"><div id="d-plugin-panel"></div></aside><section id="plugin-runner-panel"></section>');
  await page.addScriptTag({content:`
    const $=id=>document.getElementById(id),esc=String,state={loggedIn:true,servers:new Map()};
    const pluginArtwork={render:()=>""},countryFlag=()=>"",scheduleRender=()=>{},fmtDateTime=String;
  `});
  // No Agent, real transfer or remote request. The latest result on load is a
  // community test, with an earlier ordinary run still in its ten-minute window.
  await page.evaluate(({item,profile,ok,busy})=>{
    const node={id:"test",name:"演示节点",online:true,hello:{agent_version:"0.16.0",arch:"x86_64",
      capabilities:["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1","plugin_benchmark_v1","plugin_regionspeed_pool_v1"],
      plugins_reported_at:1,plugins:[{id:item.id,version:item.version,schema_version:1,enabled:true,descriptor_sha256:item.descriptor_sha256}]}};
    state.servers.set(node.id,node);
    const endpoint="/api/servers/test/plugin-runs",filter="?plugin="+item.id;
    let index=0;
    const record=params=>({plugin:item.id,server_id:node.id,created_at:Date.now(),params,
      run_id:"22222222-2222-4222-8222-"+String(++index).padStart(12,"0"),status:"running",
      version:item.version,schema_version:item.schema_version,descriptor_sha256:item.descriptor_sha256});
    window.runs={ordinary_last_start:Date.now()-90000,
      latest:record({targets:["community_hk"],direction:"download",ip:"4",network_mib:10})};
    window.finish=(reason="none")=>{
      const {targets:[target],network_mib}=runs.latest.params;
      const report=structuredClone(reason==="none" || reason==="timeout" ? ok : busy);
      const row=report.results[0];
      Object.assign(row,{target,reason});
      if (reason==="none") row.bytes=network_mib*1048576;
      if (reason==="timeout") Object.assign(row,{status:"partial",samples:1,bytes:Math.ceil(network_mib/3)*1048576});
      Object.assign(runs.latest,{status:"succeeded",finished_at:Date.now(),report});
    };
    finish();
    window.posts=[];
    window.cancels=[];
    window.polls=[];
    window.api=async(path,options={})=>{
      if (path==="/api/plugins") return {plugins:[item],supported:[item.id],permission_profiles:{[item.id]:profile}};
      const byId=endpoint+"/"+runs.latest.run_id;
      if (path===endpoint+filter && !options.body) return structuredClone(runs);
      if (path===byId+filter && !options.body) {
        polls.push(runs.latest.run_id);
        return structuredClone(runs.latest);
      }
      if (path===byId+"/cancel"+filter && options.method==="POST") {
        cancels.push(runs.latest.run_id);
        Object.assign(runs.latest,{status:"cancelled",code:"cancelled",finished_at:Date.now()});
        return structuredClone(runs.latest);
      }
      if (path!==endpoint || options.method!=="POST") throw Error("Unexpected API path "+path);
      const body=JSON.parse(options.body);
      posts.push(body);
      if (body.confirmation==="prepare") {
        if (window.refuse) throw Error(window.refuse);
        const review={plugin:item.id,descriptor_sha256:item.descriptor_sha256,version:item.version,
          confirmation_id:"11111111-1111-4111-8111-"+String(posts.length).padStart(12,"0"),
          server_id:node.id,server_name:node.name,params:structuredClone(body.params),expires_at:Math.ceil(Date.now()/1000)+90,
          budget:{cpu_threads:1,temporary_bytes:0,network_bytes:body.params.network_mib*1048576}};
        await window.onPrepare?.(review);
        return review;
      }
      if (!body.confirm) return {ok:true};
      runs.latest=record(body.params);
      if (window.immediate) runs.latest.finished_at=Date.now();
      return {...structuredClone(runs.latest),started:true};
    };
  },{item,profile:permissionProfile(item),ok:await communityFixture("report.community.example"),
    busy:await communityFixture("report.community.busy.example")});
  for (const script of ["plugins.js","plugin-report.js","plugin-runner.js"]) await page.addScriptTag({content:await code(script)});
  await page.evaluate(id=>nodePlugins.open("test",id),plugin);
  const run=page.locator("#pr-run"),hint=page.locator("#pr-hint"),review=page.locator("#pr-benchmark[open]");
  const pick=name=>page.check('#pr-param-targets input[value="'+name+'"]');
  return {page,run,hint,review,pick};
}

test("only official community downloads bypass the ordinary timer and still require a fresh review",communityUI,async t=>{
  const {page,run,hint,review,pick}=await communityPanel(t);
  const ready=async()=>{
    await page.waitForSelector("#pr-run:enabled");
    assert.match(await hint.innerText(),/单独确认.*无固定间隔.*并发.*额度/);
    assert.doesNotMatch(await hint.innerText(),/下次可测时间|10 分钟|600 秒/);
  };
  await page.waitForSelector("#pr-hint:has-text('下次可测时间')");
  const original=await hint.innerText();
  assert.match(original,/现在可选「社区测速」测下载/);
  assert.ok(await run.isDisabled());
  await pick("community_hk");
  await ready();
  await page.check('#pr-param-ip input[value="4"]');
  await ready();
  await pick("tokyo");
  assert.ok(await run.isDisabled());
  assert.equal(await hint.innerText(),original);
  await pick("community_uk");
  await page.evaluate(()=>{ window.refuse="rate_limited"; });
  await run.click();
  assert.match(await page.innerText("#pr-cost-error"),/可用额度/);
  assert.equal(await review.count(),0);
  await page.evaluate(()=>{ window.refuse=""; });
  await run.click();
  await review.waitFor();
  assert.match(await review.innerText(),/并发名额.*剩余额度/);
  assert.match(await review.innerText(),/每次单独确认 · 无固定间隔/);
  assert.doesNotMatch(await review.innerText(),/10 分钟|600 秒|排队/);
  await page.click("#pr-benchmark-run");
  await page.waitForSelector("#pr-stop:visible");
  assert.ok(await page.isDisabled('#pr-param-targets input[value="community_uk"]'));
  await page.evaluate(()=>$("pr-form").requestSubmit());
  assert.equal(await page.evaluate(()=>posts.length),3);
  await page.evaluate(()=>{ runs.latest.finished_at=Date.now(); });
  await page.click("#pr-reload");
  await ready();
  await run.click();
  await review.waitFor();
  await page.click("#pr-benchmark-cancel");
  await ready();
  const requests=await page.evaluate(()=>posts);
  assert.equal(requests[3].confirmation,"prepare");
  assert.notEqual(requests[2].confirmation_id,requests[4].confirmation_id);
  assert.equal(requests[4].confirm,false);
  await page.click("#pr-reset");
  assert.equal(await hint.innerText(),original);
  assert.ok(await run.isDisabled());
  await page.evaluate(()=>{ runs.ordinary_last_start=0; window.immediate=true; });
  await page.click("#pr-reload");
  await page.waitForSelector("#pr-run:enabled");
  await run.click();
  await review.waitFor();
  assert.match(await review.innerText(),/至少间隔 10 分钟/);
  await page.click("#pr-benchmark-run");
  await page.waitForSelector("#pr-hint:has-text('下次可测时间')");
  const next=await hint.innerText();
  await pick("community_fi");
  await ready();
  await run.click();
  await page.click("#pr-benchmark-run");
  await ready();
  await pick("cloudflare");
  assert.ok(await run.isDisabled());
  assert.equal(await hint.innerText(),next);
});

test("community regions can be combined but never mixed with ordinary sites",communityUI,async t=>{
  const {page,pick,run,review}=await communityPanel(t);
  const values=(suffix=":checked")=>page.locator("#pr-param-targets input"+suffix).evaluateAll(inputs=>inputs.map(i=>i.value));
  assert.deepEqual(await values(""),[...allParams.targets,...communityTargets]);
  assert.deepEqual(await values(),["cloudflare"]);
  assert.doesNotMatch(await page.innerText(".pr-header"),/仅选一个|单选|社区试点/);
  await page.check('#pr-param-ip input[value="6"]');
  await pick("community_us");
  await pick("community_hk");
  assert.deepEqual(await values(),["community_hk","community_us"]);
  assert.ok(await page.isChecked('#pr-param-direction input[value="download"]'));
  assert.ok(await page.isChecked('#pr-param-ip input[value="4"]'));
  for (const option of ["direction input[value=upload]","direction input[value=both]","ip input[value='6']","ip input[value=auto]"])
    assert.ok(await page.isDisabled("#pr-param-"+option));
  await page.uncheck('#pr-param-targets input[value="community_us"]');
  assert.deepEqual(await values(),["community_hk"]);
  await run.click();
  const single=await review.innerText();
  assert.match(single,/调度服务和社区测速点均可见节点出口 IP/);
  assert.match(single,/香港[\s\S]*下载 · IPv4/);
  assert.match(single,/同一出口 IP 每天共享 10 次、合计 500 MiB[\s\S]*满载不扣次数/);
  await page.click("#pr-benchmark-cancel");
  await pick("tokyo");
  assert.deepEqual(await values(),["tokyo"]);
  assert.ok(await page.isEnabled('#pr-param-direction input[value="upload"]'));
  assert.ok(await page.isEnabled('#pr-param-ip input[value="6"]'));
  await page.click("#pr-community-all");
  assert.deepEqual(await values(),communityTargets);
  await page.fill("#pr-param-network_mib","101");
  assert.ok(await run.isDisabled());
  await page.fill("#pr-param-network_mib","100");
  assert.ok(await run.isEnabled());
  assert.match(await page.innerText("#pr-cost-hint"),/4 个地区.*每区 100 MiB.*400 MiB/);
  await page.click("#pr-param-targets .pr-all");
  assert.deepEqual(await values(),allParams.targets);
  await page.click("#pr-community-all");
  await page.click("#pr-community-all");
  assert.deepEqual(await values(),[]);
  assert.ok(await run.isDisabled());
  assert.deepEqual(await page.evaluate(()=>posts),[
    {plugin,confirmation:"prepare",params:communityParams("community_hk")},
    {plugin,confirmation_id:approvalId(1),confirm:false},
  ]);
});

test("one total review starts sequential, independently approved and inspectable community runs",communityUI,async t=>{
  const {page,pick,run,review,hint}=await communityPanel(t);
  for (const file of ["style.css","plugin-runner.css"]) await page.addStyleTag({content:await code(file)});
  await page.setViewportSize({width:320,height:780});
  const initial=await hint.innerText();
  // Use a different order from the checkboxes, including a full site and a partial transfer.
  const cases=[
    ["community_us","美国","none",/成功 3\/3/],
    ["community_hk","香港","node_busy",/当前地区已满/],
    ["community_fi","芬兰","timeout",/部分完成 · 请求超时/],
    ["community_uk","英国","none",/成功 3\/3/],
  ];
  for (const [target] of cases) await pick(target);
  await page.click('#pr-network-presets [data-mib="20"]');
  assert.match(await page.innerText("#pr-cost-hint"),/4 个地区.*每区 20 MiB.*80 MiB/);
  await panelFits(page);
  await run.click();
  const summary=await review.innerText();
  await panelFits(page);
  for (const phrase of ["演示节点","美国 → 香港 → 芬兰 → 英国","下载 · IPv4","每区 20 MiB","80 MiB",
    "4 次额度","出口 IP","离开本页","500 MiB","协议开销"]) assert.ok(summary.includes(phrase),phrase);
  assert.doesNotMatch(summary,/10 分钟|每次单独确认|confirmation_id/);
  assert.deepEqual(await page.evaluate(()=>posts),[
    {plugin,confirmation:"prepare",params:communityParams("community_us",20)},
  ]);
  await page.setViewportSize({width:1280,height:900});
  await page.click("#pr-benchmark-run");
  await page.waitForSelector("#pr-stop:visible");
  assert.equal(await page.innerText("#pr-origin"),"历史结果");
  assert.ok(await page.isDisabled("#pr-community-all"));
  assert.ok(await page.isDisabled("#pr-param-network_mib"));
  await page.evaluate(()=>$("pr-form").requestSubmit());
  await page.click("#pr-reload"); // An unfinished poll must not advance to the next region.
  const batch=page.locator("#pr-community-batch");
  assert.deepEqual(await batch.locator("[data-target]").evaluateAll(rows=>rows.map(r=>r.dataset.target)),cases.map(c=>c[0]));
  const expected=[],ids=[];
  for (const [i,[target,,reason]] of cases.entries()) {
    const params=communityParams(target,20);
    expected.push({plugin,confirmation:"prepare",params},{plugin,confirmation_id:approvalId(2*i+1),confirm:true,params});
    await page.waitForFunction(count=>posts.length>=count || !$("pr-run").disabled,expected.length);
    assert.deepEqual(await page.evaluate(()=>posts),expected);
    assert.equal(await review.count(),0);
    ids.push(await page.evaluate(reason=>{
      finish(reason);
      return runs.latest.run_id;
    },reason));
    // Allow the first transfer to finish by automatic polling. Reload the rest.
    if (i>0) await page.click("#pr-reload");
  }
  await page.waitForSelector("#pr-run:enabled");
  assert.deepEqual(await page.evaluate(()=>[...new Set(polls)]),ids);
  for (const width of [320,390,768,1280]) {
    await page.setViewportSize({width,height:900});
    await panelFits(page);
  }
  for (const [target,label,reason,detail] of cases) {
    await batch.locator('[data-target="'+target+'"] button').click();
    const report=page.locator("#pr-output .pr-region-speed");
    assert.equal(await report.locator(".rs-site").count(),1);
    assert.equal(await report.locator(".rs-place strong").innerText(),label);
    assert.match(await report.innerText(),detail);
    const rows=JSON.parse(await page.textContent("#pr-output .pr-raw pre"));
    assert.deepEqual(rows.map(r=>[r.target,r.reason]),[[target,reason]]);
  }
  await batch.locator("[data-target=community_hk] button").click();
  const [download]=await Promise.all([page.waitForEvent("download"),page.click("#pr-export")]);
  const saved=JSON.parse(await readFile(await download.path(),"utf8"));
  assert.deepEqual(saved,await communityFixture("report.community.busy.example"));
  assert.equal(await page.locator("#pr-automation:visible,#pr-share:visible").count(),0);
  await pick("cloudflare");
  assert.equal(await hint.innerText(),initial);
  assert.ok(await run.isDisabled());
  assert.deepEqual(await page.evaluate(()=>posts),expected);
});

async function approveBatch(page) {
  await page.click("#pr-run");
  await page.click("#pr-benchmark-run");
  await page.waitForSelector("#pr-stop:visible");
}

async function finishRegion(page,target,reason="none") {
  await page.waitForFunction(target=>runs.latest.status==="running" &&
    runs.latest.params.targets[0]===target || !$("pr-run").disabled,target);
  assert.deepEqual(await page.evaluate(()=>[runs.latest.status,runs.latest.params]),["running",communityParams(target)]);
  await page.evaluate(reason=>finish(reason),reason);
  await page.click("#pr-reload");
}

test("a quota refusal in Finland explains the skipped UK run until a single UK retest is submitted",communityUI,async t=>{
  const {page,pick,run,review}=await communityPanel(t);
  const targets=["community_hk","community_us","community_fi","community_uk"];
  for (const target of targets) await pick(target);
  await approveBatch(page);
  await finishRegion(page,"community_hk");
  await finishRegion(page,"community_us");
  await finishRegion(page,"community_fi","quota_exceeded");
  await page.waitForSelector("#pr-run:enabled");

  const expected=targets.slice(0,3).flatMap((target,i)=>{
    const params=communityParams(target);
    return [{plugin,confirmation:"prepare",params},{plugin,confirmation_id:approvalId(2*i+1),confirm:true,params}];
  });
  assert.deepEqual(await page.evaluate(()=>posts),expected);
  const batch=page.locator("#pr-community-batch");
  const summary=await batch.getByRole("status").innerText();
  assert.match(summary,/成功 2\/4/);
  assert.match(summary,/未测得 1/);
  assert.match(summary,/未运行 1/);
  assert.match(await batch.locator("[data-target=community_fi]").innerText(),/额度/);
  const uk=batch.locator("[data-target=community_uk]");
  assert.match(await uk.innerText(),/未运行/);
  assert.match(await uk.innerText(),/芬兰申请时额度不足/);
  assert.match(await page.innerText("#pr-output"),/没有扣减本次额度[\s\S]*10 次[\s\S]*500 MiB[\s\S]*北京时间 08:00/);
  await page.setViewportSize({width:320,height:920});
  await panelFits(page);
  assert.equal(await uk.getByRole("button").count(),0);

  // A change of selection or a declined confirmation must keep the prior result.
  for (const target of targets.slice(0,3)) await page.uncheck('#pr-param-targets input[value="'+target+'"]');
  await run.click();
  await review.waitFor();
  assert.ok(await uk.isVisible());
  await page.click("#pr-benchmark-cancel");
  await page.waitForSelector("#pr-run:enabled");
  assert.ok(await uk.isVisible());
  await approveBatch(page);
  assert.equal(await batch.isVisible(),false);
  const params=communityParams("community_uk");
  assert.deepEqual(await page.evaluate(()=>posts.slice(6)),[
    {plugin,confirmation:"prepare",params},{plugin,confirmation_id:approvalId(7),confirm:false},
    {plugin,confirmation:"prepare",params},{plugin,confirmation_id:approvalId(9),confirm:true,params},
  ]);
  await finishRegion(page,"community_uk");
  await page.waitForSelector("#pr-run:enabled");
  assert.equal(await batch.isVisible(),false);
  assert.match(await page.innerText("#pr-output"),/英国[\s\S]*成功 3\/3/);
});

test("a Hong Kong outage allows the UK to run but an authorization refusal stops the batch",communityUI,async t=>{
  const {page,pick}=await communityPanel(t);
  await pick("community_hk");
  await pick("community_uk");
  const batch=page.locator("#pr-community-batch");
  const uk=batch.locator("[data-target=community_uk]");
  await approveBatch(page);
  await finishRegion(page,"community_hk","pool_unavailable");
  await finishRegion(page,"community_uk");
  await page.waitForSelector("#pr-run:enabled");
  assert.deepEqual(await page.evaluate(()=>posts.filter(p=>p.confirm).map(p=>p.params.targets[0])),
    ["community_hk","community_uk"]);
  assert.match(await batch.locator("[data-target=community_hk]").innerText(),/不可用/);
  assert.match(await uk.innerText(),/167\.772 Mbps/);

  await approveBatch(page);
  await finishRegion(page,"community_hk","pilot_denied");
  await page.waitForSelector("#pr-run:enabled");
  const params=communityParams("community_hk");
  assert.deepEqual(await page.evaluate(()=>posts.slice(4)),[
    {plugin,confirmation:"prepare",params},{plugin,confirmation_id:approvalId(5),confirm:true,params},
  ]);
  assert.match(await uk.innerText(),/未运行/);
  assert.equal(await uk.getByRole("button").count(),0);
});

test("declining, stopping later regions and cancelling the active run have distinct effects",communityUI,async t=>{
  const {page,run}=await communityPanel(t);
  await page.click("#pr-community-all");
  await run.click();
  await page.click("#pr-benchmark-cancel");
  await page.waitForSelector("#pr-run:enabled");
  assert.deepEqual(await page.evaluate(()=>posts),[
    {plugin,confirmation:"prepare",params:communityParams("community_hk")},
    {plugin,confirmation_id:approvalId(1),confirm:false},
  ]);

  await approveBatch(page);
  await page.click("#pr-community-stop");
  assert.equal(await page.evaluate(()=>runs.latest.status),"running");
  await page.evaluate(()=>finish());
  await page.click("#pr-reload");
  await page.waitForSelector("#pr-run:enabled");
  assert.deepEqual(await page.evaluate(()=>cancels),[]);
  assert.equal(await page.evaluate(()=>posts.length),4);
  assert.match(await page.innerText("#pr-output"),/香港[\s\S]*167\.772/);

  await approveBatch(page);
  const active=await page.evaluate(()=>runs.latest.run_id);
  await page.click("#pr-stop");
  await page.waitForSelector("#pr-run:enabled");
  assert.deepEqual(await page.evaluate(()=>cancels),[active]);
  assert.equal(await page.evaluate(()=>posts.length),6);
  assert.deepEqual(await page.evaluate(()=>posts.filter(p=>p.confirm).map(p=>p.confirmation_id)),[approvalId(3),approvalId(5)]);
});

test("an invalid next approval or a shared quota failure stops further community submissions",communityUI,async t=>{
  const {page}=await communityPanel(t);
  await page.click("#pr-community-all");
  for (const issue of ["budget","params","reused","quota_exceeded"]) {
    await page.evaluate(()=>{ window.onPrepare=null; posts.length=0; });
    await approveBatch(page);
    await page.evaluate(issue=>{
      window.onPrepare=review=>{
        if (issue==="budget") review.budget.network_bytes++;
        if (issue==="params") review.params.targets=["community_us"];
        if (issue==="reused") review.confirmation_id=posts[1].confirmation_id;
      };
      finish(issue==="quota_exceeded" ? issue : "none");
    },issue);
    await page.click("#pr-reload");
    await page.waitForSelector("#pr-run:enabled");
    const requests=await page.evaluate(()=>posts);
    assert.equal(requests.filter(r=>r.confirm).length,1,issue);
    if (issue==="quota_exceeded") {
      assert.equal(requests.length,2);
      assert.match(await page.innerText("#pr-output"),/剩余额度不足/);
    } else {
      assert.deepEqual(requests[2],{plugin,confirmation:"prepare",params:communityParams("community_uk")});
      assert.deepEqual(requests[3],{plugin,confirm:false,confirmation_id:approvalId(issue==="reused"?1:3)});
      assert.equal(requests.length,4);
    }
  }
});

test("leaving the panel invalidates even an in-flight approval for a later region",communityUI,async t=>{
  const {page,pick}=await communityPanel(t);
  await pick("community_fi");
  await pick("community_uk");
  await approveBatch(page);
  await page.evaluate(()=>{
    window.onPrepare=()=>new Promise(resolve=>{ window.release=resolve; });
    finish();
  });
  await page.click("#pr-reload");
  await page.waitForFunction(()=>!!window.release);
  await page.evaluate(async id=>{
    nodePlugins.close();
    await nodePlugins.open("test",id);
    release();
  },plugin);
  await page.waitForFunction(()=>posts.length>=4);
  assert.deepEqual(await page.evaluate(()=>posts),[
    {plugin,confirmation:"prepare",params:communityParams("community_fi")},
    {plugin,confirm:true,confirmation_id:approvalId(1),params:communityParams("community_fi")},
    {plugin,confirmation:"prepare",params:communityParams("community_uk")},
    {plugin,confirm:false,confirmation_id:approvalId(3)},
  ]);
  assert.equal(await page.locator("#pr-community-batch:visible").count(),0);
  assert.ok(await page.isChecked('#pr-param-targets input[value="cloudflare"]'));
  assert.deepEqual(await page.evaluate(()=>cancels),[]);
});

test("a mismatched report or pagehide cannot advance to another region",communityUI,async t=>{
  const {page}=await communityPanel(t);
  await page.click("#pr-community-all");
  for (const issue of ["target","descriptor","pagehide"]) {
    await page.evaluate(()=>{ posts.length=0; });
    await approveBatch(page);
    await page.evaluate(issue=>{
      if (issue==="pagehide") window.dispatchEvent(new PageTransitionEvent("pagehide"));
      finish();
      if (issue==="target") runs.latest.report.results[0].target="community_uk";
      if (issue==="descriptor") runs.latest.descriptor_sha256="0".repeat(64);
    },issue);
    if (issue!=="pagehide") await page.click("#pr-reload");
    await page.waitForSelector("#pr-run:enabled");
    assert.equal(await page.evaluate(()=>posts.length),2,issue);
    assert.equal(await page.locator("#pr-community-batch [data-target] button").count(),issue==="pagehide" ? 1 : 0);
    assert.deepEqual(await page.evaluate(()=>cancels),[]);
  }
});
