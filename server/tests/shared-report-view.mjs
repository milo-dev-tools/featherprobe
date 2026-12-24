import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { catalog } from "../src/plugins.js";
import { shareSnapshot } from "../src/report-shares.js";
import media from "../../docs/plugin-v1/media.report.example.json" with { type:"json" };
import load from "../../plugins/load/previous/report.example.json" with { type:"json" };
import previousLoad from "../public/plugins/load/0.2.0/plugin.json" with { type:"json" };
import previousIP from "../public/plugins/ipquality/0.1.0/plugin.json" with { type:"json" };
import previousMedia from "../../plugins/media/previous/manifest.json" with { type:"json" };
import legacyLoad from "../public/plugins/load/0.1.0/plugin.json" with { type:"json" };
import trace from "../../plugins/trace/report.example.json" with { type:"json" };
import backtrace from "../../plugins/backtrace/report.example.json" with { type:"json" };
import ipSample from "../../plugins/ipquality/previous/report.example.json" with { type:"json" };

const ui = vm.createContext({});
for (const file of ["plugin-icons.js","plugin-report.js","share.js"]) {
  vm.runInContext(await readFile(new URL("../public/"+file,import.meta.url),"utf8"),ui,{filename:file});
}
const plugins = (await catalog().json()).plugins;
const find = id => plugins.find(p=>p.id===id);
const previous = [previousMedia,...[previousLoad,previousIP].map(({manifest,report,views}) =>
  ({...manifest,report,views}))];
function render(report,include=false,plugin=previous.find(p => p.id===report.plugin && p.version===report.version) ?? find(report.plugin)) {
  const reviewed = plugin.report && Object.keys(plugin.report.fields);
  const snapshot = shareSnapshot(plugin,report,include,reviewed);
  return ui.renderSnapshot({...snapshot,finished_at:Date.now(),expires_at:Date.now()+3600000});
}

test("media, trace, load and return paths render independent of the admin UI",()=>{
  for (const [report,text] of [[media,"IPv4"],[load,"0.42"],[trace,"13.42"],[backtrace,"AS4134"]]) {
    const html = render(report);
    assert.ok(html.includes(text));
    assert.ok(html.includes(find(report.plugin).name));
    assert.doesNotMatch(html,/NaN|undefined|<script|plugin-runs|api\/servers/);
  }
  const routes=render(backtrace);
  assert.equal((routes.match(/<details /g) || []).length,13);
  assert.ok(routes.includes("成都教育网"));
  assert.ok(routes.includes("已隐藏响应地址"));
  for (const report of [trace,backtrace]) {
    assert.doesNotMatch(render(report),/192\.0\.2\.1/);
    assert.match(render(report,true),/192\.0\.2\.1/);
  }
  assert.equal((render(trace).match(/<path vector-effect="non-scaling-stroke" d="M[^"]+M/g)||[]).length,1);
});

test("diagnostics share only system readings and old load links still render",()=>{
  const diagnostic = structuredClone(load);
  diagnostic.results.slice(22).forEach(row => { row.name = "private-worker"; });
  for (const include of [true,false]) {
    const html = render(diagnostic,include);
    assert.match(html,/系统性能诊断/);
    assert.match(html,/CPU 忙碌/);
    assert.match(html,/0\.42/);
    assert.doesNotMatch(html,/private-worker|cpu_top|rss_top/);
  }
  const {manifest,report,views} = legacyLoad;
  const old = render({duration_ms:1,results:[{window_min:5,load:1.23,status:"ok"}]},
    false,{...manifest,report,views});
  assert.match(old,/系统负载快照/);
  assert.match(old,/1\.23/);
  assert.doesNotMatch(old,/系统性能诊断|CPU 忙碌|undefined|NaN/);
});

const future = {
  id:"featherprobe-mixed",name:'未来插件 <i>标题</i>',version:"1.2.3",schema_version:1,
  report:{row_key:["item"],fields:{
    item:{type:"string",label:'对象"><img src=x>',max_length:70},
    delta:{type:"number",label:"偏差",unit:"ms",minimum:-50,maximum:50,nullable:true},
    valid:{type:"boolean",label:"有效"},
    state:{type:"enum",label:"状态",choices:["ok","failed"]},
  }},
  views:[
    {type:"metric",field:"delta"},
    {type:"status",field:"state",positive:["ok"],negative:["failed"]},
    {type:"table",columns:["item","valid","delta","state"]},
    {type:"chart",style:"line",x:"item",y:"delta"},
    {type:"chart",style:"bar",x:"item",y:"delta"},
  ],
};
const synthetic = {duration_ms:12, results:[
  {item:"<img src=x onerror=alert(1)>",delta:-4,valid:true,state:"ok"},
  {item:"private.example",delta:null,valid:false,state:"failed"},
  {item:"&secret",delta:8,valid:true,state:"ok"},
]};

test("a new plugin needs no template and hidden row keys never merge distinct results",()=>{
  const html = render(synthetic,false,future);
  assert.doesNotMatch(html,/private\.example|onerror|secret|<img|<i>标题|undefined|NaN/);
  assert.match(html,/&lt;img/);
  assert.match(html,/badge red/);
  assert.match(html,/-4/);
  assert.match(html,/#3/);
  assert.match(html,/否/);
  assert.equal((html.match(/<figure>/g)||[]).length,2);
  assert.equal((html.match(/class="column"/g)||[]).length,2);
  assert.equal((html.match(/class="point"/g)||[]).length,2);
  assert.equal((html.match(/<tr>/g)||[]).length,4);
  const expanded = render(synthetic,true,future);
  assert.doesNotMatch(expanded,/<img|<i>标题/);
  assert.match(expanded,/&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(expanded,/&amp;secret/);
});

test("empty reports, zero, nulls and maximum row counts stay readable",()=>{
  assert.match(render({duration_ms:0,results:[]},false,future),/没有符合条件的记录/);
  const results = Array.from({length:512},(_,i)=>({item:"row"+i,delta:i%2 ? 0 : null,valid:true,state:"ok"}));
  const many = render({duration_ms:2,results},false,future);
  assert.equal((many.match(/<tr>/g)||[]).length,513);
  assert.doesNotMatch(many,/NaN|Infinity|undefined/);
  const empty = render({duration_ms:2,results:results.slice(0,1)},true,future);
  assert.match(empty,/暂无数据/);
});

test("IP assessment on public snapshots never reconstructs hidden details or repeats the rank column",()=>{
  const report = structuredClone(ipSample);
  const html = render(report);
  assert.match(html,/IP 质量综合评估/);
  assert.match(html,/badge gold[^>]*>.*?需要关注/s);
  assert.match(html,/分类不一致/);
  assert.match(html,/ScoreIP · IPv4/);
  assert.match(html,/badge slate[^>]*>.*?暂无数据/s);
  assert.doesNotMatch(html,/203\.0\.113|2001:db8|住宅宽带|机房|EXAMPLE-NET|IPv6 分类分歧|排名|>notice<|>summary<|scoreip_v4/);
  assert.equal(html.match(/<table>/g).length,1);
  assert.equal(html.match(/<tr>/g).length,11);
  const expanded = render(report,true);
  assert.match(expanded,/203\.0\.113\.7/);
  assert.match(expanded,/IPv6 分类分歧/);
  const summary = report.results.find(row=>row.kind==="summary");
  summary.detail = 'secret<script>alert(1)</script>';
  assert.doesNotMatch(render(report),/secret|<script/);
  assert.match(render(report,true),/secret&lt;script&gt;/);
  summary.status = "ok";
  report.results.find(row=>row.kind==="scoreip_v6").status = "risk";
  assert.match(render(report),/ScoreIP · IPv6 提示高风险/);
});

test("public row names suppress constant rank only and preserve escaped custom states",()=>{
  const plugin = structuredClone(future);
  plugin.report.row_key.push("rank");
  plugin.report.fields.rank = {type:"integer",label:"排名",minimum:0,maximum:0};
  plugin.views = plugin.views.filter(v=>v.type!=="chart");
  const rows = synthetic.results.map(r=>({...r,rank:0}));
  const html = render({...synthetic,results:rows},true,plugin);
  assert.doesNotMatch(html,/排名| · 0 · 偏差|状态 · ok/);
  assert.match(html,/正常/);
  assert.equal(html.match(/<table>/g).length,1);
  plugin.report.fields.rank.maximum = 2;
  rows[1].rank = 2;
  const mixed = render({...synthetic,results:rows},false,plugin);
  assert.match(mixed,/排名/);
  assert.doesNotMatch(mixed,/private\.example|onerror|secret/);
});
