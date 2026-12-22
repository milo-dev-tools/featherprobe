// Older Agents and installers require an exact 200 from their panel. Only
// paths pinned at build time are eligible. Never expose GitHub's signed URL.
import lock from "./release-lock.json" with { type:"json" };
import { REPO } from "./plugin-release.js";

const releases = "https://github.com/" + REPO + "/releases/download/";
const cdn = /^https:\/\/(?:release-assets|objects)\.githubusercontent\.com\/[^\s\\#,]+$/;
const redirect = new Set([301,302,303,307,308]);

async function download(file) {
  const {tag,name,bytes,sha256} = file;
  const max = name === "plugin.json" ? 32768 : name === "plugin.json.sig" ? 129 :
    name.endsWith(".sha256") ? 512 : 4 * 1024 * 1024;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > max ||
      !/^nodepulse-[a-z][a-z0-9-]*-v\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(tag) ||
      !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(name) || !/^[a-f0-9]{64}$/.test(sha256))
    throw Error("Invalid release lock");

  // Build fresh requests. No panel request parameters, cookies, credentials,
  // Range headers or other client headers may travel upstream.
  const signal = AbortSignal.timeout(max <= 32768 ? 7000 : 25000);
  const get = url => fetch(url, {
    method:"GET", redirect:"manual", signal,
    headers:{"Accept-Encoding":"identity","User-Agent":"FeatherProbe-Release-Bridge"},
  });
  let response = await get(releases + tag + "/" + name);
  if (redirect.has(response.status)) {
    const target = response.headers.get("location");
    await response.body?.cancel();
    if (!target || !cdn.test(target)) throw Error("Unexpected release redirect");
    response = await get(target);
  }

  const size = response.headers.get("content-length");
  if (response.status !== 200 || !response.body || (size !== null && size !== String(bytes))) {
    await response.body?.cancel();
    throw Error("Unexpected release response");
  }

  // A chunked or misleading response must never allocate an unbounded buffer
  // or deliver unverified bytes, including when the caller sends HEAD.
  const data = new Uint8Array(bytes);
  const reader = response.body.getReader();
  let offset = 0;
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    if (offset + value.byteLength > bytes) {
      await reader.cancel();
      throw Error("Oversized release");
    }
    data.set(value,offset);
    offset += value.byteLength;
  }
  if (offset !== bytes) throw Error("Truncated release");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",data));
  if (Array.from(digest,b => b.toString(16).padStart(2,"0")).join("") !== sha256)
    throw Error("Release digest mismatch");
  return data;
}

export async function legacyDownload(request, path) {
  if (!Object.hasOwn(lock.files,path)) return null;
  const headers = { "Cache-Control":"no-store", "X-Content-Type-Options":"nosniff" };
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, {status:405,headers:{...headers,Allow:"GET, HEAD"}});
  const file = lock.files[path];
  try {
    const bytes = await download(file);
    const type = file.name === "plugin.json" ? "application/json" :
      /\.(?:sha256|sig)$/.test(file.name) ? "text/plain" : "application/octet-stream";
    return new Response(request.method === "HEAD" ? null : bytes, {
      headers:{...headers, "Content-Type":type, "Content-Length":String(bytes.byteLength)},
    });
  } catch {
    // No redirect or static fallback, including for a missing GitHub tag.
    return new Response(null, {status:502,headers});
  }
}
