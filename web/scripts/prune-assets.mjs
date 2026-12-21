// Remove stale hashed bundles from server/public/assets, keeping only the
// files referenced by the freshly built index.html.
import { readdirSync, readFileSync, unlinkSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const pub = join(dirname(fileURLToPath(import.meta.url)), "../../server/public");
const html = readFileSync(join(pub, "index.html"), "utf8");
const keep = new Set([...html.matchAll(/assets\/([\w.-]+)/g)].map((m) => m[1]));
const dir = join(pub, "assets");
if (existsSync(dir)) {
  for (const f of readdirSync(dir)) {
    if (!keep.has(f)) { unlinkSync(join(dir, f)); console.log("pruned", f); }
  }
}
