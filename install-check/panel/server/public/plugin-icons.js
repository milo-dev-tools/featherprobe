"use strict";

// All artwork comes from this Worker. A plugin can never provide an image URL
// or inject inline SVG. The same code runs on the panel, public report and console.
const pluginArtwork = (() => {
  const official = new Set(["media","backtrace","benchmark","docker","ipquality","load","security","trace"]);
  const symbols = new Set(["activity","network","globe","cpu","hard-drive","server","gauge","puzzle"]);
  const defaults = {network:"globe", system:"server", media:"play", tools:"puzzle", benchmark:"gauge"};
  function source(p) {
    const slug = typeof p.id === "string" && p.id.startsWith("featherprobe-") && p.id.slice("featherprobe-".length);
    if (official.has(slug)) return "/plugins/"+slug+"/icon.svg";
    if (typeof p.icon_sha256 === "string" && /^[a-f0-9]{64}$/.test(p.icon_sha256))
      return "/api/plugin-icons/"+p.icon_sha256+".svg";
    return "";
  }
  function render(p, size = 40, selected) {
    const src = source(p);
    const key = selected ?? p.icon ?? p.metadata?.icon;
    const fallback = Object.hasOwn(defaults,p.category) ? defaults[p.category] : "puzzle";
    const symbol = !key || key === "puzzle" ? fallback : key === "media" ? "play" : symbols.has(key) ? key : "puzzle";
    const px = Number.isInteger(size) && size >= 16 && size <= 96 ? size : 40;
    const image = src ? `<img alt="" width="${px}" height="${px}" src="${src}" referrerpolicy="no-referrer">` : "";
    return `<span class="np-logo np-${symbol}" aria-hidden="true">${image}<svg width="${px}" height="${px}" viewBox="-9 -9 42 42" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><use href="/vendor/panel-icons.svg#i-${symbol}" x="0" y="0" width="24" height="24"/></svg></span>`;
  }
  // Keep the local symbol available even if the image is withdrawn or cannot decode.
  if (typeof document !== "undefined") document.addEventListener("error", event => {
    if (event.target?.matches?.(".np-logo > img")) event.target.remove();
  },true);
  return {render};
})();
