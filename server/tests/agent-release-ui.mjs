// Synthetic panel origins. The browser never contacts GitHub or a real Hub.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {catalog} from "../src/plugins.js";
import {agentRelease} from "../src/releases.js";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }
const options = {skip:!chromium && "Requires Chrome and playwright-core"};
const root = new URL("../public/",import.meta.url);
const current = agentRelease.version;
const [major,minor] = current.split(".").map(Number);
const next = `${major}.${minor+1}.0`, candidate = `${major}.${minor+2}.0`;
const node = (id,version) => ({
  id:"srv_"+id,name:id,online:true,report_supported:true,
  hello:{agent_version:version,arch:"aarch64",plugins:[],capabilities:[]},
});
const servers = [
  node("current",current), node("ahead",candidate),
  {...node("pending",null),hello:null,online:false,can_reissue_install:true},
  node("unknown","dev"),
  {...node("legacy","0.13.0"),hello:{agent_version:"0.13.0",legacy_plugins:[]}},
];

async function panel(t,origin="https://panel.example.invalid") {
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1360,height:900},reducedMotion:"reduce"});
  page.setDefaultTimeout(6000);
  const errors=[],writes=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copied=text;}}});
  });
  const now = Date.now();
  const bundled = {...agentRelease,source:"bundled",status:"pending",latest_version:null,
    checked_at:null,next_check_at:null};
  const update = command=>command.replace(current,next).replace(/[0-9a-f]{64}/,"a".repeat(64));
  const verified = {...agentRelease,version:next,source:"github",status:"ok",latest_version:next,
    page:agentRelease.page.replace(current,next),checked_at:now,next_check_at:now+21_600_000,
    upgrade:update(agentRelease.upgrade),authorize:update(agentRelease.authorize),migrate:update(agentRelease.migrate)};
  const replies = {
    "/api/me":{logged_in:true}, "/api/plugins":{...await catalog().json(),project:{status:"ok",entries:[]}},
    "/api/servers":{servers,agent_release:bundled}, "/api/project":{status:"ok",entries:[],registration:"off"},
    "/api/alerts":{alerts:[],active_count:0}, "/api/overview":{now,points:[]},
    "/api/settings/reporting":{seconds:5},
  };
  let socket;
  await page.routeWebSocket("**/*",ws=>{
    if (ws.url().startsWith(origin.replace(/^http/,"ws")+"/ws/browser")) socket=ws;
    else errors.push("Unexpected WebSocket");
  });
  await page.route("**/*",async route=>{
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin!==origin) { errors.push("Unexpected external request"); return route.abort(); }
    if (req.method()!=="GET") {
      writes.push(req.method()+" "+path);
      if (req.method()==="POST" && path==="/api/agent-release/check")
        return route.fulfill({json:{agent_release:verified}});
      return route.abort();
    }
    if (path.startsWith("/api/")) return route.fulfill({json:replies[path] || {}});
    const file = new URL(path==="/"?"index.html":path.slice(1),root);
    if (!file.href.startsWith(root.href)) return route.abort();
    return route.fulfill({path:fileURLToPath(file)});
  });
  await page.goto(origin+"/?view=servers");
  await page.waitForFunction(n=>state.servers.size===n && state.ws?.readyState===1,servers.length);
  const select = async id=>{
    await page.evaluate(id=>openDetail("srv_"+id,"settings"),id);
    if (!await page.isVisible("#d-report-upgrade"))
      await page.click('[data-node-section="agent"] summary');
  };
  const notify = (status,n)=>socket.send(JSON.stringify({type:"agent_release",agent_release:{
    ...verified,status,checked_at:now+n,latest_version:status==="unverified"?candidate:status==="ok"?next:null,
  }}));
  const staleSnapshot = async ()=>{
    socket.send(JSON.stringify({type:"snapshot",agent_release:bundled,
      servers:[{...servers[0],name:"renamed"},...servers.slice(1)]}));
    await page.waitForFunction(()=>state.servers.get("srv_current")?.name==="renamed");
  };
  return {page,select,errors,writes,verified,notify,staleSnapshot};
}

test("Agent versions stay visible without PROJECT_URL, refresh on request and use only verified commands",options,async t=>{
  const {page,select,errors,writes,verified,notify,staleSnapshot} = await panel(t);
  const command = page.locator("#d-report-command");
  const copy = page.locator("#d-report-copy [data-copy]");
  const stateLabel = page.locator("#d-agent-state");
  const checkStatus = page.locator("#agent-check-status");
  const openSettings = async ()=>{
    await page.click('[data-nav="settings"]');
    await page.click("#settings-tab-panel");
  };
  await select("current");
  assert.match(await stateLabel.innerText(),/版本一致/);
  assert.match(await copy.innerText(),/重装/);
  assert.equal(await command.textContent(),agentRelease.upgrade);
  await page.click("#drawer-close");
  await openSettings();
  assert.match(await page.innerText("#agent-update-count"),/0 台可更新/);
  assert.match(await page.innerText("#project-status"),/公告与面板更新检查完成.*0 条公告/);
  assert.match(await page.innerText("#project-catalog-status"),/插件目录.*已同步/);
  assert.match(await page.innerText("#project-privacy"),/未参与安装统计/);
  assert.deepEqual(writes,[]);
  await Promise.all([
    page.waitForRequest("**/api/project?refresh=1"),
    page.waitForRequest("**/api/plugins?refresh=1"),
    page.click("#project-check"),
  ]);
  await checkStatus.filter({hasText:"已验证"}).waitFor();
  // A delayed snapshot still updates the server list but must not revert the release.
  await staleSnapshot();
  assert.equal(await page.getAttribute("#agent-release-page","href"),verified.page);
  assert.match(await page.innerText("#agent-update-count"),/1 台可更新/);
  const picker = page.locator('#project-versions select[aria-label="待更新节点"]');
  assert.deepEqual(await picker.locator("option").evaluateAll(opts=>opts.map(o=>o.value)),["srv_current"]);
  await page.setViewportSize({width:320,height:812});
  const fits = selector=>page.locator(selector).evaluate(el=>el.scrollWidth<=el.clientWidth+1);
  assert.ok(await fits("#settings-panel"));
  await page.click("#project-versions [data-node-settings]");
  assert.match(await stateLabel.innerText(),/可升级/);
  assert.ok((await page.innerText("#d-agent-installed")).includes(current));
  assert.ok((await page.innerText("#d-agent-verified")).includes(next));
  assert.equal(await command.textContent(),verified.upgrade);
  assert.ok(await fits("#d-report-upgrade"));
  assert.ok(await fits("#drawer"));
  await copy.click();
  assert.equal(await page.evaluate(()=>window.copied),verified.upgrade);

  await page.setViewportSize({width:1360,height:900});
  await page.click("#drawer-close");
  await openSettings();
  for (const [i,status,text] of [[1,"failed","失败"],[2,"unverified","未通过验证"]]) {
    notify(status,i);
    await checkStatus.filter({hasText:text}).waitFor();
    assert.equal(await page.getAttribute("#agent-release-page","href"),verified.page);
    assert.match(await page.innerText("#agent-update-count"),/1 台可更新/);
  }
  await page.click("#project-versions [data-node-settings]");
  assert.equal(await command.textContent(),verified.upgrade);
  await select("legacy");
  assert.match(await stateLabel.innerText(),/迁移/);
  assert.equal(await command.textContent(),verified.migrate
    .replace("__PANEL__",new URL(page.url()).origin).replace("__NODE__","srv_legacy"));
  for (const [id,status] of [["ahead",/更高/],["pending",/未接入/],["unknown",/未知/]]) {
    await select(id);
    assert.match(await stateLabel.innerText(),status);
    assert.ok(await copy.isHidden());
    assert.equal(await command.textContent(),"");
  }
  assert.deepEqual(writes,["POST /api/agent-release/check"]);
  assert.deepEqual(errors,[]);
});

test("HTTP panels show version information without exposing a copyable upgrade command",options,async t=>{
  const {page,select,errors,writes,notify} = await panel(t,"http://127.0.0.1:8787");
  await select("current");
  notify("ok",1);
  await page.locator("#d-agent-verified").filter({hasText:next}).waitFor();
  assert.match(await page.innerText("#d-upgrade-info"),/HTTPS/);
  assert.ok(await page.isHidden("#d-report-copy"));
  assert.equal(await page.textContent("#d-report-command"),"");
  await select("legacy");
  assert.ok(await page.isVisible("#d-migration-fallback"));
  assert.equal(await page.textContent("#d-report-command"),"");
  assert.deepEqual(writes,[]);
  assert.deepEqual(errors,[]);
});
