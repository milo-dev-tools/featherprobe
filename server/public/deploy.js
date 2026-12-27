// This page only reads public template files. The Cloudflare dashboard will make
// its own requests, potentially in another browser cache partition.
(() => {
  "use strict";
  const base = "https://raw.githubusercontent.com/milo-dev-tools/featherprobe/main/";
  const destination = "https://deploy.workers.cloudflare.com/?url=https://github.com/milo-dev-tools/featherprobe";
  const el = id => document.getElementById(id);
  // GitHub Raw can serve cacheable 503 responses for five minutes. Space
  // attempts across that window, without re-fetching already healthy files.
  const backoff = [3, 8, 20, 40, 50, 70, 115];
  const checks = [
    {
      id: "wrangler", file: "wrangler.toml",
      valid: text => /^main\s*=\s*"server\/src\/index\.js"\s*$/m.test(text) &&
        /^class_name\s*=\s*"Hub"\s*$/m.test(text),
    },
    {
      id: "package", file: "package.json",
      valid(text) {
        const pkg = JSON.parse(text);
        const bindings = pkg?.cloudflare?.bindings;
        return pkg?.name === "featherprobe" && pkg.scripts?.deploy === "wrangler deploy" &&
          bindings?.SESSION_SECRET?.description && bindings?.SETUP_TOKEN?.description;
      },
    },
    {
      id: "secrets", file: ".dev.vars.example",
      valid(text) {
        const rows = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
        return rows.length === 2 && rows.includes("SESSION_SECRET=") && rows.includes("SETUP_TOKEN=");
      },
    },
  ];

  function render(item, state, label) {
    el(item.id).dataset.state = state;
    el(item.id + "-state").textContent = label;
  }

  let active;
  async function inspect(item, run) {
    const controller = new AbortController();
    run.requests.add(controller);
    const timeout = setTimeout(() => controller.abort(), 8000);
    render(item, "busy", "读取中");
    let issue, permanent = false;
    try {
      const response = await fetch(base + item.file, {
        method: "GET", credentials: "omit", referrerPolicy: "no-referrer",
        redirect: "error", cache: "no-cache", signal: controller.signal,
      });
      if (!response.ok) {
        issue = "HTTP " + response.status;
        permanent = response.status === 404 || (response.status >= 300 && response.status < 400);
      } else {
        const text = await response.text();
        try {
          if (text.length > 32768 || !item.valid(text)) issue = "内容不符";
        } catch {
          issue = "内容不符";
        }
        permanent = Boolean(issue);
      }
    } catch {
      issue = controller.signal.aborted ? "读取超时" : "暂时无法读取";
    } finally {
      clearTimeout(timeout);
      run.requests.delete(controller);
    }
    if (active === run) render(item, issue ? "error" : "ok", issue || "已就绪");
    return issue ? (permanent ? "invalid" : "retry") : "ok";
  }

  async function round(run, pending, attempt) {
    const results = await Promise.all(pending.map(item => inspect(item, run)));
    if (run !== active) return;
    const missing = pending.filter((item, i) => results[i] !== "ok");
    if (!missing.length) {
      el("title").textContent = "正在前往 Cloudflare";
      el("subtitle").textContent = "三个公开文件均可读取。请在 Cloudflare 选择 Git 帐户并填写两项密钥。";
      window.location.replace(destination);
      return;
    }

    const invalid = results.includes("invalid");
    if (invalid || attempt >= backoff.length) {
      el("title").textContent = "暂时无法读取部署文件";
      el("subtitle").textContent = invalid
        ? "公开文件缺失或与部署模板不符。请检查仓库内容后重试，或查看部署指南。"
        : "GitHub 暂时不可用。请稍后重试，或按部署指南直接连接自己的 GitHub 仓库。";
      el("retry").textContent = "重新检查";
      el("retry").hidden = false;
      active = null;
      return;
    }

    el("title").textContent = "正在等待 GitHub 响应";
    el("subtitle").textContent = "部分文件暂时无法读取。浏览器会自动重试，全部就绪后前往 Cloudflare。";
    const due = Date.now() + backoff[attempt] * 1000;
    run.next = () => {
      clearTimeout(run.timer);
      run.next = null;
      el("retry").hidden = true;
      el("countdown").textContent = "";
      round(run, missing, attempt + 1);
    };
    el("retry").textContent = "立即重试";
    el("retry").hidden = backoff[attempt] < 10;
    function tick() {
      if (run !== active || !run.next) return;
      const seconds = Math.ceil((due - Date.now()) / 1000);
      if (seconds <= 0) return run.next();
      el("countdown").textContent = seconds + " 秒后重试 · " + (attempt + 1) + "/" + backoff.length;
      run.timer = setTimeout(tick, 1000);
    }
    tick();
  }

  function start() {
    if (active) return;
    el("retry").hidden = true;
    el("countdown").textContent = "";
    el("title").textContent = "正在检查部署文件";
    el("subtitle").textContent = "浏览器将从 GitHub 读取三个公开文件，检查通过后自动前往 Cloudflare。";
    active = { requests: new Set() };
    round(active, checks, 0);
  }

  el("retry").addEventListener("click", () => {
    if (!active) start();
    else if (!el("retry").hidden) active.next?.();
  });
  window.addEventListener("pagehide", () => {
    const run = active;
    active = null;
    if (!run) return;
    clearTimeout(run.timer);
    for (const controller of run.requests) controller.abort();
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) start();
  });
  start();
})();
