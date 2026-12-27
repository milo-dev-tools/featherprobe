import {diskWriteBudget} from "./benchmark-confirmations.js";

const integer = (n,min,max) => Number.isSafeInteger(n) && n >= min && n <= max;
const missing = r => r.value === null && r.status === "unavailable";
const skipped = r => missing(r) && r.note === "not_selected";

// A benchmark report must describe the authorized selection. In particular,
// reject unsolicited throughput samples and impossible transfer amounts.
export function validBenchmark(rows, params, kinds, advanced, deep) {
  const fixed = deep ? 35 : advanced ? 30 : 18;
  if (!Array.isArray(params?.items) ||
      rows.length < fixed || !rows.slice(0,fixed).every((r,i) => r.rank === 0 && r.kind === kinds[i])) return false;
  if (advanced && !validHardware(rows,params)) return false;
  if (deep && !validDeep(rows,params)) return false;
  if (!params.items.includes("network")) return rows.length === fixed && rows.slice(9,18).every(skipped);
  if (!integer(params.network_mib,10,500) || (params.items.length === 1 && !skipped(rows[5]))) return false;
  const max = params.network_mib * 524288;
  const family = rows[17].value;
  if (family !== null && (![4,6].includes(family) || (params.ip !== "auto" && String(family) !== params.ip))) return false;
  let i = fixed;
  for (const [j,kind] of ["download_sample","upload_sample"].entries()) {
    const bytes = rows[15+j].value;
    if (!integer(bytes,0,max)) return false;
    let count = 0, peak = null;
    while (rows[i]?.kind === kind) {
      const {rank,value,status} = rows[i++];
      if (rank !== ++count || value === null || status !== "ok") return false;
      peak = Math.max(peak ?? 0,value);
    }
    if (peak !== rows[11+j].value || (count === 0) !== (rows[9+j].value === null) ||
        (count > 0 && (!bytes || family === null))) return false;
  }
  return i === rows.length;
}

// The main thread participates in the parallel phase. A refused worker
// cannot turn into a smaller, apparently successful test. Memory phases are
// sequential, so a timeout can only leave a prefix of completed measurements.
function validDeep(rows,{items,cpu_threads:threads,memory_mode:mode}) {
  if (!integer(threads,1,4) || !["copy","deep"].includes(mode)) return false;
  const [count,ops,...memory] = rows.slice(30,35);
  const measured = (r,unit) => r.status === "ok" && r.value > 0 && r.note === unit;
  if (threads === 1) {
    if (!skipped(count) || !skipped(ops)) return false;
  } else if (!items.includes("cpu")) return false;
  else if (missing(count)) {
    if (!["affinity_unknown","insufficient_cpus","thread_unavailable","timeout"].includes(count.note) ||
        !missing(ops) || ops.note !== count.note) return false;
  } else if (!measured(count,"threads") || count.value !== threads || !measured(ops,"ops/s") ||
             !(rows[1].value > 0)) return false;
  if (mode === "copy") return memory.every(skipped);
  if (!items.includes("memory")) return false;
  if (memory[0].note === "alloc_failed") return memory.every(r=>missing(r) && r.note === "alloc_failed");
  let timedOut = false;
  return memory.every((r,i) => {
    if (missing(r) && r.note === "timeout") timedOut = true;
    return timedOut ? missing(r) && r.note === "timeout" : measured(r,i === 2 ? "ns" : "MiB/s");
  });
}

function validRandom([count,iops,p95,p99],write) {
  if (!integer(count.value,0,4096)) return false;
  const metrics = [iops,p95,p99];
  if (count.status === "ok") {
    if (count.value !== 4096 || count.note !== "ops" || iops.note !== "IOPS" ||
        p95.note !== "us" || p99.note !== "us") return false;
  } else {
    const reasons = write ? ["timeout","write_failed","sync_failed"] : ["timeout","read_failed"];
    if (count.status !== "partial" || !reasons.includes(count.note) ||
        !metrics.every(r => r.note === count.note)) return false;
  }
  if (!count.value) return metrics.every(missing);
  return metrics.every(r => r.value !== null && r.status === count.status) &&
    iops.value > 0 && p95.value <= p99.value;
}

// The contract pins the order of all 30 summary rows. A short write may
// add bytes without adding a completed 4 KiB operation, at most once.
function validHardware(rows,params) {
  const {items,disk_mode:mode,disk_mib:mib} = params;
  if (!integer(mib,16,256) || !["sequential","random4k","both"].includes(mode)) return false;
  const [cpu,ops,mem,write,read,score,,,file] = rows;
  const [quota,fs,io,written,...random] = rows.slice(18,30);
  if (missing(quota) ? !["unknown","no_limit"].includes(quota.note)
    : quota.status !== "ok" || quota.note !== "limited" || !(quota.value > 0)) return false;
  const disk = items.includes("disk"), seq = disk && mode !== "random4k";
  const selected = (r,on) => on ? r.note !== "not_selected" &&
    (missing(r) || (r.status === "ok" && r.value !== null)) : skipped(r);
  if (!selected(cpu,items.includes("cpu")) || !selected(ops,items.includes("cpu")) ||
      missing(cpu) !== missing(ops) || !selected(mem,items.includes("memory")) ||
      !selected(write,seq) || !selected(read,seq) || (missing(write) && !missing(read))) return false;
  const scored = [cpu,mem,...(fs.value === 1 ? [] : [write,read])].filter(r=>!missing(r)).length;
  if (scored === 0) {
    if (!missing(score)) return false;
  } else if (score.value === null || score.status !== (scored === 4 ? "ok" : "partial")) return false;
  if (!disk) return [file,fs,io,written,...random].every(skipped);
  const flag = (r,off,on) => r.status === "ok" &&
    ((r.value === 0 && r.note === off) || (r.value === 1 && r.note === on));
  if (!flag(fs,"other","tmpfs") && !(missing(fs) && fs.note === "unknown")) return false;
  const limit = diskWriteBudget(params), initial = mib*1048576;
  if (!integer(written.value,0,limit)) return false;
  if (written.status === "ok") {
    if (written.value !== limit || written.note !== "bytes") return false;
  } else if (written.status !== "partial" || !written.note || ["not_selected","bytes"].includes(written.note)) return false;
  if (file.status === "ok") {
    if (file.value !== mib || written.value < initial) return false;
  } else if (file.status === "partial") {
    if (file.value === null || file.value > mib) return false;
  } else if (!missing(file) || file.note === "not_selected") return false;
  if (!missing(write) && (file.value !== mib || written.value < initial)) return false;
  if (mode === "sequential") return skipped(io) && random.every(skipped) &&
    (written.status === "ok" ? file.status === "ok" && !missing(read) : file.status !== "ok");
  if (missing(io)) return file.status !== "ok" && written.status === "partial" &&
    written.value <= initial && io.note === written.note && random.every(r => missing(r) && r.note === io.note);
  if (!flag(io,"buffered","direct") || (fs.value === 1 && io.value === 1) ||
      file.value !== mib || (seq && missing(read)) || !validRandom(random.slice(0,4),false) ||
      !validRandom(random.slice(4),true)) return false;
  const writeOps = random[4];
  const extra = written.value - initial - writeOps.value*4096;
  return written.status === writeOps.status && extra >= 0 && extra < 4096 &&
    (written.status === "ok" || written.note === writeOps.note);
}
