// Real Worker, Hub, plugin protocol and SQLite in a disposable local fixture.
// The Agent sends the repository's example reports, without executing probes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { startLocalWorker } from "./auth-fixture.mjs";
import media from "../../docs/plugin-v1/media.report.example.json" with { type:"json" };
import load from "../../plugins/load/previous/report.example.json" with { type:"json" };
import trace from "../../plugins/trace/report.example.json" with { type:"json" };
import backtrace from "../../plugins/backtrace/report.example.json" with { type:"json" };

const password = randomUUID(), ip = "203.0.113.122", hostname = "private-host.local";
const { base, close } = await startLocalWorker({ password, vars:{ NP_SIMULATE_NET:JSON.stringify({ip}) } });
let cookie, agent;
async function api(path, { body, status = 200, method = body ? "POST" : "GET", origin = base, anonymous = false } = {}) {
  const res = await fetch(base + "/api/" + path, {
    method, redirect:"error", body:JSON.stringify(body),
    headers:{ "content-type":"application/json", ...(origin && {origin}), ...(!anonymous && cookie && {cookie}) },
  });
  const result = await res.json();
  assert.equal(res.status, status, method + " " + path + " " + (result.error || res.status));
  assert.match(res.headers.get("cache-control") || "", /no-store/);
  if (path === "login") cookie = res.headers.get("set-cookie").split(";")[0];
  if (anonymous) assert(!res.headers.has("set-cookie"));
  return result;
}

const frames = [];
const send = msg => agent.send(JSON.stringify({protocol_version:1, ...msg}));
async function waitForFrame(match) {
  for (let i = 0; i < 100; i++) {
    const frame = frames.find(match);
    if (frame) return frame;
    await delay(40);
  }
  assert.fail("No matching Agent frame");
}
async function flush(msg) {
  const ts = frames.length + 1;
  send(msg);
  send({type:"ping",ts});
  await waitForFrame(frame => frame.type === "pong" && frame.ts === ts);
}

const publicPath = "public/plugin-report";
const read = (token, status = 200) => api(publicPath, {body:{token}, anonymous:true, status});
const shares = (node, plugin, id) => "servers/" + node.id + "/plugin-shares" + (id ? "/" + id : "") + "?plugin=" + plugin;
const secrets = [];
function excludes(value, privateValues) {
  const text = JSON.stringify(value);
  for (const secret of privateValues) assert(!text.includes(secret), "Private value disclosed");
}

try {
  await api("login", {body:{password}});
  const node = await api("servers", { body:{name:"private-node",group:"private-group"}, status:201 });
  const other = await api("servers", { body:{name:"other"}, status:201 });
  const {plugins:current,previous} = await api("plugins");
  // Emulate nodes still running the earlier signed releases used by these samples.
  const plugins = current.map(p => {
    const sample = [load,media].find(r=>r.plugin===p.id);
    if (!sample || sample.version===p.version) return p;
    const installed = previous.find(v=>v.id===p.id && v.version===sample.version);
    assert.ok(installed,p.id+"@"+sample.version);
    return installed;
  });
  agent = new WebSocket(base.replace(/^http/, "ws") + "/ws/agent", {
    headers:{ "x-server-id":node.id, authorization:"Bearer " + node.token },
  });
  agent.on("message", data => frames.push(JSON.parse(data)));
  await once(agent, "open");
  await flush({
    type:"hello", hostname, arch:"x86_64", agent_version:"0.7.0",
    capabilities:["plugins_v1","plugin_generic_v1"],
    plugins:plugins.map(({id,version,schema_version,descriptor_sha256}) =>
      ({id,version,schema_version,descriptor_sha256,enabled:true})),
  });
  const live = (await api("servers")).servers.find(server => server.id === node.id);
  assert.equal(live.net.ip, ip);
  assert.equal(live.hello.hostname, hostname);
  secrets.push(password, cookie.split("=")[1], node.token, hostname, ip);
  const privateData = [node.name,node.group,node.id,'"run_id"','"params"','"actor"','"artifacts"','"descriptor_sha256"'];
  const runs = "servers/" + node.id + "/plugin-runs";
  const customReason = "never_publish_this";
  const mediaSample = structuredClone(media);
  mediaSample.results[0].reason = customReason;
  const cases = [
    [mediaSample, 1, [], {services:["netflix"]}],
    [load, 24, []],
    [trace, 168, ["address","destination"]],
    [backtrace, 24, ["address"]],
  ];
  const created = [];
  for (const [report, hours, hidden, params] of cases) {
    const {plugin, version} = report;
    const entry = plugins.find(p => p.id === plugin);
    const path = shares(node,plugin);
    const {run_id} = await api(runs, { body:{plugin,params}, status:202 });
    const frame = await waitForFrame(f => f.type === "plugin_run" && f.run_id === run_id);
    assert.equal(frame.plugin, plugin);
    // A client can manually request all text even if the UI offers no opt-in.
    const body = {run_id,hours,include_text:report === load};
    await api(path, {body,status:409}); // No snapshot of a pending job.
    await flush({type:"plugin_result",run_id,report});
    const run = await api(runs + "/" + run_id);
    assert.equal(run.status, "succeeded");
    const {share} = await api(path, {body,status:201});
    created.push(share);
    secrets.push(run_id,share.token);
    assert.equal(share.run_id, run_id);
    assert.equal(share.finished_at, run.finished_at);
    assert.equal(share.expires_at - share.created_at, hours * 3600000);
    const list = await api(path);
    assert.deepEqual(list.shares, [share]);
    assert.deepEqual(list.text_fields.toSorted(), hidden);
    assert.equal(list.needs_review, false);
    assert.deepEqual((await api(shares(other,plugin))).shares, []);

    const snapshot = await read(share.token);
    excludes(snapshot, [...privateData,...secrets,share.id,customReason]);
    assert.equal(snapshot.finished_at, run.finished_at);
    assert.equal(snapshot.duration_ms, report.duration_ms);
    assert.equal(snapshot.expires_at, share.expires_at);
    assert.equal(snapshot.plugin.id, plugin);
    assert.equal(snapshot.plugin.name, entry.name);
    assert.equal(snapshot.plugin.version, version);
    assert.equal(snapshot.include_text, false);
    assert.deepEqual(snapshot.hidden_fields.toSorted(), hidden);
    if (report === mediaSample) {
      const core = ({service,ip_version,status,region_hint,elapsed_ms}) => ({service,ip_version,status,region_hint,elapsed_ms});
      assert.deepEqual(snapshot.results.map(core), report.results.map(core));
    } else {
      assert.deepEqual(snapshot.plugin.report, entry.report);
      assert.deepEqual(snapshot.plugin.views, entry.views);
      const expected = structuredClone(report === load ? report.results.slice(0,22) : report.results);
      if (report === load) {
        assert.equal(list.system_only,true);
        assert.equal(share.include_text,false);
        assert.deepEqual(run.report,report);
        assert(report.results.length > expected.length);
        assert.equal(snapshot.results.length,22);
        assert(snapshot.results.every(r => r.pid === null && r.name === null && r.rank === 0));
      }
      for (const row of expected) for (const field of hidden) if (row[field] !== null) {
        excludes(snapshot,[row[field]]);
        row[field] = "已隐藏";
      }
      assert.deepEqual(snapshot.results, expected);
    }
    console.log("PASS", plugin, "anonymous snapshot,", hours + "h");
  }

  const masked = created[2], path = shares(node, trace.plugin);
  const body = {run_id:masked.run_id,hours:1,include_text:true};
  const all = runs.replace("plugin-runs","plugin-shares");
  await api(all, {anonymous:true,status:401});
  const links = (await api(all)).shares;
  assert.equal(links.length, created.length);
  for (const [i, share] of created.entries())
    assert.deepEqual(links.find(link => link.id === share.id), {...share,plugin:cases[i][0].plugin});
  const page = await fetch(base + "/share#" + masked.token, {redirect:"error"});
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(page.headers.get("x-robots-tag"), /noindex/);
  assert.match(page.headers.get("cache-control"), /no-store/);
  const html = await page.text();
  assert.match(html, /share\.js/);
  excludes(html, [...secrets,node.name]);
  await api(publicPath, {anonymous:true,status:405});
  await api(publicPath, {anonymous:true,body:{token:masked.token},origin:"https://example.invalid",status:403});
  await api(publicPath, {anonymous:true,body:{token:masked.token,include_text:true},status:404});
  await api(path, {anonymous:true,status:401});
  await api(path, {body,anonymous:true,status:401});
  for (const origin of [null, "https://example.invalid"]) await api(path, {body,origin,status:403});
  for (const changes of [{hours:12}, {hours:"24"}, {include_text:1}, {report:trace}])
    await api(path, {body:{...body,...changes},status:400});
  await api(path, {body:{...body,reviewed_fields:["hop"]},status:409});
  for (const mismatch of [shares(other,trace.plugin), shares(node,media.plugin)])
    await api(mismatch, {body,status:404});
  assert.deepEqual((await api(path)).shares, [masked]);
  const {share:full} = await api(path, {body,status:201});
  secrets.push(full.token);
  const visible = await read(full.token);
  excludes(visible, [...privateData,...secrets,full.id]);
  assert.equal(visible.include_text, true);
  assert.deepEqual(visible.hidden_fields, []);
  assert.deepEqual(visible.results, trace.results);
  assert.notDeepEqual((await read(masked.token)).results, trace.results);
  assert.deepEqual((await api(runs + "/" + masked.run_id)).report, trace);
  console.log("PASS authorization, run ownership, request validation and separate visibility choices");

  const revoke = shares(node, trace.plugin, full.id);
  await api(revoke, {method:"DELETE",anonymous:true,status:401});
  await api(revoke, {method:"DELETE",origin:null,status:403});
  for (const mismatch of [shares(other,trace.plugin,full.id), shares(node,media.plugin,full.id)])
    await api(mismatch, {method:"DELETE",status:404});
  assert.deepEqual(await read(full.token), visible);
  await api(revoke, {method:"DELETE"});
  const expired = await read(full.token,404);
  assert.deepEqual(await read(masked.id,404), expired);
  assert.deepEqual((await api(path)).shares, [masked]);
  await read(masked.token);
  const {events} = await api("audit?category=operation&server_id=" + node.id + "&limit=50");
  for (const action of ["plugin.share","plugin.unshare"])
    assert(events.some(event => event.action === action && event.status === "success"));
  excludes(events,[...secrets,customReason,"netflix","192.0.2.1"]);
  await api("servers/" + node.id, {method:"DELETE"});
  for (const {token} of created) assert.deepEqual(await read(token,404), expired);
  console.log("PASS scoped revocation, audit redaction and server deletion");
} finally {
  agent?.terminate();
  await close();
}
