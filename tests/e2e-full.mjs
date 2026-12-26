// FeatherProbe 全链路端到端测试：两个真实 Rust Agent + wrangler dev 本地服务端
// 在 Linux 上运行 node tests/e2e-full.mjs，默认创建隔离的临时 Worker。
// 覆盖多开终端：同台 2 个 + 另一台 1 个、后台会话继续运行、浏览器断开
// 重连后接回并回放、手动关闭才结束、每台 4 个上限、3 终端 RSS。
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { authenticator, testTarget } from "../server/tests/auth-fixture.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(root, "server", "package.json"));
const WebSocket = require("ws");

if (process.env.FEATHERPROBE_TEST_BASE) process.env.BASE_URL = process.env.FEATHERPROBE_TEST_BASE;
const net = { ip:"203.0.113.7", country:"JP", city:"Tokyo", asn:64500, asOrganization:"Example ISP" };
const {base:BASE, password, close} = await testTarget({vars:{NP_SIMULATE_NET:JSON.stringify(net)}});
let nextCode, enrolled = false;
const RUN = Math.random().toString(36).slice(2, 8);
const sid = (n) => `term-${RUN}-${String(n).padStart(4, "0")}`;

let passed = 0;
function ok(cond, label, extra = "") {
  if (!cond) throw new Error(`FAIL: ${label} ${extra}`);
  passed++;
  console.log(`ok ${passed} - ${label}${extra ? " " + extra : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Binary terminal frame helpers (protocol v1).
function termFrame(sessionId, payload, flags = 0) {
  const sidBuf = Buffer.from(sessionId);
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

let cookie = "";
async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method, redirect:"error",
    headers: { "content-type": "application/json", cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

class Browser {
  constructor(ws) {
    this.ws = ws;
    this.outputs = new Map(); // session_id -> string (live frames)
    this.replays = new Map(); // session_id -> string (replay frames)
    this.messages = [];
    this.waiters = [];
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const f = parseTermFrame(data);
        const map = f.flags & 1 ? this.replays : this.outputs;
        map.set(f.session_id, (map.get(f.session_id) || "") + f.payload.toString());
      } else {
        try { this.messages.push(JSON.parse(data.toString())); } catch {}
      }
      this.waiters = this.waiters.filter((w) => !w());
    });
  }
  static connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(BASE.replace(/^http/, "ws") + "/ws/browser", { headers: { cookie } });
      ws.once("open", () => resolve(new Browser(ws)));
      ws.once("error", reject);
    });
  }
  // Wait until fn() true (checked on every message + poll).
  async until(fn, label, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fn()) return;
      await sleep(100);
    }
    throw new Error(`timeout: ${label}`);
  }
  sendJson(obj) { this.ws.send(JSON.stringify(obj)); }
  sendInput(sessionId, text) { this.ws.send(termFrame(sessionId, text)); }
  out(sessionId) { return this.outputs.get(sessionId) || ""; }
  hasMsg(type, sessionId) {
    return this.messages.some((m) => m.type === type &&
      (sessionId === undefined || m.session_id === sessionId));
  }
  close() { try { this.ws.close(); } catch {} }
}

const agents = [];
const serverIds = [];
function startAgent(serverId, token) {
  const proc = spawn(process.env.FEATHERPROBE_TEST_AGENT || path.join(root, "agent", "featherprobe-agent"), [], {
    env: {
      ...process.env,
      FEATHERPROBE_SERVER: BASE,
      FEATHERPROBE_SERVER_ID: serverId,
      FEATHERPROBE_TOKEN: token,
      FEATHERPROBE_INTERVAL: "2",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.log = "";
  proc.stderr.on("data", (d) => { proc.log += d; });
  proc.stdout.on("data", (d) => { proc.log += d; });
  agents.push(proc);
  return proc;
}
const rssKb = (pid) =>
  Number(readFileSync(`/proc/${pid}/status`, "utf8").match(/^VmRSS:\s+(\d+) kB/m)?.[1]);

try {
  // 1. 在空白环境登录，绑定测试验证器。
  let r = await api("POST", "/api/login", { password });
  ok(r.status === 200 && cookie, "管理员登录并拿到会话 cookie");
  r = await api("GET", "/api/servers");
  ok(r.json.servers.length === 0, "测试环境没有现存服务器");
  const setup = await api("POST", "/api/settings/totp/setup", { password });
  ok(setup.status === 200, "生成临时验证器密钥");
  nextCode = authenticator(setup.json.secret);
  enrolled = (await api("POST", "/api/settings/totp/enable", { code: await nextCode() })).status === 200;
  ok(enrolled, "绑定临时验证器");
  const mk = async (name) => {
    const res = await api("POST", "/api/servers", { name });
    serverIds.push(res.json.id);
    return res.json;
  };
  const srvA = await mk("e2e-local-a");
  const srvB = await mk("e2e-local-b");
  ok(srvA.id && srvA.token && srvB.id && srvB.token, "创建两台服务器并拿到 token");
  ok(srvA.terminal_enabled === false, "终端默认关闭");

  // 2. 启动两个真实 Agent
  const agentA = startAgent(srvA.id, srvA.token);
  startAgent(srvB.id, srvB.token);

  let a = null, b = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    r = await api("GET", "/api/servers");
    a = r.json.servers?.find((s) => s.id === srvA.id);
    b = r.json.servers?.find((s) => s.id === srvB.id);
    if (a?.online && b?.online && a?.latest?.mem_total > 0) break;
  }
  ok(a?.online === true && b?.online === true, "两个 Agent 都已上线");
  ok(a.hello?.hostname && a.hello?.cpu_cores >= 1, "hello 含真实主机名/CPU 核数",
     `hostname=${a.hello?.hostname} cores=${a.hello?.cpu_cores} os=${a.hello?.os}`);
  ok(a.latest.mem_total > 0 && a.latest.cpu_pct >= 0 && a.latest.cpu_pct <= 100,
     "真实指标上报", `mem_total=${a.latest.mem_total} cpu_pct=${a.latest.cpu_pct} load1=${a.latest.load1} uptime=${a.latest.uptime_sec}s`);
  ok(rssKb(agentA.pid) < 8192, "Agent RSS < 8MB", `VmRSS=${rssKb(agentA.pid)} kB`);

  // 3. 开终端权限，浏览器开 3 个会话：A 台两个、B 台一个
  for (const srv of [srvA, srvB]) {
    r = await api("PATCH", `/api/servers/${srv.id}`, { terminal_enabled:true, totp:await nextCode() });
    ok(r.status === 200 && r.json.server.terminal_enabled, "逐台验证并开启终端权限");
  }

  let browser = await Browser.connect();
  await browser.until(() => browser.hasMsg("snapshot"), "snapshot");
  ok(true, "浏览器 WS 收到 snapshot");

  const s1 = sid(1), s2 = sid(2), s3 = sid(3);
  const open = async (sessionId, serverId) => {
    browser.sendJson({ type: "term_open", session_id: sessionId, server_id: serverId, cols: 100, rows: 30 });
    await browser.until(() => browser.hasMsg("term_opened", sessionId), `term_opened ${sessionId}`);
  };
  await open(s1, srvA.id);
  await open(s2, srvA.id);
  await open(s3, srvB.id);
  ok(true, "同台开 2 个终端 + 另一台开 1 个，共 3 个会话");
  await sleep(800); // shells ready

  // 4. 后台运行：s1 跑 3 秒的循环，期间 s3/s2 执行命令，输出互不串扰
  browser.sendInput(s1, "for i in 1 2 3; do echo tick-$i; sleep 1; done; echo loop-done\n");
  browser.sendInput(s3, "echo bravo-$((20+3))\n");
  browser.sendInput(s2, "echo alpha-$((20+2))\n");
  await browser.until(() => browser.out(s3).includes("bravo-23"), "s3 output");
  await browser.until(() => browser.out(s2).includes("alpha-22"), "s2 output");
  ok(!browser.out(s2).includes("bravo") && !browser.out(s3).includes("alpha"),
     "不同服务器/会话输出互不串扰");
  await browser.until(() => browser.out(s1).includes("tick-3") && /\r\nloop-done\r\n/.test(browser.out(s1)), "s1 loop done", 10000);
  ok(browser.out(s1).includes("tick-1") && browser.out(s1).includes("tick-3"),
     "后台会话在切换操作期间继续运行并完整输出");

  const rss3 = rssKb(agentA.pid);
  ok(rss3 < 8192, "开 2 个终端时 Agent A RSS 仍 < 8MB", `VmRSS=${rss3} kB (${(rss3 / 1024).toFixed(2)} MB)`);

  // 5. 每台上限：A 再开 2 个到 4 个，第 5 个被拒
  await open(sid(4), srvA.id);
  await open(sid(5), srvA.id);
  const rss4 = rssKb(agentA.pid);
  ok(rss4 < 8192, "开 4 个终端时 Agent A RSS 仍 < 8MB", `VmRSS=${rss4} kB (${(rss4 / 1024).toFixed(2)} MB)`);
  browser.sendJson({ type: "term_open", session_id: sid(6), server_id: srvA.id, cols: 80, rows: 24 });
  await browser.until(
    () => browser.messages.some((m) => m.type === "error" && m.session_id === sid(6)),
    "per-server limit error");
  const limitMsg = browser.messages.find((m) => m.type === "error" && m.session_id === sid(6));
  ok(/上限/.test(limitMsg.message), "每台第 5 个终端被拒", limitMsg.message);
  // 关掉多开的两个，回到 s1/s2/s3
  for (const extra of [sid(4), sid(5)]) {
    browser.sendJson({ type: "term_close", session_id: extra, server_id: srvA.id });
    await browser.until(() => browser.hasMsg("term_closed", extra), `term_closed ${extra}`);
  }

  // 6. 浏览器断开：会话继续跑；重连 snapshot 列出会话，attach 回放
  browser.sendInput(s2, "sleep 2; echo after-reconnect-$((30+4))\n");
  await sleep(300);
  browser.close();
  await sleep(3000); // command finishes while no browser is attached
  browser = await Browser.connect();
  await browser.until(() => browser.hasMsg("snapshot"), "snapshot after reconnect");
  const snap = browser.messages.find((m) => m.type === "snapshot");
  const snapSids = (snap.term_sessions || []).map((t) => t.session_id);
  ok(snapSids.includes(s1) && snapSids.includes(s2) && snapSids.includes(s3),
     "浏览器重连 snapshot 列出仍存活的会话", snapSids.join(","));
  browser.sendJson({ type: "term_attach", session_id: s2, server_id: srvA.id, cols: 100, rows: 30 });
  await browser.until(() => (browser.replays.get(s2) || "").includes("after-reconnect-34"),
    "replay after reconnect");
  ok(true, "重连 attach 回放断开期间的输出 after-reconnect-34");
  await browser.until(() => browser.hasMsg("term_attached", s2), "term_attached");
  // 接回后可继续输入
  browser.sendInput(s2, "echo resumed-$((1+1))\n");
  await browser.until(() => browser.out(s2).includes("resumed-2"), "input after reattach");
  ok(true, "接回的会话可继续执行命令");

  // 7. 手动关闭 s1 才结束它，s2 不受影响
  browser.sendJson({ type: "term_attach", session_id: s1, server_id: srvA.id, cols: 100, rows: 30 });
  await browser.until(() => browser.hasMsg("term_attached", s1), "attach s1");
  browser.sendJson({ type: "term_close", session_id: s1, server_id: srvA.id });
  await browser.until(() => browser.hasMsg("term_closed", s1), "term_closed s1");
  browser.sendInput(s2, "echo sibling-ok\n");
  await browser.until(() => browser.out(s2).includes("sibling-ok"), "s2 after s1 close");
  ok(true, "手动关闭一个终端不影响同台其他会话");

  // 8. 实时 metrics 推送 + history
  await browser.until(
    () => browser.messages.some((m) => m.type === "metrics" && m.server_id === srvA.id),
    "metrics push");
  ok(true, "浏览器 WS 收到实时 metrics 推送");
  browser.close();
  r = await api("GET", `/api/servers/${srvA.id}/history?hours=24`);
  const points = r.json.points || [];
  ok(r.status === 200 && points.length >= 1, "history API 有降采样数据点", `points=${points.length}`);

  // 9. 地区/IP/运营商（request.cf，本地由 NP_SIMULATE_NET 模拟）+ 延迟实测
  let listedA = null;
  for (let i = 0; i < 20; i++) {
    r = await api("GET", "/api/servers");
    listedA = (r.json.servers || []).find((x) => x.id === srvA.id);
    if (listedA?.net?.country && Number.isFinite(listedA?.latest?.latency_ms)) break;
    await sleep(1000);
  }
  ok(!!listedA?.net?.country && !!listedA?.net?.ip && !!listedA?.net?.as_org,
    "节点带地区/IP/运营商（cf 字段）",
    `net=${listedA?.net?.city},${listedA?.net?.country} ip=${listedA?.net?.ip} as=${listedA?.net?.asn} ${listedA?.net?.as_org}`);
  ok(Number.isFinite(listedA?.latest?.latency_ms) && listedA.latest.latency_ms > 0,
    "Agent ping/pong 实测延迟随 metrics 上报", `latency_ms=${listedA?.latest?.latency_ms}`);

  console.log(`\nALL PASS (${passed} 项)`);
} finally {
  for (const proc of agents) proc.kill("SIGTERM");
  for (const id of serverIds) { try { await api("DELETE", `/api/servers/${id}`); } catch {} }
  try {
    if (enrolled && process.env.BASE_URL) {
      const result = await api("POST","/api/settings/totp/disable",{password,code:await nextCode()});
      ok(result.status === 200, "清除临时验证器");
    }
  } finally { await close(); }
}
