"use strict";

window.setupUI = (() => {
  const glyph=(paths,n=20)=>`<svg viewBox="0 0 24 24" width="${n}" height="${n}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
  const eye=(show=false)=>glyph('<path d="M2 12Q12-4 22 12Q12 28 2 12Z"/><circle cx="12" cy="12" r="3.2"/>'+(show?'<path d="m3 3 18 18"/>':''));
  const auth=glyph('<rect x="5" y="2" width="14" height="20" rx="3"/><path d="M11 18h2M9 10l2 2 4-4"/>',23);
  const plane=glyph('<path d="M21.5 3 2 10.7l7.4 3.1L12.7 21zM9.4 13.8 21.5 3"/>',22);
  const lock=glyph('<rect x="4.5" y="10" width="15" height="11" rx="3"/><path d="M7.5 10V7a4.5 4.5 0 0 1 9 0v3M12 14.6V17"/>',16);

  function artwork(step) {
    const layers=[124,62,0].map(y=>`<g transform="translate(0 ${y})">
      <path d="M92 246V283Q92 291 101 296L207 352Q220 359 233 352L339 296Q348 291 348 283V246Z" fill="url(#np-face)"/>
      <path d="M92 246V283Q92 291 101 296L207 352Q214 356 220 356V307Z" fill="url(#np-front)"/>
      <path d="M94 285Q94 290 104 295L210 351Q220 356 230 351L337 295Q346 290 346 285" fill="none" stroke="#c9ccff" stroke-width="1.6" opacity=".7"/>
      <path d="M207 181Q220 174 233 181L340 238Q356 246 340 255L233 312Q220 319 207 312L100 255Q84 246 100 238Z" fill="url(#np-shell)" stroke="#fff" stroke-width="1.6"/>
      <g transform="matrix(.9 .48 0 1 107 277)">
        <rect width="63" height="10" rx="5" fill="#b7c3ef"/>
        <rect x="1" y="1" width="61" height="9" rx="4" fill="#939bd9"/>
        <rect x="2" y="2" width="42" height="6" rx="3" fill="url(#np-signal)"/>
        <rect x="3" y="3" width="39" height="1.5" rx="1" fill="#fff" opacity=".48"/>
        <circle cx="90" cy="5" r="5" fill="white"/><circle cx="90" cy="5" r="3.7" fill="#18cea0"/><circle cx="105" cy="5" r="3.6" fill="#a8b6e6"/>
      </g>
      <g transform="matrix(.9 -.48 0 1 245 322)">
        ${Array.from({length:15},(_,k)=>`<rect x="${k*6.25}" width="3" height="13" rx="1.5" fill="#686bd8" opacity=".55"/>`).join('')}
      </g>
    </g>`).join('');
    const shape=step==='password'
      ? '<path d="M199 149v-14a21 21 0 0 1 42 0v14" fill="none" stroke="white" stroke-width="9"/><rect x="189" y="145" width="62" height="49" rx="11" fill="white"/><path d="M220 166v10" stroke="#6561fc" stroke-width="7" stroke-linecap="round"/><circle cx="220" cy="165" r="6" fill="#6561fc"/>'
      : '<path d="m188 151 20 21 41-43" stroke="#fff" stroke-width="13" stroke-linecap="round" stroke-linejoin="round" fill="none"/>';
    const diamond='M205 249Q220 241 235 249L387 330Q401 338 387 346L235 427Q220 435 205 427L53 346Q39 338 53 330Z';
    return `<svg class="npz-art" viewBox="0 0 440 576" aria-hidden="true" preserveAspectRatio="xMidYMid meet">
      <defs>
        <linearGradient id="np-shell" x2=".79" y2=".89"><stop stop-color="#fbfeff"/><stop offset=".52" stop-color="#ecf0ff"/><stop offset="1" stop-color="#c6ccff"/></linearGradient>
        <linearGradient id="np-front"><stop stop-color="#d2dcff"/><stop offset=".1" stop-color="#f0f4ff"/><stop offset=".8" stop-color="#e3eaff"/><stop offset="1" stop-color="#c9d3ff"/></linearGradient>
        <linearGradient id="np-face"><stop stop-color="#7070ff"/><stop offset=".52" stop-color="#9da9ff"/><stop offset=".95" stop-color="#b4bfff"/><stop offset="1" stop-color="#bfc9ff"/></linearGradient>
        <linearGradient id="np-signal"><stop stop-color="#8c76ff"/><stop offset="1" stop-color="#503bf1"/></linearGradient>
        <linearGradient id="np-glass" x1=".08" x2=".84" y2=".86"><stop stop-color="#b7baff"/><stop offset=".46" stop-color="#7b72fe"/><stop offset=".82" stop-color="#4e3aed"/><stop offset="1" stop-color="#3424c8"/></linearGradient>
        <linearGradient id="np-light" x2="0" y2="1"><stop stop-color="#877af4" stop-opacity="0"/><stop offset="1" stop-color="#786bff" stop-opacity=".45"/></linearGradient>
        <filter id="np-blur" x="-.6" width="2.2" y="-.6" height="2.2"><feGaussianBlur stdDeviation="13"/></filter>
        <pattern id="np-grid" width="50" height="26.6" patternUnits="userSpaceOnUse"><path d="M0 0 50 26.6 M50 0 0 26.6" stroke="#989af7" stroke-opacity=".13" stroke-width=".8"/></pattern>
        <path id="np-shape" d="M215 78Q220 75 225 78Q252 96 279 101Q286 102 286 111V147Q286 201 226 230Q220 233 214 230Q154 201 154 147V111Q154 102 161 101Q188 96 215 78Z"/>
      </defs>
      <path d="M0 266 220 152 440 266V576H0Z" fill="url(#np-grid)"/>
      <g fill="none" stroke="#a3a7ff" stroke-width="1.3">
        <path d="${diamond}" transform="translate(0 57)" stroke-dasharray="4 4"/>
        <path d="M-8 317 80 364V389L126 414M316 423 373 392V363L451 320M173 460 101 498H48L-20 535M275 451 397 516H459"/>
        <path d="M-10 225 61 263V287L107 312M335 310 389 281V254L457 218" stroke-dasharray="3 4"/>
      </g>
      ${[[61,263],[80,365],[48,498],[373,363],[389,258],[398,516]].map(([x,y])=>`<g transform="translate(${x} ${y})"><ellipse rx="9" ry="5.5" fill="#8a82f9"/><ellipse cy="-2.5" rx="9" ry="5.5" fill="white"/><ellipse cy="-3" rx="5" ry="3" fill="#7664fb"/></g>`).join('')}
      <ellipse cx="220" cy="419" rx="133" ry="63" filter="url(#np-blur)" fill="#6569e2" opacity=".42"/>
      ${layers}
      <ellipse cx="220" cy="247" rx="87" ry="43" fill="#e5eaff" stroke="#fff" stroke-width="2"/>
      <ellipse cx="220" cy="247" rx="69" ry="33" fill="#c6cbff" stroke="#acaffd"/>
      <ellipse cx="220" cy="247" rx="55" ry="26" fill="none" stroke="white" stroke-width="2.2"/>
      <path d="M148 131H292L274 249Q220 294 166 249Z" fill="url(#np-light)"/>
      <ellipse cx="220" cy="241" rx="46" ry="11" fill="#6656ef" opacity=".7" filter="url(#np-blur)"/>
      <g transform="translate(0 4)">
        <use href="#np-shape" transform="translate(0 7)" fill="#5245e0" stroke="#9189ff" stroke-width="4"/>
        <use href="#np-shape" fill="url(#np-glass)" stroke="#fcfdff" stroke-width="3"/>
        <use href="#np-shape" transform="translate(25.3 17.8) scale(.885)" fill="none" stroke="#e9e6ff" stroke-width="1.6" opacity=".6"/>
        ${shape}
      </g>
      <g fill="#8682ff"><path d="M112 100Q114 115 127 116Q114 118 112 132Q110 118 97 116Q110 115 112 100"/><path d="M321 168Q323 181 333 182Q323 184 321 196Q319 184 309 182Q319 181 321 168"/><circle cx="304" cy="80" r="3.5"/><circle cx="121" cy="180" r="3"/></g>
    </svg>`;
  }
  function progress(step) {
    const current=['password','security','complete'].indexOf(step);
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
          <span class="npz-intro">${lock}首次安装</span>
        </header>
        <div class="npz-card">
          <div class="npz-side">${artwork(step)}</div>
          <div class="npz-main">${progress(step)}<div class="npz-body">${body}</div></div>
        </div>
      </div>
    </div>`;
    root.classList.remove("hidden");
    window.scrollTo(0,0);
    root.querySelector("h1").focus({preventScroll:true});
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

  return { start, stop };
})();
