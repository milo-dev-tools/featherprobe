import {readJson} from "./project-contract.js";

const API = "https://api.cloudflare.com/client/v4";
const FORBIDDEN = Symbol();
const workerName = value => typeof value === "string" && /^[a-z0-9_-]{1,128}$/i.test(value);
const validId = value => typeof value === "string" && /^[a-f0-9]{32}$/i.test(value);

function check(condition) {
  if (!condition) throw Error("unavailable");
}

// Read complete lists or fail closed. A truncated list can turn several
// matching deployments into an apparently unique one.
async function list(ctx, path, pageSize, limit) {
  const rows = [], seen = new Set();
  let total;
  for (let page = 1; ; page++) {
    check(++ctx.requests <= 32);
    const res = await fetch(API + path + "?page=" + page + "&per_page=" + pageSize, {
      method:"GET", headers:ctx.headers, signal:ctx.signal, redirect:"manual",
    });
    if (res.status === 401 || res.status === 403) throw FORBIDDEN;
    check(res.status === 200 && !res.redirected);
    const data = await readJson(res, 256 * 1024);
    check(data?.success === true && Array.isArray(data.result));
    const info = data.result_info ?? {};
    const size = info.per_page ?? pageSize;
    check(typeof info === "object" && !Array.isArray(info) &&
      (info.page ?? page) === page && (info.count ?? data.result.length) === data.result.length &&
      Number.isSafeInteger(size) && size > 0 && size <= pageSize && data.result.length <= size);
    if (info.total_count != null) {
      check(Number.isSafeInteger(info.total_count) && info.total_count >= 0 && info.total_count <= limit &&
        (total === undefined || total === info.total_count));
      total = info.total_count;
    }
    for (const row of data.result) {
      check(validId(row?.id) && !seen.has(row.id.toLowerCase()) && rows.length < limit);
      seen.add(row.id.toLowerCase());
      rows.push(row);
    }
    const pages = info.total_pages;
    if (pages != null) {
      check(Number.isSafeInteger(pages) && pages <= limit &&
        (pages >= page || (pages === 0 && page === 1 && !rows.length)));
    }
    if (total !== undefined) {
      check(rows.length <= total && (pages == null || (page >= pages) === (rows.length === total)));
      if (rows.length === total) return rows;
    } else if (pages != null ? page >= pages : data.result.length < size) return rows;
    check(data.result.length > 0);
  }
}

function deploymentName(origin, hint) {
  if (workerName(hint)) return hint;
  // Only the exact <script>.<account>.workers.dev form identifies a script.
  return /^https:\/\/([a-z0-9_-]{1,63})\.[a-z0-9-]{1,63}\.workers\.dev$/i.exec(origin)?.[1];
}

function displayName(value) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/[a-f0-9]{32}/gi, "…").trim().slice(0, 80);
}

export async function discoverUsageTargets(token, origin, workerHint) {
  try {
    check(typeof token === "string" && token.length > 0 && !/\s/.test(token));
    const ctx = {headers:{Authorization:"Bearer " + token, Accept:"application/json"},
      requests:0, signal:AbortSignal.timeout(12_000)};
    const accounts = await list(ctx, "/accounts", 20, 20);
    const targets = [];
    for (const [index, account] of accounts.entries()) {
      const name = typeof account.name === "string" ? displayName(account.name) : "";
      const label = accounts.length > 1 ? "账号 " + (index + 1) + (name ? " " + name : "") : name || "账号 1";
      const namespaces = await list(ctx, "/accounts/" + account.id + "/workers/durable_objects/namespaces", 100, 1000);
      for (const row of namespaces) {
        if (row.class !== "Hub") continue;
        check(workerName(row.script) && targets.length < 32 &&
          !targets.some(t => t.account === account.id && t.worker === row.script));
        targets.push({account:account.id, worker:row.script, namespace:row.id,
          label:label + " · " + displayName(row.script)});
      }
    }
    const hint = deploymentName(origin, workerHint);
    const matches = targets.filter(t => t.worker === hint);
    return matches.length === 1 ? matches : targets;
  } catch (err) {
    // Neither an upstream error body nor a transport exception may escape.
    throw Error(err === FORBIDDEN ? "forbidden" : "unavailable");
  }
}
