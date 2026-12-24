import {mailcheckID} from "./mailcheck.js";
import {netdiagID} from "./netdiag.js";
import {regionSpeedID} from "./regionspeed.js";
// Public trust anchors and release verification shared by the panel and catalog consumers.
import baseline from "./plugin-baseline.json" with {type:"json"};
import {benchmark, trinet, tcpRoute, genericManifest, isDigest, sameStructure, strictTokens} from "./plugin-contract.js";
import {version, compareVersions} from "./project-contract.js";

export const REPO = "milo-dev-tools/featherprobe";
// Only accept the previous repository name in saved metadata. All links
// and network requests go directly to the current repository.
export const LEGACY_REPO = "milo-dev-tools/nodepulse";
export const MEDIA = "nodepulse-media";
const official = new Set([MEDIA,"nodepulse-load","nodepulse-trace","nodepulse-backtrace","nodepulse-docker","nodepulse-security","nodepulse-ipquality",benchmark.id,trinet.id,tcpRoute.id,mailcheckID,netdiagID,regionSpeedID]);
export const officialPlugin = id => official.has(id);
export const COMMUNITY = "milo-dev-tools/featherprobe-plugins";
export const ICON_LIMIT = 16 * 1024;
export const PLATFORMS = ["linux-x86_64","linux-aarch64"];
export const KEYS = {
  generic:"dc0357c784d2df718fc167317965d78d78bece78577b0ec6a4bdeaff2186092d",
  media:"90225cb59e09ac2b413f22d19707ac0658396e464c5c5cef91732534dae1bb73",
};
const encoder = new TextEncoder();
const hexBytes = hex => Uint8Array.from(hex.match(/../g), x => parseInt(x,16));
const keyCache = new Map();
export const releaseTag = p => p.id + "-v" + p.version;
export const releasePage = (p,repo=REPO) => "https://github.com/"+repo+"/releases/tag/"+releaseTag(p);
export function parseTag(tag) {
  if (typeof tag !== "string" || tag.length > 78) return null;
  const m = /^(nodepulse-[a-z][a-z0-9]*(?:-[a-z0-9]+)*)-v([0-9.]+)$/.exec(tag);
  if (!m || m[1].length > 48 || m[1] === "nodepulse-agent" || !version(m[2])) return null;
  return {id:m[1], version:m[2]};
}

export async function sha256(raw) {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(raw));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2,"0")).join("");
}

// The offline publisher validates the SVG subset. Both Workers additionally
// verify the bytes before serving them as an isolated image, never inline HTML.
export async function pluginIconResponse(svg, digest, preview = false) {
  if (!isDigest(digest) || typeof svg !== "string" || !svg || encoder.encode(svg).length > ICON_LIMIT ||
      await sha256(svg) !== digest) return new Response(null,{status:404,headers:{"cache-control":"no-store"}});
  return new Response(svg,{headers:{
    "content-type":"image/svg+xml; charset=utf-8",
    "content-security-policy":"default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'",
    "cross-origin-resource-policy":"same-origin","x-content-type-options":"nosniff",
    "cache-control":preview ? "private, no-store" : "public, max-age=3600, immutable",
  }});
}

async function verify(type, message, signature) {
  if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) throw Error("签名格式无效");
  if (!keyCache.has(type)) keyCache.set(type,crypto.subtle.importKey(
    "raw",hexBytes(KEYS[type]),"Ed25519",false,["verify"]));
  if (!await crypto.subtle.verify("Ed25519",await keyCache.get(type),hexBytes(signature),encoder.encode(message)))
    throw Error("签名不匹配");
}

// The signed sidecar binds the reviewed PR and its author to one immutable
// descriptor. Never grant a community badge based on a free-form author string.
async function provenance(source, plugin, author) {
  const {community_json:raw,community_signature:signature} = source;
  const hasIcon = source.icon_sha256 !== undefined || source.icon_signature !== undefined;
  if (officialPlugin(plugin.id)) {
    if (raw != null || signature != null || hasIcon) throw Error("官方插件不能使用社区凭证");
    return;
  }
  if (typeof raw !== "string" || encoder.encode(raw).length > 2048) throw Error("缺少社区审核凭证");
  await verify("generic","featherprobe-community-v1\n"+raw,signature);
  const proof = JSON.parse(raw);
  const hash = x => typeof x === "string" && /^[0-9a-f]{40}$/.test(x);
  const positive = n => Number.isSafeInteger(n) && n > 0;
  if (!strictTokens(raw) || Object.keys(proof).length !== 12 ||
      proof.repo !== COMMUNITY || !positive(proof.number) || !positive(proof.run_id) ||
      !hash(proof.sha) || !hash(proof.base_sha) || !positive(proof.author_id) ||
      typeof proof.author !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(proof.author) ||
      author !== "@"+proof.author || proof.id !== plugin.id || "nodepulse-"+proof.slug !== plugin.id ||
      typeof proof.slug !== "string" || proof.version !== plugin.version ||
      proof.descriptor_sha256 !== plugin.descriptor_sha256 || typeof proof.reviewed_at !== "string" ||
      new Date(proof.reviewed_at).toISOString() !== proof.reviewed_at) throw Error("社区审核凭证不匹配");
  Object.assign(plugin,{community_json:raw,community_signature:signature,community:proof});
  if (hasIcon) {
    const {icon_sha256,icon_signature} = source;
    if (!isDigest(icon_sha256)) throw Error("插件图标摘要无效");
    await verify("generic",`featherprobe-plugin-icon-v1\n${await sha256(raw)}\n${icon_sha256}\n`,icon_signature);
    Object.assign(plugin,{icon_sha256,icon_signature});
  }
}

function defaultsValid(parameters) {
  return Object.keys(parameters).length <= 16 && Object.values(parameters).every(p => {
    const value = p.default;
    if (p.type === "integer") return Number.isSafeInteger(value) && value >= p.minimum && value <= p.maximum;
    if (p.type === "enum") return p.choices.includes(value);
    return p.type === "enum_list" && Array.isArray(value) && value.length && new Set(value).size === value.length &&
      value.every(v => p.choices.includes(v));
  });
}

function mediaManifest(raw) {
  // v1 signs binaries only. Untrusted metadata may never modify its adapter.
  const {artifacts, version:ver, ...fixed} = raw;
  const {artifacts:ignored, version:old, ...approved} = baseline[0].manifest;
  if (!sameStructure(fixed,approved)) throw Error("Media 清单与已审核的适配器不一致");
  return {...approved,version:ver,artifacts:Object.fromEntries(PLATFORMS.map(p => {
    const a = artifacts[p];
    return [p, {bytes:a.bytes, sha256:a.sha256, signature:a.signature}];
  }))};
}

export async function verifiedRelease(source, tag) {
  const media = !!source.manifest;
  let manifest, meta, descriptor_json = null, descriptor_sha256 = null, descriptor_signature = null;
  if (media) {
    manifest = mediaManifest(source.manifest);
    meta = {description:["0.2.0","0.2.1"].includes(manifest.version)
      ? "按 IPv4 和 IPv6 检测公开页面、地区依据及访问范围。向 Google 公共 DNS 查询所选域名，不验证订阅、播放或对话权限。"
      : "检测流媒体与 AI 服务在当前网络的可用性，支持 IPv4 和 IPv6。",icon:"media",min_agent_version:"0.3.0"};
  } else {
    descriptor_json = source.descriptor_json;
    descriptor_signature = source.descriptor_signature;
    if (typeof descriptor_json !== "string" || encoder.encode(descriptor_json).length > 32768)
      throw Error("插件描述超出限制");
    await verify("generic","nodepulse-plugin-v1.1\n"+descriptor_json, descriptor_signature);
    descriptor_sha256 = await sha256(descriptor_json);
    const doc = JSON.parse(descriptor_json);
    if (Object.hasOwn(doc,"descriptor_sha256") || !strictTokens(descriptor_json))
      throw Error("插件描述格式不符合要求");
    genericManifest({...doc, descriptor_sha256});
    manifest = doc.manifest;
    meta = doc.metadata;
  }
  const {id, name, artifacts} = manifest;
  const target = releaseTag(manifest);
  if (!parseTag(target) || typeof id !== "string" || !version(manifest.version) ||
      (id === MEDIA) !== media || (tag && tag !== target) ||
      manifest.manifest_version !== 1 || manifest.schema_version !== 1 ||
      !version(meta.min_agent_version) || !defaultsValid(manifest.parameters))
    throw Error("插件标识、版本或参数不匹配");
  for (const platform of PLATFORMS) {
    const a = artifacts[platform];
    if (!a || !Number.isSafeInteger(a.bytes) || a.bytes < 1 || a.bytes > 4194304 ||
        typeof a.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256))
      throw Error("缺少有效 Linux 产物");
    await verify(media ? "media" : "generic", ["nodepulse-release-v1",id,manifest.version,"1",platform,a.bytes,a.sha256,""].join("\n"), a.signature);
  }
  const plugin = {id, version:manifest.version, standard_version:media ? "1.0" : "1.1",
    name, description:meta.description, icon:meta.icon, category:media ? "media" : manifest.category,
    min_agent_version:meta.min_agent_version, featured:false, sort_order:100,
    release_url:releasePage(manifest),
    descriptor_json, descriptor_sha256, descriptor_signature, manifest:media ? manifest : null};
  await provenance(source,plugin,meta.author);
  displayFields(plugin,plugin);
  return plugin;
}

export const manifestOf = p => p.manifest || JSON.parse(p.descriptor_json).manifest;
export const initialReleases = () => Promise.all(baseline.map(source => verifiedRelease(source)));

export function displayFields(data, release) {
  const {category, icon, featured, sort_order, min_agent_version} = data;
  const text = (s, max) => typeof s === "string" && s.trim().length > 0 && s.length <= max &&
    !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s);
  if (!text(data.name,64) || !text(data.description,240)) throw Error("请填写标题和简介，使用单行纯文本");
  if ((release.id === benchmark.id ? category !== "benchmark" : !["network","system","media","tools"].includes(category)) ||
      !["activity","network","globe","cpu","hard-drive","server","gauge","puzzle","media"].includes(icon) ||
      typeof featured !== "boolean" || !Number.isInteger(sort_order) || sort_order < 0 || sort_order > 9999)
    throw Error("分类、图标、推荐或排序值无效");
  if (!version(min_agent_version) || compareVersions(min_agent_version, release.min_agent_version) < 0)
    throw Error("最低 Agent 版本不得低于 " + release.min_agent_version);
  return {name:data.name.trim(),description:data.description.trim(),category,icon,featured,sort_order,min_agent_version};
}
