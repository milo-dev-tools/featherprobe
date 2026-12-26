(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  let timer = null;
  let hasData = false;
  let lastGeneratedAt = null;

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch]));
  }

  function pct(used, total) {
    return total > 0 ? (used / total) * 100 : 0;
  }

  function fmtBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    let value = n / (1024 ** i);
    if (value >= 100 && i > 0) {
      i += 1;
      value = n / (1024 ** i);
    }
    return `${value.toFixed(value >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function fmtRate(bps) {
    const n = Number(bps);
    if (!Number.isFinite(n) || n <= 0) return "–";
    if (n >= 125_000_000) return `${(n / 125_000_000).toFixed(1)} GB/s`;
    if (n >= 125_000) return `${(n / 125_000).toFixed(1)} MB/s`;
    if (n >= 125) return `${Math.round(n / 125)} KB/s`;
    return `${Math.round(n / 8)} B/s`;
  }

  function fmtUptime(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return "–";
    const days = Math.floor(n / 86400);
    if (days > 0) return `${days}天`;
    const hours = Math.floor(n / 3600);
    if (hours > 0) return `${hours}小时`;
    return `${Math.floor(n / 60)}分钟`;
  }

  function fmtLatency(m) {
    const value = Number(m?.latency_ms);
    return Number.isFinite(value) && value > 0 ? `${Math.round(value)} ms` : "–";
  }

  function countryFlag(code) {
    if (!/^[A-Za-z]{2}$/.test(code || "")) return "";
    return code.toUpperCase().replace(/./g, (ch) =>
      String.fromCodePoint(127397 + ch.charCodeAt(0)));
  }

  function sparkSvg(server) {
    const pts = (server.spark || [])
      .filter((p) => Array.isArray(p) && Number.isFinite(Number(p[1])));
    if (!server.online || pts.length < 2) return "";
    const w = 320, h = 68, pad = 6;
    const values = pts.map((p) => Number(p[1]));
    let lo = Math.min(...values);
    let hi = Math.max(...values);
    if (hi - lo < 8) {
      const mid = (hi + lo) / 2;
      lo = Math.max(0, mid - 4);
      hi = Math.min(100, mid + 4);
    } else {
      const span = hi - lo;
      lo = Math.max(0, lo - span * 0.12);
      hi = Math.min(100, hi + span * 0.12);
    }
    const x = (i) => pad + i * (w - pad * 2) / (pts.length - 1);
    const y = (v) => h - pad - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * (h - pad * 2);
    const line = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    const area = `${line} L${x(values.length - 1).toFixed(1)},${h - pad} L${x(0).toFixed(1)},${h - pad} Z`;
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
      <path d="${area}" fill="rgba(47,95,224,.10)"></path>
      <path d="${line}" fill="none" stroke="#2f5fe0" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"></path>
    </svg>`;
  }

  function meter(label, valuePct, valueText, cls) {
    const width = Number.isFinite(valuePct) ? Math.max(0, Math.min(100, valuePct)) : 0;
    const hot = width > 85 ? " hot" : "";
    const text = String(valueText);
    const body = text.endsWith("%")
      ? `${escapeHtml(text.slice(0, -1))}<i>%</i>`
      : escapeHtml(text);
    return `<div class="mtile"><span>${label}</span><b>${body}</b>
      <div class="mtrack"><i class="${cls}${hot}" style="width:${width.toFixed(1)}%"></i></div></div>`;
  }

  function scoreRing(score) {
    const tone = score == null ? "#98a1b3"
      : score >= 80 ? "#128a57" : score >= 55 ? "#b06d12" : "#cf3f3f";
    return `<div class="score-ring${score == null ? " muted" : ""}" style="--p:${score ?? 0};--c:${tone}" title="健康分 ${score ?? "–"}"><b>${score ?? "–"}</b></div>`;
  }

  function cardHtml(server) {
    const m = server.latest || {};
    const score = server.health_score;
    const status = !server.online ? ["offline", "离线"] : server.alert ? ["alert", "异常"] : ["online", "正常"];
    const memPct = pct(m.mem_used, m.mem_total);
    const diskPct = pct(m.disk_used, m.disk_total);
    const flag = countryFlag(server.country);
    const place = [server.city, server.country].filter(Boolean).join(", ");
    const systemLine = [
      server.os,
      server.cores ? `${server.cores} 核` : "",
      m.mem_total ? fmtBytes(m.mem_total) : "",
      server.org,
    ].filter(Boolean).join(" · ");
    const spark = sparkSvg(server);
    const ipLine = [place, server.ip_masked].filter(Boolean).join(" · ");

    return `<article class="wall-card v2 ${status[0]}">
      <header class="wall-card-head">
        <div class="wall-nameblock">
          <h3>${escapeHtml(server.name)}</h3>
          <p>${flag ? `${flag} ` : ""}${escapeHtml(ipLine || "位置未知")}</p>
        </div>
        ${scoreRing(score)}
      </header>
      <div class="wall-tags">
        <span class="wall-state ${status[0]}">${status[1]}</span>
        <span class="wall-os" title="${escapeHtml(systemLine)}">${escapeHtml(systemLine || "等待 Agent 信息")}</span>
      </div>
      <div class="metric-tiles">
        ${meter("CPU", server.online ? m.cpu_pct ?? NaN : NaN, server.online && Number.isFinite(m.cpu_pct) ? `${m.cpu_pct.toFixed(0)}%` : "–", "cpu")}
        ${meter("内存", server.online ? memPct : NaN, server.online ? `${memPct.toFixed(0)}%` : "–", "mem")}
        ${meter("磁盘", server.online ? diskPct : NaN, server.online ? `${diskPct.toFixed(0)}%` : "–", "disk")}
      </div>
      <div class="spark-well wall">
        <div class="spark-cap"><span>CPU · 近 1 小时</span></div>
        ${spark ? `<div class="wall-spark">${spark}</div>` : `<div class="wall-spark empty">暂无曲线</div>`}
      </div>
      <dl class="wall-facts">
        <div><dt>负载</dt><dd>${m.load1 != null ? Number(m.load1).toFixed(2) : "–"}</dd></div>
        <div><dt>延迟</dt><dd>${fmtLatency(m)}</dd></div>
        <div><dt>运行</dt><dd>${fmtUptime(m.uptime_sec)}</dd></div>
        <div><dt>下行</dt><dd>${server.online ? fmtRate(m.net_rx_bps) : "–"}</dd></div>
        <div><dt>上行</dt><dd>${server.online ? fmtRate(m.net_tx_bps) : "–"}</dd></div>
      </dl>
    </article>`;
  }

  function render(data) {
    const summary = data.summary || {};
    const servers = Array.isArray(data.servers) ? data.servers : [];
    hasData = true;
    $("wall-total").textContent = summary.total ?? servers.length;
    $("wall-online").textContent = summary.online ?? 0;
    $("wall-alert").textContent = summary.alert ?? 0;
    $("wall-offline").textContent = summary.offline ?? 0;
    $("wall-cpu").textContent = summary.cpu == null ? "–" : `${summary.cpu}%`;
    $("wall-mem").textContent = summary.mem == null ? "–" : `${summary.mem}%`;
    $("wall-grid").innerHTML = servers.map(cardHtml).join("");
    $("wall-empty").classList.toggle("hidden", servers.length > 0);
    $("wall-grid").classList.toggle("hidden", servers.length === 0);
    $("wall-error").classList.add("hidden");
    lastGeneratedAt = data.generated_at || Date.now();
    updateClock(lastGeneratedAt);
  }

  function updateClock(generatedAt) {
    const now = new Date();
    $("wall-time").textContent = now.toLocaleTimeString("zh-CN", { hour12: false });
    const updated = generatedAt ? new Date(generatedAt) : null;
    $("wall-date").textContent = updated
      ? `${updated.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} · 更新于 ${updated.toLocaleTimeString("zh-CN", { hour12: false })}`
      : "等待实时数据";
  }

  function showError() {
    if (!hasData) {
      $("wall-grid").classList.add("hidden");
      $("wall-empty").classList.add("hidden");
      $("wall-error").classList.remove("hidden");
    }
  }

  async function load() {
    try {
      const res = await fetch("/api/public/wall", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      render(await res.json());
    } catch {
      showError();
    } finally {
      clearTimeout(timer);
      timer = setTimeout(load, 20_000);
    }
  }

  setInterval(() => updateClock(lastGeneratedAt), 1000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) load();
  });
  load();
})();
