// Local Hub and browser only. Intercept all OAuth traffic, including navigation.
import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {randomUUID} from "node:crypto";
import {startLocalWorker} from "./auth-fixture.mjs";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

const direct = {consent:"usage-v1",mode:"direct"};
const relay = {...direct,mode:"relay"};
const bridge = {...relay,bridge:true};
const bridgeUrl = "https://console.featherprobe.com/api/cloudflare/oauth/connect";
const handshake = {state:"s".repeat(43),challenge:"p".repeat(43)};
const idle = {status:"unconfigured", oauth:{enabled:true,connected:false,...direct}};
const pending = {status:"select_required", oauth:{...idle.oauth,
  choices:[{id:"left",label:"<img src=x> panel-A"},{id:"right",label:"panel-B"}]}};
const values = {workers:20,requests:30,duration:11,reads:123,writes:12,storage:0};
const ready = {status:"ok", worker:"panel-B", date:"2026-10-02",asOf:"2026-10-02T10:00:02Z",
  limits:{workers:100000,requests:100000,duration:13000,reads:5000000,writes:100000,storage:5000000000},
  panel:values,account:values,oauth:{...idle.oauth,connected:true}};

test("CF usage requires explicit informed consent for direct and relay flows, supports manual setup and revocation", {
  skip:!chromium && "Requires playwright-core and Chrome",
}, async t => {
  const password = randomUUID();
  const {base,close} = await startLocalWorker({password});
  t.after(close);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:1400,height:900}, reducedMotion:"reduce"});
  page.setDefaultTimeout(6500);
  const errors = [], posts = [], days = [], navigations = [];
  let data = idle, grantUrl = "https://dash.cloudflare.com.evil.example/oauth2/auth?state=fixture";
  let holdStart, startError, bridgeReply = handshake;
  const authUrl = "https://dash.cloudflare.com/oauth2/auth?state=fixture";
  page.on("pageerror", e=>errors.push(e.message));
  // Context routing also intercepts the first navigation of every popup.
  await page.context().route("**/*", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin+url.pathname === bridgeUrl) {
      if (url.search || req.headers().referer) errors.push("The bridge must not send panel metadata in its URL or Referer");
      return route.fulfill({contentType:"text/html",body:`<!doctype html><title>Offline bridge</title>
        <script>
          window.messages = [];
          addEventListener("message",event=>{
            if(event.source===window.opener) messages.push({origin:event.origin,data:event.data});
          });
        </script>`});
    }
    if (url.href === authUrl) {
      navigations.push(url.href);
      return route.fulfill({body:"Mock consent page",contentType:"text/plain"});
    }
    if (url.origin !== base) {
      errors.push("Unexpected external request");
      return route.abort();
    }
    if (url.pathname === "/api/settings/usage/oauth/return") return route.continue();
    if (url.pathname === "/api/settings/usage") {
      days.push(url.searchParams.get("day"));
      return route.fulfill({json:data});
    }
    if (url.pathname.startsWith("/api/settings/usage/oauth/")) {
      const action = url.pathname.split("/").at(-1);
      posts.push([action,req.method(),req.postDataJSON()]);
      if (action === "start") {
        if (holdStart) await holdStart;
        if (startError) return route.fulfill({status:409,json:{error:startError}});
        if (req.postDataJSON().bridge) return route.fulfill({json:{bridge:bridgeReply}});
        return route.fulfill({json:{url:grantUrl}});
      }
      if (action === "finish") return route.fulfill({json:{result:"select"}});
      data = action === "select" ? ready : idle;
      return route.fulfill({json:{ok:true,revoked:action !== "disconnect"}});
    }
    return route.continue();
  });
  const visible = async selector=>page.locator(selector).waitFor();
  const hidden = async selector=>page.locator(selector).waitFor({state:"hidden"});
  const open = async marker=>{
    await page.goto("about:blank");
    await page.goto(base+"/#cf-usage="+marker);
  };
  const fits = async () => assert.ok(await page.locator(".pref-body").evaluate(
    el=>el.scrollWidth <= el.clientWidth+1), "settings must not overflow horizontally");
  const capture = async (name,selector=".settings-card")=>{
    if (process.env.FP_USAGE_SHOTS) await page.locator(selector).screenshot({
      path:process.env.FP_USAGE_SHOTS+"/"+name+".png",animations:"disabled"});
  };
  const review = async mode=>{
    const before = [posts.length,navigations.length];
    await page.click("#usage-start");
    await visible("#usage-consent");
    assert.ok(await page.locator("#usage-consent").evaluate(el=>el.matches(":modal")));
    const text = await page.innerText("#usage-consent");
    for (const clue of [/只读/,/其他项目/,/成员/,/账号分析|分析数据/,/账号设置/,/Workers? 元数据/,/续期/,/撤销/,/加密/])
      assert.match(text,clue);
    assert.match(text,/管理员/);
    assert.match(text,/退出登录不会撤销/);
    assert.equal(await page.innerText("#usage-consent-host"),new URL(base).host);
    assert.equal(new URL(await page.getAttribute("#usage-revoke a","href")).origin,"https://dash.cloudflare.com");
    assert.match(await page.innerText("#usage-consent-submit"),/同意/);
    const recipient = await page.innerText("#usage-recipient");
    if (mode === "direct") assert.match(recipient,/不经过官方|不经过 FeatherProbe/);
    else for (const clue of [/官方/,/授权码/,/校验值|state/,/IP/]) assert.match(recipient,clue);
    assert.ok(await page.locator("#usage-consent").evaluate(el=>{
      const r=el.getBoundingClientRect();
      return el.scrollWidth<=el.clientWidth+1 && r.left>=0 && r.right<=innerWidth+1;
    }),"consent notice must fit the viewport");
    assert.deepEqual([posts.length,navigations.length],before,"opening the notice must not start OAuth");
  };
  const manualSteps = async ()=>{
    await visible("#usage-manual-steps");
    const instructions = await page.innerText("#usage-manual-steps");
    for (const field of ["CF_ACCOUNT_ID","CF_WORKER_NAME","CF_HUB_NAMESPACE_ID","CF_ANALYTICS_TOKEN",
      "Secret","Account Analytics","Read"]) assert.ok(instructions.includes(field),field);
    assert.equal(await page.getAttribute("#usage-manual-toggle","aria-expanded"),"true");
    assert.equal(await page.locator("#usage-connect :is(input,textarea)").count(),0,"manual secrets belong in the Worker only");
    await fits();
  };

  await open("denied");
  await visible("#login-password");
  assert.equal(new URL(page.url()).hash,"");
  assert.deepEqual(days,[]);
  await page.fill("#login-password",password);
  await page.click('#login-form button[type="submit"]');
  await visible("#usage-start");
  assert.match(await page.innerText("#usage-feedback"),/未允许/);
  await visible("#usage-manual-toggle");
  await hidden("#usage-consent");
  await hidden("#usage-manual-steps");
  assert.equal(await page.getAttribute("#settings-tab-usage","aria-selected"),"true");
  for (const id of ["error","days","table","note","connection"]) await hidden("#usage-"+id);
  assert.deepEqual(posts,[]);
  await fits();
  await capture("denied");
  await page.click('[data-close="settings-modal"]');
  await page.click('[data-nav="settings"]');
  await page.click("#settings-tab-usage");
  await visible("#usage-start");
  assert.equal(await page.innerText("#usage-feedback"),"");
  await capture("initial");
  await review("direct");
  await capture("direct","#usage-consent");
  await page.click("#usage-consent-cancel");
  await hidden("#usage-consent");
  await visible("#usage-start");
  await review("direct");
  await page.keyboard.press("Escape");
  await hidden("#usage-consent");
  await visible("#usage-start");
  await review("direct");
  await page.click("#usage-consent-manual");
  await hidden("#usage-consent");
  await manualSteps();
  await hidden("#usage-manual-warning");
  await capture("manual-from-notice");
  await page.click("#usage-manual-toggle");
  await hidden("#usage-manual-steps");
  assert.equal(await page.getAttribute("#usage-manual-toggle","aria-expanded"),"false");
  await page.click("#usage-skip");
  await hidden("#settings-modal");
  assert.deepEqual(posts,[]);
  assert.deepEqual(navigations,[]);
  await page.click('[data-nav="settings"]');
  await page.click("#settings-tab-usage");
  await visible("#usage-start");
  await hidden("#usage-consent");
  await hidden("#usage-manual-steps");
  await review("direct");
  await page.click("#usage-consent-submit");
  await visible('#usage-feedback:text("操作未完成")');
  assert.equal(new URL(page.url()).origin,base);
  assert.deepEqual(posts,[["start","POST",direct]]);
  assert.deepEqual(navigations,[]);
  grantUrl = authUrl;
  let resume;
  holdStart = new Promise(resolve=>{resume=resolve;});
  await review("direct");
  const sent = page.waitForRequest("**/usage/oauth/start");
  // Deliver both clicks in the same task while the first response is still pending.
  await page.locator("#usage-consent-submit").evaluate(el=>{el.click();el.click();});
  await sent;
  assert.equal(await page.isDisabled("#usage-start"),true);
  assert.equal(posts.length,2);
  await page.click("#settings-tab-panel");
  resume();
  await page.click("#settings-tab-usage");
  await visible("#usage-start");
  assert.equal(new URL(page.url()).origin,base);
  await hidden("#usage-consent");
  await review("direct");
  await page.click("#usage-consent-submit");
  await page.waitForURL(authUrl);
  assert.deepEqual(navigations,[authUrl]);
  assert.deepEqual(posts,Array(3).fill(["start","POST",direct]));

  data = pending;
  await page.goto(base+"/api/settings/usage/oauth/return#state=test-state&code=test-code");
  await page.waitForURL(base+"/");
  await visible("#usage-picker");
  assert.equal(await page.evaluate(()=>location.href),base+"/");
  assert.deepEqual(posts.at(-1),["finish","POST",{state:"test-state",code:"test-code",error:null}]);
  assert.equal(await page.locator("#usage-target img").count(),0);
  assert.match(await page.innerText("#usage-target"),/<img src=x>/);
  assert.equal(await page.inputValue("#usage-target"),"");
  await page.click("#usage-cancel");
  await visible("#usage-start");
  assert.deepEqual(posts.at(-1),["cancel","POST",{}]);
  await page.setViewportSize({width:360,height:780});
  await page.evaluate(()=>localStorage.setItem("np-theme","dark"));
  data = {...pending,oauth:{...pending.oauth,choices:[]}};
  await open("select");
  await visible('#usage-stamp:text("发起授权的浏览器")');
  await hidden("#usage-picker");
  data = pending;
  await page.click("#usage-refresh");
  await visible("#usage-picker");
  await fits();
  await page.selectOption("#usage-target","right");
  await page.click('#usage-picker [type="submit"]');
  await visible("#usage-table");
  assert.deepEqual(posts.at(-1),["select","POST",{id:"right"}]);
  assert.equal(await page.locator("#usage-target option").count(),0);
  await fits();
  await capture("connected");
  await page.click('[data-usage-day="yesterday"]');
  await visible('#usage-stamp:text("全天")');
  assert.equal(days.at(-1),"yesterday");
  await page.click("#usage-disconnect");
  await page.click("#action-confirm-cancel");
  assert.equal(posts.at(-1)[0],"select");
  await page.click("#usage-disconnect");
  await page.click("#action-confirm-accept");
  await visible("#usage-start");
  assert.deepEqual(posts.at(-1),["disconnect","POST",{}]);
  assert.match(await page.innerText("#usage-feedback"),/撤销/);
  assert.equal(await page.locator("#usage-rows tr").count(),0);
  await fits();
  await capture("disconnected");

  data = {status:"forbidden",oauth:{...ready.oauth,...relay,reauthorize:true}};
  await open("expired");
  await visible('#usage-start-label:text("重新连接")');
  await visible("#usage-disconnect");
  await hidden("#usage-error");
  await review("relay");
  await capture("relay-mobile","#usage-consent");
  await page.click("#usage-consent-cancel");
  await hidden("#usage-consent");
  assert.equal(posts.at(-1)[0],"disconnect");
  await page.click("#usage-manual-toggle");
  await manualSteps();
  await visible("#usage-manual-warning");
  await page.click("#usage-manual-toggle");
  await review("relay");
  // Configuration changed after the notice opened. Never retry an outdated
  // grant or reuse the user's consent for a different callback path.
  startError = "consent_required";
  data = idle;
  const beforeChanged = posts.length;
  await page.click("#usage-consent-submit");
  await visible('#usage-feedback:text("重新核对权限")');
  await hidden("#usage-consent");
  await hidden("#usage-disconnect");
  assert.equal(posts.length,beforeChanged+1);
  assert.deepEqual(posts.at(-1),["start","POST",relay]);
  await review("direct");
  startError = "revoked_incomplete";
  await page.click("#usage-consent-submit");
  await visible('#usage-feedback:text("撤销授权")');
  assert.deepEqual(posts.at(-1),["start","POST",direct]);
  data = {...idle,oauth:{...idle.oauth,revoked:false}};
  await open("cancelled");
  await visible('#usage-feedback:text("撤销授权")');
  // A disabled, outdated or unrecognized consent contract cannot silently
  // change who receives the code, even with a forged success hash.
  const beforeManual = posts.length;
  for (const oauth of [{enabled:false,connected:false},{enabled:true,connected:false},
      {...idle.oauth,mode:"unknown"},{...idle.oauth,consent:"usage-v2"},{...idle.oauth,bridge:true}]) {
    data = {status:"unconfigured",oauth};
    await open("connected");
    await visible("#usage-manual-toggle");
    for (const id of ["error","start","disconnect","consent"]) await hidden("#usage-"+id);
    assert.doesNotMatch(await page.innerText("#settings-usage"),/已连接/);
    if (!(await page.isVisible("#usage-manual-steps"))) await page.click("#usage-manual-toggle");
    await manualSteps();
    if (!oauth.enabled) await capture("manual");
  }
  assert.equal(posts.length,beforeManual);
  assert.deepEqual(navigations,[authUrl]);
  const {oauth,...manual} = ready;
  await page.click("#usage-recheck");
  await visible('#usage-stamp:text("仍未连接")');
  data = manual;
  await page.click("#usage-recheck");
  await visible("#usage-table");
  await visible("#usage-manual-status");
  assert.equal(posts.length,beforeManual);
  for (const id of ["start","disconnect","manual"]) await hidden("#usage-"+id);
  await t.test("public consent uses a dedicated popup, validates the handshake and handles failures",async()=>{
    data = {...idle,oauth:{...idle.oauth,...bridge}};
    startError = null;
    await page.setViewportSize({width:1280,height:840});
    await open("denied");
    await visible("#usage-start");
    const before = posts.length;
    await review("relay");
    assert.match(await page.innerText("#usage-recipient"),/核对面板域名/);
    assert.match(await page.innerText("#usage-recipient"),/FeatherProbe Usage Connect/);
    await visible("#usage-privacy-link");
    assert.equal(await page.getAttribute("#usage-privacy-link","href"),"https://console.featherprobe.com/cloudflare#privacy");
    assert.equal(page.context().pages().length,1);
    await capture("bridge-notice","#usage-consent");
    await page.evaluate(()=>{window.originalOpen=window.open;window.open=()=>null;});
    await page.click("#usage-consent-submit");
    await visible('#usage-feedback:text("无法打开授权页")');
    await page.evaluate(()=>{window.open=window.originalOpen;delete window.originalOpen;});
    assert.equal(posts.length,before,"popup blockers must not create an OAuth flow");
    await page.clock.install();
    const nonces = new Set();
    const startPopup = async ()=>{
      await review("relay");
      const popupPromise = page.waitForEvent("popup");
      await page.click("#usage-consent-submit");
      const popup = await popupPromise;
      const url = new URL(popup.url()), nonce = url.hash.slice(1);
      assert.equal(url.origin+url.pathname+url.search,bridgeUrl);
      assert.match(nonce,/^[a-f0-9]{32}$/);
      assert.equal(nonces.has(nonce),false);
      nonces.add(nonce);
      await popup.waitForFunction(()=>window.messages?.length>0,null,{timeout:4500});
      assert.deepEqual(await popup.evaluate(()=>messages[0]),{
        origin:base,data:{type:"fp-usage-start",nonce,...handshake},
      });
      assert.deepEqual(posts.at(-1),["start","POST",bridge]);
      return {popup,nonce};
    };
    const closed = await startPopup();
    await closed.popup.close();
    await visible('#usage-feedback:text("授权页已关闭")');
    await hidden("#usage-refresh");
    const timed = await startPopup();
    const closedOnTimeout = timed.popup.waitForEvent("close",{timeout:4500});
    await page.clock.fastForward(15_001);
    await visible('#usage-feedback:text("连接官方授权页超时")');
    await closedOnTimeout;
    // No unchecked server data may be included in a message to the popup.
    bridgeReply = {...handshake,challenge:"invalid"};
    await review("relay");
    await page.click("#usage-consent-submit");
    await visible('#usage-feedback:text("操作未完成")');
    bridgeReply = {...handshake,unexpected:"do not forward"};
    const {popup,nonce} = await startPopup();
    const reply = async value=>popup.evaluate(({base,nonce})=>{
      opener.postMessage({type:"fp-usage-ready",nonce},base);
    },{base,nonce:value});
    await reply(timed.nonce);
    await page.evaluate(({origin,nonce})=>{
      dispatchEvent(new MessageEvent("message",{source:window,origin,data:{type:"fp-usage-ready",nonce}}));
    },{origin:new URL(bridgeUrl).origin,nonce});
    await popup.waitForFunction(()=>messages.length>=2,null,{timeout:3500});
    await hidden("#usage-refresh");
    assert.equal(await page.isDisabled("#usage-start"),true);
    await reply(nonce);
    await visible('#usage-feedback:text("请在新页面核对面板域名")');
    await visible('#usage-start-label:text("重新打开授权页")');
    await visible('#usage-refresh[aria-label="检查连接"]');
    await capture("bridge-waiting");
    const sent = await popup.evaluate(()=>messages.length);
    await page.clock.fastForward(1000);
    assert.equal(await popup.evaluate(()=>messages.length),sent,"bridge must stop retransmitting after acknowledgement");
    await popup.close();
    data = {...ready,oauth:{...ready.oauth,...bridge}};
    await page.click("#usage-refresh");
    await visible("#usage-table");
    await hidden("#usage-start");
    assert.equal(await page.getAttribute("#usage-refresh","aria-label"),"刷新用量");
    assert.deepEqual(posts.slice(before),Array(4).fill(["start","POST",bridge]));
    assert.deepEqual(navigations,[authUrl]);
  });
  await open("not-a-result");
  await visible("#app-view");
  await hidden("#settings-modal");
  assert.equal(new URL(page.url()).hash,"#cf-usage=not-a-result");
  assert.deepEqual(errors,[]);
});
