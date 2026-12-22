// Shared by the project console and the self-hosted panel. Never accept a URL
// as an installation identifier, even if its hostname could be extracted.
export function domainName(value) {
  if (typeof value !== "string" || value.length > 254 ||
      !/^[\p{L}\p{N}\p{M}.-]+$/u.test(value)) return null;
  try {
    const host = new URL("https://" + value).hostname.replace(/\.$/, "");
    const parts = host.split(".");
    if (host.length > 253 || parts.length < 2 ||
        parts.some(p => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p)) ||
        !/^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(parts.at(-1)) ||
        /\.(?:localhost|local|internal|lan|home|test|invalid|onion|arpa|example)$/.test(host)) return null;
    return host;
  } catch { return null; }
}

export function publicLink(value) {
  if (typeof value !== "string" || value.length > 1024 || !/^https:\/\//i.test(value) ||
      /[\s\\]/.test(value)) return null;
  try {
    const u = new URL(value);
    return !u.username && !u.password && domainName(u.hostname) && u.href.length <= 1024 ? u.href : null;
  } catch { return null; }
}

export function version(value) {
  return typeof value === "string" && /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(value);
}

export function compareVersions(a, b) {
  const left = a.split("."), right = b.split(".");
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function content(raw) {
  if (!raw || !["ad", "notice", "release"].includes(raw.kind)) throw Error("请选择内容类型");
  const {kind, target} = raw;
  const release = kind === "release";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (!title || title.length > 60) throw Error("标题需填写 1 至 60 个字符");
  if (text.length > (release ? 1200 : 160)) throw Error("正文过长");
  const link = kind === "notice" && !raw.link ? "" : publicLink(raw.link);
  if (link === null) throw Error("请填写有效的公开 HTTPS 链接");
  const item = {kind, title, text, link};
  if (release) {
    if (!["panel", "agent"].includes(target) || !version(raw.version))
      throw Error("请选择组件，并填写三段式版本号，如 1.2.0");
    if (!text) throw Error("请填写更新说明");
    return {...item, target, version:raw.version};
  }
  if (kind === "ad") {
    if (!["overview", "plugins"].includes(target)) throw Error("请选择广告位置");
    item.target = target;
  }
  const {start, end} = raw;
  for (const time of [start, end]) {
    if (time !== null && (!Number.isSafeInteger(time) || time <= 0 || time > 253402300799999))
      throw Error("时间无效");
  }
  if (start && end && end <= start) throw Error("结束时间须晚于开始时间");
  return {...item, start, end};
}

export function active(item, now) {
  return item.enabled && (!item.start || item.start <= now) && (!item.end || item.end > now);
}

// Input ordered by most recently edited first. A lower version never supersedes
// a higher published version, even if its notes were edited later.
export function published(items, now) {
  const selected = new Map();
  for (const item of items) {
    if (!active(item, now)) continue;
    const key = item.kind + "/" + item.target, previous = selected.get(key);
    if (!previous || (item.kind === "release" && compareVersions(item.version, previous.version) > 0))
      selected.set(key, item);
  }
  return [...selected.values()];
}

export function validKey(key) {
  return typeof key === "string" && /^[\x21-\x7e]{32,256}$/.test(key);
}

// Cap both declared and streamed data. Never log or reflect a rejected body.
export async function readJson(message, limit) {
  if (!message.body || Number(message.headers.get("content-length")) > limit) throw Error("invalid body");
  const reader = message.body.getReader(), decoder = new TextDecoder("utf-8", {fatal:true});
  let data = "", size = 0;
  while (true) {
    const {value, done} = await reader.read();
    if (done) break;
    if ((size += value.byteLength) > limit) {
      await reader.cancel();
      throw Error("invalid body");
    }
    data += decoder.decode(value, {stream:true});
  }
  return JSON.parse(data + decoder.decode());
}
