// Only the loopback preview loads this unsigned draft. No probes are sent.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import vm from "node:vm";
import draft from "../../plugins/trinet/plugin.draft.json" with {type:"json"};
import report from "../../plugins/trinet/report.example.json" with {type:"json"};
import {genericManifest,permissionProfile} from "../src/plugin-contract.js";

const artifact = {bytes:1234,sha256:"a".repeat(64),signature:"a".repeat(128)};
const plugin = genericManifest({...draft,descriptor_sha256:"d".repeat(64),manifest:{...draft.manifest,
  artifacts:{"linux-aarch64":artifact,"linux-x86_64":artifact}}});
const params = Object.fromEntries(Object.entries(plugin.parameters).map(([k,v])=>[k,v.default]));

test("only the approved trinet permission and a compatible Agent allow the ordinary runner",async () => {
  const listener = {addEventListener(){}};
  let item = plugin, profile = permissionProfile(plugin);
  const ui = vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},scheduleRender(){},
    api:async () => ({plugins:[item],supported:[item.id],permission_profiles:{[item.id]:profile}}),
  });
  vm.runInContext(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"),ui);
  const info = (agent_version="0.13.0") => ui.pluginInfo({online:true,hello:{arch:"aarch64",agent_version,
    plugins_reported_at:1,capabilities:["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1"],
    plugins:[{id:item.id,version:item.version,schema_version:1,enabled:true,descriptor_sha256:item.descriptor_sha256}],
  }},item);
  await ui.pluginCatalog();
  assert.ok(info().ready);
  assert.ok(info("0.12.0").needsUpgrade && !info("0.12.0").ready);
  for (const change of [{id:"featherprobe-other"},{version:"0.1.1"},{permissions:["network.https"]},
    {permissions:[...plugin.permissions,"network.https"]},{parameters:{...plugin.parameters,samples:{minimum:3,maximum:6}}}]) {
    item = {...plugin,...change};
    profile = permissionProfile(item);
    await ui.pluginCatalog(true);
    assert.ok(info().unsupported && !info().ready);
  }
  item = plugin;
  profile = null;
  await ui.pluginCatalog(true);
  assert.ok(info().unsupported && !info().ready);
});

test("TCP timeout rates use attempted connections only, including zero-attempt runs",async () => {
  const ui = vm.createContext({});
  vm.runInContext(await readFile(new URL("../public/plugin-report.js",import.meta.url),"utf8"),ui);
  const render = results => ui.pluginReportViews(plugin,{report:{...report,results},params});
  const html = render(report.results);
  assert.match(html,/成功 \/ 尝试<b>23 \/ 27/);
  assert.match(html,/建连超时率<b>14.8%/);
  assert.doesNotMatch(html,/丢包|排名|NaN|undefined/);
  const rows = report.results.map(row => ({...row,status:"dns_failed",attempts:0,successful:0,
    timeouts:0,refused:0,unreachable:0,median_ms:null,min_ms:null,max_ms:null,jitter_ms:null}));
  assert.match(render(rows),/建连超时率<b>—<\/b>[\s\S]*解析失败/);
  for (const [i,status] of ["no_public_address","deadline","unavailable"].entries()) rows[i].status=status;
  Object.assign(rows[3],{status:"refused",attempts:3,refused:3});
  Object.assign(rows[4],{status:"unreachable",attempts:3,unreachable:3});
  rows[5] = report.results[5];
  assert.match(render(rows),/成功 \/ 尝试<b>0 \/ 9[\s\S]*建连超时率<b>33.3%/);
  assert.throws(()=>render([...rows].reverse()),/invalid_report/);
  assert.throws(()=>render(rows.slice(1)),/invalid_report/);
  for (const invalid of [{carrier:"<img>"},{ip:"6"},{attempts:4},{timeouts:2},{median_ms:0}])
    assert.throws(()=>render([{...rows[0],...invalid},...rows.slice(1)]),/invalid_report/);
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch(e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

test("local trinet controls, private history, metric drill-down and 31 × 3 IPv6 run",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t => {
  const port = 40000 + process.pid % 9000;
  const origin = "http://127.0.0.1:"+port;
  const demo = spawn(process.execPath,["tests/plugin-preview.mjs","--trinet"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1390,height:920},reducedMotion:"reduce"});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>route.request().url().startsWith(origin+"/") ? route.continue() : route.abort());
  const screenshot = async name => {
    if (process.env.TRINET_SCREENSHOTS)
      await page.screenshot({path:join(process.env.TRINET_SCREENSHOTS,"trinet-"+name+".png")});
  };
  await page.goto(origin);
  await page.waitForSelector("#pr-run:enabled");
  assert.match(await page.locator(".pr-name").innerText(),/目标可见节点出口 IP/);
  assert.match(await page.locator("#pr-server option:checked").innerText(),/模拟/);
  const grid = page.locator("#pr-output .pr-trinet-grid");
  await grid.waitFor();
  assert.equal(await page.locator("#pr-share").isVisible(),false);
  assert.equal(await page.locator("#pr-automation").isVisible(),false);
  const budget = page.locator("#pr-trinet-budget");
  assert.match(await budget.textContent(),/9 个目标，最多 27 次 TCP 建连/);
  assert.match(await budget.textContent(),/至少间隔 5 分钟/);
  const bjMobile = grid.locator('button[aria-controls="pr-trinet-cell-3"]');
  const detail = grid.locator("#pr-trinet-cell-3");
  assert.match(await bjMobile.innerText(),/94.00/);
  await bjMobile.click();
  assert.match(await detail.innerText(),/北京 · 移动 · 部分成功[\s\S]*2 \/ 3/);
  if (process.env.TRINET_SCREENSHOTS)
    await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
  await screenshot("desktop");
  const metric = name => page.locator(".pr-trinet-metric button").filter({hasText:name}).click();
  await metric("抖动");
  assert.match(await bjMobile.innerText(),/8.00/);
  await metric("超时率");
  assert.match(await bjMobile.innerText(),/33.3%/);
  await grid.locator('button[aria-controls="pr-trinet-cell-2"]').click();
  assert.equal(await detail.isVisible(),false);
  await page.setViewportSize({width:390,height:844});
  await page.click("#pr-report-tab");
  assert.match(await page.locator("#pr-server option:checked").innerText(),/模拟/);
  await bjMobile.click();
  assert.equal(await detail.isVisible(),true);
  assert.equal(await grid.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await screenshot("mobile");
  await page.click("#pr-settings-tab");
  assert.equal(await page.locator(".pr-trinet-notice").isVisible(),true);
  const regions = page.locator("#pr-param-regions");
  const toggle = regions.locator(".pr-all");
  await toggle.click();
  assert.equal(await regions.locator("input:checked").count(),31);
  await toggle.click();
  assert.equal(await page.isDisabled("#pr-run"),true);
  await regions.locator("summary").click();
  await regions.locator('input[value="gd"]').check();
  await page.locator('#pr-param-carriers input[value="cm"]').uncheck();
  assert.match(await budget.textContent(),/2 个目标，最多 6 次 TCP 建连/);
  await page.click("#pr-reset");
  assert.match(await budget.textContent(),/9 个目标，最多 27 次 TCP 建连/);
  await toggle.click();
  await page.selectOption("#pr-param-samples","5");
  await page.locator('input[name="pr-ip"][value="6"]').check();
  assert.match(await budget.textContent(),/93 个目标，最多 465 次 TCP 建连/);
  await screenshot("settings");
  const request = page.waitForRequest(r=>r.url()===origin+"/api/servers/jp/plugin-runs" && r.method()==="POST");
  await page.click("#pr-run");
  assert.deepEqual((await request).postDataJSON().params,
    {...params,regions:plugin.parameters.regions.choices,samples:5,ip:"6"});
  await grid.locator("td button").nth(92).waitFor();
  assert.match(await page.locator(".pr-trinet .pr-highlights").innerText(),/IPv6[\s\S]*465 \/ 465/);
  assert.equal(await grid.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await screenshot("nationwide");
  assert.deepEqual(errors,[]);
});
