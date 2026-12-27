"use strict";

window.setupUI = (() => {
  const glyph=(paths,n=20)=>`<svg viewBox="0 0 24 24" width="${n}" height="${n}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const eye=(show=false)=>glyph('<path d="M2 12Q12-4 22 12Q12 28 2 12Z"/><circle cx="12" cy="12" r="3.2"/>'+(show?'<path d="m3 3 18 18"/>':''));
  const auth=glyph('<rect x="5" y="2" width="14" height="20" rx="3"/><path d="M11 18h2M9 10l2 2 4-4"/>',23);
  const plane=glyph('<path d="M21.5 3 2 10.7l7.4 3.1L12.7 21zM9.4 13.8 21.5 3"/>',22);
  const lock=glyph('<rect x="4.5" y="10" width="15" height="11" rx="3"/><path d="M7.5 10V7a4.5 4.5 0 0 1 9 0v3M12 14.6V17"/>',16);

  function progress(step) {
    const current=['password','security','complete'].indexOf(step);
    if (current < 0) return "";
    return `<ol class="npz-track" aria-label="安装进度">${['管理员密码','安全模式','完成'].map((label,index)=>`<li class="${index<=current?'npz-on':''}" ${index===current?'aria-current="step"':''}><span>${index<current ? pluginIcon('check',15):index+1}</span>${label}</li>`).join('')}</ol>`;
  }

  const el = id => document.getElementById(id);
  const root = el("setup-view");
  const app = el("app-view");
  const modal = el("settings-modal");
  const licenseTitle = "FeatherProbe 羽毛探针软件许可协议";
  const licenseVersion = "1.0";
  let controller, observer;

  function show(step, body) {
    root.innerHTML = `<div class="npz" data-step="${step}">
      <div class="npz-shell">
        <header>
          <strong class="npz-brand"><img class="brand-mark" src="/mark.svg" alt="">FeatherProbe</strong>
          <span class="npz-intro">${lock}${step === "offline" ? "面板连接" : "首次安装"}</span>
        </header>
        <div class="npz-card">
          <div class="npz-side" aria-hidden="true"></div>
          <div class="npz-main">${progress(step)}<div class="npz-body">${body}</div></div>
        </div>
      </div>
    </div>`;
    root.classList.remove("hidden");
    window.scrollTo(0,0);
    root.querySelector("h1").focus({preventScroll:true});
  }

  // These are names only. All secret creation and editing happens in Cloudflare.
  function deployment(blocked, retry) {
    if (state.loggedIn) return;
    const status = el("setup-check-status");
    if (status && blocked) {
      status.textContent = "配置尚未生效。请检查两项密钥是否不同，并确认已保存和部署。";
      return;
    }
    stop();
    controller = new AbortController();
    const row = (name, help) => `<div><div><code>${name}</code><small>${help}</small></div>
      <button type="button" aria-label="复制变量名 ${name}">${pluginIcon("copy",17)}</button></div>`;
    const guide = `<h1 tabindex="-1">部署配置未完成</h1>
      <p>面板已部署。请先为这个 Worker 配置两项运行时密钥，才能设置管理员密码。</p>
      <ol class="npz-guide">
        <li>打开 <a href="https://dash.cloudflare.com/" target="_blank" rel="noopener noreferrer">Cloudflare 控制台${pluginIcon("arrow-up-right",15)}</a>，在 <strong>Workers &amp; Pages</strong> 中选择当前 Worker。</li>
        <li>进入 <strong>设置 → 变量和机密</strong>（Variables and Secrets），选择 <strong>Secret</strong> 类型。请勿填到构建变量中。
          <div class="npz-secrets">
            ${row("SESSION_SECRET","会话签名密钥，更新面板时保留原值。")}
            ${row("SETUP_TOKEN","一次性安装码，请保存好，下一步要用。")}
          </div>
        </li>
        <li>用密码管理器生成两串不同的 64 位随机字母和数字，分别填入，保存并部署。</li>
      </ol>
      <small id="setup-check-status" role="status"></small>`;
    show(blocked ? "deployment" : "offline", (blocked ? guide :
      `<h1 tabindex="-1">暂时无法读取面板状态</h1><p>请检查网络连接和 Worker 运行状态，然后重试。</p>`) +
      `<button id="setup-retry" class="npz-submit" type="button">${pluginIcon("refresh-cw",17)}${blocked ? "重新检查配置" : "重新连接"}</button>`);
    for (const button of root.querySelectorAll(".npz-secrets button")) {
      const name = button.parentElement.querySelector("code").textContent;
      button.onclick = async () => {
        const feedback = el("setup-check-status");
        try {
          await navigator.clipboard.writeText(name);
          feedback.textContent = "已复制变量名 " + name;
        } catch {
          feedback.textContent = "请手动选择并复制变量名 " + name;
        }
      };
    }
    const button = el("setup-retry");
    button.onclick = async () => {
      button.disabled = true;
      const label = button.innerHTML;
      button.textContent = "正在检查…";
      try { await retry(); }
      finally { button.disabled = false; button.innerHTML = label; }
    };
  }

  function credential(id, label, hint, help) {
    const deployment = id === "setup-token";
    return `<label class="npz-label" for="${id}">${label}</label>
      <div class="npz-input">
        <input type="password" id="${id}" autocomplete="${deployment ? "one-time-code" : "new-password"}"
          aria-describedby="${help} setup-error" autocapitalize="none" spellcheck="false" placeholder="${hint}" required>
        <button type="button" aria-controls="${id}" aria-label="显示${label}" aria-pressed="false">${eye()}</button>
      </div>`;
  }

  function licenseReader(signal) {
    const dialog = el("setup-license-dialog");
    const open = el("setup-license-open");
    const copy = el("setup-license-text");
    let reading = false;
    el("setup-license-close").onclick = () => dialog.close();
    open.onclick = async event => {
      event.preventDefault();
      if (signal.aborted || el("setup-submit").disabled) return;
      dialog.showModal();
      copy.scrollTop = 0;
      if (reading || copy.dataset.loaded) return;
      reading = true;
      copy.textContent = "正在读取协议…";
      try {
        const response = await fetch(open.href, {
          mode:"same-origin", redirect:"error", cache:"no-store", credentials:"omit",
          referrerPolicy:"no-referrer", signal:AbortSignal.any([signal,AbortSignal.timeout(10000)]),
        });
        if (!response.ok) throw new Error();
        const text = await response.text();
        const [title,version] = text.split(/\r?\n/,2);
        if (title !== licenseTitle || version !== "版本 "+licenseVersion) throw new Error();
        copy.textContent = text;
        copy.dataset.loaded = "true";
      } catch {
        if (!signal.aborted) copy.textContent = "无法读取当前版本的许可协议，请关闭后重新打开。";
      } finally { reading = false; }
    };
  }

  function start() {
    if (controller || state.loggedIn) return;
    controller = new AbortController();
    if (!window.isSecureContext) {
      show("password", `<h1 tabindex="-1">需要安全连接</h1>
        <p>请用 HTTPS 打开面板后再设置密码。本地开发可使用 localhost 或 127.0.0.1。</p>`);
      return;
    }
    show("password", `<h1 tabindex="-1">设置管理员密码</h1>
      <p>先验证部署身份，再为这个面板设置登录密码。</p>
      <form method="post" id="setup-form" novalidate>
        ${credential("setup-token","部署密钥","输入部署时配置的 SETUP_TOKEN","setup-hint")}
        <small id="setup-hint">仅首次安装使用，可向部署者获取。</small>
        ${credential("setup-password","管理员密码","输入 15 至 128 个字符","setup-length")}
        <div class="npz-length" id="setup-length"><i></i><i></i><i></i><i></i><span>至少 15 个字符</span></div>
        ${credential("setup-confirm","确认密码","再次输入管理员密码","setup-length")}
        <div class="npz-consents">
          <div class="npz-consent">
            <input type="checkbox" id="setup-license" required autocomplete="off" aria-labelledby="setup-license-label" aria-describedby="setup-error">
            <span id="setup-license-label"><label for="setup-license">我已阅读并同意</label><a href="/LICENSE.txt" id="setup-license-open" aria-haspopup="dialog">《${licenseTitle}》${licenseVersion}</a></span>
          </div>
          <small id="setup-sync-hint">登录后，面板自动从官方同步公告、广告和面板及插件更新信息，并从 GitHub 检查 Agent 版本。请求可能携带面板域名。升级需管理员确认。</small>
          <label class="npz-consent">
            <input type="checkbox" id="setup-stats" autocomplete="off" aria-describedby="setup-stats-hint">
            <span>参与安装统计<span class="npz-optional">（可选）</span></span>
          </label>
          <small id="setup-stats-hint">仅向 console.featherprobe.com 发送一次随机生成的安装标识哈希、首次安装时间和面板版本。通过浏览器发送，网络服务会处理连接 IP，安装统计不保存 IP 或域名。不勾选也能安装。</small>
        </div>
        <div id="setup-error" class="npz-error" role="alert"></div>
        <button type="submit" class="npz-submit" id="setup-submit">保存并继续${pluginIcon("arrow-right")}</button>
      </form>
      <dialog id="setup-license-dialog" aria-labelledby="setup-license-heading">
        <div class="npz-license-bar">
          <h2 id="setup-license-heading">软件许可协议 · ${licenseVersion}</h2>
          <button id="setup-license-close" type="button" aria-label="关闭许可协议" autofocus>${pluginIcon("x",20)}</button>
        </div>
        <pre id="setup-license-text" tabindex="0" aria-label="许可协议全文"></pre>
      </dialog>`);
    const form = el("setup-form");
    const length = el("setup-length");
    const password = el("setup-password");
    const confirmation = el("setup-confirm");
    const token = el("setup-token");
    const license = el("setup-license");
    const stats = el("setup-stats");
    const submit = el("setup-submit");
    const error = el("setup-error");
    const {signal} = controller;
    licenseReader(signal);
    window.addEventListener("pagehide", () => form.reset(), {signal});

    for (const button of form.querySelectorAll("button[aria-controls]")) {
      const field = el(button.getAttribute("aria-controls"));
      const label = field.labels[0].textContent;
      button.onclick = () => {
        const visible = field.type === "password";
        field.type = visible ? "text" : "password";
        button.setAttribute("aria-label", (visible ? "隐藏" : "显示") + label);
        button.setAttribute("aria-pressed", String(visible));
        button.innerHTML = eye(visible);
      };
    }

    form.oninput = () => {
      error.textContent = "";
      for (const field of form.querySelectorAll("[aria-invalid]")) field.removeAttribute("aria-invalid");
      const n = Array.from(password.value).length;
      length.lastElementChild.textContent = n > 128 ? "最多 128 个字符" : n >= 15
        ? "长度符合要求" : n ? "还需 " + (15 - n) + " 个字符" : "至少 15 个字符";
      length.dataset.state = n > 128 ? "long" : n >= 15 ? "valid" : "short";
      length.querySelectorAll("i").forEach((bar, i) => bar.classList.toggle("filled", n >= [1,5,10,15][i]));
    };
    function reject(text, field) {
      error.textContent = text;
      field?.setAttribute("aria-invalid", "true");
      field?.focus();
    }
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled || signal.aborted) return;
      if (!token.value.trim()) return reject("请输入部署密钥 SETUP_TOKEN。", token);
      const n = Array.from(password.value).length;
      if (n < 15 || n > 128 || !password.value.trim()) return reject("密码需要 15 至 128 个字符，不能全为空格。", password);
      if (password.value === token.value.trim()) return reject("请使用与部署密钥不同的密码。", password);
      if (password.value !== confirmation.value) return reject("两次输入的密码不一致。", confirmation);
      if (!license.checked) return reject("请先阅读并同意软件许可协议。", license);

      const installationStats = stats.checked;
      const normal = submit.innerHTML;
      const controls = [...form.elements];
      for (const button of form.querySelectorAll('[aria-pressed="true"]')) button.click();
      for (const control of controls) control.disabled = true;
      submit.textContent = "正在设置…";
      error.textContent = "";
      let failure;
      try {
        const result = await api("/api/setup", {
          method:"POST", cache:"no-store", redirect:"error", signal,
          body:JSON.stringify({token:token.value.trim(),password:password.value,
            license_version:licenseVersion,installation_stats:installationStats}),
        });
        if (result.ok !== true) throw new Error("invalid_setup_response");
        if (installationStats && result.install_report) {
          // An optional report must never delay or undo a successful setup.
          Promise.resolve().then(() => window.submitInstallStats?.(result.install_report)).catch(() => {});
        }
      } catch (e) { failure = e; }
      if (signal.aborted) return;
      if (failure) {
        for (const control of controls) control.disabled = false;
        submit.innerHTML = normal;
        switch (failure.message) {
          case "invalid_setup_token":
            token.value = "";
            return reject("部署密钥不正确，请核对 SETUP_TOKEN。", token);
          case "invalid_password": return reject("密码不符合要求，请更换。", password);
          case "license_required":
            license.checked = false;
            return reject("请刷新页面，阅读并同意当前版本的软件许可协议。", license);
          case "setup_unavailable":
            showLogin();
            el("login-error").textContent = "当前面板已退出安装流程，请使用管理员密码登录。";
            el("login-error").classList.remove("hidden");
            return;
          case "rate_limited": return reject("尝试过于频繁，请稍后重试。");
          case "https_required": return reject("需要通过 HTTPS 设置密码。");
          default: return reject("无法确认安装结果。请刷新页面检查状态后再试。");
        }
      }

      // The server issued a regular session. Drop all initial credentials
      // before starting the dashboard or requesting factor enrollment.
      form.reset();
      app.inert = true;
      showApp();
      security();
    };
  }

  function security() {
    show("security", `<h1 tabindex="-1">配置安全模式 <em>可选</em></h1>
      <p>密码已保存。选择登录和终端的验证方式。</p>
      <button type="button" class="npz-mode" data-mode="security">
        <i>${auth}</i><span><strong>身份验证器</strong><small>使用 6 位动态验证码</small></span>${pluginIcon("chevron-right")}
      </button>
      <button type="button" class="npz-mode" data-mode="telegram">
        <i>${plane}</i><span><strong>Telegram 机器人</strong><small>扫码登录，在私聊中确认终端授权</small></span>${pluginIcon("chevron-right")}
      </button>
      <div class="npz-note">${pluginIcon("info",16)}<span>可稍后在设置中配置。配置前无法开启终端。</span></div>
      <div id="setup-status" class="npz-error" role="status"></div>
      <div class="npz-actions"><button class="npz-secondary" id="setup-skip" type="button">暂时跳过${pluginIcon("arrow-right",16)}</button></div>`);
    for (const button of root.querySelectorAll("[data-mode]")) button.onclick = () => enroll(button);
    el("tg-cancel").addEventListener("click", () => {
      if (modal.dataset.setup === "telegram") modal.classList.add("hidden");
    }, {signal:controller.signal});
    el("setup-skip").onclick = () => finish("");
  }

  // Reuse the panel's password challenges, local QR generation and Telegram
  // cancellation. The modal is only an enrollment UI. Its badges are never
  // treated as proof that a factor was configured.
  function enroll(trigger) {
    const tab = trigger.dataset.mode;
    const telegram = tab === "telegram";
    const {signal} = controller;
    root.inert = true;
    modal.dataset.setup = tab;
    modal.classList.remove("hidden");
    choosePreferences(tab);
    (telegram ? modal.querySelector(".pref-close") : el("totp-setup-password")).focus();
    const badge = el(telegram ? "tg-state" : "totp-state");
    let opened = false;
    observer = new MutationObserver(() => {
      if (modal.classList.contains("hidden")) {
        closeEnrollment();
        verifyEnrollment(trigger,signal);
      } else if (badge.classList.contains("is-on")) {
        modal.classList.add("hidden");
      } else if (telegram && !opened && !el("tg-edit").disabled) {
        opened = true;
        el("tg-edit").click();
      }
    });
    observer.observe(modal,{attributes:true,attributeFilter:["class"]});
    observer.observe(badge,{attributes:true,attributeFilter:["class"]});
    if (telegram) observer.observe(el("tg-edit"),{attributes:true,attributeFilter:["disabled"]});
  }

  function closeEnrollment() {
    observer?.disconnect();
    observer = null;
    if (modal.dataset.setup) {
      delete modal.dataset.setup;
      modal.classList.add("hidden");
    }
    root.inert = false;
  }

  async function verifyEnrollment(trigger, signal) {
    const buttons = root.querySelectorAll("button");
    buttons.forEach(button => button.disabled = true);
    const status = el("setup-status");
    status.textContent = "正在检查验证方式…";
    try {
      const conf = await api("/api/settings/telegram", {
        signal:AbortSignal.any([signal, AbortSignal.timeout(10000)]), cache:"no-store",
      });
      if (signal.aborted) return;
      if (conf.totp_enabled || conf.enabled) {
        finish(conf.totp_enabled ? "身份验证器" : "Telegram 机器人");
        return;
      }
      status.textContent = "";
    } catch {
      if (signal.aborted) return;
      status.textContent = "暂时无法确认绑定状态，可稍后在设置中查看。";
    } finally {
      buttons.forEach(button => button.disabled = false);
      if (!signal.aborted && trigger.isConnected) trigger.focus();
    }
  }

  function finish(method) {
    show("complete", `<div class="npz-complete">${pluginIcon("circle-check",40)}<h1 tabindex="-1">安装完成</h1>
      <p>管理员密码已设置。进入仪表盘，添加你的第一台服务器。</p>
      <div class="npz-summary"><span>安全模式</span><strong>${method || "已跳过"}</strong></div>
      <div class="npz-note">${lock}<span>${method ? "开启终端时需要二次验证。" : "终端默认关闭，可在「设置」中配置二次验证。"}</span></div>
      <button class="npz-submit" id="setup-finish" type="button">进入仪表盘${pluginIcon("arrow-right")}</button></div>`);
    el("setup-finish").onclick = () => {
      stop();
      window.scrollTo(0,0);
      document.querySelector('[data-nav="overview"]')?.focus({preventScroll:true});
    };
  }

  function stop() {
    if (!controller) return;
    controller.abort();
    controller = null;
    closeEnrollment();
    el("setup-form")?.reset();
    root.replaceChildren();
    root.classList.add("hidden");
    app.inert = false;
  }

  return { start, stop, deployment };
})();
