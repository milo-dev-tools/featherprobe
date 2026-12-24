// Browser and mock panel are restricted to loopback, with in-memory preferences.
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {join} from "node:path";
import {spawn} from "node:child_process";
import {once} from "node:events";
import vm from "node:vm";
import {manifest,routeRows} from "./tcproute-fixture.mjs";
import {normalize} from "../src/plugins.js";

test("private comparisons are bound to report targets and family, and malformed history cannot hide the hops",async()=>{
  const ui=vm.createContext({esc:s=>String(s).replaceAll("<","&lt;")});
  vm.runInContext(await readFile(new URL("../public/plugin-report.js",import.meta.url),"utf8"),ui);
  const params=normalize({ip:"6",region:"sc",carriers:["cm","ct"],rounds:1},manifest);
  const report={results:routeRows(params)};
  const changes=[
    {target:"sc_cm",status:"changed",ip:"6",before:[3257,9808,58453,56048],after:[3257,58453,9808,56048],previous_at:123456789},
    {target:"sc_ct",status:"baseline",ip:"6",before:null,after:[3257,4134,4809,4847],previous_at:null},
  ];
  const render=route_changes=>ui.pluginReportViews(manifest,{params,report,route_changes});
  const html=render(changes);
  assert.match(html,/四川移动[\s\S]*线路变更/);
  assert.match(html,/pr-route-before[\s\S]*<b>AS9808[\s\S]*pr-route-after[\s\S]*<b>AS58453/);
  for (const value of [undefined,null,[],[...changes,changes[0]],...[{target:"bj_cm"},{target:"sc_ct"},{ip:"4"},
    {status:"<img>"},{after:["<img>"]},{before:[4294967296]},{after:changes[0].before},{previous_at:"yesterday"}]
    .map(change=>[{...changes[0],...change},changes[1]])]) {
    const invalid=render(value);
    assert.doesNotMatch(invalid,/pr-route-history|<img>/);
    assert.match(invalid,/fd00::1/);
  }
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch(e) { if (e.code!=="MODULE_NOT_FOUND") throw e; }

test("loopback panel shows real history decisions, saves an opt-in and confirms ICMP on a fresh run",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const port=51000+process.pid%9000, origin="http://127.0.0.1:"+port;
  const preview=spawn(process.execPath,["tests/plugin-preview.mjs","--tcproute"],{
    cwd:new URL("../",import.meta.url),env:{...process.env,PORT:String(port)},stdio:["ignore","pipe","inherit"],
  });
  t.after(()=>preview.kill());
  const [ready]=await Promise.race([once(preview.stdout,"data"),once(preview,"exit")]);
  assert.match(String(ready),/本地演示/);
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1470,height:1090},reducedMotion:"reduce"});
  page.setDefaultTimeout(12000);
  const errors=[],writes=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    if (!route.request().url().startsWith(origin+"/")) return route.abort();
    if (route.request().method()==="POST") writes.push(route.request().postDataJSON());
    return route.continue();
  });
  const snap=async(name,element)=>{
    if (!process.env.ROUTE_HISTORY_SCREENSHOTS) return;
    await page.waitForFunction(()=>Number(document.querySelector("#nav-server-count")?.textContent)>0);
    await page.waitForSelector("#toast",{state:"hidden"});
    await page.evaluate(async()=>{document.activeElement.blur();await document.fonts.ready;});
    await element.screenshot({path:join(process.env.ROUTE_HISTORY_SCREENSHOTS,name+".png")});
  };
  const history=page.locator(".pr-route-history");
  const state=(target,status)=>history.locator('[data-target="'+target+'"][data-status="'+status+'"]');
  const fits=element=>element.evaluate(el=>el.scrollWidth<=el.clientWidth);
  await page.goto(origin);
  const changed=state("bj_cu","changed");
  await changed.waitFor();
  assert(await page.isVisible("#pr-tcp-cu-round-1"));
  assert.match(await changed.locator(".pr-route-before").innerText(),/AS3257[\s\S]*AS4837/);
  assert.match(await changed.locator(".pr-route-after").innerText(),/AS10099[\s\S]*AS9929/);
  assert.equal(await changed.locator("time").count(),1);
  assert(!await page.isVisible("#pr-share"));
  await snap("desktop",page);
  await snap("tcp",page.locator(".pr-report"));
  await history.locator("summary").click();
  assert(await state("bj_ct","ambiguous").isVisible());
  assert(await state("bj_cm","unchanged").isVisible());
  await history.locator("summary").click();
  await page.click("#pr-automation");
  await page.waitForSelector("#pa-enabled");
  const event=page.locator('input[name="event"][value="route_changed"]');
  assert(!await page.isChecked("#pa-enabled"));
  assert.equal(await page.locator("#pa-schedule,#pa-rule").count(),0);
  await page.check("#pa-enabled");
  assert.equal(await page.locator('input[name="event"]').count(),1);
  await page.check('input[name="channel"][value="webhook"]');
  await event.check();
  await snap("settings",page.locator("#pr-automation-panel"));
  await page.click("#pa-save");
  await page.waitForSelector("#pr-automation-panel",{state:"detached"});
  assert.equal(writes.length,1);
  assert.deepEqual(writes[0].config.events,["route_changed"]);
  assert.equal(writes[0].config.schedule,false);
  await page.click("#pr-automation");
  await event.waitFor();
  assert(await event.isChecked());
  await page.click("#pa-close");
  await page.setViewportSize({width:390,height:900});
  await page.click("#pr-report-tab");
  assert(await fits(history));
  await snap("mobile",page.locator(".pr-report"));
  await page.setViewportSize({width:320,height:820});
  assert(await fits(history));
  assert(await fits(page.locator(".pr-report")));
  await page.setViewportSize({width:1470,height:1090});
  await page.click("#pr-switch-route");
  await state("bj_ct","pending").waitFor();
  assert.match(await history.innerText(),/仅观测到一次/);
  await snap("icmp-pending",page.locator(".pr-report"));
  await page.click("#pr-automation");
  await page.check("#pa-enabled");
  assert(!await event.isChecked());
  assert(await page.isVisible("#pa-schedule"));
  await event.check();
  assert(!await page.isVisible("#pa-rule"));
  await page.check('input[name="event"][value="changed"]');
  assert(await page.isVisible("#pa-rule"));
  await page.click("#pa-cancel");
  assert.equal(writes.length,1);
  await page.click("#pr-fields details summary");
  await page.check("#pr-refresh");
  await page.click("#pr-run");
  await state("bj_ct","changed").waitFor();
  assert.equal(writes.length,2);
  assert.equal(writes[1].plugin,"featherprobe-backtrace");
  assert.equal(writes[1].refresh,true);
  assert.match(await history.innerText(),/AS4809[\s\S]*AS4134/);
  await snap("icmp-confirmed",page.locator(".pr-report"));
  assert.deepEqual(errors,[]);
});
