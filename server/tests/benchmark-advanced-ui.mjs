// Pure rendering and the loopback preview. No plugin binary or remote service.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import vm from "node:vm";
import {manifest as item,sample} from "./benchmark-advanced-fixture.mjs";
import {permissionProfile} from "../src/plugin-contract.js";
import {shareSnapshot} from "../src/report-shares.js";

const plugin = item.id;

async function renderer(report) {
  const ui = vm.createContext({esc:s=>String(s).replaceAll("<","&lt;"),pluginIcon:()=>""});
  for (const file of ["plugin-icons.js","plugin-report.js","share.js"])
    vm.runInContext(await readFile(new URL("../public/"+file,import.meta.url),"utf8"),ui);
  return {
    privateView:(items,disk_mode)=>ui.pluginReportViews(item,{report,params:{items,disk_mode}}),
    snapshot:include=>ui.renderSnapshot({...shareSnapshot(item,report,include,Object.keys(item.report.fields)),
      finished_at:Date.now(),expires_at:Date.now()+60000}),
    set:(kind,value,note,status=value==null?"unavailable":"ok")=>
      Object.assign(report.results.find(r=>r.kind===kind),{value,status,note}),
  };
}

test("advanced disk mode requires the reviewed descriptor and a compatible Agent",async () => {
  const listener = {addEventListener(){}};
  let current = item;
  const ui = vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},scheduleRender(){},
    api:async () => ({plugins:[current],supported:[plugin],permission_profiles:{[plugin]:permissionProfile(current)}}),
  });
  vm.runInContext(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"),ui);
  const info = agent_version => ui.pluginInfo({online:true,hello:{arch:"aarch64",plugins:[],
    agent_version,plugins_reported_at:1,capabilities:["plugins_v1","plugin_generic_v1","plugin_manage_v1",
      "plugin_install_v1","plugin_benchmark_v1"]}},current);
  await ui.pluginCatalog();
  assert.equal(info("0.13.0").action,"install");
  assert.ok(info("0.12.0").needsUpgrade);
  for (const disk_mode of [undefined,{...item.parameters.disk_mode,default:"both"},
    {...item.parameters.disk_mode,choices:["sequential","random4k","both","custom"]}]) {
    current = {...item,parameters:{...item.parameters,disk_mode}};
    await ui.pluginCatalog(true);
    assert.equal(info("0.13.0").action,null);
  }
});

test("sequential results include the visible CPU quota and actual writes, respecting note redaction",async () => {
  const {privateView,snapshot,set} = await renderer(structuredClone(sample));
  const local = () => privateView(["cpu","memory","disk"],"sequential");
  for (const page of [local(),snapshot(false),snapshot(true)]) {
    for (const expected of ["单核的 20%","CPU 单核（受限）","当前环境分","累计写入","64 MiB","顺序吞吐","可能命中页缓存"])
      assert.ok(page.includes(expected),expected);
    assert.doesNotMatch(page,/4K 随机|IOPS|直接 I\/O|P99|undefined|NaN/);
  }
  set("cpu_quota_pct",null,"no_limit");
  assert.match(local(),/未发现可见的 CPU 配额上限/);
  assert.match(snapshot(true),/未发现可见的 CPU 配额上限/);
  assert.match(snapshot(false),/CPU 配额未知/);
  assert.doesNotMatch(snapshot(false),/未发现可见的 CPU 配额上限/);
  set("cpu_quota_pct",null,"unknown");
  assert.match(local(),/CPU 配额未知/);
  set("disk_read_mib_s",null,"read_failed");
  assert.match(local(),/读取失败/);
  assert.doesNotMatch(snapshot(false),/读取失败|read_failed/);
});

test("random-only tmpfs, partial metrics and redacted failures do not invent a score or substitute zero",async () => {
  const {privateView,snapshot,set} = await renderer(structuredClone(sample));
  for (const kind of ["cpu_score","cpu_ops","memory_mib_s","total_score","disk_read_mib_s","disk_write_mib_s"])
    set(kind,null,"not_selected");
  set("disk_fs",1,"tmpfs");
  set("disk_io_mode",0,"buffered");
  set("disk_written_bytes",80*1024**2,"bytes");
  for (const [i,metric] of ["ops","iops","p95_us","p99_us"].entries()) {
    set("random_read_"+metric,[4096,12110,83,102][i],"timeout","partial");
    set("random_write_"+metric,null,"write_failed");
  }
  const local = () => privateView(["disk"],"random4k");
  for (const page of [local(),snapshot(true),snapshot(false)]) {
    for (const expected of ["tmpfs","不计入综合分","缓冲 I/O","80 MiB","部分完成","P95","P99","12110","4096","µs","—"])
      assert.ok(page.includes(expected),expected);
    assert.doesNotMatch(page,/顺序吞吐|当前环境分|单核的 20%|CPU 单核|undefined|NaN/);
  }
  assert.match(local(),/写入失败/);
  assert.doesNotMatch(snapshot(false),/写入失败|测量超时/);
  set("disk_io_mode",null,"unavailable");
  assert.doesNotMatch(snapshot(false),/缓冲 I\/O|直接 I\/O/);
});

test("network-only 0.3 reports omit disk and CPU context, retain the measured transfer",async () => {
  const report = structuredClone(sample);
  const {privateView,snapshot,set} = await renderer(report);
  for (const r of report.results) if (!["cpu_quota_pct","cores","mem_total_mib"].includes(r.kind)) set(r.kind,null,"not_selected");
  set("download_bytes",5*1024**2,"bytes");
  set("upload_bytes",5*1024**2,"bytes");
  set("download_mbps",96,"Mbps");
  for (const page of [privateView(["network"],"sequential"),snapshot(false)]) {
    assert.doesNotMatch(page,/磁盘读写|累计写入|CPU 配额|当前环境分/);
    assert.match(page,/96 Mbps · 12 MB\/s/);
    assert.match(page,/上下行实际传输 10 MiB/);
  }
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }

test("local preview verifies disk modes, changing budgets, network consent and mobile snapshots",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port = 51000 + process.pid % 10000;
  const origin = "http://127.0.0.1:"+port;
  const demo = spawn(process.execPath,["tests/plugin-preview.mjs","--benchmark-advanced"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const desktop = {width:1460,height:1080}, mobile = {width:390,height:860};
  const context = await browser.newContext({viewport:desktop,reducedMotion:"reduce"});
  context.setDefaultTimeout(7000);
  const errors = [], posts = [], reviews = [], updates = [];
  let tamper;
  context.on("weberror",e=>errors.push(e.error().message));
  await context.route("**/*",async route=>{
    const req = route.request();
    if (!req.url().startsWith(origin+"/")) {
      errors.push("unexpected external request");
      return route.abort();
    }
    if (req.url().endsWith("/plugins/"+plugin+"/manage")) {
      const body = req.postDataJSON();
      updates.push(body);
      return route.fulfill({json:{action:body.action,status:"succeeded",request_id:"test"}});
    }
    if (req.method()==="POST" && req.url().endsWith("/plugin-runs")) {
      const body = req.postDataJSON();
      posts.push(body);
      if (body.confirmation==="prepare") {
        const response = await route.fetch();
        const review = await response.json();
        reviews.push(review);
        if (tamper === "amount") review.budget.disk_write_bytes++;
        if (tamper === "missing") delete review.budget.disk_write_bytes;
        if (tamper === "mode") review.params.disk_mode = "both";
        return route.fulfill({json:review});
      }
    }
    return route.continue();
  });
  const page = await context.newPage();
  const screenshot = async (name,target=page) => {
    if (process.env.BENCHMARK_SCREENSHOTS)
      await target.screenshot({path:join(process.env.BENCHMARK_SCREENSHOTS,name+".png")});
  };
  const fits = async target => {
    assert.ok(await target.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      [...document.querySelectorAll(".bench-disk,#pr-benchmark,.pr-config")].every(e=>e.scrollWidth<=e.clientWidth)));
  };
  await page.goto(origin);
  const disk = page.locator(".bench-disk");
  await disk.waitFor();
  await page.waitForSelector("#pr-run:enabled");
  assert.equal(await page.inputValue("#pr-server"),"de");
  assert.match(await disk.innerText(),/直接 I\/O[\s\S]*顺序吞吐[\s\S]*IOPS[\s\S]*P99[\s\S]*80 MiB/);
  assert.match(await page.locator("#pr-output").innerText(),/单核的 20%/);
  assert.equal(await page.inputValue("[name=pr-disk-mode]:checked"),"sequential");
  if (process.env.BENCHMARK_SCREENSHOTS) {
    await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
    await page.click(".bench-title");
  }
  await screenshot("desktop");
  const latest = await (await context.request.get(origin+"/api/servers/de/plugin-runs?plugin="+plugin)).json();
  const response = await context.request.post(origin+"/api/servers/de/plugin-shares?plugin="+plugin,{
    headers:{origin},data:{run_id:latest.latest.run_id,hours:1,include_text:false,reviewed_fields:Object.keys(item.report.fields)},
  });
  assert.equal(response.status(),201);
  const {share} = await response.json();
  const shared = await context.newPage();
  await shared.goto(origin+"/share#"+share.token);
  await shared.locator("#report .bench-disk").waitFor();
  assert.equal(await shared.locator(".bench-disk").innerText(),await disk.innerText());
  await screenshot("share",shared);
  await shared.setViewportSize(mobile);
  await fits(shared);
  await screenshot("share-mobile",shared);
  await page.setViewportSize(mobile);
  await page.click("#pr-report-tab");
  await disk.waitFor();
  await fits(page);
  if (process.env.BENCHMARK_SCREENSHOTS) {
    await page.locator("#pr-output").evaluate(el=>el.scrollIntoView({block:"start"}));
    await page.mouse.move(0,0);
  }
  await screenshot("mobile");
  await page.click("#pr-settings-tab");
  await page.click("#pr-disk-only");
  await page.check('[name=pr-disk-mode][value="random4k"]');
  await page.fill("#pr-param-disk_mib","256");
  assert.match(await page.innerText("#pr-cost-hint"),/512 MiB[\s\S]*272 MiB/);
  await fits(page);
  if (process.env.BENCHMARK_SCREENSHOTS) {
    await page.locator("#pr-form").evaluate(el=>el.scrollIntoView({block:"start"}));
    await page.click(".pr-config h3");
  }
  await screenshot("settings");
  const review = page.locator("#pr-benchmark[open]");
  const prepare = async () => {
    await page.click("#pr-run");
    await review.waitFor();
    return reviews.at(-1);
  };
  const cancel = async () => {
    await page.click("#pr-benchmark-cancel");
    await page.waitForSelector("#pr-run:enabled");
  };
  const random = await prepare();
  assert.deepEqual(random.params.items,["disk"]);
  assert.equal(random.params.disk_mode,"random4k");
  assert.equal(random.budget.disk_write_bytes,272*1024**2);
  assert.equal(random.budget.temporary_bytes,256*1024**2);
  assert.match(await review.innerText(),/临时文件 256 MiB[\s\S]*272 MiB[\s\S]*初始化[\s\S]*4096 次/);
  assert.doesNotMatch(await review.innerText(),/单核高负载|顺序写入/);
  await screenshot("review");
  await page.setViewportSize({width:320,height:640});
  await fits(page);
  await cancel();
  await fits(page);
  await page.setViewportSize(desktop);
  await page.click("#pr-reset");
  const seq = await prepare();
  assert.equal(seq.budget.disk_write_bytes,seq.budget.temporary_bytes);
  assert.match(await review.innerText(),/顺序写入并读回 64 MiB/);
  await cancel();
  for (tamper of ["mode","amount","missing"]) {
    await page.click("#pr-run");
    await page.waitForSelector("#pr-cost-error:visible");
    await page.waitForSelector("#pr-run:enabled");
    assert.equal(await review.count(),0);
  }
  tamper = null;
  await page.check('[name=pr-disk-mode][value="both"]');
  await page.check('#pr-param-items input[value="network"]');
  const both = await prepare();
  assert.equal(both.budget.disk_write_bytes,80*1024**2);
  assert.match(await review.innerText(),/单核高负载[\s\S]*80 MiB[\s\S]*4096 次[\s\S]*合计最多 10 MiB/);
  await page.evaluate(()=>{document.querySelector('[name=pr-disk-mode][value="sequential"]').checked=true;});
  await page.click("#pr-benchmark-run");
  await page.waitForSelector("#pr-cost-error:visible");
  await page.click("#pr-network-only");
  assert.ok(await page.isHidden("#pr-param-disk_mode"));
  const network = await prepare();
  assert.equal(network.budget.disk_write_bytes,0);
  assert.equal(network.budget.temporary_bytes,0);
  assert.equal(network.params.disk_mode,"sequential");
  assert.match(await review.innerText(),/本次不写盘/);
  await cancel();
  assert.ok(!posts.some(p=>p.confirm===true));

  await page.click("#pr-disk-only");
  await page.check('[name=pr-disk-mode][value="random4k"]');
  await page.fill("#pr-param-disk_mib","32");
  const final = await prepare();
  await page.click("#pr-benchmark-run");
  await disk.getByText("48 MiB").waitFor();
  assert.doesNotMatch(await disk.innerText(),/顺序吞吐/);
  assert.doesNotMatch(await page.innerText("#pr-output"),/当前环境分/);
  const confirmed = posts.filter(p=>p.confirm===true);
  assert.equal(confirmed.length,1);
  assert.equal(confirmed[0].confirmation_id,final.confirmation_id);
  await page.selectOption("#pr-server","hk");
  await page.getByText(/随机 · 缓冲 I\/O/).waitFor();
  assert.match(await disk.innerText(),/tmpfs[\s\S]*不计入综合分/);
  await screenshot("tmpfs");
  const dialog = page.locator("#action-confirm[open]");
  for (const version of ["0.1.0","0.2.0"]) {
    const change = page.evaluate(async ({plugin,version})=>{
      const hello = state.servers.get("jp").hello;
      hello.agent_version = "0.13.0";
      hello.plugins = hello.plugins.filter(p=>p.id!==plugin);
      hello.plugins.push({id:plugin,version,schema_version:1,enabled:true,descriptor_sha256:"a".repeat(64)});
      await changePlugin("jp",plugin,"update");
    },{plugin,version});
    if (version === "0.1.0") {
      assert.match(await dialog.innerText(),/network.bulk/);
      await dialog.locator("#action-confirm-accept").click();
    }
    await change;
  }
  const target = await page.evaluate(id=>pluginDirectory.get(id),plugin);
  const update = {action:"update",expected_version:target.version,expected_descriptor_sha256:target.descriptor_sha256};
  assert.deepEqual(updates,[{...update,approved_permissions:["network.bulk"]},update]);
  assert.deepEqual(errors,[]);
});
