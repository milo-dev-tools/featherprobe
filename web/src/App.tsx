import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button, Checkbox, Input, Label, ListBox, Modal, Select, Switch, Tabs,
  TextField, useOverlayState,
} from "@heroui/react";
import QRCode from "qrcode";
import {
  countryFlag, fmtBytes, fmtLatency, fmtRate, fmtUptime, healthColor,
  healthScore, isAlert, netLine, pct,
} from "./lib/format";
import { drawShareCard } from "./lib/share";
import { MAX_TERM_PER_SERVER, MAX_TERM_TOTAL, TerminalManager } from "./lib/terminal";
import type { AlertEvent, HistoryPoint, ServerInfo } from "./lib/types";
import { AlertCard, NodeCard } from "./components/cards";
import { DetailChart } from "./components/charts";

type View = "servers" | "alerts";
type DetailTab = "overview" | "terminal" | "alerts" | "settings";

const NAV_ICONS: Record<string, React.ReactElement> = {
  overview: (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></svg>),
  servers: (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01M7 16.5h.01" strokeLinecap="round" strokeWidth="2.6" /></svg>),
  terminal: (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M12.5 15H17" /></svg>),
  alerts: (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9" /><path d="M10 20a2.2 2.2 0 0 0 4 0" /></svg>),
  share: (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="m4 18 5-5 3 3 3.5-3.5L20 17" /></svg>),
  settings: (<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="12" r="3.2" /><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.7a7 7 0 0 0-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 0 0 5.6 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2 1.2l.4 2.7h4l.4-2.7a7 7 0 0 0 2-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2Z" /></svg>),
};

export default function App() {
  const [loggedIn, setLoggedIn] = useState<boolean | null>(null);
  const [servers, setServers] = useState<Map<string, ServerInfo>>(new Map());
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [activeAlertCount, setActiveAlertCount] = useState<number | null>(null);
  const [view, setView] = useState<View>("servers");
  const [nav, setNav] = useState("servers");
  const [filter, setFilter] = useState("all");
  const [alertFilter, setAlertFilter] = useState<"active" | "all">("active");
  const [sort, setSort] = useState("default");
  const [search, setSearch] = useState("");
  const [paused, setPaused] = useState(false);
  const [wsOn, setWsOn] = useState(false);
  const [lastUpdate, setLastUpdate] = useState<number | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [detailHistory, setDetailHistory] = useState<HistoryPoint[]>([]);
  const [toastMsg, setToastMsg] = useState("");
  const [termTick, setTermTick] = useState(0);
  const [now, setNow] = useState(Date.now());

  const serversRef = useRef(servers);
  serversRef.current = servers;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const detailIdRef = useRef(detailId);
  detailIdRef.current = detailId;
  const loggedInRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const wsRetryRef = useRef(1000);
  const toastTimer = useRef<number>(0);
  const pendingRef = useRef<Map<string, ServerInfo> | null>(null);

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(""), 3200);
  }, []);

  const termRef = useRef<TerminalManager | null>(null);
  if (!termRef.current) {
    termRef.current = new TerminalManager(
      () => wsRef.current,
      (id) => serversRef.current.get(id),
      () => setTermTick((t) => t + 1),
      toast,
    );
  }
  const term = termRef.current;
  void termTick;

  const applyServers = useCallback((next: Map<string, ServerInfo>) => {
    serversRef.current = next;
    if (pausedRef.current) { pendingRef.current = next; return; }
    setServers(next);
  }, []);

  const upsertServer = useCallback((server: Partial<ServerInfo> & { id: string }) => {
    const next = new Map(serversRef.current);
    const prev = next.get(server.id);
    next.set(server.id, { ...prev, ...server, spark: server.spark ?? prev?.spark ?? [] } as ServerInfo);
    applyServers(next);
  }, [applyServers]);

  const showLogin = useCallback(() => {
    loggedInRef.current = false;
    setLoggedIn(false);
  }, []);

  const api = useCallback(async (path: string, options: RequestInit = {}) => {
    const res = await fetch(path, {
      headers: { "content-type": "application/json" }, ...options,
    });
    if (res.status === 401 && path !== "/api/login") { showLogin(); throw new Error("unauthorized"); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }, [showLogin]);

  const loadAlerts = useCallback(async () => {
    try {
      const data = await api("/api/alerts?status=all&limit=200");
      setAlerts(data.alerts || []);
      setActiveAlertCount(data.active_count ?? 0);
    } catch (e) {
      if (view === "alerts") toast(`告警加载失败：${(e as Error).message}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, toast]);

  const refreshServers = useCallback(async () => {
    try {
      const data = await api("/api/servers");
      for (const s of data.servers) upsertServer(s);
    } catch { /* ws snapshot will catch up */ }
  }, [api, upsertServer]);

  // ---- WebSocket -----------------------------------------------------------
  const connectWs = useCallback(() => {
    if (!loggedInRef.current) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws/browser`);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;
    let lastInbound = Date.now();
    const pingTimer = window.setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastInbound > 65000) { try { ws.close(); } catch { /* ignore */ } return; }
      try { ws.send('{"type":"ping"}'); } catch { /* onclose retries */ }
    }, 25000);
    ws.onopen = () => { wsRetryRef.current = 1000; lastInbound = Date.now(); setWsOn(true); };
    ws.onclose = () => {
      window.clearInterval(pingTimer);
      setWsOn(false);
      term.markReconnecting(null, true);
      if (loggedInRef.current) {
        window.setTimeout(connectWs, wsRetryRef.current);
        wsRetryRef.current = Math.min(15000, wsRetryRef.current * 2);
      }
    };
    ws.onmessage = (event) => {
      lastInbound = Date.now();
      if (event.data instanceof ArrayBuffer) { term.handleBinary(event.data); return; }
      let msg: Record<string, any>;
      try { msg = JSON.parse(event.data); } catch { return; }
      handleWsMessage(msg);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleWsMessage = useCallback((msg: Record<string, any>) => {
    if (term.handleMessage(msg)) return;
    switch (msg.type) {
      case "snapshot": {
        setLastUpdate(Date.now());
        const next = new Map(serversRef.current);
        for (const s of msg.servers || []) {
          const prev = next.get(s.id);
          next.set(s.id, { ...prev, ...s, spark: prev?.spark || [] });
        }
        applyServers(next);
        if (Array.isArray(msg.alerts)) setAlerts(msg.alerts);
        if (Number.isFinite(msg.active_alert_count)) setActiveAlertCount(msg.active_alert_count);
        term.syncSessions(msg.term_sessions || [], true);
        break;
      }
      case "alert_event": {
        if (msg.event) {
          setAlerts((prev) => {
            const i = prev.findIndex((a) => a.id === msg.event.id);
            const list = i >= 0 ? prev.map((a) => (a.id === msg.event.id ? msg.event : a))
              : [msg.event, ...prev];
            return list.sort((a, b) => b.started_at - a.started_at || b.id - a.id).slice(0, 200);
          });
        }
        if (Number.isFinite(msg.active_alert_count)) setActiveAlertCount(msg.active_alert_count);
        break;
      }
      case "alerts_changed":
        if (Number.isFinite(msg.active_alert_count)) setActiveAlertCount(msg.active_alert_count);
        loadAlerts();
        break;
      case "metrics": {
        const server = serversRef.current.get(msg.server_id);
        if (!server) { refreshServers(); break; }
        const spark = [...(server.spark || []), [Date.now() / 1000, msg.data.cpu_pct || 0] as [number, number]];
        if (spark.length > 48) spark.shift();
        upsertServer({
          id: msg.server_id, latest: msg.data, online: true,
          last_seen: Date.now(), spark,
        } as Partial<ServerInfo> & { id: string });
        setLastUpdate(Date.now());
        if (detailIdRef.current === msg.server_id) {
          setDetailHistory((h) => {
            const next = [...h, {
              ts: msg.data.ts, cpu_pct: msg.data.cpu_pct,
              mem_used: msg.data.mem_used, mem_total: msg.data.mem_total,
              net_rx_bps: msg.data.net_rx_bps, net_tx_bps: msg.data.net_tx_bps,
            }];
            return next.length > 4000 ? next.slice(-4000) : next;
          });
        }
        break;
      }
      case "server_online": {
        const server = serversRef.current.get(msg.server_id);
        if (!server) { refreshServers(); break; }
        upsertServer({
          id: msg.server_id, online: true,
          ...(msg.hello ? { hello: msg.hello } : {}),
          ...(msg.net ? { net: msg.net } : {}),
        });
        term.onServerOnline(msg.server_id);
        break;
      }
      case "server_offline": {
        if (serversRef.current.has(msg.server_id)) {
          upsertServer({ id: msg.server_id, online: false });
        }
        term.markReconnecting(msg.server_id, true);
        break;
      }
      case "server_updated":
        if (msg.server) upsertServer(msg.server);
        break;
      case "server_deleted": {
        term.onServerDeleted(msg.server_id);
        const next = new Map(serversRef.current);
        next.delete(msg.server_id);
        applyServers(next);
        if (detailIdRef.current === msg.server_id) setDetailId(null);
        break;
      }
      case "error":
        toast(msg.message || "操作失败");
        break;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyServers, loadAlerts, refreshServers, toast, upsertServer]);

  const showApp = useCallback(() => {
    loggedInRef.current = true;
    setLoggedIn(true);
    refreshServers();
    loadAlerts();
    connectWs();
  }, [connectWs, loadAlerts, refreshServers]);

  useEffect(() => {
    fetch("/api/me").then((r) => r.json())
      .then((me) => { if (me.logged_in) showApp(); else showLogin(); })
      .catch(() => showLogin());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // alert duration ticker
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(t);
  }, []);

  // body scroll lock while dock / drawer / modal open
  const addModal = useOverlayState();
  const shareModal = useOverlayState();
  const settingsModal = useOverlayState();
  const anyModalOpen = addModal.isOpen || shareModal.isOpen || settingsModal.isOpen;
  useEffect(() => {
    document.body.classList.toggle("scroll-locked", term.dockOpen || !!detailId || anyModalOpen);
    document.body.classList.toggle("term-dock-open", term.dockOpen);
  });
  useEffect(() => { document.body.classList.toggle("paused", paused); }, [paused]);

  // Esc: close topmost layer
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (settingsModal.isOpen) { settingsModal.close(); return; }
      if (shareModal.isOpen) { shareModal.close(); return; }
      if (addModal.isOpen) { addModal.close(); return; }
      if (detailId) { setDetailId(null); return; }
      if (term.dockOpen) term.closeDock();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailId, anyModalOpen, termTick]);

  useEffect(() => {
    const onResize = () => term.fitActive();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const logout = useCallback(async () => {
    await api("/api/logout", { method: "POST", body: "{}" }).catch(() => {});
    wsRef.current?.close();
    term.disposeAll();
    setDetailId(null);
    showLogin();
  }, [api, showLogin, term]);

  // ---- derived -------------------------------------------------------------
  const all = useMemo(() => [...servers.values()], [servers]);
  const online = all.filter((s) => s.online);
  const alerting = all.filter((s) => s.online && isAlert(s));
  const badgeCount = activeAlertCount ?? alerting.length + (all.length - online.length);
  const scores = online.map(healthScore).filter((s): s is number => s != null);
  const avgHealth = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  const agentVersion = online.find((s) => s.hello?.agent_version)?.hello?.agent_version;
  const allGroups = useMemo(
    () => [...new Set(all.map((x) => x.group).filter(Boolean) as string[])].sort(), [all]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = all.filter((s) => {
      if (q && !`${s.name} ${s.group || ""} ${s.hello?.hostname || ""} ${s.hello?.os || ""} ${s.id} ${s.net?.ip || ""} ${s.net?.city || ""} ${s.net?.country || ""} ${s.net?.as_org || ""} ${s.net?.asn ? "as" + s.net.asn : ""}`.toLowerCase().includes(q)) return false;
      if (filter === "online" && !s.online) return false;
      if (filter === "offline" && s.online) return false;
      if (filter === "alert" && !isAlert(s)) return false;
      return true;
    });
    if (sort === "health") list.sort((a, b) => (healthScore(a) ?? -1) - (healthScore(b) ?? -1));
    else if (sort === "cpu") list.sort((a, b) => (b.latest?.cpu_pct || 0) - (a.latest?.cpu_pct || 0));
    else if (sort === "name") list.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    return list;
  }, [all, search, filter, sort]);

  const grouped = useMemo(() => {
    const byGroup = new Map<string, ServerInfo[]>();
    for (const srv of visible) {
      const g = srv.group || "";
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g)!.push(srv);
    }
    const rank = (g: string) => Math.min(...byGroup.get(g)!.map((x) => x.created_at || 0));
    const names = [...byGroup.keys()].sort((a, b) =>
      a === "" ? 1 : b === "" ? -1 : rank(a) - rank(b));
    return names.map((g) => ({ name: g, list: byGroup.get(g)! }));
  }, [visible]);
  const showGroupHeads = grouped.length > 1 || (grouped.length === 1 && grouped[0].name !== "");

  const detail = detailId ? servers.get(detailId) : undefined;

  const openDetail = useCallback(async (id: string, tab: DetailTab = "overview") => {
    if (!serversRef.current.has(id)) return;
    setDetailId(id);
    setDetailTab(tab);
    setDetailHistory([]);
    if (tab === "alerts") loadAlerts();
    try {
      const data = await api(`/api/servers/${encodeURIComponent(id)}/history?hours=24`);
      if (detailIdRef.current === id) setDetailHistory(data.points || []);
    } catch (e) { toast(`历史数据加载失败：${(e as Error).message}`); }
  }, [api, loadAlerts, toast]);

  const copyText = useCallback(async (text: string, onOk?: () => void) => {
    try { await navigator.clipboard.writeText(text); onOk?.(); toast("已复制"); }
    catch { toast("复制失败，请手动选中复制"); }
  }, [toast]);

  if (loggedIn === null) return <div className="orbs" aria-hidden="true" />;
  if (!loggedIn) {
    return (
      <>
        <Orbs />
        <LoginView api={api} onSuccess={showApp} />
        {toastMsg && <div className="toast">{toastMsg}</div>}
      </>
    );
  }

  const navItems: [string, string][] = [
    ["overview", "总览"], ["servers", "服务器"], ["terminal", "终端"],
    ["alerts", "告警"], ["share", "分享卡片"], ["settings", "设置"],
  ];
  const onNav = (name: string) => {
    if (name === "overview" || name === "servers") {
      setFilter("all"); setNav(name); setView("servers");
      document.getElementById(name === "overview" ? "page-top" : "nodes-panel")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (name === "alerts") {
      setNav(name); setView("alerts"); loadAlerts();
      document.getElementById("page-top")?.scrollIntoView({ behavior: "smooth" });
    } else if (name === "terminal") {
      if (term.dockOpen) term.closeDock(); else term.openDock();
    } else if (name === "share") {
      setNav(name); shareModal.open();
    } else if (name === "settings") {
      setNav(name); settingsModal.open();
    }
  };

  return (
    <>
      <Orbs />
      <div className="shell" id="page-top">
        <aside className="sidebar">
          <div className="side-brand">
            <span className="brand-mark">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12h4l2.5-6 4 12L16 12h5" /></svg>
            </span>
            <span className="brand-text"><b>NodePulse</b><small>节点脉冲探针</small></span>
          </div>
          <nav className="side-nav" aria-label="主导航">
            <p className="nav-sec">监控</p>
            {navItems.slice(0, 4).map(([name, label]) => (
              <button key={name} className={`nav-item ${nav === name ? "active" : ""}`} onClick={() => onNav(name)}>
                {NAV_ICONS[name]}{label}
                {name === "servers" && <span className="nav-badge">{all.length}</span>}
                {name === "terminal" && term.liveCount() > 0 &&
                  <span className="term-badge">{term.liveCount()}</span>}
                {name === "alerts" && badgeCount > 0 &&
                  <span className="nav-badge warn" title={`${badgeCount} 条进行中的告警`}>{badgeCount}</span>}
              </button>
            ))}
            <p className="nav-sec">分享</p>
            {navItems.slice(4).map(([name, label]) => (
              <button key={name} className={`nav-item ${nav === name ? "active" : ""}`} onClick={() => onNav(name)}>
                {NAV_ICONS[name]}{label}
              </button>
            ))}
          </nav>
          <div className="glass agent-card">
            <p className="agent-card-title">RUST AGENT 占用</p>
            <p className="agent-mem"><b>3–4</b> MB <span>内存</span></p>
            <p className="muted small">直读 /proc 采集，只出站 WSS 连接，不开入站端口，NAT 机器也能接入。内存为实测范围（直连约 3.1 MB，多终端约 3.4 MB）。</p>
            <dl className="agent-meta">
              <div><dt>二进制体积</dt><dd>1.6 MB</dd></div>
              <div><dt>上报间隔</dt><dd>5 秒</dd></div>
              <div><dt>Agent 版本</dt><dd>{agentVersion ? `v${agentVersion}` : "–"}</dd></div>
            </dl>
          </div>
          <Button variant="ghost" className="side-logout" onPress={logout}>退出登录</Button>
        </aside>

        <main className="main">
          <header className="page-head">
            <div className="page-title">
              <h1>{view === "alerts" ? "告警中心" : "服务器总览"}</h1>
              {view === "alerts"
                ? <p>离线、超阈值与恢复消息 · 每条告警一张卡片 · 保留最近 200 条</p>
                : <p>Agent 每 <b>5</b> 秒上报 · 服务端跑在 Cloudflare Worker + Durable Object · 最后更新{" "}
                    <b className="upd">{lastUpdate ? new Date(lastUpdate).toLocaleTimeString("zh-CN", { hour12: false }) : "–"}</b>
                    <span className="paused-tag">已暂停刷新</span></p>}
            </div>
            {view === "servers" && (
              <div className="head-actions">
                <TextField aria-label="搜索" value={search} onChange={setSearch}>
                  <Input type="search" placeholder="搜索名称 / IP / 地区 / 分组" className="search-input" />
                </TextField>
                <Button variant="secondary" aria-pressed={paused}
                  onPress={() => {
                    const next = !paused;
                    setPaused(next);
                    if (!next && pendingRef.current) {
                      setServers(pendingRef.current);
                      pendingRef.current = null;
                    }
                    toast(next ? "已暂停面板刷新（终端不受影响）" : "已恢复刷新");
                  }}>
                  {paused ? "▶ 继续刷新" : "❚❚ 暂停刷新"}
                </Button>
                <Button variant="primary" onPress={() => addModal.open()}>＋ 添加服务器</Button>
              </div>
            )}
          </header>

          {view === "servers" && (
            <section className="stat-grid" aria-label="总览统计">
              <div className="glass stat-card">
                <p className="stat-k"><span className="stat-ico green">▦</span>在线服务器</p>
                <p className="stat-v"><b>{online.length}</b> <span>/ {all.length} 台</span></p>
                <p className="stat-sub">{all.length ? `${all.length - online.length} 台离线 · ${alerting.length} 台告警中` : "尚未添加服务器"}</p>
              </div>
              <div className="glass stat-card">
                <p className="stat-k"><span className="stat-ico blue">♥</span>平均健康分</p>
                <p className="stat-v"><b style={{ color: healthColor(avgHealth) }}>{avgHealth ?? "–"}</b></p>
                <p className="stat-sub">CPU / 内存 / 磁盘 / 负载综合</p>
              </div>
              <div className="glass stat-card">
                <p className="stat-k"><span className="stat-ico violet">▤</span>Agent 内存占用</p>
                <p className="stat-v"><b>3–4</b> <span>MB</span></p>
                <p className="stat-sub">静态二进制 · <span className="green-t">极低占用</span>（实测）</p>
              </div>
              <div className="glass stat-card">
                <p className="stat-k"><span className="stat-ico amber">☁</span>Cloudflare 服务端</p>
                <p className="stat-v cf-v"><span className={`dot ${wsOn ? "on" : "off"}`} /><b>{wsOn ? "运行中" : "已断开"}</b></p>
                <p className="stat-sub">{wsOn ? "Worker + DO 长连接 · 边缘节点" : "连接断开，数据可能过期，自动重连中…"}</p>
              </div>
            </section>
          )}

          {view === "alerts" ? (
            <AlertsPanel
              alerts={alerts} alertFilter={alertFilter} setAlertFilter={setAlertFilter}
              activeCount={activeAlertCount} servers={servers} now={now}
              onRefresh={loadAlerts}
              onOpen={(id) => { setNav("servers"); setView("servers"); openDetail(id, "alerts"); }}
            />
          ) : (
            <section className="glass nodes-panel" id="nodes-panel">
              <div className="nodes-head">
                <h2>全部节点 <span className="muted small">点选卡片查看详情与终端</span></h2>
                <div className="nodes-tools">
                  <div className="pill-group" role="tablist" aria-label="节点筛选">
                    {[["all", "全部"], ["online", "在线"], ["alert", "告警"], ["offline", "离线"]].map(([v, label]) => (
                      <button key={v} className={`pill ${filter === v ? "active" : ""}`}
                        onClick={() => setFilter(v)}>{label}</button>
                    ))}
                  </div>
                  <Select aria-label="排序" value={sort} onChange={(k) => setSort(String(k))}>
                    <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                    <Select.Popover>
                      <ListBox>
                        <ListBox.Item id="default"><Label>默认排序</Label><ListBox.ItemIndicator /></ListBox.Item>
                        <ListBox.Item id="health"><Label>健康分低→高</Label><ListBox.ItemIndicator /></ListBox.Item>
                        <ListBox.Item id="cpu"><Label>CPU 高→低</Label><ListBox.ItemIndicator /></ListBox.Item>
                        <ListBox.Item id="name"><Label>名称</Label><ListBox.ItemIndicator /></ListBox.Item>
                      </ListBox>
                    </Select.Popover>
                  </Select>
                </div>
              </div>
              {all.length === 0 && (
                <div className="empty">
                  <h2>还没有服务器</h2>
                  <p className="muted">添加一台服务器，拿到一键安装命令，在 VPS 上执行后 Agent 会自动连回来上报指标。</p>
                  <Button variant="primary" onPress={() => addModal.open()}>＋ 添加第一台服务器</Button>
                </div>
              )}
              <div>
                {grouped.map(({ name, list }) => (
                  <section className="group-section" key={name || "__none"}>
                    {showGroupHeads && (
                      <div className="group-head">
                        <h3>{name || "未分组"}</h3>
                        <span className="g-count">{list.length} 台</span>
                        <span className="g-online"
                          style={list.some((x) => x.online) ? undefined : { color: "var(--muted)" }}>
                          {list.filter((x) => x.online).length} 在线
                        </span>
                      </div>
                    )}
                    <div className="grid">
                      {list.map((s) => (
                        <NodeCard key={s.id} server={s} selected={detailId === s.id} onOpen={openDetail} />
                      ))}
                    </div>
                  </section>
                ))}
              </div>
              {all.length > 0 && visible.length === 0 && (
                <p className="muted center">没有匹配的服务器。
                  <Button variant="secondary" size="sm" onPress={() => {
                    setSearch(""); setFilter("all"); setNav("servers"); setView("servers");
                  }}>清除搜索与筛选</Button>
                </p>
              )}
            </section>
          )}
        </main>
      </div>

      <nav className="mobile-nav glass" aria-label="移动导航">
        {[["overview", "总览"], ["servers", "服务器"], ["terminal", "终端"], ["alerts", "告警"], ["settings", "设置"]].map(([name, label]) => (
          <button key={name} className={nav === name ? "active" : ""} onClick={() => onNav(name)}>
            {label}
            {name === "alerts" && badgeCount > 0 &&
              <span className="mobile-alert-badge">{badgeCount}</span>}
          </button>
        ))}
      </nav>

      <TermDock term={term} servers={servers}
        onNew={() => {
          const fallback = [...servers.values()].find((s) => s.terminal_enabled && s.online);
          term.newTerminal(detailId || fallback?.id);
        }} />

      {detail && (
        <DetailDrawer
          server={detail} tab={detailTab} setTab={(t) => {
            setDetailTab(t);
            if (t === "alerts") loadAlerts();
          }}
          history={detailHistory} alerts={alerts} servers={servers} now={now}
          term={term} api={api} toast={toast} allGroups={allGroups}
          onClose={() => setDetailId(null)}
          onShare={() => shareModal.open()}
          onRefreshAlerts={loadAlerts}
          upsertServer={upsertServer}
          onDeleted={() => {
            const next = new Map(serversRef.current);
            next.delete(detail.id);
            applyServers(next);
            setDetailId(null);
          }}
        />
      )}

      <AddServerModal state={addModal} api={api} allGroups={allGroups}
        copyText={copyText} upsertServer={upsertServer} />
      <ShareModal state={shareModal} servers={all} preselectId={detailId} />
      <SettingsModal state={settingsModal} api={api} toast={toast} copyText={copyText}
        onLogout={logout} />
      <datalist id="group-list">
        {allGroups.map((g) => <option key={g} value={g} />)}
      </datalist>
      {toastMsg && <div className="toast">{toastMsg}</div>}
    </>
  );
}

function Orbs() {
  return (
    <div className="orbs" aria-hidden="true">
      <span className="orb o1" /><span className="orb o2" />
      <span className="orb o3" /><span className="orb o4" />
    </div>
  );
}

function LoginView({ api, onSuccess }: {
  api: (p: string, o?: RequestInit) => Promise<any>; onSuccess: () => void;
}) {
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      await api("/api/login", {
        method: "POST",
        body: JSON.stringify({ password, totp: totp.trim() || undefined }),
      });
      setPassword(""); setTotp("");
      onSuccess();
    } catch (err) {
      const m = (err as Error).message;
      if (m === "totp_required") {
        setNeedTotp(true);
        setError("已开启两步验证，请输入 Authenticator 6 位验证码");
      } else {
        setError(m === "invalid password" ? "口令不正确"
          : m === "invalid totp code" ? "验证码不正确或已使用，请等新码再试" : m);
      }
    } finally { setBusy(false); }
  };
  return (
    <section className="login-wrap">
      <form className="glass login-card" onSubmit={submit}>
        <div className="logo">◉ NodePulse</div>
        <p className="muted">服务器管理探针 · 管理员登录</p>
        <TextField name="password" type="password" value={password} onChange={setPassword} isRequired>
          <Label>管理员口令</Label>
          <Input placeholder="请输入管理员口令" autoComplete="current-password" autoFocus />
        </TextField>
        {needTotp && (
          <TextField name="totp" value={totp} onChange={setTotp}>
            <Label>两步验证码（Authenticator 6 位码）</Label>
            <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="123456" autoFocus />
          </TextField>
        )}
        {error && <p className="error">{error}</p>}
        <Button variant="primary" type="submit" fullWidth isPending={busy} className="login-submit">
          {busy ? "登录中…" : "登录"}
        </Button>
      </form>
    </section>
  );
}

function AlertsPanel({ alerts, alertFilter, setAlertFilter, activeCount, servers, now, onRefresh, onOpen }: {
  alerts: AlertEvent[]; alertFilter: "active" | "all";
  setAlertFilter: (f: "active" | "all") => void;
  activeCount: number | null; servers: Map<string, ServerInfo>; now: number;
  onRefresh: () => void; onOpen: (id: string) => void;
}) {
  const list = alertFilter === "active" ? alerts.filter((a) => a.status === "active") : alerts;
  const active = activeCount ?? alerts.filter((a) => a.status === "active").length;
  return (
    <section className="glass alerts-panel" aria-label="告警中心">
      <div className="alerts-head">
        <div>
          <h2>告警消息</h2>
          <p className="muted small">{active} 条进行中 · 共保留最近 {alerts.length} 条告警消息</p>
        </div>
        <div className="alerts-tools">
          <div className="pill-group" role="tablist" aria-label="告警筛选">
            <button className={`pill ${alertFilter === "active" ? "active" : ""}`}
              onClick={() => setAlertFilter("active")}>进行中</button>
            <button className={`pill ${alertFilter === "all" ? "active" : ""}`}
              onClick={() => setAlertFilter("all")}>全部</button>
          </div>
          <Button variant="secondary" onPress={onRefresh}>刷新</Button>
        </div>
      </div>
      {list.length === 0 ? (
        <div className="alerts-empty">
          <div className="alerts-empty-icon">✓</div>
          <h3>{alertFilter === "active" ? "暂无进行中的告警" : "暂无告警消息"}</h3>
          <p className="muted">{alertFilter === "active" && alerts.length
            ? "历史告警都已恢复，可切换到「全部」查看消息记录。"
            : "节点离线或 CPU / 内存 / 磁盘超过阈值时，告警消息会出现在这里。"}</p>
        </div>
      ) : (
        <div className="alerts-list">
          {list.map((a) => (
            <AlertCard key={a.id} event={a} server={servers.get(a.server_id)} now={now}
              onOpen={(id) => servers.has(id) && onOpen(id)} />
          ))}
        </div>
      )}
    </section>
  );
}

function TermDock({ term, onNew }: {
  term: TerminalManager; servers: Map<string, ServerInfo>; onNew: () => void;
}) {
  const panesRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    term.setPanesHost(panesRef.current);
    return () => term.setPanesHost(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const views = term.views();
  const waiting = term.reconnectingCount();
  return (
    <section className={`term-dock glass ${term.dockOpen ? "" : "hidden"}`} aria-label="命令终端"
      onWheel={(e) => e.stopPropagation()} onTouchMove={(e) => e.stopPropagation()}>
      <div className="term-dock-head">
        <div className="term-tabs">
          {views.map((t) => (
            <span key={t.session_id}
              className={`term-tab ${t.session_id === term.activeId ? "active" : ""} ${t.closed ? "closed" : ""} ${t.reconnecting && !t.closed ? "reconnecting" : ""}`}
              title={`${t.label}${t.closed ? "（已结束）" : t.reconnecting ? "（Agent 重连中，会话保留）" : ""}`}
              onClick={() => { term.openDock(); term.activate(t.session_id); }}>
              {t.unread && <span className="unread" />}
              <span>{t.label}{t.reconnecting && !t.closed ? " · 重连中…" : ""}</span>
              <button className="tab-close" title="关闭终端"
                onClick={(e) => { e.stopPropagation(); term.closeTab(t.session_id); }}>✕</button>
            </span>
          ))}
        </div>
        {waiting > 0 && (
          <span className="term-reconnect-status" role="status">
            连接中断，{waiting} 个终端会话保留中，Agent 重连后自动接回（期间输入会排队发送）
          </span>
        )}
        <Button variant="secondary" size="sm" onPress={onNew}>＋ 新终端</Button>
        <Button variant="ghost" size="sm" onPress={() => term.closeDock()}>收起</Button>
      </div>
      <div ref={panesRef} className={`term-panes ${views.length ? "" : "hidden"}`} />
      {views.length === 0 && (
        <p className="muted small center">暂无终端。在服务器详情里开启终端权限后点「新建终端」。</p>
      )}
    </section>
  );
}

function DetailDrawer(props: {
  server: ServerInfo; tab: DetailTab; setTab: (t: DetailTab) => void;
  history: HistoryPoint[]; alerts: AlertEvent[]; servers: Map<string, ServerInfo>;
  now: number; term: TerminalManager;
  api: (p: string, o?: RequestInit) => Promise<any>;
  toast: (m: string) => void; allGroups: string[];
  onClose: () => void; onShare: () => void; onRefreshAlerts: () => void;
  upsertServer: (s: Partial<ServerInfo> & { id: string }) => void;
  onDeleted: () => void;
}) {
  const { server, tab, setTab, term, api, toast } = props;
  const score = healthScore(server);
  const m = server.latest || {};
  const net = netLine(server);
  const [rename, setRename] = useState(server.name);
  const [group, setGroup] = useState(server.group || "");
  useEffect(() => { setRename(server.name); }, [server.id]); // eslint-disable-line
  useEffect(() => { setGroup(server.group || ""); }, [server.id]); // eslint-disable-line

  const mine = term.views().filter((t) => t.server_id === server.id);
  const liveMine = mine.filter((t) => !t.closed).length;
  const myAlerts = props.alerts.filter((a) => a.server_id === server.id);
  const activeMyAlerts = myAlerts.filter((a) => a.status === "active").length;

  const patch = async (body: Record<string, unknown>) => {
    const data = await api(`/api/servers/${encodeURIComponent(server.id)}`, {
      method: "PATCH", body: JSON.stringify(body),
    });
    props.upsertServer(data.server);
    return data.server;
  };

  const toggleTerminal = async (enable: boolean) => {
    if (enable && !confirm(
      "开启终端意味着：任何能登录本面板的人，都能在这台服务器上执行任意命令（Agent 的运行权限）。\n确定开启吗？",
    )) return;
    try {
      await patch({ terminal_enabled: enable });
      toast(enable ? "终端权限已开启" : "终端权限已关闭");
    } catch (e) { toast(`操作失败：${(e as Error).message}`); }
  };

  const tiles: [string, string][] = [
    ["CPU", server.latest ? `${(m.cpu_pct || 0).toFixed(1)}%` : "–"],
    ["内存", server.latest ? `${fmtBytes(m.mem_used)} / ${fmtBytes(m.mem_total)}` : "–"],
    ["磁盘", server.latest ? `${fmtBytes(m.disk_used)} / ${fmtBytes(m.disk_total)}` : "–"],
    ["Swap", server.latest ? `${fmtBytes(m.swap_used || 0)} / ${fmtBytes(m.swap_total || 0)}` : "–"],
    ["网络 ↓/↑", server.latest ? `${fmtRate(m.net_rx_bps)} / ${fmtRate(m.net_tx_bps)}` : "–"],
    ["负载 1/5/15", server.latest ? [m.load1, m.load5, m.load15].map((v) => Number(v || 0).toFixed(2)).join(" / ") : "–"],
    ["TCP 连接 / 进程", server.latest ? `${m.tcp_conn ?? "–"} / ${m.process_count ?? "–"}` : "–"],
    ["延迟 (Agent↔服务端)", fmtLatency(m)],
    ["运行时间", fmtUptime(m.uptime_sec)],
  ];
  const hello = server.hello || {};
  const netInfo = server.net || {};
  const place = [countryFlag(netInfo.country), netInfo.city, netInfo.region, netInfo.country]
    .filter(Boolean).join(" ");
  const org = netInfo.as_org ? (netInfo.asn ? `AS${netInfo.asn} ${netInfo.as_org}` : netInfo.as_org)
    : netInfo.asn ? `AS${netInfo.asn}` : "";
  const sysinfo: [string, string | undefined][] = [
    ["主机名", hello.hostname], ["操作系统", hello.os], ["内核", hello.kernel],
    ["CPU", hello.cpu_model ? `${hello.cpu_model} · ${hello.cpu_cores || "?"} 核` : ""],
    ["架构", hello.arch], ["Agent 版本", hello.agent_version],
    ["地区", place], ["IP", netInfo.ip], ["运营商", org],
    ["Cloudflare 节点", netInfo.colo], ["服务器 ID", server.id],
  ];

  const termHint = !server.terminal_enabled
    ? "终端权限未开启：打开上方开关后才能新建终端（默认关闭，逐台开启）。"
    : !server.online
      ? "服务器离线，无法新建终端（已有会话在 Agent 重连后可接回）。"
      : liveMine >= MAX_TERM_PER_SERVER || term.liveCount() >= MAX_TERM_TOTAL
        ? `终端权限已开启，已达上限（本机 ${liveMine}/${MAX_TERM_PER_SERVER} 个），关闭一个标签后再新建。`
        : `终端权限已开启。本机已有 ${liveMine}/${MAX_TERM_PER_SERVER} 个终端，点「新建终端」再开一个。`;
  const termDisabled = !server.terminal_enabled || !server.online ||
    liveMine >= MAX_TERM_PER_SERVER || term.liveCount() >= MAX_TERM_TOTAL;

  const termSwitch = (
    <Switch isSelected={!!server.terminal_enabled} onChange={toggleTerminal}>
      <Switch.Content>
        <Switch.Control><Switch.Thumb /></Switch.Control>
        <Label>允许终端（逐台开启，默认关闭）</Label>
      </Switch.Content>
    </Switch>
  );

  return (
    <>
      <div className="overlay" onClick={props.onClose} />
      <aside className="drawer glass" aria-label="服务器详情"
        onWheel={(e) => e.stopPropagation()} onTouchMove={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div>
            <h2>{server.name}</h2>
            <p className="muted small">
              {server.online ? "在线" : "离线"} · {server.hello?.hostname || server.id}
              {net ? ` · ${net.flag ? `${net.flag} ` : ""}${net.text}` : ""}
              {server.last_seen ? ` · 最后上报 ${new Date(server.last_seen).toLocaleString("zh-CN", { hour12: false })}` : ""}
            </p>
          </div>
          <div className="drawer-head-actions">
            <span className="health-badge" style={{ color: healthColor(score) }}>
              {score ?? "–"}<small>健康分</small>
            </span>
            <Button variant="ghost" size="sm" aria-label="关闭详情" onPress={props.onClose}>✕</Button>
          </div>
        </div>

        <Tabs selectedKey={tab} onSelectionChange={(k) => setTab(String(k) as DetailTab)}
          className="d-tabs-wrap">
          <Tabs.ListContainer>
            <Tabs.List aria-label="服务器详情分组" className="d-tabs">
              <Tabs.Tab id="overview">概览<Tabs.Indicator /></Tabs.Tab>
              <Tabs.Tab id="terminal">终端{liveMine > 0 &&
                <span className="d-tab-badge">{liveMine}</span>}<Tabs.Indicator /></Tabs.Tab>
              <Tabs.Tab id="alerts">告警{activeMyAlerts > 0 &&
                <span className="d-tab-badge warn">{activeMyAlerts}</span>}<Tabs.Indicator /></Tabs.Tab>
              <Tabs.Tab id="settings">设置<Tabs.Indicator /></Tabs.Tab>
            </Tabs.List>
          </Tabs.ListContainer>
        </Tabs>

        {tab === "overview" && (
          <section className="d-panel">
            <div className="d-metrics">
              {tiles.map(([k, v]) => (
                <div className="d-metric" key={k}><div className="v">{v}</div><div className="k">{k}</div></div>
              ))}
            </div>
            <div className="chart-head">
              <h3>趋势（24 小时）</h3>
              <div className="legend">
                <span className="lg cpu">CPU</span><span className="lg mem">内存</span>
                <span className="lg net">网络</span>
              </div>
            </div>
            <DetailChart history={props.history} active />
            <h3>系统信息</h3>
            <dl className="sysinfo">
              {sysinfo.map(([k, v]) => (
                <div key={k} style={{ display: "contents" }}><dt>{k}</dt><dd>{v || "–"}</dd></div>
              ))}
            </dl>
            <div className="d-overview-actions">
              <Button variant="secondary" onPress={props.onShare}>生成分享卡</Button>
              <Button variant="secondary" onPress={() => setTab("terminal")}>打开终端</Button>
            </div>
          </section>
        )}

        {tab === "terminal" && (
          <section className="d-panel">
            <h3>命令终端</h3>
            <div className="term-controls">
              {termSwitch}
              <Button variant="primary" isDisabled={termDisabled}
                onPress={() => term.newTerminal(server.id)}>＋ 新建终端</Button>
              <span className="muted small">
                {term.liveCount() ? `共 ${term.liveCount()} 个终端运行中` : ""}
              </span>
            </div>
            <p className="muted small">{termHint}</p>
            <p className="muted small">终端在底部标签栏多开：切换服务器、切换详情标签或收起面板都不会中断，关闭标签才结束会话。每台最多 4 个、总共最多 16 个。</p>
            <h3>本机终端会话</h3>
            <div className="d-term-sessions">
              {mine.map((t) => {
                const st = t.closed ? ["已结束", ""] : t.reconnecting ? ["重连中…", "warn"] : ["运行中", "on"];
                return (
                  <div className="d-term-session" key={t.session_id}>
                    <span className="s-name">{t.label}</span>
                    <span className={`s-state ${st[1]}`}>{st[0]}</span>
                    <Button variant="secondary" size="sm"
                      onPress={() => { term.openDock(); term.activate(t.session_id); }}>打开</Button>
                    <Button variant="ghost" size="sm" aria-label="关闭终端"
                      onPress={() => term.closeTab(t.session_id)}>✕</Button>
                  </div>
                );
              })}
            </div>
            {mine.length === 0 &&
              <p className="muted small center">暂无终端会话。开启权限后点「新建终端」。</p>}
          </section>
        )}

        {tab === "alerts" && (
          <section className="d-panel">
            <div className="d-alerts-head">
              <h3>该服务器的告警</h3>
              <Button variant="secondary" size="sm" onPress={props.onRefreshAlerts}>刷新</Button>
            </div>
            <p className="muted small">{activeMyAlerts} 条进行中 · 共保留最近 {myAlerts.length} 条该服务器告警消息</p>
            {myAlerts.length === 0 ? (
              <div className="alerts-empty">
                <div className="alerts-empty-icon">✓</div>
                <h3>暂无告警消息</h3>
                <p className="muted">这台服务器离线或 CPU / 内存 / 磁盘超过阈值时，告警会出现在这里。</p>
              </div>
            ) : (
              <div className="alerts-list">
                {myAlerts.map((a) => (
                  <AlertCard key={a.id} event={a} server={server} now={props.now} />
                ))}
              </div>
            )}
          </section>
        )}

        {tab === "settings" && (
          <section className="d-panel">
            <h3>基本信息</h3>
            <TextField value={rename} onChange={setRename}>
              <Label>服务器名称</Label>
              <span className="group-edit">
                <Input maxLength={64} placeholder="服务器名称" />
                <Button variant="secondary" onPress={async () => {
                  const name = rename.trim();
                  if (!name) { toast("名称不能为空"); return; }
                  try { await patch({ name }); toast("名称已保存"); }
                  catch (e) { toast(`保存名称失败：${(e as Error).message}`); }
                }}>保存名称</Button>
              </span>
            </TextField>
            <TextField value={group} onChange={setGroup}>
              <Label>分组</Label>
              <span className="group-edit">
                <Input list="group-list" maxLength={64} placeholder="未分组（输入新分组名可新建）" />
                <Button variant="secondary" onPress={async () => {
                  try {
                    const s = await patch({ group: group.trim() });
                    toast(s.group ? `已移到分组「${s.group}」` : "已移到未分组");
                  } catch (e) { toast(`保存分组失败：${(e as Error).message}`); }
                }}>保存分组</Button>
              </span>
            </TextField>

            <h3>终端权限</h3>
            <div className="term-controls">
              {termSwitch}
              <Button variant="secondary" onPress={() => setTab("terminal")}>去终端标签</Button>
            </div>
            <p className="muted small">开启后，能登录面板的人可在这台服务器上执行任意命令（Agent 运行权限）。关闭会结束该服务器全部终端会话。</p>

            <h3>分享</h3>
            <Button variant="secondary" onPress={props.onShare}>生成分享卡</Button>

            <div className="danger-zone">
              <div>
                <b>删除服务器</b>
                <p className="muted small">历史指标一并删除，Agent 将无法再连接。此操作不可恢复。</p>
              </div>
              <Button variant="danger-soft" onPress={async () => {
                if (!confirm(`确定删除服务器「${server.name}」？其历史指标也会一并删除，Agent 将无法再连接。`)) return;
                try {
                  await api(`/api/servers/${encodeURIComponent(server.id)}`, { method: "DELETE" });
                  props.onDeleted();
                  toast("已删除");
                } catch (e) { toast(`删除失败：${(e as Error).message}`); }
              }}>删除服务器</Button>
            </div>
          </section>
        )}
      </aside>
    </>
  );
}

function PanelModal({ state, title, wide, children, onCloseGuard }: {
  state: ReturnType<typeof useOverlayState>; title: string; wide?: boolean;
  children: React.ReactNode; onCloseGuard?: () => boolean;
}) {
  return (
    <Modal>
      <Modal.Backdrop variant="blur" isOpen={state.isOpen}
        onOpenChange={(open) => { if (!open && onCloseGuard && !onCloseGuard()) return; state.setOpen(open); }}>
        <Modal.Container size={wide ? "lg" : "md"} scroll="inside">
          <Modal.Dialog className={`glass modal-card ${wide ? "wide" : ""}`}>
            <Modal.Header>
              <Modal.Heading>{title}</Modal.Heading>
              <Modal.CloseTrigger />
            </Modal.Header>
            <Modal.Body>{children}</Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

function AddServerModal({ state, api, copyText, upsertServer }: {
  state: ReturnType<typeof useOverlayState>;
  api: (p: string, o?: RequestInit) => Promise<any>;
  allGroups: string[];
  copyText: (t: string, onOk?: () => void) => void;
  upsertServer: (s: Partial<ServerInfo> & { id: string }) => void;
}) {
  const [name, setName] = useState("");
  const [group, setGroup] = useState("");
  const [error, setError] = useState("");
  const [created, setCreated] = useState<any>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (state.isOpen) { setName(""); setGroup(""); setError(""); setCreated(null); setCopied(false); }
  }, [state.isOpen]);
  const create = async () => {
    if (!name.trim()) { setError("请输入服务器名称"); return; }
    try {
      const data = await api("/api/servers", {
        method: "POST", body: JSON.stringify({ name: name.trim(), group: group.trim() }),
      });
      setCreated(data);
      upsertServer({
        id: data.id, name: data.name, group: data.group || "", terminal_enabled: false,
        created_at: data.created_at, last_seen: null, online: false, hello: null, net: null, latest: null,
      });
    } catch (e) { setError((e as Error).message); }
  };
  return (
    <PanelModal state={state} title="添加服务器"
      onCloseGuard={() => !created || copied ||
        confirm("安装命令里的 token 只显示这一次，关闭后将无法再查看。确定关闭吗？")}>
      {!created ? (
        <div>
          <TextField value={name} onChange={setName}>
            <Label>服务器名称</Label>
            <Input placeholder="例如：东京 VPS-01" maxLength={64} autoFocus
              onKeyDown={(e) => { if (e.key === "Enter") create(); }} />
          </TextField>
          <TextField value={group} onChange={setGroup}>
            <Label>分组（可选，可新建）</Label>
            <Input list="group-list" placeholder="例如：生产 / 测试，留空为未分组" maxLength={64} />
          </TextField>
          {error && <p className="error">{error}</p>}
          <Button variant="primary" fullWidth className="modal-block-btn" onPress={create}>
            创建并生成安装命令
          </Button>
        </div>
      ) : (
        <div>
          <p className="muted small">在 VPS 上以 root 执行一键安装（token 只显示这一次，请妥善保存）：</p>
          <label className="plain-label">一键安装命令</label>
          <div className="cmd-row"><code>{created.install_command}</code>
            <Button variant="secondary" size="sm"
              onPress={() => copyText(created.install_command, () => setCopied(true))}>复制</Button></div>
          <label className="plain-label">手动运行 Agent</label>
          <div className="cmd-row"><code>{created.manual_command}</code>
            <Button variant="secondary" size="sm"
              onPress={() => copyText(created.manual_command, () => setCopied(true))}>复制</Button></div>
          <p className="muted small">Agent 启动后会出站连接本面板，卡片将自动变为在线。</p>
          <Button variant="primary" fullWidth className="modal-block-btn"
            onPress={() => { if (copied || confirm("安装命令里的 token 只显示这一次，关闭后将无法再查看。确定关闭吗？")) state.close(); }}>
            完成
          </Button>
        </div>
      )}
    </PanelModal>
  );
}

function ShareModal({ state, servers, preselectId }: {
  state: ReturnType<typeof useOverlayState>;
  servers: ServerInfo[]; preselectId: string | null;
}) {
  const [selected, setSelected] = useState("");
  const [hide, setHide] = useState(() => localStorage.getItem("np-share-hide") !== "0");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (state.isOpen) {
      setSelected(preselectId || servers[0]?.id || "");
      setHide(localStorage.getItem("np-share-hide") !== "0");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.isOpen]);
  const server = servers.find((s) => s.id === selected);
  useEffect(() => {
    if (state.isOpen && canvasRef.current) drawShareCard(canvasRef.current, server, hide);
  }, [state.isOpen, server, hide]);
  return (
    <PanelModal state={state} title="分享卡" wide>
      <div className="share-controls">
        <span className="share-controls-label">服务器</span>
        <Select aria-label="服务器" value={selected} onChange={(k) => setSelected(String(k))}>
          <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
          <Select.Popover>
            <ListBox>
              {servers.map((s) => (
                <ListBox.Item key={s.id} id={s.id}><Label>{s.name}</Label><ListBox.ItemIndicator /></ListBox.Item>
              ))}
            </ListBox>
          </Select.Popover>
        </Select>
        <Checkbox isSelected={hide} onChange={setHide} className="share-check">
          <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control><Label>隐藏主机名 / IP / 地区 / 运营商</Label></Checkbox.Content>
        </Checkbox>
        <Button variant="primary" onPress={() => {
          if (canvasRef.current) drawShareCard(canvasRef.current, server, hide);
          const a = document.createElement("a");
          a.download = `nodepulse-share-${Date.now()}.png`;
          a.href = canvasRef.current!.toDataURL("image/png");
          a.click();
        }}>下载 PNG</Button>
      </div>
      <canvas ref={canvasRef} width={1200} height={630} className="share-preview" />
    </PanelModal>
  );
}

function SettingsModal({ state, api, toast, copyText, onLogout }: {
  state: ReturnType<typeof useOverlayState>;
  api: (p: string, o?: RequestInit) => Promise<any>;
  toast: (m: string) => void;
  copyText: (t: string, onOk?: () => void) => void;
  onLogout: () => void;
}) {
  const [tgEnabled, setTgEnabled] = useState(false);
  const [tgToken, setTgToken] = useState("");
  const [tgTokenState, setTgTokenState] = useState("");
  const [tgChat, setTgChat] = useState("");
  const [whEnabled, setWhEnabled] = useState(false);
  const [whUrl, setWhUrl] = useState("");
  const [whState, setWhState] = useState("");
  const [threshold, setThreshold] = useState("85");
  const [cooldown, setCooldown] = useState("30");
  const [result, setResult] = useState("");
  const [totpEnabled, setTotpEnabled] = useState<boolean | null>(null);
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [enableCode, setEnableCode] = useState("");
  const [disablePw, setDisablePw] = useState("");
  const [disableCode, setDisableCode] = useState("");
  const [shareHideDefault, setShareHideDefault] =
    useState(() => localStorage.getItem("np-share-hide") !== "0");

  const load = useCallback(async () => {
    try {
      const a = await api("/api/settings/alerts");
      setTgEnabled(a.tg_enabled); setTgChat(a.tg_chat_id || ""); setTgToken("");
      setTgTokenState(a.tg_bot_token_set ? `（已配置 ${a.tg_bot_token_masked}，留空不改）` : "（未配置）");
      setWhEnabled(a.webhook_enabled); setWhUrl("");
      setWhState(a.webhook_url_set ? `（已配置 ${a.webhook_host}，留空不改）` : "（未配置）");
      setThreshold(String(a.threshold)); setCooldown(String(a.cooldown_min));
    } catch (e) { toast(`告警设置加载失败：${(e as Error).message}`); }
    try {
      const t = await api("/api/settings/totp");
      setTotpEnabled(t.enabled);
      if (t.enabled) setSetup(null);
    } catch (e) { toast(`两步验证状态加载失败：${(e as Error).message}`); }
  }, [api, toast]);

  useEffect(() => { if (state.isOpen) load(); }, [state.isOpen, load]);

  return (
    <PanelModal state={state} title="设置" wide>
      <div className="settings-card">
        <h3>告警通知</h3>
        <p className="muted small">节点离线 / 恢复上线、CPU / 内存 / 磁盘超过阈值时通知；同节点同类型冷却期内不重复发送（恢复通知除外）。离线判定有约 1 分钟宽限，防短暂重连误报。</p>
        <Checkbox isSelected={tgEnabled} onChange={setTgEnabled} className="settings-check">
          <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control><Label>启用 Telegram 通知</Label></Checkbox.Content>
        </Checkbox>
        <div className="settings-grid">
          <TextField value={tgToken} onChange={setTgToken}>
            <Label>Bot Token <span className="muted small">{tgTokenState}</span></Label>
            <Input type="password" placeholder="留空表示不修改已保存的 Token" autoComplete="off" />
          </TextField>
          <TextField value={tgChat} onChange={setTgChat}>
            <Label>Chat ID</Label>
            <Input placeholder="例如：123456789 或 -100xxxxxxxxxx" />
          </TextField>
        </div>
        <Checkbox isSelected={whEnabled} onChange={setWhEnabled} className="settings-check">
          <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control><Label>启用通用 Webhook（POST JSON）</Label></Checkbox.Content>
        </Checkbox>
        <TextField value={whUrl} onChange={setWhUrl}>
          <Label>Webhook URL <span className="muted small">{whState}</span></Label>
          <Input placeholder="留空表示不修改已保存的 URL" autoComplete="off" />
        </TextField>
        <div className="settings-grid">
          <TextField value={threshold} onChange={setThreshold}>
            <Label>阈值 %（CPU/内存/磁盘）</Label>
            <Input type="number" min={50} max={99} />
          </TextField>
          <TextField value={cooldown} onChange={setCooldown}>
            <Label>冷却分钟（同节点同类型）</Label>
            <Input type="number" min={1} max={1440} />
          </TextField>
        </div>
        <div className="settings-actions">
          <Button variant="primary" onPress={async () => {
            try {
              await api("/api/settings/alerts", {
                method: "PUT",
                body: JSON.stringify({
                  tg_enabled: tgEnabled,
                  tg_bot_token: tgToken.trim() || undefined,
                  tg_chat_id: tgChat.trim(),
                  webhook_enabled: whEnabled,
                  webhook_url: whUrl.trim() || undefined,
                  threshold: Number(threshold) || 85,
                  cooldown_min: Number(cooldown) || 30,
                }),
              });
              setResult("已保存"); toast("告警设置已保存"); load();
            } catch (e) { toast(`保存失败：${(e as Error).message}`); }
          }}>保存告警设置</Button>
          <Button variant="secondary" onPress={async () => {
            if (!tgEnabled && !whEnabled) {
              setResult("请先勾选并保存至少一个通知渠道，再发送测试");
              return;
            }
            setResult("发送中…（使用已保存的配置，未保存的修改不生效）");
            try {
              const data = await api("/api/settings/alerts/test", { method: "POST", body: "{}" });
              setResult("结果：" + Object.entries(data.results).map(([k, v]) => `${k}=${v}`).join("，"));
            } catch (e) {
              const m = (e as Error).message;
              setResult(`失败：${m === "no alert channel enabled" ? "尚未启用任何通知渠道（请先保存）" : m}`);
            }
          }}>发送测试通知</Button>
          <span className="muted small">{result}</span>
        </div>

        <h3>两步验证（TOTP）</h3>
        <p className="muted small">
          {totpEnabled === null ? "状态：加载中…"
            : totpEnabled ? "状态：已开启。登录时需要口令 + Authenticator 验证码。"
              : "状态：未开启。开启后登录需要口令 + Authenticator 验证码。"}
        </p>
        {setup && (
          <div>
            <p className="muted small">用 Google Authenticator / 1Password 等 App 扫码，或手动输入密钥添加，然后填入 6 位验证码确认开启。</p>
            <div className="totp-setup-flex">
              <div className="totp-qr"><img src={setup.qr} alt="TOTP 二维码" width={164} height={164} /></div>
              <div>
                <label className="plain-label">密钥（手动添加）
                  <div className="cmd-row"><code>{setup.secret}</code>
                    <Button variant="secondary" size="sm" onPress={() => copyText(setup.secret)}>复制</Button>
                  </div>
                </label>
                <TextField value={enableCode} onChange={setEnableCode}>
                  <Label>验证码</Label>
                  <Input inputMode="numeric" maxLength={6} placeholder="123456" autoFocus />
                </TextField>
                <Button variant="primary" onPress={async () => {
                  try {
                    await api("/api/settings/totp/enable", {
                      method: "POST", body: JSON.stringify({ code: enableCode.trim() }),
                    });
                    setSetup(null);
                    toast("两步验证已开启，下次登录需要验证码");
                    load();
                  } catch (e) {
                    toast(`开启失败：${(e as Error).message === "invalid totp code" ? "验证码不正确" : (e as Error).message}`);
                  }
                }}>确认开启两步验证</Button>{" "}
                <Button variant="ghost" onPress={() => { setSetup(null); setEnableCode(""); }}>取消</Button>
              </div>
            </div>
          </div>
        )}
        {!totpEnabled && !setup && (
          <Button variant="secondary" onPress={async () => {
            try {
              const data = await api("/api/settings/totp/setup", { method: "POST", body: "{}" });
              const qr = await QRCode.toDataURL(data.otpauth_url, { width: 328, margin: 2 });
              setSetup({ secret: data.secret, qr });
            } catch (e) { toast(`生成密钥失败：${(e as Error).message}`); }
          }}>开启两步验证</Button>
        )}
        {totpEnabled && (
          <div>
            <div className="settings-grid">
              <TextField value={disablePw} onChange={setDisablePw}>
                <Label>管理员口令</Label>
                <Input type="password" autoComplete="current-password" />
              </TextField>
              <TextField value={disableCode} onChange={setDisableCode}>
                <Label>验证码</Label>
                <Input inputMode="numeric" maxLength={6} placeholder="123456" />
              </TextField>
            </div>
            <Button variant="danger-soft" onPress={async () => {
              try {
                await api("/api/settings/totp/disable", {
                  method: "POST",
                  body: JSON.stringify({ password: disablePw, code: disableCode.trim() }),
                });
                setDisablePw(""); setDisableCode("");
                toast("两步验证已关闭");
                load();
              } catch (e) { toast(`关闭失败：${(e as Error).message}`); }
            }}>关闭两步验证</Button>
          </div>
        )}

        <h3>面板</h3>
        <dl className="sysinfo">
          <dt>上报间隔</dt><dd>Agent 每 5 秒上报，指标每 30 秒入库，保留 7 天</dd>
          <dt>终端上限</dt><dd>每台最多 4 个、总共最多 16 个；默认关闭，逐台开启</dd>
          <dt>告警阈值</dt><dd>卡片告警：CPU / 内存 / 磁盘 &gt; 85%，或节点离线</dd>
        </dl>
        <Checkbox isSelected={shareHideDefault} className="settings-check"
          onChange={(v) => {
            setShareHideDefault(v);
            localStorage.setItem("np-share-hide", v ? "1" : "0");
          }}>
          <Checkbox.Content><Checkbox.Control><Checkbox.Indicator /></Checkbox.Control><Label>分享卡默认隐藏主机名 / IP / 地区 / 运营商</Label></Checkbox.Content>
        </Checkbox>
        <Button variant="secondary" fullWidth className="modal-block-btn" onPress={onLogout}>
          退出登录
        </Button>
      </div>
    </PanelModal>
  );
}
