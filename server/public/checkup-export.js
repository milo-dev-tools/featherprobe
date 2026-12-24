// The report boundary is the reviewed snapshot, never the live node, full
// plugin results or rendered panel. All formats use exactly these text cells.
const checkupExport = (() => {
  const title = "一键验机报告", footer = "FeatherProbe · 脱敏报告";
  const tooLarge = () => { throw Error("report_too_large"); };
  function prepare(snapshot) {
    if (!Array.isArray(snapshot?.sections) || !Number.isSafeInteger(snapshot.createdAt)) return null;
    const date = new Date(snapshot.createdAt);
    if (!Number.isFinite(date.getTime())) return null;
    const two = n => String(n).padStart(2,"0");
    const time = date.getFullYear()+"-"+two(date.getMonth()+1)+"-"+two(date.getDate())+
      " "+two(date.getHours())+":"+two(date.getMinutes());
    const clean = (value,limit) => {
      if (typeof value!=="string") return "";
      if (value.length>limit) tooLarge();
      return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]+/g," ").trim();
    };
    if (snapshot.sections.length>24) tooLarge();
    let count=0;
    const sections=[];
    for (const part of snapshot.sections) {
      const heading = clean(part?.title,128);
      if (!heading || !Array.isArray(part.items)) continue;
      count+=part.items.length;
      if (count>300) tooLarge();
      const items=[];
      for (const pair of part.items) {
        if (!Array.isArray(pair)) continue;
        const key=clean(pair[0],128), value=clean(pair[1],1024);
        if (key && value) items.push([key,value]);
      }
      if (items.length) sections.push({heading,items});
    }
    return sections.length ? {time,sections} : null;
  }

  const html = s => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
  function preview(snapshot) {
    const doc=prepare(snapshot);
    if (!doc) return "";
    return `<article class="cu-paper"><header><strong>${title}</strong><time>${doc.time}</time></header>`+
      doc.sections.map(({heading,items})=>`<section><h4>${html(heading)}</h4><dl>`+
        items.map(([k,v])=>`<div><dt>${html(k)}</dt><dd>${html(v)}</dd></div>`).join("")+
        "</dl></section>").join("")+`<footer>${footer}</footer></article>`;
  }

  function markdown(doc) {
    // Character references keep cell text literal in Markdown tables, even
    // when a label contains pipes, image syntax, code ticks or a link.
    const literal = s => s.replace(/[&<>\\|`[\]*_~!#:@]/g,c=>"&#"+c.charCodeAt(0)+";")
      .replace(/\bwww\./gi,m=>m.slice(0,3)+"&#46;");
    const lines=["# "+title,"",doc.time,""];
    for (const {heading,items} of doc.sections) {
      lines.push("## "+literal(heading),"","| 项目 | 结果 |","| --- | --- |");
      for (const [k,v] of items) lines.push("| "+literal(k)+" | "+literal(v)+" |");
      lines.push("");
    }
    return new Blob([lines.join("\n"),"\n",footer,"\n"],{type:"text/markdown;charset=utf-8"});
  }

  const width=800, pageHeight=1132, top=122, bottom=78, line=24;
  const family='-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const sectionFont="600 18px "+family, labelFont="400 16px "+family, valueFont="500 16px "+family;
  const ink="#171a21", muted="#666d7a", accent="#262b36";
  const segmenter=typeof Intl.Segmenter==="function" ? new Intl.Segmenter("zh") : null;
  function wrap(ctx,text,font,space) {
    ctx.font=font;
    if (ctx.measureText(text).width<=space) return [text];
    const glyphs=segmenter ? Array.from(segmenter.segment(text),s=>s.segment) : Array.from(text);
    const lines=[];
    let buffer="";
    for (const glyph of glyphs) {
      if (buffer && ctx.measureText(buffer+glyph).width>space) {
        // Keep short Latin words and numeric units together where possible.
        const i=buffer.lastIndexOf(" ")+1;
        const split=i>buffer.length*.65 ? i : buffer.length;
        lines.push(buffer.slice(0,split).trimEnd());
        buffer=buffer.slice(split);
      }
      buffer+=glyph;
    }
    if (buffer.trim()) lines.push(buffer.trimEnd());
    return lines;
  }

  // Measure before allocating the output canvases. Keep each row together
  // and repeat a section heading when its rows continue on a new PDF page.
  function layout(doc,paged) {
    const ctx=document.createElement("canvas").getContext("2d");
    if (!ctx) throw Error("export_failed");
    const pages=[];
    const limit=paged ? pageHeight-bottom : 16384-bottom;
    function newPage() {
      if (pages.length >= (paged ? 32 : 1)) tooLarge();
      const sheet={rows:[],y:top};
      pages.push(sheet);
      return sheet;
    }
    let sheet=newPage();
    for (const [i,part] of doc.sections.entries()) {
      const heading=wrap(ctx,part.heading,sectionFont,620);
      const h=heading.length*line+20;
      let first=true;
      for (const [key,value] of part.items) {
        const left=wrap(ctx,key,labelFont,194), right=wrap(ctx,value,valueFont,450);
        // Move whole rows whenever they fit. If a single long result exceeds
        // a full page, break only between complete, pre-measured lines.
        const lines=Math.max(left.length,right.length);
        const capacity=Math.floor((limit-top-h-18)/line);
        if (capacity<1) tooLarge();
        for (let n=0;n<lines;n+=capacity) {
          const size=Math.min(lines-n,capacity)*line+18;
          if (sheet.rows.length && sheet.y+(first?h+18:0)+size>limit) {
            sheet=newPage();
            first=true;
          }
          if (first) {
            if (sheet.rows.length) sheet.y+=18;
            sheet.rows.push({heading,index:i+1,y:sheet.y,h});
            sheet.y+=h;
            first=false;
          }
          sheet.rows.push({left:left.slice(n,n+capacity),
            right:right.slice(n,n+capacity),y:sheet.y,h:size});
          sheet.y+=size;
        }
      }
    }
    return pages;
  }

  function draw(doc,sheet,index,total,paged) {
    const height=paged ? pageHeight : sheet.y+bottom;
    // Keep the long image below 16 megapixels, including on mobile Safari.
    const scale=Math.min(2,16384/height,Math.sqrt(16000000/(width*height)));
    const canvas=document.createElement("canvas");
    canvas.width=Math.floor(width*scale);
    canvas.height=Math.floor(height*scale);
    const c=canvas.getContext("2d",{alpha:false});
    if (!c) throw Error("export_failed");
    c.scale(canvas.width/width,canvas.height/height);
    const box=(x,y,w,h,color)=>{
      c.fillStyle=color;
      c.fillRect(x,y,w,h);
    };
    const text=(s,x,y,font,color,align="left")=>{
      c.fillStyle=color;
      c.font=font;
      c.textAlign=align;
      c.fillText(s,x,y);
    };
    box(0,0,width,height,"#fff");
    box(0,0,width,6,accent);
    text("FeatherProbe",48,50,"600 17px "+family,accent);
    text(title,46,92,"700 31px "+family,ink);
    text(doc.time,752,90,labelFont,muted,"right");
    for (const row of sheet.rows) {
      if (row.heading) {
        box(48,row.y,704,row.h,"#eeefff");
        box(48,row.y,4,row.h,accent);
        text(String(row.index).padStart(2,"0"),68,row.y+29,sectionFont,accent);
        row.heading.forEach((s,i)=>text(s,110,row.y+29+i*line,sectionFont,ink));
      } else {
        row.left.forEach((s,i)=>text(s,68,row.y+27+i*line,labelFont,muted));
        row.right.forEach((s,i)=>text(s,282,row.y+27+i*line,valueFont,ink));
        box(48,row.y+row.h-1,704,1,"#e3e7ef");
      }
    }
    text(footer,48,height-32,"400 14px "+family,muted);
    if (paged) text(index+1+" / "+total,752,height-32,"500 14px "+family,muted,"right");
    return canvas;
  }

  async function raster(canvas,type) {
    try {
      const blob=await new Promise(resolve=>canvas.toBlob(resolve,type,.95));
      if (!blob || blob.type!==type) throw Error("export_failed");
      return blob;
    } finally {
      canvas.width=canvas.height=0;
    }
  }

  // One embedded JPEG per A4 page, with no external fonts, annotations or
  // active content. Byte offsets include the raw image bytes, not base64.
  async function pdf(doc) {
    const pages=layout(doc,true);
    const chunks=[], offsets=[0];
    let length=0;
    function write(data) {
      chunks.push(data);
      length+=typeof data==="string" ? data.length : data.size; // ASCII or Blob
    }
    function object(content,stream) {
      const id=offsets.length;
      offsets.push(length);
      write(id+" 0 obj\n"+content+"\n");
      if (stream) {
        write("stream\n");
        write(stream);
        write("\nendstream\n");
      }
      write("endobj\n");
    }
    write("%PDF-1.4\n");
    object("<< /Type /Catalog /Pages 2 0 R >>");
    const kids=pages.map((_,i)=>(3+i*3)+" 0 R").join(" ");
    object(`<< /Type /Pages /Count ${pages.length} /Kids [${kids}] >>`);
    const commands="q\n595 0 0 842 0 0 cm\n/Sheet Do\nQ";
    for (const [i,page] of pages.entries()) {
      const canvas=draw(doc,page,i,pages.length,true);
      const {width:w,height:h}=canvas;
      const image=await raster(canvas,"image/jpeg");
      const id=offsets.length;
      object("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] "+
        `/Resources << /XObject << /Sheet ${id+2} 0 R >> >> /Contents ${id+1} 0 R >>`);
      object(`<< /Length ${commands.length} >>`,commands);
      object(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB `+
        `/BitsPerComponent 8 /Filter /DCTDecode /Length ${image.size} >>`,image);
    }
    const xref=length;
    write("xref\n0 "+offsets.length+"\n0000000000 65535 f \n");
    for (const offset of offsets.slice(1)) write(String(offset).padStart(10,"0")+" 00000 n \n");
    write(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(chunks,{type:"application/pdf"});
  }

  async function download(snapshot,format) {
    const doc=prepare(snapshot);
    if (!doc) throw Error("empty_report");
    let blob;
    if (format==="md") blob=markdown(doc);
    else if (format==="pdf") blob=await pdf(doc);
    else if (format==="png") blob=await raster(draw(doc,layout(doc,false)[0],0,1,false),"image/png");
    else throw Error("export_failed");
    const link=document.createElement("a");
    link.href=URL.createObjectURL(blob);
    link.download="featherprobe-checkup-"+doc.time.replace(/[-:]/g,"").replace(" ","-")+"."+format;
    try { link.click(); }
    finally { setTimeout(()=>URL.revokeObjectURL(link.href),1000); }
  }
  return {preview,download};
})();
