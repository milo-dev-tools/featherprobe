// Compare actual computed pairs under each entry point's stylesheet cascade.
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFileSync} from "node:fs";
import {dirname,join} from "node:path";

const read = path => readFileSync(new URL("../"+path,import.meta.url),"utf8");
const palette = read("public/capsules.css");
const sheets = file => [...read(file).matchAll(/rel="stylesheet" href="\/([^"]+\.css)"/g)].map(m=>m[1]);
test("panel and public report use the same capsule palette",()=>{
  for(const file of ["public/index.html","public/share.html"])
    assert.ok(sheets(file).includes("capsules.css"),file);
});

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (e) { if(e.code!=="MODULE_NOT_FOUND")throw e; }

test("light and dark capsules match the design sheet and keep text contrast",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const b=await chromium.launch({channel:"chrome"});
  t.after(()=>b.close());
  const guide=await b.newPage();
  await guide.goto(new URL("../../docs/capsules.html",import.meta.url).href);
  assert.equal(await guide.locator(".low").count(),0);
  const expected=await guide.locator("section").evaluateAll(sections=>sections.map(section=>
    Object.fromEntries([...section.querySelectorAll("li [data-pill]:first-child")].map(el=>{
      const css=getComputedStyle(el);
      return [el.dataset.pill,[css.color,css.backgroundColor]];
    }))));
  assert.equal(expected.length,2);
  const cases=[
    ["public/index.html",`
      <button class="pill active"></button><button class="pill"></button>
      <span class="status online"></span><span class="status offline"></span><span class="status alert"></span>
      <span class="nav-item active"><span class="nav-badge warn"></span></span>
      <span class="audit-badge" data-status="success"></span><span class="audit-badge" data-status="denied"></span>
      <span class="pref-badge is-on"></span><span class="ps-version"></span><span class="ps-featured"></span>
      <span class="ps-online ps-down"></span><span class="pr-restricted"><span class="pr-tag"></span></span>
      <span class="ps-categories"><button class="ps-button" aria-pressed="true"></button></span>
      <span id="pr-state" data-pill="info"></span>`,
      "selected idle success danger warning warning success danger success neutral accent danger warning selected info"],
    ["public/share.html",`
      <span class="badge green"></span><span class="badge red"></span><span class="badge gold"></span>
      <span class="network pr-net pr-net-main"></span><span class="filters"><button aria-pressed="true"></button></span>`,
      "success danger warning info selected"],
  ];
  for(const [file,html,tones] of cases) {
    const page=await b.newPage();
    const css=sheets(file).filter(s=>!s.startsWith("vendor/")).map(s=>s==="capsules.css"?palette:read(join(dirname(file),s))).join("\n");
    for(const [i,mode] of ["light","dark"].entries()){
      assert.equal(Object.keys(expected[i]).length,8);
      await page.emulateMedia({colorScheme:mode});
      await page.setContent('<!doctype html><html class="'+(i && file==="public/index.html"?"dark":"")+'"><style>'+css+'</style><body>'+html+'</body></html>');
      const pairs=await page.locator("body :empty").evaluateAll(elements=>elements.map(el=>{
        const css=getComputedStyle(el);
        return [css.color,css.backgroundColor];
      }));
      assert.deepEqual(pairs,tones.split(" ").map(tone=>expected[i][tone]),file+" "+mode);
    }
  }
});
