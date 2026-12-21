import { memo } from "react";
import {
  countryFlag, fmtBytes, fmtDateTime, fmtDurationMs, fmtLatency, fmtRate,
  fmtUptime, healthColor, healthScore, isAlert, netLine, pct,
} from "../lib/format";
import type { AlertEvent, ServerInfo } from "../lib/types";
import { Sparkline } from "./charts";

function BarRow({ label, value, text, cls }: { label: string; value: number; text: string; cls: string }) {
  return (
    <div className="bar-row">
      <span>{label}</span>
      <span className="bar">
        <i className={`${cls}${value > 85 ? " hot" : ""}`} style={{ width: `${Math.min(100, value).toFixed(1)}%` }} />
      </span>
      <span className="bar-val">{text}</span>
    </div>
  );
}

export const NodeCard = memo(function NodeCard({ server, selected, onOpen }: {
  server: ServerInfo; selected: boolean; onOpen: (id: string) => void;
}) {
  const m = server.latest || {};
  const score = healthScore(server);
  const status = !server.online ? ["offline", "离线"] : isAlert(server) ? ["warnstate", "告警"] : ["online", "在线"];
  const memPct = pct(m.mem_used, m.mem_total), diskPct = pct(m.disk_used, m.disk_total);
  const hello = server.hello || {};
  const spec = [
    hello.hostname,
    hello.cpu_cores ? `${hello.cpu_cores} 核` : "",
    m.mem_total ? fmtBytes(m.mem_total) : "",
    hello.os,
  ].filter(Boolean).join(" · ");
  const net = netLine(server);
  const chip = net ? net.chip : hello.arch || "—";
  return (
    <article
      className={`glass node-card ${server.online ? "" : "offline"} ${selected ? "selected" : ""}`}
      data-id={server.id} tabIndex={0}
      onClick={() => onOpen(server.id)}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(server.id); } }}
    >
      <div className="card-head">
        <span className={`dot ${server.online ? "on" : "off"}`}
          style={status[0] === "alert" ? { background: "var(--amber)", boxShadow: "0 0 8px rgba(217,119,6,.7)" } : undefined} />
        <span className="card-name">{server.name}</span>
        <span className={`np-status ${status[0]}`}>{status[1]}</span>
        <span className="card-health">
          <b style={{ color: healthColor(score) }}>{score ?? "–"}</b><small>健康分</small>
        </span>
      </div>
      <div className="card-sub" title={net ? net.text : spec || server.id}>
        <span className="spec-chip">{chip}</span>{net ? net.text : spec || server.id}
      </div>
      {net && spec && <div className="card-sub2" title={spec}>{spec}</div>}
      <div className="bars">
        <BarRow label="CPU" value={m.cpu_pct || 0} cls="cpu"
          text={server.latest ? `${(m.cpu_pct || 0).toFixed(0)}%` : "–"} />
        <BarRow label="内存" value={memPct} cls="mem"
          text={server.latest ? `${memPct.toFixed(0)}%` : "–"} />
        <BarRow label="磁盘" value={diskPct} cls="disk"
          text={server.latest ? `${diskPct.toFixed(0)}%` : "–"} />
      </div>
      <Sparkline server={server} />
      <div className="card-foot">
        <span className="rate">↓ <b>{server.online ? fmtRate(m.net_rx_bps) : "–"}</b></span>
        <span className="rate">↑ <b>{server.online ? fmtRate(m.net_tx_bps) : "–"}</b></span>
        <span>负载 <b>{m.load1 != null ? Number(m.load1).toFixed(2) : "–"}</b></span>
        <span>运行 <b>{fmtUptime(m.uptime_sec)}</b></span>
        <span>延迟 <b>{fmtLatency(m)}</b></span>
      </div>
    </article>
  );
});

const ALERT_META: Record<string, { icon: string; label: string; cls: string }> = {
  offline: { icon: "🔴", label: "节点离线", cls: "critical" },
  cpu: { icon: "⚠️", label: "CPU 超阈值", cls: "warning" },
  memory: { icon: "⚠️", label: "内存超阈值", cls: "warning" },
  disk: { icon: "⚠️", label: "磁盘超阈值", cls: "warning" },
  recovery: { icon: "🟢", label: "已恢复", cls: "recovery" },
};

export function AlertCard({ event, server, now, onOpen }: {
  event: AlertEvent; server?: ServerInfo; now: number; onOpen?: (id: string) => void;
}) {
  const meta = ALERT_META[event.type] || { icon: "⚠️", label: event.type, cls: "warning" };
  const metricLabel = ({ cpu: "CPU", memory: "内存", disk: "磁盘", offline: "离线" } as Record<string, string>)[event.metric || ""] || "";
  const title = event.type === "recovery" && metricLabel ? `${metricLabel}恢复` : meta.label;
  const duration = event.status === "active" ? now - event.started_at : event.duration_ms;
  const trigger = event.type === "offline"
    ? "Agent 连接中断，超过离线宽限仍未恢复"
    : event.value != null
      ? `${metricLabel || "指标"} ${Number(event.value).toFixed(1)}%` +
        (event.threshold != null ? ` / 阈值 ${event.threshold}%` : "") +
        (event.peak_value != null && event.peak_value !== event.value
          ? ` · 峰值 ${Number(event.peak_value).toFixed(1)}%` : "")
      : "—";
  const flag = countryFlag(server?.net?.country);
  const message = String(event.message || "")
    .replace(/^[🔴🟢⚠️✅]\s*/u, "")
    .replace(/（最后上报 [^）]+）/, "");
  return (
    <article className={`alert-card ${meta.cls} ${event.status}`} tabIndex={0}
      title="点击查看服务器详情"
      onClick={() => onOpen?.(event.server_id)}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen?.(event.server_id); } }}>
      <div className="alert-card-icon" aria-hidden="true">{meta.icon}</div>
      <div className="alert-card-main">
        <div className="alert-card-top">
          <h3>{title}</h3>
          <span className={`alert-status ${event.status}`}>{event.status === "active" ? "进行中" : "已恢复"}</span>
        </div>
        <p className="alert-server">{flag ? `${flag} ` : ""}<b>{event.server_name}</b><span>{event.group || "未分组"}</span></p>
        <p className="alert-message">{message}</p>
        <dl className="alert-meta">
          <div><dt>触发值</dt><dd>{trigger}</dd></div>
          <div><dt>发生时间</dt><dd>{fmtDateTime(event.started_at)}</dd></div>
          <div><dt>持续时长</dt><dd>{fmtDurationMs(duration)}</dd></div>
          {event.recovered_at && event.type !== "recovery" && (
            <div><dt>恢复时间</dt><dd>{fmtDateTime(event.recovered_at)}</dd></div>
          )}
        </dl>
      </div>
    </article>
  );
}
