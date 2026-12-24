import {mailcheckID} from "./mailcheck.js";
import {netdiagID} from "./netdiag.js";
// Only administrator choices control scheduling and delivery. The Agent
// and plugin never receive credentials, callback URLs or alert policy.
import {benchmark, trinet, tcpRoute, permissionProfile, normalizeParameters, readPluginBody, sameStructure} from "./plugin-contract.js";
import {evaluateReport, ruleOptions, validRule} from "./plugin-alert-rules.js";
import {supportsRouteHistory} from "./route-history.js";

const MINUTE = 60_000;
const MAX_INTERVAL = 7*24*60;
const defaults = {enabled:false,channels:[],events:[],cooldown_min:30,rule:null,
  schedule:false,interval_min:60,params:null};
const labels = {abnormal:"检测异常",recovered:"恢复正常",changed:"状态变化",completed:"检测完成",failed:"执行失败",
  route_changed:"线路变更"};
const exact = (v,keys) => v && typeof v==="object" && !Array.isArray(v) &&
  Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k));
const list = (v,items) => Array.isArray(v) && v.length<=items.length &&
  new Set(v).size===v.length && v.every(k=>items.includes(k));
const between = (n,min,max) => Number.isSafeInteger(n) && min<=n && n<=max;
const reply = (data,status=200) => Response.json(data,{status,headers:{"cache-control":"no-store"}});
const fail = (error,status=400) => reply({error},status);
const matches = (row,m) => row.version===m.version && row.descriptor_sha256===(m.descriptor_sha256 ?? null);
const minInterval = m => Math.max(5,Math.ceil(m.limits.min_interval_sec/60));
function channels(hub) {
  const c=hub.alertConfig();
  return {telegram:!!(c.tg_enabled && c.tg_bot_token && c.tg_chat_id),webhook:!!(c.webhook_enabled && c.webhook_url)};
}
function schedulable(m) {
  const p=permissionProfile(m);
  return p.tier==="normal" && !p.high_cost && m.id!==benchmark.id && m.id!==mailcheckID && m.id!==netdiagID && m.id!==trinet.id && m.id!==tcpRoute.id && minInterval(m)<=MAX_INTERVAL;
}
function scheduledParams(m,c) {
  if (!schedulable(m) || !between(c.interval_min,minInterval(m),MAX_INTERVAL) || !c.params) return null;
  const params=normalizeParameters(c.params,m);
  // Sensitive process and source IP details are manual only.
  if (m.id==="featherprobe-load" && m.parameters.processes && params?.processes!=="summary") return null;
  if (m.id==="featherprobe-security" && m.parameters.detail && params?.detail!=="summary") return null;
  return params;
}
function validate(m,c,available) {
  if (!exact(c,Object.keys(defaults)) || typeof c.enabled!=="boolean" || typeof c.schedule!=="boolean" ||
      !list(c.channels,["telegram","webhook"]) || !list(c.events,Object.keys(labels)) ||
      !between(c.cooldown_min,1,1440) || !between(c.interval_min,5,MAX_INTERVAL) ||
      (c.enabled && (!c.events.length || !c.channels.length)) || (!c.schedule && c.params!==null)) return "invalid_params";
  if (c.schedule && !schedulable(m)) return "schedule_denied";
  if (c.events.includes("route_changed") && !supportsRouteHistory(m)) return "invalid_params";
  // TCP return paths allow one opt-in, count-only event after a manual run.
  if (m.id===tcpRoute.id && (c.rule!==null || c.events.some(k=>k!=="route_changed"))) return "invalid_rule";
  if (c.enabled && c.channels.some(k=>!available[k])) return "alert_channel_unavailable";
  if (c.schedule) {
    const params=scheduledParams(m,c);
    if (!params) return "invalid_params";
    c.params=params;
  }
  if (!validRule(m,c.rule)) return "invalid_rule";
  if (c.enabled && !c.rule && c.events.some(k=>!["completed","failed","route_changed"].includes(k)) &&
      !ruleOptions(m).status) return "invalid_rule";
}

// Keep distinct baselines for different normalized parameters. A manual
// IPv6 probe, for example, must not change the scheduled IPv4 baseline.
function outcome(row,config,run,m,report,now) {
  const previous=JSON.parse(row.baselines);
  const index=previous.findIndex(b=>b.params===run.params);
  const group=index<0?{params:run.params,state:null,times:{}}:previous.splice(index,1)[0];
  const times=group.times;
  previous.unshift(group);
  previous.length=Math.min(previous.length,8);
  let event,summary;
  const enabled=k=>config.events.includes(k);
  if (run.status==="succeeded") {
    const result=evaluateReport(m,report,config.rule,group.state,JSON.parse(run.params));
    group.state=result.state;
    summary=result.summary;
    if (result.recovered && enabled("recovered")) event="recovered";
    else if (result.changed && enabled("changed")) event="changed";
    else if (result.abnormal && enabled("abnormal")) event="abnormal";
    if (event==="changed" && result.abnormal) times.abnormal=now;
    delete times.failed;
    if (result.recovered) delete times.abnormal;
  } else if (enabled("failed")) {
    event="failed";
    summary=run.status==="timed_out"?"任务超时":run.code==="offline"?"节点离线":"检测未能完成";
  }
  if (event==="failed" || event==="abnormal") {
    if (times[event]!==undefined && now-times[event]<config.cooldown_min*MINUTE) event=null;
    else times[event]=now;
  }
  if (!event && run.status==="succeeded" && enabled("completed")) event="completed";
  return {event,summary,baselines:JSON.stringify(previous)};
}

export class PluginAutomation {
  constructor(store) {
    this.store=store;
    this.hub=store.hub;
    this.sql=store.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS plugin_automation (
      server TEXT NOT NULL,plugin TEXT NOT NULL,version TEXT NOT NULL,descriptor_sha256 TEXT,
      revision TEXT NOT NULL,config TEXT NOT NULL,origin TEXT NOT NULL,stale INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER,last_at INTEGER,last_status TEXT,baselines TEXT NOT NULL DEFAULT '[]',
      last_delivery TEXT,
      PRIMARY KEY(server,plugin)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS plugin_automation_due ON plugin_automation(next_at) WHERE next_at IS NOT NULL;`);
  }

  get(server,id) {
    return this.sql.exec("SELECT * FROM plugin_automation WHERE server=? AND plugin=?",server,id).toArray()[0];
  }

  info(row,m) {
    const stale=!!row && (!!row.stale || !matches(row,m));
    return {
      config:row && !stale?JSON.parse(row.config):{...defaults,interval_min:Math.max(60,minInterval(m))},
      revision:row?.revision ?? null,version:m.version,descriptor_sha256:m.descriptor_sha256 ?? null,
      stale,channels:channels(this.hub),can_schedule:schedulable(m),min_interval_min:minInterval(m),
      rule_options:m.id===tcpRoute.id || m.id===mailcheckID || m.id===netdiagID?{fields:[],selectors:[],status:false}:ruleOptions(m),
      next_at:stale?null:row?.next_at ?? null,last_at:row?.last_at ?? null,
      last_status:stale?"changed":row?.last_status ?? null,last_delivery:JSON.parse(row?.last_delivery || "null"),
    };
  }

  async route(request,server,id,session) {
    if (!["GET","POST"].includes(request.method)) return fail("method_not_allowed",405);
    const save=request.method==="POST";
    const {origin}=new URL(request.url);
    if (save && request.headers.get("origin")!==origin) return fail("forbidden",403);
    const body=save?await readPluginBody(request,{automation:true}):null;
    if (save && (!session?.id || !this.hub.auth.active(session.id))) return fail("unauthorized",401);
    const node=this.hub.serverRow(server);
    if (!node) return fail("server_not_found",404);
    const m=this.store.installed(id,node);
    if (!m) return fail("plugin_not_found",404);
    const row=this.get(server,id);
    if (!save) return reply(this.info(row,m));
    const {record,reject}=this.store.operation(request,session,node,"automation",m);
    if (!exact(body,["config","version","descriptor_sha256","revision"])) return reject("invalid_params");
    if (body.revision!==(row?.revision ?? null) || !matches(body,m)) return reject("conflict",409);
    const c=body.config;
    if ((m.id===mailcheckID || m.id===netdiagID) && c?.enabled && !c.schedule) return reject("policy_denied",403);
    const error=validate(m,c,channels(this.hub));
    if (error) return reject(error,error==="schedule_denied"?403:400);
    const prior=row && !row.stale && matches(row,m)?JSON.parse(row.config):null;
    const keep=c.schedule && prior?.schedule && c.interval_min===prior.interval_min &&
      sameStructure(c.params,prior.params);
    const reuse=c.enabled && prior?.enabled && sameStructure(c.rule,prior.rule);
    const sameNotifications=reuse && c.cooldown_min===prior.cooldown_min &&
      c.channels.every(k=>prior.channels.includes(k)) && c.events.every(k=>prior.events.includes(k));
    // Offline edits may revoke one permission without changing the other.
    // Changing targets, expanding a subscription or scheduling needs a live inventory.
    if ((c.enabled && (!sameNotifications || origin!==row.origin)) || (c.schedule && !keep)) {
      const problem=this.store.readyToRun(node,m,this.hub.agentSocket(server)?.deserializeAttachment());
      if (problem) return reject(problem,409);
    }
    const next=keep?row.next_at:c.schedule?Date.now()+c.interval_min*MINUTE:null;
    this.sql.exec(`INSERT OR REPLACE INTO plugin_automation
      (server,plugin,version,descriptor_sha256,revision,config,origin,next_at,last_at,last_status,baselines,last_delivery)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,server,id,m.version,m.descriptor_sha256 ?? null,crypto.randomUUID(),
      JSON.stringify(c),origin,next,keep?row.last_at:null,keep?row.last_status:null,
      reuse?row.baselines:"[]",reuse?row.last_delivery:null);
    record("success",{notifications:c.enabled,schedule:c.schedule,...(c.schedule && {interval_min:c.interval_min})});
    const result=this.info(this.get(server,id),m);
    if (next!==null) await this.hub.wakeBy(next);
    return reply(result);
  }

  removeServer(server) {
    this.sql.exec("DELETE FROM plugin_automation WHERE server=?",server);
  }

  // A new authoritative inventory revokes the policy on disable, removal
  // or upgrade. A disconnect alone is not an inventory update.
  reconcile(server,items) {
    const rows=this.sql.exec(`SELECT plugin,version,descriptor_sha256 FROM plugin_automation
      WHERE server=? AND stale=0`,server).toArray();
    if (!rows.length) return;
    const next=new Map(items.map(i=>[i.id,i]));
    for (const row of rows) {
      const item=next.get(row.plugin);
      if (!item?.enabled || !matches(row,item) || item.schema_version!==1) this.retire(server,row.plugin);
    }
  }

  retire(server,id) {
    this.sql.exec(`UPDATE plugin_automation SET stale=1,revision=?,config=?,next_at=NULL,
      baselines='[]',last_delivery=NULL,last_status='changed' WHERE server=? AND plugin=?`,
      crypto.randomUUID(),JSON.stringify(defaults),server,id);
  }

  nextWake() {
    return this.sql.exec("SELECT MIN(next_at) AS next FROM plugin_automation WHERE next_at IS NOT NULL").one().next;
  }

  sweep(now) {
    const rows=this.sql.exec("SELECT server,plugin,revision,version,descriptor_sha256,config,next_at,stale FROM plugin_automation WHERE next_at<=? ORDER BY next_at LIMIT 12",now).toArray();
    for (const row of rows) {
      const {server,plugin}=row;
      const node=this.hub.serverRow(server);
      if (!node) { this.removeServer(server); continue; }
      const m=this.store.installed(plugin,node);
      const config=JSON.parse(row.config);
      const params=m && matches(row,m) && !row.stale && config.schedule && scheduledParams(m,config);
      if (!params) { this.retire(server,plugin); continue; }
      // Claim before dispatch. On a late alarm, never replay missed periods.
      const claimed=this.sql.exec(`UPDATE plugin_automation SET next_at=?,last_at=?,last_status='failed'
        WHERE server=? AND plugin=? AND revision=? AND next_at=? RETURNING plugin`,
        now+config.interval_min*MINUTE,now,server,plugin,row.revision,row.next_at).toArray();
      if (!claimed.length) continue;
      const status=this.store.scheduled(node,m,params,now);
      // Spread colliding timers on the same node across later periods.
      const collision=status==="busy" && this.store.pending(server)?.trigger==="scheduled";
      this.sql.exec(`UPDATE plugin_automation SET last_status=?,next_at=next_at+?
        WHERE server=? AND plugin=? AND revision=?`,status,collision?MINUTE:0,server,plugin,row.revision);
    }
  }

  revision(server,m) {
    const row=this.sql.exec(`SELECT revision,version,descriptor_sha256 FROM plugin_automation
      WHERE server=? AND plugin=? AND stale=0 AND json_extract(config,'$.enabled')=1`,server,m.id).toArray()[0];
    return row && matches(row,m) ? row.revision : null;
  }

  // Called only for a row actually transitioned by the guarded SQL UPDATE.
  finish(run,report,now,routeChanges=[]) {
    if (run.plugin===mailcheckID || run.plugin===netdiagID || !run.automation_rev || run.status==="cancelled" || run.trigger==="manage") return;
    const row=this.get(run.server_id,run.plugin);
    if (!row || row.stale || row.revision!==run.automation_rev) return;
    // Close/error can be the first event after hibernation. Failure notices
    // need only the identity bound at dispatch, never a reloaded descriptor.
    if (!matches(row,run)) return;
    const m=report ? this.store.resolve(run.plugin,run) : {id:run.plugin,version:run.version};
    const config=JSON.parse(row.config);
    if (!config.enabled || (report && (!m || !matches(run,m)))) return;
    // The Hub supplies confirmed transitions, never the Agent. Only their
    // count can enter a notice. Keep the ICMP status/threshold state current
    // even when a more specific route event takes precedence.
    const changes=run.status==="succeeded" && report && config.events.includes("route_changed") &&
      supportsRouteHistory(m) ? routeChanges.filter(c=>c.status==="changed").length : 0;
    let event,summary;
    if (m.id===tcpRoute.id) {
      if (!["manual","refresh"].includes(run.trigger)) return;
    } else {
      const result=outcome(row,config,run,m,report,now);
      this.sql.exec("UPDATE plugin_automation SET baselines=? WHERE server=? AND plugin=?",
        result.baselines,row.server,row.plugin);
      event=result.event;
      summary=result.summary;
    }
    if (changes) {
      event="route_changed";
      summary=changes+" 条回程线路的可见路径发生变化";
    }
    if (!event) return;
    const node=this.hub.serverRow(row.server);
    if (!node) return;
    // A notice is a navigation hint only. Do not send a public share token,
    // raw run ID, parameters, free-form plugin text or private report data.
    let report_url;
    if (report && row.origin.startsWith("https://")) {
      const ref=crypto.randomUUID();
      this.sql.exec("UPDATE plugin_runs SET notice_ref=? WHERE run_id=?",ref,run.run_id);
      report_url=row.origin+"/#plugin-report="+ref;
    }
    const clean=s=>String(s).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g," ").slice(0,64);
    const name=clean(node.name);
    const title=m.id==="featherprobe-media"?"流媒体检测":
      m.id==="featherprobe-load"?(m.version==="0.1.0"?"系统负载快照":"系统性能诊断"):
      m.id===tcpRoute.id?"TCP 回程线路检测":m.id===trinet.id?"全国三网质量":
      m.id==="featherprobe-benchmark"?"硬件测评":m.id==="featherprobe-backtrace"?"回程线路检测":
      m.id==="featherprobe-trace"?"HTTPS 路由跟踪":m.id==="featherprobe-docker"?"Docker 容器监控":
      m.id==="featherprobe-security"?"安全巡检":m.id==="featherprobe-ipquality"?"IP 质量检测":m.id;
    const message=["FeatherProbe · "+labels[event],name+" · "+title,new Date(now).toISOString(),
      summary,report_url && "登录查看报告 "+report_url].filter(Boolean).join("\n");
    const data={event:"plugin_"+event,server_id:row.server,server_name:name,plugin:m.id,version:m.version,
      ts:now,trigger:run.trigger,message,...(report_url && {report_url})};
    this.hub.ctx.waitUntil(this.deliver(row,config,data));
  }

  async deliver(row,config,event) {
    const available=channels(this.hub);
    const result={at:event.ts};
    await Promise.all(config.channels.map(async channel=>{
      if (!available[channel]) { result[channel]="disabled"; return; }
      try {
        const sent=await this.hub.sendAlert(event,channel);
        result[channel]=sent[channel] || "delivery_failed";
      } catch { result[channel]="delivery_failed"; }
    }));
    // A late external request must not overwrite a new rule or newer result.
    this.sql.exec(`UPDATE plugin_automation SET last_delivery=? WHERE server=? AND plugin=? AND revision=?
      AND (last_delivery IS NULL OR json_extract(last_delivery,'$.at')<=?)`,
      JSON.stringify(result),row.server,row.plugin,row.revision,event.ts);
  }

  notice(ref) {
    const row=this.sql.exec(`SELECT server_id,plugin,run_id,version,descriptor_sha256 FROM plugin_runs
      WHERE notice_ref=? AND status='succeeded' AND trigger<>'manage' AND created_at>?`,
      ref,Date.now()-7*24*60*MINUTE).toArray()[0];
    const node=row && this.hub.serverRow(row.server_id);
    const m=node && this.store.installed(row.plugin,node);
    if (!m || !matches(row,m)) return fail("run_not_found",404);
    return reply({server_id:row.server_id,plugin:row.plugin,run_id:row.run_id});
  }
}
