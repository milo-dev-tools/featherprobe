"use strict";

// Runner for a single (server, catalog entry) pair. The Hub owns the jobs.
// Closing the view invalidates its outstanding reads without cancelling a job.
const nodePlugins = (() => {
  const panel = () => $("plugin-runner-panel");
  const mediaID = "featherprobe-media";
  const benchmarkFields = {items:"测评项目",cpu_threads:"CPU 线程数",memory_mode:"内存模式",
    seconds:"CPU、内存单项时长（秒）",disk_mode:"磁盘模式",disk_mib:"临时文件大小（MiB）",
    network_mib:"上下行合计上限（MiB）",ip:"测速协议"};
  const benchmarkItems = {cpu:"CPU",memory:"内存",disk:"磁盘",network:"网络测速"};
  const benchmarkIP = {auto:"自动",4:"IPv4",6:"IPv6"};
  const diskModes = {sequential:"顺序读写",random4k:"4K 随机",both:"两项都测"};
  const benchmarkModes = {disk_mode:diskModes, memory_mode:{copy:"仅拷贝",deep:"拷贝、读写和延迟"},
    cpu_threads:{1:"单线程",2:"2 线程",3:"3 线程",4:"4 线程"}};
  const writeLimit = (size,mode) => size && (mode === "random4k" || mode === "both") ? size + 16 : size;
  const { names, statuses } = mediaLabels;
  // Optional translations are keyed by field name, never by plugin URL.
  // Unrecognized fields stay visible with their original identifiers.
  const fieldLabels = {
    ip:"网络协议", services:"检测服务", timeout:"单项超时（秒）", jobs:"并发数", targets:"目标地区",
    processes:"进程采集", max_hops:"最大跳数", timeout_ms:"每跳超时（毫秒）",
    metrics:"采集指标", threads:"线程数", seconds:"时长（秒）", attempts:"尝试次数", ip_version:"IP 版本",
    country:"国家或地区", address:"出口地址", provider:"网络运营商", target:"目标", metric:"指标",
    latency_ms:"延迟（ms）", duration_ms:"耗时（ms）", success_pct:"成功率（%）",
    used_pct:"使用率（%）", operations_per_sec:"每秒操作数",
  };
  const optionLabels = {
    target:{cloudflare:"Cloudflare",google:"Google",alidns:"阿里云公共 DNS"},
    targets:{tokyo:"东京",singapore:"新加坡",frankfurt:"法兰克福"},
    processes:{top:"CPU 和内存占用前 10",summary:"仅系统指标"},
    metrics:{cpu:"CPU",memory:"内存",disk:"磁盘"},
  };
  const label = (dict, key) => Object.hasOwn(dict,key) ? dict[key] : key;
  const icon = (name, size = 16) => pluginIcon(name, size);
  const iconButton = (id, name, text) =>
    `<button type="button" id="${id}" class="pr-icon" aria-label="${text}" title="${text}">${icon(name)}</button>`;
  const empty = (symbol, title, text, action = "") => `<div class="pr-empty">
    <i>${icon(symbol,26)}</i><strong>${esc(title)}</strong><p>${esc(text)}</p>${action}</div>`;
  const serviceLabel = key => key === "youtube_premium"
    ? 'YouTube<span class="pr-long"> Premium</span>' : esc(label(names,key));
  let view;
  window.addEventListener("pagehide",() => {
    view?.checkup?.stop();
    if (view?.batch) stopCommunity(view);
    view?.cancelReview?.();
    view?.closeAutomation?.();
    if (view?.ssh) { view.ssh.clear(); controls(view); }
  });

  function close() {
    view?.checkup?.close();
    if (view?.batch) stopCommunity(view);
    view?.cancelReview?.();
    view?.closeAutomation?.();
    view?.ssh?.clear();
    view?.closeShares?.();
    clearTimeout(view?.timer);
    clearTimeout(view?.expire);
    clearTimeout(view?.cooldown);
    view = null;
    panel().replaceChildren();
  }

  async function open(id, pluginId, switching = false, runId = null, preset = null) {
    close();
    const v = view = { id, pluginId, runId, sequence:0, order:new Map(), media:pluginId === mediaID };
    panel().innerHTML = `
      <div class="pr-navigation">
        <button type="button" id="pr-back">${icon("arrow-left",18)}${runnerReturnsToDrawer() ? "返回服务器详情" : "返回服务器"}</button>
        <button type="button" id="pr-automation" hidden aria-haspopup="dialog"></button>
      </div>
      <div id="pr-content">正在读取节点插件…</div>`;
    v.fromCheckup=!!(runId && preset?.fromCheckup);
    if (v.fromCheckup) {
      $("pr-back").innerHTML=icon("arrow-left",18)+"返回验机报告";
      $("pr-back").onclick=()=>openCheckup(id);
    } else $("pr-back").onclick = returnToServers;
    const content = $("pr-content");
    try {
      await pluginCatalog();
      if (v !== view) return;
      if (pluginId === "checkup" && runId === null) {
        v.checkup = checkup.mount(id,content,reviewCost);
        return;
      }
      const plugin = nodePlugin(state.servers.get(id),pluginId);
      if (!plugin) {
        content.innerHTML = empty("package-open","插件未上架","请在商店查看当前可用插件。",storeButton());
        $("pr-store").onclick = () => openPluginStore(id);
        return;
      }
      v.plugin = plugin;
      v.generic = plugin.standard_version === "1.1";
      v.benchmark = benchmarkPlugin(plugin);
      v.regionSpeed = regionSpeedPlugin(plugin);
      v.costReview = v.benchmark || v.regionSpeed;
      v.trinet = trinetPlugin(plugin);
      v.mailcheck = mailcheckPlugin(plugin);
      v.netdiag = netdiagPlugin(plugin);
      v.tcpRoute = tcpRoutePlugin(plugin);
      v.privateOnly = ["featherprobe-trinet","featherprobe-tcproute","featherprobe-regionspeed","featherprobe-netdiag","featherprobe-mailcheck"].includes(plugin.id);
      v.noAutomation = v.privateOnly && !v.tcpRoute;
      v.deep = v.benchmark && plugin.version === "0.4.0";
      v.diskModes = v.deep || (v.benchmark && plugin.version === "0.3.0");
      v.speedTest = v.benchmark && plugin.version !== "0.1.0";
      v.path = "/api/servers/" + encodeURIComponent(id) + "/plugin-runs";
      v.query = "?plugin=" + encodeURIComponent(pluginId);
      if (v.runId !== null) return openNotice(v,content);
      content.innerHTML = `
        <header class="pr-header${v.generic ? " pr-generic" : ""}">
          <button type="button" class="pr-avatar" aria-label="管理插件">${pluginLogo(plugin,50)}</button>
          <div class="pr-name">
            <div><h2>${esc(pluginName(plugin))}</h2><small id="pr-version"></small><span id="pr-state"></span></div>
            ${pluginDescriptionHtml(plugin)}
          </div>
          <select id="pr-server" aria-label="切换服务器"></select>
          ${iconButton("pr-manage","ellipsis","管理插件")}
        </header>
        <div class="pr-tabs">
          <button type="button" id="pr-settings-tab" aria-pressed="true">检测设置</button>
          <button type="button" id="pr-report-tab" aria-pressed="false">检测报告</button>
        </div>
        <div class="pr-body">
          <section class="pr-config">
            <div id="pr-not-ready"></div>
            <form id="pr-form" hidden>
              <div class="pr-row"><h3>检测设置</h3><button id="pr-reset" type="button">恢复默认</button></div>
              <fieldset id="pr-fields"></fieldset>
              ${v.costReview ? '<p id="pr-cost-error" role="alert"></p>' : ""}
              <button type="submit" id="pr-run" class="pr-action"${v.costReview ? ' aria-haspopup="dialog"' : ""}>
                ${v.regionSpeed ? icon("gauge")+"核对测速用量" : v.benchmark ? icon("gauge")+"核对资源用量" : icon("play")+"开始检测"}</button>
              <button type="button" id="pr-stop" class="pr-action" hidden>${icon("square")}取消检测</button>
              <p id="pr-hint"></p>
            </form>
            ${pluginAccess(plugin).ssh ? '<section id="pr-ssh" hidden aria-labelledby="pr-ssh-title"></section>' : ""}
          </section>
          <section class="pr-report">
            <div class="pr-row"><h3>检测报告</h3>
              <label class="pr-filter" hidden><input id="pr-issues" type="checkbox" role="switch">只看异常</label>
              <button type="button" id="pr-share" aria-label="分享报告" aria-haspopup="dialog">${icon("arrow-up-from-line")}分享</button>
              ${iconButton("pr-export","download","导出 JSON 报告")}
              ${iconButton("pr-reload","refresh-cw","查看最新报告")}
            </div>
            ${supportsCommunityDownload(v) ? '<section id="pr-community-batch" hidden aria-label="社区测速进度"></section>' : ""}
            <div id="pr-status" role="status"></div>
            <div id="pr-output"></div>
          </section>
        </div>`;
      panel().querySelector(".pr-avatar").onclick = $("pr-manage").onclick =
        e => showPluginMenu(e.currentTarget,id,pluginId);
      $("pr-server").onchange = e => openPluginRunner(e.target.value,pluginId);
      if (v.tcpRoute || plugin.id === "featherprobe-backtrace") routeShortcut(v);
      const automation = $("pr-automation");
      automation.innerHTML = icon(v.benchmark || v.tcpRoute ? "settings-2" : "clock-3") +
        (v.tcpRoute ? "线路变更提醒" : v.benchmark ? "消息通知" : "通知与定时");
      automation.onclick = () => {
        if (view !== v || v.noAutomation || v.info.unsupported || v.info.mismatch) return;
        v.closeAutomation?.();
        v.closeAutomation = openPluginAutomation(automation,{
          server:v.id, name:$("pr-server").title, plugin, params:parametersFor(v), fieldLabels, optionLabels,
        });
      };
      $("pr-settings-tab").onclick = () => tab(false);
      $("pr-report-tab").onclick = () => tab(true);
      $("pr-reset").onclick = () => { makeFields(v); controls(v); };
      $("pr-stop").onclick = () => request(v,"cancel");
      $("pr-reload").onclick = () => request(v,"latest");
      $("pr-issues").onchange = () => renderReport(v);
      $("pr-share").hidden = v.privateOnly;
      if (!v.privateOnly) $("pr-share").onclick = () => {
        if (view !== v) return;
        v.closeShares = reportSharing.close;
        reportSharing.open(v.id,plugin,v.result);
      };
      $("pr-export").onclick = () => download(v);
      $("pr-form").onsubmit = e => { e.preventDefault(); request(v,"run"); };
      if (pluginAccess(plugin).ssh) v.ssh = sshSummary(v);
      makeFields(v,preset);
      sync();
      if (switching) $("pr-server")?.focus({preventScroll:true});
    } catch {
      if (view !== v) return;
      v.plugin = null;
      content.innerHTML = empty("circle-alert","无法读取插件","请检查连接或刷新目录。",
        '<button type="button" id="pr-retry" class="pr-action">重试</button>');
      $("pr-retry").onclick = () => open(id,pluginId,false,runId,preset);
    }
  }

  function previousDescriptor(run) {
    if (!(run.plugin === "featherprobe-benchmark" && ["0.1.0","0.2.0","0.3.0","0.4.0"].includes(run.version)) &&
        !(run.plugin === "featherprobe-ipquality" && run.version === "0.1.0") &&
        !(run.plugin === "featherprobe-load" && run.version === "0.2.0")) return;
    const previous = previousPlugins.get(run.descriptor_sha256);
    if (previous?.id === run.plugin && previous.version === run.version &&
        previous.schema_version === run.schema_version) return previous;
  }

  // Login links refer to a single finished run. Keep this read-only view
  // outside the normal runner, including its latest-result fallback and polls.
  async function openNotice(v,content) {
    const {plugin,id,runId} = v;
    const node = state.servers.get(id);
    content.innerHTML = `
      <div class="pr-header">${pluginLogo(plugin,44)}
        <div class="pr-name"><h2>${esc(pluginName(plugin))}</h2>
          <p>${esc(node?.name)} · ${esc(id)} · v${esc(plugin.version)}</p></div>
      </div>
      <section class="pr-report">
        <div class="pr-row"><h3>${v.fromCheckup?"验机单项报告":"通知关联报告"}</h3>
          <label class="pr-filter" hidden><input id="pr-issues" type="checkbox" role="switch">只看异常</label>
          ${iconButton("pr-export","download","导出 JSON 报告")}
        </div>
        <div id="pr-status" role="status">正在读取本次检测…</div>
        <div id="pr-output"></div>
      </section>`;
    const latest = $("pr-automation");
    latest.removeAttribute("aria-haspopup");
    latest.hidden = false;
    latest.innerHTML = icon("refresh-cw")+"查看最新报告";
    latest.onclick = () => openPluginRunner(id,v.pluginId);
    $("pr-export").hidden = true;
    $("pr-export").onclick = () => download(v);
    $("pr-issues").onchange = () => renderReport(v);
    try {
      if (!node || typeof runId !== "string" || !/^[a-f0-9-]{36}$/.test(runId)) throw Error("run_not_found");
      const run = await api(v.path+"/"+encodeURIComponent(runId)+v.query,{cache:"no-store",redirect:"error"});
      if (view !== v) return;
      const report = run.report;
      // Media v1 has no descriptor hash. A historical notice is still version-bound.
      const oldMedia = v.media && previousMediaVersion(plugin.version,run.version) &&
        plugin.schema_version === 1 && run.descriptor_sha256 == null;
      const descriptor = oldMedia ? {...plugin,version:run.version} : previousDescriptor(run) || plugin;
      if (run.run_id !== runId || run.server_id !== id || !run.finished_at || run.plugin !== v.pluginId ||
          run.version !== descriptor.version || run.schema_version !== descriptor.schema_version ||
          (run.descriptor_sha256 ?? null) !== (descriptor.descriptor_sha256 ?? null) ||
          (report && (report.plugin !== run.plugin || report.version !== run.version ||
            report.schema_version !== run.schema_version))) throw Error("run_not_found");
      if (descriptor !== plugin) content.querySelector(".pr-name p").textContent = node.name+" · "+id+" · v"+descriptor.version;
      $("pr-status").textContent = report ? "" : fmtDateTime(run.finished_at)+" · "+mediaFailure(new Error(run.code));
      if (report) {
        v.historical = true;
        v.result = run;
        renderReport(v);
      }
    } catch (e) {
      if (view !== v) return;
      v.result = null;
      $("pr-export").hidden = $("pr-issues").parentElement.hidden = true;
      $("pr-output").replaceChildren();
      $("pr-status").textContent = e.message === "run_not_found" ? "该报告已过期、已删除或插件版本已变化。" : "无法读取本次报告，请稍后再试。";
    }
  }

  function tab(report) {
    panel().querySelector(".pr-body").classList.toggle("pr-show-report", report);
    $("pr-settings-tab").setAttribute("aria-pressed",String(!report));
    $("pr-report-tab").setAttribute("aria-pressed",String(report));
    if ($("pr-settings-tab").offsetWidth)
      panel().scrollIntoView({block:"start"});
  }

  function storeButton() {
    return `<button type="button" id="pr-store" class="pr-action">${icon("store")}查看商店</button>`;
  }

  // Keep the protocols separate. This link only navigates to the other
  // plugin on the same node, never installs, enables, or dispatches a job.
  function routeShortcut(v) {
    const target = v.tcpRoute ? "featherprobe-backtrace" : "featherprobe-tcproute";
    const item = nodePlugin(state.servers.get(v.id),target);
    if (!item || (!v.tcpRoute && !tcpRoutePlugin(item))) return;
    const button = document.createElement("button");
    button.id = "pr-switch-route";
    button.type = "button";
    button.textContent = v.tcpRoute ? "查看 IPv4 ICMP 回程" : "查看 TCP 回程 · 支持 IPv6";
    button.onclick = () => {
      if (view === v && state.loggedIn) openPluginRunner(v.id,target);
    };
    $("pr-form").after(button);
  }

  // Catalog schemas provide the form controls. Known plugins can group and label them.
  function makeFields(v,preset) {
    const {parameters, limits, cache_ttl_sec} = v.plugin;
    if (v.costReview) $("pr-cost-error").textContent = "";
    v.protocol = parameters.ip?.type === "enum" && parameters.ip.choices.every(ip => ["both","4","6"].includes(ip));
    const fields = [], advanced = [], network = [];
    v.order.clear();
    const trinetFields = {regions:"测试地区",carriers:"运营商",ip:"地址族",samples:"每个目标的采样次数"};
    const routeFields = {ip:"地址族",region:"目标地区",rounds:"检测轮数",carriers:"运营商",max_hops:"最大跳数",timeout_ms:"每跳超时（毫秒）"};
    const speedFields = {targets:"测速地点",direction:"测速方向",ip:"地址族",network_mib:"合计负载上限（MiB）"};
    const labels = v.mailcheck ? {checks:"检查项目",ip:"地址族"} : v.netdiag ? {checks:"检查项目",ip:"外部查询协议"} :
      v.regionSpeed ? speedFields : v.benchmark ? benchmarkFields : v.trinet ? trinetFields : v.tcpRoute ? routeFields : null;
    for (const key of Object.keys(labels || parameters)) {
      const spec = parameters[key];
      if (v.benchmark && !spec) continue;
      const coverage = v.generic && v.plugin.report.coverage;
      const dimension = coverage && coverage.parameter === key ? v.plugin.report.fields[coverage.field] : null;
      const routes = v.plugin.id === "featherprobe-backtrace" && key === "targets";
      const title = labels ? labels[key] : routes ? "回程目标" : v.plugin.id === "featherprobe-load" && key === "seconds" ? "采样间隔（秒）" : esc(dimension?.label || label(fieldLabels,key));
      const id = "pr-param-" + esc(key);
      const options = v.trinet || v.tcpRoute ? ({regions:trinetRegions,region:trinetRegions,carriers:trinetCarriers}[key] || {}) : routes ? Object.fromEntries(Object.entries(returnDestinations).map(([id,[name]]) => [id,name])) :
        v.benchmark && key === "items" ? benchmarkItems : v.benchmark && key === "ip" ? benchmarkIP :
        Object.hasOwn(optionLabels,key) ? optionLabels[key] : {};
      const dest = v.benchmark && ["network_mib","ip"].includes(key) ? network :
        v.media && ["timeout","jobs"].includes(key) ? advanced : fields;
      const mediaIP = v.protocol && key === "ip";
      const services = v.media && key === "services";
      if ((v.netdiag || v.mailcheck) && key === "checks") {
        const checks = v.mailcheck ? {
          smtp:["SMTP 出站","Microsoft 365（25、587）和 Gmail（465）"],
          dns:["反向 DNS","查询出口 IP 的 PTR 记录，核对正向解析"],
          reputation:["一般信誉","查询出口 IP 的通用黑名单和滥用记录"],
        } : {
          local:["本机 TCP 与队列","读取 Linux 默认设置和已加载的拥塞控制算法"],
          bgp:["BGP 路径","通过 ipify 和 RIPEstat 查询起源 AS 与候选上游"],
          nat:["NAT 映射","通过 Cloudflare 和 Google STUN 比较 UDP 映射"],
        };
        v.order.set(key,new Set(spec.default));
        dest.push(`<fieldset id="${id}" class="pr-list nd-checks">
          <legend>${title} <small></small></legend>
          <div class="pr-choices">${spec.choices.map(k=>`<label>
            <span><strong>${checks[k][0]}</strong><small>${checks[k][1]}</small></span>
            <input type="checkbox" value="${k}" ${spec.default.includes(k) ? "checked" : ""}>
          </label>`).join("")}</div>
        </fieldset>`);
      } else if (v.regionSpeed && key === "targets") {
        v.order.set(key,new Set(spec.default));
        const groups = regionSpeedGroups.map(([name,keys])=>[name,keys.filter(k=>spec.choices.includes(k) &&
          (!regionSpeedPoolTarget(k) || regionSpeedCommunitySites.includes(k)))])
          .filter(([,keys])=>keys.length);
        dest.push(`<fieldset id="${id}" class="pr-list rs-targets">
          <legend>${title} <small></small></legend>
          <button type="button" class="pr-all"></button>
          ${groups.map(([name,keys])=>`<div class="rs-options"><span>${name}
            ${regionSpeedPoolTarget(keys[0]) ? '<button id="pr-community-all" type="button">全选社区地区</button>' : ""}</span>
            <div class="pr-choices${keys.length===3 ? " pr-trio" : ""}">${keys.map(k=>{
              const [place,source] = regionSpeedSites[k];
              return `<label title="${place} · ${source}"><span>${place}</span>
                <input type="checkbox" value="${k}" ${spec.default.includes(k) ? "checked" : ""}></label>`;
            }).join("")}</div></div>`).join("")}
          ${spec.choices.some(regionSpeedPoolTarget) ? `<p>${regionSpeedPoolNotice}</p>` : ""}
          <p>国内地点需要节点管理员在本机配置自建或已获授权的 LibreSpeed 测速点。</p>
        </fieldset>`);
      } else if ((v.regionSpeed && spec.type === "enum") || (v.diskModes && Object.hasOwn(benchmarkModes,key))) {
        const options = key === "direction" ? regionSpeedDirections : benchmarkIP;
        const choices = v.regionSpeed ? spec.choices.map(k=>[k,options[k]]) : Object.entries(benchmarkModes[key]);
        const name = "pr-"+key.replace("_","-");
        dest.push(`<fieldset id="${id}"><legend>${title}</legend><div class="pr-proto">${choices.map(([mode,caption]) =>
          `<label><input type="radio" name="${name}" value="${mode}" ${mode === String(spec.default) ? "checked" : ""}>
            <span>${caption}</span></label>`).join("")}</div></fieldset>`);
      } else if (spec.type === "integer") {
        const control = spec.maximum - spec.minimum <= 15
          ? `<select id="${id}">${Array.from({length:spec.maximum-spec.minimum+1},(_,i) => {
            const n = i + spec.minimum;
            return `<option${n === spec.default ? " selected" : ""}>${n}</option>`;
          }).join("")}</select>`
          : `<input id="${id}" type="number" required step="1" min="${esc(spec.minimum)}" max="${esc(spec.maximum)}" value="${esc(spec.default)}">`;
        dest.push(`<label class="pr-scalar">${v.regionSpeed ? '<span id="pr-cap-label">'+title+'</span>' : title}${control}</label>`);
        if (v.deep && key === "seconds") dest.push('<p id="pr-compute-hint" aria-live="polite"></p>');
        if (dest === network || v.regionSpeed) dest.push(`<div id="pr-network-presets" role="group" aria-label="常用流量上限">
          ${(v.regionSpeed ? [10,20,50,100] : [10,50,100,500]).map(mib => `<button type="button" data-mib="${mib}">${mib} MiB</button>`).join("")}</div>`);
      } else if (spec.type === "enum" && mediaIP) {
        dest.push(`<fieldset${v.mailcheck ? ' id="pr-mailcheck-ip"' : v.netdiag ? ' id="pr-netdiag-ip"' : ""}><legend>${title}</legend><div class="pr-proto">${spec.choices.map(ip =>
          `<label><input type="radio" name="pr-ip" value="${esc(ip)}" ${ip === spec.default ? "checked" : ""}>
            <span>${ip === "both" ? "双栈" : "IPv" + esc(ip)}</span></label>`).join("")}</div></fieldset>`);
      } else if (spec.type === "enum") {
        dest.push(`<label class="pr-scalar">${title}<select id="${id}">${spec.choices.map(option =>
          `<option value="${esc(option)}"${option === spec.default ? " selected" : ""}>${esc(label(options,option))}</option>`).join("")}</select></label>`);
      } else if (spec.type === "enum_list") {
        const initial = v.benchmark && key === "items" && preset === "disk" ? ["disk"] : spec.default;
        v.order.set(key,new Set(initial));
        const regions = v.trinet && key === "regions";
        const trio = spec.choices.length === 3 && (v.trinet || v.tcpRoute || v.benchmark || dimension && spec.choices.every(c => c.length <= 2));
        dest.push(`<fieldset id="${id}" class="pr-list${regions ? " pr-areas" : ""}">
          <legend>${title} <small></small></legend>
          <button type="button" class="pr-all"></button>
          ${v.speedTest ? '<button type="button" id="pr-network-only" class="pr-all">只测网络</button>' : ""}
          ${v.diskModes ? '<button type="button" id="pr-disk-only" class="pr-all">只测磁盘</button>' : ""}
          ${regions ? `<details><summary><span></span>${icon("chevron-down")}</summary>` : ""}
          <div class="pr-choices${trio ? " pr-trio" : ""}">${spec.choices.map(value =>
            `<label title="${esc(routes ? returnDestinations[value].join(" · ") : services ? label(names,value) : v.trinet || v.tcpRoute ? label(options,value) : value)}">
              ${services ? pluginServiceLogo(value) : ""}
              <span>${services ? serviceLabel(value) : esc(label(options,value))}${dimension?.unit ? " " + esc(pluginUnits[dimension.unit]) : ""}</span>
              <input type="checkbox" value="${esc(value)}" ${initial.includes(value) ? "checked" : ""}>
            </label>`).join("")}</div>${regions ? "</details>" : ""}
        </fieldset>`);
      } else throw new Error("unsupported_version");
    }
    const tips = [];
    if (cache_ttl_sec) tips.push("相同设置优先使用缓存，最多 " + cache_ttl_sec + " 秒");
    if (v.media) tips.push("含无法确认或网络异常的报告最多缓存 5 分钟");
    tips.push(`新检测间隔至少 ${limits.min_interval_sec} 秒`, `内存预算 ${limits.memory_mib} MiB`, `总超时上限 ${limits.timeout_sec} 秒`);
    const el = $("pr-fields");
    el.innerHTML = `<p class="pr-note pr-access">${pluginAccessBadges(v.plugin)}
        <span>${esc(pluginPermissionText(v.plugin))}${v.generic ? " · " + esc(pluginAuthor(v.plugin)) : ""}</span></p>
      ${v.tcpRoute ? `<div class="pr-tcp-params">${fields.join("")}</div>
        <p id="pr-tcp-budget" aria-live="polite"></p>
        <p class="pr-note">须在节点开启 Agent 代测。固定测试点可见节点出口 IP。逐跳记录可能包含内网地址，请谨慎导出。</p>` : fields.join("")}
      ${v.trinet ? `<p id="pr-trinet-budget" aria-live="polite"></p>
        <p class="pr-note pr-trinet-notice">仅供个人连通性测试。只连接固定目标的 TCP 80 端口，目标可见节点出口 IP。</p>` : ""}
      ${v.mailcheck ? '<p id="pr-mailcheck-notice" role="status"></p>' : ""}
      ${v.netdiag ? '<p id="pr-netdiag-notice" role="status"></p>' : ""}
      ${v.media && mediaLabels.hasEvidence(v.plugin.version) ?
        '<p class="pr-note">检测会向 Google 公共 DNS 查询所选服务的域名。仅访问公开页面，不验证实际播放、订阅或 AI 对话权限。</p>' : ""}
      ${v.costReview ? '<p id="pr-cost-hint" aria-live="polite"></p>' : ""}
      ${v.regionSpeed ? '<p class="rs-disclosure">方向以节点为准。测速点可见节点出口 IP，实际计费另含协议开销。</p>' : ""}
      ${v.speedTest ? `<p id="pr-network-off" class="pr-note">网络测速默认关闭，可单独勾选或与硬件一起测。</p>
        <fieldset id="pr-network" hidden>
          <legend>网络测速 · Cloudflare 自动就近</legend>
          ${network.join("")}
          <p>可设 10–500 MiB，下载和上传各占一半。实际计费流量还包含协议开销。speed.cloudflare.com 可见节点出口 IP。</p>
        </fieldset>` : v.benchmark ? '<p class="pr-note">网络测速需要硬件测评 v0.2.0 和 Agent v0.12.0 或更高版本。</p>' : ""}
      ${parameters.processes && v.plugin.id === "featherprobe-load" ?
        '<p class="pr-note">进程排行会将短名称、PID 和资源用量回传面板。选择「仅系统指标」可跳过进程采集。公开分享不包含排行。</p>' : ""}
      ${v.costReview ? "" : `<details><summary>${icon("sliders-horizontal")}更多设置${icon("chevron-down")}</summary>
        <div class="pr-advanced">${advanced.join("")}
          ${cache_ttl_sec ? '<label><input type="checkbox" id="pr-refresh">跳过缓存，重新检测</label>' : ""}
        </div>
        <p>${esc(tips.join(" · "))}</p>
      </details>`}`;
    if (v.speedTest || v.regionSpeed) {
      const input = $("pr-param-network_mib");
      const presets = $("pr-network-presets").querySelectorAll("button");
      const mark = () => presets.forEach(b => b.setAttribute("aria-pressed",String(+b.dataset.mib === input.valueAsNumber)));
      for (const b of presets) b.onclick = () => {
        input.value = b.dataset.mib;
        mark();
        el.onchange();
      };
      input.oninput = () => { mark(); if (v.regionSpeed) el.onchange(); };
      mark();
    }
    for (const [key,order] of v.order) {
      const group = $("pr-param-" + key);
      const options = parameters[key].choices;
      const pool = v.regionSpeed && key==="targets" && options.some(regionSpeedPoolTarget);
      const choices = pool ? options.filter(k=>!regionSpeedPoolTarget(k)) : options;
      const update = () => {
        group.querySelector("small").textContent = order.size + "/" + choices.length;
        if (pool) {
          const community = [...order].some(regionSpeedPoolTarget);
          group.querySelector("small").textContent = community ? "社区 "+order.size+"/"+regionSpeedCommunitySites.length : order.size+"/"+choices.length;
          $("pr-community-all").textContent = community && order.size===regionSpeedCommunitySites.length ? "清空社区地区" : "全选社区地区";
          $("pr-cap-label").textContent = community ? "每区负载上限（MiB）" : speedFields.network_mib;
          group.querySelector("button").textContent = order.size===choices.length ? "清空选择" : "全选常规地点";
          const direction = $("pr-param-direction"), ip = $("pr-param-ip");
          if (community) {
            direction.querySelector('[value="download"]').checked = true;
            ip.querySelector('[value="4"]').checked = true;
          }
          for (const input of [...direction.querySelectorAll('input:not([value="download"])'),...ip.querySelectorAll('input:not([value="4"])')]) {
            input.disabled = community;
            input.closest("label").hidden = community;
          }
          return;
        }
        if (v.mailcheck) return;
        if (v.netdiag) {
          const remote = [];
          if (order.has("bgp")) remote.push("ipify、RIPEstat");
          if (order.has("nat")) remote.push("Cloudflare、Google");
          const ip = $("pr-netdiag-ip"),notice = $("pr-netdiag-notice");
          ip.hidden = ip.disabled = !remote.length;
          if (ip.hidden) ip.querySelector('[value="both"]').checked = true;
          notice.classList.toggle("nd-remote",!!remote.length);
          notice.textContent = remote.length ?
            remote.join("、")+" 可见节点出口 IP。报告不含 IP 地址或端口，仅供私下查看和导出。" :
            order.size ? "本次只读本机设置，不向外部服务发起请求。" : "请至少选择一个检查项目。";
          return;
        }
        const regions = v.trinet && key === "regions";
        group.querySelector("button").textContent = order.size === choices.length ? "清空选择" : "全选";
        if (regions) {
          group.querySelector("summary span").textContent = !order.size ? "选择省级地区" :
            order.size === choices.length ? "全国 31 个省级地区" :
            [...order].slice(0,3).map(code => trinetRegions[code]).join("、") + (order.size > 3 ? " 等 "+order.size+" 地" : "");
        }
        if (v.benchmark) {
          $("pr-param-seconds").disabled = !order.has("cpu") && !order.has("memory");
          if (v.deep) {
            const cpu = $("pr-param-cpu_threads"), memory = $("pr-param-memory_mode");
            cpu.hidden = cpu.disabled = !order.has("cpu");
            memory.hidden = memory.disabled = !order.has("memory");
            // Never silently restore a high-cost choice after deselection.
            if (cpu.disabled) cpu.querySelector("[value='1']").checked = true;
            if (memory.disabled) memory.querySelector("[value='copy']").checked = true;
            const threads = Number(cpu.querySelector(":checked").value);
            const deep = memory.querySelector(":checked").value === "deep";
            const stages = (cpu.disabled ? 0 : threads > 1 ? 2 : 1) + (memory.disabled ? 0 : deep ? 4 : 1);
            const hint = $("pr-compute-hint");
            hint.hidden = $("pr-param-seconds").parentElement.hidden = !stages;
            hint.textContent = (threads > 1 ? `先测单线程，再测 ${threads} 线程（含主线程）。需单独授权，沿用现有 CPU 配额。` : "") +
              (deep ? "内存使用 16 MiB 工作集，分别测拷贝、顺序读、顺序写和随机访问延迟。" : "") +
              `共 ${stages} 项，计时合计约 ${stages * Number($("pr-param-seconds").value)} 秒。`;
          }
          $("pr-param-disk_mib").disabled = !order.has("disk");
          if (v.speedTest) {
            $("pr-network-off").hidden = order.has("network");
            $("pr-network-only").hidden = order.has("network") && order.size === 1;
            $("pr-network").hidden = $("pr-param-ip").disabled = $("pr-param-network_mib").disabled = !order.has("network");
          }
          $("pr-cost-hint").hidden = !order.has("disk") && order.has("network");
          $("pr-cost-hint").textContent = order.has("disk")
            ? "可选 16–256 MiB，至少需预留两倍可用空间。"
            : "未选择磁盘读写，本次不会创建测评临时文件。";
          if (v.diskModes) {
            const mode = $("pr-param-disk_mode"), size = $("pr-param-disk_mib");
            $("pr-disk-only").hidden = order.has("disk") && order.size === 1;
            mode.hidden = mode.disabled = !order.has("disk");
            if (v.deep) size.parentElement.hidden = size.disabled;
            if (order.has("disk") && size.validity.valid) {
              const mib = size.valueAsNumber, selected = mode.querySelector(":checked").value;
              $("pr-cost-hint").textContent = `至少预留 ${mib * 2} MiB 空间，累计最多写入 ${writeLimit(mib,selected)} MiB。` +
                (selected === "sequential" ? "顺序读取可能命中缓存。" : "含文件初始化，4 KiB 随机读、写各最多 4096 次。");
            }
          }
        }
      };
      group.onchange = ({target}) => {
        if (pool && target.checked && regionSpeedPoolTarget(target.value) !== [...order].some(regionSpeedPoolTarget))
          return select([target.value]);
        if (target.checked) order.add(target.value);
        else order.delete(target.value);
        update();
      };
      const select = selected => {
        order.clear();
        for (const key of selected) order.add(key);
        for (const c of group.querySelectorAll("input")) c.checked = order.has(c.value);
        update();
        el.onchange();
      };
      if (!v.netdiag && !v.mailcheck) group.querySelector("button").onclick = () => select(order.size !== choices.length ? choices : []);
      if (pool) $("pr-community-all").onclick = () => {
        const remaining = regionSpeedCommunitySites.filter(k=>!order.has(k));
        select(remaining.length ? [...order].filter(regionSpeedPoolTarget).concat(remaining) : []);
      };
      if (v.speedTest) $("pr-network-only").onclick = () => select(["network"]);
      if (v.diskModes) {
        $("pr-disk-only").onclick = () => select(["disk"]);
        $("pr-param-disk_mode").onchange = $("pr-param-disk_mib").oninput = update;
      }
      if (v.deep) $("pr-param-cpu_threads").onchange = $("pr-param-memory_mode").onchange = $("pr-param-seconds").onchange = update;
      update();
    }
    if (v.tcpRoute) $("pr-param-max_hops").oninput = () => tcpRouteBudget(v);
    el.onchange = () => {
      // Disabling the fieldset can commit an already captured number input.
      // Validate the values themselves at review and again on acceptance.
      if (v.costReview && !v.pending) $("pr-cost-error").textContent = "";
      controls(v);
    };
  }

  function parametersFor(v) {
    const params = Object.create(null);
    for (const [key,spec] of Object.entries(v.plugin.parameters)) {
      const field = $("pr-param-" + key);
      if (spec.type === "enum_list") params[key] = [...v.order.get(key)];
      else if ((v.regionSpeed && spec.type === "enum") || (v.diskModes && Object.hasOwn(benchmarkModes,key))) {
        const selected = field.disabled ? spec.default : field.querySelector(":checked").value;
        params[key] = spec.type === "integer" ? Number(selected) : selected;
      } else if (spec.type === "integer") params[key] = field.disabled ? spec.default : Number(field.value);
      else if (v.protocol && key === "ip") params[key] = panel().querySelector("[name=pr-ip]:checked").value;
      else params[key] = field.disabled ? spec.default : field.value;
    }
    return params;
  }

  function sync() {
    const v = view;
    if (v?.checkup) return v.checkup.sync();
    if (!v?.plugin) return;
    const node = state.servers.get(v.id);
    if (!node) {
      returnToServers();
      return;
    }
    if (v.runId !== null) return;
    const nodes = [...state.servers.values()];
    const counts = new Map();
    for (const s of nodes) counts.set(s.name,(counts.get(s.name) || 0) + 1);
    // Put the distinguishing ID first so long identical names never hide it.
    const name = s => counts.get(s.name) > 1 ? s.id + " · " + s.name : s.name;
    const options = nodes.map(s => {
      const flag = countryFlag(s.net?.country);
      const text = [flag,name(s)].filter(Boolean).join(" ") + (s.online ? "" : " · 离线");
      return `<option value="${esc(s.id)}" ${s.id === v.id ? "selected" : ""}>${esc(text)}</option>`;
    }).join("");
    if (v.options !== options) {
      v.options = options;
      const select = $("pr-server");
      select.innerHTML = options;
      select.className = counts.get(node.name) > 1 ? "pr-identified" : "";
      if (select.title !== name(node)) {
        select.title = name(node);
        if (state.view === "runner") setWorkspaceTrail("服务器",select.title + " · 插件",returnToServers);
      }
    }
    v.info = pluginInfo(node,v.plugin);
    $("pr-automation").hidden = v.noAutomation || v.info.unsupported || v.info.mismatch || !v.info.entry;
    const signature = JSON.stringify([node.online,node.name,v.info,node.hello?.capabilities]);
    if (v.signature === signature) return;
    if (v.batch) stopCommunity(v,false,"服务器或插件状态已变化");
    v.cancelReview?.();
    if (v.signature) {
      v.closeAutomation?.();
      $("pr-automation").classList?.remove("pr-configured");
      $("pr-automation").title = "";
    }
    v.signature = signature;
    controls(v);
    if (v.info.unsupported) {
      $("pr-status").textContent = "";
      renderReport(v);
    } else if (!v.pending) request(v,"latest");
    else v.resync = true;
  }

  function notReady(v, node) {
    const info = v.info;
    const title = pluginName(v.plugin);
    let message, extra = "", symbol = "package-open";
    if (info.unsupported) {
      $("pr-not-ready").innerHTML = empty("package-open","当前版本暂未适配此插件","请在插件商店查看适配状态。",storeButton());
      $("pr-store").onclick = () => openPluginStore(v.id,v.pluginId);
      return;
    }
    if (!node.online) {
      symbol = "unplug";
      message = "服务器已离线";
    } else if (info.waiting) {
      symbol = "loader-circle";
      message = "等待节点上报清单";
    } else if (info.needsUpgrade || info.mismatch || info.badArch) {
      message = info.label;
      extra = storeButton();
    } else if (info.current && !info.entry.enabled) {
      symbol = "circle-pause";
      message = title + " 已停用";
      extra = info.managed ? `<button type="button" id="pr-enable" class="pr-action">${icon("power")}启动插件</button>`
        : v.generic ? storeButton() : '<button type="button" id="pr-auth" class="pr-action">查看授权说明</button>';
    } else {
      message = info.entry ? info.display : "尚未安装 " + title;
      extra = storeButton();
    }
    const hint = !node.online ? "重新连接后即可继续检测。" : info.waiting ? "清单到达后将自动刷新。" :
      info.needsUpgrade && v.costReview ? benchmarkUpgradeHint(v.plugin) :
      info.needsUpgrade && v.generic ? `请升级至 Agent v${v.plugin.metadata.min_agent_version} 或更高版本并确认支持通用插件。` :
      info.mismatch ? "节点与商店的插件描述摘要未通过核对，已暂停管理和运行。" :
      symbol === "circle-pause" ? info.managed ? pluginPermissionText(v.plugin) + " · 启动后仍需手动发起检测。" : "此服务器尚未授权插件管理。" :
      "请在插件商店检查版本及安装状态。";
    $("pr-not-ready").innerHTML = empty(symbol,message,hint,extra);
    if ($("pr-store")) $("pr-store").onclick = () => openPluginStore(v.id,v.pluginId,info.current && !info.managed);
    if ($("pr-auth")) $("pr-auth").onclick = e => showPluginMenu(e.currentTarget,v.id,v.pluginId);
    if ($("pr-enable")) {
      $("pr-enable").disabled = !!pluginChange(v.id,v.pluginId)?.pending;
      $("pr-enable").onclick = () => changePlugin(v.id,v.pluginId,"enable");
    }
  }

  // Multi-selection exists only in the panel. Each signed request still
  // passes regionSpeedPlan with exactly one community target.
  function supportsCommunityDownload(v) {
    return v.regionSpeed && v.plugin.version==="0.2.0" && v.plugin.limits.community_min_interval_sec===0;
  }
  function communityDownload(v,params) {
    return supportsCommunityDownload(v) && !!params && !!regionSpeedPlan(params)?.size && regionSpeedPoolTarget(params.targets[0]);
  }

  function communityPlan(params) {
    const {targets,ip,network_mib} = params;
    if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length || ip!=="4" ||
        !targets.every(t=>regionSpeedCommunitySites.includes(t))) return;
    const perSite = regionSpeedPlan({...params,targets:[targets[0]]});
    if (perSite) return {...perSite,total:targets.length*network_mib};
  }

  function showRegionSpeedPlan(params) {
    const community = params.targets.some(regionSpeedPoolTarget);
    const plan = community ? communityPlan(params) : regionSpeedPlan(params);
    const hint = $("pr-cost-hint");
    hint.classList.toggle("rs-error",!plan?.size);
    hint.textContent = !params.targets.length ? "至少选择一个测速地点。" :
      !plan ? (community ? "每区" : "合计")+"负载上限须为 10 至 100 MiB 的整数。" :
      community ? `${params.targets.length} 个地区 × 每区 ${plan.size} MiB，合计最多 ${plan.total} MiB。按勾选顺序测速，每区分配成功扣 1 次。同一出口 IP 每天共享 10 次、500 MiB。` :
      !plan.size ? `当前选择共 ${plan.count} 项，合计上限至少需要 ${plan.count} MiB。请提高上限或减少地点、方向。` :
      `${params.targets.length} 个地点 × ${plan.directions.length} 个方向，每项 ${plan.size} MiB、${plan.samples} 个样本。合计最多传输 ${plan.total} MiB。`;
    return !!plan?.size;
  }

  function tcpRouteBudget(v) {
    const targets = v.order.get("carriers").size;
    const rounds = Number($("pr-param-rounds").value);
    const hops = $("pr-param-max_hops");
    $("pr-tcp-budget").textContent = !targets ? "请至少选择一家运营商。" :
      !hops.validity.valid ? "最大跳数应为 1 至 25 的整数。" :
      `${targets} 个目标 × ${rounds} 轮 × ${hops.valueAsNumber} 跳，最多 ${targets*rounds*hops.valueAsNumber} 次 TCP 连接尝试。仅连接固定的 80 端口。`;
  }

  function controls(v) {
    const node = state.servers.get(v.id);
    if (!node || !v.info) return;
    if (pluginMenu?.id === v.id) syncMenuActions(pluginMenu.el,v.id,pluginMenu.pid);
    const task = pluginChange(v.id,v.pluginId);
    const changing = task?.pending;
    const ready = v.info.ready && !v.info.unsupported;
    const enabled = ready || !!v.active;
    v.ssh?.sync(ready,changing || v.active || v.pending);
    const busy = changing || v.active || v.pending || v.ssh?.busy;
    const version = v.info.entry?.version;
    $("pr-version").textContent = version ? "v" + version : "";
    const badge = $("pr-state");
    badge.textContent = changing ? "正在" + mediaVerbs[task.action] : !node.online ? "离线" :
      v.active ? "检测中" : ready ? "已启用" : v.info.entry ? v.info.display.replace("已安装 · ","") : v.info.label;
    const tone = changing ? "info" : !node.online ? "danger" : v.active ? "info" : pluginStateTone(v.info);
    badge.dataset.pill = tone;
    $("pr-form").hidden = !enabled;
    $("pr-not-ready").hidden = enabled;
    if (!enabled) notReady(v,node);
    $("pr-fields").disabled = $("pr-reset").disabled = !!busy;
    $("pr-reload").disabled = !!(changing || (v.pending && !v.batch?.wake) || v.info.unsupported);
    $("pr-export").hidden = !v.result;
    $("pr-stop").hidden = !v.active;
    $("pr-stop").disabled = !!(v.pending && (!v.batch || v.batch.cancel));
    $("pr-run").hidden = !!v.active;
    const missing = [...v.order.values()].some(list => !list.size);
    const params = v.regionSpeed && parametersFor(v);
    const invalidBudget = v.regionSpeed && !showRegionSpeedPlan(params);
    const community = supportsCommunityDownload(v) && !!communityPlan(params);
    $("pr-run").disabled = !!(missing || invalidBudget || busy || !ready || (v.cooldown && !community));
    if (v.tcpRoute) tcpRouteBudget(v);
    if (v.trinet) {
      const targets = v.order.get("regions").size * v.order.get("carriers").size;
      const attempts = targets * Number($("pr-param-samples").value);
      $("pr-trinet-budget").textContent = targets + " 个目标，最多 " + attempts +
        " 次 TCP 建连。同一节点两次实测至少间隔 5 分钟，切换参数也适用。";
    }
    const count = v.order.get("services")?.size;
    const dual = panel().querySelector("[name=pr-ip]:checked")?.value === "both";
    if (v.mailcheck) {
      $("pr-mailcheck-notice").textContent = missing ? "请至少选择一个检查项目。" :
        mailcheckExposure(v.order.get("checks"),dual) + "报告仅供私下查看和导出。";
    }
    const summary = v.media ? `${count} 个服务 · ${count * (dual ? 2 : 1)} 项检测 · ` : "";
    $("pr-hint").textContent = missing ? "每组至少选择一项" :
      v.batch ? "离开本页或切换服务器将停止后续测速。已提交的任务会继续运行。" :
      v.active ? "检测将在后台继续，可以离开此页。" :
      community ? (params.targets.length>1 ? "整组一次确认" : "每次单独确认")+" · 无固定间隔 · 受并发名额和剩余额度限制" :
      v.cooldown && supportsCommunityDownload(v) ? `常规测速下次可测时间 ${v.nextStart} · 现在可选「社区测速」测下载` :
      v.cooldown ? `下次可测时间 ${v.nextStart} · 仍需单独确认` :
      v.costReview ? `每次单独确认 · 至少间隔 ${v.plugin.limits.min_interval_sec / 60} 分钟` :
      summary + (!$("pr-refresh") ? "不使用缓存" : $("pr-refresh").checked ? "跳过缓存" : "优先使用缓存");
  }

  function runFailure(v,error,params) {
    if (communityDownload(v,params)) {
      if (error.message==="node_busy") return "当前地区已满，可换地区。";
      if (error.message==="quota_exceeded") return "社区测速剩余额度不足。";
      if (error.message==="busy") return "这台服务器已有任务在运行。";
      if (error.message==="rate_limited") return "本次社区测速受限，请检查可用额度。";
    }
    if (v.mailcheck && error.message === "policy_denied")
      return "节点策略拒绝检测。请核对 Agent 是否支持此版本的邮件可用性插件。";
    if (v.netdiag && error.message === "policy_denied")
      return "节点策略拒绝诊断。请核对 Agent 是否支持该版本的网络环境诊断。";
    if (v.regionSpeed && error.message === "benchmark_unsupported") return benchmarkUpgradeHint(v.plugin);
    if (v.regionSpeed && error.message === "policy_denied")
      return "节点策略拒绝测速。请核对 Agent 是否支持分地区测速和本次插件版本。";
    if (v.tcpRoute && error.message === "policy_denied")
      return "节点策略拒绝 TCP 回程代测。请核对插件描述摘要是否已通过 Agent 审核，以及本机授权是否有效。";
    return mediaFailure(error);
  }

  function stopCommunity(v,cancel=false,reason="已手动停止") {
    const batch = v.batch;
    batch.stopped = true;
    batch.stopReason ??= cancel ? "已取消测速" : reason;
    batch.cancel ||= cancel;
    v.cancelReview?.();
    batch.wake?.();
    if (batch.approved) renderCommunity(v,batch);
  }

  function renderCommunity(v,batch) {
    const panel = $("pr-community-batch");
    const {rows,selection,stopped} = batch;
    const done = rows.filter(r=>r.run);
    const success = done.filter(r=>r.run.report.results[0].status==="ok").length;
    const partial = done.filter(r=>r.run.report.results[0].status==="partial").length;
    const failed = done.length-success-partial;
    const skipped = stopped ? rows.filter(r=>!r.submitted).length : 0;
    const counts = [`成功 ${success}/${rows.length}`,partial && "部分完成 "+partial,
      failed && "未测得 "+failed,batch.interrupted,skipped && "未运行 "+skipped].filter(Boolean).join(" · ");
    const skippedText = "未运行 · "+(batch.stopReason || "本组已停止");
    const pending = rows.some(r=>!r.text);
    panel.hidden = false;
    panel.innerHTML = `<div class="pr-row">
        <strong role="status">社区测速 · ${counts}</strong>
        ${!stopped && (pending || v.cancelReview) ? '<button type="button" id="pr-community-stop">停止后续测速</button>' : ""}
      </div>
      <p>每区 ${selection.network_mib} MiB · 合计上限 ${selection.network_mib*rows.length} MiB</p>
      ${rows.map(({target,text,run},i)=>`<div class="rs-batch-row" data-target="${target}">
        <b>${regionSpeedSites[target][0]}</b><span>${esc(text || (stopped ? skippedText : "待测速"))}</span>
        ${run?.report ? `<button type="button" data-row="${i}" aria-label="查看${regionSpeedSites[target][0]}报告">查看报告</button>` : ""}
      </div>`).join("")}`;
    const stop = $("pr-community-stop");
    if (stop) stop.onclick = () => stopCommunity(v);
    for (const link of panel.querySelectorAll("[data-row]")) link.onclick = () => {
      if (v!==view || !state.loggedIn) return;
      v.result = rows[link.dataset.row].run;
      v.historical = true;
      renderReport(v);
    };
  }

  // Never advance from a "latest" response. A different browser may have
  // started another test, so check the exact run and its signed report.
  function validateCommunityRun(v,run,params,active) {
    const p = run?.params;
    if (!p || run.server_id!==v.id || run.plugin!==v.pluginId || run.version!==v.plugin.version ||
        run.schema_version!==v.plugin.schema_version || run.descriptor_sha256!==v.plugin.descriptor_sha256 ||
        typeof run.run_id!=="string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(run.run_id) ||
        (active ? run.run_id!==active : run.started!==true) ||
        Object.keys(p).length!==4 || !communityPlan(p) || p.targets.length!==1 ||
        p.targets[0]!==params.targets[0] || p.network_mib!==params.network_mib)
      throw Error("invalid_report");
    if (!run.finished_at) {
      if (!["running","pending"].includes(run.status) || run.report) throw Error("invalid_report");
      return;
    }
    if (!Number.isSafeInteger(run.finished_at) || run.finished_at<1) throw Error("invalid_report");
    if (run.status!=="succeeded") throw Error(run.code || "plugin_failed");
    const report = run.report;
    if (run.code || report?.plugin!==run.plugin || report.version!==run.version ||
        report.schema_version!==run.schema_version || Object.keys(report).length!==6 ||
        !Number.isSafeInteger(report.checked_at_ms) || report.checked_at_ms<0 ||
        !Number.isSafeInteger(report.duration_ms) || report.duration_ms<0) throw Error("invalid_report");
    pluginReportViews(v.plugin,run);
  }

  async function runCommunityBatch(v,selection) {
    clearTimeout(v.timer);
    v.sequence++;
    v.pending = true;
    const batch = v.batch = {selection,signature:v.signature,inventory:v.info.time,
      name:state.servers.get(v.id).name,ids:new Set(),rows:selection.targets.map(target=>({target}))};
    const current = () => v===view && state.loggedIn && v.batch===batch;
    const status = $("pr-status");
    $("pr-cost-error").textContent = "";
    controls(v);
    let row,params;
    try {
      for (row of batch.rows) {
        if (!current() || batch.stopped) break;
        params = {...selection,targets:[row.target]};
        row.text = "正在核对用量…";
        const review = reviewCost(v,params,null,batch);
        if (batch.approved) renderCommunity(v,batch);
        const confirmation_id = await review;
        if (!current() || !confirmation_id || batch.stopped) {
          row.text = "";
          batch.stopped = true;
          batch.stopReason ??= "本次确认已失效";
          break;
        }
        if (!batch.approved) {
          batch.approved = true;
          if (!v.result) $("pr-output").replaceChildren();
          tab(true);
        }
        if (v.result && !v.historical) {
          v.historical = true;
          $("pr-origin").textContent = "历史结果";
        }
        batch.ids.add(confirmation_id);
        row.submitted = true;
        row.text = "正在提交…";
        renderCommunity(v,batch);
        status.replaceChildren();
        status.className = "";
        const body = JSON.stringify({plugin:v.pluginId,params,confirmation_id,confirm:true});
        let run = await api(v.path,{method:"POST",body,cache:"no-store",redirect:"error"});
        if (!current()) return;
        validateCommunityRun(v,run,params);
        if (batch.rows.some(r=>r.run?.run_id===run.run_id)) throw Error("invalid_report");
        if (!run.finished_at) {
          v.active = run.run_id;
          row.text = "正在测速…";
          renderCommunity(v,batch);
          status.className = "pr-working";
          status.innerHTML = `<div>${icon("loader-circle")}${regionSpeedSites[row.target][0]}测速中，请保留此页
            <button type="button" id="pr-mobile-stop">取消检测</button></div><div class="pr-progress"></div>`;
          $("pr-mobile-stop").onclick = () => stopCommunity(v,true);
        }
        while (!run.finished_at) {
          if (!batch.cancel) await new Promise(resolve=>{
            const timer = setTimeout(resolve,1800);
            batch.wake = () => { clearTimeout(timer); resolve(); };
            controls(v);
          });
          batch.wake = null;
          if (!current()) return;
          controls(v);
          const url = v.path+"/"+encodeURIComponent(v.active);
          const cancelling = batch.cancel;
          run = cancelling ? await api(url+"/cancel"+v.query,{method:"POST",body:"{}"}) :
            await api(url+v.query,{cache:"no-store",redirect:"error"});
          if (!current()) return;
          validateCommunityRun(v,run,params,v.active);
          if (cancelling && !run.finished_at) throw Error("invalid_report");
        }
        v.active = null;
        status.className = "";
        status.replaceChildren();
        const result = run.report.results[0];
        row.run = run;
        row.text = (result.mbps===null ? "" : result.mbps+" Mbps · ") +
          (result.status==="ok" ? "完成" : (result.status==="partial" ? "部分完成 · " : "") +
            (regionSpeedPoolIssues[result.reason] || regionSpeedIssues[result.reason]));
        v.result = run;
        v.historical = false;
        renderReport(v);
        // A regional outage must not skip other approved regions. Never
        // retry a failed request or proceed past a shared budget denial.
        if (["quota_exceeded","pilot_denied","lease_invalid"].includes(result.reason)) {
          batch.stopped = true;
          batch.stopReason ??= regionSpeedSites[row.target][0]+(result.reason==="quota_exceeded"
            ? "申请时额度不足" : "未通过授权校验");
        }
        renderCommunity(v,batch);
      }
    } catch (error) {
      if (!current()) return;
      const message = error instanceof TypeError ? "连接中断，请刷新报告确认任务状态。" : runFailure(v,error,params);
      if (batch.approved) {
        const cancelled = error.message==="cancelled";
        if (row.submitted) {
          row.text = cancelled ? "已取消" : message;
          batch.interrupted = cancelled ? "已取消 1" : "中断 1";
        } else row.text = batch.stopped ? "" : "未运行 · "+message;
        batch.stopped = true;
        batch.stopReason ??= regionSpeedSites[row.target][0]+"的任务中断";
        status.className = "";
        status.replaceChildren();
      } else $("pr-cost-error").textContent = message;
    } finally {
      batch.ids.clear();
      if (v===view) {
        if (batch.approved) renderCommunity(v,batch);
        v.pending = false;
        v.active = v.batch = null;
        controls(v);
        if (v.resync) {
          v.resync = false;
          request(v,"latest");
        }
      }
    }
  }

  // Never retry submissions. Late reads after a cancel or server switch
  // cannot replace the selected server's report or cancel its current run.
  async function request(v, action) {
    if (view===v && v.batch) {
      if (action==="cancel" && v.active) stopCommunity(v,true);
      if (action==="latest") v.batch.wake?.();
      return;
    }
    if (v !== view || v.info.unsupported || v.pending || (action === "cancel" && !v.active)) return;
    let body, params;
    if (action === "run") {
      if (v.active || $("pr-run").disabled || !pluginInfo(state.servers.get(v.id),v.plugin).ready) return;
      params = parametersFor(v);
      body = JSON.stringify({plugin:v.pluginId, params, refresh:!!$("pr-refresh")?.checked});
      if (new TextEncoder().encode(body).length > 4096) {
        toast("参数过长，请减少检测项");
        return;
      }
      if (pluginAccess(v.plugin).highCost && !v.costReview) return;
      if (v.regionSpeed && !showRegionSpeedPlan(params)) return;
      if (v.regionSpeed && params.targets.some(regionSpeedPoolTarget)) {
        if (!supportsCommunityDownload(v)) return;
        if (params.targets.length>1) return runCommunityBatch(v,params);
      }
    }
    clearTimeout(v.timer);
    v.pending = action !== "poll";
    const seq = ++v.sequence;
    const current = () => view === v && v.sequence === seq;
    controls(v);
    if (action === "latest" || action === "cancel") {
      $("pr-status").className = "pr-loading";
      $("pr-status").textContent = action === "cancel" ? "正在取消…" : "正在读取报告…";
    }
    let delay = 1800;
    try {
      let run, prev, ordinaryStart;
      if (action === "run") {
        if (v.costReview) {
          $("pr-cost-error").textContent = "";
          $("pr-hint").textContent = v.regionSpeed ? "正在核对本次测速用量…" : "正在核对本次测评用量…";
          let confirmation_id;
          try { confirmation_id = await reviewCost(v,params); }
          catch (e) {
            if (current()) $("pr-cost-error").textContent = e.message === "rate_limited" && !communityDownload(v,params)
              ? `每次${v.regionSpeed ? "测速" : "测评"}至少间隔 ${v.plugin.limits.min_interval_sec / 60} 分钟，请稍后再试。` : runFailure(v,e,params);
            return;
          }
          if (!current() || !confirmation_id) return;
          body = JSON.stringify({plugin:v.pluginId,params,confirmation_id,confirm:true,
            ...(params.cpu_threads > 1 && {multithread_confirmed:true})});
        }
        $("pr-issues").checked = false;
        tab(true);
        $("pr-status").className = "pr-loading";
        $("pr-status").textContent = "正在提交任务…";
        run = await api(v.path,{method:"POST",body,cache:"no-store",redirect:"error"});
      } else {
        if (action === "cancel") {
          await api(v.path + "/" + encodeURIComponent(v.active) + "/cancel" + v.query,{method:"POST",body:"{}"});
          if (!current()) return;
        }
        ({ latest:run, previous:prev, ordinary_last_start:ordinaryStart } = await api(v.path + v.query));
      }
      if (!current()) return;
      for (const record of [run,prev]) {
        if (record && (record.plugin !== v.pluginId || record.server_id !== v.id ||
            (record.report && record.report.plugin !== v.pluginId))) throw new Error("invalid_report");
      }
      const lastActive = v.active;
      if (action==="run" && v.regionSpeed) {
        const batch = $("pr-community-batch");
        if (batch) {
          batch.hidden = true;
          batch.replaceChildren();
        }
      }
      v.active = run && !run.finished_at ? run.run_id : null;
      if (v.costReview) {
        clearTimeout(v.cooldown);
        v.cooldown = null;
        let start = run?.finished_at ? run.created_at : 0;
        if (v.regionSpeed && v.plugin.version==="0.2.0") {
          // A community run must neither reset nor extend the ordinary timer.
          // GET includes ordinary history even when the latest test was community.
          if (Number.isSafeInteger(ordinaryStart)) v.ordinaryStart = ordinaryStart;
          else if (Number.isSafeInteger(start) && start>0 && !communityDownload(v,run.params ?? params))
            v.ordinaryStart = start;
          start = v.ordinaryStart;
        }
        if (Number.isSafeInteger(start) && start>0) {
          // The Hub enforces the interval. One local timer only unlocks the
          // review button; it cannot start a run or reuse a confirmation.
          const interval = v.plugin.limits.min_interval_sec * 1000;
          const next = start + interval;
          const delay = next - Date.now();
          if (delay > 0 && delay <= interval) {
            v.nextStart = new Date(next).toLocaleTimeString("zh-CN",{hour12:false});
            v.cooldown = setTimeout(() => {
              v.cooldown = null;
              if (view === v) controls(v);
            },delay);
          }
        }
      }
      const status = $("pr-status");
      status.className = v.active ? "pr-working" : run?.code ? "pr-message" : "";
      if (v.active) {
        const text = (run.trigger === "scheduled" ? "定时任务 · " : "") + (run.status === "running" ? "节点正在检测，可以切换页面…" : "等待节点响应…");
        status.innerHTML = `<div>${icon("loader-circle")}${text}
          <button type="button" id="pr-mobile-stop">取消检测</button></div><div class="pr-progress"></div>`;
        $("pr-mobile-stop").onclick = () => request(v,"cancel");
        if (!lastActive && action === "latest") tab(true);
      } else {
        status.textContent = run?.code ? runFailure(v,new Error(run.code),run.params) : "";
      }
      const result = run?.report ? run : prev?.report ? prev : action === "run" && v.active ? v.result : null;
      if (action !== "poll" || !v.active || result?.run_id !== v.result?.run_id) {
        v.result = result;
        v.historical = !!result && !run?.report;
        renderReport(v);
      }
    } catch (e) {
      if (!current()) return;
      delay = 5000;
      $("pr-status").className = "pr-message";
      $("pr-status").textContent = e instanceof TypeError ? "连接中断，请刷新报告确认任务状态。" : runFailure(v,e,params);
    } finally {
      if (current()) {
        v.pending = false;
        controls(v);
        if (v.resync) {
          v.resync = false;
          request(v,"latest");
        } else if (v.active) v.timer = setTimeout(() => request(v,"poll"),delay);
      }
    }
  }

  function regionSpeedBudget(v,params,budget,selection=params) {
    const plan = regionSpeedPlan(params);
    const {targets,direction,network_mib:mib,ip} = params;
    const community = targets.some(regionSpeedPoolTarget);
    if (!plan?.size || targets.some(t=>!v.plugin.parameters.targets.choices.includes(t)) ||
        budget?.cpu_threads !== 1 || budget.temporary_bytes !== 0 ||
        budget.network_bytes !== mib*1024**2 || budget.network_bytes > v.plugin.cost.network_bytes ||
        Object.keys(budget).length !== 3) throw Error("confirmation_invalid");
    const places = selection.targets;
    if (community && (!communityPlan(selection) || !places.includes(targets[0]) || selection.network_mib!==mib))
      throw Error("confirmation_invalid");
    const groups = regionSpeedGroups.map(([name,keys])=>{
      const chosen = community ? places.filter(t=>keys.includes(t)) : keys.filter(t=>targets.includes(t));
      if (!chosen.length) return "";
      return `<dt>${icon("globe")}${name}</dt><dd>${chosen.map(t=>regionSpeedSites[t][0]).join(community ? " → " : "、")}</dd>`;
    }).join("");
    const details = `${groups}
      <dt>${icon("network")}方向与协议</dt><dd>${regionSpeedDirections[direction]} · ${community ? "IPv4" : benchmarkIP[ip]}（以节点为准）</dd>
      <dt>${icon("gauge")}合计上限</dt><dd><b>${community ? places.length*mib : mib} MiB</b>
        <small>${community ? `${places.length} 个地区 × 每区 ${mib} MiB，最多扣减 ${places.length} 次额度。按上述顺序逐区测速，离开本页将停止后续测速。` :
          `${targets.length} 个地点 × ${plan.directions.length} 个方向，每项 ${plan.size} MiB、${plan.samples} 个样本。本次分配 ${plan.total} MiB，`}有效载荷以外的协议开销另计。</small></dd>
      ${community ? `<dt>${icon("gauge")}社区额度</dt><dd>同一出口 IP 每天共享 10 次、合计 500 MiB
        <small>UTC 零点重置。满载不扣次数，分配成功后按申请量扣减额度，失败不退还。</small></dd>` : ""}`;
    const risk = community ? "测速会占用带宽并消耗流量，调度服务和社区测速点均可见节点出口 IP。社区测速受并发名额和剩余额度限制，同一台服务器一次只能运行一个任务" :
      "测速会占用带宽并消耗流量，所选测速点可见节点出口 IP";
    return {name:"分地区测速",risk,details};
  }

  function hardwareBudget(v,params,budget) {
    const cpu = params.items.includes("cpu"), memory = params.items.includes("memory");
    const threads = params.cpu_threads ?? 1, multi = threads > 1, deep = params.memory_mode === "deep";
    const disk = params.items.includes("disk") ? params.disk_mib : 0;
    const written = writeLimit(disk,params.disk_mode);
    const network = params.items.includes("network") ? params.network_mib : 0;
    const risk = [
      multi ? `测评可能同时占用 ${threads} 个 CPU 核心` : cpu || memory ? "测评可能占满一个 CPU 核心" : "",
      disk ? (params.items.length === 1 ? "本次只测磁盘读写，会增加磁盘负载" : "增加磁盘负载") : "",
      network ? "网络测速会占用带宽并消耗流量" : "",
    ].filter(Boolean).join("，");
    if (!Number.isSafeInteger(threads) || threads < 1 || threads > v.plugin.cost.cpu_threads ||
        (multi && !cpu) || (deep && !memory) ||
        budget?.cpu_threads !== threads || budget.temporary_bytes !== disk * 1024 ** 2 ||
        (v.deep && (Object.keys(budget).length !== 4 || !["copy","deep"].includes(params.memory_mode))) ||
        (v.diskModes ? budget.disk_write_bytes !== written * 1024 ** 2 : budget.disk_write_bytes != null) ||
        ((v.speedTest || budget.network_bytes != null) && budget.network_bytes !== network * 1024 ** 2))
      throw Error("confirmation_invalid");
    const details = `
      ${cpu ? `<dt>${icon("cpu")}CPU</dt><dd>${multi ?
        `先测单线程，再测 <b>${threads} 线程</b>（含主线程），各 <b>${esc(params.seconds)} 秒</b>
        <small>沿用当前 CPU 配额，多线程结果不计入综合分。</small>` :
        `单核高负载，最长 <b>${esc(params.seconds)} 秒</b>`}</dd>` : ""}
      ${memory ? `<dt>${icon("activity")}内存</dt><dd>${deep ?
        `拷贝、顺序读、顺序写、随机访问延迟，共 <b>${params.seconds*4} 秒</b>
        <small>工作集 16 MiB，每项 ${esc(params.seconds)} 秒。仅拷贝计分。</small>` :
        `拷贝 16 MiB 缓冲区，最长 <b>${esc(params.seconds)} 秒</b>`}</dd>` : ""}
      <dt>${icon("hard-drive")}磁盘</dt>
      <dd>${disk && v.diskModes ? `${diskModes[params.disk_mode]} · 临时文件 <b>${esc(disk)} MiB</b>
        <br>累计最多写入 <b>${esc(written)} MiB</b>
        <small>${params.disk_mode === "random4k" ? `含 ${esc(disk)} MiB 文件初始化写入。` : `顺序写入并读回 ${esc(disk)} MiB。`}
        ${written > disk ? "4 KiB 随机读、写各最多 4096 次，额外写入不超过 16 MiB。" : ""}
        至少需 ${esc(disk * 2)} MiB 可用空间，结束后自动清理临时文件。</small>` : disk ? `写入 <b>${esc(disk)} MiB</b> 并读回 <b>${esc(disk)} MiB</b>
        <small>至少需 ${esc(disk * 2)} MiB 可用空间，结束后自动清理临时文件。</small>` : "本次不写盘"}</dd>
      <dt>${icon("globe")}网络</dt>
      <dd>${network ? `下载与上传合计最多 <b>${esc(network)} MiB</b>（${esc(benchmarkIP[params.ip])}）
        <small>下载和上传各 ${esc(network/2)} MiB，仅计算有效载荷。实际计费流量还包含协议开销。Cloudflare 自动就近，speed.cloudflare.com 可见节点出口 IP。</small>` : "本次不测速"}</dd>`;
    return {name:"硬件测评",risk,multi,threads,details};
  }

  // The Hub binds a one-use ID to this exact node, release and budget. Never
  // put it in the URL, the report or persistent state. A closed review cannot
  // resume a submission after navigation or an inventory change.
  async function reviewCost(v,params,checkupCurrent,batch) {
    const plugin = v.pluginId, endpoint = v.path;
    const post = (body,options) => api(endpoint,{method:"POST",cache:"no-store",redirect:"error",body:JSON.stringify(body),...options});
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(),15000);
    const inventory = v.info.time;
    const keys = Object.keys(v.plugin.parameters);
    const selection = batch?.selection ?? params;
    const sameParams = (p,expected) => p && Object.keys(p).length === keys.length &&
      keys.every(key => Object.hasOwn(p,key) && JSON.stringify(p[key]) === JSON.stringify(expected[key]));
    const limits = v.plugin.limits;
    let dialog, timer, confirmation_id, accepted = false;
    v.cancelReview = () => { controller.abort(); dialog?.close(); };
    try {
      const review = await post({plugin,params,confirmation:"prepare"},{signal:controller.signal});
      clearTimeout(timeout);
      if (typeof review?.confirmation_id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(review.confirmation_id))
        throw Error("confirmation_invalid");
      confirmation_id = review.confirmation_id;
      const expires = review.expires_at * 1000;
      if (review.plugin !== plugin || review.version !== v.plugin.version || review.server_id !== v.id ||
          review.descriptor_sha256 !== v.plugin.descriptor_sha256 || !sameParams(review.params,params) ||
          !Number.isSafeInteger(review.expires_at) || !Number.isSafeInteger(expires)) throw Error("confirmation_invalid");
      const {name,risk,multi,threads,details} = v.regionSpeed
        ? regionSpeedBudget(v,params,review.budget,selection) : hardwareBudget(v,params,review.budget);
      function verify() {
        const node = state.servers.get(v.id);
        if (Date.now() >= expires) throw Error("confirmation_expired");
        if ((!checkupCurrent && view !== v) || !state.loggedIn || controller.signal.aborted || !node ||
            node.name !== review.server_name || node.hello?.plugins_reported_at !== inventory ||
            !pluginInfo(node,v.plugin).ready || nodePlugin(node,plugin)?.descriptor_sha256 !== review.descriptor_sha256)
          throw Error("confirmation_invalid");
        // A checkup freezes the selected inputs before dispatch. Both entry
        // points still verify the server, inventory, signed release and budget.
        if (checkupCurrent ? !checkupCurrent() :
            $("pr-server").value !== v.id || !sameParams(parametersFor(v),selection) ||
            (batch && (batch.stopped || v.batch!==batch || batch.signature!==v.signature ||
              batch.inventory!==inventory || batch.name!==node.name || batch.ids.has(confirmation_id))) ||
            [...v.order.keys()].some(key => [...$("pr-param-"+key).querySelectorAll("input")].some(
              c => c.checked !== selection[key].includes(c.value))))
          throw Error("confirmation_invalid");
      }
      verify();
      // Consent applies to the exact ordered list. Later regions still need
      // a freshly verified, one-use approval bound to their individual cap.
      if (batch?.approved) {
        accepted = true;
        return confirmation_id;
      }
      dialog = document.createElement("dialog");
      dialog.id = "pr-benchmark";
      dialog.setAttribute("aria-labelledby","pr-benchmark-title");
      dialog.setAttribute("aria-describedby","pr-benchmark-node pr-benchmark-risk pr-benchmark-budget");
      dialog.innerHTML = `
        <header><h2 id="pr-benchmark-title">确认本次${name}</h2>
          <span class="np-access" data-pill="warning">高消耗</span></header>
        <div id="pr-benchmark-node" class="term-auth-node"><b>${esc(review.server_name)}</b><span>${esc(v.id)}</span></div>
        <p id="pr-benchmark-risk">${icon("triangle-alert",17)}<span>${risk}。建议在低峰期运行。</span></p>
        <dl id="pr-benchmark-budget">
          ${details}
          <dt>${icon("clock-3")}上限</dt><dd>${batch ? "每区最长" : "总时长"} ${esc(limits.timeout_sec)} 秒，内存 ${esc(limits.memory_mib)} MiB</dd>
        </dl>
        <p class="pr-benchmark-note">${name} v${esc(review.version)} · ${communityDownload(v,params)
          ? (batch ? "整组一次确认" : "每次单独确认")+" · 无固定间隔" : "至少间隔 "+esc(limits.min_interval_sec / 60)+" 分钟"} · 不缓存</p>
        ${multi ? `<label class="pr-thread-consent"><input type="checkbox" id="pr-thread-consent" autocomplete="off">
          <span>我单独授权本次使用 ${threads} 个 CPU 线程</span></label>` : ""}
        <footer><span id="pr-benchmark-time" role="timer"></span>
          <button type="button" class="btn" id="pr-benchmark-cancel" autofocus>取消</button>
          <button type="button" class="btn primary" id="pr-benchmark-run"${multi ? " disabled" : ""}>${batch ? "确认测速 "+selection.targets.length+" 个地区" : "仅运行这一次"}</button></footer>`;
      document.body.append(dialog);
      if (!checkupCurrent) $("pr-hint").textContent = "等待确认本次"+name+"…";
      const approve = $("pr-benchmark-run");
      const consent = $("pr-thread-consent");
      if (multi) consent.onchange = () => { approve.disabled = !consent.checked; };
      const tick = () => {
        const remaining = Math.ceil((expires-Date.now())/1000);
        if (remaining <= 0) dialog.close();
        else $("pr-benchmark-time").textContent = remaining + " 秒后失效";
      };
      await new Promise(resolve => {
        dialog.onclose = resolve;
        $("pr-benchmark-cancel").onclick = () => dialog.close();
        approve.onclick = () => { if (dialog.open) dialog.close("run"); };
        dialog.showModal();
        tick();
        timer = setInterval(tick,500);
      });
      verify();
      accepted = dialog.returnValue === "run" && (!multi || consent.checked);
      if (accepted) return confirmation_id;
    } finally {
      clearInterval(timer);
      clearTimeout(timeout);
      dialog?.remove();
      v.cancelReview = null;
      if (!accepted && confirmation_id && state.loggedIn)
        post({plugin,confirmation_id,confirm:false},{keepalive:true}).catch(() => {});
    }
  }

  // A privileged read has its own one-use approval, request ID and output.
  // Never send the response through v.result, the report cache or sharing.
  function sshSummary(v) {
    const box = $("pr-ssh");
    box.innerHTML = `
      <div class="pr-row"><strong id="pr-ssh-title">SSH 登录失败统计</strong>
        <span data-pill="warning" class="np-access">高级权限</span></div>
      <p id="pr-ssh-note"></p>
      <div id="pr-ssh-output" role="status"></div>
      <button type="button" id="pr-ssh-start" hidden aria-haspopup="dialog">${icon("shield-check")}验证并统计</button>
      <button type="button" id="pr-ssh-stop" hidden>取消统计</button>
      <button type="button" id="pr-ssh-store" hidden></button>`;
    const start = $("pr-ssh-start"), stop = $("pr-ssh-stop"), output = $("pr-ssh-output"), store = $("pr-ssh-store");
    const action = "ssh_summary";
    const allowed = () => {
      const node = state.servers.get(v.id);
      return view === v && state.loggedIn && node && sshCollectorState(node,pluginInfo(node,v.plugin)).ready;
    };
    const startLabel = start.innerHTML;
    let active, binding, cooldown;
    function clear() {
      active?.close();
      active = null;
      if (cooldown) {
        clearTimeout(cooldown);
        cooldown = null;
        start.innerHTML = startLabel;
      }
      output.replaceChildren();
    }
    function show(row) {
      const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1048576;
      if (row?.action !== action || !count(row.failed_password) || !count(row.failed_publickey) ||
          !count(row.bytes) || !row.bytes || typeof row.truncated !== "boolean") {
        output.textContent = mediaFailure(Error("invalid_report"));
        return;
      }
      output.innerHTML = `<div class="pr-ssh-counts">
        <span>密码失败<strong>${row.failed_password} 条</strong></span>
        <span>公钥失败<strong>${row.failed_publickey} 条</strong></span>
      </div><p>已读${row.truncated ? "文件末尾" : "当前文件"} ${row.bytes.toLocaleString("zh-CN")} 字节。结果仅在本页短暂显示，不可导出或分享。</p>`;
    }
    function finish(message,run) {
      const task = active;
      active = null;
      if (!allowed()) return clear();
      if (message) output.textContent = message;
      if (run) show(run.report);
      if (task.id) {
        const retry = new Date(task.retryAt).toLocaleTimeString("zh-CN",{hour12:false});
        start.textContent = retry + " 后可再次统计";
        cooldown = setTimeout(() => {
          clear();
          controls(v);
        },Math.max(0,task.retryAt-Date.now()));
      }
      controls(v);
      if (output.textContent && box.isConnected) box.scrollIntoView({block:"nearest"});
    }
    stop.onclick = () => active?.cancel();
    store.onclick = () => openPluginStore(v.id,v.pluginId);
    start.onclick = () => {
      if (start.disabled || active || !allowed()) return;
      clear();
      active = sshActionTask({nodeId:v.id,plugin:v.plugin,action,allowed,finish,progress() {
        output.textContent = "正在统计认证日志…";
        controls(v);
      }});
      active.start();
      controls(v);
    };
    return {
      clear,
      get busy() { return !!active; },
      sync(ready,busy) {
        const node = state.servers.get(v.id);
        const collector = sshCollectorState(node,v.info);
        const next = JSON.stringify([node.name,node.hello?.plugins_reported_at]);
        if (!collector.ready || binding !== next) clear();
        binding = next;
        box.hidden = !ready;
        store.hidden = !collector.action || !!active;
        store.disabled = !!busy || !!active;
        store.className = collector.ready ? "pr-ssh-manage" : "";
        store.textContent = collector.action === "ssh_summary_install" ? "前往商店安装采集器" : "在商店管理共享采集器";
        start.disabled = !collector.ready || !!busy || !!active || !!cooldown;
        start.hidden = !collector.ready || !!active?.id;
        stop.hidden = !active?.id;
        stop.disabled = !!active?.cancelling;
        $("pr-ssh-note").textContent = collector.ready
          ? "读取当前认证日志末尾最多 1 MiB，不限定时间。每次单独验证，间隔至少 60 秒。"
          : collector.hint;
      },
    };
  }

  function mediaReport(run) {
    const rows = run.report.results.map(r=>mediaLabels.interpret(r,run.report.version));
    const ips = run.params.ip === "both" ? [4,6] : [Number(run.params.ip)];
    const counts = Object.entries(statuses).map(([key,[name]]) =>
      ({key,name,count:rows.filter(r => r.status === key).length}));
    const cell = r => {
      const symbol = statuses[r.status][1];
      return `<span class="pr-result pr-${r.status}"><span class="pr-tag">${icon(symbol,15)}${r.label}</span>`+
        mediaLabels.summary(r,esc)+"</span>";
    };
    const lines = run.params.services.map(key => {
      const parts = ips.map(ip => rows.find(r => r.service === key && r.ip_version === ip) ||
        mediaLabels.interpret({service:key,ip_version:ip},run.report.version));
      if ($("pr-issues").checked && parts.every(r => r.status === "reachable")) return "";
      return `<details class="pr-result-row">
        <summary class="pr-line"><span class="pr-service">${pluginServiceLogo(key)}<span>${serviceLabel(key)}</span></span>
          ${parts.map(cell).join("")}${icon("chevron-down",14)}</summary>
        <div class="pr-evidence">${parts.map(r=>mediaLabels.details(r,esc)).join("")}</div></details>`;
    }).join("");
    return `<div class="pr-totals">
        <div class="pr-bar">${counts.filter(c => c.count).map(c => `<i class="pr-${c.key}" style="flex:${c.count}"></i>`).join("")}</div>
        <div class="pr-counts">${counts.map(c => `<span class="pr-${c.key}"><i></i>${c.name} <b>${c.count}</b></span>`).join("")}</div>
        <p class="pr-note">${icon("info")}${mediaLabels.note(run.report.version)}</p>
      </div>
      <div class="pr-results" style="--pr-ips:${ips.length}">
        <div class="pr-line pr-title"><span>服务</span>${ips.map(ip => `<span>IPv${ip}</span>`).join("")}</div>
        ${lines || empty("circle-check","没有异常项","本次检测的页面均可达。")}</div>`;
  }

  // Reports without a dedicated visualization stay in the admin view.
  // Use text only, including for nested values. Bound the table width and
  // cell count independently of the number of keys across result rows.
  function legacyReport(output, rows) {
    if (!rows.length) {
      output.insertAdjacentHTML("beforeend",empty("circle-check","检测完成","没有符合条件的记录。"));
      return;
    }
    const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
    if (keys.length && keys.length <= 8) {
      const columns = keys.map(key => esc(label(fieldLabels,key)));
      const cell = (row,key,i) => {
        const value = row[key];
        let text = value == null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value);
        if (key === "target") text = label(optionLabels.targets,text);
        if (key === "metric") text = label(optionLabels.metrics,text);
        if (key === "ip_version" && (value === 4 || value === 6)) text = "IPv" + value;
        return `<td data-field="${columns[i]}">${esc(text)}</td>`;
      };
      output.insertAdjacentHTML("beforeend",`<table class="pr-table">
        <thead><tr>${keys.map((key,i) => `<th scope="col" title="${esc(key)}">${columns[i]}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(row => `<tr>${keys.map((key,i) => cell(row,key,i)).join("")}</tr>`).join("")}</tbody></table>`);
    }
  }

  function rawReport(output, rows) {
    const details = document.createElement("details");
    details.open = !output.querySelector("table,.pr-routes,.pr-diagnostics,.pr-tcp-report,.iq-report,.pr-region-speed,.pr-netdiag,.pr-mailcheck");
    details.className = "pr-raw";
    details.innerHTML = `<summary>查看 JSON 结果${icon("chevron-down")}</summary><pre></pre>`;
    details.querySelector("pre").textContent = JSON.stringify(rows,null,2);
    output.append(details);
  }

  function renderReport(v) {
    const run = v.result;
    const output = $("pr-output");
    clearTimeout(v.expire);
    $("pr-export").hidden = !run;
    $("pr-issues").parentElement.hidden = !run || !v.media;
    if (!run) {
      output.innerHTML = v.active ? "" : empty("chart-no-axes-combined","暂无检测报告",
        !v.info.ready ? "这台服务器尚未生成该插件的报告。" : v.regionSpeed ?
          "选择地区和方向，核对流量上限并确认后开始测速。" : v.benchmark ?
          "选择测评项目，核对资源用量并确认后开始测评。" : "在「检测设置」中点击「开始检测」。");
      return;
    }
    const report = run.report;
    const remaining = run.expires_at - Date.now();
    const sameVersion = report.version === v.plugin.version && report.schema_version === v.plugin.schema_version;
    const sameDescriptor = v.media ? sameVersion :
      !v.generic || (run.descriptor_sha256 === v.plugin.descriptor_sha256 && sameVersion);
    const historical = v.historical || !run.fresh || remaining <= 0 || !v.info.ready || !sameDescriptor;
    const title = v.runId ? (run.trigger === "scheduled" ? "定时检测" : "手动检测") : v.costReview && !v.historical && sameDescriptor && v.info.ready ? (v.regionSpeed ? "最近测速" : "最近测评") :
      historical ? "历史结果" : run.cached ? "缓存结果" : run.trigger === "scheduled" ? "定时检测" : "最近检测";
    output.innerHTML = `<div class="pr-meta"><span><span id="pr-origin">${title}</span> · ${fmtDateTime(report.checked_at_ms)}</span>
      <span>耗时 ${(report.duration_ms/1000).toFixed(2)} s</span></div>`;
    if (!historical) v.expire = setTimeout(() => {
      if (v === view) $("pr-origin").textContent = "历史结果";
    },remaining);
    if (v.media) {
      output.insertAdjacentHTML("beforeend",mediaReport(run));
      return;
    }
    const previous = !sameDescriptor && previousDescriptor(run);
    if (previous && report.version === previous.version && report.schema_version === previous.schema_version) {
      output.insertAdjacentHTML("beforeend",pluginReportViews(previous,run));
    } else if (!sameDescriptor) {
      output.insertAdjacentHTML("beforeend",'<p class="pr-note">这份报告与当前插件描述不一致，仅显示历史原始数据。</p>');
    } else if (v.generic) {
      output.insertAdjacentHTML("beforeend",pluginReportViews(v.plugin,run));
    } else legacyReport(output,report.results);
    if (v.trinet) bindTrinetReport(output);
    if (v.tcpRoute) bindTcpRouteReport(output);
    // This shortcut opens settings only. The ordinary review still owns the
    // one-use budget and nothing is installed, enabled or run by navigation.
    if (v.pluginId === "featherprobe-load" && v.runId === null) {
      const link = $("pr-disk-benchmark");
      const target = "featherprobe-benchmark";
      const item = nodePlugin(state.servers.get(v.id),target);
      if (link && item && benchmarkPlugin(item)) {
        link.hidden = false;
        link.onclick = () => {
          if (view === v && state.loggedIn) openPluginRunner(v.id,target,false,null,"disk");
        };
      }
    }
    if (report.results.length) rawReport(output,report.results);
  }

  function download(v) {
    if (!v.result?.report) return;
    const blob = new Blob([JSON.stringify(v.result.report,null,2)],{type:"application/json"});
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = v.pluginId + "-" + v.result.report.checked_at_ms + ".json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href),1000);
  }

  return {
    open, close, sync,
    busy(id) { return !!(view && view.id === id && (view.active || view.pending || view.ssh?.busy || view.checkup?.busy())); },
    onChange(id) { if (view?.id === id && view.info) controls(view); },
  };
})();
