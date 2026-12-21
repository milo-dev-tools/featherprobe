import { useEffect, useRef } from "react";
import uPlot from "uplot";
import { fmtRate, pct } from "../lib/format";
import type { HistoryPoint, ServerInfo } from "../lib/types";

function sparkYRange(_u: uPlot, min: number, max: number): [number, number] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 100];
  const span = Math.max(max - min, 1);
  const pad = Math.max(6, span * 0.25);
  let lo = Math.max(0, min - pad);
  let hi = Math.min(100, max + pad);
  if (hi - lo < 24) {
    const mid = (lo + hi) / 2;
    lo = Math.max(0, mid - 12);
    hi = Math.min(100, lo + 24);
    lo = Math.max(0, hi - 24);
  }
  return [lo, hi];
}

/** Card sparkline: one uPlot instance per card, setData on realtime ticks. */
export function Sparkline({ server }: { server: ServerInfo }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<uPlot | null>(null);
  const pts = (server.spark || []).filter((p) => Array.isArray(p));
  const hasData = server.online && pts.length >= 2;
  const dataKey = hasData ? `${pts.length}:${pts[pts.length - 1][0]}:${pts[pts.length - 1][1]}` : "";

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    if (!hasData) {
      chartRef.current?.destroy();
      chartRef.current = null;
      return;
    }
    const data: uPlot.AlignedData = [pts.map((p) => p[0]), pts.map((p) => p[1])];
    const width = mount.clientWidth;
    if (!width) return;
    if (!chartRef.current) {
      chartRef.current = new uPlot({
        width, height: 38, padding: [5, 2, 3, 2],
        legend: { show: false }, cursor: { show: false }, select: { show: false } as uPlot.Select,
        scales: { x: { time: true }, y: { range: sparkYRange } },
        axes: [{ show: false }, { show: false }],
        series: [{}, {
          label: "CPU", stroke: "#3b82f6", width: 1.5,
          fill: "rgba(59,130,246,.12)", points: { show: false },
        }],
      }, data, mount);
    } else {
      if (Math.abs(chartRef.current.width - width) > 1) {
        chartRef.current.setSize({ width, height: 38 });
      }
      chartRef.current.setData(data);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataKey, hasData]);

  useEffect(() => () => { chartRef.current?.destroy(); chartRef.current = null; }, []);

  useEffect(() => {
    const onResize = () => {
      const mount = mountRef.current, chart = chartRef.current;
      if (mount && chart && mount.clientWidth) {
        chart.setSize({ width: mount.clientWidth, height: 38 });
      }
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return (
    <div className="spark" aria-hidden="true">
      <div ref={mountRef} />
      {!hasData && <span className="spark-empty">暂无曲线</span>}
    </div>
  );
}

function fmtChartTime(sec: number): string {
  return new Date(sec * 1000).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

/** Detail trend: CPU/mem % left axis, network rate right axis, tooltip. */
export function DetailChart({ history, active }: { history: HistoryPoint[]; active: boolean }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const mountRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<uPlot | null>(null);

  const seen = new Map<number, HistoryPoint>();
  for (const p of history) {
    const ts = Number(p.ts);
    if (Number.isFinite(ts) && ts > 0) seen.set(ts, p);
  }
  const points = [...seen.values()].sort((a, b) => a.ts - b.ts);
  const hasData = points.length >= 2;
  const dataKey = hasData ? `${points.length}:${points[points.length - 1].ts}` : "";

  useEffect(() => {
    const wrap = wrapRef.current, mount = mountRef.current;
    if (!wrap || !mount || !active) return;
    if (!hasData) {
      tipRef.current?.classList.add("hidden");
      chartRef.current?.setData([[], [], [], []]);
      return;
    }
    const data: uPlot.AlignedData = [
      points.map((p) => p.ts / 1000),
      points.map((p) => (Number.isFinite(p.cpu_pct) ? p.cpu_pct! : null)),
      points.map((p) => (p.mem_total ? pct(p.mem_used, p.mem_total) : null)),
      points.map((p) => (p.net_rx_bps || 0) + (p.net_tx_bps || 0)),
    ];
    const width = wrap.clientWidth;
    if (!width) return;
    if (!chartRef.current) {
      chartRef.current = new uPlot({
        width, height: 200, padding: [10, 6, 0, 0],
        legend: { show: false }, cursor: { points: { size: 6 } }, select: { show: false } as uPlot.Select,
        plugins: [{
          hooks: {
            setCursor: [(u) => {
              const tip = tipRef.current;
              if (!tip) return;
              const idx = u.cursor.idx;
              if (idx == null || (u.cursor.left ?? -1) < 0) { tip.classList.add("hidden"); return; }
              const [xs, cpu, mem, net] = u.data;
              const fmtPct = (v: number | null) => (v == null ? "–" : `${v.toFixed(1)}%`);
              tip.innerHTML =
                `<b>${fmtChartTime(xs[idx])}</b>` +
                `<span><i style="background:#3b82f6"></i>CPU ${fmtPct(cpu[idx] ?? null)}</span>` +
                `<span><i style="background:#8b5cf6"></i>内存 ${fmtPct(mem[idx] ?? null)}</span>` +
                `<span><i style="background:#10b981"></i>网络 ${fmtRate(net[idx])}</span>`;
              tip.classList.remove("hidden");
              const x = (u.cursor.left ?? 0) + u.bbox.left / devicePixelRatio;
              const y = (u.cursor.top ?? 0) + u.bbox.top / devicePixelRatio;
              const flip = x > wrap.clientWidth - 170;
              tip.style.left = `${flip ? x - 158 : x + 14}px`;
              tip.style.top = `${Math.max(6, Math.min(y - 10, wrap.clientHeight - 96))}px`;
            }],
          },
        }],
        scales: {
          x: { time: true },
          y: { range: [0, 100] },
          net: { range: (_u, _min, max) => [0, Math.max(max * 1.15, 1024)] },
        },
        axes: [
          {
            stroke: "#6b7488", space: 92, grid: { stroke: "rgba(120,140,200,.14)" },
            ticks: { stroke: "rgba(120,140,200,.25)" },
            values: (_u, splits) => splits.map((s) => fmtChartTime(s)),
          },
          {
            scale: "y", stroke: "#6b7488", size: 38,
            grid: { stroke: "rgba(120,140,200,.18)" },
            ticks: { stroke: "rgba(120,140,200,.25)" },
            splits: [0, 25, 50, 75, 100],
            values: (_u, splits) => splits.map((s) => `${s}%`),
          },
          {
            scale: "net", side: 1, stroke: "#0d9488", size: 64,
            grid: { show: false }, ticks: { stroke: "rgba(16,185,129,.3)" },
            values: (_u, splits) => splits.map((s) => fmtRate(s)),
          },
        ],
        series: [{},
          { label: "CPU", scale: "y", stroke: "#3b82f6", width: 1.8, points: { show: false } },
          { label: "内存", scale: "y", stroke: "#8b5cf6", width: 1.8, points: { show: false } },
          { label: "网络", scale: "net", stroke: "#10b981", width: 1.5, fill: "rgba(16,185,129,.08)", points: { show: false } },
        ],
      }, data, mount);
    } else {
      if (Math.abs(chartRef.current.width - width) > 1) {
        chartRef.current.setSize({ width, height: 200 });
      }
      chartRef.current.setData(data);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataKey, hasData, active]);

  useEffect(() => () => { chartRef.current?.destroy(); chartRef.current = null; }, []);
  useEffect(() => {
    const onResize = () => {
      const wrap = wrapRef.current, chart = chartRef.current;
      if (wrap && chart && wrap.clientWidth) chart.setSize({ width: wrap.clientWidth, height: 200 });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  return (
    <div ref={wrapRef} className="chart">
      <div ref={mountRef} />
      {!hasData && <div className="chart-empty">暂无历史数据（指标每 30 秒入库一条）</div>}
      <div ref={tipRef} className="chart-tooltip hidden" />
    </div>
  );
}
