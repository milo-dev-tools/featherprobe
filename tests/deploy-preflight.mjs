// Offline contract tests for the standalone Deploy to Cloudflare page.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {setImmediate as flush} from "node:timers/promises";
import {Script} from "node:vm";

const read = path => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const html = read("server/public/deploy.html");
const script = new Script(read("server/public/deploy.js"), {filename:"deploy.js"});
const source = "https://raw.githubusercontent.com/milo-dev-tools/featherprobe/main/";
const destination = "https://deploy.workers.cloudflare.com/?url=https://github.com/milo-dev-tools/featherprobe";
const files = ["wrangler.toml", "package.json", ".dev.vars.example"];
const template = Object.fromEntries(files.map(name => [name,read(name)]));
const valid = name => new Response(template[name]);

// Run the actual script with an isolated clock. The only fetch in the context
// is the stub below. Keep assertions outside fetch so script retries cannot
// swallow a test failure.
function openPage(reply = valid) {
  const requests = [], redirects = [], timers = new Map();
  let now = 0, id = 0;
  const nodes = new Map();
  for (const [attrs,key] of html.matchAll(/<[^>]*\bid=["']([^"']+)["'][^>]*>/gi)) {
    nodes.set(key, Object.assign(new EventTarget(), {
      dataset:{}, textContent:"", hidden:/\bhidden\b/.test(attrs), disabled:/\bdisabled\b/.test(attrs),
    }));
  }
  const events = new EventTarget();
  const location = new URL("https://panel.example/deploy?url=https://wrong.example/&ref=other#https://wrong.example/");
  const initialURL = location.href;
  location.replace = href => redirects.push(href);
  const context = {
    document:{getElementById:key => nodes.get(key) ?? null},
    location, AbortController, URL, URLSearchParams, Date:{now:() => now},
    addEventListener:events.addEventListener.bind(events),
    setTimeout(fn,ms) {
      timers.set(++id, {at:now+ms,fn});
      return id;
    },
    clearTimeout:key => timers.delete(key),
    async fetch(input,init) {
      const request = new Request(input,init);
      const name = request.url.slice(source.length);
      requests.push({name,at:now,request});
      return reply(name,request.signal,now);
    },
  };
  context.window = context;
  script.runInNewContext(context, {timeout:1000});
  return {
    redirects, requests, events, retry:nodes.get("retry"),
    times:name => requests.filter(r => r.name === name).map(r => r.at),
    async finish(onTick) {
      await flush();
      for (let n=0;timers.size;n++) {
        assert.ok(n < 400, "preflight timers did not stop");
        const [key,timer] = [...timers].sort((a,b) => a[1].at-b[1].at)[0];
        timers.delete(key);
        now = timer.at;
        timer.fn();
        await flush();
        onTick?.(now);
      }
      for (const {request} of requests) {
        assert.ok(files.some(name => request.url === source + name),request.url);
        assert.equal(request.method,"GET");
        assert.equal(request.credentials,"omit");
        assert.equal(request.referrerPolicy,"no-referrer");
        assert.equal(request.redirect,"error");
        assert.equal(request.cache,"no-cache");
        assert.equal(request.headers.has("authorization"),false);
        assert.equal(request.headers.has("cookie"),false);
      }
      assert.equal(context.location,location);
      assert.equal(location.href,initialURL);
    },
  };
}

test("the static page links directly to Cloudflare without collecting credentials", () => {
  assert.doesNotMatch(html,/<(?:form|input|textarea|select)\b/i);
  assert.match(html,/<meta name="referrer" content="no-referrer">/);
  assert.match(html,/connect-src https:\/\/raw\.githubusercontent\.com[;"]/);
  const links = [...html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)].map(m => m[1]);
  assert.ok(links.includes(destination), "direct link must work without JavaScript");
  assert.match(html,/<script\b[^>]*\bsrc=["'](?:\.\/|\/)?deploy\.js(?:\?[^"']*)?["']/i);
});

test("URL parameters cannot override the three public files or deployment destination", async () => {
  const page = openPage();
  await page.finish();
  assert.deepEqual(page.requests.map(r => r.name).sort(),[...files].sort());
  assert.deepEqual(page.redirects,[destination]);
});

test("only failed requests retry, using bounded delays, and the user can restart", async () => {
  let recovered = false;
  const page = openPage(name => {
    if (!recovered && name === "package.json") return new Response(template[name],{status:503});
    if (!recovered && name === ".dev.vars.example") throw new TypeError("offline");
    return valid(name);
  });
  await page.finish();
  assert.deepEqual(page.redirects,[]);
  assert.deepEqual(page.times("wrangler.toml"),[0]);
  for (const name of files.slice(1)) assert.deepEqual(page.times(name),[0,3000,11000,31000,71000,121000,191000,306000]);
  assert.equal(page.retry.hidden,false);
  assert.equal(page.retry.disabled,false);
  recovered = true;
  page.retry.dispatchEvent(new Event("click"));
  await page.finish();
  assert.deepEqual(page.redirects,[destination]);
});

test("a five-minute cached outage can recover without a second click", async () => {
  const page = openPage((name,signal,time) => name === "package.json" && time < 300000
    ? new Response("",{status:503}) : valid(name));
  await page.finish();
  assert.deepEqual(page.times("wrangler.toml"),[0]);
  assert.equal(page.times("package.json").at(-1),306000);
  assert.deepEqual(page.redirects,[destination]);
});

test("retry now keeps successful files and cancels the scheduled retry", async () => {
  let available = false;
  const page = openPage(name => !available && name === ".dev.vars.example"
    ? new Response("",{status:503}) : valid(name));
  await page.finish(ms => {
    if (ms !== 12000) return;
    assert.equal(page.retry.hidden,false);
    available = true;
    page.retry.dispatchEvent(new Event("click"));
    page.retry.dispatchEvent(new Event("click"));
  });
  assert.deepEqual(page.times(".dev.vars.example"),[0,3000,11000,12000]);
  assert.deepEqual(page.times("package.json"),[0]);
  assert.deepEqual(page.redirects,[destination]);
});

test("a stalled request must time out before a successful retry can redirect", async () => {
  let stalled = true, aborted = false;
  const page = openPage((name,signal) => {
    if (!stalled || name !== "wrangler.toml") return valid(name);
    stalled = false;
    return new Promise((_,reject) => signal.addEventListener("abort",() => {
      aborted = true;
      reject(signal.reason);
    },{once:true}));
  });
  await page.finish();
  assert.ok(aborted);
  assert.deepEqual(page.times("wrangler.toml"),[0,11000]);
  assert.deepEqual(page.redirects,[destination]);
});

test("leaving cancels pending navigation, and restoring from history starts one new check", async () => {
  const page = openPage();
  page.events.dispatchEvent(new Event("pagehide"));
  await page.finish();
  assert.deepEqual(page.redirects,[]);
  page.events.dispatchEvent(Object.assign(new Event("pageshow"),{persisted:true}));
  page.retry.dispatchEvent(new Event("click"));
  await page.finish();
  assert.deepEqual(page.redirects,[destination]);
  for (const name of files) assert.equal(page.times(name).length,2);
});

const pkg = JSON.parse(template["package.json"]);
for (const [reason,name,body,status=200] of [
  ["redirect","package.json",template["package.json"],302],
  ["missing file","wrangler.toml",template["wrangler.toml"],404],
  ["HTML challenge","wrangler.toml","<html>Checking your browser</html>"],
  ["wrong worker","wrangler.toml",template["wrangler.toml"].replace("server/src/index.js","other.js")],
  ["wrong object","wrangler.toml",template["wrangler.toml"].replace('"Hub"','"Other"')],
  ["malformed metadata","package.json","{"],
  ["oversized metadata","package.json",template["package.json"] + " ".repeat(32768)],
  ["unexpected deployment command","package.json",JSON.stringify({...pkg,scripts:{deploy:"other"}})],
  ["unrelated project","package.json",JSON.stringify({...pkg,name:"other"})],
  ["missing bindings","package.json",JSON.stringify({...pkg,cloudflare:{}})],
  ["no session secret",".dev.vars.example","SETUP_TOKEN=\n"],
  ["no install code",".dev.vars.example","SESSION_SECRET=\n"],
  ["populated template",".dev.vars.example","SESSION_SECRET=example\nSETUP_TOKEN=\n"],
]) {
  test("never auto-deploy on " + reason,async () => {
    const page = openPage(file => file === name ? new Response(body,{status}) : valid(file));
    await page.finish();
    assert.deepEqual(page.redirects,[]);
    assert.deepEqual(page.times(name),[0]);
  });
}
