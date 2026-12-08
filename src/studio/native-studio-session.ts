import type { SY1StudioEngine } from './studio-engine';
import type { createNativeStudioControl } from './native-studio-control';
import { STUDIO_PPQ } from './types';
import { onCcMapChange, getParamMacro } from '../engine/cc-map';
import { STUDIO_MACRO_KEYS } from './studio-macro-keys';

// Control-side adapter used by the existing V12 panel. All timing is supplied
// by the callback's position, never by a browser scheduler. A graph-changing
// edit is published at the current beat; a mixer edit uses the separate mailbox.
export function createNativeStudioSession(engine:SY1StudioEngine, control:ReturnType<typeof createNativeStudioControl>,
  send:(name:string,args:unknown)=>boolean, error:(message:string)=>void) {
  let open=false, graphKey='', mixerKey='', automationKey='', pending=false, suppress=false, rejected=false, beat=0, playing=false;
  let held=new Set<number>();
  let previewId:string|null=null;
  let unsubscribeMapping:(()=>void)|null=null;
  const fail=(e:unknown)=>error(e instanceof Error?e.message:String(e));
  const keys=()=>{
    const p=engine.exportProject();
    const graph=JSON.stringify({...p,macroMapping:STUDIO_MACRO_KEYS.map(getParamMacro),savedAt:0,masterTrimDb:0,tracks:p.tracks.map(t=>({...t,volume:0,pan:0,mute:false,solo:false,livePattern:engine.isLiveDrumEnabled(t.id)}))});
    return {graph,mixer:JSON.stringify(engine.exportNativeMixer()),automation:JSON.stringify(p.automation??{})};
  };
  const clamp=(at:number,run:boolean)=>{
    const p=engine.exportProject(),first=p.loopEnabled?(p.loopStartBar-1)*4:0,last=(p.loopEnabled?p.loopEndBar:p.bars)*4;
    return !Number.isFinite(at)||at<first||at>last||(at===last&&(run||p.loopEnabled))?first:at;
  };
  const prepare=(at:number,run:boolean,continuePlayback=false)=>{
    const k=keys();beat=clamp(at,run);control.prepareLocal(beat,run,undefined,continuePlayback);graphKey=k.graph;mixerKey=k.mixer;automationKey=k.automation;
    if(!continuePlayback)held.clear();
  };
  const publishPreview=(id:string)=>{
    const payload=engine.exportNativeDrumPreview(id);
    if(!send('nativeStudioPreview',payload))throw Error('Native preview bridge unavailable');
  };
  const stopPreview=()=>{
    if(previewId===null)return false;
    previewId=null;prepare(beat,false);return true;
  };
  const sync=()=>{
    if(!open||suppress||rejected)return;
    if (control.isCapturing()) {
      const mixer=JSON.stringify(engine.exportNativeMixer());
      if(mixer!==mixerKey){control.syncMixer();mixerKey=mixer;}
      return;
    }
    const k=keys();
    if(previewId!==null){
      if(k.graph!==graphKey||k.mixer!==mixerKey){const id=previewId;prepare(beat,false);try{publishPreview(id);}catch(e){previewId=null;throw e;}}
      return;
    }
    if(!control.isLocalPrepared()||k.graph!==graphKey){prepare(beat,playing,playing&&control.isLocalPrepared());return;}
    if(k.mixer!==mixerKey){control.syncMixer();mixerKey=k.mixer;}
  };
  const changed=()=>{
    if(!open||pending||suppress)return;pending=true;
    queueMicrotask(()=>{pending=false;try{sync();}catch(e){fail(e);}});
  };
  engine.onChange(changed);

  const transport=(at:number,run:boolean)=>{
    if(!open)throw Error('Open Native Studio first');
    stopPreview();
    if(rejected){rejected=false;prepare(at,run);return;}
    sync();beat=clamp(at,run);control.setLocalTransport(beat,run);
  };
  const midi=(name:string,args:unknown)=>{if(previewId!==null)throw Error("Stop Preview before playing live MIDI");if(!open||!control.isLocalPrepared()||!send(name,args))throw Error('Native Studio MIDI bridge unavailable');};
  return {
    activate(){if(open)return;open=true;rejected=false;try{if(!control.isCapturing())prepare(0,false);unsubscribeMapping=onCcMapChange(changed);}catch(e){open=false;throw e;}},
    deactivate(){if(!open)return;if(control.isCapturing())throw Error('Finish recording before closing Studio');control.stop();unsubscribeMapping?.();unsubscribeMapping=null;previewId=null;open=false;playing=false;beat=0;held.clear();},
    isCapturing(){return control.isCapturing();},
    play(){transport(beat,true);},
    stop(preserve:boolean){if(!open)return;if(control.isCapturing()){control.endCapture();return;}transport(preserve?beat:0,false);},
    seek(tick:number){if(!control.isCapturing())transport(tick/STUDIO_PPQ,playing);},
    record(patternOverdubTrackId?:string,midiOnly=false){
      if(!open)throw Error('Open Native Studio first');
      stopPreview();sync();
      const at=clamp(beat,true);
      // A transient prepared graph is required only for explicit pattern
      // overdub. Its sequencer cannot run unless a native take is active.
      if(patternOverdubTrackId!==undefined)control.prepareLocal(at,false,patternOverdubTrackId);
      const take=control.beginCapture(at,!midiOnly);
      if(!midiOnly)engine.beginNativeAudioTake(take);
    },
    startPreview(id:string){if(!open||rejected||playing||control.isCapturing())throw Error("Stop the transport before previewing a pattern");sync();publishPreview(id);previewId=id;held.clear();},
    stopPreview,
    previewing(id:string){return previewId===id;},
    frame(raw:unknown){if(previewId!==null||!open||!raw||typeof raw!=='object')return;const f=raw as {beat?:number;playing?:boolean;preview?:boolean;countInBeat?:number};if(f.preview===true||typeof f.beat!=='number'||!Number.isFinite(f.beat)||typeof f.playing!=='boolean')return;
      // Only the native audio callback reports actual transport position.
      if(!control.isLocalPrepared()){beat=f.beat;playing=false;engine.acceptNativeTransport(beat*STUDIO_PPQ,false,control.isCapturing());changed();return;}
      beat=f.beat;playing=f.playing;
      const wasRecording=engine.isRecording();
      suppress=true;try{engine.acceptNativeTransport(beat*STUDIO_PPQ,playing,control.isCapturing(),f.countInBeat??0);}finally{suppress=false;}
      // The stop receipt commits the JS-side Touch/Latch lanes while the
      // transport callback is suppressed; publish the new native graph once
      // after that authoritative transition, never on every audio frame.
      if(wasRecording&&!engine.isRecording())changed();
    },
    adoptRecordedGraph(){
      const state=keys();
      // Native MIDI receipts mean the recorded events are already present in
      // the live graph, so they can normally be adopted without a rebuild.
      // Touch/Latch commits are different: those new automation lanes exist
      // only in the JS project until a fresh native payload is prepared.
      beat=engine.getCurrentTick()/STUDIO_PPQ;
      playing=engine.getTransportSnapshot().playing;
      if(state.automation!==automationKey){
        // Keep the old graph key so the queued change handler performs one
        // generation-safe prepare after the capture receipt has closed.
        changed();
        return;
      }
      graphKey=state.graph;
      mixerKey=state.mixer;
      automationKey=state.automation;
    },
    audioFrame(raw:unknown){engine.acceptNativeAudioFrame(raw);},
    reject(){engine.cancelNativeAudioTake();previewId=null;rejected=true;playing=false;held.clear();engine.acceptNativeTransport(beat*STUDIO_PPQ,false,false);},
    noteOn(m:number,v:number){midi(engine.getFocusedTrack().isDrumTrack()?'nativeStudioPad':'noteOn',[m,v]);held.add(m);},
    noteOff(m:number){midi('noteOff',[m]);held.delete(m);},
    bend(v:number){midi('setPitchBend',[v]);},
    cc(cc:number,value:number){if(cc===64)midi('setSustainPedal',[value>=64]);else if(cc===1)midi('setModWheel',[value/127]);},
    releasePhysical() {
      if (!open || !control.isLocalPrepared() || previewId !== null) return;
      for (const note of held) {
        midi('noteOff', [note]);
        held.delete(note);
      }
    },
    panic(){if(open&&control.isLocalPrepared())midi('allNotesOff',[]);held.clear();},
    held(m:number){return held.has(m);},
    save(){if(control.isCapturing())throw Error('Finish recording first');if(open)sync();else control.storeProject();},
    dispose(){unsubscribeMapping?.();unsubscribeMapping=null;open=false;},
    error:fail
  };
}
export type NativeStudioSession = ReturnType<typeof createNativeStudioSession>;
