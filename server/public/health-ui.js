import {evaluateHealth} from "./health.js";

const el = id => document.getElementById(id);
const dialog = el("health-dialog");
const cache = new WeakMap();
let selected, rendered, source;

// Sorting and rendering a card, wall and drawer often reuse the same frame.
function read(server) {
  const memo = cache.get(server);
  const cores = server.hello?.cpu_cores;
  if (memo && memo.latest === server.latest && memo.history === server.health_history &&
      memo.online === server.online && memo.cores === cores) return memo.result;
  const result = evaluateHealth(server);
  cache.set(server,{latest:server.latest,history:server.health_history,online:server.online,cores,result});
  return result;
}

function duration(ms) {
  if (ms < 60_000) return Math.floor(ms/1000) + " 秒";
  const minutes = Math.floor(ms/60_000);
  if (minutes < 60) return minutes + " 分钟";
  return Math.floor(minutes/60) + " 小时" + (minutes%60 ? " " + minutes%60 + " 分" : "");
}
function observation(part) {
  if (part.key === "stability") {
    if (part.loss == null) return part.observed ? "已观测 " + duration(part.observed) + "，满 5 分钟后计分" : "正在收集在线记录";
    return `已观测 ${duration(part.observed)} · 离线 ${part.outages} 次${part.offline ? "，共 " + duration(part.offline) : ""}`;
  }
  if (part.key === "pressure" && part.loss == null) return "未采集 CPU 抢占和 PSI 数据";
  const values = [];
  const noPsi = part.key === "pressure" && part.signals.slice(1).every(p=>p.loss==null);
  for (const s of part.signals) {
    if (noPsi && s.label.endsWith("PSI")) continue;
    const text = s.loss == null ? s.missing : Number(s.value.toFixed(s.unit ? 1 : 2)) + s.unit;
    const value = s.label + " " + text;
    values.push(part.driver === s.label ? `<strong>${value}</strong>` : `<span>${value}</span>`);
  }
  if (noPsi) values.push("PSI 不可用");
  return values.join(" · ");
}

function row(part) {
  const tone = part.loss == null ? "neutral" : !part.loss ? "success"
    : part.loss >= part.weight/2 ? "danger" : "warning";
  const label = part.loss == null ? "未计分" : !part.loss ? "满分"
    : part.loss < 0.1 ? "扣分 &lt; 0.1" : "−" + Number(part.loss.toFixed(1)) + " 分";
  // Labels, advice and thresholds come from the local rules. No remote
  // strings are interpolated here; the server name uses textContent below.
  return `<section class="health-row" data-dimension="${part.key}">
    <div><strong>${part.title}</strong><small>${part.weight} 分</small>
      <span data-pill="${tone}">${label}</span></div>
    <p>${observation(part)}</p>
    ${part.advice ? `<p class="health-tip">${part.advice}</p>` : ""}
  </section>`;
}

function draw(server) {
  const report = read(server);
  el("health-name").textContent = server.name;
  if (rendered === report) return;
  rendered = report;
  const {score,weight,parts} = report;
  const ring = el("health-total");
  ring.textContent = score ?? "–";
  ring.parentElement.style.setProperty("--c",healthTone(score));
  ring.parentElement.style.setProperty("--p",score ?? 0);
  el("health-title").textContent = score == null ? "暂无健康分" : "健康分明细";
  const used = parts.filter(p => p.loss != null).length;
  el("health-summary").textContent = !server.online ? "服务器离线，暂停评分。"
    : score == null ? "等待有效的 Agent 采样。"
    : `${used} / 6 项参与评分${weight === 100 ? " · 满分 100 分" : " · 按 " + weight + " 分折算为百分制"}`;
  el("health-parts").innerHTML = parts.map(row).join("");
  el("health-rules").hidden = !parts.length;
  if (parts.length && !el("health-limits").childElementCount) {
    el("health-limits").innerHTML = parts.flatMap(p=>p.signals).map(s=>
      `<div><span>${s.label}</span><b>${s.start}${s.unit} → ${s.end}${s.unit}</b></div>`).join("");
  }
}

function close() {
  if (dialog.open) dialog.close();
  selected = rendered = null;
  for (const id of ["health-name","health-total","health-summary","health-parts"]) el(id).replaceChildren();
  el("health-rules").open = false;
  const ring = el("health-total").parentElement;
  ring.style.removeProperty("--p");
  ring.style.removeProperty("--c");
  if (source?.isConnected) source.focus({preventScroll:true});
  source = null;
}
el("health-close").onclick = close;
dialog.oncancel = e => { e.preventDefault(); close(); };
dialog.onclick = e => {
  if (e.target !== dialog) return;
  const b = dialog.getBoundingClientRect();
  if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) close();
};
window.healthUI = {
  score:server => read(server).score,
  open(server,button) {
    if (!server) return;
    selected = server.id;
    source = button;
    draw(server);
    dialog.showModal();
    dialog.querySelector(".health-body").scrollTop = 0;
  },
  sync(servers) {
    if (!dialog.open) return;
    const server = servers.get(selected);
    if (server) draw(server);
    else close();
  },
  close,
};
