// A Worker subrequest can include CF-Worker, and a normal browser POST
// includes the panel's Origin. Send only from a local, opaque-origin frame.
(() => {
  let attempted = false;
  window.submitInstallStats = report => {
    if (attempted || !report || typeof report.install_hash !== "string" ||
        !/^[0-9a-f]{64}$/.test(report.install_hash) ||
        typeof report.version !== "string" || !/^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(report.version) ||
        !Number.isSafeInteger(report.installed_at) || report.installed_at <= 0) return;
    attempted = true;
    // Only these validated primitives are interpolated into the local frame.
    const {install_hash, installed_at, version} = report;
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.srcdoc = `<!doctype html><meta name="referrer" content="no-referrer">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; connect-src https://console.featherprobe.com">
      <script>
        fetch("https://console.featherprobe.com/api/install", {
          method:"POST", mode:"cors", credentials:"omit", redirect:"error",
          referrerPolicy:"no-referrer", cache:"no-store", signal:AbortSignal.timeout(5000),
          headers:{"content-type":"application/json"},
          body:JSON.stringify(${JSON.stringify({install_hash, installed_at, version})})
        }).catch(() => {});
      <\/script>`;
    document.body.append(frame);
    setTimeout(() => frame.remove(), 7000);
  };
})();
