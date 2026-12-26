// The fixture returns synthetic rows. No outbound HTTP, DNS or UDP probe.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import vm from "node:vm";
import {permissionProfile} from "../src/plugin-contract.js";
import {manifest,sample,allParams,netdiagRows} from "./netdiag-fixture.mjs";

const id=manifest.id;
const local={checks:["local"],ip:"both"};
const code=file=>readFile(new URL("../public/"+file,import.meta.url),"utf8");
const ui=vm.createContext({esc:String,pluginIcon:()=>""});
vm.runInContext(await code("plugin-report.js"),ui);
const render=(params,results=netdiagRows(params))=>ui.pluginReportViews(manifest,{params,report:{...sample,results}});

test("only the approved local-by-default profile has STUN access on compatible nodes",async()=>{
  const listener={addEventListener(){}};
  const capabilities=["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"];
  const entry={id,version:manifest.version,enabled:true,schema_version:1,descriptor_sha256:manifest.descriptor_sha256};
  let item=manifest,profile=permissionProfile(item);
  const panel=vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},scheduleRender(){},
    api:async()=>({plugins:[item],supported:[item.id],permission_profiles:{[item.id]:profile}}),
  });
  vm.runInContext(await code("plugins.js"),panel);
  const info=(plugins=[entry],extra={})=>panel.pluginInfo({online:true,hello:{
    agent_version:"0.13.0",capabilities,plugins_reported_at:1,arch:"aarch64",plugins,...extra,
  }},item);
  await panel.pluginCatalog();
  assert.equal(info().ready,true);
  assert.equal(info([]).action,"install");
  assert.match(panel.pluginPermissionText(item),/系统只读.+出站 HTTPS.+STUN（UDP）/);
  assert.equal(info([entry],{capabilities:["plugins_v1"]}).needsUpgrade,true);
  assert.equal(info([entry],{agent_version:"0.12.0"}).ready,false);
  assert.equal(info([{...entry,descriptor_sha256:"a".repeat(64)}]).ready,false);
  const params=item.parameters;
  for (const change of [{id:"featherprobe-other"},{version:"0.1.1"},{name:"x"},{category:"system"},{cache_ttl_sec:0},
    {cost:{}},{permissions:["network.stun"]},{permissions:["system.read","network.https"]},
    {limits:{...manifest.limits,timeout_sec:120}},{permissions:[...manifest.permissions,"network.bulk"]},
    {parameters:{...params,checks:{...params.checks,default:["local","nat"]}}},
    {parameters:{...params,checks:{...params.checks,choices:["local","bgp","nat","other"]}}},
    {parameters:{...params,ip:{...params.ip,default:"4"}}}]) {
    item={...manifest,...change};
    profile=permissionProfile(item);
    await panel.pluginCatalog(true);
    assert.equal(info().unsupported,true);
    assert.equal(info([]).action,null);
  }
  item=manifest;
  for (profile of [null,{...permissionProfile(item),tier:"advanced"},{...permissionProfile(item),descriptor_sha256:"a".repeat(64)}]) {
    await panel.pluginCatalog(true);
    assert.equal(info().unsupported,true);
  }
});

test("Linux settings, BGP candidates and UDP mapping each stay within their evidence",()=>{
  const settings=render(local,sample.results);
  assert.match(settings,/procfs[\s\S]*默认拥塞控制[\s\S]*bbr[\s\S]*reno[\s\S]*cubic[\s\S]*qdisc[\s\S]*fq/);
  assert.doesNotMatch(settings,/ipify|RIPEstat|IPv4|IPv6|STUN|上游|NAT/);
  const full=render(allParams);
  for (const label of ["起源 AS24940","72 条有效路径","AS1299","32 条","AS3356","AS2914","起源 AS13335",
    "未找到相邻 AS","不能证明商业关系","观察到转换","两点一致","Google · 有效应答 1/2","未观察到转换",
    "无法比较映射","无法据此判定 NAT 类型"]) assert.ok(full.includes(label),label);
  assert.doesNotMatch(full,/undefined|NaN|Infinity|pr-table|锥型|对称型|公网直连|\d+\.\d+\.\d+\.\d+/);
  assert.ok(full.indexOf("AS1299")<full.indexOf("AS3356"));
  const subset=render({checks:["nat","bgp"],ip:"4"});
  assert.ok(subset.indexOf("NAT 映射")<subset.indexOf("BGP 路径"));
  assert.doesNotMatch(subset,/procfs|IPv6/);
});

test("single replies, changed mappings, unknown measurements and per-source failures remain distinct",()=>{
  const p={checks:["nat"],ip:"4"};
  const [nat]=netdiagRows(p);
  const show=changes=>render(p,[{...nat,...changes}]);
  assert.match(show({mapping:"changed"}),/两点不同/);
  assert.match(show({status:"partial",source:"cloudflare",samples:1,reason:"single_reply",mapping:"unknown"}),
    /Cloudflare · 有效应答 1\/2[\s\S]*观察到转换[\s\S]*未知/);
  const incomparable=show({status:"partial",reason:"source_changed",translation:"unknown",mapping:"unknown"});
  assert.doesNotMatch(incomparable,/观察到转换|两点一致|两点不同/);
  const absent=show({status:"unavailable",samples:0,reason:"no_reply",translation:"unknown",mapping:"unknown"});
  assert.match(absent,/未收到有效应答/);
  assert.doesNotMatch(absent,/观察到转换|两点一致|两点不同/);
  const bgp={checks:["bgp"],ip:"6"};
  for (const [source,reason,expect] of [["ipify","timeout",/ipify · 请求超时/],
    ["ripe","multiple_origins",/RIPEstat · .*多个起源/],["ripe","rate_limited",/RIPEstat · 请求受限/]]) {
    const report=render(bgp,[{...netdiagRows(bgp)[0],status:"unavailable",source,reason,asn:null,samples:0}]);
    assert.match(report,expect);
    assert.doesNotMatch(report,/AS13335|nd-neighbor/);
  }
  const rows=netdiagRows(local);
  Object.assign(rows[0],{value:null,status:"unavailable",reason:"denied"});
  assert.match(render(local,rows),/无权读取/);
});

test("reject addresses, injected labels, impossible observations and mixed-up rows",()=>{
  for (const [index,change] of [
    [0,{value:"198.51.100.7"}],[0,{value:"<img src=x>"}],[0,{value:"reno cubic"}],[1,{value:"reno reno"}],
    [2,{value:"fq:1234"}],[3,{asn:64512}],[4,{samples:80}],[5,{asn:1299}],[4,{rank:3}],
    [4,{samples:8}],[5,{samples:12}],[1,{value:null,status:"unavailable",reason:"no_reply"}],
    [7,{source:"ipify",status:"unavailable",reason:"no_route",asn:null,samples:0}],
    [8,{status:"unavailable",reason:"tls_error",translation:"unknown",mapping:"unknown",samples:0}],
    [7,{source:"ipify"}],[8,{translation:"unchanged",mapping:"changed"}],[9,{mapping:"changed"}],
    [9,{source:"stun"}],[9,{value:"2001:db8::1"}],
  ]) {
    const rows=netdiagRows(allParams);
    Object.assign(rows[index],change);
    assert.throws(()=>render(allParams,rows),/invalid_report/);
  }
  assert.throws(()=>render(local,netdiagRows(allParams)),/invalid_report/);
  assert.throws(()=>render(allParams,netdiagRows(allParams).slice(0,-1)),/invalid_report/);
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code!=="MODULE_NOT_FOUND") throw e; }

test("loopback panel requires manual external selections, explains disclosure and never offers sharing or schedules",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=38000+process.pid%10000;
  const origin="http://127.0.0.1:"+port;
  const demo=spawn(process.execPath,["tests/plugin-preview.mjs","--netdiag"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready]=await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const desktop={width:1440,height:1030},mobile={width:390,height:900};
  const context=await browser.newContext({viewport:desktop,reducedMotion:"reduce"});
  context.setDefaultTimeout(6500);
  const errors=[],submissions=[];
  const endpoint=origin+"/api/servers/jp/plugin-runs";
  context.on("weberror",e=>errors.push(e.error().message));
  await context.route("**/*",route=>{
    const request=route.request();
    if (!request.url().startsWith(origin+"/") || /\/api\/.*\/(?:plugin-shares|automation)/.test(request.url())) {
      errors.push("Unexpected request "+new URL(request.url()).pathname);
      return route.abort();
    }
    if (request.method()==="POST" && request.url()===endpoint) submissions.push(request.postDataJSON());
    return route.continue();
  });
  const shot=async(name,view,opts={})=>{
    if (process.env.NETDIAG_SCREENSHOTS)
      await view.screenshot({path:join(process.env.NETDIAG_SCREENSHOTS,name+".png"),...opts});
  };
  const page=await context.newPage();
  const fits=async()=>assert.deepEqual(await page.evaluate(()=>{
    const elements=document.querySelectorAll(".pr-netdiag,.nd-family,.nd-local,.nd-neighbor,.pr-config,.nd-checks");
    return [document.documentElement,...elements].filter(e=>e.clientWidth<e.scrollWidth).map(e=>e.className||e.id);
  }),[]);
  await page.addInitScript(() => localStorage.setItem("np-theme","light"));
  await page.goto(origin);
  await page.waitForSelector(".pr-netdiag");
  await page.waitForSelector("#pr-run:enabled");
  await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
  const report=page.locator(".pr-netdiag");
  const notice=page.locator("#pr-netdiag-notice");
  const check=k=>page.locator('#pr-param-checks input[value="'+k+'"]');
  const protocol=page.locator("#pr-netdiag-ip");
  assert.equal(await page.locator("#pr-automation:visible,#pr-share:visible,.pr-raw[open]").count(),0);
  assert.equal(await page.locator("#pr-param-checks input:checked").count(),1);
  assert.ok(await check("local").isChecked());
  assert.ok(await protocol.isHidden());
  assert.match(await notice.innerText(),/只读本机设置/);
  assert.equal(await report.locator(".nd-section").count(),3);
  assert.match(await report.innerText(),/观察到转换/);
  await page.click("#pr-origin");
  await fits();
  await shot("desktop",page,{fullPage:true});
  await page.click("#np-theme");
  await page.waitForSelector("html.dark");
  await shot("dark",page.locator(".pr-report"));
  await page.click("#np-theme");
  for (const width of [320,375,520,768,960,1100,1280,390]) {
    await page.setViewportSize({width,height:mobile.height});
    if (await page.isVisible("#pr-report-tab")) await page.click("#pr-report-tab");
    await fits();
  }
  await shot("mobile",page,{fullPage:true});
  await page.click("#pr-settings-tab");
  await check("local").uncheck();
  assert.ok(await page.isDisabled("#pr-run"));
  await check("bgp").check();
  assert.ok(await protocol.isVisible());
  assert.match(await notice.innerText(),/ipify、RIPEstat 可见节点出口 IP/);
  assert.doesNotMatch(await notice.innerText(),/Google|Cloudflare/);
  await page.check('[name="pr-ip"][value="6"]');
  await check("nat").check();
  assert.match(await notice.innerText(),/ipify、RIPEstat、Cloudflare、Google/);
  await check("bgp").uncheck();
  assert.doesNotMatch(await notice.innerText(),/ipify|RIPEstat/);
  await check("nat").uncheck();
  assert.ok(await protocol.isHidden());
  assert.ok(await page.isChecked('[name="pr-ip"][value="both"]'));
  await page.click("#pr-reset");
  await check("bgp").check();
  await check("nat").check();
  await page.mouse.move(0,0);
  await fits();
  await shot("settings-mobile",page,{fullPage:true});
  assert.deepEqual(submissions,[]);
  await page.setViewportSize(desktop);
  await page.click("#pr-reset");
  await page.click("#pr-run");
  await page.waitForFunction(()=>document.querySelectorAll(".nd-section").length===1);
  assert.deepEqual(submissions,[{plugin:id,params:local,refresh:false}]);
  assert.doesNotMatch(await report.innerText(),/RIPEstat|STUN/);
  await shot("local",page.locator(".pr-report"));
  await check("local").uncheck();
  await check("nat").check();
  await page.check('[name="pr-ip"][value="6"]');
  await page.click("#pr-run");
  await page.waitForSelector(".pr-netdiag:has-text('仅一个测试点')");
  assert.deepEqual(submissions.at(-1),{plugin:id,params:{checks:["nat"],ip:"6"},refresh:false});
  assert.doesNotMatch(await report.innerText(),/IPv4|procfs|BGP/);
  assert.deepEqual(errors,[]);
});
