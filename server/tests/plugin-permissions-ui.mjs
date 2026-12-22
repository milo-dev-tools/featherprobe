// Local-only browser coverage. No Telegram bot or privileged node is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import vm from "node:vm";
import {catalog} from "../src/plugins.js";

const id = "nodepulse-load", action = "ssh_summary";
const fixture = await catalog().json();
const load = fixture.plugins.find(p => p.id === id);
const profile = fixture.permission_profiles[id];
test("permission badges require version-bound profiles and never authorize the ordinary runner", async () => {
  const listener = {addEventListener(){}};
  let current;
  const ui = vm.createContext({
    window:listener,document:{...listener,getElementById:()=>listener},state:{loggedIn:true},scheduleRender(){},
    api:async () => ({plugins:[load],supported:[load.id],permission_profiles:{[id]:current},
      project:{entries:[{id,version:load.version,compatible:true,permission_profile:profile}]}}),
  });
  vm.runInContext(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"),ui);
  const original = structuredClone(load);
  for (current of [undefined,{...profile,version:"0.1.0"},{...profile,descriptor_sha256:"f".repeat(64)}]) {
    await ui.pluginCatalog(true);
    assert.equal(ui.pluginAccess(load).ssh,false);
    assert.equal(ui.pluginAccess(load).label,"普通权限");
  }
  current = profile;
  await ui.pluginCatalog(true);
  assert.equal(ui.pluginAccess(load).ssh,true);
  assert.equal(ui.pluginAccess({...load}).ssh,false);
  assert.deepEqual(load,original);
  const large = ui.pluginAccess({permissions:["network.bulk"]});
  assert.ok(large.highCost && !large.advanced);
  current = {...profile,tier:"advanced",optional:[]};
  await ui.pluginCatalog(true);
  assert.equal(ui.pluginAccess(load).label,"高级权限");
  assert.equal(ui.pluginInfo(null,load).unsupported,true);
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch(e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

test("SSH summary requires explicit node consent and fresh TOTP or Telegram verification, separate from exports", {
  skip:!chromium && "Requires Chrome and playwright-core",
},async t => {
  const port = 41000 + process.pid % 12000;
  const origin = "http://127.0.0.1:"+port;
  const demo = spawn(process.execPath,["tests/plugin-preview.mjs"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>demo.kill());
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({reducedMotion:"reduce"});
  page.setDefaultTimeout(5000);
  const errors = [], submissions = [], telegram = [];
  const path = origin+"/api/servers/hk/plugin-advanced";
  const run = {run_id:"40000000-aaaa-4bbc-a555-000000000001",action};
  const report = {action,failed_password:37,failed_publickey:2,bytes:1048576,truncated:true};
  let settings = 0, mode = "ok", configured = false;
  page.on("pageerror",e=>errors.push(e.message));
  await page.route(origin+"/api/settings/telegram", route => {
    settings++;
    return route.fulfill({json:{totp_enabled:configured,enabled:configured}});
  });
  await page.route(origin+"/api/telegram/*",route => {
    const endpoint = route.request().url().split("/").at(-1);
    const data = route.request().postDataJSON();
    telegram.push({endpoint,data});
    if (mode === "busy") return route.fulfill({status:409,json:{error:"busy"}});
    return route.fulfill({json:endpoint === "start" ? {ticket:"mock",match:"444555",expires_at:Date.now()+120000}
      : {status:"approved",proof:"fixture-proof"}});
  });
  await page.route(path+"**",async route => {
    const request = route.request();
    if (request.url() === path) {
      const submitted = request.postDataJSON();
      submissions.push(submitted);
      if (submitted.totp === "000000") return route.fulfill({status:403,json:{error:"invalid_totp"}});
      return route.fulfill({status:202,json:{...run,status:"pending"}});
    }
    if (request.url().endsWith("/cancel"))
      return route.fulfill({json:{...run,status:"cancelled",code:"cancelled"}});
    if (mode === "failure") return route.fulfill({json:{...run,status:"failed",code:"unavailable"}});
    if (mode === "mismatch") return route.fulfill({json:{...run,run_id:"different",status:"succeeded",report}});
    if (mode === "slow") return route.fulfill({json:{...run,status:"running"}});
    return route.fulfill({json:{...run,status:"succeeded",report}});
  });
  await page.goto(origin);
  await page.locator("#ps-list article").first().waitFor();
  await page.locator("#ps-query").fill("高消耗");
  await page.locator("#ps-list").getByText("高消耗",{exact:true}).waitFor();
  await page.locator("#ps-query").fill("高级权限");
  assert.equal(await page.locator("#ps-list article").count(),1);
  await page.click("[data-ps=detail]");
  assert.match(await page.locator(".ps-hero").innerText(),/可选高级权限/);
  await page.click("[data-ps=about]");
  assert.match(await page.locator("#ps-dialog").innerText(),/每次.*单独授权/);
  await page.click("[data-ps=close]");
  assert.equal(settings,0);
  await page.evaluate(id=>openPluginRunner("hk",id),id);
  const start = page.locator("#pr-ssh-start");
  await start.waitFor();
  assert.ok(await start.isDisabled());
  assert.match(await page.locator("#pr-ssh-note").innerText(),/本机/);
  await page.click("#pr-ssh-setup summary");
  assert.match(await page.locator("#pr-ssh-setup").innerText(),/FEATHERPROBE_SSH_SUMMARY_SHA256/);
  await page.locator("#pr-ssh-start").evaluate(button=>button.click());
  assert.equal(settings,0);

  const capability = async enabled=>page.evaluate(enabled=>{
    const h = state.servers.get("hk").hello, cap = "plugin_ssh_summary_v1";
    h.agent_version = "0.9.0";
    h.capabilities = h.capabilities.filter(x=>x!==cap);
    if (enabled) h.capabilities.push(cap);
    nodePlugins.sync();
  },enabled);
  await capability(true);
  assert.ok(!await page.isVisible("#pr-ssh-setup"));
  await start.click();
  await page.waitForSelector("#pr-approval-setup");
  await page.click("#pr-approval-close");
  assert.equal(submissions.length,0);
  configured = true;
  await start.click();
  await page.waitForSelector("#pr-approval-code");
  assert.match(await page.locator("#pr-approval").innerText(),/HK-01/);
  for (const width of [320,375,768,1366]) {
    await page.setViewportSize({width,height:830});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth &&
      $("pr-approval").scrollWidth <= $("pr-approval").clientWidth),"width "+width);
  }
  const submit = async code => {
    await page.fill("#pr-approval-code",code);
    await page.click('#pr-approval [type="submit"]');
  };
  await submit("000000");
  await page.getByText(/动态码无效/).waitFor();
  assert.equal(await page.inputValue("#pr-approval-code"),"");
  await submit("444444");
  await page.waitForSelector(".pr-ssh-counts");
  assert.deepEqual(submissions,[{action,totp:"000000"},{action,totp:"444444"}]);
  const output = page.locator("#pr-ssh-output");
  assert.match(await output.innerText(),/37 条/);
  assert.ok(await start.isDisabled());
  assert.match(await start.innerText(),/后可再次统计/);
  assert.doesNotMatch(await page.locator("#pr-output").innerText(),/公钥失败|ssh_summary/);
  const [file] = await Promise.all([page.waitForEvent("download"),page.click("#pr-export")]);
  assert.doesNotMatch(await readFile(await file.path(),"utf8"),/ssh_summary|failed_password|failed_publickey/);
  const history = await page.request.get(origin+"/api/servers/hk/plugin-runs?plugin="+id);
  const {latest} = await history.json();
  await page.click("#pr-share");
  const posted = page.waitForRequest(req=>req.url().includes("/plugin-shares") && req.method()==="POST");
  await page.click('#report-sharing [type="submit"]');
  const share = (await posted).postDataJSON();
  assert.equal(share.run_id,latest.run_id);
  assert.notEqual(share.run_id,run.run_id);
  assert.doesNotMatch(JSON.stringify(share),/ssh_summary|failed_password|failed_publickey/);
  await page.waitForSelector("#report-sharing .rs-new");
  await page.click("#rs-close");
  await capability(false);
  assert.equal(await output.innerText(),"");
  await capability(true);
  await start.click();
  mode = "busy";
  await page.click("#pr-approval-tg");
  await page.getByText(/节点正在执行其他任务/).waitFor();
  await page.click("#tg-approve-cancel");
  assert.equal(submissions.length,2);
  mode = "ok";
  await page.click("#pr-approval-tg");
  await page.waitForSelector("#tg-approve[open]");
  assert.match(await page.locator("#tg-approve").innerText(),/授权本次 SSH/);
  await page.waitForSelector(".pr-ssh-counts");
  assert.deepEqual(telegram[1],{endpoint:"start",data:{purpose:"plugin",server_id:"hk",action}});
  assert.deepEqual(submissions.at(-1),{action,proof:"fixture-proof"});

  for (const [scenario,expected] of [["failure",/未检查/],["mismatch",/未通过校验/],["slow",/检测已取消/]]) {
    mode = scenario;
    // New visit. Fake runs use independent approvals without waiting a minute.
    await page.evaluate(id=>openPluginRunner("hk",id),id);
    await start.click();
    await submit("444444");
    if (mode === "slow") await page.click("#pr-ssh-stop");
    await output.getByText(expected).waitFor();
    assert.equal(await page.locator(".pr-ssh-counts").count(),0);
  }
  await page.evaluate(id=>openPluginRunner("hk",id),id);
  await start.click();
  await page.click("#pr-approval-tg");
  await page.waitForSelector("#tg-approve .tg-check");
  const prior = submissions.length;
  await page.evaluate(id=>openPluginRunner("de",id),id);
  await page.waitForSelector("#tg-approve[open]",{state:"detached"});
  assert.equal(await page.locator("#pr-approval").count(),0);
  assert.equal(submissions.length,prior);
  assert.equal(await output.innerText(),"");
  await page.selectOption("#pr-server","hk");
  await start.click();
  await submit("444444");
  await page.waitForSelector("#pr-ssh-stop");
  await page.evaluate(()=>showLogin(false));
  assert.equal(await page.locator("#pr-approval,#pr-ssh-output").count(),0);
  assert.deepEqual(errors,[]);
});
