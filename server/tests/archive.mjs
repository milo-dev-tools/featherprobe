// node --test tests/archive.mjs. In-memory DO SQLite, fake R2, no network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AuditArchive } from "../src/archive.js";
import { Audit } from "../src/audit.js";
import { decryptArchive } from "../scripts/decrypt-archive.mjs";

const DAY = 86_400_000;
const ip = "192.0.2.132";
const url = "https://panel.invalid/api/audit/archive";
function fixture(t) {
  t.mock.timers.enable({ apis:["Date"], now:Date.parse("2026-12-01T16:01:00Z") });
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
  const sql = { exec(query,...args) {
    // DO binds raw ArrayBuffers as BLOBs. Node SQLite expects a typed view.
    args = args.map(arg => arg instanceof ArrayBuffer ? new Uint8Array(arg) : arg);
    const stmt = /^\s*CREATE/.test(query) ? null : db.prepare(query);
    if (!stmt) return db.exec(query);
    if (/^\s*SELECT|\bRETURNING\b/.test(query)) {
      const rows = stmt.all(...args);
      return { toArray:() => rows };
    }
    return { rowsWritten:stmt.run(...args).changes };
  } };
  const secret = randomBytes(32).toString("base64");
  const objects = new Map(), deadlines = [];
  const session = { id:randomUUID(), trace:randomUUID(), method:"totp" };
  const bucket = { async put(key,bytes,options) {
    assert.equal(options.httpMetadata.contentType,"application/octet-stream");
    objects.set(key,Buffer.from(bytes));
    return { key };
  } };
  const hub = {
    env:{ AUDIT_ARCHIVE:bucket, AUDIT_ARCHIVE_KEY:secret, SESSION_SECRET:randomUUID() },
    sql, ctx:{}, wakeBy:ts => deadlines.push(ts),
    getSetting(key,fallback) {
      const hit = db.prepare("SELECT value FROM settings WHERE key=?").get(key);
      return hit ? JSON.parse(hit.value) : fallback;
    },
    setSetting(key,val) {
      db.prepare("INSERT OR REPLACE INTO settings VALUES (?,?)").run(key,JSON.stringify(val));
    },
    auth:{ active:id => id === session.id, verifyAction:async (req,current,purpose,target,body) => {
      assert.equal(current,session);
      assert.equal(purpose,"archive");
      assert.equal(target,body.action);
      return body.totp === "123456" || body.proof === "approved-" + target;
    } },
  };
  hub.audit = new Audit(hub);
  hub.archive = new AuditArchive(hub);
  const handle = (action,auth = { totp:"123456" }) => hub.archive.handle(new Request(url,{
    method:action ? "POST" : "GET",
    body:action ? JSON.stringify({action,...auth}) : null,
    headers:{ "x-fp-audit":encodeURIComponent(JSON.stringify({ ip })) },
  }),session);
  const status = async () => (await handle()).json();
  const step = async () => {
    const next = hub.archive.nextWake();
    assert.ok(next >= Date.now());
    t.mock.timers.tick(next-Date.now());
    await hub.archive.sweep();
  };
  const open = async () => Promise.all([...objects.values()].map(file => decryptArchive(file,secret)));
  return { hub, db, secret, objects, deadlines, handle, status, step, open };
}

test("explicit configuration, fresh scoped approvals and status without credentials", async t => {
  const { hub, secret, handle, status, deadlines, db } = fixture(t);
  assert.deepEqual(await status(),{ configured:true, enabled:false, next:null, last:null, busy:false, error:null });
  assert.equal(hub.archive.nextWake(),null);
  assert.equal((await handle("download")).status,400);
  assert.equal((await handle("run")).status,409);
  assert.equal((await handle("enable",{})).status,403);
  assert.equal((await handle("enable",{proof:"approved-run"})).status,403);
  for (const invalid of [null, "x".repeat(44), Buffer.alloc(31).toString("base64"),secret.slice(0,-1)]) {
    hub.env.AUDIT_ARCHIVE_KEY = invalid;
    assert.equal((await status()).configured,false);
    assert.equal((await handle("enable")).status,503);
  }
  hub.env.AUDIT_ARCHIVE_KEY = secret;
  hub.env.SESSION_SECRET = secret;
  assert.equal((await status()).configured,false);
  hub.env.SESSION_SECRET = randomUUID();
  const bucket = hub.env.AUDIT_ARCHIVE;
  delete hub.env.AUDIT_ARCHIVE;
  assert.equal((await status()).configured,false);
  hub.env.AUDIT_ARCHIVE = bucket;
  const response = await handle("enable",{proof:"approved-enable"});
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.equal((await response.json()).busy,true);
  assert.deepEqual(deadlines,[hub.archive.nextWake()]);
  assert.equal((await handle("run")).status,409);
  delete hub.env.AUDIT_ARCHIVE_KEY;
  assert.equal((await status()).error,"archive_not_configured");
  assert.equal((await handle("disable")).status,200);
  assert.equal(hub.archive.nextWake(),null);
  const records = db.prepare("SELECT action,status,detail FROM audit_logs").all();
  assert.ok(records.some(row => row.action === "archive.enable" && row.status === "denied"));
  assert.ok(records.some(row => row.action === "archive.disable" && row.status === "success"));
  assert.doesNotMatch(JSON.stringify(records),/123456|approved-/);
});

test("session revocation during approval and a pause during an upload both take effect", async t => {
  const { hub, handle, status, step, objects } = fixture(t);
  const verify = hub.auth.verifyAction, active = hub.auth.active;
  hub.auth.verifyAction = async () => {
    hub.auth.active = () => false;
    return true;
  };
  assert.equal((await handle("enable")).status,401);
  assert.equal((await handle()).status,401);
  hub.auth.active = active;
  hub.auth.verifyAction = verify;
  assert.equal((await status()).enabled,false);
  for (let i=0;i<70;i++) hub.audit.record({ip},"operation","server.add","success");
  await handle("enable");
  const bucket = hub.env.AUDIT_ARCHIVE;
  const put = bucket.put;
  bucket.put = async (...args) => {
    assert.equal((await handle("disable")).status,200);
    return put(...args);
  };
  await step();
  assert.equal(objects.size,1);
  assert.equal((await status()).enabled,false);
  assert.equal(hub.archive.nextWake(),null);
  bucket.put = put;
  await handle("enable");
  await step();
  assert.equal(objects.size,2);
  assert.equal((await status()).last.rows,71);
});

test("a manual retry preserves the original request and the exact failed batch", async t => {
  const { hub, db, handle, step, status, objects } = fixture(t);
  await handle("enable");
  await step();
  const bucket = hub.env.AUDIT_ARCHIVE;
  const put = bucket.put;
  bucket.put = async () => { throw Error("unavailable"); };
  await handle("run");
  await step();
  assert.equal((await status()).error,"archive_failed");
  const before = hub.archive.read().job;
  assert.equal((await handle("run")).status,200);
  assert.deepEqual(hub.archive.read().job,before);
  bucket.put = put;
  await step();
  assert.equal(objects.size,2);
  assert.equal((await status()).error,null);
  const history = db.prepare("SELECT status FROM audit_logs WHERE ref=? ORDER BY id").all(before.ref);
  assert.deepEqual(history.map(row => row.status),["pending","failed","pending","success"]);
});

test("bounded encrypted pages survive lost PUT replies, TTL cleanup, pauses and a cold start", async t => {
  const { hub, db, objects, secret, handle, status, step, open } = fixture(t);
  for (let i=0;i<140;i++) hub.audit.record({ip},"operation","server.add","success",{ server_name:"私有节点" });
  await handle("enable");
  const bucket = hub.env.AUDIT_ARCHIVE;
  const put = bucket.put;
  bucket.put = async (...args) => {
    await hub.archive.sweep(); // must not start a second upload
    assert.equal((await handle("run")).status,409);
    return put(...args);
  };
  await step();
  assert.equal(objects.size,1);
  assert.equal((await status()).busy,true);
  bucket.put = async (...args) => {
    await put(...args);
    throw Error("secret-account:" + ip + secret);
  };
  await step();
  const failure = await status();
  assert.equal(failure.error,"archive_failed");
  assert.equal(failure.busy,false);
  assert.equal(failure.next-Date.now(),300_000);
  const state = JSON.stringify([failure,db.prepare("SELECT value FROM settings").all()]);
  for (const forbidden of [secret,ip,"secret-account","私有节点"]) assert.ok(!state.includes(forbidden));
  assert.equal(objects.size,2);
  const [name,bytes] = [...objects][1];
  assert.ok(!bytes.includes(ip) && !bytes.includes("私有节点"));
  // If the previous page is no longer in the live table it must still be retried.
  db.exec("DELETE FROM audit_logs WHERE id BETWEEN 65 AND 128");
  await handle("disable");
  await hub.archive.sweep();
  assert.equal(hub.archive.nextWake(),null);
  hub.archive = new AuditArchive(hub);
  await handle("enable");
  bucket.put = put;
  await step();
  assert.equal(objects.size,2);
  assert.deepEqual(objects.get(name),bytes);
  await step();
  const done = await status();
  assert.equal(done.error,null);
  assert.deepEqual(done.last,{ ts:Date.now(), rows:141, files:3 });
  assert.equal(done.next,Date.parse("2026-12-02T00:00:00Z"));
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_archive_batch").get().n,0);
  const pages = await open();
  assert.deepEqual(pages.map(p => p.rows.length),[64,64,13]);
  assert.deepEqual(pages.map(p => p.key),[...objects.keys()]);
  const rows = pages.flatMap(p => p.rows);
  assert.deepEqual(rows.map(row => row.id),Array.from({length:141},(_,i)=>i+1));
  assert.equal(rows[0].server_name,"私有节点");
  assert.equal(rows[0].ip,ip);
  assert.equal(rows[0].ip_masked,"192.0.*.*");
  assert.equal(new Set([...objects.values()].map(b=>b.subarray(5,17).toString("hex"))).size,3);
});

test("daily windows and manual runs retain later merged counters even across the selection boundary", async t => {
  const { hub, db, handle, step, open, status } = fixture(t);
  const attempt = status => hub.audit.record({ ip, method:"password" },"login","login",status);
  const old = attempt("denied");
  db.prepare("UPDATE audit_logs SET ts=?, last_ts=? WHERE id=?").run(Date.now()-31*DAY,Date.now()-31*DAY,old);
  const failed = attempt("failed"), limited = attempt("limited");
  await handle("enable");
  await step();
  const first = (await open())[0];
  assert.ok(!first.rows.some(r => r.id === old));
  assert.equal(first.rows.find(r => r.id === limited).count,1);
  // Same millisecond as the exclusive cutoff. Later failures mutate the
  // previous row, while the rate-limited counter is still buffered in memory.
  assert.equal(attempt("failed"),failed);
  assert.equal(attempt("limited"),limited);
  assert.equal(attempt("limited"),limited);
  const start = await handle("run");
  assert.equal((await start.json()).busy,true);
  await step();
  const second = (await open())[1];
  assert.equal(second.since,first.until);
  assert.equal(second.rows.find(r => r.id === failed).count,2);
  assert.equal(second.rows.find(r => r.id === limited).count,3);
  assert.equal(second.rows.find(r => r.id === failed).last_ts,first.until);
  assert.ok(!second.rows.find(r => r.action === "archive.enable"));
  assert.ok(db.prepare("SELECT id FROM audit_logs WHERE actor='admin' AND action='archive.run' AND status='success'").get());
  await step();
  assert.equal((await status()).next,Date.parse("2026-12-03T00:00:00Z"));
  await step();
  await step();
  assert.equal((await status()).last.rows,0);
  assert.equal((await open()).length,4);
});

test("offline tool verifies before writing, rejects tampering, and never overwrites plaintext", async t => {
  const { handle, step, secret, objects } = fixture(t);
  await handle("enable");
  await step();
  const [file] = objects.values();
  for (const offset of [0,7,file.length-1]) {
    const changed = Buffer.from(file);
    changed[offset] ^= 1;
    await assert.rejects(decryptArchive(changed,secret));
  }
  const dir = mkdtempSync(join(tmpdir(),"featherprobe-archive-"));
  t.after(() => rmSync(dir,{ recursive:true, force:true }));
  const input = join(dir,"archive.npag"), output = join(dir,"private.json");
  writeFileSync(input,file);
  const script = fileURLToPath(new URL("../scripts/decrypt-archive.mjs",import.meta.url));
  const cli = (key,...args) => spawnSync(process.execPath,[script,input,...args],{
    encoding:"utf8",env:{ AUDIT_ARCHIVE_KEY:key },
  });
  const verify = cli(secret);
  assert.equal(verify.status,0);
  assert.ok(!verify.stdout.includes(ip) && !verify.stdout.includes(secret));
  assert.equal(cli(randomBytes(32).toString("base64"),output).status,1);
  assert.equal(cli(secret,output).status,0);
  assert.equal(statSync(output).mode & 0o777,0o600);
  assert.equal(JSON.parse(readFileSync(output)).rows[0].ip,ip);
  assert.equal(cli(secret,output).status,1);
});
