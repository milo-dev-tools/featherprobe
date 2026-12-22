// Only evaluated on reports accepted by PluginStore. Never interpolate row
// text, arbitrary enum values or even a descriptor's labels in outbound text.
import { benchmark, sshSummary } from "./plugin-contract.js";

const media = "nodepulse-media";
const services = { netflix:"Netflix", disneyplus:"Disney+", youtube_premium:"YouTube Premium",
  prime_video:"Prime Video", hbo_max:"HBO Max", spotify:"Spotify", tiktok:"TikTok",
  chatgpt:"ChatGPT", claude:"Claude", gemini:"Gemini" };
const mediaStatus = { reachable:"可达", restricted:"受限", unknown:"无法确认", network_error:"网络异常" };
const routes = new Set(["nodepulse-trace","nodepulse-backtrace"]);
const routeStatus = { reached:"已到达", hop:"达到跳数上限", timeout:"末跳超时", unreachable:"不可达",
  refused:"连接被拒绝", unavailable:"不可用", unknown:"无法确认" };
const groups = { cpu_score:"cpu", cpu_ops:"cpu", memory_mib_s:"memory", disk_write_mib_s:"disk",
  disk_read_mib_s:"disk", disk_file_mib:"disk" };
// Only measurements also present in summary mode. PID, rankings, process
// visibility/truncation and unselected benchmark tests never inform a rule.
const systemMetrics = {
  cores:"逻辑核心数", load1:"1 分钟负载", load5:"5 分钟负载", load15:"15 分钟负载",
  cpu_busy:"CPU 忙碌率（%）", iowait:"I/O 等待（%）", steal:"CPU 抢占（%）",
  mem_total_mib:"总内存（MiB）", mem_available_mib:"可用内存（MiB）",
  swap_total_mib:"总交换空间（MiB）", swap_free_mib:"可用交换空间（MiB）",
  read_mib_s:"读取（MiB/s）", write_mib_s:"写入（MiB/s）", swap_in_mib_s:"换入（MiB/s）", swap_out_mib_s:"换出（MiB/s）",
  cpu_psi:"CPU 压力（%）", io_psi:"I/O 压力（%）", mem_psi:"内存压力（%）", running:"运行中任务", blocked:"阻塞任务",
};
const testMetrics = {
  cpu_score:"CPU 单核分", cpu_ops:"CPU 运算（ops/s）", memory_mib_s:"内存带宽（MiB/s）",
  disk_write_mib_s:"磁盘写入（MiB/s）", disk_read_mib_s:"磁盘读取（MiB/s）", disk_file_mib:"临时文件（MiB）",
  total_score:"综合分", cores:systemMetrics.cores, mem_total_mib:systemMetrics.mem_total_mib,
};
const diagnostic = m => m.id === sshSummary.id && !!m.report.fields.kind;
const statusViews = m => m.views.filter(v => v.type === "status");
const ops = {gt:(v,t)=>v>t, gte:(v,t)=>v>=t, lt:(v,t)=>v<t, lte:(v,t)=>v<=t};
const exact = (obj,keys) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj,k));

export function ruleOptions(m) {
  if (m.id === media) return {
    status:true, fields:[{key:"elapsed_ms",label:"响应时间",unit:"ms",minimum:0,maximum:Number.MAX_SAFE_INTEGER}],
    selectors:[{key:"service",label:"服务",choices:Object.keys(services)}],
  };
  const fields = [], selectors = [];
  for (const [key,f] of Object.entries(m.report.fields)) {
    if (m.report.row_key.includes(key)) {
      if (f.type !== "enum") continue;
      const metrics = diagnostic(m) ? systemMetrics : m.id === benchmark.id ? testMetrics : null;
      const choices = metrics ? f.choices.filter(k => Object.hasOwn(metrics,k)) : f.choices;
      const labels = metrics && Object.fromEntries(choices.map(k=>[k,metrics[k]]));
      selectors.push({key,label:f.label,choices,...(labels && {labels})});
    } else if (["number","integer"].includes(f.type) && !["pid","asn","rank"].includes(key)) {
      fields.push({key,label:f.label,minimum:f.minimum,maximum:f.maximum,...(f.unit && {unit:f.unit})});
    }
  }
  return {fields,selectors,status:routes.has(m.id) || statusViews(m).length > 0};
}

export function validRule(m,rule) {
  if (rule === null) return true;
  if (!exact(rule,["field","op","value","match"]) || typeof rule.op !== "string" ||
      !Object.hasOwn(ops,rule.op) || !Number.isFinite(rule.value)) return false;
  const {fields,selectors} = ruleOptions(m);
  const f = fields.find(item => item.key === rule.field);
  if (!f || rule.value < f.minimum || rule.value > f.maximum) return false;
  // Comparing, for example, memory sizes and CPU percentages against the
  // same threshold makes a rule permanently active.
  const {match} = rule;
  if (match === null) return !(diagnostic(m) || m.id === benchmark.id);
  return exact(match,["key","value"]) &&
    selectors.some(s => s.key === match.key && s.choices.includes(match.value));
}

// The caller scopes the baseline to one node, verified release, rule and
// normalized parameter set. An empty/unknown reading cannot clear an alarm.
function unknown(previous,summary) {
  return {state:previous,abnormal:false,recovered:false,changed:false,summary};
}
function result(previous,abnormal,marks,summary) {
  return {state:{abnormal,marks},abnormal,summary,
    changed:!!previous && previous.marks !== marks,
    recovered:!!previous?.abnormal && !abnormal};
}

function threshold(m,rows,rule,previous) {
  const {field,match,value,op} = rule;
  let count = 0, hits = 0;
  for (const row of rows) {
    if ((match && row[match.key] !== match.value) || !Number.isFinite(row[field])) continue;
    count++;
    if (ops[op](row[field],value)) hits++;
  }
  if (!count) return unknown(previous,"没有可用于判断阈值的读数");
  const condition = ({gt:">",gte:"≥",lt:"<",lte:"≤"})[op] + " " + value;
  const metric = diagnostic(m) ? systemMetrics[match.value] : m.id === benchmark.id ? testMetrics[match.value] :
    routes.has(m.id) ? "往返延迟（ms）" : m.id === media ?
      (match ? services[match.value] + " " : "") + "响应时间（ms）" : "检测指标";
  const summary = metric + " " + condition + (hits ? `，${hits}/${count} 项触发` : "，未触发");
  // A threshold changes state only on a crossing, not on every new reading.
  return result(previous,hits > 0,hits > 0 ? "1" : "0",summary);
}

function mediaResult(rows,previous) {
  const names = Object.keys(services), codes = Object.keys(mediaStatus);
  const marks = Array(names.length*2).fill("-");
  const changes = [], alerts = [];
  for (const row of rows) {
    const index = names.indexOf(row.service), code = codes.indexOf(row.status);
    if (index < 0 || code < 0 || ![4,6].includes(row.ip_version)) continue;
    const slot = index*2 + (row.ip_version === 6 ? 1 : 0);
    const before = codes[previous?.marks?.[slot]];
    marks[slot] = String(code);
    const label = services[row.service] + " IPv" + row.ip_version;
    const now = mediaStatus[row.status];
    if (before && before !== row.status) changes.push(`${label} ${mediaStatus[before]} → ${now}`);
    if (row.status !== "reachable") alerts.push(`${label} ${now}`);
  }
  const details = changes.length ? changes : alerts;
  const summary = alerts.length ? `${alerts.length}/${rows.length} 项受限、异常或无法确认` : `${rows.length} 项服务检测均可达`;
  return result(previous,alerts.length > 0,marks.join(""),[summary,...details.slice(0,4)].join("\n"));
}

function routeResult(rows,previous) {
  // Intermediate routers often ignore probes. Only the last hop per target
  // determines whether it was reached. Latencies require an explicit rule.
  const last = new Map();
  for (const row of rows) {
    if (row.hop > (last.get(row.target)?.hop ?? 0)) last.set(row.target,row);
  }
  const ends = [...last.keys()].sort().map(key => last.get(key).status);
  const bad = ends.filter(status => status !== "reached");
  const reasons = [...new Set(bad.map(status => routeStatus[status]))];
  const marks = ends.map(status => Object.keys(routeStatus).indexOf(status)).join("");
  return result(previous,bad.length > 0,marks,bad.length ?
    `${bad.length}/${ends.length} 条线路未到达目标（${reasons.join("、")}）` : `${ends.length} 条线路均已到达目标`);
}

function genericResult(m,rows,previous) {
  const views = statusViews(m);
  if (!views.length) return unknown(previous,"检测完成，未配置数值阈值");
  // Use the row key only for ordering. Keep one ordinal per cell, never
  // row identifiers or field contents (at most 512 rows × 7 status views).
  const sorted = rows.map(row => ({row,key:JSON.stringify(m.report.row_key.map(k=>row[k]))}))
    .sort((a,b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  let marks = "", bad = 0, neutral = 0;
  for (const {row} of sorted) {
    for (const view of views) {
      const status = row[view.field];
      const index = m.report.fields[view.field].choices.indexOf(status);
      marks += String.fromCharCode(48 + index);
      if (view.negative.includes(status)) bad++;
      else if (!view.positive.includes(status)) neutral++;
    }
  }
  if (!bad && (!marks || neutral)) return unknown(previous,"状态信息不足，暂时无法判断");
  return result(previous,bad > 0,marks,bad ? `${bad}/${marks.length} 项状态异常` : `${marks.length} 项状态均正常`);
}

export function evaluateReport(m,report,rule,previous = null,params = {}) {
  let rows = report.results;
  if (diagnostic(m)) rows = rows.filter(r => r.rank === 0 && Object.hasOwn(systemMetrics,r.kind));
  if (m.id === benchmark.id) {
    // Disabled tests and the deliberately unmeasured network row are
    // reported as unavailable. A partial total is expected for subsets.
    const items = params.items ?? m.parameters.items.default;
    rows = rows.filter(r => groups[r.kind] ? items.includes(groups[r.kind])
      : !!rule && ["total_score","cores","mem_total_mib"].includes(r.kind));
    if (!rule) {
      const labels = {cpu:"CPU",memory:"内存",disk:"磁盘"};
      const bad = items.filter(item => rows.some(r=>groups[r.kind] === item && r.status !== "ok"));
      return result(previous,bad.length > 0,bad.slice().sort().join(","),
        bad.length ? bad.map(item=>labels[item]).join("、")+"测评结果不完整" : "所选测评项目均已完成");
    }
  }
  if (rule) return threshold(m,rows,rule,previous);
  if (m.id === media) return mediaResult(rows,previous);
  if (routes.has(m.id)) return routeResult(rows,previous);
  return genericResult(m,rows,previous);
}
