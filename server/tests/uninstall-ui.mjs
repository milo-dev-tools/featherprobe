// Disposable Chromium profile, fictitious server, intercepted network and clipboard.
import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {uninstallCommand} from "../src/releases.js";
import {catalog} from "../src/plugins.js";
let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }
const options={skip:!chromium && "Requires Chrome and playwright-core"};
const root=new URL("../public/",import.meta.url);
const origin="https://panel.example.invalid";
const store=await catalog().json();
const online={id:"srv_abc",name:"东京节点",online:true,uninstall_available:true,hello:{agent_version:"0.15.0"}};
const offline={id:"srv_off",name:"旧版节点",online:false,uninstall_available:false,hello:{agent_version:"0.13.0"}};
const job="9f0fff50-bfab-4642-8f8f-6d178f70f946", secret="a".repeat(64);
const pending = mode=>({job,mode,status:"pending",expires:Date.now()+600000});
const command=uninstallCommand(origin,offline.id,job,secret);

async function panel(t) {
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1360,height:900},reducedMotion:"reduce"});
  page.setDefaultTimeout(5000);
  const writes=[],copies=[],errors=[];
  const fixture={writes,copies,errors,page,conf:{totp_enabled:true,enabled:true},status:{status:"idle"}};
  page.on("pageerror",e=>errors.push(e.message));
  page.on("dialog",async d=>{errors.push("Unexpected browser dialog: "+d.message()); await d.dismiss();});
  await page.exposeFunction("testCopy",v=>copies.push(v));
  await page.addInitScript(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:window.testCopy}}));
  await page.routeWebSocket("**/ws/browser",()=>{});
  await page.route("**/*",async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname;
    const method=req.method();
    if(url.origin!==origin) return route.abort();
    if(!path.startsWith("/api/")) {
      const file=new URL(path==="/"? "index.html" : path.slice(1),root);
      if (!file.href.startsWith(root.href)) return route.abort();
      return route.fulfill({path:fileURLToPath(file)});
    }
    if (method!=="GET") writes.push({path,method,body:req.postDataJSON()});
    if (path.endsWith("/uninstall")) {
      if (method==="POST") return fixture.post(route,req.postDataJSON());
      if (method==="DELETE") return route.fulfill({json:{...fixture.status,status:"failed",reason:"cancelled"}});
      return route.fulfill({json:fixture.status});
    }
    const json={"/api/me":{logged_in:true},"/api/project":{status:"off",entries:[]},
      "/api/overview":{now:Date.now(),points:[]},"/api/servers":{servers:[online,offline]},"/api/plugins":store,
      "/api/alerts":{alerts:[],active_count:0},"/api/settings/telegram":fixture.conf,
      "/api/telegram/start":{match:"023450",ticket:"opaque",expires_at:Date.now()+60000},
      "/api/telegram/status":{proof:"fake-proof",status:"approved"}}[path];
    return route.fulfill({json:json||{}});
  });
  await page.goto(origin);
  await page.waitForFunction(()=>state.servers.size===2);
  fixture.select=async node=>{
    await page.evaluate(id=>openDetail(id,"settings"),node.id);
    const section=page.locator('details[data-node-section="removal"]');
    if (!await section.evaluate(el=>el.open)) await section.locator("summary").click();
  };
  fixture.ws=msg=>page.evaluate(x=>handleWsMessage(x),msg);
  fixture.start=async()=>{
    await page.click("#d-uninstall-btn");
    await page.locator("#uninstall-confirm").waitFor();
    assert(await page.isDisabled("#uninstall-submit"));
    assert(await page.isDisabled("#uninstall-telegram"));
    await page.check("#uninstall-confirm");
  };
  fixture.verify=async()=>{
    await page.fill("#uninstall-code","123456");
    await page.click("#uninstall-submit");
  };
  return fixture;
}

test("Only remove confirms the named node, warns about residual files, and never asks for cleanup",options,async t=>{
  const f=await panel(t),{page}=f;
  await f.select(offline);
  await page.click("#d-delete-btn");
  assert.match(await page.innerText("#action-confirm"),/旧版节点[\s\S]*srv_off[\s\S]*永久删除[\s\S]*插件不会删除/);
  await page.click("#action-confirm-cancel");
  assert.deepEqual(f.writes,[]);
  await page.click("#d-delete-btn");
  await page.click("#action-confirm-accept");
  await page.locator("#drawer").waitFor({state:"hidden"});
  assert.deepEqual(f.writes.map(({method,path})=>[method,path]),[["DELETE","/api/servers/srv_off"]]);
  assert.deepEqual(f.errors,[]);
});

test("confirmation cannot remove a renamed node or revoke a replacement job",options,async t=>{
  const f=await panel(t),{page}=f;
  await f.select(offline);
  await page.click("#d-delete-btn");
  await f.ws({type:"server_updated",server:{...offline,name:"新名称"}});
  await page.click("#action-confirm-accept");
  assert(await page.isVisible("#drawer"));
  await f.ws({type:"server_updated",server:{...offline,uninstall_job:pending("manual")}});
  await page.click("#d-uninstall-cancel");
  await f.ws({type:"server_updated",server:{...offline,uninstall_job:{...pending("manual"),job:"next"}}});
  await page.click("#action-confirm-accept");
  assert.match(await page.innerText("#d-uninstall-status"),/任务短号 next/);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.errors,[]);
});

test("manual authorization, cancel, late reply, no cache, no false success on disconnect",options,async t=>{
  const f=await panel(t),{page}=f;
  const result={...pending("manual"),command};
  f.post=route=>route.fulfill({status:202,json:result});
  await f.select(offline);
  await page.setViewportSize({width:375,height:812});
  assert.match(await page.innerText("#d-uninstall-method"),/离线/);
  await f.start();
  assert.match(await page.innerText("#uninstall-auth"),/旧版节点[\s\S]*srv_off[\s\S]*独立 SSH/);
  assert(await page.locator("#uninstall-auth").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.click("#uninstall-close");
  assert.deepEqual(f.writes,[]);
  await f.start();
  await f.verify();
  await page.locator("#d-uninstall-command").waitFor();
  assert.equal(await page.innerText("#d-removal-summary"),"待执行命令");
  assert.deepEqual(f.writes[0],{path:"/api/servers/srv_off/uninstall",method:"POST",body:{confirm:true,mode:"manual",totp:"123456"}});
  assert.equal(await page.textContent("#d-uninstall-command"),command);
  const guidance=await page.innerText("#d-uninstall-status");
  assert.match(guidance,/任务短号 9f0fff50。命令有效期 10 分钟，至 \d{2}:\d{2}:\d{2}/);
  assert.match(guidance,/请勿发送完整命令.*外泄.*403.*撤销未执行的命令.*重新验证/);
  assert(!guidance.includes(secret) && !guidance.includes(job));
  assert.deepEqual(f.copies,[]);
  assert(await page.locator("#d-removal").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.click('[data-copy="d-uninstall-command"]');
  assert.deepEqual(f.copies,[command]);
  assert(await page.isDisabled("#d-delete-btn"));
  assert.equal(await page.evaluate(value=>JSON.stringify([[...state.servers],localStorage,sessionStorage,history.state]).includes(value),secret),false);
  await page.click("#d-uninstall-cancel");
  assert.match(await page.innerText("#action-confirm"),/旧版节点[\s\S]*复制的命令也将失效。已开始的卸载无法撤销/);
  await page.click("#action-confirm-cancel");
  assert.equal(f.writes.length,1);
  await page.click("#d-uninstall-cancel");
  await page.click("#action-confirm-accept");
  await page.getByText(/命令已撤销/).waitFor();
  assert.equal(await page.textContent("#d-removal-summary"),"");
  assert.deepEqual(f.writes.at(-1),{path:"/api/servers/srv_off/uninstall",method:"DELETE",body:{job}});
  assert.equal(await page.textContent("#d-uninstall-command"),"");
  const second={...pending("manual"),job:"second"};
  f.status=second;
  let release;
  const late=new Promise(resolve=>{release=resolve;});
  f.post=async route=>{await late; await route.fulfill({status:202,json:{...second,command}});};
  await f.start();
  await f.verify();
  await page.waitForFunction(()=>document.getElementById("uninstall-close").disabled);
  await f.select(online);
  release();
  assert.equal(await page.textContent("#d-uninstall-command"),"");
  await f.ws({type:"server_updated",server:{...offline,uninstall_job:second}});
  await f.select(offline);
  await page.getByText(/如已丢失/).waitFor();
  assert.equal(await page.textContent("#d-uninstall-command"),"");
  await f.ws({type:"server_updated",server:{...offline,uninstall_job:{...second,status:"accepted"}}});
  await f.ws({type:"server_offline",server_id:offline.id});
  assert(await page.isHidden("#d-uninstall-cancel"));
  assert.match(await page.innerText("#d-uninstall-status"),/正在等待清理回执/);
  await f.ws({type:"server_updated",server:{...offline,uninstall_job:{...second,status:"expired"}}});
  const timeout=await page.innerText("#d-uninstall-status");
  assert.match(timeout,/节点保留.*未收到成功回执.*VPS 核对/);
  assert.doesNotMatch(timeout,/生成新命令|重新验证|任务短号/);
  assert(await page.isEnabled("#d-delete-btn"));
  assert.deepEqual(f.errors,[]);
});

test("only a confirmed unclaimed expiry suggests generating a new manual command",options,async t=>{
  const f=await panel(t),{page}=f;
  const request=pending("manual");
  const expired={...request,status:"expired",reason:"timeout",expires:Date.now()-1000};
  // A resumed settings screen obtains the final status by GET, never by replaying the POST.
  f.status={...expired,unclaimed:true};
  await f.ws({type:"server_updated",server:{...offline,uninstall_job:request}});
  await f.select(offline);
  const status=page.locator("#d-uninstall-status");
  await status.filter({hasText:"卸载命令已过期"}).waitFor();
  assert.match(await status.innerText(),/节点保留.*重新验证.*生成新命令/);
  assert.doesNotMatch(await status.innerText(),/回执|任务短号/);
  assert.equal(await page.textContent("#d-uninstall-command"),"");
  assert(await page.isHidden("#d-uninstall-cancel"));
  assert(await page.isEnabled("#d-uninstall-btn"));
  await f.ws({type:"server_updated",server:{...offline,uninstall_job:expired}});
  assert.match(await status.innerText(),/未收到成功回执.*VPS 核对/);
  assert.doesNotMatch(await status.innerText(),/生成新命令/);
  assert.deepEqual(f.writes,[]);
  assert.deepEqual(f.copies,[]);
  assert.deepEqual(f.errors,[]);
});

test("remote has fresh TOTP or Telegram authorization scoped to node and selected mode",options,async t=>{
  const f=await panel(t),{page}=f;
  await f.select(online);
  await f.start();
  f.post=route=>route.fulfill({status:403,json:{error:"invalid_totp"}});
  await f.verify();
  await page.getByText("验证码无效或已使用，请等待新的验证码。",{exact:true}).waitFor();
  assert.equal(await page.inputValue("#uninstall-code"),"");
  assert.deepEqual(f.writes[0].body,{confirm:true,mode:"remote",totp:"123456"});
  f.status=pending("remote");
  f.post=route=>route.fulfill({status:202,json:f.status});
  await page.click("#uninstall-telegram");
  await page.locator("#tg-approve").waitFor();
  assert.match(await page.innerText("#tg-approve"),/远程卸载[\s\S]*东京节点[\s\S]*srv_abc/);
  await page.locator("#d-uninstall-status").waitFor();
  assert.deepEqual(f.writes[1].body,{purpose:"uninstall",server_id:online.id,mode:"remote"});
  assert.deepEqual(f.writes.at(-1).body,{mode:"remote",confirm:true,proof:"fake-proof"});
  assert.equal(await page.textContent("#d-uninstall-command"),"");
  assert(await page.isHidden("#d-uninstall-cancel"));
  await f.ws({type:"server_updated",server:{...online,uninstall_job:{...f.status,status:"failed",reason:"unsafe_path"}}});
  assert.match(await page.innerText("#d-uninstall-status"),/不安全/);
  await page.click('details[data-node-section="removal"] > summary');
  assert(await page.isHidden("#d-removal"));
  assert.equal(await page.innerText("#d-removal-summary"),"卸载未完成");
  assert(await page.isEnabled("#d-uninstall-btn"));
  await f.ws({type:"server_deleted",server_id:online.id,uninstall_job:job});
  assert(await page.isHidden("#drawer"));
  assert.match(await page.innerText("#toast"),/卸载成功回执/);
  assert.deepEqual(f.errors,[]);
});

test("manual command is one-shot, and missing factors cannot launch an uninstall",options,async t=>{
  const f=await panel(t),{page}=f;
  await f.select(offline);
  f.conf={enabled:false,totp_enabled:false};
  await page.click("#d-uninstall-btn");
  await page.locator("#uninstall-settings").waitFor();
  assert(await page.isHidden("#uninstall-verify"));
  await page.click("#uninstall-close");
  f.conf={totp_enabled:true};
  f.post=route=>route.fulfill({json:{...pending("manual"),command}});
  await f.start();
  await f.verify();
  await page.locator("#d-uninstall-command").waitFor();
  await f.ws({type:"server_updated",server:{...offline,uninstall_job:{...pending("manual"),status:"accepted"}}});
  assert.equal(await page.textContent("#d-uninstall-command"),"");
  assert(await page.isHidden("#d-uninstall-manual"));
  assert.deepEqual(f.errors,[]);
});

test("a WS acceptance arriving before the POST is never replaced with the late command",options,async t=>{
  const f=await panel(t),{page}=f;
  await f.select(offline);
  await f.start();
  const request=pending("manual");
  f.post=async route=>{
    await f.ws({type:"server_updated",server:{...offline,uninstall_job:{...request,status:"accepted"}}});
    return route.fulfill({status:202,json:{...request,command}});
  };
  await f.verify();
  await page.locator("#uninstall-auth").waitFor({state:"hidden"});
  assert.match(await page.innerText("#d-uninstall-status"),/正在等待清理回执/);
  assert.equal(await page.textContent("#d-uninstall-command"),"");
  assert(await page.isHidden("#d-uninstall-cancel"));
  f.status={...request,status:"failed",reason:"cleanup_failed"};
  await page.getByText(/部分文件可能仍在/).waitFor();
  assert(await page.isEnabled("#d-delete-btn"));
  assert.deepEqual(f.errors,[]);
});

test("online agents without local authorization fall back to manual, reconnect requires fresh consent",options,async t=>{
  const f=await panel(t),{page}=f;
  await f.select(online);
  await f.ws({type:"server_online",server_id:online.id,uninstall_available:false});
  await f.start();
  assert.match(await page.innerText("#uninstall-instruction"),/独立 SSH/);
  await f.ws({type:"server_online",server_id:online.id,uninstall_available:true});
  await f.verify();
  await page.getByText(/节点信息已改变/).waitFor();
  assert.deepEqual(f.writes,[]);
  await page.click("#uninstall-close");
  await page.click("#d-uninstall-btn");
  await page.locator("#uninstall-confirm").waitFor();
  assert.equal(await page.isChecked("#uninstall-confirm"),false);
  assert.equal(await page.inputValue("#uninstall-code"),"");
  assert.match(await page.innerText("#uninstall-instruction"),/远程卸载/);
  assert.deepEqual(f.errors,[]);
});
