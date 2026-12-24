"use strict";

// Only the panel sees the operator's preferences. Plugins supply neither
// notification destinations nor executable rules.
function openPluginAutomation(button,{server,name,plugin,params,fieldLabels,optionLabels}) {
  const endpoint = "/api/servers/"+encodeURIComponent(server)+"/plugins/"+encodeURIComponent(plugin.id)+"/automation";
  const {highCost,ssh} = pluginAccess(plugin);
  const load = plugin.id === "featherprobe-load" && ["0.2.0","0.2.1"].includes(plugin.version);
  const security = plugin.id === "featherprobe-security" && plugin.parameters.detail;
  const tcp = plugin.id === "featherprobe-tcproute" && plugin.version === "0.1.0";
  const routes = tcp || (plugin.id === "featherprobe-backtrace" && plugin.version === "0.2.0");
  if (load) params.processes = "summary";
  if (security) params.detail = "summary";
  const dialog = document.createElement("dialog");
  const controller = new AbortController();
  const options = {signal:controller.signal,cache:"no-store",redirect:"error"};
  const channels = {telegram:"Telegram",webhook:"Webhook"};
  const events = tcp ? {} : {completed:"每次检测完成",failed:"执行失败",abnormal:"检测异常",recovered:"恢复正常",changed:"状态变化"};
  if (routes) events.route_changed = "线路变更";
  const skipped = {
    offline:"节点离线",busy:"节点忙碌",disabled:"插件已停用",not_installed:"未安装",
    rate_limited:"未到最短检测间隔",inventory_pending:"等待清单",unsupported_version:"版本不兼容",
    verification_failed:"校验失败",changed:"插件已更新",failed:"派发失败",
  };
  const errors = {
    offline:"节点离线。重新连接后可开启功能，当前可关闭通知与定时检测。",
    conflict:"设置已在其他页面更改，请重新读取。",invalid_params:"请检查检测参数、时间间隔和通知条件。",
    invalid_rule:"请检查告警指标、范围与阈值。",schedule_denied:"此插件不允许定时运行。",
    alert_channel_unavailable:"通知渠道不可用，请核对面板中的通知设置。",
    unsupported_version:"插件已变化，请重新打开运行页后再配置。",
  };
  const icon = n => pluginIcon(n,17);
  const find = id => dialog.querySelector("#pa-"+id);
  const checked = b => b ? " checked" : "";
  const lookup = (map,key) => map && Object.hasOwn(map,key) ? map[key] : key;
  const pick = (key,label,selected) => `<option value="${esc(key)}"${key === selected ? " selected" : ""}>${esc(label)}</option>`;
  const channelLink = k => `<button class="pa-link" type="button" data-settings="${k === "telegram" ? "telegram" : "alerts"}">配置 ${channels[k]}${icon("arrow-up-right")}</button>`;
  const group = (items,id,selected,allowed) => Object.entries(items).map(([k,text]) => {
    const available = allowed(k);
    return `<label><input name="${id}" type="checkbox" value="${k}"${checked(selected.includes(k))}${available ? "" : " disabled"}>${text}</label>`;
  }).join("");
  const toggle = (id,text,value,symbol) => `<label class="pa-toggle">${icon(symbol)}${text}
    <input id="pa-${id}" type="checkbox" role="switch"${checked(value)}></label>`;
  const hint = text => `<p class="pa-hint">${esc(text)}</p>`;
  const duration = (id,label,min,max,value) => `<label class="pa-time">${label}
    <input id="pa-${id}" type="number" min="${esc(min)}" max="${esc(max)}" required value="${esc(value)}"> 分钟</label>`;
  const current = () => dialog.open && !controller.signal.aborted;
  function close() {
    if (controller.signal.aborted) return;
    controller.abort();
    dialog.close();
    dialog.remove();
  }

  function optionName(key,value) {
    if (key === "kind") return reportKind(plugin,value);
    if (key === "service" || key === "services") return lookup(mediaLabels.names,value);
    if ((key === "targets" || key === "target") && plugin.id === "featherprobe-backtrace")
      return Object.hasOwn(returnDestinations,value) ? returnDestinations[value][0] : value;
    if (key === "ip") return value === "both" ? "双栈" : "IPv"+value;
    return lookup(Object.hasOwn(optionLabels,key) && optionLabels[key],value);
  }
  const summary = values => Object.entries(values).map(([key,value]) =>
    lookup(fieldLabels,key)+" "+[value].flat().map(v=>optionName(key,v)).join("、")).join(" · ") || "无需参数";
  function mark(config) {
    button.classList.toggle("pr-configured",config.enabled || config.schedule);
    button.title = [config.enabled && "已开启消息通知",config.schedule && "每 "+config.interval_min+" 分钟检测"].filter(Boolean).join(" · ");
  }

  dialog.id = "pr-automation-panel";
  dialog.setAttribute("aria-labelledby","pa-title");
  dialog.innerHTML = `<header><div><h2 id="pa-title">${tcp ? "线路变更提醒" : highCost ? "消息通知" : "通知与定时"}</h2>
    ${hint(name+" · "+pluginName(plugin)+" v"+plugin.version)}</div>
    <button type="button" id="pa-close" aria-label="关闭">${icon("x")}</button></header>
    <div id="pa-body"></div>`;
  document.body.append(dialog);
  find("close").onclick = close;
  dialog.onclose = close;
  dialog.showModal();
  read();
  return close;

  async function read() {
    const body = find("body");
    body.innerHTML = '<p class="pa-hint" role="status">读取设置中…</p>';
    try {
      const data = await api(endpoint,options);
      if (!current()) return;
      if (data.version !== plugin.version || data.descriptor_sha256 !== (plugin.descriptor_sha256 ?? null))
        throw Error("unsupported_version");
      render(data);
    } catch (e) {
      if (!current()) return;
      body.innerHTML = `<p role="alert">${esc(errors[e.message] || "读取设置失败，请检查连接。")}</p>
        <button type="button" class="btn" id="pa-retry">重新读取</button>`;
      find("retry").onclick = read;
    }
  }

  function render(data) {
    const {config:c,rule_options:{fields,selectors,status},last_delivery:delivery} = data;
    const available = k => data.channels[k] === true;
    const missing = Object.keys(channels).filter(k=>!available(k));
    const canSchedule = data.can_schedule && !highCost && !tcp;
    const saved = !data.stale && c.schedule && c.params;
    const differs = saved && Object.keys(plugin.parameters).some(key=>JSON.stringify(saved[key]) !== JSON.stringify(params[key]));
    const minimum = data.min_interval_min;
    const metrics = selectors.flatMap(({key,label,choices,labels}) => choices.map(value=>({
      key,value,title:label+" · "+(labels && Object.hasOwn(labels,value) ? labels[value] : optionName(key,value)),
    })));
    const ipMatrix = plugin.id === "featherprobe-ipquality" && plugin.version === "0.2.0";
    const metricRequired = (load || highCost || ipMatrix) && selectors.some(s=>s.key==="kind");
    const rule = data.stale ? null : c.rule;
    const selected = metrics.findIndex(({key,value}) => key === rule?.match?.key && value === rule?.match?.value);
    const conditional = k => !["completed","failed","route_changed"].includes(k);
    const sent = delivery && Object.keys(channels).filter(k=>delivery[k]).map(k=>
      channels[k]+(delivery[k]==="ok" ? " 成功" : delivery[k]==="disabled" ? " 已关闭" : " 未送达"));
    mark(c);
    find("body").innerHTML = `<form id="pa-form" autocomplete="off">
      <fieldset id="pa-content">
        ${data.preview ? '<p class="pa-warn">本地演示仅模拟保存，不会执行任务或发送通知。</p>' : ""}
        ${data.stale ? '<p class="pa-warn">插件已停用、卸载或更新，旧规则已失效。请按当前版本重新配置。</p>' : ""}
        <section>
          ${toggle("enabled","消息通知",c.enabled && !data.stale,"settings-2")}
          ${hint(tcp ? "仅在手动检测后提醒。摘要只显示变更数量，登录面板可查看具体路径。" :
            security ? "仅通知普通巡检摘要，不发送高级统计或来源 IP。" :
            ssh ? "仅通知普通检测。SSH 统计和进程排行不会发送。" : "通过面板已配置的渠道发送摘要，缓存命中不会通知。")}
          <fieldset id="pa-notifications">
            <legend>通知渠道</legend>
            <div class="pa-options">${group(channels,"channel",c.channels,available)}</div>
            ${missing.length ? `<div class="pa-links">未启用渠道可在设置中开启 ${missing.map(channelLink).join("")}</div>` : ""}
            <fieldset><legend>通知条件</legend>
              <div class="pa-options">${group(events,"event",c.events,k=>!conditional(k) || status || fields.length)}</div>
              ${routes ? hint("同一目标的新 AS 路径需观测到两次，单次未响应不会触发线路变更提醒。" +
                (tcp ? "" : "与其他条件同时触发时，优先发送线路变更提醒。")) : ""}
            </fieldset>
            ${tcp ? "" : `<fieldset id="pa-rule">
              <legend>告警规则</legend>
              <select id="pa-field" aria-label="判断依据" required>
                ${pick("",status ? "按报告状态判断" : "请选择数值指标",rule?.field)}
                ${fields.map(f=>pick(f.key,f.label+(f.unit ? " ("+lookup(pluginUnits,f.unit)+")" : ""),rule?.field)).join("")}
              </select>
              <fieldset id="pa-threshold">
                ${metrics.length ? `<select id="pa-match" aria-label="指标范围" ${metricRequired ? "required" : ""}>
                  ${pick("",metricRequired ? "请选择具体指标" : "全部结果")}
                  ${metrics.map(({title},i)=>pick(i,title,selected)).join("")}
                </select>` : ""}
                <div class="pa-condition">
                  <select id="pa-op" aria-label="比较方式">${[["gt","大于"],["gte","大于等于"],["lt","小于"],["lte","小于等于"]].map(([k,v])=>pick(k,v,rule?.op)).join("")}</select>
                  <input id="pa-value" type="number" step="any" aria-label="阈值" placeholder="阈值" value="${esc(rule?.value ?? "")}" required>
                </div>
                ${hint("范围内任一有效数值满足条件即为异常，改用阈值后不再按报告状态判断。")}
              </fieldset>
            </fieldset>
            ${duration("cooldown","重复异常或失败冷却",1,1440,c.cooldown_min)}`}
          </fieldset>
          ${sent?.length ? hint("上次通知 "+fmtDateTime(delivery.at)+" · "+sent.join("，")) : ""}
        </section>
        ${canSchedule ? `<section>
          ${toggle("schedule","定时检测",saved,"clock-3")}
          ${hint("按设定间隔重新检测，节点离线或忙碌时跳过。")}
          <fieldset id="pa-timer">
            ${duration("interval","检测间隔",minimum,10080,Math.max(minimum,c.interval_min))}
            ${hint("可设置 "+minimum+" 至 10080 分钟。"+(load ? "定时检测只采集系统指标。" :
              security ? "定时巡检只采集摘要，来源 IP 按网段脱敏。" : ""))}
            <div class="pa-params"><strong>${saved ? "已保存参数" : "本次保存参数"}</strong>
              ${hint(summary(saved || params))}</div>
            ${differs ? `<label class="pa-replace"><input id="pa-replace" type="checkbox">改用当前检测参数</label>
              ${hint(summary(params))}` : ""}
            ${data.next_at ? hint("下次检测 "+fmtDateTime(data.next_at)) : ""}
          </fieldset>
          ${data.last_at ? hint("上次调度 "+fmtDateTime(data.last_at)+" · "+(data.last_status === "started" ? "已派发" : "跳过，"+(skipped[data.last_status] || "暂不可用"))) : ""}
        </section>` : hint(highCost ? "高消耗插件每次运行前都需要确认，不支持定时检测。" : "当前插件暂不支持定时检测。")}
      </fieldset>
      <footer><div id="pa-error" role="alert"></div>
        <button type="button" id="pa-cancel" class="btn">取消</button>
        <button type="submit" id="pa-save" class="btn primary">保存设置</button></footer></form>`;
    const form = find("form"), enabled = find("enabled"), schedule = find("schedule");
    const selectedValues = name => [...form.querySelectorAll(`[name="${name}"]:checked:enabled`)].map(input=>input.value);
    const visible = (key,on) => {
      const section = find(key);
      if (section) section.hidden = section.disabled = !on;
    };
    const field = find("field"), value = find("value");
    const update = () => {
      visible("notifications",enabled.checked);
      if (tcp) return;
      visible("rule",selectedValues("event").some(conditional));
      field.required = !status;
      const target = fields.find(f=>f.key === field.value);
      visible("threshold",!!target);
      value.min = target?.minimum ?? "";
      value.max = target?.maximum ?? "";
      visible("timer",schedule?.checked);
    };
    const error = find("error"), save = find("save");
    form.onchange = update;
    update();
    find("cancel").onclick = close;
    for (const link of form.querySelectorAll("[data-settings]")) link.onclick = () => {
      close();
      document.querySelector('[data-nav="settings"]').click();
      $("settings-tab-"+link.dataset.settings).click();
    };
    const fail = msg => { error.textContent = msg; };
    form.onsubmit = async e => {
      e.preventDefault();
      if (!current() || save.disabled) return;
      update();
      if (!form.reportValidity()) return;
      const chosen = selectedValues("channel"), conditions = selectedValues("event");
      if (enabled.checked && !chosen.length) return fail("请至少选择一个已启用的通知渠道。");
      if (enabled.checked && !conditions.length) return fail("请至少选择一个通知条件。");
      const match = metrics[find("match")?.value];
      const config = {
        enabled:enabled.checked,channels:chosen,events:conditions,
        cooldown_min:enabled.checked && !tcp ? find("cooldown").valueAsNumber : c.cooldown_min,
        rule:!tcp && !find("rule").disabled && field.value ? {field:field.value,op:find("op").value,value:value.valueAsNumber,
          match:match ? {key:match.key,value:match.value} : null} : null,
        schedule:!!schedule?.checked,interval_min:schedule?.checked ? find("interval").valueAsNumber : c.interval_min,
        params:schedule?.checked ? (saved && !find("replace")?.checked ? saved : params) : null,
      };
      if (config.schedule && config.params === params && Object.entries(plugin.parameters).some(([k,spec])=>
        (spec.type === "enum_list" && !params[k].length) || (spec.type === "integer" &&
          (!Number.isSafeInteger(params[k]) || params[k]<spec.minimum || params[k]>spec.maximum))))
        return fail("当前参数不完整，请返回检测设置检查。");
      const body = JSON.stringify({revision:data.revision,version:data.version,descriptor_sha256:data.descriptor_sha256,config});
      if (new TextEncoder().encode(body).length>4096) return fail("设置过长，请减少检测项。");
      error.textContent = "";
      save.disabled = find("content").disabled = true;
      save.textContent = "保存中…";
      try {
        const saved = await api(endpoint,{...options,method:"POST",body});
        if (!current()) return;
        mark(saved.config);
        close();
        toast(saved.next_at ? "已保存，下次检测 "+fmtDateTime(saved.next_at) : "插件设置已保存");
      } catch (e) {
        if (!current()) return;
        save.disabled = find("content").disabled = false;
        save.textContent = "保存设置";
        fail(errors[e.message] || mediaFailure(e));
        if (["conflict","alert_channel_unavailable"].includes(e.message)) {
          save.disabled = true;
          const retry = document.createElement("button");
          retry.type = "button";
          retry.className = "pa-link";
          retry.textContent = "重新读取";
          retry.onclick = read;
          error.append(retry);
        }
      }
    };
  }
}
