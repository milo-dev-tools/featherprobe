"use strict";

// The project service supplies text, validated image revisions and user-initiated HTTPS links.
// All version comparisons and dismissal state stay in the panel.
const projectUI = (() => {
  let data, timer, pending, renderKey, receivedAt;
  const dismissed = new Set();
  const news = document.getElementById("project-news");
  const check = document.getElementById("project-check");

  const messages = document.createElement("div");
  const ads = document.createElement("div");
  messages.className = "project-messages";
  ads.className = "np-ad-slot";
  ads.hidden = true;
  news.append(messages, ads);

  let adKey, expiry, unmount;
  const paused = new Map();
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  // Some browsers suspend the monotonic clock across system sleep. Keep the
  // Hub's time as the reference and include elapsed wall time on wake-up.
  const clock = () => data.now + Math.max(performance.now() - receivedAt.tick, Date.now() - receivedAt.wall);
  const slidesOf = item => [item, ...(Array.isArray(item.slides) ? item.slides.slice(0,4) : [])];
  const inSchedule = (item, now) => (item.start == null || item.start <= now) && (item.end == null || now < item.end);

  // Do not trust optional artwork or navigation supplied by a third-party
  // console. The panel also validates these fields before sending the feed.
  function slides(target, now) {
    if (!["overview", "plugins"].includes(target)) return [];
    const head = data.entries.find(i => i.kind === "ad" && i.target === target);
    if (!head) return [];
    const seen = new Set();
    return slidesOf(head).filter(i => {
      if (i?.kind !== "ad" || i.target !== target || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(i.revision) ||
          dismissed.has(i.revision) || seen.has(i.revision) || !inSchedule(i, now) ||
          typeof i.title !== "string" || !i.title.trim() || i.title.length > 60 ||
          typeof i.text !== "string" || i.text.length > 160 ||
          (i.duration != null && (!Number.isInteger(i.duration) || i.duration < 3 || i.duration > 60))) return false;
      try {
        const url = new URL(i.link);
        if (url.protocol !== "https:" || url.username || url.password) return false;
      } catch { return false; }
      seen.add(i.revision);
      return true;
    });
  }

  // Only locally drawn art is used as a placeholder. No remote markup or styles.
  function serverArt(){
   const layer=(x,y,n)=>`<g transform="translate(${x} ${y})">
   <path d="M-31 0L0 -14 31 0 0 15Z" fill="url(#project-rack-top)" stroke="white" stroke-width=".9"/>
   <path d="M-31 0L0 15V25L-31 10Z" fill="url(#project-rack-face)" stroke="#f9faff" stroke-width=".75"/>
   <path d="M0 15L31 0V10L0 25Z" fill="#756beb" stroke="white" stroke-width=".65"/>
   <path d="M-26 7L-16 11.7" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round"/>
   <path d="M6 16.5L9 15M12 13.5L15 12" stroke="#baffed" stroke-width="1.9" stroke-linecap="round"/>
   </g>`
   return `<svg aria-hidden="true" class="rackart" viewBox="0 0 336 84" fill="none"><defs><linearGradient id="project-rack-top" x2=".8" y2=".8"><stop stop-color="#d2d8ff"/><stop offset="1" stop-color="#fdfdff"/></linearGradient><linearGradient id="project-rack-face" x2="1" y2=".4"><stop stop-color="#b8b8ff"/><stop offset="1" stop-color="#8881fd"/></linearGradient></defs>
   <g stroke="#9793f6" opacity=".4" stroke-width=".95"><path d="M0 61L123 3H240L331 42M28 81L151 22H207L326 77M4 40L97 80H223L327 31M144 82L270 21H307M57 56H115L192 18 230 18"/><path d="M62 5L214 78M103 5L255 79M149 3L310 76M86 73L208 13" stroke-dasharray="2 4"/></g>
   <g fill="#fff" stroke="#a299f9"><circle cx="35" cy="45" r="2.6"/><circle cx="257" cy="45" r="2"/><circle cx="289" cy="21" r="3"/><circle cx="86" cy="65" r="2.3"/></g><g opacity=".62" transform="translate(96 25) scale(.58)">${layer(0,33)}${layer(0,19)}</g><g opacity=".8" transform="translate(218 19) scale(.72)">${layer(0,40)}${layer(0,26)}${layer(0,12)}</g>
   <g transform="translate(153,0)">${layer(0,51)}${layer(0,38)}${layer(0,25)}
   <path d="M-11 25L0 20 11 25 0 30Z" fill="#9b91fd" stroke="#fff"/></g></svg>`
  }
   function networkArt(){
     return `<svg class="rackart" viewBox="0 0 336 84" fill="none" aria-hidden="true">
     <defs><radialGradient id="netball" cx="36%" cy="20%" r="86%"><stop stop-color="#f1ffff"/><stop offset=".45" stop-color="#a2e2ef"/><stop offset="1" stop-color="#41acc9"/></radialGradient></defs>
     <g stroke="#42b4c9" opacity=".58"><path d="M2 56Q80 -1 167 36T331 43M0 38Q88 69 170 37T336 39M26 81Q142 -2 281 71" stroke-dasharray="3 4"/><path d="M48 18L91 56 151 42 219 20 258 61 291 38"/></g>
     <g transform="translate(168 43) rotate(-23)" stroke="#fff" stroke-opacity=".86"><circle r="35" fill="url(#netball)"/><ellipse rx="16" ry="35"/><ellipse rx="29" ry="35"/><path d="M-35 0H35M-32 -14Q0 -7 32 -14M-27 -22Q0 -13 27 -22M-32 14Q0 7 32 14M-27 22Q0 13 27 22"/><path d="M-34 -6C-90 3 -28 12 12 8S71 -2 34 -6" stroke="#46a1d2" stroke-width="1.8"/></g>
     <g fill="#229db6" stroke="white" stroke-width="1.6"><circle cx="48" cy="18" r="3"/><circle cx="91" cy="56" r="4"/><circle cx="151" cy="42" r="4"/><circle cx="219" cy="20" r="4"/><circle cx="258" cy="61" r="3"/><circle cx="291" cy="38" r="3"/></g></svg>`
   }
   function storageArt(){
     return `<svg class="rackart" viewBox="0 0 336 84" fill="none" aria-hidden="true">
     <defs><linearGradient id="cloudbg" x2=".15" y2="1"><stop stop-color="#fafcff"/><stop offset="1" stop-color="#94bcfc"/></linearGradient></defs>
     <g stroke="#6499f7" opacity=".45"><path d="M9 53H65L92 30H210L266 57H313M89 75H121L181 30H247L279 11M76 8L198 76H233L276 35H334" stroke-dasharray="3 4"/>
     <path d="M41 22H96L139 52M231 54L261 23H310M35 64H116"/></g>
     <g fill="#729bfa" stroke="white"><circle cx="42" cy="22" r="3"/><circle cx="68" cy="64" r="3.5"/><circle cx="261" cy="23" r="4"/><circle cx="279" cy="57" r="3.5"/></g>
     <g transform="translate(104,6)"><path fill="#6a97e6" d="M38 60H98C127 58 124 23 99 23C89 -4 50 0 42 24C12 20 6 60 38 60Z"/><path fill="url(#cloudbg)" stroke="#fff" stroke-width="1.2" d="M32 54H92C121 52 118 17 93 17C83 -10 44 -6 36 18C6 14 0 54 32 54Z"/>
     <path d="M61 44V18L50 29M61 18L72 29" stroke="#5385e2" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></g>
     <ellipse cx="168" cy="74" rx="48" ry="3.5" fill="#87acf1" opacity=".22"/></svg>`
   }

  function mount(items, target, previous) {
    const events = new AbortController();
    const on = (el, name, handler) => el.addEventListener(name, handler, {signal:events.signal});
    const control = (action, icon, label) =>
      `<button type="button" data-slide="${action}" title="${label}" aria-label="${label}">${pluginIcon(icon,15)}</button>`;
    const dots = items.map((item, i) =>
      `<button type="button" data-index="${i}" aria-label="第 ${i+1} 条广告" title="${esc(item.title)}"><i></i></button>`).join("");
    ads.innerHTML = `<section class="sponsored npad" aria-label="${target === "plugins" ? "插件商店" : "首页"}广告" aria-roledescription="轮播">
      <span class="adlabel">广告</span><div class="adwords" role="group" aria-atomic="true"></div>
      <div class="advisual" aria-hidden="true"></div>
      ${items.length > 1 ? `<div class="adbar">${control("prev","chevron-left","上一条广告")}
        <div class="adpages">${dots}</div>${control("next","chevron-right","下一条广告")}
        ${control("play","pause","暂停轮播")}</div>` : ""}
      <a class="adlink" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">查看详情${pluginIcon("arrow-up-right",15)}</a>
      <button class="npib" type="button" data-slide="dismiss" title="本次隐藏这组广告" aria-label="本次隐藏这组广告">${pluginIcon("x",16)}</button>
    </section>`;
    const $ad = s => ads.querySelector(s);
    const slot = $ad(".npad"), words = $ad(".adwords"), visual = $ad(".advisual");
    const link = $ad(".adlink"), toggle = $ad("[data-slide=play]");
    const images = new Map();
    let auto, index, playing = !(paused.get(target) ?? motion.matches);
    let hover = false, keyboard = false, drag, blockClickUntil = 0;
    const busy = () => document.hidden || hover || keyboard || drag ||
      document.body.classList.contains("scroll-locked") || document.querySelector("dialog[open]");
    function schedule() {
      clearTimeout(auto);
      const run = playing && toggle && !busy();
      words.setAttribute("aria-live", run ? "off" : "polite");
      if (run) auto = setTimeout(() => {
        if (!busy()) show(index + 1);
      }, (items[index].duration ?? 6) * 1000);
    }
    function setPlaying(value) {
      playing = value;
      paused.set(target, !playing);
      toggle.title = playing ? "暂停轮播" : "播放轮播";
      toggle.setAttribute("aria-label", toggle.title);
      toggle.innerHTML = pluginIcon(playing ? "pause" : "play",14);
      schedule();
    }
    function artwork(item, theme) {
      const draw = () => {
        slot.classList.remove("with-image");
        visual.innerHTML = theme === "network" ? networkArt() : theme === "storage" ? storageArt() : serverArt();
      };
      const url = "/api/ad-images/" + item.revision;
      if (item.image !== url) return draw();
      // Reuse each authenticated same-origin image for this one mount only.
      if (!images.has(url)) {
        const img = new Image();
        img.alt = "";
        img.decoding = "async";
        img.referrerPolicy = "no-referrer";
        img.onerror = () => {
          images.set(url, null);
          if (img.parentNode === visual) draw();
        };
        img.src = url;
        images.set(url, img);
      }
      const image = images.get(url);
      if (!image) return draw();
      slot.classList.add("with-image");
      visual.replaceChildren(image);
    }
    function show(i, initial = false) {
      index = (i + items.length) % items.length;
      const item = items[index];
      if (!inSchedule(item, clock())) { queueMicrotask(render); return; }
      const theme = ["server","network","storage"][index % 3];
      slot.dataset.theme = theme;
      slot.dataset.revision = item.revision;
      words.setAttribute("aria-label", `第 ${index+1} 条，共 ${items.length} 条`);
      words.innerHTML = `<strong>${esc(item.title)}</strong>${item.text ? `<span>${esc(item.text)}</span>` : ""}`;
      words.title = [item.title, item.text].filter(Boolean).join(" · ");
      link.href = item.link;
      link.setAttribute("aria-label", "查看广告详情 · " + item.title);
      artwork(item, theme);
      ads.querySelectorAll("[data-index]").forEach((dot,n) => dot.setAttribute("aria-current", String(n === index)));
      if (!initial && !motion.matches) for (const el of [words, visual])
        el.animate?.([{opacity:0.3, transform:"translateX(6px)"},{opacity:1, transform:"none"}],{duration:220,easing:"ease-out"});
      schedule();
    }
    on(ads, "click", e => {
      if (performance.now() < blockClickUntil) { e.preventDefault(); return; }
      if (e.target.closest("a") && !inSchedule(items[index], clock())) { e.preventDefault(); render(); return; }
      const button = e.target.closest("button");
      if (!button) return;
      const {slide, index:n} = button.dataset;
      if (n != null) show(Number(n));
      if (slide === "prev" || slide === "next") show(index + (slide === "next" ? 1 : -1));
      if (slide === "play") {
        if (!playing) hover = keyboard = false;
        setPlaying(!playing);
      }
      if (slide === "dismiss") {
        items.forEach(item => dismissed.add(item.revision));
        render();
        toast("本次登录已隐藏这组广告");
      }
    });
    on(document, "visibilitychange", () => {
      if (!document.hidden) render();
      if (!events.signal.aborted && toggle) schedule();
    });
    let watch;
    if (toggle) {
      on(ads, "keydown", e => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        show(index + (e.key === "ArrowRight" ? 1 : -1));
      });
      on(ads, "pointerenter", e => { if (e.pointerType === "mouse") { hover = true; schedule(); } });
      on(ads, "pointerleave", () => { hover = false; schedule(); });
      on(ads, "focusin", e => { if (e.target.matches(":focus-visible")) { keyboard = true; schedule(); } });
      on(ads, "focusout", e => { if (!ads.contains(e.relatedTarget)) { keyboard = false; schedule(); } });
      on(ads, "pointerdown", e => {
        if (!e.isPrimary || e.pointerType === "mouse") return;
        drag = {x:e.clientX, y:e.clientY};
        schedule();
      });
      on(ads, "pointerup", e => {
        if (!drag || !e.isPrimary) return;
        const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
        drag = null;
        if (Math.abs(dx) > Math.max(38, Math.abs(dy)*1.45)) {
          blockClickUntil = performance.now() + 300;
          show(index + (dx < 0 ? 1 : -1));
        } else schedule();
      });
      on(ads, "pointercancel", () => { drag = null; schedule(); });
      on(motion, "change", () => { if (motion.matches) setPlaying(false); });
      watch = new MutationObserver(schedule);
      watch.observe(document.body, {attributes:true, attributeFilter:["class"]});
      for (const dialog of document.querySelectorAll("dialog"))
        watch.observe(dialog, {attributes:true, attributeFilter:["open"]});
    }
    show(Math.max(0, items.findIndex(i => i.revision === previous)), true);
    if (toggle && !playing) setPlaying(false);
    return () => {
      clearTimeout(auto);
      events.abort();
      watch?.disconnect();
      for (const image of images.values()) if (image) image.onerror = null;
      ads.replaceChildren();
    };
  }

  function renderAds(now) {
    const items = slides(state.view, now);
    const key = JSON.stringify([state.view, ...items.map(item => item.revision)]);
    if (key === adKey) return;
    adKey = key;
    const previous = ads.firstElementChild?.dataset.revision;
    unmount?.();
    ads.hidden = !items.length;
    unmount = items.length ? mount(items, state.view, previous) : null;
  }

  function external(item, label) {
    if (!item.link || !/^https:\/\//i.test(item.link)) return "";
    return `<a href="${esc(item.link)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${label}${pluginIcon("arrow-up-right",15)}</a>`;
  }

  // The project feed can describe a matching release. Only the Hub's verified
  // release selects versions, links, upgrade commands and eligible nodes.
  let failedAt = null;
  function agentCheckStatus(release) {
    if (!release) return failedAt !== null ? "检查失败，请重试" : "等待 Agent 发布信息";
    const candidate = pluginAgentAtLeast(release.latest_version, "0.0.0") ? "v"+release.latest_version+" " : "";
    const status = {
      ok:"GitHub 发布已验证",
      unverified:"GitHub "+candidate+"未通过验证",
      failed:"GitHub 检查失败",
      off:"自动检查未启用",
      pending:"等待检查 GitHub 发布",
    };
    const failed = failedAt === (release.checked_at || 0);
    const detail = failed ? "检查失败，请重试" : status[release.status] || "未启用自动检查";
    const source = release.source !== "github" ? "使用面板内置版本" :
      failed || release.status !== "ok" ? "沿用上次已验证版本" : "";
    const time = release.checked_at ? "最近检查 "+fmtDateTime(release.checked_at) : "尚未检查";
    return [detail,source,time].filter(Boolean).join(" · ");
  }

  function catalogStatus() {
    const target = $("project-catalog-status");
    if (!target) return;
    const status = typeof pluginListingStatus === "undefined" ? "pending" : pluginListingStatus;
    const label = {
      pending:"正在同步…",
      ok:"已同步 " + (pluginListings?.size ?? 0) + " 个插件",
      failed:"同步失败，将自动重试",
      stale:"刷新失败，暂用上次验证通过的目录",
      legacy:"官方目录包含旧版 NodePulse 插件，等待官方迁移",
    };
    target.textContent = "插件目录 · " + (label[status] || "未接入，请更新面板 Worker");
  }

  function render() {
    if (!data && !state.agentRelease) return;
    const now = data ? clock() : Date.now();
    if (data) renderAds(now);
    const feed = data || {entries:[],status:"pending"};
    const entries = feed.entries.filter(e => e.kind !== "ad" && inSchedule(e, now));
    const releases = entries.filter(e => e.kind === "release");
    const agent = state.agentRelease;
    const outdated = [];
    if (agent) for (const node of state.servers.values()) {
      if (agentVersionState(node) === "older") outdated.push([node.id,node.name,node.hello.agent_version]);
    }
    const behind = outdated.length;
    const key = JSON.stringify([state.view, outdated, feed.panel, feed.status, feed.registration,
      agent?.version,agent?.source,agent?.status,agent?.checked_at,agent?.latest_version,failedAt,
      entries.map(e => e.revision)]);
    if (key === renderKey) {
      news.classList.toggle("hidden", ads.hidden && !messages.childElementCount);
      return;
    }
    renderKey = key;
    const notices = entries.filter(e => e.kind === "notice");
    const status = {pending:"正在同步公告与面板更新…",ok:"公告与面板更新检查完成 · " + notices.length + " 条公告",failed:"公告与面板更新检查失败，将自动重试"};
    const privacy = {off:"未参与安装统计",opted_in:"首次安装时已选择参与统计，仅尝试发送一次随机标识哈希、安装时间和面板版本。"};
    $("project-status").textContent = (feed.panel ? "当前面板 v" + feed.panel + " · " : "") +
      (status[feed.status] || "公告服务未接入，请更新面板 Worker");
    catalogStatus();
    $("project-privacy").textContent = privacy[feed.registration] || "";
    const updates = [];
    const versions = $("project-versions");
    const previous = versions.querySelector("select")?.value;
    const panels = releases.filter(e => e.target === "panel").map(item => {
      const update = !pluginAgentAtLeast(feed.panel,item.version);
      const label = "面板 v"+item.version;
      if (update) updates.push({...item, label});
      return `<article><b>${esc(label)}</b> · ${update ? "可更新" : "无需更新"}<p>${esc(item.title)}\n${esc(item.text)}</p>
        ${external(item, "查看发布页")}</article>`;
    }).join("");
    const label = agent ? "Agent v"+agent.version : "Agent";
    const description = agent && releases.find(e => e.target === "agent" && e.version === agent.version);
    if (behind) updates.push({kind:"release",revision:"agent-"+agent.version,label,title:"适用于 "+behind+" 台节点"});
    const guide = !behind ? "" : `<div class="project-picker">
      <select aria-label="待更新节点">${outdated.map(([id,name,v]) =>
        `<option value="${esc(id)}"${previous === id ? " selected" : ""}>${esc(name)} · v${esc(v)}</option>`).join("")}</select>
      <button type="button" class="btn" data-node-settings>节点设置</button></div>`;
    versions.innerHTML = panels + `<article data-agent-release>
      <div class="project-heading"><b>${esc(label)}</b>
        <span id="agent-update-count" data-pill="${behind ? "info" : "neutral"}">${agent ? behind+" 台可更新" : "待检查"}</span></div>
      <p role="status" id="agent-check-status">${esc(agentCheckStatus(agent))}</p>
      ${description ? `<p>${esc(description.title)}\n${esc(description.text)}</p>` : ""}
      ${guide}${agent ? external({link:agent.page}, "查看已验证版本") : ""}</article>`;
    const visible = state.view === "overview" ? [...updates, ...notices] : [];
    messages.innerHTML = visible.filter(e => !dismissed.has(e.revision)).map(e => {
      const update = e.kind === "release";
      return `<article>
        <span>${update ? "更新" : "公告"}</span>
        <div><b>${esc(update ? e.label + " 可更新" : e.title)}</b> ${esc(update ? e.title : e.text)}</div>
        ${update ? '<button type="button" data-versions>查看更新</button>' : external(e, "查看详情")}
        <button type="button" data-dismiss="${esc(e.revision)}" aria-label="关闭此条消息">${pluginIcon("x",16)}</button>
      </article>`;
    }).join("");
    news.classList.toggle("hidden", ads.hidden && !messages.childElementCount);
  }

  document.getElementById("project-versions").onclick = event => {
    if (!event.target.closest("[data-node-settings]")) return;
    const id = $("project-versions").querySelector("select").value;
    if (!state.servers.has(id)) return;
    prefReturnFocus = null;
    $("settings-modal").classList.add("hidden");
    openAgentVersion(id);
  };

  messages.onclick = event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.dismiss) {
      dismissed.add(button.dataset.dismiss);
      renderKey = null;
      render();
    } else {
      prefReturnFocus = button;
      $("settings-modal").classList.remove("hidden");
      choosePreferences("panel");
      check.scrollIntoView({block:"center"});
      check.focus({preventScroll:true});
    }
  };

  async function load(manual = false, refresh = manual || !data) {
    if (pending || !state.loggedIn) return;
    clearTimeout(timer);
    const controller = pending = new AbortController();
    check.disabled = true;
    check.textContent = "检查中…";
    try {
      const options = {signal:controller.signal,cache:"no-store"};
      const [feed,release] = await Promise.allSettled([
        api("/api/project" + (refresh ? "?refresh=1" : ""), options),
        manual ? api("/api/agent-release/check", {...options,method:"POST"}) : null,
        manual ? pluginCatalog(true) : null,
      ]);
      if (controller.signal.aborted || controller !== pending || !state.loggedIn) return;
      if (manual) {
        const success = release.status === "fulfilled" && syncAgentRelease(release.value?.agent_release);
        failedAt = success ? null : state.agentRelease?.checked_at || 0;
      }
      data = feed.status === "fulfilled" && Array.isArray(feed.value?.entries) ? feed.value : {entries:[], status:"failed"};
    } finally {
      if (controller === pending) {
        pending = null;
        check.disabled = false;
        check.textContent = "检查更新";
      }
    }
    receivedAt = {tick:performance.now(),wall:Date.now()};
    data.now ??= Date.now();
    // Keep unchanged slides mounted across checks so a notice update cannot
    // reset carousel controls, image downloads or the rotation timer.
    clearTimeout(expiry);
    render();
    expireLocally();
    if (manual) {
      const failed = [];
      if (data.status !== "ok") failed.push("公告与面板更新");
      if (pluginListingStatus !== "ok") failed.push("插件目录");
      toast(failed.length ? failed.join("、") + "未同步，请查看各项状态" : agentCheckStatus(state.agentRelease).split(" · ")[0]);
    }
    if (!document.hidden && canPoll()) {
      const limit = data.status === "failed" ? 30_000 : 60_000;
      const delay = Math.min(limit, data.refreshAfterMs ?? limit, ...deadlines());
      timer = setTimeout(() => load(), Math.max(1000, delay));
    }
  }
  const canPoll = () => data?.status === "ok" || data?.status === "failed";
  document.addEventListener("visibilitychange", () => {
    clearTimeout(timer);
    if (!document.hidden && canPoll()) load(false, true);
  });
  function deadlines() {
    const now = clock();
    return data.entries.flatMap(slidesOf).map(item => item.end).filter(t => t > now).map(t => t - now);
  }
  // Hide expired slides locally even if an upstream refresh is still pending.
  function expireLocally() {
    const delay = Math.min(...deadlines());
    if (Number.isFinite(delay)) expiry = setTimeout(() => {
      if (!data) return;
      render();
      expireLocally();
    }, Math.min(2147483647, delay + 1));
  }
  check.onclick = () => load(true);
  function stop() {
    clearTimeout(timer);
    clearTimeout(expiry);
    unmount?.();
    unmount = adKey = null;
    paused.clear();
    ads.hidden = true;
    pending?.abort();
    pending = data = renderKey = failedAt = null;
    dismissed.clear();
    news.classList.add("hidden");
    $("project-catalog-status")?.replaceChildren();
    for (const el of [messages, $("project-status"), $("project-privacy"), $("project-versions")]) el.replaceChildren();
  }
  return {render, load, stop, catalogStatus};
})();
