// The authenticated panel and the Worker generating the public wall share
// this calculation. Only the final number goes to anonymous visitors.
const valid = n => Number.isFinite(n) && n >= 0;
const percent = n => valid(n) && n <= 100 ? n : null;
const usage = (used,total) => valid(used) && valid(total) && total > 0
  ? Math.min(100,100 * used / total) : null;

// Above the first bound the penalty grows linearly up to the second.
// Correlated pressures (e.g. CPU and load) consume the same point budget.
function signal(label,value,unit,start,end,advice,missing = "未采集") {
  const loss = valid(value) ? Math.min(1,Math.max(0,(value-start)/(end-start))) : null;
  return {label,value,unit,start,end,advice,missing,loss};
}
function part(key,title,weight,signals) {
  const worst = signals.reduce((a,s) => s.loss != null && (!a || s.loss > a.loss) ? s : a,null);
  return {key,title,weight,signals,loss:worst ? weight * worst.loss : null,
    driver:worst?.loss ? worst.label : null,
    advice:worst?.loss ? worst.advice : ""};
}

function stability(history) {
  const {observed_ms:span,offline_ms:down,outages:count} = history;
  const p = part("stability","在线稳定性",15,[]);
  if (!valid(span) || !span || span > 86_400_000 || !valid(down) || down > span ||
      !Number.isInteger(count) || count < 0) return p;
  p.observed = span;
  if (span < 300_000 && !count) return p;
  p.outages = count;
  p.offline = down;
  p.loss = Math.min(p.weight, count + 100 * down / span);
  if (p.loss) p.advice = "在告警中核对离线时间，检查 Agent 重启记录和网络连接。";
  return p;
}

export function evaluateHealth(server) {
  const m = server.latest;
  if (!server.online || !m) return {score:null,weight:0,parts:[]};
  const h = server.health_history || {};
  const cores = server.hello?.cpu_cores;
  const load = valid(cores) && cores > 0 && valid(m.load1) ? m.load1 / cores : null;
  const parts = [
    part("cpu","CPU 与负载",25,[
      signal("CPU",percent(m.cpu_pct),"%",20,100,"查看高占用进程，错开编译、压缩等密集任务。"),
      signal("每核负载",load,"",0.5,2,"检查最近 1 分钟的运行队列与阻塞进程。"),
    ]),
    part("memory","内存与 Swap",20,[
      signal("内存",usage(m.mem_used,m.mem_total),"%",40,100,"观察常驻内存趋势，排查持续增长的进程。"),
      signal("Swap",usage(m.swap_used,m.swap_total),"%",10,90,"检查是否持续换页，并评估工作负载的内存需求。",
        m.swap_total === 0 ? "未启用" : "未采集"),
    ]),
    part("disk","磁盘与 I/O",20,[
      signal("空间",usage(m.disk_used,m.disk_total),"%",50,100,"核对日志、备份和容器镜像占用，预留可用空间。"),
      signal("I/O 等待",percent(m.iowait_pct),"%",3,30,"检查磁盘延迟和并发读写，错开备份等高 I/O 任务。"),
    ]),
    part("network","网络质量",15,[
      signal("往返延迟",m.latency_ms > 0 ? m.latency_ms : null," ms",30,500,"核对节点到面板的线路和路由变化。"),
      signal("抖动",h.jitter_ms," ms",5,120,"检查近期丢包和带宽拥塞，比较不同时段的延迟。","样本不足"),
    ]),
    stability(h),
    part("pressure","系统资源压力",5,[
      signal("CPU 抢占",percent(m.steal_pct),"%",2,20,"检查宿主机资源争用，持续偏高时联系服务商。"),
      signal("CPU PSI",percent(m.cpu_psi),"%",10,80,"减少并发 CPU 任务，检查调度等待。"),
      signal("内存 PSI",percent(m.mem_psi),"%",1,20,"排查内存回收和换页压力，检查内存限制。"),
      signal("I/O PSI",percent(m.io_psi),"%",2,40,"定位阻塞读写的任务，检查存储性能。"),
    ]),
  ];
  let weight = 0, loss = 0;
  for (const p of parts) {
    if (p.loss == null) continue;
    weight += p.weight;
    loss += p.loss;
  }
  return {score: weight ? Math.round(100 * (1-loss/weight)) : null, weight, parts};
}
