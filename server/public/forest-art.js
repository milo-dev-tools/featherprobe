// A single static landscape and at most one canvas per visible server. The same
// seed keeps individual trees, shadows and patches of grass still on refresh.
export function seedFor(text) {
  let hash = 2166136261;
  for (const ch of text) hash = Math.imul(hash ^ ch.codePointAt(0), 16777619);
  return hash >>> 0;
}

// The terrain stays put across the year. Each depth plane has its own colours
// so snow, autumn grass and reflections share the same light.
const scenery = {
  spring: {
    sky:["#abddf3","#ffe4e6","#ffefcd"], sun:"#fffada", glow:"#ffebc1ef",
    far:["#bcbddd","#e7d4e1"], near:["#91b2c6","#c7d5df"], haze:"#ffeedeb0",
    hills:["#85b8ba","#6aa99b","#7fb596","#b5d392"], lake:["#a6dfde","#79c9cf"],
    bank:["#bfdf86","#8bcf83"], ground:["#daee90","#b8df81","#84c983","#5faa78"],
    trail:["#a2b97191","#f7e6bb","#f3dbad","#ddbc88"],
    grass:["#5c974c88","#79b66299","#fff6c088","#55995d77","#bbdb6abb"],
    brush:["#5f9f68","#8ec55b","#4d9e6a","#77bb66"], tips:["#9cd85d","#d5ec80","#52a261"],
    flecks:["#fffba750","#5aa34f50","#dcffb76b","#83bd6160"], flowers:["#ff98b6","#ffdfeb","#fffef3","#ffb7ca","#ffe374"],
  },
  summer: {
    sky:["#79cff5","#bfedfa","#ffface"], sun:"#ffffe2", glow:"#fff8c2ef",
    far:["#9fcbdf","#c0e0e4"], near:["#76b0c6","#b1d7d8"], haze:"#e6f4d7cc",
    hills:["#78b2ba","#569d92","#449675","#8fc284"], lake:["#8fdbd5","#4fbbb8"],
    bank:["#b9df67","#74b76f"], ground:["#c0e678","#9ad560","#65b665","#419465"],
    trail:["#94b05499","#ecdf9d","#f6db99","#e8bd7f"],
    grass:["#58864388","#7baa4799","#fff69988","#487f4777","#accb51bb"],
    brush:["#448b55","#63a552","#358664","#6aac48"], tips:["#97c954","#b2d454","#559944"],
    flecks:["#fff7a959","#60994743","#7bae4340","#edff966a"], flowers:["#fffef0","#fffef3","#ffc337","#fffbc6","#fba271"],
  },
  autumn: {
    sky:["#b2dbeb","#ffe3bc","#ffd392"], sun:"#fff7cf", glow:"#ffe393ed",
    far:["#c4b4bc","#e8c9bf"], near:["#a496ab","#dcb2a2"], haze:"#ffd89f99",
    hills:["#ad897e","#98796a","#b57943","#ebad50"], lake:["#b5cdc9","#84aeb1"],
    bank:["#efbf64","#e29343"], ground:["#f7d677","#f0bd55","#e59844","#ba673b"],
    trail:["#bf752a85","#f9e2ac","#f5d08d","#d7a268"],
    grass:["#af6a2ab0","#d5783099","#ffe29d88","#b75d3677","#f8c557bb"],
    brush:["#a0422a","#d65429","#a16239","#c47031"], tips:["#ef8b23","#ffc645","#d05c20"],
    flecks:["#ffffb563","#9d46152e","#c47e2a40","#ffe09c70"], flowers:["#fa8b28","#cb4923","#ffe7ab","#ee662b"],
  },
  winter: {
    sky:["#9bbcd9","#d9e4f5","#ffeddf"], sun:"#fffdfa", glow:"#ffede1ef",
    far:["#aabdd8","#d0dbef"], near:["#809fc3","#c6d6ec"], haze:"#e8efffc7",
    hills:["#93acc4","#7093ac","#4e7d96","#a3c2cc"], lake:["#8fbad5","#baddeb"],
    bank:["#f3f8ff","#bed5ec"], ground:["#f7faff","#e4f2fd","#cee3f6","#a8c6e3"],
    trail:["#8daccc83","#deebf4","#c5d8eb","#9dbad9"],
    grass:["#748d9e83","#a1bbd099","#fffefd","#8195b075","#ebeef7"],
    brush:["#45778a","#688eac","#346175","#6893ac"], tips:["#bcd8eb","#ebf7ff","#a5c1d9"],
    flecks:["#ffffffbe","#9abada42","#b4cbea57","#ffffff98"], flowers:["#ffffff"],
  },
};

function brush(canvas, width, height, seed, season) {
  const pal=scenery[season];
  const ratio = Math.min(2, devicePixelRatio || 1, Math.sqrt(5e6 / (width * height)));
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const c = canvas.getContext("2d");
  c.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  const rnd = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
  const pick = list => list[Math.floor(rnd() * list.length)];
  function oval(x,y,a,b,fill,tilt=0) {
    c.beginPath();
    c.ellipse(x,y,a,b,tilt,0,2*Math.PI);
    c.fillStyle = fill;
    c.fill();
  }
  function shape(fill, ...coords) {
    c.fillStyle = fill;
    c.beginPath();
    c.moveTo(coords[0],coords[1]);
    for (let i=2; i<coords.length; i+=2) c.lineTo(coords[i],coords[i+1]);
    c.closePath();
    c.fill();
  }
  function wash(y1,y2,...colors) {
    const g = c.createLinearGradient(0,y1,0,y2);
    colors.forEach((color,i)=>g.addColorStop(i / (colors.length-1),color));
    return g;
  }
  function meadow(x,y,size,bloom) {
    if (season==="winter") {
      oval(x,y,size*1.7,size*.13,"#7096be32");
      oval(x-size*.25,y-size*.18,size*1.6,size*.18,"#ffffffad");
      return;
    }
    const leaves=pal.grass;
    for (let i=-2;i<=2;i++) {
      const dx = i*size*.3;
      const dy = size*(.32+rnd()*.68);
      shape(pick(leaves), x+dx*.35,y, x+dx*1.5,y-dy, x+dx*.35+size*.22,y);
    }
    if (bloom && season==="autumn") {
      oval(x,y-size*.35,size*.52,size*.2,bloom,rnd()*2-1);
    } else if (bloom) {
      const fx=x-size*.22, fy=y-size;
      oval(fx,fy,size*.34,size*.23,bloom);
      oval(fx+.03*size,fy,.12*size,.11*size,"#ffbd45");
    }
  }
  return {c,rnd,pick,oval,shape,wash,meadow};
}

export function landscape(canvas,w,h,season="summer") {
  const pal=scenery[season], winter=season==="winter";
  const {c,rnd,pick,oval,shape,wash,meadow} = brush(canvas,w,h,8124,season);
  const u = Math.min(w/800,h/730);
  c.fillStyle = wash(0,h*.4,...pal.sky);
  c.fillRect(0,0,w,h);
  const sx = w*(w<640 ? .83 : .716), sy = Math.max(h*.177, w<640?165:102);
  const glow=c.createRadialGradient(sx,sy,0,sx,sy,h*.31);
  glow.addColorStop(0,pal.glow);
  glow.addColorStop(1,"#ffffde00");
  c.fillStyle=glow;
  c.fillRect(0,0,w,h*.5);
  oval(sx,sy,34*u,34*u,pal.sun);
  oval(sx,sy,40*u,40*u,pal.sun+"4a");

  // Wispy cloud banks. Leave the top of the sky clear for the controls.
  function cloud(x,y,s) {
    const g=wash(y-s*.28,y,"#fffef1dd","#fffff969");
    c.beginPath();
    c.moveTo(x-s,y);
    for (let i=-5;i<6;i++) {
      const p=x+i*s*.16, b=s*(1-Math.abs(i)/7)*(.14+rnd()*.19);
      c.bezierCurveTo(p-s*.14,y-b,p+s*.1,y-b*1.2,p+s*.17,y-b*.35);
    }
    c.quadraticCurveTo(x,y+s*.07,x-s,y);
    c.fillStyle=g;c.fill();
    for(let i=0;i<5;i++) oval(x+s*(rnd()-.5)*2,y+s*rnd()*.04,s*(rnd()*.24+.06),s*.008,"#fffff59e");
  }
  for(const [x,y,size] of [[.04,.25,.16],[.27,.21,.087],[.46,.126,.105],[.63,.265,.115],[.915,.207,.185],[.976,.108,.068]]) {
    cloud(w*x,h*y,Math.min(h*.26,w*size));
  }
  // A broken ridgeline with sunlit faces and caps.
  function ridge(x,y,r,depth,dark,light,snow) {
    const l=x-r, b=y+depth;
    const edge=sign=>{
      const pts=[x,y];
      for(let i=1;i<=36;i++) {
        const t=i/36;
        pts.push(x+r*t*sign,y+depth*(t*(1+.055*Math.sin(t*12))+rnd()*.038+.02*Math.sin(i*.81)));
      }
      return pts;
    };
    const reversePairs = pts => {
      const back=[];
      for(let i=pts.length-2;i>=0;i-=2) back.push(pts[i],pts[i+1]);
      return back;
    };
    const a=edge(-1),d=edge(1);
    shape(dark,...a,l,b+50,x+r,b+50,...reversePairs(d));
    const jag=[x,y];
    for(let i=1;i<=8;i++)jag.push(x+r*(i/8)*(.21+rnd()*.4),y+depth*i/8);
    shape(light,...d,x+r,b+12,x+r*.4,b+12,...reversePairs(jag));
    if (winter) {
      // Frost extends down the shaded side, with rocks breaking through.
      shape("#e6f0ffff",...a.slice(0,36),x-.22*r,y+.32*depth,x-.26*r,y+.51*depth,x-.04*r,y+.22*depth,
        x+.09*r,y+.47*depth,x+.08*r,y+.28*depth,x+.28*r,y+.44*depth,...reversePairs(d.slice(0,30)));
    }
    if (snow) {
      shape("#e8f5eee6",...a.slice(0,20),x-.11*r,y+.17*depth,x-.14*r,y+.3*depth,x-.03*r,y+.17*depth,x+.08*r,y+.24*depth,x+.02*r,y+.067*depth,x,y);
      shape("#fffef2",...d.slice(0,24),x+.16*r,y+.24*depth,x+.13*r,y+.32*depth,x+.06*r,y+.2*depth,x+.09*r,y+.33*depth,x,y);
    }
  }
  for (const x of [0,.26,.5,.67,.88,1]) ridge(w*x,h*(.225+rnd()*.08),w*.22,h*.2,...pal.far,winter);
  for (const [x,y,r] of [[.12,.255,.245],[.42,.282,.26],[.87,.227,.25],[.32,.216,.25],[.79,.263,.24]]) {
    const top=w<640?y+.055:y;
    ridge(w*x,h*top,w*r,h*(.455-top),...pal.near,true);
  }
  c.fillStyle=wash(h*.276,h*.46,pal.haze.slice(0,7)+"00",pal.haze);
  c.fillRect(0,h*.276,w,h*.23);

  // Successive hills are deliberately much fainter than the interactive trees.
  function hill(y,paint,roughness,trees) {
    const edge=x=>h*(y+roughness*(.52*Math.sin(x/w*10+y*45)-.74*Math.cos(x/w*6.28)));
    c.fillStyle=paint;
    c.beginPath();c.moveTo(0,h);
    for(let x=0;x<=w+2;x+=2) c.lineTo(x,edge(x));
    c.lineTo(w,h);c.fill();
    if(trees) for(let x=0;x<w;x+=Math.max(1,u*2.7)) {
      const t=(3+15*rnd())*trees*u, z=edge(x)+1;
      shape(paint,x-t*.29,z,x,z-t,x+t*.29,z);
    }
  }
  hill(.354,pal.hills[0],.032,.85);
  hill(.379,pal.hills[1],.034,1.4);
  hill(.398,wash(.36*h,.43*h,pal.hills[2],pal.hills[3]),.03,1.05);
  c.fillStyle=wash(.4*h,.51*h,...pal.lake);
  c.fillRect(0,h*.4,w,h*.21);
  for(let i=0;i<115;i++) oval(rnd()*w,h*(.402+rnd()*.07),u*(3+rnd()*30),.7,"#fffcdf80");
  hill(.432,wash(h*.42,h*.54,...pal.bank),.032,0);
  hill(.505,wash(h*.47,h,...pal.ground),.053,0);
  // A winding, sunlit trail sets the scale of the clearing.
  function path(t) {
    return w*(.54+.125*Math.sin(.12+t*5.1)+.042*Math.sin(10*t+1));
  }
  const start=.464;
  function side(t,sign) {
    return path(t)+sign*(w*(.004+.045*t*t)+u*rnd()*(2+4*t));
  }
  for (const [paint,s] of [[pal.trail[0],1.2],[wash(h*.45,h,...pal.trail.slice(1)),1]]) {
    c.beginPath();
    for(let i=0;i<=220;i++) c.lineTo(side(i/220,s),h*(start+i/220*.56));
    for(let i=220;i>=0;i--) c.lineTo(side(i/220,-s),h*(start+i/220*.56));
    c.fillStyle=paint;c.fill();
  }
  for(let i=0;i<480;i++) {
    const t=rnd(),x=path(t)+(rnd()-.5)*(w*(.008+.09*t*t));
    oval(x,h*(start+t*.56),u*(.6+4*t*rnd()),.35+t,pick(winter?pal.flecks:["#ffefa99c","#c7996661","#ffe4a6be"]));
  }
  const blades=pal.flecks, blooms=pal.flowers;
  const density=winter ? .35 : 1;
  for(let i=0;i<Math.min(4100,w*3)*density;i++) {
    const t=rnd(), x=rnd()*w, y=h*(t*.56+start);
    if(Math.abs(x-path(t)) < w*(.005+.043*t*t)) continue;
    const size=u*(1+t*9);
    if(rnd()<.82) oval(x,y,size*(.5+rnd()*2),size*(winter ? .09 : .2),pick(blades),rnd()*.3-.15);
    else meadow(x,y,size*(.6+rnd()*.75),rnd()<.26?pick(blooms):null);
  }
  // Clustered flowers and shrubs at the frame edges.
  for (const sign of [-1,1]) {
    const edge=sign===1?0:w;
    for (let i=0;i<42;i++) {
      const t=rnd(),x=edge+sign*t*t*w*.21,y=h*(.72+t*.25+rnd()*.11);
      const r=u*(12+rnd()*37)*(1-.55*t);
      for(let j=0;j<7;j++) oval(x+(rnd()-.5)*r*2,y+r*rnd(),r*.7,r*.64,pick(pal.brush));
      for(let j=0;j<27;j++) oval(x+(rnd()-.5)*r*2,y+r*(rnd()-.42),u*(2+rnd()*4),3*u,pick(pal.tips),rnd()*2);
      if (winter) {
        oval(x,y-r*.2,r*1.18,r*.41,"#d9edff",.09*sign);
        for(let j=-2;j<=2;j++) oval(x+j*r*.44,y-r*(.33+rnd()*.2),r*.48,r*.3,"#f8fdff");
      } else if (season==="spring") {
        for(let j=0;j<9;j++) blossom(oval,x+(rnd()-.5)*r*2,y+r*(rnd()-.38),u*(3+rnd()*5),pick(blooms));
      }
    }
    for (let i=0;i<(winter?14:90);i++) {
      const t=rnd(),x=edge+sign*t*w*.37,y=h*(.955-.075*(1-t)+.12*rnd());
      const size=(7+rnd()*16)*u;
      if (winter && t<.67) {
        // A few berry stems emerge along the snow-covered banks.
        for (const d of [-.5,.24,.62]) {
          const tx=x+d*size, ty=y-(.45+rnd())*size;
          c.beginPath(); c.moveTo(x,y); c.quadraticCurveTo(x,y-size*.44,tx,ty);
          c.strokeStyle="#526578"; c.lineWidth=1.6*u; c.stroke();
          oval(tx,ty,2.8*u,3.3*u,"#b94743");
          oval(tx-u,ty-u,2*u,1.3*u,"#ffd8c6");
        }
      }
      meadow(x,y,size,pick(blooms));
    }
  }
}

function blossom(oval,x,y,r,color) {
  for (let i=0;i<5;i++) {
    const a=i*2*Math.PI/5;
    oval(x+Math.cos(a)*r*.57,y+Math.sin(a)*r*.57,r*.53,r*.43,color,a);
  }
  oval(x,y,r*.31,r*.31,"#ffba43");
}

// Draw in local coordinates. The trunk stays rooted at (150,264), even when the
// canopy changes. Age controls size independently of the current leaf colour.
const palettes = {
  lime:  ["#215744","#338053","#499e48","#72b636","#a3d632","#d3e85c","#f2f49b"],
  jade:  ["#164d45","#177153","#28945d","#4bb151","#75ce5d","#acd960","#def390"],
  pine:  ["#124549","#12645b","#1f8865","#32a36f","#65c876","#a4db78","#ddf398"],
  bud:   ["#174e36","#287944","#43a751","#78c941","#afe452","#dbf380","#f6ffb2"],
  gold:  ["#71462c","#935627","#b97b23","#dea128","#fac43f","#ffe174","#fff0ac"],
  maple: ["#6e3925","#984226","#ba5430","#d87133","#f4983f","#ffc058","#ffdf8c"],
  frost: ["#203f56","#24566a","#2e7381","#3d9190","#62b4a2","#95ccc0","#c5efe0"],
  spruce:["#113950","#16536a","#1a7785","#419397","#61b4b5","#8ac4cc","#ceefec"],
  coral: ["#712425","#952f2e","#bd4031","#e55a2b","#fc8241","#ffac57","#ffdd94"],
  amber: ["#914724","#bd5921","#df7324","#f29b2e","#ffbf42","#ffdc74","#fff4a9"],
  quiet: ["#525f58","#69736c","#828979","#a3a794","#bdbfa2","#d5d6bb","#f2ead1"],
};

export function paintTree(canvas,seed,stage,condition,season="summer") {
  const {c,rnd,pick,shape,oval,wash,meadow}=brush(canvas,300,300,seed,season);
  const fir=seed%4===1, slim=seed%4===2;
  const sleeping=condition==="offline";
  const winter=season==="winter";
  const warning=season==="autumn" ? palettes.coral : palettes.amber;
  const leaves={
    spring:fir ? palettes.jade : palettes.bud,
    summer:fir ? palettes.pine : seed%2 ? palettes.jade : palettes.lime,
    autumn:fir ? palettes.pine : seed%2 ? palettes.maple : palettes.gold,
    winter:fir ? palettes.spruce : palettes.frost,
  };
  const p=sleeping ? palettes.quiet : condition==="alert" ? warning : leaves[season];
  const shadow=c.createRadialGradient(154,264,0,154,264,121);
  shadow.addColorStop(0,winter?"#3658879f":"#133d30a8");
  shadow.addColorStop(.67,winter?"#5681af59":"#285c353b");
  shadow.addColorStop(1,winter?"#619ad400":"#16472f00");
  c.save();c.translate(0,264);c.scale(1,.23);c.translate(0,-264);
  oval(154,264,121,121,shadow); c.restore();
  oval(148,265,62,8,"#355f374d");
  function branch(x,y,dx,dy,width) {
    const bend=dx*.25;
    c.lineCap="round";
    for (const [shade,a,offset] of [["#593b32",1,0],["#8d5534",.6,-.18],["#ce8b4c",.17,-.34]]) {
      c.strokeStyle=shade;c.lineWidth=width*a;
      c.beginPath();c.moveTo(x+offset*width,y);
      c.quadraticCurveTo(x+bend+offset*width,y+dy*.72,x+dx,y+dy);
      c.stroke();
    }
  }
  // Leaves are shaded in groups to keep each silhouette legible at small sizes.
  function crown(x,y,r,tone) {
    const color=wash(y-r,y+r,p[tone+2],p[tone+1],p[tone-1]);
    oval(x,y,r,r*.88,color);
    for(let i=0;i<16;i++) {
      const a=i*Math.PI/8;
      oval(x+Math.cos(a)*r*.82,y+Math.sin(a)*r*.75,r*(.22+rnd()*.18),r*(.2+rnd()*.17),color);
    }
    for(let i=0;i<96;i++) {
      const a=rnd()*6.283,l=Math.sqrt(rnd()),dx=Math.cos(a)*l,dy=Math.sin(a)*l;
      const size=r*(.05+rnd()*.115);
      const index=Math.max(0,Math.min(6,Math.floor(tone+1.3-dy*2.08-dx*.72+rnd()*1.5-.6)));
      oval(x+r*dx,y+r*dy*.89,size,size*.59,p[index],a+1);
    }
  }
  // Keep seasonal decorations independent of the seeded branch layout.
  function snow(x,y,r) {
    oval(x,y+r*.06,r*.94,r*.26,"#b8d7f3");
    oval(x+r*.08,y-r*.06,r*.91,r*.26,"#f4fbff");
    oval(x-r*.35,y-r*.21,r*.56,r*.25,"#fff");
    oval(x+r*.26,y-r*.23,r*.48,r*.31,"#f9fdff");
    oval(x-r*.68,y+r*.12,r*.1,r*.2,"#e0f0ff");
  }
  function crownTips(x,y,r,side) {
    if (winter) {
      snow(x,y-r*.75,r*.85);
    } else if (season==="spring" && condition==="online" && !fir) {
      for (let i=0;i<5;i++) {
        const a=i*2.4+x;
        blossom(oval,x+Math.sin(a)*r*.69,y+r*(.53*Math.cos(a)-.23),
          r*(i%2 ? .16 : .118),i%2 ? "#ff9da9" : "#fff1ef");
      }
    } else if (season==="autumn" && !fir) {
      oval(x+side*r*.59,y+r*.38,r*.15,r*.067,p[5],-.68*side);
    }
  }
  // Unfolding leaves have a lit upper surface, a curled underside and a
  // curved midrib. Mirroring in leaf space keeps the lit edge facing up.
  function leaf(x,y,dx,dy,width=1,dew=false) {
    const length=Math.hypot(dx,dy)/100;
    c.save();
    c.translate(x,y);
    c.scale(Math.sign(dx),1);
    c.rotate(Math.atan2(dy,Math.abs(dx)));
    c.scale(length,length*width);
    c.beginPath();
    c.moveTo(0,0);
    c.bezierCurveTo(0,-26,24,-43,58,-29);
    c.bezierCurveTo(78,-20,86,-7,100,0);
    c.bezierCurveTo(72,0,30,44,0,0);
    c.fillStyle=wash(-32,17,p[6],p[4],p[2],p[0]);
    c.strokeStyle=p[1]; c.lineWidth=2; c.stroke(); c.fill();
    c.save();
    c.clip();
    c.beginPath();c.moveTo(0,0);
    c.bezierCurveTo(33,-17,68,1,102,0);
    c.lineTo(100,31);c.lineTo(0,32);
    c.fillStyle=wash(-5,19,p[4],p[2],p[1]);c.fill();
    for (let i=0;i<4;i++) {
      const t=14+i*15, v=-6+i*.75;
      c.lineWidth=1.1;
      c.strokeStyle="#fcffd958";
      c.beginPath();c.moveTo(t,v);c.quadraticCurveTo(t+7,v-15,t+20,v-18+i);c.stroke();
      c.strokeStyle="#153d2b40";
      c.beginPath();c.moveTo(t,v);c.quadraticCurveTo(t+9,v,t+15,v+17-i);c.stroke();
    }
    c.beginPath();c.moveTo(0,0);c.bezierCurveTo(33,-17,64,1,96,0);
    c.strokeStyle=p[6];c.lineWidth=1.8;c.stroke();
    c.beginPath();c.moveTo(9,-17);c.quadraticCurveTo(26,-38,48,-30);
    c.strokeStyle="#ffffecbd";c.lineWidth=2.5;c.stroke();
    c.restore();
    if (winter && Math.abs(dx)>55) {
      c.beginPath(); c.moveTo(6,-19);
      c.bezierCurveTo(16,-39,42,-42,69,-24);
      c.bezierCurveTo(57,-20,28,-37,6,-19);
      c.fillStyle=wash(-37,-21,"#ffffff","#f6fcff","#cfecfe");c.fill();
    } else if (dew && !sleeping) {
      oval(48,-11,8.4,6,"#093b426b");
      oval(48,-14,7,7, wash(-21,-7,"#f5fffe","#d2fff988","#ecfffe"));
      oval(46,-17,2.7,2,"#fff");
      oval(61,-11,2.3,2.3,"#ffffffea");
    }
    c.restore();
  }
  const lean=(rnd()-.5)*18;
  if (stage<2) {
    // Loam and moss give both early stages a small raised bed.
    oval(150,261,92,13,winter?"#7396ba75":"#446b3099");
    oval(150,254,75,20,wash(234,274,"#c19154","#96623c","#5a4231"));
    for (let i=0;i<16;i++) {
      const a=i*2.4;
      oval(150+Math.sin(a)*57,246+Math.cos(a)*8,4+rnd()*6,2+rnd()*4,
        pick(["#dab076","#885538","#ae7846"]));
    }
    if (winter) {
      oval(145,248,73,14,"#cbe5fb");
      oval(145,244,72,13,"#fff");
      oval(178,239,29,11,"#f7fdff");
    }
  }
  if (stage===0) {
    const x=150+lean, tilt=(seed%7-3)*5;
    // A soft green stem, bent towards the light.
    c.beginPath();c.moveTo(141,253);
    c.bezierCurveTo(162,206,x-28,170,x-2,103);
    c.quadraticCurveTo(x,96,x+4,102);
    c.bezierCurveTo(x-9,163,178,201,157,254);
    c.fillStyle=wash(112,255,p[3],p[1],p[0]);c.fill();
    c.beginPath();c.moveTo(148,246);
    c.bezierCurveTo(166,193,x-20,152,x,110);c.strokeStyle=p[4];c.lineWidth=4;c.stroke();
    leaf(x-4,128,tilt-17,-83,.77);
    leaf(x-3,144,-111,-63+tilt,.95,seed%2===0);
    leaf(x-1,151,110,-77-tilt,1.05,seed%2===1);
    leaf(153,198,-77+tilt,-27,.94);
    if (!slim) leaf(155,211,67,-37+tilt*.33,.85);
  } else if (stage===1) {
    // A sapling has open space between branches and a visible leader.
    const x=150+lean, direction=seed%2 ? 1 : -1;
    branch(150,252,lean,-184,14);
    const shoots=fir ? [[-63,178,28],[57,170,30],[-44,120,27],[40,114,24],[0,69,34]] :
      [[-67,159,36],[57,149,40],[-40,91,32],[5,70,44]];
    for (const [offset,y,r] of shoots) {
      const tx=x+offset*direction+(rnd()-.5)*13, ty=y+(rnd()-.5)*18;
      branch(x,y+53,tx-x,ty-y-53,9);
      crown(tx,ty,r,offset<0?2:3);
      crownTips(tx,ty,r,direction);
    }
    leaf(150,211,35*direction,-16);
    leaf(x,139,26*direction,-32);
  } else {
    const breadth=[.79,.91,1][stage-2]*(slim ? .78 : 1);
    c.save();c.translate(150,262);c.scale(breadth,1);c.translate(-150,-262);
    // Roots, trunk, side branches
    for(let i=-1;i<=1;i+=2)branch(150,240,i*(23+rnd()*13),23,12);
    branch(150,254,lean,-185,21);
    shape("#613c31",137,259,149+lean,97,163,253,186,264,149,261,120,264);
    shape("#b3743f",138,260,146+lean,146,149,249,158,263,144,259,126,264);
    for(let i=0;i<7;i++) {
      const sign=i%2?1:-1;
      branch(150+lean*i/9,230-i*16,sign*(64-i*4),-64,10-i*.8);
    }
    if(fir) {
      for(let i=0;i<5;i++) {
        const y=193-30*i,r=105-17*i;
        shape(p[0],150-r,y,150,y-80+i*6,150+r,y,150,y+12);
        for(let j=0;j<2;j++) {
          for(let k=0;k<=18;k++) {
            const dx=(k/9-1)*r, dy=y-Math.abs(dx)*.04-j*18+(rnd()-.5)*10;
            const x=150+dx;
            shape(p[j+1+(dx<0?1:0)],150+dx*.38,dy-30,x-19,dy+12,x+15,dy+5);
            crown(x,dy-7,11+r*.078,(dx<0?2:1)+j);
          }
        }
        if (winter) {
          for (const dx of [-.84,-.3,.3,.84]) snow(150+dx*r,y-32,r*.34);
        }
      }
      shape(p[3],147,9,121,68,174,68);
      for(let i=0;i<10;i++) crown(148+(rnd()-.5)*i*4,19+i*6,7+i,3);
      if (winter) snow(148,22,13);
    } else {
      const lobes=[
        [-73,139,37,1],[62,144,45,1],[-12,138,53,1],
        [83,114,36,2],[-77,103,42,2],[39,76,52,2],[-33,70,50,2],
        [-51,128,41,2],[37,118,43,2],[-8,102,38,3],[-4,58,39,3],
      ];
      for(const [x,y,size,tone] of lobes) {
        const tx=150+x+lean*.48, ty=y+rnd()*12, r=size*(.92+rnd()*.15);
        crown(tx,ty,r,tone);
        crownTips(tx,ty,r,Math.sign(x));
      }
      if(stage>=3) {
        branch(150,216,47,-55,8);branch(148,194,-47,-43,7);
        crown(202,164,25,2);crown(99,150,27,2);
        crownTips(202,164,25,1);crownTips(99,150,27,-1);
      }
    }
    if(stage===4 && !sleeping) {
      for(let i=0;i<15;i++) {
        const x=150+(rnd()-.5)*155,y=91+rnd()*74;
        oval(x,y+2,4.2,5,"#913c28");oval(x,y,4.2,4.4,"#ff7846");oval(x-1,y-2,2,1.5,"#ffd77a");
      }
    }
    c.restore();
  }
  if (stage<2 && !winter) {
    for (const dir of [-1,1]) {
      const x=150+dir*53;
      oval(x,255,31,10,scenery[season].brush[1]);
      const hue=season==="spring" ? "#ffbfd4" : "#fff8d5";
      blossom(oval,x+dir*7,244,9,hue);
      blossom(oval,x-dir*9,248,5,hue);
    }
  }
  for(let i=0;i<29;i++){
    const x=150+(rnd()-.5)*135;
    meadow(x,263+rnd()*12,5+rnd()*11,rnd()<.21?pick(["#ffcc39","#fffce9","#fffce9"]):null);
  }
  for(let i=0;i<(seed%3)+1;i++) {
    const x=106-i*10, y=264+rnd()*4, r=4+rnd()*6;
    oval(x,y,r*1.27,r*.79,"#788579");oval(x-1,y-1,r*1.1,r*.62,"#b1b5a0");
    oval(x-2,y-r*.42,r*.75,r*.28,"#eee2be");
  }
}
