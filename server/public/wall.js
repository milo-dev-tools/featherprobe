import {landscape, paintTree, seedFor} from "./forest-art.js?v=2";
import {createFlock} from "./forest-birds.js?v=1";

const $ = id => document.getElementById(id);
const wall = $("public-wall"), forest = $("forest"), grid = $("wall-grid");
const detail = $("tree-dialog"), about = $("about");
let servers = [], page = 0, selected = null, cards = false;
const flock = createFlock($("flock"));
const seasonNames = {spring:"春季", summer:"夏季", autumn:"秋季", winter:"冬季"};
let season, midnightTimer;

function localSeason(now) {
  const m=now.getMonth()+1;
  if (m<3 || m===12) return "winter";
  if (m<6) return "spring";
  return m<9 ? "summer" : "autumn";
}

// Resolve midnight in the visitor's local calendar, including DST. Do not
// depend on the next server poll or a months-long setTimeout.
function syncSeason() {
  clearTimeout(midnightTimer);
  const now=new Date();
  if (!document.hidden) {
    const midnight=new Date(now.getFullYear(),now.getMonth(),now.getDate()+1);
    midnightTimer=setTimeout(()=>{
      if (syncSeason()) drawForest();
    }, midnight-now);
  }
  const next=localSeason(now);
  if (season===next) return false;
  season=next;
  forest.dataset.season=$("season").dataset.season=season;
  $("season-name").textContent=seasonNames[season];
  $("stages").replaceChildren();
  if (about.open) buildGuide();
  return true;
}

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
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const value = n / (1024 ** i);
  return `${value.toFixed(value >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtRate(bytes) {
  return Number.isFinite(bytes) ? fmtBytes(bytes) + "/s" : "–";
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
  const score = Number.isFinite(server.health_score) ? server.health_score : null;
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


const phases = [
  {name:"新芽", start:0, size:.55},
  {name:"树苗", start:3600, size:.68},
  {name:"小树", start:86400, size:.76},
  {name:"大树", start:7*86400, size:.91},
  {name:"结果", start:30*86400, size:1},
];

function phase(seconds) {
  return phases.findLastIndex(p=>seconds>=p.start);
}
function stable(server) {
  return Math.max(0, Number(server.stable_seconds) || 0);
}
function duration(sec, exact=false) {
  if (sec<60) return "不足 1 分钟";
  const days=Math.floor(sec/86400), hours=Math.floor(sec%86400/3600), mins=Math.floor(sec%3600/60);
  return [days && days+" 天",hours && hours+" 小时",mins && mins+" 分钟"]
    .filter(Boolean).slice(0,exact?3:1).join(" ");
}
function condition(s) {
  return !s.online ? "offline" : s.alert ? "alert" : "online";
}
function description(s) {
  return !s.online ? "离线" : s.alert ? "异常" : !s.growing ? "暂停生长" : "生长中";
}
function growth(server) {
  const seconds=stable(server), stage=phase(seconds), next=phases[stage+1];
  const progress=next?(seconds-phases[stage].start)/(next.start-phases[stage].start):1;
  const line=next ? "距"+next.name+"还有 "+duration(next.start-seconds) : "已长成，稳定时长持续累计";
  return '<section class="growth '+condition(server)+'"><div><strong>'+phases[stage].name+
    '</strong><span><i></i>'+description(server)+'</span></div><div>累计稳定 '+duration(seconds,true)+
    '</div><progress max="1" value="'+progress+'" aria-label="当前阶段生长进度"></progress><small>'+line+'</small></section>';
}

function showTree(i) {
  const s=servers[i];
  if (!s) return;
  selected=i;
  $("tree-detail").innerHTML=cardHtml(s)+growth(s);
  if (!detail.open) detail.showModal();
}

function buildGuide() {
  if ($("stages").childElementCount) return;
  phases.forEach((p,i)=>{
    const stage=document.createElement("div"), tree=document.createElement("canvas");
    stage.innerHTML="<b>"+p.name+"</b><span>"+(i===0?"起始":duration(p.start))+"</span>";
    tree.style.width=(p.size*100)+"%";
    tree.setAttribute("aria-hidden","true");
    paintTree(tree,20,i,"online",season);
    stage.prepend(tree);
    $("stages").append(stage);
  });
}

// Back and front rows are offset so labels remain readable as trees mature.
// A narrow screen gets three shorter rows, and large fleets get more clearings.
function layout(w,h) {
  const narrow = w<640;
  const cols = narrow ? (w<540?2:3) : Math.min(6,Math.max(3,Math.floor(w/255)));
  const rows = narrow && h>=735 && (h>=810 || servers.length<=cols*3) ? 3 : 2;
  const limit = cols*rows;
  const pages = Math.ceil(servers.length/limit);
  page=Math.min(Math.max(0,pages-1),page);
  const start=page*limit, count=Math.min(limit,servers.length-start);
  const lines=count<=Math.min(3,cols)?1:Math.min(rows,Math.max(2,Math.ceil(count/cols)));
  const positions=[];
  const bottom=h-(pages>1 ? (w<=850?153:126) : (narrow?95:113));
  const top=h*(lines===3 ? .476 : narrow ? .54 : .508);
  const step=(bottom-top)/Math.max(1,lines-1);
  const headerEnd=$("counts").getBoundingClientRect().bottom+wall.scrollTop;
  const jitter=lines===3 ? 4 : Math.min(13,h*.012);
  const tagHeight=narrow?48:58;
  for(let row=0;row<lines;row++){
    const n=Math.floor(count/lines)+(row>=lines-count%lines ? 1 : 0);
    const y=lines===1 ? Math.min(.7*h,bottom) : top+step*row;
    const offset=lines===1 || n===1 ? 0 : (row%2 ? 1 : -1)*(narrow ? .062 : .18);
    for(let j=0;j<n;j++){
      const x=(j+.5+offset)*w/n;
      const base=y+(j%2?1:-1)*jitter;
      const clearance=row ? step-tagHeight-2*jitter-6 : base-headerEnd-12;
      const space=Math.min(w/n*.82, h*(lines===1 ? .45 : .36), 430);
      // Keep the lower tree clear of the previous row's label even at full size.
      const rowLimit=lines===3 && !row ? (step-tagHeight-2*jitter)*1.26 : Infinity;
      positions.push({x,y:base,max:Math.max(52,Math.min(space,clearance/.88,rowLimit)),
        label:Math.min(w/n-10,2*Math.min(x,w-x)-10,200)});
    }
  }
  return {pages,start,positions};
}

function drawForest() {
  if (forest.hidden || document.hidden) return;
  const w=forest.clientWidth, h=forest.clientHeight;
  if (!w || !h) return;
  const scene=$("landscape"), key=w+"x"+h+"-"+season;
  if (key!==scene.dataset.size) {
    landscape(scene,w,h,season);
    scene.dataset.size=key;
  }
  flock.update(w,h,season);
  const {pages,start,positions}=layout(w,h);
  $("plots").hidden=pages<2;
  $("plot-number").textContent=(page+1)+" / "+pages;
  $("previous").disabled=!page;
  $("next").disabled=page+1>=pages;
  const trees=$("trees");
  while(trees.childElementCount>positions.length) trees.lastElementChild.remove();
  positions.forEach(({x,y,max,label},index)=>{
    const i=start+index,s=servers[i], seconds=stable(s);
    const stage=phase(seconds), state=condition(s);
    const seed=seedFor([s.name,s.group,s.country].join("/"));
    const next=phases[stage+1], current=phases[stage];
    const size=current.size+(next?(next.size-current.size)*(seconds-current.start)/(next.start-current.start):0);
    let button=trees.children[index];
    if (!button) {
      button=document.createElement("button");
      button.type="button";
      button.innerHTML='<canvas aria-hidden="true"></canvas><span class="tree-tag frost"><span><i></i><b></b></span><small></small></span>';
      button.addEventListener("click",()=>showTree(Number(button.dataset.index)));
      trees.append(button);
    }
    const caption=s.growing ? (seconds<60?"刚刚发芽":"稳定 "+duration(seconds)) :
      description(s)+" · "+current.name;
    button.className="tree "+state;
    button.dataset.index=i;
    button.style.left=x+"px";
    button.style.top=y+"px";
    button.style.setProperty("--size",Math.round(max*size)+"px");
    button.style.setProperty("--label",label+"px");
    button.querySelector("b").textContent=s.name;
    button.querySelector("small").textContent=caption;
    button.setAttribute("aria-label",s.name+"，"+current.name+"，"+description(s)+"，累计稳定 "+duration(seconds,true));
    const canvas=button.querySelector("canvas");
    const visual=[seed,stage,state,season].join("-");
    if (canvas.dataset.tree!==visual) {
      paintTree(canvas,seed,stage,state,season);
      canvas.dataset.tree=visual;
    }
  });
}

function setMode(asCards) {
  syncSeason();
  cards=asCards;
  wall.classList.toggle("cards",cards);
  $("wall-heading").textContent=cards?"服务器状态墙":"服务器森林";
  $("forest-mode").setAttribute("aria-pressed",!cards);
  $("card-mode").setAttribute("aria-pressed",cards);
  forest.hidden=cards || !servers.length;
  $("season").hidden=forest.hidden;
  if (forest.hidden) flock.pause();
  grid.hidden=!cards || !servers.length;
  if(!grid.hidden) grid.innerHTML=servers.map(cardHtml).join("");
  else grid.replaceChildren();
  drawForest();
}

function message(text) {
  $("wall-message").textContent=text;
  $("wall-message").hidden=!text;
}

function clear(text) {
  servers=[]; page=0;
  detail.close();about.close();
  $("tree-detail").replaceChildren();
  $("trees").replaceChildren();
  $("counts").hidden=true;
  wall.querySelector("footer").hidden=true;
  for(const id of ["wall-total","wall-online","wall-alert","wall-offline","wall-mem","wall-cpu","wall-date"]) $(id).textContent="";
  setMode(cards);
  message(text);
}

function render(data) {
  if(!Array.isArray(data.servers)) throw Error("Invalid response");
  if(!data.servers.length) return clear("暂无可展示的服务器");
  const previous=servers.length===data.servers.length ? servers[selected] : null;
  servers=data.servers;
  const summary=data.summary;
  $("counts").hidden=false;
  wall.querySelector("footer").hidden=false;
  $("wall-total").textContent=servers.length;
  $("wall-online").textContent=summary.online;
  $("wall-alert").textContent=servers.filter(s=>s.alert && s.online).length;
  $("wall-offline").textContent=summary.offline;
  for(const id of ["cpu","mem"]) $("wall-"+id).textContent=summary[id]==null?"–":summary[id]+"%";
  $("wall-date").textContent="更新于 "+new Date(data.generated_at).toLocaleTimeString("zh-CN",{hour12:false});
  message("");
  setMode(cards);
  if (detail.open) {
    const current=servers[selected];
    if (!current || current.name!==previous?.name || current.group!==previous.group) detail.close();
    else showTree(selected);
  }
}

let timer, request;
async function load() {
  clearTimeout(timer);
  request?.abort();
  const controller=request=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),12000);
  try {
    const res=await fetch("/api/public/wall",{cache:"no-store",credentials:"omit",signal:controller.signal});
    if(request!==controller) return;
    if ([401,403,404].includes(res.status)) return clear("公开状态墙未开启");
    if (!res.ok) throw Error("Unavailable");
    const data=await res.json();
    if(request===controller) render(data);
  } catch {
    if (request===controller) clear("暂时无法获取服务器状态，稍后自动重试");
  } finally {
    clearTimeout(timeout);
    if(request===controller) {
      request=null;
      if(!document.hidden) timer=setTimeout(load,20000);
    }
  }
}

$("card-mode").onclick=()=>setMode(true);
$("forest-mode").onclick=()=>{setMode(false);wall.scrollTop=0;};
$("previous").onclick=()=>{page--;drawForest();};
$("next").onclick=()=>{page++;drawForest();};
$("grow-info").onclick=()=>{buildGuide();about.showModal();};
for(const dialog of [detail,about]) {
  dialog.querySelector(".close").onclick=()=>dialog.close();
  dialog.onclick=e=>{
    const {left,top,right,bottom}=dialog.getBoundingClientRect();
    if (e.target===dialog && (e.clientX<left || e.clientX>right || e.clientY<top || e.clientY>bottom))
      dialog.close();
  };
}
detail.onclose=()=>{selected=null;$("tree-detail").replaceChildren();};
if (document.fullscreenEnabled) {
  const btn=$("fullscreen");
  btn.hidden=false;
  btn.onclick=async()=>{
    try {
      if(document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { btn.hidden=true; }
  };
  document.addEventListener("fullscreenchange",()=>{
    btn.ariaLabel=btn.title=document.fullscreenElement?"退出全屏":"全屏";
  });
}
syncSeason();
new ResizeObserver(drawForest).observe(forest);
document.addEventListener("visibilitychange",()=>{
  if (document.hidden) {
    clearTimeout(timer);
    clearTimeout(midnightTimer);
    flock.pause();
  } else {
    syncSeason();
    drawForest();
    load();
  }
});
window.addEventListener("pagehide",()=>{
  clearTimeout(timer);
  request?.abort();request=null;
  clear("正在获取服务器状态…");
  clearTimeout(midnightTimer);
});
window.addEventListener("pageshow",event=>{ if (event.persisted) { syncSeason(); load(); } });
load();
