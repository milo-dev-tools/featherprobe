// Loopback demo data only. Never bundled as panel assets or persisted by a Hub.
import {randomUUID} from "node:crypto";
const places = {
  jp:["Tokyo",139.7,35.7], hk:["Hong Kong",114.2,22.3], sg:["Singapore",103.8,1.4],
  us:["Los Angeles",-118.2,34.1], de:["Frankfurt",8.7,50.1], kr:["Seoul",127,37.6],
  au:["Sydney",151.2,-33.9], gb:["London",-.1,51.5], ca:["Toronto",-79.4,43.7], in:["Mumbai",72.9,19.1],
};
export function sampleDashboard(nodes) {
  const targets=["jp","sg","hk","us","de","kr","au","gb","ca","in","jp","jp","us","sg","us","hk"];
  nodes.forEach((node,i)=>{
    const code=targets[i] || node.net.country.toLowerCase();
    const [city,longitude,latitude]=places[code];
    Object.assign(node.net,{country:code.toUpperCase(),city,longitude,latitude});
    node.group="";
    node.name=city.replaceAll(" ","")+"-"+String(i+1).padStart(2,"0");
    if (node.id==="sg") {
      Object.assign(node.latest,{cpu_pct:89,latency_ms:65,steal_pct:4,iowait_pct:2.1,cpu_psi:12,mem_psi:0,io_psi:1});
      node.health_history={observed_ms:86400000,offline_ms:540000,outages:2,jitter_ms:9};
    }
    if (i>=6 && !node.online) {
      node.online=true;
      node.latest={...nodes[0].latest,cpu_pct:14,net_rx_bps:1450000};
    }
  });
  const alerts = [
    {id:1,server_id:"kr",server_name:nodes[5].name,status:"active",type:"offline",metric:"offline",started_at:Date.now()-300000},
    {id:2,server_id:"sg",server_name:nodes[1].name,status:"active",type:"cpu",metric:"cpu",value:89,threshold:85,peak_value:96,started_at:Date.now()-940000,last_seen_at:Date.now()},
  ];
  const ad=(target,title,text,duration=6)=>({kind:"ad",target,title,text,link:"https://example.org/",start:null,end:null,duration,revision:randomUUID()});
  const ads=[
    {...ad("overview","亚太云服务器，新用户免费试用 30 天","东京、新加坡、香港三地可选"),slides:[
      ad("overview","全球加速网络，体验多线路智能调度","覆盖 30 个地区，按需选择接入点",8),
      ad("overview","云端备份计划，首月赠送 100 GB","支持定时快照与跨区域恢复")
    ]},
    {...ad("plugins","网络测速工具，快速对比全球链路","支持 IPv4 和 IPv6 双栈测试"),slides:[
      ad("plugins","为你的服务开启异地备份","新用户可试用 30 天")
    ]},
  ];
  const history=()=>Array.from({length:1440},(_,i)=>{
    const rx=1e6*(12+4*Math.sin(i*.36)+3*Math.cos(i*.81)+2*Math.cos(i*2.71));
    const tx=1e6*(5+Math.cos(i*.44)+1.2*Math.sin(i*.23)+.9*Math.cos(i*1.9));
    return {ts:(Math.floor(Date.now()/60000)-1439+i)*60000,cpu:31+5*Math.cos(i*.5)+8*Math.sin(i*.19)+4*Math.cos(i*2.2),
      mem:46+5*Math.cos(i*.27)+1.5*Math.sin(i*2.41),rx,tx,reporting:nodes.length-(i%17<2?2:1),bytes:(rx+tx)*60};
  });
  return {alerts,ads,history};
}
