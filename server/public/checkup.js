"use strict";

// This is a panel workflow, never a new executable or an automation rule.
// All selections come from the enabled inventory and a reviewed feature list.
function openCheckup(serverId) {
  openPluginRunner(serverId,"checkup");
}

const checkup = (() => {
  const groups = ["本机状态","网络与服务","性能测评"];
  const specs = [
    ["load","系统性能诊断","activity","CPU、内存、磁盘与资源压力",0,["0.1.0","0.2.0","0.2.1"]],
    ["netdiag","网络环境诊断","network","拥塞控制与队列，默认仅本机",0,["0.1.0"]],
    ["security","安全巡检","shield-check","安全配置与风险统计，仅摘要",0,["0.1.0","0.2.0"]],
    ["docker","Docker 容器监控","boxes","容器数量与资源使用摘要",0,["0.1.0"]],
    ["ipquality","IP 质量","globe","各来源评分与风险证据",1,["0.1.0","0.2.0"]],
    ["media","流媒体与 AI","monitor","平台公开页与服务证据，双栈检测",1,["0.1.0","0.2.0","0.2.1"]],
    ["mailcheck","邮件可用性","arrow-up-from-line","SMTP 出站、反向解析与一般信誉",1,["0.1.0"]],
    ["trinet","全国三网质量","chart-no-axes-combined","京沪粤 · 三网 TCP 建连",1,["0.1.0"]],
    ["tcproute","TCP 回程线路检测","route","北京三网 · 需节点授权 TCP 代测",1,["0.1.0"]],
    ["backtrace","回程线路检测","route","IPv4 回程路径与线路证据",1,["0.1.0","0.2.0"]],
    ["trace","HTTPS 路由跟踪","waves","跟踪到预设目标的各跳响应",1,["0.1.0"]],
    ["benchmark","硬件测评","cpu","CPU、内存、临时磁盘及可选测速",2,["0.1.0","0.2.0","0.3.0","0.4.0"]],
    ["regionspeed","分地区测速","gauge","按地点测试下载与上传",2,["0.1.0","0.2.0"]],
  ];
  const presets = {
    local:["本机快检",["load","netdiag","security","docker"]],
    network:["网络质量",["ipquality","media","trinet","trace"]],
    standard:["综合验机",["load","netdiag","security","docker","ipquality","media","trinet","trace"]],
  };
  const exportable = new Set(["load","media","trace","backtrace","ipquality","benchmark"]);
  const manualExport = new Set(["ipquality","benchmark"]);
  const recent = new Map();
  const icon = (name,size=16) => pluginIcon(name,size);
  const url = id => "/api/servers/"+encodeURIComponent(id)+"/plugin-runs";
  const seconds = n => n<60 ? n+" 秒" : Math.floor(n/60)+" 分"+(n%60 ? " "+n%60+" 秒" : "钟");
  const mb = n => n+" MiB";
  const badges = {waiting:"待检测",review:"等待确认",running:"检测中",ok:"已完成",partial:"部分结果",
    failed:"失败",skipped:"已跳过",cancelled:"已停止"};
  const finished = row => !["waiting","review","running"].includes(row.status);
  const match = (a,b) => a?.id===b.id && a.version===b.version &&
    a.schema_version===b.schema_version && a.descriptor_sha256===b.descriptor_sha256;
  const defaults = plugin => Object.fromEntries(Object.entries(plugin.parameters).map(([k,v])=>[
    k,["processes","detail"].includes(k) && v.choices?.includes("summary") ? "summary" : structuredClone(v.default),
  ]));
  function inventory(node) {
    return specs.flatMap(([key,title,symbol,desc,group,versions])=>{
      const plugin = nodePlugin(node,"featherprobe-"+key);
      if (!plugin) return [];
      const info=pluginInfo(node,plugin);
      const cost=benchmarkPlugin(plugin) || regionSpeedPlugin(plugin);
      const allowed=versions.includes(plugin.version) && (group===2)===cost &&
        !pluginAccess(plugin).advanced && pluginAccess(plugin).highCost===cost;
      const reason = !node.online ? "节点离线" : !info.ready ? info.label :
        !allowed ? "请单独运行" : pluginChange(node.id,plugin.id)?.pending ? "管理操作中" : "";
      const name = key==="load" && plugin.version==="0.1.0" ? "系统负载快照" : title;
      return [{key,title:name,desc:name===title ? desc : "1、5、15 分钟负载",symbol,group,plugin,
        params:defaults(plugin),cost,reason,selected:false}];
    });
  }
  function timeoutFor({key,plugin,params:p}) {
    const cap=plugin.limits.timeout_sec;
    return key==="media" ? Math.min(cap,Math.ceil(p.services.length*(p.ip==="both"?2:1)/p.jobs)*p.timeout+15) : cap;
  }
  function plan(entries) {
    let timeout=0,network=0,written=0,cost=0,external=0;
    for (const row of entries) {
      const {key,params:p,group}=row;
      timeout+=timeoutFor(row);
      if (group===2) cost++;
      if (group===1 || (key==="netdiag" && p.checks.some(k=>k!=="local"))) external++;
      if (key==="benchmark" && p.items.includes("disk"))
        written+=p.disk_mib+(["both","random4k"].includes(p.disk_mode) ? 16 : 0);
      if (key==="regionspeed" || (key==="benchmark" && p.items.includes("network"))) network+=p.network_mib;
    }
    return {timeout,network,written,cost,external};
  }

  // Match each response to the submitted parameters and the original run,
  // including cached responses. Never fall back to a plugin's latest report.
  function validate(run,server,row,token) {
    const p=row.plugin, params=row.params;
    if (run?.server_id!==server || run.plugin!==p.id || run.version!==p.version ||
        run.schema_version!==p.schema_version || (run.descriptor_sha256??null)!==(p.descriptor_sha256??null) ||
        typeof run.run_id!=="string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(run.run_id) ||
        (token && token!==run.run_id) || !run.params || typeof run.params!=="object" || Array.isArray(run.params) ||
        Object.keys(run.params).length!==Object.keys(params).length ||
        Object.keys(params).some(k=>JSON.stringify(run.params[k])!==JSON.stringify(params[k])) ||
        (run.report && (run.report.plugin!==p.id || run.report.schema_version!==p.schema_version ||
          run.report.version!==p.version || !Array.isArray(run.report.results)))) throw Error("invalid_report");
    return run;
  }
  function snapshot(batch,chosen) {
    const sections=[];
    for (const row of batch.rows) {
      if (!chosen.has(row.key) || !exportable.has(row.key) || !row.summary?.shared?.length ||
          !["ok","partial"].includes(row.status)) continue;
      const notes=[row.status==="partial"?"部分结果":"",row.cached?"缓存":""].filter(Boolean);
      sections.push({title:row.title+(notes.length?"（"+notes.join(" · ")+"）":""),
        items:row.summary.shared.map(([k,v])=>[k,v])});
    }
    return {createdAt:batch.createdAt,sections};
  }

  // Only fixed plugin options can be adjusted here. Changing a preset resets
  // optional network probes and high-cost inputs to their safe defaults.
  function options(row) {
    const {key,params:p}=row;
    const select=(field,name,options)=>`<label>${name}<select data-field="${field}">
      ${options.map(([k,v])=>`<option value="${esc(k)}" ${(Array.isArray(p[field]) ? p[field][0] : p[field])===k?"selected":""}>${esc(v)}</option>`).join("")}
    </select></label>`;
    const multi=(field,choices)=>`<div class="cu-options">${choices.map(([k,text])=>
      `<label><input type="checkbox" data-list="${field}" value="${k}" ${p[field].includes(k)?"checked":""}>${text}</label>`).join("")}</div>`;
    const sizes=(field,name,values)=>select(field,name,values.map(n=>[n,mb(n)]));
    if (key==="mailcheck") return multi("checks",[["smtp","SMTP 欢迎响应"],["dns","反向 DNS"],["reputation","出口信誉"]])+
      select("ip","检测协议",[["4","IPv4"],["6","IPv6"],["both","双栈"]]);
    if (key==="netdiag") return multi("checks",[["local","本机 TCP"],["bgp","BGP 路径"],["nat","NAT 映射"]])+
      (p.checks.some(k=>k!=="local") ? select("ip","外部查询",[["both","双栈"],["4","IPv4"],["6","IPv6"]]) : "");
    if (key==="benchmark") {
      let html=multi("items",[["cpu","CPU"],["memory","内存"],["disk","磁盘"],...("network_mib" in p?[["network","网络测速"]]:[])]);
      if (p.items.includes("cpu") && "cpu_threads" in p) html+=select("cpu_threads","CPU",[1,2,3,4].map(n=>[n,n+" 线程"]));
      if (p.items.includes("memory") && "memory_mode" in p) html+=select("memory_mode","内存",[["copy","拷贝"],["deep","深测"]]);
      if (p.items.includes("disk")) {
        html+=sizes("disk_mib","临时文件",[16,32,64,128,256]);
        if ("disk_mode" in p) html+=select("disk_mode","磁盘",[["sequential","顺序读写"],["random4k","4K 随机"],["both","两项都测"]]);
      }
      if (p.items.includes("network")) html+=sizes("network_mib","测速负载",[10,50,100,200,500]);
      return html;
    }
    if (key==="regionspeed") return select("targets","地点",[
      ["cloudflare","Cloudflare 就近"],["tokyo","东京"],["frankfurt","法兰克福"],["los_angeles","洛杉矶"],
      ["cn_north","华北 · 自建"],["cn_east","华东 · 自建"],["cn_south","华南 · 自建"]])+
      select("direction","方向",[["both","双向"],["download","下载"],["upload","上传"]])+
      sizes("network_mib","总负载",[10,20,50,100]);
    return "";
  }

  function mount(id,root,reviewCost) {
    const generation=loginGeneration;
    const live = () => !closed && state.loggedIn && generation===loginGeneration;
    const node = () => state.servers.get(id);
    let closed=false, busy=false, stopped=false, active, timer, wake, cancelling;
    let entries=[], signature="", batch=recent.get(id), mode=batch?"results":"plan";
    let preset="local", refresh=false, chosen=new Set(), downloading=false;
    const $id = key=>root.querySelector("#cu-"+key);
    const button = (key,symbol,text,cls="")=>`<button type="button" id="cu-${key}" class="cu-btn ${cls}">${icon(symbol)}${text}</button>`;
    const list = () => entries.filter(row=>row.selected && !row.reason);
    const available = () => entries.filter(row=>!row.reason);
    const serverList = () => [...state.servers.values()].map(n=>`<option value="${esc(n.id)}"
      ${n.id===id?"selected":""}>${esc(n.name)}${n.online?"":" · 离线"}</option>`).join("");
    function shell() {
      root.innerHTML=`<div id="cu" data-mode="${mode}">
        <header class="pr-header"><i class="cu-brand">${icon("badge-check",29)}</i>
          <div class="pr-name"><h2>一键验机</h2><p>按顺序运行已启用的插件，汇总本次检测结果。</p></div>
          <select id="cu-node" aria-label="切换服务器" ${busy?"disabled":""}>${serverList()}</select></header>
        <div class="cu-grid"><div id="cu-main"></div><aside id="cu-aside"></aside></div>
        ${mode==="plan" ? button("return","arrow-up","查看本次计划") : ""}
      </div>`;
      $id("node").onchange=e=>{ if (!busy) openCheckup(e.target.value); };
    }
    function pick(key) {
      preset=key;
      for (const row of entries) {
        row.selected=!row.reason && presets[key][1].includes(row.key);
        row.params=defaults(row.plugin);
      }
    }
    function configure(reset=true) {
      mode="plan";
      shell();
      if (reset) pick(preset || "local");
      const groupsHtml=groups.map((name,i)=>{
        const rows=available().filter(r=>r.group===i);
        if (!rows.length) return "";
        return `<section class="cu-group"><h4>${name}${i===2?'<em>高消耗 · 逐项确认</em>':""}</h4>
          ${rows.map(row=>`<div class="cu-item" data-key="${row.key}">
            <label><input type="checkbox" data-pick="${row.key}" ${row.selected?"checked":""}>
              <i>${icon(row.symbol,19)}</i><span><b>${row.title}</b><small>${row.desc}</small></span>
              <span class="cu-time">≤ ${seconds(timeoutFor(row))}</span>
            </label><div class="cu-settings"></div>
          </div>`).join("")}</section>`;
      }).join("");
      const unavailable=entries.filter(r=>r.reason);
      $id("main").innerHTML=`<div class="cu-box">
        <header class="cu-card-title"><h3>检测项目</h3>
          <div class="cu-presets">${Object.entries(presets).map(([key,[label]])=>
            `<button type="button" data-preset="${key}" aria-pressed="${key===preset}">${label}</button>`).join("")}</div>
        </header>
        ${groupsHtml || `<p class="cu-empty">${node()?.online?"暂无可用检测项目，请先安装并启用插件。":"服务器离线，请切换节点或等待重连。"}</p>`}
        ${unavailable.length ? `<details class="cu-unavailable"><summary>当前不可用 · ${unavailable.length}${icon("chevron-down")}</summary>
        <dl>${unavailable.map(row=>`<div><dt>${row.title}</dt><dd>${esc(row.reason)}</dd></div>`).join("")}</dl></details>` : ""}
        <div class="cu-manage">${button("store","store","管理插件")}</div>
      </div>`;
      $id("return").onclick=()=>{
        $id("aside").scrollIntoView({block:"start"});
        $id("start").focus({preventScroll:true});
      };
      $id("store").onclick=()=>openPluginStore(id);
      for (const el of root.querySelectorAll("[data-preset]")) el.onclick=()=>{
        pick(el.dataset.preset);
        configure(false);
        root.querySelector('[data-preset="'+preset+'"]').focus({preventScroll:true});
      };
      for (const el of root.querySelectorAll(".cu-item")) {
        const row=entries.find(r=>r.key===el.dataset.key);
        const controls=el.lastElementChild;
        function draw() {
          el.classList.toggle("cu-selected",row.selected);
          controls.innerHTML=row.selected?options(row):"";
          controls.hidden=!controls.childElementCount;
        }
        draw();
        el.onchange=e=>{
          const input=e.target, p=row.params;
          const {field,list:array}=input.dataset;
          if (input.hasAttribute("data-pick")) row.selected=input.checked;
          else if (field) {
            const spec=row.plugin.parameters[field];
            p[field]=spec.type==="integer" ? Number(input.value) : spec.type==="enum_list" ? [input.value] : input.value;
          } else if (array) {
            const values=Array.from(controls.querySelectorAll("[data-list]:checked"),c=>c.value);
            if (!values.length) { input.checked=true; toast("请至少保留一个子项，或取消整个项目。"); return; }
            p[array]=values;
            if (p.cpu_threads && !values.includes("cpu")) p.cpu_threads=1;
            if (p.memory_mode && !values.includes("memory")) p.memory_mode="copy";
            if (array==="checks" && values.every(k=>k==="local")) p.ip="both";
          }
          preset=null;
          for (const b of root.querySelectorAll("[data-preset]")) b.setAttribute("aria-pressed","false");
          if (!field) draw();
          if (array) controls.querySelector('input[value="'+input.value+'"]')?.focus({preventScroll:true});
          summary();
        };
      }
      summary();
    }
    function summary() {
      const selected=list(), budget=plan(selected);
      const notices=[];
      const has=key=>selected.some(r=>r.key===key);
      if (budget.external || budget.network) {
        notices.push("外部服务可见节点出口 IP。普通查询流量和协议开销另计。");
        if (has("netdiag") && selected.find(r=>r.key==="netdiag").params.checks.some(k=>k!=="local"))
          notices.push("BGP 使用 ipify 和 RIPEstat，NAT 使用 Cloudflare 和 Google STUN。");
        const mail=selected.find(r=>r.key==="mailcheck")?.params;
        if (mail) notices.push(mailcheckExposure(new Set(mail.checks),mail.ip==="both"));
        if (has("media")) notices.push("媒体检测会访问所选平台"+(mediaLabels.hasEvidence(selected.find(r=>r.key==="media").plugin.version)?"及 Google 公共 DNS":"")+"。");
      } else if (selected.length) notices.push(budget.cost ? "硬件测评会增加本机负载，本次不发起外部探测。" : "所选项目只读取本机信息，不发起外部探测。");
      if (budget.cost) notices.push("每项高消耗任务开始前单独确认，取消确认只跳过该项。");
      $id("aside").innerHTML=`<section class="cu-box cu-summary">
        <header class="cu-card-title"><h3>本次计划</h3><button type="button" id="cu-clear" ${!selected.length?"disabled":""}>清空</button></header>
        <div class="cu-meter" aria-live="polite"><div><strong>${selected.length}</strong> / ${available().length} 项已选</div>
          <div class="cu-track"><span style="width:${selected.length*100/Math.max(1,available().length)}%"></span></div></div>
        <dl class="cu-budget">
          <div><dt>${icon("clock-3")}预计用时上限</dt><dd>${seconds(budget.timeout)}</dd></div>
          <div><dt>${icon("waves")}测速流量上限</dt><dd>${mb(budget.network)}</dd></div>
          <div><dt>${icon("hard-drive")}磁盘写入上限</dt><dd>${mb(budget.written)}</dd></div>
        </dl>
        <p class="cu-copy">按插件超时合计，不含等待确认时间。${budget.written?"写入含临时文件和额外覆盖写。":""}</p>
        ${notices.length?`<div class="cu-info">${icon("info",17)}<span>${notices.join("")}</span></div>`:""}
        <label class="cu-cache"><input type="checkbox" id="cu-refresh" ${refresh?"checked":""}>跳过缓存，重新检测</label>
        <div class="cu-cta">${button("start","play","开始验机"+(selected.length?" · "+selected.length+" 项":""),"primary")}</div>
        <p class="cu-foot">离开页面后不再发起后续任务</p>
        ${batch?button("last","activity","查看上次验机"):""}
      </section>`;
      $id("clear").onclick=()=>{
        preset=null;
        for (const row of entries) row.selected=false;
        configure(false);
      };
      $id("refresh").onchange=e=>{refresh=e.target.checked;};
      $id("return").innerHTML=icon("arrow-up")+"查看本次计划 · "+selected.length+" 项";
      $id("start").disabled=!selected.length;
      $id("start").onclick=run;
      if (batch) $id("last").onclick=results;
    }

    function results() {
      mode="results";
      shell();
      $id("main").innerHTML=`<section class="cu-box"><header class="cu-card-title"><h3>综合报告</h3>
        <span class="cu-private">${icon("shield-check")}私有 · ${esc(fmtDateTime(batch.createdAt))}</span></header>
        <div id="cu-rows"></div></section>`;
      paint();
    }
    function paint() {
      if (!live() || mode!=="results") return;
      const {rows}=batch, done=rows.filter(finished).length;
      const valid=rows.filter(r=>r.summary);
      const errors=rows.filter(r=>r.status==="failed").length;
      const eligible=valid.filter(r=>r.summary.shared?.length && exportable.has(r.key));
      const title=busy ? (stopped?"正在停止":"正在验机") : batch.stopped?"验机已停止":"验机结束";
      const status=busy ? rows.find(r=>!finished(r)) : null;
      $id("node").disabled=busy;
      const list=$id("rows");
      for (const row of rows) {
        let el=list.querySelector('[data-result="'+row.key+'"]');
        if (el?.dataset.status===row.status) {
          const detail=el.querySelector("[data-detail]");
          if (detail) detail.hidden=busy;
          continue;
        }
        if (!el) {
          el=document.createElement("div");
          el.dataset.result=row.key;
          list.append(el);
        }
        el.dataset.status=row.status;
        const head=`<i>${icon(row.symbol,19)}</i><b>${row.title}</b>
          ${row.cached?'<small>缓存</small>':""}<span class="cu-status">${badges[row.status]}</span>`;
        if (!row.summary) {
          el.innerHTML=`<div class="cu-line">${head}</div>${row.message?`<p class="cu-error">${esc(row.message)}</p>`:""}`;
          continue;
        }
        const {items}=row.summary;
        el.innerHTML=`<details open><summary class="cu-line">${head}${icon("chevron-down")}</summary>
          <dl class="cu-data">${items.map(([k,v])=>`<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
          <div class="cu-meta">v${esc(row.plugin.version)} · ${esc(fmtDateTime(row.finishedAt))}
            ${row.summary.shared?.length?"":" · 仅私有查看"}
            <button type="button" data-detail="${row.key}" ${busy?"hidden":""}
              aria-label="查看${row.title}单项报告">查看单项报告${icon("chevron-right",14)}</button></div></details>`;
        el.querySelector("[data-detail]").onclick=()=>{
          if (!live() || busy) return;
          openPluginRunner(id,row.plugin.id,false,row.runId,{fromCheckup:true});
        };
      }
      $id("aside").innerHTML=`<section class="cu-box cu-summary">
        <header class="cu-card-title"><h3>${title}</h3><strong>${done} / ${rows.length}</strong></header>
        <div class="cu-track"><span style="width:${done*100/rows.length}%"></span></div>
        <p class="cu-progress" role="status">${status ? esc(status.title+" · "+badges[status.status]) :
          `收到 ${valid.length} 份报告，其中 ${valid.filter(r=>r.summary.partial).length} 份结果不完整`}</p>
        <dl class="cu-budget">
          <div><dt>${icon("circle-check")}已有结果</dt><dd>${valid.length} 项</dd></div>
          <div><dt>${icon("circle-alert")}运行失败</dt><dd>${errors} 项</dd></div>
          <div><dt>${icon("circle-minus")}跳过或停止</dt><dd>${done-valid.length-errors} 项</dd></div>
        </dl>
        ${busy ? button("stop","square",stopped?"正在停止":"停止验机","cancel")+
          '<p class="cu-foot">离开页面后停止排队，已提交的任务仍可在插件页查看。</p>' :
          `<p class="cu-copy">${eligible.length ? `${eligible.length} 项可生成脱敏摘要。下载前请核对预览内容。` :
            "本次没有可导出的摘要。私有项目不会进入文件。"}</p>
          ${eligible.length?button("preview","download","脱敏预览与导出","primary"):""}
          ${button("again","rotate-ccw","重新选择项目","secondary")}
          <p class="cu-foot">当前页面保留此节点最近一次验机摘要，刷新或退出登录后清除。</p>`}
      </section>`;
      if (busy) {
        $id("stop").onclick=stop;
        $id("stop").disabled=stopped;
      } else {
        $id("again").onclick=()=>{configure(false);sync();};
        if (eligible.length) $id("preview").onclick=()=>{
          chosen=new Set(eligible.filter(r=>!manualExport.has(r.key)).map(r=>r.key));
          preview(eligible);
        };
      }
    }
    function preview(eligible) {
      mode="preview";
      shell();
      $id("main").innerHTML='<div class="cu-box" id="cu-paper"></div>';
      $id("aside").innerHTML=`<section class="cu-box cu-summary">
        <header class="cu-card-title"><h3>脱敏预览</h3></header>
        <p class="cu-copy">只导出预览中的摘要。节点名称、IP 地址、进程和原始响应不写入文件。</p>
        <div class="cu-export-list">${eligible.map(r=>`<label><input type="checkbox" data-export="${r.key}"
          ${chosen.has(r.key)?"checked":""}>${r.title}${manualExport.has(r.key)?"<small>需单独勾选</small>":""}</label>`).join("")}</div>
        <div class="cu-formats">${button("md","download","Markdown") + button("png","download","长图") + button("pdf","download","PDF")}</div>
        <p role="status" id="cu-note"></p>${button("private","arrow-left","返回私有报告","secondary")}
      </section>`;
      let doc;
      function update() {
        doc=snapshot(batch,chosen);
        $id("paper").innerHTML=checkupExport.preview(doc) || '<p class="cu-empty">请勾选要导出的脱敏摘要。</p>';
        $id("note").textContent="";
        for (const b of root.querySelectorAll(".cu-formats button")) b.disabled=!doc.sections.length || downloading;
      }
      for (const input of root.querySelectorAll("[data-export]")) input.onchange=()=>{
        if (input.checked) chosen.add(input.dataset.export); else chosen.delete(input.dataset.export);
        update();
      };
      for (const fmt of ["md","png","pdf"]) $id(fmt).onclick=async()=>{
        if (downloading || !doc.sections.length || !live()) return;
        downloading=true;
        const controls=root.querySelectorAll(".cu-formats button,[data-export]");
        for (const el of controls) el.disabled=true;
        const note=$id("note");
        note.textContent="正在生成文件…";
        try {
          await checkupExport.download(doc,fmt);
          note.textContent="文件已生成";
        } catch (e) {
          note.textContent=e.message==="report_too_large" ? "报告较长，请改用 PDF 或 Markdown。" : "生成文件失败，请重试。";
        } finally {
          downloading=false;
          for (const el of controls) el.disabled=false;
        }
      };
      $id("private").onclick=results;
      update();
      window.scrollTo(0,0);
    }

    const sleep = ms => new Promise(resolve=>{wake=resolve; timer=setTimeout(resolve,ms);});
    function check(row) {
      const current=nodePlugin(node(),row.plugin.id);
      return live() && !stopped && node()?.online && match(current,row.plugin) &&
        pluginInfo(node(),current).ready && !pluginChange(id,current.id)?.pending;
    }
    async function request(path,body) {
      const controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),15000);
      try {
        return await api(path,{cache:"no-store",redirect:"error",signal:controller.signal,
          ...(body && {method:"POST",body:JSON.stringify(body)})});
      } finally { clearTimeout(timeout); }
    }
    function cancelOwn() {
      if (!live() || !active?.owned || cancelling) return;
      const {item,query}=active;
      cancelling=request(item+"/cancel"+query,{}).then(()=>true,()=>false);
    }
    function stop() {
      if (!busy || stopped) return;
      stopped=true;
      active?.review?.cancelReview?.();
      cancelOwn();
      clearTimeout(timer);
      wake?.();
      paint();
    }
    async function execute(row) {
      const {plugin,params}=row, path=url(id);
      // Community leases are available only in the standalone manual runner.
      if (row.key==="regionspeed" && params.targets.some(regionSpeedPoolTarget)) throw Error("confirmation_invalid");
      const body={plugin:plugin.id,params};
      if (row.cost) {
        row.status="review";
        paint();
        const review={id,path,plugin,pluginId:plugin.id,info:pluginInfo(node(),plugin),
          regionSpeed:row.key==="regionspeed",deep:plugin.version==="0.4.0",
          diskModes:!!plugin.parameters.disk_mode,speedTest:!!plugin.cost.network_bytes};
        active={review};
        const proof=await reviewCost(review,params,()=>check(row));
        if (!live()) return;
        if (!proof) { row.status="skipped"; row.message="本次未确认，未发起测评。"; return; }
        Object.assign(body,{confirmation_id:proof,confirm:true,...(params.cpu_threads>1 && {multithread_confirmed:true})});
      } else body.refresh=refresh;
      if (!check(row)) throw Error("confirmation_invalid");
      row.status="running";
      paint();
      let run=validate(await request(path,body),id,row);
      if (!live()) return;
      const token=run.run_id, item=path+"/"+token, query="?plugin="+encodeURIComponent(plugin.id);
      const deadline=Date.now()+(plugin.limits.timeout_sec+20)*1000;
      active={item,query,owned:run.started===true && !run.finished_at};
      row.cached=run.cached===true;
      while (!run.finished_at && !stopped) {
        if (!["running","pending"].includes(run.status)) throw Error("invalid_report");
        if (Date.now()>deadline) throw Error("timeout");
        await sleep(800);
        if (!live() || stopped) break;
        run=validate(await request(item+query),id,row,token);
      }
      if (!live()) return;
      if (stopped && !run.finished_at) {
        cancelOwn();
        row.message=!active.owned ? "已停止等待，未取消其他会话的检测。" :
          await cancelling ? "已请求取消本次检测。" : "取消未确认，请在插件页检查运行状态。";
        return;
      }
      if (run.status!=="succeeded" || !run.report) throw Error(run.code || "plugin_failed");
      row.summary=checkupReport.summarize(plugin,run);
      row.finishedAt=run.finished_at;
      row.runId=run.run_id;
      row.status=row.summary.partial?"partial":"ok";
    }
    async function run() {
      if (!live() || busy || !list().length) return;
      busy=true;
      stopped=false;
      const rows=list().map(r=>({...r,params:structuredClone(r.params),status:"waiting"}));
      batch={createdAt:Date.now(),rows};
      recent.set(id,batch);
      results();
      window.scrollTo(0,0);
      $id("stop").focus({preventScroll:true});
      for (const row of rows) {
        if (!live() || stopped) break;
        try {
          if (!check(row)) throw Error(node()?.online?"unsupported_version":"offline");
          await execute(row);
        } catch (e) {
          if (!live()) return;
          if (!stopped) {
            row.status="failed";
            row.message=e instanceof TypeError || e.name==="AbortError" ? "连接中断，请在插件页核对本次任务。" : mediaFailure(e);
          }
        } finally {
          active=cancelling=wake=null;
        }
        if (!live()) return;
        if (stopped || !node()?.online) { stopped=true; break; }
        paint();
      }
      if (live()) {
        finish();
        paint();
      }
    }
    function finish() {
      busy=false;
      batch.stopped=stopped;
      for (const r of batch.rows) if (!finished(r)) r.status=r.status==="waiting"?"skipped":"cancelled";
    }
    function sync() {
      if (!live() || !node()) return;
      if (busy) {
        if (!node().online) stop();
        return;
      }
      const updated=inventory(node());
      const next=JSON.stringify([node().online,serverList(),updated.map(r=>[r.key,r.plugin.version,r.plugin.descriptor_sha256,r.reason])]);
      if (next===signature) return;
      signature=next;
      for (const row of updated) {
        const old=entries.find(r=>r.key===row.key && match(r.plugin,row.plugin));
        if (old && !row.reason && !old.reason) {
          row.selected=old.selected;
          row.params=old.params;
        } else if (!entries.length && !row.reason) row.selected=presets.local[1].includes(row.key);
      }
      entries=updated;
      if (mode==="plan") configure(false);
      else if ($id("node")) $id("node").innerHTML=serverList();
    }
    sync();
    if (batch) results();
    function close() {
      closed=true;
      if (busy) {
        stopped=true;
        active?.review?.cancelReview?.();
        const inFlight=batch.rows.find(r=>r.status==="running");
        if (inFlight) inFlight.message="已停止排队，提交的任务可能仍在运行，请到插件页查看。";
        clearTimeout(timer);
        wake?.();
        finish();
      }
    }
    return {close,stop,sync,busy:()=>busy};
  }

  return {mount,clear:()=>recent.clear(),plan,validate,snapshot,defaults};
})();
