"use strict";
// Orthographic projection in the browser. No node data leaves this panel.
const atlasGlobe = (() => {
let regions=[], selected="", homeLongitude=105, homeLatitude=19
const ico=(name,size)=>pluginIcon(name,size)
const DEG=Math.PI/180;
const globeData = LAND.flatMap(([lat,lons])=>lons.map(lon=>[Math.cos(lat*DEG)*Math.cos(lon*DEG),Math.cos(lat*DEG)*Math.sin(lon*DEG),Math.sin(lat*DEG)]))
let viewLon=105, viewLat=19, rotJob=null, globeMotion=null;
const globeReduced=matchMedia('(prefers-reduced-motion: reduce)')
let spinChoice=null
const spinEnabled=()=>spinChoice??!globeReduced.matches
// Static parallels and meridians in unit-sphere coordinates.
const globeGrid=[]
function gridLine(lon,lat){
  const line=[]
  for(let i=-180;i<=180;i+=2){
    const a=(lon??i)*DEG,b=(lat??(i/2))*DEG
    line.push([Math.cos(b)*Math.cos(a),Math.cos(b)*Math.sin(a),Math.sin(b)])
  }
  globeGrid.push(line)
}
for(let j=-180;j<180;j+=20)gridLine(j,null)
for(let j=-80;j<=80;j+=20)gridLine(null,j)
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
function paintGlobe(){
 const box=document.getElementById('planet'),canvas=document.getElementById('earthview');
 if(!box||!canvas)return;
 const W=box.clientWidth, H=box.clientHeight;
 if(!W||!H)return;
 const ratio=Math.min(2.5,Math.max(2,window.devicePixelRatio));
 const cx=W/2,cy=H*.5,r=Math.min(W*.414,H*.462);
 const co=Math.cos(viewLon*DEG),so=Math.sin(viewLon*DEG),cs=Math.cos(viewLat*DEG),ss=Math.sin(viewLat*DEG)
 function project(u,v,z){let n=u*co+v*so; return [cx+r*(v*co-u*so),cy-r*(z*cs-n*ss),n*cs+z*ss]}
 function xy(lon,lat){return project(Math.cos(lat*DEG)*Math.cos(lon*DEG),Math.cos(lat*DEG)*Math.sin(lon*DEG),Math.sin(lat*DEG))}

 const c=canvas.getContext('2d')
 if(canvas.width!==Math.floor(W*ratio)||canvas.height!==Math.floor(H*ratio)||!canvas.base){
   canvas.width=W*ratio;canvas.height=H*ratio
   canvas.base=document.createElement('canvas')
   canvas.base.width=canvas.width;canvas.base.height=canvas.height
   const c=canvas.base.getContext('2d');c.scale(ratio,ratio)
   c.beginPath();c.arc(cx,cy,r,0,2*Math.PI);c.fillStyle='#e1ebff';c.shadowColor='rgba(52,83,163,.20)';c.shadowBlur=r*.18*ratio;c.shadowOffsetY=r*.05*ratio;c.fill();c.shadowBlur=0;c.shadowOffsetY=0;
   let base=c.createRadialGradient(cx-r*.26,cy-r*.41,r*.1,cx-r*.2,cy-r*.26,r*1.39)
   base.addColorStop(0,'#ffffff');base.addColorStop(.52,'#f8fbff');base.addColorStop(.78,'#eaf1ff');base.addColorStop(.9,'#d6e2fb');base.addColorStop(.98,'#f4f9ff');c.fillStyle=base;c.fill();
   c.strokeStyle='#d3dff7';c.lineWidth=1;c.stroke()
 }
 c.resetTransform();c.clearRect(0,0,canvas.width,canvas.height);c.drawImage(canvas.base,0,0)
 c.scale(ratio,ratio);c.beginPath();c.arc(cx,cy,r,0,2*Math.PI)
 c.save();c.clip()
 c.beginPath()
 for(const line of globeGrid){
   let prev=false
   for(const p of line){
     const [x,y,z]=project(p[0],p[1],p[2])
     if(z>0){if(prev)c.lineTo(x,y);else c.moveTo(x,y)}
     prev=z>0
   }
 }
 c.strokeStyle='rgba(107,139,190,.24)';c.lineWidth=.68;c.stroke()
 // Batch nearby depth values to avoid thousands of fills per frame.
 const bands=Array.from({length:24},()=>new Path2D())
 for(const p of globeData){
   const [x,y,z]=project(p[0],p[1],p[2]); if(z<=.02)continue
   const rr=r*.0072*(.43+.57*Math.sqrt(z)),band=bands[Math.min(23,Math.floor(z*24))]
   band.moveTo(x+rr,y);band.arc(x,y,rr,0,Math.PI*2)
 }
 c.fillStyle='#4d709e'
 bands.forEach((band,i)=>{c.globalAlpha=.25+.65*Math.pow((i+.5)/24,.8);c.fill(band)})
 c.globalAlpha=1;c.restore()
 c.beginPath();c.ellipse(cx,cy,r*1.17,r*1.015,-.38,.4,4.42);c.strokeStyle='rgba(122,149,210,.38)';c.lineWidth=.75;c.stroke();
 c.beginPath();c.ellipse(cx,cy,r*1.165,r*1.019,-.38,-.78,1.19);c.strokeStyle='rgba(122,149,210,.34)';c.stroke()
 const parent=box.querySelector('.labels'), labels=new Map(Array.from(parent.children,b=>[b.dataset.code,b]))
 const shown=[], points=(regions).map(a=>({...a,p:xy(a.lon,a.lat)})).filter(a=>a.p[2]>.025).sort((a,b)=>(a.code===selected?-2:b.code===selected?2:0)||b.p[2]-a.p[2]);
 const small=W<480,hh=small?25:28;
 const density=window.devicePixelRatio||1
 const snap=v=>Math.round(v*density)/density
 for(const a of points){
   let [x,y]=a.p, on=selected===a.code, offline=a.status==='offline', warn=a.status==='alert';
   let color=on?'#5147eb':offline?'#e75565':warn?'#f39b26':'#0caa84';
   const multiple=a.count>1,ww=(small?52:61)+(multiple?(small?17:20)+7*(String(a.count).length-1):0);
   // Keep offsets in screen space. In a cluster, favor the side away from
   // the nearest marker and keep the same side when crossing the meridian.
   const dx=ww/2+(small?20:27);
   const anchors=[[dx,0],[-dx,0],[dx,-36],[-dx,-36],[dx,36],[-dx,36],[0,44],[0,-44],[82,-13],[-88,3]];
   let side=x>=cx ? 1 : -1, nearest=dx*dx;
   for(const b of points){
     if(b===a)continue
     const dist=(x-b.p[0])**2+(y-b.p[1])**2;
     if(dist<nearest && Math.abs(x-b.p[0])>5){
       nearest=dist;side=x>b.p[0]?1:-1
     }
   }
   const options=side>0?[0,1,2,4,3,5,6,7,8,9]:[1,0,3,5,2,4,6,7,9,8]
   let chosen, label=labels.get(a.code)
   labels.delete(a.code)
   // Keep a usable offset while the globe moves to prevent label jitter.
   const prior=label?.anchor
   if(prior!=null)options.unshift(options.splice(options.indexOf(prior),1)[0])
   for (const index of options){
     const [ox,oy]=anchors[index]
     let l=clamp(x+ox-ww/2,4,W-ww-4),t=clamp(y+oy-hh/2,5,H-hh-6);
     if(shown.some(([u,v,w])=>l<u+w+4&&l+ww+4>u&&t<v+hh+5&&t+hh+5>v))continue;
     if(points.some(b=>b.p[0]>=l-6&&b.p[0]<=l+ww+6&&b.p[1]>=t-6&&b.p[1]<=t+hh+6))continue;
     chosen=[l,t,index];break
   }
   if(chosen){
     let [l,t]=chosen;shown.push([l,t,ww]);
     c.strokeStyle=on?'#7265f7':'#9fb6cb';c.lineWidth=1;c.beginPath();c.moveTo(x,y);c.lineTo(clamp(x,l+6,l+ww-6),clamp(y,t+3,t+hh-3));c.stroke();
   }
   for(let [sz,style] of [[12,color+'23'],[6,'#fff'],[4.15,color]]){
     c.beginPath();c.arc(x,y,sz,0,2*Math.PI);c.fillStyle=style;c.fill()
   }
   if(on){c.beginPath();c.arc(x,y,16,0,Math.PI*2);c.strokeStyle=color;c.lineWidth=1.2;c.stroke()}
   if(!label){
     label=document.createElement('button')
     label.dataset.code=a.code
     label.setAttribute('aria-label',a.country+'，'+a.count+' 台服务器')
     label.title=a.city+' · '+a.count+' 台'

     parent.append(label)
   }
   const title=a.city+' · '+a.count+' 台'
   if(label.dataset.label!==title){
     label.dataset.label=title
     label.title=title
     label.setAttribute('aria-label',a.country+'，'+title)
     label.innerHTML='<span class="atlas-flag">'+esc(countryFlag(a.iso))+'</span><b>'+esc(a.iso||'–')+'</b>'+(multiple?'<span>· '+a.count+'</span>':'')
   }
   label.anchor=chosen?.[2]
   const state='map-label'+(on?' picked':'')+(!chosen?' blank':'')
   if(label.className!==state){
     label.className=state
     label.setAttribute('aria-pressed',on?'true':'false')
   }
   label.style.width=(chosen?ww:22)+'px';label.style.height=(chosen?hh:22)+'px'
   label.style.transform='translate('+snap(chosen?.[0]??(x-11))+'px,'+snap(chosen?.[1]??(y-11))+'px)'
 }
 for(const label of labels.values())label.remove()
}

function cancelTurn(){
 cancelAnimationFrame(rotJob)
 rotJob=null
}
function rotateTo(lon,lat){
 cancelTurn()
 globeMotion?.suspend(3000)
 const start=performance.now(),dx=((lon-viewLon)%360+540)%360-180,dy=lat-viewLat,x0=viewLon,y0=viewLat
 function step(time){
   const p=globeReduced.matches?1:clamp((time-start)/430,0,1), q=1-Math.pow(1-p,3)
   viewLon=x0+q*dx;viewLat=y0+q*dy;paintGlobe()
   if(p<1)rotJob=requestAnimationFrame(step)
   else rotJob=null
 }
 rotJob=requestAnimationFrame(step)
}
function unmountGlobe(){
 cancelTurn()
 globeMotion?.dispose()
 globeMotion=null
}
function mountGlobe(){
 unmountGlobe()
 const box=document.getElementById('planet')
 if(!box)return
 const button=box.closest('.npglobe').querySelector('[data-act=spin]')
 const modal=document.getElementById('atlas-locations')
 const events=new AbortController()
 const on=(node,event,fn)=>node.addEventListener(event,fn,{signal:events.signal})
 const speed=360/90, interval=1000/30
 let drag,hover=false,keyboard=false,visible=false,frame=null,timer,last=0,readyAt=0
 function refreshButton(){
   if(!button)return
   const active=spinEnabled()
   button.title=active?'暂停地球自转':'开启地球自转'
   button.setAttribute('aria-label',button.title)
   button.dataset.active=String(active)
   button.innerHTML=ico(active?'pause':'play',14)
 }
 const allowed=()=>button&&spinEnabled()&&visible&&!box.closest('.atlas-empty')&&!document.body.classList.contains("scroll-locked")&&!document.querySelector("dialog[open]")&&!document.getElementById("app-view").inert&&!document.hidden&&!modal.open&&!drag&&!hover&&!keyboard&&box.isConnected
 function stop(){
   cancelAnimationFrame(frame);frame=null
   clearTimeout(timer);last=0
 }
 function tick(now){
   frame=null
   if(!allowed())return
   if(!last)last=now
   const elapsed=now-last
   if(elapsed>=interval-1){
     // Use real elapsed time, but never jump across long stalled frames.
     last=now
     viewLon=(viewLon+speed*Math.min(elapsed,100)/1000)%360
     paintGlobe()
   }
   frame=requestAnimationFrame(tick)
 }
 function schedule(){
   stop()
   if(!allowed())return
   const wait=readyAt-performance.now()
   if(wait>0)timer=setTimeout(schedule,Math.ceil(wait))
   else if(rotJob!=null)timer=setTimeout(schedule,40)
   else frame=requestAnimationFrame(tick)
 }
 function suspend(delay=0){
   readyAt=performance.now()+delay
   schedule()
 }
 function toggle(){
   spinChoice=!spinEnabled()
   refreshButton()
   suspend()
 }
 const resize=new ResizeObserver(paintGlobe)
 resize.observe(box)
 const viewport=new IntersectionObserver(([entry])=>{
   visible=entry.isIntersecting&&entry.intersectionRatio>=.05
   schedule()
 },{threshold:[0,.05]})
 viewport.observe(box)
 const dialogWatch=new MutationObserver(()=>suspend(modal.open?0:3000))
 for(const d of document.querySelectorAll('dialog'))dialogWatch.observe(d,{attributes:true,attributeFilter:['open']})
 dialogWatch.observe(document.body,{attributes:true,attributeFilter:['class']})
 dialogWatch.observe(document.getElementById('app-view'),{attributes:true,attributeFilter:['inert']})
 dialogWatch.observe(document.getElementById('atlas'),{attributes:true,attributeFilter:['class']})
 on(document,'visibilitychange',schedule)
 on(globeReduced,'change',()=>{
   if(globeReduced.matches&&spinChoice===true)spinChoice=null
   refreshButton();schedule()
 })
 on(box,'pointerenter',e=>{if(e.pointerType==='mouse'){hover=true;stop()}})
 on(box,'pointerleave',e=>{if(e.pointerType==='mouse'){hover=false;suspend(3000)}})
 on(box,'focusin',e=>{
   keyboard=e.target.matches(':focus-visible')
   if(keyboard)stop()
 })
 on(box,'focusout',e=>{
   if(!box.contains(e.relatedTarget)&&keyboard){keyboard=false;suspend(3000)}
 })
 on(box,'pointerdown',e=>{
   if(!e.isPrimary||e.button!==0)return
   keyboard=false
   if(e.target.closest('button')){suspend(3000);return}
   cancelTurn();stop()
   box.setPointerCapture(e.pointerId)
   drag={id:e.pointerId,x:e.clientX,y:e.clientY,lon:viewLon,lat:viewLat}
   box.classList.add('grabbing')
 })
 on(box,'pointermove',e=>{
   if(!drag||drag.id!==e.pointerId)return
   viewLon=drag.lon-(e.clientX-drag.x)*.36
   viewLat=clamp(drag.lat+(e.clientY-drag.y)*.30,-60,70)
   paintGlobe()
 })
 function finishDrag(e){
   if(!drag||drag.id!==e.pointerId)return
   drag=null;box.classList.remove('grabbing');suspend(3000)
 }
 for(const event of ['pointerup','pointercancel','lostpointercapture'])on(box,event,finishDrag)
 on(box,'keydown',e=>{
   if(e.key==='ArrowRight'||e.key==='ArrowLeft'){
     e.preventDefault();rotateTo(viewLon+(e.key==='ArrowRight'?55:-55),viewLat)
   }
 })
 globeMotion={
   toggle,suspend,
   dispose(){stop();events.abort();resize.disconnect();viewport.disconnect();dialogWatch.disconnect()}
 }
 refreshButton()
 paintGlobe()
}


function update(list,active){
  const shouldMount=!globeMotion
  const first=!regions.length&&list.length
  const changed=selected!==active || JSON.stringify(regions)!==JSON.stringify(list)
  regions=list;selected=active
  if(first||shouldMount){
    const origin=list[0]
    viewLon=homeLongitude=origin?.lon??105
    viewLat=homeLatitude=origin?clamp(origin.lat*.65,-45,45):19
  }
  if(shouldMount)mountGlobe()
  else if(changed)paintGlobe()
}
function stop(logout=false){
  unmountGlobe()
  if(logout){
    regions=[];selected="";spinChoice=null
    document.querySelector('#planet .labels').replaceChildren()
    const canvas=document.getElementById('earthview')
    canvas.width=0;canvas.base=null
  }
}
function turn(key){
  if(key==='reset')rotateTo(homeLongitude,homeLatitude)
  else if(key==='spin')globeMotion?.toggle()
  else if(key==='left'||key==='right')rotateTo(viewLon+(key==='left'?-90:90),viewLat)
}
return {update,stop,turn}
})()
