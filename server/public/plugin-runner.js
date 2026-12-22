"use strict";

// Runner for a single (server, catalog entry) pair. The Hub owns the jobs.
// Closing the view invalidates its outstanding reads without cancelling a job.
const nodePlugins = (() => {
  const panel = () => $("plugin-runner-panel");
  const mediaID = "nodepulse-media";
  const benchmarkFields = {items:"测评项目",seconds:"CPU、内存单项时长（秒）",disk_mib:"临时文件大小（MiB）",
    network_mib:"上下行合计上限（MiB）",ip:"测速协议"};
  const benchmarkItems = {cpu:"CPU",memory:"内存",disk:"磁盘",network:"网络测速"};
  const benchmarkIP = {auto:"自动",4:"IPv4",6:"IPv6"};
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
  window.addEventListener("pagehide",() => {
    view?.cancelReview?.();
    view?.closeAutomation?.();
    if (view?.ssh) { view.ssh.clear(); controls(view); }
  });

  function close() {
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

  async function open(id, pluginId, switching = false, runId = null) {
    close();
    const v = view = { id, pluginId, runId, sequence:0, order:new Map(), media:pluginId === mediaID };
    panel().innerHTML = `
      <div class="pr-navigation">
        <button type="button" id="pr-back">${icon("arrow-left",18)}${runnerReturnsToDrawer() ? "返回服务器详情" : "返回服务器"}</button>
        <button type="button" id="pr-automation" hidden aria-haspopup="dialog"></button>
      </div>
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
      v.benchmark = benchmarkPlugin(plugin);
      v.speedTest = v.benchmark && plugin.version === "0.2.0";
      v.path = "/api/servers/" + encodeURIComponent(id) + "/plugin-runs";
      v.query = "?plugin=" + encodeURIComponent(pluginId);
      if (v.runId !== null) return openNotice(v,content);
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
              ${v.benchmark ? '<p id="pr-cost-error" role="alert"></p>' : ""}
              <button type="submit" id="pr-run" class="pr-action"${v.benchmark ? ' aria-haspopup="dialog"' : ""}>
                ${v.benchmark ? icon("gauge")+"核对资源用量" : icon("play")+"开始检测"}</button>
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
            <div id="pr-status" role="status"></div>
            <div id="pr-output"></div>
            ${v.media ? `<p class="pr-note">${icon("info")}仅检测公开页面可达性，地区为页面提示，无法确认订阅或播放权限。</p>` : ""}
          </section>
        </div>`;
      panel().querySelector(".pr-avatar").onclick = $("pr-manage").onclick =
        e => showPluginMenu(e.currentTarget,id,pluginId);
      $("pr-server").onchange = e => openPluginRunner(e.target.value,pluginId);
      const automation = $("pr-automation");
      automation.innerHTML = icon(v.benchmark ? "settings-2" : "clock-3") + (v.benchmark ? "消息通知" : "通知与定时");
      automation.onclick = () => {
        if (view !== v || v.info.unsupported || v.info.mismatch) return;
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
      $("pr-share").onclick = () => {
        if (view !== v) return;
        v.closeShares = reportSharing.close;
        reportSharing.open(v.id,plugin,v.result);
      };
      $("pr-export").onclick = () => download(v);
      $("pr-form").onsubmit = e => { e.preventDefault(); request(v,"run"); };
      if (pluginAccess(plugin).ssh) v.ssh = sshSummary(v);
      makeFields(v);
      sync();
      if (switching) $("pr-server")?.focus({preventScroll:true});
    } catch {
      if (view !== v) return;
      v.plugin = null;
      content.innerHTML = empty("circle-alert","无法读取插件","请检查连接或刷新目录。",
        '<button type="button" id="pr-retry" class="pr-action">重试</button>');
      $("pr-retry").onclick = () => open(id,pluginId,false,runId);
    }
  }

  function previousBenchmark(run) {
    if (run.plugin !== "nodepulse-benchmark" || run.version !== "0.1.0") return;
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
        <div class="pr-row"><h3>通知关联报告</h3>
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
      const descriptor = previousBenchmark(run) || plugin;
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

  // Build the same three parameter types for every v1 manifest. Media only
  // customizes labels, logos, grouping and the report visualization.
  function makeFields(v) {
    const {parameters, limits, cache_ttl_sec} = v.plugin;
    if (v.benchmark) $("pr-cost-error").textContent = "";
    v.protocol = parameters.ip?.type === "enum" && parameters.ip.choices.every(ip => ["both","4","6"].includes(ip));
    const fields = [], advanced = [], network = [];
    v.order.clear();
    for (const key of Object.keys(v.benchmark ? benchmarkFields : parameters)) {
      const spec = parameters[key];
      if (v.benchmark && !spec) continue;
      const coverage = v.generic && v.plugin.report.coverage;
      const dimension = coverage && coverage.parameter === key ? v.plugin.report.fields[coverage.field] : null;
      const routes = v.plugin.id === "nodepulse-backtrace" && key === "targets";
      const title = v.benchmark ? benchmarkFields[key] : routes ? "回程目标" : v.plugin.id === "nodepulse-load" && key === "seconds" ? "采样间隔（秒）" : esc(dimension?.label || label(fieldLabels,key));
      const id = "pr-param-" + esc(key);
      const options = routes ? Object.fromEntries(Object.entries(returnDestinations).map(([id,[name]]) => [id,name])) :
        v.benchmark && key === "items" ? benchmarkItems : v.benchmark && key === "ip" ? benchmarkIP :
        Object.hasOwn(optionLabels,key) ? optionLabels[key] : {};
      const dest = v.benchmark && ["network_mib","ip"].includes(key) ? network :
        v.media && ["timeout","jobs"].includes(key) ? advanced : fields;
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
        if (dest === network) network.push(`<div id="pr-network-presets" role="group" aria-label="常用流量上限">
          ${[10,50,100,500].map(mib => `<button type="button" data-mib="${mib}">${mib} MiB</button>`).join("")}</div>`);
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
          ${v.speedTest ? '<button type="button" id="pr-network-only" class="pr-all">只测网络</button>' : ""}
          <div class="pr-choices${(v.benchmark || dimension && spec.choices.every(c => c.length <= 2)) && spec.choices.length === 3 ? " pr-trio" : ""}">${spec.choices.map(value =>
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
    el.innerHTML = `<p class="pr-note pr-access">${pluginAccessBadges(v.plugin)}
        <span>${esc(pluginPermissionText(v.plugin))}${v.generic ? " · " + esc(pluginAuthor(v.plugin)) : ""}</span></p>
      ${fields.join("")}
      ${v.benchmark ? '<p id="pr-cost-hint"></p>' : ""}
      ${v.speedTest ? `<p id="pr-network-off" class="pr-note">网络测速默认关闭，可单独勾选或与硬件一起测。</p>
        <fieldset id="pr-network" hidden>
          <legend>网络测速 · Cloudflare 自动就近</legend>
          ${network.join("")}
          <p>可设 10–500 MiB，下载和上传各占一半。实际计费流量还包含协议开销。speed.cloudflare.com 可见节点出口 IP。</p>
        </fieldset>` : v.benchmark ? '<p class="pr-note">网络测速需要硬件测评 v0.2.0 和 Agent v0.12.0 或更高版本。</p>' : ""}
      ${parameters.processes && v.plugin.id === "nodepulse-load" ?
        '<p class="pr-note">进程排行会将短名称、PID 和资源用量回传面板。选择「仅系统指标」可跳过进程采集。公开分享不包含排行。</p>' : ""}
      ${v.benchmark ? "" : `<details><summary>${icon("sliders-horizontal")}更多设置${icon("chevron-down")}</summary>
        <div class="pr-advanced">${advanced.join("")}
          ${cache_ttl_sec ? '<label><input type="checkbox" id="pr-refresh">跳过缓存，重新检测</label>' : ""}
        </div>
        <p>${esc(tips.join(" · "))}</p>
      </details>`}`;
    if (v.speedTest) {
      const input = $("pr-param-network_mib");
      const presets = $("pr-network-presets").querySelectorAll("button");
      const mark = () => presets.forEach(b => b.setAttribute("aria-pressed",String(+b.dataset.mib === input.valueAsNumber)));
      for (const b of presets) b.onclick = () => {
        input.value = b.dataset.mib;
        mark();
        el.onchange();
      };
      input.oninput = mark;
      mark();
    }
    for (const [key,order] of v.order) {
      const group = $("pr-param-" + key);
      const choices = parameters[key].choices;
      const update = () => {
        group.querySelector("small").textContent = order.size + "/" + choices.length;
        group.querySelector("button").textContent = order.size === choices.length ? "清空选择" : "全选";
        if (v.benchmark) {
          $("pr-param-seconds").disabled = !order.has("cpu") && !order.has("memory");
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
        }
      };
      group.onchange = ({target}) => {
        if (target.checked) order.add(target.value);
        else order.delete(target.value);
        update();
      };
      const select = selected => {
        order.clear();
        for (const c of group.querySelectorAll("input")) {
          c.checked = selected.includes(c.value);
          if (c.checked) order.add(c.value);
        }
        update();
        el.onchange();
      };
      group.querySelector("button").onclick = () => select(order.size !== choices.length ? choices : []);
      if (v.speedTest) $("pr-network-only").onclick = () => select(["network"]);
      update();
    }
    el.onchange = () => {
      // Disabling the fieldset can commit an already captured number input.
      // Validate the values themselves at review and again on acceptance.
      if (v.benchmark && !v.pending) $("pr-cost-error").textContent = "";
      controls(v);
    };
  }

  function parametersFor(v) {
    const params = Object.create(null);
    for (const [key,spec] of Object.entries(v.plugin.parameters)) {
      const field = $("pr-param-" + key);
      if (spec.type === "enum_list") params[key] = [...v.order.get(key)];
      else if (spec.type === "integer") params[key] = field.disabled ? spec.default : Number(field.value);
      else if (v.protocol && key === "ip") params[key] = panel().querySelector("[name=pr-ip]:checked").value;
      else params[key] = field.disabled ? spec.default : field.value;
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
    $("pr-automation").hidden = v.info.unsupported || v.info.mismatch || !v.info.entry;
    const signature = JSON.stringify([node.online,node.name,v.info,node.hello?.capabilities]);
    if (v.signature === signature) return;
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
      info.oldOrigin ? pluginOriginHint :
      info.needsUpgrade && v.benchmark ? benchmarkUpgradeHint(v.plugin) :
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
    $("pr-reload").disabled = !!(changing || v.pending || v.info.unsupported);
    $("pr-export").hidden = !v.result;
    $("pr-stop").hidden = !v.active;
    $("pr-stop").disabled = !!v.pending;
    $("pr-run").hidden = !!v.active;
    const missing = [...v.order.values()].some(list => !list.size);
    $("pr-run").disabled = !!(missing || busy || !ready || v.cooldown);
    const count = v.order.get("services")?.size;
    const dual = panel().querySelector("[name=pr-ip]:checked")?.value === "both";
    const summary = v.media ? `${count} 个服务 · ${count * (dual ? 2 : 1)} 项检测 · ` : "";
    $("pr-hint").textContent = missing ? "每组至少选择一项" : v.active ? "检测将在后台继续，可以离开此页。" :
      v.cooldown ? `下次可测时间 ${v.nextStart} · 仍需单独确认` :
      v.benchmark ? "每次单独确认 · 至少间隔 10 分钟" :
      summary + (!$("pr-refresh") ? "不使用缓存" : $("pr-refresh").checked ? "跳过缓存" : "优先使用缓存");
  }

  // Never retry submissions. Late reads after a cancel or server switch
  // cannot replace the selected server's report or cancel its current run.
  async function request(v, action) {
    if (v !== view || v.info.unsupported || v.pending || (action === "cancel" && !v.active)) return;
    let body, params;
    if (action === "run") {
      if ($("pr-run").disabled || !pluginInfo(state.servers.get(v.id),v.plugin).ready) return;
      params = parametersFor(v);
      body = JSON.stringify({plugin:v.pluginId, params, refresh:!!$("pr-refresh")?.checked});
      if (new TextEncoder().encode(body).length > 4096) {
        toast("参数过长，请减少检测项");
        return;
      }
      if (pluginAccess(v.plugin).highCost && !v.benchmark) return;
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
      let run, prev;
      if (action === "run") {
        if (v.benchmark) {
          $("pr-cost-error").textContent = "";
          $("pr-hint").textContent = "正在核对本次测评用量…";
          let confirmation_id;
          try { confirmation_id = await reviewBenchmark(v,params); }
          catch (e) {
            if (current()) $("pr-cost-error").textContent = e.message === "rate_limited"
              ? "每次测评至少间隔 10 分钟，请稍后再试。" : mediaFailure(e);
            return;
          }
          if (!current() || !confirmation_id) return;
          body = JSON.stringify({plugin:v.pluginId,params,confirmation_id,confirm:true});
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
        ({ latest:run, previous:prev } = await api(v.path + v.query));
      }
      if (!current()) return;
      for (const record of [run,prev]) {
        if (record && (record.plugin !== v.pluginId || record.server_id !== v.id ||
            (record.report && record.report.plugin !== v.pluginId))) throw new Error("invalid_report");
      }
      const lastActive = v.active;
      v.active = run && !run.finished_at ? run.run_id : null;
      if (v.benchmark) {
        clearTimeout(v.cooldown);
        v.cooldown = null;
        if (run?.finished_at && Number.isSafeInteger(run.created_at)) {
          // The Hub enforces the interval. One local timer only unlocks the
          // review button; it cannot start a run or reuse a confirmation.
          const interval = v.plugin.limits.min_interval_sec * 1000;
          const next = run.created_at + interval;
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

  // The Hub binds a one-use ID to this exact node, release and budget. Never
  // put it in the URL, the report or persistent state. A closed review cannot
  // resume a submission after navigation or an inventory change.
  async function reviewBenchmark(v,params) {
    const plugin = v.pluginId, endpoint = v.path;
    const post = (body,options) => api(endpoint,{method:"POST",cache:"no-store",redirect:"error",body:JSON.stringify(body),...options});
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(),15000);
    const inventory = v.info.time;
    const sameParams = p => p && Object.keys(p).length === (v.speedTest ? 5 : 3) && p.seconds === params.seconds &&
      p.network_mib === params.network_mib && p.ip === params.ip &&
      p.disk_mib === params.disk_mib && JSON.stringify(p.items) === JSON.stringify(params.items);
    const cpu = params.items.includes("cpu"), memory = params.items.includes("memory");
    const disk = params.items.includes("disk") ? params.disk_mib : 0;
    const network = params.items.includes("network") ? params.network_mib : 0;
    const risk = [
      cpu || memory ? "测评可能占满一个 CPU 核心" : "",
      disk ? (params.items.length === 1 ? "本次只测磁盘读写，会增加磁盘负载" : "增加磁盘负载") : "",
      network ? "网络测速会占用带宽并消耗流量" : "",
    ].filter(Boolean).join("，");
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
          review.descriptor_sha256 !== v.plugin.descriptor_sha256 || !sameParams(review.params) ||
          review.budget?.cpu_threads !== v.plugin.cost.cpu_threads || review.budget.temporary_bytes !== disk * 1024 ** 2 ||
          ((v.speedTest || review.budget.network_bytes != null) && review.budget.network_bytes !== network * 1024 ** 2) ||
          !Number.isSafeInteger(review.expires_at) || !Number.isSafeInteger(expires)) throw Error("confirmation_invalid");
      function verify() {
        const node = state.servers.get(v.id);
        if (Date.now() >= expires) throw Error("confirmation_expired");
        if (view !== v || !state.loggedIn || controller.signal.aborted || !node ||
            node.name !== review.server_name || node.hello?.plugins_reported_at !== inventory ||
            !pluginInfo(node,v.plugin).ready || nodePlugin(node,plugin)?.descriptor_sha256 !== review.descriptor_sha256 ||
            $("pr-server").value !== v.id || !sameParams(parametersFor(v)) ||
            [...$("pr-param-items").querySelectorAll("input")].some(c => c.checked !== params.items.includes(c.value)))
          throw Error("confirmation_invalid");
      }
      verify();
      dialog = document.createElement("dialog");
      dialog.id = "pr-benchmark";
      dialog.setAttribute("aria-labelledby","pr-benchmark-title");
      dialog.setAttribute("aria-describedby","pr-benchmark-node pr-benchmark-risk pr-benchmark-budget");
      dialog.innerHTML = `
        <header><h2 id="pr-benchmark-title">确认本次硬件测评</h2>
          <span class="np-access" data-pill="warning">高消耗</span></header>
        <div id="pr-benchmark-node" class="term-auth-node"><b>${esc(review.server_name)}</b><span>${esc(v.id)}</span></div>
        <p id="pr-benchmark-risk">${icon("triangle-alert",17)}<span>${risk}。建议在低峰期运行。</span></p>
        <dl id="pr-benchmark-budget">
          ${cpu ? `<dt>${icon("cpu")}CPU</dt><dd>单核高负载，最长 <b>${esc(params.seconds)} 秒</b></dd>` : ""}
          ${memory ? `<dt>${icon("activity")}内存</dt><dd>拷贝 16 MiB 缓冲区，最长 <b>${esc(params.seconds)} 秒</b></dd>` : ""}
          <dt>${icon("hard-drive")}磁盘</dt>
          <dd>${disk ? `写入 <b>${esc(disk)} MiB</b> 并读回 <b>${esc(disk)} MiB</b>
            <small>至少需 ${esc(disk * 2)} MiB 可用空间，结束后自动清理临时文件。</small>` : "本次不写盘"}</dd>
          <dt>${icon("globe")}网络</dt>
          <dd>${network ? `下载与上传合计最多 <b>${esc(network)} MiB</b>（${esc(benchmarkIP[params.ip])}）
            <small>下载和上传各 ${esc(network/2)} MiB，仅计算有效载荷。实际计费流量还包含协议开销。Cloudflare 自动就近，speed.cloudflare.com 可见节点出口 IP。</small>` : "本次不测速"}</dd>
          <dt>${icon("clock-3")}上限</dt><dd>总时长 ${esc(limits.timeout_sec)} 秒，内存 ${esc(limits.memory_mib)} MiB</dd>
        </dl>
        <p class="pr-benchmark-note">硬件测评 v${esc(review.version)} · 至少间隔 ${esc(limits.min_interval_sec / 60)} 分钟 · 不缓存</p>
        <footer><span id="pr-benchmark-time" role="timer"></span>
          <button type="button" class="btn" id="pr-benchmark-cancel" autofocus>取消</button>
          <button type="button" class="btn primary" id="pr-benchmark-run">仅运行这一次</button></footer>`;
      document.body.append(dialog);
      $("pr-hint").textContent = "等待确认本次测评…";
      const approve = $("pr-benchmark-run");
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
      accepted = dialog.returnValue === "run";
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
        !v.info.ready ? "这台服务器尚未生成该插件的报告。" : v.benchmark ?
          "选择测评项目，核对资源用量并确认后开始测评。" : "在「检测设置」中点击「开始检测」。");
      return;
    }
    const report = run.report;
    const remaining = run.expires_at - Date.now();
    const sameDescriptor = !v.generic || (run.descriptor_sha256 === v.plugin.descriptor_sha256 &&
      report.version === v.plugin.version && report.schema_version === v.plugin.schema_version);
    const historical = v.historical || !run.fresh || remaining <= 0 || !v.info.ready || !sameDescriptor;
    const title = v.runId ? (run.trigger === "scheduled" ? "定时检测" : "手动检测") : v.benchmark && !v.historical && sameDescriptor && v.info.ready ? "最近测评" :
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
    const previous = !sameDescriptor && previousBenchmark(run);
    if (previous && report.version === previous.version && report.schema_version === previous.schema_version) {
      output.insertAdjacentHTML("beforeend",pluginReportViews(previous,run));
    } else if (!sameDescriptor) {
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
    busy(id) { return !!(view && view.id === id && (view.active || view.pending || view.ssh?.busy)); },
    onChange(id) { if (view?.id === id && view.info) controls(view); },
  };
})();
