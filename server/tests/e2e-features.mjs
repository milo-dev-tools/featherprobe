// Feature e2e: groups, alert event cards, alert notifications (mock TG + webhook), TOTP.
// Needs wrangler dev with .dev.vars containing:
//   ADMIN_PASSWORD=test-password-change-me
//   ALERT_TG_API_BASE=http://127.0.0.1:9911
//   ALERT_OFFLINE_DELAY_MS=3000
import http from "node:http";
import crypto from "node:crypto";
import WebSocket from "ws";

const BASE = process.env.BASE_URL || "http://127.0.0.1:8787";
const PASSWORD = process.env.ADMIN_PASSWORD || "test-password-change-me";
let passed = 0;
const ok = (c, label) => { if (!c) throw new Error(`ASSERT FAILED: ${label}`); console.log(`  ok ${++passed} - ${label}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- mock Telegram + webhook receiver on :9911 ---
const received = [];
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    received.push({ url: req.url, body: JSON.parse(body || "{}") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
});
await new Promise((r) => mock.listen(9911, "127.0.0.1", r));

// --- TOTP helper (known-secret code generation, RFC 6238) ---
function totp(secretB32, offsetSteps = 0) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0; const bytes = [];
  for (const c of secretB32.replace(/[^A-Z2-7]/gi, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(c); bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const counter = Math.floor(Date.now() / 30000) + offsetSteps;
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const sig = crypto.createHmac("sha1", Buffer.from(bytes)).update(msg).digest();
  const off = sig[sig.length - 1] & 15;
  const code = (((sig[off] & 127) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3]) % 1e6;
  return String(code).padStart(6, "0");
}

async function login(extra = {}) {
  const res = await fetch(`${BASE}/api/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD, ...extra }),
  });
  return res;
}

async function main() {
  console.log(`features e2e against ${BASE}`);
  const loginRes = await login();
  ok(loginRes.status === 200, "login (TOTP off by default)");
  const cookie = (loginRes.headers.get("set-cookie") || "").split(";")[0];
  const auth = { cookie, "content-type": "application/json" };
  const api = async (path, method = "GET", body) => {
    const res = await fetch(`${BASE}${path}`, {
      method, headers: auth, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  // cleanup leftovers
  for (const srv of (await api("/api/servers")).data.servers || []) {
    if (srv.name.startsWith("feat-")) await api(`/api/servers/${srv.id}`, "DELETE");
  }

  // ---- groups ----
  const a = await api("/api/servers", "POST", { name: "feat-a", group: "生产" });
  ok(a.status === 201 && a.data.group === "生产", "create server with group");
  const b = await api("/api/servers", "POST", { name: "feat-b" });
  ok(b.data.group === "", "create server without group -> ungrouped");
  let groups = (await api("/api/groups")).data.groups;
  ok(groups.includes("生产"), "GET /api/groups lists group");
  const patched = await api(`/api/servers/${b.data.id}`, "PATCH", { group: "测试" });
  ok(patched.data.server.group === "测试", "PATCH server group");
  groups = (await api("/api/servers")).data.groups;
  ok(groups.includes("生产") && groups.includes("测试"), "servers response includes groups");
  await api(`/api/servers/${b.data.id}`, "PATCH", { group: "" });
  ok(!(await api("/api/groups")).data.groups.includes("测试"), "clearing group removes it from list");

  // ---- alerts config (masked secrets) ----
  const put = await api("/api/settings/alerts", "PUT", {
    tg_enabled: true, tg_bot_token: "123456:TESTTOKEN", tg_chat_id: "424242",
    webhook_enabled: true, webhook_url: "http://127.0.0.1:9911/hook",
    threshold: 85, cooldown_min: 30,
  });
  ok(put.data.tg_bot_token_set === true && !JSON.stringify(put.data).includes("TESTTOKEN"),
    "alert config saved, token not echoed");
  ok(put.data.webhook_host === "127.0.0.1:9911" && !JSON.stringify(put.data).includes("/hook"),
    "webhook URL masked to host");
  const test = await api("/api/settings/alerts/test", "POST", {});
  ok(test.data.results.telegram === "ok" && test.data.results.webhook === "ok", "test alert sent to both");
  ok(received.some((r) => r.url === "/bot123456:TESTTOKEN/sendMessage" && r.body.chat_id === "424242"),
    "mock TG received sendMessage with chat_id");
  ok(received.some((r) => r.url === "/hook" && r.body.event === "test"), "mock webhook received test event");

  // ---- threshold alert via simulated agent metrics + cooldown ----
  const wsUrl = `${BASE.replace(/^http/, "ws")}/ws/agent`;
  const agent = new WebSocket(wsUrl, {
    headers: { authorization: `Bearer ${a.data.token}`, "x-server-id": a.data.id },
  });
  await new Promise((res, rej) => { agent.once("open", res); agent.once("error", rej); });
  const metrics = (cpu) => agent.send(JSON.stringify({
    type: "metrics", ts: Date.now(), cpu_pct: cpu,
    mem_used: 1, mem_total: 10, disk_used: 1, disk_total: 10,
    net_rx_bps: 0, net_tx_bps: 0, load1: 0, uptime_sec: 100,
  }));
  received.length = 0;
  metrics(97);
  await sleep(1200);
  ok(received.some((r) => r.body.event === "threshold" && r.body.metric === "cpu" && r.body.value === 97),
    "CPU>threshold triggers webhook alert");
  ok(received.some((r) => String(r.body.text || "").includes("feat-a")), "TG alert text names server");
  const countAfterFirst = received.length;
  metrics(98); metrics(99);
  await sleep(1200);
  ok(received.length === countAfterFirst, "cooldown suppresses repeat alerts");
  let alertData = (await api("/api/alerts?status=all&limit=200")).data;
  let cpuEvent = alertData.alerts.find((x) => x.server_id === a.data.id && x.type === "cpu");
  ok(cpuEvent?.status === "active" && cpuEvent.server_name === "feat-a" &&
     cpuEvent.group === "生产" && cpuEvent.threshold === 85 && cpuEvent.peak_value === 99,
     "threshold alert persisted as active message card with server/group/peak");
  ok(alertData.active_count >= 1, "alerts API reports active count");
  const activeOnly = (await api("/api/alerts?status=active")).data;
  ok(activeOnly.alerts.every((x) => x.status === "active"), "alerts API active filter");
  metrics(20);
  await sleep(800);
  alertData = (await api("/api/alerts?status=all&limit=200")).data;
  cpuEvent = alertData.alerts.find((x) => x.id === cpuEvent.id);
  ok(cpuEvent.status === "recovered" && cpuEvent.recovered_at >= cpuEvent.started_at &&
     cpuEvent.duration_ms >= 0, "metric recovery closes threshold event");
  ok(alertData.alerts.some((x) => x.server_id === a.data.id && x.type === "recovery" &&
     x.metric === "cpu" && x.status === "recovered"),
     "metric recovery creates separate recovery message card");
  metrics(97);
  await sleep(800);

  // ---- offline + recovery alerts (alarm, delay 3s in test env) ----
  received.length = 0;
  agent.close();
  await sleep(6000);
  ok(received.some((r) => r.body.event === "offline" && r.body.server_name === "feat-a"),
    "offline alert after grace delay");
  const agent2 = new WebSocket(wsUrl, {
    headers: { authorization: `Bearer ${a.data.token}`, "x-server-id": a.data.id },
  });
  await new Promise((res, rej) => { agent2.once("open", res); agent2.once("error", rej); });
  await sleep(1200);
  ok(received.some((r) => r.body.event === "online"), "recovery alert on reconnect");
  alertData = (await api("/api/alerts?status=all&limit=200")).data;
  ok(alertData.alerts.some((x) => x.server_id === a.data.id && x.type === "offline" &&
     x.status === "recovered" && x.duration_ms >= 3000),
     "offline event recovered with duration after reconnect");
  ok(alertData.alerts.some((x) => x.server_id === a.data.id && x.type === "recovery" &&
     x.metric === "offline"), "online recovery message card persisted");
  agent2.close();
  await sleep(500);

  // disable channels again so later runs stay quiet; event cards must still record
  await api("/api/settings/alerts", "PUT", { tg_enabled: false, webhook_enabled: false });
  received.length = 0;
  const agent3 = new WebSocket(wsUrl, {
    headers: { authorization: `Bearer ${a.data.token}`, "x-server-id": a.data.id },
  });
  await new Promise((res, rej) => { agent3.once("open", res); agent3.once("error", rej); });
  agent3.send(JSON.stringify({
    type: "metrics", ts: Date.now(), cpu_pct: 10,
    mem_used: 9.6, mem_total: 10, disk_used: 1, disk_total: 10,
    net_rx_bps: 0, net_tx_bps: 0, load1: 0, uptime_sec: 100,
  }));
  await sleep(900);
  alertData = (await api("/api/alerts?status=active")).data;
  ok(alertData.alerts.some((x) => x.server_id === a.data.id && x.type === "memory"),
     "alert event recorded even when notification channels are disabled");
  ok(received.length === 0, "disabled channels send no notifications");
  agent3.close();

  // ---- TOTP full flow ----
  ok((await api("/api/settings/totp")).data.enabled === false, "TOTP initially disabled");
  const setup = await api("/api/settings/totp/setup", "POST", {});
  ok(/^[A-Z2-7]{32}$/.test(setup.data.secret) && setup.data.otpauth_url.startsWith("otpauth://totp/"),
    "setup returns secret + otpauth URI");
  const badEnable = await api("/api/settings/totp/enable", "POST", { code: "000000" });
  ok(badEnable.status === 401, "enable with wrong code rejected");
  const enable = await api("/api/settings/totp/enable", "POST", { code: totp(setup.data.secret) });
  ok(enable.data.enabled === true, "enable with correct code");
  const noCode = await login();
  const noCodeBody = await noCode.json();
  ok(noCode.status === 401 && noCodeBody.totp_required === true, "login without code -> totp_required");
  const replay = await login({ totp: totp(setup.data.secret) });
  ok(replay.status === 401, "replayed code rejected (anti-replay)");
  const good = await login({ totp: totp(setup.data.secret, 1) });
  ok(good.status === 200, "login with next-step code (window tolerance)");
  const badDisable = await api("/api/settings/totp/disable", "POST",
    { password: "wrong", code: totp(setup.data.secret, 1) });
  ok(badDisable.status === 401, "disable with wrong password rejected");
  const disable = await api("/api/settings/totp/disable", "POST",
    { password: PASSWORD, code: totp(setup.data.secret, 1) });
  ok(disable.data.enabled === false, "disable with password + code");
  ok((await login()).status === 200, "login works again after disable");

  // cleanup
  await api(`/api/servers/${a.data.id}`, "DELETE");
  await api(`/api/servers/${b.data.id}`, "DELETE");
  mock.close();
  console.log(`\nALL ${passed} FEATURE ASSERTIONS PASSED`);
}
main().catch((e) => { console.error(e); process.exit(1); });
