// Exercise the signed-in UI on a disposable loopback Worker only.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { startLocalWorker } from "./auth-fixture.mjs";

let chromium;
try { ({ chromium } = createRequire(import.meta.url)("playwright-core")); }
catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }

test("monthly billing, manual confirmation and custom renewal settings persist in the panel", {
  skip: !chromium && "Requires Chrome and playwright-core",
}, async t => {
  const password = randomUUID();
  const { base, close } = await startLocalWorker({ password });
  t.after(close);
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1360, height: 900 }, timezoneId: "America/Los_Angeles", locale: "zh-CN",
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => new URL(route.request().url()).origin === base
    ? route.continue() : route.abort());
  const login = await page.request.post(base + "/api/login", { data: { password }, headers: { origin: base } });
  assert.ok(login.ok());
  await page.goto(base + "/?view=servers");

  const add = field => page.locator("#add-renewal-" + field);
  const detail = field => page.locator("#d-renewal-" + field);
  const chip = page.locator("#grid .renewal-chip");
  async function saveWith(button) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === "PATCH" && r.url().startsWith(base + "/api/servers/")),
      button.click(),
    ]);
    assert.ok(response.ok(), "server rejected the renewal update");
    await response.finished();
  }

  await page.click("#add-btn");
  await page.fill("#add-name", "东京 · 月付");
  await add("cycle").selectOption("1");
  await add("purchase").fill("2040-01-31");
  assert.equal(await add("date").inputValue(), "2040-02-29");
  assert.equal(await add("auto").isChecked(), false);
  await add("amount").fill("5.99");
  await add("currency").selectOption("USD");
  await page.click("#add-create");
  await page.locator("#add-step2").waitFor();
  await page.click('#add-step2 [data-close="add-modal"]');
  await page.click("#action-confirm-accept");
  await page.locator("#add-modal").waitFor({ state: "hidden" });
  await page.reload();
  assert.match(await chip.innerText(), /USD\s*5\.99\/月/);
  assert.match(await chip.innerText(), /\d+\s*天/);
  await chip.click();
  await detail("purchase").waitFor();
  assert.equal(await detail("cycle").inputValue(), "1");
  assert.equal(await detail("purchase").inputValue(), "2040-01-31");
  assert.equal(await detail("date").inputValue(), "2040-02-29");
  assert.equal(await detail("amount").inputValue(), "5.99");
  assert.equal(await detail("currency").inputValue(), "USD");

  // February must not turn subsequent 31st-of-month invoices into the 29th.
  await detail("confirm").click();
  const prompt = page.locator("#action-confirm");
  assert.match(await prompt.innerText(), /东京 · 月付[\s\S]*2040-02-29[\s\S]*2040-03-31[\s\S]*不会扣款/);
  await page.click("#action-confirm-cancel");
  assert.equal(await detail("date").inputValue(), "2040-02-29");
  await detail("confirm").click();
  await saveWith(page.locator("#action-confirm-accept"));
  await page.waitForFunction(() => document.getElementById("d-renewal-date").value === "2040-03-31");
  assert.equal(await detail("purchase").inputValue(), "2040-01-31");

  await detail("cycle").selectOption("custom");
  await detail("unit").selectOption("day");
  await detail("interval").fill("45");
  assert.equal(await detail("date").inputValue(), "2040-03-16");
  await detail("auto").check();
  await detail("date").fill("2040-04-16");
  await saveWith(detail("save"));
  await page.click("#drawer-close");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.reload();
  assert.match(await chip.innerText(), /USD\s*5\.99\/45\s*天/);
  await chip.click();
  await detail("interval").waitFor();
  assert.equal(await detail("cycle").inputValue(), "custom");
  assert.equal(await detail("unit").inputValue(), "day");
  assert.equal(await detail("interval").inputValue(), "45");
  assert.equal(await detail("auto").isChecked(), true);
  assert.equal(await detail("date").inputValue(), "2040-04-16");
  assert.equal(await detail("amount").inputValue(), "5.99");
  assert.equal(await detail("currency").inputValue(), "USD");
  assert.ok(await page.locator("#drawer").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.deepEqual(errors, []);
});
