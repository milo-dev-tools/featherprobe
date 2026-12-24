// Real loopback Hub, temporary signing key and synthetic WebSocket Agent.
// A checkup may observe another caller's run. Only the dispatch response
// tells the browser that stopping this checkup should cancel that run.
import {test} from "node:test";
import assert from "node:assert/strict";
import {localPluginWorker} from "./route-worker-fixture.mjs";
import {draft as diagnosis,sample} from "./netdiag-fixture.mjs";
import {draft as benchmark} from "./benchmark-deep-fixture.mjs";

function unowned(result) {
  assert(!Object.hasOwn(result,"started"));
  return result;
}

test("checkup sees started only on dispatch, never on coalescing, polling or a cache hit",async t=>{
  const {api,connect,until}=await localPluginWorker(t,diagnosis);
  const {runs,frames,send}=await connect("0.13.0");
  const {id:plugin,version}=diagnosis.manifest;
  const request={plugin,params:{checks:["local"],ip:"both"}};
  const dispatched=await api(runs,request,202);
  assert.equal(dispatched.started,true);
  const {run_id}=dispatched;
  const item=runs+"/"+run_id+"?plugin="+plugin;
  await until(()=>frames.length);
  assert.equal(unowned(frames[0]).run_id,run_id);
  assert.equal(unowned(await api(runs,{plugin},202)).run_id,run_id);
  send({type:"plugin_started",plugin,version,run_id});
  await until(async()=>unowned(await api(item)).status==="running");
  assert.equal(unowned(await api(runs,request,202)).run_id,run_id);
  assert.equal(unowned((await api(runs+"?plugin="+plugin)).latest).run_id,run_id);
  assert.equal((await api(runs,{plugin,params:{checks:["nat"]}},409)).error,"busy");
  send({type:"plugin_result",run_id,report:sample});
  await until(async()=>unowned(await api(item)).status==="succeeded");
  const cached=unowned(await api(runs,request));
  assert.equal(cached.cached,true);
  assert.equal(cached.run_id,run_id);
  assert.deepEqual(cached.report,sample);
  assert.equal(frames.length,1);
});

test("checkup requires a new one-use budget approval and cancels the exact dispatched job",async t=>{
  const {api,connect,until}=await localPluginWorker(t,benchmark);
  const {runs,frames}=await connect("0.13.0",undefined,["plugin_benchmark_v1"]);
  const plugin=benchmark.manifest.id;
  const params={items:["cpu","disk","network"],cpu_threads:2,disk_mode:"both",disk_mib:64,network_mib:10};
  const prepare=async()=>unowned(await api(runs,{plugin,params,confirmation:"prepare"}));
  const confirm=review=>({plugin,params:review.params,confirmation_id:review.confirmation_id,confirm:true});
  assert.equal(unowned(await api(runs,{plugin,params},403)).error,"confirmation_required");
  const declined=await prepare();
  assert.equal(unowned(await api(runs,{plugin,confirmation_id:declined.confirmation_id,confirm:false})).cancelled,true);
  assert.equal((await api(runs,{...confirm(declined),multithread_confirmed:true},409)).error,"confirmation_invalid");
  const missingThreads=await prepare();
  assert.equal((await api(runs,confirm(missingThreads),409)).error,"confirmation_required");
  const review=await prepare();
  const mib=1024*1024;
  assert.deepEqual(review.budget,{cpu_threads:2,temporary_bytes:64*mib,disk_write_bytes:80*mib,network_bytes:10*mib});
  assert.equal(frames.length,0);
  const dispatched=await api(runs,{...confirm(review),multithread_confirmed:true},202);
  assert.equal(dispatched.started,true);
  const {run_id}=dispatched;
  await until(()=>frames.length);
  assert.equal(frames[0].run_id,run_id);
  assert.deepEqual(frames[0].benchmark,{...review.budget,confirmed:true,multithread_confirmed:true,expires_at:review.expires_at});
  const item=runs+"/"+run_id;
  const cancel=item+"/cancel?plugin="+plugin;
  assert.equal(unowned(await api(cancel,{})).status,"cancelled");
  await until(()=>frames.length===2);
  assert.equal(frames[1].type,"plugin_cancel");
  assert.equal(frames[1].run_id,run_id);
  assert.equal(unowned(await api(item)).status,"cancelled");
  assert.equal(unowned(await api(cancel,{})).status,"cancelled");
  assert.equal(frames.length,2);
});
