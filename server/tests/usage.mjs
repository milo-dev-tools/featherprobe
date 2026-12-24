// node --test tests/usage.mjs. The Worker runs on loopback and GraphQL is mocked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CloudflareUsage } from "../src/usage.js";
import { startLocalWorker, testTarget } from "./auth-fixture.mjs";

test("usage requires login, supports an unconfigured Hub and rejects invalid days", async t => {
  const { base, password, close } = await testTarget();
  t.after(close);
  const api = (path, init) => fetch(base + "/api/" + path, {
    redirect: "error", signal: AbortSignal.timeout(8000), ...init,
  });
  assert.equal((await api("settings/usage")).status, 401);
  const login = await api("login", {
    method: "POST", headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const headers = { cookie: login.headers.get("set-cookie").split(";")[0] };
  const result = await api("settings/usage", { headers });
  assert.equal(result.status, 200);
  assert.equal((await result.json()).status, "unconfigured");
  assert.equal((await api("settings/usage?day=bad", { headers })).status, 400);
});

const env = {
  CF_ACCOUNT_ID: "a".repeat(32), CF_HUB_NAMESPACE_ID: "b".repeat(32),
  CF_WORKER_NAME: "featherprobe-fixture", CF_ANALYTICS_TOKEN: "private-mock-analytics-token",
};
const other = "c".repeat(32);
const now = "2026-01-01T23:55:45Z";
const invocation = (type, requests) => ({ dimensions: { type }, sum: { requests } });
const storage = (namespaceId, storedBytes) => ({ dimensions: { namespaceId }, max: { storedBytes } });
const account = {
  worker: [{ sum: { requests: 125 } }], allWorkers: [{ sum: { requests: 750 } }],
  inv: [invocation("hibernation", 17280), invocation("http", 15), invocation("alarm", 1)],
  allInv: [invocation("hibernation", 43200), invocation("http", 33), invocation("alarm", 6)],
  per: [{ sum: { duration: 123.25, rowsRead: 1000, rowsWritten: 50, inboundWebsocketMsgCount: 0 } }],
  allPer: [{ sum: { duration: 456.75, rowsRead: 8000, rowsWritten: 500, inboundWebsocketMsgCount: 20 } }],
  storage: [storage(other, 6000), storage(env.CF_HUB_NAMESPACE_ID, 4000)],
};

test("the configured Worker can construct the GraphQL request and display cached totals", async t => {
  const password = "test-panel-usage-only";
  const { base, close } = await startLocalWorker({
    password, vars: env,
    mockJson: { "https://api.cloudflare.com/client/v4/graphql": { data: { viewer: { accounts: [account] } } } },
  });
  t.after(close);
  const login = await fetch(base + "/api/login", {
    method: "POST", headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ password }), redirect: "error",
  });
  assert.equal(login.status, 200);
  const headers = { cookie: login.headers.get("set-cookie").split(";")[0] };
  for (let i = 0; i < 2; i++) {
    const response = await fetch(base + "/api/settings/usage?day=today", { headers, redirect: "error" });
    assert.equal(response.headers.get("cache-control"), "no-store");
    const result = await response.json();
    assert.equal(result.status, "ok");
    assert.equal(result.panel.workers, 125);
    assert.equal(result.account.workers, 750);
    assert.equal(result.panel.requests, 880);
    checkPublic(result);
  }
});

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
  const settings = new Map();
  const hub = {
    env,
    getSetting: (key, fallback) => settings.get(key) ?? fallback,
    setSetting: (key, value) => settings.set(key, structuredClone(value)),
  };
  const calls = [];
  const reply = { status: 200, body: { data: { viewer: { accounts: [account] } } } };
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    calls.push({ request, body: await request.json() });
    return Response.json(reply.body, { status: reply.status });
  });
  return { usage: new CloudflareUsage(hub), hub, calls, reply };
}

function checkPublic(result) {
  for (const secret of [env.CF_ANALYTICS_TOKEN, env.CF_ACCOUNT_ID, env.CF_HUB_NAMESPACE_ID, other]) {
    assert.ok(!JSON.stringify(result).includes(secret), "private analytics value returned to panel");
  }
}

test("panel and account totals separate HTTP and alarm calls from inbound WebSocket messages", async t => {
  const { usage, hub, calls } = fixture(t);
  const [result, concurrent] = await Promise.all([usage.read("today"), usage.read("today")]);
  assert.equal(result.status, "ok");
  assert.equal(result.worker, env.CF_WORKER_NAME);
  assert.equal(result.date, "2026-01-01");
  assert.equal(Date.parse(result.asOf), Date.parse(now));
  assert.deepEqual(result.panel, { workers: 125, requests: 880, duration: 123.25, reads: 1000, writes: 50, storage: 4000 });
  assert.deepEqual(result.account, { workers: 750, requests: 2200, duration: 456.75, reads: 8000, writes: 500, storage: 10000 });
  checkPublic(result);
  assert.deepEqual(concurrent, result);
  assert.deepEqual((await new CloudflareUsage(hub).read("today")).panel, result.panel);
  assert.equal(calls.length, 1, "concurrent reads and a cold start share one GraphQL request");

  const yesterday = await usage.read("yesterday");
  assert.equal(yesterday.date, "2025-12-31");
  assert.equal(calls.length, 2, "yesterday is cached separately");
  for (const { request, body } of calls) {
    assert.equal(request.url, "https://api.cloudflare.com/client/v4/graphql");
    assert.equal(request.method, "POST");
    assert.equal(request.redirect, "manual");
    assert.equal(request.headers.get("authorization"), "Bearer " + env.CF_ANALYTICS_TOKEN);
    assert.ok(!JSON.stringify(body).includes(env.CF_ANALYTICS_TOKEN));
    const query = body.query.replace(/\s/g, "");
    assert.match(query, /worker:workersInvocationsAdaptive\([^)]*scriptName:\$worker/);
    assert.match(query, /per:durableObjectsPeriodicGroups\([^)]*namespaceId:\$namespace/);
    assert.match(query, /storage:durableObjectsSqlStorageGroups\([^)]*\)\{dimensions\{namespaceId\}max\{storedBytes\}/);
  }
  const scope = { account: env.CF_ACCOUNT_ID, worker: env.CF_WORKER_NAME, namespace: env.CF_HUB_NAMESPACE_ID };
  const midnight = "2026-01-01T00:00:00Z";
  assert.deepEqual(calls[0].body.variables, { ...scope, start: midnight, end: now });
  assert.deepEqual(calls[1].body.variables, { ...scope, start: "2025-12-31T00:00:00Z", end: midnight });
});

test("a redirect is never followed even if it contains a plausible JSON response", async t => {
  const { usage, calls, reply } = fixture(t);
  reply.status = 302;
  const result = await usage.read("today");
  assert.equal(result.status, "unavailable");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.redirect, "manual");
  checkPublic(result);
});

test("GraphQL errors cannot echo account details or the bearer token", async t => {
  const { usage, calls, reply } = fixture(t);
  reply.body = { errors: [{ message: JSON.stringify(env) }] };
  const result = await usage.read("today");
  assert.equal(calls.length, 1);
  assert.equal(result.status, "unavailable");
  checkPublic(result);
});

test("rate limits preserve the last measurement only within the same UTC day", async t => {
  const { usage, calls, reply } = fixture(t);
  const first = await usage.read("today");
  t.mock.timers.tick(240_000); // 23:59:45 UTC, after the three-minute cache expired
  reply.status = 429;
  const stale = await usage.read("today");
  assert.equal(stale.status, "rate_limited");
  assert.equal(stale.stale, true);
  assert.equal(stale.asOf, first.asOf);
  assert.deepEqual(stale.panel, first.panel);
  assert.deepEqual(await usage.read("today"), stale);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(16_000); // cross midnight within the 30-second retry delay
  const next = await usage.read("today");
  assert.equal(calls.length, 3);
  assert.equal(next.date, "2026-01-02");
  assert.equal(next.panel, undefined);
  assert.equal(next.account, undefined);
});
