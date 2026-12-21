import { fmtBytes, fmtLatency, fmtRate, fmtUptime, healthColor, healthScore, netLine, pct } from "./format";
import type { ServerInfo } from "./types";

/* Share card 1200x630 canvas, ported from the vanilla panel. */
function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function drawShareCard(canvas: HTMLCanvasElement, server: ServerInfo | undefined, hide: boolean) {
  const ctx = canvas.getContext("2d")!;
  const W = canvas.width, H = canvas.height; // 1200 x 630
  const FONT = "'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif";
  const INK = "#1c2333", MUTED = "#667085", FAINT = "#98a2b3", LINE = "rgba(15,23,42,.09)";
  const L = 84, R = W - 84; // content grid

  // Ellipsize text to maxWidth at the current font.
  const fit = (text: string, maxWidth: number) => {
    let t = String(text ?? "");
    if (ctx.measureText(t).width <= maxWidth) return t;
    while (t.length > 1 && ctx.measureText(`${t}…`).width > maxWidth) t = t.slice(0, -1);
    return `${t}…`;
  };
  const now = new Date();
  const timeText = now.toLocaleString("zh-CN", { hour12: false });

  // --- backdrop: clean light gray + faint dot grid (panel language) ---
  ctx.fillStyle = "#eef0f3"; ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "rgba(15,23,42,.06)";
  for (let x = 22; x < W; x += 28) for (let y = 22; y < H; y += 28) {
    ctx.beginPath(); ctx.arc(x, y, 1.5, 0, Math.PI * 2); ctx.fill();
  }
  // --- glass card ---
  ctx.save();
  ctx.shadowColor = "rgba(15,23,42,.10)"; ctx.shadowBlur = 28; ctx.shadowOffsetY = 10;
  roundRect(ctx, 36, 32, W - 72, H - 64, 32);
  ctx.fillStyle = "rgba(255,255,255,.80)"; ctx.fill();
  ctx.restore();
  roundRect(ctx, 36, 32, W - 72, H - 64, 32);
  ctx.strokeStyle = "rgba(255,255,255,.95)"; ctx.lineWidth = 2; ctx.stroke();
  roundRect(ctx, 37, 33, W - 74, H - 66, 31);
  ctx.strokeStyle = LINE; ctx.lineWidth = 1; ctx.stroke();

  // --- header: brand left, status pill + time right ---
  ctx.beginPath(); ctx.arc(L + 11, 84, 11, 0, Math.PI * 2);
  ctx.fillStyle = INK; ctx.fill();
  ctx.beginPath(); ctx.arc(L + 11, 84, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = "#fff"; ctx.fill();
  ctx.font = `700 30px ${FONT}`; ctx.fillStyle = INK; ctx.textAlign = "left";
  ctx.fillText("NodePulse", L + 34, 95);
  const brandW = ctx.measureText("NodePulse").width;
  ctx.font = `400 20px ${FONT}`; ctx.fillStyle = FAINT;
  ctx.fillText("节点脉冲", L + 34 + brandW + 12, 95);

  const online = !!server?.online;
  const statusText = server ? (online ? "在线" : "离线") : "无数据";
  ctx.font = `600 20px ${FONT}`;
  const pillText = `${statusText} · ${timeText}`;
  const pillW = ctx.measureText(pillText).width + 52;
  roundRect(ctx, R - pillW, 62, pillW, 44, 22);
  ctx.fillStyle = online ? "rgba(22,163,74,.10)" : "rgba(100,116,139,.10)"; ctx.fill();
  ctx.beginPath(); ctx.arc(R - pillW + 24, 84, 7, 0, Math.PI * 2);
  ctx.fillStyle = online ? "#16a34a" : "#94a3b8"; ctx.fill();
  if (online) {
    ctx.beginPath(); ctx.arc(R - pillW + 24, 84, 12, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(22,163,74,.35)"; ctx.lineWidth = 3; ctx.stroke();
  }
  ctx.fillStyle = online ? "#15803d" : MUTED;
  ctx.fillText(pillText, R - pillW + 42, 92);

  ctx.fillStyle = LINE; ctx.fillRect(L, 126, R - L, 1);

  if (!server) {
    ctx.font = `400 28px ${FONT}`; ctx.fillStyle = MUTED;
    ctx.fillText("暂无服务器数据", L, 220);
    ctx.font = `400 20px ${FONT}`; ctx.fillStyle = FAINT;
    ctx.fillText(`NodePulse · 生成于 ${timeText}`, L, 586);
    return;
  }

  const m = server.latest || {};
  const score = healthScore(server);

  // --- title row: server name + health score box ---
  const boxW = 188, boxX = R - boxW, boxY = 148, boxH = 92;
  ctx.font = `700 52px ${FONT}`; ctx.fillStyle = INK;
  ctx.fillText(fit(server.name, boxX - L - 36), L, 196);

  const net = netLine(server);
  const sub = hide
    ? "主机名 / IP / 地区 / 运营商已隐藏"
    : [net ? `${net.flag ? `${net.flag} ` : ""}${net.text}` : "",
       server.hello?.hostname || ""].filter(Boolean).join("  ·  ") || server.id;
  ctx.font = `400 23px ${FONT}`; ctx.fillStyle = MUTED;
  ctx.fillText(fit(sub, boxX - L - 36), L, 234);

  roundRect(ctx, boxX, boxY, boxW, boxH, 20);
  ctx.fillStyle = "rgba(15,23,42,.04)"; ctx.fill();
  ctx.strokeStyle = LINE; ctx.lineWidth = 1; ctx.stroke();
  ctx.textAlign = "center";
  ctx.font = `800 54px ${FONT}`; ctx.fillStyle = healthColor(score);
  ctx.fillText(String(score ?? "–"), boxX + boxW / 2, boxY + 58);
  ctx.font = `400 19px ${FONT}`; ctx.fillStyle = MUTED;
  ctx.fillText("健康分", boxX + boxW / 2, boxY + 84);
  ctx.textAlign = "left";

  // --- metric bars: label | bar | percent + usage (right aligned) ---
  const rows: [string, number, string, string][] = [
    ["CPU", m.cpu_pct || 0,
      server.latest ? `${(m.cpu_pct || 0).toFixed(0)}%${server.hello?.cpu_cores ? ` · ${server.hello.cpu_cores} 核` : ""}` : "–",
      "#3b82f6"],
    ["内存", pct(m.mem_used, m.mem_total),
      server.latest ? `${pct(m.mem_used, m.mem_total).toFixed(0)}% · ${fmtBytes(m.mem_used)} / ${fmtBytes(m.mem_total)}` : "–",
      "#8b5cf6"],
    ["磁盘", pct(m.disk_used, m.disk_total),
      server.latest ? `${pct(m.disk_used, m.disk_total).toFixed(0)}% · ${fmtBytes(m.disk_used)} / ${fmtBytes(m.disk_total)}` : "–",
      "#0d9488"],
  ];
  const barX = L + 92, barW = 520;
  rows.forEach(([label, value, text, color], i) => {
    const cy = 278 + i * 44;
    ctx.font = `500 23px ${FONT}`; ctx.fillStyle = MUTED;
    ctx.fillText(label, L, cy + 8);
    roundRect(ctx, barX, cy - 8, barW, 16, 8);
    ctx.fillStyle = "rgba(120,140,200,.18)"; ctx.fill();
    if (server.latest && value > 0) {
      roundRect(ctx, barX, cy - 8, Math.max(16, barW * Math.min(100, value) / 100), 16, 8);
      ctx.fillStyle = value > 85 ? "#dc2626" : color; ctx.fill();
    }
    ctx.font = `600 23px ${FONT}`; ctx.fillStyle = INK; ctx.textAlign = "right";
    ctx.fillText(text, R, cy + 8);
    ctx.textAlign = "left";
  });

  // --- sparkline: own titled section, never overlaps text ---
  const pts = (server.spark || []).filter((p) => Array.isArray(p) && Number.isFinite(p[1]));
  const spark = pts.map((p) => p[1]);
  const spanMin = pts.length >= 2 ? Math.max(1, Math.round((pts[pts.length - 1][0] - pts[0][0]) / 60)) : 0;
  ctx.font = `600 21px ${FONT}`; ctx.fillStyle = INK;
  ctx.fillText(spanMin ? `CPU 趋势 · 最近 ${spanMin} 分钟` : "CPU 趋势", L, 408);
  if (spark.length >= 2) {
    const avg = spark.reduce((a, b) => a + b, 0) / spark.length;
    ctx.font = `400 20px ${FONT}`; ctx.fillStyle = MUTED; ctx.textAlign = "right";
    ctx.fillText(`当前 ${(m.cpu_pct || 0).toFixed(0)}% · 平均 ${avg.toFixed(0)}% · 峰值 ${Math.max(...spark).toFixed(0)}%`, R, 408);
    ctx.textAlign = "left";
  }
  const chartX = L, chartY = 422, chartW = R - L, chartH = 68;
  roundRect(ctx, chartX, chartY, chartW, chartH, 16);
  ctx.fillStyle = "rgba(59,130,246,.05)"; ctx.fill();
  ctx.strokeStyle = LINE; ctx.lineWidth = 1; ctx.stroke();
  if (spark.length >= 2) {
    const padX = 18, padY = 12;
    const lo = Math.max(0, Math.min(...spark) - 6);
    const hi = Math.min(100, Math.max(lo + 24, Math.max(...spark) + 6));
    const px = (i: number) => chartX + padX + (i / (spark.length - 1)) * (chartW - padX * 2);
    const py = (v: number) => chartY + chartH - padY -
      ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (chartH - padY * 2);
    // faint mid gridline
    ctx.strokeStyle = "rgba(15,23,42,.06)"; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(chartX + padX, chartY + chartH / 2);
    ctx.lineTo(chartX + chartW - padX, chartY + chartH / 2);
    ctx.stroke();
    // area fill
    ctx.beginPath();
    spark.forEach((v, i) => (i === 0 ? ctx.moveTo(px(i), py(v)) : ctx.lineTo(px(i), py(v))));
    ctx.lineTo(px(spark.length - 1), chartY + chartH - 4);
    ctx.lineTo(px(0), chartY + chartH - 4);
    ctx.closePath();
    ctx.fillStyle = "rgba(59,130,246,.14)"; ctx.fill();
    // line + end dot
    ctx.beginPath();
    spark.forEach((v, i) => (i === 0 ? ctx.moveTo(px(i), py(v)) : ctx.lineTo(px(i), py(v))));
    ctx.strokeStyle = "#3b82f6"; ctx.lineWidth = 3; ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(px(spark.length - 1), py(spark[spark.length - 1]), 5, 0, Math.PI * 2);
    ctx.fillStyle = "#3b82f6"; ctx.fill();
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 2; ctx.stroke();
  } else {
    ctx.font = `400 20px ${FONT}`; ctx.fillStyle = FAINT; ctx.textAlign = "center";
    ctx.fillText(server.online ? "曲线数据采集中…" : "离线 · 暂无曲线数据", W / 2, chartY + chartH / 2 + 7);
    ctx.textAlign = "left";
  }

  // --- bottom stats: five evenly spaced blocks with dividers ---
  const stats: [string, string][] = [
    ["↓ 下载", server.latest ? fmtRate(m.net_rx_bps) : "–"],
    ["↑ 上传", server.latest ? fmtRate(m.net_tx_bps) : "–"],
    ["负载", server.latest ? Number(m.load1 || 0).toFixed(2) : "–"],
    ["运行", server.latest ? fmtUptime(m.uptime_sec) : "–"],
    ["延迟", fmtLatency(m)],
  ];
  const colW = (R - L) / stats.length;
  stats.forEach(([label, value], i) => {
    const x = L + i * colW;
    if (i > 0) { ctx.fillStyle = LINE; ctx.fillRect(x - 1, 506, 1, 34); }
    ctx.font = `400 19px ${FONT}`; ctx.fillStyle = FAINT;
    ctx.fillText(label, x + (i ? 24 : 0), 520);
    ctx.font = `700 26px ${FONT}`; ctx.fillStyle = INK;
    ctx.fillText(value, x + (i ? 24 : 0), 550);
  });

  // --- footer ---
  ctx.fillStyle = LINE; ctx.fillRect(L, 562, R - L, 1);
  ctx.font = `400 18px ${FONT}`; ctx.fillStyle = FAINT;
  ctx.fillText(`NodePulse · 生成于 ${timeText}`, L, 586);
  ctx.textAlign = "right";
  ctx.fillText("服务器探针 · 实时健康监控", R, 586);
  ctx.textAlign = "left";
}


