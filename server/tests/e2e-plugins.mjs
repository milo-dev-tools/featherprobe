// Local Wrangler only. No external services are contacted by this suite.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { startLocalWorker } from "./auth-fixture.mjs";
import lock from "../src/release-lock.json" with { type:"json" };
import loadReport from "../../plugins/load/next/report.example.json" with { type:"json" };
import mediaReport from "../../plugins/media/next/report.example.json" with { type:"json" };
import previousMedia from "../../plugins/media/previous/manifest.json" with { type:"json" };
import traceReport from "../../plugins/trace/report.example.json" with { type:"json" };
import backtraceReport from "../../plugins/backtrace/report.example.json" with { type:"json" };

const mockFiles = {};
for (const [path, {tag,name}] of Object.entries(lock.files)) {
  if (!path.startsWith("/plugins/")) continue;
  const slug = path.split("/")[2];
  const folder = name.startsWith("plugin.json") ? "" : "dist/";
  mockFiles["https://github.com/milo-dev-tools/featherprobe/releases/download/" + tag + "/" + name] =
    new URL("../../plugins/" + slug + "/" + folder + name, import.meta.url);
}
const password = process.env.BASE_URL ? process.env.ADMIN_PASSWORD || "test-password-change-me" : randomUUID();
const { base, close } = process.env.BASE_URL
  ? { base:process.env.BASE_URL, close:async () => {} }
  : await startLocalWorker({ password, mockFiles });
assert(["127.0.0.1", "localhost"].includes(new URL(base).hostname));
async function login() {
  const response = await fetch(base + "/api/login", { method:"POST", redirect:"error",
    headers:{ origin:base, "content-type":"application/json" }, body:JSON.stringify({ password }) });
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie").split(";")[0];
}
let cookie;
const nodes = [], sockets = [];
const report = {...mediaReport,results:mediaReport.results.filter(row=>row.service==="netflix")};
const manifest = JSON.parse(readFileSync(new URL("../../plugins/media/manifest.json", import.meta.url)));
const request = async (path, body, status = 200, headers = {}, method = body ? "POST" : "GET") => {
  const response = await fetch(base + "/api/" + path, { method, redirect:"error", body:JSON.stringify(body),
    headers:{ cookie, origin:base, "content-type":"application/json", ...headers } });
  const data = await response.json();
  assert.equal(response.status, status, path + " " + (data.error || response.status));
  return data;
};
const send = (ws, msg) => ws.send(JSON.stringify({ protocol_version:1, ...msg }));
const waitFor = async check => {
  for (let i=0; i<100; i++) {
    if (await check()) return;
    await delay(40);
  }
  assert.fail("Timed out waiting for a plugin event");
};
const plugin = report.plugin;
const info = { capabilities:["plugins_v1"], plugins:[{ id:plugin, version:report.version, schema_version:1, enabled:true }] };
const body = { plugin, params:{ services:["netflix"] } };
const socket = async (role, headers) => {
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws/" + role, { headers });
  sockets.push(ws);
  ws.messages = [];
  ws.on("message", (msg, binary) => { if (!binary) ws.messages.push(JSON.parse(msg)); });
  await once(ws, "open");
  return ws;
};
const connect = async (n, hello = info) => {
  const ws = await socket("agent", { "x-server-id":n.id, authorization:"Bearer " + n.token });
  if (hello) send(ws, { type:"hello", hostname:n.name, arch:"x86_64", ...hello });
  return ws;
};
async function node(name) {
  const n = await request("servers", { name }, 201);
  nodes.push(n);
  n.name = name;
  n.path = "servers/" + n.id + "/plugin-runs";
  n.manage = "servers/" + n.id + "/plugins/" + plugin + "/manage";
  return n;
}
const serverOf = async n => (await request("servers")).servers.find(s => s.id === n.id);
const helloOf = async n => (await serverOf(n)).hello;

async function events(n, action) {
  const data = await request("audit?" + new URLSearchParams({
    category:"operation", server_id:n.id, action:"plugin." + action, limit:25,
  }));
  for (const event of data.events) {
    assert.equal(event.server_id, n.id);
    assert.equal(event.action, "plugin." + action);
    assert.equal(event.actor, "admin");
    assert(event.trace);
    for (const key of Object.keys(event.detail)) {
      assert(["plugin","version","from_version","duration_ms","reason"].includes(key), "unexpected plugin audit field " + key);
    }
    for (const secret of [n.token, cookie.split("=")[1], "must-never-be-audited", "netflix", "region_hint"]) {
      assert(!JSON.stringify(event).includes(secret), "sensitive data in audit trail");
    }
  }
  return data.events;
}

async function lastJob(n, action, requestId, status, reason, entry = manifest) {
  const history = await events(n, action);
  const first = history.find(e => e.status === "pending");
  assert(first?.ref, "missing plugin submission");
  const pair = history.filter(e => e.ref === first.ref).sort((a,b) => a.id - b.id);
  assert.deepEqual(pair.map(e => e.status), ["pending",status]);
  const final = pair[1];
  assert(!JSON.stringify(history).includes(requestId), "Agent control ID in audit trail");
  assert.equal(final.trace, first.trace);
  assert.equal(final.server_name, n.name);
  assert.equal(final.detail.plugin, entry.id);
  assert.equal(final.detail.version, entry.version);
  assert.equal(final.detail.reason, reason);
  assert(final.detail.duration_ms >= 0);
  return final;
}

const managed = { ...info, capabilities:["plugins_v1", "plugin_manage_v1"] };
const disabled = { ...managed, plugins:[{ ...info.plugins[0], enabled:false }] };
const uninstall = { action:"uninstall", confirm:true };
const installable = { capabilities:[...managed.capabilities, "plugin_install_v1"], plugins:[] };
const install = { action:"install" }, update = { action:"update" };

// Wait for preceding frames on this socket before testing a rejected reply.
async function flush(ws) {
  const ts = Date.now();
  send(ws, { type:"ping", ts });
  await waitFor(() => ws.messages.some(m => m.type === "pong" && m.ts === ts));
}

async function dispatch(n, ws, body, arch) {
  const job = await request(n.manage, body, 202);
  assert(!("audit_id" in job));
  assert.equal(job.status, "pending");
  assert.equal(job.action, body.action);
  assert.match(job.request_id, /^[0-9a-f-]{36}$/i);
  const frame = () => ws.messages.find(m => m.request_id === job.request_id);
  await waitFor(frame);
  assert.deepEqual(frame(), {
    type:"plugin_manage", protocol_version:1, request_id:job.request_id,
    plugin, version:report.version, action:job.action,
    ...(arch ? {release:manifest.artifacts["linux-" + arch]} : {}),
  });
  return {
    node:n, url:n.manage + "/" + job.request_id,
    ack:{ type:"plugin_managed", request_id:job.request_id, plugin, action:job.action, ok:true },
  };
}

async function complete(browser, n, ws, job, inventory) {
  send(ws, { ...job.ack, ...inventory });
  const event = () => browser.messages.find(m => m.type === "plugins_updated" && m.request_id === job.ack.request_id);
  await waitFor(event);
  assert.equal(event().server_id, n.id);
  assert.equal(event().action, job.ack.action);
  assert.deepEqual(event().hello.plugins, inventory.plugins);
  assert.deepEqual((await helloOf(n)).plugins, inventory.plugins);
  assert.equal((await request(job.url)).status, "succeeded");
  const result = await lastJob(n, job.ack.action, job.ack.request_id, "success");
  if (job.ack.action === "update") assert.equal(result.detail.from_version, previousMedia.version);
}

async function testInstallation() {
  const n = await node("install"), arm = await node("update"), unsupported = await node("unsupported");
  const ws = await connect(n, installable);
  const peer = await connect(arm, { ...installable, arch:"aarch64" });
  const legacy = await connect(unsupported, { ...installable, arch:"riscv64" });
  const browser = await socket("browser", { cookie });
  const inventory = (enabled, version = manifest.version) => ({
    ...installable, plugins:[{ ...info.plugins[0], version, enabled }],
  });
  const failed = async (socket, job, state, code, diagnostic) => {
    send(socket, { ...job.ack, ...state, ...(code ? { ok:false, code, diagnostic, retained_version:"9.9.9" } : {}) });
    await flush(socket);
    const result = await request(job.url);
    assert.equal(result.status, "failed");
    assert.equal(result.code, code || "invalid_report");
    assert.equal(result.diagnostic, diagnostic);
    assert.equal(result.retained_version, code && job.ack.action === "update" ? previousMedia.version : undefined);
    await lastJob(job.node, job.ack.action, job.ack.request_id, "failed", result.code);
  };

  await flush(legacy);
  assert.equal((await request(unsupported.manage, install, 409)).error, "unsupported_arch");
  await request(n.manage, install, 401, { cookie:"" });
  await request(n.manage, install, 403, { origin:"https://example.invalid" });
  for (const missing of installable.capabilities) {
    send(ws, { type:"plugins_updated", plugins:[], capabilities:installable.capabilities.filter(c => c !== missing) });
    await flush(ws);
    assert.equal((await request(n.manage, install, 409)).error, "install_disabled");
  }
  send(ws, { type:"plugins_updated", ...installable });
  await flush(ws);
  for (const extra of [{ confirm:true }, { arch:"aarch64" }, { url:"https://example.invalid" },
    { version:"0.0.1" }, { release:manifest.artifacts["linux-x86_64"] }]) {
    await request(n.manage, { ...install, ...extra }, 400);
    await request(n.manage, { ...update, ...extra }, 400);
  }
  assert.equal((await request(n.manage, update, 409)).error, "not_installed");
  assert(!ws.messages.some(m => m.type === "plugin_manage"));
  for (const code of ["download_failed", "verification_failed", "install_failed"]) {
    await failed(ws, await dispatch(n, ws, install, "x86_64"), installable, code,
      code === "download_failed" ? "cdn_tls" : undefined);
    assert.deepEqual((await helloOf(n)).plugins, []);
  }
  // A new installation must arrive disabled and at the signed release version.
  for (const invalid of [inventory(true), inventory(false, previousMedia.version)]) {
    await failed(ws, await dispatch(n, ws, install, "x86_64"), invalid);
    assert.deepEqual((await helloOf(n)).plugins, []);
  }
  const job = await dispatch(n, ws, install, "x86_64");
  assert.equal((await request(n.manage, install, 409)).error, "busy");
  assert.equal((await request(n.path, body, 409)).error, "busy");
  await complete(browser, n, ws, job, inventory(false));
  assert.equal((await request(n.manage, install, 409)).error, "already_installed");
  assert.equal((await request(n.manage, update, 409)).error, "already_current");
  assert.equal((await request(n.path, body, 409)).error, "disabled");
  console.log("PASS install permissions, signed x86_64 release, failure handling and disabled first install");

  for (const version of ["999.0.0", "not-a-version"]) {
    send(peer, { type:"plugins_updated", ...inventory(true, version) });
    await flush(peer);
    assert.equal((await request(arm.manage, update, 409)).error, "unsupported_version");
  }
  for (const enabled of [false, true]) {
    // Only hello may choose the architecture. Later inventory frames cannot switch it.
    send(peer, { type:"plugins_updated", arch:"x86_64", ...inventory(enabled, previousMedia.version) });
    await flush(peer);
    const old = (await helloOf(arm)).plugins[0];
    assert.equal(old.version, previousMedia.version);
    assert.equal(old.update_available, true);
    assert.equal((await request(arm.manage, install, 409)).error, "already_installed");
    await failed(peer, await dispatch(arm, peer, update, "aarch64"), inventory(enabled, previousMedia.version),
      "verification_failed", "digest_mismatch");
    assert.deepEqual((await helloOf(arm)).plugins[0], old);
    await failed(peer, await dispatch(arm, peer, update, "aarch64"), inventory(!enabled));
    assert.deepEqual((await helloOf(arm)).plugins[0], old);
    await complete(browser, arm, peer, await dispatch(arm, peer, update, "aarch64"), inventory(enabled));
  }
  console.log("PASS signed ARM64 update, downgrade prevention and preserved enablement");

  // Reuse the run timeout below. An install must outlive the ordinary 12s
  // management deadline, without making this suite wait out all 60 seconds.
  const replacement = await connect(unsupported, { ...installable, arch:"aarch64" });
  await flush(replacement);
  const slow = await dispatch(unsupported, replacement, install, "aarch64");
  return async () => {
    assert.equal((await request(slow.url)).status, "pending");
    await complete(browser, unsupported, replacement, slow, inventory(false));
    browser.close();
  };
}

async function testManagement() {
  const n = await node("manage"), other = await node("manage-other");
  const stop = { action:"disable" }, start = { action:"enable" };
  assert.equal((await request(n.manage, stop, 409)).error, "offline");
  const ws = await connect(n), peer = await connect(other, managed);
  await waitFor(async () => (await helloOf(n))?.plugins[0]?.enabled);
  assert.equal((await request(n.manage, stop, 409)).error, "management_disabled");
  send(ws, { type:"plugins_updated", ...managed, plugins:[] });
  await waitFor(async () => (await helloOf(n)).capabilities.includes("plugin_manage_v1"));
  assert.equal((await request(n.manage, start, 409)).error, "not_installed");
  assert.equal((await request(n.manage, install, 409)).error, "install_disabled");
  assert((await events(n, "install")).some(e => e.status === "denied" && e.detail.reason === "install_disabled"));
  send(ws, { type:"plugins_updated", ...managed });
  await waitFor(async () => (await helloOf(n)).plugins[0]?.enabled);
  await request(n.manage, uninstall, 401, { cookie:"" });
  await request(n.manage, uninstall, 403, { origin:"https://example.invalid" });
  assert.equal((await request(n.manage, start, 409)).error, "already_enabled");
  for (const bad of [{ action:"uninstall" }, { action:"uninstall", confirm:false }, { action:"uninstall", confirm:"true" },
    { action:"other" }, { ...uninstall, path:"other" }, { ...stop, command:"other" }]) {
    await request(n.manage, bad, 400);
  }
  assert.equal(ws.messages.length, 0);

  // Running a check and managing its binary must be mutually exclusive.
  const run = await request(n.path, body, 202);
  assert.equal((await request(n.manage, stop, 409)).error, "busy");
  send(ws, { type:"plugin_result", run_id:run.run_id, report });
  const saved = n.path + "/" + run.run_id;
  await waitFor(async () => (await request(saved)).fresh);
  const browser = await socket("browser", { cookie });
  const off = await dispatch(n, ws, stop);
  assert.equal((await request(n.path, body, 409)).error, "busy");
  assert.equal((await request(n.manage, uninstall, 409)).error, "busy");
  await request(off.url, undefined, 401, { cookie:"" });
  await request(other.manage + "/" + off.ack.request_id, undefined, 404);
  await request(n.path + "/" + off.ack.request_id + "/cancel", {}, 404);
  await request(n.manage + "/" + run.run_id, undefined, 404);
  send(peer, { ...off.ack, ...disabled });
  await flush(peer);
  send(ws, { ...off.ack, action:"uninstall", ...info, plugins:[] });
  await flush(ws);
  assert.equal((await request(off.url)).status, "pending");
  assert((await helloOf(other)).plugins[0].enabled);
  assert((await helloOf(n)).plugins[0].enabled);
  await complete(browser, n, ws, off, disabled);
  assert.equal((await request(n.manage, stop, 409)).error, "already_disabled");
  assert.equal((await request(saved)).fresh, false);
  assert.equal((await request(n.path, body, 409)).error, "disabled");
  const on = await dispatch(n, ws, start);
  await complete(browser, n, ws, on, managed);
  const remove = await dispatch(n, ws, uninstall);
  send(ws, { ...off.ack, ...disabled }); // Late duplicate cannot roll back the re-enable.
  await flush(ws);
  assert((await helloOf(n)).plugins[0].enabled);
  assert.equal((await request(remove.url)).status, "pending");
  await complete(browser, n, ws, remove, { ...info, plugins:[] });
  browser.close();
  assert.equal((await request(n.path, body, 409)).error, "not_installed");
  assert.equal((await request(n.path)).latest.run_id, run.run_id);
  console.log("PASS management authorization, confirmation, ownership, exclusivity, cache and lifecycle");

  const inconsistent = await dispatch(other, peer, stop);
  send(peer, { ...inconsistent.ack, ...managed }); // Agent claimed success but Media remains enabled.
  await waitFor(async () => (await request(inconsistent.url)).code === "invalid_report");
  assert((await helloOf(other)).plugins[0].enabled);
  const refused = await dispatch(other, peer, stop);
  send(peer, { ...refused.ack, ...managed, ok:false, code:"policy_denied" });
  await waitFor(async () => (await request(refused.url)).status === "failed");
  assert.equal((await request(refused.url)).code, "policy_denied");
  await lastJob(other, "disable", refused.ack.request_id, "denied", "policy_denied");
  const interrupted = await dispatch(other, peer, stop);
  const reconnected = await connect(other, managed);
  await waitFor(async () => (await request(interrupted.url)).code === "offline");
  send(reconnected, { ...interrupted.ack, ...disabled });
  await flush(reconnected);
  assert.equal((await request(interrupted.url)).status, "failed");
  await lastJob(other, "disable", interrupted.ack.request_id, "failed", "offline");
  assert((await helloOf(other)).plugins[0].enabled);
  // Leave a management action pending through the existing run timeout test.
  return dispatch(other, reconnected, stop);
}

async function checkGenericAssets(directory, pluginId) {
  const entry = directory.plugins.find(p => p.id === pluginId);
  const { id, version, descriptor_sha256 } = entry;
  assert(directory.supported.includes(id));
  const prefix = base + "/plugins/" + id.slice("nodepulse-".length) + "/" + version + "/";
  const file = async name => {
    const res = await fetch(prefix + name, {redirect:"error"});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-store");
    return Buffer.from(await res.arrayBuffer());
  };
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  const raw = await file("plugin.json");
  assert.equal(digest(raw), descriptor_sha256);
  assert.match((await file("plugin.json.sig")).toString(), /^[0-9a-f]{128}\n?$/);
  const { manifest: inner, ...outer } = JSON.parse(raw);
  assert.deepEqual(entry, {...inner,...outer,descriptor_sha256});
  for (const platform of ["linux-x86_64","linux-aarch64"]) {
    const bytes = await file(id + "-" + platform);
    assert.equal(bytes.length, entry.artifacts[platform].bytes);
    assert.equal(digest(bytes), entry.artifacts[platform].sha256);
  }
  return entry;
}

async function testRoute(entry, sample, defaults, invalid, oldVersion) {
  const { id, version, descriptor_sha256 } = entry;
  const n = await node(id);
  const hello = {
    capabilities:[...installable.capabilities, "plugin_generic_v1"],
    agent_version:entry.metadata.min_agent_version,
    plugins:[{id, version, schema_version:1, enabled:true, descriptor_sha256}],
  };
  if (oldVersion) {
    const old = await connect(n, {...hello,agent_version:oldVersion});
    await flush(old);
    assert.equal((await request(n.path, {plugin:id}, 409)).error, "unsupported_version");
    assert(!old.messages.some(m => m.type === "plugin_run"));
  }
  const ws = await connect(n, hello);
  await flush(ws);
  for (const params of invalid) {
    assert.equal((await request(n.path, {plugin:id, params}, 400)).error, "invalid_params");
  }
  assert(!ws.messages.some(m => m.type === "plugin_run"));
  const {run_id} = await request(n.path, {plugin:id}, 202);
  const frame = () => ws.messages.find(m => m.run_id === run_id);
  await waitFor(frame);
  assert.deepEqual(frame(), {type:"plugin_run",protocol_version:1,run_id,plugin:id,version,
    descriptor_sha256, params:defaults, timeout_sec:entry.limits.timeout_sec});
  send(ws, {type:"plugin_result", run_id, report:sample});
  await flush(ws);
  const cached = await request(n.path, {plugin:id});
  assert(cached.cached && cached.fresh);
  assert.deepEqual(cached.report, sample);
  const event = await lastJob(n, "run", run_id, "success", undefined, entry);
  const audit = JSON.stringify(event.detail);
  assert(!sample.results.some(r => r.address && audit.includes(r.address)));
  console.log("PASS", id, "assets, presets, dispatch, partial path report, cache and audit");
}

async function testGeneric() {
  const directory = await request("plugins");
  const trace = await checkGenericAssets(directory, traceReport.plugin);
  assert.deepEqual(trace.permissions, ["network.https"]);
  await testRoute(trace, traceReport, {target:"cloudflare",ip:"4",max_hops:24,timeout_ms:800},
    [{target:"127.0.0.1"}, {port:443}, {ip:"both"}, {max_hops:33}, {timeout_ms:"800"}]);
  const backtrace = await checkGenericAssets(directory, backtraceReport.plugin);
  assert.deepEqual(backtrace.permissions, ["network.icmp"]);
  assert.equal(backtrace.metadata.min_agent_version, "0.7.0");
  const targets = ["bj_ct","sh_ct","gz_ct","cd_ct","bj_cu","sh_cu","gz_cu","cd_cu",
    "bj_cm","sh_cm","gz_cm","cd_cm","cd_edu"];
  assert.deepEqual(backtrace.parameters.targets.choices, targets);
  await testRoute(backtrace, backtraceReport, {targets,max_hops:30,timeout_ms:600},
    [{targets:[]}, {targets:["127.0.0.1"]}, {targets:["bj_ct","bj_ct"]}, {targets:"bj_ct"},
      {address:"127.0.0.1"}, {max_hops:0}, {max_hops:31}, {timeout_ms:99}, {timeout_ms:801}], "0.6.0");
  const load = await checkGenericAssets(directory, loadReport.plugin);
  const { id, version, descriptor_sha256 } = load;
  assert.equal(version,loadReport.version);
  assert.equal(load.metadata.min_agent_version,"0.5.0");
  assert.deepEqual(load.permissions,["system.read"]);
  const n = await node("generic");
  const manage = "servers/" + n.id + "/plugins/" + id + "/manage";
  const caps = [...installable.capabilities, "plugin_generic_v1"];
  const hello = { ...installable, capabilities:caps, agent_version:load.metadata.min_agent_version,
    arch:"aarch64", plugins:info.plugins };
  const row = { id, version, schema_version:1, enabled:true, descriptor_sha256 };
  const state = item => ({ capabilities:caps, plugins:item ? [...info.plugins,item] : info.plugins });
  const query = { plugin:id, params:{seconds:1,processes:"top"} };
  const wrong = "f".repeat(64);
  // Neither a later inventory nor an arbitrary version string opts an old
  // connection into the generic path. Media still works there.
  for (const patch of [{capabilities:installable.capabilities}, {agent_version:"0.4.99"}, {agent_version:"0.9.x"}]) {
    const old = await connect(n, {...hello,...patch});
    send(old, { type:"plugins_updated", ...state(row), agent_version:"99.0.0" });
    await flush(old);
    assert.equal((await request(manage, install, 409)).error, "unsupported_version");
    assert.equal((await request(n.path, query, 409)).error, "unsupported_version");
    assert(!old.messages.some(m => m.type === "plugin_manage" || m.type === "plugin_run"));
  }
  const ws = await connect(n, {...hello,plugins:undefined});
  await flush(ws);
  assert.equal((await request(manage, install, 409)).error, "inventory_pending");
  send(ws, {type:"plugins_updated", ...state(row), capabilities:caps.filter(c => c !== "plugin_install_v1")});
  await flush(ws);
  assert.equal((await request(manage, {action:"disable"}, 409)).error, "install_disabled");
  assert.equal((await request(manage, uninstall, 409)).error, "install_disabled");
  const inventory = async item => {
    send(ws, { type:"plugins_updated", ...state(item), arch:"x86_64" });
    await flush(ws);
  };
  await inventory();
  await request(manage, {...install, descriptor_sha256}, 400);
  const dup = await fetch(base + "/api/" + manage, {method:"POST",
    headers:{cookie, origin:base, "content-type":"application/json"},
    body:'{"action":"uninstall","action":"install"}'});
  assert.equal(dup.status, 400);
  assert(!ws.messages.some(m => m.type === "plugin_manage"));
  const dispatchGeneric = async (command, item, failure) => {
    const {request_id} = await request(manage, command, 202);
    const frame = () => ws.messages.find(m => m.request_id === request_id);
    await waitFor(frame);
    assert.deepEqual(frame(), {
      type:"plugin_manage", protocol_version:1, request_id, plugin:id, version, action:command.action,
      descriptor_sha256, ...(["install","update"].includes(command.action) ? {release:load.artifacts["linux-aarch64"]} : {}),
    });
    send(ws, {type:"plugin_managed", request_id, plugin:id, version, action:command.action, ok:true, ...state(item)});
    await flush(ws);
    const result = await request(manage + "/" + request_id);
    assert.equal(result.status, failure ? "failed" : "succeeded");
    assert.equal(result.code, failure);
    await lastJob(n, command.action, request_id, failure ? "failed" : "success", failure, load);
    if (!failure) assert.deepEqual((await helloOf(n)).plugins, state(item).plugins);
  };
  const off = {...row, enabled:false};
  await dispatchGeneric(install, {...off, descriptor_sha256:wrong}, "verification_failed");
  await dispatchGeneric(install, off);
  assert.equal((await request(n.path, query, 409)).error, "disabled");
  await dispatchGeneric({action:"enable"}, row);
  const previous = readFileSync(new URL("../public/plugins/load/0.1.0/plugin.json",import.meta.url));
  await inventory({...row, version:"0.1.0", descriptor_sha256:createHash("sha256").update(previous).digest("hex")});
  assert.equal((await helloOf(n)).plugins[1].update_available, true);
  await dispatchGeneric(update, row);
  await inventory({...row, descriptor_sha256:wrong});
  assert.equal((await request(n.path, query, 409)).error, "verification_failed");
  assert.equal((await request(manage, {action:"disable"}, 409)).error, "verification_failed");
  await inventory(row);
  await request(n.path, {...query, descriptor_sha256}, 400);
  for (const params of [{windows:["15","1"]},{path:"other"},{seconds:"1"},{seconds:0},{seconds:3},
      {processes:true},{processes:"all"}]) {
    await request(n.path, {plugin:id,params}, 400);
  }
  const job = await request(n.path, {plugin:id}, 202);
  const {run_id} = job;
  assert.equal(job.descriptor_sha256, descriptor_sha256);
  const frame = () => ws.messages.find(m => m.run_id === run_id);
  await waitFor(frame);
  assert.deepEqual(frame(), {type:"plugin_run",protocol_version:1,run_id,plugin:id,version,
    descriptor_sha256, params:query.params, timeout_sec:load.limits.timeout_sec});
  assert.equal((await request(n.path, query, 202)).run_id, run_id);
  assert.equal((await request(n.path, body, 409)).error, "busy");
  send(ws, {type:"plugin_started",run_id,plugin:id,version});
  const results = loadReport.results;
  send(ws, {type:"plugin_result",run_id,report:loadReport});
  await flush(ws);
  const cached = await request(n.path, query);
  assert(cached.fresh && cached.cached);
  assert.deepEqual(cached.report.results, results);
  assert.equal(cached.expires_at - cached.finished_at, load.cache_ttl_sec*1000);
  const event = await lastJob(n, "run", run_id, "success", undefined, load);
  assert(!results.some(r => r.name && JSON.stringify(event.detail).includes(JSON.stringify(r.name))));
  assert.equal((await request(n.path)).latest, null);
  assert.equal((await request(n.path + "?plugin=" + id)).latest.run_id, run_id);
  await inventory({...row, descriptor_sha256:wrong});
  await inventory(row);
  assert.equal((await request(n.path + "/" + run_id)).fresh, false);
  await dispatchGeneric({action:"disable"}, off);
  await dispatchGeneric(uninstall);
  assert.deepEqual((await helloOf(n)).plugins, info.plugins);
  const mediaRun = await request(n.path, body, 202);
  await waitFor(() => ws.messages.some(m => m.run_id === mediaRun.run_id));
  assert(!("descriptor_sha256" in ws.messages.find(m => m.run_id === mediaRun.run_id)));
  send(ws, {type:"plugin_result", run_id:mediaRun.run_id, report});
  await flush(ws);
  assert.equal((await request(n.path)).latest.status, "succeeded");
  console.log("PASS generic signed catalog assets, negotiated lifecycle, digest binding, run, cache and Media coexistence");

  const summaryNode = await node("diagnostics-summary");
  const summaryAgent = await connect(summaryNode, {...hello,...state(row)});
  await flush(summaryAgent);
  const summary = {plugin:id,params:{seconds:2,processes:"summary"}};
  const summaryJob = await request(summaryNode.path,summary,202);
  const summaryFrame = () => summaryAgent.messages.find(m => m.run_id === summaryJob.run_id);
  await waitFor(summaryFrame);
  assert.deepEqual(summaryFrame().params,summary.params);
  const minimal = results.filter(r=>r.rank===0).map(r => {
    if (["visible","truncated"].includes(r.kind)) return {...r,value:null};
    if (r.kind==="disk_sample_ms") return {...r,value:summary.params.seconds*1000+1};
    return r;
  });
  const summaryReport = {...loadReport,duration_ms:2018,results:minimal};
  send(summaryAgent,{type:"plugin_result",run_id:summaryJob.run_id,report:summaryReport});
  await flush(summaryAgent);
  const snapshot = await request(summaryNode.path,summary);
  assert(snapshot.cached && snapshot.fresh);
  assert.deepEqual(snapshot.report.results,minimal);
  console.log("PASS diagnostics default rankings, summary-only collection and audit privacy");

  for (const change of ["order","duplicate","descriptor","summary-leak"]) {
    const other = await node("bad-generic-" + change);
    const agent = await connect(other, {...hello, ...state(row)});
    await flush(agent);
    const {run_id} = await request(other.path, change === "summary-leak" ? summary : query, 202);
    if (change === "descriptor") send(agent, {type:"plugins_updated", ...state({...row, descriptor_sha256:wrong})});
    const report = change === "summary-leak" ? {...summaryReport,results:[...minimal,...results.filter(r=>r.rank>0)]} :
      change === "order" ? {...loadReport,results:[results[1],results[0],...results.slice(2)]} : loadReport;
    const raw = JSON.stringify({type:"plugin_result",protocol_version:1,run_id,report});
    agent.send(change === "duplicate" ? raw.replace('"rank":', '"rank":0,"rank":') : raw);
    await flush(agent);
    const result = await request(other.path + "/" + run_id);
    assert.equal(result.status, "failed");
    assert.equal(result.code, change === "descriptor" ? "verification_failed" : "invalid_report");
    assert.equal(result.report, null);
  }
  console.log("PASS rejection of reordered rows, duplicate keys, stale descriptors and process data in summaries");
}

try {
  if (!process.env.BASE_URL) {
    // An unmocked GitHub URL must fail closed even if public/ has a local copy.
    const agent = base + "/agent/nodepulse-agent-x86_64";
    assert.equal((await fetch(agent, {method:"POST"})).status, 405);
    assert.equal((await fetch(agent, {redirect:"error"})).status, 502);
  }
  cookie = await login();
  await request("plugins", undefined, 401, { cookie:"" });
  await testGeneric();
  const [media] = (await request("plugins")).plugins;
  assert.equal(media.id, plugin);
  assert.equal(media.version, manifest.version);
  for (const arch of ["x86_64", "aarch64"]) {
    const file = "nodepulse-media-linux-" + arch;
    const response = await fetch(base + "/plugins/media/" + file, { redirect:"error" });
    assert.equal(response.status, 200);
    const bytes = await response.arrayBuffer();
    const release = media.artifacts["linux-" + arch];
    assert.deepEqual(release, manifest.artifacts["linux-" + arch]);
    assert.match(release.signature, /^[0-9a-f]{128}$/);
    assert.equal(bytes.byteLength, release.bytes);
    assert.equal(createHash("sha256").update(Buffer.from(bytes)).digest("hex"), release.sha256);
  }
  const a = await node("store-a"), b = await node("store-b");
  assert.equal((await request(a.path, body, 409)).error, "offline");
  const wa = await connect(a, {});
  const wb = await connect(b);
  await waitFor(async () => (await helloOf(a))?.hostname === a.name);
  assert.equal((await request(a.path, body, 409)).error, "unsupported_version");
  send(wa, { type:"plugins_updated", ...info, plugins:[] });
  await waitFor(async () => (await helloOf(a))?.capabilities?.length);
  assert.equal((await request(a.path, body, 409)).error, "not_installed");
  assert(Number.isSafeInteger((await helloOf(a)).plugins_reported_at));
  assert.deepEqual((await helloOf(a)).plugins, []);
  send(wa, { type:"plugins_updated", ...info, plugins:[{ ...info.plugins[0], enabled:false }] });
  await waitFor(async () => (await helloOf(a)).plugins[0]?.enabled === false);
  assert.equal((await request(a.path, body, 409)).error, "disabled");
  send(wa, { type:"plugins_updated", ...info });
  await waitFor(async () => (await helloOf(a)).plugins[0]?.enabled);
  await request(a.path, body, 403, { origin:"https://example.invalid" });
  for (const params of [{jobs:4},{services:[]},{services:["netflix","netflix"]},{ip:"localhost"},
    {services:["other"]},{timeout:1.5},{path:"/bin/false"},null]) await request(a.path, {plugin,params}, 400);
  await request(a.path, {...body, command:"must-never-be-audited"}, 400);
  assert.equal(wa.messages.length, 0);
  console.log("PASS catalog, artifacts, auth, agent capabilities and parameter checks");

  const run = await request(a.path, body, 202);
  assert(!("audit_id" in run));
  const path = a.path + "/" + run.run_id;
  await waitFor(() => wa.messages.length);
  assert.equal(wa.messages[0].type, "plugin_run");
  assert.equal(wa.messages[0].timeout_sec, 23);
  assert.equal((await request(a.path, body, 202)).run_id, run.run_id);
  assert.equal((await request(a.path, {plugin}, 409)).error, "busy");
  await request(b.path + "/" + run.run_id, undefined, 404);
  await request(b.path + "/" + run.run_id + "/cancel", {}, 404);
  const result = { type:"plugin_result", run_id:run.run_id, report };
  send(wb, result);
  send(wa, { type:"plugin_started", run_id:run.run_id, plugin, version:media.version });
  await waitFor(async () => (await request(path)).status === "running");
  send(wa, result);
  await waitFor(async () => (await request(path)).status === "succeeded");
  const cached = await request(a.path, body);
  assert(cached.cached && cached.fresh);
  assert(!("audit_id" in cached));
  assert.deepEqual(cached.report, report);
  assert.equal(cached.expires_at - cached.finished_at, 300000);
  await request(a.path, {...body, refresh:true}, 429);
  await lastJob(a, "run", run.run_id, "success");
  const checks = await events(a, "run");
  assert.equal(checks.filter(e => e.status === "pending").length, 1);
  assert.equal(checks.filter(e => e.status === "success").length, 1);
  assert(checks.some(e => e.status === "limited"));
  assert.equal(wa.messages.length, 1);
  const replacement = await connect(a, null);
  await waitFor(async () => !(await request(path)).fresh);
  assert.equal((await serverOf(a)).plugins_pending, true);
  assert.equal((await request(a.path, body, 409)).error, "unsupported_version");
  send(replacement, {type:"hello", capabilities:info.capabilities});
  await waitFor(async () => !(await serverOf(a)).plugins_pending);
  assert.equal((await request(a.path, body, 409)).error, "inventory_pending");
  send(replacement, {type:"plugins_updated", ...info});
  await waitFor(async () => (await helloOf(a)).plugins[0]?.enabled);
  const inventoryTime = (await helloOf(a)).plugins_reported_at;
  replacement.close();
  await waitFor(async () => !(await serverOf(a)).online);
  assert.equal((await helloOf(a)).plugins_reported_at, inventoryTime);
  assert.deepEqual((await helloOf(a)).plugins, info.plugins);
  console.log("PASS dispatch, deduplication, ownership, cache, reconnect and refresh limits");

  const second = await request(b.path, body, 202);
  send(wb, { ...result, run_id:second.run_id, report:{...report, results:[report.results[0],report.results[0]]} });
  await waitFor(async () => (await request(b.path)).latest.code === "invalid_report");
  await lastJob(b, "run", second.run_id, "failed", "invalid_report");
  const finishSlowInstall = await testInstallation();
  const unanswered = await testManagement();
  for (const action of ["cancel","disconnect","timeout"]) {
    const n = await node("store-" + action);
    const ws = await connect(n);
    await waitFor(async () => (await helloOf(n))?.plugins?.length);
    const job = await request(n.path, {plugin,params:{ ip:"4", services:["netflix"],timeout:1 }}, 202);
    const url = n.path + "/" + job.run_id;
    if (action === "cancel") {
      const operator = await login();
      await request(url + "/cancel", {}, 200, { cookie:operator });
      await request(url + "/cancel", {}, 200, { cookie:operator }); // idempotent
      await waitFor(() => ws.messages.some(m => m.type === "plugin_cancel"));
      send(ws, { ...result, run_id:job.run_id });
      assert.equal((await request(url)).status, "cancelled");
      const final = await lastJob(n, "run", job.run_id, "cancelled", "cancelled");
      const cancellations = await events(n, "cancel");
      assert.equal(cancellations.length, 1);
      assert.equal(cancellations[0].status, "success");
      assert.equal(cancellations[0].ref, final.ref);
      assert.notEqual(cancellations[0].trace, final.trace);
    } else if (action === "disconnect") {
      ws.close();
      await waitFor(async () => (await request(url)).code === "offline");
      await lastJob(n, "run", job.run_id, "failed", "offline");
    } else {
      await delay(21500);
      assert.equal((await request(url)).status, "timed_out");
      await lastJob(n, "run", job.run_id, "expired", "timeout");
    }
  }
  const expired = await request(unanswered.url);
  assert.equal(expired.status, "failed");
  assert.equal(expired.code, "timeout");
  await lastJob(unanswered.node, "disable", unanswered.ack.request_id, "expired", "timeout");
  await finishSlowInstall();
  console.log("PASS management failure, connection replacement and timeout");
  console.log("PASS invalid report, cancel, late result, disconnect and timeout");
  const removed = await node("pending-at-removal");
  await connect(removed);
  await waitFor(async () => (await helloOf(removed))?.plugins?.length);
  const activeRun = await request(removed.path, body, 202);
  await request("servers/" + removed.id, { name:"renamed" }, 200, {}, "PATCH");
  await request("servers/" + removed.id, undefined, 200, {}, "DELETE");
  nodes.splice(nodes.indexOf(removed), 1);
  await lastJob(removed, "run", activeRun.run_id, "cancelled", "server_deleted");
  console.log("PASS audit correlation, attribution, redaction, deduplication and deleted-node snapshots");
} finally {
  for (const ws of sockets) ws.close();
  try {
    for (const n of nodes) await request("servers/" + n.id, undefined, 200, {}, "DELETE");
  } finally {
    await close();
  }
}
