// Run with node --test tests/legacy-downloads.mjs. No binaries or network needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { legacyDownload } from "../src/legacy-downloads.js";
import { catalog } from "../src/plugins.js";
import lock from "../src/release-lock.json" with { type:"json" };

const prefix = "https://github.com/milo-dev-tools/featherprobe/releases/download/";
const agent = "/agent/nodepulse-agent-x86_64";
const path = agent + ".sha256";
const checksum = Buffer.from(lock.files[agent].sha256 + "  " + lock.files[agent].name + "\n");
const request = (target = path, method = "GET") => new Request("https://panel.invalid" + target + "?token=private", {
  method, headers:{ Authorization:"Bearer private", Cookie:"id=private", Range:"bytes=0-9", "X-Node":"private" },
});
const moved = url => new Response(null, { status:302, headers:{ Location:url } });
const cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/123?sig=abc";

test("exactly the reviewed Linux releases have legacy routes with pinned tags", async t => {
  const expected = {};
  for (const arch of ["aarch64","x86_64"]) {
    for (const ext of ["",".sha256"])
      expected["/agent/nodepulse-agent-" + arch + ext] = "nodepulse-agent-v" + lock.agent.version;
  }
  for (const plugin of (await catalog().json()).plugins) {
    const {id,version,artifacts} = plugin;
    const tag = id + "-v" + version;
    let base = "/plugins/" + id.slice("nodepulse-".length) + "/";
    if (id !== "nodepulse-media") {
      base += version + "/";
      expected[base + "plugin.json"] = expected[base + "plugin.json.sig"] = tag;
      assert.equal(lock.files[base + "plugin.json"].sha256, plugin.descriptor_sha256);
    }
    for (const arch of ["linux-aarch64","linux-x86_64"]) {
      const key = base + id + "-" + arch;
      expected[key] = tag;
      assert.equal(lock.files[key].bytes, artifacts[arch].bytes);
      assert.equal(lock.files[key].sha256, artifacts[arch].sha256);
    }
  }
  // Keep immutable versioned URLs for previously reviewed installations.
  for (const [slug,version] of [
    ["security","0.1.0"],["benchmark","0.1.0"],["benchmark","0.2.0"],
    ["ipquality","0.1.0"],["load","0.2.0"],
  ]) {
    const base = "/plugins/"+slug+"/"+version+"/";
    const descriptor = name => readFileSync(new URL("../public"+base+name,import.meta.url));
    for (const name of ["plugin.json","plugin.json.sig"]) {
      expected[base+name] = "nodepulse-"+slug+"-v"+version;
      assert.equal(lock.files[base+name].sha256, createHash("sha256").update(descriptor(name)).digest("hex"));
    }
    const historical = JSON.parse(descriptor("plugin.json")).manifest;
    assert.equal(historical.id,"nodepulse-"+slug);
    assert.equal(historical.version,version);
    for (const arch of ["linux-aarch64","linux-x86_64"]) {
      const key = base + historical.id + "-" + arch;
      expected[key] = historical.id + "-v" + historical.version;
      assert.equal(lock.files[key].sha256,historical.artifacts[arch].sha256);
      assert.equal(lock.files[key].bytes,historical.artifacts[arch].bytes);
    }
  }
  assert.deepEqual(Object.keys(lock.files).sort(), Object.keys(expected).sort());
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response(null, {status:404}));
  for (const [target,tag] of Object.entries(expected)) {
    const response = await legacyDownload(request(target), target);
    assert.equal(response.status, 502);
    assert.equal(upstream.mock.calls.at(-1).arguments[0], prefix + tag + "/" + target.split("/").at(-1));
  }
  assert.equal(upstream.mock.callCount(), Object.keys(expected).length);
});

test("unknown paths are ignored and unsupported methods cannot start downloads", async t => {
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response(checksum));
  for (const target of ["/plugins/media/icon.svg","/plugins/load/99.0.0/plugin.json",
    "/plugins/media/nodepulse-media-linux-arm","/agent/nodepulse-agent-x86_64.bak","/api/plugins","__proto__"]) {
    assert.equal(await legacyDownload(request(), target), null);
  }
  for (const method of ["POST","PUT","PATCH","DELETE","OPTIONS"]) {
    const response = await legacyDownload(request(path,method), path);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET, HEAD");
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test("direct GET and one-hop HEAD validate exact bytes without leaking client or CDN data", async t => {
  const urls = [null,cdn,cdn.replace("release-assets.", "objects.")];
  for (const url of urls) {
    const upstream = t.mock.method(globalThis, "fetch", async target =>
      url && target.startsWith(prefix) ? moved(url) :
      new Response(checksum, { headers:{ "Set-Cookie":"upstream=secret", "Content-Length":String(checksum.length) } }));
    const response = await legacyDownload(request(path,url ? "HEAD" : "GET"), path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("content-type"), "text/plain");
    assert.equal(response.headers.get("content-length"), String(checksum.length));
    assert.equal(await response.text(), url ? "" : checksum.toString());
    const calls = upstream.mock.calls.map(c => c.arguments);
    assert.equal(calls.length, url ? 2 : 1);
    if (url) assert.equal(calls[1][0], url);
    for (const [target,init] of calls) {
      assert(!target.includes("private"));
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "manual");
      assert.deepEqual([...new Headers(init.headers).keys()], ["accept-encoding","user-agent"]);
      assert(init.signal instanceof AbortSignal);
      assert.equal(init.signal, calls[0][1].signal);
    }
    upstream.mock.restore();
  }
});

test("reject dangerous redirects, duplicate Location values and a second hop", async t => {
  const bad = [
    "https://github.com/milo-dev-tools/nodepulse/releases/download/"+lock.files[path].tag+"/"+lock.files[path].name,
    "http://release-assets.githubusercontent.com/file", "/relative", "//objects.githubusercontent.com/file",
    "https://example.invalid/file", "https://objects.githubusercontent.com.example.invalid/file",
    "https://objects.githubusercontent.com@host.invalid/file", "https://user:pw@objects.githubusercontent.com/file",
    "https://objects.githubusercontent.com:444/file", "https://objects.githubusercontent.com\\@host.invalid/file",
    cdn + "#fragment", cdn + ",https://example.invalid",
  ];
  for (const location of [...bad,cdn]) {
    const upstream = t.mock.method(globalThis, "fetch", async () => moved(location));
    const response = await legacyDownload(request(), path);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.body, null);
    assert.equal(upstream.mock.callCount(), location === cdn ? 2 : 1);
    upstream.mock.restore();
  }
});

test("reject corrupt, short, oversized, partial and missing downloads before GET or HEAD succeeds", async t => {
  const corrupt = Buffer.from(checksum);
  corrupt[0] ^= 1;
  for (const mode of ["GET","HEAD"]) {
    let cancelled = false;
    for (const reply of [
      () => new Response(corrupt),
      () => new Response(checksum.subarray(1)),
      () => new Response(checksum, {headers:{"Content-Length":"999999999"}}),
      () => new Response(checksum, {status:206}),
      () => new Response(null),
      () => new Response(new ReadableStream({
        start(c) { c.enqueue(checksum); c.enqueue(Uint8Array.of(1)); },
        cancel() { cancelled = true; },
      })),
      () => { throw Error("private upstream failure"); },
    ]) {
      const upstream = t.mock.method(globalThis, "fetch", reply);
      const response = await legacyDownload(request(path,mode), path);
      assert.equal(response.status, 502);
      assert.equal(response.body, null);
      assert.equal(upstream.mock.callCount(), 1);
      upstream.mock.restore();
    }
    assert(cancelled);
  }
});

test("metadata and binaries have bounded timeouts, with no retry on timeout", async t => {
  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
  const upstream = t.mock.method(globalThis, "fetch", async (_,init) => {
    init.signal.throwIfAborted();
    return new Response(checksum);
  });
  for (const target of [path,agent]) assert.equal((await legacyDownload(request(target),target)).status, 502);
  assert.deepEqual(timeout.mock.calls.map(c => c.arguments[0]), [7000,25000]);
  assert.equal(upstream.mock.callCount(), 2);
});
