// The Hub owns challenges. Only the public start code travels via Telegram.
// Browser proofs, credentials and session identifiers must never reach chat.
import { isSummaryAction, sshSummary, summaryRelease } from "./plugin-contract.js";

const WEBHOOK = "/api/telegram/webhook";
const BOT_TOKEN = /^[1-9]\d{0,18}:[A-Za-z0-9_-]{6,128}$/;
const START = /^\/start ([A-Za-z0-9_-]{32})$/;
const DECISION = /^(ok|no):([A-Za-z0-9_-]{32})$/;

export function validBotToken(value) {
  return typeof value === "string" && BOT_TOKEN.test(value);
}

function botEndpoint(env, origin) {
  const panel = new URL(origin);
  const loopback = u => ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (env.TG_API_BASE && loopback(panel)) {
    const mock = new URL(env.TG_API_BASE);
    if (!loopback(mock) || !["http:", "https:"].includes(mock.protocol)) {
      throw new Error("telegram_unavailable");
    }
    return mock.origin;
  }
  if (panel.protocol !== "https:") throw new Error("https_required");
  return "https://api.telegram.org";
}

async function call(env, origin, token, method, data = {}) {
  if (!validBotToken(token)) throw new Error("invalid_bot_token");
  const base = botEndpoint(env, origin);
  // Never propagate fetch exceptions or Telegram error descriptions. They may
  // include a URL containing the bot token.
  let response, result;
  try {
    response = await fetch(`${base}/bot${token}/${method}`, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(7000),
      headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    });
    result = await response.json();
  } catch { /* report only a local error code */ }
  if (response?.ok && result?.ok === true) return result.result;
  if (method === "editMessageText" && response?.status === 400) {
    // Replaying an already applied edit is harmless. Only a definite failure
    // to edit this specific message can justify a new chat message.
    const description = result?.description || "";
    if (/message is not modified/i.test(description)) return true;
    if (/message to edit not found|message can(?:'t|not) be edited/i.test(description)) {
      throw new Error("approval_not_editable");
    }
  }
  const invalidToken = [401, 404].includes(response?.status);
  const error = new Error(method === "sendMessage" ? "telegram_send_failed" :
    invalidToken ? "invalid_bot_token" : "telegram_unavailable");
  const retryAfter = result?.parameters?.retry_after;
  if (response?.status === 429 && Number.isSafeInteger(retryAfter) && retryAfter > 0) {
    error.retryAfter = retryAfter;
  }
  // A timed-out send may have succeeded. Replaying a text edit is safe,
  // but never risk duplicating a fallback message after an uncertain reply.
  if (method === "sendMessage" && response?.status !== 429) error.retryable = false;
  throw error;
}

export async function registerBot(env, origin, token, secret) {
  const me = await call(env, origin, token, "getMe");
  if (me?.is_bot !== true || typeof me.username !== "string" || !/^[A-Za-z0-9_]{1,32}$/.test(me.username)) {
    throw new Error("invalid_bot_token");
  }
  const hook = await call(env, origin, token, "getWebhookInfo");
  if (typeof hook?.url !== "string") throw new Error("telegram_unavailable");
  const url = origin + WEBHOOK;
  if (hook.url && hook.url !== url) throw new Error("webhook_conflict");
  await call(env, origin, token, "setWebhook", {
    url, secret_token: secret, allowed_updates: ["message", "callback_query"],
  });
  return me.username;
}

export async function unregisterBot(env, origin, token) {
  const hook = await call(env, origin, token, "getWebhookInfo");
  if (hook?.url === origin + WEBHOOK) await call(env, origin, token, "deleteWebhook");
}

const actions = {
  bind: ["绑定 Telegram", "确认绑定", "绑定后可使用此账号登录面板并批准终端访问。"],
  login: ["登录管理面板", "确认登录", "确认后发起请求的浏览器将获得管理员权限。"],
  uninstall: ["彻底卸载探针", "确认卸载", "停止并移除探针、配置、受管插件和采集器。清理成功后永久删除面板节点、历史指标、告警和插件报告，撤销分享链接。保留审计日志和自管文件。"],
  enable: ["开启终端权限", "确认开启", "此服务器将开启终端权限。当前登录可连接终端并执行命令。"],
  terminal: ["连接终端", "授权连接", "允许当前登录连接该服务器的终端并执行命令。"],
  disable: ["关闭 Telegram 验证", "确认关闭", "关闭后此账号将无法扫码登录或批准终端访问。"],
  totp: ["设置验证器", "确认设置", "允许当前登录绑定新的两步验证器。"],
  audit: ["查看完整 IP", "允许查看", "仅允许当前登录查看这一条审计记录的完整来源 IP。"],
  revoke: ["强制设备下线", "确认下线", "将撤销目标登录及其终端授权，并断开该登录的所有浏览器连接。"],
  archive: ["管理 R2 审计归档", "确认操作", "仅授权本次归档操作。"],
};
const archiveActions = { enable:"开启自动归档", disable:"关闭自动归档", run:"立即归档" };
const pluginActions = {
  [sshSummary.action]: {
    prompt:["高级权限 · SSH 登录失败统计", "仅授权本次统计",
      "读取当前 auth.log 或 secure 文件末尾最多 1 MiB，仅汇总 Failed password 和 Failed publickey 行数。原始日志留在节点。"],
    verb:"统计", success:"统计成功，结果仅在发起请求的面板会话中显示。",
  },
  [sshSummary.installAction]: {
    prompt:["插件商店 · 安装 SSH 统计采集器", "确认安装",
      "Agent 将从 FeatherProbe 官方 GitHub 仓库下载采集器，校验通过后安装。系统性能诊断和安全巡检共用此采集器。本次不读取日志，每次统计都需要单独验证。"],
    verb:"安装", success:"采集器安装成功。请在服务器页单独验证后发起统计。",
  },
  [sshSummary.removeAction]: {
    prompt:["插件商店 · 卸载 SSH 统计采集器", "确认卸载",
      "卸载此节点由商店管理的共享采集器后，系统性能诊断和安全巡检都将无法再通过它统计 SSH 登录失败次数。两个插件和原始日志均保留。本次不读取日志。"],
    verb:"卸载", success:"共享采集器卸载成功。两个插件和原始日志均保留。",
  },
};

function pluginAction(row) {
  if (row.purpose !== "plugin") return;
  // Before the store supported collector management, pending receipts
  // carried an empty target and could only refer to a read.
  const action = row.action_target === "" ? sshSummary.action : row.action_target;
  if (isSummaryAction(action)) return pluginActions[action];
}

// Server names are supplied by the panel. Keep each value on a single line
// and prevent it from changing the reading direction of the approval text.
function line(value) {
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 100);
}

function messageId(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function approvalTarget({ purpose, server, server_name, audit_id, action_target, plugin }, device) {
  if (server) {
    const lines = [`服务器  ${line(server_name)}`, `节点 ID  ${line(server)}`];
    if (purpose === "uninstall")
      lines.push(action_target?.startsWith("remote") ? "执行方式  在线远程卸载" : "执行方式  在独立 SSH 中手动执行");
    if (["enable","terminal"].includes(purpose) && ["12","24"].includes(action_target))
      lines.push(`连接授权  最长 ${action_target} 小时，随当前登录失效`);
    if (purpose === "plugin") {
      const release = summaryRelease(plugin);
      if (release) {
        const name = release.id === "featherprobe-security" ? "安全巡检" : "系统性能诊断";
        const scope = action_target === sshSummary.action ? "仅本次只读" : "共享 SSH 统计采集器";
        lines.push(`插件  ${name} v${release.version} · ${scope}`);
      }
    }
    return lines;
  }
  if (purpose === "audit") return [`审计记录  #${audit_id}`];
  if (purpose === "archive") return [`操作  ${archiveActions[action_target]}`];
  if (purpose !== "revoke") return [];
  if (action_target === "others") return ["目标  除当前登录以外的所有设备"];
  if (!device) return ["目标  所选设备"];
  const lines = [`目标  ${line(device.name || "未知设备")} · ${line(device.ip || "未知网络")}`];
  if (device.created_at) lines.push(`登录时间  ${new Date(device.created_at).toISOString()}`);
  return lines;
}

export async function sendApproval(env, config, challenge) {
  const { code, purpose, origin, server_id, match, device } = challenge;
  const [title, label, detail] = pluginAction(challenge)?.prompt ?? actions[purpose];
  const text = [
    `FeatherProbe · ${title}`,
    `面板  ${origin}`,
    ...approvalTarget({ ...challenge, server:server_id }, device),
    `核对码  ${match}`,
    detail,
    "请仅在本人发起且核对码一致时确认。若非本人操作，请拒绝。",
  ].join("\n");
  const sent = await call(env, config.origin, config.token, "sendMessage", {
    chat_id: config.user_id, text, link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[
      { text: label, callback_data: `ok:${code}` },
      { text: "拒绝", callback_data: `no:${code}` },
    ]] },
  });
  return messageId(sent?.message_id);
}

const failureReasons = {
  archive_not_configured: "请检查 R2 存储桶和归档密钥。",
  archive_disabled: "请先启用自动归档。",
  archive_busy: "另一个归档任务正在执行。",
  archive_failed: "请在面板查看归档状态。",
  device_not_found: "目标登录已失效。",
  terminal_disabled: "该节点的终端权限已关闭。",
  server_not_found: "该节点已不存在。",
  audit_not_found: "该审计记录已不存在。",
  unauthorized: "登录已失效。",
  invalid_password: "管理员口令验证失败。",
  invalid_proof: "授权已失效。",
  verification_failed: "身份验证失败。",
  rate_limited: "请求过于频繁，请稍后重试。",
};

const pluginFailures = {
  unavailable:"节点没有可用的认证日志。",
  policy_denied:"节点未允许这项操作。",
  download_failed:"节点无法下载采集器，请检查网络后重试。",
  verification_failed:"节点校验未通过。",
  rate_limited:"请求过于频繁，请稍后重试。",
  timeout:"等待节点返回结果超时，请在面板核对状态。",
  cancelled:"操作已取消。",
  offline:"节点已离线。",
  busy:"节点正在运行其他任务。",
  server_deleted:"该节点已删除。",
};

function approvalResult(row, status, details, plugin) {
  if (row.purpose === "uninstall") {
    if (status === "running") return row.action_target === "manual"
      ? "已签发一次性卸载命令，等待你在 VPS 执行。" : "已发起卸载，等待节点确认清理结果。";
    if (status === "success") return "节点已确认卸载成功，面板记录已移除。";
    if (status === "expired") return "请求已过期，未确认清理成功，面板记录已保留。";
    if (status === "failed") return "未能确认卸载成功，面板记录已保留。请检查 VPS 和面板任务状态。";
  }
  switch (status) {
    case "approved": return "已确认，等待面板执行。";
    case "denied": return "已拒绝。";
    case "cancelled": return "请求已取消。";
    case "expired": return "请求已过期，请在面板重新发起。";
    case "setup": return "已授权，请在面板输入动态码，完成验证器绑定。";
    case "queued": return "归档任务已排队，等待执行。";
    case "running": return plugin ? `已授权，正在${plugin.verb}，等待节点返回结果。` : "";
    case "paused": return "归档任务已暂停。";
    case "failed": {
      if (plugin && row.action_target && row.action_target !== sshSummary.action &&
          ["timeout","offline"].includes(details.reason))
        return `尚未确认${plugin.verb}结果。请在节点在线时查看插件商店中的安装状态。`;
      if (plugin) return plugin.verb + "失败。" +
        (Object.hasOwn(pluginFailures, details.reason) ? pluginFailures[details.reason] : "请在面板查看任务状态。");
      const title = row.purpose === "archive" ? "归档失败。" : "操作失败。";
      const reason = Object.hasOwn(failureReasons, details.reason) ? failureReasons[details.reason] : "";
      return title + reason + (details.retrying ? "系统将自动重试。" : "");
    }
    case "success": break;
    default: return "";
  }

  switch (row.purpose) {
    case "bind": return "Telegram 绑定成功。";
    case "login": return "登录成功，发起请求的浏览器已获得面板访问权限。";
    case "enable":
    case "terminal": {
      const result = row.purpose === "enable" ? "终端权限已开启。" : "终端连接授权成功。";
      if (!Number.isSafeInteger(details.grant_expires_at)) return result;
      const until = new Date(details.grant_expires_at).toISOString().slice(0,19).replace("T"," ");
      return result + "\n授权截止  " + until + " UTC";
    }
    case "disable": return "已关闭 Telegram 验证。" +
      (details.webhook_removed === false ? "请检查 Bot 的 Webhook 是否已移除。" : "");
    case "totp": return "验证器绑定成功。";
    case "audit": return "已向面板返回完整 IP。";
    case "plugin": return plugin.success;
    case "revoke": return Number.isSafeInteger(details.revoked)
      ? `已下线 ${details.revoked} 个登录会话。` : "设备下线操作已完成。";
    case "archive":
      if (row.action_target === "disable") return "已停用自动归档，已有文件仍保留。";
      if (Number.isSafeInteger(details.rows) && Number.isSafeInteger(details.files)) {
        return `归档已完成，共 ${details.rows} 条日志，${details.files} 个文件。`;
      }
      return row.action_target === "enable" ? "已启用自动归档。" : "归档已完成。";
    default: return "";
  }
}

export async function updateApproval(env, config, row, status, details = {}) {
  const id = messageId(row.message_id);
  const plugin = pluginAction(row);
  if (!id || (!plugin && !Object.hasOwn(actions, row.purpose))) return;
  const result = approvalResult(row, status, details, plugin);
  if (!result) return;
  // Construct the receipt from known fields. Never copy a webhook message,
  // a browser response, a raw error or a device identifier into Telegram.
  const text = [
    `FeatherProbe · ${(plugin?.prompt ?? actions[row.purpose])[0]}`,
    result,
    `面板  ${config.origin}`,
    ...approvalTarget(row),
    `核对码  ${row.match_code}`,
  ].join("\n");
  const data = { chat_id: config.user_id, text, link_preview_options: { is_disabled:true } };
  try {
    await call(env, config.origin, config.token, "editMessageText", {
      ...data, message_id: id, reply_markup: { inline_keyboard: [] },
    });
  } catch (error) {
    if (error.message !== "approval_not_editable") throw error;
    if (details.retrying || !["success","failed","denied","expired","cancelled"].includes(status)) return;
    await call(env, config.origin, config.token, "sendMessage", data);
  }
}

export async function sendLoginAlert(env, target, { time, device, country, region, ip, signals }) {
  const reasons = [signals.new_device && "新设备", signals.new_region && "新地区",
    signals.source_changed && "扫码申请和登录来源不同"].filter(Boolean);
  const text = [
    "FeatherProbe · 登录安全提醒",
    `检测到登录  ${reasons.join("、")}`,
    `时间  ${new Date(time).toISOString()}`,
    `设备  ${line(device || "未知设备")}`,
    `来源  ${line([country,region,ip].filter(Boolean).join(" · ") || "未知网络")}`,
    "若非本人登录，请尽快在面板中将陌生设备下线并检查账号安全。",
  ].join("\n");
  const cfg = target.source === "alerts" && env.ALERT_TG_API_BASE ? { TG_API_BASE:env.ALERT_TG_API_BASE } : env;
  await call(cfg, target.origin, target.token, "sendMessage", {
    chat_id:target.user_id, text, link_preview_options:{is_disabled:true},
  });
}

function matchesSecret(received, expected) {
  if (!received || !expected || received.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= received.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

export async function handleWebhook(env, request, config, { find, decide, claim, sent, fail }) {
  if (!matchesSecret(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), config?.secret)) {
    return new Response("Forbidden", { status: 403 });
  }
  // Acknowledge irrelevant updates so Telegram does not redeliver them.
  const ack = () => new Response("ok");
  const update = await request.json().catch(() => null);
  const callback = update?.callback_query;
  const message = callback ? callback.message : update?.message;
  const actor = callback ? callback.from : message?.from;
  if (message?.chat?.type !== "private" || actor?.is_bot ||
      !Number.isSafeInteger(actor?.id) || actor.id !== message.chat.id ||
      String(actor.id) !== config.user_id) return ack();

  if (!callback) {
    const code = typeof message.text === "string" && START.exec(message.text)?.[1];
    const challenge = code && !message.forward_origin && find(code);
    if (challenge && ["bind", "login"].includes(challenge.purpose) && claim(code)) {
      // Claim synchronously before awaiting Bot API I/O. Duplicate /start
      // deliveries cannot send additional approvals for this challenge.
      await sendApproval(env, config, challenge).then(id => sent?.(code, id), () => fail(code));
    }
    return ack();
  }

  const decision = typeof callback.data === "string" && DECISION.exec(callback.data);
  if (!decision || !callback.id || typeof callback.id !== "string") return ack();
  const approved = decision[1] === "ok";
  // The Hub atomically checks expiry, binding, sent and pending state.
  const changed = decide(decision[2], approved, messageId(message.message_id));
  await call(env, config.origin, config.token, "answerCallbackQuery", {
    callback_query_id: callback.id,
    text: changed ? (approved ? "已确认，等待面板执行" : "已拒绝") : "请求已过期或已处理",
  }).catch(() => {});
  return ack();
}
