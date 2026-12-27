// Export only fields projected by Audit.query. The raw IP and any future
// internal columns must stay out of spreadsheet downloads.
const headings = ["记录 ID", "时间 (UTC)", "最后发生 (UTC)", "次数", "分类", "事件", "结果",
  "操作者", "登录方式", "来源 IP（脱敏）", "国家或地区", "区域", "设备", "服务器 ID",
  "服务器名称", "登录关联 ID", "操作关联 ID", "详情 (JSON)"];

function cell(value) {
  let text = String(value ?? "").replace(/[\x00-\x1f\x7f]/g, " ");
  // Quoting alone does not stop spreadsheet formulas. Check through invisible
  // prefixes, including the full-width operators used by some locales.
  if (/^[\s\p{Cf}]*[=+@＝＋＠－-]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function auditCSV(category, events) {
  const lines = [headings.map(cell).join(",")];
  for (const e of events) {
    lines.push([e.id, new Date(e.ts).toISOString(), new Date(e.last_ts).toISOString(),
      e.count, e.category, e.action, e.status, e.actor, e.method, e.ip, e.country, e.region,
      e.device, e.server_id, e.server_name, e.trace, e.ref, JSON.stringify(e.detail)]
      .map(cell).join(","));
  }
  const date = new Date().toISOString().slice(0, 10);
  return new Response("\ufeff" + lines.join("\r\n") + "\r\n", { headers: {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": 'attachment; filename="FeatherProbe-' + category + '-' + date + '.csv"',
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  } });
}
