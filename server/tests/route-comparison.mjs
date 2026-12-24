import assert from "node:assert/strict";
import test from "node:test";
import {compareRoute,consensus,supportsRouteHistory} from "../src/route-history.js";

const old = [3257,4134,4847], via = [3257,4809,4847];
function trace(slots,end="reached") {
  return [...slots.map((asn,i)=>({status:asn?"hop":"timeout",asn,address:asn?"8.8.8."+(i+1):null})),
    {status:end,asn:4847,address:"1.119.128.2"}];
}

function history() {
  let previous, at=0;
  return (...rounds)=>{
    const {state,change}=compareRoute(consensus(rounds),previous,++at);
    if (state) previous=state;
    return change;
  };
}

test("only the two reviewed return-path versions qualify",()=>{
  for (const [id,version] of [["featherprobe-backtrace","0.2.0"],["featherprobe-tcproute","0.1.0"]]) {
    assert(supportsRouteHistory({id,version}));
    assert(!supportsRouteHistory({id,version:"0.2.1"}));
  }
  assert(!supportsRouteHistory({id:"featherprobe-trace",version:"0.2.0"}));
  assert(!supportsRouteHistory(null));
});

test("comparison uses ordered intermediate AS numbers, ignoring the terminal address, TTL changes, RTT and interface churn",()=>{
  const run=history();
  const first=trace([3257,3257,4134,4847,123]);
  first.at(-2).address=first.at(-1).address;
  assert.deepEqual(run(first),{status:"baseline",before:null,after:old,previous_at:null});
  const second=trace([3257,null,3257,4134,4134,4847],"refused");
  Object.assign(second[0],{rtt_ms:135,country:"SG",line:"unknown",address:"9.9.9.9"});
  Object.assign(second.at(-1),{asn:10099});
  assert.deepEqual(run(second),{status:"unchanged",before:old,after:old,previous_at:1});
  const reordered=trace([4134,3257,4847]);
  assert.equal(run(reordered,reordered).status,"changed");
});

test("a silent router, AS lookup gap, unobserved endpoint or complementary gaps do not create changes",()=>{
  const run=history();
  run(trace(old));
  const missed=trace([3257,null,4847]);
  const unknown=trace(old);
  unknown[1].asn=null;
  for (const row of [missed,unknown,trace([]),trace([null,null]),trace(via,"unreachable"),
    trace(via,"deadline"),trace(via,"hop"),trace(via,"no_listener")]) {
    assert.equal(run(row,row).status,"insufficient");
  }
  assert.equal(run(trace(old)).previous_at,1);
  const partial=history();
  assert.equal(partial(missed).status,"baseline");
  assert.equal(partial(trace([null,4134,4847])).status,"insufficient");
  assert.equal(partial(trace(old),trace(old)).status,"baseline");
  assert.equal(partial(trace(old)).status,"unchanged");
});

test("a single vote stays pending, the old route cancels it and new evidence never repeats a confirmed alert",()=>{
  const run=history(), a=trace(old), b=trace(via);
  run(a);
  assert.equal(run(b).status,"pending");
  assert.equal(run(a).status,"unchanged");
  assert.equal(run(b).status,"pending");
  assert.equal(run(trace([],"timeout")).status,"insufficient");
  assert.deepEqual(run(b),{status:"changed",before:old,after:via,previous_at:3});
  assert.equal(run(b,b,b).status,"unchanged");
  assert.equal(run(a,a).status,"changed");
  assert.equal(run(a).status,"unchanged");
});

test("conflicting rounds interrupt a candidate, even when two of three match",()=>{
  const run=history(), a=trace(old), b=trace(via);
  run(a);
  assert.equal(run(b).status,"pending");
  assert.equal(run(b,a,b).status,"ambiguous");
  assert.equal(run(b).status,"pending");
  assert.equal(run(trace([3356,4809,4847])).status,"pending");
  assert.equal(run(b).status,"pending");
  assert.equal(run(b).status,"changed");
});

test("a missing AS is not a vote for another path and identical gaps cannot mask a visible substitution",()=>{
  const run=history(), a=trace([null,3257,null,4134,4134,4847]);
  const b=trace([null,3257,null,10099,9929,4847]);
  const subset=trace([null,3257,null,null,9929,4847]);
  run(a);
  assert.equal(run(subset,b).status,"pending");
  assert.equal(run(b,b,trace([],"timeout")).status,"changed");
  assert.equal(run(b,trace([null,3257,null,9929,9929,4847])).status,"ambiguous");
  assert.equal(run(b).status,"unchanged");
});
