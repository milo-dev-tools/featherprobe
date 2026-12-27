import {regionSpeedID} from "./regionspeed.js";
import {benchmark,benchmarkHasRandomIO} from "./plugin-contract.js";

// An overwrite consumes the write budget even though it does not grow the file.
export function diskWriteBudget(params) {
  if (!params.items.includes("disk")) return 0;
  return params.disk_mib * 1048576 + (params.disk_mode === "sequential" ? 0 : 4096 * 4096);
}

// The signed descriptor sets ceilings. Only normalized selections determine
// what the user is asked to authorize, never a budget supplied by a client.
export function benchmarkPlan(node, manifest, params) {
  const binding = {
    server_id:node.id, server_name:node.name, plugin:manifest.id, version:manifest.version,
    descriptor_sha256:manifest.descriptor_sha256, params,
  };
  if (manifest.id===regionSpeedID) return {...binding,
    budget:{cpu_threads:1,temporary_bytes:0,network_bytes:params.network_mib*1048576}};
  const temporary_bytes = params.items.includes("disk") ? params.disk_mib * 1048576 : 0;
  return {...binding,
    budget:{cpu_threads:manifest.version === benchmark.deepVersion ? params.cpu_threads : 1, temporary_bytes,
      ...(benchmarkHasRandomIO(manifest) && {disk_write_bytes:diskWriteBudget(params)}),
      ...(manifest.cost.network_bytes && {network_bytes:params.items.includes("network") ? params.network_mib * 1048576 : 0})},
  };
}

// Short-lived state survives DO hibernation. owner is the existing session
// HMAC. Neither the confirmation ID nor owner enters run history or audits.
export class BenchmarkConfirmations {
  constructor(hub) {
    this.hub = hub;
    this.sql = hub.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS benchmark_confirmations (
      server TEXT NOT NULL, owner TEXT NOT NULL, token TEXT NOT NULL,
      connection TEXT NOT NULL, generation TEXT NOT NULL, plan TEXT NOT NULL,
      expires INTEGER NOT NULL, audit_id INTEGER NOT NULL,
      PRIMARY KEY (server,owner)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS benchmark_deadline ON benchmark_confirmations(expires)`);
  }

  prepare(owner, att, plan, record, now) {
    const {server_id,params,budget} = plan;
    this.clear("server=? AND owner=?", server_id, owner);
    const confirmation_id = crypto.randomUUID();
    const expires_at = Math.floor(now / 1000) + 60;
    const audit = record("pending",plan.plugin===regionSpeedID ? {
      targets:params.targets.join(","),direction:params.direction,ip:params.ip,network_mib:params.network_mib,
    } : {
      items:params.items.join(","), seconds:params.items.some(x => x === "cpu" || x === "memory") ? params.seconds : 0,
      disk_mib:budget.temporary_bytes / 1048576,
      ...(plan.version === benchmark.deepVersion && {cpu_threads:budget.cpu_threads,
        ...(params.items.includes("memory") && {memory_mode:params.memory_mode})}),
      ...(budget.disk_write_bytes && {disk_mode:params.disk_mode, disk_write_mib:budget.disk_write_bytes / 1048576}),
      ...(budget.network_bytes && {network_mib:budget.network_bytes / 1048576, ip:params.ip}),
    });
    this.sql.exec(`INSERT INTO benchmark_confirmations
      (server,owner,token,connection,generation,plan,expires,audit_id) VALUES(?,?,?,?,?,?,?,?)`,
      server_id, owner, confirmation_id, att.connection, att.benchmark_generation,
      JSON.stringify(plan), expires_at * 1000, audit);
    this.hub.ctx.waitUntil(this.hub.wakeBy(expires_at * 1000));
    return {...plan, confirmation_id, expires_at};
  }

  // One atomic claim. A matching owner cannot try a different plan and
  // subsequently reuse that credential, even if the first request failed.
  take(server, owner, token, now, att, plan, multithread) {
    const [row] = this.sql.exec(`DELETE FROM benchmark_confirmations
      WHERE server=? AND owner=? AND token=? RETURNING *`,server,owner,token).toArray();
    if (!row) return {error:"confirmation_invalid"};
    const follow = (status,reason) => this.hub.audit.follow(row.audit_id,status,reason && {reason});
    if (row.expires <= now) {
      follow("expired","confirmation_expired");
      return {error:"confirmation_expired"};
    }
    if (!plan) {
      follow("cancelled","cancelled");
      return {cancelled:true};
    }
    if (row.connection !== att.connection || row.generation !== att.benchmark_generation ||
        row.plan !== JSON.stringify(plan)) {
      follow("denied","confirmation_invalid");
      return {error:"confirmation_invalid"};
    }
    // A stale form or a client that only confirms the ordinary budget
    // cannot authorize extra threads. Even a refused attempt consumes the ID.
    const parallel = plan.budget.cpu_threads > 1;
    if (parallel ? multithread !== true : multithread !== undefined) {
      const error = parallel ? "confirmation_required" : "confirmation_invalid";
      follow("denied",error);
      return {error};
    }
    follow("success");
    this.clear("server=?", server);
    return {proof:{confirmed:true,...plan.budget,...(parallel && {multithread_confirmed:true}),
      expires_at:row.expires / 1000}};
  }

  clear(where, ...args) {
    const now = Date.now();
    const rows = this.sql.exec(`DELETE FROM benchmark_confirmations WHERE ${where} RETURNING audit_id,expires`,
      ...args).toArray();
    for (const row of rows) {
      const expired = row.expires <= now;
      this.hub.audit.follow(row.audit_id,expired ? "expired" : "cancelled",
        {reason:expired ? "confirmation_expired" : "confirmation_invalid"});
    }
  }

  nextWake() {
    return this.sql.exec("SELECT MIN(expires) AS t FROM benchmark_confirmations").one().t;
  }
}
