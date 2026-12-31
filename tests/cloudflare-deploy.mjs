// Exercise the same root config as Workers Builds without reading local secrets
// or connecting to a deployed Worker.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {appendFileSync, copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {test} from "node:test";
import "./deploy-preflight.mjs";

test("Cloudflare template asks only for the two setup secrets and ships no values", () => {
  const bindings = JSON.parse(readFileSync("package.json","utf8")).cloudflare.bindings;
  const prompts = readFileSync(".dev.vars.example","utf8").split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  assert.deepEqual(prompts.sort(), ["SESSION_SECRET=", "SETUP_TOKEN="]);
  for (const name of ["SESSION_SECRET", "SETUP_TOKEN"]) assert.ok(bindings[name]?.description);
});

test("the root template uses the same Hub and migration history as manual deployment", async () => {
  const {unstable_readConfig} = await import("wrangler");
  const root = unstable_readConfig({config:"wrangler.toml"});
  const manual = unstable_readConfig({config:"server/wrangler.toml"});
  assert.equal(root.main,manual.main);
  assert.deepEqual(root.durable_objects,manual.durable_objects);
  assert.deepEqual(root.migrations,manual.migrations);
  assert.equal(root.assets.binding,manual.assets.binding);
  assert.deepEqual(root.assets.run_worker_first,manual.assets.run_worker_first);
  assert.equal(root.keep_vars,true);
});

test("Git deployment serves the panel, permits one setup and preserves ownership on redeploy", async () => {
  const root = process.cwd();
  const tmp = mkdtempSync(join(tmpdir(),"featherprobe-builds-"));
  const secret = () => randomBytes(32).toString("hex");
  const session = secret(), token = secret(), password = secret();
  let worker, origin;
  async function boot(vars, state="state") {
    await worker?.stop();
    writeFileSync(".dev.vars",vars,{mode:0o600});
    const {unstable_dev} = await import("wrangler");
    worker = await unstable_dev("server/src/index.js", {
      config:"wrangler.toml", local:true, ip:"127.0.0.1", logLevel:"error", persistTo:join(tmp,state),
      experimental:{forceLocal:true,disableDevRegistry:true,disableExperimentalWarning:true},
    });
    origin = "http://127.0.0.1:" + worker.port;
  }
  const post = (path,body) => fetch(origin+path,{method:"POST",redirect:"error",
    headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)});
  async function checkSync(sessionResponse) {
    assert.equal(sessionResponse.status,200);
    const cookie = sessionResponse.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
    const get = async path => (await fetch(origin+path,{headers:{cookie}})).json();
    const [feed,catalog] = await Promise.all([get("/api/project"),get("/api/plugins")]);
    assert.equal(feed.registration,"off");
    assert.equal(feed.status,"ok");
    assert.deepEqual(feed.entries.map(entry=>entry.title),["部署测试公告"]);
    assert.equal(catalog.project.status,"ok");
    assert.equal(catalog.project.entries.length,4);
  }
  async function checkStatus(flags, setup) {
    for (const [path,expected] of [
      ["/api/me",{logged_in:false,telegram_enabled:false,...flags}],
      ["/api/setup",setup],
    ]) {
      const response = await fetch(origin+path,{redirect:"error"});
      assert.equal(response.status,200);
      assert.equal(response.headers.get("cache-control"),"no-store");
      assert.deepEqual(await response.json(),expected);
    }
  }
  try {
    copyFileSync("wrangler.toml",join(tmp,"wrangler.toml"));
    for (const path of ["server/wrangler.toml","server/src","server/public","plugins/media"])
      cpSync(path, join(tmp,path), {recursive:true,filter:path=>!["dist","target"].includes(basename(path))});
    // Simulate the two public endpoints in this temporary copy only. No
    // network fallback and no deployment variable to locate the fixtures.
    const signedCatalog = JSON.parse(readFileSync("docs/project-plugins.example.json","utf8"));
    appendFileSync(join(tmp,"server/src/index.js"),`
      globalThis.fetch = async (url,init) => {
        const req = new Request(url,init);
        if (req.method !== "GET" || req.headers.has("cookie") || req.headers.has("authorization"))
          throw Error("Unexpected outbound request");
        if (req.url === "https://console.featherprobe.com/api/feed")
          return Response.json({entries:[{kind:"notice",title:"部署测试公告",text:"",link:"",start:null,end:null,revision:crypto.randomUUID()}]});
        if (req.url === "https://console.featherprobe.com/api/plugins") {
          const catalog = ${JSON.stringify(signedCatalog)};
          return Response.json(catalog,{headers:{etag:JSON.stringify(catalog.revision)}});
        }
        throw Error("Unexpected destination");
      };
    `);
    process.chdir(tmp);
    const sessionVar = "SESSION_SECRET="+session+"\n", tokenVar = "SETUP_TOKEN="+token+"\n";
    const claim = {token,password,license_version:"1.0"};
    // Do not disclose which runtime secret is missing or invalid. None of these
    // states should let a visitor claim the Hub, even with a complete request.
    for (const vars of ["",sessionVar,tokenVar,"SESSION_SECRET=short\n"+tokenVar,
      sessionVar+"SETUP_TOKEN=short\n",sessionVar+"SETUP_TOKEN="+session+"\n"]) {
      await boot(vars);
      await checkStatus({setup_blocked:true},{required:false,setup_blocked:true});
      if (!vars) {
        for (const [path, type, content] of [
          ["/deploy", "text/html", 'id="wrangler"'],
          ["/deploy.js", "javascript", "raw.githubusercontent.com"],
          ["/deploy.css", "text/css", ".flight"],
        ]) {
          const asset = await fetch(origin + path, {redirect:"error"});
          assert.equal(asset.status, 200, path);
          assert.ok(asset.headers.get("content-type").includes(type), path);
          assert.ok((await asset.text()).includes(content), path);
        }
      }
      assert.equal((await post("/api/setup",claim)).status,409);
    }

    await boot(sessionVar+tokenVar);
    await checkStatus({setup_required:true},{required:true});
    for (const path of ["/","/app.js","/setup.js","/install-stats.js","/LICENSE.txt","/style.css"]) {
      const response = await fetch(origin+path);
      assert.equal(response.status,200,path);
      assert.ok((await response.text()).length>0,path);
    }
    const share = await fetch(origin+"/share");
    assert.equal(share.status,200);
    assert.equal(share.headers.get("cache-control"),"no-store");
    assert.equal(share.headers.get("referrer-policy"),"no-referrer");
    assert.match(share.headers.get("x-robots-tag"),/noindex/);
    // An unclaimed deployment must not serve the wall or redirect to a public asset.
    for (const path of ["/wall","/wall/","/wall.html","/api/public/wall"]) {
      const response = await fetch(origin+path,{redirect:"error"});
      assert.equal(response.status,404,path);
      assert.equal(response.headers.get("cache-control"),"no-store",path);
      assert.match(response.headers.get("x-robots-tag"),/noindex/,path);
      assert.doesNotMatch(await response.text(), /wall\.js|servers/,path);
    }
    assert.equal((await fetch(origin+"/plugins/load/0.2.0/plugin.json")).status,404);
    assert.equal((await fetch(origin+"/api/servers")).status,401);
    assert.equal((await post("/api/setup",{token:secret(),password})).status,403);
    assert.equal((await post("/api/setup",{token,password})).status,400);
    await checkSync(await post("/api/setup",{...claim,installation_stats:false}));
    assert.equal((await post("/api/setup",{token,password})).status,409);

    await boot(sessionVar+"PROJECT_URL=https://obsolete.example.org\n");
    await checkStatus({},{required:false});
    await checkSync(await post("/api/login",{password}));

    // An older externally managed Hub stays closed after the password binding
    // is removed, whether or not the two first-install secrets are present.
    for (const vars of ["ADMIN_PASSWORD="+password+"\n","",sessionVar+tokenVar]) {
      await boot(vars,"legacy");
      await checkStatus({},{required:false});
      assert.equal((await post("/api/setup",claim)).status,409);
    }
  } finally {
    await worker?.stop();
    process.chdir(root);
    rmSync(tmp,{recursive:true,force:true});
  }
});
