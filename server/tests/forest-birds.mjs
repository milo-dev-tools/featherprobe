import {test} from "node:test";
import assert from "node:assert/strict";
import {createFlock} from "../public/forest-birds.js";

// Drive the actual frame callbacks with a synthetic clock, without waiting for
// an entire flight or depending on the test machine's refresh rate.
test("forest birds flap, glide and pause without restarting on panel refresh", t => {
  const frames = new Map(), motion = new EventTarget(), doc = new EventTarget();
  doc.querySelector = name => ({
    getBoundingClientRect: () => name === ".canopy" ? {bottom:76} : {bottom:155,right:384},
  });
  let serial = 0;
  const stubs = {
    document:doc, devicePixelRatio:2, matchMedia:()=>motion,
    requestAnimationFrame:fn=>{frames.set(++serial,fn);return serial;},
    cancelAnimationFrame:id=>frames.delete(id),
  };
  for (const [name,value] of Object.entries(stubs)) {
    const old = Object.getOwnPropertyDescriptor(globalThis,name);
    t.after(()=>old ? Object.defineProperty(globalThis,name,old) : delete globalThis[name]);
    Object.defineProperty(globalThis,name,{configurable:true,value});
  }
  const positions=[], wings=[];
  const ctx = new Proxy({
    translate:(x,y)=>positions.push([x,y]),
    bezierCurveTo:(x,y)=>wings.push(y),
    clearRect:(x,y,w,h)=>assert.ok(w<80 && h<80),
  }, {get:(obj,key)=>obj[key] ?? (()=>{})});
  const canvas = {getContext:()=>ctx,getBoundingClientRect:()=>({top:0})};
  const flock = createFlock(canvas);
  function step(ms) {
    assert.equal(frames.size,1);
    const [id,run] = frames.entries().next().value;
    frames.delete(id);
    run(ms);
  }
  motion.matches=true;
  flock.update(1440,900,"spring");
  assert.equal(frames.size,0);
  assert.equal(positions.length,5);
  motion.matches=false;
  motion.dispatchEvent(new Event("change"));
  step(0);
  step(40);
  assert.notDeepEqual(positions.slice(5),positions.slice(0,5));
  assert.notDeepEqual(wings.slice(20),wings.slice(0,20));
  flock.update(1440,900,"spring");
  assert.equal(positions.length,10);
  doc.hidden=true;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(frames.size,0);
  doc.hidden=false;
  doc.dispatchEvent(new Event("visibilitychange"));
  step(60000);
  assert.equal(positions.length,10);
  flock.pause();
  assert.equal(frames.size,0);
  positions.length=0;
  flock.update(320,620,"winter");
  assert.equal(positions.length,3);
  for (let i=0;i<=700;i++) step(i*40);
  for (const [x,y] of positions) assert.ok(x>0 && x<320 && y>155 && y<620*.32);
  motion.matches=true;
  motion.dispatchEvent(new Event("change"));
  assert.equal(frames.size,0);
});
