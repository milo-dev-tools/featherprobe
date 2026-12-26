import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {PanelProject} from "../src/project.js";
import {parseFeed,visibleFeed} from "../src/project-ads.js";
import {serveFixture} from "./feed-fixture.mjs";
import {startLocalWorker} from "./auth-fixture.mjs";

// 1x1 JPEG exported from a blank canvas. No external assets are used.
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AJVAA//Z","base64");
const ad = (props = {}) => ({kind:"ad", target:"overview", title:"云主机", text:"测试说明",
  link:"https://example.org/cloud", revision:randomUUID(), start:null, end:null, ...props});
const picture = () => {
  const item = ad();
  return {...item, image:"/api/ad-images/"+item.revision};
};

test("panel keeps slots independent, validates each slide, and promotes survivors at expiration", () => {
  const first = picture();
  const second = ad({image:"https://example.org/untrusted", duration:3, sort_order:10});
  const shop = ad({target:"plugins"});
  const items = parseFeed({entries:[{...first,start:5,end:10,slides:[
    second, shop, ad({link:"http://example.org"}), ad({duration:1}), ad(),
  ]},shop]});
  assert.deepEqual(items.map(i=>i.revision),[first.revision,second.revision,shop.revision]);
  assert.equal(items[0].duration,6);
  assert.equal(items[0].image,first.image);
  assert.equal(items[1].image,undefined);
  assert.equal(visibleFeed(items,4)[0].revision,second.revision);
  assert.equal(visibleFeed(items,5)[0].slides.length,1);
  assert.equal(visibleFeed(items,10)[0].revision,second.revision);
  assert.equal(visibleFeed(items,10)[0].slides,undefined);
  assert.throws(()=>parseFeed({entries:[ad({enabled:false})]}));
  const survivors = parseFeed({entries:[ad({duration:61,slides:[ad({sort_order:-1}),
    ad({slides:[ad()]}),second,second]})]});
  assert.deepEqual(survivors.map(i=>i.revision),[second.revision]);
  assert.equal(parseFeed({entries:[ad({slides:Array.from({length:7},()=>ad())})]}).length,5);
});

test("proxy uses only live, declared revisions and refuses redirects, invalid JPEGs and over-limit bodies", async t => {
  const item = picture(), expired = {...picture(),end:1}, plain = ad();
  const origin = "https://console.example.org";
  const panel = new PanelProject({}, {PROJECT_URL:origin});
  const calls = [];
  let entries = [ad({slides:[item,expired,plain]})];
  const jpg = (body = jpeg, headers = {}) => new Response(body,{headers:{"content-type":"image/jpeg",...headers}});
  let respond = () => jpg();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({url,init});
    return url.endsWith("/api/feed") ? Response.json({entries}) : respond();
  });
  assert.equal((await panel.image("../feed")).status,404);
  const invalid = new PanelProject({}, {PROJECT_URL:"http://example.org"});
  assert.equal((await invalid.image(item.revision)).status,404);
  assert.equal(calls.length,0);
  for (const key of [expired.revision,plain.revision,randomUUID()])
    assert.equal((await panel.image(key)).status,404);
  assert.equal(calls.length,1);
  assert.equal((await panel.image(item.revision)).status,200);
  const {url,init} = calls.at(-1);
  assert.equal(url,origin+item.image);
  assert.equal(init.redirect,"manual");
  assert.equal(init.method,"GET");
  assert.deepEqual(Object.keys(init.headers).sort(),["Accept","Accept-Encoding"]);
  const oversized = Buffer.from(jpeg);
  oversized.writeUInt16BE(801,oversized.indexOf(Buffer.from([255,192]))+5);
  for (const response of [
    Response.redirect("https://example.org/other"), jpg(jpeg,{"content-type":"text/html"}),
    jpg(jpeg,{"content-length":String(192*1024+1)}), jpg(jpeg,{"content-length":"10"}),
    jpg(new Uint8Array(192*1024+1)), jpg("<svg/>"), jpg(jpeg.slice(0,-1)), jpg(oversized),
  ]) {
    respond = () => response;
    assert.equal((await panel.image(item.revision)).status,404);
  }
  // Even an in-flight image is invalid if a concurrent refresh removes it.
  respond = async () => { entries = []; await panel.read(true); return jpg(); };
  assert.equal((await panel.image(item.revision)).status,404);
});

async function localPair(entries) {
  const c = await serveFixture(path=>{
    if (path === "/api/feed") return {entries};
    return entries.some(item=>item.image === path) ? jpeg : null;
  });
  const password = randomUUID();
  try {
    const hub = await startLocalWorker({password, allowedOrigins:[c.base],vars:{PROJECT_URL:c.base}});
    return {hub,password,close:async()=>{try{await hub.close();} finally{c.close();}}};
  } catch(e) { c.close(); throw e; }
}

test("Hub image requests require sign-in and stop on withdrawal", async t => {
  const entries = [picture()];
  const {hub,password,close} = await localPair(entries);
  t.after(close);
  const url = hub.base+entries[0].image;
  assert.equal((await fetch(url)).status,401);
  const login = await fetch(hub.base+"/api/login", {method:"POST", body:JSON.stringify({password}),
    headers:{origin:hub.base,"content-type":"application/json"}});
  assert.equal(login.status,200);
  const headers = {cookie:login.headers.get("set-cookie").split(";")[0]};
  const res = await fetch(url,{headers});
  assert.equal(res.status,200);
  assert.equal(res.headers.get("content-type"),"image/jpeg");
  assert.equal(res.headers.get("cross-origin-resource-policy"),"same-origin");
  assert.equal(res.headers.get("x-content-type-options"),"nosniff");
  assert.match(res.headers.get("cache-control"),/no-store/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()),jpeg);
  entries.length = 0;
  assert.equal((await fetch(url,{headers})).status,404);
  assert.deepEqual((await (await fetch(hub.base+"/api/project?refresh=1",{headers})).json()).entries,[]);
});

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

test("reload and tab return show independent notices and ads even after a cached empty feed", {
  skip:!chromium && "Chrome and playwright-core required",
}, async t => {
  const entries = [], banner = ad(), notice = {kind:"notice", title:"维护公告", text:"说明",
    link:"", revision:randomUUID(), start:null, end:null};
  const {hub,password,close} = await localPair(entries);
  t.after(close);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(hub.base);
  await page.fill("#login-password",password);
  const reload = () => page.reload();
  const resume = () => page.evaluate(() => {
    Object.defineProperty(document,"hidden",{value:true, configurable:true});
    document.dispatchEvent(new Event("visibilitychange"));
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  async function show(items, action) {
    entries.splice(0,entries.length,...items);
    const response = page.waitForResponse(r => new URL(r.url()).pathname === "/api/project");
    await action();
    const {entries:result} = await (await response).json();
    assert.deepEqual(result.map(e=>e.revision).sort(),items.map(e=>e.revision).sort());
    await page.waitForFunction(([ad,notice]) =>
      document.querySelector("#project-status").textContent.includes("完成") &&
      (document.querySelector(".npad strong")?.textContent || "") === ad &&
      (document.querySelector("#project-news article b")?.textContent || "") === notice,
      ["ad","notice"].map(kind=>items.find(i=>i.kind===kind)?.title || ""));
    assert.equal(await page.locator("#project-news").isVisible(), items.length > 0);
    assert.equal(await page.locator(".npad").isVisible(), items.includes(banner));
    assert.equal(await page.locator("#project-news article").isVisible(), items.includes(notice));
  }
  await show([],()=>page.click("#login-form button[type=submit]"));
  await show([banner],reload);
  const slide = await page.locator(".npad").elementHandle();
  await show([banner,notice],resume);
  assert.ok(await slide.evaluate(el=>el.isConnected), "notice changes preserve the carousel");
  await show([notice],resume);
  await show([],reload);
  await page.setViewportSize({width:375,height:812});
  await show([notice],reload);
  notice.title = "修改后的公告";
  notice.revision = randomUUID();
  await show([notice],resume);
  await show([notice,banner],resume);
  await show([banner],resume);
  await show([],resume);
});

test("panel carousel rotation, pause, swipe, placement, accessibility and responsive layout",{
  skip:!chromium && "Chrome and playwright-core required",
},async t => {
  const shop = ad({title:"商店",target:"plugins"});
  const slides = Array.from({length:4},(_,i)=>ad({title:"首页 "+(i+2),duration:3,sort_order:i+2}));
  const first = {...picture(),title:"首页 1",duration:3,sort_order:1,slides};
  const {hub,password,close} = await localPair([first,shop]);
  t.after(close);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({reducedMotion:"no-preference"});
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",r=>{
    if (new URL(r.request().url()).origin === hub.base) return r.continue();
    errors.push("Unexpected external request"); return r.abort();
  });
  await page.goto(hub.base);
  await page.fill("#login-password",password);
  await page.click("#login-form button[type=submit]");
  await page.waitForFunction(()=>document.querySelector(".npad img")?.naturalWidth === 1);
  const title = page.locator(".npad strong");
  const play = page.locator(".npad [data-slide=play]");
  assert.equal(await title.innerText(),"首页 1");
  assert.equal(await page.locator(".npad [data-index]").count(),5);
  assert.equal(await page.locator(".npad a").getAttribute("referrerpolicy"),"no-referrer");
  const visibility = hidden => page.evaluate(value=>{
    if (value) Object.defineProperty(document,"hidden",{value:true,configurable:true});
    else delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  },hidden);
  await visibility(true);
  await page.waitForTimeout(3180);
  assert.equal(await title.innerText(),"首页 1");
  await visibility(false);
  await page.waitForSelector('.npad strong:text("首页 2")');
  await play.click();
  await page.mouse.move(0,0);
  assert.equal(await play.getAttribute("aria-label"),"播放轮播");
  await page.waitForTimeout(3180);
  assert.equal(await title.innerText(),"首页 2");
  await page.click(".npad [data-slide=prev]");
  const ink = () => page.locator(".npad").evaluate(el=>getComputedStyle(el).getPropertyValue("--ad-ink").trim());
  assert.equal(await ink(),"#f5f5f7");
  await page.click("#np-theme");
  assert.equal(await ink(),"#292958");
  await page.click("#np-theme");
  assert.equal(await ink(),"#f5f5f7");
  for (const width of [1440,1024,900,768,600,375,320]) {
    await page.setViewportSize({width,height:820});
    const fits = await page.locator(".npad").evaluate(el=>{
      const bar = el.querySelector(".adbar").getBoundingClientRect();
      const link = el.querySelector(".adlink").getBoundingClientRect();
      return el.scrollWidth<=el.clientWidth && bar.right<=link.left && link.right<=innerWidth;
    });
    assert.ok(fits,"carousel fits at "+width+"px");
  }
  await page.locator(".npad").evaluate(el=>{
    for (const [name,x] of [["pointerdown",200],["pointerup",60]])
      el.dispatchEvent(new PointerEvent(name,{pointerType:"touch",isPrimary:true,clientX:x,bubbles:true}));
  });
  assert.equal(await title.innerText(),"首页 2");
  await play.press("ArrowRight");
  assert.equal(await title.innerText(),"首页 3");
  await page.setViewportSize({width:1440,height:820});
  await page.click('[data-nav="plugins"]');
  assert.equal(await title.innerText(),"商店");
  assert.equal(await play.count(),0);
  await page.click('[data-nav="servers"]');
  assert.equal(await page.locator(".npad").count(),0);
  await page.click('[data-nav="overview"]');
  assert.equal(await play.getAttribute("aria-label"),"播放轮播");
  await play.click();
  assert.equal(await play.getAttribute("aria-label"),"暂停轮播");
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.waitForSelector('.npad [aria-label="播放轮播"]');
  await page.click(".npad [data-slide=dismiss]");
  assert.equal(await page.locator("#project-news").isVisible(),false);
  await page.click('[data-nav="plugins"]');
  assert.equal(await title.innerText(),"商店");
  // A stalled refresh must not keep an expired banner on screen.
  Object.assign(shop,{revision:randomUUID(),title:"即将到期",end:Date.now()+1800});
  await page.evaluate(()=>projectUI.load(true));
  assert.equal(await title.innerText(),"即将到期");
  let finish;
  const stall = new Promise(resolve=>{ finish = resolve; });
  await page.route("**/api/project",async route=>{ await stall; await route.continue(); });
  try {
    await page.waitForSelector(".npad",{state:"detached",timeout:3500});
    assert.equal(await page.locator("#project-news").isVisible(),false);
  } finally { finish(); }
  assert.deepEqual(errors,[]);
});
