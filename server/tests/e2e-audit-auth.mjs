// No live bot, deployment or VPS. Run with node tests/e2e-audit-auth.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Auth } from "../src/auth.js";
import { authenticator, startLocalWorker } from "./auth-fixture.mjs";

// Exercise an existing database, a cold start and a dropped browser without
// waiting for a real two-minute QR challenge to expire.
async function expiry() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE auth_sessions(id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    INSERT INTO auth_sessions VALUES ('old-session',9999999999999);
    CREATE TABLE auth_requests (
      code TEXT PRIMARY KEY, ticket TEXT UNIQUE, purpose TEXT, session TEXT,
      server TEXT, server_name TEXT, config_id TEXT, match_code TEXT, expires INTEGER,
      sent INTEGER DEFAULT 0, status TEXT DEFAULT 'pending');`);
  const audit = [], source = { actor:"anonymous", device:"Safari / iOS", ip:"192.0.2.42", method:"telegram" };
  const tg = { id:randomUUID(), origin:"https://example.invalid", username:"TestBot", enabled:true };
  const hub = {
    ctx:{ getWebSockets: () => [] }, env:{ SESSION_SECRET:randomUUID() },
    getSetting: key => key === "telegram_auth" ? tg : {},
    audit: { context: () => source, record: (...args) => audit.push(args) },
    sql: { exec(query, ...args) {
      if (/^\s*(CREATE|ALTER)/.test(query)) return db.exec(query);
      const statement = db.prepare(query);
      if (/^\s*SELECT/.test(query)) return { toArray: () => statement.all(...args) };
      return { rowsWritten:statement.run(...args).changes };
    } },
  };
  try {
    await new Auth(hub).start(tg, "login", null, source);
    db.exec("UPDATE auth_requests SET expires=0");
    const auth = new Auth(hub);
    assert(auth.active("old-session"));
    await auth.sweep();
    await auth.sweep();
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].slice(0,4), [source,"login","login","expired"]);
    assert.equal(db.prepare("SELECT count(*) n FROM auth_requests").get().n,0);
    console.log("PASS legacy migration, cold start and exactly-once QR expiry");

    // Exercise old Worker SQL after the migration, including a changed expiry
    // that must invalidate stale attribution but leave the authority intact.
    db.prepare("INSERT INTO auth_sessions VALUES (?,?)").run("legacy",Date.now() + 60_000);
    const url = new URL(tg.origin);
    const response = await auth.issue(url, {ok:true}, source);
    const request = new Request(url, {headers:{ cookie:response.headers.get("set-cookie").split(";")[0] }});
    const initial = await auth.session(request);
    assert(initial.trace && initial.method === "telegram");
    db.prepare("UPDATE auth_sessions SET expires=expires-1 WHERE id=?").run(initial.id);
    const legacy = await auth.session(request);
    assert(legacy.trace && legacy.trace !== initial.trace && !legacy.method);
    assert.equal((await auth.session(request)).trace,legacy.trace);
    const grant = db.prepare("INSERT OR REPLACE INTO auth_grants VALUES (?,?,?)");
    const meta = db.prepare("INSERT OR REPLACE INTO auth_grant_audit VALUES (?,?,?,?)");
    const paired = (id, expires) => {
      grant.run(legacy.id,id,expires);
      meta.run(legacy.id,id,expires,"telegram");
    };
    const until = Date.now() + 60_000;
    paired("node",until);
    assert.equal(auth.grant(legacy.id,"node").verification,"telegram");
    grant.run(legacy.id,"node",until+1);
    assert(auth.granted(legacy.id,"node"));
    assert.equal(auth.grant(legacy.id,"node").verification,null);
    db.prepare("DELETE FROM auth_grants WHERE server=?").run("node");
    assert(!auth.granted(legacy.id,"node"),"orphan metadata cannot grant access");
    const emptyGrants = () => {
      assert.equal(db.prepare("SELECT count(*) n FROM auth_grants").get().n,0);
      assert.equal(db.prepare("SELECT count(*) n FROM auth_grant_audit").get().n,0);
    };
    auth.revokeServer("node");
    emptyGrants();
    paired("node",until);
    auth.resetTerminalAccess();
    emptyGrants();
    paired("node",0);
    db.exec(`INSERT INTO auth_sessions VALUES ('expired',0);
      INSERT INTO auth_session_audit VALUES ('expired',0,'expired-trace','password');`);
    await auth.sweep();
    emptyGrants();
    assert.equal(db.prepare("SELECT count(*) n FROM auth_session_audit WHERE id='expired'").get().n,0);
    paired("node",until);
    auth.logout(legacy,url,request);
    emptyGrants();
    assert(!auth.active(legacy.id));
    assert.equal(db.prepare("SELECT count(*) n FROM auth_session_audit").get().n,0);
    console.log("PASS rollback-safe authority tables, expiry-bound metadata and grant cleanup");
  } finally { db.close(); }
}

const password = randomUUID(), token = "123456:fakeTestBot", owner = 4242424242;
let worker, secret, approval, failDelivery;
let sequence = 101;
const edits = [];
const bot = createServer(async (request, res) => {
  let raw = "";
  for await (const part of request) raw += part;
  const body = JSON.parse(raw);
  let result = true;
  switch (request.url) {
    case "/bot" + token + "/getMe": result = { is_bot:true, username:"TestBot" }; break;
    case "/bot" + token + "/getWebhookInfo": result = { url:"" }; break;
    case "/bot" + token + "/setWebhook": secret = body.secret_token; break;
    case "/bot" + token + "/sendMessage":
      approval = {...body, message_id:sequence++};
      result = failDelivery ? false : {message_id:approval.message_id, chat};
      break;
    case "/bot" + token + "/editMessageText": edits.push(body); break;
    case "/bot" + token + "/answerCallbackQuery": break;
    default: result = false;
  }
  res.writeHead(result ? 200 : 400, {"content-type":"application/json"});
  res.end(JSON.stringify({ok:!!result,result}));
});

const browser = {"user-agent":"Mozilla/5.0 (Linux) Chrome/142.0 never-store-raw-ua"};
const privateValues = [password,token,"never-store-raw-ua"];
async function api(path, body, cookie = "", status = 200, custom = {}, method = body ? "POST" : "GET") {
  const res = await fetch(worker.base + "/api/" + path, {
    method, body:JSON.stringify(body), redirect:"error", signal:AbortSignal.timeout(8000),
    headers:{cookie, origin:worker.base, "content-type":"application/json", ...custom},
  });
  assert.equal(res.status,status,method + " " + path + " returned " + res.status);
  const session = res.headers.get("set-cookie")?.split(";")[0];
  const data = res.headers.get("content-type")?.includes("application/json") ? await res.json() : {};
  if (path.startsWith("audit?")) {
    for (const item of privateValues) assert(item && !JSON.stringify(data).includes(item), "sensitive field in audit");
  }
  if (session?.length > 12) privateValues.push(session.split("=")[1]);
  for (const k of ["ticket","proof","secret","link"]) if (data[k]) privateValues.push(data[k]);
  return { ...data,session };
}
const poll = (c,cookie) => api("telegram/status",{ticket:c.ticket},cookie);
const user = { id:owner }, chat = { id:owner, type:"private" };
const hook = body => api("telegram/webhook",body,"",200,{"x-telegram-bot-api-secret-token":secret});
const start = () => api("telegram/start",{purpose:"login"},"",200,browser);
const scan = c => hook({ message:{from:user,chat,text:"/start " + new URL(c.link).searchParams.get("start")} });
const decide = (ok = true) => {
  const data = approval.reply_markup.inline_keyboard[0][ok ? 0 : 1].callback_data;
  privateValues.push(data.slice(3));
  return hook({callback_query:{id:randomUUID(),from:user,message:{chat,message_id:approval.message_id},data}});
};

async function run() {
  bot.listen(0,"127.0.0.1");
  await once(bot,"listening");
  const loopback = "http://127.0.0.1:" + bot.address().port;
  worker = await startLocalWorker({password,vars:{TG_API_BASE:loopback},allowedOrigins:[loopback]});
  const admin = (await api("login",{password},"",200,browser)).session;
  const events = async (category,action) => (await api("audit?limit=100&category=" + category +
    "&action=" + action, undefined,admin)).events;
  const logins = () => events("login","login");
  const [first] = await logins();
  assert.equal(first.method,"password");
  assert.match(first.trace,/^[0-9a-f-]{36}$/);
  assert.equal(first.device,"Chrome / Linux");

  const bind = await api("settings/telegram/setup",{password,token,user_id:String(owner)},admin);
  privateValues.push(secret);
  await scan(bind);
  await decide();
  assert.equal((await events("operation","telegram.bind")).length,0);
  assert.equal((await poll(bind,admin)).status,"approved");
  assert.equal((await events("operation","telegram.bind"))[0].trace,first.trace);

  const rejected = await start();
  await scan(rejected);
  await decide(false);
  await decide(false);
  assert.equal((await poll(rejected)).status,"denied");
  assert.equal((await poll(rejected)).status,"expired");
  const cancel = await start();
  await api("telegram/cancel",{ticket:cancel.ticket});
  const failure = await start();
  failDelivery = true;
  await scan(failure);
  failDelivery = false;
  assert.equal((await poll(failure)).status,"failed");
  const qr = await start();
  await scan(qr);
  assert.equal((await poll(qr)).status,"pending");
  await decide();
  assert.deepEqual((await logins()).map(row => row.status),["failed","cancelled","denied","success"]);
  const redeem = () => api("telegram/status",{ticket:qr.ticket},"",200,{"user-agent":"iPhone Safari/15.0"});
  const pair = await Promise.all([redeem(),redeem()]);
  const sessions = pair.map(r => r.session).filter(Boolean);
  assert.equal(sessions.length,1);
  const rows = await logins(), tg = rows[0];
  assert.equal(rows.length,5);
  assert.equal(tg.method,"telegram");
  assert.equal(tg.status,"success");
  assert.notEqual(tg.trace,first.trace);
  assert.equal(tg.device,"Safari / iOS");
  assert.equal(tg.detail.source_changed,true);
  assert.equal(tg.count,1);
  assert(rows.slice(1).every(r => r.device === first.device && r.count === 1));
  const stable = await start();
  await scan(stable);
  await decide();
  await api("telegram/status",{ticket:stable.ticket},"",200,browser);
  const sameDevice = (await logins())[0];
  assert.equal(sameDevice.device,first.device);
  assert(!sameDevice.detail.source_changed);
  console.log("PASS browser attribution, denied and cancelled QR, delivery failure, approval replay and session issuance");

  const prompt = (purpose,fields = {},status) => api("telegram/start",{purpose,...fields},admin,status);
  const proof = async (purpose,fields) => {
    const c = await prompt(purpose,fields);
    await decide();
    return (await poll(c,admin)).proof;
  };
  const reveal = (id,body,cookie = admin,status = 403) => api("audit/" + id + "/reveal",body,cookie,status);
  await prompt("audit",{audit_id:String(first.id)},400);
  await prompt("audit",{audit_id:123456},404);
  const audited = {proof:await proof("audit",{audit_id:first.id})};
  assert(approval.text.includes("#" + first.id) && approval.text.includes("完整 IP"));
  await reveal(first.id,audited,sessions[0]);
  await reveal(tg.id,audited);
  const node = await api("servers",{name:"Test"},admin,201);
  const enable = (credential,status) => api("servers/" + node.id,{terminal_enabled:true,proof:credential},admin,status,{},"PATCH");
  await enable(audited.proof,403);
  const ip = (await reveal(first.id,audited,admin,200)).ip;
  assert(ip && ip !== first.ip);
  const revealed = () => edits.find(e => e.message_id === approval.message_id && e.text.includes("已向面板返回"));
  for (let i = 0; i < 100 && !revealed(); i++) await delay(20);
  assert(revealed()?.text.includes("#" + first.id));
  // Both client and Worker run on the same loopback IP. Only the fixed
  // panel link may contain it. Keep checking all remaining message fields.
  const displayed = edits.map(e => ({...e,text:e.text.replace("面板  " + worker.base, "")}));
  assert(!JSON.stringify(displayed).includes(ip), "the full IP must stay in the panel");
  for (const item of privateValues) assert(!JSON.stringify(edits).includes(item), "sensitive field in Telegram result");
  await reveal(first.id,audited);
  const term = await proof("enable",{server_id:node.id});
  await reveal(first.id,{proof:term});
  await enable(term,200);
  await api("terminal/authorize",{server_id:node.id},admin);
  await reveal(first.id,{});
  const grants = await events("terminal","terminal.authorize");
  assert.equal(grants.filter(e => e.status === "success").length,1);
  assert.equal(grants[0].detail.verification,"telegram");
  assert.equal(grants[0].detail.grant_hours,12);
  assert(grants[0].detail.grant_expires_at > Date.now());
  const denial = await prompt("audit",{audit_id:tg.id});
  await decide(false);
  assert.equal((await poll(denial,admin)).status,"denied");
  assert.equal((await events("operation","audit.reveal")).filter(e =>
    e.detail.reason === "telegram_denied" && e.detail.audit_id === tg.id).length,1);
  console.log("PASS one-use approval bound to the audit ID, session and purpose, independent terminal access");

  const enrollment = await api("settings/totp/setup",{password,proof:await proof("totp")},admin);
  const next = authenticator(enrollment.secret);
  const activation = await next();
  await api("settings/totp/enable",{code:activation},admin);
  assert.equal((await events("operation","totp.enable"))[0].status,"success");
  await reveal(first.id,{totp:activation});
  const code = await next();
  await reveal(first.id,{totp:code},admin,200);
  await reveal(first.id,{totp:code});
  const before = (await logins()).length;
  assert.equal((await api("login",{password},"",401)).totp_required,true);
  assert.equal((await logins()).length,before);
  await api("login",{password,totp:code},"",401);
  assert.equal((await logins())[0].detail.reason,"invalid_totp");
  const authenticated = await api("login",{password,totp:await next()});
  const last = (await logins())[0];
  assert.equal(last.method,"totp");
  await api("logout",{},authenticated.session);
  assert.equal((await events("login","logout"))[0].trace,last.trace);
  console.log("PASS TOTP setup, one-time IP confirmation, no bogus login failure while entering TOTP, correlated logout");

  const attempts = new Map([[401,0],[429,0]]);
  for (let i = 0; i < 18; i++) {
    const response = await fetch(worker.base + "/api/login", {
      method:"POST", headers:{ ...browser, origin:worker.base, "content-type":"application/json" },
      body:JSON.stringify({password:"wrong"}), redirect:"error", signal:AbortSignal.timeout(8000),
    });
    assert(attempts.has(response.status));
    attempts.set(response.status,attempts.get(response.status) + 1);
    await response.text();
  }
  for (const [http, reason] of [[401,"invalid_password"],[429,"rate_limited"]]) {
    const rows = (await logins()).filter(r => r.detail.reason === reason);
    assert.equal(rows.length,1);
    assert.equal(rows[0].count,attempts.get(http));
    assert(rows[0].count >= 2 && rows[0].last_ts >= rows[0].ts);
  }
  console.log("PASS repeated password failures and throttled attempts aggregated separately");
}
await expiry();
try { await run(); }
finally { bot.close(); await worker?.close(); }
