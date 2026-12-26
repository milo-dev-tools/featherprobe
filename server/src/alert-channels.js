export function alertChannels(hub) {
  const config = hub.alertConfig();
  return {
    telegram: !!(config.tg_enabled && config.tg_bot_token && config.tg_chat_id),
    webhook: !!(config.webhook_enabled && config.webhook_url),
  };
}
