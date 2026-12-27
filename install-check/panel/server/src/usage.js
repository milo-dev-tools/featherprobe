// The usage query needs Account Analytics Read. The optional OAuth discovery
// step resolves a trusted target on the server before it gets here. Do not
// accept query text, a target account, a script or an upstream URL from clients.
const ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const DAY = 86_400_000;
const CACHE_MS = 180_000;
const STORAGE_LIMIT = 1000;
const QUERY = `query FeatherProbeUsage($account:string!,$worker:string!,$namespace:string!,$start:Time!,$end:Time!){
  viewer { accounts(filter:{accountTag:$account}) {
    worker:workersInvocationsAdaptive(limit:1,filter:{datetime_geq:$start,datetime_lt:$end,scriptName:$worker}) {sum{requests}}
    allWorkers:workersInvocationsAdaptive(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}) {sum{requests}}
    inv:durableObjectsInvocationsAdaptiveGroups(limit:50,filter:{datetime_geq:$start,datetime_lt:$end,scriptName:$worker,namespaceId:$namespace}) {
      dimensions{type} sum{requests}
    }
    allInv:durableObjectsInvocationsAdaptiveGroups(limit:50,filter:{datetime_geq:$start,datetime_lt:$end}) {
      dimensions{type} sum{requests}
    }
    per:durableObjectsPeriodicGroups(limit:1,filter:{datetime_geq:$start,datetime_lt:$end,namespaceId:$namespace}) {
      sum{duration rowsRead rowsWritten inboundWebsocketMsgCount}
    }
    allPer:durableObjectsPeriodicGroups(limit:1,filter:{datetime_geq:$start,datetime_lt:$end}) {
      sum{duration rowsRead rowsWritten inboundWebsocketMsgCount}
    }
    storage:durableObjectsSqlStorageGroups(limit:${STORAGE_LIMIT},filter:{datetime_geq:$start,datetime_lt:$end}) {
      dimensions{namespaceId} max{storedBytes}
    }
  } }
}`;

// Workers Free reference limits. Stored bytes are a capacity, not a daily allowance.
const limits = { workers: 100_000, requests: 100_000, duration: 13_000, reads: 5_000_000,
  writes: 100_000, storage: 5_000_000_000 };
const iso = ms => new Date(ms).toISOString().slice(0, 19) + "Z";
const validId = id => typeof id === "string" && /^[a-f0-9]{32}$/i.test(id);

function number(n) {
  if (!Number.isFinite(n) || n < 0) throw Error("invalid metric");
  return n;
}
function metrics(workers, invocations, periodic, storage) {
  const totals = periodic[0]?.sum;
  // Hibernation deliveries appear as invocations. Non-hibernating sockets
  // use the periodic inbound counter. HTTP upgrades and alarms cost 1 each.
  let messages = totals ? number(totals.inboundWebsocketMsgCount) : 0;
  let calls = 0;
  for (const {dimensions, sum} of invocations) {
    if (dimensions.type === "hibernation") messages += number(sum.requests);
    else calls += number(sum.requests);
  }
  return {
    workers: workers.length ? number(workers[0].sum.requests) : 0,
    requests: calls + Math.ceil(messages / 20),
    duration: totals ? number(totals.duration) : 0,
    reads: totals ? number(totals.rowsRead) : 0,
    writes: totals ? number(totals.rowsWritten) : 0,
    storage,
  };
}

async function queryUsage(token, variables) {
  // Never log the upstream body or pass its errors / identifiers to the panel.
  const res = await fetch(ENDPOINT, {
    // With the project's workerd compatibility date, "error" throws before
    // sending. Never follow redirects with the account's bearer credential.
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(12_000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token.trim() },
    body: JSON.stringify({ query: QUERY, variables }),
  });
  if (res.status === 401 || res.status === 403) return { status: "forbidden" };
  if (res.status === 429) return { status: "rate_limited" };
  if (!res.ok) return { status: "unavailable", reason: "http_" + res.status };
  const { data, errors } = await res.json();
  if (errors?.length) {
    const denied = errors.some(e => /permission|not auth|unauthor|forbidden|access denied|not allowed|authentication|invalid token/i.test(e.message));
    const limited = errors.some(e => /rate limit|too many requests/i.test(e.message));
    const reason = errors.some(e => /field|query|dataset/i.test(e.message)) ? "query" : "graphql";
    return { status: denied ? "forbidden" : limited ? "rate_limited" : "unavailable", reason };
  }
  const a = data?.viewer?.accounts?.[0];
  if (!a) return { status: "forbidden" };
  if (![a.worker,a.allWorkers,a.inv,a.allInv,a.per,a.allPer,a.storage].every(Array.isArray)) {
    return { status: "unavailable", reason: "incomplete" };
  }
  const own = a.storage.find(row => row.dimensions.namespaceId === variables.namespace);
  // A missing sample is not a measurement of zero. Suppress a truncated total.
  const total = a.storage.length && a.storage.length < STORAGE_LIMIT
    ? a.storage.reduce((acc, row) => acc + number(row.max.storedBytes), 0) : null;
  return {
    status: "ok",
    panel: metrics(a.worker, a.inv, a.per, own ? number(own.max.storedBytes) : null),
    account: metrics(a.allWorkers, a.allInv, a.allPer, total),
  };
}

export class CloudflareUsage {
  constructor(hub) {
    this.hub = hub;
    this.pending = new Map();
    this.generation = 0;
  }

  clear() {
    ++this.generation;
    this.pending.clear();
    for (const day of ["today","yesterday"]) this.hub.setSetting("cf_usage_" + day,null);
  }

  manual() {
    const { CF_ACCOUNT_ID: account, CF_WORKER_NAME: worker, CF_HUB_NAMESPACE_ID: namespace,
      CF_ANALYTICS_TOKEN: token } = this.hub.env;
    if (!token || !validId(account) || !validId(namespace) || !/^[a-z0-9_-]{1,128}$/i.test(worker || "")) {
      return null;
    }
    return {account,worker,namespace,token};
  }

  async read(day, target = this.manual()) {
    if (!target) return { status: "unconfigured" };
    const {account,worker,namespace,token} = target;
    const generation = this.generation;
    const now = Date.now();
    const start = now - now % DAY - (day === "yesterday" ? DAY : 0);
    const date = iso(start).slice(0, 10);
    const meta = { date, worker, limits };
    // Keep only two slots. Cache survives hibernation and is invalidated on
    // scope changes, at UTC midnight and on switching the comparison day.
    const key = "cf_usage_" + day;
    const scope = [account, worker, namespace, date].join("/");
    const cached = this.hub.getSetting(key, null);
    const match = cached?.scope === scope ? cached : null;
    if (match && now < match.retryAt) return { ...meta, ...match.result };
    if (this.pending.has(scope)) return this.pending.get(scope);
    const variables = { account, worker, namespace, start: iso(start), end: iso(Math.min(start + DAY, now)) };
    const task = (async () => {
      let result;
      try {
        result = await queryUsage(token, variables);
      } catch (err) {
        const reason = err.name === "TimeoutError" ? "timeout" : err.name === "SyntaxError" ? "invalid_json"
          : err.message === "invalid metric" ? "metric" : err.name === "TypeError" ? "transport" : "network";
        result = { status: "unavailable", reason };
      }
      const ok = result.status === "ok";
      if (ok) result.asOf = variables.end;
      else if (match?.result?.panel) result = { ...match.result, ...result, stale: true };
      const retryAt = now + (ok ? CACHE_MS : 30_000);
      if (generation !== this.generation) return {status:"unconfigured"};
      this.hub.setSetting(key, { scope, result, retryAt });
      return { ...meta, ...result };
    })();
    this.pending.set(scope, task);
    try { return await task; }
    finally { if (this.pending.get(scope) === task) this.pending.delete(scope); }
  }
}
