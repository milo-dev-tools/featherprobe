"use strict";

// Shared display labels used by the private runner and standalone report.
const mediaLabels = (() => {
  const names = { netflix:"Netflix", disneyplus:"Disney+", youtube_premium:"YouTube Premium",
    prime_video:"Prime Video", hbo_max:"HBO Max", spotify:"Spotify", tiktok:"TikTok",
    chatgpt:"ChatGPT", claude:"Claude", gemini:"Gemini" };
  const statuses = {
    reachable:["可达", "circle-check"], restricted:["受限", "circle-minus"],
    unknown:["无法确认", "circle-help"], network_error:["网络异常", "circle-alert"],
  };
  const sources = { request_country:"请求国家", page_locale:"页面语言", page_gl:"页面地区",
    app_context:"应用上下文", url_locale:"网址地区" };
  const reasons = {
    title_metadata:"识别到影片信息", premium_page:"识别到 Premium 页", login_page:"登录页", public_page:"公开页面",
    no_address:"无可用解析地址", timeout:"请求超时", tls_error:"TLS 连接失败", connection_failed:"连接失败",
    challenge:"需要安全验证", redirect:"跳转未确认", body_read_failed:"读取失败", region_redirect:"跳转到地区限制页",
    rate_limited:"请求过于频繁", server_error:"服务异常", http_451:"因法规限制访问", region_error:"地区错误码",
    disney_error_73:"地区错误码 73", region_title:"页面提示地区限制", access_denied:"访问被拒绝",
    authentication_required:"需要登录", http_error:"HTTP 错误", empty_response:"响应为空", unrecognized_page:"未识别页面",
  };
  return { names, statuses, sources, reasons };
})();

const pluginUnits = {ms:"ms",s:"秒",min:"分钟",bytes:"B",pct:"%",count:"次"};
const pluginStatusLabels = {
  ok:"正常", notice:"需要关注", risk:"高风险", unavailable:"暂无数据",
  running:"运行中", empty:"空", partial:"部分完成", failed:"失败",
  hop:"中间跳", reached:"已到达目标", timeout:"超时", unreachable:"不可达",
  refused:"连接被拒绝", unknown:"无法确认",
};

// The signed positive/negative sets still drive alerts. Use a separate
// presentation scale so a notice and a high-risk result never look alike.
function reportStatus(value,view) {
  if (value == null) return {text:"暂无数据",tone:"neutral"};
  const positive = view.positive.includes(value), negative = view.negative.includes(value);
  const text = Object.hasOwn(pluginStatusLabels,value) ? pluginStatusLabels[value] : String(value);
  const tone = positive ? "success" : value === "notice" || value === "partial" ? "warning" :
    negative ? "danger" : "neutral";
  return {text,tone};
}

const reportKinds = {
  "nodepulse-ipquality":{
    summary:"IP 质量综合评估", ip_v4:"IPv4 出口", ip_v6:"IPv6 出口",
    scoreip_v4:"ScoreIP · IPv4", scoreip_v6:"ScoreIP · IPv6",
    ip99_v4:"IP99 · IPv4", ip99_v6:"IP99 · IPv6",
    ffraud_v4:"FFraud · IPv4", ffraud_v6:"FFraud · IPv6", ipto_v4:"ipto · IPv4", ipto_v6:"ipto · IPv6",
  },
  "nodepulse-docker":{
    summary:"容器概况", containers:"容器总数", running:"运行中", empty:"无进程容器",
    memory_total_mib:"内存用量", dockerd:"Docker 服务", alert:"告警", container:"容器",
  },
  "nodepulse-security":{
    overall:"安全巡检概况", ssh_failed:"SSH 登录失败", ssh_sources:"失败登录来源", ssh_top:"失败登录来源排名",
    listen_total:"监听总数", listen_any:"全接口监听", listen_truncated:"监听列表截断", listen_port:"监听端口",
    root_processes:"root 进程", proc_total:"进程总数", proc_truncated:"进程列表截断",
    uid0_accounts:"UID 0 账户", login_shell_accounts:"可登录账户", updates:"安全更新", firewall:"防火墙",
  },
};
function reportKind(plugin,value) {
  const names = reportKinds[plugin.id];
  if (names && Object.hasOwn(names,value)) return names[value];
  return value === "summary" ? "综合评估" : value === "overall" ? "总体情况" : value;
}

// Retain the full key for validation and storage. A zero is meaningful when
// rank is the only key or the same item actually has multiple ranked rows.
function reportKeys(plugin,rows) {
  const {fields,row_key:keys} = plugin.report;
  if (keys.length < 2 || !keys.includes("rank") || fields.rank.type !== "integer" ||
      fields.rank.minimum !== 0 || fields.rank.maximum !== 0 ||
      plugin.views.some(v=>v.field==="rank" || v.x==="rank" || v.y==="rank" ||
        (v.type==="table" && v.columns.length===1 && v.columns[0]==="rank"))) return keys;
  return rows.every(row=>row.rank===0) ? keys.filter(k=>k!=="rank") : keys;
}

function reportCellLabel(plugin,row,key) {
  const field = plugin.report.fields[key], value = row[key];
  if (plugin.id === "nodepulse-ipquality" && key === "value" && value == null &&
      /^(ip|ipto)_v[46]$/.test(row.kind)) return "—";
  if (key === "kind" && field.type === "enum") return reportKind(plugin,value);
  if ((key === "status" && field.type === "enum" ||
       key === "label" && plugin.id === "nodepulse-security" && row.kind === "overall" && value === row.status) &&
      Object.hasOwn(pluginStatusLabels,value)) return pluginStatusLabels[value];
}

// Explain the published 0.1.0 decision, never recompute a verdict from
// unrelated provider scores. A shared snapshot may omit both text fields.
function ipQualityDisplay(plugin,rows,hidden=[]) {
  if (plugin.id !== "nodepulse-ipquality" || plugin.version !== "0.1.0") return;
  const kinds = Object.keys(reportKinds[plugin.id]);
  const byKind = new Map(rows.map(r=>[r.kind,r]));
  if (rows.length !== kinds.length || !kinds.every(k=>byKind.get(k)?.rank===0) ||
      !plugin.views.some(v=>v.type==="status" && v.field==="status") ||
      hidden.some(k=>k!=="label" && k!=="detail")) return;
  const summary = byKind.get("summary");
  const score = summary.value;
  const primary = byKind.get("scoreip_v4").value != null ? byKind.get("scoreip_v4") : byKind.get("scoreip_v6");
  const detail = hidden.includes("detail") ? "" : summary.detail;
  const details = rows.filter(r=>r!==summary);
  const reasons = [];
  if (summary.status === "unavailable") {
    reasons.push(["ip_v4","ip_v6"].every(k=>byKind.get(k).status==="unavailable")
      ? "未能获取 IPv4 或 IPv6 出口地址。" : "已获取出口地址，但各来源均未返回可用的质量数据。");
  } else if (summary.status === "risk") {
    reasons.push("ScoreIP 风险分达到高风险阈值（70 分）。");
  } else if (summary.status === "notice") {
    if (score == null) reasons.push("未取得 ScoreIP 分数，无法按分数判断风险。");
    else if (score >= 40) reasons.push("ScoreIP 风险分达到关注阈值（40 分）。");
    // Below 40, a same-family disagreement is the only remaining trigger.
    const conflicts = ["IPv4","IPv6"].filter(f=>detail?.includes(f+" 分类分歧"));
    if (!reasons.length || conflicts.length) {
      const subject = conflicts.length ? " "+conflicts.join(" 和 ")+" 出口" : "同一出口 IP ";
      reasons.push("不同来源对"+subject+"的分类不一致。");
    }
  } else if (summary.status === "ok") {
    reasons.push("ScoreIP 风险分低于 40 分，未发现分类分歧。");
  } else return;
  const risks = details.filter(r=>r!==primary && r.status==="risk").map(r=>reportKind(plugin,r.kind));
  if (risks.length) reasons.push(risks.join("、")+" 提示高风险，请查看明细。");
  return {summary,detail,reason:reasons.join(""),score,details,
    family:primary.kind==="scoreip_v4" ? "IPv4" : "IPv6"};
}

// Used by both the private runner and redacted snapshots. Never recover
// hidden notes or assume an unavailable metric measured zero.
function benchmarkDisplay(plugin,rows,hidden = [],items) {
  const legacy = plugin.version === "0.1.0";
  if (plugin.id !== "nodepulse-benchmark" || (!legacy && plugin.version !== "0.2.0") || hidden.some(k => k !== "note")) return;
  const hardware = {
    total_score:["综合分","分","gauge"], cpu_score:["CPU 单核","分","cpu"], cpu_ops:["CPU 运算","ops/s"],
    memory_mib_s:["内存带宽","MiB/s","activity"], disk_write_mib_s:["磁盘写入","MiB/s","hard-drive"],
    disk_read_mib_s:["磁盘读取","MiB/s"], cores:["逻辑核心","核"], mem_total_mib:["总内存","MiB"],
    disk_file_mib:["临时文件","MiB"],
  };
  const network = {
    download_mbps:["下载速度","Mbps","download"], upload_mbps:["上传速度","Mbps","arrow-up-from-line"],
    download_peak_mbps:["下载峰值","Mbps"], upload_peak_mbps:["上传峰值","Mbps"],
    latency_ms:["延迟","ms","clock-3"], jitter_ms:["抖动","ms","activity"],
    download_bytes:["实际下载",""], upload_bytes:["实际上传",""], ip_version:["测速协议",""],
  };
  const labels = {...hardware,...(legacy ? {network:["网络测速",""]} : network)};
  const fixed = rows.filter(r => r.rank === 0);
  const byKind = new Map(fixed.map(r => [r.kind,r]));
  if (fixed.length !== Object.keys(labels).length || byKind.size !== fixed.length ||
      fixed.some(r => !Object.hasOwn(labels,r.kind))) return;
  const samples = [];
  if (!legacy) {
    for (const [kind,caption] of [["download_sample","下载分段速度（Mbps）"],["upload_sample","上传分段速度（Mbps）"]]) {
      const data = rows.filter(r => r.kind === kind);
      if (data.length > 5 || data.some((r,i) => r.rank !== i+1 || !Number.isFinite(r.value))) return;
      if (data.length) samples.push({data,caption});
    }
  }
  if (fixed.length + samples.reduce((size,s) => size + s.data.length,0) !== rows.length) return;

  // Snapshots deliberately omit run parameters and may suppress all notes.
  // Only infer a measurement from a visible row, including a zero byte count.
  const group = kind => Object.hasOwn(network,kind) ? "network" :
    kind.startsWith("cpu_") ? "cpu" : kind.startsWith("memory_") ? "memory" :
    kind.startsWith("disk_") ? "disk" : null;
  const selected = new Set(Array.isArray(items) ? items : fixed.filter(r =>
    r.value != null || (!hidden.includes("note") && r.note && r.note !== "not_selected")
  ).map(r => group(r.kind)).filter(Boolean));
  const measuredNetwork = !legacy && selected.has("network");
  const measuredHardware = !measuredNetwork || ["cpu","memory","disk"].some(k => selected.has(k));
  const details = legacy ? fixed : fixed.filter(r => {
    const key = group(r.kind);
    return key === "network" ? measuredNetwork : key ? selected.has(key) : measuredHardware;
  });
  const highlights = measuredNetwork ? ["download_mbps","upload_mbps","latency_ms",measuredHardware ? "total_score" : "jitter_ms"] :
    ["total_score","cpu_score","memory_mib_s","disk_write_mib_s"];
  const megaBytesPerSec = mbps => Number((mbps / 8).toFixed(3))+" MB/s";
  const cards = highlights.filter(kind => details.includes(byKind.get(kind))).map(kind => {
    const [title,unit,icon] = labels[kind];
    const row = byKind.get(kind);
    const name = row.status === "partial" ? title+"（部分）" : title;
    const suffix = unit === "Mbps" && row.value != null ? unit+" · "+megaBytesPerSec(row.value) : unit;
    return {name,value:row.value ?? "—",unit:row.value == null ? "" : suffix,icon};
  });
  const notes = {not_selected:"未选择",alloc_failed:"内存分配失败",unavailable:"无法测量",timeout:"测量超时，请稍后重试",
    insufficient_space:"可用空间不足",space_unknown:"无法确定可用空间",invalid_scratch:"临时文件无效",
    create_failed:"临时文件创建失败",cleanup_failed:"临时文件清理失败",write_failed:"写入失败",
    sync_failed:"落盘失败",read_failed:"读取失败",verify_failed:"读取校验失败",
    invalid_params:"测速参数无效，请检查流量上限和协议",dns_failed:"无法解析测速域名，请检查节点 DNS",
    no_public_address:"所选协议没有可用的公网地址，请尝试自动选择",tls_error:"HTTPS 握手失败，请检查节点时间和证书",
    connection_failed:"无法连接测速服务，请检查节点网络和出站 HTTPS",http_error:"测速服务返回错误，请稍后重试",
    rate_limited:"测速服务限流，请稍后重试",redirect:"测速服务发生重定向，已停止请求",
    invalid_response:"测速响应无效，请稍后重试",body_length:"收到的数据量与预期不符",stream_failed:"传输中断，请检查节点网络"};
  const bytes = n => n < 1024 ? n+" B" : n < 1048576 ? +(n/1024).toFixed(2)+" KiB" : +(n/1048576).toFixed(2)+" MiB";
  const text = (r,k) => {
    if (k === "kind") return labels[r.kind][0];
    if (k === "value" && r.value != null) {
      if (r.kind === "ip_version") return "IPv"+r.value;
      if (r.kind.endsWith("_bytes")) return bytes(r.value);
      if (r.kind.endsWith("_mbps")) return r.value+" Mbps · "+megaBytesPerSec(r.value);
      return [r.value,labels[r.kind][1]].filter(Boolean).join(" ");
    }
    if (k === "note" && !hidden.includes(k) && Object.hasOwn(notes,r.note)) return notes[r.note];
  };
  const skipped = r => r.status === "unavailable" && (r.kind === "network" || (!hidden.includes("note") && r.note === "not_selected"));
  const caveats = [];
  if (measuredNetwork) {
    const down = byKind.get("download_bytes").value, up = byKind.get("upload_bytes").value;
    const total = down != null && up != null ? "上下行实际传输 "+bytes(down+up)+"，不含协议开销。" : "";
    caveats.push("单连接测速至 speed.cloudflare.com（自动就近）。"+total+"结果仅代表节点到 Cloudflare 的线路，不计入硬件综合分。");
    if (!samples.length && byKind.get("download_mbps").value == null && byKind.get("upload_mbps").value == null)
      caveats.push("本次未取得有效速度数据。");
  }
  if (legacy || measuredHardware) caveats.push("分数受 CPU 配额与当前负载影响。");
  if (legacy || selected.has("disk")) caveats.push("磁盘项只反映临时目录的读写速度，可能受内存文件系统或页缓存影响。");
  return {cards,text,skipped,caveat:caveats.join(""),samples,details};
}

// v1.1 views come from the catalog only. Rows supply plain values, never markup,
// URLs, class names or callbacks. The Hub checks the full signed field contract.
function pluginReportViews(plugin, run) {
  const {fields, row_key:keys, min_rows, max_rows, coverage} = plugin.report;
  const rows = run.report.results;
  const {views} = plugin;
  const fail = () => { throw new Error("invalid_report"); };
  if (!Array.isArray(rows) || rows.length < min_rows || rows.length > max_rows || rows.length > 512 ||
      !Array.isArray(views) || views.length > 8 || !views.some(v => v.type === "table")) fail();
  const names = Object.keys(fields);
  if (coverage) {
    const selected = run.params[coverage.parameter];
    if (!Array.isArray(selected) || selected.length !== rows.length ||
        rows.some((row,i) => String(row[coverage.field]) !== selected[i])) fail();
  }
  const seen = new Set();
  for (const row of rows) {
    if (!row || Object.keys(row).length !== names.length) fail();
    for (const key of names) {
      if (!Object.hasOwn(row,key)) fail();
      const value = row[key], field = fields[key];
      const valid = value === null ? field.nullable === true :
        field.type === "enum" ? field.choices.includes(value) :
        field.type === "boolean" ? typeof value === "boolean" :
        field.type === "string" ? typeof value === "string" && [...value].length <= field.max_length :
        (field.type === "integer" ? Number.isSafeInteger(value) : Number.isFinite(value)) &&
          value >= field.minimum && value <= field.maximum;
      if (!valid) fail();
    }
    const id = JSON.stringify(keys.map(k => row[k]));
    if (seen.has(id)) fail();
    seen.add(id);
  }
  if (plugin.id === "nodepulse-load" && plugin.version === "0.2.0") return diagnosticReport(rows,run.params);
  if (plugin.id === "nodepulse-backtrace") return returnPathReport(rows,run.params,fail);
  if (!rows.length) return '<div class="pr-empty">检测完成，没有符合条件的记录。</div>';
  const benchmark = benchmarkDisplay(plugin,rows,[],run.params?.items);
  const quality = ipQualityDisplay(plugin,rows);
  const visibleKeys = reportKeys(plugin,rows);

  const unit = key => pluginUnits[fields[key].unit] || "";
  const title = key => quality && key==="label" ? "IP / 分类" :
    fields[key].label + (unit(key) ? "（" + unit(key) + "）" : "");
  const display = value => value === null ? "暂无数据" : value === true ? "是" : value === false ? "否" : String(value);
  const cell = (row,key) => reportCellLabel(plugin,row,key) ?? display(row[key]);
  const measured = (row,key) => cell(row,key) + (row[key] !== null && unit(key) ? " " + unit(key) : "");
  const status = (row,view) => {
    const value = row[view.field];
    if (benchmark?.skipped(row)) return '<span class="pr-tag pr-neutral">未测</span>';
    const {tone,text} = reportStatus(value,view);
    const [style,glyph] = {success:["good","circle-check"],warning:["warning","circle-alert"],
      danger:["bad","circle-alert"],neutral:["neutral","circle-minus"]}[tone];
    return `<span class="pr-tag pr-${style}">${pluginIcon(glyph,14)}${esc(text)}</span>`;
  };

  // Keep all metrics and status values for one key together. No aggregation.
  const summaries = views.filter(v => v.type === "metric" || v.type === "status");
  const summariesHtml = quality ? `<section class="pr-quality">
    <div><header><strong>${esc(reportKind(plugin,"summary"))}</strong>${status(quality.summary,summaries.find(v=>v.field==="status"))}</header>
      <p>${esc(quality.reason)}</p>${quality.detail ? `<small>${esc(quality.detail)}</small>` : ""}</div>
    <div class="pr-quality-score"><small>ScoreIP${quality.score == null ? "" : " · "+quality.family}</small>
      <b>${quality.score == null ? "暂无数据" : esc(quality.score)+" 分"}</b></div>
    </section>` : benchmark ? `<div class="pr-highlights">${benchmark.cards.map(c =>
    `<section class="pr-highlight"><strong>${esc(c.name)}</strong><div class="pr-metric"><b>${esc(c.value)}</b>${esc(c.unit)}</div></section>`).join("")}</div>
    <p class="pr-note">${esc(benchmark.caveat)}</p>` : summaries.length ? `<div class="pr-highlights">${rows.map(row => {
    const heading = visibleKeys.filter(k=>!(k==="rank" && row.rank===0 && keys.includes("kind") &&
      Object.hasOwn(reportKinds,plugin.id)))
      .map(key => measured(row,key)).join(" · ");
    return `<section class="pr-highlight"><strong>${esc(heading)}</strong>
      ${summaries.map(v => `<div class="pr-${v.type}"><span>${esc(fields[v.field].label)}</span>
        ${v.type === "status" ? status(row,v) : `<b>${esc(measured(row,v.field))}</b>`}</div>`).join("")}</section>`;
  }).join("")}</div>` : "";

  const table = ({columns}) => {
    if (benchmark || visibleKeys.length !== keys.length) columns = columns.filter(k => k !== "rank");
    if (!columns.length) return "";
    const headings = columns.map(key => esc(title(key)));
    const badges = columns.map(key => views.find(v => v.type === "status" && v.field === key));
    return `<div class="pr-scroll"><table class="pr-table" style="--columns:${columns.length}">
      <thead><tr>${headings.map(h => `<th scope="col">${h}</th>`).join("")}</tr></thead>
      <tbody>${(benchmark?.details || quality?.details || rows).map(row => `<tr>${columns.map((key,i) =>
        `<td data-field="${headings[i]}">${badges[i] ? status(row,badges[i]) : esc(benchmark?.text(row,key) ?? cell(row,key))}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div>`;
  };

  function chart({x,y,style,data=rows,caption=title(y) + " · " + title(x)}) {
    const values = data.map(row => row[y]).filter(value => value !== null);
    if (!values.length) return `<figure class="pr-chart"><figcaption>${esc(caption)}</figcaption>暂无数据</figure>`;
    if (!values.every(Number.isFinite)) fail();
    // Zero is an explicit baseline, including for negative and all-zero data.
    const low = Math.min(0,...values), span = Math.max(0,...values) - low || 1;
    const height = value => (value-low) / span * 100;
    const zero = height(0), line = style === "line";
    let path = "", connect = false;
    const lanes = data.map((row,i) => {
      const value = row[y], key = measured(row,x), text = measured(row,y);
      let mark = "";
      if (value !== null) {
        const top = height(value);
        if (line) {
          path += `${connect ? "L" : "M"}${i+0.5},${100-top}`;
          mark = `<i class="pr-point" style="bottom:${top}%"></i>`;
        } else {
          mark = `<i class="pr-column" style="bottom:${Math.min(zero,top)}%;height:${Math.abs(top-zero)}%"></i>`;
        }
      }
      connect = value !== null;
      return `<div class="pr-lane" title="${esc(key)} · ${esc(text)}">
        <span>${esc(key)}</span><b>${esc(text)}</b>${mark}</div>`;
    }).join("");
    const curve = line ? `<svg aria-hidden="true" viewBox="0 0 ${data.length} 100" preserveAspectRatio="none">
      <path d="${path}" vector-effect="non-scaling-stroke"/></svg>` : "";
    return `<figure class="pr-chart"><figcaption>${esc(caption)}</figcaption>
      <div class="pr-scroll"><div class="pr-plot" style="--zero:${zero}%;--points:${data.length}">
        ${curve}${lanes}</div></div></figure>`;
  }
  const traces = benchmark?.samples.map(s => chart({...s,x:"rank",y:"value",style:"line"})).join("") || "";
  return summariesHtml + (traces && `<div class="pr-benchmark-traces">${traces}</div>`) +
    views.filter(v => v.type === "chart").map(chart).join("") +
    views.filter(v => v.type === "table").map(table).join("");
}

// Fixed IDs from the signed return-path probe. The selection controls and
// report use the same names, even when no hop responds at the destination.
const returnDestinations = {
  bj_ct:["北京电信","219.141.147.210"], sh_ct:["上海电信","202.96.209.133"],
  gz_ct:["广州电信","202.96.128.86"], cd_ct:["成都电信","118.112.11.12"],
  bj_cu:["北京联通","202.106.50.1"], sh_cu:["上海联通","210.22.97.1"],
  gz_cu:["广州联通","210.21.196.6"], cd_cu:["成都联通","119.6.6.6"],
  bj_cm:["北京移动","221.179.155.161"], sh_cm:["上海移动","211.136.112.200"],
  gz_cm:["广州移动","120.196.165.24"], cd_cm:["成都移动","211.137.96.205"],
  cd_edu:["成都教育网","202.112.14.151"],
};
const returnNetworks = {
  ct163:[4134,"163 骨干","standard"], cn2:[4809,"电信 CN2","plus"],
  cu4837:[4837,"联通 4837","main"], cu9929:[9929,"联通 9929","plus"],
  cug:[10099,"联通国际","main"], cmi:[58453,"移动 CMI","main"],
  cmin2:[58807,"移动 CMIN2","plus"], cmnet:[9808,"移动 CMNET","main"],
  cernet:[4538,"教育网 CERNET","campus"],
};
const transitNames = {
  174:"Cogent", 1299:"Arelion", 2914:"NTT", 3257:"GTT", 3356:"Lumen", 3491:"PCCW",
  4637:"Telstra", 6453:"Tata", 6939:"HE", 9002:"RETN", 12956:"Telxius", 42831:"UK Servers",
  4808:"北京联通", 4812:"上海电信", 4847:"北京电信", 17621:"上海联通", 17623:"广东联通",
  24400:"上海移动", 38283:"四川电信", 56040:"广东移动", 56048:"北京移动",
};

function returnPathReport(rows,params,fail) {
  const targets = params?.targets;
  if (!Array.isArray(targets) || !targets.length || new Set(targets).size !== targets.length) fail();
  const regions = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames("zh-CN",{type:"region"}) : null;
  const location = code => /^[A-Z]{2}$/.test(code) ? " · " + esc(regions?.of(code) || code) : "";
  const ms = n => n.toFixed(2) + " ms";
  const network = r => r.status === "hop" && Object.hasOwn(returnNetworks,r.line) &&
    returnNetworks[r.line][0] === r.asn ? returnNetworks[r.line] : null;
  const owner = r => network(r)?.[1] || transitNames[r.asn] || "";
  const hopHTML = r => {
    const visible = r.address !== null;
    const status = r.status === "hop" ? "" : pluginStatusLabels[r.status];
    const detail = r.asn ? [owner(r),"AS" + r.asn].filter(Boolean).join(" · ") + location(r.country) : "";
    return `<li><span>${r.hop}</span><div><b>${visible ? esc(r.address) : "*"}</b>
      ${status ? `<span class="${r.status === "reached" ? "pr-good" : ""}">${esc(status)}</span>` : ""}
      ${detail ? `<small>${detail}</small>` : ""}</div>
      <span>${r.rtt_ms === null ? "—" : ms(r.rtt_ms)}</span></li>`;
  };
  let i = 0, reached = 0, known = 0, blocked = false;
  const html = targets.map(id => {
    if (!Object.hasOwn(returnDestinations,id)) fail();
    const [name,ip] = returnDestinations[id];
    const route = [], path = [], lines = new Set();
    while (rows[i]?.target === id) {
      const r = rows[i++];
      if (r.hop !== route.length + 1 || r.hop > params.max_hops) fail();
      route.push(r);
      if (network(r) && r.address !== ip) lines.add(r.line);
      if (r.asn && path.at(-1)?.asn !== r.asn) path.push(r);
      if (["reached","unreachable","unavailable"].includes(r.status)) break;
    }
    if (!route.length) fail();
    const last = route.at(-1), ok = last.status === "reached";
    if (ok) reached++;
    if (last.status === "unavailable") blocked = true;
    if (lines.size) known++;
    const via = [...lines].map(k => "AS" + returnNetworks[k][0]).join(" → ");
    // Keep domestic handoffs in the expanded path, without hiding a second
    // backbone or a different carrier in the summary.
    if (lines.has("cmi") || lines.has("cmin2")) lines.delete("cmnet");
    if (lines.has("cu4837") || lines.has("cu9929")) lines.delete("cug");
    const badges = [...lines].map(k => {
      const [asn,text,tone] = returnNetworks[k];
      return `<span class="pr-net pr-net-${tone}" title="AS${asn}">${text}</span>`;
    }).join('<span aria-hidden="true">→</span>') || '<span class="pr-net">未识别</span>';
    const state = ok && last.rtt_ms !== null ? ms(last.rtt_ms) :
      last.status === "unavailable" ? "ICMP 受限" : last.status === "unreachable" ? "不可达" : "未到达";
    const chain = path.map(r => `<span>${esc(owner(r))} AS${r.asn}</span>`).join('<i aria-hidden="true">→</i>');
    return `<details class="pr-route"${targets.length === 1 ? " open" : ""}>
      <summary><span class="pr-dest">${name}<small>${ip}</small></span>
        <span><span class="pr-lines">${badges}</span>${via ? `<small class="pr-via">${via}</small>` : ""}</span>
        <span class="pr-end">${state}<small>${route.length} 跳</small></span>${pluginIcon("chevron-down",15)}</summary>
      <div class="pr-path">
        ${chain ? `<div class="pr-as-path" aria-label="途经网络">${chain}</div>` : ""}
        <ol aria-label="${name}逐跳记录">${route.map(hopHTML).join("")}</ol>
      </div></details>`;
  }).join("");
  if (i !== rows.length) fail();
  return `<section class="pr-routes">
    <div class="pr-route-summary"><strong>回程线路</strong><span>已识别 ${known}/${targets.length} · 已到达 ${reached}/${targets.length}</span></div>
    ${blocked ? '<div class="pr-icmp-note">ICMP 探测受限。请检查节点的插件授权和容器网络策略。非特权 ping 受限时，回程插件 0.2.0 可由已授权的 Agent 0.7.0 及以上版本代测，前提是系统允许 Agent 发送 ICMP。</div>' : ""}
    <div class="pr-route-head"><span>目标 / IP</span><span>途经骨干网</span><span>终点延迟</span></div>
    ${html}
    <p class="pr-note">展开查看逐跳 IP 和 AS 路径。* 表示该跳未回复。地区为 AS 登记地，线路按可见中间跳推断，无法区分 CN2 GIA 和 GT。</p>
  </section>`;
}

// Private and shared reports use the same interpretation of the 22 system
// metrics. Never use process names or PIDs to generate a shareable finding.
function diagnosticOverview(rows) {
  const m = Object.fromEntries(rows.filter(r => r.rank === 0).map(r => [r.kind,r.value]));
  const shown = (v,unit="") => Number.isFinite(v) ? String(v) + unit : "—";
  const pct = v => shown(v,"%");
  const size = v => v >= 1024 ? shown(+(v/1024).toFixed(2)," GiB") : shown(v," MiB");
  const speed = v => shown(v," MiB/s");
  const pair = (a,b) => a == null || b == null ? "—" : size(a)+" / "+size(b);
  const used = (total,free) => total > 0 && free != null && free <= total
    ? +((1-free/total)*100).toFixed(1) : null;
  const ram = used(m.mem_total_mib,m.mem_available_mib);
  const swap = used(m.swap_total_mib,m.swap_free_mib);
  const swapOff = m.swap_total_mib === 0;
  const load = [m.load1,m.load5,m.load15].map(n=>shown(n)).join(" / ");
  const enough = [m.cpu_busy,m.steal,m.iowait,ram].every(Number.isFinite);
  const issues = [];
  const warn = (title,evidence,action) => issues.push({title,evidence,action});
  // Conservative, independent signals. Busy CPU is not the same as
  // hypervisor scheduling delay. Swap occupancy alone need not imply stress.
  if (m.steal >= 5) warn("虚拟 CPU 等待调度",
    `CPU Steal 为 ${pct(m.steal)}，虚拟机有时间在等待宿主机分配 CPU。`,
    "在不同时段复测。若持续偏高，向服务商核实宿主机资源争用或 CPU 配额。");
  if (ram >= 90 || m.mem_psi >= 5 || m.swap_in_mib_s >= 1 || m.swap_out_mib_s >= 1) {
    const facts = [];
    if (ram >= 90) facts.push(`可用内存仅剩 ${size(m.mem_available_mib)}`);
    if (m.mem_psi >= 5) facts.push(`内存等待占 ${pct(m.mem_psi)}`);
    if (m.swap_in_mib_s >= 1 || m.swap_out_mib_s >= 1)
      facts.push(`Swap 换入 ${speed(m.swap_in_mib_s)}、换出 ${speed(m.swap_out_mib_s)}`);
    warn(ram >= 90 || m.mem_psi >= 5 ? "内存压力偏高" : "Swap 读写活跃",
      facts.join("，")+"。","检查常驻内存较大的进程，观察用量是否持续增长，再评估缓存上限或扩容。");
  }
  if (m.iowait >= 10 || m.io_psi >= 10) {
    const facts = [];
    if (m.iowait >= 10) facts.push(`I/O 等待占 CPU 时间的 ${pct(m.iowait)}`);
    if (m.io_psi >= 10) facts.push(`最近 10 秒的 I/O 压力为 ${pct(m.io_psi)}`);
    warn("I/O 等待偏高",facts.join("，")+"。","核对备份、日志写入和数据库任务的执行时间，并检查磁盘延迟和 IOPS 限额。");
  }
  if (m.cpu_busy >= 85 || m.cpu_psi >= 10) {
    const facts = [];
    if (m.cpu_busy >= 85) facts.push(`CPU 忙碌 ${pct(m.cpu_busy)}`);
    if (m.cpu_psi >= 10) facts.push(`最近 10 秒的 CPU 等待占 ${pct(m.cpu_psi)}`);
    warn("CPU 使用压力偏高",facts.join("，")+"。","查看 CPU 进程排行，检查并发任务是否集中运行。容器内还需核对 CPU 限额。");
  }
  if (m.cores > 0 && m.load1 > m.cores && m.cpu_busy < 85 && m.cpu_busy !== null && !issues.length) {
    warn("近期负载高于逻辑核数",`1 分钟负载 ${m.load1}，当前可见 ${m.cores} 个逻辑核。`,
      "负载包含不可中断的等待任务。结合阻塞数和 I/O 压力复测，确认是否为短时峰值。");
  }
  const summary = issues.length ? `发现 ${issues.length} 项压力信号` :
    enough ? "本次采样未见明显瓶颈" : "可用指标不足，无法完整判断";
  const groups = [
    ["处理器",[
      ["CPU 忙碌",pct(m.cpu_busy)],["CPU Steal",pct(m.steal)],["逻辑核数",shown(m.cores)],
      ["负载 1 / 5 / 15 分钟",load],["运行中 / 阻塞",shown(m.running)+" / "+shown(m.blocked)],
    ]],
    ["内存与 Swap",[
      ["内存使用率",pct(ram)],["可用 / 总量",pair(m.mem_available_mib,m.mem_total_mib)],
      ["Swap 使用率",swapOff ? "未启用" : pct(swap)],
      ["Swap 可用 / 总量",swapOff ? "未启用" : pair(m.swap_free_mib,m.swap_total_mib)],
      ["换入 / 换出",shown(m.swap_in_mib_s)+" / "+shown(m.swap_out_mib_s)+" MiB/s"],
    ]],
    ["磁盘读写",[
      ["读取速率",speed(m.read_mib_s)],["写入速率",speed(m.write_mib_s)],["I/O 等待",pct(m.iowait)],
    ]],
    ["资源压力 · PSI",[
      ["CPU 等待",pct(m.cpu_psi)],["内存等待",pct(m.mem_psi)],["I/O 等待",pct(m.io_psi)],
    ]],
  ];
  const missing = ["cpu_psi","io_psi","mem_psi","read_mib_s","write_mib_s", "load1"].some(k=>m[k]==null) || !enough;
  const notes = [
    "PSI 显示最近 10 秒内至少有一项任务因资源不足而等待的平均时间占比。短时采样只能提示排查方向。",
    "数据来自节点可见的系统统计，容器内可能反映宿主机。",
    ...(missing ? ["部分指标不可用，以 — 标记。"] : []),
  ];
  return {m,ram,pct,size,groups,issues,summary,notes};
}

function diagnosticReport(rows,params) {
  const {m,ram,pct,size,groups,issues,summary,notes} = diagnosticOverview(rows);
  const findings = issues.map(({title,evidence,action}) =>
    `<div class="pd-issue"><b>${esc(title)}</b><p>${esc(evidence)}${esc(action)}</p></div>`).join("");
  const tiles = groups.map(([title,entries]) =>
    `<div class="pd-group"><strong>${esc(title)}</strong><dl>${entries.map(([label,value]) =>
      `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl></div>`).join("");
  function ranking(kind,title) {
    const items = rows.filter(r=>r.kind===kind);
    const cpu = kind==="cpu_top";
    const base = cpu ? Math.max(100,items[0]?.value||0) : m.mem_total_mib || items[0]?.value || 1;
    return `<section class="pd-rank"><strong>${title}</strong>
      ${items.length ? `<ol>${items.map(r =>
        `<li><span>${r.rank}</span><div><b dir="auto">${esc(r.name)}</b><small>PID ${r.pid}</small></div>
          <div class="pd-amount">${esc(cpu ? pct(r.value) : size(r.value))}
          <meter aria-label="${cpu ? "CPU 占用" : "常驻内存"}" min="0" max="${base}" value="${Math.min(base,r.value)}"></meter></div></li>`
      ).join("")}</ol>` : '<p class="pr-note">本次没有可用的进程读数。</p>'}
    </section>`;
  }
  const selected = params?.processes === "top";
  const detail = !selected ? "本次仅采集系统指标，未读取进程信息。" :
    !m.visible ? "没有可见进程。请检查节点的 /proc 可见性和容器隔离设置。" :
    `本次可见 ${m.visible} 个进程。${m.truncated ? "部分进程未能读取，排行仅涵盖已采集的进程。" : ""}单个逻辑核满载为 100%，多线程进程可超过 100%。内存按常驻集（RSS）排序，可能包含共享页。`;
  const tone = issues.length ? "pd-warn" : ram == null || m.cpu_busy == null || m.steal == null || m.iowait == null ? "pd-muted" : "pd-clear";
  return `<section class="pr-diagnostics">
    <div class="pd-summary ${tone}">${pluginIcon(issues.length ? "circle-alert" : tone==="pd-clear" ? "circle-check" : "circle-help",18)}
      <b>${esc(summary)}</b></div>${findings}
    <div class="pd-grid">${tiles}</div>
    <p class="pr-note">${esc(notes.join(""))}</p>
    <div class="pd-heading">进程排行</div>
    <p class="pr-note">${esc(detail)}</p>
    ${selected && m.visible ? `<div class="pd-grid">${ranking("cpu_top","CPU 占用前 10")}${ranking("rss_top","内存占用前 10")}</div>` : ""}
  </section>`;
}
