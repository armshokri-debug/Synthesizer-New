import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createStudioWasm,buildStudioTables} from '../../src/engine/shared/studio-wasm.mjs';
import {renderExportStem} from '../../src/engine/shared/studio-freeze-worker.mjs';
const module=await WebAssembly.compile(readFileSync(process.argv[2]));
const tables=buildStudioTables(module);
for(const rate of [44100,48000]){
 const bpm=120,frames=16384;
 const lane=(a,b)=>[{tick:0,value:a,curve:'linear'},{tick:120,value:b,curve:'stepped'}];
 const track={trackId:'stem',deviceAutomationVersion:1,volume:.4,pan:0,mute:true,solo:false,midiChannel:0,
   nativePatch:{machine:'sy1',preset:'init',patch:{cutoff:1100,delayMix:.05,revMix:.05,delayTime:.05},tuning:Array(128).fill(0)},
   events:[{tick:0,type:'noteOn',midi:60,velocity:.8},{tick:180,type:'noteOff',midi:60}],
   automation:{'instrument:cutoff':lane(1100,4800),'fx:delayMix':lane(.05,.6),'fx:revMix':lane(.05,.7),volume:lane(.3,.5),pan:lane(-.2,.2)}};
 const snapshot=JSON.stringify(track);
 const stem=renderExportStem(module,rate,bpm,frames,track,tables);
 assert.equal(JSON.stringify(track),snapshot);
 const graph={format:'sy1-native-studio-playback',version:1,focusedTrackIndex:0,masterTrimDb:0,tracks:[{...track,mute:false,solo:false}]};
 const e=createStudioWasm(module,rate,graph,undefined,tables);
 const left=new Float32Array(frames),right=new Float32Array(frames);
 try{assert.ok(e.transport(0,bpm,true));for(let i=0;i<frames;i+=127)assert.ok(e.renderClocked(left,right,i,Math.min(127,frames-i),false));}finally{e.dispose();}
 let maxError=0,peak=0;
 for(let i=0;i<frames;i++){
   maxError=Math.max(maxError,Math.abs(left[i]-stem.left[i]),Math.abs(right[i]-stem.right[i]));
   peak=Math.max(peak,Math.abs(left[i]),Math.abs(right[i]));
 }
 assert.ok(maxError<1e-6&&peak>1e-5,JSON.stringify({maxError,peak}));
 const noDevice={...track,automation:{volume:track.automation.volume,pan:track.automation.pan}};
 const plain=renderExportStem(module,rate,bpm,frames,noDevice,tables);
 assert.ok(plain.left.some((v,i)=>Math.abs(v-left[i])>1e-4),'device lanes must affect stems');
 assert.throws(()=>renderExportStem(module,rate,bpm,frames,{...track,deviceAutomationVersion:undefined},tables),/automation/i);
 console.log('PASS real WASM post-fader device automation stem vs independent raw renderer',JSON.stringify({rate,frames,maxError,peak}));
}
