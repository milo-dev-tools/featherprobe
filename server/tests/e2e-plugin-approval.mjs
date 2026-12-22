// Exercise Telegram and the real local Worker with two simulated Agents.
// HTTP and WebSocket traffic are restricted to this ephemeral loopback test.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { startLocalWorker } from "./auth-fixture.mjs";
import { sshSummary as policy } from "../src/plugin-contract.js";

async function until(check, description) {
  for (let i=0; i<150; i++) {
    if (await check()) return;
    await delay(30);
  }
  assert.fail(description);
}

test("Telegram authorizes one SSH summary on one live Agent and reports verified success or failure",async t => {
  const password = randomUUID(), token = "123456:approvalMock";
  const user = {id:12345678}, chat = {...user,type:"private"};
  const messages = [], edits = [], sockets = [], secrets = [password,token];
  let webhook, worker, cookie = "";
  const bot = createServer(async (req,res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    let result = true;
    switch (req.url) {
      case "/bot"+token+"/getMe": result = {is_bot:true,username:"ApprovalBot"}; break;
      case "/bot"+token+"/getWebhookInfo": result = {url:""}; break;
      case "/bot"+token+"/setWebhook": webhook = body.secret_token; secrets.push(webhook); break;
      case "/bot"+token+"/answerCallbackQuery": break;
      case "/bot"+token+"/sendMessage":
        result = {...body,chat,message_id:900+messages.length};
        messages.push(result);
        break;
      case "/bot"+token+"/editMessageText": edits.push(body); break;
      default: result = false;
    }
    res.writeHead(result ? 200 : 400,{"content-type":"application/json"});
    res.end(JSON.stringify({ok:!!result,result}));
  });
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    await worker?.close();
    bot.closeAllConnections();
    bot.close();
  });
  bot.listen(0,"127.0.0.1");
  await once(bot,"listening");
  const local = "http://127.0.0.1:"+bot.address().port;
  worker = await startLocalWorker({password,allowedOrigins:[local],vars:{TG_API_BASE:local}});

  async function api(path,body,status=200) {
    const headers = {cookie,origin:worker.base,"content-type":"application/json"};
    if (path === "telegram/webhook") headers["x-telegram-bot-api-secret-token"] = webhook;
    const res = await fetch(worker.base+"/api/"+path,{method:body ? "POST" : "GET",headers,
      body:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(8000)});
    if (path === "login") cookie = res.headers.get("set-cookie").split(";")[0];
    const data = path === "telegram/webhook" ? await res.text() : await res.json();
    assert.equal(res.status,status,path+" "+(data.error || res.status));
    return data;
  }
  async function approve({ticket,match}) {
    const {message_id,reply_markup,text} = messages.at(-1);
    assert(text.includes(match));
    const data = reply_markup.inline_keyboard[0][0].callback_data;
    await api("telegram/webhook",{callback_query:{id:randomUUID(),from:user,message:{chat,message_id},data}});
    const {status,proof} = await api("telegram/status",{ticket});
    assert.equal(status,"approved");
    secrets.push(ticket,data.split(":")[1]);
    if (proof) secrets.push(proof);
    return {proof,latest:() => edits.findLast(e => e.message_id === message_id)?.text || ""};
  }
  const {action,capability} = policy; const {id:plugin,version,descriptor_sha256} = policy.releases[0];
  async function connect(name) {
    const {id,token} = await api("servers",{name},201);
    secrets.push(token);
    const ws = new WebSocket(worker.base.replace(/^http/,"ws")+"/ws/agent",
      {headers:{"x-server-id":id,authorization:"Bearer "+token}});
    sockets.push(ws);
    const jobs = [];
    ws.on("message",msg => {
      const job = JSON.parse(msg);
      if (job.type === "plugin_run") jobs.push(job);
    });
    await once(ws,"open");
    const send = frame => ws.send(JSON.stringify({protocol_version:1,...frame}));
    const advertise = async (enabled,type="plugins_updated") => {
      send({type,hostname:name,agent_version:"0.9.0",arch:"x86_64",
        capabilities:["plugins_v1","plugin_generic_v1",capability],
        plugins:[{id:plugin,version,schema_version:1,enabled,descriptor_sha256}]});
      await until(async () => {
        const hello = (await api("servers")).servers.find(n=>n.id === id)?.hello;
        return hello?.capabilities.includes(capability) && hello.plugins[0]?.enabled === enabled;
      },"Expected Agent capability and inventory");
    };
    await advertise(true,"hello");
    return {id,send,jobs,advertise,path:"servers/"+id+"/plugin-advanced"};
  }

  await api("login",{password});
  const bind = await api("settings/telegram/setup",{password,token,user_id:String(user.id)});
  await api("telegram/webhook",{message:{from:user,chat,text:"/start "+new URL(bind.link).searchParams.get("start")}});
  await approve(bind);

  const first = await connect("Hong Kong"), second = await connect("Tokyo");
  const stale = await approve(await api("telegram/start",{purpose:"plugin",server_id:first.id,action}));
  await first.advertise(false);
  await first.advertise(true);
  assert.equal((await api(first.path,{action,proof:stale.proof},403)).error,"invalid_proof");
  assert.equal(first.jobs.length,0);
  for (const node of [first,second]) {
    const {proof,latest} = await approve(await api("telegram/start",{purpose:"plugin",server_id:node.id,action}));
    const request = {proof,action};
    assert(messages.at(-1).text.includes(node.id));
    if (node === first) {
      assert.equal((await api(second.path,request,403)).error,"invalid_proof");
      assert.equal(second.jobs.length,0);
    }
    const {run_id} = await api(node.path,request,202);
    assert.equal((await api("telegram/start",{purpose:"plugin",server_id:node.id,action},409)).error,"busy");
    await until(() => node.jobs.length && latest().includes("正在统计"),"Expected running receipt and Agent command");
    assert.deepEqual(node.jobs,[{type:"plugin_run",protocol_version:1,run_id,plugin,version,descriptor_sha256,
      action,params:{},timeout_sec:5}]);
    node.send({type:"plugin_started",run_id,plugin,version});
    const result = () => api(node.path+"/"+run_id);
    if (node === first) {
      const report = {action,failed_password:1,failed_publickey:2,bytes:300,truncated:false};
      node.send({type:"plugin_result",run_id,report});
      await until(() => latest().includes("统计成功"),"Expected success receipt");
      assert.deepEqual((await result()).report,report);
    } else {
      node.send({type:"plugin_error",run_id,code:"unavailable",message:"sensitive raw log"});
      await until(() => latest().includes("统计失败"),"Expected failure receipt");
      assert.equal((await result()).code,"unavailable");
    }
    assert.equal((await api("telegram/start",{purpose:"plugin",server_id:node.id,action},429)).error,"rate_limited");
  }
  assert.equal(messages.length,4,"Receipts must edit the original confirmation");
  secrets.push("sensitive raw log",descriptor_sha256,"failed_password","failed_publickey");
  for (const edit of edits) {
    assert.deepEqual(edit.reply_markup,{inline_keyboard:[]});
    assert.ok(!secrets.some(secret=>JSON.stringify(edit).includes(secret)),"Sensitive approval receipt");
  }
});
