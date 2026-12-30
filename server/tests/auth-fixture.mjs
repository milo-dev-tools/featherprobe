// Test authentication against a fresh local Hub. No production credentials,
// existing Wrangler persistence, or outbound network access are required.
import { createHmac, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function local(origin) {
  const url = new URL(origin);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.origin !== origin || !url.port) throw Error("Expected a loopback HTTP origin with an explicit port");
  return origin;
}

export async function startLocalWorker({ password, vars = {}, allowedOrigins = [], mockJson = {}, mockFiles = {}, archive = false, httpsPanel = false,
  testPluginPublicKey, omitBundledPlugin, testMedia, projectFixture = null }) {
  allowedOrigins.forEach(local);
  if (projectFixture !== null) local(projectFixture);
  if (testPluginPublicKey !== undefined && !/^[a-f0-9]{64}$/.test(testPluginPublicKey))
    throw Error("Expected hex test public key");
  const tmp = mkdtempSync(join(tmpdir(), "featherprobe-e2e-"));
  const cwd = process.cwd();
  let worker;
  const close = async () => {
    try { await worker?.stop(); }
    finally {
      process.chdir(cwd);
      rmSync(tmp, { recursive: true, force: true });
    }
  };
  try {
    process.chdir(tmp);
    Object.assign(process.env, { HOME: tmp, WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false" });
    // On macOS, delayed filesystem events from the snapshot copy can cause an
    // unsolicited Wrangler reload and drop long-running fixture WebSockets.
    if (process.platform === "darwin") process.env.CHOKIDAR_USEPOLLING ??= "true";
    const { unstable_dev } = await import("wrangler");
    copyFileSync(join(root, "wrangler.toml"), "wrangler.toml");
    if (archive) appendFileSync("wrangler.toml", `
[[r2_buckets]]
binding = "AUDIT_ARCHIVE"
bucket_name = "audit-local-fixture"
`);
    cpSync(join(root, "public"), "public", { recursive: true });
    // Snapshot the source and plugin catalog. Local edits must not reset
    // test WebSockets through Wrangler hot reload during TOTP waits.
    cpSync(join(root, "src"), "server/src", { recursive: true });
    cpSync("public/renewal-calendar.js", "server/public/renewal-calendar.js");
    cpSync("public/health.js", "server/public/health.js");
    for (const previous of ["benchmark/0.1.0","benchmark/0.2.0","load/0.2.0","ipquality/0.1.0","regionspeed/0.1.0"]) {
      const path = join("public/plugins", previous, "plugin.json");
      cpSync(join(root, path), join("server", path));
    }
    for (const oldMedia of ["plugins/media/previous/manifest.json","plugins/media/previous/0.2.0/manifest.json"])
      cpSync(join(root, "..", oldMedia), oldMedia);
    // Exercise dynamic enrollment without colliding with a production
    // descriptor of the same ID/version. Only adjust this temporary copy.
    if (testPluginPublicKey && omitBundledPlugin) {
      const file = "server/src/generic-catalog.json";
      const releases = JSON.parse(readFileSync(file,"utf8"));
      writeFileSync(file,JSON.stringify(releases.filter(p=>p.manifest.id!==omitBundledPlugin)));
    }
    for (const name of readdirSync(join(root, "../plugins"))) {
      const manifest = join(root, "../plugins", name, "manifest.json");
      if (existsSync(manifest)) cpSync(manifest, join("plugins", name, "manifest.json"));
    }
    // The dedicated Media adapter is always bundled. Substitute only the
    // temporary test release and its ephemeral key inside this isolated copy.
    if (testMedia) writeFileSync("plugins/media/manifest.json",JSON.stringify(testMedia.manifest));
    mkdirSync("src");
    // Wrangler imports .bin data as ArrayBuffers in this disposable Worker.
    // Only the exact URLs below can return a file. No real network fallback.
    const files = Object.entries(mockFiles);
    files.forEach(([,path], i) => copyFileSync(path, "src/fixture-" + i + ".bin"));
    const config = { ...vars, ADMIN_PASSWORD: password, SESSION_SECRET: randomUUID() };
    writeFileSync(".dev.vars", Object.entries(config).map(([k,v]) => k + "='" + v + "'").join("\n"));
    writeFileSync("src/index.js", `
      ${httpsPanel ? `
      // Simulate TLS termination only at this disposable loopback boundary.
      import edge from "../server/src/index.js";
      export { Hub } from "../server/src/index.js";
      export default {fetch(req,env) {
        const url=new URL(req.url);
        url.protocol="https:";url.hostname="127.0.0.1";url.port="9443";
        return edge.fetch(new Request(url,req),env);
      }};` : 'export { default, Hub } from "../server/src/index.js";'}
      // Isolated test issuer, only in this temporary local Worker entry.
      ${testPluginPublicKey ? 'import {KEYS} from "../server/src/plugin-release.js"; KEYS.generic = '+JSON.stringify(testPluginPublicKey)+';' : ''}
      ${testMedia ? 'import {KEYS as mediaKeys} from "../server/src/plugin-release.js"; mediaKeys.media = '+JSON.stringify(testMedia.key)+';' : ''}
      ${files.map((_,i) => 'import file' + i + ' from "./fixture-' + i + '.bin";').join("\n")}
      const localFetch = globalThis.fetch.bind(globalThis);
      const mockJson = ${JSON.stringify(mockJson)};
      const mockFiles = {${files.map(([url],i) => JSON.stringify(url) + ":file" + i).join(",")}};
      // Redirect only the known official GET requests to the loopback fixture.
      const projectFixture = ${JSON.stringify(projectFixture)};
      globalThis.fetch = (input, init) => {
        // Let workerd validate the real request init (including redirect
        // policy) before returning an in-process response. Never send it.
        if (Object.hasOwn(mockJson, input.url || input)) {
          const req = new Request(input, init);
          return Promise.resolve(Response.json(mockJson[req.url]));
        }
        if (Object.hasOwn(mockFiles, input.url || input)) {
          const req = new Request(input, init);
          if (req.method !== "GET" || req.redirect !== "manual") throw Error("Unexpected release request");
          return Promise.resolve(new Response(mockFiles[req.url].slice(0)));
        }
        const url = new URL(input.url || input);
        if (projectFixture && url.origin === "https://console.featherprobe.com" &&
            !url.search && !url.hash && (url.pathname === "/api/feed" || url.pathname === "/api/plugins" ||
            url.pathname.startsWith("/api/ad-images/") || url.pathname.startsWith("/api/plugin-icons/"))) {
          const req = new Request(input, init);
          if (req.method !== "GET") throw Error("Unexpected project request");
          return localFetch(projectFixture + url.pathname, {
            method:"GET", headers:req.headers, signal:req.signal, redirect:"manual",
          });
        }
        if (!${JSON.stringify(allowedOrigins)}.includes(url.origin))
          throw Error("Non-mock fetch blocked");
        return localFetch(input, { ...init, redirect: "manual" });
      };
    `);
    worker = await unstable_dev("src/index.js", {
      local: true, persistTo: tmp, logLevel: "error",
      experimental: { disableDevRegistry: true, disableExperimentalWarning: true, forceLocal: true },
    });
    return { base: local("http://127.0.0.1:" + worker.port), close };
  } catch (e) {
    await close();
    throw e;
  }
}

export async function testTarget(options = {}) {
  // Preserve manual Wrangler testing for explicitly disposable local instances.
  if (process.env.BASE_URL) {
    if (process.env.NP_TEST_ISOLATED !== "1") {
      throw Error("BASE_URL requires NP_TEST_ISOLATED=1 and an empty temporary local Wrangler instance");
    }
    return { base: local(process.env.BASE_URL), password: process.env.ADMIN_PASSWORD || "test-password-change-me",
      close: async () => {} };
  }
  const password = randomUUID();
  return { ...await startLocalWorker({ ...options, password }), password };
}

// Independent RFC 6238 client. Consume distinct counters in the server's ±1
// window, waiting for real time to advance when testing multiple grants.
export function authenticator(secret) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, value = 0, last = 0;
  const bytes = [];
  for (const c of secret) {
    value = (value << 5) | alphabet.indexOf(c);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return async () => {
    const step = 30_000;
    const wait = last * step + 100 - Date.now();
    if (wait > 0) {
      console.log(`  waiting ${Math.ceil(wait / 1000)}s for a fresh TOTP window`);
      await delay(wait);
    }
    // Leave a margin before the oldest valid code expires.
    last = Math.max(last + 1, Math.floor((Date.now() + 1000) / step) - 1);
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(last));
    const sig = createHmac("sha1", Buffer.from(bytes)).update(msg).digest();
    return String((sig.readUInt32BE(sig[19] & 15) & 0x7fffffff) % 1e6).padStart(6, "0");
  };
}
