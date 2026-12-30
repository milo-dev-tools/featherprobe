// Run with playwright-core and Chrome. The Worker and all Agent sockets are local.
import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {setTimeout as sleep} from "node:timers/promises";
import {createRequire} from "node:module";
import WebSocket from "ws";
import {startLocalWorker} from "./auth-fixture.mjs";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

const net = {country:"JP",city:"Tokyo",latitude:"35.6762",longitude:"139.6503",ip:"203.0.113.7"};
const metrics = [
  {cpu_pct:20,mem_used:300,net_rx_bps:125000,net_tx_bps:125000},
  {cpu_pct:40,mem_used:500,net_rx_bps:375000,net_tx_bps:125000},
];

async function connect(base, node, sample, agents, plugins = []) {
  const ws = new WebSocket(base.replace(/^http/,"ws")+"/ws/agent",{
    headers:{"x-server-id":node.id,authorization:"Bearer "+node.token},
  });
  agents.push(ws);
  await once(ws,"open",{signal:AbortSignal.timeout(5000)});
  const send = msg=>ws.send(JSON.stringify(msg));
  ws.demand = [];
  ws.on("message", data => {
    const frame = JSON.parse(data);
    if (frame.type === "metric_demand") ws.demand.push(frame.mode);
  });
  send({type:"hello",hostname:node.name,os:"Linux",agent_version:"0.7.0",report_interval_secs:5,
    capabilities:["plugins_v1","report_interval_v1","adaptive_metrics_v1"],plugins});
  send({type:"metrics",ts:Date.now(),mem_total:1000,disk_used:100,disk_total:1000,...sample});
  // A timestamped ping goes through the same Hub as the metrics frame.
  send({type:"ping",ts:789});
  const signal = AbortSignal.timeout(5000);
  for (;;) {
    const [data] = await once(ws,"message",{signal});
    const frame = JSON.parse(data);
    if (frame.type==="pong" && frame.ts===789) break;
  }
}

test("dashboard uses live Agent locations and history, handles globe controls and clears data on logout",{
  skip:!chromium && "Requires playwright-core and Chrome",
},async () => {
  const password = randomUUID();
  const {base,close} = await startLocalWorker({password,vars:{NP_SIMULATE_NET:JSON.stringify(net)}});
  const agents = [], errors = [];
  let browser;
  try {
    browser = await chromium.launch({channel:"chrome"});
    const page = await browser.newPage({viewport:{width:1440,height:960},reducedMotion:"no-preference"});
    page.setDefaultTimeout(7500);
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",r=>{
      if (new URL(r.request().url()).origin===base) return r.continue();
      errors.push("Unexpected external request"); return r.abort();
    });
    const api = async (path,method="GET",data,status=200)=>{
      const res = await page.request.fetch(base+"/api/"+path,{method,data,headers:{origin:base}});
      assert.equal(res.status(),status,method+" "+path);
      return res.json();
    };
    await api("overview","GET",undefined,401);
    await api("login","POST",{password});
    const nodes = [];
    for (const name of ["Tokyo A","Tokyo B","Pending"]) nodes.push(await api("servers","POST",{name},201));
    const media = {id:"featherprobe-media",version:"0.1.0",schema_version:1,enabled:true};
    await Promise.all(metrics.map((sample,i)=>connect(base,nodes[i],sample,agents,i===0 ? [media] : [])));
    const {points,now} = await api("overview");
    // Samples arriving across a minute boundary may be in two separate buckets.
    assert.ok(points.length===1 || points.length===2);
    assert.ok(points.every(p=>p.ts%60000===0 && p.ts<=now && p.ts>now-86400000));
    const total = key=>points.reduce((n,p)=>n+p[key],0);
    assert.equal(total("reporting"),2);
    assert.equal(total("rx"),500000);
    assert.equal(total("tx"),250000);
    assert.equal(total("bytes"),750000*30);
    for (const [key,expected] of [["cpu",30],["mem",40]])
      assert.equal(points.reduce((n,p)=>n+p[key]*p.reporting,0)/2,expected);
    const {servers} = await api("servers");
    const tokyo = servers.find(n=>n.id===nodes[0].id).net;
    assert.equal(tokyo.latitude,35.7);
    assert.equal(tokyo.longitude,139.7);

    await page.goto(base);
    const marker = page.locator('#planet [data-code="JP|Tokyo"]');
    const spin = page.locator('#glb [data-act="spin"]');
    const planet = page.locator("#planet");
    const cards = page.locator("#grid .card");
    await marker.waitFor();
    async function expectModes(...modes) {
      const read = () => agents.map(ws => ws.demand.at(-1));
      for (let n=0; n<100 && read().some((mode,i) => mode!==modes[i]); n++) await sleep(25);
      assert.deepEqual(read(),modes);
    }
    await expectModes("overview","overview");
    assert.match(await page.title(),/FeatherProbe 羽毛探针/);
    await page.locator(".side-brand img").evaluate(el=>el.decode());
    assert.equal(await page.getAttribute('link[rel=icon][type="image/svg+xml"]',"href"),"/mark.svg");
    assert.equal(await page.getAttribute('link[rel=icon][href$=".ico"]',"href"),"/favicon.ico");
    await page.waitForSelector('#stat-cpu:text("30.0")');
    assert.equal(await page.innerText("#stat-mem"),"40.0");
    assert.equal(await page.innerText("#stat-online"),"2");
    assert.equal(await page.innerText("#atlas-rx"),"4.0 Mbps");
    assert.equal(await page.innerText("#atlas-tx"),"2.0 Mbps");
    assert.equal(await page.innerText("#map-places"),"覆盖 1 个地区");
    assert.match(await marker.getAttribute("title"),/Tokyo · 2 台/);
    assert.equal(await cards.count(),3);
    assert.ok(await page.locator("#earthview").evaluate(c=>
      c.width>300 && c.height>300 && c.getContext("2d").getImageData(c.width/2,c.height/2,1,1).data[3]>0));
    await page.selectOption("#atlas-range","1440");
    assert.ok(await page.locator("#atlas-plot svg").isVisible());

    // Observe the projection of a real marker instead of exposing internal state.
    const position = ()=>marker.evaluate(el=>el.style.transform);
    async function moving() {
      await page.waitForFunction(previous=>{
        const el=document.querySelector('#planet [data-code="JP|Tokyo"]');
        return el && el.style.transform!==previous;
      },await position());
    }
    async function stationary() {
      const before = await position();
      await page.waitForTimeout(550);
      assert.equal(await position(),before);
    }
    assert.equal(await spin.getAttribute("data-active"),"true");
    await moving();
    await planet.hover();
    await stationary();
    await page.mouse.move(0,0);
    await stationary();
    await moving();
    await spin.click();
    assert.equal(await spin.getAttribute("data-active"),"false");
    await stationary();
    const rect = await planet.boundingBox();
    await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);
    const beforeDrag = await position();
    await page.mouse.down();
    await page.mouse.move(rect.x+rect.width/2+70,rect.y+rect.height/2,{steps:8});
    await page.mouse.up();
    assert.notEqual(await position(),beforeDrag);
    await page.click('[data-map="reset"]');
    await page.waitForTimeout(550);
    await page.click('[data-map="enlarge"]');
    await page.waitForSelector("body.atlas-big #glb.big");
    assert.ok((await planet.boundingBox()).width>rect.width);
    await page.keyboard.press("Escape");
    await page.waitForSelector("#glb.big",{state:"detached"});

    await marker.click();
    await page.waitForSelector("#atlas-locations[open]");
    assert.equal(await page.locator("#atlas-rows [data-server]").count(),2);
    await page.click('[data-map="filter"]');
    assert.equal(await cards.count(),2);
    assert.doesNotMatch(await page.innerText("#grid"),/Pending/);
    assert.equal(await page.innerText("#atlas-clear"),"Tokyo ×");
    assert.equal(await page.locator("#nodes-panel").isVisible(),true);
    assert.equal(await page.locator("#grid [data-health-id]:visible").count(),2);
    await page.click("#atlas-clear");
    assert.equal(await cards.count(),3);
    await page.click('[data-nav="overview"]');
    await page.click("#map-places");
    assert.equal(await page.locator("#atlas-rows [data-place]").count(),2);
    await page.click('#atlas-rows [data-place="unknown"]');
    assert.match(await page.innerText("#atlas-rows"),/Pending/);
    await page.click('[data-map="close"]');

    // Server shortcuts always land on the overview, even with exactly one plugin.
    await page.waitForSelector('#grid [data-node-plugin="featherprobe-media"]', {state:"attached"});
    await page.click(`[data-quick="${nodes[0].id}"] b`);
    await page.waitForSelector('#drawer [data-detail-panel="overview"] #d-metrics');
    assert.equal(await page.innerText("#d-name"),"Tokyo A");
    assert.equal(await page.innerText("#d-plugin-count"),"1");
    await expectModes("detail","overview");
    // Simulate a background tab even in headless Chrome, which keeps all
    // pages visible. Dispatch the real Page Visibility event in the panel.
    for (const hidden of [true, false]) {
      await page.evaluate(value => {
        if (value) Object.defineProperty(document,"hidden",{configurable:true,value});
        else delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
      }, hidden);
      await expectModes(...(hidden ? ["idle","idle"] : ["detail","overview"]));
    }
    await page.click('[data-detail-tab="plugins"]');
    await page.waitForSelector('#d-plugin-panel [data-node-plugin="featherprobe-media"]');
    await page.click("#drawer-close");
    await expectModes("overview","overview");
    await page.click("#pause-btn");
    await expectModes("idle","idle");
    await page.click("#pause-btn");
    await expectModes("overview","overview");
    assert.ok(await planet.isVisible());

    await page.click('[data-nav="servers"]');
    assert.equal(await planet.isVisible(),false);
    assert.equal(await page.locator(".stat-grid").isVisible(),false);
    await page.click('[data-nav="overview"]');
    await marker.waitFor();
    assert.equal(await spin.getAttribute("data-active"),"false");
    await spin.click();
    await moving();
    await page.click('[data-nav="servers"]');
    assert.equal(await planet.isVisible(),false);
    await page.click('[data-nav="overview"]');
    await marker.waitFor();
    await moving();
    assert.ok(await page.locator("html:not(.dark) #planet").isVisible());
    await page.click("#np-theme");
    assert.ok(await page.locator("html.dark #planet").isVisible());
    await page.click("#np-theme");
    for (const width of [1440,1024,768,390,320]) {
      await page.setViewportSize({width,height:850});
      await marker.waitFor();
      // The marker stays attached across breakpoints. Wait for ResizeObserver
      // to project its coordinates onto the new canvas before testing bounds.
      await page.waitForFunction(()=>{
        const box=document.getElementById("planet"), canvas=document.getElementById("earthview");
        const scale=Math.min(2.5,Math.max(2,devicePixelRatio));
        return canvas.width===Math.floor(box.clientWidth*scale) && canvas.height===Math.floor(box.clientHeight*scale);
      });
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"page at "+width);
      assert.ok(await page.locator("#glb").evaluate(el=>{
        const bounds=el.getBoundingClientRect();
        return [...el.querySelectorAll("button")].every(b=>{
          const r=b.getBoundingClientRect();
          return r.left>=bounds.left && r.right<=bounds.right;
        });
      }),"globe controls at "+width);
    }

    await page.click("#np-toggle");
    await page.click(`[data-quick="${nodes[2].id}"]`);
    assert.equal(await page.getAttribute("#np-toggle","aria-expanded"),"false");
    assert.equal(await page.innerText("#d-name"),"Pending");
    assert.ok(await page.isVisible('#drawer [data-detail-panel="overview"]'));
    await page.click("#drawer-close");
    await page.setViewportSize({width:1440,height:960});
    await page.click("#pause-btn");
    assert.equal(await page.getAttribute("#pause-btn","aria-pressed"),"true");
    await page.click("#logout-btn");
    await page.waitForSelector("#login-password");
    assert.equal(await page.locator("#planet [data-code], #atlas-rows button, #atlas-plot svg, #grid .card").count(),0);
    assert.equal(await page.locator("#earthview").evaluate(c=>c.width),0);
    await api("overview","GET",undefined,401);
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.fill("#login-password",password);
    await page.click("#login-form button[type=submit]");
    await marker.waitFor();
    assert.equal(await page.getAttribute("#pause-btn","aria-pressed"),"false");
    assert.equal(await spin.getAttribute("data-active"),"false");
    await stationary();
    for (const node of nodes) await api("servers/"+node.id,"DELETE");
    await page.waitForSelector("#atlas.atlas-empty #atlas-add");
    assert.equal(await cards.count(),0);
    assert.equal(await page.locator("#planet [data-code]").count(),0);
    assert.equal(await page.locator(".stat-grid").isVisible(),false);
    assert.deepEqual((await api("overview")).points,[]);
    await page.setViewportSize({width:320,height:760});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    // A one-time command must be guarded on every exit, including the backdrop.
    await page.setViewportSize({width:1280,height:820});
    await page.click("#atlas-add");
    await page.fill("#add-name","First VPS");
    await page.click("#add-create");
    await page.waitForSelector("#install-cmd");
    const confirm = page.locator("#action-confirm");
    await page.keyboard.press("Escape");
    await confirm.waitFor();
    assert.match(await confirm.innerText(),/安装令牌仅显示这一次/);
    assert.equal(await page.evaluate(()=>document.activeElement.id),"action-confirm-cancel");
    await page.keyboard.press("Escape");
    await confirm.waitFor({state:"hidden"});
    assert.ok(await page.isVisible("#install-cmd"));
    await page.mouse.click(5,5);
    await page.click("#action-confirm-cancel");
    assert.ok(await page.isVisible("#install-cmd"));
    await page.click('#add-step2 [data-close]');
    await page.click("#action-confirm-accept");
    assert.equal(await page.textContent("#install-cmd"),"");
    assert.equal(await page.textContent("#manual-cmd"),"");
    assert.deepEqual(errors,[]);
  } finally {
    for (const ws of agents) ws.terminate();
    await browser?.close();
    await close();
  }
});
