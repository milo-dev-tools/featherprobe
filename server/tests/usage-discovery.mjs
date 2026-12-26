import assert from "node:assert/strict";
import {test} from "node:test";
import {discoverUsageTargets} from "../src/usage-discovery.js";

const origin = "https://demo.featherprobe.com";
const token = "mock-access-token";
const account = {id:"a".repeat(32), name:"Demo"};
const second = {id:"b".repeat(32), name:"Team"};
const hub = {id:"c".repeat(32), script:"featherprobe-test", class:"Hub"};
const other = {id:"d".repeat(32), script:"elsewhere", class:"Hub"};
const result = (rows, info) => Response.json({success:true, result:rows, result_info:info});
const discover = (hint, url = origin) => discoverUsageTargets(token, url, hint);

function fixture(t, reply) {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(new Request(url, options));
    return reply(requests.length, options);
  });
  return requests;
}

test("discovery sends credentials only to the two fixed read APIs, and only accepts Hub classes", async t => {
  const calls = fixture(t, n => n === 1 ? result([account]) : result([hub, {...other,class:"Other"}]));
  assert.deepEqual(await discover(), [
    {account:account.id, worker:hub.script, namespace:hub.id, label:"Demo · featherprobe-test"},
  ]);
  assert.deepEqual(calls.map(c => c.url), [
    "https://api.cloudflare.com/client/v4/accounts?page=1&per_page=20",
    "https://api.cloudflare.com/client/v4/accounts/" + account.id + "/workers/durable_objects/namespaces?page=1&per_page=100",
  ]);
  for (const request of calls) {
    assert.equal(request.method, "GET");
    assert.equal(request.redirect, "manual");
    assert.equal(request.headers.get("Authorization"), "Bearer " + token);
  }
});

test("both account and namespace pagination finish before automatic matching", async t => {
  const calls = fixture(t, n => [
    () => result([account], {page:1, per_page:1, total_count:2}),
    () => result([second], {page:2, per_page:1, total_count:2}),
    () => result([hub], {page:1, per_page:1, total_pages:2}),
    () => result([other], {page:2, per_page:1, total_pages:2}),
    () => result([hub]),
  ][n - 1]());
  const choices = await discover(hub.script);
  assert.deepEqual(choices.map(c => c.worker), [hub.script, other.script, hub.script]);
  assert.notEqual(choices[0].label, choices[2].label);
  assert.deepEqual(calls.map(c => new URL(c.url).searchParams.get("page")), ["1","2","1","2","1"]);
});

test("only trusted hint or an exact production workers.dev origin preselects a unique worker", async t => {
  fixture(t, n => n % 2 === 1 ? result([account]) : result([hub,other]));
  assert.equal((await discover()).length, 2);
  assert.deepEqual((await discover(other.script)).map(c => c.worker), [other.script]);
  assert.deepEqual((await discover(undefined, "https://featherprobe-test.example.workers.dev")).map(c => c.worker), [hub.script]);
  for (const url of ["https://featherprobe-test.example.workers.dev.attacker.tld",
    "https://featherprobe-test.example.workers.dev@untrusted.org", "https://featherprobe-test.example.org"]) {
    assert.equal((await discover(undefined, url)).length, 2);
  }
});

test("a valid empty list is distinct from an incomplete response", async t => {
  fixture(t, n => n === 1 ? result([account]) : result([], {page:1, count:0, total_count:0, total_pages:0}));
  assert.deepEqual(await discover(), []);
});

test("selection labels strip controls and never include account or namespace IDs", async t => {
  fixture(t, n => n === 1 ? result([{...account,name:"Demo\u202e " + account.id}]) : result([{...hub,script:hub.id}]));
  const [target] = await discover();
  assert.doesNotMatch(target.label, /\u202e|[a-f0-9]{32}/i);
});

test("denied or redirected accounts and namespaces fail without exposing provider details", async t => {
  let reply;
  const calls = fixture(t, () => reply());
  for (const status of [401,403,429,500,302]) {
    reply = () => new Response(token, {status, headers:{location:"https://other.example/"}});
    await assert.rejects(discover(), {message:[401,403].includes(status) ? "forbidden" : "unavailable"});
  }
  assert.equal(calls.length, 5);
  reply = () => calls.length === 6 ? result([account]) : new Response(token,{status:403});
  await assert.rejects(discover(), {message:"forbidden"});
  reply = () => {throw Error(token);};
  await assert.rejects(discover(), {message:"unavailable"});
});

test("malformed, oversized or repeated pages cannot silently hide additional panels", async t => {
  let reply;
  fixture(t, () => reply());
  for (reply of [
    () => result([account], {total_count:21}),
    () => result([account], {page:2}),
    () => result([account], {count:0}),
    () => result([account], {per_page:0}),
    () => result([account], {total_count:2,total_pages:1}),
    () => result([], {total_count:1}),
    () => result([account], {total_count:2}),
    () => result([{id:"../../bad"}]),
    () => Response.json({success:false, result:[]}),
    () => new Response("x".repeat(270000)),
  ]) await assert.rejects(discover(), {message:"unavailable"});
});

test("bounded discovery fails if Hub metadata would be unsafe or truncated", async t => {
  let rows;
  fixture(t, n => n % 2 === 1 ? result([account]) : result(rows));
  for (rows of [
    [{...hub,script:"../worker"}], [{...hub,id:null}],
    Array.from({length:33}, (_,i) => ({...hub,script:"panel-" + i,id:i.toString(16).padStart(32,"0")})),
  ]) await assert.rejects(discover(), {message:"unavailable"});
});

test("a single deadline covers discovery even across multiple accounts", async t => {
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const signals = [];
  fixture(t, (n, options) => {
    signals.push(options.signal);
    if (n === 1) return result([account,second]);
    if (n === 2) return result([hub]);
    controller.abort(Error(token));
    options.signal.throwIfAborted();
  });
  await assert.rejects(discover(), {message:"unavailable"});
  assert.equal(timeout.mock.callCount(), 1);
  assert.equal(signals.length, 3);
  assert.ok(signals.every(s => s === controller.signal));
});
