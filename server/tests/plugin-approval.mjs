// All challenges run against an in-memory Hub and a local Bot API stub.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Auth } from "../src/auth.js";
import { sshSummary as policy, summaryRelease } from "../src/plugin-contract.js";
import { authenticator } from "./auth-fixture.mjs";

const {action,installAction,removeAction} = policy;
const start = {purpose:"plugin",server_id:"A",action};
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const bot = {id:randomUUID(),origin:"https://panel.invalid",user_id:"4321",token:"4321:fake-token",
    enabled:true,secret:randomUUID()};
  const settings = {telegram_auth:bot};
  const messages = [], edits = [], events = [], pending = [];
  const live = {A:"binding-A-"+randomUUID(),B:"binding-B-"+randomUUID()};
  const target = (id,op,plugin=policy.id) => {
    const release = summaryRelease(plugin);
    return live[id] && release ? JSON.stringify([op,id,"节点 "+id,live[id],"generation",
      release.id,release.version,release.descriptor_sha256]) : null;
  };
  const hub = {
    sql:{exec(query,...args) {
      if (/^\s*(CREATE|ALTER)/.test(query)) return db.exec(query);
      const stmt = db.prepare(query);
      if (/^\s*SELECT|\bRETURNING\b/i.test(query)) {
        const rows = stmt.all(...args);
        return {toArray:() => rows};
      }
      return {rowsWritten:stmt.run(...args).changes};
    }},
    env:{},ctx:{waitUntil:p => pending.push(p)},wakeBy:async () => {},
    getSetting:(key,fallback) => settings[key] ?? fallback,
    setSetting:(key,value) => { settings[key] = value; },
    audit:{context:(_,s) => ({trace:s.trace}),record:(...args) => events.push(args)},
    serverRow:id => ["A","B"].includes(id) && {id,name:"节点 "+id,terminal_enabled:true},
    advanced:{target,blocked:()=>null},
  };
  const auth = hub.auth = new Auth(hub);
  const session = {id:randomUUID(),trace:randomUUID()}, other = {id:randomUUID(),trace:randomUUID()};
  for (const s of [session,other])
    db.prepare("INSERT INTO auth_sessions VALUES (?,?)").run(s.id,Date.now()+600_000);
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  t.mock.method(globalThis,"fetch",async (url,init) => {
    const data = JSON.parse(init.body);
    let result = true;
    switch (url.split("/").at(-1)) {
      case "sendMessage":
        result = {message_id:messages.length+1};
        messages.push({...data,...result});
        break;
      case "editMessageText": edits.push(data); break;
      case "answerCallbackQuery": break;
      default: throw Error("Unexpected Telegram request");
    }
    return Response.json({ok:true,result});
  });
  async function api(op,body,s=session,status=200) {
    const url = new URL("/api/telegram/"+op,bot.origin);
    const res = await auth.telegram(new Request(url,{method:"POST",body:JSON.stringify(body)}),url,s);
    assert.equal(res.status,status);
    return res.json();
  }
  async function decide(approve=true,body=start) {
    const {ticket} = await api("start",body);
    const message = messages.at(-1);
    const payload = {id:randomUUID(),from:{id:4321},
      data:message.reply_markup.inline_keyboard[0][approve ? 0 : 1].callback_data,
      message:{message_id:message.message_id,chat:{type:"private",id:4321}}};
    const response = await auth.webhook(new Request(bot.origin+"/api/telegram/webhook",{
      method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":bot.secret},
      body:JSON.stringify({callback_query:payload}),
    }));
    assert.equal(response.status,200);
    await settle();
    return api("status",{ticket});
  }
  const request = new Request(bot.origin+"/api/example",{method:"POST"});
  const verify = (body,id="A",binding=target(id,body.action,body.plugin),s=session) => auth.verifyPlugin(request,s,id,binding,body);
  return {auth,db,bot,request,session,other,settings,messages,edits,events,live,settle,api,decide,verify,target};
}

test("Telegram approval binds exactly the verified action, session, node and current connection", async t => {
  const {auth,request,session,other,messages,edits,events,live,settle,api,decide,verify,target} = fixture(t);
  for (const bad of [{action:"other"},{action:[installAction]},{action:"constructor"},{target:live.A},{params:{}},
    {grant_hours:24},{plugin:"unknown"},{plugin:null},{plugin:["featherprobe-security"]}])
    assert.equal((await api("start",{...start,...bad},session,400)).error,"invalid_target");
  assert.equal((await api("start",start,null,401)).error,"unauthorized");
  const initial = live.A, original = target("A",action);
  live.A = null;
  assert.equal((await api("start",start,session,409)).error,"policy_denied");
  live.A = initial;
  assert.equal(messages.length,0);

  const {proof} = await decide();
  assert.ok(proof);
  assert.deepEqual(events[0].slice(1,4),["operation","plugin.authorize","pending"]);
  assert.equal(events[0][4].detail.plugin,"featherprobe-load");
  assert.equal(events[0][4].detail.scope,action);
  for (const part of ["SSH","节点 A","v0.2.0","1 MiB","仅本次","Failed publickey","Failed password"])
    assert.ok(messages[0].text.includes(part),part);
  assert.match(edits.at(-1).text,/等待面板执行/);
  const body = {action,proof};
  assert.equal(await verify(body,"B"),false);
  assert.equal(await verify(body,"A",original,other),false);
  assert.equal(await verify({...body,params:{}}),false);
  assert.equal(await verify({...body,totp:"000000"}),false);
  assert.equal(await verify({...body,action:"new_action"}),false);
  assert.equal(await verify({...body,plugin:"featherprobe-security"}),false);
  assert.equal((await auth.authorize(session,"A","terminal",{proof},request)).status,403);
  live.A = "new-"+randomUUID();
  assert.equal(await verify(body,"A",original),false);
  assert.equal(await verify(body),false);
  live.A = initial;
  auth.revokeServer("A",true);
  assert.deepEqual(await Promise.all([verify(body),verify(body)]),[true,false]);
  assert.equal(auth.granted(session.id,"A"),false);
  const receipt = auth.feedback.defer(request,"running");
  await settle();
  assert.match(edits.at(-1).text,/已授权，正在统计/);
  auth.feedback.finish(request,true);
  assert.equal(edits.length,2);
  auth.feedback.send(receipt,"success",{failed_password:123456789,raw:"secret-log"});
  await settle();
  assert.match(edits.at(-1).text,/统计成功/);
  assert.ok(edits.every(e => e.message_id === messages[0].message_id && !e.reply_markup.inline_keyboard.length));
  const exposed = JSON.stringify({receipt,messages,edits,events});
  for (const value of [initial,session.id,proof,"123456789","secret-log"]) assert(!exposed.includes(value));
});

for (const [op,verb] of [[installAction,"安装"],[removeAction,"卸载"]]) {
  test("Telegram " + op + " approval cannot authorize another action and keeps the receipt scoped",async t => {
    const {auth,request,session,messages,edits,events,live,settle,api,decide,verify,target} = fixture(t);
    const challenge = {...start,action:op};
    assert.equal((await api("start",{...challenge,url:"https://example.invalid"},session,400)).error,"invalid_target");
    assert.equal((await decide(false,challenge)).status,"denied");
    assert.equal(events.at(-1)[4].detail.scope,op);
    assert.match(edits.at(-1).text,/已拒绝/);
    const {proof} = await decide(true,challenge);
    const prompt = messages.at(-1);
    assert.equal(prompt.reply_markup.inline_keyboard[0][0].text,"确认"+verb);
    assert.match(prompt.text,/本次不读取日志/);
    assert(!prompt.text.includes("仅本次只读"));
    assert(events.every(e=>e[4].detail.scope === op));
    for (const other of [action,installAction,removeAction].filter(v=>v!==op)) {
      assert.equal(await verify({action:other,proof}),false);
      assert.equal(await verify({action:other,proof},"A",target("A",op)),false);
    }
    const valid = {action:op,proof};
    assert.equal(await verify(valid,"B"),false);
    assert.equal(await verify(valid),true);
    assert.equal(await verify(valid),false);
    const receipt = auth.feedback.defer(request,"running");
    assert.equal(receipt.action_target,op);
    assert.equal(receipt.plugin,policy.id);
    await settle();
    assert(edits.at(-1).text.includes("正在"+verb));
    auth.feedback.send(receipt,"failed",{reason:"verification_failed",raw:"private data"});
    await settle();
    assert(edits.at(-1).text.includes(verb+"失败。节点校验未通过"));
    assert(edits.every(e=>e.text.includes(verb+" SSH 统计采集器")));
    const exposed = JSON.stringify({receipt,messages,edits,events});
    for (const value of [proof,live.A,session.id,policy.descriptor_sha256,"private data","统计失败"])
      assert(!exposed.includes(value));
  });
}

test("shared collector proofs, audit and deferred Telegram edits retain the initiating plugin",async t => {
  const {auth,request,messages,edits,events,live,settle,decide,verify,target} = fixture(t);
  const release = summaryRelease("featherprobe-security");
  for (const op of [installAction,action,removeAction]) {
    const {proof} = await decide(true,{...start,action:op,plugin:release.id});
    const prompt = messages.at(-1);
    assert.match(prompt.text,/插件  安全巡检 v0\.2\.0/);
    if (op === removeAction) assert.match(prompt.text,/共享采集器后，系统性能诊断和安全巡检/);
    assert.equal(events.at(-1)[4].detail.plugin,release.id);
    assert.equal(events.at(-1)[4].detail.scope,op);
    const valid = {action:op,plugin:release.id,proof};
    assert.equal(await verify({action:op,proof}),false);
    assert.equal(await verify({...valid,plugin:policy.id},"A",target("A",op,release.id)),false);
    assert.equal(await verify(valid),true);
    const receipt = auth.feedback.defer(request,"running");
    assert.equal(receipt.plugin,release.id);
    assert.equal(receipt.action_target,op);
    await settle();
    auth.feedback.send(receipt,"success");
    await settle();
    const updates = edits.filter(e=>e.message_id===prompt.message_id);
    assert.equal(updates.length,3);
    assert(updates.every(e=>e.text.includes("插件  安全巡检 v0.2.0")));
    const exposed = JSON.stringify({receipt,prompt,updates,events});
    for (const secret of [live.A,release.descriptor_sha256,proof]) assert(!exposed.includes(secret));
  }
});

test("TOTP for installing the collector cannot be replayed for a read or removal",async t => {
  const {settings,verify} = fixture(t);
  settings.totp = {enabled:true,secret:"JBSWY3DPEHPK3PXP"};
  const next = authenticator(settings.totp.secret), totp = await next();
  assert.equal(await verify({action:installAction,totp}),true);
  assert.equal(await verify({action,totp}),false);
  assert.equal(await verify({action:removeAction,totp}),false);
  assert.equal(await verify({action:removeAction,plugin:"featherprobe-security",totp:await next()}),true);
});

test("deferred receipts keep legacy reads separate from unconfirmed collector changes",async t => {
  const {auth,bot,edits,settle} = fixture(t);
  const row = {config_id:bot.id,purpose:"plugin",match_code:"123456",server:"A",server_name:"节点 A"};
  auth.feedback.send({...row,message_id:1,action_target:""},"success");
  auth.feedback.send({...row,message_id:2,action_target:installAction},"failed",{reason:"offline"});
  auth.feedback.send({...row,message_id:3,action_target:removeAction},"failed",{reason:"timeout"});
  await settle();
  assert.match(edits.find(e=>e.message_id===1).text,/统计成功/);
  assert.match(edits.find(e=>e.message_id===2).text,/尚未确认安装结果/);
  assert.match(edits.find(e=>e.message_id===3).text,/尚未确认卸载结果/);
});

test("denials, expired, revoked and terminal-only proofs never grant advanced access", async t => {
  const {db,auth,bot,request,session,events,edits,decide,verify,settle} = fixture(t);
  db.prepare("INSERT INTO auth_grants VALUES (?,?,?)").run(session.id,"A",Date.now()+60_000);
  assert.equal(auth.granted(session.id,"A"),true);
  assert.equal(await verify({action}),false);
  assert.equal(await verify({action,totp:"123456"}),false);
  assert.equal((await decide(false)).status,"denied");
  assert.deepEqual(events.at(-1).slice(1,4),["operation","plugin.authorize","denied"]);
  assert.equal(events.at(-1)[4].detail.reason,"telegram_denied");
  const terminal = await decide(true,{purpose:"terminal",server_id:"A"});
  assert.equal(await verify({action,proof:terminal.proof}),false);
  const revoked = await decide();
  auth.revokeServer("A");
  assert.equal(await verify({action,proof:revoked.proof}),false);
  const expired = await decide();
  t.mock.timers.tick(31_000);
  assert.equal(await verify({action,proof:expired.proof}),false);
  const allowed = await decide();
  bot.enabled = false;
  assert.equal(await verify({action,proof:allowed.proof}),false);
  bot.enabled = true;
  assert.equal(await verify({action,proof:allowed.proof}),true);
  const receipt = auth.feedback.defer(request,"running");
  auth.feedback.send(receipt,"failed",{reason:"unavailable"});
  await settle();
  assert.match(edits.at(-1).text,/统计失败。节点没有可用的认证日志。/);
});

test("TOTP counters are single-use across plugin and terminal, and live targets are rechecked after verification",async t => {
  const {auth,session,settings,request,live,verify} = fixture(t);
  settings.totp = {enabled:true,secret:"JBSWY3DPEHPK3PXP"};
  const next = authenticator(settings.totp.secret);
  const totp = await next();
  const results = await Promise.all([verify({action,totp}),verify({action,totp})]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal((await auth.authorize(session,"A","terminal",{totp},request)).status,403);
  const pending = verify({action,totp:await next()});
  live.A = randomUUID();
  assert.equal(await pending,false);
  assert.equal(auth.granted(session.id,"A"),false);
});
