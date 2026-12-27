// Run with node --test tests/setup-ui.mjs. Each browser talks only to its
// disposable local Worker. The Telegram provider below also runs on loopback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { authenticator, startLocalWorker } from "./auth-fixture.mjs";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

const theme = page => page.evaluate(()=>getComputedStyle(document.documentElement).colorScheme);

function scenario(label, run, existing = false, colorScheme = "light") {
  test(label, {skip: !chromium && "Requires playwright-core and Chrome"}, async () => {
    const token = randomUUID(), password = randomUUID();
    const bot = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw || "{}");
      let result = true;
      switch (req.url.split("/").at(-1)) {
        case "getMe": result = { is_bot:true, username:"SetupTestBot" }; break;
        case "getWebhookInfo": result = { url:"" }; break;
        case "setWebhook": bot.secret = body.secret_token; break;
        case "sendMessage":
          bot.callback = body.reply_markup.inline_keyboard[0][0].callback_data;
          result = { message_id:42 };
          break;
        case "answerCallbackQuery": case "editMessageText": break;
        default: result = false;
      }
      res.writeHead(result ? 200 : 404, {"content-type":"application/json"});
      res.end(JSON.stringify({ok:!!result,result}));
    });
    let worker, browser;
    try {
      bot.listen(0, "127.0.0.1");
      await once(bot, "listening");
      const tg = "http://127.0.0.1:" + bot.address().port;
      worker = await startLocalWorker({
        password:existing ? password : "", vars:{SETUP_TOKEN:token,TG_API_BASE:tg}, allowedOrigins:[tg],
      });
      const {base} = worker;
      browser = await chromium.launch({channel:"chrome",args:["--host-resolver-rules=MAP console.featherprobe.com ~NOTFOUND"]});
      const context = await browser.newContext({reducedMotion:"reduce",colorScheme});
      const errors = [];
      context.on("page", page => {
        page.setDefaultTimeout(9000);
        page.on("pageerror", e => errors.push(e.name));
        page.on("console", entry => {
          if (/Content Security Policy/i.test(entry.text())) errors.push("CSP violation");
        });
      });
      await context.route("**/*", route => {
        const url = route.request().url();
        if (new URL(url).origin !== base || [token,password].some(v => url.includes(v))) {
          errors.push("Unexpected browser request");
          return route.abort();
        }
        return route.continue();
      });
      const page = await context.newPage();
      await page.goto(base);
      const fill = async (p = page, accept = true) => {
        await p.fill("#setup-token", token);
        await p.fill("#setup-password", password);
        await p.fill("#setup-confirm", password);
        if (accept) await p.check("#setup-license");
      };
      const submit = async () => {
        await fill();
        const sent = page.waitForRequest(req => req.method()==="POST" && req.url()===base+"/api/setup");
        await page.click("#setup-submit");
        const body = (await sent).postDataJSON();
        assert.equal(body.license_version,"1.0");
        assert.equal(body.installation_stats,false);
        await page.waitForSelector("#setup-skip");
        assert.equal(await page.locator("#setup-form").count(),0);
        assert.equal(await page.isVisible("#app-view"),false);
        assert.equal((await (await context.request.get(base + "/api/me")).json()).logged_in,true);
        assert.ok(!await page.evaluate(values => values.some(v =>
          JSON.stringify([localStorage,sessionStorage]).includes(v)),[token,password]));
      };
      const finish = async expected => {
        await page.waitForSelector("#setup-finish");
        assert.equal(await page.innerText(".npz-summary strong"),expected);
        await page.click("#setup-finish");
        await page.waitForSelector("#app-view:not([inert])");
        assert.equal(await page.innerHTML("#setup-view"),"");
      };
      await run({page,base,password,token,bot,fill,submit,finish,context,request:context.request});
      assert.deepEqual(errors,[]);
    } finally {
      await browser?.close();
      await worker?.close();
      bot.close();
    }
  });
}

scenario("a blocked deployment gives runtime-secret guidance and retries without sending credentials", async ({page}) => {
  const posts = [];
  page.on("request", req => { if (req.method() === "POST") posts.push(new URL(req.url()).pathname); });
  // Older WebViews must still reach the guide when timeout signals are unavailable.
  await page.addInitScript(() => { delete AbortSignal.timeout; });
  await page.route("**/api/me", route=>route.fulfill({json:{logged_in:false,setup_blocked:true}}));
  await page.reload();
  const view = page.locator('#setup-view [data-step="deployment"]');
  await view.waitFor();
  assert.equal(await view.locator("h1").innerText(),"部署配置未完成");
  assert.equal(await view.locator("input,form").count(),0);
  assert.equal(await page.isVisible("#login-view"),false);
  assert.deepEqual(await view.locator("code").allTextContents(),["SESSION_SECRET","SETUP_TOKEN"]);
  assert.match(await view.innerText(),/Variables and Secrets/);
  const link = view.locator("a");
  assert.equal(await link.getAttribute("href"),"https://dash.cloudflare.com/");
  assert.match(await link.getAttribute("rel"),/noreferrer/);
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async s=>{window.copied=s;}}}));
  await view.getByRole("button",{name:/复制变量名 SETUP_TOKEN/}).click();
  assert.equal(await page.evaluate(()=>window.copied),"SETUP_TOKEN");
  for (const width of [1280,768,375,320]) {
    await page.setViewportSize({width,height:812});
    assert.ok(await view.evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await page.click("#setup-retry");
  await page.waitForSelector("#setup-check-status:has-text('尚未生效')");
  await page.unroute("**/api/me");
  await page.route("**/api/me",route=>route.fulfill({status:503,body:"Unreachable"}),{times:1});
  await page.click("#setup-retry");
  await page.waitForSelector('#setup-view [data-step="offline"]');
  assert.equal(await page.isVisible("#login-view"),false);
  await page.click("#setup-retry");
  await page.waitForSelector("#setup-token");
  assert.equal(await view.count(),0);
  assert.deepEqual(posts,[]);
});

scenario("existing deployment keeps normal login, defaults to light and remembers explicit theme choices", async ({page,password}) => {
  await page.fill("#login-password",password);
  assert.equal(await page.isVisible("#setup-view"),false);
  assert.ok(await page.evaluate(()=>matchMedia("(prefers-color-scheme: dark)").matches));
  assert.equal(await theme(page),"light");
  await page.click("#login-form [type=submit]");
  await page.waitForSelector("#app-view");
  assert.equal(await theme(page),"light");
  for (const choice of ["dark","light"]) {
    await page.click("#np-theme");
    assert.equal(await theme(page),choice);
    assert.equal(await page.evaluate(()=>localStorage.getItem("np-theme")),choice);
    await page.emulateMedia({colorScheme:choice==="dark" ? "light" : "dark"});
    await page.reload();
    await page.waitForSelector("#app-view");
    assert.equal(await theme(page),choice);
  }
},true,"dark");

scenario("login and panel preferences open official links only on request, without a referrer or opener",
  async ({page,password,context}) => {
    const group = "https://t.me/featherprobe";
    const checkLink = async (section,name,target) => {
      const link = page.locator(section).getByRole("link",{name});
      await link.waitFor();
      assert.equal(await link.getAttribute("href"),target);
      assert.equal(await link.getAttribute("target"),"_blank");
      assert.equal(await link.getAttribute("referrerpolicy"),"no-referrer");
      assert.ok(await link.evaluate(a => a.relList.contains("noopener") && a.relList.contains("noreferrer")));
      await link.scrollIntoViewIfNeeded();
      assert.ok(await link.evaluate(a => {
        const {left,right} = a.getBoundingClientRect();
        return left >= 0 && right <= innerWidth;
      }));
      // All other outside requests remain blocked, including any prefetch.
      await context.route(target,route => route.fulfill({contentType:"text/html",body:"<title>Mock</title>"}),{times:1});
      const [popup] = await Promise.all([context.waitForEvent("page"),link.click()]);
      await popup.waitForURL(target);
      assert.ok(await popup.evaluate(() => !window.opener && !document.referrer));
      await popup.close();
    };
    await page.setViewportSize({width:320,height:812});
    await page.waitForSelector("#login-password");
    assert.ok(await page.isDisabled("#login-method-telegram"));
    await checkLink("#login-view",/官方讨论群/,group);
    await page.setViewportSize({width:1280,height:812});
    await page.fill("#login-password",password);
    await page.click("#login-form [type=submit]");
    await page.click('[data-nav="settings"]');
    await page.click("#settings-tab-panel");
    await page.setViewportSize({width:320,height:812});
    await checkLink("#settings-panel",/官方讨论群/,group);
    await checkLink("#settings-panel .pref-info",/赞助 FeatherProbe 官方/,"https://console.featherprobe.com/sponsor");
  },true);

scenario("setup requires explicit license consent, reads the local text in place and keeps statistics optional",
  async ({page,base,fill,submit,finish}) => {
    const license = page.locator("#setup-license");
    const stats = page.locator("#setup-stats");
    await page.locator("#setup-sync-hint").waitFor({state:"visible"});
    assert.match(await page.innerText("#setup-sync-hint"),/自动.*公告.*面板.*插件.*GitHub.*域名.*确认/);
    await page.setViewportSize({width:320,height:700});
    await license.waitFor();
    assert.ok(await page.evaluate(()=>matchMedia("(prefers-color-scheme: dark)").matches));
    assert.equal(await theme(page),"light");
    await fill(page,false);
    assert.equal(await license.isChecked(),false);
    assert.equal(await stats.isChecked(),false);
    assert.ok(await license.evaluate(input=>input.required));
    assert.equal(await stats.evaluate(input=>input.required),false);
    assert.match(await page.innerText("#setup-stats-hint"),/console\.featherprobe\.com.*一次.*标识哈希.*首次安装时间.*面板版本.*浏览器发送.*处理连接 IP.*不保存 IP 或域名.*不勾选也能安装/);
    await page.evaluate(()=>{
      window.reportCount=0;
      window.submitInstallStats=()=>window.reportCount++;
    });
    const writes = [];
    await page.route("**/api/setup",route=>{
      const req = route.request();
      if (req.method()!=="POST") return route.continue();
      const {license_version,installation_stats} = req.postDataJSON();
      writes.push({license_version,installation_stats});
      return route.fulfill({status:400,json:{error:"license_required"}});
    });
    await page.click("#setup-submit");
    assert.match(await page.innerText("#setup-error"),/同意软件许可协议/);
    assert.ok(await license.evaluate(input=>document.activeElement===input));
    assert.deepEqual(writes,[]);
    await page.keyboard.press("Tab");
    const read = page.waitForRequest(base+"/LICENSE.txt");
    await page.keyboard.press("Enter");
    assert.equal((await read).headers().referer,undefined);
    const expected = await readFile(new URL("../../LICENSE",import.meta.url),"utf8");
    await page.waitForFunction(content=>document.getElementById("setup-license-text").textContent===content,expected);
    assert.equal(page.url(),base+"/");
    assert.ok(await page.locator("#setup-license-text").evaluate(el=>
      el.scrollWidth<=el.clientWidth && el.scrollHeight>el.clientHeight));
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(()=>document.activeElement.id),"setup-license-text");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(()=>document.activeElement.id),"setup-license-open");
    assert.equal(await license.isChecked(),false);
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Space");
    assert.ok(await license.isChecked());
    assert.equal(await stats.isChecked(),false);
    await stats.check();
    await page.click("#setup-submit");
    await page.locator("#setup-error").filter({hasText:"当前版本"}).waitFor();
    assert.deepEqual(writes,[{license_version:"1.0",installation_stats:true}]);
    assert.equal(await license.isChecked(),false);
    assert.ok(await stats.isChecked());
    await page.unroute("**/api/setup");
    await stats.uncheck();
    await submit();
    assert.equal(await page.evaluate(()=>window.reportCount),0);
    await page.click("#setup-skip");
    await finish("已跳过");
    assert.equal(await theme(page),"light");
  },false,"dark");

scenario("opted-in reporting runs once after successful setup and cannot interrupt enrollment",
  async ({page,fill})=>{
    await fill();
    await page.check("#setup-stats");
    await page.evaluate(()=>{
      window.reports=[];
      window.submitInstallStats=report=>{
        window.reports.push(report);
        throw Error("report unavailable");
      };
    });
    const report={install_hash:"b".repeat(64),version:"1.2.3",installed_at:Date.now()};
    await page.route("**/api/setup",async route=>{
      const response=await route.fetch();
      const body=await response.json();
      return route.fulfill({response,json:{...body,install_report:report}});
    });
    await page.click("#setup-submit");
    await page.waitForSelector("#setup-skip");
    assert.deepEqual(await page.evaluate(()=>window.reports),[report]);
  });

scenario("one-time setup, validation, concurrent tab, skip, terminal lock and re-login",
  async ({page,base,context,password,token,request,fill,submit,finish}) => {
    const stale = await context.newPage();
    await stale.goto(base);
    await fill(stale);
    await fill();
    for (const width of [1440,1024,768,375,320]) {
      await page.setViewportSize({width,height:812});
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    for (const [field,value,reason] of [
      ["#setup-password","🌙".repeat(14),/15 至 128/],
      ["#setup-password",token,/不同/],
      ["#setup-confirm","other",/不一致/],
      ["#setup-token",randomUUID(),/密钥不正确/],
    ]) {
      await fill();
      await page.fill(field,value);
      await page.click("#setup-submit");
      await page.waitForSelector("#setup-error:not(:empty)");
      assert.match(await page.innerText("#setup-error"),reason);
      assert.equal(await page.isVisible("#login-view"),false);
    }
    await submit();
    await stale.click("#setup-submit");
    await stale.waitForSelector("#login-error");
    assert.equal(await stale.isVisible("#setup-view"),false);
    await stale.close();
    await page.click("#setup-skip");
    await finish("已跳过");
    const node = await (await request.post(base + "/api/servers",{data:{name:"setup-test"}})).json();
    const denied = await request.patch(base + "/api/servers/" + node.id,{data:{terminal_enabled:true}});
    assert.equal(denied.status(),403);
    await page.reload();
    await page.waitForSelector("#app-view");
    await page.setViewportSize({width:1280,height:800});
    await page.click("#logout-btn");
    await page.fill("#login-password",password);
    await page.click("#login-form [type=submit]");
    await page.waitForSelector("#app-view");
    assert.equal(await page.isVisible("#setup-view"),false);
  });

scenario("cancel Telegram then set up TOTP with a real local challenge",
  async ({page,password,base,request,submit,finish}) => {
    await submit();
    await page.setViewportSize({width:375,height:812});
    await page.click('[data-mode="telegram"]');
    await page.waitForSelector("#tg-token");
    await page.keyboard.press("Escape");
    await page.click('[data-mode="security"]');
    await page.fill("#totp-setup-password",password);
    await page.click("#totp-start-setup");
    await page.waitForSelector("#totp-qr svg");
    const next = authenticator(await page.textContent("#totp-secret"));
    await page.fill("#totp-enable-code",await next());
    await page.click("#totp-enable");
    await finish("身份验证器");
    assert.equal(await page.textContent("#totp-secret"),"");
    assert.equal((await (await request.get(base+"/api/settings/totp")).json()).enabled,true);
    if (!await page.isVisible('[data-nav="settings"]')) await page.click("#np-toggle");
    await page.click('[data-nav="settings"]');
    await page.waitForSelector("#settings-modal:not([data-setup]) .pref-rail");
  });

scenario("Telegram enrollment, cancelling login and refreshing the QR in place",
  async ({page,password,base,bot,request,submit,finish}) => {
    await submit();
    await page.click('[data-mode="telegram"]');
    const from = {id:123456}, chat = {...from,type:"private"};
    await page.fill("#tg-token","123456:setup_test_only");
    await page.fill("#tg-user",String(from.id));
    await page.fill("#tg-password",password);
    await page.click("#tg-submit");
    await page.waitForSelector("#tg-settings-request .tg-qr svg");
    assert.match(await page.innerText("#tg-settings-request .tg-check"),/^核对码 \d{6}$/);
    const url = new URL(await page.getAttribute("#tg-settings-request .tg-open","href"));
    assert.equal(url.origin + url.pathname,"https://t.me/SetupTestBot");
    const webhook = async data => {
      const response = await fetch(base + "/api/telegram/webhook", {
        method:"POST", headers:{"content-type":"application/json","X-Telegram-Bot-Api-Secret-Token":bot.secret},
        body:JSON.stringify(data), redirect:"error",
      });
      assert.equal(response.status,200);
    };
    await webhook({message:{from,chat,text:"/start " + url.searchParams.get("start")}});
    assert.equal(await page.isVisible("#setup-finish"),false);
    assert.match(bot.callback,/^ok:/);
    await webhook({callback_query:{id:randomUUID(),data:bot.callback,from,message:{chat,message_id:42}}});
    await finish("Telegram 机器人");
    assert.equal((await (await request.get(base+"/api/settings/telegram")).json()).enabled,true);

    await page.click("#logout-btn");
    const refresh = page.locator("#tg-login-refresh");
    const badge = page.locator("#tg-login .tg-qr-match");
    const filter = locator => locator.evaluate(el => getComputedStyle(el).filter);
    const scan = async selector => {
      const started = page.waitForResponse(base+"/api/telegram/start");
      await page.click(selector);
      const data = await (await started).json();
      await page.waitForSelector("#tg-login .tg-open");
      assert.equal(await page.getAttribute("#tg-login .tg-open","href"),data.link);
      assert.match(data.match,/^\d{6}$/);
      assert.equal(await badge.innerText(),data.match.slice(0,3) + " " + data.match.slice(3));
      assert.equal(await filter(badge),"none");
      assert.equal(await page.locator("#tg-login .tg-check").count(),0);
      assert.equal(await refresh.isVisible(),false);
      return data;
    };
    const cancel = async ticket => {
      const stopped = page.waitForResponse(base+"/api/telegram/cancel");
      await page.click("#tg-login .tg-stop");
      assert.equal((await stopped).request().postDataJSON().ticket,ticket);
      const status = await request.post(base+"/api/telegram/status",{data:{ticket}});
      assert.equal((await status.json()).status,"expired");
    };
    for (const width of [1280,375,320]) {
      await page.setViewportSize({width,height:812});
      const first = await scan("#login-method-telegram");
      assert.ok(await page.getByRole("link",{name:"官方讨论群",exact:true}).isVisible());
      const qr = await page.locator("#tg-login .tg-qr").boundingBox();
      await cancel(first.ticket);
      await refresh.waitFor();
      assert.equal(await refresh.getAttribute("aria-label"),"刷新二维码");
      const button = await refresh.boundingBox();
      assert.ok(Math.abs(button.x + button.width/2 - qr.x - qr.width/2) < 2);
      assert.ok(Math.abs(button.y + button.height/2 - qr.y - qr.height/2) < 2);
      assert.equal(await page.locator("#tg-login a[href]").count(),0);
      assert.match(await filter(page.locator("#tg-login .tg-qr svg")),/^blur\(/);
      assert.match(await filter(badge),/^blur\(/);
      const next = await scan("#tg-login-refresh");
      assert.notEqual(first.link,next.link);
      // Switching tabs preserves a valid ticket. Only explicit cancellation revokes it.
      await page.click("#login-method-password");
      assert.ok(await page.isVisible("#login-form"));
      assert.equal(await badge.isVisible(),false);
      await page.click("#login-method-telegram");
      assert.equal(await page.getAttribute("#tg-login .tg-open","href"),next.link);
      assert.equal(await refresh.isVisible(),false);
      const status = await request.post(base+"/api/telegram/status",{data:{ticket:next.ticket}});
      assert.equal((await status.json()).status,"pending");
      await cancel(next.ticket);
      await page.click("#login-method-password");
    }
  });

scenario("the real setup sends only the three opted-in fields from an opaque origin",
  async ({page,context,base,fill,token,password,request})=>{
    // Use a real second HTTP origin so Chrome runs its own CORS preflight.
    // The official host is blocked at DNS level, including out-of-process frames.
    const sends = [];
    const collector = createServer(async (req,res) => {
      let raw = "";
      for await (const part of req) raw += part;
      sends.push({url:req.url,method:req.method,headers:req.headers,raw});
      res.writeHead(req.method === "OPTIONS" ? 204 : 503, {
        "access-control-allow-origin":"null","access-control-allow-methods":"POST",
        "access-control-allow-headers":"content-type",
      });
      res.end();
    });
    try {
      collector.listen(0,"127.0.0.1");
      await once(collector,"listening");
      const official = "https://console.featherprobe.com";
      const origin = "http://127.0.0.1:" + collector.address().port;
      const js = await readFile(new URL("../public/install-stats.js",import.meta.url),"utf8");
      assert(js.includes(official+"/api/install"));
      await context.route(origin+"/api/install",route=>route.continue());
      await page.route("**/install-stats.js*",route=>route.fulfill({
        contentType:"text/javascript",body:js.replaceAll(official,origin),
      }));
      await page.reload();
      await fill();
      await page.check("#setup-stats");
      const since = Date.now();
      await page.click("#setup-submit");
      await page.waitForSelector("#setup-skip");
      await page.waitForFunction(()=>document.querySelector("iframe[sandbox]") !== null);
      for (let i=0;i<50 && sends.length<2;i++) await new Promise(resolve=>setTimeout(resolve,50));
      assert.deepEqual(sends.map(r=>r.method),["OPTIONS","POST"]);
      assert.equal(sends[0].headers["access-control-request-headers"],"content-type");
      for (const {url,headers} of sends) {
        assert.equal(url,"/api/install");
        assert.equal(headers.origin,"null");
        for (const key of ["referer","cookie","authorization","cf-worker"]) assert.equal(headers[key],undefined);
      }
      for (const secret of [token,password,base]) assert(!JSON.stringify(sends).includes(secret));
      const body = JSON.parse(sends[1].raw);
      assert.deepEqual(Object.keys(body).sort(),["install_hash","installed_at","version"]);
      assert.match(body.install_hash,/^[a-f0-9]{64}$/);
      assert(body.installed_at>=since && body.installed_at<=Date.now());
      const project = await (await request.get(base+"/api/project?refresh=1")).json();
      assert.equal(project.panel,body.version);
      assert.equal(project.registration,"opted_in");
      assert(!JSON.stringify(project).includes(body.install_hash));
      await page.reload();
      await page.waitForSelector("#app-view");
      assert.equal(sends.length,2);
    } finally {
      collector.close();
      collector.closeAllConnections();
    }
  });
