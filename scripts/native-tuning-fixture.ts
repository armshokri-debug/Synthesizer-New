import assert from 'node:assert/strict';
import {MACHINES} from '../src/machines';
import {SCALES,keyMap} from '../src/engine/scales';
import {SY1StudioEngine} from '../src/studio/studio-engine';
const storage = new Map<string,string>();
(globalThis as any).localStorage = {getItem:(k:string)=>storage.get(k)??null,setItem:(k:string,v:string)=>storage.set(k,String(v)),removeItem:(k:string)=>storage.delete(k)};
(globalThis as any).window = {};
(globalThis as any).document = {querySelectorAll:()=>[],getElementById:()=>null,querySelector:()=>null};
await import('../native/js/engine-entry');
const e=(globalThis as any).SY1E;
const snap=()=>e.nativeProductSnapshot();
const set=(key:string,value:any)=>e.setSynthParam(key,value);
const zero=()=>assert.deepEqual(snap().tuning,Array(128).fill(0));
let presets=0,notes=0;
for(const machine of MACHINES.filter(m=>m.kind==='synth')){
  e.setMachine(machine.id);
  for(const preset of machine.presets){
    e.applySynthPreset(preset.id);
    const original=snap();
    const patch=original.patch;
    const map=keyMap(patch.tuning,Number(patch.tuneRoot)||0,Number(patch.scaleAlt)||0,patch.microTone);
    if(patch.tuning!=='custom')assert.deepEqual(original.tuning,Array.from({length:128},(_,n)=>patch.oriental==='on'?map[n%12].cents:0));
    set('oriental','off');zero();presets++;notes+=128;
  }
}
e.setMachine('yazd');e.applySynthPreset('dawnGlass');set('oriental','off');zero();
set('tuning','shur');set('tuneRoot',0);set('scaleAlt',0);set('microTone','24tet');set('oriental','on');
assert.equal(snap().tuning[62],-50);assert.equal(snap().tuning[74],-50);assert.equal(snap().tuning[69],0);
set('oriental','off');zero();set('oriental','on');assert.equal(snap().tuning[62],-50);
for(const scale of SCALES)for(let root=0;root<12;root++)for(const micro of ['24tet','practice']){
  set('tuning',scale.id);set('tuneRoot',root);set('microTone',micro);set('scaleAlt', (1<<(scale.alts?.length??0))-1);
  const map=keyMap(scale.id,root,(1<<(scale.alts?.length??0))-1,micro);
  assert.deepEqual(snap().tuning,Array.from({length:128},(_,n)=>map[n%12].cents));
  set('oriental','off');zero();set('oriental','on');
}
set('tuning','12tet');set('scaleAlt',3);zero();
set('tuning','custom');set('tuneRoot',0);e.updateCustomTuningOffsets([0,0,-50,0,50,0,0,0,0,0,0,0]);
assert.equal(snap().tuning[62],-50);assert.equal(snap().tuning[64],50);set('oriental','off');zero();
const studio=new SY1StudioEngine({isolatedTempo:true,initialBpm:120});
try{
  const [a,b]=studio.getTracks();studio.setTrackMachine(a.id,'yazd');studio.setTrackMachine(b.id,'shiraz');
  a.setParam('tuning','shur');a.setParam('tuneRoot',0);a.setParam('oriental','off');
  b.setParam('oriental','on');b.setParam('tuneRoot',0);b.setTrackCustomTuning([0,0,-50,0,50,0,0,0,0,0,0,0]);
  const check=()=>{const p=studio.exportNativePlayback();assert.deepEqual(p.tracks[0].nativePatch.tuning,Array(128).fill(0));assert.equal(p.tracks[1].nativePatch.tuning[62],-50);assert.equal(p.tracks[1].nativePatch.tuning[64],50);};
  check();await studio.loadProject(studio.exportProject());check();
}finally{studio.dispose();e.flushPatchSave();}
console.log(`PASS: ${presets} synth presets x 128 MIDI notes (${notes} standard tuning checks), all scale/root/intonation combinations, explicit 12-TET, custom, independent Studio tracks and recall`);
