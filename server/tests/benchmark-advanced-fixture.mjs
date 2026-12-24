import {testManifest} from "./signed-plugin-fixture.mjs";
import {diskWriteBudget} from "../src/benchmark-confirmations.js";
import draft from "../../plugins/benchmark/next/plugin.draft.json" with {type:"json"};
import sample from "../../plugins/benchmark/next/report.example.json" with {type:"json"};
import network from "../../plugins/benchmark/previous/report.example.json" with {type:"json"};

export const manifest = await testManifest(draft);
export {sample,draft};

// Two simulated nodes exercise the quota limit and the tmpfs fallback.
export function benchmarkRows(params,{tmpfs=false}={}) {
  const rows = structuredClone(sample.results);
  const selected = k => params.items.includes(k);
  const disk = selected("disk"), seq = disk && params.disk_mode !== "random4k";
  const random = disk && params.disk_mode !== "sequential";
  const fill = (i,value,note,status="ok") => Object.assign(rows[i],{value,status,note});
  const skip = i => fill(i,null,"not_selected","unavailable");
  if (!selected("cpu")) {skip(0); skip(1);}
  else if (tmpfs) rows[0].note = "单核分，CPU 有效配额未知";
  if (tmpfs) fill(18,null,"unknown","unavailable");
  if (!selected("memory")) skip(2);
  if (!seq) {skip(3); skip(4);}
  if (!disk) {skip(8); skip(19); skip(21);}
  else {
    rows[8].value = params.disk_mib;
    fill(19,tmpfs ? 1 : 0,tmpfs ? "tmpfs" : "other");
    rows[21].value = diskWriteBudget(params);
  }
  if (random) {
    fill(20,tmpfs ? 0 : 1,tmpfs ? "buffered" : "direct");
    [4096,14875.62,136,225,4096,8510.24,220,433].forEach((v,i) =>
      fill(22+i,v,["ops","IOPS","us","us"][i%4]));
  }
  const scores = [selected("cpu") && 240,selected("memory") && 400,seq && !tmpfs && 2000];
  const weight = scores.reduce((n,v,i)=>n+(v ? i ? 1 : 2 : 0),0);
  if (weight) {
    const total = scores.reduce((n,v,i)=>n+v*(i ? 1 : 2),0);
    fill(5,Math.round(total/weight*100)/100,tmpfs ? "当前环境参考分，tmpfs 不计分" : "当前环境参考分",weight===4 ? "ok" : "partial");
  } else if (disk) fill(5,null,"无可用测评项","unavailable");
  else skip(5);
  if (selected("network")) {
    const net = structuredClone(network.results);
    rows.splice(9,9,...net.slice(9,18));
    rows.push(...net.slice(18));
    rows[15].value = rows[16].value = params.network_mib*524288;
    rows[17].value = params.ip==="6" ? 6 : 4;
  }
  return rows;
}
