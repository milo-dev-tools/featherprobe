// The published client ID is a public identifier. Each panel holds its own
// PKCE verifier, exchanges the code directly and keeps its own credentials.
import { json, randomToken, safeEqual } from "./auth.js";
import { readJson } from "./project-contract.js";
import { discoverUsageTargets } from "./usage-discovery.js";

const DASH = "https://dash.cloudflare.com/oauth2/";
const DEMO = "https://demo.featherprobe.com";
const CALLBACK = "https://console.featherprobe.com/api/cloudflare/oauth/callback";
const SHARED_CLIENT = "036837ab2f50ae5df40b44187c9d8682";
const SHARED_CALLBACK = "https://console.featherprobe.com/api/cloudflare/oauth/return";
const CONSENT = "usage-v1";
const SCOPE = "account-analytics.read account-settings.read workers-scripts.metadata_read offline_access";
const FLOW = "cf_usage_flow", GRANT = "cf_usage_grant";
const TTL = 10 * 60_000;
const encode = value => new TextEncoder().encode(value);
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const un64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const printable = (s, max) => typeof s === "string" && s.length > 0 && s.length <= max && /^[!-~]+$/.test(s);
const failure = (error, status = 400) => json({error}, status);

function config(env, origin) {
  if (!origin.startsWith("https://") || typeof env.SESSION_SECRET !== "string" ||
      env.SESSION_SECRET.length < 32 || env.CF_USAGE_OAUTH === "off") return null;
  if (env.CF_USAGE_ORIGIN !== undefined && origin !== env.CF_USAGE_ORIGIN) return null;
  // An explicit private client is pinned to its registered origin. Never
  // fall back to the shared relay when that configuration is incomplete.
  const client = env.CF_USAGE_CLIENT_ID;
  if (client !== undefined) {
    if (origin !== (env.CF_USAGE_ORIGIN || DEMO) || typeof client !== "string" ||
        !/^[a-zA-Z0-9_-]{8,128}$/.test(client)) return null;
    const demo = origin === DEMO;
    return {client,origin,redirect:demo ? CALLBACK : origin + "/api/settings/usage/oauth/return",
      mode:demo ? "relay" : "direct",bridge:false};
  }
  const url = new URL(origin), labels = url.hostname.split(".");
  if (url.origin !== origin || url.port || origin.length > 261 || origin === new URL(SHARED_CALLBACK).origin ||
      url.hostname.endsWith(".localhost") || labels.length < 2 || !/^[a-z][a-z0-9-]+$/.test(labels.at(-1)) ||
      !labels.every(l=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return null;
  return {client:SHARED_CLIENT,origin,redirect:SHARED_CALLBACK,mode:"relay",bridge:true};
}

export function usageReturn(request) {
  // The relay puts the code in the fragment, keeping it out of panel request
  // URLs. Clear it before any other request and do not load the SPA here.
  const nonce = randomToken(18);
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>连接 Cloudflare · FeatherProbe</title><p>正在确认 Cloudflare 授权…</p>
<script nonce="${nonce}">
(async () => {
  const args = new URLSearchParams(location.hash.slice(1) || location.search);
  history.replaceState(null, "", location.pathname);
  let result = "failed";
  try {
    if (args.getAll("state").length !== 1 || args.getAll("code").length + args.getAll("error").length !== 1) throw Error();
    const response = await fetch("/api/settings/usage/oauth/finish", {
      method:"POST", redirect:"error", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({state:args.get("state"), code:args.get("code"), error:args.get("error")})
    });
    const data = await response.json();
    if (response.status === 401) result = "expired";
    else if (["connected","select","cancelled","expired","denied","no_hub","forbidden","revoked_incomplete"].includes(data.result)) result = data.result;
  } catch {}
  location.replace("/#cf-usage=" + result);
})();
</script></html>`;
  return new Response(request.method === "GET" ? html : null, {status:request.method === "GET" ? 200 : 405,headers:{
    "content-type":"text/html; charset=utf-8", "cache-control":"no-store", "referrer-policy":"no-referrer",
    "x-content-type-options":"nosniff", "x-robots-tag":"noindex, nofollow",
    "content-security-policy":`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  }});
}

async function keyFor(env) {
  const material = await crypto.subtle.importKey("raw", encode(env.SESSION_SECRET), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({name:"HKDF", hash:"SHA-256", salt:encode("featherprobe"), info:encode("cf-usage-v1")},
    material, {name:"AES-GCM", length:256}, false, ["encrypt","decrypt"]);
}

async function seal(env, record, tokens) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({name:"AES-GCM", iv, additionalData:encode(record.binding)},
    await keyFor(env), encode(JSON.stringify(tokens)));
  return {iv:b64(iv), data:b64(bytes)};
}

async function open(env, record) {
  const bytes = await crypto.subtle.decrypt({name:"AES-GCM", iv:un64(record.box.iv), additionalData:encode(record.binding)},
    await keyFor(env), un64(record.box.data));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function requestForm(endpoint, fields) {
  return fetch(DASH + endpoint, {method:"POST", redirect:"manual", signal:AbortSignal.timeout(10_000),
    headers:{"Content-Type":"application/x-www-form-urlencoded", Accept:"application/json"},
    body:new URLSearchParams(fields).toString()});
}

async function exchange(client, grant) {
  const res = await requestForm("token", {client_id:client, ...grant});
  if ([400,401,403].includes(res.status)) throw Error("denied");
  if (res.status !== 200) throw Error("unavailable");
  const data = await readJson(res, 48 * 1024);
  const refresh = data.refresh_token ?? grant.refresh_token;
  if (!printable(data.access_token, 16384) || !/^bearer$/i.test(data.token_type) ||
      !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0 || data.expires_in > 31_536_000 ||
      (refresh != null && !printable(refresh, 16384))) throw Error("invalid_response");
  return {access:data.access_token, refresh, expires:Date.now() + data.expires_in * 1000};
}

async function revoke(client, tokens) {
  const pairs = [["refresh_token",tokens.refresh],["access_token",tokens.access]].filter(([,t])=>t);
  const results = await Promise.all(pairs.map(([token_type_hint,token]) =>
    requestForm("revoke", {client_id:client,token_type_hint,token}).then(r=>r.ok,()=>false)));
  return results.length > 0 && results.every(Boolean);
}

export class UsageOAuth {
  constructor(hub, usage) {
    this.hub = hub;
    this.usage = usage;
    this.queue = Promise.resolve();
  }

  // Only serialize changes to credentials. GraphQL requests still coalesce
  // through CloudflareUsage, and terminal traffic never waits on this queue.
  locked(fn) {
    const task = this.queue.then(fn);
    this.queue = task.catch(()=>{});
    return task;
  }

  get grant() { return this.hub.getSetting(GRANT, null); }
  set grant(value) {
    this.hub.setSetting(GRANT, value);
    if (value?.choices) this.hasPending = true;
  }

  clear() {
    this.grant = null;
    this.hub.setSetting(FLOW,null);
    this.usage.clear();
  }

  async remove(grant) {
    this.clear();
    if (!grant) return true;
    try { return await revoke(grant.client,await open(this.hub.env,grant)); }
    catch { return false; }
  }

  async sweep() {
    // Avoid loading a long-lived encrypted grant on every unrelated Hub
    // alarm. After a cold start, check storage for unfinished flows once.
    if (this.hasPending === false) return;
    const flow = this.hub.getSetting(FLOW,null), grant = this.grant;
    if (!flow && !grant?.choices) {
      this.hasPending = false;
      return;
    }
    return this.locked(async()=>{
      const current = this.hub.getSetting(FLOW,null), pending = this.grant;
      if (current && current.until <= Date.now()) this.hub.setSetting(FLOW,null);
      if (pending?.choices && pending.until <= Date.now()) {
        if (!await this.remove(pending)) this.hub.setSetting("cf_usage_revoke_warning",true);
      }
      return this.hub.getSetting(FLOW,null)?.until ?? this.grant?.until;
    });
  }

  async start(session, cfg) {
    const verifier = randomToken(), state = randomToken();
    const challenge = b64(await crypto.subtle.digest("SHA-256",encode(verifier)))
      .replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
    const flow = {...cfg, consent:CONSENT, state, owner:session.id, until:Date.now()+TTL, binding:"flow/"+state};
    flow.box = await seal(this.hub.env,flow,{verifier});
    await this.hub.wakeBy(flow.until);
    this.hub.setSetting(FLOW,flow);
    this.hasPending = true;
    this.hub.setSetting("cf_usage_revoke_warning",false);
    if (cfg.bridge) return json({bridge:{state,challenge}});
    const url = new URL(DASH+"auth");
    url.search = new URLSearchParams({response_type:"code",client_id:cfg.client,redirect_uri:cfg.redirect,
      scope:SCOPE, state, code_challenge:challenge, code_challenge_method:"S256"});
    return json({url:url.href});
  }

  async finish(session, cfg, body) {
    const flow = this.hub.getSetting(FLOW,null);
    if (!flow || flow.consent !== CONSENT || !safeEqual(body.state,flow.state) || flow.owner !== session.id ||
        flow.origin !== cfg.origin || flow.client !== cfg.client || flow.redirect !== cfg.redirect)
      return "expired";
    this.hub.setSetting(FLOW,null); // A valid state is consumed even on denial or transport failure.
    if (flow.until <= Date.now()) return "expired";
    if (body.error != null) return body.code == null && body.error === "access_denied" ? "denied" : "failed";
    if (!printable(body.code,2048)) return "failed";
    let tokens;
    try {
      const {verifier} = await open(this.hub.env,flow);
      tokens = await exchange(cfg.client,{grant_type:"authorization_code",code:body.code,
        code_verifier:verifier,redirect_uri:cfg.redirect});
      const hint = this.hub.env.CF_WORKER_NAME;
      const targets = await discoverUsageTargets(tokens.access,cfg.origin,hint);
      // A deployment hint is authoritative. Never substitute another Hub when
      // only a different Cloudflare account was authorized.
      const valid = targets.filter(t => (!hint || t.worker === hint) &&
        (!this.hub.env.CF_ACCOUNT_ID || t.account === this.hub.env.CF_ACCOUNT_ID) &&
        (!this.hub.env.CF_HUB_NAMESPACE_ID || t.namespace === this.hub.env.CF_HUB_NAMESPACE_ID));
      if (!valid.length) throw Error("no_hub");
      const grant = {...cfg,binding:"grant/"+randomToken()};
      if (valid.length === 1) grant.target = valid[0];
      else Object.assign(grant,{owner:session.id,until:Date.now()+TTL,
        choices:valid.map(target=>({...target,id:randomToken(16)}))});
      grant.box = await seal(this.hub.env,grant,tokens);
      if (grant.until) await this.hub.wakeBy(grant.until);
      if (!this.hub.auth.active(session.id) || flow.until <= Date.now()) throw Error("expired");
      this.usage.clear();
      this.grant = grant;
      return grant.target ? "connected" : "select";
    } catch (err) {
      if (tokens && !await revoke(cfg.client,tokens)) return "revoked_incomplete";
      return ["denied","forbidden","no_hub","expired"].includes(err.message) ? err.message : "failed";
    }
  }

  async handle(request, session, url) {
    if (request.method !== "POST") return failure("method_not_allowed",405);
    if (request.headers.get("origin") !== url.origin || url.search ||
        !/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) return failure("forbidden",403);
    const op = url.pathname.slice("/api/settings/usage/oauth/".length);
    if (!["start","finish","select","cancel","disconnect"].includes(op)) return failure("not_found",404);
    if (this.hub.auth.limit("usage-oauth:"+session.id, 20)) return failure("rate_limited",429);
    const body = await readJson(request, 4096).catch(()=>null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return failure("invalid_body");
    const cfg = config(this.hub.env,url.origin);
    const ctx = this.hub.audit.context(request,session);
    const log = (action,status)=>this.hub.audit.record(ctx,"operation","usage."+action,status);
    return this.locked(async () => {
      if (!this.hub.auth.active(session.id)) return failure("unauthorized",401);
      const grant = this.grant;
      if (op === "disconnect" || op === "cancel") {
        const origin = grant?.origin ?? this.hub.getSetting(FLOW,null)?.origin ?? cfg?.origin;
        if (origin !== url.origin) return failure("forbidden",403);
        if (op === "cancel" && grant && (!grant.choices || grant.owner !== session.id)) return failure("conflict",409);
        const revoked = await this.remove(grant);
        log(op,revoked?"success":"failed");
        return json({ok:true,revoked});
      }
      if (!cfg || this.usage.manual()) return failure("not_enabled",409);
      if (op === "start") {
        if (body.consent !== CONSENT || body.mode !== cfg.mode ||
            (body.bridge === undefined ? false : body.bridge) !== cfg.bridge) return failure("consent_required",409);
        if (grant && grant.origin !== cfg.origin) return failure("forbidden",403);
        if (grant && !grant.reauthorize && grant.client === cfg.client && grant.origin === cfg.origin &&
            (!grant.choices || grant.until > Date.now())) return failure("already_connected",409);
        if (grant && !await this.remove(grant)) return failure("revoked_incomplete",409);
        return this.start(session,cfg);
      }
      if (op === "finish") {
        const result = await this.finish(session,cfg,body);
        log("connect",result==="connected"?"success":result==="select"?"pending":result==="denied"?"denied":"failed");
        return json({result});
      }
      if (!grant?.choices || grant.owner !== session.id || grant.origin !== cfg.origin || grant.client !== cfg.client ||
          grant.until <= Date.now()) return failure("expired",409);
      const target = grant.choices.find(t=>safeEqual(t.id,body.id));
      if (!target) return failure("invalid_choice");
      const {choices,owner,until,...connection} = grant;
      this.grant = {...connection,target};
      log("connect","success");
      return json({ok:true});
    }).catch(()=>failure("unavailable",503));
  }

  async credentials(cfg, session) {
    const grant = this.grant;
    if (!grant) return {status:"unconfigured"};
    if (grant.client !== cfg.client || grant.origin !== cfg.origin || grant.reauthorize)
      return {status:"forbidden",reauthorize:true};
    if (grant.choices) {
      if (grant.until <= Date.now() || !this.hub.auth.active(grant.owner)) {
        const revoked = await this.remove(grant);
        return {status:"unconfigured",revoked};
      }
      return {status:"select_required", choices:grant.owner === session.id ?
        grant.choices.map(({id,label})=>({id,label})) : []};
    }
    let tokens;
    try { tokens = await open(this.hub.env,grant); }
    catch { return this.expire(grant); }
    if (tokens.expires <= Date.now()+60_000) {
      if (!tokens.refresh && tokens.expires <= Date.now()) return this.expire(grant);
      if (tokens.refresh) {
        try {
          tokens = await exchange(cfg.client,{grant_type:"refresh_token",refresh_token:tokens.refresh});
          grant.box = await seal(this.hub.env,grant,tokens);
          this.grant = grant;
        } catch (err) {
          if (err.message === "denied") return this.expire(grant);
          return {status:"unavailable"};
        }
      }
    }
    return {target:{...grant.target,token:tokens.access},binding:grant.binding};
  }

  expire(grant) {
    this.grant = {...grant,reauthorize:true};
    this.usage.clear();
    return {status:"forbidden",reauthorize:true};
  }

  async read(day, session, origin) {
    const cfg = config(this.hub.env,origin);
    if (!cfg || this.usage.manual()) return {...await this.usage.read(day),oauth:{enabled:false,connected:false}};
    const oauth = {enabled:true,connected:false,mode:cfg.mode,bridge:cfg.bridge,consent:CONSENT};
    const {status,choices,reauthorize,target,binding,revoked} = await this.locked(()=>this.credentials(cfg,session))
      .catch(()=>({status:"unavailable"}));
    if (status) return {status,oauth:{...oauth,connected:!!this.grant?.target,choices,reauthorize,
      revoked:this.hub.getSetting("cf_usage_revoke_warning",false) ? false : revoked}};
    const result = await this.usage.read(day,target);
    const grant = this.grant;
    if (grant?.binding !== binding || !this.hub.auth.active(session.id)) return {status:"unconfigured",oauth};
    if (grant.reauthorize) return {status:"forbidden",oauth:{...oauth,connected:true,reauthorize:true}};
    if (result.status === "forbidden") {
      await this.locked(()=>{
        const grant = this.grant;
        if (grant?.binding === binding) this.expire(grant);
      });
      return {status:"forbidden",oauth:{...oauth,connected:true,reauthorize:true}};
    }
    return {...result,oauth:{...oauth,connected:true}};
  }
}
