// The Hub supplies history only after accepting a signed plugin's report.
// The plugin never decides that a change happened, or which run to compare.
import {tcpRoute} from "./plugin-contract.js";

export function supportsRouteHistory(m) {
  return (m?.id === tcpRoute.id && m.version === "0.1.0") ||
    (m?.id === "featherprobe-backtrace" && m.version === "0.2.0");
}

const equal = (a,b) => a?.length === b.length && b.every((asn,i) => asn === a[i]);

// Both report validators guarantee ordered, unique hops and at most one
// responding destination per target. A TTL limit is not a destination.
function observations(rows) {
  const targets = new Map();
  for (const row of rows) {
    if (!targets.has(row.target)) targets.set(row.target,{ip:row.ip ?? "4",rounds:[]});
    const item = targets.get(row.target);
    if (row.hop === 1) item.rounds.push([]);
    item.rounds.at(-1).push(row);
  }
  return targets;
}

function sample(round) {
  const end = round.at(-1);
  if (!["reached","refused"].includes(end.status)) return null;
  const slots = round.slice(0,-1).map(r =>
    r.status === "hop" && r.address !== end.address ? r.asn : null);
  const path = [];
  for (const asn of slots) {
    if (asn && asn !== path.at(-1)) path.push(asn);
  }
  return {peer:end.address,slots,path};
}

// A reduced sequence with gaps may simply be the same path with routers
// missing. Also suppress complementary gaps where all common TTLs agree.
function obscured(a,b) {
  if (!a.slots.includes(null) || a.path.length >= b.path.length) return false;
  // Shared blind spots do not explain an actual substitution at a
  // responding TTL. Never count the same missing hop twice.
  if (a.slots.length === b.slots.length)
    return a.slots.every((asn,i)=>!asn || b.slots[i] === asn);
  let index = 0;
  for (const asn of b.path) if (asn === a.path[index]) index++;
  return index === a.path.length;
}

function complementary(a,b) {
  return a.slots.length === b.slots.length &&
    a.slots.every((asn,i) => !asn || !b.slots[i] || asn === b.slots[i]);
}

// One vote per terminal round. A shorter, incomplete round cannot confirm a
// longer one. Conflicting routes are not resolved by guessing a majority.
export function consensus(rounds) {
  const replies = rounds.map(sample).filter(Boolean);
  const peer = replies[0]?.peer;
  const paths = replies.filter(r=>r.path.length);
  paths.sort((a,b)=>b.path.length-a.path.length ||
    a.slots.filter(n=>!n).length-b.slots.filter(n=>!n).length);
  const current = paths[0];
  if (!current) return {peer,status:"insufficient"};
  const votes = paths.filter(r=>equal(r.path,current.path)).length;
  if (paths.some(r=>!equal(r.path,current.path) && !obscured(r,current)))
    return {peer,status:"ambiguous"};
  return {peer,current,votes};
}

export function compareRoute({current,votes,status},previous,createdAt) {
  const before = previous?.path ?? null;
  const previous_at = previous?.at ?? null;
  const after = current?.path ?? null;
  const result = (status,state=null) => ({
    change:{status,before,after,previous_at}, state,
  });
  if (!current) {
    // A split route interrupts a tentative change. A missing observation
    // cannot refresh the old baseline or count as a new vote.
    return result(status,status === "ambiguous" && previous?.candidate ?
      {...previous,candidate:null} : null);
  }
  const next = {path:after,slots:current.slots,at:createdAt,candidate:null};
  if (!previous || obscured(previous,current))
    return {change:{status:"baseline",before:null,after,previous_at:null},state:next};
  if (equal(before,after)) return result("unchanged",next);
  if (obscured(current,previous) || complementary(previous,current))
    return {change:{status:"insufficient",before,after:null,previous_at},state:null};
  if (votes >= 2 || equal(previous.candidate,after)) return result("changed",next);
  return result("pending",{...previous,candidate:after});
}

export class RouteHistory {
  constructor(sql) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS plugin_route_state (
      server_id TEXT NOT NULL, plugin TEXT NOT NULL, version TEXT NOT NULL,
      descriptor_sha256 TEXT NOT NULL, target TEXT NOT NULL, ip TEXT NOT NULL,
      peer TEXT NOT NULL, baseline_at INTEGER NOT NULL, state TEXT NOT NULL,
      PRIMARY KEY(server_id,plugin,version,descriptor_sha256,target,ip,peer)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS plugin_route_expiry ON plugin_route_state(baseline_at);`);
  }

  // Called once per guarded transition, in the same transaction as the run.
  // Use the Hub's timestamp. A plugin-controlled clock cannot extend retention.
  record(run,report,cutoff) {
    const changes = [];
    for (const [target,{ip,rounds}] of observations(report.results)) {
      const observed = consensus(rounds);
      const {peer} = observed;
      if (!peer) {
        changes.push({target,ip,status:"insufficient",before:null,after:null,previous_at:null});
        continue;
      }
      const key = [run.server_id,run.plugin,run.version,run.descriptor_sha256,target,ip,peer];
      const prior = this.sql.exec(`SELECT state FROM plugin_route_state WHERE server_id=? AND plugin=?
        AND version=? AND descriptor_sha256=? AND target=? AND ip=? AND peer=? AND baseline_at>?`,
        ...key,cutoff).toArray()[0];
      const {change,state} = compareRoute(observed,prior ? JSON.parse(prior.state) : null,run.created_at);
      changes.push({target,ip,...change});
      if (state) this.sql.exec(`INSERT OR REPLACE INTO plugin_route_state
        (server_id,plugin,version,descriptor_sha256,target,ip,peer,baseline_at,state)
        VALUES(?,?,?,?,?,?,?,?,?)`,...key,state.at,JSON.stringify(state));
    }
    this.sql.exec("UPDATE plugin_runs SET route_changes=? WHERE run_id=?", JSON.stringify(changes),run.run_id);
    return changes;
  }
}
