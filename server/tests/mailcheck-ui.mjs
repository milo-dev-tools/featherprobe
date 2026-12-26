// The fixture returns synthetic rows. No outbound HTTP, DNS or SMTP probe.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import vm from "node:vm";
import {permissionProfile} from "../src/plugin-contract.js";
import {manifest,sample,allParams,mailRows} from "./mailcheck-fixture.mjs";

const id=manifest.id;
const defaults={checks:["smtp"],ip:"4"};
const code=file=>readFile(new URL("../public/"+file,import.meta.url),"utf8");
const ui=vm.createContext({esc:String,pluginIcon:()=>""});
vm.runInContext(await code("plugin-report.js"),ui);
const render=(params,results=mailRows(params))=>ui.pluginReportViews(manifest,{params,report:{...sample,results}});

test("only the approved SMTP-only default profile has SMTP access on compatible nodes",async()=>{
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
  assert.match(panel.pluginPermissionText(item),/出站 HTTPS.+固定服务 SMTP 检测/);
  assert.equal(info([entry],{capabilities:["plugins_v1"]}).needsUpgrade,true);
  assert.equal(info([entry],{agent_version:"0.12.0"}).ready,false);
  assert.equal(info([{...entry,descriptor_sha256:"a".repeat(64)}]).ready,false);
  const params=item.parameters;
  for (const change of [{id:"featherprobe-other"},{version:"0.1.1"},{name:"x"},{category:"system"},{cache_ttl_sec:0},
    {schema_version:2},{manifest_version:2},{cost:{}},{permissions:["network.smtp"]},{permissions:["network.https"]},
    {limits:{...manifest.limits,timeout_sec:120}},{permissions:[...manifest.permissions,"network.bulk"]},
    {parameters:{...params,checks:{...params.checks,default:["smtp","reputation"]}}},
    {parameters:{...params,checks:{...params.checks,choices:["smtp","dns","reputation","other"]}}},
    {parameters:{...params,ip:{...params.ip,default:"both"}}}]) {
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

test("only selected services and evidence are shown, in request order",()=>{
  const report=render(defaults,sample.results);
  for (const value of ["Microsoft 365","Gmail","25","465","587","连接超时","TCP 38 ms · TLS 已验证","TCP 56 ms",
    "收到 220 欢迎响应 2/3","不发送 SMTP 命令","未测试 STARTTLS","无法判断其他服务是否可达或邮件能否送达"]) {
    assert.ok(report.includes(value),value);
  }
  assert.doesNotMatch(report,/IPv6|ipify|Google 公共 DNS|ipto|黑名单|反向 DNS/);
  const full=render(allParams);
  for (const value of ["421 临时拒绝","TLS 握手失败","TCP 51 ms","收到 220 欢迎响应 1/3","未找到 PTR","正向 A",
    "正向 AAAA","与出口 IP 一致","未命中","未知","不属于邮件专项名单"]) assert.ok(full.includes(value),value);
  assert.doesNotMatch(full,/undefined|NaN|Infinity|pr-table|封禁|能够送达|\d+\.\d+\.\d+\.\d+/);
  const subset=render({checks:["reputation","dns"],ip:"6"});
  assert.ok(subset.indexOf("一般信誉")<subset.indexOf("反向 DNS"));
  assert.doesNotMatch(subset,/IPv4|SMTP|未命中/);
});

test("preserve refusals, partial measurements, unknown flags and source failures",()=>{
  const smtp=mailRows(defaults);
  Object.assign(smtp[0],{reason:"refused"});
  Object.assign(smtp[1],{status:"partial",tcp_ms:0,reason:"timeout",code:null});
  Object.assign(smtp[2],{status:"notice",reason:"smtp_rejected",code:554});
  const report=render(defaults,smtp);
  for (const value of ["连接被拒绝","等候欢迎语超时","TCP 0 ms · TLS 已验证","554 拒绝","收到 220 欢迎响应 0/3"])
    assert.ok(report.includes(value),value);
  const params={checks:["dns","reputation"],ip:"4"};
  const rows=mailRows(params);
  Object.assign(rows[0],{status:"partial",ptr:"unverified",reason:"multiple_ptr"});
  Object.assign(rows[1],{status:"notice",blocklist:"hit",abuse:"unknown",reason:"flagged"});
  assert.match(render(params,rows),/未确认[\s\S]*有多条 PTR 记录[\s\S]*命中[\s\S]*未知/);
  Object.assign(rows[0],{status:"notice",ptr:"mismatch",reason:"forward_mismatch"});
  Object.assign(rows[1],{status:"unavailable",blocklist:null,abuse:null,reason:"address_mismatch"});
  assert.match(render(params,rows),/与出口 IP 不符[\s\S]*ipto · 出口 IP 不一致/);
  Object.assign(rows[0],{status:"unavailable",ptr:null,reason:"dns_error"});
  assert.match(render(params,rows),/Google 公共 DNS · DNS 查询失败/);
  for (const row of rows) Object.assign(row,{source:"ipify",reason:"timeout"});
  assert.equal(render(params,rows).match(/ipify · 请求超时/g).length,2);
  rows[1].reason="connection_failed";
  assert.throws(()=>render(params,rows),/invalid_report/);
});

test("reject fabricated addresses, contradictory results, incorrect order and invalid timing",()=>{
  for (const [index,change] of [
    [0,{ip:"198.51.100.7"}],[0,{source:"<img src=x>"}],[0,{port:25}],[0,{reason:"no_greeting"}],[0,{tls:"failed"}],
    [1,{source:"office"}],[1,{tls:null}],[1,{code:221}],[1,{tcp_ms:null}],[2,{tls:"verified"}],
    [3,{reason:"smtp_rejected"}],[4,{code:220}],[5,{ptr:"confirmed"}],[6,{ptr:"mismatch"}],[6,{tcp_ms:1}],
    [6,{status:"unavailable",ptr:null,source:"ipify",reason:"timeout"}],[7,{abuse:"unknown"}],
    [8,{blocklist:"hit"}],[9,{abuse:"clear"}],[9,{ptr:"missing"}],[9,{source:"google"}],
  ]) {
    const rows=mailRows(allParams);
    Object.assign(rows[index],change);
    assert.throws(()=>render(allParams,rows),/invalid_report/);
  }
  assert.throws(()=>render(defaults,mailRows(allParams)),/invalid_report/);
  assert.throws(()=>render(allParams,mailRows(allParams).slice(0,-1)),/invalid_report/);
  assert.throws(()=>render(defaults,mailRows(defaults).reverse()),/invalid_report/);
  for (const duration_ms of [93,60001]) assert.throws(()=>
    ui.pluginReportViews(manifest,{params:defaults,report:{...sample,duration_ms}}),/invalid_report/);
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code!=="MODULE_NOT_FOUND") throw e; }

test("loopback panel requires manual selections, explains disclosure and never offers sharing or schedules",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=39000+process.pid%10000;
  const origin="http://127.0.0.1:"+port;
  const demo=spawn(process.execPath,["tests/plugin-preview.mjs","--mailcheck"],{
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
    if (process.env.MAILCHECK_SCREENSHOTS)
      await view.screenshot({path:join(process.env.MAILCHECK_SCREENSHOTS,name+".png"),...opts});
  };
  const page=await context.newPage();
  const fits=async()=>assert.deepEqual(await page.evaluate(()=>{
    const elements=document.querySelectorAll(".pr-mailcheck,.nd-family,.mc-smtp,.mc-smtp>div,.pr-config,.nd-checks");
    return [document.documentElement,...elements].filter(e=>e.clientWidth<e.scrollWidth).map(e=>e.className||e.id);
  }),[]);
  await page.addInitScript(() => localStorage.setItem("np-theme","light"));
  await page.goto(origin);
  await page.waitForSelector(".pr-mailcheck");
  await page.waitForSelector("#pr-run:enabled");
  await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
  const report=page.locator(".pr-mailcheck");
  const notice=page.locator("#pr-mailcheck-notice");
  const check=k=>page.locator('#pr-param-checks input[value="'+k+'"]');
  const protocol=page.locator("#pr-mailcheck-ip");
  assert.equal(await page.locator("#pr-automation:visible,#pr-share:visible,.pr-raw[open]").count(),0);
  assert.equal(await page.locator("#pr-param-checks input:checked").count(),1);
  assert.ok(await check("smtp").isChecked());
  assert.ok(await protocol.isVisible());
  assert.ok(await page.isChecked('[name="pr-ip"][value="4"]'));
  assert.match(await notice.innerText(),/最多 3 次 SMTP 连接.*不登录、不发信.*Microsoft 365、Gmail 可见节点出口 IP/);
  assert.doesNotMatch(await notice.innerText(),/ipify|Google|ipto/);
  assert.equal(await report.locator(".nd-section").count(),3);
  assert.match(await report.innerText(),/421 临时拒绝/);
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
  await check("smtp").uncheck();
  assert.ok(await page.isDisabled("#pr-run"));
  await check("dns").check();
  assert.match(await notice.innerText(),/ipify、Google 公共 DNS 可见节点出口 IP/);
  assert.doesNotMatch(await notice.innerText(),/Gmail|Microsoft|ipto/);
  await check("reputation").check();
  await check("dns").uncheck();
  assert.match(await notice.innerText(),/ipify、ipto 可见节点出口 IP/);
  assert.doesNotMatch(await notice.innerText(),/Gmail|Microsoft|Google/);
  await page.click("#pr-reset");
  await check("dns").check();
  await check("reputation").check();
  await page.check('[name="pr-ip"][value="both"]');
  assert.match(await notice.innerText(),/最多 6 次 SMTP 连接.*Microsoft 365、Gmail、ipify、Google 公共 DNS、ipto/);
  await page.mouse.move(0,0);
  await fits();
  await shot("settings-mobile",page,{fullPage:true});
  assert.deepEqual(submissions,[]);
  await page.setViewportSize(desktop);
  await page.click("#pr-reset");
  await page.click("#pr-run");
  await page.waitForFunction(()=>document.querySelectorAll(".nd-section").length===1);
  assert.deepEqual(submissions,[{plugin:id,params:defaults,refresh:false}]);
  assert.doesNotMatch(await report.innerText(),/IPv6|ipify|ipto/);
  await shot("smtp",page.locator(".pr-report"));
  await check("smtp").uncheck();
  await check("reputation").check();
  await page.check('[name="pr-ip"][value="6"]');
  await page.click("#pr-run");
  await page.waitForSelector(".pr-mailcheck:has-text('通用黑名单')");
  assert.deepEqual(submissions.at(-1),{plugin:id,params:{checks:["reputation"],ip:"6"},refresh:false});
  assert.doesNotMatch(await report.innerText(),/IPv4|SMTP|反向 DNS|未命中/);
  assert.deepEqual(errors,[]);
});
