import {mailcheckID} from "./mailcheck.js";
import {netdiagID} from "./netdiag.js";
import {regionSpeedID} from "./regionspeed.js";
import {mediaColumns,evidenceColumns,legacyReasons,mediaReasons,mediaEvidenceVersion} from "./media-report.js";
// Snapshots are detached from the run cache. No Agent connection or panel
// session is involved in resolving a link, even if a visitor has a cookie.
import { json, randomToken, reportShareToken, safeEqual } from "./auth.js";
import { trinet, tcpRoute } from "./plugin-contract.js";
import { diagnosticKeys, normalize, readPluginBody, validReport } from "./plugins.js";
import { descriptorProof } from "./project-catalog.js";

const HOUR = 3_600_000;
const MAX_PER_PLUGIN = 10;
const MAX_TOTAL = 200;
const MEDIA = "featherprobe-media";
const LOAD = "featherprobe-load";
// A reviewed display schema is not by itself permission to publish it.
// Keep the allowlist independent of views. A changed set of names or types
// requires explicit approval for that snapshot, including a removed column.
const reviewed = new Map([
  ["featherprobe-load@1", {window_min:"integer",load:"number",status:"enum"}],
  ["featherprobe-load@1:diagnostics", {kind:"enum",rank:"integer",pid:"integer",name:"string",value:"number"}],
  ["featherprobe-trace@1", {hop:"integer",address:"string",rtt_ms:"number",status:"enum",destination:"string"}],
  ["featherprobe-backtrace@1", {target:"enum",hop:"integer",address:"string",rtt_ms:"number",asn:"integer",
    country:"string",status:"enum",line:"enum"}],
]);

function exactFields(proposed, required) {
  return Array.isArray(proposed) && proposed.length === required.length &&
    required.every(key => proposed.includes(key));
}

export function sharePolicy(manifest) {
  if (!manifest || manifest.id === MEDIA) return { needs_review:false, text_fields:[] };
  const fields = manifest.report.fields;
  const columns = Object.keys(fields);
  // Load 0.1.0 and diagnostics 0.2.x use the same envelope version. Only
  // the original release lacks private process rows.
  const systemOnly = manifest.id === LOAD && manifest.version !== "0.1.0";
  const key = manifest.id + "@" + manifest.schema_version + (systemOnly ? ":diagnostics" : "");
  const types = reviewed.get(key);
  const approved = types && columns.length === Object.keys(types).length &&
    columns.every(k => types[k] === fields[k].type);
  if (systemOnly) return { needs_review:!approved, text_fields:[], system_only:true };
  // validReturnPaths also enforces the two-letter AS registration country.
  const text_fields = columns.filter(k => fields[k].type === "string" &&
    !(approved && key === "featherprobe-backtrace@1" && k === "country"));
  return { needs_review:!approved, text_fields };
}

// Call only after validating the private report against the pinned release.
// Copy just approved columns. Even a raw download of the response is redacted.
export function shareSnapshot(manifest, report, includeText, reviewedFields) {
  const { id, name, version } = manifest;
  if (id === mailcheckID || id === netdiagID || id === regionSpeedID || id === trinet.id || id === tcpRoute.id) return null;
  const plugin = { id, name, version };
  const proof = descriptorProof(manifest);
  if (proof?.author_id) {
    plugin.category = manifest.category;
    plugin.icon = manifest.metadata.icon;
    if (proof.icon_sha256) plugin.icon_sha256 = proof.icon_sha256;
  }
  const media = id === MEDIA;
  const evidence = media && mediaEvidenceVersion(version);
  if (media && (manifest.schema_version !== 1 || (!evidence && version !== "0.1.0"))) return null;
  const reasonCodes = evidence ? mediaReasons : legacyReasons;
  const columns = evidence ? evidenceColumns : media ? mediaColumns : Object.keys(manifest.report.fields);
  const { text_fields, needs_review, system_only } = sharePolicy(manifest);
  if ((needs_review || reviewedFields !== undefined) && !exactFields(reviewedFields,columns)) return null;
  // Discard the entire ranking, including its per-process numeric values,
  // before persistence. Neither a text opt-in nor field review can restore it.
  let rows = report.results;
  if (system_only) {
    const diagnosticMetrics = diagnosticKeys(version);
    rows = rows.slice(0,diagnosticMetrics.length);
    if (needs_review || diagnosticMetrics.some((kind,i) => {
      const row = rows[i];
      return row?.kind !== kind || row.rank !== 0 || row.pid !== null || row.name !== null ||
        (row.value !== null && (!Number.isFinite(row.value) || row.value < 0));
    })) return null;
  }
  const include_text = includeText === true && text_fields.length > 0;
  const hidden_fields = include_text ? [] : text_fields;
  if (!media) Object.assign(plugin, { report:manifest.report, views:manifest.views });
  const results = rows.map(row => {
    const out = {};
    for (const key of columns) {
      const value = row[key];
      if (media && key === "reason" && !reasonCodes.has(value)) out[key] = null;
      else out[key] = value !== null && hidden_fields.includes(key) ? "已隐藏" : value;
    }
    return out;
  });
  return { plugin, results, duration_ms:report.duration_ms, include_text, hidden_fields };
}

const fail = (error, status) => json({ error }, status);
const unknown = () => fail("share_not_found",404);

export class ReportShares {
  constructor(hub) {
    this.hub = hub;
    this.sql = hub.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS report_shares (
      id TEXT PRIMARY KEY, server_id TEXT NOT NULL, plugin TEXT NOT NULL, run_id TEXT NOT NULL,
      finished_at INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      include_text INTEGER NOT NULL, snapshot TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS share_node ON report_shares(server_id,plugin,created_at DESC);
    CREATE INDEX IF NOT EXISTS share_expiry ON report_shares(expires_at);`);
  }

  removeServer(server) {
    this.sql.exec("DELETE FROM report_shares WHERE server_id=?", server);
  }

  sweep() {
    this.sql.exec("DELETE FROM report_shares WHERE expires_at<=?", Date.now());
    return this.sql.exec("SELECT MIN(expires_at) AS t FROM report_shares").one().t;
  }

  // The URL fragment never reaches the Worker. Reject missing, gone and
  // invalid tokens identically. No log, counter or other write on public reads.
  async read(request) {
    if (request.method !== "POST") return fail("method_not_allowed",405);
    const body = await readPluginBody(request);
    const secret = this.hub.env.SESSION_SECRET;
    const token = body?.token;
    if (!secret || typeof token !== "string" || !/^[A-Za-z0-9_-]{67}$/.test(token) ||
        Object.keys(body).length !== 1) return unknown();
    const id = token.slice(0,24);
    if (!safeEqual(token,await reportShareToken(secret,id))) return unknown();
    const active = this.sql.exec("SELECT snapshot FROM report_shares WHERE id=? AND expires_at>?",
      id,Date.now()).toArray()[0];
    if (!active) return unknown();
    return new Response(active.snapshot, {headers:{
      "content-type":"application/json; charset=utf-8", "cache-control":"no-store",
      "x-content-type-options":"nosniff", "x-robots-tag":"noindex, nofollow",
    }});
  }

  async withToken(row) {
    return { ...row, include_text:!!row.include_text, token:await reportShareToken(this.hub.env.SESSION_SECRET,row.id) };
  }

  async manage(request, server, id, session) {
    const url = new URL(request.url);
    const plugin = url.searchParams.get("plugin");
    const list = request.method === "GET" && !id;
    if (!list && request.method !== (id ? "DELETE" : "POST")) return fail("method_not_allowed",405);
    if (!list && request.headers.get("origin") !== url.origin) return fail("forbidden",403);
    if ((!list && !plugin) || url.searchParams.getAll("plugin").length > 1 ||
        (plugin !== null && (plugin.length > 48 || !/^featherprobe-[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(plugin))))
      return fail("invalid_params",400);
    const body = request.method === "POST" ? await readPluginBody(request) : null;
    const node = this.hub.serverRow(server);
    if (!node) return fail("server_not_found",404);
    const store = this.hub.plugins;
    const manifest = store.installed(plugin,node);
    const now = Date.now();
    // Existing links remain manageable even after a plugin is delisted.
    if (list) {
      const columns = "id,run_id,finished_at,created_at,expires_at,include_text";
      const all = plugin === null;
      const rows = this.sql.exec(`SELECT ${columns}${all ? ",plugin" : ""} FROM report_shares
        WHERE server_id=? AND expires_at>? ${all ? "" : "AND plugin=?"} ORDER BY created_at DESC,rowid DESC`,
        server,now,...(all ? [] : [plugin])).toArray();
      return json({ shares:await Promise.all(rows.map(row => this.withToken(row))),
        ...(all ? {} : sharePolicy(manifest)) });
    }
    const { record, reject } = store.operation(request,session,node,id ? "unshare" : "share",id ? null : manifest);
    if (id) {
      const removed = this.sql.exec(`DELETE FROM report_shares WHERE server_id=? AND plugin=?
        AND id=? AND expires_at>? RETURNING snapshot`,server,plugin,id,now).toArray()[0];
      if (!removed) return reject("share_not_found",404);
      // Record the snapshot's version, even if the catalog has since changed.
      record("success",{plugin,version:JSON.parse(removed.snapshot).plugin.version});
      return json({ ok:true });
    }
    if (!manifest) return reject("plugin_not_found",404);
    if (plugin === mailcheckID || plugin === netdiagID || plugin === regionSpeedID || plugin === trinet.id || plugin === tcpRoute.id) return reject("policy_denied",403);
    if (!body || ![1,24,168].includes(body.hours) || typeof body.include_text !== "boolean" ||
        typeof body.run_id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(body.run_id) ||
        Object.keys(body).some(k => !["run_id","hours","include_text","reviewed_fields"].includes(k)))
      return reject("invalid_params",400);
    const run = store.run("server_id=? AND plugin=? AND run_id=?",server,plugin,body.run_id);
    if (!run || run.created_at <= now - 168*HOUR) return reject("run_not_found",404);
    if (run.status !== "succeeded" || !run.finished_at || !run.report) return reject("invalid_report",409);
    if (run.version !== manifest.version || run.schema_version !== manifest.schema_version ||
        run.descriptor_sha256 !== (manifest.descriptor_sha256 ?? null))
      return reject("unsupported_version",409);
    const params = normalize(JSON.parse(run.params),manifest);
    const report = JSON.parse(run.report);
    if (!params || !validReport(report,params,manifest)) return reject("invalid_report",409);
    const snapshot = shareSnapshot(manifest,report,body.include_text,body.reviewed_fields);
    if (!snapshot) return reject("review_required",409);
    // Freeze only the reviewed display keys for this version, never a URL,
    // the SVG itself or metadata from the Agent.
    if (snapshot.plugin.icon) {
      const item = this.hub.projectCatalog?.previous?.items.find(i =>
        i.manifest.id === manifest.id && i.manifest.descriptor_sha256 === manifest.descriptor_sha256);
      if (item) Object.assign(snapshot.plugin,{icon:item.display.icon,category:item.display.category});
    }
    // Keep quota checks and writes together, with no asynchronous gap.
    const count = this.sql.exec(`SELECT count(*) total,
      count(*) FILTER (WHERE server_id=? AND plugin=?) scoped FROM report_shares WHERE expires_at>?`,
      server,plugin,now).one();
    if (count.total >= MAX_TOTAL || count.scoped >= MAX_PER_PLUGIN) return reject("share_limit",409);
    const dates = { finished_at:run.finished_at, created_at:now, expires_at:now + body.hours*HOUR };
    const value = JSON.stringify({...snapshot,...dates});
    if (new TextEncoder().encode(value).length > 256*1024) return reject("output_limit",409);
    const row = { id:randomToken(18), run_id:run.run_id, include_text:snapshot.include_text, ...dates };
    this.sql.exec(`INSERT INTO report_shares
      (id,server_id,plugin,run_id,finished_at,created_at,expires_at,include_text,snapshot) VALUES(?,?,?,?,?,?,?,?,?)`,
      row.id,server,plugin,row.run_id,row.finished_at,now,row.expires_at,Number(row.include_text),value);
    this.hub.ctx.waitUntil(this.hub.wakeBy(row.expires_at));
    record("success",{share_hours:body.hours,include_text:row.include_text,reviewed:body.reviewed_fields !== undefined});
    return json({ share:await this.withToken(row) },201);
  }
}
