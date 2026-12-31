import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { startLocalWorker } from "./auth-fixture.mjs";

test("the wall is opt-in, gates every page alias and never serves cached data after revocation", async t => {
  const password = randomUUID();
  const { base, close } = await startLocalWorker({ password });
  t.after(close);
  const settings = "/api/settings/wall", feed = "/api/public/wall";
  const pages = ["/wall", "/wall/", "/wall.html", "/wall?view=cards"];
  const request = (path, opt = {}) => fetch(base + path, {
    redirect:"error", signal:AbortSignal.timeout(8000), ...opt,
  });
  const login = await request("/api/login", {
    method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({password}),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const admin = { cookie, origin:base, "content-type":"application/json" };
  const put = (data, headers = admin) => request(settings, {
    method:"PUT", headers, body:typeof data === "string" ? data : JSON.stringify(data),
  });
  const state = async () => (await request(settings, { headers:admin })).json();
  const create = async name => {
    const response = await request("/api/servers", {
      method:"POST", headers:admin, body:JSON.stringify({name}),
    });
    assert.equal(response.status, 201);
    return response.json();
  };
  const checkGate = async enabled => {
    for (const path of [...pages, feed]) {
      for (const method of ["GET","HEAD"]) {
        const res = await request(path, {method});
        assert.equal(res.status, enabled ? 200 : 404, method + " " + path);
        assert.equal(res.headers.get("cache-control"), "no-store", path);
        assert.match(res.headers.get("x-robots-tag"), /noindex/);
        const body = await res.text();
        if (method === "HEAD") assert.equal(body, "");
        else if (enabled && path !== feed) {
          assert.match(body, /wall\.js/);
          assert.equal(res.headers.get("referrer-policy"), "no-referrer", path);
          assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
        } else if (!enabled) assert.doesNotMatch(body, /wall\.js|servers|public-node/);
      }
    }
  };

  assert.equal((await request(settings)).status, 401);
  assert.equal((await put({enabled:true}, {"content-type":"application/json"})).status, 401);
  assert.equal((await put({enabled:true}, {...admin,origin:"https://other.invalid"})).status, 403);
  for (const bad of [{}, null, {enabled:1}, {enabled:"false"}, {enabled:true, unknown:"value"},
    '{"enabled":false,"enabled":true}']) {
    assert.equal((await put(bad)).status, 400);
  }
  const first = await create("public-node-one");
  assert.deepEqual(await state(), {enabled:false});
  await checkGate(false);
  assert.equal((await request(feed, {headers:admin})).status, 404);
  assert.equal((await request("/?view=wall", {headers:admin})).status, 200);

  assert.deepEqual(await (await put({enabled:true})).json(), {enabled:true});
  assert.deepEqual(await state(), {enabled:true});
  await checkGate(true);
  const snapshot = await (await request(feed)).json();
  assert.equal(snapshot.summary.total, 1);
  const node = snapshot.servers[0];
  assert.equal(node.name, first.name);
  assert.equal(node.stable_seconds, 0);
  assert.equal(node.growing, false);
  assert.equal(JSON.stringify(snapshot).includes(first.id), false);
  assert.equal(JSON.stringify(snapshot).includes(first.token), false);
  assert.doesNotMatch(JSON.stringify(snapshot), /server_id|renewal|health_history|terminal_enabled|token_hash|net_interfaces/);

  // Mutations must invalidate the ten-second Hub cache immediately.
  const second = await create("public-node-two");
  assert.deepEqual((await (await request(feed)).json()).servers.map(s => s.name), [first.name,second.name]);
  assert.equal((await request("/api/servers/" + first.id, {
    method:"PATCH", headers:admin, body:JSON.stringify({name:"renamed"}),
  })).status, 200);
  assert.equal((await (await request(feed)).json()).servers[0].name, "renamed");
  assert.equal((await request("/api/servers/" + second.id, {method:"DELETE",headers:admin})).status, 200);
  assert.equal((await (await request(feed)).json()).summary.total, 1);
  assert.deepEqual(await (await put({enabled:false})).json(), {enabled:false});
  await checkGate(false);
  assert.deepEqual(await state(), {enabled:false});
  assert.equal((await request("/api/servers", {headers:admin})).status, 200);
  const audit = await (await request("/api/audit?category=operation&action=wall.update&status=success",
    {headers:admin})).json();
  assert.deepEqual(audit.events.map(e => e.detail), [{from:true,to:false}, {from:false,to:true}]);
});
