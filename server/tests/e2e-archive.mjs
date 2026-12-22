// Standalone workerd, its own SQLite/alarms and a local R2 bucket. The Worker
// receives a random disposable key, never the deployment's recovery key.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { authenticator, startLocalWorker } from "./auth-fixture.mjs";

test("authenticated archive job runs on the shared alarm and writes to local R2", async t => {
  const password = randomUUID(), key = randomBytes(32).toString("base64");
  const {base,close} = await startLocalWorker({ password, archive:true, vars:{ AUDIT_ARCHIVE_KEY:key } });
  t.after(close);
  let cookie = "";
  async function api(path, body, status = 200) {
    const res = await fetch(base+"/api/"+path, { redirect:"error", method:body ? "POST" : "GET",
      headers:{origin:base,cookie,"content-type":"application/json"}, body:JSON.stringify(body),
      signal:AbortSignal.timeout(10000) });
    assert.equal(res.status,status,path);
    assert.equal(res.headers.get("cache-control"),"no-store");
    if (path === "login") cookie = res.headers.get("set-cookie").split(";")[0];
    const data = await res.json();
    assert.ok(!JSON.stringify(data).includes(key));
    return data;
  }
  const path = "audit/archive";
  await api(path,undefined,401);
  await api("login",{password});
  const initial = await api(path);
  assert(initial.configured && !initial.enabled && !initial.busy);
  await api(path,{action:"invalid"},400);
  await api(path,{action:"enable"},403);
  const nextCode = authenticator((await api("settings/totp/setup",{password})).secret);
  const activation = await nextCode();
  await api("settings/totp/enable",{code:activation});
  await api(path,{action:"enable",totp:activation},403);
  const started = await api(path,{action:"enable",totp:await nextCode()});
  assert(started.enabled && started.busy);
  let state;
  for (let i = 0; i < 50; i++) {
    await delay(200);
    state = await api(path);
    if (!state.busy) break;
  }
  assert.equal(state.error,null);
  assert(state.last?.rows > 0 && state.last.files === 1);
  assert(state.next > Date.now());
  const logs = await api("audit?category=operation&action=archive.run");
  assert.equal(logs.events[0].status,"success");
  assert.equal(logs.events[0].detail.rows,state.last.rows);
  const after = await api(path,{action:"disable",totp:await nextCode()});
  assert(!after.enabled && !after.busy && after.next === null);
  assert.deepEqual(after.last,state.last);
});
