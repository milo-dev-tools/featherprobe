// A fresh loopback store per test. No live inventory, packages, clipboard or credentials.
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {spawn} from "node:child_process";
import {once} from "node:events";
import vm from "node:vm";
import {catalog} from "../src/plugins.js";

const listener={addEventListener(){}};
const ui=vm.createContext({document:{...listener,getElementById:()=>listener},window:listener,
  api:()=>catalog().json(),state:{loggedIn:true},scheduleRender(){}});
vm.runInContext(await readFile(new URL("../public/plugins.js",import.meta.url),"utf8"),ui);
const list=await ui.pluginCatalog();
const media=list.find(p=>p.id==="nodepulse-media");
const load=list.find(p=>p.id==="nodepulse-load");

test("all download and verification cases have bounded local instructions with no untrusted strings",()=>{
  const download=["redirect_blocked","transfer_interrupted"];
  for (const host of ["github","cdn"]) for (const type of ["dns","tls","timeout","connect","forbidden","missing","limited","http"])
    download.push(host+"_"+type);
  const verify=["signature_invalid","descriptor_mismatch","size_mismatch","digest_mismatch"];
  const reason=ui.pluginInstallFailure;
  for (const key of [...download,...verify]) {
    const code=download.includes(key)?"download_failed":"verification_failed";
    const info=reason(code,key,"0.13.0");
    assert.equal(info.diagnostic,key);
    assert(info.stage && info.title && info.hint);
    assert.doesNotMatch(JSON.stringify(info),/undefined/);
    assert.equal(reason(code==="download_failed"?"verification_failed":"download_failed",key).diagnostic,undefined);
  }
  for (const value of ["__proto__","constructor","cdn_tls?token=secret","<img>",["cdn_timeout"],{url:"secret"}]) {
    const issue=reason("download_failed",value,"0.7.0");
    assert.equal(issue.diagnostic,undefined);
    assert.match(issue.hint,/面板转发/);
    assert.doesNotMatch(JSON.stringify(issue),/secret|<img>|constructor|__proto__/);
  }
  assert.match(reason("download_failed",null,"0.8.0").hint,/旧仓库/);
  assert.match(reason("download_failed",null,"0.8.1").hint,/github.com/);
});

test("Media also checks download architecture and its own minimum even without a remote catalog",()=>{
  const state=(arch,agent_version)=>ui.pluginInfo({online:true,hello:{arch,agent_version,
    plugins_reported_at:1,plugins:[],capabilities:["plugins_v1","plugin_manage_v1","plugin_install_v1"]}},media);
  assert(state("riscv64","0.13.0").badArch);
  assert.equal(state("riscv64","0.13.0").action,null);
  assert(state("aarch64","0.2.0").needsUpgrade);
  assert.equal(state("aarch64","0.3.0").action,"install");
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch(e) { if (e.code!=="MODULE_NOT_FOUND") throw e; }

test("store keeps diagnostics scoped, handles uncertain status, safely retries and reconciles only the selected node",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=41000+process.pid%9000,origin="http://127.0.0.1:"+port;
  const preview=spawn(process.execPath,["tests/plugin-preview.mjs","--install-diagnostics"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>preview.kill());
  const [ready]=await Promise.race([once(preview.stdout,"data"),once(preview,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1390,height:922},reducedMotion:"reduce"});
  page.setDefaultTimeout(9000);
  const errors=[],writes=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.addInitScript(()=>Object.defineProperty(navigator,"clipboard",{value:{
    writeText:async text=>{window.copied=text;},
  }}));
  await page.route("**/*",route=>{
    if (!route.request().url().startsWith(origin+"/")) return route.abort();
    if (route.request().method()==="POST") writes.push({path:new URL(route.request().url()).pathname,body:route.request().postDataJSON()});
    return route.continue();
  });
  const snap=async(name,element=page)=>{
    if (!process.env.INSTALL_SCREENSHOTS) return;
    await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
    await page.waitForSelector("#toast",{state:"hidden"});
    await page.evaluate(async()=>{document.activeElement.blur();await document.fonts.ready;});
    await element.screenshot({path:join(process.env.INSTALL_SCREENSHOTS,name+".png"),...(element===page?{fullPage:true}:{})});
  };
  const box=page.locator("#ps-destination"), problem=box.locator(".ps-diagnosis");
  const button=action=>box.locator('[data-ps="'+action+'"]');
  const choose=async id=>{
    await button("choose").click();
    await page.locator('#ps-dialog [data-install-node="'+id+'"] [data-ps=select-node]').click();
    await box.locator('.ps-selected[data-install-node="'+id+'"]').waitFor();
  };
  await page.goto(origin);
  await problem.waitFor();
  assert.match(await problem.innerText(),/TLS 握手失败[\s\S]*保留 v0.1.0[\s\S]*cdn_tls/);
  assert.equal(await problem.locator("a").getAttribute("href"),
    "https://github.com/milo-dev-tools/featherprobe/releases/tag/nodepulse-load-v"+load.version);
  assert(!await page.isVisible(".ps-note"));
  await snap("desktop");
  for (const width of [390,320]) {
    await page.setViewportSize({width,height:850});
    assert(await box.evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert(await problem.evaluate(el=>el.scrollWidth<=el.clientWidth));
    if (width===390) await snap("mobile");
  }
  await page.setViewportSize({width:1390,height:922});
  await button("copy-issue").click();
  const copied=await page.evaluate(()=>window.copied);
  assert(copied.includes("nodepulse-load v"+load.version));
  assert.match(copied,/download_failed \/ cdn_tls/);
  assert.doesNotMatch(copied,/东京|JP-01|https:|127\.0\.0|request_id|token/);
  for (const [id,hint] of [["sg",/旧仓库地址[\s\S]*0\.8\.1/],["us",/版本过低[\s\S]*v0\.5\.0/],["fr",/架构[\s\S]*x86_64[\s\S]*ARM64/]]) {
    await choose(id);
    assert.match(await problem.innerText(),hint);
    assert.equal(await button("update").count()+await button("install").count(),0);
    assert(!await problem.locator(".ps-retained").count());
    if (id==="sg") {
      await snap("old-origin",box);
      await button("help").click();
      assert.match(await page.locator("#ps-dialog").innerText(),/HTTPS/);
      assert.equal(await page.locator("#ps-upgrade").count(),0);
      await page.locator("#ps-dialog [data-ps=close]").click();
    }
  }
  assert.equal(writes.length,0);
  for (const [id,hint] of [["de",/github_forbidden/],["hk",/signature_invalid/],["gb",/面板转发/],["jp",/cdn_tls/]]) {
    await choose(id);
    assert.equal(await problem.count(),id==="jp"?1:0);
    await button("update").click();
    await button("wait").waitFor();
    await button("update").waitFor();
    assert.match(await problem.innerText(),hint);
    assert.match(await problem.innerText(),/保留 v0.1.0，仍处于启用状态/);
    assert.equal(writes.at(-1).path,"/api/servers/"+id+"/plugins/nodepulse-load/manage");
    assert.deepEqual(writes.at(-1).body,{action:"update"});
    if (id==="hk") await snap("verification",box);
  }
  assert.equal(writes.length,4);
  await button("update").click();
  await button("server").waitFor();
  assert.match(await box.innerText(),/已启用[\s\S]*已装 v/);
  assert((await box.innerText()).includes("已装 v"+load.version));
  assert.equal(await problem.count(),0);
  await snap("updated",box);
  await choose("au");
  await button("install").click();
  await button("server").waitFor();
  assert.match(await box.innerText(),/已停用[\s\S]*已装 v/);
  assert((await box.innerText()).includes("已装 v"+load.version));
  assert.equal(writes.length,6);
  await choose("de");
  await page.route(origin+"/api/servers/de/plugins/nodepulse-load/manage",route=>route.abort());
  await button("update").click();
  await problem.getByText(/更新结果未确认/).waitFor();
  assert.equal(await problem.locator(".ps-retained").count(),0);
  assert(await button("sync").isVisible());
  assert.deepEqual(errors,[]);
});
