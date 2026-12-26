// Optional browser smoke test. Requires Chrome and playwright-core (can be supplied
// via NODE_PATH). Uses the loopback fixture and in-memory data only.
// From server/: node --test tests/report-sharing-ui.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";

const require = createRequire(import.meta.url);
let chromium;
try { ({chromium} = require("playwright-core")); }
catch (err) { if (err.code !== "MODULE_NOT_FOUND") throw err; }

test("report sharing from the runner and server share-card manager", {skip:!chromium && "Requires Chrome and playwright-core"}, async t => {
  const port = 18000 + process.pid % 10000;
  const origin = "http://127.0.0.1:" + port;
  const demo = spawn(process.execPath,["tests/plugin-preview.mjs"],{
    env:{...process.env,PORT:String(port)}, stdio:["ignore","pipe","inherit"],
  });
  t.after(() => demo.kill());
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(() => browser.close());
  const context = await browser.newContext({reducedMotion:"reduce"});
  // Check the copied link without reading or replacing the user's clipboard.
  await context.addInitScript(() => {
    let copied = "";
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:{
      async writeText(text) { copied = String(text); },
      async readText() { return copied; },
    }});
  });
  const errors = [];
  context.on("page",page => page.on("pageerror",err=>errors.push(err.message)));
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(origin);
  await page.waitForFunction(()=>state.loggedIn && state.servers.size && state.view==="plugins");
  const dialog = page.locator("#report-sharing");
  const share = async (node,plugin,width) => {
    await page.setViewportSize({width,height:820});
    await page.evaluate(([id,pid]) => openPluginRunner(id,"featherprobe-"+pid),[node,plugin]);
    await page.waitForSelector("#pr-share",{state:"attached"});
    if (await page.locator("#pr-report-tab").isVisible()) await page.click("#pr-report-tab");
    await page.waitForSelector("#pr-origin");
    if (plugin === "media") await page.check("#pr-issues");
    await page.click("#pr-share");
    await dialog.locator("form").waitFor();
    assert.equal(await dialog.locator("[name=hours]:checked").inputValue(),"24");
    assert.ok(await dialog.evaluate(el => el.clientWidth >= el.scrollWidth));
    assert.equal(await page.evaluate(()=>document.activeElement.id),"rs-close");
  };
  const checkQuality = async report => {
    const card = report.locator(".iq-report");
    await card.waitFor();
    const table = card.locator('[role="table"][aria-label="IPv4 IP 质量四源对照"]');
    assert.deepEqual(await table.locator('[role="columnheader"]').allTextContents(),
      ["指标","ScoreIP","IP99","FFraud","ipto"]);
    const scores = table.locator('[role="row"]').filter({hasText:"风险分"});
    assert.deepEqual(await scores.locator('[role="cell"]').allTextContents(),["35","72","12","—"]);
    assert.match(await card.innerText(),/分类有分歧/);
    assert.match(await card.locator(".iq-off").innerText(),/IPv6\s*未取得出口地址/);
    assert.doesNotMatch(await card.innerText(),/summary|notice| · 0|scoreip_v4/);
  };
  const urls = new Map();
  for (const [node,plugin,width,hours] of [
    ["jp","media",375,24],["de","trace",1440,1],["hk","load",768,168],["de","backtrace",320,24],["hk","ipquality",375,1],
  ]) {
    await share(node,plugin,width);
    const asset = "/plugins/"+plugin+"/icon.svg";
    for (const selector of [".pr-avatar .np-logo img",".rs-context .np-logo img"]) {
      assert.equal(await page.locator(selector).getAttribute("src"),asset);
      await page.locator(selector).evaluate(img=>img.decode());
    }
    if (plugin==="trace" || plugin==="backtrace" || plugin==="ipquality") assert.equal(await page.isChecked("#rs-text"),false);
    else assert.equal(await page.locator("#rs-text").count(),0);
    if (plugin==="ipquality") {
      assert.equal(await page.locator(".pr-name p").count(),0);
      assert.match(await dialog.innerText(),/公网 IP 默认隐藏/);
      const output = page.locator("#pr-output");
      await checkQuality(output);
      assert.match(await output.innerText(),/203\.0\.113\.7/);
      assert.match(await output.innerText(),/AS64500 · Example Cloud/);
      assert.ok(await dialog.locator("[type=submit]").isDisabled());
      await page.check("#rs-review");
    }
    if (plugin==="load") {
      const notice = await dialog.locator(".rs-notice").textContent();
      assert.match(notice,/仅分享本次系统指标/);
      assert.match(notice,/进程排行、进程名和 PID 不会公开/);
      assert.doesNotMatch(notice,/完整报告/);
    }
    assert.equal(await dialog.locator("li").count(),0);
    await page.check('[name=hours][value="'+hours+'"]');
    const response = page.waitForResponse(r=>r.url().includes("/plugin-shares") && r.request().method()==="POST");
    await dialog.locator("[type=submit]").click();
    const {share:created} = await (await response).json();
    assert.equal(created.expires_at-created.created_at,hours*3600000);
    const url = origin+"/share#"+created.token;
    urls.set(plugin,url);
    await dialog.locator('[data-action=copy]').click();
    await dialog.getByText("已复制",{exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),url);
    const popup = context.waitForEvent("page");
    await dialog.locator("a").click();
    const publicPage = await popup;
    publicPage.setDefaultTimeout(6000);
    await publicPage.waitForSelector("#report .cover");
    assert.equal(await publicPage.locator(".hero .np-logo img").getAttribute("src"),asset);
    await publicPage.locator(".hero .np-logo img").evaluate(img=>img.decode());
    assert.equal(publicPage.url(),url);
    await publicPage.evaluate(()=>document.fonts.ready);
    for (const viewport of new Set([320,375,680,768,1360,width])) {
      await publicPage.setViewportSize({width:viewport,height:820});
      assert.ok(await publicPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),
        plugin+" overflows the viewport at "+viewport+"px");
    }
    if (plugin==="media" || plugin==="backtrace") {
      const filters=publicPage.locator(".filters button");
      const rows=publicPage.locator("details:visible");
      const all=await rows.count();
      await filters.last().click();
      assert.ok(await rows.count()>0 && await rows.count()<all);
      await rows.first().locator("summary").press("Enter");
      assert.equal(await publicPage.locator("details[open]").count(),1);
      await filters.first().click();
      assert.equal(await rows.count(),all);
    }
    if (plugin==="load") {
      assert.equal(created.include_text,false);
      const report = await publicPage.textContent("#report");
      assert.match(report,/系统性能诊断/);
      assert.match(report,/CPU 忙碌/);
      assert.doesNotMatch(report,/cpu_top|rss_top/);
      // The printed URL must not act as a bearer token.
      await publicPage.evaluate(()=>window.dispatchEvent(new Event("beforeprint")));
      assert.equal(publicPage.url(),origin+"/share");
      await publicPage.evaluate(()=>window.dispatchEvent(new Event("afterprint")));
      assert.equal(publicPage.url(),url);
      await publicPage.click("#copy");
      await publicPage.getByText("分享链接已复制").waitFor();
      assert.equal(await publicPage.evaluate(()=>navigator.clipboard.readText()),url);
    }
    if (plugin==="media") assert.match(await publicPage.textContent("#report"),/Netflix/);
    if (plugin==="ipquality") {
      assert.equal(created.include_text,false);
      const report=publicPage.locator("#report");
      await checkQuality(report);
      assert.match(await report.innerText(),/出口地址已隐藏/);
      assert.doesNotMatch(await report.textContent(),/203\.0\.113|2001:db8|AS64500|Example Cloud|EXAMPLE-NET|排名|summary|notice|scoreip_v4/);
    }
    if (plugin==="trace") assert.doesNotMatch(await publicPage.textContent("#report"),/192\.0\.2\./);
    await publicPage.close();
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"detached"});
    assert.equal(await page.evaluate(()=>document.activeElement.id),"pr-share");
  }
  // An unfamiliar field set requires explicit review. Changing the scope
  // must clear that decision, including the optional raw text fields.
  await page.route("**/plugin-shares?plugin=featherprobe-trace",async route=>{
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),needs_review:true}});
  });
  await share("de","trace",375);
  const submit = dialog.locator("[type=submit]");
  assert.ok(await submit.isDisabled());
  assert.doesNotMatch(await page.textContent("#rs-fields"),/address/);
  await page.check("#rs-review");
  assert.ok(await submit.isEnabled());
  await page.check("#rs-text");
  assert.ok(await submit.isDisabled());
  assert.match(await page.textContent("#rs-fields"),/address/);
  await page.check("#rs-review");
  const write = page.waitForRequest(r=>r.url().includes("/plugin-shares") && r.method()==="POST");
  await submit.click();
  const body = (await write).postDataJSON();
  assert.equal(body.include_text,true);
  assert.deepEqual(body.reviewed_fields.sort(),["address","destination","hop","rtt_ms","status"]);
  await dialog.locator(".rs-new").waitFor();
  await page.click("#rs-close");
  await page.click("#pr-share");
  await dialog.locator("form").waitFor();
  await page.evaluate(()=>openPluginRunner("sg","featherprobe-trace"));
  await dialog.waitFor({state:"detached"});
  await page.click("#pr-report-tab");
  await page.waitForSelector("#pr-output .pr-empty");
  await page.click("#pr-share");
  await dialog.locator(".rs-empty").waitFor();
  assert.equal(await dialog.locator("[type=submit]").count(),0);
  await page.click("#rs-close");

  await page.evaluate(()=>openShareModal("de"));
  await page.click("#rs-manage");
  await dialog.locator("li").first().waitFor();
  assert.equal(await dialog.locator("li").count(),3);
  const item = dialog.locator("li").filter({has:page.locator('a[href="'+urls.get("trace")+'"]')});
  await item.locator("[data-action=revoke]").click();
  await item.locator("[data-action=cancel]").click();
  await item.locator("[data-action=revoke]").click();
  await item.locator("[data-action=confirm]").click();
  await item.waitFor({state:"detached"});
  assert.equal(await dialog.locator("li").count(),2);
  const revoked = await browser.newPage();
  await revoked.goto(urls.get("trace"));
  await revoked.getByText("分享链接已失效").waitFor({timeout:6000});
  await page.evaluate(()=>showLogin());
  assert.equal(await dialog.count(),0);
  assert.deepEqual(errors,[]);
});
