import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {catalog} from "../src/plugins.js";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

const GiB = 1024 ** 3;
const partial = {
  rx_bytes:3*GiB,tx_bytes:GiB,total_bytes:4*GiB,
  start_date:"2026-02-28",next_date:"2026-03-31",purchase_day:31,
  observed_since:Date.parse("2026-02-28T16:17:00Z"),partial:true,
};
const natural = {
  rx_bytes:0,tx_bytes:0,total_bytes:0,
  start_date:"2026-03-01",next_date:"2026-04-01",purchase_day:null,
  observed_since:Date.parse("2026-02-28T16:00:00Z"),partial:false,
};
const latest = {cpu_pct:16,net_rx_bps:1024,net_tx_bps:512,mem_total:2*GiB,mem_used:GiB};
const server = (id,traffic)=>({id,name:id,traffic,latest,online:true,hello:{hostname:id}});

const browserTest = {skip:!chromium && "Requires Chrome and playwright-core"};
async function openPanel(t, history, saveTraffic) {
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1360,height:900},reducedMotion:"reduce",
    timezoneId:"America/Los_Angeles"});
  page.setDefaultTimeout(6000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  const servers = [server("srv_paid",partial),server("srv_calendar",natural),server("srv_empty",null)];
  const replies = {
    "/api/me":{logged_in:true}, "/api/servers":{servers}, "/api/plugins":await catalog().json(),
    "/api/project":{status:"off",entries:[]}, "/api/alerts":{alerts:[],active_count:0},
    "/api/overview":{now:Date.now(),points:[]},
  };
  const root = new URL("../public/",import.meta.url);
  const origin = "https://panel.example.invalid";
  let socket;
  await page.routeWebSocket("**/*",ws=>{socket=ws;});
  await page.route("**/*",route=>{
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (saveTraffic && url.origin === origin && req.method() === "PUT" && path.endsWith("/traffic"))
      return saveTraffic(route,url);
    if (url.origin!==origin || req.method()!=="GET") {
      errors.push(req.method()+" "+path);
      return route.abort();
    }
    if (history && path.endsWith("/history")) return history(route,url);
    if (path.startsWith("/api/")) return route.fulfill({json:replies[path] || {}});
    const file = new URL(path==="/"? "index.html":path.slice(1),root);
    if (!file.href.startsWith(root.href)) return route.abort();
    return route.fulfill({path:fileURLToPath(file)});
  });
  await page.goto(origin+"/?view=servers");
  const card = id=>page.locator('#grid [data-id="srv_'+id+'"]');
  return {page,card,errors,send:msg=>socket.send(JSON.stringify(msg))};
}

test("node traffic uses Beijing billing dates, distinguishes partial/zero/missing, and tracks live updates",browserTest,async t=>{
  const {page,card,errors,send} = await openPanel(t);
  const total = card("paid").locator(".card-traffic");
  const detail = page.locator("#d-metrics .d-traffic");
  assert.match(await total.innerText(),/本期流量\s*4\.0 GiB\s*03-01 起.*部分数据/);
  assert.match(await card("calendar").locator(".card-traffic").innerText(),/0 B\s*04-01 重置/);
  assert.match(await card("empty").locator(".card-traffic").innerText(),/等待统计/);
  await card("paid").locator(".card-name").click();
  const text = await detail.innerText();
  assert.match(text,/下行\s*3\.0 GiB\s*↑ 上行\s*1\.0 GiB/);
  assert.match(text,/统计起点 2026-03-01 00:17/);
  assert.match(text,/下次重置 2026-03-31 00:00/);
  assert.match(text,/购买日.*31 日.*月末.*北京时间.*网卡.*账单/);

  const fits = loc=>loc.evaluate(el=>el.scrollWidth<=el.clientWidth+1);
  for (const width of [1360,375,320]) {
    await page.setViewportSize({width,height:812});
    await page.evaluate(light=>document.documentElement.classList.toggle("dark",!light),width===375);
    for (const loc of [total,card("paid"),detail,page.locator("#drawer")])
      assert.ok(await fits(loc),width+"px overflow in "+loc);
  }

  const metrics = (cpu_pct,traffic)=>send({type:"metrics",server_id:"srv_paid",
    data:{...latest,ts:Date.now(),cpu_pct},traffic});
  metrics(20,{...partial,rx_bytes:5*GiB,total_bytes:6*GiB});
  await detail.filter({hasText:"6.0 GiB"}).waitFor();
  assert.match(await total.textContent(),/6\.0 GiB/);
  metrics(25); // A frame without a traffic field must retain the last known total.
  await page.locator("#d-metrics .v").filter({hasText:"25.0%"}).waitFor();
  assert.match(await detail.innerText(),/6\.0 GiB/);
  metrics(30,null);
  await detail.filter({hasText:"等待"}).waitFor();
  assert.doesNotMatch(await total.textContent(),/6\.0 GiB|0 B/);
  await page.click("#drawer-close");
  await card("calendar").locator(".card-name").click();
  assert.match(await detail.innerText(),/自然月.*1 日重置/);
  assert.doesNotMatch(await detail.innerText(),/部分数据|购买日/);
  assert.equal(await detail.locator(".traffic-split").count(),0);
  assert.deepEqual(errors,[]);
});

function week(now = Date.parse("2026-03-01T00:17:00+08:00"), settings = {}) {
  const readings = [[2,1],[3,1],[0,0],null,[12.5,2],[0.5,0.25],[1,0]];
  const days = readings.map((pair,i)=>({
    date:new Date(now + (settings.offset_minutes ?? 480)*60_000 - i*86400000).toISOString().slice(0,10),
    rx_bytes:pair ? pair[0]*GiB : null,
    tx_bytes:pair ? pair[1]*GiB : null,
    total_bytes:pair ? (pair[0]+pair[1])*GiB : null,
    partial:i===4,
  }));
  return {now,updated_at:now,days,...settings};
}

test("the 7-day drawer compares the selected day locally, including partial, missing and zero data",browserTest,async t=>{
  const calls=[];
  const {page,card,errors,send} = await openPanel(t,(route,url)=>{
    calls.push(url.search);
    return route.fulfill({json:{points:[],daily_traffic:week()}});
  });
  const box=page.locator("#daily-traffic"), summary=box.locator("summary");
  const rows=box.locator("tbody tr"), bill=box.locator("#daily-bill");
  const result=()=>box.locator("output").innerText();
  const date=box.locator("#daily-date"), direction=box.locator("#daily-direction");
  await card("empty").locator(".card-name").click(); // Previous cycle remains available.
  await summary.filter({hasText:"昨天 4.00 GiB"}).waitFor();
  await summary.click();
  assert.equal(await rows.count(),7);
  assert.match(await rows.nth(0).innerText(),/03-01\s*今天/);
  assert.match(await rows.nth(1).innerText(),/02-28\s*昨天\s+3\.00\s+1\.00\s+4\.00/);
  assert.match(await rows.nth(2).innerText(),/0\.00/);
  assert.match(await rows.nth(3).innerText(),/—/);
  assert.match(await rows.nth(4).innerText(),/部分/);
  assert.equal(await date.inputValue(),"2026-02-28");
  assert.match(await box.locator(".daily-head").innerText(),/北京时间.*00:17/);
  await bill.fill("5");
  assert.match(await result(),/少 1\.00 GiB（20\.00%）/);
  await direction.selectOption("tx_bytes");
  assert.match(await result(),/少 4\.00 GiB（80\.00%）/);
  await direction.selectOption("rx_bytes");
  await bill.fill("0");
  assert.match(await result(),/多 3\.00 GiB/);
  assert.doesNotMatch(await result(),/%|NaN|Infinity/);
  await bill.fill("3");
  assert.match(await result(),/一致/);
  await box.locator("#daily-unit").selectOption("GB");
  assert.match(await result(),/多 0\.22 GB（7\.37%）/);
  assert.match(await summary.innerText(),/4\.29 GB/);
  await date.selectOption("2026-02-25");
  assert.equal(await bill.inputValue(),"");
  await bill.fill("9");
  assert.match(await result(),/不完整/);
  await date.selectOption("2026-02-26");
  assert.match(await result(),/没有可核对/);
  await date.selectOption("2026-02-27");
  await bill.fill("-1");
  assert.match(await result(),/非负/);
  await bill.evaluate(input=>{
    input.value="9".repeat(320);
    input.dispatchEvent(new Event("input"));
  });
  assert.match(await result(),/非负/);
  await bill.fill("8");
  assert.match(await result(),/少 8\.00 GB（100\.00%）/);
  const update=week();
  update.now += 30000;
  update.days[0].rx_bytes+=GiB;
  update.days[0].total_bytes+=GiB;
  const push=(id,daily_traffic)=>send({type:"metrics",server_id:id,data:{...latest,ts:Date.now()},daily_traffic});
  push("srv_empty",update);
  await rows.first().filter({hasText:"4.29"}).waitFor();
  push("srv_empty",week()); // Late reply must not supersede a newer sample.
  push("srv_paid",week(update.now + 86400000));
  assert.equal(await bill.inputValue(),"8");
  assert.ok(await bill.evaluate(input=>input===document.activeElement));
  assert.equal(await date.inputValue(),"2026-02-27");
  for (const width of [1360,375,320]) {
    await page.setViewportSize({width,height:812});
    await page.evaluate(light=>document.documentElement.classList.toggle("dark",!light),width===375);
    for (const loc of [box,box.locator("table"),box.locator(".daily-fields"),page.locator("#drawer")])
      assert.ok(await loc.evaluate(el=>el.scrollWidth<=el.clientWidth+1),width+"px overflow in "+loc);
  }
  assert.match(await rows.first().innerText(),/4\.29/);
  push("srv_empty",week(update.now + 86400000));
  await rows.first().filter({hasText:"03-02"}).waitFor();
  assert.equal(await date.inputValue(),"2026-03-01");
  assert.equal(await bill.inputValue(),"");
  assert.deepEqual(calls,["?hours=24&traffic=daily"]);
  assert.deepEqual(errors,[]);
});

test("daily traffic rolls over offline, retries without the chart and clears the previous node",browserTest,async t=>{
  let calls=0;
  const end=Date.parse("2026-03-01T23:59:59+08:00");
  const {page,card,errors} = await openPanel(t,(route,url)=>{
    if (url.pathname.endsWith("/srv_calendar/history")) return route.fulfill({json:{points:[]}});
    calls++;
    if (calls===1) return route.fulfill({json:{points:[],daily_traffic:week(end)}});
    if (url.search!=="?traffic=daily" || calls===2) return route.fulfill({status:503,json:{error:"unavailable"}});
    return route.fulfill({json:{daily_traffic:week(end+2000)}});
  });
  const box=page.locator("#daily-traffic");
  await card("paid").locator(".card-name").click();
  await box.locator("summary").click();
  await box.locator("#daily-retry").click();
  await box.locator("tbody tr").first().filter({hasText:"03-02"}).waitFor();
  assert.equal(calls,3);
  await box.locator("#daily-bill").fill("13.01");
  await page.click("#drawer-close");
  await card("calendar").locator(".card-name").click();
  await box.locator("summary").click();
  await box.locator("#daily-retry").waitFor();
  assert.equal(await box.locator("tbody tr").count(),0);
  assert.equal(await box.locator("#daily-bill").inputValue(),"");
  assert.doesNotMatch(await box.innerText(),/4\.00 GiB|13\.01/);
  assert.deepEqual(errors,[]);
});

test("only complete days flag absolute discrepancies over 3% and 5% in both themes",browserTest,async t=>{
  const data=week();
  for (const [i,amount] of [120,103,95,94,80,104,105].entries())
    Object.assign(data.days[i],{rx_bytes:amount*GiB,tx_bytes:0,total_bytes:amount*GiB});
  const {page,card,errors}=await openPanel(t,route=>route.fulfill({json:{points:[],daily_traffic:data}}));
  await card("paid").locator(".card-name").click();
  await page.click("#daily-traffic summary");
  const result=page.locator("#daily-difference");
  for (const [i,tone] of [null,null,"warning","danger",null,"warning","warning"].entries()) {
    await page.evaluate(dark=>document.documentElement.classList.toggle("dark",dark),i<4);
    await page.selectOption("#daily-date",data.days[i].date);
    await page.fill("#daily-bill","100");
    assert.equal(await result.getAttribute("data-pill"),tone,"day "+i);
    if (i===0 || i===4) assert.match(await result.innerText(),/仅供参考/);
    if (tone) {
      assert.match(await result.innerText(),tone==="danger"?/超过 5%/:/超过 3%/);
      assert.ok(await result.evaluate(el=>{
        const ref=document.createElement("span");
        ref.style.color="var(--pill-"+el.dataset.pill+"-fg)";
        el.parentNode.append(ref);
        const correct=getComputedStyle(el).color===getComputedStyle(ref).color;
        ref.remove();
        return correct;
      }));
    }
  }
  await page.fill("#daily-bill","0");
  assert.equal(await result.getAttribute("data-pill"),null);
  assert.match(await result.innerText(),/无法计算相对偏差/);
  assert.match(await page.innerText("#daily-units"),/GiB.*2³⁰.*GB.*10⁹/);
  assert.deepEqual(errors,[]);
});

test("per-node settings keep edits during live samples, handle errors and apply the selected clock",browserTest,async t=>{
  const names={interfaces:["eth0","docker0"],default_interface:"eth0",offset_minutes:480,interface:null};
  const base=week(undefined,names);
  const writes=[];
  const {page,card,errors,send}=await openPanel(t,
    route=>route.fulfill({json:{points:[],daily_traffic:base}}),
    (route,url)=>{
      const settings=route.request().postDataJSON();
      writes.push([url.pathname,settings]);
      if (writes.length===1) return route.fulfill({status:409,json:{error:"traffic_interface_unavailable"}});
      return route.fulfill({json:{traffic:null,daily_traffic:week(base.now+60000,{...names,...settings})}});
    });
  await card("paid").locator(".card-name").click();
  await page.click("#daily-traffic summary");
  await page.click("#daily-toggle");
  const nic=page.locator("#daily-interface"),offset=page.locator("#daily-offset"),save=page.locator("#daily-save");
  const push=data=>send({type:"metrics",server_id:"srv_paid",data:{...latest,ts:Date.now()},daily_traffic:data});
  assert.equal(await nic.inputValue(),"");
  assert.match(await nic.textContent(),/eth0.*IPv4 默认路由/);
  assert.equal(await offset.inputValue(),"480");
  assert.deepEqual((await offset.locator("option").evaluateAll(list=>list.map(o=>Number(o.value)))).sort((a,b)=>a-b),
    Array.from({length:105},(_,i)=>-720+i*15));
  assert.ok(await save.isDisabled());
  await nic.selectOption("eth0");
  await offset.selectOption("345");
  await page.fill("#daily-bill","12.34");
  push(week(base.now+30000,{...names,interfaces:["docker0"],interfaces_truncated:true}));
  await page.locator("#daily-interfaces-note").filter({hasText:"部分网卡"}).waitFor();
  assert.equal(await nic.inputValue(),"eth0");
  assert.ok(await save.isDisabled());
  assert.equal(await page.inputValue("#daily-bill"),"12.34");
  push(week(base.now+35000,names));
  await save.click();
  await page.locator("#daily-save-status").filter({hasText:"不可用"}).waitFor();
  assert.equal(await offset.inputValue(),"345");
  assert.equal(await nic.inputValue(),"eth0");
  await save.click();
  await page.locator("#daily-save-status").filter({hasText:"已保存"}).waitFor();
  assert.ok(await save.isDisabled());
  assert.deepEqual(writes,Array(2).fill(["/api/servers/srv_paid/traffic",{interface:"eth0",offset_minutes:345}]));
  assert.match(await page.innerText(".daily-head"),/eth0.*UTC\+05:45.*22:03/);
  assert.equal(await page.inputValue("#daily-date"),"2026-02-27");
  assert.equal(await page.inputValue("#daily-bill"),"");
  await card("paid").locator(".card-traffic").filter({hasText:"等待统计"}).waitFor();
  push(week(base.now+10000,names));
  push(week(base.now+90000,{interface:"eth0",offset_minutes:345,interfaces:[]}));
  await page.locator("#daily-paused").filter({hasText:"暂停统计"}).waitFor();
  assert.equal(await nic.inputValue(),"eth0");
  assert.equal(await offset.inputValue(),"345");
  for (const width of [1360,375,320]) {
    await page.setViewportSize({width,height:812});
    await page.evaluate(dark=>document.documentElement.classList.toggle("dark",dark),width===375);
    for (const selector of ["#daily-traffic","#daily-settings",".daily-controls","#drawer"])
      assert.ok(await page.locator(selector).evaluate(el=>el.scrollWidth<=el.clientWidth+1),width+"px overflow in "+selector);
  }
  await nic.selectOption("");
  assert.ok(await save.isEnabled());
  assert.deepEqual(errors,[]);
});

test("a live scope change clears the previous bill and a late PUT cannot overwrite a fresh total",browserTest,async t=>{
  const base=week(undefined,{interfaces:["eth0","eth1"]});
  const pending=Promise.withResolvers();
  const {page,card,errors,send}=await openPanel(t,
    route=>route.fulfill({json:{points:[],daily_traffic:base}}),route=>pending.resolve(route));
  await card("paid").locator(".card-name").click();
  await page.click("#daily-traffic summary");
  await page.fill("#daily-bill","2");
  await page.click("#daily-toggle");
  await page.selectOption("#daily-interface","eth0");
  await page.selectOption("#daily-offset","525");
  await page.click("#daily-save");
  const request=await pending.promise;
  const settings=request.request().postDataJSON();
  const daily_traffic=week(base.now+30_000,{...settings,interfaces:base.interfaces});
  const traffic={...partial,...settings};
  send({type:"traffic_updated",server_id:"srv_paid",daily_traffic,traffic});
  await page.locator("#daily-scope").filter({hasText:"UTC+08:45"}).waitFor();
  assert.equal(await page.inputValue("#daily-bill"),"");
  await page.fill("#daily-bill","2.5");
  await request.fulfill({json:{traffic:null,daily_traffic:{...daily_traffic,now:base.now+1000}}});
  await page.locator("#daily-save-status").filter({hasText:"已保存"}).waitFor();
  assert.equal(await page.inputValue("#daily-bill"),"2.5");
  const detail=page.locator("#d-metrics .d-traffic");
  await detail.filter({hasText:"UTC+08:45"}).waitFor();
  assert.match(await detail.innerText(),/统计起点 2026-03-01 01:02[\s\S]*网卡 eth0/);
  assert.match(await card("paid").locator(".card-traffic").innerText(),/4\.0 GiB/);
  assert.deepEqual(errors,[]);
});

test("changing nodes cancels a pending save and clears its controls, even with an older Agent",browserTest,async t=>{
  const base=week();
  const pending=Promise.withResolvers();
  const {page,card,errors}=await openPanel(t,route=>route.fulfill({json:{points:[],daily_traffic:base}}),route=>pending.resolve(route));
  await card("paid").locator(".card-name").click();
  await page.click("#daily-traffic summary");
  await page.click("#daily-toggle");
  assert.match(await page.innerText("#daily-interfaces-note"),/升级.*分网卡/);
  assert.ok(await page.isDisabled("#daily-interface"));
  await page.selectOption("#daily-offset","0");
  await page.click("#daily-save");
  const save=await pending.promise;
  await page.click("#drawer-close");
  await card("calendar").locator(".card-name").click();
  await page.click("#daily-traffic summary");
  assert.equal(await page.getAttribute("#daily-toggle","aria-expanded"),"false");
  await page.click("#daily-toggle");
  await save.fulfill({json:{traffic:partial,daily_traffic:week(base.now+120000,{offset_minutes:0})}});
  assert.equal(await page.inputValue("#daily-offset"),"480");
  assert.ok(await page.isDisabled("#daily-save"));
  assert.equal(await page.innerText("#daily-save-status"),"");
  assert.match(await card("calendar").locator(".card-traffic").innerText(),/0 B/);
  assert.deepEqual(errors,[]);
});

test("live metrics preserve cards, canvas, drawer scroll, and unsaved settings",browserTest,async t=>{
  const {page,card,send,errors} = await openPanel(t);
  const paid=card("paid");
  await paid.waitFor();
  const tick=cpu_pct=>send({type:"metrics",server_id:"srv_paid",data:{...latest,cpu_pct,ts:Date.now()}});
  tick(20); tick(21);
  const chart=paid.locator(".spark canvas");
  await chart.waitFor();
  const canvas=await chart.elementHandle(), other=await card("calendar").elementHandle();
  await paid.locator(".card-name").click();
  await page.setViewportSize({width:375,height:628});
  const scroll=page.locator("#drawer-scroll");
  const tabs=page.locator("#drawer .d-tabs");
  const top=(await tabs.boundingBox()).y;
  const y=await scroll.evaluate(el=>(el.scrollTop=140,el.scrollTop));
  assert(y>0);
  tick(32);
  await page.locator("#d-metrics .v").filter({hasText:"32.0%"}).waitFor();
  assert.equal(await scroll.evaluate(el=>el.scrollTop),y);
  assert.equal((await tabs.boundingBox()).y,top);
  assert.ok(await canvas.evaluate(el=>el.isConnected));
  assert.ok(await other.evaluate(el=>el.isConnected));
  await page.click("[data-detail-tab=settings]");
  assert.equal(await scroll.evaluate(el=>el.scrollTop),0);
  await page.fill("#d-rename","unsaved");
  await page.fill("#d-group","unsaved group");
  await page.click('[data-node-section=agent] summary');
  await page.click('[data-node-section=sampling] summary');
  tick(56);
  await paid.locator(".mtile").filter({hasText:"56%"}).waitFor();
  assert.equal(await page.inputValue("#d-rename"),"unsaved");
  assert.equal(await page.inputValue("#d-group"),"unsaved group");
  assert.ok(await page.isVisible("#d-report-upgrade"));
  for (const width of [320,390,768,1280]) {
    await page.setViewportSize({width,height:720});
    assert.ok(await scroll.evaluate(el=>el.scrollWidth<=el.clientWidth+1),width+"px horizontal overflow");
  }
  await page.click("#drawer-close");
  await card("calendar").locator(".card-name").click();
  await page.click("[data-detail-tab=settings]");
  assert.equal(await page.inputValue("#d-rename"),"srv_calendar");
  assert.equal(await page.inputValue("#d-group"),"");
  assert.equal(await page.locator("#drawer [data-node-section][open]").count(),0);
  assert.deepEqual(errors,[]);
});
