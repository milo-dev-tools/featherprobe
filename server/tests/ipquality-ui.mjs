// Synthetic reports only. The browser and the sample catalog stay on loopback.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import vm from "node:vm";
import {manifest,sample,ipRows} from "./ipquality-fixture.mjs";
import {shareSnapshot} from "../src/report-shares.js";
import original from "../../plugins/ipquality/previous/report.example.json" with {type:"json"};
import legacy from "../public/plugins/ipquality/0.1.0/plugin.json" with {type:"json"};

const escape = s=>String(s).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const ui = vm.createContext({esc:escape,pluginIcon:()=>""});
for (const file of ["plugin-icons.js","plugin-report.js","share.js"])
  vm.runInContext(await readFile(new URL("../public/"+file,import.meta.url),"utf8"),ui);
const local = results=>ui.pluginReportViews(manifest,{params:{},report:{...sample,results}});
const shared = (results,include_text=false)=>ui.renderSnapshot({
  ...shareSnapshot(manifest,{...sample,results},include_text,Object.keys(manifest.report.fields)),
  finished_at:Date.now(),expires_at:Date.now()+60000,
});
const count = (s,key)=>s.split(key).length-1;

test("four independent results per available family, with no duplicate cards or unobserved signals",()=>{
  const rows=ipRows("jp");
  for (const html of [local(rows),shared(rows),shared(rows,true)]) {
    assert.equal(count(html,'role="table"'),1);
    assert.equal(count(html,'role="columnheader"'),5);
    assert.equal(count(html,'role="rowheader"'),5);
    assert.equal(count(html,'iq-family iq-off'),1);
    assert.match(html,/分类有分歧/);
    assert.match(html,/ScoreIP[\s\S]*IP99[\s\S]*FFraud[\s\S]*ipto/);
    assert.match(html,/风险分[\s\S]*>35<[\s\S]*>72<[\s\S]*>12</);
    assert.match(html,/代理[\s\S]*未查到[\s\S]*>命中<[\s\S]*>未命中</);
    assert.doesNotMatch(html,/滥用|黑名单|综合分|平均分|pr-highlights|_v4|_v6|pr-table/);
    assert.equal(count(html,"未取得出口地址"),1);
  }
  assert.equal(count(local(rows),"203.0.113.7"),1);
  assert.equal(count(local(rows),"AS64500 · Example Cloud"),1);
  const full = local(ipRows("de"));
  assert.equal(count(full,"黑名单"),1);
  assert.equal(count(full,"滥用"),2);
  assert.match(full,/移动网络 · 四源一致/);
  assert.match(full,/ScoreIP · 请求超时/);
  assert.throws(()=>local(rows.reverse()),/invalid_report/);
});

test("IPinfo attribution stays outside the four risk columns and suppresses duplicate details only",()=>{
  const rows=ipRows("jp");
  for (const html of [local(rows),shared(rows,true)]) {
    assert.equal(count(html,"IPinfo.io"),1);
    assert.equal(count(html,"AS64500"),1);
    assert.match(html,/IPinfo\.io<\/span><bdi>日本（JP） · AS64500 · Example Cloud/);
    assert.doesNotMatch(html,/来源详情/);
  }
  const early=ui.ipQualityReport(rows.slice(0,10),[],escape);
  assert.doesNotMatch(early,/IPinfo\.io/);
  assert.match(early,/来源详情/);
  assert.throws(()=>ui.ipQualityReport(rows.slice(0,11),[],escape),/invalid_report/);
  assert.throws(()=>local([...rows.slice(0,10),rows[11],rows[10]]),/invalid_report/);
  rows[2].detail="AS64503 · Alternative";
  assert.match(local(rows),/<dt>IP99<\/dt><dd>AS64503 · Alternative/);
  rows[10].detail="AS64500";
  assert.match(local(rows),/IPinfo\.io<\/span><bdi>AS64500<\/bdi>/);
  assert.match(local(rows),/<dd>AS64500 · Example Cloud<\/dd>/);
  const partial=local(ipRows("hk"));
  assert.equal(count(partial,"IPinfo.io · 请求受限"),1);
  assert.match(partial,/香港[^<]*（HK）/);
  assert.match(partial,/AS64501 · Example Net/);
});

test("no evidence, stale data, explicit negatives, zero scores and offline families stay distinct",()=>{
  const rows = ipRows("hk");
  for (const html of [local(rows),shared(rows)]) {
    assert.match(html,/未取得明确的风险信号/);
    assert.match(html,/IP99 · 证据过期/);
    assert.match(html,/IP99 · 暂无收录/);
    assert.equal(count(html,"FFraud · 请求受限"),2);
    assert.equal(count(html,'class="iq-score">0<'),2);
    assert.doesNotMatch(html,/代理|VPN|Tor|滥用|黑名单|未命中|安全|低风险/);
  }
  Object.assign(rows[3],{proxy:"clear",status:"ok",reason:"none"});
  assert.equal(count(local(rows),'>未命中<'),1);
  assert.match(local(rows),/IPv6 未取得明确的风险信号/);
  assert.doesNotMatch(local(rows),/IPv4 和 IPv6 未取得/);
  const offline=local(ipRows("offline"));
  assert.equal(count(offline,"未取得出口地址"),2);
  assert.doesNotMatch(offline,/安全|未命中|风险分|iq-grid|iq-note|来源详情|IPinfo\.io/);
});

test("shared output respects field hiding and escapes untrusted strings in both views",()=>{
  const rows = ipRows("jp");
  const redacted = shared(rows);
  assert.match(redacted,/出口地址已隐藏/);
  const sensitive=/203\.0\.113|AS64500|Example Cloud|来源详情|iq-origin|日本|JP/;
  assert.doesNotMatch(redacted,sensitive);
  assert.doesNotMatch(ui.ipQualityReport(rows,["label","detail"],escape),sensitive);
  rows[1].detail = "<script>test</script>";
  rows[10].detail = "JP · AS64500 · <img src=x>";
  for (const html of [local(rows),shared(rows,true)]) {
    assert.match(html,/203\.0\.113\.7/);
    assert.match(html,/&lt;script&gt;/);
    assert.match(html,/&lt;img src=x&gt;/);
    assert.doesNotMatch(html,/<script>|<img src=x>/);
  }
  const old=ui.pluginReportViews({...legacy.manifest,views:legacy.views,report:legacy.report},
    {params:{},report:original});
  assert.match(old,/ScoreIP/);
  assert.doesNotMatch(old,/iq-report|未命中/);
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }

test("matrix fits mobile, desktop, dark mode and the redacted public snapshot",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port = 40000 + process.pid % 10000;
  const origin = "http://127.0.0.1:"+port;
  const demo=spawn(process.execPath,["tests/plugin-preview.mjs","--ipquality"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const desktop={width:1440,height:920}, mobile={width:390,height:900};
  const context=await browser.newContext({viewport:desktop,reducedMotion:"reduce"});
  context.setDefaultTimeout(8000);
  const errors=[];
  context.on("weberror",e=>errors.push(e.error().message));
  await context.route("**/*",async route=>{
    const req=route.request();
    if (!req.url().startsWith(origin+"/") || req.method()==="POST" && req.url().includes("/plugin-runs")) {
      errors.push("Unexpected request");
      return route.abort();
    }
    await route.continue();
  });
  const shot=async(name,target)=>{
    if (process.env.IPQUALITY_SCREENSHOTS)
      await target.screenshot({path:join(process.env.IPQUALITY_SCREENSHOTS,name+".png")});
  };
  const fits=async target=>assert.ok(await target.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
    [...document.querySelectorAll(".iq-grid,.iq-grid [role=row]>div,.iq-origin,.iq-origin bdi,.iq-report")].every(e=>e.scrollWidth<=e.clientWidth)));
  const page=await context.newPage();
  await page.addInitScript(() => localStorage.setItem("np-theme","light"));
  await page.goto(origin);
  await page.waitForSelector(".iq-grid");
  await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
  const matrix=page.locator(".iq-report");
  assert.equal(await matrix.locator(".iq-grid").count(),1);
  assert.equal(await page.locator(".pr-raw[open]").count(),0);
  await matrix.locator(".iq-heading").click();
  await fits(page);
  await shot("desktop",page);
  assert.equal(await matrix.locator("summary").count(),0);
  assert.match(await matrix.locator(".iq-origin").innerText(),/日本（JP） · AS64500 · Example Cloud/);

  const base = origin+"/api/servers/jp/";
  const {latest} = await (await context.request.get(base+"plugin-runs?plugin="+manifest.id)).json();
  const response = await context.request.post(base+"plugin-shares?plugin="+manifest.id,{
    headers:{origin},data:{run_id:latest.run_id,hours:1,include_text:false,reviewed_fields:Object.keys(manifest.report.fields)},
  });
  assert.equal(response.status(),201);
  const {share} = await response.json();
  const sharePage = await context.newPage();
  await sharePage.goto(origin+"/share#"+share.token);
  await sharePage.locator("#report .iq-grid").waitFor();
  assert.doesNotMatch(await sharePage.locator("#report").innerHTML(),/203\.0\.113|AS64500|Example Cloud|iq-origin|日本|JP/);
  assert.deepEqual(await sharePage.locator(".iq-grid").allInnerTexts(),await page.locator(".iq-grid").allInnerTexts());
  await fits(sharePage);
  await shot("share",sharePage);
  await sharePage.setViewportSize(mobile);
  await fits(sharePage);
  await shot("share-mobile",sharePage);
  await page.setViewportSize(mobile);
  await page.click("#pr-report-tab");
  await matrix.locator(".iq-heading").click();
  await page.mouse.move(0,0);
  await page.evaluate(()=>window.scrollTo({top:0,behavior:"instant"}));
  await fits(page);
  await shot("mobile",page);
  await page.setViewportSize({width:320,height:720});
  await fits(page);
  await page.setViewportSize(desktop);
  await page.selectOption("#pr-server","de");
  await page.waitForSelector(".iq-family:nth-child(2) .iq-grid");
  await fits(page);
  assert.match(await matrix.innerText(),/黑名单/);
  assert.match(await matrix.locator(".iq-origin").last().innerText(),/德国（DE） · AS64502 · Example Mobile/);
  await shot("dual-stack",page.locator(".pr-report"));
  await page.click("#np-theme");
  await page.waitForSelector("html.dark");
  await fits(page);
  await shot("dark",page.locator(".pr-report"));
  await page.click("#np-theme");
  await page.selectOption("#pr-server","hk");
  await page.waitForSelector(".iq-note:has-text('未取得明确的风险信号')");
  assert.doesNotMatch(await matrix.innerText(),/未命中|黑名单/);
  await shot("no-evidence",page.locator(".pr-report"));
  await matrix.locator("summary").first().click();
  assert.equal(await matrix.locator("details[open] dd").innerText(),"AS64501 · Example Net");
  await page.selectOption("#pr-server","sg");
  await page.waitForSelector(".iq-family.iq-off:nth-child(2)");
  assert.equal(await matrix.locator(".iq-grid").count(),0);
  assert.deepEqual(errors,[]);
});
