"use strict";

// An export is a new, small projection of a validated run. Never copy rows,
// private report markup, manifest labels, run parameters or arbitrary strings.
const checkupReport = (() => {
  const formats = {
    load:["0.1.0","0.2.0","0.2.1"], media:["0.1.0","0.2.0","0.2.1"], trace:["0.1.0"],
    backtrace:["0.1.0","0.2.0"], benchmark:["0.1.0","0.2.0","0.3.0","0.4.0"],
    ipquality:["0.1.0","0.2.0"], security:["0.1.0","0.2.0"], docker:["0.1.0"],
    mailcheck:["0.1.0"], netdiag:["0.1.0"], trinet:["0.1.0"], tcproute:["0.1.0"], regionspeed:["0.1.0","0.2.0"],
  };
  // Mirror the field review boundary in report-shares.js. Benchmark and
  // IP quality also require the user's explicit selection in the export UI.
  const columns = {
    load:{window_min:"integer",load:"number",status:"enum"},
    diagnostics:{kind:"enum",rank:"integer",pid:"integer",name:"string",value:"number"},
    trace:{hop:"integer",address:"string",rtt_ms:"number",status:"enum",destination:"string"},
    backtrace:{target:"enum",hop:"integer",address:"string",rtt_ms:"number",asn:"integer",
      country:"string",status:"enum",line:"enum"},
    benchmark:{kind:"enum",note:"string",rank:"integer",status:"enum",value:"number"},
    ipquality:{detail:"string",kind:"enum",label:"string",rank:"integer",status:"enum",value:"number"},
  };
  columns.matrix={...columns.ipquality,abuse:"enum",blocklist:"enum",network_type:"enum",proxy:"enum",
    reason:"enum",tor:"enum",vpn:"enum"};

  const check = ok => { if (!ok) throw Error("invalid_report"); };
  const number = n => Number.isFinite(n) && n>=0;
  const fmt = (n,unit="") => !number(n) ? "未测" :
    (n>0 && n<0.01 ? "小于 0.01" : String(+n.toFixed(2)))+unit;
  const counted = (rows,fn) => rows.filter(fn).length;
  const values = rows => new Map(rows.filter(r=>r.rank===0).map(r=>[r.kind,r]));
  const result = (items,partial,shared=null) => ({items,partial:!!partial,shared});
  const incomplete = rows => rows.some(r=>["unavailable","partial","failed"].includes(r.status));

  function load(rows,params,version) {
    if (version==="0.1.0") {
      const items=rows.map(r=>{
        check([1,5,15].includes(r.window_min));
        return [r.window_min+" 分钟负载",fmt(r.status==="ok"?r.load:null)];
      });
      return result(items,incomplete(rows),items);
    }
    // Project the reviewed system prefix only, as in shareSnapshot().
    // A process row cannot become a public metric by claiming rank zero.
    const keys=["cores","load1","load5","load15","cpu_busy","iowait","steal","mem_total_mib","mem_available_mib",
      "swap_total_mib","swap_free_mib","read_mib_s","write_mib_s","swap_in_mib_s","swap_out_mib_s",
      "cpu_psi","io_psi","mem_psi","running","blocked","visible","truncated"];
    if (version==="0.2.1") keys.push("disk_sample_ms","disk_state","psi_state");
    const metrics=rows.slice(0,keys.length);
    check(metrics.length===keys.length && metrics.every((r,i)=>
      r.kind===keys[i] && r.rank===0 && r.pid===null && r.name===null));
    const {m,ram,summary,missing}=diagnosticOverview(metrics,params);
    const pressure=[m.cpu_psi,m.mem_psi,m.io_psi];
    const disk=[m.read_mib_s,m.write_mib_s];
    const items=[
      ["采样结论",summary],
      ["CPU 忙碌 / Steal",fmt(m.cpu_busy,"%")+" / "+fmt(m.steal,"%")],
      ["负载 1 / 5 / 15 分钟",[m.load1,m.load5,m.load15].map(v=>fmt(v)).join(" / ")],
      ["内存使用率",fmt(ram,"%")],
      ["磁盘读 / 写",disk.every(number) ? disk.map(v=>fmt(v)).join(" / ")+" MiB/s" :
        ["","缺少设备统计","无权读取设备统计","没有可统计设备","采样设备有变化","计数器回退","读取异常"][m.disk_state] || "速率不可用"],
      ["PSI 处理器 / 内存 / I/O",pressure.some(number) ? pressure.map(v=>fmt(v,"%")).join(" / ") :
        ["","缺少 PSI 接口","无权读取 PSI","","读取异常"][m.psi_state] || "无读数"],
    ];
    return result(items,missing,items);
  }

  function media(rows,params,version) {
    const families=params.ip==="both"?[4,6]:[Number(params.ip)];
    const fields=["service","ip_version","status","reason","region_hint","region_source","http_status","elapsed_ms","truncated"];
    if (mediaLabels.hasEvidence(version)) fields.push("access","dns_evidence");
    check(Array.isArray(params.services) && rows.length===families.length*params.services.length);
    const seen=new Set();
    const evidence=rows.map(r=>{
      const key=r.service+"/"+r.ip_version;
      check(Object.keys(r).length===fields.length && fields.every(k=>Object.hasOwn(r,k)) &&
        typeof r.service==="string" && Object.hasOwn(mediaLabels.names,r.service) && params.services.includes(r.service) &&
        families.includes(r.ip_version) && !seen.has(key));
      seen.add(key);
      return mediaLabels.interpret(r,version);
    });
    const items=[], shared=[];
    for (const family of families) {
      const samples=evidence.filter(s=>s.ip_version===family);
      const count=status=>counted(samples,s=>s.status===status);
      const label="IPv"+family;
      const overview=[label+" 公开页面",count("reachable")+" 可达 · "+count("restricted")+" 受限 · "+
        count("unknown")+" 未知 · "+count("network_error")+" 异常"];
      items.push(overview);
      shared.push(overview);
      const access=samples.filter(s=>s.status==="reachable" && s.access);
      if (access.length) {
        items.push([label+" 服务证据",access.map(s=>mediaLabels.names[s.service]+" "+s.access).join("、")]);
        shared.push([label+" 有额外证据",access.length+" 项"]);
      }
      const restricted=samples.filter(s=>s.status==="restricted");
      if (restricted.length) items.push([label+" 访问受限",restricted.map(s=>mediaLabels.names[s.service]).join("、")]);
    }
    const limit=["检测范围","匿名页面，不验证实际播放或账号权限"];
    items.push(limit);
    shared.push(limit);
    return result(items,evidence.some(s=>["unknown","network_error"].includes(s.status)),shared);
  }

  function trace(rows) {
    const last=rows.at(-1);
    check(rows.every((r,i)=>r.hop===i+1));
    const items=[
      ["目标状态",last.status==="hop"?"未确认到达":pluginStatusLabels[last.status] || "未确认到达"],
      ["返回响应",counted(rows,r=>number(r.rtt_ms))+" / "+rows.length+" 跳"],
      ["终点往返延迟",fmt(last.status==="reached"?last.rtt_ms:null," ms")],
    ];
    return result(items,last.status!=="reached",items);
  }

  function routes(rows,tcp) {
    const paths=new Set(), lines=new Set();
    for (const r of rows) {
      paths.add(r.target+"/"+(tcp?r.round:1));
      const line=Object.hasOwn(returnNetworks,r.line) && returnNetworks[r.line];
      if (r.status==="hop" && line && line[0]===r.asn) lines.add(line[1]);
    }
    const reached=counted(rows,r=>r.status==="reached");
    const refused=counted(rows,r=>r.status==="refused");
    const basics=[
      [tcp?"终点响应轮次":"到达目标",(reached+refused)+" / "+paths.size],
      ["超时跳数",counted(rows,r=>r.status==="timeout")+" / "+rows.length],
      ["终点延迟中位数",fmt(median(rows.filter(r=>r.status==="reached").map(r=>r.rtt_ms))," ms")],
    ];
    const items=[...basics];
    if (refused) items.push(["终点拒绝连接",refused+" 次"]);
    items.push(["观测到的途经网络",[...lines].join("、") || "未识别"]);
    return result(items,reached+refused<paths.size,tcp?null:basics);
  }

  function ipquality(rows,params,version) {
    const data=values(rows), items=[];
    const sources=["ScoreIP","IP99","FFraud","ipto"];
    const flags={proxy:"代理",vpn:"VPN",tor:"Tor",abuse:"滥用",blocklist:"黑名单"};
    for (const family of [4,6]) {
      const suffix="_v"+family, label="IPv"+family;
      const exit=data.get("ip"+suffix);
      check(exit);
      if (exit.status==="unavailable") {
        items.push([label,"未取得出口"]);
        continue;
      }
      const scores=[], hits=[], missing=[];
      for (const source of sources) {
        const row=data.get(source.toLowerCase()+suffix);
        check(row && (row.value===null || number(row.value) && row.value<=100));
        if (row.status==="unavailable") { missing.push(source); continue; }
        if (number(row.value)) scores.push(source+" "+fmt(row.value));
        if (version==="0.2.0") {
          const signals=Object.keys(flags).filter(key=>row[key]==="hit").map(key=>flags[key]);
          if (signals.length) hits.push(source+" "+signals.join("、"));
        }
      }
      items.push([label+" 各源分数",scores.join(" · ") || "未取得评分"]);
      if (hits.length) items.push([label+" 明确命中",hits.join(" · ")]);
      if (version==="0.2.0" && data.get("ipinfo"+suffix)?.status==="unavailable") missing.push("IPinfo");
      if (missing.length) items.push([label+" 暂无结果",missing.join("、")]);
    }
    return result(items,incomplete(rows),items);
  }

  function benchmark(rows,params,version) {
    const data=values(rows), chosen=params.items;
    check(Array.isArray(chosen) && benchmarkDisplay({id:"featherprobe-benchmark",version},rows,["note"],chosen,params.disk_mode));
    const items=[];
    let partial=false;
    function metric(label,unit,...keys) {
      const measurements=keys.map(key=>{
        const row=data.get(key);
        if (row?.status!=="ok" || !number(row.value)) partial=true;
        return fmt(row?.status==="unavailable"?null:row?.value)+(row?.status==="partial"?"（部分）":"");
      });
      items.push([label,measurements.join(" / ")+(measurements.every(v=>v==="未测")?"":unit)]);
    }
    if (chosen.includes("cpu")) {
      const quota=data.get("cpu_quota_pct")?.value;
      metric(number(quota) && quota<100?"单核分数（配额受限）":"单核分数"," 分","cpu_score");
      if (params.cpu_threads>1) metric("多线程运算"," ops/s","cpu_multi_ops");
    }
    if (chosen.includes("memory")) {
      metric("内存拷贝"," MiB/s","memory_mib_s");
      if (params.memory_mode==="deep") {
        metric("内存读 / 写"," MiB/s","memory_read_mib_s","memory_write_mib_s");
        metric("内存延迟"," ns","memory_latency_ns");
      }
    }
    if (chosen.includes("disk")) {
      const storage=data.get("disk_fs")?.value===1?"内存盘":"临时文件";
      if (params.disk_mode!=="random4k") metric(storage+"顺序读 / 写"," MiB/s","disk_read_mib_s","disk_write_mib_s");
      if (["both","random4k"].includes(params.disk_mode))
        metric(storage+" 4K 读 / 写"," IOPS","random_read_iops","random_write_iops");
    }
    if (chosen.includes("network")) {
      metric("Cloudflare 下载 / 上传"," Mbps","download_mbps","upload_mbps");
      metric("延迟 / 抖动"," ms","latency_ms","jitter_ms");
    }
    return result(items,partial,items);
  }

  function netdiag(rows) {
    const items=[];
    const settings={congestion:"默认拥塞控制",available:"可用算法",qdisc:"默认队列"};
    const errors={missing:"接口缺失",denied:"无读取权限",no_route:"无可用路径",multiple_origins:"存在多个起源",
      no_reply:"无应答",rate_limited:"请求限流",dns_failed:"解析失败",timeout:"超时",source_changed:"样本不可比"};
    for (const r of rows) {
      const error=Object.hasOwn(errors,r.reason)?errors[r.reason]:"不可用";
      if (Object.hasOwn(settings,r.kind)) items.push([settings[r.kind],r.status==="ok"?r.value:error]);
      if (r.kind==="bgp") {
        const neighbors=rows.filter(n=>n.kind==="neighbor" && n.ip===r.ip);
        items.push(["IPv"+r.ip+" BGP",r.asn===null?error:"起源 AS"+r.asn+" · "+
          (neighbors.length?"相邻 "+neighbors.map(n=>"AS"+n.asn).join("、"):"无相邻样本")]);
      }
      if (r.kind==="nat") {
        const translation=r.translation==="translated"?"有转换":"未见转换";
        const mapping=r.mapping==="changed"?"双点不同":r.mapping==="stable"?"双点一致":"仅单点应答";
        items.push(["IPv"+r.ip+" UDP 映射",r.translation==="unknown"?error:translation+" · "+mapping]);
      }
    }
    return result(items,incomplete(rows));
  }

  function median(samples) {
    const sorted=samples.filter(number).sort((a,b)=>a-b);
    const middle=Math.floor(sorted.length/2);
    return !sorted.length?null:sorted.length%2?sorted[middle]:(sorted[middle]+sorted[middle-1])/2;
  }

  function trinet(rows) {
    const sum=key=>rows.reduce((n,r)=>n+r[key],0);
    const items=[
      ["TCP 建连成功 / 尝试",sum("successful")+" / "+sum("attempts")+" 次"],
      ["建连超时",sum("timeouts")+" 次"],
    ];
    for (const [key,name] of Object.entries(trinetCarriers)) {
      const group=rows.filter(r=>r.carrier===key);
      if (!group.length) continue;
      const latency=group.map(r=>r.median_ms).filter(number);
      items.push([name+" 各点中位数范围",latency.length?
        fmt(Math.min(...latency))+"–"+fmt(Math.max(...latency))+" ms · "+latency.length+"/"+group.length+" 点":"无有效样本"]);
    }
    return result(items,rows.some(r=>r.status!=="ok"));
  }

  function regionspeed(rows,params) {
    check(!params.targets.some(regionSpeedPoolTarget));
    const items=[["有效负载",fmt(rows.reduce((n,r)=>n+r.bytes,0)/1048576," MiB")]];
    for (const target of params.targets) {
      const group=rows.filter(r=>r.target===target);
      items.push([regionSpeedSites[target][0],group.map(r=>regionSpeedDirections[r.direction]+" "+
        fmt(r.mbps," Mbps")+(r.status==="partial"?"（部分）":"")).join(" · ")]);
    }
    return result(items,incomplete(rows));
  }

  function mailcheck(rows) {
    const labels={office25:"Microsoft 365 · 25",gmail465:"Gmail · 465",office587:"Microsoft 365 · 587"};
    const ptr={confirmed:"回指一致",mismatch:"回指不一致",missing:"无 PTR",unverified:"待核实"};
    const signals={hit:"命中",clear:"未命中",unknown:"未知"};
    const items=rows.map(r=>{
      const ip="IPv"+r.ip+" ";
      if (r.kind==="dns") return [ip+"反向 DNS",ptr[r.ptr] || "未取得结果"];
      if (r.kind==="reputation") return [ip+"ipto 一般信誉",r.blocklist===null ? "未取得结果" :
        "黑名单"+signals[r.blocklist]+" · 滥用"+signals[r.abuse]];
      const answer=r.tcp_ms===null?"未连通":r.tls==="failed"?"TLS 未通过":
        r.code===220?"收到 220":r.code?"响应 "+r.code:"已连接，未确认欢迎响应";
      return [ip+labels[r.kind],answer];
    });
    items.push(["检测边界","未发信，不代表实际送达"]);
    return result(items,incomplete(rows));
  }

  function privateSystem(rows,labels) {
    const data=values(rows);
    const items=labels.map(([key,label,unit])=>{
      const row=data.get(key);
      // A fallback "updates" count may include non-security updates.
      const missing=row?.status==="unavailable" || (key==="updates" && row?.label!=="available");
      return [label,fmt(missing?null:row?.value,unit)];
    });
    return result(items,incomplete(rows) || items.some(([,v])=>v==="未测"));
  }

  const project={
    load,media,trace,ipquality,benchmark,mailcheck,netdiag,trinet,regionspeed,
    backtrace:rows=>routes(rows,false),
    tcproute:rows=>routes(rows,true),
    security:rows=>privateSystem(rows,[["ssh_failed","SSH 失败日志"," 行"],["listen_any","通配监听"," 项"],
      ["uid0_accounts","UID 0 账户"," 个"],["updates","安全更新"," 项"]]),
    docker:rows=>privateSystem(rows,[["containers","可见容器"," 个"],["running","运行中"," 个"],
      ["empty","无进程容器组"," 个"],["memory_total_mib","容器内存"," MiB"]]),
  };

  function summarize(plugin,run) {
    try {
      const {id,version,schema_version,descriptor_sha256}=plugin;
      const {report,params}=run;
      const name=id.slice("featherprobe-".length);
      check(id==="featherprobe-"+name && Object.hasOwn(formats,name) && formats[name].includes(version) &&
        run.status==="succeeded" && run.plugin===id && report.plugin===id && schema_version===1 &&
        report.schema_version===1 && run.schema_version===1 && run.version===version && report.version===version &&
        (run.descriptor_sha256??null)===(descriptor_sha256??null) && params && Array.isArray(report.results) &&
        report.results.length>0 && report.results.length<=512);
      if (name!=="media") {
        check(plugin.standard_version==="1.1" && /^[a-f0-9]{64}$/.test(descriptor_sha256));
        const key=name==="load" && version!=="0.1.0"?"diagnostics":
          name==="ipquality" && version==="0.2.0"?"matrix":name;
        const profile=columns[key], fields=plugin.report.fields;
        if (profile) check(Object.keys(profile).length===Object.keys(fields).length &&
          Object.entries(profile).every(([field,type])=>fields[field]?.type===type));
        // Reuse the runner's type, unique key and plugin-specific checks.
        // Its returned private HTML never enters the export or the summary.
        pluginReportViews(plugin,run);
      }
      const summary=project[name](report.results,params,version);
      check(summary.items.length && summary.items.every(([key,value])=>typeof key==="string" && typeof value==="string"));
      if (summary.shared) {
        check(name==="media" || Object.hasOwn(columns,name));
        summary.shared=summary.shared.map(([label,value])=>[label,value]);
      }
      return summary;
    } catch {
      return result([["报告","无法核对报告格式，请查看单项结果"]],true);
    }
  }
  return {summarize};
})();
