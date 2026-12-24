// The in-memory preview uses a disposable key, mock nodes and no disk workload.
import {test} from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {join} from "node:path";
let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }

test("private and public diagnostic reports, sample selection and manual disk review",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=42000+process.pid%8000;
  const origin="http://127.0.0.1:"+port;
  const demo=spawn(process.execPath,["tests/plugin-preview.mjs","--diagnostics"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready]=await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1390,height:1030},reducedMotion:"reduce"});
  const errors=[],runs=[];
  context.setDefaultTimeout(10000);
  await context.route("**/*",async route=>{
    const req=route.request();
    if (!req.url().startsWith(origin+"/")) {
      errors.push("unexpected external request");
      return route.abort();
    }
    if (req.method()==="POST" && req.url().endsWith("/plugin-runs")) runs.push(req.postDataJSON());
    return route.continue();
  });
  context.on("weberror",e=>errors.push(e.error().message));
  const page=await context.newPage();
  const report=page.locator(".pr-diagnostics");
  const screenshot=async name=>{
    if (process.env.DIAGNOSTICS_SCREENSHOTS)
      await page.screenshot({path:join(process.env.DIAGNOSTICS_SCREENSHOTS,name+".png")});
  };
  await page.goto(origin);
  await report.waitFor();
  await page.waitForSelector("#pr-run:enabled");
  assert.match(await report.innerText(),/未见读写[\s\S]*1\.001 秒[\s\S]*接口缺失/);
  assert.equal(await page.locator("#pr-server").inputValue(),"hk");
  if (process.env.DIAGNOSTICS_SCREENSHOTS) {
    await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
    await page.locator(".pd-summary").click();
  }
  await screenshot("desktop");
  const latest=await (await context.request.get(origin+"/api/servers/hk/plugin-runs?plugin=featherprobe-load")).json();
  const response=await context.request.post(origin+"/api/servers/hk/plugin-shares?plugin=featherprobe-load",{
    headers:{origin},data:{run_id:latest.latest.run_id,hours:1,include_text:false},
  });
  assert.equal(response.status(),201);
  const {share}=await response.json();
  const shared=await context.newPage();
  const data=shared.waitForResponse(r=>r.url().endsWith("/api/public/plugin-report"));
  await shared.goto(origin+"/share#"+share.token);
  const snapshot=await (await data).json();
  assert.equal(snapshot.results.length,25);
  assert(snapshot.results.every(r=>r.rank===0 && r.name===null && r.pid===null));
  await shared.locator("#report .pd-values").waitFor();
  assert.match(await shared.locator("#report").innerText(),/未见读写[\s\S]*接口缺失/);
  assert.equal(await shared.locator("#pr-disk-benchmark").count(),0);
  await shared.close();
  for (const [id,pattern] of [["jp",/速率不可用[\s\S]*部分可用/],["de",/< 0\.01 MiB\/s[\s\S]*全部可用/],["hk",/接口缺失/]]) {
    await page.selectOption("#pr-server",id);
    await report.filter({hasText:pattern}).waitFor();
    if (id==="jp") await screenshot("restricted");
  }
  await page.setViewportSize({width:390,height:844});
  await page.click("#pr-report-tab");
  await report.waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.locator(".pd-group").nth(2).evaluate(el=>el.scrollIntoView({block:"center"}));
  await screenshot("mobile");
  await page.click("#pr-settings-tab");
  await page.selectOption("#pr-param-seconds","2");
  await page.selectOption("#pr-param-processes","summary");
  await page.click("#pr-run");
  await report.filter({hasText:"2.001 秒"}).waitFor();
  assert.equal(await report.locator(".pd-rank").count(),0);
  assert.deepEqual(runs.map(r=>r.params),[{seconds:2,processes:"summary"}]);
  await page.click("#pr-disk-benchmark");
  await page.waitForSelector("#pr-run:enabled");
  assert.equal(await page.locator("#pr-server").inputValue(),"hk");
  assert.deepEqual(await page.locator("#pr-param-items input:checked").evaluateAll(els=>els.map(e=>e.value)),["disk"]);
  assert.equal(runs.length,1);
  await page.click("#pr-run");
  await page.waitForSelector("#pr-benchmark[open]");
  assert.deepEqual(runs[1].params.items,["disk"]);
  assert.equal(runs[1].confirmation,"prepare");
  assert.match(await page.locator("#pr-benchmark-budget").innerText(),/写入[\s\S]*64 MiB[\s\S]*本次不测速/);
  await screenshot("review");
  await page.click("#pr-benchmark-cancel");
  await page.waitForSelector("#pr-run:enabled");
  assert(!runs.some(r=>r.confirm===true));
  assert.deepEqual(errors,[]);
});
