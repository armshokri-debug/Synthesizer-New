// Generates a real V12 Studio export for the C++ integration fixture.
// Run with the V12 toolchain, or a Node TS loader that stubs worklet asset URLs.
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {SY1StudioEngine} from '../src/studio/studio-engine';
import {mapCcToParam, removeParamMapping, MACRO_BASE} from '../src/engine/cc-map';
import {STUDIO_MACRO_KEYS,studioMacroSupported} from '../src/studio/studio-macro-keys';
import {SYNTH_PARAMS,PARAM_CHOICES} from '../src/engine/params';
import {createNativeStudioControl} from '../src/studio/native-studio-control';
// The pinned, pre-automation WASM must exercise an actual V1 project.
// Native host fixtures retain the default V2 automation coverage.
const legacy=process.argv[3]==='--legacy';
assert.ok(process.argv[3]===undefined||legacy,'Unknown fixture mode');
const engine=new SY1StudioEngine({isolatedTempo:true,initialBpm:120});
try {
  engine.addTrack();engine.addTrack();
  const tracks=engine.getTracks();
  assert.equal(tracks.length,4);
  const machines=['sy1','tabriz','nishapur','bushehr'];
  for(let i=0;i<tracks.length;i++){
    const track=tracks[i];engine.setTrackMachine(track.id,machines[i]);
    engine.setTrackMidiChannel(track.id,i+1);
    engine.setTrackVolume(track.id,.8-i*.1);
    engine.setTrackPan(track.id,(i-1.5)/3);
    track.setEvents([{type:'noteOn',tick:4+i*3,midi:i===3?36:60+3*i,velocity:.8},
      {type:'noteOff',tick:48+i*3,midi:i===3?36:60+3*i}]);
  }
  engine.setFocusedTrack(tracks[2].id);
  // A trimmed/looped region must remain editable after a DAW state round-trip.
  const region=tracks[0].getRegions(engine.getTotalTicks())[0];
  tracks[0].setRegions([{...region,loop:true,offset:2,length:1920,sourceLength:480}]);
  engine.setLoopRange(1,2);
  if(!legacy) engine.replaceProjectAutomation({
    [tracks[0].id]:{
      volume:[{tick:0,value:.2,curve:"linear"},{tick:48,value:.8,curve:"stepped"},{tick:96,value:.5,curve:"stepped"}],
      pan:[{tick:0,value:-.25,curve:"linear"},{tick:96,value:.25,curve:"stepped"}]
    }
  },engine.projectSession.getGeneration());
  tracks[1].setParam('oriental','on');tracks[1].setTrackCustomTuning([0,15,0,-20,0,0,0,0,0,0,0,0]);
  mapCcToParam(MACRO_BASE,'cutoff');
  mapCcToParam(MACRO_BASE+15,'volume');
  mapCcToParam(MACRO_BASE+1,'tuning'); // intentionally unsupported: tuning requires retuning active notes
  const payload=engine.exportNativePlayback({automationRenderer:true});
  assert.deepEqual(payload.tracks.map(t=>t.nativePatch.macros.map(m=>m.slot)),[[],[],[0,15],[]]);
  assert.equal(payload.tracks[2].nativePatch.macros[0].key,'cutoff');
  assert.equal(payload.tracks[2].nativePatch.macros[0].log,true);
  const project=engine.exportProject();
  assert.equal(payload.focusedTrackIndex,2);
  assert.equal(payload.editableProject.version,legacy?1:2);
  if(legacy){
    assert.equal(payload.editableProject.automation,undefined);
    assert.ok(payload.tracks.every(t=>t.automation===undefined));
  }else{
    assert.deepEqual(payload.tracks[0].automation,payload.editableProject.automation[tracks[0].id]);
  }
  assert.equal(payload.tracks[1].midiChannel,2);
  assert.deepEqual(payload.tracks.map(t=>t.events),project.tracks.map(t=>t.events));
  assert.deepEqual(payload.tracks.map(t=>t.nativePatch.machine),machines);
  assert.equal(payload.tracks[2].nativePatch.vectorPath.length>0,true);
  assert.equal(payload.tracks[3].nativePatch.pattern?.len,16);
  assert.equal(payload.tracks[1].nativePatch.tuning[61],15);
  const mixer=engine.exportNativeMixer();assert.equal(mixer.tracks.length,4);
  assert.equal(mixer.tracks[0].volume,.8);
  assert.equal(mixer.tracks[3].pan,.5);
  assert.deepEqual(payload.editableProject.tracks,project.tracks);
  assert.equal(payload.editableProject.tracks[0].regions?.[0].sourceLength,480);
  assert.equal(payload.editableProject.tracks[0].regions?.[0].loop,true);
  assert.equal(mixer.projectId,project.id);
  assert.deepEqual(mixer.tracks.map(t=>t.trackId),project.tracks.map(t=>t.id));
  writeFileSync(process.argv[2],JSON.stringify(payload));
  const sent:{name:string,args:any}[]=[];
  let connected=true;
  // The Node fixture loader has no Vite import.meta.env; emulate the
  // candidate bundle's explicit native-renderer capability for this bridge.
  const exportNativePlayback=engine.exportNativePlayback.bind(engine);
  engine.exportNativePlayback=()=>exportNativePlayback({automationRenderer:true});
  const control=createNativeStudioControl(engine,(name,args)=>{
    if(!connected)return false;
    sent.push({name,args:JSON.parse(JSON.stringify(args))});return true;
  });
  assert.throws(()=>control.syncMixer(),/Prepare/);
  connected=false;
  assert.throws(()=>control.prepare(),/unavailable/);
  assert.throws(()=>control.syncMixer(),/Prepare/);
  connected=true;control.prepare();assert.equal(sent[0].name,"nativeStudioPlayback");
  assert.equal(control.syncMixer(),false);
  engine.setTrackVolume(tracks[0].id,.42);
  connected=false;assert.throws(()=>control.syncMixer(),/unavailable/);
  connected=true;assert.equal(control.syncMixer(),true);
  assert.equal(sent[1].name,"nativeStudioMixer");assert.equal(sent[1].args.tracks[0].volume,.42);
  assert.equal(control.syncMixer(),false);
  control.stop();assert.equal(sent[2].name,"nativeStudioDeactivate");
  assert.throws(()=>control.syncMixer(),/Prepare/);
  await assert.rejects(()=>control.restoreEditableProject({format:"invalid"}));
  const beforeRestore=sent.length;
  await control.restoreEditableProject(payload.editableProject);
  const restored=engine.exportNativePlayback();
  assert.deepEqual(restored.editableProject.tracks.map(t=>t.regions),payload.editableProject.tracks.map(t=>t.regions));
  assert.deepEqual(restored.tracks.map(t=>t.events),payload.tracks.map(t=>t.events));
  assert.equal(restored.editableProject.focusedTrackId,payload.editableProject.focusedTrackId);
  assert.equal(sent.length,beforeRestore);
  const localBeat=(restored.editableProject.loopStartBar-1)*4;
  assert.throws(()=>control.setLocalTransport(localBeat,true),/Prepare/);
  control.prepareLocal(localBeat,false);
  assert.equal(sent.at(-1)?.name,"nativeStudioLocalPlayback");
  assert.equal(sent.at(-1)?.args.transport.playing,false);
  control.setLocalTransport(localBeat,true);
  assert.equal(sent.at(-1)?.name,"nativeStudioTransport");
  assert.equal(sent.at(-1)?.args.playing,true);
  assert.throws(()=>control.setLocalTransport(-1,true),/outside/);
  control.stop();
  assert.throws(()=>control.setLocalTransport(localBeat,true),/Prepare/);
  // Exercise every mapping in batches, not by creating nonexistent macro IDs.
  const variants=[['sy1','hq'],['tabriz','analog'],['kashan','fm'],['shiraz','strings'],['nishapur','vector'],['bushehr','drums']] as const;
  let count=0;
  engine.setFocusedTrack(tracks[0].id);
  for(const [machine,kind] of variants){
    engine.setTrackMachine(tracks[0].id,machine);
    const keys=STUDIO_MACRO_KEYS.filter(key=>studioMacroSupported(key,kind));
    for(let start=0;start<keys.length;start+=16){
      // Fill unused slots with unsupported keys, or clear them explicitly.
      for(const key of STUDIO_MACRO_KEYS)removeParamMapping(key);
      removeParamMapping('tuning');
      const batch=keys.slice(start,start+16);
      batch.forEach((key,slot)=>mapCcToParam(MACRO_BASE+slot,key));
      const bindings=engine.exportNativePlayback().tracks[0].nativePatch.macros;
      assert.equal(bindings.length,batch.length,`${machine}: ${batch.join(',')}`);
      for(const m of bindings){
        const d=SYNTH_PARAMS[m.key];
        assert(Number.isFinite(m.seed)&&m.seed>=0&&m.seed<=1);
        if(d.type){assert.deepEqual(m.choices,PARAM_CHOICES[d.type]);assert.equal(m.log,false);}
        else {assert.equal(m.lo,d.min);assert.equal(m.hi,d.max);assert.equal(m.step,d.step??0);assert.equal(m.log,d.curve==='log');}
        ++count;
      }
    }
  }
  console.log(`PASS: ${count} engine-specific macro bindings across six engine families`);
  console.log("PASS: private local prepare, play, invalid seek and stop dispatch");
  console.log('PASS: editable regions, explicit bridge commands, mixer deduplication, unavailable transport and silent hydration');
  console.log(`PASS: real Studio ${legacy?'V1 legacy':'V2 automation'} project export, edited regions, four machine patches, custom tuning, vector path, drum bank, focus/channel and mixer`);
} finally {engine.dispose();}
