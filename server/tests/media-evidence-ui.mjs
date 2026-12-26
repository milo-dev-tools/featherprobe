// In-memory rows and a loopback-only panel. No service, resolver or Agent is contacted.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import vm from "node:vm";
import {shareSnapshot} from "../src/report-shares.js";
import release from "../../plugins/media/manifest.json" with {type:"json"};
import old from "../../docs/plugin-v1/media.report.example.json" with {type:"json"};
import sample from "../../plugins/media/next/report.example.json" with {type:"json"};

const ui = vm.createContext({});
for (const file of ["plugin-icons.js","plugin-report.js","share.js"])
  vm.runInContext(await readFile(new URL("../public/"+file,import.meta.url),"utf8"),ui,{filename:file});
const media = vm.runInContext("mediaLabels",ui);
const render = (results,version=sample.version)=>ui.renderSnapshot({
  ...shareSnapshot({...release,version},{...sample,version,results},false),
  finished_at:Date.now(),expires_at:Date.now()+60000,
});
const row = (service,ip=4)=>sample.results.find(r=>r.service===service && r.ip_version===ip);
const netflix = row("netflix");
const show = changes=>media.interpret({...netflix,...changes},sample.version);

test("the page, public evidence and unverified capabilities remain separate",()=>{
  const html=render(sample.results);
  for (const r of sample.results) {
    const result=media.interpret(r,sample.version);
    assert.equal(result.status,r.status,r.service+" IPv"+r.ip_version);
    assert.notEqual(result.reason,"证据不足");
  }
  for (const label of ["公开页可达","登录页可达","地区受限","法律限制","网络异常","页面未知","响应已截断",
    "需要安全验证","请求限流","需要登录","非自制片可见","订阅入口可见","入口已验证","市场可识别",
    "请求国家 · 日本","应用设置 · 日本","页面语言（弱提示） · 美国","应用市场 · 日本",
    "实际播放、Premium 订阅、登录后功能和 AI 对话权限均未知"]) assert.ok(html.includes(label),label);
  assert.doesNotMatch(html,/已解锁|确认解锁|可播放|>JP<|>US<|region_blocked|dns_evidence/);
  assert.equal(show({access:"originals_only",reason:"originals_only"}).access,"疑似仅自制");
  for (const [service,region_source] of [["disneyplus","supported_location"],["prime_video","current_territory"]]) {
    const result=show({service,region_source,reason:"region_supported",access:"region_supported"});
    assert.equal(result.access,"支持该地区");
    assert.match(result.region,/日本/);
  }
  const market=show({service:"prime_video",region_source:"current_territory",reason:"market_detected",access:"market_visible"});
  assert.equal(market.access,"市场可识别");
  assert.equal(market.region,"当前地区 · 日本");
  const blocked=media.interpret({...row("disneyplus",6),reason:"region_flag"},sample.version);
  assert.equal(blocked.access,"地区受限");
  const partial=show({status:"unknown",reason:"http_error",http_status:204,access:"unknown",region_hint:null,region_source:null});
  assert.equal(partial.reason,"HTTP 错误");
  assert.equal(media.interpret({...row("gemini",6),reason:"unrecognized_page",http_status:204},sample.version).reason,"未识别页面");
  const law=render([row("prime_video")]);
  assert.match(law,/法律限制/);
  assert.doesNotMatch(law,/地区受限/);
});

test("unknown page summaries distinguish body limits, challenges and unrecognized responses",()=>{
  const partial = row("prime_video",6);
  assert.equal(media.hasEvidence("0.2.0"),true);
  assert.equal(media.hasEvidence("0.2.1"),true);
  assert.equal(media.hasEvidence("0.2.2"),false);
  assert.equal(media.interpret(netflix,"0.2.2").status,"unknown");
  assert.equal(media.interpret(netflix,"0.2.0").access,"非自制片可见");
  const summary = r=>media.summary(media.interpret(r,sample.version),String);
  assert.match(summary(partial),/HTTP 200 · 响应已截断/);
  assert.match(summary({...partial,truncated:false}),/HTTP 200 · 未识别页面/);
  assert.match(summary(row("spotify",6)),/HTTP 403 · 需要安全验证/);
  const denied = {...partial,http_status:403,reason:"access_denied",dns_evidence:"different"};
  assert.match(summary(denied),/HTTP 403 · 访问被拒绝.*DNS 解析差异/);
  assert.match(summary({...denied,reason:"authentication_required",http_status:401}),/HTTP 401 · 需要登录/);
  const html = render([denied]);
  assert.match(html,/访问被拒绝 · 响应超过插件读取上限/);
  assert.doesNotMatch(html,/仅分析前缀|公开页可达|地区受限/);
  assert.match(render([partial],old.version),/响应已截断，仅分析前缀/);
  assert.doesNotMatch(summary({...partial,http_status:403}),/HTTP 403 · 未识别页面/);
});

test("a recognized Premium page alone cannot establish a visible offer",()=>{
  const page = {...row("youtube_premium"),reason:"premium_page",access:"unknown"};
  const result = media.interpret(page,sample.version);
  assert.match(media.summary(result,String),/识别到 Premium 页/);
  assert.equal(result.access,"");
  assert.match(media.details(result,String),/访问范围未知/);
  assert.doesNotMatch(render([page]),/订阅入口可见/);
  assert.doesNotMatch(media.summary(media.interpret(page,old.version),String),/识别到 Premium 页/);
  assert.doesNotMatch(media.summary(media.interpret({...page,truncated:true},sample.version),String),/识别到 Premium 页/);
});

test("DNS observations are independent of page and account rights",()=>{
  const html=render(sample.results);
  assert.match(html,/解析一致，与原生解析相符，不能确认直连/);
  assert.match(html,/解析差异，可能是分流或 CDN 调度/);
  assert.match(html,/DNS 比对未知/);
  const error={...row("netflix",6),dns_evidence:"non_public"};
  assert.match(render([error]),/非公网解析/);
  assert.equal(show({...error,http_status:200}).status,"unknown");
  assert.equal(show({dns_evidence:"different"}).access,show({}).access);
  assert.equal(show({dns_evidence:"non_public"}).status,"unknown");
  assert.equal(show({...error,reason:"body_read_failed",http_status:200,dns_evidence:"consistent"}).status,"network_error");
});

test("v1 snapshots keep only trusted page hints, never inferred access or DNS",()=>{
  const [legacy]=old.results;
  const html=render(old.results,old.version);
  assert.match(html,/请求国家 · 日本/);
  assert.match(html,/访问范围未知/);
  assert.doesNotMatch(html,/非自制片可见|DNS|解析一致|解析差异/);
  const url={...legacy,service:"spotify",reason:"public_page",region_source:"url_locale"};
  assert.match(render([url],old.version),/网址本地化（弱提示） · 日本/);
  for (const changes of [{region_source:"url_locale"},{region_hint:"ZZ"},{region_hint:"XX"},
      {region_hint:"QQ"},{reason:"login_page"},{region_source:null}])
    assert.equal(media.interpret({...legacy,...changes},old.version).region,"");
  for (const changes of [{reason:"challenge"},{reason:"new_reason"},{truncated:true},{http_status:403},
    {reason:"premium_page"},{status:"restricted"},{status:"network_error"},{status:"toString"}]) {
    const result=media.interpret({...legacy,...changes},old.version);
    assert.equal(result.status,"unknown");
    assert.equal(result.region,"");
  }
  assert.equal(media.interpret(netflix,old.version).access,"");
  assert.equal(media.interpret(netflix,old.version).dns,null);
  const oldBlock={...legacy,status:"restricted",reason:"region_error",http_status:403};
  assert.equal(media.interpret(oldBlock,old.version).region,"");
  assert.equal(media.interpret({...oldBlock,http_status:404},old.version).status,"unknown");
});

test("invalid or mismatched fields cannot turn into trusted evidence or executable markup",()=>{
  for (const changes of [{access:"entry_verified"},{service:"claude"},{access:"unknown"},
    {access:"offer_visible",reason:"premium_offer"},{http_status:404},{http_status:206},
    {truncated:true},{status:"restricted",access:"region_blocked",reason:"http_451"},
    {status:"restricted",access:"region_blocked",reason:"region_flag"},
    {status:"unknown",access:"unknown",reason:"rate_limited"}]) {
    const result=show(changes);
    assert.equal(result.status,"unknown");
    assert.equal(result.access,"");
    assert.equal(result.region,"");
    assert.equal(result.reason,"证据不足");
  }
  const payload='<img src=x onerror="alert(1)">';
  for (const field of Object.keys(netflix)) {
    const html=ui.mediaView([{...netflix,[field]:payload}],sample.version);
    assert.doesNotMatch(html.body+html.stats,/<img|<script|undefined|NaN/);
  }
  const market={...row("spotify"),reason:"public_page",access:"unknown"};
  assert.equal(show(market).region,"");
  assert.equal(show({...row("disneyplus"),reason:"region_supported",access:"region_supported"}).access,"");
  const single=render([row("chatgpt"),row("gemini")]);
  assert.doesNotMatch(single,/IPv6|地区受限|可播放/);
  assert.match(single,/登录页可达/);
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code!=="MODULE_NOT_FOUND") throw e; }

test("panel, history and public snapshot agree on evidence and filtering across screen sizes",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=42000+process.pid%10000;
  const origin="http://127.0.0.1:"+port;
  const demo=spawn(process.execPath,["tests/plugin-preview.mjs","--media-evidence"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready]=await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const desktop={width:1440,height:1080},mobile={width:390,height:900};
  const context=await browser.newContext({viewport:desktop,reducedMotion:"reduce"});
  context.setDefaultTimeout(6500);
  const errors=[];
  context.on("weberror",e=>errors.push(e.error().message));
  await context.route("**/*",route=>{
    const req=route.request();
    if (!req.url().startsWith(origin+"/") || req.method()==="POST" && req.url().includes("/plugin-runs")) {
      errors.push("Unexpected request");
      return route.abort();
    }
    return route.continue();
  });
  const shot=async(name,target,opts={})=>{
    if (process.env.MEDIA_SCREENSHOTS)
      await target.screenshot({path:join(process.env.MEDIA_SCREENSHOTS,name+".png"),...opts});
  };
  const fits=async page=>assert.deepEqual(await page.evaluate(()=>{
    const elements=document.querySelectorAll(".pr-line,.pr-result,.pr-tag,.pr-evidence,.media-row,.result,.badge,.evidence");
    return [document.documentElement,...elements].filter(e=>e.clientWidth<e.scrollWidth).map(e=>e.className);
  }),[]);
  const page=await context.newPage();
  await page.addInitScript(() => localStorage.setItem("np-theme","light"));
  await page.goto(origin);
  const panel=page.locator(".pr-results");
  await panel.waitFor();
  await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
  assert.equal(await panel.locator("details").count(),10);
  assert.equal(await panel.locator(".pr-result").count(),20);
  const summary=await panel.locator(".pr-result").allTextContents();
  assert.ok(summary.some(text=>text.includes("HTTP 200 · 响应已截断")));
  assert.ok(summary.some(text=>text.includes("HTTP 403 · 需要安全验证")));
  const notice=page.locator("#pr-fields > .pr-note").filter({hasText:"Google 公共 DNS"});
  assert.match(await notice.innerText(),/查询所选服务的域名.+不验证实际播放、订阅或 AI 对话权限/);
  assert.ok(await notice.isVisible());
  assert.match(await page.locator(".pr-totals").innerText(),/播放.+权限均未知/);
  await panel.locator(".pr-title").click();
  await fits(page);
  await shot("desktop",page,{fullPage:true});
  await panel.locator("summary").first().press("Enter");
  assert.match(await panel.locator("details[open]").innerText(),/不能确认直连/);
  await panel.locator(".pr-title").click();
  await shot("evidence",page.locator(".pr-report"));
  await page.click("#np-theme");
  await page.waitForSelector("html.dark");
  await shot("dark",page.locator(".pr-report"));
  await page.click("#np-theme");
  await page.check("#pr-issues");
  const filtered=await panel.locator("details").count();
  assert.ok(filtered>0 && filtered<10);
  assert.match(await panel.innerText(),/网络异常/);
  assert.doesNotMatch(await panel.innerText(),/HBO Max|YouTube/);
  await page.uncheck("#pr-issues");
  assert.equal(await panel.locator("details").count(),10);
  const base=origin+"/api/servers/jp/";
  const {latest}=await (await context.request.get(base+"plugin-runs?plugin="+release.id)).json();
  const response=await context.request.post(base+"plugin-shares?plugin="+release.id,{
    headers:{origin},data:{run_id:latest.run_id,hours:1,include_text:false},
  });
  assert.equal(response.status(),201);
  const {share}=await response.json();
  const pub=await context.newPage();
  await pub.goto(origin+"/share#"+share.token);
  const list=pub.locator("#report .media");
  await list.waitFor();
  assert.deepEqual(await list.locator(".result").allTextContents(),summary);
  const filters=pub.locator(".filters button");
  await filters.last().click();
  assert.equal(await list.locator("details:visible").count(),filtered);
  await filters.first().click();
  await shot("share",pub,{fullPage:true});
  await list.locator("summary").first().press("Enter");
  assert.match(await list.locator("details[open]").innerText(),/不能确认直连/);
  await list.locator(".labels").click();
  await page.setViewportSize(mobile);
  await page.click("#pr-report-tab");
  await page.mouse.move(0,0);
  await page.evaluate(()=>window.scrollTo({top:0,behavior:"instant"}));
  await shot("mobile",page,{fullPage:true});
  await page.click("#pr-settings-tab");
  assert.ok(await notice.isVisible());
  await shot("settings-mobile",page,{fullPage:true});
  await page.click("#pr-report-tab");
  await pub.setViewportSize(mobile);
  await shot("share-mobile",pub,{fullPage:true});
  await panel.locator("summary").first().press("Enter");
  for (const width of [320,360,390,520,768,960,1100,1280,1440]) {
    await page.setViewportSize({width,height:880});
    await pub.setViewportSize({width,height:880});
    await fits(page);
    await fits(pub);
  }
  await page.evaluate(runId=>openPluginRunner("jp","featherprobe-media",false,runId),latest.run_id);
  await page.waitForSelector(".pr-report:has-text('通知关联报告') .pr-results");
  assert.deepEqual(await panel.locator(".pr-result").allTextContents(),summary);
  const previous={...latest,version:old.version,report:old,fresh:false,params:{...latest.params,services:["netflix"]}};
  const openNotice=async run=>{
    await page.route(base+"plugin-runs/"+latest.run_id+"?plugin="+release.id,route=>route.fulfill({json:run}),{times:1});
    await page.evaluate(runId=>openPluginRunner("jp","featherprobe-media",false,runId),latest.run_id);
  };
  await openNotice({...latest,version:"0.2.0",report:{...sample,version:"0.2.0"},fresh:false});
  await page.waitForSelector(".pr-name p:has-text('v0.2.0')");
  assert.deepEqual(await panel.locator(".pr-result").allTextContents(),summary);
  await openNotice(previous);
  await page.waitForSelector(".pr-name p:has-text('v0.1.0')");
  assert.equal(await panel.locator(".pr-result").count(),2);
  assert.doesNotMatch(await panel.textContent(),/非自制片可见|解析一致|DNS/);
  await openNotice({...previous,report:sample});
  await page.waitForSelector("#pr-status:has-text('插件版本已变化')");
  assert.equal(await panel.count(),0);
  assert.deepEqual(errors,[]);
});
