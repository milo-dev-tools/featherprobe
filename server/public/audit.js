"use strict";

// One explicit request per page or filter change. Audit history is never
// subscribed to metrics, persisted in the browser or copied to share cards.
window.auditUI = (() => {
  const el = id => document.getElementById(id);
  const show = (id, on) => el(id).classList.toggle("hidden", !on);
  const panel = el("audit-panel"), dialog = el("audit-dialog");
  const tabs = [...panel.querySelectorAll("[data-audit-tab]")];
  const status = {
    success:"成功", failed:"失败", denied:"拒绝", pending:"已受理",
    cancelled:"已取消", expired:"已过期", limited:"限流", closed:"已结束",
  };
  const method = { password:"口令", totp:"口令 + 2FA", telegram:"Telegram" };
  const actor = { admin:"管理员", anonymous:"未登录", system:"系统" };
  const actions = {
    login:"登录", logout:"退出登录", "admin.setup":"初始化管理员", "totp.enable":"开启两步验证", "totp.disable":"关闭两步验证",
    "telegram.bind":"绑定 Telegram", "telegram.unbind":"解绑 Telegram",
    "usage.connect":"连接 Cloudflare 用量", "usage.cancel":"取消 Cloudflare 连接", "usage.disconnect":"断开 Cloudflare 用量",
    "server.create":"添加服务器", "server.delete":"仅移除节点", "server.rename":"重命名服务器",
    "server.reissue_install":"重新生成安装命令", "server.uninstall":"彻底卸载 Agent",
    "server.renewal":"修改续费提醒", "server.renewal_notify":"发送续费提醒",
    "server.renewal_confirm":"确认已续费", "server.renewal_roll":"自动顺延提醒日期",
    "server.group":"调整服务器分组", "server.traffic":"修改流量统计设置", "reporting.default":"修改默认上报间隔",
    "reporting.node":"修改节点上报间隔", "reporting.applied":"确认上报间隔",
    "alerts.update":"修改告警设置", "alerts.test":"测试告警通知",
    "terminal.enable":"开启终端权限", "terminal.disable":"关闭终端权限",
    "terminal.authorize":"终端授权", "terminal.open":"请求打开终端", "terminal.close":"终端关闭",
    "terminal.attach":"重新连接终端", "terminal.disconnect":"终端连接中断", "terminal.restore":"恢复终端",
    "plugin.install":"安装插件", "plugin.update":"更新插件", "plugin.enable":"启用插件",
    "plugin.disable":"停用插件", "plugin.uninstall":"卸载插件", "plugin.run":"运行插件",
    "plugin.authorize":"高级插件授权", "plugin.ssh_summary":"SSH 登录失败统计",
    "plugin.ssh_summary_install":"安装 SSH 采集器", "plugin.ssh_summary_remove":"卸载 SSH 采集器",
    "plugin.benchmark_confirm":"确认硬件测评", "plugin.regionspeed_confirm":"确认分地区测速",
    "plugin.automation":"设置插件通知与定时", "plugin.scheduled":"定时运行插件",
    "plugin.cancel":"取消插件任务", "audit.reveal":"查看完整来源 IP",
    "plugin.share":"分享插件报告", "plugin.unshare":"撤销报告分享",
    "session.revoke":"下线登录设备", "security.notifications":"修改登录提醒", "login.alert":"发送登录提醒",
    "audit.export":"导出审计日志", "archive.enable":"启用 R2 归档", "archive.disable":"停用 R2 归档",
    "archive.run":"执行 R2 归档", "wall.update":"公开状态墙设置",
  };
  const reasons = {
    invalid_wall_settings:"公开状态墙设置无效",
    invalid_password:"口令错误", invalid_totp:"动态码无效或已用", invalid_proof:"授权无效",
    rate_limited:"请求过于频繁", telegram_send_failed:"Telegram 推送失败", telegram_denied:"Telegram 授权被拒绝",
    cancelled:"已取消", expired:"已过期", setup_expired:"设置请求过期",
    already_enabled:"已开启", setup_in_progress:"正在绑定", invalid_bot_token:"机器人凭据无效",
    telegram_disabled:"Telegram 登录未启用", telegram_unavailable:"Telegram 服务暂不可用",
    invalid_user_id:"用户 ID 无效", webhook_conflict:"机器人已绑定其他服务",
    alert_bot_missing:"通知机器人未配置", https_required:"需要 HTTPS 连接",
    terminal_disabled:"终端权限已关闭", terminal_auth_required:"需要二次验证",
    invalid_grant_hours:"终端授权时长无效",
    ok:"已完成", mismatch:"面板或节点不符", unsafe_path:"路径检查未通过",
    systemd:"系统服务操作失败", cleanup_failed:"文件清理失败", launch_failed:"未能启动卸载程序",
    job_pending:"已有卸载任务", uninstall_busy:"终端或检测任务占用", step_up_required:"需要二次验证",
    server_not_found:"服务器不存在", unauthorized:"登录已过期",
    manual:"手动关闭", exit:"进程退出", idle_timeout:"空闲超时", agent_error:"Agent 返回错误",
    server_deleted:"服务器已删除", permission_revoked:"权限已撤销", lost:"会话丢失",
    stale:"会话已失效", authorization_revoked:"授权已撤销",
    offline:"节点离线", limit:"已达上限", duplicate:"重复请求", invalid_request:"请求无效",
    verification_failed:"验证失败", verification_required:"需要本次授权", unavailable:"没有可用数据",
    failed:"操作失败", invalid_report_interval:"间隔无效",
    invalid_renewal_date:"到期日无效",
    invalid_renewal_plan:"计费周期或金额无效", renewal_changed:"续费信息已变化",
    timeout:"任务超时", invalid_report:"报告无效", install_disabled:"安装未授权",
    share_not_found:"分享不存在或已过期", share_limit:"分享数量已达上限", review_required:"需要审核公开字段",
    run_not_found:"未找到检测任务",
    management_disabled:"插件管理未授权", already_installed:"已安装", already_current:"已是当前版本",
    not_installed:"未安装", disabled:"插件已停用", inventory_pending:"等待清单",
    unsupported_version:"版本不兼容", unsupported_arch:"架构不兼容", download_failed:"下载失败",
    install_failed:"安装失败", policy_denied:"策略拒绝", output_limit:"输出超限",
    invalid_rule:"告警规则无效", schedule_denied:"不允许定时运行", conflict:"配置已变化",
    alert_channel_unavailable:"通知渠道不可用", invalid_params:"参数不正确", busy:"任务执行中", confirmation_required:"需要确认",
    confirmation_expired:"确认已过期", confirmation_invalid:"确认已失效", benchmark_unsupported:"节点不支持硬件测评",
    insufficient_space:"剩余空间不足", scratch_unavailable:"临时文件不可用", scratch_cleanup_failed:"临时目录清理失败",
    invalid_device:"设备编号无效", current_device:"请通过退出登录下线本机", device_not_found:"设备已下线",
    archive_failed:"归档失败", archive_not_configured:"未配置 R2 归档", archive_busy:"正在归档",
    archive_disabled:"未启用归档", invalid_action:"操作无效", invalid_target:"目标无效",
    invalid_filter:"筛选条件无效", export_too_large:"超过 5,000 条导出上限",
  };
  const fields = {
    renewal_date:"到期日", cycle:"计费周期", auto_renew:"自动顺延提醒",
    reason:"原因", verification:"验证方式", source_changed:"来源提示", new_device:"新设备", new_region:"新地区",
    grant_hours:"所选授权时长", grant_expires_at:"连接授权截止",
    from:"变更前", to:"变更后", seconds:"上报间隔", source:"配置来源",
    notifications:"消息通知", schedule:"定时运行", interval_min:"间隔（分钟）",
    plugin:"插件", version:"版本", from_version:"原版本", duration_ms:"持续时间",
    targets:"测速地点", direction:"测速方向",
    items:"测评项目", cpu_threads:"CPU 线程上限", memory_mode:"内存模式",
    disk_mib:"临时文件大小", disk_mode:"磁盘模式", disk_write_mib:"累计写入上限", network_mib:"上下行总上限", ip:"测速协议",
    share_hours:"分享有效期", include_text:"公开额外文本", reviewed:"字段审核",
    group:"服务器分组", threshold:"告警阈值", cooldown_min:"通知冷却",
    tg_enabled:"Telegram 通知", webhook_enabled:"Webhook 通知",
    telegram_changed:"Telegram 配置变更", webhook_changed:"Webhook 配置变更",
    channel:"通知渠道", audit_id:"目标记录", stage:"阶段",
    scope:"操作范围", revoked:"下线登录数", rows:"记录数", files:"文件数", category:"日志分类",
  };
  const icon = {server:"server", terminal:"panel-left", reporting:"activity", plugin:"puzzle", alerts:"settings-2",
    session:"monitor", archive:"hard-drive", "audit.export":"download"};
  const label = (map, key, fallback = "—") => Object.hasOwn(map,key) ? map[key] : key || fallback;
  const pad = n => String(n).padStart(2,"0");
  const duration = ms => {
    if (ms < 1000) return "不足 1 秒";
    const s = Math.floor(ms / 1000);
    return (s >= 3600 ? Math.floor(s / 3600) + " 小时 " : "") +
      (s >= 60 ? Math.floor(s / 60) % 60 + " 分 " : "") + s % 60 + " 秒";
  };
  const time = (ts, full = false) => {
    const d = new Date(ts);
    return (full ? d.getFullYear() + "-" : "") + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) +
      " " + [d.getHours(),d.getMinutes(),d.getSeconds()].map(pad).join(":");
  };
  const countries = typeof Intl.DisplayNames === "function"
    ? new Intl.DisplayNames(["zh-CN"], {type:"region"}) : null;
  function locationText(record) {
    const flag = countryFlag(record.country);
    const country = flag ? countries?.of(record.country) || record.country : "";
    return [...new Set([country,record.region].filter(Boolean))].join(" · ") || "—";
  }
  function fieldValue(record,key,value) {
    if (key === "reason") return label(reasons,value);
    if (key === "source_changed") return value ? "扫码请求与登录来源不同" : "来源一致";
    if (key === "stage") return label({active:"已登记",queued:"已排队",completed:"已完成"},value);
    if (key === "scope") return label({one:"指定设备",others:"除本机外的所有设备",manual:"手动卸载",remote:"远程卸载",
      ssh_summary:"SSH 登录失败统计",ssh_summary_install:"安装 SSH 采集器",ssh_summary_remove:"卸载 SSH 采集器"},value);
    if (key === "category") return label({login:"登录日志",operation:"操作日志",terminal:"终端审计"},value);
    if (key === "verification") return label({totp:"动态码",telegram:"Telegram"},value);
    if (key === "reviewed") return value ? "管理员逐次确认" : "内置审核表";
    if (key === "share_hours" && value === 168) return "7 天";
    if (key === "grant_hours" || key === "share_hours") return value + " 小时";
    if (key === "grant_expires_at") return time(value,true);
    if (key === "duration_ms") return duration(value);
    if (key === "targets") return String(value).split(",").map(k=>label({
      cloudflare:"Cloudflare 自动就近",tokyo:"东京",frankfurt:"法兰克福",los_angeles:"洛杉矶",
      cn_north:"华北",cn_east:"华东",cn_south:"华南"},k)).join("、");
    if (key === "direction") return label({both:"双向",download:"下载",upload:"上传"},value);
    if (key === "items") return String(value).split(",").map(k => label({cpu:"CPU",memory:"内存",disk:"磁盘",network:"网络测速"},k)).join("、");
    if (key === "network_mib") return value ? value + " MiB" : "不测速";
    if (key === "ip") return label({auto:"自动",4:"IPv4",6:"IPv6"},value);
    if (key === "memory_mode") return label({copy:"拷贝",deep:"拷贝、读写和延迟"},value);
    if (key === "disk_mode") return label({sequential:"顺序读写",random4k:"4K 随机",both:"顺序与 4K 随机"},value);
    if (key === "disk_mib" || key === "disk_write_mib") return value ? value + " MiB" : "不写盘";
    if (key === "source") return label({local:"本机",node:"单台设置",global:"全局设置",default:"全局设置",manual:"手动",automatic:"自动"},value);
    if (key === "channel") return label({telegram:"Telegram",webhook:"Webhook"},value);
    if (key === "seconds" || (["from","to"].includes(key) && record.action.startsWith("reporting."))) {
      return value == null ? (record.action === "reporting.default" ? "沿用本机" : "跟随全局") : value + " 秒";
    }
    if (key === "threshold") return value + "%";
    if (key === "cooldown_min") return value + " 分钟";
    if (key === "audit_id") return "#" + value;
    if (typeof value === "boolean") return key.endsWith("_enabled") || record.action.startsWith("terminal.") || record.action === "wall.update"
      ? (value ? "已开启" : "已关闭") : value ? "是" : "否";
    return value === "" || value == null ? "—" : String(value);
  }

  let category, events = [], cursors = [], next, start, end, query, debounce;
  let current, verification, hideTimer, archiveQuery;
  let exportQuery, devices = [];
  function badge(event) {
    const key = Object.hasOwn(status,event.status) ? event.status : "unknown";
    const title = event.detail?.stage === "active" ? "已登记"
      : key === "pending" && event.action === "terminal.disconnect" ? "待重连" : label(status,key,"未知");
    return `<span class="audit-badge" data-status="${key}">${esc(title)}</span>`;
  }
  function value(text, cls = "") {
    return `<span class="audit-value ${cls}" title="${esc(text)}">${esc(text || "—")}</span>`;
  }
  function stack(title, sub) {
    return value(title) + (sub ? value(sub,"audit-secondary") : "");
  }
  function renderRow(event) {
    const d = event.detail || {};
    const name = label(actions,event.action);
    const login = category === "login", term = category === "terminal";
    const title = login && event.action === "login" ? label(method,event.method,name) : name;
    const symbol = login ? (event.action === "logout" ? "log-out" : "shield-check")
      : icon[event.action] || icon[event.action.split(".")[0]] || "shield-check";
    const repeats = event.count > 1 ? `<em>×${esc(event.count)}</em>` : "";
    const novelty = [d.source_changed && "扫码请求与登录来源不同",d.new_device && "新设备",d.new_region && "新地区"].filter(Boolean).join(" · ");
    const reason = label(reasons,d.reason,"");
    const change = Object.hasOwn(d,"from") && Object.hasOwn(d,"to")
      ? fieldValue(event,"from",d.from) + " → " + fieldValue(event,"to",d.to) : "";
    const summary = reason || novelty || change || (d.plugin ? d.plugin.replace(/^featherprobe-/,"")
      : d.revoked != null ? "已下线 " + d.revoked + " 台设备"
      : d.rows != null ? d.rows + " 条日志" + (d.files != null ? " · " + d.files + " 个文件" : "")
      : event.action === "security.notifications" && d.tg_enabled != null ? (d.tg_enabled ? "已开启" : "已关闭")
      : "");
    const location = locationText(event);
    const target = d.scope ? fieldValue(event,"scope",d.scope)
      : d.category ? fieldValue(event,"category",d.category) : event.action.startsWith("archive.") ? "R2 存储桶" : "面板";
    const identity = login ? stack(event.ip,location !== "—" ? location : "")
      : stack(event.server_name || event.server_id || target,event.server_name && event.server_id);
    const context = term ? label({totp:"动态码",telegram:"Telegram"},d.verification)
      : login ? event.device || "—" : label(actor,event.actor);
    const final = term ? value(d.duration_ms != null ? duration(d.duration_ms) : "—")
      : login ? "" : stack(event.ip,location !== "—" ? location : "");
    return `<tr data-audit-id="${esc(event.id)}">
      <td class="audit-time">${value(time(event.ts))}</td>
      <td class="audit-event${d.source_changed ? " audit-warning" : ""}"><div><i>${pluginIcon(symbol,16)}</i>
        <div>${stack(title,summary)}</div>${repeats}</div></td>
      <td class="audit-target">${identity}</td>
      <td class="audit-context">${value(context)}</td>
      ${login ? "" : `<td class="audit-extra">${final}</td>`}
      <td class="audit-result">${badge(event)}</td>
      <td class="audit-arrow"><button type="button" aria-label="${esc(name + "详情 #" + event.id)}">${pluginIcon("chevron-right",16)}</button></td>
    </tr>`;
  }
  function render() {
    const columns = {
      login:["时间","登录方式","来源 IP / 地区","设备","结果"],
      operation:["时间","操作","目标","操作者","来源 IP / 地区","结果"],
      terminal:["时间","事件","服务器","验证方式","持续时间","结果"],
    }[category];
    el("audit-content").innerHTML = `<table aria-label="${el("audit-tab-" + category).textContent}">
      <thead><tr>${columns.map(c => `<th scope="col">${c}</th>`).join("")}<th aria-label="详情"></th></tr></thead>
      <tbody>${events.map(renderRow).join("")}</tbody>
    </table>`;
    el("audit-page-number").textContent = "第 " + cursors.length + " 页";
    el("audit-count").textContent = "本页 " + events.length + " 条";
    el("audit-prev").disabled = cursors.length < 2;
    el("audit-next").disabled = !next;
    show("audit-footer", true);
  }
  function message(text, iconName, button, callback) {
    el("audit-content").innerHTML = `<div class="audit-empty" role="status">
      ${pluginIcon(iconName,30)}<span>${esc(text)}</span>
      ${button ? `<button class="btn" type="button">${esc(button)}</button>` : ""}</div>`;
    if (button) el("audit-content").querySelector("button").onclick = callback;
  }
  function options(id, values) {
    const select = el(id), previous = select.value;
    select.replaceChildren(select.options[0], ...values.map(([key,title]) => new Option(title,key)));
    if (previous) {
      select.value = previous;
      if (!select.value) select.add(new Option(label(actions,previous),previous,true,true));
    }
  }
  options("audit-status",Object.entries(status));

  async function load(reset = true) {
    clearTimeout(debounce);
    query?.abort();
    const {signal} = query = new AbortController();
    events = [];
    devices = [];
    next = exportQuery = null;
    show("audit-footer",false);
    show("audit-notifications",false);
    el("audit-refresh").disabled = el("audit-export").disabled = el("audit-revoke-others").disabled = true;
    if (category === "devices") return loadDevices(signal);
    if (reset) {
      cursors = [null];
      const period = el("audit-period").value;
      end = Date.now() + 1;
      start = period === "today" ? new Date().setHours(0,0,0,0) : end - Number(period) * 86400000;
    }
    const cursor = cursors.at(-1);
    const params = new URLSearchParams({category,limit:"25",from:start,to:end});
    if (cursor) params.set("before",cursor);
    for (const [field,key] of [["search","q"],["server","server_id"],["action","action"],["status","status"]]) {
      const value = el("audit-" + field).value.trim();
      if (value) params.set(key,value);
    }
    message("正在读取日志…","loader-circle");
    try {
      const data = await api("/api/audit?" + params, {signal,cache:"no-store",redirect:"error"});
      if (signal.aborted) return;
      events = data.events;
      next = data.next;
      options("audit-action",data.actions.map(a => [a,label(actions,a)]));
      options("audit-server",data.servers.map(s => [s.id,s.name || s.id]));
      if (events.length) {
        render();
        // Export the displayed time window and filters, across all pages.
        params.delete("limit");
        params.delete("before");
        exportQuery = params.toString();
        el("audit-export").disabled = false;
      }
      else {
        const filtered = el("audit-period").value !== "30" || cursor || ["q","status","action","server_id"].some(k => params.has(k));
        if (filtered) message("没有符合筛选条件的记录","search","重置筛选",resetFilters);
        else message("最近 30 天暂无" + el("audit-tab-" + category).textContent + "记录","book-open");
      }
    } catch {
      if (!signal.aborted) message("日志加载失败，请重试。","circle-alert","重新加载",() => load(false));
    } finally {
      if (!signal.aborted) el("audit-refresh").disabled = false;
    }
  }

  function resetFilters() {
    el("audit-search").value = "";
    for (const id of ["period","server","action","status"]) el("audit-" + id).selectedIndex = 0;
    load();
  }
  function selectTab(name) {
    category = name;
    panel.dataset.category = name;
    for (const button of tabs) {
      const selected = button.dataset.auditTab === name;
      button.tabIndex = selected ? 0 : -1;
      button.setAttribute("aria-selected",String(selected));
      if (selected) el("audit-page").setAttribute("aria-labelledby",button.id);
    }
    const logs = name !== "devices";
    for (const id of ["archive","export","filters","retention"]) show("audit-" + id,logs);
    show("audit-revoke-others",!logs);
    show("audit-server",name !== "login");
    el("audit-search").placeholder = name === "login" ? "搜索地区、设备或登录关联码" : "搜索服务器、地区或关联码";
    el("audit-action").selectedIndex = 0;
    el("audit-server").selectedIndex = 0;
    options("audit-action",[]);
    options("audit-server",[]);
    resetFilters();
  }
  for (const button of tabs) button.onclick = () => selectTab(button.dataset.auditTab);
  el("audit-tabs").onkeydown = e => {
    let index = tabs.indexOf(e.target);
    if (index < 0) return;
    switch (e.key) {
      case "ArrowLeft": index--; break;
      case "ArrowRight": index++; break;
      case "Home": index = 0; break;
      case "End": index = tabs.length - 1; break;
      default: return;
    }
    e.preventDefault();
    const tab = tabs[(index + tabs.length) % tabs.length];
    tab.focus();
    tab.click();
  };
  el("audit-filters").onreset = e => { e.preventDefault(); resetFilters(); };
  el("audit-filters").onsubmit = e => { e.preventDefault(); load(); };
  el("audit-filters").onchange = e => { if (e.target.tagName === "SELECT") load(); };
  el("audit-search").oninput = e => {
    clearTimeout(debounce);
    query?.abort();
    el("audit-export").disabled = true;
    if (!e.isComposing) debounce = setTimeout(load,350);
  };
  el("audit-refresh").onclick = () => load();
  function turnPage(forward) {
    if (forward) cursors.push(next); else cursors.pop();
    load(false);
    panel.scrollIntoView({block:"start"});
  }
  el("audit-prev").onclick = () => turnPage(false);
  el("audit-next").onclick = () => turnPage(true);

  el("audit-export").onclick = async () => {
    if (!exportQuery) return;
    const {signal} = query;
    const button = el("audit-export");
    button.disabled = true;
    try {
      const res = await fetch("/api/audit/export.csv?" + exportQuery, {signal,cache:"no-store",redirect:"error"});
      if (signal.aborted || !state.loggedIn) return;
      if (res.status === 401) return showLogin(undefined,true);
      if (res.status === 413) return toast("结果超过 5,000 条，请缩小时间范围或增加筛选条件");
      if (!res.ok || !res.headers.get("content-type")?.startsWith("text/csv")) throw Error();
      const blob = await res.blob();
      if (signal.aborted || !state.loggedIn) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "featherprobe-" + category + "-" + time(end,true).slice(0,10) + ".csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href),1000);
      toast("已导出全部筛选结果，来源 IP 已脱敏");
    } catch {
      if (!signal.aborted) toast("导出失败，请稍后重试");
    } finally {
      if (!signal.aborted) button.disabled = false;
    }
  };

  const when = ts => ts ? time(ts,true) : "—";
  function deviceRow(device) {
    const {id, online, device:name, current, ip, method:how, created_at, last_seen} = device;
    const phone = /Android|iOS|iPhone|iPad/i.test(name);
    const symbol = phone
      ? '<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="2" width="14" height="20" rx="2.5"/><path d="M11 18h2"/></svg>'
      : pluginIcon("monitor",19);
    return `<li class="audit-device">
      <div class="audit-client"><i>${symbol}</i><div>${stack(name || "未知设备",label(method,how,"未知登录方式"))}</div></div>
      <div class="audit-presence">
        <span class="audit-badge" data-status="${online ? "success" : "inactive"}">${online ? "在线" : "离线"}</span>
      </div>
      <div class="audit-address">${stack(ip,locationText(device))}</div>
      <div class="audit-recent">${stack("最近活跃  " + when(last_seen),"登录时间  " + when(created_at))}</div>
      <div class="audit-device-action">${current ? '<span>本机</span>'
        : `<button class="btn" type="button" data-revoke="${esc(id)}" aria-haspopup="dialog" aria-label="下线 ${esc(name)} ${esc(ip)}">下线</button>`}</div>
    </li>`;
  }
  async function loadDevices(signal) {
    message("正在读取登录设备…","loader-circle");
    try {
      const data = await api("/api/devices",{signal,cache:"no-store",redirect:"error"});
      if (signal.aborted) return;
      devices = data.devices;
      const {available, enabled} = data.notifications;
      el("audit-notify").checked = !!enabled;
      el("audit-notify").disabled = !available;
      el("audit-notify-note").textContent = available
        ? "新设备或异地登录时，优先发给已绑定的 Telegram 登录账号。未绑定时使用通知里的个人私聊。"
        : "接收新设备和异地登录提醒，需先绑定个人账号或启用私聊通知。";
      show("audit-notify-setup",!available);
      el("audit-notify").parentElement.classList.toggle("hidden",!available);
      show("audit-notifications",true);
      el("audit-revoke-others").disabled = !devices.some(d => !d.current);
      if (!devices.length) return message("暂无有效登录","monitor");
      el("audit-content").innerHTML = `<div class="audit-device-head">
        <strong>有效登录 · ${devices.length}</strong><span>在线 ${devices.filter(d => d.online).length} · IP 已脱敏</span>
      </div><ul class="audit-devices" aria-label="登录设备">${devices.map(deviceRow).join("")}</ul>`;
    } catch {
      if (!signal.aborted) message("读取登录设备失败","circle-alert","重新加载",load);
    } finally {
      if (!signal.aborted) el("audit-refresh").disabled = false;
    }
  }
  function preferencesTab(tab) {
    dismiss();
    document.querySelector('[data-nav="settings"]').click();
    el("settings-tab-" + tab).click();
  }
  el("audit-notify-setup").onclick = () => preferencesTab("telegram");
  el("audit-notify").onchange = async e => {
    const control = e.target, enabled = control.checked;
    const {signal} = query;
    control.disabled = true;
    try {
      await api("/api/devices/notifications",{method:"PUT",signal,redirect:"error",body:JSON.stringify({enabled})});
      if (!signal.aborted) toast(enabled ? "已开启 Telegram 登录提醒" : "已关闭 Telegram 登录提醒");
    } catch (err) {
      if (signal.aborted) return;
      control.checked = !enabled;
      if (err.message === "telegram_unavailable") {
        toast("请先绑定 Telegram 个人账号或启用私聊通知");
        load();
      } else toast("登录提醒保存失败，请重试");
    } finally {
      if (!signal.aborted) control.disabled = false;
    }
  };

  function pair(key, val) {
    return `<dt>${esc(key)}</dt><dd>${esc(val)}</dd>`;
  }
  function openDetail(record) {
    current = record;
    el("audit-kind").textContent = el("audit-tab-" + category).textContent + "  ·  #" + record.id;
    el("audit-detail-title").textContent = label(actions,record.action);
    const rows = ["<dt>结果</dt><dd>" + badge(record) + "</dd>",
      pair(record.count > 1 ? "首次时间" : "发生时间",time(record.ts,true))];
    if (record.count > 1) rows.push(pair("末次时间",time(record.last_ts,true)),pair("合计",record.count + " 次"));
    rows.push(pair("操作者",label(actor,record.actor)));
    if (record.method) rows.push(pair("登录方式",label(method,record.method)));
    if (record.server_name) rows.push(pair("目标服务器",record.server_name));
    if (record.server_id) rows.push(pair("服务器 ID",record.server_id));
    if (record.device) rows.push(pair("设备",record.device));
    if (record.region || record.country) rows.push(pair("地区",locationText(record)));
    el("audit-summary").innerHTML = rows.join("");
    const detail = record.detail || {};
    const details = Object.keys(fields).filter(key => Object.hasOwn(detail,key) &&
      (detail[key] !== "" || key === "from" || key === "to")).map(key => pair(
        key === "seconds" && detail.plugin === "featherprobe-benchmark" ? "单项时长" : fields[key],
        fieldValue(record,key,detail[key])));
    if (record.trace) details.push(pair("登录关联码",record.trace));
    if (record.ref) details.push(pair(record.action === "session.revoke" ? "设备编号"
      : category === "terminal" ? "终端关联码" : "任务关联码",record.ref));
    el("audit-detail").innerHTML = details.join("");
    show("audit-origin",!!record.ip);
    mask();
    dialog.showModal();
    dialog.querySelector(".audit-body").scrollTop = 0;
  }
  el("audit-content").addEventListener("click",e => {
    const target = e.target.closest("[data-revoke]");
    if (target) return revoke(target.dataset.revoke);
    const row = e.target.closest("[data-audit-id]");
    if (!row || (!e.target.closest("button") && window.getSelection()?.isCollapsed === false)) return;
    const event = events.find(item => String(item.id) === row.dataset.auditId);
    if (event) openDetail(event);
  });

  function openControl(kind,title) {
    dismiss();
    el("audit-kind").textContent = kind;
    el("audit-detail-title").textContent = title;
    show("audit-origin",false);
    show("audit-description",true);
    dialog.showModal();
    dialog.querySelector(".audit-body").scrollTop = 0;
  }
  function revoke(id) {
    const device = devices.find(d => !d.current && d.id === id);
    if (!device && id !== "others") return;
    openControl("登录设备",device ? "下线这台设备" : "下线其他设备");
    el("audit-summary").innerHTML = device ? [
      pair("设备",device.device || "未知设备"), pair("来源 IP",device.ip || "—"),
      pair("地区",locationText(device)), pair("登录时间",when(device.created_at)),
      pair("最近活跃",when(device.last_seen)), pair("登录到期",when(device.expires)), pair("设备编号",device.id),
    ].join("") : pair("当前其他登录",devices.filter(d => !d.current).length + " 个");
    el("audit-description").textContent = (device ? "这台设备" : "除本机外的所有设备") +
      "将退出面板并断开终端连接，再次访问需要重新登录。";
    authorize("revoke",id,"下线");
  }
  el("audit-revoke-others").onclick = () => revoke("others");

  const archiveActions = {enable:"启用归档",disable:"停用归档",run:"立即归档"};
  function renderArchive(data,action) {
    const {configured,enabled,last,error,busy,next} = data;
    const stateText = !configured ? "未配置" : busy ? "归档中" : enabled ? "已启用" : "已停用";
    const rows = [pair("自动归档",stateText)];
    if (configured) {
      rows.push(pair("最近完成",last ? when(last.ts) : "暂无记录"));
      if (last) rows.push(pair("上次写入",last.rows + " 条日志 · " + last.files + " 个文件"));
      if (enabled) rows.push(pair("下次执行",next ? when(next) : "等待调度"));
      if (error) rows.push(pair("最近异常",label(reasons,error,"归档失败")));
    }
    el("audit-summary").innerHTML = rows.join("");
    const done = {run:"已提交归档任务。",enable:"已启用自动归档。",disable:"已停用自动归档。"};
    el("audit-description").textContent = (done[action] || "") + (configured
      ? "首次启用会回填现有日志，每天 UTC 00:00 增量归档。归档含完整来源 IP，加密后存入私有 R2。停用或面板清理 30 天前的日志时，R2 文件仍会保留。"
      : "请先绑定私有 R2 存储桶 AUDIT_ARCHIVE，并设置独立密钥 AUDIT_ARCHIVE_KEY。");
    for (const key of Object.keys(archiveActions)) {
      show("audit-archive-" + key,key === "disable" ? enabled : configured && (key === "enable" ? !enabled : enabled));
      el("audit-archive-" + key).disabled = busy && key !== "disable";
    }
    show("audit-archive-actions",true);
  }
  async function loadArchive() {
    openControl("日志审计","R2 加密归档");
    el("audit-description").textContent = "正在读取归档状态…";
    const {signal} = archiveQuery = new AbortController();
    try {
      const data = await api("/api/audit/archive",{signal,cache:"no-store",redirect:"error"});
      if (!signal.aborted) renderArchive(data);
    } catch {
      if (signal.aborted) return;
      el("audit-description").textContent = "归档状态加载失败，请重试。";
      for (const key of Object.keys(archiveActions)) show("audit-archive-" + key,false);
      show("audit-archive-actions",true);
    }
  }
  el("audit-archive").onclick = el("audit-archive-reload").onclick = loadArchive;
  for (const button of dialog.querySelectorAll("[data-archive]")) button.onclick = () => {
    const action = button.dataset.archive;
    show("audit-archive-actions",false);
    authorize("archive",action,archiveActions[action]);
  };

  // Clear full IPs on tab hide, dialog dismiss, session loss and timeout.
  // Never modify the masked row or retain a verification code in the DOM.
  function mask() {
    clearTimeout(hideTimer);
    hideTimer = null;
    verification?.abort();
    verification = null;
    el("audit-ip").textContent = current?.ip || "";
    el("audit-reveal").textContent = "查看完整 IP";
    el("audit-auth").reset();
    for (const id of ["auth","totp","telegram","setup","error"]) show("audit-" + id,false);
  }
  function dismiss() {
    current = null;
    mask();
    archiveQuery?.abort();
    archiveQuery = null;
    show("audit-archive-actions",false);
    show("audit-description",false);
    for (const id of ["detail-title","kind","summary","detail","description","auth-note","error"]) el("audit-" + id).replaceChildren();
    dialog.close();
  }
  function busy(on) {
    for (const id of ["code","verify","telegram"]) el("audit-" + id).disabled = on;
  }
  function fail(text) {
    el("audit-error").textContent = text;
    show("audit-error",true);
  }
  async function verify(telegram) {
    if (!verification || !dialog.open || el("audit-verify").disabled) return;
    const {signal,purpose,target} = verification;
    const code = el("audit-code").value.trim();
    el("audit-code").value = "";
    busy(true);
    show("audit-error",false);
    try {
      const device = purpose === "revoke" && devices.find(d => d.id === target);
      const proof = telegram ? await telegramUI.approve(purpose,target,{device}) : null;
      if (signal.aborted || (telegram && !proof)) return;
      const body = telegram ? {proof} : {totp:code};
      const path = purpose === "revoke" ? "/api/devices/revoke" : purpose === "archive"
        ? "/api/audit/archive" : "/api/audit/" + target + "/reveal";
      if (purpose === "revoke") body.id = target;
      if (purpose === "archive") body.action = target;
      const result = await api(path, {
        method:"POST", signal, cache:"no-store", redirect:"error",
        body:JSON.stringify(body),
      });
      if (signal.aborted || !dialog.open || !state.loggedIn) return;
      if (purpose === "revoke") {
        dismiss();
        toast(result.revoked ? "已下线 " + result.revoked + " 台设备" : "没有需要下线的设备");
        return load();
      }
      if (purpose === "archive") {
        mask();
        renderArchive(result,target);
        el("audit-archive-reload").focus();
        return;
      }
      if (document.hidden) { mask(); return; }
      if (!result.ip) throw Error("unavailable");
      show("audit-auth",false);
      el("audit-ip").textContent = result.ip;
      el("audit-reveal").textContent = "隐藏 IP";
      el("audit-reveal").focus();
      hideTimer = setTimeout(mask,30_000);
    } catch (e) {
      if (signal.aborted) return;
      fail(e.message === "rate_limited" ? "操作频繁，请稍后再试。"
        : ["verification_failed","invalid_totp","invalid_proof"].includes(e.message)
          ? "验证未通过，请重新授权或输入新的动态码。"
        : Object.hasOwn(reasons,e.message) ? reasons[e.message] + "，请刷新后重试。" : "操作失败，请重试。");
    } finally {
      if (!signal.aborted) busy(false);
    }
  }
  async function authorize(purpose,target,action) {
    const controller = new AbortController();
    const {signal} = controller;
    verification = {purpose,target,signal,abort:() => controller.abort()};
    if (purpose === "audit") el("audit-reveal").textContent = "取消";
    show("audit-auth",true);
    busy(true);
    el("audit-verify").textContent = "验证并" + action;
    el("audit-auth-note").textContent = "正在读取验证方式…";
    try {
      const conf = await api("/api/settings/telegram",{signal,cache:"no-store",redirect:"error"});
      if (signal.aborted) return;
      busy(false);
      const available = conf.enabled || conf.totp_enabled;
      el("audit-auth-note").textContent = !available
        ? "此操作需先开启两步验证或绑定 Telegram。"
        : purpose === "audit" ? "验证后仅显示这条记录的来源 IP，30 秒后自动隐藏。"
        : "请完成本次身份验证以" + action + "。";
      show("audit-totp",!!conf.totp_enabled);
      show("audit-telegram",!!conf.enabled);
      show("audit-setup",!available);
      el("audit-telegram").classList.toggle("primary",!conf.totp_enabled);
      el("audit-" + (conf.totp_enabled ? "code" : conf.enabled ? "telegram" : "setup")).focus();
    } catch {
      if (!signal.aborted) el("audit-auth-note").textContent = "无法读取验证方式，请取消后重试。";
    }
  }
  el("audit-reveal").onclick = () => verification ? mask() : authorize("audit",current.id,"查看");
  el("audit-auth").onsubmit = e => { e.preventDefault(); verify(false); };
  el("audit-telegram").onclick = () => verify(true);
  el("audit-setup").onclick = () => preferencesTab("security");
  el("audit-close").onclick = dismiss;
  dialog.oncancel = e => { e.preventDefault(); dismiss(); };
  dialog.onclose = () => { if (!dialog.open) dismiss(); };
  document.addEventListener("visibilitychange",() => { if (document.hidden && hideTimer) mask(); });
  window.addEventListener("pagehide",dismiss);

  function close() {
    query?.abort();
    clearTimeout(debounce);
    dismiss();
    events = [];
    devices = [];
    exportQuery = null;
    el("audit-notify").checked = false;
    show("audit-notifications",false);
    cursors = [];
    el("audit-search").value = "";
    el("audit-content").replaceChildren();
    for (const id of ["action","server"]) {
      el("audit-" + id).selectedIndex = 0;
      options("audit-" + id,[]);
    }
  }
  return {open: () => selectTab("login"),close,refreshDevices:() => { if (category === "devices") load(); }};
})();
