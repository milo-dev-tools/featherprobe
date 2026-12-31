// npm run test:e2e starts an isolated local Wrangler instance by default.
// To target an existing empty throwaway Hub explicitly, set BASE_URL to its
// loopback HTTP origin, NP_TEST_ISOLATED=1 and ADMIN_PASSWORD.
import WebSocket from "ws";
import { authenticator, testTarget } from "./auth-fixture.mjs";

const EXPECT_NET = process.env.EXPECT_NET === "1";
const net = { country: "JP", city: "Tokyo", ip: "203.0.113.7", asn: 64500, asOrganization: "Example ISP", colo: "NRT" };
const { base: BASE, password: PASSWORD, close } = await testTarget({
  vars: EXPECT_NET ? { NP_SIMULATE_NET: JSON.stringify(net) } : {},
});
const fetch = (url, init) => globalThis.fetch(url, { ...init, redirect: "error" });
const WS_BASE = BASE.replace(/^http/, "ws");
const RUN = Math.random().toString(36).slice(2, 8);
const sid = (n) => `term-${RUN}-${String(n).padStart(4, "0")}`;

let passed = 0;
function ok(cond, label) {
  if (!cond) throw new Error(`ASSERT FAILED: ${label}`);
  passed++;
  console.log(`  ok ${passed} - ${label}`);
}

// Message queue with predicate waiters, for both text JSON and binary frames.
class WsClient {
  constructor(ws) {
    this.ws = ws;
    // Some scenarios span several real TOTP windows. Keep local dev sockets
    // alive without sending extra application-level messages to the Hub.
    const ping = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 10_000);
    ws.once("close", (code) => { clearInterval(ping); this.closeCode = code; });
    this.queue = [];
    this.waiters = [];
    ws.on("message", (data, isBinary) => {
      const msg = { data, isBinary, json: null };
      if (!isBinary) { try { msg.json = JSON.parse(data.toString()); } catch { /* keep raw */ } }
      const i = this.waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) { const [w] = this.waiters.splice(i, 1); w.resolve(msg); }
      else this.queue.push(msg);
    });
  }
  static connect(url, headers = {}) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      ws.once("open", () => resolve(new WsClient(ws)));
      ws.once("error", reject);
    });
  }
  waitFor(pred, label, timeoutMs = 8000) {
    const i = this.queue.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(
        `timeout waiting for: ${label}; queued: ${JSON.stringify(this.queue.map((m) => m.isBinary ? `bin:${parseTermFrame(m.data).session_id}:${parseTermFrame(m.data).payload.toString().slice(0, 40)}` : m.json?.type))}`)), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => { clearTimeout(timer); resolve(m); } });
    });
  }
  sendJson(obj) {
    if (this.ws.readyState !== WebSocket.OPEN) throw Error("WebSocket closed before " + obj.type + ", code " + this.closeCode);
    this.ws.send(JSON.stringify(obj));
  }
  sendBinary(buf) { this.ws.send(buf); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// Binary terminal frame: [version=1][flags][sid_len][session_id][payload]
function termFrame(sid, payload, flags = 0) {
  const sidBuf = Buffer.from(sid);
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([Buffer.from([1, flags, sidBuf.length]), sidBuf, data]);
}
function parseTermFrame(buf) {
  const sidLen = buf[2];
  return {
    flags: buf[1],
    session_id: buf.subarray(3, 3 + sidLen).toString(),
    payload: buf.subarray(3 + sidLen),
  };
}
const isTermFrame = (sid, text) => (m) => {
  if (!m.isBinary) return false;
  const f = parseTermFrame(m.data);
  return f.session_id === sid && (text === undefined || f.payload.toString().includes(text));
};

async function main() {
  console.log(`FeatherProbe e2e against ${BASE}`);

  // Panel + assets are served same-origin.
  const home = await fetch(`${BASE}/`);
  ok(home.status === 200 && (await home.text()).includes("FeatherProbe"), "GET / serves panel HTML");
  const xterm = await fetch(`${BASE}/vendor/xterm.js`);
  ok(xterm.status === 200, "GET /vendor/xterm.js served locally (no CDN)");

  // Auth: unauthenticated API rejected, wrong password rejected, login sets cookie.
  ok((await fetch(`${BASE}/api/servers`)).status === 401, "GET /api/servers without session -> 401");
  const bad = await fetch(`${BASE}/api/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "wrong-password" }),
  });
  ok(bad.status === 401, "POST /api/login with wrong password -> 401");
  const login = await fetch(`${BASE}/api/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  ok(login.status === 200, "POST /api/login with ADMIN_PASSWORD -> 200");
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  ok(cookie.startsWith("fp_session="), "login sets fp_session cookie");
  ok(/httponly/i.test(login.headers.get("set-cookie") || ""), "session cookie is HttpOnly");
  const auth = { cookie, "content-type": "application/json" };
  const me = await (await fetch(`${BASE}/api/me`, { headers: auth })).json();
  ok(me.logged_in === true, "GET /api/me reports logged_in");
  const existing = await (await fetch(`${BASE}/api/servers`, { headers: auth })).json();
  ok(!me.telegram_enabled && existing.servers?.length === 0, "isolated Hub has no prior servers or Telegram login");

  // Create a server: plaintext token returned once, install command included.
  const createdRes = await fetch(`${BASE}/api/servers`, {
    method: "POST", headers: auth, body: JSON.stringify({ name: "e2e-vps" }),
  });
  ok(createdRes.status === 201, "POST /api/servers -> 201");
  const created = await createdRes.json();
  ok(created.id && created.token?.startsWith("fp_"), "create returns id + one-time token");
  ok(created.install_command.includes(created.id) && created.install_command.includes("install.sh"),
    "install command contains server id and install.sh");
  ok(created.terminal_enabled === false, "terminal is disabled by default");
  const serverId = created.id;

  // Browser WS connects with cookie and receives a snapshot containing the server.
  const browser = await WsClient.connect(`${WS_BASE}/ws/browser`, { cookie });
  const snapshot = await browser.waitFor((m) => m.json?.type === "snapshot", "snapshot");
  const snapServer = snapshot.json.servers.find((s) => s.id === serverId);
  ok(!!snapServer && snapServer.online === false, "browser snapshot lists new server as offline");
  ok(Array.isArray(snapshot.json.term_sessions), "snapshot includes term_sessions registry");

  // Agent with a wrong token is rejected at upgrade time.
  let rejected = false;
  try {
    await WsClient.connect(`${WS_BASE}/ws/agent`, {
      authorization: "Bearer wrong-token", "x-server-id": serverId,
    });
  } catch (e) { rejected = /401/.test(e.message); }
  ok(rejected, "agent WS with wrong token -> 401");

  // Terminal open must fail while terminal_enabled is false (checked after agent connects).
  let agent = await WsClient.connect(`${WS_BASE}/ws/agent`, {
    authorization: `Bearer ${created.token}`, "x-server-id": serverId,
  });
  const online = await browser.waitFor(
    (m) => m.json?.type === "server_online" && m.json.server_id === serverId, "server_online");
  ok(!!online, "browser receives server_online when agent connects");
  if (EXPECT_NET) {
    ok(online.json.net?.country === "JP" && online.json.net?.city === "Tokyo" &&
       online.json.net?.ip === "203.0.113.7" && online.json.net?.asn === 64500 &&
       /Example ISP/.test(online.json.net?.as_org || ""),
      `server_online carries cf net identity: ${JSON.stringify(online.json.net)}`);
  }

  browser.sendJson({ type: "term_open", session_id: sid(0), server_id: serverId, cols: 80, rows: 24 });
  const termErr = await browser.waitFor((m) => m.json?.type === "error", "term_open error");
  ok(/not enabled/.test(termErr.json.message), "term_open rejected while terminal disabled");

  // Agent hello + metrics flow through to the browser.
  agent.sendJson({
    type: "hello", hostname: "e2e-host", os: "Debian 12", kernel: "6.1.0",
    cpu_model: "Test CPU", cpu_cores: 4, arch: "x86_64", agent_version: "0.1.0",
  });
  const helloMsg = await browser.waitFor(
    (m) => m.json?.type === "server_online" && m.json.hello?.hostname === "e2e-host", "hello broadcast");
  ok(!!helloMsg, "browser receives hello info via server_online");

  const now = Date.now();
  const metrics = {
    type: "metrics", ts: now, cpu_pct: 42.5,
    mem_used: 2_000_000_000, mem_total: 8_000_000_000, swap_used: 0, swap_total: 2_000_000_000,
    disk_used: 20_000_000_000, disk_total: 80_000_000_000,
    net_rx_bps: 123456, net_tx_bps: 65432, net_rx_total: 10_000_000, net_tx_total: 5_000_000,
    net_interfaces: [["ens3",9_000_000,4_000_000],["docker0",1_000_000,1_000_000]],
    net_default_interface: "ens3",
    load1: 0.8, load5: 0.6, load15: 0.5, uptime_sec: 86400, tcp_conn: 37, process_count: 120,
  };
  agent.sendJson(metrics);
  agent.sendJson({ ...metrics, ts: now + 5000, cpu_pct: 43.0 });
  const pushed = await browser.waitFor(
    (m) => m.json?.type === "metrics" && m.json.server_id === serverId, "metrics push");
  ok(pushed.json.data.cpu_pct === 42.5 && pushed.json.data.mem_total === 8_000_000_000,
    "browser receives realtime metrics with exact values");
  ok(pushed.json.traffic?.total_bytes === 0 && pushed.json.traffic.purchase_day === null,
    "first Agent counters establish a natural-month baseline without billing pre-install traffic");
  const publishWall = await fetch(BASE + "/api/settings/wall", {
    method:"PUT", headers:auth, body:JSON.stringify({enabled:true}),
  });
  ok(publishWall.ok && (await publishWall.json()).enabled, "admin enables the public wall");
  const notice = await browser.waitFor(m => m.json?.type === "wall_updated", "wall settings");
  ok(notice.json.enabled, "signed-in browsers receive the wall visibility change");
  const wall = await (await fetch(BASE+"/api/public/wall")).json();
  ok(wall.servers?.length === 1 && wall.servers[0].online, "published wall includes the connected node");
  if (EXPECT_NET) ok(wall.servers[0].ip_masked === "203.0.x.x" && !JSON.stringify(wall).includes(net.ip),
    "public nodes never expose the full Agent IP");
  ok(!JSON.stringify(wall).match(/"traffic"|"daily_traffic"|"purchase_day"|"net_(rx|tx)_total"|ens3|docker0/),
    "private usage and billing dates are absent from the public wall");
  ok(pushed.json.data.latency_ms === null, "metrics without latency_ms -> null (old agents)");

  // Agent RTT probe: ping -> pong with echoed ts; latency_ms in metrics.
  agent.sendJson({ type: "ping", ts: 123456789 });
  const pong = await agent.waitFor((m) => m.json?.type === "pong", "pong reply");
  ok(pong.json.ts === 123456789, "agent ping -> pong echoes ts");
  // Exact-string keepalive ping (agent latency probe + browser panel):
  // answered by the runtime auto-response without waking the DO.
  agent.ws.send('{"type":"ping"}');
  const pongExact = await agent.waitFor((m) => m.json?.type === "pong", "exact ping pong");
  ok(pongExact.data.toString() === '{"type":"pong"}', "exact {\"type\":\"ping\"} -> exact pong (auto-response)");
  browser.ws.send('{"type":"ping"}');
  await browser.waitFor((m) => m.json?.type === "pong", "browser exact ping pong");
  ok(true, "browser panel exact ping -> pong");
  agent.sendJson({ ...metrics, ts: now + 10000, cpu_pct: 44.0, latency_ms: 23.44 });
  const pushedLat = await browser.waitFor(
    (m) => m.json?.type === "metrics" && m.json.data?.cpu_pct === 44.0, "metrics with latency");
  ok(pushedLat.json.data.latency_ms === 23.4,
    `metrics latency_ms passed through (rounded): ${pushedLat.json.data.latency_ms}`);
  agent.sendJson({ ...metrics, ts: now + 15000, cpu_pct: 45.0, latency_ms: -5 });
  const pushedBadLat = await browser.waitFor(
    (m) => m.json?.type === "metrics" && m.json.data?.cpu_pct === 45.0, "metrics bad latency");
  ok(pushedBadLat.json.data.latency_ms === null, "invalid latency_ms rejected -> null");

  // ---- multi-session terminals -------------------------------------------
  const postTotp = (action, body) => fetch(`${BASE}/api/settings/totp/${action}`, {
    method: "POST", headers: auth, body: JSON.stringify(body),
  });
  const enableTerminal = (id, totp) => fetch(`${BASE}/api/servers/${id}`, {
    method: "PATCH", headers: auth, body: JSON.stringify({ terminal_enabled: true, totp }),
  });
  ok((await enableTerminal(serverId)).status === 403, "terminal enable denied without any configured factor");
  const setup = await (await postTotp("setup", { password: PASSWORD })).json();
  const nextCode = authenticator(setup.secret);
  const activation = await nextCode();
  ok((await postTotp("enable", { code: activation })).ok, "enrolled authenticator for terminal grants");
  ok((await enableTerminal(serverId)).status === 403, "session alone cannot enable terminal");
  ok((await enableTerminal(serverId, activation)).status === 403, "TOTP enrollment code cannot be reused for a grant");
  const patch = await enableTerminal(serverId, await nextCode());
  ok(patch.status === 200 && (await patch.json()).server.terminal_enabled === true,
    "PATCH terminal_enabled=true with fresh TOTP");

  const createdServers = [{ id: serverId, token: created.token }];
  const agents = [agent];
  async function openSession(browserClient, agentClient, srvId, sid) {
    browserClient.sendJson({ type: "term_open", session_id: sid, server_id: srvId, cols: 100, rows: 30 });
    const response = await browserClient.waitFor(
      (m) => ["term_opened","error"].includes(m.json?.type) && m.json.session_id === sid, `term_opened ${sid}`);
    if (response.json.type === "error") throw Error("term_open failed: " + response.json.message);
    const open = await agentClient.waitFor(
      (m) => m.json?.type === "term_open" && m.json.session_id === sid, `agent term_open ${sid}`);
    return open;
  }

  // Two shells on the same server.
  const s1 = sid(1), s2 = sid(2);
  const open1 = await openSession(browser, agent, serverId, s1);
  ok(open1.json.cols === 100 && open1.json.rows === 30, "agent receives term_open with session_id + cols/rows");
  await openSession(browser, agent, serverId, s2);
  ok(true, "second terminal on same server opens (multi-session)");
  const termAudit = async () => (await (await fetch(
    BASE + "/api/audit?category=terminal&limit=100&server_id=" + serverId, {headers:auth})).json()).events;
  const attempts = (await termAudit()).filter(e => e.action === "terminal.open");
  ok(attempts.filter(e => e.status === "denied" && e.detail.reason === "terminal_disabled").length === 1,
    "the earlier attempt with terminal access disabled is audited as denied");
  const opened = attempts.filter(e => e.status === "pending");
  ok(opened.length === 2 && opened.every(e => e.status === "pending" && e.detail.verification === "totp" &&
    e.detail.stage === "active" && e.trace && e.ref) && opened[0].ref !== opened[1].ref,
    "accepted sessions have unique audit refs and the actual verification method");

  browser.sendBinary(termFrame(s1, "ls -la\n"));
  const input1 = await agent.waitFor(isTermFrame(s1), "agent terminal input s1");
  ok(parseTermFrame(input1.data).payload.toString() === "ls -la\n",
    "agent receives s1 input routed by session_id");
  agent.sendBinary(termFrame(s2, "output-two\r\n"));
  agent.sendBinary(termFrame(s1, "output-one\r\n"));
  const out2 = await browser.waitFor(isTermFrame(s2, "output-two"), "browser output s2");
  const out1 = await browser.waitFor(isTermFrame(s1, "output-one"), "browser output s1");
  ok(parseTermFrame(out1.data).payload.toString() === "output-one\r\n" &&
     parseTermFrame(out2.data).payload.toString() === "output-two\r\n",
    "browser receives outputs routed to the right sessions");

  browser.sendJson({ type: "term_resize", session_id: s1, server_id: serverId, cols: 120, rows: 40 });
  const resize = await agent.waitFor(
    (m) => m.json?.type === "term_resize" && m.json.session_id === s1, "agent term_resize");
  ok(resize.json.cols === 120 && resize.json.rows === 40, "agent receives per-session term_resize");

  // Second server + agent, terminal there too.
  async function makeServerWithAgent(name) {
    const res = await fetch(`${BASE}/api/servers`, {
      method: "POST", headers: auth, body: JSON.stringify({ name }),
    });
    const srv = await res.json();
    ok((await enableTerminal(srv.id, await nextCode())).ok, "distinct TOTP grant for " + name);
    const ag = await WsClient.connect(`${WS_BASE}/ws/agent`, {
      authorization: `Bearer ${srv.token}`, "x-server-id": srv.id,
    });
    ag.sendJson({
      type: "hello", hostname: `${name}-host`, os: "Debian 12", kernel: "6.1.0",
      cpu_model: "Test CPU", cpu_cores: 2, arch: "x86_64", agent_version: "0.1.0",
      term_sessions: [],
    });
    createdServers.push({ id: srv.id, token: srv.token });
    agents.push(ag);
    return { srv, ag };
  }
  const second = await makeServerWithAgent("e2e-vps-2");
  const s3 = sid(3);
  await openSession(browser, second.ag, second.srv.id, s3);
  browser.sendBinary(termFrame(s3, "whoami\n"));
  const input3 = await second.ag.waitFor(isTermFrame(s3, "whoami"), "agent2 input s3");
  ok(!!input3, "terminal on second server routes to its own agent");

  // Per-server limit: server 1 already has s1+s2; add two more (=4), 5th rejected.
  await openSession(browser, agent, serverId, sid(4));
  await openSession(browser, agent, serverId, sid(5));
  browser.sendJson({ type: "term_open", session_id: sid(6), server_id: serverId, cols: 80, rows: 24 });
  const limitErr = await browser.waitFor(
    (m) => m.json?.type === "error" && m.json.session_id === sid(6), "per-server limit error");
  ok(/上限/.test(limitErr.json.message), `5th terminal on one server rejected: ${limitErr.json.message}`);

  // Total limit: fill to 16 across more servers, next open rejected.
  // Current total: 4 (srv1) + 1 (srv2) = 5. Add srv3:4, srv4:4, srv5:3 -> 16.
  let seq = 10;
  const fillerServers = [];
  for (const count of [4, 4, 3]) {
    const f = await makeServerWithAgent(`e2e-filler-${seq}`);
    fillerServers.push(f);
    for (let i = 0; i < count; i++) {
      await openSession(browser, f.ag, f.srv.id, sid(seq++));
    }
  }
  const overSid = sid(seq);
  browser.sendJson({
    type: "term_open", session_id: overSid,
    server_id: fillerServers[2].srv.id, cols: 80, rows: 24,
  });
  const totalErr = await browser.waitFor(
    (m) => m.json?.type === "error" && m.json.session_id === overSid, "total limit error");
  ok(/总数已达上限/.test(totalErr.json.message), `17th terminal overall rejected: ${totalErr.json.message}`);
  // Free the filler sessions again (manual close each) via server deletion later;
  // close them now so later steps see a small registry.
  for (const f of fillerServers) {
    await fetch(`${BASE}/api/servers/${f.srv.id}`, {
      method: "PATCH", headers: auth, body: JSON.stringify({ terminal_enabled: false }),
    });
    await f.ag.waitFor((m) => m.json?.type === "term_close_all", "filler term_close_all");
  }
  ok(true, "disabling terminal closes all sessions of that server (term_close_all)");

  // Browser disconnect: sessions survive; reconnect snapshot lists them and
  // attach replays buffered output to the new browser socket only.
  browser.close();
  await new Promise((r) => setTimeout(r, 300));
  agent.sendBinary(termFrame(s1, "while-away\r\n")); // no browser subscribed now
  const browser2 = await WsClient.connect(`${WS_BASE}/ws/browser`, { cookie });
  const snap2 = await browser2.waitFor((m) => m.json?.type === "snapshot", "snapshot after reconnect");
  const snapSids = (snap2.json.term_sessions || []).map((t) => t.session_id);
  ok(snapSids.includes(s1) && snapSids.includes(s2) && snapSids.includes(s3),
    `snapshot after browser reconnect lists live sessions: ${snapSids.join(",")}`);
  browser2.sendJson({ type: "term_attach", session_id: s1, server_id: serverId, cols: 100, rows: 30 });
  const attach = await agent.waitFor(
    (m) => m.json?.type === "term_attach" && m.json.session_id === s1, "agent term_attach");
  ok(!!attach.json.attach_id, "agent receives term_attach with attach_id");
  const replayPayload = Buffer.concat([
    Buffer.from([attach.json.attach_id.length]),
    Buffer.from(attach.json.attach_id),
    Buffer.from("replayed-output\r\n"),
  ]);
  agent.sendBinary(termFrame(s1, replayPayload, 1));
  const replay = await browser2.waitFor(
    (m) => m.isBinary && parseTermFrame(m.data).flags & 1, "replay frame");
  const replayParsed = parseTermFrame(replay.data);
  ok(replayParsed.session_id === s1 && replayParsed.payload.toString() === "replayed-output\r\n",
    "replay delivered to reattaching browser with attach prefix stripped");
  agent.sendJson({ type: "term_attached", session_id: s1, attach_id: attach.json.attach_id });
  await browser2.waitFor(
    (m) => m.json?.type === "term_attached" && m.json.session_id === s1, "term_attached ack");
  ok(true, "browser receives term_attached after replay");
  // Live output flows to the reattached browser.
  agent.sendBinary(termFrame(s1, "live-after-reattach\r\n"));
  await browser2.waitFor(isTermFrame(s1, "live-after-reattach"), "live output after reattach");
  ok(true, "live output flows after reattach");

  // Manual close ends only that session; the sibling keeps working.
  // A new socket must explicitly subscribe to s2 before it can close it.
  browser2.sendJson({ type: "term_attach", session_id: s2, server_id: serverId });
  await agent.waitFor((m) => m.json?.type === "term_attach" && m.json.session_id === s2, "reattach s2");
  browser2.sendJson({ type: "term_close", session_id: s2, server_id: serverId });
  const closeMsg = await agent.waitFor(
    (m) => m.json?.type === "term_close" && m.json.session_id === s2, "agent term_close s2");
  ok(!!closeMsg, "manual close forwards term_close for that session only");
  const closedPush = await browser2.waitFor(
    (m) => m.json?.type === "term_closed" && m.json.session_id === s2, "term_closed s2 push");
  ok(closedPush.json.reason === "closed", "browser receives term_closed reason=closed");
  browser2.sendBinary(termFrame(s1, "echo still-here\n"));
  await agent.waitFor(isTermFrame(s1, "still-here"), "s1 input after s2 close");
  ok(true, "sibling session unaffected by manual close");

  // Agent connection drops abruptly (RST) with live terminals: registry
  // must survive, attach during the outage gets term_waiting (not an
  // error that closes the tab), and after the agent reconnects with the
  // same sessions in hello, attach replays again.
  agent.ws.terminate();
  await browser2.waitFor(
    (m) => m.json?.type === "server_offline" && m.json.server_id === serverId,
    "server_offline after abrupt agent drop");
  ok(true, "abrupt agent drop -> server_offline push");
  browser2.sendJson({ type: "metric_view", visible: true, detail: serverId });
  browser2.sendJson({ type: "term_attach", session_id: s1, server_id: serverId, cols: 100, rows: 30 });
  const waiting = await browser2.waitFor(
    (m) => m.json?.type === "term_waiting" && m.json.session_id === s1, "term_waiting");
  ok(waiting.json.server_id === serverId, "attach while agent offline -> term_waiting, tab kept");
  const browser3 = await WsClient.connect(`${WS_BASE}/ws/browser`, { cookie });
  const snap3 = await browser3.waitFor((m) => m.json?.type === "snapshot", "snapshot during outage");
  ok((snap3.json.term_sessions || []).some((t) => t.session_id === s1),
    "terminal registry survives agent socket drop");
  browser3.close();
  agent = await WsClient.connect(`${WS_BASE}/ws/agent`, {
    authorization: `Bearer ${created.token}`, "x-server-id": serverId,
  });
  agents.push(agent);
  agent.sendJson({ type: "hello", hostname: "e2e-host", os: "Linux", kernel: "6.x",
    cpu_model: "Test CPU", cpu_cores: 4, arch: "x86_64", agent_version: "0.1.1",
    term_sessions: [s1, sid(4), sid(5)] });
  await browser2.waitFor(
    (m) => m.json?.type === "server_online" && m.json.server_id === serverId,
    "server_online after agent reconnect");
  // A replacement socket must supply fresh metrics. Reuse the same host
  // counters to verify that reconnect doesn't charge their entire value.
  const resumed = Date.now();
  agent.sendJson({ ...metrics, ts:resumed, cpu_pct:46, uptime_sec:86400 + Math.floor((resumed-now)/1000),
    net_rx_total:metrics.net_rx_total + 1500, net_tx_total:metrics.net_tx_total + 500 });
  const fresh = await browser2.waitFor(m => m.json?.type === "metrics" && m.json.server_id === serverId &&
    m.json.data.cpu_pct === 46, "new metrics after reconnect");
  if (fresh.json.traffic?.start_date === pushed.json.traffic.start_date)
    ok(fresh.json.traffic.total_bytes === 2000, "reconnect counts only the transfer since baseline");
  browser2.sendJson({ type: "term_attach", session_id: s1, server_id: serverId, cols: 100, rows: 30 });
  const reattach = await agent.waitFor(
    (m) => m.json?.type === "term_attach" && m.json.session_id === s1, "reattach after reconnect");
  const replay2Payload = Buffer.concat([
    Buffer.from([reattach.json.attach_id.length]),
    Buffer.from(reattach.json.attach_id),
    Buffer.from("after-reconnect\r\n"),
  ]);
  agent.sendBinary(termFrame(s1, replay2Payload, 1));
  const replay2 = await browser2.waitFor(
    (m) => m.isBinary && (parseTermFrame(m.data).flags & 1) &&
      parseTermFrame(m.data).payload.toString().includes("after-reconnect"),
    "replay after agent reconnect");
  ok(!!replay2, "attach after agent reconnect replays buffered output");
  agent.sendJson({ type: "term_attached", session_id: s1, attach_id: reattach.json.attach_id });
  await browser2.waitFor(
    (m) => m.json?.type === "term_attached" && m.json.session_id === s1, "term_attached after reconnect");
  ok(true, "term_attached ack after agent reconnect");

  // Disabling terminal on server 1 closes its remaining sessions, not server 2's.
  await fetch(`${BASE}/api/servers/${serverId}`, {
    method: "PATCH", headers: auth, body: JSON.stringify({ terminal_enabled: false }),
  });
  await agent.waitFor((m) => m.json?.type === "term_close_all", "srv1 term_close_all");
  for (const deadSid of [s1, sid(4), sid(5)]) {
    await browser2.waitFor(
      (m) => m.json?.type === "term_closed" && m.json.session_id === deadSid, `term_closed ${deadSid}`);
  }
  ok(true, "disabling terminal closes all of that server's sessions");
  browser2.sendJson({ type: "term_attach", session_id: s3, server_id: second.srv.id, cols: 80, rows: 24 });
  const attach3 = await second.ag.waitFor(
    (m) => m.json?.type === "term_attach" && m.json.session_id === s3, "attach s3 after srv1 disable");
  ok(!!attach3, "other server's session survives terminal disable elsewhere");

  // Agent-reported shell exit closes that session.
  second.ag.sendJson({ type: "term_closed", session_id: s3, reason: "exit" });
  const exitPush = await browser2.waitFor(
    (m) => m.json?.type === "term_closed" && m.json.session_id === s3, "term_closed s3 exit");
  ok(exitPush.json.server_id === second.srv.id && exitPush.json.reason === "exit",
    "browser receives term_closed with session_id + reason=exit");

  // History API has the downsampled point; server list shows online + latest.
  const history = await (await fetch(
    `${BASE}/api/servers/${serverId}/history?hours=24&traffic=daily`, { headers: auth })).json();
  ok(history.points.length >= 1 && history.points[0].cpu_pct === 42.5,
    `history API returns stored point(s): ${history.points.length} point(s), first cpu_pct=${history.points[0]?.cpu_pct}`);
  ok(!pushed.json.daily_traffic && fresh.json.daily_traffic?.days.length === 7,
    "only the selected node includes its seven daily traffic rows in sampled frames");
  if (history.daily_traffic.days[0].date === fresh.json.daily_traffic.days[0].date)
    ok(history.daily_traffic.days[0].total_bytes === fresh.json.daily_traffic.days[0].total_bytes,
      "the drawer and subscribed socket see the same daily total after reconnect");
  const list = await (await fetch(`${BASE}/api/servers`, { headers: auth })).json();
  const listed = list.servers.find((s) => s.id === serverId);
  ok(listed.online === true && listed.hello?.hostname === "e2e-host" && listed.latest?.cpu_pct === 46,
    "GET /api/servers shows online, hello and latest metrics");
  ok(!("token" in listed) && !("token_hash" in listed), "server list never exposes token or its hash");
  ok(history.daily_traffic.default_interface === "ens3" && history.daily_traffic.interfaces.includes("docker0")
    && !JSON.stringify(listed).includes("docker0"), "only the private detail contains the interface list");
  const setTraffic = (nic,offset_minutes) => fetch(`${BASE}/api/servers/${serverId}/traffic`, {
    method:"PUT", headers:auth, body:JSON.stringify({interface:nic,offset_minutes}),
  });
  const custom = await (await setTraffic("ens3",0)).json();
  ok(custom.traffic === null && custom.daily_traffic.interface === "ens3" &&
    custom.daily_traffic.offset_minutes === 0, "new interface starts without charging previously reported lifetime bytes");
  const notification = await browser2.waitFor(m => m.json?.type === "traffic_updated" &&
    m.json.server_id === serverId, "traffic change");
  ok(notification.json.daily_traffic?.interface === "ens3", "subscribed drawer receives the changed selection");
  const original = await (await setTraffic(null,480)).json();
  ok(original.traffic?.total_bytes === listed.traffic?.total_bytes, "default ledger retained across profile changes");
  if (EXPECT_NET) {
    ok(listed.net?.country === "JP" && listed.net?.city === "Tokyo" &&
       listed.net?.ip === "203.0.113.7" && listed.net?.asn === 64500 &&
       /Example ISP/.test(listed.net?.as_org || "") && listed.net?.colo === "NRT",
      `GET /api/servers net identity persisted: ${JSON.stringify(listed.net)}`);
  } else {
    ok("net" in listed, "GET /api/servers includes net field (null without cf data)");
  }

  // Agent disconnect -> offline push; terminal registry already empty here.
  agent.close();
  await browser2.waitFor(
    (m) => m.json?.type === "server_offline" && m.json.server_id === serverId, "server_offline");
  ok(true, "browser receives server_offline when agent disconnects");
  browser2.close();
  for (const ag of agents) ag.close();

  for (const srv of createdServers) {
    const del = await fetch(`${BASE}/api/servers/${srv.id}`, { method: "DELETE", headers: auth });
    if (srv.id === serverId) ok(del.status === 200, "DELETE /api/servers/:id -> 200");
  }
  const after = await (await fetch(`${BASE}/api/servers`, { headers: auth })).json();
  ok(!after.servers.some((srv) => createdServers.some((c) => c.id === srv.id)),
    "deleted servers no longer listed");
  const trail = await termAudit();
  const scope = trail.filter(e => e.ref === opened[1].ref);
  ok(["open","attach","disconnect","restore","close"].every(action => scope.some(e => e.action === "terminal." + action)),
    "reconnection and eventual closure share the original audit reference");
  const ended = scope.filter(e => e.action === "terminal.close");
  ok(ended.length === 1 && ended[0].detail.reason === "permission_revoked" && ended[0].detail.duration_ms >= 0 &&
    ended[0].server_name && scope.every(e => !e.detail.stage),
    "revocation logs one close and keeps node snapshot after deletion");
  ok(trail.some(e => e.action === "terminal.close" && e.detail.reason === "manual" && e.trace === opened[0].trace),
    "manual closure attributed to admin session");
  ok([s1,s2,created.token,setup.secret,"ls -la","output-two","after-reconnect"].every(secret =>
    !JSON.stringify(trail).includes(secret)), "terminal audit never returns identifiers, keystrokes, replay bytes or credentials");
  const disabled = await postTotp("disable", { password: PASSWORD, code: await nextCode() });
  ok(disabled.ok && (await disabled.json()).enabled === false, "removed test authenticator with a fresh code");
  const logout = await fetch(`${BASE}/api/logout`, { method: "POST", headers: auth, body: "{}" });
  ok(logout.status === 200, "POST /api/logout -> 200");

  console.log(`\nPASS: all ${passed} assertions succeeded`);
}

main().finally(close).catch((e) => {
  console.error(`\nFAIL: ${e.message}`);
  process.exit(1);
});
