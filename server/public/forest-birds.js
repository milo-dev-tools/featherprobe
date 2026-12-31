// Only the sky strip changes. Coordinates below are CSS pixels, even on HiDPI.
export function createFlock(canvas) {
  const ctx = canvas.getContext("2d");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const ink = {spring:"#385f75",summer:"#285972",autumn:"#704f48",winter:"#38536c"};
  // Relative distance behind the leader, height, wing length, phase.
  const birds = [[0,0,10.5,0],[-.88,-.6,8.2,2.1],[-1.56,.53,9,4.6],[-2.2,-.94,7.5,3],[-2.96,.94,6.4,1]];
  const dirty = [];
  let sky, active = false, frame = null, last = null, time = 0;

  function bird(x,y,radius,heading,bank,phase,index) {
    // Short bursts of wingbeats alternate with gliding. The primaries trail
    // the wrist on the upstroke and fold closer to the body on the return.
    const drive = Math.max(0, Math.sin(1.35*time + phase));
    const beat = time*(12.6 + index*.65) + phase*5;
    const wrist = -.38 - drive*.29*Math.sin(beat);
    const tip = -.35 - drive*.68*Math.sin(beat-.52);
    const span = 1 - drive*(.11+.09*Math.cos(beat));
    const box = Math.ceil(radius*1.6+2);
    const left = Math.floor(x)-box, top = Math.floor(y)-box;
    dirty.push([left,top,2*box+2,2*box+2]);
    ctx.save();
    ctx.translate(x,y);
    ctx.rotate(bank);
    ctx.scale(radius,radius);
    ctx.globalAlpha = .92-index*.065;
    // Two foreshortened, tapered wings and a small projecting head and tail.
    for (const side of [-1,1]) {
      const u = side*span*(1+.14*heading*side);
      ctx.beginPath();
      ctx.moveTo(-.08*side,.07);
      ctx.bezierCurveTo(u*.25,wrist*.68,u*.48,wrist-.2,u,tip);
      ctx.bezierCurveTo(u*.61,wrist+.06,u*.4,wrist*.74,.07*side,.14);
      ctx.fill();
    }
    ctx.beginPath();
    ctx.moveTo(-heading*.48,.22);
    ctx.quadraticCurveTo(.01,-.17,heading*.39,.01);
    ctx.lineTo(heading*.52,.065);
    ctx.quadraticCurveTo(heading*.08,.06,-heading*.07,.17);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function draw() {
    for (const rect of dirty) ctx.clearRect(...rect);
    dirty.length = 0;
    const {cx,cy,rx,ry,unit,spacing,count,season} = sky;
    ctx.fillStyle = ink[season] || ink.summer;
    for (let i=count-1; i>=0; i--) {
      const [offset,lift,span,phase] = birds[i];
      // Draw a shallow loop in perspective. Birds bank at each end of the
      // clearing, climbing a little as they turn into the distance.
      const theta = time*.24 - .36 + Math.min(.04,spacing*.13/rx)*Math.sin(time*.72+phase);
      const heading = Math.cos(theta);
      const depth = Math.sin(theta);
      const x = cx + rx*depth + spacing*(offset+(count===3 ? .78 : 1.48)+.065*Math.sin(time*.91+phase));
      const y = cy + ry*(lift*.66 + .27*Math.sin(2*theta) + .12*Math.cos(1.13*time+phase));
      bird(x,y,span*unit*(.92+.13*heading),heading,depth*.26+.07*Math.sin(time*2+phase),phase,i);
    }
  }

  function tick(now) {
    if (last === null) last = now;
    if (now-last >= 32) {
      time += Math.min(now-last,100)/1000;
      last = now;
      draw();
    }
    frame = requestAnimationFrame(tick);
  }

  function sync() {
    if (!active || document.hidden || reduced.matches) {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = last = null;
    } else if (frame === null) {
      frame = requestAnimationFrame(tick);
    }
  }

  function update(width,height,season) {
    const strip = height*.32;
    const ratio = Math.min(2,devicePixelRatio || 1,Math.sqrt(2e6/(width*strip)));
    const w = Math.round(width*ratio), h = Math.round(strip*ratio);
    if (!w || !h) return pause();
    if (!sky || canvas.width!==w || canvas.height!==h || sky.season!==season) {
      canvas.width = w;
      canvas.height = h;
      ctx.setTransform(w/width,0,0,h/strip,0,0);
      const title = document.querySelector(".horizon")?.getBoundingClientRect();
      const toolbar = document.querySelector(".canopy")?.getBoundingClientRect();
      const origin = canvas.getBoundingClientRect().top;
      const narrow = width<=640;
      const unit = Math.min(1.6,Math.max(.67,Math.min(width/1050,height/810)));
      const start = narrow ? width*.06 : Math.max(width*.32,(title?.right || 0)+18);
      const end = width*.965;
      const upper = Math.max(height*.105, ((narrow ? title : toolbar)?.bottom || 0)-origin+6);
      const lower = Math.max(upper+20, height*(narrow ? .294 : .204));
      const spacing = Math.min(unit*46,(end-start)*.19);
      const margin = 14*unit;
      sky = {
        cx:(start+end)/2, cy:(upper+lower)/2,
        rx:Math.max(0,(end-start)/2-spacing*1.7-margin),
        ry:Math.min(37*unit,Math.max(6,((lower-upper)/2-margin*.67)*.94)),
        count:width<500?3:5, unit, spacing, season,
      };
      draw();
    }
    active = true;
    sync();
  }

  function pause() {
    active = false;
    sync();
  }

  reduced.addEventListener("change",sync);
  document.addEventListener("visibilitychange",sync);
  return {update,pause};
}
