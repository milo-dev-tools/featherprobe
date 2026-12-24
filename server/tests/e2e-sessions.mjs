// node tests/e2e-sessions.mjs. Isolated Hub, synthetic cookies and a loopback Bot.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { Hub } from "../src/index.js";
import { authenticator, startLocalWorker } from "./auth-fixture.mjs";

async function legacy() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(query,...args) {
    if (/^\s*CREATE/.test(query)) return db.exec(query);
    const stmt = db.prepare(query);
    if (/^\s*SELECT|\bRETURNING\b/i.test(query)) return {toArray:() => stmt.all(...args)};
    return {rowsWritten:stmt.run(...args).changes};
  }};
  try {
    db.exec(`CREATE TABLE auth_sessions(id TEXT PRIMARY KEY,expires INTEGER NOT NULL);
      INSERT INTO auth_sessions VALUES ('legacy',9999999999999),('expired',0);
      CREATE TABLE auth_session_audit(id TEXT PRIMARY KEY,expires INTEGER,trace TEXT,method TEXT);`);
    const ctx = {storage:{sql},getWebSockets:() => []};
    const env = {SESSION_SECRET:randomUUID()};
    const hub = new Hub(ctx,env);
    const url = new URL("https://local.invalid");
    const source = {device:"Safari / iOS",method:"password",ip:"2001:db8:1234::42",country:"CA",region:"BC"};
    const response = await hub.auth.issue(url,{},source);
    const headers = response.headers.getSetCookie();
    assert(headers.every(cookie => /; Secure/.test(cookie)));
    const request = new Request(url,{headers:{cookie:headers[0].split(";")[0]}});
    const session = await hub.auth.session(request);
    const devices = hub.auth.listDevices(session);
    assert.equal(devices.length,2);
    assert.equal(devices[0].ip,"2001:db8:••••");
    assert(!JSON.stringify(devices).includes(session.id));
    assert(!JSON.stringify(devices).includes("legacy"));
    assert(!devices[1].created_at && !devices[1].method);
    assert.deepEqual(new Hub(ctx,env).auth.listDevices(session),devices);
    const seen = () => db.prepare("SELECT last_seen FROM auth_activity WHERE id=?").get(session.id).last_seen;
    const initial = seen();
    await hub.auth.session(request);
    assert.equal(seen(),initial);
    db.exec("UPDATE auth_activity SET last_seen=1");
    await hub.auth.session(request);
    assert(seen() >= initial);
    db.exec("UPDATE auth_activity SET expires=0; UPDATE auth_known_clients SET expires=0");
    hub.auth.clearExpiredSessions(Date.now());
    for (const name of ["auth_activity","auth_known_clients"]) {
      assert.equal(db.prepare("SELECT count(*) n FROM " + name).get().n,0);
    }
    console.log("PASS legacy session discovery, stable public IDs, throttled activity and metadata cleanup");
  } finally { db.close(); }
}

const password = randomUUID(), token = "123456:sessionMock", owner = 42424242;
const user = {id:owner}, chat = {...user,type:"private"};
const messages = [], edits = [], secrets = [password,token,"not-a-raw-user-agent"], sockets = [];
let worker, admin, secret, failDelivery = false;
const bot = createServer(async (request,response) => {
  let raw = "";
  for await (const part of request) raw += part;
  const body = JSON.parse(raw || "{}");
  let result = true;
  switch (request.url) {
    case "/bot" + token + "/getMe": result = {is_bot:true,username:"SessionBot"}; break;
    case "/bot" + token + "/getWebhookInfo": result = {url:""}; break;
    case "/bot" + token + "/setWebhook": secret = body.secret_token; secrets.push(secret); break;
    case "/bot" + token + "/sendMessage": {
      const message_id = 100 + messages.length * 3;
      messages.push({...body,message_id});
      result = failDelivery ? false : {message_id,chat,text:body.text};
      break;
    }
    case "/bot" + token + "/editMessageText":
      edits.push(body);
      result = {message_id:body.message_id,chat,text:body.text};
      break;
    case "/bot" + token + "/answerCallbackQuery": break;
    default: result = false;
  }
  response.writeHead(result ? 200 : 400,{"content-type":"application/json"});
  response.end(JSON.stringify({ok:!!result,result}));
});

function clean(value) {
  for (const item of secrets) assert(!JSON.stringify(value).includes(item),"secret appeared in a public response or message");
}
async function api(path,body,cookie = admin,status = 200,method = body ? "POST" : "GET",headers = {}) {
  const response = await fetch(worker.base + "/api/" + path,{
    method,body:JSON.stringify(body),signal:AbortSignal.timeout(8000),
    headers:{cookie,origin:worker.base,"content-type":"application/json",
      "user-agent":"Mozilla/5.0 Linux Chrome/143.0 not-a-raw-user-agent",...headers},
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : {};
  assert.equal(response.status,status,method + " " + path + " " + data.error);
  for (const key of ["ticket","proof","link","secret"]) if (data[key]) secrets.push(data[key]);
  if (path.startsWith("devices") || path.startsWith("audit?")) clean(data);
  if (path !== "login" || status !== 200) return data;
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length,2);
  assert(cookies.every(c => /HttpOnly/.test(c)));
  const [session,device] = cookies.map(c => c.split(";")[0]);
  assert.match(session,/^fp_session=[a-zA-Z0-9_-]{43}$/);
  assert.match(device,/^fp_device=[a-zA-Z0-9_-]{32}$/);
  secrets.push(session.split("=")[1],device.split("=")[1]);
  return {session,device};
}
const login = (device = "") => api("login",{password},device);
const list = cookie => api("devices",undefined,cookie);
const events = async action => (await api("audit?category=operation&action=" + action)).events;
const notify = (enabled,status) => api("devices/notifications",{enabled},admin,status,"PUT");
const alerts = tg_chat_id => api("settings/alerts",{tg_enabled:true,tg_bot_token:token,tg_chat_id},admin,200,"PUT");
const revoke = (id,fields,status = 403,cookie = admin) => api("devices/revoke",{id,...fields},cookie,status);
const hook = body => api("telegram/webhook",body,"",200,"POST",{"x-telegram-bot-api-secret-token":secret});
const start = (body,cookie = admin,status) => api("telegram/start",body,cookie,status);
async function approve(challenge,cookie = admin) {
  const msg = messages.at(-1);
  assert.equal(msg.chat_id,String(owner));
  assert(msg.text.includes(challenge.match));
  clean(msg);
  const data = msg.reply_markup.inline_keyboard[0][0].callback_data;
  await hook({callback_query:{id:randomUUID(),from:user,message:{chat,message_id:msg.message_id},data}});
  const result = await api("telegram/status",{ticket:challenge.ticket},cookie);
  assert.equal(result.status,"approved");
  return result.proof;
}
async function waitFor(test) {
  for (let i=0;i<150;i++) {
    if (await test()) return;
    await delay(20);
  }
  assert.fail("condition timed out");
}

const editsFor = msg => edits.filter(edit => edit.message_id === msg.message_id);
async function expectUpdate(msg,pattern) {
  await waitFor(() => pattern.test(editsFor(msg).at(-1)?.text || ""));
  const edit = editsFor(msg).at(-1);
  assert.equal(edit.chat_id,String(owner));
  assert.deepEqual(edit.reply_markup,{inline_keyboard:[]});
  assert(!edit.text.includes("127.0.0.1:" + bot.address().port));
  clean(edit);
  return edit.text;
}

async function notifications() {
  await api("devices",undefined,"",401);
  const first = await login();
  admin = first.session;
  await api("devices",undefined,first.device,401);
  await api("devices/notifications",{enabled:true},admin,403,"PUT",{origin:"https://other.invalid"});
  assert.deepEqual((await list()).notifications,{enabled:false,available:false});
  await notify("true",400);
  await alerts("-1234567");
  await notify(true,409);
  await alerts(String(owner+1));
  assert.deepEqual((await list()).notifications,{enabled:false,available:true});
  const second = await login();
  await notify(true);
  const familiar = await login(first.device);
  assert.equal(familiar.device,first.device);
  assert.equal(messages.length,0);
  const unknown = await login();
  await waitFor(async () => (await events("login.alert")).length === 1);
  assert.equal(messages.length,1);
  const alert = messages[0];
  assert.equal(alert.chat_id,String(owner+1));
  assert.match(alert.text,/新设备/);
  assert(!alert.reply_markup && !alert.text.includes("127.0.0.1"));
  clean(alert);
  assert.deepEqual((await list()).notifications,{enabled:true,available:true});
  await alerts(String(owner+2));
  assert.equal((await list()).notifications.enabled,false);
  await login();
  assert.equal(messages.length,1);
  const bind = await api("settings/telegram/setup",{password,token,user_id:String(owner)});
  await hook({message:{from:user,chat,text:"/start " + new URL(bind.link).searchParams.get("start")}});
  await approve(bind);
  assert.equal((await list()).notifications.enabled,false);
  await notify(true);
  failDelivery = true;
  await login();
  await waitFor(async () => (await events("login.alert"))[0]?.status === "failed");
  assert.equal(messages.at(-1).chat_id,String(owner));
  failDelivery = false;
  await notify(false);
  assert.equal((await events("security.notifications"))[0].detail.tg_enabled,false);
  console.log("PASS opt-in login alerts, same-UA recognition, private recipient pinning and failure isolation");
  return [second.session,unknown.session];
}

async function socket(role,headers) {
  // Bound TCP teardown after receiving a close frame from the local proxy.
  const ws = new WebSocket(worker.base.replace(/^http/,"ws") + "/ws/" + role,{headers,origin:worker.base,closeTimeout:1000});
  sockets.push(ws);
  const inbox = [];
  ws.on("message",(data,binary) => inbox.push(binary ? {type:"binary"} : JSON.parse(data)));
  await once(ws,"open",{signal:AbortSignal.timeout(8000)}).catch(e => {throw Error("opening " + role,{cause:e})});
  return {ws,inbox,send:(type,body) => ws.send(JSON.stringify({type,...body}))};
}

async function revokeSessions(victim,bystander) {
  const selfId = (await list()).devices[0].id;
  const id = (await list(victim)).devices[0].id;
  const otherId = (await list(bystander)).devices[0].id;
  await api("devices",undefined,"fp_session=" + id,401);
  await revoke("invalid",{},400);
  await revoke(selfId,{},400);
  await revoke(randomUUID(),{},404);
  await start({purpose:"revoke",device_id:selfId},admin,400);
  await start({purpose:"archive",target:"invalid"},admin,400);
  const node = await api("servers",{name:"Test"},admin,201);
  const agent = await socket("agent",{authorization:"Bearer " + node.token,"x-server-id":node.id});
  const active = await socket("browser",{cookie:admin});
  const tabs = [await socket("browser",{cookie:victim}),await socket("browser",{cookie:victim})];
  const devices = (await list()).devices;
  assert.equal(devices.filter(d => d.online).length,2);
  assert(devices[0].current && devices[0].online && devices[0].id === selfId);
  const target = devices.find(d => d.id === id);
  assert(target.online && !target.current && target.method === "password");
  assert(target.created_at <= target.last_seen && target.expires > target.last_seen);
  assert(!target.ip.includes("127.0.0.1"));
  const shell = {server_id:node.id,session_id:"revoke-test-1"};
  const enable = await approve(await start({purpose:"enable",server_id:node.id},victim),victim);
  await api("servers/" + node.id,{terminal_enabled:true,proof:enable},victim,200,"PATCH");
  tabs[0].send("term_open",shell);
  await waitFor(() => agent.inbox.some(m => m.type === "term_open" && m.session_id === shell.session_id));
  const proof = await approve(await start({purpose:"revoke",device_id:id}));
  const targetMessage = messages.at(-1);
  assert.match(targetMessage.text,/强制设备下线/);
  assert(!targetMessage.text.includes(id));
  await expectUpdate(targetMessage,/等待面板/);
  await revoke(otherId,{proof});
  await revoke("others",{proof});
  await revoke(id,{proof},403,bystander);
  await revoke(id,{proof,totp:"111111"});
  await api("audit/archive",{action:"disable",proof},admin,403);
  assert.equal(editsFor(targetMessage).length,1,"only the matching operation may finish this confirmation");
  const closures = tabs.map((t,i) => once(t.ws,"close",{signal:AbortSignal.timeout(8000)}).catch(e => {throw Error("closing " + i,{cause:e})}));
  assert.equal((await revoke(id,{proof},200)).revoked,1);
  const revoked = await expectUpdate(targetMessage,/已下线 1 个/);
  assert(!revoked.includes(id));
  for (const [code] of await Promise.all(closures)) assert.equal(code,4001);
  assert.equal(active.ws.readyState,WebSocket.OPEN);
  assert.equal(agent.ws.readyState,WebSocket.OPEN);
  await api("devices",undefined,victim,401);
  assert.equal((await list(bystander)).devices[0].id,otherId);
  const success = (await events("session.revoke"))[0];
  assert.equal(success.ref,id);
  assert.equal(success.detail.revoked,1);
  assert(!agent.inbox.some(m => m.type === "term_close"));
  // Complete two unrelated authorizations in reverse order. The same private
  // chat must receive the right result on each original message.
  const unavailable = await approve(await start({purpose:"archive",target:"run"},bystander),bystander);
  const unavailableMsg = messages.at(-1);
  const archive = await approve(await start({purpose:"archive",target:"disable"}));
  const archiveMsg = messages.at(-1);
  assert.match(archiveMsg.text,/关闭自动归档/);
  await revoke(otherId,{proof:archive});
  await api("audit/archive",{action:"run",proof:archive},admin,403);
  await api("audit/archive",{action:"disable",proof:archive});
  await api("audit/archive",{action:"disable",proof:archive},admin,403);
  await expectUpdate(archiveMsg,/已停用自动归档/);
  await expectUpdate(unavailableMsg,/等待面板/);
  await api("audit/archive",{action:"run",proof:unavailable},bystander,503);
  const failure = await expectUpdate(unavailableMsg,/归档失败/);
  assert.match(failure,/R2/);
  assert.equal(editsFor(archiveMsg).length,2);
  const bulk = await approve(await start({purpose:"revoke",device_id:"others"}));
  const bulkMsg = messages.at(-1);
  const count = (await list()).devices.length;
  assert.equal((await revoke("others",{proof:bulk},200)).revoked,count-1);
  const bulkResult = await expectUpdate(bulkMsg,/已下线/);
  assert(bulkResult.includes(String(count-1) + " 个登录会话"));
  await revoke("others",{proof:bulk});
  assert.equal((await list()).devices.length,1);
  await api("devices",undefined,bystander,401);
  console.log("PASS scoped approvals, replay rejection, targeted 4001 across tabs, unaffected PTY and bulk revoke");
  const last = await login();
  const setup = await api("settings/totp/setup",{password,proof:await approve(await start({purpose:"totp"}))});
  const totpMsg = messages.at(-1);
  await expectUpdate(totpMsg,/输入动态码/);
  const next = authenticator(setup.secret);
  const code = await next();
  await api("settings/totp/enable",{code});
  await expectUpdate(totpMsg,/验证器绑定成功/);
  console.log("PASS Telegram revocation counts, concurrent archive results and final TOTP activation");
  const lastId = (await list(last.session)).devices[0].id;
  await revoke(lastId,{totp:code});
  const fresh = await next();
  assert.equal((await revoke(lastId,{totp:fresh},200)).revoked,1);
  await revoke("others",{totp:fresh});
  console.log("PASS independent TOTP verification and replay rejection");
}

await legacy();
try {
  bot.listen(0,"127.0.0.1");
  await once(bot,"listening");
  const local = "http://127.0.0.1:" + bot.address().port;
  worker = await startLocalWorker({password,vars:{TG_API_BASE:local},allowedOrigins:[local]});
  await revokeSessions(...await notifications());
} finally {
  for (const ws of sockets) ws.terminate();
  await worker?.close();
  bot.closeAllConnections();
  bot.close();
}
