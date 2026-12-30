// Local-only browser coverage. No Telegram bot or privileged node is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {spawn} from "node:child_process";
import {once} from "node:events";
import vm from "node:vm";
import {catalog} from "../src/plugins.js";

const id = "featherprobe-load", action = "ssh_summary";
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

test("plugin consent discloses network access and expires when the node or requested action changes",async () => {
  const listener = {addEventListener(){}};
  const node = {id:"jp",name:"东京",online:true,hello:{arch:"aarch64",agent_version:"0.16.0",
    plugins:[],plugins_reported_at:1,capabilities:["plugins_v1","plugin_generic_v1","plugin_manage_v1",
      "plugin_install_v1","plugin_benchmark_v1","plugin_regionspeed_pool_v1"]}};
  const state = {loggedIn:true,servers:new Map([[node.id,node]])};
  const prompts = [], requests = [], notices = [];
  const ui = vm.createContext({
    window:{...listener,async confirmAction(options) { prompts.push(options); return false; }},
    document:{...listener,getElementById:()=>listener},state,loginGeneration:1,scheduleRender(){},
    api:async path => { requests.push(path); return fixture; },toast:text=>notices.push(text),
  });
  vm.runInContext(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"),ui);
  await ui.pluginCatalog();
  for (const [slug,warning] of [
    ["regionspeed",/network\.bulk.*合计上限[\s\S]*调度服务和社区测速点均可见节点出口 IP/],
    ["ipquality",/第三方服务发送本机公网 IP/],
    ["mailcheck",/SMTP 欢迎语.*不登录、不发信.*ipify.*公共 DNS.*ipto.*可见出口 IP/],
    ["netdiag",/ipify 和 RIPEstat.*Cloudflare 和 Google.*STUN.*可见节点出口 IP/],
  ]) {
    const plugin = fixture.plugins.find(p=>p.id==="featherprobe-"+slug);
    const {id,version,schema_version,descriptor_sha256} = plugin;
    node.hello.plugins = [{id,version,schema_version,descriptor_sha256,enabled:false}];
    await ui.changePlugin(node.id,id,"enable");
    const prompt = prompts.pop();
    assert.ok(prompt.title.includes(plugin.name) && prompt.subject.includes(node.name));
    assert.match(prompt.message,warning);
    assert.equal(prompt.confirmLabel,"确认启动");
  }
  const changes = [
    current => { current.name = "大阪"; },
    current => { current.hello.arch = "x86_64"; },
    current => { current.hello.plugins[0].enabled = true; },
    current => { current.hello.capabilities = []; },
  ];
  for (const mutate of changes) {
    const current = structuredClone(node);
    state.servers.set(node.id,current);
    const consent = Promise.withResolvers();
    ui.window.confirmAction = () => consent.promise;
    const change = ui.changePlugin(node.id,current.hello.plugins[0].id,"enable");
    mutate(current);
    consent.resolve(true);
    await change;
  }
  assert.equal(notices.length,changes.length);
  assert.deepEqual(requests,["/api/plugins"]);
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch(e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

async function preview(t) {
  const port = 41000 + process.pid % 12000;
  const origin = "http://127.0.0.1:"+port;
  const demo = spawn(process.execPath,["tests/plugin-preview.mjs"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(async ()=>{ if (demo.exitCode == null && demo.kill()) await once(demo,"exit"); });
  const [ready] = await Promise.race([once(demo.stdout,"data"),once(demo,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({reducedMotion:"reduce"});
  page.setDefaultTimeout(5000);
  return {page,origin};
}

test("SSH summary requires explicit node consent and fresh TOTP or Telegram verification, separate from exports", {
  skip:!chromium && "Requires Chrome and playwright-core",
},async t => {
  const {page,origin} = await preview(t);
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
  await page.locator("#pr-ssh").waitFor();
  assert.ok(await start.isHidden());
  assert.ok(await start.isDisabled());
  assert.match(await page.locator("#pr-ssh-note").innerText(),/请升级.+Agent/);
  assert.doesNotMatch(await page.locator("#pr-ssh").innerText(),/本机|SHA256|手动安装/);
  assert.ok(!await page.isVisible("#pr-ssh-store"));
  await page.locator("#pr-ssh-start").evaluate(button=>button.click());
  assert.equal(settings,0);

  const capability = async enabled=>page.evaluate(enabled=>{
    const h = state.servers.get("hk").hello, cap = "plugin_ssh_summary_v1";
    h.agent_version = "0.13.0";
    h.capabilities = h.capabilities.filter(x=>x!==cap);
    if (enabled) h.capabilities.push(cap);
    nodePlugins.sync();
  },enabled);
  await capability(true);
  assert.ok(!await page.isVisible("#pr-ssh-store"));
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

test("store installs and removes only its own SSH collector with a separate one-use approval per action",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const {page,origin} = await preview(t);
  const path = origin+"/api/servers/hk/plugin-advanced";
  const install = "ssh_summary_install", remove = "ssh_summary_remove";
  const submissions = [], challenges = [], errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  const inventory = status => page.evaluate(status=>{
    const hello = structuredClone(state.servers.get("hk").hello);
    hello.agent_version = "0.13.0";
    hello.plugins_reported_at++;
    hello.capabilities = hello.capabilities.filter(x=>!x.startsWith("plugin_ssh_"));
    if (status !== "legacy") hello.capabilities.push("plugin_ssh_install_v1");
    if (["installed","legacy"].includes(status)) hello.capabilities.push("plugin_ssh_summary_v1");
    if (["installed","unavailable"].includes(status)) hello.capabilities.push("plugin_ssh_managed_v1");
    handleWsMessage({type:"plugins_updated",server_id:"hk",hello});
    syncPluginViews();
  },status);
  await page.route(origin+"/api/settings/telegram",route=>route.fulfill({json:{totp_enabled:true,enabled:true}}));
  await page.route(origin+"/api/telegram/*",route=>{
    const start = route.request().url().endsWith("/start");
    if (start) challenges.push(route.request().postDataJSON());
    return route.fulfill({json:start ? {ticket:"mock",match:"123123",expires_at:Date.now()+120000}
      : {status:"approved",proof:"fixture-proof"}});
  });
  let current, polls = 0;
  await page.route(path+"**",async route=>{
    const req = route.request();
    if (req.url() === path && req.method() === "POST") {
      const submitted = req.postDataJSON();
      submissions.push(submitted);
      if (submitted.totp === "000000") return route.fulfill({status:403,json:{error:"invalid_totp"}});
      current = {action:submitted.action,run_id:"request-"+submissions.length};
      polls = 0;
      return route.fulfill({status:202,json:{...current,status:"pending"}});
    }
    assert.equal(req.url(),path+"/"+current.run_id);
    assert.equal(req.method(),"GET");
    if (polls++ === 0) {
      await inventory(current.action === install ? "installed" : "eligible");
      return route.fulfill({json:{...current,status:"running"}});
    }
    return route.fulfill({json:{...current,status:"succeeded"}});
  });
  await page.goto(origin);
  await page.locator("#ps-list article").first().waitFor();
  await page.locator("#ps-query").fill("SSH");
  assert.equal(await page.locator("#ps-list article").count(),1);
  await inventory("eligible");
  await page.evaluate(id=>openPluginRunner("hk",id),id);
  const installButton = page.locator("[data-ps=ssh-install]");
  const removeButton = page.locator("[data-ps=ssh-remove]");
  const box = page.locator("#ps-ssh");
  await page.click("#pr-ssh-store");
  await installButton.waitFor();
  assert.match(await page.locator(".ps-selected").innerText(),/HK-01/);
  assert.match(await box.innerText(),/安装不会读取日志/);
  assert.doesNotMatch(await box.innerText(),/手动安装|本机|SHA256/);
  for (const width of [320,375,768,1366]) {
    await page.setViewportSize({width,height:830});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth &&
      $("ps-ssh").scrollWidth <= $("ps-ssh").clientWidth),"width "+width);
  }
  await installButton.click();
  await page.waitForSelector("#pr-approval-code");
  assert.match(await page.locator("#pr-approval").innerText(),/安装 SSH 采集器.*HK-01.*不读取日志/s);
  await page.click("#pr-approval-tg");
  await page.waitForSelector("#tg-approve .tg-check");
  assert.match(await page.locator("#tg-approve").innerText(),/安装 SSH 采集器/);
  await inventory("eligible"); // New inventory invalidates the outstanding proof.
  await page.waitForSelector("#tg-approve[open],#pr-approval",{state:"detached"});
  assert.equal(submissions.length,0);
  const enableBase = enabled => page.evaluate(({id,enabled})=>{
    const h = state.servers.get("hk").hello;
    h.plugins.find(p=>p.id===id).enabled = enabled;
    h.plugins_reported_at++;
    pluginStore.sync();
  },{id,enabled});
  await enableBase(false); // As after a fresh base install.
  assert.match(await box.innerText(),/安装不会读取日志或启动主插件/);
  await installButton.click();
  await page.fill("#pr-approval-code","000000");
  await page.click("#pr-approval [type=submit]");
  await page.getByText(/动态码无效/).waitFor();
  await page.fill("#pr-approval-code","123456");
  await page.click("#pr-approval [type=submit]");
  await box.getByText("正在安装…").waitFor();
  await removeButton.waitFor();
  assert.match(await box.innerText(),/已安装/);
  assert.match(await box.innerText(),/主插件未启用，无法统计/);
  assert.deepEqual(submissions,[{action:install,totp:"000000"},{action:install,totp:"123456"}]);
  await enableBase(true);
  await page.click("[data-ps=server]");
  await page.click("#pr-ssh-start");
  assert.match(await page.locator("#pr-approval").innerText(),/授权本次 SSH 登录失败统计/);
  await page.click("#pr-approval-close");
  assert.equal(submissions.length,2);
  await page.click("#pr-ssh-store");
  await removeButton.waitFor();
  await inventory("legacy");
  await box.getByText("节点已配置").waitFor();
  assert.ok(await removeButton.isHidden() && await installButton.isHidden());
  await inventory("installed");
  await page.evaluate(id=>{
    const node = state.servers.get("hk"), plugin = nodePlugin(node,id);
    confirmPluginRemoval(node,plugin,pluginInfo(node,plugin));
  },id);
  assert.match(await page.locator("#plugin-confirm-policy").innerText(),/采集器会保留/);
  await page.click('#plugin-confirm [value="cancel"]');
  await enableBase(false);
  assert.ok(await removeButton.isVisible());
  await page.evaluate(id=>{
    const h = state.servers.get("hk").hello;
    h.plugins = h.plugins.filter(p=>p.id!==id);
    pluginStore.sync();
  },id);
  await inventory("unavailable"); // Removal must work even without the read capability or base plugin.
  await removeButton.click();
  await page.click("#pr-approval-tg");
  await page.waitForSelector("#tg-approve .tg-check");
  assert.match(await page.locator("#tg-approve").innerText(),/卸载 SSH 采集器/);
  await box.getByText("正在卸载…").waitFor();
  await box.getByText("正在卸载…").waitFor({state:"detached"});
  assert.ok(await removeButton.isHidden() && await installButton.isHidden());
  assert.deepEqual(challenges,[{purpose:"plugin",server_id:"hk",action:install},{purpose:"plugin",server_id:"hk",action:remove}]);
  assert.deepEqual(submissions.at(-1),{action:remove,proof:"fixture-proof"});
  assert.equal(submissions.length,3);
  assert.deepEqual(errors,[]);
});

test("security and load share one node collector but Telegram and private operations stay bound to the selected release",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const {page,origin} = await preview(t);
  const plugin = "featherprobe-security", path = origin+"/api/servers/hk/plugin-advanced";
  const security = fixture.plugins.find(p=>p.id === plugin);
  assert.equal(security.version,"0.2.0");
  assert.deepEqual(fixture.permission_profiles[plugin].optional,["ssh_summary"]);
  const install = "ssh_summary_install", remove = "ssh_summary_remove";
  const actions = [install,action,remove], submissions = [], challenges = [], errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route(origin+"/api/plugins",route=>route.fulfill({json:fixture}));
  await page.route(origin+"/api/servers/hk/plugin-runs**",route=>route.fulfill({json:{latest:null,previous:null}}));
  await page.route(origin+"/api/settings/telegram",route=>route.fulfill({json:{totp_enabled:false,enabled:true}}));
  await page.route(origin+"/api/telegram/*",route=>{
    const start = route.request().url().endsWith("/start");
    if (start) challenges.push(route.request().postDataJSON());
    return route.fulfill({json:start ? {ticket:"mock",match:"224466",expires_at:Date.now()+120000}
      : {status:"approved",proof:"approval-"+challenges.length}});
  });
  const inventory = mode=>page.evaluate(({security,mode})=>{
    const node = state.servers.get("hk");
    const h = structuredClone(node.hello);
    h.agent_version = mode === "legacy" ? "0.10.0" : "0.13.0";
    h.plugins_reported_at++;
    h.capabilities = h.capabilities.filter(x=>!x.startsWith("plugin_ssh_"));
    if (mode !== "legacy") h.capabilities.push("plugin_ssh_install_v1");
    if (mode !== "empty") h.capabilities.push("plugin_ssh_summary_v1");
    if (mode === "managed") h.capabilities.push("plugin_ssh_managed_v1");
    if (!h.plugins.some(p=>p.id===security.id)) {
      const {id,version,schema_version,descriptor_sha256} = security;
      h.plugins.push({id,version,schema_version,descriptor_sha256,enabled:true});
    }
    handleWsMessage({type:"plugins_updated",server_id:"hk",hello:h});
    syncPluginViews();
  },{security,mode});
  await page.route(path,async route=>{
    const submitted = route.request().postDataJSON();
    submissions.push(submitted);
    if (submitted.action !== action) await inventory(submitted.action === install ? "managed" : "empty");
    return route.fulfill({json:{run_id:"test-"+submissions.length,action:submitted.action,plugin,status:"succeeded",
      ...(submitted.action === action && {report:{action,failed_password:4,failed_publickey:3,bytes:1234,truncated:false}})}});
  });
  await page.goto(origin);
  await page.locator("#ps-list article").first().waitFor();
  await inventory("legacy");
  await page.evaluate(plugin=>openPluginRunner("hk",plugin),plugin);
  await page.locator("#pr-ssh-note").getByText(/安全巡检.*0\.11\.0/).waitFor();
  assert.ok(await page.locator("#pr-ssh-start").isHidden());
  await inventory("empty");
  await page.click("#pr-ssh-store");
  const approve = async operation=>{
    const read = operation === action;
    await page.click(read ? "#pr-ssh-start" : operation === install ? "[data-ps=ssh-install]" : "[data-ps=ssh-remove]");
    await page.waitForSelector("#pr-approval");
    const scope = await page.locator("#pr-approval-scope").innerText();
    assert.match(scope,/^安全巡检 v0\.2\.0/);
    if (!read) assert.match(scope,/共享采集器.*系统性能诊断和安全巡检/);
    await page.click("#pr-approval-tg");
    await page.waitForSelector("#tg-approve .tg-check");
    assert.match(await page.locator("#tg-approve-info").innerText(),/安全巡检 v0\.2\.0/);
    await page.waitForSelector("#pr-approval",{state:"detached"});
  };
  await approve(install);
  await page.waitForSelector("[data-ps=ssh-remove]");
  await page.evaluate(id=>openPluginStore("hk",id),id);
  await page.waitForSelector("[data-ps=ssh-remove]");
  assert.match(await page.locator("#ps-ssh").innerText(),/影响两个插件/);
  await page.evaluate(plugin=>openPluginRunner("hk",plugin),plugin);
  await approve(action);
  await page.waitForSelector(".pr-ssh-counts");
  await page.click("#pr-ssh-store");
  await approve(remove);
  await page.waitForSelector("[data-ps=ssh-install]");
  assert.deepEqual(challenges,actions.map(action=>({purpose:"plugin",server_id:"hk",action,plugin})));
  assert.deepEqual(submissions,actions.map((action,i)=>({action,plugin,proof:"approval-"+(i+1)})));
  assert.deepEqual(errors,[]);
});
