import type { SY1StudioEngine } from "./studio-engine";
import type { MidiRegion } from "./midi-regions";
import { validateStudioProject } from "./project-io";

type Receipt = {
  take:number;
  beat:number;
  projectId?:string;
  recordAudio?:boolean;
  audioFile?:unknown;
  error?:string;
  tracks?:{id:string;regions:MidiRegion[]}[];
};
export type NativeRecordingState = {
  requestedTake:number;
  activeTake:number;
  recordAudio:boolean;
  receipt?:Receipt|null;
};

export function createNativeStudioControl(
  engine: Pick<SY1StudioEngine, "exportNativePlayback" | "exportNativeMixer" | "loadProject" | "regions" | "acceptNativeTransport">,
  send: (name: string, args: unknown) => boolean,
) {
  let prepared=false, local=false, lastMixer="";
  let captureTake=0, lastTake=0, ending=false, appliedReceipt=0;
  const transmit = (name: string, data: unknown) => {
    if (!send(name, data)) throw Error("Native Studio host bridge unavailable");
  };
  const transport = (beat: number, playing: boolean, countInBeats=0) => {
    const {editableProject: p} = engine.exportNativePlayback();
    if (!Number.isFinite(beat) || beat < 0 || beat > p.bars * 4 ||
        (p.loopEnabled && (beat < (p.loopStartBar - 1) * 4 || beat >= p.loopEndBar * 4)))
      throw Error("Native Studio position outside transport range");
    return {format:"sy1-native-studio-transport",version:1,projectId:p.id,beat,bpm:p.bpm,
      playing,loopEnabled:p.loopEnabled,loopStartBar:p.loopStartBar,loopEndBar:p.loopEndBar,
      metronome:p.recordingSettings?.metronome??false,clickVolume:p.recordingSettings?.clickVolume??.25,countInBeats};
  };
  return {
    prepareLocal(beat=0, playing=false, patternOverdubTrackId?:string, continuePlayback=false) {
      if (captureTake) throw Error("Finish native recording first");
      const project = engine.exportNativePlayback();
      if(patternOverdubTrackId!==undefined){
        const selected=project.editableProject.tracks.find(t=>t.id===patternOverdubTrackId);
        if(!selected?.armed||!selected.events.length)
          throw Error("Native pattern recording requires an armed drum track with MIDI");
      }
      const tracks=project.tracks.map(t=>({...t,patternOverdub:t.trackId===patternOverdubTrackId}));
      transmit("nativeStudioLocalPlayback", {...project,tracks,transport:transport(beat,playing),
        ...(continuePlayback ? {continuePlayback: true} : {})});
      prepared = true; local = true;
      lastMixer = JSON.stringify(engine.exportNativeMixer());
    },
    setLocalTransport(beat: number, playing: boolean) {
      if (!prepared || !local) throw Error("Prepare native Studio local transport first");
      if (captureTake) throw Error("Finish native recording before changing transport");
      transmit("nativeStudioTransport",transport(beat,playing));
    },
    subscribe() { transmit("nativeStudioSubscribe",[]); },
    beginCapture(beat: number, recordAudio=false) {
      if (!prepared || !local || captureTake) throw Error("Native Studio capture is unavailable or already active");
      const project=engine.exportNativePlayback().editableProject;
      const armedMask=project.tracks.reduce((mask,track,index)=>track.armed?mask|(1<<index):mask,0);
      if (!armedMask) throw Error("Arm a Studio track first");
      const take=Math.max(Date.now(),lastTake+1);
      transmit("nativeStudioTransport",{...transport(beat,true,project.recordingSettings?.countIn?4:0),take,armedMask,recordAudio});
      ending=false;lastTake=take;captureTake=take;
      return take;
    },
    endCapture() {
      if (!captureTake) throw Error("No native Studio capture is active");
      if(!ending)transmit("nativeStudioEndTake",captureTake);
      ending=true;
      return captureTake;
    },
    isCapturing() { return captureTake!==0; },
    isLocalPrepared() { return prepared&&local; },
    rejectCommand(name:string) {
      if(name==="nativeStudioMixer"){lastMixer="";return;}
      if(name==="nativeStudioEndTake"){ending=false;return;}
      if(name==="nativeStudioAck")return;
      captureTake=0;ending=false;prepared=false;local=false;lastMixer="";
    },
    storeProject() {
      if(captureTake)throw Error("Finish native recording first");
      transmit("nativeStudioStore",engine.exportNativePlayback());
      prepared=false;local=false;lastMixer="";
    },
    observeRecording(frame:NativeRecordingState) {
      if (!frame||!Number.isSafeInteger(frame.requestedTake)||frame.requestedTake<0)
        throw Error("Invalid native recording state");
      if(frame.requestedTake) {
        captureTake=frame.requestedTake;
        lastTake=Math.max(lastTake,captureTake);
        if(!prepared||!local)lastMixer=JSON.stringify(engine.exportNativeMixer());
        prepared=true;local=true;
      }
      return captureTake;
    },
    acceptReceipt(receipt:Receipt) {
      if(!Number.isSafeInteger(receipt.take)||receipt.take<=0||!Number.isFinite(receipt.beat))
        throw Error("Invalid native recording receipt");
      lastTake=Math.max(lastTake,receipt.take);
      if(appliedReceipt===receipt.take) {
        transmit("nativeStudioAck",receipt.take);
        return null;
      }
      if(!receipt.error) {
        const project=engine.exportNativePlayback().editableProject;
        if(receipt.projectId!==project.id||!Array.isArray(receipt.tracks))
          throw Error("Open the recorded Studio project to receive its native take");
        const updates=new Map<string,MidiRegion[]>();
        for(const track of receipt.tracks) {
          const existing=project.tracks.find(value=>value.id===track.id);
          if(!existing||!Array.isArray(track.regions))throw Error("Invalid native recording track receipt");
          if(JSON.stringify(existing.regions)!==JSON.stringify(track.regions))
            updates.set(track.id,track.regions);
        }
        engine.acceptNativeTransport(receipt.beat*480,false,false);
        engine.regions.commitNativeTake(updates);
      } else engine.acceptNativeTransport(receipt.beat*480,false,false);
      captureTake=0;ending=false;prepared=local=!receipt.error;
      lastMixer=prepared?JSON.stringify(engine.exportNativeMixer()):"";
      appliedReceipt=receipt.take;
      transmit("nativeStudioAck",receipt.take);
      return {take:receipt.take,tracks:receipt.tracks?.length??0,error:receipt.error};
    },
    prepare() {
      if (captureTake) throw Error("Finish native recording first");
      const project = engine.exportNativePlayback();
      const mixer = engine.exportNativeMixer();
      transmit("nativeStudioPlayback", project);
      prepared = true; local = false;
      lastMixer = JSON.stringify(mixer);
    },
    syncMixer() {
      if (!prepared) throw Error("Prepare native Studio first");
      const mixer = engine.exportNativeMixer(), serialized = JSON.stringify(mixer);
      if (serialized === lastMixer) return false;
      transmit("nativeStudioMixer", mixer);
      lastMixer = serialized;
      return true;
    },
    async restoreEditableProject(raw: unknown) {
      if (captureTake) throw Error("Finish native recording first");
      // Restore region source data, not just flattened playback events. No
      // transport command is emitted while hydrating a saved project.
      const check = validateStudioProject(raw);
      if (check.ok === false) throw Error(check.error);
      await engine.loadProject(check.project);
      prepared = false; local = false;
      lastMixer = "";
      return check.project;
    },
    stop() {
      if (captureTake) throw Error("Finish native recording first");
      transmit("nativeStudioDeactivate", []);
      prepared = false; local = false;
      lastMixer = "";
    }
  };
}
