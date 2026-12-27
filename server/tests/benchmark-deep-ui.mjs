// Pure rendering and the loopback preview. No plugin binary or remote service.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {join} from "node:path";
import vm from "node:vm";
import {manifest as item,sample} from "./benchmark-deep-fixture.mjs";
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

test("only the bounded multithread profile offers a deep benchmark",async () => {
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

  const {cpu_threads,memory_mode} = item.parameters;
  for (const patch of [
    {cost:{...item.cost,cpu_threads:5}},
    {permissions:item.permissions.filter(p=>p!=="cpu.multithread")},
    ...[undefined,{...cpu_threads,default:2},{...cpu_threads,maximum:8}]
      .map(cpu_threads=>({parameters:{...item.parameters,cpu_threads}})),
    ...[undefined,{...memory_mode,default:"deep"},{...memory_mode,choices:["copy","deep","other"]}]
      .map(memory_mode=>({parameters:{...item.parameters,memory_mode}})),
  ]) {
    current = {...item,...patch};
    await ui.pluginCatalog(true);
    assert.equal(info("0.13.0").action,null);
  }
});

test("report compares actual throughput, honors the visible quota and redacts unavailable measurements",async () => {
  const {privateView,snapshot,set} = await renderer(structuredClone(sample));
  const local = () => privateView(["cpu","memory","disk"],"sequential");
  for (const page of [local(),snapshot(false),snapshot(true)]) {
    for (const expected of ["单核的 20%","1.05 倍","4 线程","可见配额不足","8510.27","6537.21","109.78"])
      assert.ok(page.includes(expected),expected);
    assert.doesNotMatch(page,/undefined|NaN|Infinity/);
  }
  set("cpu_multi_ops",12000000,"ops/s");
  assert.match(local(),/0.50 倍/);
  set("cpu_threads",5,"threads");
  assert.doesNotMatch(local(),/5 线程|倍/);
  set("cpu_threads",4,"threads");
  set("cpu_quota_pct",400,"quota");
  assert.doesNotMatch(local(),/可见配额不足/);
  set("cpu_ops",0,"ops/s");
  assert.doesNotMatch(local(),/Infinity|NaN|倍/);
  for (const [note,message] of [["insufficient_cpus","可用逻辑核少于所选线程数"],
    ["affinity_unknown","无法确认当前进程"],["thread_unavailable","无法启动所需线程"]]) {
    for (const kind of ["cpu_threads","cpu_multi_ops"]) set(kind,null,note);
    assert.ok(local().includes(message));
    assert.ok(snapshot(true).includes(message));
    assert.doesNotMatch(snapshot(false),/CPU 多核对照|线程数|当前进程|所需线程/);
  }
  set("memory_latency_ns",null,"timeout");
  assert.match(local(),/测量超时/);
  assert.match(snapshot(false),/内存深测[\s\S]*8510.27[\s\S]*—/);
  assert.doesNotMatch(snapshot(false),/测量超时|timeout|109.78/);
  for (const kind of ["cpu_threads","cpu_multi_ops","memory_read_mib_s","memory_write_mib_s","memory_latency_ns"])
    set(kind,null,"not_selected");
  for (const page of [local(),snapshot(true),snapshot(false)]) assert.doesNotMatch(page,/CPU 多核对照|内存深测/);
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }

test("loopback preview requires a fresh, separate thread grant and renders desktop and mobile reports",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port = 40000 + process.pid % 10000;
  const origin = "http://127.0.0.1:"+port;
  const demo = spawn(process.execPath,["tests/plugin-preview.mjs","--benchmark-deep"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const desktop = {width:1460,height:1240}, mobile = {width:390,height:860};
  const context = await browser.newContext({viewport:desktop,reducedMotion:"reduce"});
  context.setDefaultTimeout(10000);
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
        if (tamper === "extra") review.budget.multithread_confirmed = true;
        if (tamper === "amount") review.budget.cpu_threads = 1;
        if (tamper === "threads") review.params.cpu_threads = 2;
        if (tamper === "memory") review.params.memory_mode = "copy";
        return route.fulfill({json:review});
      }
    }
    return route.continue();
  });
  const page = await context.newPage();
  const screenshot = async (name,target=page) => {
    if (process.env.BENCHMARK_DEEP_SCREENSHOTS)
      await target.screenshot({path:join(process.env.BENCHMARK_DEEP_SCREENSHOTS,name+".png")});
  };
  const fits = async target => {
    assert.ok(await target.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      [...document.querySelectorAll(".bench-disk,.bench-compute,#pr-benchmark,.pr-config")].every(e=>e.scrollWidth<=e.clientWidth)));
  };
  await page.goto(origin);

  const comparison = page.locator(".bench-throughput");
  const output = page.locator("#pr-output");
  const threads = n => '[name=pr-cpu-threads][value="'+n+'"]';
  const memory = mode => '[name=pr-memory-mode][value="'+mode+'"]';
  await comparison.waitFor();
  await page.waitForSelector("#pr-run:enabled");
  await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
  await page.locator(".bench-title").first().click();
  await fits(page);
  assert.ok(await page.isChecked(threads(1)));
  assert.ok(await page.isChecked(memory("copy")));
  assert.match(await comparison.innerText(),/单线程[\s\S]*24 Mops\/s[\s\S]*4 线程[\s\S]*25.3 Mops\/s/);
  assert.match(await output.innerText(),/1.05 倍[\s\S]*内存深测[\s\S]*109.78/);
  await screenshot("desktop");
  const latest = await (await context.request.get(origin+"/api/servers/de/plugin-runs?plugin="+plugin)).json();
  const response = await context.request.post(origin+"/api/servers/de/plugin-shares?plugin="+plugin,{
    headers:{origin},data:{run_id:latest.latest.run_id,hours:1,include_text:false,reviewed_fields:Object.keys(item.report.fields)},
  });
  assert.equal(response.status(),201);
  const {share} = await response.json();
  const shared = await context.newPage();
  await shared.goto(origin+"/share#"+share.token);
  await shared.locator("#report .bench-memory").waitFor();
  assert.deepEqual(await shared.locator(".bench-compute").allInnerTexts(),await page.locator(".bench-compute").allInnerTexts());
  await screenshot("share",shared);
  await shared.setViewportSize(mobile);
  await fits(shared);
  await screenshot("share-mobile",shared);
  await page.setViewportSize(mobile);
  await page.click("#pr-report-tab");
  await comparison.waitFor();
  await fits(page);
  if (process.env.BENCHMARK_DEEP_SCREENSHOTS) {
    await page.locator("#pr-output").evaluate(el=>el.scrollIntoView({block:"start"}));
    await page.mouse.move(0,0);
  }
  await screenshot("mobile");
  await page.click("#pr-settings-tab");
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
  const simple = await prepare();
  assert.equal(simple.budget.cpu_threads,1);
  assert.equal(simple.params.memory_mode,"copy");
  assert.equal(await page.locator("#pr-thread-consent").count(),0);
  assert.ok(await page.isEnabled("#pr-benchmark-run"));
  await cancel();

  await page.check(threads(4));
  await page.check(memory("deep"));
  await page.selectOption("#pr-param-seconds","3");
  await page.uncheck('#pr-param-items input[value="disk"]');
  assert.match(await page.innerText("#pr-compute-hint"),/共 6 项[\s\S]*18 秒/);
  await fits(page);
  await page.locator("#pr-form").evaluate(el=>el.scrollIntoView({block:"start"}));
  await screenshot("settings");
  const first = await prepare();
  assert.equal(first.budget.cpu_threads,4);
  assert.match(await review.innerText(),/4 线程（含主线程）[\s\S]*3 秒[\s\S]*12 秒[\s\S]*本次不写盘/);
  const approve = page.locator("#pr-benchmark-run"), consent = page.locator("#pr-thread-consent");
  assert.ok(await approve.isDisabled());
  await screenshot("review-mobile");
  await consent.check();
  assert.ok(await approve.isEnabled());
  await consent.uncheck();
  assert.ok(await approve.isDisabled());
  await consent.check();
  await page.setViewportSize({width:320,height:640});
  await fits(page);
  await cancel();
  await fits(page);
  await page.setViewportSize(desktop);

  // Revision of either CPU or memory parameters invalidates the whole grant.
  for (tamper of ["amount","threads","memory","extra"]) {
    await page.click("#pr-run");
    await page.waitForSelector("#pr-cost-error:visible");
    await page.waitForSelector("#pr-run:enabled");
    assert.equal(await review.count(),0);
  }
  tamper = null;
  await prepare();
  assert.ok(await approve.isDisabled());
  await consent.check();
  await page.locator(threads(2)).evaluate(el=>{el.checked=true;});
  await approve.click();
  await page.waitForSelector("#pr-cost-error:visible");
  await page.waitForSelector("#pr-run:enabled");
  await page.click("#pr-network-only");
  assert.ok(await page.isHidden("#pr-param-cpu_threads"));
  assert.ok(await page.isHidden("#pr-param-memory_mode"));
  const network = await prepare();
  assert.equal(network.budget.cpu_threads,1);
  assert.equal(network.params.cpu_threads,1);
  assert.equal(network.params.memory_mode,"copy");
  assert.equal(await consent.count(),0);
  await cancel();
  assert.ok(!posts.some(p=>p.confirm===true));

  await page.click("#pr-reset");
  await page.check(threads(3));
  await page.selectOption("#pr-param-seconds","1");
  await page.check(memory("deep"));
  await page.check('[name=pr-disk-mode][value="both"]');
  await page.check('#pr-param-items input[value="network"]');
  const full = await prepare();
  assert.equal(full.budget.cpu_threads,3);
  assert.equal(full.budget.network_bytes,10*1024**2);
  assert.equal(full.budget.disk_write_bytes,80*1024**2);
  assert.ok(await approve.isDisabled());
  await consent.check();
  await screenshot("review",review);
  await approve.click();
  await comparison.getByText("3 线程").waitFor({timeout:30000});
  assert.match(await output.innerText(),/内存深测[\s\S]*4K 随机/);
  const confirmed = posts.filter(p=>p.confirm===true);
  assert.equal(confirmed.length,1);
  assert.equal(confirmed[0].confirmation_id,full.confirmation_id);
  assert.equal(confirmed[0].multithread_confirmed,true);
  assert.deepEqual(confirmed[0].params,full.params);
  assert.ok(posts.filter(p=>p.confirm!==true).every(p=>!("multithread_confirmed" in p)));

  await page.selectOption("#pr-server","hk");
  await page.getByText(/可用逻辑核少于所选线程数/).waitFor();
  assert.doesNotMatch(await output.innerText(),/单线程的 .* 倍/);
  await page.locator(".bench-title").first().click();
  await screenshot("unavailable");
  await page.click("#pr-reset");
  await page.uncheck('#pr-param-items input[value="disk"]');
  await page.uncheck('#pr-param-items input[value="cpu"]');
  await page.check(memory("deep"));
  await page.selectOption("#pr-param-seconds","1");
  await prepare();
  assert.equal(await consent.count(),0);
  await approve.click();
  await page.locator("#pr-output:not(:has(.bench-disk)) .bench-memory").waitFor({timeout:15000});
  assert.match(await output.innerText(),/内存深测/);
  assert.doesNotMatch(await output.innerText(),/CPU 多核对照|磁盘读写|未完成/);
  assert.equal(posts.at(-1).confirm,true);
  assert.ok(!("multithread_confirmed" in posts.at(-1)));

  const dialogs = [];
  page.on("dialog",async dialog=>{dialogs.push(dialog.message());await dialog.accept();});
  for (const version of ["0.1.0","0.2.0","0.3.0"]) {
    await page.evaluate(async ({plugin,version})=>{
      const hello = state.servers.get("jp").hello;
      hello.agent_version = "0.13.0";
      hello.plugins = hello.plugins.filter(p=>p.id!==plugin);
      hello.plugins.push({id:plugin,version,schema_version:1,enabled:true,descriptor_sha256:"a".repeat(64)});
      await changePlugin("jp",plugin,"update");
    },{plugin,version});
  }
  const target = await page.evaluate(id=>pluginDirectory.get(id),plugin);
  const update = {action:"update",expected_version:target.version,expected_descriptor_sha256:target.descriptor_sha256};
  assert.deepEqual(updates,[{...update,approved_permissions:["network.bulk","cpu.multithread"]},
    {...update,approved_permissions:["cpu.multithread"]},{...update,approved_permissions:["cpu.multithread"]}]);
  assert.equal(dialogs.length,3);
  assert.ok(dialogs.every(d=>d.includes("cpu.multithread")&&d.includes("单独授权")));
  assert.deepEqual(errors,[]);
});
