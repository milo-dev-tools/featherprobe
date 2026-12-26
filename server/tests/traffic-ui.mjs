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

test("node traffic uses Beijing billing dates, distinguishes partial/zero/missing, and tracks live updates",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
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
    if (url.origin!==origin || req.method()!=="GET") {
      errors.push(req.method()+" "+path);
      return route.abort();
    }
    if (path.startsWith("/api/")) return route.fulfill({json:replies[path] || {}});
    const file = new URL(path==="/"? "index.html":path.slice(1),root);
    if (!file.href.startsWith(root.href)) return route.abort();
    return route.fulfill({path:fileURLToPath(file)});
  });
  await page.goto(origin+"/?view=servers");
  const card = id=>page.locator('#grid [data-id="srv_'+id+'"]');
  const total = card("paid").locator(".card-traffic");
  const detail = page.locator("#d-metrics .d-traffic");
  assert.match(await total.innerText(),/本期流量\s*4\.0 GB\s*03-01 起.*部分数据/);
  assert.match(await card("calendar").locator(".card-traffic").innerText(),/0 B\s*04-01 重置/);
  assert.match(await card("empty").locator(".card-traffic").innerText(),/等待统计/);
  await card("paid").locator(".card-name").click();
  const text = await detail.innerText();
  assert.match(text,/下行\s*3\.0 GB\s*↑ 上行\s*1\.0 GB/);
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

  const metrics = (cpu_pct,traffic)=>socket.send(JSON.stringify({type:"metrics",server_id:"srv_paid",
    data:{...latest,ts:Date.now(),cpu_pct},traffic}));
  metrics(20,{...partial,rx_bytes:5*GiB,total_bytes:6*GiB});
  await detail.filter({hasText:"6.0 GB"}).waitFor();
  assert.match(await total.textContent(),/6\.0 GB/);
  metrics(25); // A frame without a traffic field must retain the last known total.
  await page.locator("#d-metrics .v").filter({hasText:"25.0%"}).waitFor();
  assert.match(await detail.innerText(),/6\.0 GB/);
  metrics(30,null);
  await detail.filter({hasText:"等待"}).waitFor();
  assert.doesNotMatch(await total.textContent(),/6\.0 GB|0 B/);
  await page.click("#drawer-close");
  await card("calendar").locator(".card-name").click();
  assert.match(await detail.innerText(),/自然月.*1 日重置/);
  assert.doesNotMatch(await detail.innerText(),/部分数据|购买日/);
  assert.equal(await detail.locator(".traffic-split").count(),0);
  assert.deepEqual(errors,[]);
});
