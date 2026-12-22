// Local UI acceptance. The loopback preview never installs or runs a binary.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import vm from "node:vm";
import draft from "../../plugins/benchmark/plugin.draft.json" with {type:"json"};
import sample from "../../plugins/benchmark/report.example.json" with {type:"json"};
import {genericManifest,permissionProfile} from "../src/plugin-contract.js";
import {shareSnapshot} from "../src/report-shares.js";

const plugin = draft.manifest.id;
const artifact = {bytes:1234,sha256:"a".repeat(64),signature:"a".repeat(128)};
const item = genericManifest({...draft,descriptor_sha256:"b".repeat(64),manifest:{...draft.manifest,
  artifacts:{"linux-aarch64":artifact,"linux-x86_64":artifact}}});
const base = ["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"];
const capabilities = [...base,"plugin_benchmark_v1"];
const entry = {id:plugin,version:item.version,schema_version:1,enabled:true,descriptor_sha256:item.descriptor_sha256};

test("only the reviewed high-cost release can be installed on benchmark-capable nodes",async () => {
  const listener = {addEventListener(){}};
  let current = item, profile = permissionProfile(item);
  const ui = vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},scheduleRender(){},
    api:async () => ({plugins:[current],supported:[current.id],permission_profiles:{[current.id]:profile}}),
  });
  vm.runInContext(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"),ui);
  const info = (plugins=[],extra={}) => ui.pluginInfo({online:true,hello:{arch:"aarch64",plugins,
    agent_version:"0.10.0",plugins_reported_at:1,capabilities,...extra}},current);
  await ui.pluginCatalog();
  assert.ok(ui.pluginAccess(item).highCost && !ui.pluginAccess(item).advanced);
  assert.equal(info().action,"install");
  assert.ok(info([entry]).ready);
  for (const stale of [{agent_version:"0.9.0"},{capabilities:base},{capabilities:["plugins_v1","plugin_benchmark_v1"]}]) {
    assert.ok(info([],stale).needsUpgrade);
    assert.equal(info([],stale).action,null);
    assert.equal(info([entry],stale).ready,false);
  }
  assert.equal(info([{...entry,descriptor_sha256:"c".repeat(64)}]).ready,false);
  for (const bad of [{id:"nodepulse-other"},{category:"system"},{version:"0.1.1"},{cost:null},
    {cost:{...item.cost,cpu_threads:2}},{cache_ttl_sec:1},{permissions:["system.read"]},
    {permissions:["network.bulk"]},{permissions:[...item.permissions,"network.https"]}]) {
    current = {...item,...bad};
    profile = permissionProfile(current);
    await ui.pluginCatalog(true);
    assert.ok(info().unsupported);
    assert.equal(info().action,null);
    assert.equal(info([entry]).ready,false);
  }
  current = item;
  for (profile of [null,{...permissionProfile(item),high_cost:false},{...permissionProfile(item),descriptor_sha256:"a".repeat(64)}]) {
    await ui.pluginCatalog(true);
    assert.ok(info().unsupported);
  }
});

test("private and shared measurements retain partial scores, units, empty values and note redaction",async () => {
  const ui = vm.createContext({esc:s=>String(s).replaceAll("<","&lt;"),pluginIcon:()=>""});
  for (const file of ["plugin-report.js","share.js"])
    vm.runInContext(await readFile(new URL("../public/"+file,import.meta.url),"utf8"),ui);
  const report = structuredClone(sample);
  Object.assign(report.results.find(r=>r.kind==="cpu_score"),{value:null,status:"unavailable",note:"not_selected"});
  Object.assign(report.results.find(r=>r.kind==="total_score"),{status:"partial",note:"<private> CPU quota 20%"});
  const privateHtml = ui.pluginReportViews(item,{report});
  assert.match(privateHtml,/未选择/);
  assert.match(privateHtml,/&lt;private>/);
  assert.match(privateHtml,/综合分（部分）/);
  assert.match(privateHtml,/暂无数据/);
  for (const include of [false,true]) {
    const snapshot = shareSnapshot(item,report,include,Object.keys(item.report.fields));
    const html = ui.renderSnapshot({...snapshot,finished_at:Date.now(),expires_at:Date.now()+60000});
    assert.match(html,/综合分（部分）/);
    assert.match(html,/磁盘写入/);
    assert.match(html,/600 MiB\/s/);
    assert.match(html,/页缓存/);
    assert.doesNotMatch(html,/<private>|undefined|NaN/);
    assert.equal(html.includes("CPU quota 20%"),include);
    assert.equal(html.includes("未选择"),include);
  }
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch(e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

test("manual benchmark shows one bound review per run, aborts stale reviews and never retries",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t => {
  const port = 30000 + process.pid % 9000;
  const origin = "http://127.0.0.1:"+port;
  const demo = spawn(process.execPath,["tests/plugin-preview.mjs"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({reducedMotion:"reduce"});
  page.setDefaultTimeout(6000);
  const errors = [], submissions = [], reviews = [];
  const path = origin+"/api/servers/de/plugin-runs";
  const runs = () => submissions.filter(s=>s.confirm===true);
  let mode = "ok";
  page.on("pageerror",e=>errors.push(e.message));
  await page.route(path, async route => {
    const body = route.request().postDataJSON();
    submissions.push(body);
    if (body.confirmation === "prepare") {
      const response = await route.fetch();
      const review = await response.json();
      reviews.push(review);
      if (mode === "budget") review.budget.temporary_bytes++;
      if (mode === "node") review.server_id = "jp";
      if (mode === "params") review.params.seconds++;
      if (mode === "digest") review.descriptor_sha256 = "f".repeat(64);
      if (mode === "expiry") review.expires_at = Math.floor(Date.now()/1000)+2;
      return route.fulfill({json:review});
    }
    if (body.confirm === true && mode === "reject")
      return route.fulfill({status:409,json:{error:"confirmation_expired"}});
    return route.continue();
  });

  await page.goto(origin);
  await page.locator("#ps-list article").first().waitFor();
  await page.click('[data-ps=detail][data-id="nodepulse-benchmark"]');
  assert.match(await page.locator(".ps-hero").innerText(),/高消耗/);
  await page.click("[data-ps=about]");
  assert.match(await page.locator("#ps-dialog").innerText(),/每次运行前单独确认[\s\S]*256 MiB/);
  await page.click("[data-ps=close]");
  const open = async () => {
    await page.evaluate(id=>openPluginRunner("de",id),plugin);
    await page.waitForSelector("#pr-run:enabled");
  };
  await open();
  const review = page.locator("#pr-benchmark[open]");
  const prepare = async () => {
    await page.click("#pr-run");
    await review.waitFor();
  };
  assert.equal(await page.locator("#pr-refresh").count(),0);
  assert.equal(submissions.length,0);
  await page.fill("#pr-param-disk_mib","192");
  await page.selectOption("#pr-param-seconds","4");
  await page.evaluate(()=>{$("pr-form").requestSubmit(); $("pr-form").requestSubmit();});
  await review.waitFor();
  assert.deepEqual(submissions,[{plugin,params:{disk_mib:192,items:["cpu","memory","disk"],seconds:4},confirmation:"prepare"}]);
  const text = await review.innerText();
  for (const expected of ["DE-01","v0.1.0","占满一个 CPU 核心","4 秒","写入 192 MiB","读回 192 MiB",
    "384 MiB","自动清理","60 秒","10 分钟","不缓存"]) assert.ok(text.includes(expected),expected);
  assert.equal(await page.evaluate(()=>document.activeElement.id),"pr-benchmark-cancel");
  for (const [width,dark] of [[320,true],[375,false],[768,true],[1366,false]]) {
    await page.setViewportSize({width,height:720});
    await page.evaluate(dark=>document.documentElement.classList.toggle("dark",dark),dark);
    assert.ok(await review.evaluate(el=>document.documentElement.scrollWidth<=innerWidth && el.scrollWidth<=el.clientWidth),"width "+width);
  }
  await page.keyboard.press("Escape");
  await page.waitForSelector("#pr-run:enabled");
  assert.deepEqual(submissions.at(-1),{plugin,confirmation_id:reviews[0].confirmation_id,confirm:false});
  assert.equal(runs().length,0);

  await page.uncheck('#pr-param-items input[value="disk"]');
  assert.ok(await page.isDisabled("#pr-param-disk_mib"));
  await prepare();
  assert.match(await review.innerText(),/本次不写盘/);
  assert.equal(reviews.at(-1).budget.temporary_bytes,0);
  await page.click("#pr-benchmark-cancel");
  await page.click("#pr-reset");
  await page.uncheck('#pr-param-items input[value="cpu"]');
  await page.uncheck('#pr-param-items input[value="memory"]');
  assert.ok(await page.isDisabled("#pr-param-seconds"));
  await prepare();
  assert.match(await review.innerText(),/本次只测磁盘读写/);
  assert.doesNotMatch(await review.innerText(),/单核高负载/);
  await page.evaluate(()=>{$("pr-param-disk_mib").value="128";});
  await page.click("#pr-benchmark-run");
  await page.getByText(/参数已变化/).waitFor();
  assert.equal(runs().length,0);
  await page.click("#pr-reset");

  for (mode of ["budget","node","params","digest"]) {
    await page.click("#pr-run");
    await page.getByText(/参数已变化/).waitFor();
    assert.equal(await review.count(),0);
    assert.equal(runs().length,0);
  }
  mode = "expiry";
  await prepare();
  await page.getByText(/确认已过期/).waitFor();
  assert.equal(await review.count(),0);
  assert.equal(runs().length,0);
  mode = "ok";
  await prepare();
  await page.evaluate(()=>{state.servers.get("de").hello.plugins_reported_at++; nodePlugins.sync();});
  await review.waitFor({state:"detached"});
  await prepare();
  await page.evaluate(id=>openPluginRunner("hk",id),plugin);
  await page.getByText(/上报硬件测评能力/).waitFor();
  assert.equal(await review.count(),0);
  assert.equal(runs().length,0);

  await open();
  mode = "reject";
  await prepare();
  await page.click("#pr-benchmark-run");
  await page.locator("#pr-status").getByText(/确认已过期/).waitFor();
  assert.equal(runs().length,1);
  mode = "ok";
  await page.selectOption("#pr-param-seconds","1");
  await prepare();
  const id = reviews.at(-1).confirmation_id;
  assert.notEqual(runs()[0].confirmation_id,id);
  await page.evaluate(()=>{const run=$("pr-benchmark-run");run.click();run.click();});
  await page.waitForSelector("#pr-output .pr-table");
  assert.match(await page.locator("#pr-output .pr-highlights").innerText(),/综合分/);
  assert.equal(await page.locator("#pr-origin").innerText(),"最近测评");
  assert.equal(await page.isDisabled("#pr-run"),true);
  assert.match(await page.locator("#pr-hint").innerText(),/下次可测时间 \d+:\d\d:\d\d/);
  await page.click("#pr-reset");
  assert.equal(await page.isDisabled("#pr-run"),true);
  assert.deepEqual(runs().at(-1),{plugin,params:{items:["cpu","memory","disk"],seconds:1,disk_mib:64},confirm:true,confirmation_id:id});
  assert.equal(runs().length,2);
  assert.ok(!page.url().includes(id));
  assert.ok(!await page.evaluate(id=>[document.body.innerHTML,JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(s=>s.includes(id)),id));
  assert.deepEqual(errors,[]);
});
