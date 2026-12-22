"use strict";

// Runner for a single (server, catalog entry) pair. The Hub owns the jobs.
// Closing the view invalidates its outstanding reads without cancelling a job.
const nodePlugins = (() => {
  const panel = () => $("plugin-runner-panel");
  const mediaID = "nodepulse-media";
  const { names, statuses, sources, reasons } = mediaLabels;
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

  function close() {
    view?.closeShares?.();
    clearTimeout(view?.timer);
    clearTimeout(view?.expire);
    view = null;
    panel().replaceChildren();
  }

  async function open(id, pluginId, switching = false) {
    close();
    const v = view = { id, pluginId, sequence:0, order:new Map(), media:pluginId === mediaID };
    panel().innerHTML = `
      <button type="button" id="pr-back">${icon("arrow-left",18)}${runnerReturnsToDrawer() ? "返回服务器详情" : "返回服务器"}</button>
      <div id="pr-content">正在读取节点插件…</div>`;
    $("pr-back").onclick = returnToServers;
    const content = $("pr-content");
    try {
      await pluginCatalog();
      if (v !== view) return;
      const plugin = nodePlugin(state.servers.get(id),pluginId);
      if (!plugin) {
        content.innerHTML = empty("package-open","插件未上架","请在商店查看当前可用插件。",storeButton());
        $("pr-store").onclick = () => openPluginStore(id);
        return;
      }
      v.plugin = plugin;
      v.generic = plugin.standard_version === "1.1";
      v.path = "/api/servers/" + encodeURIComponent(id) + "/plugin-runs";
      v.query = "?plugin=" + encodeURIComponent(pluginId);
      content.innerHTML = `
        <header class="pr-header${v.generic ? " pr-generic" : ""}">
          <button type="button" class="pr-avatar" aria-label="管理插件">${pluginLogo(plugin,50)}</button>
          <div class="pr-name">
            <div><h2>${esc(pluginName(plugin))}</h2><small id="pr-version"></small><span id="pr-state"></span></div>
            <p>${esc(plugin.metadata?.description || plugin.name)}</p>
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
              <button type="submit" id="pr-run" class="pr-action">${icon("play")}开始检测</button>
              <button type="button" id="pr-stop" class="pr-action" hidden>${icon("square")}取消检测</button>
              <p id="pr-hint"></p>
            </form>
          </section>
          <section class="pr-report">
            <div class="pr-row"><h3>检测报告</h3>
              <label class="pr-filter" hidden><input id="pr-issues" type="checkbox" role="switch">只看异常</label>
              <button type="button" id="pr-share" aria-label="分享报告" aria-haspopup="dialog">${icon("arrow-up-from-line")}分享</button>
              ${iconButton("pr-export","download","导出 JSON 报告")}
              ${iconButton("pr-reload","refresh-cw","查看最新报告")}
            </div>
            <div id="pr-status" role="status"></div>
            <div id="pr-output"></div>
            ${v.media ? `<p class="pr-note">${icon("info")}仅检测公开页面可达性，地区为页面提示，无法确认订阅或播放权限。</p>` : ""}
          </section>
        </div>`;
      panel().querySelector(".pr-avatar").onclick = $("pr-manage").onclick =
        e => showPluginMenu(e.currentTarget,id,pluginId);
      $("pr-server").onchange = e => openPluginRunner(e.target.value,pluginId);
      $("pr-settings-tab").onclick = () => tab(false);
      $("pr-report-tab").onclick = () => tab(true);
      $("pr-reset").onclick = () => { makeFields(v); controls(v); };
      $("pr-stop").onclick = () => request(v,"cancel");
      $("pr-reload").onclick = () => request(v,"latest");
      $("pr-issues").onchange = () => renderReport(v);
      $("pr-share").onclick = () => {
        if (view !== v) return;
        v.closeShares = reportSharing.close;
        reportSharing.open(v.id,plugin,v.result);
      };
      $("pr-export").onclick = () => download(v);
      $("pr-form").onsubmit = e => { e.preventDefault(); request(v,"run"); };
      makeFields(v);
      sync();
      if (switching) $("pr-server")?.focus({preventScroll:true});
    } catch {
      if (view !== v) return;
      v.plugin = null;
      content.innerHTML = empty("circle-alert","无法读取插件","请检查连接或刷新目录。",
        '<button type="button" id="pr-retry" class="pr-action">重试</button>');
      $("pr-retry").onclick = () => open(id,pluginId);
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

  // Build the same three parameter types for every v1 manifest. Media only
  // customizes labels, logos, grouping and the report visualization.
  function makeFields(v) {
    const {parameters, limits, cache_ttl_sec} = v.plugin;
    v.protocol = parameters.ip?.type === "enum" && parameters.ip.choices.every(ip => ["both","4","6"].includes(ip));
    const fields = [], advanced = [];
    v.order.clear();
    for (const [key, spec] of Object.entries(parameters)) {
      const coverage = v.generic && v.plugin.report.coverage;
      const dimension = coverage && coverage.parameter === key ? v.plugin.report.fields[coverage.field] : null;
      const routes = v.plugin.id === "nodepulse-backtrace" && key === "targets";
      const title = routes ? "回程目标" : v.plugin.id === "nodepulse-load" && key === "seconds" ? "采样间隔（秒）" : esc(dimension?.label || label(fieldLabels,key));
      const id = "pr-param-" + esc(key);
      const options = routes ? Object.fromEntries(Object.entries(returnDestinations).map(([id,[name]]) => [id,name])) :
        Object.hasOwn(optionLabels,key) ? optionLabels[key] : {};
      const dest = v.media && ["timeout","jobs"].includes(key) ? advanced : fields;
      const mediaIP = v.protocol && key === "ip";
      const services = v.media && key === "services";
      if (spec.type === "integer") {
        const control = spec.maximum - spec.minimum <= 15
          ? `<select id="${id}">${Array.from({length:spec.maximum-spec.minimum+1},(_,i) => {
            const n = i + spec.minimum;
            return `<option${n === spec.default ? " selected" : ""}>${n}</option>`;
          }).join("")}</select>`
          : `<input id="${id}" type="number" required step="1" min="${esc(spec.minimum)}" max="${esc(spec.maximum)}" value="${esc(spec.default)}">`;
        dest.push(`<label class="pr-scalar">${title}${control}</label>`);
      } else if (spec.type === "enum" && mediaIP) {
        dest.push(`<fieldset><legend>${title}</legend><div class="pr-proto">${spec.choices.map(ip =>
          `<label><input type="radio" name="pr-ip" value="${esc(ip)}" ${ip === spec.default ? "checked" : ""}>
            <span>${ip === "both" ? "双栈" : "IPv" + esc(ip)}</span></label>`).join("")}</div></fieldset>`);
      } else if (spec.type === "enum") {
        dest.push(`<label class="pr-scalar">${title}<select id="${id}">${spec.choices.map(option =>
          `<option value="${esc(option)}"${option === spec.default ? " selected" : ""}>${esc(label(options,option))}</option>`).join("")}</select></label>`);
      } else if (spec.type === "enum_list") {
        v.order.set(key,new Set(spec.default));
        dest.push(`<fieldset id="${id}" class="pr-list">
          <legend>${title} <small></small></legend>
          <button type="button" class="pr-all"></button>
          <div class="pr-choices${dimension && spec.choices.length === 3 && spec.choices.every(c => c.length <= 2) ? " pr-trio" : ""}">${spec.choices.map(value =>
            `<label title="${esc(routes ? returnDestinations[value].join(" · ") : services ? label(names,value) : value)}">
              ${services ? pluginServiceLogo(value) : ""}
              <span>${services ? serviceLabel(value) : esc(label(options,value))}${dimension?.unit ? " " + esc(pluginUnits[dimension.unit]) : ""}</span>
              <input type="checkbox" value="${esc(value)}" ${spec.default.includes(value) ? "checked" : ""}>
            </label>`).join("")}</div>
        </fieldset>`);
      } else throw new Error("unsupported_version");
    }
    const tips = [];
    if (cache_ttl_sec) tips.push("相同设置优先使用缓存，最多 " + cache_ttl_sec + " 秒");
    if (v.media) tips.push("含无法确认或网络异常的报告最多缓存 5 分钟");
    tips.push(`新检测间隔至少 ${limits.min_interval_sec} 秒`, `内存预算 ${limits.memory_mib} MiB`, `总超时上限 ${limits.timeout_sec} 秒`);
    const el = $("pr-fields");
    el.innerHTML = `${v.generic ? `<p class="pr-note">${icon("shield-check",15)}${esc(pluginPermissionText(v.plugin))} · ${esc(pluginAuthor(v.plugin))}</p>` : ""}
      ${fields.join("")}
      ${parameters.processes && v.plugin.id === "nodepulse-load" ?
        '<p class="pr-note">进程排行会将短名称、PID 和资源用量回传面板。选择「仅系统指标」可跳过进程采集。公开分享不包含排行。</p>' : ""}
      <details><summary>${icon("sliders-horizontal")}高级设置${icon("chevron-down")}</summary>
        <div class="pr-advanced">${advanced.join("")}
          ${cache_ttl_sec ? '<label><input type="checkbox" id="pr-refresh">跳过缓存，重新检测</label>' : ""}
        </div>
        <p>${esc(tips.join(" · "))}</p>
      </details>`;
    for (const [key,order] of v.order) {
      const group = $("pr-param-" + key);
      const choices = parameters[key].choices;
      const update = () => {
        group.querySelector("small").textContent = order.size + "/" + choices.length;
        group.querySelector("button").textContent = order.size === choices.length ? "清空选择" : "全选";
      };
      group.onchange = ({target}) => {
        if (target.checked) order.add(target.value);
        else order.delete(target.value);
        update();
      };
      group.querySelector("button").onclick = () => {
        const check = order.size !== choices.length;
        order.clear();
        for (const c of group.querySelectorAll("input")) {
          c.checked = check;
          if (check) order.add(c.value);
        }
        update();
        controls(v);
      };
      update();
    }
    el.onchange = () => controls(v);
  }

  function parametersFor(v) {
    const params = Object.create(null);
    for (const [key,spec] of Object.entries(v.plugin.parameters)) {
      const field = $("pr-param-" + key);
      if (spec.type === "enum_list") params[key] = [...v.order.get(key)];
      else if (spec.type === "integer") params[key] = Number(field.value);
      else if (v.protocol && key === "ip") params[key] = panel().querySelector("[name=pr-ip]:checked").value;
      else params[key] = field.value;
    }
    return params;
  }

  function sync() {
    const v = view;
    if (!v?.plugin) return;
    const node = state.servers.get(v.id);
    if (!node) {
      returnToServers();
      return;
    }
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
    const signature = JSON.stringify([node.online,v.info]);
    if (v.signature === signature) return;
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
      info.oldOrigin ? pluginOriginHint :
      info.needsUpgrade && v.generic ? `请升级至 Agent v${v.plugin.metadata.min_agent_version} 或更高版本并确认支持通用插件。` :
      info.mismatch ? "节点与商店的插件描述摘要未通过核对，已暂停管理和运行。" :
      symbol === "circle-pause" ? info.managed ? pluginPermissionText(v.plugin) + " · 启动后仍需手动发起检测。" : "此服务器尚未授权插件管理。" :
      "请在插件商店检查版本及安装状态。";
    $("pr-not-ready").innerHTML = empty(symbol,message,hint,extra);
    if ($("pr-store")) $("pr-store").onclick = () => openPluginStore(v.id,v.pluginId,info.oldOrigin || (info.current && !info.managed));
    if ($("pr-auth")) $("pr-auth").onclick = e => showPluginMenu(e.currentTarget,v.id,v.pluginId);
    if ($("pr-enable")) {
      $("pr-enable").disabled = !!pluginChange(v.id,v.pluginId)?.pending;
      $("pr-enable").onclick = () => changePlugin(v.id,v.pluginId,"enable");
    }
  }

  function controls(v) {
    const node = state.servers.get(v.id);
    if (!node || !v.info) return;
    if (pluginMenu?.id === v.id) syncMenuActions(pluginMenu.el,v.id,pluginMenu.pid);
    const task = pluginChange(v.id,v.pluginId);
    const changing = task?.pending;
    const ready = v.info.ready && !v.info.unsupported;
    const enabled = ready || !!v.active;
    const busy = changing || v.active || v.pending;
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
    $("pr-reload").disabled = !!(changing || v.pending || v.info.unsupported);
    $("pr-export").hidden = !v.result;
    $("pr-stop").hidden = !v.active;
    $("pr-stop").disabled = !!v.pending;
    $("pr-run").hidden = !!v.active;
    const missing = [...v.order.values()].some(list => !list.size);
    $("pr-run").disabled = !!(missing || busy || !ready);
    const count = v.order.get("services")?.size;
    const dual = panel().querySelector("[name=pr-ip]:checked")?.value === "both";
    const summary = v.media ? `${count} 个服务 · ${count * (dual ? 2 : 1)} 项检测 · ` : "";
    $("pr-hint").textContent = missing ? "每组至少选择一项" : v.active ? "检测将在后台继续，可以离开此页。" :
      summary + (!$("pr-refresh") ? "仅手动检测" : $("pr-refresh").checked ? "跳过缓存" : "优先使用缓存");
  }

  // Never retry submissions. Late reads after a cancel or server switch
  // cannot replace the selected server's report or cancel its current run.
  async function request(v, action) {
    if (v !== view || v.info.unsupported || v.pending || (action === "cancel" && !v.active)) return;
    let body;
    if (action === "run") {
      if ($("pr-run").disabled || !pluginInfo(state.servers.get(v.id),v.plugin).ready) return;
      body = JSON.stringify({plugin:v.pluginId, params:parametersFor(v), refresh:!!$("pr-refresh")?.checked});
      if (new TextEncoder().encode(body).length > 4096) {
        toast("参数过长，请减少检测项");
        return;
      }
      if (v.plugin.permissions.some(p => ["cpu.benchmark","network.bulk","disk.temporary"].includes(p)) &&
          !window.confirm(`确认在 ${state.servers.get(v.id).name} 上运行 ${pluginName(v.plugin)}？\n本次任务可能消耗较多资源，最长 ${v.plugin.limits.timeout_sec} 秒。`)) return;
      $("pr-issues").checked = false;
      tab(true);
    }
    clearTimeout(v.timer);
    v.pending = action !== "poll";
    const seq = ++v.sequence;
    const current = () => view === v && v.sequence === seq;
    controls(v);
    if (action !== "poll") {
      $("pr-status").className = "pr-loading";
      $("pr-status").textContent = action === "run" ? "正在提交任务…" : action === "cancel" ? "正在取消…" : "正在读取报告…";
    }
    let delay = 1800;
    try {
      let run, prev;
      if (action === "run") {
        run = await api(v.path,{method:"POST", body});
      } else {
        if (action === "cancel") {
          await api(v.path + "/" + encodeURIComponent(v.active) + "/cancel" + v.query,{method:"POST",body:"{}"});
          if (!current()) return;
        }
        ({ latest:run, previous:prev } = await api(v.path + v.query));
      }
      if (!current()) return;
      for (const record of [run,prev]) {
        if (record && (record.plugin !== v.pluginId || record.server_id !== v.id ||
            (record.report && record.report.plugin !== v.pluginId))) throw new Error("invalid_report");
      }
      const lastActive = v.active;
      v.active = run && !run.finished_at ? run.run_id : null;
      const status = $("pr-status");
      status.className = v.active ? "pr-working" : run?.code ? "pr-message" : "";
      if (v.active) {
        const text = run.status === "running" ? "节点正在检测，可以切换页面…" : "等待节点响应…";
        status.innerHTML = `<div>${icon("loader-circle")}${text}
          <button type="button" id="pr-mobile-stop">取消检测</button></div><div class="pr-progress"></div>`;
        $("pr-mobile-stop").onclick = () => request(v,"cancel");
        if (!lastActive && action === "latest") tab(true);
      } else {
        status.textContent = run?.code ? mediaFailure(new Error(run.code)) : "";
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
      $("pr-status").textContent = e instanceof TypeError ? "连接中断，请刷新报告确认任务状态。" : mediaFailure(e);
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

  function mediaReport(run) {
    const rows = run.report.results;
    const ips = run.params.ip === "both" ? [4,6] : [Number(run.params.ip)];
    const counts = Object.entries(statuses).map(([key,[name]]) =>
      ({key,name,count:rows.filter(r => r.status === key).length}));
    const cell = r => {
      const [name,symbol] = statuses[r.status];
      const place = r.region_hint ? `<b title="${esc(label(sources,r.region_source))}">${esc(r.region_hint)}</b>` : "";
      return `<span class="pr-result pr-${esc(r.status)}"><span class="pr-tag">${icon(symbol,15)}${name}</span>${place}<small>${esc(r.elapsed_ms)} ms</small></span>`;
    };
    const evidence = r => `<div><b>IPv${esc(r.ip_version)}</b>
      <span title="${esc(r.reason)}">${esc(label(reasons,r.reason))}${r.truncated ? " · 仅分析前缀" : ""}
        ${r.region_hint ? " · " + esc(r.region_hint) + "（" + esc(label(sources,r.region_source)) + "）" : ""}</span>
      <small>${r.http_status ? "HTTP " + esc(r.http_status) : "无响应"} · ${esc(r.elapsed_ms)} ms</small></div>`;
    const lines = run.params.services.map(key => {
      const parts = ips.map(ip => rows.find(r => r.service === key && r.ip_version === ip));
      if ($("pr-issues").checked && parts.every(r => r.status === "reachable")) return "";
      return `<details class="pr-result-row">
        <summary class="pr-line"><span class="pr-service">${pluginServiceLogo(key)}<span>${serviceLabel(key)}</span></span>
          ${parts.map(cell).join("")}${icon("chevron-down",14)}</summary>
        <div class="pr-evidence">${parts.map(evidence).join("")}</div></details>`;
    }).join("");
    return `<div class="pr-totals">
        <div class="pr-bar">${counts.filter(c => c.count).map(c => `<i class="pr-${c.key}" style="flex:${c.count}"></i>`).join("")}</div>
        <div class="pr-counts">${counts.map(c => `<span class="pr-${c.key}"><i></i>${c.name} <b>${c.count}</b></span>`).join("")}</div>
      </div>
      <div class="pr-results" style="--pr-ips:${ips.length}">
        <div class="pr-line pr-title"><span>服务</span>${ips.map(ip => `<span>IPv${ip}</span>`).join("")}</div>
        ${lines || empty("circle-check","没有异常项","所有检测项目均可达。")}</div>`;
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
    details.open = !output.querySelector("table,.pr-routes,.pr-diagnostics");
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
        v.info.ready ? "在「检测设置」中点击「开始检测」。" : "这台服务器尚未生成该插件的报告。");
      return;
    }
    const report = run.report;
    const remaining = run.expires_at - Date.now();
    const sameDescriptor = !v.generic || (run.descriptor_sha256 === v.plugin.descriptor_sha256 &&
      report.version === v.plugin.version && report.schema_version === v.plugin.schema_version);
    const historical = v.historical || !run.fresh || remaining <= 0 || !v.info.ready || !sameDescriptor;
    const title = historical ? "历史结果" : run.cached ? "缓存结果" : "最近检测";
    output.innerHTML = `<div class="pr-meta"><span><span id="pr-origin">${title}</span> · ${fmtDateTime(report.checked_at_ms)}</span>
      <span>耗时 ${(report.duration_ms/1000).toFixed(2)} s</span></div>`;
    if (!historical) v.expire = setTimeout(() => {
      if (v === view) $("pr-origin").textContent = "历史结果";
    },remaining);
    if (v.media) {
      output.insertAdjacentHTML("beforeend",mediaReport(run));
      return;
    }
    if (!sameDescriptor) {
      output.insertAdjacentHTML("beforeend",'<p class="pr-note">这份报告与当前插件描述不一致，仅显示历史原始数据。</p>');
    } else if (v.generic) {
      output.insertAdjacentHTML("beforeend",pluginReportViews(v.plugin,run));
    } else legacyReport(output,report.results);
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
    busy(id) { return !!(view && view.id === id && (view.active || view.pending)); },
    onChange(id) { if (view?.id === id && view.info) controls(view); },
  };
})();
