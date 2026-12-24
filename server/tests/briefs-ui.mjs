// This preview uses simulated nodes and plugin runs, never an Agent or public endpoint.
import assert from "node:assert/strict";
import {test} from "node:test";
import {spawn} from "node:child_process";
import {createRequire} from "node:module";
import {once} from "node:events";
import sample from "../../plugins/benchmark/previous/report.example.json" with {type:"json"};

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (err) { if (err.code !== "MODULE_NOT_FOUND") throw err; }

test("inspection and handoff previews stay read-only, scoped and private by default",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t => {
  const port = 30000 + process.pid % 10000;
  const demo = spawn(process.execPath,["tests/plugin-preview.mjs","--atlas"],{
    env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(() => demo.kill());
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(() => browser.close());
  const page = await browser.newPage({reducedMotion:"reduce",viewport:{width:1280,height:840}});
  page.setDefaultTimeout(5500);
  const errors = [],writes = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("request",r => { if (r.method() !== "GET") writes.push(r.url()); });
  // Intercept clipboard writes as well, so running this test preserves the host clipboard.
  await page.addInitScript(() => Object.defineProperty(navigator,"clipboard",{
    value:{writeText:async text => { window.copiedText = text; }},
  }));
  await page.goto("http://127.0.0.1:" + port);
  const preview = page.locator("#brief-text");
  const copy = page.locator("#brief-copy");
  const check = name => page.locator('[data-brief-plugin="featherprobe-'+name+'"]');
  async function inspect(id) {
    await page.evaluate(id => openDetail(id,"plugins"),id);
    await page.click("#brief-preview");
    await preview.waitFor();
    return preview.textContent();
  }
  await page.click('[data-nav="servers"]');
  await page.locator('#grid [data-id="hk"]').first().click();
  await page.click('[data-detail-tab="plugins"]');
  await check("media").waitFor();
  assert.match(await check("media").textContent(),/去启用/);
  assert.match(await check("benchmark").textContent(),/升级说明/);
  await page.click("#brief-preview");
  await preview.waitFor();
  const first = await preview.textContent();
  assert.match(first,/IPv4 各源分数 ScoreIP 35.*IP99 72.*FFraud 12.*明确命中 IP99 代理/);
  assert.match(first,/12\/13 个目标到达末跳/);
  assert.match(first,/服务可达性 · 暂无报告/);
  assert.doesNotMatch(first,/HongKong|hk-01|203\.0\.|192\.0\.|2001:|AS64500|EXAMPLE|219\.141|https?:\/\/|AS[0-9]{3,}/);
  assert.ok(await page.locator("#brief-identity").isHidden());
  await copy.click();
  assert.equal(await page.evaluate(() => window.copiedText),first);
  await page.keyboard.press("Escape");
  await check("ipquality").click();
  await page.waitForSelector("#pr-origin");
  assert.equal(await page.inputValue("#pr-server"),"hk");
  await page.click("#pr-back");
  await check("media").click();
  await page.waitForSelector("#pr-enable");
  await page.click("#pr-back");
  await check("media").waitFor();

  // A failed run must not silently fall back to the preceding good report.
  const reroute = "**/hk/plugin-runs?plugin=featherprobe-*";
  await page.route(reroute,async route => {
    if (route.request().url().endsWith("-media")) return route.fulfill({status:500,json:{}});
    const response = await route.fetch();
    const {latest} = await response.json();
    const data = latest.plugin === "featherprobe-ipquality"
      ? {latest:{...latest,status:"failed",report:null},previous:latest}
      : {latest:{...latest,server_id:"other-node"}};
    await route.fulfill({json:data});
  });
  const bad = await inspect("hk");
  assert.match(bad,/未成功/);
  assert.match(bad,/无法核对记录/);
  assert.match(bad,/读取失败/);
  assert.doesNotMatch(bad,/ScoreIP 35|末跳/);
  assert.ok(await copy.isDisabled());
  await page.click("#brief-close");
  await page.unroute(reroute);

  const media = await inspect("jp");
  assert.match(media,/IPv4 公开页面 8 可达 · 1 受限 · 1 未知 · 0 异常.*IPv6 公开页面 2 可达 · 3 受限 · 4 未知 · 1 异常.*不验证实际播放或账号权限/);
  assert.doesNotMatch(media,/风险分|香港|Tokyo/);
  await page.click("#brief-close");
  await check("ipquality").click();
  await page.waitForSelector('#plugins-panel [data-install-node="jp"]');
  assert.match(await page.innerText("#plugins-panel"),/IP 质量/);

  let mismatch = false;
  await page.route("**/de/plugin-runs?plugin=featherprobe-benchmark",async route => {
    const digest = await page.evaluate(() => pluginDirectory.get("featherprobe-benchmark").descriptor_sha256);
    await route.fulfill({json:{latest:{...sample,server_id:"de",report:sample,finished_at:sample.checked_at_ms+5900,
      descriptor_sha256:mismatch ? "0".repeat(64) : digest,status:"succeeded",fresh:false}}});
  });
  const hardware = await inspect("de");
  assert.match(hardware,/单核 1200 分.*写盘 600 MiB\/s.*下载 96 Mbps/);
  assert.match(hardware,/历史结果/);
  assert.doesNotMatch(hardware,/可能受限|命中缓存/);
  await page.click("#brief-close");
  mismatch = true;
  assert.doesNotMatch(await inspect("de"),/1200 分/);
  await page.click("#brief-close");
  assert.match(await inspect("sg"),/尚无可汇总/);
  assert.ok(await copy.isDisabled());
  await page.click("#brief-close");
  assert.match(await inspect("kr"),/暂无报告/);
  await page.click("#brief-close");
  assert.match(await check("media").textContent(),/历史报告/);
  await page.click("#drawer-close");
  await page.click('[data-nav="alerts"]');
  const handoff = page.locator('#alerts-list [data-brief-alert="2"]');
  await handoff.press("Enter");
  assert.ok(await page.locator("#drawer").isHidden());
  assert.match(await preview.textContent(),/最近记录.*89\.0%.*85%/);
  assert.doesNotMatch(await preview.textContent(),/Singapore/);
  await page.check("#brief-name");
  assert.match(await preview.textContent(),/服务器 Singapore-02/);
  await copy.click();
  assert.equal(await page.evaluate(() => window.copiedText),await preview.textContent());
  await page.keyboard.press("Escape");
  await page.click('#alerts-list [data-alert-server="kr"] h3');
  await page.click('#d-alerts-list [data-brief-alert="1"]');
  assert.match(await preview.textContent(),/Agent 连接中断/);
  assert.doesNotMatch(await preview.textContent(),/Seoul|Singapore/);
  assert.ok(!await page.isChecked("#brief-name"));
  await page.click("#brief-close");
  await page.click("#drawer-close");
  assert.ok(await page.locator("#alerts-panel").isVisible());
  await page.evaluate(() => {
    const now = Date.now();
    state.alerts = [{id:9,server_id:"sg",server_name:"internal",group:"private",message:"private log",
      type:"cpu",metric:"cpu",value:41,peak_value:96,threshold:85,status:"recovered",
      started_at:now-180000,recovered_at:now,duration_ms:180000}];
    state.alertFilter = "all";
    renderAlerts();
  });
  await page.click('[data-brief-alert="9"]');
  const recovered = await preview.textContent();
  assert.match(recovered,/恢复时读数.*41.0%.*峰值 96.0%/);
  assert.match(recovered,/发生时间.*\n恢复时间.*\n持续 3 分钟/);
  assert.doesNotMatch(recovered,/internal|private|触发值/);
  await page.keyboard.press("Escape");
  await page.click("#np-theme");
  for (const [width,height] of [[320,640],[375,812],[812,375],[768,1024]]) {
    await page.setViewportSize({width,height});
    await inspect("hk");
    const fits = await page.evaluate(() => ["drawer","d-plugin-panel","brief-dialog","brief-text"].every(id=>{
      const el = document.getElementById(id);
      return el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth;
    }));
    assert.ok(fits,"Overflow at " + width);
    await page.keyboard.press("Escape");
  }
  await inspect("hk");
  await page.evaluate(() => showLogin());
  assert.equal(await preview.textContent(),"");
  assert.ok(await page.locator("#brief-dialog").isHidden());
  assert.deepEqual(writes,[]);
  assert.deepEqual(errors,[]);
});
