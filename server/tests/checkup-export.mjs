// Offline only. The text export runs under Node. The two canvas formats
// exercise real file downloads when Playwright and Chrome are available.
import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFile} from "node:fs/promises";
import vm from "node:vm";

const source=await readFile(new URL("../public/checkup-export.js",import.meta.url),"utf8");
const sample={
  createdAt:Date.UTC(2026,11,24,2,40),
  address:"private-server", report:{name:"raw-process"},
  sections:[{title:"系统性能诊断",node:"private-node",items:[
    ["CPU 使用率","18.5%","hidden-more"],
    ["内存","1.6 GiB / 4 GiB"],
  ]},{title:"媒体与 AI",items:[["地区","新加坡 · SG"]]}],
};

function local() {
  let saved,filename,revoked;
  const panel=vm.createContext({
    Blob,setTimeout:fn=>fn(),
    URL:{createObjectURL(blob){ saved=blob; return "blob:local"; },revokeObjectURL(url){ revoked=url; }},
    document:{createElement(tag){
      assert.equal(tag,"a");
      return {click(){ filename=this.download; }};
    }},
  });
  const api=vm.runInContext(source+"\ncheckupExport",panel);
  return {api,output:()=>({saved,filename,revoked})};
}

test("preview and Markdown share reviewed fields and ignore other metadata",async()=>{
  const {api,output}=local();
  const view=api.preview(sample);
  assert.match(view,/^<article class="cu-paper"><header><strong>一键验机报告<\/strong><time>/);
  await api.download(sample,"md");
  const {saved,filename,revoked}=output();
  assert.equal(revoked,"blob:local");
  assert.match(filename,/^featherprobe-checkup-\d{8}-\d{4}\.md$/);
  assert.equal(saved.type,"text/markdown;charset=utf-8");
  const md=await saved.text();
  for (const text of [view,md]) {
    for (const term of ["系统性能诊断","CPU 使用率","18.5%","1.6 GiB / 4 GiB","媒体与 AI","新加坡 · SG","脱敏报告"])
      assert.ok(text.includes(term),term);
    assert.doesNotMatch(text,/private-|raw-process|hidden-more/);
  }
  assert.equal((md.match(/^## /gm)||[]).length,2);
  assert.match(md,/\| CPU 使用率 \| 18.5% \|/);
});

test("treats HTML, Markdown, control characters and links as plain text",async()=>{
  const {api,output}=local();
  const payload={...sample,sections:[{title:"<svg onload=fail()>&",items:[
    ["| injected | \n## heading","![img](https://e.invalid/img)\n\u202e<script>fail()</script>"],
    ["backticks","\u0060code\u0060\\|www.example.org"],
  ]}]};
  const html=api.preview(payload);
  assert.doesNotMatch(html,/<svg|<script|\u202e/);
  assert.match(html,/&lt;svg onload=fail\(\)&gt;&amp;/);
  await api.download(payload,"md");
  const md=await output().saved.text();
  assert.doesNotMatch(md,/<svg|<script|!\[|https:|www\.|\u202e|\u0060|^## heading/m);
  for (const row of md.split("\n").filter(s=>s.startsWith("|"))) assert.equal(row.split("|").length,4);
});

test("empty, malformed, excessive and unsupported exports never start downloads",async()=>{
  const {api,output}=local();
  for (const snapshot of [null,{}, {...sample,createdAt:NaN},{...sample,sections:[]},
    {...sample,sections:[{title:"x",items:[["",{}],[" ",42],["x"," "]]}]}]) {
    assert.equal(api.preview(snapshot),"");
    for (const type of ["md","png","pdf"]) await assert.rejects(api.download(snapshot,type),/empty_report/);
  }
  await assert.rejects(api.download(sample,"html"),/export_failed/);
  for (const sections of [Array(25).fill(sample.sections[0]),
    [{title:"x",items:Array(301).fill(["key","value"])}],
    [{title:"x",items:[["k","文".repeat(1025)]]}]])
    await assert.rejects(api.download({...sample,sections},"pdf"),/report_too_large/);
  assert.equal(output().saved,undefined);
});

// Walk every xref entry using byte offsets, not substring searches through
// JPEG bytes. Resolve page resources and image stream lengths independently.
function checkPdf(bytes) {
  const text=bytes.toString("latin1");
  assert.ok(text.startsWith("%PDF-1.4\n"));
  const offset=Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)[1]);
  const [xref,count,,...entries]=text.slice(offset).split("\n");
  assert.equal(xref,"xref");
  const objects=Number(count.slice(2));
  assert.match(entries[objects-1],/^trailer/);
  const offsets=entries.slice(0,objects-1).map(s=>Number(s.slice(0,10)));
  for (const [i,o] of offsets.entries()) assert.ok(text.startsWith(i+1+" 0 obj\n",o));
  const pages=Number(/\/Count (\d+) /.exec(text.slice(offsets[1],offsets[2]))[1]);
  assert.equal(objects,pages*3+3);
  for (let index=0;index<pages;index++) {
    const [page,content,image]=offsets.slice(2+index*3);
    const pageObject=text.slice(page,content);
    assert.ok(pageObject.includes("/Contents "+(4+index*3)+" 0 R"));
    assert.ok(pageObject.includes("/Sheet "+(5+index*3)+" 0 R"));
    assert.ok(pageObject.includes("/MediaBox [0 0 595 842]"));
    assert.match(text.slice(content,image),/\/Sheet Do/);
    const start=text.indexOf("stream\n",image)+7;
    const header=text.slice(image,start);
    assert.match(header,/\/Width 1600 \/Height 2264/);
    assert.match(header,/\/Filter \/DCTDecode/);
    const size=Number(/\/Length (\d+)/.exec(header)[1]);
    assert.equal(bytes.readUInt16BE(start),0xffd8);
    assert.equal(bytes.readUInt16BE(start+size-2),0xffd9);
    assert.ok(text.startsWith("\nendstream\nendobj",start+size));
  }
  return pages;
}

let chromium;
try { ({chromium}=createRequire(import.meta.url)("playwright-core")); }
catch (e) { if (e.code!=="MODULE_NOT_FOUND") throw e; }

test("offline Chrome creates real Markdown, long PNG and multipage PDF with complete rows",{
  skip:!chromium && "Requires Chrome and playwright-core",
},async t=>{
  const browser=await chromium.launch({channel:"chrome"});
  t.after(()=>browser.close());
  const context=await browser.newContext({offline:true});
  const page=await context.newPage();
  page.setDefaultTimeout(8000);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    errors.push(route.request().url());
    return route.abort();
  });
  await page.addScriptTag({content:source});
  await page.evaluate(()=>{
    window.drawn=[];
    const original=CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText=function(text,x,y,...rest) {
      const {a,d}=this.getTransform();
      const width=this.measureText(text).width;
      const right=this.textAlign==="right" ? x : x+width;
      if (right*a>this.canvas.width+1 || y*d>this.canvas.height || x<0 || y<1) throw Error("clipped text");
      window.drawn.push(text);
      original.call(this,text,x,y,...rest);
    };
  });
  const long=structuredClone(sample);
  const items=long.sections[0].items;
  items.push(["长文本",("本项为中文与 English 一起换行的检测内容。").repeat(9)]);
  for (let i=0;i<48;i++) items.push(["测量项目 "+i,"值 "+i+" · "+i+" ms"]);
  async function download(snapshot,format) {
    await page.evaluate(()=>window.drawn.length=0);
    const [file]=await Promise.all([
      page.waitForEvent("download"),
      page.evaluate(({snapshot,format})=>checkupExport.download(snapshot,format),{snapshot,format}),
    ]);
    assert.equal(await file.failure(),null);
    assert.ok(file.suggestedFilename().endsWith("."+format));
    return readFile(await file.path());
  }
  const md=(await download(sample,"md")).toString();
  assert.match(md,/一键验机报告/);
  const png=await download(long,"png");
  assert.equal(png.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
  assert.equal(width,1600);
  assert.ok(height>width*2 && height<=16384 && width*height<=16000000);
  const rows=await page.evaluate(()=>window.drawn);
  assert.ok(rows.includes("系统性能诊断"));
  assert.equal(checkPdf(await download(sample,"pdf")),1);
  const pages=checkPdf(await download(long,"pdf"));
  assert.ok(pages>=3);
  const printed=await page.evaluate(()=>window.drawn);
  for (const list of [rows,printed]) {
    assert.doesNotMatch(list.join("\n"),/private-|hidden-more|raw-process/);
    assert.deepEqual(list.filter(x=>x.startsWith("测量项目 ")),items.slice(3).map(([k])=>k));
    assert.ok(list.includes("新加坡 · SG"));
  }
  assert.equal(printed.filter(x=>x==="一键验机报告").length,pages);
  assert.ok(printed.filter(x=>x==="系统性能诊断").length>=2);
  const allText="文".repeat(1024);
  const extreme={...sample,sections:[{title:"换页测试",items:[["完整内容",allText]]}]};
  // Font widths vary by operating system. Every character must survive
  // even when this single result cannot fit on one page.
  assert.ok(checkPdf(await download(extreme,"pdf"))>=1);
  const fragments=await page.evaluate(()=>window.drawn.filter(s=>/^文+$/.test(s)));
  assert.equal(fragments.join(""),allText);
  assert.equal(await page.evaluate(async()=>{
    const items=Array.from({length:300},()=>["数据","W".repeat(100)]);
    try {
      await checkupExport.download({createdAt:Date.now(),sections:[{title:"长图上限",items}]},"png");
    } catch (e) { return e.message; }
  }),"report_too_large");
  assert.deepEqual(errors,[]);
});
