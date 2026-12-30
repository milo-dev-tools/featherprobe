"use strict";

// The helper and Agent both report completion to the Hub. Only its verified
// server_deleted event means cleanup succeeded. Losing a socket is inconclusive.
window.serverRemoval = (() => {
  const el = id => document.getElementById(id);
  const show = (id,on) => el(id).classList.toggle("hidden", !on);
  const text = (id,value) => {
    if (el(id).textContent !== value) el(id).textContent = value;
  };
  const modal = el("uninstall-auth"), form = el("uninstall-form");
  const check = el("uninstall-confirm"), code = el("uninstall-code");
  const start = el("d-uninstall-btn"), remove = el("d-delete-btn"), cancel = el("d-uninstall-cancel");
  const command = el("d-uninstall-command");
  const modeFor = node => node.online && node.uninstall_available === true ? "remote" : "manual";
  const path = id => "/api/servers/" + encodeURIComponent(id);
  const url = id => path(id) + "/uninstall";
  const inflight = job => job?.status === "pending" || job?.status === "accepted";
  const reason = {
    busy:"请先结束此节点的终端和检测任务。", uninstall_busy:"请先结束此节点的终端和检测任务。",
    invalid_proof:"授权已失效，请重新确认。", invalid_totp:"验证码无效或已使用，请等待新的验证码。",
    step_up_required:"请先开启两步验证或绑定 Telegram。", confirmation_required:"请核对节点并确认永久删除。",
    server_not_found:"该节点已不存在，请刷新面板。", https_required:"请通过 HTTPS 打开面板。",
    job_pending:"已有卸载任务，请查看当前进度。", unavailable:"此节点未开放远程卸载，请刷新后使用手动命令。",
    offline:"节点已离线，请核对本机状态。", not_installed:"未找到标准安装，请核对本机服务。",
    mismatch:"面板或节点 ID 与本机配置不符。", unsafe_path:"发现不安全的路径，请核对归属和权限。",
    systemd:"无法完成系统服务操作，请检查 systemd。", cleanup_failed:"部分文件可能仍在，请在本机检查。",
    unauthorized:"授权已失效，请核对登录状态及本机授权。", launch_failed:"未能启动卸载程序。",
    timeout:"未收到成功回执，请先在 VPS 核对实际状态。", rate_limited:"尝试过于频繁，请稍后重试。",
  };
  const explain = key => Object.hasOwn(reason,key) ? reason[key] : "请检查 VPS 上的服务和文件。";
  let screen, auth, pollTimer, issuedJob, expiryTimer;
  const current = () => screen && state.loggedIn && state.detailTab === "settings" &&
    screen.id === state.detailId && state.servers.get(screen.id);
  function canCopy() {
    const j = current()?.uninstall_job;
    return !!command.textContent && j?.job === issuedJob && j?.mode === "manual" &&
      j.status === "pending" && j.expires > Date.now();
  }
  function forget() {
    clearTimeout(expiryTimer);
    command.textContent = "";
    issuedJob = null;
    show("d-uninstall-manual",false);
  }
  function closeAuth() {
    auth?.abort();
    auth = null;
    if (modal.open) modal.close();
    form.reset();
    code.value = "";
    check.checked = false;
  }
  function clear() {
    screen?.controller.abort();
    screen = null;
    clearTimeout(pollTimer);
    pollTimer = null;
    closeAuth();
    forget();
    text("d-uninstall-error","");
    text("d-removal-summary","");
    text("d-uninstall-status","");
    show("d-uninstall-progress",false);
    cancel.disabled = false;
  }
  function sync() {
    const node = current();
    if (!node) return;
    const j = node.uninstall_job;
    const busy = inflight(j);
    const restricted = location.protocol !== "https:";
    const manual = j?.mode === "manual" && j.status === "pending";
    text("d-removal-summary",screen.removing ? "移除中" : manual ? "待执行命令"
      : j?.status === "pending" ? "等待 Agent 确认" : j?.status === "accepted" ? "卸载中"
      : j?.status === "expired" ? "任务已过期"
      : j?.status === "failed" && j.reason !== "cancelled" ? "卸载未完成" : "");
    const method = restricted ? reason.https_required
      : node.can_reissue_install ? "此节点从未接入。若未在 VPS 上安装，请直接选择仅移除节点。"
      : modeFor(node) === "remote" ? "经二次验证后远程清理。收到成功回执后再移除节点。"
      : (node.online ? "该 Agent 未开放远程卸载。" : "节点离线。") + "验证后复制命令，在独立 SSH 或 VPS 控制台执行。";
    text("d-uninstall-method",method);
    start.disabled = busy || restricted || !!screen.removing;
    remove.disabled = busy || !!screen.removing;
    if (!canCopy()) forget();
    show("d-uninstall-progress",!!j && j.status !== "idle");
    show("d-uninstall-cancel",manual);
    if (busy) {
      if (auth && !auth.posting) closeAuth();
      const until = new Date(j.expires).toLocaleTimeString("zh-CN",{hour12:false});
      text("d-uninstall-status",manual
        ? "等待在 VPS 执行，请核对任务短号 " + j.job.slice(0,8) + "。命令有效期 10 分钟，至 " + until + "。请勿发送完整命令。" +
          "如已丢失、外泄或遇到 403，请先撤销未执行的命令，再重新验证。"
        : j.status === "accepted" ? "卸载已开始，正在等待清理回执。执行中无法撤销。" : "已发送卸载请求，正在等待 Agent 确认。");
      if (!pollTimer && !screen.polling) pollTimer = setTimeout(poll,manual ? 5000 : 3000);
    } else {
      clearTimeout(pollTimer);
      pollTimer = null;
      if (j?.status === "expired" && j.mode === "manual" && j.unclaimed === true)
        text("d-uninstall-status","卸载命令已过期，节点保留。如仍需卸载，请重新验证并生成新命令。");
      else if (j?.status === "expired") text("d-uninstall-status","任务已过期，节点保留。"+reason.timeout);
      else if (j?.reason === "cancelled") text("d-uninstall-status","命令已撤销，节点保留。");
      else if (j?.status === "failed") text("d-uninstall-status","卸载未完成，节点保留。"+explain(j.reason));
    }
  }

  // Never put the one-time command in the server model, storage or history.
  function update(data) {
    const node = current();
    if (!node) return;
    const {job,mode,status,expires,reason} = data;
    node.uninstall_job = status === "idle" ? null : {job,mode,status,expires,reason,
      ...(mode === "manual" && status === "expired" && data.unclaimed === true && {unclaimed:true})};
    text("d-uninstall-error","");
    sync();
  }
  async function poll() {
    clearTimeout(pollTimer);
    pollTimer = null;
    const node = current(), target = screen;
    if (!node || target.polling) return;
    const previous = node.uninstall_job;
    target.polling = true;
    try {
      const result = await api(url(node.id),{cache:"no-store",redirect:"error",signal:target.controller.signal});
      if (target === screen && current()?.uninstall_job === previous) update(result);
    } catch (e) {
      if (target !== screen || current()?.uninstall_job !== previous) return;
      if (e.message === "server_not_found") {
        forget();
        closeDetail();
        state.servers.delete(node.id);
        scheduleRender();
        toast("面板中已无此节点，请在 VPS 核对卸载结果。");
        return;
      }
      text("d-uninstall-error","暂时无法查询卸载进度，稍后自动重试。");
    } finally {
      target.polling = false;
      if (target === screen) sync();
    }
  }
  function enter() {
    if (current()) return sync();
    clear();
    screen = {id:state.detailId,controller:new AbortController()};
    sync();
    if (inflight(current()?.uninstall_job)) poll();
  }
  cancel.onclick = async () => {
    const node = current(), target = screen, j = node?.uninstall_job;
    if (j?.mode !== "manual" || j.status !== "pending" || cancel.disabled) return;
    const {name} = node;
    if (!await window.confirmAction({
      title:"撤销未执行的卸载命令？", subject:name, confirmLabel:"撤销命令", danger:true,
      message:"复制的命令也将失效。已开始的卸载无法撤销。",
    })) return;
    const latest = current(), job = latest?.uninstall_job;
    if (target !== screen || cancel.disabled || !job || latest.name !== name || job.job !== j.job ||
        job.mode !== "manual" || job.status !== "pending") return;
    cancel.disabled = true;
    try {
      await api(url(node.id),{method:"DELETE",signal:target.controller.signal,body:JSON.stringify({job:j.job})});
      if (target === screen && current()?.uninstall_job?.job === j.job) {
        update({...j,status:"failed",reason:"cancelled"});
      }
    } catch {
      if (target === screen) {
        text("d-uninstall-error","未确认撤销结果。请暂停执行并核对任务状态。");
        poll();
      }
    } finally { if (target === screen) cancel.disabled = false; }
  };

  function buttons() {
    const lock = !check.checked || !auth || auth.busy;
    el("uninstall-submit").disabled = lock || !auth?.totp;
    el("uninstall-telegram").disabled = lock || !auth?.telegram;
    check.disabled = !!auth?.busy;
    code.disabled = !auth?.totp || !!auth.busy;
    el("uninstall-close").disabled = !!auth?.posting;
  }
  check.onchange = buttons;
  modal.oncancel = e => { e.preventDefault(); if (!auth?.posting) closeAuth(); };
  el("uninstall-close").onclick = closeAuth;
  el("uninstall-settings").onclick = () => {
    closeDetail();
    document.querySelector('[data-nav="settings"]').click();
    choosePreferences("security");
  };
  start.onclick = async () => {
    const node = current();
    if (!node || start.disabled || auth) return;
    const a = auth = new AbortController();
    a.mode = modeFor(node);
    a.name = node.name;
    const manual = a.mode === "manual";
    buttons();
    text("uninstall-name",node.name);
    text("uninstall-id",node.id);
    text("uninstall-instruction",manual
      ? "验证后生成一次性命令，需在独立 SSH 或 VPS 控制台执行，并输入上方节点 ID 确认。"
      : "验证通过后立即向此节点下发远程卸载，开始后无法撤销。");
    text("uninstall-submit",manual ? "验证并生成卸载命令" : "验证并远程卸载");
    text("uninstall-telegram",manual ? "通过 Telegram 确认生成命令" : "通过 Telegram 确认远程卸载");
    text("uninstall-error","");
    show("uninstall-verify",false);
    show("uninstall-empty",false);
    show("uninstall-loading",true);
    modal.showModal();
    try {
      const conf = await api("/api/settings/telegram",{signal:a.signal,cache:"no-store"});
      if (auth !== a) return;
      a.totp = conf.totp_enabled === true;
      a.telegram = conf.enabled === true;
      show("uninstall-verify",a.totp || a.telegram);
      show("uninstall-empty",!a.totp && !a.telegram);
      show("uninstall-totp",a.totp);
      show("uninstall-telegram",a.telegram);
      buttons();
    } catch {
      if (auth === a) text("uninstall-error","读取验证方式失败，请关闭后重试。");
    } finally { if (auth === a) show("uninstall-loading",false); }
  };
  async function submit(telegram) {
    const a = auth, node = current();
    if (!node || !a || a.busy || !check.checked || !(telegram ? a.telegram : a.totp)) return;
    if (!telegram && !form.reportValidity()) return;
    const valid = () => current()?.id === node.id && current().name === a.name &&
      modeFor(current()) === a.mode && !inflight(current().uninstall_job);
    const codeValue = telegram ? null : code.value.trim();
    code.value = "";
    a.busy = true;
    buttons();
    text("uninstall-error","");
    try {
      if (!valid()) throw Error("changed");
      const proof = telegram ? await telegramUI.approve("uninstall",node.id,{mode:a.mode,signal:a.signal}) : null;
      if (auth !== a || (telegram && !proof)) return;
      if (!valid()) throw Error("changed");
      a.posting = true;
      buttons();
      const data = await api(url(node.id),{method:"POST",signal:a.signal,cache:"no-store",redirect:"error",
        body:JSON.stringify({mode:a.mode,confirm:true,...(telegram ? {proof} : {totp:codeValue})})});
      if (auth !== a || current()?.id !== node.id) return;
      closeAuth();
      const existing = current().uninstall_job;
      // The socket's acceptance or failure can arrive before the HTTP response.
      if (existing?.job === data.job && existing.status !== "pending") return;
      if (inflight(existing) && existing.job !== data.job) return;
      if (a.mode === "manual" && data.mode === "manual" && data.status === "pending" && typeof data.command === "string") {
        issuedJob = data.job;
        text("d-uninstall-id",node.id);
        command.textContent = data.command;
        expiryTimer = setTimeout(() => { forget(); poll(); },Math.max(0,data.expires-Date.now()));
        show("d-uninstall-manual",true);
      }
      update(data);
      el("d-uninstall-progress").scrollIntoView({block:"nearest"});
    } catch (e) {
      if (auth !== a) return;
      if (e.message === "changed") text("uninstall-error","节点信息已改变，请关闭并重新核对。");
      else if (Object.hasOwn(reason,e.message)) text("uninstall-error",explain(e.message));
      else text("uninstall-error","未确认提交结果，请先核对任务状态。");
      if (e.message === "job_pending" || !Object.hasOwn(reason,e.message)) poll();
      if (e.message === "unavailable" || e.message === "offline") refreshServers();
    } finally {
      if (auth === a) {
        a.busy = a.posting = false;
        buttons();
      }
    }
  }
  form.onsubmit = e => { e.preventDefault(); submit(false); };
  el("uninstall-telegram").onclick = () => submit(true);
  remove.onclick = async () => {
    const node = current(), target = screen;
    if (!node || remove.disabled) return;
    const {name} = node;
    if (!await window.confirmAction({
      title:"仅移除节点？", subject:`${name} · ${node.id}`, confirmLabel:"仅移除节点", danger:true,
      message:"节点、历史指标和插件报告将永久删除，分享链接和安装令牌立即失效。保留告警记录和审计日志。\n\n" +
        "VPS 上的 Agent 仍可能持续重连，服务、配置与插件不会删除。需要清理 VPS 请取消并选择「彻底卸载」。",
    })) return;
    const latest = current();
    if (target !== screen || remove.disabled || !latest || latest.name !== name || inflight(latest.uninstall_job)) return;
    target.removing = true;
    sync();
    try {
      await api(path(node.id),{method:"DELETE"});
      state.servers.delete(node.id);
      if (state.detailId === node.id) closeDetail();
      scheduleRender();
      toast("已从面板移除节点，VPS 文件保留。");
    } catch (e) {
      if (target === screen) {
        target.removing = false;
        sync();
        text("d-uninstall-error",e.message === "job_pending" ? reason.job_pending : "移除失败，请核对节点状态。");
        if (e.message === "job_pending") poll();
      }
    }
  };
  window.addEventListener("pagehide",clear);
  window.addEventListener("pageshow",() => { if (state.detailId && state.detailTab === "settings") enter(); });
  return {clear,enter,sync,canCopy};
})();
