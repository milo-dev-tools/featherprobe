// Cover receipt delivery after a DO restart without contacting Telegram.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Auth } from "../src/auth.js";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const config = {id:randomUUID(), origin:"https://panel.invalid", user_id:"4321", token:"4321:fake-token", enabled:true};
  const pending = [], requests = [], alarms = [], answers = [];
  const sql = {exec(query,...args) {
    if (/^\s*(CREATE|ALTER)/.test(query)) return db.exec(query);
    const stmt = db.prepare(query);
    if (/^\s*SELECT|\bRETURNING\b/i.test(query)) return {toArray:() => stmt.all(...args)};
    return {rowsWritten:stmt.run(...args).changes};
  }};
  const hub = {
    sql, env:{}, ctx:{waitUntil:p => pending.push(p)},
    wakeBy:async ms => { alarms.push(ms); },
    getSetting:key => key === "telegram_auth" ? config : {},
    audit:{record() {}},
  };
  const restart = () => hub.auth = new Auth(hub);
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  t.mock.method(globalThis,"fetch",async (url,init) => {
    requests.push({method:url.split("/").at(-1), ...JSON.parse(init.body)});
    return answers.shift() || Response.json({ok:true,result:true});
  });
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  return {auth:restart(),restart,settle,config,db,alarms,requests,answers};
}

test("expired approval retries after restart with just the private message reference",async t => {
  const {auth,restart,settle,config,db,alarms,requests,answers} = fixture(t);
  const challenge = await (await auth.start(config,"login",null,{ip:"192.0.2.234"})).json();
  db.exec("UPDATE auth_requests SET sent=1, message_id=450, expires=0");
  answers.push(Response.json({ok:false,parameters:{retry_after:9}},{status:429}));
  await auth.sweep();
  await settle();
  assert.equal(requests.length,1);
  assert.equal(requests[0].method,"editMessageText");
  assert.equal(requests[0].message_id,450);
  assert.match(requests[0].text,/已过期/);
  assert.equal(alarms.at(-1),Date.now()+9000);
  const stored = db.prepare("SELECT payload FROM auth_feedback").get().payload;
  for (const value of [challenge.ticket,config.token,"192.0.2.234",new URL(challenge.link).searchParams.get("start")])
    assert(!stored.includes(value));
  const next = restart();
  t.mock.timers.tick(8999);
  await next.sweep();
  await settle();
  assert.equal(requests.length,1);
  t.mock.timers.tick(1);
  await next.sweep();
  await settle();
  assert.deepEqual(requests,[requests[0],requests[0]]);
  assert.equal(db.prepare("SELECT count(*) n FROM auth_feedback").get().n,0);
});

test("a new binding never receives queued results and missing originals get one final fallback",async t => {
  const {auth,restart,settle,config,requests,answers} = fixture(t);
  const row = {config_id:config.id,purpose:"login",message_id:890,match_code:"456789"};
  answers.push(Response.json({ok:false},{status:503}));
  auth.feedback.send(row,"approved");
  await settle();
  config.id = randomUUID();
  config.user_id = "6543";
  t.mock.timers.tick(60000);
  const next = restart();
  await next.sweep();
  await settle();
  assert.equal(requests.length,1);
  const missing = () => Response.json({ok:false,description:"Bad Request: message to edit not found"},{status:400});
  answers.push(missing(),missing());
  row.config_id = config.id;
  next.feedback.send(row,"approved");
  await settle();
  next.feedback.send(row,"success");
  await settle();
  assert.deepEqual(requests.slice(1).map(r => r.method),["editMessageText","editMessageText","sendMessage"]);
  assert.equal(requests.at(-1).chat_id,config.user_id);
  assert.match(requests.at(-1).text,/登录成功/);
  assert(!requests.at(-1).reply_markup);
});
