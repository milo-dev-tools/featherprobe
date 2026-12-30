"use strict";

// Interpret the same evidence in the private runner and public snapshots.
const mediaLabels = (() => {
  const names = { netflix:"Netflix", disneyplus:"Disney+", youtube_premium:"YouTube Premium",
    prime_video:"Prime Video", hbo_max:"HBO Max", spotify:"Spotify", tiktok:"TikTok",
    chatgpt:"ChatGPT", claude:"Claude", gemini:"Gemini" };
  const statuses = {
    reachable:["页面可达","circle-check"], restricted:["访问受限","circle-minus"],
    unknown:["未知","circle-help"], network_error:["网络异常","circle-alert"],
  };
  const hasEvidence = version => ["0.2.0","0.2.1"].includes(version);
  const note = version => "匿名检测仅访问公开页面。实际播放、Premium 订阅、登录后功能和 AI 对话权限均未知。" +
    (hasEvidence(version) ? "展开查看 DNS 比对。" : "");
  const reasons = {
    title_metadata:"识别到影片信息", premium_page:"识别到 Premium 页", login_page:"登录页", public_page:"公开页面",
    originals_only:"非自制片未找到，自制片页面可见", region_supported:"服务明确支持当前地区",
    premium_offer:"识别到 Premium 订阅入口", market_detected:"识别到服务市场", app_entry:"识别到应用入口",
    no_address:"无可用解析地址", timeout:"请求超时", tls_error:"TLS 连接失败", connection_failed:"连接失败",
    challenge:"需要安全验证", redirect:"跳转未确认", body_read_failed:"读取失败", region_redirect:"跳转到地区限制页",
    rate_limited:"请求限流", server_error:"服务异常", http_451:"因法律限制访问", region_error:"地区错误码",
    region_flag:"服务明确限制当前地区", disney_error_73:"地区错误码 73", region_title:"页面提示地区限制",
    access_denied:"访问被拒绝", authentication_required:"需要登录", http_error:"HTTP 错误",
    empty_response:"响应为空", unrecognized_page:"未识别页面",
  };
  const sources = {
    request_country:["请求国家","netflix"], page_gl:["应用设置","youtube_premium"], app_context:["应用设置","tiktok"],
    page_locale:["页面语言（弱提示）","disneyplus","hbo_max"], url_locale:["网址本地化（弱提示）","spotify"],
    supported_location:["支持地区","disneyplus"], current_territory:["当前地区","prime_video"],
    market:["市场设置","hbo_max"], app_market:["应用市场","spotify"],
  };
  const access = {
    catalog_visible:["非自制片可见","title_metadata","netflix"],
    originals_only:["疑似仅自制","originals_only","netflix"],
    region_supported:["支持该地区","region_supported","disneyplus","prime_video"],
    offer_visible:["订阅入口可见","premium_offer","youtube_premium"],
    market_visible:["市场可识别","market_detected","hbo_max","spotify","tiktok","prime_video"],
    entry_verified:["入口已验证","app_entry","chatgpt","claude","gemini"],
  };
  const dns = {
    consistent:"解析一致，与原生解析相符，不能确认直连",
    different:"解析差异，可能是分流或 CDN 调度",
    non_public:"非公网解析",
  };
  const regions = typeof Intl.DisplayNames === "function" && new Intl.DisplayNames("zh-CN",{type:"region",fallback:"none"});
  function region(r,modern) {
    const {region_hint:code,region_source:key,service,reason} = r;
    if (reason === "login_page" || !Object.hasOwn(sources,key) || !sources[key].slice(1).includes(service) ||
        typeof code !== "string" || !/^[A-Z]{2}$/.test(code) || ["XX","ZZ","EU","UN"].includes(code)) return "";
    if (!modern && ["supported_location","current_territory","market","app_market"].includes(key)) return "";
    if (modern && (key === "url_locale" || key === "page_locale" && reason !== "public_page" ||
        reason === "public_page" && !["page_locale","page_gl","request_country"].includes(key))) return "";
    const country = regions && regions.of(code);
    return country && country !== code ? sources[key][0]+" · "+country : "";
  }
  function unknownReason(reason,code) {
    switch (reason) {
      case "challenge": return true;
      case "rate_limited": return code === 429;
      case "server_error": return code >= 500;
      case "redirect": return code >= 300 && code < 400;
      case "access_denied": return code === 403;
      case "authentication_required": return code === 401;
      case "empty_response": return code === 200;
      case "unrecognized_page": return code >= 200 && code < 300;
      case "http_error": return (code < 300 || code >= 400 && code < 500) && ![200,401,403,429,451].includes(code);
      default: return false;
    }
  }
  // Old snapshots can contain unchecked reasons or contradictory fields.
  // Only matching evidence can establish page access, a market or a restriction.
  function interpret(r,version) {
    const {service,reason,http_status:code,truncated,elapsed_ms:ms} = r;
    const modern = hasEvidence(version);
    const http = Number.isInteger(code) && code >= 100 && code <= 599;
    const elapsed = Number.isSafeInteger(ms) && ms >= 0 ? ms+" ms" : "";
    const result = {service,ip_version:r.ip_version,modern,status:"unknown",label:"页面未知",reason:"证据不足",
      elapsed,http:http ? "HTTP "+code : "无响应",region:"",access:"",dns:modern ? "" : null,truncated:truncated===true};
    if (!modern && version !== "0.1.0") return result;
    if (!Object.hasOwn(names,service) || !Object.hasOwn(reasons,reason) || typeof truncated !== "boolean" ||
        modern && r.dns_evidence === "non_public" && (r.status !== "network_error" || reason !== "no_address" || code !== null) ||
        ![4,6].includes(r.ip_version) || !elapsed || !http && code !== null) return result;
    const claim = modern ? r.access : "unknown";
    const legal = reason === "http_451";
    if (r.status === "reachable") {
      if (code !== 200 || truncated) return result;
      const location = region(r,modern);
      if (claim === "unknown") {
        if (!(["public_page","login_page"].includes(reason) ||
          reason === "premium_page" && service === "youtube_premium" ||
          !modern && reason === "title_metadata" && service === "netflix")) return result;
      } else {
        const rule = Object.hasOwn(access,claim) && access[claim];
        if (!rule || reason !== rule[1] || !rule.slice(2).includes(service) ||
            ["market_visible","region_supported"].includes(claim) && !location) return result;
        result.access = rule[0];
      }
      result.label = reason === "login_page" ? "登录页可达" : "公开页可达";
      result.region = location;
    } else if (r.status === "restricted") {
      const redirect = reason === "region_redirect" && ["chatgpt","claude","gemini"].includes(service) &&
        code >= 300 && code < 400;
      const flag = modern && reason === "region_flag" && ["disneyplus","prime_video","youtube_premium"].includes(service);
      const blocked = [200,400,401,403].includes(code) && (["region_error","region_title"].includes(reason) ||
        flag || reason === "disney_error_73" && service === "disneyplus");
      if (!http || (legal ? code !== 451 : truncated || !redirect && !blocked) ||
          modern && claim !== (legal ? "unknown" : "region_blocked")) return result;
      result.label = legal ? "法律限制" : "地区受限";
      if (!legal) result.access = result.label;
    } else if (r.status === "network_error") {
      if (claim !== "unknown" || truncated || !http && reason === "body_read_failed" ||
          !["no_address","timeout","tls_error","connection_failed","body_read_failed"].includes(reason))
        return result;
      result.label = "网络异常";
    } else if (r.status !== "unknown" || claim !== "unknown" || !http || !unknownReason(reason,code)) return result;
    result.status = r.status;
    result.reasonKey = reason;
    result.reason = reasons[reason];
    if (modern && Object.hasOwn(dns,r.dns_evidence)) result.dns = dns[r.dns_evidence];
    return result;
  }
  function summary(r,escape) {
    let hint = r.truncated ? "响应已截断" : r.status === "reachable" ? r.access :
      r.status === "restricted" ? "" : r.reason;
    if (r.modern && r.status === "unknown" && r.reasonKey) {
      // A concrete HTTP error or challenge is more useful than the body limit.
      const why = r.truncated && r.reasonKey === "unrecognized_page" ? "响应已截断" : r.reason;
      hint = r.http+" · "+why;
    } else if (r.modern && r.reasonKey === "premium_page") hint = r.reason;
    const attention = r.dns === dns.different ? "解析差异" : r.dns === dns.non_public ? r.dns : "";
    return (r.elapsed ? `<small>${escape(r.elapsed)}</small>` : "") +
      (hint ? `<span class="me-hint">${escape(hint)}</span>` : "") +
      (r.region ? `<span class="me-region">${escape(r.region)}</span>` : "") +
      (attention ? `<span class="me-dns">DNS ${attention}</span>` : "");
  }
  function details(r,escape) {
    const limit = r.modern ? "响应超过插件读取上限，未完成页面识别" : "响应已截断，仅分析前缀";
    const why = [r.reason,r.truncated ? limit : ""].filter(Boolean).join(" · ");
    const missing = [!r.region && "地区",!r.access && "访问范围",r.dns === "" && "DNS 比对"].filter(Boolean);
    const parts = [r.truncated || r.status === "reachable" || r.status === "restricted" ? why : "",
      r.dns && "DNS "+r.dns,missing.length && missing.join("、")+"未知"].filter(Boolean);
    return `<div><b>IPv${escape(r.ip_version)}</b><span>${parts.map(escape).join("<br>")}</span>`+
      `<small>${escape([r.http,r.elapsed].filter(Boolean).join(" · "))}</small></div>`;
  }
  return { names, statuses, hasEvidence, note, interpret, summary, details };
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
  "featherprobe-ipquality":{
    summary:"IP 质量综合评估", ip_v4:"IPv4 出口", ip_v6:"IPv6 出口",
    scoreip_v4:"ScoreIP · IPv4", scoreip_v6:"ScoreIP · IPv6",
    ip99_v4:"IP99 · IPv4", ip99_v6:"IP99 · IPv6",
    ffraud_v4:"FFraud · IPv4", ffraud_v6:"FFraud · IPv6", ipto_v4:"ipto · IPv4", ipto_v6:"ipto · IPv6",
  },
  "featherprobe-docker":{
    summary:"容器概况", containers:"容器总数", running:"运行中", empty:"无进程容器",
    memory_total_mib:"内存用量", dockerd:"Docker 服务", alert:"告警", container:"容器",
  },
  "featherprobe-security":{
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
  if (plugin.id === "featherprobe-ipquality" && key === "value" && value == null &&
      /^(ip|ipto)_v[46]$/.test(row.kind)) return "—";
  if (key === "kind" && field.type === "enum") return reportKind(plugin,value);
  if ((key === "status" && field.type === "enum" ||
       key === "label" && plugin.id === "featherprobe-security" && row.kind === "overall" && value === row.status) &&
      Object.hasOwn(pluginStatusLabels,value)) return pluginStatusLabels[value];
}

// Explain the published 0.1.0 decision, never recompute a verdict from
// unrelated provider scores. A shared snapshot may omit both text fields.
function ipQualityDisplay(plugin,rows,hidden=[]) {
  if (plugin.id !== "featherprobe-ipquality" || plugin.version !== "0.1.0") return;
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

// Both private reports and public snapshots render the explicit signals from
// the signed profile. Never infer a flag from an ASN, a label or a risk score.
function ipQualityReport(rows,hidden,escape) {
  const sources = ["ScoreIP","IP99","FFraud","ipto"];
  const types = {residential:"住宅宽带",mobile:"移动网络",hosting:"机房云",business:"企业网络",
    education:"教育网",government:"政府网络",backbone:"骨干网",proxy:"代理网络",gateway:"网关"};
  const reasons = {no_egress:"未取得出口地址",timeout:"请求超时",dns:"解析失败",tls:"TLS 连接失败",
    connect:"连接失败",http:"请求失败",rate_limited:"请求受限",invalid_response:"响应无效",
    address_mismatch:"地址不匹配",deadline:"检测超时",stale:"证据过期",no_evidence:"暂无收录"};
  const signals = {proxy:"代理",vpn:"VPN",tor:"Tor",abuse:"滥用",blocklist:"黑名单"};
  const order = ["_v4","_v6"].flatMap(suffix=>["ip",...sources].map(s=>s.toLowerCase()+suffix));
  // Earlier local snapshots contain just the two four-source comparisons.
  if (rows.length !== order.length) order.push("ipinfo_v4","ipinfo_v6");
  if (rows.length !== order.length || rows.some((row,i)=>row?.rank !== 0 ||
      row.kind !== order[i])) throw new Error("invalid_report");
  const text = (row,k) => hidden.includes(k) || typeof row[k] !== "string" ? "" : row[k].trim();
  const issue = r => Object.hasOwn(reasons,r.reason) ? reasons[r.reason] : "";
  const unknown = '<span class="iq-unknown" role="img" aria-label="未查到" title="未查到">—</span>';
  const grouped = (values,render) => [...new Set(values)].filter(Boolean).map(value => {
    const names = sources.filter((_,i)=>values[i] === value);
    return render(names.length === sources.length ? "四个来源" : names.join("、"), escape(value));
  }).join("");
  const noSignals = [];
  let hasScores = false,hasGaps = false,hasSignals = false;
  function family(name,[ip,...data],info) {
    if (ip.status === "unavailable") {
      const why = ip.reason === "no_egress" ?
        (issue(data[0]) && data[0].reason !== "no_egress" ? "ScoreIP "+issue(data[0]) : "") : issue(ip);
      return `<div class="iq-family iq-off"><strong>${name}</strong>未取得出口地址${why ? " · "+why : ""}</div>`;
    }
    const address = text(ip,"label");
    // IPinfo provides attribution only. It never participates in risk or classification.
    const attribution = info?.status === "info" ? text(info,"detail") : "";
    const parts = attribution.split(" · ");
    const display = [...parts];
    if (/^[A-Z]{2}$/.test(parts[0]) && typeof Intl.DisplayNames === "function") {
      const country = new Intl.DisplayNames("zh-CN",{type:"region"}).of(parts[0]);
      if (country && country !== parts[0]) display[0] = country+"（"+parts[0]+"）";
    }
    const origin = attribution ?
      `<div class="iq-origin"><span>IPinfo.io</span><bdi>${escape(display.join(" · "))}</bdi></div>` :
      info?.status === "unavailable" && issue(info) ? `<div class="iq-fault">IPinfo.io · ${issue(info)}</div>` : "";
    const matrix = [];
    const row = (heading,values) => {
      if (!values.some(Boolean)) return;
      if (values.some(v=>!v)) hasGaps = true;
      matrix.push(`<div role="row"><div role="rowheader">${heading}</div>`+
        values.map(v=>`<div role="cell">${v || unknown}</div>`).join("")+"</div>");
    };
    const classification = data.map(r=>Object.hasOwn(types,r.network_type) ? types[r.network_type] : null);
    const classes = new Set(classification.filter(Boolean));
    const agreed = classes.size === 1 && classification.every(Boolean);
    const category = agreed ? `<span data-pill="neutral">${classification[0]} · 四源一致</span>` :
      classes.size>1 ? '<span data-pill="warning">分类有分歧</span>' : "";
    if (!agreed) row("分类",classification);
    const scores = data.map(r=>Number.isFinite(r.value) ?
      `<b class="iq-score${r.value>=70?" iq-high":r.value>=40?" iq-watch":""}">${escape(r.value)}</b>` : null);
    if (scores.some(Boolean)) hasScores=true;
    row("风险分",scores);
    let measured = false;
    for (const [key,title] of Object.entries(signals)) {
      const evidence = data.map(r=>r[key] === "hit" ? '<span data-pill="danger">命中</span>' :
        r[key] === "clear" ? '<span data-pill="success">未命中</span>' : null);
      if (!evidence.some(Boolean)) continue;
      measured=true;
      row(title,evidence);
    }
    if (!measured) noSignals.push(name);
    else hasSignals = true;
    const faults = grouped(data.map(issue),(names,why)=>`<div class="iq-fault">${names} · ${why}</div>`);
    const details = grouped(data.map(r=>{
      const detail = text(r,"detail");
      return attribution && detail.split(" · ").every(part=>parts.includes(part)) ? "" : detail;
    }),(names,detail)=>
      `<div><dt>${names}</dt><dd>${detail}</dd></div>`);
    const table = matrix.length ? `<div role="table" class="iq-grid" aria-label="${name} IP 质量四源对照">
      <div role="row"><div role="columnheader">指标</div>${sources.map(s=>`<div role="columnheader">${s}</div>`).join("")}</div>
      ${matrix.join("")}</div>` : "";
    return `<section class="iq-family" aria-label="${name} 出口">
      <div class="iq-heading"><strong>${name}</strong>
        ${address ? `<bdi>${escape(address)}</bdi>` : '<span class="iq-private">出口地址已隐藏</span>'}${category}</div>
      ${origin}${table}${faults}
      ${details ? `<details><summary>来源详情</summary><dl>${details}</dl></details>` : ""}
    </section>`;
  }
  const content = family("IPv4",rows.slice(0,5),rows[10])+family("IPv6",rows.slice(5,10),rows[11]);
  const notes = [
    noSignals.length ? noSignals.join(" 和 ")+" 未取得明确的风险信号。" : "",
    hasScores ? "各来源独立评分，分数越高表示风险越高。" : "",
    hasGaps ? "— 表示未查到。" : "",
    hasSignals ? "只有来源明确排除时才显示「未命中」。" : "",
  ];
  return `<div class="iq-report">${content}${notes.some(Boolean) ? `<div class="iq-note">${notes.join("")}</div>` : ""}</div>`;
}

// Used by both the private runner and redacted snapshots. Never recover
// hidden notes or assume an unavailable metric measured zero.
function benchmarkDisplay(plugin,rows,hidden = [],items,diskMode) {
  const deep = plugin.version === "0.4.0", advanced = deep || plugin.version === "0.3.0";
  const legacy = plugin.version === "0.1.0";
  if (plugin.id !== "featherprobe-benchmark" || (!legacy && !advanced && plugin.version !== "0.2.0") || hidden.some(k => k !== "note")) return;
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
  if (advanced) Object.assign(labels,{
    cpu_quota_pct:["可见 CPU 配额","%"],disk_fs:["临时文件系统",""],disk_io_mode:["随机读写方式",""],
    disk_written_bytes:["累计写入",""],random_read_ops:["随机读取次数","次"],random_write_ops:["随机写入次数","次"],
    random_read_iops:["4K 随机读","IOPS","hard-drive"],random_write_iops:["4K 随机写","IOPS","hard-drive"],
    random_read_p95_us:["随机读取 P95","µs"],random_write_p95_us:["随机写入 P95","µs"],
    random_read_p99_us:["随机读取 P99","µs"],random_write_p99_us:["随机写入 P99","µs"],
  });
  const extra = {
    cpu_threads:["实际线程数","线程"],cpu_multi_ops:["多线程总吞吐","ops/s"],
    memory_read_mib_s:["内存顺序读","MiB/s"],memory_write_mib_s:["内存顺序写","MiB/s"],
    memory_latency_ns:["随机访问延迟","ns"],
  };
  if (deep) Object.assign(labels,extra);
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
  const published = r => r.value != null || (!hidden.includes("note") && !!r.note && r.note !== "not_selected");
  const group = kind => Object.hasOwn(network,kind) ? "network" : kind === "cpu_quota_pct" ? null :
    kind.startsWith("cpu_") ? "cpu" : kind.startsWith("memory_") ? "memory" :
    kind.startsWith("disk_") || kind.startsWith("random_") ? "disk" : null;
  const selected = new Set(Array.isArray(items) ? items : fixed.filter(published).map(r => group(r.kind)).filter(Boolean));
  const measuredNetwork = !legacy && selected.has("network");
  const measuredHardware = !measuredNetwork || ["cpu","memory","disk"].some(k => selected.has(k));
  const disk = advanced && selected.has("disk");
  const random = disk && (diskMode ? diskMode !== "sequential" :
    fixed.some(r => (r.kind.startsWith("random_") || r.kind === "disk_io_mode") && published(r)));
  const sequential = disk && (diskMode ? diskMode !== "random4k" :
    ["disk_read_mib_s","disk_write_mib_s"].some(k => published(byKind.get(k))));
  const quota = byKind.get("cpu_quota_pct");
  const limited = quota?.value != null && quota.value < 100;
  const tmpfs = byKind.get("disk_fs")?.value === 1;
  const multi = deep && selected.has("cpu") && published(byKind.get("cpu_multi_ops"));
  const memory = deep && selected.has("memory") && ["memory_read_mib_s","memory_write_mib_s","memory_latency_ns"]
    .some(k => published(byKind.get(k)));
  if (deep) labels.memory_mib_s[0] = "内存拷贝";
  if (advanced) {
    labels.total_score[0] = "当前环境分";
    labels.cpu_score[0] = limited ? "CPU 单核（受限）" : "CPU 单核";
    labels.disk_write_mib_s[0] = "顺序写入";
  }
  const details = legacy ? fixed : fixed.filter(r => {
    const key = group(r.kind);
    if (deep && Object.hasOwn(extra,r.kind)) return false;
    if (advanced && (key === "disk" || r.kind === "cpu_quota_pct" ||
        (r.kind === "total_score" && r.value == null && !selected.has("cpu") && !selected.has("memory") && (tmpfs || !sequential)))) return false;
    return key === "network" ? measuredNetwork : key ? selected.has(key) : measuredHardware;
  });
  const highlights = measuredNetwork ? ["download_mbps","upload_mbps","latency_ms",measuredHardware ? "total_score" : "jitter_ms"] :
    random && !selected.has("cpu") && !selected.has("memory") ? ["random_read_iops","random_write_iops"] :
    ["total_score","cpu_score","memory_mib_s","disk_write_mib_s"];
  const megaBytesPerSec = mbps => Number((mbps / 8).toFixed(3))+" MB/s";
  const cards = highlights.filter(kind => details.includes(byKind.get(kind)) ||
    (disk && (kind.startsWith("random_") || (sequential && kind === "disk_write_mib_s")))).map(kind => {
    const [title,unit,icon] = labels[kind];
    const row = byKind.get(kind);
    const name = row.status === "partial" ? title+"（部分）" : title;
    const suffix = unit === "Mbps" && row.value != null ? unit+" · "+megaBytesPerSec(row.value) : unit;
    return {name,value:row.value ?? "—",unit:row.value == null ? "" : suffix,icon};
  });
  const notes = {not_selected:"未选择",alloc_failed:"内存分配失败",unavailable:"无法测量",timeout:"测量超时，请稍后重试",
    insufficient_cpus:"可用逻辑核少于所选线程数，请降低线程数",
    affinity_unknown:"无法确认当前进程可用的逻辑核数",
    thread_unavailable:"无法启动所需线程，请检查系统线程限制或稍后重试",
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
  if (advanced && measuredHardware && (selected.has("cpu") || selected.has("memory"))) {
    const visible = quota.value != null ? "可见 CPU 配额为单核的 "+quota.value+"%（组内共享）" :
      !hidden.includes("note") && quota.note === "no_limit" ? "未发现可见的 CPU 配额上限" : "CPU 配额未知";
    caveats.push(visible+"。"+(limited ? "配额低于一整核，分数不宜与完整单核直接比较。" : "分数受当前负载影响。"));
  }
  if (!advanced && (legacy || measuredHardware)) caveats.push("分数受 CPU 配额与当前负载影响。");
  if (!advanced && (legacy || selected.has("disk"))) caveats.push("磁盘项只反映临时目录的读写速度，可能受内存文件系统或页缓存影响。");
  const storage = disk && {byKind,random,sequential,tmpfs,bytes};
  const compute = (multi || memory) && {byKind,multi,memory};
  return {cards,text,skipped,caveat:caveats.join(""),samples,details,storage,advanced,compute};
}

// Both rates belong to this run. Use measured worker counts only, and
// never substitute a requested thread count or infer a redacted failure.
function benchmarkCompute({compute,text},escape) {
  if (!compute) return "";
  const {byKind,multi,memory} = compute;
  const row = k => byKind.get(k);
  const value = k => row(k).value;
  const issue = k => escape(text(row(k),"note") || "未获得有效样本");
  const card = (title,badge,body,info) => `<section class="bench-compute" aria-label="${title}">
    <div class="bench-title"><strong>${title}</strong>${badge ? `<span>${badge}</span>` : ""}</div>
    ${body}<div class="bench-info">${info}</div></section>`;
  let cpuCard = "", memoryCard = "";
  if (multi) {
    const single = value("cpu_ops"), total = value("cpu_multi_ops"), threads = value("cpu_threads");
    const comparable = Number.isFinite(single) && single > 0 && Number.isFinite(total) && total > 0 &&
      Number.isInteger(threads) && threads >= 2 && threads <= 4;
    const ratio = comparable ? total / single : null;
    const quota = value("cpu_quota_pct");
    const capped = comparable && quota != null && quota < threads * 100;
    const rate = (name,n) => {
      const amount = n >= 100000 ? Number((n / 1e6).toFixed(2))+" Mops/s" : n+" ops/s";
      return `<div><span>${name}</span><progress aria-hidden="true" max="${Math.max(single,total)}" value="${n}"></progress>
        <b title="${escape(n)} ops/s">${escape(amount)}</b></div>`;
    };
    const comparison = comparable ? `<div class="bench-throughput">${rate("单线程",single)}${rate(threads+" 线程",total)}</div>` :
      `<div class="bench-problem">${issue(total == null ? "cpu_multi_ops" : "cpu_ops")}</div>`;
    const badge = !comparable ? "未完成" : ratio < 0.01 ? "低于单线程的 1%" : "单线程的 "+ratio.toFixed(2)+" 倍";
    cpuCard = card("CPU 多核对照",badge,comparison,
      (capped ? "可见配额不足以同时跑满全部线程。" : "")+
      (comparable ? "按相同算法比较总吞吐，多线程结果不计分。" : "本次无法比较多线程与单线程吞吐。"));
  }
  if (memory) {
    const units = ["memory_read_mib_s","memory_write_mib_s","memory_latency_ns"];
    const values = units.map(k => `<div><span>${text(row(k),"kind")}</span>
      <b>${value(k) == null ? "—" : escape(value(k))}</b> ${value(k) != null ? `<small>${k.endsWith("_ns") ? "ns" : "MiB/s"}</small>` : ""}</div>`);
    const errors = [...new Set(units.filter(k => value(k) == null).map(issue))];
    memoryCard = card("内存深测","16 MiB 工作集",`<div class="bench-memory">${values.join("")}</div>`+
      (errors.length ? `<div class="bench-problem">${errors.join(" · ")}</div>` : ""),
      "随机访问延迟越低越好。缓存会影响结果，读写与延迟均不计分。");
  }
  return cpuCard+memoryCard;
}

// Disk values have the same shape in a private run and a redacted snapshot.
// Display the measured byte count, never the budget from a new run.
function benchmarkDisk({storage,text},escape) {
  if (!storage) return "";
  const {byKind,random,sequential,tmpfs,bytes} = storage;
  const fs = byKind.get("disk_fs").value, mode = byKind.get("disk_io_mode").value;
  const file = byKind.get("disk_file_mib"), written = byKind.get("disk_written_bytes");
  const issues = new Set();
  const measured = row => {
    const message = text(row,"note");
    if (message && row.status !== "ok" && row.note !== "not_selected") issues.add(message);
    return row.value == null ? "—" : row.value;
  };
  const cell = kind => {
    const row = byKind.get(kind);
    return `<span role="cell">${escape(measured(row))}${row.status === "partial" ? '<small>部分完成</small>' : ""}</span>`;
  };
  const line = (label,unit,suffix) => {
    const key = direction => suffix ? "random_"+direction+"_"+suffix : "disk_"+direction+"_mib_s";
    return `<div role="row"><span role="rowheader">${label}${unit ? ` <small>${unit}</small>` : ""}</span>${cell(key("read"))}${cell(key("write"))}</div>`;
  };
  const metrics = [
    sequential ? line("顺序吞吐","MiB/s") : "",
    random ? line("4K 随机","IOPS","iops")+line("P95 延迟","µs","p95_us")+
      line("P99 延迟","µs","p99_us")+line("完成次数","","ops") : "",
  ].join("");
  const fileSize = measured(file), actual = measured(written);
  const context = [
    tmpfs ? "临时目录在 tmpfs 上，结果反映内存文件系统性能，不计入综合分。" :
      fs === 0 ? "临时目录非 tmpfs。" : "临时文件系统未知。",
    sequential ? "顺序读使用缓冲 I/O，可能命中页缓存。" : "",
    random && mode === 0 ? "随机读写可能命中页缓存。" : "",
    random ? (tmpfs ? "随机读写延迟越低越好。" : "4 KiB 随机读写不计入综合分，延迟越低越好。") : "",
  ].join("");
  const access = mode === 1 ? "直接 I/O" : mode === 0 ? "缓冲 I/O" : "方式未知";
  const interrupted = file.status === "partial" || written.status === "partial";
  return `<section class="bench-disk" aria-label="磁盘读写">
    <div class="bench-title"><strong>磁盘读写</strong>${random ? `<span>4K 随机 · ${access}</span>` : ""}</div>
    ${metrics ? `<div role="table" aria-label="读写对照">
      <div role="row"><span role="columnheader">指标</span><span role="columnheader">读取</span><span role="columnheader">写入</span></div>
      ${metrics}</div>` : ""}
    <div class="bench-volume"><span>临时文件 <b>${file.value == null ? "—" : escape(fileSize)+" MiB"}</b></span>
      <span>累计写入 <b>${written.value == null ? "—" : escape(bytes(actual))}</b></span>${interrupted ? "<span>部分完成</span>" : ""}</div>
    ${issues.size ? `<div class="bench-problem">${escape([...issues].join(" · "))}</div>` : ""}
    <div class="bench-info">${context}</div>
  </section>`;
}

// Fixed SMTP services can only supply evidence of a connection, an
// implicit TLS handshake (465), and an unsolicited welcome response.
function mailcheckReport(rows,{checks,ip}={},duration,fail) {
  if (!Array.isArray(checks) || !checks.length || checks.length !== new Set(checks).size ||
      !["4","6","both"].includes(ip) || !Number.isInteger(duration) || duration<0 || duration>60000 ||
      rows.reduce((sum,r)=>sum+(r.tcp_ms??0),0)>duration) return fail();
  const families = ip==="both" ? ["4","6"] : [ip];
  const reasons = {
    dns_failed:"域名解析失败",no_public_address:"无可用公网地址",timeout:"请求超时",refused:"连接被拒绝",
    connection_failed:"连接失败",tls_error:"TLS 握手失败",no_greeting:"未收到欢迎语",invalid_response:"响应无效",
    http_error:"HTTP 请求失败",rate_limited:"请求受限",response_limit:"响应超出大小限制",address_mismatch:"出口 IP 不一致",
    dns_error:"DNS 查询失败",multiple_ptr:"有多条 PTR 记录",deadline:"检测已到时限",
  };
  const httpErrors = ["dns_failed","no_public_address","timeout","connection_failed","tls_error","http_error",
    "rate_limited","invalid_response","response_limit","deadline"];
  const exits = new Map();
  let index=0;
  function take(kind,family) {
    const r=rows[index++];
    if (r?.kind!==kind || r.ip!==family) return fail();
    return r;
  }
  function expect(r,status,...reasons) {
    if (r.status!==status || !reasons.includes(r.reason)) fail();
  }
  const badge = (text,tone="warning")=>`<span data-pill="${tone}">${text}</span>`;
  const card = (family,body,summary="")=>`<div class="nd-family">
    <div class="nd-head"><b>IPv${family}</b>${summary}</div>${body}</div>`;
  function smtp(family) {
    let welcomed=0;
    const servers=[["office25",25],["gmail465",465],["office587",587]];
    const list=servers.map(([kind,port])=>{
      const r=take(kind,family), secure=port===465;
      if (r.source!==(secure?"gmail":"office") || r.ptr!==null || r.blocklist!==null || r.abuse!==null) return fail();
      let result;
      if (r.tcp_ms===null) {
        if (r.tls!==null || r.code!==null) return fail();
        expect(r,"unavailable","dns_failed","no_public_address","timeout","refused","connection_failed","deadline");
        result=badge(r.reason==="timeout"?"连接超时":reasons[r.reason]);
      } else if (secure && r.tls==="failed") {
        if (r.code!==null) return fail();
        expect(r,"partial","tls_error","timeout","deadline");
        result=badge(r.reason==="timeout"?"TLS 超时":r.reason==="deadline"?"TLS 检测到时限":reasons[r.reason]);
      } else {
        if (r.tls!==(secure?"verified":null)) return fail();
        if (r.code===220) {
          expect(r,"ok","none");
          result=badge("220 欢迎","success");
          welcomed++;
        } else if (r.code===null) {
          expect(r,"partial","no_greeting","timeout","invalid_response","connection_failed","deadline");
          result=badge(r.reason==="timeout"?"等候欢迎语超时":r.reason==="connection_failed"?"连接中断":reasons[r.reason]);
        } else {
          if (r.code<400 || r.code>599) return fail();
          const temporary=r.code<500;
          expect(r,"notice",temporary?"smtp_temporary":"smtp_rejected");
          result=badge(r.code+(temporary?" 临时拒绝":" 拒绝"));
        }
      }
      const evidence=r.tcp_ms===null ? "TCP 未建立" : `TCP ${r.tcp_ms} ms${r.tls==="verified"?" · TLS 已验证":""}`;
      return `<div><dt><strong>${port}</strong> ${secure?"Gmail":"Microsoft 365"}</dt>
        <dd>${result}</dd><dd class="mc-detail">${evidence}</dd></div>`;
    }).join("");
    return card(family,`<dl class="mc-smtp">${list}</dl>`,`<small>收到 220 欢迎响应 ${welcomed}/3</small>`);
  }
  function lookup(kind,family) {
    const r=take(kind,family), dns=kind==="dns";
    if (r.tcp_ms!==null || r.tls!==null || r.code!==null ||
        (dns ? r.blocklist!==null || r.abuse!==null : r.ptr!==null)) return fail();
    // ipify is queried once per address family, even when both checks run.
    const exitError=r.source==="ipify" ? r.reason : null;
    if (exits.has(family) && exits.get(family)!==exitError) return fail();
    exits.set(family,exitError);
    if (r.status==="unavailable") {
      if (r.ptr!==null || r.blocklist!==null || r.abuse!==null) return fail();
      const source=exitError ? "ipify" : dns ? "Google 公共 DNS" : "ipto";
      if (exitError) expect(r,"unavailable",...httpErrors);
      else {
        if (r.source!==(dns?"google":"ipto")) return fail();
        expect(r,"unavailable",...httpErrors,dns?"dns_error":"address_mismatch");
      }
      return card(family,`<div class="nd-unavailable">${source} · ${reasons[r.reason]}</div>`);
    }
    if (dns) {
      if (r.source!=="google") return fail();
      let reverse="已找到", forward;
      switch (r.ptr) {
        case "confirmed":
          expect(r,"ok","none");
          forward=badge("与出口 IP 一致","success"); break;
        case "missing":
          expect(r,"notice","no_ptr");
          reverse=badge("未找到 PTR"); forward="未查询"; break;
        case "mismatch":
          expect(r,"notice","forward_mismatch");
          forward=badge("与出口 IP 不符"); break;
        case "unverified":
          expect(r,"partial","multiple_ptr","dns_error",...httpErrors);
          forward=badge("未确认","neutral"); break;
        default: return fail();
      }
      return card(family,`<dl><div><dt>反向 PTR</dt><dd>${reverse}</dd></div>
        <div><dt>正向 ${family==="4"?"A":"AAAA"}</dt><dd>${forward}</dd></div></dl>
        ${r.ptr==="unverified"?`<div class="nd-why">${reasons[r.reason]}</div>`:""}`);
    }
    const flags=[r.blocklist,r.abuse];
    if (r.source!=="ipto" || flags.includes(null) || family==="6" && flags.includes("clear")) return fail();
    if (flags.includes("hit")) expect(r,"notice","flagged");
    else if (flags.includes("unknown")) expect(r,"partial","incomplete");
    else expect(r,"ok","none");
    const signal=value=>value==="hit" ? badge("命中") : value==="clear" ? badge("未命中","success") : badge("未知","neutral");
    return card(family,`<dl><div><dt>通用黑名单</dt><dd>${signal(r.blocklist)}</dd></div>
      <div><dt>滥用记录</dt><dd>${signal(r.abuse)}</dd></div></dl>`);
  }
  const sections=checks.map(key=>{
    const info={
      smtp:["SMTP 出站","Microsoft 365 · Gmail",
        "仅读取欢迎语，不发送 SMTP 命令、不登录、不发信。仅 465 端口验证隐式 TLS，未测试 STARTTLS。结果仅适用于本次目标，无法判断其他服务是否可达或邮件能否送达。"],
      dns:["反向 DNS","ipify · Google 公共 DNS",
        "先查询出口 IP 的 PTR 记录，再核对域名是否解析回同一地址。只查询 DNS，不连接该域名。"],
      reputation:["一般信誉","ipify · ipto",
        "数据来自通用黑名单和滥用记录，不属于邮件专项名单。未知表示证据不足，不能据此判断邮件送达率。"],
    };
    if (!Object.hasOwn(info,key)) return fail();
    const [title,source,note]=info[key];
    const content=families.map(family=>key==="smtp"?smtp(family):lookup(key,family)).join("");
    return `<section class="nd-section"><header><h4>${title}</h4><small>${source}</small></header>
      <div class="nd-families">${content}</div><div class="nd-caption">${note}</div></section>`;
  }).join("");
  if (index!==rows.length) return fail();
  return `<div class="pr-mailcheck">${sections}</div>`;
}

// Follow the selected checks in order. Only Linux setting names may be
// text, and no endpoint addresses or ports belong in the diagnostics view.
function netdiagReport(rows,{checks,ip}={},fail) {
  if (!Array.isArray(checks) || !checks.length || checks.length !== new Set(checks).size ||
      !["both","4","6"].includes(ip)) return fail();
  const families = ip === "both" ? ["4","6"] : [ip];
  const reasons = {
    missing:"内核未提供此项",denied:"无权读取",invalid_data:"本机数据无效",unsupported:"当前系统不支持",
    dns_failed:"域名解析失败",no_public_address:"无可用公网地址",timeout:"请求超时",connection_failed:"连接失败",
    tls_error:"TLS 连接失败",http_error:"HTTP 请求失败",rate_limited:"请求受限",invalid_response:"响应无效",
    response_limit:"响应超出大小限制",no_route:"未查到可用路径",multiple_origins:"存在多个起源 AS",
    no_neighbor:"样本中未找到相邻 AS",no_reply:"未收到有效应答",single_reply:"仅一个测试点应答，无法比较映射",
    source_changed:"两次探测的源或目标条件不可比",local_unavailable:"无法确认本地端点",deadline:"检测已到时限",
  };
  const commonErrors = ["dns_failed","no_public_address","timeout","connection_failed","invalid_response","deadline"];
  const httpErrors = [...commonErrors,"tls_error","http_error","rate_limited","response_limit"];
  const stunErrors = [...commonErrors,"no_reply","local_unavailable"];
  const labels = {congestion:"默认拥塞控制",available:"已加载的可用算法",qdisc:"默认队列 qdisc"};
  const translation = {translated:"观察到转换",unchanged:"未观察到转换",unknown:"未知"};
  const mapping = {stable:"两点一致",changed:"两点不同",unknown:"未知"};
  let index=0;
  const take = (kind,family,rank=0)=>{
    const r=rows[index++];
    if (r?.kind !== kind || r.ip !== family || r.rank !== rank ||
        (r.status === "ok") !== (r.reason === "none") ||
        (r.status !== "ok" && !Object.hasOwn(reasons,r.reason)) ||
        (family !== "system" && r.value !== null) ||
        (kind !== "nat" && (r.translation !== null || r.mapping !== null))) return fail();
    return r;
  };
  const section = (name,source,content,note)=>`<section class="nd-section">
    <header><h4>${name}</h4><small>${source}</small></header>
    ${content}<div class="nd-caption">${note}</div></section>`;
  const familyCard = (r,head,body)=>`<div class="nd-family">
    <div class="nd-head"><b>IPv${r.ip}</b>${head}</div>${body}</div>`;
  function local() {
    const items = Object.entries(labels).map(([kind,label])=>{
      const r=take(kind,"system");
      if (r.source !== "procfs" || r.asn !== null || r.samples || r.status === "partial") return fail();
      if (r.status === "unavailable") {
        if (r.value !== null || !["missing","denied","invalid_data","unsupported","deadline"].includes(r.reason)) return fail();
        return `<div><dt>${label}</dt><dd class="nd-unavailable">${reasons[r.reason]}</dd></div>`;
      }
      const values = r.value?.split(" ");
      if (!values || values.length !== new Set(values).size || (kind !== "available" && values.length !== 1) ||
          values.some(v=>!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(v))) return fail();
      const value = kind === "available" ?
        values.map(v=>`<span data-pill="neutral">${esc(v)}</span>`).join("") : `<b>${esc(r.value)}</b>`;
      return `<div><dt>${label}</dt><dd>${value}</dd></div>`;
    }).join("");
    return section("本机 TCP 与队列","Linux · procfs",`<dl class="nd-local">${items}</dl>`,
      "当前默认值不代表特定网卡的实际队列或已有连接使用的拥塞控制算法。");
  }
  const publicAS = n=>Number.isInteger(n) && n>0 && n<4200000000 && n!==23456 && (n<64496 || n>131071);
  function bgp(family) {
    const r=take("bgp",family);
    if (r.status === "unavailable") {
      if (r.asn !== null || r.samples || !["ipify","ripe"].includes(r.source) ||
          !(httpErrors.includes(r.reason) || r.source==="ripe" && ["no_route","multiple_origins"].includes(r.reason))) return fail();
      return familyCard(r,"",`<div class="nd-unavailable">${r.source==="ipify" ? "ipify" : "RIPEstat"} · ${reasons[r.reason]}</div>`);
    }
    if (r.source !== "ripe" || !publicAS(r.asn) || !r.samples) return fail();
    const head = `<strong>起源 AS${r.asn}</strong><small>${r.samples} 条有效路径</small>`;
    if (r.status === "partial") {
      if (r.reason !== "no_neighbor") return fail();
      return familyCard(r,head,`<div class="nd-unavailable">${reasons[r.reason]}</div>`);
    }
    const peers = new Set([r.asn]);
    let bars="",total=0,prev;
    while (rows[index]?.kind === "neighbor") {
      const peer=take("neighbor",family,peers.size);
      if (peer.status !== "ok" || peer.source !== "ripe" || !publicAS(peer.asn) ||
          peers.has(peer.asn) || !peer.samples || total+peer.samples>r.samples ||
          (prev && (prev.samples<peer.samples || prev.samples===peer.samples && prev.asn>peer.asn))) return fail();
      prev=peer;
      total += peer.samples;
      peers.add(peer.asn);
      bars += `<div class="nd-neighbor"><strong>AS${peer.asn}</strong>
        <div class="nd-track" aria-hidden="true"><i style="width:${100*peer.samples/r.samples}%"></i></div>
        <span>${peer.samples} 条</span></div>`;
    }
    if (!bars) return fail();
    return familyCard(r,head,`<div class="nd-neighbors"><small>候选上游 · 路径数</small>${bars}</div>`);
  }
  function nat(family) {
    const r=take("nat",family);
    if (r.asn !== null || !Object.hasOwn(translation,r.translation) || !Object.hasOwn(mapping,r.mapping)) return fail();
    if (r.status === "unavailable") {
      if (r.source !== "stun" || r.samples || r.translation !== "unknown" ||
          r.mapping !== "unknown" || !stunErrors.includes(r.reason)) return fail();
      return familyCard(r,"",`<div class="nd-unavailable">${reasons[r.reason]}</div>`);
    }
    const single = r.reason === "single_reply";
    if (single ? r.samples !== 1 || !["cloudflare","google"].includes(r.source) :
        r.samples !== 2 || r.source !== "stun") return fail();
    if (r.status === "ok" ? r.mapping === "unknown" || r.translation === "unknown" ||
          r.mapping === "changed" && r.translation !== "translated" :
        r.mapping !== "unknown" || (single ? r.translation === "unknown" :
          r.reason !== "source_changed" || r.translation !== "unknown")) return fail();
    const source = single ? (r.source==="cloudflare" ? "Cloudflare" : "Google")+" · " : "";
    const head = `<small>${source}有效应答 ${r.samples}/2</small>`;
    return familyCard(r,head,`<dl>
      <div><dt>地址或端口转换</dt><dd>${translation[r.translation]}</dd></div>
      <div><dt>双点映射</dt><dd>${mapping[r.mapping]}</dd></div>
      </dl>${r.status==="partial" ? `<div class="nd-why">${reasons[r.reason]}</div>` : ""}`);
  }
  const content = checks.map(key=>{
    if (key === "local") return local();
    if (key === "bgp") return section("BGP 路径","ipify · RIPEstat",
      `<div class="nd-families">${families.map(bgp).join("")}</div>`,
      "候选上游取自路径中与起源 AS 相邻的网络，最多展示三个。路径样本不能证明商业关系。");
    if (key === "nat") return section("NAT 映射","Cloudflare · Google STUN",
      `<div class="nd-families">${families.map(nat).join("")}</div>`,
      "仅对比本次 UDP 探测的地址或端口转换与映射变化，无法据此判定 NAT 类型。");
    return fail();
  }).join("");
  if (index!==rows.length) return fail();
  return `<div class="pr-netdiag">${content}</div>`;
}

// One signed run has one payload cap. Keep historical sites readable even
// when they aren't available for selection in the current community pool.
const regionSpeedSites = {
  cloudflare:["Cloudflare","自动就近"],tokyo:["东京","LibreSpeed · A573"],
  frankfurt:["法兰克福","LibreSpeed · Clouvider"],los_angeles:["洛杉矶","LibreSpeed · Clouvider"],
  cn_north:["华北","本机配置"],cn_east:["华东","本机配置"],cn_south:["华南","本机配置"],
  community_hk:["香港","社区测速"],community_tokyo:["东京","社区测速"],community_sg:["新加坡","社区测速"],
  community_la:["洛杉矶","社区测速"],community_fra:["法兰克福","社区测速"],community_uk:["英国","社区测速"],
  community_us:["美国","社区测速"],community_fi:["芬兰","社区测速"],
};
const regionSpeedCommunitySites = ["community_hk","community_uk","community_us","community_fi"];
const regionSpeedGroups = [
  ["自动就近",["cloudflare"]],["全球固定地点",["tokyo","frankfurt","los_angeles"]],
  ["国内固定地点",["cn_north","cn_east","cn_south"]],
  ["社区测速",["community_hk","community_tokyo","community_sg","community_la","community_fra","community_uk",
    "community_us","community_fi"]],
];
const regionSpeedPoolTarget = target => typeof target === "string" && target.startsWith("community_");
const regionSpeedDirections = {both:"双向",download:"下载",upload:"上传"};
function regionSpeedPlan({targets,direction,ip,network_mib:mib}={}) {
  if (!Array.isArray(targets) || !targets.length || targets.length !== new Set(targets).size ||
      targets.some(t=>typeof t!=="string" || !Object.hasOwn(regionSpeedSites,t)) ||
      (targets.some(regionSpeedPoolTarget) && (targets.length!==1 || direction!=="download" || ip==="6")) ||
      typeof direction!=="string" || !Object.hasOwn(regionSpeedDirections,direction) ||
      !["auto","4","6"].includes(ip) || !Number.isInteger(mib) || mib<10 || mib>100) return;
  const directions = direction === "both" ? ["download","upload"] : [direction];
  const count = targets.length * directions.length;
  const size = Math.floor(mib/count);
  const samples = Math.max(Math.ceil(size/8),Math.min(3,size));
  return {directions,count,size,samples,total:size*count};
}
const regionSpeedIssues = {dns_failed:"域名解析失败",no_public_address:"无可用公网地址",timeout:"请求超时",
    connection_failed:"连接失败",tls_error:"TLS 连接失败",http_error:"HTTP 请求失败",
    invalid_response:"响应无效",transfer_failed:"传输中断",unavailable:"本机未配置测速点"};
const regionSpeedPoolIssues = {pilot_denied:"当前节点未获测速授权",lease_invalid:"测速凭证无效或已过期",
    quota_exceeded:"社区测速剩余额度不足",node_busy:"当前地区已满，可换地区",pool_unavailable:"当前地区暂不可用",
    ticket_rejected:"测速点拒绝凭证",node_limited:"测速点已限流"};
function regionSpeedReport(rows,params,fail,version) {
  const plan = regionSpeedPlan(params);
  if (!plan?.size || rows.length !== plan.count) return fail();
  const community = params.targets.some(regionSpeedPoolTarget);
  if (community && version!=="0.2.0") return fail();
  const beforeLease = ["pilot_denied","lease_invalid","quota_exceeded","node_busy","pool_unavailable"];
  const issue = community ? {...regionSpeedIssues,...regionSpeedPoolIssues} : regionSpeedIssues;
  const bytes = n => n<1024 ? n+" B" : n<1048576 ? +(n/1024).toFixed(2)+" KiB" : +(n/1048576).toFixed(2)+" MiB";
  const time = ms => ms<1000 ? ms+" ms" : +(ms/1000).toFixed(2)+" s";
  const sites = new Map();
  const cumulative = n => (Math.floor(plan.size/plan.samples)*n + Math.min(n,plan.size%plan.samples))*1048576;
  let i = 0,total = 0,success = 0,maxRate = 0;
  for (const target of params.targets) {
    const group = [];
    let family;
    for (const direction of plan.directions) {
      const r = rows[i++];
      if (r.target !== target || r.direction !== direction || r.samples > plan.samples ||
          r.bytes < cumulative(r.samples) || r.bytes > cumulative(Math.min(r.samples+1,plan.samples)) ||
          (r.bytes && !r.elapsed_ms) || (family && family !== r.ip) ||
          (r.reason === "unavailable" && !target.startsWith("cn_")) ||
          (r.status === "ok") !== (r.reason === "none") ||
          (r.status === "ok") !== (r.samples === plan.samples) ||
          (r.status === "failed") !== (r.samples === 0) ||
          (r.samples ? !(r.mbps > 0) : r.mbps !== null) ||
          (r.status !== "ok" && !Object.hasOwn(issue,r.reason))) return fail();
      family = r.ip;
      if (r.ip === "unknown") {
        if (r.bytes || (!["dns_failed","no_public_address","timeout","unavailable"].includes(r.reason) &&
            !(community && beforeLease.includes(r.reason)))) return fail();
      } else if ((community && (r.ip!=="4" || beforeLease.includes(r.reason))) ||
          (params.ip !== "auto" && r.ip !== params.ip) ||
          ["dns_failed","no_public_address","unavailable"].includes(r.reason)) return fail();
      maxRate = Math.max(maxRate,r.mbps || 0);
      success += r.samples;
      total += r.bytes;
      group.push(r);
    }
    sites.set(target,group);
  }
  const directionCell = r => {
    const dir = regionSpeedDirections[r.direction];
    const rate = r.mbps === null ? '<b class="rs-empty">未测得</b>' :
      `<b>${esc(r.mbps)} <small>Mbps</small></b>`;
    const problem = r.status === "ok" ? "" :
      `<span class="rs-warning">${r.status === "partial" ? "部分完成 · " : ""}${issue[r.reason]}</span>`;
    return `<div class="rs-direction" data-direction="${r.direction}">
      <div class="rs-rate"><span>${dir}</span>${rate}${r.ip === "unknown" ? "" : `<small>IPv${r.ip}</small>`}</div>
      <div class="rs-bar" aria-hidden="true"><i style="width:${maxRate && r.mbps ? 100*r.mbps/maxRate : 0}%"></i></div>
      <div class="rs-details"><span>成功 ${r.samples}/${plan.samples}</span><span>${bytes(r.bytes)}</span><span>${time(r.elapsed_ms)}</span></div>
      ${problem}</div>`;
  };
  const groups = regionSpeedGroups.map(([name,keys])=>{
    const selected = keys.filter(t=>sites.has(t));
    if (!selected.length) return "";
    const sitesHTML = selected.map(target=>{
      const [title,provider] = regionSpeedSites[target];
      const records = sites.get(target);
      const offline = records.every(r=>r.reason === "unavailable" && !r.bytes && !r.samples);
      return `<div class="rs-site"><div class="rs-place"><strong>${title}</strong>
        ${offline || provider===name ? "" : `<small>${provider}</small>`}</div>
        ${offline ? '<span class="rs-offline">本机未配置测速点，未传输负载</span>' : records.map(directionCell).join("")}</div>`;
    }).join("");
    return `<section class="rs-group"><h4>${name}</h4>${sitesHTML}</section>`;
  }).join("");
  return `<div class="pr-region-speed" style="--rs-cols:${plan.directions.length}">
    <div class="rs-summary"><div>实测负载 / 上限<strong>${bytes(total)} / ${params.network_mib} MiB</strong></div>
      <div>成功样本<strong>${success} / ${plan.samples*plan.count}</strong></div>
      <div>所选地点<strong>${sites.size} 处</strong></div></div>
    ${groups}
    ${community && rows[0].reason==="quota_exceeded" ?
      '<p class="pr-note">本地区未获分配，没有扣减本次额度。同一出口 IPv4 每天共享 10 次、合计 500 MiB，每个地区单独计次。出口额度在 UTC 00:00（北京时间 08:00）重置。测速节点和全池另有流量上限。</p>' : ""}
    <p class="pr-note">下载和上传均以当前节点为准。速率只统计成功样本，负载和耗时含未完成的传输。计费流量另含协议开销。</p>
  </div>`;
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
  if (plugin.id === "featherprobe-load" && ["0.2.0","0.2.1"].includes(plugin.version)) return diagnosticReport(rows,run.params);
  if (plugin.id === "featherprobe-ipquality" && plugin.version === "0.2.0") return ipQualityReport(rows,[],esc);
  if (plugin.id === "featherprobe-mailcheck" && plugin.version === "0.1.0") return mailcheckReport(rows,run.params,run.report.duration_ms,fail);
  if (plugin.id === "featherprobe-netdiag" && plugin.version === "0.1.0") return netdiagReport(rows,run.params,fail);
  if (plugin.id === "featherprobe-regionspeed" && ["0.1.0","0.2.0"].includes(plugin.version))
    return regionSpeedReport(rows,run.params,fail,plugin.version);
  if (plugin.id === "featherprobe-trinet" && plugin.version === "0.1.0") return trinetReport(rows,run.params,fail);
  if (plugin.id === "featherprobe-backtrace")
    return returnPathReport(rows,run.params,fail,plugin.version === "0.2.0" ? run.route_changes : null);
  if (plugin.id === "featherprobe-tcproute" && plugin.version === "0.1.0")
    return tcpRouteReport(rows,run.params,fail,run.route_changes);
  if (!rows.length) return '<div class="pr-empty">检测完成，没有符合条件的记录。</div>';
  const benchmark = benchmarkDisplay(plugin,rows,[],run.params?.items,run.params?.disk_mode);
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
    ${benchmark.caveat ? `<p class="pr-note">${esc(benchmark.caveat)}</p>` : ""}
    ${benchmarkCompute(benchmark,esc)}${benchmarkDisk(benchmark,esc)}` : summaries.length ? `<div class="pr-highlights">${rows.map(row => {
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

// Display the *completed* selection. Current form values may differ after
// viewing history or changing the controls for the next run.
const trinetRegions = {
  bj:"北京",tj:"天津",he:"河北",sx:"山西",nm:"内蒙古",ln:"辽宁",jl:"吉林",hl:"黑龙江",
  sh:"上海",js:"江苏",zj:"浙江",ah:"安徽",fj:"福建",jx:"江西",sd:"山东",ha:"河南",
  hb:"湖北",hn:"湖南",gd:"广东",gx:"广西",hi:"海南",cq:"重庆",sc:"四川",gz:"贵州",
  yn:"云南",xz:"西藏",sn:"陕西",gs:"甘肃",qh:"青海",nx:"宁夏",xj:"新疆",
};
const trinetCarriers = {ct:"电信",cu:"联通",cm:"移动"};

function trinetReport(rows,params,fail) {
  const {regions,carriers,ip,samples} = params || {};
  const selection = (keys,names) => Array.isArray(keys) && keys.length && new Set(keys).size === keys.length &&
    keys.every(k => typeof k === "string" && Object.hasOwn(names,k));
  if (!selection(regions,trinetRegions) || !selection(carriers,trinetCarriers) ||
      !["4","6"].includes(ip) || ![3,4,5].includes(samples) || rows.length !== regions.length*carriers.length) fail();
  const labels = {ok:"全部成功",partial:"部分成功",timeout:"超时",refused:"连接拒绝",
    unreachable:"不可达",dns_failed:"解析失败",no_public_address:"无公网地址",deadline:"到达时限",unavailable:"不可用"};
  const ms = n => n === null ? "—" : n.toFixed(2);
  const percentage = (n,total) => total ? Number((100*n/total).toFixed(1))+"%" : "—";
  const metrics = ["中位延迟","抖动","超时率"];
  let index = 0, attempts = 0, successful = 0, timeouts = 0;
  const table = regions.map(region => {
    const cells = carriers.map(carrier => {
      const r = rows[index++];
      if (r.region !== region || r.carrier !== carrier || r.ip !== ip || !Object.hasOwn(labels,r.status) ||
          r.attempts > samples || r.timeouts+r.refused+r.unreachable+r.successful !== r.attempts ||
          (r.successful === 0) !== (r.median_ms === null)) fail();
      attempts += r.attempts;
      successful += r.successful;
      timeouts += r.timeouts;
      const name = trinetRegions[region]+" · "+trinetCarriers[carrier];
      const label = labels[r.status];
      const rate = percentage(r.timeouts,r.attempts);
      const values = [ms(r.median_ms),ms(r.jitter_ms),rate];
      const id = "pr-trinet-cell-"+index;
      const mode = r.status === "ok" ? "ok" : r.successful ? "partial" : "missing";
      return {button:`<td><button type="button" aria-expanded="false" aria-controls="${id}" data-result="${mode}">
        ${values.map((value,i) => `<b${i ? " hidden" : ""}>${value}</b>`).join("")}
        ${mode === "ok" ? "" : `<small>${label}</small>`}</button></td>`,
        detail:`<tr id="${id}" class="pr-trinet-detail" hidden><td colspan="${carriers.length+1}">
          <strong>${name} · ${label}</strong>
          <dl>${[["中位延迟",ms(r.median_ms)],["抖动",ms(r.jitter_ms)],["最小值",ms(r.min_ms)],["最大值",ms(r.max_ms)],
            ["成功 / 尝试",r.successful+" / "+r.attempts],["超时",r.timeouts+" 次"],["拒绝",r.refused+" 次"],["不可达",r.unreachable+" 次"]]
            .map(([k,v],i)=>`<div><dt>${k}</dt><dd>${v}${i<4 && v !== "—" ? " ms" : ""}</dd></div>`).join("")}</dl>
          ${r.attempts < samples ? `<small>有 ${samples-r.attempts} 次计划采样未计入统计。</small>` : ""}
        </td></tr>`};
    });
    return `<tr><th scope="row">${trinetRegions[region]}</th>${cells.map(c=>c.button).join("")}</tr>${cells.map(c=>c.detail).join("")}`;
  }).join("");
  return `<div class="pr-trinet">
    <div class="pr-highlights">
      <div class="pr-highlight pr-metric">目标数 · IPv${ip}<b>${rows.length}</b></div>
      <div class="pr-highlight pr-metric">成功 / 尝试<b>${successful} / ${attempts}</b></div>
      <div class="pr-highlight pr-metric">建连超时率<b>${percentage(timeouts,attempts)}</b></div>
    </div>
    <div class="pr-trinet-metric" role="group" aria-label="表格指标">${metrics.map((metric,i)=>
      `<button type="button" aria-pressed="${i===0}">${metric}${i<2?" (ms)":""}</button>`).join("")}</div>
    <p class="pr-note">点击单元格查看明细。横线表示没有足够样本。</p>
    <div class="pr-trinet-grid"><table aria-label="各地区三网 TCP 建连情况">
      <thead><tr><th scope="col">地区</th>${carriers.map(k=>`<th scope="col">${trinetCarriers[k]}</th>`).join("")}</tr></thead>
      <tbody>${table}</tbody>
    </table></div>
    <p class="pr-note">抖动取相邻两次成功建连耗时之差的绝对值，再求平均。超时率仅按已有结果的 TCP 连接尝试计算，排除 DNS 解析失败和截止时未完成的采样。仅供个人连通性测试参考。</p>
  </div>`;
}

function bindTrinetReport(output) {
  const grid = output.querySelector(".pr-trinet");
  if (!grid) return;
  const buttons = grid.querySelectorAll(".pr-trinet-metric button");
  const cells = grid.querySelectorAll("td button");
  buttons.forEach((button,index) => button.onclick = () => {
    buttons.forEach(b => b.setAttribute("aria-pressed",String(b === button)));
    cells.forEach(cell => cell.querySelectorAll("b").forEach((value,i) => value.hidden = i !== index));
  });
  for (const cell of cells) cell.onclick = () => {
    // One open detail per region. No scroll jump when comparing distant rows.
    for (const other of cell.closest("tr").querySelectorAll("button")) {
      const expanded = cell === other && cell.getAttribute("aria-expanded") !== "true";
      other.setAttribute("aria-expanded",String(expanded));
      grid.querySelector("#"+other.getAttribute("aria-controls")).hidden = !expanded;
    }
  };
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

// Only the private runner has the Hub's comparison for this completed run.
// A missing or mismatched comparison must never hide the original hop data.
function routeHistory(changes,targets,ip) {
  const unavailable = '<div class="pr-history-note">此报告没有可用的历史线路对照。</div>';
  const labels = {changed:"线路变更",pending:"待复测",unchanged:"可见 AS 未变",
    baseline:"已建立基准",insufficient:"证据不足",ambiguous:"各轮路径不一致"};
  const validPath = path => path === null || (Array.isArray(path) && path.length > 0 && path.length <= 30 &&
    path.every(n=>Number.isInteger(n) && n>0 && n<=4294967295));
  if (!Array.isArray(changes) || changes.length !== targets.size) return unavailable;
  const groups = {changed:[],pending:[],other:[]}, counts = new Map();
  const lines = new Map(Object.values(returnNetworks).map(([asn,title])=>[asn,title]));
  for (const change of changes) {
    const {target,status,before,after,previous_at} = change || {};
    const name = targets.get(target);
    const compare = status === "changed" || status === "pending";
    const time = Number.isSafeInteger(previous_at) && previous_at > 0 ? new Date(previous_at) : null;
    if (!name || change.ip !== ip || typeof status !== "string" || !Object.hasOwn(labels,status) ||
        !validPath(before) || !validPath(after) || (compare && (!before || !after || before.join() === after.join())) ||
        (previous_at !== null && !Number.isFinite(time?.getTime())))
      return unavailable;
    targets.delete(target);
    const tone = status === "changed" ? "accent" : status === "pending" ? "warning" : "neutral";
    // Highlight the differing span, including a reorder of the same ASes.
    const common = compare ? Math.min(before.length,after.length) : 0;
    let head = 0, tail = 0;
    while (head < common && before[head] === after[head]) head++;
    while (head+tail < common && before.at(-tail-1) === after.at(-tail-1)) tail++;
    const path = (sequence,prior) => {
      const steps = sequence.map((asn,i)=>{
        const label = "AS"+asn+(lines.has(asn) ? " · "+lines.get(asn) : "");
        return i < head || i >= sequence.length-tail ? `<span>${label}</span>` : `<b>${label}</b>`;
      }).join('<i aria-hidden="true">→</i>');
      return `<div class="pr-route-${prior ? "before" : "after"}"><span>${prior ? "基准" : "本次"}</span><div>${steps}</div></div>`;
    };
    const row = `<div class="pr-change" data-target="${esc(target)}" data-status="${status}">
      <div class="pr-change-title"><strong>${esc(name)}</strong><span data-pill="${tone}">${labels[status]}</span>
        ${time ? `<time datetime="${time.toISOString()}">基准时间 ${esc(time.toLocaleString("zh-CN",{hour12:false}))}</time>` : ""}</div>
      ${compare ? path(before,true)+path(after,false) : ""}
      ${compare ? `<div class="pr-history-note">${status === "pending" ? "仅观测到一次新路径。复测时请在「更多设置」中勾选「跳过缓存，重新检测」。" : "至少两次观测到相同的新路径。"}</div>` : ""}
    </div>`;
    groups[compare ? status : "other"].push(row);
    if (!compare) counts.set(status,(counts.get(status) || 0)+1);
  }
  const {changed,pending,other} = groups;
  const summary = [...counts].map(([key,n])=>labels[key]+" "+n+" 条").join(" · ");
  return `<section class="pr-route-history" aria-label="历史线路对照">
    ${changed.join("")}${pending.join("")}
    ${other.length ? `<details><summary><strong>${changed.length || pending.length ? "其他线路" : "历史线路对照"}</strong>
      <span>${summary}</span></summary>${other.join("")}</details>` : ""}
  </section>`;
}

function returnPathReport(rows,params,fail,changes) {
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
    ${routeHistory(changes,new Map(targets.map(k=>[k,returnDestinations[k][0]])),"4")}
    ${blocked ? '<div class="pr-icmp-note">ICMP 探测受限。请检查节点的插件授权和容器网络策略。非特权 ping 受限时，回程插件 0.2.0 可由已授权的 Agent 0.7.0 及以上版本代测，前提是系统允许 Agent 发送 ICMP。</div>' : ""}
    <div class="pr-route-head"><span>目标 / IP</span><span>途经骨干网</span><span>终点延迟</span></div>
    ${html}
    <p class="pr-note">展开查看逐跳 IP 和 AS 路径。* 表示该跳未回复。地区为 AS 登记地，线路按可见中间跳推断，无法区分 CN2 GIA 和 GT。</p>
  </section>`;
}

// Keep rounds separate. A missing TTL stays visible in the path, and the
// peer itself never contributes evidence for a domestic transit network.
function tcpRouteReport(rows,params,fail,changes) {
  const {region,carriers,ip,rounds,max_hops} = params || {};
  if (!["bj","sh","gd","sc"].includes(region) || !["4","6"].includes(ip) ||
      ![1,2,3].includes(rounds) || !Number.isSafeInteger(max_hops) || max_hops<1 || max_hops>25 ||
      !Array.isArray(carriers) || !carriers.length || new Set(carriers).size !== carriers.length ||
      !carriers.every(k => typeof k === "string" && Object.hasOwn(trinetCarriers,k))) fail();
  const labels = {hop:"中间跳",timeout:"未响应",unknown:"跳点未知",reached:"建连成功",refused:"连接被拒绝",
    unreachable:"不可达",dns_failed:"解析失败",no_public_address:"无公网地址",unavailable:"探测不可用",
    no_listener:"无法监听回包",deadline:"达到时限"};
  const notices = {
    no_listener:"Agent 无法接收此地址族的 ICMP 错误回包，未发起 TCP 探测。请核对 Agent 的 CAP_NET_RAW 和容器网络策略。",
    dns_failed:"节点无法解析该测试点的地址，请检查 DNS。",
    no_public_address:"解析结果中没有可用的公网地址，已停止本轮探测。",
    unavailable:"节点未能执行本轮探测，请检查 Agent 的本机权限和网络状态。",
    deadline:"已达到本次检测的时限，只有已完成的探测可供参考。",
  };
  const ms = r => r.rtt_ms === null ? "—" : r.rtt_ms.toFixed(2)+" ms";
  const regions = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames("zh-CN",{type:"region"}) : null;
  const network = r => r.status === "hop" && Object.hasOwn(returnNetworks,r.line) &&
    returnNetworks[r.line][0] === r.asn ? returnNetworks[r.line] : null;
  const step = r => {
    const owner = network(r)?.[1] || transitNames[r.asn];
    const regionName = r.country && (regions?.of(r.country) || r.country);
    const info = [r.asn ? "AS"+r.asn : "",owner,regionName && "登记地 "+regionName].filter(Boolean).map(esc).join(" · ");
    const text = r.address === null ? labels[r.status] : esc(r.address);
    const state = r.address !== null && r.status !== "hop" ?
      `<small data-pill="${r.status === "reached" ? "success" : "warning"}">${labels[r.status]}</small>` : "";
    return `<li><span>${r.hop}</span>
      <div><b>${r.status === "timeout" ? "* " : ""}${text}</b>${state}
        ${info ? `<small>${info}</small>` : ""}</div>
      <span>${ms(r)}</span></li>`;
  };
  let pos = 0;
  const panels = carriers.map((carrier,index) => {
    const name = trinetCarriers[carrier];
    const panel = "pr-tcp-"+carrier;
    const networks = new Set();
    const routes = [];
    let peer;
    for (let round=1;round<=rounds;round++) {
      const hops = [], chain = [];
      let ended = false;
      while (!ended && hops.length<max_hops) {
        const r = rows[pos++];
        if (!r || r.ip !== ip || r.target !== region+"_"+carrier || r.round !== round || r.hop !== hops.length+1 ||
            !Object.hasOwn(labels,r.status) || (r.address === null) !== (r.rtt_ms === null) ||
            (r.address === null && r.asn !== null) || (r.country !== null && (!r.asn || !/^[A-Z]{2}$/.test(r.country))) ||
            (r.line !== "unknown" && !network(r))) fail();
        if (r.address !== null && !(ip === "4" ? /^[0-9.]+$/ : /^[a-f0-9:]+$/).test(r.address)) fail();
        if (r.status === "reached" || r.status === "refused") {
          if (peer && peer !== r.address) fail();
          peer = r.address;
        }
        const mustRespond = ["hop","reached","refused"].includes(r.status);
        if (r.status !== "unreachable" && (r.address !== null) !== mustRespond) fail();
        hops.push(r);
        ended = !["hop","timeout","unknown"].includes(r.status);
        if (network(r)) networks.add(r.line);
        if (!ended && (!r.asn || chain.at(-1)?.asn !== r.asn)) chain.push(r);
      }
      const last = hops.at(-1);
      const state = ended ? labels[last.status] : "达到跳数上限";
      const path = chain.map(r => {
        if (!r.asn) return r.status === "timeout" ? '<i title="未响应">*</i>' : '<i title="AS 未知">?</i>';
        const transit = network(r)?.[1], title = transit || transitNames[r.asn];
        return `<span${title ? ` title="${esc(title)}"` : ""}>AS${r.asn}${transit ? ` <b>${esc(transit)}</b>` : ""}</span>`;
      }).join('<i aria-hidden="true">→</i>');
      const visible = chain.filter(r=>r.asn).map(r=>r.asn).join(",");
      const result = last.status === "reached" ? ms(last) : state;
      const tone = last.status === "reached" ? "success" : "warning";
      const note = notices[last.status];
      const id = panel+"-round-"+round;
      const button = `<button type="button" aria-controls="${id}" aria-pressed="${round===1}">
        <b>第 ${round} 轮</b><span class="pr-tcp-chain">${path || "无可见中间跳"}</span>
        <small data-pill="${tone}">${result}</small></button>`;
      const detail = `<div id="${id}" class="pr-tcp-round"${round===1 ? "" : " hidden"}>
        <div class="pr-route-summary"><strong>${name} · 第 ${round} 轮</strong>
          <span>${state}${note ? "" : " · "+hops.length+" 跳"}</span></div>
        ${note ? `<p class="pr-icmp-note">${note}</p>` : ""}
        ${!note || hops.length>1 ? `<div class="pr-path"><ol aria-label="${name}第 ${round} 轮逐跳记录">${hops.map(step).join("")}</ol></div>` : ""}
      </div>`;
      routes.push({visible,button,detail,connected:last.status==="reached",
        skipped:hops.length===1 && ["dns_failed","no_public_address","no_listener"].includes(last.status)});
    }
    const count = routes.every(r=>r.skipped) ? "未探测" : "建连 "+routes.filter(r=>r.connected).length+"/"+rounds;
    const known = new Set(routes.map(r=>r.visible).filter(Boolean));
    const comparison = rounds===1 ? "中间跳 AS 路径" : known.size>1 ? "本次各轮可见 AS 路径有差异" :
      !known.size || routes.some(r=>!r.visible) ? "可见 AS 不足以比较" : "本次各轮可见 AS 路径一致";
    const badges = [...networks].map(key => {
      const [asn,text,tone] = returnNetworks[key];
      return `<span class="pr-net pr-net-${tone}" title="AS${asn}">${text}</span>`;
    }).join("");
    return {
      card:`<button type="button" aria-controls="${panel}" aria-pressed="${!index}">
        <span><b>${name}</b><small>${count}</small></span>
        <span class="pr-lines">${badges || "未识别骨干网"}</span></button>`,
      content:`<section id="${panel}"${index ? " hidden" : ""}>
        <div class="pr-route-summary"><strong>${comparison}</strong><span>选择轮次查看逐跳记录</span></div>
        <div class="pr-tcp-rounds" role="group" aria-label="${name}中间跳 AS 路径">${routes.map(r=>r.button).join("")}</div>
        ${routes.map(r=>r.detail).join("")}
      </section>`,
    };
  });
  if (pos !== rows.length) fail();
  return `<section class="pr-tcp-report">
    <div class="pr-route-summary"><strong>${trinetRegions[region]} · IPv${ip} · TCP 80</strong>
      <span>${carriers.length} 个目标 · 每个目标 ${rounds} 轮</span></div>
    ${routeHistory(changes,new Map(carriers.map(c=>[region+"_"+c,trinetRegions[region]+trinetCarriers[c]])),ip)}
    <div class="pr-tcp-carriers" role="group" aria-label="选择运营商">${panels.map(p=>p.card).join("")}</div>
    ${panels.map(p=>p.content).join("")}
    <p class="pr-note">* 表示该跳未响应，? 表示 AS 未知。中间跳可能不回复，不能据此判断丢包或线路切换。</p>
    <p class="pr-note">AS 和登记地来自 IPtoASN 离线数据。登记地无法定位机房。途经网络仅依据可见中间跳，不据此判定商业套餐。</p>
  </section>`;
}

function bindTcpRouteReport(output) {
  const report = output.querySelector(".pr-tcp-report");
  if (!report) return;
  for (const group of report.querySelectorAll('[role="group"]')) {
    const buttons = group.querySelectorAll("button");
    for (const button of buttons) button.onclick = () => {
      for (const b of buttons) {
        b.setAttribute("aria-pressed",String(b === button));
        report.querySelector("#"+b.getAttribute("aria-controls")).hidden = b !== button;
      }
    };
  }
  // Keep the visible hop list aligned with the first highlighted transition.
  const first = report.querySelector(".pr-route-history > .pr-change");
  if (first) {
    const carrier = first.dataset.target.split("_")[1];
    report.querySelector('.pr-tcp-carriers [aria-controls="pr-tcp-'+carrier+'"]')?.click();
  }
}

// Both views use the same 22 system readings. Version 0.2.1 adds the actual
// sampling interval and two source states. Never use process names or PIDs
// to generate a shareable finding.
// The old plugin rounded rates to two decimals and reported no reason codes.
// Runtime includes process scans, so it can't substitute for the disk window.
function diagnosticDisk(m,params,speed,pct) {
  const rates = [m.read_mib_s,m.write_mib_s];
  const available = rates.every(Number.isFinite);
  const zero = available && rates.every(v => v === 0);
  const measured = Number.isSafeInteger(m.disk_sample_ms) && m.disk_sample_ms > 0;
  const entries = [["读取速率",speed(m.read_mib_s)],["写入速率",speed(m.write_mib_s)],["CPU I/O 等待",pct(m.iowait)]];
  if (measured) entries.push(["实测采样间隔",m.disk_sample_ms / 1000+" 秒"]);
  else if ([1,2].includes(params?.seconds)) entries.push(["设定采样间隔",params.seconds+" 秒"]);
  const errors = {
    1:"节点看不到所需的块设备统计文件。",
    2:"插件没有权限读取块设备统计。",
    3:"未找到可统计的磁盘设备。",
    4:"两次采样的设备列表发生变化，无法计算速率。",
    5:"设备计数器出现回退，无法计算速率。",
    6:"无法读取或解析块设备统计。",
  };
  const tag = !available ? "速率不可用" : !zero ? "有读写" : m.disk_state === 0 ? "未见读写" : "读数为零";
  const hint = !available ? errors[m.disk_state] || "未取得完整读写速率，报告未记录原因。" :
    zero && m.disk_state !== 0 ? "旧版速率保留两位小数，少量读写也可能显示为 0。" :
    "仅观察当前读写活动，不主动测速。";
  return ["磁盘读写",entries,{tag,hint,disk:true}];
}

function diagnosticPressure(m,pct) {
  const readings = [["CPU 等待",m.cpu_psi],["内存等待",m.mem_psi],["I/O 等待",m.io_psi]];
  const count = readings.filter(([,v]) => Number.isFinite(v)).length;
  const hint = "PSI 反映最近 10 秒内，至少一项任务因等待相应资源而停顿的平均时间占比。";
  if (count) {
    const entries = readings.map(([label,v]) => [label,pct(v)]);
    const tag = count === readings.length ? "全部可用" : "部分可用";
    return ["资源压力 · PSI",entries,{tag,hint}];
  }
  const [tag,reason] = ({
    1:["接口缺失","节点上未找到 /proc/pressure 下的 CPU、内存和 I/O 统计文件。"],
    2:["权限不足","读取 PSI 统计时遇到权限限制，本次没有 CPU、内存和 I/O 等待读数。"],
    4:["读取异常","无法读取或解析 CPU、内存和 I/O 压力统计。"],
  })[m.psi_state] || ["无读数","没有 CPU、内存和 I/O 压力读数，报告未记录原因。"];
  return ["资源压力 · PSI",[],{tag,hint,reason:reason+"仅凭本次采样无法判断内核是否支持或已启用 PSI。"}];
}

function diagnosticOverview(rows,params) {
  const m = Object.fromEntries(rows.filter(r => r.rank === 0).map(r => [r.kind,r.value]));
  const shown = (v,unit="") => Number.isFinite(v) ? String(v) + unit : "—";
  const pct = v => shown(v,"%");
  const size = v => v >= 1024 ? shown(+(v/1024).toFixed(2)," GiB") : shown(v," MiB");
  const speed = v => v > 0 && v < 0.01 ? "< 0.01 MiB/s" : shown(Number.isFinite(v) ? +v.toFixed(2) : v," MiB/s");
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
  const missing = !enough || ["cpu_psi","io_psi","mem_psi","read_mib_s","write_mib_s","load1","load5","load15",
    "running","blocked","cores","swap_in_mib_s","swap_out_mib_s"].some(k=>m[k]==null) || (!swapOff && swap == null);
  const summary = issues.length ? `发现 ${issues.length} 项压力信号${missing ? "，部分指标不可用" : ""}` :
    !enough ? "可用指标不足，无法完整判断" :
    missing ? "部分指标不可用，已测项未见异常" : "本次采样未见明显瓶颈";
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
    diagnosticDisk(m,params,speed,pct),
    diagnosticPressure(m,pct),
  ];
  const notes = [
    "短时采样仅反映节点可见的系统活动，容器内可能包含宿主机数据。",
    ...(groups.some(([,entries])=>entries.some(([,v])=>v.includes("—"))) ? ["横线表示缺少读数。"] : []),
  ];
  return {m,ram,pct,size,groups,issues,summary,notes,missing};
}

function diagnosticGroup([title,entries,info],escape) {
  return `<div class="pd-title"><strong>${escape(title)}</strong>${info ? `<span>${escape(info.tag)}</span>` : ""}</div>
    ${entries.length ? `<dl>${entries.map(([label,value]) =>
      `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`).join("")}</dl>` : ""}
    ${info?.reason ? `<p class="pd-reason">${escape(info.reason)}</p>` : ""}
    ${info ? `<p class="pd-hint">${escape(info.hint)}</p>` : ""}`;
}

function diagnosticReport(rows,params) {
  const {m,pct,size,groups,issues,summary,notes,missing} = diagnosticOverview(rows,params);
  const findings = issues.map(({title,evidence,action}) =>
    `<div class="pd-issue"><b>${esc(title)}</b><p>${esc(evidence)}${esc(action)}</p></div>`).join("");
  const diskAction = `<button type="button" id="pr-disk-benchmark" hidden>打开硬件测评 · 仅测磁盘${pluginIcon("arrow-right",14)}</button>
    <span class="pd-fallback">主动测速请使用「硬件测评」。</span>`;
  const tiles = groups.map(group =>
    `<div class="pd-group">${diagnosticGroup(group,esc)}${group[2]?.disk ? diskAction : ""}</div>`).join("");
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
  const tone = issues.length ? "pd-warn" : missing ? "pd-muted" : "pd-clear";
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
