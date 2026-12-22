"use strict";

// Remote content only supplies text and explicitly opened HTTPS links.
// All version comparisons and dismissal state stay in the panel.
const projectUI = (() => {
  let data, timer, pending, renderKey, receivedAt;
  const dismissed = new Set();
  const news = document.getElementById("project-news");
  const check = document.getElementById("project-check");

  function external(item, label) {
    if (!item.link || !/^https:\/\//i.test(item.link)) return "";
    return `<a href="${esc(item.link)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${label}${pluginIcon("arrow-up-right",15)}</a>`;
  }

  function render() {
    if (!data) return;
    const now = data.now + (performance.now() - receivedAt);
    const entries = data.entries.filter(e => !e.end || now < e.end);
    const releases = entries.filter(e => e.kind === "release");
    const agent = releases.find(e => e.target === "agent");
    const outdated = [];
    let known = 0;
    if (agent) for (const node of state.servers.values()) {
      const v = node.hello?.agent_version;
      if (!pluginAgentAtLeast(v, "0.0.0")) continue;
      known++;
      if (!pluginAgentAtLeast(v, agent.version)) outdated.push([node.id, node.name, v]);
    }
    const behind = outdated.length;
    const key = JSON.stringify([state.view, outdated, known, entries.length]);
    if (key === renderKey) return;
    renderKey = key;
    const status = {ok:"更新检查完成",failed:"暂时无法检查更新，请稍后重试",off:"未配置项目服务，自动检查已关闭",invalid:"项目服务地址无效"};
    const privacy = {off:"安装统计已关闭",registered:"安装统计仅登记已配置的面板域名",invalid:"安装统计配置无效，未上报",failed:"域名登记失败，将在下次检查时重试"};
    $("project-status").textContent = (data.panel ? "当前面板 v" + data.panel + " · " : "") + status[data.status];
    $("project-privacy").textContent = privacy[data.registration] || "";
    const updates = [];
    const versions = $("project-versions");
    const previous = versions.querySelector("select")?.value;
    releases.sort((a,b) => Number(a.target === "agent") - Number(b.target === "agent"));
    versions.innerHTML = releases.map(item => {
      const panel = item.target === "panel";
      const update = panel ? !pluginAgentAtLeast(data.panel, item.version) : behind > 0;
      const label = (panel ? "面板" : "Agent") + " v" + item.version;
      if (update) updates.push({...item, label});
      const info = panel ? (update ? "可更新" : "无需更新") :
        !known ? "暂无已知版本的节点" : `${known} 台已知版本中，${behind} 台可更新`;
      let guide = "";
      if (update && !panel) {
        const bundled = $("bundled-agent-version").textContent;
        const ready = pluginAgentAtLeast(bundled, item.version);
        const help = ready ? "HTTPS 面板可在节点设置中复制升级命令。升级会重启 Agent。" :
          "面板已核验 GitHub 上的 Agent v" + bundled + "，请先按发布说明更新面板的版本清单。";
        guide = `<p>${esc(help)}</p><div class="project-picker">
          <select aria-label="待更新节点">${outdated.map(([id,name,v]) =>
            `<option value="${esc(id)}"${previous === id ? " selected" : ""}>${esc(name)} · v${esc(v)}</option>`).join("")}</select>
          <button type="button" class="btn" data-node-settings>节点设置</button></div>`;
      }
      return `<article><b>${esc(label)}</b> · ${esc(info)}<p>${esc(item.title)}\n${esc(item.text)}</p>
        ${guide}${external(item, "查看发布页")}</article>`;
    }).join("");
    const visible = entries.filter(e => (e.kind === "notice" && state.view === "overview") ||
      (e.kind === "ad" && e.target === state.view));
    if (state.view === "overview") visible.unshift(...updates);
    visible.sort((a,b) => Number(a.kind === "ad") - Number(b.kind === "ad"));
    news.innerHTML = visible.filter(e => !dismissed.has(e.revision)).map(e => {
      const ad = e.kind === "ad", update = e.kind === "release";
      return `<article class="${ad ? "sponsored" : ""}">
        <span>${ad ? "广告" : update ? "更新" : "公告"}</span>
        <div><b>${esc(update ? e.label + " 可更新" : e.title)}</b> ${esc(update ? e.title : e.text)}</div>
        ${update ? '<button type="button" data-versions>查看更新</button>' : external(e, "查看详情")}
        <button type="button" data-dismiss="${esc(e.revision)}" aria-label="关闭此条消息">${pluginIcon("x",16)}</button>
      </article>`;
    }).join("");
    news.classList.toggle("hidden", !news.childElementCount);
  }

  document.getElementById("project-versions").onclick = event => {
    if (!event.target.closest("[data-node-settings]")) return;
    const id = $("project-versions").querySelector("select").value;
    if (!state.servers.has(id)) return;
    prefReturnFocus = null;
    $("settings-modal").classList.add("hidden");
    openDetail(id, "settings");
  };

  news.onclick = event => {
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

  async function load(refresh = false) {
    if (pending || !state.loggedIn) return;
    clearTimeout(timer);
    const controller = pending = new AbortController();
    check.disabled = true;
    check.textContent = "检查中…";
    try {
      data = await api("/api/project" + (refresh ? "?refresh=1" : ""), {signal:controller.signal});
    } catch {
      if (controller.signal.aborted) return;
      data = {entries:[], status:"failed"};
    } finally {
      if (controller === pending) {
        pending = null;
        check.disabled = false;
        check.textContent = "检查更新";
      }
    }
    receivedAt = performance.now();
    renderKey = null;
    render();
    if (refresh) toast($("project-status").textContent);
    if (data.status === "ok" || data.status === "failed") {
      const ends = data.entries.filter(e => e.end).map(e => e.end - data.now);
      timer = setTimeout(() => load(), Math.max(1000, Math.min(300000, ...ends)));
    }
  }
  check.onclick = () => load(true);
  function stop() {
    clearTimeout(timer);
    pending?.abort();
    pending = data = renderKey = null;
    dismissed.clear();
    news.classList.add("hidden");
    for (const el of [news, $("project-status"), $("project-privacy"), $("project-versions")]) el.replaceChildren();
  }
  return {render, load, stop};
})();
