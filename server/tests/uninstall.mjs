// Real disposable workerd and Hub SQL. All traffic is loopback. No commands,
// production Agents, Telegram users, or VPS files are involved.
import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import {once} from "node:events";
import {createServer} from "node:http";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as sleep} from "node:timers/promises";
import WebSocket from "ws";
import {authenticator,startLocalWorker} from "./auth-fixture.mjs";
import {uninstallCommand,uninstallDigest} from "../src/releases.js";
import {Uninstalls} from "../src/uninstall.js";

const done = {status:"success",reason:"ok"};
const manual = {mode:"manual",confirm:true};
const remote = {mode:"remote",confirm:true};
const until = async fn => {
  for(let i=0;i<100;i++) { if (await fn()) return; await sleep(40); }
  assert.fail("Timed out waiting for expected event");
};
async function fixture(t,options={}) {
  const password = randomUUID();
  const worker = await startLocalWorker({password,httpsPanel:true,...options});
  const sockets = [];
  t.after(async()=>{for (const ws of sockets) ws.terminate(); await worker.close();});
  let cookie="";
  const origin="https://127.0.0.1:9443";
  const api=async (path,body,status=200,method=body?"POST":"GET",extra={})=>{
    const headers={"content-type":"application/json",origin,cookie,...extra};
    if(path.startsWith("uninstall/")) {delete headers.cookie;delete headers.origin;}
    const response=await fetch(worker.base+"/api/"+path,{headers,method,body:JSON.stringify(body),
      redirect:"error",signal:AbortSignal.timeout(6000)});
    const text=await response.text();
    assert.equal(response.status,status,path+" "+text.replace(/[a-zA-Z0-9_-]{20,}/g,"***").slice(0,130));
    if(path==="login") cookie=response.headers.get("set-cookie").split(";")[0];
    if(path==="telegram/webhook" || text==="claimed") return text;
    assert.equal(response.headers.get("cache-control"),"no-store");
    return JSON.parse(text);
  };
  await api("login",{password});
  const add=async name=>api("servers",{name},201);
  const list=async()=>(await api("servers")).servers;
  const connect=async({id,token},advertise=true)=>{
    const ws = new WebSocket(worker.base.replace("http:","ws:")+"/ws/agent",
      {headers:{"x-server-id":id,authorization:"Bearer "+token}});
    const frames=[];
    sockets.push(ws);
    ws.on("message",data=>frames.push(JSON.parse(data)));
    await once(ws,"open",{signal:AbortSignal.timeout(3000)});
    ws.send(JSON.stringify({type:"hello",agent_version:"0.14.1",arch:"x86_64",term_sessions:[],
      capabilities:["plugins_v1"],plugins:[],uninstall_v1:advertise}));
    await until(async()=> (await list()).find(s=>s.id===id)?.uninstall_available===advertise);
    return {ws,frames};
  };
  return {password,origin,api,add,list,connect};
}
test("unclaimed and accepted jobs expire once, release locks and preserve the node",t=>{
  const db=new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const sql={exec(q,...args) {
    const stmt=db.prepare(q);
    if (!q.startsWith("SELECT")) return {rowsWritten:stmt.run(...args).changes};
    const rows=stmt.all(...args);
    return {toArray:()=>rows,one:()=>rows[0]};
  }};
  const audited=[],updated=[];
  const jobs=new Uninstalls({sql,serverRow:id=>({id}),publicServer:r=>r,onlineAgents:()=>new Map(),
    audit:{follow:(...args)=>audited.push(args)},broadcastToBrowsers:r=>updated.push(r.server.id),
    removeServer:()=>assert.fail("timeout must not remove a node")});
  const later=Date.now()+600000;
  for(const [id,status,expires] of [["srv_a","pending",0],["srv_b","accepted",0],["srv_c","pending",later]]) {
    sql.exec("INSERT INTO agent_uninstall VALUES (?,?,?,?,'','owner',?,'',?,'secret',1,NULL)",
      id,randomUUID(),"manual","https://panel.invalid",status,expires);
  }
  assert.equal(jobs.sweep(),later);
  assert.equal(jobs.sweep(),later);
  assert.deepEqual(updated.sort(),["srv_a","srv_b"]);
  assert.deepEqual(audited.map(r=>r[1]),["expired","expired"]);
  for (const id of updated) {
    assert.equal(jobs.locked(id),false);
    assert.equal(jobs.row(id).token_hash,"");
    assert.equal(jobs.row(id).owner,"");
    assert.equal(jobs.view(id).status,"expired");
    assert.equal(jobs.view(id).reason,"timeout");
    assert.equal(jobs.view(id).unclaimed,id==="srv_a"?true:undefined);
    assert.deepEqual(jobs.view(id),jobs.views().get(id));
  }
  assert.equal(jobs.locked("srv_c"),true);
  assert.deepEqual({...jobs.view("srv_c")},jobs.views().get("srv_c"));
  assert(!JSON.stringify(jobs.view("srv_c")).includes("secret"));
});
test("manual cleanup helper is pinned and its command cannot accept shell syntax",()=>{
  const body=readFileSync(new URL("../public/uninstall-agent.sh",import.meta.url));
  assert.equal(uninstallDigest,createHash("sha256").update(body).digest("hex"));
  const args=["https://example.invalid","srv_test",randomUUID(),"a".repeat(64)];
  const cmd=uninstallCommand(...args);
  assert(cmd.includes(uninstallDigest));
  assert(!cmd.slice(cmd.indexOf("sudo")).includes(args[3]));
  assert.equal((cmd.match(/curl/g)||[]).length,1);
  args.forEach((a,i)=>{
    const bad=args.slice();bad[i]=a+";exit";
    assert.throws(()=>uninstallCommand(...bad));
  });
});
test("manual approval, cancellation, replay rejection and successful cleanup are isolated per node",async t=>{
  const {api,add,list,password}=await fixture(t);
  const a=await add("original"), b=await add("keep");
  const path="servers/"+a.id+"/uninstall";
  const next=authenticator((await api("settings/totp/setup",{password})).secret);
  await api("settings/totp/enable",{code:await next()});
  await api(path,manual,401,"POST",{cookie:""});
  await api(path,manual,403,"POST",{origin:"https://elsewhere.invalid"});
  await api(path,manual,403);
  await api(path,{...manual,totp:"invalid"},403);
  await api(path,{...remote,totp:"invalid"},409);
  const tokenFrom=cmd=>cmd.match(/'([0-9a-f]{64})' \| sudo bash/)[1];
  const grant=await next();
  const first=await api(path,{...manual,totp:grant},202);
  const stale={job:first.job,server_id:a.id,token:tokenFrom(first.command)};
  assert.equal(first.mode,"manual");
  assert(!first.command.includes(a.token));
  assert(!JSON.stringify(await list()).includes(stale.token));
  await api("servers/"+a.id,undefined,409,"DELETE");
  await api(path,{job:first.job},200,"DELETE");
  const denied={error:"uninstall_ticket_invalid"};
  assert.deepEqual(await api("uninstall/claim",stale,403),denied);
  await api(path,{...manual,totp:grant},403);
  const second=await api(path,{...manual,totp:await next()},202);
  const proof={job:second.job,server_id:a.id,token:tokenFrom(second.command)};
  assert.deepEqual(await api("uninstall/claim",{...proof,server_id:b.id},403),denied);
  assert.deepEqual(await api("uninstall/claim",stale,403),denied);
  const wrongToken=(proof.token[0]==="a"?"b":"a")+proof.token.slice(1);
  assert.deepEqual(await api("uninstall/claim",{...proof,token:wrongToken},403),denied);
  assert.deepEqual(await api("uninstall/claim?query=1",proof,403),{error:"uninstall_request_invalid"});
  const waiting=await api(path);
  assert.equal(waiting.status,"pending");
  assert.equal(waiting.job,second.job);
  await api("uninstall/result",{...proof,...done},409);
  assert.equal(await api("uninstall/claim",proof),"claimed");
  assert.deepEqual(await api("uninstall/claim",proof,409),{error:"unavailable"});
  await api(path,{job:second.job},409,"DELETE");
  await api("uninstall/reject",{...proof,status:"failed",reason:"cancelled"},409);
  assert.equal((await api(path)).status,"accepted");
  await api("uninstall/result",{...proof,...done,token:"1".repeat(64)},403);
  assert.equal((await list()).length,2);
  await api("uninstall/result",{...proof,...done});
  await api("uninstall/result",{...proof,...done},403);
  assert.deepEqual((await list()).map(s=>s.id),[b.id]);
  const events=(await api("audit?category=operation&action=server.uninstall")).events;
  assert(events.some(e=>e.status==="success"&&e.server_id===a.id));
  for(const secret of [proof.token,stale.token,grant,a.token,"sudo"]) assert(!JSON.stringify(events).includes(secret));
});
test("remote cleanup needs the capability and a fresh approval. Disconnect is never success",async t=>{
  const {api,add,list,connect,password}=await fixture(t);
  const a=await add("remote");
  const path="servers/"+a.id+"/uninstall";
  const next=authenticator((await api("settings/totp/setup",{password})).secret);
  await api("settings/totp/enable",{code:await next()});
  const old=await connect(a,false);
  await api(path,{...remote,totp:"invalid"},409);
  assert(!old.frames.some(f=>f.type==="agent_uninstall"));
  old.ws.close(1000,"fixture end"); await once(old.ws,"close");
  const {ws,frames}=await connect(a);
  const job=await api(path,{...remote,totp:await next()},202);
  assert(!job.command);
  const sent=()=>frames.filter(m=>m.type==="agent_uninstall");
  await until(()=>sent().length===1);
  assert.equal(sent()[0].job,job.job);
  assert.deepEqual(Object.keys(sent()[0]).sort(),["job","token","type"]);
  const proof={job:job.job,server_id:a.id,token:sent()[0].token};
  ws.send(JSON.stringify({type:"agent_uninstall_ack",job:job.job,status:"success",reason:"ok"}));
  assert.equal((await api(path)).status,"pending");
  await api("uninstall/reject",{...proof,status:"failed",reason:"unsafe_path"});
  assert.equal((await api(path)).reason,"unsafe_path");
  const retry=await api(path,{...remote,totp:await next()},202);
  await until(()=>sent().length===2);
  const nextProof={job:retry.job,server_id:a.id,token:sent()[1].token};
  ws.send(JSON.stringify({type:"agent_uninstall_ack",job:job.job,status:"failed",reason:"busy"}));
  await api("uninstall/claim",nextProof);
  ws.close(1000,"fixture end"); await once(ws,"close");
  assert.equal((await api(path)).status,"accepted");
  await api("uninstall/result",{...nextProof,status:"failed",reason:"systemd"});
  assert.equal((await api(path)).reason,"systemd");
  await api("uninstall/result",{...nextProof,...done},403);
  assert.equal((await list()).length,1);
  await api("servers/"+a.id,undefined,200,"DELETE");
  assert.equal((await list()).length,0);
});

test("Telegram binds mode, node and connection, and reports the eventual result",async t=>{
  const messages=[],edits=[],user={id:12345678},chat={...user,type:"private"};
  let webhook;
  const bot=createServer(async(req,res)=>{
    let raw="";
    for await (const c of req) raw+=c;
    const body=JSON.parse(raw);
    let result=true;
    switch(req.url.split("/").at(-1)) {
      case "getMe": result={is_bot:true,username:"CleanupBot"}; break;
      case "getWebhookInfo": result={url:""}; break;
      case "setWebhook": webhook=body.secret_token; break;
      case "sendMessage": result={message_id:101+messages.length,...body,chat};messages.push(result);break;
      case "editMessageText": edits.push(body);break;
      case "answerCallbackQuery": break;
      default: res.writeHead(400);
    }
    res.end(JSON.stringify({ok:true,result}));
  });
  bot.listen(0,"127.0.0.1");
  await once(bot,"listening");
  t.after(()=>{bot.closeAllConnections();bot.close();});
  const local="http://127.0.0.1:"+bot.address().port;
  const {api,add,connect,password}=await fixture(t,{allowedOrigins:[local],vars:{TG_API_BASE:local}});
  const hook=data=>api("telegram/webhook",data,200,"POST",{"x-telegram-bot-api-secret-token":webhook});
  async function approve({ticket,match}) {
    const {message_id,reply_markup,text}=messages.at(-1);
    assert.ok(text.includes(match));
    await hook({callback_query:{id:randomUUID(),from:user,message:{chat,message_id},
      data:reply_markup.inline_keyboard[0][0].callback_data}});
    const reply=await api("telegram/status",{ticket});
    assert.equal(reply.status,"approved");
    return reply.proof;
  }
  const bind=await api("settings/telegram/setup",{password,token:"123456:cleanupTest",user_id:String(user.id)});
  await hook({message:{from:user,chat,text:"/start "+new URL(bind.link).searchParams.get("start")}});
  await approve(bind);
  const a=await add("remove"), b=await add("other");
  const aPath="servers/"+a.id+"/uninstall", bPath="servers/"+b.id+"/uninstall";
  const challenge=()=>api("telegram/start",{purpose:"uninstall",server_id:a.id,mode:"remote"});
  const first=await connect(a);
  const proof=await approve(await challenge());
  assert(messages.at(-1).text.includes(a.id));
  assert.match(messages.at(-1).text,/远程卸载/);
  await api(aPath,{...manual,proof},403);
  await api(bPath,{...manual,proof},403);
  first.ws.close(1000,"fixture end");
  await once(first.ws,"close");
  const live=await connect(a);
  await api(aPath,{...remote,proof},403);
  assert.equal(live.frames.length,0);
  const valid=await approve(await challenge());
  const accepted=await api(aPath,{...remote,proof:valid},202);
  await until(()=>live.frames.length>0);
  assert.equal(live.frames[0].job,accepted.job);
  const auth={server_id:a.id,job:accepted.job,token:live.frames[0].token};
  const latest=()=>edits.filter(e=>e.message_id===messages.at(-1).message_id).at(-1)?.text || "";
  await until(()=>latest().includes("等待节点确认"));
  await api("uninstall/claim",auth);
  live.ws.close(1000,"fixture end");
  await once(live.ws,"close");
  await api("uninstall/result",{...auth,...done});
  await until(()=>latest().includes("卸载成功"));
  for(const secret of [valid,auth.token,auth.job,a.token]) assert(!JSON.stringify([edits,messages]).includes(secret));
});
