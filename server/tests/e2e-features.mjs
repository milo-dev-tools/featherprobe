// npm run test:features starts a fresh Wrangler Hub with a mock alert server.
// Explicit, isolated BASE_URL overrides need ALERT_TG_API_BASE=http://127.0.0.1:9911
// and ALERT_OFFLINE_DELAY_MS=3000 in the throwaway local Worker's .dev.vars.
import http from "node:http";
import WebSocket from "ws";
import { authenticator, testTarget } from "./auth-fixture.mjs";

const fetch = (url, init) => globalThis.fetch(url, { ...init, redirect: "error" });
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

const mockOrigin = "http://127.0.0.1:9911";
const { base: BASE, password: PASSWORD, close } = await testTarget({
  vars: { ALERT_TG_API_BASE: mockOrigin, ALERT_OFFLINE_DELAY_MS: 3000 },
  allowedOrigins: [mockOrigin],
});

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
  const alerts = (await api("/api/settings/alerts")).data;
  ok((await api("/api/servers")).data.servers?.length === 0 &&
     !(await api("/api/me")).data.telegram_enabled && !alerts.tg_bot_token_set && !alerts.webhook_url_set,
     "isolated Hub has no prior servers, bot or alert configuration");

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
  ok((await api("/api/settings/totp/setup", "POST", {})).status === 403,
    "creating a new authenticator requires admin password");
  const setup = await api("/api/settings/totp/setup", "POST", { password: PASSWORD });
  ok(/^[A-Z2-7]{32}$/.test(setup.data.secret) && setup.data.otpauth_url.startsWith("otpauth://totp/"),
    "setup returns secret + otpauth URI");
  const badEnable = await api("/api/settings/totp/enable", "POST", { code: "invalid" });
  ok(badEnable.status === 401, "enable with wrong code rejected");
  const otherLogin = await login();
  const otherCookie = otherLogin.headers.get("set-cookie")?.split(";")[0];
  const nextCode = authenticator(setup.data.secret);
  const activation = await nextCode();
  const crossSession = await fetch(`${BASE}/api/settings/totp/enable`, {
    method: "POST", headers: { ...auth, cookie: otherCookie }, body: JSON.stringify({ code: activation }),
  });
  ok(crossSession.status === 400, "pending authenticator cannot be activated from a different login");
  const enable = await api("/api/settings/totp/enable", "POST", { code: activation });
  ok(enable.data.enabled === true, "enable with correct code");
  const noCode = await login();
  const noCodeBody = await noCode.json();
  ok(noCode.status === 401 && noCodeBody.totp_required === true, "login without code -> totp_required");
  const replay = await login({ totp: activation });
  ok(replay.status === 401, "replayed code rejected (anti-replay)");
  const loginCode = await nextCode();
  const good = await login({ totp: loginCode });
  ok(good.status === 200, "login with next-step code (window tolerance)");
  const reused = await api("/api/settings/totp/disable", "POST", { password: PASSWORD, code: loginCode });
  ok(reused.status === 401, "login code cannot be reused to disable TOTP");
  const fresh = await nextCode();
  const badDisable = await api("/api/settings/totp/disable", "POST",
    { password: "wrong", code: fresh });
  ok(badDisable.status === 401, "disable with wrong password rejected");
  const disable = await api("/api/settings/totp/disable", "POST",
    { password: PASSWORD, code: fresh });
  ok(disable.data.enabled === false, "disable with password + code");
  ok((await login()).status === 200, "login works again after disable");

  // cleanup
  await api(`/api/servers/${a.data.id}`, "DELETE");
  await api(`/api/servers/${b.data.id}`, "DELETE");
  await api("/api/settings/alerts", "PUT", { tg_bot_token_clear: true, tg_chat_id: "", webhook_url_clear: true });
  console.log(`\nALL ${passed} FEATURE ASSERTIONS PASSED`);
}
main().finally(() => { mock.close(); return close(); }).catch((e) => { console.error(e); process.exit(1); });
