import type { Metrics, ServerInfo } from "./types";

export function fmtBytes(n?: number | null): string {
  if (!Number.isFinite(n) || !n || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
export const fmtRate = (n?: number | null) => `${fmtBytes(n || 0)}/s`;

export function fmtUptime(sec?: number | null): string {
  if (!Number.isFinite(sec) || !sec || sec <= 0) return "–";
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  return d > 0 ? (h > 0 ? `${d}天${h}时` : `${d}天`) : h > 0 ? `${h}时${m}分` : `${m}分`;
}

export const pct = (used?: number, total?: number) =>
  total && total > 0 ? Math.min(100, ((used || 0) / total) * 100) : 0;

export function fmtLatency(m?: Metrics | null): string {
  const v = m?.latency_ms;
  if (!Number.isFinite(v) || !v || v <= 0) return "–";
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;
}

export function countryFlag(country?: string): string {
  const code = String(country || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return "";
  return String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

export function netLine(server: ServerInfo) {
  const net = server.net;
  if (!net || (!net.country && !net.city && !net.ip && !net.as_org && !net.asn)) return null;
  const place = [net.city, net.country].filter(Boolean).join(", ");
  const org = net.as_org ? (net.asn ? `AS${net.asn} ${net.as_org}` : net.as_org)
    : net.asn ? `AS${net.asn}` : "";
  const text = [place, net.ip, org].filter(Boolean).join(" · ");
  const flag = countryFlag(net.country);
  return { flag, chip: flag ? `${flag} ${net.country}` : net.country || net.colo || "—", text };
}

export function fmtDurationMs(ms?: number | null): string {
  if (!Number.isFinite(ms) || ms == null || ms < 0) return "–";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时 ${min % 60} 分`;
  return `${Math.floor(hour / 24)} 天 ${hour % 24} 小时`;
}

export const fmtDateTime = (ts?: number | null) =>
  ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : "–";

/** Health score 0–100 (same formula as the vanilla panel). */
export function healthScore(server: ServerInfo): number | null {
  const m = server.latest;
  if (!server.online || !m) return null;
  let score = 100;
  score -= Math.min(36, Math.max(0, (m.cpu_pct || 0) - 40) * 0.55);
  score -= Math.min(30, Math.max(0, pct(m.mem_used, m.mem_total) - 50) * 0.55);
  score -= Math.min(30, Math.max(0, pct(m.disk_used, m.disk_total) - 60) * 0.7);
  const cores = server.hello?.cpu_cores || 0;
  if (cores > 0 && m.load1 != null) {
    score -= Math.min(20, Math.max(0, m.load1 / cores - 1) * 10);
  }
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function isAlert(server: ServerInfo): boolean {
  const m = server.latest;
  if (!server.online) return true;
  if (!m) return false;
  return (m.cpu_pct || 0) > 85 || pct(m.mem_used, m.mem_total) > 85 || pct(m.disk_used, m.disk_total) > 85;
}

export const healthColor = (s: number | null) =>
  s == null ? "#9aa3b8" : s >= 80 ? "#16a34a" : s >= 55 ? "#d97706" : "#dc2626";
