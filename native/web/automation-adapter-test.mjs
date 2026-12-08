import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createStudioWasm} from '../../src/engine/shared/studio-wasm.mjs';
const dir=process.argv[2],module=await WebAssembly.compile(readFileSync(join(dir,'studio.wasm')));
const prepare=await WebAssembly.compile(readFileSync(join(dir,'studio-shared-prepare.wasm')));
const attach=await WebAssembly.compile(readFileSync(join(dir,'studio-shared-attach.wasm')));
for(const rate of [44100,48000]){
 const frames=Math.round(rate*.1);
 const track={trackId:'a',volume:.5,pan:0,mute:false,solo:false,midiChannel:0,
   frozen:{rate,bpm:120,left:new Float32Array(frames).fill(.25),right:new Float32Array(frames).fill(-.125)},
   automation:{volume:[{tick:0,value:.2,curve:'linear'},{tick:48,value:.8,curve:'stepped'}],
     pan:[{tick:0,value:0,curve:'stepped'}]}};
 const project={format:'sy1-native-studio-playback',version:1,focusedTrackIndex:0,masterTrimDb:0,tracks:[track]};
 for(const bad of [
   {volume:[{tick:0,value:2,curve:'linear'}]},
   {volume:[{tick:1,value:.2,curve:'linear'},{tick:1,value:.3,curve:'linear'}]},
   {'fx:revMix':[{tick:0,value:.2,curve:'linear'}]}
 ])assert.throws(()=>createStudioWasm(module,rate,{...project,tracks:[{...track,automation:bad}]}),/automation/i);
 const verify=engine=>{
   assert.equal(engine.transport(0,120,true,true,0,.2,.2),true);
   const left=new Float32Array(127),right=new Float32Array(127);
   for(let at=0;at<frames*2;){
     const n=Math.min(127,frames*2-at);
     assert.ok(engine.renderClocked(left,right,0,n,false));
     for(let j=0;j<n;j++){
       const gain=.2+.6*Math.min(1,((at+j)%frames)*20/rate);
       assert.ok(Math.abs(left[j]-.25*gain)<1e-6);
       assert.ok(Math.abs(right[j]+.125*gain)<1e-6);
     }
     at+=n;
   }
 };
 const direct=createStudioWasm(module,rate,project);
 try{verify(direct);}finally{direct.dispose();}
 const memory=new WebAssembly.Memory({initial:4096,maximum:4096,shared:true});
 createStudioWasm(prepare,rate,project,undefined,undefined,4,memory);
 // The attachment consumes the already-prepared graph without rebuilding.
 const attached=createStudioWasm(attach,rate,project,undefined,undefined,4,memory,true);
 try{verify(attached);}finally{attached.dispose();}
 console.log('PASS actual WASM adapter, immutable lane setup, isolated shared handoff, PCM',rate);
}
