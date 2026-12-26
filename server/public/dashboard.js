"use strict";

// The dashboard is another view over the authenticated panel snapshot. Locations,
// history, clicks and alert details stay on this origin.
const dashboard = (() => {
  const el = id => document.getElementById(id);
  const atlas = el("atlas"), locations = el("atlas-locations");
  const kpis = document.querySelector(".stat-grid");
  const minute = 60000, day = 1440 * minute;
  const names = new Intl.DisplayNames(["zh-CN"], {type:"region"});
  const palette = {reporting:"#0caa84", cpu:"#7264ef", mem:"#3c8ff7", bytes:"#f19428"};
  const dimensions = {reporting:"online", cpu:"cpu", mem:"mem", bytes:"flow"};
  const path = {
    reset:'<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/>',
    enlarge:'<path d="M14 3h7v7M21 3l-8 8M3 14v7h7M3 21l8-8"/>',
    shrink:'<path d="M21 10h-7V3m0 7 7-7M3 14h7v7m0-7-7 7"/>',
    memory:'<rect x="2" y="5" width="20" height="13" rx="2"/><path d="M6 9v4m4-4v4m4-4v4m4-4v4M6 18v2m4-2v2m4-2v2m4-2v2"/>',
  };
  const icon = (key,size=16) => path[key] ?
    `<svg class="np-icon" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${path[key]}</svg>` :
    pluginIcon(key,size);
  let ready = false, wired = false, request, selected = "", groups = new Map(), focusGroup = "";
  let points = [], lastSample = 0, eventsKey = "", current = null, lastMinute = 0, awaySince = 0;
  const clock = ts => new Date(ts).toLocaleTimeString("zh-CN",{hour12:false,hour:"2-digit",minute:"2-digit"});
  const rate = value => {
    if (!Number.isFinite(value)) return "–";
    const mbps = value * 8 / 1e6, n = mbps >= 1000 ? mbps/1000 : mbps;
    return n.toFixed(n >= 100 ? 0 : n < 1 ? 2 : 1) + (mbps >= 1000 ? " Gbps" : " Mbps");
  };
  function position(server) {
    const net = server.net || {}, iso = (net.country||"").toUpperCase();
    const known = /^[A-Z]{2}$/.test(iso) && Object.hasOwn(REGION_POINTS,iso);
    if (!known) return {key:"unknown", city:"位置未知", country:"位置未知", iso:""};
    const exact = Number.isFinite(net.longitude) && Number.isFinite(net.latitude) &&
      Math.abs(net.latitude)<=90 && Math.abs(net.longitude)<=180;
    const [lon,lat] = exact ? [net.longitude,net.latitude] : REGION_POINTS[iso];
    const country = names.of(iso) || iso;
    // Group cities explicitly. Existing nodes lacking coordinates are shown at
    // the country level until they reconnect. No IP lookup or fake 0,0 marker.
    const city = exact && net.city ? net.city : country;
    const key = exact ? iso+"|"+(net.city || [lon,lat].join(",")) : iso;
    return {key, country, city, iso, lon, lat, exact};
  }
  function collect(all) {
    const next = new Map();
    for (const s of all) {
      const p = position(s);
      if (!next.has(p.key)) next.set(p.key,{...p, servers:[],status:"online"});
      const group = next.get(p.key);
      group.servers.push(s);
      if (!s.online) group.status="offline";
      else if (group.status!=="offline" && isAlert(s)) group.status="alert";
    }
    groups = next;
    if (selected && !groups.has(selected)) clearRegion();
    if (locations.open && focusGroup && !groups.has(focusGroup)) locations.close();
    const items = [...groups.values()].filter(g=>g.iso)
      .sort((a,b)=>b.servers.length-a.servers.length || a.key.localeCompare(b.key));
    const coverage = new Set(items.map(g=>g.iso)).size;
    const unknown = groups.get("unknown")?.servers.length || 0;
    const button = el("map-places");
    button.title = "查看全部位置"+(unknown ? " · "+unknown+" 台位置未知" : "");
    const label = coverage ? "覆盖 "+coverage+" 个地区" : "位置未知 · "+unknown+" 台";
    if (button.dataset.text!==label) {
      button.dataset.text=label;
      button.innerHTML=icon("globe",15)+esc(label);
    }
    return items.map(g=>({code:g.key,iso:g.iso,lon:g.lon,lat:g.lat,country:g.country,city:g.city,
      count:g.servers.length,status:g.status}));
  }
  function locationList(key="") {
    const group = groups.get(key);
    focusGroup = group ? key : "";
    el("atlas-title").textContent = group ? [countryFlag(group.iso),group.city,"·",group.servers.length+" 台"].join(" ") : "所有节点位置";
    const status = s => !s.online?"离线":isAlert(s)?"告警":"在线";
    const rows = group ? group.servers.map(s=>`<button type="button" data-server="${esc(s.id)}">
      ${icon("server",17)}<b>${esc(s.name)}</b><span>${esc(s.net?.city||"")}</span><em>${status(s)}</em>${icon("chevron-right")}</button>`)
      : [...groups.values()].map(g=>`<button type="button" data-place="${esc(g.key)}">
      ${countryFlag(g.iso)||icon("globe")}<b>${esc(g.city)}</b><span>${g.iso!==""&&g.city!==g.country?esc(g.country):""}</span><em>${g.servers.length} 台</em>${icon("chevron-right")}</button>`);
    el("atlas-rows").innerHTML = rows.join("");
    el("atlas-footer").innerHTML = group ?
      '<button type="button" class="btn" data-map="back">全部位置</button><button type="button" class="btn primary" data-map="filter">筛选服务器</button>' :
      '<span>按 Agent 出口网络估算位置，缺少坐标时只显示所在地区。</span>';
    if (!locations.open) locations.showModal();
    el("atlas-rows").scrollTop=0;
    locations.querySelector("[data-map=close]").focus({preventScroll:true});
  }
  function clearRegion() {
    selected="";
    el("atlas-clear").classList.add("hidden");
    el("atlas-clear").textContent="";
  }
  function enlarge(on) {
    el("glb").classList.toggle("big",on);
    const b = atlas.querySelector("[data-map=enlarge]");
    b.innerHTML=icon(on?"shrink":"enlarge");
    b.setAttribute("aria-label",b.title=on?"还原地球":"放大地球");
    b.setAttribute("aria-expanded",String(on));
    document.body.classList.toggle("atlas-big",on);
  }
  function wire() {
    if (wired) return;
    wired=true;
    for (const [id,glyph] of Object.entries({online:"server",cpu:"cpu",mem:"memory",flow:"activity"})) {
      el("kpi-"+id).querySelector("h2").insertAdjacentHTML("afterbegin","<i>"+icon(glyph,15)+"</i>");
    }
    for (const [action,glyph] of Object.entries({left:"chevron-left",reset:"reset",right:"chevron-right",close:"x"})) {
      const b=document.querySelector('[data-map="'+action+'"]');
      b.innerHTML=icon(glyph);b.title=b.getAttribute("aria-label");
    }
    enlarge(false);
    el("map-places").onclick=()=>locationList();
    el("glb").onclick=e=>{
      const label=e.target.closest("[data-code]");
      if (label) return locationList(label.dataset.code);
      const b=e.target.closest("button");
      if (!b) return;
      const key=b.dataset.map || b.dataset.act;
      if (key==="enlarge") return enlarge(!el("glb").classList.contains("big"));
      if (key==="reset") {clearRegion();render();}
      atlasGlobe.turn(key);
    };
    document.addEventListener("keydown",e=>{
      if(e.key==="Escape"&&!document.querySelector("dialog[open]")&&el("glb").classList.contains("big")){
        e.preventDefault();e.stopImmediatePropagation();enlarge(false);
      }
    },true);
    locations.onclick=e=>{
      const b=e.target.closest("button");
      if (!b) return;
      if (b.dataset.place) return locationList(b.dataset.place);
      if (b.dataset.map==="back") return locationList();
      locations.close();
      if (b.dataset.server) {
        enlarge(false);
        if (state.servers.has(b.dataset.server)) openDetail(b.dataset.server);
      } else if (b.dataset.map==="filter" && groups.has(focusGroup)) {
        enlarge(false);
        selected=focusGroup;
        el("search").value="";state.filter="all";
        const label=el("atlas-clear");
        label.textContent=groups.get(selected).city+" ×";
        label.classList.remove("hidden");
        setNavActive("servers");
        showView("servers");
        render();
        el("nodes-panel").scrollIntoView({block:"start"});
        label.focus({preventScroll:true});
      }
    };
    el("atlas-clear").onclick=()=>{clearRegion();render();};
    el("atlas-add").onclick=openAddModal;
    el("atlas-alerts-all").innerHTML="查看全部"+icon("chevron-right",14);
    el("atlas-alerts-all").onclick=()=>document.querySelector('[data-nav="alerts"]').click();
    el("atlas-events").onclick=e=>{
      const id=e.target.closest("[data-event]")?.dataset.event;
      if (state.servers.has(id)) openDetail(id,"alerts");
      else el("atlas-alerts-all").click();
    };
    el("atlas-range").onchange=plot;
    const chart=el("atlas-plot");
    chart.onpointermove=e=>{
      const svg=chart.querySelector("svg");
      if (!svg || !chart.series?.length) return;
      const rect=svg.getBoundingClientRect(), x=Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width));
      const item=chart.series[Math.round(x*(chart.series.length-1))];
      const tip=chart.querySelector("output");
      tip.textContent=clock(item.ts)+"  ↓ "+rate(item.rx)+"  ↑ "+rate(item.tx);
      tip.style.left=(x*100)+"%"; tip.style.transform="translateX(-"+x*100+"%)";
      tip.hidden=false;
    };
    chart.onpointerleave=()=>{const tip=chart.querySelector("output");if(tip)tip.hidden=true;};
  }
  function events() {
    const recent=state.alerts.slice(0,2);
    const markup=recent.map(a=>{
      const title=a.type==="recovery"?"已恢复":ALERT_TYPE_META[a.type]?.label || "告警";
      const name=state.servers.get(a.server_id)?.name || a.server_name || "已移除节点";
      const value=a.type!=="recovery" && a.type!=="offline" && Number.isFinite(a.value) ? " · "+a.value.toFixed(1)+"%" : "";
      const glyph=a.type==="recovery"?"circle-check":a.type==="offline"?"unplug":"triangle-alert";
      return `<button type="button" data-event="${esc(a.server_id)}"><i class="ev-${glyph}">${icon(glyph,17)}</i><span>
        <b>${esc(name)}</b>${esc(title+value)}</span><time title="${esc(fmtDateTime(a.started_at))}">${clock(a.started_at)}</time>${icon("chevron-right",14)}</button>`;
    }).join("") || '<div class="atlas-calm">'+icon("circle-check")+"暂无告警记录</div>";
    if(eventsKey!==markup){el("atlas-events").innerHTML=markup;eventsKey=markup;}
  }
  const average=values=>values.length ? values.reduce((a,b)=>a+b,0)/values.length : null;
  function sample(online) {
    const observed=state.lastUpdate, now=observed || Date.now(), measured=online.filter(s=>s.latest);
    const traffic=key=>measured.length?measured.reduce((n,s)=>n+Math.max(0,s.latest[key]||0),0):null;
    current={ts:now,reporting:online.length,rx:traffic("net_rx_bps"),tx:traffic("net_tx_bps"),
      cpu:average(measured.map(s=>s.latest.cpu_pct).filter(Number.isFinite)),
      mem:average(measured.filter(s=>s.latest.mem_total>0).map(s=>pct(s.latest.mem_used,s.latest.mem_total)))};
    const time=Math.floor(now/minute)*minute;
    // Only count new WS samples. Search, filtering and stale snapshots must
    // never add traffic or extrapolate through a disconnected interval.
    const elapsed=observed-lastSample;
    if(lastSample && current.rx!=null && elapsed>0 && elapsed<=10000){
      const previous=points.at(-1);
      const bytes=(previous?.ts===time?previous.bytes:0)+(current.rx+current.tx)*elapsed/1000;
      if(previous?.ts===time)points.pop();
      if(!previous || previous.ts<=time) points.push({...current,ts:time,bytes});
    }
    lastSample=current.rx==null ? 0 : observed || 0;
    while (points.length && points[0].ts<now-day)points.shift();
    el("stat-cpu").textContent=current.cpu==null?"–":current.cpu.toFixed(1);
    el("stat-mem").textContent=current.mem==null?"–":current.mem.toFixed(1);
    const flow=points.reduce((total,p)=>total+(p.bytes||0),0);
    const [amount,unit]=points.length?fmtBytes(flow).split(" "):["–",""];
    el("stat-flow").textContent=amount;
    el("stat-unit").textContent=unit;
    el("atlas-rx").textContent=rate(current.rx);
    el("atlas-tx").textContent=rate(current.tx);
    if (time!==lastMinute) {
      lastMinute=time;
      for(const [key,id] of Object.entries(dimensions)){
        const card=el("kpi-"+id);
        card.querySelector(".atlas-spark")?.remove();
        const seq=points.slice(-42).map(p=>p[key]).filter(Number.isFinite);
        if(seq.length<2)continue;
        const min=Math.min(...seq),span=Math.max(1,Math.max(...seq)-min);
        const path=seq.map((v,i)=>[i*84/(seq.length-1),28-24*(v-min)/span].map(n=>n.toFixed(1)).join(",")).join(" ");
        card.insertAdjacentHTML("beforeend",`<svg class="atlas-spark" viewBox="0 0 84 32" aria-hidden="true">
          <defs><linearGradient id="at-${id}" x1="0" x2="0" y1="0" y2="1"><stop stop-color="${palette[key]}" stop-opacity=".25"/><stop offset="1" stop-color="${palette[key]}" stop-opacity="0"/></linearGradient></defs>
          <polygon fill="url(#at-${id})" points="0,32 ${path} 84,32"/><polyline points="${path}" stroke="${palette[key]}" stroke-width="1.8" stroke-linejoin="round" fill="none"/></svg>`);
      }
    }
    plot();
  }
  function plot(){
    if (!current) return;
    const chart=el("atlas-plot"), span=Number(el("atlas-range").value);
    const bins=span===60?60:72, step=span*minute/bins, end=current.ts;
    const rows=Array.from({length:bins+1},(_,i)=>({ts:end-(bins-i)*step,rx:null,tx:null,count:0}));
    for(const p of points){
      const i=bins-Math.round((end-p.ts)/step);
      if(!rows[i] || p.rx==null)continue;
      const b=rows[i];
      b.rx+=p.rx;b.tx+=p.tx;b.count++;
    }
    for(const b of rows)if(b.count){b.rx/=b.count;b.tx/=b.count;}
    rows[bins]=current;
    chart.series=rows;
    const peak=Math.max(1,...rows.map(r=>Math.max(r.rx||0,r.tx||0)));
    const line=(field,color)=>{
      let d="",marks="",gap=true;
      rows.forEach((r,i)=>{
        if (r[field]==null){gap=true;return;}
        const x=480*i/bins, y=95-85*r[field]/peak;
        d+=(gap?"M":"L")+x.toFixed(1)+" "+y.toFixed(1);
        if(i===bins || gap && !rows[i+1]?.count)marks+=`<circle cx="${x}" cy="${y}" r="3" fill="${color}"/>`;
        gap=false;
      });
      return `<path d="${d}" stroke="${color}" stroke-linejoin="round" fill="none" stroke-width="2" vector-effect="non-scaling-stroke"/>${marks}`;
    };
    const ticks=[0,.25,.5,.75,1].map(n=>"<span>"+clock(end-(1-n)*span*minute)+"</span>").join("");
    const tip=chart.querySelector("output");
    chart.innerHTML=`<svg viewBox="0 0 480 100" preserveAspectRatio="none" role="img" aria-label="网络吞吐，蓝色下载，紫色上传">
      <path d="M0 10H480M0 38H480M0 66H480M0 95H480" stroke="var(--line)" stroke-dasharray="4 4" fill="none"/>
      ${line("rx","#3986f7")}${line("tx","#7963eb")}</svg><div>${ticks}</div><output hidden></output>`+
      (rows.some(r=>r.rx!=null) ? "" : '<span class="atlas-wait">等待网络采样</span>');
    if(tip && !tip.hidden && chart.matches(":hover"))chart.querySelector("output").replaceWith(tip);
  }
  async function reload(){
    request?.abort();
    const ctrl=request=new AbortController();
    try {
      const history=await api("/api/overview",{signal:ctrl.signal});
      if (ctrl.signal.aborted || !state.loggedIn) return;
      points=history.points || [];lastSample=lastMinute=0;
      scheduleRender();
    } catch { /* A missing history endpoint must not interrupt live metrics. */ }
  }
  function view() {
    const show=state.loggedIn && ready && state.view==="overview";
    atlas.classList.toggle("hidden",!show);
    kpis.classList.toggle("hidden",!show || !state.servers.size);
    el("nodes-panel").classList.toggle("atlas-no-nodes",show&&!state.servers.size);
    if(!show) {
      if(state.loggedIn && ready && !awaySince)awaySince=Date.now();
      if(locations.open)locations.close();
      if(el("glb").classList.contains("big"))enlarge(false);
      atlasGlobe.stop();
    } else if(awaySince) {
      if(Date.now()-awaySince>=5*minute)reload();
      awaySince=0;
    }
    return show;
  }
  function update(all,online,warnings) {
    if (!view())return;
    const empty=!all.length;
    atlas.classList.toggle("atlas-empty",empty);
    el("map-up").textContent="正常 "+(online.length-warnings);
    el("map-warn").textContent="告警 "+warnings;
    el("map-down").textContent="离线 "+(all.length-online.length);
    atlasGlobe.update(collect(all),selected);
    if (!empty) {sample(online);events();}
  }
  function stop(){
    ready=false;selected=focusGroup=eventsKey="";groups.clear();
    lastSample=lastMinute=awaySince=0;points=[];current=null;request?.abort();
    view();atlasGlobe.stop(true);clearRegion();
    for(const id of ["atlas-events","atlas-title","atlas-rows","atlas-footer","atlas-plot","atlas-tx","atlas-rx","stat-cpu","stat-mem","stat-flow","stat-unit","map-up","map-warn","map-down","map-places"]) el(id).replaceChildren();
    el("atlas-plot").series=null;delete el("map-places").dataset.text;
    el("map-places").removeAttribute("title");
    kpis.querySelectorAll(".atlas-spark").forEach(n=>n.remove());
  }
  return {start(){wire();reload();}, ready(){ready=true;},render:update,view,stop,clearRegion,reload,
    includes:s=>!selected || position(s).key===selected};
})();
