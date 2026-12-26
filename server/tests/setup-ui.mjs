// Run with node --test tests/setup-ui.mjs. Each browser talks only to its
// disposable local Worker. The Telegram provider below also runs on loopback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { authenticator, startLocalWorker } from "./auth-fixture.mjs";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }

function scenario(label, run, existing = false) {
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
      browser = await chromium.launch({channel:"chrome"});
      const context = await browser.newContext({reducedMotion:"reduce"});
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
      const fill = async (p = page) => {
        await p.fill("#setup-token", token);
        await p.fill("#setup-password", password);
        await p.fill("#setup-confirm", password);
      };
      const submit = async () => {
        await fill();
        await page.click("#setup-submit");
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

scenario("existing deployment keeps the normal login even with a bootstrap token", async ({page,password}) => {
  await page.fill("#login-password",password);
  assert.equal(await page.isVisible("#setup-view"),false);
  await page.click("#login-form [type=submit]");
  await page.waitForSelector("#app-view");
},true);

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
