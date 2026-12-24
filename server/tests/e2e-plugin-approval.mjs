// Exercise Telegram and the real local Worker with simulated Agents.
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

test("Telegram separates collector management and private reads, reporting only verified results",async t => {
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
  const {action,capability,id:plugin,version,descriptor_sha256,installAction,removeAction} = policy;
  const security = policy.releases.find(r=>r.id==="featherprobe-security");
  async function connect(name,store=false) {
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
    const advertise = async (enabled,type="plugins_updated",managed=false) => {
      const capabilities = ["plugins_v1","plugin_generic_v1"];
      if (store) capabilities.push("plugin_manage_v1","plugin_install_v1",policy.installCapability);
      if (managed) capabilities.push(policy.managedCapability);
      if (!store || managed) capabilities.push(capability);
      const releases = store ? policy.releases : [policy.releases[0]];
      send({type,hostname:name,agent_version:store ? "0.11.0" : "0.9.0",arch:"x86_64",capabilities,
        plugins:releases.map(r=>({...r,schema_version:1,enabled}))});
      await until(async () => {
        const hello = (await api("servers")).servers.find(n=>n.id === id)?.hello;
        return hello?.plugins.length===releases.length && hello.plugins.every(p=>p.enabled===enabled) &&
          capabilities.every(c=>hello.capabilities.includes(c)) &&
          hello.capabilities.includes(policy.managedCapability) === managed &&
          hello.capabilities.includes(capability) === (!store || managed);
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
  const node = await connect("London",true);
  const challenge = op => ({purpose:"plugin",server_id:node.id,action:op,plugin:security.id});
  for (const op of [action,removeAction])
    assert.equal((await api("telegram/start",challenge(op),409)).error,"policy_denied");
  for (const [op,verb] of [[installAction,"安装"],[action,"统计"],[removeAction,"卸载"]]) {
    // Removal must still work when both plugins are disabled.
    if (op === removeAction) await node.advertise(false,"plugins_updated",true);
    const {proof,latest} = await approve(await api("telegram/start",challenge(op)));
    const prompt = messages.at(-1).text;
    assert(prompt.includes(node.id) && prompt.includes(verb));
    assert.match(prompt,/插件  安全巡检 v0\.2\.0/);
    if (op === action) {
      assert.equal((await api(node.path,{proof,action:removeAction,plugin:security.id},403)).error,"invalid_proof");
    } else {
      assert.match(prompt,/本次不读取日志/);
      // Omitting plugin selects the diagnostic. It cannot redeem Security's
      // proof even when the same binary is shared by both plugins.
      assert.equal((await api(node.path,{proof,action:op},403)).error,"invalid_proof");
    }
    const {run_id} = await api(node.path,{action:op,plugin:security.id,proof},202);
    secrets.push(run_id);
    await until(()=>node.jobs.length && latest().includes("正在"+verb),"Expected running "+op);
    assert.deepEqual(node.jobs.splice(0),[{type:"plugin_run",protocol_version:1,run_id,plugin:security.id,
      version:security.version,descriptor_sha256:security.descriptor_sha256,action:op,params:{},timeout_sec:op===action ? 5 : 45}]);
    node.send({type:"plugin_started",run_id,plugin:security.id,version:security.version});
    const report = op === action
      ? {action,failed_password:1,failed_publickey:2,bytes:300,truncated:false} : {action:op};
    node.send({type:"plugin_result",run_id,report});
    if (op !== action) await node.advertise(op===installAction,"plugins_updated",op===installAction);
    await until(()=>latest().includes(verb+"成功"),"Expected confirmed "+op);
    assert.match(latest(),/插件  安全巡检 v0\.2\.0/);
    const result = await api(node.path+"/"+run_id);
    assert.deepEqual(result,{run_id,status:"succeeded",action:op,...(op===action && {report})});
    if (op === installAction)
      assert.equal((await api(node.path,{action,plugin:security.id,proof},403)).error,"invalid_proof");
  }
  assert.equal(messages.length,7,"Management receipts must edit their own original approvals");
  assert.equal((await api("telegram/start",challenge(action),409)).error,"policy_denied");
  const events = (await api("audit?category=operation&server_id="+node.id)).events;
  for (const op of [installAction,action,removeAction]) {
    const success = events.find(e=>e.action==="plugin."+op && e.status==="success");
    assert(success?.ref && events.some(e=>e.action==="plugin.authorize" && e.ref===success.ref &&
      e.detail.plugin===security.id && e.detail.scope===op && e.detail.verification==="telegram"));
  }
  secrets.push("sensitive raw log",descriptor_sha256,security.descriptor_sha256,"failed_password","failed_publickey");
  for (const edit of edits) {
    assert.deepEqual(edit.reply_markup,{inline_keyboard:[]});
    assert.ok(!secrets.some(secret=>JSON.stringify(edit).includes(secret)),"Sensitive approval receipt");
  }
});
