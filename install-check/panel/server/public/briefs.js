"use strict";

// Both previews stay in the signed-in panel. Only a deliberate Copy writes
// text. Never include raw plugin fields, parameters, addresses or log messages.
const nodeBriefs = (() => {
  const checks = [
    {id:"featherprobe-ipquality", label:"IP 质量", hint:"查看出口风险分与多家来源的分类"},
    {id:"featherprobe-backtrace", label:"回程线路", hint:"检查运营商线路与末跳可达性"},
    {id:"featherprobe-media", label:"服务可达性", hint:"检测流媒体和 AI 服务的公开页面"},
    {id:"featherprobe-benchmark", label:"硬件测评", hint:"跑分与可选测速，逐次确认用量"},
  ];
  const metrics = {cpu:"CPU", memory:"内存", disk:"磁盘", offline:"节点离线"};

  function action(server, plugin, info = pluginInfo(server,plugin)) {
    if (info.current) {
      if (!server.online) return ["历史报告","runner"];
      if (info.ready) return ["检测与报告","runner"];
      return [info.managed ? "去启用" : "查看详情","runner"];
    }
    if (!server.online) return ["节点离线"];
    if (info.waiting) return ["等待上报"];
    if (!pluginListed(plugin)) return ["暂未上架"];
    if (info.needsUpgrade) return ["升级说明","help"];
    if (info.action) return [info.action === "install" ? "去安装" : "去更新","store"];
    if (!info.unsupported && !info.badArch && !info.mismatch && !info.authorized) return ["授权说明","help"];
    return [info.label,"store"];
  }

  function checklist(server) {
    if (!pluginDirectory.size) return "";
    const items = checks.flatMap(check => {
      const plugin = nodePlugin(server,check.id);
      if (!plugin) return [];
      const info = pluginInfo(server,plugin);
      if (!info.entry && !pluginListed(plugin)) return [];
      const [label,target] = action(server,plugin,info);
      return [`<div class="brief-item">
        ${pluginLogo(plugin,32)}
        <div><b>${check.label}</b><p>${check.hint}</p></div>
        <button type="button" data-brief-plugin="${check.id}" aria-label="${check.label} · ${esc(label)}" ${target ? "" : "disabled"}>
          ${esc(label)}${target ? pluginIcon("chevron-right",15) : ""}
        </button>
      </div>`];
    });
    if (!items.length) return "";
    return `<section class="brief-checks" aria-labelledby="brief-check-title">
      <header><h3 id="brief-check-title">VPS 验机清单</h3>
        <button type="button" class="btn" id="brief-preview" aria-haspopup="dialog">${pluginIcon("copy",16)}预览验机摘要</button></header>
      <p>按需选择检测。摘要只读取已有报告，不会启动任务。</p>
      <div class="brief-list">${items.join("")}</div>
    </section>`;
  }

  // Summaries are deliberately pinned to known semantics, including units.
  function summarize(plugin, rows) {
    const number = n => Number(n.toFixed(2));
    if (plugin.id === "featherprobe-ipquality" && plugin.version === "0.1.0") {
      const summary = rows.find(r => r.kind === "summary");
      const labels = {risk:"高风险",notice:"需要关注",ok:"正常",unavailable:"无法判断"};
      if (!summary || !Object.hasOwn(labels,summary.status)) return;
      const score = summary.value;
      const conflict = summary.status === "notice" && Number.isFinite(score) && score < 40;
      return labels[summary.status] + (conflict ? "（来源分类有分歧）" : "") +
        (Number.isFinite(score) ? "，ScoreIP 风险分 " + number(score) : "，未取得 ScoreIP 分数");
    }
    if (plugin.id === "featherprobe-backtrace" && plugin.version === "0.2.0") {
      const targets = new Set(rows.map(r => r.target));
      const reached = new Set(rows.filter(r => r.status === "reached").map(r => r.target));
      const paths = new Set(rows.filter(r => r.status === "hop" && Object.hasOwn(returnNetworks,r.line) &&
        returnNetworks[r.line][0] === r.asn && r.address !== returnDestinations[r.target]?.[1]).map(r => r.target));
      return `${reached.size}/${targets.size} 个目标到达末跳，${paths.size} 条路径识别出骨干网` +
        (targets.size > reached.size ? "（未到达可能受 ICMP 限制）" : "");
    }
    if (plugin.id === "featherprobe-media" && plugin.version === "0.1.0") {
      const count = key => rows.filter(r => r.status === key).length;
      const labels = {reachable:"可达",restricted:"受限",unknown:"无法确认",network_error:"网络异常"};
      const parts = Object.entries(labels).filter(([key]) => count(key))
        .map(([key,label]) => label + " " + count(key) + " 项");
      if (parts.length) return "公开页面" + parts.join("，") + "（按服务和 IP 版本计，不代表可播放）";
      return;
    }
    if (plugin.id === "featherprobe-benchmark" && ["0.1.0","0.2.0"].includes(plugin.version)) {
      const parts = [];
      for (const [kind,name,unit] of [
        ["cpu_score","单核","分"], ["memory_mib_s","内存","MiB/s"], ["disk_write_mib_s","写盘","MiB/s"],
        ["download_mbps","Cloudflare 下载","Mbps"], ["upload_mbps","上传","Mbps"],
      ]) {
        const row = rows.find(r => r.kind === kind && r.status === "ok" && r.rank === 0);
        if (Number.isFinite(row?.value)) parts.push(name+" "+number(row.value)+" "+unit);
      }
      return parts.length ? parts.join("，") + "（仅本次环境）" : "没有可比较的读数";
    }
  }

  function resultLine(server, plugin, run) {
    if (run === null) return "暂无报告";
    if (run?.server_id !== server.id || run.plugin !== plugin.id) return "无法核对记录";
    if (!run.finished_at) return "检测中";
    if (run.status !== "succeeded") return run.status === "cancelled" ? "最近一次已取消" : "最近一次未成功";
    const report = run.report;
    if (report?.plugin !== plugin.id || run.version !== plugin.version || report.version !== plugin.version ||
        run.schema_version !== plugin.schema_version || report.schema_version !== plugin.schema_version ||
        (run.descriptor_sha256 ?? null) !== (plugin.descriptor_sha256 ?? null) ||
        !Array.isArray(report.results) || !report.results.length || !Number.isSafeInteger(report.checked_at_ms))
      return "请在原报告中核对版本和数据";
    let summary = summarize(plugin,report.results);
    if (!summary && (plugin.id === "featherprobe-media" && mediaLabels.hasEvidence(plugin.version) ||
        plugin.id === "featherprobe-ipquality" && plugin.version === "0.2.0" ||
        plugin.id === "featherprobe-benchmark" && ["0.3.0","0.4.0"].includes(plugin.version))) {
      // The newer formats share the same reviewed, redacted fields as the checkup export.
      const {shared} = checkupReport.summarize(plugin,run);
      summary = shared?.map(([key,value]) => key + " " + value).join("，");
    }
    if (!summary) return "请查看原报告";
    const historical = !run.fresh || !(run.expires_at > Date.now()) || !pluginInfo(server,plugin).ready;
    return {summary, stamp:`${historical ? "历史结果" : "检测时间"} · ${fmtDateTime(report.checked_at_ms)} · v${plugin.version}`};
  }

  function alertFacts(event, now = Date.now()) {
    const recovery = event.type === "recovery";
    const active = event.status === "active";
    const metric = recovery ? event.metric : event.type;
    const offline = metric === "offline";
    const name = Object.hasOwn(metrics,metric) ? metrics[metric] : "指标";
    const removed = !recovery && !state.servers.has(event.server_id);
    const status = removed ? "节点已移除" : active ? "进行中" : "已恢复";
    const title = offline ? (recovery ? "节点恢复在线" : name) : name + (recovery ? "恢复" : " 超阈值");
    const duration = active ? now - event.started_at : event.duration_ms;
    const readings = [];
    if (Number.isFinite(event.value)) readings.push(name + " " + event.value.toFixed(1) + "%");
    if (Number.isFinite(event.threshold)) readings.push("阈值 " + event.threshold + "%");
    if (!recovery && Number.isFinite(event.peak_value) && event.peak_value !== event.value)
      readings.push("峰值 " + event.peak_value.toFixed(1) + "%");
    const value = offline ? (removed ? "无后续连接信息" : active ? "Agent 连接中断，已超过离线宽限" : "Agent 已重新连接")
      : readings.join(" · ") || "暂无读数";
    const label = offline ? "连接状态" : active || removed ? "最近记录" : "恢复时读数";
    const timeLabel = recovery ? "恢复时间" : "发生时间";
    const time = fmtDateTime(event.started_at);
    const end = !recovery && event.recovered_at ? fmtDateTime(event.recovered_at) : null;
    return {title,status,duration,value,label,timeLabel,time,end,endLabel:removed ? "结束时间" : "恢复时间"};
  }

  function alertText(event) {
    const now = Date.now(), facts = alertFacts(event,now);
    const active = event.status === "active";
    return [
      "FeatherProbe · " + facts.title + " · " + facts.status,
      facts.label + "  " + facts.value,
      facts.timeLabel + " " + facts.time,
      facts.end && facts.endLabel + " " + facts.end,
      "持续 " + fmtDurationMs(facts.duration),
      active && event.last_seen_at && "最近记录时间 " + fmtDateTime(event.last_seen_at),
      "面板快照 " + fmtDateTime(now) + " " + Intl.DateTimeFormat().resolvedOptions().timeZone,
    ].filter(Boolean).join("\n");
  }

  let current;
  function close() {
    current?.abort();
    current = null;
    const dialog = $("brief-dialog");
    if (dialog.open) dialog.close();
    $("brief-text").textContent = $("brief-status").textContent = "";
    $("brief-name").onchange = null;
    $("brief-name").checked = false;
  }

  function preview(title, hint) {
    close();
    current = new AbortController();
    $("brief-title").textContent = title;
    $("brief-hint").textContent = hint;
    $("brief-identity").hidden = true;
    $("brief-copy").disabled = true;
    $("brief-dialog").showModal();
    return current.signal;
  }

  async function inspect(server) {
    const signal = preview("验机摘要","汇总已安装且版本匹配的插件。已隐藏节点名称、IP 和逐跳明细。");
    $("brief-status").textContent = "正在读取报告…";
    const lines = await Promise.all(checks.map(async check => {
      const plugin = nodePlugin(server,check.id);
      if (!plugin) return;
      const info = pluginInfo(server,plugin);
      if (!info.current) return;
      let line;
      try {
        const path = "/api/servers/" + encodeURIComponent(server.id) + "/plugin-runs?plugin=" + encodeURIComponent(plugin.id);
        const {latest} = await api(path,{signal,cache:"no-store",redirect:"error"});
        line = resultLine(server,plugin,latest);
      } catch { line = "读取失败，请重新预览"; }
      const text = line.stamp ? line.summary + "\n" + line.stamp : line;
      return {text:check.label + " · " + text,hasReport:!!line.stamp};
    }));
    if (signal.aborted) return;
    const available = lines.filter(Boolean);
    const count = available.filter(item => item.hasReport).length;
    $("brief-text").textContent = available.length
      ? ["FeatherProbe · VPS 验机摘要 · " + Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...available.map(item => item.text)].join("\n\n")
      : "尚无可汇总的插件。请核对清单中的安装状态和 Agent 版本，完成检测后再来预览。";
    $("brief-status").textContent = count ? `已汇总 ${count} 项报告` : "暂无可复制的检测结果";
    $("brief-copy").disabled = !count;
  }

  function handoff(event) {
    preview("告警交接摘要","默认隐藏服务器名，省略分组、告警原文和面板链接。");
    const text = alertText(event);
    const toggle = $("brief-name");
    $("brief-identity").hidden = !event.server_name;
    $("brief-copy").disabled = false;
    toggle.onchange = () => {
      $("brief-text").textContent = text + (toggle.checked ? "\n服务器 " + event.server_name : "");
      $("brief-status").textContent = toggle.checked ? "请核对名称中的敏感信息" : "";
    };
    toggle.onchange();
  }

  function bind() {
    $("brief-dialog").addEventListener("close",() => { if (!$("brief-dialog").open) close(); });
    $("brief-close").onclick = close;
    $("brief-copy").onclick = async () => {
      const request = current, body = $("brief-text"), text = body.textContent;
      if (!request || !text) return;
      try {
        await navigator.clipboard.writeText(text);
        if (current === request && text === body.textContent) $("brief-status").textContent = "已复制摘要";
      } catch {
        if (current !== request || text !== body.textContent) return;
        getSelection()?.selectAllChildren(body);
        $("brief-status").textContent = "无法自动复制，请手动复制上方内容";
      }
    };
    $("d-plugin-panel").addEventListener("click",event => {
      const node = state.servers.get(state.detailId);
      if (!node) return;
      if (event.target.closest("#brief-preview")) return inspect(node);
      const id = event.target.closest("[data-brief-plugin]")?.dataset.briefPlugin;
      if (!id) return;
      const plugin = nodePlugin(node,id);
      if (!plugin) return;
      const [,target] = action(node,plugin);
      if (target === "runner") openPluginRunner(node.id,id);
      else if (target) openPluginStore(node.id,id,target === "help");
    });
    for (const list of [$("alerts-list"),$("d-alerts-list")]) list.addEventListener("click",event => {
      const button = event.target.closest("[data-brief-alert]");
      if (!button) return;
      const alert = state.alerts.find(a => String(a.id) === button.dataset.briefAlert);
      if (alert) handoff(alert);
    });
  }
  return {bind,close,checklist,alertFacts};
})();
