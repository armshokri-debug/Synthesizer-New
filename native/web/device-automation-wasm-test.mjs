import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const mod=await WebAssembly.compile(readFileSync(process.argv[2]));
const imports={};
for(const {module,name,kind} of WebAssembly.Module.imports(mod)){
 assert.equal(kind,'function');(imports[module]??={})[name]=()=>{throw Error('Unexpected import '+module+'.'+name);};
}
const keys=['cutoff','delayMix','revMix'],base=[1100,.05,.05],peak=[4800,.6,.7],last=[400,.1,.2];
for(const rate of [44100,48000]){
 const ramp=Math.round(31*rate/960),step=Math.round(73*rate/960),cycle=Math.round(.25*rate/2),length=cycle*3+333;
 const run=(block,lanes,manual)=>{
  const e=new WebAssembly.Instance(mod,imports).exports;e._initialize();
  const text=(key)=>{const a=new TextEncoder().encode(key+'\0'),ptr=e.sy1_web_text(0);new Uint8Array(e.memory.buffer,ptr,a.length).set(a);return ptr;};
  assert.equal(e.sy1_web_init(rate),1);
  assert.equal(e.sy1_web_track(0,.5,0,0,0,1),1);
  keys.forEach((key,p)=>assert.equal(e.sy1_web_number(text(key),base[p]),1));
  assert.equal(e.sy1_web_number(text('delayTime'),.05),1);
  assert.equal(e.sy1_web_event(0,144,60,100),1);assert.equal(e.sy1_web_event(100,128,60,0),1);
  assert.equal(e.sy1_web_commit_track(),1);
  const point=(...args)=>e.sy1_web_device_automation_point(...args);
  assert.equal(point(0,3,0,0,0,0),0);
  assert.equal(point(0,0,1100,0,20000,0),0);
  assert.equal(point(0,1,.05,0,NaN,0),0);
  if(lanes)for(let p=0;p<3;p++){
   assert.equal(point(0,p,base[p],0,base[p],0),1);
   assert.equal(point(0,p,base[p],0,base[p],0),0);
   assert.equal(point(0,p,base[p],31,peak[p],1),1);
   assert.equal(point(0,p,base[p],73,last[p],1),1);
  }
  assert.equal(e.sy1_web_ready(0,0),1);
  assert.equal(point(0,0,1100,100,800,0),0);
  const ids=keys.map(key=>e.sy1_web_parameter_id(0,text(key)));assert.ok(ids.every(id=>id>=0));
  if(lanes)assert.equal(e.sy1_web_set_parameter(0,ids[0],2000),0);
  assert.equal(e.sy1_web_transport_end(0,120,1,1,0,.25,.25),1);
  const output=[new Float32Array(length),new Float32Array(length)];
  for(let at=0;at<length;){
   const phase=at%cycle;
   let n=Math.min(block,length-at);
   if(manual){
    n=Math.min(n,cycle-phase);
    if(phase<ramp)n=Math.min(n,32-phase%32,ramp-phase);
    else if(phase<step)n=Math.min(n,step-phase);
    for(let p=0;p<3;p++){
     const v=phase<ramp?base[p]+(peak[p]-base[p])*Math.floor(phase/32)*32/ramp:phase<step?peak[p]:last[p];
     assert.equal(e.sy1_web_set_parameter(0,ids[p],v),1);
    }
   }
   assert.equal(e.sy1_web_render_clocked(n,0),1);
   output[0].set(new Float32Array(e.memory.buffer,e.sy1_web_left(),n),at);
   output[1].set(new Float32Array(e.memory.buffer,e.sy1_web_right(),n),at);
   at+=n;
  }
  e.sy1_web_destroy();return output;
 };
 // Loop is long enough to visit every breakpoint, at both sample rates.
 const reference=run(32,false,true),plain=run(32,false,false);
 let maxError=0,delta=0;
 for(const block of [32,127,256]){
  const output=run(block,true,false);
  for(let c=0;c<2;c++)for(let i=0;i<length;i++){
   assert.ok(Number.isFinite(output[c][i]));
   maxError=Math.max(maxError,Math.abs(output[c][i]-reference[c][i]));
   delta=Math.max(delta,Math.abs(output[c][i]-plain[c][i]));
  }
 }
 assert.ok(maxError<1e-6&&delta>1e-4,JSON.stringify({rate,maxError,delta}));
 console.log('PASS actual WASM device automation PCM against independent controls across loop seams',JSON.stringify({rate,frames:length,blocks:[32,127,256],maxError,delta}));
}
