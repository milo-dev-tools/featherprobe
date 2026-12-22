// Isolated workerd, R2 and a loopback Telegram API. Each flow uses the
// original approval message, even when a later request completes the work.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { authenticator, startLocalWorker } from "./auth-fixture.mjs";

async function eventually(check, description) {
  const deadline = Date.now() + 10_000;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(description);
}

test("Telegram reflects completed TOTP enrollment and the actual asynchronous R2 result", async t => {
  const password = randomUUID(), key = randomBytes(32).toString("base64");
  const token = "123456:resultMock", user = {id:12345678}, chat = {...user,type:"private"};
  const edits = [], messages = [], secrets = [password,token,key];
  const queued = Promise.withResolvers();
  let webhook, worker, cookie = "", holding = false;
  const bot = createServer(async (req,res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const data = JSON.parse(raw);
    let result = true;
    switch (req.url) {
      case "/bot" + token + "/getMe": result = {is_bot:true,username:"ResultBot"}; break;
      case "/bot" + token + "/getWebhookInfo": result = {url:""}; break;
      case "/bot" + token + "/setWebhook": webhook = data.secret_token; secrets.push(webhook); break;
      case "/bot" + token + "/answerCallbackQuery": break;
      case "/bot" + token + "/sendMessage":
        result = {...data,chat,message_id:800 + messages.length};
        messages.push(result);
        break;
      case "/bot" + token + "/editMessageText":
        // Simulate the queued update reaching Telegram after R2 has already
        // finished. A concurrent final edit would be overwritten here.
        if (data.text.includes("已排队")) {
          holding = true;
          await queued.promise;
        }
        edits.push(data);
        result = {...data,chat};
        break;
      default: result = false;
    }
    res.writeHead(result ? 200 : 400,{"content-type":"application/json"});
    res.end(JSON.stringify({ok:!!result,result}));
  });
  t.after(async () => {
    queued.resolve();
    await worker?.close();
    bot.closeAllConnections();
    bot.close();
  });
  bot.listen(0,"127.0.0.1");
  await once(bot,"listening");
  const local = "http://127.0.0.1:" + bot.address().port;
  worker = await startLocalWorker({password,archive:true,allowedOrigins:[local],
    vars:{TG_API_BASE:local,AUDIT_ARCHIVE_KEY:key}});

  async function api(path,body) {
    const headers = {cookie,origin:worker.base,"content-type":"application/json"};
    if (path === "telegram/webhook") headers["x-telegram-bot-api-secret-token"] = webhook;
    const res = await fetch(worker.base + "/api/" + path,{
      method:body ? "POST" : "GET",headers,body:JSON.stringify(body),
      redirect:"error",signal:AbortSignal.timeout(8_000),
    });
    assert.equal(res.status,200,path);
    if (path === "login") cookie = res.headers.get("set-cookie").split(";")[0];
    if (path === "telegram/webhook") return res.text();
    return res.json();
  }
  async function confirm({ticket,match}) {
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

  await api("login",{password});
  const bind = await api("settings/telegram/setup",{password,token,user_id:String(user.id)});
  const code = new URL(bind.link).searchParams.get("start");
  await api("telegram/webhook",{message:{from:user,chat,text:"/start " + code}});
  await confirm(bind);

  const enrollment = await confirm(await api("telegram/start",{purpose:"totp"}));
  const {secret} = await api("settings/totp/setup",{password,proof:enrollment.proof});
  secrets.push(secret);
  await eventually(() => enrollment.latest().includes("输入动态码"),"Expected enrollment prompt");
  assert(!enrollment.latest().includes("绑定成功"));
  const next = authenticator(secret);
  await api("settings/totp/enable",{code:await next()});
  await eventually(() => enrollment.latest().includes("绑定成功"),"Expected enrollment result");

  const archive = "audit/archive";
  await api(archive,{action:"enable",totp:await next()});
  await eventually(async () => !(await api(archive)).busy,"Expected initial archive to finish");
  const run = await confirm(await api("telegram/start",{purpose:"archive",target:"run"}));
  const pending = await api(archive,{action:"run",proof:run.proof});
  assert(pending.busy && pending.last);
  await eventually(() => holding,"Expected a queued archive update");
  await eventually(async () => !(await api(archive)).busy,"Expected archive to finish during the slow edit");
  const {last,error} = await api(archive);
  assert(!error && last.ts > pending.last.ts && last.rows > 0 && last.files > 0);
  queued.resolve();
  await eventually(() => edits.some(e => e.text.includes("已排队")),"Expected the delayed edit to settle");
  await eventually(() => run.latest().includes("归档已完成"),"Expected archive result to supersede the queued edit");
  const counts = run.latest().match(/(\d+) 条日志.*?(\d+) 个文件/);
  assert.deepEqual(counts?.slice(1).map(Number),[last.rows,last.files]);
  assert.equal(messages.length,3,"All updates should edit the original approval");
  for (const edit of edits) {
    assert.equal(edit.chat_id,String(user.id));
    assert(!secrets.some(value => JSON.stringify(edit).includes(value)),"Sensitive data in an approval update");
  }
});
