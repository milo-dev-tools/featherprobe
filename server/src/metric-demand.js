// Subscription state belongs to the authenticated browser socket, never to a
// saved node preference. Attachments survive Durable Object hibernation.
export function syncMetricDemand(hub, { agent, exclude } = {}) {
  let visible = false;
  const detailed = new Set();
  const now = Date.now();
  for (const browser of hub.ctx.getWebSockets("browser")) {
    if (browser === exclude || browser.readyState !== 1) continue;
    const att = browser.deserializeAttachment();
    if (!(att?.expires > now) || att.visible === false) continue;
    visible = true;
    if (att.detail) detailed.add(att.detail);
  }
  for (const ws of agent ? [agent] : hub.ctx.getWebSockets("agent")) {
    if (ws.readyState !== 1) continue;
    const att = ws.deserializeAttachment();
    if (!att?.adaptive) continue;
    const mode = detailed.has(att.server_id) ? "detail" : visible ? "overview" : "idle";
    const { threshold } = hub.alertConfig();
    if (att.demand === mode && att.threshold === threshold) continue;
    try {
      ws.send(JSON.stringify({ type: "metric_demand", mode, threshold }));
      ws.serializeAttachment({ ...att, demand: mode, threshold });
    } catch {
      // Do not leave an idle sampler on a stale alarm threshold.
      try { ws.close(1011, "resync metrics"); } catch { /* already gone */ }
    }
  }
}

export function updateMetricView(hub, ws, att, msg) {
  const { visible, detail } = msg;
  if (typeof visible !== "boolean" ||
      (detail !== null && (typeof detail !== "string" || !/^srv_[a-z0-9]{1,64}$/.test(detail)))) return;
  const target = visible ? detail : null;
  if (visible === att.visible && target === att.detail) return;
  ws.serializeAttachment({ ...att, visible, detail: target });
  syncMetricDemand(hub);
}
