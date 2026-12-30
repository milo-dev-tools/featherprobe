// Local panel, disposable Worker, no real payment or notification endpoints.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { startLocalWorker } from "./auth-fixture.mjs";

let chromium;
try { ({chromium} = createRequire(import.meta.url)("playwright-core")); }
catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }

test("renewal editor, countdown, month-end and clearing in the signed-in panel", {
  skip: !chromium && "Requires Chrome and playwright-core",
}, async t => {
  const password = randomUUID();
  const {base, close} = await startLocalWorker({password});
  t.after(close);
  const browser = await chromium.launch({channel:"chrome"});
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport:{width:1360, height:900}, timezoneId:"America/Los_Angeles", locale:"zh-CN",
  });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => new URL(route.request().url()).origin === base
    ? route.continue() : route.abort());
  const post = async (path, data) => {
    const response = await page.request.post(base + "/api/" + path, {data, headers:{origin:base}});
    assert(response.ok());
    return response.json();
  };
  const dateAt = days => new Date(Date.now() + days * 86_400_000 + 8 * 3_600_000).toISOString().slice(0,10);
  await post("login",{password});
  const old = await post("servers",{name:"新加坡 · SG-01",renewal_date:dateAt(-2)});
  const soon = await post("servers",{name:"东京 · JP-02",renewal_date:dateAt(3)});
  const later = await post("servers",{name:"法兰克福 · DE-03",renewal_date:"2040-01-31"});
  await page.goto(base + "/?view=servers");
  const notice = page.locator("#renewal-notice");
  await notice.waitFor();
  assert.match(await notice.innerText(),/已过期 2 天/);
  await page.click("#renewal-toggle");
  assert.equal(await notice.locator(".renewal-entry").count(),2);
  assert.match(await notice.innerText(),/3 天后到期/);
  assert.equal(await page.locator("#grid .renewal-chip").count(),3);
  await page.click(`[data-renewal-id="${soon.id}"]`);
  const input = page.locator("#d-renewal-date");
  await input.waitFor();
  assert.equal(await input.inputValue(),dateAt(3));
  assert.match(await page.innerText("#d-renewal-hint"),/启用 Telegram/);
  await input.fill(dateAt(30));
  await page.click("#d-renewal-save");
  await page.locator("#renewal-toggle").waitFor({state:"hidden"});
  await page.click("#drawer-close");
  await page.click(`[data-id="${later.id}"] .renewal-chip`);
  await page.click('[data-months="1"]');
  assert.equal(await input.inputValue(),"2040-02-29");
  await page.click('[data-months="3"]');
  assert.equal(await input.inputValue(),"2040-04-30");
  await page.click("#drawer-close");
  await page.click(`[data-renewal-id="${old.id}"]`);
  assert.equal(await input.inputValue(),dateAt(-2));
  await page.click("#d-renewal-clear");
  assert.equal(await page.innerText("#d-renewal-save"),"关闭提醒");
  await page.click("#d-renewal-save");
  await notice.waitFor({state:"hidden"});
  await page.click("#drawer-close");
  await page.setViewportSize({width:375,height:812});
  await page.click("#add-btn");
  await page.fill("#add-name","香港 · HK-04");
  await page.fill("#add-renewal-date",dateAt(0));
  await page.click("#add-create");
  await page.locator("#add-step2").waitFor();
  await page.click('#add-step2 [data-close="add-modal"]');
  await page.click("#action-confirm-accept");
  await notice.waitFor();
  assert.match(await notice.innerText(),/今天到期/);
  await page.reload();
  await notice.waitFor();
  assert.doesNotMatch(await notice.innerText(),/新加坡|东京/);
  await page.click("#renewal-nearest button");
  await input.waitFor();
  assert.equal(await input.inputValue(),dateAt(0));
  assert(await page.locator("#drawer").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.click("#drawer-close");
  assert(await notice.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert(await page.locator("html:not(.dark) #renewal-nearest [data-pill=danger]").isVisible());
  await page.click("#np-theme");
  assert(await page.locator("html.dark #renewal-nearest [data-pill=danger]").isVisible());
  await page.click("#np-theme");
  assert(await page.locator("html:not(.dark) #renewal-nearest [data-pill=danger]").isVisible());

  // While the socket is down, a second login removes the server. The full
  // snapshot must replace the old renewal reminder on reconnect.
  await page.waitForSelector("#np-connection.connected");
  const active = await page.getAttribute("#renewal-nearest button","data-renewal-id");
  await page.evaluate(() => state.ws.close(1000,"test reconnect"));
  await page.waitForSelector("#np-connection:not(.connected)",{state:"attached"});
  const deleted = await page.request.delete(base + "/api/servers/" + active, {headers:{origin:base}});
  assert(deleted.ok());
  await page.waitForSelector("#np-connection.connected");
  await notice.waitFor({state:"hidden"});
  assert.equal(await page.locator("#grid .renewal-chip").count(),2);
  assert.deepEqual(errors,[]);
});
