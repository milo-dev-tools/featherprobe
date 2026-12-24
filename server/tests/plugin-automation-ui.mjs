// Loopback only. Intercept both preference requests and report reads so
// this suite never delivers a notification or starts a plugin.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {createRequire} from "node:module";
import {test} from "node:test";
import {ruleOptions} from "../src/plugin-alert-rules.js";
import media from "../../plugins/media/next/report.example.json" with {type:"json"};

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

test("runner scopes alerts, rules, scheduled snapshots and notification reports to one server and release",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t => {
  const port = 42000 + process.pid % 5000, origin = "http://127.0.0.1:"+port;
  const preview = spawn(process.execPath,["tests/plugin-preview.mjs"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>preview.kill());
  const [ready] = await Promise.race([once(preview.stdout,"data"),once(preview,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({reducedMotion:"reduce"});
  page.setDefaultTimeout(5000);
  const errors = [], writes = [], reads = [], saved = new Map();
  const {plugins} = await (await page.request.get(origin+"/api/plugins")).json();
  const rules = {telegram:true,webhook:true};
  let mode = "ok", release, started;
  page.on("pageerror",e=>errors.push(e.message));
  await page.route(origin+"/api/servers/*/plugins/*/automation",async route=>{
    const req = route.request(), url = req.url(), id = url.split("/").at(-2);
    const p = plugins.find(m=>m.id === id), costly = id === "featherprobe-benchmark";
    if (mode === "late") {
      started();
      await new Promise(resolve=>release=resolve);
    }
    const output = {
      channels:rules,can_schedule:!costly,min_interval_min:5,rule_options:ruleOptions(p),
      version:p.version,descriptor_sha256:p.descriptor_sha256 ?? null,
      revision:null,config:{enabled:false,schedule:false,channels:[],events:[],rule:null,params:null,
        cooldown_min:30,interval_min:60},
      ...saved.get(url),
    };
    if (mode === "mismatch") output.version = "9.9.9";
    if (req.method() === "POST") {
      const body = req.postDataJSON();
      writes.push({url,body});
      if (mode === "conflict") return route.fulfill({status:409,json:{error:"conflict"}});
      Object.assign(output,{revision:randomUUID(),config:body.config,
        next_at:body.config.schedule ? Date.now()+600000 : null,last_at:Date.now(),last_status:"offline",
        last_delivery:{at:Date.now(),telegram:"ok",webhook:"delivery_failed"}});
      const {channels,...snapshot} = output;
      saved.set(url,snapshot);
    }
    await route.fulfill({json:output});
  });
  const noticeId = randomUUID();
  await page.route(origin+"/api/servers/*/plugin-runs**",async route=>{
    const req = route.request();
    if (req.method() !== "GET") { errors.push("Unexpected dispatch"); return route.abort(); }
    const url = new URL(req.url());
    reads.push(url.pathname+url.search);
    if (url.pathname.endsWith("/plugin-runs")) return route.fulfill({json:{latest:null,previous:null}});
    if (mode === "gone") return route.fulfill({status:404,json:{error:"run_not_found"}});
    await route.fulfill({json:{
      run_id:noticeId,server_id:"jp",plugin:media.plugin,version:mode === "version" ? "9.9.9" : media.version,
      schema_version:1,trigger:"scheduled",finished_at:Date.now(),report:media,params:{ip:"both",services:["netflix"]},
    }});
  });

  await page.goto(origin);
  await page.locator("#ps-list article").first().waitFor();
  const runner = async (server,plugin=media.plugin) => {
    await page.evaluate(([server,plugin])=>openPluginRunner(server,plugin),[server,plugin]);
    await page.waitForSelector("#pr-automation:visible");
  };
  const open = async () => {
    await page.click("#pr-automation");
    await page.waitForSelector("#pa-form");
  };
  const save = async () => {
    await page.click("#pa-save");
    await page.waitForSelector("#pr-automation-panel",{state:"detached"});
    return writes.at(-1).body.config;
  };
  const pick = key => page.check(`#pa-form input[value="${key}"]`);
  const option = async (key,label) => {
    const value = await page.locator(key+" option").filter({hasText:label}).getAttribute("value");
    await page.selectOption(key,value);
  };
  const modal = page.locator("#pr-automation-panel");
  await runner("jp");
  await open();
  assert.equal(await page.isChecked("#pa-enabled"),false);
  assert.equal(await page.isChecked("#pa-schedule"),false);
  assert.equal(writes.length,0);
  await page.check("#pa-enabled");
  await page.click("#pa-save");
  assert.match(await page.innerText("#pa-error"),/选择.*渠道/);
  await pick("telegram");
  await page.click("#pa-save");
  assert.match(await page.innerText("#pa-error"),/通知条件/);
  for (const key of ["completed","abnormal","recovered","changed","failed"]) await pick(key);
  assert.equal(await page.inputValue("#pa-field"),"");
  await page.selectOption("#pa-field","elapsed_ms");
  await option("#pa-match","Netflix");
  await page.selectOption("#pa-op","gte");
  await page.fill("#pa-value","210.5");
  await page.check("#pa-schedule");
  await page.fill("#pa-interval","4");
  await page.click("#pa-save");
  assert.equal(writes.length,0);
  await page.fill("#pa-interval","15");
  await page.fill("#pa-cooldown","40");
  for (const [width,dark] of [[320,true],[375,false],[768,true],[1280,false]]) {
    await page.setViewportSize({width,height:700});
    await page.evaluate(dark=>document.documentElement.classList.toggle("dark",dark),dark);
    assert.ok(await modal.evaluate(el=>document.documentElement.scrollWidth<=innerWidth && el.scrollWidth<=el.clientWidth),
      "horizontal overflow at "+width);
  }
  const first = await save();
  assert.deepEqual(first.channels,["telegram"]);
  assert.equal(first.events.length,5);
  assert.deepEqual(first.rule,{field:"elapsed_ms",op:"gte",value:210.5,match:{key:"service",value:"netflix"}});
  assert.deepEqual([first.cooldown_min,first.interval_min],[40,15]);
  assert.equal(writes[0].url,origin+"/api/servers/jp/plugins/featherprobe-media/automation");
  assert.equal(writes[0].body.version,media.version);
  assert.equal(writes[0].body.descriptor_sha256,null);
  await page.uncheck('#pr-param-services input[value="netflix"]');
  await open();
  assert.match(await modal.innerText(),/已保存参数[\s\S]*下次检测[\s\S]*节点离线/);
  assert.match(await modal.innerText(),/Webhook 未送达/);
  assert.equal(await page.isChecked("#pa-replace"),false);
  assert.deepEqual(await save(),first);
  assert.ok(writes.at(-1).body.revision);
  await open();
  await page.check("#pa-replace");
  await page.uncheck("#pa-enabled");
  const updated = await save();
  assert.ok(!updated.enabled && updated.schedule && !updated.params.services.includes("netflix"));
  assert.deepEqual(updated.events,[]);
  assert.equal(updated.rule,null);

  await runner("hk","featherprobe-load");
  rules.telegram = false;
  await open();
  await page.check("#pa-enabled");
  assert.ok(await page.isDisabled('input[value="telegram"]'));
  await pick("webhook");
  await pick("abnormal");
  await page.selectOption("#pa-field","value");
  await page.fill("#pa-value","80");
  await page.check("#pa-schedule");
  assert.match(await modal.innerText(),/只采集系统指标/);
  assert.ok(!await page.locator("#pa-match").evaluate(el=>el.checkValidity()));
  await option("#pa-match","CPU 忙碌");
  const load = await save();
  assert.ok(writes.at(-1).body.descriptor_sha256);
  assert.equal(load.params.processes,"summary");
  assert.equal(load.rule.match.value,"cpu_busy");
  assert.equal(await page.inputValue("#pr-param-processes"),"top");
  await runner("de","featherprobe-benchmark");
  await open();
  assert.equal(await page.locator("#pa-schedule").count(),0);
  await page.check("#pa-enabled");
  await pick("webhook");
  await pick("completed");
  mode = "conflict";
  await page.click("#pa-save");
  await page.locator("#pa-error button").waitFor();
  assert.ok(await page.isDisabled("#pa-save"));
  mode = "ok";
  await page.click("#pa-error button");
  await page.check("#pa-enabled");
  await pick("webhook");
  await pick("completed");
  const high = await save();
  assert.ok(high.enabled && !high.schedule && !high.params);

  mode = "mismatch";
  await page.click("#pr-automation");
  await page.waitForSelector("#pa-retry");
  assert.equal(await page.locator("#pa-save").count(),0);
  await page.keyboard.press("Escape");
  await runner("jp");
  mode = "late";
  const pending = new Promise(resolve=>started=resolve);
  await page.click("#pr-automation");
  await pending;
  await runner("de","featherprobe-benchmark");
  mode = "ok";
  release();
  await open();
  assert.match(await modal.innerText(),/DE-01/);
  assert.equal(await page.locator("#pa-schedule").count(),0);
  await page.click("#pa-cancel");

  // An explicit notification must never silently become the latest report.
  await runner("jp");
  for (mode of ["ok","gone","version"]) {
    reads.length = 0;
    await page.evaluate(([id,run])=>nodePlugins.open("jp",id,false,run),[media.plugin,noticeId]);
    if (mode === "ok") {
      assert.match(await page.innerText("#pr-origin"),/定时检测/);
      assert.match(await page.innerText("#pr-output"),/Netflix/);
    } else {
      assert.match(await page.innerText("#pr-status"),/过期/);
      assert.equal(await page.innerText("#pr-output"),"");
    }
    assert.deepEqual(reads,["/api/servers/jp/plugin-runs/"+noticeId+"?plugin="+media.plugin]);
    assert.equal(await page.locator("#pr-run").count(),0);
  }
  await page.getByRole("button",{name:"查看最新报告"}).click();
  await page.waitForSelector("#pr-run:enabled");
  assert.equal(reads.at(-1),"/api/servers/jp/plugin-runs?plugin="+media.plugin);
  // Enter as a signed-out reader. The bot's private reference cannot be
  // resolved before sign-in, and is removed from history as soon as it is.
  const ref = randomUUID(), expired = randomUUID();
  const refs = [];
  await page.route(origin+"/api/plugin-notices/*",route=>{
    const id = route.request().url().split("/").at(-1);
    refs.push(id);
    return id === ref ? route.fulfill({json:{server_id:"jp",plugin:media.plugin,run_id:noticeId}})
      : route.fulfill({status:404,json:{error:"run_not_found"}});
  });
  await page.route(origin+"/api/me",route=>route.fulfill({json:{logged_in:false}}));
  await page.route(origin+"/api/login",route=>route.fulfill({json:{ok:true}}));
  reads.length = 0;
  mode = "ok";
  await page.goto(origin+"/?test=login#plugin-report="+ref);
  await page.waitForSelector("#login-password");
  assert.deepEqual(refs,[]);
  assert.deepEqual(reads,[]);
  await page.fill("#login-password",randomUUID());
  await page.click('#login-form button[type="submit"]');
  await page.waitForSelector("#pr-origin");
  assert.equal(page.url(),origin+"/?test=login");
  assert.deepEqual(refs,[ref]);
  assert.deepEqual(reads,["/api/servers/jp/plugin-runs/"+noticeId+"?plugin="+media.plugin]);
  assert.match(await page.innerText("#pr-output"),/Netflix/);
  assert.equal(await page.locator("#pr-run").count(),0);
  await page.evaluate(ref=>{ location.hash="plugin-report="+ref; },expired);
  await page.locator("#toast").filter({hasText:/过期/}).waitFor();
  assert.deepEqual(refs,[ref,expired]);
  assert.equal(reads.length,1);
  assert.equal(page.url(),origin+"/?test=login");
  assert.deepEqual(errors,[]);
});

// Exercise the wire format against a real disposable Worker and a local
// Agent socket. The set-up uses fake channels; all outbound HTTP is blocked.
test("the Worker accepts ordinary form defaults and reloads the saved snapshot without launching a run",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t => {
  const {startLocalWorker} = await import("./auth-fixture.mjs");
  const {default:WebSocket} = await import("ws");
  const password = randomUUID(), worker = await startLocalWorker({password});
  const browser = await chromium.launch({channel:"chrome"}).catch(async e=>{await worker.close(); throw e;});
  let socket;
  t.after(async()=>{socket?.terminate(); await browser.close(); await worker.close();});
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const headers = {origin:worker.base}, frames = [];
  const setup = async (path,data,method="POST")=>{
    const response = await page.request.fetch(worker.base+"/api/"+path,{method,headers,data});
    assert.ok(response.ok(),path+" "+response.status());
    return response.json();
  };
  await setup("login",{password});
  await setup("settings/alerts",{webhook_enabled:true,webhook_url:"https://example.invalid/test"},"PUT");
  const {id,token} = await setup("servers",{name:"自动化测试节点"});
  socket = new WebSocket(worker.base.replace(/^http/,"ws")+"/ws/agent",{
    headers:{"x-server-id":id,authorization:"Bearer "+token}});
  socket.on("message",raw=>frames.push(JSON.parse(raw)));
  await once(socket,"open");
  socket.send(JSON.stringify({type:"hello",protocol_version:1,agent_version:"0.10.0",arch:"x86_64",
    capabilities:["plugins_v1"],plugins:[{id:media.plugin,version:media.version,enabled:true,schema_version:1}]}));
  await page.goto(worker.base);
  await page.waitForFunction(id=>state.servers.get(id)?.hello?.plugins_reported_at,id);
  await page.evaluate(([id,plugin])=>openPluginRunner(id,plugin),[id,media.plugin]);
  await page.click("#pr-automation");
  await page.check("#pa-enabled");
  assert.ok(await page.isDisabled('input[value="telegram"]'));
  for (const key of ["webhook","abnormal","recovered"]) await page.check(`#pa-form input[value="${key}"]`);
  await page.check("#pa-schedule");
  await page.click("#pa-save");
  await page.waitForSelector("#pr-automation-panel",{state:"detached"});
  await page.click("#pr-automation");
  await page.waitForSelector("#pa-form");
  assert.ok(await page.isChecked("#pa-schedule"));
  assert.ok(await page.isChecked("#pa-enabled"));
  assert.match(await page.innerText("#pa-timer"),/已保存参数[\s\S]*下次检测/);
  assert.equal(await page.inputValue("#pa-field"),"");
  assert.equal(await page.locator("#pa-replace").count(),0);
  assert.ok(!frames.some(m=>m.type==="plugin_run"));
});
