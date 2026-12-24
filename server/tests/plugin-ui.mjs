// node --test tests/plugin-ui.mjs. Exercise the panel's pure render and
// capability checks with the actual Hub catalog, without Worker credentials.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import { catalog } from "../src/plugins.js";
import loadDoc from "../public/plugins/load/0.2.0/plugin.json" with { type:"json" };
import ipDoc from "../public/plugins/ipquality/0.1.0/plugin.json" with { type:"json" };
import loadReport from "../../plugins/load/previous/report.example.json" with { type:"json" };
import snapshotDoc from "../public/plugins/load/0.1.0/plugin.json" with { type:"json" };
import snapshotReport from "../../docs/plugin-v1.1/template/report.example.json" with { type:"json" };
import traceSample from "../../plugins/trace/report.example.json" with { type:"json" };
import backtraceSample from "../../plugins/backtrace/report.example.json" with { type:"json" };
import ipSample from "../../plugins/ipquality/previous/report.example.json" with { type:"json" };
import securitySample from "../../plugins/security/report.example.json" with { type:"json" };

const root = new URL("../public/",import.meta.url);
const listener = { addEventListener(){} };
const ui = vm.createContext({
  document:{ ...listener, getElementById:() => listener, createElement:() => ({}) }, window:listener,
  api:path => path === "/api/plugins" ? catalog().json() : {latest:null,previous:null},
  scheduleRender(){}, state:{loggedIn:true}, clearTimeout, countryFlag:() => "",
  esc:value => String(value).replaceAll("&","&amp;").replaceAll("<","&lt;")
    .replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;"),
});
for (const file of ["plugin-icons.js","plugins.js","plugin-report.js","plugin-runner.js","plugin-store.js"]) {
  vm.runInContext(await readFile(new URL(file,root),"utf8"),ui,{filename:file});
}
const plugins = await ui.pluginCatalog();
const load = plugins.find(p => p.id === "nodepulse-load");
const descriptor = ({manifest,report,views,standard_version,metadata}) =>
  ({...manifest,report,views,standard_version,metadata});
const snapshot = descriptor(snapshotDoc);
const trace = plugins.find(p => p.id === traceSample.plugin);
const backtrace = plugins.find(p => p.id === backtraceSample.plugin);
const media = plugins.find(p => p.id === "nodepulse-media");
const caps = ["plugins_v1","plugin_manage_v1","plugin_install_v1","plugin_generic_v1"];
const entry = {id:load.id,version:load.version,schema_version:1,descriptor_sha256:load.descriptor_sha256,enabled:true};
const info = (plugins, extra={}, product=load) => ui.pluginInfo({
  online:true,hello:{arch:"aarch64",agent_version:"0.5.0",capabilities:caps,plugins_reported_at:1,plugins,...extra},
},product);

test("only Agent 0.8.0 needs the repository migration for new downloads", () => {
  const previous = {...entry,version:"0.1.0",update_available:true,descriptor_sha256:"a".repeat(64)};
  for (const p of [load,media,trace,backtrace]) {
    const blocked = info([],{agent_version:"0.8.0"},p);
    assert.equal(blocked.oldOrigin,true);
    assert.equal(blocked.action,null);
    assert.equal(blocked.label,"需升级 Agent");
    assert.equal(info([],{agent_version:"0.8.1"},p).action,"install");
  }
  assert.equal(info([previous],{agent_version:"0.8.0"}).action,null);
  for (const agent_version of ["0.7.0","0.8.1","0.10.0"])
    assert.equal(info([previous],{agent_version}).action,"update");
  const current = info([entry],{agent_version:"0.8.0"});
  assert.ok(current.ready && current.managed && !current.needsUpgrade);
  const disabled = info([{...entry,enabled:false}],{agent_version:"0.8.0"});
  assert.ok(disabled.current && disabled.managed && !disabled.needsUpgrade);
});

test("store selection filters the entire fleet and keeps duplicate names distinct by ID", () => {
  const fleet = Array.from({length:142}, (_,i) => ({
    id:"srv_"+String(i).padStart(3,"0"), name:i===77 || i===78 ? "同名节点" : "节点"+i,
    group:i%2 ? "亚洲" : "", online:i!==78, hello:{hostname:"edge-"+i},
  }));
  const pick = options => ui.pluginServerPage(fleet,null,options);
  assert.equal(pick().rows.length,8);
  assert.equal(pick().pages,18);
  assert.equal(pick({page:1}).rows[0].id,"srv_008");
  assert.equal(pick({query:"同名节点"}).total,2);
  assert.equal(pick({query:"同名节点",group:"g:亚洲"}).rows[0].id,"srv_077");
  assert.equal(pick({query:"同名节点",group:"g:"}).rows[0].id,"srv_078");
  assert.equal(pick({query:" SRV_078 ",filter:"online"}).total,0);
  assert.equal(pick({query:"EDGE-78",filter:"down"}).rows[0].id,"srv_078");
  fleet.pop();
  const last = pick({page:99});
  assert.equal(last.index,17);
  assert.equal(last.rows.length,5);
  const empty = pick({query:"no matches",page:99});
  assert.equal(empty.index,0);
  assert.equal(empty.rows.length,0);
});

test("store install filter excludes offline, unreported, unauthorized and installed nodes", () => {
  const hello = {arch:"aarch64",agent_version:"0.5.0",capabilities:caps,plugins_reported_at:1,plugins:[]};
  const node = {online:true,hello};
  const fleet = [
    {...node,id:"ready"}, {...node,id:"offline",online:false}, {...node,id:"waiting",plugins_pending:true},
    {...node,id:"legacy",hello:{...hello,agent_version:"0.3.0"}},
    {...node,id:"no-grant",hello:{...hello,capabilities:caps.filter(c => c!=="plugin_install_v1")}},
    {...node,id:"enabled",hello:{...hello,plugins:[entry]}},
    {...node,id:"disabled",hello:{...hello,plugins:[{...entry,enabled:false}]}},
  ];
  const ids = filter => ui.pluginServerPage(fleet,load,{filter}).rows.map(n => n.id);
  assert.deepEqual(ids("available"),["ready"]);
  assert.deepEqual(ids("missing"),["ready","legacy","no-grant"]);
  assert.deepEqual(ids("installed"),["enabled","disabled"]);
  assert.deepEqual(ids("off"),["disabled"]);
  fleet[0].online = false;
  assert.deepEqual(ids("available"),[]);
});

test("generic actions require a matching Agent version, capability, architecture and digest", () => {
  assert.equal(info([]).action,"install");
  assert.equal(info([entry]).ready,true);
  assert.equal(info([entry],{agent_version:"0.10.0"}).ready,true);
  assert.equal(info([{...entry,enabled:false}]).ready,false);
  assert.equal(info([{...entry,version:"0.0.1",update_available:true}]).action,"update");
  for (const stale of [{agent_version:"0.4.9"},{agent_version:"bad"},
    {arch:"armv7"},{capabilities:caps.slice(0,3)},{plugins_reported_at:null}]) {
    assert.equal(info([],stale).action,null);
    assert.equal(info([entry],stale).ready,false);
    assert.equal(info([entry],stale).managed,false);
  }
  const mismatch = info([{...entry,descriptor_sha256:"0".repeat(64)}]);
  assert.ok(mismatch.mismatch && !mismatch.ready && !mismatch.managed);
  const noGrant = {capabilities:caps.filter(c => c !== "plugin_install_v1")};
  assert.equal(info([entry],noGrant).managed,false);
  assert.equal(info([entry],noGrant).ready,true);
  assert.equal(info([],noGrant,media).managed,true);
  assert.equal(info([],{agent_version:"0.3.0",capabilities:caps.slice(0,3)},media).action,"install");
});

const render = (p,rows,windows=["1","5","15"]) => ui.pluginReportViews(p,{params:{windows},report:{results:rows}});
async function settings(plugin) {
  const elements = new Map();
  const $ = ui.$ = id => {
    if (!elements.has(id)) elements.set(id,{dataset:{},after(){},replaceChildren(){},querySelector:$,parentElement:{}});
    return elements.get(id);
  };
  const installed = {...entry,id:plugin.id,version:plugin.version,descriptor_sha256:plugin.descriptor_sha256};
  ui.state.servers = new Map([["de",{id:"de",name:"DE",online:true,
    hello:{arch:"aarch64",agent_version:plugin.metadata.min_agent_version,capabilities:caps,
      plugins_reported_at:1,plugins:[installed]}}]]);
  const runner = vm.runInContext("nodePlugins",ui);
  await runner.open("de",plugin.id);
  assert.equal($("pr-form").hidden,false);
  assert.equal($("pr-state").dataset.pill,"success");
  return $("pr-fields").innerHTML;
}

test("trace settings label the signed options without changing their submitted values", async () => {
  const html = await settings(trace);
  assert.match(html,/<option value="cloudflare" selected>Cloudflare<\/option>/);
  assert.match(html,/<option value="google">Google<\/option>/);
  assert.match(html,/<option value="alidns">阿里云公共 DNS<\/option>/);
  assert.match(html,/IPv4.*IPv6/s);
  assert.match(html,/最大跳数<input[^>]+min="1" max="32"/);
  assert.match(html,/每跳超时（毫秒）<input[^>]+min="100" max="1000"/);
});

test("runner returns to its list or the active server and labels duplicate names with their IDs", async () => {
  const visit = {initialServer:"de",serverId:"de",drawer:false};
  assert.equal(ui.runnerReturnsToDrawer(visit),false);
  assert.equal(ui.runnerReturnsToDrawer({...visit,drawer:true}),true);
  assert.equal(ui.runnerReturnsToDrawer({...visit,serverId:"hk"}),true);

  await settings(load);
  const runner = vm.runInContext("nodePlugins",ui);
  const select = ui.$("pr-server");
  assert.equal(select.title,"DE");
  const node = ui.state.servers.get("de");
  ui.state.servers.set("second",{...node,id:"second"});
  runner.sync();
  assert.equal(select.title,"de · DE");
  assert.match(select.innerHTML,/second · DE/);
  ui.state.servers.delete("second");
  runner.sync();
  assert.equal(select.title,"DE");
});

test("backtrace requires an ICMP-capable Agent and selects all 13 fixed destinations", async () => {
  assert.equal(info([],{agent_version:"0.5.0"},backtrace).action,null);
  assert.equal(info([],{agent_version:"0.6.0"},backtrace).action,null);
  assert.equal(info([],{agent_version:"0.7.0"},backtrace).action,"install");
  const old = {...entry,id:backtrace.id,version:"0.1.0",update_available:true};
  assert.equal(info([old],{agent_version:"0.7.0"},backtrace).action,"update");
  assert.equal(info([old],{agent_version:"0.6.0"},backtrace).action,null);
  const html = await settings(backtrace);
  assert.match(html,/ICMP/);
  assert.match(html,/北京电信/);
  assert.match(html,/成都教育网/);
  const selected = [...html.matchAll(/type="checkbox" value="([^"]+)" checked/g)].map(m => m[1]);
  assert.equal(selected.length,13);
  assert.deepEqual(selected,backtrace.parameters.targets.choices);
  assert.match(html,/最大跳数<input[^>]+min="1" max="30" value="30"/);
  assert.match(html,/每跳超时（毫秒）<input[^>]+min="100" max="800" value="600"/);
});

test("backtrace groups hops by destination, preserves AS evidence and rejects duplicate hops", () => {
  const routes = (rows,targets=backtrace.parameters.targets.default) => ui.pluginReportViews(backtrace,{
    params:{targets,max_hops:30,timeout_ms:600},report:{results:rows},
  });
  const rows = backtraceSample.results;
  const html = routes(rows);
  assert.match(html,/回程线路/);
  assert.equal(html.match(/<details\b[^>]*class="pr-route"/g)?.length,13);
  for (const label of ["北京电信","163 骨干","AS4134","联通 4837","移动 CMI","教育网 CERNET"]) {
    assert.ok(html.includes(label),label);
  }
  const beijing = rows.filter(row => row.target === "bj_ct");
  const single = routes(beijing,["bj_ct"]);
  assert.doesNotMatch(single,/联通 4837|教育网 CERNET/);
  for (const row of beijing) if (row.address) assert.ok(single.includes(row.address));
  // A destination on AS4134 does not identify the backbone used to reach it.
  const destination = rows.find(row => row.target === "gz_ct" && row.status === "reached");
  assert.equal(destination.asn,4134);
  assert.doesNotMatch(routes([{...destination,hop:1}],["gz_ct"]),/163 骨干/);
  assert.throws(() => routes([...rows,rows[0]]),/invalid_report/);
  assert.throws(() => routes([{...rows[0],line:"bogus"}]),/invalid_report/);
});

test("trace rows localize statuses and leave timeouts as gaps in the RTT line", () => {
  const rows = traceSample.results;
  const html = render(trace,rows);
  assert.match(html,/中间跳/);
  assert.match(html,/已到达目标/);
  assert.match(html,/超时/);
  assert.match(html,/往返延迟（ms）/);
  assert.ok(html.includes(rows[0].destination));
  assert.match(html,/d="M0.5,[^"]+L1.5,[^"]+M3.5,/);
  assert.equal(html.match(/class="pr-point"/g).length, rows.filter(r => r.rtt_ms !== null).length);
  assert.doesNotMatch(html,/class="pr-highlights"/);
  assert.throws(() => render(trace,[{...rows[0],status:"bogus"}]),/invalid_report/);
  const p = structuredClone(trace);
  p.report.fields.status.choices.push("new_status");
  assert.match(render(p,[{...rows[0],status:"new_status"}]),/>new_status<\/td>/);
});

test("diagnostic settings default to a one-second sample and allow skipping the process lists", async () => {
  assert.equal(load.name,"系统性能诊断");
  assert.equal(info([{...entry,version:snapshot.version,update_available:true}]).action,"update");
  const html = await settings(load);
  assert.match(html,/<select id="pr-param-seconds"><option selected>1<\/option><option>2<\/option>/);
  assert.match(html,/<select id="pr-param-processes"><option value="top" selected>/);
  assert.match(html,/<option value="summary">/);
  assert.doesNotMatch(html,/pr-param-windows/);
});

test("diagnostics render both rankings, treat process names as text and support summary mode", () => {
  const show = (results,processes="top") => ui.pluginReportViews(descriptor(loadDoc), {
    params:{seconds:1,processes},report:{...loadReport,results},
  });
  const rows = loadReport.results;
  const html = show(rows);
  for (const label of ["CPU 忙碌","CPU 占用前 10","内存占用前 10","磁盘读写","CPU Steal"]) {
    assert.ok(html.includes(label),label);
  }
  for (const kind of ["cpu_top","rss_top"]) {
    const first = rows.find(r => r.kind === kind);
    assert.ok(html.includes(ui.esc(first.name)) && html.includes(String(first.pid)));
  }
  const hostile = show(rows.map(r => r.rank ? {...r,name:"<img src=x>"} : r));
  assert.doesNotMatch(hostile,/<img\b/);
  assert.match(hostile,/&lt;img/);
  const summary = show(rows.slice(0,22).map(r => ["visible","truncated"].includes(r.kind)
    ? {...r,value:null} : r),"summary");
  assert.match(summary,/CPU 忙碌/);
  assert.doesNotMatch(summary,/NaN|Infinity|undefined/);
  assert.throws(() => show([...rows,rows[0]]),/invalid_report/);
  assert.throws(() => show(rows.with(0,{...rows[0],value:"4"})),/invalid_report/);
});

test("legacy snapshot respects selected order, per-row metrics, statuses and column labels", () => {
  const rows = [snapshotReport.results[2],snapshotReport.results[0]];
  const html = render(snapshot,rows,["15","1"]);
  assert.ok(html.indexOf("15 分钟") < html.indexOf("1 分钟"));
  assert.equal(html.match(/class="pr-metric"/g).length,2);
  assert.equal(html.match(/class="pr-status"/g).length,2);
  assert.equal(html.match(/class="pr-column"/g).length,2);
  assert.match(html,/统计窗口（分钟）/);
  assert.match(html,/读取状态/);
  assert.throws(() => render(snapshot,rows,["1","15"]),/invalid_report/);
  assert.throws(() => render(snapshot,[{...rows[0],load:"0.5"}],["15"]),/invalid_report/);
  assert.throws(() => render(snapshot,[rows[0],rows[0]],["15","15"]),/invalid_report/);
});

test("official artwork is local, community artwork is hash-addressed and missing icons use the category", async () => {
  const assets = new Set();
  // New listings without dedicated artwork must render the local metadata symbol.
  const symbols = new Map([["mailcheck","network"],["netdiag","network"],["regionspeed","gauge"],
    ["tcproute","network"],["trinet","network"]]);
  for (const p of plugins) {
    const symbol = symbols.get(p.id.slice(10));
    if (symbol) {
      const logo = ui.pluginLogo(p);
      assert.ok(logo.includes("/vendor/panel-icons.svg#i-"+symbol+'"'),p.id);
      assert.doesNotMatch(logo,/<img/);
      continue;
    }
    const path = "plugins/"+p.id.slice(10)+"/icon.svg";
    assert.ok(ui.pluginLogo(p).includes('src="/'+path+'"'),p.id);
    const svg = await readFile(new URL(path,root),"utf8");
    assert.match(svg,/<svg /);
    assert.doesNotMatch(svg,/<script|href=|<image|onload=/i);
    assets.add(svg);
  }
  assert.equal(assets.size,plugins.length-symbols.size);
  const p = {id:"nodepulse-community",category:"network",metadata:{icon:"puzzle"}};
  assert.match(ui.pluginLogo(p),/#i-globe/);
  p.icon_sha256 = "../data.svg";
  assert.doesNotMatch(ui.pluginLogo(p),/<img|data\.svg/);
  p.icon_sha256 = "a".repeat(64);
  assert.ok(ui.pluginLogo(p).includes('src="/api/plugin-icons/'+p.icon_sha256+'.svg"'));
});

test("chart gaps, unavailable values, and literal text never create markup or external images", () => {
  const p = structuredClone(snapshot);
  p.metadata.icon = 'https://invalid.example/logo.svg';
  assert.match(ui.pluginLogo(p),/#i-puzzle/);
  assert.doesNotMatch(ui.pluginLogo(p),/invalid.example/);
  p.report.fields.extra = {type:"string",label:'"><iframe>',max_length:64};
  p.views.find(v => v.type === "table").columns.push("extra");
  p.views.find(v => v.type === "chart").style = "line";
  const rows = snapshotReport.results.map(row => ({...row,extra:'<img src=x onerror="alert(1)">'}));
  const connected = render(p,rows);
  assert.match(connected,/d="M0.5,[^"]+L1.5,[^"]+L2.5,/);
  rows[1].load = null;
  rows[1].status = "unavailable";
  const html = render(p,rows);
  assert.match(html,/d="M0.5,[^"L]+M2.5,/);
  assert.equal(html.match(/class="pr-point"/g).length,2);
  assert.match(html,/暂无数据/);
  assert.match(html,/pr-bad/);
  assert.doesNotMatch(html,/<(iframe|img)\b/);
  assert.match(html,/&lt;img/);
  const none = render(p,rows.map(row => ({...row,load:null})));
  assert.doesNotMatch(none,/class="pr-point"|class="pr-column"/);
});

test("IP quality omits the signed paragraph and retains escaped custom store copy",()=>{
  const plugin = plugins.find(p=>p.id===ipSample.plugin);
  assert.equal(ui.pluginDescriptionHtml(plugin),"");
  assert.equal(ui.pluginDescriptionHtml(plugin,plugin.metadata.description),"");
  assert.equal(ui.pluginDescriptionHtml(plugin,"<b>简介</b>"),"<p>&lt;b&gt;简介&lt;/b&gt;</p>");
  assert.equal(ui.pluginDescriptionHtml(load),`<p>${ui.esc(load.metadata.description)}</p>`);
});

test("IP quality shows one verdict, provider names and the actual trigger, without mutating the report",()=>{
  const plugin = descriptor(ipDoc);
  const rows = structuredClone(ipSample.results);
  const html = render(plugin,rows);
  assert.deepEqual(rows,ipSample.results);
  assert.equal(html.match(/IP 质量综合评估/g).length,1);
  assert.match(html,/pr-warning[^>]*>.*?需要关注/s);
  assert.match(html,/ScoreIP · IPv4.*35 分/s);
  assert.match(html,/分类不一致/);
  assert.match(html,/IPv6 分类分歧/);
  assert.match(html,/FFraud · IPv6/);
  assert.doesNotMatch(html,/summary ·|>notice<|>ok<|>unavailable<|>排名<|scoreip_v|关注阈值/);
  assert.equal(html.match(/<tr>/g).length,11); // header + ten source and address rows
  const summary = rows.find(r=>r.kind==="summary");
  const v4 = rows.find(r=>r.kind==="scoreip_v4"), v6 = rows.find(r=>r.kind==="scoreip_v6");
  summary.detail = null;
  for (const [value,status,text,tone,reason] of [
    [0,"ok","正常","good","低于 40"],[40,"notice","需要关注","warning","关注阈值"],
    [69.9,"notice","需要关注","warning","关注阈值"],[70,"risk","高风险","bad","高风险阈值"],
    [null,"notice","需要关注","warning","未取得 ScoreIP 分数"],
    [null,"unavailable","暂无数据","neutral","各来源均未返回"],
  ]) {
    summary.value = v4.value = value;
    v6.value = null;
    summary.status = status;
    const card = render(plugin,rows).split("</section>")[0];
    for (const part of [text,"pr-"+tone,reason,value===null?"暂无数据":value+" 分"]) assert.ok(card.includes(part),card);
    assert.doesNotMatch(card,/分类不一致/);
  }
  v6.value = summary.value = 40;
  summary.status = "notice";
  summary.detail = 'IPv6 分类分歧 <img src=x onerror="test">';
  const multiple = render(plugin,rows).split("</section>")[0];
  assert.match(multiple,/ScoreIP · IPv6/);
  assert.match(multiple,/关注阈值.*分类不一致/);
  assert.match(multiple,/&lt;img/);
  assert.doesNotMatch(multiple,/<img/);
});

test("composite rank placeholders disappear while real ranks, zero scores and unknown statuses survive",()=>{
  const security = plugins.find(p=>p.id===securitySample.plugin);
  const html = render(security,securitySample.results);
  assert.match(html,/失败登录来源排名 · 1/);
  assert.doesNotMatch(html,/安全巡检概况 · 0|>notice</);
  const plugin = structuredClone(security);
  plugin.id = "nodepulse-example";
  plugin.report.min_rows = 1;
  plugin.report.fields.rank.maximum = 0;
  plugin.report.fields.kind.choices.push("summary");
  plugin.report.fields.status.choices.push("custom-status");
  const row = {kind:"summary",rank:0,value:0,label:null,detail:null,status:"custom-status"};
  const single = render(plugin,[row]);
  assert.match(single,/综合评估/);
  assert.match(single,/custom-status/);
  assert.doesNotMatch(single,/综合评估 · 0|>排名</);
  assert.match(single,/>0<\/td>/);
  assert.throws(()=>render(plugin,[row,row]),/invalid_report/);
  plugin.report.fields.rank.maximum = 10;
  assert.match(render(plugin,[row]),/综合评估 · 0/);
  plugin.report.row_key = ["rank"];
  assert.match(render(plugin,[row]),/<strong>0<\/strong>/);
});
