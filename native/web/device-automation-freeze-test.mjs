import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createStudioWasm,buildStudioTables} from '../../src/engine/shared/studio-wasm.mjs';
import {StudioFreezeCoordinator,splitPreparedAutomation} from '../../src/engine/shared/studio-freeze-plan.mjs';
import {renderFrozenTrack} from '../../src/engine/shared/studio-freeze-worker.mjs';
const module=await WebAssembly.compile(readFileSync(process.argv[2]));
const tables=buildStudioTables(module);
for(const rate of [44100,48000]){
 const bpm=120,frames=16384;
 const lane=(a,b)=>[{tick:0,value:a,curve:'linear'},{tick:120,value:b,curve:'stepped'}];
 const track={trackId:'device',deviceAutomationVersion:1,volume:.4,pan:0,mute:false,solo:false,midiChannel:0,
   nativePatch:{machine:'sy1',preset:'init',patch:{cutoff:1100,delayMix:.05,revMix:.05,delayTime:.05},tuning:Array(128).fill(0)},
   events:[{tick:0,type:'noteOn',midi:60,velocity:.8},{tick:180,type:'noteOff',midi:60}],
   automation:{'instrument:cutoff':lane(1100,4800),'fx:delayMix':lane(.05,.6),'fx:revMix':lane(.05,.7),volume:lane(.3,.5),pan:lane(-.2,.2)}};
 const project={format:'sy1-native-studio-playback',version:1,focusedTrackIndex:0,masterTrimDb:0,tracks:[track]};
 const original=JSON.stringify(project);
 const freeze=new StudioFreezeCoordinator();
 let calls=0;
 const render=async req=>{calls++;return renderFrozenTrack(module,req.rate,req.bpm,req.frames,req.track,tables);};
 const prepare=()=>freeze.prepare(project,rate,bpm,frames,render,{freezeIds:['device']});
 const renderGraph=p=>{
   const engine=createStudioWasm(module,rate,p,undefined,tables);
   const l=new Float32Array(frames),r=new Float32Array(frames);
   try{assert.ok(engine.transport(0,bpm,true));
     for(let i=0;i<frames;i+=128)assert.ok(engine.renderClocked(l,r,i,Math.min(128,frames-i),false));
     assert.ok(l.every(Number.isFinite)&&r.every(Number.isFinite));
     return [l,r];
   }finally{engine.dispose();}
 };
 const direct=renderGraph(project);
 const frozen=await prepare();
 assert.equal(frozen.report.rendered,1);
 assert.equal(JSON.stringify(project),original);
 assert.deepEqual(Object.keys(frozen.project.tracks[0].automation).sort(),['pan','volume']);
 assert.equal(frozen.project.tracks[0].deviceAutomationVersion,undefined);
 const baked=renderGraph(frozen.project);
 let maxError=0,peak=0;
 for(let c=0;c<2;c++)for(let i=0;i<frames;i++){
   maxError=Math.max(maxError,Math.abs(baked[c][i]-direct[c][i]));peak=Math.max(peak,Math.abs(direct[c][i]));
 }
 assert.ok(maxError<1e-6&&peak>1e-5,JSON.stringify({maxError,peak}));
 // Pre-fader reuse on mixer edits; device edits must create a new asset.
 track.automation.volume=lane(.6,.2);
 assert.equal((await prepare()).report.rendered,0);assert.equal(calls,1);
 track.automation['fx:revMix']=lane(.05,.2);
 assert.equal((await prepare()).report.rendered,1);assert.equal(calls,2);
 const thaw=await freeze.prepare(project,rate,bpm,frames,render,{liveIds:['device']});
 assert.deepEqual(thaw.project.tracks[0].automation,track.automation);
 assert.equal(thaw.project.tracks[0].deviceAutomationVersion,1);
 assert.equal(thaw.project.tracks[0].frozen,undefined);
 for(const bad of [{...track,deviceAutomationVersion:undefined},{...track,automation:{'fx:unknown':lane(0,1)}},{...track,nativePatch:{...track.nativePatch,machine:'kashan'}},{...track,automation:{'instrument:cutoff':lane(0,1000)}}]){
   assert.throws(()=>splitPreparedAutomation(bad),/automation/i);
   await assert.rejects(()=>freeze.prepare({...project,tracks:[bad]},rate,bpm,frames,render,{freezeIds:['device']}),/automation/i);
 }
 assert.throws(()=>splitPreparedAutomation({...frozen.project.tracks[0],deviceAutomationVersion:1,automation:track.automation}),/automation/i);
 console.log('PASS device automation pre-fader freeze PCM, mixer reuse, device invalidation, thaw and fail-closed qualification',JSON.stringify({rate,frames,maxError,peak,renderCalls:calls}));
}
