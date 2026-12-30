"use strict";

// Daily figures and the provider's number stay in this drawer. In particular,
// replacing the live metric tiles must not replace a focused input.
function createDailyTraffic({ api, esc, onSaved }) {
  const el = name => document.getElementById("daily-" + name);
  const root = el("traffic"), unit = el("unit"), date = el("date");
  const direction = el("direction"), bill = el("bill"), result = el("difference");
  const nic = el("interface"), zone = el("offset"), save = el("save");
  const toggle = el("toggle"), status = el("save-status");
  const DAY = 86_400_000;
  const offset = data => data.offset_minutes ?? 480;
  const divisor = () => unit.value === "GB" ? 1e9 : 2 ** 30;
  const labels = ["今天", "昨天"];
  let snapshot, node, controller, midnight;
  let loading = false, saving = false;

  function format(value) {
    if (!Number.isFinite(value)) return "—";
    return value > 0 && value < 0.01 ? "<0.01" : value.toFixed(2);
  }

  function compare() {
    delete result.dataset.pill;
    const day = snapshot?.days.find(d => d.date === date.value);
    const bytes = day?.[direction.value];
    if (!Number.isFinite(bytes)) {
      result.textContent = "当天没有可核对的数据。";
      return;
    }
    const hint = day.partial ? "当天数据不完整，差额仅供参考。" :
      day === snapshot.days[0] ? "今天仍在统计，差额仅供参考。" : "";
    const raw = bill.value.trim();
    if (!raw) {
      result.textContent = hint || "请先核对服务商的时区、计费方向和单位。输入的用量只在本页计算。";
      return;
    }
    const provider = Number(raw);
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !Number.isFinite(provider)) {
      result.textContent = "请输入非负数字，例如 12.50。";
      return;
    }
    const measured = bytes / divisor();
    const delta = measured - provider;
    const deviation = provider ? Math.abs(delta) / provider : null;
    const percent = provider ? "（" + format(deviation * 100) + "%）" : "";
    // Don't flag incomplete days. Allow for floating-point rounding at 3% and 5%.
    let warning = "";
    if (!hint && deviation > 0.03 + Number.EPSILON) {
      const high = deviation > 0.05 + Number.EPSILON;
      result.dataset.pill = high ? "danger" : "warning";
      warning = high ? "偏差超过 5%，请核对统计设置。" : "偏差超过 3%，请留意。";
    }
    if (!provider && measured) warning = "服务商用量为零，无法计算相对偏差。";
    result.textContent = "探针 " + format(measured) + " " + unit.value +
      (delta === 0 ? "，与服务商一致。" :
        "，比服务商" + (delta > 0 ? "多 " : "少 ") + format(Math.abs(delta)) + " " + unit.value + percent + "。") + warning + hint;
  }

  function zoneLabel(minutes) {
    const pad = n => String(n).padStart(2,"0");
    const m = Math.abs(minutes);
    return "UTC" + (minutes < 0 ? "−" : "+") + pad(Math.floor(m/60)) + ":" + pad(m%60);
  }

  // Keep the usual whole-hour offsets together and easy to scan.
  for (const whole of [true, false]) {
    const group = document.createElement("optgroup");
    group.label = whole ? "整点时区" : "非整点时区";
    for (let m = -720; m <= 840; m += 15) {
      if ((m % 60 === 0) === whole)
        group.append(new Option(zoneLabel(m) + (m === 480 ? " 北京时间" : ""), m));
    }
    zone.append(group);
  }

  const matches = data => nic.value === (data.interface ?? "") && Number(zone.value) === offset(data);
  const sameScope = (a,b) => (a.interface ?? null) === (b.interface ?? null) && offset(a) === offset(b);
  function feedback(message, error = false) {
    status.classList.toggle("error",error);
    status.textContent = message;
  }

  function updateControls() {
    const unavailable = nic.value && nic.value !== snapshot.interface && !snapshot.interfaces?.includes(nic.value);
    save.disabled = saving || !!unavailable || matches(snapshot);
    zone.disabled = saving;
    nic.disabled = saving || (!snapshot.interfaces?.length && !nic.value && !snapshot.interface);
    save.textContent = saving ? "保存中…" : "保存设置";
  }

  function syncSettings(previous) {
    // Keep a pending choice even if a sample arrives with a different list.
    const follow = !previous || matches(previous);
    const active = snapshot.interface ?? "";
    const selected = follow ? active : nic.value;
    const names = snapshot.interfaces ?? [];
    if (follow) zone.value = String(offset(snapshot));
    const missing = selected && !names.includes(selected);
    if (!previous || selected !== nic.value || snapshot.default_interface !== previous.default_interface ||
        JSON.stringify(names) !== JSON.stringify(previous.interfaces ?? [])) {
      nic.replaceChildren(new Option("全部网卡（不含回环）", ""), ...names.map(name =>
        new Option(name + (name === snapshot.default_interface ? " · IPv4 默认路由" : ""), name)));
      if (missing) {
        const unavailable = new Option(selected + " · 未上报",selected);
        unavailable.disabled = true;
        nic.append(unavailable);
      }
      nic.value = selected;
    }
    el("paused").textContent = active && !names.includes(active) ?
      "Agent 未上报网卡 " + active + "，已暂停统计。可等待网卡恢复或更换网卡。" : "";
    el("interfaces-note").textContent = !names.length ?
      "尚无网卡列表。请确认节点在线，且 Agent 已升级到支持分网卡统计的版本。" :
      "可选择公网网卡，避免虚拟网卡重复计入。" + (snapshot.interfaces_truncated ? "当前只显示部分网卡。" : "");
    if (missing && selected !== active) feedback("所选网卡已不在上报列表，请重新选择。",true);
    else if (previous && !saving && (!sameScope(previous,snapshot) ||
        (selected && !previous.interfaces?.includes(selected) && !missing)))
      feedback("");
    updateControls();
  }

  async function saveSettings() {
    if (!controller || !snapshot || save.disabled) return;
    const {signal} = controller;
    const settings = {interface:nic.value || null, offset_minutes:Number(zone.value)};
    saving = true;
    updateControls();
    feedback("");
    try {
      const reply = await api(`/api/servers/${encodeURIComponent(node)}/traffic`, {
        method:"PUT", body:JSON.stringify(settings), signal,
      });
      if (signal.aborted) return;
      // A fresh live summary can arrive before the save response.
      const fresh = accept(reply.daily_traffic);
      if (!sameScope(settings,snapshot)) throw new Error("unsynced");
      if (fresh) onSaved(node,reply.traffic);
      feedback("已保存统计设置。");
    } catch (e) {
      if (signal.aborted) return;
      feedback(e.message === "traffic_interface_unavailable" ? "所选网卡不可用，请重新选择。" :
        e.message === "invalid_traffic_settings" ? "请检查网卡和结算时区。" : "未能确认保存结果，请重试。", true);
    } finally {
      if (!signal.aborted) {
        saving = false;
        updateControls();
      }
    }
  }

  function draw() {
    if (!snapshot) return;
    const { days, updated_at } = snapshot;
    const minutes = offset(snapshot);
    const last = Number.isFinite(updated_at) ? new Date(updated_at + minutes * 60_000).toISOString() : "";
    el("scope").textContent = (snapshot.interface || "全部网卡") + " · " +
      (minutes === 480 ? "北京时间" : zoneLabel(minutes)) + " 00:00 分日";
    el("updated").textContent = last ? " · 截至 " + last.slice(last.startsWith(days[0].date) ? 11 : 5, 16).replace("T"," ") : "";
    const yesterday = days[1];
    const amount = bytes => format(bytes / divisor());
    el("yesterday").textContent = yesterday.total_bytes == null ? "昨天暂无数据" :
      "昨天 " + amount(yesterday.total_bytes) + " " + unit.value + (yesterday.partial ? " · 部分" : "");
    const max = Math.max(1, ...days.map(d => d.total_bytes ?? 0));
    const cell = bytes => bytes == null ? "<td>—</td>" :
      `<td title="${bytes.toLocaleString("zh-CN")} 字节">${esc(amount(bytes))}</td>`;
    el("rows").innerHTML = days.map((day, i) => {
      const { date, rx_bytes: rx, tx_bytes: tx, total_bytes: total, partial } = day;
      const bar = total ? `<div style="width:${total/max*100}%"><i style="width:${rx/total*100}%"></i><i style="flex:1"></i></div>` : "";
      return `<tr${i === 1 ? ' class="is-yesterday"' : ""}>
        <th scope="row"><time datetime="${date}">${date.slice(5)}</time>${labels[i] ? ` <span>${labels[i]}</span>` : ""}
          ${partial ? '<small>部分</small>' : ""}</th>
        <td class="daily-chart" aria-hidden="true">${bar}</td>
        ${cell(rx)}${cell(tx)}${cell(total)}</tr>`;
    }).join("");
    const notes = [];
    if (days.some(d => d.total_bytes == null)) notes.push("— 表示没有可用数据");
    if (days.some(d => d.partial)) notes.push("标为「部分」的日期可能漏计流量");
    el("note").textContent = notes.join("，") + (notes.length ? "。" : "");
    el("bill-unit").textContent = unit.value;
    compare();
  }

  function accept(data) {
    if (!controller || !Number.isFinite(data?.now) || data.now < snapshot?.now ||
        !Number.isInteger(offset(data)) || offset(data) % 15 || offset(data) < -720 || offset(data) > 840 ||
        (data.interfaces != null && !Array.isArray(data.interfaces)) ||
        !Array.isArray(data.days) || data.days.length !== 7 ||
        !data.days.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d?.date) &&
          [d.rx_bytes,d.tx_bytes,d.total_bytes].every(n => n === null || (Number.isFinite(n) && n >= 0)))) return false;
    const previous = snapshot;
    const changed = previous?.days[0].date !== data.days[0].date;
    snapshot = data;
    syncSettings(previous);
    if (changed || !sameScope(previous,data)) {
      date.replaceChildren(...data.days.map(({ date }, i) =>
        new Option((labels[i] ? labels[i] + " " : "") + date.slice(5), date)));
      date.selectedIndex = 1;
      bill.value = "";
    }
    el("message").classList.add("hidden");
    el("retry").classList.add("hidden");
    el("body").classList.remove("hidden");
    draw();
    // The Hub's clock defines today, even for offline servers or a browser
    // in a different time zone. A fresh sample can settle yesterday later.
    clearTimeout(midnight);
    midnight = setTimeout(refresh, DAY - (data.now + offset(data) * 60_000) % DAY + 100);
    return true;
  }

  function failed() {
    if (!controller) return;
    el("message").textContent = "未能读取每日流量。";
    el("yesterday").textContent = "加载失败";
    el("body").classList.add("hidden");
    el("message").classList.remove("hidden");
    el("retry").classList.remove("hidden");
  }

  async function refresh() {
    if (!controller || loading) return;
    const { signal } = controller;
    const before = snapshot;
    loading = true;
    try {
      const reply = await api(`/api/servers/${encodeURIComponent(node)}/history?traffic=daily`, {signal});
      if (!signal.aborted && before === snapshot && !accept(reply.daily_traffic)) failed();
    } catch {
      if (!signal.aborted && before === snapshot) failed();
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  function showSettings(open) {
    toggle.setAttribute("aria-expanded",String(open));
    el("settings").classList.toggle("hidden",!open);
  }

  function reset(id) {
    controller?.abort();
    controller = id ? new AbortController() : null;
    clearTimeout(midnight);
    node = id;
    snapshot = null;
    loading = saving = false;
    root.open = false;
    showSettings(false);
    feedback("");
    nic.replaceChildren();
    el("paused").textContent = el("scope").textContent = "";
    el("body").classList.add("hidden");
    el("retry").classList.add("hidden");
    el("message").classList.remove("hidden");
    el("message").textContent = "正在读取流量…";
    el("yesterday").textContent = "";
    el("rows").replaceChildren();
    date.replaceChildren();
    bill.value = result.textContent = "";
    delete result.dataset.pill;
    direction.selectedIndex = 0;
    return controller?.signal;
  }

  unit.onchange = draw;
  toggle.onclick = () => showSettings(toggle.getAttribute("aria-expanded") !== "true");
  nic.onchange = zone.onchange = () => { feedback(""); updateControls(); };
  save.onclick = saveSettings;
  date.onchange = () => { bill.value = ""; compare(); };
  direction.onchange = bill.oninput = compare;
  el("retry").onclick = refresh;
  function initial(data) {
    // The live socket can beat the 24-hour chart response.
    if (!accept(data) && !snapshot) failed();
  }

  return { reset, accept, initial, zoneLabel };
}
