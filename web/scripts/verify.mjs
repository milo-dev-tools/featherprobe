import puppeteer from "puppeteer-core";
import { readFileSync } from "node:fs";

const vars = readFileSync(new URL("../../server/.dev.vars", import.meta.url), "utf8");
const PW = vars.match(/^ADMIN_PASSWORD=(.*)$/m)[1].trim();
const BASE = process.env.BASE_URL || "http://127.0.0.1:8787";
const OUT = process.env.OUT_DIR || "/tmp";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (cond, label) => {
  console.log(`${cond ? "ok" : "FAIL"} - ${label}`);
  if (!cond) failures++;
};

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME ||
    "/home/hatch/.cache/pptr/chrome-headless-shell/linux-159.0.8154.112/chrome-headless-shell-linux64/chrome-headless-shell",
  args: ["--no-sandbox"],
});
const page = await browser.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(e.message));
page.on("dialog", async (d) => { await d.accept(); });

await page.setViewport({ width: 1600, height: 1000 });
await page.goto(BASE + "/", { waitUntil: "networkidle2", timeout: 30000 });
await sleep(1200);
await page.screenshot({ path: `${OUT}/verify-login.png` });
const pw = await page.$('input[type="password"]');
check(!!pw, "login form");
await pw.type(PW);
await page.keyboard.press("Enter");
await sleep(12000); // metrics + spark points
await page.screenshot({ path: `${OUT}/verify-overview.png` });
let text = await page.evaluate(() => document.body.innerText);
check(text.includes("服务器总览") && text.includes("在线服务器"), "overview renders");
check(await page.$$eval(".node-card", (els) => els.length) >= 1, "node cards");
check(await page.$$eval(".spark .uplot", (els) => els.length) >= 1, "sparkline uplot");

// detail drawer + tabs
await page.click(".node-card");
await sleep(1500);
await page.screenshot({ path: `${OUT}/verify-detail-overview.png` });
text = await page.evaluate(() => document.body.innerText);
check(text.includes("趋势（24 小时）") && text.includes("系统信息"), "detail overview");
for (const tab of ["终端", "告警", "设置", "概览"]) {
  await page.evaluate((t) => {
    [...document.querySelectorAll(".d-tabs [role=tab]")]
      .find((el) => el.textContent.includes(t))?.click();
  }, tab);
  await sleep(700);
  await page.screenshot({ path: `${OUT}/verify-detail-${tab}.png` });
}
text = await page.evaluate(() => document.body.innerText);
check(text.includes("基本信息") || text.includes("趋势"), "detail tabs switch");

// terminal: open from detail terminal tab
await page.evaluate(() => {
  [...document.querySelectorAll(".d-tabs [role=tab]")]
    .find((el) => el.textContent.includes("终端"))?.click();
});
await sleep(500);
await page.evaluate(() => {
  const btns=[...document.querySelectorAll("button")];
  (btns.find((el) => el.textContent.trim() === "打开") ||
   btns.find((el) => el.textContent.includes("新建终端")))?.click();
});
await sleep(2500);
check(await page.$eval(".term-dock", (el) => !el.classList.contains("hidden") && el.getBoundingClientRect().height > 100).catch(() => false), "terminal dock visible");
await page.keyboard.type("echo react-term-ok\n");
await sleep(1200);
await page.keyboard.type("vi /tmp/np-react-vi.txt\n");
await sleep(1500);
await page.screenshot({ path: `${OUT}/verify-terminal-vi.png` });
const termText = await page.evaluate(() =>
  document.querySelector(".term-pane")?.textContent || "");
check(termText.includes("react-term-ok") || termText.includes("np-react-vi"), "terminal output");
await page.keyboard.press("Escape");
await page.keyboard.type(":q!\n");
await sleep(800);
// second terminal tab (existing sessions from prior runs also count)
await page.evaluate(() => {
  if (document.querySelectorAll(".term-tab").length < 2) {
    [...document.querySelectorAll("button")]
      .find((el) => el.textContent.includes("新终端"))?.click();
  }
});
await sleep(1800);
const tabCount = await page.$$eval(".term-tab", (els) => els.length);
check(tabCount >= 2, `multi terminal tabs (${tabCount})`);
await page.screenshot({ path: `${OUT}/verify-terminal-multi.png` });
await page.keyboard.press("Escape");
await sleep(400);
await page.keyboard.press("Escape");
await sleep(400);

// alerts center
await page.evaluate(() => {
  [...document.querySelectorAll(".nav-item")]
    .find((el) => el.textContent.includes("告警"))?.click();
});
await sleep(1500);
await page.screenshot({ path: `${OUT}/verify-alerts.png` });
text = await page.evaluate(() => document.body.innerText);
check(text.includes("告警消息"), "alerts center");

// share card
await page.evaluate(() => {
  [...document.querySelectorAll(".nav-item")]
    .find((el) => el.textContent.includes("分享卡片"))?.click();
});
await sleep(1200);
await page.screenshot({ path: `${OUT}/verify-share.png` });
check(await page.$eval("canvas.share-preview", (c) => c.width === 1200 && c.height === 630)
  .catch(() => false), "share canvas 1200x630");
await page.keyboard.press("Escape");
await sleep(500);

// settings
await page.evaluate(() => {
  [...document.querySelectorAll(".nav-item")]
    .find((el) => el.textContent.includes("设置"))?.click();
});
await sleep(1500);
await page.screenshot({ path: `${OUT}/verify-settings.png` });
text = await page.evaluate(() => document.body.innerText);
check(text.includes("告警通知") && text.includes("两步验证"), "settings modal");
await page.keyboard.press("Escape");
await sleep(500);

// add server modal
await page.evaluate(() => {
  [...document.querySelectorAll(".nav-item")]
    .find((el) => el.textContent.includes("服务器"))?.click();
});
await sleep(800);
await page.evaluate(() => {
  [...document.querySelectorAll("button")]
    .find((el) => el.textContent.includes("添加服务器"))?.click();
});
await sleep(900);
await page.screenshot({ path: `${OUT}/verify-add.png` });
text = await page.evaluate(() => document.body.innerText);
check(text.includes("创建并生成安装命令"), "add server modal");
await page.keyboard.press("Escape");
await sleep(400);

// mobile
await page.setViewport({ width: 390, height: 844 });
await sleep(1200);
await page.screenshot({ path: `${OUT}/verify-mobile.png` });
const overflow = await page.evaluate(() =>
  document.documentElement.scrollWidth - document.documentElement.clientWidth);
check(overflow <= 1, `mobile no horizontal overflow (${overflow})`);

console.log("console errors:", errors.length ? errors.slice(0, 5) : "none");
check(errors.length === 0, "no console errors");
await browser.close();
console.log(failures ? `FAILURES=${failures}` : "ALL CHECKS PASS");
process.exit(failures ? 1 : 0);
