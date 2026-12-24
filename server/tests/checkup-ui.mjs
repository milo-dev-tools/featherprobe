// Loopback-only browser exercise. A synthetic media failure must not lose the
// earlier system report or prevent the later network checks from running.
import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (error) { if (error.code!=="MODULE_NOT_FOUND") throw error; }

test("checkup browser flow on an isolated simulated node",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=38000+process.pid%10000;
  const origin="http://127.0.0.1:"+port;
  const demo=spawn(process.execPath,["tests/plugin-preview.mjs","--checkup"],{
    cwd:new URL("../",import.meta.url),
    env:{...process.env,PORT:String(port),CHECKUP_FAIL:"featherprobe-media"},
    stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready]=await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:980},reducedMotion:"reduce",acceptDownloads:true});
  context.setDefaultTimeout(9000);
  const errors=[],posts=[],cancels=[];
  const endpoint=origin+"/api/servers/jp/plugin-runs";
  context.on("weberror",e=>errors.push(e.error().message));
  let joinNext=false,owner;
  await context.route("**/*",async route=>{
    const req=route.request(),url=req.url();
    if (!url.startsWith(origin+"/") || /\/(plugin-shares|automation|manage|plugin-advanced)(?:[/?]|$)/.test(url)) {
      errors.push("Unexpected request "+new URL(url).pathname);
      return route.abort();
    }
    if (req.method()==="POST") {
      if (url===endpoint) {
        posts.push(req.postDataJSON());
        if (joinNext) {
          joinNext=false;
          owner=await (await route.fetch()).json();
        }
      } else if (url.startsWith(endpoint+"/") && /\/cancel(?:[?]|$)/.test(url)) cancels.push(url);
      else { errors.push("Unexpected write "+url); return route.abort(); }
    }
    return route.continue();
  });
  const page=await context.newPage();
  const keys=()=>page.locator("[data-pick]:checked").evaluateAll(fields=>fields.map(field=>field.dataset.pick));
  const pick=key=>page.click('[data-pick="'+key+'"]');
  const result=key=>page.locator('[data-result="'+key+'"]');
  const status=key=>result(key).getAttribute("data-status");
  const done=()=>page.waitForSelector("#cu-again:visible",{timeout:25000});
  const fits=async(...widths)=>{
    for (const width of widths) {
      await page.setViewportSize({width,height:900});
      const overflow=await page.evaluate(()=>{
        const cards=document.querySelectorAll("#cu,#cu-main,#cu-aside,.cu-item,.cu-box,.cu-paper,[data-result]");
        return [document.documentElement,...cards].filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+1)
          .map(el=>el.id||el.className||el.tagName);
      });
      assert.deepEqual(overflow,[],"overflow at "+width+"px: "+overflow.join(", "));
    }
  };

  await page.goto(origin);
  await page.waitForSelector("#cu-node");
  assert.equal(await page.inputValue("#cu-node"),"jp");
  assert.deepEqual(await keys(),["load","netdiag","security","docker"]);
  assert.equal(await page.locator("[data-pick]").count(),13);
  assert.match(await page.innerText("#cu-aside"),/不发起外部探测/);
  await fits(320,390,768,1280);
  await page.selectOption("#cu-node","sg");
  await page.waitForSelector(".cu-unavailable");
  assert.deepEqual(await keys(),["load","docker"]);
  await page.selectOption("#cu-node","kr");
  await page.waitForSelector("#cu-start:disabled");
  assert.match(await page.innerText("#cu-main"),/离线/);
  await page.selectOption("#cu-node","jp");
  await page.waitForSelector("[data-pick=netdiag]");
  await page.click('[data-list=checks][value=bgp]');
  assert.match(await page.innerText("#cu-aside"),/RIPEstat/);
  await page.click("[data-preset=standard]");
  const standard=["load","netdiag","security","docker","ipquality","media","trinet","trace"];
  assert.deepEqual(await keys(),standard);
  assert.equal(await page.isChecked('[data-list=checks][value=bgp]'),false);
  assert.deepEqual(posts,[]);
  await page.click("#cu-start");
  await done();
  assert.deepEqual(posts.map(r=>r.plugin),standard.map(k=>"featherprobe-"+k));
  assert.deepEqual(posts[1].params.checks,["local"]);
  assert.equal(posts[0].params.processes,"summary");
  assert.equal(posts[2].params.detail,"summary");
  assert.equal(posts[3].params.detail,"summary");
  assert.equal(await status("media"),"failed");
  for (const key of standard.filter(k=>k!=="media")) {
    assert.match(await status(key),/^(ok|partial)$/,key);
    assert.doesNotMatch(await result(key).innerText(),/无法核对报告格式|undefined|NaN/);
  }
  await fits(320,390,820,1280);
  await page.click("#cu-preview");
  const paper=page.locator(".cu-paper");
  const redacted=await paper.innerText();
  assert.match(redacted,/系统性能诊断/);
  assert.match(redacted,/HTTPS 路由跟踪/);
  const privateData=/东京|JP-01|Docker|安全巡检|网络环境诊断|全国三网|IP 质量|流媒体|(?:\d+\.){3}\d+|2001:db8|a1b2c3d4e5f6/;
  assert.doesNotMatch(redacted,privateData);
  assert.equal(await page.locator("[data-export=trinet],[data-export=netdiag]").count(),0);
  await fits(320,390,1280);
  await page.click("#cu-private");
  assert.equal(await status("media"),"failed");

  // Drill into the exact run, then restore the same partial batch.
  const submitted=posts.length;
  await page.click("[data-detail=load]");
  await page.waitForSelector("#pr-output .pr-diagnostics");
  assert.match(await page.innerText("#pr-back"),/返回验机报告/);
  await page.click("#pr-back");
  await done();
  assert.equal(await status("media"),"failed");
  assert.equal(posts.length,submitted);

  // Mail is never selected by a preset. Even a full report stays private.
  await page.click("#cu-again");
  await page.click("#cu-clear");
  await pick("mailcheck");
  assert(await page.isChecked('[data-list=checks][value=smtp]'));
  assert.match(await page.innerText("#cu-aside"),/最多 3 次 SMTP 连接/);
  await page.check('[data-list=checks][value=dns]');
  assert.match(await page.innerText("#cu-aside"),/ipify、Google 公共 DNS/);
  assert.doesNotMatch(await page.innerText("#cu-aside"),/ipto/);
  await page.check('[data-list=checks][value=reputation]');
  await page.selectOption('[data-field=ip]',"both");
  assert.match(await page.innerText("#cu-aside"),/最多 6 次 SMTP 连接.*不发信.*Google 公共 DNS、ipto/);
  await page.click("#cu-start");
  await done();
  assert.match(await result("mailcheck").innerText(),/收到 220/);
  assert.match(await result("mailcheck").innerText(),/回指一致/);
  assert.match(await result("mailcheck").innerText(),/未发信/);
  assert.equal(await page.locator("#cu-preview").count(),0);

  // A private-only cache hit belongs to JP, even across node switches.
  await page.click("#cu-again");
  await page.click("#cu-clear");
  await pick("netdiag");
  await page.click("#cu-start");
  await done();
  assert.match(await result("netdiag").innerText(),/缓存/);
  assert.equal(await page.locator("#cu-preview").count(),0);
  await page.selectOption("#cu-node","sg");
  await page.waitForSelector("#cu-start");
  assert.equal(await page.locator("[data-result],#cu-last").count(),0);
  await page.selectOption("#cu-node","jp");
  await done();
  assert.match(await result("netdiag").innerText(),/缓存/);
  await page.click("#cu-again");
  await page.click("#cu-clear");
  assert(await page.isDisabled("#cu-start"));
  await pick("benchmark");
  await pick("regionspeed");
  await page.selectOption('[data-field="cpu_threads"]',"2");
  await page.selectOption('[data-field="disk_mode"]',"both");
  assert.match(await page.innerText(".cu-budget"),/80 MiB/);
  assert.match(await page.innerText(".cu-budget"),/10 MiB/);
  await fits(320,390,1440);
  posts.length=0;
  await page.click("#cu-start");
  await page.waitForSelector("#pr-benchmark[open]");
  assert.match(await page.innerText("#pr-benchmark-title"),/硬件测评/);
  assert.equal(posts.length,1);
  assert.equal(posts[0].confirmation,"prepare");
  assert(await page.isDisabled("#pr-benchmark-run"));
  await page.check("#pr-thread-consent");
  await page.click("#pr-benchmark-run");
  await page.waitForSelector('#pr-benchmark-title:has-text("分地区测速")');
  assert.equal(posts.length,3);
  assert.equal(posts[1].confirm,true);
  assert.equal(posts[1].multithread_confirmed,true);
  assert.deepEqual(posts[1].params,posts[0].params);
  assert.equal(posts[2].confirmation,"prepare");
  await page.click("#pr-benchmark-cancel");
  await done();
  assert.match(await status("benchmark"),/^(ok|partial)$/);
  assert.equal(await status("regionspeed"),"skipped");
  assert.deepEqual(posts.filter(r=>r.confirm===true).map(r=>r.plugin),["featherprobe-benchmark"]);
  await page.click("#cu-preview");
  assert.equal(await page.isChecked("[data-export=benchmark]"),false);
  assert(await page.isDisabled("#cu-md"));
  await page.click("[data-export=benchmark]");
  assert.match(await paper.innerText(),/硬件测评/);
  assert.doesNotMatch(await paper.innerText(),/分地区测速|东京|JP-01/);
  for (const type of ["md","png","pdf"]) {
    const [file]=await Promise.all([page.waitForEvent("download"),page.click("#cu-"+type)]);
    assert.equal(await file.failure(),null);
    assert(file.suggestedFilename().endsWith("."+type));
    const contents=await readFile(await file.path());
    if (type==="md") {
      assert.match(contents.toString(),/硬件测评/);
      assert.doesNotMatch(contents.toString(),privateData);
    } else if (type==="pdf") assert(contents.toString("ascii",0,5)==="%PDF-");
    else assert.equal(contents.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  }
  await page.click("#cu-private");
  await page.click("#cu-again");
  await page.click("#cu-clear");
  await pick("benchmark");
  await pick("regionspeed");
  posts.length=0;
  await page.click("#cu-start");
  await page.waitForSelector('#pr-benchmark-title:has-text("硬件测评")');
  await page.click("#pr-benchmark-cancel");
  await page.waitForSelector('#pr-benchmark-title:has-text("分地区测速")');
  await page.click("#pr-benchmark-run");
  await done();
  assert.equal(await status("benchmark"),"skipped");
  assert.match(await status("regionspeed"),/^(ok|partial)$/);
  assert.deepEqual(posts.filter(r=>r.confirm===true).map(r=>r.plugin),["featherprobe-regionspeed"]);
  await page.click("#cu-again");
  await page.click("[data-preset=local]");
  await page.check("#cu-refresh");
  posts.length=0;
  const [first]=await Promise.all([
    page.waitForResponse(r=>r.url()===endpoint && r.request().method()==="POST"),
    page.click("#cu-start"),
  ]);
  const run=await first.json();
  assert.equal(run.started,true);
  assert(await page.isDisabled("#cu-node"));
  await page.click("#cu-stop");
  await done();
  assert.equal(posts.length,1);
  assert.equal(cancels.length,1);
  assert(cancels[0].startsWith(endpoint+"/"+run.run_id+"/cancel"));
  assert.equal(await status("load"),"cancelled");
  assert.equal(await status("netdiag"),"skipped");

  // Reproduce a coalesced submission by creating the first caller's run
  // on loopback immediately before allowing this page's request through.
  await page.click("#cu-again");
  await page.click("[data-preset=local]");
  if (!await page.isChecked("#cu-refresh")) await page.check("#cu-refresh");
  posts.length=0;
  joinNext=true;
  const [joined]=await Promise.all([
    page.waitForResponse(r=>r.url()===endpoint && r.request().method()==="POST"),
    page.click("#cu-start"),
  ]);
  const waiting=await joined.json();
  assert.equal(owner.started,true);
  assert.equal(waiting.run_id,owner.run_id);
  assert(!Object.hasOwn(waiting,"started"));
  await page.click("#cu-stop");
  await done();
  assert.equal(await status("load"),"cancelled");
  assert.match(await result("load").innerText(),/未取消其他会话/);
  assert.equal(posts.length,1);
  assert.equal(cancels.length,1);
  // Leaving stops further dispatch. The submitted job is left alone.
  await page.waitForTimeout(400);
  await page.setViewportSize({width:1440,height:960});
  await page.click("#cu-again");
  await page.click("[data-preset=local]");
  await page.check("#cu-refresh");
  posts.length=0;
  await Promise.all([
    page.waitForResponse(r=>r.url()===endpoint && r.request().method()==="POST"),
    page.click("#cu-start"),
  ]);
  await page.click("#pr-back");
  await page.click("[data-quick=jp]");
  await page.click("[data-detail-tab=plugins]");
  await page.click("#d-checkup");
  await done();
  await page.waitForTimeout(900);
  assert.equal(posts.length,1);
  assert.equal(cancels.length,1);
  assert.equal(await status("netdiag"),"skipped");
  assert.match(await result("load").innerText(),/可能仍在运行/);
  assert.deepEqual(errors,[]);
});
