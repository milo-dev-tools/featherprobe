"use strict";

// Only the public projection is loaded here. All data is inserted as text.
// SVG paths, CSS classes, icons and view structure are supplied by this file.
const escapeText = value => String(value).replaceAll("&","&amp;").replaceAll("<","&lt;")
  .replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;");
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="/vendor/panel-icons.svg#i-${name}"/></svg>`;
const label = (dict,id) => Object.hasOwn(dict,id) ? dict[id] : id;
const stamp = ms => {
  const d = new Date(ms), pad = n => String(n).padStart(2,"0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const fmt = n => n == null ? "—" : typeof n === "boolean" ? (n ? "是" : "否") : String(n);
const badges = {green:"circle-check",gold:"circle-minus",red:"circle-alert",slate:"circle-help"};
function badge(text,tone) {
  return `<span class="badge ${tone}">${icon(badges[tone])}${escapeText(text)}</span>`;
}
function stat(name,value,unit="",symbol="activity",color="purple") {
  return `<div class="stat ${color}"><i>${icon(symbol)}</i><div><div class="label">${escapeText(name)}</div>
    <strong>${escapeText(value)}</strong>${unit ? `<small>${escapeText(unit)}</small>` : ""}</div></div>`;
}
const note = message => `<p class="caption">${icon("info")}<span>${escapeText(message)}</span></p>`;
const expander = `<span class="arrow">${icon("chevron-down")}</span>`;
function section(title,content,tools="",count="") {
  return `<section class="block"><div class="heading"><h2>${escapeText(title)}${count !== "" ? `<span>${count}</span>` : ""}</h2>${tools}</div>${content}</section>`;
}
function filters(names) {
  if (names.length < 2) return "";
  return `<div class="filters" role="group" aria-label="筛选明细">${names.map((name,i) =>
    `<button data-filter="${i}" aria-pressed="${!i}">${escapeText(name)}</button>`).join("")}</div>`;
}
function groups(rows,key) {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row[key])) grouped.set(row[key],[]);
    grouped.get(row[key]).push(row);
  }
  return grouped;
}

function mediaView(rows) {
  const services = groups(rows,"service");
  const ips = [...new Set(rows.map(r=>r.ip_version))].sort();
  const colors = {reachable:"green",restricted:"gold",unknown:"slate",network_error:"red"};
  const {names, statuses, reasons, sources} = mediaLabels;
  const totals = Object.keys(statuses).map(key=>rows.filter(r=>r.status===key).length);
  const stats = stat("检测服务",services.size,"项","globe") +
    stat("可达",totals[0],"/ "+rows.length,"circle-check","green") +
    stat("受限",totals[1],"项","circle-minus","gold") +
    stat("无法确认或异常",totals[2]+totals[3],"项","circle-help","slate");
  const symbols = {netflix:"netflix",disneyplus:"disney",youtube_premium:"youtube",prime_video:"primevideo",
    hbo_max:"hbo",spotify:"spotify",tiktok:"tiktok",chatgpt:"openai",claude:"claude",gemini:"googlegemini"};
  const details = [...services].map(([id,parts])=>{
    const symbol = Object.hasOwn(symbols,id) && symbols[id];
    const logo = !symbol ? icon("globe") : symbol==="disney" ? "<b>D+</b>" :
      `<svg viewBox="0 0 24 24" aria-hidden="true"><use href="/vendor/panel-icons.svg#s-${symbol}"/></svg>`;
    const cells = ips.map(ip=>{
      const r = parts.find(item=>item.ip_version===ip);
      if (!r) return "<span>—</span>";
      return `<span class="result">${badge(statuses[r.status][0],colors[r.status])}
        <span>${escapeText(r.region_hint || "")}</span><small>${r.elapsed_ms} ms</small></span>`;
    }).join("");
    const evidence = parts.map(r=>`<div><b>IPv${r.ip_version}</b>
      <span>${escapeText(label(reasons,r.reason || "无详细说明"))}${r.truncated ? " · 仅分析前缀" : ""}
      ${r.region_hint ? " · "+escapeText(label(sources,r.region_source))+" "+escapeText(r.region_hint) : ""}</span>
      <span>${r.http_status ? "HTTP "+r.http_status : "无响应"} · ${r.elapsed_ms} ms</span></div>`).join("");
    return `<details data-bucket="${parts.every(r=>r.status==="reachable")?1:2}">
      <summary class="media-row"><span class="service"><i class="${symbol||""}" aria-hidden="true">${logo}</i>${escapeText(label(names,id))}</span>${cells}${expander}</summary>
      <div class="evidence">${evidence}</div></details>`;
  }).join("");
  const list = `<div class="media" style="--ips:${ips.length}"><div class="media-row labels"><span>服务</span>${ips.map(ip=>`<span>IPv${ip}</span>`).join("")}</div>${details}</div>`;
  const mixed = [...services.values()].map(parts=>parts.every(r=>r.status==="reachable"));
  const tools = mixed.includes(true) && mixed.includes(false) ? filters(["全部","全部可达","含异常"]) : "";
  return {stats, body:section("服务明细",list,tools,services.size)+
    note("按服务和网络协议分别统计可达性。地区来自页面提示，无法确认订阅、播放或 AI 对话权限。")};
}

function routeView(rows,hidden) {
  const buckets = {ct:"电信",cu:"联通",cm:"移动",edu:"教育网"};
  const names = [...new Set(rows.map(r=>r.target.split("_")[1]))];
  const routes = [...groups(rows,"target")].map(([id,path])=>{
    const last = path.at(-1);
    const lines = new Set();
    for (const r of path) {
      if (r.status==="hop" && returnNetworks[r.line]?.[0]===r.asn) lines.add(r.line);
    }
    if (lines.has("cmi") || lines.has("cmin2")) lines.delete("cmnet");
    if (lines.has("cu4837") || lines.has("cu9929")) lines.delete("cug");
    const ok = last.status==="reached";
    return {id,path,last,lines,ok,ms:ok?last.rtt_ms:null};
  });
  const reached = routes.filter(r=>r.ok), known = routes.filter(r=>r.lines.size);
  const times = reached.map(r=>r.ms).filter(Number.isFinite);
  const avg = times.length ? (times.reduce((a,b)=>a+b,0)/times.length).toFixed(2) : "—";
  const max = Math.max(1,...times);
  const stats = stat("检测目标",routes.length,"个","globe") + stat("已到达",reached.length,"/ "+routes.length,"circle-check","green") +
    stat("已识别线路",known.length,"/ "+routes.length,"route","blue") + stat("平均终点延迟",avg,"ms","zap","gold");
  const detail = routes.map(({id,path,last,lines,ok,ms})=>{
    const carrier = id.split("_")[1], bucket = names.indexOf(carrier)+1;
    const title = returnDestinations[id]?.[0] || id;
    const tags = [...lines].map(key=>{
      const [asn,name,tone] = returnNetworks[key];
      return `<span class="network pr-net pr-net-${tone}">${name} <small>AS${asn}</small></span>`;
    }).join(" ") || '<span class="muted">未识别</span>';
    const latency = ms==null ? "—" : `<i><i style="width:${ms/max*100}%"></i></i>${ms.toFixed(2)}<small>ms</small>`;
    const state = ok ? badge("已到达","green") : last.status==="unavailable" ? badge("ICMP 受限","gold") :
      last.status==="unreachable" ? badge("不可达","red") : badge("未到达","slate");
    const hops = path.map(h=>{
      const known = returnNetworks[h.line];
      const owner = known?.[0]===h.asn ? known[1] : transitNames[h.asn];
      const net = h.asn ? [owner,"AS"+h.asn,h.country].filter(Boolean).join(" · ") : "";
      const response = h.status==="hop" ? "已响应" : label(pluginStatusLabels,h.status);
      const text = hidden || !h.address ? response : h.address+" · "+response;
      return `<li><span>${h.hop}</span><div>${escapeText(text)}<small>${escapeText(net)}</small></div>
        <span>${h.rtt_ms==null ? "—" : h.rtt_ms.toFixed(2)+" ms"}</span></li>`;
    }).join("");
    return `<details data-bucket="${bucket}"><summary class="route-row">
      <span class="target">${escapeText(title)}<small>${path.length} 跳</small></span><span class="networks">${tags}</span>
      <span class="hops">${path.length} 跳</span><span class="latency">${latency}</span>${state}${expander}</summary>
      <ol class="path" aria-label="${escapeText(title)}逐跳记录">${hops}</ol></details>`;
  }).join("");
  const list = `<div class="route-row labels"><span>检测目标</span><span>途经骨干网</span><span>跳数</span><span>终点延迟</span><span>状态</span></div>${detail}`;
  const tools = names.length>1 ? filters(["全部",...names.map(k=>label(buckets,k))]) : "";
  return {stats,body:section("线路明细",list,tools,routes.length)+
    note("展开各线路可查看逐跳记录。平均延迟只统计已到达的目标。线路依据可见中间跳推断，无法区分 CN2 GIA 和 GT。")};
}

function plot(view,rows,fields,hideKeys,caption) {
  const {x,y,style} = view;
  const title = key=>fields[key].label + (fields[key].unit ? " ("+pluginUnits[fields[key].unit]+")" : "");
  const values = rows.map(r=>r[y]).filter(Number.isFinite);
  const heading = escapeText(caption || title(y)+" · "+title(x));
  if (!values.length) return `<figure><figcaption>${heading}</figcaption>暂无数据</figure>`;
  const lo = Math.min(0,...values), hi = Math.max(0,...values);
  const height = n=>(n-lo)/(hi-lo||1)*100;
  const zero = height(0);
  let path="", segment=false;
  const lanes = rows.map((r,i)=>{
    const v = r[y], valid = Number.isFinite(v);
    const h = valid ? height(v) : 0;
    const key = hideKeys ? "#"+(i+1) : fmt(r[x]);
    let mark = "";
    if (valid && style==="line") {
      path += `${segment ? "L" : "M"}${i+.5},${100-h}`;
      mark = `<i class="point" style="bottom:${h}%"></i>`;
    } else if (valid) {
      mark = `<i class="column" style="bottom:${Math.min(zero,h)}%;height:${Math.abs(h-zero)}%"></i>`;
    }
    segment = valid;
    return `<div class="lane" title="${escapeText(key)} · ${escapeText(fmt(v))}">
      ${mark}<b style="bottom:${h}%">${escapeText(fmt(v))}</b><span>${escapeText(key)}</span></div>`;
  }).join("");
  return `<figure><figcaption>${icon("chart-no-axes-combined")}${heading}</figcaption>
    <div class="scroll" role="region" aria-label="${heading}" tabindex="0">
      <div class="plot" style="--size:${rows.length};--zero:${zero}%">
      ${path ? `<svg viewBox="0 0 ${rows.length} 100" preserveAspectRatio="none" aria-hidden="true">
        <path vector-effect="non-scaling-stroke" d="${path}"/></svg>` : ""}${lanes}</div>
    </div></figure>`;
}

// v1.1 is driven by the snapshot's reviewed display schema. A hidden key
// can collide with other hidden keys, so preserve rows by position.
function genericView({plugin,results:rows,hidden_fields:hidden}) {
  const {views,report:{fields}} = plugin;
  const benchmark = benchmarkDisplay(plugin,rows,hidden);
  const quality = ipQualityDisplay(plugin,rows,hidden);
  const keys = reportKeys(plugin,rows);
  const placeholder = plugin.report.row_key.length !== keys.length;
  const unit = k=>pluginUnits[fields[k].unit] || "";
  const fieldName = k=>quality && k==="label" ? "IP / 分类" : fields[k].label+(unit(k)?" ("+unit(k)+")":"");
  const metrics = views.filter(v=>v.type==="metric").map(v=>v.field);
  const status = views.filter(v=>v.type==="status");
  const measure = (row,k)=>[reportCellLabel(plugin,row,k) ?? fmt(row[k]),row[k]==null?"":unit(k)].filter(Boolean).join(" ");
  const rowName = (r,i)=>keys.some(k=>hidden.includes(k)) ? "#"+(i+1) : keys.map(k=>measure(r,k)).join(" · ");
  const charts = views.filter(v=>v.type==="chart").map(v=>plot(v,rows,fields,hidden.includes(v.x))).join("");
  function cell(row,key) {
    const v = row[key];
    if (v==null) return '<span class="muted">—</span>';
    if (hidden.includes(key)) return '<span class="muted">已隐藏</span>';
    if (benchmark && key === "status") {
      if (benchmark.skipped(row)) return badge("未测","slate");
      if (v === "partial") return badge("部分完成","gold");
    }
    const state = status.find(s=>s.field===key);
    const text = benchmark?.text(row,key) ?? reportCellLabel(plugin,row,key) ?? fmt(v);
    if (plugin.id==="nodepulse-trace" && key==="status" && !state) {
      if (v==="reached") return badge(text,"green");
      if (v!=="hop") return badge(text,v==="timeout"?"gold":"slate");
    }
    if (state) {
      const result = reportStatus(v,state);
      return badge(result.text,{success:"green",warning:"gold",danger:"red",neutral:"slate"}[result.tone]);
    }
    return escapeText(text);
  }
  function table(columns) {
    // Keep a useful marker if every column was hidden. Otherwise the
    // footer already lists hidden fields, once for the whole snapshot.
    if (placeholder || benchmark) columns = columns.filter(k=>k!=="rank");
    if (!columns.length) return "";
    const visible = columns.filter(k=>!hidden.includes(k));
    if (visible.length) columns = visible;
    const col = k=>escapeText(fieldName(k));
    return `<div class="scroll" tabindex="0" role="region" aria-label="数据明细">
      <table><thead><tr>${columns.map(k=>`<th scope="col">${col(k)}</th>`).join("")}</tr></thead>
      <tbody>${(benchmark?.details || quality?.details || rows).map(row=>`<tr>${columns.map(k=>
        `<td data-label="${col(k)}"><span>${cell(row,k)}</span></td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }
  const tables = views.filter(v=>v.type==="table");
  const extra = [...new Set([...keys,...metrics,...status.map(v=>v.field)])].filter(k=>!tables.some(t=>t.columns.includes(k)));
  const data = tables.map(t=>table(t.columns)).join("")+(extra.length ? table([...new Set([...keys,...extra])]) : "");
  let stats;
  if (quality) {
    stats = ["v4","v6"].map(family=>{
      const row = rows.find(r=>r.kind==="scoreip_"+family);
      return stat(reportKind(plugin,row.kind),fmt(row.value),row.value==null?"":"分","gauge",family==="v4"?"purple":"blue");
    }).join("");
    const source = quality.score == null ? "" : "综合评估采用 "+quality.family+" 的 ScoreIP 分数（"+quality.score+" 分）。";
    const detail = quality.detail ? `<p>${escapeText(quality.detail)}</p>` : "";
    const intro = `<div class="quality-summary"><p>${escapeText(source+quality.reason)}</p>${detail}</div>`;
    return {stats,body:section(reportKind(plugin,"summary"),intro+data,cell(quality.summary,"status"))};
  } else if (benchmark) {
    stats = benchmark.cards.map(({name,value,unit,icon},i)=>stat(name,value,unit,icon,["purple","blue","green","gold"][i])).join("");
    const traces = benchmark.samples.map(({data,caption})=>plot({x:"rank",y:"value",style:"line"},data,fields,false,caption)).join("");
    const chart = traces ? `<div class="benchmark-traces">${traces}</div>` : "";
    return {stats,body:section("硬件测评明细",chart+data,"",benchmark.details.length)+note(benchmark.caveat)};
  } else if (plugin.id==="nodepulse-trace") {
    const last = rows.at(-1);
    const end = last.status==="reached" ? last.rtt_ms : null;
    stats = stat("路由跳数",rows.length,"跳","route") +
      stat("有响应",rows.filter(r=>r.rtt_ms!==null).length,"/ "+rows.length,"activity","green") +
      stat("超时",rows.filter(r=>r.status==="timeout").length,"跳","clock-3","gold") +
      stat("终点延迟",fmt(end),end==null?"":"ms","zap","blue");
  } else if (metrics.length && metrics.length*rows.length<=4) {
    stats = rows.flatMap((row,i)=>metrics.map(k=>stat(rowName(row,i)+" · "+fields[k].label,fmt(row[k]),
      row[k]==null?"":unit(k),"activity",["purple","blue","green","gold"][i]))).join("");
  } else {
    stats = stat("结果记录",rows.length,"条","boxes") + stat("数据字段",Object.keys(fields).length,"项","sliders-horizontal","blue");
    for (const s of status.slice(0,2)) {
      stats += stat(fields[s.field].label+" · "+s.positive.map(v=>reportStatus(v,s).text).join(" / "),rows.filter(r=>s.positive.includes(r[s.field])).length,
        "/ "+rows.length,"circle-check","green");
    }
  }
  return {stats,body:section("检测明细",charts+data,"",rows.length)};
}

// Public snapshots carry system measurements only, never process rows.
function performanceView(rows) {
  const {m,ram,pct,groups,issues,summary,notes} = diagnosticOverview(rows);
  const stats = stat("CPU 忙碌",pct(m.cpu_busy),"","cpu") + stat("内存使用率",pct(ram),"","activity","blue") +
    stat("I/O 等待",pct(m.iowait),"","hard-drive","gold") + stat("CPU Steal",pct(m.steal),"","gauge");
  const findings = issues.map(i=>`<p class="pd-advice"><b>${escapeText(i.title)}</b> ${escapeText(i.evidence+i.action)}</p>`).join("");
  const values = groups.map(([heading,entries])=>`<div><b>${escapeText(heading)}</b><dl>${entries.map(([k,v])=>
    `<div><dt>${escapeText(k)}</dt><dd>${escapeText(v)}</dd></div>`).join("")}</dl></div>`).join("");
  return {stats,body:section(summary,findings+`<div class="pd-values">${values}</div>`+
    note(notes.join("")+"此分享仅展示系统指标，未包含进程排行、名称或 PID。"))};
}

function renderSnapshot(snapshot) {
  const {plugin,results,finished_at,expires_at,duration_ms,hidden_fields:hidden} = snapshot;
  const isMedia = plugin.id==="nodepulse-media";
  // Changed descriptors must still work via the standard renderer.
  const routes = plugin.id==="nodepulse-backtrace" &&
    ["target","hop","address","rtt_ms","asn","country","status","line"].every(k=>Object.hasOwn(plugin.report.fields,k)) &&
    Object.keys(plugin.report.fields).length===8 &&
    results.every(r=>Object.hasOwn(returnDestinations,r.target) && Number.isSafeInteger(r.hop) &&
      (r.rtt_ms===null || Number.isFinite(r.rtt_ms)) && (r.asn===null || Number.isSafeInteger(r.asn)));
  const view = !results.length ? {stats:"",body:'<div class="empty">检测已完成，没有符合条件的记录。</div>'}
    : isMedia ? mediaView(results)
    : routes ? routeView(results,hidden.includes("address"))
    : plugin.id==="nodepulse-load" && plugin.version==="0.2.0" ? performanceView(results)
    : genericView(snapshot);
  const runtime = duration_ms<1000 ? duration_ms+" ms" : (duration_ms/1000).toFixed(2)+" s";
  const mask = hidden.map(k=>plugin.report.fields[k].label).join("、");
  const privacy = mask ? "已隐藏"+mask : snapshot.include_text ? "分享者已允许展示文本字段" : "未附带节点身份信息";
  return `<div class="cover">
      <div class="hero">
        <div class="kicker">${icon("shield-check")} 只读快照 <span></span> v${escapeText(plugin.version)}</div>
        <h1>${pluginArtwork.render(plugin,46)}<span>${escapeText(plugin.name)}</span></h1>
        <div class="meta"><span>${icon("clock-3")}${stamp(finished_at)}</span><span>${icon("activity")}耗时 ${runtime}</span></div>
      </div>
      ${view.stats ? `<div class="stats">${view.stats}</div>` : ""}
    </div>
    ${view.body}
    <footer><span>${icon("shield-check")}${escapeText(privacy)}</span>
      <span>链接有效至 ${stamp(expires_at)}</span></footer>`;
}

function startReport() {
  const $ = id=>document.getElementById(id);
  const main = $("report"), actions = $("actions");
  let current, expiry, toast;
  function unavailable(retry=false) {
    document.title="检测报告 · FeatherProbe";
    actions.hidden=true;
    main.innerHTML=`<div class="empty" role="status">${icon(retry?"unplug":"clock-3")}
      <h1>${retry?"暂时无法读取报告":"分享链接已失效"}</h1>
      <p>${retry?"请检查网络连接后再试。":"链接可能已过期、被撤销或不完整。请联系分享者获取新的链接。"}</p>
      ${retry?'<button id="retry">重新加载</button>':""}</div>`;
    if (retry) $("retry").onclick=load;
    main.setAttribute("aria-busy","false");
  }
  async function load() {
    current?.abort();
    current=null;
    clearTimeout(expiry);
    clearTimeout(toast);
    $("feedback").textContent="";
    document.title="检测报告 · FeatherProbe";
    actions.hidden=true;
    main.setAttribute("aria-busy","true");
    main.innerHTML='<div class="empty" role="status">正在读取检测报告…</div>';
    const token = location.hash.slice(1);
    if (!/^[A-Za-z0-9_-]{67}$/.test(token)) return unavailable();
    const request = current = new AbortController();
    const timeout = setTimeout(()=>request.abort(),15000);
    try {
      const res = await fetch("/api/public/plugin-report",{
        method:"POST", credentials:"omit", referrerPolicy:"no-referrer", cache:"no-store",
        headers:{"content-type":"application/json"},body:JSON.stringify({token}),signal:request.signal,
      });
      if (current!==request) return;
      if (!res.ok) return unavailable(res.status!==404);
      const snapshot = await res.json();
      if (current!==request) return;
      // Use the response clock when available, even on devices with an incorrect date.
      const now = Date.parse(res.headers.get("date")) || Date.now();
      const remaining = snapshot.expires_at-now;
      if (remaining<=0) return unavailable();
      main.innerHTML=renderSnapshot(snapshot);
      main.setAttribute("aria-busy","false");
      document.title=snapshot.plugin.name+" · FeatherProbe";
      actions.hidden=false;
      expiry=setTimeout(()=>unavailable(),remaining);
    } catch {
      if (current===request) unavailable(true);
    } finally { clearTimeout(timeout); }
  }
  main.addEventListener("click",event=>{
    const button = event.target.closest("[data-filter]");
    if (!button) return;
    for (const b of main.querySelectorAll("[data-filter]")) b.setAttribute("aria-pressed",String(b===button));
    const rows = [...main.querySelectorAll("[data-bucket]")];
    for (const row of rows) row.hidden = button.dataset.filter!=="0" && row.dataset.bucket!==button.dataset.filter;
    const visible = rows.filter(row=>!row.hidden).length;
    main.querySelector("h2 span").textContent = visible===rows.length ? String(visible) : visible+" / "+rows.length;
  });
  $("copy").onclick=async()=>{
    const url=location.origin+"/share"+location.hash;
    try {
      await navigator.clipboard.writeText(url);
      $("feedback").textContent="分享链接已复制";
      clearTimeout(toast);
      toast=setTimeout(()=>{ $("feedback").textContent=""; },1800);
    } catch { window.prompt("请复制分享链接",url); }
  };
  // Some browsers add the page URL to each printed sheet. Temporarily
  // remove the capability before opening the dialog, including Ctrl/Cmd+P.
  let printedHash;
  function beforePrint() {
    if (actions.hidden || !location.hash || printedHash) return;
    printedHash=location.hash;
    history.replaceState(null,"","/share");
  }
  window.addEventListener("beforeprint",beforePrint);
  window.addEventListener("afterprint",()=>{
    if (printedHash && !location.hash) history.replaceState(null,"","/share"+printedHash);
    printedHash=null;
  });
  $("print").onclick=()=>{ beforePrint(); window.print(); };
  window.addEventListener("hashchange",load);
  window.addEventListener("pageshow",e=>{ if (e.persisted) load(); });
  load();
}
if (typeof document!=="undefined") startReport();
