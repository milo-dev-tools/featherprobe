// Consumer-side validation. Keep the console out of the panel's bundle.
// A feed contains at most two ad slots, one notice and two release notices.
import {active, content, published} from "./project-contract.js";

const LIMIT = 5;
const IMAGE_LIMIT = 192 * 1024;
const revisionPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function imagePath(revision) {
  return typeof revision === "string" && revisionPattern.test(revision) ? "/api/ad-images/" + revision : null;
}

function parseItem(raw) {
  if (!imagePath(raw?.revision) || (raw.enabled !== undefined && raw.enabled !== true) ||
      (raw.text != null && typeof raw.text !== "string"))
    throw Error("invalid item");
  const item = {...content(raw), revision:raw.revision, enabled:true};
  if (item.kind === "ad") {
    const {duration = 6, sort_order = 0} = raw;
    if (!Number.isInteger(duration) || duration < 3 || duration > 60 ||
        !Number.isInteger(sort_order) || sort_order < 0 || sort_order > 9999)
      throw Error("invalid slide");
    item.duration = duration;
    item.sort_order = sort_order;
    // A bad/missing image does not disable the text or the rest of the carousel.
    if (raw.image === imagePath(item.revision)) item.image = imagePath(item.revision);
  }
  return item;
}

// Keep individual slides flat in the cache. A first slide expiring must not
// hide a sibling. Only the original slot head may contribute additional slides.
export function parseFeed(feed) {
  if (!Array.isArray(feed?.entries) || feed.entries.length > 5) throw Error("invalid feed");
  const items = [], seen = new Set(), slots = new Set();
  function add(raw) {
    let item;
    try { item = parseItem(raw); } catch { return; }
    if (seen.has(item.revision)) return;
    seen.add(item.revision);
    items.push(item);
  }
  for (const first of feed.entries) {
    if (first?.kind !== "ad") { add(first); continue; }
    if (!["overview","plugins"].includes(first.target) || slots.has(first.target)) continue;
    slots.add(first.target);
    add(first);
    if (!Array.isArray(first.slides)) continue;
    for (const slide of first.slides.slice(0,LIMIT-1)) {
      if (slide?.kind === "ad" && slide.target === first.target && !("slides" in slide)) add(slide);
    }
  }
  if (feed.entries.length && !items.length) throw Error("invalid feed");
  return items;
}

export function visibleFeed(items, now) {
  const entries = published(items.filter(i => i.kind !== "ad"), now);
  for (const slot of ["overview", "plugins"]) {
    // Sort order, including ties, is authoritative on the console.
    const [head, ...slides] = items.filter(i => i.kind === "ad" && i.target === slot && active(i, now));
    if (head) entries.push(slides.length ? {...head, slides} : head);
  }
  return entries;
}

// Validate SOI/EOI, segment boundaries and the frame dimensions before
// handing compressed data to the browser. The browser handles decode errors.
function jpeg(bytes) {
  if (bytes[0] !== 255 || bytes[1] !== 216 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return false;
  const u16 = i => bytes[i] * 256 + bytes[i+1];
  let sized = false;
  for (let i=2; i+4<bytes.length;) {
    if (bytes[i++] !== 255) return false;
    const marker = bytes[i++], length = u16(i);
    if (length < 2 || i + length > bytes.length-2) return false;
    if (marker === 0xc0 || marker === 0xc2) {
      if (sized || length < 11) return false;
      const height = u16(i+3), width = u16(i+5);
      if (!width || width > 1600 || !height || height > 800) return false;
      sized = true;
    }
    if (marker === 0xda) return sized && i + length < bytes.length-2;
    i += length;
  }
  return false;
}

export async function downloadImage(origin, revision) {
  // Never accept a URL, headers or credentials from the browser or the feed.
  const path = imagePath(revision);
  if (!path) return null;
  const res = await fetch(origin + path, {
    method:"GET", redirect:"manual", signal:AbortSignal.timeout(4000),
    headers:{Accept:"image/jpeg", "Accept-Encoding":"identity"},
  });
  const declared = res.headers.get("content-length");
  if (res.status !== 200 || !res.body || res.redirected ||
      res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "image/jpeg" ||
      (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > IMAGE_LIMIT))) {
    await res.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(declared === null ? IMAGE_LIMIT : Number(declared));
  const reader = res.body.getReader();
  let offset = 0;
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    if (offset + value.byteLength > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value,offset);
    offset += value.byteLength;
  }
  if (declared !== null && offset !== bytes.length) return null;
  const image = bytes.subarray(0,offset);
  return jpeg(image) ? image : null;
}
