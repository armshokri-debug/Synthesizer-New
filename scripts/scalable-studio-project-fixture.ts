import assert from 'node:assert/strict';
import {SY1StudioEngine} from '../src/studio/studio-engine';
import {validateStudioProject} from '../src/studio/project-io';
import {readScalableProject,saveScalableProject,exportScalablePlayback,prepareScalableProject} from '../src/studio/scalable-studio-project';
import {planStudioFreeze,StudioFreezeCoordinator} from '../src/engine/shared/studio-freeze-plan.mjs';
const engine=new SY1StudioEngine({isolatedTempo:true,initialBpm:120});
try {
  engine.addTrack();engine.addTrack();
  const machines=['sy1','tabriz','nishapur','bushehr'];
  engine.getTracks().forEach((t,i)=>{
    engine.setTrackMachine(t.id,machines[i]);
    t.setEvents([{type:'noteOn',tick:10,midi:i===3?36:60+i,velocity:.7},{type:'noteOff',tick:120,midi:i===3?36:60+i}]);
  });
  const original=engine.exportProject();
  const raw={...original,bars:1,loopStartBar:1,loopEndBar:1,focusedTrackId:'t99',tracks:Array.from({length:100},(_,i)=>{
    const t=structuredClone(original.tracks[i%4]);t.id=`t${i}`;t.name=`Track ${i+1}`;t.armed=i===98;t.midiChannel=i===97?3:0;
    if(t.regions)t.regions=t.regions.map((r,j)=>({...r,id:`r${i}-${j}`,trackId:t.id}));return t;
  })};
  assert.equal(validateStudioProject(raw).ok,false,'legacy playback remains protected');
  const saved=saveScalableProject(raw),loaded=readScalableProject(saved);
  assert.equal(loaded.tracks.length,100);
  assert.deepEqual(loaded,readScalableProject(saveScalableProject(loaded)));
  assert.deepEqual(loaded.tracks.map(t=>t.regions),raw.tracks.map(t=>t.regions));
  const payload=exportScalablePlayback(loaded);
  assert.equal(payload.focusedTrackIndex,99);
  assert.equal(payload.tracks.length,100);
  assert.deepEqual(payload.tracks.map(t=>t.nativePatch.machine),Array.from({length:100},(_,i)=>machines[i%4]));
  assert(payload.tracks.every(t=>t.nativePatch.tuning.length===128));
  assert.deepEqual(payload.tracks.map(t=>t.events),loaded.tracks.map(t=>t.events));
  assert(payload.tracks[3].nativePatch.pattern);
  const plan=planStudioFreeze(payload,48000,120,96000);
  assert.equal(plan.live.size,4);assert.equal(plan.jobs.length,96);
  for(const i of [97,98,99])assert(plan.live.has(`t${i}`));
  assert.equal(plan.bytes,73728000);
  const c=new StudioFreezeCoordinator();let calls=0;
  // Sentinel PCM only: validates the real project adapter/control contract, not audio quality.
  const session={sampleRate:48000,prepare:(p,bpm,frames,opts)=>c.prepare(p,48000,bpm,frames,async r=>{
    calls++;return {rate:r.rate,bpm:r.bpm,left:new Float32Array(r.frames),right:new Float32Array(r.frames)};
  },opts)};
  const first=await prepareScalableProject(session as any,loaded);
  assert.equal(first.report.live,4);assert.equal(first.report.frozen,96);
  assert.equal(calls,4,'identical source patches share control-side cache');
  loaded.tracks[5].volume=.2;
  const next=await prepareScalableProject(session as any,loaded);
  assert.equal(next.report.rendered,0);assert.equal(next.project.tracks[5].volume,.2);
  assert.throws(()=>readScalableProject({...raw,tracks:[...raw.tracks,{...raw.tracks[0],id:'extra'}]}),/track count/);
  assert.throws(()=>readScalableProject({...raw,tracks:[...raw.tracks.slice(0,99),raw.tracks[0]]}),/Duplicate/);
  assert.throws(()=>planStudioFreeze(payload,48000,120,96000,{liveIds:['t1','t2','t3']}),/budget/);
  assert.equal(engine.getTracks().length,4);
  console.log('PASS actual V12 100-track project save/load, region and MIDI roundtrip, machine/tuning/drum conversion, mandatory live routes, 96 freeze tracks, four unique sentinel renders, mixer-only reuse, legacy and invalid project rejection');
}finally{engine.dispose();}
