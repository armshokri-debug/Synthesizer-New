import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const module=await WebAssembly.compile(readFileSync(process.argv[2]));
for(const rate of [44100,48000]){
 const imports={};
 for(const {module:ns,name,kind} of WebAssembly.Module.imports(module)){
   assert.equal(kind,'function');
   (imports[ns]??={})[name]=()=>{throw Error('Unexpected WASM import '+ns+'.'+name);};
 }
 const e=new WebAssembly.Instance(module,imports).exports;
 e._initialize();
 assert.equal(e.sy1_web_init(rate),1);
 const length=Math.round(rate*.1);
 assert.equal(e.sy1_web_frozen_begin(length,120,.5,0,0,0),1);
 new Float32Array(e.memory.buffer,e.sy1_web_frozen_left(),length).fill(.25);
 new Float32Array(e.memory.buffer,e.sy1_web_frozen_right(),length).fill(-.125);
 assert.equal(e.sy1_web_frozen_commit(),1);
 const point=(...args)=>e.sy1_web_automation_point(...args);
 assert.equal(point(0,0,0,.2,0),1);
 assert.equal(point(0,0,0,.2,0),0);
 assert.equal(point(0,0,48,.8,1),1);
 assert.equal(point(0,1,0,-1,1),1);
 assert.equal(point(0,1,48,0,1),1);
 assert.equal(e.sy1_web_ready(0,0),1);
 assert.equal(point(0,0,96,0,1),0);
 assert.equal(e.sy1_web_transport_end(0,120,1,1,0,.2,.2),1);
 const l=new Float32Array(e.memory.buffer,e.sy1_web_left(),256);
 const r=new Float32Array(e.memory.buffer,e.sy1_web_right(),256);
 let maxError=0;
 for(let at=0;at<length*3;){
   const n=Math.min(127,length*3-at);
   assert.equal(e.sy1_web_render_clocked(n,0),1);
   for(let j=0;j<n;j++){
     const frame=(at+j)%length;
     const gain=.2+.6*Math.min(1,frame*20/rate);
     const p=frame>=rate*.05?0:-1;
     maxError=Math.max(maxError,Math.abs(l[j]-(p===0?.25:.125)*gain),Math.abs(r[j]-(p===0?-.125:0)*gain));
   }
   at+=n;
 }
 assert.ok(maxError<1e-6,'analytical PCM error '+maxError);
 e.sy1_web_destroy();
 console.log('PASS actual WASM automation loop PCM',rate,maxError);
}
