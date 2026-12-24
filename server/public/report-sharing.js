"use strict";

// The runner pins the exact successful run shown when the user opened this
// dialog. A new poll may replace the runner's result while this dialog is open.
// The share-card entry point is management-only, across all plugins on a node.
const reportSharing = (() => {
  let current;
  const errors = {
    share_limit:"分享链接已达上限，请先撤销不再使用的链接。",
    run_not_found:"这份报告已过期，请重新检测。",
    output_limit:"报告过大，请减少检测项后重新检测。",
    unsupported_version:"插件版本已变更，请刷新页面并重新检测。",
    invalid_report:"这份报告无法分享，请重新检测。",
    review_required:"报告字段已变更，请刷新页面后重新核对。",
    server_not_found:"找不到这台服务器。",
    share_not_found:"链接已失效。",
  };
  const icon = name => pluginIcon(name,16);
  const action = (key, name, text) => `<button type="button" data-action="${key}">${icon(name)}${text}</button>`;
  const query = plugin => "?plugin=" + encodeURIComponent(plugin);
  const link = token => location.origin + "/share#" + encodeURIComponent(token);
  const copyLabel = (button, copied) => {
    button.innerHTML = copied ? icon("check") + "已复制" : icon("copy") + "复制链接";
  };

  function options(plugin, policy) {
    const fields = plugin.report?.fields || {};
    const labels = keys => keys.map(key => fields[key].label).join("、");
    const text = policy.text_fields;
    const textNotice = plugin.id === "featherprobe-ipquality"
      ? "公网 IP 默认隐藏。勾选后，持有链接的人可以看到该地址。"
      : "默认隐藏。勾选前请确认内容可以对外展示。";
    const scope = policy.system_only
      ? "仅分享本次系统指标和诊断建议。进程排行、进程名和 PID 不会公开。"
      : "持链接者可查看本次报告。";
    return `<p class="rs-notice">${icon("shield-check")}<span>${scope}分享页不附带服务器信息或运行参数，也不会随下次检测更新。</span></p>
      <fieldset class="rs-duration"><legend>链接有效期</legend>
        ${[[1,"1 小时"],[24,"24 小时"],[168,"7 天"]].map(([value,name]) =>
          `<label><input type="radio" name="hours" value="${value}"${value === 24 ? " checked" : ""}><span>${name}</span></label>`).join("")}
      </fieldset>
      ${text.length ? `<label class="rs-check"><input type="checkbox" id="rs-text">
        <span>同时公开${esc(labels(text))}<small>${textNotice}</small></span></label>` : ""}
      ${policy.needs_review ? `<div class="rs-review">
        <p>即将公开的字段</p><div id="rs-fields"></div>
        <label class="rs-check"><input type="checkbox" id="rs-review" required>
          <span>我已核对整份报告，确认上述字段可公开。</span></label></div>` : ""}
      <button type="submit" class="rs-primary">${icon("arrow-up-from-line")}生成分享链接</button>`;
  }

  function row(share, all, newest) {
    const plugin = all && pluginDirectory.get(share.plugin);
    const title = all ? (plugin ? pluginName(plugin) : share.plugin) : "检测完成";
    return `<li${newest ? ' class="rs-new"' : ""}>
      <div class="rs-time"><b>${esc(title)}</b> ${fmtDateTime(share.finished_at)}
        ${share.include_text ? '<em>含文本字段</em>' : ""}</div>
      <small>到期时间　${fmtDateTime(share.expires_at)}</small>
      <div class="rs-actions">
        ${action("copy","copy","复制链接")}
        <a href="${esc(link(share.token))}" target="_blank" rel="noopener noreferrer">${icon("external-link")}打开</a>
        ${action("revoke","trash-2","撤销")}
      </div>
      <div class="rs-confirm" hidden>撤销后，原链接将立即失效。
        <div><button type="button" data-action="cancel">取消</button>
          <button type="button" data-action="confirm">确认撤销</button></div>
      </div>
      <p role="status"></p>
    </li>`;
  }

  function open(id, plugin, run) {
    const node = state.servers.get(id);
    if (!state.loggedIn) return;
    if (!node) return toast("找不到这台服务器");
    current?.();
    const dialog = document.createElement("dialog");
    const base = "/api/servers/" + encodeURIComponent(id) + "/plugin-shares";
    const path = base + (plugin ? query(plugin.id) : "");
    const controller = new AbortController();
    const request = (url, options) => api(url,{...options,signal:controller.signal});
    const active = () => dialog.open && current === close && state.loggedIn;
    function close() {
      dialog.onclose = null;
      controller.abort();
      dialog.close();
      dialog.remove();
      if (current === close) current = null;
    }
    current = close;
    const shareable = run?.status === "succeeded" && run.server_id === id && run.plugin === plugin.id &&
      run.report?.version === plugin.version && run.report.schema_version === plugin.schema_version &&
      run.descriptor_sha256 === plugin.descriptor_sha256 && (!!plugin.report || plugin.id === "featherprobe-media");
    const heading = plugin ? pluginName(plugin) : "全部插件";
    const duplicate = [...state.servers.values()].some(n => n.name === node.name && n.id !== id);
    const context = shareable ? fmtDateTime(run.finished_at) + " 完成 · 原报告 " + run.report.results.length + " 项"
      : !plugin ? "在插件的检测报告中生成新链接。" : run ? "请重新检测后再分享当前版本的报告。" : "完成检测后即可生成分享链接。";
    dialog.id = "report-sharing";
    dialog.setAttribute("aria-labelledby","rs-heading");
    dialog.innerHTML = `<header><h2 id="rs-heading">${plugin ? "分享检测报告" : "管理报告链接"}</h2>
        <button type="button" id="rs-close" aria-label="关闭" autofocus>${pluginIcon("x",19)}</button></header>
      <div class="rs-pane">
        <div class="rs-context">${plugin ? pluginLogo(plugin,40) : pluginIcon("server",28)}
          <div><b>${esc(heading)}</b> · ${esc(node.name)}${duplicate ? " (" + esc(id) + ")" : ""}<small>${esc(context)}</small></div>
        </div>
        <form hidden></form>
        <p id="rs-status" role="status"></p>
        <button type="button" id="rs-retry" hidden>${icon("refresh-cw")}重新读取</button>
        <section hidden><h3>有效链接 <span></span></h3>
          <p class="rs-empty">暂无有效链接</p><ul></ul></section>
      </div>`;
    document.body.append(dialog);
    dialog.onclose = close;
    $("rs-close").onclick = close;
    dialog.showModal();
    const form = dialog.querySelector("form");
    const status = $("rs-status");
    const retry = $("rs-retry");
    const list = dialog.querySelector("ul");
    let shares = [], busy = false, policy;

    function feedback(message, error = false) {
      status.textContent = message;
      status.className = error ? "rs-error" : "";
    }
    function render(newest) {
      list.parentNode.hidden = !shares.length && shareable;
      list.parentNode.querySelector("h3 span").textContent = shares.length;
      list.previousElementSibling.hidden = shares.length > 0;
      list.innerHTML = shares.map(s => row(s,!plugin,newest === s.id)).join("");
    }
    function prepare() {
      form.innerHTML = options(plugin,policy);
      const submit = form.querySelector("[type=submit]");
      const review = $("rs-review");
      const includeText = () => !!$("rs-text")?.checked;
      const fields = Object.keys(plugin.report?.fields || {});
      function update() {
        if (review) {
          $("rs-fields").textContent = fields.filter(k => includeText() || !policy.text_fields.includes(k))
            .map(k => plugin.report.fields[k].label + " (" + k + ")").join("、") || "仅报告基本信息";
          review.checked = false;
          submit.disabled = true;
        }
      }
      if ($("rs-text")) $("rs-text").onchange = update;
      if (review) review.onchange = () => { submit.disabled = !review.checked; };
      update();
      form.hidden = false;
      form.onsubmit = async event => {
        event.preventDefault();
        if (busy || form.hidden || !active() || (review && !review.checked)) return;
        const payload = {run_id:run.run_id,hours:Number(form.elements.hours.value),include_text:includeText()};
        if (review) payload.reviewed_fields = fields;
        busy = true;
        for (const el of form.elements) el.disabled = true;
        feedback("正在生成链接…");
        try {
          const {share} = await request(path,{method:"POST",body:JSON.stringify(payload)});
          if (!active()) return;
          shares.unshift(share);
          form.hidden = true;
          feedback("分享链接已生成");
          render(share.id);
          list.querySelector("button").focus();
        } catch (err) {
          if (!active()) return;
          // A failed response doesn't mean the Worker rejected the write.
          // Reload before another attempt instead of resubmitting.
          feedback(errors[err.message] || "未能确认创建结果，请重新读取链接列表。",true);
          retry.hidden = false;
        } finally { busy = false; }
      };
    }

    async function load() {
      if (busy || !active()) return;
      busy = true;
      retry.hidden = true;
      form.hidden = true;
      feedback("正在读取分享链接…");
      try {
        const result = await request(path);
        if (!active()) return;
        shares = result.shares;
        render();
        if (shareable) {
          policy = {text_fields:result.text_fields, needs_review:result.needs_review, system_only:result.system_only};
          prepare();
        }
        feedback("");
      } catch {
        if (!active()) return;
        feedback("读取失败，请检查网络后重试。",true);
        retry.hidden = false;
      } finally { busy = false; }
    }

    list.onclick = async event => {
      const button = event.target.closest("button");
      if (!button || busy || !active()) return;
      const item = button.closest("li");
      const index = [...list.children].indexOf(item);
      const share = shares[index];
      const note = item.querySelector("p");
      const action = button.dataset.action;
      clearTimeout(note.timer);
      note.textContent = "";
      item.querySelector("input")?.remove();
      if (action === "copy") {
        const url = link(share.token);
        busy = true;
        try {
          await navigator.clipboard.writeText(url);
          if (!active()) return;
          copyLabel(button,true);
          note.textContent = "链接已复制";
          note.timer = setTimeout(() => { copyLabel(button,false); note.textContent = ""; },2200);
        } catch {
          if (!active()) return;
          note.textContent = "请手动复制下方链接";
          const input = document.createElement("input");
          input.readOnly = true;
          input.setAttribute("aria-label","分享链接");
          input.value = url;
          item.append(input);
          input.focus();
          input.select();
        } finally { busy = false; }
      } else if (action === "revoke" || action === "cancel") {
        const confirm = action === "revoke";
        copyLabel(item.querySelector("[data-action=copy]"),false);
        item.querySelector(".rs-actions").hidden = confirm;
        item.querySelector(".rs-confirm").hidden = !confirm;
        item.querySelector(confirm ? '[data-action="cancel"]' : '[data-action="revoke"]').focus();
      } else if (action === "confirm") {
        busy = true;
        button.disabled = true;
        note.textContent = "正在撤销…";
        try {
          await request(base + "/" + encodeURIComponent(share.id) + query(plugin?.id || share.plugin),{method:"DELETE"});
        } catch (err) {
          if (err.message !== "share_not_found") {
            note.textContent = "撤销失败，请重试。";
            button.disabled = false;
            return;
          }
        } finally { busy = false; }
        if (!active()) return;
        shares.splice(index,1);
        render();
        feedback("分享链接已失效");
        if (form.hidden && policy) prepare();
        (list.children[Math.min(index,shares.length - 1)]?.querySelector("button") || $("rs-close")).focus();
      }
    };
    retry.onclick = load;
    load();
  }
  return {open, close:() => current?.()};
})();
