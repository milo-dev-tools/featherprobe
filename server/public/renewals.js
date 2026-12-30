import {
  AMOUNT_PATTERN, CURRENCIES, advanceDue, beijingDate, dueOnOrAfter, shiftMonths, validRenewalDate,
} from "./renewal-calendar.js";

window.renewalUI = (() => {
  const el = id => document.getElementById(id);
  const notice = el("renewal-notice");
  const nearest = el("renewal-nearest");
  const list = el("renewal-list");
  const toggle = el("renewal-toggle");
  const save = el("d-renewal-save");
  const confirmRenewal = el("d-renewal-confirm");
  const clear = el("d-renewal-clear");
  const extend = el("d-renewal-extend");
  const status = el("d-renewal-status");
  const error = el("d-renewal-error");
  const DAY = 86_400_000;
  const OFFSET = 8 * 3_600_000;
  const today = () => Math.floor((Date.now() + OFFSET) / DAY);
  const remaining = value => Date.parse(value) / DAY - today();
  let editor, channels, midnightTimer, lastList = "";
  let expanded = false;
  const cycles = {1:"月付",3:"季付",6:"半年付",12:"年付",24:"两年付",36:"三年付"};
  const periods = {1:"月",3:"季",6:"半年",12:"年",24:"2 年",36:"3 年"};
  const add = renewalForm("add", addHint);
  const detail = renewalForm("d", onEdit);
  const date = detail.date;

  function terms(plan) {
    if (!plan) return "";
    const period = plan.unit === "day" ? plan.interval + " 天" : periods[plan.interval] || plan.interval + " 个月";
    if (!plan.amount) return (plan.unit === "month" && cycles[plan.interval]) || "每 " + period;
    const money = plan.currency === "CNY" ? "¥" + plan.amount : plan.currency + " " + plan.amount;
    return money + "/" + period;
  }

  function errorMessage(code) {
    if (code === "invalid_renewal_date") return "请选择有效的到期日，周期提醒的到期日须晚于购买日。";
    if (code === "invalid_renewal_plan") return "请核对购买日期、周期和金额。";
    if (code === "renewal_changed") return "该服务器的续费设置已变化，请核对最新日期。";
    return "";
  }

  function renewalForm(prefix, changed) {
    const id = name => prefix + "-renewal-" + name;
    const field = name => el(id(name));
    const root = field("fields");
    const range = 'type="date" min="2000-01-01" max="9999-12-31"';
    root.innerHTML = `
      <label>计费周期
        <select id="${id("cycle")}">
          <option value="once">仅指定到期日</option>
          ${Object.entries(cycles).map(([n,label])=>`<option value="${n}">${label}</option>`).join("")}
          <option value="custom">自定义周期</option>
        </select>
      </label>
      <label class="hidden">购买日期<input id="${id("purchase")}" ${range}></label>
      <div class="renewal-custom hidden">
        <label for="${id("interval")}">每隔</label>
        <input type="number" id="${id("interval")}" min="1" step="1" inputmode="numeric">
        <select id="${id("unit")}" aria-label="周期单位"><option value="day">天</option><option value="month">个月</option></select>
      </div>
      <label>到期日（北京时间）
        <input id="${id("date")}" ${range} aria-describedby="${id("hint")}">
      </label>
      <div class="renewal-price hidden">
        <label for="${id("amount")}">每期金额（可选）</label>
        <div><input type="text" inputmode="decimal" id="${id("amount")}" placeholder="0.00" maxlength="12">
          <select id="${id("currency")}" aria-label="币种">${CURRENCIES.map(c=>`<option>${c}</option>`).join("")}</select></div>
      </div>
      <div class="renewal-auto hidden">
        <label><input type="checkbox" id="${id("auto")}">服务商已开启自动续费</label>
        <p class="muted small"></p>
      </div>`;
    const cycle = field("cycle"), purchase = field("purchase"), due = field("date");
    const amount = field("amount"), currency = field("currency"), auto = field("auto");
    const unit = field("unit"), interval = field("interval");
    const autoBox = auto.closest(".renewal-auto");
    const isPlan = () => cycle.value !== "once";
    function plan() {
      if (!isPlan()) return null;
      const custom = cycle.value === "custom";
      return {
        purchase_date:purchase.value, interval:custom ? Number(interval.value) : Number(cycle.value),
        unit:custom ? unit.value : "month", auto_renew:auto.checked,
        amount:amount.value.trim() || null, currency:currency.value,
      };
    }
    function refresh(recalculate) {
      const recurring = isPlan(), custom = cycle.value === "custom";
      purchase.parentElement.classList.toggle("hidden", !recurring);
      interval.parentElement.classList.toggle("hidden", !custom);
      amount.closest(".renewal-price").classList.toggle("hidden", !recurring);
      autoBox.classList.toggle("hidden", !recurring);
      purchase.required = due.required = recurring;
      interval.required = custom;
      interval.max = unit.value === "month" ? "120" : "3650";
      const current = plan();
      if (recurring && recalculate) {
        due.value = (!custom || interval.validity.valid) ? dueOnOrAfter(current) || "" : "";
      }
      amount.setCustomValidity(current?.amount && !AMOUNT_PATTERN.test(current.amount)
        ? "请输入非负金额，最多 9 位整数和 2 位小数。" : "");
      due.setCustomValidity(recurring && due.value && due.value <= purchase.value ? "到期日须晚于购买日期。" : "");
      autoBox.querySelector("p").textContent = auto.checked
        ? "到期次日自动顺延提醒。面板不扣款，也无法确认扣款结果。"
        : "到期日可手动修正。付款后点击「已续费」顺延一期，未确认会保留过期提醒。";
    }
    root.oninput = event => {
      const input = event.target;
      if (input === cycle && isPlan() && !purchase.value) purchase.value = beijingDate();
      if (input === unit) interval.value = unit.value === "day" ? "30" : "1";
      refresh([cycle, purchase, interval, unit].includes(input));
      changed();
    };
    function load(value, settings) {
      const custom = settings && (settings.unit === "day" || !cycles[settings.interval]);
      cycle.value = !settings ? "once" : custom ? "custom" : String(settings.interval);
      purchase.value = settings?.purchase_date || "";
      due.value = value || "";
      interval.value = custom ? settings.interval : 30;
      unit.value = custom ? settings.unit : "day";
      amount.value = settings?.amount ?? "";
      currency.value = settings?.currency || "CNY";
      auto.checked = !!settings?.auto_renew;
      refresh(false);
    }
    function valid(report = false) {
      const inputs = [due];
      if (isPlan()) inputs.push(purchase, amount);
      if (cycle.value === "custom") inputs.unshift(interval);
      return inputs.every(input => report ? input.reportValidity() : input.validity.valid);
    }
    function disable(pending) {
      root.querySelectorAll("input,select").forEach(input => { input.disabled = pending; });
    }
    load();
    return {date:due, plan, load, valid, disable};
  }

  function countdown(days) {
    if (days < 0) return `已过期 ${-days} 天`;
    if (days === 0) return "今天到期";
    return days === 1 ? "明天到期" : `${days} 天后到期`;
  }

  function tone(days) {
    return days <= 1 ? "danger" : days <= 7 ? "warning" : "neutral";
  }

  function card(server) {
    if (!server.renewal_date) return "";
    const days = remaining(server.renewal_date);
    const cost = terms(server.renewal_plan);
    const title = esc(`${server.name} · ${cost ? cost + " · " : ""}${server.renewal_date} 到期，点击更新续费提醒`);
    if (cost) return `<button type="button" class="renewal-chip renewal-plan-row" title="${title}" aria-label="${title}">
      <span>${esc(cost)}${server.renewal_plan.auto_renew ? " · 自动续费" : ""}</span>
      <span data-pill="${tone(days)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18"/></svg>${countdown(days)}</span>
    </button>`;
    return `<button type="button" class="renewal-chip" data-pill="${tone(days)}"
      title="${title}" aria-label="${title}">${countdown(days)}</button>`;
  }

  function entry(server) {
    const days = remaining(server.renewal_date);
    return `<button type="button" class="renewal-entry" data-renewal-id="${esc(server.id)}">
      <b>${esc(server.name)}</b>
      <time>${esc(server.renewal_date)}</time>
      <span data-pill="${tone(days)}">${countdown(days)}</span>
      <span class="renewal-edit">${server.renewal_plan ? "管理续费" : "更新日期"}${pluginIcon("chevron-right",14)}</span>
    </button>`;
  }

  function displayList() {
    notice.classList.toggle("expanded", expanded);
    list.classList.toggle("hidden", !expanded);
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.innerHTML = (expanded ? "收起" : `另有 ${list.childElementCount} 台`) +
      pluginIcon(expanded ? "chevron-up" : "chevron-down", 15);
  }

  toggle.onclick = () => {
    expanded = !expanded;
    displayList();
  };

  function edit(id) {
    if (!state.servers.has(id)) return;
    openDetail(id, "settings");
    window.openNodeSection?.("renewal");
    date.focus({preventScroll:true});
    el("d-renewal").scrollIntoView({block:"nearest"});
  }

  notice.onclick = event => {
    const button = event.target.closest("[data-renewal-id]");
    if (button) edit(button.dataset.renewalId);
  };

  function renderNotice(servers) {
    const dated = servers.filter(server => server.renewal_date);
    if (!dated.length && !servers.some(server => server.traffic)) {
      clearTimeout(midnightTimer);
      midnightTimer = null;
    } else if (!midnightTimer) {
      // An idle panel may receive no metrics across a Beijing date change.
      midnightTimer = setTimeout(() => {
        midnightTimer = null;
        // Offline nodes may have no new samples at the reset boundary.
        const date = beijingDate();
        for (const server of state.servers.values()) {
          if (server.traffic?.next_date <= date) server.traffic = null;
        }
        if (state.loggedIn) render();
      }, DAY - (Date.now() + OFFSET) % DAY + 50);
    }
    const due = dated.filter(server => remaining(server.renewal_date) <= 7)
      .sort((a,b) => a.renewal_date.localeCompare(b.renewal_date));
    const visible = due.length > 0 && ["overview", "servers", "alerts"].includes(state.view);
    notice.classList.toggle("hidden", !visible);
    const key = JSON.stringify([today(), ...due.map(s => [s.id, s.name, s.renewal_date, !!s.renewal_plan])]);
    if (lastList === key) return;
    lastList = key;
    nearest.innerHTML = due.length ? entry(due[0]) : "";
    list.innerHTML = due.slice(1).map(entry).join("");
    toggle.classList.toggle("hidden", due.length < 2);
    if (due.length < 2) expanded = false;
    displayList();
  }

  function hint(value,plan) {
    if (plan && !validRenewalDate(plan.purchase_date)) return "请选择购买日期。";
    if (plan && (!Number.isInteger(plan.interval) || plan.interval < 1 ||
        plan.interval > (plan.unit === "month" ? 120 : 3650))) {
      return plan.unit === "month" ? "请输入 1 到 120 之间的整数月数。" : "请输入 1 到 3650 之间的整数天数。";
    }
    if (plan && !value) return "请核对周期或手动填写到期日。";
    if (plan && value <= plan.purchase_date) return "到期日须晚于购买日期。";
    if (plan?.amount && !AMOUNT_PATTERN.test(plan.amount)) return "金额最多 9 位整数和 2 位小数。";
    if (plan?.auto_renew && remaining(value) < 0) {
      return "保存后将跳过已过期的周期，下一次到期日为 " + advanceDue(plan, value, beijingDate()) + "。";
    }
    const enabled = [];
    if (channels?.telegram) enabled.push("Telegram");
    if (channels?.webhook) enabled.push("Webhook");
    if (!enabled.length) return "到期前 7 天起在面板提醒。如需推送，请在设置中启用 Telegram 通知或 Webhook。";
    const leads = [7,3,1].filter(n => plan?.unit !== "day" || n < plan.interval);
    const when = leads.length ? `到期前 ${leads.join("、")} 天和当天` : "到期当天";
    const schedule = `${when}，北京时间 09:00 通过 ${enabled.join(" 和 ")} 提醒。`;
    return value && remaining(value) <= (leads[0] || 0) ? schedule + "已错过的提醒只补发最近一次。" : schedule;
  }

  function addHint() {
    const plan = add.plan();
    el("add-renewal-hint").textContent = add.date.value || plan ? hint(add.date.value,plan) : "";
  }

  function readAdd() {
    if (!add.valid(true)) return null;
    return {renewal_date:add.date.value || null, renewal_plan:add.plan()};
  }

  function setChannels(value) {
    channels = value;
    addHint();
    if (editor) updateEditor();
  }

  function updateEditor() {
    const plan = detail.plan();
    const changed = editor.original !== date.value || JSON.stringify(editor.plan) !== JSON.stringify(plan);
    const pending = editor.saving;
    const days = validRenewalDate(date.value) ? remaining(date.value) : null;
    status.classList.toggle("hidden", days === null);
    status.textContent = days === null ? "" : countdown(days);
    status.dataset.pill = tone(days);
    detail.disable(pending);
    clear.disabled = pending;
    clear.classList.toggle("hidden", !plan && !date.value && !date.validity.badInput);
    extend.classList.toggle("hidden", !editor.original || !!editor.plan || !!plan);
    for (const button of extend.querySelectorAll("button")) button.disabled = pending;
    const canConfirm = !!plan && !plan.auto_renew && !changed;
    confirmRenewal.classList.toggle("hidden", !canConfirm);
    confirmRenewal.disabled = pending || !canConfirm;
    save.classList.toggle("hidden", canConfirm);
    const clearing = !plan && !date.value && changed && !date.validity.badInput;
    save.disabled = pending || !changed || !detail.valid();
    save.textContent = pending ? "保存中…" : clearing ? "关闭提醒" : "保存提醒";
    el("d-renewal-hint").textContent = clearing
      ? "保存后将清除到期日、计费设置并停止该节点的续费提醒。"
      : editor.plan && !plan ? "保存后仅保留到期日，移除周期、购买日期和金额设置。"
      : hint(date.value,plan);
  }

  function signature(server) {
    return JSON.stringify([server.renewal_date,server.renewal_plan,server.renewal_anchor]);
  }

  function sync(server) {
    const key = signature(server);
    if (editor?.id !== server.id || editor.key !== key) {
      editor = {id:server.id, key, original:server.renewal_date || "", plan:server.renewal_plan || null,
        anchor:server.renewal_anchor || server.renewal_date, saving:false};
      detail.load(editor.original, editor.plan);
      error.textContent = "";
    } else if (editor.day === today()) return;
    editor.day = today();
    updateEditor();
  }

  function onEdit() {
    editor.extend = null;
    error.textContent = "";
    updateEditor();
  }
  clear.onclick = () => {
    detail.load();
    onEdit();
  };

  extend.onclick = event => {
    const button = event.target.closest("[data-months]");
    if (!button || !editor.original) return;
    const months = Number(button.dataset.months);
    const next = shiftMonths(editor.original,months,editor.anchor);
    if (!next) {
      error.textContent = "顺延后的日期超出范围，请手动选择。";
      return;
    }
    date.value = next;
    onEdit();
    editor.extend = months;
  };

  save.onclick = () => {
    if (!editor || save.disabled || !detail.valid(true)) return;
    const fields = editor.extend ? {renewal_extend:editor.extend}
      : {renewal_date:date.value || null, renewal_plan:detail.plan()};
    submit({...fields, renewal_previous:editor.original || null}, date.value || null);
  };

  confirmRenewal.onclick = async () => {
    if (!editor || confirmRenewal.disabled || !editor.plan) return;
    const target = editor;
    const server = state.servers.get(target.id);
    if (!server) return;
    const {name} = server;
    const next = advanceDue(target.plan,target.original);
    if (!next) { error.textContent = "日期超出范围，请手动修改。"; return; }
    if (!await window.confirmAction({
      title:"已在服务商处续费？", subject:name, confirmLabel:"确认已续费",
      message:`到期日将从 ${target.original} 顺延至 ${next}。\n此操作只更新提醒，不会扣款。`,
    })) return;
    const latest = state.servers.get(target.id);
    if (target !== editor || confirmRenewal.disabled || !state.loggedIn || state.detailId !== target.id ||
        state.detailTab !== "settings" || !latest || latest.name !== name || signature(latest) !== target.key) return;
    submit({renewal_confirm:target.original}, next);
  };

  async function submit(body, value) {
    const target = editor;
    target.saving = true;
    error.textContent = "";
    updateEditor();
    try {
      const data = await api("/api/servers/" + encodeURIComponent(target.id), {
        method:"PATCH", body:JSON.stringify(body),
      });
      if (data.server.renewal_date !== value) throw Error("save_failed");
      // A WebSocket message may already have updated or removed this node.
      const server = state.servers.get(target.id);
      if (server && signature(server) === target.key) {
        server.renewal_date = value;
        server.renewal_plan = data.server.renewal_plan;
        server.renewal_anchor = data.server.renewal_anchor;
      }
      render();
      toast(value ? "已更新续费提醒 · " + value + " 到期" : "已关闭续费提醒");
    } catch (e) {
      if (target === editor) error.textContent = errorMessage(e.message) || "无法确认保存结果，请刷新后核对。";
      if (e.message === "renewal_changed") refreshServers();
    } finally {
      if (target === editor) {
        editor.saving = false;
        updateEditor();
      }
    }
  }

  function resetEditor() {
    editor = null;
    detail.load();
    status.textContent = error.textContent = el("d-renewal-hint").textContent = "";
  }

  function resetAdd() {
    add.load();
    addHint();
  }

  return {card, edit, renderNotice, sync, readAdd, resetAdd, resetEditor, setChannels, errorMessage};
})();
