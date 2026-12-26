// Disposable Worker + in-memory Hub. No external hosts, commands or live tokens.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { sha256Hex } from "../src/auth.js";
import { Hub } from "../src/index.js";
import { installCommand } from "../src/releases.js";
import { startLocalWorker } from "./auth-fixture.mjs";

function readCommand(data) {
  assert.deepEqual(Object.keys(data),["command"]);
  const tokens = data.command.match(/fp_[A-Za-z0-9_-]{43}/g);
  assert.equal(tokens?.length,1);
  return tokens[0];
}

test("only a same-origin admin can reissue a pending node and only the newest token can connect",async t => {
  const password = randomUUID(), worker = await startLocalWorker({password});
  const {base} = worker;
  const sockets = [];
  t.after(async () => { for (const ws of sockets) ws.terminate(); await worker.close(); });
  let cookie = "";
  const api = async (path,body,status=200,headers={},method=body===undefined?"GET":"POST") => {
    const res = await fetch(base+"/api/"+path,{method,headers:{
      cookie,origin:base,"content-type":"application/json",...headers,
    },body:typeof body==="string" ? body : JSON.stringify(body)});
    assert.equal(res.status,status,path);
    assert.equal(res.headers.get("cache-control"),"no-store");
    if (path==="login") cookie=res.headers.get("set-cookie").split(";")[0];
    return res.json();
  };
  await api("login",{password});
  const created = await api("servers",{name:"pending",report_interval:2},201);
  const path = "servers/"+created.id+"/reissue-install";
  const state = async () => (await api("servers")).servers[0];
  assert.equal(created.can_reissue_install,true);
  assert.equal((await state()).can_reissue_install,true);
  await api(path,{},401,{cookie:""});
  await api(path,{},403,{origin:"https://other.invalid"});
  await api(path,{},403,{origin:""});
  await api(path,undefined,405);
  await api("servers/srv_unknown/reissue-install",{},404);
  for (const invalid of [null,[],{allow_plugin_install:1},{allow_plugin_install:"true"},
    {report_interval:5},{token:"injected"},'{"allow_plugin_install":false,"allow_plugin_install":true}',"{"])
    assert.deepEqual(await api(path,invalid,400),{error:"invalid_request"});
  const first = readCommand(await api(path,{}));
  const data = await api(path,{allow_plugin_install:true});
  const newest = readCommand(data);
  assert.equal(new Set([created.token,first,newest]).size,3);
  // Local HTTP panels cannot grant installation, even by explicit request.
  assert(!data.command.includes("--allow-plugin-install"));
  assert(data.command.includes("--interval 2"));
  const connect = async token => {
    const ws = new WebSocket(base.replace("http:","ws:")+"/ws/agent",{
      headers:{authorization:"Bearer "+token,"x-server-id":created.id}});
    sockets.push(ws);
    await once(ws,"open",{signal:AbortSignal.timeout(4000)});
    return ws;
  };
  for (const revoked of [created.token,first]) await assert.rejects(connect(revoked),/401/);
  assert.equal((await state()).can_reissue_install,true);
  const agent = await connect(newest);
  // No hello or metrics: a successful handshake alone retires the button.
  assert.equal((await state()).can_reissue_install,false);
  assert.deepEqual(await api(path,{},409),{error:"server_already_used"});
  const closed = once(agent,"close");
  agent.close();
  await closed;
  for (let i=0;i<50 && (await state()).online;i++) await delay(20);
  assert.equal((await state()).online,false);
  assert.deepEqual(await api(path,{},409),{error:"server_already_used"});
  await connect(newest);
  const audit = await api("audit?category=operation&action=server.reissue_install");
  const issued = audit.events.filter(e=>e.status==="success");
  assert.equal(issued.length,2);
  assert(issued.every(e=>e.server_id===created.id && e.actor==="admin"));
  assert.deepEqual(issued[0].detail,{seconds:2,allow_plugin_install:false});
  const publicData = JSON.stringify([audit,await state()]);
  for (const value of [created.token,first,newest,await sha256Hex(newest),"--token","injected"])
    assert(!publicData.includes(value));
});

const origin = "https://panel.invalid", id = "srv_test";
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const sql = {exec(query,...args) {
    if (/^\s*CREATE/i.test(query)) return db.exec(query);
    const statement = db.prepare(query);
    if (/^\s*SELECT|\bRETURNING\b/i.test(query)) {
      const rows = statement.all(...args);
      return {toArray:()=>rows,one:()=>rows[0],[Symbol.iterator]:()=>rows.values()};
    }
    return {rowsWritten:statement.run(...args).changes};
  }};
  const storage = {sql,transactionSync(fn) {
    db.exec("BEGIN");
    try { const value=fn(); db.exec("COMMIT"); return value; }
    catch(e) { db.exec("ROLLBACK"); throw e; }
  }};
  const hub = new Hub({storage,getWebSockets:()=>[]},{SESSION_SECRET:randomUUID()});
  db.prepare("INSERT INTO servers(id,name,token_hash,created_at) VALUES(?,?,?,?)").run(id,"pending","initial",Date.now());
  const session = {id:"active",trace:randomUUID(),method:"password"};
  hub.auth.active = key => key===session.id;
  const issue = (body="{}") => {
    const url = new URL("/api/servers/"+id+"/reissue-install",origin);
    const req = new Request(url,{method:"POST",body,duplex:"half",headers:{origin,"content-type":"application/json"}});
    return hub.handleReissueInstall(id,req,url,session);
  };
  const pause = () => {
    let controller;
    const response = issue(new ReadableStream({start(c){ controller=c; }}));
    return () => {
      controller.enqueue(new TextEncoder().encode("{}"));
      controller.close();
      return response;
    };
  };
  return {hub,db,issue,pause};
}

test("HTTPS follows the effective interval and defaults to no plugin grant, with no plaintext storage", async t => {
  const {hub,db,issue} = fixture(t);
  hub.setSetting("reporting",{seconds:2});
  for (const [body,seconds,allow] of [["{}",2,false],['{"allow_plugin_install":true}',5,true]]) {
    const result = await issue(body);
    assert.equal(result.status,200);
    const data = await result.json(), token = readCommand(data);
    assert(data.command === installCommand(origin,id,token,seconds,allow,true));
    assert(data.command.includes(' reissue "$p" '+id+' '+seconds+' '+Number(allow)));
    assert(!data.command.includes("--token"));
    assert(!data.command.slice(data.command.indexOf("| sudo")).includes(token));
    assert.equal(hub.serverRow(id).token_hash,await sha256Hex(token));
    const log = db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 1").get();
    assert.deepEqual(JSON.parse(log.detail),{seconds,allow_plugin_install:allow});
    assert(!JSON.stringify([hub.serverRow(id),log]).includes(token));
    db.exec("UPDATE servers SET report_interval=5");
  }
});

test("only unused rows qualify, including when a session or history changes during a request",async t => {
  const {hub,db,issue,pause} = fixture(t);
  const check = async () => {
    assert.equal(hub.listServers()[0].can_reissue_install,false);
    const denied = await issue();
    assert.equal(denied.status,409);
    assert.equal((await denied.json()).error,"server_already_used");
    assert.equal(hub.serverRow(id).token_hash,"initial");
  };
  db.prepare("INSERT INTO metrics(server_id,ts) VALUES(?,?)").run(id,Date.now());
  await check();
  db.exec("DELETE FROM metrics");
  hub.latest.set(id,{data:{ts:Date.now()}});
  await check();
  hub.latest.delete(id);
  for (const [column,value] of [["hello_json","{}"],["net_json","{}"],["metric_tail","[[1]]"],["last_seen",1]]) {
    db.prepare("UPDATE servers SET "+column+"=?").run(value);
    await check();
    db.exec("UPDATE servers SET "+column+"=NULL");
  }
  const resume = pause();
  hub.ctx.getWebSockets = () => [{readyState:1,deserializeAttachment:()=>({server_id:id})}];
  await check();
  assert.equal((await resume()).status,409);
  hub.ctx.getWebSockets = () => [];
  const expired = pause();
  hub.auth.active = () => false;
  assert.equal((await expired()).status,401);
  assert.equal(hub.serverRow(id).token_hash,"initial");
});

test("a delayed request cannot overwrite a newer token or authenticate with a stale hash",async t => {
  const {hub,db,issue,pause} = fixture(t);
  const resume = pause();
  const issued = await issue();
  const token = readCommand(await issued.json());
  const conflict = await resume();
  assert.equal(conflict.status,409);
  assert.equal((await conflict.json()).error,"install_conflict");
  assert.equal(hub.serverRow(id).token_hash,await sha256Hex(token));
  const connecting = hub.handleAgentConnect(new Request(origin+"/ws/agent",{
    headers:{upgrade:"websocket","x-server-id":id,authorization:"Bearer "+token}}));
  db.exec("UPDATE servers SET token_hash='replacement'");
  assert.equal((await connecting).status,401);
  const deleted = pause();
  db.exec("DELETE FROM servers");
  assert.equal((await deleted()).status,404);
});
