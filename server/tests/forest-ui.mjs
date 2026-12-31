import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

let chromium;
try { ({ chromium } = createRequire(import.meta.url)("playwright-core")); }
catch (error) { if (error.code !== "MODULE_NOT_FOUND") throw error; }
const options = {skip:!chromium && "Requires Chrome and playwright-core"};

const origin = "https://forest.example.invalid";
const root = new URL("../public/", import.meta.url);
const second = 1000;
const node = (name, fields = {}) => ({
  name, online:true, alert:false, growing:true, health_score:94, stable_seconds:2*86400,
  group:"edge", country:"JP", city:"Tokyo", ip_masked:"192.0.x.x",
  latest:{cpu_pct:17,mem_used:256,mem_total:1024,disk_used:512,disk_total:4096,latency_ms:7},
  spark:[[1000,8],[2000,17]], ...fields,
});
function snapshot(servers) {
  const online = servers.filter(s => s.online).length;
  return {
    generated_at:Date.now(), refresh_seconds:20, servers,
    summary:{total:servers.length,online,offline:servers.length-online,
      alert:servers.filter(s => s.alert).length, cpu:17,mem:25},
  };
}

async function openWall(t, initial, width = 1360, clock) {
  const browser = await chromium.launch({channel:"chrome"});
  const errors = [];
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []); });
  const page = await browser.newPage({viewport:{width,height:812}, reducedMotion:"reduce",timezoneId:clock?.timezoneId});
  page.setDefaultTimeout(6000);
  page.on("pageerror", error => errors.push(error.message));
  await page.context().addCookies([{url:origin,name:"fp_session",value:"private-test-cookie"}]);
  if (clock) {
    await page.clock.install({time:clock.time-60*second});
    await page.clock.pauseAt(clock.time);
  } else await page.clock.install();
  let reply = initial, requests = 0;
  await page.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (url.origin !== origin || req.method() !== "GET" ||
        (path.startsWith("/api/") && path !== "/api/public/wall")) {
      errors.push(req.method()+" "+path);
      return route.abort();
    }
    if (path === "/api/public/wall") {
      requests++;
      if ((await req.allHeaders()).cookie) errors.push("Session included on public feed");
      return Array.isArray(reply) ? route.fulfill({json:snapshot(reply)}) :
        route.fulfill({status:reply,json:{error:"unavailable"}});
    }
    const file = new URL(path === "/wall" ? "wall.html" : path.slice(1), root);
    if (!file.href.startsWith(root.href)) return route.abort();
    return route.fulfill({path:fileURLToPath(file)});
  });
  await page.goto(origin+"/wall");
  async function refresh(next, automatic = false) {
    reply = next;
    const done = page.waitForResponse(origin + "/api/public/wall");
    if (automatic) await page.clock.fastForward(21*second);
    else await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await (await done).finished();
  }
  return {page, refresh, get requests() { return requests; }};
}

const marchInShanghai = Date.parse("2028-03-01T00:00:00+08:00");
async function expectSeason(page, name) {
  const labels = {spring:"春季", summer:"夏季", autumn:"秋季", winter:"冬季"};
  assert.equal(await page.getAttribute("#forest","data-season"), name);
  assert.equal((await page.textContent("#season-name")).trim(), labels[name]);
}

function landscapeSample(page) {
  // Sample across the static backdrop without including animated birds or relying on exact palette values.
  return page.locator("#landscape").evaluate(scene => {
    const sample = document.createElement("canvas");
    sample.width = 16;
    sample.height = 12;
    sample.getContext("2d").drawImage(scene,0,0,sample.width,sample.height);
    return sample.toDataURL();
  });
}

for (const [timezoneId,winterOffset,summerOffset] of [
  ["Asia/Shanghai","+08:00","+08:00"],
  ["America/Los_Angeles","-08:00","-07:00"],
]) test(`all four ${timezoneId} midnights change the forest without a poll, loss of growth or alert changes`, options, async t => {
  const march = Date.parse("2028-03-01T00:00:00"+winterOffset);
  const wall = await openWall(t, [
    node("Tokyo", {stable_seconds:240}), node("Hong Kong", {alert:true,growing:false}),
    node("Paris", {stable_seconds:4200}),
  ], 1360, {timezoneId, time:march-second});
  const {page} = wall;
  const trees = page.locator("#trees button");
  const labels = () => trees.evaluateAll(items => items.map(tree => tree.getAttribute("aria-label")));
  for (const [at, before, after] of [
    [march,"winter","spring"],
    [Date.parse("2028-06-01T00:00:00"+summerOffset),"spring","summer"],
    [Date.parse("2028-09-01T00:00:00"+summerOffset),"summer","autumn"],
    [Date.parse("2028-12-01T00:00:00"+winterOffset),"autumn","winter"],
  ]) {
    // Mount just before each boundary. The transition itself must happen on the live page.
    if (at !== march) {
      await page.clock.setSystemTime(at-second);
      await page.reload();
    }
    await trees.nth(2).waitFor();
    const previous = await labels(), requests = wall.requests;
    assert.match(previous[0], /4\s*分钟/);
    assert.match(previous[1], /异常/);
    assert.match(previous[2], /1\s*小时/);
    await page.clock.runFor(999);
    await expectSeason(page,before);
    const background = await landscapeSample(page);
    const earlyTrees = () => trees.locator("canvas").evaluateAll(items =>
      [items[0],items[2]].map(c => c.toDataURL()));
    const [sprout,sapling] = await earlyTrees();
    assert.ok(sprout !== sapling);
    await page.clock.runFor(1);
    await expectSeason(page,after);
    const [nextSprout,nextSapling] = await earlyTrees();
    assert.ok(sprout !== nextSprout && sapling !== nextSapling);
    assert.notEqual(await landscapeSample(page),background,before+" → "+after+" backdrop");
    assert.deepEqual(await labels(),previous);
    assert.equal(wall.requests,requests);
  }
});

test("a visitor west of Shanghai sees winter at Shanghai's spring boundary and resyncs when leaving cards", options, async t => {
  const {page} = await openWall(t,[node("Tokyo")],390,{timezoneId:"America/Los_Angeles",time:marchInShanghai});
  await page.locator(".tree").waitFor();
  await expectSeason(page,"winter");
  await page.click("#card-mode");
  // Simulate a sleeping device. No scheduled callbacks run during setSystemTime.
  await page.clock.setSystemTime(Date.parse("2028-06-01T00:00:00-07:00"));
  await page.click("#forest-mode");
  await expectSeason(page,"summer");
});

test("forest is the default, updates a growing tree and safely reuses the public card view", options, async t => {
  const literal = '香港 <em data-marker="node">1 & 2</em>';
  const servers = [
    node("Tokyo", {stable_seconds:3540}),
    node(literal, {growing:false,alert:true,health_score:62,os:'"><em data-marker="os">Linux</em>'}),
    node("London", {online:false,alert:true,growing:false,health_score:null,latest:null}),
  ];
  const {page, refresh} = await openWall(t, servers);
  const trees = page.locator("#trees button"), dialog = page.locator("#tree-dialog");
  await trees.first().waitFor();
  assert.equal(await page.getAttribute("#forest-mode","aria-pressed"), "true");
  assert.equal(await page.isHidden("#wall-grid"), true);
  assert.deepEqual(await trees.locator("b").allTextContents(), servers.map(s => s.name));
  assert.deepEqual(await page.locator("#counts b").allTextContents(), ["3","2","1","1"]);
  assert.equal(await trees.locator("canvas").count(), servers.length);
  assert.equal(await page.locator("[data-marker]").count(), 0);

  await trees.first().click();
  assert.equal(await dialog.locator("h3").textContent(), "Tokyo");
  const stage = dialog.locator(".growth strong");
  const before = await stage.textContent();
  await refresh([node("Tokyo", {stable_seconds:3600,health_score:88}), ...servers.slice(1)]);
  await dialog.locator(".score-ring").filter({hasText:"88"}).waitFor();
  assert.notEqual(await stage.textContent(), before);
  assert.match(await dialog.locator(".growth").innerText(), /1\s*小时/);
  await page.keyboard.press("Escape");
  await dialog.waitFor({state:"hidden"});
  await trees.nth(1).click();
  assert.equal(await dialog.locator("h3").textContent(), literal);
  assert.equal(await dialog.locator("[data-marker]").count(), 0);
  await dialog.locator("button.close").click();
  await page.click("#grow-info");
  const guide = page.locator("#about");
  await guide.waitFor();
  assert.match(await guide.innerText(), /80/);
  assert.ok(await guide.locator("#stages canvas").count() >= 4);
  await guide.locator("button.close").click();
  await page.click("#card-mode");
  assert.equal(await page.isHidden("#forest"), true);
  assert.deepEqual(await page.locator("#wall-grid h3").allTextContents(), servers.map(s => s.name));
  assert.equal(await page.locator("[data-marker]").count(), 0);
  await page.click("#forest-mode");
  assert.equal(await trees.count(), servers.length);
  assert.equal(await page.isVisible("#forest"), true);
});

test("empty and unavailable walls retry automatically, revocation clears all previous public data", options, async t => {
  const {page, refresh} = await openWall(t, []);
  const message = page.locator("#wall-message"), tree = page.locator("#trees button");
  await message.filter({hasText:/暂无|还没有/}).waitFor();
  assert.equal(await tree.count(), 0);
  await refresh(503);
  await message.filter({hasText:/重试|暂时|稍后/}).waitFor();
  await refresh([node("Private after close")], true);
  await tree.click();
  await page.locator("#tree-dialog[open]").waitFor();
  await refresh(404);
  await message.filter({hasText:/未开启|关闭/}).waitFor();
  for (const target of ["#forest","#tree-dialog","#wall-grid","#counts"])
    assert.equal(await page.isHidden(target), true, target);
  assert.doesNotMatch(await page.textContent("body"), /Private after close|192\.0\.x\.x/);
  await refresh([node("Back online")]);
  await tree.waitFor();
  await page.click("#card-mode");
  await page.locator("#wall-grid h3").filter({hasText:"Back online"}).waitFor();
  await refresh(404, true);
  await message.filter({hasText:/未开启|关闭/}).waitFor();
  assert.equal(await page.locator("#wall-grid article").count(), 0);
  assert.doesNotMatch(await page.textContent("body"), /Back online/);
});

test("narrow forests page through every node and clamp the page when the fleet shrinks", options, async t => {
  const servers = Array.from({length:19}, (_, i) => node("节点 "+(i+1)));
  const {page, refresh} = await openWall(t, servers, 320);
  const next = page.locator("#next"), previous = page.locator("#previous");
  const trees = page.locator("#trees button");
  await next.waitFor();
  assert.equal(await previous.isDisabled(), true);
  const shown = [];
  for (let i=0; i<servers.length; i++) {
    const names = await trees.locator("b").allTextContents();
    assert.ok(names.length > 0);
    shown.push(...names);
    if (await next.isDisabled()) break;
    await next.click();
  }
  assert.deepEqual(shown, servers.map(s => s.name));
  await trees.last().click();
  assert.equal(await page.locator("#tree-dialog h3").textContent(), servers.at(-1).name);
  await page.keyboard.press("Escape");
  await previous.click();
  assert.equal(await next.isEnabled(), true);
  await refresh([servers[0]]);
  await page.locator("#plots").waitFor({state:"hidden"});
  assert.deepEqual(await trees.locator("b").allTextContents(), [servers[0].name]);
});

test("same-name servers keep distinct trees and a removal dismisses the old detail", options, async t => {
  const fleet = [node("节点",{stable_seconds:3}), node("节点",{stable_seconds:30*86400})];
  const {page,refresh}=await openWall(t,fleet,390);
  const trees=page.locator("#trees button");
  await trees.first().click();
  await page.locator("#tree-dialog[open]").waitFor();
  assert.equal(await trees.count(),2);
  await refresh([fleet[1]]);
  await page.locator("#tree-dialog").waitFor({state:"hidden"});
  assert.equal(await trees.count(),1);
  await trees.first().click();
  assert.match(await page.locator("#tree-dialog .growth").innerText(),/30\s*天/);
});

test("mature tree labels stay clickable in compact, portrait and desktop clearings", options, async t => {
  const fleet=Array.from({length:24},(_,i)=>node("很长的服务器名称 / node "+i,{stable_seconds:30*86400}));
  const {page}=await openWall(t,fleet);
  await page.locator(".tree").first().waitFor();
  for(const [width,height] of [[320,644],[390,844],[756,685],[1280,720],[1440,900],[1920,1080]]) {
    await page.setViewportSize({width,height});
    const visible=await page.evaluate(async()=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      return [...document.querySelectorAll(".tree-tag")].every(tag=>{
        const rect=tag.getBoundingClientRect();
        const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
        return rect.left>=0 && rect.right<=innerWidth && rect.bottom<=innerHeight && tag.contains(hit);
      });
    });
    assert.ok(visible,width+" × "+height);
  }
});
