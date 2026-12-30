// A simulated panel origin with no live traffic, real nodes or clipboard writes.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import vm from "node:vm";
import {catalog} from "../src/plugins.js";
import {agentRelease,installCommand} from "../src/releases.js";

const root = new URL("../public/",import.meta.url);
const store = await catalog().json();
const legacy = ["media","load","benchmark","custom-add-on"].map((slug,i) => ({
  id:"nodepulse-"+slug,version:"0.1."+i,schema_version:1,enabled:i%2 === 0,
}));
const capabilities = ["plugins_v1","plugin_generic_v1","plugin_manage_v1","plugin_install_v1","plugin_ssh_install_v1"];
const node = {id:"srv_demo",name:"测试节点",online:true,report_supported:true,hello:{arch:"aarch64",agent_version:"0.13.0",
  plugins_reported_at:1,plugins:[],legacy_plugins:legacy,capabilities}};

test("legacy rows have no runtime identity or actions, even with stale authorization flags",async () => {
  const listener = {addEventListener(){}};
  const requests = [];
  const ui = vm.createContext({window:listener,document:{...listener,getElementById:()=>listener},
    state:{loggedIn:true,servers:new Map([[node.id,node]])},esc:String,scheduleRender(){},
    api:async path => { requests.push(path); return store; }});
  for (const file of ["plugin-icons.js","plugins.js","plugin-store.js"])
    vm.runInContext(await readFile(new URL(file,root),"utf8"),ui,{filename:file});
  // Legacy display works without waiting for a catalog.
  assert.equal(ui.displayPlugins(node).length,4);
  assert.match(ui.legacyPluginPanel(node),/nodepulse-custom-add-on · v0\.1\.3/);
  assert.equal(ui.displayPlugins({...node,plugins_pending:true}).length,0);
  assert.match(ui.legacyPluginPanel({...node,online:false}),/上次上报/);
  const injected={id:"nodepulse-x",version:'"><img>',enabled:true,icon_sha256:"a".repeat(64)};
  const invalid={...injected,id:"nodepulse-<script>"};
  assert.doesNotMatch(ui.legacyPluginPanel({...node,hello:{legacy_plugins:[injected,invalid]}}),/<img|<script|plugin-icons/);
  const manifests = await ui.pluginCatalog();
  const empty = {...node,hello:{...node.hello,legacy_plugins:[]}};
  for (const server of [node,empty]) {
    assert.equal(ui.installedPlugins(server).length,0);
    assert.doesNotMatch(ui.pluginAvatars(server,true),/data-node-plugin="add"/);
    for (const manifest of manifests) {
      const info = ui.pluginInfo(server,manifest);
      assert.equal(info.action,null);
      assert.equal(info.managed,false);
      assert.equal(info.ready,false);
      assert.equal(ui.pluginServerPage([server],manifest,{filter:"available"}).total,0);
      assert.equal(ui.sshCollectorState(server,info).action,undefined);
      await ui.changePlugin(node.id,manifest.id,"install");
    }
  }
  assert.deepEqual(requests,["/api/plugins"]);
  // Existing fixtures and backports with explicit FeatherProbe inventory keep working.
  const {legacy_plugins,...hello} = node.hello;
  const media = manifests.find(p=>p.id==="featherprobe-media");
  assert.equal(ui.pluginInfo({...node,hello},media).action,"install");
  assert.match(ui.pluginInstallFailure("legacy_agent").hint,/迁移/);
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }
const browserOptions={skip:!chromium && "Requires Chrome and playwright-core"};
async function mockPanel(t,servers) {
    const browser = await chromium.launch({channel:"chrome"});
    t.after(()=>browser.close());
    const page = await browser.newPage({viewport:{width:1360,height:900},reducedMotion:"reduce"});
    page.setDefaultTimeout(5000);
    const origin = "https://panel.example.invalid";
    const errors=[],writes=[];
    page.on("pageerror",e=>errors.push(e.message));
    await page.routeWebSocket("**/ws/browser",()=>{});
    await page.route("**/*",async route=>{
      const request=route.request(),url=new URL(request.url()),path=url.pathname;
      if (request.method()!=="GET") writes.push(request.url());
      if (url.origin!==origin || request.method()!=="GET") return route.abort();
      if (!path.startsWith("/api/")) {
        const file=new URL(path==="/"? "index.html" : path.slice(1),root);
        if (!file.href.startsWith(root.href)) return route.abort();
        return route.fulfill({path:fileURLToPath(file)});
      }
      const json = {"/api/me":{logged_in:true},"/api/project":{status:"off",entries:[]},
        "/api/plugins":store,"/api/overview":{now:Date.now(),points:[]},
        "/api/alerts":{alerts:[],active_count:0},"/api/servers":{servers,agent_release:agentRelease},
        "/api/servers/srv_demo/history":{points:[]}}[path];
      return route.fulfill({json:json||{}});
    });
    return {page,origin,errors,writes};
}

test("legacy cards, settings, store and reconnect use the selected node and no upgrade command",
  browserOptions,async t => {
    const {page,origin,errors,writes}=await mockPanel(t,[node]);
    await page.goto(origin);
    await page.click("button[data-nav=servers]");
    const avatars=page.locator('[data-plugin-server="srv_demo"]');
    await avatars.locator(".np-avatar").first().click();
    assert.equal(await avatars.locator(".np-avatar").count(),3);
    assert.equal(await page.locator("#d-plugin-count").innerText(),"4");
    const panel=page.locator("#d-plugin-panel");
    assert.match(await panel.innerText(),/只读/);
    assert.equal(await panel.locator(".brief-item").count(),4);
    assert.match(await panel.locator(".brief-item").nth(1).innerText(),/nodepulse-load · v0\.1\.1\s+已停用/);
    assert.equal(await panel.locator("#d-checkup,[data-brief-plugin],[data-node-plugin]").count(),0);
    await page.setViewportSize({width:375,height:820});
    assert(await panel.evaluate(el=>el.scrollWidth <= el.clientWidth));
    assert.equal(await panel.locator(".np-logo:visible").count(),4);
    await page.click("#d-migrate-agent");
    const command=page.locator("#d-report-command");
    const script=await command.textContent();
    assert.equal(script,agentRelease.migrate.replace("__PANEL__",origin).replace("__NODE__",node.id));
    assert.doesNotMatch(script,/--upgrade|__PANEL__|__NODE__/);
    assert(await page.locator("#d-report-upgrade").evaluate(el=>el.scrollWidth <= el.clientWidth));
    assert.match(await page.locator("#d-report-upgrade").innerText(),/请勿在面板自带终端执行/);
    await page.setViewportSize({width:1360,height:900});
    const rejected=await page.evaluate(()=>{
      const m=state.agentRelease.migrate;
      return [migrationCommand(m,"srv_a'","https://example.org"),migrationCommand(m,"srv_a","http://example.org"),
        migrationCommand(m,"srv_a","https://bad'.org"),migrationCommand(m,"srv_a","https://-bad.org"),
        migrationCommand(m,"srv_a","https://example.org/x"),migrationCommand("--upgrade","srv_a",location.origin)];
    });
    assert(rejected.every(value=>value===""));
    await page.click("#drawer-close");
    await page.click("button[data-nav=plugins]");
    await page.click("[data-ps=guide]");
    assert.match(await page.locator("#ps-dialog").innerText(),/迁移/);
    assert.equal(await page.locator("#ps-upgrade").count(),0);
    await page.click("[data-ps=close]");
    await page.click('[data-ps=detail][data-id="featherprobe-load"]');
    await page.click('[data-install-node="srv_demo"] [data-ps=select-node]');
    await page.waitForSelector("[data-ps=migrate]");
    assert.equal(await page.locator("[data-ps=install],[data-ps=update],[data-ps=ssh-install]").count(),0);
    assert.match(await page.locator("#ps-hint").innerText(),/重新安装/);
    await page.click("[data-ps=migrate]");
    await command.waitFor();
    await page.evaluate(()=>{
      delete state.agentRelease.migrate;
      renderReportStatus(state.servers.get("srv_demo"));
    });
    await page.locator("#d-migration-fallback").waitFor();
    assert.equal(await command.textContent(),"");
    await page.click("#drawer-close");
    await page.evaluate(()=>{
      const {legacy_plugins,...hello}=state.servers.get("srv_demo").hello;
      handleWsMessage({type:"server_online",server_id:"srv_demo",hello:{...hello,agent_version:"0.14.0"}});
    });
    await page.waitForSelector("[data-ps=install]");
    assert.equal(await page.locator("[data-ps=migrate]").count(),0);
    assert.deepEqual(errors,[]);
    assert.deepEqual(writes,[]);
  });

test("reissuing is opt-in and only exposes an unused node's command within its own settings",
  browserOptions,async t => {
    const fresh={id:"srv_unused",name:"未接入节点",online:false,hello:null,last_seen:null,latest:null,can_reissue_install:true};
    const other={...fresh,id:"srv_other",name:"其他节点"};
    const {page,origin,errors,writes}=await mockPanel(t,[fresh,other,node]);
    const requests=[],prompts=[],copies=[];
    const sample="fp_fixture_only";
    let approve=false,fail=false,hold;
    await page.exposeFunction("testCopy",text=>copies.push(text));
    await page.addInitScript(()=>{
      Object.defineProperty(navigator,"clipboard",{value:{writeText:window.testCopy}});
    });
    async function requestCommand() {
      await generate.click();
      prompts.push(await page.innerText("#action-confirm"));
      await page.click(approve ? "#action-confirm-accept" : "#action-confirm-cancel");
    }
    await page.route(origin+"/api/servers/srv_unused/reissue-install",async route=>{
      const req=route.request();
      assert.equal(req.method(),"POST");
      requests.push(req.postDataJSON());
      if (hold) await hold;
      if (fail) return route.fulfill({status:409,json:{error:"install_conflict"}});
      return route.fulfill({json:{command:installCommand(origin,fresh.id,sample,5,requests.at(-1).allow_plugin_install,true)}});
    });
    await page.goto(origin);
    await page.waitForFunction(()=>state.servers.size===3);
    const select=id=>page.evaluate(id=>openDetail(id,"settings"),id);
    const section=page.locator("#d-reissue"), generate=section.locator("#d-reissue-generate");
    const plugins=section.locator("#d-reissue-plugins"), cmd=section.locator("#d-reissue-command");
    await select(node.id);
    assert(await section.isHidden());
    await select(fresh.id);
    assert(await section.isVisible());
    assert(!await plugins.isChecked());
    assert.equal(await page.evaluate(()=>{
      const server=state.servers.get("srv_unused");
      return [{last_seen:1},{latest:{}},{hello:{}},{online:true},{can_reissue_install:false}].some(change=>{
        installReissue.sync({...server,...change});
        return !$("d-reissue").classList.contains("hidden");
      });
    }),false);
    await select(fresh.id);
    await requestCommand();
    assert.equal(requests.length,0);
    assert.match(prompts[0],/未接入节点.*[\s\S]*srv_unused[\s\S]*旧令牌和旧安装命令将立即失效[\s\S]*保密/);
    approve=true;
    await requestCommand();
    await cmd.waitFor();
    assert.deepEqual(requests,[{allow_plugin_install:false}]);
    assert.match(await cmd.textContent(),/fp_fixture_only/);
    assert.equal(copies.length,0);
    await page.setViewportSize({width:375,height:820});
    assert(await section.evaluate(el=>el.scrollWidth<=el.clientWidth));
    await section.locator("[data-copy]").click();
    assert.deepEqual(copies,[await cmd.textContent()]);
    assert.equal(await page.evaluate(token=>[localStorage,sessionStorage,[...state.servers],history.state]
      .some(value=>JSON.stringify(value).includes(token)),sample),false);
    await select(other.id);
    assert.equal(await cmd.textContent(),"");
    assert(!await plugins.isChecked());
    await select(fresh.id);
    await plugins.check();
    await requestCommand();
    await cmd.waitFor();
    assert.deepEqual(requests.at(-1),{allow_plugin_install:true});
    await page.click("#drawer-close");
    assert.equal(await cmd.textContent(),"");
    await select(fresh.id);
    assert(!await plugins.isChecked());
    fail=true;
    await requestCommand();
    await page.getByText(/安装令牌已变更/).waitFor();
    assert.equal(await cmd.textContent(),"");
    fail=false;
    let release;
    hold=new Promise(resolve=>{release=resolve;});
    await requestCommand();
    assert(await generate.isDisabled());
    await select(other.id);
    await select(fresh.id);
    release();
    hold=null;
    assert.equal(await cmd.textContent(),"");
    await requestCommand();
    await cmd.waitFor();
    await page.evaluate(()=>handleWsMessage({type:"server_online",server_id:"srv_unused",plugins_pending:true}));
    assert(await section.isHidden());
    assert.equal(await cmd.textContent(),"");
    assert.equal(requests.length,5);
    assert.deepEqual(writes,[]);
    assert.deepEqual(errors,[]);
  });
