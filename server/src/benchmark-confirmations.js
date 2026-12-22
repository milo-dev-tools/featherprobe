// The signed descriptor sets ceilings. Only normalized selections determine
// what the user is asked to authorize, never a budget supplied by a client.
export function benchmarkPlan(node, manifest, params) {
  const temporary_bytes = params.items.includes("disk") ? params.disk_mib * 1048576 : 0;
  return {
    server_id:node.id, server_name:node.name, plugin:manifest.id, version:manifest.version,
    descriptor_sha256:manifest.descriptor_sha256, params,
    budget:{cpu_threads:manifest.cost.cpu_threads, temporary_bytes,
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
    const audit = record("pending", {
      items:params.items.join(","), seconds:params.items.some(x => x === "cpu" || x === "memory") ? params.seconds : 0,
      disk_mib:budget.temporary_bytes / 1048576,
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
  take(server, owner, token, now, att, plan) {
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
    follow("success");
    this.clear("server=?", server);
    return {proof:{confirmed:true,...plan.budget,expires_at:row.expires / 1000}};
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
