"use strict";

function createWallPreferences({ api, state }) {
  const el = name => document.getElementById("setting-wall" + name);
  const toggle = el(""), status = el("-state"), retry = el("-retry"), error = el("-error");
  const endpoint = "/api/settings/wall", url = new URL("/wall", location.origin).href;
  let screen;
  const active = view => view && view === screen && !view.signal.aborted && state.loggedIn;

  function render(message = "", failure = "") {
    const enabled = screen?.enabled === true;
    toggle.disabled = typeof screen?.enabled !== "boolean" || !!screen.busy;
    toggle.checked = enabled;
    status.textContent = message || (screen ? enabled ? "已开启" : "已关闭" : "");
    status.classList.toggle("is-on", enabled);
    el("-links").classList.toggle("hidden", !enabled);
    el("-url").textContent = enabled ? url : "";
    if (enabled) el("-open").href = url;
    else el("-open").removeAttribute("href");
    error.textContent = failure;
    error.classList.toggle("hidden", !failure);
    retry.classList.toggle("hidden", !failure || !toggle.disabled);
  }

  function clear() {
    screen = null;
    render();
  }

  // A newer broadcast wins over a slow response from the settings endpoint.
  function sync(enabled) {
    if (!active(screen) || typeof enabled !== "boolean") return;
    screen.enabled = enabled;
    screen.revision++;
    render();
  }

  async function load(signal, failedChange) {
    const view = screen = {signal, revision:0};
    render("正在读取…");
    try {
      const data = await api(endpoint, {signal});
      if (!active(view) || view.revision) return;
      if (typeof data.enabled !== "boolean") throw Error("invalid_wall_settings");
      sync(data.enabled);
      if (failedChange !== undefined && failedChange !== data.enabled)
        render("", failedChange ? "开启失败，请重试。" : "关闭失败，状态墙仍可公开访问，请重试。");
    } catch {
      if (active(view) && !view.revision)
        render("状态未知", "无法确认公开状态，请重新读取。");
    }
  }

  retry.onclick = () => { if (active(screen)) load(screen.signal); };
  toggle.onchange = async () => {
    const view = screen, enabled = toggle.checked;
    if (!active(view) || toggle.disabled) return;
    toggle.checked = view.enabled;
    const revision = view.revision;
    if (enabled && !await window.confirmAction({
      title:"公开全部服务器？", subject:url,
      message:"访客无需登录即可查看当前和新增节点的名称、分组、地区、运营商、IP 前缀、系统、资源指标和稳定时长。请确认名称和分组中没有完整 IP 或其他隐私信息。",
      confirmLabel:"开启公开状态墙",
    })) return;
    if (!active(view) || view.revision !== revision) return;
    view.busy = true;
    render("正在保存…");
    try {
      const data = await api(endpoint, {method:"PUT", body:JSON.stringify({enabled}), signal:view.signal});
      if (!active(view)) return;
      if (data.enabled !== enabled) throw Error("invalid_wall_settings");
      view.busy = false;
      if (view.revision === revision) sync(data.enabled);
      else render();
    } catch {
      // A dropped response can still mean that the server saved the change.
      if (active(view)) load(view.signal, enabled);
    }
  };
  return { load, clear, sync };
}
