import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { catalog } from "../src/plugins.js";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code !== "MODULE_NOT_FOUND") throw e; }
const options = {skip:!chromium && "Requires Chrome and playwright-core"};
const origin = "https://panel.example.invalid";

async function panel(t, wall) {
  const browser = await chromium.launch({channel:"chrome"});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:1360,height:900}, reducedMotion:"reduce"});
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => { errors.push(d.type()); d.dismiss(); });
  await page.addInitScript(() => {
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async value => { window.copied = value; }}});
  });
  const replies = {
    "/api/me":{logged_in:true}, "/api/servers":{servers:[]}, "/api/plugins":await catalog().json(),
    "/api/project":{status:"off",entries:[]}, "/api/alerts":{alerts:[],active_count:0},
    "/api/settings/reporting":{seconds:5}, "/api/overview":{now:Date.now(),points:[]},
  };
  const root = new URL("../public/",import.meta.url);
  let socket;
  await page.routeWebSocket("**/*", ws => { socket = ws; });
  await page.route("**/*", route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== origin) { errors.push("Unexpected external request"); return route.abort(); }
    if (path === "/api/settings/wall") return wall(route, req);
    if (path.startsWith("/api/")) return route.fulfill({json:replies[path] || {}});
    const file = new URL(path === "/" ? "index.html" : path.slice(1), root);
    if (!file.href.startsWith(root.href)) return route.abort();
    return route.fulfill({path:fileURLToPath(file)});
  });
  await page.goto(origin+"/");
  await page.waitForFunction(() => state.ws?.readyState === 1);
  await page.click('[data-nav="settings"]');
  await page.click("#settings-tab-panel");
  return {page, errors, notify:enabled => socket.send(JSON.stringify({type:"wall_updated", enabled}))};
}

test("Publishing all present and future nodes needs explicit consent. The link disappears on close.", options, async t => {
  const writes = [];
  let enabled = false, rejectDisable = true;
  const {page, errors} = await panel(t, (route, req) => {
    if (req.method() === "PUT") {
      writes.push(req.postDataJSON());
      if (!req.postDataJSON().enabled && rejectDisable) return route.abort();
      enabled = req.postDataJSON().enabled;
    }
    return route.fulfill({json:{enabled}});
  });
  const toggle = page.locator("#setting-wall"), link = page.locator("#setting-wall-open");
  const status = text => page.locator("#setting-wall-state").filter({hasText:text}).waitFor();
  await status("已关闭");
  assert.equal(await link.getAttribute("href"), null);
  await toggle.click();
  assert.match(await page.innerText("#action-confirm-message"), /当前和新增节点.*IP 前缀/);
  await page.click("#action-confirm-cancel");
  assert.equal(await toggle.isChecked(), false);
  assert.deepEqual(writes, []);
  await toggle.click();
  await page.click("#action-confirm-accept");
  await status("已开启");
  assert.deepEqual(writes,[{enabled:true}]);
  assert.equal(await link.getAttribute("href"),origin+"/wall");
  assert.equal(await link.getAttribute("target"),"_blank");
  await page.click('[data-copy="setting-wall-url"]');
  assert.equal(await page.evaluate(() => window.copied),origin+"/wall");
  await page.setViewportSize({width:320,height:780});
  assert.ok(await page.locator(".pref-body").evaluate(el => el.scrollWidth <= el.clientWidth+1));
  await toggle.click();
  await page.locator("#setting-wall-error").filter({hasText:"仍可公开访问"}).waitFor();
  assert.equal(await toggle.isChecked(), true);
  rejectDisable = false;
  await toggle.click();
  await status("已关闭");
  assert.equal(await link.getAttribute("href"), null);
  assert.equal(await page.textContent("#setting-wall-url"), "");
  assert.deepEqual(writes, [{enabled:true},{enabled:false},{enabled:false}]);
  assert.deepEqual(errors, []);
});

test("Unavailable status never implies a private wall. Broadcasts win over delayed reads and logout clears the link.", options, async t => {
  let resume, loads = 0;
  const pending = new Promise(resolve => { resume = resolve; });
  const {page, errors, notify} = await panel(t, async route => {
    if (!loads++) return route.fulfill({status:503,json:{}});
    await pending;
    return route.fulfill({json:{enabled:false}});
  });
  await page.locator("#setting-wall-state").filter({hasText:"状态未知"}).waitFor();
  assert.ok(await page.isDisabled("#setting-wall"));
  const sent = page.waitForRequest("**/api/settings/wall");
  await page.click("#setting-wall-retry");
  await sent;
  notify(true);
  await page.waitForSelector("#setting-wall-open");
  const received = page.waitForResponse("**/api/settings/wall");
  resume();
  await (await received).finished();
  assert.equal(await page.isChecked("#setting-wall"), true);
  notify(false);
  await page.waitForSelector("#setting-wall-links",{state:"hidden"});
  notify(true);
  await page.waitForSelector("#setting-wall-open");
  await page.click("#settings-logout");
  await page.waitForSelector("#login-view");
  assert.equal(await page.getAttribute("#setting-wall-open", "href"), null);
  assert.equal(await page.textContent("#setting-wall-url"), "");
  assert.equal(await page.textContent("#setting-wall-state"), "");
  assert.deepEqual(errors, []);
});
