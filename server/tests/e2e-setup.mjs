// Run with node tests/e2e-setup.mjs. Only disposable SQLite and loopback Worker instances.
import assert from "node:assert/strict";
import { pbkdf2Sync, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { PANEL_VERSION } from "../src/project.js";
import { Hub } from "../src/index.js";
import { authenticator, startLocalWorker } from "./auth-fixture.mjs";

const token = randomUUID(), password = "🪴".repeat(15);
const env = { SETUP_TOKEN:token, SESSION_SECRET:randomUUID() };
const setup = {token,password,license_version:"1.0",installation_stats:false};
const license = readFileSync(new URL("../../LICENSE",import.meta.url),"utf8");
assert.equal(license,readFileSync(new URL("../public/LICENSE.txt",import.meta.url),"utf8"));
assert.equal(license.split("\n")[1],"版本 "+setup.license_version);

async function fixture(run) {
  const db = new DatabaseSync(":memory:");
  const sql = { exec(query,...args) {
    if (/^\s*CREATE/.test(query)) return db.exec(query);
    const stmt = db.prepare(query);
    if (/^\s*SELECT|\bRETURNING\b/i.test(query)) return {toArray:() => stmt.all(...args)};
    return {rowsWritten:stmt.run(...args).changes};
  }};
  const ctx = {storage:{sql,transactionSync(fn) {
    db.exec("BEGIN");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  }},getWebSockets:() => []};
  try { await run(db, (vars=env) => new Hub(ctx,vars)); }
  finally { db.close(); }
}

function post(hub, body=setup, path="setup", headers={}, origin="https://panel.invalid") {
  return hub.fetch(new Request(origin+"/api/"+path, {
    method:"POST",headers:{origin,"content-type":"application/json",...headers},body:JSON.stringify(body),
  }));
}

// Empty, unconfigured installations cannot be claimed. Adding secrets in
// separate deployment steps works as long as the Hub has never had an owner.
await fixture(async (db,boot) => {
  for (const vars of [{}, {SETUP_TOKEN:token}, {SESSION_SECRET:env.SESSION_SECRET},
    {...env,SETUP_TOKEN:"short"}, {...env,SESSION_SECRET:"short"}, {...env,SESSION_SECRET:token}]) {
    const hub = boot(vars);
    assert.equal(hub.auth.requiresSetup(),false);
    assert.equal((await post(hub)).status,409);
  }
  const hub = boot();
  assert(hub.auth.requiresSetup());
  assert.equal((await post(hub,{password},"login")).status,503);
  assert.equal((await post(hub,setup,"setup",{origin:"https://other.invalid"})).status,403);
  assert.equal((await post(hub,setup,"setup",{"sec-fetch-site":"same-site"})).status,403);
  assert.equal((await post(hub,setup,"setup",{},"http://panel.invalid")).status,403);
  assert.equal((await post(hub,setup,"setup",{"content-type":"text/plain"})).status,415);
  assert.equal((await post(hub,{...setup,extra:"x".repeat(8192)})).status,400);
  for (const bad of [token,env.SESSION_SECRET," ","x".repeat(129),"\ud800".repeat(16)]) {
    assert.equal((await post(hub,{...setup,password:bad})).status,400);
  }
  assert.equal((await post(hub,{password})).status,403);
  for (let i=0;i<3;i++) assert.equal((await post(hub)).status,429);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_logs WHERE action='admin.setup' AND status='limited'").get().n,1);
  assert(hub.auth.requiresSetup());
});

await fixture(async (db,boot) => {
  db.exec("CREATE TABLE auth_sessions(id TEXT PRIMARY KEY,expires INTEGER NOT NULL)");
  assert.equal((await post(boot())).status,409); // pre-upgrade DB, even with no current sessions
});
await fixture(async (db,boot) => {
  assert(boot().auth.requiresSetup());
  const existing = boot({...env,ADMIN_PASSWORD:"legacy"});
  assert.equal((await post(existing)).status,409);
  assert.equal((await post(existing,{password:"legacy"},"login")).status,200);
  db.exec("DELETE FROM auth_sessions; DELETE FROM auth_known_clients; DELETE FROM audit_logs");
  assert.equal((await post(boot())).status,409); // removing the old secret cannot reopen setup
});
await fixture(async (db,boot) => {
  const hub = boot();
  hub.setSetting("totp",{enabled:true});
  assert.equal((await post(hub)).status,409); // a rolled-back Worker has since configured this Hub
});

const hashes = new Set();
for (let i=0;i<2;i++) await fixture(async (db,boot) => {
  const hub = boot();
  for (const version of [undefined,"0.9",true]) {
    const denied = await post(hub,{...setup,license_version:version});
    assert.equal(denied.status,400);
    assert.equal((await denied.json()).error,"license_required");
  }
  for (const choice of ["false",1,null]) {
    assert.equal((await post(hub,{...setup,installation_stats:choice})).status,400);
  }
  assert.equal(hub.getSetting("installation_v1",null),null);
  const since = Date.now();
  const grant = {...setup,installation_stats:true};
  const accepted = await post(hub,grant);
  assert.equal(accepted.status,200);
  const {install_report:report} = await accepted.json();
  assert.match(report.install_hash,/^[0-9a-f]{64}$/);
  hashes.add(report.install_hash);
  assert(report.installed_at >= since && report.installed_at <= Date.now());
  assert.deepEqual(report,{version:PANEL_VERSION,installed_at:report.installed_at,install_hash:report.install_hash});
  assert.deepEqual(boot().getSetting("installation_v1"),{
    license_version:"1.0",accepted_at:report.installed_at,installation_stats:true,
  });
  assert.equal((await post(boot(),grant)).status,409);
  assert.equal((await (await post(boot(),{password},"login")).json()).install_report,undefined);
  assert(!JSON.stringify(db.prepare("SELECT * FROM audit_logs").all()).includes(report.install_hash));
});
assert.equal(hashes.size,2);

await fixture(async (db,boot) => {
  const hub = boot();
  hub.setSetting = () => {throw Error("storage full");};
  await assert.rejects(post(hub),/storage full/);
  assert(boot().auth.requiresSetup());
});

await fixture(async (db,boot) => {
  const result = await post(boot(),{token,password,license_version:"1.0"});
  assert.deepEqual(await result.json(),{ok:true});
  assert.equal(boot().getSetting("installation_v1").installation_stats,false);
  assert.equal(result.status,200);
  assert(result.headers.getSetCookie().every(c => /; Secure/.test(c) && /; HttpOnly/.test(c)));
  const row = db.prepare("SELECT * FROM auth_admin").get();
  assert.equal(row.state,"local");
  assert.equal(row.algorithm,"PBKDF2-SHA256");
  assert.equal(row.iterations,100000);
  assert.equal(Buffer.from(row.salt,"base64url").length,32);
  assert(row.verifier === pbkdf2Sync(password,row.salt,100000,32,"sha256").toString("base64url"));
  const stored = JSON.stringify([row,db.prepare("SELECT * FROM audit_logs").all()]);
  for (const value of [token,password,env.SESSION_SECRET]) assert(!stored.includes(value));
  const reboot = boot({SESSION_SECRET:randomUUID()});
  assert.equal((await post(reboot,{password},"login")).status,200);
  assert.equal((await post(boot({...env,SETUP_TOKEN:randomUUID()}))).status,409);
  const override = boot({...env,ADMIN_PASSWORD:"legacy"});
  assert.equal((await post(override,{password},"login")).status,401);
  assert.equal((await post(override,{password:"legacy"},"login")).status,200);
});

// Exercise the public Worker, including automatic session creation and step-up enrollment.
const worker = await startLocalWorker({password:"",vars:{SETUP_TOKEN:token}});
try {
  const api = async (path,body,cookie="") => {
    const r = await fetch(worker.base+"/api/"+path,{method:body?"POST":"GET",
      headers:{origin:worker.base,cookie,"content-type":"application/json"},body:JSON.stringify(body)});
    const data = await r.json();
    assert.equal(r.headers.get("cache-control"),"no-store");
    assert(!JSON.stringify(data).includes(token));
    return {status:r.status,data,cookies:r.headers.getSetCookie()};
  };
  assert.equal((await api("me")).data.setup_required,true);
  assert.deepEqual((await api("setup")).data,{required:true});
  assert.equal((await api("setup",{password,token:randomUUID()})).status,403);
  assert.equal((await api("setup",{password:"🪴".repeat(14),token})).status,400);
  const choices = [password, randomUUID()];
  const replies = await Promise.all(choices.map(password => api("setup",{...setup,password})));
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  const winner = replies.findIndex(r=>r.status===200);
  const secret = choices[winner];
  assert.equal(replies[1-winner].cookies.length,0);
  assert.deepEqual(replies[winner].data,{ok:true});
  assert.equal(replies[winner].cookies.length,2);
  const cookie = replies[winner].cookies.map(c=>c.split(";")[0]).join("; ");
  assert.equal((await api("me",undefined,cookie)).data.logged_in,true);
  assert.equal((await api("me")).data.setup_required,undefined);
  assert.deepEqual((await api("setup")).data,{required:false});
  assert.equal((await api("setup",setup)).status,409);
  const operations = (await api("audit?category=operation&action=admin.setup",undefined,cookie)).data.events;
  const logins = (await api("audit?category=login&action=login",undefined,cookie)).data.events;
  assert.equal(operations.filter(e=>e.status==="success").length,1);
  assert.equal(operations.filter(e=>e.status==="failed").length,2);
  assert.equal(logins.length,1);
  assert(logins[0].trace && logins[0].trace===operations.find(e=>e.status==="success").trace);
  for (const value of choices) assert(!JSON.stringify([operations,logins]).includes(value));
  assert.equal((await api("login",{password:choices[1-winner]})).status,401);
  const enrollment = await api("settings/totp/setup",{password:secret},cookie);
  assert.equal(enrollment.status,200);
  const next = authenticator(enrollment.data.secret);
  assert.equal((await api("settings/totp/enable",{code:await next()},cookie)).status,200);
  assert.equal((await api("logout",{},cookie)).status,200);
  assert.equal((await api("me",undefined,cookie)).data.logged_in,false);
  assert.equal((await api("login",{password:secret})).data.totp_required,true);
  assert.equal((await api("login",{password:secret,totp:await next()})).status,200);
} finally { await worker.close(); }
console.log("Setup passed: ownership, limits, PBKDF2, concurrent claims, redaction, login and TOTP");
