import assert from "node:assert/strict";
import {test} from "node:test";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {createRequire} from "node:module";
import WebSocket from "ws";
import {startLocalWorker} from "./auth-fixture.mjs";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

test("health detail follows live metrics, missing pressure, keyboard and disconnect",{
  skip:!chromium && "Requires Chrome and playwright-core",
}, async t => {
  const password = randomUUID();
  const {base,close} = await startLocalWorker({password});
  t.after(close);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1366,height:900}});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  const post = (path,data) => page.request.post(base+"/api/"+path,{data,headers:{origin:base}});
  assert.equal((await post("login",{password})).status(),200);
  const node = await (await post("servers",{name:"Health demo"})).json();
  const ws = new WebSocket(base.replace(/^http/,"ws")+"/ws/agent",{
    headers:{"x-server-id":node.id,authorization:"Bearer "+node.token},
  });
  t.after(()=>ws.terminate());
  await once(ws,"open",{signal:AbortSignal.timeout(4000)});
  ws.send(JSON.stringify({type:"hello",hostname:"demo",os:"Linux",cpu_cores:2}));
  const frame = extra=>ws.send(JSON.stringify({type:"metrics",ts:Date.now(),cpu_pct:12,load1:0.1,
    mem_total:100,mem_used:26,swap_total:0,swap_used:0,disk_used:42,disk_total:100,
    latency_ms:6,iowait_pct:1,steal_pct:0,...extra}));
  frame({});
  await page.goto(base);
  await page.click('[data-nav="servers"]');
  const button = page.locator("#grid [data-health-id]");
  await button.click();
  const dialog = page.locator("#health-dialog");
  assert.equal(await dialog.locator("#health-total").innerText(),"100");
  assert.equal(await dialog.locator("[data-dimension]").count(),6);
  assert.match(await dialog.innerText(),/PSI 不可用/);
  assert.match(await dialog.innerText(),/Swap 未启用/);
  await page.keyboard.press("Escape");
  assert.equal(await dialog.isVisible(),false);
  assert.equal(await page.locator("#drawer").isVisible(),false);
  await page.click("#grid .card-name");
  await page.click("#d-health");
  frame({cpu_pct:100,io_psi:41});
  await page.waitForFunction(()=>document.querySelector("#health-total").textContent==="65");
  assert.equal(await button.innerText(),"65");
  assert.equal(await page.locator("#stat-health").textContent(),"65");
  assert.match(await dialog.innerText(),/高占用进程/);
  assert.match(await dialog.innerText(),/I\/O PSI 41%/);
  await dialog.locator("summary").click();
  await page.setViewportSize({width:360,height:720});
  assert.ok(await dialog.evaluate(e=>e.scrollWidth<=e.clientWidth && e.getBoundingClientRect().width<=innerWidth));
  assert.ok(await dialog.locator(".health-body").evaluate(e=>e.scrollWidth<=e.clientWidth));
  frame({});
  await page.waitForFunction(()=>document.querySelector("#health-total").textContent==="100");
  assert.ok(await dialog.locator("#health-rules[open]").isVisible());
  ws.close();
  await page.waitForFunction(()=>document.querySelector("#health-summary").textContent.includes("离线"));
  assert.equal(await dialog.locator(".health-row").count(),0);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#drawer").isVisible(),true);
  assert.equal(await dialog.locator("#health-name").textContent(),"");
  assert.deepEqual(errors,[]);
});
