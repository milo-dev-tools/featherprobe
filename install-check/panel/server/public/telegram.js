"use strict";

// Each QR request has its own browser-only ticket. Only the Bot deep link
// is given to the local QR encoder or opened on the mobile device.
window.telegramUI = (() => {
  const el = id => document.getElementById(id);
  const show = (id, on) => el(id).classList.toggle("hidden", !on);
  const message = (id, text = "") => {
    el(id).textContent = text;
    show(id, !!text);
  };
  const errors = {
    invalid_password: "管理员口令不正确。",
    invalid_totp: "验证码不正确或已使用，请等待新的验证码。",
    totp_required: "请输入新的 6 位两步验证码。",
    invalid_user_id: "请填写你自己的 Telegram 数字用户 ID。",
    already_enabled: "已绑定 Telegram，请重新打开设置查看。",
    telegram_disabled: "尚未开启 Telegram 登录。",
    rate_limited: "请求过于频繁，请稍后重试。",
    busy: "节点正在执行其他任务，请等待完成后再授权。",
    invalid_proof: "授权已失效，请重新确认。",
    telegram_unavailable: "Telegram 服务暂时不可用，请稍后重试。",
    hub_updating: "服务正在更新，请稍后重新加载。",
    alert_bot_missing: "通知机器人已更改，请重新打开设置。",
    login_bot_missing: "登录机器人已解绑，请重新打开设置。",
    alert_channel_unavailable: "请先保存并启用该通知渠道。",
    invalid_bot_token: "Bot Token 无效，请向 BotFather 核对。",
    webhook_conflict: "此 Bot 已接入其他服务，请使用独立的 Bot。",
    https_required: "请通过 HTTPS 打开面板。",
    uninstall_busy: "请先结束终端和检测任务，再申请卸载。",
    job_pending: "该节点已有卸载任务，请返回设置查看进度。",
    unavailable: "当前节点不支持远程卸载，请返回设置刷新节点状态。",
    telegram_send_failed: "Bot 未能发送请求，请检查私聊是否可用。",
    failed: "Bot 发送确认消息失败，请检查私聊是否可用后重试。",
    setup_expired: "绑定请求已失效，请重新登录后再试。",
    setup_in_progress: "已有绑定请求，请稍后重试。",
    unauthorized: "登录已过期，请刷新页面重新登录。",
    "server not found": "找不到这台服务器，请刷新页面。",
    terminal_disabled: "此服务器的终端权限已关闭。",
    policy_denied: "当前节点未允许此操作，请核对插件状态和节点权限。",
    denied: "你已在 Telegram 中拒绝请求。",
    expired: "请求已过期，请重新发起。",
    device_not_found: "该设备已下线，请刷新设备列表。",
    current_device: "当前设备请通过退出登录下线。",
    archive_not_configured: "R2 归档尚未配置。",
    archive_disabled: "请先启用 R2 归档。",
  };
  const reason = e => errors[e.message] || "请求失败，请检查网络后重试。";

  // A rejected 2FA/password check must not trigger the panel's global 401
  // handler. Never display the raw API response or log credentials.
  async function request(path, data, signal, method = data ? "POST" : "GET") {
    const response = await fetch(path, {
      method, signal, cache: "no-store", redirect: "error",
      headers: { "content-type": "application/json" },
      body: data ? JSON.stringify(data) : undefined,
    });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body;
  }

  function pause(ms, signal) {
    return new Promise((resolve, reject) => {
      function cancel() {
        clearTimeout(timer);
        reject(signal.reason);
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      }, ms);
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  async function wait({ ticket, expires_at }, { signal, onStatus } = {}) {
    try {
      while (Date.now() < expires_at) {
        signal?.throwIfAborted();
        await pause(Math.min(2000, expires_at - Date.now()), signal);
        let body;
        try {
          body = await request("/api/telegram/status", { ticket }, signal);
        } catch (e) {
          if (!(e instanceof TypeError) || signal?.aborted) throw e;
          onStatus?.("offline");
          continue;
        }
        signal?.throwIfAborted();
        if (body.status === "approved") return body;
        if (body.status !== "pending") throw new Error(body.status);
        onStatus?.("pending");
      }
      throw new Error("expired");
    } finally {
      if (signal?.aborted) request("/api/telegram/cancel", { ticket }).catch(() => {});
    }
  }

  async function challenge(container, data, controller, prompt) {
    const view = el("tg-scan").content.firstElementChild.cloneNode(true);
    const part = name => view.querySelector(".tg-" + name);
    if (data.link) {
      if (!/^https:\/\/t\.me\/\w+\?start=[\w-]{1,64}$/.test(data.link)) throw new Error("invalid_link");
      // ECC H (~30% recovery) keeps the code scannable with a center badge.
      const qr = qrcode(0, "H");
      qr.addData(data.link);
      qr.make();
      const qrBox = part("qr");
      qrBox.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
      const badge = document.createElement("span");
      badge.className = "tg-qr-match";
      badge.textContent = String(data.match).replace(/^(\d{3})(\d{3})$/, "$1 $2");
      qrBox.appendChild(badge);
      part("open").href = data.link;
      part("stop").onclick = () => controller.abort();
    } else {
      part("qr").remove();
      part("actions").remove();
    }
    // The login QR already carries the match code in its center badge; showing
    // it again as text is redundant. Approval/bind dialogs keep the text number.
    const checkEl = part("check");
    if (container === loginRequest) checkEl.remove();
    else checkEl.textContent = "核对码 " + data.match;
    part("status").textContent = prompt;
    container.replaceChildren(view);
    const update = () => {
      const remaining = Math.max(0, Math.ceil((data.expires_at - Date.now()) / 1000));
      part("expiry").textContent = remaining + " 秒后失效";
    };
    update();
    const timer = setInterval(update, 1000);
    try {
      return await wait(data, {
        signal: controller.signal,
        onStatus(status) {
          const text = status === "offline" ? "网络异常，正在重试…" : prompt;
          if (part("status").textContent !== text) part("status").textContent = text;
        },
      });
    } finally {
      clearInterval(timer);
      // Keep only the picture behind the login mask. A late response must
      // never replace a newer scan or bring back a dismissed login view.
      if (container === loginRequest && signIn === controller && data.link) {
        container.replaceChildren(part("qr"));
      } else view.remove();
    }
  }

  const passwordTab = el("login-method-password");
  const telegramTab = el("login-method-telegram");
  const loginRequest = el("tg-login-request");
  const refresh = el("tg-login-refresh");
  let signIn;
  // Keep the active login QR alive across login-method tab switches so returning
  // to Telegram reuses the same code instead of requesting a new one.
  let loginLive = false, loginExpires = 0;
  function stop() {
    signIn?.abort();
    signIn = null;
    loginLive = false;
    loginExpires = 0;
    loginRequest.replaceChildren();
    show("tg-login-refresh", false);
    message("tg-login-error");
  }

  function revealPassword(on) {
    el("login-password").type = on ? "text" : "password";
    el("login-reveal").setAttribute("aria-pressed", String(on));
    el("login-reveal").setAttribute("aria-label", on ? "隐藏口令" : "显示口令");
  }
  el("login-reveal").onclick = () => revealPassword(el("login-password").type === "password");

  function selectLogin(scan) {
    revealPassword(false);
    el("login-form").reset();
    show("login-totp-wrap", false);
    show("login-error", false);
    for (const tab of [passwordTab, telegramTab]) {
      const active = (tab === telegramTab) === scan;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      show(tab.getAttribute("aria-controls"), active);
    }
    // Reuse a still-valid login QR when returning to the Telegram tab.
    if (scan && !(loginLive && Date.now() < loginExpires && loginRequest.childElementCount)) startScan();
  }

  async function login(enabled) {
    approval?.abort();
    telegramTab.disabled = true;
    selectLogin(false);
    const controller = signIn = new AbortController();
    if (enabled === undefined) {
      try { enabled = (await request("/api/me", null, controller.signal)).telegram_enabled; }
      catch { enabled = false; }
    }
    if (controller.signal.aborted) return;
    telegramTab.disabled = !enabled;
    telegramTab.querySelector("span").textContent = enabled ? "Telegram 扫码" : "Telegram 未启用";
    telegramTab.title = enabled ? "" : "请先用口令登录，在设置中绑定 Telegram";
  }

  async function startScan() {
    signIn?.abort();
    const controller = signIn = new AbortController();
    const { signal } = controller;
    loginLive = false;
    refresh.disabled = true;
    show("tg-login-refresh", true);
    try {
      message("tg-login-error", "正在生成二维码…");
      const data = await request("/api/telegram/start", { purpose:"login" });
      if (signal.aborted) {
        request("/api/telegram/cancel", { ticket:data.ticket }).catch(() => {});
        return;
      }
      message("tg-login-error");
      show("tg-login-refresh", false);
      loginLive = true;
      loginExpires = data.expires_at;
      await challenge(loginRequest, data, controller, "扫码后在 Telegram 中确认登录。");
      loginLive = false;
      if (!signal.aborted && !state.loggedIn) showApp();
    } catch (e) {
      if (signIn !== controller) return;
      loginLive = false;
      if (e.message === "telegram_disabled") { login(false); return; }
      const status = signal.aborted ? "已取消扫码登录" : e.message === "expired" ? "二维码已过期" : reason(e);
      message("tg-login-error", status);
      refresh.disabled = false;
      show("tg-login-refresh", true);
      if (signal.aborted) refresh.focus({ preventScroll:true });
    }
  }
  passwordTab.onclick = () => {
    if (passwordTab.tabIndex !== 0) selectLogin(false);
  };
  telegramTab.onclick = () => {
    if (telegramTab.tabIndex !== 0 && !el("login-form").querySelector("[type=submit]").disabled) selectLogin(true);
  };
  el("login-methods").onkeydown = event => {
    if (telegramTab.disabled || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? passwordTab : event.key === "End" ? telegramTab
      : event.target === passwordTab ? telegramTab : passwordTab;
    next.click();
    next.focus();
  };
  refresh.onclick = startScan;

  // Sensitive actions use a private push to the already verified account.
  const dialog = el("tg-approve");
  const purposes = {
    enable: "开启终端权限", terminal: "连接终端", disable: "关闭 Telegram 验证", totp: "设置两步验证器",
    audit: "查看完整来源 IP", revoke: "下线登录设备", archive: "R2 审计归档",
  };
  let approval;
  async function approve(purpose, target, {device, grant_hours,action,plugin,pluginLabel,mode,signal:owner} = {}) {
    if (dialog.open || owner?.aborted) return null;
    const controller = approval = new AbortController();
    const { signal } = controller;
    const stop = () => controller.abort();
    owner?.addEventListener("abort",stop,{once:true});
    const cancel = el("tg-approve-cancel");
    const container = el("tg-approve-request");
    const operation = purpose === "plugin" && sshActions[action];
    el("tg-approve-title").textContent = purpose === "uninstall"
      ? (mode === "remote" ? "确认远程卸载 Agent" : "确认生成卸载命令")
      : operation?.title || purposes[purpose] || "Telegram 授权";
    const field = ({audit:"audit_id",revoke:"device_id",archive:"target"})[purpose] || "server_id";
    const name = field === "server_id" && state.servers.get(target)?.name;
    el("tg-approve-info").textContent = purpose === "audit" ? "审计记录 #" + target
      : purpose === "revoke" ? (target === "others" ? "下线除本机外的所有设备"
        : [device?.device || "未知设备",device?.ip].filter(Boolean).join(" · "))
      : purpose === "archive" ? ({enable:"启用自动归档",disable:"停用自动归档",run:"立即归档"})[target]
      : purpose === "plugin" ? [name,target,pluginLabel,operation?.detail].filter(Boolean).join(" · ")
      : purpose === "uninstall" ? [name,target,"卸载成功后永久移除节点和历史指标"].filter(Boolean).join(" · ")
      : grant_hours ? [name,target,grant_hours + " 小时"].filter(Boolean).join(" · ") : target || "";
    message("tg-approve-error");
    container.textContent = "正在向 Telegram 发送请求…";
    cancel.textContent = "取消";
    cancel.onclick = () => controller.abort();
    dialog.oncancel = e => { e.preventDefault(); controller.abort(); };
    dialog.showModal();
    try {
      const data = await request("/api/telegram/start", purpose === "plugin"
        ? {purpose,server_id:target,action,plugin} : purpose === "uninstall"
        ? {purpose,server_id:target,mode} : {purpose,[field]:target,grant_hours}, signal);
      signal.throwIfAborted();
      const result = await challenge(container, data, controller, "请打开 Telegram，核对操作和下方号码后确认。");
      if (!result.proof) throw new Error("invalid_proof");
      return result.proof;
    } catch (e) {
      if (!signal.aborted) {
        container.replaceChildren();
        message("tg-approve-error", reason(e));
        cancel.textContent = "关闭";
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      }
      return null;
    } finally {
      owner?.removeEventListener("abort",stop);
      dialog.close();
      container.replaceChildren();
      el("tg-approve-info").textContent = "";
      approval = null;
    }
  }

  const form = el("tg-form");
  const notify = el("tg-notify-form");
  let config, settingsController;

  function edit(view) {
    form.reset();
    notify.reset();
    message("tg-error");
    message("tg-test-result");
    show("tg-overview", !view);
    show("tg-form", view === "login");
    show("tg-notify-form", view === "notify");
    show("tg-create-bot", false);
    el("tg-settings-request").replaceChildren();
    el("settings-telegram").parentElement.scrollTop = 0;
  }

  function clearSettings() {
    settingsController?.abort();
    approval?.abort();
    settingsController = config = null;
    edit(null);
    el("tg-notify-source").replaceChildren();
    for (const id of ["tg-retry","tg-notify-test","tg-bot-state"]) show(id,false);
    for (const id of ["tg-state","tg-notify-state","tg-description","tg-notify-description"]) el(id).textContent = "";
    el("tg-edit").disabled = el("tg-notify-edit").disabled = true;
    el("tg-bot-name").textContent = "Telegram Bot";
    el("tg-bot-description").textContent = "正在读取机器人配置…";
  }

  function renderOverview() {
    const { enabled, username, shared_bot, alerts:a } = config;
    const ready = a.tg_enabled && a.tg_bot_token_set && a.tg_chat_id;
    const separate = enabled && a.tg_bot_token_set && !shared_bot;
    const picked = enabled || a.tg_bot_token_set;
    const chat = a.tg_chat_id;
    const chatLabel = /^-/.test(chat) ? "群组或频道" : /^\d+$/.test(chat) ? "个人" : "接收方";
    el("tg-bot-name").textContent = separate ? "独立机器人" : enabled ? "@" + username : "Telegram Bot";
    el("tg-bot-description").textContent = separate ? "登录和通知分别使用不同的机器人。"
      : shared_bot ? "登录和通知共用此机器人。"
      : enabled ? "已绑定登录，可直接用于告警通知。"
      : picked ? "已保存通知机器人的 Token，可直接绑定登录。"
      : "首次配置后，登录和通知可使用同一个机器人。";
    el("tg-bot-state").textContent = picked ? "已配置" : "未配置";
    el("tg-bot-state").classList.toggle("is-on", picked);
    show("tg-bot-state", true);
    el("tg-notify-description").textContent = chat
      ? chatLabel + " · " + chat
      : "接收节点离线、恢复和资源超限提醒。";
    el("tg-notify-state").textContent = ready ? "已开启" : a.tg_enabled ? "待配置" : "未开启";
    el("tg-notify-state").classList.toggle("is-on", !!ready);
    el("tg-notify-edit").textContent = a.tg_bot_token_set ? "管理" : "配置";
    show("tg-notify-test", !!ready);
    el("tg-description").textContent = enabled ? "通过 @" + username + " 在私聊中确认请求。"
      : "绑定个人账号，扫码登录并确认终端请求。";
    el("tg-state").textContent = enabled ? "已绑定" : "未绑定";
    el("tg-state").classList.toggle("is-on", enabled);
    el("tg-edit").classList.toggle("primary", !enabled);
    el("tg-edit").textContent = enabled ? "解绑" : "绑定账号";
    el("tg-edit").disabled = el("tg-notify-edit").disabled = false;
  }

  async function settings() {
    clearSettings();
    const controller = settingsController = new AbortController();
    try {
      const [login, alerts] = await Promise.all(["telegram","alerts"].map(path =>
        request("/api/settings/" + path, null, controller.signal)));
      controller.signal.throwIfAborted();
      // The asset version can briefly lead the Hub during a rolling deployment.
      if (typeof login.shared_bot !== "boolean") throw new Error("hub_updating");
      config = { ...login, alerts };
      renderOverview();
    } catch (e) {
      if (controller.signal.aborted) return;
      el("tg-bot-description").textContent = "无法读取机器人配置。";
      message("tg-error", reason(e));
      show("tg-retry", true);
    }
  }

  el("tg-retry").onclick = settings;
  el("tg-notify-edit").onclick = () => {
    const { alerts:a, enabled, username, shared_bot } = config;
    edit("notify");
    const source = el("tg-notify-source");
    source.replaceChildren();
    if (a.tg_bot_token_set) source.add(new Option("当前通知机器人 · " + a.tg_bot_token_masked, "current"));
    if (enabled && !shared_bot) source.add(new Option("使用登录机器人 @" + username, "login"));
    source.add(new Option("使用其他机器人", "new"));
    show("tg-notify-source-wrap", source.length > 1);
    el("alert-tg-enabled").checked = a.tg_enabled || !a.tg_bot_token_set;
    el("alert-tg-chat").value = a.tg_chat_id;
    el("tg-notify-save").disabled = false;
    source.onchange();
    el("alert-tg-enabled").focus();
  };
  el("tg-notify-source").onchange = () => {
    const custom = el("tg-notify-source").value === "new";
    show("alert-tg-token-wrap", custom);
    show("tg-create-bot", custom);
    el("alert-tg-token").value = "";
    el("alert-tg-token").disabled = !custom;
    el("tg-notify-help").textContent = "更改通知机器人不会改变登录账号。更换登录提醒的接收方后，请前往「日志审计 → 登录设备」重新开启提醒。";
  };
  el("tg-notify-cancel").onclick = () => edit(null);
  notify.onsubmit = async event => {
    event.preventDefault();
    const {signal} = settingsController;
    const submit = el("tg-notify-save");
    if (submit.disabled) return;
    const source = el("tg-notify-source").value;
    const body = { tg_enabled:el("alert-tg-enabled").checked, tg_chat_id:el("alert-tg-chat").value.trim() };
    if (source === "login") body.use_login_bot = true;
    if (source === "new") {
      body.tg_bot_token = el("alert-tg-token").value.trim();
      if (!body.tg_bot_token) return message("tg-error", "请输入通知机器人的 Token。");
    }
    if (body.tg_enabled && !body.tg_chat_id) return message("tg-error", "请填写接收通知的 Chat ID。");
    submit.disabled = el("tg-notify-cancel").disabled = true;
    try {
      await request("/api/settings/alerts",body,signal,"PUT");
      if (signal.aborted) return;
      toast("Telegram 通知设置已保存");
      settings();
    } catch (e) { if (!signal.aborted) message("tg-error",reason(e)); }
    finally { submit.disabled = el("tg-notify-cancel").disabled = false; }
  };

  async function testChannel(channel, button, result, signal) {
    button.disabled = true;
    message(result,"正在发送测试通知…");
    try {
      const { results } = await request("/api/settings/alerts/test",{channel},signal);
      if (signal?.aborted) return;
      const status = results?.[channel];
      message(result, status === "ok" ? "测试通知已发送" : "发送失败，请检查已保存的通知配置。");
    } catch (e) { if (!signal?.aborted) message(result,reason(e)); }
    finally { button.disabled = false; }
  }
  el("tg-notify-test").onclick = () =>
    testChannel("telegram", el("tg-notify-test"), "tg-test-result",settingsController.signal);

  el("tg-edit").onclick = () => {
    const { enabled, totp_enabled, alerts } = config;
    edit("login");
    const reuse = alerts.tg_bot_token_set && !enabled;
    show("tg-bot-fields", !enabled);
    show("tg-source-wrap", reuse);
    show("tg-disable-help", enabled);
    show("tg-totp-field", totp_enabled);
    el("tg-form-title").textContent = enabled ? "解除 Telegram 绑定" : "绑定个人账号";
    el("tg-user").disabled = enabled;
    el("tg-totp").disabled = !totp_enabled;
    el("tg-source").value = reuse ? "alerts" : "new";
    el("tg-source").onchange();
    el("tg-submit").textContent = enabled ? "确认解绑" : "生成绑定二维码";
    el("tg-submit").className = enabled ? "btn danger" : "btn primary";
    el("tg-submit").disabled = false;
    el(enabled ? "tg-password" : reuse ? "tg-user" : "tg-token").focus();
  };
  el("tg-source").onchange = () => {
    const custom = !config.enabled && el("tg-source").value === "new";
    el("tg-token").disabled = !custom;
    el("tg-token").required = custom;
    el("tg-token").value = "";
    show("tg-token-wrap",custom);
    show("tg-create-bot",custom);
    el("tg-source-help").textContent = custom ? "请使用没有接入其他服务的机器人，绑定时将为它注册 Webhook。"
      : "无需重填 Token。若其他程序也在接收此机器人的消息，请改用其他机器人。";
  };
  el("tg-cancel").onclick = () => edit(null);
  form.onsubmit = async event => {
    event.preventDefault();
    const submit = el("tg-submit");
    if (!config || submit.disabled) return;
    const { enabled, totp_enabled } = config;
    const controller = settingsController;
    const { signal } = controller;
    const body = { password: el("tg-password").value };
    if (totp_enabled) body.totp = el("tg-totp").value.trim();
    if (!enabled) {
      if (el("tg-source").value === "alerts") body.use_alert_bot = true;
      else body.token = el("tg-token").value.trim();
      body.user_id = el("tg-user").value.trim();
    }
    el("tg-password").value = el("tg-totp").value = "";
    message("tg-error");
    const submitText = submit.textContent;
    submit.textContent = enabled ? "正在验证…" : "正在连接 Bot…";
    submit.disabled = el("tg-cancel").disabled = true;
    try {
      if (enabled && !totp_enabled) {
        body.proof = await approve("disable");
        if (!body.proof || signal.aborted) return;
      }
      const path = enabled ? "disable" : "setup";
      const data = await request("/api/settings/telegram/" + path, body);
      if (signal.aborted) {
        if (data.ticket) request("/api/telegram/cancel", {ticket:data.ticket}).catch(() => {});
        return;
      }
      if (!enabled) {
        form.reset();
        show("tg-form", false);
        show("tg-create-bot",false);
        await challenge(el("tg-settings-request"), data, controller, "用本人账号扫码，点击「开始」，核对号码后确认绑定。");
      }
      if (signal.aborted) return;
      settings();
      if (enabled && data.webhook_removed === false) {
        message("tg-error", "已解除绑定。未能移除 Bot 的 Webhook，请检查机器人配置。");
      } else toast(enabled ? "已解除 Telegram 登录与终端授权" : "已绑定 Telegram，可扫码登录并授权终端");
    } catch (e) {
      if (settingsController !== controller) return;
      if (signal.aborted) return settings();
      if (form.classList.contains("hidden")) edit(null);
      message("tg-error", reason(e));
    } finally {
      el("tg-cancel").disabled = false;
      if (settingsController === controller) {
        submit.disabled = false;
        submit.textContent = submitText;
      }
    }
  };

  return { login, stop, settings, clearSettings, approve, testChannel };
})();
