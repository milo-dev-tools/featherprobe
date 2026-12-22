"use strict";

const pluginServersPerPage = 8;
const githubReleases = "https://github.com/milo-dev-tools/featherprobe/releases";
const pluginCommunityURL = "https://github.com/milo-dev-tools/featherprobe-plugins";
function pluginReleaseTag(plugin) {
  if (!/^nodepulse-[a-z][a-z0-9-]*$/.test(plugin.id) || !/^\d+\.\d+\.\d+$/.test(plugin.version)) return null;
  return plugin.id + "-v" + plugin.version;
}

// Always filter the full fleet before paging. A change in the live inventory
// can remove the current page or make a previously eligible node unavailable.
function pluginServerPage(servers,product,{query = "",group = "",filter = "all",page = 0} = {}) {
  const q = query.trim().toLowerCase();
  const rows = servers.filter(n => {
    if (group && group !== "g:"+(n.group || "")) return false;
    if (q && ![n.name,n.id,n.group,n.hello?.hostname,n.hello?.arch,n.net?.as_org,n.net?.ip].join(" ").toLowerCase().includes(q)) return false;
    if (filter === "down") return !n.online;
    if (filter === "online") return n.online;
    if (filter === "all") return true;
    if (!product) return false;
    const info = pluginInfo(n,product);
    if (!n.online || !info.reported) return false;
    if (filter === "available") return info.action === "install";
    if (filter === "old") return info.entry?.update_available;
    if (filter === "off") return info.entry?.enabled === false;
    if (filter === "installed") return !!info.entry;
    return filter === "missing" && !info.entry;
  });
  const pages = Math.max(1,Math.ceil(rows.length / pluginServersPerPage));
  const pageIndex = Math.min(pages-1,Math.max(0,page));
  const first = pageIndex * pluginServersPerPage;
  return {rows:rows.slice(first,first+pluginServersPerPage), total:rows.length, first, pages, index:pageIndex};
}

// The catalog is the source of products. An inventory is only a snapshot of a
// particular server; it never adds an unlisted product or supplies an action.
const pluginStore = (() => {
  const panel = () => $("plugins-panel");
  const categories = { all:"全部", network:"网络检测", system:"系统工具", media:"流媒体", tools:"实用工具", benchmark:"性能测试" };
  const statuses = { all:"全部状态", online:"在线", available:"可安装", installed:"已安装", missing:"未安装", off:"已停用", old:"可更新", down:"离线" };
  const platforms = { "linux-x86_64":"x86_64", "linux-aarch64":"ARM64" };
  const linux = p => Object.keys(platforms).filter(k => p.artifacts[k]);
  const signed = p => linux(p).length && linux(p).every(k => /^[0-9a-f]{128}$/.test(p.artifacts[k].signature));
  const listing = p => pluginListings?.get(p.id);
  const displayName = p => listing(p)?.name || pluginName(p);
  const displayVersion = p => listing(p)?.version || p.version;
  const origin = p => {
    if (!available(p) || !signed(p)) return null;
    if (benchmarkPlugin(p) || ["nodepulse-media","nodepulse-load","nodepulse-backtrace","nodepulse-trace","nodepulse-docker","nodepulse-security","nodepulse-ipquality"].includes(p.id))
      return {label:"官方插件",tone:"info"};
    const proof = listing(p)?.community;
    if (!proof || proof.id !== p.id || proof.version !== p.version ||
        proof.descriptor_sha256 !== p.descriptor_sha256 || pluginAuthor(p) !== "@"+proof.author ||
        !/^[a-zA-Z0-9-]{1,39}$/.test(proof.author) || !/^[0-9a-f]{40}$/.test(proof.sha) ||
        !Number.isSafeInteger(proof.number) || proof.number < 1) return null;
    return {label:"社区认证",tone:"success",proof};
  };
  const type = p => {
    const key = listing(p)?.category || p.category;
    return Object.hasOwn(categories,key) && key !== "all" ? key : "tools";
  };
  const intro = p => listing(p)?.description || (p.id === "nodepulse-media" && p.parameters?.services?.choices
    ? `检测 ${p.parameters.services.choices.length} 个流媒体与 AI 服务的可达性及地区提示。`
    : p.metadata?.description || p.name);
  const minimum = p => pluginMinimum(p) ? `<span>Agent ≥ v${esc(pluginMinimum(p))}</span>` : "";
  const available = p => pluginListed(p) && !pluginInfo(null,p).unsupported;
  const icon = (name, size = 16) => pluginIcon(name, size);
  const button = (action, text, cls = "", attrs = "") =>
    `<button type="button" class="ps-button ${cls}" data-ps="${action}" ${attrs}>${text}</button>`;
  const guide = () => button("guide", icon("book-open")+"安装指南", "ps-border");
  const search = (item, value = "") => `<label class="ps-search">${icon("search")}
    <input type="search" id="ps-query" placeholder="搜索${item}" aria-label="搜索${item}" value="${esc(value)}"></label>`;

  let products, product, category, query, target, selection, signature, generation = 0;
  let dialogServer, collectorTask, collectorError;

  function clearCollector() {
    collectorTask?.close();
    collectorTask = collectorError = null;
  }
  window.addEventListener("pagehide",() => {
    if (collectorTask) {
      clearCollector();
      signature = null;
      sync();
    }
  });

  // Leave focused controls in place across inventory updates.
  const rendered = new WeakMap();
  function replaceIfChanged(element, html) {
    if (rendered.get(element) === html) return false;
    element.innerHTML = html;
    rendered.set(element,html);
    return true;
  }

  function close() {
    clearCollector();
    generation++;
    panel().inert = false;
    products = product = target = dialogServer = signature = null;
    $("ps-dialog")?.close();
    panel().replaceChildren();
  }

  function readProducts(entries) {
    // Unknown IDs are display-only placeholders. Never turn project metadata
    // into a manifest or use it to provide parameters or download URLs.
    products = pluginListings ? [...pluginListings.keys()].map(id => pluginDirectory.get(id) || {id}) : entries;
    if (category !== "all" && !products.some(p => type(p) === category)) category = "all";
  }

  async function open() {
    close();
    const key = generation;
    const initial = selection;
    selection = null;
    category = "all";
    query = "";
    panel().textContent = "正在读取插件目录…";
    try {
      const entries = await pluginCatalog();
      if (generation !== key) return;
      readProducts(entries);
      target = initial?.serverId;
      product = products.find(p => p.id === initial?.pluginId && available(p));
      page();
      if (initial?.help && product && state.servers.has(target)) nodeHelp(state.servers.get(target));
    } catch {
      if (key !== generation) return;
      products = null;
      panel().innerHTML = `<div class="ps-empty" role="alert">读取商店失败 ${button("retry", "重试", "ps-border")}</div>`;
      panel().querySelector("button").onclick = () => { selection = initial; open(); };
    }
  }

  async function refresh(btn) {
    const key = generation;
    panel().inert = true;
    btn.disabled = true;
    btn.textContent = "刷新中…";
    try {
      const entries = await pluginCatalog(true);
      if (generation !== key) return;
      readProducts(entries);
      page();
      if (pluginListingStatus === "ok") toast("插件目录已刷新");
    } catch {
      if (generation !== key) return;
      btn.innerHTML = icon("refresh-cw")+"刷新目录";
      btn.disabled = false;
      toast("刷新失败，已保留当前目录");
    } finally {
      if (generation === key) {
        panel().inert = false;
        panel().querySelector("[data-ps=refresh]")?.focus({preventScroll:true});
      }
    }
  }

  function page() {
    clearCollector();
    signature = dialogServer = null;
    const node = state.servers.get(target);
    if (product) setWorkspaceTrail("插件商店",displayName(product),toCatalog);
    else setWorkspaceTrail("工作空间","插件商店");
    panel().innerHTML = (product ? detailPage() : catalogPage(node)) +
      `<dialog id="ps-dialog" aria-labelledby="ps-dialog-title"></dialog>`;
    panel().onclick = click;
    const d = $("ps-dialog");
    d.onclose = () => {
      if (d !== $("ps-dialog") || d.open) return;
      dialogServer = null;
      d.classList.remove("ps-choose-dialog");
      d.replaceChildren();
    };
    if (product) {
      if (!target) bindPicker();
    } else {
      const input = $("ps-query");
      input.oninput = () => { query = input.value; renderCards(); };
    }
    sync();
  }

  function catalogPage(node) {
    const notice = pluginListingStatus === "stale" ? "同步暂时失败，正在使用上次验证的目录。"
      : pluginListingStatus === "failed" ? "项目目录暂不可用，正在使用面板内置目录。" : "";
    return `<header class="ps-heading"><h1>插件商店</h1>
        <div class="ps-heading-actions">${!node ? '<div id="ps-destination"></div>' : ""}
          <a class="ps-button ps-contribute" href="${pluginCommunityURL}/blob/main/CONTRIBUTING.md" rel="noopener noreferrer" target="_blank">投稿插件${icon("external-link",14)}</a>
          ${pluginListingStatus ? button("refresh",icon("refresh-cw")+"刷新目录","ps-border") : ""}${guide()}</div></header>
      ${notice ? `<p role="status" class="ps-catalog-notice">${icon("info")}${notice}</p>` : ""}
      ${node ? '<section id="ps-destination" class="ps-target-note" aria-label="目标服务器"></section>' : ""}
      <div class="ps-catalog-tools">
        <div class="ps-categories" role="group" aria-label="插件分类">${Object.entries(categories).map(([key, label]) => {
          const count = products.filter(p => key === "all" || type(p) === key).length;
          if (!count && key !== "all") return "";
          return button("category", label+`<small>${count}</small>`, "",
            `data-category="${key}" aria-pressed="${category === key}"`);
        }).join("")}</div>${search("插件", query)}
      </div>
      <div id="ps-list"></div>`;
  }

  function renderCards() {
    const q = query.trim().toLowerCase();
    const visible = products.filter(p => {
      if (category !== "all" && type(p) !== category) return false;
      if (!q) return true;
      const access = displayVersion(p) === p.version && p.permissions ? pluginAccess(p) : null;
      return [displayName(p),p.name,p.id,categories[type(p)],pluginAuthor(p),p.metadata?.author,
        origin(p)?.label,intro(p),access?.label,access?.ssh ? "SSH 登录失败统计 采集器" : "",
        access?.highCost ? "高消耗" : ""].join(" ").toLowerCase().includes(q);
    });
    const node = state.servers.get(target);
    const servers = node ? [] : [...state.servers.values()].filter(s => s.online);
    const list = $("ps-list");
    const single = products.length === 1 && available(products[0]);
    list.className = single ? "ps-single" : "ps-grid";
    if (!visible.length) {
      list.innerHTML = `<div class="ps-empty">${icon("package-open", 36)}
        ${!products.length ? "暂时没有上架的插件" : "没有匹配的插件" + button("reset", "查看全部", "ps-link")}</div>`;
      return;
    }
    list.innerHTML = visible.map(p => {
      const banner = single ? "" : `<div class="ps-banner" data-category="${esc(type(p))}" data-plugin="${esc(p.id)}">
          ${illustration(p)}<span>${esc(categories[type(p)])}</span>
        </div>`;
      if (!available(p)) {
        return `<article class="ps-card ps-box">${banner}
          <div class="ps-card-body">
            ${title(p)}<p>${esc(intro(p))}</p>
            <div class="ps-meta">${pluginAccess(p).advanced && displayVersion(p) === p.version ? pluginAccessBadges(p) : ""}
              ${minimum(p)}<span>当前面板暂不支持此版本，请升级面板。</span></div>
            <footer><span class="ps-badge" data-pill="neutral">待面板支持</span>
              ${button("unavailable","暂不可安装","ps-border","disabled")}</footer>
          </div>
        </article>`;
      }
      const infos = servers.map(s => pluginInfo(s,p));
      const installed = infos.filter(i => i.entry).length;
      const updates = infos.filter(i => i.entry?.update_available && !i.needsUpgrade && !i.mismatch && !i.badArch).length;
      const meta = `<div class="ps-meta">
        <span class="ps-access">${pluginAccessBadges(p)}${esc(pluginPermissionText(p))}</span>
        <span>${icon("cpu")}${esc(linux(p).map(k => platforms[k]).join(" / ") || "暂无 Linux 包")}</span>
        ${minimum(p)}
      </div>`;
      const details = button("detail", "查看详情"+icon("chevron-right"), single ? "ps-primary" : "ps-link",
        `data-id="${esc(p.id)}" aria-label="查看 ${esc(displayName(p))} 详情"`);
      const count = node ? statusBadge(node,pluginInfo(node,p),pluginChange(node.id,p.id)) :
        updates ? `<span class="ps-badge" data-pill="info">${icon("arrow-up",14)}${updates} 台可更新</span>`
        : `<span class="ps-count">${icon("server")} 在线节点已安装 <strong>${installed}</strong> / ${servers.length}</span>`;
      if (single) {
        return `<article class="ps-box ps-card">
          <div class="ps-hero">
            ${illustration(p)}
            <div class="ps-copy">${title(p)}<p>${esc(intro(p))}</p>${meta}
              <div class="ps-cta">${details}${count}</div>
            </div>
          </div>
          <div class="ps-facts">
            <span>${icon("puzzle",20)}<span>插件分类<b>${esc(categories[type(p)])}</b></span></span>
            <span>${icon("hard-drive",20)}<span>内存预算<b>${esc(p.limits.memory_mib)} MiB</b></span></span>
            <span>${icon("clock-3",20)}<span>最短运行间隔<b>${esc(p.limits.min_interval_sec)} 秒</b></span></span>
            <span>${icon("shield-check",20)}<span>发布校验<b>${signed(p) ? "签名 + SHA-256" : "SHA-256"}</b></span></span>
          </div>
        </article>`;
      }
      return `<article class="ps-card ps-box">
        ${banner}
        <div class="ps-card-body">
          ${title(p)}
          <p>${esc(intro(p))}</p>
          ${meta}
          <footer>${count}${details}</footer>
        </div>
      </article>`;
    }).join("");
  }

  function title(p) {
    const source = origin(p);
    return `<div class="ps-title"><h2>${esc(displayName(p))}</h2>
      ${source ? `<span class="ps-badge ps-origin" data-pill="${source.tone}" title="已验证发布签名">${icon("shield-check",14)}${source.label}</span>` : ""}
      <span class="ps-version">v${esc(displayVersion(p))}</span>
      ${listing(p)?.featured === true ? '<span class="ps-featured">推荐</span>' : ""}</div>`;
  }

  function detailPage() {
    return `<header class="ps-heading">
      ${button("back",icon("arrow-left",18)+"返回商店","ps-back")}${pluginInfo(null,product).unsupported ? "" : guide()}
      </header>
      <section class="ps-hero" data-category="${esc(type(product))}">
        ${illustration(product)}
        <div class="ps-copy">
          ${title(product)}
          <p>${esc(intro(product))}</p>
          <div class="ps-meta">
            <span class="ps-access">${pluginAccessBadges(product)}</span>
            <span>${icon("shield-check")}${signed(product) ? "发布签名" : "SHA-256"}</span>
            <span>${icon("cpu")}${esc(linux(product).map(k => platforms[k]).join(" / ") || "暂无 Linux 包")}</span>
            ${minimum(product)}
            ${button("about","插件详情"+icon("chevron-right",14),"ps-link")}
          </div>
        </div>
      </section>
      <section class="ps-box ps-inventory" id="ps-destination" aria-label="安装服务器">
        ${target ? "" : `<div class="ps-toolbar"><h2>选择服务器</h2><span id="ps-count"></span></div>${picker()}`}
      </section>
      <div class="ps-note">${icon("info",15)}<span id="ps-hint"></span></div>`;
  }

  let pageIndex = 0;
  const serverName = n => {
    const flag = countryFlag(n.net?.country);
    const arch = n.hello?.arch === "aarch64" ? "ARM64" : n.hello?.arch;
    const context = [n.group || n.net?.as_org, arch, n.hello?.agent_version && "Agent v"+n.hello.agent_version]
      .filter(Boolean).join(" · ");
    return `<div class="ps-name">
      ${flag ? `<span aria-hidden="true">${esc(flag)}</span>` : icon("server",20)}
      <div><b title="${esc(n.name)}">${esc(n.name)}</b>
        <small><span title="${esc(context)}">${esc(context)}</span><code>ID ${esc(n.id)}</code></small>
      </div></div>`;
  };
  const onlineLabel = n => `<span class="ps-online ${n.online ? "" : "ps-down"}"><i></i>${n.online ? "在线" : "离线"}</span>`;
  const chooseButton = selected => button("choose", icon(selected ? "chevrons-up-down" : "server",17) +
    (selected ? "切换服务器" : "选择服务器"), selected ? "ps-border" : "ps-primary", 'aria-haspopup="dialog"');
  const clearButton = () => button("clear-target", icon("x",17), "ps-clear", 'aria-label="取消选择服务器" title="取消选择服务器"');

  function picker() {
    const filters = product ? statuses : {all:"全部状态",online:"在线",down:"离线"};
    return `<div class="ps-picker" id="ps-picker">
      <div class="ps-tools">
        <label class="ps-search">${icon("search")}
          <input type="search" id="ps-node-query" aria-label="搜索服务器" placeholder="搜索名称、主机名或 ID"></label>
        <select id="ps-group" aria-label="筛选服务器分组"></select>
        <select id="ps-filter" aria-label="筛选服务器状态">${Object.entries(filters).map(([k,v]) =>
          `<option value="${k}">${v}</option>`).join("")}</select>
        ${button("sync", icon("refresh-cw"),"ps-border",'aria-label="刷新节点清单" title="刷新节点清单"')}
      </div>
      <div id="ps-rows"></div>
      <footer class="ps-pager">
        <span id="ps-range" role="status" aria-atomic="true"></span>
        <div id="ps-pages">${button("prev",icon("chevron-left"),"ps-border",'aria-label="上一页"')}
          <span id="ps-page"></span>${button("next",icon("chevron-right"),"ps-border",'aria-label="下一页"')}</div>
      </footer>
    </div>`;
  }

  function bindPicker() {
    pageIndex = 0;
    const resetPage = () => { pageIndex = 0; renderRows(); };
    $("ps-node-query").oninput = resetPage;
    $("ps-group").onchange = $("ps-filter").onchange = resetPage;
  }

  function chooseServer() {
    const d = $("ps-dialog");
    d.classList.add("ps-choose-dialog");
    dialog("选择服务器", picker());
    bindPicker();
    if (target) pageIndex = Math.floor([...state.servers.keys()].indexOf(target) / pluginServersPerPage);
    renderRows();
    $("ps-node-query").focus();
    d.querySelector(".ps-target")?.scrollIntoView({block:"nearest"});
  }

  function serverRow(n) {
    const info = product && pluginInfo(n,product);
    const selected = target === n.id;
    const attrs = `aria-pressed="${selected}" aria-label="选择 ${esc(n.name)} · ${esc(n.id)}"`;
    return `<div class="ps-server ${selected ? "ps-target" : ""}" data-install-node="${esc(n.id)}">
      ${serverName(n)}
      <div class="ps-status">${onlineLabel(n)}
        ${info ? statusBadge(n,info,pluginChange(n.id,product.id)) : ""}
      </div>
      ${button("select-node",selected ? icon("check")+"已选" : "选择"+icon("chevron-right",15),selected ? "ps-soft" : "ps-link",attrs)}
    </div>`;
  }

  function renderRows() {
    const servers = [...state.servers.values()];
    const groups = [...new Set(servers.map(n => n.group || ""))].sort((a,b) => a.localeCompare(b,"zh-CN"));
    const group = $("ps-group");
    const selected = group.value;
    const options = `<option value="">全部分组</option>` + groups.map(g =>
      `<option value="g:${esc(g)}">${esc(g || "未分组")}</option>`).join("");
    if (replaceIfChanged(group,options)) {
      group.value = groups.some(g => "g:"+g === selected) ? selected : "";
    }
    group.hidden = !groups.some(Boolean);
    const {rows,total,first,pages,index} = pluginServerPage(servers,product,{
      query:$("ps-node-query").value, group:group.value, filter:$("ps-filter").value, page:pageIndex
    });
    pageIndex = index;
    const list = $("ps-rows");
    const active = list.contains(document.activeElement) && document.activeElement.closest("[data-install-node]")?.dataset.installNode;
    const content = rows.length ? rows.map(serverRow).join("")
      : `<div class="ps-empty">${icon("server",30)}${servers.length ?
          "没有匹配的服务器" + button("reset-nodes","清空筛选","ps-link") :
          "还没有服务器" + button("add",icon("plus")+"添加服务器","ps-primary")}</div>`;
    if (replaceIfChanged(list,content) && active) {
      const row = [...list.children].find(r => r.dataset.installNode === active);
      (row?.querySelector("button") || $("ps-node-query")).focus({preventScroll:true});
    }
    const label = pages > 1 ? `${first+1}–${first+rows.length} / ${total} 台` : `共 ${total} 台服务器`;
    if ($("ps-range").textContent !== label) $("ps-range").textContent = label;
    $("ps-pages").hidden = pages === 1;
    $("ps-page").textContent = `${pageIndex+1} / ${pages}`;
    $("ps-pages").querySelector("[data-ps=prev]").disabled = pageIndex === 0;
    $("ps-pages").querySelector("[data-ps=next]").disabled = pageIndex === pages-1;
  }

  function installHint(node, info, task) {
    if (info.unsupported) return "当前版本暂未适配此插件。";
    if (!node) return "选择一台服务器，核对名称和 ID 后再确认安装。";
    if (!node.online) return "服务器已离线。请等待重新连接，或切换到其他服务器。";
    if (task?.pending) return "正在等待该服务器确认操作结果。";
    if (info.waiting) return "正在等待 Agent 上报插件清单。";
    if (info.oldOrigin) return pluginOriginHint;
    if (info.needsUpgrade && benchmarkPlugin(product)) return benchmarkUpgradeHint(product);
    if (info.action === "install") return "仅安装到这台服务器。安装后默认停用，可在服务器页面启动。";
    if (info.action === "update") return "仅更新这台服务器上的插件，保留当前启停状态。";
    if (canOpenRunner(info)) return "进入插件页可查看这台服务器的检测设置和报告。";
    return "请查看这台服务器的 Agent 版本、架构和插件授权。";
  }

  function renderDestination(n) {
    const box = $("ps-destination");
    const switcher = `<div class="ps-switch">${chooseButton(true)}${clearButton()}</div>`;
    if (!product) {
      const html = n ? `${serverName(n)}${onlineLabel(n)}${switcher}` : chooseButton(false);
      replaceIfChanged(box,html);
      return;
    }
    const info = pluginInfo(n,product);
    const task = n && pluginChange(n.id,product.id);
    $("ps-hint").textContent = installHint(n,info,task);
    if (!n) {
      const servers = [...state.servers.values()].filter(s => s.online);
      const count = servers.filter(s => pluginInfo(s,product).entry).length;
      $("ps-count").textContent = `在线节点已安装 ${count} / ${servers.length}`;
      return;
    }
    const detail = [info.entry?.version && "已装 v"+info.entry.version,
      info.time && "清单上报 "+fmtDateTime(info.time)].filter(Boolean).join(" · ");
    const content = `<div class="ps-toolbar"><h2>目标服务器</h2>${switcher}</div>
      <div class="ps-selected" data-install-node="${esc(n.id)}">
        ${serverName(n)}${onlineLabel(n)}
        <div class="ps-state">${statusBadge(n,info,task)}<small>${esc(detail)}</small></div>
        <div class="ps-action">${nodeAction(n,info,task)}</div>
        ${task?.error && task.action === info.action ? `<div class="ps-error" role="alert">${icon("circle-alert")}${esc(task.error)}</div>` : ""}
        ${pluginAccess(product).ssh ? collectorRow(n,info,task) : ""}
      </div>`;
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.ps : null;
    if (replaceIfChanged(box,content) && focused) {
      (box.querySelector(`[data-ps="${focused}"]`) || box.querySelector("[data-ps=choose]")).focus({preventScroll:true});
    }
  }

  const snapshot = s => [s.id,s.name,s.group,s.online,s.plugins_pending,s.net?.country,s.net?.as_org,s.net?.ip,s.hello,
      product && pluginChange(s.id, product.id)];

  function collectorRow(n,info,task) {
    const {label,tone,hint,action} = sshCollectorState(n,info);
    const progress = collectorTask && (collectorTask.id ? "正在" + sshActions[collectorTask.action].verb + "…" : "等待验证…");
    const remove = action === "ssh_summary_remove";
    const control = progress ? button("wait",progress,"ps-muted","disabled") :
      !action ? "" : button(remove ? "ssh-remove" : "ssh-install",icon(remove ? "trash-2" : "download",15) +
        (remove ? "卸载采集器" : "安装采集器"),remove ? "ps-border" : "ps-soft",
        'aria-haspopup="dialog"' + (task?.pending ? " disabled" : ""));
    return `<section id="ps-ssh" aria-labelledby="ps-ssh-title">
      <div><div class="ps-ssh-title"><strong id="ps-ssh-title">SSH 登录失败统计</strong>
        <span class="ps-badge" data-pill="${tone || "neutral"}">${label}</span></div>
        <p>${hint}</p>${collectorError ? `<div class="ps-error" role="alert">${icon("circle-alert")}${esc(collectorError)}</div>` : ""}</div>
      ${control ? `<div class="ps-action" role="status">${control}</div>` : ""}
    </section>`;
  }

  function manageCollector(n,action) {
    if (!n || n.id !== target || collectorTask || !product || !pluginAccess(product).ssh ||
        pluginChange(n.id,product.id)?.pending || sshCollectorState(n,pluginInfo(n,product)).action !== action) return;
    const binding = JSON.stringify(snapshot(n));
    const allowed = () => state.servers.has(n.id) && binding === JSON.stringify(snapshot(state.servers.get(n.id)));
    function redraw() { signature = null; sync(); }
    collectorError = null;
    const task = collectorTask = sshActionTask({nodeId:n.id,plugin:product,action,allowed,progress:redraw,finish(message,run) {
      if (collectorTask !== task) return;
      collectorTask = null;
      collectorError = message;
      if (run) toast(n.name + " · SSH 采集器已" + sshActions[action].verb);
      // A missed inventory push must not leave an obsolete install button.
      if (task.submitted && allowed()) refreshServers();
      redraw();
    }});
    task.start();
    redraw();
  }

  function sync() {
    if (!products) return;
    const node = state.servers.get(target);
    const servers = node && !$("ps-picker") ? [node] : [...state.servers.values()];
    const next = JSON.stringify(servers.map(snapshot));
    if (signature === next) return;
    if (collectorTask && !collectorTask.submitted && !collectorTask.allowed()) {
      clearCollector();
      toast("节点状态已变化，请重新核对后操作");
    }
    signature = next;
    if (target && !node) {
      target = null;
      page();
      toast("所选服务器已移除，请重新选择");
      return;
    }
    if (dialogServer && $("ps-dialog").open) {
      const s = state.servers.get(dialogServer.id);
      if (!s || JSON.stringify(snapshot(s)) !== dialogServer.snapshot) $("ps-dialog").close();
    }
    renderDestination(node);
    if ($("ps-picker")) renderRows();
    if (!product) renderCards();
  }

  function statusBadge(n, info, task) {
    const badge = (text, tone = "neutral", glyph) => `<span class="ps-badge" data-pill="${tone}">${glyph ? icon(glyph,14) : ""}${esc(text)}</span>`;
    if (info.unsupported) return badge("暂未适配");
    if (!n.online) return badge(info.entry ? "上次已安装" : info.reported ? "上次未安装" : "暂无上报");
    if (task?.pending) return badge("正在"+mediaVerbs[task.action],"info");
    const tone = pluginStateTone(info);
    const glyph = info.ready ? "circle-check" : tone === "info" ? "arrow-up" : info.current ? "circle-pause" : "";
    return badge(info.label.replace("已安装 · ",""),tone,glyph);
  }

  function canOpenRunner(info) {
    return info.current && (info.ready || info.managed || product.id === "nodepulse-media");
  }

  function nodeAction(n, info, task) {
    if (info.unsupported) return "—";
    if (collectorTask) return button("wait","请稍候","ps-muted","disabled");
    if (!n.online) return button("help","查看详情","ps-muted");
    if (task?.pending) return button("wait","请稍候","ps-muted","disabled");
    if (info.waiting) return button("sync",icon("refresh-cw",14)+"刷新","ps-link");
    if (info.action) {
      const retry = task?.error && task.action === info.action;
      return info.action === "update"
        ? button("update", icon("arrow-up",15)+(retry ? "重试更新" : "确认更新"), "ps-soft")
        : button("install", icon("download",15)+(retry ? "重试安装" : "确认安装"), "ps-primary");
    }
    if (info.oldOrigin) return button("help","查看升级命令"+icon("chevron-right",14),"ps-link");
    if (info.needsUpgrade) return button("help","升级授权"+icon("chevron-right",14),"ps-link");
    if (canOpenRunner(info))
      return button("server", "进入插件页"+icon("arrow-up-right",15), "ps-link");
    if (info.current && !info.managed) return button("help","升级授权"+icon("chevron-right",14),"ps-link");
    const unsupportedArch = n.hello?.arch && !linux(product).includes("linux-"+n.hello.arch);
    return button("help", (unsupportedArch || info.authorized || info.entry && !info.entry.update_available ?
      "查看详情" : "升级授权")+icon("chevron-right",14),"ps-link");
  }

  function toCatalog() {
    const id = product?.id;
    product = null;
    page();
    const back = [...panel().querySelectorAll("[data-ps=detail]")].find(b => b.dataset.id === id);
    (back || $("ps-query")).focus();
  }

  async function click(event) {
    const btn = event.target.closest("[data-ps]");
    if (!btn || btn.disabled) return;
    const action = btn.dataset.ps;
    const node = state.servers.get(btn.closest("[data-install-node]")?.dataset.installNode);
    switch (action) {
      case "refresh": await refresh(btn); break;
      case "category":
        category = btn.dataset.category;
        panel().querySelectorAll("[data-category][data-ps]").forEach(b => b.setAttribute("aria-pressed",b === btn));
        renderCards();
        break;
      case "choose": chooseServer(); break;
      case "select-node":
        if (!node) return;
        target = node.id;
        $("ps-dialog").close();
        page();
        panel().querySelector("[data-ps=choose]")?.focus({preventScroll:true});
        $("ps-destination").scrollIntoView({block:"nearest"});
        break;
      case "clear-target":
        target = null;
        page();
        ($("ps-node-query") || panel().querySelector("[data-ps=choose]")).focus({preventScroll:true});
        break;
      case "next":
      case "prev":
        pageIndex += action === "next" ? 1 : -1;
        renderRows();
        $("ps-rows").querySelector("button")?.focus();
        break;
      case "reset-nodes":
        $("ps-node-query").value = $("ps-group").value = "";
        $("ps-filter").value = "all";
        pageIndex = 0;
        renderRows();
        $("ps-node-query").focus();
        break;
      case "reset": category = "all"; query = ""; page(); break;
      case "back": toCatalog(); break;
      case "detail":
        product = products.find(p => p.id === btn.dataset.id && available(p));
        if (!product) return;
        page();
        panel().querySelector("[data-ps=back]").focus({preventScroll:true});
        window.scrollTo(0,0);
        break;
      case "install":
      case "update": {
        const info = pluginInfo(node,product);
        if (node && node.id === target && !info.unsupported && info.action === action) changePlugin(node.id,product.id,action);
        break;
      }
      case "server": if (node) openPluginRunner(node.id,product.id); break;
      case "ssh-install": manageCollector(node,"ssh_summary_install"); break;
      case "ssh-remove": manageCollector(node,"ssh_summary_remove"); break;
      case "add": $("ps-dialog").close(); openAddModal(); break;
      case "sync": {
        const reload = panel().querySelectorAll("[data-ps=sync]");
        reload.forEach(b => b.disabled = true);
        try { await refreshServers(); }
        finally { reload.forEach(b => b.disabled = false); }
        break;
      }
      case "guide": howTo(); break;
      case "about": about(); break;
      case "help": if (node) nodeHelp(node); break;
      case "close": $("ps-dialog").close(); break;
      case "upgrade": copyPluginCommand($("ps-upgrade").textContent); break;
      case "manual": copyPluginCommand($("ps-manual").textContent); break;
    }
  }

  function dialog(title, html, node) {
    dialogServer = node ? {id:node.id, snapshot:JSON.stringify(snapshot(node))} : null;
    const d = $("ps-dialog");
    d.innerHTML = `<header><h2 id="ps-dialog-title">${esc(title)}</h2>${button("close",icon("x",20),"",'aria-label="关闭"')}</header>
      <div class="ps-dialog-body">${html}</div>`;
    d.showModal();
  }

  function upgradeInstructions() {
    const command = state.agentRelease?.authorize;
    if (!command) return "<p>正在等待已核验的 Agent 发布信息，请刷新面板后重试。</p>";
    const version = product && pluginMinimum(product);
    if (product && benchmarkPlugin(product) && !pluginAgentAtLeast(state.agentRelease?.version,version))
      return "<p>"+benchmarkUpgradeHint(product)+" 当前面板提供的 Agent 安装版本过低。</p>";
    const required = version ? `此插件需要 Agent v${esc(version)} 或更高版本${product.metadata ? "，并支持通用插件" : ""}。`
      : "Media 至少需要 Agent v0.3.0。通用插件请核对商店详情中的最低版本及节点能力。";
    return `<p>${required} 一键安装要求 Agent 以 root 身份连接 WSS 面板并获得本机授权。</p>
      <p>通过 GitHub Releases 下载并校验安装脚本和 Agent。适用于通过脚本安装的节点。先结束终端会话和检测任务，再到目标 VPS 执行。连接配置会保留，Agent 将重启。</p>
      <pre id="ps-upgrade">${esc(command)}</pre>${button("upgrade","复制升级授权命令","ps-primary")}`;
  }

  function howTo() {
    dialog("安装与运行指南", `<ol>
      <li><b>选择插件</b><p>打开插件详情，核对权限、架构和资源预算。高消耗任务运行前需确认用量。</p></li>
      <li><b>在目标节点安装</b><p>选择服务器，核对名称和 ID 后点击「确认安装」。若节点未授权，请先打开「升级授权」查看说明。</p></li>
      <li><b>到服务器页面启动</b><p>新安装的插件默认停用。点击服务器卡片上的插件图标，选择「启动」，再按需运行。</p></li>
    </ol>${location.protocol === "https:" ? `<details><summary>升级 Agent 并授权一键安装和更新</summary>${upgradeInstructions()}</details>` : ""}`);
  }

  function about() {
    const p = product;
    const proof = origin(p)?.proof;
    const link = (href,name) => `<a href="${esc(href)}" rel="noopener noreferrer" target="_blank">${esc(name)} ↗</a>`;
    const author = proof ? `<dt>社区作者</dt><dd><span class="ps-author-avatar" aria-hidden="true">${esc(proof.author[0].toUpperCase())}</span>${link("https://github.com/"+proof.author,pluginAuthor(p))}</dd>
      <dt>审核记录</dt><dd>${link(pluginCommunityURL+"/pull/"+proof.number,"PR #"+proof.number)} · ${esc(proof.reviewed_at.slice(0,10))} UTC</dd>
      <dt>审核源码</dt><dd>${link(pluginCommunityURL+"/tree/"+proof.sha+"/plugins/"+p.id.slice(10),proof.sha.slice(0,10))}</dd>
      <dt>更新记录</dt><dd>${link(pluginCommunityURL+"/commits/main/plugins/"+p.id.slice(10),"查看提交历史")}</dd>` : "";
    const row = (k,v) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`;
    dialog(displayName(p)+" · v"+p.version,`<p>${esc(p.metadata?.description || p.name)}</p><dl>
      ${displayName(p) !== pluginName(p) ? row("原始名称",pluginName(p)) : ""}
      ${p.metadata ? (author || row("作者",pluginAuthor(p))) + row("接入标准","v"+p.standard_version) : ""}
      ${pluginMinimum(p) ? row("最低 Agent 版本","v"+pluginMinimum(p)) : ""}
      ${signed(p) && pluginReleaseTag(p) ? `<dt>发布来源</dt><dd><a href="${githubReleases}/tag/${pluginReleaseTag(p)}" target="_blank" rel="noopener noreferrer">GitHub Releases ↗</a></dd>` : ""}
      ${row("权限等级",pluginAccess(p).label)}
      ${row("基础权限",pluginPermissionText(p))}
      ${pluginAccess(p).ssh ? row("可选高级权限","SSH 登录失败统计可在商店按节点安装官方采集器。安装、卸载和每次统计都需通过动态码或 Telegram 单独授权。") : ""}
      ${benchmarkPlugin(p) ? row("资源提示","每次运行前单独确认。单线程测评可能占满一个 CPU 核心，磁盘项最多写入并读回 256 MiB 临时文件。安装不会自动运行。"+
          (p.version === "0.2.0" ? "网络测速默认关闭，可单独测或与硬件一起测。开启后，speed.cloudflare.com 可见节点出口 IP，上下行有效载荷合计上限可设为 10–500 MiB，协议开销另计。" : ""))
        : pluginAccess(p).highCost ? row("资源提示","高消耗，运行前需确认预算") : ""}
      ${linux(p).map(k => row("Linux "+platforms[k],fmtBytes(p.artifacts[k].bytes))).join("")}
      ${row("校验方式",p.standard_version === "1.1" ? "描述和程序双签名 · SHA-256" : signed(p) ? "Ed25519 + SHA-256" : "SHA-256")}
      ${row("内存预算",p.limits.memory_mib+" MiB")}
      ${row("超时上限",p.limits.timeout_sec+" 秒")}
      ${row("最短间隔",p.limits.min_interval_sec+" 秒")}
      ${row("缓存上限",p.cache_ttl_sec ? p.cache_ttl_sec+" 秒" : "不缓存")}
      ${row("插件 ID",p.id)}
      ${p.descriptor_sha256 ? row("描述 SHA-256",p.descriptor_sha256) : ""}
    </dl>`);
  }

  function nodeHelp(n) {
    if (!product || !available(product)) return;
    const info = pluginInfo(n,product);
    const arch = n.hello?.arch;
    if (info.unsupported) return;
    const artifact = product.artifacts["linux-"+arch];
    const infoOnly = text => dialog(n.name,`<p>${text}</p>`,n);
    if (!n.online) {
      infoOnly(`节点离线，重新连接并上报清单后才能确认安装状态。<br>上次上报 · ${esc(fmtDateTime(info.time))}`);
    } else if (info.mismatch) {
      infoOnly("节点上报的描述摘要缺失或与商店中的同版本描述不一致。请核对节点上的签名和文件，面板已暂停此插件的管理和运行。");
    } else if (arch && !linux(product).includes("linux-"+arch)) {
      infoOnly("此插件暂不支持该节点的架构。");
    } else if (info.needsUpgrade && benchmarkPlugin(product) &&
               !pluginAgentAtLeast(state.agentRelease?.version,pluginMinimum(product))) {
      infoOnly(benchmarkUpgradeHint(product)+" 当前面板提供的 Agent 安装版本过低。");
    } else if (info.oldOrigin) {
      const release = state.agentRelease;
      const command = pluginAgentAtLeast(release?.version,"0.8.1") && release.upgrade;
      if (location.protocol !== "https:") return infoOnly(pluginOriginHint+" 请通过 HTTPS 打开面板获取升级命令。");
      if (!command) return infoOnly(pluginOriginHint+" 请刷新面板获取新版 Agent 的发布信息。");
      dialog(n.name+" · 升级 Agent",`<p>${pluginOriginHint}</p>
        <p>适用于通过安装脚本部署的节点。请先结束检测和面板终端会话，再通过 SSH 在目标 VPS 执行。命令会校验安装脚本，保留连接配置和现有授权，重启 Agent。</p>
        <pre id="ps-upgrade">${esc(command)}</pre>${button("upgrade","复制升级命令","ps-primary")}
        <p>等待节点重新上线，确认 Agent 版本已更新，再回到商店${info.entry ? "更新" : "安装"}插件。</p>`,n);
    } else if (info.entry && !info.needsUpgrade && !info.current && !info.entry.update_available) {
      infoOnly("此节点的插件版本不兼容，请核对本地文件与版本。面板不会覆盖未知文件或安装较低版本。");
    } else if (info.authorized && !info.needsUpgrade) {
      infoOnly("此版本缺少可用于一键安装的签名发布包。");
    } else if (location.protocol !== "https:") {
      infoOnly((pluginMinimum(product) ? `此插件需要 Agent v${esc(pluginMinimum(product))} 或更高版本。` : "") +
        "请通过 HTTPS 打开面板，获取升级和授权命令。");
    } else {
      dialog(n.name+" · 升级并授权",upgradeInstructions(),n);
      // The original local fallback is specific to the Media release layout.
      if (product.id === "nodepulse-media" && info.reported && !info.needsUpgrade && !info.entry && artifact &&
          ["x86_64","aarch64"].includes(arch) && /^[0-9a-f]{64}$/.test(artifact.sha256)) manualInstall(n,artifact);
    }
  }

  // A legacy node can still be provisioned locally. Link a checked staging
  // file without replacing an existing target, including a dangling symlink.
  function manualInstall(node, artifact) {
    const dir = "/usr/local/libexec/nodepulse";
    const arch = node.hello.arch;
    const tag = pluginReleaseTag(product);
    if (product.id !== "nodepulse-media" || !tag) return;
    const url = githubReleases + "/download/" + tag + "/nodepulse-media-linux-" + arch;
    const managed = node.hello.capabilities.includes("plugin_manage_v1");
    const install = allow => `(
  set -eu
  tmp=$(mktemp)
  stage=''
  trap 'rm -f "$tmp"; if [ -n "$stage" ]; then sudo rm -f -- "$stage"; fi' EXIT
  curl -q -fsSL --proto '=https' --proto-redir '=https' --max-redirs 1 --max-time 90 '${url}' -o "$tmp"
  printf '%s  %s\\n' '${artifact.sha256}' "$tmp" | sha256sum -c -
  sudo install -d -m 0755 ${dir}
  stage=$(sudo mktemp ${dir}/.media.XXXXXXXX)
  sudo install -o root -g root -m 0644 "$tmp" "$stage"
  sudo ln -T "$stage" ${dir}/nodepulse-media${allow ? "\n  " + grantManagement : ""}
)`;
    $("ps-dialog").querySelector(".ps-dialog-body").insertAdjacentHTML("beforeend", `<details>
      <summary>手动安装 Media</summary>
      <p>在目标服务器执行。仅校验 SHA-256，已有文件不会被覆盖。安装后默认停用。</p>
      ${managed ? "" : `<label><input type="checkbox" id="ps-authorize">
        允许面板在此节点启动、停用和卸载 Media（需 Agent 0.2.1 及以上）</label>`}
      <pre id="ps-manual">${esc(install(false))}</pre>
      <a href="${esc(url)}" download>下载 Linux ${esc(arch)} · ${fmtBytes(artifact.bytes)}</a>
      ${button("manual","复制安装命令","ps-border")}
    </details>`);
    if (!managed) $("ps-authorize").onchange = e => {
      $("ps-manual").textContent = install(e.target.checked);
    };
  }

  function illustration(p) {
    const symbol = listing(p)?.icon;
    if (symbol !== "media" && (p.id !== "nodepulse-media" || genericIcons.has(symbol))) {
      return `<div class="ps-orbit" aria-hidden="true"><i></i>${pluginLogo(p,72,symbol)}</div>`;
    }
    return `<div class="ps-art" aria-hidden="true">
    <svg viewBox="0 0 520 210" xmlns="http://www.w3.org/2000/svg">
    <defs>
     <linearGradient id="ps-edg" x1="0" y1="0" x2="1" y2="0"><stop stop-color="#6155d8"/><stop offset=".18" stop-color="#9982ff"/><stop offset=".5" stop-color="#9084ff"/><stop offset=".55" stop-color="#6552ed"/><stop offset=".93" stop-color="#4840e4"/><stop offset="1" stop-color="#857cff"/></linearGradient>
     <linearGradient id="ps-glass" x1=".3" y1="0" x2=".9" y2="1"><stop stop-color="#e1e6ff"/><stop offset=".53" stop-color="#c3bfff"/><stop offset=".8" stop-color="#f7f5ff"/><stop offset="1" stop-color="#b7b8fd"/></linearGradient>
     <linearGradient id="ps-face" x1="0" y1="0" x2=".88" y2=".7"><stop stop-color="#b9b3ff"/><stop offset=".4" stop-color="#8e83ff"/><stop offset=".84" stop-color="#6457f1"/><stop offset="1" stop-color="#5249e0"/></linearGradient>
     <linearGradient id="ps-spec" x1="0" y1="0" x2=".82" y2="1"><stop stop-color="white"/><stop offset=".5" stop-color="#ceceff"/><stop offset=".8" stop-color="#8472ef"/><stop offset="1" stop-color="white"/></linearGradient>
     <linearGradient id="ps-w" x1="0" y1=".4" x2="1" y2="1"><stop stop-color="#fff"/><stop offset="1" stop-color="#e7eaff"/></linearGradient>
     <filter id="ps-blur1" x="-60%" y="-80%" width="220%" height="300%"><feGaussianBlur stdDeviation="12"/></filter>
     <filter id="ps-blur2" x="-60%" y="-80%" width="220%" height="300%"><feGaussianBlur stdDeviation="4"/></filter>
     <path id="ps-plate" d="M-89 -10 L-21 -47 Q0 -58 21 -47 L89 -10 Q110 1 89 12 L21 49 Q0 60 -21 49 L-89 12 Q-110 1 -89 -10Z"/>
     <path id="ps-thick" d="M-99 0V11 Q-99 17 -89 22L-21 59Q0 70 21 59L89 22Q99 17 99 11V0Z"/>
     <g id="ps-floor"><use href="#ps-thick" fill="url(#ps-edg)" opacity=".5" stroke="#fbfaff"/><use href="#ps-plate" fill="url(#ps-glass)" stroke="white" stroke-width="1.5"/><use href="#ps-plate" transform="scale(.89)" fill="none" stroke="#fff" opacity=".7"/></g>
    </defs>
    <g transform="translate(277 101) rotate(-14)" fill="none" stroke="#8787f3" stroke-width=".9">
     <ellipse rx="248" ry="79" opacity=".36" stroke-dasharray="3 5"/>
     <ellipse rx="194" ry="63" opacity=".55" stroke="#fff" stroke-width="1.4"/>
     <ellipse rx="309" ry="102" opacity=".24"/>
     <g fill="#8779fd" stroke="#f2f1ff" stroke-width="1.7"><circle cx="-217" cy="-38" r="4"/><circle cx="-65" cy="76" r="4.5"/><circle cx="183" cy="55" r="4"/><circle cx="9" cy="-79" r="3.5"/></g>
    </g>
    <g transform="translate(278 121)"><use href="#ps-plate" fill="#6757d8" opacity=".39" filter="url(#ps-blur1)" y="18"/>
    <use href="#ps-floor" y="3"/><use href="#ps-plate" fill="#6c57ff" y="-5" opacity=".42" filter="url(#ps-blur2)"/>
    <use href="#ps-floor" y="-17"/><use href="#ps-plate" fill="#5140df" y="-24" opacity=".6" filter="url(#ps-blur2)"/>
    <g transform="translate(0 -43)">
    <use href="#ps-thick" fill="url(#ps-edg)" stroke="#655cff" stroke-width=".6"/>
    <use href="#ps-plate" fill="url(#ps-face)" stroke="url(#ps-spec)" stroke-width="1.8"/>
    <use href="#ps-plate" fill="none" stroke="#f6f4ff" stroke-width="1.2" opacity=".42" transform="scale(.93)"/>
    <g transform="matrix(.92 .12 -.23 .75 2 -3)">
    <path d="M-18 -23Q-18 -31 -9 -27L35 -5Q44 0 35 5L-9 27Q-18 31 -18 23Z" fill="#2411b9" opacity=".58" transform="translate(6 11)" filter="url(#ps-blur2)"/>
    <path d="M-18 -23Q-18 -31 -9 -27L35 -5Q44 0 35 5L-9 27Q-18 31 -18 23Z" transform="translate(3 6)" fill="#c0c3ff"/>
    <path d="M-18 -23Q-18 -31 -9 -27L35 -5Q44 0 35 5L-9 27Q-18 31 -18 23Z" fill="url(#ps-w)" stroke="#fff" stroke-width="2"/>
    </g></g></g>
    <path d="M198 14v16m-8-8h16M355 169v12m-6-6h12M75 86v12m-6-6h12M476 90v14m-7-7h14" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/>
    </svg>
    ${["netflix","youtube_premium","spotify","chatgpt"].map(k =>
      `<span class="ps-float">${pluginServiceLogo(k)}</span>`).join("")}
    </div>`;
  }

  return {open, close, sync, select(serverId, pluginId, help) { selection = {serverId, pluginId, help}; }};
})();
