// node --test tests/audit.mjs. No real credentials, bots, nodes or Cloudflare API.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Audit, edgeAuditSource } from "../src/audit.js";
import { Hub } from "../src/index.js";
import { testTarget } from "./auth-fixture.mjs";

const day = 86_400_000;
const panel = "https://panel.example.invalid";
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let writes = 0;
  const sql = {exec(query,...args) {
    if (/^\s*CREATE/.test(query)) return db.exec(query);
    const stmt = db.prepare(query);
    if (!/^\s*SELECT/.test(query)) writes++;
    if (/^\s*SELECT|\bRETURNING\b/i.test(query)) {
      const rows = stmt.all(...args);
      return {toArray:()=>rows};
    }
    return {rowsWritten:stmt.run(...args).changes};
  }};
  const deadlines = [];
  const hub = {sql, ctx:{waitUntil(){}}, wakeBy:ms => deadlines.push(ms)};
  return {db, audit:new Audit(hub),hub,deadlines,writes:()=>writes};
}

test("trusted request metadata, no raw UA, IP search oracle or credentials", async t => {
  const {audit,db} = fixture(t);
  const context = (ip,ua,region) => {
    const request = new Request(panel,{headers:{"CF-Connecting-IP":ip,"User-Agent":ua,"x-np-audit":"forged"}});
    request.cf = { country:"US",region };
    const forwarded = new Request(panel,{headers:{"x-np-audit":edgeAuditSource(request)}});
    return audit.context(forwarded,{method:"password",trace:randomUUID()});
  };
  const first = context("192.0.2.135","Mozilla/5.0 Chrome/125.0 Linux secret-raw-agent","California");
  assert.equal(first.device,"Chrome / Linux");
  const id = audit.record(first,"login","login","success",{
    detail:{password:"sensitive",ticket:"sensitive",code:"sensitive",url:"sensitive",from:{nested:"sensitive"}},
    ref:"np_sensitive_not_an_audit_reference",
  });
  const second = context("2001:db8::cafe","Mozilla/5.0 (Macintosh) Safari/605","New York");
  const changed = audit.record(second,"login","login","success");
  const familiar = audit.record(second,"login","login","success");
  assert.deepEqual(audit.loginSignals(changed),{new_device:true,new_region:true,source_changed:false});
  assert.deepEqual(audit.loginSignals(familiar),{new_device:false,new_region:false,source_changed:false});
  const other = audit.record(second,"operation","login.alert","success",{detail:{new_device:true,source_changed:true}});
  assert.deepEqual(audit.loginSignals(other),{new_device:false,new_region:false,source_changed:false});
  const read = async (q = "") => (await audit.list(new URL("/api/audit?category=login&q=" + encodeURIComponent(q),panel)).json()).events;
  const rows = await read();
  assert.equal(rows.length,3);
  assert.equal(rows[2].ip,"192.0.*.*");
  assert.equal(rows[2].ref,"");
  assert.deepEqual(rows[1].detail,{new_device:true,new_region:true});
  assert.deepEqual(rows[0].detail,{});
  assert.equal((await read("2001:db8::cafe")).length,0);
  assert.equal((await read("192.0.2.135")).length,0);
  assert.equal((await read("192.0.*.*"))[0].id,id);
  assert.equal((await read("Safari")).length,2);
  assert.equal((await read(first.trace))[0].id,id);
  assert.equal((await read("%%")).length,0);
  assert.doesNotMatch(JSON.stringify(rows),/cafe|sensitive|secret-raw-agent|192\.0\.2\.135/);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM audit_logs").all()),/sensitive|secret-raw-agent/);
});

test("429 bursts are batched; cold start retention is bounded, filtered immediately and scheduled", async t => {
  t.mock.timers.enable({apis:["Date"],now:Date.parse("2026-12-01T10:00:00Z")});
  const {db,audit,hub,deadlines,writes} = fixture(t);
  const ctx = {actor:"anonymous",ip:"203.0.113.83",method:"password"};
  for (let n=0;n<500;n++) {
    audit.record(ctx,"login","login","limited",{detail:{reason:"rate_limited"}});
    t.mock.timers.tick(2);
  }
  assert.equal(writes(),1);
  assert.equal(deadlines.length,2);
  assert.equal(deadlines[0] > deadlines[1],true);
  audit.sweep();
  const row = db.prepare("SELECT * FROM audit_logs").get();
  assert.equal(row.count,500);
  assert.equal(row.last_ts-row.ts,998);
  for (let n=0;n<500;n++) audit.record({actor:"admin"},"operation","alerts.update","success");
  t.mock.timers.tick(30*day+1);
  const next = new Audit(hub);
  const kept = next.record(ctx,"login","login","failed");
  assert(!next.exists(row.id));
  assert(next.exists(kept));
  const result = await next.list(new URL("/api/audit?category=operation",panel)).json();
  assert.deepEqual(result.events,[]);
  assert.deepEqual(result.actions,[]);
  assert(next.sweep() <= Date.now()+1000);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_logs").get().n,2);
  assert(next.sweep() >= Date.now()+30*day);
  assert.equal(db.prepare("SELECT id FROM audit_logs").get().id,kept);
  assert(next.follow(row.id,"failed") === undefined);
});

test("overlapping retention, challenge and offline alarms preserve the earliest deadline", async () => {
  let deadline = null;
  const hub = { ctx:{storage:{
    async getAlarm() { return deadline; },
    async setAlarm(value) { deadline = value; },
  } } };
  await Promise.all([2000,4000,3000].map(time => Hub.prototype.wakeBy.call(hub,time)));
  assert.equal(deadline,2000);
});

test("authenticated filters, stable cursors, deleted server names and allowlisted alert changes", async t => {
  const {base,password,close} = await testTarget();
  t.after(close);
  let cookie = "";
  async function api(path,method="GET",body,status=200) {
    const res = await fetch(base + "/api/" + path,{
      method,headers:{origin:base,cookie,"content-type":"application/json","x-np-audit":"forged-identity"},
      body:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(10_000),
    });
    assert.equal(res.status,status,path);
    if (path==="login") cookie = res.headers.get("set-cookie").split(";")[0];
    assert.equal(res.headers.get("cache-control"),"no-store");
    return res.json();
  }
  await api("audit","GET",undefined,401);
  await api("audit/export.csv","GET",undefined,401);
  await api("audit/1/reveal","POST",{},401);
  await api("login","POST",{password});
  const login = (await api("audit")).events[0];
  const server = await api("servers","POST",{name:"Test-before",group:"Group-A"},201);
  await api("servers/"+server.id,"PATCH",{name:"Test-after",group:"Group-B",report_interval:2});
  await api("settings/alerts","PUT",{
    tg_bot_token:"secret-token",tg_chat_id:"secret-chat",webhook_url:"https://private.invalid/secret-url",threshold:90,
  });
  const path = "audit?category=operation";
  const first = await api(path+"&limit=2");
  assert.equal(first.events.length,2);
  assert.equal(first.next, first.events.at(-1).id);
  await api("servers/"+server.id,"DELETE");
  const after = await api(path+"&before="+first.next);
  const all = await api(path);
  assert.deepEqual([...first.events,...after.events],all.events.slice(1));
  assert(all.events.every(e=>e.trace === login.trace));
  assert.equal(all.events[0].action,"server.delete");
  assert.equal(all.events[0].server_name,"Test-after");
  assert(all.servers.some(s=>s.id===server.id && s.name==="Test-after"));
  const rename = (await api(path+"&server_id="+server.id+"&action=server.rename&status=success")).events;
  assert.equal(rename.length,1);
  assert.deepEqual(rename[0].detail,{from:"Test-before",to:"Test-after"});
  assert.equal((await api(path+"&q=Test-after")).events[0].action,"server.delete");
  assert.equal((await api(path+"&to="+all.events.at(-1).ts)).events.length,0);
  assert.equal((await api(path+"&from="+all.events[0].ts)).events[0].action,"server.delete");
  const alert = all.events.find(e=>e.action==="alerts.update");
  assert.deepEqual(alert.detail,{threshold:90,telegram_changed:true,webhook_changed:true});
  const raw = JSON.stringify(all);
  for (const secret of ["forged-identity","secret-token","secret-chat","secret-url","private.invalid",password,
    server.token,cookie.split("=")[1],"install_command"]) assert(!raw.includes(secret));
  for (const bad of ["category=auth","status=other","q="+"w".repeat(81),"limit=0","limit=101","before=-1",
    "from=xyz","from=5&to=4","action=login%27","server_id=1%20OR%201"]) {
    await api("audit?"+bad,"GET",undefined,400);
  }
  await api("audit/"+login.id,"DELETE",undefined,404);
  await api("audit/"+login.id+"/reveal","POST",{},403);
  const denied = (await api(path+"&action=audit.reveal")).events;
  assert.equal(denied[0].detail.audit_id,login.id);
  assert.equal(denied[0].status,"denied");
  assert.equal((await api("audit")).events[0].id,login.id);
  const csvURL = base+"/api/audit/export.csv?category=operation&server_id="+server.id+"&action=server.rename";
  const other = await fetch(csvURL,{headers:{cookie,origin:panel}});
  assert.equal(other.status,403);
  const response = await fetch(csvURL,{headers:{cookie,origin:base}});
  assert.equal(response.status,200);
  assert.equal(response.headers.get("content-type"),"text/csv; charset=utf-8");
  const csv = await response.text();
  assert(csv.includes("Test-after") && !csv.includes("server.delete"));
  assert.equal(csv.split("\r\n").length,3);
  const exported = (await api(path+"&action=audit.export")).events[0];
  assert.equal(exported.detail.rows,1);
  assert.equal(exported.trace,login.trace);
});

test("CSV uses the masked projection, filters and spreadsheet-safe quoting", async t => {
  const {audit,db} = fixture(t);
  const source = {actor:"admin",ip:"203.0.113.50",trace:randomUUID(),method:"password"};
  for (const value of ['=SUM(1,2)', '+cmd', '-cmd', '@SUM', '＝SUM', '＋cmd', '－cmd', '＠SUM', '\u200B=1']) {
    audit.record(source,"operation","server.create","success",{server_name:value});
  }
  audit.record(source,"operation","server.create","success",{server_name:'name, "quoted"\nnext',detail:{token:"never-include"}});
  audit.record(source,"operation","server.create","failed",{server_name:"excluded"});
  const exportRows = query => {
    const url = new URL("/api/audit/export.csv?category=operation&"+query,panel);
    return audit.exportCSV(new Request(url),url,source);
  };
  const res = exportRows("action=server.create&status=success");
  assert.equal(res.status,200);
  assert.equal(res.headers.get("cache-control"),"no-store");
  assert.equal(res.headers.get("x-content-type-options"),"nosniff");
  assert.match(res.headers.get("content-disposition"),/^attachment; filename="FeatherProbe-operation-\d{4}-\d\d-\d\d\.csv"$/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.subarray(0,3).toString("hex"),"efbbbf");
  const text = bytes.toString("utf8");
  assert.doesNotMatch(text,/203\.0\.113\.50|excluded|never-include/);
  assert.match(text,/203\.0\.\*\.\*/);
  assert.equal(text.split("\r\n").length,12);
  assert.equal(text.match(/"'\u200b?[=+@＝＋＠－-]/gu).length,9);
  assert.ok(text.includes('"name, ""quoted"" next"'));
  const logged = db.prepare("SELECT * FROM audit_logs WHERE action='audit.export'").get();
  assert.deepEqual(JSON.parse(logged.detail),{category:"operation",rows:10});
  assert.equal(logged.trace,source.trace);
  assert.equal((await exportRows("q=203.0.113.50").text()).split("\r\n").length,2);
  for (const query of ["limit=25","before=2","status=bad"]) assert.equal(exportRows(query).status,400);
});

test("CSV refuses over 5000 rows and never silently exports a partial page", async t => {
  const {audit,db} = fixture(t);
  const url = new URL("/api/audit/export.csv?category=login",panel);
  const exportRows = () => audit.exportCSV(new Request(url),url,{method:"password",trace:randomUUID()});
  audit.record({actor:"admin"},"login","login","success");
  db.exec("INSERT INTO audit_logs (ts,last_ts,count,category,action,status,actor,trace,method,ip,ip_masked,country,region,device,server_id,server_name,ref,detail) " +
    "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<4999) " +
    "SELECT ts,last_ts,count,category,action,status,actor,trace,method,ip,ip_masked,country,region,device,server_id,server_name,ref,detail FROM audit_logs,seq WHERE id=1");
  assert.equal((await exportRows().text()).split("\r\n").length,5002);
  audit.record({actor:"admin"},"login","login","success");
  const tooMany = exportRows();
  assert.equal(tooMany.status,413);
  assert.deepEqual(await tooMany.json(),{error:"export_too_large",limit:5000});
  assert.equal(db.prepare("SELECT status FROM audit_logs ORDER BY id DESC").get().status,"failed");
});
