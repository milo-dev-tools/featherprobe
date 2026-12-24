// Exercise the planner with the actual signed-release parameter contracts.
// No catalog requests, agents, browser session or storage required.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import vm from "node:vm";
import {benchmarkPlan} from "../src/benchmark-confirmations.js";
import {normalizeParameters} from "../src/plugin-contract.js";

const read=path=>readFile(new URL(path,import.meta.url),"utf8");
const {plan,defaults,validate,snapshot}=vm.runInNewContext(await read("../public/checkup.js")+"\ncheckup",{structuredClone});
const json=async path=>JSON.parse(await read("../../plugins/"+path));
const entry=async (folder,key=folder.split("/")[0])=>{
  const plugin=key==="media" ? await json("media/manifest.json") : (await json(folder+"/plugin.draft.json")).manifest;
  const group=["load","security","docker","netdiag"].includes(key) ? 0 : ["benchmark","regionspeed"].includes(key) ? 2 : 1;
  return {key,group,plugin,params:defaults(plugin)};
};
const plain=obj=>JSON.parse(JSON.stringify(obj));

test("safe defaults are independent of the signed document and accepted for all 13 plugins",async()=>{
  const rows=await Promise.all(["load/next","netdiag","security","docker","ipquality/next","media","trinet",
    "tcproute","trace","backtrace","benchmark/deep","regionspeed","mailcheck"].map(folder=>entry(folder)));
  for (const row of rows) {
    const {plugin,params}=row;
    assert.deepEqual(plain(params),normalizeParameters(params,plugin),row.key);
    assert(!Object.hasOwn(params,"ssh_summary"));
  }
  const [load,diag,security,docker]=rows;
  assert.equal(load.params.processes,"summary");
  assert.equal(docker.params.detail,"summary");
  assert.equal(security.params.detail,"summary");
  assert.deepEqual(diag.params.checks,["local"]);
  const local=plan(rows.slice(0,4));
  assert.deepEqual(plain(local),{external:0,timeout:85,network:0,written:0,cost:0});
  diag.params.checks.push("bgp","nat");
  assert.equal(plan([diag]).external,1);
  assert.deepEqual(diag.plugin.parameters.checks.default,["local"]);
  assert.equal(plan([rows[5]]).timeout,71);
  assert.deepEqual(plain(rows.at(-1).params),{checks:["smtp"],ip:"4"});
  assert.deepEqual(plain(plan([])),{timeout:0,network:0,written:0,cost:0,external:0});
});

test("each selected disk or network budget agrees with the Hub and is counted only once",async()=>{
  for (const folder of ["benchmark","benchmark/next","benchmark/deep"]) {
    const cpu=await entry(folder), regional=await entry("regionspeed");
    const version=cpu.plugin.version;
    cpu.plugin.cost=(await json(folder+"/plugin.draft.json")).cost;
    for (const items of [["cpu"],["memory"],["disk"],["network"],["cpu","memory","disk","network"]])
      for (const mode of cpu.plugin.parameters.disk_mode?.choices ?? [null])
        for (const disk_mib of [16,64,256]) for (const network_mib of [10,500]) {
          Object.assign(cpu.params,{items,disk_mib,network_mib,...(mode && {disk_mode:mode})});
          regional.params.network_mib=100;
          assert(normalizeParameters(cpu.params,cpu.plugin));
          const expected=benchmarkPlan({id:"node"},cpu.plugin,cpu.params).budget;
          const planned=plan([cpu,regional]);
          assert.equal(planned.cost,2);
          assert.equal(planned.written,(expected.disk_write_bytes??expected.temporary_bytes)/1048576,version+" "+mode);
          assert.equal(planned.network,100+expected.network_bytes/1048576);
        }
  }
});

test("exact task identity is checked on cache, dispatch, and every poll",async()=>{
  const row=await entry("netdiag");
  const {id:plugin,version,schema_version}=row.plugin;
  const descriptor_sha256=row.plugin.descriptor_sha256="a".repeat(64);
  const token=randomUUID();
  const record={plugin,version,schema_version,descriptor_sha256,params:row.params,
    server_id:"jp",run_id:token,report:{plugin,version,schema_version,results:[]}};
  assert.equal(validate(record,"jp",row),record);
  assert.equal(validate(record,"jp",row,token),record);
  for (const change of [{server_id:"sg"},{plugin:"featherprobe-media"},{schema_version:9},{descriptor_sha256:"b".repeat(64)},
    {run_id:randomUUID()},{run_id:"../"},{run_id:[token]},{version:"2.0.0"},{params:{}},{params:{...row.params,ip:"4"}},
    {params:{...row.params,checks:["local","nat"]}},{params:{...row.params,raw:true}},
    {report:{...record.report,plugin:"featherprobe-load"}},{report:{...record.report,results:{}}}])
    assert.throws(()=>validate({...record,...change},"jp",row,token),/invalid_report/);
  const ip=await entry("ipquality/next");
  assert.throws(()=>validate({...record,plugin:ip.plugin.id,version:ip.plugin.version,
    descriptor_sha256:null,params:[],report:null},"jp",ip),/invalid_report/);
});

test("private, unselected, failed and unknown rows never enter the selected export object",()=>{
  const rows=["load","netdiag","security","docker","regionspeed","tcproute","trinet","other","media","ipquality","benchmark"]
    .map(key=>({key,status:"ok",title:key,params:{ip:"sensitive"},runId:"secret",
      summary:{items:[["private","secret"]],shared:[["count","1"]]}}));
  rows.find(r=>r.key==="media").status="failed";
  Object.assign(rows[0],{cached:true,status:"partial"});
  const chosen=new Set(rows.slice(0,-2).map(r=>r.key));
  const batch={rows,createdAt:123,name:"secret"};
  assert.deepEqual(plain(snapshot(batch,chosen)),{createdAt:123,sections:[
    {title:"load（部分结果 · 缓存）",items:[["count","1"]]},
  ]});
  chosen.add("ipquality");
  const doc=snapshot(batch,chosen);
  assert.equal(doc.sections.length,2);
  assert.doesNotMatch(JSON.stringify(doc),/sensitive|secret|benchmark|netdiag|trinet|other/);
});
