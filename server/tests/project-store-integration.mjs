import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import WebSocket from "ws";
import {startLocalWorker} from "./auth-fixture.mjs";
import {serveFixture,snapshot,storeCatalog} from "./feed-fixture.mjs";

const sample = await storeCatalog();

test("a panel with no project variables syncs notices and signed listings without granting install permissions",async t=>{
  let catalog=sample;
  const notice = {kind:"notice",title:"仅有标题的官方公告",text:"",link:"",start:null,end:null,revision:randomUUID()};
  const c=await serveFixture(path=>path==="/api/plugins"?catalog:path==="/api/feed"?{entries:[notice]}:null),password=randomUUID();
  let hub,ws;
  t.after(async()=>{ws?.terminate(); await hub?.close();await c.close();});
  hub=await startLocalWorker({password,projectFixture:c.base});
  let cookie="";
  async function api(path, body, status=200) {
    const res=await fetch(hub.base+"/api/"+path,{
      headers:{cookie,origin:hub.base,"content-type":"application/json"},
      method:body?"POST":"GET",body:body&&JSON.stringify(body)
    });
    const data=await res.json();
    if (path==="login")cookie=res.headers.get("set-cookie").split(";")[0];
    assert.equal(res.status,status,path+": "+(data.error||res.status));return data;
  }
  await api("plugins",null,401);
  await api("project",null,401);
  await api("login",{password});
  const [feed,first] = await Promise.all([api("project"),api("plugins")]);
  assert.equal(feed.registration,"off");
  assert.equal(feed.status,"ok");
  assert.deepEqual(feed.entries.map(item=>item.title),[notice.title]);
  assert.equal(first.project.status,"ok");
  assert.equal(first.project.entries.length,4);
  assert.ok(first.project.entries.every(e=>e.compatible&&!e.descriptor_json));
  for (const entry of first.project.entries)
    assert.equal(entry.release_url,"https://github.com/milo-dev-tools/featherprobe/releases/tag/"+entry.id+"-v"+entry.version);
  const node=await api("servers",{name:"项目目录回归"},201);
  const raw=first.plugins.find(p=>p.id==="featherprobe-media");
  const manage="servers/"+node.id+"/plugins/"+raw.id+"/manage";
  ws=new WebSocket(hub.base.replace("http:","ws:")+"/ws/agent",{
    headers:{"x-server-id":node.id,authorization:"Bearer "+node.token}
  });
  const jobs=[];
  ws.on("message",data=>{const msg=JSON.parse(data);if(msg.type==="plugin_manage")jobs.push(msg);});
  await once(ws,"open",{signal:AbortSignal.timeout(3000)});
  ws.send(JSON.stringify({type:"hello",hostname:"catalog-test",arch:"x86_64",agent_version:"0.7.0",
    capabilities:["plugins_v1","plugin_manage_v1","plugin_install_v1"],
    plugins:[{id:raw.id,version:raw.version,enabled:true,schema_version:1}]}));
  catalog=await snapshot(sample.plugins.map(item=>item.id===raw.id
    ? {...item,name:"新标题",min_agent_version:"0.9.0"} : item));
  const next=await api("plugins?refresh=1");
  assert.equal(next.project.entries.find(e=>e.id===raw.id).name,"新标题");
  assert.deepEqual(next.plugins,first.plugins);
  assert.equal((await api(manage,{action:"update"},409)).error,"unsupported_version");
  catalog=await snapshot([]);
  const empty=await api("plugins?refresh=1");
  assert.deepEqual(empty.project.entries,[]);
  assert.deepEqual(empty.plugins,first.plugins);
  assert.equal((await api(manage,{action:"install"},404)).error,"plugin_not_found");
  assert.equal((await api(manage,{action:"update"},404)).error,"plugin_not_found");
  assert.equal(jobs.length,0);
  await api(manage,{action:"disable"},202);
  for(let i=0;!jobs.length&&i<50;i++)await delay(20);
  assert.deepEqual(jobs.map(j=>j.action),["disable"]);
});
