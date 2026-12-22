// Standalone local Wrangler suite. Uses a fresh Hub, fake credentials and a
// loopback-only Telegram Bot API. Never needs a live bot, VPS, or .dev.vars.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mock as testMock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { Hub } from "../src/index.js";
import { authenticator, startLocalWorker } from "./auth-fixture.mjs";

const owner = 4242424242;
const setup = { token: "123456:abcde12345", user_id: String(owner), password: randomUUID() };
const chat = { type: "private", id: owner };
let webhook = {}, worker, base, failDelivery = false;
const messages = [], edits = [], answers = [], sockets = [], notifications = [];
let nextMessageId = 8000;
const mock = createServer(async (req, res) => {
  let raw = "";
  for await (const part of req) raw += part;
  const body = JSON.parse(raw || "{}");
  let result = true;
  switch (req.url) {
    case "/notify": notifications.push(body); break;
    case "/bot" + setup.token + "/getMe": result = { is_bot: true, username: "TestBot" }; break;
    case "/bot" + setup.token + "/getWebhookInfo": result = { url: webhook.url || "" }; break;
    case "/bot" + setup.token + "/setWebhook": webhook = body; break;
    case "/bot" + setup.token + "/deleteWebhook": webhook = {}; break;
    case "/bot" + setup.token + "/sendMessage":
      if (failDelivery) { result = false; break; }
      result = { message_id: ++nextMessageId, chat, text: body.text };
      messages.push({ ...body, message_id:result.message_id });
      break;
    case "/bot" + setup.token + "/editMessageText":
      edits.push(body);
      result = { message_id:body.message_id, chat, text:body.text };
      break;
    case "/bot" + setup.token + "/answerCallbackQuery": answers.push(body); break;
    default: result = false;
  }
  res.writeHead(result ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: !!result, result }));
});

async function boot() {
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  const tg = "http://127.0.0.1:" + mock.address().port;
  worker = await startLocalWorker({
    password: setup.password, vars: { TG_API_BASE: tg, ALERT_TG_API_BASE: tg }, allowedOrigins: [tg],
  });
  base = worker.base;
}

async function api(path, body, cookie = "", expected = 200, method = body ? "POST" : "GET", headers = {}) {
  const r = await fetch(base + "/api/" + path, {
    method, headers: { cookie, origin: base, "content-type": "application/json", ...headers },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(8000),
  });
  const raw = await r.text();
  assert(!raw.includes(setup.token) && !(webhook.secret_token && raw.includes(webhook.secret_token)),
    path + " must not disclose bot credentials");
  const data = r.headers.get("content-type")?.includes("application/json") ? JSON.parse(raw) : {};
  assert.equal(r.status, expected, method + " " + path + " " + (data.error || ""));
  const session = r.headers.get("set-cookie")?.split(";")[0];
  return { ...data, session };
}
const start = (purpose, cookie, server_id, grant_hours) => api("telegram/start", { purpose, server_id, grant_hours }, cookie);
const poll = ({ ticket }, cookie) => api("telegram/status", { ticket }, cookie);
const saveAlerts = (cookie, body, status) => api("settings/alerts", body, cookie, status, "PUT");
const telegramSettings = cookie => api("settings/telegram", undefined, cookie);
const enable = (id, cookie, proof, status, grant_hours) =>
  api("servers/" + id, { terminal_enabled: true, proof, grant_hours }, cookie, status, "PATCH");
const hook = (update, secret = webhook.secret_token, status = 200) =>
  api("telegram/webhook", update, "", status, "POST", { "X-Telegram-Bot-Api-Secret-Token": secret });
const scan = (code, id = owner) =>
  hook({ message: { text: "/start " + code, from: { id }, chat: { ...chat, id } } });
function callback(data, id = owner, target = chat, message_id = messages.at(-1)?.message_id || 1) {
  return { callback_query: { id: randomUUID(), data, from: { id },
    message: { message_id, chat: target } } };
}
const editsFor = msg => edits.filter(edit => edit.message_id === msg.message_id);
async function expectEdit(msg, expected) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const edit = editsFor(msg).at(-1);
    if (edit && expected.test(edit.text)) {
      assert.equal(String(edit.chat_id),setup.user_id);
      assert.deepEqual(edit.reply_markup,{inline_keyboard:[]});
      assert(edit.text.includes(base) && edit.text.includes(msg.match));
      for (const secret of [setup.token,setup.password,msg.ticket,msg.code,webhook.secret_token]) {
        if (secret) assert(!JSON.stringify(edit).includes(secret),"private data in Telegram result");
      }
      return edit;
    }
    await delay(20);
  }
  assert.fail("Missing Telegram update for " + msg.message_id + " matching " + expected);
}
function codeOf(challenge) {
  const link = new URL(challenge.link);
  assert.equal(link.origin + link.pathname, "https://t.me/TestBot");
  const code = link.searchParams.get("start");
  assert.match(code, /^[a-zA-Z0-9_-]{20,64}$/);
  assert(challenge.ticket && !challenge.link.includes(challenge.ticket));
  assert(challenge.expires_at > Date.now());
  return code;
}
function buttons(challenge) {
  const msg = messages.at(-1);
  assert.equal(String(msg.chat_id), setup.user_id);
  assert(challenge.match && msg.text.includes(challenge.match), "match number shown to the owner");
  assert(msg.text.includes(base) && !JSON.stringify(msg).includes(challenge.ticket));
  const keys = msg.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
  assert.equal(keys.length, 2);
  assert(keys.every(k => Buffer.byteLength(k) <= 64));
  msg.match = challenge.match;
  msg.ticket = challenge.ticket;
  msg.code = keys[0].split(":")[1];
  return { ok: keys.find(k => k.startsWith("ok:")), no: keys.find(k => k.startsWith("no:")) };
}
async function approve(purpose, cookie, server_id, grant_hours) {
  const challenge = await start(purpose, cookie, server_id, grant_hours);
  const { ok } = buttons(challenge);
  await hook(callback(ok));
  const msg = messages.at(-1);
  const confirmed = await expectEdit(msg,/等待面板/);
  if (server_id) {
    const hours = (grant_hours ?? 12) + " 小时";
    assert(msg.text.includes(hours) && confirmed.text.includes(hours));
  }
  const approved = await poll(challenge, cookie);
  assert.equal(approved.status, "approved");
  assert(approved.proof && !approved.session);
  assert.equal((await poll(challenge, cookie)).status, "expired");
  assert.equal(editsFor(msg).length,1,"issuing a proof does not execute the operation");
  return approved.proof;
}

async function binding(admin) {
  assert.equal((await api("me")).telegram_enabled, false);
  await api("telegram/start", { purpose: "login" }, "", 403);
  const pending = await api("settings/totp/setup", { password: setup.password }, admin);
  await api("settings/telegram/setup", setup, "", 401);
  await api("settings/telegram/setup", { ...setup, password: "wrong" }, admin, 403);
  assert(!webhook.url);
  webhook = { url: "https://elsewhere.invalid/hook" };
  assert.equal((await api("settings/telegram/setup", setup, admin, 400)).error, "webhook_conflict");
  assert.equal(webhook.url, "https://elsewhere.invalid/hook", "must not replace an unrelated webhook");
  webhook = {};
  const bind = await api("settings/telegram/setup", setup, admin);
  assert.equal((await saveAlerts(admin, { use_login_bot:true }, 400)).error, "login_bot_missing");
  assert.equal(webhook.url, base + "/api/telegram/webhook");
  assert.match(webhook.secret_token, /^[a-zA-Z0-9_-]{20,256}$/);
  const code = codeOf(bind);
  assert.equal((await api("me")).telegram_enabled, false);
  await scan(code, owner + 1);
  assert.equal(messages.length, 0);
  await hook(callback("ok:" + code)); // no /start yet
  assert.equal((await poll(bind, admin)).status, "pending");
  await scan(code);
  await scan(code);
  assert.equal(messages.length, 1, "a repeated /start does not spam the owner");
  const { ok, no } = buttons(bind);
  await hook(callback(ok), "wrong-secret", 403);
  await hook(callback(ok, owner + 1));
  await hook(callback(ok, owner, { id: owner, type: "group" }));
  await hook(callback(ok, owner, { id: owner + 1, type: "private" }));
  const msg = messages.at(-1);
  await hook(callback(ok, owner, chat, msg.message_id + 7));
  assert.equal((await poll(bind, admin)).status, "pending");
  assert.equal(edits.length,0);
  const click = callback(ok);
  await hook(click);
  assert(answers.some(a => a.callback_query_id === click.callback_query.id));
  await expectEdit(msg,/等待面板/);
  await hook(callback(no)); // late updates can't reverse the decision
  assert.equal((await poll(bind)).status, "expired", "binding requires the original session");
  assert.equal(editsFor(msg).length,1);
  assert.equal((await poll(bind, admin)).status, "approved");
  await expectEdit(msg,/绑定成功/);
  await hook(callback(no));
  assert.equal(editsFor(msg).length,2,"a stale rejection cannot overwrite a completed binding");
  assert.equal((await api("me")).telegram_enabled, true);
  assert.equal((await api("settings/telegram", undefined, admin)).enabled, true);
  const oldCode = await authenticator(pending.secret)();
  await api("settings/totp/enable", { code: oldCode }, admin, 400);
  await api("settings/totp/setup", { password: setup.password }, admin, 403);
  console.log("PASS private chat binding, secret, user, pending state and callback replay checks");
}

async function login() {
  await api("telegram/start", { purpose: "login" }, "", 403, "POST", { origin: "https://elsewhere.invalid" });
  const failed = await start("login");
  failDelivery = true;
  await scan(codeOf(failed));
  failDelivery = false;
  assert.equal((await poll(failed)).status, "failed");
  const cancelled = await start("login");
  await api("telegram/cancel", { ticket: cancelled.ticket });
  await scan(codeOf(cancelled));
  assert.equal((await poll(cancelled)).status, "expired");
  const sent = await start("login");
  await scan(codeOf(sent));
  const late = callback(buttons(sent).ok);
  const cancelledMessage = messages.at(-1);
  await api("telegram/cancel", { ticket:sent.ticket });
  await expectEdit(cancelledMessage,/已取消/);
  await hook(late);
  assert.equal((await poll(sent)).status,"expired");
  const denied = await start("login");
  await scan(codeOf(denied));
  const { ok, no } = buttons(denied);
  const deniedMessage = messages.at(-1);
  await hook(callback(no));
  await expectEdit(deniedMessage,/已拒绝/);
  await hook(callback(ok));
  const refusal = await poll(denied);
  assert.equal(refusal.status, "denied");
  assert(!refusal.session);
  const challenge = await start("login");
  const code = codeOf(challenge);
  await scan(code);
  const waiting = await poll(challenge);
  assert.equal(waiting.status, "pending");
  assert(!waiting.session, "scanning alone cannot log in");
  await hook(callback(buttons(challenge).ok));
  const msg = messages.at(-1);
  await expectEdit(msg,/等待面板/);
  const stolen = await poll({ ticket: code });
  assert(!stolen.session && stolen.status === "expired", "deep link cannot redeem the login");
  const results = await Promise.all([poll(challenge), poll(challenge)]);
  assert.deepEqual(results.map(r => r.status).sort(), ["approved", "expired"]);
  assert.equal(results.filter(r => r.session).length, 1);
  const session = results.find(r => r.status === "approved").session;
  assert(session && (await api("me", undefined, session)).logged_in);
  const result = await expectEdit(msg,/登录成功/);
  assert(!result.text.includes(session.split("=")[1]));
  assert.equal(editsFor(msg).length,2,"concurrent polls yield one final result");
  assert.equal(editsFor(deniedMessage).length,1);
  assert.equal(editsFor(cancelledMessage).length,1);
  console.log("PASS original Telegram message updated on cancellation, denial and verified login");
  console.log("PASS delivery failure, cancellation, denial, deep-link separation and atomic browser login");
  return session;
}

async function socket(role, headers) {
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws/" + role, { headers, origin: base });
  sockets.push(ws);
  const inbox = [];
  ws.on("message", (data, binary) => inbox.push(binary ? { type: "binary" } : JSON.parse(data)));
  await once(ws, "open");
  const send = (type, fields) => ws.send(JSON.stringify({ type, ...fields }));
  const take = async type => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const i = inbox.findIndex(m => m.type === type);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await delay(15);
    }
    throw Error("Timeout waiting for " + role + " " + type + ". Got " + inbox.map(m => m.type));
  };
  return { ws, inbox, send, take };
}

async function terminals(node, admin, qrLogin) {
  const other = await api("servers", { name: "Other" }, admin, 201);
  const { id, token } = node;
  const agent = await socket("agent", { authorization: "Bearer " + token, "x-server-id": id });
  const browser = await socket("browser", { cookie: admin });
  const second = await socket("browser", { cookie: qrLogin });
  await enable(id, admin, undefined, 403);
  const count = messages.length;
  for (const grant_hours of ["24",null,false,0,13,48]) {
    const denied = await api("telegram/start",{purpose:"enable",server_id:id,grant_hours},admin,400);
    assert.equal(denied.error,"invalid_grant_hours");
  }
  assert.equal(messages.length,count);
  const proof = await approve("enable", admin, id);
  const msg = messages.at(-1);
  assert(msg.text.includes(id), "bot approval identifies the exact server");
  await enable(other.id, admin, proof, 403);
  await enable(id, qrLogin, proof, 403);
  await enable(id, admin, proof, 403, 24); // Can't upgrade 12 hours with the same approval.
  await enable(id, admin, proof, 400, "12");
  assert.equal(editsFor(msg).length,1);
  const result = await enable(id, admin, proof, 200);
  assert.equal(result.server.terminal_enabled, true);
  assert(Math.abs(result.grant_expires_at - Date.now() - 12 * 3_600_000) < 10_000);
  await enable(id, admin, proof, 403);
  const enabled = await expectEdit(msg,/终端权限已开启/);
  assert.match(enabled.text,/12 小时/);
  assert.match(enabled.text,/授权截止.* UTC/);
  assert(enabled.text.includes(id) && !enabled.text.includes(proof));
  const sid = "telegram-test-1";
  const shell = { server_id: id, session_id: sid };
  browser.send("term_open", shell);
  assert.equal((await agent.take("term_open")).session_id, sid);
  second.send("term_open", { ...shell, session_id: "telegram-test-2" });
  assert.equal((await second.take("error")).message, "terminal_auth_required");
  second.send("term_attach", shell);
  assert.equal((await second.take("error")).message, "terminal_auth_required");
  second.ws.send(Buffer.concat([Buffer.from([1, 0, sid.length]), Buffer.from(sid + "x")]));
  second.send("term_resize", { ...shell, cols: 88, rows: 44 });
  second.send("term_close", shell);
  // Synchronize with both message queues before asserting no unsolicited I/O.
  for (const peer of [second, agent]) {
    peer.send("ping", { ts: 123 });
    await peer.take("pong");
  }
  assert.deepEqual(agent.inbox.map(m => m.type), []);
  const terminal = await approve("terminal", qrLogin, id,24);
  const terminalMsg = messages.at(-1);
  await enable(id, qrLogin, terminal, 403,24); // same session/node/duration, wrong purpose
  await api("terminal/authorize", { server_id:id, proof:terminal }, qrLogin,403);
  const credentials = {server_id:id, proof:terminal, grant_hours:24};
  const grant = await api("terminal/authorize", credentials, qrLogin);
  assert(Math.abs(grant.grant_expires_at - Date.now() - 24 * 3_600_000) < 10_000);
  await api("terminal/authorize", credentials, qrLogin,403);
  const probe = await api("terminal/authorize", {server_id:id}, qrLogin);
  assert.equal(probe.grant_expires_at,grant.grant_expires_at);
  const authorized = await expectEdit(terminalMsg,/授权成功/);
  assert.match(authorized.text,/24 小时/);
  assert.match(authorized.text,/授权截止.* UTC/);
  assert(authorized.text.includes(id) && !authorized.text.includes(terminal));
  assert.equal(editsFor(msg).length,2,"replayed proof cannot change a previous result");
  second.send("term_attach", shell);
  assert.equal((await agent.take("term_attach")).session_id, sid);
  await api("servers/" + id, { terminal_enabled: false }, qrLogin, 200, "PATCH");
  await agent.take("term_close_all");
  const closed = once(second.ws, "close", { signal: AbortSignal.timeout(3000) });
  await api("logout", {}, qrLogin);
  await closed;
  assert.equal((await api("me", undefined, qrLogin)).logged_in, false);
  assert.equal((await api("me", undefined, admin)).logged_in, true);
  console.log("PASS server/session-bound approvals, WS open, attach and unauthorized terminal I/O");
}

async function disable(admin) {
  const pending = await start("login");
  await scan(codeOf(pending));
  await hook(callback(buttons(pending).ok));
  const waitingLogin = messages.at(-1);
  await expectEdit(waitingLogin,/等待面板/);
  const password = setup.password;
  await api("settings/telegram/disable", { password }, admin, 403);
  const proof = await approve("disable", admin);
  const disabling = messages.at(-1);
  await api("settings/telegram/disable", { password, proof }, admin);
  await expectEdit(disabling,/已关闭 Telegram 验证/);
  await expectEdit(waitingLogin,/已取消/);
  assert(!webhook.url);
  assert.equal((await api("me")).telegram_enabled, false);
  const result = await poll(pending);
  assert(!result.session && result.status === "expired");
  console.log("PASS verified disable and invalidation of outstanding approvals");
}

const group = "-1000123456789";
async function loginBotForAlerts(admin) {
  const test = (channel, status) => api("settings/alerts/test", { channel }, admin, status);
  assert.equal((await telegramSettings(admin)).shared_bot, false);
  assert.equal((await test("telegram", 400)).error, "alert_channel_unavailable");
  const reuse = { use_login_bot:true, tg_enabled:true, tg_chat_id:group };
  assert.equal((await saveAlerts(admin, { ...reuse, tg_bot_token:setup.token }, 400)).error, "ambiguous_bot_token");
  assert.equal((await saveAlerts(admin, { ...reuse, tg_bot_token_clear:true }, 400)).error, "ambiguous_bot_token");
  const saved = await saveAlerts(admin, { ...reuse,
    webhook_enabled:true, webhook_url:"http://127.0.0.1:" + mock.address().port + "/notify" });
  assert(saved.tg_bot_token_set && saved.tg_chat_id === group);
  assert.equal((await telegramSettings(admin)).shared_bot, true);
  const before = messages.length;
  assert.equal((await test("invalid", 400)).error, "invalid_alert_channel");
  assert.deepEqual((await test("telegram")).results, { telegram:"ok" });
  assert.equal(messages.at(-1).chat_id, group);
  assert.equal(notifications.length, 0);
  assert.deepEqual((await test("webhook")).results, { webhook:"ok" });
  assert.equal(messages.length, before + 1);
  assert.equal(notifications.length, 1);
  assert.deepEqual((await test()).results, { telegram:"ok", webhook:"ok" });
  assert.equal(notifications.length, 2);
  assert(!JSON.stringify(notifications).includes(setup.token));
  await saveAlerts(admin, { tg_bot_token:"333333:otherAlertToken" });
  assert.equal((await telegramSettings(admin)).shared_bot, false);
  await saveAlerts(admin, { tg_bot_token_clear:true });
  assert.equal((await telegramSettings(admin)).enabled, true);
  const challenge = await start("login");
  await scan(codeOf(challenge));
  await hook(callback(buttons(challenge).no));
  assert.equal((await poll(challenge)).status, "denied");
  await saveAlerts(admin, reuse);
  console.log("PASS login bot reuse, selective test routing and isolated alert credential changes");
}

async function alertBotForLogin() {
  const { session } = await api("login", { password:setup.password });
  // Disabling the previous login binding must preserve existing alerts.
  const test = await api("settings/alerts/test", { channel:"telegram" }, session);
  assert.equal(test.results.telegram, "ok");
  assert.equal(messages.at(-1).chat_id, group);
  const bind = (extra, status) => api("settings/telegram/setup", {
    use_alert_bot:true, password:setup.password, user_id:setup.user_id, ...extra,
  }, session, status);
  await saveAlerts(session, { tg_bot_token_clear:true });
  assert.equal((await bind({}, 400)).error, "alert_bot_missing");
  await saveAlerts(session, { tg_bot_token:setup.token });
  assert.equal((await bind({ token:setup.token }, 400)).error, "ambiguous_bot_token");
  assert.equal((await bind({ user_id:group }, 400)).error, "invalid_user_id");
  assert.equal((await bind({ password:"incorrect" }, 403)).error, "invalid_password");
  const enroll = await api("settings/totp/setup", { password:setup.password }, session);
  const next = authenticator(enroll.secret);
  await api("settings/totp/enable", { code:await next() }, session);
  assert.equal((await bind({}, 403)).error, "totp_required");
  const challenge = await bind({ totp:await next() });
  assert.equal((await telegramSettings(session)).shared_bot, false);
  await scan(codeOf(challenge));
  await hook(callback(buttons(challenge).ok));
  assert.equal((await poll(challenge, session)).status, "approved");
  assert.equal((await telegramSettings(session)).shared_bot, true);
  console.log("PASS alert bot reuse after login disable, independent private binding and TOTP enforcement");
}

// Check exact time boundaries in a separate in-memory Hub, before starting
// Wrangler. Only this test's clock moves, and no scheduled cleanup is needed.
async function expiry() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(query, ...args) {
    if (/^\s*CREATE/.test(query)) return db.exec(query);
    const stmt = db.prepare(query);
    if (!/^\s*SELECT/.test(query) && !/\bRETURNING\b/i.test(query)) return { rowsWritten: stmt.run(...args).changes };
    const rows = stmt.all(...args);
    return { toArray: () => rows };
  }};
  let elapsed = 0;
  const began = Date.now();
  const clock = testMock.method(Date, "now", () => began + elapsed);
  try {
    const hub = new Hub({ storage: { sql }, getWebSockets: () => [] }, { SESSION_SECRET: randomUUID() });
    const origin = "https://panel.invalid";
    hub.setSetting("telegram_auth", { id: randomUUID(), username: "TestBot", enabled: true, origin });
    const post = (action, body) => hub.fetch(new Request(origin + "/api/telegram/" + action, {
      method: "POST", body: JSON.stringify(body), headers: { origin, "content-type": "application/json" },
    }));
    const { ticket, expires_at } = await (await post("start", { purpose: "login" })).json();
    assert.equal(expires_at, began + 120_000);
    const hour = 3_600_000;
    const session = { id:randomUUID(), expires:began + 48 * hour };
    const short = { id:randomUUID(), expires:began + hour };
    for (const s of [session,short]) db.prepare("INSERT INTO auth_sessions(id,expires) VALUES (?,?)").run(s.id,s.expires);
    const secret = "JBSWY3DPEHPK3PXP";
    hub.setSetting("totp", { enabled: true, secret });
    db.exec(`INSERT INTO servers (id, name, token_hash, terminal_enabled, created_at) VALUES ('A','A','',1,0);
      INSERT INTO term_sessions(session_id,server_id,created_at,last_active) VALUES ('existing-1','A',0,0);`);
    // A pre-upgrade 10-minute approval never authorized 12 or 24 hours.
    db.prepare(`INSERT INTO auth_requests
      (code,ticket,purpose,session,server,server_name,config_id,match_code,expires,status)
      VALUES ('legacy','legacy-proof','terminal',?,'A','A',?,'123456',?,'issued')`)
      .run(session.id,hub.auth.bot.id,began+30_000);
    for (const grant_hours of [undefined,12,24]) {
      const denied = await hub.auth.authorize(session,"A","terminal",{proof:"legacy-proof",grant_hours});
      assert.equal((await denied.json()).error,"invalid_proof");
      assert(!hub.auth.granted(session.id,"A"));
    }
    const next = authenticator(secret);
    const totp = await next();
    for (const grant_hours of ["12",null,false,-1,0,8,12.5,25]) {
      const denied = await hub.auth.authorize(session,"A","terminal",{totp,grant_hours});
      assert.equal(denied.status,400);
      assert(!hub.auth.granted(session.id,"A"));
    }
    assert.equal(await hub.auth.authorize(session, "A", "terminal", { totp }), null);
    assert.equal(hub.auth.grant(session.id,"A").expires,began + 12 * hour);
    assert.equal((await hub.auth.authorize(session,"A","terminal",{totp,grant_hours:24})).status,403);

    elapsed = 119_999;
    assert.equal((await (await post("status", { ticket })).json()).status, "pending");
    // Even approval before expiry does not extend the browser's redemption window.
    db.prepare("UPDATE auth_requests SET sent=1, status='approved' WHERE ticket=?").run(ticket);
    elapsed = 120_000;
    const expired = await post("status", { ticket });
    assert.equal((await expired.json()).status, "expired");
    assert(!expired.headers.has("set-cookie"));

    // Existing grants are not rewritten on upgrade or extended by reconnects.
    db.prepare("INSERT INTO auth_grants VALUES (?,?,?)").run(short.id,"A",began + 600_000);
    assert.equal(await hub.auth.authorize(short,"A","terminal",{grant_hours:24}),null);
    assert.equal(hub.auth.grant(short.id,"A").expires,began + 600_000);
    elapsed = 600_000;
    assert(!hub.auth.granted(short.id,"A"));
    assert.equal(await hub.auth.authorize(short,"A","terminal",{totp:await next(),grant_hours:24}),null);
    assert.equal(hub.auth.grant(short.id,"A").expires,short.expires);
    elapsed = hour;
    assert(!hub.auth.granted(short.id,"A"));
    elapsed = 12 * hour - 1;
    assert.equal(await hub.auth.authorize(session,"A","terminal",{}),null);
    assert.equal(hub.auth.grant(session.id,"A").expires,began + 12 * hour);
    elapsed = 12 * hour;
    const errors = [];
    const browser = {
      deserializeAttachment: () => ({ role: "browser", session: session.id, expires:session.expires, term_sessions: [] }),
      send: frame => errors.push(JSON.parse(frame).message),
    };
    for (const [type, session_id] of [["term_open", "new-shell"], ["term_attach", "existing-1"]]) {
      await hub.webSocketMessage(browser, JSON.stringify({ type, server_id: "A", session_id }));
    }
    assert.deepEqual(errors, ["terminal_auth_required", "terminal_auth_required"]);
    assert.equal(await hub.auth.authorize(session,"A","terminal",{totp:await next(),grant_hours:24}),null);
    elapsed = 36 * hour - 1;
    assert(hub.auth.granted(session.id,"A"));
    elapsed = 36 * hour;
    assert(!hub.auth.granted(session.id,"A"));
    console.log("PASS 120s login expiry, 12/24h non-sliding grants, session cap and WS authorization");
  } finally {
    clock.mock.restore();
    db.close();
  }
}

await expiry();
try {
  await boot();
  const { session } = await api("login", { password: setup.password });
  assert(session);
  const node = await api("servers", { name: "Telegram test" }, session, 201);
  await enable(node.id, session, undefined, 403); // no factors configured
  await binding(session);
  const qrLogin = await login();
  await terminals(node, session, qrLogin);
  await loginBotForAlerts(session);
  await disable(session);
  await alertBotForLogin();
} finally {
  for (const ws of sockets) ws.terminate();
  mock.close();
  await worker?.close();
}
