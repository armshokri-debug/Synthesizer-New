import {setCityView,setCityNotice,webCityUI} from "./ui/city-performance";
import {prepareSynthRecordingTrack} from "./studio/synth-recording";
import "./ui/city-dock.js";
import { renderMasterKnob as projectMasterKnob } from "./ui/daw-panel";
import { setLibraryOpen as closeProjectLibrary } from "./ui/library";
import { setMachineBrowserOpen as closeProjectMachineBrowser } from "./ui/machine-browser";
import { exportDrumMidi as exportProjectDrumMidi } from "./ui/drum-export";
/**
 * SY-1 Main Entry Point
 */

import "./index.css";
import { getAnalogState } from "./engine/analog";
import "./ui/skins.css";
import "./ui/keyboard.css";
import "./ui/studio.css";
import "./ui/studio-mixer.css";
import "./ui/yazd-design.css";
import "./ui/tehran-design.css";
import "./ui/bushehr-design.css";
import "./ui/city-v16.css";
import { installAudioUnlock } from "./engine/bus";
import { DRUM_NOTES, DRUM_VOICES, stopDrums } from "./engine/drums";
import { applySkin } from "./ui/skins";
import { getEngine, getHQState } from "./engine/hq";
import { requestMidi, setMidiInputInterceptor } from "./engine/midi";
import { SYNTH_PARAMS } from "./engine/params";
import {
  allNotesOff,
  applySynthPreset,
  downKeys,
  getMachine,
  getMachines,
  getSynthPatch,
  getSynthPresetId,
  initMachine,
  noteOff,
  noteOn,
  onMachineChange,
  prepareAudio,
  setMachine,
  setModWheel,
  setPitchBend,
  setSustainPedal,
  setSynthParam
} from "./engine/synth";
import { getTempo, setTempo } from "./engine/tempo";
import { initKeyboardInteractions, renderKeyboard, setKeyboardTarget, syncKeyboardHighlights, syncOriental } from "./ui/keyboard";
import { initKnobInteractions } from "./ui/knob";
import { fitPanel, initPanelInteractions, renderPanel, selectDrumVoiceForNote, setStudioOpenHandler, setPanelPage } from "./ui/panel";
import { startSynthScope } from "./ui/scope";
import { initArpPanel, closeArpPanel, syncArpButton } from "./ui/arp-panel";
import { initOrientalPanel, setOrientalOpen } from "./ui/oriental-panel";
import { initLibrary } from "./ui/library";
import { initMachineBrowser } from "./ui/machine-browser";
import { initDawPanel } from "./ui/daw-panel";
import { initSynthRecording } from "./ui/synth-recording";
import { setMirrorSink } from "./engine/mirror";
import { applyEngineCall } from "./engine/calls";
import { getParamMacro, paramNorm } from "./engine/cc-map";
import { batchPluginVisuals } from "./ui/plugin-visuals";
import { studioEngine } from "./studio/studio-engine";
import { createNativeStudioControl, type NativeRecordingState } from "./studio/native-studio-control";
import {createNativeStudioSession, type NativeStudioSession} from "./studio/native-studio-session";
import { studioStorage } from "./studio/storage";
import { getDrumLabelsForTrack, getStudioMachineDef } from "./studio/track-engine";
import {
  runOffline4TrackStressProbe,
  runOfflineBounceProbe,
  runOfflineIsolationProbe,
  runOfflineParityProbe,
  runOfflineStemsProbe,
  runPostRestoreParityProbe
} from "./studio/parity-probe";
import { getStudioSelectedDrumVoice, setStudioSelectedDrumVoice } from "./ui/studio-instrument";
import {
  hideStudioPanel,
  hydrateStudioFromStorage,
  importStudioProjectJson,
  initStudioPanel,
  isStudioInstrumentFocusOpen,
  isStudioProjectTransitionPending,
  isStudioPlayheadLoopActive,
  renderStudioPanel,
  refreshCityInstrumentView,
  setStudioDockTab,
  saveStudioProjectNow,
  scheduleAutosave,
  showStudioPanel
} from "./ui/studio-panel";

function initApp(): void {
  // Inside the AU/VST3 plugin: the plugin's engine makes the sound; this window mirrors
  // every engine call to it, and applies the calls the plugin sends back (DAW MIDI, tempo).
  const plugin = (window as any).__SY1_PLUGIN__;
  const nativeCandidate=!!plugin&&import.meta.env?.VITE_SY1_NATIVE_STUDIO_CANDIDATE==="1";
  let nativeSession:NativeStudioSession|null=null;
  let restoreNativeProject: (()=>Promise<unknown>)|null=null;
  if (plugin) {
    document.documentElement.classList.add("is-plugin");
    // Private, explicitly invoked integration API. The normal Studio button
    // stays disabled in the plugin until native transport/recording is ready.
    let nativeRequestId=0;
    const nativePending=new Map<number,string>();
    const sendNativeCommand = (name:string,args:unknown) => {
      if(name==="nativeStudioSubscribe"||name==="nativeStudioAck")return plugin.send(name,args)===true;
      if(nativePending.size>=128)return false;
      const id=++nativeRequestId;
      nativePending.set(id,name);
      if(plugin.send(name,args,id)===true)return true;
      nativePending.delete(id);return false;
    };
    const nativeControl = createNativeStudioControl(studioEngine,sendNativeCommand);
    if(nativeCandidate){
      nativeSession=createNativeStudioSession(studioEngine,nativeControl,(name,args)=>name==="nativeStudioPreview"?sendNativeCommand(name,args):plugin.send(name,args)===true,detail=>window.dispatchEvent(new CustomEvent("sy1-studio-take-error",{detail})));
      studioEngine.setNativeSession(nativeSession);
      restoreNativeProject=async()=>{
        const raw=(window as any).__SY1_NATIVE_STUDIO_PROJECT__;
        if(raw)await nativeControl.restoreEditableProject(raw);
        await new Promise<void>((resolve,reject)=>{
          const onReady=()=>resolve();
          window.addEventListener("sy1-studio-recording",onReady,{once:true});
          try {nativeControl.subscribe();}
          catch(error){window.removeEventListener("sy1-studio-recording",onReady);reject(error);}
        });
      };
    }
    window.addEventListener("sy1-studio-command",event=>{
      const ack=(event as CustomEvent).detail;
      if(!ack||typeof ack.requestId!=="number"||nativePending.get(ack.requestId)!==ack.name)return;
      nativePending.delete(ack.requestId);
      if(ack.ok!==true){
        if(ack.name==="nativeStudioPreview")plugin.send("nativeStudioDeactivate",[]);
        nativeControl.rejectCommand(ack.name);
        if(ack.name!=="nativeStudioMixer"&&ack.name!=="nativeStudioEndTake")nativeSession?.reject();
        window.dispatchEvent(new CustomEvent("sy1-studio-take-error",{detail:String(ack.error||"Native Studio command rejected")}));
      }
      window.dispatchEvent(new CustomEvent("sy1-studio-command-result",{detail:ack}));
    });
    (window as any).SY1_NATIVE_STUDIO = {
      ...nativeControl,
      restoreSavedProject: () => nativeControl.restoreEditableProject((window as any).__SY1_NATIVE_STUDIO_PROJECT__)
    };
    let audioTake=0;
    window.addEventListener("sy1-studio-recording", event => {
      try {
        const frame=(event as CustomEvent<NativeRecordingState>).detail;
        nativeControl.observeRecording(frame);
        const receipt=frame.receipt;
        const wavTake=receipt?.take??frame.requestedTake;
        if(wavTake&&(receipt?.recordAudio??frame.recordAudio)&&audioTake!==wavTake) {
          audioTake=wavTake;
          studioEngine.beginNativeAudioTake(wavTake);
        }
        if(receipt) {
          const result=nativeControl.acceptReceipt(receipt);
          if(result) {
            if(result.error) window.dispatchEvent(new CustomEvent("sy1-studio-take-error",{detail:result.error}));
            else nativeSession?.adoptRecordedGraph();
            nativeSession?.audioFrame({completedTake:receipt.take,audioFile:receipt.audioFile});
            window.dispatchEvent(new CustomEvent("sy1-studio-take-complete",{detail:result}));
          }
        }
        nativeSession?.frame(frame);
      } catch(error) {
        window.dispatchEvent(new CustomEvent("sy1-studio-take-error",{detail:String(error)}));
      }
    });
    plugin.onCall = (name: string, args: unknown[]) => applyEngineCall(name, args);
    plugin.onCalls = (calls: { name: string; args: string }[]) => batchPluginVisuals(() => {
      for (const c of calls) {
        try { applyEngineCall(c.name, JSON.parse(c.args)); } catch (e) {}
      }
    });
    // the DAW's tempo and Play state come with every update too: the window shows the real tempo
    // even when it opened (or reloaded) after the plugin last sent them
    let hostBpm = 0, hostPlaying = false;
    plugin.onHost = (h: { bpm?: number; playing?: boolean }) => {
      const bpm = Number(h && h.bpm) || 0;
      if (bpm > 0 && bpm !== hostBpm) { hostBpm = bpm; applyEngineCall("setHostTempo", [bpm]); }
      const playing = !!(h && h.playing);
      if (playing !== hostPlaying) { hostPlaying = playing; applyEngineCall("hostTransport", [playing]); }
    };
    // mirror only what the player does from now on (the start-up calls below run in the plugin's engine already)
    setTimeout(() => setMirrorSink((name, args) => {
      plugin.send(name, args);
      // Only a direct player edit is reported. Incoming DAW calls and nested preset
      // changes are unmirrored, preventing automation feedback and preset jumps.
      if (name === "setSynthParam") {
        const key = String(args[0]);
        const macro = getParamMacro(key);
        if (macro !== undefined) plugin.send("macroValue", [macro, paramNorm(key, args[1])]);
      }
    }), 0);
  }
  // skin and keyboard follow the machine
  onMachineChange((m) => {
    applySkin(m.skin);
    renderKeyboard();
    syncOriental();
  });
  initPanelInteractions();
  initArpPanel();
  initOrientalPanel();
  initLibrary();
  initMachineBrowser();
  initDawPanel();
  initMachine();          // loads the remembered machine and its patch
  applySkin(getMachine().skin);
  renderPanel();
  renderKeyboard();

  installAudioUnlock(event => {
    // The global gesture capture fires before the Studio click handler.
    // Avoid constructing the standalone synth/FX graph (and loading its HQ
    // worklet) on a gesture belonging to the shared Studio transport.
    const openingStudio = event.target instanceof Element &&
      !!event.target.closest('[data-action="studio-open"], [data-tehran-action="midi"]');
    if (!plugin && studioEngine.prepareSharedAudioGesture(openingStudio)) return;
    prepareAudio();
  });

  initKnobInteractions();
  initKeyboardInteractions();
  startSynthScope();

  // tapping a drum pad also selects that drum for editing (isolated per Studio track when Studio is active)
  const kb = document.getElementById("kb");
  if (kb) {
    kb.addEventListener("pointerdown", (e) => {
      const pad = (e.target as HTMLElement).closest(".pad") as HTMLElement | null;
      if (!pad) return;
      const midi = Number(pad.dataset.midi);
      if (studioEngine.isActive()) {
        const ft = studioEngine.getFocusedTrack();
        if (ft.isDrumTrack()) {
          const voice = DRUM_VOICES.find((v) => DRUM_NOTES[v] === midi);
          if (voice && getStudioSelectedDrumVoice(ft.id) !== voice) {
            setStudioSelectedDrumVoice(ft.id, voice);
            renderStudioPanel();
          }
        }
        return;
      }
      selectDrumVoiceForNote(midi);
    });
  }

  // Original V12 panel; the native candidate is opt-in at build time, never a silent WebAudio fallback.
  if (!plugin||nativeCandidate) {
    let synthRecording: ReturnType<typeof initSynthRecording>|null=null;
    let nativeRestoreDone=!nativeCandidate;
    let webRestorePending=!nativeCandidate;
    let queuedStudioOpen=false;
    const instrumentPageTitle = document.title;
    let lastStudioKbSig = "";
    const studioKeyboardSig = () => {
      const ft = studioEngine.getFocusedTrack();
      return `${ft.id}|${ft.machineId}|${ft.presetId}|${ft.presetName}|${ft.isDrumTrack() ? 1 : 0}|${ft.patch.hold === "on" ? 1 : 0}|${ft.patch.oriental}|${ft.patch.tuning}|${ft.patch.tuneRoot}|${ft.patch.scaleAlt}|${ft.patch.microTone}|${ft.patch.tuning === "custom" ? ft.getTrackCustomTuning().join(",") : ""}`;
    };

    const enterStudioMode = () => {
      if(!nativeRestoreDone)return;
      if(webRestorePending){
        // The global gesture capture already unlocks the existing context.
        // Never expose or prepare the default project while storage is pending.
        queuedStudioOpen=true;
        const button=document.getElementById("open-studio-btn");
        if(button){button.textContent="Loading project…";button.setAttribute("aria-busy","true");}
        return;
      }
      // Standalone drum playback must not continue alongside the project.
      if(!nativeSession?.isCapturing()){
        stopDrums();
        allNotesOff();
      }
      closeArpPanel();
      setOrientalOpen(false);
      studioEngine.setActive(true);
      if(!studioEngine.isActive())return;
      if (!plugin) document.title = "MOWJ STUDIO";
      studioEngine.setKeyHighlightListener(syncKeyboardHighlights);
      lastStudioKbSig = studioKeyboardSig();
      setKeyboardTarget({
        noteOn: (m, v) => {if(!isStudioProjectTransitionPending())studioEngine.liveNoteOn(m,v);},
        noteOff: (m) => studioEngine.liveNoteOff(m),
        setPitchBend: (n) => studioEngine.livePitchBend(n),
        setModWheel: (n) => studioEngine.liveModWheel(n),
        prepareAudio: () => { if(!isStudioProjectTransitionPending())studioEngine.prepareAudioSync(); },
        isNoteSounding: (m) => studioEngine.isFocusedNoteSounding(m),
        releasePhysical: (notes) => {
          if (!nativeSession) { studioEngine.releaseKeyboardNotes(notes); return; }
          downKeys.clear();
          try { nativeSession.releasePhysical(); }
          catch (error) { nativeSession.error(error); }
          syncKeyboardHighlights();
        },
        getHold: () => studioEngine.getFocusedTrack().patch.hold === "on",
        toggleHold: () => {
          if(isStudioProjectTransitionPending())return;
          const ft = studioEngine.getFocusedTrack();
          ft.setParam("hold", ft.patch.hold === "on" ? "off" : "on");
        },
        getBadge: () => {
          const ft = studioEngine.getFocusedTrack();
          const m = getStudioMachineDef(ft.machineId);
          return { machine: ft.machineId, name: m.name, role: `${ft.name} · ${ft.presetName}` };
        },
        isDrums: () => studioEngine.getFocusedTrack().isDrumTrack(),
        getTuning: () => { const ft = studioEngine.getFocusedTrack(); return { patch: ft.patch, offsets: ft.getTrackCustomTuning() }; },
        getDrumLabel: (v) => {
          const ft = studioEngine.getFocusedTrack();
          return getDrumLabelsForTrack(ft.machineId, ft.patch, ft.presetId)[v];
        }
      });
      setMidiInputInterceptor((cmd, d1, d2, ch, receivedAtMs) => {
        if(isStudioProjectTransitionPending())return true;
        if (cmd === 0x90) {
          if (d2 > 0) studioEngine.liveNoteOn(d1, d2 / 127, ch, receivedAtMs);
          else studioEngine.liveNoteOff(d1, ch, receivedAtMs);
          return true;
        }
        if (cmd === 0x80) {
          studioEngine.liveNoteOff(d1, ch, receivedAtMs);
          return true;
        }
        if (cmd === 0xe0) {
          const val14 = (d2 << 7) | d1;
          studioEngine.livePitchBend((val14 - 8192) / 8192, ch, receivedAtMs);
          return true;
        }
        if (cmd === 0xb0 && (d1 === 64 || d1 === 1)) {
          studioEngine.liveCC(d1, d2, ch, receivedAtMs);
          return true;
        }
        return false;
      });
      showStudioPanel();
    };

    const exitStudioMode = () => {
      queuedStudioOpen=false;
      studioEngine.setActive(false);
      if(studioEngine.isActive())return;
      if (!plugin) document.title = instrumentPageTitle;
      studioEngine.setKeyHighlightListener(null);
      lastStudioKbSig = "";
      setMidiInputInterceptor((cmd,d1,d2,ch)=>synthRecording?.captureController(cmd,d1,d2,ch)??false);
      setKeyboardTarget(null);
      hideStudioPanel();
      applySkin(getMachine().skin);
      renderPanel();
      syncArpButton();
      fitPanel();
    };

    initStudioPanel({onClose:exitStudioMode,instrumentHeader:()=>({output:projectMasterKnob(),connections:""}),closeInstrumentMenus:()=>{closeProjectLibrary(false);closeProjectMachineBrowser(false);},exportInstrumentPattern:()=>exportProjectDrumMidi(false)});
    setStudioOpenHandler(enterStudioMode);
    if(!plugin&&import.meta.env.VITE_MOWJ_IPAD_PREVIEW==="1")studioEngine.prewarmSharedResources();
    const readyHydrate = nativeCandidate ? (restoreNativeProject?.()??Promise.resolve()).then(()=>{nativeRestoreDone=true;return true;}).catch(error=>{window.dispatchEvent(new CustomEvent("sy1-studio-take-error",{detail:String(error)}));return false;}) : hydrateStudioFromStorage().finally(()=>{
      webRestorePending=false;
      const button=document.getElementById("open-studio-btn");
      if(button){button.textContent="Studio";button.removeAttribute("aria-busy");}
      if(queuedStudioOpen){queuedStudioOpen=false;enterStudioMode();}
    });
    if(!nativeCandidate)synthRecording = initSynthRecording(studioEngine, { ready: readyHydrate, openStudio: enterStudioMode, autosave: scheduleAutosave, save: saveStudioProjectNow });
    setMidiInputInterceptor((cmd,d1,d2,ch)=>synthRecording?.captureController(cmd,d1,d2,ch)??false);
    studioEngine.onChange(() => {
      if (studioEngine.isActive()) {
        const sig = studioKeyboardSig();
        if (sig !== lastStudioKbSig) {
          lastStudioKbSig = sig;
          renderKeyboard();
        }
      }
    });

    if (!plugin && import.meta.env.MODE === "candidate" && new URLSearchParams(location.search).get("studio") === "1") {
      void readyHydrate.then(enterStudioMode);
    }

    let cityBusy=false;
    if(webCityUI())document.addEventListener("click",async ev=>{
      const button=ev.target instanceof Element?ev.target.closest<HTMLElement>("[data-tehran-action]"):null;
      const panel=button?.closest<HTMLElement>('#sy1-panel .synth-panel[data-tehran-view]');
      if(!button||!panel)return;ev.preventDefault();ev.stopImmediatePropagation();
      if(cityBusy)return;cityBusy=true;
      const action=button.dataset.tehranAction,previous=panel.dataset.tehranView;
      const next=action==="sound"?(previous==="sound"?"main":"sound"):(previous==="midi"?"main":"midi");
      try{
        if(next==="midi"&&!studioEngine.isActive()){
          if(studioEngine.isPlaying()||studioEngine.getTransportSnapshot().recording)throw Error("Stop playback or recording before opening Edit MIDI.");
          const machine=getMachine().id;
          await readyHydrate;
          if(studioEngine.isActive()||getMachine().id!==machine||studioEngine.isPlaying())return;
          prepareSynthRecordingTrack(studioEngine,machine,{...getSynthPatch()},getSynthPresetId());
          setCityView("midi");enterStudioMode();setStudioDockTab("instrument");return;
        }
        setCityView(next);
        if(studioEngine.isActive()&&isStudioInstrumentFocusOpen())refreshCityInstrumentView(next==="sound");
        else{renderPanel();if(next==="sound")setPanelPage("all");}
      }catch(err){setCityNotice(err instanceof Error?err.message:String(err));}
      finally{cityBusy=false;}
    },true);
    (window as any).SY1_STUDIO = {
      engine: studioEngine,
      storage: studioStorage,
      ready: readyHydrate,
      saveProject: saveStudioProjectNow,
      importProjectJson: importStudioProjectJson,
      open: enterStudioMode,
      close: exitStudioMode,
      isOpen: () => studioEngine.isActive(),
      isInstrumentFocusOpen: isStudioInstrumentFocusOpen,
      diagnostics: {
        runOfflineParityProbe,
        runOfflineIsolationProbe,
        runOfflineBounceProbe,
        runOfflineStemsProbe,
        runPostRestoreParityProbe,
        runOffline4TrackStressProbe,
        isPlayheadLoopActive: isStudioPlayheadLoopActive
      }
    };
  }

  // Public window API for embedding or external control
  (window as any).SY1 = {
    noteOn,
    noteOff,
    allNotesOff,
    setParam: setSynthParam,
    applyPreset: applySynthPreset,
    setMachine,
    getMachine: () => getMachine().id,
    machines: () => getMachines().map((m) => ({ id: m.id, name: m.name, role: m.role, presets: m.presets.length })),
    machineData: () => getMachines(),
    setPitchBend,
    setModWheel,
    setSustainPedal,
    setTempo,
    getTempo,
    requestMidi,
    getPatch: () => ({ ...getSynthPatch() }),
    getEngine: () => ({ engine: getEngine(), hq: getHQState(), analog: getAnalogState() }),
    PARAMS: SYNTH_PARAMS
  };
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initApp);
} else {
  initApp();
}

// PWA: offline support. Only in the production build (the dev server must not cache anything).
if (import.meta.env.PROD && "serviceWorker" in navigator && !(window as any).__SY1_PLUGIN__) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}
