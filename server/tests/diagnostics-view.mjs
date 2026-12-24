// Render private and redacted public views with the original and new samples.
// No live CPU, disk or process data is needed.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import { shareSnapshot } from "../src/report-shares.js";
import oldDoc from "../public/plugins/load/0.2.0/plugin.json" with { type:"json" };
import oldReport from "../../plugins/load/previous/report.example.json" with { type:"json" };
import draft from "../../plugins/load/next/plugin.draft.json" with { type:"json" };
import sample from "../../plugins/load/next/report.example.json" with { type:"json" };

const ui = vm.createContext({
  pluginIcon:()=>"",
  esc:v=>String(v).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;"),
});
for (const file of ["plugin-icons.js","plugin-report.js","share.js"]) {
  vm.runInContext(await readFile(new URL("../public/"+file,import.meta.url),"utf8"),ui,{filename:file});
}

function views(overrides={},legacy=false) {
  const {manifest,report,views} = legacy ? oldDoc : draft;
  const plugin = {...manifest,report,views};
  const fixture = legacy ? oldReport : sample;
  const results = fixture.results.map(row => row.rank ? {...row,name:"private-worker"} :
    Object.hasOwn(overrides,row.kind) ? {...row,value:overrides[row.kind]} : row);
  // Neither the total runtime nor the configured interval is a measurement.
  const data = {...fixture,results,duration_ms:3432};
  const panel = ui.pluginReportViews(plugin,{report:data,params:{seconds:1,processes:"top"}});
  const snapshot = shareSnapshot(plugin,data,true,Object.keys(report.fields));
  assert.equal(snapshot.results.length,legacy ? 22 : 25);
  const shared = ui.renderSnapshot({...snapshot,finished_at:Date.now(),expires_at:Date.now()+60000});
  assert.match(panel,/private-worker/);
  assert.match(panel,/id="pr-disk-benchmark" hidden>打开硬件测评 · 仅测磁盘/);
  assert.doesNotMatch(shared,/private-worker|cpu_top|rss_top|pr-disk-benchmark|打开硬件测评/);
  for (const html of [panel,shared]) assert.doesNotMatch(html,/undefined|NaN|Infinity|3\.432 秒/);
  return [panel,shared];
}

test("idle disk and absent pressure files stay distinct from a complete healthy sample",()=>{
  const [panel,shared] = views({disk_sample_ms:1003});
  assert.match(panel,/pd-summary pd-muted/);
  for (const html of [panel,shared]) {
    assert.match(html,/未见读写/);
    assert.match(html,/实测采样间隔<\/dt><dd>1\.003 秒/);
    assert.match(html,/读取速率<\/dt><dd>0 MiB\/s/);
    assert.match(html,/写入速率<\/dt><dd>0 MiB\/s/);
    assert.match(html,/接口缺失[\s\S]*\/proc\/pressure[\s\S]*无法判断内核是否支持或已启用 PSI/);
    assert.doesNotMatch(html,/pd-clear|CPU 等待<\/dt><dd>0%|设定采样间隔/);
  }
});

test("sub-centesimal disk activity and genuine zero pressure remain visible",()=>{
  const [panel,shared] = views({read_mib_s:0.000488,write_mib_s:21.98765,
    psi_state:0,cpu_psi:0,io_psi:0,mem_psi:0});
  assert.match(panel,/pd-summary pd-clear/);
  for (const html of [panel,shared]) {
    assert.match(html,/有读写/);
    assert.match(html,/&lt; 0\.01 MiB\/s/);
    assert.match(html,/21\.99 MiB\/s/);
    assert.match(html,/CPU 等待<\/dt><dd>0%/);
    assert.doesNotMatch(html,/未见读写|不可用|接口缺失|横线表示/);
  }
});

test("disk errors never imply an idle device or hide CPU I\/O wait",()=>{
  for (const [i,reason] of [/统计文件/,/没有权限/,/未找到可统计/,/设备列表/,/计数器出现回退/,/无法读取或解析块设备/].entries()) {
    const [panel,shared] = views({read_mib_s:null,write_mib_s:null,disk_state:i+1,
      psi_state:0,cpu_psi:0,io_psi:0,mem_psi:0});
    assert.match(panel,/pd-summary pd-muted/);
    for (const html of [panel,shared]) {
      assert.match(html,reason);
      assert.match(html,/速率不可用/);
      assert.match(html,/读取速率<\/dt><dd>—/);
      assert.match(html,/CPU I\/O 等待<\/dt><dd>0%/);
      assert.doesNotMatch(html,/未见读写|0 MiB\/s<\/dd><\/div>\s*<div><dt>写入速率/);
    }
  }
});

test("pressure access failures, invalid input and incomplete readings have separate explanations",()=>{
  for (const [psi_state,reason] of [[2,/权限不足/],[4,/读取异常/]]) {
    for (const html of views({psi_state})) {
      assert.match(html,reason);
      assert.doesNotMatch(html,/接口缺失|pd-clear/);
    }
  }
  const [panel,shared] = views({psi_state:3,cpu_psi:0,io_psi:13});
  assert.match(panel,/pd-summary pd-warn/);
  for (const html of [panel,shared]) {
    assert.match(html,/部分可用/);
    assert.match(html,/CPU 等待<\/dt><dd>0%/);
    assert.match(html,/内存等待<\/dt><dd>—/);
    assert.match(html,/I\/O 等待偏高/);
    assert.doesNotMatch(html,/接口缺失|pd-clear/);
  }
});

test("0.2.0 rounded zero is inconclusive and settings are kept out of public reports",()=>{
  const [panel,shared] = views({read_mib_s:0,write_mib_s:0,cpu_psi:null,mem_psi:null,io_psi:null,iowait:0},true);
  assert.match(panel,/设定采样间隔<\/dt><dd>1 秒/);
  assert.doesNotMatch(shared,/设定采样间隔/);
  for (const html of [panel,shared]) {
    assert.match(html,/旧版速率保留两位小数/);
    assert.match(html,/报告未记录原因/);
    assert.doesNotMatch(html,/pd-clear|未见读写|接口缺失|实测采样间隔/);
  }
  for (const html of views({read_mib_s:null,write_mib_s:null},true)) {
    assert.match(html,/未取得完整读写速率，报告未记录原因/);
  }
});
