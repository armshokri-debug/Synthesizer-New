// Real compiled DSP integration gate. Never substitute sentinel PCM here.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {StudioFreezeCoordinator} from '../../src/engine/shared/studio-freeze-plan.mjs';
import {renderFrozenTrack} from '../../src/engine/shared/studio-freeze-worker.mjs';
import {createStudioWasm} from '../../src/engine/shared/studio-wasm.mjs';
const module=await WebAssembly.compile(readFileSync(process.argv[2]));
const fixture=JSON.parse(readFileSync(process.argv[3],'utf8'));
const frames=8192,bpm=120;
for(const rate of [44100,48000]){
 const project={...fixture,editableProject:undefined,focusedTrackIndex:0,masterTrimDb:-12,tracks:Array.from({length:100},(_,i)=>({...fixture.tracks[i%fixture.tracks.length],events:fixture.tracks[i%fixture.tracks.length].events.filter(e=>Math.round(e.tick*rate*60/(480*bpm))<frames),trackId:`scale${i}`,midiChannel:0,volume:.02,pan:0,mute:false,solo:false}))};
 const coordinator=new StudioFreezeCoordinator();
 const render=async req=>renderFrozenTrack(module,req.rate,req.bpm,req.frames,req.track);
 const prepared=await coordinator.prepare(project,rate,bpm,frames,render);assert.equal(prepared.report.frozen,96);assert.equal(prepared.report.live,4);
 const again=await coordinator.prepare(project,rate,bpm,frames,render);assert.equal(again.report.rendered,0);
 const engine=createStudioWasm(module,rate,again.project);const l=new Float32Array(frames),r=new Float32Array(frames);
 try{assert(engine.transport(0,bpm,true));for(let i=0;i<frames;i+=128)assert(engine.renderClocked(l,r,i,128,false));assert(l.every(Number.isFinite)&&r.every(Number.isFinite));assert(l.some(x=>Math.abs(x)>1e-6)||r.some(x=>Math.abs(x)>1e-6));}finally{engine.dispose();}
 console.log(`PASS ${rate}: actual WASM 100-track prepared playback, ${prepared.report.rendered} renders, ${prepared.report.reused} reused assets, second pass no renders`);
}
