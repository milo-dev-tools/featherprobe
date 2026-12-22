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
  hop:"中间跳", reached:"已到达目标", timeout:"超时", unreachable:"不可达",
  refused:"连接被拒绝", unavailable:"不可用", unknown:"无法确认",
};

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
  if (plugin.id === "nodepulse-backtrace") return returnPathReport(rows,run.params,fail);
  if (!rows.length) return '<div class="pr-empty">检测完成，没有符合条件的记录。</div>';

  const unit = key => pluginUnits[fields[key].unit] || "";
  const title = key => fields[key].label + (unit(key) ? "（" + unit(key) + "）" : "");
  const display = value => value === null ? "暂无数据" : value === true ? "是" : value === false ? "否" : String(value);
  const cell = (key,value) => key === "status" && fields[key].type === "enum" && Object.hasOwn(pluginStatusLabels,value)
    ? pluginStatusLabels[value] : display(value);
  const measured = (row,key) => display(row[key]) + (row[key] !== null && unit(key) ? " " + unit(key) : "");
  const status = (row,view) => {
    const value = row[view.field];
    const [tone,glyph] = view.positive.includes(value) ? ["good","circle-check"] :
      view.negative.includes(value) ? ["bad","circle-alert"] : ["neutral","circle-minus"];
    const text = value === "ok" && tone === "good" ? "正常" :
      value === "unavailable" && tone === "bad" ? "不可用" : display(value);
    return `<span class="pr-tag pr-${tone}" title="${esc(display(value))}">${pluginIcon(glyph,14)}${esc(text)}</span>`;
  };

  // Keep all metrics and status values for one key together. No aggregation.
  const summaries = views.filter(v => v.type === "metric" || v.type === "status");
  const summariesHtml = summaries.length ? `<div class="pr-highlights">${rows.map(row => {
    const heading = keys.map(key => measured(row,key)).join(" · ");
    return `<section class="pr-highlight"><strong>${esc(heading)}</strong>
      ${summaries.map(v => `<div class="pr-${v.type}"><span>${esc(fields[v.field].label)}</span>
        ${v.type === "status" ? status(row,v) : `<b>${esc(measured(row,v.field))}</b>`}</div>`).join("")}</section>`;
  }).join("")}</div>` : "";

  const table = ({columns}) => {
    const headings = columns.map(key => esc(title(key)));
    const badges = columns.map(key => views.find(v => v.type === "status" && v.field === key));
    return `<div class="pr-scroll"><table class="pr-table" style="--columns:${columns.length}">
      <thead><tr>${headings.map(h => `<th scope="col">${h}</th>`).join("")}</tr></thead>
      <tbody>${rows.map(row => `<tr>${columns.map((key,i) =>
        `<td data-field="${headings[i]}">${badges[i] ? status(row,badges[i]) : esc(cell(key,row[key]))}</td>`).join("")}</tr>`).join("")}</tbody>
    </table></div>`;
  };

  function chart({x,y,style}) {
    const values = rows.map(row => row[y]).filter(value => value !== null);
    const caption = title(y) + " · " + title(x);
    if (!values.length) return `<figure class="pr-chart"><figcaption>${esc(caption)}</figcaption>暂无数据</figure>`;
    if (!values.every(Number.isFinite)) fail();
    // Zero is an explicit baseline, including for negative and all-zero data.
    const low = Math.min(0,...values), span = Math.max(0,...values) - low || 1;
    const height = value => (value-low) / span * 100;
    const zero = height(0), line = style === "line";
    let path = "", connect = false;
    const lanes = rows.map((row,i) => {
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
    const curve = line ? `<svg aria-hidden="true" viewBox="0 0 ${rows.length} 100" preserveAspectRatio="none">
      <path d="${path}" vector-effect="non-scaling-stroke"/></svg>` : "";
    return `<figure class="pr-chart"><figcaption>${esc(caption)}</figcaption>
      <div class="pr-scroll"><div class="pr-plot" style="--zero:${zero}%;--points:${rows.length}">
        ${curve}${lanes}</div></div></figure>`;
  }
  return summariesHtml + views.filter(v => v.type === "chart").map(chart).join("") +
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
